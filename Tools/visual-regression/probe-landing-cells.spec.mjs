// probe-landing-cells.spec.mjs - lane KT round 2 (Enedwaith). Pure Node: no browser, no GPU.
// @purpose Drives probe-landing-cells pure helpers on a stub: cell planning (P1), blocking dials (P2) and the landing verdicts including the owner census reporting (P3, P3b), and the identity cells' render-loop hold run in a page world of plain objects (P16: the loop held at the Viewer's assignment, the frame number recorded, a second assignment held, and the hold beside a before-first-frame switch dial in either install order).
// @status ACTIVE
//
// Written from _lane-out/BEHAVIOUR_CELOS.md covering behaviours P1-P7, P3b.
// ROUND 2 behaviours P3b and P7 are expected to fail on the current code.
// P8-P12 are the lead's ROUND 4 additions (Celos) for the seat's items F1, F3,
// F4, F5 and F6, written from the item text and the 2026-10-22 E11 run; P13
// the lead's ROUND 5 additions for K5-2, K5-3, K5-6 and Ettenmoors' N-1.
// P14 is lane LINDISSE's (lead), written from the salvage-night Edge receipt's
// NOT RUN items: the per-cell pipeline wait, the onmessage sentinel in the
// identity cells, the ocean-kernel cell and the Chukotka cross-renderer cell.
// P1, P10 and P13 moved with the per-cell wait (E-D now waits by default).
// P15 is the 2D / Columbus banding lane's (Ibal): the stage cells and the variant
// pairing of the cross-renderer metric.

//
// SPLIT BY CONCERN (row DX-KIT-LANDING-SPECS-OVER-SIZE): this file keeps P1-P3b; the other groups live in
// probe-landing-cells-run-compare, -contention-bands, -merge-pipelines, -identity-sentinel and -kernel-cross-renderer
// (.spec.mjs), which share fixtures/probe-landing-cells-support.mjs. Test names and bodies are unchanged.

import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { ProbeRefusal } from "./lib/probe-runtime.mjs";
import { pagesOfCell, rigForPage } from "./lib/landing-cell-table.mjs";
import { landingStagePayload } from "./lib/landing-cell-stage.mjs";
import {
  RENDER_LOOP_HOLD_INIT_SOURCE,
  RENDER_LOOP_HOLD_MARKER,
  wantsRenderLoopHold,
} from "./lib/landing-init-scripts.mjs";
import {
  switchDialPayload,
  switchDialsInitSource,
} from "./lib/landing-switch-dials.mjs";
import { loadRigs } from "./lib/rig-registry.mjs";
import {
  DEFAULT_CELLS,
  LANDING_CELLS,
  blockingDials,
  landingVerdicts,
  planLandingCells,
} from "./probe-landing-cells.mjs";

const rigs = await loadRigs();
const rigsById = new Map(rigs.map((r) => [r.id, r]));

// ---------------------------------------------------------------------------
// P1: planLandingCells
// ---------------------------------------------------------------------------

test("P1: planLandingCells refuses unknown cell name with cell-unknown", () => {
  assert.throws(
    () => planLandingCells({ cells: "non-existent-cell" }, rigsById),
    (err) => {
      assert.ok(err instanceof ProbeRefusal);
      assert.equal(err.reason, "cell-unknown");
      return true;
    },
  );
});

test("P1: planLandingCells refuses cell whose rig is absent with cell-rig-absent", () => {
  assert.throws(
    () => planLandingCells({ cells: "E-O" }, new Map()),
    (err) => {
      assert.ok(err instanceof ProbeRefusal);
      assert.equal(err.reason, "cell-rig-absent");
      return true;
    },
  );
});

test("P1: planLandingCells plans each cell on each renderer declared by rig, WebGL first", () => {
  const plan = planLandingCells({ cells: "E-D" }, rigsById);
  assert.equal(plan.length, 2);
  assert.equal(plan[0].cell, "E-D");
  assert.equal(plan[0].renderer, "webgl");
  assert.equal(plan[0].page, "scene");
  assert.equal(plan[1].cell, "E-D");
  assert.equal(plan[1].renderer, "webgpu");
  assert.equal(plan[1].page, "scene");
});

