import { defined } from "@cesium/core";

export const SWE_SQRT2 = Math.SQRT2;
export const SWE_MINMOD_THETA = 1.3;
export const SWE_DRY_TOL_M = 1.0e-4;
export const SWE_FRICTION_MIN_DEPTH_M = 1.0e-2;
export const SWE_CUTOFF_DEPTH_M = 1.0e-7;

export interface SweIncidentSwellSpec {
  amplitudeMeters: number;
  wavelengthMeters: number;
  directionX: number;
  directionY: number;
  phaseRadians?: number;
}

export interface SweWorkBuffers {
  hStage: Float64Array;
  qxStage: Float64Array;
  qyStage: Float64Array;
  foamStage: Float64Array;
  hNext: Float64Array;
  qxNext: Float64Array;
  qyNext: Float64Array;
  foamNext: Float64Array;
  u: Float64Array;
  v: Float64Array;
  sW: Float64Array;
  sH: Float64Array;
  sU: Float64Array;
  sV: Float64Array;
  fH: Float64Array;
  fQx: Float64Array;
  fQy: Float64Array;
  hM: Float64Array;
  hP: Float64Array;
  rH: Float64Array;
  rQx: Float64Array;
  rQy: Float64Array;
}

export function createSweWorkBuffers(gridSize: number): SweWorkBuffers {
  const n2 = gridSize * gridSize;
  const nf = gridSize + 1;
  const a = (len: number): Float64Array => new Float64Array(len);
  return {
    hStage: a(n2),
    qxStage: a(n2),
    qyStage: a(n2),
    foamStage: a(n2),
    hNext: a(n2),
    qxNext: a(n2),
    qyNext: a(n2),
    foamNext: a(n2),
    u: a(n2),
    v: a(n2),
    sW: a(gridSize),
    sH: a(gridSize),
    sU: a(gridSize),
    sV: a(gridSize),
    fH: a(nf),
    fQx: a(nf),
    fQy: a(nf),
    hM: a(nf),
    hP: a(nf),
    rH: a(n2),
    rQx: a(n2),
    rQy: a(n2),
  };
}

export function clampSwe01(x: number): number {
  return x <= 0.0 ? 0.0 : x >= 1.0 ? 1.0 : x;
}

export function generalizedMinmod(a: number, b: number, c: number): number {
  if (a > 0.0 && b > 0.0 && c > 0.0) {
    return Math.min(SWE_MINMOD_THETA * a, b, SWE_MINMOD_THETA * c);
  }
  if (a < 0.0 && b < 0.0 && c < 0.0) {
    return Math.max(SWE_MINMOD_THETA * a, b, SWE_MINMOD_THETA * c);
  }
  return 0.0;
}

/**
 * Kurganov & Petrova (2007) desingularized dry-bed velocity
 * `u = sqrt(2) * h * q / sqrt(h^4 + max(h^4, eps_h^4))`.
 */
export function desingularizeSweVelocity(
  h: number,
  q: number,
  epsH4: number,
): number {
  if (h <= SWE_CUTOFF_DEPTH_M) {
    return 0.0;
  }
  const h4 = h * h * h * h;
  const denom = Math.sqrt(h4 + Math.max(h4, epsH4));
  return denom > 0.0 ? (SWE_SQRT2 * h * q) / denom : 0.0;
}

