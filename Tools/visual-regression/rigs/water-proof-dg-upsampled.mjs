// Rig record for the water proof cell E-DG-upsampled-offline: the dive gate over a geoid sea whose tiles are upsampled from level 6.
//
// @purpose Rig record for the landing cell E-DG-upsampled-offline (the dive-gate step over a geoid sea at (78, 2) whose data stops at level 6): the camera at (78, 2) 150 m above the geoid (ellipsoidal height N + 150 m, N = -103.53 m), pitched down, the dive-gate step data with a surface-height window of N +- 2 m, the global water mask on, collision off with the gate expected to allow, both renderers, 1280x720.
// @status ACTIVE
//
// WHY LEVEL 6. The synthetic terrain has data only down to level 6 (`maxLevel: 6`), so every tile the camera stands on at the dive's heights is upsampled by the engine from a level-6 parent. The surface height under the camera is then an interpolation of the level-6 heights, not a tile of its own, and the gate has to read it as the sea. The window is N +- 2 m, wider than the geoid-sea rig's, to leave room for the upsampling. N is the literal -103.53 m (the EGM2008 grid at (78, 2), rounded to 0.01 m); the rig spec pins it against the bake.
//
// THE STEP DATA is the `diveGateStep` dial; `diveCollisionDisabled` and `diveGateExpected` are laid over it by the cell's two pages (`dive`, `control`), and the values here are the `dive` page's.
//
// GATE-ONLY FRAMES, for the reason of `water-proof-dg-geoid-sea`: the dive and control frames and both renderers show one flat sea, so the gate verdict is the whole acceptance.
//
// WHAT THE OFFLINE STAND-IN CANNOT PROVE. The online twin is `dive-gate-upsampled-ocean`: it dives over streamed terrain, where the upsampled tiles come from a real quantized-mesh or heightmap stream. This rig proves the gate over an upsampled synthetic surface only.
//
// WHO RENDERS IT. `probe-landing-cells.mjs --cells E-DG-upsampled-offline`, both renderers.

export default Object.freeze({
  id: "water-proof-dg-upsampled",
  tags: ["water"],
  page: "Apps/CesiumViewer/index.html",
  renderers: ["webgl", "webgpu"],
  description:
    "CesiumViewer with the camera at (78, 2), 150 m above a synthetic geoid sea with data to level 6 only (N = -103.53 m, camera at 46.47 m on the ellipsoid), pitched down, global water mask on; the dive-gate step data; the clock pinned to 06:30Z on the June solstice; 1280x720, both renderers.",
  declaredBy:
    "the water proof cells of the second water Edge job (lib/landing-water-proof-cells.mjs)",
  camera: {
    lon: 78,
    lat: 2,
    // N + 150 m: N = -103.53 m at (78, 2).
    height: 46.47,
    heading: 0,
    pitch: -0.6,
    roll: 0,
  },
  clock: "2026-06-21T06:30:00Z",
  frames: "gate-only",
  dials: {
    pinClock: true,
    terrain: { kind: "synthetic", base: "geoidSea", maxLevel: 6 },
    imagery: "naturalEarth",
    globalWaterMask: true,
    lakeWaterMask: false,
    riverWaterMask: false,
    diveGateStep: {
      lon: 78,
      lat: 2,
      // N + 150 m.
      height: 46.47,
      heading: 0,
      pitch: -0.6,
      wheelNotches: 12,
      settleFramesBeforeFirst: 120,
      settleFramesPerNotch: 30,
      // N - 2 m to N + 2 m.
      globeHeightWindow: { min: -105.53, max: -101.53 },
    },
    diveCollisionDisabled: true,
    diveGateExpected: "allow",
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
