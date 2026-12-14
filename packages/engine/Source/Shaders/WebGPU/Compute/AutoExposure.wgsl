// AutoExposure.wgsl — GPU 64-bin log-luminance histogram EV100 auto-exposure.
//
// Wave F upgrade: replaces naive arithmetic-mean reduction (which lets a single
// sun-disk pixel crush dark terrain/ocean) with center-weighted geometric log2
// tile luminance in Pass 1 and a 64-bin shared-memory atomic log-luminance
// histogram with [15%, 92%] percentile trimming + asymmetric Frostbite eye
// adaptation in Pass 2. Preserves the exact 4-binding layout and both core and
// subgroup entry points.

struct Params {
  width: u32,
  height: u32,
  tileCountX: u32,
  tileCountY: u32,
  minLuminance: f32,
  maxLuminance: f32,
  adaptationRate: f32, // 1 / (fps × seconds), e.g. 1/(60×1.5) ≈ 0.011
  _pad: f32,
};

@group(0) @binding(0) var inputTexture: texture_2d<f32>;
@group(0) @binding(1) var<storage, read_write> intermediate: array<f32>;
@group(0) @binding(2) var<storage, read_write> result: array<f32>;
@group(0) @binding(3) var<uniform> params: Params;

const LOG2_LUM_MIN: f32 = -8.0;
const LOG2_LUM_MAX: f32 = 8.0;
const LOG2_LUM_INV_RANGE: f32 = 1.0 / (LOG2_LUM_MAX - LOG2_LUM_MIN);
const HIST_BINS: u32 = 64u;

var<workgroup> tileLumens: array<f32, 256>;
var<workgroup> tileWeights: array<f32, 256>;
var<workgroup> histBins: array<atomic<u32>, 64>;

fn luminance(color: vec3<f32>) -> f32 {
  return dot(color, vec3<f32>(0.2126, 0.7152, 0.0722));
}

fn centerMeteringWeight(px: u32, py: u32) -> f32 {
  let u = (f32(px) + 0.5) / max(f32(params.width), 1.0) - 0.5;
  let v = (f32(py) + 0.5) / max(f32(params.height), 1.0) - 0.5;
  return 0.42 + 0.58 * exp(-(u * u + v * v) * 3.2);
}

fn logLumToBin(logLum: f32) -> u32 {
  let norm = clamp((logLum - LOG2_LUM_MIN) * LOG2_LUM_INV_RANGE, 0.0, 0.9999);
  return min(u32(norm * f32(HIST_BINS)), HIST_BINS - 1u);
}

fn binToLogLum(bin: u32) -> f32 {
  let frac = (f32(bin) + 0.5) / f32(HIST_BINS);
  return LOG2_LUM_MIN + frac * (LOG2_LUM_MAX - LOG2_LUM_MIN);
}

fn resolveHistogramAndAdapt(totalTiles: u32) {
  let lowCut = f32(totalTiles) * 0.15;
  let highCut = f32(totalTiles) * 0.92;
  var cumCount: f32 = 0.0;
  var weightedLogSum: f32 = 0.0;
  var keptWeight: f32 = 0.0;
  for (var b: u32 = 0u; b < HIST_BINS; b = b + 1u) {
    let binCount = f32(atomicLoad(&histBins[b]));
    let nextCount = cumCount + binCount;
    let keepLo = max(cumCount, lowCut);
    let keepHi = min(nextCount, highCut);
    let kept = max(keepHi - keepLo, 0.0);
    if (kept > 0.0) {
      weightedLogSum += kept * binToLogLum(b);
      keptWeight += kept;
    }
    cumCount = nextCount;
  }
  let meanLogLum = select(
    -1.0,
    weightedLogSum / max(keptWeight, 1.0),
    keptWeight > 0.0,
  );
  // Calibrate geometric log2 mean (~0.18-0.25 outdoors) to Cesium's 1.0/avgLum
  // tonemapper convention (matching WebGPUAutoExposure's 0.5 neutral baseline).
  let targetLuminance = clamp(exp2(meanLogLum) * 2.4, params.minLuminance, params.maxLuminance);
  let rawPrev = result[0];
  if (rawPrev <= 0.0) {
    result[0] = targetLuminance;
    return;
  }
  let previous = clamp(rawPrev, params.minLuminance, params.maxLuminance);
  // Frostbite asymmetric eye adaptation: bright adaptation responds ~1.75x faster
  // than dark adaptation so exiting cloud shadows feels crisp and cinematic.
  let rateScale = select(0.85, 1.75, targetLuminance > previous);
  let rate = clamp(params.adaptationRate * rateScale, 0.0, 1.0);
  let smoothed = previous + (targetLuminance - previous) * rate;
  result[0] = clamp(smoothed, params.minLuminance, params.maxLuminance);
}

