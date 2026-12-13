/**
 * RTE-safe batch Oriented Bounding Box (OBB) frustum culling + screen-space
 * error (SSE) evaluator for 3D Tilesets, backed by `obb_frustum_sse_cull_batch`
 * in WASM arena slot 15 (`WasmArenaSlot.TILESET_OBB_CULL`) with a bit-aligned
 * pure-JS f64-subtracted RTE parity fallback when WASM is unavailable.
 *
 * @module WasmTilesetObbCuller
 */

import {
  CullingVolume,
  defined,
  OrthographicFrustum,
  OrthographicOffCenterFrustum,
} from "@cesium/core";
import WasmArenaSlot from "./WasmArenaSlots.js";
import {
  getCesiumWasm,
  getCesiumWasmMemory,
  isCesiumWasmReady,
  loadCesiumWasm,
} from "./WasmLoader.js";

export interface TilesetObbCullInput {
  camX: number;
  camY: number;
  camZ: number;
  sseDenominator: number;
  planesRte: Float32Array;
  centersXyzF64: Float64Array;
  halfAxesF32: Float32Array;
  radiiGeoErrF32: Float32Array;
  count: number;
  visibilityOut: Uint8Array;
  sseOut: Float32Array;
}

export interface WasmTilesetObbBindings {
  alloc_buffer_slot?: (slot: number, bytes: number) => number;
  free_buffer_slot?: (slot: number) => void;
  obb_frustum_sse_cull_batch?: (
    camX: number,
    camY: number,
    camZ: number,
    sseDenominator: number,
    planesPtr: number,
    centersPtr: number,
    halfAxesPtr: number,
    radiiGeoErrPtr: number,
    visOutPtr: number,
    sseOutPtr: number,
    count: number,
  ) => number;
  memory?: WebAssembly.Memory;
}

/**
 * Pure-JS f64-camera-subtracted RTE OBB frustum + SSE fallback matching the
 * Rust kernel (`packages/wasm/src/frustum_cull.rs::obb_frustum_sse_cull_batch`).
 */
export function cullTilesetObbBatchJs(input: TilesetObbCullInput): number {
  const n = input.count | 0;
  if (n <= 0) {
    return 0;
  }
  const {
    camX,
    camY,
    camZ,
    sseDenominator,
    planesRte,
    centersXyzF64,
    halfAxesF32,
    radiiGeoErrF32,
    visibilityOut,
    sseOut,
  } = input;

  let visibleCount = 0;
  for (let i = 0; i < n; i++) {
    const c3 = i * 3;
    const rx = Math.fround(centersXyzF64[c3] - camX);
    const ry = Math.fround(centersXyzF64[c3 + 1] - camY);
    const rz = Math.fround(centersXyzF64[c3 + 2] - camZ);

    const a9 = i * 9;
    const ax0 = halfAxesF32[a9];
    const ay0 = halfAxesF32[a9 + 1];
    const az0 = halfAxesF32[a9 + 2];
    const ax1 = halfAxesF32[a9 + 3];
    const ay1 = halfAxesF32[a9 + 4];
    const az1 = halfAxesF32[a9 + 5];
    const ax2 = halfAxesF32[a9 + 6];
    const ay2 = halfAxesF32[a9 + 7];
    const az2 = halfAxesF32[a9 + 8];

    let visible = true;
    for (let p = 0; p < 6; p++) {
      const po = p * 4;
      const nx = planesRte[po];
      const ny = planesRte[po + 1];
      const nz = planesRte[po + 2];
      const d = planesRte[po + 3];
      const dist = nx * rx + ny * ry + nz * rz + d;
      const projR =
        Math.abs(nx * ax0 + ny * ay0 + nz * az0) +
        Math.abs(nx * ax1 + ny * ay1 + nz * az1) +
        Math.abs(nx * ax2 + ny * ay2 + nz * az2);
      if (dist < -projR) {
        visible = false;
        break;
      }
    }

    if (visible) {
      visibilityOut[i] = 1;
      visibleCount++;
      const r2 = i * 2;
      const radius = Math.max(0.0, radiiGeoErrF32[r2]);
      const geoErr = Math.max(0.0, radiiGeoErrF32[r2 + 1]);
      const centerDist = Math.hypot(rx, ry, rz);
      const effDist = Math.max(1.0e-3, centerDist - radius);
      sseOut[i] = (geoErr * sseDenominator) / effDist;
    } else {
      visibilityOut[i] = 0;
      sseOut[i] = 0.0;
    }
  }
  return visibleCount;
}

/**
 * Evaluates a batch of OBBs in WASM arena slot 15 when loaded, falling back to
 * `cullTilesetObbBatchJs` seamlessly when WASM is absent.
 */
export class WasmTilesetObbCuller {
  readonly _arenaSlot = WasmArenaSlot.TILESET_OBB_CULL;
  private readonly _wasm: WasmTilesetObbBindings | null;

  constructor(wasmModule: WasmTilesetObbBindings | null = null) {
    this._wasm = wasmModule;
  }

