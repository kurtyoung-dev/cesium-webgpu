/**
 * The page steps of the cloud lifecycle cells: a recorder installed before the
 * page loads, the teardown of a staged cloud scene, and the read of the
 * spatial proxy's state.
 * @purpose Step piece for the landing cells of lib/landing-cloud-lifecycle-cells.mjs: an init script (the cloud lifecycle recorder, top frame only) that attaches to window.viewer's scene before the clouds are switched on, snapshots the GPU device census then, and records every frame rendered with the managed cloud collection on (whether the cloud march encoded a march pass and dispatched pixels, whether the baked noise was resident, the frame's quality flags as recorded and not judged, the frame number and page time), counting past its row cap; the teardown steps (the collection switched off and frames rendered until the device reports the work done, a second holder made on the pooled device, the viewer destroyed, the device's work awaited, the holder released) with the cloud texture and buffer rows of the census read after each; the read of the cloud cache's spatial root bridge and the cloud statistics; and the Node-side install and read the cell table's `cloudLifecycle` field selects.
 * @status ACTIVE
 *
 * WHAT A PAGE CAN READ, AND WHERE. The cloud renderer keeps its per-frame
 * counters on `context._cloudCache.observability` and zeroes them at the start
 * of every cloud frame attempt. `marchPixels` is set before the frame can
 * still return without drawing (a march pipeline not ready yet), so a frame
 * drew clouds only when it also encoded a march pass: `passCounts` counts each
 * pass encoded this frame, indexed by the renderer's timed pass names, which
 * the bundle does not export but the cloud statistics publish in index order
 * (`getRendererStatistics().volumetricClouds.passes`; the march passes are
 * {@link CLOUD_MARCH_PASS_LABELS}). The baked noise is
 * resident when `_cloudCache.noiseBaked` is true and `_cloudCache.noise` is
 * set, the engine's own residency test. Bit 0 of the counters' `qualityFlags`
 * is the baked-noise flag the march read: the tier asked for baked noise AND
 * the bake is resident, folded into one word. The counters'
 * `requestedQualityFlags` is written from that same word outside a debug
 * realization override, so the page has no reading of the tier's ask apart
 * from it; the flags are recorded on each row and never judged. The spatial
 * proxy's root bridge is `_cloudCache.spatialRootBridge`, built only when a
 * spatial dial is on and the frame may use it; its `modules` are set once the
 * proxy modules loaded for a coherent frame and its `unit` once a unit was
 * built. The cloud statistics (`getRendererStatistics().volumetricClouds`)
 * name no spatial pass, so they are recorded as read and never judged.
 *
 * WHY AN INIT SCRIPT. The first cloud frame happens inside the stage's first
 * render with the clouds on, before any step of the probe could attach a
 * listener after the stage; the recorder attaches as soon as the viewer
 * exists, notes whether the clouds were still off then (a reading taken after
 * they were on is not a cold reading, and the verdicts say so), and takes the
 * census snapshot the teardown compares against at the same moment.
 *
 * RESOURCE ROWS. A cloud resource is a texture or buffer whose label matches
 * one of {@link CLOUD_RESOURCE_LABEL_SPECS}; pipelines have no destroy() and are
 * left out of the counts (lib/gpu-device-census.mjs, PIPELINES).
 *
 * @module Tools/visual-regression/lib/cloud-lifecycle-steps
 */

import { collectGateErrors } from "../../lib/webgpu-error-gate.mjs";
import {
  classifyKeepDeviceOwners,
  pageDestroyViewer,
  pageHoldDevice,
  pageReleaseDeviceHolder,
} from "./device-loss-steps.mjs";
import {
  PIPELINE_ROW_KINDS,
  liveRowsForLabels,
  readGpuDeviceCensus,
} from "./gpu-device-census.mjs";
import { CLOUD_LIFECYCLE_STEPS } from "./landing-cloud-lifecycle-cells.mjs";

/** The owner specs a cloud texture or buffer label matches. */
export const CLOUD_RESOURCE_LABEL_SPECS = Object.freeze([
  "re:[Cc]loud",
  "re:^WeatherMap",
]);

/**
 * Every label the spatial proxy and its formed route give to what they create,
 * each with the engine line that gives it (packages/engine/Source/Renderer/
 * WebGPU/WebGPUCloud<file>). No prefix stands for them: the base gives labels
 * of the same prefixes to cloud resources that are not the proxy's
 * (`Cloud geographic material flow`, `Cloud spatial occupancy`,
 * `Cloud spatial noise bounds`, `Cloud formed-density moments`).
 * `kind` is what the label names: a texture or buffer, a compute or render
 * pipeline, a shader module, a bind group or its layout, or a command encoder
 * or pass. Only textures, buffers and pipelines are census rows.
 */
