// EntityClusterGridGPU.wgsl — GPU screen-space bin/count and bounded 3x3
// union-find neighborhood merge for EntityCluster.
//
// Replaces O(N log N) CPU KDBush construction and range queries with a four-pass
// O(N + C) GPU compute pipeline:
//   1. `main` — hashes visible screen-space points into a uniform grid whose
//      cell edge equals `pixelRange`, accumulating atomic per-cell counts and
//      minimum-index representatives.
//   2. `initClusterUnionFind` — initializes disjoint-set parent links for
//      non-empty cells and resets cluster aggregate counters.
//   3. `mergeClusterNeighborhood3x3` — links each non-empty cell to the
//      smallest-id cell in its 3x3 neighborhood whose representative lies within
//      `cellSize`, preventing unbounded transitive chaining across dense grids.
//   4. `compressAndAggregateClusters` — resolves bounded cluster roots and
//      accumulates per-root member counts.
//
// Dispatch: ceil(pointCount / 256) workgroups of 256 threads each.
//
// Coordinate convention: `coords[i]` is the CSS-pixel screen-space position
// of point i (origin top-left, +y down — Cesium's computeScreenSpacePosition
// output). Points the CPU has already rejected (off-screen, occluded, not
// clusterable) are passed with a sentinel x < -1.0e30 and skip binning.

struct ClusterGridParams {
  pointCount: u32,
  gridCols: u32,
  gridRows: u32,
  cellSize: f32,        // pixels per cell == pixelRange
  originX: f32,         // screen-space x of grid cell (0,0) lower edge
  originY: f32,         // screen-space y of grid cell (0,0) lower edge
  _pad0: f32,
  _pad1: f32,
};

@group(0) @binding(0) var<uniform> params: ClusterGridParams;

// Input: per-point screen-space coordinate (xy). z/w unused (kept vec4 for
// 16-byte stride friendliness on the JS upload side).
@group(0) @binding(1) var<storage, read> coords: array<vec4<f32>>;

// Output: per-cell occupancy count. Length == gridCols * gridRows. Atomic
// because many threads may target the same cell.
@group(0) @binding(2) var<storage, read_write> cellCounts: array<atomic<u32>>;

// Output: per-cell representative point index — the SMALLEST point index that
// landed in the cell (atomicMin gives a deterministic representative
// independent of thread scheduling). Initialized to 0xFFFFFFFF (== "empty")
// by the dispatcher before each dispatch.
@group(0) @binding(3) var<storage, read_write> cellRep: array<atomic<u32>>;

// Output: per-point cell id (== row * gridCols + col), or 0xFFFFFFFF for
// points that were skipped. Lets the CPU group points by cell without
// re-hashing.
@group(0) @binding(4) var<storage, read_write> pointCellId: array<u32>;

// Disjoint-set parent / resolved root per cell (EMPTY for empty cells).
@group(0) @binding(5) var<storage, read_write> cellParent: array<atomic<u32>>;

// Aggregated total point count per resolved cluster root cell.
@group(0) @binding(6) var<storage, read_write> clusterCounts: array<atomic<u32>>;

const EMPTY: u32 = 0xFFFFFFFFu;

fn cellCountTotal() -> u32 {
  return params.gridCols * params.gridRows;
}

@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) globalId: vec3<u32>) {
  let i = globalId.x;
  if (i >= params.pointCount) {
    return;
  }

  let c = coords[i];

  // Sentinel: CPU-rejected point — no cell.
  if (c.x < -1.0e30) {
    pointCellId[i] = EMPTY;
    return;
  }

  let cellSize = max(params.cellSize, 1.0);
  let fx = (c.x - params.originX) / cellSize;
  let fy = (c.y - params.originY) / cellSize;

  // Clamp into the valid grid range. Points outside the precomputed screen
  // grid (shouldn't happen — the dispatcher sizes the grid to the viewport
  // plus the cell margin) fold into the edge cells rather than corrupting
  // memory.
  let col = u32(clamp(floor(fx), 0.0, f32(params.gridCols - 1u)));
  let row = u32(clamp(floor(fy), 0.0, f32(params.gridRows - 1u)));
  let cellId = row * params.gridCols + col;

  pointCellId[i] = cellId;
  atomicAdd(&cellCounts[cellId], 1u);
  atomicMin(&cellRep[cellId], i);
}

@compute @workgroup_size(256)
fn initClusterUnionFind(@builtin(global_invocation_id) globalId: vec3<u32>) {
  let cellId = globalId.x;
  if (cellId >= cellCountTotal()) {
    return;
  }
  let cnt = atomicLoad(&cellCounts[cellId]);
  atomicStore(&cellParent[cellId], select(EMPTY, cellId, cnt > 0u));
  atomicStore(&clusterCounts[cellId], 0u);
}