test("P1: planLandingCells respects --renderer filter", () => {
  const planWebgl = planLandingCells(
    { cells: "E-D", renderers: ["webgl"] },
    rigsById,
  );
  assert.equal(planWebgl.length, 1);
  assert.equal(planWebgl[0].renderer, "webgl");

  const planWebgpu = planLandingCells(
    { cells: "E-D", renderers: ["webgpu"] },
    rigsById,
  );
  assert.equal(planWebgpu.length, 1);
  assert.equal(planWebgpu[0].renderer, "webgpu");
});

test("P1: planLandingCells plans E-T cell as two pages: teardown then forced-loss", () => {
  const plan = planLandingCells(
    { cells: "E-T-water", renderers: ["webgpu"] },
    rigsById,
  );
  assert.equal(plan.length, 2);
  assert.equal(plan[0].cell, "E-T-water");
  assert.equal(plan[0].page, "teardown");
  assert.equal(plan[1].cell, "E-T-water");
  assert.equal(plan[1].page, "forced-loss");
});

test("P1: planLandingCells plans default cells when options omitted", () => {
  const plan = planLandingCells({}, rigsById);
  const cellNames = new Set(plan.map((entry) => entry.cell));
  for (const defaultCell of DEFAULT_CELLS) {
    assert.ok(
      cellNames.has(defaultCell),
      `missing default cell ${defaultCell}`,
    );
  }
});

