/**
 * Pure-Node verification of Phase 5 Wave 3 WebGPU perf & visual parity fixes:
 *   1. GlobeTerrain.wgsl: computes per-vertex ground-atmosphere scattering
 *      when close to the ground (`tile.fogDensity > 0.0`) and consumes
 *      `input.v_atmosphereRayleighColor`/`Mie`/`Opacity` in `fragmentMain`,
 *      while keeping per-fragment ray-marching for orbital drapes
 *      (`fogDensity <= 0.0`), gating fog/ground-atmosphere on `frontFacing`,
 *      and skipping dead LUT/analytic work when `camera.atmosphereParams.w > 0.5`.
 *   2. GlobeTerrain.wgsl `applyImageryLayer`: uses GLSL `czm_saturation` luma
 *      weights `(0.2125, 0.7154, 0.0721)` and passes unclamped `adjusted`
 *      into `outColor`, clamping only the 3rd `LayerComposite` field.
 *   3. WebGPUGroundPrimitiveRenderer: `resolveInstanceShowState` handles
 *      all-shown, all-hidden (`0` scalar and `{ x: 0 }` object), and mixed
 *      batches with distinct signatures, and `createWebGPUGroundPrimitiveCommands`
 *      early-outs with empty command arrays when `visibleCount === 0`.
 *
 * Run: node --test packages/engine/Specs/Renderer/WebGPU/WebGPUPhase5Wave3Spec.mjs
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { bundle } from "../../../../../Tools/visual-regression/lib/engine-stub-bundler.mjs";
import { enableEngineTsResolution } from "../../../../../Tools/visual-regression/lib/engine-ts-resolver.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../../../../..");
const ENGINE_SOURCE = resolve(HERE, "../../../Source");
const WEBGPU_DIR = resolve(ENGINE_SOURCE, "Renderer/WebGPU");
const SHADER_DIR = resolve(ENGINE_SOURCE, "Shaders/WebGPU/Globe");
const CORE_PKG_DIR = resolve(REPO_ROOT, "packages/core");

const lf = (text) => text.split("\r\n").join("\n");

globalThis.GPUShaderStage ??= { VERTEX: 0x1, FRAGMENT: 0x2, COMPUTE: 0x4 };
globalThis.GPUBufferUsage ??= {
  VERTEX: 0x0020,
  INDEX: 0x0010,
  UNIFORM: 0x0040,
  STORAGE: 0x0080,
  COPY_DST: 0x0008,
};

enableEngineTsResolution();

const loadGroundPrimitiveRenderer = () => {
  const entryPath = resolve(WEBGPU_DIR, "WebGPUGroundPrimitiveRenderer.js");
  return bundle({
    path: entryPath,
    source: lf(readFileSync(entryPath, "utf8")),
    real: [
      "Cartesian3",
      "ComponentDatatype",
      "defined",
      "EncodedCartesian3",
      "Matrix4",
      "oneTimeWarning",
    ],
    realDir: CORE_PKG_DIR,
    stubSources: {
      "../Pass.js":
        "export default { CESIUM_3D_TILE_CLASSIFICATION: 0, CESIUM_3D_TILE_CLASSIFICATION_IGNORE_SHOW: 1, TERRAIN_CLASSIFICATION: 2 };",
      "../../Scene/SceneMode.js":
        "export default { MORPHING: 0, COLUMBUS_VIEW: 1, SCENE2D: 2, SCENE3D: 3 };",
      "../../Shaders/WebGPU/chunks/functions/csm_depthClamp.js":
        'export default "";',
      "../../Shaders/WebGPU/chunks/functions/csm_reverseLogDepth.js":
        'export default "";',
      "../../Shaders/WebGPU/chunks/functions/csm_vertexLogDepth.js":
        'export default "";',
      "../../Shaders/WebGPU/chunks/functions/csm_writeLogDepth.js":
        'export default "";',
      "./WebGPUBuffer.js":
        "export default { createVertexBuffer() { return {}; } };",
      "./WebGPUDrawCommand.js":
        "export default class WebGPUDrawCommand { constructor(o) { Object.assign(this, o); } }",
      "./WebGPUSceneFBTargetHelpers.js":
        "export function makeSceneFBTargets(fmt) { return [{ format: fmt }]; }",
      "./WebGPUBindGroupLayoutHelpers.js":
        "export const Stage = { VERTEX: 1, FRAGMENT: 2, VERTEX_FRAGMENT: 3 }; export const makeBindGroupLayout = () => ({}); export const uniformBuffer = () => ({}); export const sampler = () => ({}); export const texture = () => ({});",
      "./WebGPUPickCommandHelpers.js":
        "export function attachPickToColorCommand() {} export function findFirstGeometryInstancePickId() { return undefined; }",
      "./WebGPUClassificationBoundingVolume.js":
        "export function selectClassificationBoundingVolume() { return undefined; }",
      "./WebGPUGroundPrimitiveInstanceColor.js":
        "export function packClassificationColor() {}",
      "./WebGPUShaderDefines.js":
        "export const ShaderDefine = {}; export const ShaderSourceId = {};",
      "./WebGPUShaderModuleCache.js": "export class WebGPUShaderModuleCache {}",
      "./WebGPULogDepth.js":
        "export function isWebGPULogDepthActive() { return false; }",
      "./WebGPUFallbackWarning.js":
        "export function warnWebGPUFallbackOnce() {}",
      "./WebGPUDepthConfig.js":
        "export function isDeviceReverseZ() { return false; } export function resolveSceneDepthStencil(_d, ds) { return ds; }",
      "./WebGPUPipelineDescriptorUtils.js":
        "export function descriptorToGPU(d) { return d; }",
    },
  });
};

// ---------------------------------------------------------------------------
// Test 1: GlobeTerrain.wgsl per-vertex ground fog + frontFacing + LUT skip
// ---------------------------------------------------------------------------

test("GlobeTerrain.wgsl runs per-vertex ground atmosphere when fogDensity > 0 and keeps orbital per-fragment", () => {
  const src = lf(
    readFileSync(resolve(SHADER_DIR, "GlobeTerrain.wgsl"), "utf8"),
  );

  // Vertex shader computes ground scattering when tile.fogDensity > 0.0 (or debug)
  assert.match(
    src,
    /let\s+groundFogPerVertexActive\s*=\s*tile\.fogDensity\s*>\s*0\.0;\s*if\s*\(\(groundFogPerVertexActive\s*\|\|\s*perVertexAtmoDebugActive\)\s*&&\s*camera\.atmosphereParams\.w\s*>\s*0\.5\s*&&\s*mode\s*>\s*2\.5\)/,
    "vertexMain must march computeAtmosphereScatteringGround when tile.fogDensity > 0.0",
  );

  // Fragment shader gates fog/ground-atmosphere on frontFacing
  assert.match(
    src,
    /if\s*\(frontFacing\s*&&\s*\(fogDensity\s*>\s*0\.0\s*\|\|\s*groundAtmosphereEnabled\)\)/,
    "fragmentMain must gate fog and ground atmosphere on frontFacing",
  );

  // Fragment shader skips LUT / analytic evaluation when camera.atmosphereParams.w > 0.5
  const atmoBlockMatch = src.match(
    /if\s*\(frontFacing\s*&&\s*\(fogDensity\s*>\s*0\.0\s*\|\|\s*groundAtmosphereEnabled\)\)\s*\{([\s\S]*?)var\s+groundAtmoColor:\s*vec3<f32>;/,
  );
  assert.ok(atmoBlockMatch, "Expected fog/ground-atmosphere preamble block");
  assert.match(
    atmoBlockMatch[1],
    /if\s*\(camera\.atmosphereParams\.w\s*<=\s*0\.5\)\s*\{[\s\S]*sampleAtmosphereFogLut/,
    "LUT and analytic fallback must only evaluate when camera.atmosphereParams.w <= 0.5",
  );

  // Fragment shader consumes VS varyings when fogDensity > 0.0 && camera.sceneMode > 2.5,
  // and keeps per-fragment computeAtmosphereScatteringGround for orbital drape
  assert.match(
    src,
    /if\s*\(fogDensity\s*>\s*0\.0\s*&&\s*camera\.sceneMode\s*>\s*2\.5\)\s*\{[\s\S]*?input\.v_atmosphereRayleighColor,\s*input\.v_atmosphereMieColor[\s\S]*?groundAtmoOpacity\s*=\s*input\.v_atmosphereOpacity;\s*\}\s*else\s*\{[\s\S]*?computeAtmosphereScatteringGround\(positionWC,\s*lightDir\)/,
    "fragmentMain must use VS varyings for ground fog and per-fragment march for orbital drape",
  );
});

// ---------------------------------------------------------------------------
// Test 2: GlobeTerrain.wgsl unclamped saturation parity
// ---------------------------------------------------------------------------

test("GlobeTerrain.wgsl applyImageryLayer keeps adjusted unclamped for outColor while clamping layerColor", () => {
  const src = lf(
    readFileSync(resolve(SHADER_DIR, "GlobeTerrain.wgsl"), "utf8"),
  );
  const fnMatch = src.match(
    /fn\s+applyImageryLayer\([\s\S]*?return\s+LayerComposite\(([^\n;]+)\);/,
  );
  assert.ok(fnMatch, "Expected applyImageryLayer returning LayerComposite");
  const fnBody = fnMatch[0];

  assert.match(
    fnBody,
    /dot\(adjusted,\s*vec3<f32>\(0\.2125,\s*0\.7154,\s*0\.0721\)\)/,
    "applyImageryLayer should use WebGL czm_saturation luminance weights (0.2125, 0.7154, 0.0721)",
  );
  assert.doesNotMatch(
    fnBody,
    /adjusted\s*=\s*clamp\s*\(/,
    "applyImageryLayer must not clamp adjusted before compositing outColor",
  );
  assert.match(
    fnBody,
    /let\s+clampedLayerColor\s*=\s*clamp\(adjusted,\s*vec3<f32>\(0\.0\),\s*vec3<f32>\(1\.0\)\);/,
    "applyImageryLayer should clamp clampedLayerColor for the night-lights field",
  );
  assert.match(
    fnMatch[1],
    /outColor,\s*max\(outAlpha,\s*0\.0\),\s*clampedLayerColor,\s*nightFade,\s*nightCoverage/,
    "LayerComposite must return unclamped outColor and clampedLayerColor as the 3rd field",
  );
});

// ---------------------------------------------------------------------------
// Test 3: WebGPUGroundPrimitiveRenderer instance show state & early-out
// ---------------------------------------------------------------------------

function makeBatchPrimitive(showValues) {
  return {
    _primitive: {
      _batchTableAttributeIndices: { show: 0 },
      _batchTable: {
        _numberOfInstances: showValues.length,
        getBatchedAttribute(idx, attrIdx) {
          assert.equal(attrIdx, 0);
          return showValues[idx];
        },
      },
    },
  };
}

test("WebGPUGroundPrimitiveRenderer resolveInstanceShowState handles all-shown, all-hidden, and mixed batches", async () => {
  const { resolveInstanceShowState, createWebGPUGroundPrimitiveCommands } =
    await loadGroundPrimitiveRenderer();

  // No batch table -> null
  assert.equal(resolveInstanceShowState({}), null);

  // All visible
  const allShown = resolveInstanceShowState(
    makeBatchPrimitive([1, { x: 1 }, [1]]),
  );
  assert.equal(allShown.count, 3);
  assert.equal(allShown.visibleCount, 3);
  assert.equal(allShown.signature, "");
  assert.deepEqual(Array.from(allShown.visible), [1, 1, 1]);

  // All hidden (mixed scalar 0 and object { x: 0 })
  const allHiddenPrim = makeBatchPrimitive([0, { x: 0 }]);
  const allHidden = resolveInstanceShowState(allHiddenPrim);
  assert.equal(allHidden.count, 2);
  assert.equal(allHidden.visibleCount, 0);
  assert.deepEqual(Array.from(allHidden.visible), [0, 0]);

  // Early-out returns empty commands when visibleCount === 0
  const cmdResult = createWebGPUGroundPrimitiveCommands(allHiddenPrim, {
    context: { device: {} },
  });
  assert.deepEqual(cmdResult.colorCommands, []);
  assert.deepEqual(cmdResult.pickCommands, []);
  assert.equal(cmdResult.colorCommand, null);
  assert.equal(cmdResult.stencilCommand, null);
  assert.equal(cmdResult.pickCommand, null);
  assert.equal(cmdResult.ignoreShowCommand, null);

  // Mixed visibility produces distinct signatures when flipped
  const mixedA = resolveInstanceShowState(makeBatchPrimitive([1, 0, 1]));
  const mixedB = resolveInstanceShowState(makeBatchPrimitive([0, 1, 1]));
  assert.equal(mixedA.visibleCount, 2);
  assert.equal(mixedB.visibleCount, 2);
  assert.equal(mixedA.signature, "101");
  assert.equal(mixedB.signature, "011");
  assert.notEqual(mixedA.signature, mixedB.signature);
});
