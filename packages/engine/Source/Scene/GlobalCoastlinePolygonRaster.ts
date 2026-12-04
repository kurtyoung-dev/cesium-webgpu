/**
 * Scanline polygon rasterizer and sub-box ray-casting helpers for
 * {@link GlobalCoastlineWaterClassificationProvider}.
 *
 * @module GlobalCoastlinePolygonRaster
 */

import { type GeographicRectangle } from "./WaterClassificationProvider.js";

const SUBBOX_CHUNK = 32;

export interface CoastlinePolygon {
  west: number;
  south: number;
  east: number;
  north: number;
  rings: Float64Array[];
  ringSubBoxes?: (Float64Array | undefined)[];
}

export function buildRingSubBoxes(
  ring: Float64Array,
): Float64Array | undefined {
  const vertCount = ring.length / 2;
  if (vertCount <= 64) {
    return undefined;
  }
  const numChunks = Math.ceil(vertCount / SUBBOX_CHUNK);
  const rBoxes = new Float64Array(numChunks * 4);
  for (let c = 0; c < numChunks; c++) {
    let bW = Infinity;
    let bS = Infinity;
    let bE = -Infinity;
    let bN = -Infinity;
    const start = c * SUBBOX_CHUNK;
    const end = Math.min(vertCount, start + SUBBOX_CHUNK + 1);
    for (let i = start; i < end; i++) {
      const x = ring[i * 2];
      const y = ring[i * 2 + 1];
      if (x < bW) {
        bW = x;
      }
      if (x > bE) {
        bE = x;
      }
      if (y < bS) {
        bS = y;
      }
      if (y > bN) {
        bN = y;
      }
    }
    if (start + SUBBOX_CHUNK >= vertCount && vertCount > 0) {
      const x0 = ring[0];
      const y0 = ring[1];
      if (x0 < bW) {
        bW = x0;
      }
      if (x0 > bE) {
        bE = x0;
      }
      if (y0 < bS) {
        bS = y0;
      }
      if (y0 > bN) {
        bN = y0;
      }
    }
    const bOff = c * 4;
    rBoxes[bOff] = bW;
    rBoxes[bOff + 1] = bS;
    rBoxes[bOff + 2] = bE;
    rBoxes[bOff + 3] = bN;
  }
  return rBoxes;
}

export function getCoastRingSubBoxes(
  poly: CoastlinePolygon,
  rIdx: number,
): Float64Array | undefined {
  return poly.ringSubBoxes?.[rIdx];
}

/**
 * Point-in-polygon test for a single ring using the ray casting algorithm.
 *
 * @param x Longitude in radians.
 * @param y Latitude in radians.
 * @param ring Interleaved [lon, lat] coordinates in radians.
 * @param ringBoxes Optional 32-vertex bounding boxes [bW, bS, bE, bN].
 * @returns True if the point is inside the ring.
 */
function pointInRing(
  x: number,
  y: number,
  ring: Float64Array,
  ringBoxes?: Float64Array,
): boolean {
  let inside = false;
  const len = ring.length / 2;
  if (ringBoxes !== undefined) {
    const numChunks = ringBoxes.length / 4;
    for (let c = 0; c < numChunks; c++) {
      const bIdx = c * 4;
      if (
        y < ringBoxes[bIdx + 1] ||
        y >= ringBoxes[bIdx + 3] ||
        x >= ringBoxes[bIdx + 2]
      ) {
        continue;
      }
      const start = c * SUBBOX_CHUNK;
      const end = Math.min(len, start + SUBBOX_CHUNK);
      for (let i = start; i < end; i++) {
        const j = i + 1 === len ? 0 : i + 1;
        const xi = ring[i * 2];
        const yi = ring[i * 2 + 1];
        const xj = ring[j * 2];
        const yj = ring[j * 2 + 1];
        const intersect =
          yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi;
        if (intersect) {
          inside = !inside;
        }
      }
    }
    return inside;
  }

  for (let i = 0, j = len - 1; i < len; j = i++) {
    const xi = ring[i * 2];
    const yi = ring[i * 2 + 1];
    const xj = ring[j * 2];
    const yj = ring[j * 2 + 1];
    const intersect =
      yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi;
    if (intersect) {
      inside = !inside;
    }
  }
  return inside;
}

