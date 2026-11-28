// landing-cloud-lifecycle-cells.spec.mjs - the cloud teardown, cold-page and spatial-proxy landing cells.
//
// @purpose Node spec for the landing cells E-CLOUD-teardown, E-CLOUD-cold and E-ON-spatial and their pieces (lib/landing-cloud-lifecycle-cells.mjs, lib/cloud-lifecycle-steps.mjs, lib/cloud-lifecycle-verdicts.mjs): the cells sit in the landing table on the rigs of their peer cells, off by default, and every page stages through the real payload builder; the init and read wiring of lib/landing-init-scripts.mjs and the verdict wiring of landingVerdicts; the cloud lifecycle recorder run against a fake scene (cold attach, the clouds-on frame count, the first drawn frame, drawn frames without resident baked noise, a frame drawn only when it encoded a march pass named by the renderer's timed pass names, frames read before those names counted and never guessed, nothing installed in a subframe, the per-frame heartbeat lines of the spatial cell only, detach on read, its serialised init source); the collection switch-off and the teardown sequence against a fake page; and the verdicts of each step on made records, one class table per step whose every case states the outcome of every verdict of the page (a clean page passes all, each failure fails or is NOT RUN on its own verdict only, a page the stage did not apply reads every verdict NOT RUN).
// @status ACTIVE
//
// Every page value a case reads is one the case built; nothing here opens a
// browser or reads a build.

import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test, { after, before } from "node:test";

import { mkLaneTmp, removeLaneTmp } from "../lib/lane-tmp.mjs";
import {
  landingRunners,
  writePng,
} from "./fixtures/probe-landing-cells-support.mjs";

import {
  CLOUD_LIFECYCLE_COLD_INIT_SOURCE,
  CLOUD_LIFECYCLE_DEFAULTS,
  CLOUD_LIFECYCLE_HEARTBEAT_INIT_SOURCE,
  CLOUD_LIFECYCLE_INIT_SOURCE,
  CLOUD_MARCH_PASS_LABELS,
  cloudResourceRows,
  installCloudLifecycleRecorder,
  pageAwaitHeldDevice,
  pageReadCloudLifecycleRecorder,
  pageTakeFirstCloudImage,
  pageTakeFirstWeatherImage,
  pageReadSpatialEvidence,
  pageSwitchCloudsOff,
  runCloudTeardownSteps,
  SPATIAL_PROXY_LABEL_SPECS,
  SPATIAL_PROXY_LABELS,
  SPATIAL_PROXY_MODULE_LABELS,
  spatialProxyRows,
} from "./lib/cloud-lifecycle-steps.mjs";
import {
  CLOUD_LIFECYCLE_VERDICTS,
  cloudLifecycleVerdicts,
  spatialPageOn,
} from "./lib/cloud-lifecycle-verdicts.mjs";
import {
  pageDestroyViewer,
  pageHoldDevice,
  pageReleaseDeviceHolder,
} from "./lib/device-loss-steps.mjs";
import {
  landingStagePayload,
  stageLandingCellInPage,
} from "./lib/landing-cell-stage.mjs";
import {
  DEFAULT_CELLS,
  LANDING_CELLS,
  planLandingCells,
  rigForPage,
} from "./lib/landing-cell-table.mjs";
import { CLOUD_LIFECYCLE_STEPS } from "./lib/landing-cloud-lifecycle-cells.mjs";
import {
  installLandingInitScripts,
  readCellInitRecords,
} from "./lib/landing-init-scripts.mjs";
import {
  GPU_DEVICE_CENSUS_INIT_SOURCE,
  GPU_DEVICE_CLOUD_COMPILE_TRACE_INIT_SOURCE,
} from "./lib/gpu-device-census.mjs";
import {
  landingVerdicts,
  markRendererMismatch,
} from "./lib/landing-verdicts.mjs";
import { loadRigs } from "./lib/rig-registry.mjs";

const rigs = await loadRigs();
const rigsById = new Map(rigs.map((rig) => [rig.id, rig]));
// Every cell of the table that names a cloud lifecycle step, read from the
// table so a cell added there is covered by the wiring cases below. The field
// is read as written, so a step the recorder does not know is listed too.
const LIFECYCLE_CELLS = Object.keys(LANDING_CELLS).filter(
  (name) => LANDING_CELLS[name].cloudLifecycle !== undefined,
);
const COLD_START_CELLS = LIFECYCLE_CELLS.filter(
  (name) => LANDING_CELLS[name].cloudLifecycle === "cold-start",
);
// The three cells that run the E-G and E-W-ground scenes, with their peers.
const PEERED_LIFECYCLE_CELLS = [
  "E-CLOUD-teardown",
  "E-CLOUD-cold",
  "E-ON-spatial",
];

// ---------------------------------------------------------------------------
// Page globals, set for one case and restored after it
// ---------------------------------------------------------------------------

// The renderer's timed pass names as the fake statistics publish them: the
// march pass sits at index 1, a pass that is not a march at 0.
const FAKE_PASS_NAMES = [
  "CloudShadow map pass",
  "ProceduralClouds pass",
  "Cloud texture copy",
  "Cloud buffer copy",
];

const PAGE_GLOBALS = [
  "viewer",
  "__cloudLifecycle",
  "__cloudLifecycleDetach",
  "__takeFirstCloudImage",
  "__webgpuGate",
  "__gpuDeviceCensus",
  "__landingDeviceHolder",
  "requestAnimationFrame",
  "top",
  "GPUDevice",
];

async function withPageGlobals(values, fn) {
  const saved = new Map(
    PAGE_GLOBALS.map((key) => [
      key,
      Object.getOwnPropertyDescriptor(globalThis, key),
    ]),
  );
  try {
    for (const key of PAGE_GLOBALS) {
      delete globalThis[key];
    }
    Object.assign(globalThis, values);
    return await fn();
  } finally {
    for (const [key, descriptor] of saved) {
      delete globalThis[key];
      if (descriptor) {
        Object.defineProperty(globalThis, key, descriptor);
      }
    }
  }
}

/** A scene whose pre- and post-render events the case raises frame by frame. */
function fakeScene({ cloudsOn = false, passNames = FAKE_PASS_NAMES } = {}) {
  const listeners = { pre: [], post: [] };
  const event = (list) => ({
    addEventListener(fn) {
      list.push(fn);
      return () => {
        const i = list.indexOf(fn);
        if (i >= 0) {
          list.splice(i, 1);
        }
      };
    },
  });
  const scene = {
    listeners,
    preRender: event(listeners.pre),
    postRender: event(listeners.post),
    frameState: { frameNumber: 100 },
    globe: { defaultCloudCollection: { enableVolumetric: cloudsOn } },
    context: { isWebGPU: true, _cloudCache: undefined },
  };
  // The cloud statistics publish one pass entry per timed pass name, in order;
  // `passNames: null` is a page without the statistics.
  scene.statisticsReads = 0;
  if (passNames !== null) {
    scene.context.getRendererStatistics = () => {
      scene.statisticsReads++;
      return {
        volumetricClouds: {
          passes: Object.fromEntries(passNames.map((name) => [name, 0])),
        },
      };
    };
  }
  // One rendered frame with the given cloud state.
  scene.frame = ({
    clouds = scene.globe.defaultCloudCollection.enableVolumetric,
    marchPixels = 0,
    noiseBaked = false,
    noise = null,
    qualityFlags = 0,
    cache = true,
    // Whether the frame encoded a march pass (index 1 of FAKE_PASS_NAMES).
    marchPass = marchPixels > 0,
  } = {}) => {
    scene.globe.defaultCloudCollection.enableVolumetric = clouds;
    scene.context._cloudCache = cache
      ? {
          noiseBaked,
          noise,
          observability: {
            marchPixels,
            qualityFlags,
            passCounts: [1, marchPass ? 1 : 0, 0, 0],
          },
        }
      : undefined;
    scene.frameState.frameNumber++;
    for (const fn of [...listeners.pre]) {
      fn(scene);
    }
    for (const fn of [...listeners.post]) {
      fn(scene);
    }
  };
  return scene;
}

const RECORDER_CONFIG = {
  maxRows: CLOUD_LIFECYCLE_DEFAULTS.maxRows,
  tailRows: 3,
  pollMs: 1,
  attachDeadlineMs: 1000,
  marchPassLabels: [...CLOUD_MARCH_PASS_LABELS],
};

/** Install the recorder (it attaches at once to a viewer that exists). */
async function installRecorder(config = RECORDER_CONFIG) {
  installCloudLifecycleRecorder(config);
}

// ---------------------------------------------------------------------------
// The cells in the table
// ---------------------------------------------------------------------------

test("cells: every lifecycle cell names a step the recorder knows, and the table has the cells of each step", () => {
  const steps = Object.values(CLOUD_LIFECYCLE_STEPS);
  for (const name of LIFECYCLE_CELLS) {
    assert.ok(
      steps.includes(LANDING_CELLS[name].cloudLifecycle),
      `${name} names a known step`,
    );
  }
  for (const name of PEERED_LIFECYCLE_CELLS) {
    assert.ok(LIFECYCLE_CELLS.includes(name), name);
  }
  for (const name of ["E-WX-cold-map-on", "E-WX-cold-map-off"]) {
    assert.ok(COLD_START_CELLS.includes(name), name);
  }
  assert.ok(COLD_START_CELLS.length >= 3);
});

test("cells: the three cells are in the landing table, off by default, each on its peer's rig", () => {
  for (const name of LIFECYCLE_CELLS) {
    assert.ok(Object.hasOwn(LANDING_CELLS, name), `${name} in the table`);
    assert.ok(
      !DEFAULT_CELLS.includes(name),
      `${name} not in the default cells`,
    );
    assert.equal(LANDING_CELLS[name].kind, "capture", name);
    assert.ok(rigsById.has(LANDING_CELLS[name].rig), `${name} rig registered`);
  }
  assert.equal(LANDING_CELLS["E-CLOUD-teardown"].rig, LANDING_CELLS["E-G"].rig);
  assert.equal(LANDING_CELLS["E-CLOUD-cold"].rig, LANDING_CELLS["E-G"].rig);
  assert.equal(LANDING_CELLS["E-CLOUD-cold"].settledPeer, "E-G");
  assert.equal(
    LANDING_CELLS["E-ON-spatial"].rig,
    LANDING_CELLS["E-W-ground"].rig,
  );
  assert.equal(LANDING_CELLS["E-ON-spatial"].settledPeer, "E-W-ground");
  assert.deepEqual(
    PEERED_LIFECYCLE_CELLS.map((name) => LANDING_CELLS[name].cloudLifecycle),
    [
      CLOUD_LIFECYCLE_STEPS.TEARDOWN,
      CLOUD_LIFECYCLE_STEPS.COLD_START,
      CLOUD_LIFECYCLE_STEPS.SPATIAL,
    ],
  );
});

