import {
  AxisAlignedBoundingBox,
  Cartesian3,
  defined,
  Ellipsoid,
  IndexDatatype,
  Math as CesiumMath,
  Matrix4,
  Rectangle,
} from "@cesium/core";
import {
  buildHeightGrid16x16JS,
  queryHeightGridBatchJS,
} from "../Core/QuantizedMeshHeightGrid.js";
import QuantizedMeshTerrainData from "../Core/QuantizedMeshTerrainData.js";
import TerrainEncoding from "../Core/TerrainEncoding.js";
import Transforms from "../Core/Transforms.js";
import { WasmArenaSlot, allocFromSlot, freeSlot } from "./WasmArenaSlots.js";
import {
  align16,
  getCesiumWasm,
  getCesiumWasmMemory,
  isCesiumWasmReady,
  isCesiumWasmRelaxedSimdActive,
  isCesiumWasmSimdActive,
  loadCesiumWasm,
} from "./WasmLoader.js";

/**
 * JavaScript bridge for WASM-accelerated quantized mesh terrain decoding.
 *
 * Quantized mesh tiles use zigzag + delta encoding for vertex compression
 * and high-water-mark delta encoding for triangle indices.
 * WASM SIMD accelerates vertex normalization (4 vertices per cycle) and
 * integer high-water-mark index decompression.
 *
 * WASM functions: decode_quantized_mesh, decode_indices
 * Expected speedup: 3-8x over JS for typical quantized mesh tiles.
 *
 * @private
 */

class WasmQuantizedMeshBridge {
  constructor() {
    this._threshold = 256; // Min vertices / indices to use WASM
    this._heightGridIndexThreshold = 192; // >= 64 triangles
    this._lastWasmUsed = false;
    this._decodeCount = 0;
    this._indexDecodeCount = 0;
    this._tessellateCount = 0;
    this._heightGridBuildCount = 0;
    this._heightGridQueryCount = 0;
    this._isDestroyed = false;
  }

  get threshold() {
    return this._threshold;
  }
  set threshold(value) {
    this._threshold = value;
  }
  get wasmReady() {
    return !this._isDestroyed && isCesiumWasmReady();
  }
  get simdActive() {
    return !this._isDestroyed && isCesiumWasmSimdActive();
  }
  get relaxedSimdActive() {
    return !this._isDestroyed && isCesiumWasmRelaxedSimdActive();
  }

  loadWasm(glueUrlOverride) {
    return loadCesiumWasm("qmesh", glueUrlOverride);
  }

  /**
   * Decode zigzag+delta encoded quantized mesh vertices.
   *
   * @param {Uint16Array} encodedU - Encoded U coordinates
   * @param {Uint16Array} encodedV - Encoded V coordinates
   * @param {Uint16Array} encodedH - Encoded height values
   * @param {Float32Array} outU - Normalized U output [0,1]
   * @param {Float32Array} outV - Normalized V output [0,1]
   * @param {Float32Array} outH - Normalized height output [0,1]
   * @returns {number} Vertex count
   */
  decodeVertices(encodedU, encodedV, encodedH, outU, outV, outH) {
    const count = encodedU.length;
    this._decodeCount++;

    if (isCesiumWasmReady() && count >= this._threshold) {
      this._lastWasmUsed = true;
      return this._decodeWasm(
        encodedU,
        encodedV,
        encodedH,
        count,
        outU,
        outV,
        outH,
      );
    }

    this._lastWasmUsed = false;
    return this._decodeJS(
      encodedU,
      encodedV,
      encodedH,
      count,
      outU,
      outV,
      outH,
    );
  }

