//>>ifdef CLOUD_WEATHER_POPULATIONS
fn cloudPopulationProxyColumn(direction: vec3<f32>) -> CloudSpatialColumn {
  let bounds = cloudPopulationUnionBounds();
  var result = CloudSpatialColumn(0.0, vec4<f32>(0.0), vec4<f32>(0.0));
  // Match the detailed shared medium: extinction adds before integration,
  // including populations whose configured height bands overlap.
  for (var population = 0; population < 3; population++) {
    let value = cloudSpatialProxyMaterialColumn(direction, bounds, population);
    result.density += value.density;
    result.material += value.material;
    result.motion = vec4<f32>(result.motion.xyz + value.motion.xyz, max(result.motion.w, value.motion.w));
  }
  return result;
}
//>>else
//>>endif
