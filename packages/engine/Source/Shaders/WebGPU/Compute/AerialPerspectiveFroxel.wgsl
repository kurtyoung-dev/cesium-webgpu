// AerialPerspectiveFroxel — Hillaire 2020 aerial-perspective volume bake.
//
// Item 2.3 (AERIAL-FROXEL) of the atmosphere/cloud improvement plan. Bakes a
// low-res 3D froxel LUT (32³) of accumulated single-scatter INSCATTER (rgb) +
// mean TRANSMITTANCE (a) along the current view frustum, ONCE per frame, so
// AerialPerspective.wgsl can do a single trilinear fetch instead of the
// 10-step per-pixel analytic march. Decouples the aerial-perspective cost from
// screen resolution and is temporally stable.
//
// Froxel parameterization (matches AerialPerspective.wgsl's fragment sample):
//   - u = (x+0.5)/DIM, v = (y+0.5)/DIM  → the SAME screen UV the fragment uses
//     (ndc = (u*2-1, (1-v)*2-1)); the froxel column aligns with the fragment
//     pixel column so a fetch at the fragment's UV reads the right frustum ray.
//   - w = (z+0.5)/DIM ; the froxel stores the PREFIX integral from the camera
//     out to distance `d(w) = maxDistance * w²` (squared distribution → more
//     slices near the camera where the haze gradient is steepest). The fragment
//     inverts this with `w = sqrt(eyeDistance / maxDistance)`.
//
// The integrand is the parity port of AerialPerspective.wgsl's analytic march
// (computeScattering / AtmosphereCommon.glsl) — Rayleigh + Mie single scatter
// with the HG phase against the sun, optical depth back to the camera and out
// to the sun, optional ozone Chappuis absorption — so the froxel path LOOKS
// like the analytic path it replaces (this is an opt-in, default-OFF quality/
// perf feature; exact byte parity is not required, the OFF gate is).
//
// References:
//   - Sébastien Hillaire, "A Scalable and Production Ready Sky and Atmosphere
//     Rendering Technique" (EGSR 2020) — the aerial-perspective froxel volume.
//   - CesiumJS AtmosphereCommon.glsl computeScattering — the analytic march
//     this bake integrates per froxel.

const PI: f32 = 3.141592653589793;
const DIM: u32 = 32u;
const INSCATTER_STEPS: u32 = 10u;
const LIGHT_STEPS: u32 = 4u;

// Compact per-frame uniforms packed by WebGPUAerialPerspectiveEffect.setFrameData.
// Layout MUST match the JS pack order in `_froxelData` exactly (add-only).
struct FroxelUniforms {
  // xyz = camera ECEF (relative to ellipsoid centre); w = innerRadius (m).
  cameraPositionWC: vec4<f32>,
  // xyz = sun direction (world, normalized); w = atmosphere light intensity.
  sunDirectionWC: vec4<f32>,
  // xyz = Rayleigh scattering coefficient (per-metre); w = Rayleigh scale height.
  rayleighCoefficient: vec4<f32>,
  // xyz = Mie scattering coefficient (per-metre); w = Mie scale height.
  mieCoefficient: vec4<f32>,
  // x = Mie anisotropy g; y = near; z = far; w = atmosphere thickness (m).
  params0: vec4<f32>,
  // x = haze intensity (master); y = inscatter scale; z = froxel max distance (m);
  // w = reserved.
  params1: vec4<f32>,
  inverseProjection: mat4x4<f32>,
  inverseViewRotation: mat4x4<f32>,
  // xyz = ozone Chappuis absorption coefficient (per-metre); w = enabled (>0.5).
  ozoneCoefficient: vec4<f32>,
  // x = aerosolNoiseStrength, y = rayleighDepolarization, z = improvedMiePhase (>0.5), w = reserved.
  aerosolParams: vec4<f32>,
  // Sun-view Beer-shadow VP relative to camera (identity when inactive).
  cloudShadowVP: mat4x4<f32>,
  // x = cloudShadowEnabled (>0.5), y = absorption, z = strength, w = linearHdrOutput (>0.5).
  cloudShadowControl: vec4<f32>,
};

@group(0) @binding(0) var<uniform> u: FroxelUniforms;
@group(0) @binding(1) var froxelTex: texture_storage_3d<rgba16float, write>;
@group(0) @binding(2) var cloudShadowTex: texture_2d<f32>;
@group(0) @binding(3) var cloudShadowSampler: sampler;

//>>include "chunks/functions/csm_atmosphereCommon"

