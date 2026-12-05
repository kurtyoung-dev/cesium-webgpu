/**
 * Pure-Node behaviour spec: on a context without synchronous readback, a
 * height query that excludes objects decides exclusion on the object of its
 * own offscreen render, and answers what WebGL answers.
 *
 * The real `Scene/PickingHeightQueries.js` and the real
 * `Scene/PickingRayHelpers.js` with its companions `PickingRayIntersection.js`
 * (the offscreen ray render, the depth recovery) and `PickingRayDrillPick.js`
 * (the drill loops) run over a fake scene. Its offscreen pick framebuffer
 * models `WebGPUPickFramebuffer`:
 * - `end()` queues a copy into the frame's own encoder, which reads the render
 *   once `context.endFrame()` submits it and publishes a readback tick later,
 *   and returns the last published readback, because every offscreen ray has
 *   the same 1x1 region and no view provenance (`end()`, `_readbackRegionsEqual`);
 *   before any readback is published it returns `[]`;
 * - `endAsync()` submits its own copy at the call, so it reads the render that
 *   was last submitted, and resolves a readback tick later.
 * The published depth is the depth of the last submitted render, read back a
 * tick later. The WebGL leg uses a framebuffer whose `end()` reads the render
 * that just drew, synchronously, as WebGL reads its bound framebuffer.
 *
 * The world: sites on one parallel. A carries billboard A (top 300 m), which
 * the first queries exclude; B carries billboard B (top 200 m); G is bare
 * ground (0 m). WebGL answers 0, 200 and 0. I carries a batched geometry
 * instance (top 150 m) and F a 3D Tiles feature (top 250 m): with A, they are
 * the three object kinds a drill hides, each through its own `show`
 * (`primitive.show`, the instance's show attribute, `feature.show`), and a
 * query that excludes one answers the ground under it. Each rendered frame
 * advances 1, 3 or 8 readback ticks, and at each frame boundary the main view
 * would draw, so A, I and F must be shown there.
 *
 * Run:
 * npm run test-model-webgpu
 * node --test packages/engine/Specs/Renderer/WebGPU/WebGPUOffscreenRayExclusionSpec.mjs
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { bundle } from "../../../../../Tools/visual-regression/lib/engine-stub-bundler.mjs";
import Cartesian3 from "../../../Source/Core/Cartesian3.js";
import Cartographic from "../../../Source/Core/Cartographic.js";
import CesiumMath from "../../../Source/Core/Math.js";
import Ellipsoid from "../../../Source/Core/Ellipsoid.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCENE = resolve(HERE, "../../../Source/Scene");
const CORE_DIR = resolve(HERE, "../../../Source/Core");
const PATH = resolve(SCENE, "PickingHeightQueries.js");

// recoverRayPositionAsync logs each slice inside a debug pragma; the bundle
// keeps debug code, so its lines are filtered out of the test output.
const consoleLog = console.log;
console.log = (...args) => {
  if (String(args[0]).startsWith("[WebGPU:RayPick]")) {
    return;
  }
  consoleLog(...args);
};

// The drill recognises a 3D Tiles feature with `instanceof Cesium3DTileFeature`,
// so the class is kept real and re-exported from the bundle: the spec's feature
// is an instance of the very class `PickingRayDrillPick.js` tests against.
let Cesium3DTileFeature;
let modulePromise;
function loadModule() {
  modulePromise ??= (async () => {
    const source = (await readFile(PATH, "utf8")).split("\r\n").join("\n");
    const m = await bundle({
      path: PATH,
      source: `${source}\nexport { default as Cesium3DTileFeature } from "./Cesium3DTileFeature.js";\n`,
      real: [
        "defined",
        "SceneMode",
        "PickingRayHelpers",
        "Cesium3DTileFeature",
      ],
      realDir: CORE_DIR,
    });
    Cesium3DTileFeature = m.Cesium3DTileFeature;
    return m;
  })();
  return modulePromise;
}

const NEAR = 0.1;
const FAR = 20000.0;
const LATITUDE = 40.0;
// Readback ticks per rendered frame. At 1 tick a readback lands only after
// the next frame boundary, so the two renders an excluded hit needs span four
// frames, and a query asked every frame lands past the two-frame age cap: it
// stays undefined, which is safe, and is not required to be answered there.
// The most-detailed queries wait for their answer, so they are at every rate.
const RATES = [
  { ticksPerFrame: 1, perFrameQueryAnswered: false },
  { ticksPerFrame: 3, perFrameQueryAnswered: true },
  { ticksPerFrame: 8, perFrameQueryAnswered: true },
];
const tick = () => new Promise((resolveTick) => setImmediate(resolveTick));

function makeWorld({ synchronous }) {
  assert.ok(
    defined(Cesium3DTileFeature),
    "the bundle exports Cesium3DTileFeature",
  );
  const entityA = { name: "billboard A" };
  const entityB = { name: "billboard B" };
  const entityI = { name: "box I" };
  const objectA = { id: entityA, primitive: { show: true } };
  const objectB = { id: entityB, primitive: { show: true } };
  // The primitives that own I and F count writes to their own `show`: the
  // drill must hide the one instance or feature, never its whole primitive.
  const primitiveShowWrites = { I: 0, F: 0 };
  const ownerPrimitive = (name, extra) => {
    let show = true;
    return {
      ...extra,
      get show() {
        return show;
      },
      set show(value) {
        primitiveShowWrites[name]++;
        show = value;
      },
    };
  };
  // A batched geometry instance, as an Entity box drawn by a Primitive: the
  // drill hides it through its per-instance show attribute.
  const instanceAttributesI = { show: new Uint8Array([1]) };
  const batchPrimitive = ownerPrimitive("I", {
    getGeometryInstanceAttributes: (id) =>
      id === entityI ? instanceAttributesI : undefined,
  });
  const objectI = { id: entityI, primitive: batchPrimitive };
  // A 3D Tiles feature: the drill hides it through `feature.show`, which
  // writes the feature's batch table.
  const tilesetF = ownerPrimitive("F", {});
  const featureShows = new Map();
  const objectF = new Cesium3DTileFeature(
    {
      tileset: tilesetF,
      batchTable: {
        getShow: (batchId) => featureShows.get(batchId) ?? true,
        setShow: (batchId, show) => featureShows.set(batchId, show),
      },
    },
    7,
  );
  // `webgl` is WebGL's answer to a question that excludes billboard A.
  const sites = {
    A: {
      longitude: -105.0,
      object: objectA,
      top: 300.0,
      webgl: 0.0,
      visible: () => objectA.primitive.show,
    },
    B: {
      longitude: -104.99,
      object: objectB,
      top: 200.0,
      webgl: 200.0,
      visible: () => objectB.primitive.show,
    },
    G: {
      longitude: -104.98,
      object: undefined,
      top: 0.0,
      webgl: 0.0,
      visible: () => false,
    },
  };
  // The sites of the other object kinds a drill hides.
  const allSites = {
    ...sites,
    I: {
      longitude: -104.97,
      object: objectI,
      top: 150.0,
      visible: () => batchPrimitive.show && instanceAttributesI.show[0] === 1,
    },
    F: {
      longitude: -104.96,
      object: objectF,
      top: 250.0,
      visible: () => tilesetF.show && objectF.show,
    },
  };
  let closed = false;
  const gpu = {
    recorded: undefined,
    submitted: { objects: [], depth: undefined },
    queuedCopies: [],
  };
  const counts = { renders: 0, end: 0, endAsync: 0 };
  const frameState = { frameNumber: 100, passes: {} };

  // Every offscreen ray reads the one pixel of its 1x1 view.
  function assertRayRegion(rectangle) {
    assert.deepEqual(
      [rectangle.x, rectangle.y, rectangle.width, rectangle.height],
      [0, 0, 1, 1],
      "the ray's object is read from its 1x1 view",
    );
  }

  // The ray points down the geodetic normal from `origin`; the depth encodes
  // the distance to the first shown surface below it.
  function trace(origin) {
    const cartographic = Cartographic.fromCartesian(origin, Ellipsoid.WGS84);
    const longitude = CesiumMath.toDegrees(cartographic.longitude);
    const site = Object.values(allSites).find(
      (s) => Math.abs(s.longitude - longitude) < 1e-7,
    );
    assert.ok(site, `the ray must start above a site (longitude ${longitude})`);
    const object =
      defined(site.object) && site.visible() ? site.object : undefined;
    const height = defined(object) ? site.top : 0.0;
    return {
      objects: defined(object) ? [object] : [],
      depth: (cartographic.height - height - NEAR) / (FAR - NEAR),
    };
  }

  const pickFramebuffer = synchronous
    ? {
        begin: () => ({}),
        end(rectangle, limit) {
          counts.end++;
          assertRayRegion(rectangle);
          return gpu.recorded.objects.slice(0, limit);
        },
        endAsync() {
          counts.endAsync++;
          return Promise.resolve([]);
        },
      }
    : {
        published: undefined,
        begin: () => ({}),
        end(rectangle, limit) {
          counts.end++;
          assertRayRegion(rectangle);
          gpu.queuedCopies.push((objects) => {
            setImmediate(() => {
              pickFramebuffer.published = objects;
            });
          });
          return defined(pickFramebuffer.published)
            ? pickFramebuffer.published.slice(0, limit)
            : [];
        },
        endAsync(rectangle, readFrameState, limit) {
          counts.endAsync++;
          assertRayRegion(rectangle);
          assert.equal(
            readFrameState,
            frameState,
            "the readback carries the scene's frame state",
          );
          const objects = gpu.submitted.objects;
          return new Promise((resolveRead) =>
            setImmediate(() => {
              pickFramebuffer.published = objects;
              resolveRead(objects.slice(0, limit));
            }),
          );
        },
      };

  const camera = {
    frustum: {
      near: NEAR,
      far: FAR,
      width: 0.1,
      computeCullingVolume: () => ({}),
    },
    positionWC: {},
    directionWC: {},
    upWC: {},
  };
  const view = {
    camera,
    viewport: { x: 0, y: 0, width: 1, height: 1 },
    pickFramebuffer,
    frustumCommandsList: [{ near: NEAR, far: FAR }],
    pickDepths: [
      {
        readDepthAsync() {
          const depth = gpu.submitted.depth;
          return new Promise((resolveRead) =>
            setImmediate(() => resolveRead(depth)),
          );
        },
      },
    ],
  };
  const postRenderListeners = [];
  const scene = {
    mode: 3, // SceneMode.SCENE3D
    sampleHeightSupported: true,
    clampToHeightSupported: true,
    ellipsoid: Ellipsoid.WGS84,
    opaqueFrustumNearOffset: 1.0,
    primitives: { length: 0, get: () => undefined },
    context: {
      supportsSynchronousReadback: synchronous,
      depthTexture: true,
      uniformState: { update() {} },
      endFrame() {
        if (!defined(gpu.recorded)) {
          return;
        }
        gpu.submitted = gpu.recorded;
        for (const copy of gpu.queuedCopies) {
          copy(gpu.submitted.objects);
        }
        gpu.queuedCopies.length = 0;
        gpu.recorded = undefined;
      },
    },
    frameState: frameState,
    jobScheduler: { disableThisFrame() {} },
    postRender: {
      addEventListener(listener) {
        postRenderListeners.push(listener);
        return () => {
          const at = postRenderListeners.indexOf(listener);
          if (at >= 0) {
            postRenderListeners.splice(at, 1);
          }
        };
      },
    },
    requestRender() {},
    updateFrameState() {},
    updateEnvironment() {},
    resolveFramebuffers() {},
    updateAndExecuteCommands() {
      // A closed world ends any ray still on the chain, so a drill that never
      // terminates cannot outlive its test.
      if (closed) {
        throw new Error("the world is closed");
      }
      assert.equal(scene.view, view, "the ray renders the offscreen view");
      counts.renders++;
      gpu.recorded = trace(camera.position);
    },
  };
  scene.defaultView = {};
  scene.view = scene.defaultView;
  const picking = {
    _pickOffscreenView: view,
    _mostDetailedRayPicks: [],
    _reconstructHeightSurfaceWebGPU() {
      throw new Error("an excluding query must not read the live view");
    },
    getPickDepth() {
      return {
        getDepth: () => gpu.recorded.depth,
      };
    },
  };

  // One rendered frame: the readbacks of `ticksPerFrame` ticks land, then the
  // main view draws (A, I and F must be shown), then the post-render listeners
  // run.
  const boundaries = { frames: 0, hidden: { A: 0, I: 0, F: 0 } };
  async function renderFrame(ticksPerFrame) {
    for (let t = 0; t < ticksPerFrame; t++) {
      await tick();
    }
    boundaries.frames++;
    for (const name of Object.keys(boundaries.hidden)) {
      if (!allSites[name].visible()) {
        boundaries.hidden[name]++;
      }
    }
    for (const listener of postRenderListeners.slice()) {
      listener();
    }
    scene.frameState.frameNumber++;
  }

  const cartographic = (site) =>
    Cartographic.fromDegrees(site.longitude, LATITUDE);
  return {
    sites,
    allSites,
    entityA,
    entityI,
    tilesetF,
    primitiveShowWrites,
    objectA,
    scene,
    picking,
    counts,
    boundaries,
    renderFrame,
    cartographic,
    close() {
      closed = true;
    },
  };
}

// Every object kind the drill hides, each through its own `show`, and the
// exclusion a caller passes for it. WebGL answers the ground (0 m) under each.
const KINDS = [
  {
    name: "billboard A",
    site: "A",
    exclude: (world) => [world.entityA],
  },
  {
    name: "batched instance I",
    site: "I",
    exclude: (world) => [world.entityI],
  },
  {
    name: "3D Tiles feature F",
    site: "F",
    exclude: (world) => [world.tilesetF],
  },
];

function defined(value) {
  return value !== undefined && value !== null;
}

const heightOf = (cartesian) =>
  Cartographic.fromCartesian(cartesian, Ellipsoid.WGS84).height;

function assertHeight(actual, expected, message) {
  assert.ok(
    Math.abs(actual - expected) < 1e-3,
    `${message}: ${actual} (expected ${expected})`,
  );
}

test("WebGL leg: the synchronous offscreen ray excludes the object and answers the surface under it", async () => {
  const m = await loadModule();
  const world = makeWorld({ synchronous: true });
  const { sites, scene, picking, entityA } = world;
  for (const site of Object.values(sites)) {
    assertHeight(
      m.pickingSampleHeight(picking, scene, world.cartographic(site), [
        entityA,
      ]),
      site.webgl,
      `WebGL leg: sampleHeight at ${site.longitude} excluding billboard A`,
    );
  }
  assertHeight(
    m.pickingSampleHeight(
      picking,
      scene,
      world.cartographic(sites.A),
      undefined,
      4,
    ),
    sites.A.top,
    "WebGL leg: without the exclusion the ray answers billboard A's top",
  );
  assert.equal(world.objectA.primitive.show, true, "WebGL leg: A shown again");
  for (const kind of KINDS) {
    const site = world.allSites[kind.site];
    const where = world.cartographic(site);
    assertHeight(
      m.pickingSampleHeight(picking, scene, where, undefined, 4),
      site.top,
      `WebGL leg: without an exclusion the ray answers ${kind.name}'s top`,
    );
    assertHeight(
      m.pickingSampleHeight(picking, scene, where, kind.exclude(world)),
      0.0,
      `WebGL leg: sampleHeight excluding ${kind.name}`,
    );
    assert.ok(site.visible(), `WebGL leg: ${kind.name} shown again`);
  }
  assert.deepEqual(
    world.primitiveShowWrites,
    { I: 0, F: 0 },
    "WebGL leg: the drill hides the instance and the feature, never their primitives",
  );
  assert.equal(
    world.counts.endAsync,
    0,
    "WebGL leg: the synchronous ray reads its object with the synchronous end()",
  );
  assert.equal(world.counts.end, world.counts.renders);
});

test("an excluding sampleHeight on WebGPU excludes the object of its own ray: cold, then WebGL's answer, at 1, 3 and 8 readback ticks per frame", async () => {
  const m = await loadModule();
  for (const rate of RATES) {
    const { ticksPerFrame } = rate;
    const world = makeWorld({ synchronous: false });
    const { sites, scene, picking, entityA } = world;
    const where = world.cartographic(sites.A);
    const answers = [];
    for (let frame = 0; frame < 20; frame++) {
      answers.push(m.pickingSampleHeight(picking, scene, where, [entityA]));
      await world.renderFrame(ticksPerFrame);
    }
    for (let t = 0; t < 20; t++) {
      await tick();
    }
    const label = `${ticksPerFrame} ticks per frame`;
    assert.equal(answers[0], undefined, `${label}: the cold call is undefined`);
    const served = answers.filter(defined);
    assert.ok(
      served.length > 0 || !rate.perFrameQueryAnswered,
      `${label}: the query is answered`,
    );
    for (const height of served) {
      assertHeight(
        height,
        sites.A.webgl,
        `${label}: the excluding query excludes billboard A (its top is ${sites.A.top} m)`,
      );
    }
    assert.equal(
      world.boundaries.hidden.A,
      0,
      `${label}: billboard A is shown at every frame boundary (hidden at ${world.boundaries.hidden.A} of ${world.boundaries.frames})`,
    );
    assert.equal(world.objectA.primitive.show, true);
  }
});

test("a stream of different rays never decides one ray's exclusion on another ray's object", async () => {
  const m = await loadModule();
  const order = ["A", "B", "G", "A", "G", "B", "A"];
  const framesPerQuestion = 10;
  for (const rate of RATES) {
    const { ticksPerFrame } = rate;
    const world = makeWorld({ synchronous: false });
    const { sites, scene, picking, entityA } = world;
    const label = `${ticksPerFrame} ticks per frame`;
    for (const name of order) {
      const site = sites[name];
      const where = world.cartographic(site);
      let answered = 0;
      for (let frame = 0; frame < framesPerQuestion; frame++) {
        const height = m.pickingSampleHeight(picking, scene, where, [entityA]);
        if (defined(height)) {
          answered++;
          assertHeight(
            height,
            site.webgl,
            `${label}: site ${name} answers WebGL's height`,
          );
        }
        await world.renderFrame(ticksPerFrame);
      }
      assert.ok(
        answered > 0 || !rate.perFrameQueryAnswered,
        `${label}: site ${name} is answered`,
      );
    }
    for (let t = 0; t < 20; t++) {
      await tick();
    }
    assert.equal(
      world.boundaries.hidden.A,
      0,
      `${label}: billboard A is shown at every frame boundary (hidden at ${world.boundaries.hidden.A} of ${world.boundaries.frames})`,
    );
  }
});

test("an excluding clampToHeight on WebGPU excludes the object of its own ray", async () => {
  const m = await loadModule();
  for (const rate of RATES) {
    const { ticksPerFrame } = rate;
    const world = makeWorld({ synchronous: false });
    const { sites, scene, picking, entityA } = world;
    const target = Cartesian3.fromDegrees(sites.A.longitude, LATITUDE, 500.0);
    const label = `${ticksPerFrame} ticks per frame`;
    const answers = [];
    for (let frame = 0; frame < 12; frame++) {
      const clamped = m.pickingClampToHeight(picking, scene, target, [entityA]);
      answers.push(defined(clamped) ? heightOf(clamped) : undefined);
      await world.renderFrame(ticksPerFrame);
    }
    assert.equal(answers[0], undefined, `${label}: the cold call is undefined`);
    const served = answers.filter(defined);
    assert.ok(
      served.length > 0 || !rate.perFrameQueryAnswered,
      `${label}: the clamp is answered`,
    );
    for (const height of served) {
      assertHeight(
        height,
        sites.A.webgl,
        `${label}: the excluding clamp excludes billboard A`,
      );
    }
  }
});

test("sampleHeightMostDetailed and clampToHeightMostDetailed on WebGPU exclude the object of their own rays", async () => {
  const m = await loadModule();
  for (const rate of RATES) {
    const { ticksPerFrame } = rate;
    const world = makeWorld({ synchronous: false });
    const { sites, scene, picking, entityA } = world;
    const label = `${ticksPerFrame} ticks per frame`;
    const names = ["A", "B", "G"];
    const positions = names.map((name) => world.cartographic(sites[name]));
    const cartesians = names.map((name) =>
      Cartesian3.fromDegrees(sites[name].longitude, LATITUDE, 500.0),
    );
    let sampled;
    let clamped;
    m.pickingSampleHeightMostDetailed(picking, scene, positions, [
      entityA,
    ]).then((value) => {
      sampled = value;
    });
    m.pickingClampToHeightMostDetailed(picking, scene, cartesians, [
      entityA,
    ]).then((value) => {
      clamped = value;
    });
    for (let frame = 0; frame < 40 && !(sampled && clamped); frame++) {
      await world.renderFrame(ticksPerFrame);
    }
    assert.ok(sampled && clamped, `${label}: both batches resolve`);
    names.forEach((name, i) => {
      assertHeight(
        sampled[i].height,
        sites[name].webgl,
        `${label}: sampleHeightMostDetailed at ${name} excludes billboard A`,
      );
      assertHeight(
        heightOf(clamped[i]),
        sites[name].webgl,
        `${label}: clampToHeightMostDetailed at ${name} excludes billboard A`,
      );
    });
    assert.equal(
      world.boundaries.hidden.A,
      0,
      `${label}: billboard A is shown at every frame boundary (hidden at ${world.boundaries.hidden.A} of ${world.boundaries.frames})`,
    );
  }
});

test("every object kind the async drill hides (a billboard, a batched instance, a 3D Tiles feature) is excluded with WebGL's answer, is shown at every frame boundary, and its drill ends", async () => {
  const m = await loadModule();
  for (const kind of KINDS) {
    for (const rate of RATES) {
      const { ticksPerFrame } = rate;
      const world = makeWorld({ synchronous: false });
      const label = `${kind.name}, ${ticksPerFrame} ticks per frame`;
      try {
        const { scene, picking } = world;
        const site = world.allSites[kind.site];
        const exclude = kind.exclude(world);
        const where = world.cartographic(site);

        // The excluding query, asked every frame.
        const answers = [];
        for (let frame = 0; frame < 20; frame++) {
          answers.push(m.pickingSampleHeight(picking, scene, where, exclude));
          await world.renderFrame(ticksPerFrame);
        }
        const served = answers.filter(defined);
        assert.ok(
          served.length > 0 || !rate.perFrameQueryAnswered,
          `${label}: the query is answered`,
        );
        for (const height of served) {
          assertHeight(
            height,
            0.0,
            `${label}: the excluding query excludes ${kind.name} (its top is ${site.top} m)`,
          );
        }

        // A most-detailed drill over the object, with a second question
        // queued behind it on the offscreen ray chain. The wait is bounded:
        // a drill that keeps hitting the object never ends, and the question
        // behind it never resolves.
        const outcome = {};
        m.pickingSampleHeightMostDetailed(
          picking,
          scene,
          [where],
          exclude,
        ).then(
          (value) => {
            outcome.drill = value;
          },
          (error) => {
            outcome.drillError = error;
          },
        );
        m.pickingSampleHeightMostDetailed(
          picking,
          scene,
          [world.cartographic(world.sites.B)],
          exclude,
        ).then(
          (value) => {
            outcome.behind = value;
          },
          (error) => {
            outcome.behindError = error;
          },
        );
        for (
          let frame = 0;
          frame < 40 && !(outcome.drill && outcome.behind);
          frame++
        ) {
          await world.renderFrame(ticksPerFrame);
        }
        assert.ok(
          outcome.drill && outcome.behind,
          `${label}: the drill that excludes ${kind.name} ends, and the question queued behind it resolves (${world.counts.renders} rays rendered)`,
        );
        assertHeight(
          outcome.drill[0].height,
          0.0,
          `${label}: sampleHeightMostDetailed excludes ${kind.name}`,
        );
        assertHeight(
          outcome.behind[0].height,
          world.sites.B.webgl,
          `${label}: the question behind it answers billboard B's top`,
        );
        assert.equal(
          world.boundaries.hidden[kind.site],
          0,
          `${label}: ${kind.name} is shown at every frame boundary (hidden at ${world.boundaries.hidden[kind.site]} of ${world.boundaries.frames})`,
        );
        assert.ok(site.visible(), `${label}: ${kind.name} is shown after`);
        assert.deepEqual(
          world.primitiveShowWrites,
          { I: 0, F: 0 },
          `${label}: the drill hides ${kind.name} itself, never the primitive that owns it`,
        );
      } finally {
        world.close();
      }
    }
  }
});

test("negative control: a width-only query on WebGPU answers billboard A's own top", async () => {
  const m = await loadModule();
  const world = makeWorld({ synchronous: false });
  const { sites, scene, picking } = world;
  const where = world.cartographic(sites.A);
  let served;
  for (let frame = 0; frame < 10 && !defined(served); frame++) {
    served = m.pickingSampleHeight(picking, scene, where, undefined, 4);
    await world.renderFrame(3);
  }
  assert.ok(defined(served), "the width-only query is answered");
  assertHeight(served, sites.A.top, "nothing is excluded");
});
