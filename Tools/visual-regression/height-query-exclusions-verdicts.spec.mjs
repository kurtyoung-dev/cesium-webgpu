// height-query-exclusions-verdicts.spec.mjs: probe-height-query-exclusions's
// decision function, asserted as behaviour on hand-built results, and its
// descriptor walked through the real runtime on a stubbed browser. Pure Node:
// no browser, no GPU, no network; every file it writes lands under the lane
// temp root.
//
// @purpose Drives evaluateHeightQueries on a healthy run, on the shape the WebGPU height queries had before they honoured objectsToExclude and width, and on each way a leg can fail to discriminate, so every clause is shown to fail for the defect it names and no other; and walks the descriptor on a stubbed browser to show that each backend loads a CesiumViewer page that builds no base imagery layer and no world terrain.
// @status ACTIVE
//
// NOTHING HERE IS EVIDENCE ABOUT THE ENGINE. The numbers are fixtures chosen to
// put each clause on a known side.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import resolveCesiumViewerStartupOptions from "../../Apps/CesiumViewer/CesiumViewerStartupOptions.js";
import queryToObject from "../../packages/engine/Source/Core/queryToObject.js";
import { withLaneTmp } from "../lib/lane-tmp.mjs";
import { encodeRgbaPng } from "../lib/png-rgba.mjs";
import {
  PROBE_EXIT_CODES,
  exitCodeForOutcome,
  verdictResultLabel,
} from "./lib/probe-refusal.mjs";
import { runProbe } from "./lib/probe-runtime.mjs";
import { validateRig } from "./lib/rig-registry.mjs";
import {
  PARITY_TOLERANCE_M,
  RIG,
  descriptor,
  evaluateHeightQueries,
} from "./probe-height-query-exclusions.mjs";

const failing = (verdicts) =>
  verdicts.filter((verdict) => !verdict.pass).map((verdict) => verdict.id);

/** Each non-passing verdict's id with the label the receipt prints for it. */
const labelled = (verdicts) =>
  Object.fromEntries(
    verdicts
      .filter((verdict) => !verdict.pass)
      .map((verdict) => [verdict.id, verdictResultLabel(verdict)]),
  );

const answer = (value, frames = 0) => ({ value, frames });

/** A backend's record; `overrides` replaces whole query results. */
function backend(overrides = {}, errs = []) {
  return {
    res: {
      ready: true,
      frames: 60,
      sampleHeightSupported: true,
      results: {
        sampleBare: answer(300),
        sampleExcluded: answer(0.2),
        clampExcluded: answer([1000, 2000, 3000]),
        sampleNarrow: answer(0.1),
        sampleWide: answer(300.1),
        ...overrides,
      },
    },
    errs,
  };
}

test("the rig is valid and the descriptor is the runtime's shape", () => {
  assert.deepEqual(validateRig(RIG), []);
  assert.equal(descriptor.name, "height-query-exclusions");
  assert.equal(typeof descriptor.cells, "function");
  assert.equal(typeof descriptor.workBudgetMs(), "number");
});

test("a healthy run passes every clause", () => {
  assert.deepEqual(
    failing(evaluateHeightQueries({ webgpu: backend(), webgl: backend() })),
    [],
  );
});

test("the shape before the fix (exclusions and width dropped on WebGPU) fails both legs and only them", () => {
  const before = backend({
    // The live view hits billboard A, excluded or not.
    sampleExcluded: answer(300, 2),
    clampExcluded: answer([1000, 2000, 3300], 2),
    // Both widths read the same live-view pixel.
    sampleNarrow: answer(0.1, 2),
    sampleWide: answer(0.1, 2),
  });
  assert.deepEqual(
    labelled(evaluateHeightQueries({ webgpu: before, webgl: backend() })),
    {
      "leg1-sample-excluded": "FAIL",
      "leg1-clamp-excluded": "FAIL",
      "leg2-width": "FAIL",
    },
    "an answer that was read and is wrong is a measured red",
  );
});

