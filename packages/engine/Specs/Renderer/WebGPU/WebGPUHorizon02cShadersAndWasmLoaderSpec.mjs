import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import {
  createFakeGpuDevice,
  engineSourceDir,
  ensureWave11HooksRegistered,
  importBundledTs,
  importEngine,
  loadNagaAndPreprocess,
} from "./wave11SpecHarness.mjs";

ensureWave11HooksRegistered();
const { naga, preprocess } = await loadNagaAndPreprocess();
const { ShaderDefineExt } = await importBundledTs(
  "Renderer/WebGPU/WebGPUShaderDefines.ts",
);

const { default: Cartesian3 } = await importEngine("Core/Cartesian3.js");
const { default: CullFace } = await importEngine("Scene/CullFace.js");
const { default: Matrix4 } = await importEngine("Core/Matrix4.js");
const { default: WasmFeatureDetection } = await importEngine(
  "Core/WasmFeatureDetection.js",
);
const { default: WasmLoader } = await importEngine("Scene/WasmLoader.js");
const { default: VolumetricPlumePrimitive } = await importEngine(
  "Scene/VolumetricPlumePrimitive.js",
);

const {
  FOG_TEMPORAL_UNIFORMS_BYTES,
  FOG_TEMPORAL_UNIFORMS_FLOATS,
  WebGPUVolumetricFogRenderer,
} = await importBundledTs("Renderer/WebGPU/WebGPUVolumetricFogRenderer.ts");
const {
  updateWebGPUVolumetricPlume,
  warmPlumeRenderPipelineAsync,
  destroyWebGPUVolumetricPlumeResources,
} = await importBundledTs("Renderer/WebGPU/WebGPUVolumetricPlumeRenderer.ts");
const { executeSSR, destroySSRResources } = await importBundledTs(
  "Renderer/WebGPU/WebGPUSSREffect.ts",
);
const { registerDeviceDepthConfig } = await importBundledTs(
  "Renderer/WebGPU/WebGPUDeviceInvalidationBus.ts",
);

