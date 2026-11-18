/**
 * The TAA cells of the landing probe: green bars over the sky box, TAA off
 * twice and on at three start phases, a still phase and then a constant camera
 * motion per frame, every frame captured and scored in Node against the
 * TAA-off frames of the same poses.
 * @purpose Cell-table piece for probe-landing-cells.mjs: TAA_CELLS (spread into LANDING_CELLS by lib/landing-cell-table.mjs, judged by lib/landing-taa-verdicts.mjs): E-TAA-yaw (a constant yaw and its opposite, each a set of a TAA-off reference, a TAA-off floor and the engine's resolve at start frames 603, 609 and 615), E-TAA-pan (a constant translation, measured and NOT RUN while NEW-GA-P0-173 is open) and E-TAA-control on rig `taa-sky-bars-control` (a flat quad beside each bar drawn with TAA off, whose M1 the cell computes from the rig's geometry, and the blend-weight dial's response at 0.1, 0.03 and 1 at the three phases); each page a `frameSequence` dial with its scene frame number pinned (lib/frame-number-pin.mjs) and its camera step per frame (lib/camera-motion-steps.mjs); the `taa` block the verdicts read (sets, pages, phases, the scores' minimum effect sizes and directions) and the control's criteria, every threshold registered from the calibration run at 600, 606 and 612 before the judging run; pure data and arithmetic.
 * @status ACTIVE
 *
 * A SET. One motion's pages: `referencePage` (TAA off, the poses every score
 * is read against), `floorPage` (TAA off again: every score is also read on it
 * against the reference, the floor of two TAA-off runs of the same poses) and
 * the scored pages, each with its `kind` (`on`, `bw-0.1`, `quad`, ...) and its
 * start `phase`. A TAA-off frame does not depend on the frame number, so one
 * reference serves every phase.
 *
 * THE PHASES. The TAA jitter is interleaved gradient noise of the scene frame
 * number, which on consecutive numbers is a ramp of about 0.056 px a frame on
 * each axis wrapping every 17.8 frames or so: the resolve's edges swing with
 * it. Every TAA-on page runs at {@link TAA_START_PHASES} (6 frames, about a
 * third of the ramp, apart), so a score reads at three points of the ramp. Two
 * builds at one start frame number see the same jitter, so a base comparison
 * pairs them phase by phase and the ramp's swing cancels from the difference.
 * {@link TAA_CALIBRATION_PHASES} are the phases of the calibration run every
 * threshold below was registered from; the judging run uses phases never scored.
 *
 * THE SEQUENCE. Every page renders until its first frame draws under its start
 * frame number, then {@link TAA_STILL_FRAMES} frames at the rig's camera (two
 * periods of the ramp: M2 over them; M3 and the still displacement on each,
 * reported as their mean, minimum and maximum) and {@link TAA_MOTION_FRAMES}
 * frames each one camera step further (M1, the displacement score and M4 from
 * motion step {@link TAA_SCORED_FROM_STEP} on). Every frame is captured; the
 * page's capture carries every frame's sha256 and path (`digest`).
 *
 * THE MOTIONS. A yaw of {@link TAA_YAW_RADIANS_PER_FRAME} rad per frame (about
 * 3.3 px per frame at the centre of the 960 px frame) is a pure rotation, and
 * its opposite moves the bars the other way: a lag trails the motion in both,
 * an offset fixed on the screen does not. A translation of
 * {@link TAA_TRANSLATE_METRES_PER_FRAME} m east per frame moves the bars 40 km
 * away about as far on screen over a sky at infinity: the parallax the resolve
 * unprojects through a perspective inverse while log depth is on
 * (NEW-GA-P0-173), so its scores are measured and its verdict NOT RUN.
 *
 * THE CONTROLS (registered before the judging run; see {@link TAA_CONTROL_CRITERIA}).
 * - The flat quads: page `quad`, TAA off, the rig's bars and beside each an
 *   opaque, unlit quad of the bars' green ({@link TAA_FLAT_QUADS}), between
 *   3.4 and 6.9 px past the bar's trailing edge at every scored heading:
 *   inside M1's window, outside the displacement window. With MSAA 1 a pixel
 *   is the quad's exactly when its centre is inside it and the bar raster is
 *   the reference's, so M1's net growth is the quads' mean screen width, which
 *   the cell computes from the rig's geometry and each scored frame's yaw
 *   ({@link TAA_QUAD_EXPECTED}); lead and both displacements are 0 by
 *   construction. It proves the bookkeeping on real frames against geometry;
 *   it does not prove that M1 reads a ghost the resolve makes (partial,
 *   blurred: the synthetic cases carry that).
 * - The dial response: over the motion's scored frames, the mean absolute
 *   luma difference in the bars' edge region between the TAA-on frames at a
 *   blend weight and the frames at weight 1 (the history off), per phase. It
 *   shows that the blend-weight dial reaches the resolve: at 0.1 and at 0.03
 *   the frames differ from the history-off frames by at least
 *   `dial.differsMin`, and at 0.03 by at least as much as at 0.1. A resolve
 *   that ignores the weight, or rejects its history on every frame, reads 0
 *   and turns it red; so does one whose output moves less from the
 *   history-off frame as the history's weight grows. It says nothing of the
 *   resolve's quality.
 *
 * @module Tools/visual-regression/lib/landing-taa-cells
 */

