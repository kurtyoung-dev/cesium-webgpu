// landing-engine-telemetry-reader.spec.mjs — Pure Node checks for engine-telemetry reader.
//
// @purpose Verifies pageReadEngineTelemetry and buildEngineTelemetryRecord report live CesiumDebug telemetry accurately and preserve NOT AVAILABLE seams when subsystems are absent.
// @status ACTIVE

import assert from "node:assert/strict";
import test from "node:test";

import {
  ENGINE_TELEMETRY_READER,
  buildEngineTelemetryRecord,
  pageReadEngineTelemetry,
} from "./landing-engine-telemetry-reader.mjs";

test("pageReadEngineTelemetry returns NOT AVAILABLE seam when CesiumDebug is absent", () => {
  const prev = globalThis.CesiumDebug;
  delete globalThis.CesiumDebug;
  try {
    const raw = pageReadEngineTelemetry();
    const rec = buildEngineTelemetryRecord(raw);
    assert.equal(ENGINE_TELEMETRY_READER, "engine-telemetry");
    assert.equal(rec.available, false);
    assert.match(rec.reason, /NOT AVAILABLE: globalThis\.CesiumDebug/);
  } finally {
    if (prev !== undefined) {
      globalThis.CesiumDebug = prev;
    }
  }
});

test("buildEngineTelemetryRecord preserves partial availability without inventing zeros", () => {
  const prev = globalThis.CesiumDebug;
  globalThis.CesiumDebug = {
    pipelineWarmupStats: () => ({ syncFallbacks: 0, warmedCount: 12 }),
    vramBudgetReport: () => null,
    cacheStats: () => {
      throw new Error("cache offline");
    },
    postProcess: () => ({
      frameGraph: { activePasses: 4, transientTextures: 2 },
    }),
  };
  try {
    const rec = buildEngineTelemetryRecord(pageReadEngineTelemetry());
    assert.equal(rec.available, true);
    assert.equal(rec.pipelineWarmupStats.available, true);
    assert.equal(rec.pipelineWarmupStats.syncFallbacks, 0);
    assert.equal(rec.pipelineWarmupStats.warmedCount, 12);
    assert.equal(rec.vramBudgetReport.available, false);
    assert.match(
      rec.vramBudgetReport.reason,
      /NOT AVAILABLE: CesiumDebug\.vramBudgetReport\(\)/,
    );
    assert.equal(rec.cacheStats.available, false);
    assert.match(rec.cacheStats.reason, /threw: cache offline/);
    assert.equal(rec.frameGraph.available, true);
    assert.equal(rec.frameGraph.activePasses, 4);
  } finally {
    if (prev !== undefined) {
      globalThis.CesiumDebug = prev;
    } else {
      delete globalThis.CesiumDebug;
    }
  }
});
