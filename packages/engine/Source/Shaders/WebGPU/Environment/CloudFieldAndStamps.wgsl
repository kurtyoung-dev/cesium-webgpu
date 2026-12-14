// Unified cloud field morphology, vertical height gradients, weather channels,
// and Wave 4/5 extension seams (3-Ring Toroidal Clipmap + Nubis3 Storm Stamps).
// All directional morphology (fibrous streaks, mammatus, lenticularis,
// asperitas, Kelvin-Helmholtz billows, arcus, virga) projects onto true local
// ENU via `cloudProjectEnuCoord` from CloudGeometryENU.wgsl.

// Per-genus vertical density gradient: SLAB (0), BILLOWY (1), TOWERING_ANVIL (2).
fn heightGradientFor(h: f32, shape: f32, anvil: f32) -> f32 {
  if (shape < 0.5) {
    return smoothstep(0.0, 0.08, h) * smoothstep(1.0, 0.92, h);
  } else if (shape < 1.5) {
    return smoothstep(0.0, 0.15, h) * smoothstep(1.0, 0.7, h);
  }
  let base = smoothstep(0.0, 0.12, h);
  let anvilTop = smoothstep(1.0, mix(0.85, 0.6, clamp(anvil, 0.0, 1.0)), h);
  return base * anvilTop;
}

// Per-genus fibrous (ice-crystal) morphology in local ENU tangent coordinates.
//>>ifdef CLOUD_MORPHOLOGY_BASE_ONLY
fn genusFibreFactor(sp: vec3<f32>, h: f32) -> f32 {
  return 1.0;
}
//>>else
fn genusFibreFactor(sp: vec3<f32>, h: f32) -> f32 {
  let strength = clamp(cloud.genusFibreStrength, 0.0, 1.0);
  if (strength <= 0.0) {
    return 1.0;
  }
  let enu = cloudProjectEnuCoord(sp, cloud.cameraPosition);
  let windH = vec2<f32>(cloud.windDirection.x, cloud.windDirection.y);
  let wlen = length(windH);
  let windDir = select(vec2<f32>(1.0, 0.0), windH / max(wlen, 1e-5), wlen > 1e-5);
  let crossDir = vec2<f32>(-windDir.y, windDir.x);
  let horiz = enu.xy;
  let along = dot(horiz, windDir) - (1.0 - h) * cloud.genusFibreShear;
  let acr = dot(horiz, crossDir);
  let aspect = max(cloud.genusFibreAnisotropy, 1.0);
  let fibP = vec3<f32>(along / aspect, enu.z * 0.35, acr) * 3.0;
  let streak = worleyF1(fibP);
  let carve = smoothstep(0.12, 0.72, streak) * strength;
  return clamp(1.0 - carve, 0.0, 1.0);
}
//>>endif

const GENUS_BASE_FIELD_MEAN: f32 = 0.484375;
const GENUS_BASE_VARIANCE_BUDGET: f32 = 0.55;
const GENUS_BASE_VARIANCE_DOWN_WEIGHT: f32 = 0.25;
const GENUS_EROSION_COMPENSATION: f32 = 0.6;

fn applyGenusBaseVarianceBudget(
  gatedDensity: f32,
  coverageThreshold: f32,
) -> f32 {
  let strength = clamp(cloud.genusFibreStrength, 0.0, 1.0);
  if (strength <= 0.0) {
    return gatedDensity;
  }
  let aspect = max(cloud.genusFibreAnisotropy, 1.0);
  let directionality = 1.0 - 1.0 / aspect;
  let budgetWeight = clamp(
    GENUS_BASE_VARIANCE_BUDGET * strength * directionality,
    0.0,
    1.0,
  );
  if (budgetWeight <= 0.0) {
    return gatedDensity;
  }
  let pivot = cloudCoverageGate(
    GENUS_BASE_FIELD_MEAN,
    coverageThreshold,
  );
  let weight = select(
    budgetWeight,
    budgetWeight * GENUS_BASE_VARIANCE_DOWN_WEIGHT,
    pivot < gatedDensity,
  );
  return gatedDensity + (pivot - gatedDensity) * weight;
}

fn genusErosionDepthScale() -> f32 {
  let strength = clamp(cloud.genusFibreStrength, 0.0, 1.0);
  if (strength <= 0.0) {
    return 1.0;
  }
  return 1.0 - GENUS_EROSION_COMPENSATION * strength;
}

fn genusErosionHeightWeight(h: f32) -> f32 {
  let fibre = clamp(cloud.genusFibreStrength, 0.0, 1.0);
  if (fibre <= 0.0) {
    return 1.0 - h;
  }
  return mix(1.0 - h, 1.0, fibre);
}

