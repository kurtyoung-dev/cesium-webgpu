/// <reference types="@webgpu/types" />
/**
 * Globe-surface shader-module factory for `WebGPUGlobeSurfaceRenderer`.
 *
 * Five entry points:
 *
 *   - `initShaderCache(host, code)` — creates the per-device
 *     `WebGPUShaderModuleCache` and prewarms the baseline + GEODETIC_NORMAL
 *     define sets.
 *   - `getProductionShaderModule(host, defines)` — fetches/compiles the
 *     production GlobeTerrain module for a given defines bitmask.
 *   - `getDebugFragmentShaderModule(host, defines, triangulation?)` — lazily
 *     builds the augmented module that hosts the debug fragment entry points
 *     (`fragmentDebugLod`, `fragmentDebugNormal`, and `fragmentDebugTri` on a
 *     device with the `primitive-index` feature). Returns null if the device
 *     rejects the augmented source, or for the triangulation view on a device
 *     without that feature.
 *   - `getClipDistancesShaderModule(host, defines)` — lazily builds the
 *     `@builtin(clip_distances)` variant for hardware-clipping pipelines.
 *     Returns null if the source's anchor strings can't be located or the
 *     device rejects the augmented WGSL.
 *   - `buildClipDistancesShaderSource(source)` — pure string transform that
 *     produces the clip-distances variant from a preprocessed base source.
 *     Returns null if any of the three anchor strings is missing.
 *
 * The renderer's `_initShaderCache`, `_getProductionShaderModule`,
 * `_getDebugFragmentShaderModule` and `_getClipDistancesShaderModule` are
 * one-line delegators that pass `this` as the host.
 *
 * The five host fields the factory reaches into are public on the renderer,
 * with the underscore prefix retained to mark them as not callable from
 * outside the Renderer package.
 *
 * @module WebGPUGlobeSurfaceShaders
 */

import {
  ShaderDefine,
  ShaderDefineExt,
  ShaderDefineExt2,
  ShaderDefineHi,
  ShaderSourceId,
} from "./WebGPUShaderDefines.js";
import { WebGPUShaderModuleCache } from "./WebGPUShaderModuleCache.js";
import { preprocess as preprocessShaderSource } from "./WebGPUShaderPreprocessor.js";
import type { MaterialPipelineCacheEntry } from "./WebGPUGlobeMaterial.js";
import {
  PRIMITIVE_INDEX_ENABLE_DIRECTIVE,
  PRIMITIVE_INDEX_FEATURE,
} from "./WebGPUPrimitiveIndexUtils.js";
import {
  getOrCreateWave15F16GlobeShaderModule,
  hasShaderF16,
} from "./WebGPUWave15ShaderSpecializer.js";

/**
 * The renderer surface the shader factory reaches into. All five fields are
 * read+write via the host adapter:
 *
 *   - `_device` is read-only here (the factory never swaps the device).
 *   - `_shaderCode` is written once by `initShaderCache` and read by every
 *     subsequent factory call.
 *   - `_shaderModuleCache` is constructed by `initShaderCache` and read by
 *     `getProductionShaderModule`.
 *   - The two augmented-module Maps are read+write — each factory call
 *     probes the Map for a cached entry and inserts (`set`) the new
 *     module (or `null` for "device rejected this define-set, don't retry").
 */
