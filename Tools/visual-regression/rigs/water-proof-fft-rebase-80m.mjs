// Rig record for the water proof cell E-FFT-rebase: the FFT ocean's 12 km anchor rebase at (-140, 20), 80 m up, nadir, five poses east of the origin (its true east, which is the ocean patch's frame at the first anchor; the patch carries that frame across the rebase).
//
// @purpose Rig record for the landing cell E-FFT-rebase: nadir at (-140, 20) 80 m up over the ellipsoid, the global water mask and the FFT ocean on, tide off, five poses at the origin and 11,998, 11,999, 12,000.5 and 12,001.5 m east with 30 settled frames and a capture each and a foam-field readback at two of them, WebGPU, 1280x720, 120 settled frames.
// @status ACTIVE
//
// WHY THESE POSES. The ocean keeps a fixed anchor and rebases it when the camera is more than a set distance from it (the cell's pose index 3 is the pose just past 12 km). Poses at 11,998 and 11,999 m are before the rebase, 12,000.5 m is the first pose after it, and 12,001.5 m a second one after it, so the step across the rebase can be compared with the ordinary steps either side of it.
//
// WHAT IT PROVES. The picture must not jump at the rebase: the per-metre change between the two poses that straddle it stays within the cell's ratio of the median of the other steps. The foam field is read back at two of the poses (11,999 and 12,000.5 m), so a foam layer that resets on the rebase is seen in the field, not only in the pixels. The cell's `cascades-alt` page lays non-default cascade lengths over the same poses.
//
// WHAT THE OFFLINE STAND-IN CANNOT PROVE. The terrain is the ellipsoid: no coast, no depth fade over a seabed. The camera is placed at ENU metre offsets with its height held, not flown, so the ocean's per-frame anchor logic sees poses, not a drive (the drive is `water-proof-fft-drive-12km`). The ratio and the cascade residual are provisional until the first run measures them.
//
// WHO RENDERS IT. `probe-landing-cells.mjs --cells E-FFT-rebase`.

export default Object.freeze({
  id: "water-proof-fft-rebase-80m",
  tags: ["water"],
  page: "Apps/CesiumViewer/index.html",
  renderers: ["webgpu"],
  description:
    "Nadir at (-140, 20), 80 m up, over the ellipsoid at 21:00Z on the June solstice, wave epoch pinned, global water mask and FFT ocean on, tide off, posed at the origin and 11,998, 11,999, 12,000.5 and 12,001.5 m east of the origin (its true east, the patch frame's east at the first anchor): the picture must not jump at the 12 km anchor rebase.",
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
      mode: "poses",
      steps: [
        { label: "O", east: 0 },
        { label: "e11998", east: 11998 },
        { label: "e11999", east: 11999 },
        { label: "e12000.5", east: 12000.5 },
        { label: "e12001.5", east: 12001.5 },
      ],
      settleFrames: 30,
      capture: true,
      readback: { field: "foam", atLabels: ["e11999", "e12000.5"] },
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
