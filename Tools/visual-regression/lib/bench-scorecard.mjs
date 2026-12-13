// bench-scorecard.mjs — Pure BEFORE/AFTER reducer for unified microbench, GPU frame, and Oklab/pixel scorecards.
//
// @purpose Compares BEFORE and AFTER baseline bundles (microbench.json, landing-cells-report.json, and captured PNGs via Oklab + pixel diff) and renders machine-readable scorecard.json plus Prettier-clean scorecard.md.
// @status ACTIVE

import path from "node:path";

import { readPng } from "../../lib/png-decode.mjs";
import { diffImages } from "./image-diff.mjs";
import { computeOklabParityFromPngs } from "./metrics/oklab-parity-metric.mjs";

export const DEFAULT_THRESHOLDS = Object.freeze({
  perfImprovePct: -5,
  perfRegressPct: 5,
  oklabRegressDeltaE: 0.015,
});

function finiteOrNull(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function round(value, digits = 3) {
  return Number(value.toFixed(digits));
}

function quantile(sorted, q) {
  if (!sorted.length) {
    return null;
  }
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.floor(q * (sorted.length - 1))),
  );
  return sorted[idx];
}

function summarizeSeries(values) {
  if (!Array.isArray(values) || values.length === 0) {
    return { medianMs: null, p95Ms: null };
  }
  const clean = values.filter(
    (v) => typeof v === "number" && Number.isFinite(v),
  );
  if (clean.length === 0) {
    return { medianMs: null, p95Ms: null };
  }
  const sorted = [...clean].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  const median =
    sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return {
    medianMs: round(median),
    p95Ms: round(quantile(sorted, 0.95)),
  };
}

function cellKey(page) {
  return `${page.cell}|${page.renderer}|${page.page}`;
}

function medianOf(values, digits = 3) {
  const clean = values.filter(
    (v) => typeof v === "number" && Number.isFinite(v),
  );
  if (clean.length === 0) {
    return null;
  }
  const sorted = [...clean].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  const med =
    sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return round(med, digits);
}

function lastFinite(values) {
  for (let i = values.length - 1; i >= 0; i--) {
    const v = finiteOrNull(values[i]);
    if (v !== null) {
      return v;
    }
  }
  return null;
}

function extractPageMetrics(page) {
  const frameStats = Array.isArray(page?.perf?.frameTimes?.frameMs)
    ? summarizeSeries(page.perf.frameTimes.frameMs)
    : {
        medianMs: finiteOrNull(page?.perf?.frameTiming?.medianMs),
        p95Ms: finiteOrNull(page?.perf?.frameTiming?.p95Ms),
      };

  const telemetry = page?.readers?.engineTelemetry;
  const syncFallbacks = finiteOrNull(
    telemetry?.pipelineWarmupStats?.syncFallbacks,
  );
  const vramReport = telemetry?.vramBudgetReport;
  const vramBytes =
    finiteOrNull(vramReport?.totalEstimatedBytes) ??
    finiteOrNull(vramReport?.totalBytes) ??
    finiteOrNull(vramReport?.estimatedBytes);
  const fg = telemetry?.frameGraph;
  const frameGraphPasses =
    finiteOrNull(fg?.lastLivePasses) ??
    finiteOrNull(fg?.activePasses) ??
    finiteOrNull(fg?.passCount);
  const aliasedSavedTextures = finiteOrNull(fg?.aliasedSavedTextures);
  const poolAllocatedBytes = finiteOrNull(fg?.poolAllocatedBytesApprox);
  const passCost = page?.perf?.passCost;
  const gpuFrameAvgMs = finiteOrNull(passCost?.frameAvgMs);
  const profiledPassAvgMs = finiteOrNull(passCost?.profiledPassAvgMs);
  const unprofiledAvgMs = finiteOrNull(passCost?.unprofiledAvgMs);
  const passAvgMap = {};
  if (passCost?.passes && typeof passCost.passes === "object") {
    for (const [passName, entry] of Object.entries(passCost.passes)) {
      const avg = finiteOrNull(entry?.avgMs);
      if (avg !== null) {
        passAvgMap[passName] = avg;
      }
    }
  }
  const gpuErrors =
    finiteOrNull(page?.gate?.errorCount) ??
    (Array.isArray(page?.gpuErrors)
      ? page.gpuErrors.length
      : (finiteOrNull(page?.gate?.errors?.length) ?? 0));

  return {
    key: cellKey(page),
    cell: page.cell,
    renderer: page.renderer,
    page: page.page,
    medianFrameMs: frameStats.medianMs,
    p95FrameMs: frameStats.p95Ms,
    gpuFrameAvgMs,
    profiledPassAvgMs,
    unprofiledAvgMs,
    passAvgMap,
    syncFallbacks,
    vramBytes,
    frameGraphPasses,
    aliasedSavedTextures,
    poolAllocatedBytes,
    gpuErrors,
    capturePath: page?.capture?.path ?? null,
    notRun: Boolean(page?.notRun),
  };
}

