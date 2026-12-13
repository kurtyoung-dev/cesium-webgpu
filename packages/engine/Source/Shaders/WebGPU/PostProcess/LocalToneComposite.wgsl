// Bilateral-grid local tone compressor preserving clouds and shadows in HDR.

struct LocalToneParams {
  dimsAndRange: vec4<f32>,
  shaping: vec4<f32>,
};

@group(0) @binding(0) var hdrColorTex: texture_2d<f32>;
@group(0) @binding(1) var<storage, read> gridData: array<i32>;
@group(0) @binding(2) var<uniform> params: LocalToneParams;

struct VertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

const GRID_X: i32 = 64;
const GRID_Y: i32 = 32;
const GRID_Z: i32 = 64;

@vertex
fn vertexMain(@builtin(vertex_index) vertexIndex: u32) -> VertexOutput {
  var out: VertexOutput;
  let x = f32(i32(vertexIndex & 1u) * 4 - 1);
  let y = f32(i32(vertexIndex >> 1u) * 4 - 1);
  out.position = vec4<f32>(x, y, 0.0, 1.0);
  out.uv = vec2<f32>(x * 0.5 + 0.5, 1.0 - (y * 0.5 + 0.5));
  return out;
}

fn readCell(gx: i32, gy: i32, gz: i32) -> vec2<f32> {
  let x = clamp(gx, 0, GRID_X - 1);
  let y = clamp(gy, 0, GRID_Y - 1);
  let z = clamp(gz, 0, GRID_Z - 1);
  let base = ((z * GRID_Y + y) * GRID_X + x) * 2;
  return vec2<f32>(f32(gridData[base]), f32(gridData[base + 1]));
}

fn sampleBlurredBilateral(u: f32, v: f32, zNorm: f32) -> f32 {
  let fx = u * f32(GRID_X) - 0.5;
  let fy = v * f32(GRID_Y) - 0.5;
  let fz = zNorm * f32(GRID_Z) - 0.5;
  let ix = i32(floor(fx));
  let iy = i32(floor(fy));
  let iz = i32(floor(fz));
  let tx = fx - f32(ix);
  let ty = fy - f32(iy);
  let tz = fz - f32(iz);

  var accNum: f32 = 0.0;
  var accDen: f32 = 0.0;
  for (var dz: i32 = -1; dz <= 1; dz++) {
    let wz = select(0.25, 0.5, dz == 0);
    for (var dy: i32 = -1; dy <= 1; dy++) {
      let wy = select(0.25, 0.5, dy == 0);
      for (var dx: i32 = -1; dx <= 1; dx++) {
        let wx = select(0.25, 0.5, dx == 0);
        let w = wx * wy * wz;
        let c000 = readCell(ix + dx, iy + dy, iz + dz);
        let c100 = readCell(ix + dx + 1, iy + dy, iz + dz);
        let c010 = readCell(ix + dx, iy + dy + 1, iz + dz);
        let c110 = readCell(ix + dx + 1, iy + dy + 1, iz + dz);
        let c001 = readCell(ix + dx, iy + dy, iz + dz + 1);
        let c101 = readCell(ix + dx + 1, iy + dy, iz + dz + 1);
        let c011 = readCell(ix + dx, iy + dy + 1, iz + dz + 1);
        let c111 = readCell(ix + dx + 1, iy + dy + 1, iz + dz + 1);
        let cz0 = mix(mix(c000, c100, tx), mix(c010, c110, tx), ty);
        let cz1 = mix(mix(c001, c101, tx), mix(c011, c111, tx), ty);
        let c = mix(cz0, cz1, tz) * (1.0 / 256.0);
        let fallbackZ = log2(max((f32(iz + dz) + tz + 0.5) / f32(GRID_Z), 1.0e-4));
        accNum += select(fallbackZ * w, c.x * w, c.y > 0.001);
        accDen += select(w, c.y * w, c.y > 0.001);
      }
    }
  }
  return accNum / max(accDen, 1.0e-4);
}

@fragment
fn fragmentMain(input: VertexOutput) -> @location(0) vec4<f32> {
  let dims = vec2<i32>(textureDimensions(hdrColorTex));
  let coord = clamp(vec2<i32>(input.uv * vec2<f32>(dims)), vec2<i32>(0), max(dims - vec2<i32>(1), vec2<i32>(0)));
  let color = textureLoad(hdrColorTex, coord, 0).rgb;
  let luma = max(dot(color, vec3<f32>(0.2126, 0.7152, 0.0722)), 1.0e-5);
  let logL = log2(luma);
  let zNorm = clamp((logL - params.dimsAndRange.z) * params.dimsAndRange.w, 0.0, 0.999);
  let baseLogL = sampleBlurredBilateral(input.uv.x, input.uv.y, zNorm);
  let detailLog = logL - baseLogL;
  let compressedBase =
    baseLogL * (1.0 - 0.35 * params.shaping.x) +
    params.shaping.z * max(-baseLogL, 0.0) * 0.25 -
    params.shaping.w * max(baseLogL, 0.0) * 0.22;
  let outLogL = compressedBase + detailLog * (1.0 + params.shaping.y);
  let scale = clamp(exp2(outLogL - logL), 0.15, 6.0);
  let blend = clamp(params.shaping.x, 0.0, 1.0);
  return vec4<f32>(mix(color, color * scale, blend), 1.0);
}