test("cells: every page of every lifecycle cell stages through the real payload builder with the clouds on", () => {
  const all = planLandingCells({ cells: LIFECYCLE_CELLS.join(",") }, rigsById);
  assert.deepEqual(
    [...new Set(all.map((entry) => entry.cell))].sort(),
    [...LIFECYCLE_CELLS].sort(),
  );
  for (const entry of all) {
    const payload = landingStagePayload(
      rigForPage(rigsById.get(entry.rigId), entry),
    );
    assert.equal(payload.cloudsEnabled, true, `${entry.cell}:${entry.page}`);
    const want = LANDING_CELLS[entry.cell].variants?.[entry.page]?.experimental;
    assert.deepEqual(payload.experimental, want, `${entry.cell}:${entry.page}`);
  }
  const plan = planLandingCells(
    { cells: PEERED_LIFECYCLE_CELLS.join(",") },
    rigsById,
  );
  assert.deepEqual(
    plan.map((entry) => `${entry.cell}:${entry.renderer}:${entry.page}`),
    [
      "E-CLOUD-teardown:webgpu:scene",
      "E-CLOUD-cold:webgpu:scene",
      "E-ON-spatial:webgl:off",
      "E-ON-spatial:webgl:hlod",
      "E-ON-spatial:webgl:impostor",
      "E-ON-spatial:webgpu:off",
      "E-ON-spatial:webgpu:hlod",
      "E-ON-spatial:webgpu:impostor",
    ],
  );
  for (const entry of plan) {
    const payload = landingStagePayload(
      rigForPage(rigsById.get(entry.rigId), entry),
    );
    assert.equal(payload.cloudsEnabled, true, `${entry.cell}:${entry.page}`);
    const want = LANDING_CELLS[entry.cell].variants?.[entry.page]?.experimental;
    assert.deepEqual(payload.experimental, want, `${entry.cell}:${entry.page}`);
  }
});

test("cells: the spatial pages are read as on exactly when a spatial dial is true", () => {
  const cell = LANDING_CELLS["E-ON-spatial"];
  assert.equal(spatialPageOn(cell, "off"), false);
  assert.equal(spatialPageOn(cell, "hlod"), true);
  assert.equal(spatialPageOn(cell, "impostor"), true);
  assert.equal(spatialPageOn(cell, "scene"), false);
});

// ---------------------------------------------------------------------------
// The wiring
// ---------------------------------------------------------------------------

function recordingPage(answers = new Map()) {
  const calls = [];
  return {
    calls,
    async addInitScript(script) {
      calls.push({ init: script });
    },
    async evaluate(fn, arg) {
      calls.push({ fn, arg });
      if (answers.has(fn)) {
        const answer = answers.get(fn);
        return typeof answer === "function" ? answer(arg) : answer;
      }
      return null;
    },
  };
}

test("wiring: a lifecycle cell's page gets the recorder init script and no other cell's does", async () => {
  for (const name of [...LIFECYCLE_CELLS, "E-G", "E-W-ground", "E-T-flight"]) {
    const page = recordingPage();
    await installLandingInitScripts(page, LANDING_CELLS[name]);
    const plain = page.calls.some(
      (call) => call.init?.content === CLOUD_LIFECYCLE_INIT_SOURCE,
    );
    const beating = page.calls.some(
      (call) => call.init?.content === CLOUD_LIFECYCLE_HEARTBEAT_INIT_SOURCE,
    );
    const cold = page.calls.some(
      (call) => call.init?.content === CLOUD_LIFECYCLE_COLD_INIT_SOURCE,
    );
    assert.equal(cold, false, name);
    assert.equal(
      plain || beating || cold,
      LIFECYCLE_CELLS.includes(name),
      name,
    );
    // Only the spatial cells' pages print the per-frame heartbeat.
    assert.equal(
      beating,
      LANDING_CELLS[name].cloudLifecycle === CLOUD_LIFECYCLE_STEPS.SPATIAL,
      name,
    );
    // The page's own census is the one a page without the trace gets.
    assert.ok(
      page.calls.some(
        (call) => call.init?.content === GPU_DEVICE_CENSUS_INIT_SOURCE,
      ),
      name,
    );
    assert.ok(
      !page.calls.some(
        (call) =>
          call.init?.content === GPU_DEVICE_CLOUD_COMPILE_TRACE_INIT_SOURCE,
      ),
      name,
    );
    const tracedPage = recordingPage();
    await installLandingInitScripts(tracedPage, {
      ...LANDING_CELLS[name],
      cloudStartupTrace: true,
    });
    const traced = tracedPage.calls.map((call) => call.init?.content);
    // Every cold-start cell takes the cold recorder when traced; no other does.
    assert.equal(
      traced.includes(CLOUD_LIFECYCLE_COLD_INIT_SOURCE),
      COLD_START_CELLS.includes(name),
      name,
    );
    // The trace follows the census, which it needs to be installed first.
    const census = traced.indexOf(GPU_DEVICE_CENSUS_INIT_SOURCE);
    const trace = traced.indexOf(GPU_DEVICE_CLOUD_COMPILE_TRACE_INIT_SOURCE);
    assert.ok(census >= 0 && trace > census, name);
  }
});

test("wiring: a traced page of a cell that is not a lifecycle cell still gets the trace after the census, and no cold recorder", async () => {
  const page = recordingPage();
  await installLandingInitScripts(page, {
    ...LANDING_CELLS["E-G"],
    cloudStartupTrace: true,
  });
  const scripts = page.calls.map((call) => call.init?.content);
  assert.ok(
    scripts.indexOf(GPU_DEVICE_CLOUD_COMPILE_TRACE_INIT_SOURCE) >
      scripts.indexOf(GPU_DEVICE_CENSUS_INIT_SOURCE),
  );
  assert.ok(!scripts.includes(CLOUD_LIFECYCLE_COLD_INIT_SOURCE));
});

test("wiring: readCellInitRecords carries the recorder record of a lifecycle cell and nothing for E-G", async () => {
  const recorder = { installed: true, attached: true };
  const page = recordingPage(
    new Map([
      [pageReadCloudLifecycleRecorder, recorder],
      [pageReadSpatialEvidence, { bridge: { constructed: false } }],
    ]),
  );
  for (const name of COLD_START_CELLS) {
    const cold = await readCellInitRecords(page, LANDING_CELLS[name]);
    assert.deepEqual(
      cold.cloudLifecycle,
      { step: "cold-start", recorder },
      name,
    );
  }
  const spatial = await readCellInitRecords(
    page,
    LANDING_CELLS["E-ON-spatial"],
  );
  assert.deepEqual(spatial.cloudLifecycle.spatial, {
    bridge: { constructed: false },
  });
  const plain = await readCellInitRecords(
    recordingPage(),
    LANDING_CELLS["E-G"],
  );
  assert.equal(plain.cloudLifecycle, undefined);
});

test("wiring: landingVerdicts carries the lifecycle verdicts of a lifecycle page", () => {
  const verdicts = landingVerdicts([coldRecord()], null);
  for (const name of CLOUD_LIFECYCLE_VERDICTS["cold-start"]) {
    assert.ok(
      verdicts.some((v) => v.id === `E-CLOUD-cold:webgpu:scene:run0:${name}`),
      name,
    );
  }
});

test("marked: a lifecycle page whose stage ran on the other renderer reads every lifecycle verdict NOT RUN", () => {
  const outcomes = (record) =>
    Object.fromEntries(
      landingVerdicts([record], null)
        .filter((v) =>
          CLOUD_LIFECYCLE_VERDICTS["cold-start"].some(
            (name) => v.id === `E-CLOUD-cold:webgpu:scene:run0:${name}`,
          ),
        )
        .map((v) => [
          v.id.split(":").pop(),
          v.pass === true ? "PASS" : v.notRun === true ? "NOT RUN" : "FAIL",
        ]),
    );
  // The control: a page whose stage observed the renderer it asked for is judged.
  const matched = outcomes({
    ...coldRecord(),
    stage: { rendererType: "webgpu" },
  });
  for (const name of [
    "cloud-cold-recorder",
    "cloud-cold-first-frame",
    "cloud-cold-no-unbaked-frame",
    "cloud-cold-no-validation-error",
  ]) {
    assert.equal(matched[name], "PASS", name);
  }
  const markedRecord = { ...coldRecord(), stage: { rendererType: "webgl" } };
  const marked = outcomes(markedRecord);
  assert.deepEqual(
    Object.keys(marked).sort(),
    [...CLOUD_LIFECYCLE_VERDICTS["cold-start"]].sort(),
  );
  for (const [name, value] of Object.entries(marked)) {
    assert.equal(value, "NOT RUN", name);
  }
  const reason = landingVerdicts([markedRecord], null).find((v) =>
    v.id.endsWith(":cloud-cold-first-frame"),
  ).reason;
  assert.match(reason, /renderer-mismatch: requested webgpu, observed webgl/);
});

test("marked: a peer page that ran on the other renderer leaves the peer verdict NOT RUN", () => {
  const peer = {
    ...peerPage("E-G", 0, "eg-0.png"),
    stage: { rendererType: "webgl" },
  };
  const verdict = cloudLifecycleVerdicts(
    markRendererMismatch([peer, coldRecord()]),
    { diff: fakeDiff() },
  ).find((v) => v.id.endsWith(":cloud-cold-settled-equals-peer"));
  assert.equal(verdict.notRun, true);
  assert.match(verdict.reason, /E-G has no capture/);
});

// ---------------------------------------------------------------------------
// The recorder against a fake scene
// ---------------------------------------------------------------------------