function aggregatePagesByKey(pages) {
  const grouped = new Map();
  for (const page of pages ?? []) {
    const m = extractPageMetrics(page);
    if (!grouped.has(m.key)) {
      grouped.set(m.key, []);
    }
    grouped.get(m.key).push(m);
  }
  const aggregated = new Map();
  for (const [key, runs] of grouped.entries()) {
    const medFrames = runs
      .map((r) => r.medianFrameMs)
      .filter((v) => v !== null);
    const runSpreadMs =
      medFrames.length > 1
        ? round(Math.max(...medFrames) - Math.min(...medFrames))
        : null;
    const passNames = new Set();
    for (const r of runs) {
      for (const name of Object.keys(r.passAvgMap)) {
        passNames.add(name);
      }
    }
    const passBreakdown = {};
    for (const name of passNames) {
      const val = medianOf(
        runs.map((r) => r.passAvgMap[name]),
        4,
      );
      if (val !== null) {
        passBreakdown[name] = val;
      }
    }
    const capturePaths = runs.map((r) => r.capturePath).filter(Boolean);
    aggregated.set(key, {
      key,
      cell: runs[0].cell,
      renderer: runs[0].renderer,
      page: runs[0].page,
      runCount: runs.length,
      medianFrameMs: medianOf(runs.map((r) => r.medianFrameMs)),
      p95FrameMs: medianOf(runs.map((r) => r.p95FrameMs)),
      runSpreadMs,
      gpuFrameAvgMs: medianOf(
        runs.map((r) => r.gpuFrameAvgMs),
        4,
      ),
      profiledPassAvgMs: medianOf(
        runs.map((r) => r.profiledPassAvgMs),
        4,
      ),
      unprofiledAvgMs: medianOf(
        runs.map((r) => r.unprofiledAvgMs),
        4,
      ),
      passBreakdown,
      syncFallbacks: lastFinite(runs.map((r) => r.syncFallbacks)),
      vramBytes: lastFinite(runs.map((r) => r.vramBytes)),
      frameGraphPasses: lastFinite(runs.map((r) => r.frameGraphPasses)),
      aliasedSavedTextures: lastFinite(runs.map((r) => r.aliasedSavedTextures)),
      poolAllocatedBytes: lastFinite(runs.map((r) => r.poolAllocatedBytes)),
      gpuErrors: runs.reduce((acc, r) => acc + (r.gpuErrors ?? 0), 0),
      capturePath: capturePaths.at(-1) ?? null,
    });
  }
  return aggregated;
}

function resolveCaptureFile(baseDir, rawPath) {
  if (!rawPath) {
    return null;
  }
  return path.isAbsolute(rawPath) ? rawPath : path.resolve(baseDir, rawPath);
}

function maxChannelDeltaOfPngs(pathA, pathB) {
  const a = readPng(pathA);
  const b = readPng(pathB);
  if (a.width !== b.width || a.height !== b.height) {
    return {
      changedPx: null,
      maxChannelDelta: null,
      dimensionMismatch: true,
    };
  }
  const diff = diffImages(a, b, { tolerance: 0 });
  let maxChannelDelta = 0;
  for (let i = 0; i < a.data.length; i += 4) {
    for (let c = 0; c < 3; c++) {
      const d = Math.abs(a.data[i + c] - b.data[i + c]);
      if (d > maxChannelDelta) {
        maxChannelDelta = d;
      }
    }
  }
  return {
    changedPx: diff.changedPx,
    mismatchPct: round(diff.mismatchPct ?? 0, 4),
    maxChannelDelta,
    dimensionMismatch: false,
  };
}