import controlRig from "../rigs/taa-sky-bars-control.mjs";
import { TAA_NEGATIVE_CONTROL_RIG } from "./taa-dials.mjs";
import { expectedQuadGrowth } from "./taa-quad-geometry.mjs";

/** The rig the yaw and pan cells stage. */
export const TAA_RIG = "taa-sky-bars";

/** The control's own rig, the one rig the negative-control dial may run on. */
export const TAA_CONTROL_RIG = TAA_NEGATIVE_CONTROL_RIG;

/** The start frame numbers of every TAA-on page; a TAA-off page starts at the first. */
export const TAA_START_PHASES = Object.freeze([603, 609, 615]);

/**
 * The start phases of the calibration run (a threshold-null run: it informed
 * the registrations below and certifies nothing).
 */
export const TAA_CALIBRATION_PHASES = Object.freeze([600, 606, 612]);

/** Frames at the rig's camera before the motion: two periods of the jitter ramp (17.8 frames). */
export const TAA_STILL_FRAMES = 36;

/** Frames of the motion. */
export const TAA_MOTION_FRAMES = 64;

/** The first motion step M1, the displacement score and M4 read. */
export const TAA_SCORED_FROM_STEP = 24;

/** The yaw per frame, in radians (the opposite yaw is its negative). */
export const TAA_YAW_RADIANS_PER_FRAME = 0.004;

/** The translation per frame, in metres along the origin's east. */
export const TAA_TRANSLATE_METRES_PER_FRAME = Object.freeze({ east: 160 });

/** The open row that keeps the translation from being judged. */
export const TAA_TRANSLATION_ROW = "NEW-GA-P0-173";

/**
 * The scores a base-report comparison judges, each with its minimum effect
 * size (`floor`, in the score's unit) and the direction that is better
 * (`lower`, or `nearZero`: a signed score compared by its magnitude). Per
 * term the comparison pairs tip and base phase by phase: `better` or `worse`
 * when the paired differences have one sign at every phase and their mean
 * magnitude is at least the floor, `within` under the floor, `mixed` over it
 * with signs that disagree. So each term's smallest `better` change is the
 * floor taken off at every phase, its smallest `worse` the floor added at
 * every phase. Each comment line: the calibration run's numbers (forward yaw,
 * phases 600 / 606 / 612; the history off in brackets), then the effect the
 * term is for, which the floor stays below.
 */
