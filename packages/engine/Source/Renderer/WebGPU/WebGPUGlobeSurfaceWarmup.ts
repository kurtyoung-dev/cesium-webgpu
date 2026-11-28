import type {
  PipelineHost,
  buildPipelineDescriptor,
} from "./WebGPUGlobeSurfacePipelines.js";
import type { WebGPURenderPipelineCache } from "./WebGPURenderPipelineCache.js";

/**
 * The pieces of the context's scene-target state the globe pipeline prewarm
 * reads. Structural rather than the whole context type, so the prewarm names
 * exactly what it depends on and stays callable from the scene-side helper
 * that has only a `GraphicsContext` in hand.
 */
export interface GlobePrewarmContext {
  readonly _logDepthWriteEnabled?: boolean;
  readonly _msaaSamples?: number;
  readonly scenePipelineFormat?: GPUTextureFormat;
  readonly webgpuPipelineCache?: WebGPURenderPipelineCache | null;
}

export interface GlobePipelinePrewarmOptions {
  readonly enhancedOcean?: boolean;
}

interface GlobePipelineWarmupHost {
  readonly isInitialized: boolean;
  readonly _device: GPUDevice | null;
  _centralPipelineCache: WebGPURenderPipelineCache | null;
  _canvasFormat: GPUTextureFormat;
  _sampleCount: number;
  _logDepthEnabled: boolean;
}

export function adoptGlobePipelineWarmup(
  host: GlobePipelineWarmupHost,
  context: GlobePrewarmContext | null | undefined,
  frameState: { readonly useLogDepth?: boolean } | null | undefined,
  options: GlobePipelinePrewarmOptions | undefined,
  applyEnhancedOcean: (enabled: boolean) => void,
  logDepthActive: (
    context: GlobePrewarmContext,
    frameState: { readonly useLogDepth?: boolean } | null | undefined,
  ) => boolean,
): WebGPURenderPipelineCache | null {
  if (!host.isInitialized || !host._device || !context) {
    return null;
  }
  const cache = context.webgpuPipelineCache ?? null;
  if (!cache) {
    return null;
  }
  host._centralPipelineCache = cache;
  host._canvasFormat = context.scenePipelineFormat ?? host._canvasFormat;
  host._sampleCount = context._msaaSamples ?? 1;
  host._logDepthEnabled = logDepthActive(context, frameState);
  applyEnhancedOcean(options?.enhancedOcean === true);
  return cache;
}

/**
 * What a scene asks its target for, read off the scene itself before its
 * first frame has written any of it onto the context.
 */
export interface GlobeExpectedSceneTarget {
  /** The scene's requested MSAA sample count. */
  readonly msaaSamples?: number;
  /** Whether the scene has temporal anti-aliasing on. */
  readonly taaEnabled?: boolean;
  /** Whether the scene asks for a high-dynamic-range target. */
  readonly highDynamicRange?: boolean;
  /** Whether the scene's first frame will use logarithmic depth. */
  readonly useLogDepth?: boolean;
  /** Whether the globe has the enhanced ocean on. */
  readonly enhancedOcean?: boolean;
}

/** The context state a warm at globe attach reads. */
export interface GlobeExpectedContext {
  readonly _logDepthWriteEnabled?: boolean;
  readonly presentationFormat?: GPUTextureFormat;
  readonly webgpuPipelineCache?: WebGPURenderPipelineCache | null;
}

/**
 * The scene-target state a globe pipeline bakes, resolved from what a scene
 * asks its target for by the functions the scene's first frame calls.
 */
export interface GlobeSceneTargetState {
  /** The colour format of the scene target. */
  readonly colorFormat: GPUTextureFormat;
  /** The sample count of the scene target. */
  readonly sampleCount: number;
  /** Whether the globe writes logarithmic depth. */
  readonly logDepth: boolean;
  /** Whether the globe has the enhanced ocean on. */
  readonly enhancedOcean: boolean;
}

/** The scene-target state of a pipeline host, as descriptor builders read it. */
interface GlobeSceneTargetHost {
  readonly _canvasFormat: GPUTextureFormat;
  readonly _sampleCount?: number;
  readonly _logDepthEnabled?: boolean;
  readonly _enhancedOceanEnabled?: boolean;
  readonly _underwaterOpticsEnabled?: boolean;
}

/**
 * A read-only view of `host` pinned to the scene-target state a scene's first
 * frame will settle on, for building the descriptors of the pipelines that
 * frame will ask for. A pipeline warmed through this view sits under the key
 * the frame asks for whenever the scene's requests have not changed in
 * between. When they have, the frame's own offer adds the pipeline it needs,
 * and that one finds the fragment stage this one compiled.
 *
 * The host itself is not written. Its target state is the frame's to adopt:
 * the tile path takes the context's colour format and sample count only when
 * the context reports a new scene-format generation, so a state written here
 * from a request the scene takes back before its next frame would stay on the
 * host with nothing to correct it. Descriptor builders only read their host; a
 * write made through the view would land on the throwaway object and be lost.
 *
 * @param host The globe renderer.
 * @param state The scene-target state to pin the view to.
 * @returns The view to build descriptors against.
 */
