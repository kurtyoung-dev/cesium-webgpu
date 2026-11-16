/**
 * The camera controller's water dive gate as a step sequence: place the camera
 * at a lon/lat, set the water facade's `disableWaterCollision`, wheel-zoom in
 * through the real controller and record, per step, whether the gate allowed
 * the dive and whether the terrain clamp held the camera.
 * @purpose Globe-family dive-gate steps: place the camera, set `globe.water.disableWaterCollision`, wheel-zoom in N notches with Playwright's trusted mouse and settle after each, read the controller's gate (`canDiveAtSurfaceHeight`), `diveDepthMeters` and the camera's height against the terrain clamp floor per step, and turn that record into an allow/refuse receipt (or a reason the record cannot be read); also the landing probe's dive-gate cell page (`runDiveGateCellPage`, step data and the pre-registered gate read from the staged rig's dials) and its verdict (`diveGateVerdict`: the observed gate against the registered one, NOT RUN when unreadable); and a lateral path (`step.lateral`: move the camera across the placement by east / north offsets, read the gate per step with a read that writes nothing (and restores a round-1 facade's `_isDiveActive` latch where one exists), wheel N notches, read the depth again) with its verdict (`diveGatePathVerdict`: one registered allow / refuse per lateral step); each lateral step is placed only after the zoom inertia of the last wheel notch has run out (`waitOutZoomInertia`, `ZOOM_INERTIA_SETTLE_MS`), and a step whose dive depth moved during its idle settle makes the path NOT RUN (`zoom-inertia`).
 * @status ACTIVE
 *
 * WHY THE WHEEL IS NODE-SIDE. The dive is decided inside
 * `ScreenSpaceCameraController`'s zoom handler (`SSCCInputHelpers.js`) and its
 * terrain clamp (`ScreenSpaceCameraController.js`), which only run for input
 * the controller's event aggregator saw. `camera.zoomIn` bypasses both, and a
 * `WheelEvent` built in the page is untrusted and carries no cursor position,
 * so the step uses Playwright's `page.mouse.move` / `page.mouse.wheel`: the
 * same trusted wheel a user produces, delivered through the DOM listeners the
 * controller registered. The page functions below only place the camera and
 * read state; they are self-contained because `page.evaluate` serialises them.
 *
 * WHAT IT READS AND WHAT IT DOES NOT. Gate and depth are read from
 * `globe._water`, never the public `globe.water` accessor: the accessor
 * creates the facade, and the controller itself reads `_water` for the same
 * reason (a facade nobody created has the dive off). Only the placement step
 * touches `globe.water`, because setting `disableWaterCollision` needs it.
 *
 * WHERE CESIUM COMES FROM. The placement imports the Cesium module by URL
 * (`moduleUrl`, default {@link DEFAULT_CESIUM_MODULE_URL}) instead of reading
 * `globalThis.Cesium`: Apps/CesiumViewer, the landing probe's page, exposes
 * only `viewer`. The record names the URL the placement used.
 *
 * THE RECEIPT CARRIES NO VERDICT. It says what the controller did (`gate`
 * "allow" / "refuse" / "mixed", the depth, whether the camera stayed at or
 * above `globeHeight + minimumZoomDistance`), not whether that was expected;
 * a rig or a spec holds the expectation. A record that cannot be read (no
 * facade, no terrain height under the camera, no steps) is a reason, never a
 * receipt.
 *
 * WHY EVERY FRAME IS A WIDGET FRAME. The landing stage stops the viewer's
 * render loop, so the page only renders what the probe drives. The wheel
 * input is consumed, and `scene.globeHeight` refreshed, in
 * `Scene.initializeFrame()` and nowhere else; `scene.render()` alone never
 * does either. The placement therefore drives one widget frame
 * (`initializeFrame()` then `render()`, as `CesiumWidget.prototype.render`
 * does) after `setView`, and the probe's `settle` does the same per frame
 * (`lib/landing-page-frames.mjs`). A record whose camera never moved over the
 * wheel is not a measurement of the gate: it is unreadable (`wheel-unread`).
 *
 * THE LATERAL PATH. After the wheel notches, `step.lateral` moves the camera
 * sideways across the placement: each lateral step puts the camera at the
 * placement lon/lat shifted by an east / north offset in metres (at `height`
 * above the ellipsoid when given, else the camera's current height; the
 * facade and its `disableWaterCollision` are not touched again), settles,
 * reads the gate, then wheels `wheelNotches` (default 0, idle) and reads the
 * dive depth again. The receipt's `lateral` lists, per step, the gate, the
 * terrain height under the camera, the depth before and after the wheel and
 * the latch flag (null on every current engine). A rig pre-registers one allow / refuse per step as
 * `diveGatePathExpected`; {@link diveGatePathVerdict} compares them.
 *
 * THE ZOOM INERTIA. A wheel notch keeps moving the camera after it: the
 * controller re-applies the last wheel movement scaled by `exp(-5 t)` (the
 * default `inertiaZoom` 0.8) until it is under half a pixel, about 0.55 s
 * after the notch. A lateral step placed inside that window can take the
 * inertia's tail at the new pose, and over a pose where the gate allows it
 * counts one more dive step (2.5 m), which moves the gate to its exit band.
 * So no lateral step is placed until {@link ZOOM_INERTIA_SETTLE_MS} have passed
 * since the last wheel notch (a wall-clock wait, `page.waitForTimeout`; each
 * step records how long it waited and how long after the last notch it was
 * placed), and a step whose dive depth changed during its idle settle (the
 * depth read before the placement against the depth read after the settle)
 * makes the path verdict NOT RUN naming the inertia: the gate was read at a
 * depth the path did not set.
 *
 * THE GATE READ, AND WHY IT IS THE PLAIN ONE. Today's gate is stateless
 * (`GlobeWaterDiveGate.js:314-320, 364-367, 409-411`): the 25 m exit band
 * applies only while `diveDepthMeters > 0` or the camera is below local sea
 * level, otherwise the 15 m enter band applies at every check, so a read
 * writes nothing and the same place and state give the same answer however the
 * camera got there. `canDiveAtSurfaceHeight` (`GlobeWater.js:862-864`) is a
 * plain call. Where the gate sat on a facade that latched (a round-1 water
 * engine kept the last answer in `water._isDiveActive` and picked the next
 * read's band from it), a read taken to measure the gate changed the next
 * step's answer; {@link pageReadDiveStateNoLatch} therefore still saves a
 * `_isDiveActive` key before the gate call and restores it after, and
 * records the saved value. On every engine of the Edge job's two arms (MAIN
 * has neither `GlobeWaterDiveGate.js` nor the key, the water engine has the
 * key no more) there is no such key: the read is the plain one and
 * `isDiveActive` is `null`. A `null` is "no latch to guard", NOT a
 * measurement that the engine does not latch; that property (the answer at a
 * pose does not depend on the path to it) is the lateral spec's, measured on
 * the real facade and gate, with a latching gate as its negative control. The
 * wheel notches and the dive depth are the controller's own, and the
 * controller's per-frame clamp read (`ScreenSpaceCameraController.js:552-553`)
 * is a plain read of the stateless gate, so it changes nothing.
 *
 * WHICH EAST. `step.lateral` offsets are metres east and north in the ENU
 * frame of the PLACEMENT point (`lon`, `lat`): the longitude moves by
 * `east / ((N + h) cos(lat))` and the latitude by `north / (M + h)`, with
 * WGS84 radii at the placement latitude, which is that point's true east and
 * north to second order in the offset (about 0.6 m at 2 km at 62 N), and is
 * held for every lateral step (no step is placed relative to the previous
 * one). The camera's heading and pitch are `Camera.setView`'s, relative to the
 * local ENU of the pose it is placed at. This path has nothing to do with the
 * FFT ocean's patch frame (`OceanSurfacePrimitive` transports that frame's
 * east at anchor rebases; the dive gate reads the camera's cartographic
 * position and the tile under it, never a patch east).
 *
 * ENGINE FIELDS READ. `GlobeWater.js:862-864` (`canDiveAtSurfaceHeight`),
 * `GlobeWater.js:1080-1086` (`diveDepthMeters`),
 * `GlobeWaterDiveGate.js:314-320` (`isDiveInProgress`) and `:418-454`
 * (`evaluateDiveAtSurfaceHeight`), the bands `GlobeWaterDiveGate.js:18-35`.
 * MAIN has neither the file nor the key; there the lateral reads give
 * `isDiveActive: null`.
 *
 * @module Tools/visual-regression/lib/globe-dive-gate-steps
 */

