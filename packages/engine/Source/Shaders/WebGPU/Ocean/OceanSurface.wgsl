// OceanSurface.wgsl — displaced ocean surface patch for the FFT spectral
// ocean. A flat ENU grid patch anchored at the camera sub-point is displaced by
// the merged FFT displacement maps (three spectral cascades, 250, 42 and 7 m
// by default: see sampleMultiBandDisp) and shaded with an exact dielectric Fresnel
// reflection of an elevation-dependent sky, a Gordon-style in-scattering term,
// a refracted-column absorption ceiling when the eye is under the surface, and
// Jacobian foam. Positioning is relative-to-eye: the anchor is
// EncodedCartesian3-split into high and low halves and the vertex is
// transformed with mvpRelativeToEye, never an absolute f32 world position.
//
// Reference: displacement and normal reassembly follow gasgiant/FFT-Ocean (MIT)
// and Popov72/OceanDemo (MIT); see the Third-Party section of LICENSE.md. The
// relative-to-eye vertex path mirrors FlowFieldRender.wgsl.

struct CameraUniforms {
  mvpRelativeToEye: mat4x4<f32>,
  viewportSize: vec2<f32>,
  logDepthNearFar: vec2<f32>,
  encodedCameraHigh: vec3<f32>,
  logDepthFactor: f32,
  encodedCameraLow: vec3<f32>,
  _pad1: f32,
  previousViewProjection: mat4x4<f32>,
};

struct OceanUniforms {
  anchorHigh: vec3<f32>,
  _p0: f32,
  anchorLow: vec3<f32>,
  _p1: f32,
  east: vec3<f32>,
  patchExtent: f32,
  north: vec3<f32>,
  invRadius: f32,
  up: vec3<f32>,
  patchL: f32,
  sunDirection: vec3<f32>,
  foamStrength: f32,
  deepColor: vec3<f32>,
  waveFadeNear: f32,
  shallowColor: vec3<f32>,
  waveFadeFar: f32,
  uvOffset: vec2<f32>,
  texelSize: f32,
  detailScale: f32,
  // Celestial reflection controls. Every one of them is written as exactly
  // zero in the off position, so nothing the shader reads differs from what it
  // read before this tail existed and the fragment takes its historical branch.
  // The buffer itself is two vec4 longer either way; that allocation is the
  // whole cost of the feature while it is off.
  celestialEnable: f32,
  celestialRoughness: f32,
  celestialSunIntensity: f32,
  celestialSinAngularRadius: f32,
  // Unit direction to the Moon, or exactly zero when no Moon is being drawn
  // this frame. The zero vector needs no companion flag: it drives both the
  // glint's own horizon test and the rise gate to zero on its own.
  moonDirection: vec3<f32>,
  celestialMoonPhase: f32,
  celestialMoonIntensity: f32,
  celestialMoonSinAngularRadius: f32,
  // Seabed depth in metres (x, 0 when unknown) and Jerlov water type (y).
  bathymetry: vec2<f32>,
  // Rows of the upper-left 3x3 view rotation (xyz) transforming world-space
  // vectors into eye space, plus active slice near/far and refraction state:
  // viewRow0.w = sliceNear, viewRow1.w = sliceFar, viewRow2.w = refractionActive.
  viewRow0: vec4<f32>,
  viewRow1: vec4<f32>,
  viewRow2: vec4<f32>,
  refractionParams: vec4<f32>,
  cascadeLengths: vec4<f32>,
  vesselWakeParams: vec4<f32>,
  // Phase offsets of cascades 1 (xy) and 2 (zw), east and north, each in
  // units of that cascade's own tile and carried separately across the anchor
  // rebase.
  cascadeUvOffsets: vec4<f32>,
};
struct OceanVesselEmitter {
  posRteAndSpeed: vec4<f32>,
  headingAndLength: vec4<f32>,
  params: vec4<f32>,
};
struct OceanVesselWakeBuffer { emitters: array<OceanVesselEmitter, 16> };

@group(0) @binding(0) var<uniform> camera: CameraUniforms;
@group(0) @binding(1) var<uniform> ocean: OceanUniforms;
@group(0) @binding(2) var Displacement: texture_2d_array<f32>;
@group(0) @binding(3) var DisplacementSampler: sampler;
@group(0) @binding(4) var SlopeMap: texture_2d_array<f32>;
@group(0) @binding(5) var RefractionScene: texture_2d<f32>;
@group(0) @binding(6) var GlobeDepth: texture_2d<f32>;
@group(0) @binding(7) var FoamMap: texture_2d_array<f32>;
@group(0) @binding(8) var<storage, read> vesselWakes: OceanVesselWakeBuffer;

//>>ifdef LOG_DEPTH
fn csm_vertexLogDepth(clipPosition: vec4<f32>, near: f32) -> f32 {
  return (clipPosition.w - near) + 1.0;
}
fn csm_updatePositionDepth(clipPosition: vec4<f32>) -> vec4<f32> {
  var coords = clipPosition;
  coords.z = clamp(coords.z / coords.w, 0.0, 1.0) * coords.w;
  return coords;
}
fn csm_writeLogDepth(depthFromNearPlusOne: f32, factor: f32) -> f32 {
  return log2(depthFromNearPlusOne) * factor;
}
//>>endif

struct VertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) posRelEye: vec3<f32>,
  @location(2) fade: f32,
  //>>ifdef LOG_DEPTH
  @location(3) v_logDepth: f32,
  //>>endif
};

// Three true spectral cascades with default lengths [250, 42, 7] m (a ~5.95x
// geometric progression: 250/42 = 5.952, 42/7 = 6.000), placing each child
// cascade's 6*dk inside ~36*dk of its parent (<30% of parent Nyquist) and
// avoiding the 14.7x spectral gap that {250, 17, 5} m leaves between 250 and 17.
fn resolvedCascadeLengths() -> vec3<f32> {
  return vec3<f32>(
    max(select(ocean.cascadeLengths.x, ocean.patchL, ocean.cascadeLengths.x <= 0.0), 1.0),
    max(select(ocean.cascadeLengths.y, 42.0, ocean.cascadeLengths.y <= 0.0), 1.0),
    max(select(ocean.cascadeLengths.z, 7.0, ocean.cascadeLengths.z <= 0.0), 1.0)
  );
}

