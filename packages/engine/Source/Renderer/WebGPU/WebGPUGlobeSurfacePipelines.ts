/// <reference types="@webgpu/types" />
/**
 * Pipeline construction and selection for the WebGPU globe surface.
 *
 * Each helper takes the renderer as a {@link PipelineHost} instead of living on
 * it, which is why the renderer declares `_pipelineCache`,
 * `_debugFragmentPipelineCache` and `_centralPipelineCache` public:
 *
 *   - `buildPipelineDescriptor(host, …)` — a cache-friendly
 *     `WebGPURenderPipelineDescriptor` for a given quantization / normals /
 *     blend / clip-distances / debug-fragment combination.
 *   - `descriptorToGPU(d)` — pure conversion of that descriptor back into the
 *     WebGPU shape, for the path where no central cache is available.
 *   - `resolveGlobePipelineEntry(host, entry)` — resolves a cache entry to its
 *     `GPURenderPipeline` through the central cache, memoizing the result.
 *     Returns null while creation is still in flight so the caller can skip
 *     the tile this frame.
 *   - `selectPipeline(host, …)` — entry-based caching for the production
 *     pipeline: color, blend, and the no-cull underground variant.
 *   - `selectDebugFragmentPipeline(host, mode, …)` — cold-path selector for
 *     the per-fragment debug variants (TRIANGULATION / LOD / NORMAL). Returns
 *     null when the device rejects the augmented module, or cannot host the
 *     mode's entry point (TRIANGULATION without `primitive-index`).
 *
 * @module WebGPUGlobeSurfacePipelines
 */

import {
  DEFAULT_GLOBE_PIPELINE_PREWARM,
  warmDefaultGlobePipelines,
  type GlobePipelinePrewarmVariant,
} from "./WebGPUGlobeSurfaceWarmup.js";
import {
  descriptorToGPU,
  resolveCapturePipelineEntrySync,
  selectCapturePipelineWithDefines,
  selectDebugFragmentPipelineWithDefines,
  type GlobePipelineResolveHost,
  type PipelineHost,
} from "./WebGPUGlobeDerivedPassPipelines.js";
import { isDeviceLost } from "./WebGPUDeviceInvalidationBus.js";
import { ShaderDefine } from "./WebGPUShaderDefines.js";
import { buildGlobePipelineCacheKey } from "./WebGPUGlobeSurfacePipelineKey.js";
import { buildPipelineDescriptor } from "./WebGPUGlobeSurfacePipelineDescriptor.js";
import {
  oceanDefinesHi,
  oceanDefinesExt,
} from "./WebGPUGlobeSurfaceShaders.js";
import {
  DebugFragmentMode,
  type GlobePipelineEntry,
} from "./WebGPUGlobeSurfaceTypes.js";
import {
  isGlobePipelineLiddingSea,
  quantizedStrideFor,
  resolvePriorOceanTierSyncPipeline,
  scheduleOceanTier2WarmTask,
  withOceanTier,
  type UnderwaterWarmCandidate,
} from "./WebGPUGlobeSurfaceOceanTiers.js";
import { buildPickPipelineDescriptor } from "./WebGPUPickCommandHelpers.js";
import type {
  WebGPURenderPipelineCache,
  WebGPURenderPipelineDescriptor,
} from "./WebGPURenderPipelineCache.js";

export type { GlobePipelineResolveHost, PipelineHost };

export {
  DEFAULT_GLOBE_PIPELINE_PREWARM,
  buildPipelineDescriptor,
  descriptorToGPU,
  resolveCapturePipelineEntrySync,
};
export type { GlobePipelinePrewarmVariant };

export function warmDefaultPipelines(
  host: PipelineHost,
  cache: WebGPURenderPipelineCache,
): number {
  return warmDefaultGlobePipelines(host, cache, buildPipelineDescriptor);
}

