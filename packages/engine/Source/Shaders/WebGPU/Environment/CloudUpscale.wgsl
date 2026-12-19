// Cloud Half-Res Bilateral Upscale + Composite — WebGPU
//
// Second pass of the half-resolution cloud path. The procedural-cloud raymarch
// ran at 0.5× into an rgba16float target holding premultiplied cloud radiance
// (rgb = hazed·alpha) and coverage (a = alpha). This full-res pass reconstructs
// that buffer with a depth-aware joint-bilateral upsample and composites the
// result over the full-res scene color, writing the canvas.
//
// Why bilateral rather than a plain 2× bilinear blow-up: a cloud silhouette runs
// along a large scene-depth discontinuity — cloud over terrain, cloud edge over
// sky. A naive bilinear upscale bleeds half-res cloud across that edge into a fat
// blocky fringe and a dark-bright halo. Weighting each half-res tap by how
// closely its own scene depth matches the full-res output pixel's scene depth
// rejects taps from the other side of the discontinuity, so the silhouette stays
// crisp at full-res sharpness while the cloud interior gets the soft 0.5×
// reconstruction.
//
// References: Wronski, "Volumetric Atmospheric Scattering" (GDC 2014); the
// bilateral-upsample idea is from Kopf et al., "Joint Bilateral Upsampling"
// (2007).

struct UpscaleUniforms {
  // Full-res canvas size (px) and its reciprocal.
  fullResolution: vec2<f32>,
  invFullResolution: vec2<f32>,
  // Half-res cloud target size (px) and its reciprocal.
  halfResolution: vec2<f32>,
  invHalfResolution: vec2<f32>,
  // Bilateral depth-similarity falloff. The bound depth is the renderer-wide
  // nonlinear log depth in [0,1], so depthSigma is in that space rather than in
  // metres; a small value around 5e-3 keeps only taps within a thin depth band.
  depthSigma: f32,
  nearPlane: f32,
  invLog2Span: f32,
  reverseZMode: f32,
  orbitalSharpMode: f32,
  _padUpscale1: f32,
  _padUpscale2: f32,
  _padUpscale3: f32,
};

@group(0) @binding(0) var cloudHalfTex: texture_2d<f32>; // premultiplied cloud (rgba16float)
@group(0) @binding(1) var sceneColorTex: texture_2d<f32>; // full-res scene color
@group(0) @binding(2) var sceneDepthTex: texture_2d<f32>;  // full-res scene depth (log, [0,1])
@group(0) @binding(3) var linearSampler: sampler;          // clamp, linear
@group(0) @binding(4) var<uniform> u: UpscaleUniforms;

struct VertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

// Full-screen oversized triangle, matching ProceduralClouds.wgsl::vertexMain so
// the UV convention — v flipped — is identical and the cloud and scene UVs stay
// aligned.
@vertex
fn vertexMain(@builtin(vertex_index) vid: u32) -> VertexOutput {
  var out: VertexOutput;
  let x = f32((vid << 1u) & 2u) * 2.0 - 1.0;
  let y = f32(vid & 2u) * 2.0 - 1.0;
  out.position = vec4<f32>(x, y, 0.0, 1.0);
  out.uv = vec2<f32>(x * 0.5 + 0.5, 1.0 - (y * 0.5 + 0.5));
  return out;
}

// Depth-similarity weight: 1.0 when the tap depth equals the centre depth,
// falling off with the squared difference over depthSigma². Both depths are the
// nonlinear log depth, so identical sky or terrain pixels match exactly and a
// terrain-to-sky edge gets a near-zero cross weight, which is what preserves the
// silhouette.
fn depthWeight(centerDepth: f32, tapDepth: f32) -> f32 {
  let d = centerDepth - tapDepth;
  let s = max(u.depthSigma, 1e-6);
  return exp(-(d * d) / (s * s));
}

fn loadUpscaleSceneDepth(uv: vec2<f32>) -> f32 {
  let size = vec2<i32>(textureDimensions(sceneDepthTex));
  let pixel = clamp(vec2<i32>(uv * vec2<f32>(size)), vec2<i32>(0), size - vec2<i32>(1));
  let rawDepth = textureLoad(sceneDepthTex, pixel, 0).r;
  if (u.reverseZMode > 0.5) {
    if (rawDepth <= 0.0) {
      return 1.0;
    }
    let ratio = u.reverseZMode - 1.0;
    let eyeDist = u.nearPlane / max(ratio + rawDepth * (1.0 - ratio), 1.0e-12);
    return clamp(log2(max(eyeDist - u.nearPlane, 0.0) + 1.0) * u.invLog2Span, 0.0, 0.999998);
  }
  return rawDepth;
}

