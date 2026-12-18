/**
 * Encoder call counter: how many calls a page makes on its WebGPU render-pass,
 * compute-pass and render-bundle encoders, per method and per frame.
 * @purpose Page init script that wraps the GPURenderPassEncoder, GPUComputePassEncoder and GPURenderBundleEncoder prototypes (with GPUCommandEncoder.beginRenderPass/beginComputePass, GPUDevice.createRenderBundleEncoder and GPUQueue.submit as pass and frame markers) to count calls per method per frame, frames split by the page's own frame number or else by queue submits, kept in a bounded ring, with an uninstall that restores every prototype, and a per-frame tally of the render passes begun with a label that starts with a listed prefix (`labels`); plus the page reader, the pure summary and the record builder of the landing probe's encoder-calls reader, and its sequence window: the ring read without a mark and without a frame (`pageReadEncoderCallRing`) and, for a cell that names `encoderCallsWindow` (`encoderCallsWindowOf`), the render passes and labelled passes of each scene frame number its frame sequence drew (`buildEncoderCallsSequenceRecord`), NOT AVAILABLE for a frame the ring does not hold.
 * @status ACTIVE
 *
 * WHY. A change that removes redundant encoder state calls (a pipeline or a
 * bind group set again to what is already bound) leaves every pixel the same,
 * so a capture cannot show it worked. Counting the calls at the encoder, from
 * outside the engine, makes the change a number: the same page before and after
 * differs in its state calls per frame and not in its draws.
 *
 * WHAT IT DOES NOT CHANGE. Each wrapper counts, then calls the original with
 * the same `this` and the same arguments and returns what it returned; a throw
 * passes through unchanged. Nothing about an argument, a return value or the
 * order of calls differs, so what the page draws is unchanged. No encoder is
 * held: a `WeakMap` remembers which frame an encoder was begun in. A call is
 * counted when it is issued, so a call that throws is still counted.
 *
 * WHAT IT COSTS. Nothing unless the reader is named: the landing probe adds
 * the init source only for `--readers encoder-calls`
 * (`lib/landing-page-readers.mjs` `readerInitSources`). Installed, each wrapped
 * call costs a rest-argument array, a `WeakMap` read and an increment, on both
 * arms alike; read CPU timings from a run without the reader.
 *
 * FRAMES. The pass markers (`beginRenderPass`, `beginComputePass`,
 * `createRenderBundleEncoder`) and `queue.submit` read the page's frame number
 * (`viewer.scene.frameState.frameNumber` by default, `frameNumberPath`). While
 * it reads a finite number, a frame is one frame number: `Scene.render`
 * advances it before it encodes (`Scene.js`, `updateFrameNumber` in `render`),
 * so work encoded before that point, in a `preUpdate` listener for example,
 * counts toward the previous frame. Without one (no viewer yet, or a page with
 * no frame counter) a frame is the work up to and including one
 * `queue.submit`, and the record says `source: "submit"`. A frame keeps its
 * calls per encoder kind and method, its passes and its submits, and per
 * label the render passes begun with a descriptor label that starts with one
 * of `labelPrefixes` (`labels`; the summary and the record never read it, so
 * a record is the same with or without it). The ring
 * keeps the last `maxFrames` frames; an evicted frame's calls move into
 * `droppedTotals`, so a total is never lost.
 *
 * USAGE (any probe):
 *   await page.addInitScript({ content: ENCODER_CALL_COUNTER_INIT_SOURCE });
 *   ... drive the page ...
 *   const record = buildEncoderCallsRecord(
 *     await page.evaluate(pageReadEncoderCalls, { frames: 30 }),
 *   );
 * In the page, `__encoderCallCounter.mark()` returns a sequence number and
 * `__encoderCallCounter.read(mark)` the frames opened after it, as plain data;
 * `__encoderCallCounter.uninstall()` restores every wrapped method.
 *
 * @module Tools/visual-regression/lib/encoder-call-counter
 */

/** The reader name `--readers` accepts. */
export const ENCODER_CALLS_READER = "encoder-calls";

/** Frames the reader renders while it counts. */
export const ENCODER_CALL_FRAMES = 30;

/** Frames the page keeps; older ones move into `droppedTotals`. */
export const ENCODER_CALL_MAX_FRAMES = 600;

