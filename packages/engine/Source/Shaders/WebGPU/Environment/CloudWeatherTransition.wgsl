//>>ifdef CLOUD_WEATHER_TRANSITION
@group(0) @binding(29) var previousWeatherTex: texture_2d_array<f32>;

fn cloudWeatherTransitionSample(uv: vec2<f32>) -> vec4<f32> {
  let weight = clamp(cloud.weatherTransitionWeight, 0.0, 1.0);
  if (weight <= 0.0) {
    return textureSampleLevel(previousWeatherTex, weatherSampler, uv, 0, 0.0);
  }
  let current = textureSampleLevel(weatherTex, weatherSampler, uv, 0, 0.0);
  if (weight >= 1.0) { return current; }
  let previous = textureSampleLevel(previousWeatherTex, weatherSampler, uv, 0, 0.0);
  return mix(previous, current, weight);
}
//>>else
//>>ifdef CLOUD_REGIONAL_WEATHER_COVERAGE
struct CloudCondensateFrame {
  coverageBounds: vec4<f32>,
  coverageParams: vec4<f32>,
  formationBounds: vec4<f32>,
  formationParams: vec4<f32>,
  condensateBounds: vec4<f32>,
  condensateDims: vec4<f32>,
  condensateFlags: vec4<f32>,
  columnCenterHigh: vec4<f32>,
  columnCenterLow: vec4<f32>,
  lonEdgePlanes: array<vec4<f32>, 21>,
  latEdgePlanes: array<vec4<f32>, 15>,
};
@group(0) @binding(21) var<uniform> cloudCondensateFrame: CloudCondensateFrame;
fn cloudRegionalWrapPi(rad: f32) -> f32 {
  let twoPi = 6.283185307179586;
  let shifted = rad + 3.141592653589793;
  return shifted - floor(shifted / twoPi) * twoPi - 3.141592653589793;
}
fn cloudRegionalLonLat(worldPos: vec3<f32>, eqRadius: f32, polarRadius: f32) -> vec2<f32> {
  let axialSq = worldPos.x * worldPos.x + worldPos.y * worldPos.y;
  let lon = select(0.0, atan2(worldPos.y, worldPos.x), axialSq > 1e-12);
  let invEq2 = 1.0 / max(eqRadius * eqRadius, 1.0);
  let invPol2 = 1.0 / max(polarRadius * polarRadius, 1.0);
  let nx = worldPos.x * invEq2;
  let ny = worldPos.y * invEq2;
  let nz = worldPos.z * invPol2;
  let horiz = max(sqrt(nx * nx + ny * ny), 1e-20);
  return vec2<f32>(lon, atan2(nz, horiz));
}
fn cloudRegionalSectorCoord(lonLat: vec2<f32>, bounds: vec4<f32>, featherFrac: f32) -> vec3<f32> {
  let spanLon = max(bounds.z, 1e-6);
  let spanLat = max(bounds.w, 1e-6);
  let u = 0.5 + cloudRegionalWrapPi(lonLat.x - bounds.x) / spanLon;
  let v = 1.0 - (lonLat.y - bounds.y) / spanLat;
  if (u < 0.0 || u > 1.0 || v < 0.0 || v > 1.0) {
    return vec3<f32>(u, v, 0.0);
  }
  let f = clamp(featherFrac, 1e-4, 0.45);
  let edgeT = clamp(min(min(u, 1.0 - u), min(v, 1.0 - v)) / f, 0.0, 1.0);
  return vec3<f32>(u, v, 0.5 - 0.5 * cos(3.141592653589793 * edgeT));
}
//>>else
//>>ifdef CLOUD_REGIONAL_CONDENSATE
struct CloudCondensateFrame {
  coverageBounds: vec4<f32>,
  coverageParams: vec4<f32>,
  formationBounds: vec4<f32>,
  formationParams: vec4<f32>,
  condensateBounds: vec4<f32>,
  condensateDims: vec4<f32>,
  condensateFlags: vec4<f32>,
  columnCenterHigh: vec4<f32>,
  columnCenterLow: vec4<f32>,
  lonEdgePlanes: array<vec4<f32>, 21>,
  latEdgePlanes: array<vec4<f32>, 15>,
};
@group(0) @binding(21) var<uniform> cloudCondensateFrame: CloudCondensateFrame;
fn cloudRegionalWrapPi(rad: f32) -> f32 {
  let twoPi = 6.283185307179586;
  let shifted = rad + 3.141592653589793;
  return shifted - floor(shifted / twoPi) * twoPi - 3.141592653589793;
}
fn cloudRegionalLonLat(worldPos: vec3<f32>, eqRadius: f32, polarRadius: f32) -> vec2<f32> {
  let axialSq = worldPos.x * worldPos.x + worldPos.y * worldPos.y;
  let lon = select(0.0, atan2(worldPos.y, worldPos.x), axialSq > 1e-12);
  let invEq2 = 1.0 / max(eqRadius * eqRadius, 1.0);
  let invPol2 = 1.0 / max(polarRadius * polarRadius, 1.0);
  let nx = worldPos.x * invEq2;
  let ny = worldPos.y * invEq2;
  let nz = worldPos.z * invPol2;
  let horiz = max(sqrt(nx * nx + ny * ny), 1e-20);
  return vec2<f32>(lon, atan2(nz, horiz));
}
fn cloudRegionalSectorCoord(lonLat: vec2<f32>, bounds: vec4<f32>, featherFrac: f32) -> vec3<f32> {
  let spanLon = max(bounds.z, 1e-6);
  let spanLat = max(bounds.w, 1e-6);
  let u = 0.5 + cloudRegionalWrapPi(lonLat.x - bounds.x) / spanLon;
  let v = 1.0 - (lonLat.y - bounds.y) / spanLat;
  if (u < 0.0 || u > 1.0 || v < 0.0 || v > 1.0) {
    return vec3<f32>(u, v, 0.0);
  }
  let f = clamp(featherFrac, 1e-4, 0.45);
  let edgeT = clamp(min(min(u, 1.0 - u), min(v, 1.0 - v)) / f, 0.0, 1.0);
  return vec3<f32>(u, v, 0.5 - 0.5 * cos(3.141592653589793 * edgeT));
}
//>>else
//>>ifdef CLOUD_REGIONAL_FORMATION_GUIDE
struct CloudCondensateFrame {
  coverageBounds: vec4<f32>,
  coverageParams: vec4<f32>,
  formationBounds: vec4<f32>,
  formationParams: vec4<f32>,
  condensateBounds: vec4<f32>,
  condensateDims: vec4<f32>,
  condensateFlags: vec4<f32>,
  columnCenterHigh: vec4<f32>,
  columnCenterLow: vec4<f32>,
  lonEdgePlanes: array<vec4<f32>, 21>,
  latEdgePlanes: array<vec4<f32>, 15>,
};
@group(0) @binding(21) var<uniform> cloudCondensateFrame: CloudCondensateFrame;
fn cloudRegionalWrapPi(rad: f32) -> f32 {
  let twoPi = 6.283185307179586;
  let shifted = rad + 3.141592653589793;
  return shifted - floor(shifted / twoPi) * twoPi - 3.141592653589793;
}
fn cloudRegionalLonLat(worldPos: vec3<f32>, eqRadius: f32, polarRadius: f32) -> vec2<f32> {
  let axialSq = worldPos.x * worldPos.x + worldPos.y * worldPos.y;
  let lon = select(0.0, atan2(worldPos.y, worldPos.x), axialSq > 1e-12);
  let invEq2 = 1.0 / max(eqRadius * eqRadius, 1.0);
  let invPol2 = 1.0 / max(polarRadius * polarRadius, 1.0);
  let nx = worldPos.x * invEq2;
  let ny = worldPos.y * invEq2;
  let nz = worldPos.z * invPol2;
  let horiz = max(sqrt(nx * nx + ny * ny), 1e-20);
  return vec2<f32>(lon, atan2(nz, horiz));
}
fn cloudRegionalSectorCoord(lonLat: vec2<f32>, bounds: vec4<f32>, featherFrac: f32) -> vec3<f32> {
  let spanLon = max(bounds.z, 1e-6);
  let spanLat = max(bounds.w, 1e-6);
  let u = 0.5 + cloudRegionalWrapPi(lonLat.x - bounds.x) / spanLon;
  let v = 1.0 - (lonLat.y - bounds.y) / spanLat;
  if (u < 0.0 || u > 1.0 || v < 0.0 || v > 1.0) {
    return vec3<f32>(u, v, 0.0);
  }
  let f = clamp(featherFrac, 1e-4, 0.45);
  let edgeT = clamp(min(min(u, 1.0 - u), min(v, 1.0 - v)) / f, 0.0, 1.0);
  return vec3<f32>(u, v, 0.5 - 0.5 * cos(3.141592653589793 * edgeT));
}
//>>endif
//>>endif
//>>endif
//>>ifdef CLOUD_REGIONAL_WEATHER_COVERAGE
@group(0) @binding(29) var regionalWeatherArrayTex: texture_2d_array<f32>;
//>>else
//>>ifdef CLOUD_REGIONAL_FORMATION_GUIDE
@group(0) @binding(29) var regionalWeatherArrayTex: texture_2d_array<f32>;
//>>endif
//>>endif
//>>ifdef CLOUD_REGIONAL_CONDENSATE
@group(0) @binding(20) var regionalCondensateTex: texture_3d<f32>;
//>>endif
//>>ifdef CLOUD_REGIONAL_WEATHER_COVERAGE
fn cloudRegionalCoverageSample(worldPos: vec3<f32>) -> vec2<f32> {
  if (cloudCondensateFrame.coverageParams.x < 0.5) {
    return vec2<f32>(0.0);
  }
  let lonLat = cloudRegionalLonLat(worldPos, cloud.planetRadius, cloud.planetPolarRadius);
  let sector = cloudRegionalSectorCoord(lonLat, cloudCondensateFrame.coverageBounds, cloudCondensateFrame.columnCenterLow.w);
  if (sector.z <= 0.0) {
    return vec2<f32>(0.0);
  }
  let halfTexel = 0.5 * max(cloudCondensateFrame.coverageParams.zw, vec2<f32>(1e-4));
  let safeUV = clamp(sector.xy, halfTexel, vec2<f32>(1.0) - halfTexel);
  let nearEdge = sector.xy / halfTexel;
  let farEdge = (vec2<f32>(1.0) - sector.xy) / halfTexel;
  let periodicLon = cloudCondensateFrame.coverageBounds.z >= 6.282;
  let supportU = select(clamp(min(nearEdge.x, farEdge.x), 0.0, 1.0), 1.0, periodicLon);
  let supportV = clamp(min(nearEdge.y, farEdge.y), 0.0, 1.0);
  let cellSupport = supportU * supportV;
  let alpha = clamp(cloudCondensateFrame.coverageParams.y, 0.0, 1.0);
  let s0 = textureSampleLevel(regionalWeatherArrayTex, cloudLutSampler, safeUV, 0, 0.0);
  let s1 = textureSampleLevel(regionalWeatherArrayTex, cloudLutSampler, safeUV, 1, 0.0);
  let s = mix(s0, s1, alpha);
  let validity = clamp(s.g, 0.0, 1.0);
  if (validity <= 1e-4 || cellSupport <= 1e-4) {
    return vec2<f32>(0.0);
  }
  let regCoverage = clamp(s.r / max(validity, 1e-4), 0.0, 1.0);
  let blend = clamp(validity * sector.z * cellSupport, 0.0, 1.0);
  return vec2<f32>(regCoverage, blend);
}

