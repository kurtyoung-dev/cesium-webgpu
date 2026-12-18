/**
 * The landing stage's declarations and its renderer check: the dials a rig may
 * name (and the values the enumerated ones take), and the refusal for a page
 * that ran on another renderer than the probe asked for.
 * @purpose Companion of lib/landing-cell-stage.mjs: the dial vocabulary (the scene, globe, water and step dial lists, the values `imagery`, `terrain`, `globeMaterial`, `waterOceanIfftKernel` and `sceneMode` accept, the wave-epoch pattern and the pending-pipeline wait defaults), and `refuseRendererMismatch`, the pure refusal a WebGPU-only probe throws (as a `renderer-mismatch` ProbeRefusal carrying the page's adapter, its context's creation record, the armed device count and its console errors) for a page whose stage read another renderer. The stage re-exports every name, so no caller changed.
 * @status ACTIVE
 *
 * WHY A COMPANION. `lib/landing-cell-stage.mjs` is the page function and the
 * Node side that builds its payload and stages a page; the page function must
 * stay one self-contained function (`page.evaluate` serialises it), so it
 * cannot move. What can move is what has no page side: the lists of names a
 * rig is checked against and the refusal built from the stage's answer. Every
 * declaration and the function below are the stage's own text, moved without a
 * change; `lib/landing-stage-extensions.mjs` is the sibling that holds the
 * water dials' extension.
 *
 * THE G-BUFFER NORMAL OVERLAY. `debugShowGBufferNormals` (a boolean) sets
 * `scene.debugShowGBufferNormals`, the scene's own switch for the WebGPU overlay
 * that shows the normal-roughness target instead of the colour, and is read
 * back from the scene like any scene dial.
 *
 * THE ADAPTER AND THE CONTEXT'S CREATION. The answer carries `gpuAdapter` (the
 * adapter's vendor, architecture, device and description on a WebGPU context;
 * `{available: false, reason}` on WebGL, or on a context whose adapter exposes
 * no info: never an invented value) and `contextCreation` (the scene's own
 * record of the renderer asked for, the attempts and the fallback with the
 * stage that failed, or null on a build without it), so a report says which
 * GPU the page ran on and, for a page that ran on another renderer than the
 * one asked for, what the page itself can say about why.
 *
 * THE FALLBACK FLAG. `gpuAdapter` also carries `isFallbackAdapter`: the
 * adapter's own flag for a software or fallback adapter (a number taken on one
 * is not a hardware number), read from the adapter's info on current builds and
 * from the adapter on older ones, and `null` where neither exposes it. It is
 * never guessed from the adapter's name; the receipt's `gpuAdapters` entries
 * carry it too.
 *
 * @module Tools/visual-regression/lib/landing-stage-contract
 */

import { ProbeRefusal } from "./probe-refusal.mjs";

/** Dials this module applies on the scene. */
export const LANDING_SCENE_DIALS = Object.freeze([
  "highDynamicRange",
  "msaaSamples",
  "skyBoxShow",
  "skyAtmosphereShow",
  "skyAtmosphereMultipleScattering",
  "sunShow",
  "moonShow",
  "backgroundColor",
  "useDefaultRenderLoop",
  "pinClock",
  "cameraInputs",
  "enableSSR",
  "deferredLighting",
  "ssrReflectionStrength",
  "debugShowGBufferNormals",
  "sceneMode",
  "aerialPerspective",
  "unifiedLinearHdr",
]);

/** Dials this module applies on the globe and its imagery and terrain. */
export const LANDING_GLOBE_DIALS = Object.freeze([
  "globeEnableLighting",
  "globeShow",
  "globeBaseColor",
  "globeShowWaterEffect",
  "showGroundAtmosphere",
  "removeImageryLayers",
  "imagery",
  "terrain",
  "globeMaterial",
  "globeFragmentDebug",
]);

/**
 * Dials this module applies on the water (globe flags, the water tier and the
 * ocean's pinned wave epoch).
 */
