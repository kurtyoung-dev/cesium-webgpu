// AerialPerspectiveFroxel — Incremental Hillaire (2020) 32x32x32 aerial-perspective bake.
//
// Wave A refactor:
//   - Dispatches 1 thread per (x, y) frustum column (`@workgroup_size(8, 8, 1)`,
//     4x4x1 workgroups = 1,024 threads) marching incrementally front-to-back across
//     all 32 slices (2 sub-steps/slice = 64 steps/column vs 32x40 = 1,280 before: ~20x faster!).
//   - When Hillaire LUTs are ready (`u.aerosolParams.w > 0.5`), samples horizon-warped
//     `transmittanceWarpedTex` + sun-independent 32x32 `multiScatterPsiTex` directly
//     inside every step (zero inner sun optical-depth loop + true multi-scattering +
//     ground bounce!), and matches `SkyAtmosphere.wgsl`'s exact radiance & SDR gamma
//     so distant ocean and terrain converge seamlessly into the sky horizon.
//   - Legacy fallback (`u.aerosolParams.w <= 0.5`) retains analytic sun OD &
//     `FROXEL_GROUND_EXPOSURE_SCALE = 0.2` for backward compatibility.

const PI: f32 = 3.141592653589793;
const DIM: u32 = 32u;
const SUB_STEPS_PER_SLICE: u32 = 2u;
const LEGACY_LIGHT_STEPS: u32 = 4u;

struct FroxelUniforms {
  cameraPositionWC: vec4<f32>,
  sunDirectionWC: vec4<f32>,
  rayleighCoefficient: vec4<f32>,
  mieCoefficient: vec4<f32>,
  params0: vec4<f32>,
  params1: vec4<f32>,
  inverseProjection: mat4x4<f32>,
  inverseViewRotation: mat4x4<f32>,
  ozoneCoefficient: vec4<f32>,
  // x = aerosolNoiseStrength, y = rayleighDepolarization, z = improvedMiePhase (>0.5),
  // w = useHillaireLuts (>0.5).
  aerosolParams: vec4<f32>,
  cloudShadowVP: mat4x4<f32>,
  // x = cloudShadowEnabled (>0.5), y = absorption, z = strength, w = linearHdrOutput (>0.5).
  cloudShadowControl: vec4<f32>,
};

@group(0) @binding(0) var<uniform> u: FroxelUniforms;
@group(0) @binding(1) var froxelTex: texture_storage_3d<rgba16float, write>;
@group(0) @binding(2) var cloudShadowTex: texture_2d<f32>;
@group(0) @binding(3) var cloudShadowSampler: sampler;
@group(0) @binding(4) var transmittanceWarpedTex: texture_2d<f32>;
@group(0) @binding(5) var multiScatterPsiTex: texture_2d<f32>;

//>>include "chunks/functions/csm_atmosphereCommon"

fn drainePhaseFunction(cosAngle: f32, g: f32, alpha: f32) -> f32 {
  let g2 = g * g;
  let denom = max(1.0 + g2 - 2.0 * g * cosAngle, 1e-4);
  let hgCore = (1.0 - g2) / (4.0 * PI * pow(denom, 1.5));
  let norm = 1.0 + alpha * (1.0 + 2.0 * g2) / 3.0;
  return hgCore * (1.0 + alpha * cosAngle * cosAngle) / max(norm, 1e-4);
}

fn improvedMiePhaseFunction(cosAngle: f32, g: f32) -> f32 {
  let clampedG = clamp(g, -0.95, 0.95);
  let hg = miePhase(cosAngle, clampedG);
  let draine = drainePhaseFunction(cosAngle, clamp(clampedG * 0.45, -0.9, 0.9), 1.0);
  return mix(hg, draine, 0.35);
}

fn miePhaseSelected(cosAngle: f32, g: f32, improvedFlag: f32) -> f32 {
  if (improvedFlag > 0.5) {
    return improvedMiePhaseFunction(cosAngle, g);
  }
  return miePhase(cosAngle, clamp(g, -0.95, 0.95));
}

fn hash31Froxel(p: vec3<f32>) -> f32 {
  var q = fract(p * vec3<f32>(0.1031, 0.1030, 0.0973));
  q += dot(q, q.yxz + 33.33);
  return fract((q.x + q.y) * q.z);
}

