// Rig record for the water proof cell E-DG-geoid-sea: the camera controller's water dive gate over a synthetic geoid sea at (78, 2).
//
// @purpose Rig record for the landing cell E-DG-geoid-sea (the dive-gate step over a geoid sea at (78, 2)): the camera at (78, 2) 150 m above the geoid (ellipsoidal height N + 150 m, N = -103.53 m), pitched down, the dive-gate step data with a surface-height window around N, the global water mask on, collision off with the gate expected to allow, both renderers, 1280x720.
// @status ACTIVE
//
// WHY THIS PLACE. At (78, 2) the geoid undulation N is -103.53 m, so the sea is 103.53 m BELOW the ellipsoid and the terrain under the camera (the synthetic geoid sea) reads `scene.globeHeight` = N. The gate is judged against that surface: with collision off the registered answer is "allow". N is the literal -103.53 m (the EGM2008 grid at (78, 2), rounded to 0.01 m); the rig spec pins it against the bake.
//
// THE STEP DATA is the `diveGateStep` dial; `diveCollisionDisabled` and `diveGateExpected` are laid over it by the cell's two pages (`dive`, `control`), and the values here are the `dive` page's. `globeHeightWindow` is registered before the run: the surface under the camera must read N within one metre, or the cell is NOT RUN (a mislocated point), not judged.
//
// GATE-ONLY FRAMES. The sea under the synthetic geoid terrain is one flat field at every height this dive visits, so the dive and control frames, and both renderers, say nothing about the camera when compared. The rig declares `frames: "gate-only"`: the gate verdict is the whole acceptance and the receipt marks the cell `not-comparable: gate-only cell`.
//
// WHAT THE OFFLINE STAND-IN CANNOT PROVE. The geoid sea is a heightmap of N on the engine's own tiling, not streamed terrain: real tiles at the same place carry their own heights and water masks. The cell's `geoidReceipt` checks the engine's geoid against the baked N within 0.5 m before the verdict is judged.
//
// WHO RENDERS IT. `probe-landing-cells.mjs --cells E-DG-geoid-sea`, both renderers.

export default Object.freeze({
  id: "water-proof-dg-geoid-sea",
  tags: ["water"],
  page: "Apps/CesiumViewer/index.html",
  renderers: ["webgl", "webgpu"],
  description:
    "CesiumViewer with the camera at (78, 2), 150 m above a synthetic geoid sea (N = -103.53 m, camera at 46.47 m on the ellipsoid), pitched down, global water mask on; the dive-gate step data; the clock pinned to 06:30Z on the June solstice; 1280x720, both renderers.",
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
    terrain: { kind: "synthetic", base: "geoidSea" },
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
      // N - 1 m to N + 1 m: the surface under the camera is the geoid sea.
      globeHeightWindow: { min: -104.53, max: -102.53 },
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
