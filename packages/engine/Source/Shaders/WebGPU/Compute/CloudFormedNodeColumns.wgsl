struct CloudSpatialProxyBuild { region: vec4<u32>, samples: vec4<u32>, tile: vec4<u32>, }
@group(1) @binding(0) var cloudSpatialProxyOutput: texture_storage_2d_array<rgba32float, write>;
@group(1) @binding(1) var<uniform> cloudSpatialProxyBuild: CloudSpatialProxyBuild;
@group(1) @binding(2) var<storage, read> cloudFormedNodeWeights: array<f32>;
struct CloudSpatialColumn { density: f32, material: vec4<f32>, motion: vec4<f32>, }
struct CloudFormedNodeColumnSample { moments: vec4<f32>, material: vec4<f32>, motion: vec4<f32>, }

fn cloudFormedNodePopulationMoments(densities: vec3<f32>) -> vec4<f32> {
  let density = densities.x + densities.y + densities.z;
  return vec4<f32>(density, density * density, density * density * density, select(0.0, 1.0, density > 0.0));
}
fn cloudFormedNodeColumn(direction: vec3<f32>) -> CloudFormedNodeColumnSample {
  let bounds = cloudPopulationUnionBounds();
  let low = cloudSpatialProxyMaterialColumn(direction, bounds, 0);
  let middle = cloudSpatialProxyMaterialColumn(direction, bounds, 1);
  let high = cloudSpatialProxyMaterialColumn(direction, bounds, 2);
  let moments = cloudFormedNodePopulationMoments(vec3<f32>(low.density, middle.density, high.density));
  let material = low.material + middle.material + high.material;
  let motion = vec4<f32>(low.motion.xyz + middle.motion.xyz + high.motion.xyz, max(max(low.motion.w, middle.motion.w), high.motion.w));
  return CloudFormedNodeColumnSample(moments, material, motion);
}
fn cloudFormedNodeAreaContribution(value: CloudFormedNodeColumnSample, weight: f32) -> CloudFormedNodeColumnSample {
  return CloudFormedNodeColumnSample(value.moments * weight, value.material * weight, vec4<f32>(value.motion.xyz * weight, value.motion.w));
}
fn cloudFormedNodeAreaFinish(moments: vec4<f32>, material: vec4<f32>, motion: vec4<f32>, total: f32) -> CloudFormedNodeColumnSample {
  return CloudFormedNodeColumnSample(moments / max(total, 1e-12), material / max(total, 1e-12), vec4<f32>(motion.xyz / max(total, 1e-12), motion.w));
}
fn cloudFormedWeatherNodeDirection(rawNode: vec2<f32>, size: vec2<f32>) -> vec3<f32> {
  let node = vec2<f32>(rawNode.x, clamp(rawNode.y, 0.0, size.y - 1.0));
  let uv = (node + vec2<f32>(0.5)) / size;
  let bounds = cloud.weatherTexBounds;
  let longitude = fract(uv.x) * bounds.z + bounds.x;
  let latitude = (1.0 - clamp(uv.y, 0.0, 1.0)) * bounds.w + bounds.y;
  let normal = vec3<f32>(cos(latitude) * cos(longitude), cos(latitude) * sin(longitude), sin(latitude));
  return normalize(cloudWeatherRadialCoordinates(normal, cloudShellAxes(0.0)));
}
@compute @workgroup_size(8, 4, 1)
fn cloudSpatialProxyBuildMain(@builtin(global_invocation_id) id: vec3<u32>) {
  let pixel = vec2<u32>(id.x + cloudSpatialProxyBuild.tile.x, id.y + cloudSpatialProxyBuild.region.x);
  if (id.z != 0u || id.x >= cloudSpatialProxyBuild.tile.y || id.y >= cloudSpatialProxyBuild.region.y ||
      pixel.x >= cloudSpatialProxyBuild.region.z || pixel.y >= cloudSpatialProxyBuild.region.w) { return; }
  let width = u32(cloudFormedNodeWeights[0]);
  let size = vec2<f32>(cloudFormedNodeWeights[2], cloudFormedNodeWeights[3]);
  let x = 4u + pixel.x * 9u;
  let y = 4u + width * 9u + pixel.y * 9u;
  var moments = vec4<f32>(0.0);
  var material = vec4<f32>(0.0);
  var motion = vec4<f32>(0.0);
  var total = 0.0;
  for (var row = 0u; row < 8u; row++) {
    for (var column = 0u; column < 8u; column++) {
      let weight = cloudFormedNodeWeights[x + column + 1u] * cloudFormedNodeWeights[y + row + 1u];
      if (weight <= 0.0) { continue; }
      let node = vec2<f32>(cloudFormedNodeWeights[x] + f32(column), cloudFormedNodeWeights[y] + f32(row));
      let value = cloudFormedNodeColumn(cloudFormedWeatherNodeDirection(node, size));
      let contribution = cloudFormedNodeAreaContribution(value, weight);
      moments += contribution.moments;
      material += contribution.material;
      motion = vec4<f32>(motion.xyz + contribution.motion.xyz, max(motion.w, contribution.motion.w));
      total += weight;
    }
  }
  let value = cloudFormedNodeAreaFinish(moments, material, motion, total);
  textureStore(cloudSpatialProxyOutput, vec2<i32>(pixel), 0, value.moments);
  textureStore(cloudSpatialProxyOutput, vec2<i32>(pixel), 1, value.material);
//>>ifdef CLOUD_GEOGRAPHIC_WIND
  textureStore(cloudSpatialProxyOutput, vec2<i32>(pixel), 2, value.motion);
//>>else
//>>endif
}
