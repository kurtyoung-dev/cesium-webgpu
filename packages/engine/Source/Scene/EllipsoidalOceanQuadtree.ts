import {
  BoundingSphere,
  Cartesian3,
  Cartographic,
  Ellipsoid,
  EncodedCartesian3,
  JulianDate,
  VerticalExaggeration,
} from "@cesium/core";
import GeoidUndulationGrid from "../Core/GeoidUndulationGrid.js";
import MortonOrder from "../Core/MortonOrder.js";
import TideModel from "../Core/TideModel.js";
import ImplicitSubdivisionScheme from "./ImplicitSubdivisionScheme.js";
import ImplicitTileCoordinates from "./ImplicitTileCoordinates.js";
import {
  buildOceanLeafOctree,
  computeCdlodMorphFactor,
  createCdlodUnitGrid,
  morphCdlodGridUv,
  packOceanHullExclusionsImpl,
  queryOceanLeafAtCartographic,
  queryOceanLeavesInSphere,
} from "./OceanHullExclusions.ts";
import type OctreeNode from "./OctreeNode.js";
import { evaluateUnifiedTideMeters } from "./OceanTideAtlasHelper.js";
import WasmOceanQuadtreeBridge, {
  packCdlodLeavesGpuBuffer,
  type OceanCullingVolumeLike,
  type WasmTcg1AtlasLike,
} from "./WasmOceanQuadtreeBridge.ts";

export const WGS84_SEMI_MAJOR_A = 6378137.0;
export const WGS84_SEMI_MINOR_B = 6356752.3142451793;
export const WGS84_ECCENTRICITY_SQ =
  1.0 -
  (WGS84_SEMI_MINOR_B * WGS84_SEMI_MINOR_B) /
    (WGS84_SEMI_MAJOR_A * WGS84_SEMI_MAJOR_A);

export const CDLOD_GRID_QUADS = 64;
export const CDLOD_MAX_LEVEL = 15;
export const CDLOD_NODE_STRIDE_FLOATS = 20;
export const CDLOD_NODE_STRIDE_BYTES = CDLOD_NODE_STRIDE_FLOATS * 4;
export const CDLOD_MAX_GPU_NODES = 128;
export const CDLOD_MAX_INDIRECT_CANDIDATES = 1024;
export const CDLOD_NODE_BUFFER_BYTES =
  CDLOD_MAX_GPU_NODES * CDLOD_NODE_STRIDE_BYTES;
export const CDLOD_INDIRECT_NODE_BUFFER_BYTES =
  CDLOD_MAX_INDIRECT_CANDIDATES * CDLOD_NODE_STRIDE_BYTES;
export const CDLOD_DEFAULT_MAX_LEAVES = 116;
export const CDLOD_MORPH_START_RATIO = 0.935;

export const MAX_OCEAN_HULL_EXCLUSIONS = 8;
export const HULL_EXCLUSION_STRIDE_FLOATS = 16;
export const HULL_EXCLUSION_STRIDE_BYTES = HULL_EXCLUSION_STRIDE_FLOATS * 4;
export const OCEAN_HULL_EXCLUSION_BUFFER_BYTES =
  MAX_OCEAN_HULL_EXCLUSIONS * HULL_EXCLUSION_STRIDE_BYTES;

const TWO_PI = Math.PI * 2.0;
const HALF_PI = Math.PI * 0.5;

export type OceanQuadtreeCornerTides = Record<
  "sw" | "se" | "nw" | "ne",
  number
>;

export interface OceanHarmonicTideModelLike {
  evaluateHeight?: (time: JulianDate, lonRad: number, latRad: number) => number;
  equilibriumHeight?: (
    time: JulianDate,
    lonRad: number,
    geocentricLatRad: number,
  ) => number;
}

export interface OceanTideAtlasGridLike extends WasmTcg1AtlasLike {
  createStation: () => { valid?: boolean };
  sampleInto: (lonDeg: number, latDeg: number, station: unknown) => void;
}

import type { OceanHullExclusionInput } from "./OceanHullExclusions.js";

export type { OceanHullExclusionInput };

export interface EllipsoidalOceanLeafNode {
  readonly level: number;
  readonly x: number;
  readonly y: number;
  readonly mortonIndex: number;
  readonly west: number;
  readonly south: number;
  readonly east: number;
  readonly north: number;
  readonly centerLonRad: number;
  readonly centerLatRad: number;
  readonly spanLonRad: number;
  readonly spanLatRad: number;
  readonly minDistanceToCamera: number;
  readonly morphStartMeters: number;
  readonly morphEndMeters: number;
  readonly relCamLonRad: number;
  readonly relCamLatRad: number;
  readonly rootIndex: 0 | 1;
  readonly coordinates: ImplicitTileCoordinates;
  readonly anchorWC: Cartesian3;
  readonly centerHigh: Cartesian3;
  readonly centerLow: Cartesian3;
  readonly anchorRTE: Cartesian3;
  readonly cornerTides: OceanQuadtreeCornerTides;
}

