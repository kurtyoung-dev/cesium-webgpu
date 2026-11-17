@group(0) @binding(0) var proxyMipSource: texture_2d_array<f32>;
@group(0) @binding(1) var proxyMipOutput: texture_storage_2d_array<rgba32float, write>;
fn cloudSpatialProxyMipWeights(height: f32, y: f32) -> vec2<f32> {
  if (height <= 1.0) { return vec2<f32>(1.0, 0.0); }
  let north = sin(3.141592653589793 * (0.5 - y / height));
  let middle = sin(3.141592653589793 * (0.5 - (y + 1.0) / height));
  let south = sin(3.141592653589793 * (0.5 - (y + 2.0) / height));
  return vec2<f32>(north - middle, middle - south);
}
fn cloudSpatialProxyMipCombine(a: vec4<f32>, b: vec4<f32>, c: vec4<f32>, d: vec4<f32>, height: f32, row: f32) -> vec4<f32> {
  let weights = cloudSpatialProxyMipWeights(height, row);
  return ((a + b) * weights.x + (c + d) * weights.y) / max(2.0 * (weights.x + weights.y), 1e-12);
}
@compute @workgroup_size(8, 4, 1)
fn cloudSpatialProxyMipMain(@builtin(global_invocation_id) id: vec3<u32>) {
  let size = textureDimensions(proxyMipOutput);
  if (id.x >= size.x || id.y >= size.y || id.z >= textureNumLayers(proxyMipSource)) { return; }
  let sourceSize = textureDimensions(proxyMipSource);
  let p = vec2<i32>(id.xy * 2u);
  let limit = vec2<i32>(sourceSize) - vec2<i32>(1);
  let a = textureLoad(proxyMipSource, min(p, limit), i32(id.z), 0);
  let b = textureLoad(proxyMipSource, min(p + vec2<i32>(1, 0), limit), i32(id.z), 0);
  let c = textureLoad(proxyMipSource, min(p + vec2<i32>(0, 1), limit), i32(id.z), 0);
  let d = textureLoad(proxyMipSource, min(p + vec2<i32>(1, 1), limit), i32(id.z), 0);
  var value = cloudSpatialProxyMipCombine(a, b, c, d, f32(sourceSize.y), f32(id.y * 2u));
//>>ifdef CLOUD_GEOGRAPHIC_WIND
//>>ifdef CLOUD_JOINT_SPATIAL_PROXY
//>>else
  if (id.z == 2u) { value.w = max(max(a.w, b.w), max(c.w, d.w)); }
//>>endif
//>>else
//>>endif
  textureStore(proxyMipOutput, vec2<i32>(id.xy), i32(id.z), value);
}
