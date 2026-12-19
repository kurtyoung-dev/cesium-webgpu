// landing-switch-pairs.spec.mjs - the switch-pair cells E-SW-<group>, their switch dials read back from the engine, the instrument verdict and the OFF-beside-ON pair manifest.
// @purpose Node spec for lib/landing-switch-dials.mjs, lib/landing-switch-cells.mjs and lib/landing-switch-pairs.mjs as the real probe runs them on the fake browser: one table of cases (every switch cell on a tree with the switch, without it, with a switch that does not take the value, and with an engine that does not start at the default; a pair of pages naming one capture file; two switch cells in one run; a run with no switch cell) and one loop; each switch dial's row carries the value the engine holds, a tree without the switch reads present false and the page is NOT RUN, a dial that reads back the default after being set and an off page that does not read the default FAIL the instrument verdict, a cell whose off page sets the off value itself passes on an engine that starts at the ON value and fails on one that holds it, a numbered switch's cell reads back the mode it asked for, the pair manifest pairs each cell's off page with its own on page per renderer, and a run without a switch cell writes no pair manifest; the dial table's own rules (a numbered dial takes its listed values alone, a group's cells are named after it and draw distinct pairs); the cells that set both pages and the one that declares `expect: "within-band"`, each by name; the within-band verdict on real PNGs through the variant-control metric (FAIL when the on page differs from the off page by more pixels than the off page differs from itself between runs, PASS inside that band or at 0, NOT RUN on one run with differing pages and on a page that was not run, no verdict for a cell without the field), with an inertness mutant of the band comparison; plus the negative controls: every cell that existed before is unchanged (pinned fingerprint of its entry, pages, plan and replay keys), each off page stages its rig alone (same replay key), and the ordinary manifest builder writes the bytes it wrote before (pinned digest).
// @status ACTIVE
//
// The fake page holds engine objects only: the switch dials' init script and
// page functions run for real in the page's world (lib/landing-fake-browser.mjs),
// so every value a case reads is one the world's engine property held.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { mkLaneTmp, removeLaneTmp } from "../lib/lane-tmp.mjs";
import { encodeRgbaPng } from "../lib/png-rgba.mjs";
import { landingRunners } from "./fixtures/probe-landing-cells-support.mjs";
import { CELL_STATES } from "./lib/capture-vocabulary.mjs";
import { stableStringify } from "./lib/cloud-tour-fixtures.mjs";
import { buildLandingCaptureManifest } from "./lib/landing-capture-manifest.mjs";
import {
  DEFAULT_CELLS,
  LANDING_CELLS,
  landingArgsFinalize,
  pagesOfCell,
  planLandingCells,
  rigForPage,
} from "./lib/landing-cell-table.mjs";
import { importMutated } from "./lib/import-mutated.mjs";
import {
  SWITCH_CELLS,
  SWITCH_CELL_NAMES,
  SWITCH_EXPECT,
  SWITCH_GROUPS_WITHOUT_CELL,
  switchCellSetsOff,
  switchDialOfCell,
  switchExpectationVerdicts,
} from "./lib/landing-switch-cells.mjs";
import {
  SWITCH_DIALS,
  SWITCH_DIAL_PHASES,
  switchDialPayload,
  switchDialViolations,
  switchDialsOfRig,
} from "./lib/landing-switch-dials.mjs";
import {
  SWITCH_PAIR_IMAGE_DIR,
  SWITCH_PAIR_MANIFEST_FILE,
  switchInstrumentVerdicts,
} from "./lib/landing-switch-pairs.mjs";
import { variantControlComparisons } from "./lib/metrics/landing-variant-control.mjs";
import { PROBE_EXIT_CODES, exitCodeForOutcome } from "./lib/probe-refusal.mjs";
import { loadRigs, replayKeyFor } from "./lib/rig-registry.mjs";

let tempRoot;
before(() => {
  tempRoot = mkLaneTmp("switch-pairs-");
});
after(() => {
  removeLaneTmp(tempRoot);
});
const { p14Run } = landingRunners(() => tempRoot);

const rigs = await loadRigs();
const rigsById = new Map(rigs.map((rig) => [rig.id, rig]));

// ---------------------------------------------------------------------------
// The fake engine
// ---------------------------------------------------------------------------

/**
 * The engine objects a page holds for `dials` (name -> tree): `with` holds
 * the switch at its default and takes what is set; `without` lacks the
 * property; `stuck` holds the default and ignores what is set; `not-default`
 * starts at the ON value; `stuck-on` holds the ON value and ignores what is
 * set. An options-bag switch on `with` holds its witness and no key; on
 * `without` it lacks the witness. `onValues` names the ON value of a dial
 * whose cell sets another than the dial row's own.
 */
function engineWorld(dials, onValues = {}) {
  const scene = { frameState: { frameNumber: 0 } };
  const namespace = {};
  for (const [name, tree] of Object.entries(dials)) {
    const spec = SWITCH_DIALS[name];
    let owner = spec.root === "cesium" ? namespace : scene;
    for (const step of spec.path.slice(0, -1)) {
      owner[step] = owner[step] ?? {};
      owner = owner[step];
    }
    if (tree === "without") {
      continue;
    }
    if (spec.witness) {
      // An options-bag switch: the witness marks the tree; the key itself is
      // absent until a page sets it, as in the options the context keeps.
      let at = spec.root === "cesium" ? namespace : scene;
      for (const step of spec.witness.slice(0, -1)) {
        at[step] = at[step] ?? {};
        at = at[step];
      }
      at[spec.witness.at(-1)] = null;
      if (tree === "with") {
        continue;
      }
    }
    const on = Object.hasOwn(onValues, name) ? onValues[name] : spec.on;
    let value = tree === "not-default" || tree === "stuck-on" ? on : spec.off;
    const take = (next) => {
      if (tree !== "stuck" && tree !== "stuck-on") {
        value = next;
      }
    };
    Object.defineProperty(owner, spec.path.at(-1), {
      configurable: true,
      enumerable: true,
      get: () => value,
      set: take,
    });
    if (spec.setter) {
      owner[spec.setter] = (next) => take(next === true);
    }
  }
  return { __appViewer: { scene }, __landingSwitchDials: { namespace } };
}

