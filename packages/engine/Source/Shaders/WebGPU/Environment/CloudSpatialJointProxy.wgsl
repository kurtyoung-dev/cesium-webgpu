//>>ifdef CLOUD_SPATIAL_PROXY
//>>ifdef CLOUD_JOINT_SPATIAL_PROXY
var<private> cloudSpatialJointRays: array<CloudSpatialProxyRay, 3>;
var<private> cloudSpatialJointActive: bool = false;
var<private> cloudSpatialJointBlend: f32 = 0.0;

fn cloudSpatialJointConditional(including: f32, above: f32) -> f32 {
  if (above <= 1e-6) { return 1.0; }
  return clamp(including / above, 0.0, 1.0);
}
fn cloudSpatialJointTransfer(own: f32, ownEnd: f32, conditionalEnd: f32, fraction: f32) -> f32 {
  let opacity = 1.0 - ownEnd;
  if (opacity <= 1e-6) { return mix(1.0, conditionalEnd, clamp(fraction, 0.0, 1.0)); }
  let shape = clamp((1.0 - own) / opacity, 0.0, 1.0);
  return clamp(1.0 - (1.0 - conditionalEnd) * shape, conditionalEnd, 1.0);
}
fn cloudSpatialProxyTransfer(proxy: CloudSpatialProxyRay, fraction: f32) -> f32 {
  let own = cloudMomentTransmittance(proxy.moments, proxy.opticalScale * fraction);
  if (proxy.conditionalEnd < 0.0) { return own; }
  return cloudSpatialJointTransfer(own, cloudMomentTransmittance(proxy.moments, proxy.opticalScale),
    proxy.conditionalEnd, fraction);
}

