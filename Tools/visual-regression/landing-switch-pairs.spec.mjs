// landing-switch-pairs.spec.mjs - the switch-pair cells E-SW-<group>, their switch dials read back from the engine, the instrument verdict and the OFF-beside-ON pair manifest.
// @purpose Node spec for lib/landing-switch-dials.mjs, lib/landing-switch-cells.mjs and lib/landing-switch-pairs.mjs as the real probe runs them on the fake browser: one table of cases (every switch cell on a tree with the switch, without it, with a switch that does not take the value, and with an engine that does not start at the default; a pair of pages naming one capture file; two switch cells in one run; a run with no switch cell) and one loop; each switch dial's row carries the value the engine holds, a tree without the switch reads present false and the page is NOT RUN, a dial that reads back the default after being set and an off page that does not read the default FAIL the instrument verdict, the pair manifest pairs each cell's off page with its own on page per renderer, and a run without a switch cell writes no pair manifest; plus the negative controls: every cell that existed before is unchanged (pinned fingerprint of its entry, pages, plan and replay keys), each off page stages its rig alone (same replay key), and the ordinary manifest builder writes the bytes it wrote before (pinned digest).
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
import {
  SWITCH_CELLS,
  SWITCH_CELL_NAMES,
  SWITCH_GROUPS_WITHOUT_CELL,
} from "./lib/landing-switch-cells.mjs";
import {
  SWITCH_DIALS,
  SWITCH_DIAL_PHASES,
  switchDialPayload,
} from "./lib/landing-switch-dials.mjs";
import {
  SWITCH_PAIR_IMAGE_DIR,
  SWITCH_PAIR_MANIFEST_FILE,
  switchInstrumentVerdicts,
} from "./lib/landing-switch-pairs.mjs";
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
 * starts at the ON value. An options-bag switch on `with` holds its witness
 * and no key; on `without` it lacks the witness.
 */
function engineWorld(dials) {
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
    let value = tree === "not-default" ? spec.on : spec.off;
    const take = (next) => {
      if (tree !== "stuck") {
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
function runCells(name, cells, dials, extra = []) {
  return p14Run(name, ["--cells", cells.join(","), ...extra], {
    readerWorld: () => engineWorld(dials),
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
      instrument: instrumentOf(
        run.verdicts.find(
          (v) => v.id === `${cell}:${renderer}:run0:switch-instrument`,
        ),
      ),
      pair: slots
        ? {
            before:
              slots.BEFORE.sha256 === off.capture?.sha256 ? "own off" : "other",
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
  const one = {
    with: {
      onPresent: true,
      onApplied: true,
      onObserved: spec.on,
      onNotRun: false,
      setAt: set,
      offPresent: true,
      offObserved: spec.off,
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
      instrument: "NOT RUN",
      pair: notRun,
    },
    stuck: {
      onPresent: true,
      onApplied: false,
      onObserved: spec.off,
      onNotRun: true,
      setAt: set,
      offPresent: true,
      offObserved: spec.off,
      instrument: "FAIL",
      pair: notRun,
    },
    "not-default": {
      onPresent: true,
      onApplied: true,
      onObserved: spec.on,
      onNotRun: false,
      setAt: set,
      offPresent: true,
      offObserved: spec.on,
      instrument: "FAIL",
      pair: measured,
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

// ---------------------------------------------------------------------------
// The class: a switch pair's dial, read-back, instrument verdict and pairing
// ---------------------------------------------------------------------------

const CASES = [
  ...SWITCH_CELL_NAMES.flatMap((cell) =>
    TREES.map((tree) => ({
      name: `${cell} on a tree ${tree} the switch`,
      observe: async () => {
        const name = `${cell}-${tree}`;
        const run = await runCells(name, [cell], {
          [SWITCH_CELLS[cell].switchDial]: tree,
        });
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

test("each switch cell: off stages its rig alone, on differs by its dial alone, on the dial's renderers, off by default", () => {
  for (const cell of SWITCH_CELL_NAMES) {
    const entry = LANDING_CELLS[cell];
    const spec = SWITCH_DIALS[entry.switchDial];
    const rig = rigsById.get(entry.rig);
    assert.ok(rig, `${cell}: rig ${entry.rig} is registered`);
    assert.ok(!DEFAULT_CELLS.includes(cell), `${cell} is not a default cell`);
    assert.equal(entry.controlPage, "off");
    assert.deepEqual(pagesOfCell(entry), ["off", "on"]);
    const off = rigForPage(rig, { cell, page: "off" });
    assert.equal(replayKeyFor(off), replayKeyFor(rig), `${cell}: off key`);
    const on = rigForPage(rig, { cell, page: "on" });
    const { dials: onDials, ...onRest } = on;
    const { dials: rigDials, ...rigRest } = rig;
    assert.deepEqual(onRest, rigRest, `${cell}: on keeps the rig`);
    assert.deepEqual(onDials, {
      ...(rigDials ?? {}),
      [entry.switchDial]: spec.on,
    });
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
  ];
  const withCell = SWITCH_CELL_NAMES.map(
    (cell) => SWITCH_CELLS[cell].switchGroup,
  );
  const without = Object.keys(SWITCH_GROUPS_WITHOUT_CELL);
  assert.deepEqual([...withCell, ...without].sort(), [...groups].sort());
  for (const cell of SWITCH_CELL_NAMES) {
    assert.equal(cell, `E-SW-${SWITCH_CELLS[cell].switchGroup}`);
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
