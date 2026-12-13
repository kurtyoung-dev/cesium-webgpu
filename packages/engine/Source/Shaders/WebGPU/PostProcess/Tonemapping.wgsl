// Tonemapping post-process shader for WebGPU
// Implements multiple tonemapping operators selectable via uniform mode.
// Mode 0 = Reinhard, 1 = ACES Filmic, 2 = Uncharted 2 Filmic,
// Mode 3 = Modified Reinhard (with white point), 4 = PBR Neutral.

//>>ifdef SHADER_F16
enable f16;
//>>endif

struct VertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

struct TonemapUniforms {
  exposure: f32,
  gamma: f32,
  mode: f32,     // 0=Reinhard, 1=ACES, 2=Filmic, 3=ModifiedReinhard, 4=PBRNeutral
  whitePoint: f32, // Used by Modified Reinhard (default 4.0)
  // Triangular-PDF dither amplitude applied AFTER
  // gamma, just before the 8-bit quantization at the eventual canvas blit.
  // 0.0 == OFF == byte-identical (the dither term multiplies to exactly 0).
  // Opt-in via `scene.ditherEnabled`. Effective in the HDR post-process
  // pipeline where the intermediate ping-pong textures are rgba16float, so
  // the sub-LSB dither survives in floating point until the final downcast
  // to bgra8unorm breaks up banding across smooth sky/atmosphere/fog
  // gradients. (Add-only UBO growth 16 -> 32 bytes; the three trailing pads
  // keep the struct 16-byte aligned.)
  ditherStrength: f32,
  purkinjeStrength: f32,
  scotopicTintStrength: f32,
  preExposureInvScale: f32,
};

@group(0) @binding(0) var inputTexture: texture_2d<f32>;
@group(0) @binding(1) var inputSampler: sampler;
@group(0) @binding(2) var<uniform> params: TonemapUniforms;

//>>ifdef SHADER_F16
const F16_MAX_HDR: f16 = 65000.0h;
//>>endif

// Fullscreen triangle — no vertex buffer needed
@vertex
fn vertexMain(@builtin(vertex_index) vertexIndex: u32) -> VertexOutput {
  var output: VertexOutput;
  let x = f32(i32(vertexIndex & 1u) * 4 - 1);
  let y = f32(i32(vertexIndex >> 1u) * 4 - 1);
  output.position = vec4<f32>(x, y, 0.0, 1.0);
  output.uv = vec2<f32>((x + 1.0) * 0.5, (1.0 - y) * 0.5);
  return output;
}

// CIE 1951 scotopic rod-cone mesopic Purkinje shift (HuberyLL/ponlai, MIT).
// Above photopic Y >= 0.04 the rod weight is identically 0.0; in mesopic/scotopic
// shadow it shifts toward rod sensitivity (0.062 R + 0.608 G + 0.330 B) with an
// energy-bounded cool-silver tint while remaining strictly non-negative.
fn applyMesopicPurkinjeShift(
  cIn: vec3<f32>,
  strength: f32,
  scotopicTintStrength: f32,
) -> vec3<f32> {
  let c = max(cIn, vec3<f32>(0.0));
  let photopicY = dot(c, vec3<f32>(0.2126, 0.7152, 0.0722));
  if (photopicY >= 0.04 || strength <= 0.0) {
    return c;
  }
  let mesopicW = (1.0 - smoothstep(0.0004, 0.04, photopicY)) * clamp(strength, 0.0, 1.0);
  let scotopicY = dot(c, vec3<f32>(0.062, 0.608, 0.330));
  let tintAmt = clamp(select(0.65, scotopicTintStrength, scotopicTintStrength > 0.0), 0.0, 1.0);
  let rodTint = mix(vec3<f32>(1.0), vec3<f32>(0.72, 0.96, 1.38), tintAmt);
  return max(mix(c, vec3<f32>(scotopicY) * rodTint, mesopicW), vec3<f32>(0.0));
}

