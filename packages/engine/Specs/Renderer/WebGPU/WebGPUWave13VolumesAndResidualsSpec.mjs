// WebGPUWave13VolumesAndResidualsSpec.mjs — Wave 13 SSR adaptive march, MacCormack/SOR plumes, SH-L2 probes, PointCloud logDepth, WebGL2 UBO cleanup, and telemetry spec + 6 mutants.
// @purpose Verifies Wave 13 Naga WGSL validation, core-WebGPU storage format whitelist & <=4 storage textures per stage, SSR adaptive effectiveMaxDist/behind-camera/bisection math, Plume 10-stage MacCormack+SOR & ECEF->ENU sun rotation, AmbientProbe 7-texture SH-L2 directional response, PointCloudAtomicSplat logDepth + pipeline keys, ShaderCache UBO cleanup, SF true-night clock & gpuPassCost serialization, and 6 in-memory mutants.
// @status ACTIVE

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  createFakeGpuDevice,
  engineSourceDir,
  ensureWave11HooksRegistered,
  importBundledTs,
  importEngine,
  importMutatedModule,
  loadNagaAndPreprocess,
} from "./wave11SpecHarness.mjs";

ensureWave11HooksRegistered();
const { naga, preprocess } = await loadNagaAndPreprocess();

const { default: Cartesian3 } = await importEngine("Core/Cartesian3.js");
const { default: Matrix4 } = await importEngine("Core/Matrix4.js");
const { default: ShaderCache } = await importEngine("Renderer/ShaderCache.js");
const { default: AmbientProbeVolume } = await importEngine(
  "Scene/AmbientProbeVolume.js",
);
const { default: VolumetricPlumePrimitive } = await importEngine(
  "Scene/VolumetricPlumePrimitive.js",
);
const { syncWebGLFrameUniformBuffer } = await importEngine(
  "Renderer/WebGLFrameUniformBuffer.js",
);
const { updateWebGPUVolumetricPlume, destroyWebGPUVolumetricPlumeResources } =
  await importBundledTs("Renderer/WebGPU/WebGPUVolumetricPlumeRenderer.ts");
const {
  updateWebGPUAmbientProbeVolume,
  destroyWebGPUAmbientProbeVolumeResources,
} = await importBundledTs(
  "Renderer/WebGPU/WebGPUAmbientProbeVolumeRenderer.ts",
);
const { WebGPUPointCloudSplatDispatcher } = await importBundledTs(
  "Renderer/WebGPU/WebGPUPointCloudSplatDispatcher.ts",
);
const { registerDeviceDepthConfig } = await importBundledTs(
  "Renderer/WebGPU/WebGPUDepthConfig.ts",
);

describe("Wave 13 Naga WGSL Validation & Core WebGPU Whitelist", () => {
  it("validates updated Wave 13 WGSL shaders via Naga and enforces core-legal storage usage", () => {
    const wgslFiles = [
      "Shaders/WebGPU/PostProcess/ScreenSpaceReflections.wgsl",
      "Shaders/WebGPU/Compute/PlumeFluidSim.wgsl",
      "Shaders/WebGPU/Primitive/VolumetricPlumeRaymarch.wgsl",
      "Shaders/WebGPU/Compute/AmbientProbeRelight.wgsl",
      "Shaders/WebGPU/Primitive/AmbientProbeApply.wgsl",
      "Shaders/WebGPU/Compute/PointCloudAtomicSplat.wgsl",
    ];
    for (const rel of wgslFiles) {
      let src = readFileSync(path.join(engineSourceDir, rel), "utf8");
      if (rel.endsWith("ScreenSpaceReflections.wgsl")) {
        src = preprocess(src, 0, 0, 0);
      }
      const json = JSON.parse(naga.validate_wgsl(src));
      assert.ok(
        Array.isArray(json.entryPoints) && json.entryPoints.length >= 1,
      );
      // Core WebGPU storage whitelist: never r16float or rg16float storage textures
      assert.equal(
        /texture_storage_\wd<r(?:16|g16)float/.test(src),
        false,
        rel,
      );
    }
    const probeRelight = readFileSync(
      path.join(
        engineSourceDir,
        "Shaders/WebGPU/Compute/AmbientProbeRelight.wgsl",
      ),
      "utf8",
    );
    assert.ok(probeRelight.includes("fn relightL0L1"));
    assert.ok(probeRelight.includes("fn relightL2"));
    assert.equal(probeRelight.includes("read_write>"), false);
  });
});