test("recorder: attached before the clouds, it counts the clouds-on frames, the first drawn frame and the census before the clouds", async () => {
  const scene = fakeScene();
  const census = {
    byLabel: {
      "texture:Globe tile": {
        kind: "texture",
        label: "Globe tile",
        created: 3,
        destroyed: 0,
      },
    },
  };
  await withPageGlobals(
    { viewer: { scene }, __gpuDeviceCensus: census },
    async () => {
      await installRecorder();
      scene.frame({ clouds: false });
      scene.frame({ clouds: false });
      scene.frame({ clouds: true, marchPixels: 0 });
      scene.frame({ clouds: true, marchPixels: 0 });
      scene.frame({
        clouds: true,
        marchPixels: 64,
        noiseBaked: true,
        noise: {},
        qualityFlags: 1,
      });
      for (let i = 0; i < 6; i++) {
        scene.frame({
          clouds: true,
          marchPixels: 64,
          noiseBaked: true,
          noise: {},
          qualityFlags: 1,
        });
      }
      const record = pageReadCloudLifecycleRecorder();
      assert.equal(record.attached, true);
      assert.equal(record.cloudsOffAtAttach, true);
      assert.deepEqual(record.baseline, census);
      assert.equal(record.framesBeforeClouds, 2);
      assert.equal(record.framesWithCloudsOn, 9);
      assert.equal(record.firstCloudsOnFrameNumber, 103);
      assert.equal(record.firstDrawn.cloudFrame, 3);
      assert.equal("weather" in record.firstDrawn, false);
      assert.equal(record.firstDrawn.frameNumber, 105);
      assert.equal(record.drawnFrames, 7);
      assert.equal(record.lastFrameDrawn, true);
      assert.equal(record.unbakedDrawnFrames, 0);
      // Rows stop tailRows after the first drawn frame; the counts go on.
      assert.equal(record.rows.length, 5);
      assert.equal(record.rowsDropped, 4);
      // Reading detaches both listeners.
      assert.equal(scene.listeners.pre.length, 0);
      assert.equal(scene.listeners.post.length, 0);
    },
  );
});

test("cold recorder takes a single PNG in the first current march and composite", async () => {
  const scene = fakeScene();
  let reads = 0;
  let composite = false;
  let preview = true;
  scene.canvas = {
    width: 1024,
    height: 768,
    toDataURL(mime) {
      assert.equal(mime, "image/png");
      reads++;
      return "data:image/png;base64,frame" + scene.frameState.frameNumber;
    },
  };
  scene.listeners.pre.push(() => {
    scene.context._cloudCache.executeSerial = 0;
  });
  scene.listeners.post.push(() => {
    const cache = scene.context._cloudCache;
    cache.executeSerial = composite ? 1 : 0;
    cache.usingStartupPreview = preview;
    cache.selectedMarchDefinesHi = preview ? 2 : 4;
    cache.selectedMarchDefinesExt = 0;
    cache.selectedMarchPipeline = { label: preview ? "preview" : "rich" };
  });
  await withPageGlobals(
    {
      viewer: { scene },
      __webgpuGate: { armedDevices: 1, deviceLost: null, errors: [] },
    },
    async () => {
      vm.runInThisContext(CLOUD_LIFECYCLE_COLD_INIT_SOURCE);
      scene.frame({ clouds: true, marchPixels: 64 });
      assert.equal(reads, 0, "old pass counts do not witness this composite");
      composite = true;
      scene.frame({ clouds: true, marchPixels: 64, marchPass: false });
      assert.equal(reads, 0, "a serial without a march cannot capture");
      scene.frame({
        clouds: true,
        marchPixels: 64,
        noiseBaked: true,
        noise: {},
      });
      assert.equal(reads, 1, "the bytes are frozen before the frame returns");
      preview = false;
      scene.frame({
        clouds: true,
        marchPixels: 64,
        noiseBaked: true,
        noise: {},
      });
      const image = pageTakeFirstCloudImage();
      const record = pageReadCloudLifecycleRecorder();
      assert.equal(image.error, null);
      assert.deepEqual(image.row, record.firstCompletedMarch);
      assert.equal(image.row.selectedMarchDefinesHi, 2);
      assert.equal(image.row.usingStartupPreview, true);
      assert.equal(record.firstNoiseResident.frameNumber, 103);
      assert.equal(record.firstNonPreviewDraw.frameNumber, 104);
      assert.equal(
        record.firstNonPreviewDraw.selectedMarchPipelineLabel,
        "rich",
      );
      assert.deepEqual(image.liveness, {
        frameNumber: 103,
        gateArmed: true,
        deviceLost: null,
      });
      assert.equal(image.dataUrl, "data:image/png;base64,frame103");
      assert.equal(image.width, 1024);
      assert.equal(image.height, 768);
      assert.ok(image.capturedAtMs >= image.row.atMs);
      assert.equal(pageTakeFirstCloudImage(), null);
      assert.equal(reads, 1);
      assert.equal(JSON.stringify(record).includes("base64"), false);
    },
  );
});

test("weather provenance matches a completed composite and the published bytes, without fetching", async () => {
  const scene = fakeScene();
  const map = {},
    fallback = {},
    uniform = {};
  const bytes = new Uint8Array([10, 20, 30, 40]);
  const generated = new Uint8Array([1, 2, 3, 4]);
  let fetchCalls = 0;
  const provider = {
    _publication: {
      version: 5,
      current: { bytes, contentVersion: 4, timeMs: 1000, validTime: "test" },
    },
    getPackedTexture() {
      fetchCalls++;
    },
    getPackedPublication() {
      fetchCalls++;
    },
  };
  const deck = scene.globe.defaultCloudCollection;
  deck._volumetric = { cloudWeatherMap: true };
  deck._weatherState = {
    _provider: provider,
    _owned: provider,
    _seed: "trial",
  };
  scene.canvas = {
    width: 1,
    height: 1,
    toDataURL: () =>
      "data:image/png;base64,frame" + scene.frameState.frameNumber,
  };
  scene.listeners.pre.push(() => {
    scene.context._cloudCache.executeSerial = 5;
  });
  let bound = fallback,
    applied = 0,
    composite = true,
    version = 5,
    contentVersion = 4,
    upload = bytes,
    preview = true,
    mixed = false;
  scene.listeners.post.push(() => {
    const cache = scene.context._cloudCache;
    Object.assign(cache, {
      uniformBuffer: uniform,
      weatherView: map,
      weatherFallbackView: fallback,
      mainBindGroups: [
        { uniformBuffer: uniform, weatherView: bound },
        mixed ? { uniformBuffer: uniform, weatherView: fallback } : null,
      ],
      uniformData: Object.assign(new Float32Array(65), { 64: applied }),
      weatherProviderVersion: version,
      weatherContentVersion: contentVersion,
      weatherProviderBytes: upload,
      proceduralWeatherBytes: generated,
      usingStartupPreview: preview,
    });
    if (composite) cache.executeSerial++;
  });
  await withPageGlobals(
    {
      viewer: { scene },
      __webgpuGate: { armedDevices: 1, errors: [], deviceLost: null },
    },
    async () => {
      installCloudLifecycleRecorder({
        ...RECORDER_CONFIG,
        captureFirstDraw: true,
        tailRows: 4,
      });
      const frame = () => scene.frame({ clouds: true, marchPixels: 4 });
      frame();
      assert.equal(
        globalThis.__cloudLifecycle.firstCompletedMarch.weather.source,
        "fallback",
      );
      bound = map;
      applied = 1;
      upload = bytes.slice();
      frame();
      assert.equal(
        globalThis.__cloudLifecycle.firstCurrentWeatherComposite,
        undefined,
        "equal bytes are not the same publication",
      );
      assert.equal(
        globalThis.__cloudLifecycle.rows.at(-1).weather.source,
        "retained-provider",
      );
      upload = bytes;
      mixed = true;
      frame();
      assert.equal(
        globalThis.__cloudLifecycle.firstCurrentWeatherComposite,
        undefined,
        "cached bindings disagree",
      );
      assert.equal(
        globalThis.__cloudLifecycle.rows.at(-1).weather.view,
        "unknown",
      );
      mixed = false;
      composite = false;
      frame();
      assert.equal(
        globalThis.__cloudLifecycle.firstCurrentWeatherComposite,
        undefined,
        "stale counters cannot witness a weather frame",
      );
      composite = true;
      frame();
      assert.equal(
        globalThis.__cloudLifecycle.firstCurrentWeatherComposite.frameNumber,
        105,
      );
      assert.deepEqual(
        globalThis.__cloudLifecycle.firstCurrentWeatherComposite.weather,
        {
          requestedMap: true,
          providerPresent: true,
          appliedMap: true,
          view: "map",
          source: "current-provider",
          uploadedVersion: 5,
          uploadedContentVersion: 4,
          publishedVersion: 5,
          publishedContentVersion: 4,
          publishedTimeMs: 1000,
          publishedValidTime: "test",
          managedSeed: "trial",
        },
      );
      assert.equal(
        globalThis.__cloudLifecycle.firstNonPreviewCurrentWeatherComposite,
        undefined,
      );
      preview = false;
      version = -1;
      contentVersion = -1;
      upload = null;
      frame();
      assert.equal(
        globalThis.__cloudLifecycle.firstNonPreviewCurrentWeatherComposite,
        undefined,
        "a procedural fallback cannot satisfy the provider request",
      );
      deck._weatherState._provider = undefined;
      frame();
      const record = pageReadCloudLifecycleRecorder();
      assert.equal(
        record.firstNonPreviewCurrentWeatherComposite.frameNumber,
        107,
      );
      assert.equal(
        record.firstNonPreviewCurrentWeatherComposite.weather.source,
        "procedural",
      );
      const firstImage = pageTakeFirstCloudImage();
      const weatherImage = pageTakeFirstWeatherImage();
      assert.equal(firstImage.dataUrl, "data:image/png;base64,frame101");
      assert.equal(weatherImage.dataUrl, "data:image/png;base64,frame105");
      assert.equal(
        weatherImage.row.frameNumber,
        record.firstProviderWeatherComposite.frameNumber,
      );
      assert.equal(weatherImage.row.weather.source, "current-provider");
      assert.equal(pageTakeFirstWeatherImage(), null);
      assert.equal(fetchCalls, 0);
    },
  );
});

