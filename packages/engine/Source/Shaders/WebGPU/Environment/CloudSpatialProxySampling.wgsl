//>>ifdef CLOUD_SPATIAL_PROXY
fn cloudSpatialProxyPixel(p: vec2<i32>, size: vec2<i32>, deck: i32, level: i32) -> vec4<f32> {
  let x = ((p.x % size.x) + size.x) % size.x;
  return cloudSpatialProxyLoad(vec2<i32>(x, clamp(p.y, 0, size.y - 1)), deck, level);
}
fn cloudSpatialProxyLevel(uv: vec2<f32>, deck: i32, level: i32) -> vec4<f32> {
  let size = vec2<i32>(cloudSpatialProxyDimensions(level));
  let p = uv * vec2<f32>(size) - .5;
  let cell = vec2<i32>(floor(p));
  let t = fract(p);
  return mix(
    mix(cloudSpatialProxyPixel(cell, size, deck, level), cloudSpatialProxyPixel(cell + vec2<i32>(1, 0), size, deck, level), t.x),
    mix(cloudSpatialProxyPixel(cell + vec2<i32>(0, 1), size, deck, level), cloudSpatialProxyPixel(cell + vec2<i32>(1, 1), size, deck, level), t.x),
    t.y);
}
fn cloudSpatialProxyMoments(uv: vec2<f32>, deck: i32, lod: f32) -> vec4<f32> {
  let level = clamp(lod, 0.0, max(cloudSpatialProxyReadFrame().parameters.z - 1.0, 0.0));
  let lower = i32(floor(level));
  let a = cloudSpatialProxyLevel(uv, deck, lower);
  let upper = min(lower + 1, i32(cloudSpatialProxyReadFrame().parameters.z) - 1);
  if (upper == lower) { return a; }
  return mix(a, cloudSpatialProxyLevel(uv, deck, upper), fract(level));
}
fn cloudSpatialProxyNodes(moments: vec4<f32>) -> vec3<f32> {
  let occupied = max(moments.w, 1e-8);
  let mean = max(moments.x / occupied, 0.0);
  let second = max(moments.y / occupied, mean * mean);
  let variance = max(second - mean * mean, 0.0);
  if (variance < 1e-5) { return vec3<f32>(mean, mean, 0.0); }
  let sum = (moments.z / occupied - mean * second) / variance;
  let product = sum * mean - second;
  let root = sqrt(max(sum * sum - 4.0 * product, 0.0));
  let lower = clamp(.5 * (sum - root), 0.0, mean);
  let upper = max(.5 * (sum + root), mean);
  return vec3<f32>(lower, upper, clamp((mean - lower) / max(upper - lower, 1e-5), 0.0, 1.0));
}
fn cloudSpatialProxyFirstMoment(x: f32) -> f32 {
  if (x < .001) { return x * (.5 + x * (-.3333333333333333 + x * .125)); }
  return (1.0 - exp(-x)) / x - exp(-x);
}
fn cloudSpatialProxyCentroid(moments: vec4<f32>, opticalScale: f32) -> f32 {
  let opacity = 1.0 - cloudMomentTransmittance(moments, opticalScale);
  if (opacity <= 1e-6) { return .5; }
  let nodes = cloudSpatialProxyNodes(moments);
  let moment = clamp(moments.w, 0.0, 1.0) * mix(
    cloudSpatialProxyFirstMoment(max(nodes.x * opticalScale, 0.0)),
    cloudSpatialProxyFirstMoment(max(nodes.y * opticalScale, 0.0)), nodes.z);
  return clamp(moment / opacity, 0.0, 1.0);
}
//>>else
//>>endif
