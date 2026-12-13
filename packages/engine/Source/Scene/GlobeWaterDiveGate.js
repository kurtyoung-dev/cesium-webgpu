import {
  Cartesian3,
  Cartographic,
  defined,
  VerticalExaggeration,
} from "@cesium/core";
import GeoidUndulationGrid from "../Core/GeoidUndulationGrid.js";
import TideModel from "../Core/TideModel.js";
import VerticalDatum from "../Core/VerticalDatum.js";
import {
  evaluateUnifiedTideMeters,
  sampleTideAtlasWithCachedPhasors,
} from "./OceanTideAtlasHelper.js";

/**
 * Half-width, in metres, of the fallback ellipsoidal height band covering the
 * global EGM2008 geoid range (roughly -107 m to +86 m) when neither a rendered
 * tile water mask nor an enabled FFT ocean datum is active, or while the
 * coarse EGM2008 undulation grid is still loading asynchronously.
 *
 * @type {number}
 * @private
 */
export const SEA_LEVEL_SURFACE_TOLERANCE_METERS = 110.0;

/**
 * Vertical entry tolerance (metres) around local sea level (`geoidN + tide`)
 * required to initiate a water-surface camera dive over ocean water. It applies
 * at every check while no dive is in progress, whatever earlier checks returned.
 *
 * @type {number}
 * @private
 */
export const DIVE_SURFACE_ENTER_BAND_METERS = 15.0;

/**
 * Wider vertical exit tolerance (metres) around local sea level (`geoidN + tide`)
 * once a water dive is already active (a positive dive depth, or the camera
 * below local sea level), providing hysteresis against terrain-tile LOD height
 * stepping and wave motion so an active dive does not chatter.
 *
 * @type {number}
 * @private
 */
export const DIVE_SURFACE_EXIT_BAND_METERS = 25.0;

const scratchDiveCameraCartesian = new Cartesian3();
const scratchDiveSurfaceCartographic = new Cartographic();

/**
 * Returns true when a 4-bit hydrography type code identifies an inland lake,
 * reservoir, hypersaline basin, wetland, estuary, or river channel.
 *
 * Codes:
 * - `0`: open ocean / coastal shelf (sea-level datum)
 * - `1`: alpine / oligotrophic lake
 * - `2`: freshwater lake
 * - `3`: tectonic rift lake / deep reservoir
 * - `4`: hypersaline lake (e.g. Dead Sea, Great Salt Lake)
 * - `5`: dry playa / salt pan (excluded — non-diveable evaporite flat)
 * - `6`: wetland / marsh
 * - `7`: estuary / river mouth
 * - `8`: marine coral reef (sea-level datum)
 * - `9`: river channel
 *
 * @param {number} hydroTypeCode 4-bit hydrography classification (`0..15`).
 * @returns {boolean}
 * @private
 */
function isHydroInlandWaterCode(hydroTypeCode) {
  return (
    hydroTypeCode === 1 ||
    hydroTypeCode === 2 ||
    hydroTypeCode === 3 ||
    hydroTypeCode === 4 ||
    hydroTypeCode === 6 ||
    hydroTypeCode === 7 ||
    hydroTypeCode === 9
  );
}

/**
 * Whether a tile's rectangle contains a longitude and latitude, including a
 * rectangle that crosses the antimeridian (`east < west`).
 *
 * @param {QuadtreeTile|object|undefined} tile Tile or mock with a `rectangle`.
 * @param {number} lon Longitude in radians.
 * @param {number} lat Latitude in radians.
 * @returns {boolean}
 * @private
 */
function tileContains(tile, lon, lat) {
  const rect = tile?.rectangle;
  if (!defined(rect)) {
    return false;
  }
  const lonInside =
    rect.west <= rect.east
      ? lon >= rect.west && lon <= rect.east
      : lon >= rect.west || lon <= rect.east;
  return lonInside && lat >= rect.south && lat <= rect.north;
}

