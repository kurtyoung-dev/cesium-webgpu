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

// AgX-style tone mapping: the approach of Troy Sobotka's AgX (an inset matrix,
// a log2 exposure encoding, a sigmoid, an outset matrix) with this engine's own
// numbers. Every constant below is printed by Tools/derive-agx-tone-mapper.mjs,
// which derives the matrices from the Rec. 709 primaries and the D65 white
// point in CIE 1976 u'v' and the curve's range and powers from criteria on
// the codes the engine shows through its display encode at the default gamma;
// the Oklab matrices are Bjorn Ottosson's. Scene-linear Rec. 709 in, display-linear
// [0, 1] out; the caller applies the display gamma. The operator runs in f32:
// its log2 encoding, curve powers and Oklab cube roots need more precision
// than f16 carries, and the bottom of its encoding lies below f16's smallest
// normal, so it takes the exposed value before it is narrowed to f16 and only
// its output is f16.
const AGX_INSET_0: vec3<f32> = vec3<f32>(0.822240932, 0.118860097, 0.0588989708);
const AGX_INSET_1: vec3<f32> = vec3<f32>(0.0777541263, 0.841410694, 0.0808351796);
const AGX_INSET_2: vec3<f32> = vec3<f32>(0.0695826909, 0.103553162, 0.826864147);
const AGX_OUTSET_0: vec3<f32> = vec3<f32>(1.24962119, -0.148856796, -0.100764391);
const AGX_OUTSET_1: vec3<f32> = vec3<f32>(-0.10084623, 1.20161062, -0.100764391);
const AGX_OUTSET_2: vec3<f32> = vec3<f32>(-0.10084623, -0.148856796, 1.24970303);
const AGX_LUMA: vec3<f32> = vec3<f32>(0.212639006, 0.715168679, 0.0721923154);
const AGX_SCENE_MAX: f32 = 735.143753;
const AGX_LOG_FLOOR: f32 = 0.0000050772151;
const AGX_LOG_SCALE: f32 = 0.0434333168;
const AGX_LOG_OFFSET: f32 = 0.763884814;
const AGX_PIVOT_IN: f32 = 0.656433777;
const AGX_PIVOT_OUT: f32 = 0.458656447;
const AGX_SLOPE: f32 = 3.32711097;
const AGX_TOE_SCALE: f32 = 0.504147581;
const AGX_TOE_POWER: f32 = 1.3565;
const AGX_SHOULDER_SCALE: f32 = 0.546552144;
const AGX_SHOULDER_POWER: f32 = 4.2964;
const AGX_DISPLAY_GAMMA: f32 = 2.2;
const AGX_HUE_KEEP: f32 = 1.0;
const AGX_SATURATION: f32 = 1.0;
const AGX_ROLLOFF: f32 = 0.0;
const AGX_ROLLOFF_START: f32 = 0.85;
const AGX_CHROMA_FLOOR: f32 = 0.000001;
const AGX_OKLAB_M1_0: vec3<f32> = vec3<f32>(0.412221471, 0.536332536, 0.0514459929);
const AGX_OKLAB_M1_1: vec3<f32> = vec3<f32>(0.211903498, 0.680699545, 0.107396957);
const AGX_OKLAB_M1_2: vec3<f32> = vec3<f32>(0.0883024619, 0.281718838, 0.629978701);
const AGX_OKLAB_M2_0: vec3<f32> = vec3<f32>(0.210454255, 0.793617785, -0.0040720468);
const AGX_OKLAB_M2_1: vec3<f32> = vec3<f32>(1.9779985, -2.42859221, 0.45059371);
const AGX_OKLAB_M2_2: vec3<f32> = vec3<f32>(0.0259040371, 0.782771766, -0.808675766);
const AGX_OKLAB_M2_INV_0: vec3<f32> = vec3<f32>(0.999999998, 0.396337792, 0.215803758);
const AGX_OKLAB_M2_INV_1: vec3<f32> = vec3<f32>(1.00000001, -0.105561342, -0.0638541748);
const AGX_OKLAB_M2_INV_2: vec3<f32> = vec3<f32>(1.00000005, -0.0894841821, -1.29148554);
const AGX_OKLAB_M1_INV_0: vec3<f32> = vec3<f32>(4.07674166, -3.30771159, 0.230969929);
const AGX_OKLAB_M1_INV_1: vec3<f32> = vec3<f32>(-1.268438, 2.6097574, -0.341319396);
const AGX_OKLAB_M1_INV_2: vec3<f32> = vec3<f32>(-0.00419608654, -0.703418614, 1.7076147);

