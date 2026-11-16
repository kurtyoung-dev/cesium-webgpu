// Rig record for the frame-sequence water proof cells (E-SEQ-*): the E-FFT-column seabed (-20 m) at (-140, 20), 40 m up, pitched down 0.6 rad, settled for one frame only.
//
// @purpose Rig record for the landing cells E-SEQ-F1, E-SEQ-E3, E-SEQ-F2, E-SEQ-F2-back and E-SEQ-OVERLAY (lib/landing-water-sequence-cells.mjs): the camera at (-140, 20) 40 m up pitched down 0.6 rad over a flat synthetic seabed at -20 m ellipsoidal height, the ocean vertical datum ELLIPSOID, the global water mask, the enhanced ocean and the FFT ocean on, tide off, the wave epoch pinned, WebGPU, 1280x720, one settle frame; the cells' pages lay the open-water pose (the ellipsoid, nadir 600 m), the debug views, the translucency, the wireframe overlay and each page's frame sequence.
// @status ACTIVE
//
// WHY ONE SETTLE FRAME. The frame sequence renders and captures its own frames (lib/frame-sequence-steps.mjs); a cell that does not wait for pending pipelines (E-SEQ-E3's cold start, E-SEQ-OVERLAY's page-load overlay) starts its sequence right after the probe's start-up measure, inside the stage's compile window. A cell that waits for pending pipelines starts it after the wait either way.
//
// WHY THIS PLACE. The same as water-proof-fft-column-seabed: the datum ELLIPSOID puts the sea at ellipsoidal height 0 and the flat terrain at -20 m is a seabed 20 m under it, so the column the camera looks through has a fixed 20 m depth; at 40 m, pitched down 0.6 rad, the whole frame lies within about 140 m of the camera, inside the FFT core.
//
// WHAT IT PROVES. Nothing by itself: the cells' proof (lib/landing-water-proof-sequence.mjs) classifies each frame of the column by the column reading of E-FFT-column against a kept (globe hidden) and a lidded (production, settled) reference page of the same pose.
//
// WHAT THE OFFLINE STAND-IN CANNOT PROVE. The seabed is one flat plane with no slope, shelf or streamed tile mesh; the probe's start-up measure renders the first frames before any step, so the cold start's very first frames are not captured.
//
// WHO RENDERS IT. `probe-landing-cells.mjs --cells E-SEQ-F1` (and the other E-SEQ cells).

export default Object.freeze({
  id: "water-proof-seq-column-seabed",
  tags: ["water"],
  page: "Apps/CesiumViewer/index.html",
  renderers: ["webgpu"],
  description:
    "Camera at (-140, 20), 40 m up, pitched down 0.6 rad, over a flat synthetic seabed at -20 m with the ocean datum ELLIPSOID at 21:00Z on the June solstice, wave epoch pinned, global water mask, enhanced ocean and FFT ocean on, tide off, one settle frame: the frame-sequence cells watch every frame of this page across a change.",
  declaredBy:
    "the frame-sequence water proof cells (lib/landing-water-sequence-cells.mjs)",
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
    frames: 1,
  },
});
