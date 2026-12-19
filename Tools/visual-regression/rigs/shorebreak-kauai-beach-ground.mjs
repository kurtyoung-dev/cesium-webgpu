// Rig record for the shorebreak ribbons seen from just above the water off
// Kauai's north shore, the scene of the switch cell E-SW-shorebreak-ribbons.
//
// @purpose Rig record for the landing switch cell E-SW-shorebreak-ribbons: a camera 12 m over the water at (-159.504, 22.21), 166 m off the north shore of Kauai as the engine's bundled coastline draws it, looking south at the shore and 4 degrees down, the FFT ocean on over the global water mask, at 22:00Z on the June solstice.
// @status ACTIVE
//
// WHAT THE RIBBONS NEED, AND WHAT THIS CAMERA HAS. The ocean primitive draws
// the ribbons around the camera (a strip grid 528 m across) while its camera
// is from 2 m under to 140 m over the sea and the bundled ocean basin grid
// gives the camera's own cell a surf eligibility over 0.35. Read in Node from
// the engine's assets (Assets/WaterMask):
//
//   camera height            12 m (inside -2 .. 140 m)
//   nearest coast segment    166 m, to the south: the segment from
//                            (-159.5081, 22.2082) to (-159.4994, 22.2088) of
//                            ne50mCoastlines.bin, so 4.1 degrees below level
//   camera over              water (outside every land polygon)
//   basin cell (720x360)     ocean membership 1.00, fetch exposure 1.00
//
// ON THE ELLIPSOID DATUM ONLY. The 12 m holds because the rig's terrain is the
// ellipsoid: the stage installs an EllipsoidTerrainProvider for
// `terrain: "ellipsoid"`, the engine resolves the ocean's vertical datum to
// the ellipsoid for that provider (Core/VerticalDatum.js, fromTerrainProvider)
// and the sea stands at height 0, so the camera is 12 m over it. On any other
// terrain the datum is the geoid, and the bundled EGM2008 grid
// (Assets/Geoid/egm2008-0p5deg.i16, bilinear) puts the sea at +14.13 m here:
// the camera would be 2.13 m UNDER the sea, outside the ribbons' -2 m floor,
// and neither page would draw a ribbon. Change the terrain and the height
// must change with it. (The 110 m sibling, shorebreak-kauai-beach-low-flight,
// would stand 95.9 m over a geoid sea, still under the 140 m ceiling.)
//
// The FFT ocean is on in the rig itself (`waterOceanEnabled`), so both pages
// of the pair have it and they differ by the ribbons alone. Whether the
// ribbons fall inside the frame is the picture's to say: no browser drew this
// rig when it was written.
//
// WHO RENDERS IT. `probe-landing-cells.mjs --cells E-SW-shorebreak-ribbons`,
// through `lib/landing-cell-stage.mjs`, the water dials of
// `lib/water-scene-dials.mjs` and the switch dial `switchShorebreakRibbons` of
// `lib/landing-switch-dials.mjs`.

export default Object.freeze({
  id: "shorebreak-kauai-beach-ground",
  tags: ["water"],
  page: "Apps/CesiumViewer/index.html",
  renderers: ["webgpu"],
  description:
    "Kauai's north shore from 12 m over the water at (-159.504, 22.21), 166 m off the shore of the bundled coastline, heading south and pitched 4 degrees down, on the ellipsoid terrain with Natural Earth II imagery at 2026-06-21T22:00:00Z, globalWaterMask, enableEnhancedOcean and the FFT ocean (waterOceanEnabled) on, wave epoch pinned, WebGPU only.",
  declaredBy:
    "water-bookmark-kauai-reef (the same coast and clock), moved to the shore and under the ribbons' 140 m ceiling",
  camera: {
    lon: -159.504,
    lat: 22.21,
    height: 12,
    heading: 3.141592653589793,
    pitch: -0.07,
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