function classifyPerf(beforeMs, afterMs, thresholds) {
  if (beforeMs === null || afterMs === null || beforeMs <= 0) {
    return { pctDelta: null, speedup: null, status: "UNMEASURED" };
  }
  const pctDelta = round(((afterMs - beforeMs) / beforeMs) * 100, 2);
  const speedup = afterMs > 0 ? round(beforeMs / afterMs, 3) : null;
  let status = "UNCHANGED";
  if (pctDelta <= thresholds.perfImprovePct) {
    status = "IMPROVED";
  } else if (pctDelta >= thresholds.perfRegressPct) {
    status = "REGRESSED";
  }
  return { pctDelta, speedup, status };
}

/**
 * Compares BEFORE and AFTER baseline bundles and returns a structured scorecard.
 *
 * @param {{before: object, after: object, thresholds?: object, measurePngs?: Function}} input
 * @returns {object}
 */
export function compareBaselines({
  before,
  after,
  thresholds = DEFAULT_THRESHOLDS,
  measurePngs,
}) {
  const cfg = { ...DEFAULT_THRESHOLDS, ...thresholds };
  const beforeBenchMap = new Map(
    (before?.microbench?.benchmarks ?? []).map((b) => [b.id, b]),
  );
  const afterBenchMap = new Map(
    (after?.microbench?.benchmarks ?? []).map((b) => [b.id, b]),
  );
  const benchIds = new Set([...beforeBenchMap.keys(), ...afterBenchMap.keys()]);

  const microbenchmarks = [];
  for (const id of benchIds) {
    const b = beforeBenchMap.get(id);
    const a = afterBenchMap.get(id);
    const bMs = finiteOrNull(b?.medianMs);
    const aMs = finiteOrNull(a?.medianMs);
    const delta = classifyPerf(bMs, aMs, cfg);
    const parityOk = a?.parityOk !== false && b?.parityOk !== false;
    const wasmUsed = a?.wasmUsed ?? b?.wasmUsed ?? null;
    microbenchmarks.push({
      id,
      suite: a?.suite ?? b?.suite ?? "unknown",
      beforeMedianMs: bMs,
      afterMedianMs: aMs,
      pctDelta: delta.pctDelta,
      speedup: delta.speedup,
      parityOk,
      wasmUsed,
      status: !parityOk ? "REGRESSED" : delta.status,
    });
  }

  const beforePages = aggregatePagesByKey(before?.landingReport?.pages ?? []);
  const afterPages = aggregatePagesByKey(after?.landingReport?.pages ?? []);
  const pageKeys = new Set([...beforePages.keys(), ...afterPages.keys()]);

  const cells = [];
  for (const key of pageKeys) {
    const b = beforePages.get(key) ?? null;
    const a = afterPages.get(key) ?? null;
    const perf = classifyPerf(
      b?.medianFrameMs ?? null,
      a?.medianFrameMs ?? null,
      cfg,
    );

    let visual = null;
    const pathA = b?.capturePath
      ? resolveCaptureFile(before.baseDir ?? ".", b.capturePath)
      : null;
    const pathB = a?.capturePath
      ? resolveCaptureFile(after.baseDir ?? ".", a.capturePath)
      : null;
    if (pathA && pathB) {
      if (typeof measurePngs === "function") {
        visual = measurePngs(pathA, pathB);
      } else {
        try {
          const px = maxChannelDeltaOfPngs(pathA, pathB);
          const oklab = px.dimensionMismatch
            ? null
            : computeOklabParityFromPngs(pathA, pathB);
          visual = {
            ...px,
            oklabFullMeanDeltaE: oklab?.full?.meanDeltaE ?? null,
            oklabSkyMeanDeltaE: oklab?.sky?.meanDeltaE ?? null,
            oklabSurfaceMeanDeltaE: oklab?.surface?.meanDeltaE ?? null,
          };
        } catch (error) {
          visual = { error: error.message };
        }
      }
    }

    const syncFallbacksBefore = b?.syncFallbacks ?? null;
    const syncFallbacksAfter = a?.syncFallbacks ?? b?.syncFallbacks ?? null;
    const syncFallbackRegressed =
      syncFallbacksBefore !== null &&
      syncFallbacksAfter !== null &&
      syncFallbacksAfter > syncFallbacksBefore;
    const gpuErrorsAfter = a?.gpuErrors ?? b?.gpuErrors ?? 0;
    const oklabDelta = finiteOrNull(visual?.oklabFullMeanDeltaE);
    const hasHardRegression =
      gpuErrorsAfter > 0 ||
      syncFallbackRegressed ||
      (oklabDelta !== null && oklabDelta > cfg.oklabRegressDeltaE) ||
      perf.status === "REGRESSED";

    let status = perf.status;
    if (hasHardRegression) {
      status = "REGRESSED";
    } else if (status === "UNMEASURED" && oklabDelta !== null) {
      status = "UNCHANGED";
    }

    const passNames = new Set([
      ...Object.keys(b?.passBreakdown ?? {}),
      ...Object.keys(a?.passBreakdown ?? {}),
    ]);
    const passes = [];
    for (const passName of passNames) {
      const bAvg = finiteOrNull(b?.passBreakdown?.[passName]);
      const aAvg = finiteOrNull(a?.passBreakdown?.[passName]);
      if (b !== null && bAvg !== null && a !== null && aAvg === null) {
        passes.push({
          passName,
          beforeAvgMs: bAvg,
          afterAvgMs: null,
          pctDelta: -100,
          status: "ELIMINATED",
        });
      } else if (b !== null && bAvg === null && a !== null && aAvg !== null) {
        passes.push({
          passName,
          beforeAvgMs: null,
          afterAvgMs: aAvg,
          pctDelta: null,
          status: "ADDED",
        });
      } else {
        const pDelta = classifyPerf(bAvg, aAvg, cfg);
        passes.push({
          passName,
          beforeAvgMs: bAvg,
          afterAvgMs: aAvg,
          pctDelta: pDelta.pctDelta,
          status: pDelta.status,
        });
      }
    }

    cells.push({
      key,
      cell: a?.cell ?? b?.cell,
      renderer: a?.renderer ?? b?.renderer,
      page: a?.page ?? b?.page,
      runCount: a?.runCount ?? b?.runCount ?? 1,
      runSpreadMs: a?.runSpreadMs ?? b?.runSpreadMs ?? null,
      beforeMedianFrameMs: b?.medianFrameMs ?? null,
      afterMedianFrameMs: a?.medianFrameMs ?? null,
      p95FrameMs: a?.p95FrameMs ?? b?.p95FrameMs ?? null,
      gpuFrameAvgMs: a?.gpuFrameAvgMs ?? b?.gpuFrameAvgMs ?? null,
      beforeGpuFrameAvgMs: b?.gpuFrameAvgMs ?? null,
      afterGpuFrameAvgMs: a?.gpuFrameAvgMs ?? null,
      pctDelta: perf.pctDelta,
      speedup: perf.speedup,
      syncFallbacks: syncFallbacksAfter,
      beforeVramBytes: b?.vramBytes ?? null,
      vramBytes: a?.vramBytes ?? b?.vramBytes ?? null,
      frameGraphPasses: a?.frameGraphPasses ?? b?.frameGraphPasses ?? null,
      aliasedSavedTextures:
        a?.aliasedSavedTextures ?? b?.aliasedSavedTextures ?? null,
      poolAllocatedBytes:
        a?.poolAllocatedBytes ?? b?.poolAllocatedBytes ?? null,
      gpuErrors: gpuErrorsAfter,
      passes,
      visual,
      status,
    });
  }

  const allStatuses = [
    ...microbenchmarks.map((m) => m.status),
    ...cells.map((c) => c.status),
  ];
  const counts = {
    IMPROVED: allStatuses.filter((s) => s === "IMPROVED").length,
    UNCHANGED: allStatuses.filter((s) => s === "UNCHANGED").length,
    REGRESSED: allStatuses.filter((s) => s === "REGRESSED").length,
    UNMEASURED: allStatuses.filter((s) => s === "UNMEASURED").length,
  };

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    beforeTag: before?.tag ?? "before",
    afterTag: after?.tag ?? "after",
    thresholds: cfg,
    counts,
    microbenchmarks,
    cells,
  };
}

