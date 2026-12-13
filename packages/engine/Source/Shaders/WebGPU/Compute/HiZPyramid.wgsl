// HiZPyramid.wgsl — Compute shader to build hierarchical Z-buffer
//
// Takes the previous frame's depth buffer and builds a mip-chain where each
// texel is the MAXIMUM depth in its corresponding 2×2 region. This enables
// conservative occlusion testing: if a bounding volume's near Z is behind
// the Hi-Z value at the appropriate mip level, it's occluded.
//
// Dispatched once per frame, ~0.3ms for a 1920×1080 depth buffer.
// Each workgroup processes a 16×16 tile of the output mip level.
//
// Reference: Stephen Hill and Daniel Collin, "Practical, Dynamic Visibility
// for Games", GPU Pro 2 (2011) — the maximum-depth pyramid built here, which
// makes an occlusion test conservative: a volume rejected at some mip is
// guaranteed hidden, while a volume kept may still be hidden.
//
// Usage:
//   Mip 0 = full-resolution depth (input, not computed here)
//   Mip 1 = max of each 2×2 block from Mip 0
//   Mip 2 = max of each 2×2 block from Mip 1
//   ...
//   Mip N = single texel covering entire screen

// ── Mip 1+ entry point ──────────────────────────────────────────────
// Reads from the previous pyramid mip (r32float → texture_2d<f32>).
// Used for all mip levels after the initial depth reduction.

override OVR_REVERSE_Z: bool = false;

@group(0) @binding(0) var depthInput: texture_2d<f32>;
@group(0) @binding(1) var hiZOutput: texture_storage_2d<r32float, write>;

struct HiZParams {
  inputWidth: u32,
  inputHeight: u32,
  outputWidth: u32,
  outputHeight: u32,
  mipLevel: u32,
  reverseZ: u32,
  _padding1: u32,
  _padding2: u32,
}

@group(0) @binding(2) var<uniform> params: HiZParams;

@compute @workgroup_size(16, 16, 1)
fn computeMain(
  @builtin(global_invocation_id) globalId: vec3<u32>,
) {
  _ = OVR_REVERSE_Z;
  let outputCoord = vec2<i32>(globalId.xy);

  if (outputCoord.x >= i32(params.outputWidth) ||
      outputCoord.y >= i32(params.outputHeight)) {
    return;
  }

  let revZ = OVR_REVERSE_Z || (params.reverseZ != 0u);
  let srcBase = outputCoord * 2;
  let mip = i32(params.mipLevel);

  let d00 = textureLoad(depthInput, srcBase + vec2<i32>(0, 0), mip).r;
  let d10 = textureLoad(depthInput, srcBase + vec2<i32>(1, 0), mip).r;
  let d01 = textureLoad(depthInput, srcBase + vec2<i32>(0, 1), mip).r;
  let d11 = textureLoad(depthInput, srcBase + vec2<i32>(1, 1), mip).r;

  var maxDepth = select(
    max(max(d00, d10), max(d01, d11)),
    min(min(d00, d10), min(d01, d11)),
    revZ,
  );

  // Include the trailing odd source column/row on the last output texel so
  // floor-halved pyramids remain strictly conservative across odd dimensions.
  let extraX =
    outputCoord.x == i32(params.outputWidth) - 1 &&
    (params.inputWidth & 1u) != 0u &&
    srcBase.x + 2 < i32(params.inputWidth);
  let extraY =
    outputCoord.y == i32(params.outputHeight) - 1 &&
    (params.inputHeight & 1u) != 0u &&
    srcBase.y + 2 < i32(params.inputHeight);

  if (extraX) {
    let d20 = textureLoad(depthInput, srcBase + vec2<i32>(2, 0), mip).r;
    let d21 = textureLoad(depthInput, srcBase + vec2<i32>(2, 1), mip).r;
    maxDepth = select(
      max(maxDepth, max(d20, d21)),
      min(maxDepth, min(d20, d21)),
      revZ,
    );
  }
  if (extraY) {
    let d02 = textureLoad(depthInput, srcBase + vec2<i32>(0, 2), mip).r;
    let d12 = textureLoad(depthInput, srcBase + vec2<i32>(1, 2), mip).r;
    maxDepth = select(
      max(maxDepth, max(d02, d12)),
      min(maxDepth, min(d02, d12)),
      revZ,
    );
  }
  if (extraX && extraY) {
    let d22 = textureLoad(depthInput, srcBase + vec2<i32>(2, 2), mip).r;
    maxDepth = select(max(maxDepth, d22), min(maxDepth, d22), revZ);
  }

  textureStore(hiZOutput, outputCoord, vec4<f32>(maxDepth, 0.0, 0.0, 0.0));
}

