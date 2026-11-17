//>>ifdef CLOUD_REALIZED_PREVIEW
// The packed recipe selects these exact density and coordinate branches.
@fragment
fn cloudShadowMain(input: VertexOutput) -> @location(0) f32 {

  let deckBottom = cloud.cloudLayerBottom;
  let deckTop = cloud.cloudLayerTop;

  // The same oblate boundaries the visible march intersects. The map stays
  // single-shell — the cast shadow tracks the primary cloud layer — so the deck
  // bounds are that layer's.
  let innerAxes = cloudShellAxes(deckBottom);
  let outerAxes = cloudShellAxes(deckTop);
  let innerInverseAxes = vec3<f32>(1.0) / innerAxes;
  let outerInverseAxes = vec3<f32>(1.0) / outerAxes;
  let centerHigh = -cloud.encodedCameraHigh;
  let centerLow = -cloud.encodedCameraLow;

  // Reconstruct the column this shadow texel covers. NDC z = 0 is an arbitrary
  // plane in the orthographic frustum, and only a ray origin on the column is
  // needed: intersecting the sun ray with the boundaries re-anchors it onto the
  // shell. UV 0..1 maps to NDC -1..1, flipped for WebGPU's y-down convention.
  let ndc = vec3<f32>(input.uv.x * 2.0 - 1.0, 1.0 - input.uv.y * 2.0, 0.0);
  let columnH = cloudShadow.sunViewInvVpRelativeToEye * vec4<f32>(ndc, 1.0);
  let columnRelative = columnH.xyz / columnH.w;

  let sunDir = normalize(cloudShadow.sunDirAndSteps.xyz);
  // `sunDir` points at the sun, so the sun ray travels toward the surface as
  // -sunDir. March from the column's entry at the outer shell down to the inner.
  let rayDir = -sunDir;

  var tOuter: vec2<f32>;
  var tInner: vec2<f32>;
  {
    // Planet centre relative to the COLUMN point. The exact high term is kept
    // untouched and the small column displacement is folded into the low term,
    // preserving the high-then-low cancellation order.
    let columnCenterLow = centerLow - columnRelative;
    tOuter = rayEllipsoidIntersectRTE(rayDir, centerHigh, columnCenterLow, outerAxes);
    tInner = rayEllipsoidIntersectRTE(rayDir, centerHigh, columnCenterLow, innerAxes);
  }

  if (tOuter.y < 0.0) {
    // Column misses the shell entirely (sun grazing past the limb) — no shadow.
    return 0.0;
  }
  // Enter at the near outer-shell crossing (clamped to in-front), exit at the far
  // outer crossing OR the near inner crossing if the ray dips below the inner shell.
  var tStart = max(tOuter.x, 0.0);
  var tEnd = tOuter.y;
  if (tInner.x > 0.0) { tEnd = min(tEnd, tInner.x); }
  if (tEnd <= tStart) {
    return 0.0;
  }

  let steps = max(2, i32(cloudShadow.sunDirAndSteps.w));
  let stepSize = (tEnd - tStart) / f32(steps);
  var opticalDepth: f32 = 0.0;
  for (var i: i32 = 0; i < steps; i = i + 1) {
    let t = tStart + (f32(i) + 0.5) * stepSize;
    let sampleRelative = columnRelative + rayDir * t;
    {
      let hf = ellipsoidShellHeightFractionRTE(
        sampleRelative, centerHigh, centerLow,
        innerInverseAxes, outerInverseAxes
      );
      opticalDepth += cloudDensityRelativeWithFootprint(
        sampleRelative,
        centerHigh,
        centerLow,
        hf,
        deckBottom,
        deckTop,
        stepSize,
      ) * stepSize;
    }
  }
  // Clamp to keep the f16 store finite and the consumer's exp() in range. The
  // raw integral over a dense ~2.5 km shell at densityMultiplier ~0.3 is of
  // order 10² to 10³, so a cap well under the f16 maximum leaves headroom while
  // stopping a runaway density from writing a NaN into the map.
  return clamp(opticalDepth, 0.0, 8000.0);
}
//>>endif