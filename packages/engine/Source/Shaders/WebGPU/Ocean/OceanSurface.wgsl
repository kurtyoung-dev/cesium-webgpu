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
};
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
@group(0) @binding(14) var CoastalSweSurface: texture_2d<f32>;
@group(0) @binding(15) var WakeScrollField: texture_2d<f32>;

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
};

//>>ifdef OCEAN_ELLIPSOIDAL_CDLOD
//>>include "chunks/functions/csm_oceanCdlodGeo"
//>>endif

fn resolvedCascadeLengths() -> vec3<f32> {
  return vec3<f32>(max(select(ocean.cascadeLengths.x, ocean.patchL, ocean.cascadeLengths.x <= 0.0), 1.0), max(select(ocean.cascadeLengths.y, 42.0, ocean.cascadeLengths.y <= 0.0), 1.0), max(select(ocean.cascadeLengths.z, 7.0, ocean.cascadeLengths.z <= 0.0), 1.0));
}
fn cascadeZeroUv(planeM: vec2<f32>) -> vec2<f32> { return planeM / ocean.patchL + ocean.uvOffset; }
fn cascadeDetailUvs(uv: vec2<f32>) -> vec4<f32> {
  let planeM = (uv - ocean.uvOffset) * ocean.patchL;
  let l1 = select(ocean.cascadeLengths.y, 42.0, ocean.cascadeLengths.y <= 0.0); let l2 = select(ocean.cascadeLengths.z, 7.0, ocean.cascadeLengths.z <= 0.0);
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
  let cuv = cascadeDetailUvs(uv);
  let s0 = textureSample(SlopeMap, DisplacementSampler, uv, 0);
  let s1 = textureSample(SlopeMap, DisplacementSampler, cuv.xy, 1);
  let s2 = textureSample(SlopeMap, DisplacementSampler, cuv.zw, 2);
  let w1 = select(0.0, smoothstep(0.0, 0.15, detailFade) * (0.35 + 0.65 * detailFade), detailFade > 1.0e-3);
  let w2 = select(0.0, detailFade, detailFade > 1.0e-3);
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
fn sampleFoamFreshness(uv: vec2<f32>, detailFade: f32) -> f32 {
  let f0 = textureSampleLevel(FoamMap, DisplacementSampler, uv, 0, 0.0).w;
  if (detailFade <= 1.0e-3) { return clamp(f0, 0.0, 1.0); }
  let w1Foam = smoothstep(0.0, 0.15, detailFade) * (0.45 + 0.55 * detailFade); let cuv = cascadeDetailUvs(uv);
  let f1 = textureSampleLevel(FoamMap, DisplacementSampler, cuv.xy, 1, 0.0).w * w1Foam; let f2 = textureSampleLevel(FoamMap, DisplacementSampler, cuv.zw, 2, 0.0).w * detailFade;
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
fn sampleMultiCascadeSlopeCdlod(uv: vec2<f32>, detailFade: f32) -> vec4<f32> {
  let uvDx = dpdx(uv); let uvDy = dpdy(uv); let ls = resolvedCascadeLengths();
  let s0 = textureSampleGrad(SlopeMap, DisplacementSampler, uv, 0, uvDx, uvDy);
  if (detailFade <= 1.0e-3) { return vec4<f32>(s0.x, s0.y, max(s0.z, s0.x * s0.x + s0.y * s0.y), clamp(s0.w, 0.0, 1.0)); }
  let r01 = ls.x / ls.y; let r02 = ls.x / ls.z;
  let w1 = smoothstep(0.0, 0.15, detailFade) * (0.35 + 0.65 * detailFade); let w2 = detailFade;
  let s1 = textureSampleGrad(SlopeMap, DisplacementSampler, uv * r01, 1, uvDx * r01, uvDy * r01);
  let uv2Raw = uv * r02; let dx2Raw = uvDx * r02; let dy2Raw = uvDy * r02;
  let uv2 = vec2<f32>(uv2Raw.x * CASCADE_L2_COS - uv2Raw.y * CASCADE_L2_SIN, uv2Raw.x * CASCADE_L2_SIN + uv2Raw.y * CASCADE_L2_COS);
  let dx2 = vec2<f32>(dx2Raw.x * CASCADE_L2_COS - dx2Raw.y * CASCADE_L2_SIN, dx2Raw.x * CASCADE_L2_SIN + dx2Raw.y * CASCADE_L2_COS);
  let dy2 = vec2<f32>(dy2Raw.x * CASCADE_L2_COS - dy2Raw.y * CASCADE_L2_SIN, dy2Raw.x * CASCADE_L2_SIN + dy2Raw.y * CASCADE_L2_COS);
  let s2Raw = textureSampleGrad(SlopeMap, DisplacementSampler, uv2, 2, dx2, dy2);
  let s2 = vec4<f32>(s2Raw.x * CASCADE_L2_COS + s2Raw.y * CASCADE_L2_SIN, -s2Raw.x * CASCADE_L2_SIN + s2Raw.y * CASCADE_L2_COS, s2Raw.z, s2Raw.w);
  let sx = s0.x + s1.x * w1 + s2.x * w2; let sy = s0.y + s1.y * w1 + s2.y * w2;
  let m0 = max(0.0, s0.z - (s0.x * s0.x + s0.y * s0.y));
  let m1 = max(0.0, s1.z - (s1.x * s1.x + s1.y * s1.y)) * (w1 * w1);
  let m2 = max(0.0, s2.z - (s2.x * s2.x + s2.y * s2.y)) * (w2 * w2);
  return vec4<f32>(sx, sy, sx * sx + sy * sy + m0 + m1 + m2, clamp(s0.w + s1.w * 0.75 * w1 + s2.w * 0.55 * w2, 0.0, 1.0));
}
fn samplePersistentFoamCdlod(uv: vec2<f32>, detailFade: f32) -> f32 {
  let f0 = textureSampleLevel(FoamMap, DisplacementSampler, uv, 0, 0.0).x;
  if (detailFade <= 1.0e-3) { return clamp(f0, 0.0, 1.0); }
  let w1Foam = smoothstep(0.0, 0.15, detailFade) * (0.45 + 0.55 * detailFade);
  let ls = resolvedCascadeLengths();
  let f1 = textureSampleLevel(FoamMap, DisplacementSampler, uv * (ls.x / ls.y), 1, 0.0).x * w1Foam;
  let uv2Raw = uv * (ls.x / ls.z);
  let uv2 = vec2<f32>(uv2Raw.x * CASCADE_L2_COS - uv2Raw.y * CASCADE_L2_SIN, uv2Raw.x * CASCADE_L2_SIN + uv2Raw.y * CASCADE_L2_COS);
  let f2 = textureSampleLevel(FoamMap, DisplacementSampler, uv2, 2, 0.0).x * detailFade * 0.85;
  return clamp(max(f0, max(f1, f2)), 0.0, 1.0);
}
fn sampleFoamFreshnessCdlod(uv: vec2<f32>, detailFade: f32) -> f32 {
  let f0 = textureSampleLevel(FoamMap, DisplacementSampler, uv, 0, 0.0).w;
  if (detailFade <= 1.0e-3) { return clamp(f0, 0.0, 1.0); }
  let w1Foam = smoothstep(0.0, 0.15, detailFade) * (0.45 + 0.55 * detailFade); let ls = resolvedCascadeLengths();
  let f1 = textureSampleLevel(FoamMap, DisplacementSampler, uv * (ls.x / ls.y), 1, 0.0).w * w1Foam; let uv2Raw = uv * (ls.x / ls.z);
  let uv2 = vec2<f32>(uv2Raw.x * CASCADE_L2_COS - uv2Raw.y * CASCADE_L2_SIN, uv2Raw.x * CASCADE_L2_SIN + uv2Raw.y * CASCADE_L2_COS);
  let f2 = textureSampleLevel(FoamMap, DisplacementSampler, uv2, 2, 0.0).w * detailFade;
  return clamp(max(f0, max(f1, f2)), 0.0, 1.0);
}
//>>endif
fn applyMarangoniCapillaryDamping(slopeSample: vec4<f32>, persistentFoam: f32, detailFade: f32) -> vec4<f32> {
  let damp = 1.0 - 0.55 * clamp(persistentFoam, 0.0, 1.0) * clamp(detailFade, 0.0, 1.0);
  let sx = slopeSample.x * damp; let sy = slopeSample.y * damp;
  let subVar = max(0.0, slopeSample.z - (slopeSample.x * slopeSample.x + slopeSample.y * slopeSample.y)) * (damp * damp);
  return vec4<f32>(sx, sy, sx * sx + sy * sy + subVar, slopeSample.w);
}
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
fn sampleWakeScrollField(relAnchor: vec3<f32>, surfEast: vec3<f32>, surfNorth: vec3<f32>, detailFade: f32) -> vec4<f32> {
  if (detailFade <= 1.0e-3 || ocean.vesselWakeParams.x <= 0.5 || ocean.vesselWakeParams.y <= 1.0e-4) { return vec4<f32>(0.0); }
  let uv = vec2<f32>(dot(relAnchor, surfEast), dot(relAnchor, surfNorth)) / 1024.0 + vec2<f32>(0.5);
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) { return vec4<f32>(0.0); }
  let win = 1.0 - smoothstep(0.42, 0.50, max(abs(uv.x - 0.5), abs(uv.y - 0.5)));
  return textureSampleLevel(WakeScrollField, DisplacementSampler, uv, 0.0) * (win * detailFade * clamp(ocean.vesselWakeParams.y, 0.0, 1.5));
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
  return min(clamp(rawFresnel, 0.0, 1.0), 1.0 + (0.78 - 1.0) * sqrt(clamp(grazingRoughness, 0.0, 1.0)));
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
  return clamp((dAniso / max(1.0 + lambdaV + lambdaL, 1.0e-6)) / max(dIso * gIso, 1.0e-7), 0.05, 4.0);
}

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
  let candidateUV = computeRefractedScreenUV(screenUV, vec2<f32>(-dot(ocean.viewRow0.xyz, worldNormal), -dot(ocean.viewRow1.xyz, worldNormal)), waterEyeZ, sceneEyeZCenter, eyeDist, raySlantPerEyeZ);
  let sceneEyeZCandidate = loadSceneEyeZAtUV(candidateUV, camera.logDepthNearFar, sliceNearFar);
  let useCandidate = sceneEyeZCandidate > waterEyeZ; let refractedUV = select(screenUV, candidateUV, useCandidate);
  let pxStep = vec2<f32>(2.0, 2.0) / max(camera.viewportSize, vec2<f32>(1.0, 1.0));
  if (loadSceneEyeZAtUV(refractedUV + vec2<f32>(pxStep.x, 0.0), camera.logDepthNearFar, sliceNearFar) < 0.0 || loadSceneEyeZAtUV(refractedUV - vec2<f32>(pxStep.x, 0.0), camera.logDepthNearFar, sliceNearFar) < 0.0 || loadSceneEyeZAtUV(refractedUV + vec2<f32>(0.0, pxStep.y), camera.logDepthNearFar, sliceNearFar) < 0.0 || loadSceneEyeZAtUV(refractedUV - vec2<f32>(0.0, pxStep.y), camera.logDepthNearFar, sliceNearFar) < 0.0) { return vec4<f32>(deepWaterBody, 1.0); }
  return vec4<f32>(deepWaterBody + (sampleRefractionBackdropColor(refractedUV) - deepWaterBody) * evaluateBeerLambertTransmittance(bathyJerlov, (select(sceneEyeZCenter, sceneEyeZCandidate, useCandidate) - waterEyeZ) * raySlantPerEyeZ), 1.0);
}
fn evaluateChromaticHessianCaustics(dNormalDx: vec3<f32>, dNormalDy: vec3<f32>, worldNormal: vec3<f32>, sunDir: vec3<f32>, upDir: vec3<f32>, bathyDepth: f32, bathyJerlov: f32, backdropMix: f32, cloudTransmittance: f32, eyeDist: f32) -> vec3<f32> {
  if (backdropMix <= 0.0 || bathyDepth <= 0.08 || bathyDepth >= 18.0) { return vec3<f32>(1.0, 1.0, 1.0); }
  let gate = smoothstep(0.02, 0.25, dot(upDir, sunDir)) * clamp(cloudTransmittance, 0.0, 1.0) * (1.0 - smoothstep(120.0, 950.0, eyeDist)) * smoothstep(0.08, 0.45, bathyDepth) * (1.0 - smoothstep(8.0, 18.0, bathyDepth)) * clamp(backdropMix, 0.0, 1.0);
  if (gate <= 1.0e-4) { return vec3<f32>(1.0, 1.0, 1.0); }
  let divN = clamp((dNormalDx.x + dNormalDy.y + dNormalDx.y - dNormalDy.x) * 14.0, -2.5, 2.5);
  let detH = clamp((dNormalDx.x * dNormalDy.y - dNormalDx.y * dNormalDy.x) * 180.0, -1.5, 1.5);
  let dispScale = vec3<f32>(0.2487, 0.2504, 0.2532) * (4.0 * clamp(bathyDepth * 0.28, 0.15, 2.2) / max(dot(worldNormal, sunDir), 0.25));
  let jac = max(vec3<f32>(1.0, 1.0, 1.0) - dispScale * divN + (dispScale * dispScale) * detH * 0.35, vec3<f32>(0.22, 0.22, 0.22));
  let focusBoost = clamp(vec3<f32>(1.0, 1.0, 1.0) / jac - vec3<f32>(1.0, 1.0, 1.0), vec3<f32>(-0.35, -0.35, -0.35), vec3<f32>(2.2, 2.2, 2.2));
  return max(vec3<f32>(1.0, 1.0, 1.0) + focusBoost * evaluateBeerLambertTransmittance(bathyJerlov, bathyDepth) * gate, vec3<f32>(0.25, 0.25, 0.25));
}
fn evaluateOceanCloudBeerTransmittance(opticalDepth: f32, absorption: f32, strength: f32, uniformTrans: f32) -> f32 {
  let beer = clamp(exp2(-max(opticalDepth, 0.0) * max(absorption, 0.0) * INV_LN2), 0.03, 1.0);
  return clamp((1.0 + (beer - 1.0) * clamp(strength, 0.0, 1.0)) * clamp(uniformTrans, 0.0, 1.0), 0.0, 1.0);
}
fn sampleOceanCloudTransmittance(posRelEye: vec3<f32>) -> f32 {
  let uniformTrans = select(1.0, clamp(oceanAtmo.cloudShadowParams.w, 0.0, 1.0), oceanAtmo.cloudShadowParams.w > 0.0);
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
fn sampleOceanOctSkyProbe(reflectDir: vec3<f32>, east: vec3<f32>, north: vec3<f32>, upDir: vec3<f32>) -> vec4<f32> {
  if (oceanAtmo.octSkyZenithTint.w <= 0.0) { return vec4<f32>(0.0, 0.0, 0.0, 0.0); }
  let e = dot(reflectDir, east); let n = dot(reflectDir, north); let u = max(dot(reflectDir, upDir), 0.0);
  let invL1 = 1.0 / max(abs(e) + abs(n) + abs(u), 1.0e-6);
  let gx = clamp((e * invL1 * 0.5 + 0.5) * 3.0, 0.0, 3.0); let gy = clamp((n * invL1 * 0.5 + 0.5) * 3.0, 0.0, 3.0);
  let wx = vec4<f32>(max(0.0, 1.0 - abs(gx - 0.0)), max(0.0, 1.0 - abs(gx - 1.0)), max(0.0, 1.0 - abs(gx - 2.0)), max(0.0, 1.0 - abs(gx - 3.0)));
  let wy = vec4<f32>(max(0.0, 1.0 - abs(gy - 0.0)), max(0.0, 1.0 - abs(gy - 1.0)), max(0.0, 1.0 - abs(gy - 2.0)), max(0.0, 1.0 - abs(gy - 3.0)));
  let rowVals = vec4<f32>(dot(oceanAtmo.octSkyRow0, wx), dot(oceanAtmo.octSkyRow1, wx), dot(oceanAtmo.octSkyRow2, wx), dot(oceanAtmo.octSkyRow3, wx));
  let skyTint = oceanAtmo.octSkyHorizonTint.xyz + (oceanAtmo.octSkyZenithTint.xyz - oceanAtmo.octSkyHorizonTint.xyz) * clamp(u, 0.0, 1.0);
  return vec4<f32>(skyTint * max(dot(rowVals, wy), 0.0), clamp(oceanAtmo.octSkyZenithTint.w, 0.0, 1.0));
}

fn evaluateNocturnalStarGlint(reflectDir: vec3<f32>, worldNormal: vec3<f32>, viewDir: vec3<f32>, upDir: vec3<f32>, roughness: f32, starIntensity: f32, siderealPhase: f32) -> vec3<f32> {
  if (starIntensity <= 0.0 || dot(worldNormal, viewDir) <= 0.0 || dot(reflectDir, upDir) <= 0.01) { return vec3<f32>(0.0, 0.0, 0.0); }
  let calmGate = 1.0 - smoothstep(0.03, 0.22, roughness); if (calmGate <= 0.0) { return vec3<f32>(0.0, 0.0, 0.0); }
  let cosP = cos(siderealPhase); let sinP = sin(siderealPhase);
  let celDir = normalize(vec3<f32>(reflectDir.x * cosP - reflectDir.y * sinP, reflectDir.x * sinP + reflectDir.y * cosP, reflectDir.z));
  let invL1 = 1.0 / max(abs(celDir.x) + abs(celDir.y) + abs(celDir.z), 1.0e-6); let ox0 = celDir.x * invL1; let oy0 = celDir.y * invL1;
  let octX = select(ox0, (1.0 - abs(oy0)) * select(-1.0, 1.0, ox0 >= 0.0), celDir.z < 0.0); let octY = select(oy0, (1.0 - abs(ox0)) * select(-1.0, 1.0, oy0 >= 0.0), celDir.z < 0.0);
  let cellId = floor((vec2<f32>(octX, octY) * 0.5 + vec2<f32>(0.5, 0.5)) * 34.0);
  let r1 = sin(dot(cellId, vec2<f32>(127.1, 311.7))) * 43758.5453; let r2 = sin(dot(cellId, vec2<f32>(269.5, 183.3))) * 43758.5453; let r3 = sin(dot(cellId, vec2<f32>(419.2, 371.9))) * 43758.5453;
  let h1 = r1 - floor(r1); let h2 = r2 - floor(r2); let h3 = r3 - floor(r3); let presence = smoothstep(0.50, 0.995, h1);
  if (presence <= 0.0) { return vec3<f32>(0.0, 0.0, 0.0); }
  let starOct = ((cellId + vec2<f32>(0.22 + 0.56 * h2, 0.22 + 0.56 * h3)) / 34.0) * 2.0 - vec2<f32>(1.0, 1.0); let sz = 1.0 - abs(starOct.x) - abs(starOct.y);
  let sx = select(starOct.x, (1.0 - abs(starOct.y)) * select(-1.0, 1.0, starOct.x >= 0.0), sz < 0.0); let sy = select(starOct.y, (1.0 - abs(starOct.x)) * select(-1.0, 1.0, starOct.y >= 0.0), sz < 0.0);
  let starCel = normalize(vec3<f32>(sx, sy, sz)); let starWorld = vec3<f32>(starCel.x * cosP + starCel.y * sinP, -starCel.x * sinP + starCel.y * cosP, starCel.z);
  let sinElev = clamp(dot(starWorld, upDir), 0.0, 1.0); if (sinElev <= 0.015) { return vec3<f32>(0.0, 0.0, 0.0); }
  let elevDeg = max((1.57079633 - sqrt(max(0.0, 1.0 - sinElev)) * (1.5707288 + sinElev * (-0.2121144 + sinElev * (0.0742610 - 0.0187293 * sinElev)))) * 57.2957795, 0.0);
  let airmass = clamp(1.0 / max(sinElev + 0.50572 * exp2(-1.6364 * log2(elevDeg + 6.07995)), 0.026), 1.0, 38.0);
  let slantTrans = exp2(-vec3<f32>(0.068, 0.118, 0.215) * (max(airmass - 1.0, 0.0) * INV_LN2)); let horizonGate = smoothstep(0.015, 0.08, sinElev);
  let scintAmp = clamp(0.06 * min(exp2(0.8333333 * log2(airmass)), 6.0), 0.0, 0.36) * smoothstep(0.0, 0.001, abs(siderealPhase));
  let scintillation = max(1.0 + scintAmp * sin(siderealPhase * 380.0 + h1 * 37.7 + h2 * 19.3) * cos(siderealPhase * 230.0 - h3 * 29.1), 0.25);
  let coneSigma = 0.0022 + roughness * 0.045; let lobe = exp2(-max(1.0 - dot(reflectDir, starWorld), 0.0) / max(coneSigma * coneSigma, 1.0e-7) * INV_LN2);
  let bv = clamp(h3, 0.0, 1.0); let hotTint = vec3<f32>(0.74, 0.86, 1.0) + (vec3<f32>(1.0, 0.97, 0.90) - vec3<f32>(0.74, 0.86, 1.0)) * clamp(bv * 2.0, 0.0, 1.0);
  let starTint = hotTint + (vec3<f32>(1.0, 0.78, 0.56) - hotTint) * clamp(bv * 2.0 - 1.0, 0.0, 1.0);
  return starTint * slantTrans * ((0.18 + 1.65 * presence * presence) * lobe * calmGate * horizonGate * scintillation * starIntensity);
}
fn evaluateNocturnalLunarGlareAttenuation(reflectDir: vec3<f32>, moonDir: vec3<f32>, moonPhaseWeight: f32, upDir: vec3<f32>) -> f32 {
  let phase = clamp(moonPhaseWeight, 0.0, 1.0); if (phase <= 1.0e-4 || dot(moonDir, moonDir) <= 1.0e-6) { return 1.0; }
  let moonN = normalize(moonDir); let moonUp = smoothstep(0.0, 0.0871557, dot(upDir, moonN)); if (moonUp <= 0.0) { return 1.0; }
  let cosSep = clamp(dot(normalize(reflectDir), moonN), -1.0, 1.0); if (cosSep <= 0.0) { return 1.0; }
  let sinHalf2 = max(0.5 * (1.0 - cosSep), 0.0); let theta2 = 4.0 * sinHalf2 * (1.0 + 0.3333333 * sinHalf2);
  let stiles = (0.018 / (theta2 + 0.0022)) * (cosSep * cosSep); return 1.0 / (1.0 + clamp(stiles * phase * moonUp, 0.0, 12.0));
}
fn evaluateCoastalNightGlowReflection(coastalGlowIntensity: f32, bathyDepth: f32, fresnel: f32, worldNormal: vec3<f32>, upDir: vec3<f32>, viewDir: vec3<f32>, nightGate: f32, cloudTransmittance: f32, eyeDist: f32) -> vec3<f32> {
  if (coastalGlowIntensity <= 0.0 || nightGate <= 1.0e-4 || eyeDist >= 32000.0) { return vec3<f32>(0.0, 0.0, 0.0); }
  let shoreGate = select(0.35, 1.0 - smoothstep(6.0, 95.0, max(bathyDepth, 0.0)), bathyDepth > 0.0) * (1.0 - smoothstep(1500.0, 28000.0, eyeDist));
  let viewHorizRaw = viewDir - upDir * dot(viewDir, upDir); let viewHorizLen = length(viewHorizRaw);
  let viewHoriz = select(upDir, viewHorizRaw / max(viewHorizLen, 1.0e-5), viewHorizLen > 1.0e-4);
  let streakBoost = 1.0 + 3.4 * clamp(abs(dot(worldNormal - upDir, viewHoriz)) * 5.5, 0.0, 1.0);
  return vec3<f32>(1.0, 0.72, 0.38) * (coastalGlowIntensity * shoreGate * clamp(fresnel, 0.02, 1.0) * streakBoost * clamp(nightGate, 0.0, 1.0) * clamp(cloudTransmittance, 0.15, 1.0) * 0.22);
}
fn evaluateNocturnalHorizonHazeSeparation(baseColor: vec3<f32>, eyeDist: f32, skyUp: f32, fresnel: f32, sunElev: f32) -> vec3<f32> {
  let noctWeight = 1.0 - smoothstep(-0.14, 0.02, sunElev);
  if (noctWeight <= 1.0e-4) { return baseColor; }
  let farAerial = smoothstep(2000.0, 35000.0, max(eyeDist, 0.0));
  let nearDarkKeep = 1.0 - 0.32 * noctWeight * (1.0 - farAerial) * (1.0 - smoothstep(0.0, 0.35, skyUp));
  let horizonBand = (1.0 - smoothstep(0.0, 0.28, skyUp)) * farAerial * noctWeight * clamp(fresnel, 0.02, 1.0);
  return baseColor * nearDarkKeep + vec3<f32>(0.016, 0.024, 0.044) * horizonBand;
}
fn evaluatePade56Sigmoid(x: f32) -> f32 {
  let z = (clamp(x, 0.0, 1.0) - 0.5) * 6.0; let z2 = z * z;
  return clamp(0.5 + ((z * (1.0 + z2 * (0.12121212 + z2 * 0.002020202))) / (1.0 + z2 * (0.45454545 + z2 * (0.02020202 + z2 * 0.0000962001)))) * 0.50249617, 0.0, 1.0);
}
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
  return vec4<f32>(catspaw * 0.064 * chopFactor, swellGroup, whitecapGate, meso * 0.14 * min(chopFactor, 1.0));
}
fn evaluateOceanMacroAo(dispY: f32, slopeVar: f32, worldNormal: vec3<f32>, sunDir: vec3<f32>, swellGroup: f32, chopFactor: f32, aoGain: f32, fade: f32) -> vec2<f32> {
  let w = clamp(chopFactor * aoGain * fade, 0.0, 1.25);
  if (w <= 1.0e-4) { return vec2<f32>(1.0, 1.0); }
  let troughNorm = clamp(-dispY / max(0.32 + 0.75 * chopFactor, 0.25), 0.0, 1.5);
  let skyAo = clamp(1.0 - (0.34 * troughNorm + 0.24 * clamp(sqrt(max(slopeVar, 0.0)), 0.0, 1.2)) * swellGroup * w, 0.46, 1.0);
  let sunShadow = clamp(1.0 - 0.30 * (1.0 - smoothstep(-0.22, 0.24, dot(worldNormal, sunDir) + 0.18 * dispY)) * w, 0.62, 1.0);
  return vec2<f32>(skyAo, sunShadow);
}