import {
  diveGateBranchOf,
  pageReadDiveGateInputs,
} from "./dive-gate-inputs.mjs";

/** Camera-height slack below the clamp floor that still counts as held, in metres. */
export const CLAMP_TOLERANCE_METERS = 0.5;

/**
 * How long after the last wheel notch a lateral step may be placed, in
 * milliseconds: the zoom inertia ends about 0.55 s after a notch (it decays as
 * `exp(-5 t)` from about 7.9 px to under half a pixel); the third water sitting
 * saw no inertia step at 1,123 ms or later.
 */
export const ZOOM_INERTIA_SETTLE_MS = 1000;

/**
 * Wait until `settleMs` have passed since the last wheel notch, by the page's
 * own wall-clock wait. A page without `waitForTimeout` does not wait and says
 * so (the depth check of {@link diveGatePathVerdict} still guards the read).
 *
 * @param {{page: object, lastWheelAt: (number|null), now: () => number,
 *   settleMs: number}} input
 * @returns {Promise<{sinceLastWheelMs: (number|null), waitedMs: number,
 *   waited: boolean, reason?: string}>} `sinceLastWheelMs` is measured after
 *   the wait, at the moment the step is placed.
 */
export async function waitOutZoomInertia({ page, lastWheelAt, now, settleMs }) {
  if (!Number.isFinite(lastWheelAt)) {
    return {
      sinceLastWheelMs: null,
      waitedMs: 0,
      waited: false,
      reason: "no wheel notch before this step",
    };
  }
  const remaining = Math.ceil(settleMs - (now() - lastWheelAt));
  if (remaining <= 0) {
    return {
      sinceLastWheelMs: now() - lastWheelAt,
      waitedMs: 0,
      waited: false,
    };
  }
  if (typeof page.waitForTimeout !== "function") {
    return {
      sinceLastWheelMs: now() - lastWheelAt,
      waitedMs: 0,
      waited: false,
      reason: "the page has no waitForTimeout",
    };
  }
  await page.waitForTimeout(remaining);
  return {
    sinceLastWheelMs: now() - lastWheelAt,
    waitedMs: remaining,
    waited: true,
  };
}

/**
 * An online page whose surface reads within this of 0 m read the bare
 * ellipsoid: the streamed terrain never arrived, so the page is void.
 */
export const STREAMED_TERRAIN_VOID_METERS = 0.5;

/**
 * Where the page's Cesium module is served from. Apps/CesiumViewer does not
 * put a `Cesium` namespace on `globalThis` (only Sandcastle does), so the
 * placement imports the module the way `probe-weather-map.mjs` does; the
 * module is the one the viewer already loaded, so `Cartesian3` is the same
 * class the scene uses.
 */
export const DEFAULT_CESIUM_MODULE_URL = "/Build/CesiumUnminified/index.js";

/** One wheel notch: negative `deltaY` is a scroll up, which zooms in. */
export const DEFAULT_WHEEL_DELTA_Y = -120;

