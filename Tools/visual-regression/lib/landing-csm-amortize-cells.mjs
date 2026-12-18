/**
 * The far-cascade amortization cell of the landing probe: the WebGPU cascaded
 * shadow maps with Scene#cascadedShadowMapAmortizeFarCascades off, on, and
 * switched on, off and on again, while the camera holds still, pans east and
 * holds still again, every frame captured.
 * @purpose Cell-table piece for probe-landing-cells.mjs: CSM_AMORTIZE_CELLS (spread into LANDING_CELLS by lib/landing-cell-table.mjs), the cell E-CSM-amortize on rig `csm-amortize-truck-cascade3-pinned` (a `frame-sequence` cell on WebGPU that waits for pending pipelines, the shadow map and the cascades on): the encoder-calls sequence window (`encoderCallsWindow`) and the block of lib/landing-csm-amortize-verdicts.mjs (`csmAmortize`), pages amortize-off (the rig alone, the switch at its default), amortize-on (the switch on at the stage, the frame-sequence stage dial `cascadedShadowMapAmortizeFarCascades`) and toggle (the switch at its default, then on, off and on again through frame-sequence changes), each the same 32-frame sequence (still at the rig's camera, a pan of 2 m a frame east for 12 frames, still at the last pose; the scene frame number of the first frame pinned; every frame captured, its sha256 list on the page's capture) and `controlPage: "amortize-off"`; pure data.
 * @status ACTIVE
 *
 * THE FRAMES. Every page draws exactly {@link CSM_AMORTIZE_FRAMES} frames:
 * `settleReads` is above the frame count, so no sequence resolves early, and
 * frame k of one page is frame k of the others. Frames 0-7 stand at the rig's
 * camera, where a still camera lets the switch keep the far cascades' depth;
 * frames 8-19 move 2 m east each (lib/camera-motion-steps.mjs), where it may
 * keep nothing; frames 20-31 stand at the last pose. The pan's speed and
 * length are those of the reviewed drivers of the switch (2 m a frame, 12
 * frames). The first frame draws under scene frame number
 * {@link CSM_AMORTIZE_START_FRAME_NUMBER} (lib/frame-number-pin.mjs), so the
 * switch's redraw schedule, kept by frame number, starts alike on every page
 * and run.
 *
 * THE TOGGLE. The toggle page stages the rig alone, turns the switch on before
 * frame 2, off before frame 6 (still at the origin, the kept depth then
 * dropped) and on again before frame 24 (still, at the last pose), so it is
 * off through the whole pan.
 *
 * WHAT A RUN READS. Each page's capture carries `sequence`, the sha256 of
 * every frame in order (lib/frame-sequence-steps.mjs `digest`): the on and
 * toggle pages are read against the off page of the same run frame by frame.
 * `controlPage` gives the probe's within-run comparison of each page's last
 * frame with the off page's (lib/metrics/landing-variant-control.mjs). Each
 * page's record carries its WebGPU error gate and its console error count.
 * With `--readers encoder-calls` each page's record also carries, per frame
 * of its sequence, the render passes begun and the cascades' cast passes
 * (`encoderCallsWindow`, lib/encoder-call-counter.mjs).
 *
 * THE VERDICTS. `csmAmortize` is the block lib/landing-csm-amortize-verdicts.mjs
 * reads: for amortize-on and toggle against amortize-off, `frames-identical`
 * (every frame), `pan-casts` (every cascade casts as often as on the off page
 * on every frame the camera moved) and `still-schedule` (on the other frames
 * each cascade casts where the switch's redraw rule says: cascades 0 and 1
 * every frame, cascade 2 every 2 frames and cascade 3 every 4 while the switch
 * is on, every cascade every frame while it is off). The cast verdicts read
 * NOT RUN without `--readers encoder-calls`.
 *
 * @module Tools/visual-regression/lib/landing-csm-amortize-cells
 */

/** The rig the cell stages. */
export const CSM_AMORTIZE_RIG = "csm-amortize-truck-cascade3-pinned";