@compute @workgroup_size(256)
fn mergeClusterNeighborhood3x3(@builtin(global_invocation_id) globalId: vec3<u32>) {
  let cellId = globalId.x;
  let numCells = cellCountTotal();
  if (cellId >= numCells) {
    return;
  }
  let myCount = atomicLoad(&cellCounts[cellId]);
  let myRep = atomicLoad(&cellRep[cellId]);
  if (myCount == 0u || myRep == EMPTY || myRep >= params.pointCount) {
    return;
  }

  let myCoord = coords[myRep].xy;
  let radius = max(params.cellSize, 1.0);
  // Half-cell radius merges sparse boundary-straddling pairs into one root
  // while keeping dense full-cell tiles as independent seeds so cluster counts
  // match the CPU KDBush pixelRange query.
  let mergeRootRadiusSq = 0.25 * radius * radius;
  let cols = i32(params.gridCols);
  let rows = i32(params.gridRows);
  let myCol = i32(cellId % params.gridCols);
  let myRow = i32(cellId / params.gridCols);

  let baseRow = (myRow / 2) * 2;
  let baseCol = (myCol / 2) * 2;
  var bestRoot = cellId;
  for (var dr: i32 = 0; dr <= 1; dr = dr + 1) {
    let nr = baseRow + dr;
    if (nr < 0 || nr >= rows) {
      continue;
    }
    for (var dc: i32 = 0; dc <= 1; dc = dc + 1) {
      let nc = baseCol + dc;
      if (nc < 0 || nc >= cols) {
        continue;
      }
      let nId = u32(nr * cols + nc);
      if (nId >= bestRoot) {
        continue;
      }
      let nCount = atomicLoad(&cellCounts[nId]);
      let nRep = atomicLoad(&cellRep[nId]);
      if (nCount == 0u || nRep == EMPTY || nRep >= params.pointCount) {
        continue;
      }
      let diff = myCoord - coords[nRep].xy;
      if (dot(diff, diff) <= mergeRootRadiusSq) {
        bestRoot = nId;
      }
    }
  }

  if (bestRoot < cellId) {
    atomicMin(&cellParent[cellId], bestRoot);
  }
}

@compute @workgroup_size(256)
fn compressAndAggregateClusters(@builtin(global_invocation_id) globalId: vec3<u32>) {
  let cellId = globalId.x;
  let numCells = cellCountTotal();
  if (cellId >= numCells) {
    return;
  }
  let myCount = atomicLoad(&cellCounts[cellId]);
  let myRep = atomicLoad(&cellRep[cellId]);
  if (myCount == 0u || myRep == EMPTY || myRep >= params.pointCount) {
    return;
  }

  let myCoord = coords[myRep].xy;
  let radius = max(params.cellSize, 1.0);
  let mergeRootRadiusSq = 0.25 * radius * radius;
  let cols = i32(params.gridCols);
  let rows = i32(params.gridRows);
  let myCol = i32(cellId % params.gridCols);
  let myRow = i32(cellId / params.gridCols);

  var root = atomicLoad(&cellParent[cellId]);
  if (root == EMPTY || root >= numCells) {
    root = cellId;
  }

  var neighborhoodCount: u32 = 0u;
  var bestBoundaryRoot = root;
  for (var dr: i32 = -1; dr <= 1; dr = dr + 1) {
    let nr = myRow + dr;
    if (nr < 0 || nr >= rows) {
      continue;
    }
    for (var dc: i32 = -1; dc <= 1; dc = dc + 1) {
      let nc = myCol + dc;
      if (nc < 0 || nc >= cols) {
        continue;
      }
      let nId = u32(nr * cols + nc);
      let nCnt = atomicLoad(&cellCounts[nId]);
      neighborhoodCount = neighborhoodCount + nCnt;
      if (root == cellId && nId < bestBoundaryRoot && nCnt > 0u) {
        if (atomicLoad(&cellParent[nId]) == nId) {
          let nRep = atomicLoad(&cellRep[nId]);
          if (nRep != EMPTY && nRep < params.pointCount) {
            let diff = myCoord - coords[nRep].xy;
            if (dot(diff, diff) <= mergeRootRadiusSq) {
              bestBoundaryRoot = nId;
            }
          }
        }
      }
    }
  }
  if (root == cellId) {
    root = bestBoundaryRoot;
  } else {
    let parentRoot = atomicLoad(&cellParent[root]);
    if (parentRoot != EMPTY && parentRoot < root && parentRoot < numCells) {
      let pRep = atomicLoad(&cellRep[parentRoot]);
      if (pRep != EMPTY && pRep < params.pointCount) {
        let diff = myCoord - coords[pRep].xy;
        if (dot(diff, diff) <= mergeRootRadiusSq) {
          root = parentRoot;
        }
      }
    }
  }

  atomicStore(&cellParent[cellId], root);
  atomicMax(&clusterCounts[root], neighborhoodCount);
}
