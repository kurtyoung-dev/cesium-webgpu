// GodRayComposite — Additive composite of scene color + godray buffer.
//
// Shares the UV convention (y=DOWN, post-vertex flip) used by the other
// post-process shaders in this directory (BrightPass, BloomComposite, etc.)
// so the effect chain doesn't have to special-case orientation. See
// GodRayGenerate.wgsl for the producing pass.

//>>ifdef SHADER_F16
enable f16;
//>>endif

//>>include "chunks/functions/csm_fullscreenQuadVS"

@group(0) @binding(0) var sceneTex: texture_2d<f32>;
@group(0) @binding(1) var godrayTex: texture_2d<f32>;
@group(0) @binding(2) var texSampler: sampler;

@fragment
fn fragmentMain(in: VertexOutput) -> @location(0) vec4<f32> {
//>>ifdef SHADER_F16
  let scene32 = textureSample(sceneTex, texSampler, in.uv);
  let rays32 = textureSample(godrayTex, texSampler, in.uv);
  let f16Max = vec3<f32>(65000.0);
  let scene = vec3<f16>(clamp(scene32.rgb, vec3<f32>(0.0), f16Max));
  let rays = vec3<f16>(clamp(rays32.rgb, vec3<f32>(0.0), f16Max));
  return vec4<f32>(vec3<f32>(scene + rays), scene32.a);
//>>else
  let scene = textureSample(sceneTex, texSampler, in.uv);
  let rays = textureSample(godrayTex, texSampler, in.uv);
  // Additive composite — the generate pass already applied exposure +
  // per-sample decay, so we just sum. Alpha passes the scene alpha
  // through unchanged (godrays don't affect scene transparency).
  return vec4<f32>(scene.rgb + rays.rgb, scene.a);
//>>endif
}
