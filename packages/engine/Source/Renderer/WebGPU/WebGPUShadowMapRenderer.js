/**
 * Handles WebGPU shadow map generation and shadow receiving.
 * Creates a depth-only render target for the shadow map, renders scene
 * from light's perspective, then provides shadow sampling for color passes.
 *
 * Variant registry definitions live in `WebGPUShadowCastVariants.js` and
 * pipeline / uniform-packing helpers live in `WebGPUShadowCastPipelines.js`
 * so each WebGPU module stays under 1,000 lines.
 *
 * @private
 * @module WebGPUShadowMapRenderer
 */
import { defined } from "@cesium/core";
import Pass from "../Pass.js";
import WebGPUBuffer from "./WebGPUBuffer.js";
import { prepareTerrainShadowCastCommandUniforms } from "./WebGPUGlobeSurfaceTileBuffers.js";
import { getOrCreateShadowCastBindGroup } from "./WebGPUShadowCastBindGroupCache.js";
import { shouldClearShadowCastTarget } from "./WebGPUShadowCastTargetState.js";
import {
  SHADOW_CAST_VARIANTS,
  _inferShadowLayoutKey,
  _resetShadowLayoutWarningsForSpec,
  _resetShadowCastVariantRegistryForSpec,
  registerShadowCastVariant,
  getRegisteredShadowCastVariantKeys,
  getShadowCastVariant,
} from "./WebGPUShadowCastVariants.js";
import {
  SHADOW_MAP_SIZE,
  SHADOW_UNIFORM_SIZE,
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
} from "./WebGPUShadowCastPipelines.js";

function isTerrainShadowCaster(command) {
  return command?.pass === Pass.GLOBE;
}

/**
 * Creates shadow map depth texture and render target.
 * @private
 */
function createShadowMapTexture(device, size) {
  const texture = device.createTexture({
    label: "Shadow map depth",
    size: [size, size, 1],
    format: "depth32float",
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
  });

  const sampler = device.createSampler({
    label: "Shadow map comparison sampler",
    compare: "less",
    magFilter: "linear",
    minFilter: "linear",
  });

  return { texture, sampler };
}

/**
 * Creates a cube-depth shadow map for point lights.
 * @private
 */
function createPointLightCubeShadowMap(device, size) {
  const texture = device.createTexture({
    label: "Shadow map cube depth (point light)",
    size: [size, size, 6],
    format: "depth32float",
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
  });

  const faceViews = new Array(6);
  for (let i = 0; i < 6; i++) {
    faceViews[i] = texture.createView({
      label: `Shadow cube face ${i} view`,
      dimension: "2d",
      baseArrayLayer: i,
      arrayLayerCount: 1,
      aspect: "depth-only",
    });
  }

  const cubeView = texture.createView({
    label: "Shadow cube view (point light)",
    dimension: "cube",
    aspect: "depth-only",
  });

  const sampler = device.createSampler({
    label: "Shadow cube comparison sampler",
    compare: "less",
    magFilter: "linear",
    minFilter: "linear",
  });

  return { texture, faceViews, cubeView, sampler };
}

/**
 * Initializes or updates WebGPU shadow map resources.
 * @param {ShadowMap} shadowMap
 * @param {FrameState} frameState
 */
