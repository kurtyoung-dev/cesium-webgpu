/**
 * Planetary Bathymetry & Seabed Substrate Tensor Map — unified multi-attribute
 * oceanic depth, optical clarity, and seabed substrate representation for
 * Continuous Level of Detail (CLOD).
 *
 * Encodes, packs, resamples, and decodes co-registered planetary bathymetric
 * variables into a compact GPU-ready texture (RGBA8 / RGBA16F):
 *
 *   - R = Square-root normalized ocean depth (0 to 11,000 m Challenger Deep)
 *   - G = Jerlov optical water clarity type (0=Type I, 1=IA, 2=IB, 3=II, 4=III, 5-9=Coastal 1-9)
 *   - B = Seabed substrate classification (0=Sand, 1=Silt/Mud, 2=Coral Reef, 3=Rock/Basalt, 4=Abyssal)
 *   - A = Mean tidal range envelope (0 to 16 m)
 *
 * Acts as the global Level 0 depth and optics prior, providing a plausible,
 * seamless underwater depth and Jerlov water extinction across the whole Earth.
 *
 * Provenance: this is a PROCEDURAL depth and optics prior, not survey data. The
 * bundled `globalBathymetryTensor.bin` is synthesized from coast distance, the
 * EGM2008 geoid Laplacian and reef flags; it is not derived from GEBCO, ETOPO
 * or any measured survey, and its depths are approximate (they are not suitable
 * for navigation or science). The regional "survey" patches (in
 * `BathymetryWmtsTileProvider.ts`) are hand-placed synthetic values, also not
 * measurements.
 *
 * @module Scene/BathymetryTensorMap
 */

import {
  evaluateCase2BioOpticalIOP,
  evaluateFetchLimitedWaveSpectrum,
  evaluateKelvinWakeAndBuoyancyQuery,
  evaluatePolarSeaIceAndGlacialOptics,
  evaluateUnderwaterVerticalProfile,
  evaluateWaterlineMeniscusAndWetness,
  PelagicZone,
  PolarSeaIceRegime,
  type BuoyancyAndKelvinWakeSlot,
  type Case2BioOpticalIOP,
  type Case2BioOpticalParams,
  type FetchLimitedWaveParams,
  type FetchLimitedWaveSpectrum,
  type PolarSeaIceAndGlacialOptics,
  type UnderwaterVerticalProfile,
  type UnderwaterVerticalProfileOptions,
  type WaterlineMeniscusAndWetness,
} from "./BathymetryOceanographicOptics.js";
import {
  getGlobalWmtsBathymetrySurveys,
  WMTSBathymetryTensorTileProvider,
  type WMTSBathymetryTensorTile,
  type WMTSRegionalBathymetrySurvey,
} from "./BathymetryWmtsTileProvider.js";
import {
  applyEquirectPolarLowPass,
  periodicFbmRow,
  WEATHER_MAP_TEX_HEIGHT,
  WEATHER_MAP_TEX_WIDTH,
} from "./Weather/WeatherMapSeam.js";

export {
  evaluateCase2BioOpticalIOP,
  evaluateFetchLimitedWaveSpectrum,
  evaluateKelvinWakeAndBuoyancyQuery,
  evaluatePolarSeaIceAndGlacialOptics,
  evaluateUnderwaterVerticalProfile,
  evaluateWaterlineMeniscusAndWetness,
  getGlobalWmtsBathymetrySurveys,
  PelagicZone,
  PolarSeaIceRegime,
  WMTSBathymetryTensorTileProvider,
};
export type {
  BuoyancyAndKelvinWakeSlot,
  Case2BioOpticalIOP,
  Case2BioOpticalParams,
  FetchLimitedWaveParams,
  FetchLimitedWaveSpectrum,
  PolarSeaIceAndGlacialOptics,
  UnderwaterVerticalProfile,
  UnderwaterVerticalProfileOptions,
  WaterlineMeniscusAndWetness,
  WMTSBathymetryTensorTile,
  WMTSRegionalBathymetrySurvey,
};

/** Maximum ocean depth in metres (Challenger Deep). */
export const BATHYMETRY_MAX_DEPTH_M = 11000.0;

/** Nominal continental shelf edge depth in metres. */
const BATHYMETRY_SHELF_DEPTH_M = 200.0;

