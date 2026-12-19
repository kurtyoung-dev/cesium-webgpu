// OceanSurface.wgsl — relative-to-eye FFT spectral ocean surface shader (planar + OCEAN_ELLIPSOIDAL_CDLOD).
// References: gasgiant/FFT-Ocean, Popov72/OceanDemo & bgbg108555/NeuralSpecOcean (MIT; see LICENSE.md).
alias OceanHalf = f32;
alias OceanHalf3 = vec3<f32>;
override OVR_REVERSE_Z: bool = false;
struct CameraUniforms {
  mvpRelativeToEye: mat4x4<f32>, viewportSize: vec2<f32>, logDepthNearFar: vec2<f32>,
  encodedCameraHigh: vec3<f32>, logDepthFactor: f32, encodedCameraLow: vec3<f32>, _pad1: f32,
  previousViewProjection: mat4x4<f32>,
};
struct OceanUniforms {
  anchorHigh: vec3<f32>, _p0: f32, anchorLow: vec3<f32>, _p1: f32,
  east: vec3<f32>, patchExtent: f32, north: vec3<f32>, invRadius: f32,
  up: vec3<f32>, patchL: f32, sunDirection: vec3<f32>, foamStrength: f32,
  deepColor: vec3<f32>, waveFadeNear: f32, shallowColor: vec3<f32>, waveFadeFar: f32,
  uvOffset: vec2<f32>, texelSize: f32, detailScale: f32,
  celestialEnable: f32, celestialRoughness: f32, celestialSunIntensity: f32, celestialSinAngularRadius: f32,
  moonDirection: vec3<f32>, celestialMoonPhase: f32, celestialMoonIntensity: f32, celestialMoonSinAngularRadius: f32,
  bathymetry: vec2<f32>,
  viewRow0: vec4<f32>, viewRow1: vec4<f32>, viewRow2: vec4<f32>, refractionParams: vec4<f32>,
  cascadeLengths: vec4<f32>, vesselWakeParams: vec4<f32>, cascadeUvOffsets: vec4<f32>,
};
struct OceanVesselEmitter { posRteAndSpeed: vec4<f32>, headingAndLength: vec4<f32>, params: vec4<f32> };
struct OceanVesselWakeBuffer { emitters: array<OceanVesselEmitter, 16> };
struct OceanAtmosphereUniforms {
  cloudShadowMatrix: mat4x4<f32>, cloudShadowParams: vec4<f32>, celestialStarAndRain: vec4<f32>,
  octSkyRow0: vec4<f32>, octSkyRow1: vec4<f32>, octSkyRow2: vec4<f32>, octSkyRow3: vec4<f32>,
  octSkyZenithTint: vec4<f32>, octSkyHorizonTint: vec4<f32>,
  hdrControl: vec4<f32>,
};
fn srgbToLinOcean(c: vec3<f32>) -> vec3<f32> { let m = max(c, vec3<f32>(0.0)); return m * (m * (m * 0.305306011 + 0.682171111) + 0.012522878); }
//>>include "chunks/ocean/oceanWeatherCoupling"
//>>ifdef OCEAN_ELLIPSOIDAL_CDLOD
struct OceanCdlodNode {
  centerHighAndLevel: vec4<f32>, centerLowAndPad: vec4<f32>,
  geoRect: vec4<f32>, morphAndRelCam: vec4<f32>, cornerHeights: vec4<f32>,
};
struct OceanHullExclusion {
  centerHighAndFeather: vec4<f32>, centerLowAndHalfLen: vec4<f32>,
  axisForwardAndHalfBeam: vec4<f32>, axisStarboardAndDraft: vec4<f32>,
};
//>>endif

@group(0) @binding(0) var<uniform> camera: CameraUniforms;
@group(0) @binding(1) var<uniform> ocean: OceanUniforms;
@group(0) @binding(2) var Displacement: texture_2d_array<f32>;
@group(0) @binding(3) var DisplacementSampler: sampler;
@group(0) @binding(4) var SlopeMap: texture_2d_array<f32>;
@group(0) @binding(5) var RefractionScene: texture_2d<f32>;
@group(0) @binding(6) var GlobeDepth: texture_2d<f32>;
@group(0) @binding(7) var FoamMap: texture_2d_array<f32>;
@group(0) @binding(8) var<storage, read> vesselWakes: OceanVesselWakeBuffer;
@group(0) @binding(9) var<uniform> oceanAtmo: OceanAtmosphereUniforms;
@group(0) @binding(10) var CloudShadowMap: texture_2d<f32>;
@group(0) @binding(11) var UnderwaterGodRays: texture_2d<f32>;
//>>ifdef OCEAN_ELLIPSOIDAL_CDLOD
@group(0) @binding(12) var<storage, read> cdlodNodes: array<OceanCdlodNode>;
@group(0) @binding(13) var<storage, read> hullExclusions: array<OceanHullExclusion>;
//>>endif
struct SurfaceFlowClipmapBuffer {
  header0: vec4<f32>,
  header1: vec4<f32>,
  header2: vec4<f32>,
  header3: vec4<f32>,
  texels: array<vec2<u32>>,
};
@group(0) @binding(14) var CoastalSweSurface: texture_2d<f32>;
@group(0) @binding(15) var WakeScrollField: texture_2d<f32>;
@group(0) @binding(16) var<storage, read> surfaceFlowBuffer: SurfaceFlowClipmapBuffer;
//>>include "chunks/functions/csm_oceanToroidalClipmap"
@group(0) @binding(17) var<uniform> oceanToroidalClipmap: OceanToroidalClipmapUniforms;
@group(0) @binding(18) var ToroidalHydroClipmap: texture_2d_array<f32>;
@group(0) @binding(19) var FoamLaceLut: texture_2d<f32>;
@group(0) @binding(20) var SkyCloudEnvProbe: texture_2d<f32>;
@group(0) @binding(21) var OceanClampSampler: sampler;
//>>include "chunks/ocean/oceanShoreline"

//>>ifdef LOG_DEPTH
//>>include "chunks/functions/csm_logDepth"
//>>endif

struct VertexOutput {
  @builtin(position) position: vec4<f32>, @location(0) uv: vec2<f32>, @location(1) posRelEye: vec3<f32>, @location(2) fade: f32,
  //>>ifdef LOG_DEPTH
  @location(3) v_logDepth: f32,
  //>>endif
  //>>ifdef OCEAN_ELLIPSOIDAL_CDLOD
  @location(4) localEast: vec3<f32>, @location(5) localNorth: vec3<f32>, @location(6) localUp: vec3<f32>, @location(7) hullMask: f32,
  //>>endif
  @location(8) v_disp: vec4<f32>,
};

//>>ifdef OCEAN_ELLIPSOIDAL_CDLOD
//>>include "chunks/functions/csm_oceanCdlodGeo"
//>>endif

