/**
 * On-demand HTTP `Range:` PMTiles v3 hydrography archive reader with directory
 * LRU caching, coalesced byte-range requests, and fetch-gated runtime
 * {@link CreditDisplay} attribution.
 *
 * Credit attribution is emitted onto `frameState.creditDisplay` only after at
 * least one real header, directory, or tile byte has resolved (`bytesFetched > 0`),
 * preventing unconfigured or unreachable archives from displaying attribution
 * for data that was never fetched.
 *
 * @module Scene/PMTilesHydroArchive
 */

import Credit from "../Core/Credit.js";
import Resource from "../Core/Resource.js";
import {
  buildPMTilesArchive,
  decodePMTilesDirectory,
  decompressPMTilesBytes,
  DEFAULT_HYDRO_PMTILES_CREDIT_HTML,
  encodePMTilesDirectory,
  findPMTilesEntry,
  parsePMTilesHeader,
  PMTILES_HEADER_BYTES,
  PMTILES_MAGIC,
  PMTILES_VERSION,
  PMTilesCompression,
  PMTilesTileType,
  registerPMTilesZstdDecompressor,
  serializePMTilesHeader,
  tileIdToZxy,
  zxyToTileId,
  type BuildPMTilesArchiveOptions,
  type PMTilesCompressor,
  type PMTilesDecompressor,
  type PMTilesEntry,
  type PMTilesHeader,
  type PMTilesZxy,
  type PMTilesZstdDecompressorHook,
  type SyntheticPMTilesTileInput,
} from "../Core/PMTilesHydroCodec.js";
import { WasmZstdBridge, getSharedWasmZstdBridge } from "./WasmZstdBridge.js";

export {
  buildPMTilesArchive,
  decodePMTilesDirectory,
  decompressPMTilesBytes,
  DEFAULT_HYDRO_PMTILES_CREDIT_HTML,
  encodePMTilesDirectory,
  findPMTilesEntry,
  getSharedWasmZstdBridge,
  parsePMTilesHeader,
  PMTILES_HEADER_BYTES,
  PMTILES_MAGIC,
  PMTILES_VERSION,
  PMTilesCompression,
  PMTilesTileType,
  registerPMTilesZstdDecompressor,
  serializePMTilesHeader,
  tileIdToZxy,
  WasmZstdBridge,
  zxyToTileId,
};
export type {
  BuildPMTilesArchiveOptions,
  PMTilesCompressor,
  PMTilesDecompressor,
  PMTilesEntry,
  PMTilesHeader,
  PMTilesZxy,
  PMTilesZstdDecompressorHook,
  SyntheticPMTilesTileInput,
};

export interface PMTilesStreamStats {
  rangeRequestCount: number;
  coalescedRequestCount: number;
  headerBytes: number;
  rawDirectoryBytes: number;
  dirBytes: number;
  tileBytes: number;
  bytesStreamed: number;
  cachedLeafDirectories: number;
  leafCacheEvictions: number;
}

export type PMTilesRangeFetcher = (
  startByte: number,
  lengthBytes: number,
) => Promise<ArrayBuffer | Uint8Array | null | undefined>;

export interface PMTilesHydroArchiveOptions {
  url?: string | Resource;
  resource?: Resource;
  rangeFetcher?: PMTilesRangeFetcher;
  decompressor?: PMTilesDecompressor;
  directoryCacheLimit?: number;
  creditHtml?: string;
  showCreditOnScreen?: boolean;
  maxLeafDepth?: number;
}

export interface CreditDisplayFrameStateLike {
  creditDisplay?: {
    addCreditToNextFrame?: (credit: Credit) => void;
    addCredit?: (credit: Credit) => void;
  } | null;
}

export class PMTilesHydroArchive {
  private readonly _resource: Resource | null;
  private readonly _rangeFetcher: PMTilesRangeFetcher;
  private readonly _decompressor: PMTilesDecompressor;
  private readonly _directoryCacheLimit: number;
  private readonly _maxLeafDepth: number;
  private readonly _creditHtml: string;
  private readonly _showCreditOnScreen: boolean;
  private _credit: Credit | null = null;

  private _headerPromise: Promise<PMTilesHeader | null> | null = null;
  private _rootDirPromise: Promise<PMTilesEntry[] | null> | null = null;
  private readonly _leafDirCache = new Map<string, PMTilesEntry[]>();
  private readonly _inflightRanges = new Map<
    string,
    Promise<Uint8Array | null>
  >();

  private _rangeRequestCount = 0;
  private _coalescedRequestCount = 0;
  private _headerBytes = 0;
  private _rawDirectoryBytes = 0;
  private _tileBytes = 0;
  private _leafCacheEvictions = 0;
  private _unavailable = false;
  private _isDestroyed = false;

