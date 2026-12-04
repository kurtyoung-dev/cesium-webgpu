/**
 * Handles WebGPU shadow map generation and shadow receiving.
 * Creates a depth-only render target for the shadow map, renders scene
 * from light's perspective, then provides shadow sampling for color passes.
 *
 * @private
 * @module WebGPUShadowMapRenderer
 */
import defined from "../../Core/defined.js";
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
 *
 * Point lights cast shadows omnidirectionally, so the cast pass draws
 * the scene 6 times (one per cube face) into 6 depth layers. Sampling
 * in the color pass uses the cube view, which picks the correct face
 * by ray direction. The 6 per-face views are kept for the cast pass's
 * `depthStencilAttachment.view`.
 *
 * Matches WebGL's `ShadowMap.js:487-498` numberOfPasses = 6 + the
 * per-face camera / culling volume setup.
 * @private
 */
function createPointLightCubeShadowMap(device, size) {
  const texture = device.createTexture({
    label: "Shadow map cube depth (point light)",
    size: [size, size, 6],
    format: "depth32float",
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
  });

  // Per-face views for cast-time depthStencilAttachment binding.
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

  // Cube view for the color pass's point-shadow receive shader. Directional
  // and spot receivers continue to use the separate 2D binding.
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

  // Entity-driven shadow allocation can run before the first scene render,
  // when `frameState.context` is absent or transient. Leave initialization
  // pending in that case so a later frame can retry with the WebGPU context.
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

  // Create the shadow texture once. Directional and spot lights use one 2D
  // depth target; point lights use six cube layers so casting can render each
  // face and receiving can sample by ray direction.
  if (!defined(cache.depthTexture)) {
    const size = shadowMap._textureSize?.x || SHADOW_MAP_SIZE;
    if (shadowMap._isPointLight) {
      const result = createPointLightCubeShadowMap(device, size);
      cache.depthTexture = result.texture;
      cache.cubeFaceViews = result.faceViews;
      cache.cubeDepthView = result.cubeView;
      // Keep `depthTextureView` populated with the first face for callers
      // that require a 2D view. `WebGPUEffectsBindGroup.js` detects point
      // lights through `_isPointLight` and `cache.cubeDepthView`, binds the
      // cube view at binding 17, and routes model and globe receivers through
      // `samplePointShadow`; binding 1 is not sampled on that path.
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

  // Create cast pipelines lazily in `_getOrCreateCastPipeline` so each shadow
  // map pays only for the vertex-layout variants it encounters.

  // Uniform buffer
  if (!defined(cache.uniformBuffer)) {
    cache.uniformBuffer = WebGPUBuffer.createUniformBuffer(
      device,
      SHADOW_UNIFORM_SIZE,
      "Shadow uniforms",
    );
    cache.uniformData = new Float32Array(SHADOW_UNIFORM_SIZE / 4);
  }
  // Point faces are encoded into one command buffer and submitted together.
  // Rewriting one UBO six times before submit makes every pass observe the
  // final face matrix, so each face owns persistent uniform contents
  // and a no-extra-bindings cache. Directional/spot maps pay none of this.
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

  // Scene-wide terrain shadow globals (exaggeration + sceneMode).
  // Small (16 bytes) and shared across all terrain tiles in this
  // shadow map's cast pass. See SHADOW_CAST_VARIANTS.quantized12 for
  // the struct layout. Updating the exaggeration at runtime (e.g. via
  // `viewer.scene.verticalExaggeration`) just rewrites the 16 bytes
  // on the next frame.
  if (!defined(cache.terrainGlobalsUB)) {
    cache.terrainGlobalsUB = WebGPUBuffer.createUniformBuffer(
      device,
      16,
      "Shadow terrain globals",
    );
    cache.terrainGlobalsData = new Float32Array(4);
  }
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

  // Update shadow uniforms.
  const context = frameState?.context;
  const device = context?.device ?? context?._device;
  if (!device) {
    return false;
  }
  // Capture one authoritative cast origin for the whole pass. UniformState
  // is the active-view authority used by model/primitive RTE resources; the
  // frame camera remains the conservative fallback for older/direct callers.
  const shadowCastCameraPositionWC =
    resolveShadowCastCameraPosition(frameState);
  packShadowCastUniforms(
    cache.uniformData,
    shadowMap,
    frameState,
    shadowCastCameraPositionWC,
  );
  // Update the scene-wide terrain globals. Exaggeration comes from
  // frameState (set by Scene.js from `scene.verticalExaggeration`
  // and `scene.verticalExaggerationRelativeHeight`). In 2D / Columbus
  // View the color pass skips exaggeration, so mirror that here by
  // forcing exaggeration to 1.0 when sceneMode <= 2 — this keeps the
  // shader branch cold and identical to the non-exaggerated path.
  if (defined(cache.terrainGlobalsUB)) {
    const sceneMode = frameState.mode ?? 3;
    const exaggeration =
      sceneMode >= 3 ? (frameState.verticalExaggeration ?? 1.0) : 1.0;
    const relativeHeight = frameState.verticalExaggerationRelativeHeight ?? 0.0;
    cache.terrainGlobalsData[0] = exaggeration;
    cache.terrainGlobalsData[1] = relativeHeight;
    cache.terrainGlobalsData[2] = sceneMode;
    cache.terrainGlobalsData[3] = 0; // pad
    device.queue.writeBuffer(
      cache.terrainGlobalsUB.buffer,
      0,
      cache.terrainGlobalsData.buffer,
      0,
      16,
    );
  }

  // Stamp the scene-wide terrain globals UB onto each quantized12 command.
  // Each per-command bind group builder retrieves the buffer through
  // `cmd._shadowCastTerrainGlobalsUB`. The buffer never reallocates, so its
  // stable handle keeps each command's bind-group cache valid across writes.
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
      // The identity-aware bind-group cache observes the changed buffer
      // handle and realizes the replacement group on demand.
    }
  }

  // Point lights invoke `_renderCastPassForShadowMap` six times with per-face
  // VPs and attachments. Directional and spot lights use one depth-only pass.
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
  // Realize per-tile terrain uniforms only for commands entering this cast
  // pass. Do this before beginning the pass so its first enabled frame has
  // complete bindings.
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

/**
 * Run the six-face cast loop for a point-light shadow map. Reuses the
 * directional and spot cast-pipeline factory and command-drawing body while
 * replacing the light VP and depth attachment for each face.
 *
 * Matches the six-pass loop in `ShadowMap.js:270-313`. Model and globe
 * receive shaders consume the completed cube view with
 * `textureSampleCompare` and a cube sampler.
 *
 * @private
 */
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
    // `ShadowMap` point-light passes already contain a per-face
    // frustum-culled command list. WebGPUContext preserves those lists until
    // this loop completes. Falling back to the unique union keeps
    // direct/internal callers with camera-only pass objects working, while an
    // explicitly empty list remains empty so off-face casters are not redrawn
    // into all six cube layers.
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
    // Per-face command lists are already spatially culled. Realize only
    // terrain that this cube face will actually draw.
    prepareTerrainShadowCastCommandUniforms(device, faceCommands);
    // Copy the common encoded-camera/bias fields, then replace this face's
    // matrix. A distinct GPUBuffer keeps these bytes immutable until submit.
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

/**
 * Shared cast-command drawing loop for the single-pass directional or spot
 * path and the six-face point-light path. Both use the same pipeline,
 * bind-group, and vertex-buffer resolution logic.
 *
 * @private
 */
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
  // Pipeline topology, culling, vertex layout, and stride are all baked in
  // WebGPU. Use the complete key so adjacent commands share state only when
  // every baked field is compatible.
  let currentPipelineKey = null;
  let currentUniformBuffer = null;

  // Draw each shadow-casting command's geometry through the matching cast
  // pipeline. Commands declare their layout via `cmd._shadowCastLayout` or
  // are inferred from vertex stride (see _inferShadowLayoutKey).
  //
  // Commands can be either:
  //   - WebGPU DrawCommands (have vertexBuffers[] with .buffer getter)
  //   - Ad-hoc commands (have _vertexBuffer with raw GPUBuffer)
  //   - WebGL DrawCommands, which have `vertexArray` and cannot render here
  for (let i = 0; i < castCommands.length; i++) {
    const cmd = castCommands[i];
    if (!defined(cmd)) {
      continue;
    }

    // Resolve vertex buffer — try WebGPU command, then ad-hoc, then skip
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
      // No vertex data available (e.g., WebGL DrawCommand) — skip
      continue;
    }

    const layoutKey = _inferShadowLayoutKey(cmd, vbStride);
    if (layoutKey === null) {
      continue;
    }

    // Pass the command's reported stride so layouts with trailing terrain
    // attributes receive a matching pipeline `arrayStride`. Fixed-stride
    // variants omit `vertexStride`, leaving `vbStride` equal to the declared
    // layout and avoiding an override.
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

    // For variants with no per-command bindings (`rte24`, `p12`, and
    // `modelInstanced`), share one bind group for the pass. Extra-binding
    // variants (`modelP12` and `quantized12`) use the per-variant field map
    // to build one bind group for each command.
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
      // Per-resource bind group. Model and generic Primitive commands publish
      // a persistent cache host because draw commands can be rebuilt. Other
      // command families fall back to the command itself.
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

    // Resolve vertex buffer(s).
    //
    // Two shapes of variant binding here:
    //
    //   1. Single-VB variants (rte24, primitiveRte24, p12, modelP12,
    //      quantized12, modelInstancedSB) — slot 0 only, already-resolved
    //      above.
    //
    //   2. Multi-VB variants — variant declares `vertexBufferSourceSlots`
    //      that maps each of its N `buffers` entries to an index in
    //      `cmd.vertexBuffers[]`. Lets a variant pull only the VBs it
    //      needs (pos + joints + weights) from a command whose full
    //      layout has more slots (Cesium model's 7-buffer layout).
    //
    //   3. `modelInstanced` is a third shape that retains the
    //      `_shadowCastInstanceVB || cmd.vertexBuffers[1]` fallback for
    //      third-party callers that explicitly use it.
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
          // Missing instance buffer — skip rather than validation-error.
          continue;
        }
        const rawInstVb = defined(instVb.buffer) ? instVb.buffer : instVb;
        pass.setVertexBuffer(1, rawInstVb);
      }
    }

    // Resolve index buffer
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

  // Caller owns pass.end() — kept out of the helper so the single-pass
  // (directional/spot) and 6-face (point-light) callers can end their
  // own passes with the right scoping.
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
  // Pipelines and bind groups are owned by the device and don't expose
  // explicit destroy(); dropping references is sufficient for GC.
  if (defined(cache.castPipelines)) {
    cache.castPipelines.clear();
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
  // Exported for `WebGPUCSMRenderer` — the CSM cast loop needs the same
  // per-vertex-layout pipeline factory as the single-shadow-map path so
  // every registered variant (rte24, p12, quantized12, modelP12,
  // modelInstancedSB, modelSkinned) works under CSM without duplicating
  // the pipeline cache. Internal API — public consumers should not
  // depend on this shape remaining stable.
  _getOrCreateCastPipeline,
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
