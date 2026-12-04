/// <reference types="@webgpu/types" />
/**
 * Per-tile uniform-buffer helper blocks of `WebGPUGlobeSurfaceTileUB`:
 *
 *   - Per-imagery-layer coordinate, color-to-alpha, cutout-rectangle, and
 *     resolved color-adjustment scalar packing (`packImageryLayerParameters`).
 *   - Throttled debug-only tile layer-count and fog diagnostic loggers
 *     (`logDebugTileLayerCount`, `logDebugTileFog`, `logDebugTileFogMissing`).
 *   - Water-mask translation/scale, cartographic limit rectangle, night-fade
 *     distances, and vertical exaggeration packing
 *     (`packTileWaterMaskClipNightFadeExaggeration`).
 *   - Fog visual density scalar, split position, HSB shift RGB channels, base
 *     `initialColor`, and antimeridian-clipped
 *     `localizedTranslucencyRectangle` packing.
 *
 * @module WebGPUGlobeSurfaceTileBlocksUB
 */

import {
  CART_LIMIT_RECT_OFFSET,
  FOG_OFFSET_OFFSET,
  FOG_VIS_DENSITY_OFFSET,
  HSB_SHIFT_OFFSET,
  INITIAL_COLOR_OFFSET,
  LOCALIZED_TRANSLUCENCY_RECT_OFFSET,
  NIGHT_FADE_IN_OFFSET,
  NIGHT_FADE_OUT_OFFSET,
  resolveImageryLayerValue,
  SPLIT_POSITION_OFFSET,
  VERT_EXAG_OFFSET,
  VERT_EXAG_REL_HEIGHT_OFFSET,
  WATER_MASK_TS_OFFSET,
} from "./WebGPUGlobeSurfaceTypes.js";
// Reuse the exact WebGL antimeridian-clip helper for the translucency
// rectangle rather than replicating the split logic here, which would drift.
// Backend-neutral pure function.
import { clipRectangleAntimeridian } from "../../Scene/GlobeSurfaceTileProviderRendering.js";

export interface TileDiagnosticsState {
  _diagLastLayerCountLogMs: number;
  _diagLastFogLogMs: number;
  _diagFogMissingLogged: boolean;
}

/**
 * Pack the per-imagery-layer geometry, `colorToAlpha`, `cutoutRectangle`, and
 * scalar/callback color-adjustment slots (`baseOffset + 0..22`) of one
 * imagery layer, the layer read from `tileImagery.readyImagery`.
 *
 * @private
 */
