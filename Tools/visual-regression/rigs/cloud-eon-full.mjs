// Rig record for the landing cell E-ON-full: the E-G scene with the
// single-deck specialisation of the cloud march switched on.
//
// @purpose Rig record for the landing cell E-ON-full: the underside noon scene of cloud-underside-noon-cov055 (coverage 0.55, density 0.8, black sky, solar noon) value for value, plus the experimental dial for the single-deck specialisation of the cloud march switched on.
// @status ACTIVE
//
// EVERY VALUE IS cloud-underside-noon-cov055's but the settle: camera, clock,
// dials and viewport are copied, so the capture differs from E-G only by what
// the experimental block turns on.
//
// WHAT IT TURNS ON. cloudSingleDeckSpecialization (a frame that packs as one
// deck, no light cone, high precision and planet density draws the march
// variant specialised for it; every other frame draws the ordinary march). The
// dial is off by default, so E-G reads the ordinary march and this rig reads
// the variant over the same scene.
//
// WHY IT SETTLES 200 FRAMES AND NOT 90. With the specialisation on the clouds
// draw sooner, so a settle counted from the first cloud frame ends sooner in
// the life of the page. The lowest rows of this frame (the near surface below
// the horizon) are still changing then: a capture 90 frames after the first
// cloud frame differs from E-G's in those rows, and one 200 frames after it
// does not. With 200 frames a comparison with E-G reads the march and not
// the settling.
//
// WHO RENDERS IT. `probe-landing-cells.mjs --cells E-ON-full`. The block goes
// through `lib/landing-cell-stage.mjs`, which reads each dial back from the
// `CloudVolumetrics#experimental` namespace and refuses the page when one is
// not applied.

export default Object.freeze({
  id: "cloud-eon-full",
  tags: ["cloud"],
  page: "Apps/CesiumViewer/index.html",
  renderers: ["webgpu"],
  description:
    "Single-deck march specialisation on; the underside noon scene of cloud-underside-noon-cov055 (800 m above (-95, 39) under the deck, heading east and pitched 16 degrees up, solar noon on the June solstice, weather map off, coverage 0.55, density 0.8, sky box, sky atmosphere and sun hidden over a black background, 200 frames at the fixed clock).",
  declaredBy: "cloud-underside-noon-cov055",
  camera: {
    lon: -95,
    lat: 39,
    height: 800,
    heading: 1.5707963267948966,
    pitch: 0.2792526803190927,
    roll: 0,
  },
  clock: "2026-06-21T18:20:00Z",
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