/**
 * The render-pass label prefixes the counter tallies per frame: a render pass
 * begun with a descriptor label that starts with one counts under that label
 * in its frame's `labels` (the WebGPU cascaded shadow map's cast passes,
 * `CSM_Cascade_<cascade>_CastPass`).
 */
export const ENCODER_PASS_LABEL_PREFIXES = Object.freeze(["CSM_Cascade_"]);

/** Where the page's own frame number is read, from `globalThis`. */
export const DEFAULT_FRAME_NUMBER_PATH = "viewer.scene.frameState.frameNumber";

/** The interface each encoder kind is wrapped on. */
export const ENCODER_INTERFACES = Object.freeze({
  renderPass: "GPURenderPassEncoder",
  computePass: "GPUComputePassEncoder",
  renderBundle: "GPURenderBundleEncoder",
});

/** The methods counted per encoder kind (W3C WebGPU, the encoder mixins). */
export const ENCODER_METHODS = Object.freeze({
  renderPass: Object.freeze([
    "setPipeline",
    "setBindGroup",
    "setVertexBuffer",
    "setIndexBuffer",
    "draw",
    "drawIndexed",
    "drawIndirect",
    "drawIndexedIndirect",
    "executeBundles",
    "setViewport",
    "setScissorRect",
    "setBlendConstant",
    "setStencilReference",
    "beginOcclusionQuery",
    "endOcclusionQuery",
    "pushDebugGroup",
    "popDebugGroup",
    "insertDebugMarker",
    "end",
  ]),
  computePass: Object.freeze([
    "setPipeline",
    "setBindGroup",
    "dispatchWorkgroups",
    "dispatchWorkgroupsIndirect",
    "pushDebugGroup",
    "popDebugGroup",
    "insertDebugMarker",
    "end",
  ]),
  renderBundle: Object.freeze([
    "setPipeline",
    "setBindGroup",
    "setVertexBuffer",
    "setIndexBuffer",
    "draw",
    "drawIndexed",
    "drawIndirect",
    "drawIndexedIndirect",
    "pushDebugGroup",
    "popDebugGroup",
    "insertDebugMarker",
    "finish",
  ]),
});

/** The render-pass state calls a redundant-state filter may skip. */
export const FILTERED_STATE_METHODS = Object.freeze([
  "setPipeline",
  "setBindGroup",
  "setVertexBuffer",
  "setIndexBuffer",
]);

/** The render-pass calls that draw. */
export const DRAW_METHODS = Object.freeze([
  "draw",
  "drawIndexed",
  "drawIndirect",
  "drawIndexedIndirect",
]);

const ENCODER_KINDS = Object.freeze(Object.keys(ENCODER_METHODS));

/**
 * Page-context installer (an init script). Self-contained: it closes over
 * nothing and takes its lists in `config`. A page without one of the
 * interfaces counts what it has and lists the missing ones; a page without
 * `GPURenderPassEncoder` stays `installed: false`.
 *
 * @param {{maxFrames: number, frameNumberPath: string,
 *   interfaces: Object<string, string>, methods: Object<string, string[]>,
 *   labelPrefixes?: string[]}} config
 */