/**
 * Samples the water mask of the tile {@link Globe#getHeight} reads the
 * terrain height under `cameraCarto` from (the deepest tile with a rendered
 * mesh on the camera's quadtree path, drawn this frame or culled, given by the
 * globe's `_getHeightTile`), or, only when the globe has no such tile, of the
 * finest drawn tile covering the camera, to determine whether the camera is
 * over water or dry land, accounting for ancestor
 * `waterMaskTranslationAndScale` UV remapping and source-row V inversion on
 * upsampled child tiles.
 *
 * @param {Globe|object|undefined} globe Owning globe instance or mock.
 * @param {Cartographic|undefined} cameraCarto Camera cartographic position.
 * @returns {object|undefined} Sampled tile water classification state, or `undefined` when no rendered tile covers the camera.
 * @private
 */
export function sampleRenderedTileWaterAtCamera(globe, cameraCarto) {
  if (!defined(cameraCarto)) {
    return undefined;
  }
  const lon = cameraCarto.longitude;
  const lat = cameraCarto.latitude;
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) {
    return undefined;
  }

  // The tile the terrain height under the camera is read from decides wherever
  // the globe has one, at every level and on every tile edge, so the mask and
  // the height always describe the same tile. The drawn tiles cover what the
  // camera looks at, which for a camera pitched forward excludes the ground
  // beneath it; they decide only when the globe has no such tile.
  const heightTile = globe?._getHeightTile?.(cameraCarto);
  const tiles = globe?._renderedSurfaceTiles;
  const hasDrawnTiles = Array.isArray(tiles) && tiles.length > 0;
  let bestTile;
  if (defined(heightTile)) {
    bestTile = heightTile;
  } else if (hasDrawnTiles) {
    let bestLevel = -1;
    for (let i = 0; i < tiles.length; i++) {
      const tile = tiles[i];
      if (tileContains(tile, lon, lat)) {
        const lvl = tile.level ?? 0;
        if (lvl >= bestLevel) {
          bestLevel = lvl;
          bestTile = tile;
        }
      }
    }
  }

  if (!defined(bestTile)) {
    return hasDrawnTiles ? { evaluated: false, hasWater: false } : undefined;
  }
  if (!defined(bestTile.data)) {
    return { evaluated: false, hasWater: false };
  }

  const surfaceTile = bestTile.data;
  const tex = surfaceTile.waterMaskTexture;
  const texSource = tex?._webgpuSource;
  const fromProvider =
    surfaceTile._waterMaskFromProvider ??
    (!defined(surfaceTile.terrainData?.waterMask) &&
      (defined(surfaceTile._generatedWaterMask) ||
        Boolean(texSource?.waterProviderMask)));

  let mask;
  if (
    texSource?.arrayBufferView instanceof Uint8Array ||
    texSource?.arrayBufferView instanceof Uint8ClampedArray
  ) {
    mask = texSource.arrayBufferView;
  } else {
    const directMask =
      surfaceTile._generatedWaterMask ?? surfaceTile.terrainData?.waterMask;
    if (
      directMask instanceof Uint8Array ||
      directMask instanceof Uint8ClampedArray
    ) {
      mask = directMask;
    }
  }

  if (!defined(mask)) {
    if (defined(tex)) {
      if (
        typeof ImageBitmap !== "undefined" &&
        texSource instanceof ImageBitmap
      ) {
        return { evaluated: false, hasWater: false };
      }
      return {
        evaluated: true,
        hasWater: true,
        maskValue: 255,
        hasHydroRgba: false,
        hydroTypeCode: 0,
        hasOceanWater: undefined,
        fromProvider,
      };
    }
    if (surfaceTile._waterMaskEvaluated) {
      return {
        evaluated: true,
        hasWater: false,
        maskValue: 0,
        hasHydroRgba: false,
        hydroTypeCode: 0,
        hasOceanWater: undefined,
        fromProvider,
      };
    }
    return { evaluated: false, hasWater: false };
  }

  const rgba = texSource?.rgbaArrayBufferView ?? mask._rgbaHydroData;
  const hasOceanWater =
    mask._hasOceanWater ?? surfaceTile._generatedWaterMask?._hasOceanWater;

  if (mask.length === 1 && !defined(rgba)) {
    const v0 = mask[0];
    return {
      evaluated: true,
      hasWater: v0 !== 0,
      maskValue: v0,
      hasHydroRgba: false,
      hydroTypeCode: 0,
      hasOceanWater,
      fromProvider,
    };
  }

  const rect = bestTile.rectangle;
  const spanLon =
    rect.west <= rect.east
      ? Math.max(rect.east - rect.west, 1e-12)
      : Math.max(rect.east + Math.PI * 2.0 - rect.west, 1e-12);
  const relLon =
    rect.west <= rect.east || lon >= rect.west
      ? lon - rect.west
      : lon + Math.PI * 2.0 - rect.west;
  const spanLat = Math.max(rect.north - rect.south, 1e-12);
  const uTile = Math.min(Math.max(relLon / spanLon, 0.0), 1.0);
  const vSouthTile = Math.min(Math.max((lat - rect.south) / spanLat, 0.0), 1.0);

  // Match GlobeSurfaceTile._computeWaterMaskTranslationAndScale and both
  // GlobeFS.glsl / GlobeTerrain.wgsl: translation and scale operate in
  // south-origin V, followed by `vNorth = 1.0 - vSouth` to index north-row-0
  // water-mask buffers.
  const ts = surfaceTile.waterMaskTranslationAndScale;
  const u = defined(ts)
    ? Math.min(Math.max(ts.x + uTile * ts.z, 0.0), 1.0)
    : uTile;
  const vSouth = defined(ts)
    ? Math.min(Math.max(ts.y + vSouthTile * ts.w, 0.0), 1.0)
    : vSouthTile;
  const vNorth = 1.0 - vSouth;

  const size =
    texSource?.width ??
    Math.max(
      1,
      Math.round(Math.sqrt(defined(rgba) ? rgba.length / 4 : mask.length)),
    );
  const col = Math.min(size - 1, Math.max(0, Math.floor(u * size)));
  const row = Math.min(size - 1, Math.max(0, Math.floor(vNorth * size)));
  const texelIndex = row * size + col;
  const maskValue = mask[texelIndex] ?? 0;

  let hasHydroRgba = false;
  let hydroTypeCode = 0;
  if (defined(rgba) && rgba.length >= (texelIndex + 1) * 4) {
    const alpha = rgba[texelIndex * 4 + 3];
    hasHydroRgba = alpha > 0 && alpha < 252;
    hydroTypeCode = rgba[texelIndex * 4 + 1] & 0x0f;
  }

  return {
    evaluated: true,
    hasWater: maskValue >= 64,
    maskValue,
    hasHydroRgba,
    hydroTypeCode,
    hasOceanWater,
    fromProvider,
  };
}

