/**
 * Shadow-cast pipeline creation, uniform packing, pass descriptors and
 * topology / cull key derivation for `WebGPUShadowMapRenderer.js`.
 *
 * @private
 * @module WebGPUShadowCastPipelines
 */
import defined from "../../Core/defined.js";
import EncodedCartesian3 from "../../Core/EncodedCartesian3.js";
import Matrix4 from "../../Core/Matrix4.js";
import WebGPUBuffer from "./WebGPUBuffer.js";
import {
  makeBindGroupLayout,
  uniformBuffer,
  Stage,
} from "./WebGPUBindGroupLayoutHelpers.js";
import { toWebGPUShadowReceiveMatrix } from "./WebGPUShadowReceiveTransform.js";
// Shadow casting and color rendering bake the same topology axis, so they
// both read it from the model topology helpers.
import {
  modelPrimitiveState,
  modelTopologyAxisToken,
  modelTopologyRealizationFrom,
} from "./WebGPUModelTopology.js";
import { SHADOW_CAST_VARIANTS } from "./WebGPUShadowCastVariants.js";

const SHADOW_MAP_SIZE = 2048;
const SHADOW_UNIFORM_SIZE = 128;

const DEFAULT_SHADOW_CAST_TOPOLOGY = "triangle-list";
const DEFAULT_SHADOW_CAST_CULL_MODE = "back";
// `ShadowMap` point passes are ordered -X,-Y,-Z,+X,+Y,+Z, while WebGPU cube
// layers are +X,-X,+Y,-Y,+Z,-Z. This mapping keeps cast attachments aligned
// with direction-based cube sampling.
const POINT_LIGHT_PASS_TO_CUBE_LAYER = Object.freeze([1, 3, 5, 0, 2, 4]);

const scratchEncodedCamera = new EncodedCartesian3();
const scratchLightViewProjection = new Matrix4();
const scratchCameraTranslation = new Matrix4();
const scratchShadowCastMatrix = new Matrix4();
const scratchPointShadowViewMatrix = new Matrix4();

const SHADOW_CAST_BIND_GROUP_PREFIX = `
struct U { lightVP: mat4x4<f32>, camH: vec3<f32>, _p0: f32, camL: vec3<f32>, _p1: f32,
  depthBias: f32, normalBias: f32, _p2: vec2<f32> };
@group(0) @binding(0) var<uniform> u: U;
@fragment fn fs() {}
`;

function getPointLightCubeLayer(passIndex) {
  return POINT_LIGHT_PASS_TO_CUBE_LAYER[passIndex];
}

function getShadowCastTopology(command) {
  return command?._shadowCastTopology ?? DEFAULT_SHADOW_CAST_TOPOLOGY;
}

/**
 * Return the strip-index half of the topology axis. WebGPU derives a strip's
 * implicit primitive-restart value from its index format, so uint16 and
 * uint32 casters require different pipelines. Producers set this alongside
 * `_shadowCastTopology`; non-strip pipelines leave it undefined.
 *
 * @private
 */
function getShadowCastStripIndexFormat(command) {
  return command?._shadowCastStripIndexFormat;
}

function getShadowCastCullMode(command, invertWinding = false) {
  const explicit = command?._shadowCastCullMode;
  let cullMode;
  if (explicit === "none" || explicit === "back" || explicit === "front") {
    cullMode = explicit;
  } else {
    const cull = command?.renderState?.cull;
    cullMode = cull?.enabled === false ? "none" : DEFAULT_SHADOW_CAST_CULL_MODE;
  }
  // WebGL ShadowMap derives every enabled caster against the shadow map's
  // back-face render state; it only inherits the source command's enabled/
  // disabled bit (ShadowMap.js createCastDerivedCommand). Do not copy a color
  // pipeline's front-face choice into the depth caster.
  if (!invertWinding || cullMode === "none") {
    return cullMode;
  }
  return cullMode === "back" ? "front" : "back";
}

/**
 * Build the cast-pipeline cache key. Its topology segment comes from
 * `modelTopologyAxisToken`, the same source used by model color keys, so the
 * two paths cannot encode the axis differently.
 *
 * `triangle-list` appends `|ttriangle-list`. A strip also appends its index
 * format, so uint16 and uint32 `triangle-strip` casters cannot share an entry.
 *
 * @private
 */
