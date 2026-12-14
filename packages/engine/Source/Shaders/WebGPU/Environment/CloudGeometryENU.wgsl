// Local East-North-Up (ENU) tangent geometry, WGS84 ellipsoid shell math,
// ENU tangent wind advection, and orbital non-tiling macro modulation.
// Composed ahead of ProceduralClouds.wgsl by WebGPUProceduralCloudRenderer.

struct CloudEnuBasis {
  east: vec3<f32>,
  north: vec3<f32>,
  up: vec3<f32>,
};

// Pole-safe local East-North-Up tangent basis at any ECEF world position.
// For synthetic flat fixtures near the origin (length <= 1 m), falls back to
// the historical X/Z horizontal, Y-up frame.
fn cloudEnuBasis(worldPos: vec3<f32>) -> CloudEnuBasis {
  let lenSq = dot(worldPos, worldPos);
  if (!(lenSq > 1.0)) {
    return CloudEnuBasis(
      vec3<f32>(1.0, 0.0, 0.0),
      vec3<f32>(0.0, 0.0, 1.0),
      vec3<f32>(0.0, 1.0, 0.0),
    );
  }
  let up = worldPos * inverseSqrt(lenSq);
  let horizLenSq = up.x * up.x + up.y * up.y;
  var east = vec3<f32>(1.0, 0.0, 0.0);
  if (horizLenSq > 1.0e-8) {
    let invH = inverseSqrt(horizLenSq);
    east = vec3<f32>(-up.y * invH, up.x * invH, 0.0);
  }
  let north = cross(up, east);
  return CloudEnuBasis(east, north, up);
}

// Tangent-plane horizontal wind displacement in ECEF metres at `worldPos`,
// matching CPU `computeCloudEnuWindDisplacement` in WebGPUCloudDensityDomain.ts.
fn cloudWindOffsetEnu(worldPos: vec3<f32>) -> vec3<f32> {
//>>ifdef CLOUD_GEOGRAPHIC_WIND
  if (cloud.materialFlowEnabled > 0.5) { return vec3<f32>(0.0); }
//>>else
//>>endif
  let basis = cloudEnuBasis(worldPos);
  let adv = cloud.windSpeed * cloud.time;
  return (basis.east * cloud.windDirection.x + basis.north * cloud.windDirection.y) * adv;
}

// Project a 3D morphology/noise coordinate into local ENU (x=east, y=north, z=up)
// so fibrous streaks, mammatus lobes, Kelvin-Helmholtz billows, arcus shelves,
// and virga fallstreaks align with the local horizon at every latitude/longitude.
fn cloudProjectEnuCoord(sp: vec3<f32>, worldPos: vec3<f32>) -> vec3<f32> {
  let basis = cloudEnuBasis(worldPos);
  return vec3<f32>(dot(sp, basis.east), dot(sp, basis.north), dot(sp, basis.up));
}

