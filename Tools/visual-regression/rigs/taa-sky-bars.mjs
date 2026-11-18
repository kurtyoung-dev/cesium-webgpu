// Rig record for the TAA cells (E-TAA-*): six static green bars 40 km north of a level camera 10 km up, over the sky box with the globe, the sky atmosphere, the sun and the moon hidden.
//
// @purpose Rig record for the landing cells E-TAA-yaw and E-TAA-pan (lib/landing-taa-cells.mjs; E-TAA-control stages the same scene as rigs/taa-sky-bars-control.mjs): a camera at (0, 0) 10 km up looking north level (heading 0, pitch 0), six vertical polylines 10 px wide in pure green from 2 km to 18 km high at 40 km north (screen x about -120, -40, 40, 120, 200 and 280 px from the centre of a 960x540 frame at the default 60 degree field of view), the sky box on and everything else of the sky and the globe off, MSAA 1, HDR off, FXAA off, the clock pinned; the cells' pages lay TAA on or off and a frame sequence (a still phase, then a constant yaw, its opposite or a translation per frame) over it.
// @status ACTIVE
//
// WHY THESE BARS. Each bar is a straight vertical edge pair of known width in a colour the sky box does not have (pure green against neutral stars), so a frame's object mask is a chroma threshold on the TAA-off frame of the same pose and every moving edge of a sideways pan is one of these. The stars behind them are the sky the sky-residual score reads.
//
// WHERE IT CAME FROM. probe-taa-resolve.mjs builds a black, globe-hidden scene of moving billboards and points in its own browser; this is its scene re-declared as data for a page the kit stages, with static bars instead of moving sprites (the cells move the camera, not the scene) and the sky box on.
//
// WHAT IT CANNOT SHOW. There is no terrain, globe or imagery, so no disocclusion against a near surface; under a translation the bars move over a sky at infinity, which is the parallax case the TAA resolve's depth reprojection gets wrong while log depth is on (NEW-GA-P0-173).
//
// WHO RENDERS IT. `probe-landing-cells.mjs --cells E-TAA-yaw` (and E-TAA-pan).

export default Object.freeze({
  id: "taa-sky-bars",
  tags: ["taa"],
  page: "Apps/CesiumViewer/index.html",
  renderers: ["webgl", "webgpu"],
  description:
    "Camera at (0, 0) 10 km up looking north level; six vertical green polylines 10 px wide from 2 km to 18 km high 40 km north; sky box on, globe, sky atmosphere, sun and moon off; MSAA 1, HDR off, FXAA off; clock pinned at 18:00Z on the June solstice; 960x540, both renderers (TAA exists on WebGPU only).",
  declaredBy:
    "probe-taa-resolve.mjs (its scene re-declared as data, static bars over the sky box)",
  camera: Object.freeze({
    lon: 0,
    lat: 0,
    height: 10000,
    heading: 0,
    pitch: 0,
    roll: 0,
  }),
  clock: "2026-06-21T18:00:00Z",
  dials: Object.freeze({
    pinClock: true,
    globeShow: false,
    skyBoxShow: true,
    skyAtmosphereShow: false,
    sunShow: false,
    moonShow: false,
    highDynamicRange: false,
    msaaSamples: 1,
    cameraInputs: false,
    fxaaEnabled: false,
    polylines: Object.freeze([
      Object.freeze({
        name: "bar-a",
        collection: "PolylineCollection",
        positionsDegreesHeights: Object.freeze([
          -0.051865, 0.361748, 2000, -0.051865, 0.361748, 18000,
        ]),
        width: 10,
        material: Object.freeze({
          type: "Color",
          color: Object.freeze([0, 1, 0, 1]),
        }),
      }),
      Object.freeze({
        name: "bar-b",
        collection: "PolylineCollection",
        positionsDegreesHeights: Object.freeze([
          -0.017288, 0.361748, 2000, -0.017288, 0.361748, 18000,
        ]),
        width: 10,
        material: Object.freeze({
          type: "Color",
          color: Object.freeze([0, 1, 0, 1]),
        }),
      }),
      Object.freeze({
        name: "bar-c",
        collection: "PolylineCollection",
        positionsDegreesHeights: Object.freeze([
          0.017288, 0.361748, 2000, 0.017288, 0.361748, 18000,
        ]),
        width: 10,
        material: Object.freeze({
          type: "Color",
          color: Object.freeze([0, 1, 0, 1]),
        }),
      }),
      Object.freeze({
        name: "bar-d",
        collection: "PolylineCollection",
        positionsDegreesHeights: Object.freeze([
          0.051865, 0.361748, 2000, 0.051865, 0.361748, 18000,
        ]),
        width: 10,
        material: Object.freeze({
          type: "Color",
          color: Object.freeze([0, 1, 0, 1]),
        }),
      }),
      Object.freeze({
        name: "bar-e",
        collection: "PolylineCollection",
        positionsDegreesHeights: Object.freeze([
          0.086441, 0.361748, 2000, 0.086441, 0.361748, 18000,
        ]),
        width: 10,
        material: Object.freeze({
          type: "Color",
          color: Object.freeze([0, 1, 0, 1]),
        }),
      }),
      Object.freeze({
        name: "bar-f",
        collection: "PolylineCollection",
        positionsDegreesHeights: Object.freeze([
          0.120979, 0.361748, 2000, 0.120979, 0.361748, 18000,
        ]),
        width: 10,
        material: Object.freeze({
          type: "Color",
          color: Object.freeze([0, 1, 0, 1]),
        }),
      }),
    ]),
  }),
  viewport: Object.freeze({
    width: 960,
    height: 540,
  }),
  readiness: Object.freeze({
    kind: "settleFrames",
    frames: 30,
  }),
});
