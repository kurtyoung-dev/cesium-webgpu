// landing-cell-stage.spec.mjs - lane KT round 2 (Nurn). Pure Node: no browser, no GPU.
//
// @purpose Exercises landing-cell-stage.mjs in Node against real rigs and synthetic payloads, asserting payload construction, dial vocabulary and partition, the globeMaterial dial and the cloudsEnabled derivation, the stage answer's gpuAdapter (with its isFallbackAdapter flag), contextCreation, frameNumberAtStage and renderLoopHold, the debugShowGBufferNormals scene dial, the renderer-mismatch refusal and the stage's re-exports of what moved to lib/landing-stage-contract.mjs (S12, with inertness mutants of the adapter read, the fallback flag, the overlay dial and the re-export); the dial-application, ocean, kernel and mode groups live in the sibling parts.
// @status ACTIVE
//
// Written from BEHAVIOUR_CELOS.md covering behaviours S1, S2, S3, S4, and S5.
// The S4 terrain cases marked ROUND 3 are the lead's addition for Ettenmoors pass 2 (N-2).
// S8 (the FFT-ocean dial, DX-KIT-WATER-OCEAN-DIAL, and the globeShow and SSR
// scene dials) is the lane A salvage lead's addition (Andustar).
// S6 (the wave-epoch dial, K5-1) and S7 (the pending-pipeline wait, K5-2) are
// the lead's ROUND 5 additions (Celos), written from the seat's item text.
// S9 (the waterOceanIfftKernel and sceneMode dials) is lane LINDISSE's addition (Zimrahin).
// S10 (the 2D and Columbus identity rigs stage the mode, then their pinned camera) is lane TAR-ALDARION's A2 addition.
// S11 (the globeFragmentDebug dial) is the 2D / Columbus banding lane's addition (Ibal).
// Base: a999954e2b. Drives real exported functions with Node-compatible fakes.
//
// SPLIT BY CONCERN (row DX-KIT-LANDING-SPECS-OVER-SIZE): this file keeps S1, S2, S2b, the globeMaterial cases of S8 and S3;
// the other groups live in landing-cell-stage-page-dials, landing-cell-stage-epoch-pipelines, landing-cell-stage-ocean-dials, landing-cell-stage-kernel-mode, landing-cell-stage-identity-debug
// (.spec.mjs), which share fixtures/landing-cell-stage-support.mjs. Test names and bodies are unchanged.

import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { importMutated } from "./lib/import-mutated.mjs";
import * as contract from "./lib/landing-stage-contract.mjs";
import * as stageModule from "./lib/landing-cell-stage.mjs";
import {
  landingStagePayload,
  refuseRendererMismatch,
  stageLandingCellInPage,
} from "./lib/landing-cell-stage.mjs";
import { ProbeRefusal } from "./lib/probe-refusal.mjs";
import { loadRigs, rigById } from "./lib/rig-registry.mjs";
import { LANDING_CELLS } from "./probe-landing-cells.mjs";
import { WATER_SCENE_DIALS } from "./lib/water-scene-dials.mjs";
import { isSyntheticTerrainSpec } from "./lib/synthetic-terrain-provider.mjs";
import { SUBJECT_DIALS } from "./lib/landing-subject-dials.mjs";
import {
  FAKE_CESIUM_MODULE_SOURCE,
  FAKE_CESIUM_URL,
  STAGE_MODULE,
  createFakeViewer,
} from "./fixtures/landing-cell-stage-support.mjs";

test.afterEach(() => {
  delete globalThis.viewer;
  delete globalThis.__cloudProbe;
  delete globalThis._webgpuGlobeDebugMode;
  delete globalThis.__webgpuGlobeFragmentDebugRegistry;
  delete globalThis.__landingRenderLoopHold;
});

// -----------------------------------------------------------------------------
// S1: landingStagePayload payload round-tripping and dial partitioning
// -----------------------------------------------------------------------------

/**
 * The payload categories a rig dial lands in, by name: the stage's own and
 * the extensions of lib/landing-stage-extensions.mjs.
 */
