/**
 * The horizon-pose cell of the WebGPU cascaded shadow maps: the truck scene of
 * the shadow switch cells seen at pitch -15 deg, where the top of the frame is
 * sky, from two places.
 * @purpose Cell-table piece for probe-landing-cells.mjs: CSM_POSE_CELLS (spread into LANDING_CELLS by lib/landing-cell-table.mjs), the cell E-CSM-horizon on rig `csm-truck-cascade3-pinned` (the Cesium Milk Truck on the bare WGS84 ellipsoid, offline, grey ground, cascaded shadow maps asked for, clock 2026-06-21T14:30:00Z, 1280x720), a `capture` cell that waits for pending pipelines, on both renderers, with two variant pages that turn the shadow map on (`shadows`) and overlay the rig camera: p1, 100 m south of the truck (lat 44.04947062) at pitch -15 deg, and p2, 52 m south (lat 44.04990261) at pitch -15 deg, 20 m up, heading north; plus CSM_HORIZON_POSES, the two poses with the footprint and control boxes pre-registered for them (pixel ranges of a 1280x720 frame as they were registered, such as x 563-610, held as [first, last] and read with both ends included), data only.
 * @status ACTIVE
 *
 * WHAT IT IS FOR. From 20 m up at 16:9 a pitch above about -18 deg puts the
 * top frame corners over the horizon (rigs/csm-truck-cascade3-pinned.mjs, "THE
 * CASCADES"). These two pages put the truck and its shadow in such a frame:
 * at p1 the shadow lies past the far end the cascades had before the horizon
 * fix, at p2 it lies inside it. The pages render whatever the tree does; the
 * cell judges nothing. The far end of the cascades on a page is read by the
 * csm-reach reader (`--readers csm-reach`, lib/landing-csm-reach-reader.mjs).
 *
 * THE BOXES. The footprint box covers the shadow's core, ground 3-7 m from the
 * truck's centre toward azimuth 255.2 deg and 0.75 m either side; the control
 * box the mirror toward azimuth 105.2 deg, sunlit ground at the same depth.
 * They were projected with the rig's camera before any capture; a reading
 * divides the mean Rec. 709 luma over the footprint box by the mean over the
 * control box. On the WebGL page the boxes hold the same ground.
 *
 * WHO RENDERS IT. `probe-landing-cells.mjs --cells E-CSM-horizon`, opt-in (not
 * in DEFAULT_CELLS).
 *
 * @module Tools/visual-regression/lib/landing-csm-pose-cells
 */

/** -15 deg, in the radians a rig camera's pitch is given in. */
const PITCH_MINUS_15_DEG = -0.2617993877991494;

/**
 * The two horizon poses: the rig-camera fields each overlays, and the boxes
 * pre-registered for it (`{x: [first, last], y: [first, last]}` in pixels of
 * the 1280x720 frame as registered, such as x 563-610; a reader takes both
 * ends as included).
 */
export const CSM_HORIZON_POSES = Object.freeze({
  p1: Object.freeze({
    camera: Object.freeze({ lat: 44.04947062, pitch: PITCH_MINUS_15_DEG }),
    metresSouthOfTruck: 100,
    footprintBox: Object.freeze({
      x: Object.freeze([563, 610]),
      y: Object.freeze([289, 294]),
    }),
    controlBox: Object.freeze({
      x: Object.freeze([670, 717]),
      y: Object.freeze([289, 294]),
    }),
  }),
  p2: Object.freeze({
    camera: Object.freeze({ lat: 44.04990261, pitch: PITCH_MINUS_15_DEG }),
    metresSouthOfTruck: 52,
    footprintBox: Object.freeze({
      x: Object.freeze([498, 584]),
      y: Object.freeze([478, 496]),
    }),
    controlBox: Object.freeze({
      x: Object.freeze([695, 782]),
      y: Object.freeze([478, 497]),
    }),
  }),
});

export const CSM_POSE_CELLS = Object.freeze({
  "E-CSM-horizon": Object.freeze({
    rig: "csm-truck-cascade3-pinned",
    kind: "capture",
    waitPipelines: true,
    variants: Object.freeze({
      p1: Object.freeze({
        shadows: true,
        camera: CSM_HORIZON_POSES.p1.camera,
      }),
      p2: Object.freeze({
        shadows: true,
        camera: CSM_HORIZON_POSES.p2.camera,
      }),
    }),
  }),
});
