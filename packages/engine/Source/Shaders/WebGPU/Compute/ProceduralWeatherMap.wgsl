// Two-pass GPU global synoptic weather map generator (`Compute/ProceduralWeatherMap.wgsl`).
//
// Pass 1 (`generateProceduralWeather`) evaluates a 3D unit-sphere Norwegian-model
// synoptic solver over 20 evolving baroclinic pressure centers (12 extratropical
// cyclones with Coriolis-handed comma heads, sharp convective cold-front squall
// arcs, sloping warm-front shields, clear dry slots, and post-frontal open-cell
// cumulus + 8 subtropical anticyclone clear bowls) combined with a seasonal
// undulating ITCZ and Rossby mid-latitude wave. Evaluating strictly on the 3D
// unit sphere guarantees 0.0 antimeridian (+/-180 deg) seam and smooth time
// evolution.
//
// Channel packing matches `WeatherTexPacker` / `CloudFieldAndStamps.wgsl`:
//   R = cloud coverage [0..1]
//   G = cloud type / convective genus bias (0.15 stratus .. 0.50 cumulus .. 0.95 Cb)
//   B = normalized cloud base elevation shift (0.00 low .. 0.14 sloping warm front)
//   A = optical density & precipitation bias [0..1]
//
// Pass 2 (`applyPolarLowPass`) performs a full-span strided 64-tap zonal low-pass
// above `polarLatThreshold` and full-circumference reduction across the polar cap.

struct SynopticSystem {
  // xyz = unit-sphere center, w = angular radius in radians
  centerAndRadius: vec4<f32>,
  // xyz = unit local East tangent vector at center, w = strength * lifecycle envelope
  eastAndStrength: vec4<f32>,
  // x = hemiSign (+1 N / -1 S), y = occlusionPhase [0..1],
  // z = kind (+1 cyclone, -1 anticyclone), w = frontCurvature
  frontMeta: vec4<f32>,
};

struct WeatherGenUniforms {
  dimsAndCount: vec4<u32>,     // x=width, y=height, z=systemCount, w=seedHash
  timeAndPolar: vec4<f32>,     // x=polarLatThreshold, y=simHours, z=seasonRad, w=jetPhaseRad
  climateParams: vec4<f32>,    // x=itczLatRad, y=itczStrength, z=rossbyAmp, w=rossbyWaveNum
  globalParams: vec4<f32>,     // x=coverageScale, y=evolEnabled, z=seedFracA, w=seedFracB
  systems: array<SynopticSystem, 20>,
};

@group(0) @binding(0) var<uniform> params: WeatherGenUniforms;
@group(0) @binding(1) var rawWeatherOut: texture_storage_2d_array<rgba8unorm, write>;
@group(0) @binding(2) var rawWeatherIn: texture_2d_array<f32>;
@group(0) @binding(3) var finalWeatherOut: texture_storage_2d_array<rgba8unorm, write>;

const PI: f32 = 3.141592653589793;
const TWO_PI: f32 = 6.283185307179586;

fn wrapIndex(i: i32, period: i32) -> i32 {
  return ((i % period) + period) % period;
}

// Fast 3D hash -> [0, 1] for seamless unit-sphere FBM (zero 2D UV seam).
fn hash31(p: vec3<f32>) -> f32 {
  var q = fract(p * vec3<f32>(0.1031, 0.1030, 0.0973));
  q += vec3<f32>(dot(q, q.yzx + vec3<f32>(33.33)));
  return fract((q.x + q.y) * q.z);
}

fn valueNoise3D(p: vec3<f32>) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (vec3<f32>(3.0) - 2.0 * f);
  let n000 = hash31(i + vec3<f32>(0.0, 0.0, 0.0));
  let n100 = hash31(i + vec3<f32>(1.0, 0.0, 0.0));
  let n010 = hash31(i + vec3<f32>(0.0, 1.0, 0.0));
  let n110 = hash31(i + vec3<f32>(1.0, 1.0, 0.0));
  let n001 = hash31(i + vec3<f32>(0.0, 0.0, 1.0));
  let n101 = hash31(i + vec3<f32>(1.0, 0.0, 1.0));
  let n011 = hash31(i + vec3<f32>(0.0, 1.0, 1.0));
  let n111 = hash31(i + vec3<f32>(1.0, 1.0, 1.0));
  let nx00 = mix(n000, n100, u.x);
  let nx10 = mix(n010, n110, u.x);
  let nx01 = mix(n001, n101, u.x);
  let nx11 = mix(n011, n111, u.x);
  return mix(mix(nx00, nx10, u.y), mix(nx01, nx11, u.y), u.z);
}

fn fbm3D(p: vec3<f32>) -> f32 {
  var acc: f32 = 0.0;
  var amp: f32 = 0.52;
  var pos = p;
  for (var o: i32 = 0; o < 4; o = o + 1) {
    acc += amp * valueNoise3D(pos);
    pos = pos * 2.07 + vec3<f32>(17.3, -11.9, 23.1);
    amp *= 0.5;
  }
  return acc;
}

// Smooth 3D advected multi-scale synoptic noise (zero Rodrigues radial pinch
// and zero coarse 187 km Voronoi blotches — crisp 22 km polygonal marine open-cell
// honeycombs are synthesized at native screen resolution in ProceduralClouds.wgsl).
fn weatherNoiseAtDrift(pUnit: vec3<f32>, seedOff: vec3<f32>, zonalDrift: f32) -> vec4<f32> {
  let driftCos = cos(zonalDrift);
  let driftSin = sin(zonalDrift);
  let pAdv = vec3<f32>(
    pUnit.x * driftCos - pUnit.y * driftSin,
    pUnit.x * driftSin + pUnit.y * driftCos,
    pUnit.z,
  );
  let macroN = fbm3D(pAdv * 3.6 + seedOff);
  let mesoN = fbm3D(pAdv * 8.8 + seedOff * 1.7 + vec3<f32>(macroN * 1.05));
  let fineN = valueNoise3D(pAdv * 20.0 + seedOff * 2.3 + vec3<f32>(mesoN * 1.25));
  let marineRegime = fbm3D(pAdv * 6.8 + seedOff * 1.9 + vec3<f32>(macroN * 0.72, -mesoN * 0.58, fineN * 0.40));
  return vec4<f32>(macroN, mesoN, fineN, marineRegime);
}

