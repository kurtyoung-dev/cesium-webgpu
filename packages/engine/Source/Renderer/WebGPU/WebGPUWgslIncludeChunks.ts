/**
 * Canonical WGSL helper and struct include registry consumed by
 * `WebGPUShaderPreprocessor` `//>>include "<name>"` directives.
 *
 * Keeping runtime chunks pure WGSL without `enable f16;` headers allows root
 * shaders to control extensions at the top of the translation unit while
 * deduplicating math and depth conversions across pipelines.
 *
 * @module WebGPUWgslIncludeChunks
 */

import { registerOceanSurfaceWgslChunks } from "./WebGPUWgslOceanChunks.js";

interface WgslIncludeRegistry {
  chunks: Map<string, string>;
  version: number;
}

const REGISTRY_SYMBOL = Symbol.for("cesium.webgpu.wgslIncludeRegistry");

function getRegistry(): WgslIncludeRegistry {
  const g = globalThis as Record<symbol, WgslIncludeRegistry | undefined>;
  let reg = g[REGISTRY_SYMBOL];
  if (!reg) {
    reg = { chunks: new Map<string, string>(), version: 0 };
    g[REGISTRY_SYMBOL] = reg;
  }
  return reg;
}

const _wgslIncludeChunks = getRegistry().chunks;

const CSM_ATMOSPHERE_COMMON = /* wgsl */ `
fn raySphereIntersect(origin: vec3<f32>, dir: vec3<f32>, radius: f32) -> vec2<f32> {
  let b = dot(origin, dir);
  let c = dot(origin, origin) - radius * radius;
  let discriminant = b * b - c;
  if (discriminant < 0.0) {
    return vec2<f32>(-1.0, -1.0);
  }
  let sqrtD = sqrt(discriminant);
  return vec2<f32>(-b - sqrtD, -b + sqrtD);
}

fn ozoneDensity(height: f32) -> f32 {
  let center = 25000.0;
  let halfWidth = 15000.0;
  return max(0.0, 1.0 - abs(height - center) / halfWidth);
}

fn rayleighPhase(cosAngle: f32) -> f32 {
  return 3.0 / (16.0 * PI) * (1.0 + cosAngle * cosAngle);
}

fn rayleighPhaseWithDepolarization(cosAngle: f32, rhoN: f32) -> f32 {
  if (rhoN <= 1.0e-5) {
    return rayleighPhase(cosAngle);
  }
  let rho = min(max(rhoN, 0.0), 0.5);
  let gamma = rho / (2.0 - rho);
  let norm = 3.0 / (16.0 * PI * (1.0 + 2.0 * gamma));
  return norm * (1.0 + 3.0 * gamma + (1.0 - gamma) * cosAngle * cosAngle);
}

fn miePhase(cosAngle: f32, g: f32) -> f32 {
  let g2 = g * g;
  let denom = 1.0 + g2 - 2.0 * g * cosAngle;
  return (1.0 - g2) / (4.0 * PI * pow(max(denom, 1.0e-4), 1.5));
}
`.trim();

const CSM_POST_DEPTH = /* wgsl */ `
fn logDepthReverse(logZ: f32, near: f32, far: f32) -> f32 {
  if (far <= near) { return logZ; }
  let log2FarDepthFromNearPlusOne = log2((far - near) + 1.0);
  let depthFromNear = exp2(logZ * log2FarDepthFromNearPlusOne) - 1.0;
  let depthFromCamera = depthFromNear + near;
  return far * (1.0 - near / depthFromCamera) / (far - near);
}
`.trim();

const CSM_LOAD_DEPTH_UV = /* wgsl */ `
fn loadDepthUv(uv: vec2<f32>) -> f32 {
  let dims = textureDimensions(depthTexture);
  let maxCoord = vec2<i32>(max(dims, vec2<u32>(1u))) - vec2<i32>(1);
  let coord = clamp(vec2<i32>(uv * vec2<f32>(dims)), vec2<i32>(0), maxCoord);
  return textureLoad(depthTexture, coord, 0).r;
}
`.trim();

const CSM_TONEMAPPING = /* wgsl */ `
fn csmLuminance(c: vec3<f32>) -> f32 {
  return dot(c, vec3<f32>(0.2126, 0.7152, 0.0722));
}

fn csmPbrNeutralTonemap(colorIn: vec3<f32>) -> vec3<f32> {
  let startCompression: f32 = 0.8 - 0.04;
  let desaturation: f32 = 0.15;
  var color = max(colorIn, vec3<f32>(0.0));
  let x = min(color.r, min(color.g, color.b));
  let offset = select(0.04, x - 6.25 * x * x, x < 0.08);
  color -= vec3<f32>(offset);
  let peak = max(color.r, max(color.g, color.b));
  if (peak < startCompression) {
    return color;
  }
  let d = 1.0 - startCompression;
  let newPeak = 1.0 - d * d / (peak + d - startCompression);
  color *= newPeak / peak;
  let g = 1.0 - 1.0 / (desaturation * (peak - newPeak) + 1.0);
  return mix(color, vec3<f32>(newPeak), g);
}
`.trim();

const CSM_FULLSCREEN_QUAD_VS = /* wgsl */ `
struct VertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vertexMain(@builtin(vertex_index) vertexIndex: u32) -> VertexOutput {
  var out: VertexOutput;
  let x = f32(i32(vertexIndex & 1u) * 4 - 1);
  let y = f32(i32(vertexIndex >> 1u) * 4 - 1);
  out.position = vec4<f32>(x, y, 0.0, 1.0);
  out.uv = vec2<f32>(x * 0.5 + 0.5, 1.0 - (y * 0.5 + 0.5));
  return out;
}
`.trim();

const CSM_TRANSLATE_RELATIVE_TO_EYE = /* wgsl */ `
fn translateRelativeToEye(high: vec3<f32>, low: vec3<f32>) -> vec4<f32> {
    var highDiff = high - camera.encodedCameraHigh;
    if (length(highDiff) == 0.0) { highDiff = vec3<f32>(0.0); }
    let lowDiff = low - camera.encodedCameraLow;
    return vec4<f32>(highDiff + lowDiff, 1.0);
}
`.trim();

const CSM_VERTEX_LOG_DEPTH = /* wgsl */ `
fn csm_vertexLogDepth(clipPosition: vec4<f32>, near: f32) -> f32 {
    return (clipPosition.w - near) + 1.0;
}
`.trim();

const CSM_UPDATE_POSITION_DEPTH = /* wgsl */ `
fn csm_updatePositionDepth(clipPosition: vec4<f32>) -> vec4<f32> {
    var coords = clipPosition;
    coords.z = clamp(coords.z / coords.w, 0.0, 1.0) * coords.w;
    return coords;
}
`.trim();

