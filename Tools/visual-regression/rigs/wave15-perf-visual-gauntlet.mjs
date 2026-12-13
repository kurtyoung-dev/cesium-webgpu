// Rig record for probe-wave15-perf-visual-gauntlet.mjs exercising 9-biome photorealism presets, golden-hour 3D photogrammetry framing, VRAM budget report, and async warmup zero sync fallbacks.
// @purpose Rig record for probe-wave15-perf-visual-gauntlet.mjs: 1024x768 WebGPU and WebGL2 verification of 9 Oklab-tuned biome presets, golden-hour 3D scene, vramBudgetReport, and pipelineWarmupStats syncDelta === 0.
// @status ACTIVE

export default Object.freeze({
  id: "wave15-perf-visual-gauntlet",
  tags: ["globe", "weather", "water", "cloud"],
  page: "Apps/CesiumViewer/index.html",
  renderers: ["webgpu", "webgl"],
  description:
    "1024x768 WebGPU and WebGL2 perf and visual gauntlet across Wave 15 9-biome photorealism presets including 09-golden-hour-3dtiles-photogrammetry with zero GPU or console errors.",
  camera: {
    lon: -122.405,
    lat: 37.795,
    height: 480,
    heading: 28,
    pitch: -18,
    roll: 0,
  },
  clock: "2026-06-22T01:45:00Z",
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
    frames: 16,
  },
});
