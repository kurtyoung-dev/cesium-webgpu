/// <reference types="@webgpu/types" />
import {
  MODEL_TOPOLOGY_TRIANGLE_LIST,
  modelPrimitiveState,
  type ModelTopologyRealization,
} from "./WebGPUModelTopology.js";
import { makeSceneFBTargets } from "./WebGPUSceneFBTargetHelpers.js";

// Alpha mode constants matching glTF spec
export const ALPHA_OPAQUE = 0;
export const ALPHA_MASK = 1;
export const ALPHA_BLEND = 2;

/**
 * Creates the vertex buffer layout descriptor.
 *
 * Two flags drive the slot count:
 *
 *   - `hasTexCoord1` — when false, slot 7 is omitted.
 *   - `hasFeatureId0` — when false, slot 8 is omitted.
 *
 * Most glTF models lack both TEXCOORD_1 and feature IDs, so the common-case
 * layout falls from 9 buffer slots to 7 and clears a `maxVertexBuffers = 8`
 * adapter cap with headroom. Both flags also drive a matching `//>>ifdef` block
 * in `ModelPBRComplete.wgsl`, so the `@location(7)` and `@location(8)`
 * declarations are stripped when their slot is not bound. The caller must pass
 * the same flags to the shader preprocessor when fetching the shader module;
 * the pipeline cache key includes both bits, so distinct variants get distinct
 * pipelines.
 *
 * A missing attribute that is neither TEXCOORD_1 nor featureId0 still uses a
 * one-element instance-step buffer of defaults: the shader's `@location(N)`
 * declarations stay unconditional for those, and the renderer always binds
 * something at every declared location.
 *
 * @param {boolean} [hasTexCoord1=true] — when false, slot 7 is omitted.
 * @param {boolean} [hasFeatureId0=true] — when false, slot 8 is omitted.
 * @param {number|boolean} [metadataSlotMode=0] — 0 or false for no metadata
 *   slot; 1 or true for a single `float32x4` at shader location 9; 2 for the
 *   widened MAT3 and MAT4 transport, one buffer slot with `arrayStride = 64`
 *   carrying four `float32x4` attributes at shader locations 9-12. The buffer
 *   count is the same as mode 1, so the `maxVertexBuffers` budget is
 *   unaffected.
 */
