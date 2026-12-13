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

// AgX tone mapping with [5/6] Pade rational sigmoid and Oklab highlight gamut compression
fn csm_agxPade56Channel(x: f32) -> f32 {
    let xc = clamp(x, 0.0, 1.0);
    let z = (xc - 0.5) * 6.0;
    let z2 = z * z;
    let num = z * (1.0 + z2 * (0.12121212 + z2 * 0.002020202));
    let den = 1.0 + z2 * (0.45454545 + z2 * (0.02020202 + z2 * 0.0000962001));
    return clamp(0.5 + (num / den) * 0.50249617, 0.0, 1.0);
}

fn csm_agxTonemap(colorIn: vec3<f32>) -> vec3<f32> {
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
    let s = vec3<f32>(csm_agxPade56Channel(ev.x), csm_agxPade56Channel(ev.y), csm_agxPade56Channel(ev.z));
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