export function withExpectedSceneTarget<T extends GlobeSceneTargetHost>(
  host: T,
  state: GlobeSceneTargetState,
): T {
  return Object.assign(Object.create(host) as T, {
    _canvasFormat: state.colorFormat,
    _sampleCount: state.sampleCount,
    _logDepthEnabled: state.logDepth,
    _enhancedOceanEnabled: state.enhancedOcean,
    // The classic ocean has no underwater tier, on the host or on a view.
    ...(state.enhancedOcean ? null : { _underwaterOpticsEnabled: false }),
  });
}

/**
 * One entry of {@link DEFAULT_GLOBE_PIPELINE_PREWARM}: the vertex-layout axes
 * of a globe pipeline, as `TerrainEncoding` reports them for the meshes a
 * globe draws before any of its own terrain has arrived.
 */
export interface GlobePipelinePrewarmVariant {
  /** Human-readable name of the meshes this entry covers, for diagnostics. */
  readonly label: string;
  /** `TerrainQuantization.BITS12` rather than `NONE`. */
  readonly isQuantized: boolean;
  /** The encoding carries oct-encoded vertex normals. */
  readonly hasNormals: boolean;
  /** The encoding carries the Web Mercator texture coordinate. */
  readonly hasWebMercatorT: boolean;
  /** `TerrainEncoding.stride` in bytes. */
  readonly strideBytes: number;
}

/**
 * The vertex layouts a globe asks for on its first frames, measured from the
 * encodings the terrain paths construct rather than assumed.
 *
 * A globe draws fill meshes before any of its own terrain has arrived, and it
 * refines outward from the root tiles as terrain loads, so the first non-empty
 * command list is unquantized in every configuration:
 * `TerrainEncoding` selects `BITS12` only when the larger of a tile's
 * east-north-up extent and its height range fits inside 4095 metres, which
 * takes refinement to roughly level 13, and a tile that deep cannot be
 * selected before its ancestors' terrain has loaded.
 *
 *   - 28 bytes — `position3DAndHeight` + `u,v` + `webMercatorT`, no normals.
 *     `TerrainFillMesh` fills levels 1 through 3 with a constant-height
 *     heightmap, and `HeightmapTerrainData` never carries vertex normals, so
 *     this is the layout of the very first fill on any provider. It is also
 *     what `EllipsoidTerrainProvider` produces at every coarse level.
 *   - 32 bytes — the same plus one oct-encoded normal. `TerrainFillMesh`
 *     builds its own encoding with vertex normals from level 4 down, and a
 *     quantized-mesh provider asked for vertex normals reports this layout for
 *     its coarse tiles.
 *
 * Both entries are opaque, cull-back, no clip distances and no geodetic
 * surface normals — exaggeration is off by default, and the first colour pass
 * of a tile is never the blend variant. `selectPipeline` warms the blend
 * counterpart itself on the first opaque request, so this list does not.
 */
export const DEFAULT_GLOBE_PIPELINE_PREWARM: readonly GlobePipelinePrewarmVariant[] =
  [
    {
      label: "constant-height fills and coarse heightmap tiles",
      isQuantized: false,
      hasNormals: false,
      hasWebMercatorT: true,
      strideBytes: 28,
    },
    {
      label: "fill meshes and coarse tiles with vertex normals",
      isQuantized: false,
      hasNormals: true,
      hasWebMercatorT: true,
      strideBytes: 32,
    },
  ];

/**
 * Start background creation of every {@link DEFAULT_GLOBE_PIPELINE_PREWARM}
 * variant against the host's current scene-target state. Every entry is offered
 * whatever the terrain provider reports about vertex normals: the fill meshes
 * of any provider carry the normal layout from level 4 down.
 *
 * The descriptors come from {@link buildPipelineDescriptor}, the same factory
 * `selectPipeline` uses, so the warmed key and the requested key cannot drift:
 * every axis the central cache reads — the colour format, the sample count in
 * both the descriptor name and `multisample`, the shader modules the define
 * mask selected, the vertex layout, the depth state — is produced once, by one
 * function, from the host the render path will read.
 *
 * `warm` registers background-priority tokens, so nothing here holds
 * `pendingResourceCount` open, and it is
 * idempotent: a variant already cached or already in flight is skipped.
 *
 * @returns The number of variants offered to the cache.
 */
export function warmDefaultGlobePipelines(
  host: PipelineHost,
  cache: WebGPURenderPipelineCache,
  build: typeof buildPipelineDescriptor,
): number {
  let offered = 0;
  for (const variant of DEFAULT_GLOBE_PIPELINE_PREWARM) {
    cache.warm(
      build(
        host,
        variant.isQuantized,
        variant.hasNormals,
        variant.hasWebMercatorT,
        false,
        variant.strideBytes,
      ),
    );
    offered++;
  }
  return offered;
}