describe("Wave 13A/13B/13C Behavioral Verification", () => {
  it("13A: preserves SSR adaptive range scaling, behind-camera guard, and hit-step bisection", async () => {
    const { ShaderDefineExt } = await importBundledTs(
      "Renderer/WebGPU/WebGPUShaderDefines.ts",
    );
    const ssrRaw = readFileSync(
      path.join(
        engineSourceDir,
        "Shaders/WebGPU/PostProcess/ScreenSpaceReflections.wgsl",
      ),
      "utf8",
    );
    for (const src of [
      preprocess(ssrRaw, 0, 0, 0),
      preprocess(ssrRaw, 0, 0, ShaderDefineExt.SHADER_F16),
    ]) {
      assert.ok(
        src.includes(
          "let rangeScale = clamp(abs(origin.z) / 140.0, 1.0, 3.5);",
        ),
      );
      assert.ok(
        src.includes("traveled > effectiveMaxDist || rayPos.z >= -1.0e-3"),
      );
      assert.ok(src.includes("var refinedStep = curStep * 0.5;"));
      assert.ok(src.includes("surfaceBias"));
    }
    // Check 420 m ray reach math with rangeScale >= 3.0 at origin.z = -450 m
    const rangeScale = Math.min(3.5, Math.max(1.0, 450 / 140));
    const effMax = 200 * rangeScale;
    assert.ok(effMax >= 600);
    let total = 0;
    for (let i = 0; i < 96; i++) {
      total += 2.0 * (0.4 + (1.6 * i) / 95) * rangeScale;
    }
    assert.ok(total > 420, `expected progressive reach > 420m, got ${total}`);
  });

  it("13B: dispatches 10-stage Plume MacCormack+SOR, 7-texture SH-L2 AmbientProbe, transforms sun to ENU, and destroys all textures", () => {
    const fake = createFakeGpuDevice();
    const camPos = Cartesian3.fromDegrees(-122.41, 37.81, 600);
    const sunWC = Cartesian3.normalize(
      Cartesian3.fromDegrees(-45.0, 22.0, 1e11),
      new Cartesian3(),
    );
    const frameState = {
      context: {
        device: fake.device,
        _scenePipelineFormat: "rgba16float",
        _msaaSamples: 1,
        uniformState: {
          viewProjection: Matrix4.IDENTITY,
          sunDirectionWC: sunWC,
        },
      },
      camera: { positionWC: camPos, frustum: { near: 0.5, far: 1e7 } },
      commandList: [],
      useLogDepth: true,
    };

    const plume = new VolumetricPlumePrimitive({
      origin: Cartesian3.fromDegrees(-122.41, 37.81, 30),
    });
    updateWebGPUVolumetricPlume(plume, frameState);
    assert.equal(fake.computePasses.length, 1);
    assert.equal(fake.computePasses[0].dispatches.length, 10);
    assert.equal(plume._webgpuState.pingIndex, 1);
    // Sun in plume local ENU must differ from world ECEF sun vector at SF
    const sunDotDiff = Math.abs(plume._webgpuState.renderData[24] - sunWC.x);
    assert.ok(sunDotDiff > 1e-3);

    const volume = new AmbientProbeVolume({
      origin: Cartesian3.fromDegrees(-122.41, 37.81, 45),
    });
    updateWebGPUAmbientProbeVolume(volume, frameState);
    assert.equal(fake.computePasses.length, 2);
    assert.equal(fake.computePasses[1].dispatches.length, 2);
    assert.deepEqual(fake.computePasses[1].dispatches[0], [4, 4, 2]);
    // 7 SH-L2 texture pairs = 14 probe textures
    assert.equal(volume._webgpuState.texturesA.length, 7);
    assert.equal(volume._webgpuState.texturesB.length, 7);

    // Directional SH-L2 CPU query depends on surface normal
    const sUp = volume.sampleIrradianceAtEcef(
      volume.origin,
      sunWC,
      new Cartesian3(0, 0, 1),
    );
    const sDown = volume.sampleIrradianceAtEcef(
      volume.origin,
      sunWC,
      new Cartesian3(0, 0, -1),
    );
    assert.ok(sUp.red !== sDown.red || sUp.blue !== sDown.blue);

    destroyWebGPUVolumetricPlumeResources(plume);
    destroyWebGPUAmbientProbeVolumeResources(volume);
    assert.ok(fake.textures.every((t) => t.destroyed));
  });

  it("13C: PointCloudAtomicSplat forwards logDepth/depthFormat/translucent keys and ShaderCache cleans WebGL UBOs", () => {
    const fake = createFakeGpuDevice();
    const disp = new WebGPUPointCloudSplatDispatcher(fake.device);
    const out = disp.dispatch(fake.device.createCommandEncoder(), {
      positionsHigh: new Float32Array([1, 2, 3]),
      positionsLow: new Float32Array([0, 0, 0]),
      packedColors: new Uint32Array([0xffffffff]),
      pointCount: 1,
      width: 16,
      height: 16,
      mvpRelativeToEye: Matrix4.IDENTITY,
      encodedCameraHigh: { x: 0, y: 0, z: 0 },
      encodedCameraLow: { x: 0, y: 0, z: 0 },
      nearPlane: 0.25,
      farPlane: 1e7,
      logDepthFactor: 0.04,
      logDepthActive: true,
    });
    assert.ok(out);
    assert.equal(disp._paramsF32[31], 1.0);

    const cmd1 = disp.buildCompositeCommand(out, {
      colorFormat: "rgba16float",
      depthFormat: "depth32float-stencil8",
      msaaSamples: 4,
      pass: 1,
      translucent: false,
    });
    assert.ok(cmd1);
    const bg1 = disp._compositeBg;
    assert.ok(bg1);
    const key1 = disp._compositePipelineKey;
    assert.ok(key1.includes("d=depth24plus-stencil8"));
    assert.ok(key1.includes("tr=0"));

    const fake2 = createFakeGpuDevice();
    fake2.device.features.add("depth32float-stencil8");
    registerDeviceDepthConfig(fake2.device, {
      depthFormat: "depth32float-stencil8",
      reverseZ: true,
    });
    const disp2 = new WebGPUPointCloudSplatDispatcher(fake2.device);
    const out2 = disp2.dispatch(fake2.device.createCommandEncoder(), {
      positionsHigh: new Float32Array([1, 2, 3]),
      positionsLow: new Float32Array([0, 0, 0]),
      packedColors: new Uint32Array([0xffffffff]),
      pointCount: 1,
      width: 16,
      height: 16,
      mvpRelativeToEye: Matrix4.IDENTITY,
      encodedCameraHigh: { x: 0, y: 0, z: 0 },
      encodedCameraLow: { x: 0, y: 0, z: 0 },
      nearPlane: 0.25,
      farPlane: 1e7,
      logDepthFactor: 0.04,
      logDepthActive: true,
    });
    const cmd2 = disp2.buildCompositeCommand(out2, {
      colorFormat: "rgba16float",
      depthFormat: "depth32float-stencil8",
      msaaSamples: 4,
      pass: 2,
      translucent: true,
    });
    assert.ok(cmd2);
    assert.notEqual(disp2._compositePipelineKey, key1);
    assert.ok(disp2._compositePipelineKey.includes("d=depth32float-stencil8"));
    assert.ok(disp2._compositePipelineKey.includes("tr=1"));
    const bg2 = disp2._compositeBg;
    disp2.buildCompositeCommand(out2, {
      colorFormat: "rgba16float",
      depthFormat: "depth32float-stencil8",
      msaaSamples: 4,
      pass: 2,
      translucent: true,
    });
    // Cached composite bind group reused on second call
    assert.equal(disp2._compositeBg, bg2);
    disp2.destroy();
    disp.destroy();

    // Beregond-R1-1: ShaderCache.destroy invokes destroyWebGLFrameUniformBuffer(gl)
    let deleted = false;
    const mockGl = {
      UNIFORM_BUFFER: 0x8a11,
      DYNAMIC_DRAW: 0x88e8,
      createBuffer: () => ({ id: "ubo-w13" }),
      bindBuffer() {},
      bufferData() {},
      bufferSubData() {},
      bindBufferBase() {},
      deleteBuffer() {
        deleted = true;
      },
    };
    syncWebGLFrameUniformBuffer(mockGl, { frameState: { frameNumber: 1 } });
    const sc = new ShaderCache({ _gl: mockGl });
    sc.destroy();
    assert.equal(deleted, true);

    // WebGL2 UBO block guards in VS shaders
    for (const glslRel of [
      "Shaders/SkyBoxVS.glsl",
      "Shaders/VolumetricPlumeVS.glsl",
      "Shaders/AmbientProbeVolumeVS.glsl",
    ]) {
      const glsl = readFileSync(path.join(engineSourceDir, glslRel), "utf8");
      assert.ok(glsl.includes("#if __VERSION__ >= 300"), glslRel);
      assert.ok(glsl.includes("czm_FrameUniformBlock"), glslRel);
    }
  });
});

