// Temporal whitecap advection and exponential dissipation across the three
// spectral ocean cascades. Backtraces surface wind drift (~3% of 10 m wind
// speed) with periodic bilinear texel wrapping, applies exponential decay
// exp(-dt / tau), and injects fresh Jacobian crest-folding foam from
// Displacement.w into an rgba16float array texture.

struct FoamAdvectParams {
  size: u32,
  cascadeCount: u32,
  dt: f32,
  decayTau: f32,
  windX: f32,
  windZ: f32,
  windSpeed: f32,
  foamStrength: f32,
  cascadeLength0: f32,
  cascadeLength1: f32,
  cascadeLength2: f32,
  resetFlag: u32,
  firstLayer: u32,
  layerDt0: f32,
  layerDt1: f32,
  layerDt2: f32,
};

@group(0) @binding(0) var PrevFoam: texture_2d_array<f32>;
@group(0) @binding(1) var Displacement: texture_2d_array<f32>;
@group(0) @binding(2) var NextFoam: texture_storage_2d_array<rgba16float, write>;
@group(0) @binding(3) var<uniform> params: FoamAdvectParams;

fn layerDtAt(layer: i32) -> f32 {
  if (layer == 0 && params.layerDt0 > 0.0) {
    return params.layerDt0;
  }
  if (layer == 1 && params.layerDt1 > 0.0) {
    return params.layerDt1;
  }
  if (layer == 2 && params.layerDt2 > 0.0) {
    return params.layerDt2;
  }
  return max(params.dt, 0.0);
}

fn cascadeLengthAt(layer: i32) -> f32 {
  if (layer == 0) {
    return max(params.cascadeLength0, 1.0);
  }
  if (layer == 1) {
    return max(params.cascadeLength1, 1.0);
  }
  return max(params.cascadeLength2, 1.0);
}

fn wrapCoord(c: i32, n: i32) -> i32 {
  let m = c % n;
  return select(m, m + n, m < 0);
}

fn samplePrevFoamAndFreshnessBilinear(
  posTexel: vec2<f32>,
  layer: i32,
  n: i32,
) -> vec2<f32> {
  let bx = floor(posTexel.x);
  let by = floor(posTexel.y);
  let fx = posTexel.x - bx;
  let fy = posTexel.y - by;
  let ix0 = wrapCoord(i32(bx), n);
  let iy0 = wrapCoord(i32(by), n);
  let ix1 = wrapCoord(ix0 + 1, n);
  let iy1 = wrapCoord(iy0 + 1, n);

  let t00 = textureLoad(PrevFoam, vec2<i32>(ix0, iy0), layer, 0);
  let t10 = textureLoad(PrevFoam, vec2<i32>(ix1, iy0), layer, 0);
  let t01 = textureLoad(PrevFoam, vec2<i32>(ix0, iy1), layer, 0);
  let t11 = textureLoad(PrevFoam, vec2<i32>(ix1, iy1), layer, 0);

  let f00 = vec2<f32>(t00.x, t00.w);
  let f10 = vec2<f32>(t10.x, t10.w);
  let f01 = vec2<f32>(t01.x, t01.w);
  let f11 = vec2<f32>(t11.x, t11.w);

  let top = f00 + (f10 - f00) * fx;
  let bot = f01 + (f11 - f01) * fx;
  return top + (bot - top) * fy;
}

