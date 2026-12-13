// Jittered-grid compute biome vegetation scatter writing 48-byte RTE records
// and DrawIndexedIndirect instanceCount for Pass.OPAQUE and GPU culling.

struct ScatterParams {
  originHigh: vec4<f32>,
  originLow: vec4<f32>,
  enuEast: vec4<f32>,
  enuNorth: vec4<f32>,
  enuUp: vec4<f32>,
  // x: gridCols, y: gridRows, z: seed, w: maxInstances
  gridCounts: vec4<u32>,
  // x: spanEastMeters, y: spanNorthMeters, z: densityThreshold, w: speciesCount
  domainParams: vec4<f32>,
};

struct VegetationInstance {
  posHighX: f32,
  posHighY: f32,
  posHighZ: f32,
  posLowX: f32,
  posLowY: f32,
  posLowZ: f32,
  yaw: f32,
  scale: f32,
  speciesId: u32,
  featureId: u32,
  windPhase: f32,
  flags: u32,
};

struct DrawIndexedIndirectArgs {
  indexCount: u32,
  instanceCount: atomic<u32>,
  firstIndex: u32,
  baseVertex: i32,
  firstInstance: u32,
};

@group(0) @binding(0) var<uniform> params : ScatterParams;
@group(0) @binding(1) var<storage, read_write> instances : array<VegetationInstance>;
@group(0) @binding(2) var<storage, read_write> indirectArgs : DrawIndexedIndirectArgs;

fn pcgHash(input: u32) -> u32 {
  let state = input * 747796405u + 2891336453u;
  let shift = (state >> 28u) + 4u;
  var word = ((state >> shift) ^ state) * 277803737u;
  word = (word >> 22u) ^ word;
  return word;
}

fn hashToUnit(h: u32) -> f32 {
  return f32(h & 0xffffffu) / 16777216.0;
}

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let cols = max(params.gridCounts.x, 1u);
  let rows = max(params.gridCounts.y, 1u);
  let totalCells = cols * rows;
  let cellId = gid.x;
  if (cellId >= totalCells) {
    return;
  }

  let gx = cellId % cols;
  let gy = cellId / cols;
  let seed = params.gridCounts.z;
  let h0 = pcgHash(cellId ^ seed);
  let h1 = pcgHash(h0 ^ 0x9e3779b9u);
  let h2 = pcgHash(h1 ^ 0x85ebca6bu);

  if (hashToUnit(h2) > clamp(params.domainParams.z, 0.0, 1.0)) {
    return;
  }

  let slot = atomicAdd(&indirectArgs.instanceCount, 1u);
  if (slot >= params.gridCounts.w) {
    return;
  }

  let uCell = (f32(gx) + 0.15 + 0.70 * hashToUnit(h0)) / f32(cols) - 0.5;
  let vCell = (f32(gy) + 0.15 + 0.70 * hashToUnit(h1)) / f32(rows) - 0.5;
  let localOffset =
    params.enuEast.xyz * (uCell * params.domainParams.x) +
    params.enuNorth.xyz * (vCell * params.domainParams.y);

  let speciesMax = max(u32(params.domainParams.w), 1u);
  var inst: VegetationInstance;
  inst.posHighX = params.originHigh.x;
  inst.posHighY = params.originHigh.y;
  inst.posHighZ = params.originHigh.z;
  inst.posLowX = params.originLow.x + localOffset.x;
  inst.posLowY = params.originLow.y + localOffset.y;
  inst.posLowZ = params.originLow.z + localOffset.z;
  inst.yaw = hashToUnit(h2) * 6.2831853;
  if (params.originLow.w > 0.0) {
    inst.scale = clamp(
      params.originHigh.w + params.originLow.w * hashToUnit(h0 >> 8u),
      0.25,
      3.0,
    );
  } else {
    inst.scale = 0.65 + 0.85 * hashToUnit(h0 >> 8u);
  }
  inst.speciesId = h1 % speciesMax;
  inst.featureId = cellId;
  inst.windPhase = hashToUnit(h1 >> 4u) * 6.2831853;
  inst.flags = 0u;
  instances[slot] = inst;
}