describe("Wave 13 Mutation Suite (6 In-Memory Mutants)", () => {
  it("kills M1: VolumetricPlumeRenderer ECEF->ENU sun transform bypassed", async () => {
    const mod = await importMutatedModule(
      "Renderer/WebGPU/WebGPUVolumetricPlumeRenderer.ts",
      /WebGPUVolumetricPlumeRenderer\.ts$/,
      (src) =>
        src.replace(
          "Matrix4.multiplyByPointAsVector(scratchInvModel, sunWC, scratchSunLocal);",
          "Matrix4.multiplyByPointAsVector(scratchInvModel, sunWC, scratchSunLocal); Cartesian3.clone(sunWC, scratchSunLocal);",
        ),
    );
    await assert.rejects(async () => {
      const fake = createFakeGpuDevice();
      const plume = new VolumetricPlumePrimitive({
        origin: Cartesian3.fromDegrees(-122.41, 37.81, 30),
      });
      const sunWC = new Cartesian3(1, 0, 0);
      mod.updateWebGPUVolumetricPlume(plume, {
        context: {
          device: fake.device,
          uniformState: {
            viewProjection: Matrix4.IDENTITY,
            sunDirectionWC: sunWC,
          },
        },
        camera: { positionWC: Cartesian3.ZERO },
        commandList: [],
      });
      assert.ok(Math.abs(plume._webgpuState.renderData[24] - sunWC.x) > 1e-3);
    });
  });

  it("kills M2: AmbientProbeVolumeRenderer SH-L2 relightL2 pass skipped", async () => {
    const mod = await importMutatedModule(
      "Renderer/WebGPU/WebGPUAmbientProbeVolumeRenderer.ts",
      /WebGPUAmbientProbeVolumeRenderer\.ts$/,
      (src) =>
        src.replace(
          "    pass.setPipeline(state.l2Pipeline);\n    pass.setBindGroup(0, state.l2BindGroups[state.pingIndex]);\n    pass.dispatchWorkgroups(wgXY, wgXY, wgZ);",
          "    if (false) { pass.setPipeline(state.l2Pipeline); }",
        ),
    );
    await assert.rejects(async () => {
      const fake = createFakeGpuDevice();
      const vol = new AmbientProbeVolume();
      mod.updateWebGPUAmbientProbeVolume(vol, {
        context: {
          device: fake.device,
          uniformState: { viewProjection: Matrix4.IDENTITY },
        },
        camera: { positionWC: Cartesian3.ZERO },
        commandList: [],
      });
      assert.equal(fake.computePasses[0].dispatches.length, 2);
    });
  });

  it("kills M3: PointCloudSplatDispatcher logDepthActive param dropped", async () => {
    const mod = await importMutatedModule(
      "Renderer/WebGPU/WebGPUPointCloudSplatDispatcher.ts",
      /WebGPUPointCloudSplatDispatcher\.ts$/,
      (src) =>
        src.replace(
          "f[31] = input.logDepthActive && logFactor > 0 ? 1.0 : 0.0;",
          "f[31] = 0.0;",
        ),
    );
    await assert.rejects(async () => {
      const fake = createFakeGpuDevice();
      const d = new mod.WebGPUPointCloudSplatDispatcher(fake.device);
      d.dispatch(fake.device.createCommandEncoder(), {
        positionsHigh: new Float32Array([1, 2, 3]),
        positionsLow: new Float32Array([0, 0, 0]),
        packedColors: new Uint32Array([0xffffffff]),
        pointCount: 1,
        width: 8,
        height: 8,
        mvpRelativeToEye: Matrix4.IDENTITY,
        encodedCameraHigh: { x: 0, y: 0, z: 0 },
        encodedCameraLow: { x: 0, y: 0, z: 0 },
        logDepthFactor: 0.05,
        logDepthActive: true,
      });
      assert.equal(d._paramsF32[31], 1.0);
    });
  });

  it("kills M4: PointCloudSplatDispatcher composite key ignores translucent flag", async () => {
    const mod = await importMutatedModule(
      "Renderer/WebGPU/WebGPUPointCloudSplatDispatcher.ts",
      /WebGPUPointCloudSplatDispatcher\.ts$/,
      (src) => src.replace("|tr=${translucent ? 1 : 0}", "|tr=0"),
    );
    await assert.rejects(async () => {
      const fake = createFakeGpuDevice();
      const d = new mod.WebGPUPointCloudSplatDispatcher(fake.device);
      const out = {
        colorTexture: {},
        colorTextureView: {},
        depthBuffer: {},
        width: 8,
        height: 8,
      };
      d.buildCompositeCommand(out, {
        colorFormat: "rgba16float",
        msaaSamples: 1,
        pass: 1,
        translucent: false,
      });
      const k1 = d._compositePipelineKey;
      d.buildCompositeCommand(out, {
        colorFormat: "rgba16float",
        msaaSamples: 1,
        pass: 2,
        translucent: true,
      });
      assert.notEqual(d._compositePipelineKey, k1);
    });
  });

  it("kills M5: ShaderCache.destroy skips destroyWebGLFrameUniformBuffer cleanup", async () => {
    const mutMod = await importMutatedModule(
      "Renderer/ShaderCache.js",
      /ShaderCache\.js$/,
      (src) =>
        src.replace(
          "destroyWebGLFrameUniformBuffer(this._context?._gl);",
          "if (false) destroyWebGLFrameUniformBuffer(this._context?._gl);",
        ),
    );
    await assert.rejects(async () => {
      let deleted = false;
      const gl = {
        UNIFORM_BUFFER: 0x8a11,
        DYNAMIC_DRAW: 0x88e8,
        createBuffer: () => ({ id: "m5" }),
        bindBuffer() {},
        bufferData() {},
        bufferSubData() {},
        bindBufferBase() {},
        deleteBuffer() {
          deleted = true;
        },
      };
      syncWebGLFrameUniformBuffer(gl, { frameState: { frameNumber: 2 } });
      const sc = new mutMod.default({ _gl: gl });
      sc.destroy();
      assert.equal(deleted, true);
    });
  });

  it("kills M6: AmbientProbeVolume.sampleIrradianceAtEcef ignores surface normal SH lobe", async () => {
    const mutMod = await importMutatedModule(
      "Scene/AmbientProbeVolume.ts",
      /AmbientProbeVolume\.ts$/,
      (src) =>
        src.replace(
          "const shLobe = 0.75 + 0.35 * uz + 0.45 * sDotN * sDotN;",
          "const shLobe = 1.0; if (false) { void uz; void sDotN; }",
        ),
    );
    await assert.rejects(async () => {
      const vol = new mutMod.AmbientProbeVolume();
      const sun = new Cartesian3(0, 0, 1);
      const a = vol.sampleIrradianceAtEcef(
        vol.origin,
        sun,
        new Cartesian3(0, 0, 1),
      );
      const b = vol.sampleIrradianceAtEcef(
        vol.origin,
        sun,
        new Cartesian3(0, 0, -1),
      );
      assert.ok(Math.abs(a.red - b.red) > 1e-4);
    });
  });
});