export const TAA_SCORE_TERMS = Object.freeze({
  // M1 net 0.132 / 0.094 / 0.091 px, reverse 0.046 / 0.098 / 0.093 (0.001): the ghost mass, 0.02 px a sixth of the least.
  "m1.growth": Object.freeze({ floor: 0.02, better: "lower" }),
  // |leading shift| 0.33 / 0.47 / 0.43 px, reverse 0.59 / 0.45 / 0.51 (0.03): the lag, 0.05 px a sixth of the least.
  "displacement.lead": Object.freeze({ floor: 0.05, better: "nearZero" }),
  // |trailing shift| 0.46 / 0.57 / 0.52 px, reverse 0.63 / 0.55 / 0.60 (0.03): the lag, 0.05 px.
  "displacement.trail": Object.freeze({ floor: 0.05, better: "nearZero" }),
  // per-frame edge shift range 1.75 / 1.68 / 1.74 px (0.97): the jitter carried into the motion, 0.1 px.
  "displacement.swing": Object.freeze({ floor: 0.1, better: "lower" }),
  // still edge shift range over 8 frames 1.32 / 1.88 / 0.39 px (0.41 / 0.95 / 0.41): the drift with the jitter, 0.1 px.
  "displacement.still.swing": Object.freeze({ floor: 0.1, better: "lower" }),
  // still luma std over 8 frames 0.65 / 0.97 / 0.28 (0.21 / 0.59 / 0.24): frame-to-frame flicker, 0.05 levels.
  "m2.meanStd": Object.freeze({ floor: 0.05, better: "lower" }),
  // edge luma std 16.4 / 24.1 / 6.6 (5.0 / 14.1 / 5.3): edge flicker, 0.5 levels.
  "m2.edgeStd": Object.freeze({ floor: 0.5, better: "lower" }),
  // rise over TAA-off 2.04 / 2.13 / 1.18 px on one frame (0.68 / 0.63 / 0.13): the history's blur, 0.05 px (phase noise 0.04 cancels paired).
  "m3.delta": Object.freeze({ floor: 0.05, better: "lower" }),
  // sky residual 0.121 / 0.121 / 0.120 levels (0.016 / 0.014 / 0.016): the sky the history drags, 0.01 levels.
  "m4.mean": Object.freeze({ floor: 0.01, better: "lower" }),
});

/** The control's criteria (see the module header). */
export const TAA_CONTROL_CRITERIA = Object.freeze({
  quad: Object.freeze({
    // Each frame's count is within 1 px of the quad's width and 41 frames x 6 quads at irregular sub-pixel places average it (the mean's std about 0.03 px).
    tolerance: 0.1,
    // Lead and both displacements are exact zeros by construction (one bar raster on both pages); this only absorbs float summation.
    zeroTolerance: 0.001,
  }),
  dial: Object.freeze({
    // One 8-bit luma step: a mean edge difference under it is rounding (the calibration run read 21.1-22.4 at 0.1, 23.4-24.8 at 0.03).
    differsMin: 1,
  }),
});

/**
 * Each bar's flat quad, as the west and east longitudes of a quad on the
 * bar's parallel from 1 km to 19 km (the bar spans 2 km to 18 km, so every row
 * of the bar has its quad). Solved with lib/taa-quad-geometry.mjs so that at
 * every scored heading (motion steps 24 to 64 of the forward yaw) the quad's
 * near column stays at least 3.4 px and its far column at most 6.9 px past
 * the bar's trailing edge (its centre + 5 px): on the calibration frames a
 * bar's mask run ends between 0.36 px before and 0.64 px after that edge, so
 * the quad's first pixel is at least 3 px past the run (outside the
 * displacement window) and its last at most 7 px (inside M1's window of 8,
 * clear of the background pixels at 8 and 9). Widths 2.3 to 3.4 px.
 */
export const TAA_QUAD_LONGITUDES = Object.freeze([
  Object.freeze([-0.048363, -0.047394]),
  Object.freeze([-0.01372, -0.012579]),
  Object.freeze([0.020923, 0.022241]),
  Object.freeze([0.055577, 0.057068]),
  Object.freeze([0.090292, 0.091783]),
  Object.freeze([0.125013, 0.126418]),
]);

/** The quads' bottom and top heights, m. */
export const TAA_QUAD_HEIGHTS = Object.freeze({ bottom: 1000, top: 19000 });

/** The rig's bars as the geometry reads them, each with its quad. */
export const TAA_QUAD_BARS = Object.freeze(
  controlRig.dials.polylines.map((bar, i) =>
    Object.freeze({
      lon: bar.positionsDegreesHeights[0],
      lat: bar.positionsDegreesHeights[1],
      bottom: bar.positionsDegreesHeights[2],
      top: bar.positionsDegreesHeights[5],
      halfWidth: bar.width / 2,
      quad: Object.freeze({
        west: TAA_QUAD_LONGITUDES[i][0],
        east: TAA_QUAD_LONGITUDES[i][1],
      }),
    }),
  ),
);

