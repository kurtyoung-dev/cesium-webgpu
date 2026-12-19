// OceanInitialSpectrum.wgsl — initial wave-height spectrum h0(k) for the FFT
// spectral ocean. Computed once, or when the spectrum parameters change, never
// per frame. Output rgba32float packs the complex h0(k) in .xy and the complex
// conjugate partner conj(h0(-k)) in .zw, so the per-frame time-evolution pass
// (OceanTimeSpectrum.wgsl) can build the Hermitian
// h(k,t) = h0(k)e^{iwt} + conj(h0(-k))e^{-iwt} from a single texel fetch.
//
// h0(-k) is the .xy half of the texel at the mirrored frequency index, so the
// two texels of a pair read the same gaussian and the field is Hermitian (its
// inverse transform is real). The row and column at texel 0 are the k = -N/2
// edge, which has no +N/2 partner in the grid; they are left empty rather than
// paired with themselves, which would break the symmetry.
//
// Gaussian noise is uploaded deterministically from the CPU by Box-Muller, so
// results are reproducible across contexts. Only the .xy pair of each texel is
// read; .zw is generated and uploaded but unused.
//
// The seabed depth in metres rides in the otherwise unused params._pad1 slot;
// when it is positive the spectrum is attenuated by the TMA finite-depth
// factor (Bouws et al. 1985).
//
// Reference: Jerry Tessendorf, "Simulating Ocean Water" (SIGGRAPH course notes
// 1999-2004) — the Phillips spectrum, implemented from the published math with
// no code copied.

struct InitParams {
  size: u32,        // N
  _pad0: u32,       // cascadeCount (default 3; 0 treated as 1)
  patchLength: f32, // L0 (meters)
  gravity: f32,     // g
  windX: f32,       // wind direction (unit) * used for alignment
  windZ: f32,
  windSpeed: f32,   // U (m/s)
  amplitude: f32,   // A (spectral scale)
  smallWave: f32,   // capillary cutoff scale l (meters)
  dirDamp: f32,     // damping of waves moving against the wind [0,1]
  _pad1: f32,       // seabed depth in meters (<= 0 means deep water)
  spectrumModel: u32, // 0u = Phillips, 1u = JONSWAP+TMA, 2u = Hasselmann (1980) s(w) + TMA
  cascadeLength0: f32,
  cascadeLength1: f32,
  cascadeLength2: f32,
  jonswapGamma: f32,
  jonswapFetchMeters: f32,
  directionalSpreadExponent: f32,
  _pad2: f32, // standingWaveRatio [0, 1]
  _pad3: f32, // youngSeaGain
};

@group(0) @binding(0) var Noise: texture_2d_array<f32>; // rgba32float, .xy used
@group(0) @binding(1) var H0: texture_storage_2d_array<rgba32float, write>;
@group(0) @binding(2) var<uniform> params: InitParams;

const PI: f32 = 3.14159265358979323846;

fn cascadeLengthAt(layer: i32) -> f32 {
  let l0 = select(params.cascadeLength0, params.patchLength, params.cascadeLength0 <= 0.0);
  let l1 = select(params.cascadeLength1, 42.0, params.cascadeLength1 <= 0.0);
  let l2 = select(params.cascadeLength2, 7.0, params.cascadeLength2 <= 0.0);
  let chosen = select(select(l2, l1, layer == 1), l0, layer == 0);
  return max(chosen, 1.0e-3);
}

fn smoothBandStep(x: f32, edge0: f32, edge1: f32) -> f32 {
  let span = max(edge1 - edge0, 1.0e-5);
  let t = clamp((x - edge0) / span, 0.0, 1.0);
  return t * t * (3.0 - 2.0 * t);
}

