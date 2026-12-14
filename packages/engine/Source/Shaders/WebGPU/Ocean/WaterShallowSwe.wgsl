// WaterShallowSwe.wgsl — 2nd-order well-balanced positivity-preserving
// Kurganov-Petrova (2007) + Audusse et al. (2004) 2D Shallow-Water Equations
// (SWE) compute kernels for coastal shoaling, harbor diffraction, and swash.
//
// Entry points (@workgroup_size(16, 16, 1)):
//   - initCoastalSweStateMain: Hydrostatic lake-at-rest initialization from bed B(x,y).
//   - stepCoastalSweMain: One 2nd-order MUSCL + hydrostatic reconstruction SWE substep
//     with desingularized dry-bed velocity, semi-implicit Manning friction, breaking
//     roller foam generation, and outer 16-texel spectral swell sponge relaxation.
//   - packCoastalSweSurfaceMain: Publishes rgba16float (etaSweM, rollerFoam, uVel, vVel)
//     for vertex displacement and surface foam blending in OceanSurface.wgsl.

struct CoastalSweParams {
  gridSize: u32,
  spongeWidth: u32,
  reflectiveWalls: u32,
  hasSwell: u32,
  dt: f32,
  cellSizeM: f32,
  gravity: f32,
  seaLevelM: f32,
  manningN2: f32,
  epsH4: f32,
  spongeStrength: f32,
  foamDecayTau: f32,
  simTime: f32,
  originXM: f32,
  originYM: f32,
  swellAmpM: f32,
  swellK: f32,
  swellDirX: f32,
  swellDirY: f32,
  swellPhase: f32,
  inflowU: f32,
  inflowV: f32,
  _padInflow0: f32,
  _padInflow1: f32,
};

@group(0) @binding(0) var<uniform> params: CoastalSweParams;
@group(0) @binding(1) var SweStateIn: texture_2d<f32>;
@group(0) @binding(2) var BedBathymetryTex: texture_2d<f32>;
@group(0) @binding(3) var SweStateOut: texture_storage_2d<rgba32float, write>;
@group(0) @binding(4) var SweSurfaceOut: texture_storage_2d<rgba16float, write>;

const SQRT2: f32 = 1.41421356;
const MINMOD_THETA: f32 = 1.3;
const DRY_TOL_M: f32 = 0.0001;
const CUTOFF_DEPTH_M: f32 = 0.0000001;
const FRICTION_MIN_DEPTH_M: f32 = 0.01;

// 24x24 workgroup halo tile (9216 B + 2304 B = 11520 B <= 16384 B) for 2-stage SSP-RK2.
var<workgroup> wgState: array<vec4<f32>, 576>;
var<workgroup> wgBed: array<f32, 576>;

fn fmax(a: f32, b: f32) -> f32 {
  return select(b, a, a > b);
}

fn fmin(a: f32, b: f32) -> f32 {
  return select(b, a, a < b);
}

fn fclamp(x: f32, lo: f32, hi: f32) -> f32 {
  return fmin(fmax(x, lo), hi);
}

fn imax(a: i32, b: i32) -> i32 {
  return select(b, a, a > b);
}

fn imin(a: i32, b: i32) -> i32 {
  return select(b, a, a < b);
}

fn iclamp(x: i32, lo: i32, hi: i32) -> i32 {
  return imin(imax(x, lo), hi);
}

fn desingularizeVel(h: f32, q: f32, epsH4: f32) -> f32 {
  if (h <= CUTOFF_DEPTH_M) {
    return 0.0;
  }
  let h2 = h * h;
  let h4 = h2 * h2;
  let den = sqrt(h4 + fmax(h4, epsH4));
  if (den <= 0.0) {
    return 0.0;
  }
  return (SQRT2 * h * q) / den;
}