// Mixing angular velocities before integrating from the epoch stretches noise
// by thousands of turns. Blend the two moving samples only in the wind transition.
// At the endpoints retain the original rate arithmetic and one noise evaluation.
fn advectedWeatherNoise(
  pUnit: vec3<f32>,
  seedOff: vec3<f32>,
  absLat: f32,
  simHours: f32,
) -> vec4<f32> {
  let band = smoothstep(0.32, 0.68, absLat);
  let firstRate = mix(-0.012, 0.022, floor(band));
  let first = weatherNoiseAtDrift(pUnit, seedOff, firstRate * simHours);
  if (floor(band) == ceil(band)) {
    return first;
  }
  let secondRate = mix(-0.012, 0.022, ceil(band));
  let second = weatherNoiseAtDrift(pUnit, seedOff, secondRate * simHours);
  return mix(first, second, band);
}

// Smooth monotonic logarithmic frontal curvature without radial pinch cusps.
fn frontalCurl(radius: f32, occlusion: f32, curvature: f32) -> f32 {
  let bendRadius = sqrt(radius * radius + 0.018);
  return log(bendRadius + 0.045) * (3.25 + 1.45 * occlusion) * curvature;
}

@compute @workgroup_size(8, 8, 1)
fn generateProceduralWeather(@builtin(global_invocation_id) gid: vec3<u32>) {
  let width = params.dimsAndCount.x;
  let height = params.dimsAndCount.y;
  if (gid.x >= width || gid.y >= height) {
    return;
  }

  let u = (f32(gid.x) + 0.5) / f32(width);
  let v = (f32(gid.y) + 0.5) / f32(height);
  let lon = (u - 0.5) * TWO_PI;
  let lat = (0.5 - v) * PI;
  let cosLat = cos(lat);
  let sinLat = sin(lat);
  let p = vec3<f32>(cosLat * cos(lon), cosLat * sin(lon), sinLat);
  let absLat = abs(lat);

  // Spherical advected noise coordinates (differential zonal drift by latitude).
  let simHours = params.timeAndPolar.y;
  let jetPhase = params.timeAndPolar.w;
  let seedOff = vec3<f32>(
    params.globalParams.z * 37.0,
    params.globalParams.w * 41.0,
    (params.globalParams.z + params.globalParams.w) * 19.0,
  );
  let sysCount = min(params.dimsAndCount.z, 20u);
  let weatherNoise = advectedWeatherNoise(p, seedOff, absLat, simHours);
  let macroN = weatherNoise.x;
  let mesoN = weatherNoise.y;
  let fineN = weatherNoise.z;
  let marineRegimeN = weatherNoise.w;
  let warpScalar = (macroN - 0.5) * 0.24 + (mesoN - 0.5) * 0.12;

  // ── 1. Macro Planetary Climate Belts ──
  // Seasonal ITCZ convective clusters along equatorial convergence trough.
  let itczCenter = params.climateParams.x
    + 0.055 * sin(lon * 3.0 + jetPhase * 0.7)
    + 0.032 * cos(lon * 5.0 - jetPhase * 0.45);
  let itczDist = abs(lat - itczCenter);
  let itczBand = exp(-(itczDist * itczDist) / (2.0 * 0.088 * 0.088));
  let itczClusters = smoothstep(0.38, 0.74, macroN * 0.55 + mesoN * 0.45);
  let itczCov = itczBand * itczClusters * params.climateParams.y * 0.92;

  // Subtropical Hadley subsidence zones (~16..34 deg) carve wide clear blue oceans.
  let subtropDist = abs(absLat - 0.44);
  let subtropDry = exp(-(subtropDist * subtropDist) / (2.0 * 0.17 * 0.17));

  // Mid-latitude Rossby storm-track background wave (~40..64 deg).
  let rossbyLat = 0.88 + params.climateParams.z
    * sin(lon * params.climateParams.w - jetPhase);
  let rossbyDist = abs(absLat - rossbyLat);
  let rossbyBand = exp(-(rossbyDist * rossbyDist) / (2.0 * 0.22 * 0.22));
  let rossbyCov = rossbyBand * smoothstep(0.42, 0.80, macroN * 0.62 + mesoN * 0.38) * 0.38;

  // Polar stratiform deck (> 64 deg) modulated softly without pinching.
  let polarBand = smoothstep(1.06, 1.38, absLat);
  let polarCov = polarBand * (0.28 + 0.40 * smoothstep(0.32, 0.74, macroN));

  // Ambient fair-weather marine stratocumulus & trade cumulus regime probability
  // (smooth basin carrier — fine 22 km open-cell polygons carve in ProceduralClouds.wgsl).
  let marinePatchGate = smoothstep(0.48, 0.80, macroN);
  let tradeCumulus = (1.0 - subtropDry * 0.82) * marinePatchGate
    * smoothstep(0.32, 0.78, marineRegimeN * 0.62 + mesoN * 0.38) * 0.40;

  var cov = clamp(max(max(itczCov, rossbyCov * 0.68), max(polarCov * 0.78, tradeCumulus)), 0.0, 1.0);
  // Crisp Hadley subsidence drying across subtropical oceans.
  cov *= (1.0 - subtropDry * 0.68 * (1.0 - itczBand));

  // Weighted channel accumulators (default cumulus neutral).
  var genusAccum = mix(0.48, 0.82, clamp(itczCov * 1.2, 0.0, 1.0));
  genusAccum = mix(genusAccum, 0.22, polarBand * 0.75);
  var baseShiftAccum = polarBand * 0.02;
  var densityAccum = mix(0.46, 0.86, clamp(itczCov * 1.15, 0.0, 1.0));
  densityAccum = mix(densityAccum, 0.42, polarBand * 0.5);

  // ── 2. 20 Live Morphing Norwegian-Model Frontal Systems + 3-Layer Wind Tensor ──
  var drySlotSuppress: f32 = 0.0;
  var highSuppress: f32 = 0.0;
  var coldFrontPeak: f32 = 0.0;
  var warmFrontPeak: f32 = 0.0;
  var commaHeadPeak: f32 = 0.0;
  var cirrusOutflowPeak: f32 = 0.0;
  var topHeightAccum: f32 = clamp(0.14 + 0.16 * cov + 0.24 * itczCov, 0.0, 1.0);
  // Planetary 850 hPa lower-troposphere wind (uLowE, vLowN), 250 hPa jet (uUppE, vUppN),
  // vertical motion (wVert: +updraft / -downdraft), and cyclonic convergence (vortConv).
  let tradeGate = smoothstep(0.62, 0.14, absLat);
  let midLatJet = sin(absLat * 2.0) * sin(absLat * 2.0);
  let polarEast = smoothstep(1.08, 1.32, absLat);
  var uLowE: f32 = 0.28 * midLatJet - 0.34 * tradeGate - 0.22 * polarEast;
  var vLowN: f32 =
    0.09 * cos(lon * params.climateParams.w - jetPhase) -
    0.16 * sign(lat - itczCenter) * tradeGate * smoothstep(0.02, 0.30, abs(lat - itczCenter));
  var wVert: f32 = itczCov * 0.52 + rossbyCov * 0.16 - subtropDry * (1.0 - itczBand) * 0.40;
  var vortConv: f32 = itczBand * 0.28 - subtropDry * (1.0 - itczBand) * 0.26;
  let jetOffset = (absLat - rossbyLat) / 0.24;
  let upperJetBand = exp(-jetOffset * jetOffset);
  var uUppE: f32 = 0.64 * upperJetBand + 0.18 * midLatJet - 0.14 * tradeGate;
  var vUppN: f32 = 0.32 * cos(lon * params.climateParams.w - jetPhase) * upperJetBand;
  let pEast = vec3<f32>(-sin(lon), cos(lon), 0.0);
  let pNorthRaw = cross(p, pEast);
  let pNorth = select(vec3<f32>(0.0, 0.0, 1.0), pNorthRaw / max(length(pNorthRaw), 1.0e-5), length(pNorthRaw) > 1.0e-5);

  for (var i: u32 = 0u; i < sysCount; i = i + 1u) {
    let sys = params.systems[i];
    let strength = sys.eastAndStrength.w;
    if (strength <= 0.002) {
      continue;
    }
    let center = sys.centerAndRadius.xyz;
    let angRadius = max(sys.centerAndRadius.w, 0.06);
    let cosAng = clamp(dot(p, center), -1.0, 1.0);
    // Fast angular bounding reject (> 2.35 * angRadius).
    let maxAng = min(angRadius * 2.35, 1.45);
    if (cosAng < cos(maxAng)) {
      continue;
    }

    let angDist = acos(cosAng);
    let rNorm = angDist / angRadius;
    let east = sys.eastAndStrength.xyz;
    let north = cross(center, east);
    let hemi = sys.frontMeta.x; // +1 N, -1 S
    let occlusion = sys.frontMeta.y;
    let kind = sys.frontMeta.z;
    let curv = sys.frontMeta.w;

    // Local tangent coordinates in units of system radius:
    // +x = East, +y = Poleward (flipped in Southern Hemisphere for exact Coriolis symmetry).
    let diff = p - center * cosAng;
    let diffLen = length(diff);
    let tangScale = select(0.0, angDist / max(diffLen, 1.0e-5), diffLen > 1.0e-5);
    let lx = dot(diff, east) * tangScale / angRadius;
    let ly = (dot(diff, north) * tangScale / angRadius) * hemi;

    if (kind < 0.0) {
      // ── Subtropical / Polar Anticyclone: outward spiral + core subsidence downdraft ──
      let bowl = smoothstep(1.12, 0.14, rNorm + warpScalar * 0.42) * strength;
      highSuppress = max(highSuppress, bowl * 0.78);
      let antiScale = 1.0 / (0.28 + rNorm * rNorm);
      let antiW = exp(-rNorm * rNorm * 0.55) * strength;
      let aTanX = (ly * 0.86 + lx * 0.24) * antiScale;
      let aTanY = ((-lx * 0.86 + ly * 0.24) * antiScale) * hemi;
      let worldAnti = east * aTanX + north * aTanY;
      uLowE += dot(worldAnti, pEast) * antiW * 0.62;
      vLowN += dot(worldAnti, pNorth) * antiW * 0.62;
      wVert -= bowl * 0.46;
      vortConv -= bowl * 0.44;
      let rim = exp(-pow((rNorm - 1.15) / 0.24, 2.0))
        * smoothstep(-0.18, 0.72, lx) * strength * (0.48 * smoothstep(0.34, 0.74, mesoN) + 0.52 * smoothstep(0.30, 0.74, marineRegimeN));
      cov = max(cov, rim * 0.42);
      continue;
    }

    // ── Extratropical Baroclinic Cyclone (Asymmetric Norwegian Comma + Clean Eye) ──
    // Single asymmetric baroclinic comma head with FBM breakup (no concentric
    // cosine rings and no radial pinch).
    let theta = atan2(ly, select(lx, 1.0, rNorm < 1.0e-5));
    let poleward = smoothstep(-0.34, 0.28, ly);
    let moisture = (fineN - 0.5) * 0.44 + (mesoN - 0.5) * 0.56;
    let rWarp = rNorm + warpScalar * 0.34 - poleward * moisture * 0.36;
    let spiralPhase = theta + frontalCurl(rNorm, occlusion, curv)
      + warpScalar * 1.35 + (mesoN - 0.5) * 1.15;
    // Two integer-harmonic logarithmic spiral arms separated by clear dry lanes
    // (strict 1x angular harmonic + radial pitch shift -> zero theta = +/-PI branch cut).
    let arm1 = pow(smoothstep(0.06, 0.92, cos(spiralPhase - 0.25)), 1.65);
    let arm2 = pow(
      smoothstep(
        0.18,
        0.94,
        cos(spiralPhase + 2.45 + 0.85 * log(rNorm + 0.25) + (macroN - 0.5) * 1.4),
      ),
      1.8,
    ) * smoothstep(0.32, 0.72, rNorm)
      * (1.0 - smoothstep(1.15, 1.55, rNorm))
      * smoothstep(0.32, 0.74, mesoN);
    let commaArm = max(arm1, arm2 * 0.82);
    let eyeCoreClear = smoothstep(0.035, 0.125, rNorm + (macroN - 0.5) * 0.04);
    let commaHeadMask = smoothstep(1.52, 0.14, rWarp) * smoothstep(-0.52, 0.32, ly + 0.34 - lx * 0.14);
    let innerWrap = smoothstep(0.62, 0.08, rWarp) * (0.20 + 0.80 * commaArm) * eyeCoreClear;
    let outerShield = commaHeadMask * mix(0.14 + 0.86 * commaArm, 0.22 + 0.78 * commaArm, poleward * 0.72);
    let commaNoise = smoothstep(0.14, 0.78, macroN * 0.42 + mesoN * 0.38 + fineN * 0.20);
    let commaVal = clamp(max(innerWrap, outerShield) * (0.28 + 0.82 * commaNoise) * strength * 1.12, 0.0, 1.0);
    commaHeadPeak = max(commaHeadPeak, commaVal);

    // 850 hPa inward cyclonic Rankine vortex spiral (no 1/rNorm cusp)
    // + 250 hPa anticyclonic upper-level outflow divergence plume.
    let rankineScale = 1.0 / (0.16 + rNorm * rNorm);
    let swirlW = exp(-rNorm * rNorm * 0.42) * strength;
    let tanX = (-ly * 0.88 - lx * 0.32) * rankineScale;
    let tanY = ((lx * 0.88 - ly * 0.32) * rankineScale) * hemi;
    let worldSwirl = east * tanX + north * tanY;
    uLowE += dot(worldSwirl, pEast) * swirlW * 1.05;
    vLowN += dot(worldSwirl, pNorth) * swirlW * 1.05;
    let outW = smoothstep(1.95, 0.18, rNorm) * strength;
    let outX = (ly * 0.38 + lx * 0.48 + 0.78) * outW;
    let outY = ((-lx * 0.30 + ly * 0.42 + 0.30) * hemi) * outW;
    let worldOut = east * outX + north * outY;
    uUppE += dot(worldOut, pEast) * 0.85;
    vUppN += dot(worldOut, pNorth) * 0.85;

    // (B) Beaded Convective Cold-Front Squall Arc + Asymmetric Leeward Cirrus Blow-Off.
    let cfY = -ly; // > 0 equatorward of cyclone center
    let cfYPos = max(cfY, 0.0);
    let cfSweep = cfYPos * pow(max(cfYPos, 1.0e-5), 0.65);
    let cfMask = smoothstep(-0.18, 0.08, cfY) * smoothstep(2.15, 1.15, cfY);
    let cfCurveX = -0.26 * cfYPos - 0.52 * curv * cfSweep + warpScalar * 0.36;
    let cfSignedX = lx - cfCurveX; // > 0 ahead/east (outflow), < 0 behind/west (sharp dry slot)
    let cfDist = abs(cfSignedX);
    let cfWidth = mix(0.066, 0.030, smoothstep(0.12, 1.65, cfYPos));
    let cfBeadWave = 0.5 + 0.5 * sin(cfYPos * 18.0 + macroN * 5.2 + curv * 2.8);
    let cfBeads = smoothstep(0.18, 0.82, mesoN * 0.48 + fineN * 0.32 + cfBeadWave * 0.24);
    let cfWidthBeaded = cfWidth * (0.68 + 0.56 * cfBeads);
    let cfBand = exp(-(cfDist * cfDist) / (2.0 * cfWidthBeaded * cfWidthBeaded)) * cfMask;
    // Asymmetric fibrous cirrus outflow streaming strictly eastward/leeward off the front.
    let leeDist = max(cfSignedX, 0.0);
    let leeGate = smoothstep(-0.03, 0.05, cfSignedX);
    let leeFibers = 0.58 + 0.42 * smoothstep(
      0.22,
      0.78,
      0.5 + 0.5 * sin((cfYPos * 14.0 - leeDist * 22.0) + macroN * 4.5 + mesoN * 3.0),
    );
    let cfOutflow = exp(-(leeDist * leeDist) / (2.0 * 0.42 * 0.42)) * leeGate * cfMask
      * smoothstep(0.18, 0.76, macroN * 0.42 + mesoN * 0.36 + fineN * 0.22)
      * (0.35 + 0.65 * commaArm) * leeFibers * 0.72;
    let coldCore = cfBand * (0.58 + 0.52 * cfBeads) * strength * 1.14;
    let coldVal = clamp(max(coldCore, cfOutflow * strength * 0.68), 0.0, 1.0);
    coldFrontPeak = max(coldFrontPeak, coldCore);
    warmFrontPeak = max(warmFrontPeak, cfOutflow * strength * 0.85);
    cirrusOutflowPeak = max(cirrusOutflowPeak, max(cfOutflow * strength * 1.18, commaVal * poleward * 0.88));

    // (C) Sloping Warm-Front Shield & Sweeping Outflow Cirrus Apron ahead/poleward-east.
    let wfX = lx;
    let wfMask = smoothstep(-0.14, 0.22, wfX) * smoothstep(2.05, 0.82, wfX);
    let wfCurveY = 0.22 - 0.24 * curv * wfX * wfX + warpScalar * 0.28;
    let wfAhead = ly - wfCurveY; // > 0 poleward/ahead of surface warm front
    let wfBand = smoothstep(-0.18, 0.08, wfAhead) * smoothstep(1.18, 0.16, wfAhead) * wfMask;
    let wfTex = (0.46 + 0.54 * smoothstep(0.20, 0.76, macroN * 0.48 + mesoN * 0.34 + fineN * 0.18))
      * (0.68 + 0.32 * commaArm);
    let warmVal = clamp(wfBand * wfTex * strength * 0.86, 0.0, 1.0);
    warmFrontPeak = max(warmFrontPeak, warmVal);
    cirrusOutflowPeak = max(cirrusOutflowPeak, warmVal * 0.94);

    // (D) ONE single dramatic curved dry-air slot behind the cold front curling into the eye.
    let dryX = cfSignedX + 0.26;
    let outerDrySlot = exp(-(dryX * dryX) / (2.0 * 0.16 * 0.16))
      * smoothstep(-0.22, 0.06, cfY) * smoothstep(1.42, 0.22, cfY)
      * smoothstep(1.24, 0.14, rNorm);
    let eyeNotchAngle = atan2(ly + 0.06, lx + 0.08);
    let notchOffset = eyeNotchAngle + 2.05 - (1.0 - clamp(rNorm * 1.6, 0.0, 1.0)) * 1.45;
    let notchMask = exp(-(notchOffset * notchOffset) / 0.42)
      * smoothstep(0.03, 0.14, rNorm) * smoothstep(0.52, 0.16, rNorm);
    let drySlot = max(outerDrySlot, notchMask * 0.92)
      * (0.64 + 0.34 * occlusion) * strength;
    drySlotSuppress = max(drySlotSuppress, drySlot * 0.97);

    // (E) Post-Frontal Cold-Air Outbreak Marine Open-Cell Regime Probability behind dry slot:
    // Smooth regime carrier [0.22..0.52] + low genus/top-height triggers native-res
    // 22 km polygonal open-cell marine Sc honeycombs in ProceduralClouds.wgsl Octave 5!
    let postX = (cfCurveX - 0.24) - lx;
    let postMask = smoothstep(0.0, 0.28, postX) * smoothstep(2.05, 0.48, postX)
      * smoothstep(-0.36, 0.14, cfY) * smoothstep(2.15, 0.78, cfY);
    let marineRegimeProb = smoothstep(0.24, 0.78, marineRegimeN * 0.56 + macroN * 0.44);
    let postVal = postMask * (0.24 + 0.32 * marineRegimeProb) * strength;

    // Combine frontal contributions cleanly + accumulate 3D vertical motion & shear.
    let preFrontJetW = smoothstep(-0.08, 0.22, cfSignedX)
      * exp(-pow(max(cfSignedX, 0.0) / 0.42, 2.0)) * cfMask * strength;
    let worldPreFront = east * 0.32 + north * (0.86 * hemi);
    uLowE += dot(worldPreFront, pEast) * preFrontJetW * 0.62;
    vLowN += dot(worldPreFront, pNorth) * preFrontJetW * 0.62;
    let postSurgeW = postMask * strength;
    let worldPostSurge = east * 0.68 + north * (-0.64 * hemi);
    uLowE += dot(worldPostSurge, pEast) * postSurgeW * 0.54;
    vLowN += dot(worldPostSurge, pNorth) * postSurgeW * 0.54;
    let cfUpperOutW = cfOutflow * strength;
    let worldCfOut = east * 0.94 + north * (0.34 * hemi);
    uUppE += dot(worldCfOut, pEast) * cfUpperOutW * 0.72;
    vUppN += dot(worldCfOut, pNorth) * cfUpperOutW * 0.72;
    let eyeDowndraft = (1.0 - eyeCoreClear) * exp(-rNorm * rNorm * 18.0) * strength * 0.58;
    wVert += coldCore * 0.78 + commaVal * 0.54 + warmVal * 0.32 - drySlot * 0.72 - eyeDowndraft;
    vortConv += swirlW * 0.66 + coldCore * 0.52 - drySlot * 0.36;

    let frontCov = max(max(commaVal, coldVal), max(warmVal, postVal));
    cov = max(cov, frontCov);
    topHeightAccum = max(
      topHeightAccum,
      max(
        max(commaVal * (0.54 + 0.24 * commaArm), warmVal * (0.42 + 0.22 * wfTex)),
        max(coldCore * (0.78 + 0.20 * cfBeads), postVal * 0.26),
      ),
    );
    if (postVal > max(commaVal, max(coldVal, warmVal)) * 0.85) {
      genusAccum = mix(genusAccum, 0.28 + 0.10 * mesoN, clamp(postMask * 0.85, 0.0, 0.85));
    }
  }

  // Apply anticyclone clear bowls & cyclone dry slots (preserving active cold-front wall),
  // then couple vertical motion (updraft boost / downdraft clearing) into Layer 0.
  let totalClear = max(highSuppress, drySlotSuppress) * (1.0 - coldFrontPeak * 0.85);
  cov = clamp(cov * (1.0 - totalClear), 0.0, 1.0);
  cov = clamp(cov + max(wVert - 0.22, 0.0) * 0.16 - max(-wVert - 0.18, 0.0) * 0.22, 0.0, 1.0);
  cov = clamp(cov * params.globalParams.x, 0.0, 1.0);

  // Resolve physically meaningful G (genus), B (base shift), A (optical density) channels.
  // Warm front: low genus (stratiform 0.14..0.28), elevated sloping base (0.04..0.14).
  let warmW = clamp(warmFrontPeak, 0.0, 1.0);
  genusAccum = mix(genusAccum, 0.18 + 0.10 * mesoN, warmW * 0.85);
  baseShiftAccum = mix(baseShiftAccum, 0.04 + 0.10 * warmW, warmW);
  densityAccum = mix(densityAccum, 0.54 + 0.18 * warmW, warmW * 0.75);

  // Comma head / occlusion: dense nimbostratus + embedded cumulus (G 0.45..0.72).
  let commaW = clamp(commaHeadPeak, 0.0, 1.0);
  genusAccum = mix(genusAccum, 0.52 + 0.20 * mesoN, commaW * 0.85);
  baseShiftAccum = mix(baseShiftAccum, 0.02 + 0.04 * (1.0 - commaW), commaW * 0.7);
  densityAccum = mix(densityAccum, 0.74 + 0.20 * commaW, commaW * 0.85);

  // Cold-front convective squall line dominates: high Cb genus (0.82..0.98), low base (0.0), max density.
  let coldW = clamp(coldFrontPeak, 0.0, 1.0);
  genusAccum = mix(genusAccum, 0.84 + 0.14 * fineN, coldW);
  baseShiftAccum = mix(baseShiftAccum, 0.0, coldW);
  densityAccum = mix(densityAccum, 0.88 + 0.12 * coldW, coldW);

  let coord = vec2<i32>(i32(gid.x), i32(gid.y));
  textureStore(
    rawWeatherOut,
    coord,
    0,
    vec4<f32>(
      clamp(cov, 0.0, 1.0),
      clamp(genusAccum, 0.05, 0.99),
      clamp(baseShiftAccum, 0.0, 0.16),
      clamp(densityAccum, 0.20, 1.0),
    ),
  );
  // Layers 1 and 2 of the three-layer wind tensor:
  //   Layer 1 (850 hPa): R = u_low, G = v_low, B = w_vert (>0.5 updraft, <0.5 downdraft),
  //                      A = vort_conv (>0.5 cyclonic convergence, <0.5 anticyclonic divergence).
  //   Layer 2 (250 hPa): R = u_upper, G = v_upper, B = cloudTopHeight [0..16 km], A = cirrusApron.
  // Backward-compatible 2-layer packing when target has only 2 layers.
  let lowLen = length(vec2<f32>(uLowE, vLowN));
  let lowNorm = vec2<f32>(uLowE, vLowN) / max(lowLen, 1.0);
  let uppLen = length(vec2<f32>(uUppE, vUppN));
  let uppNorm = vec2<f32>(uUppE, vUppN) / max(uppLen, 1.0);
  let polarVecDamp = 1.0 - smoothstep(1.36, 1.48, absLat);
  let packedLow = vec2<f32>(0.5) + lowNorm * (0.48 * polarVecDamp);
  let packedUpp = vec2<f32>(0.5) + uppNorm * (0.48 * polarVecDamp);
  let packedWVert = clamp(0.5 + clamp(wVert, -1.0, 1.0) * 0.48, 0.0, 1.0);
  let packedVort = clamp(0.5 + clamp(vortConv, -1.0, 1.0) * 0.48, 0.0, 1.0);
  let topHeightFinal = clamp(topHeightAccum * (1.0 - totalClear * 0.72), 0.0, 1.0);
  let cirrusApronFinal = clamp(cirrusOutflowPeak * (1.0 - highSuppress * 0.82), 0.0, 1.0);
  let outLayers = textureNumLayers(rawWeatherOut);
  if (outLayers >= 3u) {
    textureStore(
      rawWeatherOut,
      coord,
      1,
      vec4<f32>(packedLow.x, packedLow.y, packedWVert, packedVort),
    );
    textureStore(
      rawWeatherOut,
      coord,
      2,
      vec4<f32>(packedUpp.x, packedUpp.y, topHeightFinal, cirrusApronFinal),
    );
  } else if (outLayers >= 2u) {
    textureStore(
      rawWeatherOut,
      coord,
      1,
      vec4<f32>(packedLow.x, packedLow.y, topHeightFinal, cirrusApronFinal),
    );
  }
}