/** The page assigns its Viewer as the app does (the init script sees it). */
const assignViewer = (sandbox) =>
  vm.runInContext("globalThis.viewer = globalThis.__appViewer;", sandbox);

/** A 4x4 frame of one grey, so each page's capture has its own bytes. */
const greyPng = (value) =>
  Buffer.from(encodeRgbaPng(new Uint8Array(64).fill(value % 256), 4, 4));

/** Run the probe on `cells` with an engine of `dials` per page. */
function runCells(name, cells, dials, extra = [], onValues = {}) {
  return p14Run(name, ["--cells", cells.join(","), ...extra], {
    readerWorld: () => engineWorld(dials, onValues),
    onPageLoad: assignViewer,
    screenshotFor: ({ pageIndex }) => greyPng(40 + pageIndex * 7),
  });
}

const instrumentOf = (verdict) => {
  if (!verdict) {
    return "none";
  }
  if (verdict.pass) {
    return "PASS";
  }
  return verdict.notRun ? "NOT RUN" : "FAIL";
};

/** What a run shows of one switch cell, per renderer. */
function observeCell(run, cell, outDir) {
  const dial = SWITCH_CELLS[cell].switchDial;
  const manifestPath = path.join(outDir, SWITCH_PAIR_MANIFEST_FILE);
  const manifest = fs.existsSync(manifestPath)
    ? JSON.parse(fs.readFileSync(manifestPath, "utf8"))
    : null;
  const byRenderer = {};
  const ofCell = run.report.pages.filter((page) => page.cell === cell);
  for (const renderer of [...new Set(ofCell.map((page) => page.renderer))]) {
    const on = ofCell.find((p) => p.renderer === renderer && p.page === "on");
    const off = ofCell.find((p) => p.renderer === renderer && p.page === "off");
    const row = on.stage?.dials?.[dial];
    const offRow = off.stage?.dials?.[dial];
    const read = off.switchRead?.[dial];
    const rig = manifest?.rigs.find((entry) => entry.id === `${cell}:on`);
    const slots = rig?.cells?.[renderer];
    byRenderer[renderer] = {
      onPresent: row?.present,
      onApplied: row?.applied,
      onObserved: row?.observed ?? "absent",
      onNotRun: on.notRun !== null,
      setAt: row?.setAt ?? null,
      offPresent: read?.present,
      offObserved: read?.observed ?? "absent",
      // What the off page's own dial did, for a cell that sets both pages.
      offSet: offRow
        ? { applied: offRow.applied, observed: offRow.observed ?? "absent" }
        : "no dial",
      offNotRun: off.notRun !== null,
      instrument: instrumentOf(
        run.verdicts.find(
          (v) => v.id === `${cell}:${renderer}:run0:switch-instrument`,
        ),
      ),
      pair: slots
        ? {
            before:
              slots.BEFORE.state !== CELL_STATES.MEASURED
                ? slots.BEFORE.state
                : slots.BEFORE.sha256 === off.capture?.sha256
                  ? "own off"
                  : "other",
            after: slots.AFTER.state,
            afterIsOn:
              slots.AFTER.state === CELL_STATES.MEASURED
                ? slots.AFTER.sha256 === on.capture?.sha256
                : null,
          }
        : "no pair manifest",
    };
  }
  return byRenderer;
}