function accumulateDirectionalSweep(
  N: number,
  g: number,
  invDx: number,
  refl: boolean,
  bed: Float64Array,
  hArr: Float64Array,
  uN: Float64Array,
  uT: Float64Array,
  w: SweWorkBuffers,
  lineStride: number,
  cellStride: number,
  isY: boolean,
): void {
  const { sW, sH, sU, sV, fH, fQx, fQy, hM, hP, rH, rQx, rQy } = w;
  for (let line = 0; line < N; line++) {
    const base = line * lineStride;
    for (let k = 0; k < N; k++) {
      const idx = base + k * cellStride;
      const iL = k > 0 ? idx - cellStride : idx;
      const iR = k + 1 < N ? idx + cellStride : idx;
      const hL = hArr[iL];
      const hC = hArr[idx];
      const hR = hArr[iR];
      if (hL > SWE_DRY_TOL_M && hC > SWE_DRY_TOL_M && hR > SWE_DRY_TOL_M) {
        const wL = hL + bed[iL];
        const wC = hC + bed[idx];
        const wR = hR + bed[iR];
        const unL = k > 0 ? uN[iL] : refl ? -uN[idx] : uN[idx];
        const unC = uN[idx];
        const unR = k + 1 < N ? uN[iR] : refl ? -uN[idx] : uN[idx];
        sW[k] = generalizedMinmod(wC - wL, 0.5 * (wR - wL), wR - wC);
        sH[k] = generalizedMinmod(hC - hL, 0.5 * (hR - hL), hR - hC);
        sU[k] = generalizedMinmod(unC - unL, 0.5 * (unR - unL), unR - unC);
        sV[k] = generalizedMinmod(
          uT[idx] - uT[iL],
          0.5 * (uT[iR] - uT[iL]),
          uT[iR] - uT[idx],
        );
      } else {
        sW[k] = 0.0;
        sH[k] = 0.0;
        sU[k] = 0.0;
        sV[k] = 0.0;
      }
    }

    for (let f = 0; f <= N; f++) {
      const kL = Math.max(0, f - 1);
      const kR = Math.min(N - 1, f);
      const iL = base + kL * cellStride;
      const iR = base + kR * cellStride;
      const sgnL = f > 0 ? 0.5 : -0.5;
      const sgnR = f < N ? -0.5 : 0.5;
      const wMinus = hArr[iL] + bed[iL] + sgnL * sW[kL];
      const hMinusRaw = hArr[iL] + sgnL * sH[kL];
      const unRawL = uN[iL] + sgnL * sU[kL];
      const unM = f === 0 && refl ? -unRawL : unRawL;
      const utM = uT[iL] + sgnL * sV[kL];
      const wPlus = hArr[iR] + bed[iR] + sgnR * sW[kR];
      const hPlusRaw = hArr[iR] + sgnR * sH[kR];
      const unRawR = uN[iR] + sgnR * sU[kR];
      const unP = f === N && refl ? -unRawR : unRawR;
      const utP = uT[iR] + sgnR * sV[kR];

      const bStar = Math.max(wMinus - hMinusRaw, wPlus - hPlusRaw);
      const hm = Math.max(0.0, wMinus - bStar);
      const hp = Math.max(0.0, wPlus - bStar);
      const qnM = hm * unM;
      const qnP = hp * unP;
      const cM = Math.sqrt(g * hm);
      const cP = Math.sqrt(g * hp);
      const aP = Math.max(0.0, unM + cM, unP + cP);
      const aM = Math.min(0.0, unM - cM, unP - cP);
      const den = aP - aM;

      hM[f] = hm;
      hP[f] = hp;
      if (refl && (f === 0 || f === N)) {
        fH[f] = 0.0;
        fQx[f] = 0.5 * g * hm * hm;
        fQy[f] = 0.0;
      } else if (den > 1.0e-12) {
        const fnM = qnM * unM + 0.5 * g * hm * hm;
        const fnP = qnP * unP + 0.5 * g * hp * hp;
        fH[f] = (aP * qnM - aM * qnP + aP * aM * (hp - hm)) / den;
        fQx[f] = (aP * fnM - aM * fnP + aP * aM * (qnP - qnM)) / den;
        fQy[f] =
          (aP * qnM * utM - aM * qnP * utP + aP * aM * (hp * utP - hm * utM)) /
          den;
      } else {
        fH[f] = 0.0;
        fQx[f] = 0.0;
        fQy[f] = 0.0;
      }
    }

    for (let k = 0; k < N; k++) {
      const idx = base + k * cellStride;
      const hLRaw = hArr[idx] - 0.5 * sH[k];
      const hRRaw = hArr[idx] + 0.5 * sH[k];
      const bLRaw = hArr[idx] + bed[idx] - 0.5 * sW[k] - hLRaw;
      const bRRaw = hArr[idx] + bed[idx] + 0.5 * sW[k] - hRRaw;
      const hSR = hM[k + 1];
      const hSL = hP[k];
      // Audusse et al. (2004) Eq. (2.21) 2nd-order hydrostatic bed-slope source term.
      const sInt =
        0.5 * g * (hSR * hSR - hRRaw * hRRaw - (hSL * hSL - hLRaw * hLRaw));
      const sCen = -0.5 * g * (hRRaw + hLRaw) * (bRRaw - bLRaw);
      const dN = (sInt + sCen - (fQx[k + 1] - fQx[k])) * invDx;
      const dT = -(fQy[k + 1] - fQy[k]) * invDx;
      rH[idx] -= (fH[k + 1] - fH[k]) * invDx;
      rQx[idx] += isY ? dT : dN;
      rQy[idx] += isY ? dN : dT;
    }
  }
}

