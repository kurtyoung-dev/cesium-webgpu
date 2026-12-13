// AmbientOcclusionModulate — Multiplies scene color by the AO factor.
// The AO texture is a single-channel grayscale from AmbientOcclusionGenerate.

//>>ifdef SHADER_F16
enable f16;
//>>endif

//>>include "chunks/functions/csm_fullscreenQuadVS"

struct AOModulateUniforms {
  // x = ambientOcclusionOnly (0 or 1), y = unused, z = unused, w = unused
  params: vec4<f32>,
};

@group(0) @binding(0) var sceneTexture: texture_2d<f32>;
@group(0) @binding(1) var aoTexture: texture_2d<f32>;
@group(0) @binding(2) var texSampler: sampler;
@group(0) @binding(3) var<uniform> uniforms: AOModulateUniforms;

//>>ifdef SHADER_F16
const F16_MAX_HDR: f32 = 65000.0;
//>>endif

@fragment
fn fragmentMain(in: VertexOutput) -> @location(0) vec4<f32> {
//>>ifdef SHADER_F16
  let scene32 = textureSample(sceneTexture, texSampler, in.uv);
  let ao = f16(textureSample(aoTexture, texSampler, in.uv).r);
  let aoOnly = f16(uniforms.params.x);

  let scene = vec3<f16>(clamp(scene32.rgb, vec3<f32>(0.0), vec3<f32>(F16_MAX_HDR)));

  let result = mix(scene * ao, vec3<f16>(ao), aoOnly);

  return vec4<f32>(vec3<f32>(result), scene32.a);
//>>else
  let scene = textureSample(sceneTexture, texSampler, in.uv);
  let ao = textureSample(aoTexture, texSampler, in.uv).r;
  let aoOnly = uniforms.params.x;

  // aoOnly=1: show AO factor (debug), aoOnly=0: modulate scene
  let result = mix(scene.rgb * ao, vec3<f32>(ao), aoOnly);

  return vec4<f32>(result, scene.a);
//>>endif
}
