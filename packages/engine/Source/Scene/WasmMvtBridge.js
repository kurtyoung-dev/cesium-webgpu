import {
  Cartesian3,
  defined,
  Ellipsoid,
  PolygonPipeline,
  WindingOrder,
} from "@cesium/core";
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

const ERR_SENTINEL = 0xffffffff;

function zigzag32(n) {
  return (n >>> 1) ^ -(n & 1);
}

/**
 * Bridge for WASM-accelerated Mapbox Vector Tile (MVT) varint/command decoding,
 * polygon earcut triangulation, and Web Mercator tile-local-to-ECEF-RTC projection.
 *
 * @private
 */
class WasmMvtBridge {
  constructor() {
    this._arenaSlot = WasmArenaSlot.MVT;
    this._threshold = 32;
    this._lastWasmUsed = false;
    this._varintDecodeCount = 0;
    this._commandDecodeCount = 0;
    this._earcutCount = 0;
    this._projectCount = 0;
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
    return loadCesiumWasm("mvt", glueUrlOverride);
  }

  /**
   * Decode a packed protobuf uint32 varint byte slice into a `Uint32Array`.
   * Returns `undefined` if input is malformed so the caller's error handling runs.
   *
   * @param {Uint8Array} bytes
   * @param {number} [start=0]
   * @param {number} [end=bytes.length]
   * @returns {Uint32Array|undefined}
   */
  decodePackedVarints32(bytes, start = 0, end = bytes.length) {
    const byteLen = end - start;
    this._varintDecodeCount++;
    if (byteLen <= 0) {
      this._lastWasmUsed = false;
      return new Uint32Array(0);
    }

    if (this.wasmReady && byteLen >= this._threshold) {
      const wasm = getCesiumWasm();
      if (defined(wasm) && typeof wasm.mvt_decode_varints === "function") {
        const inBytes = align16(byteLen);
        const outBytes = align16(byteLen * 4);
        const ptr = allocFromSlot(wasm, this._arenaSlot, inBytes + outBytes);
        if (ptr !== 0) {
          try {
            const mem = getCesiumWasmMemory();
            if (defined(mem)) {
              const inPtr = ptr;
              const outPtr = ptr + inBytes;
              new Uint8Array(mem.buffer, inPtr, byteLen).set(
                bytes.subarray(start, end),
              );
              const count =
                wasm.mvt_decode_varints(inPtr, byteLen, outPtr, byteLen) >>> 0;
              if (count !== ERR_SENTINEL) {
                this._lastWasmUsed = true;
                const out = new Uint32Array(count);
                out.set(
                  new Uint32Array(getCesiumWasmMemory().buffer, outPtr, count),
                );
                return out;
              }
            }
          } catch {
            // Fall through to JS decoder
          }
        }
      }
    } else if (!this._isDestroyed && !isCesiumWasmReady()) {
      void this.loadWasm();
    }

    this._lastWasmUsed = false;
    return this._decodePackedVarints32JS(bytes, start, end);
  }

  /** @private */
  _decodePackedVarints32JS(bytes, start, end) {
    const out = new Uint32Array(end - start);
    let count = 0;
    let pos = start;
    while (pos < end) {
      let acc = 0n;
      let shift = 0n;
      let ok = false;
      for (let b = 0; b < 5; b++) {
        if (pos >= end) {
          return undefined;
        }
        const byte = bytes[pos++];
        acc |= BigInt(byte & 0x7f) << shift;
        if ((byte & 0x80) === 0) {
          ok = true;
          break;
        }
        shift += 7n;
      }
      if (!ok || acc > 0xffffffffn) {
        return undefined;
      }
      out[count++] = Number(acc);
    }
    return out.subarray(0, count);
  }

