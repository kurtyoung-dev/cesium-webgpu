import { Cartesian3, JulianDate } from "@cesium/core";
import HarmonicTideModel from "../Core/HarmonicTideModel.js";
import TideModel from "../Core/TideModel.js";
import WasmFeatureDetection from "../Core/WasmFeatureDetection.js";
import ImplicitSubdivisionScheme from "./ImplicitSubdivisionScheme.js";
import ImplicitTileCoordinates from "./ImplicitTileCoordinates.js";
import { WasmArenaSlot, allocFromSlot, freeSlot } from "./WasmArenaSlots.js";
import {
  align16,
  getCesiumWasm,
  getCesiumWasmMemory,
  isCesiumWasmReady,
  isCesiumWasmSimdActive,
  loadCesiumWasm,
} from "./WasmLoader.js";
import type {
  EllipsoidalOceanLeafNode,
  OceanQuadtreeCornerTides,
} from "./EllipsoidalOceanQuadtree.js";

const HALF_PI = Math.PI * 0.5;
const CDLOD_NODE_STRIDE_FLOATS = 20;
const CDLOD_MAX_GPU_NODES = 128;

export interface OceanCandidateCoord {
  rootIndex: 0 | 1;
  level: number;
  x: number;
  y: number;
}

export interface OceanCulledCandidate extends OceanCandidateCoord {
  west: number;
  south: number;
  east: number;
  north: number;
  minDist: number;
  visible: boolean;
}

export interface OceanFrustumPlaneLike {
  x?: number;
  y?: number;
  z?: number;
  w?: number;
  normal?: Cartesian3;
  distance?: number;
}

export interface OceanCullingVolumeLike {
  planes?: ReadonlyArray<OceanFrustumPlaneLike>;
  computeVisibility?: (bv: { center: Cartesian3; radius: number }) => number;
}

export interface WasmTcg1AtlasLike {
  readonly nx?: number;
  readonly ny?: number;
  readonly longitudeCount?: number;
  readonly latitudeCount?: number;
  readonly westDegrees?: number;
  readonly northDegrees?: number;
  readonly stepDegrees?: number;
  readonly unitsPerMetre?: number;
  readonly constituentCount?: number;
  readonly constituents?: object[];
  readonly rawInt16Values?: Int16Array;
  sampleHeightWithPhasors?: (
    lonDeg: number,
    latDeg: number,
    cosPhasors: Float64Array,
    sinPhasors: Float64Array,
    result?: { valid?: boolean; coverage?: number; heightM?: number },
  ) => { valid?: boolean; coverage?: number; heightM?: number };
}

interface FastTcg1Atlas extends WasmTcg1AtlasLike {
  readonly westDegrees: number;
  readonly northDegrees: number;
  readonly stepDegrees: number;
  readonly unitsPerMetre: number;
  readonly constituentCount: number;
  readonly constituents: object[];
  readonly rawInt16Values: Int16Array;
}

export interface OceanLeafBuildParams {
  cameraPosWC: Cartesian3;
  camLonRad: number;
  camLatRad: number;
  splitScale: number;
  maxLevel: number;
  tideEnabled: boolean;
  time?: JulianDate;
  datumShift: number;
  tideExag: number;
  hasCustomTideEvaluator: boolean;
  tideAtlas?: WasmTcg1AtlasLike;
  evalFallbackCorner: (lonRad: number, latRad: number) => number;
}

export interface WasmOceanQuadtreeBridgeOptions {
  threshold?: number;
}

export interface WasmOceanQuadtreeStats {
  candidatesTested: number;
  candidatesVisible: number;
  leavesPacked: number;
  fallbackCount: number;
  lastTideMode: number;
  usedWasm: boolean;
}

interface OceanQuadtreeWasmExports {
  memory: WebAssembly.Memory;
  version?: () => number;
  has_simd?: () => boolean;
  alloc_buffer?: (sizeBytes: number) => number;
  free_buffer?: () => void;
  alloc_buffer_slot?: (slot: number, sizeBytes: number) => number;
  free_buffer_slot?: (slot: number) => void;
  ocean_cdlod_cull_candidates: (
    candidatesPtr: number,
    count: number,
    camX: number,
    camY: number,
    camZ: number,
    camLonRad: number,
    camLatRad: number,
    planesRtePtr: number,
    planeCount: number,
    outMinDistPtr: number,
    outVisPtr: number,
  ) => number;
  ocean_cdlod_build_and_pack_leaves: (
    leavesPtr: number,
    count: number,
    camX: number,
    camY: number,
    camZ: number,
    camLonRad: number,
    camLatRad: number,
    splitScale: number,
    tideMode: number,
    datumShift: number,
    tideExag: number,
    gridI16Ptr: number,
    gridMetaPtr: number,
    constituentCount: number,
    phasorsPtr: number,
    ephemerisPtr: number,
    inCornerTidesPtr: number,
    outLeafMetaPtr: number,
    outMortonPtr: number,
    outGpuPtr: number,
  ) => number;
}

