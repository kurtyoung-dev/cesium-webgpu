/**
 * Natural Earth 1:10m river and delta centerline water classification provider
 * and shared equirectangular spatial bounding-box grid index.
 *
 * @module Scene/RiverWaterClassificationProvider
 */

import type {
  GeographicRectangle,
  WaterClassificationProvider,
  WaterMaskWithHydroData,
} from "./WaterClassificationProvider.js";

export const DEFAULT_EXPANDED_SIZE = 256;
const SPATIAL_GRID_COLS = 36;
const SPATIAL_GRID_ROWS = 18;

function lonToGridCol(lonRad: number): number {
  const norm = (lonRad + Math.PI) / (2.0 * Math.PI);
  const col = Math.floor(norm * SPATIAL_GRID_COLS);
  return col < 0 ? 0 : col >= SPATIAL_GRID_COLS ? SPATIAL_GRID_COLS - 1 : col;
}

function latToGridRow(latRad: number): number {
  const norm = (latRad + Math.PI * 0.5) / Math.PI;
  const row = Math.floor(norm * SPATIAL_GRID_ROWS);
  return row < 0 ? 0 : row >= SPATIAL_GRID_ROWS ? SPATIAL_GRID_ROWS - 1 : row;
}

/** @internal */
export class SpatialBoundingGridIndex {
  private _cells: number[][];
  private _seenStamp: Uint32Array;
  private _currentStamp = 0;

  constructor(boundsList: ReadonlyArray<GeographicRectangle>) {
    const cells: number[][] = new Array(SPATIAL_GRID_COLS * SPATIAL_GRID_ROWS);
    for (let i = 0; i < cells.length; i++) {
      cells[i] = [];
    }
    for (let idx = 0; idx < boundsList.length; idx++) {
      const b = boundsList[idx];
      const c0 = lonToGridCol(b.west);
      const c1 = lonToGridCol(b.east);
      const r0 = latToGridRow(b.south);
      const r1 = latToGridRow(b.north);
      for (let r = r0; r <= r1; r++) {
        const rowBase = r * SPATIAL_GRID_COLS;
        for (let c = c0; c <= c1; c++) {
          cells[rowBase + c].push(idx);
        }
      }
    }
    this._cells = cells;
    this._seenStamp = new Uint32Array(boundsList.length);
  }

  query(rect: GeographicRectangle): number[] {
    const c0 = lonToGridCol(rect.west);
    const c1 = lonToGridCol(rect.east);
    const r0 = latToGridRow(rect.south);
    const r1 = latToGridRow(rect.north);
    if (c0 === c1 && r0 === r1) {
      return this._cells[r0 * SPATIAL_GRID_COLS + c0];
    }
    this._currentStamp = (this._currentStamp + 1) >>> 0;
    if (this._currentStamp === 0) {
      this._seenStamp.fill(0);
      this._currentStamp = 1;
    }
    const stamp = this._currentStamp;
    const seen = this._seenStamp;
    const out: number[] = [];
    for (let r = r0; r <= r1; r++) {
      const rowBase = r * SPATIAL_GRID_COLS;
      for (let c = c0; c <= c1; c++) {
        const bucket = this._cells[rowBase + c];
        for (let i = 0; i < bucket.length; i++) {
          const idx = bucket[i];
          if (seen[idx] !== stamp) {
            seen[idx] = stamp;
            out.push(idx);
          }
        }
      }
    }
    return out;
  }
}

/** @internal */
export interface RiverPolyline {
  west: number;
  south: number;
  east: number;
  north: number;
  baseHalfWidthRad: number;
  strahlerOrder: number;
  /** Flattened [lon0, lat0, hw0, lon1, lat1, hw1, ...] in radians. */
  vertices: Float64Array;
}

/** Magic header (`0x5231454e` = `"NE1R"`) for `Assets/WaterMask/ne10mRivers.bin`. */
export const MAGIC_NE1R = 0x5231454e;

/**
 * Water classification provider backed by the packed Natural Earth 1:10m
 * river and delta centerlines asset (`Assets/WaterMask/ne10mRivers.bin`,
 * produced by `Tools/build-global-river-binary.mjs`).
 *
 * Rasterizes variable-width river channels and estuary deltas with
 * sub-texel anti-aliased signed distance falloff so major continental
 * rivers (Amazon, Nile, Yangtze, Mississippi, Ganges, Danube, Rhine, etc.)
 * receive specular sun glint and surface wave animation from orbit down to
 * river level.
 */