fn resolvedCascadeLengths() -> vec3<f32> {
  return vec3<f32>(max(select(ocean.cascadeLengths.x, ocean.patchL, ocean.cascadeLengths.x <= 0.0), 1.0), max(select(ocean.cascadeLengths.y, 67.0, ocean.cascadeLengths.y <= 0.0), 1.0), max(select(ocean.cascadeLengths.z, 11.0, ocean.cascadeLengths.z <= 0.0), 1.0));
}
fn cascadeZeroUv(planeM: vec2<f32>) -> vec2<f32> { return planeM / ocean.patchL + ocean.uvOffset; }
fn cascadeDetailUvs(uv: vec2<f32>) -> vec4<f32> {
  let planeM = (uv - ocean.uvOffset) * ocean.patchL;
  let l1 = select(ocean.cascadeLengths.y, 67.0, ocean.cascadeLengths.y <= 0.0); let l2 = select(ocean.cascadeLengths.z, 11.0, ocean.cascadeLengths.z <= 0.0);
  return vec4<f32>(planeM / l1 + ocean.cascadeUvOffsets.xy, planeM / l2 + ocean.cascadeUvOffsets.zw);
}
fn computeCascadeMipLevel(vertexSpacingM: f32, cascadeLengthM: f32) -> f32 {
  if (vertexSpacingM <= 0.0) { return 0.0; }
  return clamp(log2(max(vertexSpacingM / max(cascadeLengthM / 256.0, 1.0e-4), 1.0e-3)) + 0.7, 0.0, 8.0);
}
const CASCADE_L2_COS: f32 = 0.97154916;
const CASCADE_L2_SIN: f32 = 0.23683800;
fn sampleMultiBandDisp(uv: vec2<f32>, detailFade: f32, vertexSpacingM: f32) -> vec4<f32> {
  let ls = resolvedCascadeLengths();
  let d0 = textureSampleLevel(Displacement, DisplacementSampler, uv, 0, computeCascadeMipLevel(vertexSpacingM, ls.x));
  if (detailFade <= 1.0e-3) { return d0; }
  let w1 = smoothstep(0.0, 0.15, detailFade) * (0.35 + 0.65 * detailFade);
  let cuv = cascadeDetailUvs(uv);
  let d1 = textureSampleLevel(Displacement, DisplacementSampler, cuv.xy, 1, computeCascadeMipLevel(vertexSpacingM, ls.y)) * w1;
  let d2 = textureSampleLevel(Displacement, DisplacementSampler, cuv.zw, 2, computeCascadeMipLevel(vertexSpacingM, ls.z)) * detailFade;
  return d0 + d1 + d2;
}
fn sampleMultiCascadeSlope(uv: vec2<f32>, detailFade: f32) -> vec4<f32> {
  let uvDx = dpdx(uv); let uvDy = dpdy(uv);
  let s0 = textureSampleGrad(SlopeMap, DisplacementSampler, uv, 0, uvDx, uvDy);
  if (detailFade <= 1.0e-3) { return vec4<f32>(s0.x, s0.y, max(s0.z, s0.x * s0.x + s0.y * s0.y), clamp(s0.w, 0.0, 1.0)); }
  let ls = resolvedCascadeLengths();
  let r01 = ocean.patchL / ls.y; let r02 = ocean.patchL / ls.z;
  let cuv = cascadeDetailUvs(uv);
  let s1 = textureSampleGrad(SlopeMap, DisplacementSampler, cuv.xy, 1, uvDx * r01, uvDy * r01);
  let s2 = textureSampleGrad(SlopeMap, DisplacementSampler, cuv.zw, 2, uvDx * r02, uvDy * r02);
  let w1 = smoothstep(0.0, 0.15, detailFade) * (0.35 + 0.65 * detailFade);
  let w2 = detailFade;
  let sx = s0.x + s1.x * w1 + s2.x * w2; let sy = s0.y + s1.y * w1 + s2.y * w2;
  let m0 = max(0.0, s0.z - (s0.x * s0.x + s0.y * s0.y));
  let m1 = max(0.0, s1.z - (s1.x * s1.x + s1.y * s1.y)) * (w1 * w1);
  let m2 = max(0.0, s2.z - (s2.x * s2.x + s2.y * s2.y)) * (w2 * w2);
  return vec4<f32>(sx, sy, sx * sx + sy * sy + m0 + m1 + m2, clamp(s0.w + s1.w * 0.75 * w1 + s2.w * 0.55 * w2, 0.0, 1.0));
}
fn samplePersistentFoam(uv: vec2<f32>, detailFade: f32) -> f32 {
  let f0 = textureSampleLevel(FoamMap, DisplacementSampler, uv, 0, 0.0).x;
  if (detailFade <= 1.0e-3) { return clamp(f0, 0.0, 1.0); }
  let w1Foam = smoothstep(0.0, 0.15, detailFade) * (0.45 + 0.55 * detailFade);
  let cuv = cascadeDetailUvs(uv);
  let f1 = textureSampleLevel(FoamMap, DisplacementSampler, cuv.xy, 1, 0.0).x * w1Foam;
  let f2 = textureSampleLevel(FoamMap, DisplacementSampler, cuv.zw, 2, 0.0).x * detailFade * 0.85;
  return clamp(max(f0, max(f1, f2)), 0.0, 1.0);
}
//>>ifdef OCEAN_ELLIPSOIDAL_CDLOD
fn sampleMultiBandDispCdlod(uv: vec2<f32>, detailFade: f32, vertexSpacingM: f32) -> vec4<f32> {
  let ls = resolvedCascadeLengths();
  let d0 = textureSampleLevel(Displacement, DisplacementSampler, uv, 0, computeCascadeMipLevel(vertexSpacingM, ls.x));
  if (detailFade <= 1.0e-3) { return d0; }
  let w1 = smoothstep(0.0, 0.15, detailFade) * (0.35 + 0.65 * detailFade);
  let d1 = textureSampleLevel(Displacement, DisplacementSampler, uv * (ls.x / ls.y), 1, computeCascadeMipLevel(vertexSpacingM, ls.y)) * w1;
  let uv2Raw = uv * (ls.x / ls.z);
  let uv2 = vec2<f32>(uv2Raw.x * CASCADE_L2_COS - uv2Raw.y * CASCADE_L2_SIN, uv2Raw.x * CASCADE_L2_SIN + uv2Raw.y * CASCADE_L2_COS);
  let d2Raw = textureSampleLevel(Displacement, DisplacementSampler, uv2, 2, computeCascadeMipLevel(vertexSpacingM, ls.z)) * detailFade;
  return d0 + d1 + vec4<f32>(d2Raw.x * CASCADE_L2_COS + d2Raw.z * CASCADE_L2_SIN, d2Raw.y, -d2Raw.x * CASCADE_L2_SIN + d2Raw.z * CASCADE_L2_COS, d2Raw.w);
}
//>>include "chunks/ocean/oceanCdlodSlopeFoam"
//>>endif
//>>include "chunks/ocean/oceanSurfaceAux"
// Analytical Lord Kelvin 19.47 deg vessel V-wake driven by storage-buffer RTE emitters.
fn computeKelvinVesselWake(relWorld: vec3<f32>, headingWorld: vec3<f32>, upDir: vec3<f32>, speedMps: f32, hullLengthM: f32, beamMeters: f32, intensity: f32, phaseSeconds: f32, detailFade: f32) -> vec2<f32> {
  if (detailFade <= 1.0e-3 || intensity <= 1.0e-4 || speedMps <= 0.15) { return vec2<f32>(0.0, 0.0); }
  let wakeReach = max(hullLengthM * 16.0, 220.0); let halfBeam = max(beamMeters * 0.65, 2.5);
  let maxWakeRadius = wakeReach * 1.12 + halfBeam * 2.5 + 32.0;
  if (dot(relWorld, relWorld) > maxWakeRadius * maxWakeRadius) { return vec2<f32>(0.0, 0.0); }
  let headingLen = length(headingWorld);
  if (headingLen <= 1.0e-5) { return vec2<f32>(0.0, 0.0); }
  let fwd = headingWorld / headingLen; let sideRaw = cross(upDir, fwd); let sideLen = length(sideRaw);
  if (sideLen <= 1.0e-5) { return vec2<f32>(0.0, 0.0); }
  let side = sideRaw / sideLen; let s = -dot(relWorld, fwd); let r = abs(dot(relWorld, side));
  if (s <= 0.0 || s > wakeReach || r > s * 0.44 + halfBeam * 2.5) { return vec2<f32>(0.0, 0.0); }
  let armRatio = r / max(s * 0.3535534 + halfBeam * 0.5, 0.75);
  let cuspEnvelope = smoothstep(0.42, 0.96, armRatio) * (1.0 - smoothstep(1.0, 1.20, armRatio));
  let longitudinalDecay = exp(-2.6 * s / wakeReach) * smoothstep(0.0, max(hullLengthM * 0.35, 3.0), s);
  let k0 = clamp(9.81 / max(speedMps * speedMps, 1.0), 0.05, 1.5); let speedGain = clamp(speedMps / 8.0, 0.15, 1.6);
  let divergentWave = sin(k0 * (1.45 * r - 0.52 * s) - phaseSeconds * 2.4) * cuspEnvelope;
  let transverseWave = cos(k0 * s - phaseSeconds * 1.8) * (1.0 - smoothstep(0.0, 0.98, armRatio)) * 0.55;
  let wakeHeight = (divergentWave + transverseWave) * longitudinalDecay * detailFade * intensity * speedGain * 0.38;
  let propWash = exp(-r * r / max(halfBeam * halfBeam + s * 0.16, 1.0)) * exp(-3.4 * s / wakeReach) * (0.65 + 0.35 * sin(s * 0.85 - phaseSeconds * 3.5));
  let cuspFoam = clamp((abs(divergentWave) * cuspEnvelope * 1.15 + propWash * 0.90) * intensity * speedGain, 0.0, 1.0) * longitudinalDecay * detailFade;
  return vec2<f32>(wakeHeight, cuspFoam);
}
fn evaluateVesselWakeEmitter(em: OceanVesselEmitter, count: i32, posRelEye: vec3<f32>, detailFade: f32) -> vec2<f32> {
  if (count <= 0 || detailFade <= 1.0e-3 || ocean.vesselWakeParams.y <= 0.0) { return vec2<f32>(0.0, 0.0); }
  return computeKelvinVesselWake(posRelEye - em.posRteAndSpeed.xyz, em.headingAndLength.xyz, normalize(ocean.up), em.posRteAndSpeed.w, em.headingAndLength.w, em.params.y, em.params.x, em.params.z, detailFade);
}
fn evaluateVesselWakes(posRelEye: vec3<f32>, detailFade: f32) -> vec2<f32> {
  let count = min(i32(max(ocean.vesselWakeParams.x, 0.0)), 16);
  if (count <= 0 || detailFade <= 1.0e-3 || ocean.vesselWakeParams.y <= 0.0) { return vec2<f32>(0.0, 0.0); }
  var accum = vec2<f32>(0.0, 0.0);
  for (var i: i32 = 0; i < count; i = i + 1) { let w = evaluateVesselWakeEmitter(vesselWakes.emitters[i], count, posRelEye, detailFade); accum = vec2<f32>(accum.x + w.x, max(accum.y, w.y)); }
  return accum;
}
const CELESTIAL_PI: f32 = 3.14159265358979;
const CELESTIAL_WATER_F0: f32 = 0.02;
const CELESTIAL_SUN_SIN_ANGULAR_RADIUS: f32 = 0.0046524;
const CELESTIAL_DISC_WIDEN: f32 = 0.5;
const CELESTIAL_MIN_ROUGHNESS: f32 = 0.02;
const CELESTIAL_DISTANCE_ROUGHEN: f32 = 0.25;
const CELESTIAL_SUN_TINT: vec3<f32> = vec3<f32>(1.0, 0.98, 0.9);
const CELESTIAL_MOON_SIN_ANGULAR_RADIUS: f32 = 0.0045213;
const CELESTIAL_MOON_TINT: vec3<f32> = vec3<f32>(0.95, 0.93, 0.85);
const CELESTIAL_MOON_RISE_SIN: f32 = 0.0871557;
const CELESTIAL_NIGHT_BAND_SIN: f32 = 0.0523360;
fn celestialNightGate(up: vec3<f32>, sunDir: vec3<f32>) -> f32 { let sunAltitude = dot(up, sunDir); return 1.0 - smoothstep(-CELESTIAL_NIGHT_BAND_SIN, CELESTIAL_NIGHT_BAND_SIN, sunAltitude); }
fn celestialDistributionGGX(nDotH: f32, alpha: f32) -> f32 { let a2 = alpha * alpha; let d = nDotH * nDotH * (a2 - 1.0) + 1.0; return a2 / max(CELESTIAL_PI * d * d, 1.0e-8); }
fn celestialSmithG1(nDotX: f32, alpha: f32) -> f32 { let k = alpha * 0.5; return nDotX / max(nDotX * (1.0 - k) + k, 1.0e-6); }
fn celestialGlint(normal: vec3<f32>, viewDir: vec3<f32>, lightDir: vec3<f32>, roughness: f32, sinAngularRadius: f32) -> f32 {
  let nDotL = dot(normal, lightDir); let nDotV = dot(normal, viewDir); if (nDotL <= 0.0 || nDotV <= 0.0) { return 0.0; }
  let halfVector = normalize(lightDir + viewDir); let nDotH = max(dot(normal, halfVector), 0.0); let vDotH = max(dot(viewDir, halfVector), 0.0);
  let alpha = roughness * roughness; let alphaPrime = clamp(alpha + CELESTIAL_DISC_WIDEN * sinAngularRadius, alpha, 1.0);
  let d = celestialDistributionGGX(nDotH, alphaPrime); let f = CELESTIAL_WATER_F0 + (1.0 - CELESTIAL_WATER_F0) * pow(1.0 - vDotH, 5.0);
  let g = celestialSmithG1(nDotV, alphaPrime) * celestialSmithG1(nDotL, alphaPrime); return d * f * g / max(4.0 * nDotV, 1.0e-4);
}
const INV_LN2: f32 = 1.44269504;
const SWE_GRID_RES: f32 = 256.0;
const SWE_INV_GRID: f32 = 0.00390625;
fn evaluateGrazingMaskedFresnel(rawFresnel: f32, grazingRoughness: f32) -> f32 {
  return min(clamp(rawFresnel, 0.0, 1.0), 1.0 + (0.58 - 1.0) * sqrt(clamp(grazingRoughness, 0.0, 1.0)));
}
fn evaluateAnisotropicLeanGlintScale(normal: vec3<f32>, viewDir: vec3<f32>, lightDir: vec3<f32>, surfEast: vec3<f32>, surfNorth: vec3<f32>, windDirEN: vec2<f32>, baseAlpha: f32, subpixelVariance: f32) -> f32 {
  let nDotL = dot(normal, lightDir); let nDotV = dot(normal, viewDir);
  if (nDotL <= 0.0 || nDotV <= 0.0) { return 0.0; }
  let windLen2 = dot(windDirEN, windDirEN);
  if (windLen2 <= 1.0e-6 && subpixelVariance <= 1.0e-8) { return 1.0; }
  let halfVec = normalize(lightDir + viewDir); let nDotH = max(dot(normal, halfVec), 1.0e-4); let a0 = max(baseAlpha, 0.0004);
  let dIso = celestialDistributionGGX(nDotH, a0); let gIso = celestialSmithG1(nDotV, a0) * celestialSmithG1(nDotL, a0);
  let aFilt = sqrt(clamp(a0 * a0 + 2.0 * max(subpixelVariance, 0.0), a0 * a0, 1.0));
  let anisoStrength = clamp(sqrt(min(windLen2, 1.0)), 0.0, 1.0);
  let wDir = select(vec2<f32>(1.0, 0.0), windDirEN / max(sqrt(windLen2), 1.0e-5), windLen2 > 1.0e-6);
  let tUpRaw = surfEast * wDir.x + surfNorth * wDir.y; let tUpProj = tUpRaw - normal * dot(tUpRaw, normal);
  let tUp = select(surfEast, normalize(tUpProj), dot(tUpProj, tUpProj) > 1.0e-6);
  let tCross = normalize(vec3<f32>(normal.y * tUp.z - normal.z * tUp.y, normal.z * tUp.x - normal.x * tUp.z, normal.x * tUp.y - normal.y * tUp.x));
  let alphaUp = aFilt * (1.0 + 0.36 * anisoStrength); let alphaCross = max(aFilt * (1.0 - 0.26 * anisoStrength), 0.0004);
  let hUp = dot(halfVec, tUp); let hCross = dot(halfVec, tCross);
  let anisoDenom = (hUp * hUp) / (alphaUp * alphaUp) + (hCross * hCross) / (alphaCross * alphaCross) + nDotH * nDotH;
  let dAniso = 1.0 / max(CELESTIAL_PI * alphaUp * alphaCross * anisoDenom * anisoDenom, 1.0e-8);
  let vUp = dot(viewDir, tUp) * alphaUp; let vCross = dot(viewDir, tCross) * alphaCross;
  let lUp = dot(lightDir, tUp) * alphaUp; let lCross = dot(lightDir, tCross) * alphaCross;
  let lambdaV = 0.5 * (sqrt(1.0 + (vUp * vUp + vCross * vCross) / max(nDotV * nDotV, 1.0e-6)) - 1.0);
  let lambdaL = 0.5 * (sqrt(1.0 + (lUp * lUp + lCross * lCross) / max(nDotL * nDotL, 1.0e-6)) - 1.0);
  return clamp((dAniso / max(1.0 + lambdaV + lambdaL, 1.0e-6)) / max(dIso * gIso, 1.0e-7), 0.001, 4.0);
}
//>>include "chunks/ocean/oceanShadingHelpers"

fn sampleCoastalSweSurface(localEastM: f32, localNorthM: f32) -> vec4<f32> {
  let halfExt = ocean.refractionParams.w;
  if (halfExt <= 0.0 || abs(localEastM) >= halfExt || abs(localNorthM) >= halfExt) { return vec4<f32>(0.0, 0.0, 0.0, 0.0); }
  let win = 1.0 - smoothstep(halfExt * 0.82, halfExt, max(abs(localEastM), abs(localNorthM)));
  if (win <= 1.0e-4) { return vec4<f32>(0.0, 0.0, 0.0, 0.0); }
  let uvSwe = clamp(vec2<f32>(localEastM, localNorthM) / (2.0 * halfExt) + vec2<f32>(0.5, 0.5), vec2<f32>(0.006, 0.006), vec2<f32>(0.994, 0.994));
  let tc = uvSwe * SWE_GRID_RES - vec2<f32>(0.5, 0.5);
  let iTc = floor(tc); let f = tc - iTc; let f2 = f * f; let f3 = f2 * f; let omf = vec2<f32>(1.0, 1.0) - f;
  let w0 = (omf * omf * omf) * 0.16666667; let w1 = (vec2<f32>(4.0, 4.0) - 6.0 * f2 + 3.0 * f3) * 0.16666667;
  let w2 = (vec2<f32>(1.0, 1.0) + 3.0 * f + 3.0 * f2 - 3.0 * f3) * 0.16666667; let w3 = f3 * 0.16666667;
  let g0 = w0 + w1; let g1 = w2 + w3;
  let h0 = ((iTc - vec2<f32>(0.5, 0.5)) + w1 / max(g0, vec2<f32>(1.0e-6, 1.0e-6))) * SWE_INV_GRID;
  let h1 = ((iTc + vec2<f32>(1.5, 1.5)) + w3 / max(g1, vec2<f32>(1.0e-6, 1.0e-6))) * SWE_INV_GRID;
  let row0 = textureSampleLevel(CoastalSweSurface, DisplacementSampler, vec2<f32>(h0.x, h0.y), 0.0) * g0.x + textureSampleLevel(CoastalSweSurface, DisplacementSampler, vec2<f32>(h1.x, h0.y), 0.0) * g1.x;
  let row1 = textureSampleLevel(CoastalSweSurface, DisplacementSampler, vec2<f32>(h0.x, h1.y), 0.0) * g0.x + textureSampleLevel(CoastalSweSurface, DisplacementSampler, vec2<f32>(h1.x, h1.y), 0.0) * g1.x;
  return (row0 * g0.y + row1 * g1.y) * win;
}

