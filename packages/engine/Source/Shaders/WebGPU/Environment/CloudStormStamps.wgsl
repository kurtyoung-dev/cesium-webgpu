// Nubis3-style ENU Hero Storm & Vortex Stamps Evaluator + Tight Tornado Sub-March.
// Composed into ProceduralClouds.wgsl when CLOUD_TOROIDAL_CLIPMAP is set.
//
// Storm types (matching Scene/CloudStormRegistry.ts):
//   1 = SUPERCELL_CB  (sheared Incus anvil, overshooting top, mammatus, arcus,
//                      rain shaft, internal volumetric lightning)
//   2 = HURRICANE     (clear stadium eye, dense sloping eyewall, logarithmic
//                      spiral rainbands, CDO outflow — volumetric + orbital!)
//   3 = TORNADO       (dedicated 28-step [tStampEnter, tStampExit] local
//                      sub-march for narrow 40-400 m helical vortex funnels)
//   4 = LENTICULAR    (orographic stacked smooth mountain-wave lenses)
//   5 = PYROCUMULUS   (buoyant convective cap plume + ember under-glow)
//   6 = CONTRAIL      (thin sheared high-altitude condensation tube)

//>>ifdef CLOUD_TOROIDAL_CLIPMAP
const STORM_SUPERCELL_CB: f32 = 1.0;
const STORM_HURRICANE: f32 = 2.0;
const STORM_TORNADO: f32 = 3.0;
const STORM_LENTICULAR: f32 = 4.0;
const STORM_PYROCUMULUS: f32 = 5.0;
const STORM_CONTRAIL: f32 = 6.0;

fn stormBillowNoiseLod(pMeters: vec3<f32>, freq: f32, lod: f32) -> f32 {
  let s = textureSampleLevel(cloudShapeTex, cloudNoiseSampler, pMeters * freq, lod);
  return clamp(s.r * 0.64 + (1.0 - s.g) * 0.36, 0.0, 1.0);
}

fn stormBillowNoise(pMeters: vec3<f32>, freq: f32) -> f32 {
  return stormBillowNoiseLod(pMeters, freq, 0.0);
}

fn cloudStormNoiseLod(camDistM: f32, freq: f32, texDim: f32) -> f32 {
  let pxM = max(camDistM - 6000.0, 0.0) * 0.0046;
  let texM = 1.0 / max(freq * texDim, 1.0e-5);
  return clamp(log2(max(pxM / texM, 1.0)), 0.0, 2.8);
}

fn evaluateSupercellVirga(enu: vec3<f32>, stamp: CloudStormStamp, lodShape: f32, lodDetail: f32) -> f32 {
  let rainStr = stamp.lightningAndFeatures.w;
  let baseAlt = stamp.altitudes.x;
  let alt = enu.z;
  if (rainStr <= 0.001 || alt >= baseAlt + 520.0 || alt < -80.0) { return 0.0; }
  let coreR = max(stamp.altitudes.w, 2000.0);
  let shear = stamp.shearAndWind.xy;
  let fallFrac = clamp((baseAlt - alt) / max(baseAlt, 400.0), 0.0, 1.0);
  let curveDrift = shear * (0.08 + 0.14 * fallFrac + 0.22 * fallFrac * fallFrac);
  let shaftOffset = enu.xy - curveDrift;
  let shearLenRaw = length(shear);
  let sDir = select(vec2<f32>(1.0, 0.0), shear / max(shearLenRaw, 1.0e-4), shearLenRaw > 1.0);
  let sPerp = vec2<f32>(-sDir.y, sDir.x);
  let alongS = dot(shaftOffset, sDir);
  let acrossS = dot(shaftOffset, sPerp);
  let alongScale = coreR * (0.86 + 0.36 * fallFrac);
  let acrossScale = coreR * (0.74 - 0.10 * fallFrac);
  let rEllip = length(vec2<f32>(alongS / alongScale, acrossS / acrossScale));
  if (rEllip >= 1.68) { return 0.0; }
  let streakA = textureSampleLevel(cloudShapeTex, cloudNoiseSampler, vec3<f32>(alongS * 1.6e-4, acrossS * 3.1e-4, alt * 4.5e-5), lodShape);
  let streakB = textureSampleLevel(cloudDetailTex, cloudNoiseSampler, vec3<f32>(alongS * 3.2e-4, acrossS * 6.4e-4, alt * 6.5e-5), min(lodDetail, 1.0));
  let rWarped = rEllip - (streakA.r - 0.43) * 0.78 - (streakA.g - 0.50) * 0.38;
  let radialEnv = 1.0 - smoothstep(0.16, 1.02, rWarped);
  let macroCurtain = smoothstep(0.39, 0.64, streakA.r * 0.70 + (1.0 - streakA.g) * 0.30);
  let fineFilaments = smoothstep(0.36, 0.78, (1.0 - streakB.r) * 0.62 + streakB.g * 0.38);
  let filaments = macroCurtain * (0.24 + 0.76 * fineFilaments);
  let coreReach = 1.0 - smoothstep(0.15, 0.75, rWarped);
  let evapFloor = mix(baseAlt * 0.44, 50.0, clamp(coreReach * macroCurtain, 0.0, 1.0));
  let groundTaper = smoothstep(evapFloor - 240.0, evapFloor + 460.0, alt) * smoothstep(-40.0, 220.0, alt);
  let baseTaper = 1.0 - smoothstep(baseAlt - 260.0, baseAlt + 520.0, alt);
  return rainStr * radialEnv * filaments * groundTaper * baseTaper * 0.72;
}

