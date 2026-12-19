//>>ifdef CLOUD_REALIZED_PREVIEW
// The packed recipe selects these exact density and coordinate branches.
fn highPrecisionEnabled() -> bool {
  return true;
}

fn planetDensityEnabled() -> bool {
  return true;
}

fn cloudDensityMipLevels(footprintMeters: f32) -> CloudNoiseMipLevels {
  

  // Query each bound texture's descriptor metadata once per macro sample.
  // Both detail-domain consumers share the same resolution/level count.
  let shapeResolution = textureDimensions(cloudShapeTex).x;
  let shapeLevelCount = textureNumLevels(cloudShapeTex);
  let detailResolution = textureDimensions(cloudDetailTex).x;
  let detailLevelCount = textureNumLevels(cloudDetailTex);
  return CloudNoiseMipLevels(
    cloudNoiseMipLevel(
      footprintMeters,
      CLOUD_DENSITY_WORLD_TO_NOISE * cloud.puffSize,
      shapeResolution,
      shapeLevelCount,
    ),
    cloudNoiseMipLevel(
      footprintMeters,
      CLOUD_DENSITY_WORLD_TO_NOISE *
        cloud.puffSize *
        CLOUD_DENSITY_WARP_RATIO,
      detailResolution,
      detailLevelCount,
    ),
    cloudNoiseMipLevel(
      footprintMeters,
      CLOUD_DENSITY_WORLD_TO_NOISE * CLOUD_DENSITY_DETAIL_RATIO,
      detailResolution,
      detailLevelCount,
    ),
  );
}

fn cloudDensity(
  worldPos: vec3<f32>,
  heightFraction: f32,
  deckBottom: f32,
  deckTop: f32,
) -> f32 {
  
  let windOffset = cloudWindOffset();
  let coordinates = cloudDensityCoordinatesAtWorld(worldPos, windOffset);
  let morphologyCoordinate =
    cloudMorphologyCoordinateAtWorld(worldPos, windOffset);
  return cloudDensityAtCoordinates(
    worldPos, coordinates, morphologyCoordinate,
    heightFraction, deckBottom, deckTop, 0.0
  );
}

fn cloudDensityWithFootprint(
  worldPos: vec3<f32>,
  heightFraction: f32,
  deckBottom: f32,
  deckTop: f32,
  footprintMeters: f32,
) -> f32 {
  
  let windOffset = cloudWindOffset();
  let coordinates = cloudDensityCoordinatesAtWorld(worldPos, windOffset);
  let morphologyCoordinate =
    cloudMorphologyCoordinateAtWorld(worldPos, windOffset);
  return cloudDensityAtCoordinates(
    worldPos, coordinates, morphologyCoordinate,
    heightFraction, deckBottom, deckTop, footprintMeters
  );
}

fn cloudDensityRelativeWithFootprint(
  relativePos: vec3<f32>,
  centerHigh: vec3<f32>,
  centerLow: vec3<f32>,
  heightFraction: f32,
  deckBottom: f32,
  deckTop: f32,
  footprintMeters: f32,
) -> f32 {
  let worldPos = (relativePos - centerHigh) - centerLow;
  
  let coordinates = cloudDensityCoordinatesAtRelative(relativePos);
  let morphologyCoordinate = cloudMorphologyCoordinateAtRelative(relativePos);
  return cloudDensityAtCoordinates(
    worldPos, coordinates, morphologyCoordinate,
    heightFraction, deckBottom, deckTop, footprintMeters
  );
}

fn cloudBaseDensity(
  worldPos: vec3<f32>,
  heightFraction: f32,
  deckBottom: f32,
  deckTop: f32,
) -> f32 {
  
  let windOffset = cloudWindOffset();
  let coordinates = cloudDensityCoordinatesAtWorld(worldPos, windOffset);
  let morphologyCoordinate =
    cloudMorphologyCoordinateAtWorld(worldPos, windOffset);
  let macroSample = cloudMacroSampleAt(
    worldPos, coordinates, morphologyCoordinate,
    heightFraction, deckBottom, deckTop, 0.0
  );
  return cloudBaseFromMacro(macroSample);
}

fn cloudDensityCoordinatesAtWorld(
  worldPos: vec3<f32>,
  windOffset: vec3<f32>,
) -> CloudDensityCoordinates {
  let worldNoise =
    (worldPos + windOffset) * CLOUD_DENSITY_WORLD_TO_NOISE;
  
    return cloudDensityCoordinatesFromWorldNoise(worldNoise, cloud.puffSize);
  
}

fn advanceDensityCoordinates(
  coordinates: CloudDensityCoordinates,
  worldDelta: vec3<f32>,
) -> CloudDensityCoordinates {
  let noiseDelta = worldDelta * CLOUD_DENSITY_WORLD_TO_NOISE;
  
    return advanceCloudDensityCoordinates(
      coordinates, noiseDelta, cloud.puffSize
    );
  
}

fn cloudMacroSampleAt(
  worldPos: vec3<f32>,
  inputCoordinates: CloudDensityCoordinates,
  inputMorphologyCoordinate: vec3<f32>,
  heightFraction: f32,
  deckBottom: f32,
  deckTop: f32,
  footprintMeters: f32,
) -> CloudMacroSample {
  let materialOffset = cloudSampleWindNoise(worldPos);
  let coordinates = cloudSampleNoiseCoordinates(inputCoordinates, materialOffset);
  let morphologyCoordinate = inputMorphologyCoordinate + materialOffset;
  // Weather remains anchored to its published geographic slice.
  var effectiveCoverage = cloud.coverage;
  var wch = makeWeatherChannels(1.0, 0.0, cloud.profileShape);
  

  var mipLevels = CloudNoiseMipLevels(0.0, 0.0, 0.0);
  var density: f32;
  mipLevels = cloudDensityMipLevels(footprintMeters);
  density = bakedBase(coordinates, mipLevels);
  let coverageThreshold = 1.0 - cloudEffectiveCoverage(effectiveCoverage);
  density = cloudCoverageGate(density, coverageThreshold);
  density = applyGenusBaseVarianceBudget(density, coverageThreshold);

  let hForGradient = clamp(
    (heightFraction - wch.baseShiftFrac) /
      max(1.0 - wch.baseShiftFrac, 1e-3),
    0.0,
    1.0,
  );
  density *= cloudChannelsGradient(hForGradient, wch);
  let genusFibre = genusFibreFactor(morphologyCoordinate, heightFraction);
  density *= genusFibre;

  let factor =
    cloud.densityMultiplier *
    cloud.profileDensityScale *
    wch.densityScale *
    mammatusFactor(morphologyCoordinate, heightFraction) *
    speciesFactor(morphologyCoordinate, heightFraction) *
    featureFactor(morphologyCoordinate, heightFraction);
  return CloudMacroSample(
    density,
    factor,
    coordinates,
    morphologyCoordinate,
    mipLevels.detail,
  );
}
//>>endif