const CSM_WRITE_LOG_DEPTH = /* wgsl */ `
fn csm_writeLogDepth(depthFromNearPlusOne: f32, oneOverLog2FarDepthFromNearPlusOne: f32) -> f32 {
    return log2(depthFromNearPlusOne) * oneOverLog2FarDepthFromNearPlusOne;
}
`.trim();

const CSM_LOG_DEPTH = /* wgsl */ `
${CSM_VERTEX_LOG_DEPTH}
${CSM_UPDATE_POSITION_DEPTH}
${CSM_WRITE_LOG_DEPTH}
`.trim();

const CSM_OCEAN_CDLOD_GEO = /* wgsl */ `
fn oceanExactSmallSin(x: f32) -> f32 {
  let x2 = x * x;
  let poly = x * (1.0 + x2 * (-0.16666667 + x2 * 0.008333333));
  return select(sin(x), poly, abs(x) < 0.125);
}

fn evaluateWgs84HalfAngleOffset(lon0: f32, lat0: f32, dLon: f32, dLat: f32) -> vec3<f32> {
  let a = 6378137.0; let e2 = 0.0066943799901413165; let oneMinusE2 = 0.9933056200098587;
  let lon = lon0 + dLon; let lat = lat0 + dLat;
  let sinLat0 = sin(lat0); let cosLat0 = cos(lat0); let sinLat = sin(lat); let cosLat = cos(lat);
  let denom0 = sqrt(1.0 - e2 * sinLat0 * sinLat0); let denom1 = sqrt(1.0 - e2 * sinLat * sinLat);
  let n0 = a / denom0;
  let deltaN = (a * e2 * sin(lat + lat0) * oceanExactSmallSin(dLat)) / ((denom0 * denom1) * (denom0 + denom1));
  let halfDLat = dLat * 0.5; let sinHalfDLat = oceanExactSmallSin(halfDLat);
  let deltaCosLat = -2.0 * sin(lat0 + halfDLat) * sinHalfDLat;
  let deltaSinLat = 2.0 * cos(lat0 + halfDLat) * sinHalfDLat;
  let r0 = n0 * cosLat0; let deltaR = deltaN * cosLat + n0 * deltaCosLat;
  let halfDLon = dLon * 0.5; let sinHalfDLon = oceanExactSmallSin(halfDLon);
  let deltaCosLon = -2.0 * sin(lon0 + halfDLon) * sinHalfDLon;
  let deltaSinLon = 2.0 * cos(lon0 + halfDLon) * sinHalfDLon;
  return vec3<f32>(deltaR * cos(lon) + r0 * deltaCosLon, deltaR * sin(lon) + r0 * deltaSinLon, oneMinusE2 * (deltaN * sinLat + n0 * deltaSinLat));
}

fn evaluateSingleHullExclusion(posRelEye: vec3<f32>, centerHighAndFeather: vec4<f32>, centerLowAndHalfLen: vec4<f32>, axisForwardAndHalfBeam: vec4<f32>, axisStarboardAndDraft: vec4<f32>) -> f32 {
  let hullRte = (centerHighAndFeather.xyz - camera.encodedCameraHigh) + (centerLowAndHalfLen.xyz - camera.encodedCameraLow);
  let rel = posRelEye - hullRte; let fwd = axisForwardAndHalfBeam.xyz; let stbd = axisStarboardAndDraft.xyz;
  let upAxis = normalize(cross(stbd, fwd));
  let q = vec3<f32>(abs(dot(rel, fwd)) - max(centerLowAndHalfLen.w, 0.1), abs(dot(rel, stbd)) - max(axisForwardAndHalfBeam.w, 0.1), abs(dot(rel, upAxis)) - max(axisStarboardAndDraft.w, 0.5));
  let outsideDist = length(max(q, vec3<f32>(0.0))) + min(max(q.x, max(q.y, q.z)), 0.0);
  return smoothstep(0.0, max(centerHighAndFeather.w, 0.25), outsideDist);
}

fn evaluateHullExclusionMask(posRelEye: vec3<f32>) -> f32 {
  let count = min(i32(max(ocean.vesselWakeParams.w, 0.0)), 8);
  if (count <= 0) { return 1.0; }
  var mask = 1.0;
  for (var i: i32 = 0; i < count; i = i + 1) {
    let h = hullExclusions[i];
    mask = min(mask, evaluateSingleHullExclusion(posRelEye, h.centerHighAndFeather, h.centerLowAndHalfLen, h.axisForwardAndHalfBeam, h.axisStarboardAndDraft));
  }
  return mask;
}

fn evaluateCdlodEdgeMorphedUv(gridUv: vec2<f32>, rawMorph: f32, edgeMaskBits: u32) -> vec2<f32> {
  let gx = round(gridUv.x * 64.0);
  let gy = round(gridUv.y * 64.0);
  var mx = rawMorph;
  var my = rawMorph;
  if (gx <= 0.5) {
    if ((edgeMaskBits & 1u) != 0u) { my = 1.0; }
    else if ((edgeMaskBits & 16u) != 0u) { my = 0.0; }
  } else if (gx >= 63.5) {
    if ((edgeMaskBits & 2u) != 0u) { my = 1.0; }
    else if ((edgeMaskBits & 32u) != 0u) { my = 0.0; }
  }
  if (gy <= 0.5) {
    if ((edgeMaskBits & 4u) != 0u) { mx = 1.0; }
    else if ((edgeMaskBits & 64u) != 0u) { mx = 0.0; }
  } else if (gy >= 63.5) {
    if ((edgeMaskBits & 8u) != 0u) { mx = 1.0; }
    else if ((edgeMaskBits & 128u) != 0u) { mx = 0.0; }
  }
  return vec2<f32>(
    (gx - mx * (gx - 2.0 * floor(gx * 0.5))) / 64.0,
    (gy - my * (gy - 2.0 * floor(gy * 0.5))) / 64.0,
  );
}
`.trim();