const GENUS_PHASE_G_LIMIT: f32 = 0.95;
fn genusForwardG() -> f32 {
  if (cloud.genusPhaseDelta == 0.0) {
    return cloud.phaseG1;
  }
  return clamp(
    cloud.phaseG1 + cloud.genusPhaseDelta,
    -GENUS_PHASE_G_LIMIT,
    GENUS_PHASE_G_LIMIT,
  );
}

// Pendulous mammatus pouches on cloud undersides in true local ENU.
//>>ifdef CLOUD_MORPHOLOGY_BASE_ONLY
fn mammatusFactor(sp: vec3<f32>, h: f32) -> f32 {
  return 1.0;
}
//>>else
fn mammatusFactor(sp: vec3<f32>, h: f32) -> f32 {
  if (cloud.mammatusStrength <= 0.0) {
    return 1.0;
  }
  let depth = max(cloud.mammatusDepth, 1e-3);
  let band = 1.0 - smoothstep(0.0, depth, h);
  if (band <= 0.0) {
    return 1.0;
  }
  let enu = cloudProjectEnuCoord(sp, cloud.cameraPosition);
  let lobeP = vec3<f32>(enu.x, enu.z * 0.25, enu.y) * (8.0 * max(cloud.mammatusScale, 1e-3));
  let cellDist = worleyF1(lobeP);
  let carve = smoothstep(0.15, 1.0, cellDist) * band * cloud.mammatusStrength;
  return clamp(1.0 - carve, 0.0, 1.0);
}
//>>endif

// Species shaping (mode 1 LENTICULARIS, mode 2 FIBRATUS/UNCINUS) in local ENU.
//>>ifdef CLOUD_MORPHOLOGY_BASE_ONLY
fn speciesFactor(sp: vec3<f32>, h: f32) -> f32 {
  return 1.0;
}
//>>else
fn speciesFactor(sp: vec3<f32>, h: f32) -> f32 {
  if (cloud.speciesMode < 0.5 || cloud.speciesStrength <= 0.0) {
    return 1.0;
  }
  let strength = clamp(cloud.speciesStrength, 0.0, 1.0);
  let scale = max(cloud.speciesScale, 1e-3);
  let enu = cloudProjectEnuCoord(sp, cloud.cameraPosition);
  let windH = vec2<f32>(cloud.windDirection.x, cloud.windDirection.y);
  let wlen = length(windH);
  let windDir = select(vec2<f32>(1.0, 0.0), windH / max(wlen, 1e-5), wlen > 1e-5);
  let crossDir = vec2<f32>(-windDir.y, windDir.x);
  let horiz = enu.xy;
  let along = dot(horiz, windDir);
  let acr = dot(horiz, crossDir);

  if (cloud.speciesMode < 1.5) {
    let stack = 0.5 + 0.5 * cos(h * PI * (1.0 + 3.0 * scale));
    let cell = fract(along * 0.15 * scale + 0.5) - 0.5;
    let lensBody = 1.0 - smoothstep(0.2, 0.5, abs(cell));
    let lens = mix(1.0, stack * lensBody, strength);
    return clamp(lens, 0.0, 1.0);
  }

  let hook = (h - 0.5) * cloud.speciesParam;
  let fibP = vec3<f32>((along + hook) * 0.1, enu.z * 0.4, acr) * (4.0 * scale);
  let streak = worleyF1(fibP);
  let wisp = smoothstep(0.15, 0.75, streak);
  let fib = mix(1.0, 1.0 - wisp, strength);
  return clamp(fib, 0.0, 1.0);
}
//>>endif

