// Rig record for the landing cell E-ON-full-night: the E-G-night scene with the
// single-deck specialisation of the cloud march switched on.
//
// @purpose Rig record for the landing cell E-ON-full-night: the night scene of cloud-underside-night-cov055 (coverage 0.55, density 0.8, black sky, local solar midnight) value for value but for a 200-frame settle, plus the experimental dial for the single-deck specialisation of the cloud march switched on.
// @status ACTIVE
//
// EVERY VALUE IS cloud-underside-night-cov055's but the settle, so the capture
// differs from E-G-night only by what the experimental block turns on.
//
// WHAT IT TURNS ON. cloudSingleDeckSpecialization (a frame that packs as one
// deck, no light cone, high precision and planet density draws the march
// variant specialised for it; every other frame draws the ordinary march). The
// dial is off by default.
//
// WHY IT SETTLES 200 FRAMES AND NOT 90. With the specialisation on the clouds
// draw sooner, so a settle counted from the first cloud frame ends sooner in
// the life of the page. The lowest rows of this unlit frame (the near surface
// below the horizon) are still changing then: a capture 90 frames after the
// first cloud frame differs from E-G-night's in those rows, the same way on
// every run, and one 200 frames after it does not. With 200 frames a
// comparison with E-G-night reads the march and not the settling.
//
// WHO RENDERS IT. `probe-landing-cells.mjs --cells E-ON-full-night`. The block
// goes through `lib/landing-cell-stage.mjs`, which reads each dial back from
// the `CloudVolumetrics#experimental` namespace and refuses the page when one
// is not applied.

export default Object.freeze({
  id: "cloud-eon-full-night",
  tags: ["cloud"],
  page: "Apps/CesiumViewer/index.html",
  renderers: ["webgpu"],
  description:
    "Single-deck march specialisation on; the night sibling of cloud-underside-noon-cov055 (800 m above (-95, 39) under the deck, heading east and pitched 16 degrees up, local solar midnight on the June solstice, weather map off, coverage 0.55, density 0.8, sky box, sky atmosphere and sun hidden over a black background, 200 frames at the fixed clock).",
  declaredBy: "cloud-underside-night-cov055 (settle lengthened to 200 frames)",
  camera: {
    lon: -95,
    lat: 39,
    height: 800,
    heading: 1.5707963267948966,
    pitch: 0.2792526803190927,
    roll: 0,
  },
  clock: "2026-06-21T06:20:00Z",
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
  experimental: {
    cloudSingleDeckSpecialization: true,
  },
  viewport: {
    width: 1024,
    height: 768,
  },
  readiness: {
    kind: "settleFrames",
    frames: 200,
  },
});
