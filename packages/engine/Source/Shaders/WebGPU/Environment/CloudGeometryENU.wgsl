// Local East-North-Up (ENU) tangent geometry, WGS84 ellipsoid shell math,
// ENU tangent wind advection, and morphology alignment.
// Composed ahead of ProceduralClouds.wgsl by WebGPUProceduralCloudRenderer.

// Tangent-plane horizontal wind displacement in ECEF metres at `worldPos`,
// matching CPU `computeCloudEnuWindDisplacement` in WebGPUCloudDensityDomain.ts.
fn cloudWindOffsetEnu(worldPos: vec3<f32>) -> vec3<f32> {
//>>ifdef CLOUD_GEOGRAPHIC_WIND
  if (cloud.materialFlowEnabled > 0.5) { return vec3<f32>(0.0); }
//>>else
//>>endif
  let basis = cloudEnuBasis(worldPos);
  let adv = cloud.windSpeed * cloud.time;
  return (basis.east * cloud.windDirection.x + basis.north * cloud.windDirection.y) * adv;
}

// Project a 3D morphology/noise coordinate into local ENU (x=east, y=north, z=up)
// so fibrous streaks, mammatus lobes, Kelvin-Helmholtz billows, arcus shelves,
// and virga fallstreaks align with the local horizon at every latitude/longitude.
fn cloudProjectEnuCoord(sp: vec3<f32>, worldPos: vec3<f32>) -> vec3<f32> {
  let basis = cloudEnuBasis(worldPos);
  return vec3<f32>(dot(sp, basis.east), dot(sp, basis.north), dot(sp, basis.up));
}

// Spherical ray intersection helper (retained for spherical capture fallbacks).
fn raySphereIntersect(ro: vec3<f32>, rd: vec3<f32>, radius: f32) -> vec2<f32> {
  let tClosest = -dot(ro, rd);
  let cp = ro + rd * tClosest;
  let halfChordSq = radius * radius - dot(cp, cp);
  if (halfChordSq < 0.0) {
    return vec2<f32>(-1.0);
  }
  let halfChord = sqrt(halfChordSq);
  return vec2<f32>(tClosest - halfChord, tClosest + halfChord);
}

// Is the camera-relative high-precision march active? (qualityFlags bit 12).
//>>ifdef CLOUD_REALIZED_PREVIEW
//>>else
fn highPrecisionEnabled() -> bool {
//>>ifdef CLOUD_SINGLE_PLANET
  return true;
//>>else
//>>ifdef CLOUD_SINGLE_DECK_FULL
  return true;
//>>else
  return (u32(cloud.qualityFlags) & QF_HIGH_PRECISION) != 0u;
//>>endif
//>>endif
}
//>>endif

// WGS84 oblate shell axes (a+h, a+h, b+h).
fn cloudShellAxes(height: f32) -> vec3<f32> {
  return vec3<f32>(
    cloud.planetRadius + height,
    cloud.planetRadius + height,
    cloud.planetPolarRadius + height,
  );
}

fn ellipsoidShellHeightFraction(
  worldPos: vec3<f32>,
  innerInverseAxes: vec3<f32>,
  outerInverseAxes: vec3<f32>,
) -> f32 {
  let innerScaled = worldPos * innerInverseAxes;
  let outerScaled = worldPos * outerInverseAxes;
  let fromInner = max(dot(innerScaled, innerScaled) - 1.0, 0.0);
  let toOuter = max(1.0 - dot(outerScaled, outerScaled), 0.0);
  return clamp(fromInner / max(fromInner + toOuter, 1e-7), 0.0, 1.0);
}

fn ellipsoidShellHeightFractionRTE(
  point: vec3<f32>,
  centerHigh: vec3<f32>,
  centerLow: vec3<f32>,
  innerInverseAxes: vec3<f32>,
  outerInverseAxes: vec3<f32>,
) -> f32 {
  let worldPos = (point - centerHigh) - centerLow;
  let innerScaled = worldPos * innerInverseAxes;
  let outerScaled = worldPos * outerInverseAxes;
  let fromInner = max(dot(innerScaled, innerScaled) - 1.0, 0.0);
  let toOuter = max(1.0 - dot(outerScaled, outerScaled), 0.0);
  return clamp(fromInner / max(fromInner + toOuter, 1e-7), 0.0, 1.0);
}