fn evaluateSupercellCbStamp(enu: vec3<f32>, stamp: CloudStormStamp, camDistM: f32) -> vec4<f32> {
  // Returns vec4(density, overrideWeight, lightningGlow, rainShaftDarken)
  let baseAlt = stamp.altitudes.x;
  let topAlt = stamp.altitudes.y;
  let anvilAlt = stamp.altitudes.z;
  let coreR = max(stamp.altitudes.w, 2000.0);
  let anvilR = max(stamp.shearAndWind.w, coreR * 2.2);
  let shear = stamp.shearAndWind.xy;
  let t = stamp.upAndTime.w;
  let spin = stamp.shearAndWind.z * t * 0.08;
  let alt = enu.z;

  if (alt < -200.0 || alt > topAlt + 1200.0) {
    return vec4<f32>(0.0);
  }
  // 3-band sheared pre-cull: run Band-1 sub-base virga fast path FIRST (zero-fetch
  // rotated-ellipse rEllip>=1.68 prevents clipping downwind virga), then intersect
  // sheared column/shelf rejection with downwind-safe anvil rejection in Band 3.
  let anvilMinAlt = anvilAlt - 1270.0 - max(stamp.extra.z, 0.0) * 1350.0;
  let flash = stamp.lightningAndFeatures.x;
  let shapeDim = f32(max(textureDimensions(cloudShapeTex, 0).x, 1u));
  let detailDim = f32(max(textureDimensions(cloudDetailTex, 0).x, 1u));
  let distPref = smoothstep(20000.0, 50000.0, camDistM);
  let lodMacro = cloudStormNoiseLod(camDistM, 3.4e-5, shapeDim);
  let lodDetail = cloudStormNoiseLod(camDistM, 6.5e-5, detailDim) + 0.35 * distPref;
  if (alt <= baseAlt - 300.0 && alt <= anvilMinAlt) {
    let shaftMask = evaluateSupercellVirga(enu, stamp, lodMacro, lodDetail);
    let totalDensity = clamp(shaftMask * stamp.northAndIntensity.w * stamp.extra.w, 0.0, 1.0);
    var glowSub = 0.0;
    if (flash > 0.01 && totalDensity > 0.015) {
      let boltCenter = vec3<f32>(stamp.lightningAndFeatures.y, stamp.lightningAndFeatures.z, mix(baseAlt + 1800.0, anvilAlt, 0.55));
      glowSub = flash * exp(-length(enu - boltCenter) / max(coreR * 1.05, 3200.0)) * 4.5 * stamp.northAndIntensity.w;
    }
    return vec4<f32>(totalDensity * 0.145, clamp(totalDensity * 1.25, 0.0, 1.0), glowSub, shaftMask);
  }
  let shearLenPre = length(shear);
  let colHPre = clamp((alt - baseAlt) / max(anvilAlt - baseAlt, 1000.0), 0.0, 1.0);
  let leanCenterPre = shear * (colHPre * colHPre * 0.42);
  let dColPre = enu.xy - leanCenterPre;
  let lowPadPre = select(0.0, max(length(leanCenterPre), select(0.0, shearLenPre * 0.32, alt < baseAlt + 520.0)), alt < baseAlt + 1700.0);
  let colMaxPre = coreR * 2.15 + lowPadPre;
  let outCol = dot(dColPre, dColPre) > colMaxPre * colMaxPre;
  let inAnvilBand = alt > anvilMinAlt;
  let dAnvilPre = enu.xy - shear * 0.85;
  let anvMaxPre = anvilR * 1.41;
  let outAnvil = dot(dAnvilPre, dAnvilPre) > anvMaxPre * anvMaxPre;
  if (select(outCol, outCol && outAnvil, inAnvilBand)) {
    return vec4<f32>(0.0);
  }
  let lodFine = cloudStormNoiseLod(camDistM, 7.8e-5, shapeDim) + 0.35 * distPref;

  let cs = cos(spin);
  let sn = sin(spin);
  let rotXY = vec2<f32>(enu.x * cs - enu.y * sn, enu.x * sn + enu.y * cs);
  let seedAng = stamp.extra.y * 1.17;
  let sc = cos(seedAng);
  let ss = sin(seedAng);
  let nvdfXY = vec2<f32>(rotXY.x * sc - rotXY.y * ss, rotXY.x * ss + rotXY.y * sc);
  let nvdf = sampleCloudStormNvdf(vec3<f32>(nvdfXY.x * 3.8e-5, alt * 7.2e-5, nvdfXY.y * 3.8e-5));
  let noiseMacro = mix(stormBillowNoiseLod(vec3<f32>(rotXY.x, rotXY.y, alt * 0.72), 3.4e-5, lodMacro), nvdf.r * 0.65 + nvdf.g * 0.35, 0.58);
  let noiseFine = mix(stormBillowNoiseLod(vec3<f32>(enu.x + 1700.0, enu.y - 900.0, alt * 1.05), 7.8e-5, lodFine), nvdf.g * 0.6 + nvdf.b * 0.4, 0.52);
  let detailSample = textureSampleLevel(cloudDetailTex, cloudNoiseSampler, vec3<f32>(rotXY.x, rotXY.y, alt * 0.95) * 6.5e-5, lodDetail);
  let worleyBillow = mix(1.0 - detailSample.r, nvdf.g, 0.45);

  // 1. Towering Cumulonimbus Updraft Column (baseAlt -> anvilAlt) sculpted with
  // stacked asymmetric 3D cauliflower convective turret lobes (0 extra fetches).
  let colH = clamp((alt - baseAlt) / max(anvilAlt - baseAlt, 1000.0), 0.0, 1.0);
  let leanXY = enu.xy - shear * (colH * colH * 0.42);
  let billowWarp = vec2<f32>(noiseMacro - 0.5, noiseFine - 0.5) * (coreR * 0.46);
  let rCol = length(leanXY + billowWarp);
  let thetaCol = atan2(leanXY.y, leanXY.x) + stamp.extra.y * 1.7;
  let turretWave =
    0.50 +
    0.28 * sin(thetaCol * 3.0 + colH * 4.2 + (noiseMacro - 0.5) * 3.4) +
    0.22 * cos(thetaCol * 5.0 - colH * 6.8 + (noiseFine - 0.5) * 3.8);
  let flankAOff = vec2<f32>(cos(stamp.extra.y + 0.7), sin(stamp.extra.y + 0.7)) * (coreR * 0.58);
  let flankBOff = vec2<f32>(cos(stamp.extra.y + 2.9), sin(stamp.extra.y + 2.9)) * (coreR * 0.52);
  let flankA = (1.0 - smoothstep(coreR * 0.24, coreR * 0.86, length(leanXY - flankAOff + billowWarp * 0.75)))
    * smoothstep(0.08, 0.36, colH) * (1.0 - smoothstep(0.64, 0.94, colH));
  let flankB = (1.0 - smoothstep(coreR * 0.20, coreR * 0.78, length(leanXY - flankBOff + billowWarp * 0.85)))
    * smoothstep(0.28, 0.58, colH) * (1.0 - smoothstep(0.78, 1.02, colH));
  let colRadius = coreR * (1.06 - 0.14 * sin(colH * 3.14159)) * (0.74 + 0.34 * noiseMacro + 0.24 * turretWave);
  let colMask = max(1.0 - smoothstep(colRadius * 0.22, colRadius * 1.24, rCol), max(flankA * 0.92, flankB * 0.88))
    * smoothstep(baseAlt - 300.0, baseAlt + 550.0, alt)
    * (1.0 - smoothstep(anvilAlt - 400.0, anvilAlt + 1800.0, alt));

  // 2. Sheared Incus Anvil Canopy (anvilAlt -> topAlt - 800m) stretching downwind.
  let anvilCenter = shear * 0.85;
  let dAnvil = enu.xy - anvilCenter;
  let sDir = select(vec2<f32>(1.0, 0.0), shear / max(shearLenPre, 1.0e-4), shearLenPre > 1.0);
  let sPerp = vec2<f32>(-sDir.y, sDir.x);
  let alongA = dot(dAnvil, sDir);
  let acrossA = dot(dAnvil, sPerp);
  let ellipR = length(vec2<f32>(alongA / max(anvilR, 1.0), acrossA / max(anvilR * 0.68, 1.0)));
  let downWindW = smoothstep(-0.15, 0.55, alongA / max(anvilR, 1.0));
  var fibratusR = 0.5;
  if (alt > anvilMinAlt && downWindW > 0.001 && ellipR < 1.48) {
    let lodFib = cloudStormNoiseLod(camDistM, 2.75e-4, detailDim) + 0.30 * distPref;
    fibratusR = textureSampleLevel(cloudDetailTex, cloudNoiseSampler, vec3<f32>(alongA * 1.1e-4, acrossA * 2.75e-4, alt * 1.8e-4), lodFib).r;
  }
  let anvilEdgeWarp = mix((noiseMacro - 0.5) * 0.30 + (worleyBillow - 0.5) * 0.24, (fibratusR - 0.5) * 0.44 + (noiseMacro - 0.5) * 0.28, downWindW);
  let ellipWarped = ellipR - anvilEdgeWarp;
  let anvilBottom = anvilAlt - 950.0 + smoothstep(0.32, 1.0, ellipR) * 1400.0;
  let anvilTop = topAlt - 1650.0 + (noiseMacro - 0.5) * 1400.0 + (noiseFine - 0.5) * 620.0 - smoothstep(0.38, 1.0, ellipR) * 1100.0;
  let mammatusStr = stamp.extra.z;
  var mamPouch = 0.0;
  if (mammatusStr > 0.001 && alt > anvilMinAlt && alt < anvilBottom + 600.0 && ellipR > 0.20 && ellipR < 1.04) {
    let lodMam = cloudStormNoiseLod(camDistM, 2.6e-4, detailDim) + 0.30 * distPref;
    let mamCell = textureSampleLevel(cloudDetailTex, cloudNoiseSampler, vec3<f32>(enu.x, enu.y, alt * 0.45) * 2.6e-4, lodMam);
    let mamLobe = smoothstep(0.24, 0.80, (1.0 - mamCell.r) * 0.58 + nvdf.b * 0.42);
    mamPouch = mamLobe * mammatusStr * 1350.0 * smoothstep(0.20, 0.58, ellipR) * (1.0 - smoothstep(0.76, 1.04, ellipR));
  }
  let anvilVert = smoothstep(anvilBottom - mamPouch - 320.0, anvilBottom - mamPouch + 520.0, alt)
    * (1.0 - smoothstep(anvilTop - 950.0, min(anvilTop + 450.0, topAlt - 190.0), alt));
  let anvilEdge = 1.0 - smoothstep(0.36, 1.04, ellipWarped);
  let anvilMask = anvilVert * anvilEdge * (0.54 + 0.50 * noiseMacro);

  // 3. Overshooting Top Dome punching through tropopause above the core.
  let dOver = length(enu.xy - shear * 0.42 + billowWarp * 0.65);
  let overR = coreR * 0.62 * (0.82 + 0.36 * noiseFine);
  let overMask = (1.0 - smoothstep(overR * 0.25, overR * 1.1, dOver))
    * smoothstep(anvilAlt + 200.0, anvilAlt + 1500.0, alt)
    * (1.0 - smoothstep(topAlt - 600.0, topAlt + 500.0, alt));

  // 4. Ragged turbulent wall-cloud inflow collar (avoids smooth geometric disc).
  let shelfWarp = vec2<f32>(noiseFine - 0.5, worleyBillow - 0.5) * (coreR * 0.65);
  let shelfR = length(enu.xy + sDir * (coreR * 0.22) + billowWarp * 0.72 + shelfWarp);
  let shelfMask = (1.0 - smoothstep(coreR * 0.32, coreR * 1.08, shelfR))
    * smoothstep(baseAlt - 220.0, baseAlt + 420.0, alt)
    * (1.0 - smoothstep(baseAlt + 680.0, baseAlt + 1700.0, alt))
    * clamp(0.32 + 0.85 * worleyBillow * noiseFine, 0.0, 1.0);

  let shaftMask = evaluateSupercellVirga(enu, stamp, lodMacro, lodDetail);
  let bodyRaw = max(max(colMask * 1.12, anvilMask * 0.94), max(overMask * 1.16, shelfMask * 0.72));
  let anvilRimW = smoothstep(anvilAlt - 900.0, anvilAlt + 1200.0, alt);
  let distAnvilSoft = smoothstep(22000.0, 52000.0, camDistM) * anvilRimW;
  let rimErode = mix(0.22, mix(0.46, 0.34, distAnvilSoft), smoothstep(0.42, 0.96, ellipR));
  let erodeAmt = (1.0 - worleyBillow * 0.62 - noiseFine * 0.38) * mix(0.38, rimErode, anvilRimW);
  let eroded = clamp((bodyRaw - erodeAmt) * mix(1.38, 1.18, distAnvilSoft), 0.0, 1.0);
  let totalDensity = clamp(max(eroded, shaftMask) * stamp.northAndIntensity.w * stamp.extra.w, 0.0, 1.0);

  var glow = 0.0;
  if (flash > 0.01 && totalDensity > 0.015) {
    let boltCenter = vec3<f32>(stamp.lightningAndFeatures.y, stamp.lightningAndFeatures.z, mix(baseAlt + 1800.0, anvilAlt, 0.55));
    glow = flash * exp(-length(enu - boltCenter) / max(coreR * 1.05, 3200.0)) * 4.5 * stamp.northAndIntensity.w;
  }

  // Calibrated optical density (0.14 max) eliminates step-slicing across 15 km shells.
  return vec4<f32>(totalDensity * 0.145, clamp(totalDensity * 1.25, 0.0, 1.0), glow, shaftMask);
}