/**
 * Resolve a globe pipeline through the central pipeline cache. Returns
 * the existing GPU pipeline if cached; otherwise kicks off async
 * creation and returns null. Falls back to direct synchronous creation
 * when no central cache is available.
 * @private
 */
export function resolveGlobePipelineEntry(
  host: GlobePipelineResolveHost,
  entry: GlobePipelineEntry,
): GPURenderPipeline | null {
  host._stampOceanPipelineEntry?.(entry);
  if (entry.pipeline) {
    return entry.pipeline;
  }
  const pipelineCache = host._centralPipelineCache;
  if (pipelineCache) {
    const cacheRev = pipelineCache.cacheRevision;
    if (
      entry.pending &&
      typeof cacheRev === "number" &&
      entry._pendingCheckedRev === cacheRev
    ) {
      if (entry.fallbackPipeline) {
        return entry.fallbackPipeline;
      }
      return null;
    }
    if (
      entry.pending &&
      typeof pipelineCache.isPipelinePending === "function" &&
      pipelineCache.isPipelinePending(entry.descriptor)
    ) {
      if (typeof cacheRev === "number") {
        entry._pendingCheckedRev = cacheRev;
      }
      return entry.fallbackPipeline ?? null;
    }
    const sync = pipelineCache.getPipelineSync(entry.descriptor);
    if (sync) {
      entry.pipeline = sync;
      entry.fallbackPipeline = null;
      entry.pending = false;
      host._noteEnhancedOceanPipelineResolved?.(entry);
      return sync;
    }
    if (entry.pending) {
      return entry.fallbackPipeline ?? null;
    }
    entry.pending = true;
    pipelineCache
      .getPipeline(entry.descriptor)
      .then((p) => {
        entry.pipeline = p;
        entry.fallbackPipeline = null;
        entry.pending = false;
        host._noteEnhancedOceanPipelineResolved?.(entry);
      })
      .catch(() => {
        entry.pending = false;
        host._noteEnhancedOceanPipelineFailed?.(entry);
      });
    return entry.fallbackPipeline ?? null;
  }
  if (isDeviceLost(host._device)) {
    entry.pending = false;
    return null;
  }
  entry.pipeline = host._device!.createRenderPipeline(
    descriptorToGPU(entry.descriptor),
  );
  entry.fallbackPipeline = null;
  entry.pending = false;
  host._noteEnhancedOceanPipelineResolved?.(entry);
  return entry.pipeline;
}

// Finds a previous-tier pipeline in the central cache to keep a new entry's
// tile drawing while its own ocean/parity variant compiles. Clip-distance
// variants created fresh without a stashed renderer-local fallback skip the
// probe because `_clipDistancesShaderModules` is keyed per epoch; transitions
// from an already-resolved clip-distance or translucency pass still draw
// seamlessly through `stashResolvedPipelinesAsFallback`. When no prior tier is
// warm, Tier 0 (`definesHi = 0, definesExt = 0`) is bootstrapped asynchronously
// so cold-start ocean or parity scenes adopt classic water as soon as Tier 0
// resolves.
function resolveCachedFallbackPipeline(
  host: PipelineHost,
  entry: GlobePipelineEntry,
  cacheKey: string,
  targetDescriptor: WebGPURenderPipelineDescriptor,
  isQuantized: boolean,
  hasNormals: boolean,
  hasWebMercatorT: boolean,
  isBlend: boolean,
  strideBytes: number,
  useClipDistances: boolean,
  hasGeodeticSurfaceNormals: boolean,
  disableCulling: boolean,
): GPURenderPipeline | null {
  const pipelineCache = host._centralPipelineCache;
  if (
    !pipelineCache ||
    useClipDistances ||
    pipelineCache.getPipelineSync(targetDescriptor)
  ) {
    return null;
  }
  const descriptorFor = (
    enhanced: boolean,
    underwater: boolean,
    waterProviderParity: boolean,
  ): WebGPURenderPipelineDescriptor =>
    buildPipelineDescriptor(
      withOceanTier(host, enhanced, underwater, waterProviderParity),
      isQuantized,
      hasNormals,
      hasWebMercatorT,
      isBlend,
      strideBytes,
      DebugFragmentMode.NONE,
      false,
      hasGeodeticSurfaceNormals,
      disableCulling,
    );
  const priorTierSync = resolvePriorOceanTierSyncPipeline(
    host,
    cacheKey,
    descriptorFor,
  );
  if (priorTierSync) {
    return priorTierSync;
  }
  if (host._toroidalClipmapEnabled) {
    return null;
  }
  const tier0Descriptor = descriptorFor(false, false, false);
  const tier0Sync = pipelineCache.getPipelineSync(tier0Descriptor);
  if (tier0Sync) {
    host._fallbackPipelineCache?.set(cacheKey, tier0Sync);
    host._noteEnhancedOceanFallbackUsed?.();
    return tier0Sync;
  }
  pipelineCache
    .getPipeline(tier0Descriptor)
    .then((tier0) => {
      if (!entry.pipeline && !entry.fallbackPipeline) {
        entry.fallbackPipeline = tier0;
        host._noteEnhancedOceanFallbackUsed?.();
      }
    })
    .catch(() => {
      // The entry keeps waiting for its own tier, as before this bootstrap.
    });
  return null;
}