//>>// __SUBGROUP_BLOCK_START__
@compute @workgroup_size(256, 1, 1)
fn computeMainSubgroups(
  @builtin(workgroup_id) wgId: vec3<u32>,
  @builtin(local_invocation_index) localIdx: u32,
  @builtin(subgroup_invocation_id) sgId: u32,
) {
  _ = OVR_REVERSE_Z;
  _ = sgId;
  let quadIdx = localIdx >> 2u;
  let outLocal = vec2<i32>(i32(quadIdx & 7u), i32(quadIdx >> 3u));
  let outputCoord = vec2<i32>(wgId.xy) * 8 + outLocal;
  let subOffset = vec2<i32>(i32(localIdx & 1u), i32((localIdx >> 1u) & 1u));
  let inBounds =
    outputCoord.x < i32(params.outputWidth) &&
    outputCoord.y < i32(params.outputHeight);

  let mip = i32(params.mipLevel);
  let maxSrc = vec2<i32>(
    max(i32(params.inputWidth) - 1, 0),
    max(i32(params.inputHeight) - 1, 0),
  );
  let clampedSrc = clamp(outputCoord * 2 + subOffset, vec2<i32>(0), maxSrc);
  var d = textureLoad(depthInput, clampedSrc, mip).r;

  let revZ = OVR_REVERSE_Z || (params.reverseZ != 0u);
  let dHoriz = subgroupShuffleXor(d, 1u);
  d = select(max(d, dHoriz), min(d, dHoriz), revZ);
  let dVert = subgroupShuffleXor(d, 2u);
  var farDepth = select(max(d, dVert), min(d, dVert), revZ);

  if ((localIdx & 3u) == 0u && inBounds) {
    let srcBase = outputCoord * 2;
    let extraX =
      outputCoord.x == i32(params.outputWidth) - 1 &&
      (params.inputWidth % 2u) == 1u &&
      srcBase.x + 2 < i32(params.inputWidth);
    let extraY =
      outputCoord.y == i32(params.outputHeight) - 1 &&
      (params.inputHeight % 2u) == 1u &&
      srcBase.y + 2 < i32(params.inputHeight);

    if (extraX) {
      let d20 = textureLoad(depthInput, srcBase + vec2<i32>(2, 0), mip).r;
      let d21 = textureLoad(depthInput, srcBase + vec2<i32>(2, 1), mip).r;
      farDepth = select(
        max(farDepth, max(d20, d21)),
        min(farDepth, min(d20, d21)),
        revZ,
      );
    }
    if (extraY) {
      let d02 = textureLoad(depthInput, srcBase + vec2<i32>(0, 2), mip).r;
      let d12 = textureLoad(depthInput, srcBase + vec2<i32>(1, 2), mip).r;
      farDepth = select(
        max(farDepth, max(d02, d12)),
        min(farDepth, min(d02, d12)),
        revZ,
      );
    }
    if (extraX && extraY) {
      let d22 = textureLoad(depthInput, srcBase + vec2<i32>(2, 2), mip).r;
      farDepth = select(max(farDepth, d22), min(farDepth, d22), revZ);
    }

    textureStore(hiZOutput, outputCoord, vec4<f32>(farDepth, 0.0, 0.0, 0.0));
  }
}
//>>// __SUBGROUP_BLOCK_END__