export function installEncoderCallCounter(config) {
  const w = /** @type {any} */ (globalThis);
  if (w.__encoderCallCounter) {
    return;
  }
  const kinds = Object.keys(config.methods);
  const labelPrefixes = (
    Array.isArray(config.labelPrefixes) ? config.labelPrefixes : []
  ).filter((prefix) => typeof prefix === "string" && prefix.length > 0);
  const path = String(config.frameNumberPath ?? "")
    .split(".")
    .filter((part) => part.length > 0);
  const state = {
    uninstalled: false,
    submits: 0,
    seq: 0,
    framesDropped: 0,
    frames: [],
    droppedTotals: {},
    missing: [],
    restoreSkipped: [],
  };
  for (const kind of kinds) {
    state.droppedTotals[kind] = {};
  }
  const wrapped = [];
  const frameOf = new WeakMap();
  let current = null;
  const api = {
    installed: false,
    mark: () => state.seq - 1,
    read: (afterSeq) => {
      const from = typeof afterSeq === "number" ? afterSeq : -1;
      return JSON.parse(
        JSON.stringify({
          installed: api.installed,
          uninstalled: state.uninstalled,
          frameNumberPath: config.frameNumberPath,
          maxFrames: config.maxFrames,
          submits: state.submits,
          framesDropped: state.framesDropped,
          missing: state.missing,
          restoreSkipped: state.restoreSkipped,
          droppedTotals: state.droppedTotals,
          afterSeq: from,
          frames: state.frames.filter((frame) => frame.seq > from),
        }),
      );
    },
    uninstall: () => {
      if (state.uninstalled) {
        return { restored: 0, skipped: state.restoreSkipped.slice() };
      }
      let restored = 0;
      for (let i = wrapped.length - 1; i >= 0; i--) {
        const entry = wrapped[i];
        const now = Object.getOwnPropertyDescriptor(entry.owner, entry.name);
        if (!now || now.value !== entry.wrapper) {
          // Another script wrapped over this one: restoring would drop it.
          state.restoreSkipped.push(entry.label);
          continue;
        }
        if (entry.descriptor) {
          Object.defineProperty(entry.owner, entry.name, entry.descriptor);
        } else {
          delete entry.owner[entry.name];
        }
        restored++;
      }
      state.uninstalled = true;
      api.installed = false;
      return { restored, skipped: state.restoreSkipped.slice() };
    },
  };
  w.__encoderCallCounter = api;

  const frameNumber = () => {
    try {
      let value = w;
      for (const part of path) {
        if (value === null || value === undefined) {
          return undefined;
        }
        value = value[part];
      }
      return typeof value === "number" && Number.isFinite(value)
        ? value
        : undefined;
    } catch {
      return undefined;
    }
  };
  const evict = (frame) => {
    for (const kind of kinds) {
      const totals = state.droppedTotals[kind];
      for (const [name, count] of Object.entries(frame.calls[kind])) {
        totals[name] = (totals[name] ?? 0) + count;
      }
    }
    state.framesDropped++;
  };
  // The frame the page is in now: a new record when the frame number (or,
  // without one, the submit count) moved since the last marker.
  const resync = () => {
    const number = frameNumber();
    const source = number === undefined ? "submit" : "frameNumber";
    const frame = number === undefined ? state.submits : number;
    if (
      current === null ||
      current.source !== source ||
      current.frame !== frame
    ) {
      const calls = {};
      const passes = {};
      for (const kind of kinds) {
        calls[kind] = {};
        passes[kind] = 0;
      }
      current = {
        seq: state.seq++,
        source,
        frame,
        submits: 0,
        passes,
        calls,
        labels: {},
      };
      state.frames.push(current);
      while (state.frames.length > config.maxFrames) {
        evict(state.frames.shift());
      }
    }
    return current;
  };
  const wrap = (owner, ownerName, name, make) => {
    const label = `${ownerName}.${name}`;
    const original = owner ? owner[name] : undefined;
    if (typeof original !== "function") {
      state.missing.push(label);
      return;
    }
    const descriptor = Object.getOwnPropertyDescriptor(owner, name);
    const wrapper = make(original);
    try {
      Object.defineProperty(owner, name, {
        configurable: true,
        enumerable: descriptor ? descriptor.enumerable : false,
        writable: true,
        value: wrapper,
      });
    } catch {
      // A method the page cannot redefine is not counted, and says so.
      state.missing.push(`${label} (not redefinable)`);
      return;
    }
    wrapped.push({ owner, name, label, descriptor, wrapper });
  };
  const protoOf = (interfaceName) => {
    const ctor = w[interfaceName];
    return ctor && ctor.prototype ? ctor.prototype : null;
  };

  for (const kind of kinds) {
    const interfaceName = config.interfaces[kind];
    const proto = protoOf(interfaceName);
    for (const name of config.methods[kind]) {
      wrap(
        proto,
        interfaceName,
        name,
        (original) =>
          function encoderCallCounted(...args) {
            if (!state.uninstalled) {
              const frame = frameOf.get(this) ?? resync();
              const calls = frame.calls[kind];
              calls[name] = (calls[name] ?? 0) + 1;
            }
            return original.apply(this, args);
          },
      );
    }
  }
  const markBegin = (kind) => (original) =>
    function encoderCallCounterBegin(...args) {
      const encoder = original.apply(this, args);
      if (!state.uninstalled) {
        const frame = resync();
        frame.passes[kind]++;
        const label = kind === "renderPass" ? args[0]?.label : undefined;
        if (
          typeof label === "string" &&
          labelPrefixes.some((prefix) => label.startsWith(prefix))
        ) {
          frame.labels[label] = (frame.labels[label] ?? 0) + 1;
        }
        if (encoder && typeof encoder === "object") {
          frameOf.set(encoder, frame);
        }
      }
      return encoder;
    };
  const commandProto = protoOf("GPUCommandEncoder");
  wrap(
    commandProto,
    "GPUCommandEncoder",
    "beginRenderPass",
    markBegin("renderPass"),
  );
  wrap(
    commandProto,
    "GPUCommandEncoder",
    "beginComputePass",
    markBegin("computePass"),
  );
  wrap(
    protoOf("GPUDevice"),
    "GPUDevice",
    "createRenderBundleEncoder",
    markBegin("renderBundle"),
  );
  wrap(
    protoOf("GPUQueue"),
    "GPUQueue",
    "submit",
    (original) =>
      function encoderCallCounterSubmit(...args) {
        if (!state.uninstalled) {
          resync().submits++;
          state.submits++;
        }
        return original.apply(this, args);
      },
  );
  api.installed = protoOf(config.interfaces.renderPass) !== null;
}

