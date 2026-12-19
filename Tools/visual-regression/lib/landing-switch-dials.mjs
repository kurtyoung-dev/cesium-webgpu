/**
 * The landing stage's switch dials: one dial per engine switch that a page can
 * turn from its default to its other value, applied at the moment the switch
 * is read and read back from the engine.
 * @purpose Dial piece for the landing stage (through lib/landing-stage-extensions.mjs) and the probe: `SWITCH_DIALS` (the dial name, the switch group it belongs to, the phase it is applied in, the engine property path from the scene or the Cesium namespace, an optional setter method, its ON and default values and the renderers it concerns), the Node-side check `switchDialViolations`, `switchDialPayload`, the init source that applies a `before-first-frame` dial the moment the page assigns `window.viewer` (after the Viewer is built, before its first frame), the page functions that apply an `after-stage` dial and read every dial back (`pageApplySwitchDials`) and that read a group's switch without setting it (`pageReadSwitchDials`), and the Node wrappers `installSwitchDialScript`, `applySwitchDials` and `readSwitchState`.
 * @status ACTIVE
 *
 * READ BACK FROM THE ENGINE. Every row's `observed` is the value the engine
 * property holds when the row is written, never the value the dial asked for:
 * `applied` is true only when the property exists and reads back equal to the
 * request. A tree without the property reads `present: false`,
 * `applied: false` and the reason, and the stage then makes the page NOT RUN.
 *
 * TWO PHASES. An `after-stage` dial is set after the stage's own dials (the
 * ocean primitive of `waterOceanEnabled` exists by then) and before the
 * subjects and the pending-pipeline wait render any frame. A
 * `before-first-frame` dial is set by an init script that holds
 * `window.viewer` as an accessor: when the page assigns the Viewer, the dial is
 * set before the Viewer's render loop draws a frame. A dial that names the
 * Cesium namespace uses the namespace the init script started importing at
 * document start; when that import has not finished by then, the script turns
 * the Viewer's default render loop off (the stage turns it off anyway) and sets
 * the dial when the import resolves, and the row says so (`heldRenderLoop`).
 * The row records the scene's frame number at that moment.
 *
 * ONE ASSIGNMENT, EVERY ACCESSOR. The init script chains to a `window.viewer`
 * accessor already present (the identity cells' render-loop hold of
 * `lib/landing-init-scripts.mjs`, which chains the same way), so a page with
 * both gets both, whichever script was installed first.
 *
 * THE OFF PAGE CARRIES NO DIAL. A switch cell's `off` page stages its rig
 * exactly as the rig alone; the probe reads the group's switch on it with
 * {@link readSwitchState}, which sets nothing, so the instrument verdict can
 * check that the page held the default. A cell may instead set its `off`
 * value on the `off` page (lib/landing-switch-cells.mjs, `explicitOff`): the
 * dial is then applied and read back on both pages, and the pair does not
 * depend on which way the engine's default stands.
 *
 * A NUMBERED SWITCH. A dial row with `values` takes one of those values in
 * place of a boolean (a mode number); `off` is the engine default among them
 * and `on` the value a cell's `on` page sets unless the cell names another.
 *
 * @module Tools/visual-regression/lib/landing-switch-dials
 */

/** When a dial is applied. */
export const SWITCH_DIAL_PHASES = Object.freeze({
  BEFORE_FIRST_FRAME: "before-first-frame",
  AFTER_STAGE: "after-stage",
});

/** The global the init script keeps its state in (the fake browser's marker). */
export const SWITCH_DIALS_INIT_MARKER = "__landingSwitchDials";

const dial = (fields) =>
  Object.freeze({
    ...fields,
    path: Object.freeze([...fields.path]),
    renderers: Object.freeze([...fields.renderers]),
    ...(fields.witness === undefined
      ? {}
      : { witness: Object.freeze([...fields.witness]) }),
    ...(fields.values === undefined
      ? {}
      : { values: Object.freeze([...fields.values]) }),
  });

