/**
 * The switch-pair cells: one landing cell per engine switch group, an `off`
 * page and an `on` page of one rig that differ by that group's switch dial
 * alone, on the renderers the switch concerns.
 * @purpose Cell table piece for lib/landing-cell-table.mjs: `SWITCH_CELLS` (E-SW-<group>: the rig, the switch dial, the renderers from the dial's own row, the `off` page with no dial so it stages exactly what the rig stages, the `on` page with the dial at its ON value, `controlPage: "off"` so the probe diffs `on` against `off` against the `off` page's run-to-run band), `SWITCH_GROUPS_WITHOUT_CELL` (each switch group that has no cell and what a cell would need), and the lookups `isSwitchCell` and `switchDialOfCell`, all pure.
 * @status ACTIVE
 *
 * THESE CELLS MEASURE. Whether ON changed the picture is the pixel difference
 * of `on` against `off` per renderer (`lib/metrics/landing-variant-control.mjs`,
 * receipt `variantControl`), with no pass or fail on its size; the only verdict
 * that can fail is the instrument's (`lib/landing-switch-pairs.mjs`). The repeat
 * floor is the `off` page's run 0 against its later runs, so a run of switch
 * cells is taken with `--runs 2` or more; with one run the band reads null and
 * the difference is still reported. (The `--runs` default stays the identity
 * cells' alone.)
 *
 * THE SCENES. Each rig is one the kit already stages from repository data,
 * offline, chosen so the switch has something to act on: the default globe
 * for the globe render bundles and the scene attachments; the sample tileset
 * with its classification box (3D tiles traversal, worker geometry) for the
 * WebAssembly paths; four cumulus billboards for the translucent pass; the
 * Bahamas photic-dive pose (camera 18 m under the FFT ocean) for the god rays;
 * the Kauai reef coast with the global water mask for the WebGL shore detail;
 * the coast under the built-in Grid globe material, whose emission the globe
 * material lighting adds, for that switch.
 *
 * @module Tools/visual-regression/lib/landing-switch-cells
 */

import { SWITCH_DIALS } from "./landing-switch-dials.mjs";

/**
 * One switch cell: `off` carries no dial, `on` the dial at its ON value. A
 * dial name missing from {@link SWITCH_DIALS} gives a cell with no group, no
 * renderers and an empty `on` page rather than failing the module's import,
 * so the pairs spec can name the cell whose dial is gone.
 *
 * @param {string} dial A {@link SWITCH_DIALS} name.
 * @param {string} rig The rig id.
 * @returns {Readonly<object>}
 */
function switchCell(dial, rig) {
  const spec = Object.hasOwn(SWITCH_DIALS, dial) ? SWITCH_DIALS[dial] : null;
  return Object.freeze({
    rig,
    kind: "capture",
    waitPipelines: true,
    controlPage: "off",
    switchGroup: spec ? spec.group : null,
    switchDial: dial,
    renderers: spec ? spec.renderers : Object.freeze([]),
    variants: Object.freeze({
      off: Object.freeze({}),
      on: Object.freeze(spec ? { [dial]: spec.on } : {}),
    }),
  });
}

/** The switch-pair cells, in the order the switch groups were taken. */
export const SWITCH_CELLS = Object.freeze({
  "E-SW-globe-bundles": switchCell(
    "switchGlobeRenderBundles",
    "default-3d-pinned",
  ),
  "E-SW-scene-mrt": switchCell("switchSceneMRT", "default-3d-pinned"),
  "E-SW-wasm": switchCell(
    "switchWasmAcceleration",
    "tileset-classification-pinned",
  ),
  "E-SW-webgpu-oit": switchCell("switchWebGPUOIT", "cumulus-billboards-pinned"),
  "E-SW-water-godrays": switchCell(
    "switchUnderwaterGodRays",
    "water-bookmark-bahamas-photic-dive",
  ),
  "E-SW-webgl-ocean": switchCell(
    "switchOceanShoreDetail",
    "water-bookmark-kauai-reef",
  ),
  "E-SW-globe-material-lighting": switchCell(
    "switchGlobeMaterialLighting",
    "globe-material-grid",
  ),
});

/** The switch cell names, in table order. */
export const SWITCH_CELL_NAMES = Object.freeze(Object.keys(SWITCH_CELLS));

/**
 * The switch groups with no cell, and what a cell would need. A group is here
 * or has a cell above, never both.
 */
export const SWITCH_GROUPS_WITHOUT_CELL = Object.freeze({
  "gpu-particles":
    "a particle-system subject dial (lib/landing-subject-dials.mjs has none): a ParticleSystem with a Box or Cone emitter and Apps/SampleData/smoke.png, enableGpuCompute read back from the system",
  "json-ingest":
    "nothing visible; the tileset subject would pass offThreadIngest to Cesium3DTileset.fromUrl, and the tileset does not keep the option to read back",
  "meshopt-workers":
    "a meshopt-compressed glTF under Apps/SampleData (the repository's are under Specs/Data, which the subject dials do not load)",
  "splat-sort":
    "a Gaussian splat tileset under Apps/SampleData (Specs/Data/Cesium3DTiles/GaussianSplats is not loadable by the subject dials) and a subject step that sets gaussianSplatPrimitive.enableGpuRadixSort once the first splat tile loads",
  "delighter-retain":
    "a photogrammetry tileset in the repository (none) and the option set before its tiles load",
  "scene-view": "nothing a page can show: no capability assigns scene.view",
  "outline-cpu-copy":
    "no page switch: the backend capability decides, and nothing is visible",
});

/**
 * Whether a cell is a switch cell. Pure.
 *
 * @param {object|null|undefined} cell A landing cell table entry.
 * @returns {boolean}
 */
export function isSwitchCell(cell) {
  return (
    typeof cell?.switchDial === "string" &&
    Object.hasOwn(SWITCH_DIALS, cell.switchDial)
  );
}

/**
 * The switch dial row of a switch cell, or null. Pure.
 *
 * @param {object|null|undefined} cell
 * @returns {{name: string, on: boolean, off: boolean, group: string}|null}
 */
export function switchDialOfCell(cell) {
  if (!isSwitchCell(cell)) {
    return null;
  }
  const spec = SWITCH_DIALS[cell.switchDial];
  return {
    name: cell.switchDial,
    on: spec.on,
    off: spec.off,
    group: spec.group,
  };
}
