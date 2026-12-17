// Rig record for the water proof cell E-FFT-relief: a flat synthetic land 50 m ABOVE the sea at (-140, 20), the camera 600 m up pitched down 0.6 rad.
//
// @purpose Rig record for the landing cell E-FFT-relief: the camera at (-140, 20) 600 m up pitched down 0.6 rad over a flat synthetic terrain at +50 m ellipsoidal height, the ocean vertical datum ELLIPSOID (the sea at 0 m, so the land stands 50 m above the water at every point of the frame), the global water mask and the FFT ocean on, tide off, WebGPU, 1280x720, 120 settled frames; the cell's 32 force-red pages lay the camera height (600 m, 5 km), the globe depth test, the log depth buffer, the ocean on and off and, for the positive control, the column rig's seabed at -20 m.
// @status ACTIVE
//
// WHY THIS PLACE. The column rig's place, clock and wave epoch (rigs/water-proof-fft-column-seabed.mjs) with the terrain raised: the datum ELLIPSOID puts the sea at ellipsoidal height 0 and the flat terrain at +50 m stands above it everywhere, while the global water mask reads open Pacific there, so the coast mask does not keep the water off the land: only the ocean's depth and terrain tests can. Both camera heights are above the refraction-capture altitude (450 m).
//
// WHAT IT PROVES. With the globe painted red, the frame with the FFT ocean on must equal the frame with it off: no ocean pixel is drawn over terrain that rises above the water, at 600 m and 5 km, with the log depth buffer on and off, under the default depth test and `depthTestAgainstTerrain`. The same pages over the seabed (-20 m) are the positive control: there the ocean must be seen, or that setting's land frame is not judged.
//
// WHAT THE OFFLINE STAND-IN CANNOT PROVE. The land is one flat plane 50 m up, with no coast, no slope and no streamed tile mesh: land that stands less than 50 m above the water, or that meets it at a shore, is not staged. The thresholds are provisional until the Edge job measures them and the seat registers them.
//
// WHO RENDERS IT. `probe-landing-cells.mjs --cells E-FFT-relief`.

export default Object.freeze({
  id: "water-proof-fft-relief-land",
  tags: ["water"],
  page: "Apps/CesiumViewer/index.html",
  renderers: ["webgpu"],
  description:
    "Camera at (-140, 20), 600 m up, pitched down 0.6 rad, over a flat synthetic land at +50 m with the ocean datum ELLIPSOID (the sea at 0 m) at 21:00Z on the June solstice, wave epoch pinned, global water mask and FFT ocean on, tide off: no ocean pixel may be drawn over the land.",
  declaredBy:
    "the water proof cells of the second water Edge job (lib/landing-water-proof-cells.mjs)",
  camera: {
    lon: -140,
    lat: 20,
    height: 600,
    heading: 0,
    pitch: -0.6,
    roll: 0,
  },
  clock: "2026-06-21T21:00:00Z",
  dials: {
    pinClock: true,
    waterSimulationEpoch: "2026-06-21T21:00:00Z",
    terrain: { kind: "synthetic", base: "flat", heightMeters: 50 },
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