export interface ShaderFactoryHost {
  _device: GPUDevice | null;
  _shaderCode: string;
  _shaderModuleCache: WebGPUShaderModuleCache | null;
  readonly _debugFragmentShaderModules: Map<string, GPUShaderModule | null>;
  readonly _clipDistancesShaderModules: Map<number, GPUShaderModule | null>;
  /**
   * True when the device's `maxSampledTexturesPerShaderStage` cannot fit the
   * full 28-texture globe layout and the renderer runs the 4-imagery-slot
   * variant. Every defines computation (pipelines, wireframe, material,
   * prewarm) ORs `ShaderDefine.GLOBE_IMAGERY_REDUCED` when set. Fixed per
   * device — captured once at renderer `initialize()`.
   */
  readonly _imageryReduced?: boolean;
  /**
   * Mirrored each frame from `Globe.enableEnhancedOcean` (default false).
   * When true, every GlobeTerrain module fetch ORs the
   * `ShaderDefineHi.ENHANCED_OCEAN` hi-word bit into `definesHi`, selecting
   * the enhanced ocean styling branch in `computeEnhancedOcean`; when false,
   * the module compiles the classic WebGL-parity `//>>else` branch. The wave
   * march is unconditional in both. The flag is read here rather than passed
   * per call so every production and clip-distances module the factory hands
   * back is consistent with the renderer's current ocean state.
   */
  readonly _enhancedOceanEnabled?: boolean;
  /**
   * True while enhanced ocean is active and the eye is below +500 m (released
   * above +1500 m) or underground. ORs `ShaderDefineHi.UNDERWATER_OPTICS` into
   * `definesHi`. The Tier 2 pipelines are only warmed once the eye first comes
   * below about 5000 m, so an orbital or ordinary aviation camera never
   * compiles the underwater instructions; a camera that dives straight in
   * compiles them on first use.
   */
  readonly _underwaterOpticsEnabled?: boolean;
  /**
   * True while the globe draws from a water classification provider (see
   * {@link resolveWaterProviderParity}). With enhanced ocean off it ORs
   * `ShaderDefineHi.WATER_PROVIDER_PARITY` into `definesHi`, selecting
   * GlobeFS.glsl's classic waves and coast band; the ENHANCED_OCEAN arm never
   * reads the bit, so it is not set alongside it.
   */
  readonly _waterProviderParityEnabled?: boolean;
  /**
   * Optional toroidal-clipmap ocean flag reserved for ext-word ocean module
   * specialization; cleared on Tier-0 fallback descriptor clones.
   */
  readonly _toroidalClipmapEnabled?: boolean;
  /**
   * Mirrored each frame when live snow accumulation, surface wetness, or Airy
   * rainbow scattering is non-zero (`ShaderDefineExt.GLOBE_SURFACE_WEATHERING`).
   */
  readonly _surfaceWeatheringEnabled?: boolean;
  /**
   * Mirrored each frame when opt-in ENU tangent-space RTE terrain PBR
   * synthesis is active (`ShaderDefineExt2.GLOBE_TERRAIN_PBR_SYNTHESIS`).
   */
  readonly _terrainPbrSynthesisEnabled?: boolean;
  /**
   * Mirrored each frame when `tileProvider.clippingPolygons` is enabled and
   * non-empty (`ShaderDefineExt2.GLOBE_VECTOR_CLIP`). Default off.
   */
  readonly _globeVectorClipEnabled?: boolean;
  /**
   * Mirrored each frame from `Globe#enableMaterialLighting`
   * (`ShaderDefineExt2.GLOBE_MATERIAL_LIGHTING`, set on the globe material
   * module only). Default off.
   */
  readonly _globeMaterialLightingEnabled?: boolean;
}

/**
 * Whether the opt-in WATER_PROVIDER_PARITY ocean applies: exactly when
 * `Globe.beginFrame` has handed the tile provider a
 * `waterClassificationProvider`, that is `Globe.globalWaterMask` once its
 * coastline dataset has loaded, or `Globe.lakeWaterMask` /
 * `Globe.riverWaterMask` once loaded over a terrain or global water mask
 * (water round 6, seat ruling R-2026-10-23-S8). At defaults no provider is
 * set, so the default variant (definesHi 0) keeps the shipped ocean.
 */
export function resolveWaterProviderParity(
  tileProvider: { waterClassificationProvider?: unknown } | null | undefined,
): boolean {
  return (
    tileProvider?.waterClassificationProvider !== undefined &&
    tileProvider.waterClassificationProvider !== null
  );
}

// Hi-word define mask for the current ocean state. Returns
// `ShaderDefineHi.ENHANCED_OCEAN` (plus `ShaderDefineHi.UNDERWATER_OPTICS`
// while the eye is in the underwater tier) when the renderer mirrors
// `Globe.enableEnhancedOcean === true`; otherwise
// `ShaderDefineHi.WATER_PROVIDER_PARITY` while a water classification provider
// feeds the globe, else 0 (the shipped default ocean).
// The value threads into `getOrCreate(..., definesHi)` + `preprocess(...,
// definesHi)`, which key the compiled module by the hi word.
export function oceanDefinesHi(host: ShaderFactoryHost): number {
  if (!host._enhancedOceanEnabled) {
    return host._waterProviderParityEnabled
      ? ShaderDefineHi.WATER_PROVIDER_PARITY
      : 0;
  }
  return (
    ShaderDefineHi.ENHANCED_OCEAN |
    (host._underwaterOpticsEnabled ? ShaderDefineHi.UNDERWATER_OPTICS : 0)
  );
}

// Ext-word define mask for ocean specialization. Zero while no ext-word globe
// ocean define is active; threaded alongside `definesHi` through the
// production, debug, clip-distance and fallback module paths (the material
// module path takes `definesHi` only).
export function oceanDefinesExt(host: ShaderFactoryHost): number {
  return (
    (host._toroidalClipmapEnabled
      ? ShaderDefineExt.WATER_TOROIDAL_CLIPMAP
      : 0) |
    (host._surfaceWeatheringEnabled
      ? ShaderDefineExt.GLOBE_SURFACE_WEATHERING
      : 0)
  );
}