/** The observation a switch cell must give on a tree. */
function expectFor(cell, tree) {
  const dial = SWITCH_CELLS[cell].switchDial;
  if (!Object.hasOwn(SWITCH_DIALS, dial)) {
    // A cell whose dial is not a row of the table: no observation matches it,
    // and the dial-table test below names the cell.
    return { missingDial: dial };
  }
  const spec = SWITCH_DIALS[dial];
  // The value this cell's on page sets (a numbered switch's mode), and whether
  // its off page sets the off value itself.
  const { on: onValue } = switchDialOfCell(SWITCH_CELLS[cell]);
  const setsOff = switchCellSetsOff(SWITCH_CELLS[cell]);
  const set =
    spec.phase === SWITCH_DIAL_PHASES.BEFORE_FIRST_FRAME
      ? "viewer-assigned"
      : null;
  const measured = {
    before: "own off",
    after: CELL_STATES.MEASURED,
    afterIsOn: true,
  };
  const notRun = {
    before: "own off",
    after: CELL_STATES.UNMEASURED,
    afterIsOn: null,
  };
  // An off page that sets the off value reads it back as applied wherever the
  // engine takes it or already holds it.
  const offTaken = setsOff ? { applied: true, observed: spec.off } : "no dial";
  const one = {
    with: {
      onPresent: true,
      onApplied: true,
      onObserved: onValue,
      onNotRun: false,
      setAt: set,
      offPresent: true,
      offObserved: spec.off,
      offSet: offTaken,
      offNotRun: false,
      instrument: "PASS",
      pair: measured,
    },
    without: {
      onPresent: false,
      onApplied: false,
      onObserved: "absent",
      onNotRun: true,
      setAt: null,
      offPresent: false,
      offObserved: "absent",
      // An off page that sets the switch is NOT RUN on a tree without it too.
      offSet: setsOff ? { applied: false, observed: "absent" } : "no dial",
      offNotRun: setsOff,
      instrument: "NOT RUN",
      pair: setsOff ? { ...notRun, before: CELL_STATES.UNMEASURED } : notRun,
    },
    stuck: {
      onPresent: true,
      onApplied: false,
      onObserved: spec.off,
      onNotRun: true,
      setAt: set,
      offPresent: true,
      offObserved: spec.off,
      offSet: offTaken,
      offNotRun: false,
      instrument: "FAIL",
      pair: notRun,
    },
    // An engine that starts at the ON value: an off page that sets nothing
    // holds it (the instrument fails); an off page that sets the off value
    // does not depend on where the engine starts.
    "not-default": {
      onPresent: true,
      onApplied: true,
      onObserved: onValue,
      onNotRun: false,
      setAt: set,
      offPresent: true,
      offObserved: setsOff ? spec.off : onValue,
      offSet: offTaken,
      offNotRun: false,
      instrument: setsOff ? "PASS" : "FAIL",
      pair: measured,
    },
    // An engine that holds the ON value whatever is set (only a cell whose
    // off page sets the switch can tell it from `not-default`).
    "stuck-on": {
      onPresent: true,
      onApplied: true,
      onObserved: onValue,
      onNotRun: false,
      setAt: set,
      offPresent: true,
      offObserved: onValue,
      offSet: { applied: false, observed: onValue },
      offNotRun: true,
      instrument: "FAIL",
      pair: { ...measured, before: CELL_STATES.UNMEASURED },
    },
  }[tree];
  const renderers = planLandingCells({ cells: cell }, rigsById)
    .filter((entry) => entry.page === "on")
    .map((entry) => entry.renderer);
  return Object.fromEntries(renderers.map((renderer) => [renderer, one]));
}

/** Two pages of one switch cell, as a run records them. */
function pagePair({ onPath, offPath }) {
  const cell = "E-SW-globe-bundles";
  const base = { cell, renderer: "webgpu", run: 0, notRun: null };
  return [
    {
      ...base,
      page: "off",
      switchRead: {
        switchGlobeRenderBundles: { present: true, observed: false },
      },
      capture: { path: offPath },
    },
    {
      ...base,
      page: "on",
      stage: {
        dials: {
          switchGlobeRenderBundles: {
            present: true,
            observed: true,
            applied: true,
          },
        },
      },
      capture: { path: onPath },
    },
  ];
}

const TREES = ["with", "without", "stuck", "not-default"];

/** The trees a cell is run on: `stuck-on` only where the off page sets. */
const treesOf = (cell) => [
  ...TREES,
  ...(switchCellSetsOff(SWITCH_CELLS[cell]) ? ["stuck-on"] : []),
];

/**
 * The engine a cell's pages hold on a tree: the cell's own switch as the tree
 * has it, and every switch dial the cell's rig itself carries (the scene the
 * pair is drawn in) on a tree with it.
 */
function worldOfCell(cell, tree) {
  const entry = SWITCH_CELLS[cell];
  const rigDials = switchDialsOfRig(rigsById.get(entry.rig));
  return {
    dials: {
      ...Object.fromEntries(
        Object.keys(rigDials).map((name) => [name, "with"]),
      ),
      [entry.switchDial]: tree,
    },
    onValues: { [entry.switchDial]: switchDialOfCell(entry)?.on },
  };
}

// ---------------------------------------------------------------------------
// The class: a switch pair's dial, read-back, instrument verdict and pairing
// ---------------------------------------------------------------------------