export function computeCoastalSweSpatialRhs(
  N: number,
  g: number,
  cellSizeMeters: number,
  epsH4: number,
  reflectiveWalls: boolean,
  bed: Float64Array,
  hArr: Float64Array,
  qxArr: Float64Array,
  qyArr: Float64Array,
  w: SweWorkBuffers,
): void {
  const { u, v, rH, rQx, rQy } = w;
  for (let i = 0, n = N * N; i < n; i++) {
    const h = hArr[i];
    u[i] = desingularizeSweVelocity(h, qxArr[i], epsH4);
    v[i] = desingularizeSweVelocity(h, qyArr[i], epsH4);
    rH[i] = 0.0;
    rQx[i] = 0.0;
    rQy[i] = 0.0;
  }
  const invDx = 1.0 / cellSizeMeters;
  accumulateDirectionalSweep(
    N,
    g,
    invDx,
    reflectiveWalls,
    bed,
    hArr,
    u,
    v,
    w,
    N,
    1,
    false,
  );
  accumulateDirectionalSweep(
    N,
    g,
    invDx,
    reflectiveWalls,
    bed,
    hArr,
    v,
    u,
    w,
    1,
    N,
    true,
  );
}

export interface SwePostStepConfig {
  N: number;
  dt: number;
  gravity: number;
  cellSizeMeters: number;
  originXMeters: number;
  originYMeters: number;
  epsH4: number;
  manningN: number;
  seaLevelMeters: number;
  spongeStrength: number;
  spongeWidthTexels: number;
  foamDecayTauSeconds: number;
  simulationTimeSeconds: number;
  incidentSwell: SweIncidentSwellSpec | undefined;
}

