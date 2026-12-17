/**
 * The fake Playwright browser the landing probe's Node specs run its
 * descriptor against.
 * @purpose Spec support for probe-landing-cells: a fake browser whose pages answer every page function the landing probe evaluates (stage, startup, census, gate, pipeline cache, onmessage sentinel and its positive control, displacement readback at t = 0 and at the evolved clock, PF windows, the E-T device-loss steps, the bind-group-layout census, the device-limits reader, the fog dials and the water proof cells' page functions: synthetic terrain, water and scene dials, geoid receipt, FFT core, ocean skip capability, camera steps, lateral dive-gate steps) from canned records, logging what was asked, and the reconstruction timeline's page functions, the switch dials' init script and page functions and the identity cells' render-loop hold run for real in the page's reader world (the stage answer's frameNumberAtStage and renderLoopHold read from that world, or a spec's `frameNumberAtStage`), plus a tiny PNG for its screenshots, and the console lines (and page errors) a spec asks a page to emit at load, so a spec can feed the probe more console lines than it keeps, the renderer each page's context reports (by default the one its URL asked for; a spec's `rendererOf` makes a page fall back) with the adapter a WebGPU page reads (`gpuAdapter` in the stage answer) and the scene's context-creation record a spec gives (`contextCreation`), the frustum-split reader's canned "nothing to read" answer, the dive-gate input reader's unread answer, a logged wall-clock wait that never sleeps, the network requests a spec has a page make as it loads (`requestsFor`, delivered to the page's "request" listeners) and the workers Playwright reports (`workerEventsFor`, delivered to its "worker" listeners); no browser is launched.
 * @status ACTIVE
 *
 * WHY A PIECE. Lane TAR-ALDARION's round-2 spec for the landing probe needs the
 * same fake as `probe-landing-cells.spec.mjs`, which was already over 1,000
 * lines; the fake moved here verbatim (exported) so both specs share one copy.
 * A page function is recognised by its name or by a marker in its source, so a
 * renamed page function falls through to the "unstubbed evaluate" throw.
 *
 * THE WATER PROOF PAGE FUNCTIONS. The fake also answers, by name, the page
 * functions of the water proof cells: `pageInstallSyntheticTerrain`,
 * `stageWaterSceneDialsInPage`, `pageGeoidReceipt`, `pageReadFftCore`,
 * `pageReadOceanSkipCapability`, `pagePlaceCameraStep`,
 * `pageRenderFramesWithOceanCensus`, `pageReadDiveStateNoLatch`,
 * `pagePlaceLateralCamera`, `pageReadWaterPath` and `pageRenderSettleFrame`
 * (lib/water-settle.mjs: one frame, 0 pending, the page clock 250 ms on per
 * frame). Each answer is a record whose shape copies the
 * real page function's return (the file:line is beside each default below), and
 * each is configurable per spec through `waterProof` (see `makeFakeBrowser`):
 * a value, or a function of `{pageIndex, arg}`. The defaults are what the real
 * function returns on a page that has nothing to show for it (a tree without
 * the feature, no ocean primitive), never a value that would make a verdict
 * pass: a spec that wants a reading says so. Every evaluate is logged by name,
 * in call order, to `log.evaluated` (`{pageIndex, name}`) when the log has it.
 *
 * @module Tools/visual-regression/lib/landing-fake-browser
 */

import vm from "node:vm";

import { encodeRgbaPng } from "../../lib/png-rgba.mjs";
import { withInstantWarmUp } from "./cpu-warm-up.mjs";
import { ENGAGEMENT_PAGE_FUNCTION } from "./cloud-engagement-read.mjs";
import { READER_PAGE_FUNCTIONS } from "./landing-page-readers.mjs";
import { RECONSTRUCTION_TIMELINE_PAGE_FUNCTIONS } from "./cloud-reconstruction-timeline.mjs";
import {
  SWITCH_DIALS_INIT_MARKER,
  SWITCH_DIAL_PAGE_FUNCTIONS,
} from "./landing-switch-dials.mjs";
import { RENDER_LOOP_HOLD_MARKER } from "./landing-init-scripts.mjs";

// The opt-in page readers (lib/landing-page-readers.mjs) run their REAL page
// functions and init sources inside a per-page vm context holding only the
// globals the spec's `readerWorld` gives it: a page the spec leaves empty
// answers nothing, so a reader that invents a value goes red. The switch dials'
// init script and page functions (lib/landing-switch-dials.mjs) run there too,
// so a switch reads back what the world's engine objects hold, and so does the
// identity cells' render-loop hold (lib/landing-init-scripts.mjs), so the
// stage answer's frame number is the one the world's scene holds.
const READER_INIT_MARKERS = [
  "__landingWorkerCensus",
  "__autoLayoutCensus",
  SWITCH_DIALS_INIT_MARKER,
  RENDER_LOOP_HOLD_MARKER,
];

// What the real stage reads of the page's frame state and of the render-loop
// hold as it starts (lib/landing-cell-stage.mjs `frameNumberAtStage`,
// `renderLoopHold`), read from the page's world.
const WORLD_STAGE_READ = `(() => {
  const viewer = globalThis.viewer;
  const frameState = viewer && viewer.scene && viewer.scene.frameState;
  const hold = globalThis.${RENDER_LOOP_HOLD_MARKER};
  return JSON.stringify({
    frameNumber:
      frameState && typeof frameState.frameNumber === "number"
        ? frameState.frameNumber
        : null,
    renderLoopHold:
      hold && Array.isArray(hold.assignments)
        ? { assignments: hold.assignments }
        : null,
  });
})()`;

