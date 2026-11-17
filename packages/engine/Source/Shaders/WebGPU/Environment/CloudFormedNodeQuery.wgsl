// The regional program uses the otherwise reserved query row as its radial domain.
fn cloudFormedNodeDomain() -> vec4<f32> {
  return cloudSpatialProxyReadFrame().reserved;
}
fn cloudFormedNodeDomainValid(domain: vec4<f32>) -> bool {
  return domain.x >= 0.0 && domain.x < 1.0 && domain.y >= 0.0 &&
    domain.z > 0.0 && domain.z <= 1.0 && domain.w > 0.0 &&
    domain.w <= 1.0 && domain.y + domain.w <= 1.0 &&
    !(domain.z == 1.0 && domain.w == 1.0);
}
fn cloudFormedNodeLocalUV(uv: vec2<f32>) -> vec2<f32> {
  let domain = cloudFormedNodeDomain();
  return vec2<f32>(fract(uv.x - domain.x), uv.y - domain.y) / domain.zw;
}
fn cloudFormedNodeFilterInside(uv: vec2<f32>, lod: f32) -> bool {
  let domain = cloudFormedNodeDomain();
  if (!cloudFormedNodeDomainValid(domain) || !(lod >= 0.0)) { return false; }
  let local = cloudFormedNodeLocalUV(uv);
  let upper = i32(clamp(ceil(lod), 0.0,
    max(cloudSpatialProxyReadFrame().parameters.z - 1.0, 0.0)));
  let size = vec2<f32>(cloudSpatialProxyDimensions(upper));
  // One complete cell keeps all bilinear taps within the admitted field.
  let margin = vec2<f32>(1.0) / size + vec2<f32>(0.000003814697265625) / domain.zw;
  let longitude = domain.z == 1.0 || (local.x > margin.x && local.x < 1.0 - margin.x);
  return longitude && local.y > margin.y && local.y < 1.0 - margin.y;
}
fn cloudFormedNodeCellSize(latitudeCosine: f32, level: i32) -> vec2<f32> {
  let domain = cloudFormedNodeDomain();
  let top = max(max(max(cloud.cloudLayerTop, cloud.deckBoundsLow.y),
    max(cloud.deckBoundsMid.y, cloud.deckBoundsHigh.y)), 0.0);
  return cloudSpatialProxyCellSize(vec2<f32>(cloudSpatialProxyDimensions(level)) / domain.zw,
    vec2<f32>(cloud.planetRadius, cloud.planetPolarRadius) + vec2<f32>(top), latitudeCosine);
}
fn cloudSpatialProxyCellAtLatitude(latitudeCosine: f32) -> vec2<f32> {
  return cloudFormedNodeCellSize(latitudeCosine, 0);
}
fn cloudSpatialProxyPixel(p: vec2<i32>, size: vec2<i32>, deck: i32, level: i32) -> vec4<f32> {
  if (cloudFormedNodeDomain().z == 1.0) {
    return cloudSpatialProxyPixelGlobal(p, size, deck, level);
  }
  return cloudSpatialProxyLoad(clamp(p, vec2<i32>(0), size - vec2<i32>(1)), deck, level);
}
fn cloudSpatialProxyMoments(uv: vec2<f32>, deck: i32, lod: f32) -> vec4<f32> {
  if (!cloudFormedNodeFilterInside(uv, lod)) { return vec4<f32>(0.0); }
  return cloudSpatialProxyMomentsGlobal(cloudFormedNodeLocalUV(uv), deck, lod);
}
// A sufficient test for a whole world-space support ball. Rejection keeps detail.
fn cloudFormedNodeCapsuleInside(center: vec3<f32>, support: f32) -> bool {
  let domain = cloudFormedNodeDomain();
  let radius = length(center);
  if (!cloudFormedNodeDomainValid(domain) || !(support >= 0.0) || !(support < radius)) { return false; }
  // The lower adjacent pi keeps both trigonometric arguments inside [-pi, pi].
  let pi = 3.141592502593994;
  let unit = 0.00000011920928955078125;
  let gamma = (32.0 * unit) / (1.0 - 32.0 * unit);
  let angleError = 4.0 * pi * gamma *
    (0.5 + abs(domain.x) + abs(domain.y) + abs(domain.z) + abs(domain.w));
  let trigError = 0.00048828125 + angleError;
  let error = trigError * (abs(center.x) + abs(center.y) + abs(center.z)) +
    4.0 * gamma * (radius + support);
  let margin = support + error;
  let west = (domain.x - 0.5) * (2.0 * pi);
  let east = (fract(domain.x + domain.z) - 0.5) * (2.0 * pi);
  let left = dot(vec2<f32>(-sin(west), cos(west)), center.xy);
  let right = dot(vec2<f32>(sin(east), -cos(east)), center.xy);
  let longitude = (domain.z <= 0.5 && left > margin && right > margin) ||
    (domain.z > 0.5 && (left > margin || right > margin));
  if (domain.z < 1.0 && !longitude) { return false; }
  let north = (0.5 - domain.y) * pi;
  let south = (0.5 - (domain.y + domain.w)) * pi;
  let parallel = length(center.xy);
  let northDistance = sin(north) * parallel - cos(north) * center.z;
  let southDistance = cos(south) * center.z - sin(south) * parallel;
  return northDistance > margin && southDistance > margin;
}
fn cloudSpatialProxyForRay(rayDir: vec3<f32>, start: f32, end: f32, fullEnd: f32,
  bottom: f32, top: f32) -> CloudSpatialProxyRay {
  var result = cloudSpatialProxyForRayGlobal(rayDir, start, end, fullEnd, bottom, top);
  if (!(result.blend > 0.0 && result.blend <= 1.0)) {
    result.blend = 0.0; result.impostor = 0.0; return result;
  }
  let middle = (start + end) * 0.5;
  let world = (rayDir * middle - -cloud.encodedCameraHigh) - -cloud.encodedCameraLow;
  let radius = length(world);
  let upper = i32(clamp(ceil(result.lod), 0.0,
    max(cloudSpatialProxyReadFrame().parameters.z - 1.0, 0.0)));
  let cell = cloudFormedNodeCellSize(length(world.xy) / max(radius, 1.0), upper);
  let unit = 0.00000011920928955078125;
  let gamma = (32.0 * unit) / (1.0 - 32.0 * unit);
  let coordinateMagnitude = length(abs(cloud.encodedCameraHigh) + abs(cloud.encodedCameraLow) +
    abs(rayDir) * max(abs(start), abs(end)));
  let rounding = 4.0 * gamma * (coordinateMagnitude + radius);
  let support = abs(end - start) * 0.5 * length(rayDir) + length(cell) + rounding;
  if (!cloudFormedNodeFilterInside(result.uv, result.lod) ||
      !cloudFormedNodeCapsuleInside(world, support)) {
    result.blend = 0.0; result.impostor = 0.0;
  }
  return result;
}