const CSM_OCEAN_TOROIDAL_CLIPMAP = /* wgsl */ `
struct OceanToroidalRingDesc {
  centerAndInvSpan: vec4<f32>,
  offsetAndTexelRad: vec4<f32>,
};
struct OceanToroidalClipmapUniforms {
  rings: array<OceanToroidalRingDesc, 5>,
  _reserved0: vec4<f32>,
  clipmapControl: vec4<f32>,
};
struct OceanToroidalClipmapSample {
  hydro: vec4<f32>,
  depthMeters: f32,
  covered: bool,
  waterTypeCode: u32,
  activeRingTexelRad: f32,
  activeLayer: i32,
  activeRingUv: vec2<f32>,
  shoreDistMeters: f32,
};
fn oceanToroidalWrapLonDelta(delta: f32) -> f32 {
  return delta - round(delta * 0.15915494309) * 6.28318530718;
}
fn oceanFragmentLonLatRad(posRelEye: vec3<f32>) -> vec2<f32> {
  let worldPos = camera.encodedCameraHigh + (camera.encodedCameraLow + posRelEye);
  let dir = normalize(worldPos * vec3<f32>(1.0, 1.0, 1.0067395));
  return vec2<f32>(atan2(dir.y, dir.x), asin(clamp(dir.z, -1.0, 1.0)));
}
fn oceanToroidalEvalRingBlend(
  lonLatRad: vec2<f32>,
  centerAndInvSpan: vec4<f32>,
  offsetAndTexelRad: vec4<f32>,
) -> vec4<f32> {
  if (centerAndInvSpan.z <= 0.0 || centerAndInvSpan.w <= 0.0) {
    return vec4<f32>(0.0, 0.0, 1.0, 2.0);
  }
  let lx = oceanToroidalWrapLonDelta(lonLatRad.x - centerAndInvSpan.x) * centerAndInvSpan.z;
  let ly = (lonLatRad.y - centerAndInvSpan.y) * centerAndInvSpan.w;
  let maxAbs = max(abs(lx), abs(ly));
  let ringUv = fract(vec2<f32>(lx, ly) + vec2<f32>(0.5) + offsetAndTexelRad.xy);
  return vec4<f32>(ringUv.x, ringUv.y, smoothstep(0.36, 0.48, maxAbs), maxAbs);
}
fn decodeOceanNearestWaterType(ringUv: vec2<f32>, hydroLayer: i32) -> u32 {
  let dims = vec2<i32>(max(textureDimensions(ToroidalHydroClipmap, 0), vec2<u32>(1u)));
  let tc = clamp(vec2<i32>(floor(fract(ringUv) * vec2<f32>(dims))), vec2<i32>(0), dims - vec2<i32>(1));
  let rawG = textureLoad(ToroidalHydroClipmap, tc, hydroLayer, 0).g;
  return u32(floor(rawG * 255.0 + 0.5)) & 15u;
}
fn sampleOceanToroidalClipmap(posRelEye: vec3<f32>) -> OceanToroidalClipmapSample {
  var result: OceanToroidalClipmapSample;
  result.hydro = vec4<f32>(0.0);
  result.depthMeters = 0.0;
  result.covered = false;
  result.waterTypeCode = 0u;
  result.activeRingTexelRad = 0.0;
  result.activeLayer = 0;
  result.activeRingUv = vec2<f32>(0.5);
  result.shoreDistMeters = 100000.0;
  if (oceanToroidalClipmap.clipmapControl.x < 0.25) {
    return result;
  }
  let lonLatRad = oceanFragmentLonLatRad(posRelEye);
  var hasFine = false;
  var fineRingIdx: i32 = 0;
  var fineBlend: f32 = 0.0;
  var fineMaxAbs: f32 = 0.0;
  var fineHydro = vec4<f32>(0.0);
  var fineDepth: f32 = 0.0;
  var fineCode: u32 = 0u;
  var fineTexelRad: f32 = 0.0;
  var fineLayer: i32 = 0;
  var fineUv = vec2<f32>(0.5);
  for (var i: i32 = 0; i < 5; i = i + 1) {
    let ring = oceanToroidalClipmap.rings[i];
    let ringEval = oceanToroidalEvalRingBlend(lonLatRad, ring.centerAndInvSpan, ring.offsetAndTexelRad);
    let maxAbs = ringEval.w;
    if (maxAbs > 0.495) {
      continue;
    }
    let ringUv = ringEval.xy;
    let hydroLayer = i * 2;
    let hydroS = textureSampleLevel(ToroidalHydroClipmap, DisplacementSampler, ringUv, hydroLayer, 0.0);
    let bathyS = textureSampleLevel(ToroidalHydroClipmap, DisplacementSampler, ringUv, hydroLayer + 1, 0.0);
    let depthS = bathyS.r * 13056.0 + bathyS.g * 51.0;
    let codeS = decodeOceanNearestWaterType(ringUv, hydroLayer);
    if (!hasFine) {
      fineHydro = hydroS;
      fineDepth = depthS;
      fineCode = codeS;
      fineTexelRad = ring.offsetAndTexelRad.z;
      fineLayer = hydroLayer;
      fineUv = ringUv;
      fineRingIdx = i;
      fineMaxAbs = maxAbs;
      fineBlend = ringEval.z;
      hasFine = true;
      if (fineBlend <= 1.0e-4) {
        result.hydro = fineHydro;
        result.depthMeters = fineDepth;
        result.covered = true;
        result.waterTypeCode = fineCode;
        result.activeRingTexelRad = fineTexelRad;
        result.activeLayer = fineLayer;
        result.activeRingUv = fineUv;
        break;
      }
    } else {
      result.hydro = mix(fineHydro, hydroS, fineBlend);
      result.depthMeters = mix(fineDepth, depthS, fineBlend);
      result.covered = true;
      result.waterTypeCode = select(fineCode, codeS, fineBlend > 0.5);
      result.activeRingTexelRad = mix(fineTexelRad, ring.offsetAndTexelRad.z, fineBlend);
      result.activeLayer = fineLayer;
      result.activeRingUv = fineUv;
      break;
    }
  }
  if (!result.covered && hasFine && fineMaxAbs <= 0.485) {
    result.hydro = fineHydro;
    result.depthMeters = fineDepth;
    result.covered = true;
    result.waterTypeCode = fineCode;
    result.activeRingTexelRad = fineTexelRad;
    result.activeLayer = fineLayer;
    result.activeRingUv = fineUv;
  }
  if (result.covered) {
    if (result.hydro.r <= 0.50) {
      result.shoreDistMeters = 0.0;
    } else if (result.hydro.r < 0.94) {
      let bandM = max(result.activeRingTexelRad * 6378137.0 * 12.0, 48.0);
      result.shoreDistMeters = (result.hydro.r - 0.50) * 2.0 * bandM;
    }
  }
  return result;
}
fn sampleOceanShelfDistanceMeters(
  posRelEye: vec3<f32>,
  clip: OceanToroidalClipmapSample,
  eyeDist: f32,
) -> f32 {
  if (!clip.covered || clip.waterTypeCode != 1u) {
    return clip.shoreDistMeters;
  }
  if (clip.shoreDistMeters < 90000.0 || eyeDist > 9500.0) {
    return clip.shoreDistMeters;
  }
  // Single Ring 2 (110 m/texel, 10-texel EDT => ~1.1 km shelf reach) fragment-only
  // lookup when Ring 0/1 saturates offshore: 0 vertex cost, 1 cached fetch max.
  let cRing = oceanToroidalClipmap.rings[2];
  let cEval = oceanToroidalEvalRingBlend(
    oceanFragmentLonLatRad(posRelEye),
    cRing.centerAndInvSpan,
    cRing.offsetAndTexelRad,
  );
  if (cEval.w > 0.495) {
    return 100000.0;
  }
  let cHydroR = textureSampleLevel(ToroidalHydroClipmap, DisplacementSampler, cEval.xy, 4, 0.0).r;
  if (cHydroR >= 0.975) {
    return 100000.0;
  }
  let ring0BandM = max(clip.activeRingTexelRad * 6378137.0 * 12.0, 48.0);
  let ring2BandM = max(cRing.offsetAndTexelRad.z * 6378137.0 * 10.0, 320.0);
  return max(ring0BandM, max(cHydroR - 0.50, 0.0) * 2.0 * ring2BandM);
}
fn sampleOceanShoreNormalEN(clip: OceanToroidalClipmapSample, fallbackEN: vec2<f32>) -> vec2<f32> {
  if (!clip.covered || clip.hydro.r <= 0.12 || clip.hydro.r >= 0.96) {
    return fallbackEN;
  }
  let dims = vec2<f32>(max(textureDimensions(ToroidalHydroClipmap, 0), vec2<u32>(1u)));
  let stepUv = vec2<f32>(2.5) / dims;
  let hE = textureSampleLevel(ToroidalHydroClipmap, DisplacementSampler, fract(clip.activeRingUv + vec2<f32>(stepUv.x, 0.0)), clip.activeLayer, 0.0).r;
  let hW = textureSampleLevel(ToroidalHydroClipmap, DisplacementSampler, fract(clip.activeRingUv - vec2<f32>(stepUv.x, 0.0)), clip.activeLayer, 0.0).r;
  let hN = textureSampleLevel(ToroidalHydroClipmap, DisplacementSampler, fract(clip.activeRingUv + vec2<f32>(0.0, stepUv.y)), clip.activeLayer, 0.0).r;
  let hS = textureSampleLevel(ToroidalHydroClipmap, DisplacementSampler, fract(clip.activeRingUv - vec2<f32>(0.0, stepUv.y)), clip.activeLayer, 0.0).r;
  let grad = vec2<f32>(hE - hW, hN - hS);
  let gLen = length(grad);
  return select(fallbackEN, grad / max(gLen, 1.0e-5), gLen > 0.015);
}
`.trim();

