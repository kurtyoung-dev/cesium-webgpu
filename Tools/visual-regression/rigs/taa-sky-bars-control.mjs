// Rig record for the TAA negative control (E-TAA-control): the scene of rigs/taa-sky-bars.mjs under its own id, the one rig the private blend-weight dial may run on.
//
// @purpose Rig record for the landing cell E-TAA-control (lib/landing-taa-cells.mjs): the same scene as taa-sky-bars (six vertical green polylines 10 px wide 40 km north of a level camera 10 km up over the sky box; globe, sky atmosphere, sun and moon off; MSAA 1, HDR and FXAA off; the clock pinned; 960x540); declared apart so that the negative-control dial taaBlendWeightNegativeControl (lib/taa-dials.mjs) is refused on every other rig. The cell lays the flat quads (an opaque, unlit quad of the bars' green beside each bar, TAA off, through lib/landing-quad-dial.mjs) and the blend weights over it.
// @status ACTIVE
//
// WHY A RIG OF ITS OWN. The blend weight is a private field of the WebGPU TAA effect; the dial that reaches it exists for the control only. The stage refuses the dial on any rig but this one, and a spec walks every landing cell and rig for it.
//
// WHO RENDERS IT. `probe-landing-cells.mjs --cells E-TAA-control`.

export default Object.freeze({
  id: "taa-sky-bars-control",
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
