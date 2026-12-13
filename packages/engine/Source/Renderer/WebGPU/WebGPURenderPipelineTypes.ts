/**
 * Type definitions for WebGPU render pipeline descriptors, variants, cache
 * telemetry, and background async pipeline warmup diagnostics.
 *
 * @module WebGPURenderPipelineTypes
 */

/**
 * Pipeline descriptor for creating render pipelines.
 */
export interface WebGPURenderPipelineDescriptor {
  /**
   * Unique name/identifier for this pipeline.
   */
  name: string;

  /**
   * Vertex shader module and entry point.
   */
  vertex: {
    module: GPUShaderModule;
    entryPoint: string;
    buffers?: GPUVertexBufferLayout[];
    constants?: Record<string, GPUPipelineConstantValue>;
  };

  /**
   * Fragment shader module and entry point (optional for depth-only passes).
   */
  fragment?: {
    module: GPUShaderModule;
    entryPoint: string;
    targets: Array<GPUColorTargetState | null>;
    constants?: Record<string, GPUPipelineConstantValue>;
  };

  /**
   * Pipeline layout (bind group layouts).
   */
  layout?: GPUPipelineLayout | "auto";

  /**
   * Primitive topology and culling.
   */
  primitive?: GPUPrimitiveState;

  /**
   * Depth and stencil state.
   */
  depthStencil?: GPUDepthStencilState;

  /**
   * Multisample state.
   */
  multisample?: GPUMultisampleState;

  /**
   * Optional explicit `ShaderDefine` bitmask (lo word) the shader modules were
   * compiled with. Retained as defense-in-depth alongside module identity in
   * cache keys and diagnostic variant listings.
   */
  defines?: number;

  /**
   * Companion hi word (`ShaderDefineHi`) for {@link WebGPURenderPipelineDescriptor.defines}.
   */
  definesHi?: number;

  /**
   * Companion ext word (`ShaderDefineExt`) for {@link WebGPURenderPipelineDescriptor.defines}.
   */
  definesExt?: number;

  /**
   * Companion 4th word (`ShaderDefineExt2`) for {@link WebGPURenderPipelineDescriptor.defines}.
   */
  definesExt2?: number;
}

export interface PendingRenderPipeline {
  promise?: Promise<GPURenderPipeline>;
  attachCreation?: (creation: Promise<GPURenderPipeline>) => void;
}

/**
 * Pipeline variant configuration.
 */
export interface PipelineVariant {
  /**
   * Depth test enabled. `false` forces `depthCompare = "always"` and disables
   * depth writes while preserving any attachment state required by the pass.
   */
  depthTest?: boolean;

  /**
   * Depth write enabled.
   */
  depthWrite?: boolean;

  /**
   * Depth compare function.
   */
  depthCompare?: GPUCompareFunction;

  /**
   * Cull mode.
   */
  cullMode?: GPUCullMode;

  /**
   * Front face winding.
   */
  frontFace?: GPUFrontFace;

  /**
   * Blend mode used for fragment targets that do not declare their own
   * `blend` block. An explicit per-target descriptor block wins.
   */
  blend?: GPUBlendState;

  /**
   * Topology.
   */
  topology?: GPUPrimitiveTopology;

  /**
   * Stencil front face operations.
   */
  stencilFront?: GPUStencilFaceState;

  /**
   * Stencil back face operations.
   */
  stencilBack?: GPUStencilFaceState;

  /**
   * Stencil read mask (0-255).
   */
  stencilReadMask?: number;

  /**
   * Stencil write mask (0-255).
   */
  stencilWriteMask?: number;

  /**
   * Color write mask applied to fragment targets omitting `writeMask`.
   */
  colorWriteMask?: GPUColorWriteFlags;

  /**
   * Polygon-offset / depth-bias state baked into `depthStencil`.
   */
  depthBias?: number;
  depthBiasSlopeScale?: number;
  depthBiasClamp?: number;

  /**
   * Per-encoder dynamic blend constant forwarded to `setBlendConstant()`.
   */
  blendConstant?: GPUColor;
}

/**
 * Cache statistics.
 */
export interface PipelineCacheStats {
  hits: number;
  misses: number;
  created: number;
  wrongModuleHits: number;
  pending: number;
  size: number;
  hitRate: number;
  evicted: number;
  maxSize: number;
}

/**
 * One row of `WebGPURenderPipelineCache.listPipelineVariants()`.
 */
export interface PipelineCacheVariantInfo {
  key: string;
  name: string;
  pipeline: GPURenderPipeline;
  created: number;
  lastAccessed: number;
}

/**
 * Internal render-pipeline cache entry.
 */
export interface PipelineCacheEntry {
  pipeline: GPURenderPipeline;
  descriptor: WebGPURenderPipelineDescriptor;
  variant: PipelineVariant;
  created: number;
  lastAccessed: number;
}

/**
 * Combined background pipeline pre-warm and compilation latency diagnostics.
 */
export interface PipelineWarmupStatsSnapshot {
  backend: "webgpu" | "webgl2";
  queued: number;
  inFlight: number;
  completed: number;
  skippedAlreadyWarm: number;
  cancelled: number;
  failed: number;
  maxConcurrent: number;
  syncFallbacks: number;
  compileCount: number;
  compileMsP50: number;
  compileMsP95: number;
  compileMsMax: number;
  wrongModuleHits: number;
  renderCacheSize: number;
  computeCacheSize: number;
}