export function terrainDefinesExt2(host: ShaderFactoryHost): number {
  return (
    (host._terrainPbrSynthesisEnabled
      ? ShaderDefineExt2.GLOBE_TERRAIN_PBR_SYNTHESIS
      : 0) |
    (host._globeVectorClipEnabled ? ShaderDefineExt2.GLOBE_VECTOR_CLIP : 0)
  );
}

// The ext2 bits only a globe material module carries. The production, debug,
// wireframe and clip-distance modules never compile the material block, so the
// bit stays off them and they keep one module across a switch flip.
export function materialDefinesExt2(host: ShaderFactoryHost): number {
  return host._globeMaterialLightingEnabled === true
    ? ShaderDefineExt2.GLOBE_MATERIAL_LIGHTING
    : 0;
}

// The globe terrain shader flows through `WebGPUShaderModuleCache`, which
// preprocesses `//>>ifdef` directives against an active-defines bitmask,
// deduplicates module compilation across the wireframe, debug and production
// pipelines that share a source, and prewarms common variants so the
// first-frame render path has no shader-compile jank.
export function initShaderCache(host: ShaderFactoryHost, code: string): void {
  host._shaderCode = code;
  host._shaderModuleCache = new WebGPUShaderModuleCache(host._device!);

  // Prewarm the baseline module plus every variant the first ~30 frames of
  // rendering touch. Compiling them up front moves 10-20 ms of shader-compile
  // cost off the render path. The list is deliberately concrete rather than
  // computed, and must match the call sites in `_createPipelineVariant` /
  // `_createWireframePipelineVariant`. On a reduced-imagery device every globe
  // module carries the GLOBE_IMAGERY_REDUCED bit, so only the variants that
  // will actually be requested are warmed — the full-layout variants would be
  // dead weight there, and vice versa.
  const reducedBit = host._imageryReduced
    ? ShaderDefine.GLOBE_IMAGERY_REDUCED
    : 0;
  // LOG_DEPTH rides both entries because it is on in the configuration this
  // prewarm exists to serve. `buildPipelineDescriptor` ORs the bit from
  // `host._logDepthEnabled`, which tracks `frameState.useLogDepth`, which
  // `Scene` sets from `scene.logarithmicDepthBuffer` -- itself defaulting to
  // `context.fragmentDepth`, true on WebGPU -- for every non-orthographic
  // frustum. Warming the mask without the bit warmed two modules the default
  // scene never requests and left the module it does request to compile on the
  // render path, which is the cost this list was added to remove.
  //
  // The non-log-depth pair is not warmed alongside: an orthographic frustum or
  // an explicitly disabled log-depth buffer compiles its modules lazily, as
  // both variants did before.
  const prewarmSets: readonly number[] = [
    ShaderDefine.LOG_DEPTH | reducedBit, // production terrain without geodetic normals
    // exaggerated terrain
    ShaderDefine.GEODETIC_NORMAL | ShaderDefine.LOG_DEPTH | reducedBit,
  ];
  host._shaderModuleCache.prewarm(
    ShaderSourceId.GLOBE_TERRAIN,
    code,
    prewarmSets,
    "GlobeTerrain shader",
  );
}

/**
 * Resolve the production terrain shader module for a given active-defines
 * bitmask. First call per define-set runs the `//>>ifdef` preprocessor and
 * `createShaderModule`; later calls return the cached module directly.
 */
export function getProductionShaderModule(
  host: ShaderFactoryHost,
  defines: number,
): GPUShaderModule {
  // The hi-word `ENHANCED_OCEAN` bit rides `definesHi`. The module cache keys
  // the compiled module by (sourceId, defines, definesHi), so the enhanced and
  // classic ocean styling variants dedupe as distinct modules on a shared
  // device.
  const definesHi = oceanDefinesHi(host);
  const definesExt = oceanDefinesExt(host);
  const definesExt2 = terrainDefinesExt2(host);
  const label =
    definesHi === 0 && definesExt === 0 && definesExt2 === 0
      ? "GlobeTerrain shader"
      : definesExt === 0 && definesExt2 === 0
        ? `GlobeTerrain shader (hi=0x${definesHi.toString(16)})`
        : `GlobeTerrain shader (hi=0x${definesHi.toString(16)}, ext=0x${definesExt.toString(16)}, ext2=0x${definesExt2.toString(16)})`;
  if (
    (host as { _enableWave15F16?: boolean })._enableWave15F16 === true &&
    host._device &&
    hasShaderF16(host._device)
  ) {
    const preprocessed = preprocessShaderSource(
      host._shaderCode,
      defines,
      definesHi,
      definesExt,
      definesExt2,
    );
    const key = `${defines >>> 0}:${definesHi >>> 0}:${definesExt >>> 0}:${definesExt2 >>> 0}:${host._shaderCode.length}`;
    return getOrCreateWave15F16GlobeShaderModule(
      host,
      host._device,
      preprocessed,
      key,
      label,
    );
  }
  return host._shaderModuleCache!.getOrCreate(
    ShaderSourceId.GLOBE_TERRAIN,
    host._shaderCode,
    defines,
    label,
    0,
    definesHi,
    definesExt,
    definesExt2,
  );
}

