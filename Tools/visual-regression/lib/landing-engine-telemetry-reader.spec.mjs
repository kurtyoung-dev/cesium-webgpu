// landing-engine-telemetry-reader.spec.mjs — Pure Node checks for engine-telemetry reader.
//
// @purpose Verifies pageReadEngineTelemetry and buildEngineTelemetryRecord report live CesiumDebug telemetry accurately and preserve NOT AVAILABLE seams when subsystems are absent; the renderer's live TAA and FXAA switches (taaEnabled, fxaaEnabled) join the record after its existing keys, which read as they did before.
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

// THE TWO ANTI-ALIASING FLAGS. `taaEnabled` and `fxaaEnabled` are the
// renderer's live TAA and FXAA stage switches as CesiumDebug.postProcess()
// reports them. They join the record after its existing keys; every existing
// key reads as it did before they existed. The records below are what the
// reader returned for these six fakes before the two flags were added.

/** Six CesiumDebug fakes: what a WebGPU page, a WebGL page and a broken seam hand the reader. */
function telemetryFakes() {
  const counts = {};
  const stats = () => ({ compiled: 12, pending: 0 });
  const vram = (msaa) => () => ({
    drawingBuffer: `1280x720 (msaa=${msaa})`,
    totalMB: 64,
  });
  const cache = () => ({ hits: 3, misses: 1 });
  const counted = (name, fn) => () => {
    counts[name] = (counts[name] ?? 0) + 1;
    return fn();
  };
  const fakes = {
    webgpuTaaOn: {
      pipelineWarmupStats: stats,
      vramBudgetReport: vram(1),
      cacheStats: cache,
      postProcess: counted("webgpuTaaOn", () => ({
        hasActiveStages: true,
        fxaaEnabled: false,
        taaEnabled: true,
        frameGraph: { activePasses: 5, transientTextures: 2 },
      })),
    },
    webgpuTaaNeverAdded: {
      pipelineWarmupStats: stats,
      vramBudgetReport: vram(4),
      cacheStats: cache,
      postProcess: counted("webgpuTaaNeverAdded", () => ({
        hasActiveStages: true,
        fxaaEnabled: true,
        taaEnabled: undefined,
        frameGraph: { activePasses: 4, transientTextures: 2 },
      })),
    },
    noPostProcessPipeline: {
      pipelineWarmupStats: stats,
      vramBudgetReport: vram(4),
      cacheStats: cache,
      postProcess: counted("noPostProcessPipeline", () => undefined),
    },
    postProcessThrows: {
      pipelineWarmupStats: stats,
      vramBudgetReport: vram(4),
      cacheStats: cache,
      postProcess: counted("postProcessThrows", () => {
        throw new Error("boom");
      }),
    },
    postProcessMissing: {
      pipelineWarmupStats: stats,
      vramBudgetReport: vram(4),
      cacheStats: cache,
    },
    cesiumDebugAbsent: undefined,
  };
  return { fakes, counts };
}

function readWith(fake) {
  const prev = globalThis.CesiumDebug;
  if (fake === undefined) {
    delete globalThis.CesiumDebug;
  } else {
    globalThis.CesiumDebug = fake;
  }
  try {
    return buildEngineTelemetryRecord(pageReadEngineTelemetry());
  } finally {
    if (prev !== undefined) {
      globalThis.CesiumDebug = prev;
    } else {
      delete globalThis.CesiumDebug;
    }
  }
}

