// Compute-based atomic point-cloud splatting (Schuetz et al., "Rendering Point
// Clouds with Compute Shaders and Vertex Order Optimization", Computer Graphics
// Forum 2021 — Potree 2.0 High-Quality Splatting).
//
// Eliminates 2x2 pixel-quad helper-invocation waste on sub-1.5px dense point clouds:
//   Pass 1 (`clearSplatFramebuffer`): Clears the `atomic<u32>` depth visibility buffer
//          (to `0u` in Reverse-Z, `0xFFFFFFFFu` in Forward-Z) and the fixed-point HQS
//          RGB + weight accumulation buffer.
//   Pass 2 (`splatPointsDepth`): Projects RTE (`positionHigh`/`positionLow`) points,
//          rejects off-screen/clipped points, and updates the per-pixel winning depth
//          via `atomicMax` (Reverse-Z) or `atomicMin` (Forward-Z).
//   Pass 3 (`accumulatePointsHqs`): Accumulates RGBA8 colors for all points whose
//          projected NDC depth lies within `depthEpsilon` of the pixel's winning depth,
//          producing smooth anti-aliased surface colors without sorting.
//   Pass 4 (`resolvePointCloudSplats`): Normalizes accumulated RGB by weight and writes
//          the resolved RGBA texels into the output storage texture.

struct PointCloudSplatParams {
  mvpRelativeToEye: mat4x4<f32>,
  encodedCameraHigh: vec3<f32>,
  nearPlane: f32,
  encodedCameraLow: vec3<f32>,
  depthEpsilon: f32,
  width: u32,
  height: u32,
  pointCount: u32,
  reverseZ: u32,
  logDepthParams: vec4<f32>, // x = near, y = far, z = logDepthFactor, w = logDepthActive (> 0.5)
};

@group(0) @binding(0) var<uniform> u: PointCloudSplatParams;
@group(0) @binding(1) var<storage, read> positionsHigh: array<f32>;
@group(0) @binding(2) var<storage, read> positionsLow: array<f32>;
@group(0) @binding(3) var<storage, read> packedColors: array<u32>;
@group(0) @binding(4) var<storage, read_write> depthBuffer: array<atomic<u32>>;
@group(0) @binding(5) var<storage, read_write> accumBuffer: array<atomic<u32>>;
@group(0) @binding(6) var outTexture: texture_storage_2d<rgba8unorm, write>;

fn depthFloatToOrderedU32(ndcDepth01: f32) -> u32 {
  let clamped = clamp(ndcDepth01, 0.0, 1.0);
  // Quantize [0, 1] into [1 .. 0xFFFFFF01] using the largest exact IEEE-754 f32 < 2^32
  // (0xFFFFFF00 = 4294967040.0) so 0u and 0xFFFFFFFFu stay strictly outside the range.
  return 1u + u32(clamped * 4294967040.0);
}

fn projectAtomicSplatPoint(idx: u32) -> vec4<f32> {
  let base = idx * 3u;
  let posHigh = vec3<f32>(
    positionsHigh[base + 0u],
    positionsHigh[base + 1u],
    positionsHigh[base + 2u],
  );
  let posLow = vec3<f32>(
    positionsLow[base + 0u],
    positionsLow[base + 1u],
    positionsLow[base + 2u],
  );
  let posRTE = (posHigh - u.encodedCameraHigh) + (posLow - u.encodedCameraLow);
  let clip = u.mvpRelativeToEye * vec4<f32>(posRTE, 1.0);
  if (clip.w <= u.nearPlane) {
    return vec4<f32>(0.0, 0.0, 0.0, -1.0);
  }
  let nearL = max(u.logDepthParams.x, u.nearPlane);
  let farL = u.logDepthParams.y;
  if (u.logDepthParams.w > 0.5 && farL > nearL && clip.w > farL) {
    return vec4<f32>(0.0, 0.0, 0.0, -1.0);
  }
  let invW = 1.0 / clip.w;
  let ndc = clip.xyz * invW;
  if (abs(ndc.x) > 1.0 || abs(ndc.y) > 1.0) {
    return vec4<f32>(0.0, 0.0, 0.0, -1.0);
  }
  var depth01 = ndc.z;
  if (u.logDepthParams.w > 0.5) {
    let dLog = clamp(
      log2(max((clip.w - nearL) + 1.0, 1.0)) * u.logDepthParams.z,
      0.0,
      1.0,
    );
    depth01 = select(dLog, 1.0 - dLog, u.reverseZ != 0u);
  } else if (ndc.z < 0.0 || ndc.z > 1.0) {
    return vec4<f32>(0.0, 0.0, 0.0, -1.0);
  }
  let px = min(u32((ndc.x * 0.5 + 0.5) * f32(u.width)), u.width - 1u);
  let py = min(u32((0.5 - ndc.y * 0.5) * f32(u.height)), u.height - 1u);
  return vec4<f32>(f32(px), f32(py), depth01, 1.0);
}