export function createVertexBufferLayout(
  hasTexCoord1: boolean = true,
  hasFeatureId0: boolean = true,
  metadataSlotMode: number | boolean = 0,
): GPUVertexBufferLayout[] {
  const layout: GPUVertexBufferLayout[] = [
    // Slot 0: positionMC (vec3<f32>) — ALWAYS present, vertex step
    {
      arrayStride: 12,
      stepMode: "vertex",
      attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }],
    },
    // Slot 1: normalMC (vec3<f32>) — may use default
    {
      arrayStride: 12,
      stepMode: "vertex",
      attributes: [{ shaderLocation: 1, offset: 0, format: "float32x3" }],
    },
    // Slot 2: tangentMC (vec4<f32>) — may use default
    {
      arrayStride: 16,
      stepMode: "vertex",
      attributes: [{ shaderLocation: 2, offset: 0, format: "float32x4" }],
    },
    // Slot 3: texCoord0 (vec2<f32>) — may use default
    {
      arrayStride: 8,
      stepMode: "vertex",
      attributes: [{ shaderLocation: 3, offset: 0, format: "float32x2" }],
    },
    // Slot 4: color0 (vec4<f32>) — may use default
    {
      arrayStride: 16,
      stepMode: "vertex",
      attributes: [{ shaderLocation: 4, offset: 0, format: "float32x4" }],
    },
    // Slot 5: joints0 (vec4<u32>) — may use default (zero joints)
    {
      arrayStride: 16,
      stepMode: "vertex",
      attributes: [{ shaderLocation: 5, offset: 0, format: "uint32x4" }],
    },
    // Slot 6: weights0 (vec4<f32>) — may use default (zero weights)
    {
      arrayStride: 16,
      stepMode: "vertex",
      attributes: [{ shaderLocation: 6, offset: 0, format: "float32x4" }],
    },
  ];
  if (hasTexCoord1) {
    // Slot 7: texCoord1, a vec2<f32> read by textures whose glTF
    // `textureInfo.texCoord` is 1 — usually occlusion and clearcoat-normal.
    // Variant-conditional: a primitive without TEXCOORD_1 omits the slot
    // entirely, which keeps the layout inside an 8-slot adapter cap.
    layout.push({
      arrayStride: 8,
      stepMode: "vertex",
      attributes: [{ shaderLocation: 7, offset: 0, format: "float32x2" }],
    });
  }
  if (hasFeatureId0) {
    // Slot 8: featureId0, the per-vertex glTF `_FEATURE_ID_0` — or b3dm's
    // `_BATCHID` — cast to f32. The fragment shader reads it as a
    // flat-interpolated varying and indexes the batch texture and the
    // per-feature pick texture when `FLAG_HAS_FEATURE_ID_ATTRIBUTE` is set in
    // materialFlags.
    //
    // Variant-conditional: a primitive with no feature-ID accessor, the common
    // case for standard glTF models, omits the slot and drops the layout to 7,
    // clearing a `maxVertexBuffers = 8` cap with headroom. The shader's
    // `//>>ifdef MODEL_HAS_FEATURE_ID_0` block strips the matching
    // `@location(8)` declaration when the flag is unset, and the vertex shader
    // assigns `output.featureId0 = 0.0` directly.
    layout.push({
      arrayStride: 4,
      stepMode: "vertex",
      attributes: [{ shaderLocation: 8, offset: 0, format: "float32" }],
    });
  }
  if (metadataSlotMode) {
    // Slot 9: metadataValue, a per-vertex `float32x4` from an
    // EXT_structural_metadata property attribute. The vec4 width lets VEC2,
    // VEC3, VEC4 and MAT2 properties transport every component, with scalars
    // zero-padding the tail; `WebGPUModelMetadata.resolvePropertyAttributeVec4`
    // does the packing.
    //
    // Variant-conditional on MODEL_HAS_METADATA, so a model without metadata
    // never allocates it and the shader's `//>>ifdef MODEL_HAS_METADATA` block
    // strips the matching `@location(9)` declaration. A metadata primitive with
    // neither texCoord1 nor featureId0 uses slots 0-6 plus this one, 8 buffers,
    // which fits a `maxVertexBuffers = 8` cap. A primitive carrying texCoord1,
    // featureId0 and metadata at once would need 10 slots and is not supported
    // by this layout.
    //
    // In mode 2 the same buffer slot widens to `arrayStride` 64 with four
    // `float32x4` attributes at shader locations 9-12, offsets 0, 16, 32 and
    // 48, so a MAT3 or MAT4 property attribute transports all 9 or 16
    // column-major elements; MAT3 zero-pads elements 9 to 15 in the CPU pack.
    // Mode 1 keeps the single-attribute layout.
    if (metadataSlotMode === 2) {
      layout.push({
        arrayStride: 64,
        stepMode: "vertex",
        attributes: [
          { shaderLocation: 9, offset: 0, format: "float32x4" },
          { shaderLocation: 10, offset: 16, format: "float32x4" },
          { shaderLocation: 11, offset: 32, format: "float32x4" },
          { shaderLocation: 12, offset: 48, format: "float32x4" },
        ],
      });
    } else {
      layout.push({
        arrayStride: 16,
        stepMode: "vertex",
        attributes: [{ shaderLocation: 9, offset: 0, format: "float32x4" }],
      });
    }
  }
  return layout;
}

/**
 * Creates a render pipeline for the given configuration.
 * @param {GPUDevice} device
 * @param {GPUShaderModule} shaderModule
 * @param {GPUPipelineLayout} pipelineLayout
 * @param {string} presentationFormat
 * @param {string} depthFormat
 * @param {number} alphaMode
 * @param {boolean} doubleSided
 * @returns {GPURenderPipeline}
 */
