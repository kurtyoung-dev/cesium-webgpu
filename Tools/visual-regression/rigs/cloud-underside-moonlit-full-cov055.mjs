// Rig record for the moonlit sibling of `cloud-underside-night-cov055` under a
// full Moon, the scene of the switch cell E-SW-moonlight.
//
// @purpose Rig record for the landing switch cell E-SW-moonlight: the cloud-underside-night-cov055 scene (800 m under the deck at (-95, 39), coverage 0.55, density 0.8, black sky) with only the clock moved to 2026-06-30T06:20:00Z, when the Sun is 27.8 degrees below the horizon, the Moon 23.2 degrees above it and 99.8 % lit.
// @status ACTIVE
//
// ONLY THE CLOCK DIFFERS FROM THE NIGHT RIG, whose Moon is 5.9 degrees below
// the horizon (so nothing there is lit by it). At this clock, from the engine's
// own ephemeris (Simon1994PlanetaryPositions for the Sun and the Moon in the
// inertial frame, Transforms.computeTemeToPseudoFixedMatrix, the geodetic
// normal at the camera):
//
//   Sun elevation   -27.8 degrees (below astronomical twilight, -18)
//   Moon elevation  +23.2 degrees
//   Moon lit         99.8 % (0.5 * (1 - cos) of the Sun-Earth-Moon angle, as
//                    Scene/Moon.js computes the phase fraction)
//
// So the Moon is the only light on the deck, and the pair of pages that
// differ by `enableMoonLight` alone shows what it lights.
//
// WHO RENDERS IT. `probe-landing-cells.mjs --cells E-SW-moonlight`, through
// `lib/landing-cell-stage.mjs` (the `cloud*` dials through the cloud probe
// harness, the show dials and the background on the scene) and the switch
// dial `switchMoonlight` of `lib/landing-switch-dials.mjs`.

export default Object.freeze({
  id: "cloud-underside-moonlit-full-cov055",
  tags: ["cloud"],
  page: "Apps/CesiumViewer/index.html",
  renderers: ["webgpu"],
  description:
    "cloud-underside-night-cov055 under a full Moon: camera 800 m above (-95, 39) under the deck, heading east and pitched 16 degrees up, at 2026-06-30T06:20:00Z (Sun -27.8 degrees, Moon +23.2 degrees and 99.8 % lit); sky box, sky atmosphere and sun hidden over a black background; weather map off, coverage 0.55, density 0.8; the viewer's own render loop stopped and 90 frames rendered at the fixed clock.",
  declaredBy: "cloud-underside-night-cov055 (clock moved to a full Moon)",
  camera: {
    lon: -95,
    lat: 39,
    height: 800,
    heading: 1.5707963267948966,
    pitch: 0.2792526803190927,
    roll: 0,
  },
  clock: "2026-06-30T06:20:00Z",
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
