// landing-csm-reach-reader.spec.mjs - the csm-reach page reader and the E-CSM-horizon cell of the landing probe.
//
// @purpose Node spec for lib/landing-csm-reach-reader.mjs and lib/landing-csm-pose-cells.mjs: the csm-reach reader's real page function, run in an empty vm context holding only a fake page whose cast pass splits the cascades every frame it renders, reads the far split at capture, after one frame at each set maximumDistance and after the page's own value is restored (one cast per read; a page at 3000 m is put back to 3000, not to ShadowMap's 5000 default), reports a page whose cascades ignore the setting as it reads it, requests the frames it draws on a request-render page, restores the page's value when a frame throws, and names the missing seam on a WebGL page, a page without a shadow map and a page whose statistics throw; the reader is wired into --readers (named, last in READER_NAMES and the last page function the capture read evaluates with every reader named, evaluated only when asked, no init script, not an identity-cell reader) and runs through the real probe on the fake browser; and the E-CSM-horizon cell plans pages p1 and p2 on both renderers, staging the rig with the shadow map on and the camera 100 m and 52 m south of the truck at pitch -15 deg.
// @status ACTIVE
//
// The fake page's cast pass stands in for the engine's: every frame it draws
// (`scene.render` when not in request-render mode, or after
// `scene.requestRender`) recomputes the four splits and counts one cast, the
// far split being the visible-ground far plane, capped by
// `scene.shadowMap.maximumDistance` on a page whose cascades follow it. The
// reader is never told which kind of page it reads.
//
// Run: node --test Tools/visual-regression/landing-csm-reach-reader.spec.mjs

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after, before } from "node:test";
import vm from "node:vm";

import { mkLaneTmp, removeLaneTmp } from "../lib/lane-tmp.mjs";
import { descriptor } from "./probe-landing-cells.mjs";
import {
  CAPTURE_READ_LABEL,
  CSM_REACH_DISTANCES,
  CSM_REACH_READER,
  RESTORED_READ_LABEL,
  buildCsmReachRecord,
  pageReadCsmReach,
} from "./lib/landing-csm-reach-reader.mjs";
import {
  CSM_HORIZON_POSES,
  CSM_POSE_CELLS,
} from "./lib/landing-csm-pose-cells.mjs";
import {
  DEFAULT_CELLS,
  LANDING_CELLS,
  planLandingCells,
  rigForPage,
} from "./lib/landing-cell-table.mjs";
import { landingStagePayload } from "./lib/landing-cell-stage.mjs";
import {
  IDENTITY_CELL_READERS,
  READER_NAMES,
  READER_PAGE_FUNCTIONS,
  parseReaders,
  readCaptureReaders,
  readerInitSources,
  readersOf,
} from "./lib/landing-page-readers.mjs";
import { makeFakeBrowser } from "./lib/landing-fake-browser.mjs";
import { loadRigs } from "./lib/rig-registry.mjs";
import { runProbe } from "./lib/probe-runtime.mjs";

let tempRoot;
before(() => {
  tempRoot = mkLaneTmp("csm-reach-reader-");
});
after(() => {
  removeLaneTmp(tempRoot);
});

// The far plane of the cascades from 20 m up at pitch -15 deg: the visible
// ground with the horizon in frame (the horizon fix), and the frame's bottom
// edge without it (main), as the cast pass computes them.
const HORIZON_GROUND_FAR = 16967;
const MAIN_GROUND_FAR = 38.4;
const DEFAULT_MAXIMUM_DISTANCE = 5000;

/**
 * A page with a WebGPU cascade renderer and a scene whose frames run a cast
 * pass. `follows`: the cascades are capped by shadowMap.maximumDistance;
 * `maximumDistance`: the page's own value before the reader runs.
 */
