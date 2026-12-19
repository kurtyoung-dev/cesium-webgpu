// WaterUnderwaterGodRays.wgsl — quarter-resolution submerged volumetric caustic
// god-ray ray-march and bilateral depth-aware upsample compute kernels.
//
// Entry points:
//   - marchUnderwaterGodRaysMain: 12-step quarter-res volumetric ray-march with
//     Snell-refracted solar direction (eta = 1.0 / 1.333), multi-cascade wave-slope
//     focal caustic convergence gated by cloud transmittance, two-leg Jerlov
//     Beer-Lambert extinction, and Henyey-Greenstein (g = 0.76) forward scattering.
//   - upsampleUnderwaterGodRaysBilateralMain: full-resolution 3x3 Gaussian bilateral
//     upsample weighted by exp(-|zFull - zTap| / max(sigmaZ, 0.05 * zFull)) so
//     foreground coral, hull, and ROV silhouettes never suffer quarter-res halos.

struct UnderwaterGodRayParams {
  quarterW: u32,
  quarterH: u32,
  fullW: u32,
  fullH: u32,
  slopeSize: u32,
  depthTexW: u32,
  depthTexH: u32,
  depthMode: u32,
  submergedDepthM: f32,
  maxMarchDistM: f32,
  fallbackSceneDepthM: f32,
  cloudTransmittance: f32,
  jerlovType: f32,
  causticStrength: f32,
  depthSigmaM: f32,
  hgAnisotropyG: f32,
  sunDirX: f32,
  sunDirY: f32,
  sunDirZ: f32,
  sunIntensity: f32,
  upX: f32,
  upY: f32,
  upZ: f32,
  seaSurfaceRelCamY: f32,
  eastX: f32,
  eastY: f32,
  eastZ: f32,
  uvOffsetX: f32,
  northX: f32,
  northY: f32,
  northZ: f32,
  uvOffsetY: f32,
  camForwardX: f32,
  camForwardY: f32,
  camForwardZ: f32,
  tanHalfFovX: f32,
  camRightX: f32,
  camRightY: f32,
  camRightZ: f32,
  tanHalfFovY: f32,
  camUpX: f32,
  camUpY: f32,
  camUpZ: f32,
  cascadeL0: f32,
  cascadeL1: f32,
  cascadeL2: f32,
  sliceNear: f32,
  sliceFar: f32,
};

@group(0) @binding(0) var<uniform> params: UnderwaterGodRayParams;
@group(0) @binding(1) var WaveSlopeArray: texture_2d_array<f32>;
@group(0) @binding(2) var SceneDepthTex: texture_2d<f32>;
@group(0) @binding(3) var GodRayQuarterTex: texture_2d<f32>;
@group(0) @binding(4) var GodRayOut: texture_storage_2d<rgba16float, write>;

const MARCH_STEPS: u32 = 12u;
const WATER_INV_IOR: f32 = 0.75018755;
const FOUR_PI: f32 = 12.56637061;
const GAUSS_INV_TWO_SIGMA2: f32 = 0.55401662;

fn fmax(a: f32, b: f32) -> f32 {
  return select(b, a, a > b);
}

fn fmin(a: f32, b: f32) -> f32 {
  return select(b, a, a < b);
}

fn fclamp(x: f32, lo: f32, hi: f32) -> f32 {
  return fmin(fmax(x, lo), hi);
}

fn iclamp(x: i32, lo: i32, hi: i32) -> i32 {
  let a = select(x, lo, x < lo);
  return select(a, hi, a > hi);
}

