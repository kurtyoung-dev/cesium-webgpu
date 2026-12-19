override regionalCloudHistory: bool = false;

// Cloud Temporal Reprojection + Accumulation — WebGPU
//
// Third pass of the cloud reconstruction stack, between the half-resolution
// raymarch and bilateral upscale.
//
// The checkerboard path uses the current ray's opacity-weighted distance.
// Ordinary half resolution uses the midpoint of the nearest shell interval.
// The reconstruction consumer reads validated motion from its producer.
// History is clipped to the current neighborhood and weighted by coverage.
//
// The reprojection is planet-correct:
//   1. reconstruct the current anchor in current-camera-relative coordinates;
//   2. use the measured depth when available or intersect the WGS84 shells,
//   3. add CPU-f64 `currentCameraWC - previousCameraWC`;
//   4. project through the previous relative-to-eye view-projection matrix.
//
// No full-ECEF vec3<f32> is ever formed. The current-only path is the safe
// fallback for first use, discontinuities, missing transforms, shell misses,
// behind-camera reprojection, and off-screen history.

const WGS84_EQUATORIAL_RADIUS: f32 = 6378137.0;
const WGS84_POLAR_RADIUS: f32 = 6356752.314245179;

//>>ifdef CLOUD_RECONSTRUCTION_CONSUME
// rgba16float's relative quantum near 1, `2^-10`. The moment attachment stores
// four half-floats independently, so `E[x²]` and `E[x]²` can disagree by about
// this much from rounding alone. It is a storage tolerance rather than a quality
// threshold: nothing about the cloud changes if it moves, only what counts as a
// self-consistent record.
const CLOUD_MOMENT_F16_QUANTUM: f32 = 0.0009765625;
//>>endif

struct TemporalUniforms {
  // Previous-frame projection × rotation-only view.
  previousViewProjectionRelativeToEye: mat4x4<f32>,
  // Inverse of the current projection × rotation-only view.
  inverseCurrentViewProjectionRelativeToEye: mat4x4<f32>,

  // Current ECEF camera split (same values as the primary march) + history blend.
  encodedCameraHighAndBlend: vec4<f32>,
  // Low split + CPU-f64 WGS84 cartographic height.
  encodedCameraLowAndHeight: vec4<f32>,
  // currentCameraWC - previousCameraWC, computed on CPU in f64; w = half width.
  cameraDeltaAndWidth: vec4<f32>,
  // Configured primary deck bottom/top; z = half height.
  primaryDeckAndResolutionY: vec4<f32>,
  // Low bottom/top + middle bottom/top.
  deckBoundsLowMid: vec4<f32>,
  // High bottom/top; z = multi-deck enabled; w = current-only/history-invalid.
  deckBoundsHighAndFlags: vec4<f32>,
  // Generation, reset reasons, Scene frame, reserved. Probe-visible only.
  historyDiagnostics: vec4<f32>,
};

@group(0) @binding(0) var currentHalfTex: texture_2d<f32>;
@group(0) @binding(1) var historyTex: texture_2d<f32>;
@group(0) @binding(2) var linearSampler: sampler;
@group(0) @binding(3) var<uniform> u: TemporalUniforms;
//>>ifdef CLOUD_RECONSTRUCTION_CONSUME
// The reconstruction attachment set, produced this frame between the march and
// this pass. All three are read with `textureLoad`: `depth` is rg32float and is
// not filterable without the optional `float32-filterable` feature, and the
// other two carry per-texel facts — a validity flag, a moment pair — that a
// linear tap would silently average into nonsense.
@group(0) @binding(4) var reconstructionDepthTex: texture_2d<f32>;
@group(0) @binding(5) var reconstructionVelocityTex: texture_2d<f32>;
@group(0) @binding(6) var reconstructionMomentsTex: texture_2d<f32>;
//>>endif
//>>ifdef CLOUD_CHECKERBOARD_MARCH
@group(0) @binding(4) var cbSceneDepthTex: texture_2d<f32>;
@group(0) @binding(5) var cbCloudDepthTex: texture_2d<f32>;
//>>endif

