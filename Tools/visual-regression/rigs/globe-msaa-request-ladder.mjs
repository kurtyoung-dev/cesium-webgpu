// Rig record for the default globe with one of each collection kind, taken
// through the msaaSamples requests WebGPU cannot honour as asked.
//
// @purpose Rig record for the msaaSamples request ladder: the default CesiumViewer globe with billboards, labels, point primitives, a polyline and a ground polyline over Pittsburgh, msaaSamples set to 2, then 3, then 8 with 60 frames after each, on WebGPU, 1280x720, so every request maps to a sample count the device accepts and no pipeline or target disagrees with the pass.
// @status ACTIVE
//
// WHO RENDERS IT. `probe-texture-lifetime.mjs --scene msaa`. The steps are
// `lib/msaa-request-steps.mjs`; this record holds only data.
//
// WHY 2, 3 AND 8. WebGPU accepts sample counts 1 and 4 only. 2 and 3 are
// counts WebGL honours and WebGPU rejects; 8 is above what WebGPU accepts.
// Each must leave the context at `expectedSampleCount` (4) with no validation
// error. WebGPU only: on WebGL these are honoured counts, not a mapping.
//
// THE CLOCK IS PINNED and the start view is the page's own, as for the resize
// ladder; the steps then look at the collections from 500 m above them.

export default Object.freeze({
  id: "globe-msaa-request-ladder",
  tags: ["globe"],
  page: "Apps/CesiumViewer/index.html",
  renderers: ["webgpu"],
  description:
    "Default CesiumViewer globe with billboards, labels, points, a polyline and a ground polyline over Pittsburgh, msaaSamples set to 2, 3 and 8 in turn with 60 frames after each, WebGPU, 1280x720.",
  camera: null,
  clock: "2026-06-21T18:00:00Z",
  dials: {
    site: { lon: -79.9959, lat: 40.4406, height: 500 },
    msaaLadder: [2, 3, 8],
    expectedSampleCount: 4,
    settleFramesPerStep: 60,
  },
  viewport: {
    width: 1280,
    height: 720,
  },
  readiness: {
    kind: "settleFrames",
    frames: 240,
  },
});