/** Maximum tidal range envelope in metres for byte quantization (0 to 16 m). */
export const MAX_TIDAL_RANGE_M = 16.0;

/**
 * Standard Jerlov water classification indices.
 *
 * Types I, IA, IB, II, III represent open oceanic waters with increasing
 * phytoplankton and dissolved organic matter. Types 1 through 9 represent
 * coastal and estuarine waters with increasing sediment turbidity.
 */
export const JerlovWaterType = {
  TYPE_I: 0,
  TYPE_IA: 1,
  TYPE_IB: 2,
  TYPE_II: 3,
  TYPE_III: 4,
  COASTAL_1: 5,
  COASTAL_3: 6,
  COASTAL_5: 7,
  COASTAL_7: 8,
  COASTAL_9: 9,
} as const;

/**
 * Ocean floor substrate classifications.
 */
export const SeabedSubstrateType = {
  SAND: 0,
  SILT_MUD: 1,
  CORAL_REEF: 2,
  ROCK_BASALT: 3,
  ABYSSAL_SEDIMENT: 4,
} as const;

/** Decoded local bathymetric and seabed state at a geographic position. */
export interface DecodedBathymetryState {
  depthMeters: number;
  jerlovType: number;
  substrateType: number;
  tidalRangeMeters: number;
}

/** Packed bathymetric tensor set. */
export interface BathymetryTensorSet {
  width: number;
  height: number;
  bathymetryBytes: Uint8Array;
  sample?(longitudeRad: number, latitudeRad: number): DecodedBathymetryState;
}

let _globalBundledBathymetryTensor: BathymetryTensorSet | undefined;

/** Helper clamp function. */
function clamp(val: number, min: number, max: number): number {
  return val < min ? min : val > max ? max : val;
}

/**
 * Encodes ocean depth in metres into an 8-bit unsigned value using square-root scaling.
 * Square-root scaling allocates higher precision to shallow coastal shelves (<200 m).
 */
export function encodeDepth(depthMeters: number): number {
  const clamped = clamp(depthMeters, 0.0, BATHYMETRY_MAX_DEPTH_M);
  const norm = Math.sqrt(clamped / BATHYMETRY_MAX_DEPTH_M);
  return Math.round(norm * 255);
}

/**
 * Decodes an 8-bit unsigned red channel into physical ocean depth in metres.
 */
export function decodeDepth(r: number): number {
  const norm = clamp(r / 255.0, 0.0, 1.0);
  return norm * norm * BATHYMETRY_MAX_DEPTH_M;
}

/**
 * Encodes Jerlov water type index (0 to 9) into an 8-bit unsigned channel.
 */
export function encodeJerlovType(typeIndex: number): number {
  const clamped = clamp(typeIndex, 0, 9);
  return Math.round((clamped / 9.0) * 255);
}

/**
 * Decodes an 8-bit unsigned green channel into Jerlov water type index (0 to 9).
 */
export function decodeJerlovType(g: number): number {
  return Math.round((clamp(g, 0, 255) / 255.0) * 9.0);
}

/**
 * Encodes seabed substrate classification index (0 to 4) into an 8-bit unsigned channel.
 */
export function encodeSubstrate(substrateIndex: number): number {
  const clamped = clamp(substrateIndex, 0, 4);
  return Math.round((clamped / 4.0) * 255);
}

/**
 * Decodes an 8-bit unsigned blue channel into seabed substrate classification index (0 to 4).
 */
export function decodeSubstrate(b: number): number {
  return Math.round((clamp(b, 0, 255) / 255.0) * 4.0);
}

/**
 * Encodes mean tidal range envelope in metres (0 to 16 m) into an 8-bit unsigned channel.
 */
export function encodeTidalRange(rangeMeters: number): number {
  const norm = clamp(rangeMeters, 0.0, MAX_TIDAL_RANGE_M) / MAX_TIDAL_RANGE_M;
  return Math.round(norm * 255);
}

/**
 * Decodes an 8-bit unsigned alpha channel into mean tidal range envelope in metres.
 */
export function decodeTidalRange(a: number): number {
  return (a / 255.0) * MAX_TIDAL_RANGE_M;
}

