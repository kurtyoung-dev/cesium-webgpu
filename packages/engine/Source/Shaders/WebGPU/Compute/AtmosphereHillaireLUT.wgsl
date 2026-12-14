// AtmosphereHillaireLUT.wgsl — True Hillaire (2020) production-ready sky LUTs.
//
// Dedicated compute module kept cleanly separate from legacy AtmosphereLUT.wgsl
// so existing linear-UV transmittance and view-ray MS consumers remain 100%
// byte-identical until physical Hillaire sky mode is enabled.
//
// Entry points:
//   1. computeTransmittanceHillaire (256x64, 40 steps, Bruneton/Hillaire warped UV)
//      Baked ONLY when atmosphere medium parameters change.
//   2. computeMultiScatterPsiHillaire (32x32, sun-independent Psi_ms(cosSun, alt))
//      Baked ONLY when atmosphere medium parameters change (64 Fibonacci dirs x 20 steps).
//   3. computeSkyViewHillaire (256x128, horizon-warped relAzimuth x cosViewZenith)
//      32 non-linear steps sampling transmittanceWarped + multiScatterPsi (NO nested
//      sun optical-depth march — >20x faster than legacy 5-pass LUT rebake).
//
// Reference: Sebastien Hillaire, "A Scalable and Production Ready Sky and Atmosphere
//            Rendering Technique", EGSR 2020 (Computer Graphics Forum 39(4), 13-22).

const PI: f32 = 3.141592653589793;
const INV_4PI: f32 = 0.07957747154594767;
const GOLDEN_ANGLE: f32 = 2.399963229728653;
const TRANSMITTANCE_STEPS: u32 = 40u;
const MS_SPHERE_DIRS: u32 = 64u;
const MS_RAY_STEPS: u32 = 20u;
const SKYVIEW_STEPS: u32 = 32u;

struct AtmosphereParams {
  innerRadius: f32,
  outerRadius: f32,
  rayleighScaleHeight: f32,
  mieScaleHeight: f32,
  mieAnisotropy: f32,
  intensity: f32,
  lutWidth: u32,
  lutHeight: u32,
  rayleighCoefficient: vec3<f32>,
  observerAltitude: f32,
  mieCoefficient: vec3<f32>,
  groundAlbedo: f32,
  sunDirection: vec3<f32>,
  sunCosZenith: f32,
  ozoneCoefficient: vec3<f32>,
  phaseControl: f32,
}

@group(0) @binding(0) var<uniform> params: AtmosphereParams;
@group(0) @binding(1) var lutSampler: sampler;
@group(0) @binding(2) var transmittanceWarpedOutput: texture_storage_2d<rgba16float, write>;
@group(0) @binding(3) var transmittanceWarpedTex: texture_2d<f32>;
@group(0) @binding(4) var multiScatterPsiOutput: texture_storage_2d<rgba16float, write>;
@group(0) @binding(5) var multiScatterPsiTex: texture_2d<f32>;
@group(0) @binding(6) var skyViewOutput: texture_storage_2d<rgba16float, write>;

//>>include "chunks/functions/csm_atmosphereCommon"

fn hillaireDrainePhase(cosAngle: f32, g: f32, alpha: f32) -> f32 {
  let g2 = g * g;
  let denom = pow(max(1.0 + g2 - 2.0 * g * cosAngle, 1.0e-4), 1.5);
  let norm = 4.0 * PI * (1.0 + alpha * (1.0 + 2.0 * g2) / 3.0);
  return ((1.0 - g2) / norm) * (1.0 + alpha * cosAngle * cosAngle) / denom;
}

fn hillaireMiePhase(cosAngle: f32, g: f32, phaseControl: f32) -> f32 {
  let clampedG = clamp(g, -0.95, 0.95);
  if ((u32(floor(max(phaseControl, 0.0))) & 1u) != 0u) {
    // Respect user/physical mieAnisotropy instead of hardcoding 0.85.
    let hg = miePhase(cosAngle, clampedG);
    let draine = hillaireDrainePhase(cosAngle, clamp(clampedG * 0.45, -0.9, 0.9), 1.0);
    return mix(hg, draine, 0.35);
  }
  return miePhase(cosAngle, clampedG);
}