fn samplePrevFoamAndFreshnessBfecc(
  posTexel: vec2<f32>,
  driftTexel: vec2<f32>,
  layer: i32,
  n: i32,
) -> vec2<f32> {
  let bx = floor(posTexel.x);
  let by = floor(posTexel.y);
  let fx = posTexel.x - bx;
  let fy = posTexel.y - by;
  let ix0 = wrapCoord(i32(bx), n);
  let iy0 = wrapCoord(i32(by), n);
  let ix1 = wrapCoord(ix0 + 1, n);
  let iy1 = wrapCoord(iy0 + 1, n);

  let t00 = textureLoad(PrevFoam, vec2<i32>(ix0, iy0), layer, 0);
  let t10 = textureLoad(PrevFoam, vec2<i32>(ix1, iy0), layer, 0);
  let t01 = textureLoad(PrevFoam, vec2<i32>(ix0, iy1), layer, 0);
  let t11 = textureLoad(PrevFoam, vec2<i32>(ix1, iy1), layer, 0);

  let f00 = vec2<f32>(t00.x, t00.w);
  let f10 = vec2<f32>(t10.x, t10.w);
  let f01 = vec2<f32>(t01.x, t01.w);
  let f11 = vec2<f32>(t11.x, t11.w);

  let top = f00 + (f10 - f00) * fx;
  let bot = f01 + (f11 - f01) * fx;
  let phiBack = top + (bot - top) * fy;

  // Monotone-clamped Laplacian anti-diffusion along the advection direction:
  // zero bias on constant/linear fields, clamped strictly to [fMin, fMax] of
  // the 4-texel stencil so trailing cobweb filaments stay crisp with zero ringing.
  let fMin = min(min(f00, f10), min(f01, f11));
  let fMax = max(max(f00, f10), max(f01, f11));
  let driftLen = length(driftTexel);
  if (driftLen > 1.0e-4) {
    let stepDir = driftTexel / driftLen;
    let phiMinus = samplePrevFoamAndFreshnessBilinear(posTexel - stepDir, layer, n);
    let phiPlus = samplePrevFoamAndFreshnessBilinear(posTexel + stepDir, layer, n);
    let antiDiff = phiBack + 0.35 * (phiBack - 0.5 * (phiMinus + phiPlus));
    return clamp(antiDiff, fMin, fMax);
  }
  return phiBack;
}

@compute @workgroup_size(8, 8, 1)
fn advectFoam(@builtin(global_invocation_id) id: vec3<u32>) {
  if (
    id.x >= params.size ||
    id.y >= params.size ||
    id.z >= params.cascadeCount
  ) {
    return;
  }

  let n = i32(params.size);
  let layer = i32(id.z);
  let coord = vec2<i32>(i32(id.x), i32(id.y));
  if (id.z < params.firstLayer && params.resetFlag == 0u) {
    let preserved = textureLoad(PrevFoam, coord, layer, 0);
    textureStore(NextFoam, coord, layer, preserved);
    return;
  }

  let lengthM = cascadeLengthAt(layer);
  let dtPos = max(layerDtAt(layer), 0.0);
  let texelsPerMeter = f32(params.size) / lengthM;
  let driftScale = 0.085 * params.windSpeed * dtPos * texelsPerMeter;
  let driftTexel = vec2<f32>(params.windX * driftScale, params.windZ * driftScale);
  let backPos = vec2<f32>(f32(id.x), f32(id.y)) - driftTexel;

  let prevPair = samplePrevFoamAndFreshnessBfecc(backPos, driftTexel, layer, n);
  // Keep cascade 0 (macro swell) foam decay exact; accelerate micro-cascade
  // (67 m / 11 m) foam decay 0.45x and gate injection by crest height so
  // small chop never floods deep troughs with milky foam soup.
  let layerTauScale = select(1.65, 0.92, layer > 0);
  let decayFactor = exp(-dtPos / max(params.decayTau * layerTauScale, 1.0e-3));
  let dissipated = select(
    prevPair.x * decayFactor,
    0.0,
    params.resetFlag != 0u,
  );

  let disp = textureLoad(Displacement, coord, layer, 0);
  let crestGate = select(1.0, smoothstep(0.02, 0.22, disp.y), layer > 0);
  let injected = clamp(disp.w * params.foamStrength * 1.05 * crestGate, 0.0, 1.0);
  let combined = max(dissipated, dissipated * 0.62 + injected * 0.92);
  let nextFoam = clamp(combined, 0.0, 1.0);

  let freshDecay = exp(-dtPos * 1.6);
  let advectedFresh = select(prevPair.y * freshDecay, 0.0, params.resetFlag != 0u);
  let nextFresh = clamp(max(advectedFresh * 0.72, injected), 0.0, 1.0);

  textureStore(
    NextFoam,
    coord,
    layer,
    vec4<f32>(nextFoam, injected, dissipated, nextFresh),
  );
}
