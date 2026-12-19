/**
 * Downstream-oriented river & estuarine flow rasterizer for `HydroFlowClipmap`
 * Ring 1 (`f16x4` GPU storage buffer). Extracted from `HydroFlowClipmap.ts` so
 * `HydroFlowClipmap.ts` remains comfortably under the 985-line budget while
 * keeping zero WebGPU imports in `Scene/` (`CLAUDE.md` Principle 2).
 *
 * Uses the downhill-oriented Natural Earth 1:10m `NE1R` river polylines
 * (`RiverWaterClassificationProvider`), computes hydraulic flow speed from
 * Strahler order / channel half-width / slope proxy, injects whitewater rapids
 * turbulence, and blends flood/ebb barotropic tidal currents inside estuaries
 * gated by the Public-Domain Ocean/Inland Basin Tensor (`OBT1`).
 *
 * @module Scene/HydroRiverFlowRasterizer
 */

import {
  getGlobalBundledOceanBasinTensor,
  sampleOceanBasinFastPacked,
  type OceanBasinTensorSet,
} from "./OceanBasinTensorMap.js";
import type { RiverPolyline } from "./RiverWaterClassificationProvider.js";
import type { GeographicRectangle } from "./WaterClassificationProvider.js";

const WGS84_MEAN_RADIUS_M = 6378137.0;

export interface RiverFlowSourceLike {
  readonly ready: boolean;
  queryRivers(rectangle: GeographicRectangle): RiverPolyline[];
}

export interface RiverFlowRasterStats {
  riversRasterized: number;
  texelsUpdated: number;
  estuarineTexelsBlended: number;
}