/**
 * The init source that installs the counter.
 *
 * @param {{maxFrames?: number, frameNumberPath?: string,
 *   labelPrefixes?: string[]}} [options]
 * @returns {string}
 */
export function encoderCallCounterInitSource(options = {}) {
  const config = {
    maxFrames: options.maxFrames ?? ENCODER_CALL_MAX_FRAMES,
    frameNumberPath: options.frameNumberPath ?? DEFAULT_FRAME_NUMBER_PATH,
    labelPrefixes: options.labelPrefixes ?? ENCODER_PASS_LABEL_PREFIXES,
    interfaces: ENCODER_INTERFACES,
    methods: ENCODER_METHODS,
  };
  return `(${installEncoderCallCounter.toString()})(${JSON.stringify(config)});`;
}

/** The init source with the defaults, the one the landing reader installs. */
export const ENCODER_CALL_COUNTER_INIT_SOURCE = encoderCallCounterInitSource();

/**
 * PAGE SIDE. Renders `frames` widget frames at the frozen clock
 * (`initializeFrame()`, `render()`, one animation frame) and returns the frames
 * the counter opened meanwhile. A frame the page's own render loop drew in
 * that time is returned too, as its own frame.
 *
 * @param {{frames: number}} arg
 */
export async function pageReadEncoderCalls({ frames }) {
  const g = /** @type {any} */ (globalThis);
  const api = g.__encoderCallCounter;
  if (!api || typeof api.read !== "function") {
    return {
      seam: "the encoder call counter init script (window.__encoderCallCounter)",
    };
  }
  if (api.installed !== true) {
    const missing = api.read().missing;
    return {
      seam:
        missing.length > 0
          ? `the encoder interfaces (${missing.slice(0, 4).join(", ")})`
          : "GPURenderPassEncoder.prototype",
    };
  }
  const viewer = g.viewer;
  if (!viewer || !viewer.scene || typeof viewer.scene.render !== "function") {
    return { seam: "viewer.scene.render" };
  }
  const mark = api.mark();
  let driven = 0;
  let failure = null;
  try {
    for (let i = 0; i < frames; i++) {
      viewer.scene.initializeFrame();
      viewer.scene.render(viewer.clock.currentTime);
      await new Promise((resolve) => requestAnimationFrame(resolve));
      driven++;
    }
  } catch (error) {
    failure = String(error && error.message ? error.message : error);
  }
  return { frames: driven, failure, mark, snapshot: api.read(mark) };
}

const sum = (values) => values.reduce((total, value) => total + value, 0);