fn hillaireDepolarization(phaseControl: f32) -> f32 {
  let pc = max(phaseControl, 0.0);
  return min(max(pc - floor(pc), 0.0), 0.5);
}

// Bruneton/Hillaire non-linear transmittance UV mapping for (r, mu).
// Maps mu in [cosHorizon, +1] across u in [0, 1] with maximum precision at the horizon.
fn transmittanceUvFromRMu(r: f32, mu: f32, innerRadius: f32, outerRadius: f32) -> vec2<f32> {
  let safeR = clamp(r, innerRadius, outerRadius);
  let hMax = sqrt(max(outerRadius * outerRadius - innerRadius * innerRadius, 1.0));
  let rho = sqrt(max(safeR * safeR - innerRadius * innerRadius, 0.0));
  let disc = safeR * safeR * (mu * mu - 1.0) + outerRadius * outerRadius;
  let d = max(0.0, -safeR * mu + sqrt(max(disc, 0.0)));
  let dMin = outerRadius - safeR;
  let dMax = rho + hMax;
  let u = clamp((d - dMin) / max(dMax - dMin, 1.0), 0.0, 1.0);
  let v = clamp(rho / hMax, 0.0, 1.0);
  return vec2<f32>(u, v);
}

fn sampleTransmittanceWarped(r: f32, mu: f32, innerRadius: f32, outerRadius: f32) -> vec3<f32> {
  let uv = transmittanceUvFromRMu(r, mu, innerRadius, outerRadius);
  return max(textureSampleLevel(transmittanceWarpedTex, lutSampler, uv, 0.0).rgb, vec3<f32>(0.0));
}

fn sampleMultiScatterPsi(altitude: f32, cosSunZenith: f32, thickness: f32) -> vec3<f32> {
  let u = clamp(cosSunZenith * 0.5 + 0.5, 0.015625, 0.984375);
  let v = clamp(altitude / max(thickness, 1.0), 0.015625, 0.984375);
  return max(textureSampleLevel(multiScatterPsiTex, lutSampler, vec2<f32>(u, v), 0.0).rgb, vec3<f32>(0.0));
}

fn evalMediumAtHeight(
  height: f32,
  rayleighCoeff: vec3<f32>,
  rayleighScaleH: f32,
  mieCoeff: vec3<f32>,
  mieScaleH: f32,
  ozoneCoeff: vec3<f32>,
) -> mat2x3<f32> {
  let h = max(height, 0.0);
  let rDens = exp(-h / max(rayleighScaleH, 1.0));
  let mDens = exp(-h / max(mieScaleH, 1.0));
  let oDens = ozoneDensity(h);
  let sigmaSR = rayleighCoeff * rDens;
  let sigmaSM = mieCoeff * mDens;
  // Mie extinction includes slight ~10% aerosol absorption per Hillaire 2020.
  let sigmaE = sigmaSR + sigmaSM * 1.11 + ozoneCoeff * oDens;
  return mat2x3<f32>(sigmaSR + sigmaSM, sigmaE);
}