// ----- Tonemapping operators -----

//>>ifdef SHADER_F16
fn reinhardTonemap(color: vec3<f16>) -> vec3<f16> {
  return color / (color + vec3<f16>(1.0h));
}

fn acesTonemap(color: vec3<f16>) -> vec3<f16> {
  let g: f16 = 0.985h;
  let a: f16 = 0.065h;
  let b: f16 = 0.0001h;
  let c: f16 = 0.433h;
  let d: f16 = 0.238h;
  let mapped = (color * (color + a) - b) / (color * (g * color + c) + d);
  return clamp(mapped, vec3<f16>(0.0h), vec3<f16>(1.0h));
}

fn uc2Curve(x: vec3<f16>) -> vec3<f16> {
  let A: f16 = 0.22h;
  let B: f16 = 0.30h;
  let C: f16 = 0.10h;
  let D: f16 = 0.20h;
  let E: f16 = 0.01h;
  let F: f16 = 0.30h;
  return ((x * (A * x + C * B) + D * E) / (x * (A * x + B) + D * F)) - E / F;
}

fn filmicTonemap(color: vec3<f16>) -> vec3<f16> {
  let W: f16 = 11.2h;
  let mapped = uc2Curve(color);
  let whiteScale = vec3<f16>(1.0h) / uc2Curve(vec3<f16>(W));
  return mapped * whiteScale;
}

fn modifiedReinhardTonemap(color: vec3<f16>, white: f16) -> vec3<f16> {
  return (color * (vec3<f16>(1.0h) + color / white)) / (vec3<f16>(1.0h) + color);
}

fn pbrNeutralTonemap(colorIn: vec3<f16>) -> vec3<f16> {
  let startCompression: f16 = 0.8h - 0.04h;
  let desaturation: f16 = 0.15h;

  var color = colorIn;
  let x = min(color.r, min(color.g, color.b));
  let offset = select(0.04h, x - 6.25h * x * x, (x < 0.08h));
  color = color - vec3<f16>(offset);

  let peak = max(color.r, max(color.g, color.b));
  if (peak < startCompression) {
    return color;
  }

  let d: f16 = 1.0h - startCompression;
  let newPeak = 1.0h - d * d / (peak + d - startCompression);
  color = color * (newPeak / peak);

  let g = 1.0h - 1.0h / (desaturation * (peak - newPeak) + 1.0h);
  return mix(color, vec3<f16>(newPeak), g);
}

fn agxPade56ChannelF16(x: f16) -> f16 {
  let xc = clamp(x, 0.0h, 1.0h);
  let z = (xc - 0.5h) * 6.0h;
  let z2 = z * z;
  let num = z * (1.0h + z2 * (0.1212h + z2 * 0.00202h));
  let den = 1.0h + z2 * (0.4546h + z2 * (0.0202h + z2 * 0.0000962h));
  return clamp(0.5h + (num / den) * 0.5024h, 0.0h, 1.0h);
}