test("each leg's parity bound is the tolerance, inclusive", () => {
  const atBound = backend({
    sampleExcluded: answer(0.2 + PARITY_TOLERANCE_M),
    clampExcluded: answer([1000, 2000, 3000 + PARITY_TOLERANCE_M]),
    sampleWide: answer(300.1 - PARITY_TOLERANCE_M),
  });
  assert.deepEqual(
    failing(evaluateHeightQueries({ webgpu: atBound, webgl: backend() })),
    [],
  );
  const past = backend({
    sampleExcluded: answer(0.2 + PARITY_TOLERANCE_M + 0.01),
    clampExcluded: answer([1000, 2000, 3000 + PARITY_TOLERANCE_M + 0.01]),
    sampleWide: answer(300.1 - PARITY_TOLERANCE_M - 0.01),
  });
  assert.deepEqual(
    failing(evaluateHeightQueries({ webgpu: past, webgl: backend() })),
    ["leg1-sample-excluded", "leg1-clamp-excluded", "leg2-width"],
  );
});

test("a WebGPU query that never answered reports its own leg NOT RUN, never PASS, and the run does not exit 0", () => {
  // The page's ask loop returns this when its whole budget passes undefined.
  const never = { value: null, frames: 180, answered: false };
  const cases = [
    [{ sampleExcluded: never }, "leg1-sample-excluded"],
    [{ clampExcluded: never }, "leg1-clamp-excluded"],
    [{ sampleNarrow: never }, "leg2-width"],
    [{ sampleWide: never }, "leg2-width"],
    // The shape a record without the flag carries.
    [{ sampleExcluded: answer(null, 180) }, "leg1-sample-excluded"],
  ];
  for (const [overrides, id] of cases) {
    const verdicts = evaluateHeightQueries({
      webgpu: backend(overrides),
      webgl: backend(),
    });
    assert.deepEqual(
      labelled(verdicts),
      { [id]: "NOT RUN" },
      `${Object.keys(overrides)[0]} never answered: ${id} is NOT RUN`,
    );
    assert.equal(
      verdicts.find((verdict) => verdict.id === id).detail.neverAnswered,
      true,
    );
    assert.equal(
      exitCodeForOutcome({ verdicts }),
      PROBE_EXIT_CODES.FAILURE,
      `${id}: a leg that was not measured never lets the run exit 0`,
    );
  }
  // Every WebGPU leg unanswered: still not a pass.
  const silent = evaluateHeightQueries({
    webgpu: backend({
      sampleExcluded: never,
      clampExcluded: never,
      sampleNarrow: never,
      sampleWide: never,
    }),
    webgl: backend(),
  });
  assert.deepEqual(labelled(silent), {
    "leg1-sample-excluded": "NOT RUN",
    "leg1-clamp-excluded": "NOT RUN",
    "leg2-width": "NOT RUN",
  });
  assert.notEqual(
    exitCodeForOutcome({ verdicts: silent }),
    PROBE_EXIT_CODES.OK,
  );
});

test("a WebGL pair that does not discriminate fails the quote, not vacuously the leg", () => {
  // Billboard A missed on WebGL: excluding it changes nothing.
  assert.deepEqual(
    failing(
      evaluateHeightQueries({
        webgpu: backend(),
        webgl: backend({ sampleBare: answer(0.2) }),
      }),
    ),
    ["leg1-webgl-exclusion-quoted"],
  );
  // WebGL's wide ray missed billboard B: the width delta is zero, so leg 2
  // is held to zero and the quote fails.
  assert.deepEqual(
    failing(
      evaluateHeightQueries({
        webgpu: backend(),
        webgl: backend({ sampleWide: answer(0.1) }),
      }),
    ),
    ["leg2-webgl-width-quoted"],
  );
});