// Cascade-0 texture coordinate of a point `planeM` metres east and north of
// the anchor.
fn cascadeZeroUv(planeM: vec2<f32>) -> vec2<f32> {
  return planeM / ocean.patchL + ocean.uvOffset;
}

// Texture coordinates of cascades 1 (xy) and 2 (zw) at the point whose
// cascade-0 coordinate is `uv`. Each detail cascade is sampled at its own
// tile length plus its own carried phase rather than as a scaled copy of the
// cascade-0 coordinate, so a rebase that drops whole cascade-0 tiles leaves
// every cascade continuous for any set of cascade lengths.
fn cascadeDetailUvs(uv: vec2<f32>) -> vec4<f32> {
  let planeM = (uv - ocean.uvOffset) * ocean.patchL;
  let l1 = select(ocean.cascadeLengths.y, 42.0, ocean.cascadeLengths.y <= 0.0);
  let l2 = select(ocean.cascadeLengths.z, 7.0, ocean.cascadeLengths.z <= 0.0);
  return vec4<f32>(
    planeM / l1 + ocean.cascadeUvOffsets.xy,
    planeM / l2 + ocean.cascadeUvOffsets.zw
  );
}

fn computeCascadeMipLevel(vertexSpacingM: f32, cascadeLengthM: f32) -> f32 {
  if (vertexSpacingM <= 0.0) { return 0.0; }
  return clamp(log2(max(vertexSpacingM / max(cascadeLengthM / 256.0, 1.0e-4), 1.0e-3)) + 0.7, 0.0, 8.0);
}

fn sampleMultiBandDisp(uv: vec2<f32>, detailFade: f32, vertexSpacingM: f32) -> vec4<f32> {
  let ls = resolvedCascadeLengths();
  let cuv = cascadeDetailUvs(uv);
  let d0 = textureSampleLevel(Displacement, DisplacementSampler, uv, 0, computeCascadeMipLevel(vertexSpacingM, ls.x));
  let d1 = textureSampleLevel(Displacement, DisplacementSampler, cuv.xy, 1, computeCascadeMipLevel(vertexSpacingM, ls.y)) * (0.35 + 0.65 * detailFade);
  if (detailFade <= 1.0e-3) { return d0 + d1; }
  let d2 = textureSampleLevel(Displacement, DisplacementSampler, cuv.zw, 2, computeCascadeMipLevel(vertexSpacingM, ls.z)) * detailFade;
  return d0 + d1 + d2;
}

fn sampleMultiCascadeSlope(uv: vec2<f32>, detailFade: f32) -> vec4<f32> {
  let cuv = cascadeDetailUvs(uv);
  let w1 = 0.35 + 0.65 * detailFade;
  let w2 = detailFade;
  let s0 = textureSample(SlopeMap, DisplacementSampler, uv, 0);
  let s1 = textureSample(SlopeMap, DisplacementSampler, cuv.xy, 1);
  let s2 = textureSample(SlopeMap, DisplacementSampler, cuv.zw, 2);
  let sx = s0.x + s1.x * w1 + s2.x * w2;
  let sy = s0.y + s1.y * w1 + s2.y * w2;
  let m0 = max(0.0, s0.z - (s0.x * s0.x + s0.y * s0.y));
  let m1 = max(0.0, s1.z - (s1.x * s1.x + s1.y * s1.y)) * (w1 * w1);
  let m2 = max(0.0, s2.z - (s2.x * s2.x + s2.y * s2.y)) * (w2 * w2);
  return vec4<f32>(sx, sy, sx * sx + sy * sy + m0 + m1 + m2, clamp(s0.w + s1.w * 0.75 * w1 + s2.w * 0.55 * w2, 0.0, 1.0));
}

fn samplePersistentFoam(uv: vec2<f32>, detailFade: f32) -> f32 {
  let cuv = cascadeDetailUvs(uv);
  let f0 = textureSampleLevel(FoamMap, DisplacementSampler, uv, 0, 0.0).x;
  let f1 = textureSampleLevel(FoamMap, DisplacementSampler, cuv.xy, 1, 0.0).x * (0.45 + 0.55 * detailFade);
  let f2 = textureSampleLevel(FoamMap, DisplacementSampler, cuv.zw, 2, 0.0).x * detailFade * 0.85;
  return clamp(max(f0, max(f1, f2)), 0.0, 1.0);
}

// Analytical Lord Kelvin 19.47 deg vessel V-wake driven by storage-buffer RTE emitters.
fn computeKelvinVesselWake(
  relWorld: vec3<f32>, headingWorld: vec3<f32>, upDir: vec3<f32>,
  speedMps: f32, hullLengthM: f32, beamMeters: f32, intensity: f32, phaseSeconds: f32, detailFade: f32
) -> vec2<f32> {
  if (detailFade <= 1.0e-3 || intensity <= 1.0e-4 || speedMps <= 0.15) { return vec2<f32>(0.0, 0.0); }
  let headingLen = length(headingWorld);
  if (headingLen <= 1.0e-5) { return vec2<f32>(0.0, 0.0); }
  let fwd = headingWorld / headingLen;
  let sideRaw = cross(upDir, fwd);
  let sideLen = length(sideRaw);
  if (sideLen <= 1.0e-5) { return vec2<f32>(0.0, 0.0); }
  let side = sideRaw / sideLen;
  let s = -dot(relWorld, fwd);
  let r = abs(dot(relWorld, side));
  let wakeReach = max(hullLengthM * 16.0, 220.0);
  let halfBeam = max(beamMeters * 0.65, 2.5);
  if (s <= 0.0 || s > wakeReach || r > s * 0.44 + halfBeam * 2.5) { return vec2<f32>(0.0, 0.0); }
  let armRatio = r / max(s * 0.3535534 + halfBeam * 0.5, 0.75);
  let cuspEnvelope = smoothstep(0.42, 0.96, armRatio) * (1.0 - smoothstep(1.0, 1.20, armRatio));
  let longitudinalDecay = exp(-2.6 * s / wakeReach) * smoothstep(0.0, max(hullLengthM * 0.35, 3.0), s);
  let k0 = clamp(9.81 / max(speedMps * speedMps, 1.0), 0.05, 1.5);
  let speedGain = clamp(speedMps / 8.0, 0.15, 1.6);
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
  for (var i: i32 = 0; i < count; i = i + 1) {
    let w = evaluateVesselWakeEmitter(vesselWakes.emitters[i], count, posRelEye, detailFade);
    accum = vec2<f32>(accum.x + w.x, max(accum.y, w.y));
  }
  return accum;
}

