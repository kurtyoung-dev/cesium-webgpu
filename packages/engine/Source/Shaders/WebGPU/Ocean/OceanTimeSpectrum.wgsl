// OceanTimeSpectrum.wgsl — per-frame time evolution of the ocean spectrum.
// Reads the static h0(k)/conj(h0(-k)) packing and produces the two complex
// fields that the inverse FFT turns into real spatial displacement:
//
//   h(k,t) = h0(k) e^{-iwt} + conj(h0(-k)) e^{+iwt}   (Hermitian, downwind +k)
//   Dy(k)  = h                                        (vertical height)
//   Dx(k)  = -i kx/|k| * h                            (horizontal choppiness)
//   Dz(k)  = -i kz/|k| * h
//
// Two-for-one packing — both the Dy and Dx spectra are Hermitian, so each
// inverse-transforms to a real field: output0 = Dy + i*Dx (IFFT gives re=Dy,
// im=Dx) and output1 = Dz. Dispersion is w = sqrt(g|k| tanh(|k| h)) when a
// seabed depth h is set in params._pad1 (finite depth), and the deep-water
// w = sqrt(g|k|) when it is 0. The wave clock `time` is advanced upstream from
// the scene clock (one nominal frame per update when a frame carries no time),
// so a paused scene clock holds the sea still.
//
// Reference: Jerry Tessendorf, "Simulating Ocean Water" (SIGGRAPH course
// notes) for the equations, implemented from the published math; the
// time-dependent-spectrum packing follows gasgiant/FFT-Ocean (MIT) and
// Popov72/OceanDemo (MIT, WGSL), see the Third-Party section of LICENSE.md.

struct TimeParams {
  size: u32,
  _pad0: u32,
  patchLength: f32,
  gravity: f32,
  time: f32,
  _pad1: f32,
  cascadeLength0: f32,
  cascadeLength1: f32,
  cascadeLength2: f32,
  firstLayer: u32,
  _pad3: f32,
  _pad4: f32,
};

@group(0) @binding(0) var H0: texture_2d_array<f32>; // (h0.xy, conj(h0(-k)).zw)
@group(0) @binding(1) var OutputDyDx: texture_storage_2d_array<rg32float, write>;
@group(0) @binding(2) var OutputDz: texture_storage_2d_array<rg32float, write>;
@group(0) @binding(3) var<uniform> params: TimeParams;

const PI: f32 = 3.14159265358979323846;

fn cascadeLengthAt(layer: i32) -> f32 {
  let l0 = select(params.cascadeLength0, params.patchLength, params.cascadeLength0 <= 0.0);
  if (layer == 0) {
    return max(l0, 1.0e-3);
  }
  if (layer == 1) {
    let l1 = select(params.cascadeLength1, 42.0, params.cascadeLength1 <= 0.0);
    return max(l1, 1.0e-3);
  }
  let l2 = select(params.cascadeLength2, 7.0, params.cascadeLength2 <= 0.0);
  return max(l2, 1.0e-3);
}

fn cmul(a: vec2<f32>, b: vec2<f32>) -> vec2<f32> {
  return vec2<f32>(a.x * b.x - a.y * b.y, a.x * b.y + a.y * b.x);
}

// Positive-exponent spatial IDFT sum_k H(k) exp(+i k.x) requires exp(-i w t)
// on h0(k) so phase k.x - w*t propagates downwind along +k.
fn evolveMode(
  h0: vec2<f32>,
  h0MinusConj: vec2<f32>,
  w: f32,
  time: f32,
) -> vec2<f32> {
  let twoPi = 2.0 * PI;
  let rawPhase = w * time;
  let phase = rawPhase - floor(rawPhase / twoPi) * twoPi;
  let ep = vec2<f32>(cos(phase), -sin(phase));  // e^{-iwt}
  let em = vec2<f32>(cos(phase), sin(phase));   // e^{+iwt}
  return cmul(h0, ep) + cmul(h0MinusConj, em);
}

@compute @workgroup_size(8, 8, 1)
fn evolve(@builtin(global_invocation_id) id: vec3<u32>) {
  let N = params.size;
  let cascadeLimit = select(params._pad0, 1u, params._pad0 == 0u);
  if (id.x >= N || id.y >= N || id.z >= cascadeLimit) {
    return;
  }
  let layer = i32(params.firstLayer + id.z);
  let coord = vec2<i32>(i32(id.x), i32(id.y));
  let half = i32(N) / 2;
  let mx = i32(id.x) - half;
  let mz = i32(id.y) - half;
  let dk = 2.0 * PI / cascadeLengthAt(layer);
  let k = vec2<f32>(f32(mx) * dk, f32(mz) * dk);
  let kLen = length(k);

  let packed = textureLoad(H0, coord, layer, 0);
  let h0 = packed.xy;
  let h0MinusConj = packed.zw;

  let depth = params._pad1;
  let dispersionTanh = select(1.0, tanh(min(kLen * depth, 20.0)), depth > 0.0);
  let wIntrinsic = sqrt(max(params.gravity, 0.0) * kLen * dispersionTanh);
  // Anchor ocean/tidal current Doppler shift (m/s carried in _pad3 / _pad4).
  let w = max(wIntrinsic + k.x * params._pad3 + k.y * params._pad4, 0.05);

  // h(k,t) — Hermitian complex height spectrum.
  let h = evolveMode(h0, h0MinusConj, w, params.time);

  // Horizontal displacement spectra: -i * k_/|k| * h.
  var kxN = 0.0;
  var kzN = 0.0;
  if (kLen > 1e-6) {
    kxN = k.x / kLen;
    kzN = k.y / kLen;
  }
  let dx = cmul(vec2<f32>(0.0, -kxN), h);
  let dz = cmul(vec2<f32>(0.0, -kzN), h);

  // Pack Dy + i*Dx into one complex field (both IFFT to real).
  let g1 = h + cmul(vec2<f32>(0.0, 1.0), dx);

  textureStore(OutputDyDx, coord, layer, vec4<f32>(g1, 0.0, 0.0));
  textureStore(OutputDz, coord, layer, vec4<f32>(dz, 0.0, 0.0));
}
