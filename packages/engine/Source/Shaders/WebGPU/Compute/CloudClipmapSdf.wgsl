// Core-spec rgba8unorm 3-pass separable metric anisotropic 3D Signed Distance
// Field over the 32x32x16 brick atlas (slices 0..7 = Ring 0, 8..15 = Ring 1).
//
// Why metric anisotropic instead of isotropic brick count:
//   Horizontal brick width is 2,500 m (Ring 0) / 12,500 m (Ring 1), whereas
//   non-linear Z-warping (h(z) = 16000 * pow(z/32, 1.65)) creates vertical
//   brick heights from 518 m (oz=0) to 3,167 m (oz=7). Storing exact
//   face-to-face world-space gaps eliminates vertical tunneling while allowing
//   tight horizontal sphere-tracing across empty sky.
//
// Packed rgba8unorm channels:
//   .r = exact 2D horizontal face-to-face empty gap (meters / 32000.0)
//   .g = exact downward vertical face-to-face empty gap in column (meters / 16000.0)
//   .b = exact upward vertical face-to-face empty gap in column (meters / 16000.0)
//   .a = max dimensionalProfile inside the 4x4x4 brick (0 = empty)

struct CloudClipmapSdfParams {
  // xy = Ring 0 minBrickXY (floor((centerGridXY - 64) / 4))
  // zw = Ring 1 minBrickXY
  ringMinBricks: vec4<i32>,
  // x = Ring 0 brick meters (2500), y = Ring 1 brick meters (12500),
  // z = maxHeightM (16000), w = warpExp (1.65)
  ringBrickAndWarp: vec4<f32>,
  // xyz = active wind-slot mask (1.0 when grid.windWeights[i] > 0, else 0.0);
  // all-zero falls back to (1,1,1) for neutral-default safety.
  activeWindMask: vec4<f32>,
};

@group(0) @binding(0) var<uniform> sdfParams: CloudClipmapSdfParams;
@group(0) @binding(1) var sdfSrcTex: texture_3d<f32>;
@group(0) @binding(2) var sdfDstTex: texture_storage_3d<rgba8unorm, write>;

const OCC_XY: i32 = 32;
const OCC_Z: i32 = 8;
const MAX_HORIZ_M: f32 = 32000.0;
const MAX_VERT_M: f32 = 16000.0;

fn wrapBrick(v: i32) -> i32 {
  return ((v % OCC_XY) + OCC_XY) % OCC_XY;
}

fn brickMinHeightM(oz: i32) -> f32 {
  let maxH = sdfParams.ringBrickAndWarp.z;
  let warp = sdfParams.ringBrickAndWarp.w;
  return maxH * pow(f32(oz) / f32(OCC_Z), warp);
}

fn brickMaxHeightM(oz: i32) -> f32 {
  let maxH = sdfParams.ringBrickAndWarp.z;
  let warp = sdfParams.ringBrickAndWarp.w;
  return maxH * pow(f32(oz + 1) / f32(OCC_Z), warp);
}

// Pass 0: Reduce active wind-channel slices only (all-zero mask falls back to
// all 3 channels for neutral-default safety) so an unrefreshed spare wind slot
// cannot poison empty-space skipping.
@compute @workgroup_size(4, 4, 4)
fn initBrickSdf(@builtin(global_invocation_id) gid: vec3<u32>) {
  let ox = i32(gid.x);
  let oy = i32(gid.y);
  let ozAll = i32(gid.z);
  if (ox >= OCC_XY || oy >= OCC_XY || ozAll >= OCC_Z * 2) {
    return;
  }
  let base = vec3<i32>(ox * 4, oy * 4, ozAll * 4);
  let rawMask = max(sdfParams.activeWindMask.xyz, vec3<f32>(0.0));
  let chMask = select(vec3<f32>(1.0), rawMask, (rawMask.x + rawMask.y + rawMask.z) > 0.0);
  var maxD: f32 = 0.0;
  for (var dz: i32 = 0; dz < 4; dz = dz + 1) {
    for (var dy: i32 = 0; dy < 4; dy = dy + 1) {
      for (var dx: i32 = 0; dx < 4; dx = dx + 1) {
        let v = textureLoad(sdfSrcTex, base + vec3<i32>(dx, dy, dz), 0).rgb * chMask;
        maxD = max(maxD, max(v.r, max(v.g, v.b)));
      }
    }
  }
  // The first nonzero unorm code (1/255) must block empty-space rejection.
  let occupied = maxD > 0.0;
  let initDist = select(1.0, 0.0, occupied);
  textureStore(
    sdfDstTex,
    vec3<i32>(ox, oy, ozAll),
    vec4<f32>(initDist, initDist, initDist, maxD),
  );
}