test("P1: planLandingCells plans the full table to one page per renderer a rig declares, two for a device-loss cell", () => {
  const allCellNames = Object.keys(LANDING_CELLS).join(",");
  const plan = planLandingCells({ cells: allCellNames }, rigsById);
  let expected = 0;
  for (const cell of Object.values(LANDING_CELLS)) {
    // A cell that names its renderers (a switch cell) runs only those.
    const renderers = rigsById
      .get(cell.rig)
      .renderers.filter(
        (renderer) =>
          !Array.isArray(cell.renderers) || cell.renderers.includes(renderer),
      ).length;
    // The table's own page list (a device-loss cell's `devicePages`, a
    // variant cell's variants), not a literal per kind.
    expected += renderers * pagesOfCell(cell).length;
  }
  // Every device-loss cell still plans two pages, whatever they are named.
  for (const cell of Object.values(LANDING_CELLS)) {
    if (cell.kind === "device-loss") {
      assert.equal(pagesOfCell(cell).length, 2, cell.rig);
    }
  }
  assert.equal(plan.length, expected);
  // The literal as well as the derivation: 25 pages before E-M-water, which
  // adds one page per renderer; lane LINDISSE adds E-ID-2d, E-ID-cv and
  // E-C-chukotka (two renderers each) and E-FFT-ifft (WebGPU, two kernels);
  // E-2D-stages and E-CV-stages add six variant pages per renderer each; the
  // four E-W weather-state cells add one page per renderer each; the five
  // E-DG dive-gate cells add a dive and a control page per renderer each;
  // E-O-msaa1, E-BGL and E-LL add one WebGPU page each and E-T-orbital its
  // two device-loss pages; the four E-ON cells add one WebGPU page each and
  // E-T-on its two device-loss pages; the four E-WX weather-dial cells add
  // eight pages (two renderers each, the populations cell two WebGPU variant
  // pages), the four E-ON-*-wx cells, E-LL-wx, E-BGL-shadow and E-SKY-cube one
  // WebGPU page each, E-T-wx, E-T-flight-keep and E-T-on-keep two device-loss
  // pages each, E-CLOUD-2d and E-CLOUD-morph one WebGPU page each, and
  // E-RECON-medium (the opt-in cloud reconstruction cell) one WebGPU page;
  // twelve more for the opt-in cloud pipeline cells: E-ZC-underside four
  // WebGPU pages (clouds-off and three coverages), E-ZC-density two,
  // E-ZC-skycube three, E-RECON-timeline two and E-A8-fog one; then the
  // fifteen water proof cells (lib/landing-water-proof-cells.mjs) add 84
  // pages: E-FFT-lid, -lid-geoid, -lid-seabed, -rebase and -spectrum two
  // WebGPU pages each, E-FFT-column eight, E-FFT-drive one, E-FFT-nadir-globe
  // seven WebGPU pages (the globe shown, hidden, red, the globe-drawn control,
  // the two lid pages and the depth-test reading), E-DIVE-30 four pages per
  // renderer (the scene and lamp-off pages at 30 m, the same two at 200 m),
  // E-OWNMASK-id one page per renderer, the four E-DG cells a dive and a
  // control page per renderer, and E-FFT-relief thirty-two WebGPU pages (eight
  // settings, the land and the seabed, the ocean on and off); E-FFT-ifft-off (E-FFT-ifft's rig with the FFT
  // ocean off, and with the enhanced ocean off too) adds two WebGPU pages;
  // the five frame-sequence cells (lib/landing-water-sequence-cells.mjs) add
  // 81 WebGPU pages: E-SEQ-F1 forty-six (with its three land controls, the
  // translucent lidded reference, and the land controls and column pages
  // once more without primitive-index), E-SEQ-E3 twelve, E-SEQ-F2 five,
  // E-SEQ-F2-back four and E-SEQ-OVERLAY fourteen (both wireframe overlays
  // and a land control per overlay and log mode); the cloud lifecycle cells
  // add eight: E-CLOUD-teardown and E-CLOUD-cold one WebGPU page each,
  // E-ON-spatial three variant pages on each of its rig's two renderers; the
  // three TAA cells (lib/landing-taa-cells.mjs) add 54 pages, 27 on each
  // renderer: E-TAA-yaw ten (a forward and an opposite yaw, each two TAA-off
  // pages and the resolve at three start phases), E-TAA-pan five,
  // E-TAA-control twelve (two TAA-off pages, the flat quads and three blend
  // weights at three phases). The two opt-in cold weather-map pages and their
  // two settled peers each add one WebGPU scene, and the three single-deck
  // specialisation cells (E-ON-full, E-ON-full-night, E-ON-full-orbit) one each.
  // The six subject identity cells add a control and a subject page per
  // renderer each: E-ID-model and E-ID-fog two WebGPU pages, E-ID-tileset,
  // E-ID-cumulus, E-ID-classification and E-ID-moon four pages (two
  // renderers).
  // The transmission cell E-KHR-transmission (lib/landing-transmission-cells.mjs)
  // adds six variant pages per renderer: twelve.
  // The five Horizon-3 cells (E-H3-atmo-twilight, E-H3-atmo-night,
  // E-H3-atmo-aerial, E-H3-water-swe, E-H3-perf-fusion) add two pages each:
  // ten. The seven switch-pair cells (lib/landing-switch-cells.mjs) add an off
  // and an on page on each renderer their switch concerns: sixteen
  // (E-SW-wasm on both renderers, the other six on one). The fifteen switch
  // cells of the second contributor's opt-in switches add 36 more
  // (E-SW-flow-advection, E-SW-draco-wait-for-decoder and
  // E-SW-skip-settled-scans on both renderers, the other twelve on WebGPU).
  // The 2D antimeridian wrap cell E-ID-2d-wrap adds one page per renderer: two.
  // The two shadow switch cells add six (E-SW-shadow-map on both renderers,
  // E-SW-csm on WebGPU).
  // The white-furnace cell E-FURNACE (lib/landing-furnace-cells.mjs) adds
  // three variant pages per renderer (sdr, hdr and locator): six.
  // The CSM horizon-pose cell E-CSM-horizon (lib/landing-csm-pose-cells.mjs)
  // adds two variant pages per renderer (p1 and p2): four.
  // The far-cascade amortization cell E-CSM-amortize
  // (lib/landing-csm-amortize-cells.mjs) adds three WebGPU pages.
  // The four scene quality preset cells (lib/landing-quality-preset-cells.mjs)
  // add a control and a high page per renderer each, and E-QP-default an
  // ultra page per renderer: eighteen.
  // The model light-colour cell E-MODEL-light-color
  // (lib/landing-model-light-cells.mjs) adds three variant pages per renderer
  // (control, lit and no-model): six.
  // The eleven switch cells of the moonlight, the shorebreak ribbons, the
  // river flow raster and the cloud wind-tensor overlay add an off and an on
  // page each, on WebGPU alone: twenty-two.
  // The switch cells' own pages are counted beside the total, so a total that
  // moves says whether a switch cell moved it: 35 cells, 80 pages (16, 36 and
  // 6 above, and these 22).
  assert.equal(
    plan.filter((entry) => entry.cell.startsWith("E-SW-")).length,
    80,
  );
  assert.equal(plan.length, 531);
});

