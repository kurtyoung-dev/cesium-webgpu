// DepthOfField — Composites in-focus and blurred scene regions based on depth.
// Uses a circle-of-confusion model with configurable focal distance and range.

//>>ifdef SHADER_F16
enable f16;
//>>endif

//>>include "chunks/functions/csm_fullscreenQuadVS"

struct DoFUniforms {
  // x = focalDistance, y = focalRange (transition zone width), z = near, w = far
  params: vec4<f32>,
  // x = logActive (renderer-wide log-depth flag),
  // y = blurNear (0 => use params.z), z = blurFar (0 => use params.w), w = reserved.
  // Written by DepthOfFieldEffect.setFrustum at byte offset 16.
  params2: vec4<f32>,
};

@group(0) @binding(0) var sceneTexture: texture_2d<f32>;
@group(0) @binding(1) var blurTexture: texture_2d<f32>;
@group(0) @binding(2) var depthTexture: texture_2d<f32>;
@group(0) @binding(3) var texSampler: sampler;
@group(0) @binding(4) var<uniform> uniforms: DoFUniforms;

//>>include "chunks/functions/csm_postDepth"

fn linearizeDepth(rawDepth: f32, near: f32, far: f32) -> f32 {
  return near * far / (far - rawDepth * (far - near));
}

//>>include "chunks/functions/csm_loadDepthUv"

@fragment
fn fragmentMain(in: VertexOutput) -> @location(0) vec4<f32> {
  let sharp = textureSample(sceneTexture, texSampler, in.uv);
  let blurred = textureSample(blurTexture, texSampler, in.uv);
  let rawDepth = loadDepthUv(in.uv);

  let focalDist = uniforms.params.x;
  let focalRange = uniforms.params.y;
  let near = uniforms.params.z;
  let far = uniforms.params.w;

  var depth: f32;
  if (uniforms.params2.x > 1.5) {
    depth = select(
      (near * far) / max(near + rawDepth * (far - near), 1e-12),
      far,
      rawDepth <= 1e-7,
    );
  } else {
    var windowDepth = rawDepth;
    if (uniforms.params2.x > 0.5) {
      windowDepth = logDepthReverse(rawDepth, near, far);
    }
    depth = linearizeDepth(windowDepth, near, far);
  }

  var tVal: f32;
  if (focalRange <= 0.0) {
    let blurNear = select(near, uniforms.params2.y, uniforms.params2.y > 0.0);
    let blurFar = select(far, uniforms.params2.z, uniforms.params2.z > focalDist);
    var f: f32;
    if (depth < focalDist) {
      f = (focalDist - depth) / max(focalDist - blurNear, 1e-4);
    } else {
      f = (depth - focalDist) / max(blurFar - focalDist, 1e-4);
      f = pow(max(f, 0.0), 0.1);
    }
    tVal = clamp(abs(f), 0.0, 1.0);
  } else {
    let coc = clamp(abs(depth - focalDist) / max(focalRange, 0.001), 0.0, 1.0);
    tVal = smoothstep(0.0, 1.0, coc);
  }

  // Smooth interpolation between sharp and blurred
//>>ifdef SHADER_F16
  let t = f16(tVal);
  let f16Max = vec3<f32>(65000.0);
  let sharp16 = vec3<f16>(clamp(sharp.rgb, vec3<f32>(0.0), f16Max));
  let blurred16 = vec3<f16>(clamp(blurred.rgb, vec3<f32>(0.0), f16Max));
  let result = mix(sharp16, blurred16, t);
  return vec4<f32>(vec3<f32>(result), sharp.a);
//>>else
  let t = tVal;
  let result = mix(sharp.rgb, blurred.rgb, t);

  return vec4<f32>(result, sharp.a);
//>>endif
}
