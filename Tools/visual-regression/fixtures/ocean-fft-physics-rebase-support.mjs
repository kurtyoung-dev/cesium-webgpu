// ocean-fft-physics-rebase-support.mjs — deterministic Gaussian mode generator, wave-field metrics, and synchronous ellipsoid anchor-rebase flight harness.
// @purpose Shared statistical wave-field analyzers (Hs, 2D lag correlation, Gerstner crest convergence/foam covariance) and synchronous 12 km / 5,000 km ellipsoid rebase flight helper for ocean-fft-physics-refraction-rebase.spec.mjs.
// @status ACTIVE

import assert from "node:assert/strict";

import Cartesian3 from "../../../packages/engine/Source/Core/Cartesian3.js";
import Ellipsoid from "../../../packages/engine/Source/Core/Ellipsoid.js";
import JulianDate from "../../../packages/engine/Source/Core/JulianDate.js";
import VerticalDatum from "../../../packages/engine/Source/Core/VerticalDatum.js";
import FeatureRendererKey from "../../../packages/engine/Source/Renderer/FeatureRendererKey.js";
import OceanSurfacePrimitive from "../../../packages/engine/Source/Scene/OceanSurfacePrimitive.js";

const N = 256;

export function deterministicGaussPair(mx, mz, saltBase) {
  const hash = (a, b, s) => {
    let h =
      (0x243f6a88 ^
        Math.imul(a + 512, 0x9e3779b1) ^
        Math.imul(b + 512, 0x85ebca77) ^
        Math.imul(s, 0xc2b2ae35)) >>>
      0;
    h = (h ^ (h >>> 16)) >>> 0;
    h = Math.imul(h, 0x7feb352d) >>> 0;
    h = (h ^ (h >>> 15)) >>> 0;
    return Math.max((h >>> 0) / 0xffffffff, 1e-7);
  };
  const u1 = hash(mx, mz, saltBase + 1);
  const v1 = hash(mx, mz, saltBase + 2);
  const u2 = hash(mx, mz, saltBase + 3);
  const v2 = hash(mx, mz, saltBase + 4);
  return [
    Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * v1),
    Math.sqrt(-2.0 * Math.log(u2)) * Math.cos(2.0 * Math.PI * v2),
  ];
}

export function bestShift2D(dy0, dy1, maxLag = 8, stride = 4) {
  let bestScore = -Infinity;
  let bestDx = 0;
  let bestDz = 0;
  for (let lz = -maxLag; lz <= maxLag; lz++) {
    for (let lx = -maxLag; lx <= maxLag; lx++) {
      let score = 0;
      for (let y = 0; y < N; y += stride) {
        const y1 = (y + lz + N) % N;
        for (let x = 0; x < N; x += stride) {
          score += dy0[y * N + x] * dy1[y1 * N + ((x + lx + N) % N)];
        }
      }
      if (score > bestScore) {
        bestScore = score;
        bestDx = lx;
        bestDz = lz;
      }
    }
  }
  return { bestDx, bestDz, bestScore };
}

export function significantWaveHeight(dyGrid) {
  let sum = 0;
  let sumSq = 0;
  for (let i = 0; i < dyGrid.length; i++) {
    sum += dyGrid[i];
    sumSq += dyGrid[i] * dyGrid[i];
  }
  const mean = sum / dyGrid.length;
  return 4.0 * Math.sqrt(Math.max(0, sumSq / dyGrid.length - mean * mean));
}

