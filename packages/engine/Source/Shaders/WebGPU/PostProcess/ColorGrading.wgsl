// Color grading post-process shader for WebGPU
//
// Phase 4 visual quality closure. Runs after tonemapping (so input
// is already SDR in [0, 1]) and applies per-channel color
// transformations:
//
//   - Exposure boost (log2 f-stops)
//   - Brightness offset (additive)
//   - Contrast (pivot at mid-gray)
//   - Saturation (desaturate toward luminance)
//   - Temperature (warm ↔ cool on blue/red axis)
//   - Tint (green ↔ magenta on green/magenta axis)
//   - Color balance split-tone (shadows / midtones / highlights)
//   - Output gamma correction
//
// Intentionally excludes a 3D LUT sampler path — that requires a
// `texture_3d` binding and a LUT upload path, which is a separate
// chunk of work. When a 3D LUT is wanted the shader can be extended
// with a `texture_3d` at @binding(3) + a uniform flag to select
// between the procedural path and the LUT lookup.
//
// HDR (tonemap-bypass) mode. When the scene runs
// with `useHDRCanvasOutput` the tonemap stage is bypassed and this
// stage receives unbounded linear HDR in [0, ∞), where the SDR-tuned
// pivots (contrast around 0.5, luminance windows over [0, 1], final
// [0, 1] clamp) are wrong. `params.hdrMode > 0.5` switches the stage
// to a reversible Reinhard working space: after the linear exposure
// gain the color is compressed with w = c / (1 + c) (maps [0, ∞) →
// [0, 1)), the whole grade + gamma runs on w exactly as in SDR, then
// the result is decompressed with c = w / (1 - w) instead of the SDR
// clamp (w capped just below 1 so the inversion stays finite). With
// hdrMode == 0 (the default written by packColorGradingUniforms) the
// math below is bit-for-bit the historical SDR path.

//>>ifdef SHADER_F16
enable f16;
//>>endif

struct VertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

struct ColorGradingUniforms {
  // pack 0: exposure, brightness, contrast, saturation
  exposure: f32,
  brightness: f32,
  contrast: f32,
  saturation: f32,
  // pack 1: temperature (-1..1), tint (-1..1), gamma, hdrMode
  temperature: f32,
  tint: f32,
  gamma: f32,
  // 0 = SDR (historical path, default), 1 = HDR tonemap-bypass mode
  // (grade in Reinhard-compressed working space). Driven by the
  // pipeline's setHDROutputMode(); packColorGradingUniforms writes 0.
  hdrMode: f32,
  // pack 2: shadows tint RGB + strength
  shadowsTint: vec4<f32>,
  // pack 3: midtones tint RGB + strength
  midtonesTint: vec4<f32>,
  // pack 4: highlights tint RGB + strength
  highlightsTint: vec4<f32>,
};

@group(0) @binding(0) var inputTexture: texture_2d<f32>;
@group(0) @binding(1) var inputSampler: sampler;
@group(0) @binding(2) var<uniform> params: ColorGradingUniforms;

// HDR working-space cap: compressed values are clamped just below 1 so
// the w / (1 - w) inversion stays finite. 0.99995 → decompressed max
// ≈ 2e4, comfortably inside rgba16float range (max 65504).
const HDR_COMPRESS_MAX: f32 = 0.99995;
//>>ifdef SHADER_F16
const F16_MAX_HDR: f32 = 65000.0;
//>>endif

// Fullscreen triangle — no vertex buffer needed.
@vertex
fn vertexMain(@builtin(vertex_index) vertexIndex: u32) -> VertexOutput {
  var output: VertexOutput;
  let x = f32(i32(vertexIndex & 1u) * 4 - 1);
  let y = f32(i32(vertexIndex >> 1u) * 4 - 1);
  output.position = vec4<f32>(x, y, 0.0, 1.0);
  output.uv = vec2<f32>((x + 1.0) * 0.5, (1.0 - y) * 0.5);
  return output;
}

