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
      expect: "FAIL",
      trackedBy: "NEW-WEBGPU-POINTCLOUD-NORMAL-SHADING-FORMULA-DIVERGES",
      rationale:
        "Measured red at the first captures (Edge 159, the Draco sample): a cross-backend difference of 5.24 % against the 2 % threshold. Both renderers decode the normals and shade by them, by different formulas (NEW-WEBGPU-POINTCLOUD-NORMAL-SHADING-FORMULA-DIVERGES): WebGPU's shading has more contrast than WebGL's (mean lit brightness left / right / top / bottom 47.9 / 70.3 / 78.1 / 43.9 against 52.9 / 65.2 / 72.3 / 50.8). A PASS here means that row was fixed and this record needs updating.",
    },
  ],
  legacyOrder: 10,
  legacyExtraOrder: ["setupFile", "setupParams"],
});