// The raw colour-pipeline descriptor, extracted so the synchronous path —
// `createPipeline`, used by `getDepthWritePipeline` and the no-central-cache
// fallback — and the asynchronous path through the central cache build a
// byte-identical descriptor. The two must produce the same pipeline; the async
// path may only arrive a frame later.
export function buildColorPipelineDescriptor(
  shaderModule: GPUShaderModule,
  pipelineLayout: GPUPipelineLayout,
  presentationFormat: GPUTextureFormat,
  depthFormat: GPUTextureFormat,
  alphaMode: number,
  doubleSided: boolean,
  forceDepthWrite: boolean,
  hasTexCoord1: boolean,
  hasFeatureId0: boolean,
  // MSAA sample count. When multisampling is active this carries the context's
  // current sample count, baked into the pipeline.
  sampleCount: number = 1,
  // Metadata vertex slot 9. False leaves the caller's layout unchanged.
  hasMetadata: number | boolean = false,
  // GPUPrimitiveTopology keyed off the glTF primitive.mode. Defaults to
  // triangle-list for callers that do not realize an explicit topology.
  topology: ModelTopologyRealization = MODEL_TOPOLOGY_TRIANGLE_LIST,
): GPURenderPipelineDescriptor {
  const cullMode = doubleSided ? "none" : "back";

  // Blend state depends on alpha mode
  let blend: GPUBlendState | undefined;
  if (alphaMode === ALPHA_BLEND) {
    blend = {
      color: {
        srcFactor: "src-alpha",
        dstFactor: "one-minus-src-alpha",
        operation: "add",
      },
      alpha: {
        srcFactor: "one",
        dstFactor: "one-minus-src-alpha",
        operation: "add",
      },
    };
  }

  // Depth write is disabled for transparent objects, to avoid depth conflicts.
  // A translucent 3D-tile command tagged for classification is the exception:
  // it needs a depth-write variant so the stencil-based GroundPrimitive
  // classifier can clip volumes against the tile surface. The caller passes
  // `forceDepthWrite = true` to fetch that variant.
  const depthWriteEnabled = forceDepthWrite || alphaMode !== ALPHA_BLEND;

  const variantTag = forceDepthWrite ? ",dwForceOn" : "";
  const label = `Model PBR [alpha=${alphaMode},ds=${doubleSided}${variantTag}]`;

  return {
    label,
    layout: pipelineLayout,
    vertex: {
      module: shaderModule,
      entryPoint: "vertexMain",
      buffers: createVertexBufferLayout(
        hasTexCoord1,
        hasFeatureId0,
        hasMetadata,
      ),
    },
    fragment: {
      module: shaderModule,
      entryPoint: "fragmentMain",
      // Emit G-buffer slot 1, the eye-space normal and roughness. The shader's
      // fragmentMain returns FragOutput from every path: the main lit path
      // emits the post-normal-map N and the real material roughness, while the
      // clipping-edge and unlit early-outs emit the geometric vertex normal and
      // a 0.5 roughness placeholder.
      //
      // `presentationFormat` is wired to `context.scenePipelineFormat` through
      // `maybeUpdateForSceneFormat()`. Pick, velocity and classification have
      // separate builders and stay single-target, since they do not draw into
      // the scene framebuffer.
      targets: makeSceneFBTargets(presentationFormat, {
        emitsGBuffer: true,
        blend,
      }),
    },
    // cullMode has no effect for non-triangle topologies per the WebGPU
    // spec, so forwarding it unchanged is safe for point-list.
    primitive: modelPrimitiveState(topology, cullMode),
    depthStencil: {
      format: depthFormat,
      depthWriteEnabled,
      depthCompare: "less-equal",
    },
    // Multisample state matches the scene framebuffer's sample count. A count
    // of 1 produces `undefined`, i.e. no multisample block at all.
    multisample: sampleCount > 1 ? { count: sampleCount } : undefined,
  };
}

export function createPipeline(
  device: GPUDevice,
  shaderModule: GPUShaderModule,
  pipelineLayout: GPUPipelineLayout,
  presentationFormat: GPUTextureFormat,
  depthFormat: GPUTextureFormat,
  alphaMode: number,
  doubleSided: boolean,
  forceDepthWrite: boolean,
  hasTexCoord1: boolean,
  hasFeatureId0: boolean,
  sampleCount: number = 1,
  hasMetadata: number | boolean = false,
  topology: ModelTopologyRealization = MODEL_TOPOLOGY_TRIANGLE_LIST,
) {
  return device.createRenderPipeline(
    buildColorPipelineDescriptor(
      shaderModule,
      pipelineLayout,
      presentationFormat,
      depthFormat,
      alphaMode,
      doubleSided,
      forceDepthWrite,
      hasTexCoord1,
      hasFeatureId0,
      sampleCount,
      hasMetadata,
      topology,
    ),
  );
}

/**
 * Silhouette-model pipeline (WebGL `deriveSilhouetteModelCommand` parity).
 * Identical to `createPipeline`
 * (same module, entry points, layout, blend, depth state) plus:
 *
 *   - Stencil write: compare ALWAYS, zPass REPLACE (fail/zFail KEEP) on
 *     front and back — the base draw stamps the model's stencil
 *     reference (`model._silhouetteId % 255`, set per-draw via
 *     `renderState.stencilTest.reference` → `setStencilReference`) into
 *     the scene FB's stencil aspect so the derived colour pass can cut
 *     out the body.
 *   - `invisible = true` (WebGL `model.isInvisible()`) zeroes the color
 *     writeMask on every target so an invisible model still writes
 *     stencil (silhouette-only rendering) without touching color.
 *
 * The scene depth format is always `depth24plus-stencil8` (see
 * `WebGPUContext._depthFormat`), so declaring stencil state here is
 * valid; the renderer additionally guards on the format including
 * "stencil" before requesting this variant.
 *
 * @private
 */