/** The `flatQuads` dial of the control's quad page. */
export const TAA_FLAT_QUADS = Object.freeze(
  TAA_QUAD_BARS.map((bar, i) =>
    Object.freeze({
      name: `${controlRig.dials.polylines[i].name}-quad`,
      positionsDegrees: Object.freeze([
        bar.quad.west,
        bar.lat,
        bar.quad.east,
        bar.lat,
      ]),
      minimumHeight: TAA_QUAD_HEIGHTS.bottom,
      maximumHeight: TAA_QUAD_HEIGHTS.top,
      color: Object.freeze([0, 1, 0, 1]),
    }),
  ),
);

/** The view the geometry projects through: the rig's camera and frame, Cesium's default 60 degree field of view. */
export const TAA_QUAD_VIEW = Object.freeze({
  camera: controlRig.camera,
  width: controlRig.viewport.width,
  fovDegrees: 60,
});

/** A camera motion of the sequence. */
function motionOf(mode, step) {
  return Object.freeze({
    mode,
    fromFrame: TAA_STILL_FRAMES,
    frames: TAA_MOTION_FRAMES,
    ...(mode === "yaw" ? { radiansPerFrame: step } : { metresPerFrame: step }),
  });
}

const YAW = motionOf("yaw", TAA_YAW_RADIANS_PER_FRAME);
const YAW_REVERSE = motionOf("yaw", -TAA_YAW_RADIANS_PER_FRAME);
const TRANSLATE = motionOf("translate", TAA_TRANSLATE_METRES_PER_FRAME);

/**
 * The control's known answer, computed from the rig's geometry before any
 * run: per scored motion step of the forward yaw (the heading the step's
 * frame draws at), the M1 net growth the quads add, and its mean over the
 * scored steps, px.
 */
export const TAA_QUAD_EXPECTED = (() => {
  const perStep = [];
  for (let step = TAA_SCORED_FROM_STEP; step <= TAA_MOTION_FRAMES; step++) {
    perStep.push(
      Object.freeze({
        step,
        growth: expectedQuadGrowth(
          TAA_QUAD_VIEW,
          (controlRig.camera.heading ?? 0) + step * TAA_YAW_RADIANS_PER_FRAME,
          TAA_QUAD_BARS,
        ),
      }),
    );
  }
  return Object.freeze({
    perStep: Object.freeze(perStep),
    growth: perStep.reduce((sum, row) => sum + row.growth, 0) / perStep.length,
  });
})();

/** One page: its dials and its sequence from `phase`. */
function page(motion, phase, dials) {
  return Object.freeze({
    ...dials,
    frameSequence: Object.freeze({
      startFrameNumber: phase,
      changes: Object.freeze([]),
      captureFrom: "start",
      afterResolvedFrames: 0,
      maxFrames: TAA_STILL_FRAMES + TAA_MOTION_FRAMES,
      settleReads: 1,
      digest: true,
      cameraMotion: motion,
    }),
  });
}

/**
 * The pages and the set of one motion: `<prefix>off-a`, `<prefix>off-b` and
 * one page per kind and phase, `<prefix><kind>-p<phase>`.
 *
 * @param {{name: string, prefix: string, motion: object,
 *   kinds: Record<string, object>, phases?: Record<string, number[]>,
 *   differences?: Array<[string, string]>}} spec
 *   `kinds` maps a kind to its dials; `phases` names a kind's phases where it
 *   is not every phase; `differences` names [kind, against] pairs whose pages
 *   of one phase the verdicts difference frame by frame.
 */
