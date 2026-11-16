// dive-gate-inputs.spec.mjs - the dive-gate input reader's branch naming (lib/dive-gate-inputs.mjs `diveGateBranchOf`).
// @purpose Pin that an input record names the water engine's gate branch that decides: main's 110 m band on a tree without the gate module, the mask-less 110 m fallback when no rendered tile covers the camera (the FFT ocean off), the sea-level enter band (15 m) and exit band (25 m, a dive depth or a camera below sea level) once a mask covers the camera and the geoid grid is loaded, the 110 m fallback while the grid loads, a dry texel and the inland branches; and that each pinned branch turns red when its clause is made unreachable.
// @status ACTIVE

import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { diveGateBranchOf } from "./lib/dive-gate-inputs.mjs";
import { importMutated } from "./lib/import-mutated.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const MODULE = path.join(here, "lib", "dive-gate-inputs.mjs");

const N = -103.53;
// A plateau 34 m above the geoid sea at (78, 2), the camera 120 m above the sea.
function record(overrides = {}) {
  return {
    ok: true,
    engineHasGateModule: true,
    bands: { fallback: 110, enter: 15, exit: 25 },
    camera: { lonDeg: 78.018, latDeg: 2, height: N + 120 },
    globeHeight: N + 34,
    disableWaterCollision: true,
    diveDepthMeters: 0,
    tileSample: {
      evaluated: true,
      hasWater: true,
      maskValue: 255,
      hasHydroRgba: false,
      hydroTypeCode: 0,
      hasOceanWater: undefined,
      fromProvider: true,
    },
    datum: { raw: "AUTO", resolved: "GEOID" },
    ocean: { facade: false, enabled: null },
    geoid: { gridLoaded: true, sampleMeters: N },
    tide: { meters: 0, source: "equilibrium" },
    ...overrides,
  };
}

function checkBranches(branchOf) {
  // A tree without the gate module: main's band.
  assert.equal(
    branchOf(record({ engineHasGateModule: false })).branch,
    "main-110",
  );
  // No rendered tile under the camera, FFT ocean off: the 110 m fallback allows +34 m.
  const noMask = branchOf(
    record({ tileSample: { evaluated: false, hasWater: false } }),
  );
  assert.equal(noMask.branch, "no-mask-110");
  assert.equal(noMask.allows, true);
  // A covering ocean mask, grid loaded, no dive: the 15 m enter band refuses +34 m.
  const enter = branchOf(record());
  assert.equal(enter.branch, "sea-level-band:enter");
  assert.equal(enter.allows, false);
  // A dive in progress: the 25 m exit band allows +20 m and refuses +34 m.
  const exitA = branchOf(record({ diveDepthMeters: 2.5, globeHeight: N + 20 }));
  assert.equal(exitA.branch, "sea-level-band:exit");
  assert.equal(exitA.allows, true);
  assert.equal(branchOf(record({ diveDepthMeters: 2.5 })).allows, false);
  // The camera below local sea level counts as a dive in progress.
  assert.equal(
    branchOf(record({ camera: { height: N - 5 }, globeHeight: N + 20 })).branch,
    "sea-level-band:exit",
  );
  // The grid still loading: the 110 m fallback.
  assert.equal(
    branchOf(record({ geoid: { gridLoaded: false, sampleMeters: null } }))
      .branch,
    "sea-level-band:geoid-not-loaded-110",
  );
  // An ellipsoid datum puts sea level at 0 m.
  assert.equal(
    branchOf(
      record({ datum: { raw: "AUTO", resolved: "ELLIPSOID" }, globeHeight: 3 }),
    ).allows,
    true,
  );
  // A dry texel refuses; inland evidence allows.
  assert.equal(
    branchOf(record({ tileSample: { evaluated: true, hasWater: false } }))
      .branch,
    "dry-texel",
  );
  assert.equal(
    branchOf(
      record({
        tileSample: {
          evaluated: true,
          hasWater: true,
          hasHydroRgba: true,
          hydroTypeCode: 2,
        },
      }),
    ).branch,
    "inland-hydro-code",
  );
  assert.equal(
    branchOf(
      record({
        tileSample: { evaluated: true, hasWater: true, hasOceanWater: false },
      }),
    ).branch,
    "inland-only-provider",
  );
  assert.equal(
    branchOf(
      record({
        tileSample: { evaluated: true, hasWater: true, fromProvider: false },
      }),
    ).branch,
    "terrain-mask-110",
  );
  // Collision on: no branch of the band runs.
  assert.equal(
    branchOf(record({ disableWaterCollision: false })).allows,
    false,
  );
  // An unread record is never a branch.
  assert.equal(branchOf({ ok: false }).branch, "unread");
}

test("diveGateBranchOf names the deciding branch and its band", () => {
  checkBranches(diveGateBranchOf);
});

async function mustTurnRed(replacements) {
  const mutated = await importMutated(MODULE, replacements);
  let failure;
  try {
    checkBranches(mutated.diveGateBranchOf);
  } catch (error) {
    failure = error;
  }
  assert.ok(
    failure,
    "the check passed against the mutant: the clause is not pinned",
  );
  assert.equal(failure.code, "ERR_ASSERTION");
}

test("mutants: the no-mask fallback, the exit band and the main-tree branch made unreachable each turn the check red", async () => {
  await mustTurnRed([["  if (!evaluated) {", "  if (false && !evaluated) {"]]);
  await mustTurnRed([
    [
      "    const band = diving\n      ? (inputs.bands?.exit ?? 25)",
      "    const band = false && diving\n      ? (inputs.bands?.exit ?? 25)",
    ],
  ]);
  await mustTurnRed([
    [
      "  if (inputs.engineHasGateModule !== true) {",
      "  if (false && inputs.engineHasGateModule !== true) {",
    ],
  ]);
});