  get isWasmReady(): boolean {
    const w = this._wasm;
    return Boolean(
      w &&
      typeof w.alloc_buffer_slot === "function" &&
      typeof w.obb_frustum_sse_cull_batch === "function" &&
      w.memory,
    );
  }

  cullBatch(input: TilesetObbCullInput): {
    visibleCount: number;
    backend: "wasm" | "js";
  } {
    const n = input.count | 0;
    if (n <= 0) {
      return { visibleCount: 0, backend: this.isWasmReady ? "wasm" : "js" };
    }
    const w = this._wasm;
    if (
      !this.isWasmReady ||
      !w?.alloc_buffer_slot ||
      !w.obb_frustum_sse_cull_batch ||
      !w.memory
    ) {
      return { visibleCount: cullTilesetObbBatchJs(input), backend: "js" };
    }

    const planesBytes = 24 * 4;
    const centersBytes = n * 3 * 8;
    const axesBytes = n * 9 * 4;
    const rgeBytes = n * 2 * 4;
    const visBytes = n;
    const sseBytes = n * 4;
    // Pad centers to 8-byte alignment after 96B planes (96 % 8 === 0)
    const totalBytes =
      planesBytes +
      centersBytes +
      axesBytes +
      rgeBytes +
      visBytes +
      sseBytes +
      16;
    const basePtr = w.alloc_buffer_slot(this._arenaSlot, totalBytes);
    const mem = w.memory.buffer;
    if (
      !basePtr ||
      !Number.isFinite(basePtr) ||
      basePtr + totalBytes > mem.byteLength
    ) {
      return { visibleCount: cullTilesetObbBatchJs(input), backend: "js" };
    }

    const planesPtr = basePtr;
    const centersPtr = (planesPtr + planesBytes + 7) & ~7;
    const axesPtr = centersPtr + centersBytes;
    const rgePtr = axesPtr + axesBytes;
    const ssePtr = rgePtr + rgeBytes;
    const visPtr = ssePtr + sseBytes;

    try {
      new Float32Array(mem, planesPtr, 24).set(input.planesRte.subarray(0, 24));
      new Float64Array(mem, centersPtr, n * 3).set(
        input.centersXyzF64.subarray(0, n * 3),
      );
      new Float32Array(mem, axesPtr, n * 9).set(
        input.halfAxesF32.subarray(0, n * 9),
      );
      new Float32Array(mem, rgePtr, n * 2).set(
        input.radiiGeoErrF32.subarray(0, n * 2),
      );

      const visibleCount = w.obb_frustum_sse_cull_batch(
        input.camX,
        input.camY,
        input.camZ,
        input.sseDenominator,
        planesPtr,
        centersPtr,
        axesPtr,
        rgePtr,
        visPtr,
        ssePtr,
        n,
      );

      input.visibilityOut.set(new Uint8Array(w.memory.buffer, visPtr, n));
      input.sseOut.set(new Float32Array(w.memory.buffer, ssePtr, n));
      return { visibleCount, backend: "wasm" };
    } catch {
      return { visibleCount: cullTilesetObbBatchJs(input), backend: "js" };
    }
  }

  destroy(): void {
    this._wasm?.free_buffer_slot?.(this._arenaSlot);
  }
}

let _sharedObbCuller: WasmTilesetObbCuller | undefined;
let _sharedObbCullerWasmRef: unknown;
let _wasmLoadKicked = false;
const _obbPlanesRte = new Float32Array(24);
let _obbCapacity = 0;
let _obbCentersF64 = new Float64Array(0);
let _obbHalfAxesF32 = new Float32Array(0);
let _obbRadiiGeoErrF32 = new Float32Array(0);
let _obbVisOut = new Uint8Array(0);
let _obbSseOut = new Float32Array(0);
let _obbChildIndices = new Int32Array(0);

const HALF_AXES_F32_MARGIN = 1.0 + 1.0e-5;

function getSharedObbCuller(): WasmTilesetObbCuller {
  const wasm = isCesiumWasmReady() ? getCesiumWasm() : null;
  if (!_sharedObbCuller || _sharedObbCullerWasmRef !== wasm) {
    _sharedObbCullerWasmRef = wasm;
    const bindings: WasmTilesetObbBindings | null = wasm
      ? {
          alloc_buffer_slot: wasm.alloc_buffer_slot,
          free_buffer_slot: wasm.free_buffer_slot,
          obb_frustum_sse_cull_batch: wasm.obb_frustum_sse_cull_batch,
          memory: getCesiumWasmMemory(),
        }
      : null;
    _sharedObbCuller = new WasmTilesetObbCuller(bindings);
  }
  return _sharedObbCuller;
}

function ensureObbScratchCapacity(count: number): void {
  if (_obbCapacity >= count) {
    return;
  }
  _obbCapacity = count;
  _obbCentersF64 = new Float64Array(count * 3);
  _obbHalfAxesF32 = new Float32Array(count * 9);
  _obbRadiiGeoErrF32 = new Float32Array(count * 2);
  _obbVisOut = new Uint8Array(count);
  _obbSseOut = new Float32Array(count);
  _obbChildIndices = new Int32Array(count);
}