let _wasmModule: OceanQuadtreeWasmExports | null = null;
let _wasmLoading: Promise<boolean> | null = null;
let _simdActive = false;

function resolveSharedOceanWasm(): OceanQuadtreeWasmExports | null {
  if (_wasmModule !== null) {
    return _wasmModule;
  }
  if (!isCesiumWasmReady()) {
    return null;
  }
  const shared =
    getCesiumWasm() as unknown as Partial<OceanQuadtreeWasmExports> | null;
  const mem = getCesiumWasmMemory();
  if (
    !shared ||
    !mem ||
    typeof shared.ocean_cdlod_cull_candidates !== "function"
  ) {
    return null;
  }
  _wasmModule = Object.defineProperty(Object.create(shared), "memory", {
    value: mem,
    configurable: true,
    enumerable: true,
  }) as OceanQuadtreeWasmExports;
  _simdActive = isCesiumWasmSimdActive();
  return _wasmModule;
}

const scratchMoonWC = new Cartesian3();
const scratchSunWC = new Cartesian3();

function isFastTcg1Atlas(
  atlas: WasmTcg1AtlasLike | undefined,
): atlas is FastTcg1Atlas {
  if (atlas === undefined || atlas === null) {
    return false;
  }
  const nx = atlas.nx ?? atlas.longitudeCount;
  const ny = atlas.ny ?? atlas.latitudeCount;
  return (
    atlas.rawInt16Values instanceof Int16Array &&
    Array.isArray(atlas.constituents) &&
    typeof atlas.constituentCount === "number" &&
    atlas.constituentCount > 0 &&
    typeof nx === "number" &&
    nx >= 2 &&
    typeof ny === "number" &&
    ny >= 2 &&
    typeof atlas.westDegrees === "number" &&
    typeof atlas.northDegrees === "number" &&
    typeof atlas.stepDegrees === "number" &&
    atlas.stepDegrees > 0 &&
    typeof atlas.unitsPerMetre === "number" &&
    atlas.unitsPerMetre > 0
  );
}

/**
 * Bridge for WASM SIMD whole-Earth WGS84 ellipsoidal ocean CDLOD quadtree
 * candidate culling, harmonic/equilibrium tide evaluation, O(N) T-junction
 * edge reconciliation, and GPU instance buffer packing.
 *
 * Claims dedicated arena slot {@link WasmArenaSlot.OCEAN_CDLOD} (slot 9) and
 * falls back cleanly to JavaScript when WASM is unloaded, below threshold, or
 * out of arena memory.
 *
 * @private
 */
export class WasmOceanQuadtreeBridge {
  readonly threshold: number;
  private readonly _arenaSlot: number = WasmArenaSlot.OCEAN_CDLOD;
  private readonly _planesRte = new Float32Array(24);
  private _cosPhasors = new Float64Array(32);
  private _sinPhasors = new Float64Array(32);
  private readonly _stats: WasmOceanQuadtreeStats = {
    candidatesTested: 0,
    candidatesVisible: 0,
    leavesPacked: 0,
    fallbackCount: 0,
    lastTideMode: 0,
    usedWasm: false,
  };
  private _isDestroyed = false;

  constructor(options?: WasmOceanQuadtreeBridgeOptions) {
    this.threshold = options?.threshold ?? 16;
  }

  get isAvailable(): boolean {
    return resolveSharedOceanWasm() !== null && !this._isDestroyed;
  }

  get wasmReady(): boolean {
    return resolveSharedOceanWasm() !== null && !this._isDestroyed;
  }

  get stats(): Readonly<WasmOceanQuadtreeStats> {
    return this._stats;
  }

