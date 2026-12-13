// Compute splat + workgroup-privatized kernels for 64x32x64 log2-luminance bilateral grid.

struct LocalToneParams {
  // x: width, y: height, z: minLog2Luma, w: invLog2Range
  dimsAndRange: vec4<f32>,
  // x: contrastStrength, y: detailPreserve, z: shadowLift, w: highlightProtect
  shaping: vec4<f32>,
};

@group(0) @binding(0) var hdrColorTex: texture_2d<f32>;
@group(0) @binding(1) var<storage, read_write> gridData: array<atomic<i32>>;
@group(0) @binding(2) var<uniform> params: LocalToneParams;

const GRID_X: u32 = 64u;
const GRID_Y: u32 = 32u;
const GRID_Z: u32 = 64u;
const FIXED_SCALE: f32 = 256.0;

var<workgroup> wgBinKey: array<atomic<i32>, 64>;
var<workgroup> wgBinSum: array<atomic<i32>, 64>;
var<workgroup> wgBinWeight: array<atomic<i32>, 64>;

fn gridCell(gx: u32, gy: u32, gz: u32) -> u32 {
  return (gz * GRID_Y + gy) * GRID_X + gx;
}

@compute @workgroup_size(8, 8, 1)
fn clearMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx = gid.x + gid.y * (GRID_X * GRID_Y);
  let total = GRID_X * GRID_Y * GRID_Z;
  if (idx >= total) {
    return;
  }
  let base = idx * 2u;
  atomicStore(&gridData[base], 0);
  atomicStore(&gridData[base + 1u], 0);
}

@compute @workgroup_size(8, 8, 1)
fn splatMain(
  @builtin(global_invocation_id) gid: vec3<u32>,
  @builtin(local_invocation_index) lid: u32,
) {
  atomicStore(&wgBinKey[lid], -1);
  atomicStore(&wgBinSum[lid], 0);
  atomicStore(&wgBinWeight[lid], 0);
  workgroupBarrier();

  let w = u32(max(params.dimsAndRange.x, 1.0));
  let h = u32(max(params.dimsAndRange.y, 1.0));
  if (gid.x < w && gid.y < h) {
    let c = textureLoad(hdrColorTex, vec2<i32>(i32(gid.x), i32(gid.y)), 0).rgb;
    let luma = max(dot(c, vec3<f32>(0.2126, 0.7152, 0.0722)), 1.0e-5);
    let logL = log2(luma);
    let t = clamp((logL - params.dimsAndRange.z) * params.dimsAndRange.w, 0.0, 0.999);
    let gx = min((gid.x * GRID_X) / w, GRID_X - 1u);
    let gy = min((gid.y * GRID_Y) / h, GRID_Y - 1u);
    let gz = min(u32(t * f32(GRID_Z)), GRID_Z - 1u);
    let cell = i32(gridCell(gx, gy, gz));
    let fixedVal = i32(clamp(logL * FIXED_SCALE, -32768.0, 32768.0));

    var slot = u32(cell) & 63u;
    for (var probe: u32 = 0u; probe < 64u; probe = probe + 1u) {
      let res = atomicCompareExchangeWeak(&wgBinKey[slot], -1, cell);
      if (res.exchanged || res.old_value == cell) {
        atomicAdd(&wgBinSum[slot], fixedVal);
        atomicAdd(&wgBinWeight[slot], i32(FIXED_SCALE));
        break;
      }
      slot = (slot + 1u) & 63u;
    }
  }

  workgroupBarrier();

  let claimed = atomicLoad(&wgBinKey[lid]);
  if (claimed >= 0) {
    let base = u32(claimed) * 2u;
    atomicAdd(&gridData[base], atomicLoad(&wgBinSum[lid]));
    atomicAdd(&gridData[base + 1u], atomicLoad(&wgBinWeight[lid]));
  }
}