/**
 * The switch dials by name. `root` is `scene` (the page's `viewer.scene`) or
 * `cesium` (the Cesium namespace); `path` leads from it to the property;
 * `setter`, when present, is the method on the property's owner that sets it.
 * `on` is the value a switch cell's `on` page sets, `off` the engine default.
 *
 * AN OPTIONS-BAG SWITCH. A context option lives in the options object the
 * context keeps (`context._options`), which holds only the keys the page
 * passed, and the engine reads it as `_options?.<key> === true`. Such a dial
 * carries `absentReadsAs` (the value the engine reads for an absent key, equal
 * to `off`) and `witness`, a path from the same root to a property that exists
 * only in a tree with the switch. The dial is present when the witness is,
 * whether or not the key is; a tree without the witness reads `present: false`
 * and the page is NOT RUN, as for any other dial.
 */
export const SWITCH_DIALS = Object.freeze({
  // Scene.js `useGlobeRenderBundles`, read each frame by the WebGPU opaque
  // globe pass.
  switchGlobeRenderBundles: dial({
    group: "globe-bundles",
    phase: SWITCH_DIAL_PHASES.AFTER_STAGE,
    root: "scene",
    path: ["useGlobeRenderBundles"],
    on: true,
    off: false,
    renderers: ["webgpu"],
  }),
  // WebGPUContext `forceSceneMRT`, read each frame by the attachment demand.
  switchSceneMRT: dial({
    group: "scene-mrt",
    phase: SWITCH_DIAL_PHASES.BEFORE_FIRST_FRAME,
    root: "scene",
    path: ["context", "forceSceneMRT"],
    on: false,
    off: true,
    renderers: ["webgpu"],
  }),
  // WasmLoader `accelerationEnabled`, read by the accelerated paths and handed
  // to each worker task.
  switchWasmAcceleration: dial({
    group: "wasm",
    phase: SWITCH_DIAL_PHASES.BEFORE_FIRST_FRAME,
    root: "cesium",
    path: ["WasmLoader", "accelerationEnabled"],
    on: true,
    off: false,
    renderers: ["webgl", "webgpu"],
  }),
  // The WebGPU scene renderer's OIT switch, set through its setter and read
  // through its getter.
  switchWebGPUOIT: dial({
    group: "webgpu-oit",
    phase: SWITCH_DIAL_PHASES.AFTER_STAGE,
    root: "scene",
    path: ["_alternateSceneRenderer", "webgpuOITEnabled"],
    setter: "setWebGPUOITEnabled",
    on: true,
    off: false,
    renderers: ["webgpu"],
  }),
  // OceanSurfacePrimitive `underwaterGodRays` on the globe ocean's primitive,
  // read on each ocean update.
  switchUnderwaterGodRays: dial({
    group: "water-godrays",
    phase: SWITCH_DIAL_PHASES.AFTER_STAGE,
    root: "scene",
    path: ["globe", "water", "ocean", "primitive", "underwaterGodRays"],
    on: true,
    off: false,
    renderers: ["webgpu"],
  }),
  // Globe `enableOceanShoreDetail`, copied to the tile provider each frame.
  switchOceanShoreDetail: dial({
    group: "webgl-ocean",
    phase: SWITCH_DIAL_PHASES.AFTER_STAGE,
    root: "scene",
    path: ["globe", "enableOceanShoreDetail"],
    on: true,
    off: false,
    renderers: ["webgl"],
  }),
  // Globe `enableMaterialLighting`, copied to the tile provider each frame and
  // read by the WebGPU globe material; WebGL ignores it.
  switchGlobeMaterialLighting: dial({
    group: "globe-material-lighting",
    phase: SWITCH_DIAL_PHASES.AFTER_STAGE,
    root: "scene",
    path: ["globe", "enableMaterialLighting"],
    on: true,
    off: false,
    renderers: ["webgpu"],
  }),
  // WebGPU context option `frameUploadRing`, read from the context's options
  // when each frame begins (the ring is made at the first frame that reads
  // it ON); the ring field is the witness.
  switchFrameUploadRing: dial({
    group: "frame-upload-ring",
    phase: SWITCH_DIAL_PHASES.BEFORE_FIRST_FRAME,
    root: "scene",
    path: ["context", "_options", "frameUploadRing"],
    witness: ["context", "_frameUploadRing"],
    absentReadsAs: false,
    on: true,
    off: false,
    renderers: ["webgpu"],
  }),
  // WebGPU context option `singleFrameSubmit`, read from the context's options
  // at each frame's submit and by the pre-frame queue; that queue's method is
  // the witness.
  switchSingleFrameSubmit: dial({
    group: "single-frame-submit",
    phase: SWITCH_DIAL_PHASES.BEFORE_FIRST_FRAME,
    root: "scene",
    path: ["context", "_options", "singleFrameSubmit"],
    witness: ["context", "enqueuePreFrameCommandBuffer"],
    absentReadsAs: false,
    on: true,
    off: false,
    renderers: ["webgpu"],
  }),
  // Globe `autoHydroClipmap`, read each frame by the globe while the FFT
  // ocean is on.
  switchAutoHydroClipmap: dial({
    group: "auto-hydro-clipmap",
    phase: SWITCH_DIAL_PHASES.AFTER_STAGE,
    root: "scene",
    path: ["globe", "autoHydroClipmap"],
    on: true,
    off: false,
    renderers: ["webgpu"],
  }),
  // Globe `flowAdvectionEnabled`: the setter makes the flow clipmap, and the
  // globe copies the switch to the tile provider each frame, where the WebGL
  // tile shader takes HYDRO_FLOW_ADVECTION and WebGPU binds the flow buffer.
  switchFlowAdvection: dial({
    group: "flow-advection",
    phase: SWITCH_DIAL_PHASES.AFTER_STAGE,
    root: "scene",
    path: ["globe", "flowAdvectionEnabled"],
    on: true,
    off: false,
    renderers: ["webgl", "webgpu"],
  }),
  // SkyAtmosphere `lutRebakePacing`, read each frame by the WebGPU sky table
  // bake.
  switchSkyLutRebakePacing: dial({
    group: "sky-rebake-pacing",
    phase: SWITCH_DIAL_PHASES.AFTER_STAGE,
    root: "scene",
    path: ["skyAtmosphere", "lutRebakePacing"],
    on: true,
    off: false,
    renderers: ["webgpu"],
  }),
  // The globe fog block's `leanTemporalResolve`, read each frame by the
  // WebGPU volumetric-fog update through frameState.atmosphericConditions.
  switchFogLeanTemporalResolve: dial({
    group: "fog-lean-resolve",
    phase: SWITCH_DIAL_PHASES.AFTER_STAGE,
    root: "scene",
    path: [
      "globe",
      "atmosphericConditions",
      "volumetricFog",
      "leanTemporalResolve",
    ],
    on: true,
    off: false,
    renderers: ["webgpu"],
  }),
  // The default cloud collection's experimental dials, flattened into the
  // volumetric configuration the collection resolves each frame.
  switchCloudToroidalClipmap: dial({
    group: "cloud-toroidal-clipmap",
    phase: SWITCH_DIAL_PHASES.AFTER_STAGE,
    root: "scene",
    path: [
      "globe",
      "defaultCloudCollection",
      "volumetric",
      "experimental",
      "cloudToroidalClipmap",
    ],
    on: true,
    off: false,
    renderers: ["webgpu"],
  }),
  switchCloudShadowScheduling: dial({
    group: "cloud-shadow-scheduling",
    phase: SWITCH_DIAL_PHASES.AFTER_STAGE,
    root: "scene",
    path: [
      "globe",
      "defaultCloudCollection",
      "volumetric",
      "experimental",
      "cloudShadowScheduling",
    ],
    on: true,
    off: false,
    renderers: ["webgpu"],
  }),
  switchCloudSynopticEvolution: dial({
    group: "cloud-synoptic-evolution",
    phase: SWITCH_DIAL_PHASES.AFTER_STAGE,
    root: "scene",
    path: [
      "globe",
      "defaultCloudCollection",
      "volumetric",
      "experimental",
      "cloudSynopticEvolution",
    ],
    on: true,
    off: false,
    renderers: ["webgpu"],
  }),
  // GlobeWaterOcean `skyCloudReflectionProbe`, forwarded to the ocean
  // primitive and read on each ocean update.
  switchOceanSkyCloudProbe: dial({
    group: "ocean-sky-probe",
    phase: SWITCH_DIAL_PHASES.AFTER_STAGE,
    root: "scene",
    path: ["globe", "water", "ocean", "skyCloudReflectionProbe"],
    on: true,
    off: false,
    renderers: ["webgpu"],
  }),
  // OceanSurfacePrimitive `throttleSpectrumRebake` on the globe ocean's
  // primitive, read on each ocean update.
  switchOceanSpectrumRebakeThrottle: dial({
    group: "ocean-rebake-throttle",
    phase: SWITCH_DIAL_PHASES.AFTER_STAGE,
    root: "scene",
    path: ["globe", "water", "ocean", "primitive", "throttleSpectrumRebake"],
    on: true,
    off: false,
    renderers: ["webgpu"],
  }),
  // DracoLoader `waitForFreeDecoder`, read when a Draco primitive offers its
  // decode, each frame until it is scheduled.
  switchDracoWaitForFreeDecoder: dial({
    group: "draco-wait-for-decoder",
    phase: SWITCH_DIAL_PHASES.BEFORE_FIRST_FRAME,
    root: "cesium",
    path: ["DracoLoader", "waitForFreeDecoder"],
    on: true,
    off: false,
    renderers: ["webgl", "webgpu"],
  }),
  // DracoLoader `dequantizeInWorker`, read when a Draco primitive is decoded
  // on a context that keeps vertex arrays on the CPU (WebGPU).
  switchDracoDequantizeInWorker: dial({
    group: "draco-dequantize-in-worker",
    phase: SWITCH_DIAL_PHASES.BEFORE_FIRST_FRAME,
    root: "cesium",
    path: ["DracoLoader", "dequantizeInWorker"],
    on: true,
    off: false,
    renderers: ["webgpu"],
  }),
  // Scene `skipSettledCollectionScans`, copied to the frame state each frame
  // and read by billboard (label) and point collections on update.
  switchSkipSettledScans: dial({
    group: "skip-settled-scans",
    phase: SWITCH_DIAL_PHASES.AFTER_STAGE,
    root: "scene",
    path: ["skipSettledCollectionScans"],
    on: true,
    off: false,
    renderers: ["webgl", "webgpu"],
  }),
  // Scene `ssrTemporalDenoise`, read each frame by the WebGPU SSR effect.
  switchSSRTemporalDenoise: dial({
    group: "ssr-denoise",
    phase: SWITCH_DIAL_PHASES.AFTER_STAGE,
    root: "scene",
    path: ["ssrTemporalDenoise"],
    on: true,
    off: false,
    renderers: ["webgpu"],
  }),
  // The scene's shadow map, `scene.shadowMap.enabled` (what Viewer#shadows
  // sets), read each frame when the scene gathers its shadow maps.
  switchShadowMap: dial({
    group: "shadow-map",
    phase: SWITCH_DIAL_PHASES.AFTER_STAGE,
    root: "scene",
    path: ["shadowMap", "enabled"],
    on: true,
    off: false,
    renderers: ["webgl", "webgpu"],
  }),
  // Scene `useCascadedShadowMaps`, read each frame by the WebGPU shadow pass;
  // the first frame with it and the shadow map on creates the cascade
  // renderer, reading the resolution and soft-shadow options then, after
  // every dial of the stage is set.
  switchCascadedShadowMaps: dial({
    group: "csm",
    phase: SWITCH_DIAL_PHASES.AFTER_STAGE,
    root: "scene",
    path: ["useCascadedShadowMaps"],
    on: true,
    off: false,
    renderers: ["webgpu"],
  }),
  // The lighting block's `enableMoonLight`, read each frame by the WebGPU
  // lunar lighting: incident moonlight on volumetric clouds, on the
  // scattering-table sky and in the ocean's sky probe. `off` is the pair's
  // control value, which is not the engine's default on every tree, so this
  // dial's cells set it on both pages.
  switchMoonlight: dial({
    group: "moonlight",
    phase: SWITCH_DIAL_PHASES.AFTER_STAGE,
    root: "scene",
    path: ["globe", "atmosphericConditions", "lighting", "enableMoonLight"],
    on: true,
    off: false,
    renderers: ["webgpu"],
  }),
  // GlobeWaterOcean `enableShorebreakRibbons`, forwarded to the ocean
  // primitive, which draws the ribbons while the FFT ocean is on.
  switchShorebreakRibbons: dial({
    group: "shorebreak-ribbons",
    phase: SWITCH_DIAL_PHASES.AFTER_STAGE,
    root: "scene",
    path: ["globe", "water", "ocean", "enableShorebreakRibbons"],
    on: true,
    off: false,
    renderers: ["webgpu"],
  }),
  // Globe `enableRiverFlowRaster`, forwarded to the flow clipmap, which
  // rasterizes river flow in its inner ring while flow advection is on.
  switchRiverFlowRaster: dial({
    group: "river-flow-raster",
    phase: SWITCH_DIAL_PHASES.AFTER_STAGE,
    root: "scene",
    path: ["globe", "enableRiverFlowRaster"],
    on: true,
    off: false,
    renderers: ["webgpu"],
  }),
  // The default cloud collection's experimental `cloudDebugWindTensor`, a mode
  // number the WebGPU cloud frame uniforms carry: 0 off, 1 the composite over
  // the clouds, 2 the 850 hPa wind, 3 the vertical wind, 4 the 250 hPa jet and
  // shear.
  switchCloudDebugWindTensor: dial({
    group: "cloud-debug-wind-tensor",
    phase: SWITCH_DIAL_PHASES.AFTER_STAGE,
    root: "scene",
    path: [
      "globe",
      "defaultCloudCollection",
      "volumetric",
      "experimental",
      "cloudDebugWindTensor",
    ],
    values: [0, 1, 2, 3, 4],
    on: 1,
    off: 0,
    renderers: ["webgpu"],
  }),
});