test("first cloud and first provider share exactly one read when they reach the same frame", async () => {
  const scene = fakeScene();
  const bytes = Uint8Array.of(1);
  const view = {},
    uniformBuffer = {};
  const publication = { version: 1, current: { bytes, contentVersion: 1 } };
  const collection = scene.globe.defaultCloudCollection;
  collection._volumetric = {
    cloudWeatherMap: true,
    weatherProvider: { _publication: publication },
  };
  let reads = 0;
  scene.canvas = {
    width: 1,
    height: 1,
    toDataURL() {
      reads++;
      return "data:image/png;base64,first";
    },
  };
  scene.listeners.pre.push(() => {
    scene.context._cloudCache.executeSerial = 0;
  });
  scene.listeners.post.push(() => {
    Object.assign(scene.context._cloudCache, {
      uniformBuffer,
      weatherView: view,
      mainBindGroups: [{ uniformBuffer, weatherView: view }],
      uniformData: Object.assign(new Float32Array(65), { 64: 1 }),
      weatherProviderVersion: 1,
      weatherContentVersion: 1,
      weatherProviderBytes: bytes,
      executeSerial: 1,
      usingStartupPreview: false,
    });
  });
  await withPageGlobals(
    {
      viewer: { scene },
      __webgpuGate: { armedDevices: 1, deviceLost: null, errors: [] },
    },
    async () => {
      installCloudLifecycleRecorder({
        ...RECORDER_CONFIG,
        captureFirstDraw: true,
      });
      scene.frame({ clouds: true, marchPixels: 4 });
      scene.frame({ clouds: true, marchPixels: 4 });
      const first = pageTakeFirstCloudImage(),
        weather = pageTakeFirstWeatherImage();
      const record = pageReadCloudLifecycleRecorder();
      assert.equal(reads, 1);
      assert.equal(first.dataUrl, "data:image/png;base64,first");
      assert.equal(weather.dataUrl, undefined);
      assert.equal(weather.sharesFirstCloudImage, true);
      assert.equal(weather.capturedAtMs, first.capturedAtMs);
      assert.equal(weather.row.frameNumber, first.row.frameNumber);
      assert.equal(
        record.firstNonPreviewProviderWeatherComposite.frameNumber,
        first.row.frameNumber,
      );
    },
  );
});

test("cold recorder refuses image readback after device loss", async () => {
  const scene = fakeScene();
  let canvasReads = 0;
  scene.canvas = {
    toDataURL() {
      canvasReads++;
    },
  };
  scene.listeners.pre.push(() => {
    scene.context._cloudCache.executeSerial = 0;
  });
  scene.listeners.post.push(() => {
    scene.context._cloudCache.executeSerial++;
  });
  await withPageGlobals(
    {
      viewer: { scene },
      __webgpuGate: { armedDevices: 1, deviceLost: "lost", errors: [] },
    },
    async () => {
      vm.runInThisContext(CLOUD_LIFECYCLE_COLD_INIT_SOURCE);
      scene.frame({ clouds: true, marchPixels: 64 });
      const image = pageTakeFirstCloudImage();
      assert.equal(canvasReads, 0);
      assert.equal(image.dataUrl, null);
      assert.match(image.error, /WebGPU error gate/);
      assert.equal(image.liveness.deviceLost, "lost");
      pageReadCloudLifecycleRecorder();
    },
  );
});

test("recorder: a drawn frame without resident baked noise is counted", async () => {
  const scene = fakeScene();
  await withPageGlobals({ viewer: { scene } }, async () => {
    await installRecorder();
    scene.frame({
      clouds: true,
      marchPixels: 64,
      noiseBaked: false,
      noise: null,
    });
    scene.frame({ clouds: true, marchPixels: 0, noiseBaked: false });
    scene.frame({ clouds: true, marchPixels: 64, noiseBaked: true, noise: {} });
    const record = pageReadCloudLifecycleRecorder();
    assert.equal(record.drawnFrames, 2);
    assert.equal(record.unbakedDrawnFrames, 1);
    assert.equal(record.firstUnbakedDrawn.cloudFrame, 1);
  });
});

test("recorder: attached with the clouds already on, it says so", async () => {
  const scene = fakeScene({ cloudsOn: true });
  await withPageGlobals({ viewer: { scene } }, async () => {
    await installRecorder();
    const record = pageReadCloudLifecycleRecorder();
    assert.equal(record.cloudsOffAtAttach, false);
  });
});

test("recorder: without a viewer it records why it never attached", async () => {
  await withPageGlobals({}, async () => {
    installCloudLifecycleRecorder({ ...RECORDER_CONFIG, attachDeadlineMs: -1 });
    const record = pageReadCloudLifecycleRecorder();
    assert.equal(record.attached, false);
    assert.match(record.attachReason, /never appeared/);
  });
});

test("recorder: the serialised init source installs the same recorder, reading the pass names once", async () => {
  const scene = fakeScene();
  await withPageGlobals({ viewer: { scene } }, async () => {
    vm.runInThisContext(CLOUD_LIFECYCLE_INIT_SOURCE);
    scene.frame({ clouds: false, cache: false });
    scene.frame({ clouds: true, marchPixels: 4, noiseBaked: true, noise: {} });
    scene.frame({ clouds: true, marchPixels: 4, noiseBaked: true, noise: {} });
    const record = pageReadCloudLifecycleRecorder();
    assert.equal(record.attached, true);
    assert.equal(record.passNamesRead, true);
    assert.equal(record.drawnFrames, 2);
    assert.equal(record.framesBeforePassNames, 0);
    assert.equal(scene.statisticsReads, 1);
  });
});

test("recorder: march pixels without an encoded march pass are not a drawn frame", async () => {
  const scene = fakeScene();
  await withPageGlobals({ viewer: { scene } }, async () => {
    await installRecorder();
    scene.frame({
      clouds: true,
      marchPixels: 64,
      marchPass: false,
      noiseBaked: false,
    });
    scene.frame({
      clouds: true,
      marchPixels: 64,
      marchPass: true,
      noiseBaked: true,
      noise: {},
    });
    const record = pageReadCloudLifecycleRecorder();
    assert.equal(record.passNamesRead, true);
    assert.equal(record.drawnFrames, 1);
    assert.equal(record.marchPixelsWithoutPass, 1);
    assert.equal(record.unbakedDrawnFrames, 0);
    assert.equal(record.firstDrawn.cloudFrame, 2);
  });
});

test("recorder: a page without the cloud statistics leaves every frame unread, never guessed", async () => {
  const scene = fakeScene({ passNames: null });
  await withPageGlobals({ viewer: { scene } }, async () => {
    await installRecorder();
    scene.frame({ clouds: true, marchPixels: 64, noiseBaked: true, noise: {} });
    scene.frame({ clouds: true, marchPixels: 64, noiseBaked: true, noise: {} });
    const record = pageReadCloudLifecycleRecorder();
    assert.equal(record.passNamesRead, false);
    assert.match(record.passNamesError, /is absent/);
    assert.equal(record.framesBeforePassNames, 2);
    assert.equal(record.drawnFrames, 0);
  });
});

test("recorder: statistics that name no march pass leave every frame unread", async () => {
  const scene = fakeScene({
    passNames: ["CloudShadow map pass", "Cloud texture copy"],
  });
  await withPageGlobals({ viewer: { scene } }, async () => {
    await installRecorder();
    scene.frame({ clouds: true, marchPixels: 64, noiseBaked: true, noise: {} });
    const record = pageReadCloudLifecycleRecorder();
    assert.equal(record.passNamesRead, false);
    assert.match(record.passNamesError, /no march pass label/);
    assert.equal(record.drawnFrames, 0);
  });
});

test("recorder: a subframe installs nothing", async () => {
  const scene = fakeScene();
  await withPageGlobals({ viewer: { scene }, top: {} }, async () => {
    await installRecorder();
    assert.equal(globalThis.__cloudLifecycle, undefined);
    assert.equal(scene.listeners.post.length, 0);
  });
});

// ---------------------------------------------------------------------------
// The switch-off and the teardown sequence
// ---------------------------------------------------------------------------

function switchViewer({ refuse = false } = {}) {
  let enable = true;
  const collection = {
    get enableVolumetric() {
      return enable;
    },
    set enableVolumetric(value) {
      if (!refuse) {
        enable = value;
      }
    },
  };
  const scene = {
    renders: 0,
    render() {
      this.renders++;
    },
    globe: { defaultCloudCollection: collection },
    context: { _device: { queue: { onSubmittedWorkDone: async () => {} } } },
  };
  return { scene, clock: { currentTime: 0 } };
}

test("teardown: the switch-off reads the collection back off, renders its frames and awaits the device", async () => {
  const viewer = switchViewer();
  await withPageGlobals(
    { viewer, requestAnimationFrame: (cb) => setTimeout(cb, 0) },
    async () => {
      const result = await pageSwitchCloudsOff({
        frames: 3,
        ackTimeoutMs: 1000,
      });
      assert.equal(result.switchedOff, true);
      assert.equal(result.readBack, false);
      assert.equal(result.framesRendered, 5);
      assert.equal(viewer.scene.renders, 5);
      assert.equal(result.workDone, true);
      assert.equal(result.threw, null);
    },
  );
});

test("teardown: a collection that stays on reads as not switched off", async () => {
  const viewer = switchViewer({ refuse: true });
  await withPageGlobals(
    { viewer, requestAnimationFrame: (cb) => setTimeout(cb, 0) },
    async () => {
      const result = await pageSwitchCloudsOff({
        frames: 1,
        ackTimeoutMs: 1000,
      });
      assert.equal(result.switchedOff, false);
      assert.equal(result.readBack, true);
    },
  );
});

test("teardown: the held-device wait reads the holder's device", async () => {
  await withPageGlobals(
    {
      __landingDeviceHolder: {
        widget: {
          scene: {
            context: {
              _device: { queue: { onSubmittedWorkDone: async () => {} } },
            },
          },
        },
      },
    },
    async () => {
      assert.deepEqual(
        await pageAwaitHeldDevice({ ackTimeoutMs: 1000, settleMs: 0 }),
        {
          workDone: true,
        },
      );
    },
  );
  await withPageGlobals({}, async () => {
    assert.equal(
      (await pageAwaitHeldDevice({ ackTimeoutMs: 1000, settleMs: 0 })).workDone,
      null,
    );
  });
});

const censusOf = (rows) => ({
  byLabel: Object.fromEntries(
    rows.map(([kind, label, created, destroyed, freedByDevice = 0]) => [
      `${kind}:${label}`,
      {
        kind,
        label,
        created,
        destroyed,
        freedByDevice,
        // The census keeps these on every pipeline row.
        ...(kind.endsWith("Pipeline") ? { pending: 0, rejected: 0 } : {}),
      },
    ]),
  ),
});