export function createSilhouetteModelPipeline(
  device: GPUDevice,
  shaderModule: GPUShaderModule,
  pipelineLayout: GPUPipelineLayout,
  presentationFormat: GPUTextureFormat,
  depthFormat: GPUTextureFormat,
  alphaMode: number,
  doubleSided: boolean,
  hasTexCoord1: boolean,
  hasFeatureId0: boolean,
  sampleCount: number,
  hasMetadata: number | boolean,
  invisible: boolean,
  // Realized topology axis of the primitive being pipelined.
  topology: ModelTopologyRealization = MODEL_TOPOLOGY_TRIANGLE_LIST,
) {
  const cullMode = doubleSided ? "none" : "back";
  let blend: GPUBlendState | undefined;
  if (alphaMode === ALPHA_BLEND) {
    blend = {
      color: {
        srcFactor: "src-alpha",
        dstFactor: "one-minus-src-alpha",
        operation: "add",
      },
      alpha: {
        srcFactor: "one",
        dstFactor: "one-minus-src-alpha",
        operation: "add",
      },
    };
  }
  const depthWriteEnabled = alphaMode !== ALPHA_BLEND;
  const stencilWrite: GPUStencilFaceState = {
    compare: "always",
    failOp: "keep",
    depthFailOp: "keep",
    passOp: "replace",
  };
  const targets = makeSceneFBTargets(presentationFormat, {
    emitsGBuffer: true,
    blend,
    // WebGL `deriveSilhouetteModelCommand` sets colorMask false for
    // invisible models — stencil still writes, color doesn't.
    writeMask: invisible ? 0 : 0xf,
  });
  return device.createRenderPipeline({
    label: `Model PBR silhouette-model [alpha=${alphaMode},ds=${doubleSided},inv=${invisible === true}]`,
    layout: pipelineLayout,
    vertex: {
      module: shaderModule,
      entryPoint: "vertexMain",
      buffers: createVertexBufferLayout(
        hasTexCoord1,
        hasFeatureId0,
        hasMetadata,
      ),
    },
    fragment: {
      module: shaderModule,
      entryPoint: "fragmentMain",
      targets,
    },
    primitive: modelPrimitiveState(topology, cullMode),
    depthStencil: {
      format: depthFormat,
      depthWriteEnabled,
      depthCompare: "less-equal",
      stencilFront: stencilWrite,
      stencilBack: stencilWrite,
    },
    multisample: sampleCount > 1 ? { count: sampleCount } : undefined,
  });
}

/**
 * Silhouette-colour pipeline (WebGL `deriveSilhouetteColorCommand` parity).
 * Same module / entry points /
 * layout as the colour pipeline (the VS/FS fork on the material UB's
 * silhouette-pass flag, not on a separate entry point) plus:
 *
 *   - Cull disabled (WebGL sets `renderState.cull.enabled = false` so
 *     back-facing inflated geometry still contributes to the rim).
 *   - Stencil test: compare not-equal against the model's stencil
 *     reference, with every op set to keep, so only pixels the base
 *     draw did not cover — the inflated rim — survive.
 *   - `translucent = true` (command pass is TRANSLUCENT or
 *     `silhouetteColor.alpha < 1`) adds the standard alpha blend and
 *     disables depth write, mirroring WebGL's derived render state.
 *
 * @private
 */
export function createSilhouetteColorPipeline(
  device: GPUDevice,
  shaderModule: GPUShaderModule,
  pipelineLayout: GPUPipelineLayout,
  presentationFormat: GPUTextureFormat,
  depthFormat: GPUTextureFormat,
  alphaMode: number,
  hasTexCoord1: boolean,
  hasFeatureId0: boolean,
  sampleCount: number,
  hasMetadata: number | boolean,
  translucent: boolean,
  // Realized topology axis of the primitive being pipelined.
  topology: ModelTopologyRealization = MODEL_TOPOLOGY_TRIANGLE_LIST,
) {
  const stencilNotEqual: GPUStencilFaceState = {
    compare: "not-equal",
    failOp: "keep",
    depthFailOp: "keep",
    passOp: "keep",
  };
  const targets = makeSceneFBTargets(presentationFormat, {
    emitsGBuffer: true,
    translucent: translucent === true,
  });
  return device.createRenderPipeline({
    label: `Model PBR silhouette-color [alpha=${alphaMode},t=${translucent === true}]`,
    layout: pipelineLayout,
    vertex: {
      module: shaderModule,
      entryPoint: "vertexMain",
      buffers: createVertexBufferLayout(
        hasTexCoord1,
        hasFeatureId0,
        hasMetadata,
      ),
    },
    fragment: {
      module: shaderModule,
      entryPoint: "fragmentMain",
      targets,
    },
    primitive: modelPrimitiveState(topology, "none"),
    depthStencil: {
      format: depthFormat,
      depthWriteEnabled: translucent !== true,
      depthCompare: "less-equal",
      stencilFront: stencilNotEqual,
      stencilBack: stencilNotEqual,
      // The colour pass only READS stencil (all ops KEEP); mask writes
      // off entirely so a driver quirk can't perturb the reference.
      stencilWriteMask: 0,
    },
    multisample: sampleCount > 1 ? { count: sampleCount } : undefined,
  });
}