export const SPATIAL_PROXY_LABELS = Object.freeze(
  [
    [
      "texture",
      "Cloud immutable geographic weather input",
      "SpatialProxyInputs.ts:339",
    ],
    [
      "buffer",
      "Cloud immutable geographic material input",
      "SpatialProxyInputs.ts:381",
    ],
    [
      "buffer",
      "Cloud immutable geographic flow input",
      "SpatialProxyInputs.ts:413",
    ],
    [
      "texture",
      "Cloud geographic optical hierarchy",
      "SpatialProxyResources.ts:123",
    ],
    ["buffer", "Cloud geographic material", "SpatialProxyResources.ts:137"],
    ["buffer", "Cloud geographic region", "SpatialProxyResources.ts:138"],
    ["buffer", "Cloud geographic proxy frame", "SpatialProxyResources.ts:142"],
    [
      "bindGroup",
      "Cloud spatial main/mask inputs",
      "SpatialProxyRootBridge.ts:725",
    ],
    ["buffer", "Cloud geographic view query", "SpatialProxyView.ts:272"],
    ["buffer", "Cloud formed-node regional input", "FormedNodeBanks.ts:127"],
    [
      "computePipeline",
      "Cloud geographic columns",
      "SpatialProxyProgram.ts:273",
    ],
    [
      "computePipeline",
      "Cloud geographic hierarchy",
      "SpatialProxyProgram.ts:292",
    ],
    // The consumer's render pipelines are named `Cloud spatial consumer <source id>:<request>:<main|mask>`.
    [
      "renderPipeline",
      "Cloud spatial consumer ",
      "SpatialProxyPipelines.ts:141",
    ],
    ["shaderModule", "Cloud spatial consumer", "SpatialProxyPipelines.ts:116"],
    ["shaderModule", "Cloud geographic columns", "SpatialProxyProgram.ts:282"],
    [
      "shaderModule",
      "Cloud geographic hierarchy",
      "SpatialProxyProgram.ts:299",
    ],
    [
      "bindGroupLayout",
      "Cloud spatial consumer bindings",
      "SpatialProxyPipelines.ts:99",
    ],
    ["commandEncoder", "Cloud geographic proxy refresh", "SpatialProxy.ts:532"],
    ["computePass", "Cloud spatial proxy columns", "SpatialProxy.ts:580"],
    ["computePass", "Cloud spatial proxy hierarchy", "SpatialProxy.ts:581"],
  ].map(([kind, label, source]) => Object.freeze({ kind, label, source })),
);

/** The owner specs (lib/gpu-device-census.mjs) of the proxy's census rows. */
export const SPATIAL_PROXY_LABEL_SPECS = Object.freeze([
  ...SPATIAL_PROXY_LABELS.filter(
    (row) =>
      ![
        "renderPipeline",
        "shaderModule",
        "bindGroup",
        "bindGroupLayout",
        "commandEncoder",
        "computePass",
      ].includes(row.kind),
  ).map((row) => row.label),
  "re:^Cloud spatial consumer \\d+:\\d+:(main|mask)$",
]);

/** The proxy's shader-module labels, which the recorder counts itself. */
export const SPATIAL_PROXY_MODULE_LABELS = Object.freeze(
  SPATIAL_PROXY_LABELS.filter((row) => row.kind === "shaderModule").map(
    (row) => row.label,
  ),
);

/**
 * The labels of the cloud march passes (full resolution, half resolution,
 * primary reuse) in the renderer's timed pass names; a frame that encoded one
 * of them marched the clouds.
 */
export const CLOUD_MARCH_PASS_LABELS = Object.freeze([
  "ProceduralClouds pass",
  "ProceduralClouds half-res pass",
  "CloudPrimaryReuse march pass",
]);

/** The limits of the recorder and the teardown. */
export const CLOUD_LIFECYCLE_DEFAULTS = Object.freeze({
  // Rows kept; the counts go on past it.
  maxRows: 400,
  // Rows kept after the first frame with clouds drawn.
  tailRows: 10,
  pollMs: 4,
  attachDeadlineMs: 120_000,
  offFrames: 30,
  ackTimeoutMs: 10_000,
  settleMs: 250,
  holderModuleUrl: "/Build/CesiumUnminified/index.js",
});

/**
 * PAGE SIDE (init script). Install the recorder on `globalThis.__cloudLifecycle`
 * and attach it to the viewer's scene as soon as the viewer exists.
 * Self-contained: it reads only its argument and the page's globals.
 *
 * @param {{maxRows: number, tailRows: number, pollMs: number,
 *   attachDeadlineMs: number, marchPassLabels: string[],
 *   moduleLabels?: string[], captureFirstDraw?: boolean}} config `moduleLabels` are the shader-module
 *   labels whose creations the recorder counts.
 */
