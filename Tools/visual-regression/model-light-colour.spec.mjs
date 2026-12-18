// model-light-colour.spec.mjs - the model light-colour cell and its reading.
// @purpose Asserts, over synthetic frames of a two-tone tower (a sunlit and a shaded part) over sky and ground, that lib/metrics/model-light-colour.mjs reads the tower's footprint from the frame without it, takes the red/green ratio over the sunlit part only, chosen as the brighter part of the control frame (not of the lit one, where a strong colour can darken the sunlit faces below the shaded ones), passes two renderers that both tint it, fails a renderer that ignores the colour on its rise and on the agreement, fails both renderers ignoring it on the rise and the red ratio, fails a renderer that keeps the scene's intensity with the colour on the red ratio alone, fails a pixel changed outside the tower (and not one in the rim) on WebGPU without a floor, reads WebGL without a floor unmeasured and with a control repeat within twice its count, fails a lit page whose model did not read the colour back, is not run on a footprint under the band's minimum and has no band defaults (minRise and maxRedRatio each required); that lib/landing-model-light-cells.mjs plans three pages per renderer on both renderers, stages on its control page the lit page's dials without lightColor (a variant's model replaces the rig's model dial), with image-based lighting, HDR, aerial perspective and MSAA off on both and the band's clock (the stage payload of all three pages carries msaaSamples 1, HDR and aerial perspective off and that clock), and the rig itself on its lit page, and that modelLightRigViolations names a rig without those pins or whose clock is not the band's; that the probe's own descriptor.verdicts() carries the cell's verdict and its descriptor.receipt() the cell's readings as modelLightColour, for captures on disk; and that over two runs each run's WebGL floor outside the tower is read from the other run's control frame, so a one-pixel wobble passes instead of reading NOT RUN.
// @status ACTIVE
//
// Run: node --test Tools/visual-regression/model-light-colour.spec.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { mkLaneTmp, removeLaneTmp } from "../lib/lane-tmp.mjs";
import { encodeRgbaPng } from "../lib/png-rgba.mjs";
import {
  LANDING_CELLS,
  planLandingCells,
  rigForPage,
} from "./lib/landing-cell-table.mjs";
import { landingStagePayload } from "./lib/landing-cell-stage.mjs";
import {
  MODEL_LIGHT_BAND,
  MODEL_LIGHT_CELL,
  MODEL_LIGHT_CLOCK,
  MODEL_LIGHT_COLOR,
  modelLightReadings,
  modelLightReceiptField,
  modelLightRigViolations,
  modelLightVerdicts,
} from "./lib/landing-model-light-cells.mjs";
import {
  lightColourVerdict,
  outsideBand,
  readLightColourRenderer,
} from "./lib/metrics/model-light-colour.mjs";
import { validateRig } from "./lib/rig-registry.mjs";
import { descriptor } from "./probe-landing-cells.mjs";
import lightRig from "./rigs/model-light-color.mjs";
import ssrOffRig from "./rigs/ssr-off-model-over-plane.mjs";

// ---------------------------------------------------------------------------
// Synthetic frames: an 80 x 60 view, sky over ground, a 20 x 40 tower whose
// left 12 columns are sunlit (480 px) and right 8 shaded (320 px).
// ---------------------------------------------------------------------------
const W = 80;
const H = 60;
const SKY = [120, 160, 220];
const GROUND = [90, 110, 80];
const SUNLIT = [200, 200, 200];
// A correct renderer: the red falls (lightColor's red 1.0 under the white
// sun's 2.0) and the green falls further.
const SUNLIT_TINTED = [160, 32, 16];
// The same colour with the scene's intensity kept: the same hue, brighter.
const SUNLIT_KEPT = [220, 44, 22];
const SHADED = [80, 80, 90];
const inTower = (x, y) => x >= 30 && x < 50 && y >= 10 && y < 50;
const isSunlit = (x) => x < 42;
const background = (x, y) => (y < H / 2 ? SKY : GROUND);

function frame(paint) {
  const data = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      const [r, g, b] = paint(x, y);
      const i = 4 * (y * W + x);
      data[i] = r;
      data[i + 1] = g;
      data[i + 2] = b;
      data[i + 3] = 255;
    }
  }
  return { width: W, height: H, data };
}