// Supplementary features (ASPERITAS, FLUCTUS, ARCUS, VIRGA) in local ENU.
//>>ifdef CLOUD_MORPHOLOGY_BASE_ONLY
fn featureFactor(sp: vec3<f32>, h: f32) -> f32 {
  return 1.0;
}
//>>else
fn featureFactor(sp: vec3<f32>, h: f32) -> f32 {
  if (cloud.featureMode < 0.5 || cloud.featureStrength <= 0.0) {
    return 1.0;
  }
  let strength = clamp(cloud.featureStrength, 0.0, 1.0);
  let scale = max(cloud.featureScale, 1e-3);
  let enu = cloudProjectEnuCoord(sp, cloud.cameraPosition);
  let windH = vec2<f32>(cloud.windDirection.x, cloud.windDirection.y);
  let wlen = length(windH);
  let windDir = select(vec2<f32>(1.0, 0.0), windH / max(wlen, 1e-5), wlen > 1e-5);
  let crossDir = vec2<f32>(-windDir.y, windDir.x);
  let horiz = enu.xy;
  let along = dot(horiz, windDir);
  let acr = dot(horiz, crossDir);

  if (cloud.featureMode < 1.5) {
    let band = 1.0 - smoothstep(0.0, 0.55, h);
    if (band <= 0.0) { return 1.0; }
    let f = 6.0 * scale;
    let warp = valueNoise(vec3<f32>(along, acr, enu.z) * (2.0 * scale)) - 0.5;
    let wave = 0.5 + 0.5 * sin(along * f + warp * 4.0)
                    * cos(acr * f * 0.75 - warp * 3.0);
    let carve = (1.0 - smoothstep(0.35, 0.85, wave)) * band * strength;
    return clamp(1.0 - carve, 0.0, 1.0);
  }

  if (cloud.featureMode < 2.5) {
    let band = 1.0 - smoothstep(0.5, 0.9, h);
    if (band <= 0.0) { return 1.0; }
    let shear = h * (2.0 + 3.0 * cloud.featureParam);
    let crest = 0.5 + 0.5 * sin(along * (3.0 * scale) + shear);
    let carve = (1.0 - smoothstep(0.25, 0.9, crest)) * band * strength;
    return clamp(1.0 - carve, 0.0, 1.0);
  }

  if (cloud.featureMode < 3.5) {
    let cell = fract(along * 0.06 * scale);
    let width = 0.25 + 0.35 * clamp(cloud.featureParam, 0.0, 1.0);
    let gap = smoothstep(width, width + 0.18, cell)
            * (1.0 - smoothstep(0.72, 0.9, cell));
    let band = 1.0 - smoothstep(0.6, 0.95, h);
    let carve = gap * band * strength;
    return clamp(1.0 - carve, 0.0, 1.0);
  }

  let param = clamp(cloud.featureParam, 0.0, 1.0);
  let bandDepth = 0.5 + 0.3 * param;
  let band = 1.0 - smoothstep(0.0, bandDepth, h);
  if (band <= 0.0) { return 1.0; }
  let vScale = scale * (1.0 + 0.8 * param);
  let streakP = vec3<f32>(acr * 4.0 * vScale, enu.z * 0.15, along * 0.5 * vScale);
  let streak = worleyF1(streakP);
  let gaps = smoothstep(0.2, 0.7, streak);
  let carve = gaps * band * strength;
  return clamp(1.0 - carve, 0.0, 1.0);
}
//>>endif

fn iridescentHue(t: f32) -> vec3<f32> {
  let a = vec3<f32>(0.83, 0.83, 0.86);
  let b = vec3<f32>(0.16, 0.15, 0.14);
  let c = vec3<f32>(1.0, 1.0, 1.0);
  let d = vec3<f32>(0.0, 0.33, 0.67);
  return a + b * cos(2.0 * PI * (c * t + d));
}

//>>ifdef CLOUD_MORPHOLOGY_BASE_ONLY
fn specialShadeTint(sp: vec3<f32>, h: f32, cosTheta: f32) -> vec3<f32> {
  return vec3<f32>(1.0);
}
//>>else
fn specialShadeTint(sp: vec3<f32>, h: f32, cosTheta: f32) -> vec3<f32> {
  if (cloud.specialShadeMode < 0.5 || cloud.specialShadeStrength <= 0.0) {
    return vec3<f32>(1.0);
  }
  let strength = clamp(cloud.specialShadeStrength, 0.0, 1.0);
  let scale = max(cloud.specialShadeScale, 1e-3);
  let enu = cloudProjectEnuCoord(sp, cloud.cameraPosition);
  if (cloud.specialShadeMode < 1.5) {
    let band = 0.85 + 0.15 * sin((enu.x + enu.y) * 60.0 * scale + enu.z * 20.0);
    let nlc = vec3<f32>(0.42, 0.60, 1.0);
    return mix(vec3<f32>(1.0), nlc * band, strength);
  }
  let freq = 1.0 + 3.0 * clamp(cloud.specialShadeParam, 0.0, 1.0);
  let spatial = (enu.x - enu.y) * 8.0 * scale + h * 2.0;
  let phase = (cosTheta * 0.5 + 0.5) * freq + spatial * 0.15;
  return mix(vec3<f32>(1.0), iridescentHue(phase), strength);
}
//>>endif

struct WeatherChannels {
  densityScale: f32,
  baseShiftFrac: f32,
  perGenusShape: f32,
//>>ifdef CLOUD_WEATHER_MATERIAL
  material: CloudWeatherMaterial,
//>>else
//>>endif
};

fn makeWeatherChannels(density: f32, shift: f32, shape: f32) -> WeatherChannels {
  return WeatherChannels(density, shift, shape,
//>>ifdef CLOUD_WEATHER_MATERIAL
    cloudDefaultWeatherMaterial(),
//>>else
//>>endif
  );
}

fn cloudChannelsGradient(height: f32, channels: WeatherChannels) -> f32 {
  if (height < 0.0 || height > 1.0) { return 0.0; }
//>>ifdef CLOUD_WEATHER_MATERIAL
  return cloudWeatherVerticalGradient(height, channels.material);
//>>else
  return heightGradientFor(height, channels.perGenusShape, cloud.anvilBias);
//>>endif
}

