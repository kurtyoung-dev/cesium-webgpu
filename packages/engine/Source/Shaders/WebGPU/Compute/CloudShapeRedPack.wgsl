// Packs 4 horizontal red texels per u32 into 256-byte-aligned rows for copyBufferToTexture.

@group(0) @binding(0) var sourceMip: texture_3d<f32>;
@group(0) @binding(1) var<storage, read_write> redWords: array<u32>;

@compute @workgroup_size(4, 4, 4)
fn packCloudShapeRed(@builtin(global_invocation_id) id: vec3<u32>) {
  let size = textureDimensions(sourceMip);
  let firstX = 4u * id.x;
  if (firstX >= size.x || id.y >= size.y || id.z >= size.z) {
    return;
  }
  var word = 0u;
  for (var i = 0u; i < 4u && firstX + i < size.x; i++) {
    let point = vec3<i32>(vec3<u32>(firstX + i, id.y, id.z));
    let value = textureLoad(sourceMip, point, 0).r;
    word |= u32(clamp(round(value * 255.0), 0.0, 255.0)) << (8u * i);
  }
  let rowWords = ((size.x + 255u) / 256u) * 64u;
  redWords[(id.z * size.y + id.y) * rowWords + id.x] = word;
}
