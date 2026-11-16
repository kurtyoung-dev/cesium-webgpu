/**
 * The frame-sequence cells of the water proof: the five Edge legs that watch
 * every frame of the lidded FFT page across a change (the terrain debug views;
 * an opaque globe across the compile windows; a translucent globe across a
 * flip, with an opaque and with a translucent back face; the tile provider's
 * and the scene's wireframe overlays across a flip), each over open water and
 * over the 40 m seabed column, WebGPU only.
 * @purpose Cell-table piece for probe-landing-cells.mjs: WATER_SEQUENCE_CELLS (spread into LANDING_CELLS by lib/landing-cell-table.mjs, and judged by lib/landing-water-proof-verdicts.mjs beside WATER_PROOF_CELLS), five `frame-sequence` cells on the rig `water-proof-seq-column-seabed`, each page a `frameSequence` step dial (lib/frame-sequence-steps.mjs) with the stage and change dials of lib/frame-sequence-dials.mjs, and each cell's `frame-sequence` proof (lib/landing-water-proof-sequence.mjs): which page is a sequence over open water or over the column, its globe-hidden, kept and lidded reference pages, the order rule of the leg, the column's region and limit (E-FFT-column's), and the pattern limit; all pure data.
 * @status ACTIVE
 *
 * THE PAGE. The rig is the E-FFT-column seabed (a flat synthetic seabed at
 * -20 m, datum ELLIPSOID, the global water mask, the enhanced ocean and the FFT
 * ocean on, tide off, the wave epoch pinned, the clock frozen) with one settle
 * frame, so a cell that does not wait for pending pipelines starts its
 * sequence inside the compile window. Every page sets `globeShowWaterEffect`.
 * The COLUMN pose is the rig's own camera (40 m, pitched down 0.6 rad: the
 * whole frame lies inside the FFT core over the 20 m column); the OPEN-WATER
 * pose lays the ellipsoid terrain and a nadir camera at 600 m (the globe's own
 * sea at h = 0 under the FFT core, where the D2 pattern shows when the globe's
 * sea is taken for a seabed).
 *
 * SETTLED. A frame is settled once the pipelines have read 0 pending for the
 * water path's settle time since the latest change (lib/water-settle.mjs, wall
 * clock); "resolved" in a change's `at` is that moment. The frames before it
 * are the window, captured and checked for the D2 pattern, never classified.
 *
 * REFERENCE PAGES. Each reference is a frame sequence that captures only the
 * frame it stops on (`captureFrom: "last"`, settled and three frames more),
 * then the direct check (`stability`: a second capture 500 ms later must
 * repeat it within the measured band, or the reference reads NOT RUN
 * `reference-not-settled`): `iso-*` hides the globe (the ocean over open water with no
 * globe: E-FFT-nadir-globe's `iso-lid`; on the column, the open-water body, the
 * KEPT reference); `lid-*` is the production page settled at the column (the
 * LIDDED reference: the seabed). A pair of kept and lidded references that do
 * not differ by more than the limit makes the column's rule NOT RUN.
 *
 * THE LEGS (the engine lane's ROUND4G_EREDLUIN.md section 7).
 * - E-SEQ-F1: each terrain debug view turned on after the pipelines resolved
 *   and off after they resolved again, log depth on and off, an opaque globe:
 *   every frame with the view on kept (strict: the column shows the body), the
 *   first frame after the view off lidded; the same with the translucent globe
 *   (front face 0.5, back face 1 and 0.5) and the view on: every frame kept.
 *   The column pages (log, tl-b1, tl-b0.5) and the land controls run once
 *   more as `*-nopi` on a device requested without `primitive-index`
 *   (`deviceWithoutFeatures`, lib/device-features-dial.mjs): triangulation
 *   is refused there, LOD and normals draw.
 *   Which path a page is on is decided by its land control (`land-*`: no
 *   water, the view off then on): a view that draws gives the leg as written;
 *   one that does not leaves production frames, judged lidded (the
 *   translucent back face 0.5 cannot be classified: NOT RUN), and the "kept"
 *   verdict reads NOT RUN `debug-view-not-drawn`, the named console line
 *   `debug-module-refused` the reason.
 * - E-SEQ-E3: an opaque globe across a cold start (the sequence starts while
 *   the stage's first pipelines compile), a runtime flip of
 *   `enableEnhancedOcean` (kept before the change: asserted) and a new key (the
 *   log depth switched off; lidded before it, then the window): kept, then
 *   lidded, never kept again, the last frame lidded, no frame lidded while
 *   pipelines were pending; the window's frames and milliseconds are readings,
 *   and so is the cold page's head (the frames and milliseconds before its
 *   first captured frame, from `record.startup`).
 * - E-SEQ-F2: a translucent globe (front face 0.5, back face 1) across a flip of
 *   the enhanced ocean: kept then lidded as above; over open water the ocean
 *   equals the globe-hidden frame in every settled frame.
 * - E-SEQ-F2-back: the same with the back face 0.5: not classified (its
 *   back-face pre-pass culls front faces); no D2 pattern in any frame, and the
 *   ocean over open water equals the globe-hidden frame in every settled frame.
 * - E-SEQ-OVERLAY: each wireframe overlay (the tile provider's,
 *   `globeTileWireframe`; the scene's own, `debugShowGlobeWireframe`) with the
 *   enhanced ocean off, then flipped on once settled, log depth on and off, and
 *   the overlay with the enhanced ocean on from page load, each with a land
 *   control (`land-<overlay>-<log>`: no water, the overlay switched on) that
 *   must show the overlay drawing (else NOT RUN `overlay-not-drawn`); the load
 *   pages record their head. The leg asserts that
 *   the ocean over open water equals the globe-hidden frame in every frame and
 *   both log modes, line pixels included: `seq-ocean-line-free` fails on any
 *   line pixel (a thin difference from the globe-hidden frame: the globe's
 *   geometry drawn through the water), `seq-ocean` on the water between them,
 *   and no D2 pattern in any frame (the census taken with the line pixels
 *   replaced by the globe-hidden frame's). The line census is kept per frame as
 *   data. The column cannot classify this leg.
 * Every leg checks the D2 pattern in every frame of every sequence page.
 *
 * THRESHOLDS. The column's region and limit are E-FFT-column's (`readingRoi`,
 * `maxMeanAbsDelta` 2); the ocean's limit is the same 2; the pattern limit
 * (`maxExtraLinePx`) and the overlay's line test (`tolerance`, `maxLinePx` 0)
 * were not measured on a page of the repaired engine: every proof is
 * `provisional: true` until the Edge job measures them and the seat registers
 * the bands.
 *
 * @module Tools/visual-regression/lib/landing-water-sequence-cells
 */

