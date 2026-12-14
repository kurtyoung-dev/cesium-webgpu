//>>ifdef CLOUD_REALIZED_PREVIEW
// The packed recipe selects these exact density and coordinate branches.
fn marchDeck(
  rayOrigin: vec3<f32>,
  rayDir: vec3<f32>,
  sceneDepth: f32,
  deckBottom: f32,
  deckTop: f32,
  msOctaves: i32,
  centerHigh: vec3<f32>,
  centerLow: vec3<f32>,
  marchSamplePhase: f32,
) -> DeckResult {
  var result: DeckResult;
  result.hazed = vec3<f32>(0.0);
  result.alpha = 0.0;

  // Cloud shells follow WGS84's oblate figure rather than using the equatorial
  // radius as a sphere at every latitude.
  let innerAxes = cloudShellAxes(deckBottom);
  let outerAxes = cloudShellAxes(deckTop);
  let innerInverseAxes = vec3<f32>(1.0) / innerAxes;
  let outerInverseAxes = vec3<f32>(1.0) / outerAxes;

  // Intersect the ray with the two oblate shell boundaries. The high-precision
  // branch works camera-relative from a high/low centre; the other branch works
  // in world coordinates. Both use the same WGS84 geometry.
  var tInner: vec2<f32>;
  var tOuter: vec2<f32>;
  {
    tInner = rayEllipsoidIntersectRTE(rayDir, centerHigh, centerLow, innerAxes);
    tOuter = rayEllipsoidIntersectRTE(rayDir, centerHigh, centerLow, outerAxes);
  }

  // No intersection with the shell — transparent (no contribution).
  if (tOuter.x < 0.0 && tOuter.y < 0.0) {
    return result;
  }

  // The CPU already has the f64 WGS84 Cartographic height. Reusing it avoids a
  // per-deck GPU conversion, and avoids the polar misclassification a spherical
  // `length(p) - planetRadius` height would produce.
  let cameraAltitude = cloud.cameraGeodeticHeight;
  var tStart: f32;
  var tEnd: f32;

  if (cameraAltitude < deckBottom) {
    // Below clouds: cross the inner boundary before entering the cloud shell.
    tStart = max(tInner.y, 0.0);
    tEnd = tOuter.y;
  } else if (cameraAltitude > deckTop) {
    // A ray may cross the outer shell without reaching the inner boundary.
    tStart = max(tOuter.x, 0.0);
    tEnd = select(tOuter.y, min(tOuter.y, tInner.x), tInner.x > tStart);
  } else {
    // Stop at the first forward boundary, whether the ray points in or out.
    tStart = 0.0;
    tEnd = select(tOuter.y, min(tOuter.y, tInner.x), tInner.x > 0.0);
  }

  // Depth occlusion. Stop the march at opaque scene geometry — globe, terrain,
  // tiles — so clouds do not render through the Earth. `sceneDepth` is the
  // renderer-wide log depth; convert its eye-axis distance to the normalized
  // ray parameter before clamping tEnd. Sky pixels carry the cleared far depth,
  // so no clamp applies and the full sky shell still marches. If terrain
  // sits in front of the whole layer, tEnd clamps below tStart and the early-out
  // below returns transparent. Nothing writes depth: clouds are a translucent
  // over-composite.
//>>ifdef CLOUD_REVERSE_Z_DEPTH
  if (sceneDepth > 0.0) {
    let cameraForward = normalize(-cloud.inverseView[2].xyz);
    let safeNear = max(cloud.nearPlane, 1.0e-4);
    let safeFar = max(cloud.farPlane, safeNear + 1.0);
    let nearOverFar = safeNear / safeFar;
    let eyeDist = safeNear / max(nearOverFar + sceneDepth * (1.0 - nearOverFar), 1.0e-12);
    let tSceneHit = eyeDist / max(dot(rayDir, cameraForward), 1e-6);
    tEnd = min(tEnd, tSceneHit);
  }
//>>else
  if (sceneDepth < 0.999999) {
    let cameraForward = normalize(-cloud.inverseView[2].xyz);
    let tSceneHit = logDepthToEyeDistance(sceneDepth, cloud.nearPlane, cloud.farPlane) /
      max(dot(rayDir, cameraForward), 1e-6);
    tEnd = min(tEnd, tSceneHit);
  }
//>>endif

  // Far cap. Stop the march past a distance where the cloud shell subtends a
  // fraction of a pixel, since those samples cost full march budget for
  // sub-pixel return. At 0 the guard is false and tEnd is untouched.
  if (cloud.maxRayDistance > 0.0) {
    tEnd = min(tEnd, cloud.maxRayDistance);
  }

  if (tStart >= tEnd || tEnd <= 0.0) {
    return result; // transparent (this deck contributes nothing)
  }

  // Cloud march
  let steps = i32(cloud.maxSteps);
  let sunDir = normalize(cloud.sunDirection);
  let cosTheta = dot(rayDir, sunDir);
  let layerThickness = deckTop - deckBottom;

  // Adaptive coarse-to-fine march with empty-space skipping. The skip oracle is
  // a cheap, smooth, conservative low-detail density — the base shape, with no
  // Worley and no detail fetch: coarse jumps probe only that through empty
  // space; on the first base hit the march backs up one coarse step and refines
  // to steps four times smaller; it snaps back to coarse only once the base
  // shape is gone. Driving the skip from the full density instead truncates
  // clouds, because an erosion pocket has zero full density while the cloud
  // continues through it. Fine samples integrate the full eroded density on the
  // same grid a fixed march would use — fineStep is that march's step size, and
  // the back-up keeps the fine grid aligned to tStart + k·fineStep — so the
  // image is the fixed march's, with cheap base taps replacing full taps over
  // empty space at a quarter of the count. `maxSteps` governs the fine budget.
  let marchLength = tEnd - tStart;
  let growthExponent = clamp(log(max(cloud.marchStepGrowth, 1.0)) * f32(steps), 0.0, 8.0);
  var interval = 0.0;
  var processedInterval = 0.0;
  // Coarse probes span four intervals of the same near-to-far distribution.

  var transmittance: f32 = 1.0;
  var weightedColor = vec3<f32>(0.0);
  var visibleDistanceSum = 0.0;
  var visibleAltitudeSum = 0.0;

  var t: f32 = tStart;
  var tProcessed: f32 = tStart; // furthest point already examined at fine resolution
  var fine: bool = tStart <= layerThickness;
  var emptyRun: i32 = 0;
  var guard: i32 = 0;
  let maxIter: i32 = steps * 3; // permanent loop sentinel (coarse skips + fine)
  let windOffset = cloudWindOffset();
  let usePlanetDensity = planetDensityEnabled() && noiseBakedEnabled();
  // The camera-relative density coordinate is affine along this view ray.
  // Transform each per-metre increment once per pixel, rather than paying three
  // mat3 multiplies on every (often empty) march probe.
  let rayNoisePerMeter = rayDir * CLOUD_DENSITY_WORLD_TO_NOISE;
  var shapeRayPhasePerMeter = vec3<f32>(0.0);
  var warpRayPhasePerMeter = vec3<f32>(0.0);
  var detailRayPhasePerMeter = vec3<f32>(0.0);
  {
    shapeRayPhasePerMeter =
      CLOUD_DENSITY_SHAPE_ROTATION *
      (rayNoisePerMeter * cloud.puffSize);
    warpRayPhasePerMeter =
      CLOUD_DENSITY_WARP_ROTATION *
      (
        rayNoisePerMeter *
        cloud.puffSize *
        CLOUD_DENSITY_WARP_RATIO
      );
    detailRayPhasePerMeter =
      CLOUD_DENSITY_DETAIL_ROTATION *
      (rayNoisePerMeter * CLOUD_DENSITY_DETAIL_RATIO);
  }

  loop {
    if (t >= tEnd) { break; }
    if (transmittance < 0.01) { break; }
    guard = guard + 1;
    if (guard > maxIter) { break; }

    // Perspective growth uses normalized interval boundaries so refinement
    // revisits the same samples and the finite budget reaches the far boundary.
    let fineBoundary = tStart + cloudMarchIntervalBoundary(
      interval + 1.0, f32(steps), marchLength, tStart, layerThickness, growthExponent);
    let coarseBoundary = tStart + cloudMarchIntervalBoundary(
      interval + 4.0, f32(steps), marchLength, tStart, layerThickness, growthExponent);
    let curFineStep = max(min(fineBoundary, tEnd) - t, 0.0001);
    let curCoarseStep = max(min(coarseBoundary, tEnd) - t, curFineStep);

    let curStep = select(curCoarseStep, curFineStep, fine);
    // The sample phase shifts only the sample within the current interval. `t`,
    // `tProcessed`, the coarse backtracking and the interval bounds are
    // untouched, and the base and full density share this exact position.
    let sampleDistance = t + marchSamplePhase * curStep;
    let sampleOffset = rayDir * sampleDistance;
    let samplePos = rayOrigin + sampleOffset;
    // Resolve the vertical profile against the same oblate boundaries used for
    // intersection. The world-space noise domain remains unchanged.
    var heightFraction: f32;
    {
      heightFraction = ellipsoidShellHeightFractionRTE(
        sampleOffset, centerHigh, centerLow,
        innerInverseAxes, outerInverseAxes
      );
    }

    // Only the baked planet domain takes the single-evaluation macro route. The
    // live-noise and bit-13-off baked routes run the standalone functions above,
    // which is what makes them a same-build functionality oracle rather than
    // just a coordinate toggle.
    var densityCoordinates = CloudDensityCoordinates(
      vec3<f32>(0.0),
      vec3<f32>(0.0),
      vec3<f32>(0.0),
      vec3<f32>(0.0),

);
    var morphologyCoordinate = vec3<f32>(0.0);
    var macroSample = CloudMacroSample(
      0.0,
      0.0,
      densityCoordinates,
      morphologyCoordinate,
      0.0,
    );
    var base: f32 = 0.0;
    let sampleAltM = mix(deckBottom, deckTop, heightFraction);
    let deckHeightFraction = clamp(
      (sampleAltM - deckBottom) / max(deckTop - deckBottom, 1.0),
      0.0,
      1.0,
    );
    {
      {
        let relativeNoise = rayNoisePerMeter * sampleDistance;
        densityCoordinates = CloudDensityCoordinates(
          relativeNoise,
          wrapCloudDensityDomain(
            cloud.densityShapeOriginPhase +
            shapeRayPhasePerMeter * sampleDistance
          ),
          wrapCloudDensityDomain(
            cloud.densityWarpOriginPhase +
            warpRayPhasePerMeter * sampleDistance
          ),
          vec3<f32>(0.0),

);
        morphologyCoordinate =
          cloud.densityMorphologyOriginHigh +
          (cloud.densityMorphologyOriginLow + relativeNoise);
      }
      macroSample = cloudMacroSampleAt(
        samplePos,
        densityCoordinates,
        morphologyCoordinate,
        deckHeightFraction,
        deckBottom,
        deckTop,
        // The pixel footprint, clamped to the fine interval: from orbit the pixel
        // is far wider than the interval and would blur the noise to its mean
        // before the coverage gate (see cloudDensityLodFootprint).
        cloudDensityLodFootprint(sampleDistance, cloud.inverseProjection[1].y, cloud.resolution.y, curFineStep),
      );
      base = cloudBaseFromMacro(macroSample);
    }

    if (!fine) {
      // Coarse skip. On the first base hit, step back one coarse step (clamped to
      // tStart so the near cloud edge isn't read before the layer) and refine.
      if (base > 0.0001) {
        fine = true;
        emptyRun = 0;
        // Back up one coarse step to catch the cloud edge the coarse sample
        // stepped over — but never below tProcessed, so the march can't stall by
        // re-entering an already-examined span (the cause of early-out + empty).
        interval = max(interval - 4.0, processedInterval);
        t = max(tStart + cloudMarchIntervalBoundary(
          interval, f32(steps), marchLength, tStart, layerThickness, growthExponent), tProcessed);
        continue;
      }
      interval = min(interval + 4.0, f32(steps));
      t = min(coarseBoundary, tEnd);
      continue;
    }

    // Fine phase. Snap back to coarse only once the base shape has been gone for
    // two consecutive samples. Base density is smooth, so that fires on leaving
    // the cloud rather than inside an erosion pocket, where base is above 0 and
    // the full density is 0.
    if (base <= 0.0001) {
      emptyRun = emptyRun + 1;
      if (emptyRun >= 2 && t - tStart >= layerThickness * 0.5) {
        fine = false;
        emptyRun = 0;
      }
      interval = min(interval + 1.0, f32(steps));
      processedInterval = interval;
      t = min(fineBoundary, tEnd);
      tProcessed = t;
      continue;
    }
    emptyRun = 0;

    // Inside the cloud shape — integrate the full eroded density. An erosion
    // pocket, where that is 0, contributes nothing but stays in the fine phase.
    var density: f32;
    {
      // The coarse/base probe never reads erosion detail. Materialize the third
      // rotated domain only after the base oracle confirms an occupied fine
      // sample; the per-ray transformed increment was already computed above.
      {
        let detailCoordinate = wrapCloudDensityDomain(
          cloud.densityDetailOriginPhase +
          detailRayPhasePerMeter * sampleDistance
        );
        densityCoordinates.detail = detailCoordinate;
        macroSample.coordinates.detail = detailCoordinate;
      }
      density = cloudDensityFromMacro(macroSample, heightFraction);
    }
    var contributes = density > 0.001;
    if (contributes) {
      // Light contribution. The multi-scatter octaves fold the phase in per
      // octave, so the returned value already carries it.
      let sunlight = cloudLocalSunlight(samplePos, sunDir);
      var lightOpticalDepth = 0.0;
      if (dot(sunlight, sunlight) > 0.0) {
        lightOpticalDepth = lightMarch(
          samplePos, deckHeightFraction, deckBottom, deckTop,
          densityCoordinates, morphologyCoordinate,
        );
      }
      // `powder` is the resolved tier's `powderStrength`, slot 172.
      // It was the literal 0.5 here while `CloudTierPreset.powderStrength`
      // existed with no reader, which made the tier table's lighting column
      // decorative and pinned every tier to one powder signature. A preset
      // carrying 0.5 reproduces this line exactly; any other value moves the
      // image. The slot declaration at 172 carries why the neutral value is left
      // to the preset table rather than defaulted here.
      let msLight = multiScatterLight(
        lightOpticalDepth, cosTheta, cloud.powderStrength, msOctaves,
      );

      // The sunlit terms below are the general march's (marchDeck in
      // ProceduralClouds.wgsl) with no active front deck, so the two marches
      // light the same sample the same way.
      // Directional optical-depth silver lining: bright forward-scattering rim
      // around optically thin cloud edges facing the sun.
      let fwdRimCone = pow(max(cosTheta, 0.0), 8.0);
      let opticalRim = exp(-lightOpticalDepth * effectiveAbsorption() * 1.45);
      let densityRim = clamp(1.0 - density * 2.2, 0.12, 1.0);
      let silverLining = cloud.silverLiningIntensity
                       * (0.22 + 1.65 * fwdRimCone) * opticalRim * densityRim;

      // Multi-scatter relief: a direct sun lobe with a soft shoulder, a broad
      // multi-scatter bleed, and a powder darkening of thin samples, faded out
      // across the orbital altitudes.
      let orbitalBlend = smoothstep(30000.0, 80000.0, cloud.cameraGeodeticHeight);
      let effAbsBounce = effectiveAbsorption();
      let bounceHeight = deckHeightFraction;
      let directSunLobe = exp(-lightOpticalDepth * effAbsBounce * 1.95);
      let multiScatterBleed = exp(-lightOpticalDepth * effAbsBounce * 0.42);
      let nubisPowderDarken = 1.0 - 0.36 * exp(-density * curFineStep * 0.055);
      let rawDirectBounce = 13.5 * directSunLobe * nubisPowderDarken;
      let shapedDirectBounce = rawDirectBounce / (1.0 + rawDirectBounce * 0.068);
      let sunlitBackscatterBounce = (1.0 - orbitalBlend)
        * (shapedDirectBounce + 0.56 * multiScatterBleed)
        * (0.14 + 0.86 * smoothstep(0.05, 0.54, bounceHeight));
      let scatteredLight = (msLight + silverLining + sunlitBackscatterBounce) * cloud.sunIntensity;

      // Height-based color gradient (darker base, brighter top)
      let cloudColor = mix(cloud.cloudBaseColor, cloud.cloudTopColor, bounceHeight);

      // Accumulate. The view-ray extinction carries the same per-genus
      // profileExtinction the light march uses, so a genus that absorbs more is
      // also more opaque along the view ray: denser genera read consistently
      // darker and more opaque, thin genera wispier.
      var sampleTransmittance = exp(-density * curFineStep * effectiveAbsorption());
      let sampleWeight = (1.0 - sampleTransmittance) * transmittance;
      // The representative distance takes the interval this sample stands for,
      // not the jittered point inside it: the sample phase dithers where the
      // density is read, and must not also move the range the air light is
      // integrated over.
      visibleDistanceSum += sampleWeight * cloudVisibleIntervalDistance(t, curStep);
      visibleAltitudeSum += sampleWeight * (deckBottom + heightFraction * layerThickness);

      // Sky-ambient gradient and ground bounce. The blue sky lights the cloud
      // tops, at heightFraction 1, and the warm ground bounce lights the bottoms,
      // at 0, so the anti-sun shadow side reads as soft grey-blue instead of
      // near-black. It is part of the HDR radiance, so it tone-maps with the sun
      // term.
      //
      // When `ambientLutMode` is set and the multiple-scattering sky LUT is
      // baked, the constant blue/grey lerp is replaced by real time-of-day sky
      // radiance: the LUT is sampled in the up hemisphere for the sky fill on
      // cloud tops and in the down hemisphere for the ground bounce on their
      // bottoms, then lerped by heightFraction as the constant path does. It
      // falls back to the constant lerp when the LUT reads ~0.
      var skyAmbColor = cloud.skyAmbientColor;
      var groundAmbColor = cloud.groundAmbientColor;
      if ((u32(cloud.qualityFlags) & QF_AMBIENT_LUT) != 0u) {
        let localUp = normalize(samplePos);
        let ambientLutWeight = cloudAmbientSkyViewWeight(localUp, sunDir);
        if (ambientLutWeight > 0.0) {
          // Total sky radiance in each hemisphere is the sun-relative
          // single-scatter sky-view term plus the multiple-scattering residual,
          // which share a sky-view domain. The single-scatter term carries the
          // warm sunset and cool noon color; multiple scattering adds the diffuse
          // fill. The up hemisphere lights the cloud tops, down the bottoms.
          let skyHDR =
            cloudSampleSkyViewLut(localUp, localUp, sunDir)
            + cloudSampleMultipleScatterLut(localUp, localUp, sunDir);
          let skyLum = cloudLutLuminance(skyHDR);
          if (skyLum > 1e-5) {
            let groundHDR =
              cloudSampleSkyViewLut(localUp, -localUp, sunDir)
              + cloudSampleMultipleScatterLut(localUp, -localUp, sunDir);
            let groundLum = max(cloudLutLuminance(groundHDR), 1e-5);
            // Replace only the ambient hue and chroma with the real sky's, keeping
            // each constant ambient's nominal brightness, so `ambientIntensity`
            // remains the magnitude knob and the energy cannot blow out while the
            // tint tracks the true time-of-day sky: warm undersides at sunset,
            // blue at noon.
            skyAmbColor = mix(skyAmbColor,
              (skyHDR / skyLum) * cloudLutLuminance(cloud.skyAmbientColor), ambientLutWeight);
            groundAmbColor = mix(groundAmbColor,
              (groundHDR / groundLum) * cloudLutLuminance(cloud.groundAmbientColor), ambientLutWeight);
          }
        }
      }
      var ambient = mix(groundAmbColor, skyAmbColor, heightFraction)
                  * cloud.ambientIntensity;
      // Ambient floor, slot 174. Both ambient sources can reach zero —
      // the constant path when `ambientIntensity` is dialled down, and the
      // `QF_AMBIENT_LUT` path wherever the sky-view LUT is dark — and a cloud
      // lit by neither sun nor ambient composites as a black hole in the sky
      // rather than as an unlit cloud. This is the per-tier lower bound on that
      // fill, per channel so it cannot tint. Guarded so that a preset carrying 0
      // keeps the historical expression bit-for-bit; any non-zero value moves the
      // image, which is the wiring working rather than a regression.
      if (cloud.ambientFloor > 0.0) {
        ambient = max(ambient, vec3<f32>(cloud.ambientFloor));
      }

      // Tint the direct-sun term by the time-of-day sun color, warm near the
      // horizon and neutral at noon; the ambient keeps its own sky and ground
      // color. The noctilucent and nacreous iridescent tint then reshades the
      // whole sample radiance, direct sun and ambient together, rather than the
      // albedo alone — a multiplicative albedo tint is overwhelmed by the
      // additive ambient and silver-lining terms, so it would have no authority
      // over the sample color. With the mode off, specialShadeTint() returns
      // vec3(1.0). The comparison route uses the unadvected samplePos
      // coordinate; the planet-anchored route uses its stable encoded morphology
      // origin, never a wrapped or rotated texture domain.
      var specialShadeCoordinate = samplePos * 0.0003;
      {
        specialShadeCoordinate = morphologyCoordinate;
      }
      let specialTint = specialShadeTint(
        specialShadeCoordinate,
        heightFraction,
        cosTheta
      );
      weightedColor += (cloudColor * sunlight * scatteredLight +
                       ambient * cloudLocalDaylight(samplePos, sunDir))
                     * specialTint * sampleWeight;
      transmittance *= sampleTransmittance;
    }

    interval = min(interval + 1.0, f32(steps));
    processedInterval = interval;
    t = min(fineBoundary, tEnd);
    tProcessed = t;
  }

  let resolved = cloudResolveDeck(
    rayOrigin, rayDir, sunDir, tStart, tEnd, deckBottom, deckTop,
    weightedColor, transmittance, visibleDistanceSum, visibleAltitudeSum
  );
  result.hazed = resolved.rgb;
  result.alpha = resolved.a;
  return result;
}
//>>endif