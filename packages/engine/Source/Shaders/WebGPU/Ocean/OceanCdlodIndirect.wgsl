// GPU candidate culling and stream compaction for the whole-Earth WGS84
// ellipsoidal ocean CDLOD quadtree (`OceanSurface.wgsl` `@binding(12)`).
//
// Evaluates up to 1,024 80-byte `OceanCdlodNode` candidates in dual-float
// relative-to-eye (RTE) coordinates against up to six camera-relative frustum
// half-spaces, the WGS84 ellipsoidal horizon tangent cone/plane, and an
// optional equirectangular hydrography water-occupancy texture, compacting
// visible ocean patches into `compactBuf` and writing `DrawIndexedIndirectArgs`
// (`instanceCount` via `atomicAdd`) with zero CPU readback.

struct OceanCdlodNode {
  centerHighAndLevel: vec4<f32>,
  centerLowAndPad: vec4<f32>,
  geoRect: vec4<f32>,
  morphAndRelCam: vec4<f32>,
  cornerHeights: vec4<f32>,
};

struct CdlodCandidateBuffer {
  nodes: array<OceanCdlodNode, 1024>,
};

struct CdlodCompactBuffer {
  nodes: array<OceanCdlodNode, 1024>,
};

struct DrawIndexedIndirectArgs {
  indexCount: u32,
  instanceCount: atomic<u32>,
  firstIndex: u32,
  baseVertex: i32,
  firstInstance: u32,
};

struct OceanCdlodCullParams {
  candidateCount: u32,
  maxOutputNodes: u32,
  indexCount: u32,
  frustumPlaneCount: u32,
  horizonCullEnabled: u32,
  landMaskEnabled: u32,
  hydroTexWidth: u32,
  hydroTexHeight: u32,
  cameraHighX: f32,
  cameraHighY: f32,
  cameraHighZ: f32,
  waveMarginMeters: f32,
  cameraLowX: f32,
  cameraLowY: f32,
  cameraLowZ: f32,
  minWaterOccupancy: f32,
  plane0X: f32,
  plane0Y: f32,
  plane0Z: f32,
  plane0W: f32,
  plane1X: f32,
  plane1Y: f32,
  plane1Z: f32,
  plane1W: f32,
  plane2X: f32,
  plane2Y: f32,
  plane2Z: f32,
  plane2W: f32,
  plane3X: f32,
  plane3Y: f32,
  plane3Z: f32,
  plane3W: f32,
  plane4X: f32,
  plane4Y: f32,
  plane4Z: f32,
  plane4W: f32,
  plane5X: f32,
  plane5Y: f32,
  plane5Z: f32,
  plane5W: f32,
};

@group(0) @binding(0) var<storage, read> candidateBuf: CdlodCandidateBuffer;
@group(0) @binding(1) var<storage, read_write> compactBuf: CdlodCompactBuffer;
@group(0) @binding(2) var<storage, read_write> indirectArgs: DrawIndexedIndirectArgs;
@group(0) @binding(3) var<uniform> params: OceanCdlodCullParams;
@group(0) @binding(4) var hydroOccupancyTex: texture_2d<f32>;

const PI: f32 = 3.14159265358979323846;
const TWO_PI: f32 = 6.28318530717958647692;
const HALF_PI: f32 = 1.57079632679489661923;
const WGS84_A: f32 = 6378137.0;

fn maxF(a: f32, b: f32) -> f32 { return select(b, a, a > b); }
fn minF(a: f32, b: f32) -> f32 { return select(b, a, a < b); }
fn clampF(x: f32, lo: f32, hi: f32) -> f32 { return minF(maxF(x, lo), hi); }
fn minI(a: i32, b: i32) -> i32 { return select(b, a, a < b); }
fn maxI(a: i32, b: i32) -> i32 { return select(b, a, a > b); }

fn dot3(a: vec3<f32>, b: vec3<f32>) -> f32 {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

fn planeSignedDist(nx: f32, ny: f32, nz: f32, pw: f32, p: vec3<f32>) -> f32 {
  return nx * p.x + ny * p.y + nz * p.z + pw;
}

fn sampleOccupancyLonLat(lonRad: f32, latRad: f32) -> f32 {
  let w = select(1, i32(params.hydroTexWidth), params.hydroTexWidth > 0u);
  let h = select(1, i32(params.hydroTexHeight), params.hydroTexHeight > 0u);
  let wrappedU = (lonRad + PI) / TWO_PI;
  let u = wrappedU - floor(wrappedU);
  let v = clampF((latRad + HALF_PI) / PI, 0.0, 0.999999);
  let tx = maxI(0, minI(w - 1, i32(floor(u * f32(w)))));
  let ty = maxI(0, minI(h - 1, i32(floor(v * f32(h)))));
  return textureLoad(hydroOccupancyTex, vec2<i32>(tx, ty), 0).r;
}

@compute @workgroup_size(1, 1, 1)
fn resetCdlodIndirectArgs(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x == 0u) {
    indirectArgs.indexCount = params.indexCount;
    atomicStore(&indirectArgs.instanceCount, 0u);
    indirectArgs.firstIndex = 0u;
    indirectArgs.baseVertex = 0;
    indirectArgs.firstInstance = 0u;
  }
}