function statsOf(values) {
  if (values.length === 0) {
    return { min: null, median: null, max: null, total: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return {
    min: sorted[0],
    median:
      sorted.length % 2 === 1
        ? sorted[middle]
        : (sorted[middle - 1] + sorted[middle]) / 2,
    max: sorted[sorted.length - 1],
    total: sum(sorted),
  };
}

/**
 * The per-frame rows and their statistics from a counter snapshot. Every
 * counted method appears with a number (0 when the frame made no such call),
 * so two records line up method by method. `renderPassState` is the four
 * render-pass state calls a redundant-state filter may skip
 * ({@link FILTERED_STATE_METHODS}), `renderPassDraws` the draws
 * ({@link DRAW_METHODS}). `windowTruncated` is true when frames of the window
 * were evicted before the read. Pure.
 *
 * @param {object|null|undefined} snapshot `__encoderCallCounter.read(mark)`.
 * @returns {object}
 */
export function summarizeEncoderCalls(snapshot) {
  const frames = Array.isArray(snapshot?.frames) ? snapshot.frames : [];
  const perFrame = frames.map((frame) => {
    const row = {
      frame: frame.frame,
      source: frame.source,
      submits: frame.submits ?? 0,
      passes: {},
    };
    for (const kind of ENCODER_KINDS) {
      row.passes[kind] = frame.passes?.[kind] ?? 0;
      row[kind] = {};
      for (const name of ENCODER_METHODS[kind]) {
        row[kind][name] = frame.calls?.[kind]?.[name] ?? 0;
      }
    }
    row.renderPassState = sum(
      FILTERED_STATE_METHODS.map((name) => row.renderPass[name]),
    );
    row.renderPassDraws = sum(DRAW_METHODS.map((name) => row.renderPass[name]));
    return row;
  });
  const stats = {
    renderPassState: statsOf(perFrame.map((row) => row.renderPassState)),
    renderPassDraws: statsOf(perFrame.map((row) => row.renderPassDraws)),
    submits: statsOf(perFrame.map((row) => row.submits)),
  };
  for (const kind of ENCODER_KINDS) {
    stats[kind] = {
      passes: statsOf(perFrame.map((row) => row.passes[kind])),
    };
    for (const name of ENCODER_METHODS[kind]) {
      stats[kind][name] = statsOf(perFrame.map((row) => row[kind][name]));
    }
  }
  const sources = [...new Set(perFrame.map((row) => row.source))];
  const afterSeq =
    typeof snapshot?.afterSeq === "number" ? snapshot.afterSeq : -1;
  return {
    frameSource:
      sources.length === 0 ? null : sources.length === 1 ? sources[0] : "mixed",
    frameCount: perFrame.length,
    windowTruncated: frames.length > 0 && frames[0].seq !== afterSeq + 1,
    framesDropped: snapshot?.framesDropped ?? 0,
    perFrame,
    stats,
  };
}

function notAvailable(seam) {
  return { available: false, reason: `NOT AVAILABLE: ${seam}` };
}

/**
 * The encoder-calls record from the page's raw answer: NOT AVAILABLE naming
 * the seam a page lacks, the render failure when the frames did not render,
 * NOT AVAILABLE when the window holds no counted call at all (a WebGL page, or
 * a page that encoded nothing), else the summary of the frames the window
 * opened. Pure.
 *
 * @param {object|null|undefined} raw `pageReadEncoderCalls`'s answer.
 * @returns {object}
 */
export function buildEncoderCallsRecord(raw) {
  if (!raw || typeof raw !== "object") {
    return notAvailable("pageReadEncoderCalls returned nothing");
  }
  if (typeof raw.seam === "string") {
    return notAvailable(raw.seam);
  }
  if (raw.failure) {
    return {
      available: false,
      reason: `the frames did not render: ${raw.failure}`,
      framesDriven: raw.frames ?? 0,
    };
  }
  const summary = summarizeEncoderCalls(raw.snapshot);
  const counted = summary.perFrame.reduce(
    (total, row) =>
      total + sum(ENCODER_KINDS.map((kind) => sum(Object.values(row[kind])))),
    0,
  );
  if (counted === 0) {
    return notAvailable(
      `WebGPU encoder calls (none in the ${summary.frameCount} frame(s) of the window after ${raw.frames} rendered: a WebGL page, or a page that encoded nothing)`,
    );
  }
  return {
    available: true,
    framesDriven: raw.frames,
    observes:
      "calls issued on GPURenderPassEncoder, GPUComputePassEncoder and GPURenderBundleEncoder, counted at the prototype from outside the engine; a render bundle's calls count once, in the frame it is recorded, never at replay",
    ...summary,
  };
}

/**
 * PAGE SIDE. The counter's ring as it stands, every kept frame, read without
 * a mark and without rendering a frame: the frames a frame sequence drew
 * before the readers ran are in it while fewer than `maxFrames` frames have
 * opened since.
 */
export function pageReadEncoderCallRing() {
  const api = /** @type {any} */ (globalThis).__encoderCallCounter;
  if (!api || typeof api.read !== "function") {
    return {
      seam: "the encoder call counter init script (window.__encoderCallCounter)",
    };
  }
  if (api.installed !== true) {
    return { seam: "GPURenderPassEncoder.prototype" };
  }
  return { snapshot: api.read() };
}

/**
 * PURE. The sequence window a cell asks for, or null when it asks for none:
 * the cell's `encoderCallsWindow` (`{labelPrefix}`) with the scene frame
 * numbers the page's frame sequence drew under
 * (`record.frameSequence.frameNumber`, `start` and `end`).
 *
 * @param {{cell?: object|null, record?: object|null}} [context]
 * @returns {{start: number|null, end: number|null, labelPrefix: string}|null}
 */
export function encoderCallsWindowOf({ cell = null, record = null } = {}) {
  const spec = cell?.encoderCallsWindow;
  if (spec === undefined || spec === null) {
    return null;
  }
  const numbers = record?.frameSequence?.frameNumber;
  return {
    start: Number.isInteger(numbers?.start) ? numbers.start : null,
    end: Number.isInteger(numbers?.end) ? numbers.end : null,
    labelPrefix: typeof spec.labelPrefix === "string" ? spec.labelPrefix : "",
  };
}

/**
 * PURE. The render passes of the frames a frame sequence drew, from the ring:
 * for each scene frame number `start..end`, in order, the render passes begun
 * under it and, by label, those whose label starts with `labelPrefix`. NOT
 * AVAILABLE naming the seam, the frame numbers when the sequence has none, a
 * counter without the label tally, or the frames the ring does not hold
 * (evicted, or never opened); never a zero for a frame it did not see. A frame
 * number the ring holds more than once is summed.
 *
 * @param {object|null|undefined} raw `pageReadEncoderCallRing`'s answer.
 * @param {{start: number|null, end: number|null, labelPrefix: string}} span
 * @returns {object}
 */
export function buildEncoderCallsSequenceRecord(
  raw,
  { start, end, labelPrefix },
) {
  if (!raw || typeof raw !== "object") {
    return notAvailable("pageReadEncoderCallRing returned nothing");
  }
  if (typeof raw.seam === "string") {
    return notAvailable(raw.seam);
  }
  if (!Number.isInteger(start) || !Number.isInteger(end) || end < start) {
    return notAvailable(
      `the frame sequence's scene frame numbers (start ${start}, end ${end})`,
    );
  }
  const frames = Array.isArray(raw.snapshot?.frames) ? raw.snapshot.frames : [];
  if (
    frames.length > 0 &&
    frames.every((frame) => frame?.labels === undefined)
  ) {
    return notAvailable("the counter's render-pass label tally (labels)");
  }
  const perFrame = [];
  const missing = [];
  for (let number = start; number <= end; number++) {
    const entries = frames.filter(
      (frame) => frame?.source === "frameNumber" && frame.frame === number,
    );
    if (entries.length === 0) {
      missing.push(number);
      continue;
    }
    const labels = {};
    let renderPass = 0;
    for (const entry of entries) {
      renderPass += entry.passes?.renderPass ?? 0;
      for (const [label, count] of Object.entries(entry.labels ?? {})) {
        if (label.startsWith(labelPrefix)) {
          labels[label] = (labels[label] ?? 0) + count;
        }
      }
    }
    perFrame.push({ index: number - start, frame: number, renderPass, labels });
  }
  if (missing.length > 0) {
    return {
      ...notAvailable(
        `${missing.length} of the ${end - start + 1} sequence frames (${start}..${end}) are not in the counter's ring (it holds ${frames.length}, ${raw.snapshot?.framesDropped ?? 0} dropped)`,
      ),
      missing,
    };
  }
  return {
    available: true,
    observes:
      "render passes begun under each scene frame number of the frame sequence, read from the counter's ring after the sequence; those whose descriptor label starts with labelPrefix counted by label",
    labelPrefix,
    start,
    end,
    frameCount: perFrame.length,
    perFrame,
  };
}
