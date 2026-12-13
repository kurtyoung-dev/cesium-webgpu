/// <reference types="@webgpu/types" />
/**
 * Derived-pass globe surface pipeline selectors (scene-capture, translucent
 * back-face, depth-only back/front pre-passes, and per-fragment debug views).
 *
 * Caller-resolved shader-define bitmasks are passed in from
 * `WebGPUGlobeSurfacePipelines` so specialization bit ownership stays
 * centralized on the primary pipeline selector module.
 *
 * @module WebGPUGlobeDerivedPassPipelines
 */

import { isDeviceLost } from "./WebGPUDeviceInvalidationBus.js";
import { buildGlobePipelineCacheKey } from "./WebGPUGlobeSurfacePipelineKey.js";
import {
  markGlobePipelineLidsSea,
  type GlobeUnderwaterWarmPlan,
} from "./WebGPUGlobeSurfaceOceanTiers.js";
import {
  getDebugFragmentShaderModule as getDebugFragmentShaderModuleHelper,
  type ShaderFactoryHost,
} from "./WebGPUGlobeSurfaceShaders.js";
import {
  DebugFragmentMode,
  type GlobePipelineEntry,
} from "./WebGPUGlobeSurfaceTypes.js";
import type { WebGPURenderPipelineCache } from "./WebGPURenderPipelineCache.js";
import type { WebGPURenderPipelineDescriptor } from "./WebGPURenderPipelineTypes.js";
import { descriptorToGPU } from "./WebGPUPipelineDescriptorUtils.js";

/**
 * The renderer surface the globe pipeline helpers read.
 */
export interface PipelineHost extends ShaderFactoryHost {
  readonly _canvasFormat: GPUTextureFormat;
  readonly _pickFormat?: GPUTextureFormat;
  readonly _pipelineLayout: GPUPipelineLayout | null;
  readonly _toroidalPipelineLayout?: GPUPipelineLayout | null;
  readonly _pipelineCache: Map<string, GlobePipelineEntry>;
  readonly _debugFragmentPipelineCache: Map<string, GlobePipelineEntry>;
  readonly _capturePipelineCache: Map<string, GlobePipelineEntry>;
  readonly _centralPipelineCache: WebGPURenderPipelineCache | null;
  readonly _sampleCount?: number;
  readonly _logDepthEnabled?: boolean;
  readonly _pickLogDepthEnabled?: boolean;
  readonly _allowGlobeDiscard?: boolean;
  readonly _fallbackPipelineCache?: Map<string, GPURenderPipeline>;
  readonly _underwaterWarmPlan?: GlobeUnderwaterWarmPlan;
  _noteEnhancedOceanFallbackUsed?(): void;
  _stampOceanPipelineEntry?(entry: GlobePipelineEntry): void;
  _noteEnhancedOceanPipelineResolved?(entry: GlobePipelineEntry): void;
  _noteEnhancedOceanPipelineFailed?(entry: GlobePipelineEntry): void;
}

/**
 * What `resolveGlobePipelineEntry` reads of its host.
 */
export type GlobePipelineResolveHost = Pick<
  PipelineHost,
  | "_centralPipelineCache"
  | "_device"
  | "_stampOceanPipelineEntry"
  | "_noteEnhancedOceanPipelineResolved"
  | "_noteEnhancedOceanPipelineFailed"
>;

export type BuildGlobeDescriptorFn = (
  host: PipelineHost,
  isQuantized: boolean,
  hasNormals: boolean,
  hasWebMercatorT: boolean,
  isBlend: boolean,
  strideBytes: number,
  debugFragmentMode?: DebugFragmentMode,
  useClipDistances?: boolean,
  hasGeodeticSurfaceNormals?: boolean,
  disableCulling?: boolean,
  depthOnlyBackFace?: boolean,
  translucentBackFace?: boolean,
  captureFaceFormat?: GPUTextureFormat,
  depthOnlyFrontFace?: boolean,
  logDepthOverride?: boolean,
) => WebGPURenderPipelineDescriptor;

