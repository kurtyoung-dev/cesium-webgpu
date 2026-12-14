/// <reference types="@webgpu/types" />
/**
 * Per-tile, per-pass `TileUniforms` packing for
 * `WebGPUGlobeSurfaceRenderer`.
 *
 * `createTileUniformBuffer(host, …)` lays the struct out against the
 * GlobeTerrain WGSL contract:
 *
 *   - Per-imagery-layer block (16 layers × 24 floats): translationAndScale,
 *     texCoordsRectangle, colorToAlpha (rgb + threshold), cutoutRectangle
 *     (in tile-UV), alpha/brightness/contrast/saturation,
 *     hue/oneOverGamma/split, and the tile size the layer's night-imagery
 *     magnification fade is measured against.
 *   - dayNightAlpha[8] vec4 array (packed 2 layers per vec4).
 *   - useWebMercatorTLayer[4] vec4 array (packed 4 layers per vec4).
 *   - Scalars: layerCount, fog density/offset/minBrightness, water-mask
 *     translation, cartographic limit rectangle, night fade in/out,
 *     vertical exaggeration, flags (waterMask/clipping/oceanWaves/
 *     subsequentPass), ocean params, night and ocean secondary params,
 *     wave time, fogVisualDensityScalar, splitPosition, debug fields,
 *     HSB shift.
 *   - Callback-shaped imagery-layer values resolve through
 *     `resolveImageryLayerValue` so dynamic-alpha use cases (hover-fade,
 *     time-of-day fade) work on WebGPU.
 *
 * Two diagnostic blocks are pragma-stripped in production:
 *   - The layer log (throttled to 1/sec on `_diagLastLayerCountLogMs`), which
 *     diagnoses the `layerCount=0` failure mode that produces empty tiles.
 *   - The fog log and fog-missing error (throttled to 1/sec on
 *     `_diagLastFogLogMs`, one-shot on `_diagFogMissingLogged`).
 *
 * The five host fields the packer reaches into are public on the renderer:
 *   - `_tileUniformData` (Float32Array scratch sized to TILE_UNIFORM_FLOATS)
 *   - `_tileUniformU32View` (Uint32Array view over the same buffer,
 *     scaffolding for bitfield slots; nothing in the current body reads it)
 *   - `_diagLastLayerCountLogMs`
 *   - `_diagLastFogLogMs`
 *   - `_diagFogMissingLogged`
 *
 * @module WebGPUGlobeSurfaceTileUB
 */

import {
  Cartesian3,
  Cartographic,
  Ellipsoid,
  JulianDate,
  Rectangle,
} from "@cesium/core";
import {
  TILE_UNIFORM_BYTES,
  LAYER_FLOATS,
  LAYERS_OFFSET,
  DAY_NIGHT_ALPHA_OFFSET,
  USE_WEB_MERC_OFFSET,
  LAYER_COUNT_OFFSET,
  FOG_DENSITY_OFFSET,
  FOG_OFFSET_OFFSET,
  FOG_MIN_BRIGHTNESS_OFFSET,
  FLAGS_OFFSET,
  OCEAN_PARAMS_OFFSET,
  NIGHT_OCEAN_PARAMS_OFFSET,
  TIME_OFFSET,
  LIGHTING_FADE_OFFSET,
  TILE_CONTROLS_OFFSET,
  HSB_SHIFT_OFFSET,
  GROUND_ATMOSPHERE_CONTROL_OFFSET,
  OCEAN_WAVE_PHASE_A_OFFSET,
  OCEAN_WAVE_PHASE_B_OFFSET,
  OCEAN_OCTAVE_REPEATS,
  VECTOR_COVERAGE_RADIUS_OFFSET,
  OCEAN_TIDE_HEIGHT_OFFSET,
  VECTOR_COVERAGE_RADIUS_ANTIALIASED,
  VECTOR_COVERAGE_RADIUS_HARD,
  VECTOR_METERS_PER_UV_OFFSET,
  HAS_RAW_WATER_MASK_OFFSET,
  TERRAIN_PBR_CONTROL_OFFSET,
  TERRAIN_ENU_PHASE_OFFSET,
  TERRAIN_ENU_LON_CYCLES,
  TERRAIN_ENU_LAT_CYCLES,
  MAX_IMAGERY_LAYERS,
  resolveImageryLayerValue,
} from "./WebGPUGlobeSurfaceTypes.js";
import { resolveGlobeTerrainPbrSynthesis } from "../../Scene/GlobeSurfaceWeathering.js";
// The metres-per-UV read is a pure predicate over the backend-neutral bake, so
// it lives beside the rest of the vector-tile CPU contract rather than here —
// which also lets a pure-Node spec exercise it without dragging this module's
// `const enum` imports along.
import { vectorTileMetersPerUv } from "./WebGPUVectorTileResources.js";
// The enable/unset encoding for the night and ocean tunable slots lives in its
// own leaf so the CPU packer, the WGSL getters and the Node spec that
// cross-checks them all read one contract.
import { GLOBE_UB_UNSET, resolveGlobeTunable } from "./WebGPUGlobeTunables.js";
import {
  logDebugTileFog,
  logDebugTileFogMissing,
  logDebugTileLayerCount,
  packImageryLayerParameters,
  packTileFogVisualDensityAndSplit,
  packTileHsbShiftRgb,
  packTileInitialColorAndTranslucencyRect,
  packTileWaterMaskClipNightFadeExaggeration,
} from "./WebGPUGlobeSurfaceTileBlocksUB.js";
// The night layer's resolution fade is one law for both backends, so it lives
// in the Scene leaf the WebGL packer reads and is imported here rather than
// restated. Backend-neutral pure function.
import {
  nightImageryTileIsRetired,
  resolveNightImageryFadeTilePixels,
} from "../../Scene/GlobeNightImagery.js";
// WebGL's day/night camera-distance lighting fade lives in its own leaf for
// the same reason as `WebGPUGlobeTunables`: the packer, the shader and the
// Node spec that cross-checks both against `GlobeFS.glsl` all need to read one
// law, and only a leaf is importable from a spec.
import {
  computeLightingFade,
  type LightingFadeCamera,
  DEFAULT_LIGHTING_FADE_IN_DISTANCE,
  DEFAULT_LIGHTING_FADE_OUT_DISTANCE,
} from "./WebGPUGlobeLightingFade.js";
import SceneMode from "../../Scene/SceneMode.js";
import { OCEAN_WAVE_NOMINAL_FPS } from "../../Scene/GlobeOceanWaveClock.js";
import { writeUniformSlice } from "./WebGPUGlobeSurfaceCameraUB.js";
import { getActiveDebugSentinel } from "./WebGPUGlobeFragmentDebug.js";
import { fractionalPart } from "./WebGPUAlignmentAndMathUtils.js";
import {
  resolveImageryProjection,
  type TextureCacheHost,
} from "./WebGPUGlobeSurfaceTextures.js";
import TideModel from "../../Core/TideModel.js";
import { evaluateUnifiedTideMeters } from "../../Scene/OceanTideAtlasHelper.js";