fn cloudRegionalCoverageOverride(worldPos: vec3<f32>, baseCoverage: f32) -> f32 {
  let regional = cloudRegionalCoverageSample(worldPos);
  return mix(baseCoverage, regional.x, regional.y);
}
//>>endif
//>>ifdef CLOUD_REGIONAL_FORMATION_GUIDE
fn cloudRegionalFormationFactor(worldPos: vec3<f32>, heightFraction: f32, deckBottom: f32, deckTop: f32, baseShape: f32) -> f32 {
  if (cloudCondensateFrame.formationParams.x < 0.5) {
    return 1.0;
  }
  let lonLat = cloudRegionalLonLat(worldPos, cloud.planetRadius, cloud.planetPolarRadius);
  let sector = cloudRegionalSectorCoord(lonLat, cloudCondensateFrame.formationBounds, cloudCondensateFrame.columnCenterLow.w);
  if (sector.z <= 0.0) {
    return 1.0;
  }
  let halfTexel = 0.5 * max(cloudCondensateFrame.coverageParams.zw, vec2<f32>(1e-4));
  let safeUV = clamp(sector.xy, halfTexel, vec2<f32>(1.0) - halfTexel);
  let nearEdge = sector.xy / halfTexel;
  let farEdge = (vec2<f32>(1.0) - sector.xy) / halfTexel;
  let periodicLon = cloudCondensateFrame.formationBounds.z >= 6.282;
  let supportU = select(clamp(min(nearEdge.x, farEdge.x), 0.0, 1.0), 1.0, periodicLon);
  let supportV = clamp(min(nearEdge.y, farEdge.y), 0.0, 1.0);
  let cellSupport = supportU * supportV;
  let alpha = clamp(cloudCondensateFrame.formationParams.z, 0.0, 1.0);
  let t0 = textureSampleLevel(regionalWeatherArrayTex, cloudLutSampler, safeUV, 2, 0.0);
  let t1 = textureSampleLevel(regionalWeatherArrayTex, cloudLutSampler, safeUV, 4, 0.0);
  let tend = mix(t0, t1, alpha);
  let sup = clamp(tend.a, 0.0, 1.0) * sector.z * cellSupport;
  if (sup <= 1e-4) {
    return 1.0;
  }
  let unpremul = clamp(tend.rgb / max(tend.a, 1e-4), vec3<f32>(0.0), vec3<f32>(1.0));
  let lowW = clamp(1.0 - heightFraction * 2.0, 0.0, 1.0);
  let highW = clamp(heightFraction * 2.0 - 1.0, 0.0, 1.0);
  let midW = clamp(1.0 - lowW - highW, 0.0, 1.0);
  var factor = clamp(unpremul.x * lowW + unpremul.y * midW + unpremul.z * highW, 0.0, 2.0);
  if (cloudCondensateFrame.formationParams.y > 0.5) {
    let r0 = textureSampleLevel(regionalWeatherArrayTex, cloudLutSampler, safeUV, 3, 0.0);
    let r1 = textureSampleLevel(regionalWeatherArrayTex, cloudLutSampler, safeUV, 5, 0.0);
    let h0 = (floor(r0.r * 255.0 + 0.5) + floor(r0.g * 255.0 + 0.5) * 256.0) * 0.5;
    let h1 = (floor(r1.r * 255.0 + 0.5) + floor(r1.g * 255.0 + 0.5) * 256.0) * 0.5;
    let upperTopM = mix(h0, h1, alpha);
    let sampleAltM = mix(deckBottom, deckTop, heightFraction);
    let topRetention = 1.0 - smoothstep(max(0.0, upperTopM - 350.0), upperTopM + 150.0, sampleAltM);
    factor *= topRetention;
  }
  let relief = clamp(cloudCondensateFrame.formationParams.w, 0.0, 1.0);
  if (relief > 0.0) {
    let topBand = smoothstep(0.65, 1.0, heightFraction);
    factor *= 1.0 - 0.55 * relief * topBand * clamp(1.0 - baseShape, 0.0, 1.0);
  }
  return mix(1.0, factor, sup);
}
//>>endif
//>>ifdef CLOUD_REGIONAL_CONDENSATE
fn cloudRayMayReachCondensate(rayOriginRelative: vec3<f32>, rayDir: vec3<f32>) -> bool {
  if (cloudCondensateFrame.condensateFlags.w < 0.5) {
    return false;
  }
  let centerRel = (cloudCondensateFrame.columnCenterHigh.xyz - cloud.encodedCameraHigh) +
    (cloudCondensateFrame.columnCenterLow.xyz - cloud.encodedCameraLow);
  let cosLat = clamp(cloudCondensateFrame.columnCenterHigh.w, 0.05, 1.0);
  let horizRadius = 0.75 * max(
    cloudCondensateFrame.condensateBounds.z * cosLat,
    cloudCondensateFrame.condensateBounds.w,
  ) * cloud.planetRadius + cloudCondensateFrame.condensateFlags.y + 8000.0;
  let toCenter = centerRel - rayOriginRelative;
  let proj = max(0.0, dot(toCenter, rayDir));
  let closest = toCenter - rayDir * proj;
  return dot(closest, closest) <= horizRadius * horizRadius;
}
fn cloudRegionalCondensateSample(worldPos: vec3<f32>, relativePos: vec3<f32>, deckBottom: f32, deckTop: f32, heightFraction: f32) -> vec2<f32> {
  if (cloudCondensateFrame.condensateFlags.w < 0.5) {
    return vec2<f32>(0.0);
  }
  let minH = cloudCondensateFrame.condensateDims.w;
  let maxH = max(minH + 1.0, cloudCondensateFrame.condensateFlags.y);
  let altM = mix(deckBottom, deckTop, heightFraction);
  if (altM < minH || altM > maxH) {
    return vec2<f32>(0.0);
  }
  let relHigh = cloudCondensateFrame.columnCenterHigh.xyz - cloud.encodedCameraHigh;
  let relLow = cloudCondensateFrame.columnCenterLow.xyz - cloud.encodedCameraLow;
  let offsetFromCol = (relativePos - relHigh) - relLow;
  let centerLat = cloudCondensateFrame.condensateBounds.y + 0.5 * cloudCondensateFrame.condensateBounds.w;
  let centerLon = cloudCondensateFrame.condensateBounds.x;
  let eastVec = vec3<f32>(-sin(centerLon), cos(centerLon), 0.0);
  let northVec = vec3<f32>(-sin(centerLat) * cos(centerLon), -sin(centerLat) * sin(centerLon), cos(centerLat));
  let cosLat = clamp(cloudCondensateFrame.columnCenterHigh.w, 0.05, 1.0);
  let dLon = dot(offsetFromCol, eastVec) / max(cloud.planetRadius * cosLat, 1.0);
  let dLat = dot(offsetFromCol, northVec) / max(cloud.planetPolarRadius, 1.0);
  let lonLat = vec2<f32>(centerLon + dLon, centerLat + dLat);
  let sector = cloudRegionalSectorCoord(lonLat, cloudCondensateFrame.condensateBounds, cloudCondensateFrame.columnCenterLow.w);
  if (sector.z <= 0.0) {
    return vec2<f32>(0.0);
  }
  let wFrac = clamp((altM - minH) / (maxH - minH), 0.0, 1.0);
  let verticalProfile = smoothstep(0.0, 0.12, wFrac) * (1.0 - 0.65 * smoothstep(0.88, 1.0, wFrac));
  let dims = max(cloudCondensateFrame.condensateDims.xyz, vec3<f32>(1.0));
  let halfVoxel = vec3<f32>(0.5) / dims;
  let uvw = clamp(vec3<f32>(sector.xy, wFrac), halfVoxel, vec3<f32>(1.0) - halfVoxel);
  let tap = textureSampleLevel(regionalCondensateTex, cloudNoiseSampler, uvw, 0.0);
  let sigma = max(0.0, tap.r) * 0.15 * verticalProfile;
  let policyWeight = select(0.85, 1.0, cloudCondensateFrame.condensateFlags.x >= 0.5 && tap.a > 0.5);
  let normDensity = clamp(sigma / max(cloud.absorptionCoeff, 1e-4), 0.0, 0.85);
  return vec2<f32>(normDensity, clamp(sector.z * policyWeight, 0.0, 1.0));
}
//>>endif
//>>endif
//>>ifdef CLOUD_REGIONAL_WEATHER_COVERAGE
fn cloudIsOrthographicProjection() -> bool {
  return abs(cloud.inverseProjection[3][3] - 1.0) < 1.0e-3 &&
    abs(cloud.inverseProjection[2][3]) < 1.0e-5 &&
    abs(cloud.inverseProjection[2][2]) > 1.0e-3 &&
    cloud.inverseProjection[3][2] < 0.0;
}
struct CloudResolvedRay {
  origin: vec3<f32>,
  dir: vec3<f32>,
  centerLow: vec3<f32>,
  orthoOffset: vec3<f32>,
  isOrtho: bool,
};
fn resolveCloudViewRayGeometry(
  rayOriginIn: vec3<f32>,
  rayDirIn: vec3<f32>,
  centerLowIn: vec3<f32>,
) -> CloudResolvedRay {
  if (cloudIsOrthographicProjection()) {
    let orthoDir = normalize(-cloud.inverseView[2].xyz);
    let orthoPlaneDist = max(-(cloud.inverseProjection[2][2] + cloud.inverseProjection[3][2]), 1.0e-4);
    let forwardCos = max(dot(rayDirIn, orthoDir), 1.0e-9);
    let orthoOffset = orthoPlaneDist * (rayDirIn / forwardCos - orthoDir) +
      max(cloud.nearPlane, 0.0) * orthoDir;
    return CloudResolvedRay(
      rayOriginIn + orthoOffset,
      orthoDir,
      centerLowIn - orthoOffset,
      orthoOffset,
      true,
    );
  }
  return CloudResolvedRay(rayOriginIn, rayDirIn, centerLowIn, vec3<f32>(0.0), false);
}
//>>endif
