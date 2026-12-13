// BloomComposite — Composites blurred bloom glow with the original scene.
// Uses additive blending with configurable intensity.
// The bloom glow comes from: BrightPass → GaussianBlur (H+V) → this composite.

//>>ifdef SHADER_F16
enable f16;
//>>endif

//>>include "chunks/functions/csm_fullscreenQuadVS"

struct BloomUniforms {
  // x = glowOnly (0 or 1), y = intensity, z = unused, w = unused
  params: vec4<f32>,
};

@group(0) @binding(0) var sceneTexture: texture_2d<f32>;
@group(0) @binding(1) var bloomTexture: texture_2d<f32>;
@group(0) @binding(2) var texSampler: sampler;
@group(0) @binding(3) var<uniform> uniforms: BloomUniforms;

//>>ifdef SHADER_F16
const F16_MAX_HDR: f32 = 65000.0;
//>>endif

@fragment
fn fragmentMain(in: VertexOutput) -> @location(0) vec4<f32> {
//>>ifdef SHADER_F16
  let scene32 = textureSample(sceneTexture, texSampler, in.uv);
  let bloom32 = textureSample(bloomTexture, texSampler, in.uv);
  let glowOnly = f16(uniforms.params.x);
  let intensity = f16(uniforms.params.y);

  let scene = vec3<f16>(clamp(scene32.rgb, vec3<f32>(0.0), vec3<f32>(F16_MAX_HDR)));
  let bloom = vec3<f16>(clamp(bloom32.rgb, vec3<f32>(0.0), vec3<f32>(F16_MAX_HDR)));

  let result = mix(scene, vec3<f16>(0.0h), glowOnly) + bloom * intensity;

  return vec4<f32>(vec3<f32>(result), scene32.a);
//>>else
  let scene = textureSample(sceneTexture, texSampler, in.uv);
  let bloom = textureSample(bloomTexture, texSampler, in.uv);
  let glowOnly = uniforms.params.x;
  let intensity = uniforms.params.y;

  // glowOnly=1: show only the bloom glow (debug), glowOnly=0: additive composite
  let result = mix(scene.rgb, vec3<f32>(0.0), glowOnly) + bloom.rgb * intensity;

  return vec4<f32>(result, scene.a);
//>>endif
}
