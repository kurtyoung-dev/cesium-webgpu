// OceanMerge.wgsl — reassemble the inverse-FFT fields into a filterable
// displacement + foam map for the ocean surface.
//
// The FFT inputs store the spectrum centered (frequency index m = n - N/2), so
// the inverse transform output carries an fftshift factor, corrected here with
// the standard (-1)^(x+y) sign flip. fieldDyDx packs re=Dy (height) and im=Dx
// (x displacement); fieldDz packs re=Dz. The filterable rgba16float output is
// (lambda*Dx, Dy, lambda*Dz, foam), where foam comes from the Jacobian of the
// horizontal displacement — wave folding, J below threshold — evaluated by
// finite difference.
//
// Reference: fftshift correction from Jerry Tessendorf, "Simulating Ocean
// Water" (SIGGRAPH course notes); turbulence detection follows
// gasgiant/FFT-Ocean (MIT), see the Third-Party section of LICENSE.md.

struct MergeParams {
  size: u32,
  _pad0: u32,
  patchLength: f32,
  choppiness: f32,        // lambda
  heightScale: f32,       // overall displacement gain
  foamThreshold: f32,
  foamScale: f32,
  _pad1: f32,             // cascadeCount (0 treated as 1)
  cascadeLength0: f32,
  cascadeLength1: f32,
  cascadeLength2: f32,
  firstLayer: u32,
};

@group(0) @binding(0) var FieldDyDx: texture_2d_array<f32>;
@group(0) @binding(1) var FieldDz: texture_2d_array<f32>;
@group(0) @binding(2) var Output: texture_storage_2d_array<rgba16float, write>;
@group(0) @binding(3) var<uniform> params: MergeParams;
@group(0) @binding(4) var SlopeOutput: texture_storage_2d_array<rgba16float, write>;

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

fn signAt(x: i32, y: i32) -> f32 {
  // (-1)^(x+y) fftshift correction.
  return select(-1.0, 1.0, ((x + y) & 1) == 0);
}

// Normalization for the unnormalized inverse FFT: the discrete spectrum h0(k)
// already carries the wavenumber cell area dk = 2*pi/L, so the unscaled 2D IDFT
// sum yields physical meter displacements directly under params.heightScale.
fn dispNorm() -> f32 {
  return params.heightScale;
}

// Sample (Dy, Dx, Dz) at wrapped texel (x, y) with fftshift sign & gain applied.
fn sampleField(x: i32, y: i32, layer: i32, N: i32) -> vec3<f32> {
  let xw = ((x % N) + N) % N;
  let yw = ((y % N) + N) % N;
  let s = signAt(xw, yw) * dispNorm();
  let dyDx = textureLoad(FieldDyDx, vec2<i32>(xw, yw), layer, 0).xy * s;
  let dz = textureLoad(FieldDz, vec2<i32>(xw, yw), layer, 0).x * s;
  return vec3<f32>(dyDx.x, dyDx.y, dz);
}

// Analytical 2D Gerstner surface Jacobian det(I - lambda * grad(D)), whitecap foam,
// displaced surface slopes d(dy)/dx' and d(dy)/dz', and LEAN slope-squared moment.
fn assembleSlopeAndJacobian(
  dDydx: f32,
  dDydz: f32,
  dDxdx: f32,
  dDzdz: f32,
  dDxdz: f32,
  dDzdx: f32,
  lambda: f32,
  foamThreshold: f32,
  foamScale: f32,
) -> vec4<f32> {
  let jxx = 1.0 - lambda * dDxdx;
  let jzz = 1.0 - lambda * dDzdz;
  let jxz = -lambda * dDxdz;
  let jzx = -lambda * dDzdx;
  let jacobian = jxx * jzz - jxz * jzx;
  let foam = clamp((foamThreshold - jacobian) * foamScale, 0.0, 1.0);
  let invJ = 1.0 / max(jacobian, 0.15);
  let slopeX = (jzz * dDydx - jzx * dDydz) * invJ;
  let slopeZ = (jxx * dDydz - jxz * dDydx) * invJ;
  let slopeSq = slopeX * slopeX + slopeZ * slopeZ;
  return vec4<f32>(slopeX, slopeZ, slopeSq, foam);
}

