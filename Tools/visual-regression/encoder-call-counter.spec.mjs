// encoder-call-counter.spec.mjs - Pure Node checks for lib/encoder-call-counter.mjs and its landing reader (no browser).
//
// @purpose Drives the encoder call counter's init script against fake WebGPU encoder classes in a vm context: counts are exact per encoder kind and method, frames split on the page's frame number and, without one, on queue.submit, the wrappers pass arguments, this, results and throws through unchanged, uninstall restores every prototype, the ring is bounded, nothing is wrapped unless the encoder-calls reader is named, and a pass-through wrap that never counts goes red (inertness mutant); render passes begun with a listed label prefix are tallied per frame without changing the record, and a cell that names `encoderCallsWindow` reads the ring over its sequence's own frame numbers, NOT AVAILABLE for frames the ring does not hold (inertness mutants: the tally that never counts, the ring read made unreachable).
// @status ACTIVE

import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import * as counter from "./lib/encoder-call-counter.mjs";
import { importMutated } from "./lib/import-mutated.mjs";
import {
  READER_NAMES,
  parseReaders,
  readCaptureReaders,
  readerInitSources,
  readersOf,
} from "./lib/landing-page-readers.mjs";

const {
  ENCODER_CALLS_READER,
  ENCODER_CALL_COUNTER_INIT_SOURCE,
  ENCODER_CALL_FRAMES,
  ENCODER_INTERFACES,
  ENCODER_METHODS,
  buildEncoderCallsRecord,
  encoderCallCounterInitSource,
  pageReadEncoderCalls,
  summarizeEncoderCalls,
  ENCODER_PASS_LABEL_PREFIXES,
  buildEncoderCallsSequenceRecord,
  encoderCallsWindowOf,
  pageReadEncoderCallRing,
} = counter;

const here = path.dirname(fileURLToPath(import.meta.url));
const COUNTER_FILE = path.join(here, "lib/encoder-call-counter.mjs");
const READERS_FILE = path.join(here, "lib/landing-page-readers.mjs");

// What one scripted frame issues, per encoder kind (the pass's `end` and the
// bundle's `finish` are issued by encodeFrame itself).
const FRAME_SCRIPT = Object.freeze({
  renderPass: Object.freeze({
    setPipeline: 3,
    setBindGroup: 5,
    setVertexBuffer: 2,
    setIndexBuffer: 2,
    drawIndexed: 2,
    setViewport: 1,
  }),
  computePass: Object.freeze({
    setPipeline: 1,
    setBindGroup: 2,
    dispatchWorkgroups: 3,
  }),
  renderBundle: Object.freeze({ setPipeline: 1, draw: 1 }),
});

const EXPECTED_CALLS = Object.freeze({
  renderPass: { ...FRAME_SCRIPT.renderPass, end: 1 },
  computePass: { ...FRAME_SCRIPT.computePass, end: 1 },
  renderBundle: { ...FRAME_SCRIPT.renderBundle, finish: 1 },
});

const plain = (value) =>
  value === undefined ? value : JSON.parse(JSON.stringify(value));

const times = (calls, n) =>
  Object.fromEntries(Object.entries(calls).map(([k, v]) => [k, v * n]));

/**
 * Fresh fake WebGPU classes, in their own vm context, logging every call that
 * reaches an original method. `viewer: true` gives the page a frame counter
 * and a scene whose render() advances it and, by default, encodes one
 * scripted frame (`onRender` replaces what a render encodes).
 */
