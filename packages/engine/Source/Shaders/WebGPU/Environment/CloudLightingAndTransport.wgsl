// Cloud scattering, multi-octave Beer-Powder lighting, Schneider/Nubis 6-tap
// cone light march, atmospheric LUT coupling, and ray/depth utilities.
// Composed with ProceduralClouds.wgsl by WebGPUProceduralCloudRenderer.

// Follow the same atmospheric column as the solar transport. Use luminance
// for low-light scattering so the long grazing path attenuates the rim
// without applying a second colour shift to the lunar palette.
fn cloudLunarTransmission(worldPos: vec3<f32>, height: f32) -> f32 {
  let axes = cloudShellAxes(0.0);
  let up = normalize(worldPos / (axes * axes));
  let mu = dot(up, cloud.moonDirection);
//>>ifdef CLOUD_LIGHTING_PREVIEW
  return smoothstep(-0.02, 0.17, mu);
//>>else
  let radius = cloudAirCurvatureRadius(up, cloud.moonDirection);
  let transmission = cloudAirSunTransmittance(height, mu, radius);
  return dot(transmission, vec3<f32>(0.2126, 0.7152, 0.0722));
//>>endif
}

// Share one directional optical-depth walk. A visible solar disc takes
// priority, including on high towers after sunset at the observer. The
// final component selects the direction for both extinction and phase.
fn cloudDirectSource(
  worldPos: vec3<f32>, solar: vec3<f32>, sunUp: f32, orbit: f32, height: f32,
) -> vec4<f32> {
  let lunar = cloud.moonStrength > 0.0 && sunUp < -0.065 &&
    orbit < 1.0 && dot(solar, solar) == 0.0;
  if (lunar == false) { return vec4<f32>(solar, 0.0); }
  let visible = cloudSunVisibility(worldPos, cloud.moonDirection);
  let night = 1.0 - smoothstep(-0.18, -0.065, sunUp);
  if (visible <= 0.0) { return vec4<f32>(solar, 0.0); }
  let scale = cloud.moonStrength * visible * night * (1.0 - orbit) *
    cloudLunarTransmission(worldPos, height);
  // Cool silver-blue lunar direct scattering for nocturnal cloud rims facing the Moon
  // without blowing dark slate-indigo marine clouds out to daytime snow-white.
  return vec4<f32>(vec3<f32>(0.68, 0.80, 1.0) * (scale * 0.58), select(0.0, 1.0, scale > 0.0));
}

//>>ifdef CLOUD_TOROIDAL_CLIPMAP
// Convert the filled part of a column into a transport coefficient.
// The mean occupied fraction is shared with the diffuse cell estimate.
fn cloudTowerTransport() -> f32 {
  return 0.46 * cloud.densityMultiplier * cloud.profileDensityScale *
    (1.0 - clamp(cloud.phaseG1, 0.0, 1.0));
}

// The three samples at 750, 2400 and 5800 metres own the space from
// the local 95 m segment through the last half step. Model the spread
// of unresolved paths as exponential. Their mean transmission is
// 1 / (1 + tau), so an equivalent Beer path has depth log(1 + tau).
fn cloudTowerSunDepth(
  profile: vec3<f32>, transport: f32, absorption: f32, fallback: f32, weight: f32,
) -> f32 {
  let path = dot(profile, vec3<f32>(1480.0, 2525.0, 3400.0)) * transport;
  let scale = max(absorption, 1.0e-6);
  let filtered = log(1.0 + path * scale) / scale;
  return fallback + weight * (filtered - fallback);
}

fn cloudTowerBounceReturn(decay: f32, octaves: i32) -> f32 {
  if (octaves <= 1) { return 0.0; }
  return 1.0 - pow(clamp(decay, 0.0, 1.0), f32(octaves - 1));
}

