// Two-pass separable 1D parabolic-envelope 2D Euclidean distance transform and
// central-difference bathymetry slope/hazard compute baker for toroidal
// hydrography clipmap rings and L-strips (<= 1024x1024).
// Resource floors: 3 storage textures (<= 4), 12,288 B workgroup LDS (<= 16 KiB).

struct WaterClipmapBakeParams {
  width: u32, height: u32, sdfRadiusTexels: u32, applySdf: u32,
  bathyWidth: u32, bathyHeight: u32, hasRgba: u32, envelopeRadius: u32,
  sxMeters: f32, latMeters: f32, defaultDepthMeters: f32, _pad0: f32,
};

@group(0) @binding(0) var srcHydro: texture_2d<f32>;
@group(0) @binding(1) var srcBathy: texture_2d<f32>;
@group(0) @binding(2) var edtHorizTex: texture_2d<f32>;
@group(0) @binding(3) var edtHorizOut: texture_storage_2d<rg32float, write>;
@group(0) @binding(4) var dstHydro: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(5) var dstBathy: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(6) var<uniform> params: WaterClipmapBakeParams;

const NONE_LEFT: u32 = 0u;
const NONE_RIGHT: u32 = 65535u;
const INF_DIST_SQ: f32 = 1.0e12;

var<workgroup> sFloatA: array<f32, 1024>;
var<workgroup> sFloatB: array<f32, 1024>;
var<workgroup> sScanA: array<u32, 256>;
var<workgroup> sScanB: array<u32, 256>;
var<workgroup> sScanC: array<u32, 256>;
var<workgroup> sScanD: array<u32, 256>;

fn minF(a: f32, b: f32) -> f32 { return select(b, a, a < b); }
fn maxF(a: f32, b: f32) -> f32 { return select(b, a, a > b); }
fn clampF(x: f32, lo: f32, hi: f32) -> f32 { return minF(maxF(x, lo), hi); }
fn minI(a: i32, b: i32) -> i32 { return select(b, a, a < b); }
fn maxI(a: i32, b: i32) -> i32 { return select(b, a, a > b); }
fn minU(a: u32, b: u32) -> u32 { return select(b, a, a < b); }
fn maxU(a: u32, b: u32) -> u32 { return select(b, a, a > b); }

fn evalHydroCoverage(rawCov: f32, typeCode: u32, bestToDrySq: f32, bestToWetSq: f32) -> f32 {
  let rad = params.sdfRadiusTexels;
  if (params.applySdf == 2u && rad > 0u && params.width > 1u && params.height > 1u) {
    if (rawCov < 0.5 || typeCode > 1u) {
      return clampF(rawCov, 0.0, 1.0);
    }
    let radF = f32(rad);
    let d = sqrt(minF(bestToDrySq, (radF + 1.0) * (radF + 1.0)));
    if (d > radF) {
      return clampF(rawCov, 0.0, 1.0);
    }
    let wetRamp = clampF(0.51 + 0.49 * clampF((d - 0.5) / radF, 0.0, 1.0), 0.51, 1.0);
    return minF(clampF(rawCov, 0.0, 1.0), wetRamp);
  }
  let isBinary = rawCov <= 0.0001 || rawCov >= 0.9999;
  if (params.applySdf != 0u && rad > 0u && params.width > 1u && params.height > 1u && isBinary) {
    let maxSq = f32((rad + 1u) * (rad + 1u));
    let rawBest = select(bestToWetSq, bestToDrySq, rawCov >= 0.5);
    let d = sqrt(minF(rawBest, maxSq));
    let radF = f32(rad);
    let ramped = clampF(0.5 + select(-0.5, 0.5, rawCov >= 0.5) * ((d - 0.5) / radF), 0.0, 1.0);
    return select(ramped, rawCov, d > radF);
  }
  return clampF(rawCov, 0.0, 1.0);
}