describe("Horizon 0.2c: Shader / Physics Correctness & WasmLoader", () => {
  afterEach(() => {
    WasmFeatureDetection._setRelaxedSIMDSupportForTest(null);
    WasmFeatureDetection._setTailCallSupportForTest(null);
    WasmFeatureDetection._setExtendedConstSupportForTest(null);
    WasmLoader._setCesiumWasmForTest(null);
  });

  it("1. Validates all modified WGSL shaders with Naga (with f16 capability note if unsupported by CLI)", () => {
    // The fog's compute module is validated as the engine assembles it: the
    // chunks named in WebGPUVolumetricFogResources.ts's
    // VOLUMETRIC_FOG_COMPUTE_SOURCE template, in that order, each read from
    // the .wgsl beside the .js it imports, then preprocessed with defines 0
    // as WebGPUShaderModuleCache.getOrCreate does for that source.
    const fogResourcesDir = path.join(engineSourceDir, "Renderer/WebGPU");
    const fogResources = readFileSync(
      path.join(fogResourcesDir, "WebGPUVolumetricFogResources.ts"),
      "utf8",
    );
    const fogTemplate = fogResources.match(
      /const VOLUMETRIC_FOG_COMPUTE_SOURCE = `([^`]*)`;/,
    );
    assert.ok(fogTemplate, "VOLUMETRIC_FOG_COMPUTE_SOURCE template not found");
    const fogChunks = [...fogTemplate[1].matchAll(/\$\{(\w+)\}/g)].map(
      ([, name]) => {
        const from = fogResources.match(
          new RegExp(`import ${name} from "([^"]+)\\.js";`),
        );
        assert.ok(from, `no import for ${name}`);
        return path.join(fogResourcesDir, `${from[1]}.wgsl`);
      },
    );
    assert.ok(
      fogChunks.some((p) => p.endsWith("VolumetricFog.wgsl")) &&
        fogChunks.some((p) => p.endsWith("CloudDensityDomain.wgsl")),
      "the fog module carries VolumetricFog.wgsl and the CloudDensityDomain chunk",
    );
    const volFogModule = fogChunks
      .map((p) => readFileSync(p, "utf8"))
      .join("\n");
    assert.doesNotThrow(
      () => naga.validate_wgsl(volFogModule),
      "VolumetricFog.wgsl must pass Naga WGSL validation",
    );
    assert.doesNotThrow(
      () => naga.validate_wgsl(preprocess(volFogModule, 0, 0, 0)),
      "VolumetricFog.wgsl must pass Naga WGSL validation (preprocessed, defines 0)",
    );

    for (const rel of [
      "Shaders/WebGPU/Primitive/VolumetricPlumeRaymarch.wgsl",
      "Shaders/WebGPU/PostProcess/ScreenSpaceReflections.wgsl",
    ]) {
      let src = readFileSync(path.join(engineSourceDir, rel), "utf8");
      if (rel.endsWith("ScreenSpaceReflections.wgsl")) {
        src = preprocess(src, 0, 0, 0);
      }
      assert.doesNotThrow(
        () => naga.validate_wgsl(src),
        `${rel} must pass Naga WGSL validation`,
      );
    }

    const ssrRaw = readFileSync(
      path.join(
        engineSourceDir,
        "Shaders/WebGPU/PostProcess/ScreenSpaceReflections.wgsl",
      ),
      "utf8",
    );
    const ssrF16 = preprocess(ssrRaw, 0, 0, ShaderDefineExt.SHADER_F16);
    // Naga's current build may lack `enable f16;` extension support; if so, validate syntax by lowering f16 keywords.
    try {
      naga.validate_wgsl(ssrF16);
    } catch (err) {
      const msg = String(err?.message ?? err);
      assert.match(msg, /f16/i);
      const lowered = ssrF16
        .replace(/^\s*enable\s+f16\s*;\s*$/m, "")
        .replace(/\bf16\b/g, "f32")
        .replace(/vec([234])<f16>/g, "vec$1<f32>")
        .replace(/(\d+\.\d+|\d+)h\b/g, "$1");
      assert.doesNotThrow(
        () => naga.validate_wgsl(lowered),
        "ScreenSpaceReflections (SHADER_F16) must pass lowered Naga WGSL validation",
      );
    }
  });

  it("2. VolumetricFog tracks f64 cameraDelta/RTE prevVP for prevCamDist and emits depthMode 2 on Forward-Z", () => {
    assert.equal(FOG_TEMPORAL_UNIFORMS_FLOATS, 48);
    assert.equal(FOG_TEMPORAL_UNIFORMS_BYTES, 192);

    const fake = createFakeGpuDevice();
    const renderer = new WebGPUVolumetricFogRenderer(fake.device);
    const context = {
      device: fake.device,
      _logDepthWriteEnabled: false,
      _reverseZ: false,
      drawingBufferWidth: 640,
      drawingBufferHeight: 360,
      uniformState: {
        inverseViewProjection: Matrix4.IDENTITY,
        previousViewProjection: new Float64Array([
          1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -6378137, 0, -1000, 1,
        ]),
      },
    };
    const fogScene = {
      globe: { _ellipsoid: { radii: { x: 6378137, y: 6378137, z: 6356752 } } },
    };

    // Frame 1 at p0
    const cam0 = new Cartesian3(6378137, 0, 1000);
    renderer.update(
      context,
      {
        useLogDepth: false,
        camera: {
          positionWC: cam0,
          frustum: { near: 1.0, far: 1e6 },
          viewMatrix: Matrix4.IDENTITY,
        },
        atmosphericConditions: {
          volumetricFog: { enabled: true, temporal: true },
        },
      },
      fogScene,
    );

    // Frame 2 shifted by (120, -45, 30) in f64
    const cam1 = new Cartesian3(6378137 + 120, -45, 1030);
    renderer.update(
      context,
      {
        useLogDepth: false,
        camera: {
          positionWC: cam1,
          frustum: { near: 1.0, far: 1e6 },
          viewMatrix: Matrix4.IDENTITY,
        },
        atmosphericConditions: {
          volumetricFog: { enabled: true, temporal: true },
        },
      },
      fogScene,
    );

    const td = renderer._resources.temporalUniformData;
    assert.equal(td.length, 48);
    assert.equal(td[44], 120);
    assert.equal(td[45], -45);
    assert.equal(td[46], 30);
    // Column 3 folded with prevCam (cam0 = [6378137, 0, 1000]) -> [0, 0, 0, 1]
    assert.equal(td[12], 0);
    assert.equal(td[13], 0);
    assert.equal(td[14], 0);
    assert.equal(td[15], 1);

    // Composite depthMode polarity: 2 = forward-Z hyperbolic (even when frameState.useLogDepth omitted)
    const dummyView = { label: "v" };
    const fogConds = { volumetricFog: { enabled: true } };
    assert.equal(
      renderer.composite(
        context,
        {
          camera: { frustum: { near: 1, far: 1e6 } },
          atmosphericConditions: fogConds,
        },
        dummyView,
        dummyView,
        dummyView,
        "bgra8unorm",
      ),
      true,
    );
    assert.equal(renderer._resources.compositeUniformData[19], 2);

    // Log depth active -> depthMode === 0
    context._logDepthWriteEnabled = true;
    renderer.composite(
      context,
      {
        useLogDepth: true,
        camera: { frustum: { near: 1, far: 1e6 } },
        atmosphericConditions: fogConds,
      },
      dummyView,
      dummyView,
      dummyView,
      "bgra8unorm",
    );
    assert.equal(renderer._resources.compositeUniformData[19], 0);

    // Reverse-Z active (no log depth) -> depthMode === 1
    context._logDepthWriteEnabled = false;
    context._reverseZ = true;
    renderer.composite(
      context,
      {
        useLogDepth: false,
        camera: { frustum: { near: 1, far: 1e6 } },
        atmosphericConditions: fogConds,
      },
      dummyView,
      dummyView,
      dummyView,
      "bgra8unorm",
    );
    assert.equal(renderer._resources.compositeUniformData[19], 1);

    // Confirm WGSL uses RTE offsetFromPrevCam instead of worldAnchor - cameraAndInner
    const fogWgsl = readFileSync(
      path.join(engineSourceDir, "Shaders/WebGPU/Compute/VolumetricFog.wgsl"),
      "utf8",
    );
    assert.ok(fogWgsl.includes("let prevCamDist = length(offsetFromPrevCam);"));
    assert.ok(!fogWgsl.includes("length(worldAnchor - t.cameraAndInner.xyz)"));
    renderer.destroy();
  });

  it("3. VolumetricPlume uses front-face culling, Reverse-Z depth polarity, and analytic slab intersection", async () => {
    const fake = createFakeGpuDevice();
    registerDeviceDepthConfig(fake.device, {
      depthFormat: "depth32float-stencil8",
      reverseZ: true,
    });
    try {
      const plume = new VolumetricPlumePrimitive({
        origin: Cartesian3.fromDegrees(-122.41, 37.81, 30),
      });
      const fs = {
        context: {
          device: fake.device,
          _scenePipelineFormat: "bgra8unorm",
          _msaaSamples: 1,
          _logDepthWriteEnabled: true,
          uniformState: {
            viewProjection: Matrix4.IDENTITY,
            sunDirectionWC: new Cartesian3(0.3, 0.4, 0.86),
          },
        },
        camera: {
          positionWC: Cartesian3.fromDegrees(-122.41, 37.81, 600),
          frustum: { near: 0.5, far: 1e7 },
        },
        commandList: [],
        useLogDepth: true,
      };
      updateWebGPUVolumetricPlume(plume, fs);
      const outsidePipe = fake.pipelines.find((p) => p.kind === "render");
      assert.equal(outsidePipe.desc.primitive.cullMode, "back");
      assert.notEqual(outsidePipe.desc.depthStencil.depthCompare, "always");
      // Reverse-Z must disable logFactor in heatAndLogDepth.w
      assert.equal(plume._webgpuState.renderData[35], 0);

      // Move camera inside the plume bounding box -> front-face cull + depth always
      fs.camera.positionWC = Cartesian3.fromDegrees(-122.41, 37.81, 30);
      updateWebGPUVolumetricPlume(plume, fs);
      const insidePipe = fake.pipelines
        .filter((p) => p.kind === "render")
        .at(-1);
      assert.equal(insidePipe.desc.primitive.cullMode, "front");
      assert.equal(insidePipe.desc.depthStencil.depthCompare, "always");

      await warmPlumeRenderPipelineAsync(
        fake.device,
        plume._webgpuState,
        "rgba16float",
        "depth32float-stencil8",
        1,
        true,
      );
      const warmPipe = fake.pipelines.at(-1);
      assert.equal(warmPipe.desc.primitive.cullMode, "front");
      destroyWebGPUVolumetricPlumeResources(plume);
    } finally {
      registerDeviceDepthConfig(fake.device, {
        depthFormat: "depth24plus-stencil8",
        reverseZ: false,
      });
    }

    // WebGL2 renderer source checks CullFace.FRONT
    const glRendererSrc = readFileSync(
      path.join(engineSourceDir, "Renderer/WebGLVolumetricPlumeRenderer.js"),
      "utf8",
    );
    assert.match(glRendererSrc, /face:\s*CullFace\.FRONT/);
    assert.equal(typeof CullFace.FRONT, "number");

    const wgsl = readFileSync(
      path.join(
        engineSourceDir,
        "Shaders/WebGPU/Primitive/VolumetricPlumeRaymarch.wgsl",
      ),
      "utf8",
    );
    const glsl = readFileSync(
      path.join(engineSourceDir, "Shaders/VolumetricPlumeFS.glsl"),
      "utf8",
    );
    assert.ok(wgsl.includes("if (OVR_REVERSE_Z)"));
    assert.ok(wgsl.includes("let tEnter = max(tNear, 0.0);"));
    assert.ok(glsl.includes("float tEnter = max(tNear, 0.0);"));
  });

  it("4. SSR guards clipPos.w <= 0 and sky neighbor depth and accepts HDR rgba16float target", async () => {
    const ssrRaw = readFileSync(
      path.join(
        engineSourceDir,
        "Shaders/WebGPU/PostProcess/ScreenSpaceReflections.wgsl",
      ),
      "utf8",
    );
    for (const [label, src] of [
      ["ScreenSpaceReflections (f32)", preprocess(ssrRaw, 0, 0, 0)],
      [
        "ScreenSpaceReflections (f16)",
        preprocess(ssrRaw, 0, 0, ShaderDefineExt.SHADER_F16),
      ],
    ]) {
      assert.ok(
        src.includes("if (clipPos.w <= 1.0e-6)"),
        `${label} must guard behind-camera clipPos.w`,
      );
      assert.ok(
        src.includes("if (!isSsrSkyDepth(depthDxPos))"),
        `${label} must guard depthDx against sky texels`,
      );
    }

    const fake = createFakeGpuDevice();
    const ctx = {
      _device: fake.device,
      _canvas: { width: 128, height: 128 },
      presentationFormat: "bgra8unorm",
      uniformState: {
        projection: Matrix4.IDENTITY,
        inverseProjection: Matrix4.IDENTITY,
      },
    };
    const dummyView = {};
    executeSSR(
      ctx,
      { context: ctx },
      dummyView,
      dummyView,
      dummyView,
      dummyView,
      {},
      "rgba16float",
    );
    const hdrPipe = fake.pipelines.find((p) => p.kind === "render");
    assert.equal(hdrPipe.desc.fragment.targets[0].format, "rgba16float");
    destroySSRResources(ctx);
  });

  it("5. WasmFeatureDetection probes +tail-call/+extended-const and WasmLoader decouples relaxed-simd and latches failures", async () => {
    assert.equal(WasmFeatureDetection.checkTailCallSupport(), true);
    assert.equal(WasmFeatureDetection.checkExtendedConstSupport(), true);
    assert.equal(
      WebAssembly.validate(WasmFeatureDetection.TAIL_CALL_TEST_BYTES),
      true,
    );
    assert.equal(
      WebAssembly.validate(WasmFeatureDetection.EXTENDED_CONST_TEST_BYTES),
      true,
    );

    // Tail-call missing blocks load
    WasmFeatureDetection._setTailCallSupportForTest(false);
    assert.equal(await WasmLoader.loadCesiumWasm("tail-gate"), false);
    WasmLoader._setCesiumWasmForTest(null);
    WasmFeatureDetection._setTailCallSupportForTest(null);

    // Extended-const missing blocks load
    WasmFeatureDetection._setExtendedConstSupportForTest(false);
    assert.equal(await WasmLoader.loadCesiumWasm("ext-gate"), false);
    WasmLoader._setCesiumWasmForTest(null);
    WasmFeatureDetection._setExtendedConstSupportForTest(null);

    // Decoupled requireRelaxedSimd: false bypasses relaxed-simd gate
    WasmFeatureDetection._setRelaxedSIMDSupportForTest(false);
    assert.equal(await WasmLoader.loadCesiumWasm("strict-relaxed"), false);
    WasmLoader._setCesiumWasmForTest(null);

    let warnCount = 0;
    const prevWarn = console.warn;
    console.warn = () => {
      warnCount++;
    };
    try {
      const bogusUrl = pathToFileURL(
        path.join(engineSourceDir, "nonexistent_cesium_wasm_probe_12345.mjs"),
      ).href;
      // Transient fetch/import error remains retryable (no permanent latch)
      assert.equal(
        await WasmLoader.loadCesiumWasm("relaxed-opt-out", bogusUrl, {
          requireRelaxedSimd: false,
        }),
        false,
      );
      assert.equal(
        await WasmLoader.loadCesiumWasm("relaxed-opt-out-retry", bogusUrl, {
          requireRelaxedSimd: false,
        }),
        false,
      );
      assert.equal(
        warnCount,
        2,
        "transient failure must stay retryable and warn on each attempt",
      );

      // Permanent WebAssembly.CompileError latches unavailability so retries skip re-compiling
      const badWasmUrl = `data:text/javascript,${encodeURIComponent(
        "export default () => WebAssembly.compile(new Uint8Array([0, 1, 2, 3]));",
      )}`;
      assert.equal(
        await WasmLoader.loadCesiumWasm("compile-error-latch", badWasmUrl, {
          requireRelaxedSimd: false,
        }),
        false,
      );
      assert.equal(warnCount, 3);

      WasmFeatureDetection._setRelaxedSIMDSupportForTest(true);
      const latched = await WasmLoader.loadCesiumWasm(
        "should-stay-latched",
        badWasmUrl,
      );
      assert.equal(latched, false);
      assert.equal(
        warnCount,
        3,
        "latched CompileError must not retry import or re-warn",
      );
    } finally {
      console.warn = prevWarn;
    }
  });
});