// Bjorn Ottosson Oklab perceptual grading helpers (MIT; HuberyLL/ponlai).
fn cgLinearToOklab32(cIn: vec3<f32>) -> vec3<f32> {
  let c = max(cIn, vec3<f32>(0.0));
  let l = pow(max(dot(vec3<f32>(0.41222147, 0.53633254, 0.05144599), c), 0.0), 0.33333334);
  let m = pow(max(dot(vec3<f32>(0.21190350, 0.68069955, 0.10739696), c), 0.0), 0.33333334);
  let s = pow(max(dot(vec3<f32>(0.08830246, 0.28171884, 0.62997870), c), 0.0), 0.33333334);
  return vec3<f32>(
    0.21045426 * l + 0.79361779 * m - 0.00407205 * s,
    1.97799850 * l - 2.42859221 * m + 0.45059371 * s,
    0.02590404 * l + 0.78277177 * m - 0.80867577 * s,
  );
}

fn cgOklabToLinear32(lab: vec3<f32>) -> vec3<f32> {
  let l_ = lab.x + 0.39633778 * lab.y + 0.21580376 * lab.z;
  let m_ = lab.x - 0.10556135 * lab.y - 0.06385417 * lab.z;
  let s_ = lab.x - 0.08948418 * lab.y - 1.29148555 * lab.z;
  let l = l_ * l_ * l_;
  let m = m_ * m_ * m_;
  let s = s_ * s_ * s_;
  return max(
    vec3<f32>(
      4.07674166 * l - 3.30771159 * m + 0.23096993 * s,
      -1.26843800 * l + 2.60975740 * m - 0.34131940 * s,
      -0.00419609 * l - 0.70341861 * m + 1.70761470 * s,
    ),
    vec3<f32>(0.0),
  );
}

fn applyOklabGrade32(
  cIn: vec3<f32>,
  brightness: f32,
  contrast: f32,
  saturation: f32,
  shadowsTint: vec4<f32>,
  midtonesTint: vec4<f32>,
  highlightsTint: vec4<f32>,
) -> vec3<f32> {
  var lab = cgLinearToOklab32(cIn);
  lab.x = max(0.0, lab.x + brightness * 0.5);
  let pivot = 0.58;
  let dL = lab.x - pivot;
  let k = max(contrast, 0.0);
  let shapedDL = (dL * k) / (1.0 + abs(dL) * max(k - 1.0, 0.0) * 0.85);
  lab.x = max(0.0, pivot + shapedDL);
  let sat = max(saturation, 0.0);
  lab.y = lab.y * sat;
  lab.z = lab.z * sat;
  let shadowW = 1.0 - smoothstep(0.0, 0.55, lab.x);
  let highlightW = smoothstep(0.55, 1.0, lab.x);
  let midW = 1.0 - shadowW - highlightW;
  if (shadowsTint.w != 0.0) {
    let stLab = cgLinearToOklab32(max(shadowsTint.rgb, vec3<f32>(0.0)));
    lab.y += stLab.y * (shadowW * shadowsTint.w * 0.5);
    lab.z += stLab.z * (shadowW * shadowsTint.w * 0.5);
  }
  if (midtonesTint.w != 0.0) {
    let mtLab = cgLinearToOklab32(max(midtonesTint.rgb, vec3<f32>(0.0)));
    lab.y += mtLab.y * (midW * midtonesTint.w * 0.5);
    lab.z += mtLab.z * (midW * midtonesTint.w * 0.5);
  }
  if (highlightsTint.w != 0.0) {
    let htLab = cgLinearToOklab32(max(highlightsTint.rgb, vec3<f32>(0.0)));
    lab.y += htLab.y * (highlightW * highlightsTint.w * 0.5);
    lab.z += htLab.z * (highlightW * highlightsTint.w * 0.5);
  }
  return cgOklabToLinear32(lab);
}

//>>ifdef SHADER_F16
fn luminance(c: vec3<f16>) -> f16 {
  return dot(c, vec3<f16>(0.2126h, 0.7152h, 0.0722h));
}

fn applyBCS(color: vec3<f16>, brightness: f16, contrast: f16, saturation: f16) -> vec3<f16> {
  var c = color + vec3<f16>(brightness);
  let pivot = vec3<f16>(0.5h);
  c = mix(pivot, c, vec3<f16>(contrast));
  let lum = vec3<f16>(luminance(c));
  c = mix(lum, c, vec3<f16>(saturation));
  return c;
}