const tower = (sunlit) =>
  frame((x, y) =>
    inTower(x, y) ? (isSunlit(x) ? sunlit : SHADED) : background(x, y),
  );

const NO_MODEL = frame(background);
const CONTROL = tower(SUNLIT);
const LIT = tower(SUNLIT_TINTED);

function withPixels(source, pixels) {
  const out = { ...source, data: new Uint8ClampedArray(source.data) };
  for (const [x, y, rgb] of pixels) {
    out.data.set(rgb, 4 * (y * W + x));
  }
  return out;
}

const READ_BACK = Object.freeze({
  lightColor: [...MODEL_LIGHT_COLOR],
  mismatch: [],
});

const reading = (frames, readBack = READ_BACK) => ({
  ...readLightColourRenderer(
    { noModel: NO_MODEL, ...frames },
    MODEL_LIGHT_BAND,
  ),
  readBack,
});

const EXPECTED_RISE =
  SUNLIT_TINTED[0] / SUNLIT_TINTED[1] / (SUNLIT[0] / SUNLIT[1]);

// ---------------------------------------------------------------------------
// The metric.
// ---------------------------------------------------------------------------

test("two renderers that tint the tower's sunlit part pass, the ratio read over the sunlit part only", () => {
  const gl = reading({ control: CONTROL, lit: LIT });
  assert.equal(gl.footprintPx, 800, "the whole tower is the footprint");
  assert.equal(gl.sunlitPx, 480, "the sunlit part alone is read");
  assert.ok(Math.abs(gl.rise - EXPECTED_RISE) < 1e-9, `rise ${gl.rise}`);
  assert.equal(gl.outsideChangedPx, 0);
  const verdict = lightColourVerdict(
    { webgl: gl, webgpu: gl },
    MODEL_LIGHT_BAND,
  );
  assert.equal(verdict.pass, true, verdict.reasons.join("; "));
  assert.equal(verdict.notRun, false);
  assert.equal(verdict.agreement.verdict, "within");
});

test("the sunlit part is the brighter part of the CONTROL frame, not of the lit one", () => {
  // A strong colour darkens the sunlit faces below the shaded ones on the lit
  // page (luma 118 against 131), so the lit frame's brighter half would be a
  // different set of pixels from the control's.
  const shadedBright = [130, 130, 140];
  const sunlitTinted = [200, 90, 50];
  const towerOf = (sunlit) =>
    frame((x, y) =>
      inTower(x, y) ? (isSunlit(x) ? sunlit : shadedBright) : background(x, y),
    );
  const read = reading({
    control: towerOf(SUNLIT),
    lit: towerOf(sunlitTinted),
  });
  assert.equal(read.footprintPx, 800);
  assert.equal(read.sunlitPx, 480, "the pixels sunlit in the control frame");
  assert.deepEqual(
    [read.control.r, read.control.g, read.lit.r, read.lit.g],
    [200, 200, 200, 90],
  );
  assert.ok(Math.abs(read.rise - 200 / 90) < 1e-9, `rise ${read.rise}`);
});

test("a WebGPU that ignores the colour fails on its rise and on the agreement", () => {
  const gl = reading({ control: CONTROL, lit: LIT });
  const gpu = reading({ control: CONTROL, lit: CONTROL });
  assert.equal(gpu.rise, 1);
  const verdict = lightColourVerdict(
    { webgl: gl, webgpu: gpu },
    MODEL_LIGHT_BAND,
  );
  assert.equal(verdict.pass, false);
  assert.equal(verdict.notRun, false);
  assert.equal(verdict.rise.webgpu.verdict, "over");
  assert.equal(verdict.rise.webgl.verdict, "within");
  assert.equal(verdict.agreement.verdict, "over");
});

test("both renderers ignoring the colour fail on the rise and the red ratio, the agreement holding", () => {
  const same = reading({ control: CONTROL, lit: CONTROL });
  const verdict = lightColourVerdict(
    { webgl: same, webgpu: same },
    MODEL_LIGHT_BAND,
  );
  assert.equal(verdict.agreement.verdict, "within");
  assert.equal(verdict.rise.webgl.verdict, "over");
  assert.equal(verdict.red.webgl.verdict, "over");
  assert.equal(
    verdict.pass,
    false,
    "an unmoved ratio on both renderers is a fail",
  );
  assert.equal(verdict.notRun, false);
});