/** The dial names, in table order. */
export const SWITCH_DIAL_NAMES = Object.freeze(Object.keys(SWITCH_DIALS));

/** The page functions of this piece, by name (the fake browser runs them). */
export const SWITCH_DIAL_PAGE_FUNCTIONS = Object.freeze([
  "pageApplySwitchDials",
  "pageReadSwitchDials",
]);

/**
 * What is wrong with a rig's switch dials. Pure.
 *
 * @param {Record<string, unknown>} dials The rig's switch dials.
 * @returns {string[]}
 */
export function switchDialViolations(dials) {
  const out = [];
  for (const [name, value] of Object.entries(dials ?? {})) {
    if (!Object.hasOwn(SWITCH_DIALS, name)) {
      out.push(`${name} is not a switch dial`);
    } else if (SWITCH_DIALS[name].values !== undefined) {
      if (!SWITCH_DIALS[name].values.includes(value)) {
        out.push(
          `${name}=${JSON.stringify(value)} (this switch dial takes one of ${JSON.stringify(SWITCH_DIALS[name].values)})`,
        );
      }
    } else if (typeof value !== "boolean") {
      out.push(
        `${name}=${JSON.stringify(value)} (a switch dial takes a boolean)`,
      );
    }
  }
  return out;
}

/** One dial's JSON-safe page record. */
function pageDial(name, value) {
  const spec = SWITCH_DIALS[name];
  return {
    name,
    phase: spec.phase,
    root: spec.root,
    path: [...spec.path],
    ...(spec.setter === undefined ? {} : { setter: spec.setter }),
    ...(spec.witness === undefined ? {} : { witness: [...spec.witness] }),
    ...(spec.absentReadsAs === undefined
      ? {}
      : { absentReadsAs: spec.absentReadsAs }),
    value,
  };
}

