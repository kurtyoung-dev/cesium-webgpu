/**
 * The transmission cell of the landing probe: a glass cube that draws in
 * Pass.OPAQUE, over a ground of one colour, on six pages per renderer, judged
 * on what the transmissive list of the WebGPU frustum loop must keep: the
 * glass shows the scene behind it from the same frame, a silhouette draws
 * only as the glass's rim, a label in front of the glass stays on top, and a
 * frame without glass is the base build's.
 * @purpose Cell-table piece for probe-landing-cells.mjs: TRANSMISSION_CELLS (spread into LANDING_CELLS by lib/landing-cell-table.mjs, judged by lib/landing-transmission-verdicts.mjs), the cell E-KHR-transmission on rig `khr-transmission-backdrop` (a `frame-sequence` identity cell that waits for pending pipelines, both renderers): pages control (no model), glass, silhouette (the glass with a 4 px red silhouette), label-only (a label with an opaque background, no model), label (the label 20 m above the glass) and change (the ground's base colour switched from grey to blue before frame 10), each a frame sequence that never resolves inside its frames, so every page draws the same number of frames on either renderer; the frames each judgement reads, and the pass bars, each with its reason (TRANSMISSION_CRITERIA); pure data.
 * @status ACTIVE
 *
 * THE PAGES. Every page is a frame sequence (lib/frame-sequence-steps.mjs)
 * with `settleReads` above its frame count, so it never resolves and draws
 * exactly `maxFrames` frames: the pages of one run are read at the same frame
 * index whatever their pipelines did. The cell waits for pending pipelines
 * before the sequence, so the glass draws from the first frame. The still
 * pages capture from frame 9 and are read at frame {@link TRANSMISSION_READ_FRAME};
 * the change page captures from frame 8 and switches the ground before frame
 * {@link TRANSMISSION_CHANGE_FRAME} through the change dial `globeBaseColor`.
 * Every page keeps its frames' sha256 list (`digest`), which a base report
 * compares frame by frame.
 *
 * THE LABEL. The label's position is 20 m above the cube's top face, straight
 * under the camera, so it lies over the glass and nearer the camera than the
 * glass. Its background is opaque, so a label drawn on top reads the same
 * over the glass as over the ground; the subjects are added in table order,
 * so its commands follow the glass's in the opaque command list.
 *
 * WHAT IS JUDGED WHERE. The three frame judgements run on WebGPU, where the
 * transmissive list is; on WebGL each page's identity with the base report is
 * the leg (the change leaves the WebGL frustum loop alone). The identity of the
 * page without glass with the base report is judged on both.
 *
 * @module Tools/visual-regression/lib/landing-transmission-cells
 */

import rig from "../rigs/khr-transmission-backdrop.mjs";

/** The rig the cell stages. */
export const TRANSMISSION_RIG = "khr-transmission-backdrop";

/** The cell's name. */
export const TRANSMISSION_CELL = "E-KHR-transmission";

/** The ground after the change page's change: a saturated blue, as CSS. */
export const TRANSMISSION_GROUND_CHANGED = "rgb(13,38,217)";

/** The frame the change page's ground first shows the changed colour in. */
export const TRANSMISSION_CHANGE_FRAME = 10;

/** The frame every still page is read at (its last). */
export const TRANSMISSION_READ_FRAME = 11;

/** A frame count no page reaches: no sequence resolves before its last frame. */
const NEVER_RESOLVES = 1000;

const STILL_SEQUENCE = Object.freeze({
  settleReads: NEVER_RESOLVES,
  maxFrames: TRANSMISSION_READ_FRAME + 1,
  captureFrom: Object.freeze({ frame: 9 }),
  digest: true,
});

const CHANGE_SEQUENCE = Object.freeze({
  changes: Object.freeze([
    Object.freeze({
      label: "ground",
      at: Object.freeze({ frame: TRANSMISSION_CHANGE_FRAME }),
      dials: Object.freeze({ globeBaseColor: TRANSMISSION_GROUND_CHANGED }),
    }),
  ]),
  settleReads: NEVER_RESOLVES,
  maxFrames: TRANSMISSION_CHANGE_FRAME + 6,
  captureFrom: Object.freeze({ frame: TRANSMISSION_CHANGE_FRAME - 2 }),
  digest: true,
});

/** The silhouette page's model options: 4 px of opaque red. */
export const TRANSMISSION_SILHOUETTE = Object.freeze({
  silhouetteSize: 4,
  silhouetteColor: Object.freeze([1, 0, 0, 1]),
});

/** The label of the label pages: 20 m above the glass, opaque magenta background. */
export const TRANSMISSION_LABEL = Object.freeze({
  lon: rig.dials.model.lon,
  lat: rig.dials.model.lat,
  height: rig.dials.model.height + 0.5 * rig.dials.model.scale + 20,
  text: "TOP",
  font: "bold 40px sans-serif",
  fillColor: Object.freeze([1, 1, 1, 1]),
  backgroundColor: Object.freeze([1, 0, 1, 1]),
});

/**
 * The pass bars. Luma is Rec. 601 on the 0-255 scale
 * (lib/metrics/luma-regions.mjs); a pixel "changed" when one of its channels
 * moved by at least `changedDelta`, and "moved" when by at least `fineDelta`
 * (lib/image-diff.mjs `diffImages`, whose tolerance is the delta less one).
 */