export function measureCrestConvergenceAndFoam(f) {
  const {
    dyGrid: dy,
    dxGrid: dx,
    dzGrid: dz,
    mergeOps,
    patchLength,
    choppiness,
  } = f;
  const invTwoWorld = (0.5 * N) / patchLength;
  const dispAt = (i) =>
    mergeOps.assembleDisplacementTexel(dy[i], dx[i], dz[i], choppiness, 0);
  let crestHorizSpan = 0;
  let crestCount = 0;
  let troughHorizSpan = 0;
  let troughCount = 0;
  let foamCrestCov = 0;
  let positiveFoam = 0;

  let sumDy = 0;
  for (let x = 0; x < N; x++) {
    sumDy += dy[64 * N + x];
  }
  const meanDy = sumDy / N;
  const stepBase = (2.0 * patchLength) / N;

  for (let y = 0; y < N; y += 8) {
    const yU = (y + 1) % N;
    const yD = (y + N - 1) % N;
    for (let x = 0; x < N; x += 2) {
      const r = y * N + ((x + 1) % N);
      const l = y * N + ((x + N - 1) % N);
      const u = yU * N + x;
      const d = yD * N + x;
      const c = y * N + x;
      const slopeOut = mergeOps.assembleSlopeAndJacobian(
        (dy[r] - dy[l]) * invTwoWorld,
        (dy[u] - dy[d]) * invTwoWorld,
        (dx[r] - dx[l]) * invTwoWorld,
        (dz[u] - dz[d]) * invTwoWorld,
        (dx[u] - dx[d]) * invTwoWorld,
        (dz[r] - dz[l]) * invTwoWorld,
        choppiness,
        0.92,
        1.8,
      );
      const displacedStepX = stepBase + (dispAt(r).x - dispAt(l).x);
      if (dy[c] > 0.2) {
        crestHorizSpan += displacedStepX;
        crestCount++;
      } else if (dy[c] < -0.2) {
        troughHorizSpan += displacedStepX;
        troughCount++;
      }
      if (slopeOut.w > 0) {
        positiveFoam++;
      }
      foamCrestCov += (dy[c] - meanDy) * slopeOut.w;
    }
  }
  assert.ok(
    crestCount > 10 && troughCount > 10,
    "profile needs crests/troughs",
  );
  return {
    meanCrestStep: crestHorizSpan / crestCount,
    meanTroughStep: troughHorizSpan / troughCount,
    positiveFoam,
    foamCrestCov,
  };
}

/**
 * Spacing between the float32 value nearest `value` and the next float32
 * above it, i.e. the finest step a float32 shader coordinate can resolve there.
 *
 * @param {number} value A finite number.
 * @returns {number} The float32 unit in the last place at `|value|`.
 */
export function float32Ulp(value) {
  const f32 = new Float32Array(1);
  const bits = new Uint32Array(f32.buffer);
  f32[0] = Math.abs(value);
  const base = f32[0];
  bits[0] += 1;
  return f32[0] - base;
}

