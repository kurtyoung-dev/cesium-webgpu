// Zero-readback GPU indirect draw gating and two-phase occlusion compaction.
//
// Provides three compute entry points sharing one bind group layout:
//   1. `gateIndirectInstanceCount`: Single-phase zero-readback gate that zeroes
//      `instanceCount` in-place (or into an output indirect buffer) whenever
//      `currVisibility[idx] == 0u` and counts surviving draws atomically.
//   2. `splitTwoPhaseFlags`: Produces 0/1 compaction flags from `prevVisibility`
//      and `currVisibility`:
//        - phase == 0u (Phase 1): emits `1u` where `prevVisibility[idx] != 0u`
//        - phase == 1u (Phase 2): emits `1u` where `prevVisibility[idx] == 0u`
//          AND `currVisibility[idx] != 0u` (newly disoccluded in this frame).
//   3. `compactVisibleDraws`: Consumes 0/1 `flags` and the inclusive prefix sum
//      produced by `DecoupledLookbackScan.wgsl`, scattering surviving draw
//      commands (4-u32 non-indexed or 5-u32 indexed stride) into a dense
//      `outputDraws` indirect buffer and writing `drawCount[0]` plus indirect
//      compute dispatch arguments `(ceil(visible / 256), 1, 1)`.

struct CompactionParams {
  drawCount: u32,
  strideInWords: u32,
  phase: u32,
  seedAllVisible: u32,
};

@group(0) @binding(0) var<uniform> params: CompactionParams;
@group(0) @binding(1) var<storage, read> sourceDraws: array<u32>;
@group(0) @binding(2) var<storage, read> prevVisibility: array<u32>;
@group(0) @binding(3) var<storage, read> currVisibility: array<u32>;
@group(0) @binding(4) var<storage, read> inclusivePrefix: array<u32>;
@group(0) @binding(5) var<storage, read_write> outFlags: array<u32>;
@group(0) @binding(6) var<storage, read_write> outputDraws: array<u32>;
@group(0) @binding(7) var<storage, read_write> outputCounts: array<atomic<u32>>;

@compute @workgroup_size(256)
fn resetOutputCounts(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x == 0u) {
    atomicStore(&outputCounts[0], 0u);
    atomicStore(&outputCounts[1], 0u);
    atomicStore(&outputCounts[2], 1u);
    atomicStore(&outputCounts[3], 1u);
  }
}

@compute @workgroup_size(256)
fn gateIndirectInstanceCount(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx = gid.x;
  if (idx >= params.drawCount) {
    return;
  }

  let stride = params.strideInWords;
  let base = idx * stride;
  let prevVis = select(prevVisibility[idx] != 0u, true, params.seedAllVisible != 0u);
  let currVis = currVisibility[idx] != 0u;
  var visible = select(currVis, true, params.seedAllVisible != 0u);
  if (params.phase == 1u) {
    visible = prevVis;
  } else if (params.phase == 2u) {
    visible = !prevVis && currVis;
  }

  let word0 = sourceDraws[base + 0u];
  let word1 = select(0u, sourceDraws[base + 1u], visible);
  let word2 = sourceDraws[base + 2u];
  let word3 = sourceDraws[base + 3u];

  outputDraws[base + 0u] = word0;
  outputDraws[base + 1u] = word1;
  outputDraws[base + 2u] = word2;
  outputDraws[base + 3u] = word3;
  if (stride >= 5u) {
    outputDraws[base + 4u] = sourceDraws[base + 4u];
  }

  if (visible && word1 > 0u) {
    let prev = atomicAdd(&outputCounts[0], 1u);
    let nextCount = prev + 1u;
    atomicMax(&outputCounts[1], (nextCount + 255u) / 256u);
  }
}

@compute @workgroup_size(256)
fn splitTwoPhaseFlags(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx = gid.x;
  if (idx >= params.drawCount) {
    return;
  }

  let prevVis = select(prevVisibility[idx] != 0u, true, params.seedAllVisible != 0u);
  let currVis = currVisibility[idx] != 0u;

  var emitFlag: u32 = 0u;
  if (params.phase == 0u) {
    emitFlag = select(0u, 1u, prevVis);
  } else {
    emitFlag = select(0u, 1u, !prevVis && currVis);
  }
  outFlags[idx] = emitFlag;
}

@compute @workgroup_size(256)
fn compactVisibleDraws(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx = gid.x;
  let n = params.drawCount;
  if (idx >= n) {
    return;
  }

  let stride = params.strideInWords;
  let flag = outFlags[idx];
  let prefix = inclusivePrefix[idx];

  if (flag != 0u && prefix > 0u) {
    let dstIdx = prefix - 1u;
    let srcBase = idx * stride;
    let dstBase = dstIdx * stride;

    outputDraws[dstBase + 0u] = sourceDraws[srcBase + 0u];
    outputDraws[dstBase + 1u] = sourceDraws[srcBase + 1u];
    outputDraws[dstBase + 2u] = sourceDraws[srcBase + 2u];
    outputDraws[dstBase + 3u] = sourceDraws[srcBase + 3u];
    if (stride >= 5u) {
      outputDraws[dstBase + 4u] = sourceDraws[srcBase + 4u];
    }
  }

  // Last invocation publishes total compacted draw count and indirect workgroup count,
  // and zeroes trailing draw slots [totalVisible .. n) so fixed-count indirect loops
  // safely execute no-op zero-instance draws on unused tail slots.
  if (idx == n - 1u) {
    let totalVisible = prefix;
    atomicStore(&outputCounts[0], totalVisible);
    atomicStore(&outputCounts[1], (totalVisible + 255u) / 256u);
    atomicStore(&outputCounts[2], 1u);
    atomicStore(&outputCounts[3], 1u);
  }

  // Thread `idx` also clears tail slot `idx` when `idx >= totalVisible` by reading
  // the final inclusive sum at `n - 1u`.
  let totalSurviving = inclusivePrefix[n - 1u];
  if (idx >= totalSurviving) {
    let tailBase = idx * stride;
    outputDraws[tailBase + 0u] = 0u;
    outputDraws[tailBase + 1u] = 0u;
    outputDraws[tailBase + 2u] = 0u;
    outputDraws[tailBase + 3u] = 0u;
    if (stride >= 5u) {
      outputDraws[tailBase + 4u] = 0u;
    }
  }
}