/**
 * The JSON-safe payload of a rig's switch dials, in table order. Pure; call
 * only after {@link switchDialViolations} is empty.
 *
 * @param {Record<string, boolean>} dials
 * @returns {Array<{name: string, phase: string, root: string, path: string[],
 *   setter?: string, value: boolean}>}
 */
export function switchDialPayload(dials) {
  return SWITCH_DIAL_NAMES.filter((name) =>
    Object.hasOwn(dials ?? {}, name),
  ).map((name) => pageDial(name, dials[name]));
}

/** The switch dials of a rig, by name. Pure. */
export function switchDialsOfRig(rig) {
  return Object.fromEntries(
    Object.entries(rig?.dials ?? {}).filter(([name]) =>
      Object.hasOwn(SWITCH_DIALS, name),
    ),
  );
}

/**
 * PAGE SIDE (init script). Hold `window.viewer` as an accessor and set each
 * `before-first-frame` dial when the page assigns the Viewer. Self-contained;
 * the argument arrives through the source.
 *
 * @param {{moduleUrl: string, dials: object[]}} arg
 */
export function installSwitchDialsInit(arg) {
  const w = /** @type {any} */ (globalThis);
  const state = w.__landingSwitchDials || (w.__landingSwitchDials = {});
  if (state.installed === true) {
    return;
  }
  state.installed = true;
  state.records = state.records || {};
  state.namespace = state.namespace || null;
  state.pending = null;
  const needsNamespace = arg.dials.some((d) => d.root === "cesium");
  if (needsNamespace && !state.namespace) {
    try {
      Promise.resolve(import(arg.moduleUrl)).then(
        (ns) => {
          state.namespace = state.namespace || ns;
        },
        (error) => {
          state.importError = String(
            error && error.message ? error.message : error,
          );
        },
      );
    } catch (error) {
      state.importError = String(
        error && error.message ? error.message : error,
      );
    }
  }
  const apply = (viewer, ns, held) => {
    const scene = viewer && viewer.scene;
    const frameState = scene && scene.frameState;
    const frameNumber =
      frameState && typeof frameState.frameNumber === "number"
        ? frameState.frameNumber
        : null;
    for (const d of arg.dials) {
      let owner = d.root === "cesium" ? ns : scene;
      let missing = owner ? null : `${d.root} is not available`;
      const leaf = d.path[d.path.length - 1];
      for (const step of d.path.slice(0, -1)) {
        if (missing) {
          break;
        }
        owner = owner[step];
        if (owner === null || owner === undefined) {
          missing = `${step} is not a property here`;
        }
      }
      if (!missing && d.witness) {
        let at = d.root === "cesium" ? ns : scene;
        for (const step of d.witness.slice(0, -1)) {
          at = at === null || at === undefined ? at : at[step];
        }
        const mark = d.witness[d.witness.length - 1];
        if (at === null || at === undefined || !(mark in Object(at))) {
          missing = `${d.witness.join(".")} is not a property here`;
        }
      }
      if (!missing && !(leaf in owner) && d.absentReadsAs === undefined) {
        missing = `${leaf} is not a property here`;
      }
      if (missing) {
        state.records[d.name] = {
          present: false,
          reason: missing,
          frameNumber,
          heldRenderLoop: held,
        };
        continue;
      }
      let threw = null;
      try {
        if (d.setter) {
          owner[d.setter](d.value);
        } else {
          owner[leaf] = d.value;
        }
      } catch (error) {
        threw = String(error && error.message ? error.message : error);
      }
      state.records[d.name] = {
        present: true,
        setAt: "viewer-assigned",
        frameNumber,
        heldRenderLoop: held,
        ...(threw === null ? {} : { reason: `assignment threw: ${threw}` }),
      };
    }
  };
  // The accessor present before this script (the render-loop hold of
  // lib/landing-init-scripts.mjs, when it was installed first) is chained, so
  // one assignment reaches both; a plain value present is kept.
  const previous = Object.getOwnPropertyDescriptor(w, "viewer");
  const chained = !!previous && (!!previous.get || !!previous.set);
  let held = previous && !chained ? previous.value : undefined;
  Object.defineProperty(w, "viewer", {
    configurable: true,
    enumerable: true,
    get() {
      return chained && previous.get ? previous.get.call(w) : held;
    },
    set(value) {
      if (chained && previous.set) {
        previous.set.call(w, value);
      }
      held = value;
      if (!value || state.assigned === true) {
        return;
      }
      state.assigned = true;
      if (!needsNamespace || state.namespace) {
        apply(value, state.namespace, false);
        return;
      }
      // The namespace is not there yet: no frame until the dials are set.
      value.useDefaultRenderLoop = false;
      state.pending = (async () => {
        try {
          state.namespace = state.namespace || (await import(arg.moduleUrl));
        } catch (error) {
          state.importError = String(
            error && error.message ? error.message : error,
          );
        }
        apply(value, state.namespace, true);
      })();
    },
  });
}

