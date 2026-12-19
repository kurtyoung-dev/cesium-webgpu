// One Earth-fixed cloud column for grid writes and uncached march samples.
// No binding ownership here. Terrain adjustments are supplied by the fine grid.
fn cloudColumnWeather(raw: vec4<f32>, strength: f32) -> vec4<f32> {
  // Coverage, genus, base shift in metres, density multiplier.
  return vec4<f32>(
    clamp(raw.r * strength, 0.0, 1.0), raw.g,
    min(raw.b * 12000.0, 5500.0), clamp(0.6 + raw.a * 0.8, 0.35, 1.45),
  );
}

fn cloudColumnBand(hMeters: f32, bottomM: f32, topM: f32) -> f32 {
  let span = max(topM - bottomM, 200.0);
  let f = (hMeters - bottomM) / span;
  if (f <= 0.0 || f >= 1.0) {
    return 0.0;
  }
  return smoothstep(0.0, 0.048, f) * smoothstep(1.0, 0.76, f);
}

const CLOUD_COLUMN_SCALE = 3.2e-5;
const CLOUD_COLUMN_FINE_SCALE = 6.8e-5;

// Return the billow, base octave, erosion channel and broad warp.
// Lighting needs the slope before the weather gate saturates in dense cloud.
fn cloudColumnShape(
  radialUnit: vec3<f32>, surfaceRadius: f32, zNorm: f32,
  wind: vec3<f32>, fineRing: bool, layerDepth: f32,
  mip: vec3<f32>, noise: texture_3d<f32>, noiseSampler: sampler,
) -> vec4<f32> {
  // The grid follows the viewer. Sample the same Earth-fixed field when a
  // different grid covers this point, including across the longitude seam.
  // Fade the east/north basis near the poles where longitude is undefined.
  let eastScale = inverseSqrt(max(dot(radialUnit.xy, radialUnit.xy), 1e-6));
  let localEast = vec3<f32>(-radialUnit.y, radialUnit.x, 0.0) * eastScale;
  let localNorth = cross(radialUnit, localEast);
  let flow = localEast * wind.y + localNorth * wind.z;
  let surface = radialUnit * surfaceRadius + flow * wind.x;

  // Share the marcher's seeded domains at the coarser wavelengths of the
  // grid. A separate vertical scale keeps the large columns coherent.
  let column = surface * CLOUD_COLUMN_SCALE + radialUnit * (zNorm * 0.92);
  let domains = cloudDensityCoordinatesFromWorldNoise(column, 1.0);
  let warp = textureSampleLevel(noise, noiseSampler, domains.warp, mip.x).rgb;
  let warpVec = (warp - vec3<f32>(0.5)) * 0.44;
  let macroUv0 = domains.shape + warpVec;
  let fine = surface * CLOUD_COLUMN_FINE_SCALE + radialUnit * (zNorm * 1.65);
  let macroUv1 = CLOUD_DENSITY_DETAIL_ROTATION * fine + CLOUD_DENSITY_DETAIL_OFFSET;
  let s0 = textureSampleLevel(noise, noiseSampler, macroUv0, mip.y);
  let s1 = textureSampleLevel(noise, noiseSampler, macroUv1, mip.z);
  // Combine both already-fetched octaves (0 extra fetches) while preserving the
  // baked 0.431 mean and expanding contrast so Ring 0 carves bold cauliflower towers & clefts.
  let baseShape = s0.r;
  let rawMix = s0.r * 0.66 + s1.r * 0.34;
  let billowGain = select(1.76, 2.28, fineRing);
  let sculptedShape = clamp(
    (rawMix - 0.431) * billowGain + 0.431 + (s1.g - 0.54) * 0.34,
    0.0,
    1.0,
  );
  // Keep the local billow distribution in shallow decks. Introduce
  // larger formations as the vertical extent supports deeper convection.
  let developed = smoothstep(1500.0, 5000.0, layerDepth);
  if (developed <= 0.0) {
    return vec4<f32>(sculptedShape, baseShape, s1.b, warp.r);
  }

  // A change of pixel footprint must not advect the parent. Reuse the
  // fine warp until its own filter changes, then recover the same anchor.
  var parentWarp = warp;
  if (mip.x > 0.0) {
    parentWarp = textureSampleLevel(noise, noiseSampler, domains.warp, 0.0).rgb;
  }

  // Seed the same parent in cached columns, direct samples and sun taps.
  // Only the billow residual loses contrast as it becomes unresolved.
  // Scale the continuous material position before wrapping the domain.
  let mesoscale = cloudDensityCoordinatesFromWorldNoise(column, 0.10);
  let phase = mesoscale.shape + (parentWarp - vec3<f32>(0.5)) * 0.025;
  let cell = textureSampleLevel(noise, noiseSampler, phase, max(0.0, mip.y + log2(0.10))).r;
  let bank = mix(parentWarp.r, cell, 0.72);
  let detail = mix(0.84, 0.16, smoothstep(0.0, 3.1, mip.y));
  let field = clamp(bank + (sculptedShape - 0.431) * detail, 0.0, 1.0);
  return vec4<f32>(
    mix(sculptedShape, field, developed), baseShape, s1.b, mix(warp.r, bank, developed),
  );
}