  /**
   * Decode MVT geometry commands (`1=Point`, `2=LineString`, `3=Polygon`) into
   * `{ x, y }` coordinate arrays matching `decodeMVT.js`.
   *
   * @param {number} geomType
   * @param {Uint32Array|number[]} cmds
   * @returns {Array}
   */
  decodeGeometryCommands(geomType, cmds) {
    const cmdLen = cmds.length;
    this._commandDecodeCount++;
    if (cmdLen === 0 || geomType < 1 || geomType > 3) {
      this._lastWasmUsed = false;
      return [];
    }

    if (this.wasmReady && cmdLen >= this._threshold) {
      const wasm = getCesiumWasm();
      if (
        defined(wasm) &&
        typeof wasm.mvt_decode_geometry_commands === "function"
      ) {
        const maxPts = cmdLen + 16;
        const maxParts = Math.max(16, (cmdLen >> 1) + 4);
        const cmdBytes = align16(cmdLen * 4);
        const xyBytes = align16(maxPts * 8);
        const partBytes = align16(maxParts * 4);
        const countsBytes = 16;
        const ptr = allocFromSlot(
          wasm,
          this._arenaSlot,
          cmdBytes + xyBytes + partBytes + countsBytes,
        );
        if (ptr !== 0) {
          try {
            const mem = getCesiumWasmMemory();
            if (defined(mem)) {
              const cmdPtr = ptr;
              const xyPtr = cmdPtr + cmdBytes;
              const partPtr = xyPtr + xyBytes;
              const countsPtr = partPtr + partBytes;
              new Uint32Array(mem.buffer, cmdPtr, cmdLen).set(cmds);
              const status =
                wasm.mvt_decode_geometry_commands(
                  cmdPtr,
                  cmdLen,
                  geomType,
                  xyPtr,
                  maxPts,
                  partPtr,
                  maxParts,
                  countsPtr,
                ) >>> 0;
              if (status !== ERR_SENTINEL) {
                const buf = getCesiumWasmMemory().buffer;
                const counts = new Uint32Array(buf, countsPtr, 2);
                const ptCount = counts[0];
                const partCount = counts[1];
                const xyView = new Int32Array(buf, xyPtr, ptCount * 2);
                const partEnds = new Uint32Array(buf, partPtr, partCount);
                this._lastWasmUsed = true;
                if (geomType === 1) {
                  const pts = new Array(ptCount);
                  for (let i = 0; i < ptCount; i++) {
                    pts[i] = { x: xyView[i * 2], y: xyView[i * 2 + 1] };
                  }
                  return pts;
                }
                const parts = new Array(partCount);
                let pStart = 0;
                for (let p = 0; p < partCount; p++) {
                  const pEnd = partEnds[p];
                  const ring = new Array(pEnd - pStart);
                  for (let k = pStart; k < pEnd; k++) {
                    ring[k - pStart] = {
                      x: xyView[k * 2],
                      y: xyView[k * 2 + 1],
                    };
                  }
                  parts[p] = ring;
                  pStart = pEnd;
                }
                return parts;
              }
            }
          } catch {
            // Fall through to JS
          }
        }
      }
    } else if (!this._isDestroyed && !isCesiumWasmReady()) {
      void this.loadWasm();
    }

    this._lastWasmUsed = false;
    return this._decodeGeometryCommandsJS(geomType, cmds);
  }

  /** @private */
  _decodeGeometryCommandsJS(geomType, cmds) {
    let i = 0;
    let x = 0;
    let y = 0;
    if (geomType === 1) {
      const points = [];
      while (i < cmds.length) {
        const cmd = cmds[i++];
        const cmdId = cmd & 0x7;
        const count = cmd >> 3;
        if (cmdId === 1) {
          for (let c = 0; c < count; c++) {
            x += zigzag32(cmds[i++]);
            y += zigzag32(cmds[i++]);
            points.push({ x, y });
          }
        }
      }
      return points;
    }
    if (geomType === 2) {
      const lines = [];
      let current = null;
      while (i < cmds.length) {
        const cmd = cmds[i++];
        const cmdId = cmd & 0x7;
        const count = cmd >> 3;
        if (cmdId === 1) {
          if (current !== null) {
            lines.push(current);
          }
          current = [];
          x += zigzag32(cmds[i++]);
          y += zigzag32(cmds[i++]);
          current.push({ x, y });
        } else if (cmdId === 2 && current !== null) {
          for (let c = 0; c < count; c++) {
            x += zigzag32(cmds[i++]);
            y += zigzag32(cmds[i++]);
            current.push({ x, y });
          }
        }
      }
      if (current !== null) {
        lines.push(current);
      }
      return lines;
    }
    const rings = [];
    let current = null;
    while (i < cmds.length) {
      const cmd = cmds[i++];
      const cmdId = cmd & 0x7;
      const count = cmd >> 3;
      if (cmdId === 1) {
        if (current !== null) {
          rings.push(current);
        }
        current = [];
        x += zigzag32(cmds[i++]);
        y += zigzag32(cmds[i++]);
        current.push({ x, y });
      } else if (cmdId === 2 && current !== null) {
        for (let c = 0; c < count; c++) {
          x += zigzag32(cmds[i++]);
          y += zigzag32(cmds[i++]);
          current.push({ x, y });
        }
      } else if (cmdId === 7) {
        if (current !== null && current.length > 0) {
          current.push({ x: current[0].x, y: current[0].y });
          rings.push(current);
          current = null;
        }
      }
    }
    if (current !== null) {
      rings.push(current);
    }
    return rings;
  }