fn agxTonemap(colorIn: vec3<f16>) -> vec3<f16> {
  let c = max(vec3<f32>(colorIn), vec3<f32>(0.0));
  if (c.x + c.y + c.z <= 1.0e-9) {
    return vec3<f16>(0.0h);
  }
  let inset = vec3<f32>(
    dot(vec3<f32>(0.84247906, 0.07843360, 0.07908734), c),
    dot(vec3<f32>(0.04232824, 0.87846864, 0.07920312), c),
    dot(vec3<f32>(0.04237565, 0.07843360, 0.87919075), c),
  );
  let ev = vec3<f16>(clamp(
    (log2(max(inset, vec3<f32>(1.0e-6))) + vec3<f32>(10.72393)) * (1.0 / 16.5),
    vec3<f32>(0.0),
    vec3<f32>(1.0),
  ));
  let s = vec3<f16>(agxPade56ChannelF16(ev.x), agxPade56ChannelF16(ev.y), agxPade56ChannelF16(ev.z));
  let lin = pow(max(s, vec3<f16>(0.0h)), vec3<f16>(2.4h));
  let outset = vec3<f32>(clamp(
    vec3<f16>(
      dot(vec3<f16>(1.1969h, -0.0980h, -0.0988h), lin),
      dot(vec3<f16>(-0.0529h, 1.1519h, -0.0990h), lin),
      dot(vec3<f16>(-0.0530h, -0.0980h, 1.1510h), lin),
    ),
    vec3<f16>(0.0h),
    vec3<f16>(1.0h),
  ));
  let lCone = pow(max(dot(vec3<f32>(0.41222147, 0.53633253, 0.05144599), outset), 0.0), 0.33333334);
  let mCone = pow(max(dot(vec3<f32>(0.21190349, 0.68069955, 0.10739696), outset), 0.0), 0.33333334);
  let sCone = pow(max(dot(vec3<f32>(0.08830246, 0.28171884, 0.62997870), outset), 0.0), 0.33333334);
  let okL = 0.21045426 * lCone + 0.79361779 * mCone - 0.00407205 * sCone;
  let chromaScale = 1.08 - 0.66 * smoothstep(0.89, 1.0, okL);
  let okA = (1.97799849 * lCone - 2.42859220 * mCone + 0.45059371 * sCone) * chromaScale;
  let okB = (0.02590404 * lCone + 0.78277177 * mCone - 0.80867577 * sCone) * chromaScale;
  let lOut = okL + 0.39633778 * okA + 0.21580376 * okB;
  let mOut = okL - 0.10556135 * okA - 0.06385417 * okB;
  let sOut = okL - 0.08948418 * okA - 1.29148555 * okB;
  let lc = lOut * lOut * lOut;
  let mc = mOut * mOut * mOut;
  let sc = sOut * sOut * sOut;
  return vec3<f16>(clamp(
    vec3<f32>(
      4.07674166 * lc - 3.30771159 * mc + 0.23096993 * sc,
      -1.26843800 * lc + 2.60975740 * mc - 0.34131940 * sc,
      -0.00419609 * lc - 0.70341861 * mc + 1.70761470 * sc,
    ),
    vec3<f32>(0.0),
    vec3<f32>(1.0),
  ));
}

fn inverseGamma(color: vec3<f16>, gamma: f16) -> vec3<f16> {
  return pow(max(color, vec3<f16>(0.0h)), vec3<f16>(1.0h / gamma));
}

fn ditherHash12(p: vec2<f32>) -> f32 {
  var p3 = fract(vec3<f32>(p.x, p.y, p.x) * 0.1031);
  p3 += dot(p3, p3.yzx + vec3<f32>(33.33));
  return fract((p3.x + p3.y) * p3.z);
}

fn tpdfDither(fragCoord: vec2<f32>, strength: f32) -> vec3<f32> {
  let r1 = ditherHash12(fragCoord);
  let r2 = ditherHash12(fragCoord + vec2<f32>(11.13, 47.79));
  let tri = r1 - r2;
  return vec3<f32>(tri * (strength / 255.0));
}

