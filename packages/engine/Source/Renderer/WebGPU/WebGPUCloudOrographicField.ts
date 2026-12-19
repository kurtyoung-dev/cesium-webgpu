/// <reference types="@webgpu/types" />
/**
 * Wave D1: Amortized Global Terrain Orographic Lifting Field.
 *
 * Maintains a 128x128 toroidal height buffer (`64 KB` `array<f32>` storage
 * buffer, COMPUTE STAGE ONLY — 0 fragment bindings added!) synchronized with
 * Ring 0 of {@link WebGPUCloudToroidalClipmap}.
 *
 * Fast-exits with 0 CPU work on flat `EllipsoidTerrainProvider` globes, ignores
 * negative coarse-tile chord sag (`h <= 0`), and uses a coarse-to-fine 4x4 block
 * fill (completing a smooth full 128x128 elevation field in just 16 frames at
 * `<= 64` `globe.getHeight()` queries/frame) before refining to full cell
 * resolution — eliminating any sampled-vs-unsampled synthetic gradient cliffs.
 *
 * @module WebGPUCloudOrographicField
 * @private
 */
import { Cartesian3, Cartographic, Ellipsoid } from "@cesium/core";

export const CLOUD_OROGRAPHIC_XY = 128;
export const CLOUD_OROGRAPHIC_CELLS = CLOUD_OROGRAPHIC_XY * CLOUD_OROGRAPHIC_XY; // 16,384
export const CLOUD_OROGRAPHIC_BYTES = CLOUD_OROGRAPHIC_CELLS * 4; // 65,536 bytes (64 KB)
const MAX_SAMPLES_PER_FRAME = 64;
const COARSE_BLOCK = 4;
const COARSE_XY = CLOUD_OROGRAPHIC_XY / COARSE_BLOCK; // 32
const COARSE_CELLS = COARSE_XY * COARSE_XY; // 1,024 (16 frames @ 64/frame)
const MOUNTAIN_THRESHOLD_M = 120.0;

export interface GlobeHeightSource {
  getHeight?: (cartographic: Cartographic) => number | undefined;
}

export interface OrographicUpdateResult {
  readonly hasTerrain: boolean;
  readonly minGx: number;
  readonly minGy: number;
  readonly version: number;
  readonly terrainChanged: boolean;
  readonly coarseCompleted: boolean;
  readonly hasDirtyRect: boolean;
  readonly dirtyMinGx: number;
  readonly dirtyMinGy: number;
  readonly dirtyMaxGx: number;
  readonly dirtyMaxGy: number;
}

const scratchPos = new Cartesian3();
const scratchCarto = new Cartographic();

function isFlatEllipsoidProvider(provider: unknown): boolean {
  if (!provider || typeof provider !== "object") {
    return true;
  }
  const ctorName = (provider as { constructor?: { name?: string } }).constructor
    ?.name;
  return ctorName === "EllipsoidTerrainProvider";
}

export class WebGPUCloudOrographicField {
  readonly device: GPUDevice;
  readonly heightBuffer: GPUBuffer;

  private readonly _heights = new Float32Array(CLOUD_OROGRAPHIC_CELLS);
  private _coarseCursor = 0;
  private _coarseDone = false;
  private _fineCursor = 0;
  private _maxObservedM = 0;
  private _version = 0;
  private _lastAnchorX = NaN;
  private _lastAnchorY = NaN;
  private _lastAnchorZ = NaN;
  private _lastCenterGx = 0;
  private _lastCenterGy = 0;
  private _lastGlobeRef: GlobeHeightSource | undefined;
  private _lastProviderRef: unknown;
  private _destroyed = false;