// Flow-aligned planetary + mesoscale spherical filaments and fragment-resolution
// Worley open-cell marine stratocumulus. Computes the local cyclone/front
// streamline tangent from the synoptic weather coverage gradient (orthogonal to
// grad(cov)) to shear satellite bands into crisp curving spiral filaments, while
// breaking post-frontal marine sectors into crisp 20-45 km open-cell polygons.
fn cloudOrbitalPlanetaryFbm(unitDir: vec3<f32>, windPhase: vec3<f32>) -> f32 {
  let r1 = mat3x3<f32>(
    vec3<f32>( 0.80, -0.48,  0.36),
    vec3<f32>( 0.60,  0.64, -0.48),
    vec3<f32>( 0.00,  0.60,  0.80),
  );
  let r2 = mat3x3<f32>(
    vec3<f32>( 0.36,  0.48, -0.80),
    vec3<f32>(-0.80,  0.60,  0.00),
    vec3<f32>( 0.48,  0.64,  0.60),
  );
  // Differential zonal advection on the sphere (trades west in tropics, westerlies east).
  let absSinLat = abs(unitDir.z);
  let zonalAng = mix(-0.35, 0.65, smoothstep(0.30, 0.68, absSinLat))
    * (cloud.windSpeed * cloud.time * 1.6e-7);
  let zc = cos(zonalAng);
  let zs = sin(zonalAng);
  let advDir = vec3<f32>(
    unitDir.x * zc - unitDir.y * zs,
    unitDir.x * zs + unitDir.y * zc,
    unitDir.z,
  );

  // Early synoptic empty-sky skip + local cyclone/front streamline tangent.
  var hasSynoptic = false;
  var synCov = 0.5;
  var synGenus = 0.5;
  var streamTang3D = vec3<f32>(-unitDir.y, unitDir.x, 0.0);
  let stLen = length(streamTang3D);
  streamTang3D = select(vec3<f32>(1.0, 0.0, 0.0), streamTang3D / max(stLen, 1e-4), stLen > 1e-4);
  var streamWeight = 0.35;
//>>ifdef CLOUD_REALIZED_PREVIEW
//>>else
  if (cloud.weatherMapEnabled > 0.5) {
    hasSynoptic = true;
    let lonW = atan2(unitDir.y, unitDir.x);
    let latW = asin(clamp(unitDir.z, -1.0, 1.0));
    let wuvC = vec2<f32>(lonW / (2.0 * PI) + 0.5, 0.5 - latW / PI);
    let wsC = textureSampleLevel(weatherTex, weatherSampler, wuvC, 0, 0.0);
    synCov = clamp(wsC.r * cloud.weatherStrength, 0.0, 1.0);
    synGenus = wsC.g;
    if (synCov < 0.012) {
      return 0.0;
    }
    // Derive exact isobar / cyclone spiral tangent perpendicular to grad(cov).
    let du = 1.0 / 360.0;
    let dv = 1.0 / 180.0;
    let covE = textureSampleLevel(weatherTex, weatherSampler, vec2<f32>(fract(wuvC.x + du), wuvC.y), 0, 0.0).r;
    let covN = textureSampleLevel(weatherTex, weatherSampler, vec2<f32>(wuvC.x, clamp(wuvC.y - dv, 0.002, 0.998)), 0, 0.0).r;
    let gE = (covE - wsC.r) / max(cos(latW), 0.20);
    let gN = covN - wsC.r;
    let gMag = length(vec2<f32>(gE, gN));
    let basis = cloudEnuBasis(unitDir * 6378137.0);
    let flow2 = select(
      vec2<f32>(1.0, 0.15),
      normalize(vec2<f32>(-gN, gE)),
      gMag > 0.004,
    );
    let zonal2 = vec2<f32>(select(-1.0, 1.0, absSinLat > 0.42), 0.12);
    let blendFlow = normalize(mix(zonal2, flow2, smoothstep(0.004, 0.045, gMag)));
    streamTang3D = normalize(basis.east * blendFlow.x + basis.north * blendFlow.y);
    streamWeight = clamp(0.32 + smoothstep(0.006, 0.06, gMag) * 0.68, 0.32, 1.0);
  }
//>>endif

  let p0 = advDir * 6.5 + windPhase * 0.012;
  let s0 = textureSampleLevel(cloudShapeTex, cloudNoiseSampler, p0, 0.0);
  let curlWarp = vec3<f32>(s0.r - 0.4307, s0.a - 0.5, (s0.r - s0.a) * 0.5) * 0.42;
  let p1 = (r1 * advDir) * 16.5 + curlWarp + windPhase * 0.022 + vec3<f32>(0.31, 0.17, 0.59);
  let s1 = textureSampleLevel(cloudShapeTex, cloudNoiseSampler, p1, 0.0);
  let p2 = (r2 * advDir) * 39.0 + curlWarp * 1.35 + windPhase * 0.036 + vec3<f32>(0.73, 0.41, 0.19);
  let s2 = textureSampleLevel(cloudShapeTex, cloudNoiseSampler, p2, 0.0);

  let fbm = s0.r * 0.44 + s1.r * 0.34 + s2.r * 0.22;

  if (!hasSynoptic) {
    let shaped = smoothstep(0.08, 0.90, clamp((fbm - 0.4307) * 4.4 + 0.50, 0.0, 1.0));
    let lon = atan2(advDir.y, advDir.x);
    let lat = asin(clamp(advDir.z, -1.0, 1.0));
    let absLat = abs(lat);
    let itczEnv = exp(-pow((lat - 0.05 * sin(lon * 3.0)) / 0.12, 2.0)) * 0.92;
    let rossbyLat = 0.84 + 0.16 * sin(lon * 4.0 - zonalAng * 2.5);
    let rossbyEnv = exp(-pow((absLat - rossbyLat) / 0.24, 2.0)) * 0.95;
    let subtropDry = exp(-pow((absLat - 0.44) / 0.16, 2.0)) * 0.58;
    let planetaryEnv = clamp(max(itczEnv, rossbyEnv) + 0.24 - subtropDry, 0.08, 1.0);
    return clamp(shaped * (0.45 + 0.65 * planetaryEnv), 0.0, 1.0);
  }

  // 3-tap tangential LIC along the cyclone/front streamline carves fine silky
  // satellite spiral streaks instead of isotropic cotton-ball blobs.
  let licStep = streamTang3D * 0.014;
  let pFil = (advDir + curlWarp * 0.012) * 72.0 + windPhase * 0.048;
  let fMinus = textureSampleLevel(cloudShapeTex, cloudNoiseSampler, pFil - licStep * 72.0, 0.0);
  let fMid   = textureSampleLevel(cloudShapeTex, cloudNoiseSampler, pFil, 0.0);
  let fPlus  = textureSampleLevel(cloudShapeTex, cloudNoiseSampler, pFil + licStep * 72.0, 0.0);
  let filStreak = fMinus.r * 0.28 + fMid.r * 0.44 + fPlus.r * 0.28;
  let filFine   = fMid.g * 0.62 + fPlus.b * 0.38;

  // Fragment-resolution planetary Worley open-cell marine stratocumulus (~35-70 km
  // polygonal honeycomb rings) strictly in broken post-frontal marine sectors
  // so dense spiral comma-heads & frontal bands remain silky laminar ribbons.
  let openCellMask =
    smoothstep(0.05, 0.18, synCov) *
    (1.0 - smoothstep(0.30, 0.50, synCov)) *
    (1.0 - smoothstep(0.38, 0.64, synGenus));
  var cellularField = 0.0;
  if (openCellMask > 0.02) {
    let wCell0 = textureSampleLevel(cloudDetailTex, cloudNoiseSampler, advDir * 68.0 + curlWarp * 0.28, 0.0);
    let wCell1 = textureSampleLevel(cloudDetailTex, cloudNoiseSampler, (r1 * advDir) * 142.0 + vec3<f32>(0.41, 0.17, 0.63), 0.0);
    // Open-cell rings: hollow dark centers surrounded by bright lacy cloud walls.
    let wall0 = smoothstep(0.32, 0.72, wCell0.r) * (1.0 - smoothstep(0.74, 0.95, wCell0.r) * 0.42);
    let wall1 = smoothstep(0.30, 0.74, wCell1.r * 0.62 + wCell0.g * 0.38);
    cellularField = clamp(wall0 * 0.66 + wall1 * 0.44, 0.0, 1.0);
  }

  let satFbm = mix(
    s0.r * 0.34 + s1.r * 0.30 + s2.r * 0.22 + fMid.r * 0.14,
    s0.r * 0.20 + s1.r * 0.20 + filStreak * 0.46 + filFine * 0.14,
    streamWeight * 0.88,
  );
  let satShaped = smoothstep(0.05, 0.95, clamp((satFbm - 0.4307) * 4.9 + 0.52, 0.0, 1.0));
  let baseOrbital = clamp(0.16 + 0.84 * satShaped, 0.0, 1.0);
  let cellBlended = mix(baseOrbital, clamp(cellularField * 0.78 + satShaped * 0.32, 0.0, 1.0), openCellMask * 0.72);
  return cellBlended;
}