// Microfacet glint of a celestial disc on water.
//
// A light source of finite angular size cannot produce a specular lobe
// narrower than its own disc, however smooth the water is. Evaluating
// Cook-Torrance against the direction to the source alone collapses the lobe
// to a sub-pixel spike as the roughness falls, which reads as a flickering dot
// rather than a glitter path, so the microfacet roughness is given a floor
// derived from the source's angular radius.
//
// The floor is half the angular radius because the microfacet that reflects a
// given direction lies half way between the light and the view: a spread of
// theta across the light direction is a spread of theta/2 across the half
// vector. The energy renormalisation that usually accompanies this widening is
// deliberately omitted -- it compensates for shifting the light to a
// representative point on the source, which this evaluation does not do, and
// applying it anyway drives the smooth-water highlight to zero.
//
// Reference: Cook and Torrance 1982 for the microfacet reflectance model,
// Walter et al. 2007 for the GGX distribution and the Smith shadowing term,
// and Karis 2013 for the Schlick approximation of Smith-GGX and the
// spherical-light roughness widening.
const CELESTIAL_PI: f32 = 3.14159265358979;
// Fresnel reflectance of sea water at normal incidence, refractive index 1.333.
const CELESTIAL_WATER_F0: f32 = 0.02;
// Sine of the Sun's mean angular radius, 959.63 arcseconds.
const CELESTIAL_SUN_SIN_ANGULAR_RADIUS: f32 = 0.0046524;
// Half-vector factor described above.
const CELESTIAL_DISC_WIDEN: f32 = 0.5;
// Roughness floor, and the growth of roughness with distance. The single
// displacement tap resolves less of the wave slope the further the fragment
// is, and the unresolved slope is exactly what a microfacet roughness stands
// for, so the far band self-roughens into a wider, dimmer path while the near
// patch keeps a tight sparkle.
const CELESTIAL_MIN_ROUGHNESS: f32 = 0.02;
const CELESTIAL_DISTANCE_ROUGHEN: f32 = 0.25;
// Warm white of the reflected solar disc, unchanged from the Blinn-Phong
// highlight this replaces, so enabling the feature changes the shape of the
// glint and not its hue.
const CELESTIAL_SUN_TINT: vec3<f32> = vec3<f32>(1.0, 0.98, 0.9);
// Sine of the Moon's mean angular radius, 932.58 arcseconds -- close enough
// to the Sun's that the two discs nearly eclipse, and far enough apart to be
// worth carrying separately.
const CELESTIAL_MOON_SIN_ANGULAR_RADIUS: f32 = 0.0045213;
// Warm grey of the reflected lunar disc. Moonlight only looks blue-white
// because the dark-adapted eye loses colour, and a blue tint here would fight
// the water's own deep colour rather than sit on it.
const CELESTIAL_MOON_TINT: vec3<f32> = vec3<f32>(0.95, 0.93, 0.85);
// The Moon has to clear this much of the sky before its reflection is drawn.
// Sine of five degrees: below it the disc is refracted, extinguished and
// usually behind whatever is on the horizon, and a reflection there reads as
// a bug rather than as moonlight.
const CELESTIAL_MOON_RISE_SIN: f32 = 0.0871557;
// Half-width of the terminator's soft band, as the sine of the Sun's altitude.
// Sine of three degrees, which is a little wider than civil twilight, so the
// night terms arrive over a few minutes of sweep instead of switching on.
const CELESTIAL_NIGHT_BAND_SIN: f32 = 0.0523360;

// How much of the night has fallen at this point on the surface: 1 well after
// sunset, 0 well before it, ramped smoothly across the terminator.
//
// The altitude is measured against the patch's own geodetic up rather than
// against the wave normal. A wave facet tilts by tens of degrees, so gating on
// it would make the terminator flicker with the swell; the anchor's up moves
// with the camera and not with the sea.
fn celestialNightGate(up: vec3<f32>, sunDir: vec3<f32>) -> f32 {
  let sunAltitude = dot(up, sunDir);
  return 1.0 - smoothstep(
    -CELESTIAL_NIGHT_BAND_SIN, CELESTIAL_NIGHT_BAND_SIN, sunAltitude);
}

// GGX/Trowbridge-Reitz normal distribution.
fn celestialDistributionGGX(nDotH: f32, alpha: f32) -> f32 {
  let a2 = alpha * alpha;
  let d = nDotH * nDotH * (a2 - 1.0) + 1.0;
  return a2 / max(CELESTIAL_PI * d * d, 1.0e-8);
}

// Schlick approximation of the Smith-GGX masking term, one direction.
fn celestialSmithG1(nDotX: f32, alpha: f32) -> f32 {
  let k = alpha * 0.5;
  return nDotX / max(nDotX * (1.0 - k) + k, 1.0e-6);
}

// Reflected radiance of a celestial disc of angular radius `sinAngularRadius`,
// per unit source radiance. Zero wherever the source or the eye is below the
// surface's own horizon, so the caller needs no separate visibility term.
fn celestialGlint(
  normal: vec3<f32>,
  viewDir: vec3<f32>,
  lightDir: vec3<f32>,
  roughness: f32,
  sinAngularRadius: f32,
) -> f32 {
  let nDotL = dot(normal, lightDir);
  let nDotV = dot(normal, viewDir);
  if (nDotL <= 0.0 || nDotV <= 0.0) {
    return 0.0;
  }
  let halfVector = normalize(lightDir + viewDir);
  let nDotH = max(dot(normal, halfVector), 0.0);
  let vDotH = max(dot(viewDir, halfVector), 0.0);
  let alpha = roughness * roughness;
  let alphaPrime = clamp(
    alpha + CELESTIAL_DISC_WIDEN * sinAngularRadius, alpha, 1.0);
  let d = celestialDistributionGGX(nDotH, alphaPrime);
  let f =
    CELESTIAL_WATER_F0 + (1.0 - CELESTIAL_WATER_F0) * pow(1.0 - vDotH, 5.0);
  let g =
    celestialSmithG1(nDotV, alphaPrime) * celestialSmithG1(nDotL, alphaPrime);
  // The cosine of the reflectance equation cancels the nDotL of the microfacet
  // denominator, leaving 4 * nDotV.
  return d * f * g / max(4.0 * nDotV, 1.0e-4);
}