// Smooth wavenumber partition of unity across the three [250, 42, 7] m cascades.
// The ~5.95x geometric ratio places each child cascade's 6*dk well inside the
// parent cascade's alias-free band (~36*dk_parent < 0.3*k_Nyquist), avoiding the
// spectral gap that a {250, 17, 5} m jump (14.7x) opens between 250 m and 17 m.
fn cascadeBandWindow(kLen: f32, layer: i32, cascadeCount: i32) -> f32 {
  let l0 = cascadeLengthAt(0);
  let dk0 = 2.0 * PI / l0;
  if (cascadeCount <= 1) {
    return 1.0 - smoothBandStep(kLen, 0.72 * 0.5 * f32(params.size) * dk0, 0.96 * 0.5 * f32(params.size) * dk0);
  }
  let l1 = cascadeLengthAt(1);
  let l2 = cascadeLengthAt(2);
  let dk1 = 2.0 * PI / l1;
  let dk2 = 2.0 * PI / l2;
  let kLo01 = 2.0 * dk1;
  let kHi01 = max(4.5 * dk1, kLo01 * 1.35);
  let kLo12 = 2.0 * dk2;
  let kHi12 = max(4.5 * dk2, kLo12 * 1.35);
  let t01 = smoothBandStep(kLen, kLo01, kHi01);
  let t12 = smoothBandStep(kLen, kLo12, kHi12);
  if (layer == 0) {
    return 1.0 - t01;
  }
  if (layer == 1) {
    return t01 * (1.0 - t12);
  }
  let nyq2 = 0.5 * f32(params.size) * dk2;
  let hiFade = 1.0 - smoothBandStep(kLen, 0.72 * nyq2, 0.96 * nyq2);
  return t12 * hiFade;
}

// Bouws et al. (1985) TMA finite-depth self-similarity attenuation factor.
fn evaluateTmaFactor(omega: f32, gravity: f32, depth: f32) -> f32 {
  if (depth <= 0.0) {
    return 1.0;
  }
  let omegaH = omega * sqrt(depth / max(gravity, 1.0e-4));
  let dOmega = 2.0 - omegaH;
  let phiMid = select(1.0, 1.0 - 0.5 * dOmega * dOmega, omegaH < 2.0);
  let phiTma = select(phiMid, 0.5 * omegaH * omegaH, omegaH <= 1.0);
  return clamp(phiTma, 0.02, 1.0);
}

