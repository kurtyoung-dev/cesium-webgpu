import { BoundingSphere, Cartesian3, defined } from "@cesium/core";
import {
  evaluateCase2BioOpticalIOP,
  evaluateFetchLimitedWaveSpectrum,
} from "./BathymetryTensorMap.js";
import OctreeNode from "./OctreeNode.js";

const WGS84_A = 6378137.0,
  WGS84_B = 6356752.3142451793;
const WGS84_E2 = 1.0 - (WGS84_B * WGS84_B) / (WGS84_A * WGS84_A);
const HALF_PI = Math.PI * 0.5,
  TWO_PI = Math.PI * 2.0;
const OCTREE_MIN_REGIONS = 16,
  OCTREE_ROOT_HALF_EXTENT = 7200000.0;

/** Hydrological water body classification types. */
export const WaterType = Object.freeze({
  OCEAN: "OCEAN",
  SEA: "SEA",
  LAKE: "LAKE",
  RIVER_AREA: "RIVER_AREA",
  RIVER_LINE: "RIVER_LINE",
  WETLAND: "WETLAND",
  SWAMP: "SWAMP",
  DEEP_GLACIAL_LAKE: "DEEP_GLACIAL_LAKE",
  ANCIENT_RIFT_LAKE: "ANCIENT_RIFT_LAKE",
  HYPERSALINE_LAKE: "HYPERSALINE_LAKE",
  BLACKWATER_RIVER: "BLACKWATER_RIVER",
  ESTUARY: "ESTUARY",
} as const);

export interface OsmWaterTagsInput {
  natural?: string;
  water?: string;
  waterway?: string;
  wetland?: string;
  saline?: string;
  salt?: string;
  glacial?: string;
  tectonic?: string;
}

export interface WaterRegionInput {
  id?: string;
  west?: number;
  south?: number;
  east?: number;
  north?: number;
  waterType?: string;
  jerlovType?: number;
  waveAmplitudeScale?: number;
  iceConcentration?: number;
  maxDepthMeters?: number;
  minElevationMeters?: number;
  maxElevationMeters?: number;
  invert?: boolean;
}

export interface WaterRegionEntry {
  id: string;
  west: number;
  south: number;
  east: number;
  north: number;
  waterType: string;
  jerlovType: number;
  waveAmplitudeScale: number;
  iceConcentration: number;
  maxDepthMeters?: number;
  minElevationMeters?: number;
  maxElevationMeters?: number;
  invert?: boolean;
}

export interface GeographicRectLike {
  west: number;
  south: number;
  east: number;
  north: number;
}

interface IndexedRegionItem {
  boundingVolume: BoundingSphere;
  region: WaterRegionEntry;
  insertionIndex: number;
}

function wrapLonPi(lonRad: number): number {
  if (lonRad >= -Math.PI && lonRad <= Math.PI) {
    return lonRad;
  }
  const wrapped = ((((lonRad + Math.PI) % TWO_PI) + TWO_PI) % TWO_PI) - Math.PI;
  return wrapped === -Math.PI && lonRad > 0.0 ? Math.PI : wrapped;
}

function clampLat(latRad: number): number {
  return Math.max(-HALF_PI, Math.min(HALF_PI, latRad));
}

function geodeticToEcef(
  lonRad: number,
  latRad: number,
  heightMeters: number,
  out: Cartesian3,
): Cartesian3 {
  const sinLat = Math.sin(latRad);
  const cosLat = Math.cos(latRad);
  const sinLon = Math.sin(lonRad);
  const cosLon = Math.cos(lonRad);
  const n = WGS84_A / Math.sqrt(1.0 - WGS84_E2 * sinLat * sinLat);
  const r = (n + heightMeters) * cosLat;
  out.x = r * cosLon;
  out.y = r * sinLon;
  out.z = (n * (1.0 - WGS84_E2) + heightMeters) * sinLat;
  return out;
}