/** The cell's name. */
export const CSM_AMORTIZE_CELL = "E-CSM-amortize";

/** The scene switch the pages set, a frame-sequence stage and change dial. */
export const CSM_AMORTIZE_SWITCH = "cascadedShadowMapAmortizeFarCascades";

/** The frames every page draws. */
export const CSM_AMORTIZE_FRAMES = 32;

/** The scene frame number the first frame of every page draws under. */
export const CSM_AMORTIZE_START_FRAME_NUMBER = 600;

/** The pan: 2 m a frame east, frames 8 to 19. */
export const CSM_AMORTIZE_MOTION = Object.freeze({
  mode: "translate",
  fromFrame: 8,
  frames: 12,
  metresPerFrame: Object.freeze({ east: 2 }),
});

/** The frames before which the toggle page switches: on, off, on again. */
export const CSM_AMORTIZE_TOGGLE_FRAMES = Object.freeze({
  on: 2,
  off: 6,
  "on-again": 24,
});

/** A frame count no page reaches: no sequence resolves before its last frame. */
const NEVER_RESOLVES = 1000;

const SEQUENCE = Object.freeze({
  startFrameNumber: CSM_AMORTIZE_START_FRAME_NUMBER,
  cameraMotion: CSM_AMORTIZE_MOTION,
  settleReads: NEVER_RESOLVES,
  maxFrames: CSM_AMORTIZE_FRAMES,
  captureFrom: "start",
  digest: true,
});

const TOGGLE_SEQUENCE = Object.freeze({
  ...SEQUENCE,
  changes: Object.freeze(
    Object.entries(CSM_AMORTIZE_TOGGLE_FRAMES).map(([label, frame]) =>
      Object.freeze({
        label,
        at: Object.freeze({ frame }),
        dials: Object.freeze({ [CSM_AMORTIZE_SWITCH]: label !== "off" }),
      }),
    ),
  ),
});

/** The render-pass label prefix the cell's encoder-calls window reads. */
export const CSM_AMORTIZE_LABEL_PREFIX = "CSM_Cascade_";

/**
 * What lib/landing-csm-amortize-verdicts.mjs reads: the pages it judges
 * against the control page, the frames and the motion, the cascades, how many
 * of them draw every frame, each cascade's redraw interval with the switch on
 * (WebGPUShadowCascadeAmortizer: cascade 2 every 2 frames, cascade 3 every 4)
 * and the cast pass label (WebGPUCSMCastPass `renderCSMCastPass`).
 */
const CSM_AMORTIZE_BLOCK = Object.freeze({
  renderers: Object.freeze(["webgpu"]),
  controlPage: "amortize-off",
  pages: Object.freeze(["amortize-on", "toggle"]),
  switchDial: CSM_AMORTIZE_SWITCH,
  frames: CSM_AMORTIZE_FRAMES,
  startFrameNumber: CSM_AMORTIZE_START_FRAME_NUMBER,
  motion: CSM_AMORTIZE_MOTION,
  cascades: 4,
  alwaysCast: 2,
  intervals: Object.freeze([1, 1, 2, 4]),
  castPassLabel: `${CSM_AMORTIZE_LABEL_PREFIX}{cascade}_CastPass`,
});

export const CSM_AMORTIZE_CELLS = Object.freeze({
  [CSM_AMORTIZE_CELL]: Object.freeze({
    rig: CSM_AMORTIZE_RIG,
    kind: "frame-sequence",
    waitPipelines: true,
    controlPage: "amortize-off",
    encoderCallsWindow: Object.freeze({
      labelPrefix: CSM_AMORTIZE_LABEL_PREFIX,
    }),
    csmAmortize: CSM_AMORTIZE_BLOCK,
    variants: Object.freeze({
      "amortize-off": Object.freeze({ frameSequence: SEQUENCE }),
      "amortize-on": Object.freeze({
        [CSM_AMORTIZE_SWITCH]: true,
        frameSequence: SEQUENCE,
      }),
      toggle: Object.freeze({ frameSequence: TOGGLE_SEQUENCE }),
    }),
  }),
});