export interface EllipsoidalOceanSelectionOptions {
  cameraPositionWC: Cartesian3;
  ellipsoid?: Ellipsoid;
  time?: JulianDate;
  tideModel?: OceanHarmonicTideModelLike;
  tideAtlas?: OceanTideAtlasGridLike;
  tideCallback?: (positionWC: Cartesian3, time: JulianDate) => number;
  tideEnabled?: boolean;
  tideExaggeration?: number;
  surgeHeightMeters?: number;
  verticalDatum?: string;
  geoidUndulationMeters?: number;
  verticalExaggeration?: number;
  verticalExaggerationRelativeHeight?: number;
  maxLevel?: number;
  maxLeaves?: number;
  cullingVolume?: OceanCullingVolumeLike;
}

function wrapDeltaLongitude(deltaRad: number): number {
  const d = deltaRad % TWO_PI;
  return d > Math.PI ? d - TWO_PI : d < -Math.PI ? d + TWO_PI : d;
}

function clampLongitudeToInterval(
  lonRad: number,
  westRad: number,
  eastRad: number,
): number {
  const mid = 0.5 * (westRad + eastRad),
    halfSpan = 0.5 * (eastRad - westRad);
  const d = wrapDeltaLongitude(lonRad - mid);
  return d <= -halfSpan ? westRad : d >= halfSpan ? eastRad : mid + d;
}

export function wgs84GeodeticToCartesianF64(
  lonRad: number,
  latRad: number,
  heightMeters = 0.0,
  result: Cartesian3 = new Cartesian3(),
): Cartesian3 {
  const sinPhi = Math.sin(latRad);
  const cosPhi = Math.cos(latRad);
  const sinLam = Math.sin(lonRad);
  const cosLam = Math.cos(lonRad);
  const nPhi =
    WGS84_SEMI_MAJOR_A /
    Math.sqrt(1.0 - WGS84_ECCENTRICITY_SQ * sinPhi * sinPhi);
  const r = (nPhi + heightMeters) * cosPhi;
  result.x = r * cosLam;
  result.y = r * sinLam;
  result.z = (nPhi * (1.0 - WGS84_ECCENTRICITY_SQ) + heightMeters) * sinPhi;
  return result;
}

export function wgs84GeodeticSurfaceNormal(
  lonRad: number,
  latRad: number,
  result: Cartesian3 = new Cartesian3(),
): Cartesian3 {
  const sinPhi = Math.sin(latRad);
  const cosPhi = Math.cos(latRad);
  result.x = cosPhi * Math.cos(lonRad);
  result.y = cosPhi * Math.sin(lonRad);
  result.z = sinPhi;
  return result;
}

/**
 * Evaluates the exact half-angle trigonometric offset
 * `X(lon0 + dLon, lat0 + dLat, 0) - X(lon0, lat0, 0)` on the WGS84 oblate
 * spheroid without subtracting Earth-radius quantities, matching the WGSL
 * `OCEAN_ELLIPSOIDAL_CDLOD` vertex reconstruction law.
 */
export function evaluateWgs84HalfAngleOffset(
  lon0Rad: number,
  lat0Rad: number,
  dLonRad: number,
  dLatRad: number,
  quantizeF32 = false,
): Cartesian3 {
  const q = quantizeF32 ? Math.fround : (v: number) => v;
  const a = q(WGS84_SEMI_MAJOR_A);
  const e2 = q(WGS84_ECCENTRICITY_SQ);
  const oneMinusE2 = q(1.0 - WGS84_ECCENTRICITY_SQ);

  const lon0 = q(lon0Rad);
  const lat0 = q(lat0Rad);
  const dLon = q(dLonRad);
  const dLat = q(dLatRad);
  const lon = q(lon0 + dLon);
  const lat = q(lat0 + dLat);

  const sinLat0 = q(Math.sin(lat0));
  const cosLat0 = q(Math.cos(lat0));
  const sinLat = q(Math.sin(lat));
  const cosLat = q(Math.cos(lat));
  const sinLon = q(Math.sin(lon));
  const cosLon = q(Math.cos(lon));

  const denom0 = q(Math.sqrt(q(1.0 - q(e2 * q(sinLat0 * sinLat0)))));
  const denom1 = q(Math.sqrt(q(1.0 - q(e2 * q(sinLat * sinLat)))));
  const n0 = q(a / denom0);
  const sinSumLat = q(Math.sin(q(lat + lat0)));
  const sinDiffLat = q(Math.sin(dLat));
  const deltaN = q(
    q(q(a * e2) * q(sinSumLat * sinDiffLat)) /
      q(q(denom0 * denom1) * q(denom0 + denom1)),
  );

  const halfDLat = q(dLat * 0.5);
  const sinHalfDLat = q(Math.sin(halfDLat));
  const sinMidLat = q(Math.sin(q(lat0 + halfDLat)));
  const cosMidLat = q(Math.cos(q(lat0 + halfDLat)));

  const deltaCosLat = q(-2.0 * q(sinMidLat * sinHalfDLat));
  const deltaSinLat = q(2.0 * q(cosMidLat * sinHalfDLat));

  const r0 = q(n0 * cosLat0);
  const deltaR = q(q(deltaN * cosLat) + q(n0 * deltaCosLat));

  const halfDLon = q(dLon * 0.5);
  const sinHalfDLon = q(Math.sin(halfDLon));
  const sinMidLon = q(Math.sin(q(lon0 + halfDLon)));
  const cosMidLon = q(Math.cos(q(lon0 + halfDLon)));

  const deltaCosLon = q(-2.0 * q(sinMidLon * sinHalfDLon));
  const deltaSinLon = q(2.0 * q(cosMidLon * sinHalfDLon));

  const dx = q(q(deltaR * cosLon) + q(r0 * deltaCosLon));
  const dy = q(q(deltaR * sinLon) + q(r0 * deltaSinLon));
  const dz = q(oneMinusE2 * q(q(deltaN * sinLat) + q(n0 * deltaSinLat)));
  return new Cartesian3(dx, dy, dz);
}