// Warms the two Tier 2 (underwater optics) pipelines of one uncompressed key
// once the eye is within `UNDERWATER_WARM_ELIGIBLE_M` of the sea.
export function scheduleUnderwaterTier2Warm(
  host: PipelineHost,
  candidate: UnderwaterWarmCandidate,
): void {
  const tier2Host = withOceanTier(host, true, true);
  scheduleOceanTier2WarmTask(
    tier2Host,
    candidate,
    (warmHost, isQuantized, strideBytes, item) =>
      buildPipelineDescriptor(
        warmHost,
        isQuantized,
        item.hasNormals,
        item.hasWebMercatorT,
        false,
        strideBytes,
        DebugFragmentMode.NONE,
        false,
        item.hasGeodeticSurfaceNormals,
        item.disableCulling,
      ),
  );
}

export function selectPipeline(
  host: PipelineHost,
  isQuantized: boolean,
  hasNormals: boolean,
  hasWebMercatorT: boolean,
  isBlend: boolean,
  strideBytes: number,
  useClipDistances: boolean = false,
  hasGeodeticSurfaceNormals: boolean = false,
  disableCulling: boolean = false,
): GPURenderPipeline | null {
  const defines =
    (hasGeodeticSurfaceNormals ? ShaderDefine.GEODETIC_NORMAL : 0) |
    (host._logDepthEnabled ? ShaderDefine.LOG_DEPTH : 0) |
    (host._imageryReduced ? ShaderDefine.GLOBE_IMAGERY_REDUCED : 0);
  const cacheKey = buildGlobePipelineCacheKey({
    kind: "color",
    isQuantized,
    hasNormals,
    hasWebMercatorT,
    isBlend,
    strideBytes,
    useClipDistances,
    disableCulling,
    defines,
  });
  let entry = host._pipelineCache.get(cacheKey);
  let entryWasJustCreated = false;
  if (!entry) {
    const descriptor = buildPipelineDescriptor(
      host,
      isQuantized,
      hasNormals,
      hasWebMercatorT,
      isBlend,
      strideBytes,
      DebugFragmentMode.NONE,
      useClipDistances,
      hasGeodeticSurfaceNormals,
      disableCulling,
    );
    entry = {
      descriptor,
      pipeline: null,
      fallbackPipeline: host._fallbackPipelineCache?.get(cacheKey) ?? null,
      pending: false,
    };
    if (
      !entry.fallbackPipeline &&
      (oceanDefinesHi(host) !== 0 || oceanDefinesExt(host) !== 0)
    ) {
      entry.fallbackPipeline = resolveCachedFallbackPipeline(
        host,
        entry,
        cacheKey,
        descriptor,
        isQuantized,
        hasNormals,
        hasWebMercatorT,
        isBlend,
        strideBytes,
        useClipDistances,
        hasGeodeticSurfaceNormals,
        disableCulling,
      );
    }
    host._pipelineCache.set(cacheKey, entry);
    entryWasJustCreated = true;
  } else if (
    !entry.pipeline &&
    host._enhancedOceanEnabled &&
    host._underwaterOpticsEnabled &&
    !useClipDistances &&
    entry.priorTierPromoted !== true &&
    !isGlobePipelineLiddingSea(entry.fallbackPipeline)
  ) {
    // While Tier 2 (`enhOceanUw`) is still compiling, upgrade a Tier 0
    // fallback to Tier 1 (`enhOcean`) as soon as Tier 1 resolves so the
    // sea-lid discard engages immediately instead of waiting on Tier 2.
    // Re-probe only when the central pipeline cache revision changes so
    // pending tiles do not rebuild 3 descriptors + cache keys every frame.
    const cacheRev = host._centralPipelineCache?.cacheRevision;
    if (
      typeof cacheRev !== "number" ||
      entry._priorTierCheckedRev !== cacheRev
    ) {
      if (typeof cacheRev === "number") {
        entry._priorTierCheckedRev = cacheRev;
      }
      const promoted = resolvePriorOceanTierSyncPipeline(
        host,
        cacheKey,
        (enhanced, underwater, waterProviderParity) =>
          buildPipelineDescriptor(
            withOceanTier(host, enhanced, underwater, waterProviderParity),
            isQuantized,
            hasNormals,
            hasWebMercatorT,
            isBlend,
            strideBytes,
            DebugFragmentMode.NONE,
            false,
            hasGeodeticSurfaceNormals,
            disableCulling,
          ),
      );
      if (promoted) {
        entry.fallbackPipeline = promoted;
        entry.priorTierPromoted = true;
      }
    }
  }
  const pipeline = resolveGlobePipelineEntry(host, entry);

  const speculativeWarmDue = host._enhancedOceanEnabled
    ? pipeline !== null &&
      pipeline === entry.pipeline &&
      entry.speculativeWarmed !== true
    : entryWasJustCreated;
  if (speculativeWarmDue) {
    entry.speculativeWarmed = true;
  }
  if (
    speculativeWarmDue &&
    !isBlend &&
    !disableCulling &&
    host._centralPipelineCache
  ) {
    const blendDescriptor = buildPipelineDescriptor(
      host,
      isQuantized,
      hasNormals,
      hasWebMercatorT,
      true,
      strideBytes,
      DebugFragmentMode.NONE,
      useClipDistances,
      hasGeodeticSurfaceNormals,
      disableCulling,
    );
    host._centralPipelineCache.warm(blendDescriptor);
    if (host._enhancedOceanEnabled && !isQuantized) {
      const quantizedStride = quantizedStrideFor(
        hasNormals,
        hasWebMercatorT,
        hasGeodeticSurfaceNormals,
      );
      const quantizedDescriptor = buildPipelineDescriptor(
        host,
        true,
        hasNormals,
        hasWebMercatorT,
        false,
        quantizedStride,
        DebugFragmentMode.NONE,
        useClipDistances,
        hasGeodeticSurfaceNormals,
        disableCulling,
      );
      host._centralPipelineCache.warm(quantizedDescriptor);
      const candidate: UnderwaterWarmCandidate = {
        hasNormals,
        hasWebMercatorT,
        strideBytes,
        hasGeodeticSurfaceNormals,
        disableCulling,
      };
      if (
        !useClipDistances &&
        !host._underwaterOpticsEnabled &&
        host._underwaterWarmPlan?.noteCandidate(cacheKey, candidate)
      ) {
        scheduleUnderwaterTier2Warm(host, candidate);
      }
    }
  }

  return pipeline;
}