/**
 * Samples the bathymetry tensor map at arbitrary geographic coordinates (lon, lat in radians).
 * Depth (R) and tidal range (A) are bilinearly interpolated; the categorical
 * Jerlov (G) and substrate (B) channels use the nearest texel, because averaging
 * category codes invents classes (reef 2 and abyssal 4 would blend into rock 3).
 * Ensures dateline antimeridian wrapping and polar clamping.
 */
export function sampleBathymetryTensor(
  tensors: BathymetryTensorSet,
  longitudeRad: number,
  latitudeRad: number,
): DecodedBathymetryState {
  const w = tensors.width;
  const h = tensors.height;

  // Normalized coordinates: lon [-PI, PI] -> u [0, 1], lat [-PI/2, PI/2] -> v [0, 1] (row 0 = north)
  let u = (longitudeRad + Math.PI) / (2 * Math.PI);
  u = u - Math.floor(u); // Wrap antimeridian
  const v = clamp((Math.PI / 2 - latitudeRad) / Math.PI, 0.0, 1.0);

  // Texel coordinates
  const fx = u * w - 0.5;
  const fy = clamp(v * h - 0.5, 0.0, h - 1.0);
  const x0 = ((Math.floor(fx) % w) + w) % w;
  const x1 = (x0 + 1) % w;
  const y0 = Math.floor(fy);
  const y1 = Math.min(y0 + 1, h - 1);

  const wx = fx - Math.floor(fx);
  const wy = fy - y0;

  const i00 = (y0 * w + x0) * 4;
  const i10 = (y0 * w + x1) * 4;
  const i01 = (y1 * w + x0) * 4;
  const i11 = (y1 * w + x1) * 4;

  const buf = tensors.bathymetryBytes;
  function sampleChannel(offset: number): number {
    const v00 = buf[i00 + offset];
    const v10 = buf[i10 + offset];
    const v01 = buf[i01 + offset];
    const v11 = buf[i11 + offset];
    const top = v00 * (1 - wx) + v10 * wx;
    const bot = v01 * (1 - wx) + v11 * wx;
    return top * (1 - wy) + bot * wy;
  }

  const nearest = wy >= 0.5 ? (wx >= 0.5 ? i11 : i01) : wx >= 0.5 ? i10 : i00;
  const r = sampleChannel(0);
  const g = buf[nearest + 1];
  const b = buf[nearest + 2];
  const a = sampleChannel(3);

  return {
    depthMeters: decodeDepth(r),
    jerlovType: decodeJerlovType(g),
    substrateType: decodeSubstrate(b),
    tidalRangeMeters: decodeTidalRange(a),
  };
}

/**
 * Continuous Level of Detail (CLOD) blend between the coarse global procedural
 * prior and a higher-detail regional state (a synthetic patch today).
 *
 * @param baseState Global coarse procedural bathymetric state.
 * @param highDetailState Regional higher-detail state.
 * @param blendFactor 0.0 = full base raster, 1.0 = full high-detail state.
 */
export function blendBathymetryLOD(
  baseState: DecodedBathymetryState,
  highDetailState: DecodedBathymetryState,
  blendFactor: number,
): DecodedBathymetryState {
  const alpha = clamp(blendFactor, 0.0, 1.0);
  const beta = 1.0 - alpha;

  return {
    depthMeters:
      baseState.depthMeters * beta + highDetailState.depthMeters * alpha,
    jerlovType: Math.round(
      baseState.jerlovType * beta + highDetailState.jerlovType * alpha,
    ),
    substrateType:
      alpha > 0.5 ? highDetailState.substrateType : baseState.substrateType,
    tidalRangeMeters:
      baseState.tidalRangeMeters * beta +
      highDetailState.tidalRangeMeters * alpha,
  };
}

interface HydrographicBasinEnvelope {
  lon: number;
  lat: number;
  lonScale: number;
  latScale: number;
  innerRadius: number;
  outerRadius: number;
  depthM: number;
  jerlov: number;
  substrate: number;
  threshold: number;
  tidalOverride?: number;
  extraCenters?: ReadonlyArray<readonly [number, number]>;
}

let _cachedHydrographicBasinEnvelopes:
  ReadonlyArray<HydrographicBasinEnvelope> | undefined;