// The sparse air between convective lobes displaces condensate supplied by
// the coarse column. The resolved weather field retains its own density.
fn cloudColumnDryFraction(billow: f32, columnDensity: f32) -> f32 {
  return (1.0 - smoothstep(0.15, 0.45, billow))
    * smoothstep(0.30, 0.55, columnDensity);
}

fn cloudColumnProfile(
  radialUnit: vec3<f32>, surfaceRadius: f32, hMeters: f32, zNorm: f32,
  weather: vec4<f32>, userBottom: f32, userTop: f32,
  wind: vec3<f32>, windSpeed: f32, fineRing: bool,
  oroPeakWrap: f32, oroCapBoost: f32,
  mip: vec3<f32>, noise: texture_3d<f32>, noiseSampler: sampler,
) -> vec4<f32> {
  let coverage = weather.x;
  if (coverage <= 0.0 && oroCapBoost <= 0.0) {
    return vec4<f32>(0.0);
  }
  let genusBias = weather.y;
  let baseShiftM = weather.z;
  let densityBoost = weather.w;
  let shape = cloudColumnShape(
    radialUnit, surfaceRadius, zNorm, wind, fineRing,
    userTop - userBottom, mip, noise, noiseSampler,
  );
  let sculptedShape = shape.x;
  let baseShape = shape.y;

  // Primary user layer + sloping warm-front altostratus lift (ws.b > 0).
  let warmLift = baseShiftM * smoothstep(0.42, 0.14, genusBias);
  let primaryWeight = cloudColumnBand(hMeters, userBottom + warmLift * 0.65, userTop + warmLift);

  // Secondary synoptic mid-level altocumulus/altostratus belt (4.2 - 8.6 km)
  // modulated by synoptic coverage & sloping warm-front shields.
  let midWeight =
    cloudColumnBand(hMeters, 4200.0 + baseShiftM * 0.35, 8400.0 + baseShiftM * 0.45) *
    smoothstep(0.42, 0.82, coverage) *
    (0.32 + 0.38 * smoothstep(0.65, 0.18, genusBias));

  // Cold-front convective Cb tower extension (up to 13.4 km along active synoptic fronts)
  // with bolder bulbous upper crown rolloff (0.88 instead of 0.72) so tops read as
  // towering cauliflower domes instead of early-fading ramps.
  let coldFrontConvective = smoothstep(0.46, 0.78, genusBias) * smoothstep(0.44, 0.78, coverage);
  let towerTopM = mix(min(userTop + 6200.0, 14500.0), 13400.0, coldFrontConvective);
  let towerSpan = max(towerTopM - userBottom, 200.0);
  let towerF = (hMeters - userBottom) / towerSpan;
  let towerBand = select(
    0.0,
    smoothstep(0.0, 0.12, towerF) * smoothstep(1.0, 0.88, towerF),
    towerF > 0.0 && towerF < 1.0,
  );
  let towerWeight =
    towerBand *
    max(
      smoothstep(0.54, 0.84, genusBias) * smoothstep(0.46, 0.82, coverage) * smoothstep(0.32, 0.56, sculptedShape),
      coldFrontConvective * smoothstep(0.26, 0.50, sculptedShape) * 1.18,
    );

  let envelope = clamp(max(primaryWeight, max(midWeight * 0.68, towerWeight)), 0.0, 1.0);
  let cEff = cloudEffectiveCoverage(coverage);
  // Cap high-coverage threshold floor so Ring 0 retains 3D cloud canyons, broken
  // foreground cumulus windows, and sunlit towers instead of a solid brick wall.
  let covThreshold = mix(
    1.0 - cEff,
    max(1.0 - cEff, 0.18),
    smoothstep(0.62, 0.96, coverage),
  );
  // Account for unresolved variation on both sides of the coverage
  // threshold. Widen the gate gradually to avoid filling clear channels.
  let spread = 0.025 * smoothstep(0.0, 2.65, mip.y);
  let edge = min(covThreshold + 0.22 + 0.035 * smoothstep(0.0, 2.65, mip.y), 0.98);
  let gated = select(
    0.0,
    0.5 * (smoothstep(covThreshold, edge, sculptedShape - spread)
         + smoothstep(covThreshold, edge, sculptedShape + spread)),
    covThreshold < 0.999,
  );
  // Nubis3 Dimensional Profile: 0 at cloud skin -> 1 deep inside convective core,
  // preserving generous clear-sky windows between distinct fair-weather puffs.
  let rawDimProfile = clamp(max(gated * envelope * densityBoost, oroCapBoost * (0.45 + 0.55 * baseShape)) * oroPeakWrap, 0.0, 1.0);
  let dimensionalProfile = pow(rawDimProfile, 0.85);

  // Local normalized height inside the dominant band for crisp flat bases & sunlit tops.
  let span = max(userTop - userBottom, 200.0);
  let localHeight = clamp((hMeters - userBottom) / span, 0.0, 1.0);
  // Wispiness [0 = dense billowy cumulus .. 1 = sheared fibrous upper-deck / anvil wisps].
  // Keep convective cumulus congestus cores crisp and dense up into their upper turrets.
  let convectiveSolid = smoothstep(0.38, 0.68, genusBias);
  let wispiness = clamp(
    (smoothstep(0.42, 0.95, localHeight) * 0.48 +
      smoothstep(6500.0, 13000.0, hMeters) * 0.45) * (1.0 - convectiveSolid * 0.62) +
      smoothstep(14.0, 36.0, windSpeed) * 0.22 +
      (1.0 - clamp(genusBias, 0.0, 1.0)) * 0.18,
    0.0,
    1.0,
  );
  let detailMask = clamp(0.45 + 0.55 * (1.0 - shape.z), 0.0, 1.0);
  return vec4<f32>(dimensionalProfile, localHeight, wispiness, detailMask);
}