  loadWasm(): Promise<boolean> {
    if (this._isDestroyed) {
      return Promise.resolve(false);
    }
    if (_wasmModule !== null) {
      return Promise.resolve(true);
    }
    if (_wasmLoading !== null) {
      return _wasmLoading.then(() => _wasmModule !== null);
    }
    if (!WasmFeatureDetection.checkSIMDSupport()) {
      console.warn(
        "[CesiumJS:WASM:ocean-cdlod] Browser does not support WASM SIMD. Using JS fallback.",
      );
      return Promise.resolve(false);
    }
    _wasmLoading = loadCesiumWasm("ocean-cdlod")
      .then((ok) => {
        if (!ok || !isCesiumWasmReady()) {
          _wasmLoading = null;
          return false;
        }
        const shared =
          getCesiumWasm() as unknown as Partial<OceanQuadtreeWasmExports> | null;
        const mem = getCesiumWasmMemory();
        if (
          !shared ||
          !mem ||
          typeof shared.ocean_cdlod_cull_candidates !== "function"
        ) {
          _wasmLoading = null;
          return false;
        }
        _wasmModule = Object.defineProperty(Object.create(shared), "memory", {
          value: mem,
          configurable: true,
          enumerable: true,
        }) as OceanQuadtreeWasmExports;
        _simdActive = isCesiumWasmSimdActive();
        return true;
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(
          "[CesiumJS:WasmOceanQuadtreeBridge] WASM load failed, using JS fallback:",
          msg,
        );
        _wasmLoading = null;
        return false;
      });

    return _wasmLoading;
  }

  private _extractCameraRelativePlanes(
    cullingVolume: OceanCullingVolumeLike | undefined,
    cameraPosWC: Cartesian3,
  ): number {
    if (!cullingVolume) {
      return 0;
    }
    if (!Array.isArray(cullingVolume.planes)) {
      return typeof cullingVolume.computeVisibility === "function" ? -1 : 0;
    }
    const planes = cullingVolume.planes;
    if (planes.length > 6) {
      return -1;
    }
    for (let i = 0; i < planes.length; i++) {
      const p = planes[i]!;
      let nx: number;
      let ny: number;
      let nz: number;
      let dist: number;
      if (
        typeof p.x === "number" &&
        typeof p.y === "number" &&
        typeof p.z === "number" &&
        typeof p.w === "number"
      ) {
        nx = p.x;
        ny = p.y;
        nz = p.z;
        dist = p.w;
      } else if (
        p.normal &&
        typeof p.normal.x === "number" &&
        typeof p.distance === "number"
      ) {
        nx = p.normal.x;
        ny = p.normal.y;
        nz = p.normal.z;
        dist = p.distance;
      } else {
        return -1;
      }
      const o = i * 4;
      this._planesRte[o] = nx;
      this._planesRte[o + 1] = ny;
      this._planesRte[o + 2] = nz;
      this._planesRte[o + 3] =
        dist + nx * cameraPosWC.x + ny * cameraPosWC.y + nz * cameraPosWC.z;
    }
    return planes.length;
  }

  cullChildLevel(
    parents: ReadonlyArray<OceanCandidateCoord & { visible: boolean }>,
    childLevel: number,
    cameraPosWC: Cartesian3,
    camLonRad: number,
    camLatRad: number,
    cullingVolume?: OceanCullingVolumeLike,
  ): OceanCulledCandidate[] | null {
    if (!this.wasmReady || parents.length * 4 < this.threshold) {
      return null;
    }
    const coords: OceanCandidateCoord[] = [];
    for (let i = 0; i < parents.length; i++) {
      const node = parents[i]!;
      if (!node.visible) {
        continue;
      }
      for (let dy = 0; dy < 2; dy++) {
        for (let dx = 0; dx < 2; dx++) {
          coords.push({
            rootIndex: node.rootIndex,
            level: childLevel,
            x: node.x * 2 + dx,
            y: node.y * 2 + dy,
          });
        }
      }
    }
    return this.cullCandidates(
      coords,
      cameraPosWC,
      camLonRad,
      camLatRad,
      cullingVolume,
    );
  }

