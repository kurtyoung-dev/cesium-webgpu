/**
 * Companion CDLOD quadtree candidate construction, 2:1 level-balance draining
 * and safe post-balance refinement extracted from
 * `EllipsoidalOceanQuadtree.ts` to keep the host strictly below the 950-line
 * cap (`ocean-compute-fastpaths.spec.mjs:477,480`). The neighbour edge masks
 * and morph start live in `EllipsoidalOceanQuadtreeSeams.ts`.
 *
 * Zero circular runtime imports from `EllipsoidalOceanQuadtree.ts`.
 *
 * @module OceanCdlodBalanceHelper
 */
import { BoundingSphere, Cartesian3 } from "@cesium/core";
import type {
  CandidateNode,
  EllipsoidalOceanSelectionOptions,
} from "./EllipsoidalOceanQuadtreeTypes.js";

const WGS84_A = 6378137.0;
const WGS84_B = 6356752.3142451793;
const WGS84_E2 = 1.0 - (WGS84_B * WGS84_B) / (WGS84_A * WGS84_A);
const TWO_PI = Math.PI * 2.0;
const HALF_PI = Math.PI * 0.5;

const scratchClosestWC = new Cartesian3();
const scratchBoundingCenterWC = new Cartesian3();
const scratchCornerWC = new Cartesian3();
const scratchNormalWC = new Cartesian3();
const scratchSphere = new BoundingSphere();
const scratchToSplitIndices: number[] = [];
const scratchSeenSplit = new Set<number>();

function wrapDeltaLon(deltaRad: number): number {
  const d = deltaRad % TWO_PI;
  return d > Math.PI ? d - TWO_PI : d < -Math.PI ? d + TWO_PI : d;
}

function clampLonToInterval(
  lonRad: number,
  westRad: number,
  eastRad: number,
): number {
  const mid = 0.5 * (westRad + eastRad);
  const halfSpan = 0.5 * (eastRad - westRad);
  const d = wrapDeltaLon(lonRad - mid);
  return d <= -halfSpan ? westRad : d >= halfSpan ? eastRad : mid + d;
}

function geodeticToCartesianF64(
  lonRad: number,
  latRad: number,
  result: Cartesian3,
): Cartesian3 {
  const sinPhi = Math.sin(latRad);
  const cosPhi = Math.cos(latRad);
  const nPhi = WGS84_A / Math.sqrt(1.0 - WGS84_E2 * sinPhi * sinPhi);
  const r = nPhi * cosPhi;
  result.x = r * Math.cos(lonRad);
  result.y = r * Math.sin(lonRad);
  result.z = nPhi * (1.0 - WGS84_E2) * sinPhi;
  return result;
}

function geodeticSurfaceNormal(
  lonRad: number,
  latRad: number,
  result: Cartesian3,
): Cartesian3 {
  const cosPhi = Math.cos(latRad);
  result.x = cosPhi * Math.cos(lonRad);
  result.y = cosPhi * Math.sin(lonRad);
  result.z = Math.sin(latRad);
  return result;
}

function nodeSpatialKey(lvl: number, gx: number, y: number): number {
  return lvl * 4294967296 + gx * 65536 + y;
}

export function levelBaseSpanMeters(level: number): number {
  return (Math.PI * WGS84_A) / (1 << level);
}

export function computeSplitScaleFactor(cameraAltitudeMeters: number): number {
  const safeAlt = Math.max(0.0, cameraAltitudeMeters);
  const orbitalFactor = (safeAlt + WGS84_A * 0.28) / (0.34 * WGS84_A);
  return Math.max(1.65, orbitalFactor);
}

export function levelSplitRangeMeters(
  level: number,
  splitScale: number,
): number {
  return splitScale * levelBaseSpanMeters(level);
}

