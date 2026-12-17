/**
 * The verdict that an identity page loaded and computed what the same page of
 * a base report did.
 * @purpose Verdict piece for probe-landing-cells.mjs: on every page of an identity cell, given a base report run with the same census-relevant options, compares the page with the same page of the base on what it requested (request classes, `readers.requests`, bundler hashes and tile coordinates folded), which workers it started (worker script classes WITH their counts, `readers.workers`), which pipelines its WebGPU cache holds (descriptor names and stable keys, `readers.pipelineKeys`) and which labelled GPU resources its device created (the `byLabel` keys of the GPU device census with their run-to-run parts folded, lib/landing-gpu-label-class.mjs); the verdict FAILS naming each difference when any of those differs, REPORTS without judging the count differences (requests per class, textures, buffers, render and compute pipelines, shader modules created, resources created without a label by kind), and reads NOT RUN naming the reason when a reader is missing from either report, either page drew a frame before the stage pinned its clock and camera (its `stage.frameNumberAtStage` above 0, naming the side and the count, or absent, as in a report from before the stage recorded it), the two reports ran with different census-relevant options, the base has no page that ran, a set that must hold something is empty on both sides (a census that recorded nothing is a broken instrument, never a pass), the worker set is empty on both sides while the request census shows a script under /Workers/, or Playwright's own worker event saw a worker the page-side census did not.
 * @status ACTIVE
 *
 * SETS AND WORKER COUNTS MUST NOT VARY, OTHER COUNTS MAY. Two runs of one
 * build fetch a tile of an existing class a different number of times and
 * create a different number of textures of one label, so those count
 * differences are recorded and a set difference is a failure. A worker is
 * started by a code path, not by tile timing, so the workers are judged per
 * class WITH their counts. A report compared with itself passes.
 *
 * NO FRAME BEFORE THE PIN. The CesiumViewer page's own render loop draws at
 * the wall clock and the home camera until something stops it, and what those
 * frames make (the Moon's textures and requests, a mipmap pipeline, sky-table
 * kernels) differs from run to run. An identity page holds the loop from the
 * moment the page assigns its Viewer (the render-loop hold of
 * lib/landing-init-scripts.mjs) and the stage records the scene's frame number
 * as it starts. A page that drew before the pin, on either side, makes the
 * verdict NOT RUN, naming the side and the count, and a page without the
 * number (a report from before the stage recorded it) reads NOT RUN too. Past
 * that the sets are compared in full: no row is exempt.
 *
 * WHAT MUST HOLD SOMETHING. Every page requests at least its own document, so
 * an empty request set on both sides means the listener saw nothing. On a
 * WebGPU page the pipeline cache and the device census hold something once the
 * page has drawn. A worker set empty on both sides is accepted only when no
 * request shows a worker script: a page that starts no worker requests none.
 * A WebGL page has no WebGPU pipeline cache and no device census: only its
 * requests and workers are compared, and its reason says so.
 *
 * OPTIONS. Every option the probe accepts is in {@link CENSUS_PARITY_OPTIONS}
 * (it changes what the page does before the read, so base and tip must agree
 * on it, else NOT RUN naming the option) or in {@link CENSUS_EXEMPT_OPTIONS}
 * (it cannot change the page, with the reason); {@link unclassifiedOptionKeys}
 * lets a spec fail on an option that is in neither.
 *
 * NO URL IN A REASON. Every text taken from a record goes through
 * {@link scrub}; a base page that did not run is named by a fixed phrase.
 *
 * @module Tools/visual-regression/lib/landing-default-identity-census
 */

import { LANDING_CELLS } from "./landing-cell-table.mjs";
import {
  censusLabelClasses,
  unlabelledCounts,
} from "./landing-gpu-label-class.mjs";
import { requestKey } from "./landing-request-census.mjs";
import { markRendererMismatch } from "./landing-verdicts.mjs";

/** The verdict's name, the last segment of its id. */
export const DEFAULT_IDENTITY_CENSUS_VERDICT = "default-identity-census";

/** Differences named in a verdict's reason before it counts the rest. */
const REASON_DIFFERENCES = 12;

