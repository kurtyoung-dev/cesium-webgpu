// Compute deformation pre-pass for animated glTF meshes (unbounded morph targets
// + 4-joint linear-blend skinning for both current-frame and previous-frame TAA poses).
//
// Evaluates morph target accumulation across arbitrary `morphTargetCount` targets
// (stored in `morphDeltas` + `currWeights` / `prevWeights` storage buffers, removing
// the 8-target UBO cap) followed by 4-joint skinning (`currJointMatrices` /
// `prevJointMatrices`), writing deformed vertex attributes once per primitive per frame
// so shadow, depth, main PBR, and velocity passes reuse the deformed buffer without
// re-evaluating skinning or morphing per render pass.
//
// Output `deformedVertices` layout per vertex (16 f32 = 64 bytes):
//   floats 0..3:   currPosition.xyz, 1.0
//   floats 4..7:   currNormal.xyz, 0.0
//   floats 8..11:  currTangent.xyz, handednessW
//   floats 12..15: prevPosition.xyz, 1.0

struct DeformParams {
  vertexCount: u32,
  morphTargetCount: u32,
  jointCount: u32,
  flags: u32, // bit 0: hasNormals, bit 1: hasTangents, bit 2: hasSkinning
};

@group(0) @binding(0) var<uniform> params: DeformParams;
@group(0) @binding(1) var<storage, read> basePositions: array<f32>;
@group(0) @binding(2) var<storage, read> baseNormals: array<f32>;
@group(0) @binding(3) var<storage, read> baseTangents: array<f32>;
@group(0) @binding(4) var<storage, read> morphDeltas: array<f32>;
@group(0) @binding(5) var<storage, read> currMorphWeights: array<f32>;
@group(0) @binding(6) var<storage, read> prevMorphWeights: array<f32>;
@group(0) @binding(7) var<storage, read> jointIndices: array<u32>;
@group(0) @binding(8) var<storage, read> jointWeights: array<f32>;
@group(0) @binding(9) var<storage, read> currJointMatrices: array<mat4x4<f32>>;
@group(0) @binding(10) var<storage, read> prevJointMatrices: array<mat4x4<f32>>;
@group(0) @binding(11) var<storage, read_write> deformedVertices: array<f32>;

const FLAG_HAS_NORMALS: u32 = 1u;
const FLAG_HAS_TANGENTS: u32 = 2u;
const FLAG_HAS_SKINNING: u32 = 4u;
const FLAG_PACK_SNORM10_10_10_2: u32 = 8u;
const FLOATS_PER_VERTEX_PER_TARGET: u32 = 12u;

fn quantizeSnorm10(v: f32) -> u32 {
  let clamped = clamp(v, -1.0, 1.0);
  let scaled = i32(round(clamped * 511.0));
  return u32(scaled) & 0x3ffu;
}

fn quantizeSnorm2(v: f32) -> u32 {
  if (v > 0.0) {
    return 1u;
  }
  if (v < 0.0) {
    return 3u;
  }
  return 0u;
}

fn packSnorm10_10_10_2(x: f32, y: f32, z: f32, w: f32) -> u32 {
  return quantizeSnorm10(x) |
    (quantizeSnorm10(y) << 10u) |
    (quantizeSnorm10(z) << 20u) |
    (quantizeSnorm2(w) << 30u);
}

fn safeNormalize(v: vec3<f32>, fallback: vec3<f32>) -> vec3<f32> {
  let lenSq = dot(v, v);
  if (lenSq > 1e-12) {
    return v * inverseSqrt(lenSq);
  }
  return fallback;
}