@compute @workgroup_size(256)
fn clearSplatFramebuffer(@builtin(global_invocation_id) gid: vec3<u32>) {
  let pixelIdx = gid.x;
  let totalPixels = u.width * u.height;
  if (pixelIdx >= totalPixels) {
    return;
  }

  let clearDepth = select(0xffffffffu, 0u, u.reverseZ != 0u);
  atomicStore(&depthBuffer[pixelIdx], clearDepth);

  let accBase = pixelIdx * 4u;
  atomicStore(&accumBuffer[accBase + 0u], 0u);
  atomicStore(&accumBuffer[accBase + 1u], 0u);
  atomicStore(&accumBuffer[accBase + 2u], 0u);
  atomicStore(&accumBuffer[accBase + 3u], 0u);
}

@compute @workgroup_size(256)
fn splatPointsDepth(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx = gid.x;
  if (idx >= u.pointCount) {
    return;
  }

  let proj = projectAtomicSplatPoint(idx);
  if (proj.w < 0.0) {
    return;
  }
  let pixelIdx = u32(proj.y) * u.width + u32(proj.x);
  let depthKey = depthFloatToOrderedU32(proj.z);
  if (u.reverseZ != 0u) {
    atomicMax(&depthBuffer[pixelIdx], depthKey);
  } else {
    atomicMin(&depthBuffer[pixelIdx], depthKey);
  }
}

@compute @workgroup_size(256)
fn accumulatePointsHqs(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx = gid.x;
  if (idx >= u.pointCount) {
    return;
  }

  let proj = projectAtomicSplatPoint(idx);
  if (proj.w < 0.0) {
    return;
  }
  let pixelIdx = u32(proj.y) * u.width + u32(proj.x);

  let winningDepth = atomicLoad(&depthBuffer[pixelIdx]);
  let myDepth = depthFloatToOrderedU32(proj.z);
  let epsTicks = u32(clamp(u.depthEpsilon, 0.0, 0.05) * 4294967040.0);

  var accept = false;
  if (u.reverseZ != 0u) {
    accept =
      winningDepth > 0u &&
      (myDepth >= winningDepth || (winningDepth - myDepth) <= epsTicks);
  } else {
    accept =
      winningDepth < 0xffffffffu &&
      (myDepth <= winningDepth || (myDepth - winningDepth) <= epsTicks);
  }

  if (!accept) {
    return;
  }

  let rgba = packedColors[idx];
  let r = rgba & 0xffu;
  let g = (rgba >> 8u) & 0xffu;
  let b = (rgba >> 16u) & 0xffu;
  let a = max(1u, (rgba >> 24u) & 0xffu);

  let accBase = pixelIdx * 4u;
  atomicAdd(&accumBuffer[accBase + 0u], r * a);
  atomicAdd(&accumBuffer[accBase + 1u], g * a);
  atomicAdd(&accumBuffer[accBase + 2u], b * a);
  atomicAdd(&accumBuffer[accBase + 3u], a);
}

@compute @workgroup_size(16, 16)
fn resolvePointCloudSplats(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= u.width || gid.y >= u.height) {
    return;
  }

  let pixelIdx = gid.y * u.width + gid.x;
  let accBase = pixelIdx * 4u;
  let totalWeight = atomicLoad(&accumBuffer[accBase + 3u]);

  var outColor = vec4<f32>(0.0, 0.0, 0.0, 0.0);
  if (totalWeight > 0u) {
    let invW = 1.0 / (f32(totalWeight) * 255.0);
    let r = f32(atomicLoad(&accumBuffer[accBase + 0u])) * invW;
    let g = f32(atomicLoad(&accumBuffer[accBase + 1u])) * invW;
    let b = f32(atomicLoad(&accumBuffer[accBase + 2u])) * invW;
    outColor = vec4<f32>(clamp(vec3<f32>(r, g, b), vec3<f32>(0.0), vec3<f32>(1.0)), 1.0);
  }

  textureStore(outTexture, vec2<i32>(i32(gid.x), i32(gid.y)), outColor);
}