fn v3dot(a: vec3<f32>, b: vec3<f32>) -> f32 {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

fn v3norm(v: vec3<f32>) -> vec3<f32> {
  let lenSq = v3dot(v, v);
  let invLen = 1.0 / fmax(sqrt(fmax(lenSq, 0.0)), 1.0e-6);
  return v * invLen;
}

fn expApprox(x: f32) -> f32 {
  if (x <= -80.0) {
    return 0.0;
  }
  let xc = fmin(x, 20.0);
  let u = xc * 0.0009765625;
  let u2 = u * u;
  var p = 1.0 + u + 0.5 * u2 + u2 * u * 0.16666667 + u2 * u2 * 0.04166667;
  for (var i: u32 = 0u; i < 10u; i = i + 1u) {
    p = p * p;
  }
  return p;
}

fn expVec3(v: vec3<f32>) -> vec3<f32> {
  return vec3<f32>(expApprox(v.x), expApprox(v.y), expApprox(v.z));
}

fn jerlovSigmaRgb(jerlovType: f32) -> vec3<f32> {
  let j = fclamp(jerlovType, 0.0, 5.0);
  let tMid = fclamp(j * 0.5, 0.0, 1.0);
  let tHigh = fclamp((j - 2.0) / 3.0, 0.0, 1.0);
  let sigmaClear = vec3<f32>(0.33, 0.046, 0.018);
  let sigmaShelf = vec3<f32>(0.42, 0.088, 0.062);
  let sigmaCoastal = vec3<f32>(0.62, 0.24, 0.28);
  let lowToMid = sigmaClear + (sigmaShelf - sigmaClear) * tMid;
  return lowToMid + (sigmaCoastal - lowToMid) * tHigh;
}

fn evaluateHgPhase(cosGamma: f32, gRaw: f32) -> f32 {
  let g = fclamp(gRaw, 0.0, 0.92);
  let g2 = g * g;
  let base = fmax(1.0 + g2 - 2.0 * g * fclamp(cosGamma, -1.0, 1.0), 1.0e-4);
  return (1.0 - g2) / (FOUR_PI * base * sqrt(base));
}

fn readLinearSceneDepth(uv: vec2<f32>) -> f32 {
  let fallbackZ = fclamp(params.fallbackSceneDepthM, 0.25, 400.0);
  if (params.depthMode == 0u || params.depthTexW == 0u || params.depthTexH == 0u) {
    return fallbackZ;
  }
  let maxX = iclamp(i32(params.depthTexW) - 1, 0, 16384);
  let maxY = iclamp(i32(params.depthTexH) - 1, 0, 16384);
  let px = iclamp(i32(floor(fclamp(uv.x, 0.0, 0.99999) * f32(params.depthTexW))), 0, maxX);
  let py = iclamp(i32(floor(fclamp(uv.y, 0.0, 0.99999) * f32(params.depthTexH))), 0, maxY);
  let sampleVal = textureLoad(SceneDepthTex, vec2<i32>(px, py), 0);
  if (params.depthMode == 3u) {
    return select(fallbackZ, fclamp(sampleVal.x, 0.1, 400.0), sampleVal.x > 0.0);
  }
  let nearP = fmax(params.sliceNear, 1.0e-4);
  let farP = fmax(params.sliceFar, nearP + 1.0);
  if (params.depthMode == 4u) {
    let rgb8Rev = fclamp(
      sampleVal.x + sampleVal.y * (1.0 / 255.0) + sampleVal.z * (1.0 / 65025.0),
      0.0,
      1.0
    );
    let revRaw = select(rgb8Rev, fclamp(sampleVal.x, 0.0, 1.0), sampleVal.w < 0.5);
    if (revRaw <= 1.0e-7) {
      return 400.0;
    }
    let ratio = nearP / farP;
    let zRev = nearP / fmax(ratio + revRaw * (1.0 - ratio), 1.0e-12);
    return fclamp(zRev, 0.1, 400.0);
  }
  let packedSum = sampleVal.x + sampleVal.y + sampleVal.z + sampleVal.w;
  if (packedSum <= 1.0e-6) {
    return select(fallbackZ, 400.0, params.depthMode == 2u);
  }
  let rawDepth = fclamp(
    sampleVal.x + sampleVal.y * (1.0 / 255.0) + sampleVal.z * (1.0 / 65025.0),
    0.0,
    1.0
  );
  if (params.depthMode == 2u) {
    let span = fmax((farP - nearP) + 1.0, 1.0);
    let zLog = pow(span, rawDepth) - 1.0 + nearP;
    return fclamp(zLog, 0.1, 400.0);
  }
  let zHyp = (nearP * farP) / fmax(farP - rawDepth * (farP - nearP), 1.0e-5);
  return fclamp(zHyp, 0.1, 400.0);
}

fn evaluateIgnJitter(px: u32, py: u32) -> f32 {
  return fract(52.9829189 * fract(0.06711056 * f32(px) + 0.00583715 * f32(py)));
}

fn wrapCoord(c: i32, size: i32) -> i32 {
  let m = c % size;
  return select(m, m + size, m < 0);
}

fn sampleCascadeFocalDivergence(
  eastM: f32,
  northM: f32,
  cascadeL: f32,
  layer: i32,
  sizeI: i32
) -> f32 {
  let safeL = fmax(cascadeL, 1.0);
  let u = (eastM / safeL + params.uvOffsetX) * f32(sizeI);
  let v = (northM / safeL + params.uvOffsetY) * f32(sizeI);
  let ix = wrapCoord(i32(floor(u)), sizeI);
  let iy = wrapCoord(i32(floor(v)), sizeI);
  let stepI = select(1, 2, sizeI >= 128);
  let sxP = textureLoad(WaveSlopeArray, vec2<i32>(wrapCoord(ix + stepI, sizeI), iy), layer, 0).x;
  let sxM = textureLoad(WaveSlopeArray, vec2<i32>(wrapCoord(ix - stepI, sizeI), iy), layer, 0).x;
  let syP = textureLoad(WaveSlopeArray, vec2<i32>(ix, wrapCoord(iy + stepI, sizeI)), layer, 0).y;
  let syM = textureLoad(WaveSlopeArray, vec2<i32>(ix, wrapCoord(iy - stepI, sizeI)), layer, 0).y;
  let invTwoDx = f32(sizeI) / (2.0 * f32(stepI) * safeL);
  return -((sxP - sxM) + (syP - syM)) * invTwoDx;
}

fn evaluateWaveFocalCaustic(eastM: f32, northM: f32, depthBelowSurface: f32) -> f32 {
  if (params.slopeSize == 0u) {
    return 1.0;
  }
  let sizeI = iclamp(i32(params.slopeSize), 1, 2048);
  let curv0 = sampleCascadeFocalDivergence(eastM, northM, params.cascadeL0, 0, sizeI);
  let curv1 = sampleCascadeFocalDivergence(eastM, northM, params.cascadeL1, 1, sizeI);
  let curv2 = sampleCascadeFocalDivergence(eastM, northM, params.cascadeL2, 2, sizeI);
  let effectiveCurv = curv0 * 0.42 + curv1 * 0.36 + curv2 * 0.22;
  let focalDepth = fmin(depthBelowSurface, 18.0) * (1.0 - WATER_INV_IOR);
  let convergence = effectiveCurv * focalDepth * params.causticStrength;
  let rawGain = fclamp(1.0 / fmax(1.0 - convergence, 0.34), 0.25, 2.95);
  return 1.0 + (rawGain - 1.0) * fclamp(params.cloudTransmittance, 0.0, 1.0);
}

fn evaluateUnderwaterVolumeCompositeMask(
  rayUp: f32,
  seaSurfaceRelCamY: f32,
  zFull: f32
) -> f32 {
  if (rayUp <= 1.0e-4 || seaSurfaceRelCamY <= 0.25) {
    return 1.0;
  }
  let ceilingDist = seaSurfaceRelCamY / rayUp;
  let lo = ceilingDist * 0.88;
  let hi = ceilingDist * 0.98;
  let t = fclamp((zFull - lo) / fmax(hi - lo, 1.0e-4), 0.0, 1.0);
  return 1.0 - t * t * (3.0 - 2.0 * t);
}

@compute @workgroup_size(8, 8, 1)
fn marchUnderwaterGodRaysMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= params.quarterW || gid.y >= params.quarterH) {
    return;
  }
  let qCoord = vec2<i32>(i32(gid.x), i32(gid.y));
  let uv = vec2<f32>(
    (f32(gid.x) + 0.5) / fmax(f32(params.quarterW), 1.0),
    (f32(gid.y) + 0.5) / fmax(f32(params.quarterH), 1.0)
  );
  let linearSceneDepthM = readLinearSceneDepth(uv);
  let upDir = v3norm(vec3<f32>(params.upX, params.upY, params.upZ));
  let sunDir = v3norm(vec3<f32>(params.sunDirX, params.sunDirY, params.sunDirZ));
  let sunElev = v3dot(sunDir, upDir);
  let cloudT = fclamp(params.cloudTransmittance, 0.0, 1.0);
  if (sunElev <= -0.05 || cloudT <= 1.0e-4 || params.sunIntensity <= 1.0e-4) {
    textureStore(GodRayOut, qCoord, vec4<f32>(0.0, 0.0, 0.0, linearSceneDepthM));
    return;
  }

  let ndcX = uv.x * 2.0 - 1.0;
  let ndcY = 1.0 - uv.y * 2.0;
  let camForward = vec3<f32>(params.camForwardX, params.camForwardY, params.camForwardZ);
  let camRight = vec3<f32>(params.camRightX, params.camRightY, params.camRightZ);
  let camUp = vec3<f32>(params.camUpX, params.camUpY, params.camUpZ);
  let rayDir = v3norm(
    camForward + camRight * (ndcX * params.tanHalfFovX) + camUp * (ndcY * params.tanHalfFovY)
  );

  let incDown = -sunDir;
  let cosI = fclamp(-v3dot(incDown, upDir), 0.0, 1.0);
  let sin2T = WATER_INV_IOR * WATER_INV_IOR * fmax(0.0, 1.0 - cosI * cosI);
  let cosT = sqrt(fmax(0.0, 1.0 - sin2T));
  let refractedSunDown = v3norm(incDown * WATER_INV_IOR + upDir * (WATER_INV_IOR * cosI - cosT));
  let downCos = fmax(-v3dot(refractedSunDown, upDir), 0.18);

  let cosGamma = v3dot(rayDir, -refractedSunDown);
  let hgPhase = 0.65 * evaluateHgPhase(cosGamma, params.hgAnisotropyG) + 0.35 * evaluateHgPhase(cosGamma, 0.22);
  let sigma = jerlovSigmaRgb(params.jerlovType);
  let scatterCoeff = vec3<f32>(0.085, 0.215, 0.285) + sigma * 0.32;

  let rayUp = v3dot(rayDir, upDir);
  let ceilingHitDist = select(
    params.maxMarchDistM,
    fmax(params.seaSurfaceRelCamY / fmax(rayUp, 1.0e-4), 0.05),
    rayUp > 1.0e-4 && params.seaSurfaceRelCamY > 0.0
  );
  let marchDist = fmax(fmin(fmin(params.maxMarchDistM, linearSceneDepthM), ceilingHitDist), 0.05);
  let dt = marchDist / f32(MARCH_STEPS);
  let eastDir = vec3<f32>(params.eastX, params.eastY, params.eastZ);
  let northDir = vec3<f32>(params.northX, params.northY, params.northZ);
  let sunFlux = fclamp(sunElev + 0.05, 0.0, 1.0) * params.sunIntensity * cloudT;

  let ign = evaluateIgnJitter(gid.x, gid.y);
  var shaftRgb = vec3<f32>(0.0, 0.0, 0.0);
  for (var s: u32 = 0u; s < MARCH_STEPS; s = s + 1u) {
    let tRay = (f32(s) + 0.32 + 0.36 * ign) * dt;
    let samplePos = rayDir * tRay;
    let depthBelowSurface = fmax(params.seaSurfaceRelCamY - v3dot(samplePos, upDir), 0.0);
    let dCeiling = depthBelowSurface / downCos;
    let waterplaneHit = samplePos - refractedSunDown * dCeiling;
    let hitEast = v3dot(waterplaneHit, eastDir);
    let hitNorth = v3dot(waterplaneHit, northDir);
    let causticGain = evaluateWaveFocalCaustic(hitEast, hitNorth, depthBelowSurface);
    let upperColumn = expApprox(-depthBelowSurface * 0.08);
    let shaftGain = causticGain * (0.76 + 0.56 * upperColumn * fclamp(causticGain - 0.85, 0.0, 1.50));
    let vertAtten = expApprox(-depthBelowSurface * 0.025);
    let twoLegExtinction = expVec3(-sigma * (dCeiling + tRay));
    let stepRadiance = scatterCoeff * twoLegExtinction * (sunFlux * hgPhase * shaftGain * vertAtten * dt);
    shaftRgb = shaftRgb + stepRadiance;
  }

  textureStore(GodRayOut, qCoord, vec4<f32>(shaftRgb.x, shaftRgb.y, shaftRgb.z, linearSceneDepthM));
}

