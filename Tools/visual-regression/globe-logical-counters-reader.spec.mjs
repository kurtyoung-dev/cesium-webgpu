// globe-logical-counters-reader.spec.mjs - Pure Node checks for lib/globe-logical-counters-reader.mjs and its landing reader (no browser).
//
// @purpose Runs the globe-counters init source and page function in a vm context against a fake page whose globe renderer attaches the counter sink at construction as the engine's does: the sink is installed before the renderer is built, each rendered frame is one row holding that frame's counts (framePrepReuses = tileCalls - 1 on a still page, fastPathTileHits only with the render-bundle switch on), a frame the page's own loop draws is its own row, a page without the sink or with a sink no renderer attached reads NOT AVAILABLE with no number in the record, a counter never written reads NOT AVAILABLE and null rows (never a zero), a sink the page already holds is kept, and nothing is installed or read unless the globe-counters reader is named.
// @status ACTIVE

import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import {
  GLOBE_COUNTERS_INIT_MARKER,
  GLOBE_COUNTERS_INIT_SOURCE,
  GLOBE_COUNTERS_READER,
  GLOBE_COUNTER_FRAMES,
  GLOBE_COUNTER_SINK,
  GLOBE_FRAME_COUNTERS,
  buildGlobeCountersRecord,
  pageReadGlobeCounters,
} from "./lib/globe-logical-counters-reader.mjs";
import {
  IDENTITY_CELL_READERS,
  READER_NAMES,
  READER_PAGE_FUNCTIONS,
  parseReaders,
  readCaptureReaders,
  readerInitSources,
  readersOf,
} from "./lib/landing-page-readers.mjs";
import { installReaderInitScripts } from "./lib/landing-init-scripts.mjs";
import { LANDING_CELLS } from "./lib/landing-cell-table.mjs";

const plain = (value) =>
  value === undefined ? value : JSON.parse(JSON.stringify(value));

// The engine's constructor read of the sink (WebGPUGlobeSurfaceRenderer.ts),
// run as a page script after the init scripts: the sink is captured once and
// the handshake counted.
const RENDERER_PAGE_SCRIPT = `
globalThis.__fakeGlobeRenderer = (() => {
  const sink = globalThis.__webgpuGlobeLogicalCounters ?? null;
  if (sink) {
    sink.rendererInstancesAttached = (sink.rendererInstancesAttached ?? 0) + 1;
  }
  return { sink, cached: false };
})();
`;

/**
 * A fake page. `init` lists init sources run before any page script;
 * `renderer` builds the fake globe renderer (the engine's sink read) after
 * them. Each rendered frame builds `tiles` tile calls: the first prepares the
 * frame, the others count framePrepReuses, and with `useGlobeRenderBundles`
 * a tile whose commands the renderer has cached counts fastPathTileHits (the
 * renderer caches after its first frame). `extraLoopFrameAt` makes the
 * page's own loop draw one more frame inside that animation frame.
 */