// One channel of the curve: a piecewise algebraic sigmoid through the pivot
// (middle grey in, middle grey out), the toe below it and the shoulder above,
// giving the signal the engine shows (code / 255 at its default gamma), then
// the power DISPLAY_GAMMA back to display-linear.
fn agxCurve(u: f32) -> f32 {
  let t = AGX_SLOPE * (u - AGX_PIVOT_IN);
  let scale = select(AGX_SHOULDER_SCALE, AGX_TOE_SCALE, t < 0.0);
  let power = select(AGX_SHOULDER_POWER, AGX_TOE_POWER, t < 0.0);
  let v = AGX_PIVOT_OUT + t / pow(1.0 + pow(abs(t) / scale, power), 1.0 / power);
  return pow(max(v, 0.0), AGX_DISPLAY_GAMMA);
}

// Moves a colour with a negative channel toward its own luminance until that
// channel is zero, which keeps the hue where a plain clamp would turn it.
fn agxFitGamut(c: vec3<f32>) -> vec3<f32> {
  let lowest = min(c.x, min(c.y, c.z));
  if (lowest >= 0.0) {
    return c;
  }
  let luma = dot(AGX_LUMA, c);
  if (luma <= 0.0) {
    return vec3<f32>(0.0);
  }
  return vec3<f32>(luma) + (c - vec3<f32>(luma)) * (luma / (luma - lowest));
}

fn agxToOklab(c: vec3<f32>) -> vec3<f32> {
  let lms = vec3<f32>(dot(AGX_OKLAB_M1_0, c), dot(AGX_OKLAB_M1_1, c), dot(AGX_OKLAB_M1_2, c));
  let root = pow(max(lms, vec3<f32>(0.0)), vec3<f32>(1.0 / 3.0));
  return vec3<f32>(dot(AGX_OKLAB_M2_0, root), dot(AGX_OKLAB_M2_1, root), dot(AGX_OKLAB_M2_2, root));
}

fn agxFromOklab(lab: vec3<f32>) -> vec3<f32> {
  let root = vec3<f32>(dot(AGX_OKLAB_M2_INV_0, lab), dot(AGX_OKLAB_M2_INV_1, lab), dot(AGX_OKLAB_M2_INV_2, lab));
  let lms = root * root * root;
  return vec3<f32>(dot(AGX_OKLAB_M1_INV_0, lms), dot(AGX_OKLAB_M1_INV_1, lms), dot(AGX_OKLAB_M1_INV_2, lms));
}

