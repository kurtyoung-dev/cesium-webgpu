// Rig record for probe-pipeline-warmup-latency.mjs: the default WebGPU globe with HDR, Bloom, FXAA, and AutoExposure taken through the Wave 9 frame-graph culling and pipeline warmup steps.
//
// @purpose Rig record for probe-pipeline-warmup-latency.mjs: default WebGPU globe at 1024x768 exercising WebGPUPostProcessFrameGraph dead-pass culling, 5-axis transient pooling, and CesiumDebug.pipelineWarmupStats() telemetry.
// @status ACTIVE

export default Object.freeze({
  id: "globe-pipeline-warmup-latency",
  tags: ["globe"],
  page: "Apps/CesiumViewer/index.html",
  renderers: ["webgpu"],
  description:
    "The CesiumViewer default globe on WebGPU at 1024x768 with HDR, Bloom, FXAA, and AutoExposure enabled to verify WebGPUPostProcessFrameGraph dead-pass culling, 5-axis transient pooling, and bounded pipeline warmup latency telemetry.",
  camera: null,
  clock: "2026-06-21T12:00:00Z",
  dials: {
    highDynamicRange: true,
    bloomEnabled: true,
    fxaaEnabled: true,
    autoExposureEnabled: true,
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