export function selectCapturePipeline(
  host: PipelineHost,
  isQuantized: boolean,
  hasNormals: boolean,
  hasWebMercatorT: boolean,
  strideBytes: number,
  captureFaceFormat: GPUTextureFormat,
  hasGeodeticSurfaceNormals: boolean = false,
): GPURenderPipeline | null {
  const defines =
    (hasGeodeticSurfaceNormals ? ShaderDefine.GEODETIC_NORMAL : 0) |
    (host._logDepthEnabled ? ShaderDefine.LOG_DEPTH : 0) |
    (host._imageryReduced ? ShaderDefine.GLOBE_IMAGERY_REDUCED : 0) |
    ShaderDefine.CAPTURE_MODE;
  return selectCapturePipelineWithDefines(
    host,
    buildPipelineDescriptor,
    defines,
    isQuantized,
    hasNormals,
    hasWebMercatorT,
    strideBytes,
    captureFaceFormat,
    hasGeodeticSurfaceNormals,
  );
}

function buildGlobePickPipelineDescriptor(
  host: PipelineHost,
  colorDescriptor: WebGPURenderPipelineDescriptor,
): WebGPURenderPipelineDescriptor {
  const hasSampleSuffix = /, samples=\d+\)$/u.test(colorDescriptor.name);
  const singleSampleName = colorDescriptor.name.replace(
    /, samples=\d+\)$/u,
    ", samples=1)",
  );
  if (!hasSampleSuffix) {
    console.error(
      `[CesiumJS:webgpu] Globe color descriptor name is missing its effective sample suffix: ${colorDescriptor.name}`,
    );
  }
  return buildPickPipelineDescriptor(
    colorDescriptor,
    "fragmentPickMain",
    host._pickFormat ?? "rgba8unorm",
    {
      name: `${singleSampleName} pick`,
      forceDepthWriteEnabled: true,
    },
  );
}

