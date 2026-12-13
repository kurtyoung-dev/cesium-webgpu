// Rig record for probe-wave12-multi-biome-matrix.mjs across 8 global biomes on WebGPU and WebGL2.
// @purpose Rig record for probe-wave12-multi-biome-matrix.mjs: 8-biome global matrix at 1024x768 on WebGPU and WebGL2 exercising Wave 12 flight, maritime buoyancy, volumetric plume, and L1 SH probe volumes.
// @status ACTIVE

export default Object.freeze({
  id: "wave12-multi-biome-matrix",
  tags: ["water", "weather", "globe", "cloud"],
  page: "Apps/CesiumViewer/index.html",
  renderers: ["webgpu", "webgl"],
  description:
    "8-biome global verification matrix exercising Wave 12 flight dynamics, maritime buoyancy wakes, volumetric plumes, ambient probe volumes, and regional Oklab parity across WebGPU and WebGL2.",
  camera: {
    lon: -24.5,
    lat: 46.2,
    height: 140,
    heading: 72,
    pitch: -8,
    roll: 0,
  },
  clock: "2026-06-21T14:30:00Z",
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
    frames: 15,
  },
});