function createBasinEnvelope(
  lon: number,
  lat: number,
  lonScale: number,
  latScale: number,
  innerRadius: number,
  outerRadius: number,
  depthM: number,
  jerlov: number,
  substrate: number,
  threshold: number,
  tidalOverride?: number,
  extraCenters?: ReadonlyArray<readonly [number, number]>,
): HydrographicBasinEnvelope {
  return Object.freeze({
    lon,
    lat,
    lonScale,
    latScale,
    innerRadius,
    outerRadius,
    depthM,
    jerlov,
    substrate,
    threshold,
    tidalOverride,
    extraCenters,
  });
}

function getHydrographicBasinEnvelopes(): ReadonlyArray<HydrographicBasinEnvelope> {
  if (_cachedHydrographicBasinEnvelopes !== undefined) {
    return _cachedHydrographicBasinEnvelopes;
  }
  const b = createBasinEnvelope;
  const {
    TYPE_I: I,
    TYPE_IA: IA,
    TYPE_IB: IB,
    COASTAL_1: C1,
    COASTAL_3: C3,
    COASTAL_5: C5,
    COASTAL_7: C7,
    COASTAL_9: C9,
  } = JerlovWaterType;
  const {
    SAND,
    SILT_MUD: SILT,
    CORAL_REEF: REEF,
    ROCK_BASALT: ROCK,
  } = SeabedSubstrateType;
  _cachedHydrographicBasinEnvelopes = Object.freeze([
    b(-77.5, 24.5, 0.9, 1, 2, 5, 12, IA, REEF, 0.35),
    b(147, -18, 0.8, 1, 2.5, 6, 18, IB, REEF, 0.35),
    b(142.2, 11.35, 1, 1, 1.8, 4.5, 10920, I, ROCK, 0.25),
    b(-49.5, -0.5, 1, 1, 2, 5, 22, C7, SILT, 0.3),
    b(108, 53.5, 0.75, 1, 1.4, 3.5, 1642, I, ROCK, 0.25, 0.05),
    b(29.5, -6.5, 1, 0.65, 1.2, 3.2, 1470, IA, ROCK, 0.25, 0.05),
    b(35.5, 31.5, 1, 1, 0.8, 2.2, 304, C1, SAND, 0.25, 0),
    b(-120, 39.1, 1, 1, 1, 2.5, 501, I, ROCK, 0.25, 0),
    b(-116.2, 51.4, 1, 1, 1.1, 2.8, 70, C5, SILT, 0.25, 0),
    b(-80.8, 25.6, 1, 1, 1, 2.6, 2.5, C9, SILT, 0.25, undefined, [
      [-91.5, 29.85],
      [89.2, 21.95],
    ]),
    b(50, 40.4, 1, 0.8, 1.5, 3.8, 38, C3, SAND, 0.25, 0.1),
    b(25.4, 36.4, 0.75, 1, 1.8, 4.5, 260, I, ROCK, 0.25),
    b(170.16, -44.12, 1, 1, 1, 2.5, 75, C5, SILT, 0.25, 0, [[-72.85, -50.25]]),
    b(-112.22, 40.95, 1, 1, 0.9, 2.4, 9.5, C1, SAND, 0.25, 0, [[45.35, 37.65]]),
  ]);
  return _cachedHydrographicBasinEnvelopes;
}

/**
 * Synthesizes a seamless Level 0 procedural planetary bathymetry tensor set.
 *
 * Models global seabed morphology:
 * - Continental shelves (0-200 m depth)
 * - Continental slopes (200-2000 m depth)
 * - Abyssal plains (3500-5000 m depth)
 * - Oceanic trenches (>6000 m depth)
 * - Coastal water clarity (Jerlov Coastal) versus open ocean (Jerlov I/IB)
 *
 * @param w Texture width (default 1440).
 * @param h Texture height (default 721).
 */
