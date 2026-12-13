/**
 * Tone mapping functions for HDR to LDR conversion
 * 
 * @chunk functions/csm_tonemapping
 */

// References:
//   - Erik Reinhard, Michael Stark, Peter Shirley and James Ferwerda,
//     "Photographic Tone Reproduction for Digital Images" (SIGGRAPH 2002) —
//     the c / (1 + c) operator.
//   - Krzysztof Narkowicz, "ACES Filmic Tone Mapping Curve" (2016) —
//     https://knarkowicz.wordpress.com/2016/01/06/aces-filmic-tone-mapping-curve/
//     The rational fit to the Academy Color Encoding System RRT and ODT whose
//     five constants appear below.
//   - John Hable, "Filmic Tonemapping Operators" (2010) — the Uncharted 2
//     curve. Ported from this project's own GLSL builtins, which carry the
//     same citations.

// Simple Reinhard tone mapping
fn csm_reinhardTonemap(color: vec3<f32>) -> vec3<f32> {
    return color / (color + vec3<f32>(1.0));
}

// ACES filmic tone mapping (approximation)
fn csm_acesTonemap(color: vec3<f32>) -> vec3<f32> {
    let a = 2.51;
    let b = 0.03;
    let c = 2.43;
    let d = 0.59;
    let e = 0.14;
    return clamp((color * (a * color + b)) / (color * (c * color + d) + e), vec3<f32>(0.0), vec3<f32>(1.0));
}

// Uncharted 2 tone mapping helper
fn csm_uncharted2Helper(x: vec3<f32>) -> vec3<f32> {
    let A = 0.15;
    let B = 0.50;
    let C = 0.10;
    let D = 0.20;
    let E = 0.02;
    let F = 0.30;
    return ((x * (A * x + C * B) + D * E) / (x * (A * x + B) + D * F)) - E / F;
}

fn csm_uncharted2Tonemap(color: vec3<f32>) -> vec3<f32> {
    let W = 11.2;
    let exposureBias = 2.0;
    let curr = csm_uncharted2Helper(exposureBias * color);
    let whiteScale = vec3<f32>(1.0) / csm_uncharted2Helper(vec3<f32>(W));
    return curr * whiteScale;
}

