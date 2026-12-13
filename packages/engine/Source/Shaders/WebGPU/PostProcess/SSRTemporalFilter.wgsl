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

fn ssrTemporalReverseLogDepth(logZ: f32, near: f32, far: f32) -> f32 {
  if (far <= near) { return logZ; }
  let log2Range = log2((far - near) + 1.0);
  let depthFromCamera = (exp2(logZ * log2Range) - 1.0) + near;
  return far * (1.0 - near / max(depthFromCamera, 1.0e-5)) / (far - near);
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
  let zNdc = select(
    depth,
    ssrTemporalReverseLogDepth(depth, temporal.depthParams.x, temporal.depthParams.y),
    temporal.params.z > 0.5 && temporal.params.z < 1.5,
  );
  let ndc = vec4<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, zNdc, 1.0);
  var viewPos = temporal.inverseProjection * ndc;
  viewPos /= max(abs(viewPos.w), 1.0e-6) * sign(select(1.0, viewPos.w, viewPos.w != 0.0));
  let prevClip = temporal.prevClipFromView * vec4<f32>(viewPos.xyz, 1.0);
  if (abs(prevClip.w) <= 1.0e-5) {
    return cur;
  }
  let prevNdc = prevClip.xy / prevClip.w;
  let prevUv = vec2<f32>(prevNdc.x * 0.5 + 0.5, 1.0 - (prevNdc.y * 0.5 + 0.5));
  if (prevUv.x < 0.0 || prevUv.x > 1.0 || prevUv.y < 0.0 || prevUv.y > 1.0) {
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

  let rawHist = textureSampleLevel(historyTex, texSampler, prevUv, 0.0).rgb;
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