import sequenceRig from "../rigs/water-proof-seq-column-seabed.mjs";
import { DEBUG_REFUSAL_LINE } from "./landing-water-proof-sequence.mjs";

/** The rig every frame-sequence cell stages. */
export const SEQUENCE_RIG = "water-proof-seq-column-seabed";

/** The frames the probe settles the rig for before a step (its readiness): the cold page's head counts them. */
const RIG_SETTLE_FRAMES = sequenceRig.readiness.frames;

/** E-FFT-column's round-2 region and limit (lib/landing-water-proof-cells.mjs). */
export const COLUMN_READING = Object.freeze({
  roi: Object.freeze({ x0: 440, y0: 400, x1: 840, y1: 680 }),
  maxMeanAbsDelta: 2,
});

/** The census settings (E-FFT-lid's) and the provisional pattern limit. */
export const SEQUENCE_PATTERN = Object.freeze({
  roi: null,
  radius: 2,
  threshold: 6,
  minComponentPx: 1,
  maxExtraLinePx: 500,
});

/** The overlay's line test against the globe-hidden frame: no line pixel over open water (provisional). */
export const OVERLAY_LINES = Object.freeze({
  tolerance: 8,
  maxLinePx: 0,
});

/** A page whose device is requested without primitive-index (lib/device-features-dial.mjs). */
const WITHOUT_PRIMITIVE_INDEX = Object.freeze({
  deviceWithoutFeatures: Object.freeze(["primitive-index"]),
});

/** The two wireframe overlays: the tile provider's and the scene's own. */
const OVERLAYS = Object.freeze({
  tile: Object.freeze({ globeTileWireframe: true }),
  scene: Object.freeze({ debugShowGlobeWireframe: true }),
});

/** The poses: the rig's own camera over the column, and nadir 600 m over open water. */
const POSES = Object.freeze({
  column: Object.freeze({}),
  water: Object.freeze({
    terrain: "ellipsoid",
    camera: Object.freeze({ height: 600, pitch: -Math.PI / 2 }),
  }),
});

