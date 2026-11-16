// Rig record for the water proof cell E-FFT-column: the water column over one flat seabed (-20 m) at (-140, 20), 40 m up, pitched down 0.6 rad.
//
// @purpose Rig record for the landing cell E-FFT-column: the camera at (-140, 20) 40 m up pitched down 0.6 rad over a flat synthetic seabed at -20 m ellipsoidal height, the ocean vertical datum ELLIPSOID, the global water mask and the FFT ocean on, tide off, WebGPU, 1280x720, 120 settled frames; the cell's eight pages lay the altitude (40 m, 600 m), the globe depth test and the log depth buffer.
// @status ACTIVE
//
// WHY THIS PLACE. The datum ELLIPSOID puts the sea at ellipsoidal height 0 and the flat terrain at -20 m is a seabed 20 m under it, so the column the camera looks through has a fixed 20 m depth at every altitude the cell visits.
//
// WHAT IT PROVES. The water column drawn over the seabed must agree between the default globe depth test and `depthTestAgainstTerrain`, at 40 m and at 600 m, with the log depth buffer on and off: the mean absolute difference of the two pages over the region of interest stays within the cell's threshold. A column whose depth fade reads the wrong depth buffer shows up as a difference at one altitude or in one depth mode.
//
// WHAT THE OFFLINE STAND-IN CANNOT PROVE. The seabed is one flat plane, with no slopes, no shelf and no streamed tile mesh; turbidity and bottom colour of real water are not modelled by the terrain. The threshold is provisional until the Edge job measures it on the repaired water engine and the seat registers it.
//
// WHO RENDERS IT. `probe-landing-cells.mjs --cells E-FFT-column`.

export default Object.freeze({
  id: "water-proof-fft-column-seabed",
  tags: ["water"],
  page: "Apps/CesiumViewer/index.html",
  renderers: ["webgpu"],
  description:
    "Camera at (-140, 20), 40 m up, pitched down 0.6 rad, over a flat synthetic seabed at -20 m with the ocean datum ELLIPSOID at 21:00Z on the June solstice, wave epoch pinned, global water mask and FFT ocean on, tide off: the water column must agree between the default and the terrain depth test.",
  declaredBy:
    "the water proof cells of the second water Edge job (lib/landing-water-proof-cells.mjs)",
  camera: {
    lon: -140,
    lat: 20,
    height: 40,
    heading: 0,
    pitch: -0.6,
    roll: 0,
  },
  clock: "2026-06-21T21:00:00Z",
  dials: {
    pinClock: true,
    waterSimulationEpoch: "2026-06-21T21:00:00Z",
    terrain: { kind: "synthetic", base: "flat", heightMeters: -20 },
    imagery: "naturalEarth",
    waterOceanVerticalDatum: "ELLIPSOID",
    waterTideEnabled: false,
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