export interface RiverSegmentHydrology {
  speedMps: number;
  turbulence: number;
  dirEast: number;
  dirNorth: number;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Evaluates physically bounded hydraulic velocity `(0.25..4.0 m/s)` and rapids
 * turbulence for a single downhill-oriented river polyline segment.
 */
export function evaluateRiverSegmentHydrology(
  lon0Rad: number,
  lat0Rad: number,
  lon1Rad: number,
  lat1Rad: number,
  halfWidthRad: number,
  strahlerOrder: number,
  bendSharpness = 0.0,
): RiverSegmentHydrology {
  const midLat = 0.5 * (lat0Rad + lat1Rad);
  const cosLat = Math.max(0.15, Math.cos(midLat));
  const dEastM = (lon1Rad - lon0Rad) * WGS84_MEAN_RADIUS_M * cosLat;
  const dNorthM = (lat1Rad - lat0Rad) * WGS84_MEAN_RADIUS_M;
  const segLenM = Math.hypot(dEastM, dNorthM);
  if (!(segLenM > 1.0e-3)) {
    return { speedMps: 0.0, turbulence: 0.0, dirEast: 0.0, dirNorth: 0.0 };
  }
  const invLen = 1.0 / segLenM;
  const dirEast = dEastM * invLen;
  const dirNorth = dNorthM * invLen;

  const halfWidthM = Math.max(15.0, halfWidthRad * WGS84_MEAN_RADIUS_M);
  // Discharge proxy scales with channel cross-section & Strahler order.
  const orderClamped = clamp(strahlerOrder || 6, 1, 12);
  const dischargeProxy = Math.max(
    0.5,
    (halfWidthM / 120.0) * Math.pow(1.45, Math.max(0, orderClamped - 4)),
  );
  // Narrow headwater/upland channels have steeper hydraulic slope than broad
  // lowland floodplain trunks.
  const slopeProxy = clamp(24.0 / Math.max(halfWidthM, 25.0), 0.0004, 0.045);
  const speedMps = clamp(
    0.35 + 0.18 * Math.log1p(dischargeProxy) + 1.8 * Math.sqrt(slopeProxy),
    0.25,
    4.0,
  );
  const rapidsFactor = clamp(
    (speedMps - 0.85) * 0.42 + clamp(bendSharpness, 0.0, 1.0) * 0.35,
    0.0,
    1.0,
  );
  const turbulence = clamp(0.1 + 0.52 * rapidsFactor, 0.08, 0.95);
  return { speedMps, turbulence, dirEast, dirNorth };
}

/**
 * Rasterizes downhill-oriented `NE1R` river channels into `HydroFlowClipmap`
 * Ring 1 (`ring1F32` layout: `[uMps, vMps, surfaceShiftM, turbulence]` per
 * texel). Pure inland channels override surface flow with downstream velocity
 * and zero out tidal bobbing (`surfaceShiftM = 0`); estuarine reaches near
 * connected ocean cells in `OBT1` smoothly mix downstream discharge with
 * flood/ebb barotropic tidal currents (`uTotal = mix(uRiver, uTide, tidalMix)`).
 */
export function rasterizeRiverFlowIntoRing1(
  riverSource: RiverFlowSourceLike | null | undefined,
  ring1Size: number,
  ring1WestRad: number,
  ring1SouthRad: number,
  ring1SpanLonRad: number,
  ring1SpanLatRad: number,
  ring1F32: Float32Array,
  writePackedTexel: (
    tx: number,
    ty: number,
    uMps: number,
    vMps: number,
    surfaceShiftM: number,
    turbulence: number,
  ) => void,
  basinTensor?: OceanBasinTensorSet | null,
): RiverFlowRasterStats {
  const stats: RiverFlowRasterStats = {
    riversRasterized: 0,
    texelsUpdated: 0,
    estuarineTexelsBlended: 0,
  };
  if (
    !riverSource?.ready ||
    !(ring1Size > 0) ||
    !(ring1SpanLonRad > 0) ||
    !(ring1SpanLatRad > 0)
  ) {
    return stats;
  }

  const rect: GeographicRectangle = {
    west: ring1WestRad,
    south: ring1SouthRad,
    east: ring1WestRad + ring1SpanLonRad,
    north: ring1SouthRad + ring1SpanLatRad,
  };
  const candidates = riverSource.queryRivers(rect);
  if (candidates.length === 0) {
    return stats;
  }

  const invSpanLon = 1.0 / ring1SpanLonRad;
  const invSpanLat = 1.0 / ring1SpanLatRad;
  const texelLonRad = ring1SpanLonRad / ring1Size;
  const texelLatRad = ring1SpanLatRad / ring1Size;
  const obt = basinTensor ?? getGlobalBundledOceanBasinTensor() ?? null;

  // Per-texel accumulation weight to blend overlapping tributaries smoothly
  // without allocations beyond one compact scratch array per Ring 1 bake.
  const nTex = ring1Size * ring1Size;
  const weightSum = new Float32Array(nTex);
  const accU = new Float32Array(nTex);
  const accV = new Float32Array(nTex);
  const accTurb = new Float32Array(nTex);

  for (let c = 0; c < candidates.length; c++) {
    const river = candidates[c];
    const verts = river.vertices;
    const vc = Math.floor(verts.length / 3);
    if (vc < 2) {
      continue;
    }
    let hitRiver = false;
    let prevDirE = 0.0;
    let prevDirN = 0.0;
    let hasPrevDir = false;

    for (let i = 0; i < vc - 1; i++) {
      const lon0 = verts[i * 3];
      const lat0 = verts[i * 3 + 1];
      const hw0 = verts[i * 3 + 2];
      const lon1 = verts[(i + 1) * 3];
      const lat1 = verts[(i + 1) * 3 + 1];
      const hw1 = verts[(i + 1) * 3 + 2];

      // Ensure at least ~1.1 texel brush radius so narrow channels cleanly register in Ring 1.
      const hwRad = Math.max(
        0.5 * (hw0 + hw1),
        Math.max(texelLonRad, texelLatRad) * 1.15,
      );
      const segMinLon = Math.min(lon0, lon1) - hwRad;
      const segMaxLon = Math.max(lon0, lon1) + hwRad;
      const segMinLat = Math.min(lat0, lat1) - hwRad;
      const segMaxLat = Math.max(lat0, lat1) + hwRad;

      if (
        segMaxLon < rect.west ||
        segMinLon > rect.east ||
        segMaxLat < rect.south ||
        segMinLat > rect.north
      ) {
        hasPrevDir = false;
        continue;
      }

      const midLat = 0.5 * (lat0 + lat1);
      const cosLat = Math.max(0.15, Math.cos(midLat));
      const dLonM = (lon1 - lon0) * cosLat;
      const dLatM = lat1 - lat0;
      const segLenRad = Math.hypot(dLonM, dLatM);
      if (!(segLenRad > 1.0e-9)) {
        continue;
      }
      const dirE = dLonM / segLenRad;
      const dirN = dLatM / segLenRad;
      const bendSharpness = hasPrevDir
        ? clamp(1.0 - (dirE * prevDirE + dirN * prevDirN), 0.0, 1.0)
        : 0.0;
      prevDirE = dirE;
      prevDirN = dirN;
      hasPrevDir = true;

      const hydro = evaluateRiverSegmentHydrology(
        lon0,
        lat0,
        lon1,
        lat1,
        Math.max(hw0, hw1, river.baseHalfWidthRad),
        river.strahlerOrder,
        bendSharpness,
      );
      if (!(hydro.speedMps > 0.0)) {
        continue;
      }
      const uRiver = hydro.dirEast * hydro.speedMps;
      const vRiver = hydro.dirNorth * hydro.speedMps;

      const txMin = Math.max(
        0,
        Math.floor((segMinLon - ring1WestRad) * invSpanLon * ring1Size),
      );
      const txMax = Math.min(
        ring1Size - 1,
        Math.ceil((segMaxLon - ring1WestRad) * invSpanLon * ring1Size),
      );
      const tyMin = Math.max(
        0,
        Math.floor((segMinLat - ring1SouthRad) * invSpanLat * ring1Size),
      );
      const tyMax = Math.min(
        ring1Size - 1,
        Math.ceil((segMaxLat - ring1SouthRad) * invSpanLat * ring1Size),
      );

      const segDx = lon1 - lon0;
      const segDy = lat1 - lat0;
      const segLenSq = segDx * segDx * cosLat * cosLat + segDy * segDy;
      const invSegLenSq = segLenSq > 1.0e-18 ? 1.0 / segLenSq : 0.0;
      const hwSq = hwRad * hwRad;

      for (let ty = tyMin; ty <= tyMax; ty++) {
        const pLat = ring1SouthRad + ((ty + 0.5) / ring1Size) * ring1SpanLatRad;
        const rowOff = ty * ring1Size;
        for (let tx = txMin; tx <= txMax; tx++) {
          const pLon =
            ring1WestRad + ((tx + 0.5) / ring1Size) * ring1SpanLonRad;
          const relX = (pLon - lon0) * cosLat;
          const relY = pLat - lat0;
          const t = clamp(
            (relX * (segDx * cosLat) + relY * segDy) * invSegLenSq,
            0.0,
            1.0,
          );
          const cx = relX - t * (segDx * cosLat);
          const cy = relY - t * segDy;
          const distSq = cx * cx + cy * cy;
          if (distSq > hwSq) {
            continue;
          }
          const falloff = 1.0 - Math.sqrt(distSq) / hwRad;
          const w = Math.max(
            0.05,
            falloff * (0.5 + 0.5 * (river.strahlerOrder / 10.0)),
          );
          const idx = rowOff + tx;
          weightSum[idx] += w;
          accU[idx] += uRiver * w;
          accV[idx] += vRiver * w;
          accTurb[idx] += hydro.turbulence * w;
          hitRiver = true;
        }
      }
    }
    if (hitRiver) {
      stats.riversRasterized++;
    }
  }

  // Commit rasterized river texels into Ring 1 with estuarine tidal-reversal mixing.
  for (let ty = 0; ty < ring1Size; ty++) {
    const pLat = ring1SouthRad + ((ty + 0.5) / ring1Size) * ring1SpanLatRad;
    const rowOff = ty * ring1Size;
    for (let tx = 0; tx < ring1Size; tx++) {
      const idx = rowOff + tx;
      const w = weightSum[idx];
      if (!(w > 0.0)) {
        continue;
      }
      const pLon = ring1WestRad + ((tx + 0.5) / ring1Size) * ring1SpanLonRad;
      const uRiver = accU[idx] / w;
      const vRiver = accV[idx] / w;
      const turbRiver = accTurb[idx] / w;

      const c4 = idx * 4;
      const existingU = ring1F32[c4];
      const existingV = ring1F32[c4 + 1];
      const existingShiftM = ring1F32[c4 + 2];
      const existingTurb = ring1F32[c4 + 3];

      let oceanMembership01 = 0.0;
      if (obt) {
        const packed = sampleOceanBasinFastPacked(obt, pLon, pLat);
        oceanMembership01 = ((packed >>> 16) & 0xff) / 255.0;
      }

      let outU = uRiver;
      let outV = vRiver;
      let outShiftM = 0.0;
      let outTurb = turbRiver;

      if (oceanMembership01 > 0.15) {
        // Estuarine transition zone: mix downstream freshwater discharge with
        // barotropic flood/ebb tidal currents (allowing flood-tide reversal).
        const tidalMix = clamp((oceanMembership01 - 0.15) / 0.7, 0.0, 1.0);
        outU = uRiver * (1.0 - tidalMix * 0.65) + existingU * tidalMix;
        outV = vRiver * (1.0 - tidalMix * 0.65) + existingV * tidalMix;
        outShiftM = existingShiftM * tidalMix;
        // Estuarine shear increases turbulence when flood tide opposes river discharge.
        const oppose = Math.max(
          0.0,
          -(uRiver * existingU + vRiver * existingV),
        );
        outTurb = clamp(
          Math.max(turbRiver, existingTurb) +
            Math.sqrt(oppose) * 0.22 * tidalMix,
          0.0,
          1.0,
        );
        stats.estuarineTexelsBlended++;
      }

      ring1F32[c4] = outU;
      ring1F32[c4 + 1] = outV;
      ring1F32[c4 + 2] = outShiftM;
      ring1F32[c4 + 3] = outTurb;
      writePackedTexel(tx, ty, outU, outV, outShiftM, outTurb);
      stats.texelsUpdated++;
    }
  }

  return stats;
}

export default {
  evaluateRiverSegmentHydrology,
  rasterizeRiverFlowIntoRing1,
};