fn cloudOrbitalMacroBase(
  worldPos: vec3<f32>,
  rawBase: f32,
  orbitalBlend: f32,
) -> f32 {
  if (orbitalBlend <= 0.001) {
    return rawBase;
  }
  let lenSq = dot(worldPos, worldPos);
  if (!(lenSq > 1.0e8)) {
    return rawBase;
  }
  let unitDir = worldPos * inverseSqrt(lenSq);
  let advPhase = vec3<f32>(cloud.windDirection.x, cloud.windDirection.y, 0.35)
    * (cloud.windSpeed * cloud.time * 1.0e-5);
  let macroField = cloudOrbitalPlanetaryFbm(unitDir, advPhase);
  let blended = clamp(macroField * 0.94 + rawBase * 0.06, 0.0, 1.0);
  return mix(rawBase, blended, orbitalBlend * 0.96);
}

// Spherical ray intersection helper (retained for spherical capture fallbacks).
fn raySphereIntersect(ro: vec3<f32>, rd: vec3<f32>, radius: f32) -> vec2<f32> {
  let tClosest = -dot(ro, rd);
  let cp = ro + rd * tClosest;
  let halfChordSq = radius * radius - dot(cp, cp);
  if (halfChordSq < 0.0) {
    return vec2<f32>(-1.0);
  }
  let halfChord = sqrt(halfChordSq);
  return vec2<f32>(tClosest - halfChord, tClosest + halfChord);
}

