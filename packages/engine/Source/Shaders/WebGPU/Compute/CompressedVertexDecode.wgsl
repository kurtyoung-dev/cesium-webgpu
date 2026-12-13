// CompressedVertexDecode.wgsl — Unpacks Cesium AttributeCompression oct-encoded
// normals/tangents and 12-bit compressed texture coordinates into GPU-resident
// vertex attribute storage buffers without CPU decompression readback.

struct CompressedDecodeParams {
  vertexCount: u32,
  rangeMax: f32,
  modeFlags: u32, // bit 0 = decode direction (normal/tangent), bit 1 = decode ST UV
  pad0: u32,
};

struct CompressedVertexInput {
  encodedDirX: f32,
  encodedDirY: f32,
  encodedSt: f32,
  pad0: f32,
};

@group(0) @binding(0) var<uniform> params: CompressedDecodeParams;
@group(0) @binding(1) var<storage, read> srcVerts: array<CompressedVertexInput>;
@group(0) @binding(2) var<storage, read_write> outNormals: array<vec4<f32>>;
@group(0) @binding(3) var<storage, read_write> outUvs: array<vec2<f32>>;

fn octDecodeInRange(xVal: f32, yVal: f32, rangeMax: f32) -> vec3<f32> {
  let invHalf = 2.0 / max(1.0, rangeMax);
  var nx = clamp(xVal, 0.0, rangeMax) * invHalf - 1.0;
  var ny = clamp(yVal, 0.0, rangeMax) * invHalf - 1.0;
  let nz = 1.0 - (abs(nx) + abs(ny));
  if (nz < 0.0) {
    let oldX = nx;
    let sx = select(-1.0, 1.0, oldX >= 0.0);
    let sy = select(-1.0, 1.0, ny >= 0.0);
    nx = (1.0 - abs(ny)) * sx;
    ny = (1.0 - abs(oldX)) * sy;
  }
  return normalize(vec3<f32>(nx, ny, nz));
}

fn decodeCompressedSt(compressed: f32) -> vec2<f32> {
  let xInt = floor(compressed / 4096.0);
  let u = xInt / 4095.0;
  let v = (compressed - xInt * 4096.0) / 4095.0;
  return vec2<f32>(u, v);
}

@compute @workgroup_size(64)
fn decodeCompressedVertices(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx = gid.x;
  if (idx >= params.vertexCount) {
    return;
  }

  let v = srcVerts[idx];
  if ((params.modeFlags & 1u) != 0u) {
    let decoded = octDecodeInRange(v.encodedDirX, v.encodedDirY, params.rangeMax);
    outNormals[idx] = vec4<f32>(decoded, 0.0);
  }
  if ((params.modeFlags & 2u) != 0u) {
    outUvs[idx] = decodeCompressedSt(v.encodedSt);
  }
}
