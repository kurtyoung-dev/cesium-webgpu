// Opt-in temporal variance-clamped reprojection filter for screen-space reflections.

struct SSRTemporalUniforms {
  prevClipFromView: mat4x4<f32>,
  inverseProjection: mat4x4<f32>,
  resolution: vec4<f32>,
  // x: feedback [0..0.95], y: hasHistory (0 or 1), z: logActive, w: logNear/far mix
  params: vec4<f32>,
  // x: logNear, y: logFar, z: unused, w: unused
  depthParams: vec4<f32>,
};

@group(0) @binding(0) var currentTex: texture_2d<f32>;
@group(0) @binding(1) var historyTex: texture_2d<f32>;
@group(0) @binding(2) var depthTex: texture_2d<f32>;
@group(0) @binding(3) var texSampler: sampler;
@group(0) @binding(4) var<uniform> temporal: SSRTemporalUniforms;
@group(0) @binding(5) var sceneColorTex: texture_2d<f32>;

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

fn isTemporalSkyDepth(d: f32) -> bool {
  return select(d >= 0.999 || d <= 1.0e-5, d <= 0.0, temporal.params.z > 1.5);
}

fn reconstructTemporalEyeDist(depth: f32, log2Range: f32, useLog: bool) -> f32 {
  if (useLog) {
    let near = temporal.depthParams.x;
    return max(exp2(depth * log2Range) - 1.0 + near, near);
  }
  let invP = temporal.inverseProjection;
  let zNum = invP[2].z * depth + invP[3].z;
  let wDen = invP[2].w * depth + invP[3].w;
  return max(abs(zNum / max(abs(wDen), 1.0e-6)), 1.0e-3);
}

fn reconstructTemporalViewPosition(uv: vec2<f32>, depth: f32) -> vec3<f32> {
  let ndcXY = vec2<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
  if (
    temporal.params.z > 0.5 &&
    temporal.params.z < 1.5 &&
    temporal.depthParams.y > temporal.depthParams.x
  ) {
    let near = temporal.depthParams.x;
    let far = temporal.depthParams.y;
    let log2Range = log2((far - near) + 1.0);
    let eyeDist = max(exp2(depth * log2Range) - 1.0 + near, near);
    let pRef = temporal.inverseProjection * vec4<f32>(ndcXY, 0.5, 1.0);
    let vRef = pRef.xyz / max(abs(pRef.w), 1.0e-6) * sign(select(1.0, pRef.w, pRef.w != 0.0));
    return vRef * (-eyeDist / min(vRef.z, -1.0e-6));
  }
  let ndc = vec4<f32>(ndcXY, depth, 1.0);
  var viewPos = temporal.inverseProjection * ndc;
  viewPos /= max(abs(viewPos.w), 1.0e-6) * sign(select(1.0, viewPos.w, viewPos.w != 0.0));
  return viewPos.xyz;
}

fn clipAABB(aabbMin: vec3<f32>, aabbMax: vec3<f32>, historyColor: vec3<f32>) -> vec3<f32> {
  let pClip = 0.5 * (aabbMax + aabbMin);
  let eClip = max(0.5 * (aabbMax - aabbMin), vec3<f32>(1.0e-5));
  let vClip = historyColor - pClip;
  let vUnit = vClip / eClip;
  let aUnit = abs(vUnit);
  let maUnit = max(aUnit.x, max(aUnit.y, aUnit.z));
  if (maUnit > 1.0) {
    return pClip + vClip / maUnit;
  }
  return historyColor;
}

fn reprojectPrevUv(uv: vec2<f32>, depth: f32) -> vec3<f32> {
  if (isTemporalSkyDepth(depth)) {
    return vec3<f32>(-1.0, -1.0, 0.0);
  }
  let viewPos = reconstructTemporalViewPosition(uv, depth);
  let prevClip = temporal.prevClipFromView * vec4<f32>(viewPos, 1.0);
  if (abs(prevClip.w) <= 1.0e-5) {
    return vec3<f32>(-1.0, -1.0, 0.0);
  }
  let prevNdc = prevClip.xy / prevClip.w;
  let prevUv = vec2<f32>(prevNdc.x * 0.5 + 0.5, 1.0 - (prevNdc.y * 0.5 + 0.5));
  let valid =
    prevUv.x >= 0.0 && prevUv.x <= 1.0 && prevUv.y >= 0.0 && prevUv.y <= 1.0;
  return vec3<f32>(prevUv, select(0.0, 1.0, valid));
}