export function applyCoastalSwePostStep(
  cfg: SwePostStepConfig,
  bed: Float64Array,
  hArr: Float64Array,
  qx: Float64Array,
  qy: Float64Array,
  foam: Float64Array,
  w: SweWorkBuffers,
  prevMaxSwashM: number,
): { rollerFoamMean: number; maxSwashRunupMeters: number } {
  const { N, dt, gravity: g, cellSizeMeters: dx, epsH4: eps4 } = cfg;
  const count = N * N;
  const manningN2 = cfg.manningN * cfg.manningN;
  const { u, v, foamNext } = w;

  for (let i = 0; i < count; i++) {
    const h = hArr[i];
    if (h <= SWE_CUTOFF_DEPTH_M) {
      qx[i] = 0.0;
      qy[i] = 0.0;
      u[i] = 0.0;
      v[i] = 0.0;
      continue;
    }
    if (manningN2 > 0.0) {
      const spd = Math.hypot(
        desingularizeSweVelocity(h, qx[i], eps4),
        desingularizeSweVelocity(h, qy[i], eps4),
      );
      if (spd > 1.0e-8) {
        const drag =
          (dt * g * manningN2 * spd) /
          Math.pow(Math.max(h, SWE_FRICTION_MIN_DEPTH_M), 4.0 / 3.0);
        const invF = 1.0 / (1.0 + drag);
        qx[i] *= invF;
        qy[i] *= invF;
      }
    }
    u[i] = desingularizeSweVelocity(h, qx[i], eps4);
    v[i] = desingularizeSweVelocity(h, qy[i], eps4);
  }

  if (cfg.spongeStrength > 0.0 && cfg.spongeWidthTexels > 0) {
    const sw = cfg.spongeWidthTexels;
    const swell = cfg.incidentSwell;
    const hasSwell = defined(swell) && swell.amplitudeMeters > 0.0;
    const kW = hasSwell ? (2.0 * Math.PI) / swell!.wavelengthMeters : 0.0;
    const kx = hasSwell ? swell!.directionX : 1.0;
    const ky = hasSwell ? swell!.directionY : 0.0;
    const ph0 = hasSwell ? (swell!.phaseRadians ?? 0.0) : 0.0;

    for (let iy = 0; iy < N; iy++) {
      const distY = Math.min(iy, N - 1 - iy);
      const y = cfg.originYMeters + (iy + 0.5 - 0.5 * N) * dx;
      const row = iy * N;
      for (let ix = 0; ix < N; ix++) {
        const dist = Math.min(distY, Math.min(ix, N - 1 - ix));
        if (dist >= sw) {
          continue;
        }
        const idx = row + ix;
        const h0 = Math.max(0.0, cfg.seaLevelMeters - bed[idx]);
        const norm = (sw - dist) / sw;
        const nxB =
          Math.max(0.0, (sw - (N - 1 - ix)) / sw) -
          Math.max(0.0, (sw - ix) / sw);
        const nyB =
          Math.max(0.0, (sw - (N - 1 - iy)) / sw) -
          Math.max(0.0, (sw - iy) / sw);
        const inflow = clampSwe01(
          -(nxB * kx + nyB * ky) / Math.max(1.0e-6, Math.hypot(nxB, nyB)),
        );
        const rate = Math.min(
          1.0,
          inflow > 0.0 ? 4.0 * dt + 0.35 * inflow : 5.0 * dt,
        );
        const alpha = clampSwe01(cfg.spongeStrength * norm * norm * rate);
        if (h0 <= 0.0) {
          hArr[idx] *= 1.0 - alpha;
          qx[idx] *= 1.0 - alpha;
          qy[idx] *= 1.0 - alpha;
          continue;
        }
        let etaS = 0.0;
        let qxT = 0.0;
        let qyT = 0.0;
        if (hasSwell && inflow > 0.0) {
          const x = cfg.originXMeters + (ix + 0.5 - 0.5 * N) * dx;
          const c0 = Math.sqrt(g * Math.max(h0, 0.1));
          etaS =
            inflow *
            swell!.amplitudeMeters *
            Math.sin(
              kW * (kx * x + ky * y - c0 * cfg.simulationTimeSeconds) + ph0,
            );
          qxT = etaS * c0 * kx;
          qyT = etaS * c0 * ky;
        }
        hArr[idx] =
          (1.0 - alpha) * hArr[idx] + alpha * Math.max(0.0, h0 + etaS);
        qx[idx] = (1.0 - alpha) * qx[idx] + alpha * qxT;
        qy[idx] = (1.0 - alpha) * qy[idx] + alpha * qyT;
      }
    }
  }

  const inv2Dx = 0.5 / dx;
  const decayDen = 1.0 + dt / cfg.foamDecayTauSeconds;
  let foamSum = 0.0;
  let peakRunup = 0.0;

  for (let iy = 0; iy < N; iy++) {
    const row = iy * N;
    const yB = iy > 0 ? row - N : row;
    const yT = iy + 1 < N ? row + N : row;
    for (let ix = 0; ix < N; ix++) {
      const idx = row + ix;
      const h = hArr[idx];
      if (h <= SWE_DRY_TOL_M) {
        foamNext[idx] = foam[idx] / decayDen;
        continue;
      }
      const iL = ix > 0 ? idx - 1 : idx;
      const iR = ix + 1 < N ? idx + 1 : idx;
      const iB = yB + ix;
      const iT = yT + ix;
      const spd = Math.hypot(u[idx], v[idx]);
      const conv = Math.max(0.0, -((u[iR] - u[iL] + v[iT] - v[iB]) * inv2Dx));
      const etaC = h + bed[idx];
      const etaL = hArr[iL] > SWE_DRY_TOL_M ? hArr[iL] + bed[iL] : etaC;
      const etaR = hArr[iR] > SWE_DRY_TOL_M ? hArr[iR] + bed[iR] : etaC;
      const etaB = hArr[iB] > SWE_DRY_TOL_M ? hArr[iB] + bed[iB] : etaC;
      const etaT = hArr[iT] > SWE_DRY_TOL_M ? hArr[iT] + bed[iT] : etaC;
      const slope = Math.hypot((etaR - etaL) * inv2Dx, (etaT - etaB) * inv2Dx);
      const froude = spd / Math.sqrt(g * Math.max(h, 0.05));
      const prod =
        spd > 0.08 && (conv > 0.06 || (froude > 0.45 && slope > 0.06))
          ? 2.4 * conv * (0.4 + froude) + 1.5 * slope * froude
          : 0.0;
      const blend =
        0.88 * foam[idx] + 0.03 * (foam[iL] + foam[iR] + foam[iB] + foam[iT]);
      const nextF = clampSwe01((blend + dt * prod) / decayDen);
      foamNext[idx] = nextF;
      foamSum += nextF;
      if (
        bed[idx] > -2.5 ||
        hArr[iL] <= SWE_DRY_TOL_M ||
        hArr[iR] <= SWE_DRY_TOL_M ||
        hArr[iB] <= SWE_DRY_TOL_M ||
        hArr[iT] <= SWE_DRY_TOL_M
      ) {
        peakRunup = Math.max(
          peakRunup,
          Math.max(0.0, etaC - cfg.seaLevelMeters),
        );
      }
    }
  }

  foam.set(foamNext);
  return {
    rollerFoamMean: foamSum / count,
    maxSwashRunupMeters: Math.max(
      peakRunup,
      prevMaxSwashM * Math.max(0.0, 1.0 - 0.15 * dt),
    ),
  };
}

