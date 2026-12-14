// Dedicated High-Altitude Cirrus & Ice Cloud Deck (8.5 - 13.5 km).
// Evaluates 2 stratified ray taps across the upper troposphere shell with true
// local ENU jet-stream fallstreak shear (fibratus / uncinus) and strongly
// forward-peaked anisotropic ice-crystal scattering (g ~ 0.82 + subtle
// 22-degree solar ice halo). Sunlight & terminator hoist outside the taps to
// keep shader compile times and GPU cost minimal (< 0.2 ms/frame).

//>>ifdef CLOUD_TOROIDAL_CLIPMAP
fn cirrusIcePhase(cosTheta: f32) -> f32 {
  let fwd = hgPhase(cosTheta, 0.82);
  let back = hgPhase(cosTheta, -0.25);
  // Subtle 22-degree hexagonal ice crystal halo at cos(22 deg) ~ 0.9272.
  let haloDelta = (cosTheta - 0.9272) / 0.042;
  let halo = exp(-haloDelta * haloDelta) * 0.28;
  return fwd * 0.72 + back * 0.28 + halo;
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
  // Seam-free 3D unit-sphere directional LIC along the local ENU jet-stream
  // vector (zero antimeridian cliff, zero polar pinch, zero dot(pos, east)==0
  // degeneracy). Advects along the sphere so cirrus flows smoothly at any altitude.
  let unitDir = normalize(worldPos);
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
    clamp(distLod * 0.65, 0.0, 4.0),
  );
  let macroEnv = macroSample.r;
  let warp3D = (
    basis.east * (macroSample.g - 0.5) +
    basis.north * (macroSample.b - 0.5)
  ) * 0.0085;

  // Fallstreak vertical shear (uncinus hooks: upper ice crystals lead lower
  // virga tails downwind with slight cross-jet hook curvature). Scale fine
  // frequency cleanly for orbital synoptic veils vs low-altitude mares'-tails.
  let orbitalCirrusScale = smoothstep(30000.0, 80000.0, cloud.cameraGeodeticHeight);
  let shear3D =
    -jetDir3D * ((1.0 - heightFrac) * 0.0014) +
    crossDir3D * ((heightFrac - 0.5) * 0.00055);
  let fineFreq = mix(145.0, 58.0, orbitalCirrusScale);
  let pFine = (uAdv + warp3D + shear3D) * fineFreq;

  // 4-tap directional Line Integral Convolution (LIC) along jetDir3D stretches
  // 3D Perlin-Worley puffs into continuous silky mares'-tail ice filaments.
  // Tight step (0.052) eliminates 4-tap comb echo; cap mip LOD <= 2.0.
  let licStep = jetDir3D * 0.052 + crossDir3D * ((macroSample.g - 0.5) * 0.018);
  let licLod = clamp(distLod * 0.42, 0.0, 2.0);
  let s0 = textureSampleLevel(cloudShapeTex, cloudNoiseSampler, pFine - licStep * 1.5, licLod);
  let s1 = textureSampleLevel(cloudShapeTex, cloudNoiseSampler, pFine - licStep * 0.5, licLod);
  let s2 = textureSampleLevel(cloudShapeTex, cloudNoiseSampler, pFine + licStep * 0.5, licLod);
  let s3 = textureSampleLevel(cloudShapeTex, cloudNoiseSampler, pFine + licStep * 1.5, licLod);

  let streakCore = s0.r * 0.20 + s1.r * 0.30 + s2.r * 0.30 + s3.r * 0.20;
  let fineFibers = (s1.g * 0.55 + s2.g * 0.45) * 0.65 + (s1.b * 0.5 + s2.b * 0.5) * 0.35;
  // Standardize macro and 4-tap LIC moments around cloudShapeTex.r's true baked
  // distribution (mean 0.431, sigma ~0.090 / ~0.062 after LIC) so silky wisps
  // span [0..1] cleanly with clear cobalt sky between mares'-tail bands.
  let zMacro = (macroEnv - 0.431) * (1.0 / 0.090);
  let zStreak = (streakCore - 0.431) * (1.0 / 0.062);
  let zFiber = (fineFibers - 0.44) * (1.0 / 0.11);
  let combined = clamp(0.48 + (zMacro * 0.42 + zStreak * 0.58 + zFiber * 0.24) * 0.27, 0.0, 1.0);
  var synopticCirrusCov = cloudClipmap.cirrusParams.x;
//>>ifdef CLOUD_REALIZED_PREVIEW
//>>else
  // Align upper-troposphere cirrus veils with warm-front shields & prefrontal
  // jet outflow while keeping subtle wispy mares'-tails over open warm sectors.
  if (cloud.weatherMapEnabled > 0.5) {
    let wuv = worldToWeatherUV(worldPos);
    let ws = textureSampleLevel(weatherTex, weatherSampler, wuv, 0, 0.0);
    let warmShield = smoothstep(0.015, 0.09, ws.b) * smoothstep(0.55, 0.16, ws.g) * ws.r;
    let frontAnvil = smoothstep(0.35, 0.85, ws.r);
    let synopticMod = clamp(0.72 + warmShield * 0.85 + frontAnvil * 0.45, 0.62, 1.38);
    synopticCirrusCov = clamp(synopticCirrusCov * synopticMod, 0.04, 0.94);
  }
//>>endif
  let thresh = 1.0 - clamp(synopticCirrusCov * 0.92, 0.04, 0.92);
  let gated = smoothstep(thresh, min(thresh + 0.24, 1.0), combined);
  let vertEnv = smoothstep(0.0, 0.25, heightFrac) * smoothstep(1.0, 0.35, heightFrac);
  return gated * vertEnv * cloudClipmap.cirrusParams.y * 0.00215;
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
  let sampleLit = iceColor * sunlight * (2.40 + phase * 3.80) * cloud.sunIntensity * twilightCatch
    + mix(cloud.groundAmbientColor, cloud.skyAmbientColor, 0.76) * cloud.ambientIntensity * 1.15 * daylight
    + cirrusNocturnalGlow;

  let cirrusLod = clamp(log2(max(tMid * 4.2e-5, 1.0)), 0.5, 5.0);
  let jitter = (clamp(marchSamplePhase, 0.15, 0.85) - 0.5) * 0.22;
  let p0 = rayOrigin + rayDir * mix(tStart, tEnd, 0.30 + jitter);
  let p1 = rayOrigin + rayDir * mix(tStart, tEnd, 0.72 + jitter);
  let sigma = (
    sampleCirrusDensityAt(p0, 0.35, basis, jetDir, crossDir, adv, cirrusLod) +
    sampleCirrusDensityAt(p1, 0.72, basis, jetDir, crossDir, adv, cirrusLod)
  ) * 0.5;
  if (sigma <= 1e-7) {
    return result;
  }

  let pathLen = min(tEnd - tStart, 36000.0);
  let tau = min(sigma * pathLen, 0.88);
  let opacity = clamp(1.0 - exp(-tau), 0.0, 0.72);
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