/**
 * Evaluates the equilibrium or custom tide offset at `cameraCarto` without
 * allocating per frame or instantiating the lazy {@link GlobeWaterOcean}
 * sub-facade when absent.
 *
 * @param {GlobeWater} waterFacade Owning water facade.
 * @param {Scene|undefined} scene Owning scene.
 * @param {Cartographic|undefined} cameraCarto Camera cartographic position.
 * @returns {number} Tide offset in metres.
 * @private
 */
function evaluateTideOffsetAtCamera(waterFacade, scene, cameraCarto) {
  const ocean = waterFacade._ocean;
  const tideEnabled = defined(ocean) ? ocean.tideEnabled : true;
  if (!tideEnabled || !defined(cameraCarto) || !defined(scene)) {
    return 0.0;
  }
  const time =
    ocean?.simulationEpoch ??
    scene.frameState?.time ??
    scene.clock?.currentTime;
  const ellipsoid = waterFacade._globe?.ellipsoid ?? scene.globe?.ellipsoid;
  if (!defined(time) || !defined(ellipsoid)) {
    return 0.0;
  }
  scratchDiveSurfaceCartographic.longitude = cameraCarto.longitude;
  scratchDiveSurfaceCartographic.latitude = cameraCarto.latitude;
  scratchDiveSurfaceCartographic.height = 0.0;
  const posWC = ellipsoid.cartographicToCartesian(
    scratchDiveSurfaceCartographic,
    scratchDiveCameraCartesian,
  );
  const exag = defined(ocean) ? ocean.tideExaggeration : 1.0;
  const unified = evaluateUnifiedTideMeters({
    time,
    posWC,
    lonRad: cameraCarto.longitude,
    latRad: cameraCarto.latitude,
    ellipsoid,
    tideEnabled,
    tideExaggeration: exag,
    tideCallback: ocean?.tideCallback,
    harmonicTideModel: ocean?.harmonicTideModel,
    tideAtlas: ocean?.tideAtlas,
    creditDisplay: scene.frameState?.creditDisplay,
  });
  if (typeof unified === "number" && Number.isFinite(unified)) {
    return unified;
  }
  const tideCallback = ocean?.tideCallback;
  const harmonicModel = ocean?.harmonicTideModel;
  let rawTide;
  if (typeof tideCallback === "function") {
    rawTide = Number(tideCallback(posWC, time));
  } else if (typeof harmonicModel?.evaluateHeight === "function") {
    rawTide = Number(
      harmonicModel.evaluateHeight(
        time,
        cameraCarto.longitude,
        cameraCarto.latitude,
      ),
    );
  } else {
    const atlasHeight = defined(ocean?.tideAtlas)
      ? sampleTideAtlasWithCachedPhasors(
          ocean.tideAtlas,
          time,
          cameraCarto.longitude,
          cameraCarto.latitude,
          scene.frameState?.creditDisplay,
        )
      : undefined;
    rawTide =
      typeof atlasHeight === "number" && Number.isFinite(atlasHeight)
        ? atlasHeight
        : TideModel.equilibriumHeight(time, posWC);
  }
  if (!Number.isFinite(rawTide)) {
    return 0.0;
  }
  return rawTide * (Number.isFinite(exag) ? exag : 1.0);
}