export class RiverWaterClassificationProvider implements WaterClassificationProvider {
  private _rivers: RiverPolyline[] = [];
  private _spatialGrid?: SpatialBoundingGridIndex;
  private _ready = false;
  private _west = Infinity;
  private _south = Infinity;
  private _east = -Infinity;
  private _north = -Infinity;

  constructor(buffer: ArrayBuffer) {
    const view = new DataView(buffer);
    if (view.getUint32(0, true) !== MAGIC_NE1R) {
      throw new Error(
        "RiverWaterClassificationProvider: not an NE1R river-mask asset",
      );
    }
    const riverCount = view.getUint32(4, true);
    let o = 8;
    const rivers: RiverPolyline[] = new Array(riverCount);
    const vertArena = new Float64Array(Math.ceil(buffer.byteLength / 2));
    let vertOffset = 0;
    for (let r = 0; r < riverCount; r++) {
      const west = view.getFloat64(o, true);
      const south = view.getFloat64(o + 8, true);
      const east = view.getFloat64(o + 16, true);
      const north = view.getFloat64(o + 24, true);
      o += 32;
      const baseHalfWidthRad = view.getFloat32(o, true);
      o += 4;
      const rawVertexCount = view.getUint32(o, true);
      o += 4;
      const vertexCount = rawVertexCount & 0x0fffffff;
      const strahlerOrder = (rawVertexCount >>> 28) & 0x0f || 6;
      const lonSpan = (east - west) / 65535.0;
      const latSpan = (north - south) / 65535.0;
      const elemCount = vertexCount * 3;
      const vertices = vertArena.subarray(vertOffset, vertOffset + elemCount);
      vertOffset += elemCount;
      for (let i = 0; i < vertexCount; i++) {
        const u = view.getUint16(o, true);
        const v = view.getUint16(o + 2, true);
        const wQ = view.getUint16(o + 4, true);
        o += 6;
        vertices[i * 3] = west + u * lonSpan;
        vertices[i * 3 + 1] = south + v * latSpan;
        vertices[i * 3 + 2] = baseHalfWidthRad * (wQ / 65535.0);
      }
      rivers[r] = {
        west,
        south,
        east,
        north,
        baseHalfWidthRad,
        strahlerOrder,
        vertices,
      };
      if (west < this._west) {
        this._west = west;
      }
      if (south < this._south) {
        this._south = south;
      }
      if (east > this._east) {
        this._east = east;
      }
      if (north > this._north) {
        this._north = north;
      }
    }
    this._rivers = rivers;
    this._spatialGrid = new SpatialBoundingGridIndex(rivers);
    this._ready = true;
  }

  get ready(): boolean {
    return this._ready;
  }

  /** Read-only access to the parsed downhill-oriented NE1R river polylines. */
  get rivers(): readonly RiverPolyline[] {
    return this._rivers;
  }

  /**
   * Returns all river polylines whose padded geographic bounding box overlaps
   * `rectangle`, backed by the shared equirectangular spatial grid.
   */
  queryRivers(rectangle: GeographicRectangle): RiverPolyline[] {
    if (!this._ready || !this._spatialGrid) {
      return [];
    }
    if (
      rectangle.east < this._west ||
      rectangle.west > this._east ||
      rectangle.north < this._south ||
      rectangle.south > this._north
    ) {
      return [];
    }
    const rivers = this._rivers;
    const candidateIndices = this._spatialGrid.query(rectangle);
    const hits: RiverPolyline[] = [];
    for (let i = 0; i < candidateIndices.length; i++) {
      const r = rivers[candidateIndices[i]];
      if (
        rectangle.east >= r.west &&
        rectangle.west <= r.east &&
        rectangle.north >= r.south &&
        rectangle.south <= r.north
      ) {
        hits.push(r);
      }
    }
    return hits;
  }

