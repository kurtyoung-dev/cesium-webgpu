/// <reference types="@webgpu/types" />
/**
 * The globe surface pipeline helpers' host surface ({@link PipelineHost},
 * {@link GlobePipelineResolveHost}), the descriptor conversion for the path
 * with no central cache, and the synchronous scene-capture pipeline resolve.
 * `WebGPUGlobeSurfacePipelines` re-exports what its callers use.
 *
 * @module WebGPUGlobeDerivedPassPipelines
 */

import { isDeviceLost } from "./WebGPUDeviceInvalidationBus.js";
import { type GlobeUnderwaterWarmPlan } from "./WebGPUGlobeSurfaceOceanTiers.js";
import { type ShaderFactoryHost } from "./WebGPUGlobeSurfaceShaders.js";
import { type GlobePipelineEntry } from "./WebGPUGlobeSurfaceTypes.js";
import type {
  WebGPURenderPipelineCache,
  WebGPURenderPipelineDescriptor,
} from "./WebGPURenderPipelineCache.js";

/**
 * The renderer surface the pipeline helpers reach into. Extends
 * `ShaderFactoryHost` so `buildPipelineDescriptor` can call the shader
 * factory's three module getters without going back through the
 * renderer.
 */
export interface PipelineHost extends ShaderFactoryHost {
  readonly _canvasFormat: GPUTextureFormat;
  /**
   * The pick pipeline color-target format, mirrored from
   * `context.pickPipelineFormat` by the renderer on every scene-format
   * generation bump. Equals `_canvasFormat` in SDR; stays an 8-bit unorm when
   * the scene target is float/HDR.
   */
  readonly _pickFormat?: GPUTextureFormat;
  readonly _pipelineLayout: GPUPipelineLayout | null;
  readonly _pipelineCache: Map<string, GlobePipelineEntry>;
  readonly _debugFragmentPipelineCache: Map<string, GlobePipelineEntry>;
  /**
   * Cache for the single-target scene-capture pipeline variants, keyed on
   * `faceFormat + captureDepthFormat + sampleCount=1 + CAPTURE_MODE`. It is
   * deliberately disjoint from `_pipelineCache` and is never wiped by the
   * on-screen `createTileCommands` `_scenePipelineFormatGeneration` reset: the
   * capture format is fixed by the env cube (`rgba8unorm` / `rgba16float`)
   * rather than by the canvas, so a canvas-format or MSAA flip must not
   * invalidate it, and a capture build must not bump the on-screen generation,
   * which would force a full on-screen globe pipeline rebuild on every frame
   * capture is active.
   */
  readonly _capturePipelineCache: Map<string, GlobePipelineEntry>;
  /**
   * Read+write — the central pipeline cache reference. Captured lazily
   * by `createTileCommands` from `frameState.context`; this module never
   * writes it (the renderer's outer code does the lazy capture).
   */
  readonly _centralPipelineCache: WebGPURenderPipelineCache | null;
  /**
   * MSAA sample count for the scene framebuffer. The renderer captures
   * `context._msaaSamples` here so `buildPipelineDescriptor` can bake the
   * matching `multisample.count` into each variant. Default 1 is
   * single-sample, no MSAA.
   */
  readonly _sampleCount?: number;
  /**
   * Renderer-wide log-depth state, resolved by the renderer each frame from
   * `isWebGPULogDepthActive(context, frameState)` — the
   * `_logDepthWriteEnabled` master switch and `frameState.useLogDepth`. When
   * true, pipeline builds OR `ShaderDefine.LOG_DEPTH` into their defines and
   * cache key so the globe writes `@builtin(frag_depth)` log depth. False or
   * undefined leaves the bit clear and the globe writes the rasterizer's
   * hyperbolic NDC z, matching every sibling producer that shares the depth
   * attachment.
   */
  readonly _logDepthEnabled?: boolean;
  /**
   * Pick-fleet log-depth state, resolved from
   * `isWebGPUPickLogDepthActive(context, frameState)` and held separately from
   * `_logDepthEnabled`. `selectPickPipeline` ORs `LOG_DEPTH` from this flag,
   * through the `logDepthOverride` argument to `buildPipelineDescriptor`, so
   * the globe pick module gates on the pick switch rather than the scene
   * switch. False or undefined means the globe pick writes hyperbolic depth
   * into the shared pick FBO.
   */
  readonly _pickLogDepthEnabled?: boolean;
  readonly _fallbackPipelineCache?: Map<string, GPURenderPipeline>;
  readonly _underwaterWarmPlan?: GlobeUnderwaterWarmPlan;
  _noteEnhancedOceanFallbackUsed?(): void;
  _stampOceanPipelineEntry?(entry: GlobePipelineEntry): void;
  _noteEnhancedOceanPipelineResolved?(entry: GlobePipelineEntry): void;
  _noteEnhancedOceanPipelineFailed?(entry: GlobePipelineEntry): void;
}

