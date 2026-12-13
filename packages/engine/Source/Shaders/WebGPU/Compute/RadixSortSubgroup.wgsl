// Stable 4-pass 8-bit (256-bin) GPU radix sort over (u32 key, u32 payload) pairs.
//
// Operates directly on arbitrary non-power-of-two `elementCount` arrays with zero
// CPU readback and zero power-of-two tail padding:
//   1. `computeTileHistograms`: Counts per-tile 256-bin histograms into column-major
//      `tileHistograms[bin * numTiles + tileIdx]`.
//   2. `prefixSumHistograms` / `prefixSumHistogramsSubgroup`: Computes exclusive
//      per-tile offsets within each bin plus the 256-bin global exclusive prefix
//      (accelerated with `subgroupExclusiveAdd` when `subgroups` is enabled).
//   3. `scatterRadixPass`: Uses an 8-word (256-bit) per-bin workgroup bitmask to
//      compute exact stable intra-tile rank via `countOneBits` in O(1) without
//      serial loops, scattering `(keysIn, valsIn)` into `(keysOut, valsOut)`.

struct RadixPassParams {
  elementCount: u32,
  numTiles: u32,
  bitShift: u32,
  _pad0: u32,
};

@group(0) @binding(0) var<uniform> params: RadixPassParams;
@group(0) @binding(1) var<storage, read> keysIn: array<u32>;
@group(0) @binding(2) var<storage, read> valsIn: array<u32>;
@group(0) @binding(3) var<storage, read_write> keysOut: array<u32>;
@group(0) @binding(4) var<storage, read_write> valsOut: array<u32>;
@group(0) @binding(5) var<storage, read_write> tileHistograms: array<u32>;

var<workgroup> localHist: array<atomic<u32>, 256>;
var<workgroup> binTotals: array<u32, 256>;
var<workgroup> tileBaseOffsets: array<u32, 256>;
var<workgroup> binBitmasks: array<atomic<u32>, 2048>;
var<workgroup> subgroupSpine: array<u32, 64>;

@compute @workgroup_size(256)
fn computeTileHistograms(
  @builtin(local_invocation_id) lidVec: vec3<u32>,
  @builtin(workgroup_id) wid: vec3<u32>,
) {
  let lid = lidVec.x;
  let tileIdx = wid.x;
  if (tileIdx >= params.numTiles) {
    return;
  }

  atomicStore(&localHist[lid], 0u);
  workgroupBarrier();

  let gid = tileIdx * 256u + lid;
  if (gid < params.elementCount) {
    let key = keysIn[gid];
    let bin = (key >> params.bitShift) & 0xffu;
    atomicAdd(&localHist[bin], 1u);
  }
  workgroupBarrier();

  let binCount = atomicLoad(&localHist[lid]);
  tileHistograms[lid * params.numTiles + tileIdx] = binCount;
}

@compute @workgroup_size(256)
fn prefixSumHistograms(@builtin(local_invocation_id) lidVec: vec3<u32>) {
  let b = lidVec.x;
  let numTiles = params.numTiles;
  let colBase = b * numTiles;

  var running: u32 = 0u;
  for (var t: u32 = 0u; t < numTiles; t = t + 1u) {
    let c = tileHistograms[colBase + t];
    tileHistograms[colBase + t] = running;
    running = running + c;
  }
  binTotals[b] = running;
  workgroupBarrier();

  // Hillis-Steele inclusive scan across 256 bins using tileBaseOffsets as ping-pong,
  // converted to exclusive prefix.
  var val = binTotals[b];
  for (var offset: u32 = 1u; offset < 256u; offset = offset << 1u) {
    let neighbor = select(0u, binTotals[b - offset], b >= offset);
    workgroupBarrier();
    val = val + neighbor;
    binTotals[b] = val;
    workgroupBarrier();
  }

  let globalBase = select(0u, binTotals[b - 1u], b > 0u);
  for (var t: u32 = 0u; t < numTiles; t = t + 1u) {
    tileHistograms[colBase + t] = tileHistograms[colBase + t] + globalBase;
  }
}

//>>// __SUBGROUP_BLOCK_START__
@compute @workgroup_size(256)
fn prefixSumHistogramsSubgroup(
  @builtin(local_invocation_id) lidVec: vec3<u32>,
  @builtin(subgroup_invocation_id) sgLane: u32,
  @builtin(subgroup_size) sgSize: u32,
) {
  let b = lidVec.x;
  let numTiles = params.numTiles;
  let colBase = b * numTiles;

  var running: u32 = 0u;
  for (var t: u32 = 0u; t < numTiles; t = t + 1u) {
    let c = tileHistograms[colBase + t];
    tileHistograms[colBase + t] = running;
    running = running + c;
  }

  let sgId = b / sgSize;
  let numSubgroups = (256u + sgSize - 1u) / sgSize;
  let intraExclusive = subgroupExclusiveAdd(running);
  let sgTotal = subgroupAdd(running);
  if (sgLane == 0u) {
    subgroupSpine[sgId] = sgTotal;
  }
  workgroupBarrier();

  if (b == 0u) {
    var acc: u32 = 0u;
    for (var s: u32 = 0u; s < numSubgroups; s = s + 1u) {
      let cur = subgroupSpine[s];
      subgroupSpine[s] = acc;
      acc = acc + cur;
    }
  }
  workgroupBarrier();

  let globalBase = subgroupSpine[sgId] + intraExclusive;
  for (var t: u32 = 0u; t < numTiles; t = t + 1u) {
    tileHistograms[colBase + t] = tileHistograms[colBase + t] + globalBase;
  }
}
//>>// __SUBGROUP_BLOCK_END__

@compute @workgroup_size(256)
fn scatterRadixPass(
  @builtin(local_invocation_id) lidVec: vec3<u32>,
  @builtin(workgroup_id) wid: vec3<u32>,
) {
  let lid = lidVec.x;
  let tileIdx = wid.x;
  if (tileIdx >= params.numTiles) {
    return;
  }

  tileBaseOffsets[lid] = tileHistograms[lid * params.numTiles + tileIdx];
  let clearBase = lid * 8u;
  for (var w: u32 = 0u; w < 8u; w = w + 1u) {
    atomicStore(&binBitmasks[clearBase + w], 0u);
  }
  workgroupBarrier();

  let gid = tileIdx * 256u + lid;
  let valid = gid < params.elementCount;
  var myKey: u32 = 0u;
  var myVal: u32 = 0u;
  var myBin: u32 = 0u;

  if (valid) {
    myKey = keysIn[gid];
    myVal = valsIn[gid];
    myBin = (myKey >> params.bitShift) & 0xffu;
    let wordIdx = lid >> 5u;
    let bitMask = 1u << (lid & 31u);
    atomicOr(&binBitmasks[myBin * 8u + wordIdx], bitMask);
  }
  workgroupBarrier();

  if (valid) {
    let myWord = lid >> 5u;
    let lowerMask = (1u << (lid & 31u)) - 1u;
    let maskBase = myBin * 8u;
    var localRank: u32 = 0u;
    for (var w: u32 = 0u; w < myWord; w = w + 1u) {
      localRank = localRank + countOneBits(atomicLoad(&binBitmasks[maskBase + w]));
    }
    localRank = localRank + countOneBits(atomicLoad(&binBitmasks[maskBase + myWord]) & lowerMask);

    let dstIdx = tileBaseOffsets[myBin] + localRank;
    keysOut[dstIdx] = myKey;
    valsOut[dstIdx] = myVal;
  }
}