const LOG = Object.freeze({
  log: Object.freeze({}),
  nolog: Object.freeze({ logarithmicDepthBuffer: false }),
});

const BASE_DIALS = Object.freeze({ globeShowWaterEffect: true });

/** A sequence with the shared bounds. */
function sequence(changes, extra = {}) {
  return Object.freeze({
    warmupFrames: 2,
    changes: Object.freeze(changes.map((change) => Object.freeze(change))),
    afterResolvedFrames: 3,
    maxFrames: 150,
    settleReads: 2,
    ...extra,
  });
}

/**
 * A reference page: the water path settled (lib/water-settle.mjs), only the
 * last frame captured, then the direct check (the rig pins the wave epoch and
 * the clock): a second capture 500 ms later must repeat it.
 */
const REFERENCE = Object.freeze({
  afterResolvedFrames: 3,
  maxFrames: 600,
  settleReads: 2,
  captureFrom: "last",
  stability: true,
});

/** One page: a pose, the shared dials, the page's own dials, its sequence. */
function page(pose, dials, frameSequence) {
  const { camera, ...poseDials } = POSES[pose];
  return Object.freeze({
    ...BASE_DIALS,
    ...poseDials,
    ...dials,
    ...(camera === undefined ? {} : { camera }),
    frameSequence,
  });
}

/** The globe-hidden and lidded reference pages of a log-depth setting. */
function referencePages(logs, { lidded = true, extra = {} } = {}) {
  const pages = {};
  for (const log of logs) {
    pages[`iso-${log}-water`] = page(
      "water",
      { ...LOG[log], globeShow: false },
      REFERENCE,
    );
    pages[`iso-${log}-column`] = page(
      "column",
      { ...LOG[log], globeShow: false },
      REFERENCE,
    );
    if (lidded) {
      pages[`lid-${log}-column`] = page(
        "column",
        { ...LOG[log], ...extra },
        REFERENCE,
      );
    }
  }
  return pages;
}

const DEBUG_VIEWS = Object.freeze({
  tri: "debugShowTriangulation",
  lod: "debugShowTerrainLOD",
  nrm: "debugShowTerrainNormals",
});

const TRANSLUCENT = (backFaceAlpha) =>
  Object.freeze({
    globeTranslucency: Object.freeze({
      enabled: true,
      frontFaceAlpha: 0.5,
      backFaceAlpha,
    }),
  });

const BACK_FACES = Object.freeze({ b1: 1, "b0.5": 0.5 });

/** E-SEQ-F1: the debug views, opaque (log on and off) and translucent. */
function f1Cell() {
  const variants = {
    ...referencePages(["log", "nolog"]),
    // The translucent globe's own lidded reference (back face 1), as E-SEQ-F2's.
    "lid-tl-b1-column": page(
      "column",
      { ...LOG.log, ...TRANSLUCENT(1) },
      REFERENCE,
    ),
  };
  const sequences = [];
  // The land controls: no water, the view off then on (settled both sides).
  for (const [view, dial] of Object.entries(DEBUG_VIEWS)) {
    variants[`land-${view}`] = page(
      "column",
      { globalWaterMask: false, waterOceanEnabled: false },
      sequence(
        [{ label: "view-on", at: "resolved", dials: { [dial]: true } }],
        { warmupFrames: 0, afterResolvedFrames: 2 },
      ),
    );
  }
  const viewChanges = (dial) => [
    { label: "view-on", at: "resolved", dials: { [dial]: true } },
    { label: "view-off", at: "resolved", dials: { [dial]: false } },
  ];
  for (const [view, dial] of Object.entries(DEBUG_VIEWS)) {
    for (const log of Object.keys(LOG)) {
      for (const pose of ["water", "column"]) {
        const name = `${view}-${log}-${pose}`;
        variants[name] = page(pose, LOG[log], sequence(viewChanges(dial)));
        sequences.push(
          pose === "water"
            ? { page: name, pose: "open-water", isoPage: `iso-${log}-water` }
            : {
                page: name,
                pose: "column",
                keptPage: `iso-${log}-column`,
                liddedPage: `lid-${log}-column`,
                debugView: { landPage: `land-${view}` },
                phases: [
                  {
                    after: "view-on",
                    until: "view-off",
                    expect: "kept",
                    strict: true,
                  },
                  { after: "view-off", until: null, expect: "first-lidded" },
                ],
              },
        );
      }
    }
    for (const [back, alpha] of Object.entries(BACK_FACES)) {
      for (const pose of ["water", "column"]) {
        const name = `${view}-tl-${back}-${pose}`;
        variants[name] = page(
          pose,
          TRANSLUCENT(alpha),
          sequence(viewChanges(dial)),
        );
        sequences.push(
          pose === "water"
            ? { page: name, pose: "open-water", isoPage: "iso-log-water" }
            : {
                page: name,
                pose: "column",
                keptPage: "iso-log-column",
                liddedPage:
                  back === "b1" ? "lid-tl-b1-column" : "lid-log-column",
                debugView: { landPage: `land-${view}` },
                ...(back === "b1" ? {} : { productionClassified: false }),
                phases: [
                  {
                    after: "view-on",
                    until: "view-off",
                    expect: "kept",
                    strict: true,
                  },
                ],
              },
        );
      }
    }
  }
  // The land controls and the column pages once more on a device requested
  // without primitive-index: triangulation is refused there (production
  // draws, a translucent globe stays translucent), LOD and normals still draw.
  for (const view of Object.keys(DEBUG_VIEWS)) {
    variants[`land-${view}-nopi`] = {
      ...variants[`land-${view}`],
      ...WITHOUT_PRIMITIVE_INDEX,
    };
    for (const name of [
      `${view}-log-column`,
      `${view}-tl-b1-column`,
      `${view}-tl-b0.5-column`,
    ]) {
      variants[`${name}-nopi`] = {
        ...variants[name],
        ...WITHOUT_PRIMITIVE_INDEX,
      };
      sequences.push({
        ...sequences.find((seq) => seq.page === name),
        page: `${name}-nopi`,
        debugView: { landPage: `land-${view}-nopi` },
      });
    }
  }
  return { variants, sequences };
}

