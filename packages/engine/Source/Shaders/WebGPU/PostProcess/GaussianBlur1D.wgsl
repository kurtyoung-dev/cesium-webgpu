// GaussianBlur1D — Separable 1D Gaussian blur for WebGPU
// Foundation shader used by bloom, SSAO blur, and depth-of-field.
// Uses incremental Gaussian computation (GPU Gems 3, Chapter 40).

//>>ifdef SHADER_F16
enable f16;
//>>endif

//>>include "chunks/functions/csm_fullscreenQuadVS"

struct BlurUniforms {
  // x = delta, y = sigma, z = direction (0=horizontal, 1=vertical), w = stepSize
  params: vec4<f32>,
  // x = 1/width, y = 1/height, z = pixelRatio, w = unused
  texelSize: vec4<f32>,
};

const SAMPLES: i32 = 8;
const TWO_PI: f32 = 6.283185307;
//>>ifdef SHADER_F16
const F16_MAX_HDR: f32 = 65000.0;
//>>endif

@group(0) @binding(0) var inputTexture: texture_2d<f32>;
@group(0) @binding(1) var inputSampler: sampler;
@group(0) @binding(2) var<uniform> blur: BlurUniforms;

//>>ifdef SHADER_F16
fn sampleF16(uv: vec2<f32>) -> vec4<f16> {
  let c = textureSample(inputTexture, inputSampler, uv);
  return vec4<f16>(clamp(c, vec4<f32>(0.0), vec4<f32>(F16_MAX_HDR)));
}

@fragment
fn fragmentMain(in: VertexOutput) -> @location(0) vec4<f32> {
  let delta = blur.params.x;
  let sigma = blur.params.y;
  let direction = blur.params.z;
  let stepSize = blur.params.w;

  let dir = vec2<f32>(1.0 - direction, direction);
  let step = vec2<f32>(stepSize * blur.texelSize.z) * blur.texelSize.xy;

  var g: vec3<f32>;
  g.x = 1.0 / (sqrt(TWO_PI) * sigma);
  g.y = exp((-0.5 * delta * delta) / (sigma * sigma));
  g.z = g.y * g.y;

  var result = sampleF16(in.uv) * f16(g.x);

  for (var i: i32 = 1; i < SAMPLES; i = i + 1) {
    g = vec3<f32>(g.x * g.y, g.y * g.z, g.z);

    let offset = f32(i) * dir * step;
    let w = f16(g.x);
    result += sampleF16(in.uv - offset) * w;
    result += sampleF16(in.uv + offset) * w;
  }

  return vec4<f32>(result);
}
//>>else
@fragment
fn fragmentMain(in: VertexOutput) -> @location(0) vec4<f32> {
  let delta = blur.params.x;
  let sigma = blur.params.y;
  let direction = blur.params.z;
  let stepSize = blur.params.w;

  let dir = vec2<f32>(1.0 - direction, direction);
  let step = vec2<f32>(stepSize * blur.texelSize.z) * blur.texelSize.xy;

  // Incremental Gaussian: g.x = weight, g.y = decay, g.z = decay^2
  var g: vec3<f32>;
  g.x = 1.0 / (sqrt(TWO_PI) * sigma);
  g.y = exp((-0.5 * delta * delta) / (sigma * sigma));
  g.z = g.y * g.y;

  var result = textureSample(inputTexture, inputSampler, in.uv) * g.x;

  for (var i: i32 = 1; i < SAMPLES; i = i + 1) {
    g = vec3<f32>(g.x * g.y, g.y * g.z, g.z);

    let offset = f32(i) * dir * step;
    result += textureSample(inputTexture, inputSampler, in.uv - offset) * g.x;
    result += textureSample(inputTexture, inputSampler, in.uv + offset) * g.x;
  }

  return result;
}
//>>endif
