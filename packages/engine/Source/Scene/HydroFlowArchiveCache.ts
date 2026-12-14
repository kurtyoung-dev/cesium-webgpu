/**
 * Async PMTiles v3 tile fetcher and bounded LRU cache for
 * {@link HydroFlowClipmap} (`FLOW_CURRENTS` and `TIDE_HARMONICS_TCG1` tiles),
 * plus harmonic constituent phasor memoization.
 *
 * @module Scene/HydroFlowArchiveCache
 */

import { defined, JulianDate } from "@cesium/core";
import HarmonicTideModel from "../Core/HarmonicTideModel.js";
import {
  decodeFlowCurrentsTile,
  decodeTideHarmonicsBundle,
  sampleFlowCurrentsTile,
  type FlowCurrentsTileData,
  type FlowSampleResult,
} from "../Core/HydroFlowTileCodec.js";
import { PMTilesTileType } from "../Core/PMTilesHydroCodec.js";
import TideConstituentGrid from "../Core/TideConstituentGrid.js";
import { clamp, HALF_PI, TWO_PI, wrapLonRad } from "./HydroFlowEvaluator.js";
import type { PMTilesHydroArchive } from "./PMTilesHydroArchive.js";

export interface DecodedTideTile {
  etaGrid: TideConstituentGrid | null;
  uGrid: TideConstituentGrid | null;
  vGrid: TideConstituentGrid | null;
  westRad: number;
  southRad: number;
  eastRad: number;
  northRad: number;
}

export interface CachedFlowTile {
  data: FlowCurrentsTileData;
  westRad: number;
  southRad: number;
  eastRad: number;
  northRad: number;
}

interface PhasorCacheEntry {
  dayNumber: number;
  secondsOfDay: number;
  constituents: object[];
  cosPhasors: Float64Array;
  sinPhasors: Float64Array;
  phasorResult: {
    valid: boolean;
    cosPhasors?: Float64Array;
    sinPhasors?: Float64Array;
    m2NodalFactor: number;
    meanSubLunarLongitude: number;
  };
}

interface TcgSampleShape {
  valid: boolean;
  coverage: number;
  heightM: number;
}

const scratchTcgSample: TcgSampleShape = {
  valid: false,
  coverage: 0.0,
  heightM: 0.0,
};

export class HydroFlowArchiveCache {
  private _flowArchive: PMTilesHydroArchive | null;
  private _tideArchive: PMTilesHydroArchive | null;
  private readonly _maxCachedTiles: number;
  private readonly _onDirty: () => void;
  private readonly _isDestroyed: () => boolean;

  private readonly _flowTileCache = new Map<string, CachedFlowTile | null>();
  private readonly _tideTileCache = new Map<string, DecodedTideTile | null>();
  private readonly _inflightFlowTiles = new Set<string>();
  private readonly _inflightTideTiles = new Set<string>();
  private readonly _phasorCache = new WeakMap<
    TideConstituentGrid,
    PhasorCacheEntry
  >();

  constructor(
    flowArchive: PMTilesHydroArchive | null,
    tideArchive: PMTilesHydroArchive | null,
    maxCachedTiles: number,
    onDirty: () => void,
    isDestroyed: () => boolean,
  ) {
    this._flowArchive = flowArchive;
    this._tideArchive = tideArchive;
    this._maxCachedTiles = maxCachedTiles;
    this._onDirty = onDirty;
    this._isDestroyed = isDestroyed;
  }

  get flowArchive(): PMTilesHydroArchive | null {
    return this._flowArchive;
  }

  set flowArchive(value: PMTilesHydroArchive | null) {
    if (value !== this._flowArchive) {
      this._flowArchive = value ?? null;
      this._flowTileCache.clear();
      this._inflightFlowTiles.clear();
      this._onDirty();
    }
  }

  get tideArchive(): PMTilesHydroArchive | null {
    return this._tideArchive;
  }

  set tideArchive(value: PMTilesHydroArchive | null) {
    if (value !== this._tideArchive) {
      this._tideArchive = value ?? null;
      this._tideTileCache.clear();
      this._inflightTideTiles.clear();
      this._onDirty();
    }
  }

  get hasFlowTiles(): boolean {
    return this._flowTileCache.size > 0;
  }

  get hasTideTiles(): boolean {
    return this._tideTileCache.size > 0;
  }

  clear(): void {
    this._flowTileCache.clear();
    this._tideTileCache.clear();
    this._inflightFlowTiles.clear();
    this._inflightTideTiles.clear();
    this._flowArchive = null;
    this._tideArchive = null;
  }