fn sampleBathyDepth(px: i32, py: i32, fallbackHydroR: f32) -> f32 {
  let bw = i32(params.bathyWidth);
  let bh = i32(params.bathyHeight);
  if (bw > 0 && bh > 0) {
    if ((params.hasRgba & 2u) != 0u) { return maxF(0.0, textureLoad(srcBathy, vec2<i32>(px, py), 0).r); }
    let fx = ((f32(px) + 0.5) / f32(params.width)) * f32(maxI(0, bw - 1));
    let fy = ((f32(py) + 0.5) / f32(params.height)) * f32(maxI(0, bh - 1));
    let ix = maxI(0, minI(bw - 1, i32(floor(fx))));
    let iy = maxI(0, minI(bh - 1, i32(floor(fy))));
    let tx = clampF(fx - floor(fx), 0.0, 1.0);
    let ty = clampF(fy - floor(fy), 0.0, 1.0);
    let ix1 = minI(bw - 1, ix + 1);
    let iy1 = minI(bh - 1, iy + 1);
    let d00 = textureLoad(srcBathy, vec2<i32>(ix, iy), 0).r;
    let d10 = textureLoad(srcBathy, vec2<i32>(ix1, iy), 0).r;
    let d01 = textureLoad(srcBathy, vec2<i32>(ix, iy1), 0).r;
    let d11 = textureLoad(srcBathy, vec2<i32>(ix1, iy1), 0).r;
    let top = d00 * (1.0 - tx) + d10 * tx;
    let bot = d01 * (1.0 - tx) + d11 * tx;
    return maxF(0.0, top * (1.0 - ty) + bot * ty);
  }
  let quantR = floor(fallbackHydroR * 255.0 + 0.5) / 255.0;
  if (quantR <= 0.0) { return 0.0; }
  let hSample = textureLoad(srcHydro, vec2<i32>(px, py), 0);
  let typeCode = u32(floor(hSample.g * 255.0 + 0.5)) & 15u;
  if ((params.hasRgba & 1u) != 0u && typeCode == 9u) { return 4.0; }
  return quantR * maxF(0.0, params.defaultDepthMeters);
}