export { computeCdlodMorphFactor, morphCdlodGridUv, createCdlodUnitGrid };

/**
 * Packs up to `MAX_OCEAN_HULL_EXCLUSIONS` (`8`) ship waterplane OBB wave
 * exclusion zones (`16` floats / `64` bytes per hull).
 */
export function packOceanHullExclusions(
  hulls: ReadonlyArray<OceanHullExclusionInput> | undefined,
  ellipsoid: Ellipsoid = Ellipsoid.WGS84,
  outFloats: Float32Array = new Float32Array(
    MAX_OCEAN_HULL_EXCLUSIONS * HULL_EXCLUSION_STRIDE_FLOATS,
  ),
): number {
  return packOceanHullExclusionsImpl(hulls, ellipsoid, outFloats);
}

interface CandidateNode {
  rootIndex: 0 | 1;
  level: number;
  x: number;
  y: number;
  west: number;
  south: number;
  east: number;
  north: number;
  minDist: number;
  visible: boolean;
}

const scratchCartographic = new Cartographic();
const scratchClosestWC = new Cartesian3();
const scratchBoundingCenterWC = new Cartesian3();
const scratchCornerWC = new Cartesian3();
const scratchNormalWC = new Cartesian3();
const scratchSphere = new BoundingSphere();
const scratchAnchorEnc = { high: new Cartesian3(), low: new Cartesian3() };

function levelBaseSpanMeters(level: number): number {
  return (Math.PI * WGS84_SEMI_MAJOR_A) / (1 << level);
}

function computeSplitScaleFactor(cameraAltitudeMeters: number): number {
  const safeAlt = Math.max(0.0, cameraAltitudeMeters);
  const orbitalFactor =
    (safeAlt + WGS84_SEMI_MAJOR_A * 0.28) / (0.34 * WGS84_SEMI_MAJOR_A);
  return Math.max(1.65, orbitalFactor);
}

function levelSplitRangeMeters(level: number, splitScale: number): number {
  return splitScale * levelBaseSpanMeters(level);
}