function makeWorld({
  viewer = false,
  gpu = true,
  onRender = (world) => world.encodeFrame(),
} = {}) {
  const log = [];
  const makeClass = (interfaceName, methods, results = {}) => {
    const Ctor = { [interfaceName]: class {} }[interfaceName];
    for (const name of methods) {
      Ctor.prototype[name] = function (...args) {
        log.push({ on: interfaceName, name, self: this, args });
        if (args[0] === "throw") {
          throw new TypeError(`${interfaceName}.${name} refused`);
        }
        return results[name] ? results[name]() : `${interfaceName}.${name}`;
      };
    }
    return Ctor;
  };
  const globals = {
    requestAnimationFrame: (callback) => setImmediate(callback),
  };
  if (gpu) {
    const GPURenderPassEncoder = makeClass(
      "GPURenderPassEncoder",
      ENCODER_METHODS.renderPass,
    );
    const GPUComputePassEncoder = makeClass(
      "GPUComputePassEncoder",
      ENCODER_METHODS.computePass,
    );
    const GPURenderBundleEncoder = makeClass(
      "GPURenderBundleEncoder",
      ENCODER_METHODS.renderBundle,
    );
    const GPUCommandEncoder = makeClass(
      "GPUCommandEncoder",
      ["beginRenderPass", "beginComputePass", "finish"],
      {
        beginRenderPass: () => new GPURenderPassEncoder(),
        beginComputePass: () => new GPUComputePassEncoder(),
        finish: () => ({ commandBuffer: true }),
      },
    );
    const GPUDevice = makeClass(
      "GPUDevice",
      ["createCommandEncoder", "createRenderBundleEncoder"],
      {
        createCommandEncoder: () => new GPUCommandEncoder(),
        createRenderBundleEncoder: () => new GPURenderBundleEncoder(),
      },
    );
    const GPUQueue = makeClass("GPUQueue", ["submit"]);
    Object.assign(globals, {
      GPURenderPassEncoder,
      GPUComputePassEncoder,
      GPURenderBundleEncoder,
      GPUCommandEncoder,
      GPUDevice,
      GPUQueue,
    });
  }
  const context = vm.createContext(globals);
  const world = { log, context, globals };
  world.encodeFrame = () => {
    const device = new globals.GPUDevice();
    const queue = new globals.GPUQueue();
    const encoder = device.createCommandEncoder();
    const issue = (target, calls) => {
      for (const [name, count] of Object.entries(calls)) {
        for (let i = 0; i < count; i++) {
          target[name](`${name}-${i}`);
        }
      }
    };
    const pass = encoder.beginRenderPass({});
    issue(pass, FRAME_SCRIPT.renderPass);
    pass.end();
    const compute = encoder.beginComputePass({});
    issue(compute, FRAME_SCRIPT.computePass);
    compute.end();
    const bundle = device.createRenderBundleEncoder({});
    issue(bundle, FRAME_SCRIPT.renderBundle);
    bundle.finish();
    queue.submit([encoder.finish()]);
  };
  if (viewer) {
    globals.viewer = {
      clock: { currentTime: 0 },
      scene: {
        frameState: { frameNumber: 0 },
        initializeFrame() {},
        render() {
          this.frameState.frameNumber++;
          onRender(world);
        },
      },
    };
    vm.runInContext("globalThis.viewer = viewer;", context);
  }
  world.install = (source = ENCODER_CALL_COUNTER_INIT_SOURCE) =>
    vm.runInContext(source, context);
  // The page's answers are objects of the vm context's realm; `plain` copies
  // them into this realm so deepStrictEqual compares values, not prototypes.
  world.api = () => {
    const api = vm.runInContext("globalThis.__encoderCallCounter", context);
    if (api === undefined) {
      return undefined;
    }
    return {
      get installed() {
        return api.installed;
      },
      mark: () => api.mark(),
      read: (afterSeq) => plain(api.read(afterSeq)),
      uninstall: () => plain(api.uninstall()),
    };
  };
  world.page = (fn) => {
    const pageFunction = vm.runInContext(`(${String(fn)})`, context);
    return async (arg) => plain(await pageFunction(arg));
  };
  world.descriptors = () => {
    const out = {};
    for (const name of [
      ...Object.values(ENCODER_INTERFACES),
      "GPUCommandEncoder",
      "GPUDevice",
      "GPUQueue",
    ]) {
      const proto = globals[name]?.prototype;
      if (proto) {
        out[name] = Object.getOwnPropertyDescriptors(proto);
      }
    }
    return out;
  };
  return world;
}

/** The real module passes `check`; the mutant fails it on an assertion. */
async function realPassesMutantRed(check, real, mutant) {
  await check(real);
  await assert.rejects(async () => check(mutant), assert.AssertionError);
}

// ---------------------------------------------------------------------------
// Counting
// ---------------------------------------------------------------------------

