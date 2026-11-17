struct CloudSpatialProxyBuild { region: vec4<u32>, samples: vec4<u32>, }
@group(1) @binding(0) var cloudSpatialProxyOutput: texture_storage_2d_array<rgba32float, write>;
@group(1) @binding(1) var<uniform> cloudSpatialProxyBuild: CloudSpatialProxyBuild;

struct CloudSpatialColumn { density: f32, material: vec4<f32>, motion: vec4<f32>, }

fn cloudSpatialProxyDeckBounds(deck: u32) -> vec2<f32> {
  if (multiDeckEnabled()) {
    if (deck == 1u) { return cloud.deckBoundsMid; }
    if (deck == 2u) { return cloud.deckBoundsHigh; }
    return cloud.deckBoundsLow;
  }
//>>ifdef CLOUD_WEATHER_VERTICAL
  return cloud.deckBoundsLow;
//>>else
  return vec2<f32>(cloud.cloudLayerBottom, cloud.cloudLayerTop);
//>>endif
}

fn cloudSpatialProxySampleDirection(pixel: vec2<u32>, area: u32) -> vec3<f32> {
  let size = vec2<f32>(cloudSpatialProxyBuild.region.zw);
  let north = sin(3.141592653589793 * (0.5 - f32(pixel.y) / size.y));
  let south = sin(3.141592653589793 * (0.5 - f32(pixel.y + 1u) / size.y));
  let longitude = ((f32(pixel.x) + (f32(area & 1u) + 0.5) * 0.5) / size.x - 0.5) * 6.283185307179586;
  let latitudeSine = mix(north, south, (f32(area >> 1u) + 0.5) * 0.5);
  let parallel = sqrt(max(1.0 - latitudeSine * latitudeSine, 0.0));
  return vec3<f32>(parallel * cos(longitude), parallel * sin(longitude), latitudeSine);
}

fn cloudSpatialProxyMoment(value: f32) -> vec4<f32> {
  return vec4<f32>(value, value * value, value * value * value, select(0.0, 1.0, value > 0.0));
}

fn cloudSpatialProxyBuildColumn(pixel: vec2<u32>) {
  var moments = vec4<f32>(0.0);
  var material = vec4<f32>(0.0);
  var motion = vec4<f32>(0.0);
  for (var area = 0u; area < 4u; area++) {
    let direction = cloudSpatialProxySampleDirection(pixel, area);
//>>ifdef CLOUD_WEATHER_POPULATIONS
    let value = cloudPopulationProxyColumn(direction);
//>>else
    let value = cloudSpatialProxyMaterialColumn(direction, cloudSpatialProxyDeckBounds(0u), -1);
//>>endif
    moments += cloudSpatialProxyMoment(value.density);
    material += value.material;
    motion = vec4<f32>(motion.xyz + value.motion.xyz, max(motion.w, value.motion.w));
  }
  textureStore(cloudSpatialProxyOutput, vec2<i32>(pixel), 0, moments * 0.25);
  textureStore(cloudSpatialProxyOutput, vec2<i32>(pixel), 1, material * 0.25);
//>>ifdef CLOUD_GEOGRAPHIC_WIND
  textureStore(cloudSpatialProxyOutput, vec2<i32>(pixel), 2, vec4<f32>(motion.xyz * 0.25, motion.w));
//>>else
//>>ifdef CLOUD_WEATHER_POPULATIONS
//>>else
  textureStore(cloudSpatialProxyOutput, vec2<i32>(pixel), 2, vec4<f32>(0.0));
//>>endif
//>>endif
}

fn cloudSpatialProxyBuildJoint(pixel: vec2<u32>) {
  var own = array<vec4<f32>, 3>(vec4<f32>(0.0), vec4<f32>(0.0), vec4<f32>(0.0));
  var joint = own;
  var thickness = array<f32, 3>(0.0, 0.0, 0.0);
  var normalization = 0.0;
  for (var deck = 0u; deck < 3u; deck++) {
    let bounds = cloudSpatialProxyDeckBounds(deck);
    thickness[deck] = max(bounds.y - bounds.x, 0.0);
    normalization += thickness[deck];
  }
  for (var area = 0u; area < 4u; area++) {
    let direction = cloudSpatialProxySampleDirection(pixel, area);
    var columns = array<f32, 3>(0.0, 0.0, 0.0);
    for (var deck = 0u; deck < 3u; deck++) {
      columns[deck] = cloudSpatialProxyMaterialColumn(direction, cloudSpatialProxyDeckBounds(deck), -1).density;
      own[deck] += cloudSpatialProxyMoment(columns[deck]);
    }
    var prefix = 0.0;
    for (var deck = 2; deck >= 0; deck--) {
      prefix += columns[deck] * thickness[deck] / max(normalization, 1.0);
      joint[deck] += cloudSpatialProxyMoment(prefix);
    }
  }
  for (var deck = 0; deck < 3; deck++) {
    textureStore(cloudSpatialProxyOutput, vec2<i32>(pixel), deck, own[deck] * 0.25);
    textureStore(cloudSpatialProxyOutput, vec2<i32>(pixel), deck + 3, joint[deck] * 0.25);
  }
}

@compute @workgroup_size(8, 4, 1)
fn cloudSpatialProxyBuildMain(@builtin(global_invocation_id) id: vec3<u32>) {
  let pixel = vec2<u32>(id.x, id.y + cloudSpatialProxyBuild.region.x);
  if (id.z != 0u || pixel.x >= cloudSpatialProxyBuild.region.z || pixel.y >= cloudSpatialProxyBuild.region.w ||
      id.y >= cloudSpatialProxyBuild.region.y) { return; }
//>>ifdef CLOUD_JOINT_SPATIAL_PROXY
  cloudSpatialProxyBuildJoint(pixel);
//>>else
  cloudSpatialProxyBuildColumn(pixel);
//>>endif
}