@fragment
fn fragmentMain(input: VertexOutput) -> @location(0) vec4<f32> {
  var hdrF32 = max(textureSample(inputTexture, inputSampler, input.uv).rgb, vec3<f32>(0.0));
  if (params.preExposureInvScale > 0.0) {
    hdrF32 = hdrF32 * params.preExposureInvScale;
  }
  var exposedLinear = hdrF32 * params.exposure;
  if (params.purkinjeStrength > 0.0) {
    exposedLinear = applyMesopicPurkinjeShift(
      exposedLinear,
      params.purkinjeStrength,
      params.scotopicTintStrength,
    );
  }
  let exposed32 = clamp(
    exposedLinear,
    vec3<f32>(0.0),
    vec3<f32>(f32(F16_MAX_HDR)),
  );
  let exposed = vec3<f16>(exposed32);

  let mode = i32(params.mode);
  var mapped: vec3<f16>;
  if (mode == 1) {
    mapped = acesTonemap(exposed);
  } else if (mode == 2) {
    mapped = filmicTonemap(exposed);
  } else if (mode == 3) {
    mapped = modifiedReinhardTonemap(exposed, f16(params.whitePoint));
  } else if (mode == 4) {
    mapped = pbrNeutralTonemap(exposed);
  } else if (mode == 5) {
    mapped = agxTonemap(exposed);
  } else {
    mapped = reinhardTonemap(exposed);
  }

  let corrected = inverseGamma(mapped, f16(params.gamma));
  var dithered = vec3<f32>(corrected);
  if (params.ditherStrength != 0.0) {
    dithered += tpdfDither(input.position.xy, params.ditherStrength);
  }

  return vec4<f32>(dithered, 1.0);
}
//>>else
// Reinhard (Eq. 3)
fn reinhardTonemap(color: vec3<f32>) -> vec3<f32> {
  return color / (color + vec3<f32>(1.0));
}

// ACES Filmic — EXACT port of WebGL's czm_acesTonemapping
// (Builtin/Functions/acesTonemapping.glsl, the Narkowicz fit variant Cesium
// ships). The g/a/b/c/d constants below must match the WebGL reference under
// `scene.postProcessStages.tonemapper = ACES`.
fn acesTonemap(color: vec3<f32>) -> vec3<f32> {
  let g = 0.985;
  let a = 0.065;
  let b = 0.0001;
  let c = 0.433;
  let d = 0.238;
  let mapped = (color * (color + a) - b) / (color * (g * color + c) + d);
  return clamp(mapped, vec3<f32>(0.0), vec3<f32>(1.0));
}

// Uncharted 2 Filmic (John Hable) — constants matched to WebGL's
// FilmicTonemapping.glsl (A=0.22,B=0.30,C=0.10,D=0.20,E=0.01,F=0.30,W=11.2).
fn uc2Curve(x: vec3<f32>) -> vec3<f32> {
  let A = 0.22; // Shoulder strength
  let B = 0.30; // Linear strength
  let C = 0.10; // Linear angle
  let D = 0.20; // Toe strength
  let E = 0.01; // Toe numerator
  let F = 0.30; // Toe denominator
  return ((x * (A * x + C * B) + D * E) / (x * (A * x + B) + D * F)) - E / F;
}

fn filmicTonemap(color: vec3<f32>) -> vec3<f32> {
  let W = 11.2; // Linear white point
  let mapped = uc2Curve(color);
  let whiteScale = vec3<f32>(1.0) / uc2Curve(vec3<f32>(W));
  return mapped * whiteScale;
}

// Modified Reinhard with white point (Eq. 4) — matches WebGL's
// ModifiedReinhardTonemapping.glsl `(color*(1+color/white))/(1+color)`, where
// `white` is the raw white-point (WebGL's default uniform is Color.WHITE →
// (1,1,1), which makes the operator an identity before gamma). C4-PLAIN-HDR-
// GAMMA-TAILS (b): the previous code divided by `white*white` (and defaulted
// whitePoint to 4.0), squaring the reference denominator.
fn modifiedReinhardTonemap(color: vec3<f32>, white: f32) -> vec3<f32> {
  return (color * (vec3<f32>(1.0) + color / white)) / (vec3<f32>(1.0) + color);
}