const CASES = [
  ...SWITCH_CELL_NAMES.flatMap((cell) =>
    treesOf(cell).map((tree) => ({
      name: `${cell} on a tree ${tree} the switch`,
      observe: async () => {
        const name = `${cell}-${tree}`;
        const world = worldOfCell(cell, tree);
        const run = await runCells(
          name,
          [cell],
          world.dials,
          [],
          world.onValues,
        );
        return observeCell(run, cell, path.join(tempRoot, name, "out"));
      },
      expect: expectFor(cell, tree),
    })),
  ),
  {
    name: "an on page and an off page naming one capture file FAIL the instrument",
    observe: async () =>
      switchInstrumentVerdicts(
        pagePair({ onPath: "/frames/one.png", offPath: "/frames/one.png" }),
      ).map(instrumentOf),
    expect: ["FAIL"],
  },
  {
    name: "an on page and an off page naming two capture files PASS the instrument",
    observe: async () =>
      switchInstrumentVerdicts(
        pagePair({ onPath: "/frames/on.png", offPath: "/frames/off.png" }),
      ).map(instrumentOf),
    expect: ["PASS"],
  },
  {
    name: "two switch cells in one run: each on page pairs with its own cell's off page",
    observe: async () => {
      const name = "two-cells";
      const cells = ["E-SW-globe-bundles", "E-SW-scene-mrt"];
      const run = await runCells(name, cells, {
        switchGlobeRenderBundles: "with",
        switchSceneMRT: "with",
      });
      const out = path.join(tempRoot, name, "out");
      return Object.fromEntries(
        cells.map((cell) => [cell, observeCell(run, cell, out).webgpu.pair]),
      );
    },
    expect: {
      "E-SW-globe-bundles": {
        before: "own off",
        after: CELL_STATES.MEASURED,
        afterIsOn: true,
      },
      "E-SW-scene-mrt": {
        before: "own off",
        after: CELL_STATES.MEASURED,
        afterIsOn: true,
      },
    },
  },
  {
    name: "a run with no switch cell writes no pair manifest and no switch verdict",
    observe: async () => {
      const name = "no-switch";
      const run = await runCells(name, ["E-D"], {});
      const out = path.join(tempRoot, name, "out");
      return {
        pairManifest: fs.existsSync(path.join(out, SWITCH_PAIR_MANIFEST_FILE)),
        pairImages: fs.existsSync(path.join(out, SWITCH_PAIR_IMAGE_DIR)),
        receiptField: Object.hasOwn(run.report, "switchPairs"),
        switchVerdicts: run.verdicts.filter((v) =>
          v.id.endsWith(":switch-instrument"),
        ).length,
        ordinaryManifest: fs.existsSync(
          path.join(out, "capture-manifest.json"),
        ),
      };
    },
    expect: {
      pairManifest: false,
      pairImages: false,
      receiptField: false,
      switchVerdicts: 0,
      ordinaryManifest: true,
    },
  },
  {
    name: "two runs: on against off is reported with off's own repeat floor, and each run's instrument is read",
    observe: async () => {
      const cell = "E-SW-globe-bundles";
      const run = await runCells(
        "two-runs",
        [cell],
        { switchGlobeRenderBundles: "with" },
        ["--runs", "2"],
      );
      return {
        comparisons: run.report.variantControl
          .filter((entry) => entry.cell === cell)
          .map((entry) => ({
            run: entry.run,
            page: entry.page,
            control: entry.control,
            measured: entry.measured,
            changedPx: entry.changedPx,
            floorRuns: entry.band?.runs ?? null,
            floorPx: entry.band?.changedPx ?? null,
          })),
        instruments: run.verdicts
          .filter((v) => v.id.endsWith(":switch-instrument"))
          .map((v) => `${v.id}=${instrumentOf(v)}`),
      };
    },
    expect: {
      comparisons: [0, 1].map((run) => ({
        run,
        page: "on",
        control: "off",
        measured: true,
        changedPx: 16,
        floorRuns: [0, 1],
        // Each run launches its own fake browser, so the off page of either
        // run is the same frame: a floor of 0 against which on shows 16 px.
        floorPx: 0,
      })),
      instruments: [
        "E-SW-globe-bundles:webgpu:run0:switch-instrument=PASS",
        "E-SW-globe-bundles:webgpu:run1:switch-instrument=PASS",
      ],
    },
  },
];

for (const item of CASES) {
  test(item.name, async () => {
    assert.deepEqual(await item.observe(), item.expect);
  });
}

// ---------------------------------------------------------------------------
// Negative controls
// ---------------------------------------------------------------------------

// The cells that existed before the switch cells, at the base tree: their
// table entries, pages, plans and the replay key of every page. E-FFT-relief
// and then E-ID-moon joined the table after them: the other 103 cells still
// read 912de5197c2528c576497fba60536ea6e34d62e66a5dff7ec73bcd37cda568cf, and
// the 104 without E-ID-moon read
// 749fb9b7dea60476804dd1cb40bfecebca92ed2375b4b10e46a7e55bd433a0b0.
// E-CSM-horizon (lib/landing-csm-pose-cells.mjs), E-CSM-amortize
// (lib/landing-csm-amortize-cells.mjs), the four E-QP cells
// (lib/landing-quality-preset-cells.mjs) and E-MODEL-light-color
// (lib/landing-model-light-cells.mjs) joined after them: the 107 without
// them still read
// a97116addb2c26f3f4ba610cfc671eff395a449992e3e163c936030d796b80e2.
const EXISTING_CELLS_COUNT = 114;
const EXISTING_CELLS_FINGERPRINT =
  "4813216aa864020b20ec8eccff170ddd94991da7d8a82b89d0f785ed9a134fa5";

test("every cell that existed before is unchanged: entry, pages, plan and replay keys", () => {
  const rows = {};
  for (const [cell, entry] of Object.entries(LANDING_CELLS)) {
    if (SWITCH_CELL_NAMES.includes(cell)) {
      continue;
    }
    const rig = rigsById.get(entry.rig);
    rows[cell] = {
      entry: stableStringify(entry),
      pages: pagesOfCell(entry),
      plan: rig ? planLandingCells({ cells: cell }, rigsById) : "rig-absent",
      replayKeys: rig
        ? pagesOfCell(entry).map((page) =>
            replayKeyFor(rigForPage(rig, { cell, page })),
          )
        : [],
    };
  }
  assert.equal(Object.keys(rows).length, EXISTING_CELLS_COUNT);
  const digest = createHash("sha256")
    .update(stableStringify(rows))
    .digest("hex");
  assert.equal(digest, EXISTING_CELLS_FINGERPRINT);
});