@fragment
fn fragmentMain(input: VertexOutput) -> @location(0) vec4<f32> {
  let uv = input.uv;
  let sceneColor = textureSampleLevel(sceneColorTex, linearSampler, uv, 0.0);
  let centerDepth = loadUpscaleSceneDepth(uv);

  // Locate this full-res pixel within the half-res grid. Use a crisp 2x2
  // joint-bilateral footprint in orbit (orbitalSharpMode -> 1) instead of the
  // 3x3 tent filter (6x6 full-res PSF) so fine cyclone filaments stay razor-sharp.
  var cloud: vec4<f32>;
  if (u.orbitalSharpMode > 0.5) {
    let sharpLinear = textureSampleLevel(cloudHalfTex, linearSampler, uv, 0.0);
    let halfCoord2 = uv * u.halfResolution - vec2<f32>(0.5);
    let baseTexel = floor(halfCoord2);
    let frac2 = halfCoord2 - baseTexel;
    var acc2 = vec4<f32>(0.0);
    var wAcc2 = 0.0;
    for (var dy: i32 = 0; dy <= 1; dy = dy + 1) {
      let wy = select(1.0 - frac2.y, frac2.y, dy == 1);
      for (var dx: i32 = 0; dx <= 1; dx = dx + 1) {
        let texel = baseTexel + vec2<f32>(f32(dx), f32(dy));
        let tapUV = clamp((texel + vec2<f32>(0.5)) * u.invHalfResolution, vec2<f32>(0.0), vec2<f32>(1.0));
        let tapCol = textureSampleLevel(cloudHalfTex, linearSampler, tapUV, 0.0);
        let tapD = loadUpscaleSceneDepth(tapUV);
        let w = select(1.0 - frac2.x, frac2.x, dx == 1) * wy * depthWeight(centerDepth, tapD);
        acc2 = acc2 + tapCol * w;
        wAcc2 = wAcc2 + w;
      }
    }
    cloud = select(sharpLinear, acc2 / max(wAcc2, 1e-4), wAcc2 > 1e-4);
  } else {
    let halfCoord = uv * u.halfResolution - vec2<f32>(0.5);
    let centerTexel = round(halfCoord);
    let subOffset = halfCoord - centerTexel;

    var cloudAccum = vec4<f32>(0.0);
    var weightAccum = 0.0;

    for (var dy: i32 = -1; dy <= 1; dy = dy + 1) {
      let wy = max(1.5 - abs(f32(dy) - subOffset.y), 0.0);
      for (var dx: i32 = -1; dx <= 1; dx = dx + 1) {
        let wx = max(1.5 - abs(f32(dx) - subOffset.x), 0.0);
        let texel = centerTexel + vec2<f32>(f32(dx), f32(dy));
        let tapUV = clamp((texel + vec2<f32>(0.5)) * u.invHalfResolution, vec2<f32>(0.0), vec2<f32>(1.0));
        let cloudTap = textureSampleLevel(cloudHalfTex, linearSampler, tapUV, 0.0);
        let tapDepth = loadUpscaleSceneDepth(tapUV);
        let w = wx * wy * depthWeight(centerDepth, tapDepth);
        cloudAccum = cloudAccum + cloudTap * w;
        weightAccum = weightAccum + w;
      }
    }

    if (weightAccum > 1e-4) {
      cloud = cloudAccum / weightAccum;
    } else {
      let nearestUV = clamp((centerTexel + vec2<f32>(0.5)) * u.invHalfResolution, vec2<f32>(0.0), vec2<f32>(1.0));
      cloud = textureSampleLevel(cloudHalfTex, linearSampler, nearestUV, 0.0);
    }
  }

  // Composite premultiplied cloud over scene: out = cloud.rgb + scene·(1-alpha).
  let outRgb = cloud.rgb + sceneColor.rgb * (1.0 - cloud.a);
  return vec4<f32>(outRgb, sceneColor.a);
}