fn evaluateOceanWaterBodyOptics(shallowColor: vec3<f32>, deepColor: vec3<f32>, sunElev: f32, columnSlant: f32, bathyDepth: f32, bathyJerlov: f32, fresnel: f32, crestElevation: f32, fade: f32, altitudeHandover: f32) -> vec3<f32> {
  let sh = OceanHalf3(clamp(shallowColor, vec3<f32>(-65000.0), vec3<f32>(65000.0)));
  let dh = OceanHalf3(clamp(deepColor, vec3<f32>(-65000.0), vec3<f32>(65000.0)));
  let shallowShelfBoost = select(OceanHalf(1.0), OceanHalf(1.0) + (OceanHalf(1.0) - smoothstep(OceanHalf(4.0), OceanHalf(85.0), OceanHalf(clamp(bathyDepth, 0.0, 200.0)))) * (OceanHalf(0.45) - OceanHalf(clamp(bathyJerlov, 0.0, 5.0)) * OceanHalf(0.05)), bathyDepth > 0.0);
  let gordonScatter = sh * (OceanHalf(1.0) - exp(OceanHalf(-0.28) * OceanHalf(clamp(columnSlant, 1.0, 4.5)))) * (OceanHalf(0.35) + OceanHalf(0.65) * OceanHalf(clamp(max(sunElev, 0.0), 0.0, 1.0))) * (OceanHalf(1.0) - OceanHalf(clamp(fresnel, 0.0, 1.0))) * OceanHalf(0.22) * shallowShelfBoost;
  let crestToTroughTranslucency = mix(OceanHalf3(OceanHalf(-0.006), OceanHalf(-0.012), OceanHalf(-0.018)), OceanHalf3(OceanHalf(0.024), OceanHalf(0.26), OceanHalf(0.34)), OceanHalf(clamp(crestElevation, 0.0, 1.0))) * OceanHalf(clamp(fade * altitudeHandover, 0.0, 1.0));
  return vec3<f32>(dh + gordonScatter + crestToTroughTranslucency);
}