test("each switch cell: off stages its rig alone or with the dial at its off value, on differs by its dial alone, on the dial's renderers, off by default", () => {
  for (const cell of SWITCH_CELL_NAMES) {
    const entry = LANDING_CELLS[cell];
    const spec = SWITCH_DIALS[entry.switchDial];
    const rig = rigsById.get(entry.rig);
    assert.ok(rig, `${cell}: rig ${entry.rig} is registered`);
    assert.ok(!DEFAULT_CELLS.includes(cell), `${cell} is not a default cell`);
    assert.equal(entry.controlPage, "off");
    assert.deepEqual(pagesOfCell(entry), ["off", "on"]);
    const { dials: rigDials, ...rigRest } = rig;
    assert.ok(
      !Object.hasOwn(rigDials ?? {}, entry.switchDial),
      `${cell}: the rig does not carry the cell's own dial`,
    );
    const off = rigForPage(rig, { cell, page: "off" });
    if (switchCellSetsOff(entry)) {
      // A cell that sets both pages: off is the rig with the dial at its off
      // value and nothing else.
      const { dials: offDials, ...offRest } = off;
      assert.deepEqual(offRest, rigRest, `${cell}: off keeps the rig`);
      assert.deepEqual(offDials, {
        ...(rigDials ?? {}),
        [entry.switchDial]: spec.off,
      });
    } else {
      assert.equal(replayKeyFor(off), replayKeyFor(rig), `${cell}: off key`);
    }
    const on = rigForPage(rig, { cell, page: "on" });
    const { dials: onDials, ...onRest } = on;
    const onValue = switchDialOfCell(entry).on;
    assert.deepEqual(onRest, rigRest, `${cell}: on keeps the rig`);
    assert.deepEqual(onDials, {
      ...(rigDials ?? {}),
      [entry.switchDial]: onValue,
    });
    assert.ok(
      !Object.is(onValue, spec.off),
      `${cell}: on is not the off value`,
    );
    assert.deepEqual(
      switchDialViolations({ [entry.switchDial]: onValue }),
      [],
      `${cell}: the dial takes the on value`,
    );
    const renderers = [
      ...new Set(
        planLandingCells({ cells: cell }, rigsById).map((e) => e.renderer),
      ),
    ];
    assert.deepEqual(
      renderers,
      spec.renderers.filter((r) => rig.renderers.includes(r)),
      `${cell}: the switch's renderers`,
    );
    assert.ok(renderers.length > 0, `${cell} runs somewhere`);
    assert.equal(
      landingArgsFinalize({ cells: cell }, { explicit: new Set() }).runs,
      undefined,
      `${cell}: the --runs default stays the identity cells' alone`,
    );
  }
});

test("every switch group of the two tables has a cell or a stated reason, never both", () => {
  const groups = [
    "scene-mrt",
    "globe-bundles",
    "webgpu-oit",
    "gpu-particles",
    "splat-sort",
    "scene-view",
    "outline-cpu-copy",
    "webgl-ocean",
    "water-godrays",
    "delighter-retain",
    "wasm",
    "json-ingest",
    "meshopt-workers",
    "globe-material-lighting",
    // The opt-in switches of FEATURE_INVENTORY.md B.13, one group a switch.
    "frame-upload-ring",
    "single-frame-submit",
    "compute-mips",
    "batched-imagery-uploads",
    "frustum-slice-pruning",
    "globe-depth-copy-pruning",
    "cloud-visibility-depth",
    "canonical-visibility-depth",
    "model-effects-sharing",
    "featureless-model-fast-path",
    "model-light-block-reuse",
    "model-edge-log-depth",
    "auto-hydro-clipmap",
    "flow-advection",
    "sky-rebake-pacing",
    "sky-hillaire-lut",
    "fog-lean-resolve",
    "fog-cloud-god-rays",
    "env-map-sun-pacing",
    "resize-on-observer",
    "tileset-processing-budget",
    "skip-settled-scans",
    "draco-wait-for-decoder",
    "draco-dequantize-in-worker",
    "delighter-throttle",
    "cloud-toroidal-clipmap",
    "cloud-checkerboard",
    "cloud-shadow-scheduling",
    "cloud-synoptic-evolution",
    "cloud-interactive-tier",
    "storm-look",
    "ocean-sky-probe",
    "ocean-rebake-throttle",
    "ssr-denoise",
    "ssr-half-resolution",
    "ssr-fresnel-power",
    "vegetation-global-streaming",
    "viirs-night-cities",
    // The shadow map and the cascaded shadow maps.
    "shadow-map",
    "csm",
    // The moonlight, the shorebreak ribbons, the river flow raster, the cloud
    // wind-tensor overlay and the aurora.
    "moonlight",
    "shorebreak-ribbons",
    "river-flow-raster",
    "cloud-debug-wind-tensor",
    "aurora",
  ];
  const withCell = [
    ...new Set(SWITCH_CELL_NAMES.map((cell) => SWITCH_CELLS[cell].switchGroup)),
  ];
  const without = Object.keys(SWITCH_GROUPS_WITHOUT_CELL);
  assert.deepEqual([...withCell, ...without].sort(), [...groups].sort());
  // A group's first cell is E-SW-<group>; a further cell of the group is
  // E-SW-<group>-<what differs>, and no two cells of a group draw one pair.
  for (const group of withCell) {
    const cells = SWITCH_CELL_NAMES.filter(
      (cell) => SWITCH_CELLS[cell].switchGroup === group,
    );
    assert.equal(cells[0], `E-SW-${group}`, `${group}: its first cell`);
    for (const cell of cells.slice(1)) {
      assert.ok(
        cell.startsWith(`E-SW-${group}-`),
        `${cell}: named after its group ${group}`,
      );
    }
    const pairs = cells.map((cell) =>
      stableStringify({
        rig: SWITCH_CELLS[cell].rig,
        variants: SWITCH_CELLS[cell].variants,
      }),
    );
    assert.equal(new Set(pairs).size, cells.length, `${group}: distinct pairs`);
  }
  // No cell's name can be read as another group's.
  for (const cell of SWITCH_CELL_NAMES) {
    const readAs = groups.filter(
      (group) => cell === `E-SW-${group}` || cell.startsWith(`E-SW-${group}-`),
    );
    assert.deepEqual(readAs, [SWITCH_CELLS[cell].switchGroup], cell);
  }
});