// The first sunward column and the local cell estimate shelter on the
// tower scale. A denser sunward cell obscures more of the diffuse return.
// Equal densities and half transmission each give a unit weight.
// Keep the forward lobe open and limit the correction to higher orders.
fn cloudTowerReturn(
  local: f32, sunward: f32, tau: f32, cosine: f32, forward: f32, recovery: f32,
) -> f32 {
  let facing = sunward / max(local + sunward, 1e-6);
  let side = 2.0 * facing;
  let blocked = 2.0 * (1.0 - exp(-tau));
  let spread = 1.0 - clamp(forward * cosine, 0.0, 1.0);
  let shelter = side * blocked * spread;
  let extinction = (1.0 - recovery) * mix(1.0, shelter, recovery);
  return 1.0 - min(extinction, 1.0);
}

// Two one-kilometre layers approximate the optical thickness overhead.
// The diffuse transmission of a scattering slab falls more slowly than
// Beer transmission. An open column admits light from the upper hemisphere
// even on a low ledge. Retain the height profile on unsupported columns.
fn cloudTowerSkyTransfer(
  height: f32, lower: f32, upper: f32, transport: f32, weight: f32,
) -> f32 {
  let depth = transport * (lower + upper);
  let sky = (0.5 + 0.5 * height) / (1.0 + depth);
  return height + weight * (sky - height);
}

fn cloudTowerSkylight(
  pos: vec3<f32>, offset: vec3<f32>, altitude: f32, height: f32, weight: f32,
) -> f32 {
  let up = normalize(pos);
  let near = up * 500.0;
  let far = up * 1500.0;
  let lower = cloudColumnAtOffset(pos + near, altitude + 500.0, offset + near);
  let upper = cloudColumnAtOffset(pos + far, altitude + 1500.0, offset + far);
  let transport = 1000.0 * cloudTowerTransport() * effectiveAbsorption();
  let support = weight * min(lower.weight, upper.weight);
  return cloudTowerSkyTransfer(height, lower.density, upper.density, transport, support);
}

// Displace the turret lookup by at most half of the finest baked shape
// cell on each axis. Its detail input follows the material's wind motion.
fn cloudTurretSurfaceCoordinate(shapePhase: vec3<f32>, detail: vec4<f32>) -> vec3<f32> {
  return wrapCloudDensityDomain(shapePhase + (detail.rgb - vec3<f32>(0.5)) / 16.0);
}

fn cloudTurretShapeSample(
  sample: CloudMacroSample,
  scale: f32,
  shapeMip: f32,
  surfaceDetail: ptr<function, vec4<f32>>,
) -> vec4<f32> {
  let detail = textureSampleLevel(
    cloudDetailTex, cloudNoiseSampler, sample.coordinates.detail, sample.detailMipLevel,
  );
  *surfaceDetail = detail;
  let phase = cloudTurretSurfaceCoordinate(sample.coordinates.shape * scale, detail);
  return textureSampleLevel(cloudShapeTex, cloudNoiseSampler, phase, shapeMip);
}

// Keep the same multiply order as advancing the physical sample by metres.
fn cloudTurretSunDetailOffset(sunDir: vec3<f32>, metres: f32) -> vec3<f32> {
  let noiseDelta = (sunDir * metres) * CLOUD_DENSITY_WORLD_TO_NOISE;
  return CLOUD_DENSITY_DETAIL_ROTATION * (noiseDelta * CLOUD_DENSITY_DETAIL_RATIO);
}

fn cloudTurretSunDetailPhase(
  origin: vec3<f32>, sunOffset: vec3<f32>, windShift: vec3<f32>,
) -> vec3<f32> {
  let phase = wrapCloudDensityDomain(origin + sunOffset);
  let windOffset = CLOUD_DENSITY_DETAIL_ROTATION * (windShift * CLOUD_DENSITY_DETAIL_RATIO);
  return wrapCloudDensityDomain(phase + windOffset);
}

fn cloudTurretFbm(shape: vec4<f32>) -> f32 {
  return shape.r * 0.50 + shape.g * 0.34 + shape.b * 0.16;
}
// Estimate the shadow of a lobe over the width of a filled foreground cell.
// Keep the resolved flank on open edges and blend toward column cover
// where the incoming light reaches the eye through dense material.
fn cloudLobeOcclusion(
  slope: f32, column: f32, fill: f32,
) -> f32 {
  let resolved = clamp(slope * 5.4, 0.0, 1.0);
  let mean = 0.24 * clamp(column, 0.0, 1.0);
  return mix(resolved, min(resolved, mean), 0.75 * fill);
}

