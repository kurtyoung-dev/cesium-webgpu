/**
 * Shadow-cast pipeline compilation, async warmup, uniform packing, pass
 * descriptors, and topology/cull key derivation extracted from
 * `WebGPUShadowMapRenderer.js` to keep every module under 1,000 lines.
 *
 * @private
 * @module WebGPUShadowCastPipelines
 */
import { defined, EncodedCartesian3, Matrix4 } from "@cesium/core";
import WebGPUBuffer from "./WebGPUBuffer.js";
import {
  makeBindGroupLayout,
  uniformBuffer,
  Stage,
} from "./WebGPUBindGroupLayoutHelpers.js";
import { toWebGPUShadowReceiveMatrix } from "./WebGPUShadowReceiveTransform.js";
import {
  modelPrimitiveState,
  modelTopologyAxisToken,
  modelTopologyRealizationFrom,
} from "./WebGPUModelTopology.js";
import { SHADOW_CAST_VARIANTS } from "./WebGPUShadowCastVariants.js";

const SHADOW_MAP_SIZE = 2048;
const SHADOW_UNIFORM_SIZE = 128;

// Share ShaderModule + BGL + PipelineLayout per (device, layoutKey) so
// stride/topology/cull variations of the same caster layout do not recompile
// identical WGSL sources or reallocate identical layouts.
const _sharedCastLayoutModules = new WeakMap();

const DEFAULT_SHADOW_CAST_TOPOLOGY = "triangle-list";
const DEFAULT_SHADOW_CAST_CULL_MODE = "back";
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
  if (!invertWinding || cullMode === "none") {
    return cullMode;
  }
  return cullMode === "back" ? "front" : "back";
}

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

function _buildCastPipelineParams(
  device,
  cache,
  layoutKey,
  overrideStride,
  topology,
  cullMode,
  stripIndexFormat,
) {
  if (!defined(cache.castPipelines)) {
    cache.castPipelines = new Map();
    cache.castBindGroups = new Map();
  }
  const variant = SHADOW_CAST_VARIANTS[layoutKey];
  if (!defined(variant)) {
    return null;
  }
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
  return {
    variant,
    strideDiffers,
    effectiveStride,
    castTopology,
    effectiveKey,
  };
}

function _createCastPipelineLayoutAndModule(device, variant, layoutKey) {
  let byLayout = _sharedCastLayoutModules.get(device);
  if (!defined(byLayout)) {
    byLayout = new Map();
    _sharedCastLayoutModules.set(device, byLayout);
  }
  const cached = byLayout.get(layoutKey);
  if (defined(cached) && cached.variant === variant) {
    return cached;
  }
  const mod = device.createShaderModule({
    label: `Shadow cast (${layoutKey})`,
    code: SHADOW_CAST_BIND_GROUP_PREFIX + variant.vsCode,
  });
  const bindGroupLayoutEntries = [uniformBuffer(0, Stage.VERTEX)];
  if (defined(variant.extraBindings)) {
    for (const eb of variant.extraBindings) {
      bindGroupLayoutEntries.push(eb);
    }
  }
  const bgl = makeBindGroupLayout(
    device,
    `Shadow cast BGL (${layoutKey})`,
    bindGroupLayoutEntries,
  );
  const pipelineLayout = device.createPipelineLayout({
    bindGroupLayouts: [bgl],
  });
  const entry = { variant, mod, bgl, pipelineLayout };
  byLayout.set(layoutKey, entry);
  return entry;
}