fn valueNoise3DFroxel(p: vec3<f32>) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let uCoord = f * f * (3.0 - 2.0 * f);
  let n000 = hash31Froxel(i + vec3<f32>(0.0, 0.0, 0.0));
  let n100 = hash31Froxel(i + vec3<f32>(1.0, 0.0, 0.0));
  let n010 = hash31Froxel(i + vec3<f32>(0.0, 1.0, 0.0));
  let n110 = hash31Froxel(i + vec3<f32>(1.0, 1.0, 0.0));
  let n001 = hash31Froxel(i + vec3<f32>(0.0, 0.0, 1.0));
  let n101 = hash31Froxel(i + vec3<f32>(1.0, 0.0, 1.0));
  let n011 = hash31Froxel(i + vec3<f32>(0.0, 1.0, 1.0));
  let n111 = hash31Froxel(i + vec3<f32>(1.0, 1.0, 1.0));
  let nx00 = mix(n000, n100, uCoord.x);
  let nx10 = mix(n010, n110, uCoord.x);
  let nx01 = mix(n001, n101, uCoord.x);
  let nx11 = mix(n011, n111, uCoord.x);
  let nxy0 = mix(nx00, nx10, uCoord.y);
  let nxy1 = mix(nx01, nx11, uCoord.y);
  return mix(nxy0, nxy1, uCoord.z);
}

fn evalAerosolNoise3DFroxel(worldPos: vec3<f32>, altitude: f32, strength: f32) -> f32 {
  if (strength <= 0.0) {
    return 1.0;
  }
  let p = worldPos * 1.2e-5;
  let fbm = 0.65 * valueNoise3DFroxel(p) + 0.35 * valueNoise3DFroxel(p * 2.13 + vec3<f32>(7.1, 3.7, 11.3));
  let altAtten = 1.0 - smoothstep(2000.0, 14000.0, max(altitude, 0.0));
  return clamp(1.0 + (fbm * 2.0 - 1.0) * strength * altAtten, 0.25, 2.5);
}

fn sampleTransmittanceWarpedFroxel(r: f32, mu: f32, innerRadius: f32, outerRadius: f32) -> vec3<f32> {
  let safeR = clamp(r, innerRadius, outerRadius);
  let hMax = sqrt(max(outerRadius * outerRadius - innerRadius * innerRadius, 1.0));
  let rho = sqrt(max(safeR * safeR - innerRadius * innerRadius, 0.0));
  let disc = safeR * safeR * (mu * mu - 1.0) + outerRadius * outerRadius;
  let d = max(0.0, -safeR * mu + sqrt(max(disc, 0.0)));
  let dMin = outerRadius - safeR;
  let dMax = rho + hMax;
  let uv = vec2<f32>(
    clamp((d - dMin) / max(dMax - dMin, 1.0), 0.0, 1.0),
    clamp(rho / hMax, 0.0, 1.0),
  );
  return max(textureSampleLevel(transmittanceWarpedTex, cloudShadowSampler, uv, 0.0).rgb, vec3<f32>(0.0));
}

fn sampleMultiScatterPsiFroxel(altitude: f32, cosSunZenith: f32, thickness: f32) -> vec3<f32> {
  let uv = vec2<f32>(
    clamp(cosSunZenith * 0.5 + 0.5, 0.015625, 0.984375),
    clamp(altitude / max(thickness, 1.0), 0.015625, 0.984375),
  );
  return max(textureSampleLevel(multiScatterPsiTex, cloudShadowSampler, uv, 0.0).rgb, vec3<f32>(0.0));
}

fn earthShadowTransmittanceFroxel(
  samplePos: vec3<f32>,
  sunDir: vec3<f32>,
  innerRadius: f32,
) -> f32 {
  let b = dot(samplePos, sunDir);
  if (b >= 0.0) {
    return 1.0;
  }
  let closest = samplePos - sunDir * b;
  return smoothstep(innerRadius - 12000.0, innerRadius + 28000.0, length(closest));
}