function cascadePage({
  follows = true,
  groundFar = HORIZON_GROUND_FAR,
  requestRenderMode = false,
  throwOnRender = null,
  maximumDistance = DEFAULT_MAXIMUM_DISTANCE,
} = {}) {
  const log = { renders: 0, requests: 0, casts: 0 };
  const shadowMap = { maximumDistance };
  let splits = [];
  let renderRequested = false;
  const cast = () => {
    const far = follows
      ? Math.min(groundFar, shadowMap.maximumDistance)
      : groundFar;
    splits = [0.08, 0.17, 0.35, 1].map((share) => share * far);
    log.casts++;
  };
  const scene = {
    requestRenderMode,
    shadowMap,
    context: {
      csmRenderer: {
        getStatistics: () => ({
          enabled: true,
          cascadeCount: 4,
          maxShadowDistance: 100000,
          castDispatches: log.casts,
          cascades: splits.map((splitFar, index) => ({
            splitNear: index === 0 ? 0.1 : splits[index - 1],
            splitFar,
            sphereRadius: splitFar / 2,
          })),
        }),
      },
    },
    requestRender: () => {
      renderRequested = true;
      log.requests++;
    },
    initializeFrame: () => {},
    render: () => {
      log.renders++;
      if (throwOnRender === log.renders) {
        throw new Error("the device was lost");
      }
      if (requestRenderMode && !renderRequested) {
        return;
      }
      renderRequested = false;
      cast();
    },
  };
  // The captured frame.
  cast();
  return {
    world: { viewer: { scene, clock: { currentTime: 0 } } },
    shadowMap,
    log,
  };
}

/** Run the reader's page function as `page.evaluate` would: serialised, in a context holding only `world`. */
async function readPage(world, arg = { distances: [...CSM_REACH_DISTANCES] }) {
  const context = vm.createContext({
    requestAnimationFrame: (callback) => setImmediate(() => callback(0)),
    ...world,
  });
  const answer = await vm.runInContext(
    `(${String(pageReadCsmReach)})`,
    context,
  )(arg);
  return JSON.parse(JSON.stringify(answer));
}

const na = (seam) => ({ available: false, reason: `NOT AVAILABLE: ${seam}` });

test("csm-reach on a page whose cascades follow maximumDistance: 5000 at capture, 1200, 16967, then 5000 restored, one cast per read", async () => {
  const fake = cascadePage();
  const record = buildCsmReachRecord(await readPage(fake.world));
  assert.equal(record.available, true);
  assert.deepEqual(record.farSplitByRead, {
    [CAPTURE_READ_LABEL]: 5000,
    "maximumDistance 1200": 1200,
    "maximumDistance 20000": 16967,
    [RESTORED_READ_LABEL]: 5000,
  });
  assert.deepEqual(
    record.reads.map((read) => read.maximumDistance),
    [5000, 1200, 20000, 5000],
  );
  assert.deepEqual(
    record.reads.map((read) => read.castsSinceLastRead),
    [null, 1, 1, 1],
  );
  assert.equal(record.reads[1].splitFar.length, 4);
  assert.equal(record.cascadeCount, 4);
  assert.equal(record.farCascadeIndex, 3);
  assert.equal(record.rendererMaxShadowDistance, 100000);
  // The page is left with its own value.
  assert.equal(fake.shadowMap.maximumDistance, DEFAULT_MAXIMUM_DISTANCE);
  assert.equal(fake.log.renders, 3);
});

test("csm-reach on a page whose cascades ignore maximumDistance reports the same far split four times", async () => {
  const fake = cascadePage({ follows: false, groundFar: MAIN_GROUND_FAR });
  const record = buildCsmReachRecord(await readPage(fake.world));
  assert.equal(record.available, true);
  assert.deepEqual(
    record.reads.map((read) => read.farSplit),
    [MAIN_GROUND_FAR, MAIN_GROUND_FAR, MAIN_GROUND_FAR, MAIN_GROUND_FAR],
  );
  assert.deepEqual(
    record.reads.map((read) => read.castsSinceLastRead),
    [null, 1, 1, 1],
  );
});

test("csm-reach restores the page's own maximumDistance, not ShadowMap's default: a page at 3000 reads 3000, 1200, 16967, then 3000 and is left at 3000", async () => {
  const fake = cascadePage({ maximumDistance: 3000 });
  const record = buildCsmReachRecord(await readPage(fake.world));
  assert.equal(record.available, true);
  assert.deepEqual(
    record.reads.map((read) => [
      read.label,
      read.maximumDistance,
      read.farSplit,
    ]),
    [
      [CAPTURE_READ_LABEL, 3000, 3000],
      ["maximumDistance 1200", 1200, 1200],
      ["maximumDistance 20000", 20000, 16967],
      [RESTORED_READ_LABEL, 3000, 3000],
    ],
  );
  assert.equal(fake.shadowMap.maximumDistance, 3000);
});

