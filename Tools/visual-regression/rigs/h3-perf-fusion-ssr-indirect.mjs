// Rig record for Horizon 3 HDR display fusion, FXAA, ColorGrading, and SSR indirect lighting.
// @purpose Rig record for landing cell E-H3-perf-fusion: 1280x720 WebGPU/WebGL2 grazing coastal HDR/SSR view testing Tonemap/Grade fusion, ColorGrading, FXAA, and deferred SSR without sync pipeline fallbacks.
// @status ACTIVE

export default Object.freeze({
  id: "h3-perf-fusion-ssr-indirect",
  tags: ["globe", "ssr"],
  page: "Apps/CesiumViewer/index.html",
  renderers: ["webgpu", "webgl"],
  description:
    "Horizon 3 HDR post-process fusion, FXAA, and SSR grazing coastal view verifying zero validation errors, ocean/horizon contrast, and pipeline cache stability.",
  camera: {
    lon: -122.52,
    lat: 37.81,
    height: 800,
    heading: 4.712389,
    pitch: -0.18,
    roll: 0,
  },
  clock: "2026-07-18T22:30:00Z",
  dials: {
    imagery: "naturalEarth",
    terrain: "ellipsoid",
    highDynamicRange: true,
    globeShowWaterEffect: true,
    enableEnhancedOcean: true,
    waterOceanEnabled: true,
    waterCdlodEnabled: true,
    enableSSR: true,
    deferredLighting: true,
    sceneFxaaEnabled: true,
    sceneColorGradingEnabled: true,
    scenePostProcessFusionEnabled: false,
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