function motionSet({
  name,
  prefix,
  motion,
  kinds,
  phases = {},
  differences = [],
}) {
  const first = TAA_START_PHASES[0];
  const variants = {
    [`${prefix}off-a`]: page(motion, first, { taaEnabled: false }),
    [`${prefix}off-b`]: page(motion, first, { taaEnabled: false }),
  };
  const scoredPages = [];
  for (const [kind, dials] of Object.entries(kinds)) {
    for (const phase of phases[kind] ?? TAA_START_PHASES) {
      const pageName = `${prefix}${kind}-p${phase}`;
      variants[pageName] = page(motion, phase, dials);
      scoredPages.push(Object.freeze({ page: pageName, kind, phase }));
    }
  }
  return {
    variants,
    set: Object.freeze({
      name,
      motion: motion.mode,
      referencePage: `${prefix}off-a`,
      floorPage: `${prefix}off-b`,
      referencePhase: first,
      scoredPages: Object.freeze(scoredPages),
      differences: Object.freeze(
        differences.flatMap(([kind, against]) =>
          TAA_START_PHASES.filter((phase) =>
            [kind, against].every((k) =>
              (phases[k] ?? TAA_START_PHASES).includes(phase),
            ),
          ).map((phase) =>
            Object.freeze({
              page: `${prefix}${kind}-p${phase}`,
              against: `${prefix}${against}-p${phase}`,
              kind,
              againstKind: against,
              phase,
            }),
          ),
        ),
      ),
    }),
  };
}

/** A cell row from its rig, its sets and the rest of its `taa` block. */
function cell(rig, sets, extra = {}) {
  return Object.freeze({
    rig,
    kind: "frame-sequence",
    waitPipelines: true,
    variants: Object.freeze(
      Object.assign({}, ...sets.map((entry) => entry.variants)),
    ),
    taa: Object.freeze({
      stillFrames: TAA_STILL_FRAMES,
      motionFrames: TAA_MOTION_FRAMES,
      scoredFromStep: TAA_SCORED_FROM_STEP,
      terms: TAA_SCORE_TERMS,
      sets: Object.freeze(sets.map((entry) => entry.set)),
      ...extra,
    }),
  });
}

const ON = Object.freeze({ on: Object.freeze({ taaEnabled: true }) });

/** The control's kinds: the flat quads (TAA off) and the three weights. */
const CONTROL_KINDS = Object.freeze({
  quad: Object.freeze({
    taaEnabled: false,
    flatQuads: TAA_FLAT_QUADS,
  }),
  "bw-0.1": Object.freeze({
    taaEnabled: true,
    taaBlendWeightNegativeControl: 0.1,
  }),
  "bw-0.03": Object.freeze({
    taaEnabled: true,
    taaBlendWeightNegativeControl: 0.03,
  }),
  "bw-1": Object.freeze({
    taaEnabled: true,
    taaBlendWeightNegativeControl: 1,
  }),
});

export const TAA_CELLS = Object.freeze({
  // The engine's resolve under a constant yaw and under its opposite.
  "E-TAA-yaw": cell(TAA_RIG, [
    motionSet({ name: "forward", prefix: "", motion: YAW, kinds: ON }),
    motionSet({
      name: "reverse",
      prefix: "rev-",
      motion: YAW_REVERSE,
      kinds: ON,
    }),
  ]),
  // The same under a constant translation: measured, NOT RUN while the
  // resolve unprojects log depth through a perspective inverse.
  "E-TAA-pan": cell(
    TAA_RIG,
    [motionSet({ name: "forward", prefix: "", motion: TRANSLATE, kinds: ON })],
    {
      notJudged: Object.freeze({
        row: TAA_TRANSLATION_ROW,
        why: "the TAA resolve unprojects the depth through a perspective inverse while log depth is on, so the parallax of a translation is reprojected wrong for a reason that is not the resolve's blend",
      }),
    },
  ),
  // The controls: the flat quads and the dial's response, on its own rig.
  "E-TAA-control": cell(
    TAA_CONTROL_RIG,
    [
      motionSet({
        name: "forward",
        prefix: "",
        motion: YAW,
        kinds: CONTROL_KINDS,
        phases: { quad: [TAA_START_PHASES[0]] },
        differences: [
          ["bw-0.1", "bw-1"],
          ["bw-0.03", "bw-1"],
        ],
      }),
    ],
    {
      control: Object.freeze({
        criteria: TAA_CONTROL_CRITERIA,
        quadKind: "quad",
        expected: TAA_QUAD_EXPECTED,
        floorKind: "bw-1",
        defaultKind: "bw-0.1",
        lowerKind: "bw-0.03",
      }),
    },
  ),
});