fn resolveTemporal(input: VertexOutput) -> vec4<f32> {
  let uv = input.uv;
  let dims = vec2<i32>(textureDimensions(currentTex));
  let coord = clamp(vec2<i32>(uv * vec2<f32>(dims)), vec2<i32>(0), max(dims - vec2<i32>(1), vec2<i32>(0)));
  let cur = textureLoad(currentTex, coord, 0);
  if (temporal.params.y < 0.5) {
    return cur;
  }

  let depthDims = vec2<i32>(textureDimensions(depthTex));
  let depthCoord = clamp(vec2<i32>(uv * vec2<f32>(depthDims)), vec2<i32>(0), max(depthDims - vec2<i32>(1), vec2<i32>(0)));
  let depth = textureLoad(depthTex, depthCoord, 0).r;
  let prev = reprojectPrevUv(uv, depth);
  if (prev.z < 0.5) {
    return cur;
  }

  var m1 = vec3<f32>(0.0);
  var m2 = vec3<f32>(0.0);
  var nMin = cur.rgb;
  var nMax = cur.rgb;
  for (var dy: i32 = -1; dy <= 1; dy++) {
    for (var dx: i32 = -1; dx <= 1; dx++) {
      let sc = clamp(coord + vec2<i32>(dx, dy), vec2<i32>(0), max(dims - vec2<i32>(1), vec2<i32>(0)));
      let s = textureLoad(currentTex, sc, 0).rgb;
      m1 += s;
      m2 += s * s;
      nMin = min(nMin, s);
      nMax = max(nMax, s);
    }
  }
  let mean = m1 / 9.0;
  let stddev = sqrt(max(m2 / 9.0 - mean * mean, vec3<f32>(0.0)));
  let clampMin = max(nMin, mean - stddev * 1.25);
  let clampMax = min(nMax, mean + stddev * 1.25);

  let rawHist = textureSampleLevel(historyTex, texSampler, prev.xy, 0.0).rgb;
  let clampedHist = clipAABB(clampMin, clampMax, rawHist);
  let alpha = clamp(temporal.params.x, 0.0, 0.95);
  return vec4<f32>(mix(cur.rgb, clampedHist, alpha), cur.a);
}

struct FragmentMrtOutput {
  @location(0) color: vec4<f32>,
  @location(1) history: vec4<f32>,
};

@fragment
fn fragmentMain(input: VertexOutput) -> @location(0) vec4<f32> {
  return resolveTemporal(input);
}

@fragment
fn fragmentMainMrt(input: VertexOutput) -> FragmentMrtOutput {
  let c = resolveTemporal(input);
  return FragmentMrtOutput(c, c);
}

fn loadSsrTapSafe(rawC: vec2<i32>, rawMax: vec2<i32>) -> vec4<f32> {
  if (rawC.x < 0 || rawC.x > rawMax.x || rawC.y < 0 || rawC.y > rawMax.y) {
    return vec4<f32>(0.0);
  }
  return textureLoad(currentTex, rawC, 0);
}

fn evalSsrCardinalDepthWeight(
  coord: vec2<i32>,
  rawMax: vec2<i32>,
  invRawDims: vec2<f32>,
  depthDims: vec2<i32>,
  depthMax: vec2<i32>,
  depth: f32,
  centerEyeDist: f32,
  log2Range: f32,
  logDepthSlope: f32,
  useLog: bool,
) -> f32 {
  if (coord.x < 0 || coord.x > rawMax.x || coord.y < 0 || coord.y > rawMax.y) {
    return 1.0;
  }
  let rUv = (vec2<f32>(coord) + vec2<f32>(0.5)) * invRawDims;
  let rd = textureLoad(depthTex, clamp(vec2<i32>(rUv * vec2<f32>(depthDims)), vec2<i32>(0), depthMax), 0).r;
  if (isTemporalSkyDepth(rd)) {
    return 0.0;
  }
  var relErr: f32 = 0.0;
  if (useLog) {
    relErr = abs(depth - rd) * logDepthSlope;
  } else {
    relErr = abs(centerEyeDist - reconstructTemporalEyeDist(rd, log2Range, false)) / centerEyeDist;
  }
  let dTerm = 1.0 + 7.5 * relErr;
  return 1.0 / (dTerm * dTerm * dTerm);
}