function initWebGPUShadowMap(shadowMap, frameState) {
  if (!shadowMap.enabled) {
    return;
  }

  const context = frameState?.context;
  if (!context) {
    return;
  }
  const device = context.device ?? context._device;
  if (!device) {
    return;
  }

  if (!defined(shadowMap._webgpuCache)) {
    shadowMap._webgpuCache = {};
  }
  const cache = shadowMap._webgpuCache;

  if (!defined(cache.depthTexture)) {
    const size = shadowMap._textureSize?.x || SHADOW_MAP_SIZE;
    if (shadowMap._isPointLight) {
      const result = createPointLightCubeShadowMap(device, size);
      cache.depthTexture = result.texture;
      cache.cubeFaceViews = result.faceViews;
      cache.cubeDepthView = result.cubeView;
      cache.depthTextureView = result.faceViews[0];
      cache.comparisonSampler = result.sampler;
      cache.size = size;
      cache.isCube = true;
    } else {
      const result = createShadowMapTexture(device, size);
      cache.depthTexture = result.texture;
      cache.depthTextureView = result.texture.createView();
      cache.comparisonSampler = result.sampler;
      cache.size = size;
      cache.isCube = false;
    }
  }

  if (!defined(cache.uniformBuffer)) {
    cache.uniformBuffer = WebGPUBuffer.createUniformBuffer(
      device,
      SHADOW_UNIFORM_SIZE,
      "Shadow uniforms",
    );
    cache.uniformData = new Float32Array(SHADOW_UNIFORM_SIZE / 4);
  }
  if (cache.isCube && !defined(cache.pointFaceUniformBuffers)) {
    cache.pointFaceUniformBuffers = new Array(6);
    cache.pointFaceUniformData = new Array(6);
    cache.pointFaceCastBindGroups = new Array(6);
    for (let i = 0; i < 6; i++) {
      cache.pointFaceUniformBuffers[i] = WebGPUBuffer.createUniformBuffer(
        device,
        SHADOW_UNIFORM_SIZE,
        `Point shadow face ${i} uniforms`,
      );
      cache.pointFaceUniformData[i] = new Float32Array(SHADOW_UNIFORM_SIZE / 4);
      cache.pointFaceCastBindGroups[i] = new Map();
    }
  }

  if (!defined(cache.terrainGlobalsUB)) {
    cache.terrainGlobalsUB = WebGPUBuffer.createUniformBuffer(
      device,
      16,
      "Shadow terrain globals",
    );
    cache.terrainGlobalsData = new Float32Array(4);
  }
  void warmShadowCastPipelineAsync(device, cache, "rte24");
  void warmShadowCastPipelineAsync(device, cache, "modelP12");
  void warmShadowCastPipelineAsync(device, cache, "quantized12");
}

/**
 * Renders every shadow-casting command from the light's perspective into a
 * depth-only shadow texture.
 *
 * @param {GPUCommandEncoder} encoder - The active command encoder.
 * @param {ShadowMap} shadowMap - The shadow map with cached WebGPU resources.
 * @param {FrameState} frameState - The current frame state.
 * @param {Array} castCommands - WebGPU draw commands that cast shadows.
 * @returns {boolean} Whether a draw or clear-only pass was encoded.
 */
