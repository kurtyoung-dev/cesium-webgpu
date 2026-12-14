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

@fragment
fn fragmentMainCompositeMrt(input: VertexOutput) -> FragmentMrtOutput {
  let uv = input.uv;
  let colorDims = vec2<i32>(textureDimensions(sceneColorTex));
  let fullCoord = clamp(vec2<i32>(uv * vec2<f32>(colorDims)), vec2<i32>(0), max(colorDims - vec2<i32>(1), vec2<i32>(0)));
  let sceneColor = textureLoad(sceneColorTex, fullCoord, 0);

  let rawDims = vec2<i32>(textureDimensions(currentTex));
  let rawMax = max(rawDims - vec2<i32>(1), vec2<i32>(0));
  let rawPos = uv * vec2<f32>(rawDims) - vec2<f32>(0.5);
  let baseCoord = vec2<i32>(floor(rawPos));
  let frac = clamp(rawPos - vec2<f32>(baseCoord), vec2<f32>(0.0), vec2<f32>(1.0));
  let invRawDims = vec2<f32>(1.0) / max(vec2<f32>(rawDims), vec2<f32>(1.0));

  let c00 = clamp(baseCoord, vec2<i32>(0), rawMax);
  let c10 = clamp(baseCoord + vec2<i32>(1, 0), vec2<i32>(0), rawMax);
  let c01 = clamp(baseCoord + vec2<i32>(0, 1), vec2<i32>(0), rawMax);
  let c11 = clamp(baseCoord + vec2<i32>(1, 1), vec2<i32>(0), rawMax);
  let t00 = textureLoad(currentTex, c00, 0);
  let t10 = textureLoad(currentTex, c10, 0);
  let t01 = textureLoad(currentTex, c01, 0);
  let t11 = textureLoad(currentTex, c11, 0);
  let maxTapAlpha = max(max(t00.a, t10.a), max(t01.a, t11.a));
  if (maxTapAlpha <= 1.0e-4) {
    return FragmentMrtOutput(sceneColor, vec4<f32>(0.0));
  }

  let depthDims = vec2<i32>(textureDimensions(depthTex));
  let depthMax = max(depthDims - vec2<i32>(1), vec2<i32>(0));
  let depthCoord = clamp(vec2<i32>(uv * vec2<f32>(depthDims)), vec2<i32>(0), depthMax);
  let depth = textureLoad(depthTex, depthCoord, 0).r;
  if (isTemporalSkyDepth(depth)) {
    return FragmentMrtOutput(sceneColor, vec4<f32>(0.0));
  }

  let useLog =
    temporal.params.z > 0.5 &&
    temporal.params.z < 1.5 &&
    temporal.depthParams.y > temporal.depthParams.x;
  let log2Range = select(0.0, log2((temporal.depthParams.y - temporal.depthParams.x) + 1.0), useLog);
  let centerEyeDist = reconstructTemporalEyeDist(depth, log2Range, useLog);

  // Joint depth-bilateral 2x2 upsample of half-res reflection buffer (reflRGB, blendFactor)
  var sumRefl = vec4<f32>(0.0);
  var sumW: f32 = 0.0;
  var bestFallback = vec4<f32>(0.0);
  var bestDepthErr: f32 = 1.0e9;

  var coords: array<vec2<i32>, 4> = array<vec2<i32>, 4>(c00, c10, c01, c11);
  var taps: array<vec4<f32>, 4> = array<vec4<f32>, 4>(t00, t10, t01, t11);
  var weights: array<f32, 4> = array<f32, 4>(
    (1.0 - frac.x) * (1.0 - frac.y),
    frac.x * (1.0 - frac.y),
    (1.0 - frac.x) * frac.y,
    frac.x * frac.y,
  );
  for (var k: i32 = 0; k < 4; k++) {
    let rUv = (vec2<f32>(coords[k]) + vec2<f32>(0.5)) * invRawDims;
    let rDepthCoord = clamp(vec2<i32>(rUv * vec2<f32>(depthDims)), vec2<i32>(0), depthMax);
    let rd = textureLoad(depthTex, rDepthCoord, 0).r;
    if (!isTemporalSkyDepth(rd)) {
      let tapEyeDist = reconstructTemporalEyeDist(rd, log2Range, useLog);
      let relErr = abs(centerEyeDist - tapEyeDist) / centerEyeDist;
      let wDepth = exp(-18.0 * relErr);
      let w = max(weights[k], 0.05) * wDepth;
      sumRefl += taps[k] * w;
      sumW += w;
      if (relErr < bestDepthErr) {
        bestDepthErr = relErr;
        bestFallback = taps[k];
      }
    }
  }
  let upsampled = select(bestFallback, sumRefl / max(sumW, 1.0e-5), sumW > 1.0e-4);

  // Temporal variance-clamped resolve in reflection-only space (full-res sceneColor stays razor sharp)
  var resolvedRefl = upsampled;
  if (temporal.params.y >= 0.5) {
    let prev = reprojectPrevUv(uv, depth);
    if (prev.z >= 0.5) {
      let centerRaw = clamp(vec2<i32>(uv * vec2<f32>(rawDims)), vec2<i32>(0), rawMax);
      var m1 = vec3<f32>(0.0);
      var m2 = vec3<f32>(0.0);
      var nMin = upsampled.rgb;
      var nMax = upsampled.rgb;
      var aMin = upsampled.a;
      var aMax = upsampled.a;
      for (var ny: i32 = -1; ny <= 1; ny++) {
        for (var nx: i32 = -1; nx <= 1; nx++) {
          let nc = clamp(centerRaw + vec2<i32>(nx, ny), vec2<i32>(0), rawMax);
          let ns = textureLoad(currentTex, nc, 0);
          m1 += ns.rgb;
          m2 += ns.rgb * ns.rgb;
          nMin = min(nMin, ns.rgb);
          nMax = max(nMax, ns.rgb);
          aMin = min(aMin, ns.a);
          aMax = max(aMax, ns.a);
        }
      }
      let mean = m1 / 9.0;
      let stddev = sqrt(max(m2 / 9.0 - mean * mean, vec3<f32>(0.0)));
      let clampMin = max(nMin, mean - stddev * 1.25);
      let clampMax = min(nMax, mean + stddev * 1.25);
      let rawHist = textureSampleLevel(historyTex, texSampler, prev.xy, 0.0);
      let clampedRgb = clipAABB(clampMin, clampMax, rawHist.rgb);
      let clampedA = clamp(rawHist.a, aMin, aMax);
      // Dampen temporal feedback on shimmering capillary ripples so wave-broken
      // reflections stay crisp instead of ghost-smearing across frames.
      let rippleDamp = 1.0 - smoothstep(0.03, 0.20, length(stddev)) * 0.58;
      let feedback = clamp(temporal.params.x * rippleDamp, 0.0, 0.52);
      resolvedRefl = vec4<f32>(
        mix(upsampled.rgb, clampedRgb, feedback),
        mix(upsampled.a, clampedA, feedback),
      );
    }
  }

  let blend = clamp(resolvedRefl.a, 0.0, 1.0);
  // Preserve bright sunlit water specular sparkles beneath reflected shadows.
  let sceneLuma = dot(sceneColor.rgb, vec3<f32>(0.2126, 0.7152, 0.0722));
  let specPreserve = smoothstep(0.55, 1.15, sceneLuma) * 0.45;
  let composited = mix(sceneColor.rgb, resolvedRefl.rgb, blend * (1.0 - specPreserve));
  return FragmentMrtOutput(vec4<f32>(composited, sceneColor.a), resolvedRefl);
}