const INV_LN2: f32 = 1.44269504;

fn computePatchEdgeWindow(e0: f32, n0: f32, patchExtent: f32) -> f32 {
  let planarDist = length(vec2<f32>(e0, n0));
  let edgeMetric = max(planarDist, max(abs(e0), abs(n0)));
  return 1.0 - smoothstep(patchExtent * 0.85, patchExtent, edgeMetric);
}

fn jerlovExtinctionSigma(jerlovType: f32) -> vec3<f32> {
  let j = clamp(jerlovType, 0.0, 5.0);
  let tMid = clamp(j * 0.5, 0.0, 1.0);
  let tHigh = clamp((j - 2.0) / 3.0, 0.0, 1.0);
  let sigmaClear = vec3<f32>(0.33, 0.046, 0.018);
  let sigmaShelf = vec3<f32>(0.42, 0.088, 0.062);
  let sigmaCoastal = vec3<f32>(0.62, 0.24, 0.28);
  let lowToMid = sigmaClear + (sigmaShelf - sigmaClear) * tMid;
  return lowToMid + (sigmaCoastal - lowToMid) * tHigh;
}

fn evaluateBeerLambertTransmittance(
  jerlovType: f32,
  deltaS: f32
) -> vec3<f32> {
  let sigma = jerlovExtinctionSigma(jerlovType);
  let safeDepth = max(deltaS, 0.0);
  return exp2(-sigma * (safeDepth * INV_LN2));
}

fn computeRefractedScreenUV(
  screenUV: vec2<f32>,
  slopeEN: vec2<f32>,
  waterEyeZ: f32,
  sceneEyeZCenter: f32,
  eyeDist: f32,
  raySlantPerEyeZ: f32
) -> vec2<f32> {
  if (sceneEyeZCenter <= waterEyeZ) {
    return clamp(screenUV, vec2<f32>(0.001, 0.001), vec2<f32>(0.999, 0.999));
  }
  let deltaS = (sceneEyeZCenter - waterEyeZ) * raySlantPerEyeZ;
  let depthRamp = clamp(deltaS / 4.0, 0.0, 1.0);
  let distAtten = 1.0 / (1.0 + eyeDist * 0.015);
  let offset = vec2<f32>(-slopeEN.x, slopeEN.y) * (0.035 * depthRamp * distAtten);
  return clamp(screenUV + offset, vec2<f32>(0.001, 0.001), vec2<f32>(0.999, 0.999));
}

fn unpackGlobeDepthRaw(packed: vec4<f32>) -> f32 {
  if (dot(packed, vec4<f32>(1.0, 1.0, 1.0, 1.0)) <= 1.0e-6) {
    return -1.0;
  }
  return clamp(
    dot(packed.xyz, vec3<f32>(1.0, 1.0 / 255.0, 1.0 / 65025.0)),
    0.0,
    1.0
  );
}

fn reconstructSceneEyeZ(
  rawDepth: f32,
  logNearFar: vec2<f32>,
  sliceNearFar: vec2<f32>
) -> f32 {
  if (rawDepth < 0.0) {
    return -1.0;
  }
  //>>ifdef LOG_DEPTH
  let nearL = max(logNearFar.x, 1.0e-4);
  let farL = max(logNearFar.y, nearL + 1.0);
  let log2Span = log2((farL - nearL) + 1.0);
  return (exp2(rawDepth * log2Span) - 1.0) + nearL;
  //>>else
  // Perspective depth is decoded on the camera's whole range: the globe and
  // the other camera-scale producers write it there in every frustum.
  let nearC = max(logNearFar.x, 1.0e-4);
  let farC = max(logNearFar.y, nearC + 1.0);
  let denom = max(farC - rawDepth * (farC - nearC), 1.0e-6);
  return (nearC * farC) / denom;
  //>>endif
}

//>>ifdef LOG_DEPTH
//>>else
// The rasterised depth of the active slice re-expressed on the camera's whole
// range (the scale a kept globe depth was written on).
fn sliceDepthOnCameraRange(rasterDepth: f32) -> f32 {
  let nearS = max(ocean.viewRow0.w, 1.0e-4);
  let farS = max(ocean.viewRow1.w, nearS + 1.0);
  let eyeZ = (nearS * farS) / max(farS - rasterDepth * (farS - nearS), 1.0e-6);
  let nearC = max(camera.logDepthNearFar.x, 1.0e-4);
  let farC = max(camera.logDepthNearFar.y, nearC + 1.0);
  return clamp((farC / (farC - nearC)) * (1.0 - nearC / eyeZ), 0.0, 1.0);
}

// Written depth: camera-range where this frustum kept the globe's depth
// (refractionParams.y = 1), the slice's own raster depth where the frame loop
// cleared it and the attachment holds slice-range depth.
fn oceanFragDepth(rasterDepth: f32) -> f32 {
  return select(
    rasterDepth,
    sliceDepthOnCameraRange(rasterDepth),
    ocean.refractionParams.y > 0.5
  );
}
//>>endif

fn loadSceneEyeZAtUV(
  uvSample: vec2<f32>,
  logNearFar: vec2<f32>,
  sliceNearFar: vec2<f32>
) -> f32 {
  let dims = vec2<i32>(textureDimensions(GlobeDepth, 0));
  let maxCoord = max(dims - vec2<i32>(1, 1), vec2<i32>(0, 0));
  let clampedUV = clamp(uvSample, vec2<f32>(0.001, 0.001), vec2<f32>(0.999, 0.999));
  let coord = clamp(
    vec2<i32>(clampedUV * vec2<f32>(dims)),
    vec2<i32>(0, 0),
    maxCoord
  );
  let packed = textureLoad(GlobeDepth, coord, 0);
  let rawDepth = unpackGlobeDepthRaw(packed);
  return reconstructSceneEyeZ(rawDepth, logNearFar, sliceNearFar);
}

