// Optical camera-lens rain droplets with capillary Furmidge slip advection and refraction.

struct LensRainUniforms {
  // x: timeSeconds, y: intensity, z: aspectRatio, w: defocusRadius
  params: vec4<f32>,
  // x: gravityScreenX, y: gravityScreenY, z: windSlipX, w: dropletDensity
  slip: vec4<f32>,
};

@group(0) @binding(0) var inputTex: texture_2d<f32>;
@group(0) @binding(1) var texSampler: sampler;
@group(0) @binding(2) var<uniform> rain: LensRainUniforms;

struct VertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vertexMain(@builtin(vertex_index) vertexIndex: u32) -> VertexOutput {
  var out: VertexOutput;
  let x = f32(i32(vertexIndex & 1u) * 4 - 1);
  let y = f32(i32(vertexIndex >> 1u) * 4 - 1);
  out.position = vec4<f32>(x, y, 0.0, 1.0);
  out.uv = vec2<f32>(x * 0.5 + 0.5, 1.0 - (y * 0.5 + 0.5));
  return out;
}

fn rainHash21(p: vec2<f32>) -> vec2<f32> {
  let q = vec2<f32>(dot(p, vec2<f32>(127.1, 311.7)), dot(p, vec2<f32>(269.5, 183.3)));
  return fract(sin(q) * 43758.5453);
}

fn evaluateDropLayer(uv: vec2<f32>, scale: f32, t: f32) -> vec3<f32> {
  let aspect = vec2<f32>(rain.params.z, 1.0);
  // Advect continuous grid before cell assignment so droplets never clip at cell boundaries.
  let fallRate = 0.22 + 0.12 * max(rain.slip.y, 0.0);
  let stAdv = uv * aspect * scale + vec2<f32>(rain.slip.z * t * 0.35, -t * fallRate);
  let cell = floor(stAdv);
  let h = rainHash21(cell);
  // Furmidge capillary micro-slip stays strictly inside cell margin (< 0.44)
  let cycle = fract(t * (0.25 + 0.30 * h.x) + h.y);
  let slipProfile = smoothstep(0.35, 0.95, cycle);
  let subOffsetY = (slipProfile - 0.5) * 0.18;
  let wobbleX = sin(cycle * 6.283 + h.x * 6.283) * 0.04 * slipProfile;

  let g = fract(stAdv) - vec2<f32>(0.5);
  let dropOffset = (h - vec2<f32>(0.5)) * 0.28 + vec2<f32>(wobbleX, subOffsetY);
  let dVec = g - dropOffset;
  let r = length(dVec * vec2<f32>(1.08, 0.90));
  let rad = 0.165 * clamp(0.68 + 0.32 * h.y, 0.55, 1.0);
  let mask = smoothstep(rad, rad * 0.55, r);
  let trail = smoothstep(0.06, 0.01, abs(dVec.x)) * smoothstep(0.30, 0.0, max(-dVec.y, 0.0)) * smoothstep(0.0, 0.24, dVec.y + 0.22) * 0.42 * slipProfile;
  let refr = (dVec / max(rad, 1.0e-3)) * mask;
  return vec3<f32>(refr.x, refr.y, clamp(mask + trail, 0.0, 1.0));
}

@fragment
fn fragmentMain(input: VertexOutput) -> @location(0) vec4<f32> {
  let uv = input.uv;
  let intensity = clamp(rain.params.y, 0.0, 1.0);
  if (intensity <= 1.0e-5) {
    return vec4<f32>(textureSampleLevel(inputTex, texSampler, uv, 0.0).rgb, 1.0);
  }
  let t = rain.params.x;
  let density = max(rain.slip.w, 6.0);
  let d1 = evaluateDropLayer(uv, density, t);
  let d2 = evaluateDropLayer(uv + vec2<f32>(0.37, 0.19), density * 1.65, t * 1.21 + 3.7);
  let combinedOffset = (d1.xy * 0.018 + d2.xy * 0.011) * intensity * max(rain.params.w, 1.0);
  let combinedMask = clamp((d1.z + d2.z * 0.7) * intensity, 0.0, 1.0);
  let refractedUv = clamp(uv - combinedOffset, vec2<f32>(0.001), vec2<f32>(0.999));
  let sharp = textureSampleLevel(inputTex, texSampler, refractedUv, 0.0).rgb;
  let blurred = (
    textureSampleLevel(inputTex, texSampler, clamp(refractedUv + vec2<f32>(0.0025, 0.0025), vec2<f32>(0.001), vec2<f32>(0.999)), 0.0).rgb +
    textureSampleLevel(inputTex, texSampler, clamp(refractedUv - vec2<f32>(0.0025, 0.0025), vec2<f32>(0.001), vec2<f32>(0.999)), 0.0).rgb
  ) * 0.5;
  let baseCol = textureSampleLevel(inputTex, texSampler, uv, 0.0).rgb;
  let dropCol = mix(sharp, blurred, 0.28) * (1.0 + 0.08 * d1.z);
  return vec4<f32>(mix(baseCol, dropCol, combinedMask), 1.0);
}