// Pass 1: Non-periodic 1D X-axis distance sweep (occScratch -> occAtlas).
// Unwraps logical lx in [0..31] from ringMinBrickX so east/west horizons never wrap.
@compute @workgroup_size(8, 4, 2)
fn sweepSdfX(@builtin(global_invocation_id) gid: vec3<u32>) {
  let lx = i32(gid.x);
  let ly = i32(gid.y);
  let ozAll = i32(gid.z);
  if (lx >= OCC_XY || ly >= OCC_XY || ozAll >= OCC_Z * 2) {
    return;
  }
  let isRing1 = ozAll >= OCC_Z;
  let minBx = select(sdfParams.ringMinBricks.x, sdfParams.ringMinBricks.z, isRing1);
  let minBy = select(sdfParams.ringMinBricks.y, sdfParams.ringMinBricks.w, isRing1);
  let brickM = select(sdfParams.ringBrickAndWarp.x, sdfParams.ringBrickAndWarp.y, isRing1);

  let tx = wrapBrick(minBx + lx);
  let ty = wrapBrick(minBy + ly);
  let selfVal = textureLoad(sdfSrcTex, vec3<i32>(tx, ty, ozAll), 0);

  var bestXBricks: i32 = 64;
  if (selfVal.a > 0.0) {
    bestXBricks = 0;
  } else {
    for (var kx: i32 = 0; kx < OCC_XY; kx = kx + 1) {
      let qx = wrapBrick(minBx + kx);
      let occA = textureLoad(sdfSrcTex, vec3<i32>(qx, ty, ozAll), 0).a;
      if (occA > 0.0) {
        bestXBricks = min(bestXBricks, abs(lx - kx));
      }
    }
  }
  // Store exact horizontal X distance in bricks normalized by 32.0 for Pass 2.
  let xNorm = clamp(f32(bestXBricks) / 32.0, 0.0, 1.0);
  // Also precompute 1D face gap in case Pass 2 sees no Y improvement.
  let _unused = brickM;
  textureStore(
    sdfDstTex,
    vec3<i32>(tx, ty, ozAll),
    vec4<f32>(xNorm, selfVal.g, selfVal.b, selfVal.a),
  );
}

// Pass 2: Non-periodic exact 2D Euclidean face-to-face horizontal distance
// (occAtlas -> occScratch). Scans unwrapped ly in [0..31] so north/south never wrap.
@compute @workgroup_size(8, 4, 2)
fn sweepSdfY(@builtin(global_invocation_id) gid: vec3<u32>) {
  let lx = i32(gid.x);
  let ly = i32(gid.y);
  let ozAll = i32(gid.z);
  if (lx >= OCC_XY || ly >= OCC_XY || ozAll >= OCC_Z * 2) {
    return;
  }
  let isRing1 = ozAll >= OCC_Z;
  let minBx = select(sdfParams.ringMinBricks.x, sdfParams.ringMinBricks.z, isRing1);
  let minBy = select(sdfParams.ringMinBricks.y, sdfParams.ringMinBricks.w, isRing1);
  let brickM = select(sdfParams.ringBrickAndWarp.x, sdfParams.ringBrickAndWarp.y, isRing1);

  let tx = wrapBrick(minBx + lx);
  let ty = wrapBrick(minBy + ly);
  let selfVal = textureLoad(sdfSrcTex, vec3<i32>(tx, ty, ozAll), 0);

  var bestGapM: f32 = MAX_HORIZ_M;
  if (selfVal.a > 0.0) {
    bestGapM = 0.0;
  } else {
    for (var ky: i32 = 0; ky < OCC_XY; ky = ky + 1) {
      let qy = wrapBrick(minBy + ky);
      let rowVal = textureLoad(sdfSrcTex, vec3<i32>(tx, qy, ozAll), 0);
      let dxBricks = round(rowVal.r * 32.0);
      if (dxBricks < 31.5) {
        let dyBricks = f32(abs(ly - ky));
        // Face-to-face gap between axis-aligned bricks (adjacent = 0 m along touching axis).
        let gx = max(dxBricks - 1.0, 0.0) * brickM;
        let gy = max(dyBricks - 1.0, 0.0) * brickM;
        bestGapM = min(bestGapM, sqrt(gx * gx + gy * gy));
      }
    }
  }
  textureStore(
    sdfDstTex,
    vec3<i32>(tx, ty, ozAll),
    vec4<f32>(clamp(bestGapM / MAX_HORIZ_M, 0.0, 1.0), selfVal.g, selfVal.b, selfVal.a),
  );
}

// Pass 3: Exact non-linear Z-warp vertical face-to-face column gaps (occScratch -> occAtlas).
@compute @workgroup_size(4, 4, 4)
fn sweepSdfZ(@builtin(global_invocation_id) gid: vec3<u32>) {
  let tx = i32(gid.x);
  let ty = i32(gid.y);
  let ozAll = i32(gid.z);
  if (tx >= OCC_XY || ty >= OCC_XY || ozAll >= OCC_Z * 2) {
    return;
  }
  let ringBaseZ = select(0, OCC_Z, ozAll >= OCC_Z);
  let oz = ozAll - ringBaseZ;
  let selfVal = textureLoad(sdfSrcTex, vec3<i32>(tx, ty, ozAll), 0);
  let hMinSelf = brickMinHeightM(oz);
  let hMaxSelf = brickMaxHeightM(oz);

  var downGapM: f32 = MAX_VERT_M;
  var upGapM: f32 = MAX_VERT_M;
  if (selfVal.a > 0.0) {
    downGapM = 0.0;
    upGapM = 0.0;
  } else {
    for (var kz: i32 = 0; kz < OCC_Z; kz = kz + 1) {
      let occA = textureLoad(sdfSrcTex, vec3<i32>(tx, ty, ringBaseZ + kz), 0).a;
      if (occA > 0.0) {
        if (kz < oz) {
          downGapM = min(downGapM, max(hMinSelf - brickMaxHeightM(kz), 0.0));
        } else if (kz > oz) {
          upGapM = min(upGapM, max(brickMinHeightM(kz) - hMaxSelf, 0.0));
        }
      }
    }
  }
  textureStore(
    sdfDstTex,
    vec3<i32>(tx, ty, ozAll),
    vec4<f32>(
      selfVal.r,
      clamp(downGapM / MAX_VERT_M, 0.0, 1.0),
      clamp(upGapM / MAX_VERT_M, 0.0, 1.0),
      selfVal.a,
    ),
  );
}