struct VertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vertexMain(@builtin(vertex_index) vid: u32) -> VertexOutput {
  var out: VertexOutput;
  let x = f32((vid << 1u) & 2u) * 2.0 - 1.0;
  let y = f32(vid & 2u) * 2.0 - 1.0;
  out.position = vec4<f32>(x, y, 0.0, 1.0);
  out.uv = vec2<f32>(x * 0.5 + 0.5, 1.0 - (y * 0.5 + 0.5));
  return out;
}

// Current UV → current-camera-relative world direction. WebGPU framebuffer UV
// grows downward, so Y is flipped back to NDC before unprojection. Depth 0.9999
// avoids the far-plane w≈0 singularity used by the shared TAA path.
fn currentRelativeRay(uv: vec2<f32>) -> vec3<f32> {
  let currentNdc = vec4<f32>(
    uv.x * 2.0 - 1.0,
    1.0 - uv.y * 2.0,
    0.9999,
    1.0
  );
  let currentRelative =
    u.inverseCurrentViewProjectionRelativeToEye * currentNdc;
  return normalize(currentRelative.xyz / currentRelative.w);
}

fn cloudShellAxes(height: f32) -> vec3<f32> {
  return vec3<f32>(
    WGS84_EQUATORIAL_RADIUS + height,
    WGS84_EQUATORIAL_RADIUS + height,
    WGS84_POLAR_RADIUS + height
  );
}

// Camera-relative ray / expanded-WGS84 ellipsoid intersection. Scale the
// encoded center parts independently, then cancel the high part before the low
// refinement, matching the primary cloud march's RTE contract.
fn rayEllipsoidIntersectRTE(
  rd: vec3<f32>,
  centerHigh: vec3<f32>,
  centerLow: vec3<f32>,
  axes: vec3<f32>,
) -> vec2<f32> {
  let rdScaled = rd / axes;
  let centerHighScaled = centerHigh / axes;
  let centerLowScaled = centerLow / axes;
  let a = max(dot(rdScaled, rdScaled), 1e-20);
  let tClosest =
    (dot(rdScaled, centerHighScaled) + dot(rdScaled, centerLowScaled)) / a;
  let closest =
    (rdScaled * tClosest - centerHighScaled) - centerLowScaled;
  let halfChordSq = (1.0 - dot(closest, closest)) / a;
  if (halfChordSq < 0.0) {
    return vec2<f32>(-1.0);
  }
  let halfChord = sqrt(halfChordSq);
  return vec2<f32>(tClosest - halfChord, tClosest + halfChord);
}

// Return the nearest visible interval through one WGS84 cloud shell. This is a
// representative geometric proxy rather than physical cloud depth; the
// per-pixel front and weighted depths come from the reconstruction attachments.
fn shellIntervalRTE(
  rd: vec3<f32>,
  deckBottom: f32,
  deckTop: f32,
) -> vec2<f32> {
  let centerHigh = -u.encodedCameraHighAndBlend.xyz;
  let centerLow = -u.encodedCameraLowAndHeight.xyz;
  let innerHit = rayEllipsoidIntersectRTE(
    rd,
    centerHigh,
    centerLow,
    cloudShellAxes(deckBottom)
  );
  let outerHit = rayEllipsoidIntersectRTE(
    rd,
    centerHigh,
    centerLow,
    cloudShellAxes(deckTop)
  );
  if (outerHit.x < 0.0 && outerHit.y < 0.0) {
    return vec2<f32>(-1.0);
  }

  let cameraHeight = u.encodedCameraLowAndHeight.w;
  var tStart: f32;
  var tEnd: f32;
  if (cameraHeight < deckBottom) {
    // Camera is inside the inner ellipsoid: exit inner, then exit outer.
    tStart = max(innerHit.y, 0.0);
    tEnd = outerHit.y;
  } else if (cameraHeight > deckTop) {
    // Camera is outside the outer ellipsoid: enter outer, then either enter
    // inner or leave outer when the ray is tangent to/misses the inner surface.
    tStart = max(outerHit.x, 0.0);
    tEnd = outerHit.y;
    if (innerHit.x > tStart) {
      tEnd = min(tEnd, innerHit.x);
    }
  } else {
    // Camera is already inside the shell. The first positive inner/outer
    // boundary is the end of the currently visible interval.
    tStart = 0.0;
    tEnd = outerHit.y;
    if (innerHit.x > 0.0) {
      tEnd = min(tEnd, innerHit.x);
    }
  }

  if (tEnd <= tStart) {
    return vec2<f32>(-1.0);
  }
  return vec2<f32>(tStart, tEnd);
}