export function installCloudLifecycleRecorder(config) {
  const root = /** @type {any} */ (globalThis);
  // The top frame only: in a sandboxed subframe (the viewer's info box) every
  // later timer callback is blocked and the browser logs a console error.
  if (root.__cloudLifecycle || (root.top !== undefined && root.top !== root)) {
    return;
  }
  const state = {
    installed: true,
    attached: false,
    attachedAtMs: null,
    attachReason: null,
    cloudsOffAtAttach: null,
    baseline: null,
    framesBeforeClouds: 0,
    framesWithCloudsOn: 0,
    firstCloudsOnFrameStartMs: null,
    firstCloudsOnFrameNumber: null,
    firstDrawn: null,
    drawnFrames: 0,
    lastFrameDrawn: null,
    unbakedDrawnFrames: 0,
    firstUnbakedDrawn: null,
    rows: [],
    rowsDropped: 0,
    listenerErrors: 0,
    firstListenerError: null,
    passNamesTried: false,
    passNamesRead: false,
    passNamesError: null,
    marchPassIndexes: null,
    framesBeforePassNames: 0,
    marchPixelsWithoutPass: 0,
    proxyShaderModules: null,
  };
  root.__cloudLifecycle = state;
  // The census counts no shader module by label, so the proxy's own module
  // labels are counted here, around whatever createShaderModule the page has.
  const device = root.GPUDevice && root.GPUDevice.prototype;
  if (device && typeof device.createShaderModule === "function") {
    const counts = {};
    for (const label of config.moduleLabels ?? []) {
      counts[label] = 0;
    }
    state.proxyShaderModules = counts;
    const create = device.createShaderModule;
    device.createShaderModule = function (descriptor, ...rest) {
      const label = descriptor && descriptor.label;
      if (typeof label === "string" && Object.hasOwn(counts, label)) {
        counts[label]++;
      }
      return create.call(this, descriptor, ...rest);
    };
  }
  const census = () => {
    const value = root.__gpuDeviceCensus;
    return value && value.byLabel
      ? { byLabel: JSON.parse(JSON.stringify(value.byLabel)) }
      : null;
  };
  // The per-pass counts are indexed by the renderer's timed pass names; the
  // cloud statistics publish one entry per name in that order. Read once, at
  // the first frame with a cloud cache; a frame read without them is counted,
  // never guessed.
  const resolvePassNames = (context) => {
    state.passNamesTried = true;
    try {
      const stats =
        context && typeof context.getRendererStatistics === "function"
          ? context.getRendererStatistics()
          : null;
      const passes =
        stats && stats.volumetricClouds && stats.volumetricClouds.passes;
      if (!passes || typeof passes !== "object") {
        state.passNamesError =
          "getRendererStatistics().volumetricClouds.passes is absent";
        return;
      }
      const names = Object.keys(passes);
      const indexes = config.marchPassLabels
        .map((label) => names.indexOf(label))
        .filter((index) => index >= 0);
      if (indexes.length === 0) {
        state.passNamesError = "no march pass label is a cloud statistics pass";
        return;
      }
      state.marchPassIndexes = indexes;
      state.passNamesRead = true;
    } catch (error) {
      state.passNamesError = String(
        error && error.message ? error.message : error,
      );
    }
  };
  // Read only after a march and its composite advanced this frame. The two
  // main bind-group slots may retain an older view, so only a consensus among
  // entries for this uniform buffer can identify binding 4. Never query a
  // provider for packed bytes here: even its publication accessor can fetch.
  const weatherAtComposite = (collection, cache) => {
    const config = collection?._volumetric;
    const managed = collection?._weatherState;
    const provider = config?.weatherProvider ?? managed?._provider;
    const publicationField =
      provider && Object.getOwnPropertyDescriptor(provider, "_publication");
    const publication = publicationField?.value;
    const published = publication?.current;
    const applied = cache.uniformData?.[64];
    const version = cache.weatherProviderVersion;
    const contentVersion = cache.weatherContentVersion;
    const views = cache.mainBindGroups
      ?.filter(
        (entry) =>
          entry &&
          cache.uniformBuffer &&
          entry.uniformBuffer === cache.uniformBuffer,
      )
      .map((entry) => entry.weatherView);
    const boundView =
      views?.length && views[0] && views.every((view) => view === views[0])
        ? views[0]
        : null;
    const view = !boundView
      ? "unknown"
      : boundView === cache.weatherFallbackView
        ? "fallback"
        : boundView === cache.weatherView
          ? "map"
          : "unknown";
    let source = "unknown";
    if (view === "fallback" && applied === 0) {
      source = "fallback";
    } else if (view === "map" && applied === 1) {
      if (
        version === -1 &&
        contentVersion === -1 &&
        cache.proceduralWeatherBytes &&
        cache.weatherProviderBytes === null
      ) {
        source = "procedural";
      } else if (
        Number.isSafeInteger(version) &&
        version >= 0 &&
        Number.isSafeInteger(contentVersion) &&
        contentVersion >= 0 &&
        cache.weatherProviderBytes?.byteLength > 0
      ) {
        if (publicationField && "value" in publicationField) {
          source =
            published &&
            published.bytes === cache.weatherProviderBytes &&
            publication.version === version &&
            published.contentVersion === contentVersion
              ? "current-provider"
              : "retained-provider";
        } else {
          source = "provider-unverified";
        }
      }
    }
    return {
      requestedMap: config ? config.cloudWeatherMap === true : null,
      providerPresent: config || managed ? !!provider : null,
      appliedMap: applied === 0 || applied === 1 ? applied === 1 : null,
      view,
      source,
      uploadedVersion: Number.isSafeInteger(version) ? version : null,
      uploadedContentVersion: Number.isSafeInteger(contentVersion)
        ? contentVersion
        : null,
      publishedVersion: publication?.version ?? null,
      publishedContentVersion: published?.contentVersion ?? null,
      publishedTimeMs: published?.timeMs ?? null,
      publishedValidTime: published?.validTime ?? null,
      managedSeed:
        provider && provider === managed?._owned
          ? (managed._seed ?? null)
          : null,
    };
  };
  let pendingStartMs = null;
  let priorCache;
  let priorExecuteSerial;
  let firstCloudImage = null;
  let firstWeatherImage = null;
  if (config.captureFirstDraw) {
    root.__takeFirstCloudImage = (weather = false) => {
      if (weather) {
        const captured = firstWeatherImage;
        firstWeatherImage = null;
        return captured;
      }
      const captured = firstCloudImage;
      firstCloudImage = null;
      return captured;
    };
  }
  // postRender runs synchronously after context.endFrame. A second render
  // would replace the first march with the next frame.
  const captureFirstDraw = (scene, row) => {
    const canvas = scene.canvas;
    const gate = root.__webgpuGate;
    const liveness = {
      frameNumber: row.frameNumber,
      gateArmed: gate?.armedDevices > 0,
      deviceLost: gate?.deviceLost ?? null,
    };
    const image = {
      row,
      width: canvas?.width ?? null,
      height: canvas?.height ?? null,
      liveness,
      capturedAtMs: null,
      dataUrl: null,
      error: null,
    };
    if (
      root.viewer?.scene !== scene ||
      !Number.isSafeInteger(row.frameNumber)
    ) {
      image.error = "No current cloud march and composite on this scene";
      return image;
    }
    if (!liveness.gateArmed || liveness.deviceLost || gate.errors?.length) {
      image.error = "WebGPU error gate is unarmed or reports an error";
      return image;
    }
    try {
      image.dataUrl = canvas.toDataURL("image/png");
      image.capturedAtMs = performance.now();
    } catch (error) {
      image.error = String(error);
    }
    return image;
  };
  // With heartbeat on, each clouds-on frame prints a begin and an end line;
  // console lines reach the probe as they are printed, so the lines before a
  // frame that never ends are kept even when the page no longer answers.
  const beat = (text) => {
    if (config.heartbeat === true) {
      console.debug(`[cloud-lifecycle] ${text}`);
    }
  };
  const onPreRender = (scene) => {
    pendingStartMs = performance.now();
    if (config.captureFirstDraw) {
      priorCache = scene.context?._cloudCache;
      priorExecuteSerial = priorCache?.executeSerial;
    }
    const collection =
      scene && scene.globe && scene.globe.defaultCloudCollection;
    if (collection && collection.enableVolumetric === true) {
      beat(
        `begin ${state.framesWithCloudsOn + 1} at ${Math.round(pendingStartMs)}`,
      );
    }
  };
  const onPostRender = (scene) => {
    try {
      const collection = scene.globe && scene.globe.defaultCloudCollection;
      const cloudsOn = !!collection && collection.enableVolumetric === true;
      if (!cloudsOn && state.framesWithCloudsOn === 0) {
        state.framesBeforeClouds++;
        return;
      }
      const at = performance.now();
      state.framesWithCloudsOn++;
      if (state.firstCloudsOnFrameStartMs === null) {
        state.firstCloudsOnFrameStartMs = pendingStartMs ?? at;
        state.firstCloudsOnFrameNumber = scene.frameState
          ? scene.frameState.frameNumber
          : null;
      }
      const context = scene.context;
      const cache = context ? context._cloudCache : undefined;
      const counters = cache ? cache.observability : undefined;
      // The march pixels are set before a frame can still return without
      // drawing (a march pipeline not ready yet), so a frame drew clouds only
      // when it also encoded a march pass.
      const marchPixels = counters ? (counters.marchPixels ?? 0) : 0;
      if (
        counters &&
        state.marchPassIndexes === null &&
        !state.passNamesTried
      ) {
        resolvePassNames(context);
      }
      let marchEncoded = false;
      if (counters) {
        if (state.marchPassIndexes && Array.isArray(counters.passCounts)) {
          marchEncoded = state.marchPassIndexes.some(
            (index) => (counters.passCounts[index] ?? 0) > 0,
          );
        } else {
          marchEncoded = null;
          state.framesBeforePassNames++;
        }
      }
      if (marchEncoded === false && marchPixels > 0) {
        state.marchPixelsWithoutPass++;
      }
      const drawn = marchEncoded === true && marchPixels > 0;
      const noiseResident =
        !!cache && cache.noiseBaked === true && !!cache.noise;
      const qualityFlags = counters ? (counters.qualityFlags ?? null) : null;
      const row = {
        cloudFrame: state.framesWithCloudsOn,
        frameNumber: scene.frameState ? scene.frameState.frameNumber : null,
        atMs: at,
        cloudsOn,
        cache: !!cache,
        marchPixels,
        marchEncoded,
        drawn,
        noiseResident,
        qualityFlags,
      };
      if (config.captureFirstDraw) {
        row.compositeEncoded =
          cloudsOn &&
          drawn &&
          Number.isSafeInteger(cache?.executeSerial) &&
          (cache === priorCache
            ? cache.executeSerial > priorExecuteSerial
            : cache.executeSerial === 1);
        priorCache = undefined;
        row.selectedMarchDefinesHi = cache?.selectedMarchDefinesHi ?? null;
        row.selectedMarchDefinesExt = cache?.selectedMarchDefinesExt ?? null;
        row.selectedMarchPipelineLabel =
          cache?.selectedMarchPipeline?.label ?? null;
        row.usingStartupPreview = cache?.usingStartupPreview ?? null;
        if (noiseResident) {
          state.firstNoiseResident ??= row;
        }
        if (row.compositeEncoded) {
          row.weather = weatherAtComposite(collection, cache);
          if (
            row.weather.source === "current-provider" ||
            (row.weather.source === "procedural" &&
              row.weather.providerPresent === false)
          ) {
            state.firstCurrentWeatherComposite ??= row;
            if (row.usingStartupPreview === false) {
              state.firstNonPreviewCurrentWeatherComposite ??= row;
            }
          }
        }
        if (row.compositeEncoded && !state.firstCompletedMarch) {
          state.firstCompletedMarch = row;
          firstCloudImage = captureFirstDraw(scene, row);
        }
        if (
          row.compositeEncoded &&
          row.weather.requestedMap === true &&
          row.weather.source === "current-provider"
        ) {
          if (!state.firstProviderWeatherComposite) {
            state.firstProviderWeatherComposite = row;
            if (state.firstCompletedMarch === row) {
              // The first cloud PNG already owns the bytes for this exact render.
              firstWeatherImage = {
                ...firstCloudImage,
                sharesFirstCloudImage: true,
              };
              delete firstWeatherImage.dataUrl;
            } else {
              firstWeatherImage = captureFirstDraw(scene, row);
            }
          }
          if (row.usingStartupPreview === false) {
            state.firstNonPreviewProviderWeatherComposite ??= row;
          }
        }
        if (row.compositeEncoded && row.usingStartupPreview === false) {
          state.firstNonPreviewDraw ??= row;
        }
      }
      state.lastFrameDrawn = drawn;
      if (config.heartbeat === true) {
        const bridge = cache ? cache.spatialRootBridge : null;
        beat(
          `end ${row.cloudFrame} took ${Math.round(at - (pendingStartMs ?? at))} ms drawn=${drawn ? 1 : 0} bridge=${bridge ? 1 : 0} modules=${bridge && bridge.modules ? 1 : 0} unit=${bridge && bridge.unit ? 1 : 0}`,
        );
      }
      if (drawn) {
        state.drawnFrames++;
        if (state.firstDrawn === null) {
          state.firstDrawn = row;
        }
        if (!noiseResident) {
          state.unbakedDrawnFrames++;
          state.firstUnbakedDrawn ??= row;
        }
      }
      const tailOpen =
        state.firstDrawn === null ||
        row.cloudFrame - state.firstDrawn.cloudFrame < config.tailRows;
      if (state.rows.length < config.maxRows && tailOpen) {
        state.rows.push(row);
      } else {
        state.rowsDropped++;
      }
    } catch (error) {
      state.listenerErrors++;
      state.firstListenerError ??= String(
        error && error.message ? error.message : error,
      );
    }
  };
  const started = performance.now();
  const attach = () => {
    const scene = root.viewer && root.viewer.scene;
    if (
      !scene ||
      !scene.postRender ||
      typeof scene.postRender.addEventListener !== "function"
    ) {
      return false;
    }
    const collection = scene.globe && scene.globe.defaultCloudCollection;
    state.attached = true;
    state.attachedAtMs = performance.now();
    state.cloudsOffAtAttach = collection
      ? collection.enableVolumetric !== true
      : null;
    state.baseline = census();
    const removePre =
      scene.preRender && typeof scene.preRender.addEventListener === "function"
        ? scene.preRender.addEventListener(onPreRender)
        : () => {};
    const removePost = scene.postRender.addEventListener(onPostRender);
    root.__cloudLifecycleDetach = () => {
      removePre();
      removePost();
    };
    return true;
  };
  const poll = () => {
    if (attach()) {
      return;
    }
    if (performance.now() - started > config.attachDeadlineMs) {
      state.attachReason = "window.viewer.scene.postRender never appeared";
      return;
    }
    setTimeout(poll, config.pollMs);
  };
  poll();
}

