/**
 * The WebGPU globe's logical counters, read per rendered frame on a landing
 * page.
 * @purpose Opt-in page reader (globe-counters) for probe-landing-cells.mjs `--readers`: an init source that installs the counter sink `globalThis.__webgpuGlobeLogicalCounters` (an empty object) before any page script, so the WebGPU globe renderer attaches it when it is constructed; the page function that renders frames after the capture and snapshots the sink at each `scene.postRender`; and the pure record builder that reports, per rendered frame, the change in tileCalls, framePrepReuses, fastPathTileHits and the effects-handle counts, the preparations they imply (tileCalls - framePrepReuses) and the quadtree's render-list length. A page without the sink, or whose sink no renderer attached, reads NOT AVAILABLE naming the seam, and a counter the page never wrote reads NOT AVAILABLE, never a zero.
 * @status ACTIVE
 *
 * THE SINK. The engine's WebGPU globe renderer reads
 * `globalThis.__webgpuGlobeLogicalCounters` once, in its constructor, and
 * adds one to `rendererInstancesAttached` when it finds an object there
 * (`packages/engine/Source/Renderer/WebGPU/WebGPUGlobeSurfaceRenderer.ts`).
 * Every count after that is `name = (name ?? 0) + 1` on the attached object,
 * so a key exists only once something was counted, and no counter is ever
 * reset: each is a lifetime count, and a per-frame value is the difference of
 * two snapshots. The init script creates the sink only when the page has
 * none, and records whether it did (`__landingGlobeCounters.createdSink`).
 *
 * THE FRAMES. The page function renders `frames` frames at the frozen clock
 * (`initializeFrame()`, `render()`, one animation frame) and copies the sink's
 * numbers at every `scene.postRender`, which the scene raises once after each
 * frame it renders. One row is one rendered frame, whoever asked for it: a
 * frame the page's own render loop drew inside the window is a row of its
 * own. Globe tile commands are built inside `Scene#render`, before
 * `postRender`, so a row holds the counts of that frame's colour pass; the
 * reader picks nothing, so no pick pass falls inside the window.
 *
 * WHAT A ROW SAYS. `tileCalls` counts the renderer's tile command calls,
 * `framePrepReuses` the calls that skipped the frame preparation because an
 * earlier call of the same loop had made it, and `fastPathTileHits` the calls
 * the cached-command fast path served (only under
 * `scene.useGlobeRenderBundles`). `preparations` is `tileCalls -
 * framePrepReuses`, the calls that prepared the frame; `tilesToRender` is the
 * length of `viewer.scene.globe._surface._tilesToRender` after the frame, a
 * count of the frame's tiles that does not come from the counters.
 *
 * WHAT IT COSTS. Nothing unless the reader is named: the landing probe adds
 * the init source only for `--readers globe-counters`
 * (`lib/landing-page-readers.mjs` `readerInitSources`). With the sink attached
 * the renderer counts (property writes, no decision changes; the reuse checks
 * take the same branches either way), and `CesiumDebug.vramBudgetReport()`
 * also counts the terrain tile buffers it reads from the sink. Read CPU
 * timings from a run without the reader.
 *
 * @module Tools/visual-regression/lib/globe-logical-counters-reader
 */

/** The reader name `--readers` accepts. */
export const GLOBE_COUNTERS_READER = "globe-counters";

/** Frames the reader renders while it counts. */
export const GLOBE_COUNTER_FRAMES = 12;

/** The global the engine's WebGPU globe renderer attaches as its counter sink. */
export const GLOBE_COUNTER_SINK = "__webgpuGlobeLogicalCounters";

/** The global the init script keeps its own state in. */
export const GLOBE_COUNTERS_INIT_MARKER = "__landingGlobeCounters";

/** The counters a row reports, per rendered frame, in this order. */
export const GLOBE_FRAME_COUNTERS = Object.freeze([
  "tileCalls",
  "framePrepReuses",
  "fastPathTileHits",
  "effectsHandlePrepares",
  "effectsHandleReuses",
]);

