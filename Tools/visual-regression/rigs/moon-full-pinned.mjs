// Rig record for the landing identity cell E-ID-moon: the full Moon framed
// from the ground over black, at a pinned clock.
//
// @purpose Rig record for the landing cell E-ID-moon: a camera 1000 m over (0, -15) turned to the Moon at 2026-06-30T00:00:00Z (elevation 77.5 degrees, 176 degrees from the Sun, so nearly full) with a 3 degree field of view, so the Moon is about 213 pixels across a 1280x720 frame, left of centre; globe, sky box, sky atmosphere and sun hidden over black, both renderers.
// @status ACTIVE
//
// WHO RENDERS IT. `probe-landing-cells.mjs --cells E-ID-moon`. The cell's
// control page hides the Moon (`moonShow: false`), so the probe's
// variant-control diff says how much of the frame the Moon draws, and with a
// base report the identity census compares the Moon's requests, textures and
// pipelines page by page.
//
// WHY THIS CAMERA. An identity page holds the viewer's render loop before its
// first frame, so the Moon's resources reach a page's census only when the
// pinned camera and clock put the Moon in view. The heading and pitch were
// computed to point at the Moon's centre as the engine places it with no ICRF
// data loaded (the CesiumViewer page loads none): `Simon1994PlanetaryPositions`'
// lunar position at the clock, rotated by `CelestialFrameTransforms`'
// TEME-to-pseudo-fixed matrix, seen from the camera's geodetic position. On
// both renderers the Moon's centre falls at about (479, 360), 161 pixels
// (0.38 degrees) left of the frame's centre and level with it: inside the
// frame with 373 pixels to spare, which is all the census needs; the cause of
// the offset is not traced. At that clock the Moon is 405,363 km from the
// Earth's centre and 399,136 km from the camera, so 0.499 degrees across;
// with the 3 degree field of view (horizontal, the frame being wider than
// tall) that is about 213 pixels, and 213 were measured.
//
// THE CLOCK IS PINNED. The Moon's place, phase and lighting all follow the
// clock.

export default Object.freeze({
  id: "moon-full-pinned",
  tags: ["saved-view"],
  page: "Apps/CesiumViewer/index.html?offline=true",
  renderers: ["webgl", "webgpu"],
  description:
    "The full Moon from 1000 m over (0, -15) at 2026-06-30T00:00:00Z, the camera turned to it (the Moon left of centre) with a 3 degree field of view, globe, sky box, sky atmosphere and sun hidden over black, offline page (no terrain stream, no imagery), 1280x720, both renderers.",
  camera: {
    lon: 0,
    lat: -15,
    height: 1000,
    heading: 3.086013,
    pitch: 1.35309,
    roll: 0,
    fov: 3,
  },
  clock: "2026-06-30T00:00:00Z",
  dials: {
    terrain: "ellipsoid",
    imagery: "none",
    globeShow: false,
    skyBoxShow: false,
    skyAtmosphereShow: false,
    sunShow: false,
    backgroundColor: "rgb(0,0,0)",
  },
  viewport: {
    width: 1280,
    height: 720,
  },
  readiness: {
    kind: "settleFrames",
    frames: 240,
  },
});
