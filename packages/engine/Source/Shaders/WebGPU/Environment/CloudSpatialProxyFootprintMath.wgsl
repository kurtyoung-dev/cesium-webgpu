//>>ifdef CLOUD_SPATIAL_PROXY
fn cloudSpatialProxyCellSize(dimensions: vec2<f32>, axes: vec2<f32>, latitudeCosine: f32) -> vec2<f32> {
  let major = max(max(axes.x, axes.y), 1.0);
  let minor = max(min(axes.x, axes.y), 1.0);
  let curvature = major * (major / minor);
  let size = max(dimensions, vec2<f32>(1.0));
  let latitude = 3.141592653589793 * curvature / size.y;
  let longitude = 6.283185307179586 * major *
    min(1.0, abs(latitudeCosine) + 6.283185307179586 / size.y) / size.x;
  return vec2<f32>(longitude, latitude);
}
fn cloudSpatialProxyResolutionWeight(footprint: f32, cell: vec2<f32>) -> f32 {
  // A column statistic cannot reconstruct geographic cells spanning view pixels.
  let diameter = max(length(cell), 1.0);
  return smoothstep(diameter, 2.0 * diameter, footprint);
}
//>>else
//>>endif
