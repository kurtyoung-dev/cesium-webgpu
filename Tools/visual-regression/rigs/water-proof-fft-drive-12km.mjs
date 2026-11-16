// Rig record for the water proof cell E-FFT-drive: a 12.5 km drive along the origin's true east at (-140, 20), 80 m up, nadir, 750 frames.
//
// @purpose Rig record for the landing cell E-FFT-drive: nadir at (-140, 20) 80 m up over the ellipsoid, the global water mask and the FFT ocean on, tide off, then a straight drive 12,500 m east over 750 frames with an ocean census on every frame, WebGPU, 1280x720, 120 settled frames.
// @status ACTIVE
//
// WHY A DRIVE. The pose rig (`water-proof-fft-rebase-80m`) places the camera and settles; here the camera moves a little every frame, across the 12 km mark at which the ocean rebases its anchor, so the ocean's per-frame logic runs through the rebase the way a user's flight runs through it.
//
// WHAT IT PROVES. On every one of the 750 frames the FFT ocean must be active (the frame-state flag on a tree that has it, the ocean command in the frame's command list otherwise): no frame of the drive may lose the ocean. The cell's verdict is the census of those frames.
//
// WHAT THE OFFLINE STAND-IN CANNOT PROVE. The terrain is the ellipsoid, so no terrain tile streams in during the drive and the globe's own load never competes with the ocean; the census says the ocean was commanded each frame, not that the frames looked right (the pose rig's captures read that). A frame is a widget frame at the frozen clock, not a timed frame.
//
// WHO RENDERS IT. `probe-landing-cells.mjs --cells E-FFT-drive`.

export default Object.freeze({
  id: "water-proof-fft-drive-12km",
  tags: ["water"],
  page: "Apps/CesiumViewer/index.html",
  renderers: ["webgpu"],
  description:
    "Nadir at (-140, 20), 80 m up, over the ellipsoid at 21:00Z on the June solstice, wave epoch pinned, global water mask and FFT ocean on, tide off, driven 12,500 m along the origin's true east over 750 frames: the ocean must be commanded on every frame.",
  declaredBy:
    "the water proof cells of the second water Edge job (lib/landing-water-proof-cells.mjs)",
  camera: {
    lon: -140,
    lat: 20,
    height: 80,
    heading: 0,
    pitch: -1.5707963267948966,
    roll: 0,
  },
  clock: "2026-06-21T21:00:00Z",
  dials: {
    pinClock: true,
    waterSimulationEpoch: "2026-06-21T21:00:00Z",
    terrain: "ellipsoid",
    imagery: "naturalEarth",
    globalWaterMask: true,
    lakeWaterMask: false,
    riverWaterMask: false,
    enableEnhancedOcean: true,
    waterOceanEnabled: true,
    waterTideEnabled: false,
    cameraSteps: {
      mode: "drive",
      drive: { east: 12500, frames: 750 },
      settleFrames: 30,
      capture: true,
    },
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