const checkExactCounts = (module) => {
  const world = makeWorld({ viewer: true });
  world.globals.viewer.scene.frameState.frameNumber = 7;
  world.install(module.ENCODER_CALL_COUNTER_INIT_SOURCE);
  world.encodeFrame();
  const read = world.api().read();
  assert.equal(read.installed, true);
  assert.deepEqual(read.missing, []);
  assert.equal(read.frames.length, 1);
  const [frame] = read.frames;
  assert.equal(frame.source, "frameNumber");
  assert.equal(frame.frame, 7);
  assert.equal(frame.submits, 1);
  assert.deepEqual(frame.passes, {
    renderPass: 1,
    computePass: 1,
    renderBundle: 1,
  });
  assert.deepEqual(frame.calls, EXPECTED_CALLS);
  return read;
};

test("counts are exact per encoder kind and method", () => {
  const read = checkExactCounts(counter);
  const summary = summarizeEncoderCalls(read);
  const [row] = summary.perFrame;
  assert.equal(row.renderPassState, 3 + 5 + 2 + 2);
  assert.equal(row.renderPassDraws, 2);
  // Every counted method has a number, so two records line up.
  for (const kind of Object.keys(ENCODER_METHODS)) {
    assert.deepEqual(Object.keys(row[kind]), [...ENCODER_METHODS[kind]]);
  }
  assert.equal(row.renderPass.executeBundles, 0);
  assert.equal(row.renderBundle.finish, 1);
});

test("mutant: a wrap that passes through and never counts goes red", async () => {
  const mutant = await importMutated(COUNTER_FILE, [
    ["calls[name] = (calls[name] ?? 0) + 1;", "void calls;"],
  ]);
  await realPassesMutantRed(checkExactCounts, counter, mutant);
});

// ---------------------------------------------------------------------------
// Frames
// ---------------------------------------------------------------------------

test("frames split on the page's own frame number", () => {
  const world = makeWorld({ viewer: true });
  world.install();
  const frameState = world.globals.viewer.scene.frameState;
  frameState.frameNumber = 10;
  world.encodeFrame();
  frameState.frameNumber = 11;
  world.encodeFrame();
  world.encodeFrame();
  const read = world.api().read();
  assert.deepEqual(
    read.frames.map((f) => [f.source, f.frame, f.submits]),
    [
      ["frameNumber", 10, 1],
      ["frameNumber", 11, 2],
    ],
  );
  assert.deepEqual(read.frames[0].calls, EXPECTED_CALLS);
  assert.deepEqual(read.frames[1].calls.renderPass, {
    ...times(EXPECTED_CALLS.renderPass, 2),
  });
  assert.equal(read.frames[1].passes.renderPass, 2);
});

test("frames split on queue.submit when the page has no frame counter", () => {
  const world = makeWorld();
  world.install();
  world.encodeFrame();
  world.encodeFrame();
  world.encodeFrame();
  const read = world.api().read();
  assert.deepEqual(
    read.frames.map((f) => [f.source, f.frame, f.submits]),
    [
      ["submit", 0, 1],
      ["submit", 1, 1],
      ["submit", 2, 1],
    ],
  );
  for (const frame of read.frames) {
    assert.deepEqual(frame.calls, EXPECTED_CALLS);
  }
  assert.equal(summarizeEncoderCalls(read).frameSource, "submit");
});

test("a call on an encoder counts toward the frame the encoder was begun in", () => {
  const world = makeWorld({ viewer: true });
  world.install();
  const frameState = world.globals.viewer.scene.frameState;
  const device = new world.globals.GPUDevice();
  frameState.frameNumber = 5;
  const early = device.createCommandEncoder().beginRenderPass({});
  frameState.frameNumber = 6;
  const late = device.createCommandEncoder().beginRenderPass({});
  early.setPipeline("p");
  late.setBindGroup(0, "g");
  const read = world.api().read();
  assert.deepEqual(
    read.frames.map((f) => [f.frame, f.calls.renderPass]),
    [
      [5, { setPipeline: 1 }],
      [6, { setBindGroup: 1 }],
    ],
  );
});

// ---------------------------------------------------------------------------
// What the page sees
// ---------------------------------------------------------------------------