export function runAnchorRebaseFlight(PrimitiveCtor = OceanSurfacePrimitive) {
  const prim = new PrimitiveCtor({
    tideEnabled: false,
    verticalDatum: VerticalDatum.ELLIPSOID,
    patchExtent: 3000.0,
    patchLength: 250.0,
  });
  let draws = 0;
  const epoch = JulianDate.fromIso8601("2026-06-21T12:00:00Z");
  const mockCtx = {
    isWebGPU: true,
    uniformState: {},
    getFeatureRenderer: (key) => {
      assert.equal(key, FeatureRendererKey.FFT_OCEAN);
      return {
        update() {
          draws += 1;
        },
      };
    },
  };
  const makeFs = (lonRad, latRad, heightM, stepIdx) => ({
    context: mockCtx,
    camera: {
      positionWC: Cartesian3.fromRadians(
        lonRad,
        latRad,
        heightM,
        Ellipsoid.WGS84,
      ),
    },
    time: JulianDate.addSeconds(epoch, stepIdx * 0.5, new JulianDate()),
  });

  const worldMarker = Cartesian3.fromRadians(12100.0 / 6378137.0, 0.0, 0.0);
  // The east phase, in tiles of each cascade, at a fixed world marker:
  // cascade 0 at the patch length plus `_uvOffsetX`, cascades 1 and 2 at their
  // own lengths plus their own carried offsets.
  const evalWorldPhaseX = () => {
    const rel = Cartesian3.subtract(
      worldMarker,
      prim._anchor,
      new Cartesian3(),
    );
    const eastM = Cartesian3.dot(rel, prim._east);
    const raw = [
      eastM / prim._patchLength + prim._uvOffsetX,
      eastM / prim._cascadeLengths[1] + prim._cascadeUvOffsets[0],
      eastM / prim._cascadeLengths[2] + prim._cascadeUvOffsets[2],
    ];
    return raw.map((r) => ((r % 1.0) + 1.0) % 1.0);
  };

  let phaseBeforeRebase = null;
  let phaseAfterRebase = null;
  let maxEllipsoidErrorM = 0;
  // The stride is not a whole number of wave lattices (250 m), so a rebase that
  // loses the fractional phase shows as a jump rather than cancelling out.
  const strideM = 437.3;
  const totalSteps = 32;
  for (let i = 0; i < totalSteps; i++) {
    const prevA0 = prim._a0 ? Cartesian3.clone(prim._a0) : null;
    prim.update(makeFs((i * strideM) / 6378137.0, 0.0, 40.0, i));
    const carto = Ellipsoid.WGS84.cartesianToCartographic(prim._anchor);
    maxEllipsoidErrorM = Math.max(maxEllipsoidErrorM, Math.abs(carto.height));
    if (
      prevA0 &&
      !Cartesian3.equals(prevA0, prim._a0) &&
      phaseAfterRebase === null
    ) {
      phaseAfterRebase = evalWorldPhaseX();
    } else if (phaseAfterRebase === null) {
      phaseBeforeRebase = evalWorldPhaseX();
    }
  }
  assert.equal(draws, totalSteps, "12 km rebase must draw without 1-frame gap");
  assert.ok(
    maxEllipsoidErrorM < 1e-3 &&
      phaseBeforeRebase !== null &&
      phaseAfterRebase !== null,
  );
  for (let cascade = 0; cascade < 3; cascade++) {
    const absJump = Math.abs(
      phaseAfterRebase[cascade] - phaseBeforeRebase[cascade],
    );
    assert.ok(
      Math.min(absJump, 1.0 - absJump) < 1e-4,
      `cascade ${cascade} phase jump: ${absJump}`,
    );
  }

  for (let r = 1; r <= 420; r++) {
    prim.update(
      makeFs(((r * 12050.0) / 6378137.0) % (2.0 * Math.PI), 0.0, 40.0, 100 + r),
    );
  }
  assert.ok(prim._phaseOffsetX >= 0.0 && prim._phaseOffsetX < 1.0);
  assert.ok(prim._phaseOffsetY >= 0.0 && prim._phaseOffsetY < 1.0);
  for (const offset of [
    ...prim._cascadePhaseOffsets,
    ...prim._cascadeUvOffsets,
  ]) {
    assert.ok(offset >= 0.0 && offset < 1.0, `cascade offset ${offset}`);
  }
  // After 5,000 km of flight the UV coordinate at the patch edge still resolves
  // the wave lattice to better than a millimetre in float32.
  const nearEdgeUv = 3000.0 / 250.0 + prim._uvOffsetX;
  assert.ok(Math.abs(nearEdgeUv) < 62.0, `UV stayed unbounded: ${nearEdgeUv}`);
  const latticeResolutionM = float32Ulp(nearEdgeUv) * prim._patchLength;
  assert.ok(
    latticeResolutionM < 1.0e-3,
    `float32 UV resolves only ${latticeResolutionM} m of the wave lattice`,
  );

  prim.resetAnchor();
  assert.equal(prim._a0, undefined);
  assert.equal(prim._phaseOffsetX, 0.0);
  assert.equal(prim._uvOffsetX, 0.0);
  assert.deepEqual(Array.from(prim._cascadeUvOffsets), [0, 0, 0, 0]);
}