function dialCategories(rig, payload, dialKey) {
  const lands = {
    scene: dialKey in payload.scene,
    globe: dialKey in payload.globe,
    water: dialKey in payload.water,
    volumetric: dialKey in payload.volumetric,
    stepDials: payload.stepDials.includes(dialKey),
    cloudsEnabled:
      (dialKey === "cloudsEnabled" || dialKey === "enableVolumetric") &&
      payload.cloudsEnabled !== null,
    fog: dialKey in (payload.fog ?? {}),
    // The water and scene dials (payload.waterScene) and an object-valued
    // synthetic terrain (payload.syntheticTerrain).
    waterScene:
      WATER_SCENE_DIALS.includes(dialKey) &&
      dialKey in (payload.waterScene ?? {}),
    syntheticTerrain:
      dialKey === "terrain" &&
      isSyntheticTerrainSpec(rig.dials.terrain) &&
      payload.syntheticTerrain !== null &&
      payload.syntheticTerrain !== undefined,
    // The TAA dials (payload.taaDials, lib/taa-dials.mjs), polylines
    // (payload.polylines, lib/landing-polyline-dial.mjs) and flat quads
    // (payload.flatQuads, lib/landing-quad-dial.mjs).
    taaDials: dialKey in (payload.taaDials ?? {}),
    polylines: dialKey === "polylines" && Array.isArray(payload.polylines),
    flatQuads: dialKey === "flatQuads" && Array.isArray(payload.flatQuads),
    // The subjects (payload.subjects, lib/landing-subject-dials.mjs).
    subjects:
      SUBJECT_DIALS.includes(dialKey) && dialKey in (payload.subjects ?? {}),
    horizon3Dials: dialKey in (payload.horizon3Dials ?? {}),
    // The frame-sequence stage dials (payload.sequenceDials,
    // lib/frame-sequence-dials.mjs): scene switches the extension sets once,
    // after the stage's own dials, and reads back from the engine.
    sequenceDials: dialKey in (payload.sequenceDials ?? {}),
    // The engine switch dials a rig carries (payload.switchDials,
    // lib/landing-switch-dials.mjs): a list of page dials, each naming the
    // rig dial it sets.
    switchDials: (payload.switchDials ?? []).some(
      (dial) => dial.name === dialKey,
    ),
  };
  return Object.keys(lands).filter((name) => lands[name]);
}

/** A rig dial lands in exactly one payload category. */
function assertOneCategory(rig, payload, dialKey) {
  const count = dialCategories(rig, payload, dialKey).length;
  assert.equal(
    count,
    1,
    `rig ${rig.id} dial ${dialKey} must land in exactly one category (got ${count})`,
  );
}

test("S1: landingStagePayload returns JSON-round-trippable payload for every LANDING_CELLS rig", async () => {
  const rigs = await loadRigs();
  for (const [cellName, cell] of Object.entries(LANDING_CELLS)) {
    const rig = rigById(rigs, cell.rig);
    assert.ok(
      rig,
      `rig ${cell.rig} for cell ${cellName} must exist in rig registry`,
    );
    const payload = landingStagePayload(rig);
    const roundTripped = JSON.parse(JSON.stringify(payload));
    assert.deepEqual(
      roundTripped,
      payload,
      `payload for cell ${cellName} (${cell.rig}) must round-trip through JSON`,
    );
  }
});

test("S1: every rig dial lands in exactly one of scene, globe, water, volumetric, stepDials, cloudsEnabled (or its spelling enableVolumetric), fog, the water and scene dials, the synthetic terrain or the subjects", async () => {
  const rigs = await loadRigs();
  const testedRigIds = new Set();
  for (const cell of Object.values(LANDING_CELLS)) {
    if (testedRigIds.has(cell.rig)) {
      continue;
    }
    testedRigIds.add(cell.rig);
    const rig = rigById(rigs, cell.rig);
    assert.ok(rig, `rig ${cell.rig} must exist`);
    const payload = landingStagePayload(rig);
    for (const dialKey of Object.keys(rig.dials ?? {})) {
      assertOneCategory(rig, payload, dialKey);
    }
  }
});

test("S1: a switch dial a rig carries lands in the switch dials alone, and a switch dial in two categories or in none fails the partition", async () => {
  const rigs = await loadRigs();
  // The rigs of the landing cells whose payload sets an engine switch.
  const carrying = [
    ...new Set(Object.values(LANDING_CELLS).map((cell) => cell.rig)),
  ]
    .map((id) => rigById(rigs, id))
    .map((rig) => ({ rig, payload: landingStagePayload(rig) }))
    .filter(({ payload }) => (payload.switchDials ?? []).length > 0);
  // The river rig, by name: it carries the flow-advection switch itself.
  assert.deepEqual(
    carrying
      .filter(({ rig }) => rig.id === "river-flow-raster-st-lawrence")
      .map(({ payload }) => payload.switchDials.map((dial) => dial.name)),
    [["switchFlowAdvection"]],
  );
  for (const { rig, payload } of carrying) {
    const switchDials = payload.switchDials.map((dial) => dial.name);
    for (const dialKey of switchDials) {
      assert.ok(
        Object.hasOwn(rig.dials, dialKey),
        `${rig.id}: ${dialKey} is a dial of the rig`,
      );
      assert.deepEqual(
        dialCategories(rig, payload, dialKey),
        ["switchDials"],
        `${rig.id} ${dialKey}`,
      );
      assertOneCategory(rig, payload, dialKey);
      // The same dial also among the scene dials: two categories.
      const twice = {
        ...payload,
        scene: { ...payload.scene, [dialKey]: rig.dials[dialKey] },
      };
      assert.deepEqual(dialCategories(rig, twice, dialKey), [
        "scene",
        "switchDials",
      ]);
      assert.throws(
        () => assertOneCategory(rig, twice, dialKey),
        (error) =>
          error instanceof assert.AssertionError && /got 2/.test(error.message),
        `${rig.id} ${dialKey} in two categories`,
      );
      // The dial gone from the payload: no category.
      const { switchDials: _dropped, ...none } = payload;
      assert.deepEqual(dialCategories(rig, none, dialKey), []);
      assert.throws(
        () => assertOneCategory(rig, none, dialKey),
        (error) =>
          error instanceof assert.AssertionError && /got 0/.test(error.message),
        `${rig.id} ${dialKey} in no category`,
      );
    }
  }
});