/**
 * PAGE SIDE (init script). Creates the counter sink as an empty object when
 * the page has none, before any page script runs, and records whether it did.
 * Self-contained.
 */
export function installGlobeCounterSink() {
  const w = /** @type {any} */ (globalThis);
  const state = w.__landingGlobeCounters || (w.__landingGlobeCounters = {});
  if (state.installed === true) {
    return;
  }
  state.installed = true;
  if (w.__webgpuGlobeLogicalCounters === undefined) {
    w.__webgpuGlobeLogicalCounters = Object.create(null);
    state.createdSink = true;
  } else {
    state.createdSink = false;
  }
}

/** The init source that installs the counter sink. */
export const GLOBE_COUNTERS_INIT_SOURCE = `(${installGlobeCounterSink.toString()})();`;

/**
 * PAGE SIDE. Renders `frames` frames and returns the sink's numbers before the
 * first and after each rendered frame (one row per `scene.postRender`), with
 * the quadtree's render-list length and the frame number of each row. A page
 * without the sink, a sink no renderer attached, or a scene without
 * `render` or `postRender` names its seam and renders nothing.
 *
 * @param {{frames: number}} arg
 */
export async function pageReadGlobeCounters({ frames }) {
  const g = /** @type {any} */ (globalThis);
  const sink = g.__webgpuGlobeLogicalCounters;
  if (!sink || typeof sink !== "object") {
    return {
      seam: "globalThis.__webgpuGlobeLogicalCounters (the counter sink the globe-counters init script installs before any page script)",
    };
  }
  const attached = sink.rendererInstancesAttached;
  if (typeof attached !== "number" || !(attached > 0)) {
    return {
      seam: "globalThis.__webgpuGlobeLogicalCounters.rendererInstancesAttached (no WebGPU globe renderer attached the sink: a WebGL page, or a tree whose renderer does not read it)",
    };
  }
  const viewer = g.viewer;
  const scene = viewer && viewer.scene;
  if (!scene || typeof scene.render !== "function") {
    return { seam: "viewer.scene.render" };
  }
  const postRender = scene.postRender;
  if (!postRender || typeof postRender.addEventListener !== "function") {
    return { seam: "viewer.scene.postRender" };
  }
  const copy = () => {
    const out = {};
    for (const key of Object.keys(sink)) {
      if (typeof sink[key] === "number") {
        out[key] = sink[key];
      }
    }
    return out;
  };
  const tilesToRender = () => {
    const surface = scene.globe && scene.globe._surface;
    const list = surface && surface._tilesToRender;
    return Array.isArray(list) ? list.length : null;
  };
  const marker = g.__landingGlobeCounters;
  const start = copy();
  const rows = [];
  const listener = () => {
    const frameState = scene.frameState;
    rows.push({
      frameNumber:
        frameState && typeof frameState.frameNumber === "number"
          ? frameState.frameNumber
          : null,
      tilesToRender: tilesToRender(),
      counters: copy(),
    });
  };
  const remove = postRender.addEventListener(listener);
  let driven = 0;
  let failure = null;
  try {
    for (let i = 0; i < frames; i++) {
      scene.initializeFrame();
      scene.render(viewer.clock.currentTime);
      await new Promise((resolve) => requestAnimationFrame(resolve));
      driven++;
    }
  } catch (error) {
    failure = String(error && error.message ? error.message : error);
  } finally {
    if (typeof remove === "function") {
      remove();
    } else if (typeof postRender.removeEventListener === "function") {
      postRender.removeEventListener(listener);
    }
  }
  return {
    frames: driven,
    failure,
    attached,
    createdSink:
      marker && typeof marker.createdSink === "boolean"
        ? marker.createdSink
        : null,
    start,
    rows,
  };
}

function notAvailable(seam) {
  return { available: false, reason: `NOT AVAILABLE: ${seam}` };
}

function statsOf(values) {
  if (values.length === 0) {
    return { min: null, max: null, total: 0 };
  }
  return {
    min: Math.min(...values),
    max: Math.max(...values),
    total: values.reduce((sum, value) => sum + value, 0),
  };
}