// Bilinear periodic-X / clamped-Y fetch from rawWeatherIn for Pass-2 RK2 advection.
fn sampleBilinearRaw(layer: i32, fx: f32, fy: f32, w: i32, h: i32) -> vec4<f32> {
  let x0 = i32(floor(fx));
  let y0 = clamp(i32(floor(fy)), 0, h - 1);
  let x1 = x0 + 1;
  let y1 = clamp(y0 + 1, 0, h - 1);
  let tx = fx - floor(fx);
  let ty = clamp(fy - floor(fy), 0.0, 1.0);
  let wx0 = wrapIndex(x0, w);
  let wx1 = wrapIndex(x1, w);
  let c00 = textureLoad(rawWeatherIn, vec2<i32>(wx0, y0), layer, 0);
  let c10 = textureLoad(rawWeatherIn, vec2<i32>(wx1, y0), layer, 0);
  let c01 = textureLoad(rawWeatherIn, vec2<i32>(wx0, y1), layer, 0);
  let c11 = textureLoad(rawWeatherIn, vec2<i32>(wx1, y1), layer, 0);
  return mix(mix(c00, c10, tx), mix(c01, c11, tx), ty);
}

// Pass 2: 3-step RK2 semi-Lagrangian streamline advection on 3-layer wind tensor
// (curving comma bands along 850 hPa spirals & cirrus outflow along 250 hPa jet
// without smearing convective updrafts or dry slots) + full-span polar low-pass.
@compute @workgroup_size(64, 1, 1)
fn applyPolarLowPass(@builtin(global_invocation_id) gid: vec3<u32>) {
  let w = i32(params.dimsAndCount.x);
  let h = i32(params.dimsAndCount.y);
  let x = i32(gid.x);
  let y = i32(gid.y);
  if (x >= w || y >= h) {
    return;
  }
  let targetLayers = textureNumLayers(finalWeatherOut);
  let srcLayers = textureNumLayers(rawWeatherIn);
  let hasLayer1 = targetLayers >= 2u && srcLayers >= 2u;
  let hasLayer2 = targetLayers >= 3u && srcLayers >= 3u;
  let vv = (f32(y) + 0.5) / f32(h);
  let latAbs = abs((0.5 - vv) * PI);
  let polarThreshold = params.timeAndPolar.x;
  let cosLat = max(cos(latAbs), 1.0e-4);
  var filterWidth = i32(floor(1.0 / cosLat + 0.5));
  if (latAbs < polarThreshold || filterWidth <= 1) {
    var px = textureLoad(rawWeatherIn, vec2<i32>(x, y), 0, 0);
    if (hasLayer2) {
      let px1 = textureLoad(rawWeatherIn, vec2<i32>(x, y), 1, 0);
      var px2 = textureLoad(rawWeatherIn, vec2<i32>(x, y), 2, 0);
      let polarAdvFade = 1.0 - smoothstep(polarThreshold - 0.18, polarThreshold, latAbs);
      let vLowCenter = (px1.xy - vec2<f32>(0.5)) * 2.083;
      let speedLow = length(vLowCenter);
      let wVertCenter = (px1.z - 0.5) * 2.0;
      let dryProtect = smoothstep(-0.06, -0.32, wVertCenter);
      let speedGate = smoothstep(0.08, 0.35, speedLow);
      let stepLow = 3.6 * polarAdvFade * (1.0 - dryProtect) * speedGate;
      // 5-step polar-tapered RK2 upwind streamline backtrace along 850 hPa wind -(u_low, v_low).
      // Recomputes local invCos(ay) at every step so trajectories curve smoothly with zero +/-73.3 deg seam.
      var ax = f32(x);
      var ay = f32(y);
      if (stepLow > 0.01) {
        for (var s: i32 = 0; s < 5; s = s + 1) {
          let invCosA = 1.0 / max(cos((0.5 - (ay + 0.5) / f32(h)) * PI), 0.22);
          let vA = (sampleBilinearRaw(1, ax, ay, w, h).xy - vec2<f32>(0.5)) * 2.083;
          let mx = ax - vA.x * (0.5 * stepLow * invCosA);
          let my = clamp(ay + vA.y * (0.5 * stepLow), 0.0, f32(h - 1));
          let invCosM = 1.0 / max(cos((0.5 - (my + 0.5) / f32(h)) * PI), 0.22);
          let vM = (sampleBilinearRaw(1, mx, my, w, h).xy - vec2<f32>(0.5)) * 2.083;
          ax = ax - vM.x * (stepLow * invCosM);
          ay = clamp(ay + vM.y * stepLow, 0.0, f32(h - 1));
        }
      }
      let adv0 = sampleBilinearRaw(0, ax, ay, w, h);
      let lowDir = select(vec2<f32>(1.0, 0.0), vLowCenter / max(speedLow, 1.0e-4), speedLow > 0.04);
      let crossStep = vec2<f32>(lowDir.y, lowDir.x);
      let advM = sampleBilinearRaw(0, ax - crossStep.x, clamp(ay - crossStep.y, 0.0, f32(h - 1)), w, h);
      let advP = sampleBilinearRaw(0, ax + crossStep.x, clamp(ay + crossStep.y, 0.0, f32(h - 1)), w, h);
      let advSharp = clamp(
        adv0 + (adv0 - 0.5 * (advM + advP)) * 0.38,
        min(adv0, min(advM, advP)),
        max(adv0, max(advM, advP)),
      );
      let advBlend = clamp(
        0.86 * speedGate * (1.0 - max(wVertCenter, 0.0) * 0.40) * (1.0 - dryProtect) * polarAdvFade,
        0.0,
        0.86,
      );
      px = vec4<f32>(
        mix(px.x, advSharp.x, advBlend),
        mix(px.y, advSharp.y, advBlend * 0.65),
        mix(px.z, advSharp.z, advBlend * 0.65),
        mix(px.w, advSharp.w, advBlend * 0.75),
      );
      // 5-step polar-tapered RK2 upwind backtrace along 250 hPa upper jet -(u_upper, v_upper).
      let vUppCenter = (px2.xy - vec2<f32>(0.5)) * 2.083;
      let speedUpp = length(vUppCenter);
      let speedUppGate = smoothstep(0.06, 0.32, speedUpp);
      let stepUpp = 4.8 * polarAdvFade * (1.0 - dryProtect * 0.65) * speedUppGate;
      var ux = f32(x);
      var uy = f32(y);
      if (stepUpp > 0.01) {
        for (var s: i32 = 0; s < 5; s = s + 1) {
          let invCosA = 1.0 / max(cos((0.5 - (uy + 0.5) / f32(h)) * PI), 0.22);
          let uA = (sampleBilinearRaw(2, ux, uy, w, h).xy - vec2<f32>(0.5)) * 2.083;
          let mx = ux - uA.x * (0.5 * stepUpp * invCosA);
          let my = clamp(uy + uA.y * (0.5 * stepUpp), 0.0, f32(h - 1));
          let invCosM = 1.0 / max(cos((0.5 - (my + 0.5) / f32(h)) * PI), 0.22);
          let uM = (sampleBilinearRaw(2, mx, my, w, h).xy - vec2<f32>(0.5)) * 2.083;
          ux = ux - uM.x * (stepUpp * invCosM);
          uy = clamp(uy + uM.y * stepUpp, 0.0, f32(h - 1));
        }
      }
      let adv2 = sampleBilinearRaw(2, ux, uy, w, h);
      let cirrusBlend = clamp(0.76 * speedUppGate * (1.0 - dryProtect * 0.65) * polarAdvFade, 0.0, 0.76);
      px2 = vec4<f32>(
        px2.x,
        px2.y,
        mix(px2.z, max(px2.z * 0.85, adv2.z), advBlend * 0.55),
        mix(px2.w, max(px2.w * 0.78, adv2.w * 0.96), cirrusBlend),
      );
      textureStore(finalWeatherOut, vec2<i32>(x, y), 0, px);
      textureStore(finalWeatherOut, vec2<i32>(x, y), 1, px1);
      textureStore(finalWeatherOut, vec2<i32>(x, y), 2, px2);
      return;
    }
    textureStore(finalWeatherOut, vec2<i32>(x, y), 0, px);
    if (hasLayer1) {
      let px1 = textureLoad(rawWeatherIn, vec2<i32>(x, y), 1, 0);
      textureStore(finalWeatherOut, vec2<i32>(x, y), 1, px1);
    }
    return;
  }

  // Full-circumference reduction near poles (> ~84.8 deg) guarantees smooth cap;
  // Layer 1 & Layer 2 tangent wind vectors damp cleanly to neutral (0.5, 0.5).
  if (latAbs >= 1.48 || filterWidth >= w) {
    var capAccum = vec4<f32>(0.0);
    var capAccum1 = vec4<f32>(0.0);
    var capAccum2 = vec4<f32>(0.0);
    let taps = 64;
    let stepF = f32(w) / f32(taps);
    for (var k: i32 = 0; k < taps; k = k + 1) {
      let sx = wrapIndex(i32(floor(f32(k) * stepF)), w);
      capAccum += textureLoad(rawWeatherIn, vec2<i32>(sx, y), 0, 0);
      if (hasLayer1) {
        capAccum1 += textureLoad(rawWeatherIn, vec2<i32>(sx, y), 1, 0);
      }
      if (hasLayer2) {
        capAccum2 += textureLoad(rawWeatherIn, vec2<i32>(sx, y), 2, 0);
      }
    }
    textureStore(finalWeatherOut, vec2<i32>(x, y), 0, capAccum / f32(taps));
    if (hasLayer1) {
      let avg1 = capAccum1 / f32(taps);
      textureStore(finalWeatherOut, vec2<i32>(x, y), 1, vec4<f32>(0.5, 0.5, avg1.z, avg1.w));
    }
    if (hasLayer2) {
      let avg2 = capAccum2 / f32(taps);
      textureStore(finalWeatherOut, vec2<i32>(x, y), 2, vec4<f32>(0.5, 0.5, avg2.z, avg2.w));
    }
    return;
  }

  // Full-span strided 64-tap box average across the exact required zonal width.
  let halfSpan = f32(min(filterWidth, w)) * 0.5;
  let tapCount = min(filterWidth, 64);
  var accum = vec4<f32>(0.0);
  var accum1 = vec4<f32>(0.0);
  var accum2 = vec4<f32>(0.0);
  for (var k: i32 = 0; k < tapCount; k = k + 1) {
    let frac = (f32(k) + 0.5) / f32(tapCount) - 0.5;
    let dx = i32(round(frac * halfSpan * 2.0));
    let sx = wrapIndex(x + dx, w);
    accum += textureLoad(rawWeatherIn, vec2<i32>(sx, y), 0, 0);
    if (hasLayer1) {
      accum1 += textureLoad(rawWeatherIn, vec2<i32>(sx, y), 1, 0);
    }
    if (hasLayer2) {
      accum2 += textureLoad(rawWeatherIn, vec2<i32>(sx, y), 2, 0);
    }
  }
  textureStore(finalWeatherOut, vec2<i32>(x, y), 0, accum / f32(max(tapCount, 1)));
  let vecKeep = 1.0 - smoothstep(1.36, 1.48, latAbs);
  if (hasLayer1) {
    let px1Raw = textureLoad(rawWeatherIn, vec2<i32>(x, y), 1, 0);
    let avg1 = accum1 / f32(max(tapCount, 1));
    let dampFlow = mix(vec2<f32>(0.5), px1Raw.xy, vecKeep);
    textureStore(finalWeatherOut, vec2<i32>(x, y), 1, vec4<f32>(dampFlow.x, dampFlow.y, avg1.z, avg1.w));
  }
  if (hasLayer2) {
    let px2Raw = textureLoad(rawWeatherIn, vec2<i32>(x, y), 2, 0);
    let avg2 = accum2 / f32(max(tapCount, 1));
    let dampUpp = mix(vec2<f32>(0.5), px2Raw.xy, vecKeep);
    textureStore(finalWeatherOut, vec2<i32>(x, y), 2, vec4<f32>(dampUpp.x, dampUpp.y, avg2.z, avg2.w));
  }
}