fn evaluateHurricaneStamp(
  enu: vec3<f32>,
  stamp: CloudStormStamp,
) -> vec4<f32> {
  let baseAlt = stamp.altitudes.x;
  let topAlt = stamp.altitudes.y;
  let eyeR = max(stamp.altitudes.w, 8000.0);
  let outerR = max(stamp.centerRelAndRadius.w, eyeR * 5.0);
  let alt = enu.z;
  if (alt < baseAlt - 200.0 || alt > topAlt + 1000.0) {
    return vec4<f32>(0.0);
  }

  let r = length(enu.xy);
  if (r > outerR) {
    return vec4<f32>(0.0);
  }

  let hNorm = clamp((alt - baseAlt) / max(topAlt - baseAlt, 1000.0), 0.0, 1.0);
  // Logarithmic spiral rainbands + turbulent cauliflower eyewall towers.
  let spin = stamp.shearAndWind.z * stamp.upAndTime.w * 0.06;
  let theta = atan2(enu.y, enu.x);
  let logR = log(max(r / max(eyeR, 1000.0), 0.25));
  let warpAng = logR * 1.6 - spin * 0.4;
  let cw = cos(warpAng);
  let sw = sin(warpAng);
  let spiralXY = vec2<f32>(enu.x * cw - enu.y * sw, enu.x * sw + enu.y * cw);
  let nvdfEye = sampleCloudStormNvdf(
    vec3<f32>(spiralXY.x * 1.8e-5 + stamp.extra.y * 0.13, alt * 8.5e-5, spiralXY.y * 1.8e-5),
  );
  let turb = mix(
    stormBillowNoise(vec3<f32>(spiralXY.x, spiralXY.y, alt * 1.15), 1.6e-5),
    nvdfEye.r * 0.55 + nvdfEye.a * 0.45,
    0.58,
  );
  let detail = mix(
    stormBillowNoise(vec3<f32>(enu.x, enu.y, alt * 1.25), 5.6e-5),
    nvdfEye.g * 0.65 + nvdfEye.a * 0.35,
    0.55,
  );
  let towerFine = mix(
    1.0 - textureSampleLevel(
      cloudDetailTex,
      cloudNoiseSampler,
      vec3<f32>(enu.x, enu.y, alt * 1.0) * 9.0e-5,
      0.0,
    ).r,
    nvdfEye.g,
    0.52,
  );

  // Stadium Effect with asymmetric convective eyewall lobes (never a sterile circle!).
  let eyePerturb = (turb - 0.5) * 0.34 + (detail - 0.5) * 0.22 + (towerFine - 0.5) * 0.14;
  let slopedEyeR = eyeR * (0.74 + 0.58 * hNorm * hNorm + eyePerturb);
  let eyeCutout = smoothstep(slopedEyeR * 0.68, slopedEyeR * 1.14, r);
  if (eyeCutout <= 0.001) {
    let eyeClearWeight = 1.0 - smoothstep(slopedEyeR * 0.60, slopedEyeR * 0.94, r);
    return vec4<f32>(0.0, eyeClearWeight, 0.0, 0.0);
  }

  let spiralPhase2 = theta * 2.0 + logR * 5.2 - spin;
  let spiralPhase3 = theta * 3.0 + logR * 7.6 - spin * 1.25;
  let band2 = 0.5 + 0.5 * sin(spiralPhase2 + (turb - 0.5) * 2.8);
  let band3 = 0.5 + 0.5 * sin(spiralPhase3 + (detail - 0.5) * 2.2);
  let spiralBands = pow(clamp(band2 * 0.62 + band3 * 0.38, 0.0, 1.0), 1.3);

  // Dense billowing eyewall ring peaking immediately outside slopedEyeR.
  let eyewallDist = (r - slopedEyeR * 1.22) / max(eyeR * 0.78, 4000.0);
  let eyewallRing = exp(-eyewallDist * eyewallDist) * (0.68 + 0.52 * detail);

  let outerFade = 1.0 - smoothstep(outerR * 0.42, outerR, r);
  let cdoRadius = eyeR * 4.4;
  let cdoCap = smoothstep(0.52, 0.82, hNorm) * (1.0 - smoothstep(cdoRadius * 0.50, cdoRadius * 1.28, r))
    * (0.58 + 0.42 * turb);

  let localTopFrac = mix(0.56, 1.0, max(eyewallRing, cdoCap * 0.85)) + (detail - 0.5) * 0.14;
  let vertMask = smoothstep(0.0, 0.09, hNorm) * (1.0 - smoothstep(localTopFrac - 0.18, localTopFrac + 0.06, hNorm));

  let shape = max(eyewallRing * 1.22, max(spiralBands * outerFade * 0.96, cdoCap * 0.86));
  let carve = (1.0 - towerFine * 0.65 - detail * 0.35) * 0.28;
  let density = clamp((shape * vertMask * eyeCutout - carve) * 1.28 * stamp.northAndIntensity.w * stamp.extra.w, 0.0, 1.0);

  // Eyewall lightning flashes.
  var glow = 0.0;
  let flash = stamp.lightningAndFeatures.x;
  if (flash > 0.01 && eyewallRing > 0.15) {
    let boltPos = vec2<f32>(stamp.lightningAndFeatures.y, stamp.lightningAndFeatures.z);
    let dBolt = length(enu.xy - boltPos);
    glow = flash * exp(-dBolt / max(eyeR * 1.1, 8000.0)) * 3.2 * eyewallRing;
  }

  let overrideW = clamp(max(eyeCutout * outerFade * 0.95, 1.0 - eyeCutout), 0.0, 1.0);
  // Scale density down slightly near ground/eyewall so 3D billows sculpt cleanly without hard planes.
  let nearScale = mix(0.16, 0.36, smoothstep(25000.0, 150000.0, cloud.cameraGeodeticHeight));
  return vec4<f32>(density * nearScale, overrideW, glow, 0.0);
}

