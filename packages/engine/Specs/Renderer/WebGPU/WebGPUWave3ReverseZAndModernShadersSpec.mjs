import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { before, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { transformSync } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../../../..");
const engineSourceDir = path.join(repoRoot, "packages/engine/Source");
const engineSourcePrefix = pathToFileURL(engineSourceDir + path.sep).href;

globalThis.GPUShaderStage ??= {
  VERTEX: 1,
  FRAGMENT: 2,
  COMPUTE: 4,
};
globalThis.GPUBufferUsage ??= {
  MAP_READ: 0x0001,
  MAP_WRITE: 0x0002,
  COPY_SRC: 0x0004,
  COPY_DST: 0x0008,
  INDEX: 0x0010,
  VERTEX: 0x0020,
  UNIFORM: 0x0040,
  STORAGE: 0x0080,
  INDIRECT: 0x0100,
  QUERY_RESOLVE: 0x0200,
};
globalThis.GPUTextureUsage ??= {
  COPY_SRC: 0x01,
  COPY_DST: 0x02,
  TEXTURE_BINDING: 0x04,
  STORAGE_BINDING: 0x08,
  RENDER_ATTACHMENT: 0x10,
};
globalThis.GPUColorWrite ??= {
  RED: 0x1,
  GREEN: 0x2,
  BLUE: 0x4,
  ALPHA: 0x8,
  ALL: 0xf,
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (err) {
      if (
        err?.code === "ERR_MODULE_NOT_FOUND" &&
        specifier.endsWith(".js") &&
        context.parentURL?.startsWith("file:")
      ) {
        const tsCandidate = new URL(
          `${specifier.slice(0, -3)}.ts`,
          context.parentURL,
        );
        if (existsSync(fileURLToPath(tsCandidate))) {
          return { url: tsCandidate.href, shortCircuit: true };
        }
      }
      throw err;
    }
  },
  load(url, context, nextLoad) {
    if (url.startsWith(engineSourcePrefix) && url.endsWith(".ts")) {
      const tsSource = readFileSync(fileURLToPath(url), "utf8");
      const { code } = transformSync(tsSource, {
        loader: "ts",
        format: "esm",
        target: "es2022",
      });
      return { format: "module", source: code, shortCircuit: true };
    }
    if (url.startsWith(engineSourcePrefix) && url.endsWith(".js")) {
      return nextLoad(url, { ...context, format: "module" });
    }
    return nextLoad(url, context);
  },
});

function createMockDevice({
  reverseZ = false,
  depthFormat = reverseZ ? "depth32float-stencil8" : "depth24plus-stencil8",
  features = [],
  asyncMode = false,
} = {}) {
  const featureSet = new Set(features);
  if (depthFormat === "depth32float-stencil8") {
    featureSet.add("depth32float-stencil8");
  }
  const shaderModules = [];
  const syncRenderCalls = [];
  const asyncRenderCalls = [];
  const syncComputeCalls = [];
  const pendingResolvers = [];

  const device = {
    features: {
      has: (f) => featureSet.has(f),
    },
    limits: {
      maxStorageBufferBindingSize: 1073741824,
      maxBufferSize: 1073741824,
      maxSampledTexturesPerShaderStage: 32,
      maxSamplersPerShaderStage: 32,
    },
    createShaderModule({ label, code }) {
      const mod = { label, code };
      shaderModules.push(mod);
      return mod;
    },
    createBindGroupLayout(desc) {
      return { label: desc?.label, entries: desc?.entries ?? [] };
    },
    createPipelineLayout(desc) {
      return { label: desc?.label, bindGroupLayouts: desc?.bindGroupLayouts };
    },
    createRenderPipeline(desc) {
      const pipeline = { kind: "sync-render", desc };
      syncRenderCalls.push(desc);
      return pipeline;
    },
    createComputePipeline(desc) {
      const pipeline = { kind: "sync-compute", desc };
      syncComputeCalls.push(desc);
      return pipeline;
    },
    createBindGroup(desc) {
      return { desc };
    },
    createBuffer(desc) {
      return {
        label: desc.label,
        size: desc.size,
        usage: desc.usage,
        destroy() {},
      };
    },
    createTexture(desc) {
      const tex = {
        label: desc.label,
        format: desc.format,
        sampleCount: desc.sampleCount ?? 1,
        width: Array.isArray(desc.size) ? desc.size[0] : desc.size.width,
        height: Array.isArray(desc.size) ? desc.size[1] : desc.size.height,
        createView(viewDesc) {
          return { texture: tex, textureFormat: desc.format, viewDesc };
        },
        destroy() {},
      };
      return tex;
    },
    createSampler(desc) {
      return { desc };
    },
    pushErrorScope() {},
    popErrorScope: async () => null,
    queue: {
      writeBuffer() {},
      writeTexture() {},
      submit() {},
    },
  };

  if (asyncMode) {
    device.createRenderPipelineAsync = (desc) => {
      asyncRenderCalls.push(desc);
      return new Promise((resolve, reject) => {
        pendingResolvers.push({ desc, resolve, reject });
      });
    };
    device.createComputePipelineAsync = async (desc) => ({
      kind: "async-compute",
      desc,
    });
  } else {
    device.createRenderPipelineAsync = async (desc) => {
      const pipeline = { kind: "async-render", desc };
      asyncRenderCalls.push(desc);
      return pipeline;
    };
    device.createComputePipelineAsync = async (desc) => {
      const pipeline = { kind: "async-compute", desc };
      syncComputeCalls.push(desc);
      return pipeline;
    };
  }

  return {
    device,
    shaderModules,
    syncRenderCalls,
    asyncRenderCalls,
    syncComputeCalls,
    pendingResolvers,
  };
}