/** E-SEQ-E3: the cold start, the enhanced-ocean flip and a new key. */
function e3Cell() {
  const variants = { ...referencePages(["log", "nolog"]) };
  const sequences = [];
  const windows = {
    cold: { dials: {}, changes: [], refs: "log" },
    flip: {
      dials: { enableEnhancedOcean: false },
      changes: [
        {
          label: "enhanced-on",
          at: "resolved",
          dials: { enableEnhancedOcean: true },
        },
      ],
      refs: "log",
    },
    key: {
      dials: {},
      changes: [
        {
          label: "log-off",
          at: "resolved",
          dials: { logarithmicDepthBuffer: false },
        },
      ],
      refs: "nolog",
    },
  };
  for (const [name, window] of Object.entries(windows)) {
    for (const pose of ["water", "column"]) {
      const pageName = `${name}-${pose}`;
      variants[pageName] = page(
        pose,
        window.dials,
        sequence(window.changes, {
          warmupFrames: 0,
          afterResolvedFrames: 5,
          maxFrames: 180,
        }),
      );
      const after = window.changes[0]?.label ?? null;
      sequences.push(
        pose === "water"
          ? {
              page: pageName,
              pose: "open-water",
              isoPage: `iso-${window.refs}-water`,
              oceanScope: "settled",
            }
          : {
              page: pageName,
              pose: "column",
              keptPage: `iso-${window.refs}-column`,
              liddedPage: `lid-${window.refs}-column`,
              // The flip reads kept before its change (asserted, B2); the key
              // page is lidded before its change, then the window, then lidded.
              phases:
                name === "key"
                  ? [
                      { after: null, until: after, expect: "lidded" },
                      { after, until: null, expect: "window-then-lidded" },
                    ]
                  : [{ after, until: null, expect: "kept-then-lidded" }],
              ...(name === "cold"
                ? { head: true, headSettleFrames: RIG_SETTLE_FRAMES }
                : {}),
            },
      );
    }
  }
  return { variants, sequences };
}

/** E-SEQ-F2 and E-SEQ-F2-back: a translucent globe across the flip. */
function f2Cell(backFaceAlpha) {
  const translucent = TRANSLUCENT(backFaceAlpha);
  const classify = backFaceAlpha === 1;
  const variants = {
    ...referencePages(["log"], { lidded: classify, extra: translucent }),
  };
  const flip = sequence([
    {
      label: "enhanced-on",
      at: "resolved",
      dials: { enableEnhancedOcean: true },
    },
  ]);
  for (const pose of ["water", "column"]) {
    variants[`flip-${pose}`] = page(
      pose,
      { ...translucent, enableEnhancedOcean: false },
      flip,
    );
  }
  const sequences = [
    {
      page: "flip-water",
      pose: "open-water",
      isoPage: "iso-log-water",
      oceanScope: "settled",
    },
    classify
      ? {
          page: "flip-column",
          pose: "column",
          keptPage: "iso-log-column",
          liddedPage: "lid-log-column",
          phases: [
            { after: "enhanced-on", until: null, expect: "kept-then-lidded" },
          ],
        }
      : { page: "flip-column", pose: "column", isoPage: "iso-log-column" },
  ];
  return { variants, sequences };
}

