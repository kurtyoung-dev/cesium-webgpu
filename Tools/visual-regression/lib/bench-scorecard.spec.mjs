// bench-scorecard.spec.mjs — Pure Node checks for unified BEFORE/AFTER scorecard reducer.
//
// @purpose Verifies compareBaselines classifies IMPROVED, UNCHANGED, REGRESSED, and UNMEASURED rows across microbench, GPU frame, and Oklab metrics and formats scorecard.md cleanly.
// @status ACTIVE

import assert from "node:assert/strict";
import test from "node:test";

import {
  compareBaselines,
  renderScorecardMarkdown,
} from "./bench-scorecard.mjs";

test("compareBaselines classifies IMPROVED, UNCHANGED, REGRESSED, and UNMEASURED rows", () => {
  const before = {
    tag: "main",
    baseDir: "/tmp/before",
    microbench: {
      benchmarks: [
        {
          id: "wasm-rte",
          suite: "wasm",
          medianMs: 10.0,
          parityOk: true,
          wasmUsed: true,
        },
        { id: "js-mat4", suite: "js", medianMs: 5.0, parityOk: true },
        { id: "missing-after", suite: "js", medianMs: 2.0, parityOk: true },
      ],
    },
    landingReport: {
      pages: [
        {
          cell: "E-D",
          renderer: "webgpu",
          page: "scene",
          perf: { frameTimes: { frameMs: [12, 12, 12] } },
          readers: {
            engineTelemetry: { pipelineWarmupStats: { syncFallbacks: 7 } },
          },
          capture: { path: "e-d.png" },
        },
        {
          cell: "E-H3-atmo-twilight",
          renderer: "webgpu",
          page: "scene",
          perf: { frameTimes: { frameMs: [10, 10, 10] } },
          readers: {
            engineTelemetry: { pipelineWarmupStats: { syncFallbacks: 0 } },
          },
          capture: { path: "twilight.png" },
        },
      ],
    },
  };

  const after = {
    tag: "voronwe",
    baseDir: "/tmp/after",
    microbench: {
      benchmarks: [
        {
          id: "wasm-rte",
          suite: "wasm",
          medianMs: 8.0,
          parityOk: true,
          wasmUsed: true,
        },
        { id: "js-mat4", suite: "js", medianMs: 5.1, parityOk: true },
        { id: "missing-after", suite: "js", medianMs: null, parityOk: true },
      ],
    },
    landingReport: {
      pages: [
        {
          cell: "E-D",
          renderer: "webgpu",
          page: "scene",
          perf: { frameTimes: { frameMs: [10, 10, 10] } },
          readers: {
            engineTelemetry: { pipelineWarmupStats: { syncFallbacks: 7 } },
          },
          capture: { path: "e-d.png" },
        },
        {
          cell: "E-H3-atmo-twilight",
          renderer: "webgpu",
          page: "scene",
          perf: { frameTimes: { frameMs: [10, 10, 10] } },
          readers: {
            engineTelemetry: { pipelineWarmupStats: { syncFallbacks: 1 } },
          },
          capture: { path: "twilight.png" },
        },
      ],
    },
  };

  const card = compareBaselines({
    before,
    after,
    measurePngs: () => ({
      changedPx: 0,
      maxChannelDelta: 0,
      oklabFullMeanDeltaE: 0,
      oklabSkyMeanDeltaE: 0,
      oklabSurfaceMeanDeltaE: 0,
    }),
  });

  const byId = new Map(card.microbenchmarks.map((b) => [b.id, b]));
  assert.equal(byId.get("wasm-rte").status, "IMPROVED");
  assert.equal(byId.get("js-mat4").status, "UNCHANGED");
  assert.equal(byId.get("missing-after").status, "UNMEASURED");

  const byCell = new Map(card.cells.map((c) => [c.key, c]));
  assert.equal(byCell.get("E-D|webgpu|scene").status, "IMPROVED");
  assert.equal(
    byCell.get("E-H3-atmo-twilight|webgpu|scene").status,
    "REGRESSED",
  );
  assert.equal(card.counts.IMPROVED, 2);
  assert.equal(card.counts.UNCHANGED, 1);
  assert.equal(card.counts.REGRESSED, 1);
  assert.equal(card.counts.UNMEASURED, 1);

  const md = renderScorecardMarkdown(card);
  assert.match(md, /# Performance & Visual Scorecard \(main -> voronwe\)/);
  assert.match(md, /wasm-rte/);
  assert.match(md, /E-H3-atmo-twilight\|webgpu\|scene/);
});

test("compareBaselines aggregates multi-run pages, lastLivePasses, and per-pass GPU deltas", () => {
  const before = {
    tag: "round0",
    baseDir: "/tmp/r0",
    microbench: { benchmarks: [] },
    landingReport: {
      pages: [
        {
          cell: "E-D-HDR",
          renderer: "webgpu",
          page: "scene",
          perf: {
            frameTimes: { frameMs: [10, 10, 10] },
            passCost: {
              frameAvgMs: 5.0,
              passes: {
                "Scene Framebuffer Render Pass": { avgMs: 2.5 },
                "PostProcess-Tonemap-Pass": { avgMs: 0.1 },
                "PostProcess-IdentityBlit": { avgMs: 0.12 },
              },
            },
          },
          readers: {
            engineTelemetry: {
              frameGraph: { lastLivePasses: 2 },
              pipelineWarmupStats: { syncFallbacks: 9 },
            },
          },
        },
        {
          cell: "E-D-HDR",
          renderer: "webgpu",
          page: "scene",
          perf: {
            frameTimes: { frameMs: [14, 14, 14] },
            passCost: {
              frameAvgMs: 5.2,
              passes: {
                "Scene Framebuffer Render Pass": { avgMs: 2.7 },
                "PostProcess-Tonemap-Pass": { avgMs: 0.12 },
                "PostProcess-IdentityBlit": { avgMs: 0.14 },
              },
            },
          },
          readers: {
            engineTelemetry: {
              frameGraph: { lastLivePasses: 2 },
              pipelineWarmupStats: { syncFallbacks: 9 },
            },
          },
        },
      ],
    },
  };

  const after = {
    tag: "round1",
    baseDir: "/tmp/r1",
    microbench: { benchmarks: [] },
    landingReport: {
      pages: [
        {
          cell: "E-D-HDR",
          renderer: "webgpu",
          page: "scene",
          perf: {
            frameTimes: { frameMs: [8, 8, 8] },
            passCost: {
              frameAvgMs: 4.1,
              passes: {
                "Scene Framebuffer Render Pass": { avgMs: 2.0 },
                "PostProcess-Tonemap-Pass": { avgMs: 0.11 },
              },
            },
          },
          readers: {
            engineTelemetry: {
              frameGraph: { lastLivePasses: 1 },
              pipelineWarmupStats: { syncFallbacks: 9 },
            },
          },
        },
        {
          cell: "E-D-HDR",
          renderer: "webgpu",
          page: "scene",
          perf: {
            frameTimes: { frameMs: [10, 10, 10] },
            passCost: {
              frameAvgMs: 4.3,
              passes: {
                "Scene Framebuffer Render Pass": { avgMs: 2.2 },
                "PostProcess-Tonemap-Pass": { avgMs: 0.11 },
              },
            },
          },
          readers: {
            engineTelemetry: {
              frameGraph: { lastLivePasses: 1 },
              pipelineWarmupStats: { syncFallbacks: 9 },
            },
          },
        },
      ],
    },
  };

  const card = compareBaselines({ before, after });
  const hdr = card.cells[0];
  assert.equal(hdr.runCount, 2);
  assert.equal(hdr.beforeMedianFrameMs, 12);
  assert.equal(hdr.afterMedianFrameMs, 9);
  assert.equal(hdr.runSpreadMs, 2);
  assert.equal(hdr.frameGraphPasses, 1);
  assert.equal(hdr.status, "IMPROVED");

  const passMap = new Map(hdr.passes.map((p) => [p.passName, p]));
  assert.equal(passMap.get("Scene Framebuffer Render Pass").status, "IMPROVED");
  assert.equal(passMap.get("PostProcess-IdentityBlit").status, "ELIMINATED");

  const md = renderScorecardMarkdown(card);
  assert.match(md, /## GPU Pass Breakdown/);
  assert.match(
    md,
    /PostProcess-IdentityBlit \| 0\.13 \| n\/a \| -100% \| ELIMINATED/,
  );
});
