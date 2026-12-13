/**
 * On-demand quadtree streaming provider (`Z8-Z14`) for hydrography and
 * bathymetry tiles backed by `PMTilesHydroArchive` or a custom tile fetcher.
 *
 * @module Scene/PMTilesWaterAndBathymetryProvider
 */

import { wmtsCoordAtLonLat, wmtsTileRectangle } from "./BathymetryTensorMap.js";
import { LakeWaterClassificationProvider } from "./LakeWaterClassificationProvider.js";
import { DEFAULT_EXPANDED_SIZE } from "./RiverWaterClassificationProvider.js";
import {
  PMTilesHydroArchive,
  type PMTilesHydroArchiveOptions,
} from "./PMTilesHydroArchive.js";
import WasmHydroBridge from "./WasmHydroBridge.js";
import type {
  GeographicRectangle,
  WaterClassificationProvider,
  WaterMaskWithHydroData,
} from "./WaterClassificationProvider.js";

export interface PMTilesHydrographyTileEntry {
  level: number;
  x: number;
  y: number;
  size: number;
  rectangle: GeographicRectangle;
  mask: Uint8Array;
  rgbaHydroData: Uint8Array;
  upsampledFromParent: boolean;
}

/**
 * On-demand quadtree streaming provider (`Z8–Z14`) for high-resolution hydrography
 * and bathymetry tiles (`.pmtiles` / HTTP Range / tile URL templates), with bounded
 * LRU caching, asynchronous tile prefetching, and automatic parent-tile CLOD upsampling.
 *
 * Wired at runtime through {@link PMTilesHydroArchive} when `Globe.hydroClipmapUrl`
 * is configured, feeding {@link ToroidalHydroClipmap} and tile water-mask
 * augmentation.
 *
 * @experimental The streaming archive schema and options may evolve.
 */
export class PMTilesWaterAndBathymetryProvider implements WaterClassificationProvider {
  private _tileSize: number;
  private _maxCachedTiles: number;
  private _minStreamingLevel: number;
  private _maxStreamingLevel: number;
  private _tileCache = new Map<string, PMTilesHydrographyTileEntry>();
  private _archive?: PMTilesHydroArchive;
  private _onTileLoaded?: (entry: PMTilesHydrographyTileEntry) => void;
  private _tileFetcher?: (
    level: number,
    x: number,
    y: number,
    rectangle: GeographicRectangle,
  ) =>
    | Promise<Uint8Array | ArrayBuffer | undefined>
    | Uint8Array
    | ArrayBuffer
    | undefined;
  private _fallbackProvider?: WaterClassificationProvider;
  private _ready = true;
  private _epoch = 0;

  constructor(options?: {
    tileSize?: number;
    maxCachedTiles?: number;
    minStreamingLevel?: number;
    maxStreamingLevel?: number;
    archive?: PMTilesHydroArchive;
    onTileLoaded?: (entry: PMTilesHydrographyTileEntry) => void;
    fallbackProvider?: WaterClassificationProvider;
    tileFetcher?: (
      level: number,
      x: number,
      y: number,
      rectangle: GeographicRectangle,
    ) =>
      | Promise<Uint8Array | ArrayBuffer | undefined>
      | Uint8Array
      | ArrayBuffer
      | undefined;
  }) {
    this._tileSize = Math.max(16, Math.min(256, options?.tileSize ?? 64));
    this._maxCachedTiles = Math.max(8, options?.maxCachedTiles ?? 128);
    this._minStreamingLevel = options?.minStreamingLevel ?? 8;
    this._maxStreamingLevel = options?.maxStreamingLevel ?? 14;
    this._archive = options?.archive;
    this._onTileLoaded = options?.onTileLoaded;
    this._fallbackProvider = options?.fallbackProvider;
    this._tileFetcher =
      options?.tileFetcher ??
      (options?.archive
        ? (level: number, x: number, y: number) => {
            const archive = options.archive!;
            const squareLimit = Math.pow(2, level);
            const primary =
              x < squareLimit
                ? archive.getTileZxy(level, x, y)
                : Promise.resolve(null);
            return primary.then((bytes) => {
              if (bytes) {
                return bytes;
              }
              return archive
                .getTileZxy(level + 1, x, y)
                .then((alt) => alt ?? undefined);
            });
          }
        : undefined);
  }

  static fromArchive(
    archive: PMTilesHydroArchive,
    options?: {
      tileSize?: number;
      maxCachedTiles?: number;
      minStreamingLevel?: number;
      maxStreamingLevel?: number;
      onTileLoaded?: (entry: PMTilesHydrographyTileEntry) => void;
      fallbackProvider?: WaterClassificationProvider;
    },
  ): PMTilesWaterAndBathymetryProvider {
    return new PMTilesWaterAndBathymetryProvider({
      ...options,
      archive,
    });
  }