fn blendCoastalSweSurfaceFoam(baseWakeFoam: f32, sweSample: vec4<f32>) -> f32 { return clamp(baseWakeFoam + max(sweSample.y, 0.0) * 0.95, 0.0, 1.0); }
fn computePatchEdgeWindow(e0: f32, n0: f32, patchExtent: f32) -> f32 { return 1.0 - smoothstep(patchExtent * 0.85, patchExtent, max(length(vec2<f32>(e0, n0)), max(abs(e0), abs(n0)))); }
fn jerlovExtinctionSigma(jerlovType: f32) -> vec3<f32> {
  let j = clamp(jerlovType, 0.0, 9.0); let tMid = clamp(j * 0.5, 0.0, 1.0); let tHigh = clamp((j - 2.0) / 3.0, 0.0, 1.0); let tTurbid = clamp((j - 5.0) * 0.25, 0.0, 1.0);
  let lowToMid = vec3<f32>(0.33, 0.046, 0.018) + (vec3<f32>(0.42, 0.088, 0.062) - vec3<f32>(0.33, 0.046, 0.018)) * tMid;
  let coastal1 = lowToMid + (vec3<f32>(0.62, 0.24, 0.28) - lowToMid) * tHigh;
  return coastal1 + (vec3<f32>(1.15, 0.68, 0.96) - coastal1) * tTurbid;
}
fn evaluateBeerLambertTransmittance(jerlovType: f32, deltaS: f32) -> vec3<f32> { return exp2(-jerlovExtinctionSigma(jerlovType) * (max(deltaS, 0.0) * INV_LN2)); }
fn computeRefractedScreenUV(screenUV: vec2<f32>, slopeEN: vec2<f32>, waterEyeZ: f32, sceneEyeZCenter: f32, eyeDist: f32, raySlantPerEyeZ: f32) -> vec2<f32> {
  if (sceneEyeZCenter <= waterEyeZ) { return clamp(screenUV, vec2<f32>(0.001, 0.001), vec2<f32>(0.999, 0.999)); }
  let deltaS = (sceneEyeZCenter - waterEyeZ) * raySlantPerEyeZ;
  let offset = vec2<f32>(-slopeEN.x, slopeEN.y) * (0.035 * clamp(deltaS / 4.0, 0.0, 1.0) / (1.0 + eyeDist * 0.015));
  return clamp(screenUV + offset, vec2<f32>(0.001, 0.001), vec2<f32>(0.999, 0.999));
}
fn unpackGlobeDepthRaw(packed: vec4<f32>) -> f32 {
  if (OVR_REVERSE_Z && packed.w < 0.5) { return select(-1.0, packed.x, packed.x > 0.0); }
  if (dot(packed, vec4<f32>(1.0, 1.0, 1.0, 1.0)) <= 1.0e-6) { return -1.0; }
  let d = clamp(dot(packed.xyz, vec3<f32>(1.0, 1.0 / 255.0, 1.0 / 65025.0)), 0.0, 1.0);
  return select(d, select(-1.0, d, d > 0.0), OVR_REVERSE_Z);
}
fn reconstructSceneEyeZ(rawDepth: f32, logNearFar: vec2<f32>, sliceNearFar: vec2<f32>) -> f32 {
  if (rawDepth < 0.0) { return -1.0; }
  //>>ifdef LOG_DEPTH
  let nearL = max(logNearFar.x, 1.0e-4); let farL = max(logNearFar.y, nearL + 1.0);
  return (exp2(rawDepth * log2((farL - nearL) + 1.0)) - 1.0) + nearL;
  //>>else
  let _unusedSlice = sliceNearFar;
  let nearC = max(logNearFar.x, 1.0e-4);
  let farC = max(logNearFar.y, nearC + 1.0);
  if (OVR_REVERSE_Z) { let ratio = nearC / farC; return nearC / max(ratio + rawDepth * (1.0 - ratio), 1.0e-12); }
  return (nearC * farC) / max(farC - rawDepth * (farC - nearC), 1.0e-6);
  //>>endif
}

//>>ifdef LOG_DEPTH
//>>else
fn sliceDepthOnCameraRange(rasterDepth: f32) -> f32 {
  let nearS = max(ocean.viewRow0.w, 1.0e-4); let farS = max(ocean.viewRow1.w, nearS + 1.0);
  let nearC = max(camera.logDepthNearFar.x, 1.0e-4); let farC = max(camera.logDepthNearFar.y, nearC + 1.0);
  if (OVR_REVERSE_Z) {
    let ratioS = nearS / farS; let eyeZ = nearS / max(ratioS + rasterDepth * (1.0 - ratioS), 1.0e-12);
    let ratioC = nearC / farC; return clamp((nearC / max(eyeZ, nearC) - ratioC) / max(1.0 - ratioC, 1.0e-12), 0.0, 1.0);
  }
  let eyeZ = (nearS * farS) / max(farS - rasterDepth * (farS - nearS), 1.0e-6);
  return clamp((farC / (farC - nearC)) * (1.0 - nearC / eyeZ), 0.0, 1.0);
}
fn oceanFragDepth(rasterDepth: f32) -> f32 { return select(rasterDepth, sliceDepthOnCameraRange(rasterDepth), ocean.refractionParams.y > 0.5); }
//>>endif
fn loadSceneEyeZAtUV(uvSample: vec2<f32>, logNearFar: vec2<f32>, sliceNearFar: vec2<f32>) -> f32 {
  let dims = vec2<i32>(textureDimensions(GlobeDepth, 0));
  let coord = clamp(vec2<i32>(clamp(uvSample, vec2<f32>(0.001, 0.001), vec2<f32>(0.999, 0.999)) * vec2<f32>(dims)), vec2<i32>(0, 0), max(dims - vec2<i32>(1, 1), vec2<i32>(0, 0)));
  return reconstructSceneEyeZ(unpackGlobeDepthRaw(textureLoad(GlobeDepth, coord, 0)), logNearFar, sliceNearFar);
}
fn sampleRefractionBackdropColor(refractedUV: vec2<f32>) -> vec3<f32> {
  let refrDims = vec2<f32>(max(textureDimensions(RefractionScene, 0), vec2<u32>(1u, 1u)));
  let halfTexel = vec2<f32>(0.5, 0.5) / refrDims;
  let safeUV = clamp(refractedUV, max(vec2<f32>(0.001, 0.001), halfTexel), min(vec2<f32>(0.999, 0.999), vec2<f32>(1.0, 1.0) - halfTexel));
  return textureSampleLevel(RefractionScene, DisplacementSampler, select(vec2<f32>(0.5, 0.5), safeUV, refrDims.x > 1.5 && refrDims.y > 1.5), 0.0).rgb;
}
fn sampleOceanRefractionStage(fragPosition: vec4<f32>, fragLogDepth: f32, eyeDist: f32, worldNormal: vec3<f32>, deepWaterBody: vec3<f32>, bathyJerlov: f32) -> vec4<f32> {
  if (ocean.viewRow2.w <= 0.5 || ocean.refractionParams.x <= 0.5) { return vec4<f32>(deepWaterBody, 0.0); }
  let screenUV = clamp(fragPosition.xy / max(camera.viewportSize, vec2<f32>(1.0, 1.0)), vec2<f32>(0.001, 0.001), vec2<f32>(0.999, 0.999));
  //>>ifdef LOG_DEPTH
  let waterEyeZ = max((fragLogDepth - 1.0) + camera.logDepthNearFar.x, 1.0e-4);
  //>>else
  let waterEyeZ = 1.0 / max(fragPosition.w, 1.0e-7);
  //>>endif
  let raySlantPerEyeZ = clamp(eyeDist / max(waterEyeZ, 1.0e-3), 1.0, 4.0); let sliceNearFar = vec2<f32>(ocean.viewRow0.w, ocean.viewRow1.w);
  let sceneEyeZCenter = loadSceneEyeZAtUV(screenUV, camera.logDepthNearFar, sliceNearFar);
  if (sceneEyeZCenter < 0.0) { return vec4<f32>(deepWaterBody, 1.0); }
  if (sceneEyeZCenter <= waterEyeZ) { return vec4<f32>(deepWaterBody, 0.0); }
  let centerOpticalDepth = (sceneEyeZCenter - waterEyeZ) * raySlantPerEyeZ * jerlovExtinctionSigma(bathyJerlov).z;
  if (centerOpticalDepth > 4.6) { return vec4<f32>(deepWaterBody, 1.0); }
  let candidateUV = computeRefractedScreenUV(screenUV, vec2<f32>(-dot(ocean.viewRow0.xyz, worldNormal), -dot(ocean.viewRow1.xyz, worldNormal)), waterEyeZ, sceneEyeZCenter, eyeDist, raySlantPerEyeZ);
  let sceneEyeZCandidate = loadSceneEyeZAtUV(candidateUV, camera.logDepthNearFar, sliceNearFar);
  let useCandidate = sceneEyeZCandidate > waterEyeZ; let refractedUV = select(screenUV, candidateUV, useCandidate);
  let pxStep = vec2<f32>(2.0, 2.0) / max(camera.viewportSize, vec2<f32>(1.0, 1.0));
  let neighborVoid = loadSceneEyeZAtUV(refractedUV + vec2<f32>(pxStep.x, 0.0), camera.logDepthNearFar, sliceNearFar) < 0.0 || loadSceneEyeZAtUV(refractedUV - vec2<f32>(pxStep.x, 0.0), camera.logDepthNearFar, sliceNearFar) < 0.0 || loadSceneEyeZAtUV(refractedUV + vec2<f32>(0.0, pxStep.y), camera.logDepthNearFar, sliceNearFar) < 0.0 || loadSceneEyeZAtUV(refractedUV - vec2<f32>(0.0, pxStep.y), camera.logDepthNearFar, sliceNearFar) < 0.0;
  let safeUv = select(refractedUV, screenUV, neighborVoid);
  let safeEyeZ = select(select(sceneEyeZCenter, sceneEyeZCandidate, useCandidate), sceneEyeZCenter, neighborVoid);
  return vec4<f32>(deepWaterBody + (sampleRefractionBackdropColor(safeUv) - deepWaterBody) * evaluateBeerLambertTransmittance(bathyJerlov, (safeEyeZ - waterEyeZ) * raySlantPerEyeZ), 1.0);
}
//>>include "chunks/ocean/oceanReflections"
fn evaluateChromaticHessianCaustics(dNormalDx: vec3<f32>, dNormalDy: vec3<f32>, worldNormal: vec3<f32>, sunDir: vec3<f32>, upDir: vec3<f32>, bathyDepth: f32, bathyJerlov: f32, backdropMix: f32, cloudTransmittance: f32, eyeDist: f32) -> vec3<f32> {
  if (backdropMix <= 0.0 || bathyDepth <= 0.08 || bathyDepth >= 18.0) { return vec3<f32>(1.0, 1.0, 1.0); }
  let gate = smoothstep(0.02, 0.25, dot(upDir, sunDir)) * clamp(cloudTransmittance, 0.0, 1.0) * (1.0 - smoothstep(60.0, 280.0, eyeDist)) * smoothstep(0.08, 0.45, bathyDepth) * (1.0 - smoothstep(3.5, 13.0, bathyDepth)) * clamp(backdropMix, 0.0, 1.0);
  if (gate <= 1.0e-4) { return vec3<f32>(1.0, 1.0, 1.0); }
  // Suppress high-frequency 2x2 quad derivative spikes that create dark block speckles on capillary ripples.
  let gradMag = length(dNormalDx) + length(dNormalDy);
  let spikeExcess = max(gradMag - 0.25, 0.0);
  let quadSmooth = 1.0 / (1.0 + spikeExcess * 18.0);
  let divN = clamp((dNormalDx.x + dNormalDy.y + dNormalDx.y - dNormalDy.x) * 4.5 * quadSmooth, -0.65, 0.65);
  let detH = clamp((dNormalDx.x * dNormalDy.y - dNormalDx.y * dNormalDy.x) * 28.0 * quadSmooth * quadSmooth, -0.35, 0.35);
  let dispScale = vec3<f32>(0.2487, 0.2504, 0.2532) * (2.2 * clamp(bathyDepth * 0.24, 0.15, 1.6) / max(dot(worldNormal, sunDir), 0.32));
  let jac = max(vec3<f32>(1.0, 1.0, 1.0) - dispScale * divN + (dispScale * dispScale) * detH * 0.25, vec3<f32>(0.55, 0.55, 0.55));
  let focusBoost = clamp(vec3<f32>(1.0, 1.0, 1.0) / jac - vec3<f32>(1.0, 1.0, 1.0), vec3<f32>(-0.08, -0.08, -0.08), vec3<f32>(0.95, 0.95, 0.95));
  return max(vec3<f32>(1.0, 1.0, 1.0) + focusBoost * evaluateBeerLambertTransmittance(bathyJerlov, bathyDepth) * gate, vec3<f32>(0.82, 0.82, 0.82));
}
fn evaluateOceanCloudBeerTransmittance(opticalDepth: f32, absorption: f32, strength: f32, uniformTrans: f32) -> f32 {
  let beer = clamp(exp2(-max(opticalDepth, 0.0) * max(absorption, 0.0) * INV_LN2), 0.03, 1.0);
  return clamp((1.0 + (beer - 1.0) * clamp(strength, 0.0, 1.0)) * clamp(uniformTrans, 0.0, 1.0), 0.0, 1.0);
}
fn sampleOceanCloudTransmittance(posRelEye: vec3<f32>) -> f32 {
  let uniformTrans = select(1.0, clamp(oceanAtmo.cloudShadowParams.w, 0.0, 1.0), oceanAtmo.cloudShadowParams.w > 0.0);
  if (oceanAtmo.cloudShadowParams.x <= 0.5) { return uniformTrans; }
  let clip = oceanAtmo.cloudShadowMatrix * vec4<f32>(posRelEye, 1.0);
  let ndc = clip.xyz / max(abs(clip.w), 1.0e-6);
  let localUv = vec2<f32>(ndc.x * 0.5 + 0.5, 1.0 - (ndc.y * 0.5 + 0.5));
  let inside = localUv.x >= 0.0 && localUv.x <= 1.0 && localUv.y >= 0.0 && localUv.y <= 1.0;
  let mode = oceanAtmo.cloudShadowParams.x;
  let tileIdx = select(0.0, select(1.0, 2.0, mode >= 2.5 && mode < 3.5), mode >= 1.5 && mode < 3.5);
  let clampedUv = clamp(localUv, vec2<f32>(0.001, 0.001), vec2<f32>(0.999, 0.999));
  let atlasUv = select(localUv, vec2<f32>(clampedUv.x, (clampedUv.y + tileIdx) * (1.0 / 3.0)), mode >= 1.5);
  let borderFade = 1.0 - smoothstep(0.76, 0.98, max(abs(localUv.x * 2.0 - 1.0), abs(localUv.y * 2.0 - 1.0)));
  let activeSample = oceanAtmo.cloudShadowParams.x > 0.5 && inside;
  let tau = select(0.0, max(loadCloudShadowOpticalDepth(atlasUv), 0.0), activeSample);
  return evaluateOceanCloudBeerTransmittance(tau, oceanAtmo.cloudShadowParams.y, select(0.0, oceanAtmo.cloudShadowParams.z * borderFade, activeSample), uniformTrans);
}
fn loadCloudShadowOpticalDepth(atlasUv: vec2<f32>) -> f32 {
  let halfTex = vec2<f32>(0.5, 0.5) / vec2<f32>(max(textureDimensions(CloudShadowMap, 0), vec2<u32>(1u, 1u)));
  return textureSampleLevel(CloudShadowMap, DisplacementSampler, clamp(atlasUv, halfTex, vec2<f32>(1.0, 1.0) - halfTex), 0.0).r;
}

