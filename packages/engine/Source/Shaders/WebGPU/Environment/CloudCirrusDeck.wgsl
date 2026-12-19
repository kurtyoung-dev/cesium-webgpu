// Dedicated High-Altitude Cirrus & Ice Cloud Deck (8.5 - 13.5 km).
// Evaluates 2 stratified ray taps across the upper troposphere shell with true
// local ENU jet-stream fallstreak shear (fibratus / uncinus) and strongly
// forward-peaked anisotropic ice-crystal scattering (g ~ 0.82 + subtle
// 22-degree solar ice halo). Sunlight & terminator hoist outside the taps to
// keep shader compile times and GPU cost minimal (< 0.2 ms/frame).

//>>ifdef CLOUD_TOROIDAL_CLIPMAP
fn cirrusIcePhase(cosTheta: f32) -> f32 {
  // Match CloudTypeProfile.js sourced ice phaseG = 0.74 + subtle 22-deg solar halo.
  let fwd = hgPhase(cosTheta, 0.74);
  let back = hgPhase(cosTheta, -0.25);
  // Subtle 22-degree hexagonal ice crystal halo at cos(22 deg) ~ 0.9272.
  let haloDelta = (cosTheta - 0.9272) / 0.042;
  let halo = exp(-haloDelta * haloDelta) * 0.28;
  return fwd * 0.72 + back * 0.28 + halo;
}

// Project the flow onto two overlapping longitude charts. Each chart
// fades out before its cut. In conformal latitude a constant compass
// heading has a constant perpendicular in these coordinates.
fn cirrusFlow(
  p: vec3<f32>, crossWind: vec2<f32>, shift: f32,
) -> vec3<f32> {
  let lon = atan2(p.y, p.x);
  let north = atanh(clamp(p.z, -0.995, 0.995));
  let across = crossWind.x * lon + crossWind.y * north + shift;
  let other = across - sign(lon) * 3.14159265 * crossWind.x;
  // Narrow the overlap as longitude circles shrink. The polar fade ends
  // at radius 0.2, so each active chart is fully off before its cut.
  let overlap = clamp(0.75 * length(p.xy), 0.15, 0.38);
  return vec3<f32>(across, other, smoothstep(-overlap, overlap, p.x));
}