// ═══════════════════════════════════════════════════════════
// 1. HORIZON-WARPED TRANSMITTANCE LUT (256x64, 40 steps)
// ═══════════════════════════════════════════════════════════
@compute @workgroup_size(16, 16, 1)
fn computeTransmittanceHillaire(@builtin(global_invocation_id) gid: vec3<u32>) {
  let dims = textureDimensions(transmittanceWarpedOutput);
  if (gid.x >= dims.x || gid.y >= dims.y) {
    return;
  }

  let uv = vec2<f32>(
    (f32(gid.x) + 0.5) / f32(dims.x),
    (f32(gid.y) + 0.5) / f32(dims.y),
  );

  let rIn = params.innerRadius;
  let rOut = params.outerRadius;
  let hMax = sqrt(max(rOut * rOut - rIn * rIn, 1.0));
  let rho = uv.y * hMax;
  let r = sqrt(rho * rho + rIn * rIn);

  let dMin = rOut - r;
  let dMax = rho + hMax;
  let d = dMin + uv.x * (dMax - dMin);
  let cosZenith = select(
    1.0,
    clamp((hMax * hMax - rho * rho - d * d) / max(2.0 * r * d, 1.0e-3), -1.0, 1.0),
    d > 1.0e-3,
  );
  let sinZenith = sqrt(max(0.0, 1.0 - cosZenith * cosZenith));

  let origin = vec3<f32>(0.0, r, 0.0);
  let dir = vec3<f32>(sinZenith, cosZenith, 0.0);
  let stepLen = d / f32(TRANSMITTANCE_STEPS);

  var odR: f32 = 0.0;
  var odM: f32 = 0.0;
  var odO: f32 = 0.0;
  for (var i = 0u; i < TRANSMITTANCE_STEPS; i = i + 1u) {
    let t = (f32(i) + 0.5) * stepLen;
    let p = origin + dir * t;
    let h = max(0.0, length(p) - rIn);
    odR += exp(-h / max(params.rayleighScaleHeight, 1.0)) * stepLen;
    odM += exp(-h / max(params.mieScaleHeight, 1.0)) * stepLen;
    odO += ozoneDensity(h) * stepLen;
  }

  let tau =
    params.rayleighCoefficient * odR +
    params.mieCoefficient * (odM * 1.11) +
    params.ozoneCoefficient * odO;
  let transmittance = exp(-tau);
  textureStore(
    transmittanceWarpedOutput,
    vec2<i32>(gid.xy),
    vec4<f32>(clamp(transmittance, vec3<f32>(0.0), vec3<f32>(1.0)), 1.0),
  );
}

