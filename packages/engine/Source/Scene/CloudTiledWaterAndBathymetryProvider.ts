/**
 * Cloud-optimized spatial range-archive (`CWT1`) water classification and
 * bathymetry streaming provider.
 *
 * @module Scene/CloudTiledWaterAndBathymetryProvider
 */

import { GlobalCoastlineWaterClassificationProvider } from "./GlobalCoastlineWaterClassificationProvider.js";
import { LakeWaterClassificationProvider } from "./LakeWaterClassificationProvider.js";
import {
  DEFAULT_EXPANDED_SIZE,
  RiverWaterClassificationProvider,
} from "./RiverWaterClassificationProvider.js";
import {
  CompositeWaterClassificationProvider,
  computeWaterRegionsSignature,
  type BathymetryGridSource,
  type GeographicRectangle,
  type WaterClassificationProvider,
  type WaterRegionOverrideCollection,
} from "./WaterClassificationProvider.js";

export const MAGIC_CWT1 = 0x31545743;

export interface CWT1DirectoryEntry {
  col: number;
  row: number;
  offset: number;
  length: number;
  flags: number;
  featureCount: number;
}

export interface DecodedCWT1Cell {
  col: number;
  row: number;
  byteLength: number;
  composite: CompositeWaterClassificationProvider;
}

/**
 * Cloud-Optimized Per-Tile Hydrography & Bathymetry Streaming Provider (`CWT1` Spatial Range Archive).
 *
 * Parses a compact `10.1 KiB` (`36 x 18`) root spatial directory and streams or slices
 * self-contained `10 deg x 10 deg` hydrography + `0.5 deg` bathymetry cell chunks on demand
 * via HTTP `Range` byte requests (`rangeFetcher(offset, length)`) or zero-copy `ArrayBuffer`
 * slicing, with per-frame synchronous rasterization budgeting so fast camera motion never stalls
 * the main render thread.
 *
 * @experimental No runtime consumer yet: `Globe` never constructs it, and the
 * `globalHydrographyTileArchive.bin` it reads is not wired to any flag. Only
 * specs exercise it. It is scaffolding for a tiled hydrography stream.
 */
export class CloudTiledWaterAndBathymetryProvider implements WaterClassificationProvider {
  private _gridCols = 36;
  private _gridRows = 18;
  private _directory: CWT1DirectoryEntry[] = [];
  private _archiveBuffer?: ArrayBuffer;
  private _rangeFetcher?: (
    offset: number,
    length: number,
  ) => Promise<ArrayBuffer | Uint8Array>;
  private _decodedCells = new Map<number, DecodedCWT1Cell>();
  private _inFlightCells = new Map<
    number,
    Promise<DecodedCWT1Cell | undefined>
  >();
  private _tileCache = new Map<string, Uint8Array>();
  private _maxCachedCells: number;
  private _maxCachedTiles: number;
  private _frameBudgetEnabled: boolean;
  private _maxTilesPerFrame: number;
  private _frameTileCount = 0;
  private _waterRegions?: WaterRegionOverrideCollection;
  private _bytesStreamed = 0;
  private _epoch = 0;

  constructor(options?: {
    directoryOrArchiveBuffer?: ArrayBuffer;
    rangeFetcher?: (
      offset: number,
      length: number,
    ) => Promise<ArrayBuffer | Uint8Array>;
    maxCachedCells?: number;
    maxCachedTiles?: number;
    frameBudgetEnabled?: boolean;
    maxTilesPerFrame?: number;
    waterRegions?: WaterRegionOverrideCollection;
  }) {
    this._maxCachedCells = Math.max(8, options?.maxCachedCells ?? 64);
    this._maxCachedTiles = Math.max(16, options?.maxCachedTiles ?? 256);
    this._frameBudgetEnabled = options?.frameBudgetEnabled ?? false;
    this._maxTilesPerFrame = Math.max(1, options?.maxTilesPerFrame ?? 12);
    this._rangeFetcher = options?.rangeFetcher;
    this._waterRegions = options?.waterRegions;
    if (options?.directoryOrArchiveBuffer) {
      this.loadDirectory(options.directoryOrArchiveBuffer);
    }
  }