  /**
   * Triangulate a 2D polygon (`Float64Array` XY pairs + optional `Uint32Array` hole indices).
   *
   * @param {Float64Array|number[]} xyFlat
   * @param {Uint32Array|number[]} [holeIndices]
   * @returns {Uint32Array}
   */
  triangulatePolygon2D(xyFlat, holeIndices) {
    const vertexCount = Math.floor(xyFlat.length / 2);
    this._earcutCount++;
    if (vertexCount < 3) {
      this._lastWasmUsed = false;
      return new Uint32Array(0);
    }
    const holes = defined(holeIndices) ? holeIndices : [];
    const holeCount = holes.length;

    if (this.wasmReady && vertexCount >= 8) {
      const wasm = getCesiumWasm();
      if (defined(wasm) && typeof wasm.mvt_earcut_polygon === "function") {
        const maxIndices = (vertexCount + holeCount * 2) * 3;
        const xyBytes = align16(vertexCount * 16);
        const holeBytes = align16(Math.max(1, holeCount) * 4);
        const outBytes = align16(maxIndices * 4);
        const ptr = allocFromSlot(
          wasm,
          this._arenaSlot,
          xyBytes + holeBytes + outBytes,
        );
        if (ptr !== 0) {
          try {
            const mem = getCesiumWasmMemory();
            if (defined(mem)) {
              const xyPtr = ptr;
              const holePtr = xyPtr + xyBytes;
              const outPtr = holePtr + holeBytes;
              new Float64Array(mem.buffer, xyPtr, vertexCount * 2).set(xyFlat);
              if (holeCount > 0) {
                new Uint32Array(mem.buffer, holePtr, holeCount).set(holes);
              }
              const idxCount =
                wasm.mvt_earcut_polygon(
                  xyPtr,
                  vertexCount,
                  holeCount > 0 ? holePtr : 0,
                  holeCount,
                  outPtr,
                  maxIndices,
                ) >>> 0;
              if (idxCount !== ERR_SENTINEL && idxCount > 0) {
                this._lastWasmUsed = true;
                const out = new Uint32Array(idxCount);
                out.set(
                  new Uint32Array(
                    getCesiumWasmMemory().buffer,
                    outPtr,
                    idxCount,
                  ),
                );
                return out;
              }
            }
          } catch {
            // Fall back to PolygonPipeline.triangulate
          }
        }
      }
    }

    this._lastWasmUsed = false;
    const pts2 = new Array(vertexCount);
    for (let i = 0; i < vertexCount; i++) {
      pts2[i] = { x: xyFlat[i * 2], y: xyFlat[i * 2 + 1] };
    }
    const tri = PolygonPipeline.triangulate(
      pts2,
      holeCount > 0 ? Array.from(holes) : undefined,
    );
    const out = new Uint32Array(tri.length);
    out.set(tri);
    return out;
  }