const CSM_NEAR_FAR_SCALAR = /* wgsl */ `
fn czm_nearFarScalar(scalar: vec4<f32>, distSq: f32) -> f32 {
  let nearDistSq = scalar.x * scalar.x;
  let farDistSq = scalar.z * scalar.z;
  let denom = farDistSq - nearDistSq;
  if (denom <= 0.0) {
    return scalar.y;
  }
  let t = clamp((distSq - nearDistSq) / denom, 0.0, 1.0);
  return mix(scalar.y, scalar.w, t);
}
`.trim();

_wgslIncludeChunks.set(
  "chunks/functions/csm_atmosphereCommon",
  CSM_ATMOSPHERE_COMMON,
);
_wgslIncludeChunks.set("chunks/functions/csm_postDepth", CSM_POST_DEPTH);
_wgslIncludeChunks.set("chunks/functions/csm_loadDepthUv", CSM_LOAD_DEPTH_UV);
_wgslIncludeChunks.set("chunks/functions/csm_tonemapping", CSM_TONEMAPPING);
_wgslIncludeChunks.set(
  "chunks/functions/csm_fullscreenQuadVS",
  CSM_FULLSCREEN_QUAD_VS,
);
_wgslIncludeChunks.set(
  "chunks/functions/csm_translateRelativeToEye",
  CSM_TRANSLATE_RELATIVE_TO_EYE,
);
_wgslIncludeChunks.set(
  "chunks/functions/csm_vertexLogDepth",
  CSM_VERTEX_LOG_DEPTH,
);
_wgslIncludeChunks.set(
  "chunks/functions/csm_updatePositionDepth",
  CSM_UPDATE_POSITION_DEPTH,
);
_wgslIncludeChunks.set(
  "chunks/functions/csm_writeLogDepth",
  CSM_WRITE_LOG_DEPTH,
);
_wgslIncludeChunks.set("chunks/functions/csm_logDepth", CSM_LOG_DEPTH);
_wgslIncludeChunks.set(
  "chunks/functions/csm_oceanCdlodGeo",
  CSM_OCEAN_CDLOD_GEO,
);
_wgslIncludeChunks.set(
  "chunks/functions/csm_oceanToroidalClipmap",
  CSM_OCEAN_TOROIDAL_CLIPMAP,
);
const CSM_OCEAN_WEATHER_COUPLING = /* wgsl */ `
fn applyOceanStormRainNormal(
  worldNormal: vec3<f32>,
  surfEast: vec3<f32>,
  surfNorth: vec3<f32>,
  eastM: f32,
  northM: f32,
  timeSec: f32,
  rainRoughBoost: f32,
  eyeDist: f32,
) -> vec3<f32> {
  if (rainRoughBoost <= 0.004 || eyeDist > 850.0) {
    return worldNormal;
  }
  let rainStrength = clamp(rainRoughBoost * 12.5, 0.0, 1.0) * (1.0 - smoothstep(140.0, 850.0, eyeDist));
  var slopeE = 0.0;
  var slopeN = 0.0;
  for (var layer: i32 = 0; layer < 2; layer = layer + 1) {
    let scale = select(1.15, 0.72, layer == 1);
    let p = vec2<f32>(eastM, northM) * scale + vec2<f32>(f32(layer) * 17.3, f32(layer) * 9.1);
    let cell = floor(p);
    let f = fract(p) - vec2<f32>(0.5);
    let h = fract(sin(dot(cell, vec2<f32>(127.1, 311.7))) * 43758.5453);
    let phase = fract(timeSec * (1.45 + h * 0.65) + h);
    let r = length(f);
    let ringPos = phase * 0.48;
    let ring = sin((r - ringPos) * 44.0) * exp(-abs(r - ringPos) * 18.0) * (1.0 - phase);
    let dir = f / max(r, 1e-4);
    slopeE += dir.x * ring;
    slopeN += dir.y * ring;
  }
  let perturb = (surfEast * slopeE + surfNorth * slopeN) * (0.14 * rainStrength);
  return normalize(worldNormal + perturb);
}

fn evaluateOceanStormFoamBoost(
  rainRoughBoost: f32,
  cloudTransmittance: f32,
  fade: f32,
) -> f32 {
  if (rainRoughBoost <= 0.005) {
    return 0.0;
  }
  let stormW = clamp(rainRoughBoost * 12.5, 0.0, 1.0) * clamp(1.15 - cloudTransmittance, 0.25, 1.0);
  return stormW * 0.24 * fade;
}
`;