// PBR Neutral tonemapping — an exact port of the Khronos reference WebGL's
// `czm_pbrNeutralTonemapping` uses
// (Builtin/Functions/pbrNeutralTonemapping.glsl, KhronosGroup/ToneMapping
// PBR_Neutral). A per-channel soft-clamp approximation of it maps 1.0 to
// about 0.9535 where the reference maps it to about 0.869 — sRGB-encoded 249
// against 239, a visible cross-backend highlight mismatch under
// `scene.highDynamicRange`.
fn pbrNeutralTonemap(colorIn: vec3<f32>) -> vec3<f32> {
  let startCompression = 0.8 - 0.04;
  let desaturation = 0.15;

  var color = colorIn;
  let x = min(color.r, min(color.g, color.b));
  let offset = select(0.04, x - 6.25 * x * x, x < 0.08);
  color = color - vec3<f32>(offset);

  let peak = max(color.r, max(color.g, color.b));
  if (peak < startCompression) {
    return color;
  }

  let d = 1.0 - startCompression;
  let newPeak = 1.0 - d * d / (peak + d - startCompression);
  color = color * (newPeak / peak);

  let g = 1.0 - 1.0 / (desaturation * (peak - newPeak) + 1.0);
  return mix(color, vec3<f32>(newPeak), g);
}

// AgX tonemapping (Troy Sobotka AgX inset/outset transform, [5/6] Pade rational
// sigmoid in log2 exposure space centered at 18% middle grey, and Bjorn Ottosson
// Oklab perceptual chroma gamut compression for intense specular highlights).
fn agxPade56Channel(x: f32) -> f32 {
  let xc = clamp(x, 0.0, 1.0);
  let z = (xc - 0.5) * 6.0;
  let z2 = z * z;
  let num = z * (1.0 + z2 * (0.12121212 + z2 * 0.002020202));
  let den = 1.0 + z2 * (0.45454545 + z2 * (0.02020202 + z2 * 0.0000962001));
  return clamp(0.5 + (num / den) * 0.50249617, 0.0, 1.0);
}

fn agxTonemap(colorIn: vec3<f32>) -> vec3<f32> {
  let c = max(colorIn, vec3<f32>(0.0));
  if (c.x + c.y + c.z <= 1.0e-9) {
    return vec3<f32>(0.0, 0.0, 0.0);
  }
  let inset = vec3<f32>(
    dot(vec3<f32>(0.84247906, 0.07843360, 0.07908734), c),
    dot(vec3<f32>(0.04232824, 0.87846864, 0.07920312), c),
    dot(vec3<f32>(0.04237565, 0.07843360, 0.87919075), c),
  );
  let ev = clamp(
    (log2(max(inset, vec3<f32>(1.0e-6))) + vec3<f32>(10.72393)) * (1.0 / 16.5),
    vec3<f32>(0.0),
    vec3<f32>(1.0),
  );
  let s = vec3<f32>(agxPade56Channel(ev.x), agxPade56Channel(ev.y), agxPade56Channel(ev.z));
  let lin = pow(max(s, vec3<f32>(0.0)), vec3<f32>(2.4));
  let outset = clamp(
    vec3<f32>(
      dot(vec3<f32>(1.19686992, -0.09803771, -0.09883221), lin),
      dot(vec3<f32>(-0.05289446, 1.15190755, -0.09901309), lin),
      dot(vec3<f32>(-0.05296853, -0.09803771, 1.15100623), lin),
    ),
    vec3<f32>(0.0),
    vec3<f32>(1.0),
  );
  let lCone = pow(max(dot(vec3<f32>(0.41222147, 0.53633253, 0.05144599), outset), 0.0), 0.33333334);
  let mCone = pow(max(dot(vec3<f32>(0.21190349, 0.68069955, 0.10739696), outset), 0.0), 0.33333334);
  let sCone = pow(max(dot(vec3<f32>(0.08830246, 0.28171884, 0.62997870), outset), 0.0), 0.33333334);
  let okL = 0.21045426 * lCone + 0.79361779 * mCone - 0.00407205 * sCone;
  let chromaScale = 1.08 - 0.66 * smoothstep(0.89, 1.0, okL);
  let okA = (1.97799849 * lCone - 2.42859220 * mCone + 0.45059371 * sCone) * chromaScale;
  let okB = (0.02590404 * lCone + 0.78277177 * mCone - 0.80867577 * sCone) * chromaScale;
  let lOut = okL + 0.39633778 * okA + 0.21580376 * okB;
  let mOut = okL - 0.10556135 * okA - 0.06385417 * okB;
  let sOut = okL - 0.08948418 * okA - 1.29148555 * okB;
  let lc = lOut * lOut * lOut;
  let mc = mOut * mOut * mOut;
  let sc = sOut * sOut * sOut;
  return clamp(
    vec3<f32>(
      4.07674166 * lc - 3.30771159 * mc + 0.23096993 * sc,
      -1.26843800 * lc + 2.60975740 * mc - 0.34131940 * sc,
      -0.00419609 * lc - 0.70341861 * mc + 1.70761470 * sc,
    ),
    vec3<f32>(0.0),
    vec3<f32>(1.0),
  );
}