test("csm-reach on a request-render page requests every frame it draws", async () => {
  const fake = cascadePage({ requestRenderMode: true });
  const record = buildCsmReachRecord(await readPage(fake.world));
  assert.equal(record.requestRenderMode, true);
  assert.equal(fake.log.requests, 3);
  assert.deepEqual(
    record.reads.map((read) => read.farSplit),
    [5000, 1200, 16967, 5000],
  );
});

test("csm-reach puts the page's own maximumDistance back when a frame throws, and says the frames did not render", async () => {
  // The second frame (at 20000 m) throws; the restore frame draws.
  const fake = cascadePage({ throwOnRender: 2 });
  const record = buildCsmReachRecord(await readPage(fake.world));
  assert.equal(record.available, false);
  assert.equal(record.reason, "the frames did not render: the device was lost");
  assert.equal(fake.shadowMap.maximumDistance, DEFAULT_MAXIMUM_DISTANCE);
  assert.deepEqual(
    record.reads.map((read) => [read.label, read.farSplit]),
    [
      [CAPTURE_READ_LABEL, 5000],
      ["maximumDistance 1200", 1200],
      [RESTORED_READ_LABEL, 5000],
    ],
  );
});

test("csm-reach names the missing seam: no viewer, a WebGL page, no shadow map, statistics that throw", async () => {
  assert.deepEqual(
    buildCsmReachRecord(await readPage({})),
    na("viewer.scene.context"),
  );
  // A WebGL context has no cascade renderer.
  const webgl = cascadePage();
  delete webgl.world.viewer.scene.context.csmRenderer;
  assert.deepEqual(
    buildCsmReachRecord(await readPage(webgl.world)),
    na(
      "viewer.scene.context.csmRenderer (no WebGPU cascaded shadow map renderer on this page)",
    ),
  );
  assert.equal(webgl.log.renders, 0);
  const noMap = cascadePage();
  delete noMap.world.viewer.scene.shadowMap;
  assert.deepEqual(
    buildCsmReachRecord(await readPage(noMap.world)),
    na("viewer.scene.shadowMap.maximumDistance"),
  );
  const throwing = cascadePage();
  throwing.world.viewer.scene.context.csmRenderer.getStatistics = () => {
    throw new Error("destroyed");
  };
  assert.deepEqual(
    buildCsmReachRecord(await readPage(throwing.world)),
    na("viewer.scene.context.csmRenderer.getStatistics() (threw: destroyed)"),
  );
  assert.deepEqual(
    buildCsmReachRecord(null),
    na("pageReadCsmReach returned nothing"),
  );
});

test("csm-reach is a --readers name, read last, evaluated only when named, with no init script and not run by an identity cell", async () => {
  assert.equal(CSM_REACH_READER, "csm-reach");
  assert.equal(READER_NAMES.at(-1), CSM_REACH_READER);
  assert.deepEqual(parseReaders("csm-reach"), [CSM_REACH_READER]);
  assert.equal(READER_PAGE_FUNCTIONS.pageReadCsmReach, pageReadCsmReach);
  assert.deepEqual(readerInitSources([CSM_REACH_READER]), []);
  assert.ok(!IDENTITY_CELL_READERS.includes(CSM_REACH_READER));
  assert.ok(!readersOf({}, { identity: true }).includes(CSM_REACH_READER));
  const calls = [];
  const page = {
    evaluate: async (fn, arg) => {
      calls.push([fn.name, arg]);
      return { seam: "fake page" };
    },
  };
  assert.deepEqual(await readCaptureReaders(page, []), {});
  assert.deepEqual(calls, []);
  const out = await readCaptureReaders(page, [CSM_REACH_READER]);
  assert.deepEqual(calls, [["pageReadCsmReach", { distances: [1200, 20000] }]]);
  assert.deepEqual(out.csmReach, na("fake page"));
});

