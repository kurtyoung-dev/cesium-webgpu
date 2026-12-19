/**
 * The switch-pair cells: one landing cell per engine switch group, an `off`
 * page and an `on` page of one rig that differ by that group's switch dial
 * alone, on the renderers the switch concerns.
 * @purpose Cell table piece for lib/landing-cell-table.mjs: `SWITCH_CELLS` (E-SW-<group>: the rig, the switch dial, the renderers from the dial's own row, the `off` page with no dial so it stages exactly what the rig stages, or with the dial at its OFF value for a cell that sets the switch on both pages, the `on` page with the dial at its ON value or at the mode the cell names, `controlPage: "off"` so the probe diffs `on` against `off` against the `off` page's run-to-run band), `SWITCH_GROUPS_WITHOUT_CELL` (each switch group that has no cell and what a cell would need), the lookups `isSwitchCell`, `switchDialOfCell` and `switchCellSetsOff`, and `switchExpectationVerdicts`, the verdict of a cell that declares `expect: "within-band"` (its `on` page may differ from its `off` page by no more than the `off` page's own run-to-run band: FAIL beyond it, NOT RUN when the pages differ and one run left no band), all pure.
 * @status ACTIVE
 *
 * THESE CELLS MEASURE. Whether ON changed the picture is the pixel difference
 * of `on` against `off` per renderer (`lib/metrics/landing-variant-control.mjs`,
 * receipt `variantControl`), with no pass or fail on its size; the verdicts
 * that can fail are the instrument's (`lib/landing-switch-pairs.mjs`) and, for
 * a cell that declares what its pair must do, the expectation's below. The
 * repeat floor is the `off` page's run 0 against its later runs, so a run of
 * switch cells is taken with `--runs 2` or more; with one run the band reads
 * null and the difference is still reported. (The `--runs` default stays the
 * identity cells' alone.)
 *
 * A CELL THAT MUST NOT MOVE. A cell staged where its switch has nothing to
 * act on declares `expect: "within-band"`: its `on` page must equal its `off`
 * page, or differ from it by no more pixels than the `off` page differs from
 * itself between runs. {@link switchExpectationVerdicts} reads that from the
 * `variantControl` comparison: FAIL beyond the band, PASS inside it or at 0
 * changed pixels, and NOT RUN, never PASS, when the pages differ and one run
 * left no band to read them against. A cell without the field has no such
 * verdict.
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
 * The opt-in switches of the second contributor's tree: the default globe for
 * the frame upload ring, the single frame submit and the sky table re-bake
 * pacing (each a scheduling switch: a pinned clock and a still camera give no
 * reason for a pixel to move, so the cell proves the read-back and the
 * instrument); the Bahamas photic dive (the FFT ocean over the global water
 * mask on a shallow bank, the one such rig near a coast) for the globe's own
 * hydrography clipmap; the open-ocean FFT patch for the ocean's sky and cloud
 * reflection probe and its spectrum re-bake throttle (the last a scheduling
 * switch); the Kauai
 * reef coast, whose water-mask ocean draws waves on WebGL, for flow advection
 * (the WebGL tile shader takes HYDRO_FLOW_ADVECTION only there); the fog rig
 * for the fog's lean temporal resolve; the noon cumulus underside for the
 * cloud density clipmap, its shadow twin (cloud shadows cast) for shadow
 * scheduling, and the weather-map cumulus for synoptic evolution; the SSR
 * tower for the SSR temporal denoise; and a Draco-compressed truck with a
 * label over it (rig draco-truck-label-pinned, the one rig these cells add:
 * no other rig loads a Draco model or builds a label) for the two Draco loader
 * switches and the settled collection scans (scheduling switches, except the
 * worker dequantize on WebGPU, whose float attributes are close to but not
 * bit-identical with the quantized path).
 *
 * The shadow switches: the milk truck on the bare ellipsoid under a low
 * morning sun, its shadow in the WebGPU far cascade. The shadow map's pair
 * runs on csm-truck-cascade3-pinned, which asks for cascaded shadow maps, so
 * its on page draws the cascades on WebGPU and the shadow map on WebGL; the
 * cascades' pair runs on shadow-truck-cascade3-pinned, whose shadow map is
 * on, so its off page draws the single shadow map.
 *
 * MORE THAN ONE CELL A GROUP. A group's first cell is `E-SW-<group>`; a
 * further cell of the same switch is `E-SW-<group>-<what differs>`, on another
 * rig or with another ON value.
 *
 * The moonlight: the night cloud underside at three clocks with the Sun
 * 18 degrees or more below the horizon and the Moon 20 or more above it, lit
 * 99.8 %, 52.6 % and 14.6 % (`E-SW-moonlight`, `-half`, `-crescent`), and the
 * night rig itself, whose Moon is 5.9 degrees below the horizon, where on and
 * off must draw the same (`-moonless`, the one cell with
 * `expect: "within-band"`: a Moon below the local horizon lights no cloud, so
 * a pair that moves there fails the run). Under the engine's phase law
 * (`Scene/MoonPhaseBrightness.ts`) the half and crescent Moons give about
 * 11 % and 1.3 % of the full cell's light, so those two cells are read
 * against `E-SW-moonlight`, and a crescent pair near 0 changed pixels is the
 * law, not a dead dial. These four set the switch on both
 * pages (`explicitOff`), so the pair is the same whichever way the engine's
 * default stands. The shorebreak ribbons: the FFT ocean off Kauai's north
 * shore from 12 m and from 110 m, under the ribbons' 140 m ceiling. The river
 * flow raster: the St. Lawrence from 1,500 m with the river mask and flow
 * advection on in the rig. The cloud wind-tensor overlay: the weather-map deck
 * from 2,600 km with one deck, a cell per mode 1 to 4, each against the same
 * off page (mode 0).
 *
 * @module Tools/visual-regression/lib/landing-switch-cells
 */

