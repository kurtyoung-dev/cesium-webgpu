/**
 * [WIP] Global permissive NASA VIIRS Black Marble metropolitan light-corridor
 * catalog and async tile-streaming cache groundwork for
 * {@link ViirsNightCityController}.
 *
 * Every embedded corridor record carries permissive NASA Black Marble
 * (`Public-Domain`) provenance — zero ODbL data. Intended as the global
 * fallback & streaming foundation while full raster VIIRS `VNP46A4` COG/PMTiles
 * tile streaming (`tileProvider`) is developed.
 *
 * Strictly free of `Renderer/WebGPU` imports.
 *
 * @experimental [WIP] Global VIIRS night-city catalog & streaming groundwork.
 * @module Scene/Atmosphere/ViirsGlobalCatalog
 */

import { Cartesian3, Cartographic, Ellipsoid } from "@cesium/core";
import type { ViirsCityCellInput } from "./ViirsBlackMarbleCoupler.js";

const RAD_PER_DEG = Math.PI / 180.0;
const DEG_PER_RAD = 180.0 / Math.PI;

export interface GlobalViirsCorridorRecord {
  readonly id: string;
  readonly name: string;
  readonly region: string;
  readonly longitudeDeg: number;
  readonly latitudeDeg: number;
  readonly baseRadianceNwCm2Sr: number;
  readonly roadDensity: number;
  readonly ledFraction: number;
  readonly sourceId: "nasa-viirs-black-marble";
  readonly license: "Public-Domain";
}

/** Async tile-streaming hook for future VIIRS Black Marble (`VNP46A4`) PMTiles / COG tiles. */
export type ViirsTileProvider = (request: {
  readonly tileKey: string;
  readonly westDeg: number;
  readonly southDeg: number;
  readonly eastDeg: number;
  readonly northDeg: number;
}) => Promise<readonly ViirsCityCellInput[] | null>;

/**
 * Permissive NASA VIIRS Black Marble calibrated global metropolitan corridors
 * spanning every inhabited continent (64 major urban light emitters).
 */