/**
 * Place the camera, set the facade's flag and report the canvas centre the
 * wheel will be aimed at. Runs in the page; the Cesium module is imported
 * from `moduleUrl` (the default is spelled out because `page.evaluate`
 * serialises this function without the module's constants).
 *
 * @param {{lon: number, lat: number, height: number, heading?: number,
 *   pitch?: number, roll?: number, disableWaterCollision: boolean,
 *   moduleUrl?: string}} args
 * @returns {Promise<{ok: boolean, moduleUrl: string, reason?: string,
 *   cursor?: {x: number, y: number}}>}
 */
export async function pagePlaceDiveCamera({
  lon,
  lat,
  height,
  heading = 0,
  pitch = -0.2,
  roll = 0,
  disableWaterCollision,
  moduleUrl = "/Build/CesiumUnminified/index.js",
}) {
  const viewer = /** @type {any} */ (globalThis).viewer;
  const scene = viewer?.scene;
  if (!scene) {
    return {
      ok: false,
      moduleUrl,
      reason: "the page has no viewer.scene",
    };
  }
  let Cesium = null;
  let importError = null;
  try {
    Cesium = await import(moduleUrl);
  } catch (error) {
    importError = error instanceof Error ? error.message : String(error);
  }
  if (!Cesium?.Cartesian3?.fromDegrees) {
    return {
      ok: false,
      moduleUrl,
      reason:
        importError === null
          ? `the Cesium module at ${moduleUrl} has no Cartesian3.fromDegrees`
          : `the Cesium module at ${moduleUrl} could not be imported: ${importError}`,
    };
  }
  const water = scene.globe?.water;
  if (!water) {
    return { ok: false, moduleUrl, reason: "the globe has no water facade" };
  }
  water.disableWaterCollision = disableWaterCollision;
  scene.camera.setView({
    destination: Cesium.Cartesian3.fromDegrees(lon, lat, height),
    orientation: { heading, pitch, roll },
  });
  // One widget frame: with the render loop stopped, a bare `render()` would
  // leave `globeHeight` stale.
  scene.initializeFrame();
  scene.render(viewer.clock?.currentTime);
  const canvas = scene.canvas;
  const rect = canvas.getBoundingClientRect();
  return {
    ok: true,
    moduleUrl,
    cursor: { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 },
  };
}

/**
 * What the controller sees right now. Runs in the page. Reads `_water`, not
 * the public accessor (see the module header).
 *
 * @returns {{waterFacade: boolean, disableWaterCollision: (boolean|null),
 *   cameraHeight: (number|null), globeHeight: (number|null),
 *   minimumZoomDistance: (number|null), gateAllows: (boolean|null),
 *   diveDepthMeters: (number|null)}}
 */
export function pageReadDiveState() {
  const viewer = /** @type {any} */ (globalThis).viewer;
  const scene = viewer?.scene;
  const water = scene?.globe?._water;
  const finiteOrNull = (value) => (Number.isFinite(value) ? value : null);
  const globeHeight = finiteOrNull(scene?.globeHeight);
  const gate = water?.canDiveAtSurfaceHeight;
  return {
    waterFacade: Boolean(water),
    disableWaterCollision: water ? water.disableWaterCollision === true : null,
    cameraHeight: finiteOrNull(scene?.camera?.positionCartographic?.height),
    globeHeight,
    minimumZoomDistance: finiteOrNull(
      scene?.screenSpaceCameraController?.minimumZoomDistance,
    ),
    gateAllows:
      typeof gate === "function" ? gate.call(water, scene.globeHeight) : null,
    diveDepthMeters: finiteOrNull(water?.diveDepthMeters),
  };
}

/**
 * {@link pageReadDiveState} without leaving a trace on a latching facade: where
 * the facade carries a `water._isDiveActive` key (a round-1 water engine
 * wrote it on every gate call) the flag is saved before the call and restored
 * after it; today's gate is stateless and the facade has no such key, so the
 * read is the plain one. Runs in the page. The body repeats `pageReadDiveState`'s
 * because `page.evaluate` serialises one function with no module scope.
 *
 * @returns {{waterFacade: boolean, disableWaterCollision: (boolean|null),
 *   cameraHeight: (number|null), globeHeight: (number|null),
 *   minimumZoomDistance: (number|null), gateAllows: (boolean|null),
 *   diveDepthMeters: (number|null), isDiveActive: (boolean|null)}}
 *   `isDiveActive` is the flag as it stood before the read (`null` where the
 *   facade has no such key: every engine of the Edge job's two arms).
 */
export function pageReadDiveStateNoLatch() {
  const viewer = /** @type {any} */ (globalThis).viewer;
  const scene = viewer?.scene;
  const water = scene?.globe?._water;
  const finiteOrNull = (value) => (Number.isFinite(value) ? value : null);
  const globeHeight = finiteOrNull(scene?.globeHeight);
  const gate = water?.canDiveAtSurfaceHeight;
  const hasLatch = Boolean(water) && "_isDiveActive" in water;
  const saved = hasLatch ? water._isDiveActive : null;
  let gateAllows;
  try {
    gateAllows =
      typeof gate === "function" ? gate.call(water, scene.globeHeight) : null;
  } finally {
    if (hasLatch) {
      water._isDiveActive = saved;
    }
  }
  return {
    waterFacade: Boolean(water),
    disableWaterCollision: water ? water.disableWaterCollision === true : null,
    cameraHeight: finiteOrNull(scene?.camera?.positionCartographic?.height),
    globeHeight,
    minimumZoomDistance: finiteOrNull(
      scene?.screenSpaceCameraController?.minimumZoomDistance,
    ),
    gateAllows,
    diveDepthMeters: finiteOrNull(water?.diveDepthMeters),
    isDiveActive: typeof saved === "boolean" ? saved : null,
  };
}