/**
 * Whether a water dive is in progress when the gate runs: the dive depth is
 * positive (the wheel-zoom dive counts it, or the application set
 * {@link GlobeWater#diveDepthMeters}), or the camera itself is below local sea
 * level. Both read the current camera and facade state only, so the answer
 * never depends on what an earlier check returned.
 *
 * @param {GlobeWater} waterFacade Owning water facade.
 * @param {Cartographic|undefined} cameraCarto Camera cartographic position.
 * @param {number} localSeaLevel Local sea level (`geoidN + tide`), metres above
 *   the ellipsoid.
 * @returns {boolean}
 * @private
 */
function isDiveInProgress(waterFacade, cameraCarto, localSeaLevel) {
  if (waterFacade._diveDepthMeters > 0.0) {
    return true;
  }
  const cameraHeight = cameraCarto?.height;
  return Number.isFinite(cameraHeight) && cameraHeight < localSeaLevel;
}

/**
 * Evaluates the resolved local sea-surface elevation (`geoidN + tide + surge`,
 * composed with `scene.verticalExaggeration`) at `cameraCarto`, or `undefined`
 * when a required EGM2008 geoid grid is not yet loaded.
 *
 * @param {GlobeWater} waterFacade Owning water facade.
 * @param {Scene|undefined} scene Owning scene.
 * @param {Cartographic|undefined} cameraCarto Camera cartographic position.
 * @returns {number|undefined}
 * @private
 */