  private _ensureGridPhasors(
    grid: TideConstituentGrid,
    time: JulianDate,
  ): PhasorCacheEntry | null {
    const constituents = (grid as unknown as { _constituents?: object[] })
      ._constituents;
    if (!Array.isArray(constituents) || constituents.length === 0) {
      return null;
    }
    let entry = this._phasorCache.get(grid);
    if (!entry || entry.cosPhasors.length !== constituents.length) {
      entry = {
        dayNumber: NaN,
        secondsOfDay: NaN,
        constituents,
        cosPhasors: new Float64Array(constituents.length),
        sinPhasors: new Float64Array(constituents.length),
        phasorResult: {
          valid: false,
          m2NodalFactor: 1.0,
          meanSubLunarLongitude: 0.0,
        },
      };
      this._phasorCache.set(grid, entry);
    }
    if (
      entry.dayNumber !== time.dayNumber ||
      entry.secondsOfDay !== time.secondsOfDay ||
      entry.phasorResult.valid !== true
    ) {
      HarmonicTideModel.computePhasors(
        time,
        entry.constituents,
        entry.cosPhasors,
        entry.sinPhasors,
        0.0,
        entry.phasorResult,
      );
      entry.dayNumber = time.dayNumber;
      entry.secondsOfDay = time.secondsOfDay;
    }
    return entry.phasorResult.valid ? entry : null;
  }

  sampleHarmonicGrid(
    grid: TideConstituentGrid | null,
    lonDeg: number,
    latDeg: number,
    time: JulianDate | undefined,
  ): number {
    if (!grid || !defined(time)) {
      return NaN;
    }
    const phasors = this._ensureGridPhasors(grid, time);
    if (!phasors) {
      return NaN;
    }
    const sampled = grid.sampleHeightWithPhasors(
      lonDeg,
      latDeg,
      phasors.cosPhasors,
      phasors.sinPhasors,
      scratchTcgSample,
    ) as TcgSampleShape;
    return sampled.valid && Number.isFinite(sampled.heightM)
      ? sampled.heightM
      : NaN;
  }

  requestTilesForPoint(lonRad: number, latRad: number, zoom: number): void {
    const z = Math.max(0, Math.min(9, zoom | 0));
    const nx = 2 ** z;
    const ny = 2 ** z;
    const u = clamp((wrapLonRad(lonRad) + Math.PI) / TWO_PI, 0.0, 0.999999);
    const v = clamp(
      (HALF_PI - clamp(latRad, -HALF_PI, HALF_PI)) / Math.PI,
      0.0,
      0.999999,
    );
    const x = Math.floor(u * nx);
    const y = Math.floor(v * ny);
    const key = `${z}/${x}/${y}`;
    const westRad = -Math.PI + (x / nx) * TWO_PI;
    const eastRad = -Math.PI + ((x + 1) / nx) * TWO_PI;
    const northRad = HALF_PI - (y / ny) * Math.PI;
    const southRad = HALF_PI - ((y + 1) / ny) * Math.PI;

    if (
      this._flowArchive &&
      !this._flowArchive.unavailable &&
      !this._flowTileCache.has(key) &&
      !this._inflightFlowTiles.has(key)
    ) {
      this._inflightFlowTiles.add(key);
      void this._flowArchive.getHeader().then((hdr) => {
        if (!hdr || this._isDestroyed() || !this._flowArchive) {
          this._inflightFlowTiles.delete(key);
          return;
        }
        if (hdr.tileType !== PMTilesTileType.FLOW_CURRENTS) {
          this._inflightFlowTiles.delete(key);
          return;
        }
        const reqZ = clamp(z, hdr.minZoom, hdr.maxZoom);
        const rNx = 2 ** reqZ;
        const rNy = 2 ** reqZ;
        const rx = Math.floor(u * rNx);
        const ry = Math.floor(v * rNy);
        const rKey = `${reqZ}/${rx}/${ry}`;
        if (this._flowTileCache.has(rKey)) {
          this._inflightFlowTiles.delete(key);
          return;
        }
        return this._flowArchive
          .getTileZxy(reqZ, rx, ry)
          .then((raw: Uint8Array | null) => {
            this._inflightFlowTiles.delete(key);
            if (this._isDestroyed()) {
              return;
            }
            if (!raw) {
              this._setFlowCacheEntry(rKey, null);
              return;
            }
            try {
              const data = decodeFlowCurrentsTile(raw);
              this._setFlowCacheEntry(rKey, {
                data,
                westRad: -Math.PI + (rx / rNx) * TWO_PI,
                eastRad: -Math.PI + ((rx + 1) / rNx) * TWO_PI,
                northRad: HALF_PI - (ry / rNy) * Math.PI,
                southRad: HALF_PI - ((ry + 1) / rNy) * Math.PI,
              });
              this._onDirty();
            } catch {
              this._setFlowCacheEntry(rKey, null);
            }
          });
      });
    }

    if (
      this._tideArchive &&
      !this._tideArchive.unavailable &&
      !this._tideTileCache.has(key) &&
      !this._inflightTideTiles.has(key)
    ) {
      this._inflightTideTiles.add(key);
      void this._tideArchive.getHeader().then((hdr) => {
        if (!hdr || this._isDestroyed() || !this._tideArchive) {
          this._inflightTideTiles.delete(key);
          return;
        }
        if (hdr.tileType !== PMTilesTileType.TIDE_HARMONICS_TCG1) {
          this._inflightTideTiles.delete(key);
          return;
        }
        const reqZ = clamp(z, hdr.minZoom, hdr.maxZoom);
        const rNx = 2 ** reqZ;
        const rNy = 2 ** reqZ;
        const rx = Math.floor(u * rNx);
        const ry = Math.floor(v * rNy);
        const rKey = `${reqZ}/${rx}/${ry}`;
        if (this._tideTileCache.has(rKey)) {
          this._inflightTideTiles.delete(key);
          return;
        }
        return this._tideArchive
          .getTileZxy(reqZ, rx, ry)
          .then((raw: Uint8Array | null) => {
            this._inflightTideTiles.delete(key);
            if (this._isDestroyed()) {
              return;
            }
            if (!raw) {
              this._setTideCacheEntry(rKey, null);
              return;
            }
            try {
              const bundle = decodeTideHarmonicsBundle(raw);
              this._setTideCacheEntry(rKey, {
                etaGrid: bundle.elevationTcg1
                  ? new TideConstituentGrid(bundle.elevationTcg1)
                  : null,
                uGrid: bundle.currentUTcg1
                  ? new TideConstituentGrid(bundle.currentUTcg1)
                  : null,
                vGrid: bundle.currentVTcg1
                  ? new TideConstituentGrid(bundle.currentVTcg1)
                  : null,
                westRad,
                eastRad,
                northRad,
                southRad,
              });
              this._onDirty();
            } catch {
              this._setTideCacheEntry(rKey, null);
            }
          });
      });
    }
  }

