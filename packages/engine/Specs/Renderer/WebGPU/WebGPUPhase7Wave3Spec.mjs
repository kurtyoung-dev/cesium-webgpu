/**
 * Pure-Node verification of Phase 7 Wave 3 WebGPU visual & shader parity fixes:
 *   1. ProceduralSkyCubemap.wgsl: cancellation-free ground-hemisphere ray/sphere
 *      intersection formula + `rayLength <= 0.0` guard in `computeScattering`.
 *   2. GlobeTerrain.wgsl: vertical exaggeration `normalMC` transform matching
 *      `GlobeVS.glsl` + `out.v_height = planarHeight` for elevation bands/contours.
 *   3. WebGPUPrimitiveCommands + Primitive WGSL lit shaders: `faceForward` packed in
 *      `camera.lightDirection.w` (`ud[59]`), translucent diffuse clamp flag in
 *      `camera.logDepth.w` (`ud[LIT_LOG_DEPTH_OFFSET + 3]`), `FACE_FORWARD` normal
 *      flip + `min(diffuse, 1.0)` in `PrimitivePhong*` & `PrimitiveMat*Lit`, and
 *      removal of fabricated `pow(NdotH, 32.0)` specular on 7 `PrimitiveMat*Lit` shaders.
 *   4. WebGPUGroundPrimitiveRenderer.js: Checkerboard floored modulo and midpoint seam
 *      antialiasing matching `CheckerboardMaterial.glsl`.
 *
 * Run: node --test packages/engine/Specs/Renderer/WebGPU/WebGPUPhase7Wave3Spec.mjs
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
const SHADERS_DIR = resolve(ENGINE_SOURCE, "Shaders/WebGPU");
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

function loadPrimitiveCommands() {
  const pcPath = resolve(WEBGPU_DIR, "WebGPUPrimitiveCommands.ts");
  return bundle({
    path: pcPath,
    source: lf(readFileSync(pcPath, "utf8")),
    real: [
      "AttributeCompression",
      "BoundingRectangle",
      "Cartesian2",
      "Cartesian3",
      "ComponentDatatype",
      "defined",
      "DeveloperError",
      "EncodedCartesian3",
      "GeometryAttribute",
      "Matrix3",
      "Matrix4",
      "PrimitiveType",
    ],
    realDir: CORE_PKG_DIR,
    stubSources: {
      "../Pass.js": "export default { OPAQUE: 4, TRANSLUCENT: 6 };",
      "../../Scene/SceneMode.js": "export default { SCENE3D: 3 };",
      "../../Scene/ShadowMode.js": "export default { ENABLED: 1 };",
      "./WebGPUBuffer.js":
        "export default { createVertexBuffer: () => ({}), createIndexBuffer: () => ({}) };",
      "./WebGPUDrawCommand.js":
        "export default class WebGPUDrawCommand { constructor(o) { Object.assign(this, o); } }",
      "./WebGPUDepthConfig.js":
        "export const resolveSceneDepthStencil = (_d, ds) => ds;",
      "./WebGPUBindGroupLayoutHelpers.js": `
        export const Stage = { VERTEX: 1, FRAGMENT: 2, VERTEX_FRAGMENT: 3 };
        export const sampler = () => ({});
        export const texture = () => ({});
        export const uniformBuffer = () => ({});
      `,
      "./WebGPUPrimitivePipelineCache.js": `
        export const getCachedPrimitiveBGL = () => ({});
        export const getCachedPrimitivePipelineLayout = () => ({});
        export const getCachedPrimitiveRenderPipeline = () => ({});
        export const getCachedPrimitiveShaderModule = () => ({ module: {} });
      `,
      "./WebGPUTexture.js": "export class WebGPUTexture {}",
      "./WebGPUPrimitiveShaders.js": `
        export const selectWebGPUShader = () => ({ type: "basic", code: "" });
        export const getVertexLayoutForShader = () => ({ floatsPerVertex: 10, stride: 40, layout: {} });
        export const getPolylineAppearanceVertexLayout = () => ({ floatsPerVertex: 42, stride: 168, layout: {} });
        export const selectPolylineMaterialShader = () => ({ type: "PolylineColor", code: "", needsTexture: false });
        export const getPolylineMaterialVertexLayout = () => ({ floatsPerVertex: 40, stride: 160, layout: {} });
        export const getShaderSource = () => "";
        export const getPickShaderForType = () => "";
        export const isPhongShader = () => false;
        export const isTexturedShader = () => false;
        export const selectMaterialShader = () => ({ type: "flat", code: "" });
        export const getMaterialVertexLayout = () => ({ floatsPerVertex: 8, stride: 32, layout: {} });
        export const getMaterialPickShaderForType = () => "";
        export const isMaterialLitShader = () => false;
        export const isPBRShader = () => false;
      `,
      "./WebGPUPipelineCache.js": "export default {};",
      "./WebGPUShaderModule.js": "export default { create: () => ({}) };",
      "./WebGPUShaderDefines.js":
        "export const ShaderDefine = { LOG_DEPTH: 1 };",
      "./WebGPUShaderPreprocessor.js": "export const preprocess = (s) => s;",
      "./WebGPULogDepth.js": `
        export const isWebGPULogDepthActive = () => false;
        export const isWebGPUPickLogDepthActive = () => false;
      `,
      "./WebGPUMaterialUploadState.js": `
        export const createMaterialUploadState = () => ({});
        export const uploadMaterialUniformBuffer = () => {};
      `,
      "./WebGPUPrimitivePickShaders.js":
        "export const createColorPickShaderWGSL = () => '';",
      "./WebGPUEffectsBindGroup.js": `
        export const getEffectsBindGroupLayout = () => ({});
        export const getPlaceholderEffects = () => ({ bindGroup: {} });
        export const createEffectsBindGroup = () => ({});
      `,
      "./WebGPUModelMatrixUtils.js":
        "export const writeModelMatrixColumns = () => {};",
      "./RenderStateToPipelineVariant.js": `
        export const renderStateToBlendState = () => undefined;
        export const applyPerEncoderState = () => {};
      `,
      "./WebGPUPrimitiveMaterialShared.js": `
        export const buildPolylineVertexData = () => new Float32Array(0);
        export const ensureMaterialTextureBindGroup = () => {};
      `,
      "./WebGPUPrimitiveMaterialTextureSource.js": `
        export const areMaterialTextureSlotsBound = () => true;
        export const chooseMaterialTextureSlots = () => [];
        export const recordMaterialTextureSlotsBound = () => {};
        export const releaseCreatedMaterialTexture = () => {};
      `,
      "./WebGPUPrimitiveCameraQuaternion.js":
        "export const writeNormalizedInverseViewQuaternion = () => {};",
      "./WebGPUPrimitiveWaterMrt.js":
        "export const resolveMaterialWaterMrtConfig = () => ({});",
      "./WebGPUSceneFBTargetHelpers.js": `
        export const isSceneFBMrtMode = () => false;
        export const makeSceneFBTargets = (fmt) => [{ format: fmt }];
      `,
      "../../Shaders/WebGPU/Primitive/PrimitiveDepthFailColor.js":
        'export default "";',
      "./WebGPUClusteredLightingBGL.js":
        "export const substituteClusteredLightingGroup = (s) => s;",
      "../../Shaders/WebGPU/chunks/structs/ClusteredLighting.js":
        'export default "";',
      "./WebGPUPrimitiveShadowCast.js": `
        export const configurePrimitiveShadowCastCommand = () => {};
        export const updatePrimitiveShadowCastCommand = () => {};
      `,
      "./WebGPUPrimitivePolylinePick.js": `
        export const createPolylinePickCommand = () => ({});
        export const ensurePolylinePickPipeline = () => {};
        export const getProjectedPositionOffset = () => 24;
        export const getVertexBatchIds = (attrs) => attrs?.batchId?.values ?? null;
        export const isPolylinePickable = () => false;
        export const packPolylinePickVertices = (v) => v;
        export const resolveInstanceColors = () => undefined;
      `,
    },
  });
}

test("1. ProceduralSkyCubemap.wgsl uses cancellation-free ground intersection and zero-rayLength guard", () => {
  const wgsl = readFileSync(
    resolve(SHADERS_DIR, "Compute/ProceduralSkyCubemap.wgsl"),
    "utf8",
  );
  assert.match(wgsl, /if\s*\(rayLength\s*<=\s*0\.0\)/);
  assert.match(
    wgsl,
    /let originRadius = u\.innerRadius \+ u\.ellipsoidHeight;/,
  );
  assert.match(wgsl, /let halfB = originRadius \* dir\.y;/);
  assert.match(
    wgsl,
    /let groundC = u\.ellipsoidHeight \* \(2\.0 \* u\.innerRadius \+ u\.ellipsoidHeight\);/,
  );
  assert.match(wgsl, /let groundDisc = halfB \* halfB - groundC;/);
  assert.match(wgsl, /let onEllipsoid = halfB < 0\.0 && groundDisc >= 0\.0;/);
  assert.equal(
    wgsl.includes(
      "raySphereIntersectionInterval(viewOrigin, dir, u.innerRadius)",
    ),
    false,
  );

  // Verify FP32 numerical stability at ellipsoidHeight = 0, WGS84 radius, dir.y = -0.5.
  const f = Math.fround;
  const innerRadius = f(6378137.0);
  const ellipsoidHeight = f(0.0);
  const originRadius = f(innerRadius + ellipsoidHeight);
  const halfB = f(originRadius * f(-0.5));
  const groundC = f(
    ellipsoidHeight * f(f(2.0 * innerRadius) + ellipsoidHeight),
  );
  const groundDisc = f(f(halfB * halfB) - groundC);
  const onEllipsoid = halfB < 0.0 && groundDisc >= 0.0;
  const groundDenom = f(-halfB + f(Math.sqrt(Math.max(groundDisc, 0.0))));
  const groundDistance = groundDenom > 0.0 ? f(groundC / groundDenom) : 0.0;
  assert.equal(onEllipsoid, true);
  assert.equal(groundDistance, 0);
  assert.equal(Number.isFinite(groundDistance), true);
});

test("2. GlobeTerrain.wgsl transforms normalMC by verticalExaggeration and outputs v_height = planarHeight", () => {
  const wgsl = readFileSync(
    resolve(SHADERS_DIR, "Globe/GlobeTerrain.wgsl"),
    "utf8",
  );
  assert.match(wgsl, /var normalMC = octDecode\(encodedNormal\);/);
  assert.match(
    wgsl,
    /let normalProj = dot\(normalMC, exagEllipsoidNormal\) \* exagEllipsoidNormal;\s*let normalRej = normalMC - normalProj;\s*normalMC = normalize\(normalProj \+ normalRej \* exaggeration\);/,
  );
  assert.match(wgsl, /out\.v_height = planarHeight;/);
  assert.equal(wgsl.includes("out.v_height = resolvedHeight;"), false);
});

test("3. WebGPUPrimitiveCommands packs faceForward/translucent flags and lit WGSL shaders match GLSL phong", async () => {
  const mod = await loadPrimitiveCommands();
  const { writeRTEUniformsLit, LIT_CAMERA_BYTES, LIT_LOG_DEPTH_OFFSET } = mod;

  const { Matrix4, Cartesian3 } = mod.__real ?? {};
  const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const rte = {
    mvpRTE: identity.slice(),
    modelViewRTE: identity.slice(),
    modelView: identity.slice(),
    camHigh: { x: 0, y: 0, z: 0 },
    camLow: { x: 0, y: 0, z: 0 },
    modelMatrix: identity.slice(),
    modelMatrix3: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    camWorldHigh: { x: 0, y: 0, z: 0 },
    camWorldLow: { x: 0, y: 0, z: 0 },
  };
  const uniformState = {
    sunDirectionEC: { x: 0, y: 0, z: 1 },
    previousViewProjection: identity.slice(),
    inverseViewRotation: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    currentFrustum: { x: 0.1, y: 1000.0 },
    oneOverLog2FarDepthFromNearPlusOne: 0.1,
    ellipsoid: { oneOverRadii: { x: 1, y: 1, z: 1 } },
  };
  void Matrix4;
  void Cartesian3;

  const ud = new Float32Array(LIT_CAMERA_BYTES / 4);
  for (const [ff, tr, expFF, expTr] of [
    [false, false, 0.0, 0.0],
    [true, false, 1.0, 0.0],
    [false, true, 0.0, 1.0],
    [true, true, 1.0, 1.0],
  ]) {
    writeRTEUniformsLit(ud, rte, uniformState, ff, tr);
    assert.equal(ud[59], expFF, `faceForward=${ff} failed`);
    assert.equal(
      ud[LIT_LOG_DEPTH_OFFSET + 3],
      expTr,
      `translucent=${tr} failed`,
    );
  }

  for (const relPath of [
    "Primitive/PrimitivePhongColor.wgsl",
    "Primitive/PrimitivePhongTexturedColor.wgsl",
  ]) {
    const src = readFileSync(resolve(SHADERS_DIR, relPath), "utf8");
    assert.match(
      src,
      /if \(camera\.lightDirection\.w > 0\.5 && normal\.z < 0\.0\) \{\s*normal = -normal;\s*\}/,
      `${relPath} missing faceForward flip`,
    );
    assert.match(
      src,
      /if \(camera\.logDepth\.w > 0\.5\) \{\s*diffuse = min\(diffuse, 1\.0\);\s*\}/,
      `${relPath} missing translucent diffuse clamp`,
    );
  }

  for (const name of [
    "PrimitiveMatCheckerLit.wgsl",
    "PrimitiveMatColorLit.wgsl",
    "PrimitiveMatDotLit.wgsl",
    "PrimitiveMatFadeLit.wgsl",
    "PrimitiveMatGridLit.wgsl",
    "PrimitiveMatImageLit.wgsl",
    "PrimitiveMatStripeLit.wgsl",
  ]) {
    const src = readFileSync(resolve(SHADERS_DIR, `Primitive/${name}`), "utf8");
    assert.equal(
      src.includes("pow(NdotH, 32.0)"),
      false,
      `${name} still contains fabricated specular`,
    );
    assert.match(
      src,
      /if \(camera\.lightDirection\.w > 0\.5 && normal\.z < 0\.0\)/,
      `${name} missing faceForward flip`,
    );
    assert.match(
      src,
      /if \(camera\.logDepth\.w > 0\.5\)/,
      `${name} missing translucent diffuse clamp`,
    );
  }
});

test("4. WebGPUGroundPrimitiveRenderer Checkerboard uses floored modulo and midpoint seam blend", () => {
  const src = readFileSync(
    resolve(WEBGPU_DIR, "WebGPUGroundPrimitiveRenderer.js"),
    "utf8",
  );
  assert.match(
    src,
    /let cellSum = floor\(repeatS \* st\.x\) \+ floor\(repeatT \* st\.y\);\s*let parity = cellSum - 2\.0 \* floor\(cellSum \* 0\.5\);/,
  );
  assert.match(src, /let seamColor = mix\(lightColor, darkColor, 0\.5\);/);
  assert.match(src, /return mix\(seamColor, solidColor, fade\);/);
  assert.equal(src.includes("% 2.0"), false);
});
