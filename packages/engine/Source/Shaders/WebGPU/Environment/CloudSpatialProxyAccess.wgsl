//>>ifdef CLOUD_SPATIAL_PROXY
fn cloudSpatialProxyReadFrame() -> CloudSpatialProxyFrame {
  return cloudSpatialProxyFrame;
}
fn cloudSpatialProxyDimensions(level: i32) -> vec2<u32> {
  return textureDimensions(cloudSpatialProxyTexture, level);
}
fn cloudSpatialProxyLayers() -> u32 {
  return textureNumLayers(cloudSpatialProxyTexture);
}
fn cloudSpatialProxyLoad(pixel: vec2<i32>, layer: i32, level: i32) -> vec4<f32> {
  return textureLoad(cloudSpatialProxyTexture, pixel, layer, level);
}
//>>else
//>>endif