/** A worker script request: a script under a /Workers/ directory. */
const WORKER_SCRIPT_CLASS = /\/Workers\/[^/]+\.m?js$/;

/**
 * A text taken from a record with every URL-shaped token replaced, so no
 * address reaches a reason. Pure.
 *
 * @param {unknown} text
 * @returns {string}
 */
export function scrub(text) {
  return String(text).replace(
    /\b[a-z][a-z0-9+.-]*:\/\/\S+|\bblob:\S*|\bdata:\S*/gi,
    "<url>",
  );
}

/**
 * The options of the landing probe that change what a page does before the
 * census is read, with the reason beside each. A run and the base report it is
 * compared with must agree on every one of these, else the verdict is NOT RUN
 * and names the option. The window lengths (`frames`, `warmup`,
 * `passFrames`) are compared only when the performance window ran.
 */
export const CENSUS_PARITY_OPTIONS = Object.freeze({
  perf: "adds the performance windows: frames render after the page settles and before the read",
  frames:
    "length of the performance window, which renders that many frames before the read",
  warmup: "frames rendered before the performance window opens",
  passFrames: "frames of the per-pass timing window",
  passFrameWindow:
    "renders extra frames one at a time in the performance window before the read",
  cloudStartupTrace: "installs the cloud start-up trace script in the page",
  readers:
    "the readers render frames (weather ticks, refresh counters) and install page wrappers before the census is read",
  sentinelPositiveControl:
    "assigns window.onmessage on one identity page, which changes the page's own life",
  noCellPerf: "skips the performance window a cell forces",
  waitPipelines: "makes every page wait for pending pipelines before the read",
  noWaitPipelines:
    "waives the wait for pending pipelines a cell asks for, so the read comes earlier",
  headed:
    "a visible window changes frame pacing, and so how many frames render before the read",
});

/**
 * The options of the landing probe that cannot change the page, each with the
 * reason. A page is compared with its twin by cell, renderer and page, whatever
 * these say.
 */
export const CENSUS_EXEMPT_OPTIONS = Object.freeze({
  port: "the port of the origin that serves the page; the page is the same",
  runs: "how many times a page is run; each run is a fresh page and the twin is found by cell, renderer and page",
  reverse: "the order the pages run in; each page is its own browser context",
  renderers:
    "which renderers run; a page is compared with its twin on the same renderer",
  servedBuild:
    "the served-bytes assertion (--serve-built and --no-serve-built); it checks the build and loads nothing into the page",
  repositoryRoot: "which tree is served, which is the very thing compared",
  outputDirectory: "where the receipt and captures are written",
  timeoutMs:
    "the budget of the run; a page that exceeds it reads NOT RUN on its own",
  edgeSlotLock: "the machine slot the run holds",
  cells: "which cells run; a page is compared with its twin of the same cell",
  noWarmUp:
    "the warm-up and prime loads before the first measured arm are separate unmeasured pages",
  ownerLabels:
    "the labels the owners-seen verdict looks for in the census; the page does no extra work for them",
  baseReport: "the report this run is compared with",
  mergeReports:
    "earlier reports whose pages are merged into this report's runs",
  bands: "the thresholds of the performance comparison",
  startupField: "the field the startup comparison reads",
});

/**
 * The option keys among `optionSpecs` that are in neither the parity set nor
 * the exempt set, so a new option of the probe cannot go unclassified. Pure.
 *
 * @param {Array<{key: string}>} optionSpecs Every option the probe accepts.
 * @returns {string[]}
 */
export function unclassifiedOptionKeys(optionSpecs) {
  return [...new Set(optionSpecs.map((spec) => spec.key))]
    .filter(
      (key) =>
        !Object.hasOwn(CENSUS_PARITY_OPTIONS, key) &&
        !Object.hasOwn(CENSUS_EXEMPT_OPTIONS, key),
    )
    .sort();
}

const asList = (value) =>
  [
    ...new Set(
      String(value ?? "")
        .split(",")
        .map((item) => item.trim())
        .filter((item) => item.length > 0),
    ),
  ]
    .sort()
    .join(",");

