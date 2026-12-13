// Rig record for coastal reef shelf bathymetry and enhanced ocean showcase.
// @purpose Showcase rig for Kauai coastal surf, bathymetry shelf, and coastline wet-shoreline transition.
// @status ACTIVE

export default Object.freeze({
  id: "msfs-coastal-surf-reef",
  tags: ["globe", "water"],
  page: "Apps/CesiumViewer/index.html",
  renderers: ["webgpu", "webgl"],
  description:
    "Coastal reef and shoreline showcase over Kauai north shore exercising enhanced ocean waves and coastal wet-shoreline response.",
  camera: {
    lon: -159.497,
    lat: 22.212,
    height: 1200,
    heading: 0.349066,
    pitch: -0.261799,
    roll: 0,
  },
  clock: "2026-06-21T20:15:00Z",
  dials: {
    highDynamicRange: true,
    enableLighting: true,
    showWaterEffect: true,
    enableEnhancedOcean: true,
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