fn evaluateOceanSkyAndSubsurfaceOptics(shallowColor: vec3<f32>, deepColor: vec3<f32>, sunElev: f32, skyUp: f32, columnSlant: f32, bathyDepth: f32, bathyJerlov: f32, fresnel: f32, nDotV: f32, vDotNegL: f32, broadForward: f32, crestElevation: f32, fade: f32, altitudeHandover: f32, backdropRadiance: vec3<f32>, backdropMix: f32) -> vec3<f32> {
  let body = evaluateOceanWaterBodyOptics(shallowColor, deepColor, sunElev, columnSlant, bathyDepth, bathyJerlov, fresnel, crestElevation, fade, altitudeHandover);
  let sh = OceanHalf3(clamp(shallowColor, vec3<f32>(-65000.0), vec3<f32>(65000.0)));
  let sunH = OceanHalf(clamp(sunElev, -1.0, 1.0)); let skyUpH = OceanHalf(clamp(skyUp, 0.0, 1.0)); let fresnelH = OceanHalf(clamp(fresnel, 0.0, 1.0));
  let vnlH = OceanHalf(clamp(vDotNegL, 0.0, 1.0)); let bfH = OceanHalf(clamp(broadForward, 0.0, 2.0));
  let dayH = smoothstep(OceanHalf(-0.08), OceanHalf(0.18), sunH);
  let twiH = smoothstep(OceanHalf(-0.22), OceanHalf(-0.02), sunH) * (OceanHalf(1.0) - smoothstep(OceanHalf(0.02), OceanHalf(0.24), sunH));
  let zenithH = mix(OceanHalf3(OceanHalf(0.02), OceanHalf(0.04), OceanHalf(0.09)), OceanHalf3(OceanHalf(0.55), OceanHalf(0.72), OceanHalf(0.92)), dayH) + OceanHalf3(OceanHalf(0.42), OceanHalf(0.18), OceanHalf(0.08)) * twiH;
  let horizonConeGate = (OceanHalf(1.0) - smoothstep(OceanHalf(0.0), OceanHalf(0.16), skyUpH)) * (OceanHalf(0.35) + OceanHalf(0.65) * dayH);
  let skyColor = mix(mix(sh, mix(OceanHalf3(OceanHalf(0.08), OceanHalf(0.18), OceanHalf(0.12)), sh, OceanHalf(0.65)), horizonConeGate), zenithH, skyUpH);
  let vnl2 = vnlH * vnlH;
  let sssFactor = f32((OceanHalf(1.0) - OceanHalf(clamp(nDotV, 0.0, 1.0))) * (vnl2 * vnl2 * OceanHalf(0.16) + bfH * bfH * OceanHalf(0.12)) * (OceanHalf(1.0) + OceanHalf(clamp(crestElevation, 0.0, 1.5))) * (OceanHalf(1.0) - fresnelH * OceanHalf(0.5)) * OceanHalf(clamp(fade * altitudeHandover, 0.0, 1.0)));
  let underH = mix(OceanHalf3(clamp(body, vec3<f32>(-65000.0), vec3<f32>(65000.0))), OceanHalf3(clamp(backdropRadiance, vec3<f32>(-65000.0), vec3<f32>(65000.0))), OceanHalf(clamp(backdropMix, 0.0, 1.0)));
  return vec3<f32>(mix(underH, skyColor, fresnelH)) + vec3<f32>(0.05, 0.25, 0.35) * sssFactor;
}

