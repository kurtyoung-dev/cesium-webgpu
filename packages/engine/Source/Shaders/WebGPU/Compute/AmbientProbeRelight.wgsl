// AmbientProbeRelight.wgsl — Instantaneous 9-coefficient RGB SH-L2 probe clipmap
// relighting split across two core-legal compute entry points (`<= 4` storage textures per pass):
//   - `relightL0L1`: packs L0 + 3*L1 RGB across sh0..sh2 (12 floats)
//   - `relightL2`:   packs 5*L2 RGB + canyon occlusion across sh3..sh6 (16 floats)

struct ProbeRelightUniforms {
  sunDirAndIntensity : vec4<f32>, // xyz = normalized local-ENU sun dir, w = sun intensity
  sunColorAndElev    : vec4<f32>, // rgb = sun radiance, w = sun elevation sin
  skyZenithAndMix    : vec4<f32>, // rgb = sky zenith tint, w = temporal hysteresis
  skyHorizonAndGrid  : vec4<f32>, // rgb = sky horizon tint, w = gridSize (16.0)
  groundAlbedoAndOcc : vec4<f32>, // rgb = terrain bounce albedo, w = occlusionScale
};

@group(0) @binding(0) var<uniform> relight : ProbeRelightUniforms;
@group(0) @binding(1) var prevSh0 : texture_3d<f32>;
@group(0) @binding(2) var prevSh1 : texture_3d<f32>;
@group(0) @binding(3) var prevSh2 : texture_3d<f32>;
@group(0) @binding(4) var nextSh0 : texture_storage_3d<rgba16float, write>;
@group(0) @binding(5) var nextSh1 : texture_storage_3d<rgba16float, write>;
@group(0) @binding(6) var nextSh2 : texture_storage_3d<rgba16float, write>;

@group(0) @binding(1) var prevSh3 : texture_3d<f32>;
@group(0) @binding(2) var prevSh4 : texture_3d<f32>;
@group(0) @binding(3) var prevSh5 : texture_3d<f32>;
@group(0) @binding(4) var prevSh6 : texture_3d<f32>;
@group(0) @binding(5) var nextSh3 : texture_storage_3d<rgba16float, write>;
@group(0) @binding(6) var nextSh4 : texture_storage_3d<rgba16float, write>;
@group(0) @binding(7) var nextSh5 : texture_storage_3d<rgba16float, write>;
@group(0) @binding(8) var nextSh6 : texture_storage_3d<rgba16float, write>;

struct VoxelLight {
  uvw: vec3<f32>,
  skyVis: f32,
  canyonFactor: f32,
  skyCol: vec3<f32>,
  groundCol: vec3<f32>,
  sunCol: vec3<f32>,
  sunDir: vec3<f32>,
};

fn computeVoxelLight(coord: vec3<i32>, n: i32, halfZ: i32) -> VoxelLight {
  var out: VoxelLight;
  let uvw = (vec3<f32>(coord) + vec3<f32>(0.5)) / vec3<f32>(f32(n), f32(n), f32(halfZ));
  out.uvw = uvw;
  out.skyVis = clamp(0.28 + 0.72 * uvw.z, 0.12, 1.0);
  let centerDist = length(uvw.xy - vec2<f32>(0.5));
  out.canyonFactor = smoothstep(0.65, 0.05, centerDist) * relight.groundAlbedoAndOcc.w;
  let sunVis = clamp(
    max(0.0, relight.sunColorAndElev.w + 0.15) * (1.0 - 0.5 * out.canyonFactor) * out.skyVis,
    0.0,
    1.0,
  );
  out.skyCol = mix(relight.skyHorizonAndGrid.rgb, relight.skyZenithAndMix.rgb, clamp(uvw.z, 0.0, 1.0)) * out.skyVis;
  out.sunDir = normalize(relight.sunDirAndIntensity.xyz);
  out.sunCol = relight.sunColorAndElev.rgb * relight.sunDirAndIntensity.w * sunVis * 0.65;
  out.groundCol = relight.groundAlbedoAndOcc.rgb * (0.25 + 0.75 * sunVis) * 0.55;
  return out;
}