  static fromUrl(
    url: string,
    options?: PMTilesHydroArchiveOptions & {
      tileSize?: number;
      maxCachedTiles?: number;
      minStreamingLevel?: number;
      maxStreamingLevel?: number;
      onTileLoaded?: (entry: PMTilesHydrographyTileEntry) => void;
      fallbackProvider?: WaterClassificationProvider;
    },
  ): PMTilesWaterAndBathymetryProvider {
    const archive = new PMTilesHydroArchive({
      ...options,
      url,
    });
    return PMTilesWaterAndBathymetryProvider.fromArchive(archive, options);
  }

  get archive(): PMTilesHydroArchive | undefined {
    return this._archive;
  }

  get wasmBridge(): WasmHydroBridge {
    let bridge = (this as { _wasmBridge?: WasmHydroBridge })._wasmBridge;
    if (!bridge) {
      bridge = new WasmHydroBridge();
      (this as { _wasmBridge?: WasmHydroBridge })._wasmBridge = bridge;
    }
    return bridge;
  }

  loadWasm(glueUrl?: string): Promise<boolean> {
    return this.wasmBridge.loadWasm(glueUrl);
  }

  setOnTileLoaded(
    listener: ((entry: PMTilesHydrographyTileEntry) => void) | undefined,
  ): void {
    this._onTileLoaded = listener;
  }

  get ready(): boolean {
    return this._ready && (this._fallbackProvider?.ready ?? true);
  }

  get epoch(): number {
    return this._epoch + (this._fallbackProvider?.epoch ?? 0);
  }

  get cachedTileCount(): number {
    return this._tileCache.size;
  }

  get minStreamingLevel(): number {
    return this._minStreamingLevel;
  }

  get maxStreamingLevel(): number {
    return this._maxStreamingLevel;
  }

  private _cacheSet(
    key: string,
    entry: PMTilesHydrographyTileEntry,
  ): PMTilesHydrographyTileEntry {
    if (this._tileCache.size >= this._maxCachedTiles) {
      const oldest = this._tileCache.keys().next().value;
      if (oldest !== undefined) {
        this._tileCache.delete(oldest);
      }
    }
    this._tileCache.set(key, entry);
    return entry;
  }

  /**
   * Registers a decoded quadtree tile `(level, x, y)` into the LRU cache.
   */
  putTile(
    level: number,
    x: number,
    y: number,
    rgbaOrLwmBytes: Uint8Array | ArrayBuffer,
  ): PMTilesHydrographyTileEntry {
    const rect = wmtsTileRectangle(x, y, level);
    const size = this._tileSize;
    const raw =
      rgbaOrLwmBytes instanceof Uint8Array
        ? rgbaOrLwmBytes
        : new Uint8Array(rgbaOrLwmBytes);

    let mask: WaterMaskWithHydroData;
    let rgbaHydroData: Uint8Array;

    if (raw.byteLength === size * size * 4) {
      mask = new Uint8Array(size * size);
      rgbaHydroData = new Uint8Array(raw);
      for (let i = 0; i < size * size; i++) {
        mask[i] = rgbaHydroData[i * 4];
        if (rgbaHydroData[i * 4 + 3] === 0 || rgbaHydroData[i * 4 + 3] >= 250) {
          rgbaHydroData[i * 4 + 3] = 125;
        }
      }
      mask._rgbaHydroData = rgbaHydroData;
    } else {
      const buf = raw.buffer.slice(
        raw.byteOffset,
        raw.byteOffset + raw.byteLength,
      );
      const subProvider = new LakeWaterClassificationProvider(
        buf as ArrayBuffer,
      );
      const augmented =
        subProvider.augmentWaterMask(new Uint8Array([0]), rect, size) ??
        new Uint8Array(size * size);
      mask = augmented as WaterMaskWithHydroData;
      rgbaHydroData = mask._rgbaHydroData ?? new Uint8Array(size * size * 4);
      mask._rgbaHydroData = rgbaHydroData;
    }

    const entry: PMTilesHydrographyTileEntry = {
      level,
      x,
      y,
      size,
      rectangle: rect,
      mask,
      rgbaHydroData,
      upsampledFromParent: false,
    };
    this._onTileLoaded?.(entry);
    this._epoch++;
    return this._cacheSet(`L${level}_X${x}_Y${y}`, entry);
  }