/** The parity options compared as one value each, with the flag that names them. */
const SIMPLE_PARITY = [
  ["cloudStartupTrace", "--cloud-startup-trace", (v) => v === true],
  ["passFrameWindow", "--pass-frame-window", (v) => v ?? 0],
  ["readers", "--readers", asList],
  ["sentinelPositiveControl", "--sentinel-positive-control", (v) => v === true],
  ["noCellPerf", "--no-cell-perf", (v) => v === true],
  ["waitPipelines", "--wait-pipelines", (v) => v === true],
  ["noWaitPipelines", "--no-wait-pipelines", (v) => v === true],
  ["headed", "--headed", (v) => v === true],
];

/**
 * The parity options of a run (the probe's parsed options, or the fields of a
 * base report arranged the same way).
 *
 * @param {object} run
 * @returns {object}
 */
export function censusOptionsOf(run) {
  const perf = run?.perf === true;
  const out = {
    perf,
    windows: perf
      ? {
          frames: run.frames ?? null,
          warmup: run.warmup ?? null,
          passFrames: run.passFrames ?? null,
        }
      : null,
  };
  for (const [key, , normal] of SIMPLE_PARITY) {
    out[key] = normal(run?.[key]);
  }
  return out;
}

/**
 * The census options of a base report: its `perf` and `windows` fields and
 * the parsed options the runtime receipt records under `options`.
 *
 * @param {object} report
 * @returns {object}
 */
export function censusOptionsOfReport(report) {
  return censusOptionsOf({
    ...report?.options,
    perf: report?.perf === true,
    frames: report?.windows?.frames,
    warmup: report?.windows?.warmup,
    passFrames: report?.windows?.passFrames,
  });
}

/**
 * The census options of this run and of the base report, for the verdicts'
 * comparison; empty when there is no base report.
 *
 * @param {object} options The probe's parsed options.
 * @param {object|null} baseReport
 * @returns {{tip?: object, base?: object}}
 */
export function censusOptionPair(options, baseReport) {
  return baseReport
    ? {
        tip: censusOptionsOf(options),
        base: censusOptionsOfReport(baseReport),
      }
    : {};
}

const shown = (value) =>
  value === ""
    ? "none"
    : value === null || value === undefined
      ? "unset"
      : value;

const WINDOW_FLAGS = [
  ["frames", "--frames"],
  ["warmup", "--warmup"],
  ["passFrames", "--pass-frames"],
];

/** The census options the two runs differ in, as named differences. */
function optionDifferences(tip, base) {
  const out = [];
  if (tip.perf !== base.perf) {
    out.push(`--perf (tip ${tip.perf}, base ${base.perf})`);
  } else if (tip.perf) {
    for (const [field, flag] of WINDOW_FLAGS) {
      if (tip.windows[field] !== base.windows[field]) {
        out.push(
          `${flag} (tip ${tip.windows[field]}, base ${base.windows[field]})`,
        );
      }
    }
  }
  for (const [key, flag] of SIMPLE_PARITY) {
    if (tip[key] !== base[key]) {
      out.push(`${flag} (tip ${shown(tip[key])}, base ${shown(base[key])})`);
    }
  }
  return out;
}

const isIdentityPage = (page) =>
  Object.hasOwn(LANDING_CELLS, page?.cell) &&
  LANDING_CELLS[page.cell].identity === true;

const ran = (page) => page?.notRun === null || page?.notRun === undefined;

/** The base page this page is compared with, or why there is none. */
function twinOf(page, basePages) {
  const candidates = basePages.filter(
    (other) =>
      other?.cell === page.cell &&
      other?.renderer === page.renderer &&
      other?.page === page.page,
  );
  if (candidates.length === 0) {
    return {
      reason:
        "the base report has no page of this cell, renderer and page; run the base with the same --cells",
    };
  }
  const ranOnes = candidates.filter(ran);
  if (ranOnes.length === 0) {
    return {
      reason:
        "the base report's page did not run (its own stage verdict says why)",
    };
  }
  return {
    twin: ranOnes.find((other) => other.run === page.run) ?? ranOnes[0],
  };
}