function makeWorld({
  init = [],
  renderer = true,
  tiles = 8,
  useGlobeRenderBundles = false,
  extraLoopFrameAt = -1,
} = {}) {
  let animationFrames = 0;
  const listeners = [];
  const globals = {};
  const context = vm.createContext(globals);
  const world = { context, renders: 0 };
  const scene = {
    useGlobeRenderBundles,
    frameState: { frameNumber: 0 },
    globe: { _surface: { _tilesToRender: [] } },
    postRender: {
      addEventListener(listener) {
        listeners.push(listener);
        return () => {
          const at = listeners.indexOf(listener);
          if (at !== -1) {
            listeners.splice(at, 1);
          }
        };
      },
    },
    initializeFrame() {},
    render() {
      world.renders++;
      this.frameState.frameNumber++;
      this.globe._surface._tilesToRender = Array.from(
        { length: tiles },
        (_, i) => ({ i }),
      );
      const built = vm.runInContext("globalThis.__fakeGlobeRenderer", context);
      const sink = built ? built.sink : null;
      for (let i = 0; i < tiles; i++) {
        if (sink) {
          sink.tileCalls = (sink.tileCalls ?? 0) + 1;
          if (i > 0) {
            sink.framePrepReuses = (sink.framePrepReuses ?? 0) + 1;
          }
          if (this.useGlobeRenderBundles && built.cached) {
            sink.fastPathTileHits = (sink.fastPathTileHits ?? 0) + 1;
          }
        }
      }
      if (built) {
        built.cached = true;
      }
      for (const listener of [...listeners]) {
        listener(this, 0);
      }
    },
  };
  globals.viewer = { clock: { currentTime: 0 }, scene };
  globals.requestAnimationFrame = (callback) =>
    setImmediate(() => {
      if (animationFrames++ === extraLoopFrameAt) {
        scene.render();
      }
      callback(0);
    });
  for (const source of init) {
    vm.runInContext(source, context);
  }
  if (renderer) {
    vm.runInContext(RENDERER_PAGE_SCRIPT, context);
  }
  world.scene = scene;
  world.listeners = listeners;
  world.sink = () =>
    plain(vm.runInContext(`globalThis.${GLOBE_COUNTER_SINK}`, context));
  world.marker = () =>
    plain(vm.runInContext(`globalThis.${GLOBE_COUNTERS_INIT_MARKER}`, context));
  world.page = (fn) => {
    const pageFunction = vm.runInContext(`(${String(fn)})`, context);
    return async (arg) => plain(await pageFunction(arg));
  };
  world.read = async (frames = 4) =>
    buildGlobeCountersRecord(
      await world.page(pageReadGlobeCounters)({ frames }),
    );
  return world;
}

/** Every number anywhere in a record, with its path. */
function numbersIn(value, at = "record") {
  if (typeof value === "number") {
    return [at];
  }
  if (value && typeof value === "object") {
    return Object.entries(value).flatMap(([key, inner]) =>
      numbersIn(inner, `${at}.${key}`),
    );
  }
  return [];
}

test("the sink is installed before the renderer is built, and a still page reads framePrepReuses = tileCalls - 1 per frame", async () => {
  const world = makeWorld({ init: [GLOBE_COUNTERS_INIT_SOURCE], tiles: 8 });
  // The stage's frame, before the capture: counted, but outside the window.
  world.scene.render();
  const sink = world.sink();
  assert.equal(
    typeof sink,
    "object",
    "the init source installed the counter sink",
  );
  assert.equal(
    sink.rendererInstancesAttached,
    1,
    "the renderer attached the sink when it was built",
  );
  const record = await world.read(4);
  assert.equal(record.available, true, "the record is available");
  assert.equal(record.framesDriven, 4);
  assert.equal(record.framesRendered, 4);
  assert.equal(record.rendererInstancesAttached, 1);
  assert.equal(record.sinkCreatedByReader, true);
  assert.deepEqual(
    record.perFrame.map((row) => row.frameNumber),
    [2, 3, 4, 5],
  );
  for (const row of record.perFrame) {
    assert.equal(row.tileCalls, 8);
    assert.equal(row.tilesToRender, 8);
    assert.equal(row.framePrepReuses, row.tileCalls - 1);
    assert.equal(row.preparations, 1);
  }
  assert.deepEqual(record.counters.tileCalls.perFrame, [8, 8, 8, 8]);
  assert.equal(record.counters.tileCalls.lifetimeAtStart, 8);
  assert.equal(record.counters.tileCalls.lifetimeAtEnd, 40);
  assert.equal(record.counters.framePrepReuses.total, 28);
  assert.deepEqual(record.counters.preparations, {
    available: true,
    derived: "tileCalls - framePrepReuses",
    perFrame: [1, 1, 1, 1],
    min: 1,
    max: 1,
    total: 4,
  });
  // With the switch off no tile is served by the fast path: the key is never
  // written, which the record says, never as a zero.
  assert.equal(record.counters.fastPathTileHits.available, false);
  assert.equal(record.counters.fastPathTileHits.written, false);
  assert.match(
    record.counters.fastPathTileHits.reason,
    /NOT AVAILABLE: globalThis.__webgpuGlobeLogicalCounters.fastPathTileHits was never written/,
  );
  assert.deepEqual(
    record.perFrame.map((row) => row.fastPathTileHits),
    [null, null, null, null],
  );
  // The reader removes its listener.
  assert.equal(world.listeners.length, 0);
});