// Each single-deck specialisation cell, the cell whose scene it repeats and
// the frames its rig settles. The rig is the base rig's value for value but
// for its identity, its experimental block and, for the night, the settle.
const SINGLE_DECK_CELLS = [
  ["E-ON-full", "E-G", 200],
  ["E-ON-full-night", "E-G-night", 200],
  ["E-ON-full-orbit", "E-O", 60],
];

test("P1: the opt-in single-deck specialisation cells repeat their base scene with the one dial on", () => {
  const defaults = planLandingCells({}, rigsById);
  for (const [name, baseName, frames] of SINGLE_DECK_CELLS) {
    assert.ok(!DEFAULT_CELLS.includes(name), `${name} is opt-in`);
    assert.ok(
      defaults.every(({ cell }) => cell !== name),
      name,
    );
    const plan = planLandingCells({ cells: name }, rigsById);
    assert.deepEqual(
      plan.map(({ cell, renderer, page }) => [cell, renderer, page]),
      [[name, "webgpu", "scene"]],
    );
    const rig = rigsById.get(LANDING_CELLS[name].rig);
    const base = rigsById.get(LANDING_CELLS[baseName].rig);
    assert.equal(LANDING_CELLS[name].kind, LANDING_CELLS[baseName].kind);
    assert.deepEqual(rig.experimental, { cloudSingleDeckSpecialization: true });
    assert.equal(base.experimental, undefined, baseName);
    // The rig differs from its base in its identity, its block and, for the
    // night, its settle, and in nothing else.
    const keys = new Set([...Object.keys(rig), ...Object.keys(base)]);
    const differing = [...keys].filter(
      (key) => JSON.stringify(rig[key]) !== JSON.stringify(base[key]),
    );
    assert.deepEqual(
      differing.sort(),
      [
        "declaredBy",
        "description",
        "experimental",
        "id",
        ...(frames === base.readiness.frames ? [] : ["readiness"]),
      ].sort(),
      name,
    );
    assert.deepEqual(rig.readiness, { kind: "settleFrames", frames }, name);
    const payload = landingStagePayload(rigForPage(rig, plan[0]));
    assert.deepEqual(payload.experimental, {
      cloudSingleDeckSpecialization: true,
    });
    // The staged payload is the base's but for the rig it names and the block.
    const withoutIdentity = (staged) => ({
      ...staged,
      rigId: undefined,
      experimental: undefined,
    });
    assert.deepEqual(
      withoutIdentity(payload),
      withoutIdentity(landingStagePayload(rigForPage(base, plan[0]))),
      name,
    );
  }
});

test("P1: the opt-in cold weather cells stage matched map-on and map-off scenes and settled peers", () => {
  const cases = [
    ["E-WX-cold-map-on", "E-WX-map-on-peer", true],
    ["E-WX-cold-map-off", "E-WX-map-off-peer", false],
  ];
  const names = cases.flatMap(([cold, peer]) => [cold, peer]);
  const defaults = planLandingCells({}, rigsById);
  assert.ok(defaults.every(({ cell }) => !names.includes(cell)));
  const plan = planLandingCells({ cells: names.join(",") }, rigsById);
  assert.deepEqual(
    plan.map(({ cell, renderer, page }) => [cell, renderer, page]),
    names.map((name) => [name, "webgpu", "scene"]),
  );
  const payloads = new Map(
    plan.map((entry) => [
      entry.cell,
      landingStagePayload(rigForPage(rigsById.get(entry.rigId), entry)),
    ]),
  );
  for (const [cold, peer, mapOn] of cases) {
    assert.equal(LANDING_CELLS[cold].settledPeer, peer);
    assert.equal(LANDING_CELLS[cold].cloudLifecycle, "cold-start");
    assert.equal(LANDING_CELLS[peer].cloudLifecycle, undefined);
    assert.deepEqual(payloads.get(cold), payloads.get(peer));
    const dials = payloads.get(cold).volumetric;
    assert.equal(dials.cloudWeatherMap, mapOn);
    assert.equal(dials.cloudProgressiveStartup, true);
    assert.equal(dials.cloudWeatherSeed, 13);
    assert.equal(dials.cloudWindSpeed, 0);
  }
  const on = payloads.get("E-WX-cold-map-on");
  const off = payloads.get("E-WX-cold-map-off");
  assert.deepEqual(on, {
    ...off,
    volumetric: { ...off.volumetric, cloudWeatherMap: true },
  });
});