fn evaluateOceanWaterBodyOptics(shallowColor: vec3<f32>, deepColor: vec3<f32>, sunElev: f32, columnSlant: f32, bathyDepth: f32, bathyJerlov: f32, fresnel: f32, crestElevation: f32, fade: f32, altitudeHandover: f32) -> vec3<f32> {
  let sh = OceanHalf3(clamp(shallowColor, vec3<f32>(-24000.0), vec3<f32>(24000.0))); let dh = OceanHalf3(clamp(deepColor, vec3<f32>(-24000.0), vec3<f32>(24000.0)));
  let sunPosH = OceanHalf(clamp(max(sunElev, 0.0), 0.0, 1.0)); let dayGlowH = smoothstep(OceanHalf(-0.06), OceanHalf(0.24), OceanHalf(clamp(sunElev, -1.0, 1.0)));
  let deepSapphire = dh + OceanHalf3(OceanHalf(0.001), OceanHalf(0.010), OceanHalf(0.026)) * (OceanHalf(0.22) + OceanHalf(0.78) * sunPosH) * dayGlowH;
  let dClampH = OceanHalf(clamp(bathyDepth, 0.0, 200.0)); let reefMixH = (OceanHalf(1.0) - smoothstep(OceanHalf(0.3), OceanHalf(17.0), dClampH)) * OceanHalf(0.68) + (OceanHalf(1.0) - smoothstep(OceanHalf(6.0), OceanHalf(34.0), dClampH)) * OceanHalf(0.22);
  let shallowShelfMix = select(OceanHalf(0.0), clamp(reefMixH, OceanHalf(0.0), OceanHalf(0.76)) * clamp(OceanHalf(0.94) - OceanHalf(clamp(bathyJerlov, 0.0, 5.0)) * OceanHalf(0.065), OceanHalf(0.24), OceanHalf(0.94)), bathyDepth > 0.0);
  let shallowTurq = sh * OceanHalf3(OceanHalf(0.38), OceanHalf(1.12), OceanHalf(0.98)) + OceanHalf3(OceanHalf(0.004), OceanHalf(0.088), OceanHalf(0.092)) * sunPosH * dayGlowH;
  let baseBody = mix(deepSapphire, shallowTurq * (OceanHalf(0.52) + OceanHalf(0.48) * sunPosH), shallowShelfMix);
  let shallowShelfBoost = select(OceanHalf(1.0), OceanHalf(1.0) + (OceanHalf(1.0) - smoothstep(OceanHalf(3.0), OceanHalf(80.0), OceanHalf(clamp(bathyDepth, 0.0, 200.0)))) * (OceanHalf(0.86) - OceanHalf(clamp(bathyJerlov, 0.0, 5.0)) * OceanHalf(0.06)), bathyDepth > 0.0);
  let gordonScatter = sh * (OceanHalf(1.0) - exp(OceanHalf(-0.36) * OceanHalf(clamp(columnSlant, 1.0, 4.5)))) * (OceanHalf(0.36) + OceanHalf(0.64) * sunPosH) * (OceanHalf(1.0) - OceanHalf(clamp(fresnel, 0.0, 1.0))) * OceanHalf(0.36) * shallowShelfBoost;
  let crestToTroughTranslucency = mix(OceanHalf3(OceanHalf(-0.012), OceanHalf(-0.020), OceanHalf(-0.026)), OceanHalf3(OceanHalf(0.012), OceanHalf(0.13), OceanHalf(0.11)), OceanHalf(clamp(crestElevation, 0.0, 1.0))) * OceanHalf(clamp(fade * altitudeHandover, 0.0, 1.0));
  return vec3<f32>(baseBody + gordonScatter + crestToTroughTranslucency);
}

//>>include "chunks/ocean/oceanOpticsAndFoam"

fn composeOceanSurfaceAlpha(closeAlpha: f32, foam: f32, edgeAlpha: f32, backdropValid: bool) -> f32 {
  return select(clamp(closeAlpha + foam * 0.90, 0.16, 1.0) * edgeAlpha, edgeAlpha, backdropValid);
}

// The surface opacity of water whose depth is unknown or beyond the shelf.
// Clear water near the camera is looked through toward the captured scene
// behind it. Above the refraction-capture altitude no scene is captured
// (`refractionAvailability` below zero), and the open sea closes rather than
// blend toward whatever the frame holds behind the surface.
fn oceanOpenWaterAlpha(clearWaterAlpha: f32, refractionAvailability: f32) -> f32 {
  return select(clearWaterAlpha, 1.0, refractionAvailability < -0.5);
}
//>>ifdef OCEAN_ELLIPSOIDAL_CDLOD
//>>include "chunks/ocean/oceanCdlodVertex"
//>>endif

@vertex
fn vertexMain(@location(0) gridPos: vec2<f32>, @builtin(instance_index) instanceIdx: u32) -> VertexOutput {
  //>>ifdef OCEAN_ELLIPSOIDAL_CDLOD
  return evaluateCdlodVertex(gridPos, instanceIdx);
  //>>else
  let _unusedInst = instanceIdx;
  var out: VertexOutput;
  let e0 = gridPos.x * ocean.patchExtent; let n0 = gridPos.y * ocean.patchExtent;
  let planarDist = length(vec2<f32>(e0, n0));
  let detailFade = 1.0 - smoothstep(180.0, 2200.0, planarDist);
  let vertexSpacingM = (0.35 + 1.30 * max(abs(gridPos.x), abs(gridPos.y))) * (2.0 * ocean.patchExtent / 200.0);
  let uv = cascadeZeroUv(vec2<f32>(e0, n0));
  let disp = sampleMultiBandDisp(uv, detailFade, vertexSpacingM);
  let fadeLin = clamp((planarDist - ocean.waveFadeNear) / max(ocean.waveFadeFar - ocean.waveFadeNear, 1.0), 0.0, 1.0);
  let patchEdgeWindow = computePatchEdgeWindow(e0, n0, ocean.patchExtent);
  let amp = pow(1.0 - fadeLin, 5.0) * patchEdgeWindow;
  let drop = -(e0 * e0 + n0 * n0) * 0.5 * ocean.invRadius;
  var highDiff = ocean.anchorHigh - camera.encodedCameraHigh;
  if (length(highDiff) == 0.0) { highDiff = vec3<f32>(0.0); }
  let lowDiff = ocean.anchorLow - camera.encodedCameraLow;
  let basePosPreDisp = highDiff + lowDiff + ocean.east * e0 + ocean.north * n0 + ocean.up * drop;
  let vWindRaw = vec2<f32>(ocean._p0, ocean._p1);
  let vWindUnit = select(vec2<f32>(1.0, 0.0), normalize(vWindRaw), dot(vWindRaw, vWindRaw) > 1.0e-6);
  let vClip = sampleOceanToroidalClipmap(basePosPreDisp);
  let vShore = evaluateDecimaShorelineVertexOffset(vClip, e0, n0, vWindUnit, ocean.vesselWakeParams.z);
  let effAmp = amp * vShore.w;
  let e = e0 + disp.x * effAmp + vShore.x * amp; let n = n0 + disp.z * effAmp + vShore.y * amp;
  let basePosRelEye = highDiff + lowDiff + ocean.east * e + ocean.north * n + ocean.up * drop;
  let wakeRaw = evaluateVesselWakes(basePosRelEye, detailFade);
  let sweVertex = sampleCoastalSweSurface(e0, n0);
  let wakeVertex = vec2<f32>(wakeRaw.x + sweVertex.x, wakeRaw.y);
  let up = disp.y * effAmp + (vShore.z + wakeVertex.x) * amp + drop;
  let posRelEye = highDiff + lowDiff + ocean.east * e + ocean.north * n + ocean.up * up;
  out.position = camera.mvpRelativeToEye * vec4<f32>(posRelEye, 1.0);
  out.uv = uv; out.posRelEye = posRelEye; out.fade = amp; out.v_disp = disp;
  //>>ifdef LOG_DEPTH
  out.v_logDepth = csm_vertexLogDepth(out.position, camera.logDepthNearFar.x);
  out.position = csm_updatePositionDepth(out.position);
  //>>endif
  return out;
  //>>endif
}

struct OceanShadedFragment { color: vec4<f32>, normalRoughness: vec4<f32> };
struct FragOutput { @location(0) color: vec4<f32>, @builtin(frag_depth) depth: f32 };
struct FragOutputMrt { @location(0) color: vec4<f32>, @location(1) normalRoughness: vec4<f32>, @builtin(frag_depth) depth: f32 };
struct FragOutputEarlyZ { @location(0) color: vec4<f32> };
struct FragOutputMrtEarlyZ { @location(0) color: vec4<f32>, @location(1) normalRoughness: vec4<f32> };
fn evaluateOceanWeatherMacro(posRelEye: vec3<f32>, surfEast: vec3<f32>, surfNorth: vec3<f32>, windDir: vec2<f32>, chopFactor: f32, simTime: f32, rainDamp: f32) -> vec4<f32> {
  if (chopFactor <= 1.0e-4) { return vec4<f32>(0.0, 1.0, 1.0, 0.0); }
  let camMod = (camera.encodedCameraHigh - floor(camera.encodedCameraHigh * 0.00006103515625) * 16384.0) + camera.encodedCameraLow + posRelEye;
  let pEN = vec2<f32>(dot(camMod, surfEast), dot(camMod, surfNorth));
  let downM = dot(pEN, windDir) - simTime * 3.4; let crossM = dot(pEN, vec2<f32>(-windDir.y, windDir.x));
  let g1 = sin(downM * 0.0037 + sin(crossM * 0.0061) * 1.35) * cos(crossM * 0.0089 - downM * 0.0019);
  let g2 = sin(downM * 0.0083 - crossM * 0.0147 + 1.7) * cos(downM * 0.0051 + crossM * 0.0113 - 0.8);
  let catspaw = clamp(g1 * 0.58 + g2 * 0.34 + sin(downM * 0.0191 + crossM * 0.0273 - simTime * 0.22) * 0.16, -1.0, 1.0);
  let grp = sin(downM * 0.0029 + crossM * 0.0017 - simTime * 0.14) * 0.62 + cos(downM * 0.0067 - crossM * 0.0041 + 0.9) * 0.38;
  let swellGroup = clamp(1.0 + 0.32 * min(chopFactor, 1.15) * grp, 0.66, 1.36);
  let langmuir = 0.5 + 0.5 * cos(crossM * 0.068 + sin(downM * 0.013) * 1.8);
  let whitecapGate = clamp((0.14 + 1.28 * smoothstep(-0.28, 0.52, catspaw) * (0.45 + 0.55 * langmuir)) * swellGroup * rainDamp, 0.06, 1.75);
  let meso = sin(pEN.x * 0.0013 + pEN.y * 0.0009) * cos(pEN.y * 0.0016 - pEN.x * 0.0011);
  return vec4<f32>(catspaw * 0.095 * chopFactor, swellGroup, whitecapGate, meso * 0.20 * min(chopFactor, 1.0));
}
fn evaluateOceanMacroAo(dispY: f32, slopeVar: f32, worldNormal: vec3<f32>, sunDir: vec3<f32>, swellGroup: f32, chopFactor: f32, aoGain: f32, fade: f32) -> vec2<f32> {
  let w = clamp(chopFactor * aoGain * fade, 0.0, 1.25);
  if (w <= 1.0e-4) { return vec2<f32>(1.0, 1.0); }
  let troughNorm = clamp(-dispY / max(0.32 + 0.75 * chopFactor, 0.25), 0.0, 1.5);
  let skyAo = clamp(1.0 - (0.38 * troughNorm + 0.22 * clamp(sqrt(max(slopeVar, 0.0)), 0.0, 1.2)) * swellGroup * w, 0.35, 1.0);
  let sunShadow = clamp(1.0 - 0.32 * (1.0 - smoothstep(-0.22, 0.24, dot(worldNormal, sunDir) + 0.18 * dispY)) * w, 0.58, 1.0);
  return vec2<f32>(skyAo, sunShadow);
}
fn fresnelDielectric(cosI: f32, eta: f32) -> f32 {
  let c = clamp(cosI, 0.0, 1.0); let sin2T = (1.0 - c * c) / (eta * eta);
  if (sin2T >= 1.0) { return 1.0; }
  let cosT = sqrt(max(0.0, 1.0 - sin2T));
  let rS = (c - eta * cosT) / max(c + eta * cosT, 1.0e-5); let rP = (eta * c - cosT) / max(eta * c + cosT, 1.0e-5);
  return clamp(0.5 * (rS * rS + rP * rP), 0.0, 1.0);
}
fn assembleOceanWorldNormal(slopeSample: vec4<f32>, dispCenter: vec4<f32>, detailFade: f32, detailScale: f32, fade: f32, east: vec3<f32>, north: vec3<f32>, up: vec3<f32>) -> vec3<f32> {
  let cascadeRippleE = dispCenter.x * 0.08 * detailFade; let cascadeRippleN = dispCenter.z * 0.08 * detailFade;
  let nLocal = normalize(vec3<f32>(-(slopeSample.x + cascadeRippleE) * detailScale * fade, -(slopeSample.y + cascadeRippleN) * detailScale * fade, 1.0));
  return normalize(east * nLocal.x + north * nLocal.y + up * nLocal.z);
}
fn composeOceanFragmentFoam(persistentFoam: f32, dispCenter: vec4<f32>, wakeFoam: f32, foamStrength: f32, cascadeFoamLace: f32, fade: f32, altitudeHandover: f32) -> f32 {
  let combinedJacobianFoam = max(persistentFoam, dispCenter.w);
  return clamp(combinedJacobianFoam * foamStrength * cascadeFoamLace + wakeFoam, 0.0, 1.0) * fade * altitudeHandover;
}
fn sampleUnderwaterGodRays(fragPosition: vec4<f32>) -> vec3<f32> {
  if (ocean.refractionParams.z <= 0.05) { return vec3<f32>(0.0, 0.0, 0.0); }
  let halfTex = vec2<f32>(0.5, 0.5) / vec2<f32>(max(textureDimensions(UnderwaterGodRays, 0), vec2<u32>(1u, 1u)));
  return textureSampleLevel(UnderwaterGodRays, DisplacementSampler, clamp(fragPosition.xy / max(camera.viewportSize, vec2<f32>(1.0, 1.0)), halfTex, vec2<f32>(1.0, 1.0) - halfTex), 0.0).xyz;
}
fn evaluateSubmergedSnellsWindowCeiling(viewDir: vec3<f32>, worldNormal: vec3<f32>, surfEast: vec3<f32>, surfNorth: vec3<f32>, upDir: vec3<f32>, sunDir: vec3<f32>, zenithSky: vec3<f32>, dayWeight: f32, cloudTransmittance: f32, eyeDist: f32, bathyJerlov: f32, backdropRgb: vec3<f32>, backdropValidWeight: f32, edgeAlpha: f32, godRayRgb: vec3<f32>) -> vec4<f32> {
  let incidentUp = normalize(-viewDir); let waterNormal = normalize(-worldNormal);
  let cosThetaI = clamp(-dot(incidentUp, waterNormal), 0.0, 1.0); let sin2ThetaI = max(0.0, 1.0 - cosThetaI * cosThetaI); let etaWaterToAir = 1.333;
  let sin2R = 1.331 * 1.331 * sin2ThetaI; let sin2G = etaWaterToAir * etaWaterToAir * sin2ThetaI; let sin2B = 1.337 * 1.337 * sin2ThetaI;
  let insideCone = sin2G < (1.0 - 1.0e-6); let cosThetaT = sqrt(max(0.0, 1.0 - sin2G));
  let rS = (etaWaterToAir * cosThetaI - cosThetaT) / max(etaWaterToAir * cosThetaI + cosThetaT, 1.0e-5);
  let rP = (cosThetaI - etaWaterToAir * cosThetaT) / max(cosThetaI + etaWaterToAir * cosThetaT, 1.0e-5);
  let rSubmerged = select(1.0, clamp(0.5 * (rS * rS + rP * rP), 0.0, 1.0), insideCone); let snellWindowMask = clamp((1.0 - rSubmerged) * select(0.0, 1.0, insideCone), 0.0, 1.0);
  let rimDispersion = vec3<f32>(smoothstep(0.82, 0.995, sin2R) * (1.0 - smoothstep(0.995, 1.015, sin2R)), smoothstep(0.82, 0.995, sin2G) * (1.0 - smoothstep(0.995, 1.015, sin2G)), smoothstep(0.82, 0.995, sin2B) * (1.0 - smoothstep(0.995, 1.015, sin2B)));
  let refrRaw = incidentUp * etaWaterToAir + waterNormal * (etaWaterToAir * cosThetaI - cosThetaT);
  let refrSkyDir = select(upDir, normalize(refrRaw), insideCone && dot(refrRaw, refrRaw) > 1.0e-8);
  let octSky = sampleOceanOctSkyProbe(refrSkyDir, surfEast, surfNorth, upDir); let cloudT = clamp(cloudTransmittance, 0.0, 1.0);
  let domeBase = zenithSky * vec3<f32>(0.52 + 0.48 * sqrt(max(0.0, 1.0 - sin2R)), 0.52 + 0.48 * sqrt(max(0.0, 1.0 - sin2G)), 0.52 + 0.48 * sqrt(max(0.0, 1.0 - sin2B)));
  let domeSky = domeBase + (octSky.xyz - domeBase * clamp(clamp(dot(refrSkyDir, upDir), 0.0, 1.0) * 0.5 + 0.5, 0.25, 1.0)) * octSky.w;
  let sunLobe = pow(max(dot(refrSkyDir, sunDir), 0.0), 96.0) * (0.35 + 1.65 * dayWeight) * cloudT;
  let moonDirN = select(upDir, normalize(ocean.moonDirection), dot(ocean.moonDirection, ocean.moonDirection) > 1.0e-6);
  let moonLobe = pow(max(dot(refrSkyDir, moonDirN), 0.0), 64.0) * (1.0 - dayWeight) * clamp(ocean.celestialMoonPhase, 0.0, 1.0) * 0.28 * cloudT;
  let refractedSky = domeSky * (0.24 + 0.76 * cloudT) + vec3<f32>(1.0, 0.96, 0.86) * sunLobe + vec3<f32>(0.78, 0.86, 1.0) * moonLobe + rimDispersion * vec3<f32>(0.34, 0.26, 0.48) * (0.20 + 0.80 * dayWeight) * cloudT;
  let downAlign = clamp(-dot(normalize(incidentUp - waterNormal * (2.0 * dot(incidentUp, waterNormal))), upDir), 0.0, 1.0);
  let waterColumn = (ocean.deepColor + (ocean.shallowColor - ocean.deepColor) * clamp(0.22 + 0.56 * downAlign, 0.0, 1.0)) * (0.18 + 0.82 * dayWeight * (0.30 + 0.70 * cloudT));
  let seabedUpwell = backdropRgb * (0.35 + 0.65 * downAlign) * (0.28 + 0.72 * cloudT);
  let tirUndersea = waterColumn + (seabedUpwell - waterColumn) * clamp(backdropValidWeight * 0.78, 0.0, 1.0);
  let ceilingSurface = tirUndersea + (refractedSky - tirUndersea) * snellWindowMask;
  let beerLambert = evaluateBeerLambertTransmittance(bathyJerlov, min(max(eyeDist, 0.0), 140.0));
  let inscatter = (ocean.deepColor * 0.45 + ocean.shallowColor * 0.55) * (0.16 + 0.84 * dayWeight * (0.28 + 0.72 * cloudT));
  let baseAlpha = 0.72 + 0.26 * rSubmerged + 0.12 * (1.0 - beerLambert.y);
  return vec4<f32>(ceilingSurface * beerLambert + inscatter * (vec3<f32>(1.0, 1.0, 1.0) - beerLambert) + godRayRgb, clamp((baseAlpha + (1.0 - baseAlpha) * clamp(backdropValidWeight, 0.0, 1.0)) * clamp(edgeAlpha, 0.0, 1.0), 0.0, 1.0));
}
//>>include "chunks/ocean/oceanSubmergedCeiling"

