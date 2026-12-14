// Wave D2: One-Time Async 4-Channel 3D Storm NVDF Sculpting Volume Bake.
//
// Populates `64 x 32 x 64 = 131,072` packed `rgba8unorm` (`pack4x8unorm`)
// voxels into the upper 512 KB (`u32[65536..196607]`) of the shared 768 KB
// `@group(1) @binding(5)` storage buffer (`cloudStormAux`), adding ZERO
// fragment textures and ZERO fragment storage buffers (`15/16`, `6/8` intact!).
//
// All four channels are strictly 3D periodic so every storm stamp rotates and
// scales its lookup by its unique `seed` with zero seam artifacts:
//   R = Periodic convective billow FBM (updraft & overshooting dome turrets)
//   G = Periodic inverted Worley cauliflower clusters (sharp storm lobes)
//   B = Periodic Kelvin-Helmholtz wave shear (anvil overhang & mammatus ripples)
//   A = Periodic anisotropic vortex filaments (hurricane eyewall & rainbands)

@group(0) @binding(0) var<storage, read_write> stormAuxOut: array<u32>;

const NVDF_BASE_U32: u32 = 65536u;
const NVDF_X: u32 = 64u;
const NVDF_Y: u32 = 32u;
const NVDF_Z: u32 = 64u;
const TAU: f32 = 6.283185307179586;

fn hash3u(p: vec3<i32>, period: vec3<i32>) -> vec3<f32> {
  let q = ((p % period) + period) % period;
  var n = vec3<f32>(f32(q.x), f32(q.y), f32(q.z));
  n = fract(n * vec3<f32>(0.1031, 0.1030, 0.0973));
  n = n + vec3<f32>(dot(n, n.yxz + vec3<f32>(33.33)));
  return fract((n.xxy + n.yxx) * n.zyx);
}

fn periodicValueNoise(uvw: vec3<f32>, period: vec3<i32>) -> f32 {
  let p = uvw * vec3<f32>(f32(period.x), f32(period.y), f32(period.z));
  let i = vec3<i32>(floor(p));
  let f = fract(p);
  let u = f * f * (vec3<f32>(3.0) - 2.0 * f);

  let n000 = hash3u(i + vec3<i32>(0, 0, 0), period).x;
  let n100 = hash3u(i + vec3<i32>(1, 0, 0), period).x;
  let n010 = hash3u(i + vec3<i32>(0, 1, 0), period).x;
  let n110 = hash3u(i + vec3<i32>(1, 1, 0), period).x;
  let n001 = hash3u(i + vec3<i32>(0, 0, 1), period).x;
  let n101 = hash3u(i + vec3<i32>(1, 0, 1), period).x;
  let n011 = hash3u(i + vec3<i32>(0, 1, 1), period).x;
  let n111 = hash3u(i + vec3<i32>(1, 1, 1), period).x;

  let nx00 = mix(n000, n100, u.x);
  let nx10 = mix(n010, n110, u.x);
  let nx01 = mix(n001, n101, u.x);
  let nx11 = mix(n011, n111, u.x);
  let nxy0 = mix(nx00, nx10, u.y);
  let nxy1 = mix(nx01, nx11, u.y);
  return mix(nxy0, nxy1, u.z);
}

fn periodicWorley(uvw: vec3<f32>, period: vec3<i32>) -> f32 {
  let p = uvw * vec3<f32>(f32(period.x), f32(period.y), f32(period.z));
  let cell = vec3<i32>(floor(p));
  let local = fract(p);
  var minD2 = 4.0;
  for (var dz: i32 = -1; dz <= 1; dz = dz + 1) {
    for (var dy: i32 = -1; dy <= 1; dy = dy + 1) {
      for (var dx: i32 = -1; dx <= 1; dx = dx + 1) {
        let off = vec3<i32>(dx, dy, dz);
        let jitter = hash3u(cell + off, period);
        let diff = vec3<f32>(f32(dx), f32(dy), f32(dz)) + jitter - local;
        minD2 = min(minD2, dot(diff, diff));
      }
    }
  }
  return clamp(1.0 - sqrt(minD2), 0.0, 1.0);
}

@compute @workgroup_size(4, 4, 4)
fn bakeStormNvdf(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= NVDF_X || gid.y >= NVDF_Y || gid.z >= NVDF_Z) {
    return;
  }
  let uvw = vec3<f32>(
    (f32(gid.x) + 0.5) / f32(NVDF_X),
    (f32(gid.y) + 0.5) / f32(NVDF_Y),
    (f32(gid.z) + 0.5) / f32(NVDF_Z),
  );

  // R: 3-octave periodic convective billow FBM.
  let b0 = periodicValueNoise(uvw, vec3<i32>(4, 4, 4));
  let b1 = periodicValueNoise(uvw + vec3<f32>(0.21, 0.37, 0.13), vec3<i32>(8, 8, 8));
  let b2 = periodicValueNoise(uvw + vec3<f32>(0.53, 0.19, 0.41), vec3<i32>(16, 8, 16));
  let billowFbm = clamp(b0 * 0.55 + b1 * 0.30 + b2 * 0.15, 0.0, 1.0);

  // G: Multi-scale periodic cauliflower Worley clusters.
  let w0 = periodicWorley(uvw, vec3<i32>(6, 4, 6));
  let w1 = periodicWorley(uvw + vec3<f32>(0.31, 0.17, 0.59), vec3<i32>(12, 8, 12));
  let cauliflower = clamp(w0 * 0.65 + w1 * 0.35, 0.0, 1.0);

  // B: Kelvin-Helmholtz sheared billow wave (anvil & mammatus ridges).
  let khPhase = uvw.x * TAU * 4.0 + (b0 - 0.5) * 3.2 + sin(uvw.z * TAU * 3.0) * 1.1;
  let khRoll = 0.5 + 0.5 * sin(khPhase + uvw.y * TAU * 2.0);
  let khWave = clamp(khRoll * 0.65 + w1 * 0.35, 0.0, 1.0);

  // A: Elongated sheared vortex filaments (eyewall hot-towers & spiral wisps).
  let filUvw = vec3<f32>(
    fract(uvw.x + (b1 - 0.5) * 0.14),
    fract(uvw.y * 2.0 + (b0 - 0.5) * 0.12),
    fract(uvw.z + (b2 - 0.5) * 0.14),
  );
  let f0 = periodicWorley(filUvw, vec3<i32>(4, 4, 12));
  let f1 = periodicValueNoise(filUvw, vec3<i32>(6, 8, 16));
  let filaments = clamp(f0 * 0.60 + f1 * 0.40, 0.0, 1.0);

  let idx = NVDF_BASE_U32 + (gid.z * NVDF_Y + gid.y) * NVDF_X + gid.x;
  stormAuxOut[idx] = pack4x8unorm(vec4<f32>(billowFbm, cauliflower, khWave, filaments));
}