export type ResolveGlobeEntryFn = (
  host: GlobePipelineResolveHost,
  entry: GlobePipelineEntry,
) => GPURenderPipeline | null;

export { descriptorToGPU };

/**
 * Synchronous resolve for the debounced environment-map scene-capture pass.
 */
export function resolveCapturePipelineEntrySync(
  host: PipelineHost,
  entry: GlobePipelineEntry,
): GPURenderPipeline | null {
  if (entry.pipeline) {
    return entry.pipeline;
  }
  const pipelineCache = host._centralPipelineCache;
  if (pipelineCache) {
    const sync = pipelineCache.getPipelineSync(entry.descriptor);
    if (sync) {
      entry.pipeline = sync;
      entry.pending = false;
      return sync;
    }
  }
  if (!host._device || isDeviceLost(host._device)) {
    return null;
  }
  entry.pipeline = host._device.createRenderPipeline(
    descriptorToGPU(entry.descriptor),
  );
  entry.pending = false;
  return entry.pipeline;
}

export function selectCapturePipelineWithDefines(
  host: PipelineHost,
  buildDescriptor: BuildGlobeDescriptorFn,
  defines: number,
  isQuantized: boolean,
  hasNormals: boolean,
  hasWebMercatorT: boolean,
  strideBytes: number,
  captureFaceFormat: GPUTextureFormat,
  hasGeodeticSurfaceNormals: boolean,
): GPURenderPipeline | null {
  const cacheKey = buildGlobePipelineCacheKey({
    kind: "capture",
    isQuantized,
    hasNormals,
    hasWebMercatorT,
    isBlend: false,
    strideBytes,
    captureFaceFormat,
    defines,
  });
  let entry = host._capturePipelineCache.get(cacheKey);
  if (!entry) {
    const descriptor = buildDescriptor(
      host,
      isQuantized,
      hasNormals,
      hasWebMercatorT,
      false,
      strideBytes,
      DebugFragmentMode.NONE,
      false,
      hasGeodeticSurfaceNormals,
      true,
      false,
      false,
      captureFaceFormat,
    );
    entry = { descriptor, pipeline: null, pending: false };
    host._capturePipelineCache.set(cacheKey, entry);
  }
  return resolveCapturePipelineEntrySync(host, entry);
}

export function selectDebugFragmentPipelineWithDefines(
  host: PipelineHost,
  buildDescriptor: BuildGlobeDescriptorFn,
  resolveEntry: ResolveGlobeEntryFn,
  defines: number,
  mode: DebugFragmentMode,
  isQuantized: boolean,
  hasNormals: boolean,
  hasWebMercatorT: boolean,
  isBlend: boolean,
  strideBytes: number,
  hasGeodeticSurfaceNormals: boolean,
): GPURenderPipeline | null {
  if (mode === DebugFragmentMode.NONE) {
    return null;
  }
  if (
    !getDebugFragmentShaderModuleHelper(
      host,
      defines,
      mode === DebugFragmentMode.TRIANGULATION,
    )
  ) {
    return null;
  }
  const cacheKey = buildGlobePipelineCacheKey({
    kind: "debugFragment",
    debugFragmentMode: mode,
    isQuantized,
    hasNormals,
    hasWebMercatorT,
    isBlend,
    strideBytes,
    defines,
  });
  let entry = host._debugFragmentPipelineCache.get(cacheKey);
  if (!entry) {
    const descriptor = buildDescriptor(
      host,
      isQuantized,
      hasNormals,
      hasWebMercatorT,
      isBlend,
      strideBytes,
      mode,
      false,
      hasGeodeticSurfaceNormals,
    );
    entry = { descriptor, pipeline: null, pending: false };
    host._debugFragmentPipelineCache.set(cacheKey, entry);
  }
  return resolveEntry(
    {
      _centralPipelineCache: host._centralPipelineCache,
      _device: host._device,
      _stampOceanPipelineEntry: (stamped) => {
        host._stampOceanPipelineEntry?.(stamped);
      },
      _noteEnhancedOceanPipelineResolved: markGlobePipelineLidsSea,
    },
    entry,
  );
}