fn minmod3(a: f32, b: f32, c: f32) -> f32 {
  let ta = MINMOD_THETA * a;
  let tc = MINMOD_THETA * c;
  if (a > 0.0 && b > 0.0 && c > 0.0) {
    return fmin(fmin(ta, b), tc);
  }
  if (a < 0.0 && b < 0.0 && c < 0.0) {
    return fmax(fmax(ta, b), tc);
  }
  return 0.0;
}

fn pow43Positive(h: f32) -> f32 {
  var c = sqrt(sqrt(h));
  c = (2.0 * c + h / (c * c)) * 0.33333334;
  c = (2.0 * c + h / (c * c)) * 0.33333334;
  c = (2.0 * c + h / (c * c)) * 0.33333334;
  return h * c;
}

fn tileIdx(tx: i32, ty: i32) -> i32 {
  return ty * 24 + tx;
}

fn evalCellSlopes(
  tx: i32, ty: i32, sx: i32, sy: i32, gCoord: i32, nI: i32, refl: bool, isY: bool,
) -> vec4<f32> {
  let iC = tileIdx(tx, ty);
  let iL = tileIdx(tx - sx, ty - sy);
  let iR = tileIdx(tx + sx, ty + sy);
  let sL = wgState[iL];
  let sC = wgState[iC];
  let sR = wgState[iR];
  if (sL.x <= DRY_TOL_M || sC.x <= DRY_TOL_M || sR.x <= DRY_TOL_M) {
    return vec4<f32>(0.0, 0.0, 0.0, 0.0);
  }
  let wL = sL.x + wgBed[iL];
  let wC = sC.x + wgBed[iC];
  let wR = sR.x + wgBed[iR];
  let uLC = desingularizeVel(sL.x, select(sL.y, sL.z, isY), params.epsH4);
  let uCC = desingularizeVel(sC.x, select(sC.y, sC.z, isY), params.epsH4);
  let uRC = desingularizeVel(sR.x, select(sR.y, sR.z, isY), params.epsH4);
  let vLC = desingularizeVel(sL.x, select(sL.z, sL.y, isY), params.epsH4);
  let vCC = desingularizeVel(sC.x, select(sC.z, sC.y, isY), params.epsH4);
  let vRC = desingularizeVel(sR.x, select(sR.z, sR.y, isY), params.epsH4);
  let unL = select(uLC, select(uCC, -uCC, refl), gCoord <= 0);
  let unR = select(uRC, select(uCC, -uCC, refl), gCoord + 1 >= nI);
  return vec4<f32>(
    minmod3(wC - wL, 0.5 * (wR - wL), wR - wC),
    minmod3(sC.x - sL.x, 0.5 * (sR.x - sL.x), sR.x - sC.x),
    minmod3(uCC - unL, 0.5 * (unR - unL), unR - uCC),
    minmod3(vCC - vLC, 0.5 * (vRC - vLC), vRC - vCC),
  );
}

