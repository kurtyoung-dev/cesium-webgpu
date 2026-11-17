//>>ifdef CLOUD_WEATHER_MATERIAL
struct CloudWeatherMaterial {
  shape: vec4<f32>,
  fibrePhase: vec4<f32>,
};
struct CloudWeatherMaterialMoments {
  base: vec4<f32>,
  detail: vec4<f32>,
  shear: f32,
};
struct CloudWeatherMaterialStorage {
  reference: vec4<f32>,
  fields: array<vec4<u32>, 8>,
  packed: array<u32>,
};
@group(0) @binding(31) var<storage, read> cloudWeatherMaterials: CloudWeatherMaterialStorage;

fn cloudMaterialMomentScale(value: CloudWeatherMaterialMoments, weight: f32) -> CloudWeatherMaterialMoments {
  return CloudWeatherMaterialMoments(value.base * weight, value.detail * weight, value.shear * weight);
}
fn cloudMaterialMomentAdd(a: CloudWeatherMaterialMoments, b: CloudWeatherMaterialMoments) -> CloudWeatherMaterialMoments {
  return CloudWeatherMaterialMoments(a.base + b.base, a.detail + b.detail, a.shear + b.shear);
}
fn cloudMaterialMomentMix(a: CloudWeatherMaterialMoments, b: CloudWeatherMaterialMoments, weight: f32) -> CloudWeatherMaterialMoments {
  return CloudWeatherMaterialMoments(mix(a.base, b.base, weight), mix(a.detail, b.detail, weight), mix(a.shear, b.shear, weight));
}
fn cloudMaterialCell(field: vec4<u32>, cell: vec2<i32>) -> CloudWeatherMaterialMoments {
  let empty = CloudWeatherMaterialMoments(vec4<f32>(0.0), vec4<f32>(0.0), 0.0);
  if (field.w == 0u || field.x == 0u || field.y == 0u) { return empty; }
  let count = field.x * field.y;
  if (field.z + count * 3u > arrayLength(&cloudWeatherMaterials.packed)) { return empty; }
  let size = vec2<i32>(field.xy);
  let position = vec2<i32>(((cell.x % size.x) + size.x) % size.x, clamp(cell.y, 0, size.y - 1));
  let pixel = u32(position.y * size.x + position.x);
  let a = cloudWeatherMaterials.packed[field.z + pixel];
  let b = cloudWeatherMaterials.packed[field.z + count + pixel];
  let c = cloudWeatherMaterials.packed[field.z + count * 2u + pixel];
  let support = f32(a & 255u) / 255.0;
  let density = f32((a >> 8u) & 65535u) / 65535.0;
  let extinction = f32(((a >> 24u) & 255u) | ((b & 255u) << 8u)) / 65535.0;
  var optical = support * density * extinction;
  if (field.w >= field.z + count * 4u + 1u && field.z + count * 4u <= arrayLength(&cloudWeatherMaterials.packed)) {
    let column = cloudWeatherMaterials.packed[field.z + count * 3u + pixel];
    let known = f32(column >> 16u) / 65535.0;
    let meanExtinction = (exp2(f32(column & 65535u) / 1024.0) - 1.0) / 1048576.0;
    // Normalize the inferred smooth vertical envelope; unresolved erosion and
    // horizontal cloud structure still determine the local optical column.
    let billowy = f32((b >> 8u) & 255u) / 255.0;
    let tower = f32((b >> 16u) & 255u) / 255.0;
    var profileIntegral = 0.92 - 0.145 * billowy - 0.18 * tower;
    if (field.w >= field.z + count * 5u + 1u && field.z + count * 5u <= arrayLength(&cloudWeatherMaterials.packed)) {
      let formedMean = bitcast<f32>(cloudWeatherMaterials.packed[field.z + count * 4u + pixel]);
      if (formedMean > 0.0 && formedMean <= 2.0) { profileIntegral = formedMean; }
    }
    let normalization = cloud.densityMultiplier * cloud.absorptionCoeff;
    let measured = select(0.0, meanExtinction * cloudWeatherMaterials.reference.x /
      max(normalization * profileIntegral, 1e-20), normalization > 0.0);
    optical = mix(optical, support * measured, known);
  }
  let phase = f32(((b >> 24u) & 255u) | ((c & 255u) << 8u)) / 65535.0;
  let fibre = optical * f32((c >> 8u) & 255u) / 255.0;
  return CloudWeatherMaterialMoments(
    vec4<f32>(support, support * density, optical, optical * f32((b >> 8u) & 255u) / 255.0),
    vec4<f32>(optical * f32((b >> 16u) & 255u) / 255.0, optical * phase, fibre,
      fibre * f32((c >> 16u) & 255u) / 255.0 * 15.0),
    fibre * f32((c >> 24u) & 255u) / 255.0,
  );
}
fn cloudMaterialField(index: u32, uv: vec2<f32>) -> CloudWeatherMaterialMoments {
  let field = cloudWeatherMaterials.fields[index];
  let position = vec2<f32>(fract(uv.x), clamp(uv.y, 0.0, 1.0)) * vec2<f32>(field.xy) - vec2<f32>(0.5);
  let low = vec2<i32>(floor(position));
  let fraction = fract(position);
  return cloudMaterialMomentMix(
    cloudMaterialMomentMix(cloudMaterialCell(field, low), cloudMaterialCell(field, low + vec2<i32>(1, 0)), fraction.x),
    cloudMaterialMomentMix(cloudMaterialCell(field, low + vec2<i32>(0, 1)),
      cloudMaterialCell(field, low + vec2<i32>(1, 1)), fraction.x), fraction.y);
}
fn cloudMaterialEpoch(uv: vec2<f32>, population: i32, coverage: f32, bank: u32) -> CloudWeatherMaterialMoments {
  let fallback = cloudMaterialField(bank, uv);
  if (population < 0 || population > 2) { return fallback; }
  let observed = cloudMaterialField(bank + 1u + u32(population), uv);
  let support = clamp(coverage, 0.0, 1.0);
  return cloudMaterialMomentAdd(
    cloudMaterialMomentScale(observed, min(1.0, support / max(observed.base.x, 1e-6))),
    cloudMaterialMomentScale(fallback, 1.0 - support));
}
fn cloudDefaultWeatherMaterial() -> CloudWeatherMaterial {
  let billowy = select(0.0, 1.0, cloud.profileShape >= 0.5 && cloud.profileShape < 1.5);
  let tower = select(0.0, 1.0, cloud.profileShape >= 1.5);
  return CloudWeatherMaterial(vec4<f32>(billowy, tower, 1.0, cloud.anvilBias),
    vec4<f32>(cloud.genusFibreStrength, cloud.genusFibreAnisotropy, cloud.genusFibreShear, genusForwardG()));
}
fn cloudResolveWeatherMaterial(moments: CloudWeatherMaterialMoments) -> CloudWeatherMaterial {
  let fallback = cloudDefaultWeatherMaterial();
  let strength = clamp(cloud.weatherChannelStrength, 0.0, 1.0);
  if (strength <= 0.0 || moments.base.x <= 0.0) { return fallback; }
  let retained = 1.0 - clamp(moments.base.x * strength, 0.0, 1.0);
  let globalExtinction = select(1.0, cloud.profileExtinction, cloud.profileExtinction > 0.0);
  let reference = cloudWeatherMaterials.reference;
  let globalOptical = reference.x * max(cloud.profileDensityScale, 0.0) * globalExtinction;
  let ordinary = globalOptical * retained;
  let optical = ordinary + moments.base.z * strength;
  if (optical <= 1e-9) {
    return CloudWeatherMaterial(vec4<f32>(0.0, 0.0, 0.0, cloud.anvilBias),
      vec4<f32>(0.0, 1.0, 0.0, fallback.fibrePhase.w));
  }
  let billowy = clamp((ordinary * fallback.shape.x + moments.base.w * strength) / optical, 0.0, 1.0);
  let towerMass = ordinary * fallback.shape.y + moments.detail.x * strength;
  let tower = clamp(towerMass / optical, 0.0, 1.0 - billowy);
  let anvil = select(cloud.anvilBias,
    (ordinary * fallback.shape.y * cloud.anvilBias + moments.detail.x * strength) / max(towerMass, 1e-9),
    towerMass > 1e-9);
  let phase = (ordinary * fallback.fibrePhase.w +
    (moments.detail.y + moments.base.z * (cloud.phaseG1 - reference.y)) * strength) / optical;
  let fibre = ordinary * fallback.fibrePhase.x + moments.detail.z * strength;
  let stretch = ordinary * fallback.fibrePhase.x * max(fallback.fibrePhase.y - 1.0, 0.0) + moments.detail.w * strength;
  let shear = ordinary * fallback.fibrePhase.x * fallback.fibrePhase.z + moments.shear * strength;
  return CloudWeatherMaterial(vec4<f32>(billowy, tower, optical / max(globalOptical, 1e-9), anvil),
    vec4<f32>(clamp(fibre / optical, 0.0, 1.0), 1.0 + stretch / max(fibre, 1e-9),
      shear / max(fibre, 1e-9), clamp(phase, -GENUS_PHASE_G_LIMIT, GENUS_PHASE_G_LIMIT)));
}
fn cloudWeatherMaterialAt(worldPos: vec3<f32>, population: i32, coverage: vec2<f32>) -> CloudWeatherMaterial {
  if (cloud.weatherMapEnabled <= 0.5 || cloud.weatherChannelStrength <= 0.0) { return cloudDefaultWeatherMaterial(); }
  let uv = worldToWeatherUV(worldPos);
//>>ifdef CLOUD_WEATHER_TRANSITION
  let weight = clamp(cloud.weatherTransitionWeight, 0.0, 1.0);
  if (weight <= 0.0) { return cloudResolveWeatherMaterial(cloudMaterialEpoch(uv, population, coverage.y, 4u)); }
//>>else
//>>endif
  let current = cloudMaterialEpoch(uv, population, coverage.x, 0u);
//>>ifdef CLOUD_WEATHER_TRANSITION
  if (weight >= 1.0) { return cloudResolveWeatherMaterial(current); }
  let previous = cloudMaterialEpoch(uv, population, coverage.y, 4u);
  return cloudResolveWeatherMaterial(cloudMaterialMomentMix(previous, current, weight));
//>>else
  return cloudResolveWeatherMaterial(current);
//>>endif
}
fn cloudWeatherProfileGradient(height: f32, material: CloudWeatherMaterial) -> f32 {
  return heightGradientFor(height, 0.0, 0.0) * max(0.0, 1.0 - material.shape.x - material.shape.y) +
    heightGradientFor(height, 1.0, 0.0) * material.shape.x +
    heightGradientFor(height, 2.0, material.shape.w) * material.shape.y;
}
fn cloudWeatherVerticalGradient(height: f32, material: CloudWeatherMaterial) -> f32 {
  if (height < 0.0 || height > 1.0) { return 0.0; }
  return cloudWeatherProfileGradient(height, material);
}
fn cloudWeatherFibreFactor(sp: vec3<f32>, height: f32, material: CloudWeatherMaterial, mip: f32, worldPosition: vec3<f32>) -> f32 {
  let params = material.fibrePhase.xyz;
  if (all(params == vec3<f32>(cloud.genusFibreStrength, cloud.genusFibreAnisotropy, cloud.genusFibreShear))) {
    return genusFibreFactor(sp, height);
  }
  let strength = clamp(params.x, 0.0, 1.0);
  if (strength <= 0.0) { return 1.0; }
  let wind = cloud.windDirection;
  let magnitude = length(wind);
  let direction = select(vec2<f32>(1.0, 0.0), wind / max(magnitude, 1e-5), magnitude > 1e-5);
  let across = vec2<f32>(-direction.y, direction.x);
  let along = dot(sp.xz, direction) - (1.0 - height) * params.z;
  let fibrous = vec3<f32>(along / max(params.y, 1.0), sp.y * 0.35, dot(sp.xz, across)) * 3.0;
//>>ifdef CLOUD_NOISE_BAKED_ONLY
  // The detail field stores inverse Worley at frequency four.
  let streak = 1.0 - textureSampleLevel(cloudDetailTex, cloudNoiseSampler, fibrous * 0.25, mip).r;
//>>else
  let streak = worleyF1(fibrous);
//>>endif
  return cloudFormedFibreFactor(streak, strength);
}
fn cloudWeatherVarianceStrength(material: CloudWeatherMaterial) -> f32 {
  let strength = clamp(material.fibrePhase.x, 0.0, 1.0);
  let aspect = max(material.fibrePhase.y, 1.0);
  return clamp(GENUS_BASE_VARIANCE_BUDGET * strength * (1.0 - 1.0 / aspect), 0.0, 1.0);
}
fn cloudWeatherVarianceBudget(density: f32, threshold: f32, material: CloudWeatherMaterial) -> f32 {
  return cloudFormedVarianceBudget(density, threshold, cloudWeatherVarianceStrength(material));
}
fn cloudWeatherErosionWeight(height: f32, material: CloudWeatherMaterial) -> f32 {
  let fibre = clamp(material.fibrePhase.x, 0.0, 1.0);
  return (1.0 - GENUS_EROSION_COMPENSATION * fibre) * mix(1.0 - height, 1.0, fibre);
}
//>>else
//>>endif

//>>ifdef CLOUD_WEATHER_MATERIAL
fn cloudWeatherMaterialCoverage(worldPos: vec3<f32>, population: i32) -> vec2<f32> {
//>>ifdef CLOUD_WEATHER_POPULATIONS
  if (population >= 0 && population < 3) {
    let uv = worldToWeatherUV(worldPos);
    let current = cloudPopulationFromTexture(weatherTex, uv, population).coverageSupport;
//>>ifdef CLOUD_WEATHER_TRANSITION
    return vec2<f32>(current, cloudPopulationFromTexture(previousWeatherTex, uv, population).coverageSupport);
//>>else
    return vec2<f32>(current);
//>>endif
  }
//>>else
//>>endif
  return vec2<f32>(0.0);
}
//>>else
//>>endif