function makeReaderSandbox(world) {
  const globals = {
    requestAnimationFrame: (callback) => setImmediate(() => callback(0)),
    ...(typeof world === "function" ? world() : (world ?? {})),
  };
  const sandbox = vm.createContext(globals);
  return sandbox;
}

async function runReaderPageFunction(fn, arg, sandbox) {
  const run = vm.runInContext(`(${String(fn)})`, sandbox);
  const answer = await run(arg);
  return answer === undefined ? null : JSON.parse(JSON.stringify(answer));
}

export function makeSmallPng(width = 8, height = 8, diffPixel = false) {
  const pixels = new Uint8Array(width * height * 4);
  if (diffPixel) {
    pixels[0] = 255;
    pixels[1] = 255;
    pixels[2] = 255;
    pixels[3] = 255;
  }
  return Buffer.from(encodeRgbaPng(pixels, width, height));
}

// ---------------------------------------------------------------------------
// The water proof page functions' canned answers. Each default copies the
// SHAPE of the real page function's return and is what it returns on a page
// with nothing to show for it; the file:line beside each is the return it
// copies (at the base tree).
// ---------------------------------------------------------------------------

/** A canned answer: a value, or a function of the call that builds it. */
const answerOf = (answer, context) =>
  typeof answer === "function" ? answer(context) : answer;

/** The water proof page functions the fake answers, by name. */
export const WATER_PROOF_PAGE_FUNCTIONS = Object.freeze([
  "pageInstallSyntheticTerrain",
  "stageWaterSceneDialsInPage",
  "pageGeoidReceipt",
  "pageReadFftCore",
  "pageReadOceanSkipCapability",
  "pagePlaceCameraStep",
  "pageRenderFramesWithOceanCensus",
  "pageReadDiveStateNoLatch",
  "pagePlaceLateralCamera",
  "pageReadDiveGateInputs",
  "pageReadWaterPath",
  "pageRenderSettleFrame",
  "pageReadDeviceFeatures",
  "pageApplySequenceDials",
]);

// The property each water and scene dial assigns, for the reason a tree
// without it reads (lib/water-scene-dials.mjs `put`:
// "<property> is not a property here").
const WATER_SCENE_DIAL_PROPERTY = Object.freeze({
  logarithmicDepthBuffer: "logarithmicDepthBuffer",
  globeDepthTestAgainstTerrain: "depthTestAgainstTerrain",
  waterOceanVerticalDatum: "verticalDatum",
  waterTideEnabled: "tideEnabled",
  waterOceanSpectrumModel: "spectrumModel",
  waterOceanCascadeLengths: "cascadeLengths",
  waterDisableCollision: "disableWaterCollision",
  waterDiveDepthMeters: "diveDepthMeters",
  waterSubmersibleLight: "submersibleLightEnabled",
  waterNearSurfaceTransparency: "nearSurfaceTransparency",
  waterVesselWakeEmitters: "clearVesselWakeEmitters",
});

// lib/synthetic-terrain-provider.mjs:806-820 (the success record: `requested`
// as :533-543, `provider.autoDatum` GEOID for any provider that is not an
// EllipsoidTerrainProvider, Core/VerticalDatum.js:94-104).
function defaultSyntheticTerrainAnswer(arg) {
  const spec =
    arg?.terrain !== null && typeof arg?.terrain === "object"
      ? arg.terrain
      : {};
  const maxLevel = Number.isInteger(spec.maxLevel) ? spec.maxLevel : null;
  const ownWaterMask = spec.ownWaterMask ?? false;
  const hasWaterMask = ownWaterMask !== false;
  return {
    requested: {
      kind: spec.kind ?? null,
      base: spec.base ?? null,
      heightMeters: spec.heightMeters ?? null,
      plateaus: Array.isArray(spec.plateaus)
        ? spec.plateaus.map((plateau) => ({ ...plateau }))
        : [],
      maxLevel: spec.maxLevel ?? null,
      ownWaterMask,
      heightmapSize: spec.heightmapSize ?? 65,
    },
    observed: {
      constructor: "SyntheticTerrainProvider",
      base: spec.base ?? null,
      hasWaterMask,
      maxLevel,
    },
    applied: true,
    provider: { hasWaterMask, maxLevel, autoDatum: "GEOID" },
  };
}

// lib/water-scene-dials.mjs:607-610 (`{dials, notApplied}`) and :295-301
// (each entry `{requested, observed, applied, reason?}`). A dial
// named in `unapplied` reads as a tree without the property does.
function defaultWaterSceneAnswer(arg, unapplied) {
  const dials = {};
  for (const [key, requested] of Object.entries(arg?.dials ?? {})) {
    dials[key] = unapplied.includes(key)
      ? {
          requested,
          observed: undefined,
          applied: false,
          reason: `${WATER_SCENE_DIAL_PROPERTY[key] ?? key} is not a property here`,
        }
      : { requested, observed: requested, applied: true };
  }
  return {
    dials,
    notApplied: Object.keys(dials).filter((key) => dials[key].applied !== true),
  };
}

