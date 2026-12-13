// Apply 32^3 Oklab LUT using explicit trilinear fetch for portability across adapters.

struct GradeLutApplyUniforms {
  // x: lutSize (32), y: intensity, z: hdrMode (0=SDR, 1=HDR), w: maxHdrScale
  params: vec4<f32>,
};

@group(0) @binding(0) var inputTex: texture_2d<f32>;
@group(0) @binding(1) var lutTex: texture_3d<f32>;
@group(0) @binding(2) var texSampler: sampler;
@group(0) @binding(3) var<uniform> cfg: GradeLutApplyUniforms;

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

fn loadLutPoint(ix: i32, iy: i32, iz: i32, maxIdx: i32) -> vec3<f32> {
  return textureLoad(
    lutTex,
    vec3<i32>(clamp(ix, 0, maxIdx), clamp(iy, 0, maxIdx), clamp(iz, 0, maxIdx)),
    0,
  ).rgb;
}

@fragment
fn fragmentMain(input: VertexOutput) -> @location(0) vec4<f32> {
  let color = textureSampleLevel(inputTex, texSampler, input.uv, 0.0).rgb;
  let strength = clamp(cfg.params.y, 0.0, 1.0);
  if (strength <= 1.0e-5) {
    return vec4<f32>(color, 1.0);
  }
  let n = i32(max(cfg.params.x, 2.0));
  let maxIdx = n - 1;
  let invScale = 1.0 / max(cfg.params.w, 1.0);
  let sqrtU = clamp(sqrt(max(color * invScale, vec3<f32>(0.0))), vec3<f32>(0.0), vec3<f32>(1.0));
  let coord = sqrtU * f32(maxIdx);
  let i0 = vec3<i32>(floor(coord));
  let f = coord - vec3<f32>(i0);

  let c000 = loadLutPoint(i0.x, i0.y, i0.z, maxIdx);
  let c100 = loadLutPoint(i0.x + 1, i0.y, i0.z, maxIdx);
  let c010 = loadLutPoint(i0.x, i0.y + 1, i0.z, maxIdx);
  let c110 = loadLutPoint(i0.x + 1, i0.y + 1, i0.z, maxIdx);
  let c001 = loadLutPoint(i0.x, i0.y, i0.z + 1, maxIdx);
  let c101 = loadLutPoint(i0.x + 1, i0.y, i0.z + 1, maxIdx);
  let c011 = loadLutPoint(i0.x, i0.y + 1, i0.z + 1, maxIdx);
  let c111 = loadLutPoint(i0.x + 1, i0.y + 1, i0.z + 1, maxIdx);

  let c00 = mix(c000, c100, f.x);
  let c10 = mix(c010, c110, f.x);
  let c01 = mix(c001, c101, f.x);
  let c11 = mix(c011, c111, f.x);
  let c0 = mix(c00, c10, f.y);
  let c1 = mix(c01, c11, f.y);
  let graded = mix(c0, c1, f.z);
  return vec4<f32>(mix(color, graded, strength), 1.0);
}
