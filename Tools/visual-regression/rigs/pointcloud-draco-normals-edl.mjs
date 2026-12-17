// Rig record for the wave-end scene "pointcloud-draco-normals-edl" (scenes.json), the source generateScenesJson() regenerates byte-identically.
//
// @purpose Rig record for the wave-end scene "pointcloud-draco-normals-edl" (scenes.json): the legacy Draco point cloud with normals, drawn under eye-dome lighting on both renderers.
// @status ACTIVE

export default Object.freeze({
  id: "pointcloud-draco-normals-edl",
  tags: ["wave-end"],
  url: "http://localhost:8080/Apps/WebGPUTest/split-screen-comparison.html",
  renderers: ["webgl", "webgpu"],
  description:
    "NEW-WEBGPU-POINTCLOUD-NORMAL-SHADING-FORMULA-DIVERGES - the scene pointcloud-draco-normals draws, with eye-dome lighting on as in pointcloud-timedynamic-edl. Under eye-dome lighting both renderers redraw the points into an off-screen target: WebGL with a shader derived from the cloud's own program, WebGPU through its point draw shader compiled for the eye-dome targets, so on both the points keep their normal shading and style.",
  camera: null,
  clock: "2018-07-19T15:18:00Z",
  setupFile: "scenes/subsystem-parity-setup.js",
  setupParams: {
    subsystem: "pointcloud",
    sceneName: "pointcloud-draco-normals-edl",
    pinnedTimeIso: "2018-07-19T15:18:00Z",
    pointCloudFrames: "draco-normals",
    pointCloudEdl: true,
  },
  viewport: {
    width: 1600,
    height: 800,
  },
  readiness: {
    kind: "settleFrames",
    frames: 30,
  },
  expectedMismatch: [
    {
      gate: "crossBackend",
      expect: "FAIL",
      trackedBy: "NEW-WEBGPU-POINTCLOUD-NORMAL-SHADING-FORMULA-DIVERGES",
      rationale:
        "Measured red: with WebGPU's eye-dome redraw drawing through the point draw shader, the cross-backend difference is 4.79 % against the 2 % threshold (8.00 % when that redraw had no normals). What remains is the shading-formula difference that pointcloud-draco-normals shows with eye-dome lighting off (NEW-WEBGPU-POINTCLOUD-NORMAL-SHADING-FORMULA-DIVERGES): WebGPU's lit side follows WebGL's with more contrast (mean lit brightness left / right / top / bottom 49.4 / 75.4 / 83.6 / 45.4 against 55.5 / 69.7 / 77.1 / 53.0). A PASS here means that row was fixed and this record needs updating.",
    },
  ],
  legacyOrder: 11,
  legacyExtraOrder: ["setupFile", "setupParams"],
});
