// Rig record for the wave-end scene "globe-zoomed-mountain" (scenes.json), the source generateScenesJson() regenerates byte-identically.
//
// @purpose Rig record for the wave-end scene "globe-zoomed-mountain" (scenes.json), the source generateScenesJson() regenerates byte-identically.
// @status ACTIVE
//
// THE CLOCK IS PINNED. The split-screen page's clock stands still at the
// instant the page was built, so an unpinned capture shows the sun, the night
// side and the star field of the moment its run started: two runs of one
// build 35 to 39 minutes apart differed on both renderers alike (2026-12-17:
// wgs84-orbit 67 %, wgs84-close 89 %, mid-distance-12mm 58 %, globe-horizon
// 20 % of pixels).
//
// 2026-07-18T20:10:00Z is the instant of globe-horizon-clock-pinned: local
// solar noon at -122.4 deg, on the date of globe-default's baselines. Yosemite, 2.9 degrees east of it, is then 12 minutes past its own noon.
// scenes/clock-pin-setup.js pins both viewers to setupParams.pinnedTimeIso.

export default Object.freeze({
  id: "globe-zoomed-mountain",
  tags: ["wave-end"],
  url: "http://localhost:8080/Apps/WebGPUTest/split-screen-comparison.html",
  renderers: ["webgl", "webgpu"],
  description:
    "Close zoom on a mountainous region — exercises terrain LOD + lighting. The clock is pinned to 2026-07-18T20:10:00Z, near local solar noon, so the frame is daylit on every run.",
  camera: {
    lon: -119.5383,
    lat: 37.8651,
    height: 12000,
    heading: 0,
    pitch: -0.6,
    roll: 0,
  },
  clock: "2026-07-18T20:10:00Z",
  setupFile: "scenes/clock-pin-setup.js",
  setupParams: {
    pinnedTimeIso: "2026-07-18T20:10:00Z",
  },
  viewport: {
    width: 1600,
    height: 800,
  },
  readiness: {
    kind: "settleFrames",
    frames: 30,
  },
  legacyOrder: 1,
  legacyExtraOrder: ["setupFile", "setupParams"],
});