export function buildProceduralBathymetryTensor(
  w: number = WEATHER_MAP_TEX_WIDTH,
  h: number = WEATHER_MAP_TEX_HEIGHT,
): BathymetryTensorSet {
  const bathymetryBytes = new Uint8Array(w * h * 4);
  const coarseRow = new Float64Array(w);
  const fineRow = new Float64Array(w);
  const basinEnvelopes = getHydrographicBasinEnvelopes();

  for (let y = 0; y < h; y++) {
    const v = (y + 0.5) / h;

    // Periodic noise for tectonic continental margins and oceanic basins
    periodicFbmRow(coarseRow, w, v * 5, 5);
    periodicFbmRow(fineRow, w, v * 15, 15);

    for (let x = 0; x < w; x++) {
      const basinNoise = coarseRow[x] * 0.75 + fineRow[x] * 0.25;

      // Model morphology based on basin noise:
      // - < 0.35: Continental margin / shelf (0 - 200 m)
      // - 0.35 - 0.50: Continental slope (200 - 2500 m)
      // - 0.50 - 0.85: Abyssal plain (3500 - 5200 m)
      // - > 0.85: Deep ocean trench (6000 - 10500 m)
      let depthM: number;
      let jerlov: number;
      let substrate: number;
      let tidalRange: number;

      if (basinNoise < 0.35) {
        // Continental shelf
        const t = basinNoise / 0.35;
        depthM = t * BATHYMETRY_SHELF_DEPTH_M;
        jerlov = JerlovWaterType.COASTAL_3;
        substrate = SeabedSubstrateType.SAND;
        tidalRange = 3.5 * (1.0 - t) + 1.0;
      } else if (basinNoise < 0.5) {
        // Continental slope
        const t = (basinNoise - 0.35) / 0.15;
        depthM =
          BATHYMETRY_SHELF_DEPTH_M + t * (2500.0 - BATHYMETRY_SHELF_DEPTH_M);
        jerlov = JerlovWaterType.TYPE_II;
        substrate = SeabedSubstrateType.SILT_MUD;
        tidalRange = 1.0;
      } else if (basinNoise < 0.85) {
        // Abyssal plain
        const t = (basinNoise - 0.5) / 0.35;
        depthM = 3500.0 + t * 1700.0;
        jerlov = JerlovWaterType.TYPE_IB;
        substrate = SeabedSubstrateType.ABYSSAL_SEDIMENT;
        tidalRange = 0.5;
      } else {
        // Ocean trench
        const t = (basinNoise - 0.85) / 0.15;
        depthM = 5200.0 + t * 5300.0;
        jerlov = JerlovWaterType.TYPE_I;
        substrate = SeabedSubstrateType.ROCK_BASALT;
        tidalRange = 0.3;
      }

      const lonDeg = ((x + 0.5) / w) * 360.0 - 180.0;
      const latDeg = 90.0 - v * 180.0;

      // Apply hydrographic basin category envelopes (carbonate shoals, barrier reefs, hadal trenches,
      // turbid river deltas, tectonic rift basins, endorheic brines, alpine calderas, glacial lakes, wetlands, inland seas)
      for (let b = 0; b < basinEnvelopes.length; b++) {
        const basin = basinEnvelopes[b];
        let dist = Math.hypot(
          (lonDeg - basin.lon) * basin.lonScale,
          (latDeg - basin.lat) * basin.latScale,
        );
        if (basin.extraCenters) {
          for (let c = 0; c < basin.extraCenters.length; c++) {
            const ec = basin.extraCenters[c];
            const d2 = Math.hypot(lonDeg - ec[0], latDeg - ec[1]);
            if (d2 < dist) {
              dist = d2;
            }
          }
        }
        if (dist < basin.outerRadius) {
          const weight = Math.min(
            1.0,
            Math.max(
              0.0,
              1.0 -
                Math.max(0.0, dist - basin.innerRadius) /
                  (basin.outerRadius - basin.innerRadius),
            ),
          );
          depthM = depthM * (1.0 - weight) + basin.depthM * weight;
          if (weight > basin.threshold) {
            jerlov = basin.jerlov;
            substrate = basin.substrate;
          }
          if (basin.tidalOverride !== undefined) {
            tidalRange =
              basin.tidalOverride === 0.0
                ? 0.0
                : tidalRange * (1.0 - weight) + basin.tidalOverride * weight;
          }
        }
      }

      // Pack into RGBA8
      const i = (y * w + x) * 4;
      bathymetryBytes[i] = encodeDepth(depthM);
      bathymetryBytes[i + 1] = encodeJerlovType(jerlov);
      bathymetryBytes[i + 2] = encodeSubstrate(substrate);
      bathymetryBytes[i + 3] = encodeTidalRange(tidalRange);
    }
  }

  // Ensure seamless polar caps without blending categorical Jerlov/substrate bytes
  applyEquirectPolarLowPass(bathymetryBytes, w, h, {
    categoricalChannels: [1, 2],
  });

  const tensorSet: BathymetryTensorSet = {
    width: w,
    height: h,
    bathymetryBytes,
  };
  tensorSet.sample = function (lon: number, lat: number) {
    return sampleBathymetryTensor(tensorSet, lon, lat);
  };
  return tensorSet;
}

