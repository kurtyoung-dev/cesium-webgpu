/**
 * The model light-colour cell of the landing probe: the Wood Tower lit
 * through `Model#lightColor`, beside the same model without it and the frame
 * without the model, on both renderers; and the one place its band is
 * declared.
 * @purpose Cell-table piece for probe-landing-cells.mjs: MODEL_LIGHT_CELLS (spread into LANDING_CELLS by lib/landing-cell-table.mjs), the cell E-MODEL-light-color on rig `model-light-color` (a `capture` cell that waits for pending pipelines, both renderers, each WebGPU page diffed against the same run's WebGL page of the same name), pages control (the rig's model dial without `lightColor`, image-based lighting off as on lit; a variant's `model` replaces the rig's whole model dial, so the control carries the full dial), lit (the rig as declared) and no-model (the model dial null), every other page diffed against control; MODEL_LIGHT_BAND, the declared block lib/metrics/model-light-colour.mjs reads (the light colour, footprint threshold 30 and rim 2 px, the sunlit half of the footprint, at least 400 footprint pixels, a sunlit red/green rise of at least 1.7x and a sunlit red lit/control ratio of at most 0.9 on each renderer, the two rises within 10 % of each other); modelLightRigViolations, the pure check that the rig and the control page differ in `lightColor` alone and that the rig pins HDR, aerial perspective and MSAA off (msaaSamples 1) and the clock MODEL_LIGHT_CLOCK the band is derived for; and the probe's reading of the cell's pages per run (modelLightReadings: the PNGs decoded, the readings and verdicts; modelLightReceiptField and modelLightVerdicts for the report and the verdict list).
 * @status ACTIVE
 *
 * THE PAGES. `lit` is the rig as declared; `control` is the same model dial
 * without `lightColor` (image-based lighting off on both); `no-model` is the
 * same frame without the tower, from which the tower's footprint is read
 * against `control`, so the footprint does not depend on the colour under
 * test.
 *
 * THE BAND (pre-registered here; no capture of this rig existed when it was
 * set). With image-based lighting off, a sunlit pixel's linear colour is its
 * direct term alone, albedo times the light times N.L over pi (plus a grey
 * specular lobe lit the same way), so the lit page's linear value in each
 * channel is the control's times lightColor / 2 (the control is the white sun
 * at intensity 2.0): red 0.5, green 0.05, blue 0.025, for every pixel. Both
 * renderers then apply PBR Neutral and a 1/2.2 power; WebGL then mixes the
 * model toward its fog colour (Fog.js, czm_fog with the visual density
 * scalar), a weight of about 0.005 at the tower's 220 to 250 m, which WebGPU's
 * model does not apply. The rig pins MSAA off (msaaSamples 1): with the scene
 * default of 4, the tower's edges and the sky gaps in its lattice resolve to
 * tower-and-sky pixels that rank among the brighter half of the control frame
 * and keep their sky share on both pages, which lowers the correct rise to
 * about 2.3. Rendered in Node at 1280x720 with one sample per pixel from the
 * tower's own glTF (its texture through the rig's camera, the sun of the rig's
 * clock on the south face at N.L 0.89, specular with roughness 0.5) by two
 * independent methods, a rasteriser and a ray caster, the mean over the sunlit
 * half reads: a correct renderer, a red/green rise of 3.11 (WebGPU) and 3.01
 * to 3.02 (WebGL, the fog) and a red lit/control ratio of 0.80 to 0.81; a
 * renderer that ignores the colour, exactly 1 and 1; one that keeps the
 * scene's intensity of 2 with the colour, the correct rise and a red ratio of
 * 1.10 to 1.11. Every modelled perturbation stacked (the specular lobe off, a
 * bright sky, the sun 1 degree off in altitude and azimuth, the texture
 * filtered) lowers the correct rise to 2.88 at worst and raises its red ratio
 * to 0.81 at worst. `minRise` 1.7 sits 1.18 under that stacked worst, five
 * times the 0.23 the perturbations and the fog move it, and 0.7 over the 1.0
 * of an ignoring renderer; `maxRedRatio` 0.9 sits 0.09 over the correct
 * 0.81 and 0.10 under the 1.0 of either broken renderer. The renderers' rises
 * agree within 10 % (`agreement.on: "rise"`, which cancels each renderer's
 * own ratio on the control): the WebGL fog moves the WebGL rise about 3 % (2
 * to 5 % over the fog colours modelled) and every other perturbation stacked
 * moves the difference under 0.3 %; a fog weight twice the derived one would
 * take it to 7 to 8 %.
 * `agreement.on: "litRatio"` compares the lit pages' ratios instead. Outside
 * the tower: lib/metrics/model-light-colour.mjs `outsideBand`.
 *
 * THE RED RULE'S FIRST READING. The red ratio's separation is a factor of 2 in
 * linear light, compressed by the 1/2.2 encode, so `maxRedRatio` is
 * calibrated once at the first Edge reading of this cell: if the measured
 * correct red ratio there exceeds 0.85, the red rule is re-derived before it
 * gates. That is a one-time step for whoever reads that first run, not
 * runtime logic: the verdict below has no provisional branch, and a renderer
 * that ignores lightColor reads a red ratio of 1 and fails.
 *
 * @module Tools/visual-regression/lib/landing-model-light-cells
 */

