// landing-horizon3-cells.mjs — Opt-in Horizon 3 cells for probe-landing-cells.mjs.
//
// @purpose Cell-table extension exporting HORIZON3_CELLS (E-H3-atmo-twilight, E-H3-atmo-night, E-H3-atmo-aerial, E-H3-water-swe, E-H3-perf-fusion), spread into LANDING_CELLS in lib/landing-cell-table.mjs while leaving DEFAULT_CELLS untouched.
// @status ACTIVE

export const HORIZON3_CELLS = Object.freeze({
  "E-H3-atmo-twilight": Object.freeze({
    rig: "h3-atmo-pillar6-twilight",
    kind: "capture",
    waitPipelines: true,
  }),
  "E-H3-atmo-night": Object.freeze({
    rig: "h3-atmo-pillar6-night-airglow",
    kind: "capture",
    waitPipelines: true,
  }),
  "E-H3-atmo-aerial": Object.freeze({
    rig: "h3-atmo-pillar6-aerial-froxel",
    kind: "capture",
    waitPipelines: true,
  }),
  "E-H3-water-swe": Object.freeze({
    rig: "h3-water-pillar1-swe-cdlod",
    kind: "capture",
    waitPipelines: true,
  }),
  "E-H3-perf-fusion": Object.freeze({
    rig: "h3-perf-fusion-ssr-indirect",
    kind: "capture",
    waitPipelines: true,
  }),
});
