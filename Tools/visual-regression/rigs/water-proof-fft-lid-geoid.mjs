// Rig record for the water proof cell E-FFT-lid-geoid: the FFT core lid over a geoid sea at (78, 2), 300 m above the sea, nadir, globe fragments forced red.
//
// @purpose Rig record for the landing cell E-FFT-lid-geoid: nadir at (78, 2) 300 m above a synthetic geoid sea (ellipsoidal height N + 300 m, N = -103.53 m), the global water mask and the FFT ocean on, tide off, every globe fragment forced red, WebGPU, 1280x720, 120 settled frames.
// @status ACTIVE
//
// WHY THIS PLACE. At (78, 2) the geoid undulation N is -103.53 m, so the sea surface sits 103.53 m BELOW the ellipsoid. A lid that clips the globe against a sea at ellipsoidal height 0 draws the wrong boundary here by exactly that amount; the geoid sea puts the camera (N + 300 m = 196.47 m on the ellipsoid) 300 m above the real sea, so the whole nadir frame is inside the FFT core. N is the literal -103.53 m (the EGM2008 grid sampled at (78, 2) and rounded to 0.01 m); the rig spec pins it against the bake.
//
// WHAT IT PROVES. With every globe fragment forced red (`globeFragmentDebug: "force-red"`), no red pixel may survive below the core's projected boundary row: the FFT ocean owns the frame and the globe must not draw under it. The cell's second page (`ellipsoid-red`) lays the ellipsoid terrain and a height of 300 m: the same proof on the ellipsoid, where N does not enter.
//
// WHAT THE OFFLINE STAND-IN CANNOT PROVE. The terrain is the kit's synthetic geoid sea (a heightmap of N), not streamed bathymetry; real tiles carry coastlines, skirts and a tile mesh the stand-in does not. The force-red mode is a WebGPU-only globe fragment mode, so there is no WebGL arm.
//
// WHO RENDERS IT. `probe-landing-cells.mjs --cells E-FFT-lid-geoid`.

export default Object.freeze({
  id: "water-proof-fft-lid-geoid",
  tags: ["water"],
  page: "Apps/CesiumViewer/index.html",
  renderers: ["webgpu"],
  description:
    "Nadir at (78, 2), 300 m above a synthetic geoid sea (N = -103.53 m, camera at 196.47 m on the ellipsoid) at 06:30Z on the June solstice, wave epoch pinned, global water mask and FFT ocean on, tide off, every globe fragment forced red: no red may remain below the FFT core's boundary.",
  declaredBy:
    "the water proof cells of the second water Edge job (lib/landing-water-proof-cells.mjs)",
  camera: {
    lon: 78,
    lat: 2,
    // N + 300 m: N = -103.53 m at (78, 2).
    height: 196.47,
    heading: 0,
    pitch: -1.5707963267948966,
    roll: 0,
  },
  clock: "2026-06-21T06:30:00Z",
  dials: {
    pinClock: true,
    waterSimulationEpoch: "2026-06-21T06:30:00Z",
    terrain: { kind: "synthetic", base: "geoidSea" },
    imagery: "naturalEarth",
    globalWaterMask: true,
    lakeWaterMask: false,
    riverWaterMask: false,
    enableEnhancedOcean: true,
    waterOceanEnabled: true,
    waterTideEnabled: false,
    globeFragmentDebug: "force-red",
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
