// Compute shader populating the 2 near/mid toroidal 3D cloud clipmap rings
// (two 128x128x32 rgba8unorm banks per ring, 8 MiB total) feeding the 32x32x8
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
  // x = wind displacement slot 0 (m), y = windDir.x, z = windDir.y, w = weatherMapEnabled
  windAndWeather: vec4<f32>,
  // x = weatherStrength, y = layerBottom (m), z = layerTop (m), w = wind slot 1 (m)
  layerAndStrength: vec4<f32>,
  // xy = starting integer grid coord (gx0, gy0), zw = dispatch width/height (cols, rows)
  gridOriginAndSize: vec4<i32>,
  // x = planetEquatorialRadius, y = planetPolarRadius, z = ringIndex (0 or 1), w = windSpeed (m/s)
  planetAndRing: vec4<f32>,
  // Wave D1 orographic terrain bounds: x = ring0MinGx, y = ring0MinGy, z = hasTerrainFlag (0/1), w = wind slot 2 (m)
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

  let zOffset = select(0, CLIPMAP_Z, params.planetAndRing.z > 0.5);
  let voxel = vec3<i32>(tx, ty, z + zOffset);
  let detailVoxel = voxel + vec3<i32>(0, 0, CLIPMAP_Z * 2);
  // Clear the old atlas contents before terrain lift can seed new cloud.
  if (params.upAndCoverage.w <= 0.0) {
    textureStore(clipmapOut, voxel, vec4<f32>(0.0));
    textureStore(clipmapOut, detailVoxel, vec4<f32>(0.0));
    return;
  }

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
  let rawWorld = params.anchorWorldAndCellSize.xyz + east * eastM + north * northM;
  let rLen = max(length(rawWorld), 1.0);
  let radialUnit = rawWorld / rLen;
  let eqR = params.planetAndRing.x;
  let polR = params.planetAndRing.y;
  let invAxes = vec3<f32>(1.0 / eqR, 1.0 / eqR, 1.0 / polR);
  let surfaceRadius = 1.0 / max(length(radialUnit * invAxes), 1e-8);
  // Use geodetic latitude, as in worldToWeatherUV on the primary march.
  var weather = vec4<f32>(params.upAndCoverage.w, 0.5, 0.0, 1.0);
  if (params.windAndWeather.w > 0.5) {
    let normal = radialUnit * (invAxes * eqR) * (invAxes * eqR);
    let lon = select(0.0, atan2(normal.y, normal.x), dot(normal.xy, normal.xy) > 1e-20);
    let lat = atan2(normal.z, max(length(normal.xy), 1e-20));
    let wuv = vec2<f32>(lon / (2.0 * PI) + 0.5, 0.5 - lat / PI);
    let ws = textureSampleLevel(weatherTex, weatherSampler, wuv, 0, 0.0);
    weather = cloudColumnWeather(ws, params.layerAndStrength.x);
  }
  var coverage = weather.x;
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
  weather.x = coverage;
  // The geographic envelope, orographic lift and wispiness are shared.
  // Only the material coordinates of the seeded shape change with wind.
  let cell = cloudColumnProfile(
    radialUnit, surfaceRadius, hMeters, zNorm, weather, userBottom, userTop,
    params.windAndWeather.xyz, max(params.planetAndRing.w, 0.0),
    params.planetAndRing.z < 0.5, oroPeakWrap, oroCapBoost, vec3<f32>(0.0), shapeTex, shapeSampler,
  );
  var second = cell;
  var third = cell;
  if (params.planetAndRing.w != 0.0) {
    second = cloudColumnProfile(
      radialUnit, surfaceRadius, hMeters, zNorm, weather, userBottom, userTop,
      vec3<f32>(params.layerAndStrength.w, params.windAndWeather.yz), max(params.planetAndRing.w, 0.0),
      params.planetAndRing.z < 0.5, oroPeakWrap, oroCapBoost, vec3<f32>(0.0), shapeTex, shapeSampler,
    );
    third = cloudColumnProfile(
      radialUnit, surfaceRadius, hMeters, zNorm, weather, userBottom, userTop,
      vec3<f32>(params.orographicBounds.w, params.windAndWeather.yz), max(params.planetAndRing.w, 0.0),
      params.planetAndRing.z < 0.5, oroPeakWrap, oroCapBoost, vec3<f32>(0.0), shapeTex, shapeSampler,
    );
  }
  textureStore(clipmapOut, voxel, vec4<f32>(cell.r, second.r, third.r, cell.b));
  textureStore(clipmapOut, detailVoxel, vec4<f32>(cell.a, second.a, third.a, 0.0));
}