@compute @workgroup_size(256)
fn deformVertices(@builtin(global_invocation_id) gid: vec3<u32>) {
  let vid = gid.x;
  let vCount = params.vertexCount;
  if (vid >= vCount) {
    return;
  }

  let pBase = vid * 3u;
  var currPos = vec3<f32>(
    basePositions[pBase + 0u],
    basePositions[pBase + 1u],
    basePositions[pBase + 2u],
  );
  var prevPos = currPos;

  let hasNormals = (params.flags & FLAG_HAS_NORMALS) != 0u;
  let hasTangents = (params.flags & FLAG_HAS_TANGENTS) != 0u;
  let hasSkinning = (params.flags & FLAG_HAS_SKINNING) != 0u;

  var currNrm = vec3<f32>(0.0, 0.0, 1.0);
  if (hasNormals) {
    currNrm = vec3<f32>(
      baseNormals[pBase + 0u],
      baseNormals[pBase + 1u],
      baseNormals[pBase + 2u],
    );
  }

  var currTan = vec3<f32>(1.0, 0.0, 0.0);
  var tanW: f32 = 1.0;
  if (hasTangents) {
    let tBase = vid * 4u;
    currTan = vec3<f32>(
      baseTangents[tBase + 0u],
      baseTangents[tBase + 1u],
      baseTangents[tBase + 2u],
    );
    tanW = baseTangents[tBase + 3u];
  }

  // Unbounded morph target accumulation (matches WebGPUModelMorphTargets 12-float stride).
  let targetCount = params.morphTargetCount;
  let targetBlockFloats = vCount * FLOATS_PER_VERTEX_PER_TARGET;
  for (var t: u32 = 0u; t < targetCount; t = t + 1u) {
    let wCurr = currMorphWeights[t];
    let wPrev = prevMorphWeights[t];
    if (abs(wCurr) < 1e-7 && abs(wPrev) < 1e-7) {
      continue;
    }
    let dBase = t * targetBlockFloats + vid * FLOATS_PER_VERTEX_PER_TARGET;
    let dPos = vec3<f32>(
      morphDeltas[dBase + 0u],
      morphDeltas[dBase + 1u],
      morphDeltas[dBase + 2u],
    );
    currPos = currPos + wCurr * dPos;
    prevPos = prevPos + wPrev * dPos;

    if (hasNormals && abs(wCurr) >= 1e-7) {
      let dNrm = vec3<f32>(
        morphDeltas[dBase + 4u],
        morphDeltas[dBase + 5u],
        morphDeltas[dBase + 6u],
      );
      currNrm = currNrm + wCurr * dNrm;
    }
    if (hasTangents && abs(wCurr) >= 1e-7) {
      let dTan = vec3<f32>(
        morphDeltas[dBase + 8u],
        morphDeltas[dBase + 9u],
        morphDeltas[dBase + 10u],
      );
      currTan = currTan + wCurr * dTan;
    }
  }

  // 4-joint linear-blend skinning for current and previous poses.
  if (hasSkinning && params.jointCount > 0u) {
    let jBase = vid * 4u;
    let j0 = min(jointIndices[jBase + 0u], params.jointCount - 1u);
    let j1 = min(jointIndices[jBase + 1u], params.jointCount - 1u);
    let j2 = min(jointIndices[jBase + 2u], params.jointCount - 1u);
    let j3 = min(jointIndices[jBase + 3u], params.jointCount - 1u);

    let w0 = jointWeights[jBase + 0u];
    let w1 = jointWeights[jBase + 1u];
    let w2 = jointWeights[jBase + 2u];
    let w3 = jointWeights[jBase + 3u];

    let skinMatCurr =
      w0 * currJointMatrices[j0] +
      w1 * currJointMatrices[j1] +
      w2 * currJointMatrices[j2] +
      w3 * currJointMatrices[j3];

    let skinMatPrev =
      w0 * prevJointMatrices[j0] +
      w1 * prevJointMatrices[j1] +
      w2 * prevJointMatrices[j2] +
      w3 * prevJointMatrices[j3];

    currPos = (skinMatCurr * vec4<f32>(currPos, 1.0)).xyz;
    prevPos = (skinMatPrev * vec4<f32>(prevPos, 1.0)).xyz;

    if (hasNormals) {
      currNrm = (skinMatCurr * vec4<f32>(currNrm, 0.0)).xyz;
    }
    if (hasTangents) {
      currTan = (skinMatCurr * vec4<f32>(currTan, 0.0)).xyz;
    }
  }

  if (hasNormals) {
    currNrm = safeNormalize(currNrm, vec3<f32>(0.0, 0.0, 1.0));
  }
  if (hasTangents) {
    currTan = safeNormalize(currTan, vec3<f32>(1.0, 0.0, 0.0));
  }

  let outBase = vid * 16u;
  deformedVertices[outBase + 0u] = currPos.x;
  deformedVertices[outBase + 1u] = currPos.y;
  deformedVertices[outBase + 2u] = currPos.z;
  deformedVertices[outBase + 3u] = 1.0;

  deformedVertices[outBase + 4u] = currNrm.x;
  deformedVertices[outBase + 5u] = currNrm.y;
  deformedVertices[outBase + 6u] = currNrm.z;
  deformedVertices[outBase + 7u] = 0.0;

  deformedVertices[outBase + 8u] = currTan.x;
  deformedVertices[outBase + 9u] = currTan.y;
  deformedVertices[outBase + 10u] = currTan.z;
  deformedVertices[outBase + 11u] = tanW;

  deformedVertices[outBase + 12u] = prevPos.x;
  deformedVertices[outBase + 13u] = prevPos.y;
  deformedVertices[outBase + 14u] = prevPos.z;
  deformedVertices[outBase + 15u] = 1.0;
}

@group(0) @binding(0) var<uniform> unpackParams: DeformParams;
@group(0) @binding(1) var<storage, read> packedDeformed: array<f32>;
@group(0) @binding(2) var<storage, read_write> outPositions: array<f32>;
@group(0) @binding(3) var<storage, read_write> outNormals: array<f32>;
@group(0) @binding(4) var<storage, read_write> outTangents: array<f32>;

@compute @workgroup_size(256)
fn unpackDeformedStreams(@builtin(global_invocation_id) gid: vec3<u32>) {
  let vid = gid.x;
  if (vid >= unpackParams.vertexCount) {
    return;
  }
  let src = vid * 16u;
  let pDst = vid * 3u;
  outPositions[pDst + 0u] = packedDeformed[src + 0u];
  outPositions[pDst + 1u] = packedDeformed[src + 1u];
  outPositions[pDst + 2u] = packedDeformed[src + 2u];

  if ((unpackParams.flags & FLAG_PACK_SNORM10_10_10_2) != 0u) {
    let packedN = packSnorm10_10_10_2(
      packedDeformed[src + 4u],
      packedDeformed[src + 5u],
      packedDeformed[src + 6u],
      0.0,
    );
    let packedT = packSnorm10_10_10_2(
      packedDeformed[src + 8u],
      packedDeformed[src + 9u],
      packedDeformed[src + 10u],
      packedDeformed[src + 11u],
    );
    outNormals[vid] = bitcast<f32>(packedN);
    outTangents[vid] = bitcast<f32>(packedT);
  } else {
    outNormals[pDst + 0u] = packedDeformed[src + 4u];
    outNormals[pDst + 1u] = packedDeformed[src + 5u];
    outNormals[pDst + 2u] = packedDeformed[src + 6u];

    let tDst = vid * 4u;
    outTangents[tDst + 0u] = packedDeformed[src + 8u];
    outTangents[tDst + 1u] = packedDeformed[src + 9u];
    outTangents[tDst + 2u] = packedDeformed[src + 10u];
    outTangents[tDst + 3u] = packedDeformed[src + 11u];
  }
}
