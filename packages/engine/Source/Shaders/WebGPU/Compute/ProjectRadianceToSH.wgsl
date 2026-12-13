// ProjectRadianceToSH.wgsl — Radiance Cubemap → Spherical-Harmonic (L2) Projection
//
// Produces the 9 atmosphere-derived SH-L2 coefficients a model's diffuse IBL
// reads, the same quantity the WebGL path publishes as
// `czm_sphericalHarmonics`. Without an SH producer a model has to fall back to
// sampling the irradiance cubemap, which reconstructs 20-30% different energy —
// worst in blue, and visible as a +15% luminance / +24% blue overbright.
//
// A byte-faithful transcription of the WebGL projection in
// `ComputeIrradianceFS.glsl` (computeShBasis plus the 256-sample Monte-Carlo
// loop), including its `(-x, -y, z)` cube-lookup flip. The flip is required for
// parity, not incidental: re-projecting the live WebGPU radiance cube at the
// 256 Hammersley directions reproduces WebGL's blue c1 coefficient (0.151
// against 0.152) with the flip, and gives 0.029 without it — five times short
// on the sky-blue directional band, which reads as an olive tint on the model.
//
// One backend difference is intentional:
//
//   Output is written straight into a storage buffer (9 vec4 plus a control
//   vec4) instead of WebGL's 3x3 render-to-texture and readback. The same
//   buffer is bound as the model's `SHUniforms` uniform (binding 36), so there
//   is no CPU round-trip.
//
// Energy: the WebGPU radiance cube already bakes `atmosphereScatteringIntensity`
// (ProceduralSkyCubemap.wgsl), exactly as WebGL's radiance map does
// (ComputeRadianceMapFS.glsl, where it is the `.w` channel). WebGL then
// multiplies the projected coefficients by `atmosphereScatteringIntensity` a
// second time in DynamicEnvironmentMapManager.js — a deliberate double-apply.
// `params.intensity` carries that second multiply so the result matches.
//
// Dispatch: 1 workgroup of 9 invocations — invocation i computes coefficient i.

@group(0) @binding(0) var radianceCube: texture_cube<f32>;
@group(0) @binding(1) var radianceSampler: sampler;
@group(0) @binding(2) var<storage, read_write> shOut: SHOut;
@group(0) @binding(3) var<uniform> params: Params;

struct SHOut {
  // 9 L2 coefficients, padded to vec4 to match the model's SHUniforms
  // uniform layout (c0..c8 at offsets 0..128), then a control slot at 144.
  c: array<vec4<f32>, 9>,
  // .w == 1.0 marks the SH as active so the model's `sh.control.w > 0.5`
  // gate evaluates SH instead of sampling the irradiance cubemap.
  control: vec4<f32>,
};

struct Params {
  // atmosphereScatteringIntensity — the WebGL step-3 multiply (the cube
  // already has the step-1 bake), kept in .x; .yzw padding.
  intensity: f32,
  _pad0: f32,
  _pad1: f32,
  _pad2: f32,
};

// 2 * sqrt(pi). Literal to avoid relying on const-eval of sqrt().
const TWO_SQRT_PI: f32 = 3.5449077018110318;
const PI: f32 = 3.14159265358979323846;
const SAMPLES: i32 = 256;
const SOLID_ANGLE: f32 = 1.0 / 256.0;

// Courtesy of https://www.ppsloan.org/publications/StupidSH36.pdf —
// identical to ComputeIrradianceFS.glsl::computeShBasis.
fn computeShBasis(index: u32, s: vec3<f32>) -> f32 {
  switch (index) {
    case 0u: { return 1.0 / TWO_SQRT_PI; }                              // l=0,m=0
    case 1u: { return -sqrt(3.0) * s.y / TWO_SQRT_PI; }                 // l=1,m=-1
    case 2u: { return sqrt(3.0) * s.z / TWO_SQRT_PI; }                  // l=1,m=0
    case 3u: { return -sqrt(3.0) * s.x / TWO_SQRT_PI; }                 // l=1,m=1
    case 4u: { return sqrt(15.0) * s.y * s.x / TWO_SQRT_PI; }           // l=2,m=-2
    case 5u: { return -sqrt(15.0) * s.y * s.z / TWO_SQRT_PI; }          // l=2,m=-1
    case 6u: { return sqrt(5.0) * (3.0 * s.z * s.z - 1.0) / 2.0 / TWO_SQRT_PI; } // l=2,m=0
    case 7u: { return -sqrt(15.0) * s.x * s.z / TWO_SQRT_PI; }          // l=2,m=1
    case 8u: { return sqrt(15.0) * (s.x * s.x - s.y * s.y) / 2.0 / TWO_SQRT_PI; } // l=2,m=2
    default: { return 0.0; }
  }
}

// Van der Corput radical inverse (base 2) — single hardware reverseBits
// instruction mathematically equivalent to the 100-iteration division loop.
fn vdcRadicalInverse(iIn: i32) -> f32 {
  return f32(reverseBits(u32(max(iIn, 0)))) * 2.3283064365386963e-10;
}

fn hammersley2D(i: i32, N: i32) -> vec2<f32> {
  return vec2<f32>(f32(i) / f32(N), vdcRadicalInverse(i));
}

var<workgroup> sharedBand: array<vec3<f32>, 256>;

@compute @workgroup_size(256)
fn main(@builtin(local_invocation_id) lid: vec3<u32>) {
  let tid = lid.x;
  let xi = hammersley2D(i32(tid), SAMPLES);
  let phi = 2.0 * PI * xi.x;
  let cosTheta = 1.0 - 2.0 * sqrt(max(1.0 - xi.y * xi.y, 0.0));
  let sinTheta = sqrt(max(1.0 - cosTheta * cosTheta, 0.0));
  let direction = normalize(
    vec3<f32>(sinTheta * cos(phi), cosTheta, sinTheta * sin(phi)),
  );

  // WebGL's cube-lookup flip (ComputeIrradianceFS.glsl:94-95):
  // lookupDirection = -direction; lookupDirection.z = -lookupDirection.z
  // → (-x, -y, z). Each of the 256 invocations samples its own Hammersley
  // direction once instead of repeating 256 fetches per SH coefficient.
  let lookupDirection = vec3<f32>(-direction.x, -direction.y, direction.z);
  let color = textureSampleLevel(radianceCube, radianceSampler, lookupDirection, 0.0);
  let weightedColor = color.rgb * (SOLID_ANGLE * sinTheta);

  for (var coeffIdx: u32 = 0u; coeffIdx < 9u; coeffIdx = coeffIdx + 1u) {
    sharedBand[tid] = weightedColor * computeShBasis(coeffIdx, direction);
    workgroupBarrier();

    for (var stride: u32 = 128u; stride > 0u; stride = stride >> 1u) {
      if (tid < stride) {
        sharedBand[tid] = sharedBand[tid] + sharedBand[tid + stride];
      }
      workgroupBarrier();
    }

    if (tid == 0u) {
      shOut.c[coeffIdx] = vec4<f32>(sharedBand[0] * params.intensity, 0.0);
    }
    workgroupBarrier();
  }

  if (tid == 0u) {
    shOut.control = vec4<f32>(0.0, 0.0, 0.0, 1.0);
  }
}