function buildCandidate(
  rootIndex: 0 | 1,
  level: number,
  x: number,
  y: number,
  cameraPosWC: Cartesian3,
  camLonRad: number,
  camLatRad: number,
  cullingVolume?: EllipsoidalOceanSelectionOptions["cullingVolume"],
  out?: CandidateNode,
): CandidateNode {
  const invDim = 1.0 / (1 << level);
  const rootWest = rootIndex === 0 ? -Math.PI : 0.0;
  const spanLon = Math.PI * invDim;
  const spanLat = Math.PI * invDim;
  const west = rootWest + x * spanLon;
  const east = west + spanLon;
  const south = -HALF_PI + y * spanLat;
  const north = south + spanLat;

  const clampedLon = clampLongitudeToInterval(camLonRad, west, east);
  const clampedLat = Math.max(south, Math.min(north, camLatRad));
  wgs84GeodeticToCartesianF64(clampedLon, clampedLat, 0.0, scratchClosestWC);
  const minDist = Cartesian3.distance(cameraPosWC, scratchClosestWC);

  const centerLon = 0.5 * (west + east);
  const centerLat = 0.5 * (south + north);
  const boundingCenter = wgs84GeodeticToCartesianF64(
    centerLon,
    centerLat,
    0.0,
    scratchBoundingCenterWC,
  );

  let maxCornerDistSq = 0.0,
    maxHorizonDot = -Infinity;
  wgs84GeodeticSurfaceNormal(clampedLon, clampedLat, scratchNormalWC);
  const closestDot =
    (cameraPosWC.x - scratchClosestWC.x) * scratchNormalWC.x +
    (cameraPosWC.y - scratchClosestWC.y) * scratchNormalWC.y +
    (cameraPosWC.z - scratchClosestWC.z) * scratchNormalWC.z;
  if (closestDot > maxHorizonDot) {
    maxHorizonDot = closestDot;
  }

  for (let i = 0; i < 5; i++) {
    const sLon = i === 4 ? centerLon : (i & 1) === 0 ? west : east;
    const sLat = i === 4 ? centerLat : i < 2 ? south : north;
    wgs84GeodeticToCartesianF64(sLon, sLat, 0.0, scratchCornerWC);
    const dx = scratchCornerWC.x - boundingCenter.x,
      dy = scratchCornerWC.y - boundingCenter.y,
      dz = scratchCornerWC.z - boundingCenter.z;
    const dSq = dx * dx + dy * dy + dz * dz;
    if (dSq > maxCornerDistSq) {
      maxCornerDistSq = dSq;
    }
    wgs84GeodeticSurfaceNormal(sLon, sLat, scratchNormalWC);
    const hDot =
      (cameraPosWC.x - scratchCornerWC.x) * scratchNormalWC.x +
      (cameraPosWC.y - scratchCornerWC.y) * scratchNormalWC.y +
      (cameraPosWC.z - scratchCornerWC.z) * scratchNormalWC.z;
    if (hDot > maxHorizonDot) {
      maxHorizonDot = hDot;
    }
  }

  const boundingRadius = Math.sqrt(maxCornerDistSq) + 60.0;
  const chordSagittaPad =
    WGS84_SEMI_MAJOR_A * (1.0 - Math.cos(Math.min(HALF_PI, spanLon * 0.5))) +
    80.0;
  let visible = maxHorizonDot >= -chordSagittaPad;

  if (visible && typeof cullingVolume?.computeVisibility === "function") {
    Cartesian3.clone(boundingCenter, scratchSphere.center);
    scratchSphere.radius = boundingRadius;
    if (cullingVolume.computeVisibility(scratchSphere) === -1) {
      visible = false;
    }
  }
  if (out) {
    out.rootIndex = rootIndex;
    out.level = level;
    out.x = x;
    out.y = y;
    out.west = west;
    out.south = south;
    out.east = east;
    out.north = north;
    out.minDist = minDist;
    out.visible = visible;
    return out;
  }
  return { rootIndex, level, x, y, west, south, east, north, minDist, visible };
}

/**
 * Adaptive WGS84 geodetic quadtree for whole-Earth spectral ocean rendering
 * (`ShaderDefineExt.OCEAN_ELLIPSOIDAL_CDLOD`). Produces a bounded list of
 * horizon- and frustum-culled active leaf nodes with dual-float RTE
 * `(centerHigh, centerLow)` anchors, continuous CDLOD morph intervals, and
 * reconciled 4-corner harmonic/equilibrium tides.
 */
export class EllipsoidalOceanQuadtree {
  private readonly _maxLevel: number;
  private readonly _maxLeaves: number;
  private _activeLeaves: EllipsoidalOceanLeafNode[] = [];
  private _leafOctree: OctreeNode | null = null;
  private _leafOctreeEllipsoid: Ellipsoid = Ellipsoid.WGS84;
  private _packedGpuData = new Float32Array(
    CDLOD_MAX_GPU_NODES * CDLOD_NODE_STRIDE_FLOATS,
  );
  private readonly _wasmBridge = new WasmOceanQuadtreeBridge();
  private readonly _candidatePool: CandidateNode[] = [];
  private _candidateCursor = 0;
  private readonly _levelNodesA: CandidateNode[] = [];
  private readonly _levelNodesB: CandidateNode[] = [];
  private readonly _finalCandidates: CandidateNode[] = [];

  private _acquireCandidate(): CandidateNode {
    if (this._candidateCursor < this._candidatePool.length) {
      return this._candidatePool[this._candidateCursor++]!;
    }
    const slot = buildCandidate(0, 0, 0, 0, scratchAnchorEnc.high, 0, 0);
    this._candidatePool.push(slot);
    this._candidateCursor++;
    return slot;
  }