/**
 * The init script for a set of `before-first-frame` dials, as source text.
 *
 * @param {{moduleUrl: string, dials: object[]}} arg
 * @returns {string}
 */
export function switchDialsInitSource(arg) {
  return `(${installSwitchDialsInit.toString()})(${JSON.stringify(arg)});`;
}

/**
 * PAGE SIDE. Apply the `after-stage` dials and read every dial back from the
 * engine; a `before-first-frame` dial is read from what the init script did
 * and from the engine now. Self-contained.
 *
 * @param {{moduleUrl: string, dials: object[]}} arg
 * @returns {Promise<{dials: Record<string, object>}>}
 */
export async function pageApplySwitchDials(arg) {
  const root = /** @type {any} */ (globalThis);
  const state = root.__landingSwitchDials || null;
  if (state && state.pending) {
    await state.pending;
  }
  let ns = state && state.namespace ? state.namespace : null;
  if (!ns && arg.dials.some((d) => d.root === "cesium")) {
    try {
      ns = await import(arg.moduleUrl);
    } catch (error) {
      ns = null;
    }
  }
  const scene = root.viewer && root.viewer.scene;
  const out = {};
  for (const d of arg.dials) {
    let owner = d.root === "cesium" ? ns : scene;
    let missing = owner ? null : `${d.root} is not available`;
    const leaf = d.path[d.path.length - 1];
    for (const step of d.path.slice(0, -1)) {
      if (missing) {
        break;
      }
      owner = owner[step];
      if (owner === null || owner === undefined) {
        missing = `${step} is not a property here`;
      }
    }
    if (!missing && d.witness) {
      let at = d.root === "cesium" ? ns : scene;
      for (const step of d.witness.slice(0, -1)) {
        at = at === null || at === undefined ? at : at[step];
      }
      const mark = d.witness[d.witness.length - 1];
      if (at === null || at === undefined || !(mark in Object(at))) {
        missing = `${d.witness.join(".")} is not a property here`;
      }
    }
    if (!missing && !(leaf in owner) && d.absentReadsAs === undefined) {
      missing = `${leaf} is not a property here`;
    }
    const row = { requested: d.value, phase: d.phase };
    if (missing) {
      out[d.name] = {
        ...row,
        observed: undefined,
        present: false,
        applied: false,
        reason: missing,
      };
      continue;
    }
    let reason = null;
    if (d.phase === "before-first-frame") {
      const record = state && state.records ? state.records[d.name] : undefined;
      if (!record) {
        reason = "the init script did not set it when the Viewer was assigned";
      } else {
        row.setAt = record.setAt || null;
        row.frameNumberAtSet = record.frameNumber;
        row.heldRenderLoop = record.heldRenderLoop === true;
        if (record.reason) {
          reason = record.reason;
        }
      }
    } else {
      try {
        if (d.setter) {
          owner[d.setter](d.value);
        } else {
          owner[leaf] = d.value;
        }
      } catch (error) {
        reason = `assignment threw: ${String(error && error.message ? error.message : error)}`;
      }
    }
    const observed = leaf in owner ? owner[leaf] : d.absentReadsAs;
    const applied = reason === null && Object.is(observed, d.value);
    out[d.name] = { ...row, observed, present: true, applied };
    if (reason !== null) {
      out[d.name].reason = reason;
    } else if (!applied) {
      out[d.name].reason =
        `the engine reads ${JSON.stringify(observed)} after the dial`;
    }
  }
  return { dials: out };
}