/**
 * The frames a side's page drew before the stage pinned its clock and camera,
 * as reasons: one when the stage's frame number (`stage.frameNumberAtStage`)
 * is above 0, naming the side and the count, and one when the page carries no
 * such number (a report from before the stage recorded it). Empty when the
 * page drew nothing first. Pure.
 *
 * @param {string} side `base` or `tip`.
 * @param {object} page A page record.
 * @returns {string[]}
 */
export function framesBeforePin(side, page) {
  const frames = page?.stage?.frameNumberAtStage;
  if (typeof frames !== "number" || !Number.isFinite(frames)) {
    return [
      `${side} page carries no frame number at the stage, so whether its own render loop drew before the pin is unknown (a report from before the stage recorded it)`,
    ];
  }
  if (frames > 0) {
    return [
      `${side} page drew ${frames} frame${frames === 1 ? "" : "s"} before the stage pinned its clock and camera`,
    ];
  }
  return [];
}

/** What a side's page record lacks for the comparison, as reasons. */
function lacking(side, page, webgpu) {
  const reasons = [];
  const record = (reader, value) => {
    if (value === undefined || value === null) {
      reasons.push(`${side} page carries no record of the ${reader} reader`);
    } else if (value.available === false) {
      reasons.push(`${side} ${reader}: ${scrub(value.reason)}`);
    }
  };
  record("requests", page.readers?.requests);
  record("workers", page.readers?.workers);
  if (webgpu) {
    record("pipeline-keys", page.readers?.pipelineKeys);
    if (!page.census || typeof page.census.byLabel !== "object") {
      reasons.push(`${side} page carries no GPU device census record`);
    }
  }
  return reasons;
}

const sortedSet = (values) => [...new Set(values)].sort();

/** The classes of a `workers` record with their counts. */
function workerCounts(record) {
  const counts = new Map();
  if (Array.isArray(record.classes)) {
    for (const row of record.classes) {
      counts.set(row.class, row.count);
    }
  } else {
    for (const worker of record.workers ?? []) {
      counts.set(worker.class, (counts.get(worker.class) ?? 0) + 1);
    }
  }
  return counts;
}

/** The sets of one page the verdict compares. */
function setsOf(page, webgpu) {
  const requests = new Map(
    (page.readers.requests.classes ?? []).map((entry) => [
      requestKey(entry),
      entry.count,
    ]),
  );
  return {
    requests,
    workers: workerCounts(page.readers.workers),
    pipelineNames: webgpu ? sortedSet(page.readers.pipelineKeys.names) : [],
    pipelineKeys: webgpu ? sortedSet(page.readers.pipelineKeys.stableKeys) : [],
    labels: webgpu ? censusLabelClasses(page.census) : [],
  };
}

/** One difference per member only one side has, in a stable order. */
function setDifferences(what, base, tip) {
  const baseSet = new Set(base);
  const tipSet = new Set(tip);
  return [
    ...tip
      .filter((item) => !baseSet.has(item))
      .map((item) => `${what} only on tip: ${item}`),
    ...base
      .filter((item) => !tipSet.has(item))
      .map((item) => `${what} only on base: ${item}`),
  ];
}

/** The workers started a different number of times, by class. */
function workerCountDifferences(base, tip) {
  const out = [];
  for (const [cls, t] of [...tip.entries()].sort()) {
    const b = base.get(cls);
    if (b !== undefined && b !== t) {
      out.push(
        `worker script class ${cls}: started ${t}x on tip, ${b}x on base`,
      );
    }
  }
  return out;
}

