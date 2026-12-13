// Two-pass GPU procedural weather map generator matching Scene/Weather/ProceduralWeatherMap
// and Scene/Weather/WeatherMapSeam antimeridian periodicity + polar low-pass conventions.

struct WeatherGenUniforms {
  width: u32,
  height: u32,
  coarseCycles: u32,
  fineCycles: u32,
  polarLatThreshold: f32,
  _pad0: f32,
  _pad1: f32,
  _pad2: f32,
};

@group(0) @binding(0) var<uniform> params: WeatherGenUniforms;
@group(0) @binding(1) var rawWeatherOut: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(2) var rawWeatherIn: texture_2d<f32>;
@group(0) @binding(3) var finalWeatherOut: texture_storage_2d<rgba8unorm, write>;

fn wrapIndex(i: i32, period: i32) -> i32 {
  return ((i % period) + period) % period;
}

fn hash2Weather(x: i32, y: i32) -> f32 {
  let n = sin(f32(x) * 127.1 + f32(y) * 311.7) * 43758.5453;
  return fract(n);
}

fn periodicValueNoise2D(x: f32, y: f32, periodX: i32) -> f32 {
  let ix = i32(floor(x));
  let iy = i32(floor(y));
  let fx = x - floor(x);
  let fy = y - floor(y);
  let ux = fx * fx * (3.0 - 2.0 * fx);
  let uy = fy * fy * (3.0 - 2.0 * fy);
  let x0 = wrapIndex(ix, periodX);
  let x1 = wrapIndex(ix + 1, periodX);
  let a = hash2Weather(x0, iy);
  let b = hash2Weather(x1, iy);
  let c = hash2Weather(x0, iy + 1);
  let d = hash2Weather(x1, iy + 1);
  return mix(mix(a, b, ux), mix(c, d, ux), uy);
}

fn periodicFbm2D(x: f32, y: f32, basePeriodX: i32) -> f32 {
  var value: f32 = 0.0;
  var amp: f32 = 0.5;
  var freq: f32 = 1.0;
  var iFreq: i32 = 1;
  for (var octave: i32 = 0; octave < 5; octave = octave + 1) {
    value += amp * periodicValueNoise2D(x * freq, y * freq, basePeriodX * iFreq);
    freq *= 2.0;
    iFreq *= 2;
    amp *= 0.5;
  }
  return value;
}

@compute @workgroup_size(8, 8, 1)
fn generateProceduralWeather(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= params.width || gid.y >= params.height) {
    return;
  }
  let u = (f32(gid.x) + 0.5) / f32(params.width);
  let vv = (f32(gid.y) + 0.5) / f32(params.height);
  let coarse = periodicFbm2D(
    u * f32(params.coarseCycles),
    vv * f32(params.coarseCycles),
    i32(params.coarseCycles),
  );
  let fine = periodicFbm2D(
    u * f32(params.fineCycles),
    vv * f32(params.fineCycles),
    i32(params.fineCycles),
  );
  let combined = coarse * 0.7 + fine * 0.3;
  let t = clamp((combined - 0.42) / 0.18, 0.0, 1.0);
  let coverage = t * t * (3.0 - 2.0 * t);
  let neutral = 128.0 / 255.0;
  textureStore(
    rawWeatherOut,
    vec2<i32>(i32(gid.x), i32(gid.y)),
    vec4<f32>(coverage, neutral, 0.0, neutral),
  );
}

@compute @workgroup_size(64, 1, 1)
fn applyPolarLowPass(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= params.width || gid.y >= params.height) {
    return;
  }
  let w = i32(params.width);
  let x = i32(gid.x);
  let y = i32(gid.y);
  let vv = (f32(gid.y) + 0.5) / f32(params.height);
  let latAbs = abs((0.5 - vv) * 3.141592653589793);
  let cosLat = max(cos(latAbs), 1.0e-3);
  var filterWidth = i32(floor(1.0 / cosLat + 0.5));
  if (latAbs < params.polarLatThreshold || filterWidth <= 1) {
    let px = textureLoad(rawWeatherIn, vec2<i32>(x, y), 0);
    textureStore(finalWeatherOut, vec2<i32>(x, y), px);
    return;
  }
  filterWidth = min(filterWidth, w);
  let radius = min(filterWidth / 2, 32);
  var accum = vec4<f32>(0.0);
  var weightSum: f32 = 0.0;
  for (var dx: i32 = -32; dx <= 32; dx = dx + 1) {
    if (dx >= -radius && dx <= radius) {
      let sx = wrapIndex(x + dx, w);
      accum += textureLoad(rawWeatherIn, vec2<i32>(sx, y), 0);
      weightSum += 1.0;
    }
  }
  textureStore(finalWeatherOut, vec2<i32>(x, y), accum / max(weightSum, 1.0));
}
