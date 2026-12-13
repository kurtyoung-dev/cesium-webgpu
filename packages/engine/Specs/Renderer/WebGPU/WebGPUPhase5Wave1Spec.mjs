/**
 * Pure-Node verification of Phase 5 Wave 1 WebGPU visual quality & perf fixes:
 *   1. WebGPUGlobeSurfaceTileBlocksUB: full-globe translucency (undefined or
 *      Rectangle.MAX_VALUE) writes [-1, -1, 2, 2] sentinel bounds so strict
 *      `geoUV > tRect.xy && geoUV < tRect.zw` applies translucency across tiles.
 *   2. GlobeTerrain.wgsl: HDR ground-atmosphere drape applies WebGL's
 *      `czm_saturation(..., 1.6)` boost while SDR retains exp(-exposure * c).
 *   3. WebGPUDepthOfFieldEffect + WebGPUPostProcessFrameData + DepthOfField.wgsl:
 *      separates full-camera depth linearization from nearest-slice
 *      `czm_currentFrustum` computeDepthBlur attenuation (`params2.y`/`z`).
 *   4. WebGPUShadowCastPipelines + WebGPUShadowMapRenderer: non-blocking async
 *      cast pipeline compilation with in-flight deduplication, shared per-device
 *      ShaderModule/BGL/PipelineLayout across stride/cull/topology variants,
 *      synchronous fallback when `createRenderPipelineAsync` is absent, and
 *      async warmup of `rte24`, `modelP12`, and `quantized12`.
 *
 * Run: node --test packages/engine/Specs/Renderer/WebGPU/WebGPUPhase5Wave1Spec.mjs
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Rectangle } from "@cesium/core";
import { bundle } from "../../../../../Tools/visual-regression/lib/engine-stub-bundler.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../../../../..");
const ENGINE_SOURCE = resolve(HERE, "../../../Source");
const WEBGPU_DIR = resolve(ENGINE_SOURCE, "Renderer/WebGPU");
const CORE_PKG_DIR = resolve(REPO_ROOT, "packages/core");

const lf = (text) => text.split("\r\n").join("\n");

globalThis.GPUBufferUsage ??= {
  VERTEX: 0x0020,
  INDEX: 0x0010,
  UNIFORM: 0x0040,
  STORAGE: 0x0080,
  COPY_DST: 0x0008,
};
globalThis.GPUTextureUsage ??= {
  TEXTURE_BINDING: 0x04,
  COPY_DST: 0x02,
  RENDER_ATTACHMENT: 0x10,
};
globalThis.GPUShaderStage ??= {
  VERTEX: 1,
  FRAGMENT: 2,
  COMPUTE: 4,
};

function createFakeDevice({ withAsyncPipeline = true } = {}) {
  const counts = {
    bindGroupLayouts: 0,
    pipelineLayouts: 0,
    shaderModules: 0,
    renderPipelines: 0,
    asyncRenderPipelines: 0,
    bufferWrites: [],
  };
  let nextId = 1;
  const pendingResolvers = [];

  const device = {
    counts,
    pendingResolvers,
    features: { has: () => false },
    limits: {},
    createBindGroupLayout(desc) {
      counts.bindGroupLayouts++;
      return {
        id: nextId++,
        label: desc?.label ?? "BGL",
        entries: desc?.entries,
      };
    },
    createPipelineLayout(desc) {
      counts.pipelineLayouts++;
      return {
        id: nextId++,
        label: desc?.label ?? "PL",
        bindGroupLayouts: desc?.bindGroupLayouts,
      };
    },
    createBindGroup(desc) {
      return {
        id: nextId++,
        label: desc?.label ?? "BG",
        entries: desc?.entries,
      };
    },
    createShaderModule(desc) {
      counts.shaderModules++;
      return { id: nextId++, label: desc?.label ?? "SM", code: desc?.code };
    },
    createRenderPipeline(desc) {
      counts.renderPipelines++;
      return { id: nextId++, label: desc?.label ?? "RP", descriptor: desc };
    },
    createTexture(desc) {
      return {
        id: nextId++,
        label: desc?.label ?? "Tex",
        createView() {
          return { id: nextId++ };
        },
        destroy() {},
      };
    },
    createSampler() {
      return { id: nextId++ };
    },
    createBuffer(desc) {
      return {
        id: nextId++,
        label: desc?.label ?? "Buf",
        destroy() {},
      };
    },
    queue: {
      writeBuffer(buffer, byteOffset, source, srcOffset = 0, byteLength) {
        const bytes = new Float32Array(
          source,
          srcOffset,
          byteLength / Float32Array.BYTES_PER_ELEMENT,
        );
        counts.bufferWrites.push({
          buffer,
          byteOffset,
          values: Array.from(bytes),
        });
      },
    },
  };

  if (withAsyncPipeline) {
    device.createRenderPipelineAsync = (desc) => {
      counts.asyncRenderPipelines++;
      return new Promise((resolvePromise) => {
        pendingResolvers.push(() =>
          resolvePromise({
            id: nextId++,
            label: desc?.label ?? "RP-Async",
            descriptor: desc,
          }),
        );
      });
    };
  }

  return device;
}

test("1. WebGPUGlobeSurfaceTileBlocksUB packs [-1, -1, 2, 2] for full-globe translucency", async () => {
  const mod = await bundle({
    path: resolve(WEBGPU_DIR, "__phase5-tile-blocks-entry.ts"),
    source: [
      'export { packTileInitialColorAndTranslucencyRect } from "./WebGPUGlobeSurfaceTileBlocksUB.js";',
      'export { LOCALIZED_TRANSLUCENCY_RECT_OFFSET, TILE_UNIFORM_BYTES } from "./WebGPUGlobeSurfaceTypes.js";',
    ].join("\n"),
    real: ["WebGPUGlobeSurfaceTileBlocksUB", "WebGPUGlobeSurfaceTypes"],
    realDir: CORE_PKG_DIR,
    stubSources: {
      "../../Scene/GlobeSurfaceWeathering.js":
        "export const TERRAIN_ENU_LON_CYCLES = 1; export const TERRAIN_ENU_LAT_CYCLES = 1;",
      "../../Scene/GlobeSurfaceTileProviderRendering.js": `
        export function clipRectangleAntimeridian(_tileRect, targetRect) {
          return targetRect;
        }
      `,
    },
  });

  const rectOffset = mod.LOCALIZED_TRANSLUCENCY_RECT_OFFSET;
  const data = new Float32Array(mod.TILE_UNIFORM_BYTES / 4);
  const tile = {
    rectangle: Rectangle.fromDegrees(-10, 40, 0, 50),
  };

  // Undefined rectangle (default full-globe translucency): writes [-1, -1, 2, 2]
  mod.packTileInitialColorAndTranslucencyRect(
    data,
    {},
    { globeTranslucencyState: { translucent: true, rectangle: undefined } },
    tile,
    false,
  );
  assert.deepEqual(
    Array.from(data.slice(rectOffset, rectOffset + 4)),
    [-1, -1, 2, 2],
  );

  // Rectangle.MAX_VALUE (also full-globe): writes [-1, -1, 2, 2]
  data.fill(0);
  mod.packTileInitialColorAndTranslucencyRect(
    data,
    {},
    {
      globeTranslucencyState: {
        translucent: true,
        rectangle: Rectangle.MAX_VALUE,
      },
    },
    tile,
    false,
  );
  assert.deepEqual(
    Array.from(data.slice(rectOffset, rectOffset + 4)),
    [-1, -1, 2, 2],
  );

  // Bounded sub-rectangle: uses tile-UV mapping instead of [-1, -1, 2, 2]
  const subRect = Rectangle.fromDegrees(-8, 42, -2, 48);
  data.fill(0);
  mod.packTileInitialColorAndTranslucencyRect(
    data,
    {},
    { globeTranslucencyState: { translucent: true, rectangle: subRect } },
    tile,
    false,
  );
  const packed = Array.from(data.slice(rectOffset, rectOffset + 4));
  assert.ok(Math.abs(packed[0] - 0.2) < 1e-5);
  assert.ok(Math.abs(packed[1] - 0.2) < 1e-5);
  assert.ok(Math.abs(packed[2] - 0.8) < 1e-5);
  assert.ok(Math.abs(packed[3] - 0.8) < 1e-5);

  // Disabled translucency clears the slot back to zeros
  mod.packTileInitialColorAndTranslucencyRect(
    data,
    {},
    { globeTranslucencyState: { translucent: false } },
    tile,
    false,
  );
  assert.deepEqual(
    Array.from(data.slice(rectOffset, rectOffset + 4)),
    [0, 0, 0, 0],
  );
});

test("2. GlobeTerrain.wgsl applies HDR saturation 1.6 in ground-atmosphere drape", () => {
  const wgsl = readFileSync(
    resolve(ENGINE_SOURCE, "Shaders/WebGPU/Globe/GlobeTerrain.wgsl"),
    "utf8",
  );
  const start = wgsl.indexOf("if (tile.groundAtmosphereControl.w > 0.5)");
  assert.ok(start >= 0, "HDR ground-atmosphere branch must exist");
  const slice = wgsl.slice(start, start + 420);
  assert.ok(
    slice.includes("let satW = vec3<f32>(0.2125, 0.7154, 0.0721);"),
    "HDR drape must match czm_saturation W weights",
  );
  assert.ok(
    slice.includes("draped = mix(satIntensity, finalAtmosphereColor, 1.6);"),
    "HDR drape must apply 1.6 saturation boost matching GlobeFS.glsl",
  );
  assert.ok(
    slice.includes(
      "draped = vec3<f32>(1.0) - exp(-exposure * finalAtmosphereColor);",
    ),
    "SDR drape must preserve exp(-exposure * finalAtmosphereColor)",
  );
});

test("3. DepthOfField separates full-camera depth decode from nearest-slice blur bracket", async () => {
  const dofPath = resolve(WEBGPU_DIR, "WebGPUDepthOfFieldEffect.ts");
  const dofMod = await bundle({
    path: dofPath,
    source: lf(readFileSync(dofPath, "utf8")),
    real: ["WebGPUBindGroupLayoutHelpers", "WebGPUBindGroupCache"],
    realDir: CORE_PKG_DIR,
    stubSources: {
      "../../Shaders/WebGPU/PostProcess/DepthOfField.js": "export default '';",
      "../../Shaders/WebGPU/PostProcess/GaussianBlur1D.js":
        "export default '';",
      "./WebGPUPostProcessEffects.js": `
        export const createFullscreenPipelineAsync = () => {};
        export const createTexture = (d, label, w, h) => d.createTexture({ label, size: { width: w, height: h } });
        export const createUniformBuffer = (d, label, arr) => ({ label, data: Array.from(arr), destroy() {} });
        export const executePass = () => {};
      `,
      "./WebGPUPostProcessF16Templates.js":
        "export const resolvePostProcessF16Source = (s) => s;",
      "./WebGPUPerformanceManager.js": "export {};",
    },
  });

  const device = createFakeDevice({ withAsyncPipeline: false });
  const fx = new dofMod.DepthOfFieldEffect({
    focalDistance: 87,
    focalRange: 0,
    blurDelta: 1,
    blurSigma: 3.78,
    stepSize: 2.46,
  });
  fx.initialize(device, 1280, 720, "bgra8unorm");
  fx.setFrustum(0.1, 5e8, 1.0, 0.1, 1000.0);

  const lastWrite = device.counts.bufferWrites.at(-1);
  assert.equal(lastWrite.byteOffset, 8);
  assert.deepEqual(lastWrite.values, [
    Math.fround(0.1),
    Math.fround(5e8),
    1.0,
    Math.fround(0.1),
    Math.fround(1000.0),
  ]);

  // Verify updateDepthOfFieldFrameData wires _logDepthEncodeNearFar & slice0
  const frameDataPath = resolve(WEBGPU_DIR, "WebGPUPostProcessFrameData.ts");
  const frameMod = await bundle({
    path: frameDataPath,
    source: lf(readFileSync(frameDataPath, "utf8")),
    real: [],
    realDir: WEBGPU_DIR,
    stubSources: {
      "../../Scene/SolarDiscModel.js":
        "export const SUN_BRIGHT_PASS_OFFSET_LEGACY = 0; export const SUN_BRIGHT_PASS_THRESHOLD_LEGACY = 0; export const solarBloomCompositeRadiusPx = () => 1;",
      "./WebGPULogDepth.js":
        "export const isWebGPULogDepthActive = () => true;",
      "./WebGPUCloudShadowFrame.js":
        "export const writeCloudShadowViewProjectionRelativeToEye = () => {};",
    },
  });

  const capturedCalls = [];
  frameMod.updateDepthOfFieldFrameData(
    {
      depthOfFieldEffect: {
        setFrustum: (...args) => capturedCalls.push(args),
      },
    },
    {
      camera: { frustum: { near: 0.2, far: 1e7 } },
      _view: { frustumCommandsList: [{ near: 0.1, far: 1000.0 }] },
      context: {
        uniformState: {
          _logDepthEncodeNearFar: new Float32Array([0.1, 5e8]),
        },
      },
      frameState: { useLogDepth: true },
    },
  );
  assert.equal(capturedCalls.length, 1);
  assert.equal(capturedCalls[0][0], Math.fround(0.1));
  assert.equal(capturedCalls[0][1], Math.fround(5e8));
  assert.equal(capturedCalls[0][2], true);
  assert.equal(capturedCalls[0][3], 0.1);
  assert.equal(capturedCalls[0][4], 1000.0);

  // Verify WGSL uses blurNear/blurFar inside computeDepthBlur while leaving near/far for depth linearization
  const dofWgsl = readFileSync(
    resolve(ENGINE_SOURCE, "Shaders/WebGPU/PostProcess/DepthOfField.wgsl"),
    "utf8",
  );
  assert.ok(
    dofWgsl.includes(
      "let blurNear = select(near, uniforms.params2.y, uniforms.params2.y > 0.0);",
    ),
  );
  assert.ok(
    dofWgsl.includes(
      "let blurFar = select(far, uniforms.params2.z, uniforms.params2.z > focalDist);",
    ),
  );
  assert.ok(
    dofWgsl.includes("depth = linearizeDepth(windowDepth, near, far);"),
  );
});

test("4. WebGPUShadowCastPipelines compiles async, deduplicates inflight, shares modules/layouts, and keeps sync fallback", async () => {
  const shadowPipelinesPath = resolve(
    WEBGPU_DIR,
    "WebGPUShadowCastPipelines.js",
  );
  const mod = await bundle({
    path: shadowPipelinesPath,
    source: lf(readFileSync(shadowPipelinesPath, "utf8")),
    real: ["WebGPUShadowCastVariants", "WebGPUModelTopology"],
    realDir: CORE_PKG_DIR,
    stubSources: {
      "./WebGPUBuffer.js": "export default {};",
      "./WebGPUBindGroupLayoutHelpers.js": `
        export const Stage = { VERTEX: 1 };
        export const makeBindGroupLayout = (d, label, entries) => d.createBindGroupLayout({ label, entries });
        export const uniformBuffer = (binding, visibility) => ({ binding, visibility });
      `,
      "./WebGPUShadowReceiveTransform.js":
        "export const toWebGPUShadowReceiveMatrix = () => {};",
    },
  });

  // 4a. Async path: returns null synchronously on miss, deduplicates inflight, shares SM/BGL/PL
  const asyncDev = createFakeDevice({ withAsyncPipeline: true });
  const cache = {};
  const first = mod._getOrCreateCastPipeline(
    asyncDev,
    cache,
    "rte24",
    24,
    "triangle-list",
    "back",
  );
  const dup = mod._getOrCreateCastPipeline(
    asyncDev,
    cache,
    "rte24",
    24,
    "triangle-list",
    "back",
  );
  assert.equal(first, null);
  assert.equal(dup, null);
  assert.equal(asyncDev.counts.renderPipelines, 0);
  assert.equal(asyncDev.counts.asyncRenderPipelines, 1);

  // Trigger a second variant of the same layoutKey (`none` cull) -> reuses shared SM/BGL/PL
  const variant2 = mod._getOrCreateCastPipeline(
    asyncDev,
    cache,
    "rte24",
    28,
    "line-list",
    "none",
  );
  assert.equal(variant2, null);
  assert.equal(asyncDev.counts.asyncRenderPipelines, 2);
  assert.equal(asyncDev.counts.shaderModules, 1);
  assert.equal(asyncDev.counts.bindGroupLayouts, 1);
  assert.equal(asyncDev.counts.pipelineLayouts, 1);

  // Resolve both async compiles and confirm cache hits on next query
  while (asyncDev.pendingResolvers.length > 0) {
    asyncDev.pendingResolvers.shift()();
  }
  await Promise.resolve();
  await Promise.resolve();

  const resolved1 = mod._getOrCreateCastPipeline(
    asyncDev,
    cache,
    "rte24",
    24,
    "triangle-list",
    "back",
  );
  const resolved2 = mod._getOrCreateCastPipeline(
    asyncDev,
    cache,
    "rte24",
    28,
    "line-list",
    "none",
  );
  assert.ok(resolved1?.pipeline);
  assert.ok(resolved2?.pipeline);
  assert.notEqual(resolved1, resolved2);
  assert.equal(asyncDev.counts.asyncRenderPipelines, 2);

  // 4b. Sync fallback when createRenderPipelineAsync is absent
  const syncDev = createFakeDevice({ withAsyncPipeline: false });
  const syncCache = {};
  const sync1 = mod._getOrCreateCastPipeline(
    syncDev,
    syncCache,
    "rte24",
    24,
    "triangle-list",
    "back",
  );
  const sync2 = mod._getOrCreateCastPipeline(
    syncDev,
    syncCache,
    "rte24",
    28,
    "triangle-list",
    "none",
  );
  assert.ok(sync1?.pipeline);
  assert.ok(sync2?.pipeline);
  assert.equal(syncDev.counts.renderPipelines, 2);
  assert.equal(syncDev.counts.shaderModules, 1);
  assert.equal(syncDev.counts.bindGroupLayouts, 1);
  assert.equal(syncDev.counts.pipelineLayouts, 1);

  // 4c. ShadowMapRenderer warms rte24, modelP12, and quantized12 in initWebGPUShadowMap
  const shadowRendererSrc = readFileSync(
    resolve(WEBGPU_DIR, "WebGPUShadowMapRenderer.js"),
    "utf8",
  );
  assert.ok(
    shadowRendererSrc.includes(
      'void warmShadowCastPipelineAsync(device, cache, "rte24");',
    ),
  );
  assert.ok(
    shadowRendererSrc.includes(
      'void warmShadowCastPipelineAsync(device, cache, "modelP12");',
    ),
  );
  assert.ok(
    shadowRendererSrc.includes(
      'void warmShadowCastPipelineAsync(device, cache, "quantized12");',
    ),
  );
});