fn evaluateFlightAltitudeEnvReflection(baseColor: vec3<f32>, octSkyProbe: vec4<f32>, fallbackSky: vec3<f32>, fresnel: f32, macroAoX: f32, eyeDist: f32) -> vec3<f32> {
  if (octSkyProbe.w <= 0.0) { return baseColor; } return max(baseColor + (octSkyProbe.xyz - fallbackSky) * (fresnel * octSkyProbe.w * macroAoX * (1.0 + 0.35 * smoothstep(700.0, 10000.0, eyeDist))), vec3<f32>(0.0)); }

fn shadeOceanFragment(input: VertexOutput) -> OceanShadedFragment {
  var shaded: OceanShadedFragment; shaded.color = vec4<f32>(0.0); shaded.normalRoughness = vec4<f32>(0.0, 0.0, 1.0, 0.90); _ = OVR_REVERSE_Z;
  //>>ifdef OCEAN_ELLIPSOIDAL_CDLOD
  let camW = camera.encodedCameraHigh + camera.encodedCameraLow;
  let camScaledLen = max(length(camW * vec3<f32>(1.0 / 6378137.0, 1.0 / 6378137.0, 1.0 / 6356752.314245179)), 1.0e-6);
  let camAltCdlodM = max(0.0, length(camW) * (1.0 - 1.0 / camScaledLen)); let camAltInBand = camAltCdlodM < 14000.0 && oceanAtmo.hdrControl.y < 0.999;
  //>>else
  let camAltInBand = oceanAtmo.hdrControl.y < 0.999;
  //>>endif
  if (camAltInBand) {
  let cameraSubmerged = ocean.refractionParams.z > 0.05 || ocean.refractionParams.z < -0.5;
  if (cameraSubmerged) { shaded = shadeSubmergedOceanCeiling(input); } else {
  let eyeDist = length(input.posRelEye); let detailFade = 1.0 - smoothstep(180.0, 2200.0, eyeDist);
  let altitudeHandover = 1.0 - smoothstep(3000.0, 12000.0, eyeDist);
  var toroidalClip = sampleOceanToroidalClipmap(input.posRelEye);
  let dryEarlyOut = toroidalClip.covered && toroidalClip.hydro.r <= 0.468;
  var persistentFoam = 0.0; var foamFreshness = 1.0;
  if (!dryEarlyOut && ocean.foamStrength > 0.0 && altitudeHandover > 1.0e-3) {
    //>>ifdef OCEAN_ELLIPSOIDAL_CDLOD
    persistentFoam = samplePersistentFoamCdlod(input.uv, detailFade);
    //>>else
    persistentFoam = samplePersistentFoam(input.uv, detailFade);
    //>>endif
    foamFreshness = clamp(textureSampleLevel(FoamMap, DisplacementSampler, input.uv, 0, 0.0).w, 0.0, 1.0);
  }
  //>>ifdef OCEAN_ELLIPSOIDAL_CDLOD
  let surfEast = normalize(input.localEast); let surfNorth = normalize(input.localNorth); let surfUp = normalize(input.localUp);
  let hullFoamGate = clamp(input.hullMask, 0.0, 1.0); let poleSlopeGate = smoothstep(0.0, 0.06, sqrt(max(1.0 - surfUp.z * surfUp.z, 0.0)));
  let rawSlopeSample0 = sampleMultiCascadeSlopeCdlod(input.uv, max(detailFade, 0.38 * (1.0 - smoothstep(1400.0, 4200.0, eyeDist))));
  let rawSlopeSample = vec4<f32>(rawSlopeSample0.x * poleSlopeGate, rawSlopeSample0.y * poleSlopeGate, rawSlopeSample0.z * poleSlopeGate, rawSlopeSample0.w);
  var dispCenter = input.v_disp; var d0Pack = vec2<u32>(0u, 0u); if (!dryEarlyOut && eyeDist < 1800.0) { let d0F = textureSampleLevel(Displacement, DisplacementSampler, input.uv, 0, computeCascadeMipLevel(max(eyeDist * 0.0018, 0.20), resolvedCascadeLengths().x)); d0Pack = vec2<u32>(pack2x16float(d0F.xy), pack2x16float(d0F.zw)); dispCenter = sampleMultiBandDispCdlodDetail(input.uv, detailFade, max(eyeDist * 0.0018, 0.20), d0F); }
  //>>else
  let surfEast = ocean.east; let surfNorth = ocean.north; let surfUp = ocean.up; let hullFoamGate = 1.0;
  let rawSlopeSample = sampleMultiCascadeSlope(input.uv, detailFade);
  let dispCenter = input.v_disp;
  //>>endif
  let slopeSample = applyMarangoniCapillaryDamping(rawSlopeSample, persistentFoam, detailFade);
  let windDirEN = vec2<f32>(ocean._p0, ocean._p1); let windVecLen = length(windDirEN);
  let chopFactor = clamp(windVecLen - 1.0, 0.0, 1.5) * altitudeHandover;
  let macroChop = clamp(windVecLen - 1.0, 0.0, 1.5) * (1.0 - smoothstep(18000.0, 55000.0, eyeDist));
  let windUnitEN = select(vec2<f32>(1.0, 0.0), windDirEN / max(windVecLen, 1.0e-5), windVecLen > 1.0e-5);
  let rawRainSlot = oceanAtmo.celestialStarAndRain.z; let aoSlotBlocks = floor(max(rawRainSlot, 0.0) * 0.25);
  let aoGain = select(select(1.0, 0.0, rawRainSlot < 0.0), aoSlotBlocks * 0.01, rawRainSlot >= 2.0);
  let rainDamp = select(1.0, clamp(abs(rawRainSlot) - select(0.0, aoSlotBlocks * 4.0, rawRainSlot >= 2.0), 0.25, 1.0), abs(rawRainSlot) > 1.0e-4);
  let macroState = evaluateOceanWeatherMacro(input.posRelEye, surfEast, surfNorth, windUnitEN, macroChop, ocean.vesselWakeParams.z, rainDamp);
  let relShoreOrigin = input.posRelEye - ((ocean.anchorHigh - camera.encodedCameraHigh) + (ocean.anchorLow - camera.encodedCameraLow));
  let shoreEastM = dot(relShoreOrigin, surfEast); let shoreNorthM = dot(relShoreOrigin, surfNorth);
  if (!dryEarlyOut && eyeDist < 9500.0) { toroidalClip.shoreDistMeters = sampleOceanShelfDistanceMeters(input.posRelEye, toroidalClip, eyeDist); }
  let basinFetch = select(0.0, evaluateOceanBasinFetchScale(toroidalClip), !dryEarlyOut);
  var shoreNormalEN = -windUnitEN; if (!dryEarlyOut && toroidalClip.covered && eyeDist < 9500.0) { shoreNormalEN = sampleOceanShoreNormalEN(toroidalClip, -windUnitEN); }
  let isInlandLake = toroidalClip.covered && toroidalClip.waterTypeCode >= 2u && toroidalClip.waterTypeCode <= 8u;
  let isRiverChannel = toroidalClip.covered && toroidalClip.waterTypeCode == 9u;
  let flowActive = !dryEarlyOut && surfaceFlowBuffer.header0.x > 0.5 && eyeDist < 6500.0;
  let flowFade = 1.0 - smoothstep(4500.0, 6500.0, eyeDist);
  var spatialFlow = vec4<f32>(0.0); if (flowActive) { spatialFlow = sampleSurfaceFlowClipmap(input.posRelEye); }
  let flowScale = select(surfaceFlowBuffer.header3.y, surfaceFlowBuffer.header3.z, isRiverChannel) * flowFade;
  let flowCurrentEN = select(vec2<f32>(0.0), spatialFlow.xy * flowScale, flowActive);
  let flowShear = select(0.0, clamp(spatialFlow.w * flowScale, 0.0, 1.0), flowActive);
  let coastalShiftM = select(0.0, spatialFlow.z * surfaceFlowBuffer.header3.w * flowFade, flowActive && !isInlandLake && !isRiverChannel);
  var effectiveBathyDepth = 0.0; if (!dryEarlyOut) { effectiveBathyDepth = max(0.0, evaluateOceanCoastalDepthMeters(toroidalClip, ocean.bathymetry.x) + coastalShiftM); }
  var bathySurf = vec4<f32>(0.0); if (!dryEarlyOut && eyeDist < 4500.0 && effectiveBathyDepth > 0.02 && effectiveBathyDepth < 80.0 && chopFactor > 1.0e-4) { bathySurf = evaluateBathymetricSurfAndSwash(effectiveBathyDepth, shoreEastM, shoreNorthM, windUnitEN, chopFactor * basinFetch, ocean.vesselWakeParams.z, detailFade); }
  let nearDetailActive = !dryEarlyOut && eyeDist < 1200.0;
  var decimaSurfBase = vec4<f32>(0.0); if (!dryEarlyOut && toroidalClip.covered && eyeDist < 9500.0) { decimaSurfBase = evaluateDecimaShorelineSurfFragment(toroidalClip, shoreNormalEN, shoreEastM, shoreNorthM, chopFactor, ocean.vesselWakeParams.z, eyeDist, detailFade, 1.0); }
  var wakeScroll = vec4<f32>(0.0);
  if (nearDetailActive) { wakeScroll = sampleWakeScrollField(relShoreOrigin, surfEast, surfNorth, detailFade); }
  var activeSlope = vec4<f32>(slopeSample.x + wakeScroll.z * 0.25, slopeSample.y + wakeScroll.w * 0.25, slopeSample.z, slopeSample.w);
  let uvDx = dpdx(input.uv); let uvDy = dpdy(input.uv);
  let deTileUvFp = max(length(uvDx), length(uvDy));
  let deTileBase = max(clamp(macroChop, 0.0, 1.0), 0.45);
  let deTileMix1 = deTileBase * smoothstep(500.0, 1400.0, eyeDist) * (1.0 - smoothstep(6500.0, 11500.0, eyeDist)) * 0.48;
  let deTileMix2 = deTileBase * smoothstep(720.0, 2100.0, eyeDist) * (1.0 - smoothstep(18000.0, 30000.0, eyeDist)) * (1.0 - smoothstep(0.85, 1.55, deTileUvFp)) * 0.44;
  let dtSlope = evaluateOceanDeTileSlope(input.uv, uvDx, uvDy, activeSlope, slopeSample.z, deTileMix1, deTileMix2, dryEarlyOut);
  let dtSx = dtSlope.x; let dtSy = dtSlope.y; let dtVar = dtSlope.z;
  if (!dryEarlyOut && deTileMix1 > 1.0e-3) {
    if (ocean.foamStrength > 0.0 && altitudeHandover > 1.0e-3) {
      let uvRotF = vec2<f32>(input.uv.x * 0.58151 - input.uv.y * 0.44460 + 0.371, input.uv.x * 0.44460 + input.uv.y * 0.58151 - 0.219);
      persistentFoam = mix(persistentFoam, textureSampleLevel(FoamMap, DisplacementSampler, uvRotF, 0, 0.0).x, deTileMix1);
    }
  }
  var riverWave = 0.0; var riverRipple = vec2<f32>(0.0);
  if (isRiverChannel && detailFade > 1.0e-3) {
    let riverSpeed = select(0.65, clamp(length(flowCurrentEN), 0.35, 3.8), flowActive && dot(flowCurrentEN, flowCurrentEN) > 1.0e-4);
    let riverDirEN = select(vec2<f32>(-shoreNormalEN.y, shoreNormalEN.x), normalize(flowCurrentEN), flowActive && dot(flowCurrentEN, flowCurrentEN) > 1.0e-4);
    let riverAlong = dot(vec2<f32>(shoreEastM, shoreNorthM), riverDirEN); let riverCross = dot(vec2<f32>(shoreEastM, shoreNorthM), vec2<f32>(-riverDirEN.y, riverDirEN.x));
    riverWave = sin(riverAlong * 1.45 - ocean.vesselWakeParams.z * (2.6 * riverSpeed) + sin(riverCross * 0.65) * 1.4) + 0.45 * sin(riverAlong * 3.1 - ocean.vesselWakeParams.z * (4.1 * riverSpeed) - riverCross * 1.2);
    riverRipple = riverDirEN * (riverWave * 0.048 * (0.75 + 0.55 * flowShear) * detailFade);
  }
  let slopeFetchGain = mix(0.24, 1.0, basinFetch);
  let sx = (dtSx * slopeFetchGain) * macroState.y * rainDamp - windUnitEN.x * bathySurf.y - shoreNormalEN.x * decimaSurfBase.y + riverRipple.x;
  let sy = (dtSy * slopeFetchGain) * macroState.y * rainDamp - windUnitEN.y * bathySurf.y - shoreNormalEN.y * decimaSurfBase.y + riverRipple.y;
  let subV = dtVar * (macroState.y * macroState.y * slopeFetchGain * slopeFetchGain);
  if (chopFactor > 1.0e-4) { persistentFoam = clamp(persistentFoam * macroState.z, 0.0, 1.0); }
  let capDamp = 1.0 - 0.55 * clamp(persistentFoam, 0.0, 1.0) * clamp(detailFade, 0.0, 1.0);
  let capPlaneM = (input.uv - ocean.uvOffset) * max(ocean.patchL, 1.0);
  let capPxFootprintM = max(length(dpdx(capPlaneM)), length(dpdy(capPlaneM)));
  var capRes = vec3<f32>(0.0); if (!dryEarlyOut && detailFade > 1.0e-3) { capRes = evaluateCapillaryDispersionSlope(capPlaneM, ocean.vesselWakeParams.z, detailFade, capDamp * rainDamp * slopeFetchGain, capPxFootprintM); }
  let opposingCurrent = clamp(-dot(flowCurrentEN, windUnitEN), 0.0, 2.5);
  let ripSlopeGain = 1.0 + opposingCurrent * 0.22 + flowShear * 0.12;
  let sxComb = (sx + capRes.x) * ripSlopeGain; let syComb = (sy + capRes.y) * ripSlopeGain;
  let leanVariance = max(0.0, (subV + capRes.z) * (ripSlopeGain * ripSlopeGain));
  activeSlope = vec4<f32>(sxComb, syComb, sxComb * sxComb + syComb * syComb + leanVariance, slopeSample.w * macroState.z);
  let aerialFilter = 1.0 - 0.12 * smoothstep(2000.0, 8500.0, eyeDist);
  let dampedDisp = vec4<f32>(dispCenter.x * capDamp, dispCenter.y * macroState.y, dispCenter.z * capDamp, dispCenter.w * macroState.z);
  let rainRoughBoost = clamp(oceanAtmo.celestialStarAndRain.w, 0.0, 0.08);
  let worldNormal = applyOceanStormRainNormal(assembleOceanWorldNormal(activeSlope, dampedDisp, detailFade, ocean.detailScale * aerialFilter, input.fade, surfEast, surfNorth, surfUp), surfEast, surfNorth, shoreEastM, shoreNorthM, ocean.vesselWakeParams.z, rainRoughBoost, eyeDist);
  let dNormalDx = dpdx(worldNormal); let dNormalDy = dpdy(worldNormal);
  let dSlopeDx = clamp(dpdx(vec2<f32>(sxComb, syComb)), vec2<f32>(-1.5), vec2<f32>(1.5));
  let dSlopeDy = clamp(dpdy(vec2<f32>(sxComb, syComb)), vec2<f32>(-1.5), vec2<f32>(1.5));
  let dSlopePack = vec2<u32>(pack2x16float(dSlopeDx), pack2x16float(dSlopeDy));
  if (dryEarlyOut) { return shaded; }
  let unresolvedFineVar = (1.0 - detailFade) * clamp(0.014 + 0.028 * chopFactor, 0.014, 0.048);
  let subpixelVariance = clamp(leanVariance * input.fade + unresolvedFineVar + (1.0 - aerialFilter) * clamp(activeSlope.x * activeSlope.x + activeSlope.y * activeSlope.y, 0.0, 0.18) + macroState.x * 0.08 + 0.5 * (dot(dNormalDx, dNormalDx) + dot(dNormalDy, dNormalDy)), 0.0, 1.0);
  let covExtraPack = pack2x16float(vec2<f32>(clamp(windVecLen, 0.0, 1.0), unresolvedFineVar + (1.0 - aerialFilter) * clamp(activeSlope.x * activeSlope.x + activeSlope.y * activeSlope.y, 0.0, 0.18) + macroState.x * 0.08));
  let viewDir = normalize(-input.posRelEye); let rawNdotV = dot(worldNormal, viewDir); let nDotV = max(rawNdotV, 0.0);
  let rawFresnel = fresnelDielectric(nDotV, 1.333333);
  let fresnel = evaluateGrazingMaskedFresnel(rawFresnel, clamp(0.06 + rainRoughBoost + macroState.x + sqrt(max(subpixelVariance, 0.0)), 0.01, 1.0));
  //>>ifdef OCEAN_ELLIPSOIDAL_CDLOD
  var upDir: vec3<f32>; upDir = normalize(surfUp);
  //>>else
  let upDir = normalize(ocean.up);
  //>>endif
  let sunDir = normalize(ocean.sunDirection); let sunElev = dot(upDir, sunDir);
  let dayWeight = smoothstep(-0.08, 0.20, sunElev); let goldenWeight = smoothstep(-0.08, 0.08, sunElev) * (1.0 - smoothstep(0.14, 0.42, sunElev));
  let twilightWeight = smoothstep(-0.22, -0.02, sunElev) * (1.0 - smoothstep(0.02, 0.20, sunElev));
  let linearHdrOcean = oceanAtmo.hdrControl.x > 0.5;
  let zenithSkyRaw = mix(vec3<f32>(0.015, 0.032, 0.078), vec3<f32>(0.16, 0.44, 0.88), dayWeight) + vec3<f32>(0.28, 0.14, 0.06) * twilightWeight;
  let horizonSkyRaw = mix(vec3<f32>(0.026, 0.048, 0.105), vec3<f32>(0.56, 0.80, 0.98), dayWeight) + vec3<f32>(0.58, 0.26, 0.06) * goldenWeight + vec3<f32>(0.42, 0.18, 0.10) * twilightWeight;
  let zenithSky = select(zenithSkyRaw, srgbToLinOcean(zenithSkyRaw), linearHdrOcean);
  let horizonSky = select(horizonSkyRaw, srgbToLinOcean(horizonSkyRaw), linearHdrOcean);
  let reflectDir = reflect(-viewDir, worldNormal); let skyUp = clamp(dot(reflectDir, upDir), 0.0, 1.0);
  let refractedViewDir = refract(-viewDir, worldNormal, 0.75); let refractedCos = max(-dot(refractedViewDir, upDir), 0.12);
  let columnSlant = clamp(1.0 / refractedCos, 1.0, 4.5); let bathyDepth = effectiveBathyDepth; let bathyJerlov = clamp(ocean.bathymetry.y, 0.0, 9.0);
  let cloudTransmittance = mix(1.0, sampleOceanCloudTransmittance(input.posRelEye), smoothstep(0.0, 0.08, sunElev));
  let vDotNegL = max(dot(viewDir, -sunDir), 0.0) * cloudTransmittance; let broadForward = max(0.0, dot(sunDir, -viewDir) + 0.3);
  let nearSssFade = 1.0 - smoothstep(320.0, 1400.0, eyeDist);
  let crestElevation = clamp(max(dispCenter.y, 0.0) * 0.92, 0.0, 1.85) * (0.35 + 0.65 * cloudTransmittance) * nearSssFade * basinFetch * (1.0 - 0.85 * deTileMix1);
  let shallowTintMeso = ocean.shallowColor * (1.0 + macroState.w); let deepColorMeso = ocean.deepColor * (1.0 - 0.5 * macroState.w);
  var deepWaterBody = evaluateOceanWaterBodyOptics(shallowTintMeso, deepColorMeso, sunElev, columnSlant, bathyDepth, bathyJerlov, fresnel, crestElevation * macroState.y * aerialFilter, input.fade, altitudeHandover) * mix(0.42, 1.0, cloudTransmittance);
  // Strictly coast-gated carbonate-sand / coral-reef shelf optics (organic warped dropoff).
  // Use geometric sea-plane elevation (dot(upDir, viewDir)) instead of perturbed wave nDotV
  // so sea-level oblique waves never flash bright mint bands on wave fronts vs. navy troughs.
  let geoNdotV = max(dot(upDir, viewDir), 0.0);
  let hasExplicitShallowBathy = toroidalClip.covered && toroidalClip.depthMeters > 0.01 && toroidalClip.depthMeters < 10.0;
  deepWaterBody = evaluateOceanRefractionOnlyReefTint(deepWaterBody, toroidalClip, shoreEastM, shoreNorthM, bathyDepth, columnSlant, geoNdotV, dayWeight, cloudTransmittance, linearHdrOcean, hasExplicitShallowBathy);
  //>>ifdef LOG_DEPTH
  let fragLogDepth = input.v_logDepth;
  //>>else
  let fragLogDepth = 0.0;
  //>>endif
  let skipDeepRefraction = ocean.refractionParams.y >= 0.5 && (eyeDist > 520.0 || (toroidalClip.covered && (effectiveBathyDepth >= 16.0 || effectiveBathyDepth * jerlovExtinctionSigma(bathyJerlov).z > 4.2)));
  var refractionBackdrop = vec4<f32>(deepWaterBody, 1.0);
  let marineBeachGate = select(0.0, smoothstep(0.35, 0.65, toroidalClip.fetchExposure) * (1.0 - smoothstep(12.0, 45.0, toroidalClip.shoreDistMeters)) * (1.0 - smoothstep(0.52, 0.64, toroidalClip.hydro.r)), toroidalClip.covered && toroidalClip.waterTypeCode == 1u && toroidalClip.hydro.r < 0.64);
  if (!skipDeepRefraction) {
    refractionBackdrop = evaluateOceanShallowShelfRefraction(sampleOceanRefractionStage(input.position, fragLogDepth, eyeDist, worldNormal, deepWaterBody, bathyJerlov), input.position, fragLogDepth, eyeDist, worldNormal, deepWaterBody, effectiveBathyDepth, bathyJerlov, columnSlant, toroidalClip.covered, geoNdotV, marineBeachGate, dayWeight);
    if (toroidalClip.covered && toroidalClip.waterTypeCode == 1u && bathyDepth > 4.0 && bathyDepth < 16.0 && refractionBackdrop.w > 0.5) {
      refractionBackdrop = vec4<f32>(mix(refractionBackdrop.xyz, deepWaterBody, smoothstep(4.0, 10.5, bathyDepth) * 0.35), refractionBackdrop.w);
    }
  }
  let backdropValid = refractionBackdrop.w > 0.5; let backdropMix = select(0.0, 1.0, backdropValid);
  var causticBackdrop = refractionBackdrop.xyz;
  if (eyeDist < 280.0 && backdropMix > 0.0 && bathyDepth > 0.08 && bathyDepth < 13.0) {
    let causticViewGate = smoothstep(0.22, 0.52, geoNdotV);
    let cFocus = causticViewGate * clamp(dispCenter.y * 0.22 + max(dispCenter.w, 0.0) * 0.28 - dot(activeSlope.xy, activeSlope.xy) * 0.35, -0.14, 0.22);
    causticBackdrop = refractionBackdrop.xyz * evaluateChromaticHessianCaustics(vec3<f32>(cFocus, 0.0, 0.0), vec3<f32>(0.0, cFocus, 0.0), worldNormal, sunDir, upDir, bathyDepth, bathyJerlov, backdropMix * causticViewGate, cloudTransmittance, eyeDist);
  }
  var color = evaluateOceanSkyAndSubsurfaceOptics(shallowTintMeso, deepColorMeso, sunElev, skyUp, columnSlant, bathyDepth, bathyJerlov, fresnel, nDotV, vDotNegL * nearSssFade, broadForward * cloudTransmittance * nearSssFade, crestElevation * macroState.y * aerialFilter, input.fade, altitudeHandover, causticBackdrop, backdropMix);
  let transFresnel = (1.0 - fresnel) * (1.0 - fresnel * 0.35);
  let slopeMag = length(activeSlope.xy);
  //>>ifdef OCEAN_ELLIPSOIDAL_CDLOD
  var jacobianSss = 0.0; if (nearSssFade > 1.0e-3 && dayWeight > 1.0e-3 && basinFetch > 1.0e-3 && input.fade > 1.0e-3 && altitudeHandover > 1.0e-3 && transFresnel > 1.0e-3 && cloudTransmittance > 1.0e-3) { let d0C = vec4<f32>(unpack2x16float(d0Pack.x), unpack2x16float(d0Pack.y)); if (d0C.y > -0.08) { jacobianSss = evaluateCrestJacobianSssWithD0(input.uv, eyeDist, d0C, worldNormal, viewDir, sunDir, nDotV, transFresnel, dayWeight, cloudTransmittance, nearSssFade, basinFetch, input.fade, altitudeHandover); } }
  //>>else
  let jacobianSss = evaluateCrestJacobianSss(input.uv, eyeDist, worldNormal, viewDir, sunDir, nDotV, transFresnel, dayWeight, cloudTransmittance, nearSssFade, basinFetch, input.fade, altitudeHandover);
  //>>endif
  color += vec3<f32>(0.024, 0.24, 0.28) * (decimaSurfBase.z * (0.28 + 0.72 * dayWeight) * cloudTransmittance * (1.0 - fresnel)) + vec3<f32>(0.010, 0.31, 0.24) * jacobianSss;
  let aoDistFade = mix(1.0, 0.25, smoothstep(220.0, 1200.0, eyeDist)) * select(1.0, smoothstep(0.35, 3.8, effectiveBathyDepth), toroidalClip.covered);
  let macroAo = evaluateOceanMacroAo(dampedDisp.y, activeSlope.z, worldNormal, sunDir, macroState.y, macroChop, aoGain * aerialFilter * aoDistFade, input.fade);
  color = color * mix(macroAo.x, 1.0, 0.32 * clamp(crestElevation, 0.0, 1.0));
  let envCloudAtten = mix(0.68, 1.0, cloudTransmittance);
  let fallbackSkyGrad = mix(horizonSky, zenithSky, pow(skyUp, 0.62)) * envCloudAtten;
  let preReflRough = clamp((0.06 + rainRoughBoost + macroState.x + sqrt(max(subpixelVariance, 0.0))) * select(1.0, 0.52, isInlandLake), 0.02, 1.0);
  let liveSkyCloudProbe = sampleOceanSkyCloudProbe(reflectDir, surfEast, surfNorth, upDir, preReflRough);
  var activeEnvProbe = liveSkyCloudProbe;
  if (liveSkyCloudProbe.a <= 0.5) { activeEnvProbe = sampleOceanOctSkyProbe(reflectDir, surfEast, surfNorth, upDir); }
  activeEnvProbe = vec4<f32>(activeEnvProbe.xyz * envCloudAtten, activeEnvProbe.a);
  color = evaluateFlightAltitudeEnvReflection(color, activeEnvProbe, fallbackSkyGrad, fresnel, macroAo.x, eyeDist);
  let ssrCoastalCandidate = toroidalClip.covered && eyeDist < 1100.0 && preReflRough < 0.24 && skyUp < 0.34 && (isInlandLake || isRiverChannel || (effectiveBathyDepth > 1.2 && (toroidalClip.hydro.r < 0.78 || effectiveBathyDepth < 18.0)));
  if (ssrCoastalCandidate) {
    let coastalSsr = evaluateOceanCoastalSsr(input.posRelEye, reflectDir, input.position, fragLogDepth, eyeDist, preReflRough, upDir);
    if (coastalSsr.a > 1.0e-3) { color = mix(color, coastalSsr.rgb, clamp(fresnel * coastalSsr.a * macroAo.x, 0.0, 0.92)); }
  }
  let tierActive = ocean.cascadeLengths.w < -0.5;
  let tierPacked = select(0.0, -ocean.cascadeLengths.w - 1.0, tierActive);
  let tierSsrBucket = floor(tierPacked * 0.5);
  let tierSsrW = select(0.0, clamp(tierSsrBucket * 0.01, 0.0, 1.0), tierActive);
  let tierEnvW = select(0.0, clamp((tierPacked - tierSsrBucket * 2.0) / 0.99, 0.0, 1.0), tierActive);
  color = color + select(vec3<f32>(0.0), (select(fallbackSkyGrad, activeEnvProbe.xyz, activeEnvProbe.w > 0.0) - color) * (fresnel * tierEnvW * 0.04 * macroAo.x), tierActive);
  let goldenMidGate = smoothstep(0.15, 0.75, goldenWeight);
  let farGlobeHandover = smoothstep(mix(18000.0, 5500.0, goldenMidGate), mix(55000.0, 18500.0, goldenMidGate), eyeDist) * max(dayWeight, goldenWeight * 0.75);
  if (farGlobeHandover > 1.0e-3) {
    var farSkyProbe = liveSkyCloudProbe;
    if (goldenMidGate > 1.0e-3) { farSkyProbe = mix(liveSkyCloudProbe, sampleOceanSkyCloudProbe(reflectDir, surfEast, surfNorth, upDir, 1.0), goldenMidGate); }
    let farSkyMatch = select(fallbackSkyGrad * select(0.56, 0.74, linearHdrOcean), farSkyProbe.xyz * select(0.72, 0.88, linearHdrOcean), farSkyProbe.a > 0.5);
    let farDeepMatch = deepColorMeso * (0.62 + 0.38 * cloudTransmittance) + vec3<f32>(0.006, 0.026, 0.068) * dayWeight * cloudTransmittance;
    color = mix(color, mix(farDeepMatch, farSkyMatch, clamp(fresnel * 0.78 + (1.0 - skyUp) * 0.22, 0.0, 1.0)), farGlobeHandover * select(0.24, 0.36, linearHdrOcean));
  }
  color = evaluateNocturnalHorizonHazeSeparation(color, eyeDist, skyUp, fresnel, sunElev);
  let coastalNightGate = 1.0 - smoothstep(-CELESTIAL_NIGHT_BAND_SIN, CELESTIAL_NIGHT_BAND_SIN, sunElev);
  // At night, hold the ocean above a moonlit navy floor scaled by moon phase, swell
  // slope and cloud cover, then add the coastal night-glow reflection.
  if (coastalNightGate > 1.0e-4) {
    let moonAmbientFactor = 0.48 + 0.52 * clamp(ocean.celestialMoonPhase, 0.0, 1.0);
    let swellSlopeRelief = 0.65 + 0.35 * clamp(dot(worldNormal, upDir) + dot(worldNormal, ocean.moonDirection) * 0.35, 0.0, 1.0);
    let nightNavyFloor = vec3<f32>(0.011, 0.024, 0.052) * moonAmbientFactor * swellSlopeRelief * (0.55 + 0.45 * fresnel) * (0.35 + 0.65 * cloudTransmittance) * select(1.0, 0.48, linearHdrOcean);
    color = max(color, nightNavyFloor * coastalNightGate) + evaluateCoastalNightGlowReflection(camera._pad1, bathyDepth, fresnel, worldNormal, upDir, viewDir, coastalNightGate, cloudTransmittance, eyeDist);
  }
  var baseRoughness = clamp((0.06 + rainRoughBoost + macroState.x) * mix(1.0, 0.76, tierSsrW), 0.02, 1.0);
  if (ocean.celestialEnable > 0.0) {
    let celestialRoughness = clamp(ocean.celestialRoughness + (1.0 - input.fade) * CELESTIAL_DISTANCE_ROUGHEN, CELESTIAL_MIN_ROUGHNESS, 1.0);
    baseRoughness = clamp(celestialRoughness + rainRoughBoost + macroState.x, CELESTIAL_MIN_ROUGHNESS, 1.0);
    let up = upDir; let nightGate = celestialNightGate(up, sunDir); let dayGate = 1.0 - nightGate;
    let sunAlpha = clamp(celestialRoughness * celestialRoughness + CELESTIAL_DISC_WIDEN * ocean.celestialSinAngularRadius, 0.0004, 1.0);
    let sunGlint = celestialGlint(worldNormal, viewDir, sunDir, celestialRoughness, ocean.celestialSinAngularRadius);
    let sunWarmTint = mix(vec3<f32>(1.0, 0.72, 0.42), CELESTIAL_SUN_TINT, smoothstep(0.04, 0.30, sunElev));
    let sunContribution = sunWarmTint * sunGlint * ocean.celestialSunIntensity * dayGate;
    let moonRiseGate = smoothstep(0.0, CELESTIAL_MOON_RISE_SIN, dot(up, ocean.moonDirection));
    let moonAlpha = clamp(celestialRoughness * celestialRoughness + CELESTIAL_DISC_WIDEN * ocean.celestialMoonSinAngularRadius, 0.0004, 1.0);
    let moonGlint = celestialGlint(worldNormal, viewDir, ocean.moonDirection, celestialRoughness, ocean.celestialMoonSinAngularRadius);
    let moonContribution = CELESTIAL_MOON_TINT * moonGlint * ocean.celestialMoonIntensity * ocean.celestialMoonPhase * moonRiseGate * nightGate;
    let sunNeedAniso = max(sunContribution.r, max(sunContribution.g, sunContribution.b)) * cloudTransmittance * macroAo.y > 2.0e-5;
    let moonNeedAniso = max(moonContribution.r, max(moonContribution.g, moonContribution.b)) * macroAo.y > 2.0e-5;
    var sunAniso = 1.0; var moonAniso = 1.0;
    if (sunNeedAniso || moonNeedAniso) {
      let covExtra = unpack2x16float(covExtraPack);
      let slopeCov = evaluateDirectionalSlopeCovariance(leanVariance, windUnitEN, covExtra.x, unpack2x16float(dSlopePack.x), unpack2x16float(dSlopePack.y), input.fade, covExtra.y, 0.0, 0.0);
      var celPass: u32 = select(1u, 0u, sunNeedAniso); let celEnd: u32 = select(1u, 2u, moonNeedAniso);
      loop { let doSun = celPass == 0u; let anisoVal = evaluateDirectionalLeanGlintScale(worldNormal, viewDir, select(ocean.moonDirection, sunDir, doSun), surfEast, surfNorth, select(moonAlpha, sunAlpha, doSun), slopeCov); sunAniso = select(sunAniso, anisoVal, doSun); moonAniso = select(anisoVal, moonAniso, doSun); celPass = celPass + 1u; if (celPass >= celEnd) { break; } }
    }
    color += sunContribution + moonContribution;
    var lunarVeil = 1.0; if (nightGate > 1.0e-4 && oceanAtmo.celestialStarAndRain.x > 1.0e-4) { lunarVeil = evaluateNocturnalLunarGlareAttenuation(reflectDir, ocean.moonDirection, ocean.celestialMoonPhase * moonRiseGate, up); }
    var starGlint = vec3<f32>(0.0, 0.0, 0.0);
    if (nightGate > 1.0e-4 && oceanAtmo.celestialStarAndRain.x > 1.0e-4 && lunarVeil > 1.0e-4 && cloudTransmittance > 1.0e-4 && nightGate * oceanAtmo.celestialStarAndRain.x * lunarVeil * cloudTransmittance > 2.0e-6) {
      let moonPhaseAboveHorizon = ocean.celestialMoonPhase * smoothstep(-0.08, 0.08, dot(ocean.moonDirection, upDir));
      starGlint = evaluateCalibratedNocturnalStarGlint(reflectDir, worldNormal, viewDir, up, baseRoughness, subpixelVariance, oceanAtmo.celestialStarAndRain.x, oceanAtmo.celestialStarAndRain.y, moonPhaseAboveHorizon, linearHdrOcean) * lunarVeil * nightGate * cloudTransmittance;
    }
    let leanExtraDamp = mix(0.72, 1.0, min(1.0, ((sunAlpha * sunAlpha) / max(sunAlpha * sunAlpha + 2.0 * subpixelVariance, 1.0e-6)) * 22.0));
    let sunScaled = sunContribution * (sunAniso * leanExtraDamp * cloudTransmittance * macroAo.y * 1.18);
    let sunFilmic = sunScaled / (vec3<f32>(1.0) + sunScaled * 0.16);
    let sunOut = select(sunFilmic, sunScaled * 1.15, linearHdrOcean);
    color = color - (sunContribution + moonContribution) + sunOut + moonContribution * (moonAniso * macroAo.y) + starGlint;
  } else {
    let halfway = normalize(sunDir + viewDir);
    let spec = pow(max(dot(worldNormal, halfway), 0.0), 200.0);
    color += vec3<f32>(1.0, 0.98, 0.9) * spec * nDotV;
    color = color - vec3<f32>(1.0, 0.98, 0.9) * spec * nDotV * (1.0 - cloudTransmittance * macroAo.y);
  }
  let coastShoreFoam = decimaSurfBase.x; var surfaceFoam = 0.0; var foamActive = 0.0;
  if (altitudeHandover > 1.0e-3 || coastShoreFoam > 1.0e-4 || bathySurf.z > 1.0e-4 || bathySurf.w > 1.0e-4 || nearDetailActive) {
    var wakeRawFrag = vec2<f32>(0.0); var sweFrag = vec4<f32>(0.0);
    if (nearDetailActive) { wakeRawFrag = evaluateVesselWakes(input.posRelEye, detailFade); sweFrag = sampleCoastalSweSurface(shoreEastM, shoreNorthM); }
    let shoalSurf = max(bathySurf.x, select(0.0, smoothstep(0.18, 0.85, 1.0 - clamp(length(refractionBackdrop.xyz - deepWaterBody) * 3.5, 0.0, 1.0)) * smoothstep(0.25, 0.95, 1.0 - clamp(bathyDepth * 0.22, 0.0, 1.0)) * chopFactor * 0.42, chopFactor > 1.0e-4 && backdropValid && bathyDepth > 0.05 && bathyDepth < 4.5));
    let wakeFragment = vec2<f32>(wakeRawFrag.x + wakeScroll.y * 0.35, max(max(blendCoastalSweSurfaceFoam(wakeRawFrag.y, sweFrag), shoalSurf), clamp(wakeScroll.x, 0.0, 1.0)));
    let slopeCrestFoam = smoothstep(0.16, 0.36, length(activeSlope.xy) + max(dispCenter.y, 0.0) * 0.24) * smoothstep(0.14, 0.44, dispCenter.y) * nearSssFade * 0.92 * clamp(ocean.foamStrength, 0.0, 2.0) * basinFetch * input.fade * altitudeHandover * hullFoamGate;
    let foamCandidate = persistentFoam * basinFetch + max(dispCenter.w, 0.0) * basinFetch + wakeFragment.y + bathySurf.z + coastShoreFoam + slopeCrestFoam;
    var foamWeb = 0.85; var foamSpume = 1.0;
    if (foamCandidate > 0.01 && ocean.foamStrength > 0.0 && detailFade > 1.0e-5 && altitudeHandover > 1.0e-3) {
      if (nearDetailActive) {
        let lutSample = sampleFoamLaceLutWindRotated(input.uv, windUnitEN, ocean.vesselWakeParams.z, detailFade, eyeDist);
        let langmuirMod = mix(0.32 + 0.84 * lutSample.z, 1.0, clamp(foamFreshness * 0.76, 0.0, 1.0));
        foamWeb = clamp(lutSample.x * langmuirMod, 0.0, 1.0); foamSpume = 0.34 + 0.82 * lutSample.w;
      } else { foamWeb = 0.78 + 0.22 * sin(input.uv.x * 37.0 + input.uv.y * 29.0); }
    }
    let persistentFoamUnscaled = persistentFoam / max(ocean.foamStrength, 1.0);
    let foam = composeOceanFragmentFoam(persistentFoamUnscaled * basinFetch, dispCenter * vec4<f32>(1.0, 1.0, 1.0, basinFetch), wakeFragment.y, ocean.foamStrength * mix(1.0, macroState.z, clamp(chopFactor, 0.0, 1.0)) * 0.88, 1.0, input.fade, altitudeHandover) * hullFoamGate;
    surfaceFoam = foam;
    let freshCrestBoost = clamp(max(foamFreshness, max(dispCenter.w, bathySurf.x)), 0.0, 1.0);
    let ripFoamBoost = select(0.0, (opposingCurrent * 0.16 + flowShear * 0.14) * input.fade * altitudeHandover * hullFoamGate, flowActive && !isInlandLake);
    let riverRapidsFoam = select(0.0, smoothstep(0.28, 0.85, flowShear) * (0.45 + 0.55 * max(0.0, riverWave)) * 0.52 * detailFade * input.fade * altitudeHandover, isRiverChannel && flowActive);
    let steepLip = smoothstep(0.14, 0.34, slopeMag + max(dispCenter.w, 0.0) * 0.90) * smoothstep(0.18, 0.64, dispCenter.y) * clamp(0.50 + 0.65 * macroState.z, 0.38, 1.42);
    let crestRidgeBreak = steepLip * nearSssFade * basinFetch * clamp(ocean.foamStrength, 0.0, 1.8) * input.fade * altitudeHandover * hullFoamGate;
    let rawSeaFoam = clamp(foam * (0.68 + 0.52 * freshCrestBoost) + crestRidgeBreak * 1.08 + bathySurf.z * 0.36 * hullFoamGate + ripFoamBoost + riverRapidsFoam + evaluateOceanStormFoamBoost(rainRoughBoost, cloudTransmittance, input.fade * altitudeHandover * hullFoamGate), 0.0, 1.0);
    let crestCapMask = clamp(crestRidgeBreak * 1.28 + smoothstep(0.28, 0.68, freshCrestBoost * (0.38 + max(dispCenter.w, 0.0) * 1.65)) * rawSeaFoam, 0.0, 1.0);
    let trailSlopeMask = smoothstep(0.05, 0.26, dispCenter.y + slopeMag * 0.45);
    let trailMass = clamp(rawSeaFoam * 1.05 + persistentFoamUnscaled * 0.72 * basinFetch * input.fade * altitudeHandover + crestRidgeBreak * 0.62 * trailSlopeMask, 0.0, 1.0);
    let cobwebLo = clamp(0.64 - trailMass * 0.50, 0.14, 0.64); let cobwebHi = clamp(cobwebLo + 0.11, 0.26, 0.82);
    let cobwebVeins = smoothstep(cobwebLo, cobwebHi, foamWeb) * smoothstep(0.06, 0.32, trailMass);
    let cobwebSeaFoam = mix(rawSeaFoam * (0.54 + 0.46 * foamWeb), max(crestCapMask * (0.58 + 0.42 * foamWeb), cobwebVeins * 0.96), smoothstep(0.08, 0.42, detailFade));
    let shoreLace = mix(clamp(foamWeb * 1.15, 0.38, 1.0), 1.0, smoothstep(0.68, 0.94, coastShoreFoam));
    foamActive = clamp(max(cobwebSeaFoam, coastShoreFoam * shoreLace * foamSpume), 0.0, 1.0);
    let agedPlumeFoam = persistentFoam * (1.00 - 0.44 * foamFreshness) * input.fade * altitudeHandover * hullFoamGate * (1.0 - smoothstep(180.0, 950.0, eyeDist)); let oneMinusNDotVOcean = 1.0 - nDotV;
    let crestSpindrift = vec3<f32>(0.76, 0.88, 0.96) * foamActive * (oneMinusNDotVOcean * oneMinusNDotVOcean * oneMinusNDotVOcean) * altitudeHandover * 0.24;
    color = evaluateAeratedPlumeAndWhitecap(color * (1.0 - 0.16 * bathySurf.w) + crestSpindrift, ocean.shallowColor, foamActive, agedPlumeFoam, sunElev, cloudTransmittance);
  }
  var closeAlpha = 1.0;
  if (!backdropValid) {
    let closeClarityFade = 1.0 - smoothstep(180.0, 3800.0, eyeDist);
    let waterTypeTurbidity = clamp((ocean.shallowColor.r * 2.4 + ocean.shallowColor.g * 1.1) / max(ocean.shallowColor.b, 0.08), 0.22, 0.92);
    closeAlpha = evaluateCoastalBeerLambertAlpha(effectiveBathyDepth, columnSlant, fresnel, foamActive, toroidalClip.covered, oceanOpenWaterAlpha(mix(1.0, mix(mix(0.36, 0.88, waterTypeTurbidity), 1.0, fresnel), closeClarityFade), ocean.viewRow2.w));
  }
  //>>ifdef OCEAN_ELLIPSOIDAL_CDLOD
  let cdlodHorizonM = sqrt(2.0 * 6378137.0 * max(camAltCdlodM, 1.0));
  let rawEdgeAlpha = (1.0 - smoothstep(max(24000.0, cdlodHorizonM * 0.95), max(48000.0, cdlodHorizonM * 1.30), eyeDist)) * (1.0 - smoothstep(6000.0, 14000.0, camAltCdlodM));
  //>>else
  let rawEdgeAlpha = smoothstep(0.0, 0.22, input.fade);
  //>>endif
  let baseCoastHydro = smoothstep(0.47, 0.62, toroidalClip.hydro.r);
  let coastWaterMask = select(1.0, mix(baseCoastHydro, smoothstep(0.47, 0.535, toroidalClip.hydro.r), foamActive) * select(1.0, smoothstep(0.0, mix(0.85, 0.14, foamActive), effectiveBathyDepth), toroidalClip.hydro.r < 0.72), toroidalClip.covered);
  let edgeAlpha = rawEdgeAlpha * coastWaterMask * (1.0 - clamp(oceanAtmo.hdrControl.y, 0.0, 1.0));
  var surfaceAlpha = composeOceanSurfaceAlpha(closeAlpha, surfaceFoam, edgeAlpha, backdropValid);
  // Shoreline feathering: near the coast (hydro.r < 0.64, within 1200 m, refraction
  // on), fade the surface by the view-scaled water depth above the scene behind it,
  // so the water thins out over rising sand. The fade weakens to none between
  // hydro.r 0.52 and 0.64, and pixels with no scene depth are left alone.
  if (toroidalClip.covered && toroidalClip.hydro.r < 0.64 && eyeDist < 1200.0 && ocean.refractionParams.x > 0.5) {
    let shoreWaterZ = select(1.0 / max(input.position.w, 1.0e-7), max((fragLogDepth - 1.0) + camera.logDepthNearFar.x, 1.0e-4), fragLogDepth > 0.0);
    let shoreSceneZ = loadSceneEyeZAtUV(clamp(input.position.xy / max(camera.viewportSize, vec2<f32>(1.0, 1.0)), vec2<f32>(0.001, 0.001), vec2<f32>(0.999, 0.999)), camera.logDepthNearFar, vec2<f32>(ocean.viewRow0.w, ocean.viewRow1.w));
    if (shoreSceneZ > 0.0) {
      let colDepth = shoreSceneZ - shoreWaterZ;
      let vColDepth = colDepth * max(geoNdotV, 0.18);
      let shoreFeather = smoothstep(0.015, mix(0.85, 0.34, foamActive), vColDepth);
      surfaceAlpha = surfaceAlpha * mix(1.0, shoreFeather, 1.0 - smoothstep(0.52, 0.64, toroidalClip.hydro.r));
    }
  }
  if (toroidalClip.covered && toroidalClip.hydro.r < 0.56) { surfaceAlpha = surfaceAlpha * smoothstep(0.01, 0.06, surfaceAlpha); }
  if (ocean.refractionParams.x > 0.5 && ocean.refractionParams.y < 0.5 && backdropValid == false) {
    let fgWaterZ = select(1.0 / max(input.position.w, 1.0e-7), max((fragLogDepth - 1.0) + camera.logDepthNearFar.x, 1.0e-4), fragLogDepth > 0.0);
    let fgSceneZ = loadSceneEyeZAtUV(clamp(input.position.xy / max(camera.viewportSize, vec2<f32>(1.0, 1.0)), vec2<f32>(0.001, 0.001), vec2<f32>(0.999, 0.999)), camera.logDepthNearFar, vec2<f32>(ocean.viewRow0.w, ocean.viewRow1.w));
    if (fgSceneZ > 0.0 && (fgWaterZ - fgSceneZ) > max(3.5, eyeDist * 0.004)) { surfaceAlpha = 0.0; }
  }
  let normalECRaw = vec3<f32>(dot(ocean.viewRow0.xyz, worldNormal), dot(ocean.viewRow1.xyz, worldNormal), dot(ocean.viewRow2.xyz, worldNormal));
  let normalECLen = length(normalECRaw);
  let normalEC = select(vec3<f32>(0.0, 0.0, 1.0), normalECRaw / max(normalECLen, 1.0e-5), normalECLen > 1.0e-4);
  let rawWaterRoughness = clamp(mix(baseRoughness, 0.64, max(surfaceFoam, foamActive)) + sqrt(max(subpixelVariance, leanVariance)) * input.fade * 0.5 + (1.0 - input.fade) * 0.12 + (1.0 - smoothstep(0.28, 0.72, surfaceAlpha)) * 0.45, 0.02, 1.0);
  // Alpha-gate Slot-1 roughness so feathered ocean edges never project SSR onto dry piers or beaches.
  let surfaceRoughness = mix(0.90, rawWaterRoughness, smoothstep(0.15, 0.55, surfaceAlpha));
  shaded.color = vec4<f32>(color, surfaceAlpha); shaded.normalRoughness = vec4<f32>(normalEC, surfaceRoughness);
  }
  }
  return shaded;
}

