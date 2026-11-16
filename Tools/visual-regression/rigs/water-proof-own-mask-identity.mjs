// Rig record for the water proof cell E-OWNMASK-id: a terrain that brings its own water mask, every water feature off, main against TIP.
//
// @purpose Rig record for the landing cell E-OWNMASK-id: the camera at (-140, 19.97) 6,000 m up pitched down 0.5 rad over a flat synthetic terrain at 0 m with one 40 m island of radius 2,500 m at (-140, 20) and its own water mask (water everywhere except the island), no water dial at all, both renderers, 1280x720.
// @status ACTIVE
//
// WHY THIS TERRAIN. The synthetic terrain reports `hasWaterMask` and carries a 256x256 mask per tile: 255 (water) everywhere, 0 on the texels of the island. With no water dial set (no global mask, no enhanced ocean, no ocean) the default globe draws that mask through its ordinary water-mask update path, which is the path a terrain with its own mask takes in both trees.
//
// WHAT IT PROVES. This is an identity cell: the page is rendered on main's tree and on TIP and the frames are compared, so a repair to the water code that changes the default globe's water-mask path for a terrain with its own mask shows up as a pixel difference. The cell has no verdict of its own beyond that comparison.
//
// WHAT THE OFFLINE STAND-IN CANNOT PROVE. The terrain is flat with one circular island: it does not carry the mask resolution, tile boundaries or coast shapes of a real terrain service. An identity of two trees on this page says nothing about pages with a water dial on (the other proof cells' rigs).
//
// WHO RENDERS IT. `probe-landing-cells.mjs --cells E-OWNMASK-id`, both renderers.

export default Object.freeze({
  id: "water-proof-own-mask-identity",
  tags: ["water"],
  page: "Apps/CesiumViewer/index.html",
  renderers: ["webgl", "webgpu"],
  description:
    "Camera at (-140, 19.97), 6,000 m up, pitched down 0.5 rad over a flat synthetic terrain with a 40 m island (radius 2,500 m at (-140, 20)) and its own water mask, no water dial set, at 21:00Z on the June solstice: the default globe's water-mask path, main against TIP.",
  declaredBy:
    "the water proof cells of the second water Edge job (lib/landing-water-proof-cells.mjs)",
  camera: {
    lon: -140,
    lat: 19.97,
    height: 6000,
    heading: 0,
    pitch: -0.5,
    roll: 0,
  },
  clock: "2026-06-21T21:00:00Z",
  dials: {
    pinClock: true,
    terrain: {
      kind: "synthetic",
      base: "flat",
      heightMeters: 0,
      plateaus: [
        {
          id: "island",
          lon: -140,
          lat: 20.0,
          radiusMeters: 2500,
          heightAboveBaseMeters: 40,
        },
      ],
      ownWaterMask: "water-except-plateaus",
    },
    imagery: "naturalEarth",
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
