fn cloudSpatialProxyMaterialColumn(direction: vec3<f32>, bounds: vec2<f32>, population: i32) -> CloudSpatialColumn {
  var result = CloudSpatialColumn(0.0, vec4<f32>(0.0), vec4<f32>(0.0));
  if (bounds.y <= bounds.x) { return result; }
  let samples = clamp(cloudSpatialProxyBuild.samples.y, 1u, 16u);
  for (var h = 0u; h < samples; h++) {
    let fraction = (f32(h) + 0.5) / f32(samples);
    let altitude = mix(bounds.x, bounds.y, fraction);
    let world = direction / length(direction / cloudShellAxes(altitude));
    let relative = (world - cloud.encodedCameraHigh) - cloud.encodedCameraLow;
//>>ifdef CLOUD_WEATHER_POPULATIONS
    let macroSample = cloudPopulationMacro(relative, population, 0.0);
//>>else
    let height = ellipsoidShellHeightFractionRTE(relative, -cloud.encodedCameraHigh, -cloud.encodedCameraLow,
      vec3<f32>(1.0) / cloudShellAxes(bounds.x), vec3<f32>(1.0) / cloudShellAxes(bounds.y));
    let macroSample = cloudMacroSampleAt(world, cloudDensityCoordinatesAtRelative(relative),
      cloudMorphologyCoordinateAtRelative(relative), height, bounds.x, bounds.y, 0.0);
//>>endif
//>>ifdef CLOUD_WEATHER_VERTICAL
    let profileHeight = macroSample.profileHeight;
//>>else
    let profileHeight = height;
//>>endif
    let value = max(cloudDensityFromMacro(macroSample, profileHeight), 0.0);
    let silver = pow(clamp(1.0 - value * 3.0, 0.0, 1.0), 2.0);
//>>ifdef CLOUD_WEATHER_MATERIAL
    let phase = macroSample.material.fibrePhase.w;
//>>else
    let phase = genusForwardG();
//>>endif
    result.density += value;
    result.material += value * vec4<f32>(profileHeight, fraction, silver, phase);
//>>ifdef CLOUD_GEOGRAPHIC_WIND
    let normal = normalize(cloudWeatherNormalCoordinates(direction, cloudShellAxes(0.0)));
    let sampled = cloudMaterialSampleAt(normal, true, altitude);
    let velocity = sampled - normal * dot(sampled, normal);
    result.motion = vec4<f32>(result.motion.xyz + value * velocity,
      max(result.motion.w, select(0.0, length(velocity), value > 0.0)));
//>>else
//>>endif
  }
  let inverse = 1.0 / f32(samples);
  result.density *= inverse;
  result.material *= inverse;
  result.motion = vec4<f32>(result.motion.xyz * inverse, result.motion.w);
  return result;
}