/** The init script's configuration, with the default limits. */
const recorderConfig = (heartbeat, captureFirstDraw = false) =>
  JSON.stringify({
    maxRows: CLOUD_LIFECYCLE_DEFAULTS.maxRows,
    tailRows: CLOUD_LIFECYCLE_DEFAULTS.tailRows,
    pollMs: CLOUD_LIFECYCLE_DEFAULTS.pollMs,
    attachDeadlineMs: CLOUD_LIFECYCLE_DEFAULTS.attachDeadlineMs,
    marchPassLabels: CLOUD_MARCH_PASS_LABELS,
    moduleLabels: SPATIAL_PROXY_MODULE_LABELS,
    heartbeat,
    captureFirstDraw,
  });

/** The init script, as source text, with the default limits. */
export const CLOUD_LIFECYCLE_INIT_SOURCE = `(${installCloudLifecycleRecorder.toString()})(${recorderConfig(false)});`;

/** The cold cell additionally retains the first encoded cloud image. */
export const CLOUD_LIFECYCLE_COLD_INIT_SOURCE = `(${installCloudLifecycleRecorder.toString()})(${recorderConfig(false, true)});`;

/** PAGE SIDE. Take the first cloud image once, apart from the JSON recorder. */
export function pageTakeFirstCloudImage() {
  return /** @type {any} */ (globalThis).__takeFirstCloudImage?.() ?? null;
}