// Thin decks keep their original density. Estimate the light lost in a
// sheltered hollow over roughly a quarter of the 190 m solar interval.
fn cloudHollowDepth(billow: f32, facing: f32, weight: f32) -> f32 {
  let valley = 1.0 - smoothstep(0.28, 0.62, billow);
  return weight * valley * (1.0 - facing) * 48.0;
}

// Attenuate the first 95 m of the solar ray, with a shorter path on the skin.
fn cloudLocalColumnDepth(mass: f32, exposed: f32) -> f32 {
  return mass * (1.0 - 0.55 * exposed) / (1.0 + mass * effectiveAbsorption());
}

// Integrate transmission to the first interaction along a resolved solar
// segment. A transparent cell contributes its full mass. Other light paths
// retain the unresolved column estimate.
fn cloudCellIncidentMass(mass: f32, resolvedSun: bool) -> f32 {
  if (resolvedSun == false) {
    return cloudLocalColumnDepth(mass, 0.0);
  }
  let absorption = effectiveAbsorption();
  if (mass * absorption < 1e-4) { return mass; }
  return (1.0 - exp(-mass * absorption)) / absorption;
}

// Share the bounded erosion multiplier between extinction and sunlight.
// Its lower limit of 0.35 keeps the inverse well defined in a hollow.
fn cloudCellMassScale(billow: f32, weight: f32) -> f32 {
  let fill = 2.0 * smoothstep(0.32, 0.68, billow) - 1.0;
  return 1.0 + 0.65 * weight * fill;
}

// The direct beam sees the midpoint toward the first shadow boundary.
// Scattered light arrives over a wider angle. Remove the view modulation
// from its column so a single hollow cannot light up the whole foreground.
fn cloudCellSunDepth(
  mass: f32, exposed: f32, viewScale: vec2<f32>, solarBillow: f32, fill: f32,
) -> f32 {
  let ratio = cloudCellMassScale(solarBillow, viewScale.x) / viewScale.y;
  let direct = cloudLocalColumnDepth(mass * ratio, exposed);
  let mean = cloudLocalColumnDepth(mass / viewScale.y, exposed);
  return mix(direct, mean, fill);
}

//>>endif

//>>ifdef CLOUD_REALIZED_PREVIEW
//>>else
// The broad front and its thin outflow must use the same weather lookup
// as the march, including partial regional support and dated transitions.
fn cloudRidgeWeather(world: vec3<f32>) -> vec2<f32> {
  let uv = worldToWeatherUV(world);
//>>ifdef CLOUD_WEATHER_TRANSITION
  let weather = cloudWeatherTransitionSample(uv);
//>>else
  let weather = textureSampleLevel(weatherTex, weatherSampler, uv, 0, 0.0);
//>>endif
  var cover = clamp(weather.r * cloud.weatherStrength, 0.0, 1.0);
//>>ifdef CLOUD_REGIONAL_WEATHER_COVERAGE
  cover = cloudRegionalCoverageOverride(world, cover);
//>>endif
  return vec2<f32>(cover * (0.45 + 0.55 * weather.g), cover * (0.48 + 0.52 * weather.g));
}