  /** @private */
  _decodeWasm(eu, ev, eh, count, outU, outV, outH) {
    const wasm = getCesiumWasm();
    if (!wasm) {
      this._lastWasmUsed = false;
      return this._decodeJS(eu, ev, eh, count, outU, outV, outH);
    }

    const u16SliceBytes = align16(count * 2);
    const f32SliceBytes = align16(count * 4);
    const totalBytes = u16SliceBytes * 3 + f32SliceBytes * 3;

    try {
      const ptr = allocFromSlot(wasm, WasmArenaSlot.QUANTIZED_MESH, totalBytes);
      if (ptr === 0) {
        this._lastWasmUsed = false;
        return this._decodeJS(eu, ev, eh, count, outU, outV, outH);
      }
      const memory = getCesiumWasmMemory();
      if (memory === undefined) {
        throw new Error("wasm linear memory unavailable");
      }
      let buf = memory.buffer;

      const euPtr = ptr;
      const evPtr = euPtr + u16SliceBytes;
      const ehPtr = evPtr + u16SliceBytes;
      new Uint16Array(buf, euPtr, count).set(eu.subarray(0, count));
      new Uint16Array(buf, evPtr, count).set(ev.subarray(0, count));
      new Uint16Array(buf, ehPtr, count).set(eh.subarray(0, count));

      const ouPtr = ehPtr + u16SliceBytes;
      const ovPtr = ouPtr + f32SliceBytes;
      const ohPtr = ovPtr + f32SliceBytes;

      wasm.decode_quantized_mesh(
        euPtr,
        evPtr,
        ehPtr,
        count,
        ouPtr,
        ovPtr,
        ohPtr,
      );

      buf = getCesiumWasmMemory().buffer;
      outU.set(new Float32Array(buf, ouPtr, count));
      outV.set(new Float32Array(buf, ovPtr, count));
      outH.set(new Float32Array(buf, ohPtr, count));

      return count;
    } catch (e) {
      console.warn(
        "[CesiumJS:WASM:qmesh] decode failed, using JS fallback:",
        e.message,
      );
      this._lastWasmUsed = false;
      return this._decodeJS(eu, ev, eh, count, outU, outV, outH);
    }
  }

  /**
   * Decode high-water-mark compressed triangle indices (`Uint16Array` or `Uint32Array`).
   * Supports both separate output buffers and in-place (`outIndices === encodedIndices`) decoding.
   *
   * @param {Uint16Array|Uint32Array} encodedIndices
   * @param {Uint16Array|Uint32Array} [outIndices=encodedIndices]
   * @returns {number} Decoded index count
   */
  decodeIndices(encodedIndices, outIndices = encodedIndices) {
    const count = encodedIndices.length;
    this._indexDecodeCount++;
    if (count === 0) {
      this._lastWasmUsed = false;
      return 0;
    }

    if (isCesiumWasmReady() && count >= this._threshold) {
      this._lastWasmUsed = true;
      return this._decodeIndicesWasm(encodedIndices, count, outIndices);
    }

    this._lastWasmUsed = false;
    return this._decodeIndicesJS(encodedIndices, count, outIndices);
  }

  /** @private */
  _decodeIndicesWasm(encodedIndices, count, outIndices) {
    const wasm = getCesiumWasm();
    if (!wasm) {
      this._lastWasmUsed = false;
      return this._decodeIndicesJS(encodedIndices, count, outIndices);
    }

    const is32Bit = encodedIndices instanceof Uint32Array;
    const inBytes = align16(count * (is32Bit ? 4 : 2));
    const outBytes = align16(count * 4);
    const totalBytes = outBytes + inBytes;

    try {
      const ptr = allocFromSlot(wasm, WasmArenaSlot.QUANTIZED_MESH, totalBytes);
      if (ptr === 0) {
        this._lastWasmUsed = false;
        return this._decodeIndicesJS(encodedIndices, count, outIndices);
      }
      const memory = getCesiumWasmMemory();
      if (memory === undefined) {
        throw new Error("wasm linear memory unavailable");
      }

      const outPtr = ptr;
      const inPtr = ptr + outBytes;
      let buf = memory.buffer;
      if (is32Bit) {
        new Uint32Array(buf, inPtr, count).set(
          encodedIndices.subarray(0, count),
        );
      } else {
        new Uint16Array(buf, inPtr, count).set(
          encodedIndices.subarray(0, count),
        );
      }

      wasm.decode_indices(inPtr, count, is32Bit, outPtr);

      buf = getCesiumWasmMemory().buffer;
      outIndices.set(new Uint32Array(buf, outPtr, count));
      return count;
    } catch (e) {
      console.warn(
        "[CesiumJS:WASM:qmesh] index decode failed, using JS fallback:",
        e.message,
      );
      this._lastWasmUsed = false;
      return this._decodeIndicesJS(encodedIndices, count, outIndices);
    }
  }