fn representativeShellDistance(rd: vec3<f32>) -> f32 {
  if (u.deckBoundsHighAndFlags.z < 0.5) {
    let interval = shellIntervalRTE(
      rd,
      u.primaryDeckAndResolutionY.x,
      u.primaryDeckAndResolutionY.y
    );
    if (interval.x < 0.0) {
      return -1.0;
    }
    return 0.5 * (interval.x + interval.y);
  }

  // Multi-deck history follows the nearest composited shell interval. This is
  // deterministic below, inside, and above all configured decks.
  let low = shellIntervalRTE(
    rd,
    u.deckBoundsLowMid.x,
    u.deckBoundsLowMid.y
  );
  let middle = shellIntervalRTE(
    rd,
    u.deckBoundsLowMid.z,
    u.deckBoundsLowMid.w
  );
  let high = shellIntervalRTE(
    rd,
    u.deckBoundsHighAndFlags.x,
    u.deckBoundsHighAndFlags.y
  );

  var bestStart = 1e30;
  var bestDistance = -1.0;
  if (low.x >= 0.0 && low.x < bestStart) {
    bestStart = low.x;
    bestDistance = 0.5 * (low.x + low.y);
  }
  if (middle.x >= 0.0 && middle.x < bestStart) {
    bestStart = middle.x;
    bestDistance = 0.5 * (middle.x + middle.y);
  }
  if (high.x >= 0.0 && high.x < bestStart) {
    bestDistance = 0.5 * (high.x + high.y);
  }
  return bestDistance;
}

//>>ifdef CLOUD_CHECKERBOARD_MARCH
// A forward flight can replace the cloud around the eye while its central
// ray stays on the same pixel. Include motion relative to the wind at the
// visible cloud distance, and retain the reactive path at fast clock rates.
fn cbSampleConfidence(
  screenTravel: f32, relativeMeters: f32, distance: f32, height: f32, update: f32,
) -> f32 {
  let parallax = relativeMeters * height / max(distance, 1.0);
  let travel = max(screenTravel, parallax);
  return (1.0 - smoothstep(0.06, 0.65, travel)) * (1.0 - smoothstep(0.18, 0.44, update));
}

fn cbLoadDepth(uv: vec2<f32>) -> f32 {
  let dSize = vec2<i32>(textureDimensions(cbSceneDepthTex));
  let px = clamp(vec2<i32>(uv * vec2<f32>(dSize)), vec2<i32>(0), dSize - vec2<i32>(1));
  return textureLoad(cbSceneDepthTex, px, 0).r;
}