  intersectsRectangle(rectangle: GeographicRectangle): boolean {
    if (!this._ready || !this._spatialGrid) {
      return false;
    }
    const tileSpanRad = Math.max(
      rectangle.east - rectangle.west,
      rectangle.north - rectangle.south,
    );
    // Coarse orbital tiles (> 6.8 deg span, Level 0-3) skip polyline river rasterization
    // so sub-texel inland rivers do not inflate into 10-50 km wide canals from space.
    if (tileSpanRad > 0.12) {
      return false;
    }
    if (
      rectangle.east < this._west ||
      rectangle.west > this._east ||
      rectangle.north < this._south ||
      rectangle.south > this._north
    ) {
      return false;
    }
    const minStrahler = tileSpanRad > 0.06 ? 9 : tileSpanRad > 0.025 ? 7 : 0;
    const rivers = this._rivers;
    const candidateIndices = this._spatialGrid.query(rectangle);
    for (let i = 0; i < candidateIndices.length; i++) {
      const r = rivers[candidateIndices[i]];
      if ((r.strahlerOrder ?? 6) < minStrahler) {
        continue;
      }
      if (
        rectangle.east >= r.west &&
        rectangle.west <= r.east &&
        rectangle.north >= r.south &&
        rectangle.south <= r.north
      ) {
        return true;
      }
    }
    return false;
  }

  augmentWaterMask(
    providerMask: Uint8Array | Uint8ClampedArray,
    rectangle: GeographicRectangle,
    expandedSize?: number,
  ): Uint8Array | undefined {
    if (!this._ready || !this._spatialGrid) {
      return undefined;
    }
    if (providerMask.length === 1 && providerMask[0] === 255) {
      return undefined;
    }
    const tileSpanRad = Math.max(
      rectangle.east - rectangle.west,
      rectangle.north - rectangle.south,
    );
    if (tileSpanRad > 0.12) {
      return undefined;
    }
    const minStrahler = tileSpanRad > 0.06 ? 9 : tileSpanRad > 0.025 ? 7 : 0;

    const candidates: RiverPolyline[] = [];
    const rivers = this._rivers;
    const candidateIndices = this._spatialGrid.query(rectangle);
    for (let i = 0; i < candidateIndices.length; i++) {
      const r = rivers[candidateIndices[i]];
      if ((r.strahlerOrder ?? 6) < minStrahler) {
        continue;
      }
      if (
        rectangle.east >= r.west &&
        rectangle.west <= r.east &&
        rectangle.north >= r.south &&
        rectangle.south <= r.north
      ) {
        candidates.push(r);
      }
    }
    if (candidates.length === 0) {
      return undefined;
    }

    const size =
      providerMask.length === 1
        ? (expandedSize ?? DEFAULT_EXPANDED_SIZE)
        : Math.round(Math.sqrt(providerMask.length));
    const out: WaterMaskWithHydroData = new Uint8Array(size * size);
    if (providerMask.length === 1) {
      if (providerMask[0] !== 0) {
        out.fill(providerMask[0]);
      }
    } else {
      out.set(providerMask);
    }

    const isPureLandBase = providerMask.length === 1 && providerMask[0] === 0;
    const prevHydro = (providerMask as WaterMaskWithHydroData)._rgbaHydroData;
    const rgba = new Uint8Array(size * size * 4);
    if (prevHydro !== undefined && prevHydro.length === size * size * 4) {
      rgba.set(prevHydro);
    } else if (isPureLandBase) {
      new Uint32Array(rgba.buffer, rgba.byteOffset, size * size).fill(
        0x7d800900,
      );
    } else {
      for (let i = 0; i < size * size; i++) {
        const o4 = i * 4;
        rgba[o4] = out[i];
        rgba[o4 + 1] = 0;
        rgba[o4 + 2] = 128;
        rgba[o4 + 3] = 125;
      }
    }

    let changed = false;
    for (let i = 0; i < candidates.length; i++) {
      if (rasterizeRiverPolyline(candidates[i], rectangle, size, out, rgba)) {
        changed = true;
      }
    }
    if (!changed) {
      return undefined;
    }
    out._hasOceanWater = isPureLandBase
      ? false
      : ((providerMask as WaterMaskWithHydroData)._hasOceanWater ?? true);
    out._rgbaHydroData = rgba;
    return out;
  }
}