  /** @private */
  _decodeIndicesJS(encodedIndices, count, outIndices) {
    let highest = 0;
    for (let i = 0; i < count; i++) {
      const code = encodedIndices[i];
      outIndices[i] = highest - code;
      if (code === 0) {
        highest++;
      }
    }
    return count;
  }

  /** @private */
  _decodeJS(eu, ev, eh, count, outU, outV, outH) {
    const norm = 1.0 / 32767.0;
    let uAcc = 0,
      vAcc = 0,
      hAcc = 0;

    for (let i = 0; i < count; i++) {
      uAcc += zigzagDecode(eu[i]);
      vAcc += zigzagDecode(ev[i]);
      hAcc += zigzagDecode(eh[i]);
      outU[i] = uAcc * norm;
      outV[i] = vAcc * norm;
      outH[i] = hAcc * norm;
    }
    return count;
  }

  getDiagnostics() {
    return {
      wasmReady: isCesiumWasmReady(),
      simdActive: isCesiumWasmSimdActive(),
      relaxedSimdActive: isCesiumWasmRelaxedSimdActive(),
      threshold: this._threshold,
      heightGridIndexThreshold: this._heightGridIndexThreshold,
      lastWasmUsed: this._lastWasmUsed,
      decodeCount: this._decodeCount,
      indexDecodeCount: this._indexDecodeCount,
      tessellateCount: this._tessellateCount,
      heightGridBuildCount: this._heightGridBuildCount,
      heightGridQueryCount: this._heightGridQueryCount,
    };
  }

  /**
   * Build a 16x16 CSR spatial triangle grid (`cellOffsets` of length 257 + `triList`)
   * over decoded quantized-mesh `(u, v)` coordinates and triangle `indices`.
   *
   * @param {Uint16Array} uValues
   * @param {Uint16Array} vValues
   * @param {Uint16Array|Uint32Array} indices
   * @returns {{cellOffsets: Uint32Array, triList: Uint32Array, usedWasm: boolean}}
   */
  buildHeightGrid16x16(uValues, vValues, indices) {
    this._heightGridBuildCount++;
    const vertexCount = uValues.length;
    const indexCount = indices.length;
    if (vertexCount === 0 || indexCount < 3) {
      this._lastWasmUsed = false;
      return {
        cellOffsets: new Uint32Array(257),
        triList: new Uint32Array(0),
        usedWasm: false,
      };
    }

    if (
      !this._isDestroyed &&
      isCesiumWasmReady() &&
      indexCount >= this._heightGridIndexThreshold
    ) {
      const wasm = getCesiumWasm();
      if (wasm && typeof wasm.build_terrain_height_grid_16x16 === "function") {
        const uBytes = align16(vertexCount * 2);
        const vBytes = align16(vertexCount * 2);
        const idxBytes = align16(indexCount * 4);
        const offBytes = align16(257 * 4);
        let capEntries = Math.max(256, indexCount * 2);

        for (let pass = 0; pass < 2; pass++) {
          const triBytes = align16(capEntries * 4);
          const ptr = allocFromSlot(
            wasm,
            WasmArenaSlot.TERRAIN_HEIGHT_GRID,
            uBytes + vBytes + idxBytes + offBytes + triBytes,
          );
          const mem = getCesiumWasmMemory();
          if (ptr === 0 || mem === undefined) {
            break;
          }
          const uPtr = ptr;
          const vPtr = uPtr + uBytes;
          const idxPtr = vPtr + vBytes;
          const offPtr = idxPtr + idxBytes;
          const triPtr = offPtr + offBytes;

          let buf = mem.buffer;
          new Uint16Array(buf, uPtr, vertexCount).set(uValues);
          new Uint16Array(buf, vPtr, vertexCount).set(vValues);
          new Uint32Array(buf, idxPtr, indexCount).set(indices);

          const total =
            wasm.build_terrain_height_grid_16x16(
              uPtr,
              vPtr,
              vertexCount,
              idxPtr,
              indexCount,
              offPtr,
              triPtr,
              capEntries,
            ) >>> 0;
          if (total !== 0xffffffff) {
            buf = getCesiumWasmMemory().buffer;
            const cellOffsets = new Uint32Array(257);
            cellOffsets.set(new Uint32Array(buf, offPtr, 257));
            const triList = new Uint32Array(total);
            if (total > 0) {
              triList.set(new Uint32Array(buf, triPtr, total));
            }
            this._lastWasmUsed = true;
            return { cellOffsets, triList, usedWasm: true };
          }
          // Probe exact entry count when initial estimate overflowed
          const needed =
            wasm.build_terrain_height_grid_16x16(
              uPtr,
              vPtr,
              vertexCount,
              idxPtr,
              indexCount,
              offPtr,
              0,
              0,
            ) >>> 0;
          if (needed === 0xffffffff || needed <= capEntries) {
            break;
          }
          capEntries = needed;
        }
      }
    } else if (!this._isDestroyed && !isCesiumWasmReady()) {
      void this.loadWasm();
    }

    this._lastWasmUsed = false;
    return buildHeightGrid16x16JS(uValues, vValues, indices);
  }