/** PAGE SIDE. Take the map-on image, or its reference to the same first cloud frame. */
export function pageTakeFirstWeatherImage() {
  return /** @type {any} */ (globalThis).__takeFirstCloudImage?.(true) ?? null;
}

/** The same script with the per-frame heartbeat lines, for the spatial cell. */
export const CLOUD_LIFECYCLE_HEARTBEAT_INIT_SOURCE = `(${installCloudLifecycleRecorder.toString()})(${recorderConfig(true)});`;

/**
 * PAGE SIDE. Detach the recorder and return a JSON copy of what it holds, or
 * `{installed: false}` on a page without it.
 *
 * @returns {object}
 */
export function pageReadCloudLifecycleRecorder() {
  const root = /** @type {any} */ (globalThis);
  if (typeof root.__cloudLifecycleDetach === "function") {
    root.__cloudLifecycleDetach();
    root.__cloudLifecycleDetach = undefined;
  }
  const state = root.__cloudLifecycle;
  return state ? JSON.parse(JSON.stringify(state)) : { installed: false };
}

/**
 * PAGE SIDE. Switch the managed cloud collection off, render `frames` frames,
 * wait (bounded) for the device to report the submitted work done, and render
 * two more frames so retirements queued on that acknowledgement run.
 *
 * @param {{frames: number, ackTimeoutMs: number}} args
 * @returns {Promise<{switchedOff: boolean, readBack: unknown,
 *   framesRendered: number, workDone: boolean|null, threw: string|null}>}
 */