  private _setFlowCacheEntry(key: string, entry: CachedFlowTile | null): void {
    if (this._flowTileCache.has(key)) {
      this._flowTileCache.delete(key);
    }
    this._flowTileCache.set(key, entry);
    while (this._flowTileCache.size > this._maxCachedTiles) {
      const oldest = this._flowTileCache.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this._flowTileCache.delete(oldest);
    }
  }

  private _setTideCacheEntry(key: string, entry: DecodedTideTile | null): void {
    if (this._tideTileCache.has(key)) {
      this._tideTileCache.delete(key);
    }
    this._tideTileCache.set(key, entry);
    while (this._tideTileCache.size > this._maxCachedTiles) {
      const oldest = this._tideTileCache.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this._tideTileCache.delete(oldest);
    }
  }

  lookupStreamedFlow(
    lonRad: number,
    latRad: number,
    seasonPhase01: number,
    out: FlowSampleResult,
  ): boolean {
    if (this._flowTileCache.size === 0) {
      return false;
    }
    let best: CachedFlowTile | null = null;
    let bestSpan = Infinity;
    for (const tile of this._flowTileCache.values()) {
      if (!tile) {
        continue;
      }
      if (
        lonRad >= tile.westRad &&
        lonRad <= tile.eastRad &&
        latRad >= tile.southRad &&
        latRad <= tile.northRad
      ) {
        const span = tile.eastRad - tile.westRad;
        if (span < bestSpan) {
          bestSpan = span;
          best = tile;
        }
      }
    }
    if (!best) {
      return false;
    }
    const uNorm =
      (lonRad - best.westRad) / Math.max(1.0e-12, best.eastRad - best.westRad);
    const vNorm =
      (best.northRad - latRad) /
      Math.max(1.0e-12, best.northRad - best.southRad);
    sampleFlowCurrentsTile(best.data, uNorm, vNorm, seasonPhase01, out);
    return out.valid;
  }

  lookupStreamedTideTile(
    lonRad: number,
    latRad: number,
  ): DecodedTideTile | null {
    if (this._tideTileCache.size === 0) {
      return null;
    }
    let best: DecodedTideTile | null = null;
    let bestSpan = Infinity;
    for (const tile of this._tideTileCache.values()) {
      if (!tile) {
        continue;
      }
      if (
        lonRad >= tile.westRad &&
        lonRad <= tile.eastRad &&
        latRad >= tile.southRad &&
        latRad <= tile.northRad
      ) {
        const span = tile.eastRad - tile.westRad;
        if (span < bestSpan) {
          bestSpan = span;
          best = tile;
        }
      }
    }
    return best;
  }
}

export default HydroFlowArchiveCache;