test("teardown: the sequence switches off, holds the device, destroys, waits, reads, releases, and reads the cloud rows after each", async () => {
  const censuses = [
    censusOf([
      ["texture", "CloudNoise Shape", 1, 0],
      ["renderPipeline", "ProceduralClouds 1", 1, 0],
      ["texture", "Globe tile", 4, 0],
    ]),
    censusOf([["texture", "CloudNoise Shape", 1, 0]]),
    censusOf([["texture", "CloudNoise Shape", 1, 1]]),
    censusOf([["texture", "CloudNoise Shape", 1, 1]]),
  ];
  let reads = 0;
  const page = recordingPage(
    new Map([
      [pageSwitchCloudsOff, { switchedOff: true }],
      [pageHoldDevice, { held: true, sameDevice: true }],
      [pageDestroyViewer, { destroyed: true, threw: null }],
      [pageAwaitHeldDevice, { workDone: true }],
      [pageReleaseDeviceHolder, { released: true, threw: null }],
    ]),
  );
  const result = await runCloudTeardownSteps({
    page,
    readCensus: async () => censuses[reads++],
    readGate: async () => ({ errors: reads > 2 ? ["x"] : [] }),
    limits: { offFrames: 7 },
  });
  assert.deepEqual(
    page.calls.map((call) => call.fn),
    [
      pageSwitchCloudsOff,
      pageHoldDevice,
      pageDestroyViewer,
      pageAwaitHeldDevice,
      pageReleaseDeviceHolder,
    ],
  );
  assert.equal(page.calls[0].arg.frames, 7);
  assert.deepEqual(
    result.rows.afterScene.map((row) => `${row.kind}:${row.label}:${row.live}`),
    ["texture:CloudNoise Shape:1"],
  );
  assert.equal(result.rows.afterDestroy[0].live, 0);
  assert.deepEqual(result.gate, {
    afterScene: 0,
    afterOff: 0,
    afterDestroy: 1,
    afterRelease: 1,
  });
  assert.equal(result.keepDevice.available, true);
  assert.equal(
    result.keepDevice.owners[0].classification,
    "released at teardown",
  );
});

test("teardown: no holder release is attempted when no holder was made", async () => {
  const page = recordingPage(
    new Map([
      [pageHoldDevice, { held: false, reason: "CesiumWidget.createAsync" }],
    ]),
  );
  const result = await runCloudTeardownSteps({
    page,
    readCensus: async () => censusOf([]),
    readGate: async () => ({ errors: [] }),
  });
  assert.ok(!page.calls.some((call) => call.fn === pageReleaseDeviceHolder));
  assert.equal(result.keepDevice.available, false);
});

test("teardown: readCellInitRecords reads the recorder before the teardown destroys the viewer", async () => {
  const page = recordingPage(
    new Map([
      [pageReadCloudLifecycleRecorder, { installed: true }],
      [pageHoldDevice, { held: false }],
    ]),
  );
  await readCellInitRecords(page, LANDING_CELLS["E-CLOUD-teardown"]);
  const order = page.calls.map((call) => call.fn);
  assert.ok(order.indexOf(pageReadCloudLifecycleRecorder) >= 0);
  assert.ok(
    order.indexOf(pageReadCloudLifecycleRecorder) <
      order.indexOf(pageDestroyViewer),
  );
});

test("teardown: cloud rows are textures and buffers whose label names a cloud or the weather map", () => {
  const rows = cloudResourceRows(
    censusOf([
      ["texture", "CloudNoise Shape", 2, 1],
      ["buffer", "Cloud geographic view query", 1, 0, 1],
      ["texture", "WeatherMap", 1, 0],
      ["computePipeline", "Cloud geographic columns", 1, 0],
      ["texture", "Globe tile", 1, 0],
    ]),
  );
  assert.deepEqual(
    rows.map((row) => `${row.kind}:${row.label}:${row.live}`),
    [
      "buffer:Cloud geographic view query:0",
      "texture:CloudNoise Shape:1",
      "texture:WeatherMap:1",
    ],
  );
});

// ---------------------------------------------------------------------------
// The verdicts: one class table per step
// ---------------------------------------------------------------------------

const outcome = (v) =>
  v.pass === true ? "PASS" : v.notRun === true ? "NOT RUN" : "FAIL";

function outcomesOf(verdicts, prefix) {
  return Object.fromEntries(
    verdicts
      .filter((v) => v.id.startsWith(prefix))
      .map((v) => [v.id.slice(prefix.length), outcome(v)]),
  );
}

const allPass = (names) =>
  Object.fromEntries(names.map((name) => [name, "PASS"]));
const allNotRun = (names) =>
  Object.fromEntries(names.map((name) => [name, "NOT RUN"]));

function teardownRecord() {
  const row = (label, live, destroyed = 0) => ({
    kind: "texture",
    label,
    created: live + destroyed,
    destroyed,
    freedByDevice: 0,
    live,
    seen: true,
  });
  return {
    cell: "E-CLOUD-teardown",
    renderer: "webgpu",
    page: "scene",
    run: 0,
    notRun: null,
    gate: { errorCount: 0, deviceLost: null, errors: [] },
    console: { errors: 0, pageErrors: 0, first: [] },
    cloudLifecycle: {
      step: "teardown",
      recorder: {
        installed: true,
        attached: true,
        cloudsOffAtAttach: true,
        baseline: censusOf([
          ["texture", "WeatherMap Fallback (1x1 white)", 1, 0],
        ]),
      },
      teardown: {
        off: { switchedOff: true, readBack: false, threw: null },
        hold: { held: true, sameDevice: true },
        destroy: { destroyed: true, threw: null },
        gate: { afterScene: 0, afterOff: 0, afterDestroy: 0, afterRelease: 0 },
        rows: {
          afterScene: [
            row("CloudNoise Shape", 1),
            row("WeatherMap Fallback (1x1 white)", 1),
          ],
          afterOff: [
            row("CloudNoise Shape", 1),
            row("WeatherMap Fallback (1x1 white)", 1),
          ],
          afterDestroy: [
            row("CloudNoise Shape", 0, 1),
            row("WeatherMap Fallback (1x1 white)", 1),
          ],
          afterRelease: [
            row("CloudNoise Shape", 0, 1),
            row("WeatherMap Fallback (1x1 white)", 0),
          ],
        },
        keepDevice: { available: true, owners: [] },
      },
    },
  };
}

const TEARDOWN = CLOUD_LIFECYCLE_VERDICTS.teardown;
const TEARDOWN_CASES = [
  ["clean", () => {}, {}],
  [
    "switch-off not read back",
    (r) => {
      r.cloudLifecycle.teardown.off.switchedOff = false;
    },
    { "cloud-teardown-steps": "FAIL" },
  ],
  [
    "switch-off threw",
    (r) => {
      r.cloudLifecycle.teardown.off.threw = "boom";
    },
    { "cloud-teardown-steps": "FAIL" },
  ],
  [
    "viewer.destroy threw",
    (r) => {
      r.cloudLifecycle.teardown.destroy = {
        destroyed: false,
        threw: "removeChild",
      };
    },
    { "cloud-teardown-steps": "FAIL" },
  ],
  [
    "a validation error",
    (r) => {
      r.gate.errorCount = 1;
      r.gate.errors = ["destroyed texture used in a submit"];
    },
    { "cloud-teardown-no-validation-error": "FAIL" },
  ],
  [
    "an unexpected device loss",
    (r) => {
      r.gate.deviceLost = { reason: "unknown" };
    },
    { "cloud-teardown-no-validation-error": "FAIL" },
  ],
  [
    "no gate reading",
    (r) => {
      delete r.gate;
    },
    { "cloud-teardown-no-validation-error": "NOT RUN" },
  ],
  [
    "a console error",
    (r) => {
      r.console.errors = 1;
    },
    { "cloud-teardown-no-console-error": "FAIL" },
  ],
  [
    "an uncaught page error",
    (r) => {
      r.console.pageErrors = 1;
    },
    { "cloud-teardown-no-console-error": "FAIL" },
  ],
  [
    "no console reading",
    (r) => {
      delete r.console;
    },
    { "cloud-teardown-no-console-error": "NOT RUN" },
  ],
  [
    "a cloud row still live after the destruction",
    (r) => {
      r.cloudLifecycle.teardown.rows.afterDestroy[0] = {
        ...r.cloudLifecycle.teardown.rows.afterDestroy[0],
        live: 1,
        destroyed: 0,
      };
    },
    { "cloud-teardown-counts-restored": "FAIL" },
  ],
  [
    "a baseline row below its count before the clouds",
    (r) => {
      r.cloudLifecycle.teardown.rows.afterDestroy[1] = {
        ...r.cloudLifecycle.teardown.rows.afterDestroy[1],
        live: 0,
      };
    },
    { "cloud-teardown-counts-restored": "FAIL" },
  ],
  [
    "no cloud row ever above its count before the clouds",
    (r) => {
      r.cloudLifecycle.teardown.rows.afterScene = [
        r.cloudLifecycle.teardown.rows.afterScene[1],
      ];
    },
    { "cloud-teardown-counts-restored": "FAIL" },
  ],
  [
    "the holder on another device",
    (r) => {
      r.cloudLifecycle.teardown.keepDevice = {
        available: false,
        reason: "NOT AVAILABLE: the holder's device is not the viewer's device",
      };
    },
    { "cloud-teardown-counts-restored": "NOT RUN" },
  ],
  [
    "the recorder attached after the clouds were on",
    (r) => {
      r.cloudLifecycle.recorder.cloudsOffAtAttach = false;
    },
    { "cloud-teardown-counts-restored": "NOT RUN" },
  ],
  [
    "the recorder never attached",
    (r) => {
      r.cloudLifecycle.recorder.attached = false;
    },
    { "cloud-teardown-counts-restored": "NOT RUN" },
  ],
  [
    "no teardown record",
    (r) => {
      delete r.cloudLifecycle.teardown;
    },
    allNotRun(TEARDOWN),
  ],
  [
    "the stage did not apply",
    (r) => {
      r.notRun = "the stage did not apply cloudsEnabled";
    },
    allNotRun(TEARDOWN),
  ],
];

for (const [name, mutate, expected] of TEARDOWN_CASES) {
  test(`class teardown: ${name}`, () => {
    const record = teardownRecord();
    mutate(record);
    const got = outcomesOf(
      cloudLifecycleVerdicts([record]),
      "E-CLOUD-teardown:webgpu:scene:run0:",
    );
    assert.deepEqual(got, { ...allPass(TEARDOWN), ...expected });
  });
}

/** A diff over made captures: the changed pixels are looked up by path pair. */
function fakeDiff(table = {}) {
  return (a, b) => {
    const key = `${a.path}|${b.path}`;
    const changedPx = table[key] ?? table[`${b.path}|${a.path}`] ?? 0;
    return { measured: true, changedPx, mismatchPct: changedPx / 100 };
  };
}

function coldRecord() {
  const first = { cloudFrame: 4, frameNumber: 210, atMs: 1500 };
  return {
    cell: "E-CLOUD-cold",
    renderer: "webgpu",
    page: "scene",
    run: 0,
    notRun: null,
    capture: { path: "cold-0.png" },
    startup: { stagedAtMs: 1400 },
    gate: { errorCount: 0, deviceLost: null, errors: [] },
    cloudLifecycle: {
      step: "cold-start",
      recorder: {
        installed: true,
        attached: true,
        cloudsOffAtAttach: true,
        framesBeforeClouds: 3,
        framesWithCloudsOn: 400,
        firstCloudsOnFrameStartMs: 1410,
        firstCloudsOnFrameNumber: 207,
        firstDrawn: first,
        drawnFrames: 397,
        lastFrameDrawn: true,
        unbakedDrawnFrames: 0,
        listenerErrors: 0,
        passNamesRead: true,
        passNamesError: null,
        framesBeforePassNames: 0,
        marchPixelsWithoutPass: 6,
      },
    },
  };
}