/**
 * Conservatively pre-culls 3D Tileset children strictly outside the frustum.
 * Never consumes WASM SSE output and skips orthographic frustums / MASK_INSIDE
 * parents / viewerRequestVolume children.
 *
 * @private
 */
const _CullingVolumeStatics = CullingVolume as unknown as {
  MASK_INSIDE: number;
  MASK_OUTSIDE: number;
};

export function preCullTilesetChildrenObb(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  tile: any,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  children: any[],
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  frameState: any,
): void {
  if (tile._visibilityPlaneMask === _CullingVolumeStatics.MASK_INSIDE) {
    return;
  }
  const frustum = frameState.camera?.frustum;
  if (
    !defined(frustum) ||
    frustum instanceof OrthographicFrustum ||
    frustum instanceof OrthographicOffCenterFrustum
  ) {
    return;
  }

  if (!_wasmLoadKicked && !isCesiumWasmReady()) {
    _wasmLoadKicked = true;
    void loadCesiumWasm("tileset-obb-cull").catch(() => {});
  }

  const { tileset } = tile;
  const planes = frameState.cullingVolume.planes;
  const cam = frameState.camera.positionWC ?? frameState.camera.position;
  const camX = cam.x;
  const camY = cam.y;
  const camZ = cam.z;
  for (let p = 0; p < 6; ++p) {
    const plane = planes[p];
    const nLen = Math.hypot(plane.x, plane.y, plane.z);
    const invLen = nLen > 0.0 && Math.abs(nLen - 1.0) > 1e-6 ? 1.0 / nLen : 1.0;
    const nx = plane.x * invLen;
    const ny = plane.y * invLen;
    const nz = plane.z * invLen;
    const dw = plane.w * invLen;
    const po = p * 4;
    _obbPlanesRte[po] = Math.fround(nx);
    _obbPlanesRte[po + 1] = Math.fround(ny);
    _obbPlanesRte[po + 2] = Math.fround(nz);
    _obbPlanesRte[po + 3] = Math.fround(nx * camX + ny * camY + nz * camZ + dw);
  }

  ensureObbScratchCapacity(children.length);
  const parentTransform = tile.computedTransform;
  let packCount = 0;
  for (let i = 0; i < children.length; ++i) {
    const child = children[i];
    if (
      child._updatedVisibilityFrame === tileset._updatedVisibilityFrame ||
      defined(child._viewerRequestVolume)
    ) {
      continue;
    }
    child.updateTransform(parentTransform, frameState);
    const bv = child._boundingVolume;
    const obb = bv?._orientedBoundingBox;
    if (!defined(obb?.center) || !defined(obb?.halfAxes)) {
      continue;
    }
    const c3 = packCount * 3;
    _obbCentersF64[c3] = obb.center.x;
    _obbCentersF64[c3 + 1] = obb.center.y;
    _obbCentersF64[c3 + 2] = obb.center.z;

    const a9 = packCount * 9;
    const halfAxes = obb.halfAxes;
    for (let k = 0; k < 9; ++k) {
      _obbHalfAxesF32[a9 + k] = Math.fround(halfAxes[k] * HALF_AXES_F32_MARGIN);
    }

    const r2 = packCount * 2;
    _obbRadiiGeoErrF32[r2] = Math.fround(
      bv.boundingSphere?.radius ?? child.boundingSphere?.radius ?? 0.0,
    );
    _obbRadiiGeoErrF32[r2 + 1] = Math.fround(
      child.geometricError ?? child._geometricError ?? 0.0,
    );
    _obbChildIndices[packCount] = i;
    packCount++;
  }

  if (packCount === 0) {
    return;
  }

  const sseDenominator =
    defined(frameState.context) && frustum.sseDenominator > 0
      ? frameState.context.drawingBufferHeight / frustum.sseDenominator
      : 1.0;

  getSharedObbCuller().cullBatch({
    camX,
    camY,
    camZ,
    sseDenominator,
    planesRte: _obbPlanesRte,
    centersXyzF64: _obbCentersF64,
    halfAxesF32: _obbHalfAxesF32,
    radiiGeoErrF32: _obbRadiiGeoErrF32,
    count: packCount,
    visibilityOut: _obbVisOut,
    sseOut: _obbSseOut,
  });

  const visFrame = tileset._updatedVisibilityFrame;
  for (let k = 0; k < packCount; ++k) {
    if (_obbVisOut[k] === 0) {
      const child = children[_obbChildIndices[k]];
      child._visibilityPlaneMask = _CullingVolumeStatics.MASK_OUTSIDE;
      child._visible = false;
      child._inRequestVolume = true;
      child._distanceToCamera = Number.POSITIVE_INFINITY;
      child._screenSpaceError = 0.0;
      child._updatedVisibilityFrame = visFrame;
      child._wasMinPriorityChild = false;
      child._priorityHolder = child;
      child._shouldSelect = false;
      child._finalResolution = true;
    }
  }
}