  /**
   * Batch-evaluate interpolated terrain heights over `(u, v)` pairs in `[0..32767]`
   * using a 16x16 CSR spatial acceleration grid (`NaN` when outside all triangles).
   *
   * @param {Uint16Array} uValues
   * @param {Uint16Array} vValues
   * @param {Uint16Array} heightValues
   * @param {Uint16Array|Uint32Array} indices
   * @param {{cellOffsets: Uint32Array, triList: Uint32Array}} grid
   * @param {number} minimumHeight
   * @param {number} maximumHeight
   * @param {Float64Array} queryUvPairs
   * @returns {Float64Array}
   */
  queryHeightGridBatch(
    uValues,
    vValues,
    heightValues,
    indices,
    grid,
    minimumHeight,
    maximumHeight,
    queryUvPairs,
  ) {
    this._heightGridQueryCount++;
    const queryCount = Math.floor(queryUvPairs.length / 2);
    if (queryCount === 0) {
      this._lastWasmUsed = false;
      return new Float64Array(0);
    }

    if (!this._isDestroyed && isCesiumWasmReady() && queryCount >= 8) {
      const wasm = getCesiumWasm();
      if (wasm && typeof wasm.query_terrain_height_grid_batch === "function") {
        const vCount = uValues.length;
        const iCount = indices.length;
        const tLen = grid.triList.length;
        const uBytes = align16(vCount * 2);
        const vBytes = align16(vCount * 2);
        const hBytes = align16(vCount * 2);
        const iBytes = align16(iCount * 4);
        const oBytes = align16(257 * 4);
        const tBytes = align16(Math.max(1, tLen) * 4);
        const qBytes = align16(queryCount * 16);
        const outBytes = align16(queryCount * 8);
        const total =
          uBytes +
          vBytes +
          hBytes +
          iBytes +
          oBytes +
          tBytes +
          qBytes +
          outBytes;
        const ptr = allocFromSlot(
          wasm,
          WasmArenaSlot.TERRAIN_HEIGHT_GRID,
          total,
        );
        const mem = getCesiumWasmMemory();
        if (ptr !== 0 && mem !== undefined) {
          let cur = ptr;
          const uPtr = cur;
          cur += uBytes;
          const vPtr = cur;
          cur += vBytes;
          const hPtr = cur;
          cur += hBytes;
          const iPtr = cur;
          cur += iBytes;
          const oPtr = cur;
          cur += oBytes;
          const tPtr = cur;
          cur += tBytes;
          const qPtr = cur;
          cur += qBytes;
          const outPtr = cur;

          let buf = mem.buffer;
          new Uint16Array(buf, uPtr, vCount).set(uValues);
          new Uint16Array(buf, vPtr, vCount).set(vValues);
          new Uint16Array(buf, hPtr, vCount).set(heightValues);
          new Uint32Array(buf, iPtr, iCount).set(indices);
          new Uint32Array(buf, oPtr, 257).set(grid.cellOffsets);
          if (tLen > 0) {
            new Uint32Array(buf, tPtr, tLen).set(grid.triList);
          }
          new Float64Array(buf, qPtr, queryCount * 2).set(
            queryUvPairs.subarray(0, queryCount * 2),
          );

          const written =
            wasm.query_terrain_height_grid_batch(
              uPtr,
              vPtr,
              hPtr,
              vCount,
              iPtr,
              iCount,
              oPtr,
              tPtr,
              tLen,
              minimumHeight,
              maximumHeight,
              qPtr,
              queryCount,
              outPtr,
            ) >>> 0;
          if (written === queryCount) {
            buf = getCesiumWasmMemory().buffer;
            const out = new Float64Array(queryCount);
            out.set(new Float64Array(buf, outPtr, queryCount));
            this._lastWasmUsed = true;
            return out;
          }
        }
      }
    }

    this._lastWasmUsed = false;
    return queryHeightGridBatchJS(
      uValues,
      vValues,
      heightValues,
      indices,
      grid,
      minimumHeight,
      maximumHeight,
      queryUvPairs,
    );
  }