export function buildCandidate(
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

  const clampedLon = clampLonToInterval(camLonRad, west, east);
  const clampedLat = Math.max(south, Math.min(north, camLatRad));
  geodeticToCartesianF64(clampedLon, clampedLat, scratchClosestWC);
  const minDist = Cartesian3.distance(cameraPosWC, scratchClosestWC);

  const centerLon = 0.5 * (west + east);
  const centerLat = 0.5 * (south + north);
  const boundingCenter = geodeticToCartesianF64(
    centerLon,
    centerLat,
    scratchBoundingCenterWC,
  );

  let maxCornerDistSq = 0.0;
  let maxHorizonDot = -Infinity;
  geodeticSurfaceNormal(clampedLon, clampedLat, scratchNormalWC);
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
    geodeticToCartesianF64(sLon, sLat, scratchCornerWC);
    const dx = scratchCornerWC.x - boundingCenter.x;
    const dy = scratchCornerWC.y - boundingCenter.y;
    const dz = scratchCornerWC.z - boundingCenter.z;
    const dSq = dx * dx + dy * dy + dz * dz;
    if (dSq > maxCornerDistSq) {
      maxCornerDistSq = dSq;
    }
    geodeticSurfaceNormal(sLon, sLat, scratchNormalWC);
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
    WGS84_A * (1.0 - Math.cos(Math.min(HALF_PI, spanLon * 0.5))) + 80.0;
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
 * Drains ALL 2:1 quadtree level-balance violations before leaf packing so every
 * LOD seam snaps cleanly via the 8-bit bidirectional edge mask with zero
 * T-junctions or 2-level vertical tears near meridians.
 */
export function drainCdlod2To1BalanceViolations(
  finalCandidates: CandidateNode[],
  maxLeaves: number,
  lookup: Map<number, number>,
  buildChild: (
    rootIndex: 0 | 1,
    level: number,
    x: number,
    y: number,
  ) => CandidateNode,
): void {
  for (
    let pass = 0;
    pass < 48 && finalCandidates.length + 3 <= maxLeaves;
    pass++
  ) {
    lookup.clear();
    let lvlMask = 0;
    for (let i = 0; i < finalCandidates.length; i++) {
      const c = finalCandidates[i]!;
      const lvl = c.level;
      lvlMask |= 1 << lvl;
      lookup.set(nodeSpatialKey(lvl, (c.rootIndex << lvl) + c.x, c.y), i);
    }
    const toSplitIndices = scratchToSplitIndices;
    toSplitIndices.length = 0;
    const seenSplit = scratchSeenSplit;
    seenSplit.clear();
    for (let i = 0; i < finalCandidates.length; i++) {
      const f = finalCandidates[i]!;
      const fLvl = f.level;
      if (fLvl < 2) {
        continue;
      }
      const dim = 1 << fLvl;
      const twoDim = dim << 1;
      const gx = (f.rootIndex << fLvl) + f.x;
      const fy = f.y;
      for (let cLvl = 0; cLvl <= fLvl - 2; cLvl++) {
        if ((lvlMask & (1 << cLvl)) === 0) {
          continue;
        }
        const shift = fLvl - cLvl;
        const mask = (1 << shift) - 1;
        if ((gx & mask) === 0) {
          const wGx = gx === 0 ? twoDim - 1 : gx - 1;
          const idx = lookup.get(
            nodeSpatialKey(cLvl, wGx >>> shift, fy >>> shift),
          );
          if (idx !== undefined && !seenSplit.has(idx)) {
            seenSplit.add(idx);
            toSplitIndices.push(idx);
          }
        }
        if (((gx + 1) & mask) === 0) {
          const eGx = gx + 1 === twoDim ? 0 : gx + 1;
          const idx = lookup.get(
            nodeSpatialKey(cLvl, eGx >>> shift, fy >>> shift),
          );
          if (idx !== undefined && !seenSplit.has(idx)) {
            seenSplit.add(idx);
            toSplitIndices.push(idx);
          }
        }
        if (fy > 0 && (fy & mask) === 0) {
          const idx = lookup.get(
            nodeSpatialKey(cLvl, gx >>> shift, (fy - 1) >>> shift),
          );
          if (idx !== undefined && !seenSplit.has(idx)) {
            seenSplit.add(idx);
            toSplitIndices.push(idx);
          }
        }
        if (fy + 1 < dim && ((fy + 1) & mask) === 0) {
          const idx = lookup.get(
            nodeSpatialKey(cLvl, gx >>> shift, (fy + 1) >>> shift),
          );
          if (idx !== undefined && !seenSplit.has(idx)) {
            seenSplit.add(idx);
            toSplitIndices.push(idx);
          }
        }
      }
    }
    if (toSplitIndices.length === 0) {
      break;
    }
    // Split highest indices first so swap-pop never invalidates pending indices.
    toSplitIndices.sort((a, b) => b - a);
    for (
      let s = 0;
      s < toSplitIndices.length && finalCandidates.length + 3 <= maxLeaves;
      s++
    ) {
      const splitIdx = toSplitIndices[s]!;
      const chosen = finalCandidates[splitIdx]!;
      const last = finalCandidates.pop()!;
      if (splitIdx < finalCandidates.length) {
        finalCandidates[splitIdx] = last;
      }
      for (let dy = 0; dy < 2; dy++) {
        for (let dx = 0; dx < 2; dx++) {
          const child = buildChild(
            chosen.rootIndex,
            chosen.level + 1,
            chosen.x * 2 + dx,
            chosen.y * 2 + dy,
          );
          if (child.visible) {
            finalCandidates.push(child);
          }
        }
      }
    }
  }
}

/**
 * Reclaims leftover reserved budget up to `maxLeaves` after 2:1 balance drain
 * by ONLY splitting a candidate when none of its 4 cardinal neighbors lives at
 * any coarser active level `0 <= pLvl < c.level` (mathematically preserving
 * `viol === 0, maxJump <= 1` even under tight `maxLeaves`).
 */
export function refineBalancedCdlodLeaves(
  finalCandidates: CandidateNode[],
  maxLeaves: number,
  maxLevel: number,
  splitScale: number,
  lookup: Map<number, number>,
  buildChild: (
    rootIndex: 0 | 1,
    level: number,
    x: number,
    y: number,
  ) => CandidateNode,
): void {
  while (finalCandidates.length + 3 <= maxLeaves) {
    lookup.clear();
    let lvlMask = 0;
    for (let i = 0; i < finalCandidates.length; i++) {
      const c = finalCandidates[i]!;
      const lvl = c.level;
      lvlMask |= 1 << lvl;
      lookup.set(nodeSpatialKey(lvl, (c.rootIndex << lvl) + c.x, c.y), i);
    }

    let bestIdx = -1;
    let bestRatio = -1.0;
    for (let i = 0; i < finalCandidates.length; i++) {
      const c = finalCandidates[i]!;
      if (c.level >= maxLevel) {
        continue;
      }
      const childSplit = levelSplitRangeMeters(c.level + 1, splitScale);
      if (c.minDist > childSplit * 2.15 && c.level >= 3) {
        continue;
      }
      let hasCoarserNeighbor = false;
      if (c.level > 0) {
        const fLvl = c.level;
        const dim = 1 << fLvl;
        const twoDim = dim << 1;
        const gx = (c.rootIndex << fLvl) + c.x;
        const fy = c.y;
        for (let pLvl = 0; pLvl < fLvl; pLvl++) {
          if ((lvlMask & (1 << pLvl)) === 0) {
            continue;
          }
          const shift = fLvl - pLvl;
          const mask = (1 << shift) - 1;
          if ((gx & mask) === 0) {
            const wGx = gx === 0 ? twoDim - 1 : gx - 1;
            if (lookup.has(nodeSpatialKey(pLvl, wGx >>> shift, fy >>> shift))) {
              hasCoarserNeighbor = true;
              break;
            }
          }
          if (((gx + 1) & mask) === 0) {
            const eGx = gx + 1 === twoDim ? 0 : gx + 1;
            if (lookup.has(nodeSpatialKey(pLvl, eGx >>> shift, fy >>> shift))) {
              hasCoarserNeighbor = true;
              break;
            }
          }
          if (fy > 0 && (fy & mask) === 0) {
            if (
              lookup.has(nodeSpatialKey(pLvl, gx >>> shift, (fy - 1) >>> shift))
            ) {
              hasCoarserNeighbor = true;
              break;
            }
          }
          if (fy + 1 < dim && ((fy + 1) & mask) === 0) {
            if (
              lookup.has(nodeSpatialKey(pLvl, gx >>> shift, (fy + 1) >>> shift))
            ) {
              hasCoarserNeighbor = true;
              break;
            }
          }
        }
      }
      if (hasCoarserNeighbor) {
        continue;
      }
      const ratio = levelBaseSpanMeters(c.level) / Math.max(c.minDist, 1.0);
      if (ratio > bestRatio) {
        bestRatio = ratio;
        bestIdx = i;
      }
    }
    if (bestIdx < 0) {
      break;
    }
    const chosen = finalCandidates[bestIdx]!;
    const last = finalCandidates.pop()!;
    if (bestIdx < finalCandidates.length) {
      finalCandidates[bestIdx] = last;
    }
    for (let dy = 0; dy < 2; dy++) {
      for (let dx = 0; dx < 2; dx++) {
        const child = buildChild(
          chosen.rootIndex,
          chosen.level + 1,
          chosen.x * 2 + dx,
          chosen.y * 2 + dy,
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
}