function getShadowCastPipelineCacheKey(
  layoutKey,
  stride,
  topology,
  cullMode,
  stripIndexFormat,
) {
  const axis = modelTopologyAxisToken(
    modelTopologyRealizationFrom(topology, stripIndexFormat),
  );
  return `${layoutKey}|s${stride}|t${axis}|c${cullMode}`;
}

/**
 * Builds (and caches) the shadow cast pipeline for a given layout variant.
 * Pipelines are cached on the shadow map's `_webgpuCache.castPipelines` Map
 * keyed by layout, stride, topology, and cull mode, so each shadow map only
 * pays creation cost once per pipeline-baked state tuple it encounters.
 *
 * The optional `overrideStride` replaces the first vertex buffer's declared
 * `arrayStride`. Some callers append per-vertex data after the position, such
 * as uncompressed terrain layouts spanning 28 to 44 bytes. Without the
 * override, WebGPU would use the variant's default stride and misalign every
 * vertex after the first.
 *
 * @private
 */
function _getOrCreateCastPipeline(
  device,
  cache,
  layoutKey,
  overrideStride,
  topology = DEFAULT_SHADOW_CAST_TOPOLOGY,
  cullMode = DEFAULT_SHADOW_CAST_CULL_MODE,
  // Required for `line-strip` and `triangle-strip`, and undefined otherwise.
  stripIndexFormat = undefined,
) {
  if (!defined(cache.castPipelines)) {
    cache.castPipelines = new Map();
    cache.castBindGroups = new Map();
  }
  const variant = SHADOW_CAST_VARIANTS[layoutKey];
  if (!defined(variant)) {
    return null;
  }

  // Work out the effective arrayStride for the first vertex buffer. Variants
  // that don't set `overrideStride` fall back to their declared stride.
  const declaredStride = variant.buffers?.[0]?.arrayStride ?? 0;
  const effectiveStride = defined(overrideStride)
    ? overrideStride
    : declaredStride;
  const strideDiffers = effectiveStride !== declaredStride;
  const castTopology = modelTopologyRealizationFrom(topology, stripIndexFormat);
  const effectiveKey = getShadowCastPipelineCacheKey(
    layoutKey,
    effectiveStride,
    topology,
    cullMode,
    stripIndexFormat,
  );

  let entry = cache.castPipelines.get(effectiveKey);
  if (defined(entry)) {
    return entry;
  }

  const mod = device.createShaderModule({
    label: `Shadow cast (${effectiveKey})`,
    code: SHADOW_CAST_BIND_GROUP_PREFIX + variant.vsCode,
  });
  // Build the BGL. Binding 0 is always the shared lightVP/camera UB
  // (`u` in the shader prefix). Variants that need additional
  // per-command bindings (model matrix, tile uniforms) list them in
  // `extraBindings`, which are appended after the shared entry.
  const bindGroupLayoutEntries = [uniformBuffer(0, Stage.VERTEX)];
  if (defined(variant.extraBindings)) {
    for (const eb of variant.extraBindings) {
      bindGroupLayoutEntries.push(eb);
    }
  }
  const bgl = makeBindGroupLayout(
    device,
    `Shadow cast BGL (${effectiveKey})`,
    bindGroupLayoutEntries,
  );

  // Shallow-clone the buffer layouts when overriding so the shared
  // `SHADOW_CAST_VARIANTS` entry remains immutable.
  let buffers = variant.buffers;
  if (strideDiffers) {
    buffers = variant.buffers.map((buf, idx) =>
      idx === 0 ? { ...buf, arrayStride: effectiveStride } : buf,
    );
  }

  const pipeline = device.createRenderPipeline({
    label: `Shadow cast pipeline (${effectiveKey})`,
    layout: device.createPipelineLayout({ bindGroupLayouts: [bgl] }),
    vertex: { module: mod, entryPoint: "vs", buffers },
    fragment: { module: mod, entryPoint: "fs", targets: [] },
    // Use the model color pipeline's topology builder so topology and strip
    // index format are emitted together.
    primitive: modelPrimitiveState(castTopology, cullMode),
    depthStencil: {
      format: "depth32float",
      depthWriteEnabled: true,
      // `less-equal` for planetary-scale precision robustness — the
      // CSM far cascades can project shadow casters onto the cascade
      // far plane and `less` would discard them.
      depthCompare: "less-equal",
    },
  });

  entry = { pipeline, bgl, cacheKey: effectiveKey };
  cache.castPipelines.set(effectiveKey, entry);
  return entry;
}