fn sampleRefractionBackdropColor(refractedUV: vec2<f32>) -> vec3<f32> {
  let refrDims = vec2<f32>(max(textureDimensions(RefractionScene, 0), vec2<u32>(1u, 1u)));
  let halfTexel = vec2<f32>(0.5, 0.5) / refrDims;
  let safeUVMin = max(vec2<f32>(0.001, 0.001), halfTexel);
  let safeUVMax = min(vec2<f32>(0.999, 0.999), vec2<f32>(1.0, 1.0) - halfTexel);
  let sampleUV = select(
    vec2<f32>(0.5, 0.5),
    clamp(refractedUV, safeUVMin, safeUVMax),
    refrDims.x > 1.5 && refrDims.y > 1.5
  );
  return textureSampleLevel(
    RefractionScene,
    DisplacementSampler,
    sampleUV,
    0.0
  ).rgb;
}

fn sampleOceanRefractionStage(
  fragPosition: vec4<f32>,
  fragLogDepth: f32,
  eyeDist: f32,
  worldNormal: vec3<f32>,
  deepWaterBody: vec3<f32>,
  bathyJerlov: f32
) -> vec4<f32> {
  let refractionActive = ocean.viewRow2.w > 0.5;
  if (refractionActive == false) {
    return vec4<f32>(deepWaterBody, 0.0);
  }
  let globeDepthActive = ocean.refractionParams.x > 0.5;
  if (globeDepthActive == false) {
    return vec4<f32>(deepWaterBody, 0.0);
  }
  let viewport = max(camera.viewportSize, vec2<f32>(1.0, 1.0));
  let screenUV = clamp(
    fragPosition.xy / viewport,
    vec2<f32>(0.001, 0.001),
    vec2<f32>(0.999, 0.999)
  );
  //>>ifdef LOG_DEPTH
  let waterEyeZ = max(
    (fragLogDepth - 1.0) + camera.logDepthNearFar.x,
    1.0e-4
  );
  //>>else
  let waterEyeZ = 1.0 / max(fragPosition.w, 1.0e-7);
  //>>endif
  let raySlantPerEyeZ = clamp(eyeDist / max(waterEyeZ, 1.0e-3), 1.0, 4.0);
  let sliceNearFar = vec2<f32>(ocean.viewRow0.w, ocean.viewRow1.w);
  let sceneEyeZCenter = loadSceneEyeZAtUV(
    screenUV,
    camera.logDepthNearFar,
    sliceNearFar
  );
  // A negative eye depth is the packed no-surface value (the globe pass
  // cleared the texel, so nothing lies behind the water): the column is
  // unbounded and fully absorbed, so the stage returns the deep-water body
  // with a valid backdrop and the surface keeps the edge alpha. A real
  // foreground texel has a positive eye depth and takes the next branch.
  if (sceneEyeZCenter < 0.0) {
    return vec4<f32>(deepWaterBody, 1.0);
  }
  if (sceneEyeZCenter <= waterEyeZ) {
    return vec4<f32>(deepWaterBody, 0.0);
  }
  let normalECForRefract = vec2<f32>(
    dot(ocean.viewRow0.xyz, worldNormal),
    dot(ocean.viewRow1.xyz, worldNormal)
  );
  let candidateUV = computeRefractedScreenUV(
    screenUV,
    vec2<f32>(-normalECForRefract.x, -normalECForRefract.y),
    waterEyeZ,
    sceneEyeZCenter,
    eyeDist,
    raySlantPerEyeZ
  );
  let sceneEyeZCandidate = loadSceneEyeZAtUV(
    candidateUV,
    camera.logDepthNearFar,
    sliceNearFar
  );
  let useCandidate = sceneEyeZCandidate > waterEyeZ;
  let refractedUV = select(screenUV, candidateUV, useCandidate);
  let resolvedSceneEyeZ = select(sceneEyeZCenter, sceneEyeZCandidate, useCandidate);
  let refractedSceneColor = sampleRefractionBackdropColor(refractedUV);
  let deltaS = (resolvedSceneEyeZ - waterEyeZ) * raySlantPerEyeZ;
  let transmittance = evaluateBeerLambertTransmittance(bathyJerlov, deltaS);
  let underwater = deepWaterBody + (refractedSceneColor - deepWaterBody) * transmittance;
  return vec4<f32>(underwater, 1.0);
}

fn composeOceanSurfaceAlpha(
  closeAlpha: f32,
  foam: f32,
  edgeAlpha: f32,
  backdropValid: bool
) -> f32 {
  let fallbackAlpha = clamp(closeAlpha + foam * 0.85, 0.28, 1.0) * edgeAlpha;
  let surfaceAlpha = select(fallbackAlpha, edgeAlpha, backdropValid);
  return surfaceAlpha;
}

@vertex
fn vertexMain(@location(0) gridPos: vec2<f32>) -> VertexOutput {
  var out: VertexOutput;

  // Local ENU planar coordinates (meters), grid in [-1.0, 1.0].
  let e0 = gridPos.x * ocean.patchExtent;
  let n0 = gridPos.y * ocean.patchExtent;

  // Distance fade of wave amplitude + outer 15% annulus feather to zero at patchExtent.
  let planarDist = length(vec2<f32>(e0, n0));
  let detailFade = 1.0 - smoothstep(180.0, 2200.0, planarDist);
  let vertexSpacingM =
    (0.35 + 1.30 * max(abs(gridPos.x), abs(gridPos.y))) * (2.0 * ocean.patchExtent / 200.0);
  let uv = cascadeZeroUv(vec2<f32>(e0, n0));
  let disp = sampleMultiBandDisp(uv, detailFade, vertexSpacingM);
  let fadeLin = clamp(
    (planarDist - ocean.waveFadeNear) /
      max(ocean.waveFadeFar - ocean.waveFadeNear, 1.0),
    0.0, 1.0);
  let patchEdgeWindow = computePatchEdgeWindow(e0, n0, ocean.patchExtent);
  let amp = pow(1.0 - fadeLin, 5.0) * patchEdgeWindow;

  let e = e0 + disp.x * amp;
  let n = n0 + disp.z * amp;
  // Curvature drop so far vertices hug the ellipsoid instead of the tangent plane.
  let drop = -(e0 * e0 + n0 * n0) * 0.5 * ocean.invRadius;
  var highDiff = ocean.anchorHigh - camera.encodedCameraHigh;
  if (length(highDiff) == 0.0) {
    highDiff = vec3<f32>(0.0);
  }
  let lowDiff = ocean.anchorLow - camera.encodedCameraLow;
  let basePosRelEye = highDiff + lowDiff + ocean.east * e + ocean.north * n + ocean.up * drop;
  let wakeVertex = evaluateVesselWakes(basePosRelEye, detailFade);
  let up = (disp.y + wakeVertex.x) * amp + drop;

  // ENU -> ECEF offset from the anchor origin.
  let worldRel = ocean.east * e + ocean.north * n + ocean.up * up;
  let posRelEye = highDiff + lowDiff + worldRel;

  var clip = camera.mvpRelativeToEye * vec4<f32>(posRelEye, 1.0);
  out.position = clip;
  out.uv = uv;
  out.posRelEye = posRelEye;
  out.fade = amp;
  //>>ifdef LOG_DEPTH
  out.v_logDepth = csm_vertexLogDepth(out.position, camera.logDepthNearFar.x);
  out.position = csm_updatePositionDepth(out.position);
  //>>endif
  return out;
}