fn cloudWeatherErosionWeightFor(channels: WeatherChannels, height: f32) -> f32 {
//>>ifdef CLOUD_WEATHER_MATERIAL
  return cloudWeatherErosionWeight(height, channels.material);
//>>else
  return genusErosionDepthScale() * genusErosionHeightWeight(height);
//>>endif
}

//>>ifdef CLOUD_REALIZED_PREVIEW
//>>else
fn decodeWeatherChannels(gba: vec3<f32>, deckThickness: f32) -> WeatherChannels {
  let s = cloud.weatherChannelStrength;
  let densityScale = max(0.0, 1.0 + (gba.z - 0.5) * 2.0 * s);
//>>ifdef CLOUD_WEATHER_VERTICAL
  let layerThickness = max(cloud.cloudLayerTop - cloud.cloudLayerBottom, 1.0);
//>>else
  let layerThickness = max(deckThickness, 1.0);
//>>endif
  let baseShiftFrac = clamp(
    gba.y * CLOUD_BASE_NORM_METERS / layerThickness * s, 0.0, 0.65);
  let gDev = (gba.x - 0.5) * 2.0 * s;
  let genusTarget = select(0.0, 2.0, gDev > 0.0);
  let perGenusShape = mix(cloud.profileShape, genusTarget, clamp(abs(gDev), 0.0, 1.0));
  return makeWeatherChannels(densityScale, baseShiftFrac, perGenusShape);
}
//>>endif

// Extension seams for Wave 4 (Toroidal 3D Cloud Clipmap) and Wave 5 (Nubis3
// Hero Storm & Vortex Stamps). Bound on @group(1) whenever CLOUD_TOROIDAL_CLIPMAP
// is set, leaving @group(0) byte-identical for all legacy and compute variants.
//>>ifdef CLOUD_TOROIDAL_CLIPMAP
struct CloudClipmapUniforms {
  ring0CamRelAndCell: vec4<f32>,
  ring1CamRelAndCell: vec4<f32>,
  eastAndMaxHeight: vec4<f32>,
  northAndInvWarp: vec4<f32>,
  upAndWeight: vec4<f32>,
  ringCentersEnu: vec4<f32>,
  ringSpansAndFade: vec4<f32>,
  cirrusParams: vec4<f32>,
  flagsAndStorms: vec4<f32>,
  reserved0: vec4<f32>,
  reserved1: vec4<f32>,
  reserved2: vec4<f32>,
  reserved3: vec4<f32>,
  reserved4: vec4<f32>,
  reserved5: vec4<f32>,
  reserved6: vec4<f32>,
};

struct CloudStormStamp {
  centerRelAndRadius: vec4<f32>,
  eastAndType: vec4<f32>,
  northAndIntensity: vec4<f32>,
  upAndTime: vec4<f32>,
  altitudes: vec4<f32>,
  shearAndWind: vec4<f32>,
  lightningAndFeatures: vec4<f32>,
  extra: vec4<f32>,
};

struct CloudStormStampBuffer {
  header: vec4<u32>,
  stamps: array<CloudStormStamp, 32>,
};

@group(1) @binding(0) var<uniform> cloudClipmap: CloudClipmapUniforms;
@group(1) @binding(1) var cloudClipmapAtlas: texture_3d<f32>;
@group(1) @binding(2) var cloudClipmapOccAtlas: texture_3d<f32>;
@group(1) @binding(3) var cloudClipmapSampler: sampler;
@group(1) @binding(4) var<storage, read> cloudStormStamps: CloudStormStampBuffer;
// Shared 768 KB packed storage buffer: u32[0..65535] = C1 64x64x16 3D storm
// extinction (bitcast<f32>), u32[65536..196607] = D2 64x32x64 packed NVDF.
@group(1) @binding(5) var<storage, read> cloudStormAux: array<u32>;
//>>endif

struct CloudClipmapSample {
  density: f32,
  weight: f32,
  detailMask: f32,
  wispiness: f32,
};

