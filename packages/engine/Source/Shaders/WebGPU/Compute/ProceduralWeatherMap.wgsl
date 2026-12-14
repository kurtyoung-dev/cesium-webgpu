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
@group(0) @binding(1) var rawWeatherOut: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(2) var rawWeatherIn: texture_2d<f32>;
@group(0) @binding(3) var finalWeatherOut: texture_storage_2d<rgba8unorm, write>;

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

fn rodriguesRotate(v: vec3<f32>, axis: vec3<f32>, angle: f32) -> vec3<f32> {
  let c = cos(angle);
  let s = sin(angle);
  return v * c + cross(axis, v) * s + axis * (dot(axis, v) * (1.0 - c));
}

// Fast 3D unit-sphere cellular ridge/honeycomb field for open-cell marine
// stratocumulus (zero 2D UV seam, cheaper than 27-tap Worley).
fn openCellMarine3D(p: vec3<f32>) -> f32 {
  let nA = valueNoise3D(p);
  let nB = valueNoise3D(p * 1.93 + vec3<f32>(11.7, -8.3, 19.1));
  let cellWall = 1.0 - abs(nA * 2.0 - 1.0);
  let ring = smoothstep(0.46, 0.88, cellWall) * (0.45 + 0.55 * smoothstep(0.28, 0.78, nB));
  return ring;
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
  // Trade winds drift west in tropics, westerlies drift east in mid-latitudes.
  let zonalDrift = mix(-0.012, 0.022, smoothstep(0.32, 0.68, absLat)) * simHours;
  let driftCos = cos(zonalDrift);
  let driftSin = sin(zonalDrift);
  let pAdv = vec3<f32>(
    p.x * driftCos - p.y * driftSin,
    p.x * driftSin + p.y * driftCos,
    p.z,
  );

  // 3D unit-sphere Rodrigues cyclone swirl pre-pass (single-pass before fbm3D,
  // C1-zero envelope at r=0 and r>=1.5, zero polar seam or UV distortion).
  let sysCount = min(params.dimsAndCount.z, 20u);
  var pSwirl = p;
  for (var si: u32 = 0u; si < sysCount; si = si + 1u) {
    let sPre = params.systems[si];
    let sStr = sPre.eastAndStrength.w;
    if (sStr <= 0.002 || sPre.frontMeta.z < 0.0) {
      continue;
    }
    let sCenter = sPre.centerAndRadius.xyz;
    let sRad = max(sPre.centerAndRadius.w, 0.06);
    let sCos = clamp(dot(p, sCenter), -1.0, 1.0);
    let sMaxAng = min(sRad * 1.75, 1.42);
    if (sCos < cos(sMaxAng)) {
      continue;
    }
    let sRNorm = acos(sCos) / sRad;
    let swirlEnv = smoothstep(1.38, 0.16, sRNorm) * smoothstep(0.0, 0.06, sRNorm);
    if (swirlEnv > 1.0e-4) {
      let sHemi = sPre.frontMeta.x;
      let sOcc = sPre.frontMeta.y;
      let twistRad = sHemi * (1.60 + 1.05 * sOcc) * sStr * swirlEnv;
      pSwirl = normalize(rodriguesRotate(pSwirl, sCenter, twistRad));
    }
  }
  let pSwirlAdv = vec3<f32>(
    pSwirl.x * driftCos - pSwirl.y * driftSin,
    pSwirl.x * driftSin + pSwirl.y * driftCos,
    pSwirl.z,
  );
  let macroN = fbm3D(pSwirlAdv * 3.8 + seedOff);
  let mesoN = fbm3D(pSwirlAdv * 9.5 + seedOff * 1.7 + vec3<f32>(macroN * 1.15));
  let fineN = valueNoise3D(pSwirlAdv * 22.0 + seedOff * 2.3 + vec3<f32>(mesoN * 1.4));
  let openCellN = openCellMarine3D(pSwirlAdv * 28.0 + seedOff * 1.9 + vec3<f32>(mesoN * 0.9));
  let warpScalar = (macroN - 0.5) * 0.28 + (mesoN - 0.5) * 0.14;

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

  // Ambient fair-weather marine stratocumulus & trade cumulus (open-cell honeycomb
  // patches over oceans so clear basins carry realistic broken marine texture).
  let tradeCumulus = (1.0 - subtropDry * 0.62)
    * (smoothstep(0.50, 0.82, mesoN * 0.58 + fineN * 0.42) * 0.24
      + openCellN * smoothstep(0.30, 0.70, macroN) * 0.34);

  var cov = clamp(max(max(itczCov, rossbyCov), max(polarCov, tradeCumulus)), 0.0, 1.0);
  // Subtle Hadley drying on non-ITCZ background.
  cov *= (1.0 - subtropDry * 0.48 * (1.0 - itczBand));

  // Weighted channel accumulators (default cumulus neutral).
  var genusAccum = mix(0.48, 0.82, clamp(itczCov * 1.2, 0.0, 1.0));
  genusAccum = mix(genusAccum, 0.22, polarBand * 0.75);
  var baseShiftAccum = polarBand * 0.02;
  var densityAccum = mix(0.46, 0.86, clamp(itczCov * 1.15, 0.0, 1.0));
  densityAccum = mix(densityAccum, 0.42, polarBand * 0.5);

  // ── 2. 20 Live Morphing Norwegian-Model Frontal Systems ──
  var drySlotSuppress: f32 = 0.0;
  var highSuppress: f32 = 0.0;
  var coldFrontPeak: f32 = 0.0;
  var warmFrontPeak: f32 = 0.0;
  var commaHeadPeak: f32 = 0.0;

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
      // ── Subtropical / Polar Anticyclone: clear subsidence bowl + subtle marine rim ──
      let bowl = smoothstep(1.12, 0.14, rNorm + warpScalar * 0.42) * strength;
      highSuppress = max(highSuppress, bowl * 0.78);
      let rim = exp(-pow((rNorm - 1.15) / 0.24, 2.0))
        * smoothstep(-0.18, 0.72, lx) * strength * (0.45 * smoothstep(0.36, 0.74, mesoN) + 0.55 * openCellN);
      cov = max(cov, rim * 0.44);
      continue;
    }

    // ── Extratropical Baroclinic Cyclone (Norwegian Frontal Model) ──
    let theta = atan2(ly, lx); // 0=East, +PI/2=Poleward, -PI/2=Equatorward, +/-PI=West
    let rWarp = rNorm + warpScalar * 0.34;

    // (A) Coriolis Comma Head & Multi-Turn Logarithmic Spiral Arms wrapping into crisp vortex eye.
    let logSpin = log(max(rNorm, 0.012) + 0.018) * (6.2 + 2.6 * occlusion) * curv;
    let spiralPhase = theta + logSpin + warpScalar * 1.85;
    let spiralArm1 = 0.5 + 0.5 * cos(spiralPhase - 0.45);
    let spiralArm2 = 0.5 + 0.5 * cos(spiralPhase * 2.0 + mesoN * 1.15 - 1.1);
    let armCarve = 0.008 + 0.76 * pow(spiralArm1, 3.4) + 0.24 * pow(spiralArm2, 3.0);
    let eyeClear = smoothstep(0.014, 0.054, rNorm);
    let coreRing = smoothstep(0.42, 0.06, rWarp) * eyeClear * (0.03 + 0.97 * pow(spiralArm1, 2.3));
    let commaSector = smoothstep(-0.55, 0.28, ly + 0.28 - lx * 0.15);
    let commaEnv = max(
      smoothstep(1.52, 0.07, rWarp) * eyeClear * armCarve * (0.44 + 0.56 * commaSector),
      coreRing * 0.98,
    );
    let commaNoise = smoothstep(0.18, 0.74, macroN * 0.42 + mesoN * 0.38 + fineN * 0.20);
    let commaVal = clamp(commaEnv * (0.62 + 0.48 * commaNoise) * strength * 1.24, 0.0, 1.0);
    commaHeadPeak = max(commaHeadPeak, commaVal);

    // (B) Sharp Trailing Cold-Front Convective Squall Arc (SW / equatorward arc).
    let cfY = -ly; // > 0 equatorward of cyclone center
    let cfMask = smoothstep(-0.22, 0.10, cfY) * smoothstep(2.25, 1.25, cfY);
    let cfCurveX = -0.18 * cfY - 0.32 * curv * cfY * cfY + warpScalar * 0.32;
    let cfDist = abs(lx - cfCurveX);
    let cfWidth = mix(0.13, 0.21, clamp(cfY * 0.5, 0.0, 1.0));
    let cfBand = exp(-(cfDist * cfDist) / (2.0 * cfWidth * cfWidth)) * cfMask;
    let cfOutflow = exp(-(cfDist * cfDist) / (2.0 * (cfWidth * 3.0) * (cfWidth * 3.0))) * cfMask
      * smoothstep(0.24, 0.76, macroN * 0.50 + mesoN * 0.32 + fineN * 0.18) * 0.48;
    let cfConvective = smoothstep(0.20, 0.70, mesoN * 0.55 + fineN * 0.45);
    let coldVal = clamp(max(cfBand * (0.78 + 0.34 * cfConvective) * 1.20, cfOutflow) * strength * eyeClear, 0.0, 1.0);
    coldFrontPeak = max(coldFrontPeak, cfBand * (0.78 + 0.34 * cfConvective) * strength * 1.15 * eyeClear);

    // (C) Sloping Warm-Front Shield & Sweeping Outflow Cirrus Apron ahead/poleward-east.
    let wfX = lx;
    let wfMask = smoothstep(-0.18, 0.20, wfX) * smoothstep(2.05, 0.88, wfX);
    let wfCurveY = 0.22 - 0.24 * curv * wfX * wfX + warpScalar * 0.26;
    let wfAhead = ly - wfCurveY; // > 0 poleward/ahead of surface warm front
    let wfBand = smoothstep(-0.20, 0.08, wfAhead) * smoothstep(1.16, 0.18, wfAhead) * wfMask;
    let wfTex = 0.58 + 0.42 * smoothstep(0.20, 0.76, macroN * 0.54 + mesoN * 0.34 + fineN * 0.12);
    let warmVal = clamp(wfBand * wfTex * strength * 0.96 * eyeClear, 0.0, 1.0);
    warmFrontPeak = max(warmFrontPeak, warmVal);

    // (D) Iconic Satellite Dry-Slot Intrusion wedging behind the cold front toward the core + eye subsidence.
    let dryX = lx - (cfCurveX - 0.34);
    let drySlot = exp(-(dryX * dryX) / (2.0 * 0.19 * 0.19))
      * smoothstep(-0.22, 0.10, cfY) * smoothstep(1.32, 0.25, cfY)
      * smoothstep(1.20, 0.22, rNorm)
      * (0.55 + 0.40 * occlusion) * strength;
    drySlotSuppress = max(drySlotSuppress, max(drySlot * 0.975, (1.0 - eyeClear) * strength * 0.74));

    // (E) Post-Frontal Open-Cell Marine Stratocumulus Honeycomb behind the cold front.
    let postX = (cfCurveX - 0.30) - lx;
    let postMask = smoothstep(0.0, 0.32, postX) * smoothstep(1.85, 0.48, postX)
      * smoothstep(-0.24, 0.20, cfY) * smoothstep(2.05, 0.85, cfY);
    let openCells = clamp(
      pow(openCellN, 1.15) * 1.04 + smoothstep(0.46, 0.80, fineN * 0.62 + mesoN * 0.38) * 0.46,
      0.0,
      1.0,
    );
    let postVal = postMask * openCells * strength * 0.80;

    // Combine frontal contributions cleanly.
    let frontCov = max(max(commaVal, coldVal), max(warmVal, postVal));
    cov = max(cov, frontCov);
  }

  // Apply anticyclone clear bowls & cyclone dry slots (preserving active cold-front wall).
  let totalClear = max(highSuppress, drySlotSuppress) * (1.0 - coldFrontPeak * 0.85);
  cov = clamp(cov * (1.0 - totalClear), 0.0, 1.0);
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

  textureStore(
    rawWeatherOut,
    vec2<i32>(i32(gid.x), i32(gid.y)),
    vec4<f32>(
      clamp(cov, 0.0, 1.0),
      clamp(genusAccum, 0.05, 0.99),
      clamp(baseShiftAccum, 0.0, 0.16),
      clamp(densityAccum, 0.20, 1.0),
    ),
  );
}