test("the wrappers pass this, arguments, results and throws through unchanged", () => {
  const plain = makeWorld();
  const counted = makeWorld();
  counted.install();
  for (const world of [plain, counted]) {
    world.encodeFrame();
  }
  const shape = (log) =>
    log.map((entry) => [entry.on, entry.name, entry.self.constructor.name]);
  assert.deepEqual(shape(counted.log), shape(plain.log));
  assert.deepEqual(
    counted.log.map((entry) => entry.args),
    plain.log.map((entry) => entry.args),
  );

  const device = new counted.globals.GPUDevice();
  const pass = device.createCommandEncoder().beginRenderPass({});
  const pipeline = { pipeline: true };
  const offsets = [0, 256];
  const before = counted.log.length;
  assert.equal(pass.setPipeline(pipeline), "GPURenderPassEncoder.setPipeline");
  pass.setBindGroup(0, pipeline, offsets);
  const [setPipeline, setBindGroup] = counted.log.slice(before);
  assert.equal(setPipeline.self, pass);
  assert.equal(setPipeline.args[0], pipeline);
  assert.equal(setBindGroup.args[2], offsets);
  assert.equal(setBindGroup.args.length, 3);
  assert.throws(() => pass.draw("throw"), {
    name: "TypeError",
    message: "GPURenderPassEncoder.draw refused",
  });
  const last = counted.api().read().frames.at(-1);
  assert.equal(
    last.calls.renderPass.draw,
    1,
    "an issued call that threw counts",
  );
});

test("uninstall restores every prototype exactly and stops counting", () => {
  const world = makeWorld({ viewer: true });
  const original = world.descriptors();
  world.install();
  assert.notEqual(
    world.globals.GPURenderPassEncoder.prototype.setPipeline,
    original.GPURenderPassEncoder.setPipeline.value,
  );
  const wrappedCount =
    Object.values(ENCODER_METHODS).reduce((n, list) => n + list.length, 0) + 4;
  assert.deepEqual(world.api().uninstall(), {
    restored: wrappedCount,
    skipped: [],
  });
  assert.deepEqual(world.descriptors(), original);
  world.encodeFrame();
  assert.equal(world.api().read().frames.length, 0);
  assert.equal(world.api().installed, false);
  assert.deepEqual(world.api().uninstall(), { restored: 0, skipped: [] });
});

test("uninstall leaves a later wrapper in place and names it", () => {
  const world = makeWorld();
  world.install();
  const proto = world.globals.GPUQueue.prototype;
  const ours = proto.submit;
  const later = function laterSubmit(...args) {
    return ours.apply(this, args);
  };
  proto.submit = later;
  const result = world.api().uninstall();
  assert.deepEqual(result.skipped, ["GPUQueue.submit"]);
  assert.equal(proto.submit, later);
});

test("the ring keeps maxFrames frames and moves the rest into droppedTotals", () => {
  const world = makeWorld();
  world.install(encoderCallCounterInitSource({ maxFrames: 2 }));
  for (let i = 0; i < 5; i++) {
    world.encodeFrame();
  }
  const read = world.api().read();
  assert.deepEqual(
    read.frames.map((f) => f.frame),
    [3, 4],
  );
  assert.equal(read.framesDropped, 3);
  assert.deepEqual(
    read.droppedTotals.renderPass,
    times(EXPECTED_CALLS.renderPass, 3),
  );
  assert.deepEqual(JSON.parse(JSON.stringify(read)), read);
  assert.equal(summarizeEncoderCalls(read).windowTruncated, true);
});

// ---------------------------------------------------------------------------
// The reader
// ---------------------------------------------------------------------------

test("the reader renders its frames and records only the frames of its window", async () => {
  const world = makeWorld({ viewer: true });
  world.install();
  world.globals.viewer.scene.render();
  world.globals.viewer.scene.render();
  const raw = await world.page(pageReadEncoderCalls)({ frames: 3 });
  const record = buildEncoderCallsRecord(raw);
  assert.equal(record.available, true);
  assert.equal(record.framesDriven, 3);
  assert.equal(record.frameSource, "frameNumber");
  assert.equal(record.windowTruncated, false);
  assert.deepEqual(
    record.perFrame.map((row) => row.frame),
    [3, 4, 5],
  );
  assert.deepEqual(record.stats.renderPassState, {
    min: 12,
    median: 12,
    max: 12,
    total: 36,
  });
  assert.deepEqual(record.stats.renderPassDraws.total, 6);
  assert.deepEqual(JSON.parse(JSON.stringify(record)), record);
});

