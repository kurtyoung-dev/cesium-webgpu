// VolumetricPlumeRaymarch.wgsl — RTE box raymarch with Beer-Lambert transmittance, HG scatter, and blackbody heat emission.

override OVR_REVERSE_Z: bool = false;

struct PlumeRenderUniforms {
  mvpRelativeToEye : mat4x4<f32>,
  cameraLocal      : vec4<f32>, // xyz = eye position in box-normalized [0,1] space, w = opticalDensity
  boxScale         : vec4<f32>, // xyz = half extents in meters, w = timeSeconds
  sunAndPhase      : vec4<f32>, // xyz = sun dir normalized in box local space, w = asymmetry g
  baseColor        : vec4<f32>, // rgb = smoke albedo, a = overall opacity
  heatAndLogDepth  : vec4<f32>, // x = heatEmissionScale, y = near, z = far, w = logDepthFactor
};

@group(0) @binding(0) var<uniform> ubo : PlumeRenderUniforms;
@group(0) @binding(1) var plumeTex : texture_3d<f32>;
@group(0) @binding(2) var plumeSampler : sampler;

struct VertexOutput {
  @builtin(position) position : vec4<f32>,
  @location(0) localPos : vec3<f32>,
  @location(1) clipW    : f32,
};

@vertex
fn vertexMain(@location(0) unitCorner: vec3<f32>) -> VertexOutput {
  var out : VertexOutput;
  let posLocalM = unitCorner * ubo.boxScale.xyz;
  let clip = ubo.mvpRelativeToEye * vec4<f32>(posLocalM, 1.0);
  out.position = clip;
  out.localPos = unitCorner * 0.5 + vec3<f32>(0.5);
  out.clipW = clip.w;
  if (OVR_REVERSE_Z) {
    out.position.z = max(clip.z, 0.0);
  } else if (ubo.heatAndLogDepth.w > 0.0) {
    let eyeZ = max(clip.w, 1.0e-4);
    let nearP = max(ubo.heatAndLogDepth.y, 1.0e-4);
    let dLog = clamp(log2(max((eyeZ - nearP) + 1.0, 1.0)) * ubo.heatAndLogDepth.w, 0.0, 1.0);
    out.position.z = dLog * clip.w;
  }
  return out;
}

fn hgPhase(cosTheta: f32, g: f32) -> f32 {
  let g2 = g * g;
  let denom = max(1.0 + g2 - 2.0 * g * cosTheta, 1.0e-3);
  return (1.0 - g2) / (4.0 * 3.14159265 * pow(denom, 1.5));
}

fn blackbodyHeat(temp: f32) -> vec3<f32> {
  let t = clamp(temp, 0.0, 1.5);
  return vec3<f32>(t * 1.4, t * t * 0.65, t * t * t * 0.18);
}

@fragment
fn fragmentMain(input: VertexOutput) -> @location(0) vec4<f32> {
  // Back-face culling (`cullMode: "front"`) ensures `input.localPos` is the
  // ray exit point in [0,1]^3 even when the camera is inside the plume volume.
  let exitUvw = clamp(input.localPos, vec3<f32>(0.0), vec3<f32>(1.0));
  let rayOrigin = ubo.cameraLocal.xyz;
  let rayVec = exitUvw - rayOrigin;
  let rayVecLenSq = dot(rayVec, rayVec);
  if (rayVecLenSq <= 1.0e-10) {
    discard;
  }
  let rayDist = sqrt(rayVecLenSq);
  let rayDir = rayVec / rayDist;
  let signDir = select(vec3<f32>(1.0), vec3<f32>(-1.0), rayDir < vec3<f32>(0.0));
  let safeDir = select(rayDir, signDir * 1.0e-6, abs(rayDir) < vec3<f32>(1.0e-6));
  let invDir = 1.0 / safeDir;
  let t0 = (vec3<f32>(0.0) - rayOrigin) * invDir;
  let t1 = (vec3<f32>(1.0) - rayOrigin) * invDir;
  let tSmall = min(t0, t1);
  let tLarge = max(t0, t1);
  let tNear = max(max(tSmall.x, tSmall.y), tSmall.z);
  let tFar = min(min(tLarge.x, tLarge.y), tLarge.z);
  let tEnter = max(tNear, 0.0);
  let tExit = max(tFar, tEnter);
  let raySpan = tExit - tEnter;
  if (raySpan <= 1.0e-4) {
    discard;
  }

  let sunDir = normalize(ubo.sunAndPhase.xyz);
  let phase = hgPhase(dot(rayDir, sunDir), clamp(ubo.sunAndPhase.w, -0.85, 0.85));

  var accum = vec3<f32>(0.0);
  var transmittance = 1.0;
  let steps = 20;
  let stepLen = raySpan / f32(steps);
  let sigma = max(ubo.cameraLocal.w, 0.1);

  for (var i = 0; i < steps; i = i + 1) {
    let uvw = rayOrigin + rayDir * (tEnter + (f32(i) + 0.5) * stepLen);
    if (any(uvw < vec3<f32>(0.0)) || any(uvw > vec3<f32>(1.0))) {
      continue;
    }
    let edgeDist = min(min(min(uvw.x, 1.0 - uvw.x), min(uvw.y, 1.0 - uvw.y)), min(uvw.z, 1.0 - uvw.z));
    let edgeFade = smoothstep(0.0, 0.12, edgeDist);
    let field = textureSampleLevel(plumeTex, plumeSampler, uvw, 0.0);
    let rho = max(0.0, field.x) * edgeFade;
    if (rho > 1.0e-4) {
      // 4-step Beer-Lambert self-shadow march toward local ENU sun vector
      var lightOptDepth: f32 = 0.0;
      for (var s = 1; s <= 4; s = s + 1) {
        let suvw = uvw + sunDir * (f32(s) * 0.09);
        if (any(suvw < vec3<f32>(0.0)) || any(suvw > vec3<f32>(1.0))) {
          break;
        }
        lightOptDepth += max(0.0, textureSampleLevel(plumeTex, plumeSampler, suvw, 0.0).x);
      }
      let sunTrans = exp(-lightOptDepth * sigma * 0.45);
      let stepAbsorb = exp(-rho * sigma * stepLen * 4.5);
      let scatterCol = ubo.baseColor.rgb * (0.28 + (0.45 + 0.85 * phase) * sunTrans);
      let emitCol = blackbodyHeat(field.y * edgeFade) * ubo.heatAndLogDepth.x;
      accum = accum + transmittance * (scatterCol + emitCol) * (1.0 - stepAbsorb);
      transmittance = transmittance * stepAbsorb;
      if (transmittance < 0.02) {
        break;
      }
    }
  }

  let alpha = clamp((1.0 - transmittance) * ubo.baseColor.a, 0.0, 0.96);
  if (alpha <= 1.0e-4) {
    discard;
  }
  return vec4<f32>(accum, alpha);
}