const scratchCartographic = new Cartographic();
const scratchCartesian = new Cartesian3();
const tideFrameCache = new Map<number, number>();
let tideCacheFrameNumber = -1;
let tideCacheTimeSeconds = NaN;
let tideCacheTimeDay = -1;

/**
 * TideModel is the Earth's equilibrium tide (lunar and solar GM), so the tide
 * term is only meaningful on the WGS84 ellipsoid; a custom or planetary
 * ellipsoid must not borrow it.
 */
function isEarthEllipsoid(ellipsoid: { radii?: Cartesian3 } | undefined) {
  return (
    ellipsoid?.radii !== undefined &&
    Cartesian3.equalsEpsilon(ellipsoid.radii, Ellipsoid.WGS84.radii, 0.0, 1.0)
  );
}

/**
 * Per-frame increment for the deterministic ocean-wave animation clock.
 * Exported for the wrap-continuity regression spec; it is not public API.
 *
 * "Frame" here is the NOMINAL frame the wave rate was tuned against, not a
 * render-loop tick: the clock advances with scene time now, and
 * `OCEAN_WAVE_SECOND_SPEED` below is this increment at that nominal rate.
 */
export const OCEAN_WAVE_FRAME_SPEED = 0.15;

/**
 * Phase advance per SECOND of scene time, in the units the wave march marches
 * on.
 *
 * Derived, never tuned: it is the historical per-frame increment taken at the
 * nominal frame rate its value was chosen against, so one second of scene time
 * at clock speed one advances the sea by exactly what sixty frames used to.
 * `OCEAN_WAVE_NOMINAL_FPS` is shared with `GlobeFS.glsl`, whose own conversion
 * is spelled with the same number.
 */
export const OCEAN_WAVE_SECOND_SPEED =
  OCEAN_WAVE_FRAME_SPEED * OCEAN_WAVE_NOMINAL_FPS;

/**
 * Every ocean-advection component multiplied by this period is an integer.
 * Therefore wrapping the clock preserves the `fract(time * advection)` phase
 * used by the shader while keeping the f32 time small enough for smooth motion.
 */
export const OCEAN_WAVE_TIME_PERIOD = 16000.0;

export { fractionalPart };

/**
 * The renderer surface the tile-UB packer reaches into.
 *
 *   - `_tileUniformData`: Float32Array scratch, sized to TILE_UNIFORM_FLOATS.
 *   - `_tileUniformU32View`: Uint32Array view of the same buffer (scaffolding;
 *     unused in the current body but kept for future bitfield-slot use).
 *   - `_diagLastLayerCountLogMs` / `_diagLastFogLogMs` / `_diagFogMissingLogged`:
 *     diagnostic-throttle state. Read+write by the pragma-stripped log
 *     blocks; production builds dead-code-eliminate the call sites.
 */
export interface TileUBHost extends TextureCacheHost {
  readonly _tileUniformData: Float32Array;
  readonly _tileUniformU32View: Uint32Array;
  readonly _tileUniformSlotPool?: {
    readonly generation?: number;
    writeCameraSlot?(
      slotKey: string,
      data: Float32Array,
      byteSize: number,
    ): { buffer: GPUBuffer; offset: number; size: number };
    writeTileSlot?(
      slotKey: string,
      data: Float32Array,
      byteSize: number,
    ): { buffer: GPUBuffer; offset: number; size: number };
    flush?(): void;
  } | null;
  readonly _tileUniformSlotPoolActive?: boolean;
  _diagLastLayerCountLogMs: number;
  _diagLastFogLogMs: number;
  _diagFogMissingLogged: boolean;
}

/**
 * Create tile uniform buffer with imagery, fog, water mask, clipping,
 * and day/night params. Supports per-pass imagery layer subsets.
 */