function computeSectorBoundingSphere(
  west: number,
  south: number,
  east: number,
  north: number,
  minElev: number,
  maxElev: number,
): BoundingSphere {
  const s = clampLat(Math.min(south, north));
  const n = clampLat(Math.max(south, north));
  const spanLon = east - west;
  if (spanLon >= Math.PI || n - s >= Math.PI * 0.95) {
    return new BoundingSphere(
      Cartesian3.ZERO,
      WGS84_A + Math.max(maxElev, 0.0) + 1000.0,
    );
  }
  const midLon = 0.5 * (west + east);
  const midLat = 0.5 * (s + n);
  const lons = [west, midLon, east];
  const lats = [s, midLat, n];
  const elevs = [minElev, maxElev];
  const pts: Cartesian3[] = [];
  for (let li = 0; li < 3; li++) {
    for (let pi = 0; pi < 3; pi++) {
      for (let ei = 0; ei < 2; ei++) {
        pts.push(
          geodeticToEcef(lons[li], lats[pi], elevs[ei], new Cartesian3()),
        );
      }
    }
  }
  const sphere = BoundingSphere.fromPoints(pts, new BoundingSphere());
  const sagittaPad =
    0.15 * ((2.0 * sphere.radius * (2.0 * sphere.radius)) / WGS84_B) + 16.0;
  sphere.radius += sagittaPad;
  return sphere;
}

function normalizeRegionLonBounds(
  rawWest: number,
  rawEast: number,
): { fullCircle: boolean; west: number; east: number } {
  if (rawWest <= rawEast && rawEast - rawWest >= TWO_PI - 1.0e-12) {
    return { fullCircle: true, west: -Math.PI, east: Math.PI };
  }
  const west =
    rawWest <= -Math.PI + 1.0e-12
      ? -Math.PI
      : rawWest >= Math.PI - 1.0e-12
        ? Math.PI
        : wrapLonPi(rawWest);
  const east =
    rawEast >= Math.PI - 1.0e-12
      ? Math.PI
      : rawEast <= -Math.PI + 1.0e-12
        ? -Math.PI
        : wrapLonPi(rawEast);
  return { fullCircle: false, west, east };
}

function regionContainsCartographic(
  r: WaterRegionEntry,
  lonNorm: number,
  latRad: number,
  elevationMeters?: number,
): boolean {
  if (latRad < r.south || latRad > r.north) {
    return false;
  }
  if (elevationMeters !== undefined && Number.isFinite(elevationMeters)) {
    if (
      r.minElevationMeters !== undefined &&
      elevationMeters < r.minElevationMeters
    ) {
      return false;
    }
    if (
      r.maxElevationMeters !== undefined &&
      elevationMeters > r.maxElevationMeters
    ) {
      return false;
    }
  }
  const { fullCircle, west, east } = normalizeRegionLonBounds(r.west, r.east);
  if (fullCircle) {
    return true;
  }
  if (west <= east) {
    return lonNorm >= west && lonNorm <= east;
  }
  return lonNorm >= west || lonNorm <= east;
}

function intervalsOverlapLinear(
  a0: number,
  a1: number,
  b0: number,
  b1: number,
): boolean {
  return a1 >= b0 && a0 <= b1;
}