fn cbSpatialReconstruct(
  halfPix: vec2<i32>,
  halfResF: vec2<f32>,
  qSize: vec2<i32>,
  bayerOff: vec2<i32>,
) -> vec4<f32> {
  let centerUv = (vec2<f32>(halfPix) + vec2<f32>(0.5)) / halfResF;
  let centerDepth = cbLoadDepth(centerUv);
  let baseQ = vec2<f32>(halfPix - bayerOff) * 0.5;
  let q0 = vec2<i32>(floor(baseQ));
  let f = clamp(baseQ - vec2<f32>(q0), vec2<f32>(0.0), vec2<f32>(1.0));
  var accum = vec4<f32>(0.0);
  var wSum = 0.0;
  for (var dy: i32 = 0; dy <= 1; dy = dy + 1) {
    let wy = select(1.0 - f.y, f.y, dy == 1);
    for (var dx: i32 = 0; dx <= 1; dx = dx + 1) {
      let wx = select(1.0 - f.x, f.x, dx == 1);
      let qCoord = clamp(q0 + vec2<i32>(dx, dy), vec2<i32>(0), qSize - vec2<i32>(1));
      let tapHalf = vec2<f32>(qCoord * 2 + bayerOff) + vec2<f32>(0.5);
      let tapUv = clamp(tapHalf / halfResF, vec2<f32>(0.0), vec2<f32>(1.0));
      let tapDepth = cbLoadDepth(tapUv);
      let dDiff = centerDepth - tapDepth;
      let dw = exp(-(dDiff * dDiff) / 2.5e-5);
      let w = max(wx * wy, 0.05) * max(dw, 1e-3);
      accum = accum + textureLoad(currentHalfTex, qCoord, 0) * w;
      wSum = wSum + w;
    }
  }
  return accum / max(wSum, 1e-4);
}
//>>endif

