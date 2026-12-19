// Unified cloud field morphology, vertical height gradients, weather channels,
// and extension seams (3-Ring Toroidal Clipmap + Nubis3 Storm Stamps).
// All directional morphology (fibrous streaks, mammatus, lenticularis,
// asperitas, Kelvin-Helmholtz billows, arcus, virga) projects onto true local
// ENU via `cloudProjectEnuCoord` from CloudGeometryENU.wgsl.

// A bilinearly sampled weather channel can lie between two cloud genera.
// Blend the profiles themselves so a smooth weather front has no density step.
fn heightGradientFor(h: f32, shape: f32, anvil: f32) -> f32 {
  let slab = smoothstep(0.0, 0.08, h) * smoothstep(1.0, 0.92, h);
  let billowy = smoothstep(0.0, 0.15, h) * smoothstep(1.0, 0.7, h);
  let anvilTop = smoothstep(1.0, mix(0.85, 0.6, clamp(anvil, 0.0, 1.0)), h);
  let towering = smoothstep(0.0, 0.12, h) * anvilTop;
  let low = mix(slab, billowy, smoothstep(0.0, 1.0, shape));
  return mix(low, towering, smoothstep(1.0, 2.0, shape));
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

// Extension seams for the Toroidal 3D Cloud Clipmap and the stamps (Nubis3
// Hero Storm & Vortex Stamps). Bound on @group(1) whenever CLOUD_TOROIDAL_CLIPMAP
// is set, leaving @group(0) byte-identical for all legacy and compute variants.
//>>ifdef CLOUD_TOROIDAL_CLIPMAP
@group(1) @binding(0) var<uniform> cloudClipmap: CloudClipmapUniforms;
@group(1) @binding(1) var cloudClipmapAtlas: texture_3d<f32>;
@group(1) @binding(2) var cloudClipmapOccAtlas: texture_3d<f32>;
@group(1) @binding(3) var cloudClipmapSampler: sampler;
@group(1) @binding(4) var<storage, read> cloudStormStamps: CloudStormStampBuffer;
// Shared 768 KB packed storage buffer: u32[0..65535] = C1 64x64x16 3D storm
// extinction (bitcast<f32>), u32[65536..196607] = D2 64x32x64 packed NVDF.
@group(1) @binding(5) var<storage, read> cloudStormAux: array<u32>;
//>>endif

fn cloudCachedColumn(
  camRel: vec3<f32>,
  altitudeMeters: f32,
) -> CloudClipmapSample {
//>>ifdef CLOUD_TOROIDAL_CLIPMAP
  return cloudReadCachedColumn(
    camRel, altitudeMeters, cloudClipmap, cloudClipmapAtlas, cloudClipmapSampler,
  );
//>>else
  _ = camRel;
  _ = altitudeMeters;
  return CloudClipmapSample(0.0, 0.0, 1.0, 0.0);
//>>endif
}

// Keep the profile scale independent of grid residency.
fn cloudSatelliteWeight() -> f32 {
//>>ifdef CLOUD_TOROIDAL_CLIPMAP
  return cloudClipmap.reserved5.y;
//>>else
  return smoothstep(30000.0, 80000.0, cloud.cameraGeodeticHeight);
//>>endif
}

fn sampleCloudClipmapOverlay(
  worldPos: vec3<f32>,
  altitudeMeters: f32,
) -> CloudClipmapSample {
  return cloudColumnAtOffset(worldPos, altitudeMeters, worldPos - cloud.cameraPosition);
}

//>>ifdef CLOUD_TOROIDAL_CLIPMAP
//>>ifdef CLOUD_REALIZED_PREVIEW
//>>else
fn cloudColumnZ(altitudeMeters: f32) -> f32 {
  return pow(clamp(altitudeMeters / max(cloudClipmap.eastAndMaxHeight.w, 1000.0), 0.0, 1.0),
    cloudClipmap.northAndInvWarp.w);
}

fn cloudColumnMips(pixel: f32) -> vec3<f32> {
  let res = textureDimensions(cloudShapeTex, 0).x;
  let levels = textureNumLevels(cloudShapeTex);
  return vec3<f32>(
    cloudNoiseMipLevel(pixel, CLOUD_COLUMN_SCALE * CLOUD_DENSITY_WARP_RATIO, res, levels),
    cloudNoiseMipLevel(pixel, CLOUD_COLUMN_SCALE, res, levels),
    cloudNoiseMipLevel(pixel, CLOUD_COLUMN_FINE_SCALE, res, levels),
  );
}
//>>endif
//>>endif

// Resolve the same weather for the visible column and its sunward neighbours.
// Keep the atlas lookup camera-relative when the ray already has that offset.
fn cloudColumnAtOffset(
  worldPos: vec3<f32>,
  altitudeMeters: f32,
  cameraOffset: vec3<f32>,
) -> CloudClipmapSample {
  let column = cloudUncarvedColumn(worldPos, altitudeMeters, cameraOffset);
//>>ifdef CLOUD_TOROIDAL_CLIPMAP
//>>ifdef CLOUD_REALIZED_PREVIEW
//>>else
  if (multiDeckEnabled()) { return column; }
  if (column.weight > 0.0 && column.density > 0.0) {
    return CloudClipmapSample(
      cloudBaseMass(column.density, column.detailMask, altitudeMeters,
        cloud.cloudLayerBottom, cloud.cloudLayerTop),
      column.weight, column.detailMask, column.wispiness,
    );
  }
//>>endif
//>>endif
  return column;
}

// Resolve the complete field before shaping the base. The column may
// be entirely cached or include a local weather observation.
fn cloudUncarvedColumn(
  worldPos: vec3<f32>,
  altitudeMeters: f32,
  cameraOffset: vec3<f32>,
) -> CloudClipmapSample {
  var cached = cloudCachedColumn(cameraOffset, altitudeMeters);
//>>ifdef CLOUD_TOROIDAL_CLIPMAP
//>>ifdef CLOUD_REALIZED_PREVIEW
//>>else
  // Resolve the coverage of a column before applying the density gate.
  // Blending even a small fraction of unrelated opaque weather into a
  // known empty cell hides the ocean through kilometres of atmosphere.
//>>ifdef CLOUD_REGIONAL_WEATHER_COVERAGE
  // The rolling grid contains parent weather only. Keep its share of the
  // unobserved area so a trace of new support cannot replace an entire cell.
  let regional = cloudRegionalCoverageSample(worldPos);
  cached.weight *= 1.0 - regional.y;
//>>endif
//>>ifdef CLOUD_GEOGRAPHIC_WIND
  if (cloud.materialFlowEnabled > 0.5) { return cached; }
//>>endif
  if (cached.weight >= 1.0 || multiDeckEnabled() ||
      !noiseBakedEnabled() || cloud.coverage <= 0.0) {
    return cached;
  }
  let unit = normalize(worldPos);
  let radius = 1.0 / length(unit / cloudShellAxes(0.0));
  var weather = vec4<f32>(cloud.coverage, 0.5, 0.0, 1.0);
  if (cloud.weatherMapEnabled > 0.5) {
    let uv = worldToWeatherUV(worldPos);
//>>ifdef CLOUD_WEATHER_TRANSITION
    let raw = cloudWeatherTransitionSample(uv);
//>>else
    let raw = textureSampleLevel(weatherTex, weatherSampler, uv, 0, 0.0);
//>>endif
    weather = cloudColumnWeather(raw, cloud.weatherStrength);
  }
//>>ifdef CLOUD_REGIONAL_WEATHER_COVERAGE
  // The uncached column fills the rest. Normalize its regional share so
  // the final mix with the cached parent applies observation area once.
  let share = clamp(regional.y / max(1.0 - cached.weight, 1e-6), 0.0, 1.0);
  weather.x = mix(weather.x, regional.x, share);
//>>endif
  let zNorm = cloudColumnZ(altitudeMeters);
  let bottom = max(cloud.cloudLayerBottom, 150.0);
  let top = max(cloud.cloudLayerTop, bottom + 500.0);
  let wind = vec3<f32>(cloud.windSpeed * cloud.time, cloud.windDirection);
  // Filter the three column frequencies before the nonlinear coverage gate.
  // The grid keeps its baked sampling scale. View and shadow share the LOD.
  // The shape lookup normally biases one mip towards detail. Restore the
  // full pixel filter as the projected column enters the satellite range.
  let pixel = cloudClipmap.reserved5.z * exp2(cloudClipmap.reserved5.y);
  let mip = cloudColumnMips(pixel);
  let cell = cloudColumnProfile(
    unit, radius, altitudeMeters, zNorm, weather, bottom, top, wind,
    max(cloud.windSpeed, 0.0), false, 1.0, 0.0, mip, cloudShapeTex, cloudNoiseSampler,
  );
  cached = CloudClipmapSample(
    mix(cell.r, cached.density, cached.weight),
    1.0,
    mix(cell.a, cached.detailMask, cached.weight),
    mix(cell.b, cached.wispiness, cached.weight),
  );
//>>endif
//>>endif
  return cached;
}

//>>ifdef CLOUD_TOROIDAL_CLIPMAP
fn cloudColumnMacroAtOffset(worldPos: vec3<f32>, altitudeMeters: f32, cameraOffset: vec3<f32>, useFineRing: bool) -> f32 {
  let bottom = max(cloud.cloudLayerBottom, 150.0);
  let top = max(cloud.cloudLayerTop, bottom + 500.0);
//>>ifdef CLOUD_REGIONAL_WEATHER_COVERAGE
//>>else
  if (!multiDeckEnabled() && cloud.weatherMapEnabled <= 0.5 && cloud.coverage <= 0.42 &&
      (altitudeMeters <= bottom || altitudeMeters >= top)) { return 0.0; }
//>>endif
  var cached = vec2<f32>(0.0);
  if (useFineRing) {
    cached = cloudReadCachedColumnDensityOnly(cameraOffset, altitudeMeters, cloudClipmap, cloudClipmapAtlas, cloudClipmapSampler, false);
  } else {
    cached = cloudReadCachedColumnMacro(cameraOffset, altitudeMeters, cloudClipmap, cloudClipmapAtlas, cloudClipmapSampler);
  }
//>>ifdef CLOUD_REALIZED_PREVIEW
  return cached.x * cached.y;
//>>else
//>>ifdef CLOUD_REGIONAL_WEATHER_COVERAGE
  let regional = cloudRegionalCoverageSample(worldPos);
  cached.y *= 1.0 - regional.y;
//>>endif
//>>ifdef CLOUD_GEOGRAPHIC_WIND
  if (cloud.materialFlowEnabled > 0.5) { return cached.x * cached.y; }
//>>endif
  if (cached.y >= 0.999 || multiDeckEnabled() || !noiseBakedEnabled() || cloud.coverage <= 0.0) { return cached.x * cached.y; }
  let unit = normalize(worldPos);
  let radius = 1.0 / length(unit / cloudShellAxes(0.0));
  var weather = vec4<f32>(cloud.coverage, 0.5, 0.0, 1.0);
  if (cloud.weatherMapEnabled > 0.5) {
    let uv = worldToWeatherUV(worldPos);
//>>ifdef CLOUD_WEATHER_TRANSITION
    let raw = cloudWeatherTransitionSample(uv);
//>>else
    let raw = textureSampleLevel(weatherTex, weatherSampler, uv, 0, 0.0);
//>>endif
    weather = cloudColumnWeather(raw, cloud.weatherStrength);
  }
//>>ifdef CLOUD_REGIONAL_WEATHER_COVERAGE
  weather.x = mix(weather.x, regional.x, clamp(regional.y / max(1.0 - cached.y, 1e-6), 0.0, 1.0));
//>>endif
  let pixel = cloudClipmap.reserved5.z * exp2(cloudClipmap.reserved5.y);
  let coarse = cloudColumnProfileCoarse(unit, radius, altitudeMeters, cloudColumnZ(altitudeMeters), weather, bottom, top, vec3<f32>(cloud.windSpeed * cloud.time, cloud.windDirection), cloudColumnMips(pixel), cloudShapeTex, cloudNoiseSampler);
  return mix(coarse, cached.x, cached.y);
//>>endif
}

// Sample the profile on the light ray. A dated page can cover the view
// sample, one of the sunward samples, or both. Resolve each independently.
fn cloudSunColumns(worldPos: vec3<f32>, cameraOffset: vec3<f32>, altitudeMeters: f32, sunDir: vec3<f32>) -> vec3<f32> {
  let sunUp = dot(normalize(worldPos), sunDir);
  let distances = vec3<f32>(750.0, 2400.0, 5800.0);
  let baseBand = min(0.22 * max(cloud.cloudLayerTop - cloud.cloudLayerBottom, 0.0), 500.0);
  var profile = vec3<f32>(0.0);
  for (var tap = 0u; tap < 3u; tap++) {
    let meters = distances[tap];
    let offset = sunDir * meters;
    let tapPos = worldPos + offset;
    let tapAlt = altitudeMeters + sunUp * meters;
    let tapCamOff = cameraOffset + offset;
    if (tap > 0u) {
      profile[tap] = cloudColumnMacroAtOffset(tapPos, tapAlt, tapCamOff, true);
    } else {
//>>ifdef CLOUD_REGIONAL_WEATHER_COVERAGE
      let sample = cloudColumnAtOffset(tapPos, tapAlt, tapCamOff);
      profile[0] = sample.density * sample.weight;
//>>else
      if (cloudClipmap.upAndWeight.w < 0.999) {
        profile[0] = cloudColumnMacroAtOffset(tapPos, tapAlt, tapCamOff, true);
      } else if (!multiDeckEnabled() && abs(tapAlt - cloud.cloudLayerBottom) >= baseBand) {
        let c0 = cloudReadCachedColumnDensityOnly(tapCamOff, tapAlt, cloudClipmap, cloudClipmapAtlas, cloudClipmapSampler, true);
        if (c0.y >= 0.999) { profile[0] = c0.x; } else {
          let sample = cloudColumnAtOffset(tapPos, tapAlt, tapCamOff);
          profile[0] = sample.density * sample.weight;
        }
      } else {
        let sample = cloudColumnAtOffset(tapPos, tapAlt, tapCamOff);
        profile[0] = sample.density * sample.weight;
      }
//>>endif
    }
  }
  return profile;
}
//>>endif

// A brick contains four texels on each axis. A trilinear footprint can
// reach across its face within half a texel (1/8 brick). Leave headroom
// for coordinate rounding before certifying a sample without the atlas.
const BRICK_FILTER_MARGIN = 0.14;

fn cloudProbeBrickEmpty(cameraOffset: vec3<f32>, altitudeMeters: f32) -> bool {
//>>ifdef CLOUD_TOROIDAL_CLIPMAP
  let maxH = max(cloudClipmap.eastAndMaxHeight.w, 1000.0);
  if (cloudClipmap.upAndWeight.w != 1.0 || altitudeMeters < 0.0 || altitudeMeters > maxH) {
    return false;
  }
  let delta = cloudClipmap.ring0CamRelAndCell.xyz + cameraOffset;
  let xy = vec2<f32>(
    dot(delta, cloudClipmap.eastAndMaxHeight.xyz),
    dot(delta, cloudClipmap.northAndInvWarp.xyz),
  );
  let nearDelta = abs(xy - cloudClipmap.ringCentersEnu.xy);
  let farDelta = abs(xy - cloudClipmap.ringCentersEnu.zw);
  let near = max(nearDelta.x, nearDelta.y) / cloudClipmap.ringSpansAndFade.x;
  // Stay inside a single ring, away from both blend bands and the seam
  // between the last and first logical bricks of a nonperiodic sweep.
  if ((near > 0.70 && near < 0.98) ||
      max(farDelta.x, farDelta.y) >= 0.90 * cloudClipmap.ringSpansAndFade.z) {
    return false;
  }
  let outer = near >= 0.98;
  let cell = select(cloudClipmap.ring0CamRelAndCell.w, cloudClipmap.ring1CamRelAndCell.w, outer);
  let z = pow(altitudeMeters / maxH, cloudClipmap.northAndInvWarp.w);
  let brick = vec3<f32>(xy / (4.0 * cell), clamp(z, 0.5 / 32.0, 31.5 / 32.0) * 8.0);
  let base = vec3<i32>(floor(brick));
  let index = vec3<i32>(base.xy & vec2<i32>(31), base.z + select(0, 8, outer));
  let gap = textureLoad(cloudClipmapOccAtlas, index, 0);
  if (gap.a > 0.0) { return false; }

  // A positive face gap excludes even touching occupied neighbours.
  // Horizontal clearance applies to this slab, vertical to this column.
  // Neither proves anything across a simultaneous XY and Z boundary.
  let loc = fract(brick);
  let margin = min(loc, vec3<f32>(1.0) - loc);
  let insideXY = min(margin.x, margin.y) >= BRICK_FILTER_MARGIN;
  let insideZ = margin.z >= BRICK_FILTER_MARGIN;
  if (insideZ && (insideXY || gap.r > 0.0)) { return true; }
  return insideXY && select(gap.b, gap.g, loc.z < 0.5) > 0.0;
//>>else
  _ = cameraOffset;
  _ = altitudeMeters;
  return false;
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
  rainShaft: f32,
  supercellBaseDarken: f32,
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
  return CloudStormStampSample(0.0, 0.0, 0.0, 0.0, 0.0, 0.0);
//>>endif
}