export function evaluateLocalSeaLevelAtCamera(waterFacade, scene, cameraCarto) {
  const globe = waterFacade._globe;
  const rawDatum = defined(waterFacade._ocean)
    ? waterFacade._ocean.verticalDatum
    : VerticalDatum.AUTO;
  const resolvedDatum = VerticalDatum.resolve(rawDatum, globe?.terrainProvider);
  const geoidGrid = GeoidUndulationGrid.getEgm2008();

  let geoidMeters;
  if (
    resolvedDatum === VerticalDatum.GEOID &&
    defined(geoidGrid) &&
    defined(cameraCarto)
  ) {
    const sampled = geoidGrid.sample(
      cameraCarto.longitude,
      cameraCarto.latitude,
    );
    if (Number.isFinite(sampled)) {
      geoidMeters = sampled;
    }
  } else if (resolvedDatum === VerticalDatum.ELLIPSOID) {
    geoidMeters = 0.0;
  }

  if (!defined(geoidMeters)) {
    return undefined;
  }

  const baseSeaLevel =
    geoidMeters + evaluateTideOffsetAtCamera(waterFacade, scene, cameraCarto);
  const pressure = waterFacade._ocean?.meanSeaLevelPressure;
  const surgeMeters =
    typeof pressure === "number" && Number.isFinite(pressure)
      ? (1013.25 - pressure) * 0.01
      : 0.0;
  let localSeaLevel = baseSeaLevel + surgeMeters;

  const rawScale =
    scene?.verticalExaggeration ?? scene?.frameState?.verticalExaggeration;
  const rawRelative =
    scene?.verticalExaggerationRelativeHeight ??
    scene?.frameState?.verticalExaggerationRelativeHeight;
  const scale =
    typeof rawScale === "number" && Number.isFinite(rawScale) ? rawScale : 1.0;
  const relative =
    typeof rawRelative === "number" && Number.isFinite(rawRelative)
      ? rawRelative
      : 0.0;
  if (scale !== 1.0) {
    const exaggerated = VerticalExaggeration.getHeight(
      localSeaLevel,
      scale,
      relative,
    );
    if (typeof exaggerated === "number" && Number.isFinite(exaggerated)) {
      localSeaLevel = exaggerated;
    }
  }
  return localSeaLevel;
}

/**
 * Evaluates whether `globeHeight` lies within the local sea-level hysteresis
 * band (`geoidN + tide +- band`, the enter band unless a dive is in
 * progress), falling back to `+-110 m` only while a required EGM2008 geoid grid
 * is still loading asynchronously.
 *
 * @param {GlobeWater} waterFacade Owning water facade.
 * @param {number} globeHeight Terrain surface height above ellipsoid (metres).
 * @param {Cartographic|undefined} cameraCarto Camera cartographic position.
 * @returns {boolean}
 * @private
 */
function isWithinLocalSeaLevelBand(waterFacade, globeHeight, cameraCarto) {
  const scene = waterFacade._scene;
  const globe = waterFacade._globe;

  const localSeaLevel = evaluateLocalSeaLevelAtCamera(
    waterFacade,
    scene,
    cameraCarto,
  );
  if (defined(localSeaLevel)) {
    const band = isDiveInProgress(waterFacade, cameraCarto, localSeaLevel)
      ? DIVE_SURFACE_EXIT_BAND_METERS
      : DIVE_SURFACE_ENTER_BAND_METERS;
    return Math.abs(globeHeight - localSeaLevel) <= band;
  }

  const rawDatum = defined(waterFacade._ocean)
    ? waterFacade._ocean.verticalDatum
    : VerticalDatum.AUTO;
  const resolvedDatum = VerticalDatum.resolve(rawDatum, globe?.terrainProvider);
  if (
    resolvedDatum === VerticalDatum.GEOID &&
    !waterFacade._geoidLoadRequested &&
    typeof GeoidUndulationGrid.loadEgm2008Async === "function"
  ) {
    waterFacade._geoidLoadRequested = true;
    GeoidUndulationGrid.loadEgm2008Async();
  }

  return Math.abs(globeHeight) <= SEA_LEVEL_SURFACE_TOLERANCE_METERS;
}