export function packImageryLayerParameters(
  data: Float32Array,
  baseOffset: number,
  tileImagery: CesiumTileImagery,
  layer: NonNullable<
    NonNullable<CesiumTileImagery["readyImagery"]>["imageryLayer"]
  >,
  frameState: CesiumFrameState,
  tile: { level: number; x: number; y: number; rectangle: CesiumRectangle },
): void {
  // translationAndScale (vec4) — cached value, matches the bound
  // texture's coordinate space.
  const ts = tileImagery.textureTranslationAndScale;
  if (ts) {
    data[baseOffset + 0] = ts.x;
    data[baseOffset + 1] = ts.y;
    data[baseOffset + 2] = ts.z;
    data[baseOffset + 3] = ts.w;
  } else {
    data[baseOffset + 2] = 1;
    data[baseOffset + 3] = 1;
  }

  // texCoordsRectangle (vec4) — cached value, matches the bound
  // texture's coordinate space (including the base-layer south-edge
  // fixup applied by `createTileImagerySkeletons`).
  const rect = tileImagery.textureCoordinateRectangle;
  if (rect) {
    data[baseOffset + 4] = rect.x;
    data[baseOffset + 5] = rect.y;
    data[baseOffset + 6] = rect.z;
    data[baseOffset + 7] = rect.w;
  } else {
    data[baseOffset + 6] = 1;
    data[baseOffset + 7] = 1;
  }

  // colorToAlpha (vec4: rgb + threshold). Default sentinel (.a < 0)
  // disables the effect — the shader skips the key-color compare for
  // layers with `colorToAlpha.a < 0`. Mirrors WebGL's CPU-side default
  // in GlobeSurfaceTileProviderRendering.js where `colorToAlpha.w = -1`
  // when `imageryLayer.colorToAlpha` is undefined.
  const cta = (
    layer as unknown as {
      colorToAlpha?: { red: number; green: number; blue: number };
      colorToAlphaThreshold?: number;
    }
  ).colorToAlpha;
  const ctaThreshold = (layer as unknown as { colorToAlphaThreshold?: number })
    .colorToAlphaThreshold;
  if (cta && typeof ctaThreshold === "number" && ctaThreshold > 0.0) {
    data[baseOffset + 8] = cta.red ?? 0;
    data[baseOffset + 9] = cta.green ?? 0;
    data[baseOffset + 10] = cta.blue ?? 0;
    data[baseOffset + 11] = ctaThreshold;
  } else {
    // Disable: threshold < 0 is the WebGL convention.
    data[baseOffset + 8] = 0;
    data[baseOffset + 9] = 0;
    data[baseOffset + 10] = 0;
    data[baseOffset + 11] = -1.0;
  }

  // cutoutRectangle (vec4 in tile-UV space). Packed as
  // (west_uv, south_uv, east_uv, north_uv) — see WebGL CPU code in
  // GlobeSurfaceTileProviderRendering.js. When `imageryLayer.cutoutRectangle`
  // is undefined the WebGL path writes Cartesian4.ZERO which the shader
  // detects as "zero area → disabled".
  const cutoutRect = (
    layer as unknown as {
      cutoutRectangle?: {
        west: number;
        south: number;
        east: number;
        north: number;
      };
    }
  ).cutoutRectangle;
  if (cutoutRect && tile.rectangle) {
    const tw = tile.rectangle.width || 1.0;
    const th = tile.rectangle.height || 1.0;
    const invW = 1.0 / tw;
    const invH = 1.0 / th;
    // Convert from cartographic radians to tile-UV [0..1].
    data[baseOffset + 12] = (cutoutRect.west - tile.rectangle.west) * invW;
    data[baseOffset + 13] = (cutoutRect.south - tile.rectangle.south) * invH;
    data[baseOffset + 14] = (cutoutRect.east - tile.rectangle.west) * invW;
    data[baseOffset + 15] = (cutoutRect.north - tile.rectangle.south) * invH;
  } else {
    data[baseOffset + 12] = 0;
    data[baseOffset + 13] = 0;
    data[baseOffset + 14] = 0;
    data[baseOffset + 15] = 0;
  }

  // Several of these properties are documented as scalar-OR-callback
  // (ImageryLayer JSDoc). Writing a Function into a Float32Array yields
  // NaN, which propagates through the imagery blend and makes the entire
  // layer disappear. Resolve callbacks against the tile rectangle so
  // dynamic-alpha use cases (hover-fade, time-of-day fade) work on WebGPU.
  data[baseOffset + 16] = resolveImageryLayerValue(
    layer.alpha,
    1.0,
    frameState,
    layer,
    tile,
  );
  data[baseOffset + 17] = resolveImageryLayerValue(
    layer.brightness,
    1.0,
    frameState,
    layer,
    tile,
  );
  data[baseOffset + 18] = resolveImageryLayerValue(
    layer.contrast,
    1.0,
    frameState,
    layer,
    tile,
  );
  data[baseOffset + 19] = resolveImageryLayerValue(
    layer.saturation,
    1.0,
    frameState,
    layer,
    tile,
  );

  // Per-layer scalars: hue (radians), oneOverGamma (pre-divided so the
  // shader avoids a divide), split (-1/0/+1 from the SplitDirection enum),
  // and a trailing pad that keeps the layer struct 16-byte aligned for the
  // WGSL uniform-address-space rules.
  const hueResolved = resolveImageryLayerValue(
    (layer as unknown as { hue?: unknown }).hue,
    0.0,
    frameState,
    layer,
    tile,
  );
  const gammaResolved = resolveImageryLayerValue(
    (layer as unknown as { gamma?: unknown }).gamma,
    1.0,
    frameState,
    layer,
    tile,
  );
  const splitResolved = resolveImageryLayerValue(
    (layer as unknown as { splitDirection?: unknown }).splitDirection,
    0.0,
    frameState,
    layer,
    tile,
  );
  data[baseOffset + 20] = hueResolved;
  // Guard against 1/0 if a caller sets gamma=0; the shader skips the
  // pow when |oneOverGamma - 1| < 1e-4 so default fast-path is free.
  data[baseOffset + 21] = gammaResolved !== 0 ? 1.0 / gammaResolved : 1.0;
  data[baseOffset + 22] = splitResolved;
}