import { readPng } from "../../lib/png-decode.mjs";
import {
  lightColourVerdict,
  readLightColourRenderer,
} from "./metrics/model-light-colour.mjs";

const freeze = (value) => Object.freeze(value);

/** The rig the cell stages. */
export const MODEL_LIGHT_RIG = "model-light-color";

/** The cell's name. */
export const MODEL_LIGHT_CELL = "E-MODEL-light-color";

/** The light colour the rig's model dial sets. */
export const MODEL_LIGHT_COLOR = freeze([1.0, 0.1, 0.05]);

/**
 * The clock the band is derived for: solar noon at 100 W on the December
 * solstice, the sun about 27 degrees up and due south, on the tower's south
 * face.
 */
export const MODEL_LIGHT_CLOCK = "2026-12-21T18:40:00Z";

/**
 * The control page's model dial: the rig's, without `lightColor`; image-based
 * lighting off as on the lit page.
 */
export const MODEL_LIGHT_CONTROL_MODEL = freeze({
  lon: -100,
  lat: 40,
  height: 0,
  heading: 0,
  imageBasedLighting: freeze({ imageBasedLightingFactor: freeze([0, 0]) }),
});

/** The cell's one declared band (see THE BAND). */
export const MODEL_LIGHT_BAND = freeze({
  lightColor: MODEL_LIGHT_COLOR,
  controlPage: "control",
  litPage: "lit",
  footprintPage: "no-model",
  footprint: freeze({ threshold: 30, rimPx: 2 }),
  sunlitQuantile: 0.5,
  minSubjectPixels: 400,
  minRise: 1.7,
  maxRedRatio: 0.9,
  agreement: freeze({ on: "rise", maxRelative: 0.1 }),
});

export const MODEL_LIGHT_CELLS = freeze({
  [MODEL_LIGHT_CELL]: freeze({
    rig: MODEL_LIGHT_RIG,
    kind: "capture",
    waitPipelines: true,
    crossRenderer: true,
    controlPage: "control",
    variants: freeze({
      control: freeze({ model: MODEL_LIGHT_CONTROL_MODEL }),
      lit: freeze({}),
      "no-model": freeze({ model: null }),
    }),
  }),
});

/**
 * PURE. What keeps a rig from being this cell's: its model dial must carry
 * MODEL_LIGHT_COLOR and, without it, equal MODEL_LIGHT_CONTROL_MODEL key for
 * key, so `lit` and `control` differ in the light colour alone; and it must
 * pin HDR, aerial perspective and MSAA off and the clock to MODEL_LIGHT_CLOCK,
 * the display transform, scene light, edge resolve and sun the band is
 * derived for.
 *
 * @param {{clock?: string, dials?: {model?: object}}} rig
 * @returns {string[]}
 */
export function modelLightRigViolations(rig) {
  const model = rig?.dials?.model;
  if (!model) {
    return ["the rig has no model dial"];
  }
  const out = [];
  if (rig.dials.highDynamicRange !== false) {
    out.push("the rig must pin highDynamicRange false");
  }
  if (rig.dials.aerialPerspective !== false) {
    out.push("the rig must pin aerialPerspective false");
  }
  if (rig.dials.msaaSamples !== 1) {
    out.push("the rig must pin msaaSamples 1");
  }
  if (rig.clock !== MODEL_LIGHT_CLOCK) {
    out.push(`the rig's clock must be ${MODEL_LIGHT_CLOCK}`);
  }
  if (JSON.stringify(model.lightColor) !== JSON.stringify(MODEL_LIGHT_COLOR)) {
    out.push(`lightColor must be ${JSON.stringify(MODEL_LIGHT_COLOR)}`);
  }
  const { lightColor: _lightColor, ...rest } = model;
  const keys = new Set([
    ...Object.keys(rest),
    ...Object.keys(MODEL_LIGHT_CONTROL_MODEL),
  ]);
  for (const key of keys) {
    if (
      JSON.stringify(rest[key]) !==
      JSON.stringify(MODEL_LIGHT_CONTROL_MODEL[key])
    ) {
      out.push(`model.${key} differs from the control page's`);
    }
  }
  return out;
}