fn evalFaceFlux(
  f: i32, nI: i32, refl: bool, isY: bool,
  sL: vec4<f32>, bL: f32, slL: vec4<f32>, sR: vec4<f32>, bR: f32, slR: vec4<f32>, wantHm: bool,
) -> vec4<f32> {
  let g = params.gravity;
  let sgnL = select(-0.5, 0.5, f > 0);
  let sgnR = select(0.5, -0.5, f < nI);
  let wMinus = sL.x + bL + sgnL * slL.x;
  let hMinusRaw = sL.x + sgnL * slL.y;
  let uBaseL = desingularizeVel(sL.x, select(sL.y, sL.z, isY), params.epsH4);
  let vBaseL = desingularizeVel(sL.x, select(sL.z, sL.y, isY), params.epsH4);
  let unRawL = uBaseL + sgnL * slL.z;
  let unM = select(unRawL, -unRawL, f == 0 && refl);
  let utM = vBaseL + sgnL * slL.w;

  let wPlus = sR.x + bR + sgnR * slR.x;
  let hPlusRaw = sR.x + sgnR * slR.y;
  let uBaseR = desingularizeVel(sR.x, select(sR.y, sR.z, isY), params.epsH4);
  let vBaseR = desingularizeVel(sR.x, select(sR.z, sR.y, isY), params.epsH4);
  let unRawR = uBaseR + sgnR * slR.z;
  let unP = select(unRawR, -unRawR, f == nI && refl);
  let utP = vBaseR + sgnR * slR.w;

  let bStar = fmax(wMinus - hMinusRaw, wPlus - hPlusRaw);
  let hm = fmax(0.0, wMinus - bStar);
  let hp = fmax(0.0, wPlus - bStar);
  let hSide = select(hp, hm, wantHm);

  if (refl && (f == 0 || f == nI)) {
    return vec4<f32>(0.0, 0.5 * g * hm * hm, 0.0, hSide);
  }
  let qnM = hm * unM;
  let qnP = hp * unP;
  let cM = sqrt(g * hm);
  let cP = sqrt(g * hp);
  let aP = fmax(0.0, fmax(unM + cM, unP + cP));
  let aM = fmin(0.0, fmin(unM - cM, unP - cP));
  let den = aP - aM;
  if (den <= 1.0e-12) {
    return vec4<f32>(0.0, 0.0, 0.0, hSide);
  }
  let fnM = qnM * unM + 0.5 * g * hm * hm;
  let fnP = qnP * unP + 0.5 * g * hp * hp;
  let fH = (aP * qnM - aM * qnP + aP * aM * (hp - hm)) / den;
  let fQn = (aP * fnM - aM * fnP + aP * aM * (qnP - qnM)) / den;
  let fQt = (aP * qnM * utM - aM * qnP * utP + aP * aM * (hp * utP - hm * utM)) / den;
  return vec4<f32>(fH, fQn, fQt, hSide);
}

fn evalDirectionalRhs(
  tx: i32, ty: i32, sx: i32, sy: i32, gCoord: i32, nI: i32, refl: bool, isY: bool,
) -> vec3<f32> {
  let iC = tileIdx(tx, ty);
  let sC = wgState[iC];
  let bC = wgBed[iC];
  let slC = evalCellSlopes(tx, ty, sx, sy, gCoord, nI, refl, isY);

  let hasL = gCoord > 0;
  let txL = select(tx, tx - sx, hasL);
  let tyL = select(ty, ty - sy, hasL);
  let slL = select(slC, evalCellSlopes(txL, tyL, sx, sy, gCoord - 1, nI, refl, isY), hasL);
  let iLeft = tileIdx(txL, tyL);
  let fluxL = evalFaceFlux(gCoord, nI, refl, isY, wgState[iLeft], wgBed[iLeft], slL, sC, bC, slC, false);

  let hasR = gCoord + 1 < nI;
  let txR = select(tx, tx + sx, hasR);
  let tyR = select(ty, ty + sy, hasR);
  let slR = select(slC, evalCellSlopes(txR, tyR, sx, sy, gCoord + 1, nI, refl, isY), hasR);
  let iRight = tileIdx(txR, tyR);
  let fluxR = evalFaceFlux(gCoord + 1, nI, refl, isY, sC, bC, slC, wgState[iRight], wgBed[iRight], slR, true);

  let hLRaw = sC.x - 0.5 * slC.y;
  let hRRaw = sC.x + 0.5 * slC.y;
  let bLRaw = sC.x + bC - 0.5 * slC.x - hLRaw;
  let bRRaw = sC.x + bC + 0.5 * slC.x - hRRaw;
  let hSL = fluxL.w;
  let hSR = fluxR.w;
  let g = params.gravity;
  let invDx = 1.0 / params.cellSizeM;
  let sInt = 0.5 * g * ((hSR * hSR - hRRaw * hRRaw) - (hSL * hSL - hLRaw * hLRaw));
  let sCen = -0.5 * g * (hRRaw + hLRaw) * (bRRaw - bLRaw);
  let dH = -(fluxR.x - fluxL.x) * invDx;
  let dN = (sInt + sCen - (fluxR.y - fluxL.y)) * invDx;
  let dT = -(fluxR.z - fluxL.z) * invDx;
  return vec3<f32>(dH, select(dN, dT, isY), select(dT, dN, isY));
}

