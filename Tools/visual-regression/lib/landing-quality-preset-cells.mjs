// landing-quality-preset-cells.mjs — Opt-in scene quality preset cells for probe-landing-cells.mjs.
//
// @purpose Cell-table extension exporting QUALITY_PRESET_CELLS (E-QP-default, E-QP-orbit, E-QP-flight, E-QP-ground: the default view, orbit, flight and ground poses, each on both renderers as a `control` page that sets no scene quality preset and a `high` page with `scene.qualityPreset = "high"` set by the `sceneQualityPreset` dial of lib/taa-dials.mjs, plus an `ultra` page at the default view, each page diffed against the `control` page per renderer and run), spread into LANDING_CELLS in lib/landing-cell-table.mjs while leaving DEFAULT_CELLS untouched.
// @status ACTIVE
//
// THE PAGES. `control` lays `sceneQualityPreset: null` over the rig: the
// dial reads back the preset the page already has and records the scene's
// settings, and the page sets nothing. `high` stages the rig as declared, its
// dial `sceneQualityPreset: "high"`. The probe diffs every other page against
// `control` per renderer and run (`controlPage`), which shows what the preset
// changes on one tree; a base-vs-tip run (`--base-report`) shows what a tree
// changes on each page.
//
// THE ULTRA PAGE (E-QP-default only). `ultra` lays `sceneQualityPreset:
// "ultra"` over the rig. The dial's record holds the fog tier the preset
// wrote (`profile.volumetricFogQuality`, read from the globe's
// `atmosphericConditions`), which is how a review reads the ultra row of the
// preset table: volumetric fog is off by default, so the tier draws nothing.
//
// NOT IDENTITY CELLS. On a tree where the preset turns temporal anti-aliasing
// on, a WebGPU `high` page draws differently from the same page of a tree
// where it does not, and creates the TAA pipelines; an identity cell would
// read that as a failed identity. The pixel identity of a page that sets
// nothing at the default view is cell E-D (rig default-3d-pinned).

/** The pages of a quality-preset cell: the control first. */
const QUALITY_PRESET_VARIANTS = Object.freeze({
  control: Object.freeze({ sceneQualityPreset: null }),
  high: Object.freeze({}),
});

/** The default view's pages: the two above and the preset "ultra". */
const QUALITY_PRESET_DEFAULT_VARIANTS = Object.freeze({
  ...QUALITY_PRESET_VARIANTS,
  ultra: Object.freeze({ sceneQualityPreset: "ultra" }),
});

export const QUALITY_PRESET_CELLS = Object.freeze({
  "E-QP-default": Object.freeze({
    rig: "quality-preset-high-pinned",
    kind: "capture",
    waitPipelines: true,
    controlPage: "control",
    variants: QUALITY_PRESET_DEFAULT_VARIANTS,
  }),
  "E-QP-orbit": Object.freeze({
    rig: "quality-preset-high-orbit-pinned",
    kind: "capture",
    waitPipelines: true,
    controlPage: "control",
    variants: QUALITY_PRESET_VARIANTS,
  }),
  "E-QP-flight": Object.freeze({
    rig: "quality-preset-high-flight-pinned",
    kind: "capture",
    waitPipelines: true,
    controlPage: "control",
    variants: QUALITY_PRESET_VARIANTS,
  }),
  "E-QP-ground": Object.freeze({
    rig: "quality-preset-high-ground-pinned",
    kind: "capture",
    waitPipelines: true,
    controlPage: "control",
    variants: QUALITY_PRESET_VARIANTS,
  }),
});
