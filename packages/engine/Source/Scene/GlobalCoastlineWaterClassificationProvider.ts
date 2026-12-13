import {
  type GeographicRectangle,
  type WaterClassificationProvider,
} from "./WaterClassificationProvider.js";
import { antimeridianWrapPasses } from "./GlobalCoastlineAntimeridian.js";
import WasmHydroBridge from "./WasmHydroBridge.ts";
import {
  COASTAL_SDF_SMOOTHING_RADIUS_TEXELS,
  DEFAULT_COASTAL_SDF_RADIUS_TEXELS,
  coastalSdfPadTexels,
  applyCoastalSignedDistanceField,
  getCoastalSdfScratchSize,
  computeCoastalEuclideanDistanceTransform,
  evaluateProviderHeadlandShelter,
} from "./GlobalCoastlineEdtShelter.js";
import {
  buildRingSubBoxes,
  getCoastRingSubBoxes,
  pointInPolygon,
  getPaddedCoastScratch,
  rasterizeLandPolygon,
  type CoastlinePolygon,
} from "./GlobalCoastlinePolygonRaster.js";

export {
  COASTAL_SDF_SMOOTHING_RADIUS_TEXELS,
  coastalSdfPadTexels,
  applyCoastalSignedDistanceField,
  getCoastalSdfScratchSize,
  computeCoastalEuclideanDistanceTransform,
};
export {
  computeDirectionalHeadlandShelter,
  sampleCoastalShelterAtUv,
} from "./GlobalCoastlineEdtShelter.js";

const MAGIC_LWM1 = 0x314d574c;
const MAGIC_LWM2 = 0x324d574c;
const DEFAULT_EXPANDED_SIZE = 256;

const SPATIAL_GRID_COLS = 36;
const SPATIAL_GRID_ROWS = 18;
const MAX_TILE_CACHE_ENTRIES = 1024;
/** Upper bound on cached mask bytes (1024 full 256x256 masks would be 64 MiB). */
const MAX_TILE_CACHE_BYTES = 32 * 1024 * 1024;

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

function makeTileCacheKey(rect: GeographicRectangle, size: number): string {
  return `${size}:${rect.west.toFixed(10)}:${rect.south.toFixed(10)}:${rect.east.toFixed(10)}:${rect.north.toFixed(10)}`;
}

function coastalSdfRadiusTexels(
  rectangle: GeographicRectangle,
  size: number,
): number {
  if (size !== DEFAULT_EXPANDED_SIZE) {
    return DEFAULT_COASTAL_SDF_RADIUS_TEXELS;
  }
  const tileSpanMeters = Math.max(
    (rectangle.north - rectangle.south) * 6378137.0,
    1.0,
  );
  const texelMeters = tileSpanMeters / Math.max(size, 1);
  return Math.max(8.0, Math.min(15.0, 480.0 / texelMeters));
}

/**
 * A global water classification provider backed by packed vector coastline
 * and island polygons (the bundled LWM2 asset is built from Natural Earth
 * 1:10m land, minor islands and ice shelves; public domain).
 *
 * Provides accurate, seamless water masks for any terrain tile across the globe,
 * enabling natural planetary oceans, bays, and coastlines even when the underlying
 * terrain provider has no built-in water mask.
 */
export class GlobalCoastlineWaterClassificationProvider implements WaterClassificationProvider {
  private _polygons: CoastlinePolygon[] = [];
  private _ready = false;
  private _west = Infinity;
  private _south = Infinity;
  private _east = -Infinity;
  private _north = -Infinity;
  private _gridCells: number[][] = [];
  private _seenStamp: Uint32Array = new Uint32Array(0);
  private _currentStamp = 0;
  private _tileCache = new Map<string, Uint8Array>();
  private _tileCacheBytes = 0;
  private _wasmBridge?: WasmHydroBridge;

  get wasmBridge(): WasmHydroBridge {
    if (!this._wasmBridge) {
      this._wasmBridge = new WasmHydroBridge();
    }
    return this._wasmBridge;
  }

  loadWasm(glueUrl?: string): Promise<boolean> {
    return this.wasmBridge.loadWasm(glueUrl);
  }