function renderShadowCastPass(encoder, shadowMap, frameState, castCommands) {
  const cache = shadowMap._webgpuCache;
  if (!defined(cache) || !defined(cache.depthTextureView)) {
    return false;
  }
  const hasCasters = defined(castCommands) && castCommands.length > 0;
  if (!hasCasters) {
    if (
      !shouldClearShadowCastTarget(
        cache.shadowContentState,
        cache.shadowContentFrame,
        frameState?.frameNumber,
      )
    ) {
      return false;
    }
    if (shadowMap._isPointLight) {
      for (let face = 0; face < 6; face++) {
        const descriptor = getPointLightFacePassDescriptor(shadowMap, face);
        if (defined(descriptor)) {
          encoder.beginRenderPass(descriptor).end();
        }
      }
    } else {
      const descriptor = getShadowPassDescriptor(shadowMap);
      if (defined(descriptor)) {
        encoder.beginRenderPass(descriptor).end();
      }
    }
    cache.shadowContentState = "empty";
    return true;
  }

  const context = frameState?.context;
  const device = context?.device ?? context?._device;
  if (!device) {
    return false;
  }
  const shadowCastCameraPositionWC =
    resolveShadowCastCameraPosition(frameState);
  packShadowCastUniforms(
    cache.uniformData,
    shadowMap,
    frameState,
    shadowCastCameraPositionWC,
  );
  if (defined(cache.terrainGlobalsUB)) {
    const sceneMode = frameState.mode ?? 3;
    const exaggeration =
      sceneMode >= 3 ? (frameState.verticalExaggeration ?? 1.0) : 1.0;
    const relativeHeight = frameState.verticalExaggerationRelativeHeight ?? 0.0;
    cache.terrainGlobalsData[0] = exaggeration;
    cache.terrainGlobalsData[1] = relativeHeight;
    cache.terrainGlobalsData[2] = sceneMode;
    cache.terrainGlobalsData[3] = 0;
    device.queue.writeBuffer(
      cache.terrainGlobalsUB.buffer,
      0,
      cache.terrainGlobalsData.buffer,
      0,
      16,
    );
  }

  let hasTerrainCaster = false;
  for (let si = 0; si < castCommands.length; si++) {
    const c = castCommands[si];
    hasTerrainCaster ||= isTerrainShadowCaster(c);
    if (
      c &&
      (c._shadowCastLayout === "quantized12" ||
        c._shadowCastLayout === "terrainUncompressed") &&
      c._shadowCastTerrainGlobalsUB !== cache.terrainGlobalsUB
    ) {
      c._shadowCastTerrainGlobalsUB = cache.terrainGlobalsUB;
    }
  }

  if (shadowMap._isPointLight) {
    _renderPointLightCubeCastPasses(
      encoder,
      device,
      cache,
      shadowMap,
      shadowCastCameraPositionWC,
      castCommands,
    );
    cache.shadowContentState = "casters";
    cache.shadowContentFrame = frameState?.frameNumber;
    return true;
  }

  device.queue.writeBuffer(
    cache.uniformBuffer.buffer,
    0,
    cache.uniformData.buffer,
    0,
    SHADOW_UNIFORM_SIZE,
  );
  if (hasTerrainCaster) {
    ensureTerrainShadowCastUniforms(device, cache);
    cache.terrainCastUniformData.set(cache.uniformData);
    packShadowCastBias(cache.terrainCastUniformData, shadowMap, true);
    device.queue.writeBuffer(
      cache.terrainCastUniformBuffer.buffer,
      0,
      cache.terrainCastUniformData.buffer,
      0,
      SHADOW_UNIFORM_SIZE,
    );
  }

  const passDesc = getShadowPassDescriptor(shadowMap);
  if (!passDesc) {
    return false;
  }
  prepareTerrainShadowCastCommandUniforms(device, castCommands);
  const pass = encoder.beginRenderPass(passDesc);
  _drawCastCommandsToPass(
    pass,
    device,
    cache,
    castCommands,
    cache.uniformBuffer.buffer,
    cache.castBindGroups,
    false,
    cache.terrainCastUniformBuffer?.buffer,
    cache.terrainCastBindGroups,
  );
  pass.end();
  cache.shadowContentState = "casters";
  cache.shadowContentFrame = frameState?.frameNumber;
  return true;
}

function _renderPointLightCubeCastPasses(
  encoder,
  device,
  cache,
  shadowMap,
  sceneCameraPositionWC,
  castCommands,
) {
  const passes = shadowMap._passes;
  if (!defined(passes) || passes.length < 6) {
    return;
  }
  for (let face = 0; face < 6; face++) {
    const passDesc = getPointLightFacePassDescriptor(shadowMap, face);
    if (!passDesc) {
      continue;
    }
    const faceCommands = Array.isArray(passes[face]?.commandList)
      ? passes[face].commandList
      : castCommands;
    const faceData = cache.pointFaceUniformData?.[face];
    const faceBuffer = cache.pointFaceUniformBuffers?.[face];
    const faceBindGroups = cache.pointFaceCastBindGroups?.[face];
    if (
      !defined(faceData) ||
      !defined(faceBuffer) ||
      !defined(faceBindGroups)
    ) {
      continue;
    }
    prepareTerrainShadowCastCommandUniforms(device, faceCommands);
    faceData.set(cache.uniformData);
    packShadowCastMatrix(
      faceData,
      passes[face].camera,
      sceneCameraPositionWC,
      true,
    );
    device.queue.writeBuffer(
      faceBuffer.buffer,
      0,
      faceData.buffer,
      0,
      SHADOW_UNIFORM_SIZE,
    );

    const pass = encoder.beginRenderPass(passDesc);
    _drawCastCommandsToPass(
      pass,
      device,
      cache,
      faceCommands,
      faceBuffer.buffer,
      faceBindGroups,
      true,
    );
    pass.end();
  }
}

