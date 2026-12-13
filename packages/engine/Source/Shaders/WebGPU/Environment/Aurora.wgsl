// Fullscreen auroral oval ray-marching composite (Environment/Aurora.wgsl)
// Supports both geographic 360x181 OVATION precipitation grids and analytic
// geomagnetic oval boundaries with RTE shell intersection (100-350 km),
// scene depth occlusion, and linear-HDR / SDR output adaptation.

struct AuroraUniforms {
  invViewProj: mat4x4<f32>,
  cameraHighAndActivity: vec4<f32>,
  cameraLowAndTime: vec4<f32>,
  // x: near, y: far, z: depthMode (0=log, 1=reverseZ, 2=forwardZ), w: isHdr (1.0=rgba16float)
  depthParams: vec4<f32>,
  // x: mode (0=analytic, 1=geographic grid), y: eqLatNorthRad, z: poleLatNorthRad, w: intensityScale
  ovalParams: vec4<f32>,
  // x: minAltMeters, y: maxAltMeters, z: mltRotationRad, w: curtainSteps
  shellParams: vec4<f32>,
};

@group(0) @binding(0) var<uniform> u: AuroraUniforms;
@group(0) @binding(1) var sceneColor: texture_2d<f32>;
@group(0) @binding(2) var sceneDepth: texture_2d<f32>;
@group(0) @binding(3) var ovationGrid: texture_2d<f32>;
@group(0) @binding(4) var ovationSampler: sampler;

struct VOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vertexMain(@builtin(vertex_index) vid: u32) -> VOut {
  var out: VOut;
  let x = f32((vid << 1u) & 2u) * 2.0 - 1.0;
  let y = f32(vid & 2u) * 2.0 - 1.0;
  out.pos = vec4<f32>(x, y, 0.0, 1.0);
  out.uv = vec2<f32>(x * 0.5 + 0.5, 1.0 - (y * 0.5 + 0.5));
  return out;
}

const EARTH_RADIUS_M: f32 = 6371000.0;
const TWO_PI: f32 = 6.28318530718;
const PI: f32 = 3.14159265359;

fn auroraLinearDepth(rawDepth: f32, near: f32, far: f32, mode: f32) -> f32 {
  if (mode > 1.5) {
    if (rawDepth >= 0.999999) { return 1.0e12; }
    let ratio = near / max(far, near + 1.0);
    return near / max(1.0 - rawDepth * (1.0 - ratio), 1.0e-12);
  }
  if (mode > 0.5) {
    if (rawDepth <= 1.0e-7) { return 1.0e12; }
    let ratio = near / max(far, near + 1.0);
    return near / max(ratio + rawDepth * (1.0 - ratio), 1.0e-12);
  }
  if (rawDepth >= 0.999999) { return 1.0e12; }
  let log2Span = log2(max((far - near) + 1.0, 2.0));
  return (exp2(rawDepth * log2Span) - 1.0) + near;
}

fn raySphereAuroraRTE(
  rayDir: vec3<f32>,
  centerHigh: vec3<f32>,
  centerLow: vec3<f32>,
  radius: f32,
) -> vec2<f32> {
  // Vector from planet center to camera = -(centerHigh + centerLow)
  let originToCenter = centerHigh + centerLow;
  let b = -dot(originToCenter, rayDir);
  let camPos = -originToCenter;
  let c = dot(camPos, camPos) - radius * radius;
  let disc = b * b - c;
  if (disc < 0.0) {
    return vec2<f32>(-1.0, -1.0);
  }
  let s = sqrt(disc);
  return vec2<f32>(-b - s, -b + s);
}

fn evaluateAnalyticOvalWeight(dirUnit: vec3<f32>, timeSec: f32) -> f32 {
  // Centred geomagnetic dipole axis (~80.7N, 72.7W IGRF-13)
  let magAxis = normalize(vec3<f32>(0.0480, -0.1542, 0.9869));
  let sinMagLat = clamp(dot(dirUnit, magAxis), -1.0, 1.0);
  let magLat = asin(sinMagLat);
  let absMagLat = abs(magLat);
  let eqLat = max(u.ovalParams.y, 0.7);
  let poleLat = max(u.ovalParams.z, eqLat + 0.03);
  let width = max(poleLat - eqLat, 0.03);
  let centerLat = 0.5 * (eqLat + poleLat);
  let mlon = atan2(dirUnit.y, dirUnit.x) + u.shellParams.z;
  let midnightShift = 0.035 * cos(mlon);
  let d = (absMagLat - (centerLat + midnightShift)) / (0.5 * width);
  let latBand = exp(-d * d * 2.2);
  let curtains = 0.55 + 0.45 * (
    0.6 * sin(mlon * 18.0 + timeSec * 0.65) +
    0.4 * sin(mlon * 43.0 - timeSec * 1.15)
  );
  return latBand * max(curtains, 0.05) * clamp(u.cameraHighAndActivity.w * 1.35 + 0.15, 0.0, 2.0);
}