import { SWITCH_DIALS } from "./landing-switch-dials.mjs";

/** What a switch cell may say its pair must do. */
export const SWITCH_EXPECT = Object.freeze({ WITHIN_BAND: "within-band" });

/**
 * One switch cell: `off` carries no dial, `on` the dial at its ON value. A
 * dial name missing from {@link SWITCH_DIALS} gives a cell with no group, no
 * renderers and an empty `on` page rather than failing the module's import,
 * so the pairs spec can name the cell whose dial is gone.
 *
 * `explicitOff` makes the `off` page carry the dial at its `off` value, so
 * both pages set the switch and read it back (a pair that holds whichever way
 * the engine's default stands). `on` names the value the `on` page sets when
 * it is not the dial row's own (a mode of a numbered switch). `expect` (a
 * {@link SWITCH_EXPECT} value) is what the pair must do; a cell built without
 * it has no such field.
 *
 * @param {string} dial A {@link SWITCH_DIALS} name.
 * @param {string} rig The rig id.
 * @param {{explicitOff?: boolean, on?: unknown, expect?: string}} [options]
 * @returns {Readonly<object>}
 */
function switchCell(dial, rig, options = {}) {
  const spec = Object.hasOwn(SWITCH_DIALS, dial) ? SWITCH_DIALS[dial] : null;
  const on = spec && Object.hasOwn(options, "on") ? options.on : spec?.on;
  return Object.freeze({
    rig,
    kind: "capture",
    waitPipelines: true,
    controlPage: "off",
    ...(options.expect === undefined ? {} : { expect: options.expect }),
    switchGroup: spec ? spec.group : null,
    switchDial: dial,
    renderers: spec ? spec.renderers : Object.freeze([]),
    variants: Object.freeze({
      off: Object.freeze(
        spec && options.explicitOff === true ? { [dial]: spec.off } : {},
      ),
      on: Object.freeze(spec ? { [dial]: on } : {}),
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
  "E-SW-frame-upload-ring": switchCell(
    "switchFrameUploadRing",
    "default-3d-pinned",
  ),
  "E-SW-single-frame-submit": switchCell(
    "switchSingleFrameSubmit",
    "default-3d-pinned",
  ),
  "E-SW-auto-hydro-clipmap": switchCell(
    "switchAutoHydroClipmap",
    "water-bookmark-bahamas-photic-dive",
  ),
  "E-SW-flow-advection": switchCell(
    "switchFlowAdvection",
    "water-bookmark-kauai-reef",
  ),
  "E-SW-sky-rebake-pacing": switchCell(
    "switchSkyLutRebakePacing",
    "default-3d-pinned",
  ),
  "E-SW-fog-lean-resolve": switchCell(
    "switchFogLeanTemporalResolve",
    "cloud-shadows-parity-fog",
  ),
  "E-SW-cloud-toroidal-clipmap": switchCell(
    "switchCloudToroidalClipmap",
    "cloud-underside-noon-cov055",
  ),
  "E-SW-cloud-shadow-scheduling": switchCell(
    "switchCloudShadowScheduling",
    "cloud-shadow-noon-cov055",
  ),
  "E-SW-cloud-synoptic-evolution": switchCell(
    "switchCloudSynopticEvolution",
    "cloud-wx-workers",
  ),
  "E-SW-ocean-sky-probe": switchCell(
    "switchOceanSkyCloudProbe",
    "ocean-fft-patch-rebase",
  ),
  "E-SW-ocean-rebake-throttle": switchCell(
    "switchOceanSpectrumRebakeThrottle",
    "ocean-fft-patch-rebase",
  ),
  "E-SW-ssr-denoise": switchCell(
    "switchSSRTemporalDenoise",
    "ssr-model-over-plane",
  ),
  "E-SW-draco-wait-for-decoder": switchCell(
    "switchDracoWaitForFreeDecoder",
    "draco-truck-label-pinned",
  ),
  "E-SW-draco-dequantize-in-worker": switchCell(
    "switchDracoDequantizeInWorker",
    "draco-truck-label-pinned",
  ),
  "E-SW-skip-settled-scans": switchCell(
    "switchSkipSettledScans",
    "draco-truck-label-pinned",
  ),
  "E-SW-shadow-map": switchCell("switchShadowMap", "csm-truck-cascade3-pinned"),
  "E-SW-csm": switchCell(
    "switchCascadedShadowMaps",
    "shadow-truck-cascade3-pinned",
  ),
  "E-SW-moonlight": switchCell(
    "switchMoonlight",
    "cloud-underside-moonlit-full-cov055",
    { explicitOff: true },
  ),
  "E-SW-moonlight-half": switchCell(
    "switchMoonlight",
    "cloud-underside-moonlit-half-cov055",
    { explicitOff: true },
  ),
  "E-SW-moonlight-crescent": switchCell(
    "switchMoonlight",
    "cloud-underside-moonlit-crescent-cov055",
    { explicitOff: true },
  ),
  "E-SW-moonlight-moonless": switchCell(
    "switchMoonlight",
    "cloud-underside-night-cov055",
    { explicitOff: true, expect: SWITCH_EXPECT.WITHIN_BAND },
  ),
  "E-SW-shorebreak-ribbons": switchCell(
    "switchShorebreakRibbons",
    "shorebreak-kauai-beach-ground",
  ),
  "E-SW-shorebreak-ribbons-low-flight": switchCell(
    "switchShorebreakRibbons",
    "shorebreak-kauai-beach-low-flight",
  ),
  "E-SW-river-flow-raster": switchCell(
    "switchRiverFlowRaster",
    "river-flow-raster-st-lawrence",
  ),
  "E-SW-cloud-debug-wind-tensor": switchCell(
    "switchCloudDebugWindTensor",
    "cloud-wind-tensor-orbit-wx",
  ),
  "E-SW-cloud-debug-wind-tensor-mode2": switchCell(
    "switchCloudDebugWindTensor",
    "cloud-wind-tensor-orbit-wx",
    { on: 2 },
  ),
  "E-SW-cloud-debug-wind-tensor-mode3": switchCell(
    "switchCloudDebugWindTensor",
    "cloud-wind-tensor-orbit-wx",
    { on: 3 },
  ),
  "E-SW-cloud-debug-wind-tensor-mode4": switchCell(
    "switchCloudDebugWindTensor",
    "cloud-wind-tensor-orbit-wx",
    { on: 4 },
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
  "compute-mips":
    "a construction-time context-option dial (the kit has none): computeMipGeneration is read once when the context acquires its device and enables compute mips for that device (WebGPUContext.ts enableComputeMipGeneration in _initialize), so a dial set after construction would read back applied while the device-level switch the imagery files read stays off",
  "batched-imagery-uploads":
    "a construction-time context-option dial (the kit has none): batchedImageryUploads decides, when the context registers its feature renderers, whether the Mercator upload and reprojection hooks exist (WebGPUFeatureRenderers.ts), so a dial set after construction would read back applied with the hooks missing",
  "frustum-slice-pruning":
    "an engine object a page can reach that exists only with the switch (a witness): pruneFrustumSliceWork is read from the context options each frame, but no context or scene property marks it, so a witness-less dial would read back applied on a tree without it; otherwise a construction-time context-option dial",
  "globe-depth-copy-pruning":
    "a rig whose two pages both carry pruneFrustumSliceWork (pruneUnreadGlobeDepthCopy acts only with it) and a witness for the context option, as frustum-slice-pruning",
  "cloud-visibility-depth":
    "a witness for the context option retainCloudVisibilityDepth (read each frame from the context options; no context or scene property marks it), as frustum-slice-pruning",
  "canonical-visibility-depth":
    "a rig whose two pages both carry retainCloudVisibilityDepth and that has volumetric fog, ground fog or aerial perspective on with no clouds, and a witness for the context option",
  "model-effects-sharing":
    "a witness for the context option sharedModelEffectsBindGroup (read from the context options by the model frame setup; no context or scene property marks it), as frustum-slice-pruning",
  "featureless-model-fast-path":
    "a witness for the context option featurelessModelFastPath (read from the context options when a tileset primitive prepares its feature IDs; no context or scene property marks it), as frustum-slice-pruning",
  "model-light-block-reuse":
    "a witness for the context option reuseRepeatedModelLightBlocks (read from the context options when a model light block is staged; no context or scene property marks it), as frustum-slice-pruning",
  "model-edge-log-depth":
    "a rig with a model that draws edge lines (none in the registry stages one) and a witness for the context option modelEdgeLogDepth",
  "sky-hillaire-lut":
    "a rig with skyAtmosphere.useScatteringLut and multipleScattering on (hillaireLut is read only with both); no registered rig sets them",
  "fog-cloud-god-rays":
    "a rig with volumetric fog and volumetric clouds both on (cloudGodRays is read only while clouds are enabled); the one fog rig, cloud-shadows-parity-fog, has enableVolumetric false",
  "env-map-sun-pacing":
    "a path to a model's or tileset's DynamicEnvironmentMapManager (a dial path runs through named properties and cannot reach a primitive inside scene.primitives) and a moving sun (pacing acts only on sun moves under about 10 degrees; the rigs pin the clock)",
  "resize-on-observer":
    "a construction-time Viewer option dial (the kit has none): CesiumWidget copies resizeOnObserver once when it is built and makes the ResizeObserver then",
  "tileset-processing-budget":
    "a numeric dial (switch dials take booleans) on the tileset, which a dial path cannot reach inside scene.primitives; the tileset subject dial does not pass processingTimeBudget to fromUrl",
  "delighter-throttle":
    "a photogrammetry tileset in the repository (none) with delightPhotogrammetry on, as delighter-retain",
  "cloud-checkerboard":
    "a rig whose clouds march at half resolution with the temporal resolve on (cloudCheckerboardMarch acts only then); no registered rig is known to, and the interactive tier that does is a string value (cloud-interactive-tier)",
  "cloud-interactive-tier":
    'a string-valued dial (switch dials take booleans): cloudVolumetricQuality "interactive" against "auto"',
  "storm-look":
    "a page property that holds it: stormLook is an undeclared key of the weather config (no CesiumWeatherConfig declaration, no tuning field), read by the WebGPU weather renderer from the config it is handed",
  "ssr-half-resolution":
    "a rig with SSR and ssrTemporalDenoise on in both pages (ssrHalfResolution is read only with the denoise)",
  "ssr-fresnel-power":
    "no switch: a number whose default (5.0) is the constant it replaced",
  "vegetation-global-streaming":
    "a VegetationScatterCollection: globalStreaming is a constructor option of a collection that no engine code and no rig constructs",
  "viirs-night-cities":
    "a scene-config dial: scene.nightCityLights is an object the page assigns (not declared on the scene), and a switch dial sets a declared property",
  aurora:
    "a scene-config dial and a witness: scene.aurora is an object the page assigns (not declared on the scene; WebGPUAuroraRenderer reads its enabled, activity and surfaceBounceScale keys each frame), so a read-back says only what the page's own object holds, on a tree with no aurora renderer or none that reads surfaceBounceScale as on one that does; and rigs with a page (the three aurora rigs have page null, which the landing stage does not stage)",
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
  const onPage = cell.variants?.on ?? {};
  return {
    name: cell.switchDial,
    // The value the cell's own `on` page sets (a numbered switch's mode).
    on: Object.hasOwn(onPage, cell.switchDial)
      ? onPage[cell.switchDial]
      : spec.on,
    off: spec.off,
    group: spec.group,
  };
}

/**
 * Whether a switch cell's `off` page sets the switch's `off` value itself
 * rather than leaving the engine's default. Pure.
 *
 * @param {object|null|undefined} cell
 * @returns {boolean}
 */
export function switchCellSetsOff(cell) {
  return (
    isSwitchCell(cell) &&
    Object.hasOwn(cell.variants?.off ?? {}, cell.switchDial)
  );
}

/**
 * The verdicts of the switch cells that declare `expect: "within-band"`: one
 * per comparison of such a cell's `on` page with its `off` page of the same
 * renderer and run. PASS when the two captures are equal, or differ by no more
 * pixels than the `off` page's run 0 differs from its later runs; FAIL when
 * they differ by more; NOT RUN when the comparison was not made, and when the
 * captures differ and the cell was taken with one run, so there is no band to
 * read the difference against. Every other comparison is passed over. Pure.
 *
 * @param {object[]} entries The `variantControl` comparisons of a run
 *   (`variantControlComparisons` of `lib/metrics/landing-variant-control.mjs`).
 * @param {Readonly<object>} [cells] The cell table read; {@link SWITCH_CELLS}.
 * @returns {Array<{id: string, pass: boolean, notRun?: boolean,
 *   reason?: string, changedPx?: number, bandPx?: number|null}>}
 */
export function switchExpectationVerdicts(entries, cells = SWITCH_CELLS) {
  const verdicts = [];
  for (const entry of entries ?? []) {
    const cell = Object.hasOwn(cells, entry?.cell) ? cells[entry.cell] : null;
    if (
      !isSwitchCell(cell) ||
      cell.expect !== SWITCH_EXPECT.WITHIN_BAND ||
      entry.page !== "on" ||
      entry.control !== cell.controlPage
    ) {
      continue;
    }
    const id = `${entry.cell}:${entry.renderer}:run${entry.run}:switch-within-band`;
    if (entry.measured !== true || !Number.isFinite(entry.changedPx)) {
      verdicts.push({
        id,
        pass: false,
        notRun: true,
        reason: `NOT RUN: ${entry.reason ?? "the on page was not compared with the off page pixel by pixel"}`,
      });
      continue;
    }
    const band = Number.isFinite(entry.band?.changedPx)
      ? entry.band.changedPx
      : null;
    const figures = {
      changedPx: entry.changedPx,
      bandPx: band,
      bandRuns: entry.band?.runs ?? null,
    };
    if (entry.changedPx === 0) {
      verdicts.push({ id, pass: true, ...figures });
      continue;
    }
    if (band === null) {
      verdicts.push({
        id,
        pass: false,
        notRun: true,
        reason: `NOT RUN: the on page differs from the off page by ${entry.changedPx} px and one run leaves no band to read that against; take the cell with --runs 2 or more`,
        ...figures,
      });
      continue;
    }
    if (entry.changedPx > band) {
      verdicts.push({
        id,
        pass: false,
        reason: `the on page differs from the off page by ${entry.changedPx} px, more than the ${band} px the off page differs from itself between runs ${figures.bandRuns?.join(" and ") ?? "?"}: the switch drew where this cell says it has nothing to act on`,
        ...figures,
      });
      continue;
    }
    verdicts.push({ id, pass: true, ...figures });
  }
  return verdicts;
}