fn composeOceanSurfaceAlpha(closeAlpha: f32, foam: f32, edgeAlpha: f32, backdropValid: bool) -> f32 {
  let fallbackAlpha = clamp(closeAlpha + foam * 0.85, 0.28, 1.0) * edgeAlpha;
  let surfaceAlpha = select(fallbackAlpha, edgeAlpha, backdropValid);
  return surfaceAlpha;
}

//>>ifdef OCEAN_ELLIPSOIDAL_CDLOD
fn evaluateCdlodVertex(gridUv: vec2<f32>, instanceIdx: u32) -> VertexOutput {
  var out: VertexOutput;
  let node = cdlodNodes[instanceIdx];
  let centerLon = node.geoRect.x; let centerLat = node.geoRect.y; let spanLon = node.geoRect.z; let spanLat = node.geoRect.w;
  let anchorRte = (node.centerHighAndLevel.xyz - camera.encodedCameraHigh) + (node.centerLowAndPad.xyz - camera.encodedCameraLow);
  let rawDist = length(anchorRte + evaluateWgs84HalfAngleOffset(centerLon, centerLat, (gridUv.x - 0.5) * spanLon, (gridUv.y - 0.5) * spanLat));
  let morphFactor = clamp((rawDist - node.morphAndRelCam.x) / max(node.morphAndRelCam.y - node.morphAndRelCam.x, 1.0e-3), 0.0, 1.0);
  let gx = round(gridUv.x * 64.0); let gy = round(gridUv.y * 64.0);
  let baseMorphUv = vec2<f32>((gx - morphFactor * (gx - 2.0 * floor(gx * 0.5))) / 64.0, (gy - morphFactor * (gy - 2.0 * floor(gy * 0.5))) / 64.0);
  let minSpanM = max(min(spanLon * 6378137.0 * max(cos(centerLat), 0.15), spanLat * 6378137.0), 1.0);
  let borderOverlap = clamp(0.24 / minSpanM, 0.0008, 0.015);
  let morphedUv = baseMorphUv + vec2<f32>(select(0.0, -borderOverlap, gx <= 0.5) + select(0.0, borderOverlap, gx >= 63.5), select(0.0, -borderOverlap, gy <= 0.5) + select(0.0, borderOverlap, gy >= 63.5));
  let outerSkirtDrop = select(0.0, 0.025, gx <= 0.5 || gx >= 63.5 || gy <= 0.5 || gy >= 63.5);
  let dLon = (morphedUv.x - 0.5) * spanLon; let dLat = (morphedUv.y - 0.5) * spanLat;
  let surfOffset = evaluateWgs84HalfAngleOffset(centerLon, centerLat, dLon, dLat);
  let lon = centerLon + dLon; let lat = centerLat + dLat;
  let sinLon = sin(lon); let cosLon = cos(lon); let sinLat = sin(lat); let cosLat = cos(lat);
  let localEast = vec3<f32>(-sinLon, cosLon, 0.0);
  let localNorth = vec3<f32>(-sinLat * cosLon, -sinLat * sinLon, cosLat);
  let localUp = vec3<f32>(cosLat * cosLon, cosLat * sinLon, sinLat);
  let cornerHeightM = mix(mix(node.cornerHeights.x, node.cornerHeights.y, clamp(morphedUv.x, 0.0, 1.0)), mix(node.cornerHeights.z, node.cornerHeights.w, clamp(morphedUv.x, 0.0, 1.0)), clamp(morphedUv.y, 0.0, 1.0));
  let basePosRelEye = anchorRte + surfOffset + localUp * cornerHeightM;
  let eyeDist = length(basePosRelEye);
  let relLon = node.morphAndRelCam.z + dLon; let relLat = node.morphAndRelCam.w + dLat;
  let localEastM = relLon * 6378137.0 * max(cos(lat - relLat), 0.15); let localNorthM = relLat * 6378137.0;
  let uv = vec2<f32>(localEastM, localNorthM) / max(ocean.patchL, 1.0) + ocean.uvOffset;
  let detailFade = 1.0 - smoothstep(180.0, 2200.0, eyeDist);
  let disp = sampleMultiBandDispCdlod(uv, detailFade, max(eyeDist * 0.0035, 0.25));
  let fadeLin = clamp((eyeDist - ocean.waveFadeNear) / max(ocean.waveFadeFar - ocean.waveFadeNear, 1.0), 0.0, 1.0);
  let hullMask = evaluateHullExclusionMask(basePosRelEye);
  let amp = pow(1.0 - fadeLin, 5.0) * hullMask;
  let wakeVertex = evaluateVesselWakes(basePosRelEye, detailFade);
  let sweVertex = sampleCoastalSweSurface(localEastM, localNorthM);
  let poleGate = smoothstep(0.0, 0.06, max(cosLat, 0.0));
  let posRelEye = basePosRelEye + localEast * (disp.x * amp * poleGate) + localNorth * (disp.z * amp * poleGate) + localUp * ((disp.y + wakeVertex.x + sweVertex.x - outerSkirtDrop) * amp);
  out.position = camera.mvpRelativeToEye * vec4<f32>(posRelEye, 1.0);
  out.uv = uv; out.posRelEye = posRelEye; out.fade = amp;
  out.localEast = localEast; out.localNorth = localNorth; out.localUp = localUp; out.hullMask = hullMask;
  //>>ifdef LOG_DEPTH
  out.v_logDepth = csm_vertexLogDepth(out.position, camera.logDepthNearFar.x);
  out.position = csm_updatePositionDepth(out.position);
  //>>endif
  return out;
}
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
  let e = e0 + disp.x * amp; let n = n0 + disp.z * amp;
  let drop = -(e0 * e0 + n0 * n0) * 0.5 * ocean.invRadius;
  var highDiff = ocean.anchorHigh - camera.encodedCameraHigh;
  if (length(highDiff) == 0.0) { highDiff = vec3<f32>(0.0); }
  let lowDiff = ocean.anchorLow - camera.encodedCameraLow;
  let basePosRelEye = highDiff + lowDiff + ocean.east * e + ocean.north * n + ocean.up * drop;
  let wakeRaw = evaluateVesselWakes(basePosRelEye, detailFade);
  let sweVertex = sampleCoastalSweSurface(e0, n0);
  let wakeVertex = vec2<f32>(wakeRaw.x + sweVertex.x, wakeRaw.y);
  let up = (disp.y + wakeVertex.x) * amp + drop;
  let posRelEye = highDiff + lowDiff + ocean.east * e + ocean.north * n + ocean.up * up;
  out.position = camera.mvpRelativeToEye * vec4<f32>(posRelEye, 1.0);
  out.uv = uv; out.posRelEye = posRelEye; out.fade = amp;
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
fn fresnelDielectric(cosI: f32, eta: f32) -> f32 {
  let c = clamp(cosI, 0.0, 1.0); let sin2T = (1.0 - c * c) / (eta * eta);
  if (sin2T >= 1.0) { return 1.0; }
  let cosT = sqrt(max(0.0, 1.0 - sin2T));
  let rS = (c - eta * cosT) / max(c + eta * cosT, 1.0e-5); let rP = (eta * c - cosT) / max(eta * c + cosT, 1.0e-5);
  return clamp(0.5 * (rS * rS + rP * rP), 0.0, 1.0);
}
fn evaluateCapillaryDispersionSlope(uv: vec2<f32>, simTime: f32, detailFade: f32, capGate: f32) -> vec2<f32> {
  let w = detailFade * capGate; if (w <= 1.0e-3) { return vec2<f32>(0.0, 0.0); }
  let planeM = (uv - ocean.uvOffset) * max(ocean.patchL, 1.0);
  let pA = vec2<f32>(planeM.x * 0.90631 - planeM.y * 0.42262, planeM.x * 0.42262 + planeM.y * 0.90631);
  let pB = vec2<f32>(planeM.x * 0.76604 + planeM.y * 0.64279, -planeM.x * 0.64279 + planeM.y * 0.76604);
  let wA = sqrt(9.81 * 52.0 + 7.4e-5 * 52.0 * 52.0 * 52.0); let wB = sqrt(9.81 * 96.0 + 7.4e-5 * 96.0 * 96.0 * 96.0);
  let wC = sqrt(9.81 * 210.0 + 7.4e-5 * 210.0 * 210.0 * 210.0); let wD = sqrt(9.81 * 480.0 + 7.4e-5 * 480.0 * 480.0 * 480.0);
  let cA = vec2<f32>(cos(pA.x * 52.0 - simTime * wA), sin(pA.y * 58.0 - simTime * wA * 1.05)) * 0.018;
  let cB = vec2<f32>(sin(pB.x * 96.0 - simTime * wB), cos(pB.y * 108.0 + simTime * wB * 0.94)) * 0.011 * smoothstep(0.35, 0.95, detailFade);
  // Steepness-weighted 4 mm - 12.5 cm capillary glitter bands (omega^2 = g*k + sigma/rho*k^3)
  let glitterFade = smoothstep(0.45, 0.98, detailFade);
  let cC = vec2<f32>(cos(pA.y * 210.0 - simTime * wC), sin(pA.x * 232.0 + simTime * wC * 0.97)) * 0.0065 * glitterFade;
  let cD = vec2<f32>(sin(pB.x * 480.0 - simTime * wD * 0.85), cos(pB.y * 512.0 - simTime * wD)) * 0.0035 * glitterFade;
  return (cA + cB + cC + cD) * w;
}
fn evaluateBathymetricSurfAndSwash(bathyDepth: f32, localEastM: f32, localNorthM: f32, windUnitEN: vec2<f32>, chopFactor: f32, simTime: f32, detailFade: f32) -> vec4<f32> {
  if (bathyDepth <= 0.02 || bathyDepth >= 80.0 || chopFactor <= 1.0e-4) { return vec4<f32>(0.0, 0.0, 0.0, 0.0); }
  let dSafe = max(bathyDepth, 0.15); let kShoal = clamp(sqrt(sqrt(12.0 / max(dSafe, 0.25))), 1.0, 2.65);
  let waveH = clamp(0.45 * chopFactor * kShoal, 0.05, 4.2); let breakGamma = waveH / dSafe;
  let breakOnset = smoothstep(0.52, 0.86, breakGamma) * (1.0 - smoothstep(32.0, 80.0, bathyDepth));
  let shoreS = clamp(0.035 + 0.045 * (1.0 - smoothstep(0.5, 14.0, bathyDepth)), 0.02, 0.12);
  let iribarren = shoreS / max(sqrt(waveH / 68.0), 0.04);
  let alongShore = dot(vec2<f32>(localEastM, localNorthM), vec2<f32>(-windUnitEN.y, windUnitEN.x)); let crossShore = dot(vec2<f32>(localEastM, localNorthM), windUnitEN);
  let eikonalPhase = simTime * 0.125 - (2.0 * sqrt(dSafe)) / max(shoreS * 3.132 * 8.0, 0.35) + crossShore * 0.042;
  let groupMod = 0.62 + 0.38 * sin(eikonalPhase * 1.1424 + alongShore * 0.0085); let ph = eikonalPhase * 6.2831853;
  let crestRaw = max(0.0, sin(ph + 0.55 * sin(ph))); let crest4 = (crestRaw * crestRaw) * (crestRaw * crestRaw);
  let surfFoam = clamp(crest4 * breakOnset * groupMod * 0.92, 0.0, 0.95);
  let plungeLip = cos(ph) * smoothstep(0.45, 1.35, iribarren) * breakOnset * 0.28 * (0.35 + 0.65 * detailFade);
  let huntRunup = clamp(shoreS * sqrt(max(waveH * 68.0, 0.04)), 0.12, 1.85);
  let swashBand = (1.0 - smoothstep(0.02, huntRunup, bathyDepth)) * (0.35 + 0.65 * detailFade); let swashCyc = fract(simTime / 4.8 + alongShore * 0.003);
  let uQuad = select(1.0 - ((swashCyc - 0.35) / 0.65) * ((swashCyc - 0.35) / 0.65), 1.0 - ((0.35 - swashCyc) / 0.35) * ((0.35 - swashCyc) / 0.35), swashCyc < 0.35);
  return vec4<f32>(surfFoam, plungeLip, clamp(swashBand * exp(-max(swashCyc - 0.35, 0.0) * 3.0) * max(uQuad, 0.0), 0.0, 1.0), clamp(swashBand * exp(-swashCyc * 0.40), 0.0, 1.0));
}
fn assembleOceanWorldNormal(slopeSample: vec4<f32>, dispCenter: vec4<f32>, detailFade: f32, detailScale: f32, fade: f32, east: vec3<f32>, north: vec3<f32>, up: vec3<f32>) -> vec3<f32> {
  let cascadeRippleE = dispCenter.x * 0.08 * detailFade; let cascadeRippleN = dispCenter.z * 0.08 * detailFade;
  let nLocal = normalize(vec3<f32>(-(slopeSample.x + cascadeRippleE) * detailScale * fade, -(slopeSample.y + cascadeRippleN) * detailScale * fade, 1.0));
  return normalize(east * nLocal.x + north * nLocal.y + up * nLocal.z);
}
fn evaluateFoamLace(uv: vec2<f32>, detailFade: f32) -> f32 {
  let p = uv - floor(uv); let qA = p * 16.0; let iA = floor(qA); let fA = qA - iA;
  let hAx = sin(dot(iA, vec2<f32>(127.1, 311.7))) * 43758.5453; let hAy = sin(dot(iA, vec2<f32>(269.5, 183.3))) * 43758.5453;
  let dA = length(fA - vec2<f32>(0.22 + 0.56 * (hAx - floor(hAx)), 0.22 + 0.56 * (hAy - floor(hAy))));
  let qB = qA + vec2<f32>(0.5, 0.5); let iBRaw = floor(qB); let iB = iBRaw - floor(iBRaw * 0.0625) * 16.0; let fB = qB - iBRaw;
  let hBx = sin(dot(iB, vec2<f32>(419.2, 371.9))) * 43758.5453; let hBy = sin(dot(iB, vec2<f32>(113.5, 271.9))) * 43758.5453;
  let dB = length(fB - vec2<f32>(0.22 + 0.56 * (hBx - floor(hBx)), 0.22 + 0.56 * (hBy - floor(hBy))));
  let qC = p * 48.0; let iC = floor(qC); let fC = qC - iC;
  let hCx = sin(dot(iC, vec2<f32>(173.3, 241.7))) * 43758.5453; let hCy = sin(dot(iC, vec2<f32>(359.1, 149.3))) * 43758.5453;
  let dC = length(fC - vec2<f32>(0.22 + 0.56 * (hCx - floor(hCx)), 0.22 + 0.56 * (hCy - floor(hCy))));
  let qD = p * 120.0; let iD = floor(qD); let fD = qD - iD;
  let hDx = sin(dot(iD, vec2<f32>(97.7, 293.1))) * 43758.5453; let hDy = sin(dot(iD, vec2<f32>(331.9, 181.3))) * 43758.5453;
  let dD = length(fD - vec2<f32>(0.24 + 0.52 * (hDx - floor(hDx)), 0.24 + 0.52 * (hDy - floor(hDy))));
  let hole15 = 1.0 - 0.72 * (1.0 - smoothstep(0.11, 0.34, min(dA, dB))); let hole05 = 1.0 - 0.46 * (1.0 - smoothstep(0.10, 0.30, dC));
  let hole02 = 1.0 - 0.30 * (1.0 - smoothstep(0.09, 0.26, dD)) * smoothstep(0.35, 0.90, detailFade);
  return 1.0 + (clamp(hole15 * hole05 * hole02 * 1.48, 0.20, 1.32) - 1.0) * detailFade;
}
fn evaluateAeratedPlumeAndWhitecap(waterColor: vec3<f32>, shallowColor: vec3<f32>, foam: f32, persistentFoam: f32, sunElev: f32, cloudTransmittance: f32) -> vec3<f32> {
  let cloudT = clamp(cloudTransmittance, 0.0, 1.0); let illum = 0.28 + 0.72 * smoothstep(-0.08, 0.24, sunElev) * (0.38 + 0.62 * cloudT);
  let plumeMask = clamp(persistentFoam * (1.0 - 0.65 * clamp(foam, 0.0, 1.0)) * 0.72, 0.0, 0.75);
  let withPlume = waterColor + ((shallowColor * 0.55 + vec3<f32>(0.16, 0.46, 0.50)) * illum - waterColor) * plumeMask;
  let whitecapAlbedo = vec3<f32>(0.92, 0.95, 0.97) * (0.42 + 0.58 * smoothstep(-0.12, 0.22, sunElev) * (0.45 + 0.55 * cloudT));
  return withPlume + (whitecapAlbedo - withPlume) * evaluatePade56Sigmoid(clamp(foam, 0.0, 1.0));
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

fn evaluateFlightAltitudeEnvReflection(baseColor: vec3<f32>, octSkyProbe: vec4<f32>, fallbackSky: vec3<f32>, fresnel: f32, macroAoX: f32, eyeDist: f32) -> vec3<f32> {
  if (octSkyProbe.w <= 0.0) { return baseColor; } return max(baseColor + (octSkyProbe.xyz - fallbackSky) * (fresnel * octSkyProbe.w * macroAoX * (1.0 + 0.35 * smoothstep(700.0, 10000.0, eyeDist))), vec3<f32>(0.0)); }

fn shadeOceanFragment(input: VertexOutput) -> OceanShadedFragment {
  let eyeDist = length(input.posRelEye); let detailFade = 1.0 - smoothstep(180.0, 2200.0, eyeDist);
  let altitudeHandover = 1.0 - smoothstep(3000.0, 12000.0, eyeDist);
  var persistentFoam = 0.0; var foamFreshness = 1.0;
  if (ocean.foamStrength > 0.0 && altitudeHandover > 1.0e-3) {
    //>>ifdef OCEAN_ELLIPSOIDAL_CDLOD
    persistentFoam = samplePersistentFoamCdlod(input.uv, detailFade) * select(0.0, 1.0, ocean.foamStrength > 0.0); foamFreshness = sampleFoamFreshnessCdlod(input.uv, detailFade);
    //>>else
    persistentFoam = samplePersistentFoam(input.uv, detailFade) * select(0.0, 1.0, ocean.foamStrength > 0.0); foamFreshness = sampleFoamFreshness(input.uv, detailFade);
    //>>endif
  }
  //>>ifdef OCEAN_ELLIPSOIDAL_CDLOD
  let surfEast = normalize(input.localEast); let surfNorth = normalize(input.localNorth); let surfUp = normalize(input.localUp);
  let hullFoamGate = clamp(input.hullMask, 0.0, 1.0); let poleSlopeGate = smoothstep(0.0, 0.06, sqrt(max(1.0 - surfUp.z * surfUp.z, 0.0)));
  let rawSlopeSample0 = sampleMultiCascadeSlopeCdlod(input.uv, detailFade);
  let rawSlopeSample = vec4<f32>(rawSlopeSample0.x * poleSlopeGate, rawSlopeSample0.y * poleSlopeGate, rawSlopeSample0.z * poleSlopeGate, rawSlopeSample0.w);
  let dispCenter = sampleMultiBandDispCdlod(input.uv, detailFade, 0.0);
  //>>else
  let surfEast = ocean.east; let surfNorth = ocean.north; let surfUp = ocean.up; let hullFoamGate = 1.0;
  let rawSlopeSample = sampleMultiCascadeSlope(input.uv, detailFade); let dispCenter = sampleMultiBandDisp(input.uv, detailFade, 0.0);
  //>>endif
  let slopeSample = applyMarangoniCapillaryDamping(rawSlopeSample, persistentFoam, detailFade);
  let windDirEN = vec2<f32>(ocean._p0, ocean._p1); let windVecLen = length(windDirEN);
  let chopFactor = clamp(windVecLen - 1.0, 0.0, 1.5) * altitudeHandover;
  let windUnitEN = select(vec2<f32>(1.0, 0.0), windDirEN / max(windVecLen, 1.0e-5), windVecLen > 1.0e-5);
  let rawRainSlot = oceanAtmo.celestialStarAndRain.z; let aoSlotBlocks = floor(max(rawRainSlot, 0.0) * 0.25);
  let aoGain = select(select(1.0, 0.0, rawRainSlot < 0.0), aoSlotBlocks * 0.01, rawRainSlot >= 2.0);
  let rainDamp = select(1.0, clamp(abs(rawRainSlot) - select(0.0, aoSlotBlocks * 4.0, rawRainSlot >= 2.0), 0.25, 1.0), abs(rawRainSlot) > 1.0e-4);
  let macroState = evaluateOceanWeatherMacro(input.posRelEye, surfEast, surfNorth, windUnitEN, chopFactor, ocean.vesselWakeParams.z, rainDamp);
  let relShoreOrigin = input.posRelEye - ((ocean.anchorHigh - camera.encodedCameraHigh) + (ocean.anchorLow - camera.encodedCameraLow));
  let shoreEastM = dot(relShoreOrigin, surfEast); let shoreNorthM = dot(relShoreOrigin, surfNorth);
  let bathySurf = evaluateBathymetricSurfAndSwash(ocean.bathymetry.x, shoreEastM, shoreNorthM, windUnitEN, chopFactor, ocean.vesselWakeParams.z, detailFade);
  let wakeScroll = sampleWakeScrollField(relShoreOrigin, surfEast, surfNorth, detailFade);
  var activeSlope = vec4<f32>(slopeSample.x + wakeScroll.z * 0.25, slopeSample.y + wakeScroll.w * 0.25, slopeSample.z, slopeSample.w);
  if (chopFactor > 1.0e-4) {
    let deTileMix = clamp(chopFactor, 0.0, 1.0) * smoothstep(120.0, 680.0, eyeDist) * 0.45;
    let uvRot = vec2<f32>(input.uv.x * 0.65994 - input.uv.y * 0.44096 + 0.371, input.uv.x * 0.44096 + input.uv.y * 0.65994 - 0.219);
    let sRot = textureSampleLevel(SlopeMap, DisplacementSampler, uvRot, 0, computeCascadeMipLevel(eyeDist * 0.0035, resolvedCascadeLengths().x));
    let sUnrot = vec2<f32>(sRot.x * 0.83147 + sRot.y * 0.55557, -sRot.x * 0.55557 + sRot.y * 0.83147);
    let sx = mix(activeSlope.x, sUnrot.x, deTileMix) * macroState.y * rainDamp - windUnitEN.x * bathySurf.y;
    let sy = mix(activeSlope.y, sUnrot.y, deTileMix) * macroState.y * rainDamp - windUnitEN.y * bathySurf.y;
    let subV = max(0.0, slopeSample.z - (slopeSample.x * slopeSample.x + slopeSample.y * slopeSample.y)) * (macroState.y * macroState.y);
    activeSlope = vec4<f32>(sx, sy, sx * sx + sy * sy + subV, slopeSample.w * macroState.z); persistentFoam = clamp(persistentFoam * macroState.z, 0.0, 1.0);
  }
  let capDamp = 1.0 - 0.55 * clamp(persistentFoam, 0.0, 1.0) * clamp(detailFade, 0.0, 1.0);
  let capSlope = evaluateCapillaryDispersionSlope(input.uv, ocean.vesselWakeParams.z, detailFade, capDamp * rainDamp);
  activeSlope = vec4<f32>(activeSlope.x + capSlope.x, activeSlope.y + capSlope.y, activeSlope.z, activeSlope.w);
  let aerialFilter = 1.0 - 0.68 * smoothstep(1400.0, 3800.0, eyeDist);
  let dampedDisp = vec4<f32>(dispCenter.x * capDamp, dispCenter.y * macroState.y, dispCenter.z * capDamp, dispCenter.w * macroState.z);
  let worldNormal = assembleOceanWorldNormal(activeSlope, dampedDisp, detailFade, ocean.detailScale * aerialFilter, input.fade, surfEast, surfNorth, surfUp);
  let dNormalDx = dpdx(worldNormal); let dNormalDy = dpdy(worldNormal);
  let leanVariance = max(0.0, activeSlope.z - (activeSlope.x * activeSlope.x + activeSlope.y * activeSlope.y));
  let subpixelVariance = clamp(leanVariance * input.fade + (1.0 - aerialFilter) * clamp(activeSlope.x * activeSlope.x + activeSlope.y * activeSlope.y, 0.0, 0.18) + macroState.x * 0.08 + 0.5 * (dot(dNormalDx, dNormalDx) + dot(dNormalDy, dNormalDy)), 0.0, 1.0);
  let rainRoughBoost = clamp(oceanAtmo.celestialStarAndRain.w, 0.0, 0.08);
  let viewDir = normalize(-input.posRelEye); let rawNdotV = dot(worldNormal, viewDir); let nDotV = max(rawNdotV, 0.0);
  let rawFresnel = fresnelDielectric(nDotV, 1.333333);
  let fresnel = evaluateGrazingMaskedFresnel(rawFresnel, clamp(0.06 + rainRoughBoost + macroState.x + sqrt(max(subpixelVariance, 0.0)), 0.01, 1.0));
  //>>ifdef OCEAN_ELLIPSOIDAL_CDLOD
  var upDir: vec3<f32>; upDir = normalize(surfUp);
  //>>else
  let upDir = normalize(ocean.up);
  //>>endif
  let sunDir = normalize(ocean.sunDirection); let sunElev = dot(upDir, sunDir);
  let dayWeight = smoothstep(-0.08, 0.18, sunElev);
  let twilightWeight = smoothstep(-0.22, -0.02, sunElev) * (1.0 - smoothstep(0.02, 0.24, sunElev));
  let zenithSky = mix(vec3<f32>(0.02, 0.04, 0.09), vec3<f32>(0.55, 0.72, 0.92), dayWeight) + vec3<f32>(0.42, 0.18, 0.08) * twilightWeight;
  let reflectDir = reflect(-viewDir, worldNormal); let skyUp = clamp(dot(reflectDir, upDir), 0.0, 1.0);
  let refractedViewDir = refract(-viewDir, worldNormal, 0.75); let refractedCos = max(-dot(refractedViewDir, upDir), 0.12);
  let columnSlant = clamp(1.0 / refractedCos, 1.0, 4.5); let bathyDepth = ocean.bathymetry.x; let bathyJerlov = clamp(ocean.bathymetry.y, 0.0, 9.0);
  let cloudTransmittance = sampleOceanCloudTransmittance(input.posRelEye);
  let vDotNegL = max(dot(viewDir, -sunDir), 0.0) * cloudTransmittance; let broadForward = max(0.0, dot(sunDir, -viewDir) + 0.3);
  let crestElevation = clamp(max(dispCenter.y, 0.0) * 0.35, 0.0, 1.5) * (0.35 + 0.65 * cloudTransmittance);
  let shallowTintMeso = ocean.shallowColor * (1.0 + macroState.w); let deepColorMeso = ocean.deepColor * (1.0 - 0.5 * macroState.w);
  let deepWaterBody = evaluateOceanWaterBodyOptics(shallowTintMeso, deepColorMeso, sunElev, columnSlant, bathyDepth, bathyJerlov, fresnel, crestElevation * macroState.y * aerialFilter, input.fade, altitudeHandover);
  //>>ifdef LOG_DEPTH
  let fragLogDepth = input.v_logDepth;
  //>>else
  let fragLogDepth = 0.0;
  //>>endif
  let refractionBackdrop = sampleOceanRefractionStage(input.position, fragLogDepth, eyeDist, worldNormal, deepWaterBody, bathyJerlov);
  let backdropValid = refractionBackdrop.w > 0.5; let backdropMix = select(0.0, 1.0, backdropValid);
  let causticBackdrop = refractionBackdrop.xyz * evaluateChromaticHessianCaustics(dNormalDx, dNormalDy, worldNormal, sunDir, upDir, bathyDepth, bathyJerlov, backdropMix, cloudTransmittance, eyeDist);
  var color = evaluateOceanSkyAndSubsurfaceOptics(shallowTintMeso, deepColorMeso, sunElev, skyUp, columnSlant, bathyDepth, bathyJerlov, fresnel, nDotV, vDotNegL, broadForward * cloudTransmittance, crestElevation * macroState.y * aerialFilter, input.fade, altitudeHandover, causticBackdrop, backdropMix);
  let macroAo = evaluateOceanMacroAo(dampedDisp.y, activeSlope.z, worldNormal, sunDir, macroState.y, chopFactor, aoGain * aerialFilter, input.fade);
  color = color * mix(macroAo.x, 1.0, 0.28 * clamp(crestElevation, 0.0, 1.0));
  let octSkyProbe = sampleOceanOctSkyProbe(reflectDir, surfEast, surfNorth, upDir);
  color = evaluateFlightAltitudeEnvReflection(color, octSkyProbe, mix(shallowTintMeso, zenithSky, skyUp), fresnel, macroAo.x, eyeDist);
  color = evaluateNocturnalHorizonHazeSeparation(color, eyeDist, skyUp, fresnel, sunElev);
  let coastalNightGate = 1.0 - smoothstep(-CELESTIAL_NIGHT_BAND_SIN, CELESTIAL_NIGHT_BAND_SIN, sunElev);
  color = color + evaluateCoastalNightGlowReflection(camera._pad1, bathyDepth, fresnel, worldNormal, upDir, viewDir, coastalNightGate, cloudTransmittance, eyeDist);
  var baseRoughness = clamp(0.06 + rainRoughBoost + macroState.x, 0.02, 1.0);
  if (ocean.celestialEnable > 0.0) {
    let celestialRoughness = clamp(ocean.celestialRoughness + (1.0 - input.fade) * CELESTIAL_DISTANCE_ROUGHEN, CELESTIAL_MIN_ROUGHNESS, 1.0);
    baseRoughness = clamp(celestialRoughness + rainRoughBoost + macroState.x, CELESTIAL_MIN_ROUGHNESS, 1.0);
    let up = upDir; let nightGate = celestialNightGate(up, sunDir); let dayGate = 1.0 - nightGate;
    let sunAlpha = clamp(celestialRoughness * celestialRoughness + CELESTIAL_DISC_WIDEN * ocean.celestialSinAngularRadius, 0.0004, 1.0);
    let sunAniso = evaluateAnisotropicLeanGlintScale(worldNormal, viewDir, sunDir, surfEast, surfNorth, windDirEN, sunAlpha, subpixelVariance);
    let sunGlint = celestialGlint(worldNormal, viewDir, sunDir, celestialRoughness, ocean.celestialSinAngularRadius);
    let sunContribution = CELESTIAL_SUN_TINT * sunGlint * ocean.celestialSunIntensity * dayGate;
    let moonRiseGate = smoothstep(0.0, CELESTIAL_MOON_RISE_SIN, dot(up, ocean.moonDirection));
    let moonAlpha = clamp(celestialRoughness * celestialRoughness + CELESTIAL_DISC_WIDEN * ocean.celestialMoonSinAngularRadius, 0.0004, 1.0);
    let moonAniso = evaluateAnisotropicLeanGlintScale(worldNormal, viewDir, ocean.moonDirection, surfEast, surfNorth, windDirEN, moonAlpha, subpixelVariance);
    let moonGlint = celestialGlint(worldNormal, viewDir, ocean.moonDirection, celestialRoughness, ocean.celestialMoonSinAngularRadius);
    let moonContribution = CELESTIAL_MOON_TINT * moonGlint * ocean.celestialMoonIntensity * ocean.celestialMoonPhase * moonRiseGate * nightGate;
    color += sunContribution + moonContribution;
    let lunarVeil = evaluateNocturnalLunarGlareAttenuation(reflectDir, ocean.moonDirection, ocean.celestialMoonPhase * moonRiseGate, up);
    var starGlint = vec3<f32>(0.0, 0.0, 0.0);
    if (nightGate > 1.0e-4 && oceanAtmo.celestialStarAndRain.x > 1.0e-4 && lunarVeil > 1.0e-4 && cloudTransmittance > 1.0e-4 && nightGate * oceanAtmo.celestialStarAndRain.x * lunarVeil * cloudTransmittance > 2.0e-6) {
      starGlint = evaluateNocturnalStarGlint(reflectDir, worldNormal, viewDir, up, baseRoughness, oceanAtmo.celestialStarAndRain.x, oceanAtmo.celestialStarAndRain.y) * lunarVeil * nightGate * cloudTransmittance;
    }
    color = color - (sunContribution + moonContribution) + sunContribution * (sunAniso * cloudTransmittance * macroAo.y) + moonContribution * (moonAniso * macroAo.y) + starGlint;
  } else {
    let halfway = normalize(sunDir + viewDir);
    let spec = pow(max(dot(worldNormal, halfway), 0.0), 200.0);
    color += vec3<f32>(1.0, 0.98, 0.9) * spec * nDotV;
    color = color - vec3<f32>(1.0, 0.98, 0.9) * spec * nDotV * (1.0 - cloudTransmittance * macroAo.y);
  }
  var cascadeFoamLace = 1.0;
  if (ocean.foamStrength > 0.0 && detailFade > 1.0e-5 && altitudeHandover > 1.0e-3) { cascadeFoamLace = evaluateFoamLace(input.uv, detailFade); }
  let wakeRawFrag = evaluateVesselWakes(input.posRelEye, detailFade); let sweFrag = sampleCoastalSweSurface(shoreEastM, shoreNorthM);
  let shoalSurf = max(bathySurf.x, select(0.0, smoothstep(0.18, 0.85, 1.0 - clamp(length(refractionBackdrop.xyz - deepWaterBody) * 3.5, 0.0, 1.0)) * smoothstep(0.25, 0.95, 1.0 - clamp(bathyDepth * 0.22, 0.0, 1.0)) * chopFactor * 0.42, chopFactor > 1.0e-4 && backdropValid && bathyDepth > 0.05 && bathyDepth < 4.5));
  let wakeFragment = vec2<f32>(wakeRawFrag.x + wakeScroll.y * 0.35, max(max(blendCoastalSweSurfaceFoam(wakeRawFrag.y, sweFrag), shoalSurf), clamp(wakeScroll.x, 0.0, 1.0)));
  let foam = composeOceanFragmentFoam(persistentFoam, dispCenter, wakeFragment.y, ocean.foamStrength * mix(1.0, macroState.z, clamp(chopFactor, 0.0, 1.0)), cascadeFoamLace, input.fade, altitudeHandover) * hullFoamGate;
  let freshCrestBoost = clamp(max(foamFreshness, max(dispCenter.w, bathySurf.x)), 0.0, 1.0);
  let foamActive = clamp(foam * (0.68 + 0.36 * freshCrestBoost) + bathySurf.z * 0.32 * hullFoamGate, 0.0, 1.0);
  let agedPlumeFoam = persistentFoam * (1.32 - 0.52 * foamFreshness) * input.fade * altitudeHandover * hullFoamGate; let oneMinusNDotVOcean = 1.0 - nDotV;
  let crestSpindrift = vec3<f32>(0.76, 0.88, 0.96) * foamActive * (oneMinusNDotVOcean * oneMinusNDotVOcean * oneMinusNDotVOcean) * altitudeHandover * 0.24;
  color = evaluateAeratedPlumeAndWhitecap(color * (1.0 - 0.16 * bathySurf.w) + crestSpindrift, ocean.shallowColor, foamActive, agedPlumeFoam, sunElev, cloudTransmittance);
  let closeClarityFade = 1.0 - smoothstep(180.0, 3800.0, eyeDist);
  let waterTypeTurbidity = clamp((ocean.shallowColor.r * 2.4 + ocean.shallowColor.g * 1.1) / max(ocean.shallowColor.b, 0.08), 0.22, 0.92);
  let closeAlpha = mix(1.0, mix(mix(0.36, 0.88, waterTypeTurbidity), 1.0, fresnel), closeClarityFade);
  //>>ifdef OCEAN_ELLIPSOIDAL_CDLOD
  let edgeAlpha = 1.0 - smoothstep(11500.0, 18500.0, eyeDist);
  //>>else
  let edgeAlpha = smoothstep(0.0, 0.22, input.fade);
  //>>endif
  var surfaceAlpha = composeOceanSurfaceAlpha(closeAlpha, foam, edgeAlpha, backdropValid);
  let meanSurfaceRelEyeUp = dot(input.posRelEye, upDir) - dispCenter.y * input.fade;
  if (rawNdotV < 0.0 && meanSurfaceRelEyeUp > 0.25) {
    let godRayRgb = sampleUnderwaterGodRays(input.position);
    let submergedCeiling = evaluateSubmergedSnellsWindowCeiling(viewDir, worldNormal, surfEast, surfNorth, upDir, sunDir, zenithSky, dayWeight, cloudTransmittance, eyeDist, bathyJerlov, causticBackdrop, backdropMix, edgeAlpha, godRayRgb);
    color = submergedCeiling.xyz; surfaceAlpha = submergedCeiling.w;
  } else { if (ocean.viewRow2.w > 0.5 && ocean.refractionParams.x > 0.5 && ocean.refractionParams.y < 0.5 && backdropValid == false) {
    let fgWaterZ = select(1.0 / max(input.position.w, 1.0e-7), max((fragLogDepth - 1.0) + camera.logDepthNearFar.x, 1.0e-4), fragLogDepth > 0.0);
    let fgSceneZ = loadSceneEyeZAtUV(clamp(input.position.xy / max(camera.viewportSize, vec2<f32>(1.0, 1.0)), vec2<f32>(0.001, 0.001), vec2<f32>(0.999, 0.999)), camera.logDepthNearFar, vec2<f32>(ocean.viewRow0.w, ocean.viewRow1.w));
    if (fgSceneZ > 0.0 && (fgWaterZ - fgSceneZ) > max(3.5, eyeDist * 0.004)) { surfaceAlpha = 0.0; }
  } }
  let normalECRaw = vec3<f32>(dot(ocean.viewRow0.xyz, worldNormal), dot(ocean.viewRow1.xyz, worldNormal), dot(ocean.viewRow2.xyz, worldNormal));
  let normalECLen = length(normalECRaw);
  let normalEC = select(vec3<f32>(0.0, 0.0, 1.0), normalECRaw / max(normalECLen, 1.0e-5), normalECLen > 1.0e-4);
  let surfaceRoughness = clamp(mix(baseRoughness, 0.38, foam) + sqrt(leanVariance) * input.fade * 0.5 + (1.0 - input.fade) * 0.12, 0.02, 1.0);
  var shaded: OceanShadedFragment; _ = OVR_REVERSE_Z;
  shaded.color = vec4<f32>(color, surfaceAlpha); shaded.normalRoughness = vec4<f32>(normalEC, surfaceRoughness);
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