const WARMUP_RECORD = { available: true, compiled: 12, pending: 0 };
const CACHE_RECORD = { available: true, hits: 3, misses: 1 };
const vramRecord = (msaa) => ({
  available: true,
  drawingBuffer: `1280x720 (msaa=${msaa})`,
  totalMB: 64,
});
const RECORDS_BEFORE_THE_FLAGS = {
  webgpuTaaOn: {
    available: true,
    pipelineWarmupStats: WARMUP_RECORD,
    vramBudgetReport: vramRecord(1),
    cacheStats: CACHE_RECORD,
    frameGraph: { available: true, activePasses: 5, transientTextures: 2 },
  },
  webgpuTaaNeverAdded: {
    available: true,
    pipelineWarmupStats: WARMUP_RECORD,
    vramBudgetReport: vramRecord(4),
    cacheStats: CACHE_RECORD,
    frameGraph: { available: true, activePasses: 4, transientTextures: 2 },
  },
  noPostProcessPipeline: {
    available: true,
    pipelineWarmupStats: WARMUP_RECORD,
    vramBudgetReport: vramRecord(4),
    cacheStats: CACHE_RECORD,
    frameGraph: {
      available: false,
      reason: "NOT AVAILABLE: CesiumDebug.postProcess().frameGraph",
    },
  },
  postProcessThrows: {
    available: true,
    pipelineWarmupStats: WARMUP_RECORD,
    vramBudgetReport: vramRecord(4),
    cacheStats: CACHE_RECORD,
    frameGraph: {
      available: false,
      reason:
        "NOT AVAILABLE: CesiumDebug.postProcess().frameGraph (threw: boom)",
    },
  },
  postProcessMissing: {
    available: true,
    pipelineWarmupStats: WARMUP_RECORD,
    vramBudgetReport: vramRecord(4),
    cacheStats: CACHE_RECORD,
    frameGraph: {
      available: false,
      reason: "NOT AVAILABLE: CesiumDebug.postProcess",
    },
  },
  cesiumDebugAbsent: {
    available: false,
    reason: "NOT AVAILABLE: globalThis.CesiumDebug",
  },
};
const FLAGS = ["taaEnabled", "fxaaEnabled"];

test("the two anti-aliasing flags are additive: every existing key of every record reads as before, the flags come last, and postProcess() is called once per read", () => {
  const { fakes, counts } = telemetryFakes();
  for (const [name, fake] of Object.entries(fakes)) {
    const rec = readWith(fake);
    const before = RECORDS_BEFORE_THE_FLAGS[name];
    const rest = Object.fromEntries(
      Object.entries(rec).filter(([key]) => !FLAGS.includes(key)),
    );
    assert.deepEqual(rest, before, name);
    const expectedKeys =
      before.available === true
        ? [...Object.keys(before), ...FLAGS]
        : Object.keys(before);
    assert.deepEqual(Object.keys(rec), expectedKeys, name);
  }
  assert.deepEqual(counts, {
    webgpuTaaOn: 1,
    webgpuTaaNeverAdded: 1,
    noPostProcessPipeline: 1,
    postProcessThrows: 1,
  });
});

test("the two anti-aliasing flags read the renderer's live TAA and FXAA switches, and NOT AVAILABLE where postProcess() has none", () => {
  const { fakes } = telemetryFakes();
  const read = (name) => {
    const rec = readWith(fakes[name]);
    return { taaEnabled: rec.taaEnabled, fxaaEnabled: rec.fxaaEnabled };
  };
  assert.deepEqual(read("webgpuTaaOn"), {
    taaEnabled: { available: true, value: true },
    fxaaEnabled: { available: true, value: false },
  });
  assert.deepEqual(read("webgpuTaaNeverAdded"), {
    taaEnabled: {
      available: false,
      reason: "NOT AVAILABLE: CesiumDebug.postProcess().taaEnabled",
    },
    fxaaEnabled: { available: true, value: true },
  });
  assert.deepEqual(read("noPostProcessPipeline"), {
    taaEnabled: {
      available: false,
      reason: "NOT AVAILABLE: CesiumDebug.postProcess().taaEnabled",
    },
    fxaaEnabled: {
      available: false,
      reason: "NOT AVAILABLE: CesiumDebug.postProcess().fxaaEnabled",
    },
  });
  assert.deepEqual(read("postProcessThrows"), {
    taaEnabled: {
      available: false,
      reason:
        "NOT AVAILABLE: CesiumDebug.postProcess().taaEnabled (threw: boom)",
    },
    fxaaEnabled: {
      available: false,
      reason:
        "NOT AVAILABLE: CesiumDebug.postProcess().fxaaEnabled (threw: boom)",
    },
  });
  assert.deepEqual(read("postProcessMissing"), {
    taaEnabled: {
      available: false,
      reason: "NOT AVAILABLE: CesiumDebug.postProcess",
    },
    fxaaEnabled: {
      available: false,
      reason: "NOT AVAILABLE: CesiumDebug.postProcess",
    },
  });
  // A page read by an older reader has no flag entries: NOT AVAILABLE, never false.
  const old = buildEngineTelemetryRecord({ block: {} });
  assert.deepEqual(old.taaEnabled, {
    available: false,
    reason: "NOT AVAILABLE: CesiumDebug.postProcess().taaEnabled",
  });
  assert.deepEqual(old.fxaaEnabled, {
    available: false,
    reason: "NOT AVAILABLE: CesiumDebug.postProcess().fxaaEnabled",
  });
});
