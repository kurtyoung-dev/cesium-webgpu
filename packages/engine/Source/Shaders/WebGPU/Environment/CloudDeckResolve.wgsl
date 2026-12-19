// Estimate the illuminated fraction of the air column above the middle of
// the visible path. Scale the planet to a unit sphere. When the Sun is below
// the local horizon the first lit shell has radius 1 / sin(zenith). Only
// the exponential column above that shell supplies the twilight tint.
fn cloudAerialLight(
  position: vec3<f32>, up: vec3<f32>, towardEye: vec3<f32>,
  height: f32, distance: f32, sunDir: vec3<f32>,
) -> f32 {
  let radius = cloudAirCurvatureRadius(up, towardEye);
  let air = cloudCurvedAirInterval(height, dot(up, towardEye), distance, radius);
  let middle = position + towardEye * (0.5 * (air.x + air.y));
  let axes = cloudShellAxes(0.0);
  let scaled = middle / axes;
  let radial = normalize(scaled);
  let cosine = min(dot(radial, normalize(sunDir / axes)), 0.0);
  let tangent = 1.0 / sqrt(max(1.0 - cosine * cosine, 1e-6));
  let shadowHeight = max(tangent - length(scaled), 0.0) * length(radial * axes);
  return exp(-shadowHeight / CLOUD_AIR_SCALE_HEIGHT_M);
}

fn cloudResolveDeck(rayOrigin: vec3<f32>, rayDir: vec3<f32>, sunDir: vec3<f32>,
  tStart: f32, tEnd: f32, deckBottom: f32, deckTop: f32, weightedColor: vec3<f32>,
  transmittance: f32, visibleDistanceSum: f32, visibleAltitudeSum: f32) -> vec4<f32> {
  // Empty decks contribute neither radiance nor extinction and need no air integration.
  if (transmittance >= 1.0) { return vec4<f32>(0.0); }

  // The accumulated radiance already includes opacity. Tone-map its straight
  // source color so the deck compositor applies opacity exactly once.
  let opacity = 1.0 - transmittance;
  let toneMapped = cloudToneMappedRadiance(weightedColor, opacity, cloud.exposure);

  // Use the extinction weights that produced the pixel, so a nearby opaque
  // cloud does not inherit the range of the otherwise empty shell.
  let visible = cloudVisibleAerialSample(
    visibleDistanceSum, visibleAltitudeSum, opacity,
    tStart, tEnd, deckBottom, deckTop,
  );
  let visiblePos = rayOrigin + rayDir * visible.x;
  let surfaceAxes = cloudShellAxes(0.0);
  let visibleUp = normalize(visiblePos / (surfaceAxes * surfaceAxes));
  let aerial = cloudAerialFraction(
    visible.y, -rayDir, visibleUp, visible.x, cloud.aerialStrength,
    cloudAirCurvatureRadius(visibleUp, -rayDir),
  );
  // Keep the extinction weight independent of solar illumination.
  let airLight = cloudAerialLight(
    visiblePos, visibleUp, -rayDir, visible.y, visible.x, sunDir,
  );
//>>ifdef CLOUD_LINEAR_HDR
  let aerialCol = pow(max(cloud.aerialColor, vec3<f32>(0.0)), vec3<f32>(2.2));
  var hazed = mix(toneMapped, aerialCol * airLight, aerial);
//>>else
  var hazed = mix(toneMapped, cloud.aerialColor * airLight, aerial);
//>>endif

  if ((u32(cloud.qualityFlags) & QF_AERIAL_LUT) != 0u) {
    hazed = cloudPhysicalAerialColor(weightedColor, opacity, hazed,
      visible.y, -rayDir, visibleUp, visible.x,
      cloudAirCurvatureRadius(visibleUp, -rayDir), sunDir);
  }

  return vec4<f32>(hazed, opacity);
}