/**
 * What {@link resolveGlobePipelineEntry} reads of its host: the central cache,
 * the device, and the ocean tier's three notes, which a host may leave out.
 * @private
 */
export type GlobePipelineResolveHost = Pick<
  PipelineHost,
  | "_centralPipelineCache"
  | "_device"
  | "_stampOceanPipelineEntry"
  | "_noteEnhancedOceanPipelineResolved"
  | "_noteEnhancedOceanPipelineFailed"
>;

/**
 * Convert the cache-friendly descriptor back into the WebGPU descriptor shape,
 * for the fallback path where no central cache is available. Pure function —
 * does not need the host.
 * @private
 */
export function descriptorToGPU(
  d: WebGPURenderPipelineDescriptor,
): GPURenderPipelineDescriptor {
  return {
    label: d.name,
    layout: d.layout ?? "auto",
    vertex: {
      module: d.vertex.module,
      entryPoint: d.vertex.entryPoint,
      buffers: d.vertex.buffers,
    },
    fragment: d.fragment
      ? {
          module: d.fragment.module,
          entryPoint: d.fragment.entryPoint,
          targets: d.fragment.targets,
        }
      : undefined,
    primitive: d.primitive,
    depthStencil: d.depthStencil,
    multisample: d.multisample,
  };
}

/**
 * Synchronous resolve for the scene-capture pipeline. Unlike
 * {@link resolveGlobePipelineEntry}, which returns null while
 * `createRenderPipelineAsync` cooks, this creates the pipeline synchronously
 * through `device.createRenderPipeline` on the first miss, so the first capture
 * pass already renders terrain. The capture path has no "render every frame, so
 * a one-frame pipeline delay is invisible" cover: the capture pass runs at most
 * every K frames and `runProceduralSkyFill` rewrites the whole cube on each
 * refresh, so a missed terrain composite leaves the face showing pure sky until
 * the next refresh. A handful of async-pending capture frames therefore reads
 * back as a permanently flat, sky-only reflection in any short-lived or
 * debounced capture window. The one-time synchronous compile stall — one variant
 * per face format, realistically one — is the cheaper trade for an opt-in,
 * debounced pass.
 *
 * Still seeds the central cache's async path, so later frames and any on-screen
 * sibling wanting the same key hit the cache, but does not depend on it for
 * correctness.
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
    // Prefer a cached pipeline (e.g. a prior frame already built it async).
    const sync = pipelineCache.getPipelineSync(entry.descriptor);
    if (sync) {
      entry.pipeline = sync;
      entry.pending = false;
      return sync;
    }
  }
  // Not cached → build synchronously so this capture frame can draw terrain.
  // A lost device reads the same as an absent one here: the capture face keeps
  // the sky-only composite until a live device can draw terrain into it.
  if (!host._device || isDeviceLost(host._device)) {
    return null;
  }
  entry.pipeline = host._device.createRenderPipeline(
    descriptorToGPU(entry.descriptor),
  );
  entry.pending = false;
  return entry.pipeline;
}