fn evaluateSecondaryStamp(
  enu: vec3<f32>,
  stamp: CloudStormStamp,
) -> vec4<f32> {
  let stype = stamp.eastAndType.w;
  let baseAlt = stamp.altitudes.x;
  let topAlt = stamp.altitudes.y;
  let alt = enu.z;
  if (alt < baseAlt - 400.0 || alt > topAlt + 500.0) {
    return vec4<f32>(0.0);
  }
  let hNorm = clamp((alt - baseAlt) / max(topAlt - baseAlt, 200.0), 0.0, 1.0);

  if (stype < STORM_PYROCUMULUS - 0.5) {
    // LENTICULAR: smooth stacked elliptical mountain-wave lens plates.
    let rx = max(stamp.centerRelAndRadius.w, 2000.0);
    let rz = max(stamp.altitudes.w, 1500.0);
    let rEllip = length(vec2<f32>(enu.x / rx, enu.y / rz));
    let plates = 0.5 + 0.5 * cos(hNorm * 3.14159 * 5.0);
    let lensR = 1.0 - 0.45 * abs(hNorm - 0.5) * 2.0;
    let body = (1.0 - smoothstep(lensR * 0.55, lensR, rEllip)) * smoothstep(0.2, 0.85, plates)
      * smoothstep(0.0, 0.15, hNorm) * smoothstep(1.0, 0.85, hNorm);
    return vec4<f32>(body * 0.34 * stamp.northAndIntensity.w, clamp(body, 0.0, 1.0), 0.0, 0.0);
  }

  if (stype < STORM_CONTRAIL - 0.5) {
    // PYROCUMULUS: buoyant smoke/condensation column + cap + warm ember base glow.
    let coreR = max(stamp.altitudes.w, 1200.0);
    let lean = stamp.shearAndWind.xy * (hNorm * hNorm * 0.65);
    let d = length(enu.xy - lean);
    let capSpread = mix(coreR, max(stamp.shearAndWind.w, coreR * 3.0), smoothstep(0.62, 0.95, hNorm));
    let turb = stormBillowNoise(vec3<f32>(enu.x, enu.y, alt - stamp.upAndTime.w * 28.0), 1.4e-4);
    let body = (1.0 - smoothstep(capSpread * 0.45, capSpread * (0.85 + 0.35 * turb), d))
      * smoothstep(0.0, 0.08, hNorm) * (1.0 - smoothstep(0.88, 1.0, hNorm));
    return vec4<f32>(body * 0.52 * stamp.northAndIntensity.w, clamp(body, 0.0, 1.0), 0.0, 0.0);
  }

  // CONTRAIL: elongated condensation tube along shear vector.
  let seg = stamp.shearAndWind.xy;
  let segLen = max(length(seg), 1000.0);
  let dir = seg / segLen;
  let proj = dot(enu.xy, dir);
  if (proj < -segLen * 0.5 || proj > segLen * 0.5) {
    return vec4<f32>(0.0);
  }
  let perp = length(enu.xy - dir * proj);
  let tubeR = max(stamp.altitudes.w, 80.0) * (1.0 + (proj / segLen + 0.5) * 1.4);
  let dz = abs(alt - stamp.altitudes.z);
  let tubeD = length(vec2<f32>(perp, dz)) / tubeR;
  let n = stormBillowNoise(vec3<f32>(enu.x, enu.y, alt), 6.0e-4);
  let body = (1.0 - smoothstep(0.35, 1.15, tubeD - (n - 0.5) * 0.35)) * (0.65 + 0.35 * n);
  return vec4<f32>(body * 0.28 * stamp.northAndIntensity.w, 0.0, 0.0, 0.0);
}

