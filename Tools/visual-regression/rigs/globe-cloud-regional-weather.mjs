// Rig record for probe-cloud-regional-weather-parity.mjs: Great Plains regional storm sector at 1,800 m exercising Wave 10 ext[16..18] regional weather coverage, 3D condensate, formation guides, zero-repack [t0, t1] time bracket, and live precip/surface/ocean coupling on WebGPU and WebGL2.
//
// @purpose Rig record for probe-cloud-regional-weather-parity.mjs: Great Plains storm view at 1024x768 on WebGPU and WebGL2 exercising regional weather coverage/condensate/formation, zero-reupload [t0, t1] clock scrubbing, and live column coupling.
// @status ACTIVE

export default Object.freeze({
  id: "globe-cloud-regional-weather",
  tags: ["cloud", "weather", "globe"],
  page: "Apps/CesiumViewer/index.html",
  renderers: ["webgpu", "webgl"],
  description:
    "Great Plains regional storm sector at 1,800 m altitude on WebGPU and WebGL2 exercising ext[16..18] regional weather coverage, 3D condensate, formation guides, zero-repack [t0, t1] GPU time-bracket scrubbing, and live precipitation/surface/ocean column coupling.",
  camera: {
    lon: -97.5,
    lat: 35.2,
    height: 1800,
    heading: 15,
    pitch: -8,
    roll: 0,
  },
  clock: "2026-06-21T18:00:00Z",
  dials: {
    highDynamicRange: true,
    cloudCoverage: 0.25,
  },
  viewport: {
    width: 1024,
    height: 768,
  },
  readiness: {
    kind: "settleFrames",
    frames: 24,
  },
});