  cullCandidates(
    coords: ReadonlyArray<OceanCandidateCoord>,
    cameraPosWC: Cartesian3,
    camLonRad: number,
    camLatRad: number,
    cullingVolume?: OceanCullingVolumeLike,
  ): OceanCulledCandidate[] | null {
    const wasm = _wasmModule;
    const count = coords.length;
    if (!wasm || this._isDestroyed || count < this.threshold) {
      this._stats.usedWasm = false;
      return null;
    }

    const planeCount = this._extractCameraRelativePlanes(
      cullingVolume,
      cameraPosWC,
    );
    if (planeCount < 0) {
      this._stats.usedWasm = false;
      return null;
    }

    const candBytes = align16(count * 4 * 4);
    const planesBytes = align16(24 * 4);
    const minDistBytes = align16(count * 8);
    const visBytes = align16(count);
    const totalBytes = candBytes + planesBytes + minDistBytes + visBytes + 16;

    try {
      const rawPtr = allocFromSlot(wasm, this._arenaSlot, totalBytes);
      if (rawPtr === 0) {
        this._stats.usedWasm = false;
        this._stats.fallbackCount++;
        return null;
      }

      const basePtr = align16(rawPtr);
      const candPtr = basePtr;
      const plPtr = candPtr + candBytes;
      const distPtr = plPtr + planesBytes;
      const visPtr = distPtr + minDistBytes;

      const memBuf = wasm.memory.buffer;
      const candU32 = new Uint32Array(memBuf, candPtr, count * 4);
      for (let i = 0; i < count; i++) {
        const c = coords[i]!;
        const o = i * 4;
        candU32[o] = c.rootIndex;
        candU32[o + 1] = c.level;
        candU32[o + 2] = c.x;
        candU32[o + 3] = c.y;
      }
      if (planeCount > 0) {
        new Float32Array(memBuf, plPtr, 24).set(this._planesRte);
      }

      const visCount = wasm.ocean_cdlod_cull_candidates(
        candPtr,
        count,
        cameraPosWC.x,
        cameraPosWC.y,
        cameraPosWC.z,
        camLonRad,
        camLatRad,
        planeCount > 0 ? plPtr : 0,
        planeCount,
        distPtr,
        visPtr,
      );

      const postBuf = wasm.memory.buffer;
      const distF64 = new Float64Array(postBuf, distPtr, count);
      const visU8 = new Uint8Array(postBuf, visPtr, count);
      const out: OceanCulledCandidate[] = new Array(count);
      for (let i = 0; i < count; i++) {
        const c = coords[i]!;
        const span = Math.PI / (1 << c.level);
        const rootWest = c.rootIndex === 0 ? -Math.PI : 0.0;
        const west = rootWest + c.x * span;
        const south = -HALF_PI + c.y * span;
        out[i] = {
          rootIndex: c.rootIndex,
          level: c.level,
          x: c.x,
          y: c.y,
          west,
          south,
          east: west + span,
          north: south + span,
          minDist: distF64[i]!,
          visible: visU8[i] !== 0,
        };
      }

      this._stats.candidatesTested = count;
      this._stats.candidatesVisible = visCount;
      this._stats.usedWasm = true;
      return out;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(
        "[CesiumJS:WasmOceanQuadtreeBridge] WASM candidate cull failed, using JS fallback:",
        msg,
      );
      this._stats.usedWasm = false;
      this._stats.fallbackCount++;
      return null;
    }
  }