fn evalSwePredictorCell(
  px: i32, py: i32, baseX: i32, baseY: i32, nI: i32, refl: bool, dt: f32,
) -> vec4<f32> {
  let cxTile = iclamp(iclamp(px, 4 - baseX, nI + 3 - baseX), 2, 21);
  let cyTile = iclamp(iclamp(py, 4 - baseY, nI + 3 - baseY), 2, 21);
  let gxP = iclamp(baseX + px - 4, 0, nI - 1);
  let gyP = iclamp(baseY + py - 4, 0, nI - 1);
  let rhsXP = evalDirectionalRhs(cxTile, cyTile, 1, 0, gxP, nI, refl, false);
  let rhsYP = evalDirectionalRhs(cxTile, cyTile, 0, 1, gyP, nI, refl, true);
  let st0 = wgState[tileIdx(cxTile, cyTile)];
  let hP = fmax(0.0, st0.x + dt * (rhsXP.x + rhsYP.x));
  let qxP = select(0.0, st0.y + dt * (rhsXP.y + rhsYP.y), hP > CUTOFF_DEPTH_M);
  let qyP = select(0.0, st0.z + dt * (rhsXP.z + rhsYP.z), hP > CUTOFF_DEPTH_M);
  return vec4<f32>(hP, qxP, qyP, st0.w);
}

@compute @workgroup_size(16, 16, 1)
fn initCoastalSweStateMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= params.gridSize || gid.y >= params.gridSize) {
    return;
  }
  let c = vec2<i32>(i32(gid.x), i32(gid.y));
  let bed = textureLoad(BedBathymetryTex, c, 0).x;
  let h0 = fmax(0.0, params.seaLevelM - bed);
  let eta = select(0.0, h0 + bed - params.seaLevelM, h0 > DRY_TOL_M);
  textureStore(SweStateOut, c, vec4<f32>(h0, 0.0, 0.0, 0.0));
  textureStore(SweSurfaceOut, c, vec4<f32>(eta, 0.0, 0.0, 0.0));
}