  /**
   * Loads the `CWT1` root spatial directory (10,384 bytes) or a full `CWT1` archive buffer.
   */
  loadDirectory(buffer: ArrayBuffer): void {
    if (buffer.byteLength < 16) {
      throw new Error("CloudTiledWaterAndBathymetryProvider: buffer < 16B");
    }
    const view = new DataView(buffer);
    const magic = view.getUint32(0, true);
    if (magic !== MAGIC_CWT1) {
      throw new Error(
        `CloudTiledWaterAndBathymetryProvider: invalid magic 0x${magic.toString(16)}`,
      );
    }
    const cols = view.getUint16(4, true);
    const rows = view.getUint16(6, true);
    const dirOffset = view.getUint32(8, true);
    const totalCells = view.getUint32(12, true);
    if (
      cols === 0 ||
      rows === 0 ||
      totalCells === 0 ||
      totalCells > cols * rows
    ) {
      throw new Error(
        `CloudTiledWaterAndBathymetryProvider: invalid directory header (cols=${cols}, rows=${rows}, totalCells=${totalCells})`,
      );
    }
    const requiredDirEnd = dirOffset + totalCells * 16;
    if (buffer.byteLength < requiredDirEnd) {
      throw new Error(
        `CloudTiledWaterAndBathymetryProvider: directory truncated (${buffer.byteLength} < ${requiredDirEnd})`,
      );
    }
    this._gridCols = cols;
    this._gridRows = rows;
    this._directory = new Array(totalCells);
    let maxEndOffset = requiredDirEnd;
    for (let i = 0; i < totalCells; i++) {
      const dOff = dirOffset + i * 16;
      const offset = view.getUint32(dOff, true);
      const length = view.getUint32(dOff + 4, true);
      const flags = view.getUint32(dOff + 8, true);
      const featureCount = view.getUint32(dOff + 12, true);
      this._directory[i] = {
        col: i % cols,
        row: Math.floor(i / cols),
        offset,
        length,
        flags,
        featureCount,
      };
      if (offset + length > maxEndOffset) {
        maxEndOffset = offset + length;
      }
    }
    this._bytesStreamed += requiredDirEnd;
    if (buffer.byteLength >= maxEndOffset) {
      this._archiveBuffer = buffer;
    }
    this._epoch++;
  }

  get ready(): boolean {
    return this._directory.length > 0;
  }

  get epoch(): number {
    return this._epoch;
  }

  get gridCols(): number {
    return this._gridCols;
  }

  get gridRows(): number {
    return this._gridRows;
  }

  get decodedCellCount(): number {
    return this._decodedCells.size;
  }

  get cachedTileCount(): number {
    return this._tileCache.size;
  }

  get bytesStreamed(): number {
    return this._bytesStreamed;
  }

  get frameBudgetEnabled(): boolean {
    return this._frameBudgetEnabled;
  }

  set frameBudgetEnabled(v: boolean) {
    this._frameBudgetEnabled = v === true;
  }

  /**
   * Resets the per-frame synchronous tile rasterization counter at the start of a frame.
   */
  beginFrameBudget(maxTilesPerFrame?: number): void {
    this._frameTileCount = 0;
    if (maxTilesPerFrame !== undefined && maxTilesPerFrame > 0) {
      this._maxTilesPerFrame = maxTilesPerFrame;
    }
  }

  setWaterRegions(regions: WaterRegionOverrideCollection | undefined): void {
    const prevSig = computeWaterRegionsSignature(this._waterRegions);
    const nextSig = computeWaterRegionsSignature(regions);
    this._waterRegions = regions;
    if (prevSig === nextSig) {
      return;
    }
    for (const cell of this._decodedCells.values()) {
      cell.composite.setWaterRegions(regions);
    }
    this._tileCache.clear();
    this._epoch++;
  }

  /**
   * Resolves a cartographic `(lonRad, latRad)` to its `(col, row, cellIndex)` in the `CWT1` directory.
   */
  lonLatToCellCoord(
    lonRad: number,
    latRad: number,
  ): { col: number; row: number; cellIndex: number } {
    const col = Math.max(
      0,
      Math.min(
        this._gridCols - 1,
        Math.floor(((lonRad + Math.PI) / (2.0 * Math.PI)) * this._gridCols),
      ),
    );
    const row = Math.max(
      0,
      Math.min(
        this._gridRows - 1,
        Math.floor(((Math.PI * 0.5 - latRad) / Math.PI) * this._gridRows),
      ),
    );
    return { col, row, cellIndex: row * this._gridCols + col };
  }