export const TRANSMISSION_CRITERIA = Object.freeze({
  // The C11 bar of lib/metrics/c11-frame-difference.mjs: a visible change.
  changedDelta: 12,
  // Three 8-bit levels: above the quantisation of two encodes of one value.
  fineDelta: 3,
  // The footprint is about 208 px a side at this camera; under 100 px the
  // glass is not where the rig puts it, and nothing is judged.
  footprintMinSidePx: 100,
  backdrop: Object.freeze({
    // The ground patch, as fractions of the frame (well clear of the footprint).
    groundRegion: Object.freeze({ x0: 0.04, x1: 0.2, y0: 0.06, y1: 0.26 }),
    // The glass patch: the central half of the footprint on each axis, where
    // the refraction offset is smallest and the glass samples the ground
    // straight behind it.
    patchShare: 0.5,
    // Grey (128) to the blue moves luma by about 77; under 30 the dial did
    // not reach the ground in the frame it was set, and nothing is judged.
    groundMinMove: 30,
    // The ground must hold its new colour into the next frame (luma is read
    // to 0.1; a settled flat colour reads the same).
    groundSettledMax: 1,
    // The share of the ground's move the glass must show in the same frame.
    // Transmission 1 replaces the diffuse term with the refracted backdrop,
    // attenuated per channel by (0.53, 0.91, 0.69), so in linear terms the
    // glass moves by at least 0.53 of the ground; tone mapping and the
    // specular and image-based terms compress that. A quarter is half the
    // least channel's transmittance. A glass that samples an earlier capture
    // moves by about 0 in that frame, which this bar separates widely.
    responseShareMin: 0.25,
    // In the next frame a glass that showed the change has nothing left to
    // show: it may move by at most a tenth of its response or 1 level,
    // whichever is larger. A glass a frame late moves most of its response then.
    settleShareMax: 0.1,
    // Before the change, the glass holds still from one frame to the next.
    stillMax: 1,
  }),
  silhouette: Object.freeze({
    // The silhouette page's silhouette size, which sets the rim's width.
    sizePx: TRANSMISSION_SILHOUETTE.silhouetteSize,
    // The band around the footprint's edge that holds the rim: 12 px in and
    // out, three times the rim's width, for a footprint read to a pixel.
    bandPx: 12,
    // The rim must cover at least 30 % of the footprint's perimeter times the
    // silhouette size: present all round, with room for the corners and for a
    // rim thinner than its nominal size.
    rimShareMin: 0.3,
    // Inside the band, the silhouette page is the glass page: the silhouette
    // only draws where the model's surfaces did not stamp the stencil. A fill
    // over the body (a silhouette drawn before the glass) moves every pixel.
    innerMovedMax: 0.005,
    innerChangedMax: 0.001,
  }),
  label: Object.freeze({
    // The label's box is found from the label-only page against the control
    // page; its edge pixels blend with what lies behind it, so the judged box
    // is the found one less 4 px on each side.
    insetPx: 4,
    minWidthPx: 20,
    minHeightPx: 10,
    // The box must lie over the glass (the glass page differs from the control
    // page over 90 % of it) and the label must draw on the label page (it
    // differs from the glass page over half of it); otherwise nothing is judged.
    glassBehindMin: 0.9,
    labelDrawnMin: 0.5,
    // On top, the label reads the same over the glass as over the ground: its
    // background is opaque and its glyphs blend over that background. A label
    // under the glass is tinted by it over the whole box.
    movedMax: 0.01,
    changedMax: 0.002,
  }),
});

const freeze = (value) => Object.freeze(value);

/**
 * The cell's `transmission` block: which page is which, and what each
 * judgement reads.
 */
const TRANSMISSION_BLOCK = freeze({
  pages: freeze({
    control: "control",
    glass: "glass",
    silhouette: "silhouette",
    labelOnly: "label-only",
    label: "label",
    change: "change",
  }),
  readFrame: TRANSMISSION_READ_FRAME,
  changeFrame: TRANSMISSION_CHANGE_FRAME,
  criteria: TRANSMISSION_CRITERIA,
});

export const TRANSMISSION_CELLS = Object.freeze({
  [TRANSMISSION_CELL]: freeze({
    rig: TRANSMISSION_RIG,
    kind: "frame-sequence",
    identity: true,
    waitPipelines: true,
    controlPage: "control",
    variants: freeze({
      control: freeze({ model: null, frameSequence: STILL_SEQUENCE }),
      glass: freeze({ frameSequence: STILL_SEQUENCE }),
      silhouette: freeze({
        model: freeze({ ...rig.dials.model, ...TRANSMISSION_SILHOUETTE }),
        frameSequence: STILL_SEQUENCE,
      }),
      "label-only": freeze({
        model: null,
        label: TRANSMISSION_LABEL,
        frameSequence: STILL_SEQUENCE,
      }),
      label: freeze({
        label: TRANSMISSION_LABEL,
        frameSequence: STILL_SEQUENCE,
      }),
      change: freeze({ frameSequence: CHANGE_SEQUENCE }),
    }),
    transmission: TRANSMISSION_BLOCK,
  }),
});