test("with every reader named, csm-reach is the last page function the capture read evaluates and the last record", async () => {
  const calls = [];
  const page = {
    evaluate: async (fn) => {
      calls.push(fn.name);
      return { seam: "fake page" };
    },
  };
  const out = await readCaptureReaders(page, [...READER_NAMES]);
  assert.ok(
    calls.length > 1,
    `the other readers evaluated too: ${calls.join(", ")}`,
  );
  assert.equal(calls.filter((name) => name === "pageReadCsmReach").length, 1);
  assert.equal(calls.at(-1), "pageReadCsmReach", calls.join(", "));
  assert.equal(Object.keys(out).at(-1), "csmReach");
});

test("through the probe: --cells E-CSM-horizon --readers csm-reach puts each page's reads in its record", async () => {
  const dir = path.join(tempRoot, "probe");
  fs.mkdirSync(dir, { recursive: true });
  const out = path.join(dir, "out");
  const log = {
    events: [],
    scripts: [],
    urls: [],
    selectors: [],
    contexts: [],
  };
  const code = await runProbe(descriptor, {
    argv: [
      "--repository-root",
      dir,
      "--output",
      out,
      "--runs",
      "1",
      "--no-serve-built",
      "--cells",
      "E-CSM-horizon",
      "--readers",
      "csm-reach",
    ],
    launch: async () =>
      makeFakeBrowser(log, { readerWorld: () => cascadePage().world }),
    preflight: async () => ({ ok: true, records: [] }),
  });
  assert.equal(code, 0);
  const report = JSON.parse(
    fs.readFileSync(path.join(out, "landing-cells-report.json"), "utf8"),
  );
  const pages = report.pages.filter((page) => page.cell === "E-CSM-horizon");
  assert.deepEqual(
    pages.map((page) => `${page.renderer}/${page.page}`),
    ["webgl/p1", "webgl/p2", "webgpu/p1", "webgpu/p2"],
  );
  for (const page of pages) {
    assert.deepEqual(page.readers.csmReach.farSplitByRead, {
      capture: 5000,
      "maximumDistance 1200": 1200,
      "maximumDistance 20000": 16967,
      restored: 5000,
    });
  }
});

test("E-CSM-horizon stages the truck rig with the shadow map on, 20 m up, heading north, pitch -15 deg, 100 m (p1) and 52 m (p2) south of the truck", async () => {
  const rigs = await loadRigs();
  const rigsById = new Map(rigs.map((rig) => [rig.id, rig]));
  assert.equal(LANDING_CELLS["E-CSM-horizon"], CSM_POSE_CELLS["E-CSM-horizon"]);
  assert.ok(!DEFAULT_CELLS.includes("E-CSM-horizon"));
  const plan = planLandingCells({ cells: "E-CSM-horizon" }, rigsById);
  assert.deepEqual(
    plan.map((entry) => `${entry.renderer}/${entry.page}`),
    ["webgl/p1", "webgl/p2", "webgpu/p1", "webgpu/p2"],
  );
  const rig = rigsById.get("csm-truck-cascade3-pinned");
  const truck = rig.dials.model;
  // Metres per degree of latitude along the WGS84 meridian at the truck.
  const a = 6378137;
  const f = 1 / 298.257223563;
  const e2 = f * (2 - f);
  const phi = (truck.lat * Math.PI) / 180;
  const meridian = (a * (1 - e2)) / (1 - e2 * Math.sin(phi) ** 2) ** 1.5;
  const metresPerDegree = (meridian * Math.PI) / 180;
  for (const [page, metres] of [
    ["p1", 100],
    ["p2", 52],
  ]) {
    const staged = rigForPage(rig, { cell: "E-CSM-horizon", page });
    assert.equal(staged.dials.shadows, true, page);
    assert.equal(staged.dials.useCascadedShadowMaps, true, page);
    const payload = landingStagePayload(staged);
    const camera = payload.camera;
    assert.equal(camera.lon, truck.lon, page);
    assert.equal(camera.height, 20, page);
    assert.equal(camera.heading, 0, page);
    assert.equal(camera.roll, 0, page);
    assert.ok(
      Math.abs((camera.pitch * 180) / Math.PI + 15) < 1e-12,
      `${page} pitch ${camera.pitch}`,
    );
    const south = (truck.lat - camera.lat) * metresPerDegree;
    assert.ok(Math.abs(south - metres) < 0.01, `${page}: ${south} m south`);
    assert.equal(CSM_HORIZON_POSES[page].metresSouthOfTruck, metres);
  }
});