// Pass 2: Full-span strided polar zonal low-pass eliminating polar pinch seams
// across all high-latitude rows (including full-circumference polar cap average).
@compute @workgroup_size(64, 1, 1)
fn applyPolarLowPass(@builtin(global_invocation_id) gid: vec3<u32>) {
  let w = i32(params.dimsAndCount.x);
  let h = i32(params.dimsAndCount.y);
  let x = i32(gid.x);
  let y = i32(gid.y);
  if (x >= w || y >= h) {
    return;
  }
  let vv = (f32(y) + 0.5) / f32(h);
  let latAbs = abs((0.5 - vv) * PI);
  let polarThreshold = params.timeAndPolar.x;
  let cosLat = max(cos(latAbs), 1.0e-4);
  var filterWidth = i32(floor(1.0 / cosLat + 0.5));
  if (latAbs < polarThreshold || filterWidth <= 1) {
    let px = textureLoad(rawWeatherIn, vec2<i32>(x, y), 0);
    textureStore(finalWeatherOut, vec2<i32>(x, y), px);
    return;
  }

  // Full-circumference reduction near poles (> ~84.8 deg) guarantees smooth cap.
  if (latAbs >= 1.48 || filterWidth >= w) {
    var capAccum = vec4<f32>(0.0);
    let taps = 64;
    let stepF = f32(w) / f32(taps);
    for (var k: i32 = 0; k < taps; k = k + 1) {
      let sx = wrapIndex(i32(floor(f32(k) * stepF)), w);
      capAccum += textureLoad(rawWeatherIn, vec2<i32>(sx, y), 0);
    }
    textureStore(finalWeatherOut, vec2<i32>(x, y), capAccum / f32(taps));
    return;
  }

  // Full-span strided 64-tap box average across the exact required zonal width.
  let halfSpan = f32(min(filterWidth, w)) * 0.5;
  let tapCount = min(filterWidth, 64);
  var accum = vec4<f32>(0.0);
  for (var k: i32 = 0; k < tapCount; k = k + 1) {
    let frac = (f32(k) + 0.5) / f32(tapCount) - 0.5;
    let dx = i32(round(frac * halfSpan * 2.0));
    let sx = wrapIndex(x + dx, w);
    accum += textureLoad(rawWeatherIn, vec2<i32>(sx, y), 0);
  }
  textureStore(finalWeatherOut, vec2<i32>(x, y), accum / f32(max(tapCount, 1)));
}