  /**
   * Asynchronously prefetches a quadtree tile `(level, x, y)` into the LRU cache.
   */
  prefetchTile(
    x: number,
    y: number,
    level: number,
  ): Promise<PMTilesHydrographyTileEntry | undefined> {
    const key = `L${level}_X${x}_Y${y}`;
    const hit = this._tileCache.get(key);
    if (hit !== undefined) {
      this._tileCache.delete(key);
      this._tileCache.set(key, hit);
      return Promise.resolve(hit);
    }
    const tileFetcher = this._tileFetcher;
    if (!tileFetcher) {
      return Promise.resolve(undefined);
    }
    const rect = wmtsTileRectangle(x, y, level);
    try {
      return Promise.resolve(tileFetcher(level, x, y, rect)).then((payload) => {
        if (!payload) {
          return undefined;
        }
        return this.putTile(level, x, y, payload);
      });
    } catch (error) {
      return Promise.reject(error);
    }
  }

  /**
   * Bilinearly upsamples a cached ancestor tile into child `(childLevel, childX, childY)`.
   */
  upsampleParentTile(
    parent: PMTilesHydrographyTileEntry,
    childX: number,
    childY: number,
    childLevel: number,
  ): PMTilesHydrographyTileEntry {
    const levelDelta = Math.max(0, childLevel - parent.level);
    const scale = 1.0 / Math.pow(2, levelDelta);
    const localX = childX - (parent.x << levelDelta);
    const localY = childY - (parent.y << levelDelta);
    const uOffset = Math.max(0.0, Math.min(1.0 - scale, localX * scale));
    const vOffset = Math.max(0.0, Math.min(1.0 - scale, localY * scale));

    const size = parent.size;
    const srcRgba = parent.rgbaHydroData;
    const dstMask: WaterMaskWithHydroData = new Uint8Array(size * size);
    const dstRgba = new Uint8Array(size * size * 4);

    for (let r = 0; r < size; r++) {
      const v = vOffset + ((r + 0.5) / size) * scale;
      const fy = Math.max(0.0, Math.min(size - 1.0, v * size - 0.5));
      const y0 = Math.floor(fy);
      const y1 = Math.min(y0 + 1, size - 1);
      const wy = fy - y0;
      for (let c = 0; c < size; c++) {
        const u = uOffset + ((c + 0.5) / size) * scale;
        const fx = Math.max(0.0, Math.min(size - 1.0, u * size - 0.5));
        const x0 = Math.floor(fx);
        const x1 = Math.min(x0 + 1, size - 1);
        const wx = fx - x0;

        const i00 = (y0 * size + x0) * 4;
        const i10 = (y0 * size + x1) * 4;
        const i01 = (y1 * size + x0) * 4;
        const i11 = (y1 * size + x1) * 4;
        const idx = r * size + c;
        const o4 = idx * 4;

        const sdfTop = srcRgba[i00] * (1.0 - wx) + srcRgba[i10] * wx;
        const sdfBot = srcRgba[i01] * (1.0 - wx) + srcRgba[i11] * wx;
        const sdf = Math.round(sdfTop * (1.0 - wy) + sdfBot * wy);
        const nearX = wx >= 0.5 ? x1 : x0;
        const nearY = wy >= 0.5 ? y1 : y0;
        dstMask[idx] = sdf;
        dstRgba[o4] = sdf;
        dstRgba[o4 + 1] = srcRgba[(nearY * size + nearX) * 4 + 1];
        dstRgba[o4 + 2] = Math.round(
          (srcRgba[i00 + 2] * (1.0 - wx) + srcRgba[i10 + 2] * wx) * (1.0 - wy) +
            (srcRgba[i01 + 2] * (1.0 - wx) + srcRgba[i11 + 2] * wx) * wy,
        );
        dstRgba[o4 + 3] = Math.max(
          1,
          Math.min(
            249,
            Math.round(
              (srcRgba[i00 + 3] * (1.0 - wx) + srcRgba[i10 + 3] * wx) *
                (1.0 - wy) +
                (srcRgba[i01 + 3] * (1.0 - wx) + srcRgba[i11 + 3] * wx) * wy,
            ),
          ),
        );
      }
    }
    dstMask._rgbaHydroData = dstRgba;
    return {
      level: childLevel,
      x: childX,
      y: childY,
      size,
      rectangle: wmtsTileRectangle(childX, childY, childLevel),
      mask: dstMask,
      rgbaHydroData: dstRgba,
      upsampledFromParent: true,
    };
  }

  intersectsRectangle(rectangle: GeographicRectangle): boolean {
    if (this._tileCache.size > 0) {
      return true;
    }
    return this._fallbackProvider?.intersectsRectangle(rectangle) ?? true;
  }