const peerPage = (cell, run, path, extra = {}) => ({
  cell,
  renderer: "webgpu",
  page: "scene",
  run,
  notRun: null,
  capture: { path },
  ...extra,
});

const COLD = CLOUD_LIFECYCLE_VERDICTS["cold-start"];
const COLD_CASES = [
  ["clean", () => {}, {}],
  [
    "no frame drew clouds",
    (r) => {
      const c = r.cloudLifecycle.recorder;
      c.firstDrawn = null;
      c.drawnFrames = 0;
      c.lastFrameDrawn = false;
    },
    {
      "cloud-cold-first-frame": "FAIL",
      "cloud-cold-no-unbaked-frame": "NOT RUN",
    },
  ],
  [
    "a drawn frame without resident baked noise",
    (r) => {
      r.cloudLifecycle.recorder.unbakedDrawnFrames = 1;
    },
    { "cloud-cold-no-unbaked-frame": "FAIL" },
  ],
  [
    "a recorder listener error",
    (r) => {
      r.cloudLifecycle.recorder.listenerErrors = 1;
    },
    { "cloud-cold-no-unbaked-frame": "FAIL" },
  ],
  [
    "the march pass names not read",
    (r) => {
      r.cloudLifecycle.recorder.passNamesRead = false;
      r.cloudLifecycle.recorder.passNamesError =
        "CLOUD_TIMED_PASS_NAMES is not exported";
    },
    {
      "cloud-cold-recorder": "NOT RUN",
      "cloud-cold-first-frame": "NOT RUN",
      "cloud-cold-no-unbaked-frame": "NOT RUN",
    },
  ],
  [
    "clouds-on frames before the pass names were read",
    (r) => {
      r.cloudLifecycle.recorder.framesBeforePassNames = 2;
    },
    {
      "cloud-cold-recorder": "NOT RUN",
      "cloud-cold-first-frame": "NOT RUN",
      "cloud-cold-no-unbaked-frame": "NOT RUN",
    },
  ],
  [
    "the recorder attached after the clouds were on",
    (r) => {
      r.cloudLifecycle.recorder.cloudsOffAtAttach = false;
    },
    {
      "cloud-cold-recorder": "NOT RUN",
      "cloud-cold-first-frame": "NOT RUN",
      "cloud-cold-no-unbaked-frame": "NOT RUN",
    },
  ],
  [
    "the recorder never attached",
    (r) => {
      r.cloudLifecycle.recorder.attached = false;
    },
    {
      "cloud-cold-recorder": "NOT RUN",
      "cloud-cold-first-frame": "NOT RUN",
      "cloud-cold-no-unbaked-frame": "NOT RUN",
    },
  ],
  [
    "no recorder",
    (r) => {
      r.cloudLifecycle.recorder = { installed: false };
    },
    allNotRun(COLD),
  ],
  [
    "a validation error",
    (r) => {
      r.gate.errorCount = 2;
    },
    { "cloud-cold-no-validation-error": "FAIL" },
  ],
  [
    "the stage did not apply",
    (r) => {
      r.notRun = "the stage did not apply cloudsEnabled";
    },
    allNotRun(COLD),
  ],
];

for (const [name, mutate, expected] of COLD_CASES) {
  test(`class cold-start: ${name}`, () => {
    const record = coldRecord();
    mutate(record);
    const got = outcomesOf(
      cloudLifecycleVerdicts([peerPage("E-G", 0, "eg-0.png"), record], {
        diff: fakeDiff(),
      }),
      "E-CLOUD-cold:webgpu:scene:run0:",
    );
    assert.deepEqual(got, { ...allPass(COLD), ...expected });
  });
}

const PEER_CASES = [
  ["equal frames on one run", [peerPage("E-G", 0, "eg-0.png")], {}, "PASS"],
  [
    "one changed pixel on one run",
    [peerPage("E-G", 0, "eg-0.png")],
    { "eg-0.png|cold-0.png": 1 },
    "FAIL",
  ],
  [
    "within the peer's run-to-run band",
    [peerPage("E-G", 0, "eg-0.png"), peerPage("E-G", 1, "eg-1.png")],
    { "eg-0.png|cold-0.png": 5, "eg-0.png|eg-1.png": 7 },
    "PASS",
  ],
  [
    "outside the peer's run-to-run band",
    [peerPage("E-G", 0, "eg-0.png"), peerPage("E-G", 1, "eg-1.png")],
    { "eg-0.png|cold-0.png": 9, "eg-0.png|eg-1.png": 7 },
    "FAIL",
  ],
  ["the peer is not in the run", [], {}, "NOT RUN"],
  [
    "the peer was not run",
    [peerPage("E-G", 0, "eg-0.png", { notRun: "the stage did not apply x" })],
    {},
    "NOT RUN",
  ],
  [
    "the peer is on the other renderer",
    [{ ...peerPage("E-G", 0, "eg-0.png"), renderer: "webgl" }],
    {},
    "NOT RUN",
  ],
];

for (const [name, peers, table, expected] of PEER_CASES) {
  test(`class cold-start peer: ${name}`, () => {
    const got = outcomesOf(
      cloudLifecycleVerdicts([...peers, coldRecord()], {
        diff: fakeDiff(table),
      }),
      "E-CLOUD-cold:webgpu:scene:run0:",
    );
    assert.equal(got["cloud-cold-settled-equals-peer"], expected);
  });
}

test("class cold-start peer: the page on run 1 is compared with the peer of run 1", () => {
  const page = { ...coldRecord(), run: 1, capture: { path: "cold-1.png" } };
  const verdicts = cloudLifecycleVerdicts(
    [peerPage("E-G", 0, "eg-0.png"), peerPage("E-G", 1, "eg-1.png"), page],
    // Run 1's peer equals the page; run 0's differs from it by 40 pixels.
    { diff: fakeDiff({ "eg-0.png|cold-1.png": 40 }) },
  );
  const got = outcomesOf(verdicts, "E-CLOUD-cold:webgpu:scene:run1:");
  assert.equal(got["cloud-cold-settled-equals-peer"], "PASS");
  const verdict = verdicts.find((v) =>
    v.id.endsWith(":run1:cloud-cold-settled-equals-peer"),
  );
  assert.equal(verdict.changedPx, 0);
});

test("class cold-start: the first frame's count and milliseconds are on the verdict", () => {
  const verdict = cloudLifecycleVerdicts(
    [peerPage("E-G", 0, "eg-0.png"), coldRecord()],
    {
      diff: fakeDiff(),
    },
  ).find((v) => v.id.endsWith(":cloud-cold-first-frame"));
  assert.equal(verdict.cloudFrame, 4);
  assert.equal(verdict.frameNumber, 210);
  assert.equal(verdict.msFromCloudsOn, 90);
  assert.equal(verdict.msFromStaged, 100);
});

function spatialRecord(page) {
  const on = page !== "off";
  return {
    cell: "E-ON-spatial",
    renderer: "webgpu",
    page,
    run: 0,
    notRun: null,
    capture: { path: `spatial-${page}-0.png` },
    gate: { errorCount: 0, deviceLost: null, errors: [] },
    census: on
      ? censusOf([
          ["renderPipeline", "Cloud spatial consumer 1:1:main", 1, 0],
          ["renderPipeline", "Cloud spatial consumer 1:2:mask", 1, 0],
          ["buffer", "Cloud geographic view query", 1, 0],
        ])
      : censusOf([["renderPipeline", "ProceduralClouds 1", 1, 0]]),
    cloudLifecycle: {
      step: "spatial",
      recorder: {
        installed: true,
        attached: true,
        passNamesRead: true,
        drawnFrames: 300,
        lastFrameDrawn: true,
        proxyShaderModules: Object.fromEntries(
          SPATIAL_PROXY_MODULE_LABELS.map((label) => [label, on ? 1 : 0]),
        ),
      },
      spatial: {
        webgpu: true,
        bridge: on
          ? {
              constructed: true,
              modulesLoaded: true,
              unitBuilt: true,
              failedLoad: false,
              disposed: false,
              error: null,
              cleanupError: null,
            }
          : { constructed: false },
        statistics: null,
      },
    },
  };
}

const rejectConsumer = (r) => {
  r.census.byLabel["renderPipeline:Cloud spatial consumer 1:1:main"].rejected =
    1;
};

const SPATIAL_ON = CLOUD_LIFECYCLE_VERDICTS.spatialOn;
const SPATIAL_ON_CASES = [
  ["clean", () => {}, {}],
  [
    "no bridge",
    (r) => {
      r.cloudLifecycle.spatial.bridge = { constructed: false };
    },
    { "spatial-path-built": "FAIL" },
  ],
  [
    "modules never loaded",
    (r) => {
      r.cloudLifecycle.spatial.bridge.modulesLoaded = false;
    },
    { "spatial-path-built": "FAIL" },
  ],
  [
    "no unit",
    (r) => {
      r.cloudLifecycle.spatial.bridge.unitBuilt = false;
    },
    { "spatial-path-built": "FAIL" },
  ],
  [
    "a bridge error",
    (r) => {
      r.cloudLifecycle.spatial.bridge.error =
        "Cloud formed-node encoder admission failed.";
    },
    { "spatial-path-built": "FAIL" },
  ],
  [
    "no consumer pipeline",
    (r) => {
      r.census = censusOf([["buffer", "Cloud geographic view query", 1, 0]]);
    },
    { "spatial-path-built": "FAIL" },
  ],
  [
    "a rejected spatial pipeline",
    rejectConsumer,
    { "spatial-path-built": "FAIL" },
  ],
  [
    "no cloud drawn",
    (r) => {
      r.cloudLifecycle.recorder.drawnFrames = 0;
      r.cloudLifecycle.recorder.lastFrameDrawn = false;
    },
    { "spatial-clouds-drawn": "FAIL" },
  ],
  [
    "the last frame drew no cloud",
    (r) => {
      r.cloudLifecycle.recorder.lastFrameDrawn = false;
    },
    { "spatial-clouds-drawn": "FAIL" },
  ],
  [
    "a validation error",
    (r) => {
      r.gate.errorCount = 1;
    },
    { "spatial-no-validation-error": "FAIL" },
  ],
  [
    "the march pass names not read",
    (r) => {
      r.cloudLifecycle.recorder.passNamesRead = false;
    },
    { "spatial-clouds-drawn": "NOT RUN" },
  ],
  [
    "no spatial reading",
    (r) => {
      delete r.cloudLifecycle.spatial;
    },
    allNotRun(SPATIAL_ON),
  ],
  [
    "the dial not applied (a tree without it)",
    (r) => {
      r.notRun =
        "the stage did not apply experimental.cloudSpatialHlod, cloudsEnabled";
    },
    allNotRun(SPATIAL_ON),
  ],
];

