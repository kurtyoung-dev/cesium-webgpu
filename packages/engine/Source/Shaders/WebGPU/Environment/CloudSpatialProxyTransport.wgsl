//>>ifdef CLOUD_SPATIAL_PROXY
//>>ifdef CLOUD_JOINT_SPATIAL_PROXY
//>>else
fn cloudSpatialProxyTransfer(proxy: CloudSpatialProxyRay, fraction: f32) -> f32 {
  return cloudMomentTransmittance(proxy.moments, proxy.opticalScale * fraction);
}
//>>endif
fn cloudSpatialProxySource(proxy: CloudSpatialProxyRay, relative: vec3<f32>,
  ray: vec3<f32>, bottom: f32, top: f32, sun: vec3<f32>) -> vec4<f32> {
  let world = (relative + cloud.encodedCameraHigh) + cloud.encodedCameraLow;
  let height = ellipsoidShellHeightFractionRTE(relative, -cloud.encodedCameraHigh,
    -cloud.encodedCameraLow, vec3<f32>(1.0) / cloudShellAxes(bottom),
    vec3<f32>(1.0) / cloudShellAxes(top));
  let solar = cloudSpatialProxySunDepth(proxy, relative, height, bottom, top, sun);
  if (solar.y <= 0.0) { return vec4<f32>(0.0); }
  var material = vec4<f32>(height, height, 0.0, genusForwardG());
//>>ifdef CLOUD_JOINT_SPATIAL_PROXY
  // Joint layers contain own and prefix moments, never a material plane.
  let macroSample = cloudMacroSampleAt(world, cloudDensityCoordinatesAtRelative(relative),
    cloudMorphologyCoordinateAtRelative(relative), height, bottom, top, 0.0);
  let density = max(proxy.moments.x / max(proxy.moments.w, 1e-8), 0.0);
  material.z = pow(clamp(1.0 - density * 3.0, 0.0, 1.0), 2.0);
//>>ifdef CLOUD_WEATHER_VERTICAL
  material.x = macroSample.profileHeight;
//>>else
//>>endif
//>>ifdef CLOUD_WEATHER_MATERIAL
  material.w = macroSample.material.fibrePhase.w;
//>>else
//>>endif
//>>else
  material = cloudSpatialProxyMoments(proxy.uv, 1, proxy.lod) / max(proxy.moments.x, 1e-8);
//>>endif
  let profileHeight = clamp(material.x, 0.0, 1.0);
  let cosTheta = dot(ray, sun);
  let scattering = multiScatterLight(solar.x, cosTheta, cloud.powderStrength,
    i32((u32(cloud.qualityFlags) >> QF_OCTAVES_SHIFT) & 7u),
//>>ifdef CLOUD_WEATHER_MATERIAL
    material.w,
//>>else
//>>endif
  );
  let albedo = mix(cloud.cloudBaseColor, cloud.cloudTopColor, profileHeight);
  let ambientColors = cloudSpatialProxyAmbientColors(world, sun);
  let ambient = max(mix(ambientColors[0], ambientColors[1], profileHeight) * cloud.ambientIntensity,
    vec3<f32>(max(cloud.ambientFloor, 0.0)));
  let tint = specialShadeTint(cloudMorphologyCoordinateAtRelative(relative), profileHeight, cosTheta);
  let direct = scattering + cloud.silverLiningIntensity * clamp(material.z, 0.0, 1.0);
  return vec4<f32>((albedo * cloudLocalSunlight(world, sun) * direct * cloud.sunIntensity +
    ambient * cloudLocalDaylight(world, sun)) * tint, 1.0);
}
struct CloudSpatialProxyDeck { color: vec4<f32>, valid: bool, blend: f32, }
fn cloudSpatialProxyIntegrateDeck(rayOrigin: vec3<f32>, ray: vec3<f32>, sceneDepth: f32,
  bottom: f32, top: f32) -> CloudSpatialProxyDeck {
  let empty = CloudSpatialProxyDeck(vec4<f32>(0.0), false, 0.0);
  if (!highPrecisionEnabled() || cloud.cameraGeodeticHeight <= top || top <= bottom) { return empty; }
  let inner = rayEllipsoidIntersectRTE(ray, -cloud.encodedCameraHigh, -cloud.encodedCameraLow, cloudShellAxes(bottom));
  let outer = rayEllipsoidIntersectRTE(ray, -cloud.encodedCameraHigh, -cloud.encodedCameraLow, cloudShellAxes(top));
  let start = max(outer.x, 0.0);
  let end = inner.x;
  var limit = 1e30;
//>>ifdef CLOUD_REVERSE_Z_DEPTH
  if (sceneDepth > 0.0) {
    let forward = normalize(-cloud.inverseView[2].xyz);
    let safeNear = max(cloud.nearPlane, 1.0e-4);
    let safeFar = max(cloud.farPlane, safeNear + 1.0);
    let nearOverFar = safeNear / safeFar;
    let eyeDist = safeNear / max(nearOverFar + sceneDepth * (1.0 - nearOverFar), 1.0e-12);
    limit = eyeDist / max(dot(ray, forward), 1e-6);
  }
//>>else
  if (sceneDepth < .999999) {
    let forward = normalize(-cloud.inverseView[2].xyz);
    limit = logDepthToEyeDistance(sceneDepth, cloud.nearPlane, cloud.farPlane) / max(dot(ray, forward), 1e-6);
  }
//>>endif
  if (cloud.maxRayDistance > 0.0) { limit = min(limit, cloud.maxRayDistance); }
  if (outer.x < 0.0 || end <= start || end > limit + 1.0) { return empty; }
  let proxy = cloudSpatialProxyForRay(ray, start, end, end, bottom, top);
  if (proxy.blend <= 0.0) { return empty; }
  let sun = normalize(cloud.sunDirection);
  var color = vec3<f32>(0.0); var distanceMoment = 0.0; var altitudeMoment = 0.0;
  let steps = clamp(proxy.steps, 1, 16);
  for (var i = 0; i < steps; i++) {
    let a = f32(i) / f32(steps); let b = f32(i + 1) / f32(steps);
    let distance = select(mix(start, end, (a + b) * .5), proxy.centroid, steps == 1);
    let source = cloudSpatialProxySource(proxy, ray * distance, ray, bottom, top, sun);
    if (source.a <= 0.0) { return empty; }
    let weight = max(cloudSpatialProxyTransfer(proxy, a) - cloudSpatialProxyTransfer(proxy, b), 0.0);
    color += source.rgb * weight; distanceMoment += distance * weight; altitudeMoment += proxy.altitude * weight;
  }
  let resolved = cloudResolveDeck(rayOrigin, ray, sun, start, end, bottom, top, color,
    cloudSpatialProxyTransfer(proxy, 1.0), distanceMoment, altitudeMoment);
  return CloudSpatialProxyDeck(vec4<f32>(resolved.rgb * resolved.a, resolved.a), true, proxy.blend);
}
fn cloudSpatialProxyView(rayOrigin: vec3<f32>, ray: vec3<f32>, sceneDepth: f32) -> CloudSpatialProxyDeck {
  let empty = CloudSpatialProxyDeck(vec4<f32>(0.0), false, 0.0);
  if (cloudSpatialProxyReadFrame().options.x < .5) { return empty; }
//>>ifdef CLOUD_JOINT_SPATIAL_PROXY
  cloudSpatialProxyPrepareJoint(ray, sceneDepth);
  if (!cloudSpatialJointActive) { return empty; }
  let bounds = array<vec2<f32>, 3>(cloud.deckBoundsLow, cloud.deckBoundsMid, cloud.deckBoundsHigh);
  var color = vec4<f32>(0.0);
  for (var i = 2; i >= 0; i--) {
    let deck = cloudSpatialProxyIntegrateDeck(rayOrigin, ray, sceneDepth, bounds[i].x, bounds[i].y);
    if (!deck.valid) { return empty; }
    color += deck.color * (1.0 - color.a);
  }
  return CloudSpatialProxyDeck(color, true, cloudSpatialJointBlend);
//>>else
//>>ifdef CLOUD_WEATHER_POPULATIONS
  let bounds = cloudPopulationUnionBounds();
//>>else
//>>ifdef CLOUD_WEATHER_VERTICAL
  let bounds = cloud.deckBoundsLow;
//>>else
  let bounds = vec2<f32>(cloud.cloudLayerBottom, cloud.cloudLayerTop);
//>>endif
//>>endif
  return cloudSpatialProxyIntegrateDeck(rayOrigin, ray, sceneDepth, bounds.x, bounds.y);
//>>endif
}
fn cloudSpatialProxyBlend(detailed: vec4<f32>, distant: vec4<f32>, weight: f32) -> vec4<f32> {
  return mix(detailed, distant, clamp(weight, 0.0, 1.0));
}
fn integrateCloudView(rayOrigin: vec3<f32>, rayDir: vec3<f32>, sceneDepth: f32,
  centerHigh: vec3<f32>, centerLow: vec3<f32>, marchSamplePhase: f32) -> CloudViewResult {
  let distant = cloudSpatialProxyView(rayOrigin, rayDir, sceneDepth);
  if (!distant.valid || distant.blend <= 0.0) {
    return integrateCloudViewDetailed(rayOrigin, rayDir, sceneDepth, centerHigh, centerLow, marchSamplePhase);
  }
  if (distant.blend >= 1.0) { return CloudViewResult(distant.color.rgb, distant.color.a); }
  let detailed = integrateCloudViewDetailed(rayOrigin, rayDir, sceneDepth, centerHigh, centerLow, marchSamplePhase);
  let color = cloudSpatialProxyBlend(vec4<f32>(detailed.radiance, detailed.alpha), distant.color, distant.blend);
  return CloudViewResult(color.rgb, color.a);
}
//>>else
//>>endif