function _getOrCreateCastPipeline(
  device,
  cache,
  layoutKey,
  overrideStride,
  topology = DEFAULT_SHADOW_CAST_TOPOLOGY,
  cullMode = DEFAULT_SHADOW_CAST_CULL_MODE,
  stripIndexFormat = undefined,
) {
  const prep = _buildCastPipelineParams(
    device,
    cache,
    layoutKey,
    overrideStride,
    topology,
    cullMode,
    stripIndexFormat,
  );
  if (!prep) {
    return null;
  }
  const {
    variant,
    strideDiffers,
    effectiveStride,
    castTopology,
    effectiveKey,
  } = prep;

  let entry = cache.castPipelines.get(effectiveKey);
  if (defined(entry)) {
    return entry;
  }

  // Non-blocking async compile when the WebGPU device supports it; both
  // `WebGPUShadowMapRenderer` and `WebGPUCSMCastPass` skip `null` entries
  // cleanly until the async promise resolves. Keep the synchronous fallback
  // when `createRenderPipelineAsync` is unavailable (Node specs / stub devices).
  if (typeof device.createRenderPipelineAsync === "function") {
    void warmShadowCastPipelineAsync(
      device,
      cache,
      layoutKey,
      overrideStride,
      topology,
      cullMode,
      stripIndexFormat,
    );
    return null;
  }

  const { mod, bgl, pipelineLayout } = _createCastPipelineLayoutAndModule(
    device,
    variant,
    layoutKey,
  );
  let buffers = variant.buffers;
  if (strideDiffers) {
    buffers = variant.buffers.map((buf, idx) =>
      idx === 0 ? { ...buf, arrayStride: effectiveStride } : buf,
    );
  }

  const pipeline = device.createRenderPipeline({
    label: `Shadow cast pipeline (${effectiveKey})`,
    layout: pipelineLayout,
    vertex: { module: mod, entryPoint: "vs", buffers },
    fragment: { module: mod, entryPoint: "fs", targets: [] },
    primitive: modelPrimitiveState(castTopology, cullMode),
    depthStencil: {
      format: "depth32float",
      depthWriteEnabled: true,
      depthCompare: "less-equal",
    },
  });

  entry = { pipeline, bgl, cacheKey: effectiveKey };
  cache.castPipelines.set(effectiveKey, entry);
  return entry;
}

/**
 * Pre-warms a shadow cast pipeline asynchronously via `createRenderPipelineAsync`
 * so the first cast draw sees a cached pipeline handle without sync hitching.
 */
function warmShadowCastPipelineAsync(
  device,
  cache,
  layoutKey,
  overrideStride,
  topology = DEFAULT_SHADOW_CAST_TOPOLOGY,
  cullMode = DEFAULT_SHADOW_CAST_CULL_MODE,
  stripIndexFormat = undefined,
) {
  if (!device || typeof device.createRenderPipelineAsync !== "function") {
    return Promise.resolve(null);
  }
  const prep = _buildCastPipelineParams(
    device,
    cache,
    layoutKey,
    overrideStride,
    topology,
    cullMode,
    stripIndexFormat,
  );
  if (!prep) {
    return Promise.resolve(null);
  }
  if (!defined(cache._pendingCastPipelines)) {
    cache._pendingCastPipelines = new Map();
  }
  const {
    variant,
    strideDiffers,
    effectiveStride,
    castTopology,
    effectiveKey,
  } = prep;
  const existing = cache.castPipelines.get(effectiveKey);
  if (defined(existing)) {
    return Promise.resolve(existing);
  }
  const inflight = cache._pendingCastPipelines.get(effectiveKey);
  if (defined(inflight)) {
    return inflight;
  }
  const { mod, bgl, pipelineLayout } = _createCastPipelineLayoutAndModule(
    device,
    variant,
    layoutKey,
  );
  let buffers = variant.buffers;
  if (strideDiffers) {
    buffers = variant.buffers.map((buf, idx) =>
      idx === 0 ? { ...buf, arrayStride: effectiveStride } : buf,
    );
  }
  const promise = device
    .createRenderPipelineAsync({
      label: `Shadow cast pipeline (${effectiveKey})`,
      layout: pipelineLayout,
      vertex: { module: mod, entryPoint: "vs", buffers },
      fragment: { module: mod, entryPoint: "fs", targets: [] },
      primitive: modelPrimitiveState(castTopology, cullMode),
      depthStencil: {
        format: "depth32float",
        depthWriteEnabled: true,
        depthCompare: "less-equal",
      },
    })
    .then((pipeline) => {
      cache._pendingCastPipelines?.delete(effectiveKey);
      if (cache.castPipelines.has(effectiveKey)) {
        return cache.castPipelines.get(effectiveKey);
      }
      const created = { pipeline, bgl, cacheKey: effectiveKey };
      cache.castPipelines.set(effectiveKey, created);
      return created;
    })
    .catch(() => {
      cache._pendingCastPipelines?.delete(effectiveKey);
      return null;
    });
  cache._pendingCastPipelines.set(effectiveKey, promise);
  return promise;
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

function packShadowCastBias(data, shadowMap, isTerrain = false) {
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

function getShadowMapResources(shadowMap) {
  const cache = shadowMap._webgpuCache;
  if (!defined(cache) || !defined(cache.depthTexture)) {
    return null;
  }
  const isPointLight =
    shadowMap._isPointLight === true && cache.isCube === true;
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
    darkness: shadowMap._darkness ?? shadowMap.darkness ?? 0.3,
    softShadows: shadowMap.softShadows ?? false,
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
  warmShadowCastPipelineAsync,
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
  warmShadowCastPipelineAsync,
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
