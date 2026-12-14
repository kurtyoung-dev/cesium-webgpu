// Compute shader populating the 2 near/mid toroidal 3D cloud clipmap rings
// (128x128x32 rgba8unorm = 4 MB each, 8 MB total) feeding the 32x32x8
// core-spec rgba8unorm metric anisotropic 3D SDF in CloudClipmapSdf.wgsl.
//
// Non-linear height warping:
//   h(z) = maxHeightM * pow((z + 0.5) / 32.0, 1.65)
// concentrates ~60% of vertical slices in the 0.3-6 km cumulus / stratocumulus
// belt while spanning up to 16 km for towering cumulonimbus anvils.

struct CloudClipmapUpdateParams {
  // xyz = ECEF world anchor for integer grid (0, 0); w = horizontal cell size (m)
  anchorWorldAndCellSize: vec4<f32>,
  // xyz = local ENU east unit vector; w = max clipmap height (16000 m)
  eastAndMaxHeight: vec4<f32>,
  // xyz = local ENU north unit vector; w = height warp exponent (1.65)
  northAndWarpExp: vec4<f32>,
  // xyz = local ENU up unit vector; w = global cloud coverage [0..1]
  upAndCoverage: vec4<f32>,
  // x = windSpeed * time (m), y = windDir.x, z = windDir.y, w = weatherMapEnabled
  windAndWeather: vec4<f32>,
  // x = weatherStrength, y = layerBottom (m), z = layerTop (m), w = multiDeckFlag
  layerAndStrength: vec4<f32>,
  // xy = starting integer grid coord (gx0, gy0), zw = dispatch width/height (cols, rows)
  gridOriginAndSize: vec4<i32>,
  // x = planetEquatorialRadius, y = planetPolarRadius, z = ringIndex (0 or 1), w = windSpeed (m/s)
  planetAndRing: vec4<f32>,
  // Wave D1 orographic terrain bounds: x = ring0MinGx, y = ring0MinGy, z = hasTerrainFlag (0/1), w = unused
  orographicBounds: vec4<f32>,
};

@group(0) @binding(0) var<uniform> params: CloudClipmapUpdateParams;
@group(0) @binding(1) var weatherTex: texture_2d_array<f32>;
@group(0) @binding(2) var weatherSampler: sampler;
@group(0) @binding(3) var shapeTex: texture_3d<f32>;
@group(0) @binding(4) var shapeSampler: sampler;
@group(0) @binding(5) var clipmapOut: texture_storage_3d<rgba8unorm, write>;
// Compute-only 64 KB toroidal Ring 0 terrain height buffer (0 fragment bindings!).
@group(0) @binding(6) var<storage, read> terrainHeights: array<f32>;

const CLIPMAP_XY: i32 = 128;
const CLIPMAP_Z: i32 = 32;
const PI: f32 = 3.141592653589793;

fn clipmapWorldToWeatherUV(worldPos: vec3<f32>) -> vec2<f32> {
  let len = max(length(worldPos), 1.0);
  let unit = worldPos / len;
  let lon = atan2(unit.y, unit.x);
  let lat = asin(clamp(unit.z, -1.0, 1.0));
  return vec2<f32>(lon / (2.0 * PI) + 0.5, 0.5 - lat / PI);
}

fn verticalBandWeight(hMeters: f32, bottomM: f32, topM: f32) -> f32 {
  let span = max(topM - bottomM, 200.0);
  let f = (hMeters - bottomM) / span;
  if (f <= 0.0 || f >= 1.0) {
    return 0.0;
  }
  return smoothstep(0.0, 0.14, f) * smoothstep(1.0, 0.72, f);
}

// Mirrors CloudDensityDomain.wgsl::cloudEffectiveCoverage so clipmap coverage
// matches the baked 128^3 shape-texture distribution (mean 0.431, sigma 0.090,
// max 0.718): sparse puffs at 0.25, ~40% fair-weather cumulus at 0.45, dense
// stratocumulus above 0.75, while keeping 50-65% of SDF bricks genuinely empty.
fn clipmapEffectiveCoverage(coverage: f32) -> f32 {
  if (coverage <= 0.0) {
    return 0.0;
  }
  let c = min(coverage, 1.0);
  let lifted = 0.55 * pow(c / 0.55, 0.25);
  return max(c, lifted);
}