  private _decodeCellPayload(
    col: number,
    row: number,
    cellBytes: Uint8Array,
  ): DecodedCWT1Cell {
    const cellIdx = row * this._gridCols + col;
    const view = new DataView(
      cellBytes.buffer,
      cellBytes.byteOffset,
      cellBytes.byteLength,
    );
    const coastLen = view.getUint32(0, true);
    const lakeLen = view.getUint32(4, true);
    const riverLen = view.getUint32(8, true);
    const bathyLen = view.getUint32(12, true);

    let pOff = 16;
    const providers: WaterClassificationProvider[] = [];

    if (coastLen > 0) {
      const coastSlice = cellBytes.buffer.slice(
        cellBytes.byteOffset + pOff,
        cellBytes.byteOffset + pOff + coastLen,
      ) as ArrayBuffer;
      providers.push(
        new GlobalCoastlineWaterClassificationProvider(coastSlice),
      );
      pOff += coastLen;
    }
    if (lakeLen > 0) {
      const lakeSlice = cellBytes.buffer.slice(
        cellBytes.byteOffset + pOff,
        cellBytes.byteOffset + pOff + lakeLen,
      ) as ArrayBuffer;
      providers.push(new LakeWaterClassificationProvider(lakeSlice));
      pOff += lakeLen;
    }
    if (riverLen > 0) {
      const riverSlice = cellBytes.buffer.slice(
        cellBytes.byteOffset + pOff,
        cellBytes.byteOffset + pOff + riverLen,
      ) as ArrayBuffer;
      providers.push(new RiverWaterClassificationProvider(riverSlice));
      pOff += riverLen;
    }

    let bathySource: BathymetryGridSource | undefined;
    if (bathyLen >= 12) {
      const bView = new DataView(
        cellBytes.buffer,
        cellBytes.byteOffset + pOff,
        bathyLen,
      );
      const bw = bView.getUint16(4, true);
      const bh = bView.getUint16(6, true);
      const dLon = (2.0 * Math.PI) / this._gridCols;
      const dLat = Math.PI / this._gridRows;
      const west = -Math.PI + col * dLon;
      const east = west + dLon;
      const north = Math.PI * 0.5 - row * dLat;
      const south = north - dLat;
      bathySource = {
        width: bw,
        height: bh,
        bathymetryBytes: new Uint8Array(
          cellBytes.buffer,
          cellBytes.byteOffset + pOff + 12,
          bw * bh * 4,
        ),
        west,
        south,
        east,
        north,
      };
    }

    const composite = new CompositeWaterClassificationProvider(providers, {
      bathymetryTensor: bathySource,
      waterRegions: this._waterRegions,
    });

    const decoded: DecodedCWT1Cell = {
      col,
      row,
      byteLength: cellBytes.byteLength,
      composite,
    };

    if (this._decodedCells.size >= this._maxCachedCells) {
      const oldest = this._decodedCells.keys().next().value;
      if (oldest !== undefined) {
        this._decodedCells.delete(oldest);
      }
    }
    this._decodedCells.set(cellIdx, decoded);
    this._bytesStreamed += cellBytes.byteLength;
    this._epoch++;
    return decoded;
  }

  /**
   * Asynchronously fetches and decodes a single `10 deg x 10 deg` spatial cell via HTTP `Range` byte slicing.
   */
  prefetchCell(col: number, row: number): Promise<DecodedCWT1Cell | undefined> {
    if (!this.ready) {
      return Promise.resolve(undefined);
    }
    const cellIdx = row * this._gridCols + col;
    const cached = this._decodedCells.get(cellIdx);
    if (cached !== undefined) {
      this._decodedCells.delete(cellIdx);
      this._decodedCells.set(cellIdx, cached);
      return Promise.resolve(cached);
    }
    const entry = this._directory[cellIdx];
    if (!entry) {
      return Promise.resolve(undefined);
    }

    if (this._archiveBuffer) {
      try {
        const slice = new Uint8Array(
          this._archiveBuffer,
          entry.offset,
          entry.length,
        );
        return Promise.resolve(this._decodeCellPayload(col, row, slice));
      } catch (error) {
        return Promise.reject(error);
      }
    }

    const rangeFetcher = this._rangeFetcher;
    if (!rangeFetcher) {
      return Promise.resolve(undefined);
    }
    let inFlight = this._inFlightCells.get(cellIdx);
    if (!inFlight) {
      try {
        inFlight = Promise.resolve(rangeFetcher(entry.offset, entry.length))
          .then((bufOrBytes) => {
            this._inFlightCells.delete(cellIdx);
            const bytes =
              bufOrBytes instanceof Uint8Array
                ? bufOrBytes
                : new Uint8Array(bufOrBytes);
            return this._decodeCellPayload(col, row, bytes);
          })
          .catch((): DecodedCWT1Cell | undefined => {
            this._inFlightCells.delete(cellIdx);
            return undefined;
          });
        this._inFlightCells.set(cellIdx, inFlight);
      } catch (error) {
        return Promise.reject(error);
      }
    }
    return inFlight;
  }