test("a numbered switch dial takes its listed values and nothing else, a boolean dial booleans alone", () => {
  const numbered = Object.entries(SWITCH_DIALS).filter(
    ([, spec]) => spec.values !== undefined,
  );
  assert.ok(numbered.length > 0, "the table has a numbered dial");
  for (const [name, spec] of numbered) {
    assert.ok(spec.values.includes(spec.on), `${name}: on is a value`);
    assert.ok(spec.values.includes(spec.off), `${name}: off is a value`);
    assert.ok(!Object.is(spec.on, spec.off), `${name}: on is not off`);
    for (const value of spec.values) {
      assert.deepEqual(switchDialViolations({ [name]: value }), []);
    }
    for (const bad of [true, false, -1, 1.5, 99, "1", null]) {
      if (!spec.values.includes(bad)) {
        assert.equal(
          switchDialViolations({ [name]: bad }).length,
          1,
          `${name} refuses ${JSON.stringify(bad)}`,
        );
      }
    }
  }
  for (const [name, spec] of Object.entries(SWITCH_DIALS)) {
    if (spec.values === undefined) {
      assert.deepEqual(switchDialViolations({ [name]: true }), []);
      assert.deepEqual(switchDialViolations({ [name]: false }), []);
      assert.equal(switchDialViolations({ [name]: 1 }).length, 1, name);
    }
  }
});

test("a cell that sets both pages asks each page for a value its dial takes, and its off page for the off value", () => {
  const both = SWITCH_CELL_NAMES.filter((cell) =>
    switchCellSetsOff(SWITCH_CELLS[cell]),
  );
  assert.ok(both.length > 0, "the table has a cell that sets both pages");
  for (const cell of both) {
    const entry = SWITCH_CELLS[cell];
    const spec = SWITCH_DIALS[entry.switchDial];
    assert.deepEqual(entry.variants.off, { [entry.switchDial]: spec.off });
    assert.deepEqual(
      switchDialPayload(entry.variants.off).map((d) => [d.name, d.value]),
      [[entry.switchDial, spec.off]],
      `${cell}: the off page's payload sets the off value`,
    );
    assert.deepEqual(
      switchDialPayload(entry.variants.on).map((d) => [d.name, d.value]),
      [[entry.switchDial, switchDialOfCell(entry).on]],
      `${cell}: the on page's payload sets the on value`,
    );
  }
});

test("every switch dial has a switch cell or a stated reason, and every switch cell's dial is a row of the dial table", () => {
  for (const cell of SWITCH_CELL_NAMES) {
    const dial = SWITCH_CELLS[cell].switchDial;
    assert.ok(
      Object.hasOwn(SWITCH_DIALS, dial),
      `${cell}: its dial ${dial} is a row of SWITCH_DIALS`,
    );
  }
  const cellDials = new Set(
    SWITCH_CELL_NAMES.map((cell) => SWITCH_CELLS[cell].switchDial),
  );
  for (const [name, spec] of Object.entries(SWITCH_DIALS)) {
    assert.ok(
      cellDials.has(name) ||
        Object.hasOwn(SWITCH_GROUPS_WITHOUT_CELL, spec.group),
      `${name} (group ${spec.group}) has a switch cell or a stated reason`,
    );
  }
});

// The seven switch cells that existed before the opt-in switches of the
// second contributor's tree, at that base: each one's dial row, cell entry,
// the switch payload its on and off pages carry and its off page's read.
const BASE_SWITCH_CELLS = [
  "E-SW-globe-bundles",
  "E-SW-scene-mrt",
  "E-SW-wasm",
  "E-SW-webgpu-oit",
  "E-SW-water-godrays",
  "E-SW-webgl-ocean",
  "E-SW-globe-material-lighting",
];
const BASE_SWITCH_CELLS_FINGERPRINT =
  "c0786a61d0b2e2e87a63da21115ad65f51ed9de77c4c700a720cbcb9f5d5bd29";

test("the switch cells taken before are unchanged: dial row, cell, on and off payloads", () => {
  const rows = {};
  for (const cell of BASE_SWITCH_CELLS) {
    const entry = SWITCH_CELLS[cell];
    const name = entry.switchDial;
    rows[cell] = {
      row: stableStringify(SWITCH_DIALS[name]),
      cell: stableStringify(entry),
      onPayload: JSON.stringify(switchDialPayload(entry.variants.on)),
      offPayload: JSON.stringify(switchDialPayload(entry.variants.off)),
      offReadPayload: JSON.stringify(
        switchDialPayload({ [name]: SWITCH_DIALS[name].off }),
      ),
    };
  }
  const digest = createHash("sha256")
    .update(stableStringify(rows))
    .digest("hex");
  assert.equal(digest, BASE_SWITCH_CELLS_FINGERPRINT);
});

test("an options-bag switch dial carries a witness, reads an absent key as its default and is set before the first frame", () => {
  const bags = Object.entries(SWITCH_DIALS).filter(
    ([, spec]) => spec.absentReadsAs !== undefined || spec.witness,
  );
  assert.ok(bags.length > 0, "the table has an options-bag dial");
  for (const [name, spec] of bags) {
    assert.ok(
      Array.isArray(spec.witness) && spec.witness.length > 0,
      `${name}: witness`,
    );
    assert.equal(spec.absentReadsAs, spec.off, `${name}: absent reads as off`);
    assert.equal(
      spec.phase,
      SWITCH_DIAL_PHASES.BEFORE_FIRST_FRAME,
      `${name}: phase`,
    );
  }
});

// The ordinary manifest of fixed inputs, by the builder at the base tree.
const ORDINARY_MANIFEST_DIGEST =
  "30f9c81bbb28d83e549dbd7ee11f6cabb27dd82737b47e6a047c691ede0128f4";

