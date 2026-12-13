// EdgeDetection — depth-based Sobel edge detection with optional `stage.selected` masking.
// WGSL parity twin of Shaders/PostProcessStages/EdgeDetection.glsl
// that samples the scene DEPTH buffer with the upstream 3/10/3 Sobel kernel,
// plus `czm_selected` masking against the lazy ID texture when `selectionMode == 1`.

struct VertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

struct EdgeUniforms {
  // x = padx (czm_pixelRatio / viewport width)
  // y = pady (czm_pixelRatio / viewport height)
  // z = length threshold (uniform `length`, default 0.25)
  // w = selectionMode (0 = all features, 1 = mask to selectedIds, 2 = empty selection -> draw nothing)
  params: vec4<f32>,
  // Edge color (uniform `color`, default BLACK with alpha 1)
  edgeColor: vec4<f32>,
  // x = selectedCount (0..16), yzw = reserved
  selectedMeta: vec4<f32>,
  selectedIds: array<vec4<f32>, 16>,
};

@group(0) @binding(0) var depthTexture: texture_2d<f32>;
@group(0) @binding(1) var depthSampler: sampler;
@group(0) @binding(2) var<uniform> uniforms: EdgeUniforms;
@group(0) @binding(3) var idTexture: texture_2d<f32>;

@vertex
fn vertexMain(@builtin(vertex_index) vertexIndex: u32) -> VertexOutput {
  var output: VertexOutput;
  let x = f32(i32(vertexIndex & 1u) * 4 - 1);
  let y = f32(i32(vertexIndex >> 1u) * 4 - 1);
  output.position = vec4<f32>(x, y, 0.0, 1.0);
  output.uv = vec2<f32>((x + 1.0) * 0.5, (1.0 - y) * 0.5);
  return output;
}

fn readDepth(uv: vec2<f32>) -> f32 {
  let dims = textureDimensions(depthTexture);
  let maxCoord = vec2<i32>(max(dims, vec2<u32>(1u))) - vec2<i32>(1);
  let coord = clamp(vec2<i32>(uv * vec2<f32>(dims)), vec2<i32>(0), maxCoord);
  return textureLoad(depthTexture, coord, 0).r;
}

fn czm_selected(uv: vec2<f32>) -> bool {
  let dims = textureDimensions(idTexture);
  let maxCoord = vec2<i32>(max(dims, vec2<u32>(1u))) - vec2<i32>(1);
  let coord = clamp(vec2<i32>(uv * vec2<f32>(dims)), vec2<i32>(0), maxCoord);
  let id = textureLoad(idTexture, coord, 0);
  let count = min(u32(uniforms.selectedMeta.x), 16u);
  let eps = vec4<f32>(0.5 / 255.0);
  for (var i: u32 = 0u; i < count; i = i + 1u) {
    if (all(abs(id - uniforms.selectedIds[i]) < eps)) {
      return true;
    }
  }
  return false;
}

@fragment
fn fragmentMain(in: VertexOutput) -> @location(0) vec4<f32> {
  let padx = uniforms.params.x;
  let pady = uniforms.params.y;
  let threshold = uniforms.params.z;
  let selectionMode = uniforms.params.w;

  if (selectionMode > 1.5) {
    return vec4<f32>(uniforms.edgeColor.rgb, 0.0);
  }

  if (selectionMode > 0.5) {
    var selected = czm_selected(in.uv);
    for (var i = 0; i < 3 && !selected; i++) {
      let dir = f32(i - 1);
      selected = selected || czm_selected(in.uv + vec2<f32>(-padx, dir * pady));
      selected = selected || czm_selected(in.uv + vec2<f32>(padx, dir * pady));
      selected = selected || czm_selected(in.uv + vec2<f32>(dir * padx, -pady));
      selected = selected || czm_selected(in.uv + vec2<f32>(dir * padx, pady));
    }
    if (!selected) {
      return vec4<f32>(uniforms.edgeColor.rgb, 0.0);
    }
  }

  var horizEdge = 0.0;
  var vertEdge = 0.0;

  // Upstream kernel: directions [-1, 0, 1], scalars [3, 10, 3].
  for (var i = 0; i < 3; i++) {
    let dir = f32(i - 1);
    let scale = select(3.0, 10.0, i == 1);

    horizEdge -= readDepth(in.uv + vec2<f32>(-padx, dir * pady)) * scale;
    horizEdge += readDepth(in.uv + vec2<f32>(padx, dir * pady)) * scale;

    vertEdge -= readDepth(in.uv + vec2<f32>(dir * padx, -pady)) * scale;
    vertEdge += readDepth(in.uv + vec2<f32>(dir * padx, pady)) * scale;
  }

  let len = sqrt(horizEdge * horizEdge + vertEdge * vertEdge);
  let alpha = select(0.0, uniforms.edgeColor.a, len > threshold);
  return vec4<f32>(uniforms.edgeColor.rgb, alpha);
}
