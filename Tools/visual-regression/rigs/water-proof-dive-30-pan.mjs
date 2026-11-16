// Rig record for the water proof cell E-DIVE-30: a dive with the submersible lamp, panned east 0 to 8 m at a frozen clock and a pinned wave epoch.
//
// @purpose Rig record for the landing cell E-DIVE-30: the camera at (-140, 20) 10 m up pitched down 0.35 rad over the ellipsoid, collision off, a 30 m dive depth and the submersible lamp on, the wave epoch pinned to the rig clock, five poses panned 0, 2, 4, 6 and 8 m east with 30 settled frames and a capture each, both renderers, 1280x720; the cell's variant pages take the same walk with the lamp off and at a 200 m dive depth.
// @status ACTIVE
//
// WHY THIS SETUP. The dive depth (`waterDiveDepthMeters`, applied after `waterDisableCollision`) lets the camera go under the sea, and the submersible lamp lights the water around it. A small pan across a frozen clock should move the lit region's pixels but not change its brightness.
//
// WHAT IT PROVES. The cell takes every pose with the lamp on and off (its variant pages): the lamp's own contribution to the region of interest (the frame's centre box), on minus off, must not flicker across the five poses. A lamp whose intensity follows the sub-metre camera position reads as a range above the cell's threshold. The region's own mean is not the lamp's: the globe's submerged seabed is world-locked, so a pan moves it through the region on every page alike, and each page's own range is a reading only. Where the lamp is not drawn (it is not at 30 m: the abyssal layer that holds the lamp cones opens with the dive depth between 35 m and 140 m in water no deeper than 60 m) the pair reads NOT RUN, and where the floor under the lamp itself moves under the pan the pair reads NOT RUN too, because the lamp is then not told from the floor's albedo. "Lamp off" is a quarter lamp in the shader, not no lamp.
//
// WHAT THE OFFLINE STAND-IN CANNOT PROVE. The terrain is the ellipsoid (no seabed, no shoreline); a real seabed under 30 m of water changes what the lamp lights. The range threshold is provisional until the Edge job measures it on the repaired water engine and the seat registers it. The wave epoch is pinned to the rig clock (`waterSimulationEpoch`) although the FFT ocean dial (`waterOceanEnabled`) is not set here: the globe's own wave clock adopts the first timed frame of each page load when no epoch is pinned, so two loads of one page showed different seas (the ranges of three loads of one page read 11.395, 7.332 and 0.670) and a lamp-on page could not be set against a lamp-off one.
//
// WHO RENDERS IT. `probe-landing-cells.mjs --cells E-DIVE-30`, both renderers.

export default Object.freeze({
  id: "water-proof-dive-30-pan",
  tags: ["water"],
  page: "Apps/CesiumViewer/index.html",
  renderers: ["webgl", "webgpu"],
  description:
    "Camera at (-140, 20), 10 m up, pitched down 0.35 rad over the ellipsoid at 21:00Z on the June solstice, collision off, a 30 m dive and the submersible lamp on, the wave epoch pinned to the clock, panned 0/2/4/6/8 m east at the frozen clock: the lamp's contribution to the region's luma (lamp on minus lamp off) must not flicker.",
  declaredBy:
    "the water proof cells of the second water Edge job (lib/landing-water-proof-cells.mjs)",
  camera: {
    lon: -140,
    lat: 20,
    height: 10,
    heading: 0,
    pitch: -0.35,
    roll: 0,
  },
  clock: "2026-06-21T21:00:00Z",
  dials: {
    pinClock: true,
    terrain: "ellipsoid",
    imagery: "naturalEarth",
    globalWaterMask: true,
    lakeWaterMask: false,
    riverWaterMask: false,
    enableEnhancedOcean: true,
    waterSimulationEpoch: "2026-06-21T21:00:00Z",
    waterDisableCollision: true,
    waterDiveDepthMeters: 30,
    waterSubmersibleLight: true,
    cameraSteps: {
      mode: "poses",
      steps: [
        { label: "e0", east: 0 },
        { label: "e2", east: 2 },
        { label: "e4", east: 4 },
        { label: "e6", east: 6 },
        { label: "e8", east: 8 },
      ],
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