/**
 * The globe-material shader module for one lo define set. A globe material
 * replaces the production module in both pipeline stages, so its module must
 * be compiled under the production module's defines (LOG_DEPTH,
 * GEODETIC_NORMAL, GLOBE_IMAGERY_REDUCED) plus `MATERIAL_APPLY`, and under the
 * same ocean hi word. One material source therefore yields one module per
 * define set, cached on the material's entry. The entry is dropped whenever
 * the hi word changes (`_materialPipelineCache.clear()` on an ocean flip), so
 * the lo mask alone keys the map. The material-lighting bit never changes
 * under one entry: the renderer keeps a separate entry per switch state.
 */
export function getMaterialShaderModule(
  host: ShaderFactoryHost,
  entry: Pick<MaterialPipelineCacheEntry, "wgslSource" | "shaderModules">,
  materialType: string,
  defines: number,
): GPUShaderModule {
  const cached = entry.shaderModules.get(defines);
  if (cached) {
    return cached;
  }
  const definesHi = oceanDefinesHi(host);
  const definesExt = oceanDefinesExt(host);
  const definesExt2 = terrainDefinesExt2(host) | materialDefinesExt2(host);
  if (definesExt !== 0 || definesExt2 !== 0) {
    const extModule = host._device!.createShaderModule({
      label:
        `Globe material module ${materialType} ` +
        `(defines=0x${(defines >>> 0).toString(16)}, hi=0x${definesHi.toString(16)}, ext=0x${definesExt.toString(16)}, ext2=0x${definesExt2.toString(16)})`,
      code: preprocessShaderSource(
        entry.wgslSource,
        defines,
        definesHi,
        definesExt,
        definesExt2,
      ),
    });
    entry.shaderModules.set(defines, extModule);
    return extModule;
  }
  const module = host._device!.createShaderModule({
    label:
      `Globe material module ${materialType} ` +
      `(defines=0x${(defines >>> 0).toString(16)}, hi=0x${definesHi.toString(16)})`,
    code: preprocessShaderSource(entry.wgslSource, defines, definesHi),
  });
  entry.shaderModules.set(defines, module);
  return module;
}

/**
 * Lazily builds the augmented shader module that hosts every debug
 * fragment entry point. The vertex stages are reused unchanged from the
 * production module, so the augmented version can pair with any of the
 * existing `vertexMain*` variants — only the fragment binding differs.
 *
 * Hosted entry points:
 *   - `fragmentDebugTri`     — per-triangle face color via @builtin(primitive_index)
 *   - `fragmentDebugLod`     — tile depth-level color overlay (reads tile.tileLevel)
 *   - `fragmentDebugNormal`  — eye-space normal mapped into RGB
 *
 * `@builtin(primitive_index)` compiles only on a device created with the
 * `primitive-index` feature, and only in a module that opens with
 * `enable primitive_index;`. On such a device the module carries the
 * directive and all three entry points. On any other device it carries
 * neither the directive nor `fragmentDebugTri`, so the LOD and normal views
 * still compile, and a request with `triangulation` set (the caller draws the
 * triangulation view) returns null: the caller draws the production pipeline
 * instead.
 *
 * Wrapped in `pushErrorScope("validation")` so a device that still rejects
 * the augmented source disables the debug path for that define-set instead
 * of crashing the frame.
 *
 * Returns null if the device fails to compile the augmented module, or when
 * `triangulation` asks for `fragmentDebugTri` on a device that cannot host it.
 * Result is cached per `(defines, definesHi, definesExt)` tuple.
 */