for (const page of ["hlod", "impostor"]) {
  for (const [name, mutate, expected] of SPATIAL_ON_CASES) {
    test(`class spatial ${page}: ${name}`, () => {
      const record = spatialRecord(page);
      mutate(record);
      const got = outcomesOf(
        cloudLifecycleVerdicts([record], { diff: fakeDiff() }),
        `E-ON-spatial:webgpu:${page}:run0:`,
      );
      assert.deepEqual(got, { ...allPass(SPATIAL_ON), ...expected });
    });
  }
}

const SPATIAL_OFF = CLOUD_LIFECYCLE_VERDICTS.spatialOff;
const SPATIAL_OFF_CASES = [
  ["clean", () => {}, {}, true],
  [
    "a spatial pipeline created",
    (r) => {
      r.census = censusOf([
        ["renderPipeline", "Cloud spatial consumer 1:1:main", 1, 0],
      ]);
    },
    { "spatial-off-no-spatial-path": "FAIL" },
    true,
  ],
  [
    "a spatial resource created",
    (r) => {
      r.census = censusOf([
        ["texture", "Cloud geographic optical hierarchy", 1, 1],
      ]);
    },
    { "spatial-off-no-spatial-path": "FAIL" },
    true,
  ],
  [
    "a bridge built",
    (r) => {
      r.cloudLifecycle.spatial.bridge = { constructed: true };
    },
    { "spatial-off-no-spatial-path": "FAIL" },
    true,
  ],
  [
    "a frame unlike the peer's",
    () => {},
    { "spatial-off-equals-peer": "FAIL" },
    true,
    { "ew-0.png|spatial-off-0.png": 3 },
  ],
  [
    "the peer not in the run",
    () => {},
    { "spatial-off-equals-peer": "NOT RUN" },
    false,
  ],
  [
    "no cloud drawn",
    (r) => {
      r.cloudLifecycle.recorder.drawnFrames = 0;
    },
    { "spatial-clouds-drawn": "FAIL" },
    true,
  ],
  [
    "a validation error",
    (r) => {
      r.gate.errorCount = 1;
    },
    { "spatial-no-validation-error": "FAIL" },
    true,
  ],
  [
    "the dials not applied (a tree without them)",
    (r) => {
      r.notRun = "the stage did not apply experimental.cloudSpatialHlod";
    },
    allNotRun(SPATIAL_OFF),
    true,
  ],
];

for (const [
  name,
  mutate,
  expected,
  withPeer,
  table = {},
] of SPATIAL_OFF_CASES) {
  test(`class spatial off: ${name}`, () => {
    const record = spatialRecord("off");
    mutate(record);
    const pages = withPeer
      ? [peerPage("E-W-ground", 0, "ew-0.png"), record]
      : [record];
    const got = outcomesOf(
      cloudLifecycleVerdicts(pages, { diff: fakeDiff(table) }),
      "E-ON-spatial:webgpu:off:run0:",
    );
    assert.deepEqual(got, { ...allPass(SPATIAL_OFF), ...expected });
  });
}

test("class spatial: a WebGL page and a page of another cell yield no lifecycle verdict", () => {
  const webgl = { ...spatialRecord("hlod"), renderer: "webgl" };
  const other = { ...coldRecord(), cell: "E-G" };
  assert.deepEqual(
    cloudLifecycleVerdicts([webgl, other], { diff: fakeDiff() }),
    [],
  );
});

// ---------------------------------------------------------------------------
// End to end: the real probe on the kit's fake browser
// ---------------------------------------------------------------------------

let tempRoot;
before(() => {
  tempRoot = mkLaneTmp("landing-cloud-lifecycle-");
});
after(() => {
  removeLaneTmp(tempRoot);
});
const { p14Run } = landingRunners(() => tempRoot);

/** The fake browser with the lifecycle page functions answered from `answers`. */
function answering(answers) {
  return (browser) => ({
    ...browser,
    async newContext(options) {
      const context = await browser.newContext(options);
      return {
        ...context,
        async newPage() {
          const page = await context.newPage();
          const evaluate = page.evaluate.bind(page);
          page.evaluate = async (fn, arg) =>
            answers.has(fn) ? answers.get(fn)(arg) : evaluate(fn, arg);
          return page;
        },
      };
    },
  });
}

const drawnRecorder = () => ({
  ...coldRecord().cloudLifecycle.recorder,
  baseline: censusOf([]),
});

test("map-on report banks a later provider PNG or refers to its first cloud PNG", async () => {
  for (const shared of [false, true]) {
    const name = "provider-image-" + shared;
    const initial = path.join(tempRoot, name + "-initial.png");
    const fixture = shared
      ? initial
      : path.join(tempRoot, name + "-mapped.png");
    writePng(initial, 1);
    if (!shared) writePng(fixture, 2);
    const initialPng =
      "data:image/png;base64," + fs.readFileSync(initial).toString("base64");
    const png =
      "data:image/png;base64," + fs.readFileSync(fixture).toString("base64");
    const witness = (frameNumber) => ({
      row: { frameNumber, atMs: frameNumber },
      error: null,
      liveness: { gateArmed: true, deviceLost: null, frameNumber },
    });
    const answers = new Map([
      [
        stageLandingCellInPage,
        () => ({
          rendererType: "webgpu",
          dials: { cloudsEnabled: { observed: true } },
          notApplied: [],
          cloud: { truth: { config: { cloudWeatherMap: true } } },
        }),
      ],
      [pageTakeFirstCloudImage, () => ({ ...witness(3), dataUrl: initialPng })],
      [
        pageTakeFirstWeatherImage,
        () =>
          shared
            ? { ...witness(3), sharesFirstCloudImage: true }
            : { ...witness(6), dataUrl: png },
      ],
      [pageReadCloudLifecycleRecorder, () => drawnRecorder()],
    ]);
    const { report } = await p14Run(
      name,
      [
        "--cells",
        "E-CLOUD-cold,E-G",
        "--renderer",
        "webgpu",
        "--cloud-startup-trace",
      ],
      {},
      undefined,
      answering(answers),
    );
    const cold = report.pages.find((p) => p.cell === "E-CLOUD-cold");
    assert.equal(
      cold.firstWeatherImage.file === cold.firstCloudImage.file,
      shared,
    );
    assert.equal(
      cold.firstWeatherImage.sha256 === cold.firstCloudImage.sha256,
      shared,
    );
    assert.equal(cold.firstWeatherImage.row.frameNumber, shared ? 3 : 6);
    assert.deepEqual(
      fs.readFileSync(
        path.join(tempRoot, name, "out", cold.firstWeatherImage.file),
      ),
      fs.readFileSync(fixture),
    );
    assert.equal(JSON.stringify(cold).includes("base64"), false);
  }
});

test("end to end: E-G beside E-CLOUD-cold and E-CLOUD-teardown reports every lifecycle verdict of both pages", async () => {
  const answers = new Map([
    [pageReadCloudLifecycleRecorder, () => drawnRecorder()],
    [
      pageSwitchCloudsOff,
      () => ({ switchedOff: true, readBack: false, threw: null }),
    ],
    [pageAwaitHeldDevice, () => ({ workDone: true })],
  ]);
  const { verdicts, report } = await p14Run(
    "e2e-cold-teardown",
    ["--cells", "E-G,E-CLOUD-cold,E-CLOUD-teardown", "--renderer", "webgpu"],
    {},
    undefined,
    answering(answers),
  );
  const ids = verdicts.map((v) => v.id);
  for (const name of CLOUD_LIFECYCLE_VERDICTS["cold-start"]) {
    assert.ok(ids.includes(`E-CLOUD-cold:webgpu:scene:run0:${name}`), name);
  }
  for (const name of CLOUD_LIFECYCLE_VERDICTS.teardown) {
    assert.ok(ids.includes(`E-CLOUD-teardown:webgpu:scene:run0:${name}`), name);
  }
  // The fake frames are identical, so the cold page equals E-G's.
  assert.equal(
    verdicts.find((v) =>
      v.id.endsWith(
        "E-CLOUD-cold:webgpu:scene:run0:cloud-cold-settled-equals-peer",
      ),
    ).pass,
    true,
  );
  const teardownPage = report.pages.find(
    (page) => page.cell === "E-CLOUD-teardown",
  );
  assert.equal(teardownPage.cloudLifecycle.step, "teardown");
  assert.equal(teardownPage.cloudLifecycle.teardown.destroy.destroyed, true);
});

test("probe: --cloud-startup-trace installs the trace and the cold recorder on every cold-start page and on no other page", async () => {
  const cells = ["E-G", ...COLD_START_CELLS];
  const count = (log, content) =>
    log.scripts.filter((script) => script?.content === content).length;
  const traced = await p14Run(
    "trace-on",
    [
      "--cells",
      cells.join(","),
      "--renderer",
      "webgpu",
      "--cloud-startup-trace",
    ],
    {},
    undefined,
    answering(
      new Map([
        [pageReadCloudLifecycleRecorder, () => drawnRecorder()],
        [pageTakeFirstCloudImage, () => ({ error: "no image in this fake" })],
      ]),
    ),
  );
  assert.equal(
    count(traced.log, GPU_DEVICE_CLOUD_COMPILE_TRACE_INIT_SOURCE),
    COLD_START_CELLS.length,
  );
  assert.equal(
    count(traced.log, CLOUD_LIFECYCLE_COLD_INIT_SOURCE),
    COLD_START_CELLS.length,
  );
  // Every page, traced or not, takes the census itself unchanged.
  assert.equal(count(traced.log, GPU_DEVICE_CENSUS_INIT_SOURCE), cells.length);
  const plain = await p14Run(
    "trace-off",
    ["--cells", cells.join(","), "--renderer", "webgpu"],
    {},
    undefined,
    answering(
      new Map([[pageReadCloudLifecycleRecorder, () => drawnRecorder()]]),
    ),
  );
  assert.equal(count(plain.log, GPU_DEVICE_CLOUD_COMPILE_TRACE_INIT_SOURCE), 0);
  assert.equal(count(plain.log, CLOUD_LIFECYCLE_COLD_INIT_SOURCE), 0);
  assert.equal(count(plain.log, GPU_DEVICE_CENSUS_INIT_SOURCE), cells.length);
});

