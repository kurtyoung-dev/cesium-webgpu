// Seam helpers for the ellipsoidal ocean quadtree: longitude wrapping across
// the antimeridian, the spatial key of a node, tide reconciliation along
// coarse-fine edges, and the neighbour edge masks and morph start written
// into the packed GPU node data.

import {
  CDLOD_MAX_LEVEL,
  CDLOD_MORPH_START_RATIO,
  CDLOD_NODE_STRIDE_FLOATS,
} from "./EllipsoidalOceanQuadtree.ts";
import type { EllipsoidalOceanLeafNode } from "./EllipsoidalOceanQuadtreeTypes.js";

const TWO_PI = Math.PI * 2.0;

export function wrapDeltaLongitude(deltaRad: number): number {
  const d = deltaRad % TWO_PI;
  return d > Math.PI ? d - TWO_PI : d < -Math.PI ? d + TWO_PI : d;
}

export function clampLongitudeToInterval(
  lonRad: number,
  westRad: number,
  eastRad: number,
): number {
  const mid = 0.5 * (westRad + eastRad),
    halfSpan = 0.5 * (eastRad - westRad);
  const d = wrapDeltaLongitude(lonRad - mid);
  return d <= -halfSpan ? westRad : d >= halfSpan ? eastRad : mid + d;
}

const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
export function spatialKey(lvl: number, gx: number, y: number): number {
  return lvl * 4294967296 + gx * 65536 + y;
}

export function reconcileCoarseEdgeCornerTides(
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

export function applyCdlodNeighborEdgeMasksAndMorph(
  leaves: EllipsoidalOceanLeafNode[],
  packedGpuData: Float32Array,
  table: Map<number, number>,
  masks: Uint16Array,
): void {
  const n = leaves.length;
  if (n === 0) {
    return;
  }
  table.clear();
  let levelMask = 0;
  for (let i = 0; i < n; i++) {
    masks[i] = 0;
    const lf = leaves[i]!;
    const lvl = Math.max(0, Math.min(CDLOD_MAX_LEVEL, lf.level | 0));
    levelMask |= 1 << lvl;
    table.set(spatialKey(lvl, (lf.rootIndex << lvl) + lf.x, lf.y), i);
  }
  for (let fi = 0; fi < n; fi++) {
    const f = leaves[fi]!;
    const fLvl = Math.max(0, Math.min(CDLOD_MAX_LEVEL, f.level | 0));
    if (fLvl < 1) {
      continue;
    }
    const dim = 1 << fLvl;
    const twoDim = dim << 1;
    const gx = (f.rootIndex << fLvl) + f.x;
    const fy = f.y;
    for (let cLvl = 0; cLvl < fLvl; cLvl++) {
      if ((levelMask & (1 << cLvl)) === 0) {
        continue;
      }
      const shift = fLvl - cLvl;
      const mask = (1 << shift) - 1;
      if ((gx & mask) === 0) {
        const wGx = gx === 0 ? twoDim - 1 : gx - 1;
        const cIdx = table.get(spatialKey(cLvl, wGx >>> shift, fy >>> shift));
        if (cIdx !== undefined) {
          masks[fi]! |= 1;
          masks[cIdx]! |= 32;
        }
      }
      if (((gx + 1) & mask) === 0) {
        const eGx = gx + 1 === twoDim ? 0 : gx + 1;
        const cIdx = table.get(spatialKey(cLvl, eGx >>> shift, fy >>> shift));
        if (cIdx !== undefined) {
          masks[fi]! |= 2;
          masks[cIdx]! |= 16;
        }
      }
      if (fy > 0 && (fy & mask) === 0) {
        const cIdx = table.get(
          spatialKey(cLvl, gx >>> shift, (fy - 1) >>> shift),
        );
        if (cIdx !== undefined) {
          masks[fi]! |= 4;
          masks[cIdx]! |= 128;
        }
      }
      if (fy + 1 < dim && ((fy + 1) & mask) === 0) {
        const cIdx = table.get(
          spatialKey(cLvl, gx >>> shift, (fy + 1) >>> shift),
        );
        if (cIdx !== undefined) {
          masks[fi]! |= 8;
          masks[cIdx]! |= 64;
        }
      }
    }
  }
  for (let i = 0; i < n; i++) {
    const base = i * CDLOD_NODE_STRIDE_FLOATS;
    packedGpuData[base + 7] = masks[i]!;
    if (leaves[i]!.level > 0) {
      const morphEnd = packedGpuData[base + 13]!;
      const morphStart = morphEnd * CDLOD_MORPH_START_RATIO;
      packedGpuData[base + 12] = morphStart;
      (leaves[i] as { morphStartMeters: number }).morphStartMeters = morphStart;
    }
  }
}