// AgX-style tone mapping: the approach of Troy Sobotka's AgX (an inset matrix,
// a log2 exposure encoding, a sigmoid, an outset matrix) with this engine's own
// numbers. Every constant below is printed by Tools/derive-agx-tone-mapper.mjs,
// which derives the matrices from the Rec. 709 primaries and the D65 white
// point in CIE 1976 u'v' and the curve's range and powers from criteria on
// the codes the engine shows through its display encode at the default gamma;
// the Oklab matrices are Bjorn Ottosson's. Scene-linear Rec. 709 in, display-linear
// [0, 1] out; the caller applies the display gamma.
const CSM_AGX_INSET_0: vec3<f32> = vec3<f32>(0.822240932, 0.118860097, 0.0588989708);
const CSM_AGX_INSET_1: vec3<f32> = vec3<f32>(0.0777541263, 0.841410694, 0.0808351796);
const CSM_AGX_INSET_2: vec3<f32> = vec3<f32>(0.0695826909, 0.103553162, 0.826864147);
const CSM_AGX_OUTSET_0: vec3<f32> = vec3<f32>(1.24962119, -0.148856796, -0.100764391);
const CSM_AGX_OUTSET_1: vec3<f32> = vec3<f32>(-0.10084623, 1.20161062, -0.100764391);
const CSM_AGX_OUTSET_2: vec3<f32> = vec3<f32>(-0.10084623, -0.148856796, 1.24970303);
const CSM_AGX_LUMA: vec3<f32> = vec3<f32>(0.212639006, 0.715168679, 0.0721923154);
const CSM_AGX_SCENE_MAX: f32 = 735.143753;
const CSM_AGX_LOG_FLOOR: f32 = 0.0000050772151;
const CSM_AGX_LOG_SCALE: f32 = 0.0434333168;
const CSM_AGX_LOG_OFFSET: f32 = 0.763884814;
const CSM_AGX_PIVOT_IN: f32 = 0.656433777;
const CSM_AGX_PIVOT_OUT: f32 = 0.458656447;
const CSM_AGX_SLOPE: f32 = 3.32711097;
const CSM_AGX_TOE_SCALE: f32 = 0.504147581;
const CSM_AGX_TOE_POWER: f32 = 1.3565;
const CSM_AGX_SHOULDER_SCALE: f32 = 0.546552144;
const CSM_AGX_SHOULDER_POWER: f32 = 4.2964;
const CSM_AGX_DISPLAY_GAMMA: f32 = 2.2;
const CSM_AGX_HUE_KEEP: f32 = 1.0;
const CSM_AGX_SATURATION: f32 = 1.0;
const CSM_AGX_ROLLOFF: f32 = 0.0;
const CSM_AGX_ROLLOFF_START: f32 = 0.85;
const CSM_AGX_CHROMA_FLOOR: f32 = 0.000001;
const CSM_AGX_OKLAB_M1_0: vec3<f32> = vec3<f32>(0.412221471, 0.536332536, 0.0514459929);
const CSM_AGX_OKLAB_M1_1: vec3<f32> = vec3<f32>(0.211903498, 0.680699545, 0.107396957);
const CSM_AGX_OKLAB_M1_2: vec3<f32> = vec3<f32>(0.0883024619, 0.281718838, 0.629978701);
const CSM_AGX_OKLAB_M2_0: vec3<f32> = vec3<f32>(0.210454255, 0.793617785, -0.0040720468);
const CSM_AGX_OKLAB_M2_1: vec3<f32> = vec3<f32>(1.9779985, -2.42859221, 0.45059371);
const CSM_AGX_OKLAB_M2_2: vec3<f32> = vec3<f32>(0.0259040371, 0.782771766, -0.808675766);
const CSM_AGX_OKLAB_M2_INV_0: vec3<f32> = vec3<f32>(0.999999998, 0.396337792, 0.215803758);
const CSM_AGX_OKLAB_M2_INV_1: vec3<f32> = vec3<f32>(1.00000001, -0.105561342, -0.0638541748);
const CSM_AGX_OKLAB_M2_INV_2: vec3<f32> = vec3<f32>(1.00000005, -0.0894841821, -1.29148554);
const CSM_AGX_OKLAB_M1_INV_0: vec3<f32> = vec3<f32>(4.07674166, -3.30771159, 0.230969929);
const CSM_AGX_OKLAB_M1_INV_1: vec3<f32> = vec3<f32>(-1.268438, 2.6097574, -0.341319396);
const CSM_AGX_OKLAB_M1_INV_2: vec3<f32> = vec3<f32>(-0.00419608654, -0.703418614, 1.7076147);

// One channel of the curve: a piecewise algebraic sigmoid through the pivot
// (middle grey in, middle grey out), the toe below it and the shoulder above,
// giving the signal the engine shows (code / 255 at its default gamma), then
// the power DISPLAY_GAMMA back to display-linear.
fn csm_agxCurve(u: f32) -> f32 {
    let t = CSM_AGX_SLOPE * (u - CSM_AGX_PIVOT_IN);
    let scale = select(CSM_AGX_SHOULDER_SCALE, CSM_AGX_TOE_SCALE, t < 0.0);
    let power = select(CSM_AGX_SHOULDER_POWER, CSM_AGX_TOE_POWER, t < 0.0);
    let v = CSM_AGX_PIVOT_OUT + t / pow(1.0 + pow(abs(t) / scale, power), 1.0 / power);
    return pow(max(v, 0.0), CSM_AGX_DISPLAY_GAMMA);
}

// Moves a colour with a negative channel toward its own luminance until that
// channel is zero, which keeps the hue where a plain clamp would turn it.
fn csm_agxFitGamut(c: vec3<f32>) -> vec3<f32> {
    let lowest = min(c.x, min(c.y, c.z));
    if (lowest >= 0.0) {
        return c;
    }
    let luma = dot(CSM_AGX_LUMA, c);
    if (luma <= 0.0) {
        return vec3<f32>(0.0);
    }
    return vec3<f32>(luma) + (c - vec3<f32>(luma)) * (luma / (luma - lowest));
}

