// AmbientProbeApply.wgsl — RTE bounding volume evaluating 9-coefficient Ramamoorthi-Hanrahan
// SH-L2 irradiance probes inside Pass.TRANSLUCENT without binding G-buffer textures (`Eomer-P1-2`).

override OVR_REVERSE_Z: bool = false;

struct AmbientProbeUniforms {
  mvpRelativeToEye : mat4x4<f32>,
  boxScale         : vec4<f32>, // xyz = half extents in meters, w = intensity
  heatAndLogDepth  : vec4<f32>, // x = skyWeight, y = near, z = far, w = logDepthFactor
  cameraLocalAndPad: vec4<f32>, // xyz = eye position in box-normalized [0,1] space, w = pad
  sunDirLocalAndPad: vec4<f32>, // xyz = sun dir normalized in local ENU, w = pad
};

@group(0) @binding(0) var<uniform> ubo : AmbientProbeUniforms;
@group(0) @binding(1) var sh0Tex : texture_3d<f32>;
@group(0) @binding(2) var sh1Tex : texture_3d<f32>;
@group(0) @binding(3) var sh2Tex : texture_3d<f32>;
@group(0) @binding(4) var sh3Tex : texture_3d<f32>;
@group(0) @binding(5) var sh4Tex : texture_3d<f32>;
@group(0) @binding(6) var sh5Tex : texture_3d<f32>;
@group(0) @binding(7) var sh6Tex : texture_3d<f32>;
@group(0) @binding(8) var probeSampler : sampler;

struct VertexOutput {
  @builtin(position) position : vec4<f32>,
  @location(0) localUvw : vec3<f32>,
};

@vertex
fn vertexMain(@location(0) unitCorner: vec3<f32>) -> VertexOutput {
  var out : VertexOutput;
  let posLocalM = unitCorner * ubo.boxScale.xyz;
  let clip = ubo.mvpRelativeToEye * vec4<f32>(posLocalM, 1.0);
  out.position = clip;
  out.localUvw = unitCorner * 0.5 + vec3<f32>(0.5);
  if (ubo.heatAndLogDepth.w > 0.0) {
    let eyeZ = max(clip.w, 1.0e-4);
    let nearP = max(ubo.heatAndLogDepth.y, 1.0e-4);
    let dLog = clamp(log2(max((eyeZ - nearP) + 1.0, 1.0)) * ubo.heatAndLogDepth.w, 0.0, 1.0);
    out.position.z = select(dLog, 1.0 - dLog, OVR_REVERSE_Z) * clip.w;
  }
  return out;
}

@fragment
fn fragmentMain(input: VertexOutput) -> @location(0) vec4<f32> {
  let uvw = clamp(input.localUvw, vec3<f32>(0.0), vec3<f32>(1.0));
  let edgeDist = min(min(min(uvw.x, 1.0 - uvw.x), min(uvw.y, 1.0 - uvw.y)), min(uvw.z, 1.0 - uvw.z));
  let fade = smoothstep(0.0, 0.22, edgeDist);
  if (fade <= 1.0e-4) {
    discard;
  }

  let s0 = textureSampleLevel(sh0Tex, probeSampler, uvw, 0.0);
  let s1 = textureSampleLevel(sh1Tex, probeSampler, uvw, 0.0);
  let s2 = textureSampleLevel(sh2Tex, probeSampler, uvw, 0.0);
  let s3 = textureSampleLevel(sh3Tex, probeSampler, uvw, 0.0);
  let s4 = textureSampleLevel(sh4Tex, probeSampler, uvw, 0.0);
  let s5 = textureSampleLevel(sh5Tex, probeSampler, uvw, 0.0);
  let s6 = textureSampleLevel(sh6Tex, probeSampler, uvw, 0.0);

  let c00  = s0.rgb;
  let c1y  = vec3<f32>(s0.w, s1.x, s1.y);
  let c1z  = vec3<f32>(s1.z, s1.w, s2.x);
  let c1x  = s2.yzw;
  let c2m2 = s3.rgb;
  let c2m1 = vec3<f32>(s3.w, s4.x, s4.y);
  let c2_0 = vec3<f32>(s4.z, s4.w, s5.x);
  let c2p1 = s5.yzw;
  let c2p2 = s6.rgb;
  let visFactor = s6.w;

  // Smooth local ENU hemisphere/view evaluation normal without G-buffer binding
  let viewVec = normalize(ubo.cameraLocalAndPad.xyz - uvw);
  let hemiN = vec3<f32>(uvw.x - 0.5, uvw.y - 0.5, 0.5 + 0.5 * uvw.z);
  let n = normalize(mix(hemiN, viewVec, 0.35));

  // Ramamoorthi & Hanrahan (2001) irradiance convolution normalized by 1/pi:
  // A0/pi * Y00 = 0.282095 -> ~0.886227 * Y00 * pi / pi? Wait:
  // Exact E(n)/pi = 0.282095*c00 + 2/3*0.488603*(c1y*ny + c1z*nz + c1x*nx) + 1/4*L2
  let irr0 = c00 * (0.282095 * 3.14159265);
  let irr1 = (c1y * n.y + c1z * n.z + c1x * n.x) * (0.488603 * 2.0943951);
  let irr2 = (
    c2m2 * (1.092548 * n.x * n.y) +
    c2m1 * (1.092548 * n.y * n.z) +
    c2_0 * (0.315392 * (3.0 * n.z * n.z - 1.0)) +
    c2p1 * (1.092548 * n.x * n.z) +
    c2p2 * (0.546274 * (n.x * n.x - n.y * n.y))
  ) * 0.78539816;

  let irradiance = max((irr0 + irr1 + irr2) * visFactor * ubo.boxScale.w * ubo.heatAndLogDepth.x, vec3<f32>(0.0));
  let alpha = clamp(fade * 0.32 * ubo.boxScale.w, 0.0, 0.45);
  return vec4<f32>(irradiance * alpha, alpha);
}