test("a WebGPU that keeps the scene's intensity with the colour fails on the red ratio alone", () => {
  const gl = reading({ control: CONTROL, lit: LIT });
  const gpu = reading({ control: CONTROL, lit: tower(SUNLIT_KEPT) });
  assert.ok(Math.abs(gl.redRatio - 160 / 200) < 1e-9, `webgl ${gl.redRatio}`);
  assert.ok(
    Math.abs(gpu.redRatio - 220 / 200) < 1e-9,
    `webgpu ${gpu.redRatio}`,
  );
  assert.ok(Math.abs(gpu.rise - gl.rise) < 1e-9, "the same hue");
  const verdict = lightColourVerdict(
    { webgl: gl, webgpu: gpu },
    MODEL_LIGHT_BAND,
  );
  assert.equal(verdict.rise.webgpu.verdict, "within");
  assert.equal(verdict.agreement.verdict, "within");
  assert.equal(verdict.red.webgl.verdict, "within");
  assert.equal(verdict.red.webgpu.verdict, "over");
  assert.equal(verdict.pass, false);
  assert.equal(verdict.notRun, false);
});

test("a pixel changed outside the tower fails WebGPU without a floor; a change in the rim does not count", () => {
  const gl = reading({ control: CONTROL, lit: LIT });
  const outside = reading({
    control: CONTROL,
    lit: withPixels(LIT, [[5, 5, [255, 0, 0]]]),
  });
  assert.equal(outside.outsideChangedPx, 1);
  const verdict = lightColourVerdict(
    { webgl: gl, webgpu: outside },
    MODEL_LIGHT_BAND,
  );
  assert.equal(verdict.outside.webgpu.verdict, "over");
  assert.equal(verdict.pass, false);
  assert.equal(verdict.notRun, false);
  const rim = reading({
    control: CONTROL,
    lit: withPixels(LIT, [[51, 20, [255, 0, 0]]]),
  });
  assert.equal(rim.outsideChangedPx, 0, "x = 51 is 2 px from the tower's edge");
});

test("WebGL without a repeat floor is unmeasured at a non-zero count; with a repeat it is within twice the repeat's count", () => {
  const changed = withPixels(LIT, [[5, 5, [255, 0, 0]]]);
  assert.equal(
    outsideBand("webgl", reading({ control: CONTROL, lit: changed })).verdict,
    "unmeasured",
  );
  const gl = reading({ control: CONTROL, lit: changed });
  const unmeasured = lightColourVerdict(
    { webgl: gl, webgpu: reading({ control: CONTROL, lit: LIT }) },
    MODEL_LIGHT_BAND,
  );
  assert.equal(unmeasured.pass, false);
  assert.equal(unmeasured.notRun, true);
  const repeat = withPixels(CONTROL, [[70, 50, [0, 0, 0]]]);
  const floored = reading({
    control: CONTROL,
    lit: changed,
    controlRepeats: [repeat],
  });
  assert.equal(floored.floorPx, 1);
  assert.deepEqual(outsideBand("webgl", floored), {
    verdict: "within",
    limitPx: 2,
  });
  const over = reading({
    control: CONTROL,
    lit: withPixels(LIT, [
      [5, 5, [255, 0, 0]],
      [6, 5, [255, 0, 0]],
      [7, 5, [255, 0, 0]],
    ]),
    controlRepeats: [repeat],
  });
  assert.deepEqual(outsideBand("webgl", over), { verdict: "over", limitPx: 2 });
});

test("a lit page whose model did not read the colour back fails", () => {
  const gl = reading({ control: CONTROL, lit: LIT });
  for (const readBack of [
    { lightColor: [...MODEL_LIGHT_COLOR], mismatch: ["lightColor"] },
    { lightColor: [1, 1, 1], mismatch: [] },
    null,
  ]) {
    const gpu = reading({ control: CONTROL, lit: LIT }, readBack);
    const verdict = lightColourVerdict(
      { webgl: gl, webgpu: gpu },
      MODEL_LIGHT_BAND,
    );
    assert.equal(verdict.pass, false, JSON.stringify(readBack));
    assert.equal(verdict.readBack.webgpu.ok, false);
  }
});

