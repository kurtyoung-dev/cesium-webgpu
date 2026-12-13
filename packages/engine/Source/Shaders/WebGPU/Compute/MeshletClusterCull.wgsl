// MeshletClusterCull.wgsl — Compute meshlet cluster frustum-sphere & normal-cone
// backface culler emitting DrawIndexedIndirect arguments + compacted cluster indices.

struct MeshletCullParams {
  frustumPlanes: array<vec4<f32>, 6>, // xyz = inward unit normal, w = plane distance (camera/model RTE)
  cameraPosLocal: vec4<f32>,          // xyz = camera position in model space
  clusterCount: u32,
  enableConeCull: u32,
  pad0: u32,
  pad1: u32,
};

struct MeshletClusterBounds {
  sphereCenterAndRadius: vec4<f32>,   // xyz = local sphere center, w = radius
  coneAxisAndCutoff: vec4<f32>,       // xyz = unit cone axis, w = sin(halfAngle) + bias cutoff
  indexOffset: u32,
  indexCount: u32,
  vertexOffset: i32,
  instanceCount: u32,
};

struct DrawIndexedIndirectCmd {
  indexCount: u32,
  instanceCount: u32,
  firstIndex: u32,
  baseVertex: i32,
  firstInstance: u32,
};

@group(0) @binding(0) var<uniform> u: MeshletCullParams;
@group(0) @binding(1) var<storage, read> clusters: array<MeshletClusterBounds>;
@group(0) @binding(2) var<storage, read_write> outIndirectCmds: array<DrawIndexedIndirectCmd>;
@group(0) @binding(3) var<storage, read_write> outVisibleCount: atomic<u32>;

fn clusterInFrustum(center: vec3<f32>, radius: f32) -> bool {
  for (var i: u32 = 0u; i < 6u; i++) {
    let p = u.frustumPlanes[i];
    if (dot(p.xyz, center) + p.w < -radius) {
      return false;
    }
  }
  return true;
}

@compute @workgroup_size(1)
fn resetMeshletCull(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x == 0u) {
    atomicStore(&outVisibleCount, 0u);
  }
}

@compute @workgroup_size(64)
fn cullMeshletClusters(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx = gid.x;
  if (idx >= u.clusterCount) {
    return;
  }

  let c = clusters[idx];
  let center = c.sphereCenterAndRadius.xyz;
  let radius = max(0.0, c.sphereCenterAndRadius.w);
  if (!clusterInFrustum(center, radius)) {
    return;
  }

  if (u.enableConeCull != 0u && c.coneAxisAndCutoff.w < 1.0) {
    let viewVec = center - u.cameraPosLocal.xyz;
    let dist = length(viewVec);
    if (dist > 1.0e-5) {
      // Cluster backface cone culling: dot(viewDir, coneAxis) >= coneCutoff * dist + radius
      if (dot(viewVec, c.coneAxisAndCutoff.xyz) >= c.coneAxisAndCutoff.w * dist + radius) {
        return;
      }
    }
  }

  let slot = atomicAdd(&outVisibleCount, 1u);
  outIndirectCmds[slot] = DrawIndexedIndirectCmd(
    c.indexCount,
    max(1u, c.instanceCount),
    c.indexOffset,
    c.vertexOffset,
    0u,
  );
}
