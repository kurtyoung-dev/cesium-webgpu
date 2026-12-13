// pipeline-warmup-latency-verdict.spec.mjs — fixture contract and runtime inertness mutant for probe-pipeline-warmup-latency's step judgement.
// @purpose Pins `judgeWarmupStep` against clean and failing fixture records at `WARMUP_PROBE_LIMITS`, with an in-memory `if (false && ...)` inertness mutant verifying that dead-pass culling enforcement cannot go silently inert.
// @status ACTIVE

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { judgeWarmupStep } from "./lib/pipeline-warmup-latency-steps.mjs";
import { WARMUP_PROBE_LIMITS } from "./probe-pipeline-warmup-latency.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function cleanRecord(overrides = {}) {
  return {
    expectCulledAutoExposure: false,
    warmup: {
      backend: "webgpu",
      compileCount: 12,
      compileMsP50: 1.4,
      compileMsP95: 4.8,
      compileMsMax: 6.1,
      syncFallbacks: 0,
      wrongModuleHits: 0,
      failed: 0,
      maxConcurrent: 2,
    },
    frameGraph: {
      lastLivePasses: 5,
      lastCulledPasses: 0,
      poolAllocatedTextures: 3,
      aliasedSavedTextures: 4,
    },
    gate: { armed: 1, total: 0, errors: [], deviceLost: null },
    consoleErrors: [],
    frame: { nonBlackFraction: 0.42 },
    ...overrides,
  };
}

test("judgeWarmupStep passes clean active-Tonemap and culled-AutoExposure records", () => {
  assert.deepEqual(judgeWarmupStep(cleanRecord(), WARMUP_PROBE_LIMITS), {
    pass: true,
    reasons: [],
  });
  assert.deepEqual(
    judgeWarmupStep(
      cleanRecord({
        expectCulledAutoExposure: true,
        frameGraph: {
          lastLivePasses: 3,
          lastCulledPasses: 1,
          poolAllocatedTextures: 3,
        },
      }),
      WARMUP_PROBE_LIMITS,
    ),
    { pass: true, reasons: [] },
  );
});

test("judgeWarmupStep rejects WebGPU errors, warmup failures, pool bloat, and unculled AutoExposure", () => {
  const badGpu = judgeWarmupStep(
    cleanRecord({
      gate: {
        armed: 1,
        total: 1,
        errors: [{ message: "err" }],
        deviceLost: null,
      },
    }),
    WARMUP_PROBE_LIMITS,
  );
  assert.equal(badGpu.pass, false);
  assert.match(badGpu.reasons[0], /uncaptured WebGPU error/);

  const badPool = judgeWarmupStep(
    cleanRecord({
      frameGraph: {
        lastLivePasses: 5,
        lastCulledPasses: 0,
        poolAllocatedTextures: 9,
      },
    }),
    WARMUP_PROBE_LIMITS,
  );
  assert.equal(badPool.pass, false);
  assert.match(badPool.reasons[0], /poolAllocatedTextures 9/);

  const unculledAe = judgeWarmupStep(
    cleanRecord({
      expectCulledAutoExposure: true,
      frameGraph: {
        lastLivePasses: 4,
        lastCulledPasses: 0,
        poolAllocatedTextures: 3,
      },
    }),
    WARMUP_PROBE_LIMITS,
  );
  assert.equal(unculledAe.pass, false);
  assert.match(
    unculledAe.reasons[0],
    /expected AutoExposure dead-pass culling/,
  );
});

test("inertness mutant (`if (false && expectsCull ...)`) turns dead-pass culling check RED", async () => {
  const stepsPath = path.join(
    __dirname,
    "lib/pipeline-warmup-latency-steps.mjs",
  );
  const src = readFileSync(stepsPath, "utf8");
  const mutated = src.replace(
    "if (expectsCull && !(fg.lastCulledPasses >= 1)) {",
    "if (false && expectsCull && !(fg.lastCulledPasses >= 1)) {",
  );
  assert.notEqual(mutated, src);
  const dataUrl = `data:text/javascript;base64,${Buffer.from(mutated, "utf8").toString("base64")}`;
  const mod = await import(dataUrl);
  const res = mod.judgeWarmupStep(
    cleanRecord({
      expectCulledAutoExposure: true,
      frameGraph: {
        lastLivePasses: 4,
        lastCulledPasses: 0,
        poolAllocatedTextures: 3,
      },
    }),
    WARMUP_PROBE_LIMITS,
  );
  assert.equal(
    res.pass,
    true,
    "Inertness mutant must falsely pass an unculled AutoExposure step",
  );
});
