// Fullscreen volumetric auroral oval curtain ray-marching composite (Environment/Aurora.wgsl)
// Supports both geographic 360x181 OVATION precipitation grids and analytic WMM2025
// centred-dipole geomagnetic ovals with true RTE WGS84 oblate shell intersection,
// fast periodic 2D/1D field-aligned 3-band curtains (N2+ violet, O I 557.7 nm green,
// O I 630.0 nm ruby-crimson), optically thin emission, Poisson-prefiltered IGN stepping,
// C1 tropospheric dual-limb transmittance, horizon-wide nightside polar surface bounce,
// scene depth occlusion, and linear-HDR / SDR compositing.

struct AuroraUniforms {
  invViewProj: mat4x4<f32>,
  cameraHighAndActivity: vec4<f32>,
  cameraLowAndTime: vec4<f32>,
  // x: near, y: far, z: depthMode (0=log, 1=reverseZ, 2=forwardZ), w: isHdr (1.0=rgba16float)
  depthParams: vec4<f32>,
  // x: mode (0=analytic, 1=geographic grid), y: eqLatMidRad, z: poleLatMidRad, w: intensityScale
  ovalParams: vec4<f32>,
  // x: minAltMeters, y: maxAltMeters, z: mltMidnightLonRad, w: curtainSteps
  shellParams: vec4<f32>,
  // xyz: WMM2025 magAxis, w: eqLatNoonRad
  magAxisAndNoonEq: vec4<f32>,
  // xyz: WMM2025 magPrimeMeridian, w: poleLatNoonRad
  magPrimeAndNoonPole: vec4<f32>,
  // xyz: WMM2025 magEastward, w: eqLatDawnRad
  magEastAndDawnEq: vec4<f32>,
  // xyz: unit sunDirWC, w: cameraAltitudeMeters
  sunDirAndCamAlt: vec4<f32>,
  // xyz: unit camFwdWC, w: surfaceBounceScale
  camFwdAndBounce: vec4<f32>,
  // xyz: WGS84 invRadiiSq (1/a^2, 1/a^2, 1/b^2), w: frameIndex
  ellipsoidInvSqAndFrame: vec4<f32>,
  // x: poleLatDawnRad, y: kpActivity (0..9), zw: reserved
  ovalDawnPoleAndKp: vec4<f32>,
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

const WGS84_A: f32 = 6378137.0;
const WGS84_B: f32 = 6356752.314245;
const WGS84_E2_PRIME: f32 = 0.006739496742276434;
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

// True RTE oblate WGS84 ellipsoid ray intersection keeping centerHigh and centerLow
// strictly separate without float32 high/low collapse or r^2 cancellation.
fn rayEllipsoidAuroraRTE(
  rayDir: vec3<f32>,
  centerHigh: vec3<f32>,
  centerLow: vec3<f32>,
  axes: vec3<f32>,
) -> vec2<f32> {
  let invAxes = vec3<f32>(1.0) / max(axes, vec3<f32>(1.0));
  let rdS = rayDir * invAxes;
  let cHighS = centerHigh * invAxes;
  let cLowS = centerLow * invAxes;
  let a = dot(rdS, rdS);
  if (a <= 1.0e-20) {
    return vec2<f32>(-1.0, -1.0);
  }
  let tClosest = (dot(rdS, cHighS) + dot(rdS, cLowS)) / a;
  let closest = (rdS * tClosest - cHighS) - cLowS;
  let disc = 1.0 - dot(closest, closest);
  if (disc < 0.0) {
    return vec2<f32>(-1.0, -1.0);
  }
  let halfSpan = sqrt(disc / a);
  return vec2<f32>(tClosest - halfSpan, tClosest + halfSpan);
}

fn auroraLocalSurfaceRadius(dirUnit: vec3<f32>) -> f32 {
  let invR2 = dot(dirUnit * dirUnit, u.ellipsoidInvSqAndFrame.xyz);
  let analyticR = WGS84_A * inverseSqrt(1.0 + WGS84_E2_PRIME * dirUnit.z * dirUnit.z);
  return select(analyticR, inverseSqrt(invR2), invR2 > 1.0e-18);
}

fn auroraWrapPeriod(i: f32, period: f32) -> f32 {
  return i - floor(i / period) * period;
}

fn auroraHash1(x: f32) -> f32 {
  var q = fract(x * 0.1031);
  q *= q + 33.33;
  q *= q + q;
  return fract(q);
}

fn auroraHash2(p: vec2<f32>) -> f32 {
  var p3 = fract(vec3<f32>(p.x, p.y, p.x) * 0.1031);
  let d = dot(p3, vec3<f32>(p3.y, p3.z, p3.x) + vec3<f32>(33.33));
  p3 += vec3<f32>(d);
  return fract((p3.x + p3.y) * p3.z);
}

fn auroraPeriodicNoise1(x: f32, period: f32) -> f32 {
  let ix = floor(x);
  let f = x - ix;
  let s = f * f * (3.0 - 2.0 * f);
  let i0 = auroraWrapPeriod(ix, period);
  let i1 = auroraWrapPeriod(i0 + 1.0, period);
  return mix(auroraHash1(i0), auroraHash1(i1), s);
}

fn auroraPeriodicNoise2(p: vec2<f32>, periodX: f32) -> f32 {
  let ix = floor(p.x);
  let iy = floor(p.y);
  let fx = p.x - ix;
  let fy = p.y - iy;
  let sx = fx * fx * (3.0 - 2.0 * fx);
  let sy = fy * fy * (3.0 - 2.0 * fy);
  let ix0 = auroraWrapPeriod(ix, periodX);
  let ix1 = auroraWrapPeriod(ix0 + 1.0, periodX);
  let iy1 = iy + 1.0;
  let n00 = auroraHash2(vec2<f32>(ix0, iy));
  let n10 = auroraHash2(vec2<f32>(ix1, iy));
  let n01 = auroraHash2(vec2<f32>(ix0, iy1));
  let n11 = auroraHash2(vec2<f32>(ix1, iy1));
  return mix(mix(n00, n10, sx), mix(n01, n11, sx), sy);
}

// Continuous area-conserving step-box Gaussian prefilter for asymmetric altitude emission shells.
fn auroraAsymGauss(altKm: f32, pk: f32, sigL: f32, sigR: f32, sigBox: f32) -> f32 {
  let sLE = sqrt(sigL * sigL + sigBox * sigBox);
  let sRE = sqrt(sigR * sigR + sigBox * sigBox);
  let s = select(sRE, sLE, altKm < pk);
  let dz = (altKm - pk) / max(s, 0.1);
  return exp(-0.5 * dz * dz) * ((sigL + sigR) / max(sLE + sRE, 0.1));
}

// Precompute 2-harmonic AuroralOvalModel cosine coefficients (c0, c1, c2) once per fragment.
fn packOvalHarmonics(midLat: f32, noonLat: f32, dawnLat: f32) -> vec3<f32> {
  return vec3<f32>(
    0.25 * (midLat + noonLat) + 0.5 * dawnLat,
    0.5 * (midLat - noonLat),
    0.25 * (midLat + noonLat) - 0.5 * dawnLat,
  );
}

// Zero-noise horizon-wide auroral sky illumination envelope for polar snow/terrain/ocean bounce.
fn evaluateOvalEnvelope(
  dirUnit: vec3<f32>,
  magAxis: vec3<f32>,
  magPrime: vec3<f32>,
  magEast: vec3<f32>,
  midnightDir2D: vec2<f32>,
  eqC: vec3<f32>,
  poC: vec3<f32>,
  actGain: f32,
) -> f32 {
  let xMag = dot(dirUnit, magPrime);
  let yMag = dot(dirUnit, magEast);
  let xyLen = length(vec2<f32>(xMag, yMag));
  let xyUnit = select(vec2<f32>(1.0, 0.0), vec2<f32>(xMag, yMag) / max(xyLen, 1.0e-5), xyLen > 1.0e-5);
  let cosMlt = dot(xyUnit, midnightDir2D);
  let cos2Mlt = 2.0 * cosMlt * cosMlt - 1.0;
  let eqLat = eqC.x + eqC.y * cosMlt + eqC.z * cos2Mlt;
  let poleLat = max(poC.x + poC.y * cosMlt + poC.z * cos2Mlt, eqLat + 0.04);
  let halfW = max(0.5 * (poleLat - eqLat), 0.025);
  let centerLat = 0.5 * (eqLat + poleLat);
  let absLat = acos(clamp(xyLen, 0.0, 1.0));
  let bounceRad = max(abs(absLat - centerLat) - halfW, 0.0);
  if (bounceRad > 0.45) {
    return 0.0;
  }
  let midnightBoost = 0.68 + 0.52 * (0.5 + 0.5 * cosMlt);
  let normD = bounceRad / 0.14;
  return exp(-normD * normD) * midnightBoost * actGain;
}

// Project sample into WMM2025 dipole L-shell footpoint at 105 km and evaluate fast
// periodic 2D folded curtains + 1D high-frequency field-aligned vertical pillars.
// Returns vec3(curtainDensity, discreteArcCore, ovalEnv).
fn evaluateGeomagneticCurtain(
  dirUnit: vec3<f32>,
  rMeters: f32,
  rSurfMeters: f32,
  altKm: f32,
  timeSec: f32,
  magAxis: vec3<f32>,
  magPrime: vec3<f32>,
  magEast: vec3<f32>,
  midnightDir2D: vec2<f32>,
  eqC: vec3<f32>,
  poC: vec3<f32>,
  ovalBoundsCos: vec2<f32>,
  actGain: f32,
  rayDir: vec3<f32>,
  dtFilter: f32,
  tDist: f32,
) -> vec3<f32> {
  let xMag = dot(dirUnit, magPrime);
  let yMag = dot(dirUnit, magEast);
  let xyLen = length(vec2<f32>(xMag, yMag));
  let cosLat = clamp(xyLen, 0.0, 1.0);

  // Follow centred-dipole field line r = L * cos^2(lambda) down to 105 km footpoint.
  let rFoot = rSurfMeters + 105000.0;
  let cosFoot = clamp(cosLat * sqrt(rFoot / max(rMeters, 1.0)), 0.0, 1.0);
  if (cosFoot > ovalBoundsCos.y || cosFoot < ovalBoundsCos.x) {
    return vec3<f32>(0.0);
  }

  let xyUnit = select(vec2<f32>(1.0, 0.0), vec2<f32>(xMag, yMag) / max(xyLen, 1.0e-5), xyLen > 1.0e-5);
  let cosMlt = dot(xyUnit, midnightDir2D);
  let cos2Mlt = 2.0 * cosMlt * cosMlt - 1.0;
  let eqLat = eqC.x + eqC.y * cosMlt + eqC.z * cos2Mlt;
  let poleLat = max(poC.x + poC.y * cosMlt + poC.z * cos2Mlt, eqLat + 0.04);
  let halfW = max(0.5 * (poleLat - eqLat), 0.025);
  let centerLat = 0.5 * (eqLat + poleLat);
  let absFootLat = acos(cosFoot);
  let vOval = (absFootLat - centerLat) / halfW;
  let absVOval = abs(vOval);
  if (absVOval > 1.75) {
    return vec3<f32>(0.0);
  }

  let ovalEnv = exp(-vOval * vOval * 1.15) * (1.0 - smoothstep(1.30, 1.75, absVOval));
  let mlon = atan2(yMag, xMag);
  let uNorm = fract(mlon / TWO_PI + 0.5);

  // Directional footpoint chord metrics for anisotropic Nyquist prefiltering.
  let azDir = -xyUnit.y * magPrime + xyUnit.x * magEast;
  let tangRay = rayDir - dirUnit * dot(rayDir, dirUnit);
  let azDot = dot(tangRay, azDir);
  let dAzimM = abs(azDot) * dtFilter;
  let dMeridM = sqrt(max(dot(tangRay, tangRay) - azDot * azDot, 0.0)) * dtFilter;
  let ringR = max(rMeters * max(cosLat, 0.08), 1.0);
  let dUNorm = (dAzimM / ringR) / TWO_PI;
  let dVOval = dMeridM / max(rMeters * halfW, 1.0);

  // 2-octave seam-free periodic 2D fold warp (8 2D hashes total) with Nyquist damping.
  let nyqFA = exp(-5.0 * (196.0 * dUNorm * dUNorm + 2.7225 * dVOval * dVOval));
  let nyqFB = exp(-5.0 * (900.0 * dUNorm * dUNorm + 10.24 * dVOval * dVOval));
  let rawFA = (auroraPeriodicNoise2(vec2<f32>(uNorm * 14.0 + timeSec * 0.045, vOval * 1.65 - timeSec * 0.025), 14.0) - 0.5) * 2.0;
  let rawFB = (auroraPeriodicNoise2(vec2<f32>(uNorm * 30.0 - timeSec * 0.068 + 5.2, vOval * 3.20 + timeSec * 0.036 + 7.3), 30.0) - 0.5) * 2.0;
  let foldA = rawFA * nyqFA;
  let foldB = rawFB * nyqFB;
  let vW = vOval + foldA * 0.62 + foldB * 0.26;

  // Three sinuous folded curtain sheets with area-conserving Poisson prefiltering (kPre=0.78).
  let s0 = vW + 0.48;
  let s1 = vW - 0.04 + 0.24 * sin(mlon * 5.0 + foldA * 2.4 + timeSec * 0.16) * nyqFA;
  let s2 = vW - 0.56 - 0.20 * cos(mlon * 7.0 - foldB * 2.1 - timeSec * 0.13) * nyqFB;
  let dVW = dVOval + 14.0 * dUNorm * 0.62 * nyqFA + 30.0 * dUNorm * 0.26 * nyqFB;
  let stepVarV = 2.0 * (0.78 * dVW) * (0.78 * dVW);
  let v0 = 0.020 + stepVarV;
  let v1 = 0.015 + stepVarV;
  let v2 = 0.025 + stepVarV;
  let r0 = exp(-(s0 * s0) / v0) * sqrt(0.020 / v0);
  let r1 = exp(-(s1 * s1) / v1) * sqrt(0.015 / v1) * 1.18;
  let r2 = exp(-(s2 * s2) / v2) * sqrt(0.025 / v2) * 0.85;
  let rSum = r0 + r1 + r2;
  let ribbons = rSum / (1.0 + 0.35 * rSum);

  // High-frequency 1D periodic azimuthal vertical field-aligned rays with fold-derivative Nyquist.
  var rayMod = 0.85;
  if (altKm < 245.0) {
    let uRay = uNorm + foldA * 0.0004;
    let dURay = dUNorm + 0.0004 * (14.0 * dUNorm + 1.65 * dVOval) * nyqFA;
    let dPixU = ((tDist * 0.00075) / ringR) / TWO_PI;
    let dSq = dURay * dURay + dPixU * dPixU;
    let n0 = exp(-2.8 * 67600.0 * dSq);
    let n1 = exp(-2.8 * 435600.0 * dSq);
    let n2 = exp(-2.8 * 2073600.0 * dSq);
    let rP0 = select(0.5, mix(0.5, auroraPeriodicNoise1(uRay * 260.0 + timeSec * 0.14, 260.0), n0), n0 > 0.03);
    let rP1 = select(0.5, mix(0.5, auroraPeriodicNoise1(uRay * 660.0 - timeSec * 0.21 + 19.3, 660.0), n1), n1 > 0.03);
    let rP2 = select(0.5, mix(0.5, auroraPeriodicNoise1(uRay * 1440.0 + timeSec * 0.29 + 41.7, 1440.0), n2), n2 > 0.03);
    let pillar = smoothstep(0.24, 0.76, clamp(rP0 * 0.30 + rP1 * 0.40 + rP2 * 0.30, 0.0, 1.0));
    rayMod = mix(0.08 + 2.75 * pillar * pillar, 0.85, smoothstep(185.0, 245.0, altKm));
  }

  let midnightBoost = 0.68 + 0.52 * (0.5 + 0.5 * cosMlt);
  let discreteArc = ribbons * rayMod * ovalEnv * midnightBoost * actGain;
  let diffuseOval = ovalEnv * 0.011 * midnightBoost * actGain;
  return vec3<f32>(discreteArc + diffuseOval, discreteArc, ovalEnv * midnightBoost * actGain);
}

@fragment
fn fragmentMain(input: VOut) -> @location(0) vec4<f32> {
  let dims = textureDimensions(sceneColor, 0);
  let maxCoord = vec2<i32>(max(dims, vec2<u32>(1u))) - vec2<i32>(1);
  let pixelCoord = clamp(vec2<i32>(input.uv * vec2<f32>(dims)), vec2<i32>(0), maxCoord);
  let scene = textureLoad(sceneColor, pixelCoord, 0);
  let rawDepth = textureLoad(sceneDepth, pixelCoord, 0).r;

  let near = max(u.depthParams.x, 1.0e-4);
  let far = max(u.depthParams.y, near + 1.0);
  let linearZ = auroraLinearDepth(rawDepth, near, far, u.depthParams.z);

  let ndc = vec2<f32>(input.uv.x * 2.0 - 1.0, 1.0 - input.uv.y * 2.0);
  let rayClip = u.invViewProj * vec4<f32>(ndc, 0.5, 1.0);
  let rayDir = normalize(rayClip.xyz / select(1.0, rayClip.w, abs(rayClip.w) > 1.0e-7));
  let camFwd = normalize(u.camFwdAndBounce.xyz);
  let viewCos = max(dot(rayDir, camFwd), 0.1);
  var sceneEyeDist = select(1.0e12, linearZ / viewCos, linearZ < 1.0e11);

  let centerHigh = -u.cameraHighAndActivity.xyz;
  let centerLow = -u.cameraLowAndTime.xyz;
  let effMinAlt = max(u.shellParams.x - 10000.0, 88000.0);
  let maxAlt = max(u.shellParams.y, effMinAlt + 40000.0);
  let earthAxes = vec3<f32>(WGS84_A, WGS84_A, WGS84_B);
  let innerAxes = earthAxes + vec3<f32>(effMinAlt);
  let outerAxes = earthAxes + vec3<f32>(maxAlt);

  let hitOuter = rayEllipsoidAuroraRTE(rayDir, centerHigh, centerLow, outerAxes);
  if (hitOuter.y <= 0.0) {
    return scene;
  }
  let hitInner = rayEllipsoidAuroraRTE(rayDir, centerHigh, centerLow, innerAxes);
  let hitEarth = rayEllipsoidAuroraRTE(rayDir, centerHigh, centerLow, earthAxes);

  // Guard orbital planet-disk and above-limb rays against stale frustum/DepthPlane depth.
  let isOrbital = u.sunDirAndCamAlt.w > 120000.0;
  if (isOrbital && hitEarth.x > 0.0 && sceneEyeDist < hitEarth.x - 20000.0) {
    sceneEyeDist = hitEarth.x;
  } else if (isOrbital && hitEarth.x <= 0.0 && sceneEyeDist < hitOuter.y) {
    sceneEyeDist = 1.0e12;
  }

  // RTE closest-approach tangent altitude and cubic C1 tropospheric transmittance for far limb.
  let tClose = max(dot(rayDir, centerHigh) + dot(rayDir, centerLow), 0.0);
  let relClose = (rayDir * tClose - centerHigh) - centerLow;
  let rClose = length(relClose);
  let dirClose = relClose / max(rClose, 1.0);
  let hTang = rClose - auroraLocalSurfaceRadius(dirClose);
  let rawLimb = select(0.0, smoothstep(15000.0, 68000.0, hTang), hitEarth.x <= 0.0);
  let farLimbTrans = rawLimb * rawLimb * rawLimb;

  var tStart = max(hitOuter.x, 0.0);
  var tEndFull = min(hitOuter.y, sceneEyeDist);
  // Clamp against solid Earth so downward ground rays never bleed antipodal aurora through the globe.
  if (hitEarth.x > 0.0) {
    tEndFull = min(tEndFull, hitEarth.x + 500.0);
  }
  let insideInner = hitInner.x < 0.0 && hitInner.y > 0.0;
  if (hitInner.x < 0.0 && hitInner.y > 0.0) {
    // Camera sits inside the inner shell (e.g., ground/aircraft view): march from inner shell exit upward.
    tStart = max(tStart, hitInner.y);
  } else if (hitInner.x > 0.0 && hitEarth.x > 0.0) {
    // Orbital ray hitting the planet disk: terminate at inner shell entry so 100% of steps stay inside aurora.
    tEndFull = min(tEndFull, hitInner.x);
  } else if (hitInner.x > 0.0 && farLimbTrans <= 1.0e-5) {
    tEndFull = min(tEndFull, hitInner.x);
  }

  let hasDualLimb = hitInner.x > tStart && hitEarth.x <= 0.0 && hitInner.y < tEndFull && farLimbTrans > 1.0e-5;
  let seg1Len = select(max(tEndFull - tStart, 0.0), max(hitInner.x - tStart, 0.0), hasDualLimb);
  let seg2Len = select(0.0, max(tEndFull - hitInner.y, 0.0), hasDualLimb);
  let effSpan = seg1Len + seg2Len * farLimbTrans;
  let pathNorm = 1.0 / (1.0 + effSpan * 1.8e-6);

  // Hoist loop-invariant geomagnetic basis, 2-harmonic oval coefficients & conservative cosFoot bounds.
  let magAxis = normalize(u.magAxisAndNoonEq.xyz);
  let magPrime = normalize(u.magPrimeAndNoonPole.xyz);
  let magEast = normalize(u.magEastAndDawnEq.xyz);
  let midnightDir2D = vec2<f32>(cos(u.shellParams.z), sin(u.shellParams.z));
  let midEq = max(u.ovalParams.y, 0.65);
  let midPole = max(u.ovalParams.z, midEq + 0.04);
  let noonEq = select(midEq, u.magAxisAndNoonEq.w, u.magAxisAndNoonEq.w > 0.1);
  let noonPole = select(midPole, u.magPrimeAndNoonPole.w, u.magPrimeAndNoonPole.w > 0.1);
  let dawnEq = select(0.5 * (midEq + noonEq), u.magEastAndDawnEq.w, u.magEastAndDawnEq.w > 0.1);
  let dawnPole = select(0.5 * (midPole + noonPole), u.ovalDawnPoleAndKp.x, u.ovalDawnPoleAndKp.x > 0.1);
  let eqC = packOvalHarmonics(midEq, noonEq, dawnEq);
  let poC = packOvalHarmonics(midPole, noonPole, dawnPole);
  let eqMin = eqC.x - abs(eqC.y) - abs(eqC.z);
  let eqMax = eqC.x + abs(eqC.y) + abs(eqC.z);
  let poMax = max(poC.x + abs(poC.y) + abs(poC.z), eqMax + 0.04);
  let dC = poC - eqC;
  let maxHalfW = max(0.5 * (dC.x + abs(dC.y) + abs(dC.z)), 0.025);
  let minOvalCosLat = cos(min(0.5 * PI, poMax + 0.75 * maxHalfW + 0.01));
  let maxOvalCosLat = cos(max(0.0, eqMin - 0.75 * maxHalfW - 0.01));
  let ovalBoundsCos = vec2<f32>(minOvalCosLat, maxOvalCosLat);
  let actGain = clamp(u.cameraHighAndActivity.w * 1.45 + 0.25, 0.20, 2.15);

  let sunDir = normalize(u.sunDirAndCamAlt.xyz);
  let timeSec = u.cameraLowAndTime.w;
  let useGeoGrid = u.ovalParams.x > 0.5;
  var accumRgb = vec3<f32>(0.0);

  if (effSpan > 1.0) {
    let effSteps = clamp(i32(u.shellParams.w), 12, 24);
    let halfSteps = effSteps / 2;
    let n2 = select(0, halfSteps, hasDualLimb);
    let n1 = select(effSteps, effSteps - min(halfSteps, i32(floor(f32(effSteps - halfSteps) * rawLimb + 0.5))), hasDualLimb);
    let totalSteps = n1 + n2;
    let isGrazingAboveInner = !hasDualLimb && !insideInner && hitInner.x <= 0.0;
    let aWarp = 0.50;
    let baseFilterDt = effSpan / f32(effSteps);
    // Static Jimenez IGN per-pixel jitter eliminates orbital limb step banding with zero temporal flicker.
    let jitter = fract(52.9829189 * fract(dot(vec2<f32>(pixelCoord), vec2<f32>(0.06711056, 0.00583715))));

    for (var i: i32 = 0; i < totalSteps; i = i + 1) {
      let inSeg2 = hasDualLimb && i >= n1;
      let segSteps = select(f32(n1), f32(max(n2, 1)), inSeg2);
      let segIdx = select(f32(i), f32(i - n1), inSeg2);
      let uLin = (segIdx + jitter) / segSteps;

      var sWarp = uLin;
      var jac = 1.0;
      if (inSeg2 || insideInner) {
        sWarp = (1.0 - aWarp) * uLin + aWarp * uLin * uLin;
        jac = (1.0 - aWarp) + 2.0 * aWarp * uLin;
      } else if (isGrazingAboveInner) {
        let vMid = abs(2.0 * uLin - 1.0);
        let wMid = (1.0 - aWarp) * vMid + aWarp * vMid * vMid;
        sWarp = select(0.5 + 0.5 * wMid, 0.5 * (1.0 - wMid), uLin < 0.5);
        jac = (1.0 - aWarp) + 2.0 * aWarp * vMid;
      } else {
        let q = 1.0 - uLin;
        sWarp = 1.0 - ((1.0 - aWarp) * q + aWarp * q * q);
        jac = (1.0 - aWarp) + 2.0 * aWarp * q;
      }

      let segLen = select(seg1Len, seg2Len, inSeg2);
      let t = select(tStart + sWarp * seg1Len, hitInner.y + sWarp * seg2Len, inSeg2);
      let dtEmit = (segLen / segSteps) * jac;
      let dtFilter = select(baseFilterDt * jac, max(baseFilterDt, seg2Len / f32(max(n2, 1))) * jac, inSeg2);
      let segW = select(1.0, farLimbTrans, inSeg2);

      let relFromCenter = (rayDir * t - centerHigh) - centerLow;
      let r = length(relFromCenter);
      let dirUnit = relFromCenter / max(r, 1.0);

      let nightVis = 1.0 - smoothstep(-0.10, 0.12, dot(dirUnit, sunDir));
      if (nightVis <= 0.005) {
        continue;
      }

      let rSurf = auroraLocalSurfaceRadius(dirUnit);
      let altKm = (r - rSurf) * 0.001;
      if (altKm < 88.0 || altKm > maxAlt * 0.001 + 10.0) {
        continue;
      }

      var curtainDens = 0.0;
      var discreteCore = 0.0;
      if (useGeoGrid) {
        let lon = atan2(dirUnit.y, dirUnit.x);
        let lat = asin(clamp(dirUnit.z, -1.0, 1.0));
        let uCoord = fract(lon / TWO_PI + 0.5);
        let vCoord = clamp(0.5 - lat / PI, 0.0, 1.0);
        let geoVal = textureSampleLevel(ovationGrid, ovationSampler, vec2<f32>(uCoord, vCoord), 0.0).r;
        let rayTex = auroraPeriodicNoise1(uCoord * 360.0 + timeSec * 0.08, 360.0);
        curtainDens = geoVal * (0.65 + 0.70 * rayTex);
        discreteCore = geoVal * rayTex;
      } else {
        let cEval = evaluateGeomagneticCurtain(
          dirUnit, r, rSurf, altKm, timeSec,
          magAxis, magPrime, magEast, midnightDir2D,
          eqC, poC, ovalBoundsCos, actGain, rayDir, dtFilter, t,
        );
        curtainDens = cEval.x;
        discreteCore = cEval.y;
      }
      if (curtainDens <= 1.0e-4) {
        continue;
      }

      // Poisson-prefiltered optically thin 3-band auroral altitude emission (true WGS84 km).
      let dAltKm = abs(dot(rayDir, dirUnit)) * dtFilter * 0.001;
      let sigBox = 0.78 * dAltKm;
      let padV = max(2.5, sigBox);
      let padG = max(3.2, sigBox);
      let padR = max(20.0, sigBox);
      let botCutV = smoothstep(95.5 - padV, 95.5 + padV, altKm);
      let botCutG = smoothstep(104.5 - padG, 104.5 + padG, altKm);
      let redCut = smoothstep(178.0 - padR, 178.0 + padR, altKm);

      let wViolet = auroraAsymGauss(altKm, 100.5, 4.0, 4.2, sigBox) * botCutV * (0.45 + 1.35 * clamp(discreteCore, 0.0, 1.5));
      let wGreen = auroraAsymGauss(altKm, 117.0, 6.2, 26.0, sigBox) * botCutG;
      let wRed = auroraAsymGauss(altKm, 232.0, 24.0, 42.0, sigBox) * redCut;

      let spectral =
        vec3<f32>(0.62, 0.04, 1.00) * (wViolet * 1.25) +
        vec3<f32>(0.05, 1.00, 0.34) * (wGreen * 1.75) +
        vec3<f32>(0.96, 0.03, 0.04) * (wRed * 0.095);
      let topFade = 1.0 - smoothstep(maxAlt * 0.001 - 35.0, maxAlt * 0.001 + 2.0, altKm);
      accumRgb += spectral * (curtainDens * nightVis * topFade * dtEmit * 3.1e-6 * pathNorm * segW);
    }
  }

  // Zero-noise physical nightside polar snow/terrain/ocean auroral sky bounce on surface hits.
  var bounceRgb = vec3<f32>(0.0);
  let bounceScale = max(u.camFwdAndBounce.w, 0.0);
  let hitSurface = (linearZ < 1.0e11) || (hitEarth.x > 0.0);
  if (bounceScale > 0.001 && hitSurface) {
    let hitDist = select(hitEarth.x, min(sceneEyeDist, select(sceneEyeDist, hitEarth.x, hitEarth.x > 0.0)), linearZ < 1.0e11);
    if (hitDist > 0.0 && hitDist < 1.0e10) {
      let hitRel = (rayDir * hitDist - centerHigh) - centerLow;
      let hitR = length(hitRel);
      let hitDir = hitRel / max(hitR, 1.0);
      let hitNight = 1.0 - smoothstep(-0.08, 0.06, dot(hitDir, sunDir));
      if (hitNight > 0.005) {
        let ovalBounce = evaluateOvalEnvelope(hitDir, magAxis, magPrime, magEast, midnightDir2D, eqC, poC, actGain);
        let lowAltGate = 1.0 - smoothstep(15000.0, 120000.0, u.sunDirAndCamAlt.w);
        let bounceGain = ovalBounce * hitNight * bounceScale * mix(0.0005, 0.0038, lowAltGate);
        bounceRgb = vec3<f32>(0.08, 0.58, 0.28) * bounceGain;
      }
    }
  }

  let scaled = (accumRgb + bounceRgb) * max(u.ovalParams.w, 0.0);
  if (scaled.r + scaled.g + scaled.b <= 1.0e-6) {
    return scene;
  }
  if (u.depthParams.w > 0.5) {
    return vec4<f32>(scene.rgb + scaled, scene.a);
  }
  // Identity-at-zero exponential screen-over in linear light: preserves dark sky & crisp stars with zero seam.
  let sceneLin = pow(max(scene.rgb, vec3<f32>(0.0)), vec3<f32>(2.2));
  let outLin = vec3<f32>(1.0) - (vec3<f32>(1.0) - clamp(sceneLin, vec3<f32>(0.0), vec3<f32>(1.0))) * exp(-scaled);
  return vec4<f32>(pow(clamp(outLin, vec3<f32>(0.0), vec3<f32>(1.0)), vec3<f32>(1.0 / 2.2)), scene.a);
}
