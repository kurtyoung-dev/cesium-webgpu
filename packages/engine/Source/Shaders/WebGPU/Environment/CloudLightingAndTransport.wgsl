// Cloud scattering, multi-octave Beer-Powder lighting, Schneider/Nubis 6-tap
// cone light march, atmospheric LUT coupling, and ray/depth utilities.
// Composed ahead of ProceduralClouds.wgsl by WebGPUProceduralCloudRenderer.

// Henyey-Greenstein phase function.
fn hgPhase(cosTheta: f32, g: f32) -> f32 {
  let g2 = g * g;
  return (1.0 - g2) / (4.0 * PI * pow(1.0 + g2 - 2.0 * g * cosTheta, 1.5));
}

// Dual-lobe phase function (forward silver-lining lobe + backscatter lobe).
fn cloudPhase(cosTheta: f32) -> f32 {
  let forward = hgPhase(cosTheta, genusForwardG());
  let back = hgPhase(cosTheta, cloud.phaseG2);
  return mix(back, forward, cloud.phaseBlend);
}

fn lightConeEnabled() -> bool {
//>>ifdef CLOUD_SINGLE_DECK_FULL
  return false;
//>>else
  return (u32(cloud.qualityFlags) & QF_LIGHT_CONE) != 0u;
//>>endif
}

const CONE_KERNEL: array<vec3<f32>, 5> = array<vec3<f32>, 5>(
  vec3<f32>( 0.38051787,  0.92453268,  0.02111722),
  vec3<f32>( 0.35578787, -0.55155486, -0.75555583),
  vec3<f32>(-0.52047277,  0.05818154,  0.65454095),
  vec3<f32>( 0.11607481, -0.81293669,  0.51585301),
  vec3<f32>(-0.85181792, -0.15296098,  0.34155418)
);

fn coneJitter(pos: vec3<f32>) -> vec3<f32> {
  let coneFrame = f32(u32(cloud.frameCounter) & 15u);
  let seed = pos * 0.013 + vec3<f32>(coneFrame * 0.61803399);
  return hash33(seed) - vec3<f32>(0.5);
}

