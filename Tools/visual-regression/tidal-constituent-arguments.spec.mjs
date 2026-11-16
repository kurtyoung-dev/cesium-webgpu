// tidal-constituent-arguments.spec.mjs — every tidal constituent's astronomical argument equals Schureman's equilibrium argument.
// @purpose Pins TidalConstituents.astronomicalArgument for all 17 EOT20 constituents at several epochs against Schureman's V written in T = 15t + 180 deg (t in UT hours from midnight, read from the calendar date), s, h, p and p1, an independent formula that shares no Doodson number or phase offset with the table (except Sa, pinned to Doodson's h - p1, pyTMD's default form); an S1 phase-offset mutant turns it red.
// @status ACTIVE
//
// WHY THIS REFERENCE. The table stores each constituent as Doodson numbers on
// [tau, s, h, p, N', ps] plus a constant phase offset. A spec that recomputes
// the argument from the same numbers and offset only restates the table. The
// reference here is the other classical form: Schureman (1958), Manual of
// Harmonic Analysis and Prediction of Tides, Table 2, which writes each V in
// T, the hour angle of the mean Sun (15t + 180 deg at UT hour t), and the mean
// longitudes. T is computed here from the calendar time of day, not from the
// engine's tau. The mean longitudes themselves come from
// TidalArguments.compute; they are the shared input, not the claim under test.
//
// Sa is pinned to Doodson's 056.554, h - p1, which is the form pyTMD applies to
// EOT20; Schureman's tabulation drops the perihelion term (the climatological
// form). Atlas phases are Greenwich lags against these arguments, so a wrong
// offset inverts or quarter-shifts that constituent everywhere.

import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import JulianDate from "../../packages/engine/Source/Core/JulianDate.js";
import TidalArguments from "../../packages/engine/Source/Core/TidalArguments.js";
import TidalConstituents from "../../packages/engine/Source/Core/TidalConstituents.js";
import { importMutated } from "./lib/import-mutated.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CONSTITUENTS_PATH = path.resolve(
  HERE,
  "../../packages/engine/Source/Core/TidalConstituents.js",
);

const DEG = Math.PI / 180.0;

// Schureman Table 2 equilibrium arguments, in degrees, from T and the mean
// longitudes (all in degrees).
const SCHUREMAN_V = Object.freeze({
  M2: ({ T, s, h }) => 2 * T - 2 * s + 2 * h,
  S2: ({ T }) => 2 * T,
  N2: ({ T, s, h, p }) => 2 * T - 3 * s + 2 * h + p,
  K2: ({ T, h }) => 2 * T + 2 * h,
  "2N2": ({ T, s, h, p }) => 2 * T - 4 * s + 2 * h + 2 * p,
  T2: ({ T, h, p1 }) => 2 * T - h + p1,
  K1: ({ T, h }) => T + h - 90,
  O1: ({ T, s, h }) => T - 2 * s + h + 90,
  P1: ({ T, h }) => T - h + 90,
  Q1: ({ T, s, h, p }) => T - 3 * s + h + p + 90,
  S1: ({ T }) => T,
  J1: ({ T, s, h, p }) => T + s + h - p - 90,
  M4: ({ T, s, h }) => 4 * T - 4 * s + 4 * h,
  Mf: ({ s }) => 2 * s,
  Mm: ({ s, p }) => s - p,
  Ssa: ({ h }) => 2 * h,
  Sa: ({ h, p1 }) => h - p1,
});

const EPOCHS = Object.freeze([
  "2026-06-21T12:00:00Z",
  "2026-11-06T03:17:41Z",
  "2031-02-14T21:45:09Z",
  "2019-09-01T00:00:00Z",
]);

function wrapSignedRadians(a) {
  const r = (((a + Math.PI) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
  return r - Math.PI;
}

// UT hours from midnight, from the calendar date. DUT1 is taken as zero, as
// TidalArguments.compute does by default.
function utHoursOfDay(date) {
  const g = JulianDate.toGregorianDate(date);
  return g.hour + g.minute / 60 + (g.second + g.millisecond / 1000) / 3600;
}

function referenceArgumentDegrees(id, date, args) {
  const T = 15.0 * utHoursOfDay(date) + 180.0;
  return SCHUREMAN_V[id]({
    T,
    s: args.s / DEG,
    h: args.h / DEG,
    p: args.p / DEG,
    p1: args.ps / DEG,
  });
}

/**
 * The gate: for every constituent of the EOT20 set and every epoch, the
 * table's argument equals Schureman's.
 *
 * @param {object} Constituents The TidalConstituents namespace under test.
 * @returns {number} The largest difference, in degrees.
 */
function assertArgumentsMatchSchureman(Constituents) {
  const ids = Constituents.EOT20.map((c) => c.id);
  assert.deepEqual(
    [...ids].sort(),
    Object.keys(SCHUREMAN_V).sort(),
    "the reference covers exactly the EOT20 set",
  );
  let worst = 0;
  for (const iso of EPOCHS) {
    const date = JulianDate.fromIso8601(iso);
    const args = TidalArguments.compute(date);
    assert.equal(args.valid, true, `arguments valid at ${iso}`);
    for (const constituent of Constituents.EOT20) {
      const engine = Constituents.astronomicalArgument(constituent, args);
      const reference = referenceArgumentDegrees(constituent.id, date, args);
      const diffDeg =
        Math.abs(wrapSignedRadians(engine - reference * DEG)) / DEG;
      worst = Math.max(worst, diffDeg);
      assert.ok(
        diffDeg < 1.0e-6,
        `${constituent.id} at ${iso}: the table's argument differs from ` +
          `Schureman's V by ${diffDeg.toFixed(6)} deg`,
      );
    }
  }
  return worst;
}

test("1. All 17 EOT20 constituents' astronomical arguments equal Schureman's V at four epochs (S1 = T = 15t + 180 deg)", (t) => {
  const worst = assertArgumentsMatchSchureman(TidalConstituents);
  t.diagnostic(`largest difference ${worst} deg`);
  assert.equal(
    TidalConstituents.fromId("S1").phaseOffsetRadians,
    Math.PI,
    "the S1 row resolved by id carries the 180 deg offset",
  );
});

test("2. MUTANT: S1 with phase offset 0 turns the gate red, 180 deg off", async () => {
  const mutated = (
    await importMutated(CONSTITUENTS_PATH, [
      [
        '  "S1",\n  [1, 1, -1, 0, 0, 0],\n  0.002,\n  180.0,\n',
        '  "S1",\n  [1, 1, -1, 0, 0, 0],\n  0.002,\n  0.0,\n',
      ],
    ])
  ).default;
  assert.throws(() => assertArgumentsMatchSchureman(mutated), {
    code: "ERR_ASSERTION",
    message: /^S1 at .* by 180\.000000 deg/,
  });
});
