// Rig record for the river flow raster over the St. Lawrence, the scene of the
// switch cell E-SW-river-flow-raster.
//
// @purpose Rig record for the landing switch cell E-SW-river-flow-raster: a camera 1,500 m over the St. Lawrence at (-75.4142, 44.77), where the engine's bundled river is 2,200 m wide, looking downstream (heading 47 degrees) and 35 degrees down, the river mask and flow advection on, at 17:00Z on the June solstice.
// @status ACTIVE
//
// WHAT THE RASTER NEEDS, AND WHAT THIS CAMERA HAS. The flow clipmap rasterizes
// river flow into its inner ring while flow advection is on and the river
// provider is ready, and under a camera lower than 25,000 m it draws that ring
// no more than 3,000 m to each side of the camera. Read in Node from the
// engine's bundled rivers (Assets/WaterMask/ne10mRivers.bin):
//
//   river under the camera   river 484, vertex 4 at (-75.4142, 44.7700), half
//                            width 1,100 m: the asset has none wider between
//                            30 and 49 degrees north, 125 and 70 degrees west
//   downstream heading       47 degrees (to vertex 5 at (-75.2710, 44.8640))
//   camera height            1,500 m (under 25,000 m)
//   frame centre             2,142 m downstream on the ground, inside the
//                            3,000 m ring
//
// BOTH PAGES OF THE PAIR have the river mask (`riverWaterMask`) and flow
// advection (the switch dial `switchFlowAdvection`, carried by the rig) on, so
// they differ by the raster alone. Whether the raster changes the picture is
// the pair's to say: no browser drew this rig when it was written.
//
// WHO RENDERS IT. `probe-landing-cells.mjs --cells E-SW-river-flow-raster`,
// through `lib/landing-cell-stage.mjs` and the switch dials
// `switchFlowAdvection` and `switchRiverFlowRaster` of
// `lib/landing-switch-dials.mjs`.

export default Object.freeze({
  id: "river-flow-raster-st-lawrence",
  tags: ["water"],
  page: "Apps/CesiumViewer/index.html",
  renderers: ["webgpu"],
  description:
    "The St. Lawrence from 1,500 m over its bundled centreline at (-75.4142, 44.77), where it is 2,200 m wide, heading 47 degrees (downstream) and pitched 35 degrees down, on the ellipsoid terrain with Natural Earth II imagery at 2026-06-21T17:00:00Z, globalWaterMask, riverWaterMask, enableEnhancedOcean and flow advection on, wave epoch pinned, WebGPU only.",
  declaredBy:
    "water-coast-50km-rivers (its water dials), moved over a wide river and under the raster's 25 km ceiling",
  camera: {
    lon: -75.4142,
    lat: 44.77,
    height: 1500,
    heading: 0.8203047484373349,
    pitch: -0.6108652381980153,
    roll: 0,
  },
  clock: "2026-06-21T17:00:00Z",
  dials: {
    pinClock: true,
    waterSimulationEpoch: "2026-06-21T17:00:00Z",
    terrain: "ellipsoid",
    imagery: "naturalEarth",
    globalWaterMask: true,
    lakeWaterMask: false,
    riverWaterMask: true,
    enableEnhancedOcean: true,
    switchFlowAdvection: true,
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