  constructor(options?: { maxLevel?: number; maxLeaves?: number }) {
    this._maxLevel = Math.max(
      1,
      Math.min(CDLOD_MAX_LEVEL, options?.maxLevel ?? CDLOD_MAX_LEVEL),
    );
    this._maxLeaves = Math.max(
      16,
      Math.min(
        CDLOD_MAX_GPU_NODES,
        options?.maxLeaves ?? CDLOD_DEFAULT_MAX_LEAVES,
      ),
    );
  }
  get activeLeaves(): readonly EllipsoidalOceanLeafNode[] {
    return this._activeLeaves;
  }
  get packedGpuData(): Float32Array {
    return this._packedGpuData;
  }
  get wasmBridge(): WasmOceanQuadtreeBridge {
    return this._wasmBridge;
  }
  loadWasm(): Promise<boolean> {
    return this._wasmBridge.loadWasm();
  }
  destroy(): void {
    this._leafOctree = null;
    this._activeLeaves = [];
    this._wasmBridge.destroy();
  }

  selectNodes(
    options: EllipsoidalOceanSelectionOptions,
  ): readonly EllipsoidalOceanLeafNode[] {
    const ellipsoid = options.ellipsoid ?? Ellipsoid.WGS84;
    const cameraPosWC = options.cameraPositionWC;
    const useWasm =
      this._wasmBridge.wasmReady === true &&
      Math.abs(ellipsoid.maximumRadius - WGS84_SEMI_MAJOR_A) <= 1.0 &&
      Math.abs(ellipsoid.minimumRadius - WGS84_SEMI_MINOR_B) <= 1.0;
    const maxLevel = Math.max(
      1,
      Math.min(CDLOD_MAX_LEVEL, options.maxLevel ?? this._maxLevel),
    );
    const maxCap =
      (options.maxLeaves ?? 0) > CDLOD_MAX_GPU_NODES
        ? CDLOD_MAX_INDIRECT_CANDIDATES
        : CDLOD_MAX_GPU_NODES;
    const maxLeaves = Math.max(
      16,
      Math.min(maxCap, options.maxLeaves ?? this._maxLeaves),
    );
    const camCarto =
      ellipsoid.cartesianToCartographic(cameraPosWC, scratchCartographic) ??
      Cartographic.fromRadians(0.0, 0.0, 0.0, scratchCartographic);
    const camLonRad = camCarto.longitude,
      camLatRad = camCarto.latitude;
    const splitScale = computeSplitScaleFactor(Math.max(0.0, camCarto.height));
    this._candidateCursor = 0;
    let currentLevelNodes = this._levelNodesA;
    let nextLevelNodes = this._levelNodesB;
    currentLevelNodes.length = 0;
    for (const r of [0, 1] as const) {
      currentLevelNodes.push(
        buildCandidate(
          r,
          0,
          0,
          0,
          cameraPosWC,
          camLonRad,
          camLatRad,
          options.cullingVolume,
          this._acquireCandidate(),
        ),
      );
    }

    const finalCandidates = this._finalCandidates;
    finalCandidates.length = 0;
    for (let lvl = 0; lvl < maxLevel && currentLevelNodes.length > 0; lvl++) {
      currentLevelNodes.sort((a, b) => a.minDist - b.minDist);
      const childLevel = lvl + 1,
        splitRange = levelSplitRangeMeters(childLevel, splitScale);
      nextLevelNodes.length = 0;
      const wasmKids = useWasm
        ? this._wasmBridge.cullChildLevel(
            currentLevelNodes,
            childLevel,
            cameraPosWC,
            camLonRad,
            camLatRad,
            options.cullingVolume,
          )
        : null;
      let visIdx = 0;

      for (let i = 0; i < currentLevelNodes.length; i++) {
        const node = currentLevelNodes[i]!;
        if (!node.visible) {
          continue;
        }
        const kidBase = visIdx++ * 4;
        const projectedTotal =
          finalCandidates.length +
          nextLevelNodes.length +
          (currentLevelNodes.length - i - 1) +
          4;
        const shouldSplit =
          (node.minDist < splitRange ||
            (lvl < 3 && projectedTotal <= maxLeaves)) &&
          projectedTotal <= maxLeaves;
        if (!shouldSplit) {
          finalCandidates.push(node);
          continue;
        }
        for (let dy = 0; dy < 2; dy++) {
          for (let dx = 0; dx < 2; dx++) {
            const child =
              wasmKids?.[kidBase + dy * 2 + dx] ??
              buildCandidate(
                node.rootIndex,
                childLevel,
                node.x * 2 + dx,
                node.y * 2 + dy,
                cameraPosWC,
                camLonRad,
                camLatRad,
                options.cullingVolume,
                this._acquireCandidate(),
              );
            if (child.visible) {
              nextLevelNodes.push(child);
            }
          }
        }
      }
      const swap = currentLevelNodes;
      currentLevelNodes = nextLevelNodes;
      nextLevelNodes = swap;
    }

    for (const n of currentLevelNodes) {
      if (n.visible && finalCandidates.length < maxLeaves) {
        finalCandidates.push(n);
      }
    }

    while (finalCandidates.length < 60) {
      let minActiveLevel = maxLevel;
      for (let i = 0; i < finalCandidates.length; i++) {
        if (finalCandidates[i]!.level < minActiveLevel) {
          minActiveLevel = finalCandidates[i]!.level;
        }
      }
      let bestIdx = -1,
        bestRatio = -1.0;
      for (let i = 0; i < finalCandidates.length; i++) {
        const c = finalCandidates[i]!;
        if (c.level >= maxLevel || c.level > minActiveLevel + 3) {
          continue;
        }
        const childSplit = levelSplitRangeMeters(c.level + 1, splitScale);
        if (c.minDist > childSplit * 2.15 && c.level >= 3) {
          continue;
        }
        const ratio = levelBaseSpanMeters(c.level) / Math.max(c.minDist, 1.0);
        if (ratio > bestRatio) {
          bestRatio = ratio;
          bestIdx = i;
        }
      }
      if (bestIdx < 0 || finalCandidates.length + 3 > maxLeaves) {
        break;
      }
      const chosen = finalCandidates[bestIdx]!;
      const last = finalCandidates.pop()!;
      if (bestIdx < finalCandidates.length) {
        finalCandidates[bestIdx] = last;
      }
      for (let dy = 0; dy < 2; dy++) {
        for (let dx = 0; dx < 2; dx++) {
          const child = buildCandidate(
            chosen.rootIndex,
            chosen.level + 1,
            chosen.x * 2 + dx,
            chosen.y * 2 + dy,
            cameraPosWC,
            camLonRad,
            camLatRad,
            options.cullingVolume,
            this._acquireCandidate(),
          );
          if (child.visible) {
            finalCandidates.push(child);
          }
        }
      }
      if (finalCandidates.length === 0) {
        break;
      }
    }

    const finiteOr = (v: unknown, fallback: number): number =>
      typeof v === "number" && Number.isFinite(v) ? v : fallback;
    const tideEnabled = options.tideEnabled ?? true;
    const tideExag = options.tideExaggeration ?? 1.0;
    const surgeM = options.surgeHeightMeters ?? 0.0;
    const hasExplicitGeoid =
      typeof options.geoidUndulationMeters === "number" &&
      Number.isFinite(options.geoidUndulationMeters);
    const explicitGeoidM = hasExplicitGeoid
      ? options.geoidUndulationMeters
      : undefined;
    const geoidGrid = (
      GeoidUndulationGrid as unknown as {
        getEgm2008?: () => {
          sample?: (lon: number, lat: number) => number;
          sampleRadians?: (lon: number, lat: number) => number;
        };
      }
    ).getEgm2008?.();
    const usePerCornerGeoid =
      (options.verticalDatum === "GEOID" ||
        options.verticalDatum === "geoid") &&
      explicitGeoidM === undefined &&
      geoidGrid !== undefined;
    const datumShift = (explicitGeoidM ?? 0.0) + surgeM;
    const verticalScale = finiteOr(options.verticalExaggeration, 1.0);
    const verticalRelative = finiteOr(
      options.verticalExaggerationRelativeHeight,
      0.0,
    );
    const { time, tideModel, tideAtlas, tideCallback } = options;

    const finishCorner = (lon: number, lat: number, tideM: number): number => {
      let geoidM = explicitGeoidM ?? 0.0;
      if (usePerCornerGeoid && geoidGrid !== undefined) {
        const s =
          typeof geoidGrid.sample === "function"
            ? geoidGrid.sample(lon, lat)
            : geoidGrid.sampleRadians?.(lon, lat);
        geoidM = finiteOr(s, geoidM);
      }
      const total = geoidM + tideM + surgeM;
      return verticalScale !== 1.0
        ? finiteOr(
            VerticalExaggeration.getHeight(
              total,
              verticalScale,
              verticalRelative,
            ),
            total,
          )
        : total;
    };
    const finishScaled = (lon: number, lat: number, raw: unknown): number =>
      finishCorner(lon, lat, finiteOr(raw, 0.0) * tideExag);

    const evalCornerTide = (lonRad: number, latRad: number): number => {
      if (!tideEnabled || !time) {
        return finishCorner(lonRad, latRad, 0.0);
      }
      if (
        typeof tideModel?.equilibriumHeight === "function" &&
        typeof tideModel?.evaluateHeight !== "function" &&
        typeof tideCallback !== "function"
      ) {
        const gcLat = Math.atan(
          (1.0 - WGS84_ECCENTRICITY_SQ) * Math.tan(latRad),
        );
        return finishScaled(
          lonRad,
          latRad,
          tideModel.equilibriumHeight(time, lonRad, gcLat),
        );
      }
      const posWC = wgs84GeodeticToCartesianF64(
        lonRad,
        latRad,
        0.0,
        scratchCornerWC,
      );
      const unified = evaluateUnifiedTideMeters({
        time,
        posWC,
        lonRad,
        latRad,
        tideEnabled,
        tideExaggeration: tideExag,
        tideCallback,
        harmonicTideModel: tideModel,
        tideAtlas,
      });
      if (typeof unified === "number" && Number.isFinite(unified)) {
        return finishCorner(lonRad, latRad, unified);
      }
      if (typeof tideCallback === "function") {
        return finishScaled(lonRad, latRad, tideCallback(posWC, time));
      }
      if (typeof tideModel?.evaluateHeight === "function") {
        return finishScaled(
          lonRad,
          latRad,
          tideModel.evaluateHeight(time, lonRad, latRad),
        );
      }
      return finishScaled(
        lonRad,
        latRad,
        TideModel.equilibriumHeight(time, posWC),
      );
    };

    if (useWasm) {
      const wasmLeaves = this._wasmBridge.buildAndPackLeaves(
        finalCandidates,
        {
          cameraPosWC,
          camLonRad,
          camLatRad,
          splitScale,
          maxLevel,
          tideEnabled,
          time,
          datumShift,
          tideExag,
          hasCustomTideEvaluator:
            usePerCornerGeoid ||
            verticalScale !== 1.0 ||
            typeof tideModel?.evaluateHeight === "function" ||
            typeof tideModel?.equilibriumHeight === "function" ||
            typeof tideCallback === "function",
          tideAtlas,
          evalFallbackCorner: evalCornerTide,
        },
        this._packedGpuData,
      );
      if (Array.isArray(wasmLeaves)) {
        this._activeLeaves = wasmLeaves;
        this._leafOctree = null;
        this._leafOctreeEllipsoid = ellipsoid;
        return wasmLeaves;
      }
    }

    const leaves: EllipsoidalOceanLeafNode[] = finalCandidates.map((c) => {
      const mortonIndex = MortonOrder.encode2D(c.x, c.y);
      const coordinates = new ImplicitTileCoordinates({
        subdivisionScheme: ImplicitSubdivisionScheme.QUADTREE,
        subtreeLevels: maxLevel + 1,
        level: c.level,
        x: c.x,
        y: c.y,
      });
      const centerLonRad = 0.5 * (c.west + c.east),
        centerLatRad = 0.5 * (c.south + c.north);
      const spanLonRad = c.east - c.west,
        spanLatRad = c.north - c.south;
      const anchorWC = wgs84GeodeticToCartesianF64(
        centerLonRad,
        centerLatRad,
        0.0,
      );
      EncodedCartesian3.fromCartesian(anchorWC, scratchAnchorEnc);
      const centerHigh = Cartesian3.clone(scratchAnchorEnc.high),
        centerLow = Cartesian3.clone(scratchAnchorEnc.low);
      const anchorRTE = Cartesian3.subtract(
        anchorWC,
        cameraPosWC,
        new Cartesian3(),
      );
      const morphEndMeters =
        c.level === 0 ? 1.0e12 : levelSplitRangeMeters(c.level, splitScale);
      const morphStartMeters =
        c.level === 0 ? 0.9e12 : morphEndMeters * CDLOD_MORPH_START_RATIO;
      const cornerTides: OceanQuadtreeCornerTides = {
        sw: evalCornerTide(c.west, c.south),
        se: evalCornerTide(c.east, c.south),
        nw: evalCornerTide(c.west, c.north),
        ne: evalCornerTide(c.east, c.north),
      };
      return {
        ...c,
        mortonIndex,
        coordinates,
        centerLonRad,
        centerLatRad,
        spanLonRad,
        spanLatRad,
        anchorWC,
        centerHigh,
        centerLow,
        anchorRTE,
        minDistanceToCamera: c.minDist,
        morphStartMeters,
        morphEndMeters,
        relCamLonRad: wrapDeltaLongitude(centerLonRad - camLonRad),
        relCamLatRad: centerLatRad - camLatRad,
        cornerTides,
      };
    });

    reconcileCoarseEdgeCornerTides(leaves);
    const neededFloats = leaves.length * CDLOD_NODE_STRIDE_FLOATS;
    if (neededFloats > this._packedGpuData.length) {
      const cap = CDLOD_MAX_INDIRECT_CANDIDATES * CDLOD_NODE_STRIDE_FLOATS;
      this._packedGpuData = new Float32Array(Math.min(cap, neededFloats));
    }
    packCdlodLeavesGpuBuffer(leaves, this._packedGpuData);
    this._activeLeaves = leaves;
    this._leafOctree = null;
    this._leafOctreeEllipsoid = ellipsoid;
    return leaves;
  }

