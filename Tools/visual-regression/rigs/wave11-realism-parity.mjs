// Rig record for probe-wave11-realism-parity.mjs: Alpine Mediterranean coast (Nice harbor) at 1,100 m exercising LocalTone, Oklab GradeLut, AiryRainbow, LensRain, BlackMarble SkyGlow, capillary ocean glints, snow/wetness weathering, and day->dusk transition on WebGPU and WebGL2.
// @purpose Rig record for probe-wave11-realism-parity.mjs: coastal mountain-harbor view at 1024x768 on WebGPU and WebGL2 verifying Wave 11 post-process realism stages and surface/ocean physics parity.
// @status ACTIVE

export default Object.freeze({
  id: "wave11-realism-parity",
  tags: ["water", "weather", "globe"],
  page: "Apps/CesiumViewer/index.html",
  renderers: ["webgpu", "webgl"],
  description:
    "Coastal mountain-harbor scene exercising LocalTone, Oklab GradeLut, AiryRainbow, LensRain, Black Marble SkyGlow, capillary ocean glitter, and snow/rain surface weathering across WebGPU and WebGL2.",
  camera: {
    lon: 7.265,
    lat: 43.695,
    height: 480,
    heading: 100,
    pitch: -4,
    roll: 0,
  },
  clock: "2026-06-21T15:50:00Z",
  dials: {
    highDynamicRange: true,
    enableLighting: true,
    showWaterEffect: true,
  },
  viewport: {
    width: 1024,
    height: 768,
  },
  readiness: {
    kind: "settleFrames",
    frames: 20,
  },
});
