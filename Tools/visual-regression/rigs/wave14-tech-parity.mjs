// Rig record for probe-wave14-tech-parity.mjs testing HtmlBillboardCollection & Wave 14 scene parity.
// @purpose Rig record for probe-wave14-tech-parity.mjs: 1024x768 WebGPU and WebGL2 verification of HtmlBillboardCollection Canvas2D/HTML-in-Canvas cards and Wave 14 feature rendering.
// @status ACTIVE

export default Object.freeze({
  id: "wave14-tech-parity",
  tags: ["globe"],
  page: "Apps/CesiumViewer/index.html",
  renderers: ["webgpu", "webgl"],
  description:
    "1024x768 WebGPU and WebGL2 verification of HtmlBillboardCollection cards anchored above San Francisco Bay without GPU or console errors.",
  camera: {
    lon: -122.4194,
    lat: 37.7749,
    height: 1800,
    heading: 18,
    pitch: -28,
    roll: 0,
  },
  clock: "2026-06-21T19:00:00Z",
  dials: {
    highDynamicRange: true,
    enableLighting: true,
    showWaterEffect: false,
  },
  viewport: {
    width: 1024,
    height: 768,
  },
  readiness: {
    kind: "settleFrames",
    frames: 12,
  },
});