fn drainePhaseFunction(cosAngle: f32, g: f32, alpha: f32) -> f32 {
  let g2 = g * g;
  let denom = max(1.0 + g2 - 2.0 * g * cosAngle, 1e-4);
  let hgCore = (1.0 - g2) / (4.0 * PI * pow(denom, 1.5));
  let norm = 1.0 + alpha * (1.0 + 2.0 * g2) / 3.0;
  return hgCore * (1.0 + alpha * cosAngle * cosAngle) / max(norm, 1e-4);
}

fn improvedMiePhaseFunction(cosAngle: f32, g: f32) -> f32 {
  let draineCore = drainePhaseFunction(cosAngle, clamp(g * 0.92, -0.95, 0.95), 0.35);
  let backscatterG = -0.35;
  let bg2 = backscatterG * backscatterG;
  let backDenom = max(1.0 + bg2 - 2.0 * backscatterG * cosAngle, 1e-4);
  let backLobe = (1.0 - bg2) / (4.0 * PI * pow(backDenom, 1.5));
  return mix(draineCore, backLobe, 0.08);
}

fn miePhaseSelected(cosAngle: f32, g: f32, improvedFlag: f32) -> f32 {
  if (improvedFlag > 0.5) {
    return improvedMiePhaseFunction(cosAngle, g);
  }
  return miePhase(cosAngle, g);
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
    return c;
  }
  let d = 1.0 - startCompression;
  let newPeak = 1.0 - d * d / (peak + d - startCompression);
  c = c * (newPeak / peak);
  let g = 1.0 - 1.0 / (desaturation * (peak - newPeak) + 1.0);
  return mix(c, vec3<f32>(newPeak), vec3<f32>(g));
}

// Converts SkyAtmosphere's sky-dome intensity scale (50.0) to ground-scene
// HDR exposure (Atmosphere.js 10.0) so aerial haze matches terrain lighting.
const FROXEL_GROUND_EXPOSURE_SCALE: f32 = 0.2;