const UNWRITTEN_REASON =
  "the renderer creates the key at its first count, so no count was made on this page or the tree does not count it";

/**
 * The globe-counters record from the page's raw answer: NOT AVAILABLE naming
 * the seam a page lacks; the render failure when the frames did not render;
 * NOT AVAILABLE when no frame was rendered in the window; else one row per
 * rendered frame with the change of each counter in
 * {@link GLOBE_FRAME_COUNTERS} over that frame, `preparations`
 * (`tileCalls - framePrepReuses`) and `tilesToRender`, plus each counter's
 * per-frame list and its minimum, maximum and total. A counter the sink does
 * not hold at the end of the window was never written on the page: its entry
 * reads NOT AVAILABLE and its row values are null, never a zero. A counter
 * the sink holds is a number in every row (0 in a frame that did not count
 * it, including frames before its first count). Pure.
 *
 * @param {object|null|undefined} raw `pageReadGlobeCounters`'s answer.
 * @returns {object}
 */
export function buildGlobeCountersRecord(raw) {
  if (!raw || typeof raw !== "object") {
    return notAvailable("pageReadGlobeCounters returned nothing");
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
  const rows = Array.isArray(raw.rows) ? raw.rows : [];
  if (rows.length === 0) {
    return notAvailable(
      `a rendered frame (viewer.scene.postRender was not raised in the ${raw.frames ?? 0} frame(s) driven)`,
    );
  }
  const start = raw.start && typeof raw.start === "object" ? raw.start : {};
  const end = rows[rows.length - 1].counters ?? {};
  const written = new Set(
    GLOBE_FRAME_COUNTERS.filter((name) => typeof end[name] === "number"),
  );
  const perFrame = [];
  let previous = start;
  for (const row of rows) {
    const current = row.counters ?? {};
    const out = {
      frameNumber: row.frameNumber ?? null,
      tilesToRender:
        typeof row.tilesToRender === "number" ? row.tilesToRender : null,
    };
    for (const name of GLOBE_FRAME_COUNTERS) {
      out[name] = written.has(name)
        ? (current[name] ?? 0) - (previous[name] ?? 0)
        : null;
    }
    out.preparations =
      written.has("tileCalls") && written.has("framePrepReuses")
        ? out.tileCalls - out.framePrepReuses
        : null;
    perFrame.push(out);
    previous = current;
  }
  const counters = {};
  for (const name of GLOBE_FRAME_COUNTERS) {
    if (!written.has(name)) {
      counters[name] = {
        ...notAvailable(
          `globalThis.__webgpuGlobeLogicalCounters.${name} was never written on this page (${UNWRITTEN_REASON})`,
        ),
        written: false,
      };
      continue;
    }
    const values = perFrame.map((row) => row[name]);
    counters[name] = {
      available: true,
      written: true,
      lifetimeAtStart: typeof start[name] === "number" ? start[name] : 0,
      lifetimeAtEnd: end[name],
      perFrame: values,
      ...statsOf(values),
    };
  }
  counters.preparations =
    written.has("tileCalls") && written.has("framePrepReuses")
      ? {
          available: true,
          derived: "tileCalls - framePrepReuses",
          perFrame: perFrame.map((row) => row.preparations),
          ...statsOf(perFrame.map((row) => row.preparations)),
        }
      : notAvailable(
          "preparations (tileCalls - framePrepReuses) needs both counters written on this page",
        );
  return {
    available: true,
    framesDriven: raw.frames,
    framesRendered: perFrame.length,
    rendererInstancesAttached: raw.attached,
    sinkCreatedByReader:
      typeof raw.createdSink === "boolean" ? raw.createdSink : null,
    observes:
      "per rendered frame (rows split at viewer.scene.postRender), the change in each lifetime counter of the sink the WebGPU globe renderer attached at construction; preparations = tileCalls - framePrepReuses; tilesToRender is the quadtree's render-list length after the frame, counted outside the counters",
    perFrame,
    counters,
    lifetime: { ...end },
  };
}