// Pass 1: each 16×16 workgroup computes center-weighted geometric log2 luminance.
// Dispatch: ceil(width/16) × ceil(height/16) × 1
@compute @workgroup_size(16, 16, 1)
fn pass1(
  @builtin(global_invocation_id) gid: vec3<u32>,
  @builtin(local_invocation_index) lid: u32,
  @builtin(workgroup_id) wgid: vec3<u32>,
) {
  var wLogLum: f32 = 0.0;
  var w: f32 = 0.0;
  if (gid.x < params.width && gid.y < params.height) {
    let color = textureLoad(inputTexture, vec2<i32>(i32(gid.x), i32(gid.y)), 0).rgb;
    let lum = clamp(luminance(max(color, vec3<f32>(0.0))), exp2(LOG2_LUM_MIN), exp2(LOG2_LUM_MAX));
    w = centerMeteringWeight(gid.x, gid.y);
    wLogLum = log2(lum) * w;
  }
  tileLumens[lid] = wLogLum;
  tileWeights[lid] = w;
  workgroupBarrier();

  for (var stride: u32 = 128u; stride > 0u; stride >>= 1u) {
    if (lid < stride) {
      tileLumens[lid] += tileLumens[lid + stride];
      tileWeights[lid] += tileWeights[lid + stride];
    }
    workgroupBarrier();
  }

  if (lid == 0u) {
    let tileIndex = wgid.y * params.tileCountX + wgid.x;
    intermediate[tileIndex] = tileLumens[0] / max(tileWeights[0], 1.0e-5);
  }
}

// Pass 2: builds 64-bin shared-memory log-luminance histogram across all tiles,
// trims [15%, 92%] outliers, and writes EV100-adapted luminance to result[0].
// Dispatch: 1 × 1 × 1
@compute @workgroup_size(256, 1, 1)
fn pass2(
  @builtin(local_invocation_index) lid: u32,
) {
  if (lid < HIST_BINS) {
    atomicStore(&histBins[lid], 0u);
  }
  workgroupBarrier();

  let totalTiles = params.tileCountX * params.tileCountY;
  var idx = lid;
  while (idx < totalTiles) {
    let bin = logLumToBin(intermediate[idx]);
    atomicAdd(&histBins[bin], 1u);
    idx += 256u;
  }
  workgroupBarrier();

  if (lid == 0u) {
    resolveHistogramAndAdapt(totalTiles);
  }
}

//>>// __SUBGROUP_BLOCK_START__
@compute @workgroup_size(256, 1, 1)
fn pass1Subgroups(
  @builtin(local_invocation_index) lid: u32,
  @builtin(workgroup_id) wgid: vec3<u32>,
  @builtin(subgroup_invocation_id) sgId: u32,
  @builtin(subgroup_size) sgSize: u32,
) {
  let gid = vec2<u32>(wgid.x * 16u + (lid & 15u), wgid.y * 16u + (lid >> 4u));
  var wLogLum: f32 = 0.0;
  var w: f32 = 0.0;
  if (gid.x < params.width && gid.y < params.height) {
    let color = textureLoad(inputTexture, vec2<i32>(i32(gid.x), i32(gid.y)), 0).rgb;
    let lum = clamp(luminance(max(color, vec3<f32>(0.0))), exp2(LOG2_LUM_MIN), exp2(LOG2_LUM_MAX));
    w = centerMeteringWeight(gid.x, gid.y);
    wLogLum = log2(lum) * w;
  }

  let sgSumL = subgroupAdd(wLogLum);
  let sgSumW = subgroupAdd(w);
  let safeSgSize = max(sgSize, 1u);
  if (sgId == 0u) {
    tileLumens[lid / safeSgSize] = sgSumL;
    tileWeights[lid / safeSgSize] = sgSumW;
  }
  workgroupBarrier();

  if (lid == 0u) {
    let numSubgroups = (256u + safeSgSize - 1u) / safeSgSize;
    var totalL: f32 = 0.0;
    var totalW: f32 = 0.0;
    for (var s: u32 = 0u; s < numSubgroups; s++) {
      totalL += tileLumens[s];
      totalW += tileWeights[s];
    }
    let tileIndex = wgid.y * params.tileCountX + wgid.x;
    intermediate[tileIndex] = totalL / max(totalW, 1.0e-5);
  }
}

@compute @workgroup_size(256, 1, 1)
fn pass2Subgroups(
  @builtin(local_invocation_index) lid: u32,
  @builtin(subgroup_invocation_id) sgId: u32,
  @builtin(subgroup_size) sgSize: u32,
) {
  let _unusedSg = sgId + sgSize;
  if (lid < HIST_BINS) {
    atomicStore(&histBins[lid], 0u);
  }
  workgroupBarrier();

  let totalTiles = params.tileCountX * params.tileCountY;
  var idx = lid;
  while (idx < totalTiles) {
    let bin = logLumToBin(intermediate[idx]);
    atomicAdd(&histBins[bin], 1u);
    idx += 256u;
  }
  workgroupBarrier();

  if (lid == 0u) {
    resolveHistogramAndAdapt(totalTiles);
  }
}
//>>// __SUBGROUP_BLOCK_END__