/** The lit page's model row read back: `{lightColor, mismatch}` or null. */
function readBackOf(page) {
  const lighting = page?.stage?.dials?.model?.observed?.lighting;
  return lighting
    ? { lightColor: lighting.lightColor, mismatch: lighting.mismatch }
    : null;
}

const missingOf = (label, page) => {
  if (!page) {
    return `${label} has no page record`;
  }
  if (page.notRun) {
    return `${label} was not run (${page.notRun})`;
  }
  if (!page.capture?.path) {
    return `${label} has no capture`;
  }
  return null;
};

/**
 * NODE (reads the PNGs through `read`). Per run of the cell, each renderer's
 * reading and the run's verdict. A run whose pages lack a capture is NOT RUN
 * naming the page.
 *
 * @param {object[]} pages Page records of the probe.
 * @param {{band?: object, read?: (path: string) => object}} [options]
 * @returns {Array<{run: number, readings: object, verdict: object}>}
 */
export function modelLightReadings(
  pages,
  { band = MODEL_LIGHT_BAND, read = readPng } = {},
) {
  const ofCell = (pages ?? []).filter((page) => page.cell === MODEL_LIGHT_CELL);
  const runs = [...new Set(ofCell.map((page) => page.run))].sort(
    (a, b) => a - b,
  );
  const find = (renderer, run, name) =>
    ofCell.find(
      (page) =>
        page.renderer === renderer && page.run === run && page.page === name,
    );
  const out = [];
  for (const run of runs) {
    const readings = {};
    const missing = [];
    for (const renderer of ["webgl", "webgpu"]) {
      const named = {
        noModel: find(renderer, run, band.footprintPage),
        control: find(renderer, run, band.controlPage),
        lit: find(renderer, run, band.litPage),
      };
      const reasons = Object.entries(named)
        .map(([, page], i) =>
          missingOf(
            `${renderer} ${[band.footprintPage, band.controlPage, band.litPage][i]} run ${run}`,
            page,
          ),
        )
        .filter((reason) => reason !== null);
      if (reasons.length > 0) {
        missing.push(...reasons);
        continue;
      }
      // A capture that cannot be read or compared makes the run NOT RUN
      // naming why; it never ends the probe's verdict list.
      try {
        const repeats = runs
          .filter((other) => other !== run)
          .map((other) => find(renderer, other, band.controlPage))
          .filter((page) => missingOf("repeat", page) === null)
          .map((page) => read(page.capture.path));
        const reading = readLightColourRenderer(
          {
            noModel: read(named.noModel.capture.path),
            control: read(named.control.capture.path),
            lit: read(named.lit.capture.path),
            controlRepeats: repeats,
          },
          band,
        );
        readings[renderer] = { ...reading, readBack: readBackOf(named.lit) };
      } catch (error) {
        missing.push(
          `${renderer} run ${run}: the captures could not be read (${String(error?.message ?? error)})`,
        );
      }
    }
    const verdict =
      missing.length > 0
        ? { pass: false, notRun: true, reasons: missing }
        : lightColourVerdict(readings, band);
    out.push({ run, readings, verdict });
  }
  return out;
}

/**
 * The report field: `{modelLightColour: [...]}` when the run holds the cell,
 * nothing otherwise.
 *
 * @param {object[]} pages
 * @param {object} [options] As {@link modelLightReadings}.
 * @returns {object}
 */
export function modelLightReceiptField(pages, options) {
  const readings = modelLightReadings(pages, options);
  return readings.length === 0 ? {} : { modelLightColour: readings };
}

/**
 * The verdicts: one per run, `E-MODEL-light-color:run<k>:light-colour`.
 *
 * @param {object[]} pages
 * @param {object} [options] As {@link modelLightReadings}.
 * @returns {Array<{id: string, pass: boolean, notRun?: boolean}>}
 */
export function modelLightVerdicts(pages, options) {
  return modelLightReadings(pages, options).map(({ run, verdict }) => ({
    id: `${MODEL_LIGHT_CELL}:run${run}:light-colour`,
    pass: verdict.pass,
    ...(verdict.notRun ? { notRun: true } : {}),
    ...(verdict.reasons.length > 0
      ? { reason: verdict.reasons.join("; ") }
      : {}),
    ...(verdict.agreement === undefined
      ? {}
      : {
          rise: verdict.rise,
          red: verdict.red,
          agreement: verdict.agreement,
          outside: verdict.outside,
          readBack: verdict.readBack,
        }),
  }));
}
