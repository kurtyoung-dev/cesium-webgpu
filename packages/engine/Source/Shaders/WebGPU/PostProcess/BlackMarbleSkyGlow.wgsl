// Four-altitude Black Marble night city skyglow atmospheric scattering domes.

struct SkyGlowUniforms {
  inverseProjection: mat4x4<f32>,
  inverseViewRotation: mat4x4<f32>,
  // x: nightFactor [0..1], y: intensity, z: count (0..8), w: cameraAltitudeMeters
  params: vec4<f32>,
  // x: nearClipZ (1.0 Reverse-Z, 0.0 Forward/Log)
  flags: vec4<f32>,
  // RTE city centers (.xyz) and signed radiance (.w, negative = cooler LED tint)
  contributors: array<vec4<f32>, 8>,
};

@group(0) @binding(0) var inputTex: texture_2d<f32>;
@group(0) @binding(1) var texSampler: sampler;
@group(0) @binding(2) var<uniform> glow: SkyGlowUniforms;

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

@fragment
fn fragmentMain(input: VertexOutput) -> @location(0) vec4<f32> {
  let uv = input.uv;
  let color = textureSampleLevel(inputTex, texSampler, uv, 0.0).rgb;
  let nightGate = clamp(glow.params.x * glow.params.y, 0.0, 2.0);
  let count = i32(clamp(glow.params.z, 0.0, 8.0));
  if (nightGate <= 1.0e-5 || count <= 0) {
    return vec4<f32>(color, 1.0);
  }

  // FP32-safe RTE eye-ray reconstruction matching ColdOptics.wgsl (zero Earth-scale subtraction).
  let ndc = vec2<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
  let eyeH = glow.inverseProjection * vec4<f32>(ndc, glow.flags.x, 1.0);
  let eyeDir = normalize(eyeH.xyz / max(abs(eyeH.w), 1.0e-7));
  let rayDir = normalize((glow.inverseViewRotation * vec4<f32>(eyeDir, 0.0)).xyz);

  // Convolve four atmospheric altitude kernels (0, 1.5, 4.5, 15 km)
  let h = max(glow.params.w, 0.0);
  let altWeight =
    0.42 * exp(-h / 1800.0) +
    0.30 * exp(-abs(h - 1500.0) / 3500.0) +
    0.19 * exp(-abs(h - 4500.0) / 7000.0) +
    0.09 * exp(-abs(h - 15000.0) / 14000.0);

  var domeLight = vec3<f32>(0.0);
  let sodiumRgb = vec3<f32>(1.0, 0.62, 0.24);
  let ledRgb = vec3<f32>(0.88, 0.78, 0.62);
  for (var i: i32 = 0; i < 8; i++) {
    if (i >= count) { break; }
    let c = glow.contributors[i];
    let toCity = c.xyz;
    let dist = max(length(toCity), 1.0);
    let dirToCity = toCity / dist;
    let align = max(dot(rayDir, dirToCity), 0.0);
    // Broad Rayleigh/Mie dome lobe strongest toward horizon glow over cities
    let halo = pow(align, 6.0) * 0.65 + pow(align, 2.0) * 0.35;
    let atten = 1.0 / (1.0 + dist * dist * 1.2e-10);
    let rad = abs(c.w);
    let tint = select(ledRgb, sodiumRgb, c.w >= 0.0);
    domeLight += tint * (rad * halo * atten * altWeight);
  }
  return vec4<f32>(color + domeLight * (nightGate * 0.28), 1.0);
}