/** @internal */
export function rasterizeRiverPolyline(
  river: RiverPolyline,
  rectangle: GeographicRectangle,
  size: number,
  out: Uint8Array,
  rgba?: Uint8Array,
): boolean {
  const west = rectangle.west;
  const north = rectangle.north;
  const dLon = (rectangle.east - rectangle.west) / size;
  const dLat = (rectangle.north - rectangle.south) / size;
  if (!(dLon > 0) || !(dLat > 0)) {
    return false;
  }

  const midLat = (rectangle.south + rectangle.north) * 0.5;
  const cosLat = Math.max(Math.cos(midLat), 0.05);
  const invCosLat = 1.0 / cosLat;
  const texelRad = Math.hypot(dLon * cosLat, dLat);
  const aaBandRad = Math.max(texelRad * 0.85, 1e-6);
  const minKernelHw = texelRad * 0.65;

  const verts = river.vertices;
  const count = verts.length / 3;
  const riverMetaG = 9 | (((river.strahlerOrder ?? 6) & 0x0f) << 4);
  let changed = false;

  for (let i = 0; i < count - 1; i++) {
    const lon0 = verts[i * 3];
    const lat0 = verts[i * 3 + 1];
    const hw0 = verts[i * 3 + 2];
    const lon1 = verts[(i + 1) * 3];
    const lat1 = verts[(i + 1) * 3 + 1];
    const hw1 = verts[(i + 1) * 3 + 2];

    const maxHw = Math.max(hw0, hw1, minKernelHw) + aaBandRad;
    const padLon = maxHw * invCosLat;
    const segWest = Math.min(lon0, lon1) - padLon;
    const segEast = Math.max(lon0, lon1) + padLon;
    const segSouth = Math.min(lat0, lat1) - maxHw;
    const segNorth = Math.max(lat0, lat1) + maxHw;

    if (
      segEast < rectangle.west ||
      segWest > rectangle.east ||
      segNorth < rectangle.south ||
      segSouth > rectangle.north
    ) {
      continue;
    }

    let cStart = Math.floor((segWest - west) / dLon);
    let cEnd = Math.ceil((segEast - west) / dLon);
    let rStart = Math.floor((north - segNorth) / dLat);
    let rEnd = Math.ceil((north - segSouth) / dLat);
    if (cStart < 0) {
      cStart = 0;
    }
    if (cEnd > size - 1) {
      cEnd = size - 1;
    }
    if (rStart < 0) {
      rStart = 0;
    }
    if (rEnd > size - 1) {
      rEnd = size - 1;
    }

    const dx = (lon1 - lon0) * cosLat;
    const dy = lat1 - lat0;
    const segLenSq = dx * dx + dy * dy;
    const segLen = Math.sqrt(Math.max(segLenSq, 1e-24));
    const tx = dx / segLen;
    const ty = dy / segLen;
    const txByte = Math.max(
      0,
      Math.min(255, Math.round((tx * 0.5 + 0.5) * 255)),
    );
    const tyByte = Math.max(
      1,
      Math.min(249, Math.round((ty * 0.5 + 0.5) * 248) + 1),
    );

    for (let r = rStart; r <= rEnd; r++) {
      const lat = north - (r + 0.5) * dLat;
      const py = lat - lat0;
      const rowOffset = r * size;
      for (let c = cStart; c <= cEnd; c++) {
        const idx = rowOffset + c;
        if (out[idx] === 255) {
          continue;
        }
        const lon = west + (c + 0.5) * dLon;
        const px = (lon - lon0) * cosLat;
        let t = 0.0;
        if (segLenSq > 1e-18) {
          t = Math.max(0.0, Math.min(1.0, (px * dx + py * dy) / segLenSq));
        }
        const projX = dx * t;
        const projY = dy * t;
        const distRad = Math.hypot(px - projX, py - projY);
        const rawHw = hw0 + (hw1 - hw0) * t;
        const localHw = Math.max(rawHw, minKernelHw);
        if (distRad < localHw + aaBandRad) {
          const subPixelAtten = Math.max(
            0.0,
            Math.min(1.0, rawHw / Math.max(minKernelHw, 1e-12)),
          );
          const coverage =
            Math.max(
              0.0,
              Math.min(1.0, 0.5 + (localHw - distRad) / (2.0 * aaBandRad)),
            ) * subPixelAtten;
          const byteVal = Math.round(coverage * 255);
          if (byteVal > out[idx]) {
            out[idx] = byteVal;
            if (rgba !== undefined) {
              const o4 = idx * 4;
              rgba[o4] = byteVal;
              rgba[o4 + 1] = riverMetaG;
              rgba[o4 + 2] = txByte;
              rgba[o4 + 3] = tyByte;
            }
            changed = true;
          }
        }
      }
    }
  }
  return changed;
}

export default RiverWaterClassificationProvider;