/**
 * Point-in-polygon test across exterior and interior (hole) rings using even-odd parity.
 */
export function pointInPolygon(
  x: number,
  y: number,
  poly: CoastlinePolygon,
): boolean {
  let inside = false;
  const rings = poly.rings;
  for (let r = 0; r < rings.length; r++) {
    if (pointInRing(x, y, rings[r], getCoastRingSubBoxes(poly, r))) {
      inside = !inside;
    }
  }
  return inside;
}

const _scratchCoastRows: number[][] = [];
// Grown on first coastal use (never at import); 292 = 256 + 2 * (15 + 1 + 2),
// the largest tile padded by the largest field radius and the smoothing radius.
const PADDED_COAST_SCRATCH_MAX = 292 * 292;
let _scratchPaddedCoastMask = new Uint8Array(0);

export function getPaddedCoastScratch(length: number): Uint8Array | undefined {
  if (length > PADDED_COAST_SCRATCH_MAX) {
    return undefined;
  }
  if (_scratchPaddedCoastMask.length < length) {
    _scratchPaddedCoastMask = new Uint8Array(PADDED_COAST_SCRATCH_MAX);
  }
  return _scratchPaddedCoastMask.subarray(0, length);
}

function getCoastRowList(r: number): number[] {
  let list = _scratchCoastRows[r];
  if (list === undefined) {
    list = [];
    _scratchCoastRows[r] = list;
  }
  return list;
}

/**
 * Scanline even-odd rasterization of land polygons into a 256x256 water mask.
 * Water is 255; land is 0.
 *
 * @param polygon Land polygon to rasterize.
 * @param rectangle Geographic tile bounds in radians.
 * @param size Mask dimension (width and height).
 * @param out Output Uint8Array of size * size.
 * @returns True if any texel was modified.
 */