  /**
   * Fused quantized-mesh tile tessellation (zigzag+delta vertex decode, HWM
   * index decode, ellipsoidal ECEF + WebMercator T + ENU AABB + horizon
   * occlusion point + 4 sorted skirts + `TerrainEncoding` vertex/index packing)
   * executed in a single zero-GC WASM call.
   *
   * Returns `null` when below threshold, when WASM is not ready, or on arena
   * OOM so the worker caller falls back cleanly to JS.
   *
   * @param {object} parameters - Worker task parameters
   * @param {ArrayBuffer[]} [transferableObjects] - Worker transfer list
   * @returns {object|null}
   */
  tessellateMesh(parameters, transferableObjects) {
    const quantizedVertices = parameters.quantizedVertices;
    const quantizedVertexCount = quantizedVertices.length / 3;
    const threshold = parameters._wasmThresholdOverride ?? this._threshold;
    this._tessellateCount++;

    if (
      this._isDestroyed ||
      !isCesiumWasmReady() ||
      quantizedVertexCount < threshold ||
      quantizedVertexCount === 0
    ) {
      this._lastWasmUsed = false;
      return null;
    }

    const wasm = getCesiumWasm();
    if (!wasm || typeof wasm.tessellate_quantized_mesh !== "function") {
      this._lastWasmUsed = false;
      return null;
    }

    const octEncodedNormals = parameters.octEncodedNormals;
    const hasVertexNormals = defined(octEncodedNormals);
    const includeWebMercatorT = Boolean(parameters.includeWebMercatorT);
    const exaggeration = parameters.exaggeration ?? 1.0;
    const exaggerationRelativeHeight =
      parameters.exaggerationRelativeHeight ?? 0.0;
    const includeGeodeticSurfaceNormals = exaggeration !== 1.0;

    const westIn = parameters.westIndices;
    const southIn = parameters.southIndices;
    const eastIn = parameters.eastIndices;
    const northIn = parameters.northIndices;
    const westLen = westIn.length;
    const southLen = southIn.length;
    const eastLen = eastIn.length;
    const northLen = northIn.length;
    const edgeVertexCount = westLen + southLen + eastLen + northLen;
    const totalVertices = quantizedVertexCount + edgeVertexCount;

    const indicesIn = parameters.indices;
    const indexCount = indicesIn.length;
    const inIdx32 = indicesIn instanceof Uint32Array;
    const outIdx32 = totalVertices >= CesiumMath.SIXTY_FOUR_KILOBYTES;

    const maxStride =
      6 +
      (includeWebMercatorT ? 1 : 0) +
      (hasVertexNormals ? 1 : 0) +
      (includeGeodeticSurfaceNormals ? 3 : 0);
    const outVertsCapFloats = totalVertices * maxStride;

    const edgeTriCount = Math.max(0, (edgeVertexCount - 4) * 2);
    const actualSkirtIndices =
      (Math.max(0, westLen - 1) +
        Math.max(0, southLen - 1) +
        Math.max(0, eastLen - 1) +
        Math.max(0, northLen - 1)) *
      6;
    const outIndexCount =
      indexCount + Math.max(edgeTriCount * 3, actualSkirtIndices);
    const indexBufferLength = indexCount + edgeTriCount * 3;

    const qvertsBytes = align16(quantizedVertexCount * 3 * 2);
    const normalsBytes = hasVertexNormals
      ? align16(quantizedVertexCount * 2)
      : 0;
    const inIdxBytes = align16(indexCount * (inIdx32 ? 4 : 2));
    const westBytes = align16(westLen * 4);
    const southBytes = align16(southLen * 4);
    const eastBytes = align16(eastLen * 4);
    const northBytes = align16(northLen * 4);
    const paramsBytes = align16(40 * 8);
    const outVertsBytes = align16(outVertsCapFloats * 4);
    const outIdxBytes = align16(outIndexCount * (outIdx32 ? 4 : 2));
    const outEdgesBytes = align16(edgeVertexCount * 4);
    const outMetaBytes = align16(13 * 8);

    const totalBytes =
      qvertsBytes +
      normalsBytes +
      inIdxBytes +
      westBytes +
      southBytes +
      eastBytes +
      northBytes +
      paramsBytes +
      outVertsBytes +
      outIdxBytes +
      outEdgesBytes +
      outMetaBytes;

    try {
      const ptr = allocFromSlot(wasm, WasmArenaSlot.QUANTIZED_MESH, totalBytes);
      const memory = getCesiumWasmMemory();
      if (ptr === 0 || memory === undefined) {
        this._lastWasmUsed = false;
        return null;
      }

      let cur = ptr;
      const qvertsPtr = cur;
      cur += qvertsBytes;
      const normalsPtr = hasVertexNormals ? cur : 0;
      cur += normalsBytes;
      const inIdxPtr = indexCount > 0 ? cur : 0;
      cur += inIdxBytes;
      const westPtr = westLen > 0 ? cur : 0;
      cur += westBytes;
      const southPtr = southLen > 0 ? cur : 0;
      cur += southBytes;
      const eastPtr = eastLen > 0 ? cur : 0;
      cur += eastBytes;
      const northPtr = northLen > 0 ? cur : 0;
      cur += northBytes;
      const paramsPtr = cur;
      cur += paramsBytes;
      const outVertsPtr = cur;
      cur += outVertsBytes;
      const outIdxPtr = cur;
      cur += outIdxBytes;
      const outEdgesPtr = edgeVertexCount > 0 ? cur : 0;
      cur += outEdgesBytes;
      const outMetaPtr = cur;

      let buf = memory.buffer;
      new Uint16Array(buf, qvertsPtr, quantizedVertexCount * 3).set(
        quantizedVertices.subarray(0, quantizedVertexCount * 3),
      );
      if (hasVertexNormals) {
        new Uint8Array(buf, normalsPtr, quantizedVertexCount * 2).set(
          octEncodedNormals.subarray(0, quantizedVertexCount * 2),
        );
      }
      if (indexCount > 0) {
        if (inIdx32) {
          new Uint32Array(buf, inIdxPtr, indexCount).set(
            indicesIn.subarray(0, indexCount),
          );
        } else {
          new Uint16Array(buf, inIdxPtr, indexCount).set(
            indicesIn.subarray(0, indexCount),
          );
        }
      }
      const copyEdgeU32 = (dstPtr, src, len) => {
        if (len === 0) {
          return;
        }
        const dst = new Uint32Array(buf, dstPtr, len);
        for (let i = 0; i < len; i++) {
          dst[i] = src[i];
        }
      };
      copyEdgeU32(westPtr, westIn, westLen);
      copyEdgeU32(southPtr, southIn, southLen);
      copyEdgeU32(eastPtr, eastIn, eastLen);
      copyEdgeU32(northPtr, northIn, northLen);

      const rectangle = Rectangle.clone(parameters.rectangle);
      const ellipsoid = Ellipsoid.clone(parameters.ellipsoid);
      const center = Cartesian3.clone(parameters.relativeToCenter);
      const fromENU = Transforms.eastNorthUpToFixedFrame(center, ellipsoid);
      const toENU = Matrix4.inverseTransformation(fromENU, new Matrix4());

      const p64 = new Float64Array(buf, paramsPtr, 40);
      p64[0] = rectangle.west;
      p64[1] = rectangle.south;
      p64[2] = rectangle.east;
      p64[3] = rectangle.north;
      p64[4] = parameters.minimumHeight;
      p64[5] = parameters.maximumHeight;
      p64[6] = ellipsoid.radiiSquared.x;
      p64[7] = ellipsoid.radiiSquared.y;
      p64[8] = ellipsoid.radiiSquared.z;
      p64[9] = ellipsoid.oneOverRadiiSquared.x;
      p64[10] = ellipsoid.oneOverRadiiSquared.y;
      p64[11] = ellipsoid.oneOverRadiiSquared.z;
      p64[12] = ellipsoid.radii.x;
      p64[13] = ellipsoid.radii.y;
      p64[14] = ellipsoid.radii.z;
      p64[15] = center.x;
      p64[16] = center.y;
      p64[17] = center.z;
      p64[18] = exaggeration;
      p64[19] = exaggerationRelativeHeight;
      p64[20] = parameters.westSkirtHeight;
      p64[21] = parameters.southSkirtHeight;
      p64[22] = parameters.eastSkirtHeight;
      p64[23] = parameters.northSkirtHeight;
      for (let k = 0; k < 16; k++) {
        p64[24 + k] = toENU[k];
      }

      let flags = 0;
      if (parameters.rawQuantizedVertices) {
        flags |= 1;
      }
      if (hasVertexNormals) {
        flags |= 2;
      }
      if (inIdx32) {
        flags |= 4;
      }
      if (parameters.rawHwmIndices) {
        flags |= 8;
      }
      if (includeWebMercatorT) {
        flags |= 16;
      }
      if (outIdx32) {
        flags |= 32;
      }

      const vertexStride = wasm.tessellate_quantized_mesh(
        qvertsPtr,
        quantizedVertexCount,
        normalsPtr,
        inIdxPtr,
        indexCount,
        westPtr,
        westLen,
        southPtr,
        southLen,
        eastPtr,
        eastLen,
        northPtr,
        northLen,
        paramsPtr,
        flags,
        outVertsPtr,
        outVertsCapFloats,
        outIdxPtr,
        outEdgesPtr,
        outMetaPtr,
      );

      if (vertexStride === 0) {
        this._lastWasmUsed = false;
        return null;
      }

      buf = getCesiumWasmMemory().buffer;
      const meta = new Float64Array(buf, outMetaPtr, 13);
      const minimum = new Cartesian3(meta[0], meta[1], meta[2]);
      const maximum = new Cartesian3(meta[3], meta[4], meta[5]);
      const hMin = meta[6];
      const occludeePointInScaledSpace =
        meta[7] !== 0.0
          ? new Cartesian3(meta[8], meta[9], meta[10])
          : undefined;

      const aaBox = new AxisAlignedBoundingBox(minimum, maximum, center);
      const encoding = new TerrainEncoding(
        center,
        aaBox,
        hMin,
        parameters.maximumHeight,
        fromENU,
        hasVertexNormals,
        includeWebMercatorT,
        includeGeodeticSurfaceNormals,
        exaggeration,
        exaggerationRelativeHeight,
      );

      const vertexFloatCount = totalVertices * vertexStride;
      const vertexBuffer = new Float32Array(vertexFloatCount);
      vertexBuffer.set(new Float32Array(buf, outVertsPtr, vertexFloatCount));

      const indexBuffer = IndexDatatype.createTypedArray(
        totalVertices,
        indexBufferLength,
      );
      if (outIdx32) {
        indexBuffer.set(new Uint32Array(buf, outIdxPtr, indexBufferLength));
      } else {
        indexBuffer.set(new Uint16Array(buf, outIdxPtr, indexBufferLength));
      }

      const sliceSortedEdge = (origEdge, edgeOff, len) => {
        if (len === 0) {
          if (Array.isArray(origEdge)) {
            return [];
          }
          const EmptyCtor = origEdge.constructor;
          return new EmptyCtor(0);
        }
        const rawSorted = new Uint32Array(buf, outEdgesPtr + edgeOff * 4, len);
        if (Array.isArray(origEdge)) {
          return Array.from(rawSorted);
        }
        const EdgeCtor = origEdge.constructor;
        const outEdge = new EdgeCtor(len);
        outEdge.set(rawSorted);
        return outEdge;
      };

      let eCur = 0;
      const westIndicesSouthToNorth = sliceSortedEdge(westIn, eCur, westLen);
      eCur += westLen;
      const southIndicesEastToWest = sliceSortedEdge(southIn, eCur, southLen);
      eCur += southLen;
      const eastIndicesNorthToSouth = sliceSortedEdge(eastIn, eCur, eastLen);
      eCur += eastLen;
      const northIndicesWestToEast = sliceSortedEdge(northIn, eCur, northLen);

      if (Array.isArray(transferableObjects)) {
        transferableObjects.push(vertexBuffer.buffer, indexBuffer.buffer);
      }

      this._lastWasmUsed = true;
      return {
        vertices: vertexBuffer.buffer,
        indices: indexBuffer.buffer,
        westIndicesSouthToNorth,
        southIndicesEastToWest,
        eastIndicesNorthToSouth,
        northIndicesWestToEast,
        vertexStride,
        center,
        minimumHeight: parameters.minimumHeight,
        maximumHeight: parameters.maximumHeight,
        occludeePointInScaledSpace,
        encoding,
        indexCountWithoutSkirts: indexCount,
      };
    } catch (e) {
      console.warn(
        "[CesiumJS:WASM:qmesh] tessellateMesh failed, using JS fallback:",
        e.message,
      );
      this._lastWasmUsed = false;
      return null;
    }
  }