/** Geographic rectangle in radians matching EPSG:4326 WMTS / GeographicTilingScheme. */
export interface WMTSTileRectangle {
  west: number;
  south: number;
  east: number;
  north: number;
}

/** WMTS / Quadtree tile coordinate in EPSG:4326 GeographicTilingScheme (2x1 root tiles). */
export interface WMTSBathymetryTileCoord {
  level: number;
  x: number;
  y: number;
}

/* @__NO_SIDE_EFFECTS__ */
function createLazyReadonlyArray<T>(
  factory: () => ReadonlyArray<T>,
): ReadonlyArray<T> {
  const target: T[] = [];
  let filled = false;
  // Runs the factory once, copies its elements into the target (same object
  // identities) and freezes it, so every trap answers from one real array.
  const fill = (): T[] => {
    if (!filled) {
      filled = true;
      for (const element of factory()) {
        target.push(element);
      }
      Object.freeze(target);
    }
    return target;
  };
  // Node's inspector reads a Proxy's target without running any trap; this
  // hook makes it format a filled plain copy instead of the empty target.
  Object.defineProperty(target, Symbol.for("nodejs.util.inspect.custom"), {
    value: () => fill().slice(),
  });
  const handler: ProxyHandler<T[]> = {
    get(_target, prop, receiver) {
      return Reflect.get(fill(), prop, receiver);
    },
    set(_target, prop, value, receiver) {
      return Reflect.set(fill(), prop, value, receiver);
    },
    has(_target, prop) {
      return Reflect.has(fill(), prop);
    },
    deleteProperty(_target, prop) {
      return Reflect.deleteProperty(fill(), prop);
    },
    defineProperty(_target, prop, descriptor) {
      return Reflect.defineProperty(fill(), prop, descriptor);
    },
    ownKeys() {
      return Reflect.ownKeys(fill());
    },
    getOwnPropertyDescriptor(_target, prop) {
      return Reflect.getOwnPropertyDescriptor(fill(), prop);
    },
    getPrototypeOf() {
      return Reflect.getPrototypeOf(fill());
    },
    setPrototypeOf(_target, prototype) {
      return Reflect.setPrototypeOf(fill(), prototype);
    },
    isExtensible() {
      return Reflect.isExtensible(fill());
    },
    preventExtensions() {
      return Reflect.preventExtensions(fill());
    },
  };
  return new Proxy(target, handler);
}

/**
 * Catalog of 47 hand-placed SYNTHETIC regional depth and bio-optical patches
 * (circular, with invented depth, Jerlov and substrate values). It is not
 * survey data and is no substitute for GEBCO or any measured dataset. Indexed
 * into a 36x18 (10-degree) 2D spatial grid so WMTS tile generation only
 * evaluates patches overlapping the requested `(level, x, y)` tile rectangle.
 *
 * @experimental Nothing at runtime consumes the catalog yet (the intended
 * consumer is a WMTS-style bathymetry tile stream).
 *
 * This is a lazy, frozen view of `getGlobalWmtsBathymetrySurveys()` that builds
 * the catalogue on first use and otherwise behaves as that array (keys, for-in,
 * `Object.assign`, the `length` descriptor, deep equality, inspection). The
 * limits a Proxy keeps are that `structuredClone` throws a DataCloneError and
 * `Reflect.ownKeys` also lists the inspector hook's symbol.
 */
export const GLOBAL_WMTS_BATHYMETRY_SURVEYS: ReadonlyArray<WMTSRegionalBathymetrySurvey> =
  /* @__PURE__ */ createLazyReadonlyArray(() =>
    getGlobalWmtsBathymetrySurveys(),
  );