test("P1: E-M-water is a capture cell on both renderers and is not in the default cells", () => {
  assert.equal(LANDING_CELLS["E-M-water"].rig, "globe-material-water-mask");
  assert.equal(LANDING_CELLS["E-M-water"].kind, "capture");
  assert.ok(!DEFAULT_CELLS.includes("E-M-water"));
  const plan = planLandingCells({ cells: "E-M-water" }, rigsById);
  assert.deepEqual(
    plan.map((entry) => [entry.renderer, entry.page]),
    [
      ["webgl", "scene"],
      ["webgpu", "scene"],
    ],
  );
});

// ---------------------------------------------------------------------------
// P2: blockingDials
// ---------------------------------------------------------------------------

test("P2: blockingDials returns every not-applied dial except water dials", () => {
  const staged = {
    notApplied: [
      "globalWaterMask",
      "cloudDensity",
      "lakeWaterMask",
      "msaaSamples",
      "riverWaterMask",
      "enableEnhancedOcean",
      "highDynamicRange",
      "waterQualityPreset",
    ],
  };
  const blocking = blockingDials(staged);
  assert.deepEqual(blocking, [
    "cloudDensity",
    "msaaSamples",
    "highDynamicRange",
  ]);
});

test("P2: blockingDials returns empty array when only water dials are not applied", () => {
  const staged = {
    notApplied: [
      "globalWaterMask",
      "lakeWaterMask",
      "riverWaterMask",
      "enableEnhancedOcean",
      "waterQualityPreset",
    ],
  };
  assert.deepEqual(blockingDials(staged), []);
});

test("P2: blockingDials returns empty array when staged is empty or null", () => {
  assert.deepEqual(blockingDials({}), []);
  assert.deepEqual(blockingDials(null), []);
  assert.deepEqual(blockingDials({ notApplied: [] }), []);
});

// ---------------------------------------------------------------------------
// P3: landingVerdicts
// ---------------------------------------------------------------------------

test("P3: landingVerdicts yields failing stage verdict and nothing else for a page not run", () => {
  const record = {
    cell: "E-O",
    renderer: "webgpu",
    page: "scene",
    run: 0,
    notRun: "the stage did not apply msaaSamples",
  };
  const verdicts = landingVerdicts([record], null);
  assert.equal(verdicts.length, 1);
  assert.equal(verdicts[0].id, "E-O:webgpu:scene:run0:stage");
  assert.equal(verdicts[0].pass, false);
  assert.equal(verdicts[0].notRun, true);
  assert.equal(verdicts[0].reason, "the stage did not apply msaaSamples");
});

test("P3: landingVerdicts passes stage for a clean run", () => {
  const record = {
    cell: "E-O",
    renderer: "webgpu",
    page: "scene",
    run: 0,
    notRun: null,
    gate: { deviceLost: null },
  };
  const verdicts = landingVerdicts([record], null);
  const stage = verdicts.find((v) => v.id.endsWith(":stage"));
  assert.ok(stage);
  assert.equal(stage.pass, true);
  assert.equal(stage.notRun, false);
});

test("P3: landingVerdicts fails no-unexpected-device-loss when device was lost", () => {
  const record = {
    cell: "E-O",
    renderer: "webgpu",
    page: "scene",
    run: 0,
    notRun: null,
    gate: { deviceLost: "lost" },
  };
  const verdicts = landingVerdicts([record], null);
  const lossVerdict = verdicts.find((v) =>
    v.id.endsWith(":no-unexpected-device-loss"),
  );
  assert.ok(lossVerdict);
  assert.equal(lossVerdict.pass, false);
  assert.equal(lossVerdict.deviceLost, "lost");
});

test("P3: landingVerdicts passes no-unexpected-device-loss when no device was lost", () => {
  const record = {
    cell: "E-O",
    renderer: "webgpu",
    page: "scene",
    run: 0,
    notRun: null,
    gate: { deviceLost: null },
  };
  const verdicts = landingVerdicts([record], null);
  const lossVerdict = verdicts.find((v) =>
    v.id.endsWith(":no-unexpected-device-loss"),
  );
  assert.ok(lossVerdict);
  assert.equal(lossVerdict.pass, true);
  assert.equal(lossVerdict.deviceLost, null);
});