export function getDebugFragmentShaderModule(
  host: ShaderFactoryHost,
  defines: number,
  triangulation: boolean = false,
): GPUShaderModule | null {
  // A device's feature set is fixed when it is created, so the module this
  // device gets for a define-set never changes.
  const hostsTriangulation =
    host._device?.features.has(PRIMITIVE_INDEX_FEATURE) === true;
  if (triangulation && !hostsTriangulation) {
    return null;
  }
  const definesHi = oceanDefinesHi(host);
  const definesExt = oceanDefinesExt(host);
  const definesExt2 = terrainDefinesExt2(host);
  const moduleKey = `${defines >>> 0}|${definesHi >>> 0}|${definesExt >>> 0}|${definesExt2 >>> 0}`;
  // Probe-and-cache per active define-word tuple. A `null` value means the
  // device rejected the augmented source for this define-set during
  // the one-shot validation probe; don't retry.
  if (host._debugFragmentShaderModules.has(moduleKey)) {
    return host._debugFragmentShaderModules.get(moduleKey) ?? null;
  }
  const device = host._device;
  if (!device || !host._shaderCode) {
    return null;
  }

  // Run the `//>>ifdef` preprocessor on the base source before appending the
  // debug fragment entry points. Skipping it leaves the raw directive lines
  // as comments while both branches' body lines accumulate, producing invalid
  // WGSL like `f(a); g(b));`.
  const preprocessedBase = preprocessShaderSource(
    host._shaderCode,
    defines,
    definesHi,
    definesExt,
    definesExt2,
  );

  // The three debug fragment entry points share the same vertex outputs
  // as the production fragment, so they can be appended to the existing
  // shader source without touching VertexOutput / TileUniforms.
  //
  // - fragmentDebugTri: uses @builtin(primitive_index) for face coloring.
  // - fragmentDebugLod: reads `tile.tileLevel` and maps it to a
  //   deterministic color.
  // - fragmentDebugNormal: emits the interpolated eye-space normal as
  //   RGB after a [-1,1]→[0,1] remap, which verifies the normal-map
  //   shaders' orientation.
  //
  // fragmentDebugTri and the `enable primitive_index;` directive it needs are
  // emitted only on a device with the `primitive-index` feature. The directive
  // goes first: WGSL requires every directive to precede all declarations.
  const directives = hostsTriangulation
    ? `${PRIMITIVE_INDEX_ENABLE_DIRECTIVE}\n`
    : "";
  const triangulationEntry = hostsTriangulation
    ? `@fragment
fn fragmentDebugTri(@builtin(primitive_index) primIndex: u32) -> FragOutput {
  let r = f32((primIndex * 73u) & 255u) / 255.0;
  let g = f32((primIndex * 151u + 31u) & 255u) / 255.0;
  let b = f32((primIndex * 211u + 89u) & 255u) / 255.0;
  // No VertexOutput input so no eye-space normal available; emit
  // sentinel for slot 1 (consumers detect via length(xyz) < 0.01).
  return makeFragOutput(vec4<f32>(r, g, b, 1.0), vec3<f32>(0.0));
}

`
    : "";
  const augmented = `${directives}${preprocessedBase}

// Debug fragment variants emit FragOutput too.
// FragOutput + makeFragOutput are defined in the production source
// (GlobeTerrain.wgsl, which is preprocessedBase above) — these debug
// variants are appended to that source, so the struct + helper are
// already in scope. Slot 1 carries v_normalEC for the Lod / Normal
// variants (which have a VertexOutput); the Tri variant only has
// primitive_index input and emits the sentinel (0,0,0) so consumers
// fall back to depth reconstruction at debug-Tri-rendered pixels.
${triangulationEntry}@fragment
fn fragmentDebugLod(input: VertexOutput) -> FragOutput {
  // Deterministic per-level palette: 12 hues cycle through the spectrum
  // so adjacent levels are visually distinct. Levels above 11 wrap.
  let level = u32(tile.tileControls.x + 0.5) % 12u;
  var color: vec3<f32>;
  switch (level) {
    case 0u:  { color = vec3<f32>(1.00, 0.00, 0.00); }
    case 1u:  { color = vec3<f32>(1.00, 0.50, 0.00); }
    case 2u:  { color = vec3<f32>(1.00, 1.00, 0.00); }
    case 3u:  { color = vec3<f32>(0.50, 1.00, 0.00); }
    case 4u:  { color = vec3<f32>(0.00, 1.00, 0.00); }
    case 5u:  { color = vec3<f32>(0.00, 1.00, 0.50); }
    case 6u:  { color = vec3<f32>(0.00, 1.00, 1.00); }
    case 7u:  { color = vec3<f32>(0.00, 0.50, 1.00); }
    case 8u:  { color = vec3<f32>(0.00, 0.00, 1.00); }
    case 9u:  { color = vec3<f32>(0.50, 0.00, 1.00); }
    case 10u: { color = vec3<f32>(1.00, 0.00, 1.00); }
    default:  { color = vec3<f32>(1.00, 0.00, 0.50); }
  }
  return makeFragOutput(
    vec4<f32>(color, 1.0),
    normalize(input.v_normalEC),
  );
}

@fragment
fn fragmentDebugNormal(input: VertexOutput) -> FragOutput {
  // Eye-space normal as RGB. Remap from [-1,1] to [0,1] so all components
  // are visible. Useful for verifying that vertex normals are correctly
  // interpolated and that the normal-map shaders (WGF-5) produce
  // sensible orientations. Flat-shaded tiles will show single colors
  // per primitive; smooth-shaded tiles will show gradients.
  let n = normalize(input.v_normalEC);
  return makeFragOutput(vec4<f32>(n * 0.5 + 0.5, 1.0), n);
}
`;

  try {
    device.pushErrorScope("validation");
    const hiLabel =
      definesHi === 0 && definesExt === 0
        ? ""
        : definesExt === 0
          ? `, hi=0x${definesHi.toString(16)}`
          : `, hi=0x${definesHi.toString(16)}, ext=0x${definesExt.toString(16)}`;
    const variantsLabel = hostsTriangulation
      ? "debug variants"
      : "debug variants without triangulation";
    const mod = device.createShaderModule({
      label: `GlobeTerrain shader (${variantsLabel}, defines=0x${defines.toString(16)}${hiLabel})`,
      code: augmented,
    });
    // Drain the validation scope. A device that rejected the source still
    // leaves a module reference behind, but the next pipeline build fails
    // noisily, so replace the entry with `null` and never retry this
    // define-set.
    device.popErrorScope().then((err) => {
      if (err) {
        host._debugFragmentShaderModules.set(moduleKey, null);
        //>>includeStart('debug', pragmas.debug);
        console.warn(
          `[WebGPUGlobeSurfaceRenderer] debug fragment variants disabled ` +
            `for defines=0x${defines.toString(16)}${hiLabel}: ${err.message}`,
        );
        //>>includeEnd('debug');
      }
    });
    host._debugFragmentShaderModules.set(moduleKey, mod);
    return mod;
  } catch {
    host._debugFragmentShaderModules.set(moduleKey, null);
    return null;
  }
}

