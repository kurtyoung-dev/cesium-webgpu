/**
 * Shoreline shoaling, coastal breaker surf, and shallow Beer-Lambert opacity
 * WGSL include chunks for `OceanSurface.wgsl`. Extracted from
 * `WebGPUWgslIncludeChunks.ts` to keep the core registry below the 1,000-line
 * ceiling and to leave room for the beach surf physics.
 *
 * NOTE: Strictly free of the surface-isolation tokens pinned by
 * `hydro-flow-clipmap.spec.mjs:466-473`.
 *
 * @module WebGPUWgslBeachSurfChunks
 */

const CSM_OCEAN_SHORELINE = /* wgsl */ `
fn evaluateOceanCoastalDepthMeters(clip: OceanToroidalClipmapSample, fallbackDepthM: f32) -> f32 {
  let baseDepth = select(
    fallbackDepthM,
    select(clip.depthMeters, min(fallbackDepthM, clip.depthMeters), fallbackDepthM > 0.01),
    clip.covered && clip.depthMeters > 0.01,
  );
  if (!clip.covered) {
    return baseDepth;
  }
  if (clip.hydro.r <= 0.50) {
    return 0.0;
  }
  // Signed offshore distance from the 0.50 coastline contour (metres), extended
  // across the Ring 0 -> Ring 1/2 cascade so coral reef shelves & outer-reef surf
  // stay strictly within 0..1.4 km of real shorelines with 0 open-ocean turquoise bleed.
  let sdfBandM = max(clip.activeRingTexelRad * 6378137.0 * 12.0, 48.0);
  let localShoreDistM = select((clip.hydro.r - 0.50) * 2.0 * sdfBandM, 100000.0, clip.hydro.r >= 0.94);
  let shoreDistM = select(localShoreDistM, clip.shoreDistMeters, clip.shoreDistMeters < 90000.0);
  // Gently sloping sandy lagoon & carbonate reef terrace (0..240 m shallow bay
  // 0..2.0 m, 240..720 m coral terrace 2.0..6.4 m, smooth drop-off >= 26 m past 1.1 km).
  let innerBeachDepth = min(shoreDistM, 240.0) * 0.0085;
  let reefFlatDepth = clamp((shoreDistM - 240.0) / 480.0, 0.0, 1.0) * 4.4;
  let dropoffDepth = smoothstep(560.0, 1120.0, shoreDistM) * 24.0;
  let coastalShelfDepth = innerBeachDepth + reefFlatDepth + dropoffDepth;
  let shelfWeight = 1.0 - smoothstep(740.0, 1160.0, shoreDistM);
  let offshoreFloor = smoothstep(820.0, 1160.0, shoreDistM) * max(coastalShelfDepth, 26.0);
  let validBase = max(select(max(coastalShelfDepth, 26.0), baseDepth, baseDepth > 0.01), offshoreFloor);
  let synthDepth = mix(validBase, min(validBase, coastalShelfDepth), shelfWeight);
  let hasExplicitClipShallow = clip.depthMeters > 0.01 && clip.depthMeters < 12.0;
  let waterlineRamp = smoothstep(0.50, 0.54, clip.hydro.r) * smoothstep(2.0, 25.0, shoreDistM);
  let shallowBathyPrecedence = select(
    0.0,
    (1.0 - smoothstep(8.0, 12.0, clip.depthMeters)) * waterlineRamp,
    hasExplicitClipShallow,
  );
  return mix(synthDepth, clip.depthMeters, shallowBathyPrecedence);
}

fn evaluateOceanBasinFetchScale(clip: OceanToroidalClipmapSample) -> f32 {
  if (!clip.covered) {
    return 1.0;
  }
  // Hard dry-land zero-wave clamp: dry shoreline vertices (hydro.r <= 0.46) receive 0.0 FFT displacement.
  let dryLandClamp = smoothstep(0.46, 0.58, clip.hydro.r);
  if (dryLandClamp <= 1.0e-4) {
    return 0.0;
  }
  let code = clip.waterTypeCode;
  if (code == 9u) {
    // Rivers & canals: calm fetch-limited surface ripples aligned to flow.
    return 0.10 * dryLandClamp;
  }
  if (code >= 2u && code <= 8u) {
    // Inland lakes, glacial/rift/hypersaline basins, reservoirs, wetlands.
    let basinWidthM = max(clip.hydro.r - 0.5, 0.0) * 2.0 * max(clip.activeRingTexelRad * 6378137.0 * 6.0, 30.0);
    return clamp(0.08 + smoothstep(20.0, 2200.0, basinWidthM) * 0.16, 0.08, 0.24) * dryLandClamp;
  }
  // Open ocean / coastal bays (code == 1u):
  // McCowan/Miche depth-limited shoaling (H_max = 0.78 * d), swash decay to 0.0
  // at shoreline, and basin fetch exposure scaling from OBT1 upper nibble.
  let surfElig = select(1.0, clamp(clip.fetchExposure, 0.0, 1.0), code == 1u);
  let d = evaluateOceanCoastalDepthMeters(clip, 35.0);
  let shoalBoost = select(1.0, min(pow(22.0 / max(d, 1.5), 0.14), 1.24), d > 0.5 && d < 22.0);
  let breakLimit = (0.78 * d) / 1.8;
  let swashDecay = smoothstep(0.0, 2.5, d);
  let exposureGain = mix(0.18, 1.0, surfElig);
  return clamp(dryLandClamp * exposureGain * min(shoalBoost * swashDecay, breakLimit), 0.0, 1.18);
}

// Synchronized surf-set phase helper shared between OceanSurface,
// WebGPUOceanShoreRibbons, and Wave 6B GlobeTerrain landward swash.
// Returns vec3(crestPhaseRad, setEnvelope01, swashCycle01) for T1=10.5s primary
// swell + T2=13.2s groundswell modulated by 5-wave group sets.
fn evaluateBeachSurfSetPhase(
  shoreDistM: f32,
  alongShoreM: f32,
  simTime: f32,
) -> vec3<f32> {
  let alongWarp =
    sin(alongShoreM * 0.0088 + simTime * 0.11) * 1.45 +
    cos(alongShoreM * 0.021 - simTime * 0.075) * 0.85;
  let setGroup = 0.5 + 0.5 * sin(simTime * 0.118 + shoreDistM * 0.0042 + alongShoreM * 0.0022);
  let setEnvelope = mix(0.58, 1.18, setGroup * setGroup);
  let crestPhase = shoreDistM * 0.064 + simTime * 0.5984 + alongWarp;
  let swashCycle = fract(simTime * 0.095238 + alongShoreM * 0.0038 + sin(alongShoreM * 0.015) * 0.18);
  return vec3<f32>(crestPhase, setEnvelope, swashCycle);
}

// Nyquist-safe non-folding 3D shoaling & gentle shoreward lean (|dHoriz/ds| < 0.85)
// oriented along the smoothed EDT coastline normal. Returns vec4(dE, dN, dUp, waveAmpScale).
fn evaluateDecimaShorelineVertexOffset(
  clip: OceanToroidalClipmapSample,
  eastM: f32,
  northM: f32,
  windUnitEN: vec2<f32>,
  simTime: f32,
) -> vec4<f32> {
  let fetchScale = evaluateOceanBasinFetchScale(clip);
  let surfElig = select(0.0, clamp(clip.fetchExposure, 0.0, 1.0), clip.waterTypeCode == 1u);
  if (!clip.covered || surfElig <= 0.05 || clip.hydro.r <= 0.50 || clip.hydro.r >= 0.94) {
    return vec4<f32>(0.0, 0.0, 0.0, fetchScale);
  }
  let d = evaluateOceanCoastalDepthMeters(clip, 35.0);
  let wetGate = smoothstep(0.50, 0.57, clip.hydro.r) * smoothstep(0.10, 0.90, d) * clamp(d / 0.85, 0.0, 1.0);
  if (wetGate <= 1.0e-3) {
    return vec4<f32>(0.0, 0.0, 0.0, fetchScale);
  }
  let shoreNormalEN = sampleOceanShoreNormalEN(clip, -windUnitEN);
  let shoreTangentEN = vec2<f32>(-shoreNormalEN.y, shoreNormalEN.x);
  let distShoreNorm = clamp((clip.hydro.r - 0.50) / 0.42, 0.0, 1.0);
  let surfZone = smoothstep(0.02, 0.20, distShoreNorm) * (1.0 - smoothstep(0.62, 1.0, distShoreNorm)) * (1.0 - smoothstep(4.5, 9.5, d)) * wetGate;
  if (surfZone <= 1.0e-3) {
    return vec4<f32>(0.0, 0.0, 0.0, fetchScale);
  }
  let alongM = dot(vec2<f32>(eastM, northM), shoreTangentEN);
  let surfSet = evaluateBeachSurfSetPhase(distShoreNorm * 180.0, alongM, simTime);
  let phA = surfSet.x;
  let phB = phA * 1.38 + 2.1;
  let shoalA = max(0.0, sin(phA + 0.42 * sin(phA)));
  let shoalB = max(0.0, sin(phB + 0.34 * sin(phB)));
  let uplift = (shoalA * shoalA * 0.72 + shoalB * shoalB * 0.32) * surfZone * surfSet.y;
  // Clamp horizontal shoreward lean strictly below 0.85 to guarantee non-folding CDLOD quads.
  let shoreLean = clamp((sin(phA) * 0.56 + sin(phB) * 0.24) * surfZone * (1.0 - distShoreNorm * 0.45) * surfSet.y, -0.82, 0.82);
  return vec4<f32>(
    -shoreNormalEN.x * shoreLean * surfElig,
    -shoreNormalEN.y * shoreLean * surfElig,
    uplift * 0.98 * surfElig,
    fetchScale,
  );
}

// Fragment-resolution Decima curling wave slope, emerald backlit tube glow,
// McCowan depth-limited breaking roller foam, organic curved crescent reef surf
// bands (breaking straight double-stripe contours across bay headlands), and
// wet-shore swash run-up sheet. Returns vec4(foam, curlSlopeMag, emeraldCurlGlow, swashSheet).
fn evaluateDecimaShorelineSurfFragment(
  clip: OceanToroidalClipmapSample,
  shoreNormalEN: vec2<f32>,
  shoreEastM: f32,
  shoreNorthM: f32,
  chopFactor: f32,
  simTime: f32,
  eyeDist: f32,
  detailFade: f32,
  foamSpume: f32,
) -> vec4<f32> {
  let surfElig = select(0.0, clamp(clip.fetchExposure, 0.0, 1.0), clip.waterTypeCode == 1u);
  if (!clip.covered || surfElig <= 0.05 || eyeDist > 9500.0 || clip.hydro.r <= 0.47 || clip.shoreDistMeters > 1150.0) {
    return vec4<f32>(0.0);
  }
  let distFade = 1.0 - smoothstep(4200.0, 9500.0, eyeDist);
  let flightVisibility = 1.0 + 0.42 * smoothstep(320.0, 2400.0, eyeDist);
  let energy = clamp((0.62 + chopFactor * 0.60) * flightVisibility, 0.44, 1.62) * distFade * surfElig;
  let d = evaluateOceanCoastalDepthMeters(clip, 35.0);
  let hRaw = max(0.35 + chopFactor * 1.45, 0.25);
  let breakExcess = clamp(1.0 - min((0.78 * d) / hRaw, 1.0), 0.0, 1.0) * smoothstep(0.49, 0.60, clip.hydro.r);
  let shoreTangentEN = vec2<f32>(-shoreNormalEN.y, shoreNormalEN.x);
  let pEN = vec2<f32>(shoreEastM, shoreNorthM);
  let alongM = dot(pEN, shoreTangentEN);
  // Multi-scale domain warp breaks straight EDT distance contours into natural
  // curved bay-refraction arcs and shoal bars with boat-channel openings.
  let bayCurveWarpM =
    (sin(pEN.x * 0.0038 + cos(pEN.y * 0.0034) * 1.45) * 0.60 +
      cos(pEN.y * 0.0079 - pEN.x * 0.0061 + 0.9) * 0.40) * 68.0;
  let sdM = max(0.0, clip.shoreDistMeters + bayCurveWarpM * smoothstep(35.0, 260.0, clip.shoreDistMeters));
  let arcBreak =
    sin(alongM * 0.0088 + simTime * 0.11 + bayCurveWarpM * 0.018) * 1.85 +
    cos(alongM * 0.021 - simTime * 0.075 - pEN.x * 0.0042) * 1.05 +
    sin(alongM * 0.052 + pEN.y * 0.009 + 0.8) * 0.48;
  // Keep inner beach surf continuous (0.72..1.0) along curved exposed bays while
  // preserving natural reef-pass gaps on outer coral shoals.
  let channelNoise =
    sin(pEN.x * 0.0046 + pEN.y * 0.0039) * 0.52 +
    cos(alongM * 0.0112 - sdM * 0.0054 - 0.7) * 0.48;
  let innerGap = mix(0.72, 1.0, smoothstep(-0.35, 0.55, channelNoise));
  let outerGap = smoothstep(
    0.14,
    0.64,
    sin(pEN.x * 0.0041 - pEN.y * 0.0035 - 1.1) * 0.56 +
      cos(alongM * 0.0098 + sdM * 0.0036) * 0.44,
  );
  let crestPow = mix(6.0, 4.4, smoothstep(450.0, 2600.0, eyeDist));
  let surfSet = evaluateBeachSurfSetPhase(sdM, alongM, simTime);
  // 1) Nearshore plunging shorebreak line (5..20 m offshore) hugging curved bays.
  let plungePh = sdM * 0.145 + simTime * 0.5984 * 1.25 + arcBreak * 0.42;
  let plungeCrest = pow(max(0.0, sin(plungePh + 0.55 * sin(plungePh))), 4.0) * surfSet.y;
  let plungeBand = smoothstep(4.0, 10.0, sdM) * (1.0 - smoothstep(20.0, 42.0, sdM)) * (1.0 - smoothstep(1.2, 3.0, d));
  // 2) Mid-surf spilling roller line (22..65 m offshore) bridging outer swell to plunging bore.
  let midPh = sdM * 0.092 + simTime * 0.5984 * 1.10 + arcBreak * 0.50;
  let midCrest = pow(max(0.0, sin(midPh + 0.50 * sin(midPh))), 3.8) * surfSet.y;
  let midSurfBand = smoothstep(18.0, 30.0, sdM) * (1.0 - smoothstep(65.0, 125.0, sdM)) * (1.0 - smoothstep(2.4, 4.8, d));
  // 3) Outer-bay shoaling break (~45..240 m) synchronized to surf-set clock.
  let phA = surfSet.x + arcBreak * 0.35;
  let crestA = pow(max(0.0, sin(phA + 0.56 * sin(phA))), crestPow) * surfSet.y;
  let surfBand = smoothstep(38.0, 72.0, sdM) * (1.0 - smoothstep(145.0, 265.0, sdM)) * (1.0 - smoothstep(3.5, 6.2, d));
  // 4) Discontinuous outer-reef crescent swell breaks strictly on coral shoals.
  let reefShelfEnv = smoothstep(250.0, 410.0, sdM) * (1.0 - smoothstep(740.0, 940.0, sdM)) * smoothstep(2.0, 3.2, d) * (1.0 - smoothstep(6.2, 8.8, d));
  let reefPh = sdM * 0.026 + simTime * 0.5984 * 0.80 + arcBreak * 1.35;
  let reefRaw = max(0.0, sin(reefPh + 0.58 * sin(reefPh)));
  let reefBreaker = (pow(reefRaw, crestPow) * 1.08 + pow(reefRaw, 2.4) * 0.20) * reefShelfEnv * surfSet.y;
  let curlFace = max(0.0, cos(phA + 0.38 * sin(phA))) * max(max(plungeBand, midSurfBand * 0.90), max(surfBand, reefShelfEnv * 0.75)) * (0.42 + 0.58 * detailFade);
  let closeCurlFade = 1.0 - smoothstep(220.0, 1100.0, eyeDist);
  let emeraldGlow = clamp(max(max(plungeCrest * plungeBand, midCrest * midSurfBand * 0.90), max(crestA * innerGap, reefBreaker * outerGap)) * (0.55 + 0.65 * curlFace) * energy * closeCurlFade * 1.48, 0.0, 1.0);
  let fineSpume = 0.56 + 0.44 * sin(alongM * 0.11 + sdM * 0.24 + bayCurveWarpM * 0.04) * cos(alongM * 0.068 - simTime * 0.38);
  let nearRollers = max(plungeCrest * plungeBand * innerGap * 1.24, midCrest * midSurfBand * innerGap * 1.12);
  let breakingRoller = max(
    max(max(nearRollers, crestA * surfBand * innerGap * 1.15), reefBreaker * outerGap * 1.18),
    breakExcess * 0.56 * max(max(plungeCrest * plungeBand, midCrest * midSurfBand), crestA * innerGap),
  ) * fineSpume;
  let rollerFoam = clamp(breakingRoller * energy * foamSpume, 0.0, 0.98);
  // 5) Frothy leading swash bore rim + open-cell lacy foam web hugging smooth C2 sand edge (0..36 m).
  let swashPhase = surfSet.z;
  let swashSurge = sin(swashPhase * 3.14159265) * exp(-max(swashPhase - 0.32, 0.0) * 2.2) * surfSet.y;
  let swashLipTarget = 0.502 + 0.020 * (1.0 - clamp(swashSurge, 0.0, 1.0));
  let swashLipRim = smoothstep(swashLipTarget - 0.014, swashLipTarget + 0.004, clip.hydro.r) * (1.0 - smoothstep(swashLipTarget + 0.008, swashLipTarget + 0.028, clip.hydro.r));
  let swashEnv = smoothstep(0.490, 0.516, clip.hydro.r) * (1.0 - smoothstep(0.542, 0.608, clip.hydro.r)) * (1.0 - smoothstep(0.9, 2.6, d));
  let swashVeil = swashEnv * (0.48 + 0.52 * swashSurge) * (0.52 + 0.48 * fineSpume);
  let swashSheet = clamp(max(swashLipRim * (0.82 + 0.18 * fineSpume) * (0.70 + 0.40 * swashSurge), swashVeil * 0.88) * energy * foamSpume, 0.0, 0.96);
  let curlSlopeMag = cos(plungePh) * 0.48 * max(max(plungeBand, midSurfBand * 0.82), surfBand * innerGap) * energy * (0.35 + 0.65 * detailFade);
  return vec4<f32>(max(rollerFoam, swashSheet), curlSlopeMag, emeraldGlow, swashSheet);
}

// Physical Beer-Lambert shallow-reef opacity for coastal alpha compositing
// (works seamlessly from sea level through 2.2+ km flight altitude so shallow
// satellite reefs & coral shoals shine through while deep water, specular
// reflections, and breaking surf stay opaque).
fn evaluateCoastalBeerLambertAlpha(
  bathyDepth: f32,
  columnSlant: f32,
  fresnel: f32,
  foamActive: f32,
  covered: bool,
  fallbackCloseAlpha: f32,
) -> f32 {
  if (!covered || bathyDepth <= 0.0 || bathyDepth >= 24.0) {
    return fallbackCloseAlpha;
  }
  let opticalDepth = bathyDepth * clamp(columnSlant, 1.0, 2.8);
  let beerT = exp(-opticalDepth * vec3<f32>(0.26, 0.088, 0.044));
  let reefOpacity = clamp(1.0 - dot(beerT, vec3<f32>(0.20, 0.52, 0.28)), 0.18, 0.98);
  let reflOpaque = mix(reefOpacity, 0.99, clamp(fresnel * 0.65 + foamActive * 0.96, 0.0, 1.0));
  let shelfFade = smoothstep(11.0, 20.0, bathyDepth);
  return mix(reflOpaque, fallbackCloseAlpha, shelfFade);
}

// Refraction-only shallow carbonate-sand & coral-reef tint (takes no Fresnel
// argument; blends strictly into the underwater transmitted radiance).
fn evaluateOceanRefractionOnlyReefTint(
  deepWaterBody: vec3<f32>,
  toroidalClip: OceanToroidalClipmapSample,
  shoreEastM: f32,
  shoreNorthM: f32,
  bathyDepth: f32,
  columnSlant: f32,
  geoNdotV: f32,
  dayWeight: f32,
  cloudTransmittance: f32,
  linearHdrOcean: bool,
  hasExplicitShallowBathy: bool,
) -> vec3<f32> {
  let shallowBeachGrazing = bathyDepth < 3.5 && toroidalClip.shoreDistMeters < 180.0;
  let minReefGeoNdotV = select(0.14, 0.02, shallowBeachGrazing);
  if (
    !toroidalClip.covered ||
    toroidalClip.waterTypeCode != 1u ||
    bathyDepth <= 0.05 ||
    bathyDepth >= 11.0 ||
    toroidalClip.shoreDistMeters >= 1150.0 ||
    geoNdotV <= minReefGeoNdotV
  ) {
    return deepWaterBody;
  }
  let pReef = vec2<f32>(shoreEastM, shoreNorthM);
  let edgeWarpM =
    (sin(pReef.x * 0.0052 + cos(pReef.y * 0.0046) * 1.4) * 0.62 +
      cos(pReef.y * 0.0105 - pReef.x * 0.0082) * 0.38) * 145.0;
  let effShoreM = max(0.0, toroidalClip.shoreDistMeters + edgeWarpM);
  let grazingViewGate = select(
    smoothstep(0.14, 0.46, geoNdotV),
    smoothstep(0.02, 0.22, geoNdotV),
    shallowBeachGrazing,
  );
  let reefDepthGate = 1.0 - smoothstep(5.5, 10.5, bathyDepth);
  let reefFade = (1.0 - smoothstep(260.0, 820.0, effShoreM)) * reefDepthGate * grazingViewGate;
  let warpA = vec2<f32>(sin(pReef.y * 0.011 + pReef.x * 0.007), cos(pReef.x * 0.013 - pReef.y * 0.008)) * 46.0;
  let pw = pReef + warpA;
  let coralMacro = sin(pw.x * 0.018 + sin(pw.y * 0.015) * 1.6) * cos(pw.y * 0.016 - cos(pw.x * 0.012) * 1.4);
  let coralPatchA = sin(pw.x * 0.048 + sin(pw.y * 0.041) * 1.4) * cos(pw.y * 0.044 - cos(pw.x * 0.036) * 1.2);
  let coralPatchB = sin(pw.x * 0.13 - pw.y * 0.11 + coralPatchA * 1.9) * cos(pw.y * 0.14 + pw.x * 0.095);
  let reefSignal = coralMacro * 0.46 + coralPatchA * 0.35 + coralPatchB * 0.19;
  let coralCover = smoothstep(-0.01, 0.28, reefSignal) * smoothstep(0.65, 2.1, bathyDepth);
  let ochreReef = smoothstep(-0.14, 0.26, coralPatchA * 0.62 + coralPatchB * 0.38) * coralCover;
  let sandChannel = smoothstep(0.14, 0.46, -coralMacro * 0.55 - coralPatchA * 0.45) * (1.0 - coralCover * 0.78);
  let reefTone = mix(vec3<f32>(0.015, 0.052, 0.028), vec3<f32>(0.28, 0.21, 0.075), ochreReef);
  let seabedRaw = mix(mix(vec3<f32>(0.86, 0.79, 0.56), vec3<f32>(0.96, 0.91, 0.72), sandChannel), reefTone, coralCover);
  let seabedAlbedo = select(seabedRaw, srgbToLinOcean(seabedRaw), linearHdrOcean);
  let sunIrrad = (0.30 + 0.70 * dayWeight) * cloudTransmittance;
  let twoWayTrans = exp(-bathyDepth * (columnSlant * 0.62 + 0.84) * vec3<f32>(0.38, 0.072, 0.054));
  let reefInscatter = vec3<f32>(0.010, 0.30, 0.34) * (1.0 - twoWayTrans.y) * smoothstep(0.30, 4.4, bathyDepth) * sunIrrad;
  let reefRadiance = seabedAlbedo * twoWayTrans * sunIrrad * 0.92 + reefInscatter;
  let explicitBathyScale = select(0.86, 0.42, hasExplicitShallowBathy);
  return mix(deepWaterBody, reefRadiance, clamp(reefFade * explicitBathyScale, 0.0, 0.86));
}
`.trim();

/**
 * Registers the coastal beach surf and shoreline helper chunks into the shared
 * WGSL include registry owned by `WebGPUWgslIncludeChunks`.
 */
export function registerBeachSurfWgslChunks(chunks: Map<string, string>): void {
  chunks.set("chunks/ocean/oceanShoreline", CSM_OCEAN_SHORELINE);
}