/**
 * E-SEQ-OVERLAY: each wireframe overlay across the flip (made once the classic
 * overlay's page has settled), and on from page load. No line pixel may lie
 * over open water; the census of lines is kept as data.
 */
function overlayCell() {
  const variants = { ...referencePages(["log", "nolog"], { lidded: false }) };
  // The overlay pages are over open water only; the column references are not read.
  for (const log of Object.keys(LOG)) {
    delete variants[`iso-${log}-column`];
  }
  const sequences = [];
  for (const [overlay, dials] of Object.entries(OVERLAYS)) {
    // The tile provider's pages keep their names; the scene's are prefixed.
    const prefix = overlay === "tile" ? "" : `${overlay}-`;
    for (const log of Object.keys(LOG)) {
      // The drawn control: no water, the overlay switched on once settled.
      const landPage = `land-${overlay}-${log}`;
      variants[landPage] = page(
        "water",
        { ...LOG[log], globalWaterMask: false, waterOceanEnabled: false },
        sequence([{ label: "overlay-on", at: "resolved", dials }], {
          warmupFrames: 0,
          afterResolvedFrames: 2,
        }),
      );
      variants[`${prefix}load-${log}-water`] = page(
        "water",
        { ...LOG[log], ...dials },
        sequence([], {
          warmupFrames: 0,
          afterResolvedFrames: 12,
          maxFrames: 180,
        }),
      );
      variants[`${prefix}flip-${log}-water`] = page(
        "water",
        { ...LOG[log], ...dials, enableEnhancedOcean: false },
        sequence(
          [
            {
              label: "enhanced-on",
              at: "resolved",
              dials: { enableEnhancedOcean: true },
            },
          ],
          { afterResolvedFrames: 12, maxFrames: 240 },
        ),
      );
      for (const name of [
        `${prefix}flip-${log}-water`,
        `${prefix}load-${log}-water`,
      ]) {
        sequences.push({
          page: name,
          pose: "open-water",
          isoPage: `iso-${log}-water`,
          overlay,
          overlayControl: { landPage },
          lines: { ...OVERLAY_LINES },
          logDepth: log === "log",
          // The leg judges the ocean in every frame, the window's included.
          oceanScope: "every-frame",
          // A load page records its head as E3's cold page does.
          ...(name.includes("load-")
            ? { head: true, headSettleFrames: RIG_SETTLE_FRAMES }
            : {}),
        });
      }
    }
  }
  return { variants, sequences };
}

/** Deep-freeze plain data. */
function freeze(value) {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const item of Object.values(value)) {
      freeze(item);
    }
    Object.freeze(value);
  }
  return value;
}

/** A cell row from its variants and sequences. */
function cell({ variants, sequences }, { waitPipelines, consoleLines }) {
  return freeze({
    rig: SEQUENCE_RIG,
    kind: "frame-sequence",
    waitPipelines,
    ...(consoleLines === undefined ? {} : { consoleLines }),
    variants,
    proof: {
      kind: "frame-sequence",
      sequences,
      column: { ...COLUMN_READING },
      openWater: { roi: null, maxMeanAbsDelta: COLUMN_READING.maxMeanAbsDelta },
      pattern: { ...SEQUENCE_PATTERN },
      provisional: true,
    },
  });
}

export const WATER_SEQUENCE_CELLS = Object.freeze({
  "E-SEQ-F1": cell(f1Cell(), {
    waitPipelines: true,
    consoleLines: [{ ...DEBUG_REFUSAL_LINE }],
  }),
  "E-SEQ-E3": cell(e3Cell(), { waitPipelines: false }),
  "E-SEQ-F2": cell(f2Cell(1), { waitPipelines: true }),
  "E-SEQ-F2-back": cell(f2Cell(0.5), { waitPipelines: true }),
  "E-SEQ-OVERLAY": cell(overlayCell(), { waitPipelines: false }),
});