test("a footprint under the band's minimum is not run, and the band has no defaults", () => {
  const empty = reading({ control: NO_MODEL, lit: NO_MODEL });
  assert.equal(empty.footprintPx, 0);
  const verdict = lightColourVerdict(
    { webgl: empty, webgpu: empty },
    MODEL_LIGHT_BAND,
  );
  assert.equal(verdict.pass, false);
  assert.equal(verdict.notRun, true);
  const { minRise, ...noMinRise } = MODEL_LIGHT_BAND;
  const { maxRedRatio, ...noMaxRedRatio } = MODEL_LIGHT_BAND;
  assert.deepEqual(
    [minRise, maxRedRatio, MODEL_LIGHT_BAND.agreement.maxRelative],
    [1.7, 0.9, 0.1],
  );
  assert.throws(
    () =>
      readLightColourRenderer(
        { noModel: NO_MODEL, control: CONTROL, lit: LIT },
        noMinRise,
      ),
    /minRise must be declared/,
  );
  assert.throws(
    () =>
      readLightColourRenderer(
        { noModel: NO_MODEL, control: CONTROL, lit: LIT },
        noMaxRedRatio,
      ),
    /maxRedRatio must be declared/,
  );
});

// ---------------------------------------------------------------------------
// The cell.
// ---------------------------------------------------------------------------

test("the cell plans control, lit and no-model on both renderers, and the control page is the lit page without lightColor", () => {
  assert.deepEqual(validateRig(lightRig), []);
  assert.deepEqual(modelLightRigViolations(lightRig), []);
  const rigsById = new Map([[lightRig.id, lightRig]]);
  const plan = planLandingCells({ cells: MODEL_LIGHT_CELL }, rigsById);
  assert.deepEqual(
    plan.map((entry) => `${entry.renderer}:${entry.page}`),
    [
      "webgl:control",
      "webgl:lit",
      "webgl:no-model",
      "webgpu:control",
      "webgpu:lit",
      "webgpu:no-model",
    ],
  );
  const cell = LANDING_CELLS[MODEL_LIGHT_CELL];
  assert.equal(cell.controlPage, "control");
  assert.equal(cell.crossRenderer, true);
  const control = rigForPage(lightRig, {
    cell: MODEL_LIGHT_CELL,
    page: "control",
  });
  const { lightColor, ...withoutColour } = lightRig.dials.model;
  assert.deepEqual(lightColor, [...MODEL_LIGHT_COLOR]);
  assert.deepEqual(
    JSON.parse(JSON.stringify(control.dials)),
    JSON.parse(JSON.stringify({ ...lightRig.dials, model: withoutColour })),
    "a variant's model replaces the rig's model dial, so no lightColor survives",
  );
  for (const page of [control, lightRig]) {
    assert.deepEqual(
      [...page.dials.model.imageBasedLighting.imageBasedLightingFactor],
      [0, 0],
      "image-based lighting off on both pages",
    );
    assert.equal(page.dials.highDynamicRange, false);
    assert.equal(page.dials.aerialPerspective, false);
    assert.equal(page.clock, lightRig.clock);
  }
  // What the stage hands the page: every page of the cell carries the MSAA,
  // HDR and aerial-perspective pins as scene dials, and the band's clock.
  for (const name of ["control", "lit", "no-model"]) {
    const payload = landingStagePayload(
      rigForPage(lightRig, { cell: MODEL_LIGHT_CELL, page: name }),
    );
    assert.equal(payload.scene.msaaSamples, 1, `${name}: msaaSamples`);
    assert.equal(payload.scene.highDynamicRange, false, `${name}: HDR`);
    assert.equal(
      payload.scene.aerialPerspective,
      false,
      `${name}: aerial perspective`,
    );
    assert.equal(payload.clock, MODEL_LIGHT_CLOCK, `${name}: clock`);
  }
  for (const key of ["page", "asset", "camera", "viewport", "readiness"]) {
    assert.deepEqual(
      JSON.parse(JSON.stringify(control[key])),
      JSON.parse(JSON.stringify(ssrOffRig[key])),
      key,
    );
  }
  assert.equal(
    rigForPage(lightRig, { cell: MODEL_LIGHT_CELL, page: "lit" }),
    lightRig,
  );
  assert.equal(
    rigForPage(lightRig, { cell: MODEL_LIGHT_CELL, page: "no-model" }).dials
      .model,
    null,
  );
});