@compute @workgroup_size(4, 4, 4)
fn computeAerialFroxel(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= DIM || gid.y >= DIM || gid.z >= DIM) {
    return;
  }

  let cameraWC = u.cameraPositionWC.xyz;
  let innerRadius = u.cameraPositionWC.w;
  let thickness = u.params0.w;
  let outerRadius = innerRadius + thickness;
  let maxDistance = max(u.params1.z, 1.0);

  // Screen UV for this froxel column (matches the fragment's ndc derivation).
  let uv = vec2<f32>(
    (f32(gid.x) + 0.5) / f32(DIM),
    (f32(gid.y) + 0.5) / f32(DIM),
  );
  let ndc = vec2<f32>(uv.x * 2.0 - 1.0, (1.0 - uv.y) * 2.0 - 1.0);
  let nearClipZ = select(0.0, 1.0, u.params1.w > 1.5);
  let eyeH = u.inverseProjection * vec4<f32>(ndc, nearClipZ, 1.0);
  let eyeDir = normalize(eyeH.xyz / eyeH.w);
  let rayDir = normalize((u.inverseViewRotation * vec4<f32>(eyeDir, 0.0)).xyz);

  // Squared slice distribution → dense near the camera.
  let wCoord = (f32(gid.z) + 0.5) / f32(DIM);
  let sliceDist = maxDistance * wCoord * wCoord;

  let camR = max(length(cameraWC), innerRadius);

  let sunDir = u.sunDirectionWC.xyz;
  let lightIntensity = u.sunDirectionWC.w;
  let rayleighCoeff = u.rayleighCoefficient.xyz;
  let mieCoeff = u.mieCoefficient.xyz;
  let rayleighScaleH = u.rayleighCoefficient.w;
  let mieScaleH = u.mieCoefficient.w;
  let mieG = u.params0.x;
  let hazeIntensity = u.params1.x;
  let inscatterScale = u.params1.y;

  let ozoneEnabled = u.ozoneCoefficient.w > 0.5;
  let ozoneCoeff = select(vec3<f32>(0.0), u.ozoneCoefficient.xyz, ozoneEnabled);

  // March the camera→sliceDist segment within the atmosphere shell, stopping at Earth.
  let camToTop = raySphereIntersect(cameraWC, rayDir, outerRadius);
  let earthHit = raySphereIntersect(cameraWC, rayDir, innerRadius);
  var marchStart = 0.0;
  if (camR > outerRadius) {
    marchStart = max(camToTop.x, 0.0);
  }
  var marchEnd = min(sliceDist, max(camToTop.y, 0.0));
  if (earthHit.x > 0.0) {
    marchEnd = min(marchEnd, earthHit.x);
  }
  let segment = max(marchEnd - marchStart, 0.0);

  var rayleighAccum = vec3<f32>(0.0);
  var mieAccum = vec3<f32>(0.0);
  var rOpticalDepth = 0.0;
  var mOpticalDepth = 0.0;
  var oOpticalDepth = 0.0;

  let densityMul = max(hazeIntensity, 0.0);
  let aerosolStrength = u.aerosolParams.x;
  let rayleighDepol = u.aerosolParams.y;
  let improvedMie = u.aerosolParams.z;

  if (segment > 0.0) {
    let stepLen = segment / f32(INSCATTER_STEPS);
    for (var i = 0u; i < INSCATTER_STEPS; i = i + 1u) {
      let t = marchStart + (f32(i) + 0.5) * stepLen;
      let samplePos = cameraWC + rayDir * t;
      let h = max(length(samplePos) - innerRadius, 0.0);

      let aerosolMul = evalAerosolNoise3DFroxel(samplePos, h, aerosolStrength);
      let rDens = exp(-h / rayleighScaleH) * densityMul;
      let mDens = exp(-h / mieScaleH) * aerosolMul * densityMul;
      let oDens = ozoneDensity(h) * densityMul;
      let rDensity = rDens * stepLen;
      let mDensity = mDens * stepLen;
      let oDensity = oDens * stepLen;

      let stepSigmaE =
        rayleighCoeff * rDens + mieCoeff * mDens + ozoneCoeff * oDens;
      let stepT = exp(-stepSigmaE * stepLen);
      let intScale =
        (vec3<f32>(1.0) - stepT) /
        max(stepSigmaE * stepLen, vec3<f32>(1.0e-6));
      let viewT = exp(
        -(rayleighCoeff * rOpticalDepth +
          mieCoeff * mOpticalDepth +
          ozoneCoeff * oOpticalDepth)
      );

      let sunHit = raySphereIntersect(samplePos, sunDir, outerRadius);
      let sunShadow = earthShadowTransmittanceFroxel(samplePos, sunDir, innerRadius);
      if (sunHit.y > 0.0 && sunShadow > 0.001) {
        let sunLen = sunHit.y;
        let lightStep = sunLen / f32(LIGHT_STEPS);
        var rSunOD = 0.0;
        var mSunOD = 0.0;
        var oSunOD = 0.0;
        for (var j = 0u; j < LIGHT_STEPS; j = j + 1u) {
          let lp = samplePos + sunDir * (f32(j) + 0.5) * lightStep;
          let lh = max(length(lp) - innerRadius, 0.0);
          let sunAerosolMul = evalAerosolNoise3DFroxel(lp, lh, aerosolStrength);
          rSunOD = rSunOD + exp(-lh / rayleighScaleH) * densityMul * lightStep;
          mSunOD = mSunOD + exp(-lh / mieScaleH) * sunAerosolMul * densityMul * lightStep;
          oSunOD = oSunOD + ozoneDensity(lh) * densityMul * lightStep;
        }
        let cloudShadow = sampleFroxelCloudShadow(rayDir * t);
        let sunT = exp(
          -(rayleighCoeff * rSunOD +
            mieCoeff * mSunOD +
            ozoneCoeff * oSunOD)
        ) * sunShadow * cloudShadow;
        let attenuation = viewT * sunT * intScale;
        rayleighAccum = rayleighAccum + rDensity * attenuation;
        mieAccum = mieAccum + mDensity * attenuation;
      }

      rOpticalDepth = rOpticalDepth + rDensity;
      mOpticalDepth = mOpticalDepth + mDensity;
      oOpticalDepth = oOpticalDepth + oDensity;
    }
  }

  let cosAngle = dot(rayDir, sunDir);
  let rPhase = rayleighPhaseWithDepolarization(cosAngle, rayleighDepol);
  let mPhase = miePhaseSelected(cosAngle, mieG, improvedMie);
  let rayleighColor = rayleighCoeff * rayleighAccum * rPhase;
  let mieColor = mieCoeff * mieAccum * mPhase;
  let rawInscatter =
    (rayleighColor + mieColor) * lightIntensity * FROXEL_GROUND_EXPOSURE_SCALE;
  let inscatter = select(
    pbrNeutralTonemapFroxel(rawInscatter),
    rawInscatter,
    u.cloudShadowControl.w > 0.5,
  ) * inscatterScale;

  // Camera→slice transmittance from physical optical depth scaled by densityMul.
  let transmittance = exp(
    -(rayleighCoeff * rOpticalDepth + mieCoeff * mOpticalDepth +
      ozoneCoeff * oOpticalDepth)
  );
  // Store the mean transmittance in .a (Hillaire packs a scalar); the fragment
  // multiplies the scene colour by it.
  let meanT = (transmittance.r + transmittance.g + transmittance.b) / 3.0;

  textureStore(
    froxelTex,
    vec3<i32>(i32(gid.x), i32(gid.y), i32(gid.z)),
    vec4<f32>(inscatter, meanT),
  );
}
