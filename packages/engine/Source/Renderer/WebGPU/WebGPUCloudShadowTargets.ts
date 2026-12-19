import type { AsyncResourceMonitor } from "./AsyncResourceMonitor.js";
import {
  CLOUD_SHADOW_SIZE,
  type CloudCache,
  type CloudShadowPipelineFailure,
  type CloudShadowPipelineRequest,
} from "./WebGPUCloudCacheTypes.js";
import { createCloudShadowBindGroupCache } from "./WebGPUCloudShadowBindGroupCache.js";
import { ShaderDefineExt2 } from "./WebGPUShaderDefines.js";

/** The clipmap group-1 layout the shadow draw binds now, or null. @private */
export function cloudShadowClipmapLayout(
  cache: CloudCache,
): GPUBindGroupLayout | null {
  return cache.toroidalClipmap &&
    ((cache.selectedMarchDefinesExt2 ?? 0) &
      ShaderDefineExt2.CLOUD_TOROIDAL_CLIPMAP) !==
      0
    ? cache.toroidalClipmap.bindGroupLayout
    : null;
}

let cloudShadowRequestSerial = 0;

/**
 * Requests the shadow pipeline for the current march module, at most once per
 * module: a request still in flight for the module is waited on, and a module
 * whose compile failed is not tried again. The last good pipeline keeps
 * drawing until the new one resolves, unless the clipmap group it was built
 * with no longer matches the draw. A resolve for inputs that are no longer
 * current is discarded. Each request is registered with `monitor`, so a
 * request-render scene draws again when it settles.
 * @private
 */
export function requestCloudShadowPipeline(
  device: GPUDevice,
  cache: CloudCache,
  create: (
    module: GPUShaderModule,
    bindGroupLayouts: GPUBindGroupLayout[],
    onResolved: (pipeline: GPURenderPipeline) => void,
    onRejected: (error: unknown) => void,
  ) => void,
  monitor?: AsyncResourceMonitor,
): void {
  const clipmapLayout = cloudShadowClipmapLayout(cache);
  if (
    cache.shadowPipeline &&
    (cache.shadowPipelineClipmapLayout ?? null) !== clipmapLayout
  ) {
    cache.shadowPipeline = null;
  }
  const module = cache.maskShaderModule;
  const layout = cache.shadowBindGroupLayout;
  const inFlight = (cache.shadowPipelineRequests ??= new Map());
  const failures = (cache.shadowPipelineFailures ??= new Map());
  const existing = module ? inFlight.get(module) : undefined;
  if (
    !module ||
    !layout ||
    (cache.shadowPipeline && cache.shadowPipelineModule === module) ||
    failures.has(module) ||
    (existing?.device === device &&
      existing.layout === layout &&
      existing.clipmapLayout === clipmapLayout)
  ) {
    return;
  }
  const request: CloudShadowPipelineRequest = {
    device,
    module,
    layout,
    clipmapLayout,
  };
  // Removes this request from the in-flight map; false when it was replaced or cleared.
  const settle = (): boolean => {
    const own = inFlight.get(module) === request;
    if (own) {
      inFlight.delete(module);
    }
    return own;
  };
  const token = monitor?.begin({
    kind: "render-pipeline",
    key: `CloudShadow pipeline #${++cloudShadowRequestSerial}`,
    label: "CloudShadow pipeline",
  });
  inFlight.set(module, request);
  try {
    create(
      module,
      clipmapLayout ? [layout, clipmapLayout] : [layout],
      (pipeline) => {
        if (
          settle() &&
          cache.device === device &&
          cache.maskShaderModule === module &&
          cache.shadowBindGroupLayout === layout &&
          cloudShadowClipmapLayout(cache) === clipmapLayout
        ) {
          cache.shadowPipeline = pipeline;
          cache.shadowPipelineModule = module;
          cache.shadowPipelineClipmapLayout = clipmapLayout;
          // A paused clock would otherwise keep depth drawn by another program.
          cache.shadowLastRenderKey = undefined;
          cache.shadowCascadeInitialized = false;
        }
        if (token) {
          monitor!.resolve(token);
        }
      },
      (error) => {
        if (settle() && cache.device === device) {
          failures.set(module, { module, error, reported: false });
        }
        if (token) {
          monitor!.reject(token, error);
        }
      },
    );
  } catch (error) {
    settle();
    if (token) {
      monitor!.reject(token, error);
    }
    throw error;
  }
}