export async function pageSwitchCloudsOff({ frames, ackTimeoutMs }) {
  const viewer = /** @type {any} */ (globalThis).viewer;
  const scene = viewer && viewer.scene;
  const collection = scene && scene.globe && scene.globe.defaultCloudCollection;
  const result = {
    switchedOff: false,
    readBack: null,
    framesRendered: 0,
    workDone: null,
    threw: null,
  };
  if (!collection) {
    result.threw = "viewer.scene.globe.defaultCloudCollection is absent";
    return result;
  }
  const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
  try {
    collection.enableVolumetric = false;
    result.readBack = collection.enableVolumetric;
    result.switchedOff = collection.enableVolumetric === false;
    for (let i = 0; i < frames; i++) {
      scene.render(viewer.clock.currentTime);
      result.framesRendered++;
      await frame();
    }
    const device = scene.context && scene.context._device;
    if (device && device.queue) {
      result.workDone = await Promise.race([
        device.queue.onSubmittedWorkDone().then(() => true),
        new Promise((resolve) =>
          setTimeout(() => resolve(false), ackTimeoutMs),
        ),
      ]);
    }
    for (let i = 0; i < 2; i++) {
      scene.render(viewer.clock.currentTime);
      result.framesRendered++;
      await frame();
    }
  } catch (error) {
    result.threw = String(error && error.message ? error.message : error);
  }
  return result;
}