  /**
   * Releases WASM arena resources owned by this bridge.
   */
  destroy() {
    if (this._isDestroyed) {
      return;
    }
    const wasm = getCesiumWasm();
    if (wasm) {
      freeSlot(wasm, WasmArenaSlot.QUANTIZED_MESH);
      freeSlot(wasm, WasmArenaSlot.TERRAIN_HEIGHT_GRID);
    }
    this._isDestroyed = true;
  }
}

function zigzagDecode(val) {
  return (val >> 1) ^ -(val & 1);
}

let _sharedQMeshBridge = null;

function getSharedWasmQuantizedMeshBridge() {
  if (_sharedQMeshBridge === null || _sharedQMeshBridge._isDestroyed) {
    _sharedQMeshBridge = new WasmQuantizedMeshBridge();
  }
  return _sharedQMeshBridge;
}

QuantizedMeshTerrainData._wasmHeightGridBuilder = (u, v, indices) =>
  getSharedWasmQuantizedMeshBridge().buildHeightGrid16x16(u, v, indices);
QuantizedMeshTerrainData._wasmHeightGridBatchQuery = (
  u,
  v,
  h,
  indices,
  grid,
  minH,
  maxH,
  queryUvPairs,
) =>
  getSharedWasmQuantizedMeshBridge().queryHeightGridBatch(
    u,
    v,
    h,
    indices,
    grid,
    minH,
    maxH,
    queryUvPairs,
  );

export { WasmQuantizedMeshBridge, getSharedWasmQuantizedMeshBridge };
export default WasmQuantizedMeshBridge;