fn sampleCloudClipmapOverlay(
  worldPos: vec3<f32>,
  altitudeMeters: f32,
) -> CloudClipmapSample {
//>>ifdef CLOUD_TOROIDAL_CLIPMAP
  let baseWeight = cloudClipmap.upAndWeight.w;
  if (baseWeight <= 0.001) {
    return CloudClipmapSample(0.0, 0.0, 1.0, 0.0);
  }
  let maxH = max(cloudClipmap.eastAndMaxHeight.w, 1000.0);
  if (altitudeMeters < 0.0 || altitudeMeters > maxH) {
    return CloudClipmapSample(0.0, 0.0, 1.0, 0.0);
  }
  let zNorm = pow(clamp(altitudeMeters / maxH, 0.0, 1.0), cloudClipmap.northAndInvWarp.w);
  let camRel = worldPos - cloud.cameraPosition;
  let delta = cloudClipmap.ring0CamRelAndCell.xyz + camRel;
  let eastM = dot(delta, cloudClipmap.eastAndMaxHeight.xyz);
  let northM = dot(delta, cloudClipmap.northAndInvWarp.xyz);

  let d1Vec = vec2<f32>(eastM, northM) - cloudClipmap.ringCentersEnu.zw;
  let dist1 = max(abs(d1Vec.x), abs(d1Vec.y));
  let radialOuter = cloudClipmap.ringSpansAndFade.w;
  if (dist1 >= radialOuter) {
    return CloudClipmapSample(0.0, 0.0, 1.0, 0.0);
  }
  // Clamp z inside each 32-slice half so hardware trilinear never bleeds Ring 0 <-> Ring 1.
  let zSafe = clamp(zNorm, 0.5 / 32.0, 31.5 / 32.0);
  // Smooth 160-200 km radial handoff from Ring 1 into Ring 2 / global field.
  let ring1Fade = 1.0 - smoothstep(cloudClipmap.ringSpansAndFade.z, radialOuter, dist1);
  let invSpan1 = 1.0 / (128.0 * cloudClipmap.ring1CamRelAndCell.w);
  let uv1 = vec3<f32>(eastM * invSpan1, northM * invSpan1, 0.5 + zSafe * 0.5);
  let s1 = textureSampleLevel(cloudClipmapAtlas, cloudClipmapSampler, uv1, 0.0);

  let d0Vec = vec2<f32>(eastM, northM) - cloudClipmap.ringCentersEnu.xy;
  let dist0 = max(abs(d0Vec.x), abs(d0Vec.y));
  let r0Half = cloudClipmap.ringSpansAndFade.x;
  var chosen = s1;
  if (dist0 < r0Half) {
    let invSpan0 = 1.0 / (128.0 * cloudClipmap.ring0CamRelAndCell.w);
    let uv0 = vec3<f32>(eastM * invSpan0, northM * invSpan0, zSafe * 0.5);
    let s0 = textureSampleLevel(cloudClipmapAtlas, cloudClipmapSampler, uv0, 0.0);
    let r0Blend = 1.0 - smoothstep(r0Half * 0.72, r0Half * 0.96, dist0);
    chosen = mix(s1, s0, r0Blend);
  }
  return CloudClipmapSample(chosen.r, baseWeight * ring1Fade, chosen.a, chosen.b);
//>>else
  _ = worldPos;
  _ = altitudeMeters;
  return CloudClipmapSample(0.0, 0.0, 1.0, 0.0);
//>>endif
}

// Single-ring 1-fetch clipmap density lookup for convective tower sun-marching.
// Takes camera-relative offset directly (RTE-safe) and reads ONLY Ring 0 inside
// r0Half or ONLY Ring 1 outside, halving 3D texture bandwidth vs full overlay.
fn sampleCloudClipmapDensityFast(
  camRelPos: vec3<f32>,
  altitudeMeters: f32,
) -> f32 {
//>>ifdef CLOUD_TOROIDAL_CLIPMAP
  if (cloudClipmap.upAndWeight.w <= 0.01) {
    return 0.0;
  }
  let maxH = max(cloudClipmap.eastAndMaxHeight.w, 1000.0);
  if (altitudeMeters < 0.0 || altitudeMeters > maxH) {
    return 0.0;
  }
  let zNorm = pow(clamp(altitudeMeters / maxH, 0.0, 1.0), cloudClipmap.northAndInvWarp.w);
  let zSafe = clamp(zNorm, 0.5 / 32.0, 31.5 / 32.0);
  let delta = cloudClipmap.ring0CamRelAndCell.xyz + camRelPos;
  let eastM = dot(delta, cloudClipmap.eastAndMaxHeight.xyz);
  let northM = dot(delta, cloudClipmap.northAndInvWarp.xyz);
  let d0Vec = vec2<f32>(eastM, northM) - cloudClipmap.ringCentersEnu.xy;
  if (max(abs(d0Vec.x), abs(d0Vec.y)) < cloudClipmap.ringSpansAndFade.x) {
    let invSpan0 = 1.0 / (128.0 * cloudClipmap.ring0CamRelAndCell.w);
    return textureSampleLevel(
      cloudClipmapAtlas,
      cloudClipmapSampler,
      vec3<f32>(eastM * invSpan0, northM * invSpan0, zSafe * 0.5),
      0.0,
    ).r;
  }
  let d1Vec = vec2<f32>(eastM, northM) - cloudClipmap.ringCentersEnu.zw;
  if (max(abs(d1Vec.x), abs(d1Vec.y)) >= cloudClipmap.ringSpansAndFade.w) {
    return 0.0;
  }
  let invSpan1 = 1.0 / (128.0 * cloudClipmap.ring1CamRelAndCell.w);
  return textureSampleLevel(
    cloudClipmapAtlas,
    cloudClipmapSampler,
    vec3<f32>(eastM * invSpan1, northM * invSpan1, 0.5 + zSafe * 0.5),
    0.0,
  ).r;
//>>else
  _ = camRelPos;
  _ = altitudeMeters;
  return 0.0;
//>>endif
}