test("P3: landingVerdicts fails owners-destroyed on teardown when seen owner rows have live > 0", () => {
  const record = {
    cell: "E-T-water",
    renderer: "webgpu",
    page: "teardown",
    run: 0,
    notRun: null,
    deviceLoss: {
      deviceLost: null,
      consoleErrors: { pageErrors: [] },
      owners: {
        after: [
          { label: "Owner1", seen: true, created: 5, destroyed: 3, live: 2 },
        ],
      },
    },
  };
  const verdicts = landingVerdicts([record], null);
  const ownersVerdict = verdicts.find((v) =>
    v.id.endsWith(":owners-destroyed"),
  );
  assert.ok(ownersVerdict);
  assert.equal(ownersVerdict.pass, false);
  assert.equal(ownersVerdict.live.length, 1);
});

test("P3: landingVerdicts passes owners-destroyed on teardown when seen owner rows have live === 0", () => {
  const record = {
    cell: "E-T-water",
    renderer: "webgpu",
    page: "teardown",
    run: 0,
    notRun: null,
    deviceLoss: {
      deviceLost: null,
      consoleErrors: { pageErrors: [] },
      owners: {
        after: [
          { label: "Owner1", seen: true, created: 5, destroyed: 5, live: 0 },
        ],
      },
    },
  };
  const verdicts = landingVerdicts([record], null);
  const ownersVerdict = verdicts.find((v) =>
    v.id.endsWith(":owners-destroyed"),
  );
  assert.ok(ownersVerdict);
  assert.equal(ownersVerdict.pass, true);
  assert.equal(ownersVerdict.live.length, 0);
});

test("P3: landingVerdicts does not fail owners-destroyed for unseen owner rows with live === 0", () => {
  const record = {
    cell: "E-T-water",
    renderer: "webgpu",
    page: "teardown",
    run: 0,
    notRun: null,
    deviceLoss: {
      deviceLost: null,
      consoleErrors: { pageErrors: [] },
      owners: {
        after: [
          {
            label: "UnseenOwner",
            seen: false,
            created: 0,
            destroyed: 0,
            live: 0,
          },
        ],
      },
    },
  };
  const verdicts = landingVerdicts([record], null);
  const ownersVerdict = verdicts.find((v) =>
    v.id.endsWith(":owners-destroyed"),
  );
  assert.ok(ownersVerdict);
  assert.equal(ownersVerdict.pass, true);
});

test("P3: landingVerdicts produces no PF verdicts when comparison is absent", () => {
  const record = {
    cell: "E-O",
    renderer: "webgpu",
    page: "scene",
    run: 0,
    notRun: null,
    gate: { deviceLost: null },
  };
  const verdicts = landingVerdicts([record], null);
  const pfVerdicts = verdicts.filter((v) => v.id.includes(":PF-"));
  assert.equal(pfVerdicts.length, 0);
});

test("P3: landingVerdicts passes PF verdicts only on within and fails on over or unmeasured", () => {
  const comparison = {
    "E-O|webgpu|scene": {
      pf1: { metric: "PF-1", verdict: "within" },
      pf2: { metric: "PF-2", verdict: "over" },
      pf3: { metric: "PF-3", verdict: "unmeasured" },
    },
  };
  const verdicts = landingVerdicts([], comparison);
  const pf1 = verdicts.find((v) => v.id.endsWith(":PF-1"));
  assert.ok(pf1);
  assert.equal(pf1.pass, true);
  assert.equal(pf1.verdict, "within");

  const pf2 = verdicts.find((v) => v.id.endsWith(":PF-2"));
  assert.ok(pf2);
  assert.equal(pf2.pass, false);
  assert.equal(pf2.verdict, "over");

  const pf3 = verdicts.find((v) => v.id.endsWith(":PF-3"));
  assert.ok(pf3);
  assert.equal(pf3.pass, false);
  assert.equal(pf3.verdict, "unmeasured");
});

// ---------------------------------------------------------------------------
// P3b: teardown owner destruction accounting
// ---------------------------------------------------------------------------

test("P3b: owners-destroyed passes when all seen owner rows have live 0 via explicit destroy", () => {
  const record = {
    cell: "E-T-water",
    renderer: "webgpu",
    page: "teardown",
    run: 0,
    notRun: null,
    deviceLoss: {
      deviceLost: null,
      consoleErrors: { pageErrors: [] },
      owners: {
        after: [
          {
            label: "WaterBuffer",
            seen: true,
            created: 4,
            destroyed: 4,
            freedByDevice: 0,
            live: 0,
          },
        ],
      },
    },
  };
  const verdicts = landingVerdicts([record], null);
  const verdict = verdicts.find((v) => v.id.endsWith(":owners-destroyed"));
  assert.ok(verdict);
  assert.equal(verdict.pass, true);
});