  constructor(device: GPUDevice) {
    this.device = device;
    this.heightBuffer = device.createBuffer({
      label: "CloudOrographicTerrainHeights (128x128 f32, 64 KB compute-only)",
      size: CLOUD_OROGRAPHIC_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(this.heightBuffer, 0, this._heights);
  }

  get hasTerrain(): boolean {
    return (
      !this._destroyed &&
      this._coarseDone &&
      this._maxObservedM >= MOUNTAIN_THRESHOLD_M
    );
  }

  get version(): number {
    return this._version;
  }

  private _invalidateAll(): void {
    this._coarseCursor = 0;
    this._coarseDone = false;
    this._fineCursor = 0;
    this._maxObservedM = 0;
    this._heights.fill(0.0);
    if (!this._destroyed) {
      this.device.queue.writeBuffer(this.heightBuffer, 0, this._heights);
    }
  }

  private _sampleHeightAt(
    globe: GlobeHeightSource,
    anchorX: number,
    anchorY: number,
    anchorZ: number,
    eastX: number,
    eastY: number,
    eastZ: number,
    northX: number,
    northY: number,
    northZ: number,
    gx: number,
    gy: number,
    cellSizeM: number,
  ): number {
    const eastM = (gx + 0.5) * cellSizeM;
    const northM = (gy + 0.5) * cellSizeM;
    scratchPos.x = anchorX + eastX * eastM + northX * northM;
    scratchPos.y = anchorY + eastY * eastM + northY * northM;
    scratchPos.z = anchorZ + eastZ * eastM + northZ * northM;
    const carto = Ellipsoid.WGS84.cartesianToCartographic(
      scratchPos,
      scratchCarto,
    );
    if (carto === undefined) {
      return 0.0;
    }
    const sampled = globe.getHeight!(carto);
    if (
      typeof sampled !== "number" ||
      !Number.isFinite(sampled) ||
      sampled <= 0.0
    ) {
      return 0.0;
    }
    return Math.min(9500.0, sampled);
  }

  /**
   * Amortized per-frame update (`<= 64` `globe.getHeight` queries per frame).
   * Skips flat `EllipsoidTerrainProvider` completely (0 CPU cost) and runs a
   * smooth 16-frame 4x4 coarse pass before activating terrain gradients.
   */
  update(
    globe: GlobeHeightSource | undefined,
    anchorX: number,
    anchorY: number,
    anchorZ: number,
    eastX: number,
    eastY: number,
    eastZ: number,
    northX: number,
    northY: number,
    northZ: number,
    centerGx: number,
    centerGy: number,
    cellSizeM: number,
  ): OrographicUpdateResult {
    const halfXY = CLOUD_OROGRAPHIC_XY >> 1;
    const minGx = centerGx - halfXY;
    const minGy = centerGy - halfXY;

    const providerRef = (globe as unknown as { terrainProvider?: unknown })
      ?.terrainProvider;
    if (
      this._destroyed ||
      typeof globe?.getHeight !== "function" ||
      isFlatEllipsoidProvider(providerRef)
    ) {
      if (this._maxObservedM > 0 || this._lastProviderRef !== providerRef) {
        this._lastProviderRef = providerRef;
        this._invalidateAll();
        this._version++;
      }
      return {
        hasTerrain: false,
        minGx,
        minGy,
        version: this._version,
        terrainChanged: false,
        coarseCompleted: false,
        hasDirtyRect: false,
        dirtyMinGx: 0,
        dirtyMinGy: 0,
        dirtyMaxGx: -1,
        dirtyMaxGy: -1,
      };
    }

    const anchorMoved =
      anchorX !== this._lastAnchorX ||
      anchorY !== this._lastAnchorY ||
      anchorZ !== this._lastAnchorZ;
    const sourceChanged =
      globe !== this._lastGlobeRef || providerRef !== this._lastProviderRef;

    if (anchorMoved || sourceChanged) {
      this._lastAnchorX = anchorX;
      this._lastAnchorY = anchorY;
      this._lastAnchorZ = anchorZ;
      this._lastGlobeRef = globe;
      this._lastProviderRef = providerRef;
      this._lastCenterGx = centerGx;
      this._lastCenterGy = centerGy;
      this._invalidateAll();
    } else if (
      centerGx !== this._lastCenterGx ||
      centerGy !== this._lastCenterGy
    ) {
      const dx = Math.abs(centerGx - this._lastCenterGx);
      const dy = Math.abs(centerGy - this._lastCenterGy);
      this._lastCenterGx = centerGx;
      this._lastCenterGy = centerGy;
      if (dx >= 16 || dy >= 16) {
        this._invalidateAll();
      }
    }

    let significantChange = false;
    let coarseCompleted = false;
    let hasDirtyRect = false;
    let dirtyMinGx = Infinity;
    let dirtyMinGy = Infinity;
    let dirtyMaxGx = -Infinity;
    let dirtyMaxGy = -Infinity;
    if (!this._coarseDone) {
      for (
        let i = 0;
        i < MAX_SAMPLES_PER_FRAME && this._coarseCursor < COARSE_CELLS;
        i++
      ) {
        const ci = this._coarseCursor++;
        const bx = ci & (COARSE_XY - 1);
        const by = ci >> 5;
        const baseGx = minGx + bx * COARSE_BLOCK;
        const baseGy = minGy + by * COARSE_BLOCK;
        const h = this._sampleHeightAt(
          globe,
          anchorX,
          anchorY,
          anchorZ,
          eastX,
          eastY,
          eastZ,
          northX,
          northY,
          northZ,
          baseGx + 1.5,
          baseGy + 1.5,
          cellSizeM,
        );
        if (h > this._maxObservedM) {
          this._maxObservedM = h;
        }
        for (let oy = 0; oy < COARSE_BLOCK; oy++) {
          const ty =
            (((baseGy + oy) % CLOUD_OROGRAPHIC_XY) + CLOUD_OROGRAPHIC_XY) %
            CLOUD_OROGRAPHIC_XY;
          const rowOff = ty * CLOUD_OROGRAPHIC_XY;
          for (let ox = 0; ox < COARSE_BLOCK; ox++) {
            const tx =
              (((baseGx + ox) % CLOUD_OROGRAPHIC_XY) + CLOUD_OROGRAPHIC_XY) %
              CLOUD_OROGRAPHIC_XY;
            this._heights[rowOff + tx] = h;
          }
        }
      }
      if (this._coarseCursor >= COARSE_CELLS) {
        this._coarseDone = true;
        if (this._maxObservedM >= MOUNTAIN_THRESHOLD_M) {
          this.device.queue.writeBuffer(this.heightBuffer, 0, this._heights);
          this._version++;
          significantChange = true;
          coarseCompleted = true;
        }
      }
    } else {
      const wasActive = this.hasTerrain;
      let dirtyMin = CLOUD_OROGRAPHIC_CELLS;
      let dirtyMax = -1;
      for (let i = 0; i < MAX_SAMPLES_PER_FRAME; i++) {
        const linear = this._fineCursor;
        this._fineCursor =
          (this._fineCursor + 1) & (CLOUD_OROGRAPHIC_CELLS - 1);
        const lx = linear & (CLOUD_OROGRAPHIC_XY - 1);
        const ly = linear >> 7;
        const gx = minGx + lx;
        const gy = minGy + ly;
        const tx =
          ((gx % CLOUD_OROGRAPHIC_XY) + CLOUD_OROGRAPHIC_XY) %
          CLOUD_OROGRAPHIC_XY;
        const ty =
          ((gy % CLOUD_OROGRAPHIC_XY) + CLOUD_OROGRAPHIC_XY) %
          CLOUD_OROGRAPHIC_XY;
        const idx = ty * CLOUD_OROGRAPHIC_XY + tx;
        // Use the same unrounded activation threshold as the coarse scan.
        const sampledHeight = this._sampleHeightAt(
          globe,
          anchorX,
          anchorY,
          anchorZ,
          eastX,
          eastY,
          eastZ,
          northX,
          northY,
          northZ,
          gx,
          gy,
          cellSizeM,
        );
        const h = Math.fround(sampledHeight);
        if (sampledHeight > this._maxObservedM) {
          this._maxObservedM = sampledHeight;
        }
        const prev = this._heights[idx];
        const delta = Math.abs(h - prev);
        if (h !== prev) {
          this._heights[idx] = h;
          if (idx < dirtyMin) {
            dirtyMin = idx;
          }
          if (idx > dirtyMax) {
            dirtyMax = idx;
          }
          if (gx < dirtyMinGx) {
            dirtyMinGx = gx;
          }
          if (gy < dirtyMinGy) {
            dirtyMinGy = gy;
          }
          if (gx > dirtyMaxGx) {
            dirtyMaxGx = gx;
          }
          if (gy > dirtyMaxGy) {
            dirtyMaxGy = gy;
          }
          if (delta > 45.0) {
            significantChange = true;
          }
        }
      }
      if (this.hasTerrain && (!wasActive || dirtyMax >= dirtyMin)) {
        // The coarse pass skips its upload on low ground. If the first ridge
        // appears during refinement, publish its surroundings before sampling
        // gradients and refresh the entire inner ring.
        if (!wasActive) {
          dirtyMin = 0;
          dirtyMax = CLOUD_OROGRAPHIC_CELLS - 1;
          coarseCompleted = true;
          significantChange = true;
        }
        this.device.queue.writeBuffer(
          this.heightBuffer,
          dirtyMin * 4,
          this._heights,
          dirtyMin,
          dirtyMax - dirtyMin + 1,
        );
        hasDirtyRect = dirtyMaxGx >= dirtyMinGx && dirtyMaxGy >= dirtyMinGy;
        // Refresh clipmap cleanly once per full fine sweep (not every frame!).
        if (this._fineCursor === 0 || significantChange) {
          this._version++;
        }
      }
    }

    return {
      hasTerrain: this.hasTerrain,
      minGx,
      minGy,
      version: this._version,
      terrainChanged: significantChange,
      coarseCompleted,
      hasDirtyRect,
      dirtyMinGx: hasDirtyRect ? dirtyMinGx : 0,
      dirtyMinGy: hasDirtyRect ? dirtyMinGy : 0,
      dirtyMaxGx: hasDirtyRect ? dirtyMaxGx : -1,
      dirtyMaxGy: hasDirtyRect ? dirtyMaxGy : -1,
    };
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this.heightBuffer.destroy();
  }
}