// Conservative metric anisotropic 3D SDF empty-space sphere-trace jump (meters).
// Returns 0.0 whenever the brick is occupied, near a ring boundary, or outside
// the authoritative clipmap zone. Uses exact non-linear Z-warp slice exit so
// steep rays can never tunnel through thin 1-2 km cumulus decks.
fn sampleCloudClipmapSafeJumpMeters(
  worldPos: vec3<f32>,
  altitudeMeters: f32,
  rayDir: vec3<f32>,
) -> f32 {
//>>ifdef CLOUD_TOROIDAL_CLIPMAP
  if (cloudClipmap.flagsAndStorms.y > 0.5 || cloudClipmap.upAndWeight.w < 0.92) {
    return 0.0;
  }
  let maxH = max(cloudClipmap.eastAndMaxHeight.w, 1000.0);
  if (altitudeMeters < 0.0 || altitudeMeters > maxH) {
    return 0.0;
  }
  let invWarp = cloudClipmap.northAndInvWarp.w;
  let warpExp = 1.0 / max(invWarp, 1e-4);
  let zNorm = pow(clamp(altitudeMeters / maxH, 0.0, 1.0), invWarp);
  let oz = clamp(i32(floor(zNorm * 8.0)), 0, 7);
  let delta = cloudClipmap.ring0CamRelAndCell.xyz + (worldPos - cloud.cameraPosition);
  let eastM = dot(delta, cloudClipmap.eastAndMaxHeight.xyz);
  let northM = dot(delta, cloudClipmap.northAndInvWarp.xyz);

  let rdE = dot(rayDir, cloudClipmap.eastAndMaxHeight.xyz);
  let rdN = dot(rayDir, cloudClipmap.northAndInvWarp.xyz);
  let rdU = dot(rayDir, cloudClipmap.upAndWeight.xyz);
  let rdHoriz = max(length(vec2<f32>(rdE, rdN)), 1e-4);

  // Vertical exit distance to top/bottom of current non-linear Z brick slab.
  let hMinBrick = maxH * pow(f32(oz) / 8.0, warpExp);
  let hMaxBrick = maxH * pow(f32(oz + 1) / 8.0, warpExp);
  let slabExitUpM = max(hMaxBrick - altitudeMeters, 0.0);
  let slabExitDnM = max(altitudeMeters - hMinBrick, 0.0);
  var tVertSafe: f32 = 32000.0;
  if (rdU > 0.002) {
    tVertSafe = slabExitUpM / rdU;
  } else if (rdU < -0.002) {
    tVertSafe = slabExitDnM / (-rdU);
  }

  let d0Vec = vec2<f32>(eastM, northM) - cloudClipmap.ringCentersEnu.xy;
  let r0Limit = cloudClipmap.ringSpansAndFade.x * 0.88;
  let d0Max = max(abs(d0Vec.x), abs(d0Vec.y));
  if (d0Max < r0Limit) {
    let brick0 = cloudClipmap.ring0CamRelAndCell.w * 4.0;
    let bx0 = floor(eastM / brick0);
    let by0 = floor(northM / brick0);
    let ox = ((i32(bx0) % 32) + 32) % 32;
    let oy = ((i32(by0) % 32) + 32) % 32;
    let sdf = textureLoad(cloudClipmapOccAtlas, vec3<i32>(ox, oy, oz), 0);
    if (sdf.a > 0.004) {
      return 0.0;
    }
    let horizGapM = sdf.r * 32000.0;
    let tHorizSafe = horizGapM / rdHoriz;
    let distToEdge = max(r0Limit - d0Max, 0.0) / rdHoriz;
    // Provably conservative vertical column jump using sdf.g (down) / sdf.b (up)
    // bounded strictly inside the current horizontal brick footprint.
    let locE0 = eastM - bx0 * brick0;
    let locN0 = northM - by0 * brick0;
    let tExitE0 = select(32000.0, select(locE0 / max(-rdE, 1e-4), (brick0 - locE0) / max(rdE, 1e-4), rdE > 0.0), abs(rdE) > 1e-4);
    let tExitN0 = select(32000.0, select(locN0 / max(-rdN, 1e-4), (brick0 - locN0) / max(rdN, 1e-4), rdN > 0.0), abs(rdN) > 1e-4);
    let tCellHoriz0 = min(tExitE0, tExitN0);
    var tColVert0: f32 = 0.0;
    if (rdU > 0.002) {
      tColVert0 = min(tCellHoriz0, (slabExitUpM + sdf.b * 16000.0) / rdU);
    } else if (rdU < -0.002) {
      tColVert0 = min(tCellHoriz0, (slabExitDnM + sdf.g * 16000.0) / (-rdU));
    }
    let safeStep0 = max(min(tHorizSafe, tVertSafe), tColVert0);
    return min(safeStep0, distToEdge) * 0.85;
  }

  let d1Vec = vec2<f32>(eastM, northM) - cloudClipmap.ringCentersEnu.zw;
  let r1Limit = cloudClipmap.ringSpansAndFade.z * 0.94;
  let d1Max = max(abs(d1Vec.x), abs(d1Vec.y));
  if (d1Max < r1Limit) {
    let brick1 = cloudClipmap.ring1CamRelAndCell.w * 4.0;
    let bx1 = floor(eastM / brick1);
    let by1 = floor(northM / brick1);
    let ox = ((i32(bx1) % 32) + 32) % 32;
    let oy = ((i32(by1) % 32) + 32) % 32;
    let sdf = textureLoad(cloudClipmapOccAtlas, vec3<i32>(ox, oy, oz + 8), 0);
    if (sdf.a > 0.004) {
      return 0.0;
    }
    let horizGapM = sdf.r * 32000.0;
    let tHorizSafe = horizGapM / rdHoriz;
    let distToEdge = max(r1Limit - d1Max, 0.0) / rdHoriz;
    let locE1 = eastM - bx1 * brick1;
    let locN1 = northM - by1 * brick1;
    let tExitE1 = select(32000.0, select(locE1 / max(-rdE, 1e-4), (brick1 - locE1) / max(rdE, 1e-4), rdE > 0.0), abs(rdE) > 1e-4);
    let tExitN1 = select(32000.0, select(locN1 / max(-rdN, 1e-4), (brick1 - locN1) / max(rdN, 1e-4), rdN > 0.0), abs(rdN) > 1e-4);
    let tCellHoriz1 = min(tExitE1, tExitN1);
    var tColVert1: f32 = 0.0;
    if (rdU > 0.002) {
      tColVert1 = min(tCellHoriz1, (slabExitUpM + sdf.b * 16000.0) / rdU);
    } else if (rdU < -0.002) {
      tColVert1 = min(tCellHoriz1, (slabExitDnM + sdf.g * 16000.0) / (-rdU));
    }
    let safeStep1 = max(min(tHorizSafe, tVertSafe), tColVert1);
    return min(safeStep1, distToEdge) * 0.85;
  }
  return 0.0;
//>>else
  _ = worldPos;
  _ = altitudeMeters;
  _ = rayDir;
  return 0.0;
//>>endif
}