  /**
   * @param buffer The fetched `ne50mCoastlines.bin` payload.
   * @throws Error when the buffer is not a valid LWM1 asset.
   */
  constructor(buffer: ArrayBuffer) {
    const view = new DataView(buffer);
    const magic = view.getUint32(0, true);
    if (magic !== MAGIC_LWM1 && magic !== MAGIC_LWM2) {
      throw new Error(
        "GlobalCoastlineWaterClassificationProvider: invalid LWM1/LWM2 asset",
      );
    }
    const isLwm2 = magic === MAGIC_LWM2;

    const polygonCount = view.getUint32(4, true);
    let offset = 8;
    const polygons: CoastlinePolygon[] = new Array(polygonCount);
    const gridCells: number[][] = new Array(
      SPATIAL_GRID_COLS * SPATIAL_GRID_ROWS,
    );
    for (let i = 0; i < gridCells.length; i++) {
      gridCells[i] = [];
    }

    const coordArena = new Float64Array(Math.ceil(buffer.byteLength / 2));
    let coordOffset = 0;

    for (let p = 0; p < polygonCount; p++) {
      let west: number;
      let south: number;
      let east: number;
      let north: number;
      let ringCount: number;
      if (isLwm2) {
        west = view.getFloat32(offset, true);
        south = view.getFloat32(offset + 4, true);
        east = view.getFloat32(offset + 8, true);
        north = view.getFloat32(offset + 12, true);
        ringCount = view.getUint16(offset + 18, true);
        offset += 20;
      } else {
        west = view.getFloat64(offset, true);
        south = view.getFloat64(offset + 8, true);
        east = view.getFloat64(offset + 16, true);
        north = view.getFloat64(offset + 24, true);
        offset += 32;
        ringCount = view.getUint32(offset, true);
        offset += 4;
      }

      const lonSpan = (east - west) / 65535.0;
      const latSpan = (north - south) / 65535.0;

      const rings: Float64Array[] = new Array(ringCount);
      let ringSubBoxes: (Float64Array | undefined)[] | undefined;
      for (let r = 0; r < ringCount; r++) {
        const vertexCount = view.getUint32(offset, true);
        offset += 4;
        const coordCount = vertexCount * 2;
        const ring = coordArena.subarray(coordOffset, coordOffset + coordCount);
        coordOffset += coordCount;
        for (let i = 0; i < vertexCount; i++) {
          ring[i * 2] = west + view.getUint16(offset, true) * lonSpan;
          ring[i * 2 + 1] = south + view.getUint16(offset + 2, true) * latSpan;
          offset += 4;
        }
        rings[r] = ring;
        if (vertexCount > 64) {
          if (ringSubBoxes === undefined) {
            ringSubBoxes = new Array(ringCount);
          }
          ringSubBoxes[r] = buildRingSubBoxes(ring);
        }
      }

      polygons[p] = {
        west,
        south,
        east,
        north,
        rings,
        ringSubBoxes,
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

      const c0 = lonToGridCol(west);
      const c1 = lonToGridCol(east);
      const r0 = latToGridRow(south);
      const r1 = latToGridRow(north);
      for (let r = r0; r <= r1; r++) {
        const rowBase = r * SPATIAL_GRID_COLS;
        for (let c = c0; c <= c1; c++) {
          gridCells[rowBase + c].push(p);
        }
      }
    }

    this._polygons = polygons;
    this._gridCells = gridCells;
    this._seenStamp = new Uint32Array(polygonCount);
    this._ready = true;
  }

  get ready(): boolean {
    return this._ready;
  }

  get cachedTileCount(): number {
    return this._tileCache.size;
  }

  /** Bytes currently held by the tile cache (bounded by MAX_TILE_CACHE_BYTES). */
  get cachedTileBytes(): number {
    return this._tileCacheBytes;
  }

  private _cacheGet(key: string): Uint8Array | undefined {
    const hit = this._tileCache.get(key);
    if (hit !== undefined) {
      this._tileCache.delete(key);
      this._tileCache.set(key, hit);
    }
    return hit;
  }

  private _cacheSet(key: string, mask: Uint8Array): Uint8Array {
    const replaced = this._tileCache.get(key);
    if (replaced !== undefined) {
      this._tileCache.delete(key);
      this._tileCacheBytes -= replaced.byteLength;
    }
    while (
      this._tileCache.size > 0 &&
      (this._tileCache.size >= MAX_TILE_CACHE_ENTRIES ||
        this._tileCacheBytes + mask.byteLength > MAX_TILE_CACHE_BYTES)
    ) {
      const oldestKey = this._tileCache.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this._tileCacheBytes -= this._tileCache.get(oldestKey)!.byteLength;
      this._tileCache.delete(oldestKey);
    }
    this._tileCache.set(key, mask);
    this._tileCacheBytes += mask.byteLength;
    return mask;
  }

  /**
   * Queries the 2D spatial grid index for candidate polygon indices overlapping `rect`.
   */
  private _querySpatialGrid(rect: GeographicRectangle): number[] {
    const c0 = lonToGridCol(rect.west);
    const c1 = lonToGridCol(rect.east);
    const r0 = latToGridRow(rect.south);
    const r1 = latToGridRow(rect.north);
    if (c0 === c1 && r0 === r1) {
      return this._gridCells[r0 * SPATIAL_GRID_COLS + c0];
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
        const bucket = this._gridCells[rowBase + c];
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

  /**
   * Fast bounding-box and sub-box intersection test against candidate land masses.
   */
  private _intersectsTile(
    poly: CoastlinePolygon,
    rect: GeographicRectangle,
  ): boolean {
    if (
      rect.east < poly.west ||
      rect.west > poly.east ||
      rect.north < poly.south ||
      rect.south > poly.north
    ) {
      return false;
    }
    if (
      poly.west >= rect.west &&
      poly.east <= rect.east &&
      poly.south >= rect.south &&
      poly.north <= rect.north
    ) {
      return true;
    }
    const rings = poly.rings;
    let hasBoxes = false;
    for (let r = 0; r < rings.length; r++) {
      const s = getCoastRingSubBoxes(poly, r);
      if (s !== undefined) {
        hasBoxes = true;
        const count = s.length / 4;
        for (let i = 0; i < count; i++) {
          const bOff = i * 4;
          if (!(
            rect.east < s[bOff] ||
            rect.west > s[bOff + 2] ||
            rect.north < s[bOff + 1] ||
            rect.south > s[bOff + 3]
          )) {
            return true;
          }
        }
      }
    }
    return !hasBoxes;
  }

  // The coast polygons beyond the antimeridian that a padded rectangle reaches,
  // grouped with the shifted rectangle to rasterize them over. Empty unless the
  // pad crosses +-PI (see antimeridianWrapPasses).
  private _collectAntimeridianPolygons(
    paddedRect: GeographicRectangle,
    invDLat: number,
  ): { rasterRect: GeographicRectangle; polygons: CoastlinePolygon[] }[] {
    const groups: {
      rasterRect: GeographicRectangle;
      polygons: CoastlinePolygon[];
    }[] = [];
    for (const pass of antimeridianWrapPasses(paddedRect)) {
      const matched: CoastlinePolygon[] = [];
      const candidates = this._querySpatialGrid(pass.queryRect);
      for (let i = 0; i < candidates.length; i++) {
        const poly = this._polygons[candidates[i]];
        if (
          Math.floor((paddedRect.north - poly.north) * invDLat - 0.5) ===
          Math.floor((paddedRect.north - poly.south) * invDLat - 0.5)
        ) {
          continue;
        }
        if (this._intersectsTile(poly, pass.queryRect)) {
          matched.push(poly);
        }
      }
      if (matched.length > 0) {
        groups.push({ rasterRect: pass.rasterRect, polygons: matched });
      }
    }
    return groups;
  }

  intersectsRectangle(rectangle: GeographicRectangle): boolean {
    if (!this._ready) {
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
    const polygons = this._polygons;
    const candidates = this._querySpatialGrid(rectangle);
    for (let i = 0; i < candidates.length; i++) {
      if (this._intersectsTile(polygons[candidates[i]], rectangle)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Generates a complete water mask for a tile rectangle.
   *
   * @param rectangle Geographic tile bounds in radians.
   * @param size Mask resolution (default 256).
   * @returns Uint8Array water mask: 1-byte for pure ocean [255] or pure land [0], or 256x256 for coast.
   */
  generateWaterMask(
    rectangle: GeographicRectangle,
    size: number = DEFAULT_EXPANDED_SIZE,
  ): Uint8Array {
    if (!this._ready) {
      return new Uint8Array([255]); // Fallback to ocean while loading
    }

    const cacheKey = makeTileCacheKey(rectangle, size);
    const cached = this._cacheGet(cacheKey);
    if (cached !== undefined) {
      return cached;
    }

    const dLon = (rectangle.east - rectangle.west) / Math.max(size, 1);
    const dLat = (rectangle.north - rectangle.south) / Math.max(size, 1);
    const sdfRadius = coastalSdfRadiusTexels(rectangle, size);
    const pad = coastalSdfPadTexels(sdfRadius, size);
    const paddedSize = size + 2 * pad;
    const paddedRect: GeographicRectangle =
      pad > 0
        ? {
            west: rectangle.west - pad * dLon,
            south: rectangle.south - pad * dLat,
            east: rectangle.east + pad * dLon,
            north: rectangle.north + pad * dLat,
          }
        : rectangle;

    const invDLat = 1.0 / Math.max(dLat, 1e-12);
    const intersecting: CoastlinePolygon[] = [];
    const polygons = this._polygons;
    const candidateIndices = this._querySpatialGrid(paddedRect);
    for (let i = 0; i < candidateIndices.length; i++) {
      const poly = polygons[candidateIndices[i]];
      if (
        Math.floor((paddedRect.north - poly.north) * invDLat - 0.5) ===
        Math.floor((paddedRect.north - poly.south) * invDLat - 0.5)
      ) {
        continue;
      }
      if (this._intersectsTile(poly, paddedRect)) {
        intersecting.push(poly);
      }
    }
    const acrossSeam = this._collectAntimeridianPolygons(paddedRect, invDLat);

    // Fast Path 1: Completely outside all coastline chunks
    if (intersecting.length === 0 && acrossSeam.length === 0) {
      const midLon = (rectangle.west + rectangle.east) * 0.5;
      const midLat = (rectangle.south + rectangle.north) * 0.5;
      const midCellBucket =
        this._gridCells[
          latToGridRow(midLat) * SPATIAL_GRID_COLS + lonToGridCol(midLon)
        ];
      // Check if inside deep continental interior (even-odd across exterior and inland-sea hole rings)
      for (let i = 0; i < midCellBucket.length; i++) {
        const p = polygons[midCellBucket[i]];
        if (
          midLon >= p.west &&
          midLon <= p.east &&
          midLat >= p.south &&
          midLat <= p.north &&
          pointInPolygon(midLon, midLat, p)
        ) {
          return this._cacheSet(cacheKey, new Uint8Array([0]));
        }
      }
      return this._cacheSet(cacheKey, new Uint8Array([255])); // 1-byte all-ocean
    }

    // Coastal Path: Start with all-water (255) and carve out land polygons (0)
    const paddedLen = paddedSize * paddedSize;
    const paddedOut =
      (pad > 0 ? getPaddedCoastScratch(paddedLen) : undefined) ??
      new Uint8Array(paddedLen);
    paddedOut.fill(255);

    let changed = false;
    for (const polygon of intersecting) {
      if (rasterizeLandPolygon(polygon, paddedRect, paddedSize, paddedOut)) {
        changed = true;
      }
    }
    for (const group of acrossSeam) {
      for (const polygon of group.polygons) {
        if (
          rasterizeLandPolygon(polygon, group.rasterRect, paddedSize, paddedOut)
        ) {
          changed = true;
        }
      }
    }

    if (!changed) {
      // If no crossings intersected inside padded tile, classify by center point
      const midLon = (rectangle.west + rectangle.east) * 0.5;
      const midLat = (rectangle.south + rectangle.north) * 0.5;
      const midCellBucket =
        this._gridCells[
          latToGridRow(midLat) * SPATIAL_GRID_COLS + lonToGridCol(midLon)
        ];
      for (let i = 0; i < midCellBucket.length; i++) {
        const p = polygons[midCellBucket[i]];
        if (
          midLon >= p.west &&
          midLon <= p.east &&
          midLat >= p.south &&
          midLat <= p.north &&
          pointInPolygon(midLon, midLat, p)
        ) {
          return this._cacheSet(cacheKey, new Uint8Array([0]));
        }
      }
      return this._cacheSet(cacheKey, new Uint8Array([255]));
    }

    let hasWater = false;
    for (let i = 0; i < paddedOut.length; i++) {
      if (paddedOut[i] !== 0) {
        hasWater = true;
        break;
      }
    }
    if (!hasWater) {
      return this._cacheSet(cacheKey, new Uint8Array([0]));
    }

    applyCoastalSignedDistanceField(
      paddedOut,
      paddedSize,
      sdfRadius,
      this._wasmBridge,
    );
    if (pad === 0) {
      return this._cacheSet(cacheKey, paddedOut);
    }

    const out = new Uint8Array(size * size);
    let allZero = true;
    for (let r = 0; r < size; r++) {
      const srcRow = (r + pad) * paddedSize + pad;
      const dstRow = r * size;
      for (let c = 0; c < size; c++) {
        const val = paddedOut[srcRow + c];
        out[dstRow + c] = val;
        if (val !== 0) {
          allZero = false;
        }
      }
    }
    if (allZero) {
      return this._cacheSet(cacheKey, new Uint8Array([0]));
    }
    return this._cacheSet(cacheKey, out);
  }

  augmentWaterMask(
    providerMask: Uint8Array | Uint8ClampedArray,
    rectangle: GeographicRectangle,
    expandedSize?: number,
  ): Uint8Array | undefined {
    if (!this._ready) {
      return undefined;
    }
    // If provider mask is missing or 1-byte all-land, generate full mask
    if (providerMask.length === 1) {
      return this.generateWaterMask(
        rectangle,
        expandedSize ?? DEFAULT_EXPANDED_SIZE,
      );
    }

    const size = Math.round(Math.sqrt(providerMask.length));
    const dLon = (rectangle.east - rectangle.west) / Math.max(size, 1);
    const dLat = (rectangle.north - rectangle.south) / Math.max(size, 1);
    // Pad exactly like generateWaterMask: the distance field must see coast
    // beyond the tile border, otherwise adjacent augmented tiles disagree on
    // the border texels and the seam shows.
    const sdfRadius = coastalSdfRadiusTexels(rectangle, size);
    const pad = coastalSdfPadTexels(sdfRadius, size);
    const paddedSize = size + 2 * pad;
    const paddedRect: GeographicRectangle =
      pad > 0
        ? {
            west: rectangle.west - pad * dLon,
            south: rectangle.south - pad * dLat,
            east: rectangle.east + pad * dLon,
            north: rectangle.north + pad * dLat,
          }
        : rectangle;
    const invDLat = 1.0 / Math.max(dLat, 1e-12);
    const intersecting: CoastlinePolygon[] = [];
    const polygons = this._polygons;
    const candidateIndices = this._querySpatialGrid(paddedRect);
    for (let i = 0; i < candidateIndices.length; i++) {
      const poly = polygons[candidateIndices[i]];
      if (
        Math.floor((paddedRect.north - poly.north) * invDLat - 0.5) ===
        Math.floor((paddedRect.north - poly.south) * invDLat - 0.5)
      ) {
        continue;
      }
      if (this._intersectsTile(poly, paddedRect)) {
        intersecting.push(poly);
      }
    }
    const acrossSeam = this._collectAntimeridianPolygons(paddedRect, invDLat);
    if (intersecting.length === 0 && acrossSeam.length === 0) {
      return undefined;
    }

    const paddedLen = paddedSize * paddedSize;
    const padded =
      (pad > 0 ? getPaddedCoastScratch(paddedLen) : undefined) ??
      new Uint8Array(paddedLen);
    if (pad === 0) {
      padded.set(providerMask);
    } else {
      // The provider has no data beyond the tile, so extend its edge texels
      // outward; the coast polygons are then carved over the whole padded area.
      for (let r = 0; r < paddedSize; r++) {
        const srcRow = Math.min(Math.max(r - pad, 0), size - 1) * size;
        const dstRow = r * paddedSize;
        for (let c = 0; c < paddedSize; c++) {
          padded[dstRow + c] =
            providerMask[srcRow + Math.min(Math.max(c - pad, 0), size - 1)];
        }
      }
    }
    let changed = false;
    for (const polygon of intersecting) {
      if (rasterizeLandPolygon(polygon, paddedRect, paddedSize, padded)) {
        changed = true;
      }
    }
    for (const group of acrossSeam) {
      for (const polygon of group.polygons) {
        if (
          rasterizeLandPolygon(polygon, group.rasterRect, paddedSize, padded)
        ) {
          changed = true;
        }
      }
    }
    if (!changed) {
      return undefined;
    }
    applyCoastalSignedDistanceField(
      padded,
      paddedSize,
      sdfRadius,
      this._wasmBridge,
    );
    if (pad === 0) {
      return padded;
    }
    const out = new Uint8Array(size * size);
    for (let r = 0; r < size; r++) {
      const srcRow = (r + pad) * paddedSize + pad;
      out.set(padded.subarray(srcRow, srcRow + size), r * size);
    }
    return out;
  }

  sampleDirectionalHeadlandShelter(
    longitudeRad: number,
    latitudeRad: number,
    windDirEast: number,
    windDirNorth: number,
    spanRad: number = 0.015,
  ): number {
    return evaluateProviderHeadlandShelter(
      this._ready,
      this,
      longitudeRad,
      latitudeRad,
      windDirEast,
      windDirNorth,
      spanRad,
    );
  }
}

export default GlobalCoastlineWaterClassificationProvider;