test("modelLightRigViolations names a rig without the HDR or aerial-perspective pin, or whose model differs from the control's beyond lightColor", () => {
  const withDials = (dials) => ({
    ...lightRig,
    dials: { ...lightRig.dials, ...dials },
  });
  const { highDynamicRange: _hdr, ...noHdr } = lightRig.dials;
  assert.deepEqual(modelLightRigViolations({ ...lightRig, dials: noHdr }), [
    "the rig must pin highDynamicRange false",
  ]);
  assert.deepEqual(
    modelLightRigViolations(withDials({ aerialPerspective: true })),
    ["the rig must pin aerialPerspective false"],
  );
  assert.deepEqual(
    modelLightRigViolations(
      withDials({
        model: {
          ...lightRig.dials.model,
          imageBasedLighting: { imageBasedLightingFactor: [1, 1] },
        },
      }),
    ),
    ["model.imageBasedLighting differs from the control page's"],
  );
});

test("modelLightRigViolations names a rig that leaves MSAA on or unpinned", () => {
  const { msaaSamples: _msaa, ...noMsaa } = lightRig.dials;
  assert.deepEqual(modelLightRigViolations({ ...lightRig, dials: noMsaa }), [
    "the rig must pin msaaSamples 1",
  ]);
  assert.deepEqual(
    modelLightRigViolations({
      ...lightRig,
      dials: { ...lightRig.dials, msaaSamples: 4 },
    }),
    ["the rig must pin msaaSamples 1"],
  );
});

test("modelLightRigViolations names a rig whose clock is not the band's", () => {
  assert.equal(lightRig.clock, MODEL_LIGHT_CLOCK);
  const message = `the rig's clock must be ${MODEL_LIGHT_CLOCK}`;
  assert.deepEqual(
    modelLightRigViolations({ ...lightRig, clock: "2026-06-21T18:00:00Z" }),
    [message],
  );
  const { clock: _clock, ...noClock } = lightRig;
  assert.deepEqual(modelLightRigViolations(noClock), [message]);
});

// Page records of one run with their captures on disk, as the probe writes them.
function writePages(
  dir,
  gpuLit = LIT,
  { run = 0, glLit = LIT, glControl = CONTROL } = {},
) {
  const pages = [];
  for (const renderer of ["webgl", "webgpu"]) {
    const frames = {
      control: renderer === "webgl" ? glControl : CONTROL,
      lit: renderer === "webgpu" ? gpuLit : glLit,
      "no-model": NO_MODEL,
    };
    for (const [name, image] of Object.entries(frames)) {
      const file = path.join(
        dir,
        `${MODEL_LIGHT_CELL}-${renderer}-run${run}-${name}.png`,
      );
      fs.writeFileSync(
        file,
        encodeRgbaPng(new Uint8Array(image.data.buffer), W, H),
      );
      pages.push({
        run,
        cell: MODEL_LIGHT_CELL,
        rig: lightRig.id,
        kind: "capture",
        renderer,
        page: name,
        notRun: null,
        capture: { path: file },
        stage: {
          rendererType: renderer,
          dials: {
            model: {
              applied: true,
              observed:
                name === "lit"
                  ? { ready: true, lighting: READ_BACK }
                  : { ready: true },
            },
          },
        },
      });
    }
  }
  return pages;
}