// ═══════════════════════════════════════════════════════════
// 2. SUN-INDEPENDENT MULTI-SCATTERING TRANSFER LUT (32x32)
// ═══════════════════════════════════════════════════════════
@compute @workgroup_size(8, 8, 1)
fn computeMultiScatterPsiHillaire(@builtin(global_invocation_id) gid: vec3<u32>) {
  let dims = textureDimensions(multiScatterPsiOutput);
  if (gid.x >= dims.x || gid.y >= dims.y) {
    return;
  }

  let uv = vec2<f32>(
    (f32(gid.x) + 0.5) / f32(dims.x),
    (f32(gid.y) + 0.5) / f32(dims.y),
  );

  let rIn = params.innerRadius;
  let rOut = params.outerRadius;
  let thickness = max(rOut - rIn, 1.0);
  let cosSunZenith = uv.x * 2.0 - 1.0;
  let sinSunZenith = sqrt(max(0.0, 1.0 - cosSunZenith * cosSunZenith));
  let altitude = clamp(uv.y * thickness, 10.0, thickness - 10.0);

  let origin = vec3<f32>(0.0, rIn + altitude, 0.0);
  let sunDir = vec3<f32>(sinSunZenith, cosSunZenith, 0.0);
  let groundAlbedo = clamp(params.groundAlbedo, 0.0, 1.0);

  var lum2ndOrder = vec3<f32>(0.0);
  var fMs = vec3<f32>(0.0);
  let invDirs = 1.0 / f32(MS_SPHERE_DIRS);

  for (var dIdx = 0u; dIdx < MS_SPHERE_DIRS; dIdx = dIdx + 1u) {
    // Uniform Fibonacci sphere quadrature; isotropic phase 1/(4*PI) cancels 4*PI solid angle.
    let y = 1.0 - (2.0 * (f32(dIdx) + 0.5)) * invDirs;
    let rad = sqrt(max(0.0, 1.0 - y * y));
    let phi = f32(dIdx) * GOLDEN_ANGLE;
    let rayDir = vec3<f32>(cos(phi) * rad, y, sin(phi) * rad);

    let topHit = raySphereIntersect(origin, rayDir, rOut);
    if (topHit.y <= 0.0) {
      continue;
    }
    let earthHit = raySphereIntersect(origin, rayDir, rIn);
    let hitsGround = earthHit.x > 0.0;
    let rayLen = select(topHit.y, earthHit.x, hitsGround);
    let stepLen = rayLen / f32(MS_RAY_STEPS);

    var viewT = vec3<f32>(1.0);
    var dirLum = vec3<f32>(0.0);
    var dirFms = vec3<f32>(0.0);

    for (var s = 0u; s < MS_RAY_STEPS; s = s + 1u) {
      let t = (f32(s) + 0.5) * stepLen;
      let p = origin + rayDir * t;
      let pR = max(length(p), rIn);
      let h = pR - rIn;

      let med = evalMediumAtHeight(
        h,
        params.rayleighCoefficient,
        params.rayleighScaleHeight,
        params.mieCoefficient,
        params.mieScaleHeight,
        params.ozoneCoefficient,
      );
      let sigmaS = med[0];
      let sigmaE = med[1];
      let stepT = exp(-sigmaE * stepLen);
      let scatterInt = (vec3<f32>(1.0) - stepT) / max(sigmaE, vec3<f32>(1.0e-8));

      let upP = p / pR;
      let cosSunAtP = dot(upP, sunDir);
      let sinHoriz = rIn / pR;
      let cosHoriz = -sqrt(max(0.0, 1.0 - sinHoriz * sinHoriz));
      let sunVis = smoothstep(cosHoriz - 0.015, cosHoriz + 0.015, cosSunAtP);
      if (sunVis > 0.0) {
        let sunT = sampleTransmittanceWarped(pR, cosSunAtP, rIn, rOut) * sunVis;
        // Hillaire 2020 Eq. (5)-(10): inner isotropic scatter carries p_iso = 1/(4*PI).
        dirLum += viewT * sigmaS * (sunT * INV_4PI) * scatterInt;
      }
      dirFms += viewT * sigmaS * scatterInt;
      viewT *= stepT;
    }

    // Ground Lambertian albedo bounce contribution.
    if (hitsGround) {
      let gPos = origin + rayDir * earthHit.x;
      let gR = max(length(gPos), rIn);
      let gUp = gPos / gR;
      let cosGroundSun = dot(gUp, sunDir);
      if (cosGroundSun > 0.0) {
        let gSunT = sampleTransmittanceWarped(gR, cosGroundSun, rIn, rOut);
        dirLum += viewT * (groundAlbedo / PI) * cosGroundSun * gSunT;
      }
    }

    lum2ndOrder += dirLum * invDirs;
    fMs += dirFms * invDirs;
  }

  let psiMs = lum2ndOrder / max(vec3<f32>(1.0) - fMs, vec3<f32>(0.05));
  textureStore(
    multiScatterPsiOutput,
    vec2<i32>(gid.xy),
    vec4<f32>(clamp(psiMs, vec3<f32>(0.0), vec3<f32>(100.0)), 1.0),
  );
}