// Hasselmann et al. (1973) fetch-limited JONSWAP spectrum with Bouws TMA
// finite-depth attenuation and Mitsuyasu cosine-power directional spreading.
fn jonswapTma(k: vec2<f32>, layer: i32, lengthM: f32, cascadeCount: i32) -> f32 {
  let kLen = length(k);
  let g = params.gravity;
  let u10 = params.windSpeed;
  if (kLen < 1.0e-6 || u10 <= 1.0e-4 || g <= 1.0e-4) {
    return 0.0;
  }
  let wVec = vec2<f32>(params.windX, params.windZ);
  let wLen = length(wVec);
  if (wLen <= 1.0e-6) {
    return 0.0;
  }
  let bandWeight = cascadeBandWindow(kLen, layer, cascadeCount);
  if (bandWeight <= 1.0e-6) {
    return 0.0;
  }

  let fetchM = max(
    select(params.jonswapFetchMeters, 120000.0, params.jonswapFetchMeters <= 0.0),
    1000.0
  );
  let gamma = max(
    select(params.jonswapGamma, 3.3, params.jonswapGamma <= 0.0),
    1.0
  );
  let spreadExp = max(
    select(params.directionalSpreadExponent, 8.0, params.directionalSpreadExponent <= 0.0),
    1.0
  );

  let xi = g * fetchM / max(u10 * u10, 1.0e-2);
  let omegaP = clamp(22.0 * (g / max(u10, 0.5)) * pow(xi, -0.33), 0.2, 6.0);
  let alphaJ = 0.076 * pow(xi, -0.22);

  let omega = sqrt(g * kLen);
  let dOmegaDk = 0.5 * g / max(omega, 1.0e-4);
  let ratio = omegaP / max(omega, 1.0e-3);
  let r2 = ratio * ratio;
  let r4 = r2 * r2;
  let omega2 = omega * omega;
  let omega5 = omega2 * omega2 * omega;
  let sPm = (alphaJ * g * g / max(omega5, 1.0e-6)) * exp(-1.25 * r4);

  let sigma = select(0.09, 0.07, omega <= omegaP);
  let dW = (omega - omegaP) / max(sigma * omegaP, 1.0e-4);
  let peakEnhance = pow(gamma, exp(-0.5 * dW * dW));

  let tma = evaluateTmaFactor(omega, g, params._pad1);

  let kHat = k / kLen;
  let wHat = wVec / wLen;
  let kDotW = dot(kHat, wHat);
  let halfCos = sqrt(max(0.5 * (1.0 + kDotW), 0.0));
  let upwindLeak = select(1.0, params.dirDamp * 0.08, kDotW < 0.0);
  let cP = g / max(omegaP, 1.0e-3);
  let waveAgeRatio = u10 / max(cP, 1.0e-3);
  // Hasselmann (1980) directional spreading: coherent primary swells near omegaP
  // broadening into crisp multi-directional 3D cross-chop facets at high omega
  // without parallel horizontal banding (JONSWAP spectrumModel==1 stays exact).
  let sMax = select(5.4, 7.6, omega >= omegaP);
  let muSpread = select(3.85, -2.55 - 1.45 * (waveAgeRatio - 1.17), omega >= omegaP);
  let youngGain = max(select(1.0, params._pad3, params._pad3 > 0.0), 0.1);
  let sHasselmann = clamp(
    sMax * pow(clamp(omega / max(omegaP, 1.0e-3), 0.1, 8.0), muSpread) * youngGain,
    0.45,
    24.0
  );
  let activeSpreadExp = select(spreadExp, 2.0 * sHasselmann, i32(params.spectrumModel) == 2);
  let dirNorm = 0.5 * sqrt((activeSpreadExp + 1.0) / (2.0 * PI));
  let dirSpread = dirNorm * pow(max(halfCos, 1.0e-4), activeSpreadExp) * upwindLeak;
  let halfCosRefl = sqrt(max(0.5 * (1.0 - kDotW), 0.0));
  let upwindLeakRefl = select(1.0, params.dirDamp * 0.08, -kDotW < 0.0);
  let dirSpreadRefl = dirNorm * pow(max(halfCosRefl, 1.0e-4), activeSpreadExp) * upwindLeakRefl;
  let standRatio = select(0.0, clamp(params._pad2, 0.0, 1.0), params._pad2 > 0.0);
  let totalDirSpread = dirSpread + standRatio * dirSpreadRefl;

  let lCap = 0.02 * max(params.smallWave, 0.1);
  let capillary = exp(-kLen * kLen * lCap * lCap);
  let dk = 2.0 * PI / max(lengthM, 1.0e-3);
  let ampScale = 0.20 * max(params.amplitude, 0.0);

  let s2d = sPm * peakEnhance * tma * (dOmegaDk / kLen) * totalDirSpread * capillary;
  return s2d * (dk * dk) * ampScale * bandWeight;
}

fn phillips(k: vec2<f32>) -> f32 {
  let kLen = length(k);
  if (kLen < 1e-6 || params.windSpeed <= 1.0e-4 || params.gravity <= 1.0e-4) {
    return 0.0;
  }
  let wVec = vec2<f32>(params.windX, params.windZ);
  let wLen = length(wVec);
  if (wLen <= 1.0e-6) {
    return 0.0;
  }
  let kLen2 = kLen * kLen;
  let kLen4 = kLen2 * kLen2;
  let L = params.windSpeed * params.windSpeed / params.gravity;
  let kHat = k / kLen;
  let wHat = wVec / wLen;
  let kDotW = dot(kHat, wHat);
  // Damp waves travelling against the wind.
  let upwindDamp = select(1.0, params.dirDamp, kDotW < 0.0);
  let dirFactor = kDotW * kDotW * upwindDamp;
  let l = params.smallWave;
  let dk = 2.0 * PI / max(params.patchLength, 1.0e-3);
  // Scale continuous spectral density P(k) by the discrete wavenumber cell area dk^2
  // (calibrated so canonical patchLength = 250 m, U = 12 m/s, A = 4 yields ~2.5 m Hs).
  let pBase =
    params.amplitude *
    exp(-1.0 / (kLen2 * L * L)) /
    kLen4 *
    dirFactor *
    (dk * dk) *
    0.00026 *
    exp(-kLen2 * l * l);
  // TMA finite-depth attenuation (Kitaigorodskii / Bouws et al. 1985) when depth > 0.
  let depth = params._pad1;
  if (depth <= 0.0) {
    return pBase;
  }
  let omega = sqrt(params.gravity * kLen);
  let omegaH = omega * sqrt(depth / max(params.gravity, 1.0e-4));
  let dOmega = 2.0 - omegaH;
  let phiMid = select(1.0, 1.0 - 0.5 * dOmega * dOmega, omegaH < 2.0);
  let phiTma = select(phiMid, 0.5 * omegaH * omegaH, omegaH <= 1.0);
  return pBase * clamp(phiTma, 0.02, 1.0);
}

