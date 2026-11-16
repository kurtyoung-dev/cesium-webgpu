// Rig record for the water proof cell E-FFT-lid-seabed: the FFT core lid over a real seabed (-20 m, datum ELLIPSOID) at (-140, 20), 300 m up, nadir.
//
// @purpose Rig record for the landing cell E-FFT-lid-seabed: nadir at (-140, 20) 300 m up over a flat synthetic seabed at -20 m ellipsoidal height, the ocean vertical datum ELLIPSOID, the global water mask and the FFT ocean on, tide off, WebGPU, 1280x720, 120 settled frames; the cell's pages lay the fragment debug mode themselves.
// @status ACTIVE
//
// WHY THIS PLACE. Over the open Pacific the datum ELLIPSOID puts the sea at ellipsoidal height 0 (the geoid undulation does not enter), so a flat terrain at -20 m is a seabed 20 m under the surface. The camera is 300 m up, nadir, inside the FFT core.
//
// WHAT IT PROVES. Inside the core the sea surface and its skirts are the FFT ocean's to draw, and the seabed must keep drawing beneath the water. The cell renders the same pose plain and with every globe fragment forced red; the red page must DIFFER from the plain page inside the core (a lid that blanked the globe there would leave the seabed pixels equal to the red page's sea).
//
// WHAT THE OFFLINE STAND-IN CANNOT PROVE. The seabed is one flat plane: real bathymetry has slopes, a shelf break and a streamed tile mesh. The force-red mode is WebGPU-only, so there is no WebGL arm. The size of the changed fraction is provisional until the Edge job measures it on the repaired water engine and the seat registers it.
//
// WHO RENDERS IT. `probe-landing-cells.mjs --cells E-FFT-lid-seabed`.

export default Object.freeze({
  id: "water-proof-fft-lid-seabed",
  tags: ["water"],
  page: "Apps/CesiumViewer/index.html",
  renderers: ["webgpu"],
  description:
    "Nadir at (-140, 20), 300 m up, over a flat synthetic seabed at -20 m with the ocean datum ELLIPSOID at 21:00Z on the June solstice, wave epoch pinned, global water mask and FFT ocean on, tide off: the seabed must keep drawing inside the FFT core.",
  declaredBy:
    "the water proof cells of the second water Edge job (lib/landing-water-proof-cells.mjs)",
  camera: {
    lon: -140,
    lat: 20,
    height: 300,
    heading: 0,
    pitch: -1.5707963267948966,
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