function _drawCastCommandsToPass(
  pass,
  device,
  cache,
  castCommands,
  sharedUniformBuffer,
  sharedCastBindGroups,
  invertWinding = false,
  terrainUniformBuffer,
  terrainCastBindGroups,
) {
  let currentPipelineKey = null;
  let currentUniformBuffer = null;

  for (let i = 0; i < castCommands.length; i++) {
    const cmd = castCommands[i];
    if (!defined(cmd)) {
      continue;
    }

    let vb;
    let vbStride;
    if (defined(cmd.vertexBuffers) && cmd.vertexBuffers.length > 0) {
      const first = cmd.vertexBuffers[0];
      vb = defined(first.buffer) ? first.buffer : first;
      vbStride = first.arrayStride ?? cmd.vertexStride;
    } else if (defined(cmd._vertexBuffer)) {
      vb = defined(cmd._vertexBuffer.buffer)
        ? cmd._vertexBuffer.buffer
        : cmd._vertexBuffer;
      vbStride = cmd._vertexStride ?? cmd.vertexStride;
    } else if (defined(cmd.vertexBuffer)) {
      vb = defined(cmd.vertexBuffer.buffer)
        ? cmd.vertexBuffer.buffer
        : cmd.vertexBuffer;
      vbStride = cmd.vertexStride;
    } else {
      continue;
    }

    const layoutKey = _inferShadowLayoutKey(cmd, vbStride);
    if (layoutKey === null) {
      continue;
    }

    const topology = getShadowCastTopology(cmd);
    const cullMode = getShadowCastCullMode(cmd, invertWinding);
    const entry = _getOrCreateCastPipeline(
      device,
      cache,
      layoutKey,
      vbStride,
      topology,
      cullMode,
      getShadowCastStripIndexFormat(cmd),
    );
    if (!defined(entry)) {
      continue;
    }
    const variant = SHADOW_CAST_VARIANTS[layoutKey];
    const hasExtraBindings =
      defined(variant.extraBindings) && variant.extraBindings.length > 0;
    const useTerrainUniforms =
      defined(terrainUniformBuffer) && isTerrainShadowCaster(cmd);
    const commandUniformBuffer = useTerrainUniforms
      ? terrainUniformBuffer
      : (sharedUniformBuffer ?? cache.uniformBuffer.buffer);
    const commandSharedBindGroups = useTerrainUniforms
      ? terrainCastBindGroups
      : (sharedCastBindGroups ?? cache.castBindGroups);

    if (!hasExtraBindings) {
      if (
        entry.cacheKey !== currentPipelineKey ||
        commandUniformBuffer !== currentUniformBuffer
      ) {
        const bindGroupCache = commandSharedBindGroups;
        let bg = bindGroupCache.get(entry.cacheKey);
        if (!defined(bg)) {
          bg = device.createBindGroup({
            label: `Shadow cast bind group (${entry.cacheKey})`,
            layout: entry.bgl,
            entries: [
              {
                binding: 0,
                resource: {
                  buffer: commandUniformBuffer,
                },
              },
            ],
          });
          bindGroupCache.set(entry.cacheKey, bg);
        }
        pass.setPipeline(entry.pipeline);
        pass.setBindGroup(0, bg);
        currentPipelineKey = entry.cacheKey;
        currentUniformBuffer = commandUniformBuffer;
      }
    } else {
      if (entry.cacheKey !== currentPipelineKey) {
        pass.setPipeline(entry.pipeline);
        currentPipelineKey = entry.cacheKey;
      }
      const fields = variant.perCommandBindingFields || [];
      const cacheHost = cmd._shadowCastBindGroupCacheHost || cmd;
      const bg = getOrCreateShadowCastBindGroup(
        device,
        cacheHost,
        `Shadow cast bind group (${layoutKey})`,
        entry.bgl,
        commandUniformBuffer,
        variant.extraBindings,
        fields,
        cmd,
      );
      if (!defined(bg)) {
        continue;
      }
      pass.setBindGroup(0, bg);
    }

    const sourceSlots = variant.vertexBufferSourceSlots;
    if (sourceSlots && sourceSlots.length > 1) {
      let allResolved = true;
      for (let slotIndex = 0; slotIndex < sourceSlots.length; slotIndex++) {
        const src = sourceSlots[slotIndex];
        const srcEntry = cmd.vertexBuffers && cmd.vertexBuffers[src];
        if (!defined(srcEntry)) {
          allResolved = false;
          break;
        }
        const rawVb = defined(srcEntry.buffer) ? srcEntry.buffer : srcEntry;
        pass.setVertexBuffer(slotIndex, rawVb);
      }
      if (!allResolved) {
        continue;
      }
    } else {
      pass.setVertexBuffer(0, vb);
      if (layoutKey === "modelInstanced") {
        const instVb =
          cmd._shadowCastInstanceVB ||
          (cmd.vertexBuffers && cmd.vertexBuffers[1]);
        if (!defined(instVb)) {
          continue;
        }
        const rawInstVb = defined(instVb.buffer) ? instVb.buffer : instVb;
        pass.setVertexBuffer(1, rawInstVb);
      }
    }

    const ib = cmd.indexBuffer || cmd._indexBuffer;
    if (defined(ib)) {
      const rawIb = defined(ib.buffer) ? ib.buffer : ib;
      const fmt = cmd.indexFormat || cmd._indexFormat || "uint16";
      const count = cmd.indexCount || cmd._indexCount || 0;
      pass.setIndexBuffer(rawIb, fmt);
      pass.drawIndexed(count, cmd.instanceCount || 1);
    } else {
      const count = cmd.vertexCount || cmd._vertexCount || 0;
      pass.draw(count, cmd.instanceCount || 1);
    }
  }
}