test("recorder: with the heartbeat on, each clouds-on frame prints a begin and an end line; off, none", async () => {
  for (const heartbeat of [true, false]) {
    const scene = fakeScene();
    const lines = [];
    const debug = console.debug;
    console.debug = (text) => lines.push(String(text));
    try {
      await withPageGlobals({ viewer: { scene } }, async () => {
        installCloudLifecycleRecorder({ ...RECORDER_CONFIG, heartbeat });
        scene.frame({ clouds: false });
        scene.frame({
          clouds: true,
          marchPixels: 4,
          noiseBaked: true,
          noise: {},
        });
        pageReadCloudLifecycleRecorder();
      });
    } finally {
      console.debug = debug;
    }
    if (heartbeat) {
      assert.equal(lines.length, 2);
      assert.match(lines[0], /^\[cloud-lifecycle\] begin 1 at \d+$/);
      assert.match(
        lines[1],
        /^\[cloud-lifecycle\] end 1 took \d+ ms drawn=1 bridge=0 modules=0 unit=0$/,
      );
    } else {
      assert.deepEqual(lines, []);
    }
  }
});

// ---------------------------------------------------------------------------
// The proxy's own labels (ruling: a label the base creates without the proxy
// is never taken for the proxy's)
// ---------------------------------------------------------------------------

const ENGINE_WEBGPU = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../packages/engine/Source/Renderer/WebGPU",
);

// Every cloud label the base creates with the four proxy dials off: the census
// rows of the measured proxy-off pages (E-W-ground and the off page of
// E-ON-spatial, E-G and E-CLOUD-cold, Edge on this lane's builds), and the
// labels of the same prefixes that the base's other cloud modules give.
const PROXY_OFF_LABELS = [
  [
    "buffer",
    "Cloud geographic material flow",
    "measured; WebGPUCloudMaterialFlow.ts:76",
  ],
  ["buffer", "Cloud regional physical materials", "measured"],
  ["buffer", "ProceduralClouds UB", "measured"],
  ["computePipeline", "CloudNoise_BakeDetailPipeline", "measured"],
  ["computePipeline", "CloudNoise_BakeShapePipeline", "measured"],
  ["computePipeline", "CloudNoise_MipmapPipeline", "measured"],
  ["renderPipeline", "ProceduralClouds bgra8unorm:768", "measured"],
  ["texture", "Cloud scene depth", "measured"],
  ["texture", "CloudNoise_Detail", "measured"],
  ["texture", "CloudNoise_Shape", "measured"],
  ["texture", "ProceduralClouds LUT placeholder (1x1 black)", "measured"],
  ["texture", "WeatherMap Fallback (1x1 white)", "measured"],
  ["texture", "WeatherMap", "measured"],
  [
    "buffer",
    "Cloud formed-density moments",
    "WebGPUCloudDensityMoments.ts:182",
  ],
  ["texture", "Cloud spatial occupancy", "WebGPUCloudSpatialOccupancy.ts:83"],
  ["buffer", "Cloud spatial noise bounds", "WebGPUCloudSpatialOccupancy.ts:34"],
];

const rowsCensus = (rows) =>
  censusOf(rows.map(([kind, label]) => [kind, label, 1, 0]));

test("labels: no cloud label the base creates with the proxy off is taken for the proxy's", () => {
  for (const [kind, label, where] of PROXY_OFF_LABELS) {
    assert.deepEqual(
      spatialProxyRows(rowsCensus([[kind, label]])),
      [],
      `${kind} ${label} (${where})`,
    );
  }
  assert.deepEqual(spatialProxyRows(rowsCensus(PROXY_OFF_LABELS)), []);
});

test("labels: every resource and pipeline label of the proxy is taken for the proxy's", () => {
  const census = SPATIAL_PROXY_LABELS.filter((row) =>
    ["texture", "buffer", "computePipeline", "renderPipeline"].includes(
      row.kind,
    ),
  ).map((row) => [
    row.kind,
    row.kind === "renderPipeline" ? `${row.label}3:1:main` : row.label,
  ]);
  for (const [kind, label] of census) {
    const found = spatialProxyRows(rowsCensus([[kind, label]]));
    assert.equal(found.length, 1, `${kind} ${label}`);
  }
  // The consumer's pipelines are named <source>:<request>:<main|mask>, nothing else.
  assert.equal(
    spatialProxyRows(
      rowsCensus([["renderPipeline", "Cloud spatial consumer 3:1:mask"]]),
    ).length,
    1,
  );
  assert.equal(
    spatialProxyRows(
      rowsCensus([["renderPipeline", "Cloud spatial consumer bindings"]]),
    ).length,
    0,
  );
  assert.ok(
    !SPATIAL_PROXY_LABEL_SPECS.some((spec) => spec.startsWith("prefix:")),
  );
});

test("labels: the table is the proxy's own labels, read from the engine files that create them", () => {
  const files = fs
    .readdirSync(ENGINE_WEBGPU)
    .filter((name) =>
      /^WebGPUCloud(SpatialProxy|Formed)[A-Za-z]*\.ts$/.test(name),
    );
  assert.ok(files.length >= 20, `proxy files: ${files.length}`);
  const literals = new Set();
  for (const name of files) {
    const text = fs.readFileSync(path.join(ENGINE_WEBGPU, name), "utf8");
    for (const match of text.matchAll(/["`](Cloud [^"`$]*)["`$]/g)) {
      // An error or refusal message ends in a full stop; a label does not.
      if (!/[.!?]$/.test(match[1].trim())) {
        literals.add(match[1]);
      }
    }
  }
  assert.deepEqual(
    [...literals].sort(),
    [...new Set(SPATIAL_PROXY_LABELS.map((row) => row.label))].sort(),
  );
  for (const row of SPATIAL_PROXY_LABELS) {
    const [file, line] = row.source.split(":");
    const text = fs
      .readFileSync(path.join(ENGINE_WEBGPU, `WebGPUCloud${file}`), "utf8")
      .split(/\r?\n/);
    assert.ok(
      text[Number(line) - 1].includes(row.label.trim()),
      `${row.label} at ${row.source}`,
    );
  }
});

// The call that makes each kind, and where it stands from the label: before
// it (the label inside the call's descriptor) or after it (a descriptor
// built first and handed on).
const PROXY_KIND_CALLS = {
  texture: [/\.createTexture\(/, "before"],
  buffer: [/\.createBuffer\(|\bbuffer\(/, "before"],
  bindGroup: [/\.createBindGroup\(/, "before"],
  bindGroupLayout: [/\.createBindGroupLayout\(/, "before"],
  computePipeline: [/\.createComputePipeline(Async)?\(/, "before"],
  shaderModule: [/\.getOrCreate\(/, "before"],
  commandEncoder: [/\.createCommandEncoder\(/, "before"],
  renderPipeline: [
    /\.getPipelineSync\(|\.createRenderPipeline(Async)?\(/,
    "after",
  ],
  computePass: [/\.beginComputePass\(/, "after"],
};

test("labels: each row's kind is the kind of the nearest create call to its label in the engine", () => {
  for (const row of SPATIAL_PROXY_LABELS) {
    assert.ok(Object.hasOwn(PROXY_KIND_CALLS, row.kind), row.kind);
    const [file, line] = row.source.split(":");
    const text = fs
      .readFileSync(path.join(ENGINE_WEBGPU, `WebGPUCloud${file}`), "utf8")
      .split(/\r?\n/);
    const at = Number(line) - 1;
    const step = PROXY_KIND_CALLS[row.kind][1] === "before" ? -1 : 1;
    let found = null;
    for (
      let i = at;
      i >= 0 && i < text.length && Math.abs(i - at) <= 25;
      i += step
    ) {
      found = Object.keys(PROXY_KIND_CALLS).find((kind) =>
        PROXY_KIND_CALLS[kind][0].test(text[i]),
      );
      if (found) {
        break;
      }
    }
    assert.equal(found, row.kind, `${row.label} at ${row.source}`);
  }
});

test("recorder: the proxy's shader modules are counted by label, any other module is not", async () => {
  const created = [];
  class FakeDevice {
    createShaderModule(descriptor) {
      created.push(descriptor.label);
      return { label: descriptor.label };
    }
  }
  const scene = fakeScene();
  await withPageGlobals(
    { viewer: { scene }, GPUDevice: FakeDevice },
    async () => {
      await installRecorder({
        ...RECORDER_CONFIG,
        moduleLabels: [...SPATIAL_PROXY_MODULE_LABELS],
      });
      const device = new FakeDevice();
      device.createShaderModule({ label: "Cloud spatial consumer", code: "" });
      device.createShaderModule({
        label: "Cloud geographic columns",
        code: "",
      });
      device.createShaderModule({ label: "ProceduralClouds", code: "" });
      const record = pageReadCloudLifecycleRecorder();
      assert.deepEqual(record.proxyShaderModules, {
        "Cloud spatial consumer": 1,
        "Cloud geographic columns": 1,
        "Cloud geographic hierarchy": 0,
      });
      // The wrapped call still creates the module.
      assert.deepEqual(created, [
        "Cloud spatial consumer",
        "Cloud geographic columns",
        "ProceduralClouds",
      ]);
    },
  );
});

test("class spatial off: a proxy shader module compiled reads FAIL; no module count reads NOT RUN", () => {
  const compiled = spatialRecord("off");
  compiled.cloudLifecycle.recorder.proxyShaderModules[
    "Cloud spatial consumer"
  ] = 1;
  const peers = [peerPage("E-W-ground", 0, "ew-0.png")];
  const verdictOf = (record) =>
    cloudLifecycleVerdicts([...peers, record], { diff: fakeDiff() }).find((v) =>
      v.id.endsWith(":spatial-off-no-spatial-path"),
    );
  const failed = verdictOf(compiled);
  assert.equal(failed.pass, false);
  assert.deepEqual(failed.proxyShaderModules, ["Cloud spatial consumer x1"]);
  const unread = spatialRecord("off");
  unread.cloudLifecycle.recorder.proxyShaderModules = null;
  assert.equal(verdictOf(unread).notRun, true);
  // The buffer the base makes with the proxy off is not the proxy's.
  const flow = spatialRecord("off");
  flow.census = censusOf([["buffer", "Cloud geographic material flow", 1, 0]]);
  assert.equal(verdictOf(flow).pass, true);
});
