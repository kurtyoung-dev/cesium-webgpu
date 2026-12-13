// Single-pass workgroup-tiled 4-level 2x2 box-filter mipmap reduction for the
// three-cascade ocean displacement and LEAN slope-variance array textures.
//
// Each 256-lane workgroup reduces up to a 32x32 block of `srcMip` through four
// cascading mip levels in 4,096 B of shared workgroup memory (`sTile`, 25% of
// the 16,384 B WebGPU baseline floor) while binding at most four write-only
// storage texture mip views (`maxStorageTexturesPerShaderStage <= 4`):
//   Pass A (`srcSize = 256`, `8x8xL` workgroups): mip 0 -> mips 1..4 (128..16)
//   Pass B (`srcSize = 16`,  `1x1xL` workgroups): mip 4 -> mips 5..8 (8..1)

struct OceanSpdMipParams {
  srcSize: u32,
  firstLayer: u32,
  activeLayers: u32,
  _pad: u32,
};

@group(0) @binding(0) var srcMip: texture_2d_array<f32>;
@group(0) @binding(1) var dstMip1: texture_storage_2d_array<rgba16float, write>;
@group(0) @binding(2) var dstMip2: texture_storage_2d_array<rgba16float, write>;
@group(0) @binding(3) var dstMip3: texture_storage_2d_array<rgba16float, write>;
@group(0) @binding(4) var dstMip4: texture_storage_2d_array<rgba16float, write>;
@group(0) @binding(5) var<uniform> params: OceanSpdMipParams;

var<workgroup> sTile: array<vec4<f32>, 256>;

fn mipDim(srcSize: i32, shift: u32) -> i32 {
  let shifted = srcSize >> shift;
  return select(1, shifted, shifted > 0);
}

fn clampCoord(c: i32, limit: i32) -> i32 {
  let hi = limit - 1;
  return select(c, hi, c > hi);
}

@compute @workgroup_size(256, 1, 1)
fn spdDownsample4Mips(
  @builtin(local_invocation_id) lid: vec3<u32>,
  @builtin(workgroup_id) wid: vec3<u32>,
) {
  let tid = lid.x;
  let layerValid = wid.z < params.activeLayers;
  let layer = i32(params.firstLayer + wid.z);
  let srcSize = select(2, i32(params.srcSize), params.srcSize >= 2u);

  // Level +1: 16x16 output tile per workgroup from 32x32 block of srcMip.
  let dst1Size = mipDim(srcSize, 1u);
  let lx = i32(tid & 15u);
  let ly = i32(tid >> 4u);
  let out1X = i32(wid.x) * 16 + lx;
  let out1Y = i32(wid.y) * 16 + ly;
  var avg1 = vec4<f32>(0.0);
  if (layerValid && out1X < dst1Size && out1Y < dst1Size) {
    let sx0 = out1X * 2;
    let sy0 = out1Y * 2;
    let sx1 = clampCoord(sx0 + 1, srcSize);
    let sy1 = clampCoord(sy0 + 1, srcSize);
    let s00 = textureLoad(srcMip, vec2<i32>(sx0, sy0), layer, 0);
    let s10 = textureLoad(srcMip, vec2<i32>(sx1, sy0), layer, 0);
    let s01 = textureLoad(srcMip, vec2<i32>(sx0, sy1), layer, 0);
    let s11 = textureLoad(srcMip, vec2<i32>(sx1, sy1), layer, 0);
    avg1 = 0.25 * (s00 + s10 + s01 + s11);
    textureStore(dstMip1, vec2<i32>(out1X, out1Y), layer, avg1);
  }
  sTile[tid] = avg1;
  workgroupBarrier();

  // Level +2: 8x8 output tile reduced by lanes 0..63 from 16x16 sTile.
  let dst2Size = mipDim(srcSize, 2u);
  var avg2 = vec4<f32>(0.0);
  if (tid < 64u) {
    let mx = tid & 7u;
    let my = tid >> 3u;
    let r0 = (my * 2u) * 16u + (mx * 2u);
    let r1 = r0 + 16u;
    avg2 = 0.25 * (sTile[r0] + sTile[r0 + 1u] + sTile[r1] + sTile[r1 + 1u]);
    let out2X = i32(wid.x) * 8 + i32(mx);
    let out2Y = i32(wid.y) * 8 + i32(my);
    if (layerValid && out2X < dst2Size && out2Y < dst2Size && params.srcSize >= 4u) {
      textureStore(dstMip2, vec2<i32>(out2X, out2Y), layer, avg2);
    }
  }
  workgroupBarrier();
  if (tid < 64u) {
    sTile[tid] = avg2;
  }
  workgroupBarrier();

  // Level +3: 4x4 output tile reduced by lanes 0..15 from 8x8 sTile.
  let dst3Size = mipDim(srcSize, 3u);
  var avg3 = vec4<f32>(0.0);
  if (tid < 16u) {
    let mx = tid & 3u;
    let my = tid >> 2u;
    let r0 = (my * 2u) * 8u + (mx * 2u);
    let r1 = r0 + 8u;
    avg3 = 0.25 * (sTile[r0] + sTile[r0 + 1u] + sTile[r1] + sTile[r1 + 1u]);
    let out3X = i32(wid.x) * 4 + i32(mx);
    let out3Y = i32(wid.y) * 4 + i32(my);
    if (layerValid && out3X < dst3Size && out3Y < dst3Size && params.srcSize >= 8u) {
      textureStore(dstMip3, vec2<i32>(out3X, out3Y), layer, avg3);
    }
  }
  workgroupBarrier();
  if (tid < 16u) {
    sTile[tid] = avg3;
  }
  workgroupBarrier();

  // Level +4: 2x2 output tile reduced by lanes 0..3 from 4x4 sTile.
  let dst4Size = mipDim(srcSize, 4u);
  if (tid < 4u) {
    let mx = tid & 1u;
    let my = tid >> 1u;
    let r0 = (my * 2u) * 4u + (mx * 2u);
    let r1 = r0 + 4u;
    let avg4 = 0.25 * (sTile[r0] + sTile[r0 + 1u] + sTile[r1] + sTile[r1 + 1u]);
    let out4X = i32(wid.x) * 2 + i32(mx);
    let out4Y = i32(wid.y) * 2 + i32(my);
    if (layerValid && out4X < dst4Size && out4Y < dst4Size && params.srcSize >= 16u) {
      textureStore(dstMip4, vec2<i32>(out4X, out4Y), layer, avg4);
    }
  }
}
