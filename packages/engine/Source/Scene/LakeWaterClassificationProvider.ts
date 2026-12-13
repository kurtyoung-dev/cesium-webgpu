/**
 * Natural Earth 1:10m lake polygon water classification provider and scanline
 * even-odd polygon rasterizer.
 *
 * @module Scene/LakeWaterClassificationProvider
 */

import {
  applyCoastalSignedDistanceField,
  coastalSdfPadTexels,
} from "./GlobalCoastlineWaterClassificationProvider.js";
import {
  DEFAULT_EXPANDED_SIZE,
  SpatialBoundingGridIndex,
} from "./RiverWaterClassificationProvider.js";
import type {
  GeographicRectangle,
  WaterClassificationProvider,
  WaterMaskWithHydroData,
} from "./WaterClassificationProvider.js";

const LAKE_SUBBOX_CHUNK = 32;

/** @internal */
export interface LakePolygon {
  west: number;
  south: number;
  east: number;
  north: number;
  waterTypeCode: number;
  sqrtMaxDepthQ8: number;
  /** Flattened [lon0, lat0, lon1, lat1, …] radians, closing point removed. */
  rings: Float64Array[];
  ringSubBoxes?: (Float64Array | undefined)[];
}

function buildLakeRingSubBoxes(ring: Float64Array): Float64Array | undefined {
  const vertexCount = ring.length / 2;
  if (vertexCount <= 64) {
    return undefined;
  }
  const numChunks = Math.ceil(vertexCount / LAKE_SUBBOX_CHUNK);
  const rBoxes = new Float64Array(numChunks * 4);
  for (let c = 0; c < numChunks; c++) {
    let bW = Infinity;
    let bS = Infinity;
    let bE = -Infinity;
    let bN = -Infinity;
    const start = c * LAKE_SUBBOX_CHUNK;
    const end = Math.min(vertexCount, start + LAKE_SUBBOX_CHUNK + 1);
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
    if (start + LAKE_SUBBOX_CHUNK >= vertexCount && vertexCount > 0) {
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

function getLakeRingSubBoxes(
  poly: LakePolygon,
  rIdx: number,
): Float64Array | undefined {
  return poly.ringSubBoxes?.[rIdx];
}

/** Magic header (`0x314d574c` = `"LWM1"`) for legacy v1 lake-water-mask assets. */
export const MAGIC_LWM1 = 0x314d574c;
/** Magic header (`0x324d574c` = `"LWM2"`) for v2 lake-water-mask assets. */
export const MAGIC_LWM2 = 0x324d574c;

/**
 * LWM2 water-type codes the lake provider skips: 5 (playa) and 8 (widened
 * coral-reef strip). `globe.lakeWaterMask` shipped painting lakes and
 * reservoirs only; the playa and reef polygons joined the asset later, and
 * whether the flag should paint them is an open maintainer ruling (MQ-10).
 * They stay in the asset, which the bathymetry tensor builder reads offline,
 * so lifting this set is the whole change once the ruling allows it.
 */
const LAKE_MASK_EXCLUDED_WATER_TYPES: ReadonlySet<number> = new Set([5, 8]);

// Padded lake scratch (292 = 256 + 2 * (15 + 1 + 2): the field radius and the
// smoothing radius); grown on first use, never at import.
const PADDED_LAKE_SCRATCH_MAX = 292 * 292;
let _scratchPaddedLakeMask = new Uint8Array(0);
let _scratchPaddedMetaG = new Uint8Array(0);

function ensurePaddedLakeScratch(): void {
  if (_scratchPaddedLakeMask.length === 0) {
    _scratchPaddedLakeMask = new Uint8Array(PADDED_LAKE_SCRATCH_MAX);
    _scratchPaddedMetaG = new Uint8Array(PADDED_LAKE_SCRATCH_MAX);
  }
}

/**
 * Diagnostic: bytes currently held by the module-scope padded lake scratch.
 * Zero until the first padded lake tile is rasterised.
 *
 * @internal
 */
export function getPaddedLakeScratchBytes(): number {
  return _scratchPaddedLakeMask.byteLength + _scratchPaddedMetaG.byteLength;
}

/**
 * Lake water classification backed by the packed Natural Earth 1:10m lakes
 * asset (`Assets/WaterMask/ne10mLakes.bin`, produced by
 * `Tools/build-lake-water-mask.mjs`; format documented there).
 *
 * Rasterization is scanline even-odd at water-mask texel centers, in
 * geographic (linear-in-lat/lon) space — matching how the globe shaders
 * map water-mask UVs over a terrain tile's rectangle (row 0 = north,
 * the same orientation the provider masks use; the WebGL shader V-flip
 * and the WebGPU south-origin row reversal both key off that
 * convention, see `WebGPUGlobeSurfaceTextures.getOrCreateWaterMaskTexture`).
 *
 * The playa (type 5) and widened coral-reef (type 8) entries that were
 * added to the asset after the flag shipped are skipped at parse time
 * (`LAKE_MASK_EXCLUDED_WATER_TYPES`), so the flag still paints what it
 * shipped with. Whether it should paint those two types is an open
 * maintainer ruling (MQ-10, fix item DE-13).
 */
export class LakeWaterClassificationProvider implements WaterClassificationProvider {
  private _polygons: LakePolygon[] = [];
  private _spatialGrid?: SpatialBoundingGridIndex;
  private _ready = false;
  // Whole-dataset bounds for a single cheap early-out per tile.
  private _west = Infinity;
  private _south = Infinity;
  private _east = -Infinity;
  private _north = -Infinity;

  /**
   * @param buffer The fetched `ne10mLakes.bin` payload.
   * @throws Error when the buffer is not an LWM1 asset.
   */
  constructor(buffer: ArrayBuffer) {
    const view = new DataView(buffer);
    const magic = view.getUint32(0, true);
    if (magic !== MAGIC_LWM1 && magic !== MAGIC_LWM2) {
      throw new Error(
        "LakeWaterClassificationProvider: not an LWM1/LWM2 lake-mask asset",
      );
    }
    const isLwm2 = magic === MAGIC_LWM2;
    const polygonCount = view.getUint32(4, true);
    let o = 8;
    const polygons: LakePolygon[] = [];
    const coordArena = new Float64Array(Math.ceil(buffer.byteLength / 2));
    let coordOffset = 0;
    for (let p = 0; p < polygonCount; p++) {
      let west: number;
      let south: number;
      let east: number;
      let north: number;
      let waterTypeCode = 1;
      let sqrtMaxDepthQ8 = 45;
      let ringCount: number;
      if (isLwm2) {
        west = view.getFloat32(o, true);
        south = view.getFloat32(o + 4, true);
        east = view.getFloat32(o + 8, true);
        north = view.getFloat32(o + 12, true);
        waterTypeCode = view.getUint8(o + 16);
        sqrtMaxDepthQ8 = view.getUint8(o + 17);
        ringCount = view.getUint16(o + 18, true);
        o += 20;
      } else {
        west = view.getFloat64(o, true);
        south = view.getFloat64(o + 8, true);
        east = view.getFloat64(o + 16, true);
        north = view.getFloat64(o + 24, true);
        o += 32;
        ringCount = view.getUint32(o, true);
        o += 4;
      }
      if (LAKE_MASK_EXCLUDED_WATER_TYPES.has(waterTypeCode)) {
        // Step over the rings without decoding them: an excluded polygon
        // takes no arena space and never reaches the grid or the bounds.
        for (let r = 0; r < ringCount; r++) {
          o += 4 + view.getUint32(o, true) * 4;
        }
        continue;
      }
      const lonSpan = (east - west) / 65535.0;
      const latSpan = (north - south) / 65535.0;
      const rings: Float64Array[] = new Array(ringCount);
      let ringSubBoxes: (Float64Array | undefined)[] | undefined;
      for (let r = 0; r < ringCount; r++) {
        const vertexCount = view.getUint32(o, true);
        o += 4;
        const coordCount = vertexCount * 2;
        const ring = coordArena.subarray(coordOffset, coordOffset + coordCount);
        coordOffset += coordCount;
        for (let i = 0; i < vertexCount; i++) {
          ring[i * 2] = west + view.getUint16(o, true) * lonSpan;
          ring[i * 2 + 1] = south + view.getUint16(o + 2, true) * latSpan;
          o += 4;
        }
        rings[r] = ring;
        if (vertexCount > 64) {
          if (ringSubBoxes === undefined) {
            ringSubBoxes = new Array(ringCount);
          }
          ringSubBoxes[r] = buildLakeRingSubBoxes(ring);
        }
      }
      polygons.push({
        west,
        south,
        east,
        north,
        waterTypeCode,
        sqrtMaxDepthQ8,
        rings,
        ringSubBoxes,
      });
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
    this._polygons = polygons;
    this._spatialGrid = new SpatialBoundingGridIndex(polygons);
    this._ready = true;
  }

  get ready(): boolean {
    return this._ready;
  }

  private _collectAntimeridianLakePasses(
    paddedRect: GeographicRectangle,
    invDLon: number,
    invDLat: number,
  ): { rasterRect: GeographicRectangle; polygons: LakePolygon[] }[] {
    if (!this._spatialGrid) {
      return [];
    }
    const twoPi = Math.PI * 2.0;
    const seamMargin = 0.08;
    const rawPasses: {
      queryRect: GeographicRectangle;
      rasterRect: GeographicRectangle;
    }[] = [];
    if (paddedRect.west < -Math.PI + seamMargin) {
      rawPasses.push({
        queryRect: {
          west: Math.max(
            -Math.PI,
            Math.min(Math.PI, paddedRect.west + twoPi) - seamMargin,
          ),
          south: paddedRect.south,
          east: Math.PI,
          north: paddedRect.north,
        },
        rasterRect: {
          west: paddedRect.west + twoPi,
          south: paddedRect.south,
          east: paddedRect.east + twoPi,
          north: paddedRect.north,
        },
      });
    }
    if (paddedRect.east > Math.PI - seamMargin) {
      rawPasses.push({
        queryRect: {
          west: -Math.PI,
          south: paddedRect.south,
          east: Math.min(
            Math.PI,
            Math.max(-Math.PI, paddedRect.east - twoPi) + seamMargin,
          ),
          north: paddedRect.north,
        },
        rasterRect: {
          west: paddedRect.west - twoPi,
          south: paddedRect.south,
          east: paddedRect.east - twoPi,
          north: paddedRect.north,
        },
      });
    }
    const groups: {
      rasterRect: GeographicRectangle;
      polygons: LakePolygon[];
    }[] = [];
    const polygons = this._polygons;
    for (let k = 0; k < rawPasses.length; k++) {
      const pass = rawPasses[k];
      const matched: LakePolygon[] = [];
      const indices = this._spatialGrid.query(pass.queryRect);
      for (let i = 0; i < indices.length; i++) {
        const p = polygons[indices[i]];
        if (
          pass.rasterRect.east >= p.west &&
          pass.rasterRect.west <= p.east &&
          pass.rasterRect.north >= p.south &&
          pass.rasterRect.south <= p.north &&
          Math.ceil((pass.rasterRect.north - p.north) * invDLat - 0.5) <=
            Math.floor((pass.rasterRect.north - p.south) * invDLat - 0.5) &&
          Math.ceil((p.west - pass.rasterRect.west) * invDLon - 0.5) <
            Math.ceil((p.east - pass.rasterRect.west) * invDLon - 0.5)
        ) {
          matched.push(p);
        }
      }
      if (matched.length > 0) {
        groups.push({ rasterRect: pass.rasterRect, polygons: matched });
      }
    }
    return groups;
  }

  intersectsRectangle(rectangle: GeographicRectangle): boolean {
    if (!this._ready || !this._spatialGrid) {
      return false;
    }
    if (rectangle.north < this._south || rectangle.south > this._north) {
      return false;
    }
    const polygons = this._polygons;
    if (rectangle.east >= this._west && rectangle.west <= this._east) {
      const candidateIndices = this._spatialGrid.query(rectangle);
      for (let i = 0; i < candidateIndices.length; i++) {
        const p = polygons[candidateIndices[i]];
        if (
          rectangle.east >= p.west &&
          rectangle.west <= p.east &&
          rectangle.north >= p.south &&
          rectangle.south <= p.north
        ) {
          return true;
        }
      }
    }
    const dLon = (rectangle.east - rectangle.west) / DEFAULT_EXPANDED_SIZE;
    const dLat = (rectangle.north - rectangle.south) / DEFAULT_EXPANDED_SIZE;
    const padLon = 17.0 * dLon;
    if (
      dLon > 0 &&
      (rectangle.west - padLon < -Math.PI + 0.08 ||
        rectangle.east + padLon > Math.PI - 0.08)
    ) {
      const paddedRect: GeographicRectangle = {
        west: rectangle.west - padLon,
        south: rectangle.south - 17.0 * dLat,
        east: rectangle.east + padLon,
        north: rectangle.north + 17.0 * dLat,
      };
      return (
        this._collectAntimeridianLakePasses(
          paddedRect,
          1.0 / Math.max(dLon, 1e-12),
          1.0 / Math.max(dLat, 1e-12),
        ).length > 0
      );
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
    // 1-byte all-WATER fast path: nothing to add.
    if (providerMask.length === 1 && providerMask[0] !== 0) {
      return undefined;
    }

    const size =
      providerMask.length === 1
        ? (expandedSize ?? DEFAULT_EXPANDED_SIZE)
        : Math.round(Math.sqrt(providerMask.length));
    const dLon = (rectangle.east - rectangle.west) / Math.max(size, 1);
    const dLat = (rectangle.north - rectangle.south) / Math.max(size, 1);
    const tileSpanMeters = Math.max(
      (rectangle.north - rectangle.south) * 6378137.0,
      1.0,
    );
    const texelMeters = tileSpanMeters / Math.max(size, 1);
    const sdfRadius =
      size === DEFAULT_EXPANDED_SIZE
        ? Math.max(8.0, Math.min(15.0, 480.0 / texelMeters))
        : 6.0;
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

    const invDLon = 1.0 / Math.max(dLon, 1e-12);
    const invDLat = 1.0 / Math.max(dLat, 1e-12);
    const candidates: LakePolygon[] = [];
    const polygons = this._polygons;
    const candidateIndices = this._spatialGrid.query(paddedRect);
    for (let i = 0; i < candidateIndices.length; i++) {
      const p = polygons[candidateIndices[i]];
      if (
        paddedRect.east >= p.west &&
        paddedRect.west <= p.east &&
        paddedRect.north >= p.south &&
        paddedRect.south <= p.north &&
        Math.ceil((paddedRect.north - p.north) * invDLat - 0.5) <=
          Math.floor((paddedRect.north - p.south) * invDLat - 0.5) &&
        Math.ceil((p.west - paddedRect.west) * invDLon - 0.5) <
          Math.ceil((p.east - paddedRect.west) * invDLon - 0.5)
      ) {
        candidates.push(p);
      }
    }
    const acrossSeam = this._collectAntimeridianLakePasses(
      paddedRect,
      invDLon,
      invDLat,
    );
    if (candidates.length === 0 && acrossSeam.length === 0) {
      return undefined;
    }

    const paddedLen = paddedSize * paddedSize;
    const useScratch = pad > 0 && paddedLen <= PADDED_LAKE_SCRATCH_MAX;
    if (useScratch) {
      ensurePaddedLakeScratch();
    }
    const paddedLakeMask = useScratch
      ? _scratchPaddedLakeMask.subarray(0, paddedLen)
      : new Uint8Array(paddedLen);
    const paddedMetaG = useScratch
      ? _scratchPaddedMetaG.subarray(0, paddedLen)
      : new Uint8Array(paddedLen);
    if (pad > 0) {
      paddedLakeMask.fill(0);
      paddedMetaG.fill(0);
    }
    let dominantMetaG = 1 | (3 << 4);

    let changed = false;
    for (const polygon of candidates) {
      const depthNibble = Math.max(
        1,
        Math.min(15, Math.round((polygon.sqrtMaxDepthQ8 ?? 45) / 17)),
      );
      const polyMetaG =
        ((polygon.waterTypeCode ?? 1) & 0x0f) | (depthNibble << 4);
      if (
        rasterizePolygon(
          polygon,
          paddedRect,
          paddedSize,
          paddedLakeMask,
          paddedMetaG,
          polyMetaG,
        )
      ) {
        dominantMetaG = polyMetaG;
        changed = true;
      }
    }
    for (let g = 0; g < acrossSeam.length; g++) {
      const group = acrossSeam[g];
      for (const polygon of group.polygons) {
        const depthNibble = Math.max(
          1,
          Math.min(15, Math.round((polygon.sqrtMaxDepthQ8 ?? 45) / 17)),
        );
        const polyMetaG =
          ((polygon.waterTypeCode ?? 1) & 0x0f) | (depthNibble << 4);
        if (
          rasterizePolygon(
            polygon,
            group.rasterRect,
            paddedSize,
            paddedLakeMask,
            paddedMetaG,
            polyMetaG,
          )
        ) {
          dominantMetaG = polyMetaG;
          changed = true;
        }
      }
    }
    if (!changed) {
      return undefined;
    }

    if (size >= 32) {
      applyCoastalSignedDistanceField(paddedLakeMask, paddedSize, sdfRadius);
    }

    if (pad > 0) {
      let anyNonZero = false;
      outerScan: for (let r = 0; r < size; r++) {
        const srcRow = (r + pad) * paddedSize + pad;
        for (let c = 0; c < size; c++) {
          if (paddedLakeMask[srcRow + c] !== 0) {
            anyNonZero = true;
            break outerScan;
          }
        }
      }
      if (!anyNonZero) {
        return undefined;
      }
    }

    const out: WaterMaskWithHydroData =
      pad === 0 && providerMask.length === 1
        ? paddedLakeMask
        : new Uint8Array(size * size);
    const prevHydro = (providerMask as WaterMaskWithHydroData)._rgbaHydroData;
    const rgba = new Uint8Array(size * size * 4);
    const hasPrevHydro =
      prevHydro !== undefined && prevHydro.length === size * size * 4;
    const isPureLandBase = providerMask.length === 1 && providerMask[0] === 0;
    out._hasOceanWater = isPureLandBase
      ? false
      : ((providerMask as WaterMaskWithHydroData)._hasOceanWater ?? true);

    if (isPureLandBase && !hasPrevHydro) {
      new Uint32Array(rgba.buffer, rgba.byteOffset, size * size).fill(
        0x7d800000,
      );
      if (pad === 0) {
        for (let i = 0; i < size * size; i++) {
          const lVal = paddedLakeMask[i];
          if (lVal > 0) {
            const o4 = i * 4;
            rgba[o4] = lVal;
            rgba[o4 + 1] = paddedMetaG[i] || dominantMetaG;
          }
        }
      } else {
        for (let r = 0; r < size; r++) {
          const srcRow = (r + pad) * paddedSize + pad;
          const dstRow = r * size;
          for (let c = 0; c < size; c++) {
            const lVal = paddedLakeMask[srcRow + c];
            if (lVal > 0) {
              const i = dstRow + c;
              out[i] = lVal;
              const o4 = i * 4;
              rgba[o4] = lVal;
              rgba[o4 + 1] = paddedMetaG[srcRow + c] || dominantMetaG;
            }
          }
        }
      }
    } else {
      for (let r = 0; r < size; r++) {
        const srcRow = (r + pad) * paddedSize + pad;
        const dstRow = r * size;
        for (let c = 0; c < size; c++) {
          const i = dstRow + c;
          const lVal = paddedLakeMask[srcRow + c];
          const pVal = providerMask.length === 1 ? 0 : providerMask[i];
          const finalSdf = lVal >= pVal ? lVal : pVal;
          out[i] = finalSdf;
          const o4 = i * 4;
          rgba[o4] = finalSdf;
          if (lVal > 0 && lVal >= pVal) {
            const mG = paddedMetaG[srcRow + c] || dominantMetaG;
            rgba[o4 + 1] = mG;
            rgba[o4 + 2] = 128;
            rgba[o4 + 3] = 125;
          } else if (hasPrevHydro) {
            rgba[o4 + 1] = prevHydro[o4 + 1];
            rgba[o4 + 2] = prevHydro[o4 + 2];
            rgba[o4 + 3] = prevHydro[o4 + 3];
          } else {
            rgba[o4 + 1] = 0;
            rgba[o4 + 2] = 128;
            rgba[o4 + 3] = 125;
          }
        }
      }
    }
    out._rgbaHydroData = rgba;
    return out;
  }
}

const _scratchLakeRows: number[][] = [];

function getLakeRowList(r: number): number[] {
  let list = _scratchLakeRows[r];
  if (list === undefined) {
    list = [];
    _scratchLakeRows[r] = list;
  }
  return list;
}

/**
 * Scanline even-odd fill of one lake polygon (outer ring + holes share
 * parity) into a north-first size×size mask over `rectangle`. Texel
 * centers are sampled; crossings use the half-open `[yLow, yHigh)` rule
 * so shared ring vertices count exactly once. Returns true when any
 * texel changed. Row 0 = north (image order — the provider-mask
 * convention, see class doc).
 */
/** @internal */
export function rasterizePolygon(
  polygon: LakePolygon,
  rectangle: GeographicRectangle,
  size: number,
  out: Uint8Array,
  outMetaG?: Uint8Array,
  polyMetaG: number = 1,
): boolean {
  const west = rectangle.west;
  const north = rectangle.north;
  const south = rectangle.south;
  const dLon = (rectangle.east - rectangle.west) / size;
  const dLat = (rectangle.north - rectangle.south) / size;
  if (!(dLon > 0) || !(dLat > 0)) {
    return false;
  }

  const invDLon = 1.0 / dLon;
  const invDLat = 1.0 / dLat;
  let hasCrossings = false;
  let minRowTouched = size;
  let maxRowTouched = -1;

  const rings = polygon.rings;
  for (let rIdx = 0; rIdx < rings.length; rIdx++) {
    const ring = rings[rIdx];
    const vertexCount = ring.length / 2;
    const rBoxes = getLakeRingSubBoxes(polygon, rIdx);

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
          Math.ceil((north - bN) * invDLat - 0.5) >
          Math.floor((north - bS) * invDLat - 0.5)
        ) {
          continue;
        }
        const start = c * LAKE_SUBBOX_CHUNK;
        const end = Math.min(vertexCount, start + LAKE_SUBBOX_CHUNK);
        for (let i = start; i < end; i++) {
          const j = i + 1 === vertexCount ? 0 : i + 1;
          const x0 = ring[i * 2];
          const y0 = ring[i * 2 + 1];
          const x1 = ring[j * 2];
          const y1 = ring[j * 2 + 1];
          if (y0 === y1) {
            continue;
          }
          const yLow = y0 < y1 ? y0 : y1;
          const yHigh = y0 > y1 ? y0 : y1;
          if (yHigh <= south || yLow >= north) {
            continue;
          }
          let rStart = Math.ceil((north - yHigh) * invDLat - 0.5);
          let rEnd = Math.floor((north - yLow) * invDLat - 0.5);
          if (rStart > rEnd) {
            continue;
          }
          if (rStart < 0) {
            rStart = 0;
          }
          if (rEnd > size - 1) {
            rEnd = size - 1;
          }
          if (rStart > rEnd) {
            continue;
          }
          const invDy = (x1 - x0) / (y1 - y0);
          for (let r = rStart; r <= rEnd; r++) {
            const lat = north - (r + 0.5) * dLat;
            if ((y0 <= lat && y1 > lat) || (y1 <= lat && y0 > lat)) {
              const lon = x0 + (lat - y0) * invDy;
              getLakeRowList(r).push(lon);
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
        if (y0 === y1) {
          continue;
        }
        const yLow = y0 < y1 ? y0 : y1;
        const yHigh = y0 > y1 ? y0 : y1;
        if (yHigh <= south || yLow >= north) {
          continue;
        }
        // Rows whose center latitude lies within [yLow, yHigh):
        // centerLat(r) = north − (r + 0.5)·dLat.
        let rStart = Math.ceil((north - yHigh) * invDLat - 0.5);
        let rEnd = Math.floor((north - yLow) * invDLat - 0.5);
        if (rStart > rEnd) {
          continue;
        }
        if (rStart < 0) {
          rStart = 0;
        }
        if (rEnd > size - 1) {
          rEnd = size - 1;
        }
        if (rStart > rEnd) {
          continue;
        }
        const invDy = (x1 - x0) / (y1 - y0);
        for (let r = rStart; r <= rEnd; r++) {
          const lat = north - (r + 0.5) * dLat;
          // Half-open crossing rule (even-odd).
          if ((y0 <= lat && y1 > lat) || (y1 <= lat && y0 > lat)) {
            const lon = x0 + (lat - y0) * invDy;
            getLakeRowList(r).push(lon);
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
    const crossings = _scratchLakeRows[r];
    if (crossings === undefined) {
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
    const rowOffset = r * size;
    // Pair up crossings; an odd trailing crossing (degenerate ring) is
    // dropped rather than filling to the tile edge.
    const pairCount = len - (len % 2);
    for (let k = 0; k < pairCount; k += 2) {
      const lonEnter = crossings[k];
      const lonExit = crossings[k + 1];
      // Texel columns whose center lies within [lonEnter, lonExit):
      // centerLon(c) = west + (c + 0.5)·dLon.
      let cStart = Math.ceil((lonEnter - west) * invDLon - 0.5);
      let cEnd = Math.ceil((lonExit - west) * invDLon - 0.5) - 1;
      if (cStart < 0) {
        cStart = 0;
      }
      if (cEnd > size - 1) {
        cEnd = size - 1;
      }
      for (let c = cStart; c <= cEnd; c++) {
        const idx = rowOffset + c;
        if (out[idx] !== 255) {
          out[idx] = 255;
          changed = true;
        }
        if (outMetaG !== undefined) {
          outMetaG[idx] = polyMetaG;
        }
      }
    }
    crossings.length = 0;
  }
  return changed;
}

export default LakeWaterClassificationProvider;