@fragment
fn fragmentMain(input: VOut) -> @location(0) vec4<f32> {
  let dims = textureDimensions(sceneColor, 0);
  let maxCoord = vec2<i32>(max(dims, vec2<u32>(1u))) - vec2<i32>(1);
  let pixelCoord = clamp(vec2<i32>(input.uv * vec2<f32>(dims)), vec2<i32>(0), maxCoord);
  let scene = textureLoad(sceneColor, pixelCoord, 0);
  let rawDepth = textureLoad(sceneDepth, pixelCoord, 0).r;

  let near = max(u.depthParams.x, 0.1);
  let far = max(u.depthParams.y, near + 10.0);
  let sceneEyeDist = auroraLinearDepth(rawDepth, near, far, u.depthParams.z);

  let ndc = vec2<f32>(input.uv.x * 2.0 - 1.0, 1.0 - input.uv.y * 2.0);
  let rayClip = u.invViewProj * vec4<f32>(ndc, 0.5, 1.0);
  let rayDir = normalize(rayClip.xyz / select(1.0, rayClip.w, abs(rayClip.w) > 1.0e-7));

  let centerHigh = -u.cameraHighAndActivity.xyz;
  let centerLow = -u.cameraLowAndTime.xyz;
  let rInner = EARTH_RADIUS_M + u.shellParams.x;
  let rOuter = EARTH_RADIUS_M + u.shellParams.y;
  let hitOuter = raySphereAuroraRTE(rayDir, centerHigh, centerLow, rOuter);
  if (hitOuter.y <= 0.0) {
    return scene;
  }
  let hitInner = raySphereAuroraRTE(rayDir, centerHigh, centerLow, rInner);
  var tStart = max(hitOuter.x, 0.0);
  var tEnd = min(hitOuter.y, sceneEyeDist);
  if (hitInner.x < 0.0 && hitInner.y > 0.0) {
    // Camera sits inside the inner sphere (e.g., ground/aircraft view): march from inner shell exit upward.
    tStart = max(tStart, hitInner.y);
  } else if (hitInner.x > 0.0) {
    tEnd = min(tEnd, hitInner.x);
  }
  if (tEnd <= tStart) {
    return scene;
  }

  let steps = clamp(i32(u.shellParams.w), 4, 24);
  let dt = (tEnd - tStart) / f32(steps);
  let timeSec = u.cameraLowAndTime.w;
  var accumRgb = vec3<f32>(0.0);
  let useGeoGrid = u.ovalParams.x > 0.5;

  for (var i: i32 = 0; i < steps; i = i + 1) {
    let t = tStart + (f32(i) + 0.5) * dt;
    let relFromCenter = rayDir * t - (centerHigh + centerLow);
    let r = length(relFromCenter);
    let alt = r - EARTH_RADIUS_M;
    if (alt < u.shellParams.x - 1000.0 || alt > u.shellParams.y + 1000.0) {
      continue;
    }
    let hNorm = clamp((alt - u.shellParams.x) / max(u.shellParams.y - u.shellParams.x, 1.0), 0.0, 1.0);
    let dirUnit = relFromCenter / max(r, 1.0);

    var precip = 0.0;
    if (useGeoGrid) {
      let lon = atan2(dirUnit.y, dirUnit.x);
      let lat = asin(clamp(dirUnit.z, -1.0, 1.0));
      let uCoord = fract(lon / TWO_PI + 0.5);
      let vCoord = clamp(0.5 - lat / PI, 0.0, 1.0);
      precip = textureSampleLevel(ovationGrid, ovationSampler, vec2<f32>(uCoord, vCoord), 0.0).r;
    } else {
      precip = evaluateAnalyticOvalWeight(dirUnit, timeSec);
    }

    // Spectral altitude profile: lower violet N2+, middle O(1S) 557.7nm green, upper O(1D) 630nm red.
    let lowerViolet = exp(-pow((hNorm - 0.06) / 0.05, 2.0)) * vec3<f32>(0.38, 0.14, 0.96);
    let greenCore = exp(-pow((hNorm - 0.34) / 0.22, 2.0)) * vec3<f32>(0.16, 0.96, 0.42);
    let upperRed = exp(-pow((hNorm - 0.76) / 0.24, 2.0)) * vec3<f32>(0.88, 0.18, 0.14);
    let spectral = lowerViolet + greenCore * 1.45 + upperRed * 0.72;
    let density = precip * smoothstep(0.0, 0.08, hNorm) * (1.0 - smoothstep(0.75, 1.0, hNorm));
    let stepEmit = spectral * density * (dt * 7.5e-6);
    accumRgb += stepEmit * exp(-length(accumRgb) * 0.45);
  }

  let scaled = accumRgb * max(u.ovalParams.w, 0.0);
  if (u.depthParams.w > 0.5) {
    return vec4<f32>(scene.rgb + scaled, scene.a);
  }
  let ldr = scaled / (vec3<f32>(1.0) + scaled);
  return vec4<f32>(min(scene.rgb + ldr, vec3<f32>(1.0)), scene.a);
}