/**
 * Build (and cache) the GlobeTerrain shader module variant that uses
 * `@builtin(clip_distances)` for hardware clipping planes. The base source is
 * augmented in three places:
 *
 *   1. The `VertexOutput` struct gets a new
 *      `@builtin(clip_distances) clipDistances: array<f32, 8>` member.
 *
 *   2. The `processVertex` function writes 8 clip distances at the
 *      end (right after the existing far-plane Z clamp), each computed
 *      as `dot(eqHW.xyz, eyePos) + eqHW.w` against
 *      `effects.clipPlaneEqHW[i]`. The CPU has already precomputed
 *      `eqHW = (n.xyz, d + dot(n, cameraWC))` in FP64 — see
 *      `WebGPUClipDistancePrecompute.ts`.
 *
 *   3. The fragment-side `globeClipByPlanes(input.v_positionEC)`
 *      discards (colour and pick entry points) are neutralized so the
 *      rasterizer is the sole authority for the clipping decision, and the
 *      fragment entry points read a copy of `VertexOutput` without the
 *      vertex-only builtin. The edge-highlight code path that
 *      reads `clippingPlaneTex` for visualization is left untouched
 *      because it's a color decoration, not a geometric clip.
 *
 * The variant requires the `clip-distances` device feature; the caller
 * gates pipeline creation on `context.useHardwareClipDistances`.
 * Returns null if the device rejects the augmented source — callers
 * fall back to the production module + the legacy fragment-discard
 * path.
 */