/**
 * Evaluates whether the camera may dive below the water surface at a terrain
 * surface height `globeHeight` (metres above the ellipsoid).
 *
 * Rules:
 * 1. Returns `false` whenever `disableWaterCollision` is `false` or
 *    `globeHeight` is non-finite.
 * 2. The water mask read is that of the tile {@link Globe#getHeight} reads the
 *    terrain height under the camera from (the deepest tile with a rendered
 *    mesh on the camera's quadtree path, whether or not this frame drew it);
 *    only when the globe has no such tile, that of the finest drawn tile
 *    covering the camera. When that mask is evaluated and the camera's texel
 *    is dry land (`!tileSample.hasWater`), always returns `false` (preventing
 *    sub-terrain dives in sub-sea-level dry basins such as Death Valley or
 *    polders).
 * 3. When no tile mask under the camera has been evaluated (no tile, or its
 *    mask is still pending; `!tileSample.evaluated`):
 *    - If the FFT ocean surface is enabled (`ocean.enabled === true`), checks
 *      the local sea-level datum (`geoidN + tide`) within hysteresis.
 *    - Otherwise preserves the mask-less `|globeHeight| <= 110 m` sea-level
 *      tolerance band.
 * 4. When the camera texel is water (`tileSample.hasWater`):
 *    - Allows elevated or depressed inland water bodies only on explicit
 *      inland evidence: classified hydrography codes (`1, 2, 3, 4, 6, 7, 9`,
 *      excluding `5` playa and `8` reef), an inland-only provider
 *      (`hasOceanWater === false`), or a terrain-supplied water mask
 *      (`!fromProvider`, e.g. Cesium World Terrain) within `|globeHeight| <= 110 m`.
 *    - Otherwise requires `globeHeight` to match local sea level
 *      (`geoidN + tide`) within the `15 m` enter / `25 m` exit hysteresis band,
 *      refusing coastal cliffs and fjord walls that fall inside a coarse
 *      ocean water texel. The `25 m` band applies only while a dive is in
 *      progress (a positive dive depth, or the camera below local sea level);
 *      otherwise every check uses the `15 m` band.
 * 5. The result depends only on the current camera, facade and tile state, so
 *    the same place and state give the same answer however the camera got
 *    there.
 *
 * @param {GlobeWater} waterFacade Owning water facade.
 * @param {number|undefined} globeHeight Terrain height under camera (metres).
 * @returns {boolean}
 * @private
 */
export function evaluateDiveAtSurfaceHeight(waterFacade, globeHeight) {
  if (
    waterFacade._disableWaterCollision !== true ||
    !Number.isFinite(globeHeight)
  ) {
    return false;
  }

  const scene = waterFacade._scene;
  const globe = waterFacade._globe;
  const cameraCarto = scene?.camera?.positionCartographic;
  const tileSample = sampleRenderedTileWaterAtCamera(globe, cameraCarto);

  if (defined(tileSample) && tileSample.evaluated && !tileSample.hasWater) {
    return false;
  }

  if (!defined(tileSample) || !tileSample.evaluated) {
    return waterFacade._ocean?._enabled === true
      ? isWithinLocalSeaLevelBand(waterFacade, globeHeight, cameraCarto)
      : Math.abs(globeHeight) <= SEA_LEVEL_SURFACE_TOLERANCE_METERS;
  }

  const isHydroInland =
    tileSample.hasHydroRgba === true &&
    isHydroInlandWaterCode(tileSample.hydroTypeCode);
  const isInlandOnlyProvider = tileSample.hasOceanWater === false;
  const isTerrainMaskInBand =
    tileSample.fromProvider === false &&
    Math.abs(globeHeight) <= SEA_LEVEL_SURFACE_TOLERANCE_METERS;

  if (isHydroInland || isInlandOnlyProvider || isTerrainMaskInBand) {
    return true;
  }

  return isWithinLocalSeaLevelBand(waterFacade, globeHeight, cameraCarto);
}

/**
 * Namespace default export for engine barrel compatibility (`createIndexJs`).
 * @private
 */
const GlobeWaterDiveGate = Object.freeze({
  SEA_LEVEL_SURFACE_TOLERANCE_METERS,
  DIVE_SURFACE_ENTER_BAND_METERS,
  DIVE_SURFACE_EXIT_BAND_METERS,
  sampleRenderedTileWaterAtCamera,
  evaluateLocalSeaLevelAtCamera,
  evaluateDiveAtSurfaceHeight,
});

export default GlobeWaterDiveGate;