test("a new WebGPU error fails only the error clause", () => {
  assert.deepEqual(
    failing(
      evaluateHeightQueries({
        webgpu: backend({}, ["Validation error"]),
        webgl: backend(),
      }),
    ),
    ["webgpu-no-new-errors"],
  );
});

/** An 8 x 8 opaque white PNG, every capture's bytes. */
const SHOT = Buffer.from(
  encodeRgbaPng(new Uint8Array(8 * 8 * 4).fill(255), 8, 8),
);

/**
 * A page that answers by source: the widget strip, the capture seam's
 * liveness read, the WebGPU error gate's arm and collect, and the probe's one
 * Cesium page function with a healthy backend record. Every URL it is sent to
 * is logged to `urls`.
 */
function stubPage(urls) {
  return {
    on() {},
    off() {},
    async addInitScript() {},
    async goto(target) {
      urls.push(target);
    },
    url: () => urls.at(-1) ?? "about:blank",
    async waitForFunction() {},
    async evaluate(fn) {
      const source = String(fn);
      if (typeof fn === "string" && source.includes("leftovers")) {
        return { removed: 9, leftovers: [] };
      }
      if (source.includes("__captureLiveness")) {
        return { gateArmed: false, deviceLost: null, frameNumber: null };
      }
      if (source.includes("__armWebGPUDevice")) {
        return { armed: 1, found: 1, total: 1 };
      }
      if (source.includes("__webgpuGate")) {
        return { errors: [], deviceLost: null, armedDevices: 1 };
      }
      if (source.includes("/Build/CesiumUnminified/index.js")) {
        return backend().res;
      }
      throw new Error(`unstubbed page.evaluate: ${source.slice(0, 100)}`);
    },
    locator() {
      const screenshot = async () => SHOT;
      return { count: async () => 1, nth: () => ({ screenshot }), screenshot };
    },
    async close() {},
  };
}

/** The probe walked through the real runtime on the stub browser. */
async function walk() {
  const urls = [];
  const launch = async () => {
    let connected = true;
    const newPage = async () => stubPage(urls);
    return {
      isConnected: () => connected,
      async close() {
        connected = false;
      },
      newPage,
      async newContext() {
        return { newPage, async close() {} };
      },
    };
  };
  return withLaneTmp("height-query-walk-", async (root) => {
    const out = path.join(root, "out");
    const code = await runProbe(descriptor, {
      argv: ["--repository-root", root, "--output", out, "--no-serve-built"],
      launch,
    });
    const reportPath = path.join(out, `${descriptor.name}-report.json`);
    const report = fs.existsSync(reportPath)
      ? JSON.parse(fs.readFileSync(reportPath, "utf8"))
      : null;
    return { code, report, urls };
  });
}

/**
 * What the CesiumViewer page at `url` builds at startup, read through the
 * page's own query parser and startup-option resolver: the online factories
 * it calls, and the options it hands the Viewer.
 */
function viewerStartupAt(url) {
  const calls = [];
  const options = resolveCesiumViewerStartupOptions(
    queryToObject(new URL(url).search.substring(1)),
    {
      createTmsBaseLayer: () => calls.push("tms imagery"),
      createWorldTerrain: () => calls.push("world terrain"),
    },
  );
  return { calls, options };
}

test("each backend loads a page that builds no base imagery layer and no world terrain", async () => {
  const { code, report, urls } = await walk();
  assert.equal(code, PROBE_EXIT_CODES.OK);
  assert.ok(report.verdicts.every((verdict) => verdict.pass));
  assert.deepEqual(
    urls.map((url) => new URL(url).searchParams.get("renderer")),
    ["webgl", "webgpu"],
  );
  for (const url of urls) {
    assert.equal(new URL(url).pathname, "/Apps/CesiumViewer/index.html");
    const { calls, options } = viewerStartupAt(url);
    assert.deepEqual(calls, [], `${url} creates online resources`);
    assert.equal(options.baseLayer, false, `${url} has a base layer`);
    assert.equal(options.terrain, undefined, `${url} sets terrain`);
  }
});