describe("Wave 3: 32-bit Reverse-Z, Early-Z restoration, WGSL overrides, subgroups, and async pipelines", () => {
  let WebGPUFeatureFlags;
  let ClipSpaceConvention;
  let Matrix4;
  let Cartesian3;
  let Cartesian4;
  let PerspectiveOffCenterFrustum;
  let OrthographicOffCenterFrustum;
  let DepthConfig;
  let WebGPURenderPipelineCache;
  let WebGPUComputePipelineCache;
  let WebGPUModelPipelineCache;
  let PostProcessEffects;
  let WebGPUAutoExposure;
  let WebGPUHiZOcclusionDispatcher;
  let WebGPURenderTarget;

  before(async () => {
    ({ WebGPUFeatureFlags } =
      await import("../../../Source/Renderer/WebGPU/WebGPUFeatureFlags.js"));
    ({ default: ClipSpaceConvention } =
      await import("../../../../core/Source/ClipSpaceConvention.js"));
    ({ default: Matrix4 } = await import("../../../../core/Source/Matrix4.js"));
    ({ default: Cartesian3 } =
      await import("../../../../core/Source/Cartesian3.js"));
    ({ default: Cartesian4 } =
      await import("../../../../core/Source/Cartesian4.js"));
    ({ default: PerspectiveOffCenterFrustum } =
      await import("../../../../core/Source/PerspectiveOffCenterFrustum.js"));
    ({ default: OrthographicOffCenterFrustum } =
      await import("../../../../core/Source/OrthographicOffCenterFrustum.js"));
    DepthConfig =
      await import("../../../Source/Renderer/WebGPU/WebGPUDepthConfig.js");
    ({ WebGPURenderPipelineCache } =
      await import("../../../Source/Renderer/WebGPU/WebGPURenderPipelineCache.js"));
    ({ WebGPUComputePipelineCache } =
      await import("../../../Source/Renderer/WebGPU/WebGPUComputePipelineCache.js"));
    ({ default: WebGPUModelPipelineCache } =
      await import("../../../Source/Renderer/WebGPU/WebGPUModelPipelineCache.js"));
    PostProcessEffects =
      await import("../../../Source/Renderer/WebGPU/WebGPUPostProcessEffects.js");
    ({ WebGPUAutoExposure } =
      await import("../../../Source/Renderer/WebGPU/WebGPUAutoExposure.js"));
    ({ WebGPUHiZOcclusionDispatcher } =
      await import("../../../Source/Renderer/WebGPU/WebGPUHiZOcclusionDispatcher.js"));
    ({ default: WebGPURenderTarget } =
      await import("../../../Source/Renderer/WebGPU/WebGPURenderTarget.js"));
  });

  it("Pillar 1: requests modern WebGPU optional features and 1 GiB maxStorageBufferBindingSize", () => {
    const flags = new WebGPUFeatureFlags();
    const defaultModernFeatures = new Set([
      "depth-clip-control",
      "texture-formats-tier2",
      "float32-blendable",
      "float32-filterable",
      "subgroups",
      "shader-f16",
      "clip-distances",
    ]);
    const allModernFeatures = new Set([
      "depth32float-stencil8",
      ...defaultModernFeatures,
    ]);
    const adapter = {
      features: { has: (f) => allModernFeatures.has(f) },
    };
    const requested = flags.buildRequestList(adapter);
    for (const f of defaultModernFeatures) {
      assert.ok(
        requested.includes(f),
        `expected optional feature list to include ${f}`,
      );
    }
    assert.ok(
      !requested.includes("depth32float-stencil8"),
      "default request list keeps depth32float-stencil8 opt-in via useReverseZ",
    );

    const revZRequested = flags.buildRequestList(adapter, [
      "depth32float-stencil8",
    ]);
    assert.ok(
      revZRequested.includes("depth32float-stencil8"),
      "explicit reverse-Z opt-in includes depth32float-stencil8 when supported",
    );

    const minimalRequested = flags.buildRequestList({
      features: { has: () => false },
    });
    assert.equal(minimalRequested.length, 0);

    const poolSrc = readFileSync(
      path.join(engineSourceDir, "Renderer/WebGPU/WebGPUDevicePool.ts"),
      "utf8",
    );
    assert.match(poolSrc, /1073741824/);
    assert.match(poolSrc, /maxStorageBufferBindingSize/);
  });

  it("Pillar 2A: Matrix4 & Frustum WEBGPU_REVERSE_Z map near -> 1, far -> 0 with full planetary f32 precision", async () => {
    assert.equal(ClipSpaceConvention.WEBGPU_REVERSE_Z.name, "webgpu-reverse-z");
    assert.equal(ClipSpaceConvention.WEBGPU_REVERSE_Z.nearDepth, 1);
    assert.equal(ClipSpaceConvention.WEBGPU_REVERSE_Z.farDepth, 0);
    assert.equal(ClipSpaceConvention.WEBGPU_REVERSE_Z.reverseZ, true);

    const near = 0.1;
    const far = 1.0e10;
    const projRev = Matrix4.computePerspectiveOffCenter(
      -0.1,
      0.1,
      -0.1,
      0.1,
      near,
      far,
      new Matrix4(),
      ClipSpaceConvention.WEBGPU_REVERSE_Z,
    );
    const projFwd = Matrix4.computePerspectiveOffCenter(
      -0.1,
      0.1,
      -0.1,
      0.1,
      near,
      far,
      new Matrix4(),
      ClipSpaceConvention.WEBGPU,
    );

    const projectEyeZ = (m, eyeDistance) => {
      const clip = Matrix4.multiplyByVector(
        m,
        new Cartesian4(0, 0, -eyeDistance, 1),
        new Cartesian4(),
      );
      return Math.fround(clip.z / clip.w);
    };

    assert.ok(Math.abs(projectEyeZ(projRev, near) - 1.0) < 1e-6);
    assert.ok(Math.abs(projectEyeZ(projRev, far) - 0.0) < 1e-6);
    assert.ok(Math.abs(projectEyeZ(projFwd, near) - 0.0) < 1e-6);
    assert.ok(Math.abs(projectEyeZ(projFwd, far) - 1.0) < 1e-6);

    // At 50 km and 1,000 km with near = 0.1 m, Forward-Z f32 collapses to 1.0,
    // whereas Reverse-Z f32 cleanly separates meter-scale deltas in one frustum.
    const zRev50kmA = projectEyeZ(projRev, 50000.0);
    const zRev50kmB = projectEyeZ(projRev, 50000.5);
    assert.ok(
      zRev50kmA > zRev50kmB,
      `expected Reverse-Z f32 separation at 50 km (${zRev50kmA} vs ${zRev50kmB})`,
    );
    const zRev1000kmA = projectEyeZ(projRev, 1.0e6);
    const zRev1000kmB = projectEyeZ(projRev, 1.0001e6);
    assert.ok(
      zRev1000kmA > zRev1000kmB,
      `expected Reverse-Z f32 separation at 1,000 km (${zRev1000kmA} vs ${zRev1000kmB})`,
    );

    // Infinite perspective Reverse-Z maps near -> 1.0 and d -> inf -> 0.0.
    const infRev = Matrix4.computeInfinitePerspectiveOffCenter(
      -0.1,
      0.1,
      -0.1,
      0.1,
      near,
      new Matrix4(),
      ClipSpaceConvention.WEBGPU_REVERSE_Z,
    );
    assert.ok(Math.abs(projectEyeZ(infRev, near) - 1.0) < 1e-6);
    assert.ok(Math.abs(projectEyeZ(infRev, 10.0) - 0.01) < 1e-6);

    // Orthographic Reverse-Z maps near -> 1.0 and far -> 0.0.
    const orthoRev = Matrix4.computeOrthographicOffCenter(
      -10,
      10,
      -10,
      10,
      1.0,
      101.0,
      new Matrix4(),
      ClipSpaceConvention.WEBGPU_REVERSE_Z,
    );
    assert.ok(Math.abs(projectEyeZ(orthoRev, 1.0) - 1.0) < 1e-6);
    assert.ok(Math.abs(projectEyeZ(orthoRev, 51.0) - 0.5) < 1e-6);
    assert.ok(Math.abs(projectEyeZ(orthoRev, 101.0) - 0.0) < 1e-6);

    // WebGPU [0, 1] viewport transformation preserves Reverse-Z polarity:
    // z_ndc = 1.0 (near) -> win.z = 1.0 and z_ndc = 0.0 (far) -> win.z = 0.0.
    const vpRev = Matrix4.computeViewportTransformation(
      { x: 0, y: 0, width: 800, height: 600 },
      0.0,
      1.0,
      new Matrix4(),
      ClipSpaceConvention.WEBGPU_REVERSE_Z,
    );
    const winNear = Matrix4.multiplyByPoint(
      vpRev,
      new Cartesian3(0, 0, 1.0),
      new Cartesian3(),
    );
    const winFar = Matrix4.multiplyByPoint(
      vpRev,
      new Cartesian3(0, 0, 0.0),
      new Cartesian3(),
    );
    assert.ok(Math.abs(winNear.z - 1.0) < 1e-6);
    assert.ok(Math.abs(winFar.z - 0.0) < 1e-6);

    const perspFrustum = new PerspectiveOffCenterFrustum({
      left: -0.1,
      right: 0.1,
      bottom: -0.1,
      top: 0.1,
      near: 1.0,
      far: 1000.0,
    });
    const perspMat = perspFrustum.getProjectionMatrix(
      ClipSpaceConvention.WEBGPU_REVERSE_Z,
    );
    assert.ok(Math.abs(projectEyeZ(perspMat, 1.0) - 1.0) < 1e-6);
    assert.ok(Math.abs(projectEyeZ(perspMat, 1000.0) - 0.0) < 1e-6);

    const perspCloneMat = perspFrustum
      .clone()
      .getProjectionMatrix(ClipSpaceConvention.WEBGPU_REVERSE_Z);
    assert.ok(Math.abs(projectEyeZ(perspCloneMat, 1.0) - 1.0) < 1e-6);

    const orthoFrustum = new OrthographicOffCenterFrustum({
      left: -5,
      right: 5,
      bottom: -5,
      top: 5,
      near: 2.0,
      far: 202.0,
    });
    const orthoMat = orthoFrustum.getProjectionMatrix(
      ClipSpaceConvention.WEBGPU_REVERSE_Z,
    );
    assert.ok(Math.abs(projectEyeZ(orthoMat, 2.0) - 1.0) < 1e-6);
    assert.ok(Math.abs(projectEyeZ(orthoMat, 202.0) - 0.0) < 1e-6);
    const orthoCloneMat = orthoFrustum
      .clone()
      .getProjectionMatrix(ClipSpaceConvention.WEBGPU_REVERSE_Z);
    assert.ok(Math.abs(projectEyeZ(orthoCloneMat, 2.0) - 1.0) < 1e-6);

    const { default: SceneTransforms } =
      await import("../../../Source/Scene/SceneTransforms.js");
    const mockScene = {
      frameState: { mode: 3 },
      canvas: { clientWidth: 800, clientHeight: 600 },
      drawingBufferWidth: 800,
      drawingBufferHeight: 600,
      context: { clipSpaceConvention: ClipSpaceConvention.WEBGPU_REVERSE_Z },
      camera: {
        viewMatrix: Matrix4.IDENTITY,
        frustum: perspFrustum,
      },
    };
    assert.ok(
      SceneTransforms.worldToWindowCoordinates(
        mockScene,
        new Cartesian3(0, 0, -10.0),
      ),
      "expected point in front of camera to project to window coordinates under Reverse-Z",
    );
    assert.equal(
      SceneTransforms.worldToWindowCoordinates(
        mockScene,
        new Cartesian3(0, 0, 10.0),
      ),
      undefined,
      "expected point behind camera (w < 0, z > 0) to return undefined under Reverse-Z",
    );
  });

  it("Pillar 2B: resolveSceneDepthStencil flips compare & bias on Reverse-Z, leaves shadow depth32float untouched, and preserves Forward-Z fallback", () => {
    const { device: revDevice } = createMockDevice({ reverseZ: true });
    DepthConfig.registerDeviceDepthConfig(revDevice, {
      depthFormat: "depth32float-stencil8",
      reverseZ: true,
    });

    assert.equal(DepthConfig.isDeviceReverseZ(revDevice), true);
    assert.equal(
      DepthConfig.getSceneDepthFormat(revDevice),
      "depth32float-stencil8",
    );
    assert.equal(DepthConfig.getSceneClearDepth(revDevice), 0.0);
    assert.equal(DepthConfig.getSceneFarDepth(revDevice), 0.0);
    assert.equal(DepthConfig.getSceneNearDepth(revDevice), 1.0);
    assert.equal(DepthConfig.DEPTH_MODE_REVERSE_Z, 2.0);

    const flipped = DepthConfig.resolveSceneDepthStencil(revDevice, {
      format: "depth24plus-stencil8",
      depthWriteEnabled: true,
      depthCompare: "less-equal",
      depthBias: 4,
      depthBiasSlopeScale: 1.5,
      depthBiasClamp: 0.01,
    });
    assert.equal(flipped.format, "depth32float-stencil8");
    assert.equal(flipped.depthCompare, "greater-equal");
    assert.equal(flipped.depthBias, -4);
    assert.equal(flipped.depthBiasSlopeScale, -1.5);
    assert.equal(flipped.depthBiasClamp, -0.01);

    assert.equal(
      DepthConfig.resolveSceneDepthStencil(revDevice, {
        format: "depth24plus-stencil8",
        depthWriteEnabled: false,
        depthCompare: "less",
      }).depthCompare,
      "greater",
    );
    assert.equal(
      DepthConfig.resolveSceneDepthStencil(revDevice, {
        format: "depth24plus-stencil8",
        depthWriteEnabled: false,
        depthCompare: "greater",
      }).depthCompare,
      "less",
    );

    // Shadow maps use stencil-free "depth32float" in Forward-Z and MUST remain untouched.
    const shadowState = DepthConfig.resolveSceneDepthStencil(revDevice, {
      format: "depth32float",
      depthWriteEnabled: true,
      depthCompare: "less-equal",
      depthBias: 2,
      depthBiasSlopeScale: 2.0,
    });
    assert.equal(shadowState.format, "depth32float");
    assert.equal(shadowState.depthCompare, "less-equal");
    assert.equal(shadowState.depthBias, 2);
    assert.equal(shadowState.depthBiasSlopeScale, 2.0);

    // Forward-Z fallback when depth32float-stencil8 is absent or useReverseZ is false.
    const { device: fwdDevice } = createMockDevice({ reverseZ: false });
    DepthConfig.registerDeviceDepthConfig(fwdDevice, {
      depthFormat: "depth24plus-stencil8",
      reverseZ: false,
    });
    assert.equal(DepthConfig.isDeviceReverseZ(fwdDevice), false);
    assert.equal(DepthConfig.getSceneClearDepth(fwdDevice), 1.0);
    assert.equal(DepthConfig.getSceneFarDepth(fwdDevice), 1.0);
    const fwdState = DepthConfig.resolveSceneDepthStencil(fwdDevice, {
      format: "depth24plus-stencil8",
      depthWriteEnabled: true,
      depthCompare: "less-equal",
      depthBias: 3,
    });
    assert.equal(fwdState.format, "depth24plus-stencil8");
    assert.equal(fwdState.depthCompare, "less-equal");
    assert.equal(fwdState.depthBias, 3);

    // MSAA float depth resolve upgrades to r32float on 32-bit Reverse-Z and keeps r16float on 24-bit Forward-Z.
    const rtRev = new WebGPURenderTarget(revDevice, {
      name: "revTarget",
      width: 64,
      height: 64,
      colorFormats: ["rgba16float"],
      depthStencilFormat: "depth32float-stencil8",
      depthSamplable: true,
      sampleCount: 4,
    });
    assert.equal(rtRev.getDepthSampleableView().textureFormat, "r32float");

    const passLabels = [];
    const mockEncoder = {
      beginRenderPass(desc) {
        passLabels.push(desc.label);
        return {
          setPipeline() {},
          setBindGroup() {},
          draw() {},
          end() {},
        };
      },
    };
    const revCloudView4x = rtRev.resolveCloudDepth(mockEncoder, 0.1, 1.0e8);
    assert.equal(revCloudView4x.textureFormat, "r32float");
    assert.ok(passLabels.includes("CloudReverseZToLogDepth pass"));
    rtRev.destroy();

    const rtRev1x = new WebGPURenderTarget(revDevice, {
      name: "revTarget1x",
      width: 64,
      height: 64,
      colorFormats: ["rgba16float"],
      depthStencilFormat: "depth32float-stencil8",
      depthSamplable: true,
      sampleCount: 1,
    });
    passLabels.length = 0;
    const revCloudView1x = rtRev1x.resolveCloudDepth(mockEncoder, 0.1, 1.0e8);
    assert.equal(revCloudView1x.textureFormat, "r32float");
    assert.ok(passLabels.includes("CloudReverseZToLogDepth pass"));
    rtRev1x.destroy();

    const rtFwd = new WebGPURenderTarget(fwdDevice, {
      name: "fwdTarget",
      width: 64,
      height: 64,
      colorFormats: ["rgba16float"],
      depthStencilFormat: "depth24plus-stencil8",
      depthSamplable: true,
      sampleCount: 4,
    });
    assert.equal(rtFwd.getDepthSampleableView().textureFormat, "r16float");
    rtFwd.destroy();

    const rtFwd1x = new WebGPURenderTarget(fwdDevice, {
      name: "fwdTarget1x",
      width: 64,
      height: 64,
      colorFormats: ["rgba16float"],
      depthStencilFormat: "depth24plus-stencil8",
      depthSamplable: true,
      sampleCount: 1,
    });
    passLabels.length = 0;
    const fwdCloudView1x = rtFwd1x.resolveCloudDepth(mockEncoder, 0.1, 1.0e8);
    assert.equal(fwdCloudView1x, rtFwd1x.getDepthSampleableView());
    assert.equal(passLabels.length, 0);
    rtFwd1x.destroy();
  });

  it("Pillar 2C: Early-Z restoration — opaque ModelPBRComplete and unclipped GlobeTerrain guard fragment discard behind WGSL overrides", async () => {
    const modelWgsl = readFileSync(
      path.join(engineSourceDir, "Shaders/WebGPU/Model/ModelPBRComplete.wgsl"),
      "utf8",
    );
    assert.match(
      modelWgsl,
      /override\s+OVR_ALLOW_ALPHA_MASK\s*:\s*bool\s*=\s*true\s*;/,
    );
    assert.match(
      modelWgsl,
      /override\s+OVR_ALLOW_ALPHA_BLEND_DISCARD\s*:\s*bool\s*=\s*true\s*;/,
    );
    assert.match(
      modelWgsl,
      /override\s+OVR_ALLOW_CLIPPING\s*:\s*bool\s*=\s*true\s*;/,
    );
    assert.match(
      modelWgsl,
      /override\s+OVR_ALLOW_BATCH_DISCARD\s*:\s*bool\s*=\s*true\s*;/,
    );
    assert.match(
      modelWgsl,
      /override\s+OVR_REVERSE_Z\s*:\s*bool\s*=\s*false\s*;/,
    );

    const globeWgsl = readFileSync(
      path.join(engineSourceDir, "Shaders/WebGPU/Globe/GlobeTerrain.wgsl"),
      "utf8",
    );
    assert.match(
      globeWgsl,
      /override\s+OVR_GLOBE_ALLOW_DISCARD\s*:\s*bool\s*=\s*true\s*;/,
    );
    assert.match(
      globeWgsl,
      /override\s+OVR_REVERSE_Z\s*:\s*bool\s*=\s*false\s*;/,
    );
    assert.match(globeWgsl, /OVR_GLOBE_ALLOW_DISCARD\s*&&/);

    const viewSrc = readFileSync(
      path.join(engineSourceDir, "Scene/View.js"),
      "utf8",
    );
    assert.match(viewSrc, /clipSpaceConvention\?\.reverseZ\s*===\s*true/);
    const sceneSrc = readFileSync(
      path.join(engineSourceDir, "Scene/Scene.js"),
      "utf8",
    );
    assert.match(sceneSrc, /clipSpaceConvention\?\.reverseZ/);

    const { device, asyncRenderCalls } = createMockDevice({ reverseZ: true });
    DepthConfig.registerDeviceDepthConfig(device, {
      depthFormat: "depth32float-stencil8",
      reverseZ: true,
    });
    const renderCache = new WebGPURenderPipelineCache(device);
    const modelCache = new WebGPUModelPipelineCache(
      device,
      "rgba16float",
      "depth32float-stencil8",
      renderCache,
    );
    modelCache.maybeUpdateForDiscardGuards(false, false);
    modelCache.getPipeline(WebGPUModelPipelineCache.ALPHA_OPAQUE, false, 0);
    modelCache.getPipeline(WebGPUModelPipelineCache.ALPHA_MASK, false, 0);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(asyncRenderCalls.length, 2);
    assert.deepEqual(asyncRenderCalls[0].fragment.constants, {
      OVR_ALLOW_ALPHA_MASK: 0,
      OVR_ALLOW_CLIPPING: 0,
      OVR_ALLOW_BATCH_DISCARD: 0,
      OVR_REVERSE_Z: 1,
    });
    assert.deepEqual(asyncRenderCalls[1].fragment.constants, {
      OVR_ALLOW_ALPHA_MASK: 1,
      OVR_ALLOW_CLIPPING: 0,
      OVR_ALLOW_BATCH_DISCARD: 0,
      OVR_REVERSE_Z: 1,
    });
    assert.equal(
      asyncRenderCalls[0].depthStencil.depthCompare,
      "greater-equal",
    );
  });

  it("Pillar 3: WebGPURenderPipelineCache and WebGPUComputePipelineCache specialize & key WGSL override constants without collisions", async () => {
    const { device, asyncRenderCalls, syncComputeCalls } = createMockDevice({
      reverseZ: true,
    });
    DepthConfig.registerDeviceDepthConfig(device, {
      depthFormat: "depth32float-stencil8",
      reverseZ: true,
    });
    const renderCache = new WebGPURenderPipelineCache(device);
    const sharedModule = device.createShaderModule({
      label: "shared",
      code: "override OVR_FAR_DEPTH_NDC: f32 = 1.0;",
    });

    const p0 = await renderCache.getPipeline({
      name: "SkyVariant0",
      vertex: {
        module: sharedModule,
        entryPoint: "vsMain",
        constants: { OVR_FAR_DEPTH_NDC: 0.0 },
      },
      fragment: {
        module: sharedModule,
        entryPoint: "fsMain",
        constants: { OVR_REVERSE_Z: 1 },
        targets: [{ format: "rgba16float" }],
      },
      depthStencil: {
        format: "depth24plus-stencil8",
        depthWriteEnabled: false,
        depthCompare: "less-equal",
      },
    });
    const p0Hit = renderCache.getPipelineSync({
      name: "SkyVariant0",
      vertex: {
        module: sharedModule,
        entryPoint: "vsMain",
        constants: { OVR_FAR_DEPTH_NDC: 0.0 },
      },
      fragment: {
        module: sharedModule,
        entryPoint: "fsMain",
        constants: { OVR_REVERSE_Z: 1 },
        targets: [{ format: "rgba16float" }],
      },
      depthStencil: {
        format: "depth24plus-stencil8",
        depthWriteEnabled: false,
        depthCompare: "less-equal",
      },
    });
    const p1 = await renderCache.getPipeline({
      name: "SkyVariant0",
      vertex: {
        module: sharedModule,
        entryPoint: "vsMain",
        constants: { OVR_FAR_DEPTH_NDC: 1.0 },
      },
      fragment: {
        module: sharedModule,
        entryPoint: "fsMain",
        constants: { OVR_REVERSE_Z: 0 },
        targets: [{ format: "rgba16float" }],
      },
      depthStencil: {
        format: "depth24plus-stencil8",
        depthWriteEnabled: false,
        depthCompare: "less-equal",
      },
    });

    assert.equal(
      p0,
      p0Hit,
      "expected identical override constants to hit render pipeline cache",
    );
    assert.notEqual(
      p0,
      p1,
      "expected distinct override constants to miss render pipeline cache",
    );
    assert.equal(asyncRenderCalls.length, 2);
    assert.deepEqual(asyncRenderCalls[0].vertex.constants, {
      OVR_FAR_DEPTH_NDC: 0.0,
    });
    assert.deepEqual(asyncRenderCalls[0].fragment.constants, {
      OVR_REVERSE_Z: 1,
    });

    const computeCache = new WebGPUComputePipelineCache(device);
    const computeModule = device.createShaderModule({
      label: "hiz",
      code: "override OVR_REVERSE_Z: bool = false;",
    });
    const c0 = await computeCache.getPipeline({
      name: "HiZ_A",
      compute: {
        module: computeModule,
        entryPoint: "downsample",
        constants: { B_CONST: 2, OVR_REVERSE_Z: 1 },
      },
    });
    const c0Reordered = computeCache.getPipelineSync({
      name: "HiZ_A",
      compute: {
        module: computeModule,
        entryPoint: "downsample",
        constants: { OVR_REVERSE_Z: 1, B_CONST: 2 },
      },
    });
    const c1 = await computeCache.getPipeline({
      name: "HiZ_A",
      compute: {
        module: computeModule,
        entryPoint: "downsample",
        constants: { OVR_REVERSE_Z: 0, B_CONST: 2 },
      },
    });
    assert.equal(
      c0,
      c0Reordered,
      "expected canonicalized compute constant order to hit cache",
    );
    assert.notEqual(
      c0,
      c1,
      "expected distinct compute override value to produce distinct pipeline",
    );
    assert.equal(syncComputeCalls.length, 2);
    assert.deepEqual(syncComputeCalls[0].compute.constants, {
      B_CONST: 2,
      OVR_REVERSE_Z: 1,
    });
  });

  it("Pillar 4: WebGPUAutoExposure and WebGPUHiZOcclusionDispatcher activate subgroup WGSL kernels when subgroups feature is present and strip cleanly when absent", () => {
    // 1. AutoExposure WITH subgroups
    const sgEnv = createMockDevice({
      reverseZ: true,
      features: ["subgroups"],
    });
    DepthConfig.registerDeviceDepthConfig(sgEnv.device, {
      depthFormat: "depth32float-stencil8",
      reverseZ: true,
    });
    const aeSubgroups = new WebGPUAutoExposure();
    aeSubgroups.initialize(sgEnv.device);
    assert.equal(aeSubgroups.useSubgroups, true);
    assert.ok(
      sgEnv.shaderModules[0].code.startsWith("enable subgroups;\n"),
      "AutoExposure subgroup shader must prepend enable subgroups;",
    );
    assert.equal(
      sgEnv.syncComputeCalls[0].compute.entryPoint,
      "pass1Subgroups",
    );
    assert.equal(
      sgEnv.syncComputeCalls[1].compute.entryPoint,
      "pass2Subgroups",
    );
    aeSubgroups.destroy();

    // 2. AutoExposure WITHOUT subgroups
    const noSgEnv = createMockDevice({ reverseZ: true, features: [] });
    DepthConfig.registerDeviceDepthConfig(noSgEnv.device, {
      depthFormat: "depth32float-stencil8",
      reverseZ: true,
    });
    const aePortable = new WebGPUAutoExposure();
    aePortable.initialize(noSgEnv.device);
    assert.equal(aePortable.useSubgroups, false);
    assert.ok(!noSgEnv.shaderModules[0].code.includes("enable subgroups;"));
    assert.ok(!noSgEnv.shaderModules[0].code.includes("subgroupAdd("));
    assert.equal(noSgEnv.syncComputeCalls[0].compute.entryPoint, "pass1");
    assert.equal(noSgEnv.syncComputeCalls[1].compute.entryPoint, "pass2");
    aePortable.destroy();

    // 3. Hi-Z Occlusion Dispatcher WITH subgroups + Reverse-Z
    const hizEnv = createMockDevice({
      reverseZ: true,
      features: ["subgroups"],
    });
    DepthConfig.registerDeviceDepthConfig(hizEnv.device, {
      depthFormat: "depth32float-stencil8",
      reverseZ: true,
    });
    const hiz = new WebGPUHiZOcclusionDispatcher(hizEnv.device);
    hiz.setHiZShaderSource(
      readFileSync(
        path.join(engineSourceDir, "Shaders/WebGPU/Compute/HiZPyramid.wgsl"),
        "utf8",
      ),
    );
    hiz.setHiZFromDepthShaderSource(
      readFileSync(
        path.join(
          engineSourceDir,
          "Shaders/WebGPU/Compute/HiZPyramidFromDepth.wgsl",
        ),
        "utf8",
      ),
    );
    hiz.setOcclusionShaderSource(
      readFileSync(
        path.join(engineSourceDir, "Shaders/WebGPU/Compute/OcclusionTest.wgsl"),
        "utf8",
      ),
    );
    assert.equal(hiz.allocate(64, 64, 16), true);

    assert.ok(
      hizEnv.shaderModules.some((m) =>
        m.code.startsWith("enable subgroups;\n"),
      ),
      "HiZ shader module must prepend enable subgroups; when feature is enabled",
    );
    assert.ok(
      hizEnv.syncComputeCalls.some(
        (c) =>
          c.compute.entryPoint === "computeMainSubgroups" &&
          c.compute.constants?.OVR_REVERSE_Z === 1,
      ),
      "HiZ pipeline must bind computeMainSubgroups with OVR_REVERSE_Z: 1 on Reverse-Z subgroup device",
    );
    hiz.destroy();
  });

  it("Pillar 5: createRenderPipelinePreferAsync & createFullscreenPipelineAsync compile non-blockingly and resolve cleanly", async () => {
    const { device, asyncRenderCalls, syncRenderCalls, pendingResolvers } =
      createMockDevice({
        reverseZ: true,
        asyncMode: true,
      });
    DepthConfig.registerDeviceDepthConfig(device, {
      depthFormat: "depth32float-stencil8",
      reverseZ: true,
    });

    const bgl = device.createBindGroupLayout({ label: "pp-bgl" });
    let resolvedPipeline = null;
    const immediate = PostProcessEffects.createFullscreenPipelineAsync(
      device,
      "Wave3AsyncPostProcessTest",
      "@vertex fn vertexMain() -> @builtin(position) vec4<f32> { return vec4<f32>(0.0); } @fragment fn fragmentMain() -> @location(0) vec4<f32> { return vec4<f32>(1.0); }",
      "rgba16float",
      bgl,
      (p) => {
        resolvedPipeline = p;
      },
      { OVR_REVERSE_Z: 1 },
    );

    assert.equal(syncRenderCalls.length, 0);
    assert.equal(asyncRenderCalls.length, 1);
    assert.equal(immediate, null);
    assert.equal(resolvedPipeline, null);
    assert.equal(pendingResolvers.length, 1);
    assert.deepEqual(asyncRenderCalls[0].fragment.constants, {
      OVR_REVERSE_Z: 1,
    });

    const compiledPipeline = { kind: "compiled-async-render" };
    pendingResolvers[0].resolve(compiledPipeline);
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(resolvedPipeline, compiledPipeline);
  });

  it("Wave 3B [P0-1 & P1-5]: 3D Reverse-Z keeps a single [near, far] frustum and AerialPerspective / ColdOptics preserve distant terrain past 1 km", async () => {
    const { default: View } = await import("../../../Source/Scene/View.js");
    const { default: Camera } = await import("../../../Source/Scene/Camera.js");
    const { default: SceneMode } =
      await import("../../../Source/Scene/SceneMode.js");
    const { default: GeographicProjection } =
      await import("../../../../core/Source/GeographicProjection.js");
    const { default: BoundingRectangle } =
      await import("../../../../core/Source/BoundingRectangle.js");

    const makeMockScene = (reverseZ, useLogDepth) => {
      const scene = {
        mode: SceneMode.SCENE3D,
        mapProjection: new GeographicProjection(),
        drawingBufferWidth: 1280,
        drawingBufferHeight: 800,
        canvas: { clientWidth: 1280, clientHeight: 800 },
        farToNearRatio: 1000.0,
        logarithmicDepthFarToNearRatio: 1.0e9,
        nearToFarDistance2D: 1.75e6,
        _computeCommandList: [],
        _overlayCommandList: [],
        updateDerivedCommands() {},
        isVisible: () => true,
        context: {
          clipSpaceConvention: reverseZ
            ? ClipSpaceConvention.WEBGPU_REVERSE_Z
            : ClipSpaceConvention.WEBGPU,
          drawingBufferWidth: 1280,
          drawingBufferHeight: 800,
          createPickFramebuffer: () => ({ destroy() {} }),
          uniformState: {
            updateFrustum() {},
            updatePass() {},
          },
        },
        environmentState: {
          isSkyAtmosphereVisible: false,
          isSunVisible: false,
          isMoonVisible: false,
          clearGlobeDepth: false,
          useDepthPlane: false,
          renderTranslucentDepthForPick: false,
          useWebVR: false,
          overlayCommandList: [],
        },
        debugShowCommands: false,
        debugShowFrustums: false,
        globeHeight: 0,
        minimumDisableDepthTestDistance: 0,
      };
      const camera = new Camera(scene);
      camera.frustum.near = 0.1;
      camera.frustum.far = 1.0e10;
      scene.camera = camera;
      scene.frameState = {
        mode: SceneMode.SCENE3D,
        camera,
        useLogDepth,
        passes: { render: true, pick: false },
        context: scene.context,
        shadowState: {
          shadowsEnabled: false,
          prePvsCasterCommands: [],
          casterCommands: undefined,
        },
        computeCommandList: [],
        frustumSplits: [],
        commandList: [
          {
            pass: 4, // Pass.OPAQUE
            executeInClosestFrustum: false,
            _isOceanSurface: true,
          },
        ],
        cullingVolume: camera.frustum.computeCullingVolume(
          camera.positionWC,
          camera.directionWC,
          camera.upWC,
        ),
        occluder: {
          isBoundingSphereVisible: () => true,
        },
      };
      return { scene, camera };
    };

    const viewport = new BoundingRectangle(0, 0, 1280, 800);
    const { scene: revScene, camera: revCam } = makeMockScene(true, false);
    const revView = new View(revScene, revCam, viewport);
    revView.createPotentiallyVisibleSet(revScene);
    assert.equal(
      revView.frustumCommandsList.length,
      1,
      "3D Reverse-Z must emit a single [near, far] frustum even when near=0.1 and camera.far=1e10",
    );
    assert.equal(revView.frustumCommandsList[0].near, 0.1);
    assert.ok(revView.frustumCommandsList[0].far >= 1.0e10);

    // Forward-Z LOG_DEPTH with _isOceanSurface (no boundingVolume) caps ocean commandFar at 30 km,
    // keeping 30000 / 0.1 = 3e5 <= 1e9 in a single frustum rather than splitting on 1e10 / 0.1 = 1e11.
    const { scene: fwdScene, camera: fwdCam } = makeMockScene(false, true);
    const fwdView = new View(fwdScene, fwdCam, viewport);
    fwdView.createPotentiallyVisibleSet(fwdScene);
    assert.equal(
      fwdView.frustumCommandsList.length,
      1,
      "Forward-Z LOG_DEPTH with _isOceanSurface must stay in 1 frustum instead of splitting on camera.far=1e10",
    );

    const apWgsl = readFileSync(
      path.join(
        engineSourceDir,
        "Shaders/WebGPU/PostProcess/AerialPerspective.wgsl",
      ),
      "utf8",
    );
    const coldWgsl = readFileSync(
      path.join(engineSourceDir, "Shaders/WebGPU/PostProcess/ColdOptics.wgsl"),
      "utf8",
    );
    assert.doesNotMatch(apWgsl, /1\.0\s*-\s*skyCutoff/);
    assert.doesNotMatch(coldWgsl, /1\.0\s*-\s*params\.skyDepthCutoff/);
    assert.match(apWgsl, /rawEyeDistance\s*>=\s*far\s*\*\s*skyCutoff/);
  });

  it("Wave 3B [P1-1 & P1-2]: OCEAN_DEPTH_MERGE_WGSL holdsSurface keeps rgba32float terrain depth and updateTemporalEffectsFrameData wires Reverse-Z", async () => {
    const { accumulateOceanRefractionDepth } =
      await import("../../../Source/Renderer/WebGPU/WebGPUOceanDrawUniforms.js");
    const { updateTemporalEffectsFrameData } =
      await import("../../../Source/Renderer/WebGPU/WebGPUPostProcessFrameData.js");
    const { BUILTINS, compileFunction, stripComments, vec4 } = await import(
      pathToFileURL(
        path.join(repoRoot, "Tools/visual-regression/lib/wgsl-mini-eval.mjs"),
      ).href
    );

    const { device, shaderModules } = createMockDevice({ reverseZ: true });
    DepthConfig.registerDeviceDepthConfig(device, {
      depthFormat: "depth32float-stencil8",
      reverseZ: true,
    });
    const srcTex = device.createTexture({
      label: "srcGlobeDepth",
      size: [16, 16, 1],
      format: "rgba32float",
      usage: globalThis.GPUTextureUsage.TEXTURE_BINDING,
    });
    const mockEnc = {
      copyTextureToTexture() {},
      beginRenderPass() {
        return {
          setPipeline() {},
          setBindGroup() {},
          draw() {},
          end() {},
        };
      },
    };
    const owner = {};
    accumulateOceanRefractionDepth(
      { device, log() {} },
      owner,
      srcTex,
      mockEnc,
      true,
    );
    accumulateOceanRefractionDepth(
      { device, log() {} },
      owner,
      srcTex,
      mockEnc,
      false,
    );

    const mergeMod = shaderModules.find(
      (m) => m.label === "OceanRefractionDepthMerge-Shader",
    );
    assert.ok(mergeMod, "expected OceanRefractionDepthMerge-Shader module");
    const evalHoldsSurface = compileFunction(
      stripComments(mergeMod.code),
      "holdsSurface",
      BUILTINS,
    );
    // Reverse-Z rgba32float stores positive raw depth in .x and 0.0 in .w:
    assert.equal(evalHoldsSurface(vec4(0.002, 0.0, 0.0, 0.0)), true);
    assert.equal(evalHoldsSurface(vec4(0.0, 0.0, 0.0, 0.0)), false);
    assert.equal(evalHoldsSurface(vec4(0.0, 0.5, 0.25, 1.0)), true);

    // Adversarial inertness mutant: dropping `packed.x > 0.0` discards rgba32float terrain depth.
    const mutantMerge = stripComments(mergeMod.code).replace(
      "packed.x > 0.0 ||",
      "false ||",
    );
    const evalMutant = compileFunction(mutantMerge, "holdsSurface", BUILTINS);
    assert.throws(() => {
      assert.equal(evalMutant(vec4(0.002, 0.0, 0.0, 0.0)), true);
    });

    // Temporal post-process depth-mode propagation (TAA + MotionBlur):
    const calls = { taa: null, mb: null };
    const mockPipeline = {
      taaEffect: {
        setLogDepth(mode, near, far) {
          calls.taa = { mode, near, far };
        },
      },
      motionBlurEffect: {
        setDepthMode(mode, near, far) {
          calls.mb = { mode, near, far };
        },
      },
    };
    updateTemporalEffectsFrameData(mockPipeline, {
      camera: { frustum: { near: 0.25, far: 5.0e8 } },
      context: { _reverseZ: true, _logDepthWriteEnabled: false },
      frameState: { useLogDepth: false },
    });
    assert.deepEqual(calls.taa, { mode: 2.0, near: 0.25, far: 5.0e8 });
    assert.deepEqual(calls.mb, { mode: 2.0, near: 0.25, far: 5.0e8 });

    updateTemporalEffectsFrameData(mockPipeline, {
      camera: { frustum: { near: 0.5, far: 1.0e9 } },
      context: { _reverseZ: false, _logDepthWriteEnabled: true },
      frameState: { useLogDepth: true },
    });
    assert.deepEqual(calls.taa, { mode: 1.0, near: 0.5, far: 1.0e9 });
    assert.deepEqual(calls.mb, { mode: 1.0, near: 0.5, far: 1.0e9 });
  });

  it("Wave 3B Weather-Driven Water Macro-Variation & Trough Macro-AO: preserves calm water (< 3.2 m/s), breaks choppy tiling, and kills inertness mutants", async () => {
    const { resolveOceanWindMacroScale } =
      await import("../../../Source/Renderer/WebGPU/WebGPUOceanDrawUniforms.js");
    const { BUILTINS, compileFunction, laneValues, stripComments, vec, vec2 } =
      await import(
        pathToFileURL(
          path.join(repoRoot, "Tools/visual-regression/lib/wgsl-mini-eval.mjs"),
        ).href
      );

    // 1. Calm water (<= 3.2 m/s) keeps exact unit wind vector length (chopFactor == 0.0).
    const calmScale = resolveOceanWindMacroScale(
      { _windSpeed: 2.2, _macroVariationStrength: 1.0 },
      2.0,
    );
    assert.ok(Math.abs(2.0 * calmScale - 1.0) < 1.0e-9);

    // 2. Choppy wind (9.8 m/s with gusts) encodes > 1.0 vector magnitude.
    const choppyScale = resolveOceanWindMacroScale(
      {
        _windSpeed: 9.8,
        _macroVariationStrength: 1.0,
        _synopticState: { gustVariance: 0.5 },
      },
      2.0,
    );
    const choppyMag = 2.0 * choppyScale;
    assert.ok(
      choppyMag > 1.45 && choppyMag <= 2.5,
      `expected choppy wind macro magnitude > 1.45, got ${choppyMag}`,
    );

    const oceanWgsl = stripComments(
      readFileSync(
        path.join(engineSourceDir, "Shaders/WebGPU/Ocean/OceanSurface.wgsl"),
        "utf8",
      )
        .split("\n")
        .filter((l) => !l.trim().startsWith("//>>"))
        .join("\n"),
    );
    const globals = {
      ...BUILTINS,
      __functions: {
        sin: (x) => Math.sin(x),
        cos: (x) => Math.cos(x),
      },
      camera: {
        encodedCameraHigh: vec(1200.0, -2400.0, 3800.0),
        encodedCameraLow: vec(0.25, -0.5, 0.125),
      },
    };
    const evalMacro = compileFunction(
      oceanWgsl,
      "evaluateOceanWeatherMacro",
      globals,
    );
    const evalAo = compileFunction(oceanWgsl, "evaluateOceanMacroAo", globals);

    const east = vec(1, 0, 0);
    const north = vec(0, 1, 0);
    const windDir = vec2(0.8, 0.6);

    // Calm chopFactor = 0.0 -> exact identity (0, 1, 1, 0)
    const calmVec = laneValues(
      evalMacro(vec(150, 220, 0), east, north, windDir, 0.0, 12.0, 1.0),
    );
    assert.deepEqual(calmVec, [0, 1, 1, 0]);

    // Choppy chopFactor = 0.9 -> spatially varying catspaws, swell groups, and Langmuir whitecap gates
    const pA = laneValues(
      evalMacro(vec(40, 80, 0), east, north, windDir, 0.9, 18.5, 1.0),
    );
    const pB = laneValues(
      evalMacro(vec(520, -310, 0), east, north, windDir, 0.9, 18.5, 1.0),
    );
    assert.ok(
      Math.abs(pA[0] - pB[0]) > 0.004 && Math.abs(pA[2] - pB[2]) > 0.05,
      `expected spatial catspaw/whitecap variation across choppy ocean (${pA} vs ${pB})`,
    );

    // Deep wave trough (dispY = -0.75 m) darkens ambient sky AO relative to wave crest (dispY = +0.55 m)
    const aoTrough = laneValues(
      evalAo(
        -0.75,
        0.22,
        vec(-0.35, 0.0, 0.9367),
        vec(0.6, 0.0, 0.8),
        1.15,
        0.9,
        1.0,
        1.0,
      ),
    );
    const aoCrest = laneValues(
      evalAo(
        0.55,
        0.04,
        vec(0.15, 0.0, 0.9886),
        vec(0.6, 0.0, 0.8),
        1.15,
        0.9,
        1.0,
        1.0,
      ),
    );
    assert.ok(
      aoTrough[0] < 0.78 && aoCrest[0] > aoTrough[0] + 0.15,
      `expected trough Macro-AO (${aoTrough[0]}) < crest (${aoCrest[0]})`,
    );

    // Adversarial inertness mutants on both evaluateOceanWeatherMacro and evaluateOceanMacroAo:
    const mutantMacroWgsl = oceanWgsl.replace(
      "if (chopFactor <= 1.0e-4)",
      "if (true || chopFactor <= 1.0e-4)",
    );
    const evalMacroMutant = compileFunction(
      mutantMacroWgsl,
      "evaluateOceanWeatherMacro",
      globals,
    );
    assert.throws(() => {
      const mA = laneValues(
        evalMacroMutant(vec(40, 80, 0), east, north, windDir, 0.9, 18.5, 1.0),
      );
      const mB = laneValues(
        evalMacroMutant(
          vec(520, -310, 0),
          east,
          north,
          windDir,
          0.9,
          18.5,
          1.0,
        ),
      );
      assert.ok(Math.abs(mA[0] - mB[0]) > 0.004);
    });

    const mutantAoWgsl = oceanWgsl.replace(
      "if (w <= 1.0e-4)",
      "if (true || w <= 1.0e-4)",
    );
    const evalAoMutant = compileFunction(
      mutantAoWgsl,
      "evaluateOceanMacroAo",
      globals,
    );
    assert.throws(() => {
      const mTrough = laneValues(
        evalAoMutant(
          -0.75,
          0.22,
          vec(-0.35, 0.0, 0.9367),
          vec(0.6, 0.0, 0.8),
          1.15,
          0.9,
          1.0,
          1.0,
        ),
      );
      assert.ok(mTrough[0] < 0.78);
    });
  });

  it("11. Wave 3B top-side fjord/valley water-tile skirt retention prevents 1-px T-junction cracks when camera clips an overhanging cliff", async () => {
    const { shouldRetainSubmergedOceanSkirts } = await import(
      pathToFileURL(
        path.join(
          engineSourceDir,
          "Renderer/WebGPU/WebGPUGlobeSurfaceWaterUB.ts",
        ),
      ).href
    );
    const makeUs = (height) => ({
      eyeHeight: height,
      eyeCartographic: new Cartesian3(0.125, 1.084, height),
    });
    const tp = { enableEnhancedOcean: true };
    const fs = { mode: 3, frameNumber: 7 };

    // Fjord water tile at +46.3 m geoid with renderedMesh.maximumHeight = 52 m,
    // viewed from 320 m altitude while cameraUnderground is set by an adjacent cliff:
    assert.equal(
      shouldRetainSubmergedOceanSkirts({}, tp, makeUs(320.0), fs, {
        waterMaskTexture: {},
        renderedMesh: { maximumHeight: 52.0 },
      }),
      true,
      "water tile strictly below camera must retain skirts so LOD seams never crack open",
    );

    // Dry cliff tile without waterMaskTexture or tile extending above camera suppresses skirts:
    assert.equal(
      shouldRetainSubmergedOceanSkirts({}, tp, makeUs(320.0), fs, {
        renderedMesh: { maximumHeight: 52.0 },
      }),
      false,
    );
    assert.equal(
      shouldRetainSubmergedOceanSkirts({}, tp, makeUs(320.0), fs, {
        waterMaskTexture: {},
        renderedMesh: { maximumHeight: 450.0 },
      }),
      false,
    );
    assert.equal(
      shouldRetainSubmergedOceanSkirts(
        {},
        { enableEnhancedOcean: false },
        makeUs(320.0),
        fs,
        {
          waterMaskTexture: {},
          renderedMesh: { maximumHeight: 52.0 },
        },
      ),
      false,
    );

    // Adversarial inertness mutant: making top-side water-tile skirt retention unreachable fails assertion.
    const waterUbPath = path.join(
      engineSourceDir,
      "Renderer/WebGPU/WebGPUGlobeSurfaceWaterUB.ts",
    );
    const rawWaterUbTs = readFileSync(waterUbPath, "utf8");
    const mutatedTs = rawWaterUbTs
      .replace(
        "rawEyeHeight > tileMaxHeight + 4.0",
        "false && rawEyeHeight > tileMaxHeight + 4.0",
      )
      .replace(/from\s+"(\.\.?\/[^"]+)"/g, (match, rel) => {
        void match;
        const resolved = path.resolve(path.dirname(waterUbPath), rel);
        const tsAlt = resolved.replace(/\.js$/, ".ts");
        return `from "${pathToFileURL(existsSync(tsAlt) ? tsAlt : resolved).href}"`;
      });
    assert.notEqual(mutatedTs, rawWaterUbTs);
    const compiledMutant = transformSync(mutatedTs, {
      loader: "ts",
      format: "esm",
      target: "es2022",
    }).code;
    const mutantMod = await import(
      `data:text/javascript;base64,${Buffer.from(compiledMutant, "utf8").toString("base64")}`
    );
    assert.throws(() => {
      assert.equal(
        mutantMod.shouldRetainSubmergedOceanSkirts({}, tp, makeUs(320.0), fs, {
          waterMaskTexture: {},
          renderedMesh: { maximumHeight: 52.0 },
        }),
        true,
      );
    });
  });

  it("12. CompositeWaterClassificationProvider region override paints uniform 255 across coastal SDF bands without a 128 sawtooth seam", async () => {
    const { CompositeWaterClassificationProvider } =
      await import("../../../Source/Scene/WaterClassificationProvider.js");
    const sdfRampMask = new Uint8Array(64 * 64);
    for (let r = 0; r < 64; r++) {
      for (let c = 0; c < 64; c++) {
        sdfRampMask[r * 64 + c] = Math.min(255, c * 4);
      }
    }
    const rect = { west: 0.1, south: 1.08, east: 0.12, north: 1.1 };
    const composite = new CompositeWaterClassificationProvider([], {
      waterRegions: {
        version: 1,
        _regions: [
          {
            west: 0.09,
            south: 1.07,
            east: 0.13,
            north: 1.11,
            waterType: "ANCIENT_RIFT_LAKE",
            jerlovType: 4,
            maxDepthMeters: 220,
          },
        ],
      },
    });
    const out = composite.augmentWaterMask(sdfRampMask, rect, 64);
    assert.ok(out);
    for (let i = 0; i < out.length; i++) {
      assert.equal(out[i], 255);
      assert.equal(out._rgbaHydroData[i * 4], 255);
    }

    // Adversarial inertness mutant: restoring `if (out[idx] < 128)` reintroduces the 255 -> 128 sawtooth dip.
    const wcpPath = path.join(
      engineSourceDir,
      "Scene/WaterClassificationProvider.ts",
    );
    const rawWcpTs = readFileSync(wcpPath, "utf8");
    const mutatedWcpTs = rawWcpTs
      .replace("out[idx] = 255;", "if (out[idx] < 128) { out[idx] = 255; }")
      .replace(/from\s+"(\.\.?\/[^"]+)"/g, (match, rel) => {
        void match;
        const resolved = path.resolve(path.dirname(wcpPath), rel);
        const tsAlt = resolved.replace(/\.js$/, ".ts");
        return `from "${pathToFileURL(existsSync(tsAlt) ? tsAlt : resolved).href}"`;
      });
    assert.notEqual(mutatedWcpTs, rawWcpTs);
    const compiledMutant = transformSync(mutatedWcpTs, {
      loader: "ts",
      format: "esm",
      target: "es2022",
    }).code;
    const mutantMod = await import(
      `data:text/javascript;base64,${Buffer.from(compiledMutant, "utf8").toString("base64")}`
    );
    const mutantComp = new mutantMod.CompositeWaterClassificationProvider([], {
      waterRegions: {
        version: 1,
        _regions: [
          {
            west: 0.09,
            south: 1.07,
            east: 0.13,
            north: 1.11,
            waterType: "ANCIENT_RIFT_LAKE",
          },
        ],
      },
    });
    const mutantOut = mutantComp.augmentWaterMask(sdfRampMask, rect, 64);
    assert.throws(() => {
      for (let i = 0; i < mutantOut.length; i++) {
        assert.equal(mutantOut[i], 255);
      }
    });
  });
});
