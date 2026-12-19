// Rig record for the moonlit sibling of `cloud-underside-night-cov055` under a
// crescent Moon, the scene of the switch cell E-SW-moonlight-crescent.
//
// @purpose Rig record for the landing switch cell E-SW-moonlight-crescent: the cloud-underside-night-cov055 scene (800 m under the deck at (-95, 39), coverage 0.55, density 0.8, black sky) with only the clock moved to 2026-02-21T01:40:00Z, when the Sun is 19.9 degrees below the horizon, the Moon 23.2 degrees above it and 14.6 % lit.
// @status ACTIVE
//
// ONLY THE CLOCK DIFFERS FROM THE NIGHT RIG. At this clock, from the engine's
// own ephemeris (Simon1994PlanetaryPositions for the Sun and the Moon in the
// inertial frame, Transforms.computeTemeToPseudoFixedMatrix, the geodetic
// normal at the camera):
//
//   Sun elevation   -19.9 degrees (below astronomical twilight, -18)
//   Moon elevation  +23.2 degrees
//   Moon lit         14.6 % (0.5 * (1 - cos) of the Sun-Earth-Moon angle, as
//                    Scene/Moon.js computes the phase fraction)
//
// THE THINNEST CRESCENT THIS PLACE HAS IN 2026 with the Sun 18 degrees down
// and the Moon 20 degrees up: of the 6,266 ten-minute instants of the year
// that meet both, none is less lit. A Moon 20 degrees above a Sun 18 degrees
// below is about 38 degrees or more from it, which is 10.6 % lit at the least
// (0.5 * (1 - cos 38)), so no place goes far under this rig's value.
//
// Under the engine's phase law (Scene/MoonPhaseBrightness.ts) this Moon gives
// about 1.3 % of the full cell's light (0.0113 against 0.884 of the moon
// intensity), so the cell is read against E-SW-moonlight: a pair near 0
// changed pixels here is the law, not a dead dial.
//
// WHO RENDERS IT. `probe-landing-cells.mjs --cells E-SW-moonlight-crescent`,
// through `lib/landing-cell-stage.mjs` and the switch dial `switchMoonlight`
// of `lib/landing-switch-dials.mjs`.

export default Object.freeze({
  id: "cloud-underside-moonlit-crescent-cov055",
  tags: ["cloud"],
  page: "Apps/CesiumViewer/index.html",
  renderers: ["webgpu"],
  description:
    "cloud-underside-night-cov055 under a crescent Moon: camera 800 m above (-95, 39) under the deck, heading east and pitched 16 degrees up, at 2026-02-21T01:40:00Z (Sun -19.9 degrees, Moon +23.2 degrees and 14.6 % lit); sky box, sky atmosphere and sun hidden over a black background; weather map off, coverage 0.55, density 0.8; the viewer's own render loop stopped and 90 frames rendered at the fixed clock.",
  declaredBy: "cloud-underside-night-cov055 (clock moved to a crescent Moon)",
  camera: {
    lon: -95,
    lat: 39,
    height: 800,
    heading: 1.5707963267948966,
    pitch: 0.2792526803190927,
    roll: 0,
  },
  clock: "2026-02-21T01:40:00Z",
  dials: {
    cloudCoverage: 0.55,
    cloudDensity: 0.8,
    cloudWeatherMap: false,
    skyBoxShow: false,
    skyAtmosphereShow: false,
    sunShow: false,
    backgroundColor: "rgb(0,0,0)",
    useDefaultRenderLoop: false,
  },
  viewport: {
    width: 1024,
    height: 768,
  },
  readiness: {
    kind: "settleFrames",
    frames: 90,
  },
});