@compute @workgroup_size(4, 4, 4)
fn relightL0L1(@builtin(global_invocation_id) gid: vec3<u32>) {
  let n = max(1, i32(relight.skyHorizonAndGrid.w));
  let halfZ = max(1, n / 2);
  let coord = vec3<i32>(gid.xyz);
  if (coord.x >= n || coord.y >= n || coord.z >= halfZ) {
    return;
  }

  let vl = computeVoxelLight(coord, n, halfZ);
  let offsetXY = (vl.uvw.xy - vec2<f32>(0.5)) * 0.25;

  // Real SH L0 & L1 projections of sky hemisphere + ground hemisphere + local sun lobe
  // Orthonormal Y00 = 0.282095 (so integral = 3.544908 * L_avg), Y1(-1,0,1) = 0.488603 * (y, z, x)
  let avgLight = (vl.skyCol + vl.groundCol + vl.sunCol) * 0.5;
  let c00 = avgLight * (1.0 / (0.282095 * 3.14159265));
  let c1y = (vl.sunCol * vl.sunDir.y + vl.skyCol * offsetXY.y) * 0.95;
  let c1z = (vl.skyCol * 0.72 - vl.groundCol * 0.55 + vl.sunCol * vl.sunDir.z) * 0.95;
  let c1x = (vl.sunCol * vl.sunDir.x + vl.skyCol * offsetXY.x) * 0.95;

  let t0 = vec4<f32>(c00, c1y.x);
  let t1 = vec4<f32>(c1y.yz, c1z.xy);
  let t2 = vec4<f32>(c1z.z, c1x);

  let hist = clamp(relight.skyZenithAndMix.w, 0.0, 0.95);
  textureStore(nextSh0, coord, mix(t0, textureLoad(prevSh0, coord, 0), hist));
  textureStore(nextSh1, coord, mix(t1, textureLoad(prevSh1, coord, 0), hist));
  textureStore(nextSh2, coord, mix(t2, textureLoad(prevSh2, coord, 0), hist));
}

@compute @workgroup_size(4, 4, 4)
fn relightL2(@builtin(global_invocation_id) gid: vec3<u32>) {
  let n = max(1, i32(relight.skyHorizonAndGrid.w));
  let halfZ = max(1, n / 2);
  let coord = vec3<i32>(gid.xyz);
  if (coord.x >= n || coord.y >= n || coord.z >= halfZ) {
    return;
  }

  let vl = computeVoxelLight(coord, n, halfZ);
  let s = vl.sunDir;
  let sunBand2 = vl.sunCol * 0.35;
  let hemiZ = (vl.skyCol + vl.groundCol) * 0.18;

  // Real SH L2 basis (EN-Up local space: x=East, y=North, z=Up)
  let c2m2 = sunBand2 * (1.092548 * s.x * s.y);
  let c2m1 = sunBand2 * (1.092548 * s.y * s.z);
  let c2_0 = sunBand2 * (0.315392 * (3.0 * s.z * s.z - 1.0)) + hemiZ * 0.315392;
  let c2p1 = sunBand2 * (1.092548 * s.x * s.z);
  let c2p2 = sunBand2 * (0.546274 * (s.x * s.x - s.y * s.y));

  let t3 = vec4<f32>(c2m2, c2m1.x);
  let t4 = vec4<f32>(c2m1.yz, c2_0.xy);
  let t5 = vec4<f32>(c2_0.z, c2p1);
  let t6 = vec4<f32>(c2p2, clamp(1.0 - 0.5 * vl.canyonFactor, 0.2, 1.0));

  let hist = clamp(relight.skyZenithAndMix.w, 0.0, 0.95);
  textureStore(nextSh3, coord, mix(t3, textureLoad(prevSh3, coord, 0), hist));
  textureStore(nextSh4, coord, mix(t4, textureLoad(prevSh4, coord, 0), hist));
  textureStore(nextSh5, coord, mix(t5, textureLoad(prevSh5, coord, 0), hist));
  textureStore(nextSh6, coord, mix(t6, textureLoad(prevSh6, coord, 0), hist));
}