/**
 * Throttled (1/sec) debug logger for tile imagery `layerCount`.
 *
 * @private
 */
export function logDebugTileLayerCount(
  host: TileDiagnosticsState,
  surfaceTile: CesiumGlobeSurfaceTile,
  tile: { level: number; x: number; y: number; rectangle: CesiumRectangle },
  passLayers: CesiumTileImagery[],
  layerCount: number,
  isSubsequentPass: boolean,
): void {
  //>>includeStart('debug', pragmas.debug);
  // Logs every frame, throttled to 1/sec, even when layerCount is 0 — that is
  // exactly the failure mode this catches. It fires independently of the
  // shared `_diagShouldLog` counter so center3D logging cannot starve it.

  const nowMs3 =
    typeof performance !== "undefined" ? performance.now() : Date.now();
  if (
    host._diagLastLayerCountLogMs === undefined ||
    nowMs3 - host._diagLastLayerCountLogMs >= 1000
  ) {
    host._diagLastLayerCountLogMs = nowMs3;
    const readyCount = passLayers.filter(
      (l: CesiumTileImagery) => l?.readyImagery?.imageryLayer,
    ).length;
    const level = tile?.level ?? -1;
    const tileImageryCount = surfaceTile.imagery?.length ?? -1;
    console.log(
      `[WebGPU:GlobeTile] LAYERS tile=${level}_${tile?.x}_${tile?.y} ` +
        `layerCount=${layerCount} passLayersLen=${passLayers.length} ` +
        `readyInPass=${readyCount} surfaceTileImagery=${tileImageryCount} ` +
        `isSubsequentPass=${isSubsequentPass}`,
    );
  }
  //>>includeEnd('debug');
}

/**
 * Throttled (1/sec) debug logger for per-tile fog parameters.
 *
 * @private
 */
export function logDebugTileFog(
  host: TileDiagnosticsState,
  data: Float32Array,
  frameState: CesiumFrameState,
  density: number,
  fogEnabled: boolean,
): void {
  //>>includeStart('debug', pragmas.debug);
  // A throttle independent of the tile-center3D log, so fog state stays
  // visible at camera-altitude transitions. Logs once per second regardless
  // of what other diagnostics are firing.
  const nowMs =
    typeof performance !== "undefined" ? performance.now() : Date.now();

  if (
    host._diagLastFogLogMs === undefined ||
    nowMs - host._diagLastFogLogMs >= 1000
  ) {
    host._diagLastFogLogMs = nowMs;
    const cameraHeight = frameState.camera?.positionCartographic?.height ?? -1;
    console.log(
      `[WebGPU:GlobeTile] fog density=${density.toExponential(3)} ` +
        `rawDensity=${(frameState.fog.density ?? 0).toExponential(3)} ` +
        `offset=${(data[FOG_OFFSET_OFFSET] ?? 0).toExponential(3)} ` +
        `minBrightness=${(frameState.fog.minimumBrightness ?? 0.03).toFixed(3)} ` +
        `enabled=${frameState.fog.enabled} gated=${fogEnabled} ` +
        `cameraHeight=${(cameraHeight / 1000).toFixed(0)}km`,
    );
  }
  //>>includeEnd('debug');
}

/**
 * One-shot debug error when `frameState.fog` is missing on the render path.
 *
 * @private
 */
export function logDebugTileFogMissing(host: TileDiagnosticsState): void {
  //>>includeStart('debug', pragmas.debug);
  // Fires once. `frameState.fog` missing entirely means Scene.fog.update()
  // never ran for this frame, which leaves the density at whatever it was
  // last set to with no zeroing path — the globe then renders black at
  // orbit.

  if (!host._diagFogMissingLogged) {
    host._diagFogMissingLogged = true;
    console.error(
      `[WebGPU:GlobeTile] frameState.fog is UNDEFINED — ` +
        `Scene.fog.update() probably not running for this render path. ` +
        `Fog density will be stale from initialization.`,
    );
  }
  //>>includeEnd('debug');
}

/**
 * Pack `waterMaskTranslationAndScale`, `cartographicLimitRectangle`,
 * `nightFadeOutDistance` / `nightFadeInDistance`, and `verticalExaggeration`
 * scalars.
 *
 * @private
 */