fn evaluateAllCloudStormStamps(
  worldPos: vec3<f32>,
) -> CloudStormStampSample {
  let count = min(cloudStormStamps.header.x, 32u);
  if (count == 0u) {
    return CloudStormStampSample(0.0, 0.0, 0.0, 0.0, 0.0, 0.0);
  }
  let camRel = worldPos - cloud.cameraPosition;
  var dAdd = 0.0;
  var dOver = 0.0;
  var overW = 0.0;
  var glow = 0.0;
  var rainShaft = 0.0;
  var supercellBaseDarken = 0.0;

  for (var i: u32 = 0u; i < count; i = i + 1u) {
    let st = cloudStormStamps.stamps[i];
    let stype = st.eastAndType.w;
    if (stype < 0.5 || abs(stype - STORM_TORNADO) < 0.5) {
      continue;
    }
    let rel = camRel - st.centerRelAndRadius.xyz;
    let boundR = st.centerRelAndRadius.w * 1.45 + 22000.0;
    if (dot(rel, rel) > boundR * boundR) {
      continue;
    }
    let enu = vec3<f32>(
      dot(rel, st.eastAndType.xyz),
      dot(rel, st.northAndIntensity.xyz),
      dot(rel, st.upAndTime.xyz),
    );
    var res = vec4<f32>(0.0);
    if (stype < STORM_HURRICANE - 0.5) {
      res = evaluateSupercellCbStamp(enu, st, length(camRel));
      let underAltW = 1.0 - smoothstep(st.altitudes.x + 1200.0, st.altitudes.z + 600.0, enu.z);
      supercellBaseDarken = max(supercellBaseDarken, res.y * underAltW);
    } else if (stype < STORM_TORNADO - 0.5) {
      res = evaluateHurricaneStamp(enu, st);
    } else {
      res = evaluateSecondaryStamp(enu, st);
    }
    dAdd = max(dAdd, res.x);
    if (res.y > overW) {
      overW = res.y;
      dOver = res.x;
    }
    glow = max(glow, res.z);
    rainShaft = max(rainShaft, res.w);
  }
  return CloudStormStampSample(dAdd, dOver, overW, glow, rainShaft, supercellBaseDarken);
}