function ensureTerrainShadowCastUniforms(device, cache) {
  if (defined(cache.terrainCastUniformBuffer)) {
    return;
  }
  cache.terrainCastUniformBuffer = WebGPUBuffer.createUniformBuffer(
    device,
    SHADOW_UNIFORM_SIZE,
    "Shadow terrain uniforms",
  );
  cache.terrainCastUniformData = new Float32Array(SHADOW_UNIFORM_SIZE / 4);
  cache.terrainCastBindGroups = new Map();
}

function computeShadowCastRteMatrix(
  lightCamera,
  sceneCameraPositionWC,
  result,
  viewMatrix = lightCamera.viewMatrix,
) {
  const frustum = lightCamera.frustum;
  const projection =
    typeof frustum.getProjectionMatrix === "function"
      ? frustum.getProjectionMatrix(lightCamera.clipSpaceConvention)
      : frustum.projectionMatrix;

  Matrix4.multiply(projection, viewMatrix, scratchLightViewProjection);
  // Cast shaders emit scene-camera-relative world coordinates. Reintroduce
  // that origin in double precision before the matrix is packed to f32.
  Matrix4.fromTranslation(sceneCameraPositionWC, scratchCameraTranslation);
  return Matrix4.multiply(
    scratchLightViewProjection,
    scratchCameraTranslation,
    result,
  );
}

function resolveShadowCastCameraPosition(frameState) {
  return (
    frameState?.context?.uniformState?.cameraPosition ??
    frameState?.camera?.positionWC
  );
}

/**
 * Computes the native WebGPU point-shadow cast transform for one shared
 * `ShadowMap` cube-face camera.
 *
 * Cesium's shared point cameras retain WebGL's bottom-left cube-face
 * convention. WebGPU render attachments use a top-left framebuffer origin,
 * while `texture_depth_cube` lookup follows the face basis used by the
 * repository's dynamic-environment capture. Negating the camera view's Y row
 * mirrors only the rendered face vertically, preserving the shared WebGL
 * cameras and their frustum volumes. The corresponding winding reflection is
 * handled by `getShadowCastCullMode(command, true)` in the point pass.
 *
 * @private
 */
function computeWebGPUPointShadowCastRteMatrix(
  lightCamera,
  sceneCameraPositionWC,
  result,
) {
  Matrix4.clone(lightCamera.viewMatrix, scratchPointShadowViewMatrix);
  scratchPointShadowViewMatrix[1] = -scratchPointShadowViewMatrix[1];
  scratchPointShadowViewMatrix[5] = -scratchPointShadowViewMatrix[5];
  scratchPointShadowViewMatrix[9] = -scratchPointShadowViewMatrix[9];
  scratchPointShadowViewMatrix[13] = -scratchPointShadowViewMatrix[13];
  return computeShadowCastRteMatrix(
    lightCamera,
    sceneCameraPositionWC,
    result,
    scratchPointShadowViewMatrix,
  );
}

function packShadowCastMatrix(
  data,
  lightCamera,
  sceneCameraPositionWC,
  webgpuPointFace = false,
) {
  const computeMatrix = webgpuPointFace
    ? computeWebGPUPointShadowCastRteMatrix
    : computeShadowCastRteMatrix;
  computeMatrix(lightCamera, sceneCameraPositionWC, scratchShadowCastMatrix);
  Matrix4.pack(scratchShadowCastMatrix, data, 0);
}

/**
 * Packs shadow cast uniforms.
 * @private
 */