const CSM_OCEAN_SHADING_HELPERS = /* wgsl */ `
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
const CAP_OMEGA_A: f32 = 22.81506;
const CAP_OMEGA_B: f32 = 31.73720;
const CAP_OMEGA_C: f32 = 52.39761;
const CAP_OMEGA_D: f32 = 113.54107;
fn evaluateCapillaryDispersionSlope(uv: vec2<f32>, simTime: f32, detailFade: f32, capGate: f32) -> vec2<f32> {
  let w = detailFade * capGate; if (w <= 1.0e-3) { return vec2<f32>(0.0, 0.0); }
  let planeM = (uv - ocean.uvOffset) * max(ocean.patchL, 1.0);
  let pA = vec2<f32>(planeM.x * 0.90631 - planeM.y * 0.42262, planeM.x * 0.42262 + planeM.y * 0.90631);
  let pB = vec2<f32>(planeM.x * 0.76604 + planeM.y * 0.64279, -planeM.x * 0.64279 + planeM.y * 0.76604);
  var slope = vec2<f32>(cos(pA.x * 52.0 - simTime * CAP_OMEGA_A), sin(pA.y * 58.0 - simTime * CAP_OMEGA_A * 1.05)) * 0.032;
  let midFade = smoothstep(0.30, 0.95, detailFade);
  if (midFade > 1.0e-3) {
    slope += vec2<f32>(sin(pB.x * 96.0 - simTime * CAP_OMEGA_B), cos(pB.y * 108.0 + simTime * CAP_OMEGA_B * 0.94)) * (0.021 * midFade);
  }
  let glitterFade = smoothstep(0.40, 0.98, detailFade);
  if (glitterFade > 1.0e-3) {
    slope += vec2<f32>(cos(pA.y * 210.0 - simTime * CAP_OMEGA_C), sin(pA.x * 232.0 + simTime * CAP_OMEGA_C * 0.97)) * (0.016 * glitterFade);
    slope += vec2<f32>(sin(pB.x * 480.0 - simTime * CAP_OMEGA_D * 0.85), cos(pB.y * 512.0 - simTime * CAP_OMEGA_D)) * (0.010 * glitterFade);
  }
  return slope * w;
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
  let surfFoam = clamp(crest4 * breakOnset * groupMod * smoothstep(0.05, 0.55, detailFade) * 0.92, 0.0, 0.95);
  let plungeLip = cos(ph) * smoothstep(0.45, 1.35, iribarren) * breakOnset * 0.28 * (0.35 + 0.65 * detailFade);
  let huntRunup = clamp(shoreS * sqrt(max(waveH * 68.0, 0.04)), 0.12, 1.85);
  let swashBand = (1.0 - smoothstep(0.02, huntRunup, bathyDepth)) * (0.35 + 0.65 * detailFade); let swashCyc = fract(simTime / 4.8 + alongShore * 0.003);
  let uQuad = select(1.0 - ((swashCyc - 0.35) / 0.65) * ((swashCyc - 0.35) / 0.65), 1.0 - ((0.35 - swashCyc) / 0.35) * ((0.35 - swashCyc) / 0.35), swashCyc < 0.35);
  return vec4<f32>(surfFoam, plungeLip, clamp(swashBand * exp(-max(swashCyc - 0.35, 0.0) * 3.0) * max(uQuad, 0.0), 0.0, 1.0), clamp(swashBand * exp(-swashCyc * 0.40), 0.0, 1.0));
}
`.trim();

