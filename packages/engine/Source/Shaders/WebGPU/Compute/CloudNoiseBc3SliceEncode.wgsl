// CloudNoiseBc3SliceEncode.wgsl — Core-legal BC3 (DXT5) 4x4 block 3D slice encoder
// for compressed 3D sliced cloud noise textures (Wave 14A).
//
// Dispatches 3D `(blocksX, blocksY, depth)` in a single pass with a 256-byte
// aligned `rowStrideU32` (`bytesPerRow / 4`), emitting one 16-byte (4 x u32)
// BC3 block per 4x4 texel footprint into `outBlocks`:
//   words 0..1: 8-byte interpolated alpha block (min/max alpha + 3-bit indices)
//   words 2..3: 8-byte RGB565 endpoints + 2-bit selector indices

struct Bc3EncodeParams {
  width: u32,
  height: u32,
  depth: u32,
  rowStrideU32: u32,
};

@group(0) @binding(0) var<uniform> u: Bc3EncodeParams;
@group(0) @binding(1) var srcTex: texture_3d<f32>;
@group(0) @binding(2) var<storage, read_write> outBlocks: array<u32>;

fn packRgb565(c: vec3<f32>) -> u32 {
  let r = u32(clamp(round(c.r * 31.0), 0.0, 31.0));
  let g = u32(clamp(round(c.g * 63.0), 0.0, 63.0));
  let b = u32(clamp(round(c.b * 31.0), 0.0, 31.0));
  return (r << 11u) | (g << 5u) | b;
}

@compute @workgroup_size(8, 8, 1)
fn encodeBc3Slice(@builtin(global_invocation_id) gid: vec3<u32>) {
  let blocksX = max(1u, (u.width + 3u) >> 2u);
  let blocksY = max(1u, (u.height + 3u) >> 2u);
  if (gid.x >= blocksX || gid.y >= blocksY || gid.z >= u.depth) {
    return;
  }

  let baseX = gid.x * 4u;
  let baseY = gid.y * 4u;
  let sliceZ = i32(gid.z);
  var minRgb = vec3<f32>(1.0);
  var maxRgb = vec3<f32>(0.0);
  var minA: f32 = 1.0;
  var maxA: f32 = 0.0;
  var texels: array<vec4<f32>, 16>;

  for (var py: u32 = 0u; py < 4u; py++) {
    for (var px: u32 = 0u; px < 4u; px++) {
      let sx = i32(min(baseX + px, u.width - 1u));
      let sy = i32(min(baseY + py, u.height - 1u));
      let c = clamp(textureLoad(srcTex, vec3<i32>(sx, sy, sliceZ), 0), vec4<f32>(0.0), vec4<f32>(1.0));
      let idx = py * 4u + px;
      texels[idx] = c;
      minRgb = min(minRgb, c.rgb);
      maxRgb = max(maxRgb, c.rgb);
      minA = min(minA, c.a);
      maxA = max(maxA, c.a);
    }
  }

  let a0 = u32(clamp(round(maxA * 255.0), 0.0, 255.0));
  let a1 = u32(clamp(round(minA * 255.0), 0.0, 255.0));
  let aSpan = max(1.0 / 255.0, maxA - minA);
  var alphaBitsLo: u32 = a0 | (a1 << 8u);
  var alphaBitsHi: u32 = 0u;
  var rgbIndices: u32 = 0u;

  var c0 = packRgb565(maxRgb);
  var c1 = packRgb565(minRgb);
  if (c0 < c1) {
    let tmp = c0;
    c0 = c1;
    c1 = tmp;
  }
  let rgbSpan = max(vec3<f32>(1.0 / 255.0), maxRgb - minRgb);

  for (var i: u32 = 0u; i < 16u; i++) {
    let aNorm = clamp((texels[i].a - minA) / aSpan, 0.0, 1.0);
    let qA = select(u32(clamp(round((1.0 - aNorm) * 7.0), 0.0, 7.0)), 0u, a0 == a1);
    let bitPos = 16u + i * 3u;
    if (bitPos < 32u) {
      alphaBitsLo |= (qA << bitPos);
      if (bitPos + 3u > 32u) {
        alphaBitsHi |= (qA >> (32u - bitPos));
      }
    } else {
      alphaBitsHi |= (qA << (bitPos - 32u));
    }

    let luma = dot(clamp((texels[i].rgb - minRgb) / rgbSpan, vec3<f32>(0.0), vec3<f32>(1.0)), vec3<f32>(0.299, 0.587, 0.114));
    var codeRgb: u32 = 1u;
    if (luma > 0.75) {
      codeRgb = 0u;
    } else if (luma > 0.5) {
      codeRgb = 2u;
    } else if (luma > 0.25) {
      codeRgb = 3u;
    }
    rgbIndices |= (codeRgb << (i * 2u));
  }

  let sliceOffsetU32 = gid.z * blocksY * u.rowStrideU32;
  let dst = sliceOffsetU32 + gid.y * u.rowStrideU32 + gid.x * 4u;
  outBlocks[dst + 0u] = alphaBitsLo;
  outBlocks[dst + 1u] = alphaBitsHi;
  outBlocks[dst + 2u] = c0 | (c1 << 16u);
  outBlocks[dst + 3u] = rgbIndices;
}