/**
 * Move the camera to the placement lon/lat shifted by an east / north offset
 * (metres in the placement point's own east-north-up frame, on the WGS84
 * ellipsoid) and leave one widget frame behind. Runs in
 * the page. It does not touch the water facade, so the flag the placement set
 * stands.
 *
 * @param {{lon: number, lat: number, east?: number, north?: number,
 *   height?: (number|null), heading?: number, pitch?: number, roll?: number,
 *   moduleUrl?: string}} args `height` is metres above the ellipsoid; absent,
 *   the camera keeps its current one.
 * @returns {Promise<{ok: boolean, reason?: string, lon?: number,
 *   lat?: number, height?: number}>}
 */
export async function pagePlaceLateralCamera({
  lon,
  lat,
  east = 0,
  north = 0,
  height = null,
  heading = 0,
  pitch = -0.2,
  roll = 0,
  moduleUrl = "/Build/CesiumUnminified/index.js",
}) {
  const viewer = /** @type {any} */ (globalThis).viewer;
  const scene = viewer?.scene;
  if (!scene) {
    return { ok: false, reason: "the page has no viewer.scene" };
  }
  const loaded = await import(moduleUrl).then(
    (module) => ({ module, error: null }),
    (error) => ({
      module: null,
      error: error instanceof Error ? error.message : String(error),
    }),
  );
  const Cesium = loaded.module;
  if (!Cesium?.Cartesian3?.fromDegrees) {
    return {
      ok: false,
      reason:
        loaded.error === null
          ? `the Cesium module at ${moduleUrl} has no Cartesian3.fromDegrees`
          : `the Cesium module at ${moduleUrl} could not be imported: ${loaded.error}`,
    };
  }
  const currentHeight = scene.camera?.positionCartographic?.height;
  const targetHeight = height ?? currentHeight;
  if (!Number.isFinite(targetHeight)) {
    return { ok: false, reason: "the camera has no finite height to keep" };
  }
  // WGS84 radii of curvature at the placement latitude, at the target height.
  const semiMajor = 6378137.0;
  const eccentricitySquared = 0.0066943799901413165;
  const latRad = (lat * Math.PI) / 180;
  const sine = Math.sin(latRad);
  const w = Math.sqrt(1 - eccentricitySquared * sine * sine);
  const primeVertical = semiMajor / w;
  const meridian = (semiMajor * (1 - eccentricitySquared)) / (w * w * w);
  const lonDeg =
    lon +
    ((east / ((primeVertical + targetHeight) * Math.cos(latRad))) * 180) /
      Math.PI;
  const latDeg = lat + ((north / (meridian + targetHeight)) * 180) / Math.PI;
  scene.camera.setView({
    destination: Cesium.Cartesian3.fromDegrees(lonDeg, latDeg, targetHeight),
    orientation: { heading, pitch, roll },
  });
  // One widget frame, so `globeHeight` follows the move (the render loop is
  // stopped on the probe's page).
  const widget = scene;
  widget.initializeFrame();
  widget.render(viewer.clock?.currentTime);
  return { ok: true, lon: lonDeg, lat: latDeg, height: targetHeight };
}

/**
 * Drive one dive step and record it.
 *
 * @param {object} args
 * @param {{evaluate: Function, mouse: {move: Function, wheel: Function}}} args.page
 * @param {object} args.step The step data: `lon`, `lat`, `height`,
 *   `disableWaterCollision`, `wheelNotches`, and optionally `heading`,
 *   `pitch`, `roll`, `wheelDeltaY`, `settleFramesBeforeFirst`,
 *   `settleFramesPerNotch` and `moduleUrl` (where the page imports Cesium
 *   from; {@link DEFAULT_CESIUM_MODULE_URL}).
 * @param {(frames: number) => Promise<unknown>} args.settle Renders that many
 *   frames in the page.
 * @param {() => number} [args.now] The wall clock in milliseconds (the zoom
 *   inertia wait reads it); `Date.now` unless a spec injects one.
 * @returns {Promise<{record: object, outcome: object}>} The record and the
 *   receipt (or the reason it cannot be read) built from it.
 */
export async function runDiveGateSteps({ page, step, settle, now = Date.now }) {
  const {
    wheelNotches,
    wheelDeltaY = DEFAULT_WHEEL_DELTA_Y,
    settleFramesBeforeFirst = 60,
    settleFramesPerNotch = 20,
    moduleUrl = DEFAULT_CESIUM_MODULE_URL,
    lateral = null,
    ...placement
  } = step;
  // When the last wheel notch was given (the zoom inertia runs from it).
  let lastWheelAt = null;
  const record = {
    placement: {
      lon: placement.lon,
      lat: placement.lat,
      height: placement.height,
      disableWaterCollision: placement.disableWaterCollision,
      moduleUrl,
    },
    placed: await page.evaluate(pagePlaceDiveCamera, {
      ...placement,
      moduleUrl,
    }),
    initial: null,
    steps: [],
  };
  if (record.placed.ok === true) {
    // The terrain under the camera has to load before `scene.globeHeight`
    // means anything.
    await settle(settleFramesBeforeFirst);
    record.initial = await page.evaluate(pageReadDiveState);
    // The gate's inputs (lib/dive-gate-inputs.mjs) before the wheel and at
    // the last notch only, so the reads between notches keep their timing.
    record.initialInputs = await page.evaluate(pageReadDiveGateInputs, {
      moduleUrl,
    });
    await page.mouse.move(record.placed.cursor.x, record.placed.cursor.y);
    for (let notch = 0; notch < wheelNotches; notch++) {
      await page.mouse.wheel(0, wheelDeltaY);
      lastWheelAt = now();
      await settle(settleFramesPerNotch);
      record.steps.push({
        notch,
        ...(await page.evaluate(pageReadDiveState)),
      });
    }
    if (wheelNotches > 0) {
      record.lastNotchInputs = await page.evaluate(pageReadDiveGateInputs, {
        moduleUrl,
      });
    }
    if (lateral !== null) {
      const lastRead = record.steps.at(-1) ?? record.initial;
      record.lateral = await runLateralSteps({
        page,
        lateral,
        placement,
        cursor: record.placed.cursor,
        wheelDeltaY,
        settleFramesPerNotch,
        moduleUrl,
        settle,
        now,
        lastWheelAt,
        depthBefore: lastRead?.diveDepthMeters,
      });
    }
  }
  return { record, outcome: buildDiveGateReceipt(record) };
}

