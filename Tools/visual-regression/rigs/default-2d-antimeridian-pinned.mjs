// Rig record for the 2D antimeridian wrap: the default viewer in 2D at a
// pinned instant, centred one degree west of the antimeridian.
//
// @purpose Rig record for the 2D antimeridian wrap: default-2d-pinned (CesiumViewer's own page, pinned clock 2026-06-21T18:00:00Z, 1280x720, 240 settle frames, the scene mode set to SCENE2D by the landing stage's sceneMode dial, both renderers) with the camera at lon 179, lat 0, height 10,000,000 m, so the antimeridian lies inside the frame and the 2D view renders as two viewport halves.
// @status ACTIVE
//
// WHY THIS RIG EXISTS. In 2D on the infinite-scroll map, a frame that holds
// the antimeridian is drawn in two passes, one on each side of it
// (`execute2DViewportCommands`, `Scene/ViewportExecutor.js`). The frame is
// split only when the eye's projected easting is not 0 and the antimeridian's
// window column falls strictly inside the viewport. `default-2d-pinned` sits
// at lon 0, where the easting is exactly 0, so it always renders one pass and
// cannot exercise anything that differs between the two halves (the per-pass
// camera, the scene framebuffer kept across the halves, the frame's last
// resolve). This rig holds everything of default-2d-pinned but the camera.
//
// THE NUMBERS. `setView2D` (`Scene/CameraHelpers.js`) projects the
// destination and makes the orthographic frustum as wide as the destination
// height: 10,000,000 m across 1280 px. lon 179 projects to an easting of
// 179 / 180 * pi * 6378137 = 19,926,188.9 m, 111,319.5 m short of the map's
// east edge (pi * 6378137 = 20,037,508.3 m), so the antimeridian sits at
// floor(640 * (1 + 111,319.5 / 5,000,000)) = column 654: a first pass over
// columns 0-653 and a second over 654-1279. The frame is 5,625,000 m tall
// (about 25 degrees either side of the equator), all inside the map, so there
// is no off-map margin. `rig-registry.spec.mjs` runs the engine's own
// `execute2DViewportCommands` on this camera and requires the two passes and
// the column.
//
// WHAT IT SHOWS. lon 134 E to 136 W, about 25 S to 25 N: northern Australia,
// New Guinea and the islands west of the line, open Pacific with Hawaii east
// of it. The east half holds little land, so a pixel-identity reading there is
// less sensitive than one over a continent.
//
// WHO RENDERS IT. The landing probe renders a rig only through a cell of
// `lib/landing-cell-table.mjs`; a cell beside E-ID-2d that names this rig is
// what makes it capturable.

export default Object.freeze({
  id: "default-2d-antimeridian-pinned",
  tags: ["saved-view"],
  page: "Apps/CesiumViewer/index.html",
  renderers: ["webgl", "webgpu"],
  description:
    "default-2d-pinned with the camera at lon 179, lat 0, height 10,000,000 m: the 2D map at the pinned instant 2026-06-21T18:00:00Z, 1280x720, both renderers, with the antimeridian at window column 654, so the frame renders as two viewport halves.",
  declaredBy:
    "default-2d-pinned (camera moved to lon 179, height 10,000,000 m so the 2D view wraps the antimeridian)",
  camera: {
    lon: 179,
    lat: 0,
    height: 10000000,
    heading: 0,
    pitch: -Math.PI / 2,
    roll: 0,
  },
  clock: "2026-06-21T18:00:00Z",
  dials: { sceneMode: "SCENE2D" },
  viewport: {
    width: 1280,
    height: 720,
  },
  readiness: {
    kind: "settleFrames",
    frames: 240,
  },
});