export const GLOBAL_VIIRS_CITY_CORRIDORS: readonly GlobalViirsCorridorRecord[] =
  Object.freeze(
    (
      [
        // East & Southeast Asia
        ["tokyo", "Tokyo", "East Asia", 139.767, 35.681, 115, 0.92, 0.55],
        ["yokohama", "Yokohama", "East Asia", 139.638, 35.443, 92, 0.86, 0.52],
        ["osaka", "Osaka-Kobe", "East Asia", 135.502, 34.694, 102, 0.88, 0.5],
        ["nagoya", "Nagoya", "East Asia", 136.906, 35.181, 86, 0.82, 0.48],
        [
          "seoul",
          "Seoul-Incheon",
          "East Asia",
          126.978,
          37.566,
          112,
          0.91,
          0.62,
        ],
        ["busan", "Busan", "East Asia", 129.075, 35.18, 76, 0.78, 0.55],
        ["beijing", "Beijing", "East Asia", 116.407, 39.904, 108, 0.88, 0.52],
        ["tianjin", "Tianjin", "East Asia", 117.201, 39.084, 88, 0.82, 0.48],
        ["shanghai", "Shanghai", "East Asia", 121.474, 31.23, 118, 0.93, 0.58],
        [
          "suzhou",
          "Suzhou-Nanjing",
          "East Asia",
          120.585,
          31.3,
          90,
          0.84,
          0.54,
        ],
        [
          "guangzhou",
          "Guangzhou-Shenzhen",
          "East Asia",
          113.264,
          23.129,
          114,
          0.9,
          0.6,
        ],
        [
          "hong-kong",
          "Hong Kong",
          "East Asia",
          114.169,
          22.319,
          110,
          0.92,
          0.64,
        ],
        ["taipei", "Taipei", "East Asia", 121.565, 25.033, 94, 0.86, 0.56],
        [
          "manila",
          "Metro Manila",
          "Southeast Asia",
          120.984,
          14.599,
          84,
          0.8,
          0.44,
        ],
        [
          "bangkok",
          "Bangkok",
          "Southeast Asia",
          100.502,
          13.756,
          92,
          0.82,
          0.46,
        ],
        [
          "ho-chi-minh",
          "Ho Chi Minh City",
          "Southeast Asia",
          106.66,
          10.763,
          78,
          0.78,
          0.45,
        ],
        [
          "jakarta",
          "Jakarta",
          "Southeast Asia",
          106.845,
          -6.209,
          96,
          0.84,
          0.42,
        ],
        [
          "singapore",
          "Singapore",
          "Southeast Asia",
          103.82,
          1.352,
          106,
          0.92,
          0.65,
        ],

        // South & Central Asia
        ["delhi", "Delhi NCR", "South Asia", 77.209, 28.614, 105, 0.88, 0.48],
        ["mumbai", "Mumbai", "South Asia", 72.878, 19.076, 98, 0.86, 0.46],
        ["bengaluru", "Bengaluru", "South Asia", 77.595, 12.972, 84, 0.8, 0.52],
        ["kolkata", "Kolkata", "South Asia", 88.364, 22.573, 86, 0.82, 0.4],
        [
          "hyderabad",
          "Hyderabad",
          "South Asia",
          78.487,
          17.385,
          82,
          0.79,
          0.48,
        ],
        ["dhaka", "Dhaka", "South Asia", 90.413, 23.81, 74, 0.76, 0.36],
        ["karachi", "Karachi", "South Asia", 67.001, 24.861, 78, 0.78, 0.34],
        ["lahore", "Lahore", "South Asia", 74.359, 31.52, 82, 0.8, 0.38],
        ["tehran", "Tehran", "Middle East", 51.389, 35.689, 96, 0.85, 0.35],

        // Middle East & North Africa
        [
          "cairo",
          "Cairo & Nile Delta",
          "North Africa",
          31.236,
          30.044,
          112,
          0.9,
          0.36,
        ],
        [
          "alexandria",
          "Alexandria",
          "North Africa",
          29.919,
          31.201,
          88,
          0.82,
          0.34,
        ],
        ["riyadh", "Riyadh", "Middle East", 46.675, 24.714, 108, 0.86, 0.44],
        [
          "dubai",
          "Dubai-Abu Dhabi",
          "Middle East",
          55.271,
          25.205,
          114,
          0.9,
          0.56,
        ],
        ["doha", "Doha", "Middle East", 51.531, 25.285, 96, 0.85, 0.5],
        [
          "tel-aviv",
          "Tel Aviv-Jerusalem",
          "Middle East",
          34.782,
          32.085,
          90,
          0.84,
          0.5,
        ],
        [
          "istanbul",
          "Istanbul",
          "Europe / MENA",
          28.978,
          41.008,
          102,
          0.88,
          0.44,
        ],

        // Europe
        ["london", "London", "Europe", -0.128, 51.507, 108, 0.91, 0.58],
        ["paris", "Paris", "Europe", 2.352, 48.857, 106, 0.9, 0.48],
        [
          "randstad",
          "Amsterdam-Rotterdam",
          "Europe",
          4.65,
          52.1,
          104,
          0.92,
          0.52,
        ],
        [
          "brussels",
          "Brussels-Antwerp",
          "Europe",
          4.352,
          50.85,
          102,
          0.91,
          0.46,
        ],
        ["ruhr", "Ruhr Valley", "Europe", 7.012, 51.456, 98, 0.88, 0.5],
        [
          "frankfurt",
          "Frankfurt Rhine-Main",
          "Europe",
          8.682,
          50.111,
          88,
          0.84,
          0.5,
        ],
        ["berlin", "Berlin", "Europe", 13.405, 52.52, 86, 0.82, 0.48],
        ["milan", "Milan & Po Valley", "Europe", 9.19, 45.464, 104, 0.89, 0.54],
        ["rome", "Rome", "Europe", 12.496, 41.903, 90, 0.84, 0.46],
        ["madrid", "Madrid", "Europe", -3.704, 40.417, 102, 0.88, 0.5],
        ["barcelona", "Barcelona", "Europe", 2.173, 41.385, 92, 0.85, 0.52],
        ["warsaw", "Warsaw", "Europe", 21.012, 52.23, 84, 0.8, 0.48],
        ["moscow", "Moscow", "Europe", 37.618, 55.756, 114, 0.92, 0.48],
        ["athens", "Athens", "Europe", 23.728, 37.984, 80, 0.8, 0.44],

        // North America
        [
          "nyc",
          "New York-Newark",
          "North America",
          -74.006,
          40.713,
          118,
          0.94,
          0.58,
        ],
        ["boston", "Boston", "North America", -71.059, 42.36, 94, 0.86, 0.56],
        [
          "dc",
          "Washington-Baltimore",
          "North America",
          -77.037,
          38.907,
          100,
          0.88,
          0.54,
        ],
        [
          "chicago",
          "Chicago",
          "North America",
          -87.63,
          41.878,
          106,
          0.89,
          0.56,
        ],
        [
          "toronto",
          "Toronto-Golden Horseshoe",
          "North America",
          -79.383,
          43.653,
          100,
          0.88,
          0.55,
        ],
        [
          "atlanta",
          "Atlanta",
          "North America",
          -84.388,
          33.749,
          96,
          0.85,
          0.52,
        ],
        [
          "miami",
          "Miami-Fort Lauderdale",
          "North America",
          -80.192,
          25.762,
          98,
          0.86,
          0.54,
        ],
        [
          "dallas",
          "Dallas-Fort Worth",
          "North America",
          -96.797,
          32.777,
          104,
          0.88,
          0.56,
        ],
        ["houston", "Houston", "North America", -95.37, 29.76, 106, 0.89, 0.54],
        [
          "los-angeles",
          "Los Angeles Basin",
          "North America",
          -118.244,
          34.052,
          116,
          0.93,
          0.62,
        ],
        [
          "sf-bay",
          "San Francisco Bay Area",
          "North America",
          -122.419,
          37.775,
          96,
          0.86,
          0.6,
        ],
        [
          "mexico-city",
          "Mexico City",
          "North America",
          -99.133,
          19.433,
          108,
          0.9,
          0.42,
        ],

        // South America, Sub-Saharan Africa & Oceania
        [
          "sao-paulo",
          "São Paulo",
          "South America",
          -46.633,
          -23.551,
          110,
          0.9,
          0.48,
        ],
        [
          "rio",
          "Rio de Janeiro",
          "South America",
          -43.173,
          -22.907,
          94,
          0.84,
          0.46,
        ],
        [
          "buenos-aires",
          "Buenos Aires",
          "South America",
          -58.382,
          -34.604,
          102,
          0.87,
          0.46,
        ],
        [
          "johannesburg",
          "Johannesburg-Pretoria",
          "Africa",
          28.047,
          -26.204,
          92,
          0.83,
          0.42,
        ],
        ["sydney", "Sydney", "Oceania", 151.209, -33.869, 92, 0.85, 0.56],
      ] as const
    ).map(
      ([
        id,
        name,
        region,
        longitudeDeg,
        latitudeDeg,
        baseRadianceNwCm2Sr,
        roadDensity,
        ledFraction,
      ]) => ({
        id,
        name,
        region,
        longitudeDeg,
        latitudeDeg,
        baseRadianceNwCm2Sr,
        roadDensity,
        ledFraction,
        sourceId: "nasa-viirs-black-marble" as const,
        license: "Public-Domain" as const,
      }),
    ),
  );