fn cloudSpatialProxyPrepareJoint(ray: vec3<f32>, sceneDepth: f32) {
  cloudSpatialJointActive = false;
  cloudSpatialJointBlend = 0.0;
  if (!multiDeckEnabled() || !highPrecisionEnabled() || cloudSpatialProxyFrame.options.x < .5 ||
      textureNumLayers(cloudSpatialProxyTexture) < 6u) { return; }
  let bounds = array<vec2<f32>, 3>(cloud.deckBoundsLow, cloud.deckBoundsMid, cloud.deckBoundsHigh);
  // Optical depths add even where altitude ranges overlap; radiance follows
  // the renderer's existing order of layer entries.
  if (bounds[0].x > bounds[1].x || bounds[1].x > bounds[2].x ||
      bounds[0].y > bounds[1].y || bounds[1].y > bounds[2].y ||
      cloud.cameraGeodeticHeight <= bounds[2].y) { return; }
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
  var starts = array<f32, 3>(0.0, 0.0, 0.0);
  var ends = starts;
  var normalization = 0.0;
  for (var deck = 0; deck < 3; deck++) {
    if (bounds[deck].y <= bounds[deck].x) { return; }
    let inner = rayEllipsoidIntersectRTE(ray, -cloud.encodedCameraHigh, -cloud.encodedCameraLow, cloudShellAxes(bounds[deck].x));
    let outer = rayEllipsoidIntersectRTE(ray, -cloud.encodedCameraHigh, -cloud.encodedCameraLow, cloudShellAxes(bounds[deck].y));
    starts[deck] = max(outer.x, 0.0);
    ends[deck] = inner.x;
    if (outer.x < 0.0 || inner.x <= starts[deck] || ends[deck] > limit + 1.0) { return; }
    normalization += bounds[deck].y - bounds[deck].x;
  }
  let stackHeight = bounds[2].y - bounds[0].x;
  let slant = (ends[0] - starts[2]) / max(stackHeight, 1.0);
  for (var deck = 0; deck < 3; deck++) {
    let actual = (ends[deck] - starts[deck]) / (bounds[deck].y - bounds[deck].x);
    if (abs(actual - slant) > .01 * max(slant, 1.0)) { return; }
  }
  let middle = (starts[2] + ends[0]) * .5;
  let relative = ray * middle;
  let world = (relative - -cloud.encodedCameraHigh) - -cloud.encodedCameraLow;
  let radius = max(length(world), 1.0);
  let up = normalize(world / (cloudShellAxes(0.0) * cloudShellAxes(0.0)));
  let footprint = cloudViewPixelFootprint(middle, cloud.inverseProjection[1].y, cloud.resolution.y);
//>>ifdef CLOUD_WEATHER_FORMATIONS
  let period = 1.0 / max(CLOUD_DENSITY_WORLD_TO_NOISE * cloud.puffSize * CLOUD_DENSITY_WARP_RATIO, 1e-8);
//>>else
  let period = 1.0 / max(CLOUD_DENSITY_WORLD_TO_NOISE * cloud.puffSize, 1e-8);
//>>endif
  let weights = cloudSpatialProxyWeight(footprint, period, dot(ray, up), middle, length(world.xy) / radius);
  let cosine = abs(dot(ray, up));
  let cell = cloudSpatialProxyCellAtLatitude(length(world.xy) / radius);
  let texel = max(cell.x, cell.y);
  // A shared vertical population is unsuitable when the layers project to
  // substantially different geographic footprints.
  let parallax = stackHeight * sqrt(max(1.0 - cosine * cosine, 0.0)) / max(cosine, .01);
  if (weights.x <= 0.0 || parallax > .125 * max(texel, footprint)) { return; }
  let uv = vec2<f32>(atan2(world.y, world.x) / 6.283185307179586 + .5,
    .5 - asin(clamp(world.z / radius, -1.0, 1.0)) / 3.141592653589793);
  let lod = log2(max(footprint / max(texel, 1.0), 1.0));
  var own = array<vec4<f32>, 3>(vec4<f32>(0.0), vec4<f32>(0.0), vec4<f32>(0.0));
  var prefix = array<f32, 3>(1.0, 1.0, 1.0);
  for (var deck = 0; deck < 3; deck++) {
    own[deck] = cloudSpatialProxyMoments(uv, deck, lod);
    // A missed finite quadrature is not an empty-volume certificate.
    if (!(own[deck].x > 0.0) || !(own[deck].w > 1e-6)) { return; }
    prefix[deck] = cloudMomentTransmittance(cloudSpatialProxyMoments(uv, deck + 3, lod),
      max(effectiveAbsorption(), 0.0) * slant * normalization);
  }
  prefix[2] = clamp(prefix[2], 0.0, 1.0);
  prefix[1] = clamp(prefix[1], 0.0, prefix[2]);
  prefix[0] = clamp(prefix[0], 0.0, prefix[1]);
  for (var deck = 0; deck < 3; deck++) {
    var above = 1.0;
    if (deck < 2) { above = prefix[deck + 1]; }
    var proxy: CloudSpatialProxyRay;
    proxy.moments = own[deck];
    proxy.blend = weights.x;
    proxy.impostor = weights.y;
    proxy.steps = select(max(2, i32(cloudSpatialProxyFrame.options.w)), 1, weights.y >= 1.0);
    proxy.opticalScale = max(effectiveAbsorption(), 0.0) * (ends[deck] - starts[deck]);
    proxy.centroid = mix(starts[deck], ends[deck], cloudSpatialProxyCentroid(own[deck], proxy.opticalScale));
    let height = ellipsoidShellHeightFractionRTE(ray * proxy.centroid, -cloud.encodedCameraHigh, -cloud.encodedCameraLow,
      vec3<f32>(1.0) / cloudShellAxes(bounds[deck].x), vec3<f32>(1.0) / cloudShellAxes(bounds[deck].y));
    proxy.altitude = mix(bounds[deck].x, bounds[deck].y, height);
    proxy.uv = uv; proxy.lod = lod;
    proxy.conditionalEnd = cloudSpatialJointConditional(prefix[deck], above);
    cloudSpatialJointRays[deck] = proxy;
  }
  cloudSpatialJointActive = true;
  cloudSpatialJointBlend = weights.x;
}
fn cloudSpatialProxyJointForDeck(start: f32, end: f32, fullEnd: f32, bottom: f32, top: f32) -> CloudSpatialProxyRay {
  var empty: CloudSpatialProxyRay;
  empty.steps = 1;
  empty.conditionalEnd = -1.0;
  if (!cloudSpatialJointActive || end <= start || end + 1.0 < fullEnd) { return empty; }
  let bounds = array<vec2<f32>, 3>(cloud.deckBoundsLow, cloud.deckBoundsMid, cloud.deckBoundsHigh);
  for (var deck = 0; deck < 3; deck++) {
    if (abs(bottom - bounds[deck].x) < .5 && abs(top - bounds[deck].y) < .5) { return cloudSpatialJointRays[deck]; }
  }
  return empty;
}
//>>else
//>>endif
//>>else
//>>endif