// -----------------------------------------------------------------------------
// S2: vocabulary, imagery/terrain values, and camera validation
// -----------------------------------------------------------------------------

test("S2: rig with dial outside stage vocabulary throws ProbeRefusal naming the dial", () => {
  const rig = {
    id: "unsupported-dial-rig",
    dials: { unsupportedCustomDial: true },
  };
  assert.throws(
    () => landingStagePayload(rig),
    (err) => {
      assert.ok(
        err instanceof ProbeRefusal,
        "must throw ProbeRefusal for unsupported dial",
      );
      assert.equal(err.reason, "rig-dial-unsupported");
      assert.ok(
        err.message.includes("unsupportedCustomDial"),
        "error message must name the unsupported dial",
      );
      assert.ok(
        Array.isArray(err.details?.unsupported) &&
          err.details.unsupported.includes("unsupportedCustomDial"),
        "details.unsupported must name the unsupported dial",
      );
      return true;
    },
  );
});

test("S2: cloud dial matching /^cloud[A-Z]/ is admitted into volumetric rather than refused", () => {
  const rig = {
    id: "custom-cloud-rig",
    dials: { cloudCustomParam: 42 },
  };
  const payload = landingStagePayload(rig);
  assert.equal(payload.volumetric.cloudCustomParam, 42);
});

test("S2: rig with unsupported imagery value throws ProbeRefusal naming imagery", () => {
  const rig = {
    id: "unsupported-imagery-rig",
    dials: { imagery: "invalidImageryProvider" },
  };
  assert.throws(
    () => landingStagePayload(rig),
    (err) => {
      assert.ok(err instanceof ProbeRefusal);
      assert.equal(err.reason, "rig-dial-unsupported");
      assert.ok(
        err.message.includes("imagery"),
        "error message must name imagery",
      );
      return true;
    },
  );
});

test("S2: rig with unsupported terrain value throws ProbeRefusal naming terrain", () => {
  const rig = {
    id: "unsupported-terrain-rig",
    dials: { terrain: "invalidTerrainProvider" },
  };
  assert.throws(
    () => landingStagePayload(rig),
    (err) => {
      assert.ok(err instanceof ProbeRefusal);
      assert.equal(err.reason, "rig-dial-unsupported");
      assert.ok(
        err.message.includes("terrain"),
        "error message must name terrain",
      );
      return true;
    },
  );
});

test("S2: rig with non-boolean cloudsEnabled throws ProbeRefusal", () => {
  const rig = {
    id: "bad-cloudsEnabled-rig",
    dials: { cloudsEnabled: "yes" },
  };
  assert.throws(
    () => landingStagePayload(rig),
    (err) => {
      assert.ok(err instanceof ProbeRefusal);
      assert.equal(err.reason, "rig-dial-unsupported");
      return true;
    },
  );
});

test("S2: camera with non-finite degrees throws TypeError", () => {
  const invalidCameras = [
    { lon: NaN, lat: 0, height: 100 },
    { lon: 0, lat: Infinity, height: 100 },
    { lon: 0, lat: 0, height: "100" },
    { lon: 0, lat: 0, height: 100, heading: NaN },
    { lon: 0, lat: 0, height: 100, pitch: undefined },
    { lon: 0, lat: 0, height: 100, roll: -Infinity },
  ];
  for (const camera of invalidCameras) {
    assert.throws(
      () => landingStagePayload({ id: "invalid-cam-rig", camera }),
      TypeError,
    );
  }
});