  generateWaterMask(
    rectangle: GeographicRectangle,
    size: number = DEFAULT_EXPANDED_SIZE,
  ): Uint8Array | undefined {
    const midLon = (rectangle.west + rectangle.east) * 0.5;
    const midLat = (rectangle.south + rectangle.north) * 0.5;
    const latSpan = Math.max(rectangle.north - rectangle.south, 1e-9);
    const estLevel = Math.max(
      0,
      Math.min(
        this._maxStreamingLevel,
        Math.round(Math.log2(Math.PI / latSpan)),
      ),
    );
    const coord = wmtsCoordAtLonLat(midLon, midLat, estLevel);
    const exactKey = `L${coord.level}_X${coord.x}_Y${coord.y}`;
    const exactHit = this._tileCache.get(exactKey);
    if (exactHit !== undefined) {
      this._tileCache.delete(exactKey);
      this._tileCache.set(exactKey, exactHit);
      return exactHit.mask;
    }

    // Walk ancestor quadtree levels for immediate CLOD upsampling while child streams
    for (let pLevel = coord.level - 1; pLevel >= 0; pLevel--) {
      const shift = coord.level - pLevel;
      const px = coord.x >> shift;
      const py = coord.y >> shift;
      const parentHit = this._tileCache.get(`L${pLevel}_X${px}_Y${py}`);
      if (parentHit !== undefined) {
        if (this._tileFetcher && coord.level >= this._minStreamingLevel) {
          void this.prefetchTile(coord.x, coord.y, coord.level);
        }
        return this.upsampleParentTile(parentHit, coord.x, coord.y, coord.level)
          .mask;
      }
    }

    if (this._tileFetcher && coord.level >= this._minStreamingLevel) {
      void this.prefetchTile(coord.x, coord.y, coord.level);
    }
    if (this._fallbackProvider?.generateWaterMask) {
      return this._fallbackProvider.generateWaterMask(rectangle, size);
    }
    return undefined;
  }

  augmentWaterMask(
    providerMask: Uint8Array | Uint8ClampedArray,
    rectangle: GeographicRectangle,
    expandedSize?: number,
  ): Uint8Array | undefined {
    const generated = this.generateWaterMask(
      rectangle,
      expandedSize ?? this._tileSize,
    );
    if (
      generated &&
      (generated.length > 1 ||
        (generated as WaterMaskWithHydroData)._rgbaHydroData !== undefined)
    ) {
      return generated;
    }
    return this._fallbackProvider?.augmentWaterMask(
      providerMask,
      rectangle,
      expandedSize,
    );
  }

  /**
   * Computes quantized bathymetric depth + central-difference slope + shallow
   * hazard RGBA8 pixels, using the WASM SIMD `bathymetry_central_diff_slope`
   * kernel when ready and falling back to an identical scalar JS pass.
   */
  computeBathymetrySlopeRgba(
    depthsMeters: Float32Array,
    width: number,
    height: number,
    sxMeters: number,
    latMeters: number,
  ): Uint8Array {
    const nPx = width * height;
    if (width <= 0 || height <= 0 || depthsMeters.length < nPx) {
      return new Uint8Array(Math.max(0, nPx) * 4);
    }
    const clampedSx = Math.max(1.0, sxMeters);
    const clampedLat = Math.max(1.0, latMeters);
    if (this.wasmBridge.wasmReady) {
      const wasmOut = this.wasmBridge.computeBathymetrySlope(
        depthsMeters,
        width,
        height,
        clampedSx,
        clampedLat,
      );
      if (wasmOut) {
        return wasmOut;
      }
    }
    const out = new Uint8Array(nPx * 4);
    const lastX = width - 1;
    const lastY = height - 1;
    for (let y = 0; y < height; y++) {
      const yp = y > 0 ? y - 1 : 0;
      const yn = y < lastY ? y + 1 : lastY;
      const denomY = Math.max(clampedLat, (yn - yp) * clampedLat);
      const rowOff = y * width;
      for (let x = 0; x < width; x++) {
        const xp = x > 0 ? x - 1 : 0;
        const xn = x < lastX ? x + 1 : lastX;
        const idx = rowOff + x;
        const d = depthsMeters[idx];
        const q = Math.max(0, Math.min(65535, Math.round(d * 5.0)));
        const denomX = Math.max(clampedSx, (xn - xp) * clampedSx);
        const gx =
          (depthsMeters[rowOff + xn] - depthsMeters[rowOff + xp]) / denomX;
        const gy =
          (depthsMeters[yn * width + x] - depthsMeters[yp * width + x]) /
          denomY;
        const slp = Math.min(1.0, Math.hypot(gx, gy));
        const haz =
          d > 0.05 && d < 15.0
            ? Math.max(
                0,
                Math.min(
                  255,
                  Math.round(((1.0 - d / 15.0) * 0.8 + slp * 0.35) * 255.0),
                ),
              )
            : 0;
        const o = idx * 4;
        out[o] = (q >> 8) & 255;
        out[o + 1] = q & 255;
        out[o + 2] = Math.max(0, Math.min(255, Math.round(slp * 255.0)));
        out[o + 3] = haz;
      }
    }
    return out;
  }
}

export default PMTilesWaterAndBathymetryProvider;