/** The first shadow compile failure not yet reported, now marked reported. @private */
export function takeUnreportedCloudShadowFailure(
  cache: CloudCache,
): CloudShadowPipelineFailure | null {
  if (!cache.shadowPipelineFailures?.size) {
    return null;
  }
  for (const failure of cache.shadowPipelineFailures.values()) {
    if (!failure.reported) {
      failure.reported = true;
      return failure;
    }
  }
  return null;
}

/** Whether the current march module's shadow pipeline is compiling or has failed. @private */
export function isCloudShadowPipelineAwaited(cache: CloudCache): boolean {
  const module = cache.maskShaderModule;
  return (
    !!module &&
    (!!cache.shadowPipelineRequests?.has(module) ||
      !!cache.shadowPipelineFailures?.has(module))
  );
}

/** Select the local projection without reallocating either shadow map. @private */
export function selectLocalCloudShadowTarget(cache: CloudCache): void {
  if (cache.localShadowTexture && cache.localShadowView) {
    cache.shadowTexture = cache.localShadowTexture;
    cache.shadowView = cache.localShadowView;
    cache.shadowSize = CLOUD_SHADOW_SIZE;
  }
}

/** Discard the schedule when another pass owns the map or atlas. @private */
export function invalidateCloudShadowSchedule(cache: CloudCache): void {
  cache.shadowLastRenderKey = undefined;
  cache.shadowLastRenderTimeMs = undefined;
  cache.shadowCascadeInitialized = false;
  cache.shadowCascadeLastKeys = undefined;
  cache.shadowCascadeLastTimesMs = undefined;
}

/** Release all owned targets, including a map parked behind its active peer. @private */
export function destroyCloudShadowTargets(
  context: CesiumGraphicsContext,
  cache: CloudCache,
  destroy: (
    context: CesiumGraphicsContext,
    resource: GPUTexture | GPUBuffer | null,
    label: string,
  ) => void,
): void {
  // The active texture normally aliases one of the two retained targets.
  // Allocation can also fail after creating a texture but before its view.
  const targets = new Set([
    cache.shadowTexture,
    cache.localShadowTexture,
    cache.planetaryShadowTexture,
  ]);
  for (const target of targets) {
    if (target) {
      destroy(context, target, "Cloud shadow texture");
    }
  }
  invalidateCloudShadowSchedule(cache);
  cache.shadowTexture = null;
  cache.shadowView = null;
  cache.localShadowTexture = null;
  cache.localShadowView = null;
  cache.planetaryShadowTexture = null;
  cache.planetaryShadowView = null;
  destroy(context, cache.shadowPlaceholderTexture, "Cloud shadow placeholder");
  cache.shadowPlaceholderTexture = null;
  cache.shadowPlaceholderView = null;
  cache.shadowSampler = null;
  cache.shadowPipeline = null;
  cache.shadowPipelineRequests?.clear();
  cache.shadowPipelineFailures?.clear();
  cache.shadowPipelineModule = null;
  cache.shadowPipelineClipmapLayout = null;
  cache.shadowBindGroupLayout = null;
  cache.shadowBindGroups = createCloudShadowBindGroupCache();
  destroy(context, cache.shadowUniformBuffer, "Cloud shadow uniform buffer");
  cache.shadowUniformBuffer = null;
  cache.shadowSize = 0;
  cache.shadowActive = false;
  destroy(context, cache.shadowCascadeTexture, "Cloud shadow cascade texture");
  cache.shadowCascadeTexture = null;
  cache.shadowCascadeView = null;
  destroy(
    context,
    cache.shadowCascadeUniformBuffer,
    "Cloud shadow cascade uniform buffer",
  );
  cache.shadowCascadeUniformBuffer = null;
  cache.shadowCascadeActive = false;
  cache.shadowCascadeSize = 0;
}