test("the probe's reading of the cell's pages: one verdict per run, NOT RUN naming a page that did not run", () => {
  const dir = mkLaneTmp("model-light-colour-pages-");
  try {
    const pages = writePages(dir);
    const [only] = modelLightVerdicts(pages);
    assert.equal(only.id, `${MODEL_LIGHT_CELL}:run0:light-colour`);
    assert.equal(only.pass, true, only.reason);
    const notRun = pages.map((page) =>
      page.renderer === "webgpu" && page.page === "lit"
        ? {
            ...page,
            notRun: "the stage did not apply model",
            capture: undefined,
          }
        : page,
    );
    const [run0] = modelLightReadings(notRun);
    assert.equal(run0.verdict.notRun, true);
    assert.match(
      run0.verdict.reasons.join("; "),
      /webgpu lit run 0 was not run/,
    );
    const unreadable = pages.map((page) =>
      page.renderer === "webgl" && page.page === "control"
        ? { ...page, capture: { path: path.join(dir, "absent.png") } }
        : page,
    );
    const [lost] = modelLightVerdicts(unreadable);
    assert.equal(lost.pass, false);
    assert.equal(lost.notRun, true);
    assert.match(lost.reason, /webgl run 0: the captures could not be read/);
    assert.deepEqual(
      modelLightReadings(pages.map((p) => ({ ...p, cell: "E-D" }))),
      [],
    );
  } finally {
    removeLaneTmp(dir);
  }
});

test("the probe's own verdicts carry the cell's verdict: pass for a tinted WebGPU, fail for one that ignores the colour", () => {
  const dir = mkLaneTmp("model-light-colour-probe-");
  try {
    const verdictOf = (pages) =>
      descriptor
        .verdicts(pages, {
          options: { cells: MODEL_LIGHT_CELL },
          origin: "http://localhost:0",
        })
        .find((v) => v.id === `${MODEL_LIGHT_CELL}:run0:light-colour`);
    const tinted = verdictOf(writePages(dir));
    assert.ok(tinted, "the probe lists the cell's verdict");
    assert.equal(tinted.pass, true, tinted.reason);
    const ignored = verdictOf(writePages(dir, CONTROL));
    assert.equal(ignored.pass, false);
    assert.equal(ignored.rise.webgpu.verdict, "over");
  } finally {
    removeLaneTmp(dir);
  }
});

test("the probe's receipt carries the cell's readings as modelLightColour", () => {
  const dir = mkLaneTmp("model-light-colour-receipt-");
  try {
    const receipt = descriptor.receipt(writePages(dir), {
      options: { cells: MODEL_LIGHT_CELL },
      origin: "http://localhost:0",
    });
    assert.ok(
      Array.isArray(receipt.modelLightColour),
      "the receipt has a modelLightColour field",
    );
    const [run0] = receipt.modelLightColour;
    assert.equal(run0.run, 0);
    assert.equal(run0.verdict.pass, true, run0.verdict.reasons.join("; "));
    assert.equal(run0.readings.webgpu.sunlitPx, 480);
    assert.ok(Math.abs(run0.readings.webgl.rise - EXPECTED_RISE) < 1e-9);
    assert.deepEqual(modelLightReceiptField([]), {});
  } finally {
    removeLaneTmp(dir);
  }
});

test("a later run's control frame is WebGL's floor outside the tower: two runs with a one-pixel wobble both pass", () => {
  const dir = mkLaneTmp("model-light-colour-runs-");
  try {
    // WebGL's lit page differs from its control at one pixel outside the
    // tower in each run, and its two control frames differ by one step of red
    // at one ground pixel (under the footprint threshold, so the footprint does
    // not swallow it): the floor is 1, the limit 2.
    const wobble = withPixels(LIT, [[5, 5, [255, 0, 0]]]);
    const pages = [
      ...writePages(dir, LIT, { run: 0, glLit: wobble }),
      ...writePages(dir, LIT, {
        run: 1,
        glLit: withPixels(wobble, [[70, 50, [91, 110, 80]]]),
        glControl: withPixels(CONTROL, [[70, 50, [91, 110, 80]]]),
      }),
    ];
    const readings = modelLightReadings(pages);
    assert.deepEqual(
      readings.map(({ run }) => run),
      [0, 1],
    );
    for (const { run, readings: byRenderer, verdict } of readings) {
      assert.equal(byRenderer.webgl.outsideChangedPx, 1, `run ${run}`);
      assert.equal(byRenderer.webgl.floorPx, 1, `run ${run}`);
      assert.equal(verdict.notRun, false, verdict.reasons.join("; "));
      assert.equal(verdict.pass, true, verdict.reasons.join("; "));
    }
  } finally {
    removeLaneTmp(dir);
  }
});