// Project the sun onto the tangent plane. The short baseline samples the
// actual advected column. The long baseline follows synoptic coverage.
// Return occlusion, facing and the thin-cloud fraction.
fn cloudOrbitalRelief(
  mid: vec3<f32>, height: f32, sun: vec3<f32>,
) -> vec3<f32> {
  let up = normalize(mid);
  let tangent = sun - up * dot(sun, up);
  let slope = length(tangent);
  let along = tangent / max(slope, 1e-4);
  let weight = smoothstep(0.02, 0.25, slope);
  var feature = vec2<f32>(0.0);
  var mass = cloud.coverage;
//>>ifdef CLOUD_TOROIDAL_CLIPMAP
  var traceShape = weight > 0.0 && noiseBakedEnabled() && !multiDeckEnabled();
//>>ifdef CLOUD_GEOGRAPHIC_WIND
  traceShape = traceShape && cloud.materialFlowEnabled <= 0.5;
//>>endif
  if (traceShape) {
    // The checkerboard samples every other pixel on both axes. Allow
    // 1.75 march samples for the slope between neighbouring columns,
    // including the factor of two lost to the noise mip's detail bias.
//>>ifdef CLOUD_CHECKERBOARD_MARCH
    let mip = cloudColumnMips(clamp(cloudClipmap.reserved5.z * 1.35, 4500.0, 12500.0));
//>>else
    let mip = cloudColumnMips(clamp(cloudClipmap.reserved5.z * 1.15, 4000.0, 11500.0));
//>>endif
    let z = cloudColumnZ(height);
    let layerDepth = cloud.cloudLayerTop - max(cloud.cloudLayerBottom, 150.0);
    let wind = vec3<f32>(cloud.windSpeed * cloud.time, cloud.windDirection);
    var projected = vec3<f32>(0.0);
    for (var tap = 0u; tap < 3u; tap++) {
      let unit = normalize(mid + along * vec3<f32>(0.0, 6000.0, 16000.0)[tap]);
      let radius = 1.0 / length(unit / cloudShellAxes(0.0));
      let shape = cloudColumnShape(
        unit, radius, z, wind, false, layerDepth, mip, cloudShapeTex, cloudNoiseSampler,
      );
      // Adjacent sampled columns already share the broad bank. Weight
      // its slope once alongside the remaining individual billows.
      projected[tap] = 0.48 * shape.x + 0.68 * shape.w;
    }
    let rise = projected.yz - projected.xx;
    feature.x = dot(max(rise, vec2<f32>(0.0)), vec2<f32>(1.35, 0.95));
    feature.y = clamp(-dot(rise, vec2<f32>(2.1, 1.1)), -0.55, 0.65) * 0.55;
  }
//>>endif
  if (cloud.weatherMapEnabled > 0.5) {
    let here = cloudRidgeWeather(mid);
    mass = here.y;
    let near = cloudRidgeWeather(mid + along * 42000.0);
    let far = cloudRidgeWeather(mid + along * 95000.0);
    let rise = vec2<f32>(near.x, far.x) - here.xx;
    feature.x += dot(max(rise, vec2<f32>(0.0)), vec2<f32>(1.65, 1.05));
    feature.y += clamp(-rise.x * 2.8, -0.55, 0.65) * 0.7;
  }
  return vec3<f32>(weight * feature.x, clamp(weight * feature.y, -0.55, 0.65),
    1.0 - smoothstep(0.18, 0.52, mass));
}
//>>endif

// The ambient source has an upper sky hemisphere and a lower ground
// hemisphere. Keep the first angular moment of that light inside cloud.
// A broad forward lobe models the sun after repeated scattering.
fn cloudInteriorLight(mu: f32, sunCosine: f32) -> f32 {
  let g = clamp(genusForwardG(), 0.0, 0.85);
  let forward = min(g * g * g, 0.45);
  let solar = 4.0 * PI * hgPhase(sunCosine, forward);
  let sky = cloudLutLuminance(cloud.skyAmbientColor);
  let ground = cloudLutLuminance(cloud.groundAmbientColor);
  let upper = (sky - ground) / max(sky + ground, 0.001);
  return clamp(1.0 + 1.5 * g * upper * mu + 0.55 * (solar - 1.0), 0.38, 2.0);
}

// Henyey-Greenstein phase function.
fn hgPhase(cosTheta: f32, g: f32) -> f32 {
  let g2 = g * g;
  return (1.0 - g2) / (4.0 * PI * pow(1.0 + g2 - 2.0 * g * cosTheta, 1.5));
}

// Dual-lobe phase function (forward silver-lining lobe + backscatter lobe).
fn cloudPhase(cosTheta: f32) -> f32 {
  let forward = hgPhase(cosTheta, genusForwardG());
  let back = hgPhase(cosTheta, cloud.phaseG2);
  return mix(back, forward, cloud.phaseBlend);
}

