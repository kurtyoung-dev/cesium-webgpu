// Rig record for Horizon 3 Pillar 1 shallow-water equations and whole-Earth CDLOD ocean.
// @purpose Rig record for landing cell E-H3-water-swe: 1280x720 WebGPU/WebGL2 coastal water view enabling enhanced ocean, FFT ocean surface, coastal SWE solver, and CDLOD quadtree.
// @status ACTIVE

export default Object.freeze({
  id: "h3-water-pillar1-swe-cdlod",
  tags: ["water", "globe"],
  page: "Apps/CesiumViewer/index.html",
  renderers: ["webgpu", "webgl"],
  description:
    "Horizon 3 Pillar 1 coastal SWE and whole-Earth CDLOD ocean rig over San Francisco Bay.",
  camera: {
    lon: -122.48,
    lat: 37.81,
    height: 1200,
    heading: 4.276057,
    pitch: -0.349066,
    roll: 0,
  },
  clock: "2026-07-18T19:00:00Z",
  dials: {
    imagery: "naturalEarth",
    terrain: "ellipsoid",
    highDynamicRange: true,
    globeShowWaterEffect: true,
    enableEnhancedOcean: true,
    waterOceanEnabled: true,
    waterShallowWaterEnabled: true,
    waterCdlodEnabled: true,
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