@compute @workgroup_size(16, 16, 1)
fn stepCoastalSweMain(
  @builtin(local_invocation_id) lid: vec3<u32>,
  @builtin(workgroup_id) wid: vec3<u32>,
) {
  let nI = i32(params.gridSize);
  let baseX = i32(wid.x) * 16;
  let baseY = i32(wid.y) * 16;
  let tid = lid.y * 16u + lid.x;

  for (var k: u32 = tid; k < 576u; k = k + 256u) {
    let hx = i32(k % 24u) - 4;
    let hy = i32(k / 24u) - 4;
    let cx = iclamp(baseX + hx, 0, nI - 1);
    let cy = iclamp(baseY + hy, 0, nI - 1);
    let tc = vec2<i32>(cx, cy);
    wgState[k] = textureLoad(SweStateIn, tc, 0);
    wgBed[k] = textureLoad(BedBathymetryTex, tc, 0).x;
  }
  workgroupBarrier();

  let tx = i32(lid.x) + 4;
  let ty = i32(lid.y) + 4;
  let iC = tileIdx(tx, ty);
  let uOrig = wgState[iC];
  let bed = wgBed[iC];
  let refl = params.reflectiveWalls != 0u;
  let dt = params.dt;
  let g = params.gravity;

  let px0 = i32(tid % 20u) + 2;
  let py0 = i32(tid / 20u) + 2;
  let uStar0 = evalSwePredictorCell(px0, py0, baseX, baseY, nI, refl, dt);
  var px1: i32 = 2;
  var py1: i32 = 2;
  var uStar1 = vec4<f32>(0.0, 0.0, 0.0, 0.0);
  if (tid < 144u) {
    let p1 = tid + 256u;
    px1 = i32(p1 % 20u) + 2;
    py1 = i32(p1 / 20u) + 2;
    uStar1 = evalSwePredictorCell(px1, py1, baseX, baseY, nI, refl, dt);
  }
  workgroupBarrier();

  wgState[tileIdx(px0, py0)] = uStar0;
  if (tid < 144u) {
    wgState[tileIdx(px1, py1)] = uStar1;
  }
  workgroupBarrier();

  let gx = baseX + i32(lid.x);
  let gy = baseY + i32(lid.y);
  if (gx >= nI || gy >= nI) {
    return;
  }

  let sC = wgState[iC];
  let rhsX = evalDirectionalRhs(tx, ty, 1, 0, gx, nI, refl, false);
  let rhsY = evalDirectionalRhs(tx, ty, 0, 1, gy, nI, refl, true);

  var h = fmax(0.0, sC.x + dt * (rhsX.x + rhsY.x));
  var qx = sC.y + dt * (rhsX.y + rhsY.y);
  var qy = sC.z + dt * (rhsX.z + rhsY.z);
  h = 0.5 * (uOrig.x + h);
  qx = 0.5 * (uOrig.y + qx);
  qy = 0.5 * (uOrig.z + qy);

  if (h <= CUTOFF_DEPTH_M) {
    qx = 0.0;
    qy = 0.0;
  } else if (params.manningN2 > 0.0) {
    let u0 = desingularizeVel(h, qx, params.epsH4);
    let v0 = desingularizeVel(h, qy, params.epsH4);
    let spd0 = sqrt(u0 * u0 + v0 * v0);
    if (spd0 > 1.0e-8) {
      let drag = (dt * g * params.manningN2 * spd0) / pow43Positive(fmax(h, FRICTION_MIN_DEPTH_M));
      let invF = 1.0 / (1.0 + drag);
      qx = qx * invF;
      qy = qy * invF;
    }
  }

  let sw = i32(params.spongeWidth);
  if (params.spongeStrength > 0.0 && sw > 0) {
    let dist = imin(imin(gx, nI - 1 - gx), imin(gy, nI - 1 - gy));
    if (dist < sw) {
      let swF = f32(sw);
      let h0 = fmax(0.0, params.seaLevelM - bed);
      let norm = f32(sw - dist) / swF;
      let nxB = fmax(0.0, f32(sw - (nI - 1 - gx)) / swF) - fmax(0.0, f32(sw - gx) / swF);
      let nyB = fmax(0.0, f32(sw - (nI - 1 - gy)) / swF) - fmax(0.0, f32(sw - gy) / swF);
      let nLen = fmax(1.0e-6, sqrt(nxB * nxB + nyB * nyB));
      let inflow = fclamp(-(nxB * params.swellDirX + nyB * params.swellDirY) / nLen, 0.0, 1.0);
      let rate = fmin(1.0, select(5.0 * dt, 4.0 * dt + 0.35 * inflow, inflow > 0.0));
      let alpha = fclamp(params.spongeStrength * norm * norm * rate, 0.0, 1.0);
      if (h0 <= 0.0) {
        h = h * (1.0 - alpha);
        qx = qx * (1.0 - alpha);
        qy = qy * (1.0 - alpha);
      } else {
        var etaS = 0.0;
        var qxT = 0.0;
        var qyT = 0.0;
        if (params.hasSwell != 0u && inflow > 0.0) {
          let xM = params.originXM + (f32(gx) + 0.5 - 0.5 * f32(nI)) * params.cellSizeM;
          let yM = params.originYM + (f32(gy) + 0.5 - 0.5 * f32(nI)) * params.cellSizeM;
          let c0 = sqrt(g * fmax(h0, 0.1));
          let phase = params.swellK * (params.swellDirX * xM + params.swellDirY * yM - c0 * params.simTime) + params.swellPhase;
          etaS = inflow * params.swellAmpM * sin(phase);
          qxT = etaS * c0 * params.swellDirX;
          qyT = etaS * c0 * params.swellDirY;
        }
        qxT = qxT + h0 * params.inflowU;
        qyT = qyT + h0 * params.inflowV;
        h = (1.0 - alpha) * h + alpha * fmax(0.0, h0 + etaS);
        qx = (1.0 - alpha) * qx + alpha * qxT;
        qy = (1.0 - alpha) * qy + alpha * qyT;
      }
    }
  }

  let u = desingularizeVel(h, qx, params.epsH4);
  let v = desingularizeVel(h, qy, params.epsH4);
  let decayDen = 1.0 + dt / fmax(params.foamDecayTau, 0.05);
  var foam = sC.w / decayDen;
  if (h > DRY_TOL_M) {
    let iL = tileIdx(tx - 1, ty);
    let iR = tileIdx(tx + 1, ty);
    let iB = tileIdx(tx, ty - 1);
    let iT = tileIdx(tx, ty + 1);
    let sL = wgState[iL];
    let sR = wgState[iR];
    let sB = wgState[iB];
    let sT = wgState[iT];
    let inv2Dx = 0.5 / params.cellSizeM;
    let uL = desingularizeVel(sL.x, sL.y, params.epsH4);
    let uR = desingularizeVel(sR.x, sR.y, params.epsH4);
    let vB = desingularizeVel(sB.x, sB.z, params.epsH4);
    let vT = desingularizeVel(sT.x, sT.z, params.epsH4);
    let conv = fmax(0.0, -((uR - uL + vT - vB) * inv2Dx));
    let etaC = h + bed;
    let etaL = select(etaC, sL.x + wgBed[iL], sL.x > DRY_TOL_M);
    let etaR = select(etaC, sR.x + wgBed[iR], sR.x > DRY_TOL_M);
    let etaB = select(etaC, sB.x + wgBed[iB], sB.x > DRY_TOL_M);
    let etaT = select(etaC, sT.x + wgBed[iT], sT.x > DRY_TOL_M);
    let gxEta = (etaR - etaL) * inv2Dx;
    let gyEta = (etaT - etaB) * inv2Dx;
    let slope = sqrt(gxEta * gxEta + gyEta * gyEta);
    let spd = sqrt(u * u + v * v);
    let froude = spd / sqrt(g * fmax(h, 0.05));
    let breaking = spd > 0.08 && (conv > 0.06 || (froude > 0.45 && slope > 0.06));
    let prod = select(0.0, 2.4 * conv * (0.4 + froude) + 1.5 * slope * froude, breaking);
    let blend = 0.88 * sC.w + 0.03 * (sL.w + sR.w + sB.w + sT.w);
    foam = fclamp((blend + dt * prod) / decayDen, 0.0, 1.0);
  }

  let outCoord = vec2<i32>(gx, gy);
  let etaOut = select(0.0, h + bed - params.seaLevelM, h > DRY_TOL_M);
  textureStore(SweStateOut, outCoord, vec4<f32>(h, qx, qy, foam));
  textureStore(SweSurfaceOut, outCoord, vec4<f32>(etaOut, foam, u, v));
}

@compute @workgroup_size(16, 16, 1)
fn packCoastalSweSurfaceMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= params.gridSize || gid.y >= params.gridSize) {
    return;
  }
  let c = vec2<i32>(i32(gid.x), i32(gid.y));
  let s = textureLoad(SweStateIn, c, 0);
  let bed = textureLoad(BedBathymetryTex, c, 0).x;
  let u = desingularizeVel(s.x, s.y, params.epsH4);
  let v = desingularizeVel(s.x, s.z, params.epsH4);
  let eta = select(0.0, s.x + bed - params.seaLevelM, s.x > DRY_TOL_M);
  textureStore(SweSurfaceOut, c, vec4<f32>(eta, s.w, u, v));
}