struct SsrAccum {
  sumRgb: vec3<f32>,
  sumRgbW: f32,
  sumAlpha: f32,
  sumAlphaW: f32,
  bestFallback: vec4<f32>,
  bestDepthErr: f32,
  m1: vec3<f32>,
  m2: vec3<f32>,
  mW: f32,
  a1: f32,
  a2: f32,
  aW: f32,
};

fn accumSsrTap(
  acc: ptr<function, SsrAccum>,
  rawC: vec2<i32>,
  rawMax: vec2<i32>,
  tap: vec4<f32>,
  wSp: f32,
  wTBase: f32,
  wDepth: f32,
  isHalfRes: bool,
  hasHist: bool,
  hitMask: u32,
  adjMask: u32,
) {
  if (rawC.x < 0 || rawC.x > rawMax.x || rawC.y < 0 || rawC.y > rawMax.y) {
    return;
  }
  if (wSp <= 0.025 && (!hasHist || wTBase <= 0.025)) {
    return;
  }
  if (wDepth <= 1.0e-5) {
    return;
  }
  var effAlpha = tap.a;
  if (isHalfRes && tap.a > 1.0e-3) {
    let nh = countOneBits(hitMask & adjMask);
    effAlpha = tap.a * select(1.0, select(0.15, 0.65, nh == 1u), nh < 2u);
  }
  let w = wSp * wDepth;
  let wRgb = w * effAlpha;
  (*acc).sumRgb += tap.rgb * wRgb;
  (*acc).sumRgbW += wRgb;
  (*acc).sumAlpha += effAlpha * w;
  (*acc).sumAlphaW += w;
  if (w > 1.0e-5 && (1.0 - wDepth) < (*acc).bestDepthErr) {
    (*acc).bestDepthErr = 1.0 - wDepth;
    (*acc).bestFallback = vec4<f32>(tap.rgb, effAlpha);
  }
  if (hasHist) {
    let wTemp = wTBase * wDepth;
    (*acc).a1 += effAlpha * wTemp;
    (*acc).a2 += effAlpha * effAlpha * wTemp;
    (*acc).aW += wTemp;
    if (effAlpha > 1.0e-3) {
      let wTempRgb = wTemp * effAlpha;
      (*acc).m1 += tap.rgb * wTempRgb;
      (*acc).m2 += tap.rgb * tap.rgb * wTempRgb;
      (*acc).mW += wTempRgb;
    }
  }
}

// Symmetric C1 cubic kernel vanishing smoothly at |d| = 1.5 (zero transcendentals).
fn ssrCubicWeight(d: f32) -> f32 {
  let t = clamp(abs(d) * (2.0 / 3.0), 0.0, 1.0);
  return (1.0 - t * t) * (1.0 - 0.65 * t);
}

