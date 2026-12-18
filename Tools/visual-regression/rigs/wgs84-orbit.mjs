// Rig record for the wave-end scene "wgs84-orbit" (scenes.json), the source generateScenesJson() regenerates byte-identically.
//
// @purpose Rig record for the wave-end scene "wgs84-orbit" (scenes.json), the source generateScenesJson() regenerates byte-identically.
// @status ACTIVE
//
// THE CLOCK IS PINNED. The split-screen page's clock stands still at the
// instant the page was built, so an unpinned capture shows the sun, the night
// side and the star field of the moment its run started: two runs of one
// build 35 to 39 minutes apart differed on both renderers alike (2026-12-17:
// wgs84-orbit 67 %, wgs84-close 89 %, mid-distance-12mm 58 %, globe-horizon
// 20 % of pixels).
//
// 2026-06-21T18:00:00Z is the instant of this camera's CesiumViewer-page
// siblings (wgs84-home-orbit, wgs84-close-1mm): the sub-solar point sits near
// 90 W, so the ground under 100 W, 40 N is in a high sun (about 71 degrees)
// and the ground atmosphere this scene covers is read on the lit disc.
// scenes/wgs84-setup.js pins both viewers to setupParams.pinnedTimeIso.

export default Object.freeze({
  id: "wgs84-orbit",
  tags: ["wave-end"],
  url: "http://localhost:8080/Apps/WebGPUTest/split-screen-comparison.html",
  renderers: ["webgl", "webgpu"],
  description:
    "Batch 56 regression coverage — WGS84 EllipsoidTerrainProvider + default Bing aerial at orbit altitude. Before Batch 56 this rendered as black wedges with a mesh-pattern artifact (per-vertex ground atmosphere math). The scene's `setupFile` swaps both viewers to WGS84, then waits for settle. Camera at 20 Mm over North America. The clock is pinned to 2026-06-21T18:00:00Z (sub-solar point near 90 W), so the disc is daylit and the star field stands still on every run.",
  camera: {
    lon: -100,
    lat: 40,
    height: 20000000,
    heading: 0,
    pitch: -1.5707963267948966,
    roll: 0,
  },
  clock: "2026-06-21T18:00:00Z",
  setupFile: "scenes/wgs84-setup.js",
  setupParams: {
    pinnedTimeIso: "2026-06-21T18:00:00Z",
  },
  viewport: {
    width: 1600,
    height: 800,
  },
  readiness: {
    kind: "settleFrames",
    frames: 30,
  },
  legacyOrder: 3,
  legacyExtraOrder: ["setupFile", "setupParams"],
});