//>>ifdef CLOUD_REALIZED_PREVIEW
//>>else
fn lightMarchCone(
//>>ifdef CLOUD_CONTRIBUTION_LIGHTING
  lightingWeight: f32,
//>>else
//>>endif
  pos: vec3<f32>,
  heightFraction: f32,
  deckBottom: f32,
  deckTop: f32,
  densityCoordinates: CloudDensityCoordinates,
  morphologyCoordinate: vec3<f32>,
) -> f32 {
  let sunDir = normalize(cloud.sunDirection);
  let innerAxes = cloudShellAxes(deckBottom);
  let outerAxes = cloudShellAxes(deckTop);
  let innerInverseAxes = vec3<f32>(1.0) / innerAxes;
  let outerInverseAxes = vec3<f32>(1.0) / outerAxes;
  let layerThickness = deckTop - deckBottom;

  let coneStepBase = layerThickness * 0.16 * cloud.lightSampleScale;
  var tangent = normalize(cross(sunDir, vec3<f32>(0.0, 0.0, 1.0)));
  if (!(dot(tangent, tangent) > 0.5)) {
    tangent = normalize(cross(sunDir, vec3<f32>(1.0, 0.0, 0.0)));
  }
  let bitangent = cross(sunDir, tangent);
  let jit = coneJitter(pos);

  var opticalDepth: f32 = 0.0;
//>>ifdef CLOUD_CONTRIBUTION_LIGHTING
  let coneCount = cloudLightingBudgetSamples(5, lightingWeight);
  let coneWeight = 5.0 / f32(coneCount);
  for (var i: i32 = 0; i < coneCount; i = i + 1) {
    let fi = (f32(i) + .5) * coneWeight - .5;
//>>else
  for (var i: i32 = 0; i < 5; i = i + 1) {
    let fi = f32(i);
//>>endif
    let marchDist = coneStepBase * (fi + 1.0);
//>>ifdef CLOUD_CONTRIBUTION_LIGHTING
    let k = CONE_KERNEL[clamp(i32(round(fi)), 0, 4)] + jit * 0.4;
//>>else
    let k = CONE_KERNEL[i] + jit * 0.4;
//>>endif
    let coneRadius = coneStepBase * (fi + 0.5);
    let lateral = (k.x * tangent + k.y * bitangent) * coneRadius;
    let sampleDelta = sunDir * marchDist + lateral;
    let samplePos = pos + sampleDelta;
    let hf = ellipsoidShellHeightFraction(
      samplePos, innerInverseAxes, outerInverseAxes
    );
    if (planetDensityEnabled() && noiseBakedEnabled()) {
      let sampleCoordinates =
        advanceDensityCoordinates(densityCoordinates, sampleDelta);
      let sampleMorphologyCoordinate =
        advanceCloudMorphologyCoordinate(morphologyCoordinate, sampleDelta);
      opticalDepth += cloudDensityAtCoordinates(
        samplePos,
        sampleCoordinates,
        sampleMorphologyCoordinate,
        hf,
        deckBottom,
        deckTop,
        coneStepBase,
      ) * coneStepBase
//>>ifdef CLOUD_CONTRIBUTION_LIGHTING
        * coneWeight
//>>else
//>>endif
      ;
    } else {
      opticalDepth += legacyCloudDensity(
        samplePos, hf, deckBottom, deckTop
      ) * coneStepBase
//>>ifdef CLOUD_CONTRIBUTION_LIGHTING
        * coneWeight
//>>else
//>>endif
      ;
    }
  }

  let farDist = layerThickness * 1.5;
  let farDelta = sunDir * farDist;
  let farPos = pos + farDelta;
  let farHf = ellipsoidShellHeightFraction(
    farPos, innerInverseAxes, outerInverseAxes
  );
  if (planetDensityEnabled() && noiseBakedEnabled()) {
    let farCoordinates =
      advanceDensityCoordinates(densityCoordinates, farDelta);
    let farMorphologyCoordinate =
      advanceCloudMorphologyCoordinate(morphologyCoordinate, farDelta);
    let farMacro = cloudMacroSampleAt(
      farPos,
      farCoordinates,
      farMorphologyCoordinate,
      farHf,
      deckBottom,
      deckTop,
      coneStepBase * 3.0,
    );
    opticalDepth += cloudBaseFromMacro(farMacro) * coneStepBase * 3.0;
  } else {
    opticalDepth += legacyCloudBaseDensity(
      farPos, farHf, deckBottom, deckTop
    ) * coneStepBase * 3.0;
  }

  return opticalDepth;
}
//>>endif

fn effectiveAbsorption() -> f32 {
  let scale = select(1.0, cloud.profileExtinction, cloud.profileExtinction > 0.0);
  return cloud.absorptionCoeff * scale;
}

fn beerPowder(opticalDepth: f32, powder: f32) -> f32 {
  let absorb = effectiveAbsorption();
  let beer = exp(-opticalDepth * absorb);
  let powderEffect = 1.0 - exp(-opticalDepth * absorb * 2.0);
  return mix(beer, beer * powderEffect, powder);
}

fn multiScatterLight(opticalDepth: f32, cosTheta: f32, powder: f32, octaves: i32,
//>>ifdef CLOUD_WEATHER_MATERIAL
  materialForwardG: f32,
//>>else
//>>endif
) -> f32 {
  let a = cloud.msDecayA;
  let b = cloud.msDecayB;
  let c = cloud.msDecayC;
  let n = max(octaves, 1);
  let absorb = effectiveAbsorption();
//>>ifdef CLOUD_WEATHER_MATERIAL
  let forwardG = materialForwardG;
//>>else
  let forwardG = genusForwardG();
//>>endif
  var luminance: f32 = 0.0;
  var total: f32 = 0.0;
  var scat: f32 = 1.0;
  var ext: f32 = 1.0;
  var ecc: f32 = 1.0;
  for (var i: i32 = 0; i < n; i = i + 1) {
    let beer = exp(-opticalDepth * absorb * ext);
    let powderEffect = 1.0 - exp(-opticalDepth * absorb * 2.0 * ext);
    let bp = mix(beer, beer * powderEffect, powder);
    var ph = mix(hgPhase(cosTheta, cloud.phaseG2 * ecc),
                 hgPhase(cosTheta, forwardG * ecc),
                 cloud.phaseBlend);
    if (cloud.isotropicFloor > 0.0) {
      ph = max(ph, cloud.isotropicFloor);
    }
    luminance += scat * bp * ph;
    total += scat;
    scat = scat * a;
    ext = ext * b;
    ecc = ecc * c;
  }
  return luminance / max(total, 1e-6);
}

// Reconstruct a world-space ray from UV.
fn getWorldRay(uv: vec2<f32>) -> vec3<f32> {
  let ndc = vec4<f32>(vec2<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0), 1.0, 1.0);
  var viewDir = cloud.inverseProjection * ndc;
  viewDir.w = 0.0;
  let worldDir = cloud.inverseView * viewDir;
  return normalize(worldDir.xyz);
}

