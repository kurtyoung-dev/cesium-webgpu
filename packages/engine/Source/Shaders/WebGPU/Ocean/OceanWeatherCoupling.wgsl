// Modular storm-to-ocean raindrop concentric micro-ripples & storm spray boost.
// Registered as "chunks/ocean/oceanWeatherCoupling" in WebGPUWgslIncludeChunks.ts.

fn applyOceanStormRainNormal(
  worldNormal: vec3<f32>,
  surfEast: vec3<f32>,
  surfNorth: vec3<f32>,
  eastM: f32,
  northM: f32,
  timeSec: f32,
  rainRoughBoost: f32,
  eyeDist: f32,
) -> vec3<f32> {
  if (rainRoughBoost <= 0.004 || eyeDist > 850.0) {
    return worldNormal;
  }
  let rainStrength = clamp(rainRoughBoost * 12.5, 0.0, 1.0) * (1.0 - smoothstep(140.0, 850.0, eyeDist));
  // 2 staggered concentric ripple grids (0.9 m and 1.45 m cells) animated smoothly.
  var slopeE = 0.0;
  var slopeN = 0.0;
  for (var layer: i32 = 0; layer < 2; layer = layer + 1) {
    let scale = select(1.15, 0.72, layer == 1);
    let p = vec2<f32>(eastM, northM) * scale + vec2<f32>(f32(layer) * 17.3, f32(layer) * 9.1);
    let cell = floor(p);
    let f = fract(p) - vec2<f32>(0.5);
    let h = fract(sin(dot(cell, vec2<f32>(127.1, 311.7))) * 43758.5453);
    let phase = fract(timeSec * (1.45 + h * 0.65) + h);
    let r = length(f);
    let ringPos = phase * 0.48;
    let ring = sin((r - ringPos) * 44.0) * exp(-abs(r - ringPos) * 18.0) * (1.0 - phase);
    let dir = f / max(r, 1e-4);
    slopeE += dir.x * ring;
    slopeN += dir.y * ring;
  }
  let perturb = (surfEast * slopeE + surfNorth * slopeN) * (0.14 * rainStrength);
  return normalize(worldNormal + perturb);
}

fn evaluateOceanStormFoamBoost(
  rainRoughBoost: f32,
  cloudTransmittance: f32,
  fade: f32,
) -> f32 {
  if (rainRoughBoost <= 0.005) {
    return 0.0;
  }
  let stormW = clamp(rainRoughBoost * 12.5, 0.0, 1.0) * clamp(1.15 - cloudTransmittance, 0.25, 1.0);
  return stormW * 0.24 * fade;
}