fn agxTonemap(colorIn: vec3<f32>) -> vec3<f16> {
  // At or above AGX_SCENE_MAX a channel already puts every inset channel at
  // the top of the encoding: the clamp changes no finite result and makes an
  // infinite channel finite.
  let scene = min(max(colorIn, vec3<f32>(0.0)), vec3<f32>(AGX_SCENE_MAX));
  if (scene.x + scene.y + scene.z <= 0.0) {
    return vec3<f16>(0.0h);
  }
  let inset = vec3<f32>(dot(AGX_INSET_0, scene), dot(AGX_INSET_1, scene), dot(AGX_INSET_2, scene));
  let u = clamp(
    log2(max(inset, vec3<f32>(AGX_LOG_FLOOR))) * AGX_LOG_SCALE + vec3<f32>(AGX_LOG_OFFSET),
    vec3<f32>(0.0),
    vec3<f32>(1.0),
  );
  let curved = vec3<f32>(agxCurve(u.x), agxCurve(u.y), agxCurve(u.z));
  let outset = agxFitGamut(
    vec3<f32>(dot(AGX_OUTSET_0, curved), dot(AGX_OUTSET_1, curved), dot(AGX_OUTSET_2, curved)),
  );
  // In Oklab the result keeps its lightness and chroma and takes the scene
  // colour's hue (AGX_HUE_KEEP = 1); saturation and the highlight roll-off
  // scale the chroma.
  let lab = agxToOklab(outset);
  let sceneLab = agxToOklab(scene);
  let chroma = length(vec2<f32>(lab.y, lab.z));
  let ownHue = vec2<f32>(lab.y, lab.z) / max(chroma, AGX_CHROMA_FLOOR);
  let sceneHue = vec2<f32>(sceneLab.y, sceneLab.z)
    / max(length(vec2<f32>(sceneLab.y, sceneLab.z)), AGX_CHROMA_FLOOR);
  let hue = ownHue * (1.0 - AGX_HUE_KEEP) + sceneHue * AGX_HUE_KEEP;
  let rolloff = 1.0 - AGX_ROLLOFF * smoothstep(AGX_ROLLOFF_START, 1.0, lab.x);
  let ab = hue * (chroma * AGX_SATURATION * rolloff / max(length(hue), AGX_CHROMA_FLOOR));
  return vec3<f16>(clamp(
    agxFitGamut(agxFromOklab(vec3<f32>(lab.x, ab.x, ab.y))),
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
    mapped = agxTonemap(exposed32);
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

// AgX-style tone mapping: the approach of Troy Sobotka's AgX (an inset matrix,
// a log2 exposure encoding, a sigmoid, an outset matrix) with this engine's own
// numbers. Every constant below is printed by Tools/derive-agx-tone-mapper.mjs,
// which derives the matrices from the Rec. 709 primaries and the D65 white
// point in CIE 1976 u'v' and the curve's range and powers from criteria on
// the codes the engine shows through its display encode at the default gamma;
// the Oklab matrices are Bjorn Ottosson's. Scene-linear Rec. 709 in, display-linear
// [0, 1] out; the caller applies the display gamma.
const AGX_INSET_0: vec3<f32> = vec3<f32>(0.822240932, 0.118860097, 0.0588989708);
const AGX_INSET_1: vec3<f32> = vec3<f32>(0.0777541263, 0.841410694, 0.0808351796);
const AGX_INSET_2: vec3<f32> = vec3<f32>(0.0695826909, 0.103553162, 0.826864147);
const AGX_OUTSET_0: vec3<f32> = vec3<f32>(1.24962119, -0.148856796, -0.100764391);
const AGX_OUTSET_1: vec3<f32> = vec3<f32>(-0.10084623, 1.20161062, -0.100764391);
const AGX_OUTSET_2: vec3<f32> = vec3<f32>(-0.10084623, -0.148856796, 1.24970303);
const AGX_LUMA: vec3<f32> = vec3<f32>(0.212639006, 0.715168679, 0.0721923154);
const AGX_SCENE_MAX: f32 = 735.143753;
const AGX_LOG_FLOOR: f32 = 0.0000050772151;
const AGX_LOG_SCALE: f32 = 0.0434333168;
const AGX_LOG_OFFSET: f32 = 0.763884814;
const AGX_PIVOT_IN: f32 = 0.656433777;
const AGX_PIVOT_OUT: f32 = 0.458656447;
const AGX_SLOPE: f32 = 3.32711097;
const AGX_TOE_SCALE: f32 = 0.504147581;
const AGX_TOE_POWER: f32 = 1.3565;
const AGX_SHOULDER_SCALE: f32 = 0.546552144;
const AGX_SHOULDER_POWER: f32 = 4.2964;
const AGX_DISPLAY_GAMMA: f32 = 2.2;
const AGX_HUE_KEEP: f32 = 1.0;
const AGX_SATURATION: f32 = 1.0;
const AGX_ROLLOFF: f32 = 0.0;
const AGX_ROLLOFF_START: f32 = 0.85;
const AGX_CHROMA_FLOOR: f32 = 0.000001;
const AGX_OKLAB_M1_0: vec3<f32> = vec3<f32>(0.412221471, 0.536332536, 0.0514459929);
const AGX_OKLAB_M1_1: vec3<f32> = vec3<f32>(0.211903498, 0.680699545, 0.107396957);
const AGX_OKLAB_M1_2: vec3<f32> = vec3<f32>(0.0883024619, 0.281718838, 0.629978701);
const AGX_OKLAB_M2_0: vec3<f32> = vec3<f32>(0.210454255, 0.793617785, -0.0040720468);
const AGX_OKLAB_M2_1: vec3<f32> = vec3<f32>(1.9779985, -2.42859221, 0.45059371);
const AGX_OKLAB_M2_2: vec3<f32> = vec3<f32>(0.0259040371, 0.782771766, -0.808675766);
const AGX_OKLAB_M2_INV_0: vec3<f32> = vec3<f32>(0.999999998, 0.396337792, 0.215803758);
const AGX_OKLAB_M2_INV_1: vec3<f32> = vec3<f32>(1.00000001, -0.105561342, -0.0638541748);
const AGX_OKLAB_M2_INV_2: vec3<f32> = vec3<f32>(1.00000005, -0.0894841821, -1.29148554);
const AGX_OKLAB_M1_INV_0: vec3<f32> = vec3<f32>(4.07674166, -3.30771159, 0.230969929);
const AGX_OKLAB_M1_INV_1: vec3<f32> = vec3<f32>(-1.268438, 2.6097574, -0.341319396);
const AGX_OKLAB_M1_INV_2: vec3<f32> = vec3<f32>(-0.00419608654, -0.703418614, 1.7076147);

// One channel of the curve: a piecewise algebraic sigmoid through the pivot
// (middle grey in, middle grey out), the toe below it and the shoulder above,
// giving the signal the engine shows (code / 255 at its default gamma), then
// the power DISPLAY_GAMMA back to display-linear.
fn agxCurve(u: f32) -> f32 {
  let t = AGX_SLOPE * (u - AGX_PIVOT_IN);
  let scale = select(AGX_SHOULDER_SCALE, AGX_TOE_SCALE, t < 0.0);
  let power = select(AGX_SHOULDER_POWER, AGX_TOE_POWER, t < 0.0);
  let v = AGX_PIVOT_OUT + t / pow(1.0 + pow(abs(t) / scale, power), 1.0 / power);
  return pow(max(v, 0.0), AGX_DISPLAY_GAMMA);
}

// Moves a colour with a negative channel toward its own luminance until that
// channel is zero, which keeps the hue where a plain clamp would turn it.
fn agxFitGamut(c: vec3<f32>) -> vec3<f32> {
  let lowest = min(c.x, min(c.y, c.z));
  if (lowest >= 0.0) {
    return c;
  }
  let luma = dot(AGX_LUMA, c);
  if (luma <= 0.0) {
    return vec3<f32>(0.0);
  }
  return vec3<f32>(luma) + (c - vec3<f32>(luma)) * (luma / (luma - lowest));
}

fn agxToOklab(c: vec3<f32>) -> vec3<f32> {
  let lms = vec3<f32>(dot(AGX_OKLAB_M1_0, c), dot(AGX_OKLAB_M1_1, c), dot(AGX_OKLAB_M1_2, c));
  let root = pow(max(lms, vec3<f32>(0.0)), vec3<f32>(1.0 / 3.0));
  return vec3<f32>(dot(AGX_OKLAB_M2_0, root), dot(AGX_OKLAB_M2_1, root), dot(AGX_OKLAB_M2_2, root));
}

fn agxFromOklab(lab: vec3<f32>) -> vec3<f32> {
  let root = vec3<f32>(dot(AGX_OKLAB_M2_INV_0, lab), dot(AGX_OKLAB_M2_INV_1, lab), dot(AGX_OKLAB_M2_INV_2, lab));
  let lms = root * root * root;
  return vec3<f32>(dot(AGX_OKLAB_M1_INV_0, lms), dot(AGX_OKLAB_M1_INV_1, lms), dot(AGX_OKLAB_M1_INV_2, lms));
}

fn agxTonemap(colorIn: vec3<f32>) -> vec3<f32> {
  // At or above AGX_SCENE_MAX a channel already puts every inset channel at
  // the top of the encoding: the clamp changes no finite result and makes an
  // infinite channel finite.
  let scene = min(max(colorIn, vec3<f32>(0.0)), vec3<f32>(AGX_SCENE_MAX));
  if (scene.x + scene.y + scene.z <= 0.0) {
    return vec3<f32>(0.0);
  }
  let inset = vec3<f32>(dot(AGX_INSET_0, scene), dot(AGX_INSET_1, scene), dot(AGX_INSET_2, scene));
  let u = clamp(
    log2(max(inset, vec3<f32>(AGX_LOG_FLOOR))) * AGX_LOG_SCALE + vec3<f32>(AGX_LOG_OFFSET),
    vec3<f32>(0.0),
    vec3<f32>(1.0),
  );
  let curved = vec3<f32>(agxCurve(u.x), agxCurve(u.y), agxCurve(u.z));
  let outset = agxFitGamut(
    vec3<f32>(dot(AGX_OUTSET_0, curved), dot(AGX_OUTSET_1, curved), dot(AGX_OUTSET_2, curved)),
  );
  // In Oklab the result keeps its lightness and chroma and takes the scene
  // colour's hue (AGX_HUE_KEEP = 1); saturation and the highlight roll-off
  // scale the chroma.
  let lab = agxToOklab(outset);
  let sceneLab = agxToOklab(scene);
  let chroma = length(vec2<f32>(lab.y, lab.z));
  let ownHue = vec2<f32>(lab.y, lab.z) / max(chroma, AGX_CHROMA_FLOOR);
  let sceneHue = vec2<f32>(sceneLab.y, sceneLab.z)
    / max(length(vec2<f32>(sceneLab.y, sceneLab.z)), AGX_CHROMA_FLOOR);
  let hue = ownHue * (1.0 - AGX_HUE_KEEP) + sceneHue * AGX_HUE_KEEP;
  let rolloff = 1.0 - AGX_ROLLOFF * smoothstep(AGX_ROLLOFF_START, 1.0, lab.x);
  let ab = hue * (chroma * AGX_SATURATION * rolloff / max(length(hue), AGX_CHROMA_FLOOR));
  return clamp(
    agxFitGamut(agxFromOklab(vec3<f32>(lab.x, ab.x, ab.y))),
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