/**
 * Select the globe terrain pick pipeline variant.
 */
export function selectPickPipeline(
  host: PipelineHost,
  isQuantized: boolean,
  hasNormals: boolean,
  hasWebMercatorT: boolean,
  strideBytes: number,
  useClipDistances: boolean = false,
  hasGeodeticSurfaceNormals: boolean = false,
): GPURenderPipeline | null {
  const pickLogActive = host._pickLogDepthEnabled ?? false;
  const defines =
    (hasGeodeticSurfaceNormals ? ShaderDefine.GEODETIC_NORMAL : 0) |
    (pickLogActive ? ShaderDefine.LOG_DEPTH : 0) |
    (host._imageryReduced ? ShaderDefine.GLOBE_IMAGERY_REDUCED : 0);
  const cacheKey = buildGlobePipelineCacheKey({
    kind: "pick",
    isQuantized,
    hasNormals,
    hasWebMercatorT,
    isBlend: false,
    strideBytes,
    useClipDistances,
    defines,
  });
  let entry = host._pipelineCache.get(cacheKey);
  if (!entry) {
    const colorDescriptor = buildPipelineDescriptor(
      host,
      isQuantized,
      hasNormals,
      hasWebMercatorT,
      false,
      strideBytes,
      DebugFragmentMode.NONE,
      useClipDistances,
      hasGeodeticSurfaceNormals,
      false,
      false,
      false,
      undefined,
      false,
      pickLogActive,
    );
    const descriptor = buildGlobePickPipelineDescriptor(host, colorDescriptor);
    entry = { descriptor, pipeline: null, pending: false };
    host._pipelineCache.set(cacheKey, entry);
  }
  if (!entry.pipeline && host._device && !isDeviceLost(host._device)) {
    try {
      entry.pipeline = host._device.createRenderPipeline(
        descriptorToGPU(entry.descriptor),
      );
    } catch (e) {
      console.error(
        `[CesiumJS:WebGPU] Globe pick pipeline creation failed (${cacheKey}):`,
        e,
      );
    }
  }
  return entry.pipeline;
}