// -----------------------------------------------------------------------------
// Dedicated Tight Local Tornado Sub-March ([tStampEnter, tStampExit], 28 steps)
// Ensures 40-400 m vortex funnels never tunnel through coarse cloud march steps!
// -----------------------------------------------------------------------------
fn marchTornadoVortices(
  rayOrigin: vec3<f32>,
  rayDir: vec3<f32>,
  sceneDepth: f32,
  marchSamplePhase: f32,
) -> DeckResult {
  var result: DeckResult;
  result.hazed = vec3<f32>(0.0);
  result.alpha = 0.0;
//>>ifdef CLOUD_MARCH_EMIT_RECONSTRUCTION
  result.frontDistance = -1.0;
  result.weightedDistanceSum = 0.0;
//>>endif

  // Fast exit when no tornado stamps are active (header.y bit 0 == 0).
  if ((cloudStormStamps.header.y & 1u) == 0u) {
    return result;
  }
  let count = min(cloudStormStamps.header.x, 32u);

  var maxDist = 80000.0;
//>>ifdef CLOUD_REVERSE_Z_DEPTH
  if (sceneDepth > 0.0) {
    let cameraForward = normalize(-cloud.inverseView[2].xyz);
    let safeNear = max(cloud.nearPlane, 1.0e-4);
    let safeFar = max(cloud.farPlane, safeNear + 1.0);
    let nearOverFar = safeNear / safeFar;
    let eyeDist = safeNear / max(nearOverFar + sceneDepth * (1.0 - nearOverFar), 1.0e-12);
    maxDist = min(maxDist, eyeDist / max(dot(rayDir, cameraForward), 1e-6));
  }
//>>else
  if (sceneDepth < 0.999999) {
    let cameraForward = normalize(-cloud.inverseView[2].xyz);
    let tSceneHit = logDepthToEyeDistance(sceneDepth, cloud.nearPlane, cloud.farPlane) /
      max(dot(rayDir, cameraForward), 1e-6);
    maxDist = min(maxDist, tSceneHit);
  }
//>>endif

  let sunDir = normalize(cloud.sunDirection);
  var transmittance = 1.0;
  var weightedColor = vec3<f32>(0.0);

  for (var i: u32 = 0u; i < count; i = i + 1u) {
    let st = cloudStormStamps.stamps[i];
    if (abs(st.eastAndType.w - STORM_TORNADO) > 0.5) {
      continue;
    }
    // Tight bounding sphere around the funnel + wall-cloud collar.
    let funnelTop = max(st.altitudes.y, 1600.0);
    let funnelMid = st.centerRelAndRadius.xyz + st.upAndTime.xyz * (funnelTop * 0.5);
    let boundR = max(st.centerRelAndRadius.w, funnelTop * 0.72);
    let oc = -funnelMid;
    let b = dot(oc, rayDir);
    let c = dot(oc, oc) - boundR * boundR;
    let disc = b * b - c;
    if (disc <= 0.0) {
      continue;
    }
    let halfChord = sqrt(disc);
    let tEnter = max(-b - halfChord, 0.0);
    let tExit = min(-b + halfChord, maxDist);
    if (tEnter >= tExit) {
      continue;
    }

    let steps = 28;
    let stepLen = (tExit - tEnter) / f32(steps);
    let wallAlt = max(st.altitudes.z, 900.0);
    let coreR = max(st.altitudes.w, 45.0);
    let spin = st.shearAndWind.z * st.upAndTime.w;
    let tMidWorld = rayOrigin + rayDir * (0.5 * (tEnter + tExit));
    let sunlight = cloudLocalSunlight(tMidWorld, sunDir);
    let daylight = cloudLocalDaylight(tMidWorld, sunDir);

    for (var s: i32 = 0; s < steps; s = s + 1) {
      if (transmittance < 0.02) {
        break;
      }
      let dist = tEnter + (f32(s) + clamp(marchSamplePhase, 0.1, 0.9)) * stepLen;
      let rel = rayDir * dist - st.centerRelAndRadius.xyz;
      let eastM = dot(rel, st.eastAndType.xyz);
      let northM = dot(rel, st.northAndIntensity.xyz);
      let altM = dot(rel, st.upAndTime.xyz);
      if (altM < -20.0 || altM > funnelTop + 350.0) {
        continue;
      }

      let hWall = clamp(altM / wallAlt, 0.0, 1.0);
      // Sinuous helical S-curve funnel centerline wobble.
      let swayX = sin(hWall * 3.8 + st.upAndTime.w * 0.85 + st.extra.y) * coreR * 0.55 * sin(hWall * 3.14159);
      let swayY = cos(hWall * 3.2 - st.upAndTime.w * 0.72 + st.extra.y) * coreR * 0.55 * sin(hWall * 3.14159);
      let dx = eastM - swayX - st.shearAndWind.x * hWall;
      let dy = northM - swayY - st.shearAndWind.y * hWall;
      let r = length(vec2<f32>(dx, dy));

      // Tapered funnel radius: narrow near ground, flared smoothly into wall cloud!
      let funnelR = coreR * (0.34 + 0.52 * hWall + 2.4 * pow(hWall, 3.6));
      let angle = atan2(dy, dx) + altM * 0.014 - spin;
      let swirlCoord = vec3<f32>(cos(angle) * r, sin(angle) * r, altM * 0.65 - st.upAndTime.w * 42.0);
      let swirlN = stormBillowNoise(swirlCoord, 0.0022);

      // Core condensation funnel (hollow-ish dense vortex wall).
      let funnelBody = (1.0 - smoothstep(funnelR * 0.65, funnelR * (1.08 + 0.35 * swirlN), r))
        * smoothstep(-10.0, 35.0, altM)
        * (1.0 - smoothstep(wallAlt * 0.92, wallAlt * 1.25, altM));

      // Swirling ground debris skirt (0 .. 240 m).
      let debrisR = coreR * (2.6 - 1.2 * smoothstep(0.0, 220.0, altM));
      let debrisMask = (1.0 - smoothstep(debrisR * 0.35, debrisR * (0.9 + 0.3 * swirlN), r))
        * smoothstep(-15.0, 18.0, altM)
        * (1.0 - smoothstep(90.0, 260.0, altM))
        * (0.55 + 0.45 * swirlN);

      // Rotating brooding wall-cloud collar above wallAlt.
      let collarR = max(st.centerRelAndRadius.w, coreR * 12.0);
      let collarMask = (1.0 - smoothstep(collarR * 0.32, collarR * (0.82 + 0.25 * swirlN), r))
        * smoothstep(wallAlt * 0.78, wallAlt * 1.05, altM)
        * (1.0 - smoothstep(funnelTop * 0.78, funnelTop + 200.0, altM));

      let sigma = clamp(
        (funnelBody * 0.0125 + debrisMask * 0.0085 + collarMask * 0.0022) * st.northAndIntensity.w,
        0.0,
        0.04,
      );
      if (sigma <= 1e-5) {
        continue;
      }

      let stepT = exp(-sigma * stepLen);
      let w = (1.0 - stepT) * transmittance;
      // Brooding dark blue-grey vortex wall with earthy brown-grey debris skirt and sunlit rim.
      let sunFace = clamp(dot(normalize(vec3<f32>(dx, dy, 10.0)), vec3<f32>(dot(sunDir, st.eastAndType.xyz), dot(sunDir, st.northAndIntensity.xyz), 0.35)) * 0.5 + 0.5, 0.0, 1.0);
      let funnelCol = mix(vec3<f32>(0.24, 0.27, 0.32), vec3<f32>(0.78, 0.80, 0.84), sunFace * 0.65 + 0.15 * swirlN);
      let debrisCol = vec3<f32>(0.34, 0.28, 0.22);
      let albedo = mix(funnelCol, debrisCol, clamp(debrisMask * 1.4, 0.0, 0.82));
      let lit = albedo * (sunlight * (0.32 + 0.68 * sunFace) * cloud.sunIntensity + cloud.skyAmbientColor * 0.55 * cloud.ambientIntensity * daylight);
      weightedColor += lit * w;
//>>ifdef CLOUD_MARCH_EMIT_RECONSTRUCTION
      if (result.frontDistance < 0.0) {
        result.frontDistance = dist;
      }
      result.weightedDistanceSum += w * dist;
//>>endif
      transmittance *= stepT;
    }
  }

  let opacity = clamp(1.0 - transmittance, 0.0, 0.99);
  if (opacity <= 0.001) {
    return result;
  }
  result.hazed = cloudToneMappedRadiance(weightedColor, opacity, cloud.exposure);
  result.alpha = opacity;
  return result;
}
//>>endif