fn csm_agxToOklab(c: vec3<f32>) -> vec3<f32> {
    let lms = vec3<f32>(dot(CSM_AGX_OKLAB_M1_0, c), dot(CSM_AGX_OKLAB_M1_1, c), dot(CSM_AGX_OKLAB_M1_2, c));
    let root = pow(max(lms, vec3<f32>(0.0)), vec3<f32>(1.0 / 3.0));
    return vec3<f32>(dot(CSM_AGX_OKLAB_M2_0, root), dot(CSM_AGX_OKLAB_M2_1, root), dot(CSM_AGX_OKLAB_M2_2, root));
}

fn csm_agxFromOklab(lab: vec3<f32>) -> vec3<f32> {
    let root = vec3<f32>(dot(CSM_AGX_OKLAB_M2_INV_0, lab), dot(CSM_AGX_OKLAB_M2_INV_1, lab), dot(CSM_AGX_OKLAB_M2_INV_2, lab));
    let lms = root * root * root;
    return vec3<f32>(dot(CSM_AGX_OKLAB_M1_INV_0, lms), dot(CSM_AGX_OKLAB_M1_INV_1, lms), dot(CSM_AGX_OKLAB_M1_INV_2, lms));
}

fn csm_agxTonemap(colorIn: vec3<f32>) -> vec3<f32> {
    // At or above CSM_AGX_SCENE_MAX a channel already puts every inset channel at
    // the top of the encoding: the clamp changes no finite result and makes an
    // infinite channel finite.
    let scene = min(max(colorIn, vec3<f32>(0.0)), vec3<f32>(CSM_AGX_SCENE_MAX));
    if (scene.x + scene.y + scene.z <= 0.0) {
        return vec3<f32>(0.0);
    }
    let inset = vec3<f32>(dot(CSM_AGX_INSET_0, scene), dot(CSM_AGX_INSET_1, scene), dot(CSM_AGX_INSET_2, scene));
    let u = clamp(
        log2(max(inset, vec3<f32>(CSM_AGX_LOG_FLOOR))) * CSM_AGX_LOG_SCALE + vec3<f32>(CSM_AGX_LOG_OFFSET),
        vec3<f32>(0.0),
        vec3<f32>(1.0),
    );
    let curved = vec3<f32>(csm_agxCurve(u.x), csm_agxCurve(u.y), csm_agxCurve(u.z));
    let outset = csm_agxFitGamut(
        vec3<f32>(dot(CSM_AGX_OUTSET_0, curved), dot(CSM_AGX_OUTSET_1, curved), dot(CSM_AGX_OUTSET_2, curved)),
    );
    // In Oklab the result keeps its lightness and chroma and takes the scene
    // colour's hue (CSM_AGX_HUE_KEEP = 1); saturation and the highlight
    // roll-off scale the chroma.
    let lab = csm_agxToOklab(outset);
    let sceneLab = csm_agxToOklab(scene);
    let chroma = length(vec2<f32>(lab.y, lab.z));
    let ownHue = vec2<f32>(lab.y, lab.z) / max(chroma, CSM_AGX_CHROMA_FLOOR);
    let sceneHue = vec2<f32>(sceneLab.y, sceneLab.z)
        / max(length(vec2<f32>(sceneLab.y, sceneLab.z)), CSM_AGX_CHROMA_FLOOR);
    let hue = ownHue * (1.0 - CSM_AGX_HUE_KEEP) + sceneHue * CSM_AGX_HUE_KEEP;
    let rolloff = 1.0 - CSM_AGX_ROLLOFF * smoothstep(CSM_AGX_ROLLOFF_START, 1.0, lab.x);
    let ab = hue * (chroma * CSM_AGX_SATURATION * rolloff / max(length(hue), CSM_AGX_CHROMA_FLOOR));
    return clamp(
        csm_agxFitGamut(csm_agxFromOklab(vec3<f32>(lab.x, ab.x, ab.y))),
        vec3<f32>(0.0),
        vec3<f32>(1.0),
    );
}