@fragment
fn fragmentMain(input: VertexOutput) -> FragOutput {
  let shaded = shadeOceanFragment(input); if (shaded.color.a <= 1.0e-4) { discard; }
  var outc: FragOutput; outc.color = shaded.color;
  //>>ifdef LOG_DEPTH
  outc.depth = csm_writeLogDepth(input.v_logDepth, camera.logDepthFactor);
  //>>else
  outc.depth = oceanFragDepth(input.position.z);
  //>>endif
  return outc;
}

@fragment
fn fragmentMainMrt(input: VertexOutput) -> FragOutputMrt {
  let shaded = shadeOceanFragment(input); if (shaded.color.a <= 1.0e-4) { discard; }
  var outc: FragOutputMrt; outc.color = shaded.color;
  outc.normalRoughness = shaded.normalRoughness;
  //>>ifdef LOG_DEPTH
  outc.depth = csm_writeLogDepth(input.v_logDepth, camera.logDepthFactor);
  //>>else
  outc.depth = oceanFragDepth(input.position.z);
  //>>endif
  return outc;
}

@fragment
fn fragmentMainEarlyZ(input: VertexOutput) -> FragOutputEarlyZ {
  let shaded = shadeOceanFragment(input); if (shaded.color.a <= 1.0e-4) { discard; }
  return FragOutputEarlyZ(shaded.color);
}

@fragment
fn fragmentMainMrtEarlyZ(input: VertexOutput) -> FragOutputMrtEarlyZ {
  let shaded = shadeOceanFragment(input); if (shaded.color.a <= 1.0e-4) { discard; }
  return FragOutputMrtEarlyZ(shaded.color, shaded.normalRoughness);
}