// lib/synthetic-terrain-provider.mjs:855-864 (the receipt) and :918-926 (the
// loaded-and-within-tolerance record): the engine's grid reads the baked N.
function defaultGeoidReceiptAnswer(arg) {
  const baked = Number.isFinite(arg?.bakedMeters) ? arg.bakedMeters : 0;
  return {
    available: true,
    gridLoaded: true,
    gridMeters: baked,
    facadeMeters: null,
    deltaGridM: 0,
    deltaFacadeM: null,
    withinTolerance: true,
  };
}

// lib/fft-core-reader.mjs:96-105 (the record) and :113-117 (a tree without
// frameState.oceanFftCoreRadiusM, the base tree's MAIN case).
const DEFAULT_FFT_CORE_ANSWER = Object.freeze({
  available: false,
  coreRadiusM: null,
  oceanFftActive: null,
  seaHeightM: null,
  boundaryRow: null,
  horizonLimited: null,
  projected: 0,
  method: null,
  reason: "tip-only: frameState.oceanFftCoreRadiusM absent on this tree",
});

// lib/frame-timing-steps.mjs:336-340 (no ocean primitive).
const DEFAULT_OCEAN_SKIP_ANSWER = Object.freeze({
  available: false,
  hasSkip: false,
  reason: "scene.globe._water._ocean._primitive is absent",
});

// lib/camera-steps.mjs:330-338 (`{ok: true, observed: {lon, lat, height}}`);
// the fake does not compute the east-north-up offset, it reports the origin
// raised by `offset.up`.
function defaultPlaceCameraStepAnswer(arg) {
  return {
    ok: true,
    observed: {
      lon: arg?.origin?.lon ?? 0,
      lat: arg?.origin?.lat ?? 0,
      height: (arg?.origin?.height ?? 0) + (arg?.offset?.up ?? 0),
    },
  };
}

/**
 * One census row as the page reads it (lib/camera-steps.mjs:437-451). The
 * fields start as the page reads a frame with no ocean to show: not seen.
 *
 * @param {number} frame The row's frame index.
 * @param {object} [overrides] Fields to set (`oceanFftActive`, ...).
 * @returns {{frame: number, oceanFftActive: boolean|null,
 *   oceanCommandListed: boolean|null, a0: number[]|null,
 *   anchorChanged: boolean|null}}
 */
export function censusRow(frame, overrides = {}) {
  return {
    frame,
    oceanFftActive: null,
    oceanCommandListed: null,
    a0: null,
    anchorChanged: null,
    ...overrides,
  };
}

// lib/camera-steps.mjs:455-460: `{ok: true, census}`, plus `ocean` (null here:
// no primitive) when the call asked `readOcean`.
function defaultRenderCensusAnswer(arg) {
  const census = [];
  for (let frame = 0; frame < (arg?.frames ?? 0); frame++) {
    census.push(censusRow(frame));
  }
  return arg?.readOcean === true
    ? { ok: true, census, ocean: null }
    : { ok: true, census };
}

// lib/globe-dive-gate-steps.mjs:229-242: the read on a page with no water
// facade.
const DEFAULT_DIVE_STATE_NO_LATCH_ANSWER = Object.freeze({
  waterFacade: false,
  disableWaterCollision: null,
  cameraHeight: null,
  globeHeight: null,
  minimumZoomDistance: null,
  gateAllows: null,
  diveDepthMeters: null,
  isDiveActive: null,
});

// lib/globe-dive-gate-steps.mjs:318 (`{ok: true, lon, lat, height}`); the fake
// echoes the placement lon / lat and does not compute the east / north shift.
function defaultPlaceLateralCameraAnswer(arg) {
  return {
    ok: true,
    lon: arg?.lon ?? 0,
    lat: arg?.lat ?? 0,
    height: arg?.height ?? 0,
  };
}