export function packTileWaterMaskClipNightFadeExaggeration(
  data: Float32Array,
  surfaceTile: CesiumGlobeSurfaceTile,
  tileProvider: CesiumGlobeTileProvider,
  frameState: CesiumFrameState,
  tile: { level: number; x: number; y: number; rectangle: CesiumRectangle },
  isSubsequentPass: boolean,
): void {
  // Water mask translation and scale (vec4).
  if (!isSubsequentPass) {
    const wmTS = surfaceTile.waterMaskTranslationAndScale;
    if (wmTS) {
      data[WATER_MASK_TS_OFFSET + 0] = wmTS.x;
      data[WATER_MASK_TS_OFFSET + 1] = wmTS.y;
      data[WATER_MASK_TS_OFFSET + 2] = wmTS.z;
      data[WATER_MASK_TS_OFFSET + 3] = wmTS.w;
    }
  }

  // Cartographic limit rectangle (vec4).
  if (tileProvider && tileProvider.cartographicLimitRectangle) {
    const limitRect = tileProvider.cartographicLimitRectangle;
    const tileRect = tile.rectangle;
    if (tileRect) {
      const invW = 1.0 / tileRect.width;
      const invH = 1.0 / tileRect.height;
      data[CART_LIMIT_RECT_OFFSET + 0] =
        (limitRect.west - tileRect.west) * invW;
      data[CART_LIMIT_RECT_OFFSET + 1] =
        (limitRect.south - tileRect.south) * invH;
      data[CART_LIMIT_RECT_OFFSET + 2] =
        (limitRect.east - tileRect.west) * invW;
      data[CART_LIMIT_RECT_OFFSET + 3] =
        (limitRect.north - tileRect.south) * invH;
    }
  } else {
    // No clipping — full tile visible
    data[CART_LIMIT_RECT_OFFSET + 2] = 1.0;
    data[CART_LIMIT_RECT_OFFSET + 3] = 1.0;
  }

  // Night fade distances (two scalars).
  if (tileProvider) {
    data[NIGHT_FADE_OUT_OFFSET] =
      tileProvider.nightFadeOutDistance ?? 10000000.0;
    data[NIGHT_FADE_IN_OFFSET] = tileProvider.nightFadeInDistance ?? 50000000.0;
  } else {
    data[NIGHT_FADE_OUT_OFFSET] = 10000000.0;
    data[NIGHT_FADE_IN_OFFSET] = 50000000.0;
  }

  // Vertical exaggeration (two scalars).
  data[VERT_EXAG_OFFSET] = frameState?.verticalExaggeration ?? 1.0;
  data[VERT_EXAG_REL_HEIGHT_OFFSET] =
    frameState?.verticalExaggerationRelativeHeight ?? 0.0;
}

/**
 * Pack `fogVisualDensityScalar` (`czm_fogVisualDensityScalar`) and
 * `splitPosition` (`czm_splitPosition` in framebuffer pixels).
 *
 * @private
 */
export function packTileFogVisualDensityAndSplit(
  data: Float32Array,
  frameState: CesiumFrameState,
): void {
  // fogVisualDensityScalar matches WebGL's `czm_fogVisualDensityScalar`
  // automatic uniform (default 0.15 from UniformState). Without it the fog
  // formula is ~6.7x stronger than WebGL at horizontal viewing angles.
  data[FOG_VIS_DENSITY_OFFSET] =
    frameState?.context?.uniformState?.fogVisualDensityScalar ?? 0.15;
  // splitPosition in framebuffer pixels, matching gl_FragCoord and
  // `czm_splitPosition`. Sourced from `frameState.splitPosition`, a 0..1
  // fraction where 0.5 is the canvas centre, times the drawing buffer width.
  const splitFrac =
    typeof frameState?.splitPosition === "number"
      ? frameState.splitPosition
      : 0.5;
  const drawWidth =
    (frameState?.context as { drawingBufferWidth?: number } | undefined)
      ?.drawingBufferWidth ?? 0;
  data[SPLIT_POSITION_OFFSET] = splitFrac * drawWidth;
}

/**
 * Pack the RGB HSB shift channels (`hueShift`, `saturationShift`,
 * `brightnessShift`) onto `HSB_SHIFT_OFFSET + 0..2`.
 *
 * @private
 */