fn lightConeEnabled() -> bool {
//>>ifdef CLOUD_SINGLE_DECK_FULL
  return false;
//>>else
  return (u32(cloud.qualityFlags) & QF_LIGHT_CONE) != 0u;
//>>endif
}

const CONE_KERNEL: array<vec3<f32>, 5> = array<vec3<f32>, 5>(
  vec3<f32>( 0.38051787,  0.92453268,  0.02111722),
  vec3<f32>( 0.35578787, -0.55155486, -0.75555583),
  vec3<f32>(-0.52047277,  0.05818154,  0.65454095),
  vec3<f32>( 0.11607481, -0.81293669,  0.51585301),
  vec3<f32>(-0.85181792, -0.15296098,  0.34155418)
);

var<private> cloudLightJitterPhase: vec2<f32> = vec2<f32>(0.5, 0.0);

fn cloudComputeSecondaryLightPhase(pixelCoord: vec2<f32>, frameStep: f32) -> vec2<f32> {
  let flags = u32(cloud.qualityFlags);
  if ((flags & QF_JITTER) == 0u) {
    return vec2<f32>(0.5, 0.0);
  }
  let p = floor(pixelCoord);
  let tStep = select(0.0, frameStep, (flags & QF_TEMPORAL) != 0u);
  let ignA = fract(52.9829189 * fract(-0.00583715 * p.x + 0.06711056 * p.y));
  let ignB = fract(52.9829189 * fract(0.00583715 * p.x + 0.06711056 * p.y));
  return vec2<f32>(
    fract(ignA + fract(tStep * 0.75487767)),
    fract(ignB + fract(tStep * 0.56984029)),
  );
}

fn cloudSecondaryLightPhase(marchSamplePhase: f32) -> vec2<f32> {
  let _unusedPhase = marchSamplePhase;
  if ((u32(cloud.qualityFlags) & QF_JITTER) == 0u) {
    return vec2<f32>(0.5, 0.0);
  }
  return cloudLightJitterPhase;
}