function packShadowCastBias(data, shadowMap, isTerrain = false) {
  // Point shadows apply `_pointBias.depthBias` once during cube receive, just
  // like WebGL; adding caster bias here would double-bias the comparison.
  // Directional/spot native casting keeps separate primitive and terrain
  // payloads because the shared renderer gives those families different
  // separation values.
  const isPointLight = shadowMap._isPointLight === true;
  const bias = isTerrain
    ? (shadowMap._terrainBias ?? shadowMap._primitiveBias ?? {})
    : (shadowMap._primitiveBias ?? shadowMap._terrainBias ?? {});
  data[24] = isPointLight ? 0.0 : (bias.depthBias ?? 0.00002);
  data[25] = bias.normalShadingSmooth ?? 0.0;
  data[26] = 0.0;
  data[27] = 0.0;
}

function packShadowCastUniforms(
  data,
  shadowMap,
  frameState,
  sceneCameraPositionWC = resolveShadowCastCameraPosition(frameState),
) {
  // `_shadowMapMatrix` is the eye-to-texture receive transform. The cast pass
  // needs the pass camera's raw world-to-clip transform instead.
  const lightCamera =
    shadowMap._passes?.[0]?.camera ??
    shadowMap._shadowMapCamera ??
    shadowMap._lightCamera;
  packShadowCastMatrix(data, lightCamera, sceneCameraPositionWC);

  EncodedCartesian3.fromCartesian(sceneCameraPositionWC, scratchEncodedCamera);
  data[16] = scratchEncodedCamera.high.x;
  data[17] = scratchEncodedCamera.high.y;
  data[18] = scratchEncodedCamera.high.z;
  data[19] = 0.0;
  data[20] = scratchEncodedCamera.low.x;
  data[21] = scratchEncodedCamera.low.y;
  data[22] = scratchEncodedCamera.low.z;
  data[23] = 0.0;

  packShadowCastBias(data, shadowMap, false);
}

/**
 * Creates a shadow map render pass descriptor.
 * @param {ShadowMap} shadowMap
 * @returns {GPURenderPassDescriptor|null}
 */
function getShadowPassDescriptor(shadowMap) {
  const cache = shadowMap._webgpuCache;
  if (!defined(cache) || !defined(cache.depthTextureView)) {
    return null;
  }

  return {
    colorAttachments: [],
    depthStencilAttachment: {
      view: cache.depthTextureView,
      depthClearValue: 1.0,
      depthLoadOp: "clear",
      depthStoreOp: "store",
    },
  };
}

/**
 * Create a cube-face pass descriptor for point-light shadow casting. The
 * depth attachment targets one face so each of the six cast passes writes a
 * distinct cube-texture layer.
 *
 * @param {ShadowMap} shadowMap
 * @param {number} passIndex Legacy ShadowMap pass index, 0..5.
 * @returns {GPURenderPassDescriptor|null}
 * @private
 */
function getPointLightFacePassDescriptor(shadowMap, passIndex) {
  const cache = shadowMap._webgpuCache;
  if (!defined(cache) || !cache.isCube) {
    return null;
  }
  const layer = getPointLightCubeLayer(passIndex);
  const view = cache.cubeFaceViews?.[layer];
  if (!defined(view)) {
    return null;
  }
  return {
    label: `Shadow point pass ${passIndex} -> cube layer ${layer}`,
    colorAttachments: [],
    depthStencilAttachment: {
      view,
      depthClearValue: 1.0,
      depthLoadOp: "clear",
      depthStoreOp: "store",
    },
  };
}

/**
 * Gets the shadow map texture and sampler for use in color pass shaders.
 *
 * Returns the directional or spot 2D fields and, for point lights, the cube
 * depth view, light position, and clipping planes needed by cube receivers.
 * Two-dimensional callers can ignore the point-light fields;
 * `WebGPUEffectsBindGroup.js` also reads them directly from
 * `shadowMap._webgpuCache`.
 *
 * @param {ShadowMap} shadowMap
 * @returns {{
 *   texture: GPUTexture,
 *   view: GPUTextureView,
 *   sampler: GPUSampler,
 *   matrix: Matrix4,
 *   size: number,
 *   darkness: number,
 *   softShadows: boolean,
 *   isPointLight: boolean,
 *   cubeView: (GPUTextureView|undefined),
 *   lightPositionWC: (object|undefined),
 *   farPlane: (number|undefined),
 *   nearPlane: (number|undefined),
 *   pointDepthBias: (number|undefined)
 * }|null}
 */