/**
 * PAGE SIDE. After the viewer's destruction, wait (bounded) for the held
 * device to report its submitted work done, then `settleMs` more, so a
 * retirement that waits for the device's acknowledgement has run.
 *
 * @param {{ackTimeoutMs: number, settleMs: number}} args
 * @returns {Promise<{workDone: boolean|null, reason?: string}>}
 */
export async function pageAwaitHeldDevice({ ackTimeoutMs, settleMs }) {
  const holder = /** @type {any} */ (globalThis).__landingDeviceHolder;
  const device = holder?.widget?.scene?.context?._device;
  let answer = { workDone: null, reason: "no held device" };
  if (device && device.queue) {
    const done = await Promise.race([
      device.queue.onSubmittedWorkDone().then(() => true),
      new Promise((resolve) => setTimeout(() => resolve(false), ackTimeoutMs)),
    ]);
    answer = { workDone: done };
  }
  await new Promise((resolve) => setTimeout(resolve, settleMs));
  return answer;
}

/**
 * PAGE SIDE. The spatial proxy's state on the cloud cache, the cloud
 * statistics' pass counts and the experimental dials' values on the managed
 * collection. A seam the page lacks reads as absent, never as a zero.
 *
 * @returns {object}
 */
export function pageReadSpatialEvidence() {
  const viewer = /** @type {any} */ (globalThis).viewer;
  const scene = viewer && viewer.scene;
  const context = scene && scene.context;
  const text = (value) =>
    value === undefined || value === null
      ? null
      : String(value && value.message ? value.message : value);
  const answer = {
    webgpu: !!(context && context.isWebGPU),
    cachePresent: !!(context && context._cloudCache),
    bridge: { constructed: false },
    dials: null,
    statistics: null,
  };
  const collection = scene && scene.globe && scene.globe.defaultCloudCollection;
  const experimental =
    collection && collection.volumetric && collection.volumetric.experimental;
  if (experimental) {
    answer.dials = {
      cloudSpatialHlod: experimental.cloudSpatialHlod ?? null,
      cloudSpatialImpostor: experimental.cloudSpatialImpostor ?? null,
    };
  }
  const bridge =
    context && context._cloudCache
      ? context._cloudCache.spatialRootBridge
      : null;
  if (bridge) {
    answer.bridge = {
      constructed: true,
      modulesLoaded: bridge.modules !== null && bridge.modules !== undefined,
      unitBuilt: bridge.unit !== null && bridge.unit !== undefined,
      failedLoad: bridge.failedLoad === true,
      disposed: bridge.disposed === true,
      error: text(bridge.error),
      cleanupError: text(bridge.cleanupError),
    };
  }
  try {
    const stats =
      context && typeof context.getRendererStatistics === "function"
        ? context.getRendererStatistics()
        : null;
    const clouds = stats && stats.volumetricClouds;
    if (clouds && typeof clouds === "object") {
      const passes =
        clouds.passes && typeof clouds.passes === "object"
          ? clouds.passes
          : null;
      const named = passes
        ? Object.values(passes).reduce(
            (sum, value) => sum + (Number.isFinite(value) ? value : 0),
            0,
          )
        : null;
      answer.statistics = {
        frames: clouds.frames ?? null,
        passCount: clouds.passCount ?? null,
        namedPasses: named,
        pixelsDispatched: clouds.raymarch
          ? (clouds.raymarch.pixelsDispatched ?? null)
          : null,
      };
    }
  } catch (error) {
    answer.statistics = { error: text(error) };
  }
  return answer;
}

/**
 * The cloud texture and buffer rows of a census (or of a recorder baseline,
 * which carries only `byLabel`), one per kind and label. Pure.
 *
 * @param {{byLabel?: object}|null|undefined} census
 * @returns {Array<{kind: string, label: string, created: number,
 *   destroyed: number, freedByDevice: number, live: number, seen: boolean}>}
 */
export function cloudResourceRows(census) {
  const seen = new Map();
  for (const row of liveRowsForLabels(census ?? {}, [
    ...CLOUD_RESOURCE_LABEL_SPECS,
  ])) {
    if (row.seen !== true || PIPELINE_ROW_KINDS.includes(row.kind)) {
      continue;
    }
    seen.set(`${row.kind}|${row.label}`, {
      kind: row.kind,
      label: row.label,
      created: row.created,
      destroyed: row.destroyed,
      freedByDevice: row.freedByDevice ?? 0,
      live: row.live,
      seen: true,
    });
  }
  return [...seen.values()].sort((a, b) =>
    `${a.kind}|${a.label}`.localeCompare(`${b.kind}|${b.label}`),
  );
}

/**
 * The spatial proxy's census rows, pipelines included. Pure.
 *
 * @param {{byLabel?: object}|null|undefined} census
 * @returns {object[]} `liveRowsForLabels` rows that were seen.
 */