export function getClipDistancesShaderModule(
  host: ShaderFactoryHost,
  defines: number,
): GPUShaderModule | null {
  // Probe-and-cache per active-defines set; same pattern as the debug
  // fragment module.
  if (host._clipDistancesShaderModules.has(defines)) {
    return host._clipDistancesShaderModules.get(defines) ?? null;
  }
  const device = host._device;
  if (!device || !host._shaderCode) {
    return null;
  }

  // Preprocess first so the anchor-string search in
  // `buildClipDistancesShaderSource` sees a valid-WGSL base. Without it the
  // `//>>ifdef` body lines (for instance the extra
  // `input.geodeticSurfaceNormal` argument) are still present and match the
  // anchor patterns, but produce invalid output once combined with the
  // `//>>else` branch.
  //
  // The hi word is passed so the clip-distances variant compiles the same
  // ocean styling branch as the on-screen production module; the clip variant
  // uses the real `fragmentMain`, so a mismatch renders classic water under
  // active clipping planes while the rest renders enhanced. The
  // `_clipDistancesShaderModules` map keys by `defines` only, and the renderer
  // wipes it on an ocean-flag flip, so `definesHi` is constant within a map
  // epoch.
  const definesHi = oceanDefinesHi(host);
  const definesExt = oceanDefinesExt(host);
  const definesExt2 = terrainDefinesExt2(host);
  const preprocessedBase = host._shaderModuleCache
    ? host._shaderModuleCache.getOrPreprocessWgsl(
        ShaderSourceId.GLOBE_TERRAIN,
        host._shaderCode,
        defines,
        0,
        definesHi,
        definesExt,
        definesExt2,
      )
    : preprocessShaderSource(
        host._shaderCode,
        defines,
        definesHi,
        definesExt,
        definesExt2,
      );
  const augmented = buildClipDistancesShaderSource(preprocessedBase);
  if (augmented === null) {
    //>>includeStart('debug', pragmas.debug);
    console.warn(
      "[WebGPUGlobeSurfaceRenderer] clip-distances shader augmentation " +
        "could not locate one of its anchor strings; falling back to the " +
        "fragment-discard path.",
    );
    //>>includeEnd('debug');
    host._clipDistancesShaderModules.set(defines, null);
    return null;
  }

  try {
    device.pushErrorScope("validation");
    const mod = device.createShaderModule({
      label: `GlobeTerrain shader (clip-distances variant, defines=0x${defines.toString(16)})`,
      code: augmented,
    });
    device.popErrorScope().then((err) => {
      if (err) {
        host._clipDistancesShaderModules.set(defines, null);
        //>>includeStart('debug', pragmas.debug);
        console.warn(
          `[WebGPUGlobeSurfaceRenderer] clip-distances variant disabled ` +
            `for defines=0x${defines.toString(16)}: ${err.message}`,
        );
        //>>includeEnd('debug');
      }
    });
    host._clipDistancesShaderModules.set(defines, mod);
    return mod;
  } catch {
    host._clipDistancesShaderModules.set(defines, null);
    return null;
  }
}

/**
 * Pure string transformation: take the base GlobeTerrain.wgsl source and
 * return the clip-distances variant. Returns null when any of the three
 * anchor strings is missing — that means the source has drifted and the
 * substitution is unsafe.
 *
 * Kept as a separate function (not inlined into `getClipDistancesShaderModule`)
 * so it can be unit-tested against fixture sources without needing a real
 * GPUDevice.
 */
