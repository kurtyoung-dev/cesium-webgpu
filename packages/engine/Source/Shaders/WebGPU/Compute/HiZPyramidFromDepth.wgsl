// HiZPyramidFromDepth.wgsl — Mip 0 builder that reads the native depth buffer
//
// Identical to the r32float path in HiZPyramid.wgsl except binding 0 is
// texture_depth_2d (sampleType "depth" in the bind group layout). This
// avoids a full-resolution depth-to-r32float copy — mip 0 of the Hi-Z
// pyramid is built directly from the scene depth attachment.

// Reference: Stephen Hill and Daniel Collin, "Practical, Dynamic Visibility
// for Games", GPU Pro 2 (2011), as for HiZPyramid.wgsl.

override OVR_REVERSE_Z: bool = false;

@group(0) @binding(0) var depthInput: texture_depth_2d;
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

  // textureLoad on texture_depth_2d returns f32 directly (not vec4).
  let d00 = textureLoad(depthInput, srcBase + vec2<i32>(0, 0), 0);
  let d10 = textureLoad(depthInput, srcBase + vec2<i32>(1, 0), 0);
  let d01 = textureLoad(depthInput, srcBase + vec2<i32>(0, 1), 0);
  let d11 = textureLoad(depthInput, srcBase + vec2<i32>(1, 1), 0);

  var farDepth = select(
    max(max(d00, d10), max(d01, d11)),
    min(min(d00, d10), min(d01, d11)),
    revZ,
  );

  let extraX =
    outputCoord.x == i32(params.outputWidth) - 1 &&
    (params.inputWidth & 1u) != 0u &&
    srcBase.x + 2 < i32(params.inputWidth);
  let extraY =
    outputCoord.y == i32(params.outputHeight) - 1 &&
    (params.inputHeight & 1u) != 0u &&
    srcBase.y + 2 < i32(params.inputHeight);

  if (extraX) {
    let d20 = textureLoad(depthInput, srcBase + vec2<i32>(2, 0), 0);
    let d21 = textureLoad(depthInput, srcBase + vec2<i32>(2, 1), 0);
    farDepth = select(
      max(farDepth, max(d20, d21)),
      min(farDepth, min(d20, d21)),
      revZ,
    );
  }
  if (extraY) {
    let d02 = textureLoad(depthInput, srcBase + vec2<i32>(0, 2), 0);
    let d12 = textureLoad(depthInput, srcBase + vec2<i32>(1, 2), 0);
    farDepth = select(
      max(farDepth, max(d02, d12)),
      min(farDepth, min(d02, d12)),
      revZ,
    );
  }
  if (extraX && extraY) {
    let d22 = textureLoad(depthInput, srcBase + vec2<i32>(2, 2), 0);
    farDepth = select(max(farDepth, d22), min(farDepth, d22), revZ);
  }

  textureStore(hiZOutput, outputCoord, vec4<f32>(farDepth, 0.0, 0.0, 0.0));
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

  let maxSrc = vec2<i32>(
    max(i32(params.inputWidth) - 1, 0),
    max(i32(params.inputHeight) - 1, 0),
  );
  let clampedSrc = clamp(outputCoord * 2 + subOffset, vec2<i32>(0), maxSrc);
  var d = textureLoad(depthInput, clampedSrc, 0);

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
      let d20 = textureLoad(depthInput, srcBase + vec2<i32>(2, 0), 0);
      let d21 = textureLoad(depthInput, srcBase + vec2<i32>(2, 1), 0);
      farDepth = select(
        max(farDepth, max(d20, d21)),
        min(farDepth, min(d20, d21)),
        revZ,
      );
    }
    if (extraY) {
      let d02 = textureLoad(depthInput, srcBase + vec2<i32>(0, 2), 0);
      let d12 = textureLoad(depthInput, srcBase + vec2<i32>(1, 2), 0);
      farDepth = select(
        max(farDepth, max(d02, d12)),
        min(farDepth, min(d02, d12)),
        revZ,
      );
    }
    if (extraX && extraY) {
      let d22 = textureLoad(depthInput, srcBase + vec2<i32>(2, 2), 0);
      farDepth = select(max(farDepth, d22), min(farDepth, d22), revZ);
    }

    textureStore(hiZOutput, outputCoord, vec4<f32>(farDepth, 0.0, 0.0, 0.0));
  }
}
//>>// __SUBGROUP_BLOCK_END__
