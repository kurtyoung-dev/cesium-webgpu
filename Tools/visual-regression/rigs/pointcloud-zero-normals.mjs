// Rig record for the wave-end scene "pointcloud-zero-normals" (scenes.json), the source generateScenesJson() regenerates byte-identically.
//
// @purpose Rig record for the wave-end scene "pointcloud-zero-normals" (scenes.json): a legacy point cloud with float normals, half of them zero, drawn and shaded on both renderers.
// @status ACTIVE

export default Object.freeze({
  id: "pointcloud-zero-normals",
  tags: ["wave-end"],
  url: "http://localhost:8080/Apps/WebGPUTest/split-screen-comparison.html",
  renderers: ["webgl", "webgpu"],
  description:
    "NEW-WEBGPU-POINTCLOUD-ZERO-NORMAL-DRAWN-UNSHADED - the scene pointcloud-draco-normals draws, with a frame the setup builds in the page (subsystem-parity-setup.js, frame set zero-normals): 4,096 light grey points on a 3 m sphere around the same RTC centre, with float normals pointing out of the sphere, and every normal on its western half (0, 0, 0), as scanners write for a point without one. WebGL shades a zero normal at the 0.4 ambient floor (the Lambert term of a zero normal is 0); WebGPU must too. The eastern half measures the ordinary shading. Same style, clock and camera as pointcloud-draco-normals, eye-dome lighting off.",
  camera: null,
  clock: "2018-07-19T15:18:00Z",
  setupFile: "scenes/subsystem-parity-setup.js",
  setupParams: {
    subsystem: "pointcloud",
    sceneName: "pointcloud-zero-normals",
    pinnedTimeIso: "2018-07-19T15:18:00Z",
    pointCloudFrames: "zero-normals",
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
      trackedBy: "NEW-WEBGPU-POINTCLOUD-ZERO-NORMAL-DRAWN-UNSHADED",
      rationale:
        "Measured PASS (Edge, both renderers): 0.410 % once WebGPU draws a zero normal in a cloud with normals at the 0.4 floor, as WebGL does, its western half grey as WebGL's. With that fix absent the same scene read 6.52 %, FAIL, the WebGPU western half about 2.5 times brighter. A FAIL here is a regression of NEW-WEBGPU-POINTCLOUD-ZERO-NORMAL-DRAWN-UNSHADED.",
    },
  ],
  legacyOrder: 12,
  legacyExtraOrder: ["setupFile", "setupParams"],
});