/**
 * PAGE SIDE. Read dials' properties from the engine without setting them.
 * Self-contained.
 *
 * @param {{moduleUrl: string, dials: object[]}} arg
 * @returns {Promise<Record<string, {observed: unknown, present: boolean,
 *   reason?: string}>>}
 */
export async function pageReadSwitchDials(arg) {
  const root = /** @type {any} */ (globalThis);
  const state = root.__landingSwitchDials || null;
  let ns = state && state.namespace ? state.namespace : null;
  if (!ns && arg.dials.some((d) => d.root === "cesium")) {
    try {
      ns = await import(arg.moduleUrl);
    } catch (error) {
      ns = null;
    }
  }
  const scene = root.viewer && root.viewer.scene;
  const out = {};
  for (const d of arg.dials) {
    let owner = d.root === "cesium" ? ns : scene;
    let missing = owner ? null : `${d.root} is not available`;
    const leaf = d.path[d.path.length - 1];
    for (const step of d.path.slice(0, -1)) {
      if (missing) {
        break;
      }
      owner = owner[step];
      if (owner === null || owner === undefined) {
        missing = `${step} is not a property here`;
      }
    }
    if (!missing && d.witness) {
      let at = d.root === "cesium" ? ns : scene;
      for (const step of d.witness.slice(0, -1)) {
        at = at === null || at === undefined ? at : at[step];
      }
      const mark = d.witness[d.witness.length - 1];
      if (at === null || at === undefined || !(mark in Object(at))) {
        missing = `${d.witness.join(".")} is not a property here`;
      }
    }
    if (!missing && !(leaf in owner) && d.absentReadsAs === undefined) {
      missing = `${leaf} is not a property here`;
    }
    out[d.name] = missing
      ? { observed: undefined, present: false, reason: missing }
      : {
          observed: leaf in owner ? owner[leaf] : d.absentReadsAs,
          present: true,
        };
  }
  return out;
}