function fmt(value, suffix = "") {
  return value === null || value === undefined ? "n/a" : `${value}${suffix}`;
}

/**
 * Formats a scorecard object into Prettier-clean Markdown tables.
 *
 * @param {object} scorecard
 * @returns {string}
 */
export function renderScorecardMarkdown(scorecard) {
  const lines = [
    `# Performance & Visual Scorecard (${scorecard.beforeTag} -> ${scorecard.afterTag})`,
    "",
    `- Improved: ${scorecard.counts.IMPROVED}`,
    `- Unchanged: ${scorecard.counts.UNCHANGED}`,
    `- Regressed: ${scorecard.counts.REGRESSED}`,
    `- Unmeasured: ${scorecard.counts.UNMEASURED}`,
    "",
    "## Microbenchmarks",
    "",
    "| ID | Suite | Before (ms) | After (ms) | Delta (%) | Speedup | Status |",
    "| --- | --- | ---: | ---: | ---: | ---: | --- |",
  ];
  for (const b of scorecard.microbenchmarks) {
    lines.push(
      `| ${b.id} | ${b.suite} | ${fmt(b.beforeMedianMs)} | ${fmt(b.afterMedianMs)} | ${fmt(b.pctDelta, "%")} | ${fmt(b.speedup, "x")} | ${b.status} |`,
    );
  }
  lines.push(
    "",
    "## GPU & Frame Performance",
    "",
    "| Cell | Runs | Before (ms) | After (ms) | P95 (ms) | GPU Avg (ms) | Delta (%) | FG Passes | Sync Fallbacks | Before VRAM (MiB) | VRAM (MiB) | VRAM (B) | Status |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
  );
  for (const c of scorecard.cells) {
    const beforeMiB =
      c.beforeVramBytes !== null && c.beforeVramBytes !== undefined
        ? round(c.beforeVramBytes / (1024 * 1024), 2)
        : null;
    const afterMiB =
      c.vramBytes !== null && c.vramBytes !== undefined
        ? round(c.vramBytes / (1024 * 1024), 2)
        : null;
    lines.push(
      `| ${c.key} | ${fmt(c.runCount)} | ${fmt(c.beforeMedianFrameMs)} | ${fmt(c.afterMedianFrameMs)} | ${fmt(c.p95FrameMs)} | ${fmt(c.afterGpuFrameAvgMs ?? c.gpuFrameAvgMs)} | ${fmt(c.pctDelta, "%")} | ${fmt(c.frameGraphPasses)} | ${fmt(c.syncFallbacks)} | ${fmt(beforeMiB)} | ${fmt(afterMiB)} | ${fmt(c.vramBytes)} | ${c.status} |`,
    );
  }
  const hasPassRows = scorecard.cells.some(
    (c) => Array.isArray(c.passes) && c.passes.length > 0,
  );
  if (hasPassRows) {
    lines.push(
      "",
      "## GPU Pass Breakdown",
      "",
      "| Cell | Pass | Before (ms) | After (ms) | Delta (%) | Status |",
      "| --- | --- | ---: | ---: | ---: | --- |",
    );
    for (const c of scorecard.cells) {
      for (const p of c.passes ?? []) {
        lines.push(
          `| ${c.key} | ${p.passName} | ${fmt(p.beforeAvgMs)} | ${fmt(p.afterAvgMs)} | ${fmt(p.pctDelta, "%")} | ${p.status} |`,
        );
      }
    }
  }
  lines.push(
    "",
    "## Visual Parity (Oklab + Pixel)",
    "",
    "| Cell | Changed px | Max Ch Delta | Oklab Full dE | Oklab Sky dE | Oklab Surface dE | GPU Errors |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
  );
  for (const c of scorecard.cells) {
    const v = c.visual ?? {};
    lines.push(
      `| ${c.key} | ${fmt(v.changedPx)} | ${fmt(v.maxChannelDelta)} | ${fmt(v.oklabFullMeanDeltaE)} | ${fmt(v.oklabSkyMeanDeltaE)} | ${fmt(v.oklabSurfaceMeanDeltaE)} | ${c.gpuErrors} |`,
    );
  }
  lines.push("");
  return lines.join("\n");
}
