// Rig record for the landing identity cell E-ID-cumulus: four cumulus
// billboards of one CloudCollection over black.
//
// @purpose Rig record for the landing cell E-ID-cumulus: one CloudCollection in its default billboard mode holding four cumulus clouds of 1500 x 900 m at 1500 m, 5.5 km north of a camera at 1500 m over (-98, 39.95) looking north level, globe, sky box, sky atmosphere, sun and moon hidden over black (the view of cloud-billboard-u1-scaffold), the clock pinned, 1280x720, both renderers.
// @status ACTIVE
//
// WHO RENDERS IT. `probe-landing-cells.mjs --cells E-ID-cumulus`, through the
// `cumulusClouds` subject dial of `lib/landing-subject-dials.mjs`; the cell's
// control page lays `null` over the dial, so the probe's variant-control diff
// says how much of the frame the clouds draw.
//
// WHY A RIG OF ITS OWN. `cloud-billboard-u1-scaffold` hides the same scene
// elements over black but declares no clouds (its probe added them in the
// page), and its record is pinned in the cloud stage's payload fixture, so a
// dial added there would move that fixture. This rig keeps its show dials and
// declares the clouds as data.
//
// THE CLOCK IS PINNED. The cloud shading reads the sun direction, so two runs
// started minutes apart would light the clouds differently.

export default Object.freeze({
  id: "cumulus-billboards-pinned",
  tags: ["saved-view"],
  page: "Apps/CesiumViewer/index.html",
  renderers: ["webgl", "webgpu"],
  description:
    "Four cumulus clouds of 1500 by 900 m at 1500 m in one CloudCollection in billboard mode, 5.5 km north of a camera at 1500 m over (-98, 39.95) looking north level, globe, sky box, sky atmosphere, sun and moon hidden over black, clock pinned to 2026-06-21T18:00:00Z, 1280x720, both renderers.",
  declaredBy: "cloud-billboard-u1-scaffold (the show dials)",
  camera: {
    lon: -98,
    lat: 39.95,
    height: 1500,
    heading: 0,
    pitch: 0,
    roll: 0,
  },
  clock: "2026-06-21T18:00:00Z",
  dials: {
    globeShow: false,
    skyBoxShow: false,
    skyAtmosphereShow: false,
    sunShow: false,
    moonShow: false,
    backgroundColor: "rgb(0,0,0)",
    cumulusClouds: {
      clouds: [
        {
          lon: -98.03,
          lat: 40,
          height: 1500,
          scale: [1500, 900],
          maximumSize: [1500, 900, 600],
          slice: 0.36,
          brightness: 1,
        },
        {
          lon: -98.01,
          lat: 40,
          height: 1700,
          scale: [1500, 900],
          maximumSize: [1500, 900, 600],
          slice: 0.36,
          brightness: 1,
        },
        {
          lon: -97.99,
          lat: 40,
          height: 1400,
          scale: [1500, 900],
          maximumSize: [1500, 900, 600],
          slice: 0.36,
          brightness: 1,
        },
        {
          lon: -97.97,
          lat: 40,
          height: 1600,
          scale: [1500, 900],
          maximumSize: [1500, 900, 600],
          slice: 0.36,
          brightness: 1,
        },
      ],
    },
  },
  viewport: {
    width: 1280,
    height: 720,
  },
  readiness: {
    kind: "settleFrames",
    frames: 60,
  },
});