/**
 * The lateral steps of a dive step: for each, wait out the zoom inertia of
 * the last wheel notch, place the camera at the placement shifted by the
 * offset, settle, read the gate without latching, wheel the step's notches
 * (none: idle) and read the depth again. Each step records the dive depth read
 * before it was placed (`depthBeforeSettle`) and its inertia wait.
 *
 * @param {object} args
 * @returns {Promise<Array<{label: string, offset: object, placed: object,
 *   inertia: object, depthBeforeSettle: (number|null),
 *   before: (object|null), afterWheel: (object|null)}>>}
 */
async function runLateralSteps({
  page,
  lateral,
  placement,
  cursor,
  wheelDeltaY,
  settleFramesPerNotch,
  moduleUrl,
  settle,
  now,
  lastWheelAt: wheelAtStart,
  depthBefore,
}) {
  const settleFrames = lateral.settleFramesPerStep ?? 30;
  const settleMs = lateral.inertiaSettleMs ?? ZOOM_INERTIA_SETTLE_MS;
  let lastWheelAt = wheelAtStart;
  let depth = Number.isFinite(depthBefore) ? depthBefore : null;
  const entries = [];
  for (const item of lateral.steps ?? []) {
    const offset = {
      east: item.east ?? 0,
      north: item.north ?? 0,
      height: item.height ?? null,
    };
    const inertia = await waitOutZoomInertia({
      page,
      lastWheelAt,
      now,
      settleMs,
    });
    const entry = {
      label: item.label,
      offset,
      inertia,
      depthBeforeSettle: depth,
      placed: await page.evaluate(pagePlaceLateralCamera, {
        lon: placement.lon,
        lat: placement.lat,
        ...offset,
        heading: placement.heading,
        pitch: placement.pitch,
        roll: placement.roll,
        moduleUrl,
      }),
      before: null,
      afterWheel: null,
    };
    if (entry.placed.ok === true) {
      await settle(settleFrames);
      entry.before = await page.evaluate(pageReadDiveStateNoLatch);
      entry.beforeInputs = await page.evaluate(pageReadDiveGateInputs, {
        moduleUrl,
      });
      const notches = item.wheelNotches ?? 0;
      if (notches > 0) {
        await page.mouse.move(cursor.x, cursor.y);
        for (let notch = 0; notch < notches; notch++) {
          await page.mouse.wheel(0, wheelDeltaY);
          lastWheelAt = now();
          await settle(settleFramesPerNotch);
        }
      }
      entry.afterWheel = await page.evaluate(pageReadDiveStateNoLatch);
    }
    // The next step's depth before its settle: the last depth read here.
    const last = entry.afterWheel?.diveDepthMeters;
    depth = Number.isFinite(last) ? last : null;
    entries.push(entry);
  }
  return entries;
}

const unreadable = (reason, detail, cameraHeights = null) => ({
  readable: false,
  reason,
  detail,
  cameraHeights,
});

/** The camera height series of a record: the initial read, then each notch. */
const cameraHeightSeries = (record) =>
  [record.initial, ...(record.steps ?? [])].map((state) =>
    Number.isFinite(state?.cameraHeight) ? state.cameraHeight : null,
  );

/**
 * Turn a dive record into an allow/refuse receipt, or say why it cannot.
 *
 * @param {{placed?: {ok: boolean, reason?: string}, initial?: object|null,
 *   steps?: Array<object>}} record What {@link runDiveGateSteps} recorded.
 * @returns {{readable: true, receipt: object}|{readable: false, reason:
 *   string, detail: string}} The receipt, or the reason it is unreadable.
 */