test("S2: a camera's fov must be a field of view in degrees; a valid one is carried to the page, and a camera without one carries none", () => {
  for (const fov of [NaN, 0, -1, 180, 200, Infinity, "3", null]) {
    assert.throws(
      () =>
        landingStagePayload({
          id: "fov-rig",
          camera: { lon: 0, lat: 0, height: 100, fov },
        }),
      (err) => err instanceof TypeError && /camera\.fov/.test(err.message),
      `fov ${String(fov)}`,
    );
  }
  const narrow = landingStagePayload({
    id: "fov-rig",
    camera: { lon: 0, lat: 0, height: 100, fov: 3 },
  });
  assert.equal(narrow.camera.fov, 3);
  const plain = landingStagePayload({
    id: "no-fov-rig",
    camera: { lon: 0, lat: 0, height: 100 },
  });
  assert.equal("fov" in plain.camera, false);
});

test("S2: camera that is null is accepted without error", () => {
  const payload = landingStagePayload({ id: "null-cam-rig", camera: null });
  assert.equal(payload.camera, null);
});

test("S2b: imagery 'none' is accepted in stage payload and clears imagery layers in page", async () => {
  const payload = landingStagePayload({
    id: "imagery-none-rig",
    dials: { imagery: "none" },
  });
  assert.equal(payload.globe.imagery, "none");

  const viewer = createFakeViewer();
  assert.equal(viewer.scene.imageryLayers.length, 1);
  globalThis.viewer = viewer;
  const staged = await stageLandingCellInPage({
    ...payload,
    moduleUrl: FAKE_CESIUM_URL,
  });
  assert.equal(staged.dials.imagery.requested, "none");
  assert.equal(staged.dials.imagery.observed, 0);
  assert.equal(staged.dials.imagery.applied, true);
  assert.equal(viewer.scene.imageryLayers.length, 0);
});

// -----------------------------------------------------------------------------
// S8: globeMaterial: the globe's material, applied and read back as its type
// -----------------------------------------------------------------------------

function materialPayload(id, dials) {
  return landingStagePayload({ id, camera: null, clock: null, dials });
}

test("S8: globeMaterial is a globe dial, carried in payload.globe", () => {
  const payload = materialPayload("material-payload-rig", {
    globeShowWaterEffect: false,
    globeMaterial: "WaterMask",
  });
  assert.equal(payload.globe.globeMaterial, "WaterMask");
  assert.equal(payload.globe.globeShowWaterEffect, false);
  assert.equal(payload.water.globeMaterial, undefined);
  assert.equal(payload.scene.globeMaterial, undefined);
});

test("S8: a globeMaterial value outside WaterMask/Grid/none is refused in Node, naming it", () => {
  assert.throws(
    () =>
      materialPayload("material-refused-rig", {
        globeMaterial: "Checkerboard",
      }),
    (err) => {
      assert.ok(err instanceof ProbeRefusal);
      assert.equal(err.reason, "rig-dial-unsupported");
      assert.ok(
        err.message.includes('globeMaterial="Checkerboard"'),
        `message must name globeMaterial="Checkerboard", got: ${err.message}`,
      );
      return true;
    },
  );
});

test("S8: the Grid globe material is accepted in Node and carried to the page", () => {
  let payload;
  assert.doesNotThrow(() => {
    payload = materialPayload("material-grid-rig", { globeMaterial: "Grid" });
  }, 'globeMaterial="Grid" is a stage value');
  assert.equal(payload.globe.globeMaterial, "Grid");
});

test("S8: in the page, WaterMask sets globe.material and reads back applied", async () => {
  const viewer = createFakeViewer();
  globalThis.viewer = viewer;
  const staged = await stageLandingCellInPage({
    ...materialPayload("material-set-rig", { globeMaterial: "WaterMask" }),
    moduleUrl: FAKE_CESIUM_URL,
  });
  assert.equal(viewer.scene.globe.material.type, "WaterMask");
  assert.deepEqual(staged.dials.globeMaterial, {
    requested: "WaterMask",
    observed: "WaterMask",
    applied: true,
  });
  assert.ok(!staged.notApplied.includes("globeMaterial"));
});

test("S8: in the page, none clears a material the globe held and reads back applied", async () => {
  const viewer = createFakeViewer();
  viewer.scene.globe.material = { type: "Grid" };
  globalThis.viewer = viewer;
  const staged = await stageLandingCellInPage({
    ...materialPayload("material-none-rig", { globeMaterial: "none" }),
    moduleUrl: FAKE_CESIUM_URL,
  });
  assert.equal(viewer.scene.globe.material, undefined);
  assert.deepEqual(staged.dials.globeMaterial, {
    requested: "none",
    observed: "none",
    applied: true,
  });
});