//>>ifdef CLOUD_REALIZED_PREVIEW
//>>else
fn lightMarchCone(
//>>ifdef CLOUD_CONTRIBUTION_LIGHTING
  lightingWeight: f32,
//>>else
//>>endif
  pos: vec3<f32>,
  heightFraction: f32,
  deckBottom: f32,
  deckTop: f32,
  densityCoordinates: CloudDensityCoordinates,
  morphologyCoordinate: vec3<f32>,
  sunDir: vec3<f32>,
  marchSamplePhase: f32,
) -> f32 {
  let innerAxes = cloudShellAxes(deckBottom);
  let outerAxes = cloudShellAxes(deckTop);
  let innerInverseAxes = vec3<f32>(1.0) / innerAxes;
  let outerInverseAxes = vec3<f32>(1.0) / outerAxes;
  let layerThickness = deckTop - deckBottom;

  let coneStepBase = layerThickness * 0.16 * cloud.lightSampleScale;
  var tangent = normalize(cross(sunDir, vec3<f32>(0.0, 0.0, 1.0)));
  if (!(dot(tangent, tangent) > 0.5)) {
    tangent = normalize(cross(sunDir, vec3<f32>(1.0, 0.0, 0.0)));
  }
  let bitangent = cross(sunDir, tangent);
  let jitterOn = (u32(cloud.qualityFlags) & QF_JITTER) != 0u;
  let secPhase = cloudSecondaryLightPhase(marchSamplePhase);
  let ang = secPhase.y * 6.2831853;
  let cRot = cos(ang);
  let sRot = sin(ang);

  var opticalDepth: f32 = 0.0;
//>>ifdef CLOUD_CONTRIBUTION_LIGHTING
  let coneCount = cloudLightingBudgetSamples(5, lightingWeight);
  let coneWeight = 5.0 / f32(coneCount);
  for (var i: i32 = 0; i < coneCount; i = i + 1) {
    let fi = (f32(i) + .5) * coneWeight - .5;
//>>else
  for (var i: i32 = 0; i < 5; i = i + 1) {
    let fi = f32(i);
//>>endif
    let marchDist = coneStepBase * (fi + 0.5 + mix(0.5, secPhase.x, select(0.0, 0.72, jitterOn)));
//>>ifdef CLOUD_CONTRIBUTION_LIGHTING
    let kRaw = CONE_KERNEL[clamp(i32(round(fi)), 0, 4)];
//>>else
    let kRaw = CONE_KERNEL[i];
//>>endif
    let k = vec3<f32>(cRot * kRaw.x - sRot * kRaw.y, sRot * kRaw.x + cRot * kRaw.y, kRaw.z);
    let coneRadius = coneStepBase * (fi + 0.5);
    let lateral = (k.x * tangent + k.y * bitangent) * coneRadius;
    let sampleDelta = sunDir * marchDist + lateral;
    let samplePos = pos + sampleDelta;
    let hf = ellipsoidShellHeightFraction(
      samplePos, innerInverseAxes, outerInverseAxes
    );
//>>ifdef CLOUD_WEATHER_VERTICAL
//>>else
//>>ifdef CLOUD_REGIONAL_CONDENSATE
//>>else
    if (hf <= 0.0 || hf >= 1.0) {
      continue;
    }
//>>endif
//>>endif
    if (planetDensityEnabled() && noiseBakedEnabled()) {
      let sampleCoordinates =
        advanceDensityCoordinates(densityCoordinates, sampleDelta);
      let sampleMorphologyCoordinate =
        advanceCloudMorphologyCoordinate(morphologyCoordinate, sampleDelta);
      opticalDepth += cloudDensityAtCoordinates(
        samplePos,
        sampleCoordinates,
        sampleMorphologyCoordinate,
        hf,
        deckBottom,
        deckTop,
        coneStepBase,
      ) * coneStepBase
//>>ifdef CLOUD_CONTRIBUTION_LIGHTING
        * coneWeight
//>>else
//>>endif
      ;
    } else {
      opticalDepth += legacyCloudDensity(
        samplePos, hf, deckBottom, deckTop
      ) * coneStepBase
//>>ifdef CLOUD_CONTRIBUTION_LIGHTING
        * coneWeight
//>>else
//>>endif
      ;
    }
  }

  let farDist = layerThickness * 1.5;
  let farDelta = sunDir * farDist;
  let farPos = pos + farDelta;
  let farHf = ellipsoidShellHeightFraction(
    farPos, innerInverseAxes, outerInverseAxes
  );
  var evaluateFarTap = true;
//>>ifdef CLOUD_WEATHER_VERTICAL
//>>else
//>>ifdef CLOUD_REGIONAL_CONDENSATE
//>>else
  evaluateFarTap = farHf > 0.0 && farHf < 1.0;
//>>endif
//>>endif
  if (evaluateFarTap) {
  if (planetDensityEnabled() && noiseBakedEnabled()) {
    let farCoordinates =
      advanceDensityCoordinates(densityCoordinates, farDelta);
    let farMorphologyCoordinate =
      advanceCloudMorphologyCoordinate(morphologyCoordinate, farDelta);
    let farMacro = cloudMacroSampleAt(
      farPos,
      farCoordinates,
      farMorphologyCoordinate,
      farHf,
      deckBottom,
      deckTop,
      coneStepBase * 3.0,
    );
    opticalDepth += cloudBaseFromMacro(farMacro) * coneStepBase * 3.0;
  } else {
    opticalDepth += legacyCloudBaseDensity(
      farPos, farHf, deckBottom, deckTop
    ) * coneStepBase * 3.0;
  }
  }

  return opticalDepth;
}
//>>endif

// Approximate the local cloud top as a plane-parallel layer. The solar path
// is longer than the view path by muView / muSun. For transmittance T and
// ratio r, the view-weighted mean sunlight within a homogeneous interval is
// (1 - T^(1+r)) / ((1+r) * (1-T)). Use the thin-layer limit near T = 1.
fn cloudOrbitalSunDepth(before: f32, stepT: f32, ratio: f32) -> f32 {
  let prefix = -log(max(before, 1e-6)) * ratio;
  let opacity = 1.0 - stepT;
  if (opacity < 0.001) {
    return prefix + 0.5 * ratio * opacity;
  }
  let combined = 1.0 + ratio;
  let meanLight = (1.0 - pow(stepT, combined)) / (combined * opacity);
  return prefix - log(clamp(meanLight, 1e-6, 1.0));
}

fn effectiveAbsorption() -> f32 {
  let scale = select(1.0, cloud.profileExtinction, cloud.profileExtinction > 0.0);
  return cloud.absorptionCoeff * scale;
}

fn beerPowder(opticalDepth: f32, powder: f32) -> f32 {
  let absorb = effectiveAbsorption();
  let beer = exp(-opticalDepth * absorb);
  let powderEffect = 1.0 - exp(-opticalDepth * absorb * 2.0);
  return mix(beer, beer * powderEffect, powder);
}

fn multiScatterLight(opticalDepth: f32, cosTheta: f32, powder: f32, octaves: i32,
//>>ifdef CLOUD_WEATHER_MATERIAL
  materialForwardG: f32,
//>>else
//>>endif
) -> f32 {
  let a = cloud.msDecayA;
  let b = cloud.msDecayB;
  let c = cloud.msDecayC;
  let n = max(octaves, 1);
  let absorb = effectiveAbsorption();
//>>ifdef CLOUD_WEATHER_MATERIAL
  let forwardG = materialForwardG;
//>>else
  let forwardG = genusForwardG();
//>>endif
  var luminance: f32 = 0.0;
  var total: f32 = 0.0;
  var scat: f32 = 1.0;
  var ext: f32 = 1.0;
  var ecc: f32 = 1.0;
  for (var i: i32 = 0; i < n; i = i + 1) {
    let beer = exp(-opticalDepth * absorb * ext);
    let powderEffect = 1.0 - exp(-opticalDepth * absorb * 2.0 * ext);
    let bp = mix(beer, beer * powderEffect, powder);
    var ph = mix(hgPhase(cosTheta, cloud.phaseG2 * ecc),
                 hgPhase(cosTheta, forwardG * ecc),
                 cloud.phaseBlend);
    if (cloud.isotropicFloor > 0.0) {
      ph = max(ph, cloud.isotropicFloor);
    }
    luminance += scat * bp * ph;
    total += scat;
    scat = scat * a;
    ext = ext * b;
    ecc = ecc * c;
  }
  return luminance / max(total, 1e-6);
}

// Reconstruct a world-space ray from UV.
fn getWorldRay(uv: vec2<f32>) -> vec3<f32> {
  let ndc = vec4<f32>(vec2<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0), 1.0, 1.0);
  var viewDir = cloud.inverseProjection * ndc;
  viewDir.w = 0.0;
  let worldDir = cloud.inverseView * viewDir;
  return normalize(worldDir.xyz);
}