  private _ensureLeafOctree(): OctreeNode {
    if (this._leafOctree === null) {
      this._leafOctree = buildOceanLeafOctree(
        this._activeLeaves,
        this._leafOctreeEllipsoid,
      );
    }
    return this._leafOctree;
  }

  queryLeafAtCartographic(
    longitudeRadians: number,
    latitudeRadians: number,
    heightMeters = 0.0,
  ): EllipsoidalOceanLeafNode | undefined {
    if (this._activeLeaves.length === 0) {
      return undefined;
    }
    return queryOceanLeafAtCartographic(
      this._ensureLeafOctree(),
      longitudeRadians,
      latitudeRadians,
      heightMeters,
      this._leafOctreeEllipsoid,
    );
  }

  queryLeavesInSphere(
    centerWC: Cartesian3,
    radiusMeters: number,
  ): EllipsoidalOceanLeafNode[] {
    if (this._activeLeaves.length === 0) {
      return [];
    }
    return queryOceanLeavesInSphere(
      this._ensureLeafOctree(),
      centerWC,
      radiusMeters,
    );
  }
}

const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
const spatialKey = (lvl: number, gx: number, y: number): number =>
  lvl * 4294967296 + gx * 65536 + y;

function reconcileCoarseEdgeCornerTides(
  leaves: EllipsoidalOceanLeafNode[],
): void {
  if (leaves.length < 2) {
    return;
  }
  const buckets: EllipsoidalOceanLeafNode[][] = Array.from(
    { length: CDLOD_MAX_LEVEL + 1 },
    (): EllipsoidalOceanLeafNode[] => [],
  );
  const table = new Map<number, EllipsoidalOceanLeafNode>();
  let levelMask = 0;
  for (let i = 0; i < leaves.length; i++) {
    const lf = leaves[i]!;
    const lvl = Math.max(0, Math.min(CDLOD_MAX_LEVEL, lf.level | 0));
    buckets[lvl]!.push(lf);
    levelMask |= 1 << lvl;
    table.set(spatialKey(lvl, (lf.rootIndex << lvl) + lf.x, lf.y), lf);
  }
  for (let fLvl = 1; fLvl <= CDLOD_MAX_LEVEL; fLvl++) {
    const fineList = buckets[fLvl]!;
    if (fineList.length === 0) {
      continue;
    }
    const dim = 1 << fLvl;
    const twoDim = dim << 1;
    for (let fi = 0; fi < fineList.length; fi++) {
      const f = fineList[fi]!;
      const gx = (f.rootIndex << fLvl) + f.x;
      const fy = f.y;
      for (let cLvl = 0; cLvl < fLvl; cLvl++) {
        if ((levelMask & (1 << cLvl)) === 0) {
          continue;
        }
        const shift = fLvl - cLvl;
        const mask = (1 << shift) - 1;
        const inv = 1.0 / (1 << shift);
        const ft = f.cornerTides;
        if ((gx & mask) === 0) {
          const wGx = gx === 0 ? twoDim - 1 : gx - 1;
          const c = table.get(spatialKey(cLvl, wGx >>> shift, fy >>> shift));
          if (c) {
            const ly = fy & mask,
              ct = c.cornerTides;
            ft.sw = lerp(ct.se, ct.ne, ly * inv);
            ft.nw = lerp(ct.se, ct.ne, (ly + 1) * inv);
          }
        }
        if (((gx + 1) & mask) === 0) {
          const eGx = gx + 1 === twoDim ? 0 : gx + 1;
          const c = table.get(spatialKey(cLvl, eGx >>> shift, fy >>> shift));
          if (c) {
            const ly = fy & mask,
              ct = c.cornerTides;
            ft.se = lerp(ct.sw, ct.nw, ly * inv);
            ft.ne = lerp(ct.sw, ct.nw, (ly + 1) * inv);
          }
        }
        if (fy > 0 && (fy & mask) === 0) {
          const c = table.get(
            spatialKey(cLvl, gx >>> shift, (fy - 1) >>> shift),
          );
          if (c) {
            const lx = gx & mask,
              ct = c.cornerTides;
            ft.sw = lerp(ct.nw, ct.ne, lx * inv);
            ft.se = lerp(ct.nw, ct.ne, (lx + 1) * inv);
          }
        }
        if (fy + 1 < dim && ((fy + 1) & mask) === 0) {
          const c = table.get(
            spatialKey(cLvl, gx >>> shift, (fy + 1) >>> shift),
          );
          if (c) {
            const lx = gx & mask,
              ct = c.cornerTides;
            ft.nw = lerp(ct.sw, ct.se, lx * inv);
            ft.ne = lerp(ct.sw, ct.se, (lx + 1) * inv);
          }
        }
      }
    }
  }
}

export default EllipsoidalOceanQuadtree;