  constructor(options: PMTilesHydroArchiveOptions = {}) {
    if (options.resource instanceof Resource) {
      this._resource = options.resource;
    } else if (options.url instanceof Resource) {
      this._resource = options.url;
    } else if (typeof options.url === "string" && options.url.length > 0) {
      this._resource = new Resource({ url: options.url });
    } else {
      this._resource = null;
    }

    this._directoryCacheLimit = Math.max(
      1,
      Math.trunc(options.directoryCacheLimit ?? 64),
    );
    this._maxLeafDepth = Math.max(1, Math.trunc(options.maxLeafDepth ?? 4));
    this._creditHtml = options.creditHtml ?? DEFAULT_HYDRO_PMTILES_CREDIT_HTML;
    this._showCreditOnScreen = options.showCreditOnScreen === true;
    this._decompressor = options.decompressor ?? decompressPMTilesBytes;

    if (options.rangeFetcher) {
      this._rangeFetcher = options.rangeFetcher;
    } else {
      this._rangeFetcher = (startByte: number, lengthBytes: number) => {
        if (!this._resource || lengthBytes <= 0) {
          return Promise.resolve(null);
        }
        const endByte = startByte + lengthBytes - 1;
        const derived = this._resource.getDerivedResource({
          url: this._resource.getUrlComponent(false, false),
          preserveQueryParameters: true,
          headers: {
            Range: `bytes=${startByte}-${endByte}`,
          },
        });
        return Promise.resolve(derived.fetchArrayBuffer()).then(
          (buf): ArrayBuffer | null => buf ?? null,
          (): ArrayBuffer | null => null,
        );
      };
    }
  }

  get creditHtml(): string {
    return this._creditHtml;
  }

  get unavailable(): boolean {
    return this._unavailable;
  }

  get bytesFetched(): number {
    return this._headerBytes + this._rawDirectoryBytes + this._tileBytes;
  }

  getCredit(): Credit {
    if (!this._credit) {
      this._credit = new Credit(this._creditHtml, this._showCreditOnScreen);
    }
    return this._credit;
  }

  /**
   * Emit runtime CC-BY 4.0 / CC0 hydrography attribution onto `frameState.creditDisplay`
   * strictly after at least one archive byte has been fetched and resolved.
   */
  addCreditsToFrame(
    frameState: CreditDisplayFrameStateLike | null | undefined,
  ): boolean {
    if (this._isDestroyed || this._unavailable || this.bytesFetched <= 0) {
      return false;
    }
    const cd = frameState?.creditDisplay;
    const addCredit = cd?.addCreditToNextFrame ?? cd?.addCredit;
    if (typeof addCredit === "function") {
      addCredit.call(cd, this.getCredit());
      return true;
    }
    return false;
  }

  getStats(): PMTilesStreamStats {
    const dirBytes = this._rawDirectoryBytes;
    const tileBytes = this._tileBytes;
    return {
      rangeRequestCount: this._rangeRequestCount,
      coalescedRequestCount: this._coalescedRequestCount,
      headerBytes: this._headerBytes,
      rawDirectoryBytes: this._rawDirectoryBytes,
      dirBytes,
      tileBytes,
      bytesStreamed: this.bytesFetched,
      cachedLeafDirectories: this._leafDirCache.size,
      leafCacheEvictions: this._leafCacheEvictions,
    };
  }

  private _fetchRange(
    startByte: number,
    lengthBytes: number,
    category: "header" | "dir" | "tile",
  ): Promise<Uint8Array | null> {
    if (this._isDestroyed || lengthBytes <= 0) {
      return Promise.resolve(null);
    }
    const key = `${startByte}:${lengthBytes}`;
    const existing = this._inflightRanges.get(key);
    if (existing) {
      this._coalescedRequestCount++;
      return existing;
    }

    this._rangeRequestCount++;
    const promise = Promise.resolve()
      .then(() => this._rangeFetcher(startByte, lengthBytes))
      .then((raw): Uint8Array | null => {
        if (!raw || this._isDestroyed) {
          return null;
        }
        const view =
          raw instanceof Uint8Array
            ? raw.byteLength === lengthBytes
              ? raw
              : raw.subarray(0, Math.min(raw.byteLength, lengthBytes))
            : new Uint8Array(raw, 0, Math.min(raw.byteLength, lengthBytes));
        if (view.byteLength === 0) {
          return null;
        }
        if (category === "header") {
          this._headerBytes += view.byteLength;
        } else if (category === "dir") {
          this._rawDirectoryBytes += view.byteLength;
        } else {
          this._tileBytes += view.byteLength;
        }
        return view;
      })
      .catch((): Uint8Array | null => null)
      .then((result) => {
        this._inflightRanges.delete(key);
        return result;
      });

    this._inflightRanges.set(key, promise);
    return promise;
  }