export function selectTranslucentBackFacePipeline(
  host: PipelineHost,
  isQuantized: boolean,
  hasNormals: boolean,
  hasWebMercatorT: boolean,
  strideBytes: number,
  useClipDistances: boolean = false,
  hasGeodeticSurfaceNormals: boolean = false,
): GPURenderPipeline | null {
  const defines =
    (hasGeodeticSurfaceNormals ? ShaderDefine.GEODETIC_NORMAL : 0) |
    (host._logDepthEnabled ? ShaderDefine.LOG_DEPTH : 0) |
    (host._imageryReduced ? ShaderDefine.GLOBE_IMAGERY_REDUCED : 0);
  const cacheKey = buildGlobePipelineCacheKey({
    kind: "translucentBackFace",
    isQuantized,
    hasNormals,
    hasWebMercatorT,
    isBlend: true,
    strideBytes,
    useClipDistances,
    defines,
  });
  let entry = host._pipelineCache.get(cacheKey);
  if (!entry) {
    const descriptor = buildPipelineDescriptor(
      host,
      isQuantized,
      hasNormals,
      hasWebMercatorT,
      true,
      strideBytes,
      DebugFragmentMode.NONE,
      useClipDistances,
      hasGeodeticSurfaceNormals,
      false,
      false,
      true, // translucentBackFace — sets cullMode: "front" + blend ALPHA
    );
    entry = {
      descriptor,
      pipeline: null,
      fallbackPipeline: host._fallbackPipelineCache?.get(cacheKey) ?? null,
      pending: false,
    };
    host._pipelineCache.set(cacheKey, entry);
  }
  return resolveGlobePipelineEntry(host, entry);
}

export function selectDepthOnlyBackFacePipeline(
  host: PipelineHost,
  isQuantized: boolean,
  hasNormals: boolean,
  hasWebMercatorT: boolean,
  strideBytes: number,
  useClipDistances: boolean = false,
  hasGeodeticSurfaceNormals: boolean = false,
): GPURenderPipeline | null {
  const defines =
    (hasGeodeticSurfaceNormals ? ShaderDefine.GEODETIC_NORMAL : 0) |
    (host._logDepthEnabled ? ShaderDefine.LOG_DEPTH : 0) |
    (host._imageryReduced ? ShaderDefine.GLOBE_IMAGERY_REDUCED : 0);
  const cacheKey = buildGlobePipelineCacheKey({
    kind: "depthOnlyBackFace",
    isQuantized,
    hasNormals,
    hasWebMercatorT,
    isBlend: false,
    strideBytes,
    useClipDistances,
    defines,
  });
  let entry = host._pipelineCache.get(cacheKey);
  if (!entry) {
    const descriptor = buildPipelineDescriptor(
      host,
      isQuantized,
      hasNormals,
      hasWebMercatorT,
      false,
      strideBytes,
      DebugFragmentMode.NONE,
      useClipDistances,
      hasGeodeticSurfaceNormals,
      false,
      true, // depthOnlyBackFace
      false, // translucentBackFace
    );
    entry = {
      descriptor,
      pipeline: null,
      fallbackPipeline: host._fallbackPipelineCache?.get(cacheKey) ?? null,
      pending: false,
    };
    host._pipelineCache.set(cacheKey, entry);
  }
  return resolveGlobePipelineEntry(host, entry);
}