/**
 * NODE SIDE. Install the init script for a rig's `before-first-frame` switch
 * dials, before the page loads. A rig without one installs nothing.
 *
 * @param {{addInitScript: Function}} page
 * @param {object} rig
 * @param {string} moduleUrl Where the page imports the Cesium namespace from.
 * @returns {Promise<boolean>} Whether a script was installed.
 */
export async function installSwitchDialScript(page, rig, moduleUrl) {
  const dials = switchDialPayload(switchDialsOfRig(rig)).filter(
    (d) => d.phase === SWITCH_DIAL_PHASES.BEFORE_FIRST_FRAME,
  );
  if (dials.length === 0) {
    return false;
  }
  await page.addInitScript({
    content: switchDialsInitSource({ moduleUrl, dials }),
  });
  return true;
}

/**
 * NODE SIDE. Apply and read back a payload's switch dials.
 *
 * @param {{evaluate: Function}} page
 * @param {{moduleUrl: string, dials: object[]}} arg
 * @returns {Promise<{dials: Record<string, object>}>}
 */
export async function applySwitchDials(page, arg) {
  return page.evaluate(pageApplySwitchDials, arg);
}

/**
 * NODE SIDE. Read a switch group's dials on a page without setting them.
 *
 * @param {{evaluate: Function}} page
 * @param {{moduleUrl: string, group: string}} arg
 * @returns {Promise<Record<string, object>>}
 */
export async function readSwitchState(page, { moduleUrl, group }) {
  const dials = SWITCH_DIAL_NAMES.filter(
    (name) => SWITCH_DIALS[name].group === group,
  ).map((name) => pageDial(name, SWITCH_DIALS[name].off));
  return page.evaluate(pageReadSwitchDials, { moduleUrl, dials });
}