export function packTileHsbShiftRgb(
  data: Float32Array,
  tileProvider: CesiumGlobeTileProvider,
): void {
  // HSB shift. Mirrors WebGL GlobeFS.glsl `u_hsbShift`. `Globe.update()` copies
  // `Globe.atmosphereHueShift/Saturation/Brightness` onto the tile
  // provider each frame, so tileProvider is authoritative here.
  // The shader gates the HSB round-trip on |any| > 0.001, so writing
  // zeros (the default) carries no GPU cost.
  data[HSB_SHIFT_OFFSET + 0] =
    typeof tileProvider.hueShift === "number" ? tileProvider.hueShift : 0;
  data[HSB_SHIFT_OFFSET + 1] =
    typeof tileProvider.saturationShift === "number"
      ? tileProvider.saturationShift
      : 0;
  data[HSB_SHIFT_OFFSET + 2] =
    typeof tileProvider.brightnessShift === "number"
      ? tileProvider.brightnessShift
      : 0;
}

/**
 * Pack `initialColor` (`globe.baseColor` on pass 0) and antimeridian-clipped
 * `localizedTranslucencyRectangle` in tile-UV space.
 *
 * @private
 */
export function packTileInitialColorAndTranslucencyRect(
  data: Float32Array,
  tileProvider: CesiumGlobeTileProvider,
  frameState: CesiumFrameState,
  tile: { level: number; x: number; y: number; rectangle: CesiumRectangle },
  isSubsequentPass: boolean,
): void {
  // initialColor mirrors WebGL's `u_initialColor`: `globe.baseColor` on the
  // first pass, which is the color rendered where no imagery is available, and
  // transparent black (`otherPassesInitialColor`) on subsequent multi-pass
  // imagery passes. The zeroed scratch already covers the subsequent-pass
  // case.
  if (!isSubsequentPass) {
    const baseColor = tileProvider?.baseColor;
    if (baseColor) {
      data[INITIAL_COLOR_OFFSET + 0] = baseColor.red ?? 0.0;
      data[INITIAL_COLOR_OFFSET + 1] = baseColor.green ?? 0.0;
      data[INITIAL_COLOR_OFFSET + 2] = baseColor.blue ?? 0.0;
      data[INITIAL_COLOR_OFFSET + 3] = baseColor.alpha ?? 1.0;
    } else {
      // GlobeSurfaceTileProvider's constructor default: Color(0, 0, 0.5, 1).
      data[INITIAL_COLOR_OFFSET + 2] = 0.5;
      data[INITIAL_COLOR_OFFSET + 3] = 1.0;
    }
  }

  // localizedTranslucencyRectangle mirrors WebGL's `u_translucencyRectangle`
  // packing
  // (GlobeSurfaceTileProviderRendering.js:1555-1607): antimeridian-clip
  // `globe.translucency.rectangle` against the tile rectangle, then localize
  // to tile-UV space (west, south, east, north). Only packed when the globe
  // is actually translucent — the scratch's zero default is inert because
  // the FS only reads this field inside the `camera.translucencyControl.x`
  // gate, which is closed unless `globeTranslucencyState.translucent`.
  const translucencyState = (
    frameState as
      | {
          globeTranslucencyState?: {
            translucent?: boolean;
            rectangle?: CesiumRectangle;
          };
        }
      | undefined
  )?.globeTranslucencyState;
  const translucencyRectangle = translucencyState?.rectangle;
  if (
    translucencyState?.translucent === true &&
    translucencyRectangle &&
    tile.rectangle
  ) {
    const clippedTranslucencyRectangle = clipRectangleAntimeridian(
      tile.rectangle,
      translucencyRectangle,
    ) as CesiumRectangle;
    const invW = 1.0 / tile.rectangle.width;
    const invH = 1.0 / tile.rectangle.height;
    data[LOCALIZED_TRANSLUCENCY_RECT_OFFSET + 0] =
      (clippedTranslucencyRectangle.west - tile.rectangle.west) * invW;
    data[LOCALIZED_TRANSLUCENCY_RECT_OFFSET + 1] =
      (clippedTranslucencyRectangle.south - tile.rectangle.south) * invH;
    data[LOCALIZED_TRANSLUCENCY_RECT_OFFSET + 2] =
      (clippedTranslucencyRectangle.east - tile.rectangle.west) * invW;
    data[LOCALIZED_TRANSLUCENCY_RECT_OFFSET + 3] =
      (clippedTranslucencyRectangle.north - tile.rectangle.south) * invH;
  }
}