@compute @workgroup_size(8, 8, 1)
fn upsampleUnderwaterGodRaysBilateralMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= params.fullW || gid.y >= params.fullH) {
    return;
  }
  let outCoord = vec2<i32>(i32(gid.x), i32(gid.y));
  let uv = vec2<f32>(
    (f32(gid.x) + 0.5) / fmax(f32(params.fullW), 1.0),
    (f32(gid.y) + 0.5) / fmax(f32(params.fullH), 1.0)
  );
  let zFull = readLinearSceneDepth(uv);
  let qMaxX = iclamp(i32(params.quarterW) - 1, 0, 16384);
  let qMaxY = iclamp(i32(params.quarterH) - 1, 0, 16384);
  let qfX = uv.x * f32(params.quarterW) - 0.5;
  let qfY = uv.y * f32(params.quarterH) - 0.5;
  let centerX = i32(floor(qfX + 0.5));
  let centerY = i32(floor(qfY + 0.5));
  let dxM = qfX - f32(centerX - 1);
  let dx0 = qfX - f32(centerX);
  let dxP = qfX - f32(centerX + 1);
  let wxM = exp(-dxM * dxM * GAUSS_INV_TWO_SIGMA2);
  let wx0 = exp(-dx0 * dx0 * GAUSS_INV_TWO_SIGMA2);
  let wxP = exp(-dxP * dxP * GAUSS_INV_TWO_SIGMA2);
  let depthDenom = fmax(params.depthSigmaM, 0.05 * zFull);

  var accumRgb = vec3<f32>(0.0, 0.0, 0.0);
  var weightSum: f32 = 0.0;
  var bestDiff: f32 = 1.0e9;
  var nearestRgb = vec3<f32>(0.0, 0.0, 0.0);

  for (var oy: i32 = -1; oy <= 1; oy = oy + 1) {
    let dY = qfY - f32(centerY + oy);
    let wy = exp(-dY * dY * GAUSS_INV_TWO_SIGMA2);
    let tapY = iclamp(centerY + oy, 0, qMaxY);
    for (var ox: i32 = -1; ox <= 1; ox = ox + 1) {
      let wx = select(select(wx0, wxP, ox > 0), wxM, ox < 0);
      let tapX = iclamp(centerX + ox, 0, qMaxX);
      let tap = textureLoad(GodRayQuarterTex, vec2<i32>(tapX, tapY), 0);
      let tapRgb = vec3<f32>(tap.x, tap.y, tap.z);
      let zDiff = abs(zFull - tap.w);
      if (zDiff < bestDiff) {
        bestDiff = zDiff;
        nearestRgb = tapRgb;
      }
      let wDepth = expApprox(-zDiff / fmax(depthDenom, 1.0e-4));
      let w = wx * wy * wDepth;
      accumRgb = accumRgb + tapRgb * w;
      weightSum = weightSum + w;
    }
  }

  let resolvedRgb = select(nearestRgb, accumRgb / fmax(weightSum, 1.0e-6), weightSum > 1.0e-5);
  textureStore(GodRayOut, outCoord, vec4<f32>(resolvedRgb.x, resolvedRgb.y, resolvedRgb.z, zFull));
}