  /**
   * Project Web Mercator MVT tile-local integer `(x, y)` pairs directly into
   * tile-center-relative (`RTC`) `Float32Array` ECEF positions.
   *
   * @param {Int32Array} xyPairs
   * @param {number} extent
   * @param {{tileX:number, tileY:number, tileZ:number}} tileCoordinates
   * @param {Cartesian3} origin
   * @param {number} [height=0]
   * @param {Ellipsoid} [ellipsoid=Ellipsoid.WGS84]
   * @returns {Float32Array}
   */
  projectTileCoordsToRTC(
    xyPairs,
    extent,
    tileCoordinates,
    origin,
    height = 0,
    ellipsoid = Ellipsoid.WGS84,
  ) {
    const count = Math.floor(xyPairs.length / 2);
    this._projectCount++;
    if (count === 0) {
      this._lastWasmUsed = false;
      return new Float32Array(0);
    }

    if (this.wasmReady && count >= this._threshold) {
      const wasm = getCesiumWasm();
      if (
        defined(wasm) &&
        typeof wasm.mvt_project_tile_coords_rtc === "function"
      ) {
        const inBytes = align16(count * 8);
        const outBytes = align16(count * 12);
        const ptr = allocFromSlot(wasm, this._arenaSlot, inBytes + outBytes);
        if (ptr !== 0) {
          try {
            const mem = getCesiumWasmMemory();
            if (defined(mem)) {
              const inPtr = ptr;
              const outPtr = ptr + inBytes;
              new Int32Array(mem.buffer, inPtr, count * 2).set(
                xyPairs.subarray(0, count * 2),
              );
              const rsq = ellipsoid.radiiSquared;
              const written =
                wasm.mvt_project_tile_coords_rtc(
                  inPtr,
                  count,
                  extent,
                  tileCoordinates.tileX,
                  tileCoordinates.tileY,
                  tileCoordinates.tileZ,
                  origin.x,
                  origin.y,
                  origin.z,
                  rsq.x,
                  rsq.y,
                  rsq.z,
                  height,
                  outPtr,
                ) >>> 0;
              if (written === count) {
                this._lastWasmUsed = true;
                const out = new Float32Array(count * 3);
                out.set(
                  new Float32Array(
                    getCesiumWasmMemory().buffer,
                    outPtr,
                    count * 3,
                  ),
                );
                return out;
              }
            }
          } catch {
            // Fall through to JS
          }
        }
      }
    }

    this._lastWasmUsed = false;
    const out = new Float32Array(count * 3);
    const tilesAtZoom = Math.pow(2, tileCoordinates.tileZ);
    const scratch = new Cartesian3();
    for (let i = 0; i < count; i++) {
      const tx =
        (tileCoordinates.tileX + xyPairs[i * 2] / extent) / tilesAtZoom;
      const ty =
        (tileCoordinates.tileY + xyPairs[i * 2 + 1] / extent) / tilesAtZoom;
      const lon = tx * Math.PI * 2.0 - Math.PI;
      const lat = Math.atan(Math.sinh(Math.PI * (1.0 - 2.0 * ty)));
      Cartesian3.fromRadians(lon, lat, height, ellipsoid, scratch);
      out[i * 3] = scratch.x - origin.x;
      out[i * 3 + 1] = scratch.y - origin.y;
      out[i * 3 + 2] = scratch.z - origin.z;
    }
    return out;
  }

  freeBuffer() {
    const wasm = getCesiumWasm();
    if (defined(wasm)) {
      freeSlot(wasm, this._arenaSlot);
    }
  }

  free_buffer() {
    this.freeBuffer();
  }

  getDiagnostics() {
    return {
      wasmReady: this.wasmReady,
      simdActive: this.simdActive,
      relaxedSimdActive: this.relaxedSimdActive,
      arenaSlot: this._arenaSlot,
      threshold: this._threshold,
      lastWasmUsed: this._lastWasmUsed,
      varintDecodeCount: this._varintDecodeCount,
      commandDecodeCount: this._commandDecodeCount,
      earcutCount: this._earcutCount,
      projectCount: this._projectCount,
      windingOrderDefault: WindingOrder.COUNTER_CLOCKWISE,
    };
  }

  isDestroyed() {
    return this._isDestroyed;
  }

  destroy() {
    if (this._isDestroyed) {
      return undefined;
    }
    this.freeBuffer();
    this._isDestroyed = true;
    return undefined;
  }
}

export default WasmMvtBridge;