fn cloudColumnProfileCoarse(
  radialUnit: vec3<f32>, surfaceRadius: f32, hMeters: f32, zNorm: f32,
  weather: vec4<f32>, userBottom: f32, userTop: f32, wind: vec3<f32>,
  mip: vec3<f32>, noise: texture_3d<f32>, noiseSampler: sampler,
) -> f32 {
  let coverage = weather.x;
  if (coverage <= 0.0) { return 0.0; }
  let genusBias = weather.y;
  let baseShiftM = weather.z;
  let densityBoost = weather.w;
  let warmLift = baseShiftM * (1.0 - smoothstep(0.14, 0.42, genusBias));
  let primaryWeight = cloudColumnBand(hMeters, userBottom + warmLift * 0.65, userTop + warmLift);
  let midWeight = cloudColumnBand(hMeters, 4200.0 + baseShiftM * 0.35, 8400.0 + baseShiftM * 0.45) *
    smoothstep(0.42, 0.82, coverage) * (0.32 + 0.38 * (1.0 - smoothstep(0.18, 0.65, genusBias)));
  let coldFrontConvective = smoothstep(0.46, 0.78, genusBias) * smoothstep(0.44, 0.78, coverage);
  let towerTopM = mix(min(userTop + 6200.0, 14500.0), 13400.0, coldFrontConvective);
  let towerF = (hMeters - userBottom) / max(towerTopM - userBottom, 200.0);
  let towerBand = select(0.0, smoothstep(0.0, 0.12, towerF) * (1.0 - smoothstep(0.88, 1.0, towerF)), towerF > 0.0 && towerF < 1.0);
  let towerGateA = smoothstep(0.54, 0.84, genusBias) * smoothstep(0.46, 0.82, coverage);
  if (primaryWeight <= 0.0 && midWeight <= 0.0 && towerBand * max(towerGateA, coldFrontConvective) <= 0.0) {
    return 0.0;
  }
  let eastScale = inverseSqrt(max(dot(radialUnit.xy, radialUnit.xy), 1e-6));
  let localEast = vec3<f32>(-radialUnit.y, radialUnit.x, 0.0) * eastScale;
  let flow = localEast * wind.y + cross(radialUnit, localEast) * wind.z;
  let surface = radialUnit * surfaceRadius + flow * wind.x;
  let column = surface * CLOUD_COLUMN_SCALE + radialUnit * (zNorm * 0.92);
  let domains = cloudDensityCoordinatesFromWorldNoise(column, 1.0);
  let warp = textureSampleLevel(noise, noiseSampler, domains.warp, mip.x).rgb;
  let s0 = textureSampleLevel(noise, noiseSampler, domains.shape + (warp - vec3<f32>(0.5)) * 0.44, mip.y);
  let coarseRaw = clamp((s0.r - 0.431) * 1.32 + 0.431 + (s0.g - 0.54) * 0.34, 0.0, 1.0);
  let developed = smoothstep(1500.0, 5000.0, userTop - userBottom);
  let detail = mix(0.84, 0.16, smoothstep(0.0, 3.1, mip.y));
  let coarseShape = mix(coarseRaw, clamp(warp.r + (coarseRaw - 0.431) * detail, 0.0, 1.0), developed);
  let towerWeight = towerBand * max(
    towerGateA * smoothstep(0.32, 0.56, coarseShape),
    coldFrontConvective * smoothstep(0.26, 0.50, coarseShape) * 1.18,
  );
  let envelope = clamp(max(primaryWeight, max(midWeight * 0.68, towerWeight)), 0.0, 1.0);
  let cEff = cloudEffectiveCoverage(coverage);
  let cThresh = mix(1.0 - cEff, max(1.0 - cEff, 0.18), smoothstep(0.62, 0.96, coverage));
  let cSpread = 0.025 * smoothstep(0.0, 2.65, mip.y);
  let cEdge = min(cThresh + 0.22 + 0.035 * smoothstep(0.0, 2.65, mip.y), 0.98);
  let cGated = select(0.0, 0.5 * (smoothstep(cThresh, cEdge, coarseShape - cSpread) + smoothstep(cThresh, cEdge, coarseShape + cSpread)), cThresh < 0.999);
  return pow(clamp(cGated * envelope * densityBoost, 0.0, 1.0), 0.85);
}
