// GPU Gaussian Splatting frustum culling and 32-bit back-to-front depth-key
// generation compute shader.
//
// Reads either the packed 32-byte WASM splat record (`layoutPacked == 1u`,
// 8 u32 words per splat) or the 64-byte float record (`layoutPacked == 0u`,
// 16 f32 words per splat), evaluates relative-to-eye (RTE) residual position,
// rejects behind-near-plane / frustum-culled / near-zero-alpha splats, and
// emits `(sortableDepthKey, splatIndex)` pairs directly into the GPU radix-sort
// input buffers alongside `GPUDrawIndirectParameters` (`[6, visibleCount, 0, 0]`).

struct SplatPreprocessParams {
  mvpRelativeToEye: mat4x4<f32>,
  modelViewRelativeToEye: mat4x4<f32>,
  encodedCameraHigh: vec3<f32>,
  nearPlane: f32,
  encodedCameraLow: vec3<f32>,
  frustumGuardBand: f32,
  splatCount: u32,
  layoutPacked: u32,
  alphaCutoffBits: u32,
  sortBackToFront: u32,
};

@group(0) @binding(0) var<uniform> u: SplatPreprocessParams;
@group(0) @binding(1) var<storage, read> splats: array<u32>;
@group(0) @binding(2) var<storage, read_write> outKeys: array<u32>;
@group(0) @binding(3) var<storage, read_write> outIndices: array<u32>;
@group(0) @binding(4) var<storage, read_write> indirectDrawArgs: array<atomic<u32>>;

fn floatToSortableU32(v: f32) -> u32 {
  let bits = bitcast<u32>(v);
  if ((bits & 0x80000000u) != 0u) {
    return ~bits;
  }
  return bits ^ 0x80000000u;
}

@compute @workgroup_size(1)
fn resetSplatPreprocess(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x == 0u) {
    // 6 vertices per instanced billboard quad; instanceCount starts at 0.
    atomicStore(&indirectDrawArgs[0], 6u);
    atomicStore(&indirectDrawArgs[1], 0u);
    atomicStore(&indirectDrawArgs[2], 0u);
    atomicStore(&indirectDrawArgs[3], 0u);
  }
}

@compute @workgroup_size(256)
fn preprocessGaussianSplats(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx = gid.x;
  if (idx >= u.splatCount) {
    return;
  }

  var posHigh: vec3<f32>;
  var posLow: vec3<f32>;
  var alpha: f32 = 1.0;

  if (u.layoutPacked != 0u) {
    // 32-byte WASM packed layout (8 u32s):
    //   words 0..2: f32 position (model space; low residual = 0)
    //   word 3: unused in packed WASM record; words 4..6: f16 covA/covB
    //   word 7: RGBA8 packed color (alpha in high byte bits 24..31)
    let base = idx * 8u;
    posHigh = vec3<f32>(
      bitcast<f32>(splats[base + 0u]),
      bitcast<f32>(splats[base + 1u]),
      bitcast<f32>(splats[base + 2u]),
    );
    posLow = vec3<f32>(0.0);
    let rgba = splats[base + 7u];
    alpha = f32((rgba >> 24u) & 0xffu) / 255.0;
  } else {
    // 64-byte legacy float layout (16 u32s):
    //   words 0..2: positionHigh, words 3..5: positionLow,
    //   words 6..11: covA/covB, words 12..15: rgba f32
    let base = idx * 16u;
    posHigh = vec3<f32>(
      bitcast<f32>(splats[base + 0u]),
      bitcast<f32>(splats[base + 1u]),
      bitcast<f32>(splats[base + 2u]),
    );
    posLow = vec3<f32>(
      bitcast<f32>(splats[base + 3u]),
      bitcast<f32>(splats[base + 4u]),
      bitcast<f32>(splats[base + 5u]),
    );
    alpha = bitcast<f32>(splats[base + 15u]);
  }

  let minAlpha = bitcast<f32>(u.alphaCutoffBits);
  if (alpha < minAlpha) {
    return;
  }

  // Double-single RTE subtraction in model space: (posHigh - camHigh) + (posLow - camLow).
  let highDiff = posHigh - u.encodedCameraHigh;
  let lowDiff = posLow - u.encodedCameraLow;
  let posRTE = highDiff + lowDiff;

  let eyePos = u.modelViewRelativeToEye * vec4<f32>(posRTE, 1.0);
  // In Cesium eye space the camera looks down -Z; points with -eyePos.z < nearPlane are behind near.
  let eyeDepth = -eyePos.z;
  if (eyeDepth < u.nearPlane) {
    return;
  }

  let clipPos = u.mvpRelativeToEye * vec4<f32>(posRTE, 1.0);
  if (clipPos.w <= 0.0) {
    return;
  }
  let ndcXY = clipPos.xy / clipPos.w;
  let guard = max(u.frustumGuardBand, 1.25);
  if (abs(ndcXY.x) > guard || abs(ndcXY.y) > guard) {
    return;
  }

  let distSq = dot(eyePos.xyz, eyePos.xyz);
  let ascKey = floatToSortableU32(distSq);
  // Back-to-front over-blending sorts largest distance first (~ascKey);
  // never emit 0xFFFFFFFFu so inactive tail sentinel slots always sort after valid splats.
  var sortKey = select(ascKey, ~ascKey, u.sortBackToFront != 0u);
  if (sortKey == 0xffffffffu) {
    sortKey = 0xfffffffeu;
  }

  let slot = atomicAdd(&indirectDrawArgs[1], 1u);
  outKeys[slot] = sortKey;
  outIndices[slot] = idx;
}

@compute @workgroup_size(256)
fn padInactiveSplatSlots(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx = gid.x;
  if (idx >= u.splatCount) {
    return;
  }
  let visibleCount = atomicLoad(&indirectDrawArgs[1]);
  if (idx >= visibleCount) {
    outKeys[idx] = 0xffffffffu;
    outIndices[idx] = 0xffffffffu;
  }
}