  getHeader(): Promise<PMTilesHeader | null> {
    if (this._isDestroyed || this._unavailable) {
      return Promise.resolve(null);
    }
    if (!this._headerPromise) {
      this._headerPromise = this._fetchRange(
        0,
        PMTILES_HEADER_BYTES,
        "header",
      ).then((bytes) => {
        if (!bytes || bytes.byteLength < PMTILES_HEADER_BYTES) {
          this._unavailable = true;
          return null;
        }
        try {
          const parsed = parsePMTilesHeader(bytes);
          if (
            parsed.internalCompression === PMTilesCompression.ZSTD ||
            parsed.tileCompression === PMTilesCompression.ZSTD
          ) {
            void getSharedWasmZstdBridge().loadWasm();
          }
          return parsed;
        } catch {
          this._unavailable = true;
          return null;
        }
      });
    }
    return this._headerPromise;
  }

  private _getRootDirectory(
    header: PMTilesHeader,
  ): Promise<PMTilesEntry[] | null> {
    if (!this._rootDirPromise) {
      this._rootDirPromise = this._fetchRange(
        header.rootDirOffset,
        header.rootDirBytes,
        "dir",
      ).then((compressed) => {
        if (!compressed) {
          return null;
        }
        return this._decompressor(compressed, header.internalCompression).then(
          (raw): PMTilesEntry[] => decodePMTilesDirectory(raw),
          (): PMTilesEntry[] | null => null,
        );
      });
    }
    return this._rootDirPromise;
  }

  private _getLeafDirectory(
    header: PMTilesHeader,
    offset: number,
    length: number,
  ): Promise<PMTilesEntry[] | null> {
    const cacheKey = `${offset}:${length}`;
    const hit = this._leafDirCache.get(cacheKey);
    if (hit) {
      this._leafDirCache.delete(cacheKey);
      this._leafDirCache.set(cacheKey, hit);
      return Promise.resolve(hit);
    }

    return this._fetchRange(header.leafDirsOffset + offset, length, "dir").then(
      (compressed): Promise<PMTilesEntry[] | null> | null => {
        if (!compressed) {
          return null;
        }
        return this._decompressor(compressed, header.internalCompression).then(
          (raw): PMTilesEntry[] => {
            const entries = decodePMTilesDirectory(raw);
            if (this._leafDirCache.size >= this._directoryCacheLimit) {
              const oldestKey = this._leafDirCache.keys().next().value;
              if (oldestKey !== undefined) {
                this._leafDirCache.delete(oldestKey);
                this._leafCacheEvictions++;
              }
            }
            this._leafDirCache.set(cacheKey, entries);
            return entries;
          },
          (): PMTilesEntry[] | null => null,
        );
      },
    );
  }

  private _walkDirectory(
    header: PMTilesHeader,
    directory: PMTilesEntry[],
    tileId: number,
    depth: number,
  ): Promise<Uint8Array | null> {
    if (this._isDestroyed || depth > this._maxLeafDepth) {
      return Promise.resolve(null);
    }
    const entry = findPMTilesEntry(directory, tileId);
    if (!entry) {
      return Promise.resolve(null);
    }
    if (entry.runLength > 0) {
      return this._fetchRange(
        header.tileDataOffset + entry.offset,
        entry.length,
        "tile",
      ).then((payload): Promise<Uint8Array | null> | null => {
        if (!payload) {
          return null;
        }
        return this._decompressor(payload, header.tileCompression).then(
          (decoded): Uint8Array => decoded,
          (): Uint8Array | null => null,
        );
      });
    }
    return this._getLeafDirectory(header, entry.offset, entry.length).then(
      (leafDir) => {
        if (!leafDir) {
          return null;
        }
        return this._walkDirectory(header, leafDir, tileId, depth + 1);
      },
    );
  }

  getTileById(tileId: number): Promise<Uint8Array | null> {
    return this.getHeader().then((header) => {
      if (!header || this._isDestroyed) {
        return null;
      }
      return this._getRootDirectory(header).then((directory) => {
        if (!directory) {
          return null;
        }
        return this._walkDirectory(header, directory, tileId, 0);
      });
    });
  }

  getTileZxy(z: number, x: number, y: number): Promise<Uint8Array | null> {
    return this.getHeader().then((header) => {
      if (!header || z < header.minZoom || z > header.maxZoom) {
        return null;
      }
      let tileId: number;
      try {
        tileId = zxyToTileId(z, x, y);
      } catch {
        return null;
      }
      return this.getTileById(tileId);
    });
  }

  isDestroyed(): boolean {
    return this._isDestroyed;
  }

  destroy(): void {
    this._isDestroyed = true;
    this._leafDirCache.clear();
    this._inflightRanges.clear();
    this._headerPromise = null;
    this._rootDirPromise = null;
    this._credit = null;
  }
}

export default PMTilesHydroArchive;