fn applyTemperatureTint(color: vec3<f16>, temperature: f16, tint: f16) -> vec3<f16> {
  let tempScale = vec3<f16>(
    1.0h + temperature * 0.15h,
    1.0h,
    1.0h - temperature * 0.15h,
  );
  let tintScale = vec3<f16>(
    1.0h + tint * 0.05h,
    1.0h - tint * 0.10h,
    1.0h + tint * 0.05h,
  );
  return color * tempScale * tintScale;
}

fn applyColorBalance(
  color: vec3<f16>,
  shadowsTint: vec4<f16>,
  midtonesTint: vec4<f16>,
  highlightsTint: vec4<f16>,
) -> vec3<f16> {
  let lum = luminance(color);
  let shadowW = 1.0h - smoothstep(0.0h, 0.5h, lum);
  let highlightW = smoothstep(0.5h, 1.0h, lum);
  let midW = 1.0h - shadowW - highlightW;
  return color
    + shadowsTint.rgb * (shadowW * shadowsTint.w)
    + midtonesTint.rgb * (midW * midtonesTint.w)
    + highlightsTint.rgb * (highlightW * highlightsTint.w);
}

@fragment
fn fragmentMain(input: VertexOutput) -> @location(0) vec4<f32> {
  let sampled = textureSample(inputTexture, inputSampler, input.uv).rgb;
  let oklabMode = params.hdrMode < -0.25;
  let hdrMode = params.hdrMode > 0.5 || (oklabMode && params.hdrMode > -1.5);
  var exposed32 = clamp(
    max(sampled, vec3<f32>(0.0)) * exp2(params.exposure),
    vec3<f32>(0.0),
    vec3<f32>(F16_MAX_HDR),
  );
  if (hdrMode) {
    exposed32 = exposed32 / (1.0 + exposed32);
  }
  var color: vec3<f16>;
  if (oklabMode) {
    let graded32 = applyOklabGrade32(
      exposed32,
      params.brightness,
      params.contrast,
      params.saturation,
      params.shadowsTint,
      params.midtonesTint,
      params.highlightsTint,
    );
    color = applyTemperatureTint(
      vec3<f16>(clamp(graded32, vec3<f32>(0.0), vec3<f32>(F16_MAX_HDR))),
      f16(params.temperature),
      f16(params.tint),
    );
  } else {
    color = vec3<f16>(exposed32);
    color = applyBCS(
      color, f16(params.brightness), f16(params.contrast), f16(params.saturation),
    );
    color = applyTemperatureTint(
      color, f16(params.temperature), f16(params.tint),
    );
    color = applyColorBalance(
      color,
      vec4<f16>(params.shadowsTint),
      vec4<f16>(params.midtonesTint),
      vec4<f16>(params.highlightsTint),
    );
  }
  let gamma = f16(max(params.gamma, 0.0001));
  color = pow(max(color, vec3<f16>(0.0h)), vec3<f16>(1.0h / gamma));
  if (hdrMode) {
    let w = clamp(
      vec3<f32>(color),
      vec3<f32>(0.0),
      vec3<f32>(HDR_COMPRESS_MAX),
    );
    return vec4<f32>(w / (1.0 - w), 1.0);
  }
  color = clamp(color, vec3<f16>(0.0h), vec3<f16>(1.0h));
  return vec4<f32>(vec3<f32>(color), 1.0);
}
//>>else
// Luminance of a linear-RGB color — Rec.709 coefficients.
fn luminance(c: vec3<f32>) -> f32 {
  return dot(c, vec3<f32>(0.2126, 0.7152, 0.0722));
}

// Apply brightness / contrast / saturation around mid-gray.
fn applyBCS(color: vec3<f32>, brightness: f32, contrast: f32, saturation: f32) -> vec3<f32> {
  // Brightness is a simple additive offset.
  var c = color + vec3<f32>(brightness);

  // Contrast pivots around 0.5 (mid-gray) in SDR. Values > 1 expand
  // the dynamic range; < 1 compress toward the pivot.
  let pivot = vec3<f32>(0.5);
  c = mix(pivot, c, vec3<f32>(contrast));

  // Saturation interpolates between the per-pixel luminance and the
  // original color. 0 = grayscale, 1 = passthrough, > 1 = oversaturated.
  let lum = vec3<f32>(luminance(c));
  c = mix(lum, c, vec3<f32>(saturation));

  return c;
}

