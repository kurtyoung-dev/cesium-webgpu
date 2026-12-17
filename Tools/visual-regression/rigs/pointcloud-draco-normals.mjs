// Rig record for the wave-end scene "pointcloud-draco-normals" (scenes.json), the source generateScenesJson() regenerates byte-identically.
//
// @purpose Rig record for the wave-end scene "pointcloud-draco-normals" (scenes.json): a legacy point cloud whose normals are Draco oct-encoded, drawn and shaded on both renderers.
// @status ACTIVE

export default Object.freeze({
  id: "pointcloud-draco-normals",
  tags: ["wave-end"],
  url: "http://localhost:8080/Apps/WebGPUTest/split-screen-comparison.html",
  renderers: ["webgl", "webgpu"],
  description:
    "NEW-WEBGPU-POINTCLOUD-NORMAL-SHADING-FORMULA-DIVERGES - the scene pointcloud-timedynamic-edl draws, with the Draco sample (Apps/SampleData PointCloudDraco/pointCloudDraco.pnts: Draco positions, colours and oct-encoded normals, around the same RTC centre) in every interval. TimeDynamicPointCloud makes the frame a legacy PointCloud, so both renderers decode its normals on that path (WebGL as czm_octDecode(...).zxy in the vertex shader, WebGPU on the CPU) and shade the points by them (normal shading is on by default). Same style, clock and camera as pointcloud-timedynamic-edl, with eye-dome lighting off, so this scene measures the normals on the ordinary draw; pointcloud-draco-normals-edl measures them under eye-dome lighting.",
  camera: null,
  clock: "2018-07-19T15:18:00Z",
  setupFile: "scenes/subsystem-parity-setup.js",
  setupParams: {
    subsystem: "pointcloud",
    sceneName: "pointcloud-draco-normals",
    pinnedTimeIso: "2018-07-19T15:18:00Z",
    pointCloudFrames: "draco-normals",
    pointCloudEdl: false,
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
      expect: "PASS",
      trackedBy: "NEW-WEBGPU-POINTCLOUD-NORMAL-SHADING-FORMULA-DIVERGES",
      rationale:
        "Measured PASS (Edge 159, the Draco sample): 0.97 % against the 2 % threshold, once the WebGPU point draw shades a normal as the WebGL point cloud does, a Lambert term with a 0.4 floor (it was 0.3 + 0.7 times the Lambert term: 5.24 %). Mean lit brightness left / right / top / bottom: WebGPU 52.7 / 65.3 / 72.3 / 50.7, WebGL 52.9 / 65.2 / 72.3 / 50.8. A FAIL here is a regression of NEW-WEBGPU-POINTCLOUD-NORMAL-SHADING-FORMULA-DIVERGES.",
    },
  ],
  legacyOrder: 10,
  legacyExtraOrder: ["setupFile", "setupParams"],
});