  private _getOrDecodeCellSync(
    col: number,
    row: number,
  ): DecodedCWT1Cell | undefined {
    const cellIdx = row * this._gridCols + col;
    const cached = this._decodedCells.get(cellIdx);
    if (cached !== undefined) {
      this._decodedCells.delete(cellIdx);
      this._decodedCells.set(cellIdx, cached);
      return cached;
    }
    const entry = this._directory[cellIdx];
    if (!entry) {
      return undefined;
    }
    if (this._archiveBuffer) {
      const slice = new Uint8Array(
        this._archiveBuffer,
        entry.offset,
        entry.length,
      );
      return this._decodeCellPayload(col, row, slice);
    }
    if (this._rangeFetcher) {
      void this.prefetchCell(col, row);
    }
    return undefined;
  }

  intersectsRectangle(rectangle: GeographicRectangle): boolean {
    if (!this.ready) {
      return false;
    }
    const midLon = (rectangle.west + rectangle.east) * 0.5;
    const midLat = (rectangle.south + rectangle.north) * 0.5;
    const { cellIndex } = this.lonLatToCellCoord(midLon, midLat);
    const entry = this._directory[cellIndex];
    return entry !== undefined && entry.flags !== 0;
  }

  generateWaterMask(
    rectangle: GeographicRectangle,
    size: number = DEFAULT_EXPANDED_SIZE,
  ): Uint8Array | undefined {
    if (!this.ready) {
      return new Uint8Array([0]);
    }
    const key = `${rectangle.west.toFixed(10)}_${rectangle.south.toFixed(10)}_${rectangle.east.toFixed(10)}_${rectangle.north.toFixed(10)}_${size}`;
    const hit = this._tileCache.get(key);
    if (hit !== undefined) {
      this._tileCache.delete(key);
      this._tileCache.set(key, hit);
      return hit;
    }

    const midLon = (rectangle.west + rectangle.east) * 0.5;
    const midLat = (rectangle.south + rectangle.north) * 0.5;
    const { col, row } = this.lonLatToCellCoord(midLon, midLat);
    const cell = this._getOrDecodeCellSync(col, row);
    if (!cell) {
      return undefined;
    }

    // Per-frame rasterization budget guard: if exceeded during fast camera motion,
    // return an instant 1x1 preview without caching so the tile upgrades on a subsequent frame.
    if (
      this._frameBudgetEnabled &&
      this._frameTileCount >= this._maxTilesPerFrame
    ) {
      return cell.composite.generateWaterMask(rectangle, 1);
    }
    this._frameTileCount++;

    const mask = cell.composite.generateWaterMask(rectangle, size);
    if (!mask) {
      return undefined;
    }
    if (this._tileCache.size >= this._maxCachedTiles) {
      const oldest = this._tileCache.keys().next().value;
      if (oldest !== undefined) {
        this._tileCache.delete(oldest);
      }
    }
    this._tileCache.set(key, mask);
    return mask;
  }

  augmentWaterMask(
    providerMask: Uint8Array | Uint8ClampedArray,
    rectangle: GeographicRectangle,
    expandedSize: number = DEFAULT_EXPANDED_SIZE,
  ): Uint8Array | undefined {
    if (!this.ready) {
      return undefined;
    }
    const midLon = (rectangle.west + rectangle.east) * 0.5;
    const midLat = (rectangle.south + rectangle.north) * 0.5;
    const { col, row } = this.lonLatToCellCoord(midLon, midLat);
    const cell = this._getOrDecodeCellSync(col, row);
    if (!cell) {
      return undefined;
    }
    if (
      this._frameBudgetEnabled &&
      this._frameTileCount >= this._maxTilesPerFrame
    ) {
      return undefined;
    }
    this._frameTileCount++;
    return cell.composite.augmentWaterMask(
      providerMask,
      rectangle,
      expandedSize,
    );
  }
}

export default CloudTiledWaterAndBathymetryProvider;