// Gerstner horizontal displacement x' = x - lambda * D(x) converges particles
// toward wave crests (sharpening crests and broadening troughs).
fn assembleDisplacementTexel(
  dy: f32,
  dx: f32,
  dz: f32,
  lambda: f32,
  foam: f32,
) -> vec4<f32> {
  return vec4<f32>(-lambda * dx, dy, -lambda * dz, foam);
}

fn downsampleSlopeMip2x2(
  s00: vec4<f32>,
  s10: vec4<f32>,
  s01: vec4<f32>,
  s11: vec4<f32>,
) -> vec4<f32> {
  return 0.25 * (s00 + s10 + s01 + s11);
}

@compute @workgroup_size(8, 8, 1)
fn merge(@builtin(global_invocation_id) id: vec3<u32>) {
  let N = i32(params.size);
  let cascadeLimit = select(u32(params._pad1), 1u, params._pad1 <= 0.0);
  if (id.x >= params.size || id.y >= params.size || id.z >= cascadeLimit) {
    return;
  }
  let x = i32(id.x);
  let y = i32(id.y);
  let layer = i32(params.firstLayer + id.z);

  // When _pad0 != 0, execute a 2x2 box-filter mipmap downsample of BOTH the
  // slope-variance map (FieldDyDx -> SlopeOutput) and the displacement map
  // (FieldDz -> Output) in a single dispatch across all cascade layers.
  if (params._pad0 != 0u) {
    let sx0 = x * 2;
    let sy0 = y * 2;
    let sx1 = sx0 + 1;
    let sy1 = sy0 + 1;
    let s00 = textureLoad(FieldDyDx, vec2<i32>(sx0, sy0), layer, 0);
    let s10 = textureLoad(FieldDyDx, vec2<i32>(sx1, sy0), layer, 0);
    let s01 = textureLoad(FieldDyDx, vec2<i32>(sx0, sy1), layer, 0);
    let s11 = textureLoad(FieldDyDx, vec2<i32>(sx1, sy1), layer, 0);
    textureStore(
      SlopeOutput,
      vec2<i32>(x, y),
      layer,
      downsampleSlopeMip2x2(s00, s10, s01, s11),
    );
    let d00 = textureLoad(FieldDz, vec2<i32>(sx0, sy0), layer, 0);
    let d10 = textureLoad(FieldDz, vec2<i32>(sx1, sy0), layer, 0);
    let d01 = textureLoad(FieldDz, vec2<i32>(sx0, sy1), layer, 0);
    let d11 = textureLoad(FieldDz, vec2<i32>(sx1, sy1), layer, 0);
    textureStore(
      Output,
      vec2<i32>(x, y),
      layer,
      downsampleSlopeMip2x2(d00, d10, d01, d11),
    );
    return;
  }

  let center = sampleField(x, y, layer, N);
  let dy = center.x;
  let dx = center.y;
  let dz = center.z;
  let lambda = params.choppiness;

  let fR = sampleField(x + 1, y, layer, N);
  let fL = sampleField(x - 1, y, layer, N);
  let fU = sampleField(x, y + 1, layer, N);
  let fD = sampleField(x, y - 1, layer, N);

  let invTwoWorld = 0.5 * f32(params.size) / cascadeLengthAt(layer);
  let dDydx = (fR.x - fL.x) * invTwoWorld;
  let dDydz = (fU.x - fD.x) * invTwoWorld;
  let dDxdx = (fR.y - fL.y) * invTwoWorld;
  let dDzdz = (fU.z - fD.z) * invTwoWorld;
  let dDxdz = (fU.y - fD.y) * invTwoWorld;
  let dDzdx = (fR.z - fL.z) * invTwoWorld;

  let slopeOut = assembleSlopeAndJacobian(
    dDydx,
    dDydz,
    dDxdx,
    dDzdz,
    dDxdz,
    dDzdx,
    lambda,
    params.foamThreshold,
    params.foamScale,
  );
  let dispOut = assembleDisplacementTexel(dy, dx, dz, lambda, slopeOut.w);

  textureStore(Output, vec2<i32>(x, y), layer, dispOut);
  textureStore(SlopeOutput, vec2<i32>(x, y), layer, slopeOut);
}