fn logDepthToEyeDistance(logZ: f32, near: f32, far: f32) -> f32 {
  let log2FarDepthFromNearPlusOne = log2((far - near) + 1.0);
  let depthFromNear = exp2(logZ * log2FarDepthFromNearPlusOne) - 1.0;
  return depthFromNear + near;
}

fn cloudSampleSkyViewLut(up: vec3<f32>, rayDir: vec3<f32>, sunDir: vec3<f32>) -> vec3<f32> {
  let cosViewZenith = clamp(dot(rayDir, up), -1.0, 1.0);
  let vCoord = clamp(0.5 + 0.5 * sign(cosViewZenith) * sqrt(abs(cosViewZenith)), 0.0, 1.0);
  let viewHoriz = rayDir - up * cosViewZenith;
  let sunHoriz = sunDir - up * dot(sunDir, up);
  let vhLen = length(viewHoriz);
  let shLen = length(sunHoriz);
  var cosRelAzimuth: f32 = 1.0;
  if (vhLen > 1e-4 && shLen > 1e-4) {
    cosRelAzimuth = clamp(dot(viewHoriz, sunHoriz) / (vhLen * shLen), -1.0, 1.0);
  }
  let relAzimuth = acos(cosRelAzimuth);
  let uCoord = clamp(relAzimuth * (1.0 / PI), 0.0, 1.0);
  let s = textureSampleLevel(cloudSkyViewLut, cloudLutSampler, vec2<f32>(uCoord, vCoord), 0.0);
  return max(s.rgb, vec3<f32>(0.0));
}

