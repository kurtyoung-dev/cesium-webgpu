// The cloud march, shadow rays and the water reflection use the same
// camera-relative coordinates, storm stride and toroidal filtering.
struct CloudClipmapUniforms {
  ring0CamRelAndCell: vec4<f32>,
  ring1CamRelAndCell: vec4<f32>,
  eastAndMaxHeight: vec4<f32>,
  northAndInvWarp: vec4<f32>,
  upAndWeight: vec4<f32>,
  ringCentersEnu: vec4<f32>,
  ringSpansAndFade: vec4<f32>,
  cirrusParams: vec4<f32>,
  flagsAndStorms: vec4<f32>,
  reserved0: vec4<f32>,
  reserved1: vec4<f32>,
  reserved2: vec4<f32>,
  reserved3: vec4<f32>,
  reserved4: vec4<f32>,
  reserved5: vec4<f32>,
  windWeights: vec4<f32>,
};

struct CloudStormStamp {
  centerRelAndRadius: vec4<f32>,
  eastAndType: vec4<f32>,
  northAndIntensity: vec4<f32>,
  upAndTime: vec4<f32>,
  altitudes: vec4<f32>,
  shearAndWind: vec4<f32>,
  lightningAndFeatures: vec4<f32>,
  extra: vec4<f32>,
};

struct CloudStormStampBuffer {
  header: vec4<u32>,
  stamps: array<CloudStormStamp, 32>,
};

struct CloudClipmapSample {
  density: f32,
  weight: f32,
  detailMask: f32,
  wispiness: f32,
};

// The two nearest grid slices can straddle the entire condensation ramp.
// Apply relief after interpolation so the base follows the wind-filtered
// Worley lobes even between slices. Carving inward keeps empty cells empty.
fn cloudBaseMass(
  density: f32, detailMask: f32, altitude: f32, bottom: f32, top: f32,
) -> f32 {
  let depth = min(0.22 * (top - bottom), 500.0);
  let height = altitude - bottom;
  if (depth <= 0.0 || height >= depth || height <= -depth) {
    return density;
  }
  // The inverted Worley peaks have a smaller mask. Retain the deepest
  // lobes there and let the surrounding drier air recess into the layer.
  let recess = 0.55 * smoothstep(0.65, 0.855, detailMask);
  let f = height / depth;
  // Keep some diffuse condensate in a recess as the eye enters the
  // layer. A fully empty pocket can expose the next bank kilometres away.
  let fringe = 0.24 * smoothstep(0.0, 0.36, f);
  let fill = mix(fringe, 1.0, smoothstep(recess - 0.10, recess + 0.45, f));
  // Preserve lower bands when the weather spans more than the user layer.
  return density * mix(1.0, fill, smoothstep(-1.0, 0.0, f));
}

// Both banks use the same three wind positions, with the same channel
// permutation in every cell. Filter in space before combining in time.
fn cloudReadWindBank(
  atlas: texture_3d<f32>, gridSampler: sampler, uv: vec3<f32>, weights: vec3<f32>,
) -> vec4<f32> {
  let field = textureSampleLevel(atlas, gridSampler, uv, 0.0);
  let detail = textureSampleLevel(atlas, gridSampler, uv + vec3<f32>(0.0, 0.0, 0.5), 0.0);
  return vec4<f32>(dot(field.rgb, weights), 0.0, field.a, dot(detail.rgb, weights));
}

fn cloudReadCachedColumn(
  camRel: vec3<f32>,
  altitudeMeters: f32,
  grid: CloudClipmapUniforms,
  atlas: texture_3d<f32>,
  gridSampler: sampler,
) -> CloudClipmapSample {
  let baseWeight = grid.upAndWeight.w;
  if (baseWeight <= 0.001) {
    return CloudClipmapSample(0.0, 0.0, 1.0, 0.0);
  }
  let maxH = max(grid.eastAndMaxHeight.w, 1000.0);
  if (altitudeMeters < 0.0 || altitudeMeters > maxH) {
    return CloudClipmapSample(0.0, 0.0, 1.0, 0.0);
  }
  let zNorm = pow(clamp(altitudeMeters / maxH, 0.0, 1.0), grid.northAndInvWarp.w);
  let delta = grid.ring0CamRelAndCell.xyz + camRel;
  let eastM = dot(delta, grid.eastAndMaxHeight.xyz);
  let northM = dot(delta, grid.northAndInvWarp.xyz);

  let d1Vec = vec2<f32>(eastM, northM) - grid.ringCentersEnu.zw;
  let dist1 = max(abs(d1Vec.x), abs(d1Vec.y));
  let radialOuter = grid.ringSpansAndFade.w;
  if (dist1 >= radialOuter) {
    return CloudClipmapSample(0.0, 0.0, 1.0, 0.0);
  }
  // Clamp z inside each 32-slice ring so hardware trilinear never bleeds Ring 0 <-> Ring 1.
  let zSafe = clamp(zNorm, 0.5 / 32.0, 31.5 / 32.0);
  // Smooth 160-200 km radial handoff from Ring 1 into Ring 2 / global field.
  let ring1Fade = 1.0 - smoothstep(grid.ringSpansAndFade.z, radialOuter, dist1);
  let d0Vec = vec2<f32>(eastM, northM) - grid.ringCentersEnu.xy;
  let dist0 = max(abs(d0Vec.x), abs(d0Vec.y));
  let r0Half = grid.ringSpansAndFade.x;
  let r0Blend = 1.0 - smoothstep(r0Half * 0.72, r0Half * 0.96, dist0);
  // Only the handoff band needs both trilinear lookups. Within either
  // ring read the same texel as the corresponding endpoint of the mix.
  var chosen = vec4<f32>(0.0);
  if (r0Blend < 1.0) {
    let invSpan1 = 1.0 / (128.0 * grid.ring1CamRelAndCell.w);
    let uv1 = vec3<f32>(eastM * invSpan1, northM * invSpan1, 0.25 + zSafe * 0.25);
    chosen = cloudReadWindBank(atlas, gridSampler, uv1, grid.windWeights.xyz);
  }
  if (r0Blend > 0.0) {
    let invSpan0 = 1.0 / (128.0 * grid.ring0CamRelAndCell.w);
    let uv0 = vec3<f32>(eastM * invSpan0, northM * invSpan0, zSafe * 0.25);
    let s0 = cloudReadWindBank(atlas, gridSampler, uv0, grid.windWeights.xyz);
    chosen = mix(chosen, s0, r0Blend);
  }
  let weight = baseWeight * ring1Fade;
  return CloudClipmapSample(chosen.r, weight, chosen.a, chosen.b);
}

