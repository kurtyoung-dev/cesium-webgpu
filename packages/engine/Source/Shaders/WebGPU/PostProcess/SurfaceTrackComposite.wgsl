// Screen-space depth-reprojected composite for 2048x2048 toroidal snow/mud track deformation.

struct SurfaceTrackCompositeUniforms {
  inverseProjection: mat4x4<f32>,
  inverseViewRotation: mat4x4<f32>,
  // xyz: local east, w: gridSize (2048)
  eastAndSize: vec4<f32>,
  // xyz: local north, w: texelsPerMeter (4.0)
  northAndScale: vec4<f32>,
  // xyz: local up, w: depthMode (0=FwdZ, 1=Log, 2=RevZ)
  upAndMode: vec4<f32>,
  // xyz: sunDirWC, w: strength
  sunAndStrength: vec4<f32>,
  // x: near, y: far, z: logDepthFactor, w: reserved
  frustumBounds: vec4<f32>,
};

@group(0) @binding(0) var inputTex: texture_2d<f32>;
@group(0) @binding(1) var depthTex: texture_2d<f32>;
@group(0) @binding(2) var texSampler: sampler;
@group(0) @binding(3) var<storage, read> trackCells: array<u32>;
@group(0) @binding(4) var<uniform> cfg: SurfaceTrackCompositeUniforms;

struct VertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vertexMain(@builtin(vertex_index) vertexIndex: u32) -> VertexOutput {
  var out: VertexOutput;
  let x = f32(i32(vertexIndex & 1u) * 4 - 1);
  let y = f32(i32(vertexIndex >> 1u) * 4 - 1);
  out.position = vec4<f32>(x, y, 0.0, 1.0);
  out.uv = vec2<f32>(x * 0.5 + 0.5, 1.0 - (y * 0.5 + 0.5));
  return out;
}

fn loadTrackCell(ix: i32, iy: i32, size: i32) -> vec2<f32> {
  let cx = clamp(ix, 0, size - 1);
  let cy = clamp(iy, 0, size - 1);
  return unpack2x16float(trackCells[cy * size + cx]);
}

@fragment
fn fragmentMain(input: VertexOutput) -> @location(0) vec4<f32> {
  let uv = input.uv;
  let baseCol = textureSampleLevel(inputTex, texSampler, uv, 0.0).rgb;
  let strength = clamp(cfg.sunAndStrength.w, 0.0, 2.0);
  if (strength <= 1.0e-5) {
    return vec4<f32>(baseCol, 1.0);
  }

  let dims = vec2<i32>(textureDimensions(depthTex));
  let dCoord = clamp(vec2<i32>(uv * vec2<f32>(dims)), vec2<i32>(0), max(dims - vec2<i32>(1), vec2<i32>(0)));
  let rawDepth = textureLoad(depthTex, dCoord, 0).r;
  let mode = cfg.upAndMode.w;
  let isRev = mode > 1.5;
  let near = max(cfg.frustumBounds.x, 1.0e-3);
  let far = max(cfg.frustumBounds.y, near + 1.0);

  if (isRev) {
    if (rawDepth <= 1.0e-7) {
      return vec4<f32>(baseCol, 1.0);
    }
  } else if (rawDepth >= 0.999999) {
    return vec4<f32>(baseCol, 1.0);
  }

  var eyeZ: f32 = far;
  if (isRev) {
    let ratio = near / far;
    eyeZ = near / max(ratio + rawDepth * (1.0 - ratio), 1.0e-12);
  } else if (mode > 0.5) {
    eyeZ = (exp2(rawDepth * log2((far - near) + 1.0)) - 1.0) + near;
  } else {
    eyeZ = (near * far) / max(far - rawDepth * (far - near), 1.0e-6);
  }

  let ndc = vec2<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
  let eyeH = cfg.inverseProjection * vec4<f32>(ndc, select(0.0, 1.0, isRev), 1.0);
  let eyeRay = eyeH.xyz / max(abs(eyeH.w), 1.0e-7);
  let eyePos = eyeRay * (eyeZ / max(-eyeRay.z, 1.0e-4));
  let relWC = (cfg.inverseViewRotation * vec4<f32>(eyePos, 0.0)).xyz;

  let eastM = dot(relWC, cfg.eastAndSize.xyz);
  let northM = dot(relWC, cfg.northAndScale.xyz);
  let gridSizeF = max(cfg.eastAndSize.w, 1.0);
  let texPerM = max(cfg.northAndScale.w, 1.0);
  let halfExtM = (gridSizeF * 0.5) / texPerM;
  if (abs(eastM) >= halfExtM * 0.98 || abs(northM) >= halfExtM * 0.98) {
    return vec4<f32>(baseCol, 1.0);
  }

  let texF = (vec2<f32>(eastM, northM) + vec2<f32>(halfExtM)) * texPerM;
  let sizeI = i32(gridSizeF);
  let i0 = vec2<i32>(floor(texF));
  let f = texF - vec2<f32>(i0);
  let c00 = loadTrackCell(i0.x, i0.y, sizeI);
  let c10 = loadTrackCell(i0.x + 1, i0.y, sizeI);
  let c01 = loadTrackCell(i0.x, i0.y + 1, sizeI);
  let c11 = loadTrackCell(i0.x + 1, i0.y + 1, sizeI);
  let cur = mix(mix(c00, c10, f.x), mix(c01, c11, f.x), f.y);
  let mag = abs(cur.x) + cur.y;
  if (mag <= 1.0e-4) {
    return vec4<f32>(baseCol, 1.0);
  }

  let hL = c00.x + c00.y;
  let hR = c10.x + c10.y;
  let hD = c01.x + c01.y;
  let slopeScale = texPerM * 0.65;
  let nTrack = normalize(
    cfg.upAndMode.xyz -
    cfg.eastAndSize.xyz * ((hR - hL) * slopeScale) -
    cfg.northAndScale.xyz * ((hD - hL) * slopeScale),
  );
  let sunDir = normalize(cfg.sunAndStrength.xyz);
  let nDotL = clamp(dot(nTrack, sunDir), 0.0, 1.0);
  let distFade = 1.0 - smoothstep(halfExtM * 0.70, halfExtM * 0.98, max(abs(eastM), abs(northM)));
  let aoShade = 1.0 - clamp(-cur.x * 0.45 * strength * distFade, 0.0, 0.65);
  let bermLit = cur.y * (0.15 + 0.85 * nDotL) * 0.28 * strength * distFade;
  return vec4<f32>(baseCol * aoShade + vec3<f32>(bermLit * 0.94, bermLit * 0.97, bermLit), 1.0);
}