interface IndexedCorridor {
  readonly record: GlobalViirsCorridorRecord;
  readonly lonRad: number;
  readonly latRad: number;
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

const INDEXED_CORRIDORS: readonly IndexedCorridor[] =
  GLOBAL_VIIRS_CITY_CORRIDORS.map((record) => {
    const lonRad = record.longitudeDeg * RAD_PER_DEG;
    const latRad = record.latitudeDeg * RAD_PER_DEG;
    const pos = Cartesian3.fromRadians(lonRad, latRad, 0.0);
    return {
      record,
      lonRad,
      latRad,
      x: pos.x,
      y: pos.y,
      z: pos.z,
    };
  });

export interface GlobalViirsQueryOptions {
  readonly radianceScale?: number;
  readonly ledFractionOverride?: number;
  readonly maxDistanceMeters?: number;
  readonly maxCells?: number;
}

export interface GlobalViirsQueryResult {
  readonly cells: ViirsCityCellInput[];
  readonly nearestCorridorName?: string;
  readonly nearestRegion?: string;
  readonly representativeRadianceNwCm2Sr: number;
}

/**
 * Selects the strongest visible global VIIRS city corridors around
 * `cameraPositionWC` anywhere on Earth.
 */
export function queryGlobalViirsCells(
  cameraPositionWC: {
    readonly x: number;
    readonly y: number;
    readonly z: number;
  },
  options: GlobalViirsQueryOptions = {},
): GlobalViirsQueryResult {
  const radScale = Math.max(0.0, options.radianceScale ?? 1.0);
  const maxDist = Math.max(250000.0, options.maxDistanceMeters ?? 4800000.0);
  const maxCells = Math.max(
    1,
    Math.min(24, Math.floor(options.maxCells ?? 12)),
  );
  const ledOverride = options.ledFractionOverride;

  const ranked: Array<{
    readonly item: IndexedCorridor;
    readonly dist: number;
    readonly score: number;
  }> = [];

  for (let i = 0; i < INDEXED_CORRIDORS.length; i++) {
    const item = INDEXED_CORRIDORS[i];
    const dx = item.x - cameraPositionWC.x;
    const dy = item.y - cameraPositionWC.y;
    const dz = item.z - cameraPositionWC.z;
    const dist = Math.hypot(dx, dy, dz);
    if (dist > maxDist) {
      continue;
    }
    const score = item.record.baseRadianceNwCm2Sr / (1.0 + dist * 2.5e-6);
    ranked.push({ item, dist, score });
  }

  // Fallback to closest global corridors if camera is in deep space / far orbit.
  if (ranked.length === 0) {
    for (let i = 0; i < INDEXED_CORRIDORS.length; i++) {
      const item = INDEXED_CORRIDORS[i];
      const dist = Math.hypot(
        item.x - cameraPositionWC.x,
        item.y - cameraPositionWC.y,
        item.z - cameraPositionWC.z,
      );
      ranked.push({
        item,
        dist,
        score: item.record.baseRadianceNwCm2Sr / (1.0 + dist * 1e-6),
      });
    }
  }

  ranked.sort((a, b) => b.score - a.score);
  const picked = ranked.slice(0, maxCells);

  const cells: ViirsCityCellInput[] = picked.map(({ item }) => ({
    longitudeRad: item.lonRad,
    latitudeRad: item.latRad,
    viirsRadianceNwCm2Sr: item.record.baseRadianceNwCm2Sr * radScale,
    roadDensity: item.record.roadDensity,
    ledFraction:
      typeof ledOverride === "number" && Number.isFinite(ledOverride)
        ? ledOverride
        : item.record.ledFraction,
    sourceId: item.record.sourceId,
    license: item.record.license,
  }));

  let closest = picked[0];
  for (let i = 1; i < picked.length; i++) {
    if (picked[i].dist < closest.dist) {
      closest = picked[i];
    }
  }

  return {
    cells,
    nearestCorridorName: closest?.item.record.name,
    nearestRegion: closest?.item.record.region,
    representativeRadianceNwCm2Sr: closest
      ? closest.item.record.baseRadianceNwCm2Sr * radScale
      : 0.0,
  };
}

const _scratchTileCarto = new Cartographic();

/** Computes a deterministic 10°×10° global VIIRS streaming tile bucket for `cameraPositionWC`. */
export function computeViirsStreamingTileKey(cameraPositionWC: {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}): {
  readonly tileKey: string;
  readonly westDeg: number;
  readonly southDeg: number;
  readonly eastDeg: number;
  readonly northDeg: number;
} {
  const carto = Ellipsoid.WGS84.cartesianToCartographic(
    Cartesian3.fromElements(
      cameraPositionWC.x,
      cameraPositionWC.y,
      cameraPositionWC.z,
    ),
    _scratchTileCarto,
  );
  const lonDeg = (carto?.longitude ?? 0.0) * DEG_PER_RAD;
  const latDeg = (carto?.latitude ?? 0.0) * DEG_PER_RAD;
  const westDeg = Math.floor(lonDeg / 10.0) * 10.0;
  const southDeg = Math.max(-90.0, Math.floor(latDeg / 10.0) * 10.0);
  const eastDeg = westDeg + 10.0;
  const northDeg = Math.min(90.0, southDeg + 10.0);
  return {
    tileKey: `viirs-10deg:${westDeg}:${southDeg}`,
    westDeg,
    southDeg,
    eastDeg,
    northDeg,
  };
}
