// Rig record for orbital North Atlantic frontal cloud system showcase.
// @purpose Showcase rig for synoptic North Atlantic cloud deck and orbital limb atmosphere.
// @status ACTIVE

export default Object.freeze({
  id: "msfs-global-cloud-front-orbit",
  tags: ["globe", "cloud", "weather"],
  page: "Apps/CesiumViewer/index.html",
  renderers: ["webgpu", "webgl"],
  description:
    "North Atlantic frontal cloud-deck showcase exercising GPU weather map generation and volumetric cloud layering from orbit.",
  camera: {
    lon: -30.0,
    lat: 48.0,
    height: 320000,
    heading: 0.523599,
    pitch: -0.523599,
    roll: 0,
  },
  clock: "2026-07-18T14:00:00Z",
  dials: {
    highDynamicRange: true,
    enableLighting: true,
    showProceduralClouds: true,
    cloudWeatherMap: true,
  },
  viewport: {
    width: 1280,
    height: 720,
  },
  readiness: {
    kind: "settleFrames",
    frames: 32,
  },
});