@fragment
fn fragmentMain(input: VertexOutput) -> @location(0) vec4<f32> {
  let uv = input.uv;
//>>ifdef CLOUD_CHECKERBOARD_MARCH
  let halfResF = max(
    vec2<f32>(u.cameraDeltaAndWidth.w, u.primaryDeckAndResolutionY.z),
    vec2<f32>(1.0),
  );
  let qSize = max(vec2<i32>(textureDimensions(currentHalfTex)), vec2<i32>(1));
  let halfPix = clamp(
    vec2<i32>(input.position.xy),
    vec2<i32>(0),
    vec2<i32>(halfResF) - vec2<i32>(1),
  );
  let rawSlot = u32(max(round(u.primaryDeckAndResolutionY.w) - 1.0, 0.0)) & 3u;
  var bayerOff = vec2<i32>(0, 0);
  if (rawSlot == 1u) {
    bayerOff = vec2<i32>(1, 1);
  } else if (rawSlot == 2u) {
    bayerOff = vec2<i32>(1, 0);
  } else if (rawSlot == 3u) {
    bayerOff = vec2<i32>(0, 1);
  }
  let isFreshPixel = ((halfPix.x & 1) == bayerOff.x) && ((halfPix.y & 1) == bayerOff.y);
  let qCenter = clamp(halfPix >> vec2<u32>(1u), vec2<i32>(0), qSize - vec2<i32>(1));
  let freshTexel = textureLoad(currentHalfTex, qCenter, 0);
  let reconTexel = cbSpatialReconstruct(halfPix, halfResF, qSize, bayerOff);
  let current = select(reconTexel, freshTexel, isFreshPixel);
//>>else
  let current = textureSampleLevel(currentHalfTex, linearSampler, uv, 0.0);
//>>endif

  // First use or any coarse discontinuity seeds identity history.
  if (u.deckBoundsHighAndFlags.w > 0.5) {
    return current;
  }

//>>ifdef CLOUD_RECONSTRUCTION_CONSUME
  // Attachment-driven history validation.
  //
  // The `//>>else` path below re-derives the anchor from a geometric proxy, the
  // shell-interval midpoint, and re-projects it itself. Here the producer has
  // already published the facts: a transmittance-weighted cloud depth, the
  // screen-space motion that depth implies, whether that motion was
  // reprojectable at all, and the moment pair over the current neighbourhood.
  // This pass reads them instead of guessing.
  //
  // What this branch implements is the read path and non-parametric validity: a
  // fact the producer recorded (validity 0, the no-cloud sentinel), an internal
  // consistency requirement on the moment record, and one early-out that is
  // output-equivalent to running the full path. No number below is a quality
  // knob; the only tolerance is the storage format's own quantum. Thresholded
  // tests — a depth-delta bound, a variance-clip width, a reactivity ramp, a
  // wind-advected reprojection — are not implemented in either variant.
  let resolutionF = max(
    vec2<f32>(
      u.cameraDeltaAndWidth.w,
      u.primaryDeckAndResolutionY.z
    ),
    vec2<f32>(1.0)
  );
  let center = clamp(
    vec2<i32>(input.position.xy),
    vec2<i32>(0, 0),
    vec2<i32>(resolutionF) - vec2<i32>(1, 1)
  );

  // One fetch carries both moment pairs. `variance = E[x²] - E[x]²` for each.
  let moments = textureLoad(reconstructionMomentsTex, center, 0);
  let depthVariance = moments.g - moments.r * moments.r;
  let coverageVariance = moments.a - moments.b * moments.b;

  // A well-formedness check, not a policy. A real distribution always has
  // `E[x²] >= E[x]²`; the attachment stores all four moments in rgba16float,
  // whose relative quantum near 1 is `2^-10`, so the two can disagree by that
  // much purely from rounding. A record that violates the inequality by more
  // than the format can explain did not come from a distribution, and nothing
  // downstream — least of all a variance clip — can be built on it, so the frame
  // falls back to current-only, the same safe route every other failure takes.
  if (
    depthVariance < -CLOUD_MOMENT_F16_QUANTUM ||
    coverageVariance < -CLOUD_MOMENT_F16_QUANTUM
  ) {
    return current;
  }

  // An output-equivalent early-out, and the first real work reduction the
  // attachments buy. `moments.b` is the mean alpha over the producer's 3×3
  // neighbourhood — the same nine texels, under the same clamp-to-edge, that the
  // neighbourhood clamp below reads. When it is zero every neighbour had alpha
  // 0, and the march emits premultiplied radiance, so every neighbour's RGB is 0
  // too: the clamp bounds collapse to (0,0,0,0), history clamps to zero, and
  // `mix(0, current, blend)` returns `current` for any blend. Returning here
  // skips the history fetch and eight texture taps for a provably identical
  // pixel. The variance has to agree that the neighbourhood is empty — a zero
  // mean beside a non-zero second moment is an inconsistent record, and this
  // early-out must not fire on one.
  if (moments.b <= 0.0 && coverageVariance <= CLOUD_MOMENT_F16_QUANTUM) {
    return current;
  }

  // The producer's own verdict. `B` is 0 when the anchor, the previous
  // transform, or the reprojected position was unusable — the distinction two
  // motion channels cannot express, and the reason the velocity attachment is
  // four channels wide.
  let velocity = textureLoad(reconstructionVelocityTex, center, 0);
  if (velocity.b < 0.5) {
    return current;
  }

  // The no-cloud sentinel must propagate, never read as distance zero. `G` is
  // the transmittance-weighted mean the march accumulated in this variant, so
  // this is a physical cloud depth rather than the shell midpoint.
  let reconstructionDepth = textureLoad(reconstructionDepthTex, center, 0);
  if (reconstructionDepth.g < 0.0) {
    return current;
  }

  // `RG` is the current UV minus the reprojected previous UV, so the previous
  // sample sits at `uv - motion`. Nothing is re-projected here: re-deriving it
  // would be a second implementation of the producer's transform, and the two
  // would drift apart.
  let previousUv = uv - velocity.rg;
  if (
    previousUv.x < 0.0 ||
    previousUv.x > 1.0 ||
    previousUv.y < 0.0 ||
    previousUv.y > 1.0
  ) {
    return current;
  }
  let resolution = resolutionF;
//>>else
  let rayDirection = currentRelativeRay(uv);
//>>ifdef CLOUD_CHECKERBOARD_MARCH
  // Use the visible volume on this quad's sampled ray. A near cloud edge
  // can move many pixels while the midpoint of its shell is almost static.
  var shellDistance = textureLoad(cbCloudDepthTex, qCenter, 0).g;
  // A miss on this slot can still have covered neighbors. Preserve their
  // history across jitter phases instead of returning an unfiltered fringe.
  if (shellDistance <= 0.0) {
    shellDistance = representativeShellDistance(rayDirection);
  }
//>>else
  let shellDistance = representativeShellDistance(rayDirection);
//>>endif
  if (shellDistance < 0.0) {
    return current;
  }

  let currentEyeRelative = rayDirection * shellDistance;
  let previousEyeRelative =
    currentEyeRelative + u.cameraDeltaAndWidth.xyz;
  let previousClip =
    u.previousViewProjectionRelativeToEye *
    vec4<f32>(previousEyeRelative, 1.0);
  if (previousClip.w <= 0.0) {
    return current;
  }

  let previousNdc = previousClip.xy / previousClip.w;
  let previousUv = vec2<f32>(
    previousNdc.x * 0.5 + 0.5,
    1.0 - (previousNdc.y * 0.5 + 0.5)
  );
  if (
    previousUv.x < 0.0 ||
    previousUv.x > 1.0 ||
    previousUv.y < 0.0 ||
    previousUv.y > 1.0
  ) {
    return current;
  }

  // Pay the 3×3 clamp neighborhood only for a valid history reprojection.
  // Shell misses, behind-camera anchors, and off-screen history return above.
  let resolution = max(
    vec2<f32>(
      u.cameraDeltaAndWidth.w,
      u.primaryDeckAndResolutionY.z
    ),
    vec2<f32>(1.0)
  );
//>>endif
  if (regionalCloudHistory) {
    // Linear history filtering is valid only when both previous texel rows were populated.
    let historySize = textureDimensions(historyTex);
    let packed = u32(u.historyDiagnostics.w);
    let previousRow = clamp(previousUv.y * f32(historySize.y) - 0.5, 0.0, f32(historySize.y - 1u));
    let fine = all(historySize == vec2<u32>(960u, 540u)) || all(historySize == vec2<u32>(640u, 360u)) || all(historySize == vec2<u32>(512u, 288u));
    let compact = all(historySize == vec2<u32>(240u, 135u)) || all(historySize == vec2<u32>(160u, 90u)) || all(historySize == vec2<u32>(128u, 72u));
    if ((!fine && !compact) ||
        (fine && u32(ceil(previousRow)) >= (packed >> 8u)) ||
        (compact && u32(floor(previousRow)) < (packed & 255u))) {
      return current;
    }
  }
  let texel = vec2<f32>(1.0) / resolution;
  var neighborhoodMin = current;
  var neighborhoodMax = current;
  var m1 = current;
  var m2 = current * current;
  for (var dy: i32 = -1; dy <= 1; dy = dy + 1) {
    for (var dx: i32 = -1; dx <= 1; dx = dx + 1) {
      if (dx == 0 && dy == 0) {
        continue;
      }
//>>ifdef CLOUD_CHECKERBOARD_MARCH
      let qTap = clamp(qCenter + vec2<i32>(dx, dy), vec2<i32>(0), qSize - vec2<i32>(1));
      let sample = textureLoad(currentHalfTex, qTap, 0);
//>>else
      let offset = vec2<f32>(f32(dx), f32(dy)) * texel;
      let sample =
        textureSampleLevel(currentHalfTex, linearSampler, uv + offset, 0.0);
//>>endif
      neighborhoodMin = min(neighborhoodMin, sample);
      neighborhoodMax = max(neighborhoodMax, sample);
      m1 = m1 + sample;
      m2 = m2 + sample * sample;
    }
  }

  // Variance-guided neighborhood clipping (mean ± 1.25·σ intersected with the
  // 3×3 min/max AABB) tightens rejection on moving cloud edges and terrain
  // silhouettes without extra texture taps or ghosting tails.
  let mean = m1 * (1.0 / 9.0);
  let sigma = sqrt(max(m2 * (1.0 / 9.0) - mean * mean, vec4<f32>(0.0)));
//>>ifdef CLOUD_CHECKERBOARD_MARCH
  // Symmetric variance clip across fresh and reconstructed pixels prevents
  // 2x2 dot-matrix stippling on jittered semi-transparent cloud fringes.
  let clipScale = select(1.45, 1.35, isFreshPixel);
  let clipMin = max(neighborhoodMin, mean - sigma * clipScale);
  let clipMax = min(neighborhoodMax, mean + sigma * clipScale);
//>>else
  let clipMin = max(neighborhoodMin, mean - sigma * 1.25);
  let clipMax = min(neighborhoodMax, mean + sigma * 1.25);
//>>endif

  let rawHistory =
    textureSampleLevel(historyTex, linearSampler, previousUv, 0.0);
  let history = clamp(rawHistory, clipMin, clipMax);
  // Reactive alpha divergence: raise current weight on sharp coverage transitions
  // (fast-moving cloud edges or disoccluded foreground silhouettes).
  let alphaDelta = abs(rawHistory.a - current.a);
  let baseBlend = clamp(u.encodedCameraHighAndBlend.w, 0.0, 1.0);
//>>ifdef CLOUD_CHECKERBOARD_MARCH
  // Keep fresh and non-fresh pixels phase-locked across 2x2 quads so ray-step
  // jitter converges smoothly instead of leaving stippled checkerboard dots.
  let freshTarget = mix(freshTexel, reconTexel, smoothstep(0.05, 0.45, 1.0 - freshTexel.a) * 0.28);
  let freshBlend = clamp(baseBlend + smoothstep(0.18, 0.56, alphaDelta) * 0.32, baseBlend, 0.62);
  let fillBlend = clamp(max(baseBlend * 0.42, smoothstep(0.16, 0.48, alphaDelta) * 0.42), 0.04, 0.50);
  // A nearby wall can move across several history texels with almost no
  // change in opacity. Respond to that travel even on the three filled
  // pixels. At rest the ordinary accumulation still sets the noise floor.
  let screenTravel = length((previousUv - uv) * resolution);
  let drift = smoothstep(0.05, 1.0, screenTravel);
  let response = smoothstep(0.35, 1.35, abs(mean.g - rawHistory.g) / (sigma.g + 0.002));
  let blend = max(select(fillBlend, freshBlend, isFreshPixel), drift * (0.14 + 0.28 * response));
  let resolvedCurrent = select(current, freshTarget, isFreshPixel);
  let reactive = mix(history, resolvedCurrent, blend);

  // At subpixel travel, a change in coverage can be a different ray through
  // the same thin edge. Accumulate mostly the measured ray and bound history
  // by current neighbors so newly empty regions still clear immediately.
//>>ifdef CLOUD_RECONSTRUCTION_CONSUME
  let anchorDistance = reconstructionDepth.g;
//>>else
  let anchorDistance = shellDistance;
//>>endif
  let confidence = cbSampleConfidence(
    screenTravel, length(u.cameraDeltaAndWidth.xyz), anchorDistance, resolution.y, baseBlend,
  );
  let measured = mix(clamp(rawHistory, neighborhoodMin, neighborhoodMax),
    current, select(baseBlend * 0.125, baseBlend, isFreshPixel));
  return mix(reactive, measured, confidence);
//>>else
  let blend = clamp(baseBlend + smoothstep(0.12, 0.45, alphaDelta) * 0.45, baseBlend, 1.0);
  return mix(history, current, blend);
//>>endif
}