fn sampleFroxelCloudShadow(sampleRelCam: vec3<f32>) -> f32 {
  if (u.cloudShadowControl.x <= 0.5) {
    return 1.0;
  }
  let clip = u.cloudShadowVP * vec4<f32>(sampleRelCam, 1.0);
  if (abs(clip.w) < 1.0e-6) {
    return 1.0;
  }
  let ndcPos = clip.xyz / clip.w;
  if (ndcPos.z < 0.0 || ndcPos.z > 1.0) {
    return 1.0;
  }
  let suv = vec2<f32>(ndcPos.x * 0.5 + 0.5, 0.5 - ndcPos.y * 0.5);
  if (suv.x <= 0.0 || suv.x >= 1.0 || suv.y <= 0.0 || suv.y >= 1.0) {
    return 1.0;
  }
  let edgeMargin = min(min(suv.x, 1.0 - suv.x), min(suv.y, 1.0 - suv.y));
  let edgeFade = clamp(edgeMargin / 0.08, 0.0, 1.0);
  let opticalDepth = max(textureSampleLevel(cloudShadowTex, cloudShadowSampler, suv, 0.0).r, 0.0);
  let beer = exp(-opticalDepth * max(u.cloudShadowControl.y, 0.0));
  return mix(1.0, beer, clamp(u.cloudShadowControl.z, 0.0, 1.0) * edgeFade);
}

fn pbrNeutralTonemapFroxel(color: vec3<f32>) -> vec3<f32> {
  let startCompression = 0.8 - 0.04;
  let desaturation = 0.15;
  let x = min(color.r, min(color.g, color.b));
  let offset = select(0.04, x - 6.25 * x * x, x < 0.08);
  var c = color - vec3<f32>(offset);
  let peak = max(c.r, max(c.g, c.b));
  if (peak < startCompression) {
    return max(c, vec3<f32>(0.0));
  }
  let d = 1.0 - startCompression;
  let newPeak = 1.0 - d * d / (peak + d - startCompression);
  c = c * (newPeak / peak);
  let g = 1.0 - 1.0 / (desaturation * (peak - newPeak) + 1.0);
  return max(mix(c, vec3<f32>(newPeak), vec3<f32>(g)), vec3<f32>(0.0));
}

const FROXEL_GROUND_EXPOSURE_SCALE: f32 = 0.2;