fn sampleCirrusDensityAt(
  worldPos: vec3<f32>,
  heightFrac: f32,
  basis: CloudEnuBasis,
  jetDir: vec2<f32>,
  crossDir: vec2<f32>,
  adv: f32,
  distLod: f32,
) -> f32 {
  // Advect the local field and the distant strands on the same sphere.
  let unitDir = normalize(worldPos);
  let orbitalCirrusScale = smoothstep(30000.0, 80000.0, cloud.cameraGeodeticHeight);
  var synopticCirrusCov = cloudClipmap.cirrusParams.x;
  var hasTriUpperJet = false;
  var upperJetVec2 = jetDir;
//>>ifdef CLOUD_REALIZED_PREVIEW
//>>else
  if (cloud.weatherMapEnabled > 0.5) {
    let wuv = worldToWeatherUV(worldPos);
    let ws = textureSampleLevel(weatherTex, weatherSampler, wuv, 0, 0.0);
    var apronBoost = 0.0;
//>>ifdef CLOUD_WEATHER_VERTICAL
//>>else
//>>ifdef CLOUD_WEATHER_POPULATIONS
//>>else
    let cirLayers = textureNumLayers(weatherTex);
    if (cloud.weatherMapEnabled > 1.5 && cirLayers >= 3u) {
      let w2c = textureSampleLevel(weatherTex, weatherSampler, wuv, 2, 0.0);
      apronBoost = w2c.a;
      let u2 = (w2c.rg - vec2<f32>(0.5)) * 2.083;
      let u2Len = length(u2);
      if (u2Len > 0.08) {
        upperJetVec2 = u2 / u2Len;
      }
      hasTriUpperJet = true;
    }
    if (cloud.weatherMapEnabled > 1.5 && cirLayers == 2u) {
      apronBoost = textureSampleLevel(weatherTex, weatherSampler, wuv, 1, 0.0).a;
    }
//>>endif
//>>endif
    // Fast orbital early-exit BEFORE any 3D noise fetch: keep clear ocean basins
    // & continents 100% haze-free and save ~75% of orbital cirrus texture bandwidth.
    if (orbitalCirrusScale > 0.5 && ws.r < 0.14 && apronBoost < 0.08) {
      return 0.0;
    }
    let warmShield = smoothstep(0.015, 0.085, ws.b) * (1.0 - smoothstep(0.16, 0.58, ws.g)) * ws.r;
    let frontAnvil = smoothstep(0.32, 0.80, ws.r);
    let outflowEdge = smoothstep(0.14, 0.42, ws.r) * (1.0 - smoothstep(0.58, 0.90, ws.r));
    let lowAltMod = clamp(0.72 + warmShield * 0.85 + frontAnvil * 0.45, 0.62, 1.38);
    // From orbit, confine synoptic cirrus strictly to cyclone outflow aprons,
    // warm-front shields & frontal anvils so clear oceans stay deep navy.
    let orbitSynopticGate = clamp(
      max(
        smoothstep(0.14, 0.34, ws.r) * (warmShield * 1.45 + outflowEdge * 1.15 + frontAnvil * 0.38),
        smoothstep(0.10, 0.68, apronBoost) * 1.45,
      ),
      0.0,
      1.65,
    );
    let synopticMod = mix(lowAltMod, orbitSynopticGate, orbitalCirrusScale);
    synopticCirrusCov = clamp(synopticCirrusCov * synopticMod, 0.0, 0.92);
    if (synopticCirrusCov <= 0.025) {
      return 0.0;
    }
  }
//>>endif

  let jetDir3D = normalize(basis.east * jetDir.x + basis.north * jetDir.y);
  let crossDir3D = normalize(basis.east * crossDir.x + basis.north * crossDir.y);
  let advRad = adv * (1.0 / 6388000.0);
  let uAdv = normalize(unitDir - jetDir3D * advRad);

  // Broad sweeping macro envelope & organic domain warp (~220-350 km jet bands).
  let macroCoord = uAdv * 22.0 + vec3<f32>(0.13, 0.29, 0.41);
  let macroSample = textureSampleLevel(
    cloudShapeTex,
    cloudNoiseSampler,
    macroCoord,
    clamp(distLod * 0.65, 0.5, 4.0),
  );
  let macroEnv = macroSample.r;
  let warp3D = (
    basis.east * (macroSample.g - 0.5) +
    basis.north * (macroSample.b - 0.5)
  ) * 0.0085;

  // Upper ice crystals lead the falling tails downwind.
  let shear3D =
    -jetDir3D * ((1.0 - heightFrac) * 0.0014) +
    crossDir3D * ((heightFrac - 0.5) * 0.00055);
  let belt = min(dot(unitDir.xy, unitDir.xy), dot(uAdv.xy, uAdv.xy));
  let distant = orbitalCirrusScale * smoothstep(0.04, 0.18, belt);
  var streakCore = 0.0;
  var fineFibers = 0.0;
  if (distant < 1.0) {
    let fineFreq = 145.0;
    let pFine = (uAdv + warp3D + shear3D) * fineFreq;

    let licStep = jetDir3D * 0.052 + crossDir3D * ((macroSample.g - 0.5) * 0.018);
    let licLod = clamp(distLod * 0.42, 0.0, 2.0);
    let s0 = textureSampleLevel(cloudShapeTex, cloudNoiseSampler, pFine - licStep * 1.5, licLod);
    let s1 = textureSampleLevel(cloudShapeTex, cloudNoiseSampler, pFine - licStep * 0.5, licLod);
    let s2 = textureSampleLevel(cloudShapeTex, cloudNoiseSampler, pFine + licStep * 0.5, licLod);
    let s3 = textureSampleLevel(cloudShapeTex, cloudNoiseSampler, pFine + licStep * 1.5, licLod);

    streakCore = s0.r * 0.20 + s1.r * 0.30 + s2.r * 0.30 + s3.r * 0.20;
    fineFibers = (s1.g * 0.55 + s2.g * 0.45) * 0.65 + (s1.b * 0.5 + s2.b * 0.5) * 0.35;
  }
  if (distant > 0.0) {
    if (hasTriUpperJet) {
      // Local-ENU 250 hPa feathery 4-tap curved upper-jet cirrus outflow.
      let upperDir3D = normalize(basis.east * upperJetVec2.x + basis.north * upperJetVec2.y);
      let upperCross3D = normalize(cross(unitDir, upperDir3D));
      let pUpp = (uAdv + warp3D * 0.85 + shear3D) * 64.0;
      let licUpp = upperDir3D * 0.115 + upperCross3D * ((macroSample.g - 0.5) * 0.022);
      let uppLod = clamp(distLod * 0.34 + 0.62, 0.62, 2.2);
      let u0 = textureSampleLevel(cloudShapeTex, cloudNoiseSampler, pUpp - licUpp * 1.5, uppLod);
      let u1 = textureSampleLevel(cloudShapeTex, cloudNoiseSampler, pUpp - licUpp * 0.5, uppLod);
      let u2 = textureSampleLevel(cloudShapeTex, cloudNoiseSampler, pUpp + licUpp * 0.5, uppLod);
      let u3 = textureSampleLevel(cloudShapeTex, cloudNoiseSampler, pUpp + licUpp * 1.5, uppLod);
      let bodyRaw = u0.r * 0.20 + u1.r * 0.30 + u2.r * 0.30 + u3.r * 0.20;
      let fineRaw = (u0.g * 0.20 + u1.g * 0.30 + u2.g * 0.30 + u3.g * 0.20) * 0.62 +
        (u0.b * 0.20 + u1.b * 0.30 + u2.b * 0.30 + u3.b * 0.20) * 0.38;
      streakCore = mix(streakCore, bodyRaw, distant);
      fineFibers = mix(fineFibers, fineRaw, distant);
    }
    if (!hasTriUpperJet) {
      // Dual longitude-chart cirrusFlow fallback when 3-layer synoptic upper jet is off.
      let shearCross = (heightFrac - 0.5) * 0.00055 + (macroSample.g - 0.5) * 0.0085;
      let flow = cirrusFlow(uAdv, crossDir, shearCross);
      let pAlong = uAdv + warp3D + shear3D;
      let alongX = pAlong.x * 5.8;
      let alongY = (pAlong.y + pAlong.z) * 5.8;
      let cA = vec3<f32>(alongX, alongY, flow.x * 16.5);
      let cB = vec3<f32>(alongX, alongY, flow.y * 16.5);
      let shortShift = vec3<f32>(0.035, 0.035, 0.0);
      let orbLod = clamp(distLod * 0.32 + 0.85, 0.85, 2.2);
      let a0 = textureSampleLevel(cloudShapeTex, cloudNoiseSampler, cA - shortShift, orbLod);
      let a1 = textureSampleLevel(cloudShapeTex, cloudNoiseSampler, cA + shortShift, orbLod);
      let b0 = textureSampleLevel(cloudShapeTex, cloudNoiseSampler, cB - shortShift, orbLod);
      let b1 = textureSampleLevel(cloudShapeTex, cloudNoiseSampler, cB + shortShift, orbLod);
      let bodyA = a0.r * 0.50 + a1.r * 0.50;
      let bodyB = b0.r * 0.50 + b1.r * 0.50;
      let fineA = (a0.g * 0.50 + a1.g * 0.50) * 0.58 + (a0.b * 0.50 + a1.b * 0.50) * 0.42;
      let fineB = (b0.g * 0.50 + b1.g * 0.50) * 0.58 + (b0.b * 0.50 + b1.b * 0.50) * 0.42;
      streakCore = mix(streakCore, mix(bodyB, bodyA, flow.z), distant);
      fineFibers = mix(fineFibers, mix(fineB, fineA, flow.z), distant);
    }
  }
  // Standardize macro and LIC moments around cloudShapeTex.r's true baked
  // distribution (mean 0.431, sigma ~0.090 / ~0.062 after LIC) so silky wisps
  // span [0..1] cleanly with clear ocean/sky between mares'-tail bands.
  let zMacro = (macroEnv - 0.431) * (1.0 / 0.090);
  let zStreak = (streakCore - 0.431) * (1.0 / 0.062);
  let zFiber = (fineFibers - 0.44) * (1.0 / 0.11);
  let fiberWeight = 0.24;
  let shoulder = select(0.24, 0.42, hasTriUpperJet);
  let combinedRaw = 0.46 + (zMacro * 0.40 + zStreak * 0.58 + zFiber * fiberWeight) * 0.27;
  let thresh = 1.0 - clamp(synopticCirrusCov * 0.88, 0.04, 0.88);
  let baseGated = smoothstep(thresh, min(thresh + 0.24, 1.0), clamp(combinedRaw, 0.0, 1.0));
  var gatedRaw = baseGated;
  if (hasTriUpperJet && orbitalCirrusScale > 0.0) {
    let orbGated = smoothstep(thresh, thresh + shoulder, combinedRaw) * smoothstep(0.025, 0.18, synopticCirrusCov);
    gatedRaw = mix(baseGated, orbGated, orbitalCirrusScale);
  }
  let uFib = (zFiber * 0.62 + zStreak * 0.38) * 0.55;
  let fiberMod = 0.54 + 0.46 * (0.5 + 0.5 * (uFib / (1.0 + abs(uFib))));
  let gated = gatedRaw * mix(1.0, fiberMod, orbitalCirrusScale * smoothstep(0.35, 0.95, gatedRaw));
  let vertEnv = smoothstep(0.0, 0.25, heightFrac) * (1.0 - smoothstep(0.35, 1.0, heightFrac));
  let orbitFeatheryBoost = mix(1.0, 1.48, orbitalCirrusScale);
  return gated * vertEnv * cloudClipmap.cirrusParams.y * orbitFeatheryBoost;
}

