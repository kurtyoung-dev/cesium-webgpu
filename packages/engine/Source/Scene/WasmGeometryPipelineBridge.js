import {
  ComponentDatatype,
  defined,
  Geometry,
  GeometryAttribute,
  GeometryPipeline,
  IndexDatatype,
  PrimitiveType,
} from "@cesium/core";
import { WasmArenaSlot, allocFromSlot, freeSlot } from "./WasmArenaSlots.js";
import {
  align16,
  getCesiumWasm,
  getCesiumWasmMemory,
  isCesiumWasmAccelerationEnabled,
  isCesiumWasmReady,
  isCesiumWasmRelaxedSimdActive,
  isCesiumWasmSimdActive,
  loadCesiumWasm,
} from "./WasmLoader.js";

const ERR_SENTINEL = 0xffffffff;

/**
 * Bridge for WASM-accelerated `GeometryPipeline` / `PrimitivePipeline` operations:
 * - `reorderForPostVertexCache` (`Tipsify` Sander-Nehab-Barczak CSR implementation)
 * - `reorderForPreVertexCache` (linear vertex remap)
 * - `compressVertices` (oct-encoded normal/tangent/bitangent + 12-bit UV packing)
 *
 * @private
 */
class WasmGeometryPipelineBridge {
  constructor() {
    this._arenaSlot = WasmArenaSlot.GEOMETRY_PIPELINE;
    this._threshold = 96;
    this._normalThreshold = 1024;
    this._lastWasmUsed = false;
    this._tipsifyCount = 0;
    this._preCacheCount = 0;
    this._compressCount = 0;
    this._normalsCount = 0;
    this._snormPackCount = 0;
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
    return loadCesiumWasm("geom-pipeline", glueUrlOverride);
  }

  /**
   * Optimize triangle indices for the post-transform vertex cache via WASM `Tipsify`,
   * falling back to `GeometryPipeline.reorderForPostVertexCache`.
   *
   * @param {Geometry} geometry
   * @param {number} [cacheCapacity=24]
   * @returns {Geometry}
   */
  reorderForPostVertexCache(geometry, cacheCapacity = 24) {
    this._tipsifyCount++;
    const indices = geometry?.indices;
    if (
      !defined(geometry) ||
      geometry.primitiveType !== PrimitiveType.TRIANGLES ||
      !defined(indices) ||
      indices.length < 3
    ) {
      this._lastWasmUsed = false;
      return GeometryPipeline.reorderForPostVertexCache(
        geometry,
        cacheCapacity,
      );
    }

    const indexCount = indices.length;
    if (
      this.wasmReady &&
      indexCount >= this._threshold &&
      indexCount % 3 === 0 &&
      cacheCapacity >= 3
    ) {
      const wasm = getCesiumWasm();
      if (defined(wasm) && typeof wasm.tipsify_indices === "function") {
        const vertexCount = Geometry.computeNumberOfVertices(geometry);
        const sliceBytes = align16(indexCount * 4);
        const ptr = allocFromSlot(wasm, this._arenaSlot, sliceBytes * 2);
        if (ptr !== 0) {
          try {
            const mem = getCesiumWasmMemory();
            if (defined(mem)) {
              const inPtr = ptr;
              const outPtr = ptr + sliceBytes;
              new Uint32Array(mem.buffer, inPtr, indexCount).set(indices);
              const written =
                wasm.tipsify_indices(
                  inPtr,
                  indexCount,
                  vertexCount,
                  cacheCapacity,
                  outPtr,
                ) >>> 0;
              if (written === indexCount) {
                const outArr = IndexDatatype.createTypedArray(
                  vertexCount,
                  indexCount,
                );
                outArr.set(
                  new Uint32Array(
                    getCesiumWasmMemory().buffer,
                    outPtr,
                    indexCount,
                  ),
                );
                geometry.indices = outArr;
                this._lastWasmUsed = true;
                return geometry;
              }
            }
          } catch {
            // Fall through to JS Tipsify
          }
        }
      }
    } else if (!this._isDestroyed && !isCesiumWasmReady()) {
      void this.loadWasm();
    }

    this._lastWasmUsed = false;
    return GeometryPipeline.reorderForPostVertexCache(geometry, cacheCapacity);
  }