export function buildClipDistancesShaderSource(source: string): string | null {
  // Anchor 1: VertexOutput struct definition. Inject the builtin
  // clip-distances output right after the v_distance member; member order is
  // free in WGSL. Matching the exact v_distance line keeps the patch from
  // drifting onto an unrelated struct, and anchoring on the member rather
  // than on the closing brace survives members added after it (the struct
  // has grown past v_distance, which left the old `v_distance: f32,\n};`
  // anchor unmatched and this path silently disabled).
  const vertexOutputAnchor = "@location(4) v_distance: f32,\n";
  const vertexOutputStruct = source.match(
    /struct VertexOutput \{[\s\S]*?\n\};/,
  );
  if (
    vertexOutputStruct === null ||
    !vertexOutputStruct[0].includes(vertexOutputAnchor)
  ) {
    return null;
  }
  // `clip_distances` is a vertex-output-only builtin, so a fragment entry
  // point whose input struct carries it fails validation and takes the whole
  // module with it. The fragment entry points therefore read the same
  // varyings through a copy of the struct without the builtin; the locations
  // are identical, so the two stages still link. Only the fragment entry
  // points take an `input: VertexOutput` parameter (the vertex entry points
  // take `VertexInput`), and matching the parameter rather than the
  // `@fragment` attribute keeps a comment between attribute and `fn` from
  // hiding one.
  const fragmentInputStruct = vertexOutputStruct[0].replace(
    "struct VertexOutput {",
    "struct GlobeFragmentInput {",
  );
  const augmentedStruct = vertexOutputStruct[0].replace(
    vertexOutputAnchor,
    "@location(4) v_distance: f32,\n" +
      "  // WGF-1: hardware clip distances. The 8 entries hold the\n" +
      "  // signed distance from the eye-relative vertex position to\n" +
      "  // each clipping plane; the rasterizer clips fragments where\n" +
      "  // any value is < 0. Slots beyond the active plane count are\n" +
      "  // computed against `(0,0,0,+inf)` and trivially survive.\n" +
      "  @builtin(clip_distances) clipDistances: array<f32, 8>,\n",
  );
  let out = source.replace(
    vertexOutputStruct[0],
    () => `${augmentedStruct}\n\n${fragmentInputStruct}`,
  );
  let fragmentInputsRewritten = 0;
  out = out.replace(
    /(\(\s*input:\s*)VertexOutput\b/g,
    (_match: string, head: string) => {
      fragmentInputsRewritten++;
      return `${head}GlobeFragmentInput`;
    },
  );
  if (fragmentInputsRewritten === 0) {
    return null;
  }

  // Anchor 2: end of processVertex (right after the far-plane Z clamp).
  // Compute eyeRelativePos in WC, then write all 8 clip distances. The
  // 2D / Columbus / Morphing branches don't go through the RTE path,
  // so eyePos is the direct (positionWC - cameraWC) which gives
  // FP32-precision 0.6m noise at Earth radius — fine because clipping
  // planes are the only consumer and they have meter-scale tolerance.
  // For the SCENE3D path the same expression is exactly the already-computed
  // `rtePosition.xyz`; recomputing it here lets the augmentation work
  // uniformly across all four scene modes.
  const processVertexAnchorReverseZ =
    "out.position.z = select(\n    min(out.position.z, out.position.w),\n    max(out.position.z, 0.0),\n    OVR_REVERSE_Z,\n  );\n\n  return out;";
  const processVertexAnchorLegacy =
    "out.position.z = min(out.position.z, out.position.w);\n\n  return out;";
  const activeProcessVertexAnchor = out.includes(processVertexAnchorReverseZ)
    ? processVertexAnchorReverseZ
    : out.includes(processVertexAnchorLegacy)
      ? processVertexAnchorLegacy
      : null;
  if (activeProcessVertexAnchor === null) {
    return null;
  }
  const zClampHead = activeProcessVertexAnchor.slice(
    0,
    activeProcessVertexAnchor.length - "\n\n  return out;".length,
  );
  const cdInjection =
    `${zClampHead}\n\n` +
    "  // WGF-1: emit hardware clip distances. Subtract encodedCameraHigh\n" +
    "  // before encodedCameraLow so (encodedCameraHigh + encodedCameraLow)\n" +
    "  // does not round sub-meter camera motion to ~0.5 m f32 ulps at Earth\n" +
    "  // radius; cdEyePos itself remains bounded by the f32 world-space\n" +
    "  // position3DWC (~0.6 m at Earth radius).\n" +
    "  let cdEyePos = (position3DWC - camera.encodedCameraHigh) - camera.encodedCameraLow;\n" +
    "  for (var cdI: u32 = 0u; cdI < 8u; cdI = cdI + 1u) {\n" +
    "    let eq = effects.clipPlaneEqHW[cdI];\n" +
    "    out.clipDistances[cdI] = dot(eq.xyz, cdEyePos) + eq.w;\n" +
    "  }\n\n" +
    "  return out;";
  out = out.replace(activeProcessVertexAnchor, cdInjection);

  // Anchor 3: fragment-side discard. Removing it is unconditionally safe
  // because the rasterizer's clip-distance check is a strict superset — it
  // operates on every interpolated pixel of every clipped triangle. The
  // discard line becomes a comment or dead constant guard so line numbers
  // in errors stay close to the original and entry-point override reflection
  // stays consistent across colour and pick entry points.
  const fragmentDiscardAnchorOvr =
    "if (OVR_GLOBE_ALLOW_DISCARD && globeClipByPlanes(input.v_positionEC)) { discard; }";
  const fragmentDiscardAnchorLegacy =
    "if (globeClipByPlanes(input.v_positionEC)) { discard; }";
  if (out.includes(fragmentDiscardAnchorOvr)) {
    out = out
      .split(fragmentDiscardAnchorOvr)
      .join(
        "if (OVR_GLOBE_ALLOW_DISCARD && false) {} // clipping handled via @builtin(clip_distances)",
      );
  } else if (out.includes(fragmentDiscardAnchorLegacy)) {
    out = out
      .split(fragmentDiscardAnchorLegacy)
      .join(
        "// WGF-1: clipping handled by rasterizer via @builtin(clip_distances).",
      );
  } else {
    return null;
  }

  // The clip_distances builtin requires an `enable` directive at the top
  // of the WGSL file (matches the f16 / subgroups pattern). The directive
  // must precede every other declaration; prepend it unconditionally.
  return `enable clip_distances;\n${out}`;
}