function destroyWebGPUShadowMapResources(shadowMap) {
  const cache = shadowMap._webgpuCache;
  if (!defined(cache)) {
    return;
  }
  if (defined(cache.depthTexture)) {
    cache.depthTexture.destroy();
  }
  if (defined(cache.uniformBuffer)) {
    cache.uniformBuffer.destroy();
  }
  if (defined(cache.terrainCastUniformBuffer)) {
    cache.terrainCastUniformBuffer.destroy();
    cache.terrainCastBindGroups?.clear();
  }
  if (defined(cache.pointFaceUniformBuffers)) {
    for (let i = 0; i < cache.pointFaceUniformBuffers.length; i++) {
      cache.pointFaceUniformBuffers[i]?.destroy();
      cache.pointFaceCastBindGroups?.[i]?.clear();
    }
  }
  if (defined(cache.terrainGlobalsUB)) {
    cache.terrainGlobalsUB.destroy();
  }
  if (defined(cache.castPipelines)) {
    cache.castPipelines.clear();
  }
  if (defined(cache._pendingCastPipelines)) {
    cache._pendingCastPipelines.clear();
  }
  if (defined(cache.castBindGroups)) {
    cache.castBindGroups.clear();
  }
  shadowMap._webgpuCache = undefined;
}

export {
  initWebGPUShadowMap,
  packShadowCastUniforms,
  packShadowCastBias,
  getShadowPassDescriptor,
  getShadowMapResources,
  renderShadowCastPass,
  destroyWebGPUShadowMapResources,
  registerShadowCastVariant,
  getRegisteredShadowCastVariantKeys,
  getShadowCastVariant,
  computeShadowCastRteMatrix,
  computeWebGPUPointShadowCastRteMatrix,
  resolveShadowCastCameraPosition,
  getShadowCastTopology,
  getShadowCastStripIndexFormat,
  getShadowCastCullMode,
  getShadowCastPipelineCacheKey,
  getPointLightCubeLayer,
  isTerrainShadowCaster,
  _inferShadowLayoutKey,
  _resetShadowLayoutWarningsForSpec,
  _resetShadowCastVariantRegistryForSpec,
  _getOrCreateCastPipeline,
  warmShadowCastPipelineAsync,
};

export default {
  initWebGPUShadowMap,
  packShadowCastUniforms,
  getShadowPassDescriptor,
  getShadowMapResources,
  renderShadowCastPass,
  destroyWebGPUShadowMapResources,
  registerShadowCastVariant,
  getRegisteredShadowCastVariantKeys,
  getPointLightCubeLayer,
};