fn marchCirrusDeck(
  rayOrigin: vec3<f32>,
  rayDir: vec3<f32>,
  sceneDepth: f32,
  centerHigh: vec3<f32>,
  centerLow: vec3<f32>,
  marchSamplePhase: f32,
) -> DeckResult {
  var result: DeckResult;
  result.hazed = vec3<f32>(0.0);
  result.alpha = 0.0;
//>>ifdef CLOUD_MARCH_EMIT_RECONSTRUCTION
  result.frontDistance = -1.0;
  result.weightedDistanceSum = 0.0;
//>>endif

  if (cloudClipmap.cirrusParams.x <= 0.005 || cloudClipmap.cirrusParams.y <= 0.001) {
    return result;
  }

  let deckBottom = cloudClipmap.cirrusParams.z;
  let deckTop = max(cloudClipmap.cirrusParams.w, deckBottom + 800.0);
  let tInner = rayEllipsoidIntersectRTE(rayDir, centerHigh, centerLow, cloudShellAxes(deckBottom));
  let tOuter = rayEllipsoidIntersectRTE(rayDir, centerHigh, centerLow, cloudShellAxes(deckTop));
  if (tOuter.x < 0.0 && tOuter.y < 0.0) {
    return result;
  }

  let cameraAltitude = cloud.cameraGeodeticHeight;
  var tStart: f32;
  var tEnd: f32;
  if (cameraAltitude < deckBottom) {
    tStart = max(tInner.y, 0.0);
    tEnd = tOuter.y;
  } else if (cameraAltitude > deckTop) {
    tStart = max(tOuter.x, 0.0);
    tEnd = select(tOuter.y, min(tOuter.y, tInner.x), tInner.x > tStart);
  } else {
    tStart = 0.0;
    tEnd = select(tOuter.y, min(tOuter.y, tInner.x), tInner.x > 0.0);
  }

//>>ifdef CLOUD_REVERSE_Z_DEPTH
  if (sceneDepth > 0.0) {
    let cameraForward = normalize(-cloud.inverseView[2].xyz);
    let safeNear = max(cloud.nearPlane, 1.0e-4);
    let safeFar = max(cloud.farPlane, safeNear + 1.0);
    let nearOverFar = safeNear / safeFar;
    let eyeDist = safeNear / max(nearOverFar + sceneDepth * (1.0 - nearOverFar), 1.0e-12);
    tEnd = min(tEnd, eyeDist / max(dot(rayDir, cameraForward), 1e-6));
  }
//>>else
  if (sceneDepth < 0.999999) {
    let cameraForward = normalize(-cloud.inverseView[2].xyz);
    let tSceneHit = logDepthToEyeDistance(sceneDepth, cloud.nearPlane, cloud.farPlane) /
      max(dot(rayDir, cameraForward), 1e-6);
    tEnd = min(tEnd, tSceneHit);
  }
//>>endif

  tEnd = min(tEnd, tStart + 240000.0);
  if (tStart >= tEnd || tEnd <= 0.0) {
    return result;
  }

  // Hoist ENU basis, jet-stream vectors, and solar twilight terms once per pixel.
  let tMid = 0.5 * (tStart + tEnd);
  let midPos = rayOrigin + rayDir * tMid;
  let basis = cloudEnuBasis(midPos);
  let wRaw = vec2<f32>(cloud.windDirection.x, cloud.windDirection.y);
  let wBase = wRaw / max(length(wRaw), 1e-4);
  // Keep jetDir spatially constant into cirrusFlow() — feeding a spatially rotating
  // vortex vector into global lon/lat conformal coordinates creates radial pinwheel spokes.
  let jetDir = vec2<f32>(wBase.x * 0.95 - wBase.y * 0.31, wBase.x * 0.31 + wBase.y * 0.95);
  let crossDir = vec2<f32>(-jetDir.y, jetDir.x);
  let adv = max(cloud.windSpeed, 12.0) * 1.65 * cloud.time;

  let sunDir = normalize(cloud.sunDirection);
  let phase = cirrusIcePhase(dot(rayDir, sunDir));
  let sunlight = cloudLocalSunlight(midPos, sunDir);
  let daylight = cloudLocalDaylight(midPos, sunDir);
  let sunElev = dot(basis.up, sunDir);
  let twilightCatch = smoothstep(-0.08, 0.12, sunElev);
  let iceColor = mix(vec3<f32>(0.93, 0.96, 1.0), vec3<f32>(1.0, 0.78, 0.62), smoothstep(0.18, -0.02, sunElev));
  let cirrusNightW =
    (1.0 - smoothstep(-0.08, 0.02, sunElev)) *
    smoothstep(30000.0, 80000.0, cloud.cameraGeodeticHeight) *
    clamp(cloud.ambientIntensity / 1.5, 0.0, 1.0);
  let cirrusNocturnalGlow = vec3<f32>(0.024, 0.042, 0.082) * cirrusNightW;
  let orbCirrusScale = smoothstep(30000.0, 80000.0, cameraAltitude);
  let rawCirrusLit = iceColor * sunlight * (mix(2.40, 1.45, orbCirrusScale) + phase * mix(3.80, 1.85, orbCirrusScale)) * cloud.sunIntensity * twilightCatch
    + mix(cloud.groundAmbientColor, cloud.skyAmbientColor, 0.76) * cloud.ambientIntensity * mix(1.15, 0.65, orbCirrusScale) * daylight
    + cirrusNocturnalGlow;
  let sampleLit = mix(rawCirrusLit, rawCirrusLit / (vec3<f32>(1.0) + max(rawCirrusLit, vec3<f32>(0.0)) * 0.055), orbCirrusScale);

  let cirrusLod = clamp(log2(max(tMid * 4.2e-5, 1.0)), 0.5, 5.0);
  // A fraction of the whole slant path can move a tap kilometres along a
  // grazing ray. Limit the dither to one fine ice texture texel at most.
  let texelM = 6388000.0 / (145.0 * f32(textureDimensions(cloudShapeTex, 0).x));
  let jitterM = (marchSamplePhase - 0.5) * min((tEnd - tStart) * 0.22, texelM);
  var ice = 0.0;
  if (orbCirrusScale > 0.85) {
    // From orbit, 1 stratified mid-deck tap has zero visible vertical parallax
    // across a 2 km ice layer and cuts orbital cirrus bandwidth in half.
    ice = sampleCirrusDensityAt(midPos, 0.52, basis, jetDir, crossDir, adv, cirrusLod);
  } else {
    let p0 = rayOrigin + rayDir * (mix(tStart, tEnd, 0.30) + jitterM);
    let p1 = rayOrigin + rayDir * (mix(tStart, tEnd, 0.72) + jitterM);
    ice = (
      sampleCirrusDensityAt(p0, 0.35, basis, jetDir, crossDir, adv, cirrusLod) +
      sampleCirrusDensityAt(p1, 0.72, basis, jetDir, crossDir, adv, cirrusLod)
    ) * 0.5;
  }
  if (ice <= 1e-7) {
    return result;
  }

  let pathLen = min(tEnd - tStart, 36000.0);
  // Treat density as vertical optical depth. A grazing ray traverses
  // several layer thicknesses. Roll off smoothly so variation in the ice
  // survives along the slant path instead of hitting a flat opacity cap.
  let slantDepth = ice * pathLen / (deckTop - deckBottom);
  let tau = 0.88 * slantDepth / (0.88 + slantDepth);
  let opacity = 1.0 - exp(-tau);
  let cosInc = abs(dot(rayDir, basis.up));
  let orbitalCirrus = smoothstep(30000.0, 80000.0, cameraAltitude);
  let lowAltRangeFade = 1.0 - smoothstep(140000.0, 320000.0, tStart);
  let limbFade = smoothstep(0.04, 0.18, cosInc);
  let horizonFade = limbFade * mix(lowAltRangeFade, 1.0, orbitalCirrus);
  let mapped = cloudToneMappedRadiance(sampleLit * opacity, opacity, cloud.exposure);
  result.hazed = mapped;
  result.alpha = opacity * horizonFade;
//>>ifdef CLOUD_MARCH_EMIT_RECONSTRUCTION
  result.frontDistance = tMid;
  result.weightedDistanceSum = result.alpha * tMid;
//>>endif
  return result;
}
//>>endif