test("P3b: owners-destroyed passes when all seen owner rows have live 0 via freedByDevice", () => {
  const record = {
    cell: "E-T-water",
    renderer: "webgpu",
    page: "teardown",
    run: 0,
    notRun: null,
    deviceLoss: {
      deviceLost: null,
      consoleErrors: { pageErrors: [] },
      owners: {
        after: [
          {
            label: "WaterTexture",
            seen: true,
            created: 4,
            destroyed: 0,
            freedByDevice: 4,
            live: 0,
          },
        ],
      },
    },
  };
  const verdicts = landingVerdicts([record], null);
  const verdict = verdicts.find((v) => v.id.endsWith(":owners-destroyed"));
  assert.ok(verdict);
  assert.equal(verdict.pass, true);
});

test("P3b: owners-destroyed fails when any seen owner row has live > 0", () => {
  const record = {
    cell: "E-T-water",
    renderer: "webgpu",
    page: "teardown",
    run: 0,
    notRun: null,
    deviceLoss: {
      deviceLost: null,
      consoleErrors: { pageErrors: [] },
      owners: {
        after: [
          {
            label: "LeakingResource",
            seen: true,
            created: 5,
            destroyed: 2,
            freedByDevice: 1,
            live: 2,
          },
        ],
      },
    },
  };
  const verdicts = landingVerdicts([record], null);
  const verdict = verdicts.find((v) => v.id.endsWith(":owners-destroyed"));
  assert.ok(verdict);
  assert.equal(verdict.pass, false);
});

test("P3b: (ROUND 2) owners-destroyed verdict carries destroyed and freedByDevice per seen row", () => {
  const record = {
    cell: "E-T-water",
    renderer: "webgpu",
    page: "teardown",
    run: 0,
    notRun: null,
    deviceLoss: {
      deviceLost: null,
      consoleErrors: { pageErrors: [] },
      owners: {
        after: [
          {
            label: "ExplicitDestroyOwner",
            seen: true,
            created: 3,
            destroyed: 3,
            freedByDevice: 0,
            live: 0,
          },
          {
            label: "DeviceFreedOwner",
            seen: true,
            created: 4,
            destroyed: 0,
            freedByDevice: 4,
            live: 0,
          },
        ],
      },
    },
  };
  const verdicts = landingVerdicts([record], null);
  const verdict = verdicts.find((v) => v.id.endsWith(":owners-destroyed"));
  assert.ok(verdict);

  const rows = verdict.owners ?? verdict.rows;
  assert.ok(
    Array.isArray(rows),
    "owners-destroyed verdict must carry an array of seen owner rows (owners or rows)",
  );
  const explicit = rows.find((r) => r.label === "ExplicitDestroyOwner");
  assert.ok(explicit, "must carry explicit destroy owner row");
  assert.equal(explicit.destroyed, 3);
  assert.equal(explicit.freedByDevice, 0);

  const deviceFreed = rows.find((r) => r.label === "DeviceFreedOwner");
  assert.ok(deviceFreed, "must carry device freed owner row");
  assert.equal(deviceFreed.destroyed, 0);
  assert.equal(deviceFreed.freedByDevice, 4);
});

// ---------------------------------------------------------------------------
// P16: the render-loop hold (lib/landing-init-scripts.mjs) in a page world of
// plain objects, alone and beside the switch dials' init script.
// ---------------------------------------------------------------------------

/** A Viewer as CesiumViewer assigns it: its own loop on, no frame drawn. */
const VIEWER_CODE = (name, frameNumber = 0) =>
  `globalThis.${name} = {
    useDefaultRenderLoop: true,
    scene: {
      requestRenderMode: true,
      frameState: { frameNumber: ${frameNumber} },
      context: { forceSceneMRT: true },
    },
  };`;

/** A page world with the given init sources run in order. */
function holdWorld(...sources) {
  const world = vm.createContext({});
  for (const source of sources) {
    vm.runInContext(source, world);
  }
  return world;
}

const inWorld = (world, code) => vm.runInContext(code, world);