test("S8: globeMaterial WaterMask with globeShowWaterEffect false applies both", async () => {
  const viewer = createFakeViewer();
  viewer.scene.globe.showWaterEffect = true;
  globalThis.viewer = viewer;
  const staged = await stageLandingCellInPage({
    ...materialPayload("material-both-rig", {
      globeShowWaterEffect: false,
      globeMaterial: "WaterMask",
    }),
    moduleUrl: FAKE_CESIUM_URL,
  });
  assert.equal(viewer.scene.globe.showWaterEffect, false);
  assert.equal(viewer.scene.globe.material.type, "WaterMask");
  assert.equal(staged.dials.globeShowWaterEffect.applied, true);
  assert.equal(staged.dials.globeMaterial.applied, true);
  assert.deepEqual(staged.notApplied, []);
});

test("S8: a Cesium build without Material reads globeMaterial applied: false with a reason", async () => {
  const viewer = createFakeViewer();
  globalThis.viewer = viewer;
  const noMaterialSource = FAKE_CESIUM_MODULE_SOURCE.replace(
    "export class Material {",
    "class NotExportedMaterial {",
  );
  const staged = await stageLandingCellInPage({
    ...materialPayload("material-missing-rig", { globeMaterial: "WaterMask" }),
    moduleUrl: "data:text/javascript," + encodeURIComponent(noMaterialSource),
  });
  assert.equal(staged.dials.globeMaterial.applied, false);
  assert.equal(staged.dials.globeMaterial.observed, "none");
  assert.ok(staged.dials.globeMaterial.reason);
  assert.ok(staged.notApplied.includes("globeMaterial"));
  assert.equal(viewer.scene.globe.material, undefined);
});

// -----------------------------------------------------------------------------
// S3: cloudsEnabled derivation and needsCloudHarness flag
// -----------------------------------------------------------------------------

test("S3: cloudsEnabled is the rig boolean when given", () => {
  const pTrue = landingStagePayload({
    id: "clouds-true",
    dials: { cloudsEnabled: true },
  });
  assert.equal(pTrue.cloudsEnabled, true);
  assert.equal(pTrue.needsCloudHarness, true);

  const pFalse = landingStagePayload({
    id: "clouds-false",
    dials: { cloudsEnabled: false },
  });
  assert.equal(pFalse.cloudsEnabled, false);
  assert.equal(pFalse.needsCloudHarness, true);
});

test("S3: cloudsEnabled is true when rig has any cloud* dial and no cloudsEnabled", () => {
  const pCov = landingStagePayload({
    id: "cloud-cov",
    dials: { cloudCoverage: 0.6 },
  });
  assert.equal(pCov.cloudsEnabled, true);
  assert.equal(pCov.needsCloudHarness, true);
  assert.equal(pCov.volumetric.cloudCoverage, 0.6);

  const pMulti = landingStagePayload({
    id: "cloud-multi",
    dials: { cloudType: 0, cloudDensity: 0.35, cloudLayerBottom: 1500 },
  });
  assert.equal(pMulti.cloudsEnabled, true);
  assert.equal(pMulti.needsCloudHarness, true);
});

test("S3: cloudsEnabled is null and needsCloudHarness is false when neither is present", () => {
  const pNone = landingStagePayload({
    id: "no-clouds",
    dials: { msaaSamples: 4, globeEnableLighting: true },
  });
  assert.equal(pNone.cloudsEnabled, null);
  assert.equal(pNone.needsCloudHarness, false);
  assert.deepEqual(pNone.volumetric, {});
});

test("S3: explicit cloudsEnabled boolean overrides presence of cloud* dials", () => {
  const pOverride = landingStagePayload({
    id: "cloud-override",
    dials: { cloudCoverage: 0.6, cloudsEnabled: false },
  });
  assert.equal(pOverride.cloudsEnabled, false);
  assert.equal(pOverride.needsCloudHarness, true);
  assert.equal(pOverride.volumetric.cloudCoverage, 0.6);
});

// -----------------------------------------------------------------------------
// S12 (water-kit round 3, Coldfells): the adapter, the context's creation and
// the G-buffer normal overlay dial.
// -----------------------------------------------------------------------------

const ADAPTER_INFO = Object.freeze({
  vendor: "nvidia",
  architecture: "ada",
  device: "ad104",
  description: "NVIDIA GeForce RTX 4070",
});

async function stageOn(viewer, dials = {}) {
  globalThis.viewer = viewer;
  return stageLandingCellInPage({
    ...landingStagePayload({
      id: "adapter-rig",
      camera: null,
      clock: null,
      dials,
    }),
    moduleUrl: FAKE_CESIUM_URL,
  });
}