test("with useGlobeRenderBundles on, fastPathTileHits is counted in every frame", async () => {
  const world = makeWorld({
    init: [GLOBE_COUNTERS_INIT_SOURCE],
    tiles: 5,
    useGlobeRenderBundles: true,
  });
  world.scene.render();
  const record = await world.read(3);
  assert.equal(record.available, true);
  assert.deepEqual(record.counters.fastPathTileHits.perFrame, [5, 5, 5]);
  assert.equal(record.counters.fastPathTileHits.written, true);
  assert.deepEqual(record.counters.framePrepReuses.perFrame, [4, 4, 4]);
  assert.deepEqual(record.counters.preparations.perFrame, [1, 1, 1]);
});

test("a frame the page's own loop draws inside the window is a row of its own", async () => {
  const world = makeWorld({
    init: [GLOBE_COUNTERS_INIT_SOURCE],
    tiles: 3,
    extraLoopFrameAt: 1,
  });
  const record = await world.read(3);
  assert.equal(record.framesDriven, 3);
  assert.equal(record.framesRendered, 4);
  assert.deepEqual(record.counters.tileCalls.perFrame, [3, 3, 3, 3]);
  assert.deepEqual(record.counters.preparations.perFrame, [1, 1, 1, 1]);
});

test("without the sink the reader is NOT AVAILABLE, renders nothing, and the record holds no number", async () => {
  const world = makeWorld({ init: [], tiles: 8 });
  world.scene.render();
  const rendersBefore = world.renders;
  const record = await world.read(4);
  assert.equal(record.available, false);
  assert.match(
    record.reason,
    /^NOT AVAILABLE: globalThis.__webgpuGlobeLogicalCounters \(the counter sink/,
  );
  assert.deepEqual(numbersIn(record), []);
  assert.equal(world.renders, rendersBefore);
  assert.equal(world.sink(), undefined);
});

test("a sink no renderer attached (a WebGL page) reads NOT AVAILABLE naming the handshake", async () => {
  const world = makeWorld({
    init: [GLOBE_COUNTERS_INIT_SOURCE],
    renderer: false,
  });
  world.scene.render();
  const record = await world.read(4);
  assert.equal(record.available, false);
  assert.match(
    record.reason,
    /^NOT AVAILABLE: globalThis.__webgpuGlobeLogicalCounters.rendererInstancesAttached/,
  );
  assert.deepEqual(numbersIn(record), []);
});

test("the init source keeps a sink the page already holds", async () => {
  const world = makeWorld({
    init: [
      `globalThis.${GLOBE_COUNTER_SINK} = { tileCalls: 100 };`,
      GLOBE_COUNTERS_INIT_SOURCE,
      GLOBE_COUNTERS_INIT_SOURCE,
    ],
    tiles: 2,
  });
  assert.equal(world.marker().createdSink, false);
  assert.equal(world.sink().tileCalls, 100);
  const record = await world.read(1);
  assert.equal(record.sinkCreatedByReader, false);
  assert.equal(record.counters.tileCalls.lifetimeAtStart, 100);
  assert.deepEqual(record.counters.tileCalls.perFrame, [2]);
});

test("the record builder: a counter first written mid-window, a counter never written, a failure and an empty window", () => {
  const record = buildGlobeCountersRecord({
    frames: 3,
    failure: null,
    attached: 1,
    createdSink: true,
    start: { rendererInstancesAttached: 1, tileCalls: 10 },
    rows: [
      { frameNumber: 7, tilesToRender: 1, counters: { tileCalls: 11 } },
      {
        frameNumber: 8,
        tilesToRender: 2,
        counters: { tileCalls: 13, framePrepReuses: 1 },
      },
      {
        frameNumber: 9,
        tilesToRender: null,
        counters: { tileCalls: 15, framePrepReuses: 2 },
      },
    ],
  });
  assert.deepEqual(record.counters.tileCalls.perFrame, [1, 2, 2]);
  // Written by the end of the window: a frame before its first count is 0.
  assert.deepEqual(record.counters.framePrepReuses.perFrame, [0, 1, 1]);
  assert.equal(record.counters.framePrepReuses.lifetimeAtStart, 0);
  assert.deepEqual(record.counters.preparations.perFrame, [1, 1, 1]);
  assert.deepEqual(
    record.perFrame.map((row) => row.tilesToRender),
    [1, 2, null],
  );
  for (const name of [
    "fastPathTileHits",
    "effectsHandlePrepares",
    "effectsHandleReuses",
  ]) {
    assert.equal(record.counters[name].available, false, name);
    assert.deepEqual(
      record.perFrame.map((row) => row[name]),
      [null, null, null],
      `${name} never written: null rows, never a zero`,
    );
  }
  assert.deepEqual(Object.keys(record.counters), [
    ...GLOBE_FRAME_COUNTERS,
    "preparations",
  ]);

  const noReuse = buildGlobeCountersRecord({
    frames: 1,
    attached: 1,
    start: {},
    rows: [{ frameNumber: 1, tilesToRender: 1, counters: { tileCalls: 1 } }],
  });
  assert.equal(noReuse.counters.preparations.available, false);
  assert.equal(noReuse.perFrame[0].preparations, null);

  assert.deepEqual(
    buildGlobeCountersRecord({ frames: 2, failure: "boom", rows: [] }),
    {
      available: false,
      reason: "the frames did not render: boom",
      framesDriven: 2,
    },
  );
  assert.deepEqual(buildGlobeCountersRecord({ frames: 2, rows: [] }), {
    available: false,
    reason:
      "NOT AVAILABLE: a rendered frame (viewer.scene.postRender was not raised in the 2 frame(s) driven)",
  });
  assert.equal(
    buildGlobeCountersRecord(undefined).reason,
    "NOT AVAILABLE: pageReadGlobeCounters returned nothing",
  );
});

test("the reader is opt-in: nothing installs the sink unless globe-counters is named", () => {
  assert.equal(GLOBE_COUNTERS_READER, "globe-counters");
  assert.ok(READER_NAMES.includes(GLOBE_COUNTERS_READER));
  assert.ok(!IDENTITY_CELL_READERS.includes(GLOBE_COUNTERS_READER));
  assert.equal(
    READER_PAGE_FUNCTIONS.pageReadGlobeCounters,
    pageReadGlobeCounters,
  );
  assert.deepEqual(parseReaders("globe-counters"), [GLOBE_COUNTERS_READER]);
  assert.deepEqual(readerInitSources([GLOBE_COUNTERS_READER]), [
    GLOBE_COUNTERS_INIT_SOURCE,
  ]);
  assert.deepEqual(readersOf({}), []);
  assert.ok(!readersOf({}, { identity: true }).includes(GLOBE_COUNTERS_READER));
  const others = READER_NAMES.filter((name) => name !== GLOBE_COUNTERS_READER);
  const sources = readerInitSources(others);
  assert.ok(!sources.includes(GLOBE_COUNTERS_INIT_SOURCE));
  const world = makeWorld({ init: sources, renderer: false });
  assert.equal(world.sink(), undefined);
});

test("the landing installer adds the sink's init source for E-SW-globe-bundles only when the reader is named", async () => {
  const cell = LANDING_CELLS["E-SW-globe-bundles"];
  assert.equal(cell.switchDial, "switchGlobeRenderBundles");
  const installed = async (options) => {
    const contents = [];
    const page = {
      addInitScript: async (script) => {
        contents.push(script.content);
      },
      on() {},
    };
    await installReaderInitScripts(page, options, cell);
    return contents;
  };
  assert.deepEqual(await installed({}), []);
  assert.deepEqual(await installed({ readers: "globe-counters" }), [
    GLOBE_COUNTERS_INIT_SOURCE,
  ]);
});

test("the capture read evaluates the page reader only when it is named", async () => {
  const calls = [];
  const page = {
    evaluate: async (fn, arg) => {
      calls.push([fn.name, arg]);
      return { seam: "fake page" };
    },
  };
  assert.deepEqual(await readCaptureReaders(page, []), {});
  assert.deepEqual(calls, []);
  const out = await readCaptureReaders(page, [GLOBE_COUNTERS_READER]);
  assert.deepEqual(calls, [
    ["pageReadGlobeCounters", { frames: GLOBE_COUNTER_FRAMES }],
  ]);
  assert.deepEqual(out, {
    globeCounters: { available: false, reason: "NOT AVAILABLE: fake page" },
  });
});