function lonIntervalsOverlap(
  wA: number,
  eA: number,
  wB: number,
  eB: number,
): boolean {
  const nA = normalizeRegionLonBounds(wA, eA);
  const nB = normalizeRegionLonBounds(wB, eB);
  if (nA.fullCircle || nB.fullCircle) {
    return true;
  }
  const segsA: [number, number][] =
    nA.west <= nA.east
      ? [[nA.west, nA.east]]
      : [
          [nA.west, Math.PI],
          [-Math.PI, nA.east],
        ];
  const segsB: [number, number][] =
    nB.west <= nB.east
      ? [[nB.west, nB.east]]
      : [
          [nB.west, Math.PI],
          [-Math.PI, nB.east],
        ];
  for (let i = 0; i < segsA.length; i++) {
    for (let j = 0; j < segsB.length; j++) {
      if (
        intervalsOverlapLinear(
          segsA[i][0],
          segsA[i][1],
          segsB[j][0],
          segsB[j][1],
        )
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Maps OpenStreetMap / GeoJSON hydrological tags (`natural`, `water`, `waterway`)
 * into canonical {@link WaterType} classifications and optical defaults.
 *
 * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
 */
export const OsmWaterTypeAdapter = Object.freeze({
  classifyTags(tags: OsmWaterTagsInput = {}) {
    const natural = String(tags.natural ?? "").toLowerCase();
    const water = String(tags.water ?? "").toLowerCase();
    const waterway = String(tags.waterway ?? "").toLowerCase();
    const wetland = String(tags.wetland ?? "").toLowerCase();
    const saline = String(tags.saline ?? tags.salt ?? "").toLowerCase();
    const glacial = String(tags.glacial ?? "").toLowerCase();
    const tectonic = String(tags.tectonic ?? "").toLowerCase();

    if (
      wetland === "swamp" ||
      wetland === "bog" ||
      water === "swamp" ||
      water === "bayou" ||
      water === "oxbow"
    ) {
      return {
        waterType: WaterType.SWAMP,
        jerlovType: 9,
        waveAmplitudeScale: 0.03,
        fetchMeters: 90.0,
        bioOpticalIOP: evaluateCase2BioOpticalIOP({
          cdomConcentration: 3.4,
          chlorophyllConcentration: 1.8,
          mineralSpmConcentration: 0.25,
          salinityPermil: 0.5,
          stagnantMarginFactor: 0.85,
        }),
      };
    }
    if (
      natural === "wetland" ||
      water === "wetland" ||
      water === "marsh" ||
      water === "mangrove"
    ) {
      return {
        waterType: WaterType.WETLAND,
        jerlovType: 8,
        waveAmplitudeScale: 0.08,
        fetchMeters: 220.0,
        bioOpticalIOP: evaluateCase2BioOpticalIOP({
          cdomConcentration: 2.2,
          chlorophyllConcentration: 1.4,
          mineralSpmConcentration: 0.6,
          salinityPermil: 5.0,
          stagnantMarginFactor: 0.65,
        }),
      };
    }
    if (water === "blackwater" || waterway === "blackwater") {
      return {
        waterType: WaterType.BLACKWATER_RIVER,
        jerlovType: 9,
        waveAmplitudeScale: 0.14,
        fetchMeters: 800.0,
        bioOpticalIOP: evaluateCase2BioOpticalIOP({
          cdomConcentration: 3.8,
          chlorophyllConcentration: 0.2,
          mineralSpmConcentration: 0.08,
          salinityPermil: 0.1,
        }),
      };
    }
    if (waterway === "river" || waterway === "stream" || waterway === "canal") {
      return {
        waterType: WaterType.RIVER_LINE,
        jerlovType: 7,
        waveAmplitudeScale: 0.2,
        fetchMeters: 350.0,
        bioOpticalIOP: evaluateCase2BioOpticalIOP({
          cdomConcentration: 0.8,
          chlorophyllConcentration: 0.6,
          mineralSpmConcentration: 1.4,
          salinityPermil: 0.2,
        }),
      };
    }
    if (water === "estuary" || waterway === "tidal_channel") {
      return {
        waterType: WaterType.ESTUARY,
        jerlovType: 7,
        waveAmplitudeScale: 0.4,
        fetchMeters: 6500.0,
        bioOpticalIOP: evaluateCase2BioOpticalIOP({
          cdomConcentration: 1.1,
          chlorophyllConcentration: 0.9,
          mineralSpmConcentration: 2.2,
          salinityPermil: 18.0,
        }),
      };
    }
    if (water === "river" || waterway === "riverbank") {
      return {
        waterType: WaterType.RIVER_AREA,
        jerlovType: 7,
        waveAmplitudeScale: 0.35,
        fetchMeters: 1400.0,
        bioOpticalIOP: evaluateCase2BioOpticalIOP({
          cdomConcentration: 0.9,
          chlorophyllConcentration: 0.6,
          mineralSpmConcentration: 1.6,
          salinityPermil: 0.2,
        }),
      };
    }
    if (
      water === "salt_lake" ||
      water === "hypersaline" ||
      saline === "yes" ||
      saline === "hypersaline"
    ) {
      return {
        waterType: WaterType.HYPERSALINE_LAKE,
        jerlovType: 4,
        waveAmplitudeScale: 0.28,
        fetchMeters: 18000.0,
        bioOpticalIOP: evaluateCase2BioOpticalIOP({
          cdomConcentration: 0.3,
          chlorophyllConcentration: 0.4,
          mineralSpmConcentration: 1.1,
          salinityPermil: 295.0,
        }),
      };
    }
    if (water === "rift_lake" || tectonic === "rift") {
      return {
        waterType: WaterType.ANCIENT_RIFT_LAKE,
        jerlovType: 0,
        waveAmplitudeScale: 0.55,
        fetchMeters: 48000.0,
        bioOpticalIOP: evaluateCase2BioOpticalIOP({
          cdomConcentration: 0.05,
          chlorophyllConcentration: 0.08,
          mineralSpmConcentration: 0.04,
          salinityPermil: 0.1,
        }),
      };
    }
    if (water === "glacial_lake" || glacial === "yes") {
      return {
        waterType: WaterType.DEEP_GLACIAL_LAKE,
        jerlovType: 5,
        waveAmplitudeScale: 0.32,
        fetchMeters: 4500.0,
        bioOpticalIOP: evaluateCase2BioOpticalIOP({
          cdomConcentration: 0.04,
          chlorophyllConcentration: 0.06,
          mineralSpmConcentration: 2.4,
          glacialRockFlourFraction: 0.94,
          salinityPermil: 0.05,
        }),
      };
    }
    if (
      water === "lake" ||
      water === "reservoir" ||
      water === "pond" ||
      natural === "water"
    ) {
      return {
        waterType: WaterType.LAKE,
        jerlovType: 5,
        waveAmplitudeScale: 0.45,
        fetchMeters: 8500.0,
        bioOpticalIOP: evaluateCase2BioOpticalIOP({
          cdomConcentration: 0.45,
          chlorophyllConcentration: 0.55,
          mineralSpmConcentration: 0.35,
          salinityPermil: 0.2,
        }),
      };
    }
    if (water === "sea" || water === "bay" || water === "strait") {
      return {
        waterType: WaterType.SEA,
        jerlovType: 3,
        waveAmplitudeScale: 0.85,
        fetchMeters: 120000.0,
        bioOpticalIOP: evaluateCase2BioOpticalIOP({
          cdomConcentration: 0.18,
          chlorophyllConcentration: 0.25,
          mineralSpmConcentration: 0.15,
          salinityPermil: 36.0,
        }),
      };
    }
    return {
      waterType: WaterType.OCEAN,
      jerlovType: 2,
      waveAmplitudeScale: 1.0,
      fetchMeters: 500000.0,
      bioOpticalIOP: evaluateCase2BioOpticalIOP({
        cdomConcentration: 0.04,
        chlorophyllConcentration: 0.08,
        mineralSpmConcentration: 0.04,
        salinityPermil: 35.0,
      }),
    };
  },
});

const BIOME_TAG_MAP: Record<string, OsmWaterTagsInput> = Object.freeze({
  [WaterType.SWAMP]: { wetland: "swamp" },
  [WaterType.WETLAND]: { natural: "wetland" },
  [WaterType.BLACKWATER_RIVER]: { water: "blackwater" },
  [WaterType.RIVER_LINE]: { waterway: "river" },
  [WaterType.RIVER_AREA]: { water: "river" },
  [WaterType.ESTUARY]: { water: "estuary" },
  [WaterType.HYPERSALINE_LAKE]: { water: "salt_lake" },
  [WaterType.ANCIENT_RIFT_LAKE]: { water: "rift_lake" },
  [WaterType.DEEP_GLACIAL_LAKE]: { water: "glacial_lake" },
  [WaterType.LAKE]: { water: "lake" },
  [WaterType.SEA]: { water: "sea" },
  [WaterType.OCEAN]: {},
});

export function evaluateWaterBiomeOptics(
  regions: WaterRegionCollection | undefined,
  waterType: string = WaterType.OCEAN,
  overrides: Record<string, unknown> = {},
) {
  let regionOverride: WaterRegionEntry | undefined;
  const lon = overrides.longitudeRadians;
  const lat = overrides.latitudeRadians;
  const elev = overrides.elevationMeters;
  if (
    defined(regions) &&
    regions.length > 0 &&
    typeof lon === "number" &&
    Number.isFinite(lon) &&
    typeof lat === "number" &&
    Number.isFinite(lat)
  ) {
    regionOverride = regions.evaluateAtCartographic(
      lon,
      lat,
      typeof elev === "number" ? elev : undefined,
    );
  }
  const effectiveWaterType =
    waterType === WaterType.OCEAN && defined(regionOverride?.waterType)
      ? regionOverride!.waterType
      : waterType;
  const preset = OsmWaterTypeAdapter.classifyTags(
    BIOME_TAG_MAP[effectiveWaterType] ?? BIOME_TAG_MAP[WaterType.OCEAN],
  );
  const hasBioOverride =
    overrides.cdomConcentration !== undefined ||
    overrides.chlorophyllConcentration !== undefined ||
    overrides.mineralSpmConcentration !== undefined ||
    overrides.glacialRockFlourFraction !== undefined ||
    overrides.salinityPermil !== undefined ||
    overrides.stagnantMarginFactor !== undefined;
  const num = (v: unknown): number | undefined => v as number | undefined;
  const bioOpticalIOP = hasBioOverride
    ? evaluateCase2BioOpticalIOP({
        cdomConcentration: num(overrides.cdomConcentration),
        chlorophyllConcentration: num(overrides.chlorophyllConcentration),
        mineralSpmConcentration: num(overrides.mineralSpmConcentration),
        glacialRockFlourFraction: num(overrides.glacialRockFlourFraction),
        salinityPermil: num(overrides.salinityPermil),
        stagnantMarginFactor: num(overrides.stagnantMarginFactor),
      })
    : preset.bioOpticalIOP;
  const waveSpectrum = evaluateFetchLimitedWaveSpectrum({
    fetchMeters: num(overrides.fetchMeters) ?? preset.fetchMeters,
    windSpeedMetersPerSecond: num(overrides.windSpeedMetersPerSecond) ?? 8.0,
    waterDepthMeters:
      num(overrides.waterDepthMeters) ??
      (overrides._resolvedRegionDepth
        ? undefined
        : regionOverride?.maxDepthMeters) ??
      (preset.waterType === WaterType.OCEAN
        ? 2000.0
        : preset.waterType === WaterType.ESTUARY
          ? 18.0
          : 40.0),
    vegetationCanopyDamping:
      num(overrides.vegetationCanopyDamping) ??
      (preset.waterType === WaterType.SWAMP ? 0.85 : 0.0),
    salinityPermil: num(overrides.salinityPermil) ?? 35.0,
    flowSpeedMetersPerSecond: num(overrides.flowSpeedMetersPerSecond) ?? 0.0,
    riverBedSlope: num(overrides.riverBedSlope) ?? 0.0,
    timeSeconds: num(overrides.timeSeconds) ?? 0.0,
  });
  return {
    waterType: preset.waterType,
    jerlovType: regionOverride?.jerlovType ?? preset.jerlovType,
    waveAmplitudeScale:
      regionOverride?.waveAmplitudeScale ?? preset.waveAmplitudeScale,
    regionOverride,
    bioOpticalIOP,
    waveSpectrum,
  };
}

const _queryPointScratch = new Cartesian3();

/** Spatial collection of global geographic and 3D elevation-bounded water overrides. */
export class WaterRegionCollection {
  public _regions: WaterRegionEntry[] = [];
  protected _version = 0;
  private _octreeRoot: OctreeNode | null = null;
  private _octreeBuiltVersion = -1;

  get length(): number {
    return this._regions.length;
  }
  get version(): number {
    return this._version;
  }
  get isOctreeActive(): boolean {
    return (
      this._regions.length >= OCTREE_MIN_REGIONS &&
      this._octreeRoot !== null &&
      this._octreeBuiltVersion === this._version
    );
  }
  markDirty(): void {
    this._version++;
  }
  _normalizeEntry(region: WaterRegionInput): WaterRegionEntry {
    if (!defined(region)) {
      throw new Error("region is required");
    }
    const entry: WaterRegionEntry = {
      id: region.id ?? `region_${this._regions.length}`,
      west: Number(region.west ?? -Math.PI),
      south: clampLat(Number(region.south ?? -HALF_PI)),
      east: Number(region.east ?? Math.PI),
      north: clampLat(Number(region.north ?? HALF_PI)),
      waterType: region.waterType ?? WaterType.OCEAN,
      jerlovType: Number(region.jerlovType ?? 2),
      waveAmplitudeScale: Number(region.waveAmplitudeScale ?? 1.0),
      iceConcentration: Number(region.iceConcentration ?? 0.0),
    };
    if (region.maxDepthMeters !== undefined) {
      entry.maxDepthMeters = Number(region.maxDepthMeters);
    }
    if (region.minElevationMeters !== undefined) {
      entry.minElevationMeters = Number(region.minElevationMeters);
    }
    if (region.maxElevationMeters !== undefined) {
      entry.maxElevationMeters = Number(region.maxElevationMeters);
    }
    if (region.invert !== undefined) {
      entry.invert = Boolean(region.invert);
    }
    return entry;
  }
  add(region: WaterRegionInput): WaterRegionEntry {
    const entry = this._normalizeEntry(region);
    this._regions.push(entry);
    this._version++;
    return entry;
  }

  remove(idOrRegion: string | WaterRegionEntry): boolean {
    const idx = this._regions.findIndex(
      (r) => r === idOrRegion || r.id === idOrRegion,
    );
    if (idx === -1) {
      return false;
    }
    this._regions.splice(idx, 1);
    this._version++;
    return true;
  }

  removeAll(): void {
    if (this._regions.length > 0) {
      this._regions.length = 0;
      this._octreeRoot = null;
      this._version++;
    }
  }

  private _ensureOctree(): OctreeNode {
    if (
      this._octreeRoot !== null &&
      this._octreeBuiltVersion === this._version
    ) {
      return this._octreeRoot;
    }
    const root = new OctreeNode(
      Cartesian3.ZERO,
      OCTREE_ROOT_HALF_EXTENT,
      0,
      8,
      8,
    );
    for (let i = 0; i < this._regions.length; i++) {
      const reg = this._regions[i];
      const minElev = reg.minElevationMeters ?? -12000.0;
      const maxElev = reg.maxElevationMeters ?? 9000.0;
      const norm = normalizeRegionLonBounds(reg.west, reg.east);
      if (norm.fullCircle) {
        root.insert({
          boundingVolume: new BoundingSphere(
            Cartesian3.ZERO,
            WGS84_A + Math.max(maxElev, 0.0) + 1000.0,
          ),
          region: reg,
          insertionIndex: i,
        } as IndexedRegionItem);
      } else if (norm.west <= norm.east) {
        root.insert({
          boundingVolume: computeSectorBoundingSphere(
            norm.west,
            reg.south,
            norm.east,
            reg.north,
            minElev,
            maxElev,
          ),
          region: reg,
          insertionIndex: i,
        } as IndexedRegionItem);
      } else {
        root.insert({
          boundingVolume: computeSectorBoundingSphere(
            norm.west,
            reg.south,
            Math.PI,
            reg.north,
            minElev,
            maxElev,
          ),
          region: reg,
          insertionIndex: i,
        } as IndexedRegionItem);
        root.insert({
          boundingVolume: computeSectorBoundingSphere(
            -Math.PI,
            reg.south,
            norm.east,
            reg.north,
            minElev,
            maxElev,
          ),
          region: reg,
          insertionIndex: i,
        } as IndexedRegionItem);
      }
    }
    this._octreeRoot = root;
    this._octreeBuiltVersion = this._version;
    return root;
  }

  evaluateAtCartographic(
    longitudeRadians: number,
    latitudeRadians: number,
    elevationMeters?: number,
  ): WaterRegionEntry | undefined {
    const count = this._regions.length;
    if (count === 0) {
      return undefined;
    }
    const lonNorm = wrapLonPi(longitudeRadians);
    if (count < OCTREE_MIN_REGIONS) {
      for (let i = count - 1; i >= 0; i--) {
        const r = this._regions[i];
        if (
          regionContainsCartographic(
            r,
            lonNorm,
            latitudeRadians,
            elevationMeters,
          )
        ) {
          return r;
        }
      }
      return undefined;
    }

    const root = this._ensureOctree();
    const h =
      elevationMeters !== undefined && Number.isFinite(elevationMeters)
        ? elevationMeters
        : 0.0;
    const pt = geodeticToEcef(
      lonNorm,
      clampLat(latitudeRadians),
      h,
      _queryPointScratch,
    );
    let bestIdx = -1;
    let bestRegion: WaterRegionEntry | undefined;
    let node: OctreeNode | null = root;
    while (node !== null) {
      const half = node.halfExtent;
      const c = node.center;
      if (
        Math.abs(pt.x - c.x) > half ||
        Math.abs(pt.y - c.y) > half ||
        Math.abs(pt.z - c.z) > half
      ) {
        break;
      }
      const cmds = node.commands as IndexedRegionItem[];
      for (let i = 0; i < cmds.length; i++) {
        const item = cmds[i];
        if (
          item.insertionIndex > bestIdx &&
          regionContainsCartographic(
            item.region,
            lonNorm,
            latitudeRadians,
            elevationMeters,
          )
        ) {
          bestIdx = item.insertionIndex;
          bestRegion = item.region;
        }
      }
      if (node.isLeaf || !node.children) {
        break;
      }
      const octant =
        (pt.x >= c.x ? 1 : 0) | (pt.y >= c.y ? 2 : 0) | (pt.z >= c.z ? 4 : 0);
      node = node.children[octant];
    }
    return bestRegion;
  }

  intersectsRectangle(rectangle: GeographicRectLike): boolean {
    const count = this._regions.length;
    if (count === 0) {
      return false;
    }
    if (count < OCTREE_MIN_REGIONS) {
      for (let i = 0; i < count; i++) {
        const reg = this._regions[i];
        if (rectangle.north < reg.south || rectangle.south > reg.north) {
          continue;
        }
        if (
          lonIntervalsOverlap(
            rectangle.west,
            rectangle.east,
            reg.west,
            reg.east,
          )
        ) {
          return true;
        }
      }
      return false;
    }

    const root = this._ensureOctree();
    const normRect = normalizeRegionLonBounds(rectangle.west, rectangle.east);
    const querySphere =
      normRect.fullCircle || normRect.west > normRect.east
        ? new BoundingSphere(Cartesian3.ZERO, WGS84_A + 10000.0)
        : computeSectorBoundingSphere(
            normRect.west,
            rectangle.south,
            normRect.east,
            rectangle.north,
            -12000.0,
            9000.0,
          );
    const stack: OctreeNode[] = [root];
    while (stack.length > 0) {
      const node = stack.pop()!;
      const maxDist = node.boundingSphere.radius + querySphere.radius;
      if (
        Cartesian3.distanceSquared(
          node.boundingSphere.center,
          querySphere.center,
        ) >
        maxDist * maxDist
      ) {
        continue;
      }
      const cmds = node.commands as IndexedRegionItem[];
      for (let i = 0; i < cmds.length; i++) {
        const reg = cmds[i].region;
        if (rectangle.north < reg.south || rectangle.south > reg.north) {
          continue;
        }
        if (
          lonIntervalsOverlap(
            rectangle.west,
            rectangle.east,
            reg.west,
            reg.east,
          )
        ) {
          return true;
        }
      }
      if (!node.isLeaf && node.children) {
        for (let c = 0; c < 8; c++) {
          const child = node.children[c];
          if (child && child.totalCommandCount > 0) {
            stack.push(child);
          }
        }
      }
    }
    return false;
  }

  /**
   * Queries all regions overlapping `rectangle`, returning entries ordered by
   * ascending insertion index and splitting antimeridian-crossing regions into
   * non-wrapping `[west, π]` and `[-π, east]` sub-entries when needed.
   */
  queryRectangle(rectangle: GeographicRectLike): WaterRegionEntry[] {
    const count = this._regions.length;
    if (count === 0) {
      return [];
    }
    const candidates: IndexedRegionItem[] = [];
    if (count < OCTREE_MIN_REGIONS) {
      for (let i = 0; i < count; i++) {
        const reg = this._regions[i];
        if (rectangle.north < reg.south || rectangle.south > reg.north) {
          continue;
        }
        if (
          lonIntervalsOverlap(
            rectangle.west,
            rectangle.east,
            reg.west,
            reg.east,
          )
        ) {
          candidates.push({
            boundingVolume: BoundingSphere.fromPoints([]),
            region: reg,
            insertionIndex: i,
          });
        }
      }
    } else {
      const root = this._ensureOctree();
      const normRect = normalizeRegionLonBounds(rectangle.west, rectangle.east);
      const querySphere =
        normRect.fullCircle || normRect.west > normRect.east
          ? new BoundingSphere(Cartesian3.ZERO, WGS84_A + 10000.0)
          : computeSectorBoundingSphere(
              normRect.west,
              rectangle.south,
              normRect.east,
              rectangle.north,
              -12000.0,
              9000.0,
            );
      const seen = new Set<number>();
      const stack: OctreeNode[] = [root];
      while (stack.length > 0) {
        const node = stack.pop()!;
        const maxDist = node.boundingSphere.radius + querySphere.radius;
        if (
          Cartesian3.distanceSquared(
            node.boundingSphere.center,
            querySphere.center,
          ) >
          maxDist * maxDist
        ) {
          continue;
        }
        const cmds = node.commands as IndexedRegionItem[];
        for (let i = 0; i < cmds.length; i++) {
          const item = cmds[i];
          if (seen.has(item.insertionIndex)) {
            continue;
          }
          const reg = item.region;
          if (rectangle.north < reg.south || rectangle.south > reg.north) {
            continue;
          }
          if (
            lonIntervalsOverlap(
              rectangle.west,
              rectangle.east,
              reg.west,
              reg.east,
            )
          ) {
            seen.add(item.insertionIndex);
            candidates.push(item);
          }
        }
        if (!node.isLeaf && node.children) {
          for (let c = 0; c < 8; c++) {
            const child = node.children[c];
            if (child && child.totalCommandCount > 0) {
              stack.push(child);
            }
          }
        }
      }
      candidates.sort((a, b) => a.insertionIndex - b.insertionIndex);
    }
    const result: WaterRegionEntry[] = [];
    for (let i = 0; i < candidates.length; i++) {
      const reg = candidates[i].region;
      const norm = normalizeRegionLonBounds(reg.west, reg.east);
      if (norm.fullCircle) {
        result.push({ ...reg, west: -Math.PI, east: Math.PI });
      } else if (norm.west <= norm.east) {
        result.push({ ...reg, west: norm.west, east: norm.east });
      } else {
        if (rectangle.east >= norm.west && rectangle.west <= Math.PI) {
          result.push({ ...reg, west: norm.west, east: Math.PI });
        }
        if (rectangle.east >= -Math.PI && rectangle.west <= norm.east) {
          result.push({ ...reg, west: -Math.PI, east: norm.east });
        }
      }
    }
    return result;
  }
}

export default WaterRegionCollection;
