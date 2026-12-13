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
fn evaluateWgs84HalfAngleOffset(lon0: f32, lat0: f32, dLon: f32, dLat: f32) -> vec3<f32> {
  let a = 6378137.0; let e2 = 0.0066943799901413165; let oneMinusE2 = 0.9933056200098587;
  let lon = lon0 + dLon; let lat = lat0 + dLat;
  let sinLat0 = sin(lat0); let cosLat0 = cos(lat0); let sinLat = sin(lat); let cosLat = cos(lat);
  let denom0 = sqrt(1.0 - e2 * sinLat0 * sinLat0); let denom1 = sqrt(1.0 - e2 * sinLat * sinLat);
  let n0 = a / denom0;
  let deltaN = (a * e2 * sin(lat + lat0) * sin(dLat)) / ((denom0 * denom1) * (denom0 + denom1));
  let halfDLat = dLat * 0.5; let sinHalfDLat = sin(halfDLat);
  let deltaCosLat = -2.0 * sin(lat0 + halfDLat) * sinHalfDLat;
  let deltaSinLat = 2.0 * cos(lat0 + halfDLat) * sinHalfDLat;
  let r0 = n0 * cosLat0; let deltaR = deltaN * cosLat + n0 * deltaCosLat;
  let halfDLon = dLon * 0.5; let sinHalfDLon = sin(halfDLon);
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
  "chunks/functions/csm_nearFarScalar",
  CSM_NEAR_FAR_SCALAR,
);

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