@compute @workgroup_size(8, 8, 1)
fn computeAerialFroxel(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= DIM || gid.y >= DIM) {
    return;
  }

  let cameraWC = u.cameraPositionWC.xyz;
  let innerRadius = u.cameraPositionWC.w;
  let thickness = max(u.params0.w, 1.0);
  let outerRadius = innerRadius + thickness;
  let maxDistance = max(u.params1.z, 1.0);

  let uv = vec2<f32>(
    (f32(gid.x) + 0.5) / f32(DIM),
    (f32(gid.y) + 0.5) / f32(DIM),
  );
  let ndc = vec2<f32>(uv.x * 2.0 - 1.0, (1.0 - uv.y) * 2.0 - 1.0);
  let nearClipZ = select(0.0, 1.0, u.params1.w > 1.5);
  let eyeH = u.inverseProjection * vec4<f32>(ndc, nearClipZ, 1.0);
  let eyeDir = normalize(eyeH.xyz / eyeH.w);
  let rayDir = normalize((u.inverseViewRotation * vec4<f32>(eyeDir, 0.0)).xyz);

  let camR = max(length(cameraWC), innerRadius);
  let sunDir = u.sunDirectionWC.xyz;
  let lightIntensity = u.sunDirectionWC.w;
  let rayleighCoeff = u.rayleighCoefficient.xyz;
  let mieCoeff = u.mieCoefficient.xyz;
  let rayleighScaleH = max(u.rayleighCoefficient.w, 1.0);
  let mieScaleH = max(u.mieCoefficient.w, 1.0);
  let mieG = u.params0.x;
  let hazeIntensity = max(u.params1.x, 0.0);
  let inscatterScale = u.params1.y;

  let ozoneEnabled = u.ozoneCoefficient.w > 0.5;
  let ozoneCoeff = select(vec3<f32>(0.0), u.ozoneCoefficient.xyz, ozoneEnabled);
  let aerosolStrength = u.aerosolParams.x;
  let rayleighDepol = u.aerosolParams.y;
  let improvedMie = u.aerosolParams.z;
  let useHillaire = u.aerosolParams.w > 0.5;
  let linearHdr = u.cloudShadowControl.w > 0.5;

  let camToTop = raySphereIntersect(cameraWC, rayDir, outerRadius);
  var shellStart = 0.0;
  if (camR > outerRadius) {
    shellStart = max(camToTop.x, 0.0);
  }
  let scaleHeight = min(rayleighScaleH, thickness * 0.1);
  // Begin above four Rayleigh scale heights (under 2% local density).
  // Finish in thin air, before the observer sky table becomes unavailable.
  let orbitWeight = smoothstep(4.0 * scaleHeight, 10.0 * scaleHeight, camR - innerRadius);
  var shellEnd = max(camToTop.y, 0.0);
  if (orbitWeight > 0.0) {
    // A ray from space ends at the first surface, or at the tangent plane on
    // outside-limb froxels so trilinear filtering stays C0-continuous across
    // the horizon without smearing double-chord limb spikes onto the globe.
    let ground = raySphereIntersect(cameraWC, rayDir, innerRadius);
    if (ground.x > 0.0) {
      shellEnd = min(shellEnd, ground.x);
    } else {
      let limbTangent = max(-dot(cameraWC, rayDir), shellStart);
      shellEnd = min(shellEnd, limbTangent);
    }
  }

  let cosAngle = dot(rayDir, sunDir);
  let rPhase = rayleighPhaseWithDepolarization(cosAngle, rayleighDepol);
  let mPhase = miePhaseSelected(cosAngle, mieG, improvedMie);

  var accumInscatter = vec3<f32>(0.0);
  var viewT = vec3<f32>(1.0);
  var prevSliceDist: f32 = 0.0;

  // Incremental front-to-back integration across all 32 depth slices.
  for (var z = 0u; z < DIM; z = z + 1u) {
    let wCoord = (f32(z) + 0.5) / f32(DIM);
    let sliceDist = maxDistance * wCoord * wCoord;
    var distanceAlongRay = sliceDist;
    if (orbitWeight > 0.0) {
      // Skip vacuum. Place the first and last texel centres at entry and
      // the visible endpoint, with shorter steps in the dense lower air.
      let remaining = 1.0 - f32(z) / (f32(DIM) - 1.0);
      let orbitalDistance = shellEnd - (shellEnd - shellStart) * remaining * remaining;
      distanceAlongRay = orbitalDistance;
      if (orbitWeight < 1.0) {
        // The weighted sum is still quadratic. The display pass inverts it
        // before filtering the volume, including at the observer endpoint.
        let transitionDistance = (1.0 - orbitWeight) * sliceDist + orbitWeight * orbitalDistance;
        distanceAlongRay = transitionDistance;
      }
    }
    let segStart = max(prevSliceDist, shellStart);
    var segEnd = min(distanceAlongRay, shellEnd);
    prevSliceDist = distanceAlongRay;
    if (orbitWeight > 0.0 && orbitWeight < 1.0) {
      // Fade out the old column's extension past ground. Clipping the first
      // crossing slice abruptly would just move the discontinuity lower.
      segEnd = mix(min(distanceAlongRay, camToTop.y), segEnd, orbitWeight);
      prevSliceDist = segEnd;
    }

    if (segEnd > segStart && hazeIntensity > 0.0) {
      let dt = (segEnd - segStart) / f32(SUB_STEPS_PER_SLICE);
      for (var s = 0u; s < SUB_STEPS_PER_SLICE; s = s + 1u) {
        let t = segStart + (f32(s) + 0.5) * dt;
        let samplePos = cameraWC + rayDir * t;
        let pR = max(length(samplePos), innerRadius);
        let h = pR - innerRadius;

        let aerosolMul = evalAerosolNoise3DFroxel(samplePos, h, aerosolStrength);
        let rDens = exp(-h / rayleighScaleH) * hazeIntensity;
        let mDens = exp(-h / mieScaleH) * aerosolMul * hazeIntensity;
        let oDens = ozoneDensity(h) * hazeIntensity;

        let sigmaSR = rayleighCoeff * rDens;
        let sigmaSM = mieCoeff * mDens;
        let sigmaS = sigmaSR + sigmaSM;
        let mieExtFactor = select(1.0, 1.11, useHillaire);
        let sigmaE = sigmaSR + sigmaSM * mieExtFactor + ozoneCoeff * oDens;

        let stepT = exp(-sigmaE * dt);
        let intScale = (vec3<f32>(1.0) - stepT) / max(sigmaE, vec3<f32>(1.0e-8));

        let cloudShadow = sampleFroxelCloudShadow(rayDir * t);
        let horizonCloudShadow = mix(cloudShadow, 1.0, smoothstep(24000.0, 70000.0, t));
        var stepRadiance = vec3<f32>(0.0);

        if (useHillaire) {
          let upP = samplePos / pR;
          let cosSunAtP = dot(upP, sunDir);
          let sinHoriz = innerRadius / pR;
          let cosHoriz = -sqrt(max(0.0, 1.0 - sinHoriz * sinHoriz));
          let sunVis = smoothstep(cosHoriz - 0.015, cosHoriz + 0.015, cosSunAtP);
          if (sunVis > 0.0) {
            let sunT =
              sampleTransmittanceWarpedFroxel(pR, cosSunAtP, innerRadius, outerRadius) *
              sunVis *
              horizonCloudShadow;
            stepRadiance += (sigmaSR * rPhase + sigmaSM * mPhase) * sunT;
          }
          // Multi-scattering stays softly lit even under cloud shadow (ambient sky fill).
          let psiMs = sampleMultiScatterPsiFroxel(h, cosSunAtP, thickness);
          stepRadiance += sigmaS * psiMs * mix(0.72, 1.0, horizonCloudShadow);
        } else {
          let sunHit = raySphereIntersect(samplePos, sunDir, outerRadius);
          let sunShadow = earthShadowTransmittanceFroxel(samplePos, sunDir, innerRadius);
          if (sunHit.y > 0.0 && sunShadow > 0.001) {
            let lightStep = sunHit.y / f32(LEGACY_LIGHT_STEPS);
            var rSunOD = 0.0;
            var mSunOD = 0.0;
            var oSunOD = 0.0;
            for (var j = 0u; j < LEGACY_LIGHT_STEPS; j = j + 1u) {
              let lp = samplePos + sunDir * (f32(j) + 0.5) * lightStep;
              let lh = max(length(lp) - innerRadius, 0.0);
              let sunAerosolMul = evalAerosolNoise3DFroxel(lp, lh, aerosolStrength);
              rSunOD += exp(-lh / rayleighScaleH) * hazeIntensity * lightStep;
              mSunOD += exp(-lh / mieScaleH) * sunAerosolMul * hazeIntensity * lightStep;
              oSunOD += ozoneDensity(lh) * hazeIntensity * lightStep;
            }
            let sunT = exp(
              -(rayleighCoeff * rSunOD + mieCoeff * mSunOD + ozoneCoeff * oSunOD)
            ) * sunShadow * cloudShadow;
            stepRadiance += (sigmaSR * rPhase + sigmaSM * mPhase) * sunT;
          }
        }

        accumInscatter += viewT * stepRadiance * intScale;
        viewT *= stepT;
      }
    }

    var inscatterOut: vec3<f32>;
    if (useHillaire) {
      // Store PURE LINEAR radiance matched to scene SDR/HDR ground exposure
      // (SkyAtmosphere lightIntensity ~22-25 maps via 0.20..0.24 exposure into
      // the scene's unit-albedo photometric scale so 2-15 km haze is subtle
      // and photorealistic while 150-256 km horizons converge cleanly to sky).
      let skyMatched = accumInscatter * lightIntensity * inscatterScale;
      inscatterOut = select(
        skyMatched * 0.24,
        skyMatched * FROXEL_GROUND_EXPOSURE_SCALE,
        linearHdr,
      );
    } else {
      let rawInscatter = accumInscatter * lightIntensity * FROXEL_GROUND_EXPOSURE_SCALE;
      inscatterOut = select(
        pbrNeutralTonemapFroxel(rawInscatter),
        rawInscatter,
        linearHdr,
      ) * inscatterScale;
    }

    let meanT = clamp((viewT.r + viewT.g + viewT.b) / 3.0, 0.0, 1.0);
    textureStore(
      froxelTex,
      vec3<i32>(i32(gid.x), i32(gid.y), i32(z)),
      vec4<f32>(clamp(inscatterOut, vec3<f32>(0.0), vec3<f32>(60000.0)), meanT),
    );
  }
}