// Approximate white balance temperature shift. Positive values warm
// (boost red, suppress blue), negative values cool (boost blue,
// suppress red). The coefficient is small so the effect stays subtle
// until the user pushes the slider hard.
fn applyTemperatureTint(color: vec3<f32>, temperature: f32, tint: f32) -> vec3<f32> {
  let tempScale = vec3<f32>(
    1.0 + temperature * 0.15,
    1.0,
    1.0 - temperature * 0.15,
  );
  // Tint shifts the green/magenta axis. Positive = magenta, negative = green.
  let tintScale = vec3<f32>(
    1.0 + tint * 0.05,
    1.0 - tint * 0.10,
    1.0 + tint * 0.05,
  );
  return color * tempScale * tintScale;
}

// Apply per-tonal-range color tinting. Each tint has an RGB color + a
// strength weight in `.w`. The shadow / midtone / highlight weights
// are derived from the pixel luminance via smooth windows.
fn applyColorBalance(
  color: vec3<f32>,
  shadowsTint: vec4<f32>,
  midtonesTint: vec4<f32>,
  highlightsTint: vec4<f32>,
) -> vec3<f32> {
  let lum = luminance(color);
  // Weight windows — overlapping smoothsteps so the sum is ~= 1.
  let shadowW = 1.0 - smoothstep(0.0, 0.5, lum);
  let highlightW = smoothstep(0.5, 1.0, lum);
  let midW = 1.0 - shadowW - highlightW;
  // Linear additive tint scaled by the window weight + each tint's strength.
  let tinted =
    color
    + shadowsTint.rgb * (shadowW * shadowsTint.w)
    + midtonesTint.rgb * (midW * midtonesTint.w)
    + highlightsTint.rgb * (highlightW * highlightsTint.w);
  return tinted;
}

@fragment
fn fragmentMain(input: VertexOutput) -> @location(0) vec4<f32> {
  var color = textureSample(inputTexture, inputSampler, input.uv).rgb;
  let oklabMode = params.hdrMode < -0.25;
  let hdrMode = params.hdrMode > 0.5 || (oklabMode && params.hdrMode > -1.5);

  // Exposure in f-stops (2^exposure). A linear-light gain, so it is
  // applied BEFORE the HDR range compression — it means the same thing
  // in both modes.
  color = color * exp2(params.exposure);

  // HDR mode: compress [0, ∞) → [0, 1) so the SDR-calibrated pivots
  // (contrast mid-gray 0.5, luminance windows, additive tints) operate
  // on a bounded perceptual-ish signal instead of raw HDR.
  if (hdrMode) {
    let c = max(color, vec3<f32>(0.0));
    color = c / (1.0 + c);
  }

  if (oklabMode) {
    color = applyOklabGrade32(
      color,
      params.brightness,
      params.contrast,
      params.saturation,
      params.shadowsTint,
      params.midtonesTint,
      params.highlightsTint,
    );
    color = applyTemperatureTint(color, params.temperature, params.tint);
  } else {
    // Per-channel brightness / contrast / saturation.
    color = applyBCS(color, params.brightness, params.contrast, params.saturation);

    // White balance temperature + tint shift.
    color = applyTemperatureTint(color, params.temperature, params.tint);

    // Per-tonal-range color balance.
    color = applyColorBalance(
      color,
      params.shadowsTint,
      params.midtonesTint,
      params.highlightsTint,
    );
  }

  // Output gamma correction (gamma = 1 for identity).
  color = pow(max(color, vec3<f32>(0.0)), vec3<f32>(1.0 / max(params.gamma, 0.0001)));

  if (hdrMode) {
    // Invert the range compression instead of clamping to SDR — the
    // graded result goes back to unbounded linear HDR for the canvas.
    // The cap just below 1 keeps the inversion finite when the grade
    // pushed a compressed value to (or past) white.
    let w = clamp(color, vec3<f32>(0.0), vec3<f32>(HDR_COMPRESS_MAX));
    color = w / (1.0 - w);
  } else {
    // Clamp to SDR range — color grading can produce out-of-range values
    // when the contrast/saturation sliders push the pixel past white.
    color = clamp(color, vec3<f32>(0.0), vec3<f32>(1.0));
  }

  return vec4<f32>(color, 1.0);
}
//>>endif