export function buildDiveGateReceipt(record) {
  if (record?.placed?.ok !== true) {
    return unreadable(
      "placement-failed",
      record?.placed?.reason ?? "the camera was never placed",
    );
  }
  const steps = record.steps ?? [];
  if (steps.length === 0) {
    return unreadable("no-steps", "no wheel notch was recorded");
  }
  const states = [record.initial, ...steps].filter(Boolean);
  if (states.some((state) => state.waterFacade !== true)) {
    return unreadable(
      "no-water-facade",
      "the controller's globe has no `_water` to gate on",
    );
  }
  const cameraHeights = cameraHeightSeries(record);
  const unreadField = (field) =>
    states.some((state) => !Number.isFinite(state[field]));
  if (unreadField("globeHeight")) {
    return unreadable(
      "globe-height-undefined",
      `scene.globeHeight was not a finite number under the camera (camera heights ${JSON.stringify(cameraHeights)} m)`,
      cameraHeights,
    );
  }
  for (const field of ["cameraHeight", "minimumZoomDistance"]) {
    if (unreadField(field)) {
      return unreadable(
        `${field}-undefined`,
        `${field} was not finite`,
        cameraHeights,
      );
    }
  }
  // A camera that never moved over the wheel means the wheel never reached
  // the controller: the gate was not exercised, so nothing here is a reading.
  if (cameraHeights.every((height) => height === cameraHeights[0])) {
    return unreadable(
      "wheel-unread",
      `the camera stayed at ${cameraHeights[0]} m over ${steps.length} notches`,
      cameraHeights,
    );
  }
  if (
    states.some((state) => typeof state.gateAllows !== "boolean") ||
    states.some((state) => !Number.isFinite(state.diveDepthMeters))
  ) {
    return unreadable(
      "gate-readout-missing",
      "the gate or the dive depth could not be read",
    );
  }

  const allowed = steps.filter((step) => step.gateAllows === true).length;
  const gate =
    allowed === steps.length ? "allow" : allowed === 0 ? "refuse" : "mixed";
  const breaches = steps.filter(
    (step) =>
      step.cameraHeight <
      step.globeHeight + step.minimumZoomDistance - CLAMP_TOLERANCE_METERS,
  );
  const diveDepthMax = Math.max(...steps.map((step) => step.diveDepthMeters));
  const globeHeights = steps.map((step) => step.globeHeight);
  return {
    readable: true,
    receipt: {
      gate,
      collisionDisabled: record.placement.disableWaterCollision === true,
      globeHeight: record.initial.globeHeight,
      globeHeightRange: [Math.min(...globeHeights), Math.max(...globeHeights)],
      notches: steps.length,
      clampHeld: breaches.length === 0,
      clampBreaches: breaches.map((step) => step.notch),
      cameraHeights,
      minCameraHeight: Math.min(...steps.map((step) => step.cameraHeight)),
      diveDepthMax,
      diveDepthGrew: diveDepthMax > 0,
      // Depth counted while the gate refused is an engine inconsistency worth
      // a row of its own, so it is reported rather than folded into `gate`.
      depthWhileRefused: gate === "refuse" && diveDepthMax > 0,
      ...(Array.isArray(record.lateral)
        ? { lateral: record.lateral.map(lateralReceiptOf) }
        : {}),
    },
  };
}

/**
 * One lateral step as the receipt lists it. A step that was not placed or
 * read has `gate: null` and null numbers, never a guess.
 *
 * @param {{label?: string, before?: (object|null), afterWheel?: (object|null)}} entry
 * @returns {{label: (string|undefined), gate: ("allow"|"refuse"|null),
 *   globeHeight: (number|null), diveDepthBefore: (number|null),
 *   diveDepthAfter: (number|null), isDiveActive: (boolean|null)}}
 */
function lateralReceiptOf(entry) {
  const before = entry?.before ?? null;
  const numberOrNull = (value) => (Number.isFinite(value) ? value : null);
  return {
    label: entry?.label,
    gate:
      before?.gateAllows === true
        ? "allow"
        : before?.gateAllows === false
          ? "refuse"
          : null,
    globeHeight: numberOrNull(before?.globeHeight),
    diveDepthBefore: numberOrNull(before?.diveDepthMeters),
    diveDepthAfter: numberOrNull(entry?.afterWheel?.diveDepthMeters),
    // The depth read before the step was placed (the last read of the step
    // before it) and how long after the last wheel notch it was placed.
    diveDepthAtPlacement: numberOrNull(entry?.depthBeforeSettle),
    // The gate branch the step's inputs select (lib/dive-gate-inputs.mjs),
    // null when the inputs were not read.
    gateBranch:
      entry?.beforeInputs === undefined || entry?.beforeInputs === null
        ? null
        : diveGateBranchOf(entry.beforeInputs).branch,
    msSinceLastWheel: numberOrNull(entry?.inertia?.sinceLastWheelMs),
    inertiaWaitedMs: numberOrNull(entry?.inertia?.waitedMs),
    isDiveActive:
      typeof before?.isDiveActive === "boolean" ? before.isDiveActive : null,
  };
}

/** The gate answers a rig may pre-register for a dive page. */
export const DIVE_GATE_EXPECTATIONS = Object.freeze(["allow", "refuse"]);

/** What a gate-only cell's frame compare reads as, wherever a reader looks. */
export const GATE_ONLY_FRAMES_REASON = "not-comparable: gate-only cell";

/**
 * The mark a rig that declares `frames: "gate-only"` puts on its pages: the
 * frame compare (dive against control, WebGL against WebGPU, base against tip)
 * is removed, and the mark says so and whose declaration removed it, so a
 * byte-identical pair is not read as a pass of anything visual. A rig that
 * declares nothing has no mark (null) and its frames stay comparable. Pure.
 *
 * @param {{id?: string, frames?: string}} [rig]
 * @returns {{comparable: false, removed: string, reason: string,
 *   declaredBy: string}|null}
 */
export function framesMarkOf(rig) {
  if (rig?.frames !== "gate-only") {
    return null;
  }
  return {
    comparable: false,
    removed: "frame-compare",
    reason: GATE_ONLY_FRAMES_REASON,
    declaredBy: `rig ${rig.id ?? "(unnamed)"} frames: "gate-only"`,
  };
}

/**
 * One dive-gate cell page: the step data, the collision flag and the
 * pre-registered gate come from the staged rig's dials (`diveGateStep`,
 * `diveCollisionDisabled`, `diveGateExpected`, `diveGatePathExpected` (one
 * allow / refuse per lateral step, carried as `expectedPath`, null when the
 * rig has none); a cell's variant lays the flag and the expectations over
 * the rig's own), the wheel is driven through
 * {@link runDiveGateSteps}, and the receipt lands in the page record.
 *
 * A rig that carries no step data yields an unreadable outcome (a NOT RUN
 * verdict), never a thrown error, so one mis-declared cell does not hide the
 * other pages of the run.
 *
 * @param {object} input
 * @param {object} input.page The Playwright page (or a stub with the same
 *   `evaluate` and `mouse`).
 * @param {{dials?: object}} input.rig The rig this page staged (variant dials
 *   already laid over it).
 * @param {(frames: number) => Promise<unknown>} input.settle
 * @param {() => number} [input.now] The wall clock in milliseconds (see
 *   {@link runDiveGateSteps}).
 * @returns {Promise<{diveGate: {step: (object|null), record: (object|null),
 *   outcome: object, expected: (string|null), frames: (object|null)}}>}
 */