function getShadowMapResources(shadowMap) {
  const cache = shadowMap._webgpuCache;
  if (!defined(cache) || !defined(cache.depthTexture)) {
    return null;
  }

  const isPointLight =
    shadowMap._isPointLight === true && cache.isCube === true;

  // `_shadowMapMatrix` already lands in GL-origin shadow TEXTURE space (see
  // `WebGPUShadowReceiveTransform`); only the image origin still differs, and
  // the conversion is cached per shadow map so concurrent callers never alias
  // one module-level scratch.
  let matrix = Matrix4.IDENTITY;
  if (defined(shadowMap._shadowMapMatrix)) {
    cache.webgpuReceiveMatrix ??= new Matrix4();
    matrix = toWebGPUShadowReceiveMatrix(
      shadowMap._shadowMapMatrix,
      cache.webgpuReceiveMatrix,
    );
  }

  return {
    texture: cache.depthTexture,
    view: cache.depthTextureView,
    sampler: cache.comparisonSampler,
    matrix,
    size: cache.size ?? SHADOW_MAP_SIZE,
    // Use the faded `_darkness` value, which `ShadowMapComputations` ramps to
    // 1.0 as the light reaches the horizon. The public `darkness` value does
    // not include this terminator fade.
    darkness: shadowMap._darkness ?? shadowMap.darkness ?? 0.3,
    softShadows: shadowMap.softShadows ?? false,
    // Point-light receive fields stay undefined on directional and spot maps.
    isPointLight,
    cubeView: isPointLight ? cache.cubeDepthView : undefined,
    lightPositionWC: isPointLight
      ? shadowMap._lightCamera?.positionWC
      : undefined,
    farPlane: isPointLight ? shadowMap._pointLightRadius : undefined,
    nearPlane: isPointLight ? 1.0 : undefined,
    pointDepthBias: isPointLight
      ? (shadowMap._pointBias?.depthBias ?? 0.005)
      : undefined,
  };
}

export {
  SHADOW_MAP_SIZE,
  SHADOW_UNIFORM_SIZE,
  DEFAULT_SHADOW_CAST_TOPOLOGY,
  DEFAULT_SHADOW_CAST_CULL_MODE,
  SHADOW_CAST_BIND_GROUP_PREFIX,
  getPointLightCubeLayer,
  getShadowCastTopology,
  getShadowCastStripIndexFormat,
  getShadowCastCullMode,
  getShadowCastPipelineCacheKey,
  _getOrCreateCastPipeline,
  ensureTerrainShadowCastUniforms,
  computeShadowCastRteMatrix,
  resolveShadowCastCameraPosition,
  computeWebGPUPointShadowCastRteMatrix,
  packShadowCastMatrix,
  packShadowCastBias,
  packShadowCastUniforms,
  getShadowPassDescriptor,
  getPointLightFacePassDescriptor,
  getShadowMapResources,
};

const WebGPUShadowCastPipelines = Object.freeze({
  SHADOW_MAP_SIZE,
  SHADOW_UNIFORM_SIZE,
  DEFAULT_SHADOW_CAST_TOPOLOGY,
  DEFAULT_SHADOW_CAST_CULL_MODE,
  SHADOW_CAST_BIND_GROUP_PREFIX,
  getPointLightCubeLayer,
  getShadowCastTopology,
  getShadowCastStripIndexFormat,
  getShadowCastCullMode,
  getShadowCastPipelineCacheKey,
  _getOrCreateCastPipeline,
  ensureTerrainShadowCastUniforms,
  computeShadowCastRteMatrix,
  resolveShadowCastCameraPosition,
  computeWebGPUPointShadowCastRteMatrix,
  packShadowCastMatrix,
  packShadowCastBias,
  packShadowCastUniforms,
  getShadowPassDescriptor,
  getPointLightFacePassDescriptor,
  getShadowMapResources,
});

export default WebGPUShadowCastPipelines;