_wgslIncludeChunks.set(
  "chunks/functions/csm_nearFarScalar",
  CSM_NEAR_FAR_SCALAR,
);
_wgslIncludeChunks.set(
  "chunks/ocean/oceanWeatherCoupling",
  CSM_OCEAN_WEATHER_COUPLING,
);
const CSM_OCEAN_REFLECTIONS = /* wgsl */ `
fn sampleOceanSkyCloudProbe(
  reflectDir: vec3<f32>,
  east: vec3<f32>,
  north: vec3<f32>,
  upDir: vec3<f32>,
  roughness: f32,
) -> vec4<f32> {
  let e = dot(reflectDir, east);
  let n = dot(reflectDir, north);
  let u = max(dot(reflectDir, upDir), 0.002);
  let invL1 = 1.0 / max(abs(e) + abs(n) + u, 1.0e-6);
  let octUv = clamp(vec2<f32>(e * invL1, n * invL1) * 0.5 + vec2<f32>(0.5), vec2<f32>(0.015), vec2<f32>(0.985));
  let mip = clamp(roughness * 2.0, 0.0, 1.5);
  return textureSampleLevel(SkyCloudEnvProbe, OceanClampSampler, octUv, mip);
}

fn evaluateOceanCoastalSsr(
  posRelEye: vec3<f32>,
  reflectDir: vec3<f32>,
  fragPosition: vec4<f32>,
  fragLogDepth: f32,
  eyeDist: f32,
  roughness: f32,
  upDir: vec3<f32>,
) -> vec4<f32> {
  if (
    eyeDist > 2200.0 ||
    roughness > 0.36 ||
    ocean.viewRow2.w <= 0.5 ||
    ocean.refractionParams.x <= 0.5 ||
    dot(reflectDir, upDir) < -0.04
  ) {
    return vec4<f32>(0.0);
  }
  let roughGate = 1.0 - smoothstep(0.09, 0.36, roughness);
  let distGate = 1.0 - smoothstep(950.0, 2200.0, eyeDist);
  if (roughGate * distGate <= 0.01) {
    return vec4<f32>(0.0);
  }
  //>>ifdef LOG_DEPTH
  let waterEyeZ = max((fragLogDepth - 1.0) + camera.logDepthNearFar.x, 1.0e-4);
  //>>else
  let waterEyeZ = 1.0 / max(fragPosition.w, 1.0e-7);
  //>>endif
  let sliceNearFar = vec2<f32>(ocean.viewRow0.w, ocean.viewRow1.w);
  let baseStep = clamp(eyeDist * 0.042, 3.5, 32.0);
  var prevT = 0.0;
  var t = baseStep;
  for (var i: i32 = 0; i < 6; i = i + 1) {
    let marchPos = posRelEye + reflectDir * t;
    let clip = camera.mvpRelativeToEye * vec4<f32>(marchPos, 1.0);
    if (clip.w <= 0.15) {
      break;
    }
    let ndc = clip.xy / clip.w;
    let uv = vec2<f32>(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
    if (uv.x < 0.01 || uv.x > 0.99 || uv.y < 0.01 || uv.y > 0.99) {
      break;
    }
    let rayEyeZ = clip.w;
    let sceneEyeZ = loadSceneEyeZAtUV(uv, camera.logDepthNearFar, sliceNearFar);
    if (sceneEyeZ > 0.0 && sceneEyeZ > waterEyeZ * 0.985) {
      let depthDiff = rayEyeZ - sceneEyeZ;
      let thickness = max(4.5, t * 0.24);
      if (depthDiff > 0.0 && depthDiff < thickness) {
        // 1 midpoint refinement step for crisp cliff/island/peak silhouettes.
        let midT = 0.5 * (prevT + t);
        let midClip = camera.mvpRelativeToEye * vec4<f32>(posRelEye + reflectDir * midT, 1.0);
        var hitUv = uv;
        if (midClip.w > 0.15) {
          let mNdc = midClip.xy / midClip.w;
          let mUv = vec2<f32>(mNdc.x * 0.5 + 0.5, 0.5 - mNdc.y * 0.5);
          if (mUv.x > 0.01 && mUv.x < 0.99 && mUv.y > 0.01 && mUv.y < 0.99) {
            let mZ = loadSceneEyeZAtUV(mUv, camera.logDepthNearFar, sliceNearFar);
            if (mZ > 0.0 && midClip.w >= mZ && (midClip.w - mZ) < thickness) {
              hitUv = mUv;
            }
          }
        }
        let edgeFade = smoothstep(0.01, 0.10, hitUv.x) * (1.0 - smoothstep(0.90, 0.99, hitUv.x))
          * smoothstep(0.01, 0.12, hitUv.y) * (1.0 - smoothstep(0.88, 0.99, hitUv.y));
        let thickFade = 1.0 - smoothstep(thickness * 0.35, thickness, depthDiff);
        let hitRgb = sampleRefractionBackdropColor(hitUv);
        return vec4<f32>(hitRgb, clamp(edgeFade * thickFade * roughGate * distGate * 0.88, 0.0, 0.88));
      }
    }
    prevT = t;
    t = t * 1.92 + baseStep * 0.5;
  }
  return vec4<f32>(0.0);
}

fn evaluateOceanShallowShelfRefraction(
  baseRefraction: vec4<f32>,
  fragPosition: vec4<f32>,
  fragLogDepth: f32,
  eyeDist: f32,
  worldNormal: vec3<f32>,
  deepWaterBody: vec3<f32>,
  bathyDepth: f32,
  bathyJerlov: f32,
  columnSlant: f32,
  toroidalCovered: bool,
) -> vec4<f32> {
  if (
    baseRefraction.w > 0.5 ||
    !toroidalCovered ||
    bathyDepth <= 0.05 ||
    bathyDepth >= 16.0 ||
    ocean.viewRow2.w <= 0.5 ||
    ocean.refractionParams.x <= 0.5
  ) {
    return baseRefraction;
  }
  let screenUV = clamp(fragPosition.xy / max(camera.viewportSize, vec2<f32>(1.0, 1.0)), vec2<f32>(0.001, 0.001), vec2<f32>(0.999, 0.999));
  //>>ifdef LOG_DEPTH
  let waterEyeZ = max((fragLogDepth - 1.0) + camera.logDepthNearFar.x, 1.0e-4);
  //>>else
  let waterEyeZ = 1.0 / max(fragPosition.w, 1.0e-7);
  //>>endif
  let sliceNearFar = vec2<f32>(ocean.viewRow0.w, ocean.viewRow1.w);
  let sceneEyeZCenter = loadSceneEyeZAtUV(screenUV, camera.logDepthNearFar, sliceNearFar);
  if (sceneEyeZCenter <= 0.0 || sceneEyeZCenter < waterEyeZ - 0.35) {
    return baseRefraction;
  }
  let raySlantPerEyeZ = clamp(eyeDist / max(waterEyeZ, 1.0e-3), 1.0, 4.0);
  let opticalPathM = max(max(sceneEyeZCenter - waterEyeZ, 0.0) * raySlantPerEyeZ, bathyDepth * columnSlant);
  var useUv = screenUV;
  if (sceneEyeZCenter > waterEyeZ) {
    let candUv = computeRefractedScreenUV(screenUV, vec2<f32>(-dot(ocean.viewRow0.xyz, worldNormal), -dot(ocean.viewRow1.xyz, worldNormal)), waterEyeZ, sceneEyeZCenter, eyeDist, raySlantPerEyeZ);
    if (loadSceneEyeZAtUV(candUv, camera.logDepthNearFar, sliceNearFar) > waterEyeZ) {
      useUv = candUv;
    }
  }
  let trans = evaluateBeerLambertTransmittance(bathyJerlov, opticalPathM);
  return vec4<f32>(deepWaterBody + (sampleRefractionBackdropColor(useUv) - deepWaterBody) * trans, 1.0);
}
`.trim();

