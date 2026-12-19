// Rig record for the shorebreak ribbons seen from low flight off Kauai's north
// shore, the scene of the switch cell E-SW-shorebreak-ribbons-low-flight.
//
// @purpose Rig record for the landing switch cell E-SW-shorebreak-ribbons-low-flight: a camera 110 m over the water at (-159.504, 22.2112), 299 m off the north shore of Kauai as the engine's bundled coastline draws it, looking south at the shore and 20 degrees down, the FFT ocean on over the global water mask, at 22:00Z on the June solstice.
// @status ACTIVE
//
// THE GROUND RIG'S SHORE FROM THE AIR (`shorebreak-kauai-beach-ground`), still
// under the ribbons' ceiling. Read in Node from the engine's assets
// (Assets/WaterMask):
//
//   camera height            110 m (inside -2 .. 140 m)
//   nearest coast segment    299 m, to the south: the segment from
//                            (-159.5081, 22.2082) to (-159.4994, 22.2088) of
//                            ne50mCoastlines.bin, so 20.2 degrees below level
//   camera over              water (outside every land polygon)
//   basin cell (720x360)     ocean membership 1.00, fetch exposure 1.00
//                            (the ribbons need over 0.35)
//
// The FFT ocean is on in the rig itself (`waterOceanEnabled`), so both pages
// of the pair have it and they differ by the ribbons alone. Whether the
// ribbons fall inside the frame is the picture's to say: no browser drew this
// rig when it was written.
//
// WHO RENDERS IT.
// `probe-landing-cells.mjs --cells E-SW-shorebreak-ribbons-low-flight`,
// through `lib/landing-cell-stage.mjs`, the water dials of
// `lib/water-scene-dials.mjs` and the switch dial `switchShorebreakRibbons` of
// `lib/landing-switch-dials.mjs`.

export default Object.freeze({
  id: "shorebreak-kauai-beach-low-flight",
  tags: ["water"],
  page: "Apps/CesiumViewer/index.html",
  renderers: ["webgpu"],
  description:
    "Kauai's north shore from 110 m over the water at (-159.504, 22.2112), 299 m off the shore of the bundled coastline, heading south and pitched 20 degrees down, on the ellipsoid terrain with Natural Earth II imagery at 2026-06-21T22:00:00Z, globalWaterMask, enableEnhancedOcean and the FFT ocean (waterOceanEnabled) on, wave epoch pinned, WebGPU only.",
  declaredBy:
    "shorebreak-kauai-beach-ground (the same shore), raised to low flight",
  camera: {
    lon: -159.504,
    lat: 22.2112,
    height: 110,
    heading: 3.141592653589793,
    pitch: -0.35,
    roll: 0,
  },
  clock: "2026-06-21T22:00:00Z",
  dials: {
    pinClock: true,
    waterSimulationEpoch: "2026-06-21T22:00:00Z",
    terrain: "ellipsoid",
    imagery: "naturalEarth",
    globalWaterMask: true,
    lakeWaterMask: false,
    riverWaterMask: false,
    enableEnhancedOcean: true,
    waterOceanEnabled: true,
  },
  viewport: {
    width: 1280,
    height: 720,
  },
  readiness: {
    kind: "settleFrames",
    frames: 120,
  },
});
