//>>ifdef CLOUD_SPATIAL_PROXY
struct CloudSpatialProxyFrame {
  options: vec4<f32>,
  parameters: vec4<f32>,
  reserved: vec4<f32>,
}
@group(0) @binding(27) var cloudSpatialProxyTexture: texture_2d_array<f32>;
@group(0) @binding(28) var<uniform> cloudSpatialProxyFrame: CloudSpatialProxyFrame;
struct CloudSpatialProxyRay {
  moments: vec4<f32>,
  blend: f32,
  impostor: f32,
  steps: i32,
  centroid: f32,
  altitude: f32,
  opticalScale: f32,
  uv: vec2<f32>,
  lod: f32,
//>>ifdef CLOUD_JOINT_SPATIAL_PROXY
  conditionalEnd: f32,
//>>else
//>>endif
}
fn cloudSpatialProxyPolicy(distance: f32, latitudeCosine: f32) -> vec2<f32> {
  let frame = cloudSpatialProxyReadFrame();
  let range = smoothstep(frame.parameters.x, frame.parameters.x + max(1000.0, frame.parameters.x * .25), distance);
  let polar = smoothstep(.02, .05, latitudeCosine);
  return vec2<f32>(range, polar);
}
fn cloudSpatialProxyWeight(footprint: f32, period: f32, viewCosine: f32,
  distance: f32, latitudeCosine: f32) -> vec2<f32> {
  let frame = cloudSpatialProxyReadFrame();
  let wavelength = max(period * .5, 1e-4);
  let policy = cloudSpatialProxyPolicy(distance, latitudeCosine);
  let range = policy.x;
  let polar = policy.y;
  let impostor = select(0.0, smoothstep(frame.parameters.y * wavelength, frame.parameters.y * wavelength * 2.0, footprint),
    frame.options.z > .5);
  let cell = cloudSpatialProxyCellAtLatitude(latitudeCosine);
  let fidelity = cloudSpatialProxyResolutionWeight(footprint, cell);
  let detail = cloudDistantDensityWeight(footprint, period, viewCosine) * range * polar * fidelity;

  return vec2<f32>(detail * select(impostor, 1.0, frame.options.y > .5), impostor * fidelity);
}
//>>ifdef CLOUD_WEATHER_POPULATIONS
fn cloudSpatialProxyUnsupportedDecks() -> bool { return false; }
//>>else
fn cloudSpatialProxyUnsupportedDecks() -> bool { return multiDeckEnabled(); }
//>>endif
fn cloudSpatialProxyForRay(rayDir: vec3<f32>, start: f32, end: f32, fullEnd: f32,
  bottom: f32, top: f32) -> CloudSpatialProxyRay {
//>>ifdef CLOUD_JOINT_SPATIAL_PROXY
  var empty: CloudSpatialProxyRay;
  empty.steps = 1;
  empty.conditionalEnd = -1.0;
  if (multiDeckEnabled()) { return cloudSpatialProxyJointForDeck(start, end, fullEnd, bottom, top); }
//>>else
  let empty = CloudSpatialProxyRay(vec4<f32>(0.0), 0.0, 0.0, 1, 0.0, 0.0, 0.0, vec2<f32>(0.0), 0.0);
//>>endif
  // Separate column populations do not encode cross-deck coverage correlation.
  // Those views retain the detailed path until their joint transport is known.
  if (cloudSpatialProxyReadFrame().options.x < .5 || cloudSpatialProxyUnsupportedDecks() ||
      !highPrecisionEnabled() || cloud.cameraGeodeticHeight <= top || end <= start || end + 1.0 < fullEnd) { return empty; }
  let middle = (start + end) * .5;
  let relative = rayDir * middle;
  let world = (relative - -cloud.encodedCameraHigh) - -cloud.encodedCameraLow;
  let radius = max(length(world), 1.0);
  let up = normalize(world / (cloudShellAxes(0.0) * cloudShellAxes(0.0)));
  let footprint = cloudViewPixelFootprint(middle, cloud.inverseProjection[1].y, cloud.resolution.y);
//>>ifdef CLOUD_WEATHER_FORMATIONS
  let period = 1.0 / max(CLOUD_DENSITY_WORLD_TO_NOISE * cloud.puffSize * CLOUD_DENSITY_WARP_RATIO, 1e-8);
//>>else
  let period = 1.0 / max(CLOUD_DENSITY_WORLD_TO_NOISE * cloud.puffSize, 1e-8);
//>>endif
  let weights = cloudSpatialProxyWeight(footprint, period, dot(rayDir, up), middle, length(world.xy) / radius);
  if (weights.x <= 0.0) { return empty; }
  let uv = vec2<f32>(atan2(world.y, world.x) / 6.283185307179586 + .5,
    .5 - asin(clamp(world.z / radius, -1.0, 1.0)) / 3.141592653589793);
  let cell = cloudSpatialProxyCellAtLatitude(length(world.xy) / radius);
  let texelSize = max(cell.x, cell.y);
  let cosine = abs(dot(rayDir, up));
  let parallax = (top - bottom) * sqrt(max(1.0 - cosine * cosine, 0.0)) / max(cosine, .01);
  if (cosine < .5 || parallax > .125 * max(texelSize, footprint)) { return empty; }
  let lod = log2(max(footprint / max(texelSize, 1.0), 1.0));
  let moments = cloudSpatialProxyMoments(uv, 0, lod);
  // A finite quadrature can miss a thin population. Zero estimates are not
  // certificates of empty volume and remain the responsibility of detail.
  if (!(moments.x > 0.0) || !(moments.w > 1e-6)) { return empty; }
  let scale = max(effectiveAbsorption(), 0.0) * (end - start);
  let centroid = mix(start, end, cloudSpatialProxyCentroid(moments, scale));
  let height = ellipsoidShellHeightFractionRTE(rayDir * centroid, -cloud.encodedCameraHigh, -cloud.encodedCameraLow,
    vec3<f32>(1.0) / cloudShellAxes(bottom), vec3<f32>(1.0) / cloudShellAxes(top));
  let steps = select(max(2, i32(cloudSpatialProxyReadFrame().options.w)), 1, weights.y >= 1.0);
  return CloudSpatialProxyRay(moments, weights.x, weights.y, steps, centroid,
    bottom + height * (top - bottom), scale, uv, lod
//>>ifdef CLOUD_JOINT_SPATIAL_PROXY
    , -1.0
//>>else
//>>endif
  );
}
fn cloudSpatialProxySunDepth(proxy: CloudSpatialProxyRay, relative: vec3<f32>,
  height: f32, bottom: f32, top: f32, sun: vec3<f32>) -> vec2<f32> {
  let world = (relative + cloud.encodedCameraHigh) + cloud.encodedCameraLow;
  let up = normalize(world / (cloudShellAxes(0.0) * cloudShellAxes(0.0)));
  let cosine = dot(up, sun);
  if (cosine < .25) { return vec2<f32>(0.0); }
  let exit = rayEllipsoidIntersectRTE(sun, -cloud.encodedCameraHigh,
    -cloud.encodedCameraLow - relative, cloudShellAxes(top));
  let ground = rayEllipsoidIntersectRTE(sun, -cloud.encodedCameraHigh,
    -cloud.encodedCameraLow - relative, cloudShellAxes(0.0));
  let planar = (top - bottom) * (1.0 - clamp(height, 0.0, 1.0)) / cosine;
  if (exit.y <= 0.0 || (ground.x > 0.0 && ground.x < exit.y) ||
      abs(exit.y - planar) > max(10.0, .02 * exit.y)) { return vec2<f32>(0.0); }
  let density = max(proxy.moments.x / max(proxy.moments.w, 1e-8), 0.0);
  return vec2<f32>(density * exit.y, 1.0);
}
//>>else
//>>endif