export function rasterizeLandPolygon(
  polygon: CoastlinePolygon,
  rectangle: GeographicRectangle,
  size: number,
  out: Uint8Array,
): boolean {
  const west = rectangle.west;
  const north = rectangle.north;
  const south = rectangle.south;
  const dLon = (rectangle.east - rectangle.west) / size;
  const dLat = (rectangle.north - rectangle.south) / size;
  if (!(dLon > 0) || !(dLat > 0)) {
    return false;
  }

  const invDLat = 1.0 / dLat;
  if (
    Math.floor((north - polygon.north) * invDLat - 0.5) ===
    Math.floor((north - polygon.south) * invDLat - 0.5)
  ) {
    return false;
  }

  let hasCrossings = false;
  let minRowTouched = size;
  let maxRowTouched = -1;

  const rings = polygon.rings;
  for (let rIdx = 0; rIdx < rings.length; rIdx++) {
    const ring = rings[rIdx];
    const vertexCount = ring.length / 2;
    const rBoxes = getCoastRingSubBoxes(polygon, rIdx);

    if (rBoxes !== undefined) {
      const numChunks = rBoxes.length / 4;
      for (let c = 0; c < numChunks; c++) {
        const bIdx = c * 4;
        const bS = rBoxes[bIdx + 1];
        const bN = rBoxes[bIdx + 3];
        if (bN <= south || bS >= north) {
          continue;
        }
        if (
          Math.floor((north - bN) * invDLat - 0.5) ===
          Math.floor((north - bS) * invDLat - 0.5)
        ) {
          continue;
        }
        const start = c * SUBBOX_CHUNK;
        const end = Math.min(vertexCount, start + SUBBOX_CHUNK);
        for (let i = start; i < end; i++) {
          const j = i + 1 === vertexCount ? 0 : i + 1;
          const x0 = ring[i * 2];
          const y0 = ring[i * 2 + 1];
          const x1 = ring[j * 2];
          const y1 = ring[j * 2 + 1];

          const yMin = y0 < y1 ? y0 : y1;
          const yMax = y0 > y1 ? y0 : y1;
          if (yMax <= south || yMin >= north) {
            continue;
          }
          const r0 = Math.floor((north - yMax) * invDLat - 0.5);
          const r1 = Math.floor((north - yMin) * invDLat - 0.5);
          if (r0 === r1) {
            continue;
          }

          const rStart = r0 + 1 < 0 ? 0 : r0 + 1;
          const rEnd = r1 >= size ? size - 1 : r1;
          if (rStart > rEnd) {
            continue;
          }
          const invSlope = (x1 - x0) / (y1 - y0);

          for (let r = rStart; r <= rEnd; r++) {
            const yRow = north - (r + 0.5) * dLat;
            if (yRow >= yMin && yRow < yMax) {
              const xIntersect = x0 + invSlope * (yRow - y0);
              getCoastRowList(r).push(xIntersect);
              if (r < minRowTouched) {
                minRowTouched = r;
              }
              if (r > maxRowTouched) {
                maxRowTouched = r;
              }
              hasCrossings = true;
            }
          }
        }
      }
    } else {
      for (let i = 0; i < vertexCount; i++) {
        const j = i + 1 === vertexCount ? 0 : i + 1;
        const x0 = ring[i * 2];
        const y0 = ring[i * 2 + 1];
        const x1 = ring[j * 2];
        const y1 = ring[j * 2 + 1];

        const yMin = y0 < y1 ? y0 : y1;
        const yMax = y0 > y1 ? y0 : y1;
        if (yMax <= south || yMin >= north) {
          continue;
        }
        const r0 = Math.floor((north - yMax) * invDLat - 0.5);
        const r1 = Math.floor((north - yMin) * invDLat - 0.5);
        if (r0 === r1) {
          continue;
        }

        const rStart = r0 + 1 < 0 ? 0 : r0 + 1;
        const rEnd = r1 >= size ? size - 1 : r1;
        if (rStart > rEnd) {
          continue;
        }
        const invSlope = (x1 - x0) / (y1 - y0);

        for (let r = rStart; r <= rEnd; r++) {
          const yRow = north - (r + 0.5) * dLat;
          if (yRow >= yMin && yRow < yMax) {
            const xIntersect = x0 + invSlope * (yRow - y0);
            getCoastRowList(r).push(xIntersect);
            if (r < minRowTouched) {
              minRowTouched = r;
            }
            if (r > maxRowTouched) {
              maxRowTouched = r;
            }
            hasCrossings = true;
          }
        }
      }
    }
  }

  if (!hasCrossings) {
    return false;
  }

  let changed = false;
  for (let r = minRowTouched; r <= maxRowTouched; r++) {
    const crossings = _scratchCoastRows[r];
    if (!crossings) {
      continue;
    }
    const len = crossings.length;
    if (len < 2) {
      crossings.length = 0;
      continue;
    }
    if (len === 2) {
      if (crossings[0] > crossings[1]) {
        const tmp = crossings[0];
        crossings[0] = crossings[1];
        crossings[1] = tmp;
      }
    } else {
      crossings.sort((a, b) => a - b);
    }
    for (let c = 0; c + 1 < len; c += 2) {
      const xLeft = crossings[c];
      const xRight = crossings[c + 1];
      let colStart = Math.floor((xLeft - west) / dLon);
      let colEnd = Math.floor((xRight - west) / dLon);
      if (colEnd < 0 || colStart >= size) {
        continue;
      }
      if (colStart < 0) {
        colStart = 0;
      }
      if (colEnd >= size) {
        colEnd = size - 1;
      }
      const rowOffset = r * size;
      for (let col = colStart; col <= colEnd; col++) {
        if (out[rowOffset + col] !== 0) {
          out[rowOffset + col] = 0;
          changed = true;
        }
      }
    }
    crossings.length = 0;
  }

  return changed;
}

export default Object.freeze({
  buildRingSubBoxes,
  getCoastRingSubBoxes,
  pointInPolygon,
  getPaddedCoastScratch,
  rasterizeLandPolygon,
});