struct OceanShadedFragment {
  color: vec4<f32>,
  normalRoughness: vec4<f32>,
};

struct FragOutput {
  @location(0) color: vec4<f32>,
  @builtin(frag_depth) depth: f32,
};

struct FragOutputMrt {
  @location(0) color: vec4<f32>,
  @location(1) normalRoughness: vec4<f32>,
  @builtin(frag_depth) depth: f32,
};

fn fresnelDielectric(cosI: f32, eta: f32) -> f32 {
  let c = clamp(cosI, 0.0, 1.0);
  let sin2T = (1.0 - c * c) / (eta * eta);
  if (sin2T >= 1.0) {
    return 1.0;
  }
  let cosT = sqrt(max(0.0, 1.0 - sin2T));
  let rS = (c - eta * cosT) / max(c + eta * cosT, 1.0e-5);
  let rP = (eta * c - cosT) / max(eta * c + cosT, 1.0e-5);
  return clamp(0.5 * (rS * rS + rP * rP), 0.0, 1.0);
}

fn assembleOceanWorldNormal(
  slopeSample: vec4<f32>,
  dispCenter: vec4<f32>,
  detailFade: f32,
  detailScale: f32,
  fade: f32,
  east: vec3<f32>,
  north: vec3<f32>,
  up: vec3<f32>
) -> vec3<f32> {
  let cascadeRippleE = dispCenter.x * 0.08 * detailFade;
  let cascadeRippleN = dispCenter.z * 0.08 * detailFade;
  let slopeE = (slopeSample.x + cascadeRippleE) * detailScale * fade;
  let slopeN = (slopeSample.y + cascadeRippleN) * detailScale * fade;
  let nLocal = normalize(vec3<f32>(-slopeE, -slopeN, 1.0));
  return normalize(east * nLocal.x + north * nLocal.y + up * nLocal.z);
}

fn evaluateFoamLace(uv: vec2<f32>, detailFade: f32) -> f32 {
  let wrappedUv = uv - floor(uv);
  let lacePhase = wrappedUv * (2.0 * CELESTIAL_PI);
  let laceTrig = sin(vec4<f32>(
    lacePhase.x * 18.0 + lacePhase.y * 13.0,
    lacePhase.x * 15.0 - lacePhase.y * 20.0,
    lacePhase.x * 46.0 - lacePhase.y * 34.0,
    lacePhase.x * 37.0 + lacePhase.y * 49.0
  ));
  let pattern = clamp(
    0.55 + 0.30 * (laceTrig.x * laceTrig.y) + 0.25 * (laceTrig.z * laceTrig.w),
    0.35,
    1.25
  );
  return 1.0 + (pattern - 1.0) * detailFade;
}

fn composeOceanFragmentFoam(
  persistentFoam: f32,
  dispCenter: vec4<f32>,
  wakeFoam: f32,
  foamStrength: f32,
  cascadeFoamLace: f32,
  fade: f32,
  altitudeHandover: f32
) -> f32 {
  let combinedJacobianFoam = max(persistentFoam, dispCenter.w);
  let baseFoam = clamp(
    combinedJacobianFoam * foamStrength * cascadeFoamLace + wakeFoam,
    0.0,
    1.0
  );
  return baseFoam * fade * altitudeHandover;
}