export function selectDepthOnlyFrontFacePipeline(
  host: PipelineHost,
  isQuantized: boolean,
  hasNormals: boolean,
  hasWebMercatorT: boolean,
  strideBytes: number,
  useClipDistances: boolean = false,
  hasGeodeticSurfaceNormals: boolean = false,
): GPURenderPipeline | null {
  const defines =
    (hasGeodeticSurfaceNormals ? ShaderDefine.GEODETIC_NORMAL : 0) |
    (host._logDepthEnabled ? ShaderDefine.LOG_DEPTH : 0) |
    (host._imageryReduced ? ShaderDefine.GLOBE_IMAGERY_REDUCED : 0);
  const cacheKey = buildGlobePipelineCacheKey({
    kind: "depthOnlyFrontFace",
    isQuantized,
    hasNormals,
    hasWebMercatorT,
    isBlend: false,
    strideBytes,
    useClipDistances,
    defines,
  });
  let entry = host._pipelineCache.get(cacheKey);
  if (!entry) {
    const descriptor = buildPipelineDescriptor(
      host,
      isQuantized,
      hasNormals,
      hasWebMercatorT,
      false,
      strideBytes,
      DebugFragmentMode.NONE,
      useClipDistances,
      hasGeodeticSurfaceNormals,
      false,
      false,
      false,
      undefined,
      true, // depthOnlyFrontFace
    );
    entry = {
      descriptor,
      pipeline: null,
      fallbackPipeline: host._fallbackPipelineCache?.get(cacheKey) ?? null,
      pending: false,
    };
    host._pipelineCache.set(cacheKey, entry);
  }
  return resolveGlobePipelineEntry(host, entry);
}

export function selectOpaqueBackFacePipeline(
  host: PipelineHost,
  isQuantized: boolean,
  hasNormals: boolean,
  hasWebMercatorT: boolean,
  strideBytes: number,
  useClipDistances: boolean = false,
  hasGeodeticSurfaceNormals: boolean = false,
): GPURenderPipeline | null {
  const defines =
    (hasGeodeticSurfaceNormals ? ShaderDefine.GEODETIC_NORMAL : 0) |
    (host._logDepthEnabled ? ShaderDefine.LOG_DEPTH : 0) |
    (host._imageryReduced ? ShaderDefine.GLOBE_IMAGERY_REDUCED : 0);
  const cacheKey = buildGlobePipelineCacheKey({
    kind: "opaqueBackFace",
    isQuantized,
    hasNormals,
    hasWebMercatorT,
    isBlend: false,
    strideBytes,
    useClipDistances,
    defines,
  });
  let entry = host._pipelineCache.get(cacheKey);
  if (!entry) {
    const descriptor = buildPipelineDescriptor(
      host,
      isQuantized,
      hasNormals,
      hasWebMercatorT,
      false,
      strideBytes,
      DebugFragmentMode.NONE,
      useClipDistances,
      hasGeodeticSurfaceNormals,
      false,
      false,
      false,
      undefined,
      false,
      undefined,
      true, // opaqueBackFace — sets cullMode: "front", depthWrite: true, opaque blend
    );
    entry = {
      descriptor,
      pipeline: null,
      fallbackPipeline: host._fallbackPipelineCache?.get(cacheKey) ?? null,
      pending: false,
    };
    host._pipelineCache.set(cacheKey, entry);
  }
  return resolveGlobePipelineEntry(host, entry);
}

export function selectDebugFragmentPipeline(
  host: PipelineHost,
  mode: DebugFragmentMode,
  isQuantized: boolean,
  hasNormals: boolean,
  hasWebMercatorT: boolean,
  isBlend: boolean,
  strideBytes: number,
  hasGeodeticSurfaceNormals: boolean = false,
): GPURenderPipeline | null {
  const defines =
    (hasGeodeticSurfaceNormals ? ShaderDefine.GEODETIC_NORMAL : 0) |
    (host._logDepthEnabled ? ShaderDefine.LOG_DEPTH : 0) |
    (host._imageryReduced ? ShaderDefine.GLOBE_IMAGERY_REDUCED : 0);
  return selectDebugFragmentPipelineWithDefines(
    host,
    buildPipelineDescriptor,
    resolveGlobePipelineEntry,
    defines,
    mode,
    isQuantized,
    hasNormals,
    hasWebMercatorT,
    isBlend,
    strideBytes,
    hasGeodeticSurfaceNormals,
  );
}
