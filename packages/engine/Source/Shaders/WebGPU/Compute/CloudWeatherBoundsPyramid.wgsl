// CloudWeatherBoundsPyramid.wgsl — Exact 2D min/max RGBA8 pooling kernel
// matching WebGPUCloudWeatherBounds.ts (R=max, G=max, B=min, A=max) so regional
// weather coverage envelopes can downsample without stalling the CPU.

struct WeatherBoundsPoolParams {
  srcWidth: u32,
  srcHeight: u32,
  dstWidth: u32,
  dstHeight: u32,
};

@group(0) @binding(0) var<uniform> params: WeatherBoundsPoolParams;
@group(0) @binding(1) var<storage, read> srcTexels: array<u32>;
@group(0) @binding(2) var<storage, read_write> dstTexels: array<u32>;

@compute @workgroup_size(8, 8)
fn poolCloudWeatherBounds(@builtin(global_invocation_id) gid: vec3<u32>) {
  let dx = gid.x;
  let dy = gid.y;
  if (dx >= params.dstWidth || dy >= params.dstHeight) {
    return;
  }

  let syStart = (dy * params.srcHeight + params.dstHeight - 1u) / params.dstHeight;
  let syEnd = min(
    params.srcHeight,
    ((dy + 1u) * params.srcHeight + params.dstHeight - 1u) / params.dstHeight,
  );
  let sxStart = (dx * params.srcWidth + params.dstWidth - 1u) / params.dstWidth;
  let sxEnd = min(
    params.srcWidth,
    ((dx + 1u) * params.srcWidth + params.dstWidth - 1u) / params.dstWidth,
  );

  var rMax: u32 = 0u;
  var gMax: u32 = 0u;
  var bMin: u32 = 255u;
  var aMax: u32 = 0u;

  for (var sy: u32 = syStart; sy < syEnd; sy++) {
    let rowOff = sy * params.srcWidth;
    for (var sx: u32 = sxStart; sx < sxEnd; sx++) {
      let packed = srcTexels[rowOff + sx];
      rMax = max(rMax, packed & 0xffu);
      gMax = max(gMax, (packed >> 8u) & 0xffu);
      bMin = min(bMin, (packed >> 16u) & 0xffu);
      aMax = max(aMax, (packed >> 24u) & 0xffu);
    }
  }

  let outPacked =
    (rMax & 0xffu) |
    ((gMax & 0xffu) << 8u) |
    ((bMin & 0xffu) << 16u) |
    ((aMax & 0xffu) << 24u);
  dstTexels[dy * params.dstWidth + dx] = outPacked;
}