// D1: the stage's answer carries the adapter the context was created on.
async function assertAdapterRead(stage = stageOn) {
  const viewer = createFakeViewer();
  viewer.scene.context.adapter = { info: ADAPTER_INFO };
  const staged = await stage(viewer);
  assert.deepEqual(staged.gpuAdapter, {
    available: true,
    ...ADAPTER_INFO,
    isFallbackAdapter: null,
  });
  // Fields the adapter does not expose read empty, never invented.
  const partial = createFakeViewer();
  partial.scene.context.adapter = { info: { vendor: "amd" } };
  assert.deepEqual((await stage(partial)).gpuAdapter, {
    available: true,
    vendor: "amd",
    architecture: "",
    device: "",
    description: "",
    isFallbackAdapter: null,
  });
}

test("D1: the stage answer carries gpuAdapter from the context's adapter info", async () => {
  await assertAdapterRead();
});

test("D1: a WebGPU context without an adapter or without adapter info reads {available: false, reason}; a WebGL context reads reason webgl; a throwing getter never throws", async () => {
  const none = createFakeViewer();
  const noAdapter = (await stageOn(none)).gpuAdapter;
  assert.equal(noAdapter.available, false);
  assert.match(noAdapter.reason, /no adapter info/);
  const noInfo = createFakeViewer();
  noInfo.scene.context.adapter = {};
  assert.equal((await stageOn(noInfo)).gpuAdapter.available, false);
  const webgl = createFakeViewer();
  webgl.scene.context = {
    rendererType: "webgl",
    isWebGPU: false,
    adapter: { info: ADAPTER_INFO },
  };
  assert.deepEqual((await stageOn(webgl)).gpuAdapter, {
    available: false,
    reason: "webgl",
  });
  const throwing = createFakeViewer();
  Object.defineProperty(throwing.scene.context, "adapter", {
    get() {
      throw new Error("adapter lost");
    },
  });
  assert.equal((await stageOn(throwing)).gpuAdapter.available, false);
});

test("D1: the stage answer carries the scene's record of how the context was created, or null", async () => {
  const bare = createFakeViewer();
  assert.equal((await stageOn(bare)).contextCreation, null);
  const fellBack = createFakeViewer();
  fellBack.scene.contextCreationDiagnostics = {
    requestedRenderer: "webgpu",
    resolvedRenderer: "webgl",
    selectionReason: "explicit",
    attempts: [
      {
        renderer: "webgpu",
        status: "failed",
        stage: "requestDevice",
        message: "lost",
      },
      { renderer: "webgl", status: "succeeded" },
    ],
    fallback: {
      fromRenderer: "webgpu",
      stage: "requestDevice",
      message: "lost",
    },
  };
  const creation = (await stageOn(fellBack)).contextCreation;
  assert.equal(creation.resolvedRenderer, "webgl");
  assert.equal(creation.fallback.stage, "requestDevice");
  assert.equal(creation.attempts.length, 2);
  assert.equal(creation.attempts[1].stage, null);
});

test("D1: the stage answer carries the scene's frame number as the stage found it (null without a frame state) and a copy of the render-loop hold's record (null without the hold)", async () => {
  for (const frameNumber of [0, 7]) {
    const viewer = createFakeViewer();
    viewer.scene.frameState = { frameNumber };
    const staged = await stageOn(viewer);
    assert.equal(staged.frameNumberAtStage, frameNumber);
    assert.equal(staged.renderLoopHold, null);
    // The same answer turned the page's loop off and froze its clock.
    assert.equal(viewer.useDefaultRenderLoop, false);
    assert.equal(staged.clock.frozen, true);
  }
  assert.equal((await stageOn(createFakeViewer())).frameNumberAtStage, null);
  const row = {
    at: "viewer-assigned",
    frameNumber: 0,
    defaultRenderLoopWas: true,
    requestRenderModeWas: true,
    held: true,
  };
  globalThis.__landingRenderLoopHold = { installed: true, assignments: [row] };
  const held = createFakeViewer();
  held.useDefaultRenderLoop = false;
  held.scene.frameState = { frameNumber: 0 };
  const staged = await stageOn(held);
  assert.deepEqual(staged.renderLoopHold, { assignments: [row] });
  assert.equal(staged.defaultRenderLoopWas, false);
  globalThis.__landingRenderLoopHold.assignments[0].frameNumber = 9;
  assert.equal(staged.renderLoopHold.assignments[0].frameNumber, 0);
});