/** The numbers the verdict reports and never judges. */
function countsOf(base, tip, baseSets, tipSets) {
  const created = (page, pick) => {
    try {
      const value = pick(page.census);
      return Number.isFinite(value) ? value : null;
    } catch {
      return null;
    }
  };
  const pair = (pick) => {
    const b = created(base, pick);
    const t = created(tip, pick);
    return { base: b, tip: t, delta: b === null || t === null ? null : t - b };
  };
  const perClass = [];
  for (const key of sortedSet([
    ...baseSets.requests.keys(),
    ...tipSets.requests.keys(),
  ])) {
    const b = baseSets.requests.get(key) ?? 0;
    const t = tipSets.requests.get(key) ?? 0;
    if (b !== t) {
      perClass.push({ class: key, base: b, tip: t });
    }
  }
  return {
    requests: {
      base: base.readers.requests.total ?? null,
      tip: tip.readers.requests.total ?? null,
      changedClasses: perClass,
    },
    workers: {
      base: base.readers.workers.count ?? null,
      tip: tip.readers.workers.count ?? null,
    },
    textures: pair((census) => census.textures.created),
    buffers: pair((census) => census.buffers.created),
    renderPipelines: pair((census) => census.pipelines.render.created),
    computePipelines: pair((census) => census.pipelines.compute.created),
    shaderModules: pair((census) => census.compile.shaderModules.count),
    unlabelled: {
      base: unlabelledCounts(base.census),
      tip: unlabelledCounts(tip.census),
    },
  };
}

/** The `(unlabelled)` counts as one sentence of a reason. */
function unlabelledText(unlabelled) {
  const kinds = sortedSet([
    ...Object.keys(unlabelled.base),
    ...Object.keys(unlabelled.tip),
  ]);
  return kinds.length === 0
    ? "(unlabelled) resources created: none on either side"
    : `(unlabelled) resources created, base/tip, reported not judged: ${kinds
        .map(
          (kind) =>
            `${kind} ${unlabelled.base[kind] ?? 0}/${unlabelled.tip[kind] ?? 0}`,
        )
        .join(", ")}`;
}

const scopeText = (webgpu) =>
  webgpu
    ? "scope: requests, workers, pipelines and labelled GPU resources"
    : "scope: requests and workers only; this WebGL page has no GL program or texture census";

/** The classes of the request census that are worker scripts. */
function workerScriptRequests(sets) {
  return [...sets.requests.keys()].filter((key) =>
    WORKER_SCRIPT_CLASS.test(key.split(" ").slice(2).join(" ")),
  );
}

/**
 * The default-identity-census verdict of one identity page.
 *
 * @param {object} page A page record that ran.
 * @param {object[]} basePages The base report's page records.
 * @param {string[]} optionMismatches The census options the runs differ in.
 * @returns {object}
 */
