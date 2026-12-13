// wave11-realism-parity.spec.mjs — fixture contract and runtime inertness mutant for probe-wave11-realism-parity.mjs.
// @purpose Pins `judgeWave11RealismStep` against clean and failing WebGPU/WebGL2 step records at `WAVE11_REALISM_LIMITS`, with an in-memory `if (false && ...)` inertness mutant verifying day->dusk optical shift enforcement.
// @status ACTIVE

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { judgeWave11RealismStep } from "./lib/wave11-realism-steps.mjs";
import { WAVE11_REALISM_LIMITS } from "./probe-wave11-realism-parity.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function cleanRecord(overrides = {}) {
  return {
    renderer: "webgpu",
    realismConfigured: true,
    weatheringApplied: true,
    gate: { armed: 1, total: 0, errors: [], deviceLost: null },
    consoleErrors: [],
    frame: {
      nonBlackFraction: 0.72,
      colourBuckets: 48,
      meanLuma: 42.0,
      dayMeanLuma: 118.0,
    },
    ...overrides,
  };
}

test("judgeWave11RealismStep passes valid day and dusk records and rejects GPU errors or frozen frames", () => {
  assert.deepEqual(
    judgeWave11RealismStep(cleanRecord(), WAVE11_REALISM_LIMITS),
    { pass: true, reasons: [] },
  );
  assert.equal(
    judgeWave11RealismStep(
      cleanRecord({ requireTileset: true, tilesetLoaded: false }),
      WAVE11_REALISM_LIMITS,
    ).pass,
    false,
  );
  assert.equal(
    judgeWave11RealismStep(
      cleanRecord({ realismConfigured: false }),
      WAVE11_REALISM_LIMITS,
    ).pass,
    false,
  );
  assert.equal(
    judgeWave11RealismStep(
      cleanRecord({
        frame: {
          nonBlackFraction: 0.7,
          colourBuckets: 40,
          meanLuma: 117.0,
          dayMeanLuma: 118.0,
        },
      }),
      WAVE11_REALISM_LIMITS,
    ).pass,
    false,
  );
});

test("inertness mutant (`if (false && typeof record.frame?.dayMeanLuma === 'number')`) turns dusk delta gate RED", async () => {
  const src = readFileSync(
    path.join(__dirname, "lib/wave11-realism-steps.mjs"),
    "utf8",
  );
  const mut = src.replace(
    'typeof record.frame?.dayMeanLuma === "number"',
    'false && typeof record.frame?.dayMeanLuma === "number"',
  );
  assert.notEqual(mut, src);
  const mod = await import(
    `data:text/javascript;base64,${Buffer.from(mut, "utf8").toString("base64")}`
  );
  const res = mod.judgeWave11RealismStep(
    cleanRecord({
      frame: {
        nonBlackFraction: 0.7,
        colourBuckets: 40,
        meanLuma: 117.0,
        dayMeanLuma: 118.0,
      },
    }),
    WAVE11_REALISM_LIMITS,
  );
  assert.equal(res.pass, true);
});