export async function runDiveGateCellPage({
  page,
  rig,
  settle,
  now = Date.now,
}) {
  const dials = rig?.dials ?? {};
  const expected = Object.hasOwn(dials, "diveGateExpected")
    ? dials.diveGateExpected
    : null;
  const expectedPath = Object.hasOwn(dials, "diveGatePathExpected")
    ? dials.diveGatePathExpected
    : null;
  const data = dials.diveGateStep;
  const frames = framesMarkOf(rig);
  if (data === null || typeof data !== "object") {
    return {
      diveGate: {
        step: null,
        record: null,
        expected,
        expectedPath,
        frames,
        outcome: unreadable(
          "step-missing",
          `rig ${rig?.id ?? "(unnamed)"} carries no diveGateStep dial`,
        ),
      },
    };
  }
  const step = {
    ...data,
    disableWaterCollision: dials.diveCollisionDisabled === true,
  };
  const { record, outcome } = await runDiveGateSteps({
    page,
    step,
    settle,
    now,
  });
  return {
    diveGate: { step, record, outcome, expected, expectedPath, frames },
  };
}

/**
 * The verdict of a dive-gate page: the gate the controller showed against the
 * gate the cell registered. The id is the page's, suffixed `:dive-gate`.
 *
 * A page with no `diveGate` has no verdict (null). An outcome that cannot be
 * read, or a page whose rig registered no allow / refuse, is NOT RUN, which
 * fails the run: a requested measurement that did not happen is not a pass.
 * `clampHeld` rides along for the reader; the pass is the gate alone. A page
 * of a gate-only cell (the rig declared `frames: "gate-only"`) carries
 * `frames`, the mark that its frame compare was removed.
 * `clockHeld` says whether the stage read back the rig's pinned instant,
 * frozen (null when the page record carries no stage clock): a frame lit by
 * the wall clock is not the scene the rig declared.
 *
 * @param {string} id The page's id.
 * @param {{diveGate?: object, stage?: {clock?: object}}} record A page record.
 * @returns {object|null}
 */
export function diveGateVerdict(id, record) {
  const verdict = gateVerdictOf(id, record);
  if (verdict === null) {
    return null;
  }
  // On the entry itself, so a reader of the verdict sees that this cell's
  // frames were removed from the compare; the gate fields are untouched.
  const frames = record.diveGate.frames ?? null;
  return {
    ...verdict,
    clockHeld: stageClockHeld(record?.stage?.clock),
    ...(frames === null ? {} : { frames }),
  };
}

/**
 * Whether a stage clock record holds the instant the rig pinned: requested,
 * read back equal, and frozen. Pure.
 *
 * @param {{requested?: string|null, observed?: string, frozen?: boolean}} [clock]
 * @returns {boolean|null}
 */
export function stageClockHeld(clock) {
  if (clock === null || typeof clock !== "object") {
    return null;
  }
  return (
    typeof clock.requested === "string" &&
    clock.observed === clock.requested &&
    clock.frozen === true
  );
}

function gateVerdictOf(id, record) {
  const dive = record?.diveGate;
  if (!dive) {
    return null;
  }
  const verdictId = `${id}:dive-gate`;
  const expected = dive.expected ?? null;
  const outcome = dive.outcome;
  if (outcome?.readable !== true) {
    return {
      id: verdictId,
      pass: false,
      notRun: true,
      expected,
      observed: null,
      clampHeld: null,
      cameraHeights: outcome?.cameraHeights ?? null,
      reason: `${outcome?.reason ?? "no-outcome"}: ${outcome?.detail ?? "the dive was not read"}`,
    };
  }
  const { receipt } = outcome;
  if (!DIVE_GATE_EXPECTATIONS.includes(expected)) {
    return {
      id: verdictId,
      pass: false,
      notRun: true,
      expected,
      observed: receipt.gate,
      clampHeld: receipt.clampHeld,
      cameraHeights: receipt.cameraHeights,
      reason: `expected-gate-missing: the rig registered ${JSON.stringify(expected)}, not allow or refuse`,
    };
  }
  // The gate is judged only where the surface under the camera is the one the
  // cell was placed over: a gate read over the wrong ground says nothing about
  // the controller.
  const height = receipt.globeHeight;
  const window = dive.step?.globeHeightWindow ?? null;
  const voidReason =
    record?.network === "online" &&
    Math.abs(height) < STREAMED_TERRAIN_VOID_METERS
      ? `terrain-not-streamed: globeHeight ${height} m on an online page is the bare ellipsoid; the page is void, not a pass`
      : window !== null && !(height >= window.min && height <= window.max)
        ? `globe-height-off-window: globeHeight ${height} m is outside the registered [${window.min}, ${window.max}] m; a rig finding (a mislocated point), not the controller's`
        : null;
  if (voidReason !== null) {
    return {
      id: verdictId,
      pass: false,
      notRun: true,
      expected,
      observed: receipt.gate,
      clampHeld: receipt.clampHeld,
      cameraHeights: receipt.cameraHeights,
      globeHeight: height,
      globeHeightWindow: window,
      reason: voidReason,
    };
  }
  return {
    id: verdictId,
    pass: receipt.gate === expected,
    globeHeightWindow: window,
    expected,
    observed: receipt.gate,
    clampHeld: receipt.clampHeld,
    collisionDisabled: receipt.collisionDisabled,
    globeHeight: receipt.globeHeight,
    cameraHeights: receipt.cameraHeights,
    notches: receipt.notches,
    diveDepthMax: receipt.diveDepthMax,
    depthWhileRefused: receipt.depthWhileRefused,
  };
}