@fragment
fn fragmentMainCompositeMrt(input: VertexOutput) -> FragmentMrtOutput {
  let uv = input.uv;
  let colorDims = vec2<i32>(textureDimensions(sceneColorTex));
  let fullCoord = clamp(vec2<i32>(uv * vec2<f32>(colorDims)), vec2<i32>(0), max(colorDims - vec2<i32>(1), vec2<i32>(0)));
  let sceneColor = textureLoad(sceneColorTex, fullCoord, 0);

  // Hoist sky-depth early-out strictly ABOVE all currentTex loads (0 SSR taps on sky pixels).
  let depthDims = vec2<i32>(textureDimensions(depthTex));
  let depthMax = max(depthDims - vec2<i32>(1), vec2<i32>(0));
  let depthCoord = clamp(vec2<i32>(uv * vec2<f32>(depthDims)), vec2<i32>(0), depthMax);
  let depth = textureLoad(depthTex, depthCoord, 0).r;
  if (isTemporalSkyDepth(depth)) {
    return FragmentMrtOutput(sceneColor, vec4<f32>(0.0));
  }

  let rawDims = vec2<i32>(textureDimensions(currentTex));
  let rawMax = max(rawDims - vec2<i32>(1), vec2<i32>(0));
  let rawPos = uv * vec2<f32>(rawDims) - vec2<f32>(0.5);
  let centerRaw = clamp(vec2<i32>(floor(rawPos + vec2<f32>(0.5))), vec2<i32>(0), rawMax);
  let invRawDims = vec2<f32>(1.0) / max(vec2<f32>(rawDims), vec2<f32>(1.0));
  let isHalfRes = rawDims.x < colorDims.x || rawDims.y < colorDims.y;
  let kernelScale = select(2.0, 1.0, isHalfRes);
  let hasHist = temporal.params.y >= 0.5;

  let baseDx = f32(centerRaw.x) - rawPos.x;
  let baseDy = f32(centerRaw.y) - rawPos.y;
  let wxSp = vec3<f32>(ssrCubicWeight((baseDx - 1.0) * kernelScale), ssrCubicWeight(baseDx * kernelScale), ssrCubicWeight((baseDx + 1.0) * kernelScale));
  let wySp = vec3<f32>(ssrCubicWeight((baseDy - 1.0) * kernelScale), ssrCubicWeight(baseDy * kernelScale), ssrCubicWeight((baseDy + 1.0) * kernelScale));
  let wxTb = select(vec3<f32>(ssrCubicWeight(baseDx - 1.0), ssrCubicWeight(baseDx), ssrCubicWeight(baseDx + 1.0)), wxSp, isHalfRes);
  let wyTb = select(vec3<f32>(ssrCubicWeight(baseDy - 1.0), ssrCubicWeight(baseDy), ssrCubicWeight(baseDy + 1.0)), wySp, isHalfRes);

  // Scalar const-indexed taps (zero dynamically indexed local arrays): load 5 cross taps,
  // then conditionally load 4 corners (skipping negligible far-diagonal wSp <= 0.025 on miss).
  let t1 = loadSsrTapSafe(centerRaw + vec2<i32>(0, -1), rawMax);
  let t3 = loadSsrTapSafe(centerRaw + vec2<i32>(-1, 0), rawMax);
  let t4 = loadSsrTapSafe(centerRaw, rawMax);
  let t5 = loadSsrTapSafe(centerRaw + vec2<i32>(1, 0), rawMax);
  let t7 = loadSsrTapSafe(centerRaw + vec2<i32>(0, 1), rawMax);
  var t0 = vec4<f32>(0.0);
  if (wxSp.x * wySp.x > 0.025 || (hasHist && wxTb.x * wyTb.x > 0.025) || (isHalfRes && (t1.a > 1.0e-3 || t3.a > 1.0e-3))) {
    t0 = loadSsrTapSafe(centerRaw + vec2<i32>(-1, -1), rawMax);
  }
  var t2 = vec4<f32>(0.0);
  if (wxSp.z * wySp.x > 0.025 || (hasHist && wxTb.z * wyTb.x > 0.025) || (isHalfRes && (t1.a > 1.0e-3 || t5.a > 1.0e-3))) {
    t2 = loadSsrTapSafe(centerRaw + vec2<i32>(1, -1), rawMax);
  }
  var t6 = vec4<f32>(0.0);
  if (wxSp.x * wySp.z > 0.025 || (hasHist && wxTb.x * wyTb.z > 0.025) || (isHalfRes && (t3.a > 1.0e-3 || t7.a > 1.0e-3))) {
    t6 = loadSsrTapSafe(centerRaw + vec2<i32>(-1, 1), rawMax);
  }
  var t8 = vec4<f32>(0.0);
  if (wxSp.z * wySp.z > 0.025 || (hasHist && wxTb.z * wyTb.z > 0.025) || (isHalfRes && (t5.a > 1.0e-3 || t7.a > 1.0e-3))) {
    t8 = loadSsrTapSafe(centerRaw + vec2<i32>(1, 1), rawMax);
  }
  let maxTapAlpha = max(max(max(t0.a, t1.a), max(t2.a, t3.a)), max(max(t4.a, t5.a), max(t6.a, max(t7.a, t8.a))));
  if (maxTapAlpha <= 1.0e-4) {
    return FragmentMrtOutput(sceneColor, vec4<f32>(0.0));
  }

  let useLog =
    temporal.params.z > 0.5 &&
    temporal.params.z < 1.5 &&
    temporal.depthParams.y > temporal.depthParams.x;
  let log2Range = select(0.0, log2((temporal.depthParams.y - temporal.depthParams.x) + 1.0), useLog);
  let logDepthSlope = log2Range * 0.69314718;
  var centerEyeDist: f32 = 1.0;
  if (!useLog) {
    centerEyeDist = reconstructTemporalEyeDist(depth, log2Range, false);
  }

  let hitMask: u32 =
    select(0u, 1u, t0.a > 1.0e-3) | select(0u, 2u, t1.a > 1.0e-3) | select(0u, 4u, t2.a > 1.0e-3) |
    select(0u, 8u, t3.a > 1.0e-3) | select(0u, 16u, t4.a > 1.0e-3) | select(0u, 32u, t5.a > 1.0e-3) |
    select(0u, 64u, t6.a > 1.0e-3) | select(0u, 128u, t7.a > 1.0e-3) | select(0u, 256u, t8.a > 1.0e-3);

  let wdL = evalSsrCardinalDepthWeight(centerRaw + vec2<i32>(-1, 0), rawMax, invRawDims, depthDims, depthMax, depth, centerEyeDist, log2Range, logDepthSlope, useLog);
  let wdR = evalSsrCardinalDepthWeight(centerRaw + vec2<i32>(1, 0), rawMax, invRawDims, depthDims, depthMax, depth, centerEyeDist, log2Range, logDepthSlope, useLog);
  let wdU = evalSsrCardinalDepthWeight(centerRaw + vec2<i32>(0, -1), rawMax, invRawDims, depthDims, depthMax, depth, centerEyeDist, log2Range, logDepthSlope, useLog);
  let wdD = evalSsrCardinalDepthWeight(centerRaw + vec2<i32>(0, 1), rawMax, invRawDims, depthDims, depthMax, depth, centerEyeDist, log2Range, logDepthSlope, useLog);

  var acc = SsrAccum(vec3<f32>(0.0), 0.0, 0.0, 0.0, vec4<f32>(0.0), 1.0e9, vec3<f32>(0.0), vec3<f32>(0.0), 0.0, 0.0, 0.0, 0.0);
  accumSsrTap(&acc, centerRaw + vec2<i32>(-1, -1), rawMax, t0, wxSp.x * wySp.x, wxTb.x * wyTb.x, min(wdL, wdU), isHalfRes, hasHist, hitMask, 0x00Au);
  accumSsrTap(&acc, centerRaw + vec2<i32>(0, -1), rawMax, t1, wxSp.y * wySp.x, wxTb.y * wyTb.x, wdU, isHalfRes, hasHist, hitMask, 0x015u);
  accumSsrTap(&acc, centerRaw + vec2<i32>(1, -1), rawMax, t2, wxSp.z * wySp.x, wxTb.z * wyTb.x, min(wdR, wdU), isHalfRes, hasHist, hitMask, 0x022u);
  accumSsrTap(&acc, centerRaw + vec2<i32>(-1, 0), rawMax, t3, wxSp.x * wySp.y, wxTb.x * wyTb.y, wdL, isHalfRes, hasHist, hitMask, 0x051u);
  accumSsrTap(&acc, centerRaw, rawMax, t4, wxSp.y * wySp.y, wxTb.y * wyTb.y, 1.0, isHalfRes, hasHist, hitMask, 0x0AAu);
  accumSsrTap(&acc, centerRaw + vec2<i32>(1, 0), rawMax, t5, wxSp.z * wySp.y, wxTb.z * wyTb.y, wdR, isHalfRes, hasHist, hitMask, 0x114u);
  accumSsrTap(&acc, centerRaw + vec2<i32>(-1, 1), rawMax, t6, wxSp.x * wySp.z, wxTb.x * wyTb.z, min(wdL, wdD), isHalfRes, hasHist, hitMask, 0x088u);
  accumSsrTap(&acc, centerRaw + vec2<i32>(0, 1), rawMax, t7, wxSp.y * wySp.z, wxTb.y * wyTb.z, wdD, isHalfRes, hasHist, hitMask, 0x150u);
  accumSsrTap(&acc, centerRaw + vec2<i32>(1, 1), rawMax, t8, wxSp.z * wySp.z, wxTb.z * wyTb.z, min(wdR, wdD), isHalfRes, hasHist, hitMask, 0x0A0u);

  let upRgb = select(acc.bestFallback.rgb, acc.sumRgb / max(acc.sumRgbW, 1.0e-5), acc.sumRgbW > 1.0e-5);
  let upAlpha = select(acc.bestFallback.a, acc.sumAlpha / max(acc.sumAlphaW, 1.0e-5), acc.sumAlphaW > 1.0e-5);
  let upsampled = vec4<f32>(upRgb, select(0.0, upAlpha, acc.sumRgbW > 1.0e-5));

  // Temporal variance-clamped resolve in reflection-only space (full-res sceneColor stays razor sharp)
  var resolvedRefl = upsampled;
  if (hasHist && upsampled.a > 1.0e-4) {
    let prev = reprojectPrevUv(uv, depth);
    if (prev.z >= 0.5) {
      let mean = select(upsampled.rgb, acc.m1 / max(acc.mW, 1.0e-5), acc.mW > 1.0e-5);
      let stddev = select(vec3<f32>(0.0), sqrt(max(acc.m2 / max(acc.mW, 1.0e-5) - mean * mean, vec3<f32>(0.0))), acc.mW > 1.0e-5);
      let clampMin = mean - stddev * 1.25;
      let clampMax = mean + stddev * 1.25;
      let meanA = select(upsampled.a, acc.a1 / max(acc.aW, 1.0e-5), acc.aW > 1.0e-5);
      let stdA = select(0.0, sqrt(max(acc.a2 / max(acc.aW, 1.0e-5) - meanA * meanA, 0.0)), acc.aW > 1.0e-5);
      let aMin = max(0.0, meanA - stdA * 1.25);
      let aMax = min(1.0, meanA + stdA * 1.25);
      let rawHist = textureSampleLevel(historyTex, texSampler, prev.xy, 0.0);
      let clampedRgb = clipAABB(clampMin, clampMax, rawHist.rgb);
      let clampedA = clamp(rawHist.a, aMin, aMax);
      // Dampen temporal feedback on shimmering capillary ripples using
      // HDR-safe relative variance so bright rgba16float reflections stay
      // temporally stable while wave-broken specular ribbons stay crisp.
      let meanLuma = max(dot(mean, vec3<f32>(0.2126, 0.7152, 0.0722)), 0.0);
      let relStd = length(stddev) / (1.0 + meanLuma);
      let rippleDamp = 1.0 - smoothstep(0.03, 0.20, relStd) * 0.58;
      let feedback = clamp(temporal.params.x * rippleDamp, 0.0, 0.52) * select(0.0, 1.0, rawHist.a > 1.0e-3);
      resolvedRefl = vec4<f32>(
        mix(upsampled.rgb, clampedRgb, feedback),
        mix(upsampled.a, clampedA, feedback),
      );
    }
  }

  let blend = clamp(resolvedRefl.a, 0.0, 1.0);
  // Preserve bright sunlit water specular sparkles beneath reflected shadows
  // using Reinhard-mapped luminance so linear-HDR glints stay intact.
  let sceneLuma = max(dot(sceneColor.rgb, vec3<f32>(0.2126, 0.7152, 0.0722)), 0.0);
  let sceneLumaTm = sceneLuma / (1.0 + sceneLuma);
  let specPreserve = smoothstep(0.36, 0.74, sceneLumaTm) * 0.45;
  let composited = mix(sceneColor.rgb, resolvedRefl.rgb, blend * (1.0 - specPreserve));
  return FragmentMrtOutput(vec4<f32>(composited, sceneColor.a), resolvedRefl);
}