  buildAndPackLeaves(
    candidates: ReadonlyArray<OceanCulledCandidate>,
    params: OceanLeafBuildParams,
    outGpuData: Float32Array,
  ): EllipsoidalOceanLeafNode[] | null {
    const wasm = _wasmModule;
    const count = Math.min(candidates.length, CDLOD_MAX_GPU_NODES);
    this._stats.lastTideMode = 0;
    if (!wasm || this._isDestroyed || count < this.threshold) {
      this._stats.usedWasm = false;
      return null;
    }

    let tideMode = 0;
    let fastAtlas: FastTcg1Atlas | null = null;
    let constituentCount = 0;
    let paddedConstituents = 0;
    let gridI16Bytes = 0;

    if (params.hasCustomTideEvaluator) {
      // Custom evaluators include per-corner EGM2008 geoid undulation and
      // vertical exaggeration, which MUST run even when tideEnabled is false.
      tideMode = 3;
    } else if (params.tideEnabled && params.time) {
      if (isFastTcg1Atlas(params.tideAtlas)) {
        tideMode = 1;
        fastAtlas = params.tideAtlas;
        constituentCount = fastAtlas.constituentCount;
        paddedConstituents = (constituentCount + 3) & ~3;
        gridI16Bytes = align16(fastAtlas.rawInt16Values.byteLength);
      } else if (params.tideAtlas !== undefined) {
        tideMode = 3;
      } else {
        tideMode = 2;
      }
    }

    const leavesBytes = align16(count * 4 * 4);
    const gridMetaBytes = tideMode === 1 ? align16(6 * 8) : 0;
    const phasorsBytes =
      tideMode === 1 ? align16(paddedConstituents * 2 * 4) : 0;
    const ephemBytes = tideMode === 1 || tideMode === 2 ? align16(6 * 8) : 0;
    const customCornersBytes = tideMode === 3 ? align16(count * 4 * 8) : 0;
    const outMetaBytes = align16(count * 22 * 8);
    const outMortonBytes = align16(count * 4);
    const outGpuBytes = align16(
      CDLOD_MAX_GPU_NODES * CDLOD_NODE_STRIDE_FLOATS * 4,
    );

    const totalBytes =
      leavesBytes +
      gridI16Bytes +
      gridMetaBytes +
      phasorsBytes +
      ephemBytes +
      customCornersBytes +
      outMetaBytes +
      outMortonBytes +
      outGpuBytes +
      16;

    try {
      const rawPtr = allocFromSlot(wasm, this._arenaSlot, totalBytes);
      if (rawPtr === 0) {
        this._stats.usedWasm = false;
        this._stats.fallbackCount++;
        return null;
      }

      let cursor = align16(rawPtr);
      const leavesPtr = cursor;
      cursor += leavesBytes;

      const gridI16Ptr = gridI16Bytes > 0 ? cursor : 0;
      cursor += gridI16Bytes;

      const gridMetaPtr = gridMetaBytes > 0 ? cursor : 0;
      cursor += gridMetaBytes;

      const phasorsPtr = phasorsBytes > 0 ? cursor : 0;
      cursor += phasorsBytes;

      const ephemPtr = ephemBytes > 0 ? cursor : 0;
      cursor += ephemBytes;

      const customCornersPtr = customCornersBytes > 0 ? cursor : 0;
      cursor += customCornersBytes;

      const outMetaPtr = cursor;
      cursor += outMetaBytes;

      const outMortonPtr = cursor;
      cursor += outMortonBytes;

      const outGpuPtr = cursor;

      const memBuf = wasm.memory.buffer;
      const leavesU32 = new Uint32Array(memBuf, leavesPtr, count * 4);
      for (let i = 0; i < count; i++) {
        const c = candidates[i]!;
        const o = i * 4;
        leavesU32[o] = c.rootIndex;
        leavesU32[o + 1] = c.level;
        leavesU32[o + 2] = c.x;
        leavesU32[o + 3] = c.y;
      }

      if (tideMode === 1 && fastAtlas && params.time) {
        if (this._cosPhasors.length < constituentCount) {
          this._cosPhasors = new Float64Array(constituentCount);
          this._sinPhasors = new Float64Array(constituentCount);
        }
        HarmonicTideModel.computePhasors(
          params.time,
          fastAtlas.constituents,
          this._cosPhasors,
          this._sinPhasors,
        );
        new Int16Array(memBuf, gridI16Ptr, fastAtlas.rawInt16Values.length).set(
          fastAtlas.rawInt16Values,
        );
        const gm = new Float64Array(memBuf, gridMetaPtr, 6);
        gm[0] = (fastAtlas.nx ?? fastAtlas.longitudeCount)!;
        gm[1] = (fastAtlas.ny ?? fastAtlas.latitudeCount)!;
        gm[2] = fastAtlas.westDegrees;
        gm[3] = fastAtlas.northDegrees;
        gm[4] = fastAtlas.stepDegrees;
        gm[5] = fastAtlas.unitsPerMetre;

        const ph = new Float32Array(memBuf, phasorsPtr, paddedConstituents * 2);
        ph.fill(0.0);
        for (let k = 0; k < constituentCount; k++) {
          ph[k] = this._cosPhasors[k]!;
          ph[paddedConstituents + k] = this._sinPhasors[k]!;
        }
      }

      if ((tideMode === 1 || tideMode === 2) && params.time && ephemPtr !== 0) {
        const moon = TideModel.computeMoonPositionFixed(
          params.time,
          scratchMoonWC,
        );
        const sun = TideModel.computeSunPositionFixed(
          params.time,
          scratchSunWC,
        );
        const ephem = new Float64Array(memBuf, ephemPtr, 6);
        ephem[0] = moon.x;
        ephem[1] = moon.y;
        ephem[2] = moon.z;
        ephem[3] = sun.x;
        ephem[4] = sun.y;
        ephem[5] = sun.z;
      }

      if (tideMode === 3 && customCornersPtr !== 0) {
        const inCorners = new Float64Array(memBuf, customCornersPtr, count * 4);
        for (let i = 0; i < count; i++) {
          const c = candidates[i]!;
          const o = i * 4;
          inCorners[o] = params.evalFallbackCorner(c.west, c.south);
          inCorners[o + 1] = params.evalFallbackCorner(c.east, c.south);
          inCorners[o + 2] = params.evalFallbackCorner(c.west, c.north);
          inCorners[o + 3] = params.evalFallbackCorner(c.east, c.north);
        }
      }

      const packedCount = wasm.ocean_cdlod_build_and_pack_leaves(
        leavesPtr,
        count,
        params.cameraPosWC.x,
        params.cameraPosWC.y,
        params.cameraPosWC.z,
        params.camLonRad,
        params.camLatRad,
        params.splitScale,
        tideMode,
        params.datumShift,
        params.tideExag,
        gridI16Ptr,
        gridMetaPtr,
        constituentCount,
        phasorsPtr,
        ephemPtr,
        customCornersPtr,
        outMetaPtr,
        outMortonPtr,
        outGpuPtr,
      );

      const postBuf = wasm.memory.buffer;
      const outMeta = new Float64Array(postBuf, outMetaPtr, packedCount * 22);
      const outMorton = new Uint32Array(postBuf, outMortonPtr, packedCount);
      const outGpu = new Float32Array(
        postBuf,
        outGpuPtr,
        CDLOD_MAX_GPU_NODES * CDLOD_NODE_STRIDE_FLOATS,
      );
      outGpuData.set(outGpu);

      const leaves: EllipsoidalOceanLeafNode[] = new Array(packedCount);
      for (let i = 0; i < packedCount; i++) {
        const c = candidates[i]!;
        const mo = i * 22;
        const go = i * CDLOD_NODE_STRIDE_FLOATS;
        const cornerTides: OceanQuadtreeCornerTides = {
          sw: outMeta[mo + 18]!,
          se: outMeta[mo + 19]!,
          nw: outMeta[mo + 20]!,
          ne: outMeta[mo + 21]!,
        };
        leaves[i] = {
          rootIndex: c.rootIndex,
          level: c.level,
          x: c.x,
          y: c.y,
          west: outMeta[mo]!,
          south: outMeta[mo + 1]!,
          east: outMeta[mo + 2]!,
          north: outMeta[mo + 3]!,
          mortonIndex: outMorton[i]!,
          coordinates: new ImplicitTileCoordinates({
            subdivisionScheme: ImplicitSubdivisionScheme.QUADTREE,
            subtreeLevels: params.maxLevel + 1,
            level: c.level,
            x: c.x,
            y: c.y,
          }),
          centerLonRad: outMeta[mo + 4]!,
          centerLatRad: outMeta[mo + 5]!,
          spanLonRad: outMeta[mo + 6]!,
          spanLatRad: outMeta[mo + 7]!,
          anchorWC: new Cartesian3(
            outMeta[mo + 8]!,
            outMeta[mo + 9]!,
            outMeta[mo + 10]!,
          ),
          centerHigh: new Cartesian3(
            outGpu[go]!,
            outGpu[go + 1]!,
            outGpu[go + 2]!,
          ),
          centerLow: new Cartesian3(
            outGpu[go + 4]!,
            outGpu[go + 5]!,
            outGpu[go + 6]!,
          ),
          anchorRTE: new Cartesian3(
            outMeta[mo + 11]!,
            outMeta[mo + 12]!,
            outMeta[mo + 13]!,
          ),
          minDistanceToCamera: c.minDist,
          morphStartMeters: outMeta[mo + 14]!,
          morphEndMeters: outMeta[mo + 15]!,
          relCamLonRad: outMeta[mo + 16]!,
          relCamLatRad: outMeta[mo + 17]!,
          cornerTides,
        };
      }

      this._stats.leavesPacked = packedCount;
      this._stats.lastTideMode = tideMode;
      this._stats.usedWasm = true;
      return leaves;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(
        "[CesiumJS:WasmOceanQuadtreeBridge] WASM leaf pack failed, using JS fallback:",
        msg,
      );
      this._stats.usedWasm = false;
      this._stats.fallbackCount++;
      return null;
    }
  }