// Is the camera-relative high-precision march active? (qualityFlags bit 12).
//>>ifdef CLOUD_REALIZED_PREVIEW
//>>else
fn highPrecisionEnabled() -> bool {
//>>ifdef CLOUD_SINGLE_DECK_FULL
  return true;
//>>else
  return (u32(cloud.qualityFlags) & QF_HIGH_PRECISION) != 0u;
//>>endif
}
//>>endif

// WGS84 oblate shell axes (a+h, a+h, b+h).
fn cloudShellAxes(height: f32) -> vec3<f32> {
  return vec3<f32>(
    cloud.planetRadius + height,
    cloud.planetRadius + height,
    cloud.planetPolarRadius + height,
  );
}

fn ellipsoidShellHeightFraction(
  worldPos: vec3<f32>,
  innerInverseAxes: vec3<f32>,
  outerInverseAxes: vec3<f32>,
) -> f32 {
  let innerScaled = worldPos * innerInverseAxes;
  let outerScaled = worldPos * outerInverseAxes;
  let fromInner = max(dot(innerScaled, innerScaled) - 1.0, 0.0);
  let toOuter = max(1.0 - dot(outerScaled, outerScaled), 0.0);
  return clamp(fromInner / max(fromInner + toOuter, 1e-7), 0.0, 1.0);
}

fn ellipsoidShellHeightFractionRTE(
  point: vec3<f32>,
  centerHigh: vec3<f32>,
  centerLow: vec3<f32>,
  innerInverseAxes: vec3<f32>,
  outerInverseAxes: vec3<f32>,
) -> f32 {
  let worldPos = (point - centerHigh) - centerLow;
  let innerScaled = worldPos * innerInverseAxes;
  let outerScaled = worldPos * outerInverseAxes;
  let fromInner = max(dot(innerScaled, innerScaled) - 1.0, 0.0);
  let toOuter = max(1.0 - dot(outerScaled, outerScaled), 0.0);
  return clamp(fromInner / max(fromInner + toOuter, 1e-7), 0.0, 1.0);
}