test("P16: the hold turns the loop and request-render mode off at the assignment, records the frame number, keeps the getter, and holds a second assignment too", () => {
  assert.equal(wantsRenderLoopHold(LANDING_CELLS["E-D"]), true);
  assert.equal(wantsRenderLoopHold(LANDING_CELLS["E-F"]), false);
  const world = holdWorld(RENDER_LOOP_HOLD_INIT_SOURCE);
  inWorld(world, VIEWER_CODE("__first"));
  inWorld(world, "globalThis.viewer = globalThis.__first;");
  // At once: nothing ran between the assignment and these reads.
  assert.equal(
    inWorld(world, "globalThis.__first.useDefaultRenderLoop"),
    false,
  );
  assert.equal(
    inWorld(world, "globalThis.__first.scene.requestRenderMode"),
    false,
  );
  assert.equal(
    inWorld(world, "globalThis.viewer === globalThis.__first"),
    true,
  );
  // The page's renderer switch assigns a new Viewer, which is held as well;
  // its frame number is read, not assumed.
  inWorld(world, VIEWER_CODE("__second", 5));
  inWorld(world, "globalThis.viewer = globalThis.__second;");
  assert.equal(
    inWorld(world, "globalThis.__second.useDefaultRenderLoop"),
    false,
  );
  assert.equal(
    inWorld(world, "globalThis.__second.scene.requestRenderMode"),
    false,
  );
  assert.equal(
    inWorld(world, "globalThis.viewer === globalThis.__second"),
    true,
  );
  // A destroyed Viewer's slot set to null holds nothing and throws nothing.
  inWorld(world, "globalThis.viewer = null;");
  assert.equal(inWorld(world, "globalThis.viewer"), null);
  const record = JSON.parse(
    inWorld(world, `JSON.stringify(globalThis.${RENDER_LOOP_HOLD_MARKER})`),
  );
  const row = (frameNumber) => ({
    at: "viewer-assigned",
    frameNumber,
    defaultRenderLoopWas: true,
    requestRenderModeWas: true,
    held: true,
  });
  assert.deepEqual(record.assignments, [row(0), row(5)]);
  // A second install of the script is a no-op: one accessor, one record.
  inWorld(world, RENDER_LOOP_HOLD_INIT_SOURCE);
  inWorld(world, VIEWER_CODE("__third"));
  inWorld(world, "globalThis.viewer = globalThis.__third;");
  assert.equal(
    inWorld(world, `globalThis.${RENDER_LOOP_HOLD_MARKER}.assignments.length`),
    3,
  );
});

test("P16: with a before-first-frame switch dial installed first, and again installed second, one assignment holds the loop and sets the dial, and both records are there", () => {
  const dialSource = switchDialsInitSource({
    moduleUrl: "data:text/javascript,",
    dials: switchDialPayload({ switchSceneMRT: false }),
  });
  const orders = {
    "switch dial first": [dialSource, RENDER_LOOP_HOLD_INIT_SOURCE],
    "hold first": [RENDER_LOOP_HOLD_INIT_SOURCE, dialSource],
  };
  for (const [order, sources] of Object.entries(orders)) {
    const world = holdWorld(...sources);
    inWorld(world, VIEWER_CODE("__app"));
    inWorld(world, "globalThis.viewer = globalThis.__app;");
    assert.equal(
      inWorld(world, "globalThis.viewer === globalThis.__app"),
      true,
      order,
    );
    assert.equal(
      inWorld(world, "globalThis.__app.useDefaultRenderLoop"),
      false,
      order,
    );
    assert.equal(
      inWorld(world, "globalThis.__app.scene.requestRenderMode"),
      false,
      order,
    );
    assert.equal(
      inWorld(world, "globalThis.__app.scene.context.forceSceneMRT"),
      false,
      `${order}: the switch dial is set`,
    );
    const hold = JSON.parse(
      inWorld(world, `JSON.stringify(globalThis.${RENDER_LOOP_HOLD_MARKER})`),
    );
    assert.deepEqual(
      hold.assignments.map((row) => [row.at, row.frameNumber, row.held]),
      [["viewer-assigned", 0, true]],
      order,
    );
    const dials = JSON.parse(
      inWorld(world, "JSON.stringify(globalThis.__landingSwitchDials.records)"),
    );
    assert.deepEqual(
      dials.switchSceneMRT,
      {
        present: true,
        setAt: "viewer-assigned",
        frameNumber: 0,
        heldRenderLoop: false,
      },
      order,
    );
  }
});