  prepareAtlasPhasors(
    time: JulianDate | undefined,
    tideEnabled: boolean,
    tideAtlas: WasmTcg1AtlasLike | undefined,
  ): boolean {
    if (
      !tideEnabled ||
      !time ||
      !tideAtlas ||
      !Array.isArray(tideAtlas.constituents) ||
      typeof tideAtlas.sampleHeightWithPhasors !== "function"
    ) {
      return false;
    }
    const nC = tideAtlas.constituents.length;
    if (nC === 0) {
      return false;
    }
    if (this._cosPhasors.length < nC) {
      this._cosPhasors = new Float64Array(nC);
      this._sinPhasors = new Float64Array(nC);
    }
    HarmonicTideModel.computePhasors(
      time,
      tideAtlas.constituents,
      this._cosPhasors,
      this._sinPhasors,
    );
    return true;
  }

  sampleAtlasPhasorHeight(
    tideAtlas: WasmTcg1AtlasLike | undefined,
    lonDeg: number,
    latDeg: number,
    scratchResult: { valid?: boolean; coverage?: number; heightM?: number },
  ): number | null {
    if (!tideAtlas || typeof tideAtlas.sampleHeightWithPhasors !== "function") {
      return null;
    }
    const res = tideAtlas.sampleHeightWithPhasors(
      lonDeg,
      latDeg,
      this._cosPhasors,
      this._sinPhasors,
      scratchResult,
    );
    if (
      res.valid === true &&
      typeof res.heightM === "number" &&
      Number.isFinite(res.heightM)
    ) {
      return res.heightM;
    }
    return null;
  }

