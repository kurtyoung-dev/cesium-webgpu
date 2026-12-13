// HtmlBillboard.wgsl — Camera-facing RTE billboard shader for HTML-in-Canvas
// and Canvas2D-backed UI/annotation cards (`Pass.TRANSLUCENT`, `0` G-buffer bindings).

override OVR_REVERSE_Z: f32 = 0.0;

struct HtmlBillboardUniforms {
  viewProjection : mat4x4<f32>,
  centerRelEye   : vec4<f32>, // xyz = RTE position (billboardWC - cameraWC), w = scale
  sizeAndOffset  : vec4<f32>, // xy = pixel (width, height), zw = pixelOffset (dx, dy)
  viewportSize   : vec4<f32>, // xy = viewport (w, h), z = opacity, w = nearClipZ
};

@group(0) @binding(0) var<uniform> u : HtmlBillboardUniforms;
@group(0) @binding(1) var cardTex : texture_2d<f32>;
@group(0) @binding(2) var cardSampler : sampler;

struct VertexIn {
  @location(0) corner : vec2<f32>, // [-1..1] quad corner
};

struct VertexOut {
  @builtin(position) position : vec4<f32>,
  @location(0) uv : vec2<f32>,
};

@vertex
fn vertexMain(vin: VertexIn) -> VertexOut {
  var vout: VertexOut;
  let clipCenter = u.viewProjection * vec4<f32>(u.centerRelEye.xyz, 1.0);
  let vp = max(vec2<f32>(1.0), u.viewportSize.xy);
  let pxHalf = 0.5 * u.sizeAndOffset.xy * u.centerRelEye.w;
  let ndcOffset = vec2<f32>(
    (vin.corner.x * pxHalf.x + u.sizeAndOffset.z) * 2.0 / vp.x,
    (vin.corner.y * pxHalf.y + u.sizeAndOffset.w) * 2.0 / vp.y,
  );
  var clipPos = clipCenter;
  clipPos.x += ndcOffset.x * clipCenter.w;
  clipPos.y += ndcOffset.y * clipCenter.w;
  if (OVR_REVERSE_Z > 0.5) {
    // Preserve WebGPU [0, 1] Reverse-Z clip depth without collapsing near-plane visibility
    clipPos.z = clamp(clipPos.z, 0.0, max(1.0e-5, clipPos.w));
  }
  vout.position = clipPos;
  vout.uv = vec2<f32>(vin.corner.x * 0.5 + 0.5, 0.5 - vin.corner.y * 0.5);
  return vout;
}

@fragment
fn fragmentMain(fin: VertexOut) -> @location(0) vec4<f32> {
  let c = textureSample(cardTex, cardSampler, clamp(fin.uv, vec2<f32>(0.0), vec2<f32>(1.0)));
  let outCol = c * u.viewportSize.z;
  if (outCol.a < 0.01) {
    discard;
  }
  return outCol;
}