export function createTileUniformBuffer(
  host: TileUBHost,
  device: GPUDevice,
  surfaceTile: CesiumGlobeSurfaceTile,
  tileProvider: CesiumGlobeTileProvider,
  frameState: CesiumFrameState,
  tile: { level: number; x: number; y: number; rectangle: CesiumRectangle },
  passLayers: CesiumTileImagery[],
  isSubsequentPass: boolean,
  slotKey?: string,
): { buffer: GPUBuffer; offset: number; size: number } {
  const data = host._tileUniformData;
  data.fill(0);

  // Imagery layers. Per-layer struct = 24 floats / 96 bytes. Unused slots
  // carry defaults (alpha 0), so the shader's `count` gate is the only thing
  // keeping them from contributing.
  let layerCount = 0;
  // Raised when any layer on this tile asks to fade across the terminator.
  // WebGL derives the same condition from the same resolved values and turns it
  // into the APPLY_DAY_NIGHT_ALPHA define; here it becomes a uniform, because
  // the WGSL selects its arms at runtime rather than at compile time.
  let dayNightAlphaActive = false;
  for (
    let i = 0;
    i < passLayers.length && layerCount < MAX_IMAGERY_LAYERS;
    i++
  ) {
    const tileImagery = passLayers[i];
    if (!tileImagery || !tileImagery.readyImagery) {
      continue;
    }

    const imagery = tileImagery.readyImagery;
    if (!imagery.imageryLayer) {
      continue;
    }

    // Below the deepest level the bundled night pyramid contains, one of its
    // texels covers the whole terrain tile and replaces the scene under it with
    // a single flat colour. The magnification fade itself is a per-fragment
    // weight the shader resolves; this is the bound past which no fragment of
    // this tile can carry any, so the layer takes no slot at all and the tile
    // packs exactly as it would with no night layer attached, with the
    // procedural fallback taking the night side back.
    if (nightImageryTileIsRetired(imagery.imageryLayer, tileImagery)) {
      continue;
    }

    const baseOffset = LAYERS_OFFSET + layerCount * LAYER_FLOATS;

    // Dual-texture cache. `WebGPUGlobeSurfaceTextures.
    // getOrCreateImageryTexture` binds the Mercator-projection GPUTexture when
    // `tileImagery.useWebMercatorT === true` and
    // `imagery._webgpuMercatorTexture` exists, and the Geographic-projection
    // variant otherwise. The shader's `useWebMercatorTLayer` flag has to track
    // that decision so `selectLayerUV` samples the bound texture in the
    // correct coordinate space.
    //
    // The cached `tileImagery.textureTranslationAndScale` and
    // `textureCoordinateRectangle` are already in the matching coordinate
    // space: `_calculateTextureTranslationAndScale` and
    // `createTileImagerySkeletons` branch on `useWebMercatorT` and produce
    // Mercator-space tile-UVs when true and geographic-space tile-UVs when
    // false. Honouring the bound texture's projection therefore lines the
    // cached translation/scale and texCoordsRect up with no inline recalc.
    //
    // The flag is derived from `resolveImageryProjection`, the same pure peek
    // `getOrCreateImageryTexture` uses to pick the bound variant, so it can
    // never diverge from the bound texture's actual projection — cache hits,
    // the Mercator-to-geographic fall-through, and the race-window bind all
    // resolve identically here and at bind-group creation. A local
    // `tileImagery.useWebMercatorT && !!_webgpuMercatorTexture` recompute
    // misses the cache and fall-through cases.
    const effectiveUseWebMercatorT =
      resolveImageryProjection(host, tileImagery)?.isMercator ?? false;
    const layer = imagery.imageryLayer;
    packImageryLayerParameters(
      data,
      baseOffset,
      tileImagery,
      layer,
      frameState,
      tile,
    );
    // The tile size the layer's magnification fade is measured against. Zero
    // for every layer the globe did not attach itself, which is the sentinel
    // that leaves the shader's weight at exactly 1.0 for them.
    data[baseOffset + 23] = resolveNightImageryFadeTilePixels(layer);

    // useWebMercatorT (packed 4 layers per vec4). Bit i in the layer
    // sequence maps to component (i % 4) of vec4 (i / 4).
    //
    // `effectiveUseWebMercatorT` mirrors what
    // `WebGPUGlobeSurfaceTextures.getOrCreateImageryTexture` decides to bind.
    // WebGL's GlobeSurfaceTileProviderRendering selects between
    // `imagery.texture` (geographic) and `imagery.textureWebMercator`
    // (mercator) per tile; WebGPU mirrors that with
    // `imagery._webgpuReprojectedTexture` and
    // `imagery._webgpuMercatorTexture`. The flag keeps the shader's
    // `selectLayerUV` in lock-step with the bound texture's projection.
    const useWMVecIndex = layerCount >> 2;
    const useWMComp = layerCount & 3;
    data[USE_WEB_MERC_OFFSET + useWMVecIndex * 4 + useWMComp] =
      effectiveUseWebMercatorT ? 1.0 : 0.0;

    // dayNightAlpha (packed 2 layers per vec4): pair (i*2..i*2+1) lives
    // in dayNightAlpha[i/2].xy / .zw → vec4 index = layerCount/2,
    // half = layerCount%2 (0 → xy, 1 → zw).
    const dnVecIndex = layerCount >> 1;
    const dnHalf = layerCount & 1;
    const dnFloatBase = DAY_NIGHT_ALPHA_OFFSET + dnVecIndex * 4 + dnHalf * 2;
    data[dnFloatBase + 0] = resolveImageryLayerValue(
      layer.dayAlpha,
      1.0,
      frameState,
      layer,
      tile,
    );
    data[dnFloatBase + 1] = resolveImageryLayerValue(
      layer.nightAlpha,
      1.0,
      frameState,
      layer,
      tile,
    );
    // Read back the slots rather than the properties: a callback has already
    // been resolved here, and it is the resolved number the shader will blend.
    if (data[dnFloatBase + 0] !== 1.0 || data[dnFloatBase + 1] !== 1.0) {
      dayNightAlphaActive = true;
    }

    layerCount++;
  }

  // layerCount is stored as f32 and read in WGSL via `u32(tile.layerCount)`,
  // matching the convention the rest of this struct uses for count slots.
  data[LAYER_COUNT_OFFSET] = layerCount;

  //>>includeStart('debug', pragmas.debug);
  logDebugTileLayerCount(
    host,
    surfaceTile,
    tile,
    passLayers,
    layerCount,
    isSubsequentPass,
  );
  //>>includeEnd('debug');

  // Fog parameters. `frameState.atmosphericConditions.weather.humidity`
  // (default 0.5, meaning no change) modulates fog density by a
  // (0.5 + humidity) multiplier: humidity 0.0 gives 0.5× density for a very
  // dry desert, 0.5 gives 1.0×, and 1.0 gives 1.5× for tropical jungle haze.
  // Linear and bounded, so the existing fog tuning stays predictable.
  //
  // When `fog.enabled === false` the density is forced to 0 regardless of what
  // `fog.density` says. `Fog.update()` early-returns when `this.enabled` is
  // false, leaving any prior non-zero density stale on `frameState.fog`, and
  // at planetary scale a stale density fogs every distant pixel to black.
  // Zeroing explicitly keeps the GPU state consistent with the user-facing
  // switch.
  if (frameState && frameState.fog) {
    // When the aerial-perspective post-process owns the atmosphere, the
    // in-globe fog density is forced to 0 so the two do not double-apply.
    const fogEnabled =
      frameState.fog.enabled !== false &&
      (frameState as { aerialPerspective?: boolean }).aerialPerspective !==
        true &&
      // WebGL disables terrain fog when the camera is underground
      // (`enableFog = frameState.fog.enabled && frameState.fog.renderable &&
      // !cameraUnderground` in
      // GlobeSurfaceTileProviderRendering.js:1229-1230). Without this gate the
      // WGSL fog mix saturates every underside fragment toward the near-black
      // underground atmosphere color and buries the imagery and
      // undergroundColor tint that WebGL shows.
      (frameState as { cameraUnderground?: boolean }).cameraUnderground !==
        true;
    let density = fogEnabled ? (frameState.fog.density ?? 0.0) : 0.0;
    if (fogEnabled) {
      const ac = frameState.atmosphericConditions;
      const weather = ac && ac.weather ? ac.weather : undefined;
      if (weather && typeof weather.humidity === "number") {
        density = density * (0.5 + weather.humidity);
      }
    }
    data[FOG_DENSITY_OFFSET] = density;
    data[FOG_OFFSET_OFFSET] = fogEnabled ? (frameState.fog.offset ?? 0.0) : 0.0;
    data[FOG_MIN_BRIGHTNESS_OFFSET] = frameState.fog.minimumBrightness ?? 0.03;
    //>>includeStart('debug', pragmas.debug);
    logDebugTileFog(
      host,
      data,
      frameState,
      density,
      fogEnabled,
      frameState.fog.enabled,
    );
    //>>includeEnd('debug');
  } else {
    data[FOG_MIN_BRIGHTNESS_OFFSET] = 0.03;
    //>>includeStart('debug', pragmas.debug);
    logDebugTileFogMissing(host);
    //>>includeEnd('debug');
  }

  packTileWaterMaskClipNightFadeExaggeration(
    data,
    surfaceTile,
    tileProvider,
    frameState,
    tile,
    isSubsequentPass,
  );

  // dayNightAlpha[8] vec4 array already set above during layer iteration.
  // useWebMercatorTLayer[4] vec4 array also set during layer iteration.

  // `flags.x` controls whether the WGSL `computeEnhancedOcean` path runs for
  // ocean fragments. WebGL gates the equivalent `computeWaterColor` on the
  // `SHOW_REFLECTIVE_OCEAN` shader define, which is emitted only when both:
  //   1. the terrain provider supplies a water mask (`hasWaterMask`)
  //   2. the user enabled water rendering (`globe.showWaterEffect`,
  //      default false)
  // Checking only the first condition runs the enhanced shader over every
  // ocean fragment, blending 40% imagery with 60% deep color and dimming
  // satellite aerial imagery by roughly 5x.
  const hasWaterMask =
    !isSubsequentPass &&
    tileProvider &&
    tileProvider.hasWaterMask &&
    surfaceTile.waterMaskTexture !== undefined;
  const showReflectiveOcean =
    hasWaterMask && tileProvider.showWaterEffect === true;
  const enableClipping = Boolean(
    tileProvider?.cartographicLimitRectangle &&
    !Rectangle.equals(
      tileProvider.cartographicLimitRectangle as unknown as Rectangle,
      Rectangle.MAX_VALUE,
    ),
  );
  const showOceanWaves =
    showReflectiveOcean && tileProvider.oceanNormalMap !== undefined;

  data[FLAGS_OFFSET + 0] = showReflectiveOcean ? 1.0 : 0.0;
  data[FLAGS_OFFSET + 1] = enableClipping ? 1.0 : 0.0;
  data[FLAGS_OFFSET + 2] = showOceanWaves ? 1.0 : 0.0;
  data[FLAGS_OFFSET + 3] = isSubsequentPass ? 1.0 : 0.0;
  // The mask on its own, without `showWaterEffect`: WebGL defines
  // `HAS_WATER_MASK` from the provider and the texture alone and feeds the
  // sampled mask to a globe material (`materialInput.waterMask`) even with the
  // reflective ocean off, so the material composite needs this lane rather
  // than `flags.x`.
  data[HAS_RAW_WATER_MASK_OFFSET] = hasWaterMask ? 1.0 : 0.0;

  // Ocean enhancement params: x=deepR, y=deepG, z=deepB, w=fresnelPower.
  //
  // "Unset" is `GLOBE_UB_UNSET` (negative), never `0.0`. `data` is zero-filled
  // at the top of this function, so an unwritten slot reads as an explicit
  // zero; every arm below therefore writes something. `enableEnhancedOcean`
  // off means not applicable — `ShaderDefineHi.ENHANCED_OCEAN` preprocesses
  // the consuming branch out — so the off arm carries the unset marker and the
  // shader returns its built-in defaults.
  const enhancedOceanOn = tileProvider?.enableEnhancedOcean === true;
  const deepColor = enhancedOceanOn ? tileProvider?.oceanDeepColor : undefined;
  if (deepColor) {
    data[OCEAN_PARAMS_OFFSET + 0] = deepColor.red ?? deepColor.x ?? 0.008;
    data[OCEAN_PARAMS_OFFSET + 1] = deepColor.green ?? deepColor.y ?? 0.045;
    data[OCEAN_PARAMS_OFFSET + 2] = deepColor.blue ?? deepColor.z ?? 0.12;
  } else {
    data[OCEAN_PARAMS_OFFSET + 0] = GLOBE_UB_UNSET;
    data[OCEAN_PARAMS_OFFSET + 1] = GLOBE_UB_UNSET;
    data[OCEAN_PARAMS_OFFSET + 2] = GLOBE_UB_UNSET;
  }
  data[OCEAN_PARAMS_OFFSET + 3] = resolveGlobeTunable(
    enhancedOceanOn,
    tileProvider?.oceanFresnelPower,
    GLOBE_UB_UNSET,
  );

  // Ocean wave animation clock, in scene seconds, mirroring WebGL's
  // `computeWaterColor`, which samples the same water at
  // `time = u_oceanWaveSeconds * oceanWaveNominalFramesPerSecond *
  // oceanAnimationSpeed`. `Globe.beginFrame` resolves the seconds once for both
  // backends, so the two cannot show different seas at one instant; this slot
  // converts them into the units the wave march marches on and nothing else.
  //
  // The clock used to be `frameState.frameNumber`, mirroring WebGL's
  // `czm_frameNumber` deliberately. It made the wave rate whatever the frame
  // rate happened to be, left a paused clock churning, and gave a same-settings
  // A/B on this ocean no byte-identical form at all: two frames of one pinned
  // clock differed by construction, and the phase below only returned to a
  // given value every 320 000 frames, the smallest whole frame count for which
  // `n × 0.15` is a multiple of 16000. The seconds are a pure function of
  // `frameState.time`, so every logical view of one `scene.render()` still
  // resolves the same phase, and a pinned clock repeats it exactly.
  //
  // The modulus is 16000, not 1e6. The WGSL march does `fract(t × velocity)`
  // per octave, and with `t` up to 1e6 the largest advection `t × 0.03 ≈ 3e4`
  // has an f32 ulp (~0.004) comparable to the per-frame step (~0.0045), so the
  // ripple animation stutters near the top of the range. 16000 keeps
  // `t × 0.03 ≤ 480` (ulp ~3e-5, far below the step) and is commensurate with
  // every shader advection rate: 16000 × {0.008, 0.012, 0.018, 0.03} is
  // integral. The wrap, now at ~1778 s of scene time rather than ~107k frames,
  // therefore lands on the same texture phase rather than a visible pop — and
  // lands there exactly, because the seconds are continuous and the wrap no
  // longer has to fall on a whole frame.
  const oceanWaveSeconds = tileProvider?.oceanWaveSeconds ?? 0.0;
  const waveTime =
    (oceanWaveSeconds * OCEAN_WAVE_SECOND_SPEED) % OCEAN_WAVE_TIME_PERIOD;
  data[TIME_OFFSET] = waveTime;
  //>>includeStart('debug', pragmas.debug);
  // `CesiumDebug.globeFragmentDebug(name)`, or setting
  // `globalThis._webgpuGlobeDebugMode` directly, writes one of the sentinel
  // values from `GLOBE_FRAGMENT_DEBUG_MODES`. The WGSL `fragmentMain` reads
  // `tile.time` and short-circuits to a debug visualization when it crosses
  // 1e9. The registry lives in `WebGPUGlobeFragmentDebug.ts`; a new mode is
  // added there plus a matching WGSL branch in
  // `GlobeTerrain.wgsl::fragmentMain`.
  const debugSentinel = getActiveDebugSentinel();
  if (debugSentinel !== null) {
    data[TIME_OFFSET] = debugSentinel;
  }
  //>>includeEnd('debug');
  packTileFogVisualDensityAndSplit(data, frameState);

  // WebGL's day/night camera-distance fade. The DAYNIGHT_SHADING arm consumes
  // it as `mix(1.0, diffuseIntensity, fade)` (GlobeFS.glsl:852), so 0 is
  // flat-lit near the ground and 1 is full day/night at orbit. It is ungated,
  // unlike `groundAtmosphereControl.y` below, which carries the identical
  // clamp but is zeroed whenever the ground-atmosphere drape is off: WebGL
  // computes this fade under `ENABLE_DAYNIGHT_SHADING || GROUND_ATMOSPHERE`,
  // so turning the drape off must not flat-light the globe.
  //
  // The two distances live on the tile provider (`Globe.js:1204-1205` copies
  // them each frame); `WebGPUGlobeLightingFade`'s exported defaults are the
  // fallback if a provider never got that copy.
  const lightingProvider = tileProvider as {
    lightingFadeOutDistance?: number;
    lightingFadeInDistance?: number;
  };
  const ellipsoidMaxRadius =
    (
      frameState?.mapProjection as
        { ellipsoid?: { maximumRadius?: number } } | undefined
    )?.ellipsoid?.maximumRadius ?? 6378137.0;
  data[LIGHTING_FADE_OFFSET] = computeLightingFade(
    frameState?.mode ?? SceneMode.SCENE3D,
    frameState?.camera as unknown as LightingFadeCamera | undefined,
    lightingProvider.lightingFadeOutDistance ??
      DEFAULT_LIGHTING_FADE_OUT_DISTANCE,
    lightingProvider.lightingFadeInDistance ??
      DEFAULT_LIGHTING_FADE_IN_DISTANCE,
    ellipsoidMaxRadius,
  );

  // Night and ocean secondary params: x=nightIntensity, y=oceanReflectivity,
  // z=foamThreshold, w=oceanDarkening.
  //
  // The enable arrives as its own signal (`tileProvider.enableNightLights` /
  // `.enableEnhancedOcean`, both mirrored by `Globe.update()`) and the value
  // slot carries only a value. Collapsing the two into one number by writing
  // `0.0` on the off path makes `globe.enableNightLights = false` render as
  // default-on, because `getNightIntensity()` reads `0.0` as "use 2.5". With
  // the feature shipping ON, that is the whole of the toggle: an off state that
  // renders as on leaves the property with nothing to do.
  //
  // The two features answer "what does off mean" differently, which is why
  // `resolveGlobeTunable` takes the off value explicitly:
  //   night lights   → 0.0            (zero emission; the shader multiplies by it)
  //   enhanced ocean → GLOBE_UB_UNSET (branch removed by the define; no value)
  const nightLightsOn = tileProvider?.enableNightLights !== false;
  data[NIGHT_OCEAN_PARAMS_OFFSET + 0] = resolveGlobeTunable(
    nightLightsOn,
    tileProvider?.nightIntensity,
    0.0,
  );
  data[NIGHT_OCEAN_PARAMS_OFFSET + 1] = resolveGlobeTunable(
    enhancedOceanOn,
    tileProvider?.oceanReflectivity,
    GLOBE_UB_UNSET,
  );
  data[NIGHT_OCEAN_PARAMS_OFFSET + 2] = resolveGlobeTunable(
    enhancedOceanOn,
    tileProvider?.oceanFoamThreshold,
    GLOBE_UB_UNSET,
  );
  data[NIGHT_OCEAN_PARAMS_OFFSET + 3] = resolveGlobeTunable(
    enhancedOceanOn,
    tileProvider?.oceanDarkening,
    GLOBE_UB_UNSET,
  );

  // Per-tile controls. The first two remain diagnostics; the third is the
  // backend-neutral Globe appearance strength mirrored by Globe.beginFrame.
  //   .x = tileLevel — read by fragmentDebugLod for the LOD overlay
  //   .y = isolateImageryLayer — when >= 0, fragmentMain renders only
  //        that layer index (0..15 within the current pass) and skips
  //        the rest of the imagery composite. -1 = production behavior.
  //   .z = optional terminator glow strength; 0 = natural/parity identity
  //   .w = dayNightAlphaActive — 1.0 when a layer on this tile carries a
  //        day/night alpha away from 1.0. The fragment shader opens the
  //        day/night fade on it independently of camera.enableLighting, so a
  //        night imagery layer is visible on an unlit globe. Zero on every
  //        default globe, where all layers resolve to (1, 1).
  data[TILE_CONTROLS_OFFSET + 0] = tile?.level ?? 0;
  const isolate = frameState.debugShowImageryLayer;
  data[TILE_CONTROLS_OFFSET + 1] =
    typeof isolate === "number" && isolate >= 0 ? isolate : -1;
  data[TILE_CONTROLS_OFFSET + 2] = tileProvider.terminatorGlowStrength ?? 0.0;
  data[TILE_CONTROLS_OFFSET + 3] = dayNightAlphaActive ? 1.0 : 0.0;

  packTileHsbShiftRgb(data, tileProvider);
  // The fourth HSB slot is alignment padding on a vec3 payload, not an HSB
  // channel; it carries the procedural night-darkening multiplier. 1.0 is the
  // multiplicative identity, which is also what a tile provider that never
  // heard of the property resolves to.
  //
  // The suppression against the layer path is NOT folded in here: the fallback
  // supplies the share of the night side the layers leave uncovered, and that
  // share is a per-fragment quantity because the magnification fade producing it
  // is one — folded from a single tile's texel count it steps across a terrain
  // LOD seam, where the magnification itself does not. So the floor travels and
  // the shader resolves the share while the layers composite; full coverage
  // still leaves the term at the identity. WebGL packs the same floor into
  // `u_nightDarkness` and derives its `APPLY_NIGHT_DARKNESS` define from it, so
  // both backends read one number and resolve one share.
  const nightDarkness = (tileProvider as { nightDarkness?: number })
    .nightDarkness;
  const sanitizedNightDarkness =
    typeof nightDarkness === "number" && Number.isFinite(nightDarkness)
      ? Math.min(Math.max(nightDarkness, 0.0), 1.0)
      : 1.0;
  data[HSB_SHIFT_OFFSET + 3] = sanitizedNightDarkness;

  // Ground-atmosphere control (gated on SCENE3D and !aerialPerspectiveActive).
  const aerialPerspectiveActive =
    (frameState as { aerialPerspective?: boolean })?.aerialPerspective === true;
  const scene3D = (frameState?.mode ?? SceneMode.SCENE3D) === SceneMode.SCENE3D;
  const showGroundAtmosphere =
    scene3D &&
    !aerialPerspectiveActive &&
    (tileProvider as { showGroundAtmosphere?: boolean })
      .showGroundAtmosphere !== false;
  let groundAtmosphereFade = 0;
  if (showGroundAtmosphere) {
    const camPos = frameState.camera?.positionWC as
      { x: number; y: number; z: number } | undefined;
    if (camPos) {
      const cameraDist = Math.sqrt(
        camPos.x * camPos.x + camPos.y * camPos.y + camPos.z * camPos.z,
      );
      const fadeOutDist =
        (tileProvider as { lightingFadeOutDistance?: number })
          .lightingFadeOutDistance ?? 10000000.0;
      const fadeInDist =
        (tileProvider as { lightingFadeInDistance?: number })
          .lightingFadeInDistance ?? 20000000.0;
      const span = fadeInDist - fadeOutDist;
      if (span > 1.0) {
        groundAtmosphereFade = Math.max(
          0,
          Math.min(1, (cameraDist - fadeOutDist) / span),
        );
      }
    }
  }
  data[GROUND_ATMOSPHERE_CONTROL_OFFSET + 0] =
    showGroundAtmosphere && groundAtmosphereFade > 0 ? 1.0 : 0.0;
  data[GROUND_ATMOSPHERE_CONTROL_OFFSET + 1] = groundAtmosphereFade;
  data[GROUND_ATMOSPHERE_CONTROL_OFFSET + 2] =
    (tileProvider as { atmosphereLightIntensity?: number })
      .atmosphereLightIntensity ?? 10.0;
  const useHdr = (frameState as { useHDR?: boolean }).useHDR === true;
  data[GROUND_ATMOSPHERE_CONTROL_OFFSET + 3] = useHdr ? 1.0 : 0.0;
  packTileInitialColorAndTranslucencyRect(
    data,
    tileProvider,
    frameState,
    tile,
    isSubsequentPass,
  );

  // Ocean-wave phase offsets and normalized span. The WGSL march samples 3
  // octaves in a global ellipsoid (lon/lat) UV at integer normal-map
  // repeat counts Rᵢ = round(circumference / wavelengthᵢ). The absolute sample
  // coordinate `euv × Rᵢ` reaches ~2.7e6 for the 15 m ripple, whose f32 ulp is
  // ~0.25 of a repeat, which quantizes the coordinate into staircase bands and
  // freezes the small-delta time advection. The large magnitude comes out the
  // same way it does for RTE positions: the per-tile per-octave phase offset
  // is computed in f64 here as fract(rectOriginNorm × Rᵢ) per axis and only
  // the [0,1) remainder is packed, so the shader reconstructs the coordinate
  // from small quantities (phaseOffset + tileLocalUV × spanNorm × Rᵢ +
  // fract(time)). Because Rᵢ is an exact integer, adjacent tiles and the ±180°
  // wrap stay phase-continuous. The normalized span is packed rather than
  // derived as east−west in the FS, which would suffer f32 cancellation and
  // produce wave-scale seams at fine LOD.
  if (tile.rectangle) {
    const ONE_OVER_TWO_PI = 0.15915494309189535;
    const ONE_OVER_PI = 0.3183098861837907;
    // SW-corner of the tile in normalized ellipsoid UV (matches the shader's
    // `oceanEllipsoidUV`: lon×1/2π+0.5, lat×1/π+0.5), computed in f64.
    const originU = tile.rectangle.west * ONE_OVER_TWO_PI + 0.5;
    const originV = tile.rectangle.south * ONE_OVER_PI + 0.5;
    const spanU = tile.rectangle.width * ONE_OVER_TWO_PI;
    const spanV = tile.rectangle.height * ONE_OVER_PI;
    data[OCEAN_WAVE_PHASE_A_OFFSET + 0] = fractionalPart(
      originU * OCEAN_OCTAVE_REPEATS[0],
    );
    data[OCEAN_WAVE_PHASE_A_OFFSET + 1] = fractionalPart(
      originV * OCEAN_OCTAVE_REPEATS[0],
    );
    data[OCEAN_WAVE_PHASE_A_OFFSET + 2] = fractionalPart(
      originU * OCEAN_OCTAVE_REPEATS[1],
    );
    data[OCEAN_WAVE_PHASE_A_OFFSET + 3] = fractionalPart(
      originV * OCEAN_OCTAVE_REPEATS[1],
    );
    data[OCEAN_WAVE_PHASE_B_OFFSET + 0] = fractionalPart(
      originU * OCEAN_OCTAVE_REPEATS[2],
    );
    data[OCEAN_WAVE_PHASE_B_OFFSET + 1] = fractionalPart(
      originV * OCEAN_OCTAVE_REPEATS[2],
    );
    data[OCEAN_WAVE_PHASE_B_OFFSET + 2] = spanU;
    data[OCEAN_WAVE_PHASE_B_OFFSET + 3] = spanV;
    data[TERRAIN_ENU_PHASE_OFFSET] = fractionalPart(
      originU * TERRAIN_ENU_LON_CYCLES,
    );
    data[TERRAIN_ENU_PHASE_OFFSET + 1] = fractionalPart(
      originV * TERRAIN_ENU_LAT_CYCLES,
    );
  }
  const terrainPbrState = resolveGlobeTerrainPbrSynthesis(
    tileProvider as Parameters<typeof resolveGlobeTerrainPbrSynthesis>[0],
    frameState as Parameters<typeof resolveGlobeTerrainPbrSynthesis>[1],
  );
  data[TERRAIN_PBR_CONTROL_OFFSET] = terrainPbrState.active
    ? terrainPbrState.cliffStrength
    : 0.0;

  // Draped-polyline edge fade. Read from the SAME provider field WebGL turns
  // into its `VECTOR_ANTIALIAS` define, so the two backends cannot disagree
  // about whether a given frame antialiases. Written every frame, which is
  // what lets a live `vectorProvider.antialias` flip take effect here the way
  // a shader recompile does on WebGL. `antialias` defaults to true on
  // `VectorProvider`, so an absent provider takes the antialiased radius.
  data[VECTOR_COVERAGE_RADIUS_OFFSET] =
    tileProvider?.vectorProvider?.antialias === false
      ? VECTOR_COVERAGE_RADIUS_HARD
      : VECTOR_COVERAGE_RADIUS_ANTIALIASED;

  // Localized equilibrium tide displacement plus barometric storm surge.
  // Modulates the shoreline boundary and exposes intertidal wet sand on coastal tiles.
  // Both are read only inside the ENHANCED_OCEAN shader arm, so none of this CPU
  // work runs, and float 493 stays 0, unless enhanced ocean is on. The tide has
  // its own gate (`oceanTideEnabled`, Earth ellipsoid); the surge has its own
  // (a finite mean sea level pressure), so switching the tide off keeps the surge.
  let tideHeight = 0.0;
  if (showReflectiveOcean && enhancedOceanOn) {
    if (tileProvider?.oceanTideEnabled !== false && tile?.rectangle) {
      const midLon = (tile.rectangle.west + tile.rectangle.east) * 0.5;
      const midLat = (tile.rectangle.south + tile.rectangle.north) * 0.5;
      scratchCartographic.longitude = midLon;
      scratchCartographic.latitude = midLat;
      scratchCartographic.height = 0.0;
      const ellipsoid = (
        frameState?.mapProjection as {
          ellipsoid?: {
            radii?: Cartesian3;
            cartographicToCartesian?: (
              c: Cartographic,
              result?: Cartesian3,
            ) => Cartesian3;
          };
        }
      )?.ellipsoid;
      if (
        ellipsoid &&
        isEarthEllipsoid(ellipsoid) &&
        typeof ellipsoid.cartographicToCartesian === "function" &&
        frameState?.time
      ) {
        const posWC = ellipsoid.cartographicToCartesian(
          scratchCartographic,
          scratchCartesian,
        );
        if (posWC) {
          const time = frameState.time as unknown as JulianDate;
          // The per-frame tide cache serves only while the uniform slot pool
          // does; otherwise every tile evaluates its own tide.
          const canCacheTide =
            host._tileUniformSlotPoolActive === true &&
            typeof tileProvider.oceanTideCallback !== "function" &&
            !tileProvider.oceanTideAtlas;
          const curFrameNum =
            (frameState as unknown as { frameNumber?: number }).frameNumber ??
            -1;
          const timeDay =
            (time as unknown as { dayNumber?: number })?.dayNumber ?? -1;
          const timeSec =
            (time as unknown as { secondsOfDay?: number })?.secondsOfDay ?? NaN;
          if (
            canCacheTide &&
            (curFrameNum !== tideCacheFrameNumber ||
              timeDay !== tideCacheTimeDay ||
              timeSec !== tideCacheTimeSeconds)
          ) {
            tideFrameCache.clear();
            tideCacheFrameNumber = curFrameNum;
            tideCacheTimeDay = timeDay;
            tideCacheTimeSeconds = timeSec;
          }
          // Equilibrium tide varies < 0.5 mm across 0.5 deg (~55 km); bucket
          // per frame so 350 coastal tiles reuse 1-2 ephemeris evaluations.
          const tideBucketKey = canCacheTide
            ? ((Math.round(midLon * 114.6) + 2048) << 12) |
              (Math.round(midLat * 114.6) + 2048)
            : -1;
          const cachedTide = canCacheTide
            ? tideFrameCache.get(tideBucketKey)
            : undefined;
          if (cachedTide !== undefined) {
            tideHeight = cachedTide;
          } else {
            const unifiedTide = evaluateUnifiedTideMeters({
              time,
              posWC,
              lonRad: midLon,
              latRad: midLat,
              tideEnabled: true,
              tideExaggeration: tileProvider.oceanTideExaggeration,
              tideCallback: tileProvider.oceanTideCallback,
              harmonicTideModel:
                tileProvider.oceanHarmonicTideModel ??
                tileProvider.oceanTideModel,
              tideAtlas: tileProvider.oceanTideAtlas,
              creditDisplay: frameState.creditDisplay,
            });
            if (
              typeof unifiedTide === "number" &&
              Number.isFinite(unifiedTide)
            ) {
              tideHeight = unifiedTide;
            } else {
              const callback = tileProvider.oceanTideCallback;
              const harmonicModel =
                tileProvider.oceanHarmonicTideModel ??
                tileProvider.oceanTideModel;
              if (typeof callback === "function") {
                tideHeight = callback(posWC, time);
              } else if (typeof harmonicModel?.evaluateHeight === "function") {
                tideHeight = harmonicModel.evaluateHeight(time, midLon, midLat);
              } else {
                tideHeight = TideModel.equilibriumHeight(time, posWC);
              }
              if (!Number.isFinite(tideHeight)) {
                tideHeight = 0.0;
              }
              const exag = tileProvider.oceanTideExaggeration;
              tideHeight *= Number.isFinite(exag) ? exag : 1.0;
            }
            if (canCacheTide) {
              tideFrameCache.set(tideBucketKey, tideHeight);
            }
          }
        }
      }
    }
    const pressure = tileProvider.oceanMeanSeaLevelPressure;
    if (typeof pressure === "number" && Number.isFinite(pressure)) {
      const surge = (1013.25 - pressure) * 0.01;
      tideHeight += surge;
    }
  }
  data[OCEAN_TIDE_HEIGHT_OFFSET] = tideHeight;

  // Ground metres per unit of tile UV, the input a GROUND-METRE stroke width
  // is measured against. Read from the tile's own baked `VectorTileData`, the
  // same object and the same field WebGL copies into `u_vectorMetersPerUv`
  // (`GlobeSurfaceTileProviderRendering.js`), so the backends cannot disagree
  // about the tile metric. `data` was zero-filled at entry, so a tile with no
  // vector data leaves this at (0, 0) — which the shader reads as "no usable
  // metric" and answers with the pixel arm rather than an infinite scale.
  const metersPerUv = vectorTileMetersPerUv(surfaceTile.vectorData);
  if (metersPerUv !== undefined) {
    data[VECTOR_METERS_PER_UV_OFFSET] = metersPerUv.x;
    data[VECTOR_METERS_PER_UV_OFFSET + 1] = metersPerUv.y;
  }

  const tileBufferSize = Math.max(TILE_UNIFORM_BYTES, 256);
  const slotWriter = host._tileUniformSlotPool?.writeTileSlot;
  if (
    slotKey &&
    host._tileUniformSlotPoolActive === true &&
    typeof slotWriter === "function"
  ) {
    const slice = host._tileUniformSlotPool!.writeTileSlot!(
      slotKey,
      data,
      tileBufferSize,
    );
    if (slice && slice.buffer) {
      return slice;
    }
  }
  return writeUniformSlice(
    device,
    frameState,
    data,
    tileBufferSize,
    "Terrain tile UB",
  );
}