fn cloudSampleMultipleScatterLut(up: vec3<f32>, rayDir: vec3<f32>, sunDir: vec3<f32>) -> vec3<f32> {
  let cosViewZenith = clamp(dot(rayDir, up), -1.0, 1.0);
  let vCoord = clamp(0.5 + 0.5 * sign(cosViewZenith) * sqrt(abs(cosViewZenith)), 0.0, 1.0);
  let viewHoriz = rayDir - up * cosViewZenith;
  let sunHoriz = sunDir - up * dot(sunDir, up);
  let vhLen = length(viewHoriz);
  let shLen = length(sunHoriz);
  var cosRelAzimuth: f32 = 1.0;
  if (vhLen > 1e-4 && shLen > 1e-4) {
    cosRelAzimuth = clamp(dot(viewHoriz, sunHoriz) / (vhLen * shLen), -1.0, 1.0);
  }
  let relAzimuth = acos(cosRelAzimuth);
  let uCoord = clamp(relAzimuth * (1.0 / PI), 0.0, 1.0);
  let s = textureSampleLevel(cloudMultipleScatterLut, cloudLutSampler, vec2<f32>(uCoord, vCoord), 0.0);
  return max(s.rgb, vec3<f32>(0.0));
}

fn cloudSampleTransmittance(altitude: f32, cosZenith: f32) -> vec3<f32> {
  let thickness = cloud.atmosphereThickness;
  let u = clamp(cosZenith * 0.5 + 0.5, 0.0, 1.0);
  let v = clamp(altitude / max(thickness, 1.0), 0.0, 1.0);
  return textureSampleLevel(cloudTransmittanceLut, cloudLutSampler, vec2<f32>(u, v), 0.0).rgb;
}

fn cloudLutLuminance(c: vec3<f32>) -> f32 {
  return dot(c, vec3<f32>(0.2126, 0.7152, 0.0722));
}

// Both lighting tables are clamped sky views. Looking along either
// pole gives zero relative azimuth and the last or first row at every
// position. Only the validity of that local sky changes along a ray.
struct CloudAmbientPalette {
  ground: vec3<f32>,
  sky: vec3<f32>,
  valid: bool,
};

fn cloudAmbientPalette(sunDir: vec3<f32>) -> CloudAmbientPalette {
  if ((u32(cloud.qualityFlags) & QF_AMBIENT_LUT) != 0u) {
    let localUp = vec3<f32>(0.0, 0.0, 1.0);
    let skyHDR = cloudSampleSkyViewLut(localUp, localUp, sunDir)
      + cloudSampleMultipleScatterLut(localUp, localUp, sunDir);
    let skyLum = cloudLutLuminance(skyHDR);
    if (skyLum > 1e-5) {
      let groundHDR = cloudSampleSkyViewLut(localUp, -localUp, sunDir)
        + cloudSampleMultipleScatterLut(localUp, -localUp, sunDir);
      let groundLum = max(cloudLutLuminance(groundHDR), 1e-5);
      return CloudAmbientPalette(
        (groundHDR / groundLum) * cloudLutLuminance(cloud.groundAmbientColor),
        (skyHDR / skyLum) * cloudLutLuminance(cloud.skyAmbientColor), true,
      );
    }
  }
  return CloudAmbientPalette(cloud.groundAmbientColor, cloud.skyAmbientColor, false);
}

fn cloudAmbientColorsAt(
  palette: CloudAmbientPalette, worldPos: vec3<f32>, sunDir: vec3<f32>,
) -> array<vec3<f32>, 2> {
  var ground = cloud.groundAmbientColor;
  var sky = cloud.skyAmbientColor;
  if (palette.valid) {
    let localUp = normalize(worldPos);
    let weight = cloudAmbientSkyViewWeight(localUp, sunDir);
    ground = mix(ground, palette.ground, weight);
    sky = mix(sky, palette.sky, weight);
  }
  return array<vec3<f32>, 2>(ground, sky);
}
