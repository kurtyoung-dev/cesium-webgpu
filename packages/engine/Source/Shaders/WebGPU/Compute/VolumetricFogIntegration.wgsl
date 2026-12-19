// Integrate the observer's sky once per view ray. The directional field
// already contains atmospheric multiple scattering, but no solar disk.
@group(0) @binding(13) var fogSkyView: texture_2d<f32>;

fn fogSkyRadiance(gid: vec3<u32>) -> vec3<f32> {
  if (u.iblAmbient.w < 0.5) {
    return vec3<f32>(0.0);
  }

  let ray = normalize(froxelOffsetFromCamera(gid));
  let up = normalize(u.cameraAndPlanet.xyz);
  let sun = u.sunDirectionAndIntensity.xyz;
  let tangent = sun - up * dot(up, sun);
  let zenith = clamp(dot(ray, up), -1.0, 1.0);
  let horizontal = sqrt(max(1.0 - zenith * zenith, 0.0));
  let projected = dot(ray, tangent) * inverseSqrt(max(dot(tangent, tangent), 1e-10));
  let x = clamp(projected, -horizontal, horizontal);
  let y = sqrt(max(0.0, horizontal * horizontal - x * x));

  // Solid angle is d(azimuth) d(cosine of zenith). Integrate both
  // hemispheres with narrower bands near the horizon. The table folds
  // azimuth about the solar plane, so one read covers two directions.
  let mu = array<f32, 6>(-0.70, -0.25, -0.05, 0.05, 0.25, 0.70);
  let width = array<f32, 6>(0.60, 0.30, 0.10, 0.10, 0.30, 0.60);
  let g = clamp(u.albedoAnisotropy.w, -0.9, 0.9);
  var sum = vec3<f32>(0.0);
  var mass = 0.0;
  for (var j = 0; j < 6; j++) {
    let v = 0.5 + 0.5 * sign(mu[j]) * sqrt(abs(mu[j]));
    let radius = sqrt(1.0 - mu[j] * mu[j]);
    for (var k = 0; k < 8; k++) {
      let a = (f32(k) + 0.5) / 8.0;
      let along = zenith * mu[j] + x * radius * cos(a * PI);
      let across = y * radius * sin(a * PI);
      let weight = width[j] * (
        henyeyGreenstein(along + across, g) + henyeyGreenstein(along - across, g)
      );
      let sky = textureSampleLevel(fogSkyView, fogLutSampler, vec2<f32>(a, v), 0.0);
      sum += max(sky.rgb, vec3<f32>(0.0)) * weight;
      mass += weight;
    }
  }
  // Normalize the finite quadrature so a uniform field stays uniform.
  // The HDR path shares the sky's exposure. A display target needs a
  // bounded source before it is mixed with its already encoded background.
  let light = sum / max(mass, 1e-6);
  var source = light * FOG_LINEAR_EXPOSURE;
  if (u.iblAmbient.w < 1.5) {
    source = pow(light / (vec3<f32>(1.0) + light), vec3<f32>(1.0 / 2.2));
  }
  return source * u.albedoAnisotropy.rgb;
}

// Single thread per (x, y), serial walk over z. Dispatched as
// (ceil(W/8), ceil(H/8), 1) — note z=1 unlike the other two passes.
@compute @workgroup_size(8, 8, 1)
fn integrate(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= u.resolution.x || gid.y >= u.resolution.y) {
    return;
  }

  let res = vec3<f32>(u.resolution.xyz);
  let depthCount = u.resolution.z;

  let godRaysActive = u.cloudShadowHiFi.w > 0.5;
  let diffuseSky = fogSkyRadiance(gid) * select(1.0, 0.025, godRaysActive);
  var accumScattered = vec3<f32>(0.0);
  var transmittance = 1.0;

  // Per-(pixel, frame) blue-noise slice-depth jitter. When the temporal flag is
  // OFF, `jitterPhase` is exactly 0.0 so the depth slicing below is
  // byte-identical to the non-jittered path. When ON, each frame offsets every
  // slice's sampled depth by a fractional [-0.5, 0.5) sub-slice amount, so
  // successive jittered marches sample different points along the ray; the
  // temporal resolve pass accumulates them into a clean,
  // high-effective-sample-count volume (the grazing-ray cap is lifted because a
  // single frame no longer has to resolve the whole march).
  var jitterPhase = 0.0;
  if (u.temporal.x > 0.5) {
    let ign = interleavedGradientNoise(
      f32(gid.x), f32(gid.y), u.temporal.y
    );
    jitterPhase = ign - 0.5;
  }

  // Pre-compute the previous slice's depth so we can take the slice
  // thickness for extinction. The first slice spans (near, depth(1)).
  // The jitter shifts the slice boundaries coherently so the per-slice
  // thickness stays positive and the march still covers (near, far).
  var prevDepth = sliceToLinearDepth(jitterPhase, res.z);

  for (var k: u32 = 0u; k < depthCount; k = k + 1u) {
    let coord = vec3<i32>(i32(gid.x), i32(gid.y), i32(k));
    let s = textureLoad(scatteringIn, coord);
    // `sourceRadiance` is the DENSITY-INDEPENDENT in-scatter source the
    // scattering pass wrote (albedo × phase-weighted light + ambient).
    let sourceRadiance = s.rgb + diffuseSky;
    let density = s.a;

    let curDepth = sliceToLinearDepth(f32(k) + 1.0 + jitterPhase, res.z);
    let sliceThickness = max(curDepth - prevDepth, 0.0);
    prevDepth = curDepth;

    // ENERGY-CONSERVING SINGLE-SCATTER.
    //
    // Optical depth of this slice and its Beer-Lambert transmittance:
    //   tau               = σ_t · Δz
    //   sliceTransmittance = exp(-tau)
    //
    // The analytic transmittance-weighted in-scatter integral over the
    // slice is `sourceRadiance · (1 - sliceTransmittance)` — the fraction
    // of light the slice absorbs is exactly the fraction it scatters back
    // toward the eye (albedo folded into `sourceRadiance`). This is
    // BOUNDED to ≤ sourceRadiance per slice, so accumulating it across the
    // whole march can never exceed the source radiance no matter how long
    // the low-altitude horizon path is. That replaces the prior unbounded
    // `sourceRadiance · density · Δz` term that blew past the 1.0 display
    // clamp across a <1.2× density window (the whiteout cliff).
    let tau = max(density * sliceThickness, 0.0);
    // `temporal.z` is the lean-resolve lane. Clear, every slice is
    // integrated; set, a slice of negligible optical depth is skipped.
    if (u.temporal.z < 0.5 || tau > 1.0e-5) {
      let sliceTransmittance = exp(-tau);
      let inscatter = sourceRadiance * (1.0 - sliceTransmittance);

      // Front-to-back: weight each slice's in-scatter by the transmittance
      // accumulated from the camera up to this slice, then attenuate the
      // running transmittance by this slice. `transmittance` is the SAME
      // energy-conserving product the composite multiplies the scene color
      // by, so opacity and in-scatter color stay consistent.
      accumScattered = accumScattered + transmittance * inscatter;
      transmittance = transmittance * sliceTransmittance;
    }

    textureStore(
      integratedOut,
      coord,
      vec4<f32>(accumScattered, transmittance),
    );
  }
}