@compute @workgroup_size(8, 8, 1)
fn updateClipmapVoxels(@builtin(global_invocation_id) gid: vec3<u32>) {
  let localX = i32(gid.x);
  let localY = i32(gid.y);
  let z = i32(gid.z);
  if (
    localX >= params.gridOriginAndSize.z ||
    localY >= params.gridOriginAndSize.w ||
    z >= CLIPMAP_Z
  ) {
    return;
  }

  let gx = params.gridOriginAndSize.x + localX;
  let gy = params.gridOriginAndSize.y + localY;
  // Toroidal texel index modulo 128 (positive remainder for negative grid coords).
  let tx = ((gx % CLIPMAP_XY) + CLIPMAP_XY) % CLIPMAP_XY;
  let ty = ((gy % CLIPMAP_XY) + CLIPMAP_XY) % CLIPMAP_XY;

  let cellSize = params.anchorWorldAndCellSize.w;
  let eastM = (f32(gx) + 0.5) * cellSize;
  let northM = (f32(gy) + 0.5) * cellSize;

  let zNorm = (f32(z) + 0.5) / f32(CLIPMAP_Z);
  let maxHeight = params.eastAndMaxHeight.w;
  let warpExp = params.northAndWarpExp.w;
  let hMeters = maxHeight * pow(zNorm, warpExp);

  // Tangent-plane ECEF projection lifted onto the curved WGS84 surface so
  // Ring 1 (400 km span) stays curved with Earth rather than floating flat.
  let east = params.eastAndMaxHeight.xyz;
  let north = params.northAndWarpExp.xyz;
  let up = params.upAndCoverage.xyz;
  let rawWorld = params.anchorWorldAndCellSize.xyz + east * eastM + north * northM;
  let rLen = max(length(rawWorld), 1.0);
  let radialUnit = rawWorld / rLen;
  let eqR = params.planetAndRing.x;
  let polR = params.planetAndRing.y;
  let invAxes = vec3<f32>(1.0 / eqR, 1.0 / eqR, 1.0 / polR);
  let surfaceRadius = 1.0 / max(length(radialUnit * invAxes), 1e-8);
  let worldPos = radialUnit * (surfaceRadius + hMeters);

  // Sample synoptic global weather map when active.
  var coverage = params.upAndCoverage.w;
  var baseShiftM = 0.0;
  var genusBias = 0.5;
  var densityBoost = 1.0;
  if (params.windAndWeather.w > 0.5) {
    let wuv = clipmapWorldToWeatherUV(worldPos);
    let ws = textureSampleLevel(weatherTex, weatherSampler, wuv, 0, 0.0);
    coverage = clamp(ws.r * params.layerAndStrength.x, 0.0, 1.0);
    genusBias = ws.g;
    // Match CLOUD_BASE_NORM_METERS = 12000 m; cap sloping warm-front lift at 5.5 km.
    baseShiftM = min(ws.b * 12000.0, 5500.0);
    densityBoost = clamp(0.6 + ws.a * 0.8, 0.35, 1.45);
  }

  // Advected local ENU coordinates for multi-layer 3D structure.
  let adv = params.windAndWeather.x;
  let advEast = eastM + params.windAndWeather.y * adv;
  let advNorth = northM + params.windAndWeather.z * adv;

  // Single-octave domain-warped Perlin fBm (`s0.r` only, preserving full
  // variance of the 128^3 shape bake; `s1` drives fine detailMask only).
  // Tighter vertical frequency keeps convective columns vertically coherent.
  let warpUv = vec3<f32>(advEast * 1.15e-5 + 0.19, advNorth * 1.15e-5 + 0.43, zNorm * 0.28);
  let warpVec = (textureSampleLevel(shapeTex, shapeSampler, warpUv, 0.0).rgb - vec3<f32>(0.5)) * 0.44;
  let macroUv0 = vec3<f32>(advEast * 3.2e-5, advNorth * 3.2e-5, zNorm * 0.50) + warpVec;
  let macroUv1 = vec3<f32>(
    (advEast * 0.72 - advNorth * 0.69) * 6.8e-5 + 0.31,
    (advEast * 0.69 + advNorth * 0.72) * 6.8e-5 + 0.17,
    zNorm * 1.18 + 0.11,
  );
  let s0 = textureSampleLevel(shapeTex, shapeSampler, macroUv0, 0.0);
  let s1 = textureSampleLevel(shapeTex, shapeSampler, macroUv1, 0.0);
  // Combine both already-fetched octaves (0 extra fetches) while preserving the
  // baked 0.431 mean and expanding contrast so Ring 0 carves bold towers & clefts.
  let baseShape = s0.r;
  let rawMix = s0.r * 0.68 + s1.r * 0.32;
  let billowGain = select(1.48, 1.82, params.planetAndRing.z < 0.5);
  let sculptedShape = clamp(
    (rawMix - 0.431) * billowGain + 0.431 + (s1.g - 0.54) * 0.24,
    0.0,
    1.0,
  );

  // Primary user layer + multi-layer stratus/cumulus/altostratus stratification.
  var userBottom = max(params.layerAndStrength.y, 150.0);
  var userTop = max(params.layerAndStrength.z, userBottom + 500.0);

  // Wave D1: Global terrain orographic lifting, leeward Foehn rain-shadow
  // clearing, and 180 m soft mountain-peak cap wrapping (Ring 0 only).
  // Finite differences are strictly clamped inside [minGx, maxGx] x [minGy, maxGy]
  // so toroidal modulo boundaries never produce synthetic wrap-seam cliffs.
  var oroPeakWrap = 1.0;
  var oroCapBoost = 0.0;
  if (params.planetAndRing.z < 0.5 && params.orographicBounds.z > 0.5) {
    let minGx = i32(round(params.orographicBounds.x));
    let minGy = i32(round(params.orographicBounds.y));
    let maxGx = minGx + CLIPMAP_XY - 1;
    let maxGy = minGy + CLIPMAP_XY - 1;
    let gxW = clamp(gx - 1, minGx, maxGx);
    let gxE = clamp(gx + 1, minGx, maxGx);
    let gyS = clamp(gy - 1, minGy, maxGy);
    let gyN = clamp(gy + 1, minGy, maxGy);

    let txW = ((gxW % CLIPMAP_XY) + CLIPMAP_XY) % CLIPMAP_XY;
    let txE = ((gxE % CLIPMAP_XY) + CLIPMAP_XY) % CLIPMAP_XY;
    let tyS = ((gyS % CLIPMAP_XY) + CLIPMAP_XY) % CLIPMAP_XY;
    let tyN = ((gyN % CLIPMAP_XY) + CLIPMAP_XY) % CLIPMAP_XY;

    let hC = terrainHeights[ty * CLIPMAP_XY + tx];
    let hW = terrainHeights[ty * CLIPMAP_XY + txW];
    let hE = terrainHeights[ty * CLIPMAP_XY + txE];
    let hS = terrainHeights[tyS * CLIPMAP_XY + tx];
    let hN = terrainHeights[tyN * CLIPMAP_XY + tx];

    let spanX = max(f32(gxE - gxW) * cellSize, cellSize);
    let spanY = max(f32(gyN - gyS) * cellSize, cellSize);
    let gradH = vec2<f32>((hE - hW) / spanX, (hN - hS) / spanY);
    let windDir2 = normalize(
      select(vec2<f32>(1.0, 0.0), params.windAndWeather.yz, length(params.windAndWeather.yz) > 1e-4),
    );
    let windFactor = clamp(params.planetAndRing.w / 14.0, 0.35, 1.5);
    let upslope = dot(windDir2, gradH) * windFactor;

    // Windward forced condensation boosts coverage; leeward adiabatic drying clears skies.
    let liftBoost = clamp(upslope * 2.2, 0.0, 0.44);
    let rainShadow = clamp(-upslope * 1.75, 0.0, 0.38);
    coverage = clamp(coverage + liftBoost - rainShadow, 0.0, 1.0);

    // Orographic mountain-cap condensation plume wrapping windward peaks (> 1,100 m).
    if (hC > 900.0) {
      let peakHeightFactor = smoothstep(900.0, 2600.0, hC);
      let capBand = smoothstep(hC + 80.0, hC + 340.0, hMeters)
        * (1.0 - smoothstep(hC + 900.0, hC + 2100.0, hMeters));
      oroCapBoost = peakHeightFactor * capBand * clamp(0.45 + max(upslope * 2.4, 0.0), 0.0, 1.0);
      userBottom = max(userBottom, hC + 140.0);
      userTop = max(userTop, userBottom + 1600.0);
    }
    // Soft 180 m terrain-surface fade prevents hard geometric rock slicing.
    oroPeakWrap = smoothstep(hC + 30.0, hC + 210.0, hMeters);
  }

  // Primary user layer + sloping warm-front altostratus lift (ws.b > 0).
  let warmLift = baseShiftM * smoothstep(0.42, 0.14, genusBias);
  let primaryWeight = verticalBandWeight(hMeters, userBottom + warmLift * 0.65, userTop + warmLift);

  // Secondary synoptic mid-level altocumulus/altostratus belt (4.2 - 8.6 km)
  // modulated by synoptic coverage & sloping warm-front shields.
  let midWeight =
    verticalBandWeight(hMeters, 4200.0 + baseShiftM * 0.35, 8400.0 + baseShiftM * 0.45) *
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
  let cEff = clipmapEffectiveCoverage(coverage);
  // Cap high-coverage threshold floor so Ring 0 retains 3D cloud canyons, broken
  // foreground cumulus windows, and sunlit towers instead of a solid brick wall.
  let covThreshold = mix(
    1.0 - cEff,
    max(1.0 - cEff, 0.18),
    smoothstep(0.62, 0.96, coverage),
  );
  let gated = select(
    0.0,
    smoothstep(covThreshold, min(covThreshold + 0.22, 0.98), sculptedShape),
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
  let windSpeed = max(params.planetAndRing.w, 0.0);
  let wispiness = clamp(
    smoothstep(0.42, 0.95, localHeight) * 0.48 +
      smoothstep(6500.0, 13000.0, hMeters) * 0.45 +
      smoothstep(14.0, 36.0, windSpeed) * 0.22 +
      (1.0 - clamp(genusBias, 0.0, 1.0)) * 0.18,
    0.0,
    1.0,
  );
  let detailMask = clamp(0.45 + 0.55 * (1.0 - s1.b), 0.0, 1.0);

  let zOffset = select(0, CLIPMAP_Z, params.planetAndRing.z > 0.5);
  textureStore(
    clipmapOut,
    vec3<i32>(tx, ty, z + zOffset),
    vec4<f32>(dimensionalProfile, localHeight, wispiness, detailMask),
  );
}
