// RTE ENU foliage PBR vertex and fragment shader supporting per-instance geodetic
// up/ENU orientation, Crysis main-bend wind, octahedral far impostor blend,
// two-sided subsurface leaf translucency, canopy AO, LOG_DEPTH, and MRT output.

override OVR_REVERSE_Z: bool = false;

//>>include "chunks/functions/csm_logDepth"

struct VegetationViewUniforms {
  viewProjRTE: mat4x4<f32>,
  cameraHigh: vec4<f32>,
  cameraLow: vec4<f32>,
  enuEast: vec4<f32>,
  enuNorth: vec4<f32>,
  enuUp: vec4<f32>,
  sunDir: vec4<f32>,
  // x: windX, y: windY, z: timeSeconds, w: bendScale
  windParams: vec4<f32>,
  // x: impostorStartMeters, y: fadeEndMeters, z: subsurfaceStrength, w: alphaCutoff
  lodParams: vec4<f32>,
  // x: near, y: oneOverLog2FarDepthFromNearPlusOne, z/w: reserved
  logDepthParams: vec4<f32>,
  // x: isHdr (1.0 for pre-tonemap linear HDR, 0.0 for SDR sRGB), y/z/w: reserved
  hdrControl: vec4<f32>,
};

struct VegetationInstance {
  posHighX: f32,
  posHighY: f32,
  posHighZ: f32,
  posLowX: f32,
  posLowY: f32,
  posLowZ: f32,
  yaw: f32,
  scale: f32,
  speciesId: u32,
  featureId: u32,
  windPhase: f32,
  flags: u32,
};

struct VertexInput {
  @location(0) localPos: vec3<f32>,
  @location(1) localNormal: vec3<f32>,
  @location(2) uv: vec2<f32>,
};

struct VertexOutput {
  @builtin(position) clipPosition: vec4<f32>,
  @location(0) worldNormal: vec3<f32>,
  @location(1) uv: vec2<f32>,
  @location(2) @interpolate(flat) eyeDist: f32,
  @location(3) @interpolate(flat) leafTint: vec3<f32>,
  @location(4) @interpolate(flat) impostorWeight: f32,
//>>ifdef LOG_DEPTH
  @location(5) v_logDepth: f32,
//>>endif
};

struct VegetationFragOutput {
  @location(0) color: vec4<f32>,
//>>ifdef LOG_DEPTH
  @builtin(frag_depth) depth: f32,
//>>endif
};

struct VegetationMrtOutput {
  @location(0) color: vec4<f32>,
  @location(1) normalRoughness: vec4<f32>,
//>>ifdef LOG_DEPTH
  @builtin(frag_depth) depth: f32,
//>>endif
};

@group(0) @binding(0) var<uniform> view : VegetationViewUniforms;
@group(0) @binding(1) var<storage, read> instances : array<VegetationInstance>;

fn evaluateCrysisMainBend(local: vec3<f32>, windXY: vec2<f32>, bendScale: f32) -> vec3<f32> {
  let origLen = length(local);
  if (origLen <= 1.0e-5 || local.z <= 0.0) {
    return local;
  }
  let bend = local.z * local.z * bendScale;
  let shifted = vec3<f32>(local.x + windXY.x * bend, local.y + windXY.y * bend, local.z);
  let newLen = max(length(shifted), 1.0e-5);
  return shifted * (origLen / newLen);
}

fn interleavedGradientNoise(pixelPos: vec2<f32>) -> f32 {
  let magic = vec3<f32>(0.06711056, 0.00583715, 52.9829189);
  return fract(magic.z * fract(dot(pixelPos, magic.xy)));
}

fn linearToSrgbVeg(c: vec3<f32>) -> vec3<f32> {
  return pow(max(c, vec3<f32>(0.0)), vec3<f32>(1.0 / 2.2));
}