function verdictOf(page, basePages, optionMismatches) {
  const id = `${page.cell}:${page.renderer}:${page.page}:run${page.run}:${DEFAULT_IDENTITY_CENSUS_VERDICT}`;
  const notRun = (reason) => ({ id, pass: false, notRun: true, reason });
  const { twin, reason } = twinOf(page, basePages);
  if (!twin) {
    return notRun(reason);
  }
  if (optionMismatches.length > 0) {
    return notRun(
      `the base report and this run used different census-relevant options (${optionMismatches.join("; ")}): the pages are not comparable`,
    );
  }
  // A frame drawn before the pin, on either side, made what its own clock and
  // camera ask for, which differs from run to run: the sets are not compared.
  const drewBeforePin = [
    ...framesBeforePin("base", twin),
    ...framesBeforePin("tip", page),
  ];
  if (drewBeforePin.length > 0) {
    return notRun(
      `${drewBeforePin.join("; ")}: what the page made before the pin differs from run to run, so the sets are not compared`,
    );
  }
  const webgpu = page.renderer === "webgpu";
  const missing = [
    ...lacking("base", twin, webgpu),
    ...lacking("tip", page, webgpu),
  ];
  if (missing.length > 0) {
    return notRun(missing.join("; "));
  }
  const gaps = [
    ["base", twin],
    ["tip", page],
  ].flatMap(([side, record]) =>
    (record.readers.workers.unseen ?? []).map(
      (row) =>
        `${side}: Playwright saw ${row.count} more worker${row.count === 1 ? "" : "s"} of class ${scrub(row.class)} than the page-side census`,
    ),
  );
  if (gaps.length > 0) {
    return notRun(
      `the worker census missed workers Playwright's worker event saw (${gaps.join("; ")}): the instrument has a gap, not the page a difference`,
    );
  }
  const baseSets = setsOf(twin, webgpu);
  const tipSets = setsOf(page, webgpu);
  const differences = [
    ...setDifferences(
      "request class",
      [...baseSets.requests.keys()].sort(),
      [...tipSets.requests.keys()].sort(),
    ),
    ...setDifferences(
      "worker script class",
      [...baseSets.workers.keys()].sort(),
      [...tipSets.workers.keys()].sort(),
    ),
    ...workerCountDifferences(baseSets.workers, tipSets.workers),
    ...setDifferences(
      "pipeline name",
      baseSets.pipelineNames,
      tipSets.pipelineNames,
    ),
    ...setDifferences(
      "pipeline stable key",
      baseSets.pipelineKeys,
      tipSets.pipelineKeys,
    ),
    ...setDifferences("GPU census label", baseSets.labels, tipSets.labels),
  ];
  const counts = countsOf(twin, page, baseSets, tipSets);
  const baseRun = twin.run ?? null;
  const notes = `${scopeText(webgpu)}; ${unlabelledText(counts.unlabelled)}`;
  if (differences.length > 0) {
    const shown = differences.slice(0, REASON_DIFFERENCES).join("; ");
    const rest = differences.length - REASON_DIFFERENCES;
    return {
      id,
      pass: false,
      reason: `${differences.length} difference${differences.length === 1 ? "" : "s"} from the base page: ${shown}${rest > 0 ? `; and ${rest} more` : ""}; ${notes}`,
      differences,
      counts,
      baseRun,
    };
  }
  const empty = [
    baseSets.requests.size === 0 && tipSets.requests.size === 0
      ? "request classes"
      : null,
    webgpu &&
    baseSets.pipelineNames.length === 0 &&
    tipSets.pipelineNames.length === 0
      ? "pipeline names"
      : null,
    webgpu && baseSets.labels.length === 0 && tipSets.labels.length === 0
      ? "GPU census labels"
      : null,
  ].filter(Boolean);
  if (empty.length > 0) {
    return {
      ...notRun(
        `the census recorded nothing on either side (${empty.join(", ")}): a page that drew has some, so the instrument is broken, not the page identical`,
      ),
      counts,
      baseRun,
    };
  }
  const scripts = sortedSet([
    ...workerScriptRequests(baseSets),
    ...workerScriptRequests(tipSets),
  ]);
  if (
    baseSets.workers.size === 0 &&
    tipSets.workers.size === 0 &&
    scripts.length > 0
  ) {
    return {
      ...notRun(
        `no worker recorded on either side while the request census shows ${scripts.length} script${scripts.length === 1 ? "" : "s"} under /Workers/ (${scripts.slice(0, 3).join(", ")}): the worker census missed the workers`,
      ),
      counts,
      baseRun,
    };
  }
  return {
    id,
    pass: true,
    reason: `no difference in request classes, worker classes and counts${webgpu ? ", pipelines or labelled GPU resources" : ""}; ${notes}`,
    differences: [],
    counts,
    baseRun,
  };
}

/**
 * The default-identity-census verdicts of a run: one per identity page that
 * ran, none without a base report and none for any other cell. Pure.
 *
 * @param {object[]} pages This run's page records.
 * @param {object[]|null} basePages The base report's page records, or null
 *   when no base report was given.
 * @param {{tip?: object, base?: object}} [census] The census options of this
 *   run and of the base report ({@link censusOptionsOf}); both absent means
 *   the caller does not compare options.
 * @returns {object[]}
 */
export function defaultIdentityCensusVerdicts(
  pages,
  basePages,
  { tip = null, base = null } = {},
) {
  if (!Array.isArray(basePages)) {
    return [];
  }
  const optionMismatches = tip && base ? optionDifferences(tip, base) : [];
  return markRendererMismatch(pages)
    .filter((page) => isIdentityPage(page) && ran(page))
    .map((page) => verdictOf(page, basePages, optionMismatches));
}
