import {
  Cartesian3,
  defined,
  Intersections2D,
  Math as CesiumMath,
} from "@cesium/core";

const GRID_DIM = 16;
const NUM_CELLS = 256;
const MAX_SHORT = 32767.0;
const barycentricScratch = new Cartesian3();

/**
 * Build a 16x16 CSR spatial acceleration grid (`cellOffsets` of length 257 + `triList`)
 * over quantized-mesh `(u, v)` coordinates in `[0..32767]` and triangle `indices`.
 *
 * @param {Uint16Array} uValues
 * @param {Uint16Array} vValues
 * @param {Uint16Array|Uint32Array} indices
 * @returns {{cellOffsets: Uint32Array, triList: Uint32Array, usedWasm: boolean}}
 * @private
 */
function buildHeightGrid16x16JS(uValues, vValues, indices) {
  const nVerts = uValues.length;
  const nTris = Math.floor(indices.length / 3);
  const counts = new Uint32Array(NUM_CELLS);
  for (let t = 0; t < nTris; t++) {
    const i0 = indices[t * 3];
    const i1 = indices[t * 3 + 1];
    const i2 = indices[t * 3 + 2];
    if (i0 >= nVerts || i1 >= nVerts || i2 >= nVerts) {
      continue;
    }
    const cx0 = Math.min(
      15,
      (Math.min(uValues[i0], uValues[i1], uValues[i2]) * GRID_DIM) >> 15,
    );
    const cx1 = Math.min(
      15,
      (Math.max(uValues[i0], uValues[i1], uValues[i2]) * GRID_DIM) >> 15,
    );
    const cy0 = Math.min(
      15,
      (Math.min(vValues[i0], vValues[i1], vValues[i2]) * GRID_DIM) >> 15,
    );
    const cy1 = Math.min(
      15,
      (Math.max(vValues[i0], vValues[i1], vValues[i2]) * GRID_DIM) >> 15,
    );
    for (let cy = cy0; cy <= cy1; cy++) {
      const row = cy * GRID_DIM;
      for (let cx = cx0; cx <= cx1; cx++) {
        counts[row + cx]++;
      }
    }
  }

  const cellOffsets = new Uint32Array(NUM_CELLS + 1);
  for (let c = 0; c < NUM_CELLS; c++) {
    cellOffsets[c + 1] = cellOffsets[c] + counts[c];
  }
  const triList = new Uint32Array(cellOffsets[NUM_CELLS]);
  const cursors = new Uint32Array(cellOffsets.subarray(0, NUM_CELLS));

  for (let t = 0; t < nTris; t++) {
    const i0 = indices[t * 3];
    const i1 = indices[t * 3 + 1];
    const i2 = indices[t * 3 + 2];
    if (i0 >= nVerts || i1 >= nVerts || i2 >= nVerts) {
      continue;
    }
    const cx0 = Math.min(
      15,
      (Math.min(uValues[i0], uValues[i1], uValues[i2]) * GRID_DIM) >> 15,
    );
    const cx1 = Math.min(
      15,
      (Math.max(uValues[i0], uValues[i1], uValues[i2]) * GRID_DIM) >> 15,
    );
    const cy0 = Math.min(
      15,
      (Math.min(vValues[i0], vValues[i1], vValues[i2]) * GRID_DIM) >> 15,
    );
    const cy1 = Math.min(
      15,
      (Math.max(vValues[i0], vValues[i1], vValues[i2]) * GRID_DIM) >> 15,
    );
    for (let cy = cy0; cy <= cy1; cy++) {
      const row = cy * GRID_DIM;
      for (let cx = cx0; cx <= cx1; cx++) {
        const cell = row + cx;
        triList[cursors[cell]++] = t;
      }
    }
  }

  return { cellOffsets, triList, usedWasm: false };
}

/**
 * Evaluate exact barycentric height at quantized `(u, v)` using a 16x16 CSR grid.
 * Returns `undefined` when outside all triangles.
 *
 * @private
 */