  getDiagnostics(): string {
    return [
      `=== WasmOceanQuadtreeBridge (WASM: ${_wasmModule ? "READY" : "NOT LOADED"}, SIMD: ${_simdActive}) ===`,
      `Arena slot: ${this._arenaSlot}`,
      `Threshold: ${this.threshold} nodes`,
      `Last cull: ${this._stats.candidatesTested} tested, ${this._stats.candidatesVisible} visible`,
      `Last pack: ${this._stats.leavesPacked} leaves, fallbacks: ${this._stats.fallbackCount}`,
      `Used WASM: ${this._stats.usedWasm}`,
    ].join("\n");
  }

  isDestroyed(): boolean {
    return this._isDestroyed;
  }

  destroy(): void {
    if (this._isDestroyed) {
      return;
    }
    if (_wasmModule !== null) {
      freeSlot(_wasmModule, this._arenaSlot);
    }
    this._isDestroyed = true;
  }
}

export function packCdlodLeavesGpuBuffer(
  leaves: ReadonlyArray<EllipsoidalOceanLeafNode>,
  gpu: Float32Array,
): void {
  gpu.fill(0.0);
  const limit = Math.min(leaves.length, CDLOD_MAX_GPU_NODES);
  for (let i = 0; i < limit; i++) {
    const lf = leaves[i]!;
    const b = i * CDLOD_NODE_STRIDE_FLOATS;
    gpu[b] = lf.centerHigh.x;
    gpu[b + 1] = lf.centerHigh.y;
    gpu[b + 2] = lf.centerHigh.z;
    gpu[b + 3] = lf.level;
    gpu[b + 4] = lf.centerLow.x;
    gpu[b + 5] = lf.centerLow.y;
    gpu[b + 6] = lf.centerLow.z;
    gpu[b + 7] = 0.0;
    gpu[b + 8] = lf.centerLonRad;
    gpu[b + 9] = lf.centerLatRad;
    gpu[b + 10] = lf.spanLonRad;
    gpu[b + 11] = lf.spanLatRad;
    gpu[b + 12] = lf.morphStartMeters;
    gpu[b + 13] = lf.morphEndMeters;
    gpu[b + 14] = lf.relCamLonRad;
    gpu[b + 15] = lf.relCamLatRad;
    gpu[b + 16] = lf.cornerTides.sw;
    gpu[b + 17] = lf.cornerTides.se;
    gpu[b + 18] = lf.cornerTides.nw;
    gpu[b + 19] = lf.cornerTides.ne;
  }
}

export default WasmOceanQuadtreeBridge;