// Gamma correction (sRGB)
fn inverseGamma(color: vec3<f32>, gamma: f32) -> vec3<f32> {
  return pow(max(color, vec3<f32>(0.0)), vec3<f32>(1.0 / gamma));
}

// Scalar white-noise hash of the pixel coordinate.
// Hugo Elias / Dave Hoskins style fract-hash (public-domain technique);
// used to seed two independent uniform samples for the triangular PDF.
fn ditherHash12(p: vec2<f32>) -> f32 {
  var p3 = fract(vec3<f32>(p.x, p.y, p.x) * 0.1031);
  p3 += dot(p3, p3.yzx + vec3<f32>(33.33));
  return fract((p3.x + p3.y) * p3.z);
}

// Triangular-PDF dither of one LSB peak amplitude at 8-bit. Subtracting two
// independent uniform[0,1) samples yields a triangular distribution on
// (-1, 1), which whitens quantization error far better than a single
// uniform (rectangular-PDF) sample. Scaled by 1/255 (one 8-bit step) and by
// the opt-in strength (0 == byte-identical no-op).
fn tpdfDither(fragCoord: vec2<f32>, strength: f32) -> vec3<f32> {
  let r1 = ditherHash12(fragCoord);
  let r2 = ditherHash12(fragCoord + vec2<f32>(11.13, 47.79));
  let tri = r1 - r2; // triangular PDF on (-1, 1)
  return vec3<f32>(tri * (strength / 255.0));
}

@fragment
fn fragmentMain(input: VertexOutput) -> @location(0) vec4<f32> {
  var hdrColor = textureSample(inputTexture, inputSampler, input.uv).rgb;
  if (params.preExposureInvScale > 0.0) {
    hdrColor = hdrColor * params.preExposureInvScale;
  }
  let mode = i32(params.mode);

  // Apply exposure
  var exposed = hdrColor * params.exposure;
  if (params.purkinjeStrength > 0.0) {
    exposed = applyMesopicPurkinjeShift(
      exposed,
      params.purkinjeStrength,
      params.scotopicTintStrength,
    );
  }

  // Apply selected tonemapping operator
  var mapped: vec3<f32>;
  if (mode == 1) {
    mapped = acesTonemap(exposed);
  } else if (mode == 2) {
    mapped = filmicTonemap(exposed);
  } else if (mode == 3) {
    mapped = modifiedReinhardTonemap(exposed, params.whitePoint);
  } else if (mode == 4) {
    mapped = pbrNeutralTonemap(exposed);
  } else if (mode == 5) {
    mapped = agxTonemap(exposed);
  } else {
    // mode 0 (default): Reinhard
    mapped = reinhardTonemap(exposed);
  }

  // Apply gamma correction
  let corrected = inverseGamma(mapped, params.gamma);

  // Add sub-LSB triangular dither in display-referred space, so banding is
  // broken at the final 8-bit quantization. The explicit zero-strength branch
  // keeps both hash evaluations off the default path while returning
  // `corrected` unchanged.
  var dithered = corrected;
  if (params.ditherStrength != 0.0) {
    dithered += tpdfDither(input.position.xy, params.ditherStrength);
  }

  return vec4<f32>(dithered, 1.0);
}
//>>endif