/**
 * Computes the geographic bounding rectangle (in radians) of a WMTS / Quadtree
 * tile `(x, y)` at `level` under Cesium's standard EPSG:4326 `GeographicTilingScheme`
 * (`2 * 2^level` columns by `2^level` rows, row 0 at North Pole).
 */
export function wmtsTileRectangle(
  x: number,
  y: number,
  level: number,
): WMTSTileRectangle {
  const safeLevel = Math.max(0, Math.min(24, Math.floor(level)));
  const numX = 2 * Math.pow(2, safeLevel);
  const numY = Math.pow(2, safeLevel);
  const lonSpan = (2.0 * Math.PI) / numX;
  const latSpan = Math.PI / numY;
  const clampedX = Math.max(0, Math.min(numX - 1, Math.floor(x)));
  const clampedY = Math.max(0, Math.min(numY - 1, Math.floor(y)));
  const west = -Math.PI + clampedX * lonSpan;
  const east = west + lonSpan;
  const north = Math.PI * 0.5 - clampedY * latSpan;
  const south = north - latSpan;
  return { west, south, east, north };
}

/**
 * Converts a geographic coordinate `(longitudeRad, latitudeRad)` into its
 * containing WMTS / Quadtree tile coordinate `(level, x, y)` at LOD `level`.
 */
export function wmtsCoordAtLonLat(
  longitudeRad: number,
  latitudeRad: number,
  level: number,
): WMTSBathymetryTileCoord {
  const safeLevel = Math.max(0, Math.min(24, Math.floor(level)));
  const numX = 2 * Math.pow(2, safeLevel);
  const numY = Math.pow(2, safeLevel);
  let u = (longitudeRad + Math.PI) / (2.0 * Math.PI);
  u = u - Math.floor(u);
  const v = clamp((Math.PI * 0.5 - latitudeRad) / Math.PI, 0.0, 1.0 - 1e-12);
  const x = clamp(Math.floor(u * numX), 0, numX - 1);
  const y = clamp(Math.floor(v * numY), 0, numY - 1);
  return { level: safeLevel, x, y };
}

/** Magic header (`0x31544247` = `"GBT1"`) for `Assets/WaterMask/globalBathymetryTensor.bin`. */
export const MAGIC_GBT1 = 0x31544247;

/**
 * Returns the globally registered bundled geophysical bathymetry tensor if loaded.
 */
export function getGlobalBundledBathymetryTensor():
  BathymetryTensorSet | undefined {
  return _globalBundledBathymetryTensor;
}

/**
 * Registers or clears the global bundled geophysical bathymetry tensor.
 */
export function setGlobalBundledBathymetryTensor(
  tensor: BathymetryTensorSet | undefined,
): void {
  _globalBundledBathymetryTensor = tensor;
}

/**
 * Parses a `GBT1` (`0x31544247`) binary buffer (`Assets/WaterMask/globalBathymetryTensor.bin`)
 * into a {@link BathymetryTensorSet}. Pure: it does not register the result;
 * call {@link setGlobalBundledBathymetryTensor} to make it the default prior.
 */
export function parseBundledBathymetryTensor(
  buffer: ArrayBuffer,
): BathymetryTensorSet {
  if (buffer.byteLength < 12) {
    throw new Error("parseBundledBathymetryTensor: buffer too small (< 12B)");
  }
  const view = new DataView(buffer);
  const magic = view.getUint32(0, true);
  if (magic !== MAGIC_GBT1) {
    throw new Error(
      `parseBundledBathymetryTensor: invalid magic 0x${magic.toString(16)}`,
    );
  }
  const width = view.getUint16(4, true);
  const height = view.getUint16(6, true);
  const expectedPayload = width * height * 4;
  if (buffer.byteLength < 12 + expectedPayload) {
    throw new Error(
      `parseBundledBathymetryTensor: truncated payload (${buffer.byteLength - 12} < ${expectedPayload})`,
    );
  }
  const bathymetryBytes = new Uint8Array(buffer, 12, expectedPayload);
  const tensorSet: BathymetryTensorSet = {
    width,
    height,
    bathymetryBytes,
  };
  tensorSet.sample = function (lon: number, lat: number) {
    return sampleBathymetryTensor(tensorSet, lon, lat);
  };
  return tensorSet;
}