export function bilinearSampleSweGrid(
  N: number,
  dx: number,
  originX: number,
  originY: number,
  eps4: number,
  bed: Float64Array,
  h: Float64Array,
  qx: Float64Array,
  qy: Float64Array,
  foam: Float64Array,
  localXMeters: number,
  localYMeters: number,
): {
  etaMeters: number;
  depthMeters: number;
  bedMeters: number;
  u: number;
  v: number;
  rollerFoam: number;
} {
  const fx = (localXMeters - originX) / dx + 0.5 * N - 0.5;
  const fy = (localYMeters - originY) / dx + 0.5 * N - 0.5;
  const x0 = Math.max(0, Math.min(N - 1, Math.floor(fx)));
  const y0 = Math.max(0, Math.min(N - 1, Math.floor(fy)));
  const x1 = Math.min(N - 1, x0 + 1);
  const y1 = Math.min(N - 1, y0 + 1);
  const tx = clampSwe01(fx - x0);
  const ty = clampSwe01(fy - y0);
  const i00 = y0 * N + x0;
  const i10 = y0 * N + x1;
  const i01 = y1 * N + x0;
  const i11 = y1 * N + x1;
  const w00 = (1.0 - tx) * (1.0 - ty);
  const w10 = tx * (1.0 - ty);
  const w01 = (1.0 - tx) * ty;
  const w11 = tx * ty;
  const bl = (a: number, b: number, c: number, d: number): number =>
    w00 * a + w10 * b + w01 * c + w11 * d;
  const uAt = (i: number): number =>
    desingularizeSweVelocity(h[i], qx[i], eps4);
  const vAt = (i: number): number =>
    desingularizeSweVelocity(h[i], qy[i], eps4);
  const depthMeters = bl(h[i00], h[i10], h[i01], h[i11]);
  const bedMeters = bl(bed[i00], bed[i10], bed[i01], bed[i11]);
  return {
    etaMeters: depthMeters + bedMeters,
    depthMeters,
    bedMeters,
    u: bl(uAt(i00), uAt(i10), uAt(i01), uAt(i11)),
    v: bl(vAt(i00), vAt(i10), vAt(i01), vAt(i11)),
    rollerFoam: bl(foam[i00], foam[i10], foam[i01], foam[i11]),
  };
}

export function evaluateSweLakeAtRestResidual(
  count: number,
  eps4: number,
  targetEtaMeters: number,
  bed: Float64Array,
  hArr: Float64Array,
  qxArr: Float64Array,
  qyArr: Float64Array,
  foamArr: Float64Array,
): {
  maxSurfaceError: number;
  maxSpeed: number;
  minDepth: number;
  hasNonFinite: boolean;
} {
  let maxSurfaceError = 0.0;
  let maxSpeed = 0.0;
  let minDepth = Number.POSITIVE_INFINITY;
  let hasNonFinite = false;
  for (let i = 0; i < count; i++) {
    const h = hArr[i];
    const qx = qxArr[i];
    const qy = qyArr[i];
    if (!Number.isFinite(h + qx + qy + foamArr[i])) {
      hasNonFinite = true;
    }
    minDepth = Math.min(minDepth, h);
    maxSurfaceError = Math.max(
      maxSurfaceError,
      Math.abs(h - Math.max(0.0, targetEtaMeters - bed[i])),
    );
    maxSpeed = Math.max(
      maxSpeed,
      Math.abs(desingularizeSweVelocity(h, qx, eps4)),
      Math.abs(desingularizeSweVelocity(h, qy, eps4)),
    );
  }
  return { maxSurfaceError, maxSpeed, minDepth, hasNonFinite };
}