@vertex
fn vertexMain(
  input: VertexInput,
  @builtin(instance_index) instanceIdx: u32,
) -> VertexOutput {
  let inst = instances[instanceIdx];
  let instHigh = vec3<f32>(inst.posHighX, inst.posHighY, inst.posHighZ);
  let instLow = vec3<f32>(inst.posLowX, inst.posLowY, inst.posLowZ);
  let anchorRTE = (instHigh - view.cameraHigh.xyz) + (instLow - view.cameraLow.xyz);
  let eyeDist = length(anchorRTE);

  // Per-instance geodetic ENU orientation so wide planetary tiles curve with WGS84.
  let instOriginLenSq = dot(instHigh, instHigh);
  var localUp = view.enuUp.xyz;
  var localEast = view.enuEast.xyz;
  var localNorth = view.enuNorth.xyz;
  if (instOriginLenSq > 1.0) {
    localUp = normalize(instHigh + instLow);
    let poleRef = select(
      vec3<f32>(0.0, 0.0, 1.0),
      vec3<f32>(0.0, 1.0, 0.0),
      abs(localUp.z) > 0.999,
    );
    localEast = normalize(cross(poleRef, localUp));
    localNorth = normalize(cross(localUp, localEast));
  }

  let c = cos(inst.yaw);
  let s = sin(inst.yaw);
  let rotatedLocal = vec3<f32>(
    input.localPos.x * c - input.localPos.y * s,
    input.localPos.x * s + input.localPos.y * c,
    input.localPos.z,
  ) * inst.scale;

  let gust = 0.75 + 0.25 * sin(view.windParams.z * 2.1 + inst.windPhase);
  let bentLocal = evaluateCrysisMainBend(
    rotatedLocal,
    view.windParams.xy * gust,
    view.windParams.w,
  );

  let offsetRTE =
    localEast * bentLocal.x +
    localNorth * bentLocal.y +
    localUp * bentLocal.z;
  let posRTE = anchorRTE + offsetRTE;

  let rotatedN = vec3<f32>(
    input.localNormal.x * c - input.localNormal.y * s,
    input.localNormal.x * s + input.localNormal.y * c,
    input.localNormal.z,
  );
  let worldN = normalize(
    localEast * rotatedN.x +
    localNorth * rotatedN.y +
    localUp * rotatedN.z,
  );

  var out: VertexOutput;
  var clipPos = view.viewProjRTE * vec4<f32>(posRTE, 1.0);
//>>ifdef LOG_DEPTH
  out.v_logDepth = csm_vertexLogDepth(clipPos, view.logDepthParams.x);
  clipPos = csm_updatePositionDepth(clipPos);
//>>else
  if (!OVR_REVERSE_Z && clipPos.w > 0.0) {
    clipPos.z = clipPos.z;
  }
//>>endif
  out.clipPosition = clipPos;
  out.worldNormal = worldN;
  out.uv = input.uv;
  out.eyeDist = eyeDist;
  let tintBias = f32(inst.speciesId & 3u) * 0.08;
  out.leafTint = vec3<f32>(0.11 + tintBias, 0.28 + tintBias * 0.5, 0.08);
  out.impostorWeight = smoothstep(
    view.lodParams.x,
    max(view.lodParams.x + 50.0, view.lodParams.y),
    eyeDist,
  );
  return out;
}

fn evaluateVegetationShading(input: VertexOutput) -> vec3<f32> {
  let dither = interleavedGradientNoise(input.clipPosition.xy);
  let distFade = 1.0 - smoothstep(view.lodParams.y * 0.8, view.lodParams.y, input.eyeDist);
  let coverage = distFade * mix(0.95, 0.82, input.impostorWeight);
  if (coverage < max(view.lodParams.w, 0.05) + dither * 0.25) {
    discard;
  }

  let n = normalize(input.worldNormal);
  let sunDir = normalize(view.sunDir.xyz);
  let nDotL = max(dot(n, sunDir), 0.0);
  let backLight = max(dot(-n, sunDir), 0.0);
  let canopyAo = clamp(0.45 + 0.55 * input.uv.y, 0.2, 1.0);
  let sss = backLight * view.lodParams.z * vec3<f32>(0.42, 0.68, 0.16);
  let linearColor = input.leafTint * (0.28 + 0.85 * nDotL) * canopyAo + sss;
  if (view.hdrControl.x > 0.5) {
    return linearColor;
  }
  return linearToSrgbVeg(linearColor);
}

@fragment
fn fragmentMain(input: VertexOutput) -> VegetationFragOutput {
  let shaded = evaluateVegetationShading(input);
  var out: VegetationFragOutput;
  out.color = vec4<f32>(shaded, 1.0);
//>>ifdef LOG_DEPTH
  out.depth = csm_writeLogDepth(input.v_logDepth, view.logDepthParams.y);
//>>endif
  return out;
}

@fragment
fn fragmentMainMrt(input: VertexOutput) -> VegetationMrtOutput {
  let shaded = evaluateVegetationShading(input);
  let n = normalize(input.worldNormal);
  var out: VegetationMrtOutput;
  out.color = vec4<f32>(shaded, 1.0);
  out.normalRoughness = vec4<f32>(n * 0.5 + 0.5, 0.72);
//>>ifdef LOG_DEPTH
  out.depth = csm_writeLogDepth(input.v_logDepth, view.logDepthParams.y);
//>>endif
  return out;
}
