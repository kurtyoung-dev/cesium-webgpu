// Wave-optical Airy rainbow post-process sampling 256x4 spectral interference LUT.

struct AiryRainbowUniforms {
  inverseProjection: mat4x4<f32>,
  inverseViewRotation: mat4x4<f32>,
  // xyz: sunDirWC (toward sun), w: intensity
  sunAndIntensity: vec4<f32>,
  // x: dropletRadiusMm, y: moistureDensity, z: nearPlane, w: depthMode (0=Fwd, 1=Log, 2=RevZ)
  optics: vec4<f32>,
};

@group(0) @binding(0) var inputTex: texture_2d<f32>;
@group(0) @binding(1) var depthTex: texture_2d<f32>;
@group(0) @binding(2) var lutTex: texture_2d<f32>;
@group(0) @binding(3) var texSampler: sampler;
@group(0) @binding(4) var<uniform> cfg: AiryRainbowUniforms;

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

fn sampleAiryLut(angleDeg: f32, radiusMm: f32) -> vec4<f32> {
  let u = clamp((angleDeg - 38.0) / 16.0, 0.0, 1.0) * 255.0;
  let v = clamp((radiusMm - 0.15) / 1.30, 0.0, 1.0) * 3.0;
  let c0 = i32(floor(u));
  let c1 = min(c0 + 1, 255);
  let r0 = i32(floor(v));
  let r1 = min(r0 + 1, 3);
  let fx = u - f32(c0);
  let fy = v - f32(r0);
  let a00 = textureLoad(lutTex, vec2<i32>(c0, r0), 0);
  let a10 = textureLoad(lutTex, vec2<i32>(c1, r0), 0);
  let a01 = textureLoad(lutTex, vec2<i32>(c0, r1), 0);
  let a11 = textureLoad(lutTex, vec2<i32>(c1, r1), 0);
  return mix(mix(a00, a10, fx), mix(a01, a11, fx), fy);
}

@fragment
fn fragmentMain(input: VertexOutput) -> @location(0) vec4<f32> {
  let uv = input.uv;
  let color = textureSampleLevel(inputTex, texSampler, uv, 0.0).rgb;
  let strength = cfg.sunAndIntensity.w * cfg.optics.y;
  if (strength <= 1.0e-5) {
    return vec4<f32>(color, 1.0);
  }
  let dims = vec2<i32>(textureDimensions(depthTex));
  let dCoord = clamp(vec2<i32>(uv * vec2<f32>(dims)), vec2<i32>(0), max(dims - vec2<i32>(1), vec2<i32>(0)));
  let rawDepth = textureLoad(depthTex, dCoord, 0).r;
  let isReverseZ = cfg.optics.w > 1.5;
  let isSky = select(rawDepth >= 0.9999, rawDepth <= 1.0e-7, isReverseZ);
  let depthWeight = select(
    0.45 + 0.55 * select(clamp(rawDepth, 0.0, 1.0), clamp(1.0 - rawDepth, 0.0, 1.0), isReverseZ),
    1.0,
    isSky,
  );

  // FP32-safe RTE eye-ray reconstruction matching ColdOptics.wgsl (zero Earth-scale subtraction).
  let ndc = vec2<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
  let nearClipZ = select(0.0, 1.0, isReverseZ);
  let eyeH = cfg.inverseProjection * vec4<f32>(ndc, nearClipZ, 1.0);
  let eyeDir = normalize(eyeH.xyz / max(abs(eyeH.w), 1.0e-7));
  let rayDir = normalize((cfg.inverseViewRotation * vec4<f32>(eyeDir, 0.0)).xyz);

  let sunDir = normalize(cfg.sunAndIntensity.xyz);
  let cosAnti = clamp(dot(rayDir, -sunDir), -1.0, 1.0);
  let angleDeg = acos(cosAnti) * 57.2957795;
  if (angleDeg < 38.0 || angleDeg > 54.0) {
    return vec4<f32>(color, 1.0);
  }

  let lut = sampleAiryLut(angleDeg, cfg.optics.x);
  let alexanderScale = 1.0 - lut.a * clamp(strength, 0.0, 1.0);
  let bowRadiance = lut.rgb * (strength * depthWeight * 0.55);
  return vec4<f32>(color * alexanderScale + bowRadiance, 1.0);
}
