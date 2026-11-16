// Rig record for the water proof cell E-DG-bluff-idle: the dive gate on a geoid sea with two bluffs, reached idle from the higher one.
//
// @purpose Rig record for the landing cell E-DG-bluff-idle (the dive-gate step over a geoid sea with two plateaus, then a lateral path of idle camera moves): the camera at (78, 2) 150 m above the geoid, the main step placed over plateau B (34 m above the sea, 2,000 m east of (78, 2)) with one wheel notch, then two lateral steps (the sea, plateau A) with no wheel, the global water mask on, both renderers, 1280x720.
// @status ACTIVE
//
// WHY THIS TERRAIN. The terrain is the synthetic geoid sea (N = -103.53 m at (78, 2)) with two circular plateaus of sharp edge: A is 20 m above the sea, radius 300 m, centred 1,000 m east of (78, 2) at longitude 78.008989; B is 34 m above the sea, radius 300 m, centred 2,000 m east at longitude 78.017977. Plateau centres are `lon = 78 + east / (6378137 * cos(2 deg)) * 180 / PI`. N is the literal -103.53 m (the EGM2008 grid at (78, 2), rounded to 0.01 m); every absolute height below is N plus an offset, and the rig spec pins N against the bake.
//
// THE STEP DATA is the `diveGateStep` dial. The main step is placed over plateau B (longitude of B, latitude 2) at N + 120 m, with one wheel notch; the surface there must read N + 34 m (window N + 33 to N + 35 m). The lateral path then moves the camera by offsets from the placement point (B): 2,000 m west is the open sea (window: the geoid, -1 to 1 m), 1,000 m west is plateau A (window: 19 to 21 m above the geoid). Both lateral steps are idle (no wheel notch), at N + 60 m. `diveGatePathExpected` is one answer per lateral step. `diveCollisionDisabled`, `diveGateExpected` and the path are laid over by the cell's pages (`dive`, `control`); the values here are the `dive` page's.
//
// WHAT IT PROVES. With collision off, the gate read at each lateral step (a read that writes nothing; the gate is stateless, so the answer at a place is the same however the camera got there) must match the registered answer: allow over the sea, refuse over plateau A (no dive in progress: the 15 m enter band); a step whose surface is outside its window is NOT RUN, not judged.
//
// GATE-ONLY FRAMES, for the reason of `water-proof-dg-geoid-sea`: no stage dial or imagery the kit declares draws a height-dependent reference on both renderers, so a frame compare of this cell says nothing about the gate; the gate verdicts are the whole acceptance.
//
// WHAT THE OFFLINE STAND-IN CANNOT PROVE. The bluffs are circles of constant height with a vertical edge: a real coast has a slope and a shelf, and a real tile mesh interpolates across it. The cell's `geoidReceipt` checks the engine's geoid against the baked N within 0.5 m before the verdicts are judged.
//
// WHO RENDERS IT. `probe-landing-cells.mjs --cells E-DG-bluff-idle`, both renderers.

export default Object.freeze({
  id: "water-proof-dg-bluff-idle",
  tags: ["water"],
  page: "Apps/CesiumViewer/index.html",
  renderers: ["webgl", "webgpu"],
  description:
    "CesiumViewer with the camera at (78, 2), 150 m above a synthetic geoid sea (N = -103.53 m) with two plateaus (A: +20 m, radius 300 m, 1,000 m east; B: +34 m, radius 300 m, 2,000 m east), global water mask on; the main dive step over plateau B, then an idle lateral path over the sea and plateau A; the clock pinned to 06:30Z on the June solstice; 1280x720, both renderers.",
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
    terrain: {
      kind: "synthetic",
      base: "geoidSea",
      plateaus: [
        // 1,000 m east of (78, 2).
        {
          id: "A",
          lon: 78.008989,
          lat: 2,
          radiusMeters: 300,
          heightAboveBaseMeters: 20,
        },
        // 2,000 m east of (78, 2).
        {
          id: "B",
          lon: 78.017977,
          lat: 2,
          radiusMeters: 300,
          heightAboveBaseMeters: 34,
        },
      ],
    },
    imagery: "naturalEarth",
    globalWaterMask: true,
    lakeWaterMask: false,
    riverWaterMask: false,
    diveGateStep: {
      // Over plateau B (2,000 m east of (78, 2)), N + 120 m.
      lon: 78.017977,
      lat: 2,
      height: 16.47,
      heading: 0,
      pitch: -0.6,
      wheelNotches: 1,
      settleFramesBeforeFirst: 120,
      settleFramesPerNotch: 30,
      // N + 33 m to N + 35 m: plateau B is 34 m above the geoid sea.
      globeHeightWindow: { min: -70.53, max: -68.53 },
      lateral: {
        steps: [
          {
            // 2,000 m west of B: (78, 2), the open sea. Camera at N + 60 m.
            label: "sea",
            east: -2000,
            height: -43.53,
            wheelNotches: 0,
            globeHeightWindow: { relativeTo: "geoid", min: -1, max: 1 },
          },
          {
            // 1,000 m west of B: plateau A, 20 m above the sea. Camera at N + 60 m.
            label: "plateau-A",
            east: -1000,
            height: -43.53,
            wheelNotches: 0,
            globeHeightWindow: { relativeTo: "geoid", min: 19, max: 21 },
          },
        ],
        settleFramesPerStep: 30,
      },
    },
    diveCollisionDisabled: true,
    diveGateExpected: "refuse",
    diveGatePathExpected: ["allow", "refuse"],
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