// R-3: the adapter read carries the adapter's own fallback flag.
async function assertFallbackFlagRead(stage = stageOn) {
  const flagOf = async (adapter) => {
    const viewer = createFakeViewer();
    viewer.scene.context.adapter = adapter;
    return (await stage(viewer)).gpuAdapter.isFallbackAdapter;
  };
  // A fallback adapter and a hardware one, by the adapter's info (current builds).
  assert.equal(
    await flagOf({ info: { ...ADAPTER_INFO, isFallbackAdapter: true } }),
    true,
  );
  assert.equal(
    await flagOf({ info: { ...ADAPTER_INFO, isFallbackAdapter: false } }),
    false,
  );
  // The same by the adapter itself (older builds).
  assert.equal(
    await flagOf({ info: ADAPTER_INFO, isFallbackAdapter: true }),
    true,
  );
  assert.equal(
    await flagOf({ info: ADAPTER_INFO, isFallbackAdapter: false }),
    false,
  );
  // The info's flag wins where both are there.
  assert.equal(
    await flagOf({
      info: { ...ADAPTER_INFO, isFallbackAdapter: false },
      isFallbackAdapter: true,
    }),
    false,
  );
  // Neither, or not a boolean: null. It is never guessed from the name.
  assert.equal(await flagOf({ info: ADAPTER_INFO }), null);
  assert.equal(
    await flagOf({
      info: {
        ...ADAPTER_INFO,
        description: "Google SwiftShader",
        isFallbackAdapter: "yes",
      },
    }),
    null,
  );
}

test("R-3: gpuAdapter carries isFallbackAdapter for a fallback adapter and for one that is not, null where the adapter does not say", async () => {
  await assertFallbackFlagRead();
  // A page with no adapter info has no flag to read.
  const noInfo = createFakeViewer();
  noInfo.scene.context.adapter = { isFallbackAdapter: true };
  const read = (await stageOn(noInfo)).gpuAdapter;
  assert.equal(read.available, false);
  assert.equal(Object.hasOwn(read, "isFallbackAdapter"), false);
});

for (const [label, anchor] of [
  ["the info's flag", 'typeof info.isFallbackAdapter === "boolean"'],
  [
    "the adapter's flag",
    'typeof context.adapter.isFallbackAdapter === "boolean"',
  ],
]) {
  test(`inertness mutant R3: ${label} made unreachable reads null, so R-3 goes red`, async () => {
    const mutated = await importMutated(STAGE_MODULE, [
      [anchor, `false && ${anchor}`],
    ]);
    const stageMutated = (viewer) => {
      globalThis.viewer = viewer;
      return mutated.stageLandingCellInPage({
        ...landingStagePayload({
          id: "adapter-rig",
          camera: null,
          clock: null,
          dials: {},
        }),
        moduleUrl: FAKE_CESIUM_URL,
      });
    };
    await assertFallbackFlagRead();
    await assert.rejects(
      () => assertFallbackFlagRead(stageMutated),
      (error) => error instanceof assert.AssertionError,
    );
  });
}

// What moved to lib/landing-stage-contract.mjs stays importable from the stage.
const CONTRACT_NAMES = [
  "LANDING_GLOBE_DIALS",
  "LANDING_GLOBE_MATERIAL_VALUES",
  "LANDING_IFFT_KERNEL_VALUES",
  "LANDING_IMAGERY_VALUES",
  "LANDING_SCENE_DIALS",
  "LANDING_SCENE_MODE_VALUES",
  "LANDING_STEP_DIALS",
  "LANDING_TERRAIN_VALUES",
  "LANDING_WATER_DIALS",
  "PIPELINE_WAIT_DEFAULTS",
  "WATER_SIMULATION_EPOCH_RE",
  "refuseRendererMismatch",
];

function assertStageReexports(stage) {
  for (const name of CONTRACT_NAMES) {
    assert.equal(stage[name], contract[name], `${name} is the contract's own`);
  }
}

test("the stage re-exports every name of lib/landing-stage-contract.mjs, the same value, and the contract carries exactly those", () => {
  assert.deepEqual(Object.keys(contract).sort(), [...CONTRACT_NAMES].sort());
  assertStageReexports(stageModule);
  assert.ok(contract.LANDING_SCENE_DIALS.includes("debugShowGBufferNormals"));
});

test("inertness mutant: the stage's star re-export removed leaves callers without the moved names, so the re-export case goes red", async () => {
  const mutated = await importMutated(STAGE_MODULE, [
    // (the loader has already turned the specifier into a file URL)
    ["export * from ", "export {} from "],
  ]);
  assertStageReexports(stageModule);
  assert.throws(
    () => assertStageReexports(mutated),
    (error) => error instanceof assert.AssertionError,
  );
});

