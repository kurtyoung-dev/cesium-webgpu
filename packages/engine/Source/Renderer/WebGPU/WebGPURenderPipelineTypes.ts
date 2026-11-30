/**
 * Descriptor, variant and cache-entry types of `WebGPURenderPipelineCache`.
 *
 * @module WebGPURenderPipelineTypes
 */

/**
 * Pipeline descriptor for creating render pipelines
 */
export interface WebGPURenderPipelineDescriptor {
  /**
   * Unique name/identifier for this pipeline
   */
  name: string;

  /**
   * Vertex shader module and entry point
   */
  vertex: {
    module: GPUShaderModule;
    entryPoint: string;
    buffers?: GPUVertexBufferLayout[];
  };

  /**
   * Fragment shader module and entry point (optional for depth-only passes)
   */
  fragment?: {
    module: GPUShaderModule;
    entryPoint: string;
    targets: Array<GPUColorTargetState | null>;
  };

  /**
   * Pipeline layout (bind group layouts)
   */
  layout?: GPUPipelineLayout | "auto";

  /**
   * Primitive topology and culling
   */
  primitive?: GPUPrimitiveState;

  /**
   * Depth and stencil state
   */
  depthStencil?: GPUDepthStencilState;

  /**
   * Multisample state
   */
  multisample?: GPUMultisampleState;

  /**
   * Optional explicit `ShaderDefine` bitmask (lo word) the shader modules were
   * compiled with.
   *
   * Folding it into the cache key is defence in depth, not the primary
   * mechanism: `generateCacheKey` already folds shader-module identity, and
   * `WebGPUShaderModuleCache` hands out a distinct `GPUShaderModule` per
   * `(sourceId, defines, definesHi, keySalt)`, so a define flip moves the key
   * with or without this field.
   *
   * Set it when the producer has the mask to hand and wants the key to say so,
   * as the globe does: it makes the axis legible in `describeCacheKey()`
   * output and in `listPipelineVariants()` rows, and it keeps the key honest
   * for a producer that composes a module from define-dependent source text
   * outside the module cache, where two logically different variants could in
   * principle be handed to one `createShaderModule` call.
   */
  defines?: number;

  /**
   * Companion hi word for {@link WebGPURenderPipelineDescriptor.defines}
   * (`ShaderDefineHi`). Same optional, defence-in-depth status.
   */
  definesHi?: number;
  definesExt?: number;
}

/**
 * Pipeline variant configuration
 */
export interface PipelineVariant {
  /**
   * Depth test enabled. `false` removes depth state unless effective stencil
   * operations require the attachment; that stencil-only form forces
   * `depthCompare = "always"` and disables depth writes.
   */
  depthTest?: boolean;

  /**
   * Depth write enabled
   */
  depthWrite?: boolean;

  /**
   * Depth compare function
   */
  depthCompare?: GPUCompareFunction;

  /**
   * Cull mode
   */
  cullMode?: GPUCullMode;

  /**
   * Front face winding
   */
  frontFace?: GPUFrontFace;

  /**
   * Blend mode used for fragment targets that do not declare their own
   * `blend` block. An explicit per-target descriptor block wins.
   */
  blend?: GPUBlendState;

  /**
   * Topology
   */
  topology?: GPUPrimitiveTopology;

  /**
   * Stencil front face operations
   */
  stencilFront?: GPUStencilFaceState;

  /**
   * Stencil back face operations
   */
  stencilBack?: GPUStencilFaceState;

  /**
   * Stencil read mask (0-255)
   */
  stencilReadMask?: number;

  /**
   * Stencil write mask (0-255)
   */
  stencilWriteMask?: number;

  /**
   * Color write mask applied to every color target in the descriptor's
   * `fragment.targets`. WebGPU places `writeMask` on each
   * `GPUColorTargetState` (not on the overall pipeline), but most
   * callers want the same mask across all targets — the WebGL
   * `gl.colorMask(r,g,b,a)` convention that the Proton-style stub
   * tracks. The cache applies this override at pipeline build time
   * via `Object.assign` onto each target.
   *
   * Valid values are 0 (no writes) through 0xF (RGBA all on). Matches
   * `GPUColorWriteFlags` (RED=0x1, GREEN=0x2, BLUE=0x4, ALPHA=0x8).
   */
  colorWriteMask?: GPUColorWriteFlags;

  /**
   * Polygon-offset / depth-bias state. WebGL sets this via
   * `gl.polygonOffset(factor, units)`; WebGPU bakes it into the
   * pipeline's `depthStencil` descriptor as
   * `depthBias`, `depthBiasSlopeScale`, `depthBiasClamp`. When a
   * variant needs different depthBias (e.g. decals vs. shadow cast),
   * the cache must materialize a separate pipeline — WebGPU has no
   * per-draw override. Missing values default to 0 (no bias).
   *
   * Corresponds to WebGL `renderState.polygonOffset.{factor, units}`.
   */
  depthBias?: number;
  depthBiasSlopeScale?: number;
  depthBiasClamp?: number;

  /**
   * Constant blend color used with `src/dst-factor = constant` or
   * `constant-alpha`. WebGPU exposes this as a per-encoder
   * `setBlendConstant()` call; the pipeline itself doesn't bake the
   * value. This field lives on the variant only so callers can carry
   * the intended value from `command.renderState.blendConstant` through
   * to `WebGPUDrawCommand.execute()` where the per-encoder call fires.
   * Not used by `buildPipeline()`.
   */
  blendConstant?: GPUColor;
}

/**
 * One row of {@link WebGPURenderPipelineCache.listPipelineVariants}.
 */
export interface PipelineCacheVariantInfo {
  /** The full cache key, as produced by the cache's own key generator. */
  key: string;
  /**
   * `descriptor.name` — the leading segment of `key`. Two rows sharing a
   * `name` are distinguished by the descriptor and variant markers that follow
   * it, and by the trailing `sh:<vsId>.<vsEntry>/<fsId>.<fsEntry>`
   * shader-identity segment. Two rows with the same name and different `sh:`
   * ids are the normal, correct shape for a shader-variant pair whose producer
   * did not spell the axis into its name.
   */
  name: string;
  pipeline: GPURenderPipeline;
  /** Creation timestamp (`Date.now()`). */
  created: number;
  /** Most recent hit (`Date.now()`). */
  lastAccessed: number;
}

/**
 * Pipeline cache entry
 */
export interface PipelineCacheEntry {
  pipeline: GPURenderPipeline;
  descriptor: WebGPURenderPipelineDescriptor;
  variant: PipelineVariant;
  created: number; // creation timestamp (Date.now())
  lastAccessed: number; // most recent get / has hit (Date.now())
}