// ═══════════════════════════════════════════════════════════
// 3. FAST HILLAIRE 2020 SKY-VIEW LUT (256x128)
// ═══════════════════════════════════════════════════════════
@compute @workgroup_size(16, 16, 1)
fn computeSkyViewHillaire(@builtin(global_invocation_id) gid: vec3<u32>) {
  let dims = textureDimensions(skyViewOutput);
  if (gid.x >= dims.x || gid.y >= dims.y) {
    return;
  }

  let uv = vec2<f32>(
    (f32(gid.x) + 0.5) / f32(dims.x),
    (f32(gid.y) + 0.5) / f32(dims.y),
  );

  // Exact match to SkyAtmosphere.wgsl::sampleSkyViewLut UV mapping.
  let relAzimuth = uv.x * PI;
  let m = uv.y * 2.0 - 1.0;
  let cosViewZenith = sign(m) * m * m;
  let sinViewZenith = sqrt(max(0.0, 1.0 - cosViewZenith * cosViewZenith));

  let rIn = params.innerRadius;
  let rOut = params.outerRadius;
  let thickness = max(rOut - rIn, 1.0);
  let altitude = clamp(params.observerAltitude, 0.0, thickness - 1.0);
  let origin = vec3<f32>(0.0, rIn + altitude, 0.0);
  let up = vec3<f32>(0.0, 1.0, 0.0);
  let tangent = vec3<f32>(1.0, 0.0, 0.0);
  let bitangent = vec3<f32>(0.0, 0.0, 1.0);

  let cosSunZenith = clamp(params.sunCosZenith, -1.0, 1.0);
  let sinSunZenith = sqrt(max(0.0, 1.0 - cosSunZenith * cosSunZenith));
  let sunDir = normalize(up * cosSunZenith + tangent * sinSunZenith);

  let viewHoriz = tangent * cos(relAzimuth) + bitangent * sin(relAzimuth);
  let viewDir = normalize(up * cosViewZenith + viewHoriz * sinViewZenith);

  let topHit = raySphereIntersect(origin, viewDir, rOut);
  if (topHit.y <= 0.0) {
    textureStore(skyViewOutput, vec2<i32>(gid.xy), vec4<f32>(0.0, 0.0, 0.0, 0.0));
    return;
  }
  let earthHit = raySphereIntersect(origin, viewDir, rIn);
  let rayLen = select(topHit.y, earthHit.x, earthHit.x > 0.0);

  let cosScatter = dot(viewDir, sunDir);
  let rhoN = hillaireDepolarization(params.phaseControl);
  let rPhase = rayleighPhaseWithDepolarization(cosScatter, rhoN);
  let mPhase = hillaireMiePhase(cosScatter, params.mieAnisotropy, params.phaseControl);

  var totalInscatter = vec3<f32>(0.0);
  var totalMieOnly = vec3<f32>(0.0);
  var viewT = vec3<f32>(1.0);
  var prevT: f32 = 0.0;

  for (var i = 0u; i < SKYVIEW_STEPS; i = i + 1u) {
    // Quadratic step spacing concentrates resolution near the dense lower atmosphere.
    let s1 = f32(i + 1u) / f32(SKYVIEW_STEPS);
    let t1 = rayLen * s1 * s1;
    let dt = t1 - prevT;
    let tMid = 0.5 * (prevT + t1);
    prevT = t1;

    let p = origin + viewDir * tMid;
    let pR = max(length(p), rIn);
    let h = pR - rIn;

    let rDens = exp(-h / max(params.rayleighScaleHeight, 1.0));
    let mDens = exp(-h / max(params.mieScaleHeight, 1.0));
    let oDens = ozoneDensity(h);
    let sigmaSR = params.rayleighCoefficient * rDens;
    let sigmaSM = params.mieCoefficient * mDens;
    let sigmaS = sigmaSR + sigmaSM;
    let sigmaE = sigmaSR + sigmaSM * 1.11 + params.ozoneCoefficient * oDens;

    let stepT = exp(-sigmaE * dt);
    let intScale = (vec3<f32>(1.0) - stepT) / max(sigmaE, vec3<f32>(1.0e-8));

    let upP = p / pR;
    let cosSunAtP = dot(upP, sunDir);
    let sinHoriz = rIn / pR;
    let cosHoriz = -sqrt(max(0.0, 1.0 - sinHoriz * sinHoriz));
    let sunVis = smoothstep(cosHoriz - 0.015, cosHoriz + 0.015, cosSunAtP);

    var sunScatterR = vec3<f32>(0.0);
    var sunScatterM = vec3<f32>(0.0);
    if (sunVis > 0.0) {
      let sunT = sampleTransmittanceWarped(pR, cosSunAtP, rIn, rOut) * sunVis;
      sunScatterR = sigmaSR * rPhase * sunT;
      sunScatterM = sigmaSM * mPhase * sunT;
    }

    // Inject true Hillaire 2020 multi-scattering Psi_ms directly inside every march step!
    let psiMs = sampleMultiScatterPsi(h, cosSunAtP, thickness);
    let msScatter = sigmaS * psiMs;

    totalInscatter += viewT * (sunScatterR + sunScatterM + msScatter) * intScale;
    totalMieOnly += viewT * sunScatterM * intScale;
    viewT *= stepT;
  }

  let radiance = clamp(totalInscatter * params.intensity, vec3<f32>(0.0), vec3<f32>(60000.0));
  let mieLum = dot(totalMieOnly * params.intensity, vec3<f32>(0.2126, 0.7152, 0.0722));
  textureStore(skyViewOutput, vec2<i32>(gid.xy), vec4<f32>(radiance, mieLum));
}