test("the ordinary manifest builder writes the bytes it wrote before", () => {
  const dir = path.join(tempRoot, "ordinary-manifest");
  const out = path.join(dir, "out");
  const baseDir = path.join(dir, "base");
  fs.mkdirSync(out, { recursive: true });
  fs.mkdirSync(baseDir, { recursive: true });
  const png = (value) =>
    Buffer.from(encodeRgbaPng(new Uint8Array(64).fill(value), 4, 4));
  const shot = (where, name, value) => {
    const bytes = png(value);
    const file = path.join(where, name);
    fs.writeFileSync(file, bytes);
    return {
      path: file,
      url: "http://127.0.0.1:1/Apps/CesiumViewer/index.html",
      capturedAt: "2026-12-05T00:00:00.000Z",
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  };
  const page = (where, renderer, value) => ({
    run: 0,
    cell: "E-D",
    rig: "default-3d-pinned",
    kind: "capture",
    renderer,
    page: "scene",
    notRun: null,
    capture: shot(where, `E-D-${renderer}.png`, value),
  });
  const { manifest, files, violations } = buildLandingCaptureManifest({
    pages: [page(out, "webgl", 10), page(out, "webgpu", 20)],
    baseReport: {
      pages: [page(baseDir, "webgl", 11), page(baseDir, "webgpu", 20)],
      origin: "http://127.0.0.1:2",
      generatedAt: "2026-12-04T00:00:00.000Z",
    },
    rigsById,
    origins: { AFTER: "http://127.0.0.1:1" },
    generatedAt: "2026-12-05T00:00:01.000Z",
    servedBuildAssertion: "enforced",
    receipt: "landing-cells-report.json",
    outputDirectory: out,
    captureRoot: "switch-pairs-digest",
    readBytes: (file) => {
      try {
        return fs.readFileSync(file);
      } catch {
        return null;
      }
    },
  });
  assert.deepEqual(violations, []);
  const hash = createHash("sha256");
  hash.update(JSON.stringify(manifest, null, 2));
  for (const file of files) {
    hash.update(file.path);
    hash.update(file.bytes);
  }
  assert.equal(hash.digest("hex"), ORDINARY_MANIFEST_DIGEST);
});

// ---------------------------------------------------------------------------
// The cells named one by one: both pages set, and the pair that must not move
// ---------------------------------------------------------------------------

const BOTH_PAGES_CELLS = [
  "E-SW-moonlight",
  "E-SW-moonlight-half",
  "E-SW-moonlight-crescent",
  "E-SW-moonlight-moonless",
];
const MOONLESS = "E-SW-moonlight-moonless";

test("the four moonlight cells, by name, set the switch on both pages (off false, on true), and no other cell sets its off page", () => {
  for (const cell of BOTH_PAGES_CELLS) {
    const { off, on } = SWITCH_CELLS[cell].variants;
    assert.deepEqual(off, { switchMoonlight: false }, cell);
    assert.deepEqual(on, { switchMoonlight: true }, cell);
  }
  assert.deepEqual(
    SWITCH_CELL_NAMES.filter((cell) => switchCellSetsOff(SWITCH_CELLS[cell])),
    BOTH_PAGES_CELLS,
  );
});

test("E-SW-moonlight-moonless, and no other cell, declares that its pair stays within the off page's band", () => {
  assert.deepEqual(
    SWITCH_CELL_NAMES.filter(
      (cell) => SWITCH_CELLS[cell].expect !== undefined,
    ).map((cell) => [cell, SWITCH_CELLS[cell].expect]),
    [[MOONLESS, SWITCH_EXPECT.WITHIN_BAND]],
  );
  assert.equal(SWITCH_CELLS[MOONLESS].controlPage, "off");
});

/** A 4x4 frame, clear but for its first `lit` pixels: two differ by |a - b|. */
const framePng = (lit) => {
  const pixels = new Uint8Array(64);
  pixels.fill(255, 0, lit * 4);
  return Buffer.from(encodeRgbaPng(pixels, 4, 4));
};

/**
 * The WebGPU page records of one switch cell as a run keeps them: per run an
 * `off` and an `on` page, each frame a real PNG with that many lit pixels. An
 * `on` of null is a page that was not run.
 */
function pairPages(name, cell, runs) {
  const dir = path.join(tempRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  const record = (run, page, lit) => {
    const base = { cell, renderer: "webgpu", run, page };
    if (lit === null) {
      return { ...base, notRun: "the tree has no switchMoonlight" };
    }
    const file = path.join(dir, `${cell}-${page}-run${run}.png`);
    fs.writeFileSync(file, framePng(lit));
    return { ...base, notRun: null, capture: { path: file } };
  };
  return runs.flatMap(({ off, on }, run) => [
    record(run, "off", off),
    record(run, "on", on),
  ]);
}

/** Each within-band verdict of the pages: run, result, changed px, band px. */
const withinBand = (pages, judge = switchExpectationVerdicts) =>
  judge(variantControlComparisons(pages)).map((verdict) => [
    verdict.id,
    instrumentOf(verdict),
    verdict.changedPx ?? null,
    verdict.bandPx ?? null,
  ]);

const bandId = (run) => `${MOONLESS}:webgpu:run${run}:switch-within-band`;

// The off page differs from itself by 2 px between the runs (0 and 2 lit
// pixels), so the band is 2 px.
const BEYOND_BAND = [
  { off: 0, on: 5 },
  { off: 2, on: 7 },
];

const WITHIN_BAND_CASES = [
  {
    name: "an on page 5 px from its off page, against a 2 px band, FAILS on both runs",
    runs: BEYOND_BAND,
    expect: [
      [bandId(0), "FAIL", 5, 2],
      [bandId(1), "FAIL", 5, 2],
    ],
    exit: PROBE_EXIT_CODES.FAILURE,
  },
  {
    name: "an on page 1 px and 2 px from its off page, against a 2 px band, PASSES",
    runs: [
      { off: 0, on: 1 },
      { off: 2, on: 4 },
    ],
    expect: [
      [bandId(0), "PASS", 1, 2],
      [bandId(1), "PASS", 2, 2],
    ],
    exit: PROBE_EXIT_CODES.OK,
  },
  {
    name: "one pixel over the band FAILS that run and no other",
    runs: [
      { off: 0, on: 3 },
      { off: 2, on: 2 },
    ],
    expect: [
      [bandId(0), "FAIL", 3, 2],
      [bandId(1), "PASS", 0, 2],
    ],
    exit: PROBE_EXIT_CODES.FAILURE,
  },
  {
    name: "an off page that repeats exactly makes any difference a FAIL",
    runs: [
      { off: 4, on: 5 },
      { off: 4, on: 4 },
    ],
    expect: [
      [bandId(0), "FAIL", 1, 0],
      [bandId(1), "PASS", 0, 0],
    ],
    exit: PROBE_EXIT_CODES.FAILURE,
  },
  {
    name: "one run and equal pages PASS without a band",
    runs: [{ off: 3, on: 3 }],
    expect: [[bandId(0), "PASS", 0, null]],
    exit: PROBE_EXIT_CODES.OK,
  },
  {
    name: "one run and differing pages are NOT RUN, never a PASS",
    runs: [{ off: 0, on: 1 }],
    expect: [[bandId(0), "NOT RUN", 1, null]],
    exit: PROBE_EXIT_CODES.FAILURE,
  },
  {
    name: "an on page that was not run is NOT RUN",
    runs: [
      { off: 0, on: null },
      { off: 2, on: 2 },
    ],
    expect: [
      [bandId(0), "NOT RUN", null, null],
      [bandId(1), "PASS", 0, 2],
    ],
    exit: PROBE_EXIT_CODES.FAILURE,
  },
];

for (const [index, entry] of WITHIN_BAND_CASES.entries()) {
  test(`within-band on E-SW-moonlight-moonless: ${entry.name}`, () => {
    const pages = pairPages(`within-band-${index}`, MOONLESS, entry.runs);
    assert.deepEqual(withinBand(pages), entry.expect);
    assert.equal(
      exitCodeForOutcome({
        verdicts: switchExpectationVerdicts(variantControlComparisons(pages)),
      }),
      entry.exit,
    );
  });
}

test("a switch cell that declares no expectation has no within-band verdict, however far its pair moves", () => {
  for (const cell of ["E-SW-moonlight", "E-SW-globe-bundles"]) {
    const pages = pairPages(`no-expect-${cell}`, cell, BEYOND_BAND);
    assert.equal(variantControlComparisons(pages).length, 2, cell);
    assert.deepEqual(withinBand(pages), [], cell);
  }
});

test("inertness: with the band comparison unreachable, the pair 5 px beyond a 2 px band reads PASS (the defect the verdict closes)", async () => {
  const mutated = await importMutated(
    fileURLToPath(new URL("./lib/landing-switch-cells.mjs", import.meta.url)),
    [
      [
        "if (entry.changedPx > band) {",
        "if (false && entry.changedPx > band) {",
      ],
    ],
  );
  const pages = pairPages("within-band-inert", MOONLESS, BEYOND_BAND);
  assert.deepEqual(withinBand(pages, mutated.switchExpectationVerdicts), [
    [bandId(0), "PASS", 5, 2],
    [bandId(1), "PASS", 5, 2],
  ]);
});

// ---------------------------------------------------------------------------
// The probe's own verdict list: the within-band verdict reaches the run
// ---------------------------------------------------------------------------

/**
 * The probe's run of E-SW-moonlight-moonless on two runs. `lit` is each
 * frame's lit pixels in the order the pages are captured: the off and the on
 * page of run 0, then of run 1.
 */
async function moonlessRun(name, lit) {
  let shot = 0;
  const world = worldOfCell(MOONLESS, "with");
  const run = await p14Run(name, ["--cells", MOONLESS, "--runs", "2"], {
    readerWorld: () => engineWorld(world.dials, world.onValues),
    onPageLoad: assignViewer,
    screenshotFor: () => framePng(lit[shot++]),
  });
  return {
    code: run.code,
    notPassing: run.verdicts
      .filter((verdict) => verdict.pass !== true)
      .map((verdict) => verdict.id),
    band: run.verdicts
      .filter((verdict) => verdict.id.endsWith(":switch-within-band"))
      .map((verdict) => [
        verdict.id,
        instrumentOf(verdict),
        verdict.changedPx ?? null,
        verdict.bandPx ?? null,
      ]),
  };
}

test("the probe's run of E-SW-moonlight-moonless ends red when the on page differs from the off page beyond the off page's band, and green inside it", async () => {
  assert.deepEqual(await moonlessRun("moonless-beyond", [0, 5, 2, 7]), {
    code: PROBE_EXIT_CODES.FAILURE,
    notPassing: [bandId(0), bandId(1)],
    band: [
      [bandId(0), "FAIL", 5, 2],
      [bandId(1), "FAIL", 5, 2],
    ],
  });
  assert.deepEqual(await moonlessRun("moonless-inside", [0, 1, 2, 4]), {
    code: PROBE_EXIT_CODES.OK,
    notPassing: [],
    band: [
      [bandId(0), "PASS", 1, 2],
      [bandId(1), "PASS", 2, 2],
    ],
  });
});