test("a window with no counted encoder call reads NOT AVAILABLE, never zeros", async () => {
  // A WebGL page: the counter is installed, the frames render, no WebGPU
  // encoder is used.
  const webgl = makeWorld({ viewer: true, onRender: () => {} });
  webgl.install();
  const none = buildEncoderCallsRecord(
    await webgl.page(pageReadEncoderCalls)({ frames: 3 }),
  );
  assert.equal(none.available, false);
  assert.match(
    none.reason,
    /^NOT AVAILABLE: WebGPU encoder calls \(none in the 0 frame/,
  );
  assert.equal(none.stats, undefined, "no zero statistics are banked");
  // Frames that only submit open a frame but count no call: still nothing.
  const submitOnly = makeWorld({
    viewer: true,
    onRender: (world) => new world.globals.GPUQueue().submit([]),
  });
  submitOnly.install();
  const bare = buildEncoderCallsRecord(
    await submitOnly.page(pageReadEncoderCalls)({ frames: 2 }),
  );
  assert.equal(bare.available, false);
  assert.match(
    bare.reason,
    /none in the 2 frame\(s\) of the window after 2 rendered/,
  );
});

test("a page that cannot answer names its seam, never a zero", async () => {
  const empty = makeWorld({ gpu: false });
  const none = buildEncoderCallsRecord(
    await empty.page(pageReadEncoderCalls)({ frames: 1 }),
  );
  assert.equal(none.available, false);
  assert.match(
    none.reason,
    /NOT AVAILABLE: the encoder call counter init script/,
  );

  empty.install();
  const noGpu = buildEncoderCallsRecord(
    await empty.page(pageReadEncoderCalls)({ frames: 1 }),
  );
  assert.match(noGpu.reason, /GPURenderPassEncoder/);

  const noViewer = makeWorld();
  noViewer.install();
  const noScene = buildEncoderCallsRecord(
    await noViewer.page(pageReadEncoderCalls)({ frames: 1 }),
  );
  assert.equal(noScene.reason, "NOT AVAILABLE: viewer.scene.render");
});

test("nothing is wrapped unless the encoder-calls reader is named", () => {
  assert.equal(ENCODER_CALLS_READER, "encoder-calls");
  assert.ok(READER_NAMES.includes(ENCODER_CALLS_READER));
  assert.deepEqual(parseReaders("encoder-calls"), [ENCODER_CALLS_READER]);
  assert.deepEqual(readerInitSources([ENCODER_CALLS_READER]), [
    ENCODER_CALL_COUNTER_INIT_SOURCE,
  ]);
  // An identity cell does not turn it on by itself.
  assert.ok(!readersOf({}, { identity: true }).includes(ENCODER_CALLS_READER));
  const others = READER_NAMES.filter((name) => name !== ENCODER_CALLS_READER);
  const sources = readerInitSources(others);
  assert.ok(!sources.includes(ENCODER_CALL_COUNTER_INIT_SOURCE));
  const world = makeWorld({ viewer: true });
  const original = world.descriptors();
  for (const source of sources) {
    vm.runInContext(source, world.context);
  }
  assert.deepEqual(world.descriptors(), original);
  assert.equal(world.api(), undefined);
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
  const out = await readCaptureReaders(page, [ENCODER_CALLS_READER]);
  assert.deepEqual(calls, [
    ["pageReadEncoderCalls", { frames: ENCODER_CALL_FRAMES }],
  ]);
  assert.deepEqual(out.encoderCalls, {
    available: false,
    reason: "NOT AVAILABLE: fake page",
  });
});

// ---------------------------------------------------------------------------
// The pass labels and the sequence window
// ---------------------------------------------------------------------------

/**
 * A page whose scene draws one frame per render(): `labels[i]` lists the
 * render-pass labels frame i begins (from the first render on), and every
 * frame also begins one unlabelled pass.
 */
function labelledWorld(labels, source = ENCODER_CALL_COUNTER_INIT_SOURCE) {
  let drawn = 0;
  const world = makeWorld({
    viewer: true,
    onRender: (w) => {
      const encoder = new w.globals.GPUDevice().createCommandEncoder();
      for (const label of labels[drawn] ?? []) {
        encoder.beginRenderPass({ label }).end();
      }
      encoder.beginRenderPass({}).end();
      new w.globals.GPUQueue().submit([encoder.finish()]);
      drawn++;
    },
  });
  world.install(source);
  return world;
}

const CAST = (c) => `CSM_Cascade_${c}_CastPass`;

const checkLabelTally = (module) => {
  const world = makeWorld({ viewer: true });
  world.install(module.ENCODER_CALL_COUNTER_INIT_SOURCE);
  world.globals.viewer.scene.frameState.frameNumber = 40;
  const encoder = new world.globals.GPUDevice().createCommandEncoder();
  encoder.beginRenderPass({ label: CAST(2) }).end();
  encoder.beginRenderPass({ label: CAST(2) }).end();
  encoder.beginRenderPass({ label: CAST(3) }).end();
  encoder.beginRenderPass({ label: "CSM cascade 3 clear-only" }).end();
  encoder.beginRenderPass({}).end();
  encoder.beginComputePass({ label: CAST(1) }).end();
  const [frame] = world.api().read().frames;
  assert.equal(frame.passes.renderPass, 5);
  assert.deepEqual(frame.labels, { [CAST(2)]: 2, [CAST(3)]: 1 });
};

test("a render pass whose label starts with a listed prefix counts under its label, and no other", () => {
  assert.deepEqual([...ENCODER_PASS_LABEL_PREFIXES], ["CSM_Cascade_"]);
  checkLabelTally(counter);
});

test("mutant: a label tally that never counts goes red", async () => {
  const mutant = await importMutated(COUNTER_FILE, [
    [
      "frame.labels[label] = (frame.labels[label] ?? 0) + 1;",
      "void frame.labels;",
    ],
  ]);
  await realPassesMutantRed(checkLabelTally, counter, mutant);
});

test("the label tally leaves the encoder-calls record as it was", async () => {
  // The same labelled frames counted with the tally and without it (no
  // prefix listed) give the same record, field for field.
  const LABELS = [
    [CAST(0)],
    [CAST(0), CAST(1)],
    [CAST(2), "CSM cascade 3 clear-only"],
  ];
  const record = async (source) => {
    const world = labelledWorld(LABELS, source);
    const raw = await world.page(pageReadEncoderCalls)({ frames: 3 });
    return { raw, record: buildEncoderCallsRecord(raw) };
  };
  const tallied = await record(ENCODER_CALL_COUNTER_INIT_SOURCE);
  const untallied = await record(
    encoderCallCounterInitSource({ labelPrefixes: [] }),
  );
  assert.equal(tallied.record.available, true);
  assert.deepEqual(
    tallied.raw.snapshot.frames.map((f) => f.labels),
    [{ [CAST(0)]: 1 }, { [CAST(0)]: 1, [CAST(1)]: 1 }, { [CAST(2)]: 1 }],
  );
  assert.deepEqual(
    untallied.raw.snapshot.frames.map((f) => f.labels),
    [{}, {}, {}],
  );
  assert.deepEqual(tallied.record, untallied.record);
  assert.deepEqual(
    tallied.record.perFrame.map((row) => row.passes.renderPass),
    [2, 3, 3],
  );
  for (const row of tallied.record.perFrame) {
    assert.equal(Object.hasOwn(row, "labels"), false);
  }
});

/** Pages 0..n-1 of a sequence drawn under frame numbers 1..n by labelledWorld. */
const sequenceRecord = (start, end) => ({
  frameSequence: { frameNumber: { start, end } },
});

const WINDOW_CELL = Object.freeze({
  encoderCallsWindow: Object.freeze({ labelPrefix: "CSM_Cascade_" }),
});

/** A Playwright-like page over a vm world, logging what it evaluates. */
const vmPage = (world, calls = []) => ({
  calls,
  evaluate: async (fn, arg) => {
    calls.push(fn.name);
    return world.page(fn)(arg);
  },
});

test("the sequence window reads the ring over the sequence's own frame numbers, not the reader's", async () => {
  // Frames 1..4 are the sequence (frame 3 skips cascade 3); then the reader
  // renders 30 frames of its own (5..34), which the window never reads.
  const labels = [
    [CAST(0), CAST(1), CAST(2), CAST(3)],
    [CAST(0), CAST(1), CAST(2), CAST(3)],
    [CAST(0), CAST(1), CAST(2)],
    [CAST(0), CAST(1), CAST(2), CAST(3)],
  ];
  const world = labelledWorld(labels);
  for (let i = 0; i < labels.length; i++) {
    world.globals.viewer.scene.render();
  }
  const page = vmPage(world);
  const out = await readCaptureReaders(page, [ENCODER_CALLS_READER], {
    cell: WINDOW_CELL,
    record: sequenceRecord(1, 4),
  });
  assert.deepEqual(page.calls, [
    "pageReadEncoderCallRing",
    "pageReadEncoderCalls",
  ]);
  const { sequence } = out.encoderCalls;
  assert.equal(sequence.available, true);
  assert.equal(sequence.start, 1);
  assert.equal(sequence.end, 4);
  assert.deepEqual(
    sequence.perFrame.map((row) => [row.index, row.frame, row.renderPass]),
    [
      [0, 1, 5],
      [1, 2, 5],
      [2, 3, 4],
      [3, 4, 5],
    ],
  );
  assert.equal(sequence.perFrame[2].labels[CAST(3)], undefined);
  assert.equal(sequence.perFrame[3].labels[CAST(3)], 1);
  // The reader's own window is the 30 frames after the sequence.
  assert.deepEqual(out.encoderCalls.perFrame[0].frame, 5);
  assert.equal(out.encoderCalls.frameCount, ENCODER_CALL_FRAMES);
});

test("a cell without encoderCallsWindow reads the encoder calls exactly as before", async () => {
  const read = async (context) => {
    const world = labelledWorld([[CAST(0)], [CAST(0)]]);
    world.globals.viewer.scene.render();
    world.globals.viewer.scene.render();
    const page = vmPage(world);
    const out = await readCaptureReaders(page, [ENCODER_CALLS_READER], context);
    return { calls: page.calls, out };
  };
  const before = await read(undefined);
  for (const context of [
    {},
    { cell: {}, record: sequenceRecord(1, 2) },
    { cell: { identity: true }, record: null },
  ]) {
    const now = await read(context);
    assert.deepEqual(now.calls, ["pageReadEncoderCalls"]);
    assert.deepEqual(now.out, before.out);
    assert.equal(Object.hasOwn(now.out.encoderCalls, "sequence"), false);
  }
  // With the window the reader's own record is unchanged too.
  const withWindow = await read({
    cell: WINDOW_CELL,
    record: sequenceRecord(1, 2),
  });
  const { sequence, ...rest } = withWindow.out.encoderCalls;
  assert.equal(sequence.available, true);
  assert.deepEqual(rest, before.out.encoderCalls);
});

const checkWindowRead = async (readers) => {
  const world = labelledWorld([[CAST(2)], [CAST(2)]]);
  world.globals.viewer.scene.render();
  world.globals.viewer.scene.render();
  const out = await readers.readCaptureReaders(
    vmPage(world),
    [ENCODER_CALLS_READER],
    { cell: WINDOW_CELL, record: sequenceRecord(1, 2) },
  );
  assert.equal(out.encoderCalls.sequence?.available, true);
  assert.deepEqual(
    out.encoderCalls.sequence.perFrame.map((row) => row.labels[CAST(2)]),
    [1, 1],
  );
};

test("mutant: the sequence window's ring read made unreachable goes red", async () => {
  const mutant = await importMutated(READERS_FILE, [
    ["      span === null\n", "      true || span === null\n"],
  ]);
  await realPassesMutantRed(checkWindowRead, { readCaptureReaders }, mutant);
});

test("the sequence window reads NOT AVAILABLE for frames the ring does not hold, never zeros", async () => {
  const world = makeWorld({ viewer: true });
  world.install(encoderCallCounterInitSource({ maxFrames: 3 }));
  for (let i = 0; i < 6; i++) {
    world.globals.viewer.scene.render();
  }
  const raw = await world.page(pageReadEncoderCallRing)();
  assert.deepEqual(
    raw.snapshot.frames.map((f) => f.frame),
    [4, 5, 6],
  );
  const evicted = buildEncoderCallsSequenceRecord(raw, {
    start: 2,
    end: 5,
    labelPrefix: "CSM_Cascade_",
  });
  assert.equal(evicted.available, false);
  assert.deepEqual(evicted.missing, [2, 3]);
  assert.match(evicted.reason, /^NOT AVAILABLE: 2 of the 4 sequence frames/);
  assert.equal(evicted.perFrame, undefined);
  const held = buildEncoderCallsSequenceRecord(raw, {
    start: 4,
    end: 6,
    labelPrefix: "CSM_Cascade_",
  });
  assert.equal(held.available, true);
  assert.deepEqual(
    held.perFrame.map((row) => row.labels),
    [{}, {}, {}],
  );
  // No frame numbers (the sequence was not pinned), no counter, no tally.
  assert.match(
    buildEncoderCallsSequenceRecord(raw, {
      start: null,
      end: 6,
      labelPrefix: "",
    }).reason,
    /scene frame numbers \(start null, end 6\)/,
  );
  assert.match(
    buildEncoderCallsSequenceRecord(
      await makeWorld({ gpu: false }).page(pageReadEncoderCallRing)(),
      { start: 1, end: 2, labelPrefix: "" },
    ).reason,
    /the encoder call counter init script/,
  );
  const untallied = {
    snapshot: {
      frames: [{ seq: 0, source: "frameNumber", frame: 1, passes: {} }],
    },
  };
  assert.match(
    buildEncoderCallsSequenceRecord(untallied, {
      start: 1,
      end: 1,
      labelPrefix: "",
    }).reason,
    /label tally/,
  );
});

test("the window a cell asks for comes from its encoderCallsWindow and the record's frame numbers", () => {
  assert.equal(encoderCallsWindowOf(), null);
  assert.equal(encoderCallsWindowOf({ cell: {}, record: null }), null);
  assert.deepEqual(
    encoderCallsWindowOf({
      cell: WINDOW_CELL,
      record: sequenceRecord(600, 631),
    }),
    { start: 600, end: 631, labelPrefix: "CSM_Cascade_" },
  );
  assert.deepEqual(encoderCallsWindowOf({ cell: WINDOW_CELL, record: {} }), {
    start: null,
    end: null,
    labelPrefix: "CSM_Cascade_",
  });
});

const INIT_SCRIPTS_FILE = path.join(here, "lib/landing-init-scripts.mjs");

const checkRecordPassedThrough = async (initScripts) => {
  const world = labelledWorld([[CAST(3)], [CAST(3)], [CAST(3)]]);
  for (let i = 0; i < 3; i++) {
    world.globals.viewer.scene.render();
  }
  const out = await initScripts.readReaderRecords(
    vmPage(world),
    { readers: ENCODER_CALLS_READER },
    WINDOW_CELL,
    sequenceRecord(2, 3),
  );
  assert.equal(out.readers.encoderCalls.sequence?.available, true);
  assert.deepEqual(
    out.readers.encoderCalls.sequence.perFrame.map((row) => row.frame),
    [2, 3],
  );
};

test("the probe's reader read passes the page record through to the window", async () => {
  await checkRecordPassedThrough(
    await import("./lib/landing-init-scripts.mjs"),
  );
});

test("mutant: the page record not passed through to the window goes red", async () => {
  const real = await import("./lib/landing-init-scripts.mjs");
  const mutant = await importMutated(INIT_SCRIPTS_FILE, [
    [
      "readCaptureReaders(page, readers, { cell, record })",
      "readCaptureReaders(page, readers, { cell })",
    ],
  ]);
  await realPassesMutantRed(checkRecordPassedThrough, real, mutant);
});