  /**
   * Reorder indices and attributes for the pre-vertex-shader cache via WASM,
   * falling back to `GeometryPipeline.reorderForPreVertexCache`.
   *
   * @param {Geometry} geometry
   * @returns {Geometry}
   */
  reorderForPreVertexCache(geometry) {
    this._preCacheCount++;
    const indices = geometry?.indices;
    if (!defined(geometry) || !defined(indices) || indices.length === 0) {
      this._lastWasmUsed = false;
      return GeometryPipeline.reorderForPreVertexCache(geometry);
    }

    const indexCount = indices.length;
    const vertexCount = Geometry.computeNumberOfVertices(geometry);
    if (this.wasmReady && indexCount >= this._threshold && vertexCount > 0) {
      const wasm = getCesiumWasm();
      if (
        defined(wasm) &&
        typeof wasm.reorder_pre_vertex_cache === "function"
      ) {
        const idxBytes = align16(indexCount * 4);
        const mapBytes = align16(vertexCount * 4);
        const ptr = allocFromSlot(
          wasm,
          this._arenaSlot,
          idxBytes * 2 + mapBytes,
        );
        if (ptr !== 0) {
          try {
            const mem = getCesiumWasmMemory();
            if (defined(mem)) {
              const inPtr = ptr;
              const outIdxPtr = inPtr + idxBytes;
              const mapPtr = outIdxPtr + idxBytes;
              new Uint32Array(mem.buffer, inPtr, indexCount).set(indices);
              const nextIndex =
                wasm.reorder_pre_vertex_cache(
                  inPtr,
                  indexCount,
                  vertexCount,
                  outIdxPtr,
                  mapPtr,
                ) >>> 0;
              if (nextIndex !== ERR_SENTINEL && nextIndex <= vertexCount) {
                const buf = getCesiumWasmMemory().buffer;
                const indicesOut = IndexDatatype.createTypedArray(
                  vertexCount,
                  indexCount,
                );
                indicesOut.set(new Uint32Array(buf, outIdxPtr, indexCount));
                const oldToNew = new Int32Array(vertexCount);
                oldToNew.set(new Int32Array(buf, mapPtr, vertexCount));

                geometry.indices = indicesOut;
                const attributes = geometry.attributes;
                for (const property in attributes) {
                  if (
                    Object.hasOwn(attributes, property) &&
                    defined(attributes[property]) &&
                    defined(attributes[property].values)
                  ) {
                    const attribute = attributes[property];
                    const elementsIn = attribute.values;
                    const numComponents = attribute.componentsPerAttribute;
                    const elementsOut = ComponentDatatype.createTypedArray(
                      attribute.componentDatatype,
                      nextIndex * numComponents,
                    );
                    for (let v = 0; v < vertexCount; v++) {
                      const mapped = oldToNew[v];
                      if (mapped !== -1) {
                        const srcBase = v * numComponents;
                        const dstBase = mapped * numComponents;
                        for (let c = 0; c < numComponents; c++) {
                          elementsOut[dstBase + c] = elementsIn[srcBase + c];
                        }
                      }
                    }
                    attribute.values = elementsOut;
                  }
                }
                this._lastWasmUsed = true;
                return geometry;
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
    return GeometryPipeline.reorderForPreVertexCache(geometry);
  }

  /**
   * Compress normal/tangent/bitangent and `st` attributes into `compressedAttributes`
   * via WASM, preserving `_compressedAttributesMeta` for WebGPU decoding.
   *
   * @param {Geometry} geometry
   * @returns {Geometry}
   */
  compressVertices(geometry) {
    this._compressCount++;
    if (!defined(geometry) || defined(geometry.attributes.extrudeDirection)) {
      this._lastWasmUsed = false;
      return GeometryPipeline.compressVertices(geometry);
    }

    const attrs = geometry.attributes;
    const normalAttr = attrs.normal;
    const stAttr = attrs.st;
    const tangentAttr = attrs.tangent;
    const bitangentAttr = attrs.bitangent;
    const hasNormal =
      defined(normalAttr) && normalAttr.values instanceof Float32Array;
    const hasSt = defined(stAttr) && stAttr.values instanceof Float32Array;
    if (!hasNormal && !hasSt) {
      this._lastWasmUsed = false;
      return GeometryPipeline.compressVertices(geometry);
    }
    const hasTangent = defined(tangentAttr);
    const hasBitangent = defined(bitangentAttr);
    if (
      (hasTangent && !(tangentAttr.values instanceof Float32Array)) ||
      (hasBitangent && !(bitangentAttr.values instanceof Float32Array))
    ) {
      this._lastWasmUsed = false;
      return GeometryPipeline.compressVertices(geometry);
    }

    const vertexCount = hasNormal
      ? Math.floor(normalAttr.values.length / 3)
      : Math.floor(stAttr.values.length / 2);

    if (this.wasmReady && vertexCount >= this._threshold) {
      const wasm = getCesiumWasm();
      if (defined(wasm) && typeof wasm.compress_normals_and_st === "function") {
        const numCompressedComponents =
          hasNormal && hasTangent && hasBitangent
            ? (hasSt ? 1 : 0) + 2
            : (hasSt ? 1 : 0) +
              (hasNormal ? 1 : 0) +
              (hasTangent ? 1 : 0) +
              (hasBitangent ? 1 : 0);
        const nBytes = hasNormal ? align16(vertexCount * 12) : 0;
        const stBytes = hasSt ? align16(vertexCount * 8) : 0;
        const tBytes = hasTangent ? align16(vertexCount * 12) : 0;
        const bBytes = hasBitangent ? align16(vertexCount * 12) : 0;
        const outFloats = vertexCount * numCompressedComponents;
        const outBytes = align16(outFloats * 4);
        const totalBytes = nBytes + stBytes + tBytes + bBytes + outBytes;

        const ptr = allocFromSlot(wasm, this._arenaSlot, totalBytes);
        if (ptr !== 0) {
          try {
            const mem = getCesiumWasmMemory();
            if (defined(mem)) {
              let cur = ptr;
              const nPtr = hasNormal ? cur : 0;
              if (hasNormal) {
                new Float32Array(mem.buffer, nPtr, vertexCount * 3).set(
                  normalAttr.values.subarray(0, vertexCount * 3),
                );
                cur += nBytes;
              }
              const stPtr = hasSt ? cur : 0;
              if (hasSt) {
                new Float32Array(mem.buffer, stPtr, vertexCount * 2).set(
                  stAttr.values.subarray(0, vertexCount * 2),
                );
                cur += stBytes;
              }
              const tPtr = hasTangent ? cur : 0;
              if (hasTangent) {
                new Float32Array(mem.buffer, tPtr, vertexCount * 3).set(
                  tangentAttr.values.subarray(0, vertexCount * 3),
                );
                cur += tBytes;
              }
              const bPtr = hasBitangent ? cur : 0;
              if (hasBitangent) {
                new Float32Array(mem.buffer, bPtr, vertexCount * 3).set(
                  bitangentAttr.values.subarray(0, vertexCount * 3),
                );
                cur += bBytes;
              }
              const outPtr = cur;
              const flags =
                (hasNormal ? 1 : 0) |
                (hasSt ? 2 : 0) |
                (hasTangent ? 4 : 0) |
                (hasBitangent ? 8 : 0);

              const written =
                wasm.compress_normals_and_st(
                  nPtr,
                  stPtr,
                  tPtr,
                  bPtr,
                  vertexCount,
                  flags,
                  outPtr,
                ) >>> 0;
              if (written === outFloats) {
                const compressedValues = new Float32Array(outFloats);
                compressedValues.set(
                  new Float32Array(
                    getCesiumWasmMemory().buffer,
                    outPtr,
                    outFloats,
                  ),
                );
                geometry._compressedAttributesMeta = {
                  hasNormal,
                  hasSt,
                  hasTangent,
                  hasBitangent,
                  isExtrude: false,
                };
                attrs.compressedAttributes = new GeometryAttribute({
                  componentDatatype: ComponentDatatype.FLOAT,
                  componentsPerAttribute: numCompressedComponents,
                  values: compressedValues,
                });
                if (hasNormal) {
                  delete attrs.normal;
                }
                if (hasSt) {
                  delete attrs.st;
                }
                if (hasBitangent) {
                  delete attrs.bitangent;
                }
                if (hasTangent) {
                  delete attrs.tangent;
                }
                this._lastWasmUsed = true;
                return geometry;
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
    return GeometryPipeline.compressVertices(geometry);
  }

  /**
   * Compute smooth area-weighted f64 vertex normals into `outNormals`
   * (`Float32Array` of length `>= vertexCount * 3`) via WASM, returning
   * `true` when WASM handled the batch or `false` so callers run JS fallback.
   *
   * @param {ArrayLike<number>} positions Interleaved xyz vertex positions.
   * @param {ArrayLike<number>} indices Triangle indices (`length % 3 === 0`).
   * @param {Float32Array} outNormals Destination buffer (`vertexCount * 3` floats).
   * @returns {boolean} True when WASM wrote `outNormals`.
   */
  computeNormals(positions, indices, outNormals) {
    this._normalsCount++;
    const vertexCount = Math.floor((positions?.length ?? 0) / 3);
    const indexCount = indices?.length ?? 0;
    if (
      vertexCount < this._normalThreshold ||
      indexCount < 3 ||
      indexCount % 3 !== 0 ||
      !(outNormals instanceof Float32Array) ||
      outNormals.length < vertexCount * 3
    ) {
      this._lastWasmUsed = false;
      return false;
    }

    if (this.wasmReady) {
      const wasm = getCesiumWasm();
      if (
        defined(wasm) &&
        typeof wasm.compute_vertex_normals_f64 === "function"
      ) {
        const posBytes = align16(vertexCount * 3 * 8);
        const idxBytes = align16(indexCount * 4);
        const outBytes = align16(vertexCount * 3 * 4);
        const ptr = allocFromSlot(
          wasm,
          this._arenaSlot,
          posBytes + idxBytes + outBytes,
        );
        if (ptr !== 0) {
          try {
            const mem = getCesiumWasmMemory();
            if (defined(mem)) {
              const posPtr = ptr;
              const idxPtr = ptr + posBytes;
              const outPtr = idxPtr + idxBytes;
              const posView = new Float64Array(
                mem.buffer,
                posPtr,
                vertexCount * 3,
              );
              if (positions instanceof Float64Array) {
                posView.set(positions.subarray(0, vertexCount * 3));
              } else {
                for (let i = 0; i < vertexCount * 3; i++) {
                  posView[i] = positions[i];
                }
              }
              new Uint32Array(mem.buffer, idxPtr, indexCount).set(indices);
              const written =
                wasm.compute_vertex_normals_f64(
                  posPtr,
                  vertexCount,
                  idxPtr,
                  indexCount,
                  outPtr,
                ) >>> 0;
              if (written === vertexCount) {
                const refreshed = getCesiumWasmMemory();
                outNormals.set(
                  new Float32Array(refreshed.buffer, outPtr, vertexCount * 3),
                );
                this._lastWasmUsed = true;
                return true;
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
    return false;
  }

  /**
   * Pack `float32x3` normals (`components === 3`) or `float32x4` tangents
   * (`components === 4`) into `snorm10-10-10-2` `Uint32Array` words via WASM.
   *
   * @param {ArrayLike<number>} src Tightly packed f32 normal or tangent values.
   * @param {number} components 3 for normals, 4 for tangents.
   * @param {Uint32Array} outWords Destination packed words (`>= vertexCount`).
   * @returns {boolean} True when WASM wrote `outWords`.
   */
  packSnorm1010102(src, components, outWords) {
    this._snormPackCount++;
    if (
      (components !== 3 && components !== 4) ||
      !(outWords instanceof Uint32Array)
    ) {
      this._lastWasmUsed = false;
      return false;
    }
    const vertexCount = Math.floor((src?.length ?? 0) / components);
    if (vertexCount < this._normalThreshold || outWords.length < vertexCount) {
      this._lastWasmUsed = false;
      return false;
    }

    if (this.wasmReady) {
      const wasm = getCesiumWasm();
      if (
        defined(wasm) &&
        typeof wasm.pack_snorm_10_10_10_2_batch === "function"
      ) {
        const srcCount = vertexCount * components;
        const srcBytes = align16(srcCount * 4);
        const outBytes = align16(vertexCount * 4);
        const ptr = allocFromSlot(wasm, this._arenaSlot, srcBytes + outBytes);
        if (ptr !== 0) {
          try {
            const mem = getCesiumWasmMemory();
            if (defined(mem)) {
              const srcPtr = ptr;
              const outPtr = ptr + srcBytes;
              const srcView = new Float32Array(mem.buffer, srcPtr, srcCount);
              if (src instanceof Float32Array) {
                srcView.set(src.subarray(0, srcCount));
              } else {
                for (let i = 0; i < srcCount; i++) {
                  srcView[i] = src[i];
                }
              }
              const written =
                wasm.pack_snorm_10_10_10_2_batch(
                  srcPtr,
                  vertexCount,
                  components,
                  outPtr,
                ) >>> 0;
              if (written === vertexCount && written !== ERR_SENTINEL) {
                const refreshed = getCesiumWasmMemory();
                outWords.set(
                  new Uint32Array(refreshed.buffer, outPtr, vertexCount),
                );
                this._lastWasmUsed = true;
                return true;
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
    return false;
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
      tipsifyCount: this._tipsifyCount,
      preCacheCount: this._preCacheCount,
      compressCount: this._compressCount,
      normalsCount: this._normalsCount,
      snormPackCount: this._snormPackCount,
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

let _sharedGeometryPipelineBridge;
GeometryPipeline._wasmComputeNormals = function (
  positions,
  indices,
  outNormals,
) {
  if (!isCesiumWasmAccelerationEnabled()) {
    return false;
  }
  if (
    !defined(_sharedGeometryPipelineBridge) ||
    _sharedGeometryPipelineBridge.isDestroyed()
  ) {
    _sharedGeometryPipelineBridge = new WasmGeometryPipelineBridge();
  }
  return _sharedGeometryPipelineBridge.computeNormals(
    positions,
    indices,
    outNormals,
  );
};

export default WasmGeometryPipelineBridge;