@compute @workgroup_size(256, 1, 1)
fn bakeClipmapEdtHorizontal(
  @builtin(local_invocation_id) lid: vec3<u32>,
  @builtin(workgroup_id) wid: vec3<u32>,
) {
  let tid = lid.x;
  let y = i32(wid.y);
  let w = params.width;
  let rowValid = wid.y < params.height;
  var lastDry: u32 = NONE_LEFT;
  var lastWet: u32 = NONE_LEFT;
  var firstDry: u32 = NONE_RIGHT;
  var firstWet: u32 = NONE_RIGHT;
  for (var k: u32 = 0u; k < 4u; k = k + 1u) {
    let x = tid * 4u + k;
    var cov = 0.0;
    if (rowValid && x < w) {
      cov = textureLoad(srcHydro, vec2<i32>(i32(x), y), 0).r;
      let site = x + 1u;
      if (cov >= 0.5) { lastWet = site; firstWet = minU(firstWet, site); }
      else { lastDry = site; firstDry = minU(firstDry, site); }
    }
    sFloatA[x] = cov;
  }
  sScanA[tid] = lastDry; sScanB[tid] = lastWet; sScanC[tid] = firstDry; sScanD[tid] = firstWet;
  workgroupBarrier();
  for (var step: u32 = 0u; step < 8u; step = step + 1u) {
    let off = 1u << step;
    var ld = sScanA[tid]; var lw = sScanB[tid]; var rd = sScanC[tid]; var rw = sScanD[tid];
    if (tid >= off) { ld = maxU(ld, sScanA[tid - off]); lw = maxU(lw, sScanB[tid - off]); }
    if (tid + off < 256u) { rd = minU(rd, sScanC[tid + off]); rw = minU(rw, sScanD[tid + off]); }
    workgroupBarrier();
    sScanA[tid] = ld; sScanB[tid] = lw; sScanC[tid] = rd; sScanD[tid] = rw;
    workgroupBarrier();
  }
  var runLeftDry = select(NONE_LEFT, sScanA[tid - 1u], tid > 0u);
  var runLeftWet = select(NONE_LEFT, sScanB[tid - 1u], tid > 0u);
  let tailDry = select(NONE_RIGHT, sScanC[tid + 1u] - 1u, tid < 255u && sScanC[tid + 1u] != NONE_RIGHT);
  let tailWet = select(NONE_RIGHT, sScanD[tid + 1u] - 1u, tid < 255u && sScanD[tid + 1u] != NONE_RIGHT);
  for (var k: u32 = 0u; k < 4u; k = k + 1u) {
    let x = tid * 4u + k;
    if (rowValid && x < w) {
      let cov = sFloatA[x];
      if (cov >= 0.5) { runLeftWet = x + 1u; } else { runLeftDry = x + 1u; }
      var nextDry = tailDry;
      var nextWet = tailWet;
      for (var m: u32 = k; m < 4u; m = m + 1u) {
        let xm = tid * 4u + m;
        if (xm < w) {
          if (sFloatA[xm] >= 0.5) { nextWet = minU(nextWet, xm); } else { nextDry = minU(nextDry, xm); }
        }
      }
      var dSqDry = INF_DIST_SQ;
      var dSqWet = INF_DIST_SQ;
      if (runLeftDry != NONE_LEFT) { let dl = f32(i32(x) - i32(runLeftDry - 1u)); dSqDry = minF(dSqDry, dl * dl); }
      if (runLeftWet != NONE_LEFT) { let wl = f32(i32(x) - i32(runLeftWet - 1u)); dSqWet = minF(dSqWet, wl * wl); }
      if (nextDry != NONE_RIGHT) { let dr = f32(i32(nextDry) - i32(x)); dSqDry = minF(dSqDry, dr * dr); }
      if (nextWet != NONE_RIGHT) { let wr = f32(i32(nextWet) - i32(x)); dSqWet = minF(dSqWet, wr * wr); }
      textureStore(edtHorizOut, vec2<i32>(i32(x), y), vec4<f32>(dSqDry, dSqWet, 0.0, 1.0));
    }
  }
}

fn evalNeighborHydroR(px: i32, py: i32, h: i32) -> f32 {
  let rawH = textureLoad(srcHydro, vec2<i32>(px, py), 0);
  let rawCov = rawH.r;
  let typeCode = u32(floor(rawH.g * 255.0 + 0.5)) & 15u;
  let rad = i32(params.sdfRadiusTexels);
  if (params.applySdf == 0u || rad <= 0 || params.width <= 1u || params.height <= 1u) {
    return clampF(rawCov, 0.0, 1.0);
  }
  let yLo = maxI(0, py - rad);
  let yHi = minI(h - 1, py + rad);
  var bestDrySq = INF_DIST_SQ;
  var bestWetSq = INF_DIST_SQ;
  for (var ny: i32 = yLo; ny <= yHi; ny = ny + 1) {
    let g = textureLoad(edtHorizTex, vec2<i32>(px, ny), 0);
    let dySq = f32(ny - py) * f32(ny - py);
    bestDrySq = minF(bestDrySq, dySq + g.x);
    bestWetSq = minF(bestWetSq, dySq + g.y);
  }
  return evalHydroCoverage(rawCov, typeCode, bestDrySq, bestWetSq);
}

