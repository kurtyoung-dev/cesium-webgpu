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

fn samplePrevFoamBilinear(posTexel: vec2<f32>, layer: i32, n: i32) -> f32 {
  let bx = floor(posTexel.x);
  let by = floor(posTexel.y);
  let fx = posTexel.x - bx;
  let fy = posTexel.y - by;
  let ix0 = wrapCoord(i32(bx), n);
  let iy0 = wrapCoord(i32(by), n);
  let ix1 = wrapCoord(ix0 + 1, n);
  let iy1 = wrapCoord(iy0 + 1, n);

  let f00 = textureLoad(PrevFoam, vec2<i32>(ix0, iy0), layer, 0).x;
  let f10 = textureLoad(PrevFoam, vec2<i32>(ix1, iy0), layer, 0).x;
  let f01 = textureLoad(PrevFoam, vec2<i32>(ix0, iy1), layer, 0).x;
  let f11 = textureLoad(PrevFoam, vec2<i32>(ix1, iy1), layer, 0).x;

  let top = f00 + (f10 - f00) * fx;
  let bot = f01 + (f11 - f01) * fx;
  return top + (bot - top) * fy;
}

fn samplePrevFoamFreshnessBilinear(posTexel: vec2<f32>, layer: i32, n: i32) -> f32 {
  let bx = floor(posTexel.x);
  let by = floor(posTexel.y);
  let fx = posTexel.x - bx;
  let fy = posTexel.y - by;
  let ix0 = wrapCoord(i32(bx), n);
  let iy0 = wrapCoord(i32(by), n);
  let ix1 = wrapCoord(ix0 + 1, n);
  let iy1 = wrapCoord(iy0 + 1, n);

  let f00 = textureLoad(PrevFoam, vec2<i32>(ix0, iy0), layer, 0).w;
  let f10 = textureLoad(PrevFoam, vec2<i32>(ix1, iy0), layer, 0).w;
  let f01 = textureLoad(PrevFoam, vec2<i32>(ix0, iy1), layer, 0).w;
  let f11 = textureLoad(PrevFoam, vec2<i32>(ix1, iy1), layer, 0).w;

  let top = f00 + (f10 - f00) * fx;
  let bot = f01 + (f11 - f01) * fx;
  return top + (bot - top) * fy;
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
  let driftScale = 0.03 * params.windSpeed * dtPos * texelsPerMeter;
  let backPos = vec2<f32>(
    f32(id.x) - params.windX * driftScale,
    f32(id.y) - params.windZ * driftScale,
  );

  let advectedPrev = samplePrevFoamBilinear(backPos, layer, n);
  let decayFactor = exp(-dtPos / max(params.decayTau, 1.0e-3));
  let dissipated = select(
    advectedPrev * decayFactor,
    0.0,
    params.resetFlag != 0u,
  );

  let disp = textureLoad(Displacement, coord, layer, 0);
  let injected = clamp(disp.w * params.foamStrength, 0.0, 1.0);
  let combined = max(dissipated, dissipated * 0.65 + injected * 0.85);
  let nextFoam = clamp(combined, 0.0, 1.0);

  let prevFresh = samplePrevFoamFreshnessBilinear(backPos, layer, n);
  let freshDecay = exp(-dtPos * 1.6);
  let advectedFresh = select(prevFresh * freshDecay, 0.0, params.resetFlag != 0u);
  let nextFresh = clamp(max(advectedFresh * 0.72, injected), 0.0, 1.0);

  textureStore(
    NextFoam,
    coord,
    layer,
    vec4<f32>(nextFoam, injected, dissipated, nextFresh),
  );
}