export function makeFakeBrowser(
  log,
  {
    notApplied = [],
    pipelines = { pending: 0 },
    onmessage = null,
    displacements = [],
    evolvedDisplacements = null,
    controlRecord = null,
    passCost = null,
    passFrames = null,
    layoutCensus = null,
    deviceLimits = null,
    // The globals a reader's page sees (an object, or a function returning one
    // per page); `onPageLoad(sandbox)` runs at goto and `onViewerDestroy(sandbox)`
    // when the E-T step destroys the viewer, to drive the page's world.
    readerWorld = null,
    onPageLoad = null,
    onViewerDestroy = null,
    onHolderRelease = null,
    // What the keep-device holder step answers (lib/device-loss-steps.mjs):
    // `{held, sameDevice, reason?}`, and what releasing it answers.
    deviceHolder = { held: true, sameDevice: true },
    holderRelease = { released: true, threw: null },
    // `screenshotFor({pageIndex, payload})` returns the PNG bytes a page's
    // element screenshot answers with, or nothing for the default tiny frame.
    // `pageIndex` counts the pages the browser made; `payload` is the stage
    // payload the page last received (what the probe asked it to stage).
    screenshotFor = null,
    // What the morph-hold and sky-cube page functions answer
    // (lib/morph-steps.mjs, lib/sky-cubemap-steps.mjs): `morphAnswer` is the
    // raw pageMorphHold answer, `skyCubeAnswers` is {add, read}. Left null the
    // page answers NOT AVAILABLE, never a value.
    morphAnswer = null,
    skyCubeAnswers = null,
    // The globals the engagement read's page sees
    // (lib/cloud-engagement-read.mjs): `engagementWorld({pageIndex, payload})`
    // returns them for the page asked. Left null the page is empty, so every
    // flag answers NOT AVAILABLE, never a value.
    engagementWorld = null,
    // What the WebGPU error gate and the capture-liveness read report as the
    // page's device loss: a value, or a function of {pageIndex, gateReads}
    // (the reads this page made so far) answering it (null: no loss). A loss
    // after the capture makes the E-T step's provoking steps end the page
    // before its terminal action.
    gateDeviceLost = null,
    // The GPU device census's per-label rows (`byLabel`) the page answers;
    // left null the census is empty, so no owner is ever seen.
    censusByLabel = null,
    // The console lines a page emits when it loads: an array of
    // `{type, text}`, or a function `({pageIndex, payload, url})` returning one
    // (the stage payload is not known yet when the page loads, so `payload`
    // is whatever a previous load of this page staged: undefined at the first).
    // `type: "pageerror"` reaches the page-error listeners as an Error; any
    // other type reaches the console listeners as a message. Left null the
    // page emits nothing.
    consoleMessages = null,
    // What the fog-dial page function answers (lib/landing-fog-dials.mjs):
    // the rows by dial name. Left null every dial the page was asked for reads
    // back applied.
    fogRows = null,
    // The water proof page functions' answers (WATER_PROOF_PAGE_FUNCTIONS).
    // Each member is a value or a function of `{pageIndex, arg}` answering the
    // call; left unset the member answers its default (the module's canned
    // shapes). `unappliedDials` lists the water and scene dials a tree without
    // them reads `applied: false` for (the default `waterScene` answer).
    // `passCost`, above, may likewise be a function of `{pageIndex, arg}`.
    waterProof = {},
    // The renderer a page's graphics context reports, as the stage answer's
    // `rendererType` and the pipeline-cache read's `rendererType` carry it:
    // `rendererOf({pageIndex, url, payload})` returns "webgl" or "webgpu" for
    // the page asked. Left null a page reports the renderer its URL asked for
    // (`?renderer=`), so a run on the fake is a run on the requested renderer;
    // a spec that wants a page to fall back answers the other one.
    rendererOf = null,
    // The adapter a WebGPU page reports in the stage answer's `gpuAdapter`
    // (`{available: true, vendor, architecture, device, description}`): the
    // four fields, or a function of `{pageIndex, url}` returning them. A WebGL
    // page answers `{available: false, reason: "webgl"}`. Left null the fields
    // are canned strings that name the fake.
    gpuAdapter = null,
    // What the frustum-split page function answers (any page function whose
    // source names `pageReadFrustumSplits`): a value or a function of
    // `{pageIndex, arg}`. Left null it answers the reader's own "nothing to
    // read" shape, `{available: false, reason: "fake browser"}`, never a
    // value that would make a verdict read.
    frustumSplits = null,
    // The scene's record of how its context was made, as the stage answer's
    // `contextCreation` carries it (the renderer asked for and resolved, the
    // attempts, the stage that fell back): a value or a function of
    // `{pageIndex, url, renderer}`. Left null the answer is null, as on a
    // build without the record.
    contextCreation = null,
    // The network requests a page makes as it loads: an array of
    // `{method, resourceType, url}`, or a function `({pageIndex, url})`
    // returning one. Each reaches the page's "request" listeners as an object
    // answering `method()`, `resourceType()` and `url()`, as a Playwright
    // request does. Left null the page makes none.
    requestsFor = null,
    // The scene's frame number the stage answer carries as `frameNumberAtStage`
    // (the frames the page drew before the stage): a value or a function of
    // `{pageIndex, url, renderer}`. Left null the page answers the number its
    // reader world's `viewer.scene.frameState.frameNumber` holds when the
    // stage runs, and 0 (a page whose own loop drew nothing) when the world
    // has no frame state. The answer's `renderLoopHold` is always the world's
    // hold record, or null when no hold ran there.
    frameNumberAtStage = null,
    // The workers Playwright reports for a page as it loads (its "worker"
    // event): an array of script URLs, or a function `({pageIndex, url})`
    // returning one. Each reaches the page's "worker" listeners as an object
    // answering `url()`. Left null the page reports none.
    workerEventsFor = null,
  } = {},
) {
  let displacementCalls = 0;
  // Lane TAR-ALDARION: the evolved readback moves the frozen clock away and
  // back (lib/clock-steps.mjs pageSetClock); reads made while it is away are
  // the evolved field: `evolvedDisplacements` in order, else the last t = 0
  // record evolved by the advance (a new hash, the wave time moved on).
  let clockAway = false;
  let evolvedCalls = 0;
  let lastT0 = null;
  let connected = true;
  // The page clock the settle frames read (lib/water-settle.mjs).
  let settleClockMs = 1000;
  const smallPng = makeSmallPng(8, 8);
  let pagesMade = 0;

  function makePage() {
    // Set once this page ran the sentinel's positive control.
    let controlled = false;
    const pageIndex = pagesMade++;
    let gateReads = 0;
    const lostNow = () =>
      typeof gateDeviceLost === "function"
        ? gateDeviceLost({ pageIndex, gateReads: gateReads++ })
        : gateDeviceLost;
    let stagedPayload;
    // The URL this page loaded: the renderer it asked for rides on it.
    let pageUrl = null;
    // The renderer this page's context reports (see `rendererOf`).
    const rendererNow = () => {
      const answered = rendererOf?.({
        pageIndex,
        url: pageUrl,
        payload: stagedPayload,
      });
      if (typeof answered === "string") {
        return answered;
      }
      try {
        return new URL(pageUrl).searchParams.get("renderer") ?? "webgpu";
      } catch {
        return "webgpu";
      }
    };
    // The stage answer's adapter read (see `gpuAdapter`).
    const adapterNow = () => {
      if (rendererNow() !== "webgpu") {
        return { available: false, reason: "webgl" };
      }
      const fields =
        typeof gpuAdapter === "function"
          ? gpuAdapter({ pageIndex, url: pageUrl })
          : gpuAdapter;
      return {
        available: true,
        vendor: fields?.vendor ?? "fake-vendor",
        architecture: fields?.architecture ?? "fake-architecture",
        device: fields?.device ?? "fake-device",
        description: fields?.description ?? "fake adapter",
      };
    };
    // The screenshots this page has taken so far; the callback may answer a
    // different frame per shot (the camera steps take several on one page).
    let shotIndex = 0;
    const screenshotBytes = () =>
      screenshotFor?.({
        pageIndex,
        payload: stagedPayload,
        shotIndex: shotIndex++,
      }) ?? smallPng;
    const sandbox = makeReaderSandbox(readerWorld);
    log.readerWorlds?.push(sandbox);
    // The listeners the probe attached, by event name.
    const listeners = new Map();
    const emitConsoleMessages = (url) => {
      const messages =
        typeof consoleMessages === "function"
          ? consoleMessages({ pageIndex, payload: stagedPayload, url })
          : consoleMessages;
      for (const { type, text } of messages ?? []) {
        if (type === "pageerror") {
          for (const handler of listeners.get("pageerror") ?? []) {
            handler(new Error(text));
          }
        } else {
          for (const handler of listeners.get("console") ?? []) {
            handler({ type: () => type, text: () => text });
          }
        }
      }
    };
    const emitRequests = (url) => {
      const made =
        typeof requestsFor === "function"
          ? requestsFor({ pageIndex, url })
          : requestsFor;
      for (const row of made ?? []) {
        for (const handler of listeners.get("request") ?? []) {
          handler({
            method: () => row.method ?? "GET",
            resourceType: () => row.resourceType ?? "other",
            url: () => row.url,
          });
        }
      }
    };
    const emitWorkerEvents = (url) => {
      const made =
        typeof workerEventsFor === "function"
          ? workerEventsFor({ pageIndex, url })
          : workerEventsFor;
      for (const workerUrl of made ?? []) {
        for (const handler of listeners.get("worker") ?? []) {
          handler({ url: () => workerUrl });
        }
      }
    };
    return {
      on(event, handler) {
        log.events.push(`on:${event}`);
        if (typeof handler === "function") {
          if (!listeners.has(event)) {
            listeners.set(event, new Set());
          }
          listeners.get(event).add(handler);
        }
      },
      off(event, handler) {
        log.events.push(`off:${event}`);
        listeners.get(event)?.delete(handler);
      },
      async addInitScript(script) {
        log.scripts.push(script);
        const content = script?.content;
        if (
          typeof content === "string" &&
          READER_INIT_MARKERS.some((marker) => content.includes(marker))
        ) {
          vm.runInContext(content, sandbox);
        }
      },
      async goto(url) {
        log.urls.push(url);
        pageUrl = url;
        await onPageLoad?.(sandbox);
        emitRequests(url);
        emitWorkerEvents(url);
        emitConsoleMessages(url);
      },
      async waitForFunction() {},
      // A wall-clock wait (the dive-gate steps wait out the camera's zoom
      // inertia with it): logged, never slept.
      async waitForTimeout(ms) {
        log.waits?.push({ pageIndex, ms });
      },
      async evaluate(fn, arg) {
        const src = String(fn);
        log.evaluated?.push({
          pageIndex,
          name: typeof fn === "function" ? fn.name : "<string>",
          arg,
        });
        // The frustum-split reader, by the name its source carries and before
        // any marker below (it reads the render pipeline and the depth).
        if (src.includes("pageReadFrustumSplits")) {
          return structuredClone(
            answerOf(frustumSplits, { pageIndex, arg }) ?? {
              available: false,
              reason: "fake browser",
            },
          );
        }
        // The switch dials' page functions, real, in the page's reader world.
        if (
          typeof fn === "function" &&
          SWITCH_DIAL_PAGE_FUNCTIONS.includes(fn.name)
        ) {
          log.switchCalls?.push({ pageIndex, name: fn.name, arg });
          return runReaderPageFunction(fn, arg, sandbox);
        }
        // The water proof page functions, by name and before any marker in a
        // source (the census and skip readers mention `_webgpuCache`).
        if (typeof fn === "function") {
          const context = { pageIndex, arg };
          // A copy, as the page boundary serialises an answer: the probe
          // merges into what it is given.
          const given = (member, build) =>
            structuredClone(
              Object.hasOwn(waterProof, member)
                ? answerOf(waterProof[member], context)
                : build(),
            );
          switch (fn.name) {
            case "pageInstallSyntheticTerrain":
              return given("syntheticTerrain", () =>
                defaultSyntheticTerrainAnswer(arg),
              );
            case "stageWaterSceneDialsInPage":
              return given("waterScene", () =>
                defaultWaterSceneAnswer(arg, waterProof.unappliedDials ?? []),
              );
            case "pageGeoidReceipt":
              return given("geoidReceipt", () =>
                defaultGeoidReceiptAnswer(arg),
              );
            case "pageReadFftCore":
              return given("fftCore", () => ({ ...DEFAULT_FFT_CORE_ANSWER }));
            case "pageReadOceanSkipCapability":
              return given("oceanSkip", () => ({
                ...DEFAULT_OCEAN_SKIP_ANSWER,
              }));
            case "pagePlaceCameraStep":
              return given("placeCameraStep", () =>
                defaultPlaceCameraStepAnswer(arg),
              );
            case "pageRenderFramesWithOceanCensus":
              return given("renderCensus", () =>
                defaultRenderCensusAnswer(arg),
              );
            case "pageReadDiveStateNoLatch":
              return given("diveStateNoLatch", () => ({
                ...DEFAULT_DIVE_STATE_NO_LATCH_ANSWER,
              }));
            case "pagePlaceLateralCamera":
              return given("placeLateralCamera", () =>
                defaultPlaceLateralCameraAnswer(arg),
              );
            case "pageReadDiveGateInputs":
              // lib/dive-gate-inputs.mjs: a page with no globe reads unread.
              return given("diveGateInputs", () => ({
                ok: false,
                reason: "the page has no viewer.scene.globe",
              }));
            case "pageReadWaterPath":
              // lib/water-settle.mjs: no enhanced ocean, so no settle frames.
              return given("waterPath", () => ({
                enhanced: false,
                globeShow: true,
              }));
            case "pageApplySequenceDials":
              // lib/frame-sequence-dials.mjs: every dial applied as asked.
              return given("sequenceDials", () => ({
                dials: Object.fromEntries(
                  Object.entries(arg?.dials ?? {}).map(([key, value]) => [
                    key,
                    { requested: value, observed: value, applied: true },
                  ]),
                ),
                notApplied: [],
              }));
            case "pageReadDeviceFeatures":
              // lib/device-features-dial.mjs: the device has none of the names.
              return given("deviceFeatures", () => ({
                available: true,
                has: Object.fromEntries(
                  (arg?.names ?? []).map((name) => [name, false]),
                ),
                dial: { installed: true, requests: [] },
              }));
            case "pageRenderSettleFrame":
              settleClockMs += 250;
              return given("settleFrame", () => ({
                pageTimeMs: settleClockMs,
                pendingBefore: 0,
                pendingAfter: 0,
                available: true,
              }));
            default:
              break;
          }
        }
        if (fn.name === ENGAGEMENT_PAGE_FUNCTION) {
          log.engagementReads?.push(arg);
          return runReaderPageFunction(
            fn,
            arg,
            vm.createContext(
              engagementWorld?.({ pageIndex, payload: stagedPayload }) ?? {},
            ),
          );
        }
        if (
          typeof fn === "function" &&
          Object.hasOwn(READER_PAGE_FUNCTIONS, fn.name)
        ) {
          log.readerReads?.push(fn.name);
          return runReaderPageFunction(fn, arg, sandbox);
        }
        // The reconstruction timeline (lib/cloud-reconstruction-timeline.mjs) runs
        // its real page functions in the page's reader world, by name, before any
        // substring route below could take them for the frame driver.
        if (
          typeof fn === "function" &&
          Object.hasOwn(RECONSTRUCTION_TIMELINE_PAGE_FUNCTIONS, fn.name)
        ) {
          log.timelineCalls?.push(fn.name);
          return runReaderPageFunction(fn, arg, sandbox);
        }
        if (fn.name === "pageApplyFogDials") {
          log.fogCalls?.push(arg);
          return (
            fogRows ??
            Object.fromEntries(
              Object.entries(arg ?? {}).map(([dial, requested]) => [
                dial,
                { requested, observed: requested, applied: true },
              ]),
            )
          );
        }
        if (fn.name === "pageMorphHold") {
          log.morphHolds?.push(arg);
          return (
            morphAnswer ?? {
              available: false,
              reason: "NOT AVAILABLE: fake page (seam: scene.morphTo*)",
            }
          );
        }
        if (fn.name === "pageSkyCubeAddModel") {
          log.skyCubeCalls?.push(fn.name);
          return (
            skyCubeAnswers?.add ?? {
              added: false,
              reason: "NOT AVAILABLE: fake page (seam: Model.fromGltfAsync)",
            }
          );
        }
        if (fn.name === "pageSkyCubeReadFaces") {
          log.skyCubeCalls?.push(fn.name);
          return (
            skyCubeAnswers?.read ?? {
              available: false,
              reason:
                "NOT AVAILABLE: fake page (seam: manager._webgpuCache.cubemapTexture)",
            }
          );
        }
        // The clock steps read the sun state after each step; the fake has no
        // sun, so it answers no direction (a spec that measures it wraps its own).
        if (fn.name === "pageReadSunState") {
          return { frameNumber: 1, sunDirectionWC: null };
        }
        if (fn.name === "pageSetClock") {
          log.clockSets?.push(arg.iso);
          clockAway = !clockAway;
          return { ok: true, observed: arg.iso };
        }
        // The opt-in page readers (lib/bind-group-layout-census.mjs,
        // lib/device-limits-dial.mjs): canned raw answers, what was asked logged.
        if (fn.name === "pageReadBindGroupLayoutCensus") {
          log.layoutReads?.push(arg);
          return (
            layoutCensus ?? {
              installed: true,
              layouts: {},
              groups: {},
              unlabelled: 0,
              device: { found: true, limits: {} },
            }
          );
        }
        if (fn.name === "pageReadDeviceLimits") {
          log.limitReads?.push(arg);
          return (
            deviceLimits ?? {
              installed: true,
              requests: [],
              device: { found: true, limits: {} },
            }
          );
        }
        // The E-T cells' terminal steps (lib/device-loss-steps.mjs), by name:
        // the frame driver's marker would otherwise answer the render loop.
        if (fn.name === "pageHoldDevice") {
          log.deviceLossCalls?.push(fn.name);
          return deviceHolder;
        }
        if (fn.name === "pageReleaseDeviceHolder") {
          log.deviceLossCalls?.push(fn.name);
          onHolderRelease?.(sandbox);
          return holderRelease;
        }
        if (fn.name === "pageDestroyViewer") {
          log.deviceLossCalls?.push(fn.name);
          onViewerDestroy?.(sandbox);
          return { destroyed: true, threw: null };
        }
        if (fn.name === "pageForceDeviceLoss") {
          log.deviceLossCalls?.push(fn.name);
          return {
            renderer: "webgpu",
            method: "GPUDevice.destroy",
            observed: { reason: "destroyed", message: "fake" },
          };
        }
        if (fn.name === "pageRenderAfterLoss") {
          log.deviceLossCalls?.push(fn.name);
          return {
            framesAttempted: arg?.frames ?? 0,
            throws: 0,
            firstThrows: [],
            terminallyLost: true,
          };
        }
        if (fn.name === "pageReadFrameNumber") {
          return 1;
        }
        if (fn.name === "pageAssignOnmessagePositiveControl") {
          log.controls?.push(true);
          controlled = true;
          return { assigned: true, name: "onmessagePositiveControlHandler" };
        }
        // Lane LINDISSE: the onmessage sentinel and the displacement readback.
        if (src.includes("__onmessageSentinel") && controlled) {
          log.sentinelReads?.push(true);
          return (
            controlRecord ?? {
              installed: true,
              before: null,
              after: {
                type: "function",
                name: "onmessagePositiveControlHandler",
              },
              changed: true,
              assignments: 1,
              stacks: ["at pageAssignOnmessagePositiveControl"],
            }
          );
        }
        if (src.includes("__onmessageSentinel")) {
          log.sentinelReads?.push(true);
          return (
            onmessage ?? {
              installed: true,
              before: null,
              after: null,
              changed: false,
              assignments: 0,
              stacks: [],
            }
          );
        }
        if (src.includes("_webgpuCache") && clockAway) {
          log.evolvedReadbacks?.push(arg);
          const listed = evolvedDisplacements?.[evolvedCalls];
          evolvedCalls++;
          if (listed) {
            return listed;
          }
          return lastT0?.available === true
            ? {
                ...lastT0,
                hash: `${lastT0.hash}-evolved`,
                simulationSeconds: lastT0.simulationSeconds + 30,
              }
            : { available: false, reason: "no fake evolved readback" };
        }
        if (src.includes("_webgpuCache")) {
          log.readbacks?.push(arg);
          const record = displacements[displacementCalls] ?? {
            available: false,
            reason: "no fake readback",
          };
          displacementCalls++;
          lastT0 = record;
          return record;
        }
        // Lane LINDISSE: the PF-1 / PF-2 window E-FFT-ifft runs without --perf.
        // lib/frame-timing-steps.mjs:170-177 (result) and :310 (the pass window): both
        // answers carry the `clockStepSeconds` the window rendered at. The
        // window's arguments are logged (`log.frameTimeWindows`,
        // `log.passCostWindows`) so a spec can read the step and the frame
        // counts each window was asked for.
        if (fn.name === "pageSampleFrameTimes") {
          log.frameTimeWindows?.push(arg);
          return {
            frameMs: [10, 10],
            frames: arg?.frames ?? 0,
            clockStepSeconds: arg?.clockStepSeconds ?? 0,
          };
        }
        if (fn.name === "pageSampleGpuPassCost") {
          log.passCostWindows?.push(arg);
          const canned = answerOf(passCost, { pageIndex, arg });
          return {
            ...(canned ?? { available: false, reason: "fake browser" }),
            clockStepSeconds: arg?.clockStepSeconds ?? 0,
          };
        }
        // The opt-in per-frame pass window: its arguments are logged
        // (`log.passFrameWindows`) and `passFrames` answers it (a value or a
        // function of `{pageIndex, arg}`), else the window's own unavailable
        // shape.
        if (fn.name === "pageSampleGpuPassFrames") {
          log.passFrameWindows?.push(arg);
          const canned = answerOf(passFrames, { pageIndex, arg });
          return {
            ...(canned ?? {
              available: false,
              reason: "fake browser",
              frames: [],
            }),
            clockStepSeconds: arg?.clockStepSeconds ?? 0,
          };
        }
        // Lead addition (Celos, round 5, K5-2): the pipeline-cache readers.
        if (src.includes("pageWaitForPendingPipelines")) {
          log.waits?.push(arg);
          return {
            requested: true,
            available: true,
            pendingAtStart: 5,
            pendingAtEnd: 0,
            pendingMax: 5,
            createdAtEnd: 9,
            framesWaited: 7,
            waitedMs: 70,
            timedOut: false,
          };
        }
        if (src.includes("pageReadPendingPipelines")) {
          return {
            available: true,
            rendererType: rendererNow(),
            pending: pipelines.pending,
            created: 9,
          };
        }
        if (src.includes("performance.now()")) {
          return 100;
        }
        if (src.includes("__armWebGPUDevice")) {
          return { armed: 1, found: 1, total: 1 };
        }
        if (src.includes("stageLandingCellInPage")) {
          stagedPayload = arg;
          let world = { frameNumber: null, renderLoopHold: null };
          try {
            world = JSON.parse(vm.runInContext(WORLD_STAGE_READ, sandbox));
          } catch {
            // A world whose viewer throws on read answers no frame state.
          }
          const asked = answerOf(frameNumberAtStage, {
            pageIndex,
            url: pageUrl,
            renderer: rendererNow(),
          });
          return {
            // The frames the page drew before the stage, and the render-loop
            // hold's record, as the real stage reads them as it starts.
            frameNumberAtStage: asked ?? world.frameNumber ?? 0,
            renderLoopHold: world.renderLoopHold,
            // What the page's graphics context reports (the real stage reads
            // `context.rendererType` and `context.adapter?.info`).
            rendererType: rendererNow(),
            gpuAdapter: adapterNow(),
            // The scene's record of how its context was made, as the real
            // stage returns it (`contextCreation`); see the option.
            contextCreation:
              structuredClone(
                answerOf(contextCreation, {
                  pageIndex,
                  url: pageUrl,
                  renderer: rendererNow(),
                }),
              ) ?? null,
            dials: {
              cloudsEnabled: {
                requested: true,
                observed: true,
                applied: true,
              },
            },
            // A copy: the stage extensions push into the list they are given.
            notApplied: [...notApplied],
          };
        }
        if (src.includes("pageMeasureStartup")) {
          return {
            viewerReadyAtMs: 10,
            stagedAtMs: 20,
            firstFrameAtMs: 30,
            firstCloudFrameAtMs: 40,
            tilesLoadedAtMs: 50,
            frames: 10,
            outcome: "done",
          };
        }
        if (src.includes("__gpuDeviceCensus")) {
          return {
            textures: { created: 0, destroyed: 0 },
            buffers: { created: 0, destroyed: 0 },
            byLabel:
              (typeof censusByLabel === "function"
                ? censusByLabel({ pageIndex })
                : censusByLabel) ?? {},
            compile: { shaderModules: { count: 0, syncMs: 0 } },
          };
        }
        if (
          src.includes("pageReadRendererStatistics") ||
          src.includes("getRendererStatistics")
        ) {
          return { pipelineCache: null, shaderModuleCache: null };
        }
        // The frame driver, answered by name for every page that never dives.
        // A dive page runs the real driver against the dive-gate fake world
        // instead (fixtures/probe-landing-cells-support.mjs, withDiveGateAnswers).
        if (
          src.includes("render(viewer.clock.currentTime)") ||
          src.includes("pageRenderFrames")
        ) {
          return arg?.frames ?? 1;
        }
        if (typeof fn === "string" && fn.includes("leftovers")) {
          return { removed: 3, leftovers: [] };
        }
        if (src.includes("__captureLiveness")) {
          return {
            gateArmed: true,
            deviceLost: lostNow(),
            frameNumber: 1,
          };
        }
        if (src.includes("__webgpuGate")) {
          return { errors: [], deviceLost: lostNow(), armedDevices: 1 };
        }
        throw new Error(`unstubbed evaluate: ${src.slice(0, 100)}`);
      },
      locator(selector) {
        log.selectors.push(selector);
        return {
          async count() {
            return 1;
          },
          nth: () => ({
            async screenshot() {
              return screenshotBytes();
            },
          }),
          async screenshot() {
            return screenshotBytes();
          },
        };
      },
    };
  }

  // A run launched on the fake takes the instant warm-up, never the machine's
  // CPU: every landing spec's fake-browser run goes through this one seam.
  return withInstantWarmUp({
    isConnected() {
      return connected;
    },
    async newContext(options) {
      log.contexts.push(options);
      return {
        async newPage() {
          return makePage();
        },
        async close() {},
      };
    },
    async close() {
      connected = false;
    },
  });
}