fn shadeOceanFragment(input: VertexOutput) -> OceanShadedFragment {
  let eyeDist = length(input.posRelEye);
  let detailFade = 1.0 - smoothstep(180.0, 2200.0, eyeDist);
  let altitudeHandover = 1.0 - smoothstep(3000.0, 12000.0, eyeDist);

  // Normal from the trilinear-mipmapped spectral slope map plus close-range cascade detail.
  let slopeSample = sampleMultiCascadeSlope(input.uv, detailFade);
  let dispCenter = sampleMultiBandDisp(input.uv, detailFade, 0.0);
  let worldNormal = assembleOceanWorldNormal(
    slopeSample,
    dispCenter,
    detailFade,
    ocean.detailScale,
    input.fade,
    ocean.east,
    ocean.north,
    ocean.up
  );

  let viewDir = normalize(-input.posRelEye);
  let rawNdotV = dot(worldNormal, viewDir);
  let nDotV = max(rawNdotV, 0.0);
  // Exact unpolarized dielectric Fresnel for air-to-water (eta = 1.333333).
  let fresnel = fresnelDielectric(nDotV, 1.333333);

  // Sky reflection: couple zenith/horizon dome to solar elevation (day -> twilight -> night).
  let upDir = normalize(ocean.up);
  let sunDir = normalize(ocean.sunDirection);
  let sunElev = dot(upDir, sunDir);
  let dayWeight = smoothstep(-0.08, 0.18, sunElev);
  let twilightWeight =
    smoothstep(-0.22, -0.02, sunElev) * (1.0 - smoothstep(0.02, 0.24, sunElev));
  let zenithSky = mix(
    vec3<f32>(0.02, 0.04, 0.09),
    vec3<f32>(0.55, 0.72, 0.92),
    dayWeight) + vec3<f32>(0.42, 0.18, 0.08) * twilightWeight;
  let reflectDir = reflect(-viewDir, worldNormal);
  let skyUp = clamp(dot(reflectDir, upDir), 0.0, 1.0);
  let horizonConeGate = (1.0 - smoothstep(0.0, 0.16, skyUp)) * (0.35 + 0.65 * dayWeight);
  let localHorizonReflection = mix(
    ocean.shallowColor,
    mix(vec3<f32>(0.08, 0.18, 0.12), ocean.shallowColor, 0.65),
    horizonConeGate
  );
  let skyColor = mix(localHorizonReflection, zenithSky, skyUp);

  // Sun specular. Two laws, chosen at runtime by the celestial-reflection
  // enable float rather than by a shader define, because the microfacet lobe
  // shares its evaluation with the night-side terms and both have to be
  // switchable without recompiling or spending one of the exhausted define
  // bits. The off arm below is the historical Blinn-Phong highlight, unchanged;
  // the surrounding shading (Fresnel, sky, scatter, foam) is not, see the
  // header.
  let refractedViewDir = refract(-viewDir, worldNormal, 0.75);
  let refractedCos = max(-dot(refractedViewDir, upDir), 0.12);
  let columnSlant = clamp(1.0 / refractedCos, 1.0, 4.5);
  let bathyDepth = ocean.bathymetry.x;
  let bathyJerlov = clamp(ocean.bathymetry.y, 0.0, 5.0);
  let shallowShelfBoost = select(
    1.0,
    1.0 + (1.0 - smoothstep(4.0, 85.0, bathyDepth)) * (0.45 - bathyJerlov * 0.05),
    bathyDepth > 0.0
  );
  let gordonScatter =
    ocean.shallowColor *
    (1.0 - exp(-0.28 * columnSlant)) *
    (0.35 + 0.65 * max(sunElev, 0.0)) *
    (1.0 - fresnel) *
    0.22 *
    shallowShelfBoost;
  let vDotNegL = max(dot(viewDir, -sunDir), 0.0);
  let broadForward = max(0.0, dot(sunDir, -viewDir) + 0.3);
  let crestElevation = clamp(max(dispCenter.y, 0.0) * 0.35, 0.0, 1.5);
  let crestToTroughTranslucency =
    mix(vec3<f32>(-0.006, -0.012, -0.018), vec3<f32>(0.024, 0.26, 0.34), clamp(crestElevation, 0.0, 1.0)) *
    input.fade *
    altitudeHandover;
  let vDotNegL2 = vDotNegL * vDotNegL;
  let sssFactor =
    (1.0 - nDotV) *
    (vDotNegL2 * vDotNegL2 * 0.16 + broadForward * broadForward * 0.12) *
    (1.0 + crestElevation) *
    (1.0 - fresnel * 0.5) *
    input.fade *
    altitudeHandover;
  let deepWaterBody = ocean.deepColor + gordonScatter + crestToTroughTranslucency;
  //>>ifdef LOG_DEPTH
  let fragLogDepth = input.v_logDepth;
  //>>else
  let fragLogDepth = 0.0;
  //>>endif
  let refractionBackdrop = sampleOceanRefractionStage(
    input.position,
    fragLogDepth,
    eyeDist,
    worldNormal,
    deepWaterBody,
    bathyJerlov
  );
  let underwaterRadiance = refractionBackdrop.xyz;
  let backdropValid = refractionBackdrop.w > 0.5;
  var color =
    mix(underwaterRadiance, skyColor, fresnel) +
    vec3<f32>(0.05, 0.25, 0.35) * sssFactor;

  var baseRoughness = 0.06;
  if (ocean.celestialEnable > 0.0) {
    let celestialRoughness = clamp(
      ocean.celestialRoughness + (1.0 - input.fade) * CELESTIAL_DISTANCE_ROUGHEN,
      CELESTIAL_MIN_ROUGHNESS,
      1.0);
    baseRoughness = celestialRoughness;
    // The two light sources hand over across the terminator through
    // complementary weights, so neither is counted twice and no seam appears
    // where one takes over from the other.
    let up = upDir;
    let nightGate = celestialNightGate(up, sunDir);
    let dayGate = 1.0 - nightGate;

    let sunGlint = celestialGlint(
      worldNormal,
      viewDir,
      sunDir,
      celestialRoughness,
      ocean.celestialSinAngularRadius);
    let sunContribution =
      CELESTIAL_SUN_TINT * sunGlint * ocean.celestialSunIntensity * dayGate;

    // The moonglade. A zero moon direction carries itself to zero through
    // both terms, and the illuminated fraction closes the last of it as the
    // Moon goes new, so no branch is needed to suppress the term.
    let moonRiseGate =
      smoothstep(0.0, CELESTIAL_MOON_RISE_SIN, dot(up, ocean.moonDirection));
    let moonGlint = celestialGlint(
      worldNormal,
      viewDir,
      ocean.moonDirection,
      celestialRoughness,
      ocean.celestialMoonSinAngularRadius);
    let moonContribution =
      CELESTIAL_MOON_TINT * moonGlint * ocean.celestialMoonIntensity *
      ocean.celestialMoonPhase * moonRiseGate * nightGate;

    color += sunContribution + moonContribution;
  } else {
    let halfway = normalize(sunDir + viewDir);
    let spec = pow(max(dot(worldNormal, halfway), 0.0), 200.0);
    color += vec3<f32>(1.0, 0.98, 0.9) * spec * nDotV;
  }

  // Foam from advected FoamMap + instantaneous Jacobian channel + Kelvin vessel wake.
  let cascadeFoamLace = evaluateFoamLace(input.uv, detailFade);
  let persistentFoam = samplePersistentFoam(input.uv, detailFade);
  let wakeFragment = evaluateVesselWakes(input.posRelEye, detailFade);
  let foam = composeOceanFragmentFoam(
    persistentFoam,
    dispCenter,
    wakeFragment.y,
    ocean.foamStrength,
    cascadeFoamLace,
    input.fade,
    altitudeHandover
  );
  let oneMinusNDotVOcean = 1.0 - nDotV;
  let crestSpindrift =
    vec3<f32>(0.76, 0.88, 0.96) *
    foam *
    (oneMinusNDotVOcean * oneMinusNDotVOcean * oneMinusNDotVOcean) *
    altitudeHandover *
    0.24;
  color = mix(color + crestSpindrift, vec3<f32>(0.92, 0.95, 0.97), foam);

  // Submerged upward-looking 3D wave ceiling: Snell's Window (48.6 deg critical cone),
  // Total Internal Reflection (TIR), and RGB prismatic rim dispersion (n_R=1.331, n_G=1.334, n_B=1.338).
  let meanSurfaceRelEyeUp = dot(input.posRelEye, upDir) - dispCenter.y * input.fade;
  if (rawNdotV < 0.0 && meanSurfaceRelEyeUp > 0.25) {
    let cosThetaI = clamp(dot(-worldNormal, -viewDir), 0.0, 1.0);
    let sin2ThetaI = max(0.0, 1.0 - cosThetaI * cosThetaI);
    let sin2ThetaR = 1.331 * 1.331 * sin2ThetaI;
    let sin2ThetaG = 1.334 * 1.334 * sin2ThetaI;
    let sin2ThetaB = 1.338 * 1.338 * sin2ThetaI;
    let cosThetaR = sqrt(max(0.0, 1.0 - sin2ThetaR));
    let cosThetaG = sqrt(max(0.0, 1.0 - sin2ThetaG));
    let cosThetaB = sqrt(max(0.0, 1.0 - sin2ThetaB));
    let snellWindowMask = 1.0 - smoothstep(0.94, 1.0, sin2ThetaG);
    let rimDispersion = vec3<f32>(
      smoothstep(0.76, 0.99, sin2ThetaR) * (1.0 - smoothstep(0.99, 1.02, sin2ThetaR)),
      smoothstep(0.76, 0.99, sin2ThetaG) * (1.0 - smoothstep(0.99, 1.02, sin2ThetaG)),
      smoothstep(0.76, 0.99, sin2ThetaB) * (1.0 - smoothstep(0.99, 1.02, sin2ThetaB))
    );
    let refractedSky = zenithSky * vec3<f32>(
      0.55 + 0.45 * cosThetaR,
      0.55 + 0.45 * cosThetaG,
      0.55 + 0.45 * cosThetaB
    ) + rimDispersion * vec3<f32>(0.36, 0.26, 0.48) * dayWeight;
    let tirUndersea = mix(ocean.deepColor, ocean.shallowColor, 0.38) * (0.25 + 0.75 * dayWeight);
    let ceilingColor = mix(tirUndersea, refractedSky, snellWindowMask);
    let beerLambert = exp(-vec3<f32>(0.22, 0.032, 0.0095) * min(eyeDist, 120.0));
    let inscatter = vec3<f32>(0.015, 0.16, 0.28) * (0.25 + 0.75 * dayWeight);
    color = ceilingColor * beerLambert + inscatter * (1.0 - beerLambert);
  }

  // Close-range water-type transparency & radial patch-edge alpha feathering:
  // Clear tropical water (high blue-green ratio in shallowColor) transmits more
  // light at steep viewing angles (low Fresnel), while turbid coastal water and
  // grazing horizon reflections approach full opacity.
  let closeClarityFade = 1.0 - smoothstep(180.0, 3800.0, eyeDist);
  let waterTypeTurbidity = clamp(
    (ocean.shallowColor.r * 2.4 + ocean.shallowColor.g * 1.1) /
      max(ocean.shallowColor.b, 0.08),
    0.22,
    0.92
  );
  let minOpacityByWaterType = mix(0.36, 0.88, waterTypeTurbidity);
  let angleOpacity = mix(minOpacityByWaterType, 1.0, fresnel);
  let closeAlpha = mix(1.0, angleOpacity, closeClarityFade);
  let edgeAlpha = smoothstep(0.0, 0.22, input.fade);
  let surfaceAlpha = composeOceanSurfaceAlpha(
    closeAlpha,
    foam,
    edgeAlpha,
    backdropValid
  );

  let normalECRaw = vec3<f32>(
    dot(ocean.viewRow0.xyz, worldNormal),
    dot(ocean.viewRow1.xyz, worldNormal),
    dot(ocean.viewRow2.xyz, worldNormal)
  );
  let normalECLen = length(normalECRaw);
  let normalEC = select(
    vec3<f32>(0.0, 0.0, 1.0),
    normalECRaw / max(normalECLen, 1.0e-5),
    normalECLen > 1.0e-4
  );
  let leanVariance = max(
    0.0,
    slopeSample.z - (slopeSample.x * slopeSample.x + slopeSample.y * slopeSample.y)
  );
  let leanRoughness = sqrt(leanVariance) * input.fade;
  let surfaceRoughness = clamp(
    mix(baseRoughness, 0.38, foam) + leanRoughness * 0.5 + (1.0 - input.fade) * 0.12,
    0.02,
    1.0
  );

  var shaded: OceanShadedFragment;
  shaded.color = vec4<f32>(color, surfaceAlpha);
  shaded.normalRoughness = vec4<f32>(normalEC, surfaceRoughness);
  return shaded;
}

@fragment
fn fragmentMain(input: VertexOutput) -> FragOutput {
  let shaded = shadeOceanFragment(input);
  if (shaded.color.a <= 1.0e-4) {
    discard;
  }
  var outc: FragOutput;
  outc.color = shaded.color;
  //>>ifdef LOG_DEPTH
  outc.depth = csm_writeLogDepth(input.v_logDepth, camera.logDepthFactor);
  //>>else
  outc.depth = oceanFragDepth(input.position.z);
  //>>endif
  return outc;
}

@fragment
fn fragmentMainMrt(input: VertexOutput) -> FragOutputMrt {
  let shaded = shadeOceanFragment(input);
  if (shaded.color.a <= 1.0e-4) {
    discard;
  }
  var outc: FragOutputMrt;
  outc.color = shaded.color;
  outc.normalRoughness = shaded.normalRoughness;
  //>>ifdef LOG_DEPTH
  outc.depth = csm_writeLogDepth(input.v_logDepth, camera.logDepthFactor);
  //>>else
  outc.depth = oceanFragDepth(input.position.z);
  //>>endif
  return outc;
}