export const LANDING_WATER_DIALS = Object.freeze([
  "globalWaterMask",
  "lakeWaterMask",
  "riverWaterMask",
  "enableEnhancedOcean",
  "waterQualityPreset",
  "waterSimulationEpoch",
  "waterOceanEnabled",
  "waterOceanIfftKernel",
]);

/** The instant form `waterSimulationEpoch` takes (the rig clock's form). */
export const WATER_SIMULATION_EPOCH_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

/**
 * The defaults of the `waitForPendingPipelines` stage option (round 5, K5-2):
 * give up after `deadlineMs` of page time or `maxFrames` frames, and call the
 * cache drained only after `settleReads` consecutive reads of 0 pending with at
 * least one frame rendered (a cache that has not been asked for a pipeline yet
 * also reads 0).
 */
export const PIPELINE_WAIT_DEFAULTS = Object.freeze({
  deadlineMs: 60_000,
  maxFrames: 3600,
  settleReads: 3,
});

/** Dials step pieces consume; the stage passes over them. */
export const LANDING_STEP_DIALS = Object.freeze([
  "resizeLadder",
  "settleFramesPerStep",
  "swaps",
  "clockSteps",
  "tierSwitch",
  "diveGateStep",
  "diveCollisionDisabled",
  "diveGateExpected",
  "morphHold",
  "skyCubeModel",
  "cameraSteps",
  "diveGatePathExpected",
  "frameSequence",
  "deviceWithoutFeatures",
]);

/** The values `imagery` and `terrain` accept. */
export const LANDING_IMAGERY_VALUES = Object.freeze(["naturalEarth", "none"]);
export const LANDING_TERRAIN_VALUES = Object.freeze(["ellipsoid"]);
/** The values `globeMaterial` accepts: a built-in material type, or none. */
export const LANDING_GLOBE_MATERIAL_VALUES = Object.freeze([
  "WaterMask",
  "Grid",
  "none",
]);

/** The values `waterOceanIfftKernel` accepts: the facade's own two kernels. */
export const LANDING_IFFT_KERNEL_VALUES = Object.freeze([
  "stockham",
  "pingpong",
]);
/** The values `sceneMode` accepts: `SceneMode` names the dial can morph to. */
export const LANDING_SCENE_MODE_VALUES = Object.freeze([
  "SCENE3D",
  "SCENE2D",
  "COLUMBUS_VIEW",
]);

/**
 * Refuse a page that ran on another renderer than the one the probe asked for
 * (a WebGPU-only probe whose page fell back to WebGL measures nothing it was
 * asked about). Pure. The refusal carries what the page can say about why: the
 * renderer the stage read, the adapter, the scene's record of how its context
 * was created (the attempts and the fallback with the stage that failed), the
 * number of devices the error gate armed and the page's console errors, so a
 * reader need not re-run the page.
 *
 * @param {object} args
 * @param {string} args.label Names the page in the message (session, rig).
 * @param {string} [args.requested] The renderer the probe asked for.
 * @param {{rendererType?: string|null, gpuAdapter?: object,
 *   contextCreation?: object|null}} args.staged The stage's answer.
 * @param {object|null} [args.armed] The error gate's arming answer.
 * @param {string[]} [args.pageErrors] The page's console error texts.
 * @throws {ProbeRefusal} `renderer-mismatch` when the stage read another one.
 */
export function refuseRendererMismatch({
  label,
  requested = "webgpu",
  staged,
  armed = null,
  pageErrors = [],
}) {
  const observed = staged?.rendererType ?? null;
  if (observed === requested) {
    return;
  }
  throw new ProbeRefusal(
    "renderer-mismatch",
    `${label}: asked for ${requested}, the page ran on ${observed ?? "an unknown renderer"}` +
      (staged?.contextCreation?.fallback
        ? ` (fell back at ${staged.contextCreation.fallback.stage}: ${staged.contextCreation.fallback.message})`
        : ""),
    {
      label,
      requested,
      observed,
      gpuAdapter: staged?.gpuAdapter ?? null,
      contextCreation: staged?.contextCreation ?? null,
      armed,
      pageErrors,
    },
  );
}