export function spatialProxyRows(census) {
  return liveRowsForLabels(census ?? {}, [...SPATIAL_PROXY_LABEL_SPECS]).filter(
    (row) => row.seen === true,
  );
}

/**
 * NODE SIDE. The teardown of a staged, captured cloud scene, reading the
 * census and the error gate after each step.
 *
 * @param {object} args
 * @param {{evaluate: Function}} args.page
 * @param {(page: object) => Promise<object>} [args.readCensus]
 * @param {(page: object) => Promise<{errors: unknown[]}>} [args.readGate]
 * @param {object} [args.limits] Overrides of {@link CLOUD_LIFECYCLE_DEFAULTS}.
 * @returns {Promise<object>}
 */
export async function runCloudTeardownSteps({
  page,
  readCensus = readGpuDeviceCensus,
  readGate = collectGateErrors,
  limits = {},
}) {
  const options = { ...CLOUD_LIFECYCLE_DEFAULTS, ...limits };
  const rows = {};
  const gate = {};
  const read = async (step) => {
    rows[step] = cloudResourceRows(await readCensus(page));
    gate[step] = ((await readGate(page))?.errors ?? []).length;
  };
  await read("afterScene");
  const off = await page.evaluate(pageSwitchCloudsOff, {
    frames: options.offFrames,
    ackTimeoutMs: options.ackTimeoutMs,
  });
  await read("afterOff");
  const hold = await page.evaluate(pageHoldDevice, {
    moduleUrl: options.holderModuleUrl,
  });
  const destroy = await page.evaluate(pageDestroyViewer);
  const settle = await page.evaluate(pageAwaitHeldDevice, {
    ackTimeoutMs: options.ackTimeoutMs,
    settleMs: options.settleMs,
  });
  await read("afterDestroy");
  const release =
    hold?.held === true ? await page.evaluate(pageReleaseDeviceHolder) : null;
  await read("afterRelease");
  return {
    off,
    hold,
    destroy,
    settle,
    release,
    rows,
    gate,
    keepDevice: classifyKeepDeviceOwners({
      hold,
      afterTeardown: rows.afterDestroy,
      afterRelease: rows.afterRelease,
    }),
  };
}

/**
 * Whether a cell runs a cloud lifecycle step.
 *
 * @param {object} cell A landing cell table entry.
 * @returns {boolean}
 */
export function wantsCloudLifecycle(cell) {
  return Object.values(CLOUD_LIFECYCLE_STEPS).includes(cell?.cloudLifecycle);
}

/**
 * NODE SIDE. Install the recorder before a cloud lifecycle cell's page loads;
 * any other cell installs nothing.
 *
 * @param {{addInitScript: Function}} page
 * @param {object} cell A landing cell table entry.
 * @returns {Promise<void>}
 */
export async function installCloudLifecycleInit(page, cell) {
  if (wantsCloudLifecycle(cell)) {
    const sources = {
      [CLOUD_LIFECYCLE_STEPS.SPATIAL]: CLOUD_LIFECYCLE_HEARTBEAT_INIT_SOURCE,
      [CLOUD_LIFECYCLE_STEPS.COLD_START]:
        cell.cloudStartupTrace === true
          ? CLOUD_LIFECYCLE_COLD_INIT_SOURCE
          : CLOUD_LIFECYCLE_INIT_SOURCE,
      [CLOUD_LIFECYCLE_STEPS.TEARDOWN]: CLOUD_LIFECYCLE_INIT_SOURCE,
    };
    await page.addInitScript({ content: sources[cell.cloudLifecycle] });
  }
}

/**
 * NODE SIDE. The page record's `cloudLifecycle` field after the capture: the
 * recorder's record, then the cell's step (the spatial read, or the teardown,
 * which destroys the viewer and so runs last). Any other cell yields `{}`.
 *
 * @param {{evaluate: Function}} page
 * @param {object} cell A landing cell table entry.
 * @param {object} [deps] `readCensus`, `readGate`, `limits` for the teardown.
 * @returns {Promise<{cloudLifecycle?: object}>}
 */
export async function readCloudLifecycleRecords(page, cell, deps = {}) {
  if (!wantsCloudLifecycle(cell)) {
    return {};
  }
  const record = {
    step: cell.cloudLifecycle,
    recorder: await page.evaluate(pageReadCloudLifecycleRecorder),
  };
  if (cell.cloudLifecycle === CLOUD_LIFECYCLE_STEPS.SPATIAL) {
    record.spatial = await page.evaluate(pageReadSpatialEvidence);
  }
  if (cell.cloudLifecycle === CLOUD_LIFECYCLE_STEPS.TEARDOWN) {
    record.teardown = await runCloudTeardownSteps({ page, ...deps });
  }
  return { cloudLifecycle: record };
}