@compute @workgroup_size(256, 1, 1)
fn bakeClipmapEdtVerticalAndBathy(
  @builtin(local_invocation_id) lid: vec3<u32>,
  @builtin(workgroup_id) wid: vec3<u32>,
) {
  let tid = lid.x;
  let x = i32(wid.x);
  let w = i32(params.width);
  let h = i32(params.height);
  let colValid = wid.x < params.width;
  for (var k: u32 = 0u; k < 4u; k = k + 1u) {
    let y = i32(tid * 4u + k);
    var g = vec4<f32>(INF_DIST_SQ, INF_DIST_SQ, 0.0, 0.0);
    if (colValid && y < h) { g = textureLoad(edtHorizTex, vec2<i32>(x, y), 0); }
    sFloatA[tid * 4u + k] = g.x;
    sFloatB[tid * 4u + k] = g.y;
  }
  workgroupBarrier();
  let reach = maxI(i32(params.sdfRadiusTexels) + 1, i32(params.envelopeRadius));
  let xp = maxI(0, x - 1);
  let xn = minI(w - 1, x + 1);
  let sxDenom = maxF(params.sxMeters, f32(xn - xp) * params.sxMeters);
  var hr0 = 0.0; var hr1 = 0.0; var hr2 = 0.0; var hr3 = 0.0;
  for (var k: u32 = 0u; k < 4u; k = k + 1u) {
    let y = i32(tid * 4u + k);
    if (colValid && y < h) {
      let yLo = maxI(0, y - reach);
      let yHi = minI(h - 1, y + reach);
      var bestDrySq = INF_DIST_SQ;
      var bestWetSq = INF_DIST_SQ;
      for (var ny: i32 = yLo; ny <= yHi; ny = ny + 1) {
        let dySq = f32(ny - y) * f32(ny - y);
        bestDrySq = minF(bestDrySq, dySq + sFloatA[u32(ny)]);
        bestWetSq = minF(bestWetSq, dySq + sFloatB[u32(ny)]);
      }
      let rawH = textureLoad(srcHydro, vec2<i32>(x, y), 0);
      let typeCode = u32(floor(rawH.g * 255.0 + 0.5)) & 15u;
      let hydroR = evalHydroCoverage(rawH.r, typeCode, bestDrySq, bestWetSq);
      if (k == 0u) { hr0 = hydroR; } else if (k == 1u) { hr1 = hydroR; } else if (k == 2u) { hr2 = hydroR; } else { hr3 = hydroR; }
      textureStore(dstHydro, vec2<i32>(x, y), vec4<f32>(hydroR, rawH.g, rawH.b, rawH.a));
    }
  }
  workgroupBarrier();
  sFloatA[tid * 4u] = hr0; sFloatA[tid * 4u + 1u] = hr1; sFloatA[tid * 4u + 2u] = hr2; sFloatA[tid * 4u + 3u] = hr3;
  workgroupBarrier();
  let noBathy = params.bathyWidth == 0u || params.bathyHeight == 0u;
  for (var k: u32 = 0u; k < 4u; k = k + 1u) {
    let y = i32(tid * 4u + k);
    if (colValid && y < h) {
      let hydroR = sFloatA[u32(y)];
      let yp = maxI(0, y - 1);
      let yn = minI(h - 1, y + 1);
      let latDenom = maxF(params.latMeters, f32(yn - yp) * params.latMeters);
      var leftR = hydroR;
      var rightR = hydroR;
      if (noBathy) {
        leftR = evalNeighborHydroR(xp, y, h);
        rightR = evalNeighborHydroR(xn, y, h);
      }
      let downR = select(hydroR, sFloatA[u32(yp)], noBathy);
      let upR = select(hydroR, sFloatA[u32(yn)], noBathy);
      let dCenter = sampleBathyDepth(x, y, hydroR);
      let gx = (sampleBathyDepth(xn, y, rightR) - sampleBathyDepth(xp, y, leftR)) / sxDenom;
      let gy = (sampleBathyDepth(x, yn, upR) - sampleBathyDepth(x, yp, downR)) / latDenom;
      let slp = minF(1.0, sqrt(gx * gx + gy * gy));
      let q = u32(clampF(floor(dCenter * 5.0 + 0.5), 0.0, 65535.0));
      let haz = select(0.0, clampF((1.0 - dCenter / 15.0) * 0.8 + slp * 0.35, 0.0, 1.0), dCenter > 0.05 && dCenter < 15.0);
      textureStore(dstBathy, vec2<i32>(x, y), vec4<f32>(f32((q >> 8u) & 255u) / 255.0, f32(q & 255u) / 255.0, slp, haz));
    }
  }
}