function interpolateGridHeight(
  uValues,
  vValues,
  heightValues,
  indices,
  grid,
  minimumHeight,
  maximumHeight,
  u,
  v,
) {
  const cx = u > 0 ? Math.min(15, Math.floor((u * GRID_DIM) / 32768)) : 0;
  const cy = v > 0 ? Math.min(15, Math.floor((v * GRID_DIM) / 32768)) : 0;
  const cell = cy * GRID_DIM + cx;
  const start = grid.cellOffsets[cell];
  const end = grid.cellOffsets[cell + 1];

  for (let k = start; k < end; k++) {
    const base = grid.triList[k] * 3;
    const i0 = indices[base];
    const i1 = indices[base + 1];
    const i2 = indices[base + 2];
    const u0 = uValues[i0];
    const u1 = uValues[i1];
    const u2 = uValues[i2];
    const v0 = vValues[i0];
    const v1 = vValues[i1];
    const v2 = vValues[i2];
    if (
      u < Math.min(u0, u1, u2) ||
      u > Math.max(u0, u1, u2) ||
      v < Math.min(v0, v1, v2) ||
      v > Math.max(v0, v1, v2)
    ) {
      continue;
    }
    const b = Intersections2D.computeBarycentricCoordinates(
      u,
      v,
      u0,
      v0,
      u1,
      v1,
      u2,
      v2,
      barycentricScratch,
    );
    if (b.x >= -1e-15 && b.y >= -1e-15 && b.z >= -1e-15) {
      const qh =
        b.x * heightValues[i0] +
        b.y * heightValues[i1] +
        b.z * heightValues[i2];
      return CesiumMath.lerp(minimumHeight, maximumHeight, qh / MAX_SHORT);
    }
  }
  return undefined;
}

/**
 * Evaluate a batch of `(u, v)` pairs in JS using a 16x16 CSR grid (`NaN` when outside).
 *
 * @private
 */
function queryHeightGridBatchJS(
  uValues,
  vValues,
  heightValues,
  indices,
  grid,
  minimumHeight,
  maximumHeight,
  queryUvPairs,
) {
  const queryCount = Math.floor(queryUvPairs.length / 2);
  const out = new Float64Array(queryCount);
  for (let q = 0; q < queryCount; q++) {
    const h = interpolateGridHeight(
      uValues,
      vValues,
      heightValues,
      indices,
      grid,
      minimumHeight,
      maximumHeight,
      queryUvPairs[q * 2],
      queryUvPairs[q * 2 + 1],
    );
    out[q] = defined(h) ? h : Number.NaN;
  }
  return out;
}

/**
 * Lazily construct or upgrade `terrainData._heightGrid16x16` when `indices.length >= 192`.
 *
 * @private
 */
function ensureTerrainHeightGrid16x16(terrainData, wasmBuilder) {
  const indices = terrainData._indices;
  if (!defined(indices) || indices.length < 192) {
    return undefined;
  }
  const existing = terrainData._heightGrid16x16;
  if (defined(existing) && existing.usedWasm) {
    return existing;
  }
  const uBuffer = terrainData._uValues;
  const vBuffer = terrainData._vValues;
  if (typeof wasmBuilder === "function") {
    const built = wasmBuilder(uBuffer, vBuffer, indices);
    if (defined(built)) {
      terrainData._heightGrid16x16 = built;
      return built;
    }
  }
  if (defined(existing)) {
    return existing;
  }
  const jsGrid = buildHeightGrid16x16JS(uBuffer, vBuffer, indices);
  terrainData._heightGrid16x16 = jsGrid;
  return jsGrid;
}

const QuantizedMeshHeightGrid = Object.freeze({
  buildHeightGrid16x16JS,
  ensureTerrainHeightGrid16x16,
  interpolateGridHeight,
  queryHeightGridBatchJS,
});

export {
  buildHeightGrid16x16JS,
  ensureTerrainHeightGrid16x16,
  interpolateGridHeight,
  queryHeightGridBatchJS,
};
export default QuantizedMeshHeightGrid;