/**
 * A lateral step's `globeHeightWindow` as absolute metres above the
 * ellipsoid. A geoid window is shifted by `geoidMeters`; with that unread it
 * cannot be resolved.
 *
 * @param {{relativeTo?: string, min: number, max: number}} window
 * @param {number|null} geoidMeters
 * @returns {{ok: true, min: number, max: number}|{ok: false, reason: string}}
 */
function resolveGlobeHeightWindow(window, geoidMeters) {
  if (window.relativeTo === "ellipsoid") {
    return { ok: true, min: window.min, max: window.max };
  }
  if (window.relativeTo === "geoid") {
    if (!Number.isFinite(geoidMeters)) {
      return { ok: false, reason: "the geoid was not read" };
    }
    return {
      ok: true,
      min: geoidMeters + window.min,
      max: geoidMeters + window.max,
    };
  }
  return {
    ok: false,
    reason: `the window is relative to ${JSON.stringify(window.relativeTo)}, not "geoid" or "ellipsoid"`,
  };
}

/**
 * The verdict of a lateral dive-gate path: each lateral step's gate against
 * the allow / refuse the rig registered for it (`diveGatePathExpected`,
 * carried as `diveGate.expectedPath`). The id is the page's, suffixed
 * `:dive-gate-path`.
 *
 * A page with no registered path has no verdict (null). It passes only when
 * every step's gate equals its expectation. It is NOT RUN, which fails the
 * run, when the outcome cannot be read, the registered path does not match
 * the steps, a step's gate was not read, a step's dive depth moved during its
 * idle settle (`zoom-inertia`), or a step's terrain height is
 * outside its `globeHeightWindow` (a window relative to the geoid needs
 * `geoidMeters`).
 *
 * @param {string} id The page's id.
 * @param {{diveGate?: object}} record A page record.
 * @param {{geoidMeters?: (number|null)}} [options] The geoid undulation at
 *   the placement, in metres, when it was read.
 * @returns {object|null}
 */
export function diveGatePathVerdict(id, record, { geoidMeters = null } = {}) {
  const dive = record?.diveGate;
  const expectedPath = dive?.expectedPath ?? null;
  if (!dive || expectedPath === null) {
    return null;
  }
  const verdictId = `${id}:dive-gate-path`;
  const notRun = (reason, rows = null) => ({
    id: verdictId,
    pass: false,
    notRun: true,
    expected: expectedPath,
    observed: null,
    steps: rows,
    reason,
  });
  const outcome = dive.outcome;
  if (outcome?.readable !== true) {
    return notRun(
      `${outcome?.reason ?? "no-outcome"}: ${outcome?.detail ?? "the dive was not read"}`,
    );
  }
  const lateral = outcome.receipt.lateral;
  if (!Array.isArray(lateral) || lateral.length === 0) {
    return notRun("lateral-missing: the receipt lists no lateral step");
  }
  if (
    !Array.isArray(expectedPath) ||
    expectedPath.length !== lateral.length ||
    expectedPath.some((gate) => !DIVE_GATE_EXPECTATIONS.includes(gate))
  ) {
    return notRun(
      `expected-path-malformed: the rig registered ${JSON.stringify(expectedPath)} for ${lateral.length} lateral steps; it needs one allow or refuse each`,
    );
  }
  const windows = dive.step?.lateral?.steps ?? [];
  const unread = [];
  const rows = lateral.map((entry, index) => {
    const label = entry.label ?? `step ${index}`;
    const expected = expectedPath[index];
    const window = windows[index]?.globeHeightWindow ?? null;
    const row = {
      label,
      expected,
      observed: entry.gate,
      globeHeight: entry.globeHeight,
      isDiveActive: entry.isDiveActive,
      globeHeightWindow: window,
      pass: entry.gate === expected,
    };
    if (entry.gate !== "allow" && entry.gate !== "refuse") {
      unread.push(`step "${label}": the gate was not read`);
    } else if (
      Number.isFinite(entry.diveDepthAtPlacement) &&
      Number.isFinite(entry.diveDepthBefore) &&
      entry.diveDepthBefore !== entry.diveDepthAtPlacement
    ) {
      // No wheel is given during a step's settle, so a depth that moved there
      // came from the zoom inertia (or another camera input): the gate was
      // read at a depth the path did not set.
      unread.push(
        `zoom-inertia: step "${label}": the dive depth moved from ${entry.diveDepthAtPlacement} m to ${entry.diveDepthBefore} m during the idle settle (placed ${entry.msSinceLastWheel ?? "an unknown number of"} ms after the last wheel notch), so the gate was read at a depth the path did not set`,
      );
    } else if (window !== null) {
      const resolved = resolveGlobeHeightWindow(window, geoidMeters);
      if (!resolved.ok) {
        unread.push(`step "${label}": ${resolved.reason}`);
      } else if (
        !Number.isFinite(entry.globeHeight) ||
        entry.globeHeight < resolved.min ||
        entry.globeHeight > resolved.max
      ) {
        unread.push(
          `globe-height-off-window: step "${label}" globeHeight ${entry.globeHeight} m is outside [${resolved.min}, ${resolved.max}] m; a rig finding (a mislocated point), not the controller's`,
        );
      }
    }
    return row;
  });
  if (unread.length > 0) {
    return notRun(unread.join("; "), rows);
  }
  return {
    id: verdictId,
    pass: rows.every((row) => row.pass),
    expected: expectedPath,
    observed: rows.map((row) => row.observed),
    steps: rows,
  };
}