_wgslIncludeChunks.set(
  "chunks/ocean/oceanShadingHelpers",
  CSM_OCEAN_SHADING_HELPERS,
);
const CSM_OCEAN_SHORELINE = /* wgsl */ `
fn evaluateOceanCoastalDepthMeters(clip: OceanToroidalClipmapSample, fallbackDepthM: f32) -> f32 {
  let baseDepth = select(
    fallbackDepthM,
    select(clip.depthMeters, min(fallbackDepthM, clip.depthMeters), fallbackDepthM > 0.01),
    clip.covered && clip.depthMeters > 0.01,
  );
  if (!clip.covered) {
    return baseDepth;
  }
  if (clip.hydro.r <= 0.50) {
    return 0.0;
  }
  // Signed offshore distance from the 0.50 coastline contour (metres), extended
  // across the Ring 0 -> Ring 1/2 cascade so coral reef shelves & outer-reef surf
  // stay strictly within 0..1.4 km of real shorelines with 0 open-ocean turquoise bleed.
  let sdfBandM = max(clip.activeRingTexelRad * 6378137.0 * 12.0, 48.0);
  let localShoreDistM = max(clip.hydro.r - 0.50, 0.0) * 2.0 * sdfBandM;
  let shoreDistM = select(localShoreDistM, clip.shoreDistMeters, clip.shoreDistMeters < 90000.0);
  // Gently sloping sandy lagoon & carbonate reef terrace (0..320 m shallow bay
  // 0..2.8 m, 320..840 m coral terrace 2.8..7.0 m, crisp drop-off >= 26 m past 1.1 km).
  let innerBeachDepth = min(shoreDistM, 320.0) * 0.0088;
  let reefFlatDepth = clamp((shoreDistM - 320.0) / 520.0, 0.0, 1.0) * 4.2;
  let dropoffDepth = smoothstep(760.0, 1120.0, shoreDistM) * 24.0;
  let coastalShelfDepth = innerBeachDepth + reefFlatDepth + dropoffDepth;
  let shelfWeight = 1.0 - smoothstep(880.0, 1140.0, shoreDistM);
  let offshoreFloor = smoothstep(940.0, 1160.0, shoreDistM) * max(coastalShelfDepth, 26.0);
  let validBase = max(select(max(coastalShelfDepth, 26.0), baseDepth, baseDepth > 0.01), offshoreFloor);
  return mix(validBase, min(validBase, coastalShelfDepth), shelfWeight);
}

fn evaluateOceanBasinFetchScale(clip: OceanToroidalClipmapSample) -> f32 {
  if (!clip.covered) {
    return 1.0;
  }
  // Hard dry-land zero-wave clamp: dry shoreline vertices (hydro.r <= 0.46) receive 0.0 FFT displacement.
  let dryLandClamp = smoothstep(0.46, 0.58, clip.hydro.r);
  if (dryLandClamp <= 1.0e-4) {
    return 0.0;
  }
  let code = clip.waterTypeCode;
  if (code == 9u) {
    // Rivers & canals: calm fetch-limited surface ripples aligned to flow.
    return 0.10 * dryLandClamp;
  }
  if (code >= 2u && code <= 8u) {
    // Inland lakes, glacial/rift/hypersaline basins, reservoirs, wetlands.
    let basinWidthM = max(clip.hydro.r - 0.5, 0.0) * 2.0 * max(clip.activeRingTexelRad * 6378137.0 * 6.0, 30.0);
    return clamp(0.08 + smoothstep(20.0, 2200.0, basinWidthM) * 0.16, 0.08, 0.24) * dryLandClamp;
  }
  // Open ocean / coastal bays (code == 1u or unclassified water):
  // McCowan/Miche depth-limited shoaling (H_max = 0.78 * d) and swash decay to 0.0 at shoreline.
  let d = evaluateOceanCoastalDepthMeters(clip, 35.0);
  let shoalBoost = select(1.0, min(pow(22.0 / max(d, 1.5), 0.14), 1.24), d > 0.5 && d < 22.0);
  let breakLimit = (0.78 * d) / 1.8;
  let swashDecay = smoothstep(0.0, 2.5, d);
  return clamp(dryLandClamp * min(shoalBoost * swashDecay, breakLimit), 0.0, 1.18);
}

// Nyquist-safe 3D shoaling & gentle shoreward lean (wavelength >= 44 m) oriented
// along the smoothed EDT coastline normal. Returns vec4(dE, dN, dUp, waveAmpScale).
fn evaluateDecimaShorelineVertexOffset(
  clip: OceanToroidalClipmapSample,
  eastM: f32,
  northM: f32,
  windUnitEN: vec2<f32>,
  simTime: f32,
) -> vec4<f32> {
  let fetchScale = evaluateOceanBasinFetchScale(clip);
  if (!clip.covered || clip.waterTypeCode != 1u || clip.hydro.r <= 0.50 || clip.hydro.r >= 0.94) {
    return vec4<f32>(0.0, 0.0, 0.0, fetchScale);
  }
  let d = evaluateOceanCoastalDepthMeters(clip, 35.0);
  let wetGate = smoothstep(0.50, 0.62, clip.hydro.r) * smoothstep(0.35, 3.0, d) * clamp((0.78 * d) / 1.8, 0.0, 1.0);
  if (wetGate <= 1.0e-3) {
    return vec4<f32>(0.0, 0.0, 0.0, fetchScale);
  }
  let shoreNormalEN = sampleOceanShoreNormalEN(clip, -windUnitEN);
  let shoreTangentEN = vec2<f32>(-shoreNormalEN.y, shoreNormalEN.x);
  let distShoreNorm = clamp((clip.hydro.r - 0.50) / 0.42, 0.0, 1.0);
  let surfZone = smoothstep(0.06, 0.28, distShoreNorm) * (1.0 - smoothstep(0.62, 1.0, distShoreNorm)) * (1.0 - smoothstep(4.5, 9.5, d)) * wetGate;
  if (surfZone <= 1.0e-3) {
    return vec4<f32>(0.0, 0.0, 0.0, fetchScale);
  }
  let alongM = dot(vec2<f32>(eastM, northM), shoreTangentEN);
  let arcBreakup = sin(alongM * 0.019 + simTime * 0.18) * 1.45 + cos(alongM * 0.041 - simTime * 0.11) * 0.75;
  let phA = distShoreNorm * 11.5 + simTime * 1.35 + arcBreakup;
  let phB = distShoreNorm * 16.2 + simTime * 1.62 - arcBreakup * 0.75 + 2.1;
  let shoalA = max(0.0, sin(phA + 0.42 * sin(phA)));
  let shoalB = max(0.0, sin(phB + 0.36 * sin(phB)));
  let uplift = (shoalA * shoalA * 0.68 + shoalB * shoalB * 0.34) * surfZone;
  let shoreLean = (sin(phA) * 0.65 + sin(phB) * 0.32) * surfZone * (1.0 - distShoreNorm * 0.45);
  return vec4<f32>(
    -shoreNormalEN.x * shoreLean * 1.15,
    -shoreNormalEN.y * shoreLean * 1.15,
    uplift * 0.95,
    fetchScale,
  );
}

// Fragment-resolution Decima curling wave slope, emerald backlit tube glow,
// McCowan depth-limited breaking roller foam, contour-parallel shoreward surf
// bands (visible cleanly from sea level through 1.2 km flight altitude), and
// wet-shore swash run-up sheet. Returns vec4(foam, curlSlopeMag, emeraldCurlGlow, swashSheet).
fn evaluateDecimaShorelineSurfFragment(
  clip: OceanToroidalClipmapSample,
  shoreNormalEN: vec2<f32>,
  shoreEastM: f32,
  shoreNorthM: f32,
  chopFactor: f32,
  simTime: f32,
  eyeDist: f32,
  detailFade: f32,
  foamSpume: f32,
) -> vec4<f32> {
  if (!clip.covered || clip.waterTypeCode != 1u || eyeDist > 9500.0 || clip.hydro.r <= 0.47 || clip.shoreDistMeters > 1150.0) {
    return vec4<f32>(0.0);
  }
  let distFade = 1.0 - smoothstep(4200.0, 9500.0, eyeDist);
  let flightVisibility = 1.0 + 0.40 * smoothstep(320.0, 2400.0, eyeDist);
  let energy = clamp((0.62 + chopFactor * 0.60) * flightVisibility, 0.44, 1.60) * distFade;
  let d = evaluateOceanCoastalDepthMeters(clip, 35.0);
  let hRaw = max(0.35 + chopFactor * 1.45, 0.25);
  let breakExcess = clamp(1.0 - min((0.78 * d) / hRaw, 1.0), 0.0, 1.0) * smoothstep(0.49, 0.60, clip.hydro.r);
  let shoreTangentEN = vec2<f32>(-shoreNormalEN.y, shoreNormalEN.x);
  let alongM = dot(vec2<f32>(shoreEastM, shoreNorthM), shoreTangentEN);
  let distShoreNorm = clamp((clip.hydro.r - 0.50) / 0.48, 0.0, 1.0);
  let sdM = clip.shoreDistMeters;
  let arcBreak = sin(alongM * 0.0095 + simTime * 0.12) * 1.65 + cos(alongM * 0.023 - simTime * 0.08) * 0.92 + sin(alongM * 0.055 + 0.8) * 0.42;
  // Natural channel breaks: go cleanly to 0.0 across sandy lagoon boat passes so
  // surf breaks into discontinuous curved crescent arcs instead of continuous rings.
  let channelNoise = sin(alongM * 0.0052 + sdM * 0.0045) * 0.55 + cos(alongM * 0.0138 - sdM * 0.0068 - 0.7) * 0.45;
  let innerGap = smoothstep(-0.08, 0.48, channelNoise);
  let outerGap = smoothstep(0.06, 0.56, sin(alongM * 0.0044 - 1.1) * 0.58 + cos(alongM * 0.0115 + sdM * 0.0032) * 0.42);
  let crestPow = mix(5.8, 4.2, smoothstep(450.0, 2600.0, eyeDist));
  // 1) Widely spaced inner-shore plunging break (~95 m spacing) only in shallow surf zone.
  let phA = sdM * 0.065 + simTime * 1.15 + arcBreak;
  let crestA = pow(max(0.0, sin(phA + 0.52 * sin(phA))), crestPow);
  let surfBand = smoothstep(32.0, 75.0, sdM) * (1.0 - smoothstep(145.0, 260.0, sdM)) * (1.0 - smoothstep(3.5, 6.2, d));
  // 2) Bold, widely spaced outer-reef crescent swell breaks (~220 m spacing) strictly on coral terrace.
  let reefShelfEnv = smoothstep(260.0, 420.0, sdM) * (1.0 - smoothstep(760.0, 960.0, sdM)) * smoothstep(2.0, 3.2, d) * (1.0 - smoothstep(6.2, 8.8, d));
  let reefPh = sdM * 0.028 + simTime * 0.95 + arcBreak * 1.35;
  let reefRaw = max(0.0, sin(reefPh + 0.55 * sin(reefPh)));
  let reefBreaker = (pow(reefRaw, crestPow) * 1.05 + pow(reefRaw, 2.2) * 0.24) * reefShelfEnv;
  let curlFace = max(0.0, cos(phA + 0.35 * sin(phA))) * max(surfBand, reefShelfEnv * 0.75) * (0.40 + 0.60 * detailFade);
  let closeCurlFade = 1.0 - smoothstep(220.0, 1100.0, eyeDist);
  let emeraldGlow = clamp(max(crestA * innerGap, reefBreaker * outerGap) * (0.48 + 0.52 * curlFace) * energy * closeCurlFade * 1.10, 0.0, 1.0);
  let fineSpume = 0.52 + 0.48 * sin(alongM * 0.095 + sdM * 0.22) * cos(alongM * 0.058 - simTime * 0.35);
  let breakingRoller = max(
    max(crestA * surfBand * innerGap * 1.05, reefBreaker * outerGap * 1.18),
    breakExcess * 0.42 * crestA * innerGap,
  ) * fineSpume;
  let rollerFoam = clamp(breakingRoller * energy * foamSpume, 0.0, 0.95);
  // Thin delicate white swash wash hugging the sand edge (0..38 m).
  let swashEnv = smoothstep(0.492, 0.528, clip.hydro.r) * (1.0 - smoothstep(0.542, 0.595, clip.hydro.r)) * (1.0 - smoothstep(0.9, 2.4, d));
  let swashPhase = fract(simTime * 0.215 + alongM * 0.0045 + sin(alongM * 0.015) * 0.22);
  let swashSurge = sin(swashPhase * 3.14159265) * exp(-max(swashPhase - 0.35, 0.0) * 2.4);
  let swashSheet = clamp(swashEnv * (0.48 + 0.52 * swashSurge) * (0.55 + 0.45 * fineSpume) * energy * foamSpume * 0.92, 0.0, 0.88);
  let curlSlopeMag = cos(phA) * 0.38 * surfBand * innerGap * energy * (0.35 + 0.65 * detailFade);
  return vec4<f32>(max(rollerFoam, swashSheet), curlSlopeMag, emeraldGlow, swashSheet);
}

// Physical Beer-Lambert shallow-reef opacity for coastal alpha compositing
// (works seamlessly from sea level through 2.2+ km flight altitude so shallow
// satellite reefs & coral shoals shine through while deep water, specular
// reflections, and breaking surf stay opaque).
fn evaluateCoastalBeerLambertAlpha(
  bathyDepth: f32,
  columnSlant: f32,
  fresnel: f32,
  foamActive: f32,
  covered: bool,
  fallbackCloseAlpha: f32,
) -> f32 {
  if (!covered || bathyDepth <= 0.0 || bathyDepth >= 24.0) {
    return fallbackCloseAlpha;
  }
  let opticalDepth = bathyDepth * clamp(columnSlant, 1.0, 2.8);
  let beerT = exp(-opticalDepth * vec3<f32>(0.26, 0.088, 0.044));
  let reefOpacity = clamp(1.0 - dot(beerT, vec3<f32>(0.20, 0.52, 0.28)), 0.18, 0.98);
  let reflOpaque = mix(reefOpacity, 0.99, clamp(fresnel * 0.65 + foamActive * 0.96, 0.0, 1.0));
  let shelfFade = smoothstep(11.0, 20.0, bathyDepth);
  return mix(reflOpaque, fallbackCloseAlpha, shelfFade);
}
`.trim();

_wgslIncludeChunks.set("chunks/ocean/oceanReflections", CSM_OCEAN_REFLECTIONS);
_wgslIncludeChunks.set("chunks/ocean/oceanShoreline", CSM_OCEAN_SHORELINE);
registerOceanSurfaceWgslChunks(_wgslIncludeChunks);

/**
 * Resolves a registered WGSL include chunk name (or undefined when unknown).
 */
export function resolveWgslIncludeChunk(name: string): string | undefined {
  return getRegistry().chunks.get(name);
}

/**
 * Returns a monotonically increasing revision incremented on every chunk
 * registration so preprocessor expand caches stay coherent with dynamic updates.
 */
export function getWgslIncludeVersion(): number {
  return getRegistry().version;
}

/**
 * Registers or overrides a named WGSL include chunk (used by custom shaders
 * and preprocessor test harnesses).
 */
export function registerWgslIncludeChunk(name: string, source: string): void {
  const reg = getRegistry();
  reg.chunks.set(name, source);
  reg.version++;
}