fn logDepthToEyeDistance(logZ: f32, near: f32, far: f32) -> f32 {
  let log2FarDepthFromNearPlusOne = log2((far - near) + 1.0);
  let depthFromNear = exp2(logZ * log2FarDepthFromNearPlusOne) - 1.0;
  return depthFromNear + near;
}

fn cloudSampleSkyViewLut(up: vec3<f32>, rayDir: vec3<f32>, sunDir: vec3<f32>) -> vec3<f32> {
  let cosViewZenith = clamp(dot(rayDir, up), -1.0, 1.0);
  let vCoord = clamp(0.5 + 0.5 * sign(cosViewZenith) * sqrt(abs(cosViewZenith)), 0.0, 1.0);
  let viewHoriz = rayDir - up * cosViewZenith;
  let sunHoriz = sunDir - up * dot(sunDir, up);
  let vhLen = length(viewHoriz);
  let shLen = length(sunHoriz);
  var cosRelAzimuth: f32 = 1.0;
  if (vhLen > 1e-4 && shLen > 1e-4) {
    cosRelAzimuth = clamp(dot(viewHoriz, sunHoriz) / (vhLen * shLen), -1.0, 1.0);
  }
  let relAzimuth = acos(cosRelAzimuth);
  let uCoord = clamp(relAzimuth * (1.0 / PI), 0.0, 1.0);
  let s = textureSampleLevel(cloudSkyViewLut, cloudLutSampler, vec2<f32>(uCoord, vCoord), 0.0);
  return max(s.rgb, vec3<f32>(0.0));
}

fn cloudSampleMultipleScatterLut(up: vec3<f32>, rayDir: vec3<f32>, sunDir: vec3<f32>) -> vec3<f32> {
  let cosViewZenith = clamp(dot(rayDir, up), -1.0, 1.0);
  let vCoord = clamp(0.5 + 0.5 * sign(cosViewZenith) * sqrt(abs(cosViewZenith)), 0.0, 1.0);
  let viewHoriz = rayDir - up * cosViewZenith;
  let sunHoriz = sunDir - up * dot(sunDir, up);
  let vhLen = length(viewHoriz);
  let shLen = length(sunHoriz);
  var cosRelAzimuth: f32 = 1.0;
  if (vhLen > 1e-4 && shLen > 1e-4) {
    cosRelAzimuth = clamp(dot(viewHoriz, sunHoriz) / (vhLen * shLen), -1.0, 1.0);
  }
  let relAzimuth = acos(cosRelAzimuth);
  let uCoord = clamp(relAzimuth * (1.0 / PI), 0.0, 1.0);
  let s = textureSampleLevel(cloudMultipleScatterLut, cloudLutSampler, vec2<f32>(uCoord, vCoord), 0.0);
  return max(s.rgb, vec3<f32>(0.0));
}

fn cloudSampleTransmittance(altitude: f32, cosZenith: f32) -> vec3<f32> {
  let thickness = cloud.atmosphereThickness;
  let u = clamp(cosZenith * 0.5 + 0.5, 0.0, 1.0);
  let v = clamp(altitude / max(thickness, 1.0), 0.0, 1.0);
  return textureSampleLevel(cloudTransmittanceLut, cloudLutSampler, vec2<f32>(u, v), 0.0).rgb;
}

fn cloudLutLuminance(c: vec3<f32>) -> f32 {
  return dot(c, vec3<f32>(0.2126, 0.7152, 0.0722));
}