fn cloudReadWindDensity(atlas: texture_3d<f32>, gridSampler: sampler, uv: vec3<f32>, weights: vec3<f32>) -> f32 {
  return dot(textureSampleLevel(atlas, gridSampler, uv, 0.0).rgb, weights);
}

fn cloudReadCachedColumnMacro(
  camRel: vec3<f32>, altitudeMeters: f32, grid: CloudClipmapUniforms,
  atlas: texture_3d<f32>, gridSampler: sampler,
) -> vec2<f32> {
  let baseWeight = grid.upAndWeight.w;
  let maxH = max(grid.eastAndMaxHeight.w, 1000.0);
  if (baseWeight <= 0.001 || altitudeMeters < 0.0 || altitudeMeters > maxH) { return vec2<f32>(0.0); }
  let delta = grid.ring0CamRelAndCell.xyz + camRel;
  let eastM = dot(delta, grid.eastAndMaxHeight.xyz);
  let northM = dot(delta, grid.northAndInvWarp.xyz);
  let d1Vec = vec2<f32>(eastM, northM) - grid.ringCentersEnu.zw;
  let dist1 = max(abs(d1Vec.x), abs(d1Vec.y));
  let radialOuter = grid.ringSpansAndFade.w;
  if (dist1 >= radialOuter) { return vec2<f32>(0.0); }
  let zSafe = clamp(pow(clamp(altitudeMeters / maxH, 0.0, 1.0), grid.northAndInvWarp.w), 0.5 / 32.0, 31.5 / 32.0);
  let ring1Fade = 1.0 - smoothstep(grid.ringSpansAndFade.z, radialOuter, dist1);
  let invSpan1 = 1.0 / (128.0 * grid.ring1CamRelAndCell.w);
  let uv1 = vec3<f32>(eastM * invSpan1, northM * invSpan1, 0.25 + zSafe * 0.25);
  return vec2<f32>(cloudReadWindDensity(atlas, gridSampler, uv1, grid.windWeights.xyz), baseWeight * ring1Fade);
}

fn cloudReadCachedColumnDensityOnly(
  camRel: vec3<f32>, altitudeMeters: f32, grid: CloudClipmapUniforms,
  atlas: texture_3d<f32>, gridSampler: sampler, requireFullWeight: bool,
) -> vec2<f32> {
  let baseWeight = grid.upAndWeight.w;
  let maxH = max(grid.eastAndMaxHeight.w, 1000.0);
  if (baseWeight <= 0.001 || (requireFullWeight && baseWeight < 0.999) || altitudeMeters < 0.0 || altitudeMeters > maxH) { return vec2<f32>(0.0); }
  let delta = grid.ring0CamRelAndCell.xyz + camRel;
  let eastM = dot(delta, grid.eastAndMaxHeight.xyz);
  let northM = dot(delta, grid.northAndInvWarp.xyz);
  let d1Vec = vec2<f32>(eastM, northM) - grid.ringCentersEnu.zw;
  let dist1 = max(abs(d1Vec.x), abs(d1Vec.y));
  let radialOuter = grid.ringSpansAndFade.w;
  if (dist1 >= radialOuter || (requireFullWeight && dist1 >= grid.ringSpansAndFade.z)) { return vec2<f32>(0.0); }
  let zSafe = clamp(pow(clamp(altitudeMeters / maxH, 0.0, 1.0), grid.northAndInvWarp.w), 0.5 / 32.0, 31.5 / 32.0);
  let ring1Fade = 1.0 - smoothstep(grid.ringSpansAndFade.z, radialOuter, dist1);
  let d0Vec = vec2<f32>(eastM, northM) - grid.ringCentersEnu.xy;
  let r0Half = grid.ringSpansAndFade.x;
  let r0Blend = 1.0 - smoothstep(r0Half * 0.72, r0Half * 0.96, max(abs(d0Vec.x), abs(d0Vec.y)));
  var dens: f32 = 0.0;
  if (r0Blend < 1.0) {
    let invSpan1 = 1.0 / (128.0 * grid.ring1CamRelAndCell.w);
    dens = cloudReadWindDensity(atlas, gridSampler, vec3<f32>(eastM * invSpan1, northM * invSpan1, 0.25 + zSafe * 0.25), grid.windWeights.xyz);
  }
  if (r0Blend > 0.0) {
    let invSpan0 = 1.0 / (128.0 * grid.ring0CamRelAndCell.w);
    dens = mix(dens, cloudReadWindDensity(atlas, gridSampler, vec3<f32>(eastM * invSpan0, northM * invSpan0, zSafe * 0.25), grid.windWeights.xyz), r0Blend);
  }
  return vec2<f32>(dens, baseWeight * ring1Fade);
}