fn phillipsForCascade(k: vec2<f32>, layer: i32, lengthM: f32, cascadeCount: i32) -> f32 {
  let baseL = max(params.patchLength, 1.0e-3);
  let scaleRatio = baseL / max(lengthM, 1.0e-3);
  let p = phillips(k) * (scaleRatio * scaleRatio);
  return p * cascadeBandWindow(length(k), layer, cascadeCount);
}

fn evaluateSpectrumMode(
  k: vec2<f32>,
  layer: i32,
  lengthM: f32,
  cascadeCount: i32,
) -> f32 {
  if (i32(params.spectrumModel) == 1) {
    return jonswapTma(k, layer, lengthM, cascadeCount);
  }
  if (i32(params.spectrumModel) == 2) {
    return jonswapTma(k, layer, lengthM, cascadeCount);
  }
  return phillipsForCascade(k, layer, lengthM, cascadeCount);
}

@compute @workgroup_size(8, 8, 1)
fn initialSpectrum(@builtin(global_invocation_id) id: vec3<u32>) {
  let N = params.size;
  let cascadeLimit = select(params._pad0, 1u, params._pad0 == 0u);
  if (id.x >= N || id.y >= N || id.z >= cascadeLimit) {
    return;
  }
  let layer = i32(id.z);
  let coord = vec2<i32>(i32(id.x), i32(id.y));
  // Unpaired k = -N/2 row and column: no partner exists, so no pair is formed.
  if (id.x == 0u || id.y == 0u) {
    textureStore(H0, coord, layer, vec4<f32>(0.0, 0.0, 0.0, 0.0));
    return;
  }
  let half = i32(N) / 2;
  // texel n -> frequency index m (negative freqs at n > N/2)
  let mx = i32(id.x) - half;
  let mz = i32(id.y) - half;
  let lengthM = cascadeLengthAt(layer);
  let dk = 2.0 * PI / lengthM;
  let k = vec2<f32>(f32(mx) * dk, f32(mz) * dk);
  // Suppress square-corner modes outside the inscribed radial Nyquist circle so
  // diagonal wave propagation carries the same cutoff bandwidth as axis-aligned waves.
  let nyqLayer = 0.5 * f32(N) * dk;
  if (length(k) > nyqLayer) {
    textureStore(H0, coord, layer, vec4<f32>(0.0, 0.0, 0.0, 0.0));
    return;
  }

  let noise = textureLoad(Noise, coord, layer, 0);
  let mirrorCoord = vec2<i32>(i32((N - id.x) % N), i32((N - id.y) % N));
  let noiseMinus = textureLoad(Noise, mirrorCoord, layer, 0);
  let invSqrt2 = 0.70710678118;

  // h0(k) from the first gaussian pair.
  let cCount = i32(cascadeLimit);
  let sPlus = evaluateSpectrumMode(k, layer, lengthM, cCount);
  let h0 = invSqrt2 * noise.xy * sqrt(max(sPlus, 0.0));
  // conj(h0(-k)): spectrum at -k, mirrored frequency coordinate, conjugated.
  let sMinus = evaluateSpectrumMode(-k, layer, lengthM, cCount);
  let hm = invSqrt2 * noiseMinus.xy * sqrt(max(sMinus, 0.0));
  let h0MinusConj = vec2<f32>(hm.x, -hm.y);

  textureStore(
    H0,
    coord,
    layer,
    vec4<f32>(h0.x, h0.y, h0MinusConj.x, h0MinusConj.y),
  );
}
