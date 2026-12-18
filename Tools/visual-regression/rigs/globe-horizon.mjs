// Rig record for the wave-end scene "globe-horizon" (scenes.json), the source generateScenesJson() regenerates byte-identically.
//
// @purpose Rig record for the wave-end scene "globe-horizon" (scenes.json), the source generateScenesJson() regenerates byte-identically.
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
// solar noon at -122.4 deg, on the date of globe-default's baselines. This rig now carries that twin's pin itself, so the twin adds no capture of its own; landing-rigs.spec.mjs R9 records that.
// scenes/clock-pin-setup.js pins both viewers to setupParams.pinnedTimeIso.

export default Object.freeze({
  id: "globe-horizon",
  tags: ["wave-end"],
  url: "http://localhost:8080/Apps/WebGPUTest/split-screen-comparison.html",
  renderers: ["webgl", "webgpu"],
  description:
    "Low-angle horizon shot — exercises atmosphere, fog, sky. The clock is pinned to 2026-07-18T20:10:00Z, local solar noon at -122.4 deg, so the sky and the coast are read in daylight on every run.",
  camera: {
    lon: -122.4,
    lat: 37.7,
    height: 80000,
    heading: 0,
    pitch: -0.15,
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
  legacyOrder: 2,
  legacyExtraOrder: ["setupFile", "setupParams"],
});
