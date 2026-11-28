// Rig record for the landing cell E-ON-full-orbit: the E-O scene with the
// single-deck specialisation of the cloud march switched on.
//
// @purpose Rig record for the landing cell E-ON-full-orbit: the orbital full disc of orbital-fulldisc-6608km-msaa4-single-deck (2048 square, disc 2,000 px, high tier, single deck, 4x MSAA) value for value, plus the experimental dial for the single-deck specialisation of the cloud march switched on.
// @status ACTIVE
//
// EVERY VALUE IS orbital-fulldisc-6608km-msaa4-single-deck's, including the
// measured disc block, so a disc metric reads this rig exactly as it reads
// E-O's, and the capture differs from E-O only by what the experimental block
// turns on.
//
// WHAT IT TURNS ON. cloudSingleDeckSpecialization (a frame that packs as one
// deck, no light cone, high precision and planet density draws the march
// variant specialised for it; every other frame draws the ordinary march). The
// dial is off by default.
//
// WHO RENDERS IT. `probe-landing-cells.mjs --cells E-ON-full-orbit`. The block
// goes through `lib/landing-cell-stage.mjs`, which reads each dial back from
// the `CloudVolumetrics#experimental` namespace and refuses the page when one
// is not applied.

export default Object.freeze({
  id: "cloud-eon-full-orbit",
  tags: ["cloud"],
  page: "Apps/CesiumViewer/index.html",
  renderers: ["webgpu"],
  description:
    "Single-deck march specialisation on; the orbital full disc of orbital-fulldisc-6608km-msaa4-single-deck at 6,608,426.573 m over the sub-solar point, 2048 square, silhouette 2,000 px across, globe blacked out and imagery removed, weather map off, high tier (96/8 steps), single cloud deck and 4x MSAA.",
  declaredBy: "orbital-fulldisc-6608km-msaa4-single-deck",
  altitudeMetres: 6608426.573306667,
  camera: {
    lon: -94.52486443593966,
    lat: 23.437312983449644,
    height: 6608426.573306667,
    heading: 0,
    pitch: -1.5707963267948966,
    roll: 0,
  },
  clock: "2026-06-21T18:20:00Z",
  dials: {
    cloudCoverage: 0.6,
    cloudDensity: 0.8,
    cloudLayerBottom: 1500,
    cloudLayerTop: 4000,
    cloudWindSpeed: 0,
    cloudWeatherMap: false,
    cloudVolumetricQuality: "high",
    cloudMultiDeck: false,
    msaaSamples: 4,
    globeBaseColor: "rgb(0,0,0)",
    globeEnableLighting: false,
    globeShowWaterEffect: false,
    removeImageryLayers: true,
  },
  experimental: {
    cloudSingleDeckSpecialization: true,
  },
  disc: {
    centreX: 1023.992,
    centreY: 1019.602,
    focalPixels: 1773.6200269505305,
    discRadiusPixels: 1000,
    planetRadiusMetres: 6378137,
    nadirMetresPerPixel: 3725.953965838359,
    limbInFrame: true,
    limbSemiAxesPixels: { x: 999.99, y: 997.26 },
    visiblePeriodBand: { minPx: 3, maxPx: 41 },
  },
  viewport: {
    width: 2048,
    height: 2048,
  },
  readiness: {
    kind: "settleFrames",
    frames: 60,
  },
});
