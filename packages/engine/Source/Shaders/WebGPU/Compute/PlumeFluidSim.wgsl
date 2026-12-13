// PlumeFluidSim.wgsl — Multi-stage 3D incompressible Eulerian fluid solver:
// 2nd-order MacCormack advection with 8-neighbor flux limiting, curl vorticity confinement,
// Red-Black Gauss-Seidel SOR pressure solve, and divergence-free velocity projection.

struct PlumeSimUniforms {
  simParams : vec4<f32>, // x = dt, y = timeSeconds, z = buoyancy, w = dissipation
  sourcePos : vec4<f32>, // xyz = normalized emitter center [0,1], w = radius
  windVec   : vec4<f32>, // xyz = normalized local-ENU wind, w = vorticityStrength
  gridDims  : vec4<f32>, // xyz = grid dimensions, w = emissionRate
  stageInfo : vec4<f32>, // x = sorParity (0 or 1), y = sorOmega (1.65), z = unused, w = unused
};

@group(0) @binding(0) var<uniform> sim : PlumeSimUniforms;
@group(0) @binding(1) var velIn : texture_3d<f32>;
@group(0) @binding(2) var scalarIn : texture_3d<f32>;
@group(0) @binding(3) var auxIn : texture_3d<f32>;
@group(0) @binding(4) var velOut : texture_storage_3d<rgba16float, write>;
@group(0) @binding(5) var scalarOut : texture_storage_3d<rgba16float, write>;
@group(0) @binding(6) var fieldSampler : sampler;

fn loadVelClamped(c: vec3<i32>, dims: vec3<i32>) -> vec4<f32> {
  return textureLoad(velIn, clamp(c, vec3<i32>(0), dims - vec3<i32>(1)), 0);
}

fn loadScalarClamped(c: vec3<i32>, dims: vec3<i32>) -> vec4<f32> {
  return textureLoad(scalarIn, clamp(c, vec3<i32>(0), dims - vec3<i32>(1)), 0);
}

fn sampleCellMinMaxScalar(uvw: vec3<f32>, dims: vec3<f32>) -> array<vec2<f32>, 2> {
  let maxC = dims - vec3<f32>(1.0);
  let p = clamp(uvw * dims - vec3<f32>(0.5), vec3<f32>(0.0), maxC);
  let c0 = vec3<i32>(floor(p));
  let iDims = vec3<i32>(dims);
  var lo = vec2<f32>(1.0e6);
  var hi = vec2<f32>(-1.0e6);
  for (var dz: i32 = 0; dz <= 1; dz++) {
    for (var dy: i32 = 0; dy <= 1; dy++) {
      for (var dx: i32 = 0; dx <= 1; dx++) {
        let s = loadScalarClamped(c0 + vec3<i32>(dx, dy, dz), iDims).xy;
        lo = min(lo, s);
        hi = max(hi, s);
      }
    }
  }
  return array<vec2<f32>, 2>(lo, hi);
}

@compute @workgroup_size(4, 4, 4)
fn advectForward(@builtin(global_invocation_id) gid: vec3<u32>) {
  let dims = vec3<i32>(sim.gridDims.xyz);
  let coord = vec3<i32>(gid.xyz);
  if (any(coord >= dims)) {
    return;
  }
  let fDims = max(sim.gridDims.xyz, vec3<f32>(1.0));
  let uvw = (vec3<f32>(coord) + vec3<f32>(0.5)) / fDims;
  let dt = clamp(sim.simParams.x, 0.0, 0.05);
  let vel = textureLoad(velIn, coord, 0).xyz;
  let backUvw = clamp(uvw - vel * dt, vec3<f32>(0.002), vec3<f32>(0.998));

  let fwdVel = textureSampleLevel(velIn, fieldSampler, backUvw, 0.0);
  let fwdScalar = textureSampleLevel(scalarIn, fieldSampler, backUvw, 0.0);
  textureStore(velOut, coord, fwdVel);
  textureStore(scalarOut, coord, fwdScalar);
}