// D1: debugShowGBufferNormals is a scene dial, applied and read back.
async function assertOverlayDialApplies(stage = stageOn) {
  const viewer = createFakeViewer();
  viewer.scene.debugShowGBufferNormals = false;
  const payload = landingStagePayload({
    id: "overlay-rig",
    camera: null,
    clock: null,
    dials: { debugShowGBufferNormals: true },
  });
  assert.equal(payload.scene.debugShowGBufferNormals, true);
  const staged = await stage(viewer, { debugShowGBufferNormals: true });
  assert.equal(viewer.scene.debugShowGBufferNormals, true);
  assert.deepEqual(staged.dials.debugShowGBufferNormals, {
    requested: true,
    observed: true,
    applied: true,
  });
  assert.deepEqual(staged.notApplied, []);
}

test("D1: debugShowGBufferNormals is a scene dial, set on the scene and read back; a scene without the property reads applied: false with a reason", async () => {
  await assertOverlayDialApplies();
  const bare = createFakeViewer();
  const staged = await stageOn(bare, { debugShowGBufferNormals: true });
  assert.equal(staged.dials.debugShowGBufferNormals.applied, false);
  assert.match(staged.dials.debugShowGBufferNormals.reason, /not a property/);
  assert.deepEqual(staged.notApplied, ["debugShowGBufferNormals"]);
});

// The refusal lives in lib/landing-stage-contract.mjs; the stage re-exports it.
function assertRendererRefusal(refuse = refuseRendererMismatch) {
  const staged = {
    rendererType: "webgl",
    gpuAdapter: { available: false, reason: "webgl" },
    contextCreation: {
      fallback: {
        fromRenderer: "webgpu",
        stage: "requestAdapter",
        message: "x",
      },
    },
  };
  assert.doesNotThrow(() =>
    refuse({
      label: "p",
      staged: { rendererType: "webgpu" },
    }),
  );
  assert.doesNotThrow(() =>
    refuse({
      label: "p",
      requested: "webgl",
      staged: { rendererType: "webgl" },
    }),
  );
  assert.throws(
    () =>
      refuse({
        label: "cell-1",
        staged,
        armed: { armed: 0 },
        pageErrors: ["boom"],
      }),
    (error) =>
      error instanceof ProbeRefusal &&
      error.reason === "renderer-mismatch" &&
      error.details.requested === "webgpu" &&
      error.details.observed === "webgl" &&
      error.details.gpuAdapter.reason === "webgl" &&
      error.details.contextCreation.fallback.stage === "requestAdapter" &&
      error.details.armed.armed === 0 &&
      error.details.pageErrors[0] === "boom",
  );
}

test("D1: refuseRendererMismatch passes the asked-for renderer and refuses any other, carrying the page's account of the fallback", () => {
  assertRendererRefusal();
});

test("inertness mutant: the renderer refusal made unreachable passes every page, so D1's refusal case goes red", async () => {
  const mutated = await importMutated(
    fileURLToPath(new URL("./lib/landing-stage-contract.mjs", import.meta.url)),
    [
      [
        "  if (observed === requested) {",
        "  if (true || observed === requested) {",
      ],
    ],
  );
  assertRendererRefusal();
  assert.throws(
    () => assertRendererRefusal(mutated.refuseRendererMismatch),
    (error) => error instanceof assert.AssertionError,
  );
});

test("inertness mutant MD: the adapter read made unreachable reads no adapter, so D1 goes red", async () => {
  const mutated = await importMutated(STAGE_MODULE, [
    [
      "      info = (context && context.adapter && context.adapter.info) || null;",
      "      info = (false && context && context.adapter && context.adapter.info) || null;",
    ],
  ]);
  const stageMutated = (viewer, dials = {}) => {
    globalThis.viewer = viewer;
    return mutated.stageLandingCellInPage({
      ...landingStagePayload({
        id: "adapter-rig",
        camera: null,
        clock: null,
        dials,
      }),
      moduleUrl: FAKE_CESIUM_URL,
    });
  };
  await assertAdapterRead();
  await assert.rejects(
    () => assertAdapterRead(stageMutated),
    (error) => error instanceof assert.AssertionError,
  );
});

test("inertness mutant: the overlay dial branch made unreachable leaves the dial unapplied, so D1 goes red", async () => {
  const mutated = await importMutated(STAGE_MODULE, [
    [
      '    } else if (key === "debugShowGBufferNormals") {',
      '    } else if (false && key === "debugShowGBufferNormals") {',
    ],
  ]);
  const stageMutated = (viewer, dials = {}) => {
    globalThis.viewer = viewer;
    return mutated.stageLandingCellInPage({
      ...landingStagePayload({
        id: "overlay-rig",
        camera: null,
        clock: null,
        dials,
      }),
      moduleUrl: FAKE_CESIUM_URL,
    });
  };
  await assertOverlayDialApplies();
  await assert.rejects(
    () => assertOverlayDialApplies(stageMutated),
    (error) => error instanceof assert.AssertionError,
  );
});