// Software trilinear lookup of the C1 64x64x16 sun-aligned 3D storm extinction
// volume stored in cloudStormAux[0..65535]. Returns vec2(opticalDepthM, weight)
// where weight smoothly tapers to 0 across the outer 5% box border so distant
// storm regions fall back seamlessly to analytic optical depth.
fn sampleCloudStormExtinction(worldPos: vec3<f32>) -> vec2<f32> {
//>>ifdef CLOUD_TOROIDAL_CLIPMAP
  if (cloudClipmap.reserved1.w < 0.5) {
    return vec2<f32>(0.0, 0.0);
  }
  let halfXY = max(cloudClipmap.reserved0.y, 10000.0);
  let minAlt = cloudClipmap.reserved0.z;
  let maxAlt = max(cloudClipmap.reserved0.w, minAlt + 2000.0);
  let rel = (worldPos - cloud.cameraPosition) - cloudClipmap.reserved1.xyz;
  let e = dot(rel, cloudClipmap.reserved2.xyz);
  let n = dot(rel, cloudClipmap.reserved3.xyz);
  let alt = dot(rel, cloudClipmap.reserved4.xyz);
  let u = e / (2.0 * halfXY) + 0.5;
  let v = n / (2.0 * halfXY) + 0.5;
  let w = (alt - minAlt) / (maxAlt - minAlt);
  if (u <= 0.0 || u >= 1.0 || v <= 0.0 || v >= 1.0 || w <= 0.0 || w >= 1.0) {
    return vec2<f32>(0.0, 0.0);
  }
  let edgeMin = min(min(u, v), w);
  let edgeMax = max(max(u, v), w);
  let boxWeight = smoothstep(0.0, 0.055, edgeMin) * (1.0 - smoothstep(0.945, 1.0, edgeMax));
  if (boxWeight <= 0.001) {
    return vec2<f32>(0.0, 0.0);
  }
  let fx = clamp(u * 64.0 - 0.5, 0.0, 63.0);
  let fy = clamp(v * 64.0 - 0.5, 0.0, 63.0);
  let fz = clamp(w * 16.0 - 0.5, 0.0, 15.0);
  let x0 = u32(floor(fx));
  let y0 = u32(floor(fy));
  let z0 = u32(floor(fz));
  let x1 = min(x0 + 1u, 63u);
  let y1 = min(y0 + 1u, 63u);
  let z1 = min(z0 + 1u, 15u);
  let tx = fx - f32(x0);
  let ty = fy - f32(y0);
  let tz = fz - f32(z0);

  let row00 = (z0 * 64u + y0) * 64u;
  let row10 = (z0 * 64u + y1) * 64u;
  let row01 = (z1 * 64u + y0) * 64u;
  let row11 = (z1 * 64u + y1) * 64u;

  let c000 = bitcast<f32>(cloudStormAux[row00 + x0]);
  let c100 = bitcast<f32>(cloudStormAux[row00 + x1]);
  let c010 = bitcast<f32>(cloudStormAux[row10 + x0]);
  let c110 = bitcast<f32>(cloudStormAux[row10 + x1]);
  let c001 = bitcast<f32>(cloudStormAux[row01 + x0]);
  let c101 = bitcast<f32>(cloudStormAux[row01 + x1]);
  let c011 = bitcast<f32>(cloudStormAux[row11 + x0]);
  let c111 = bitcast<f32>(cloudStormAux[row11 + x1]);

  let c00 = mix(c000, c100, tx);
  let c10 = mix(c010, c110, tx);
  let c01 = mix(c001, c101, tx);
  let c11 = mix(c011, c111, tx);
  let tau = mix(mix(c00, c10, ty), mix(c01, c11, ty), tz);
  return vec2<f32>(tau, boxWeight);
//>>else
  _ = worldPos;
  return vec2<f32>(0.0, 0.0);
//>>endif
}