@compute @workgroup_size(4, 4, 4)
fn advectMacCormack(@builtin(global_invocation_id) gid: vec3<u32>) {
  let dims = vec3<i32>(sim.gridDims.xyz);
  let coord = vec3<i32>(gid.xyz);
  if (any(coord >= dims)) {
    return;
  }
  let fDims = max(sim.gridDims.xyz, vec3<f32>(1.0));
  let uvw = (vec3<f32>(coord) + vec3<f32>(0.5)) / fDims;
  let dt = clamp(sim.simParams.x, 0.0, 0.05);
  let vel = textureLoad(velIn, coord, 0);
  let backUvw = clamp(uvw - vel.xyz * dt, vec3<f32>(0.002), vec3<f32>(0.998));
  let fwdCheckUvw = clamp(uvw + vel.xyz * dt, vec3<f32>(0.002), vec3<f32>(0.998));

  let phiHatScalar = textureSampleLevel(auxIn, fieldSampler, uvw, 0.0);
  let phiBackScalar = textureSampleLevel(auxIn, fieldSampler, fwdCheckUvw, 0.0);
  let phiOrigScalar = textureLoad(scalarIn, coord, 0);

  // MacCormack with 8-neighbor min/max flux limiting (`Eomer-P2-4`)
  let mcXY = phiHatScalar.xy + 0.5 * (phiOrigScalar.xy - phiBackScalar.xy);
  let mm = sampleCellMinMaxScalar(backUvw, fDims);
  let clampedXY = clamp(mcXY, max(vec2<f32>(0.0), mm[0]), min(vec2<f32>(1.5), mm[1]));

  let decay = clamp(sim.simParams.w, 0.85, 0.999);
  var density = max(0.0, clampedXY.x * pow(decay, dt * 60.0));
  var temp = max(0.0, clampedXY.y * pow(decay * 0.96, dt * 60.0));

  let distSrc = length(uvw - sim.sourcePos.xyz);
  let srcRadius = max(sim.sourcePos.w, 0.02);
  var advVel = textureSampleLevel(velIn, fieldSampler, backUvw, 0.0).xyz;
  if (distSrc < srcRadius) {
    let w = smoothstep(srcRadius, 0.0, distSrc);
    density = clamp(density + w * sim.gridDims.w * dt * 2.5, 0.0, 1.5);
    temp = clamp(temp + w * 1.2 * dt * 3.0, 0.0, 1.5);
    advVel = mix(advVel, vec3<f32>(0.0, 0.0, sim.simParams.z * 0.65) + sim.windVec.xyz * 0.3, w * 0.5);
  }

  textureStore(velOut, coord, vec4<f32>(clamp(advVel, vec3<f32>(-2.5), vec3<f32>(2.5)), 0.0));
  textureStore(scalarOut, coord, vec4<f32>(density, temp, phiOrigScalar.z, phiOrigScalar.w));
}

@compute @workgroup_size(4, 4, 4)
fn forcesAndVorticity(@builtin(global_invocation_id) gid: vec3<u32>) {
  let dims = vec3<i32>(sim.gridDims.xyz);
  let coord = vec3<i32>(gid.xyz);
  if (any(coord >= dims)) {
    return;
  }
  let dt = clamp(sim.simParams.x, 0.0, 0.05);
  let fDims = max(sim.gridDims.xyz, vec3<f32>(1.0));
  let h = 1.0 / min(fDims.x, min(fDims.y, fDims.z));

  let vxP = loadVelClamped(coord + vec3<i32>(1, 0, 0), dims).xyz;
  let vxM = loadVelClamped(coord - vec3<i32>(1, 0, 0), dims).xyz;
  let vyP = loadVelClamped(coord + vec3<i32>(0, 1, 0), dims).xyz;
  let vyM = loadVelClamped(coord - vec3<i32>(0, 1, 0), dims).xyz;
  let vzP = loadVelClamped(coord + vec3<i32>(0, 0, 1), dims).xyz;
  let vzM = loadVelClamped(coord - vec3<i32>(0, 0, 1), dims).xyz;

  // True 3D curl omega = grad x u
  let curl = vec3<f32>(
    (vyP.z - vyM.z) - (vzP.y - vzM.y),
    (vzP.x - vzM.x) - (vxP.z - vxM.z),
    (vxP.y - vxM.y) - (vyP.x - vyM.x),
  ) * 0.5;
  let curlMag = length(curl);

  let vxP_y = length(loadVelClamped(coord + vec3<i32>(1, 0, 0), dims).xyz);
  let vxM_y = length(loadVelClamped(coord - vec3<i32>(1, 0, 0), dims).xyz);
  let vyP_y = length(loadVelClamped(coord + vec3<i32>(0, 1, 0), dims).xyz);
  let vyM_y = length(loadVelClamped(coord - vec3<i32>(0, 1, 0), dims).xyz);
  let vzP_y = length(loadVelClamped(coord + vec3<i32>(0, 0, 1), dims).xyz);
  let vzM_y = length(loadVelClamped(coord - vec3<i32>(0, 0, 1), dims).xyz);
  let eta = vec3<f32>(vxP_y - vxM_y, vyP_y - vyM_y, vzP_y - vzM_y);
  let etaLen = length(eta);
  let N = select(vec3<f32>(0.0), eta / etaLen, etaLen > 1.0e-5);
  let vortForce = cross(N, curl) * sim.windVec.w * h * 1.8;

  let sc = textureLoad(scalarIn, coord, 0);
  // Boussinesq thermal buoyancy (+Z in local plume ENU) + wind shear forcing
  let buoyZ = sim.simParams.z * (sc.y * 0.85 - sc.x * 0.12);
  var vel = textureLoad(velIn, coord, 0).xyz;
  vel += (sim.windVec.xyz * 0.18 + vec3<f32>(0.0, 0.0, buoyZ) + vortForce) * dt;
  vel = clamp(vel, vec3<f32>(-2.5), vec3<f32>(2.5));

  // Divergence div(u) using neighbor velocities + time perturbation for crisp boundary
  let divU = 0.5 * ((vxP.x - vxM.x) + (vyP.y - vyM.y) + (vzP.z - vzM.z));

  textureStore(velOut, coord, vec4<f32>(vel, divU));
  textureStore(scalarOut, coord, vec4<f32>(sc.x, sc.y, sc.z * 0.85, clamp(curlMag, 0.0, 4.0)));
}