@compute @workgroup_size(64, 1, 1)
fn cullAndCompactCdlodNodes(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx = gid.x;
  if (idx >= params.candidateCount || idx >= 1024u) {
    return;
  }

  let node = candidateBuf.nodes[idx];
  let camHigh = vec3<f32>(params.cameraHighX, params.cameraHighY, params.cameraHighZ);
  let camLow = vec3<f32>(params.cameraLowX, params.cameraLowY, params.cameraLowZ);
  let anchorRelEye =
    (node.centerHighAndLevel.xyz - camHigh) +
    (node.centerLowAndPad.xyz - camLow);

  let centerLon = node.geoRect.x;
  let centerLat = node.geoRect.y;
  let spanLon = abs(node.geoRect.z);
  let spanLat = abs(node.geoRect.w);
  let cosLat = maxF(0.05, cos(centerLat));
  let halfLonM = 0.5 * spanLon * cosLat * WGS84_A;
  let halfLatM = 0.5 * spanLat * WGS84_A;
  let boundRadius =
    sqrt(halfLonM * halfLonM + halfLatM * halfLatM) * 1.1 +
    maxF(0.0, params.waveMarginMeters);

  var visible = true;
  let pc = params.frustumPlaneCount;
  if (pc >= 1u && planeSignedDist(params.plane0X, params.plane0Y, params.plane0Z, params.plane0W, anchorRelEye) < -boundRadius) {
    visible = false;
  }
  if (pc >= 2u && planeSignedDist(params.plane1X, params.plane1Y, params.plane1Z, params.plane1W, anchorRelEye) < -boundRadius) {
    visible = false;
  }
  if (pc >= 3u && planeSignedDist(params.plane2X, params.plane2Y, params.plane2Z, params.plane2W, anchorRelEye) < -boundRadius) {
    visible = false;
  }
  if (pc >= 4u && planeSignedDist(params.plane3X, params.plane3Y, params.plane3Z, params.plane3W, anchorRelEye) < -boundRadius) {
    visible = false;
  }
  if (pc >= 5u && planeSignedDist(params.plane4X, params.plane4Y, params.plane4Z, params.plane4W, anchorRelEye) < -boundRadius) {
    visible = false;
  }
  if (pc >= 6u && planeSignedDist(params.plane5X, params.plane5Y, params.plane5Z, params.plane5W, anchorRelEye) < -boundRadius) {
    visible = false;
  }

  if (visible && params.horizonCullEnabled != 0u) {
    let nUp = vec3<f32>(
      cos(centerLat) * cos(centerLon),
      cos(centerLat) * sin(centerLon),
      sin(centerLat),
    );
    let camDotNormal = -dot3(anchorRelEye, nUp);
    let camDist = sqrt(dot3(anchorRelEye, anchorRelEye));
    let curvatureSlack = boundRadius * (1.25 + camDist / WGS84_A);
    if (camDotNormal + curvatureSlack < 0.0) {
      visible = false;
    }
  }

  if (visible && params.landMaskEnabled != 0u) {
    if (node.centerLowAndPad.w < 0.0) {
      visible = false;
    } else if (params.hydroTexWidth > 0u && params.hydroTexHeight > 0u) {
      let halfLon = 0.45 * spanLon;
      let halfLat = 0.45 * spanLat;
      let c0 = sampleOccupancyLonLat(centerLon, centerLat);
      let c1 = sampleOccupancyLonLat(centerLon - halfLon, clampF(centerLat - halfLat, -HALF_PI, HALF_PI));
      let c2 = sampleOccupancyLonLat(centerLon + halfLon, clampF(centerLat - halfLat, -HALF_PI, HALF_PI));
      let c3 = sampleOccupancyLonLat(centerLon - halfLon, clampF(centerLat + halfLat, -HALF_PI, HALF_PI));
      let c4 = sampleOccupancyLonLat(centerLon + halfLon, clampF(centerLat + halfLat, -HALF_PI, HALF_PI));
      let maxOcc = maxF(c0, maxF(maxF(c1, c2), maxF(c3, c4)));
      if (maxOcc < params.minWaterOccupancy) {
        visible = false;
      }
    }
  }

  if (visible) {
    let slot = atomicAdd(&indirectArgs.instanceCount, 1u);
    if (slot < params.maxOutputNodes && slot < 1024u) {
      compactBuf.nodes[slot] = node;
    }
  }
}