// Software periodic trilinear lookup of the D2 64x32x64 4-channel 3D storm
// NVDF sculpting field packed into cloudStormAux[65536..196607]. Gated on
// cloudClipmap.reserved2.w (nvdfReady) so pre-bake frames return neutral 0.5.
fn sampleCloudStormNvdf(uvw: vec3<f32>) -> vec4<f32> {
//>>ifdef CLOUD_TOROIDAL_CLIPMAP
  if (cloudClipmap.reserved2.w < 0.5) {
    return vec4<f32>(0.5);
  }
  let fx = fract(uvw.x) * 64.0;
  let fy = fract(uvw.y) * 32.0;
  let fz = fract(uvw.z) * 64.0;
  let x0 = u32(floor(fx)) & 63u;
  let y0 = u32(floor(fy)) & 31u;
  let z0 = u32(floor(fz)) & 63u;
  let x1 = (x0 + 1u) & 63u;
  let y1 = (y0 + 1u) & 31u;
  let z1 = (z0 + 1u) & 63u;
  let tx = fract(fx);
  let ty = fract(fy);
  let tz = fract(fz);

  let base = 65536u;
  let r00 = base + (z0 * 32u + y0) * 64u;
  let r10 = base + (z0 * 32u + y1) * 64u;
  let r01 = base + (z1 * 32u + y0) * 64u;
  let r11 = base + (z1 * 32u + y1) * 64u;

  let c00 = mix(unpack4x8unorm(cloudStormAux[r00 + x0]), unpack4x8unorm(cloudStormAux[r00 + x1]), tx);
  let c10 = mix(unpack4x8unorm(cloudStormAux[r10 + x0]), unpack4x8unorm(cloudStormAux[r10 + x1]), tx);
  let c01 = mix(unpack4x8unorm(cloudStormAux[r01 + x0]), unpack4x8unorm(cloudStormAux[r01 + x1]), tx);
  let c11 = mix(unpack4x8unorm(cloudStormAux[r11 + x0]), unpack4x8unorm(cloudStormAux[r11 + x1]), tx);
  return mix(mix(c00, c10, ty), mix(c01, c11, ty), tz);
//>>else
  _ = uvw;
  return vec4<f32>(0.5);
//>>endif
}

struct CloudStormStampSample {
  densityAdd: f32,
  densityOverride: f32,
  overrideWeight: f32,
  lightningGlow: f32,
};

fn evaluateCloudStormStamps(
  worldPos: vec3<f32>,
  heightFraction: f32,
  deckBottom: f32,
  deckTop: f32,
) -> CloudStormStampSample {
  _ = heightFraction;
  _ = deckBottom;
  _ = deckTop;
//>>ifdef CLOUD_TOROIDAL_CLIPMAP
  return evaluateAllCloudStormStamps(worldPos);
//>>else
  _ = worldPos;
  return CloudStormStampSample(0.0, 0.0, 0.0, 0.0);
//>>endif
}