@compute @workgroup_size(4, 4, 4)
fn pressureSorPass(@builtin(global_invocation_id) gid: vec3<u32>) {
  let dims = vec3<i32>(sim.gridDims.xyz);
  let coord = vec3<i32>(gid.xyz);
  if (any(coord >= dims)) {
    return;
  }
  let cur = textureLoad(scalarIn, coord, 0);
  let checker = (coord.x + coord.y + coord.z) & 1;
  if (checker != i32(sim.stageInfo.x)) {
    textureStore(scalarOut, coord, cur);
    return;
  }

  let divU = textureLoad(velIn, coord, 0).w;
  let pL = loadScalarClamped(coord - vec3<i32>(1, 0, 0), dims).z;
  let pR = loadScalarClamped(coord + vec3<i32>(1, 0, 0), dims).z;
  let pD = loadScalarClamped(coord - vec3<i32>(0, 1, 0), dims).z;
  let pU = loadScalarClamped(coord + vec3<i32>(0, 1, 0), dims).z;
  let pB = loadScalarClamped(coord - vec3<i32>(0, 0, 1), dims).z;
  let pF = loadScalarClamped(coord + vec3<i32>(0, 0, 1), dims).z;

  let gsP = (pL + pR + pD + pU + pB + pF - divU) * (1.0 / 6.0);
  let omega = clamp(sim.stageInfo.y, 1.0, 1.9);
  let nextP = clamp(mix(cur.z, gsP, omega), -8.0, 8.0);
  textureStore(scalarOut, coord, vec4<f32>(cur.x, cur.y, nextP, cur.w));
}

@compute @workgroup_size(4, 4, 4)
fn projectVelocity(@builtin(global_invocation_id) gid: vec3<u32>) {
  let dims = vec3<i32>(sim.gridDims.xyz);
  let coord = vec3<i32>(gid.xyz);
  if (any(coord >= dims)) {
    return;
  }
  let vel = textureLoad(velIn, coord, 0).xyz;
  let sc = textureLoad(scalarIn, coord, 0);

  let pL = loadScalarClamped(coord - vec3<i32>(1, 0, 0), dims).z;
  let pR = loadScalarClamped(coord + vec3<i32>(1, 0, 0), dims).z;
  let pD = loadScalarClamped(coord - vec3<i32>(0, 1, 0), dims).z;
  let pU = loadScalarClamped(coord + vec3<i32>(0, 1, 0), dims).z;
  let pB = loadScalarClamped(coord - vec3<i32>(0, 0, 1), dims).z;
  let pF = loadScalarClamped(coord + vec3<i32>(0, 0, 1), dims).z;

  let gradP = vec3<f32>(pR - pL, pU - pD, pF - pB) * 0.5;
  let projVel = clamp(vel - gradP, vec3<f32>(-2.5), vec3<f32>(2.5));
  textureStore(velOut, coord, vec4<f32>(projVel, 0.0));
  textureStore(scalarOut, coord, sc);
}
