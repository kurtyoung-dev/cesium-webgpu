// Rig record for the water proof cell E-DG-bluff-diving: the dive gate on a geoid sea with two bluffs, reached while diving from the open sea.
//
// @purpose Rig record for the landing cell E-DG-bluff-diving (the dive-gate step at the open sea of a geoid sea with two plateaus, then a lateral path with one wheel notch per step): the camera at (78, 2) 150 m above the geoid, the main step placed at the sea point (78, 2) with twelve wheel notches, then two lateral steps (plateau A, plateau B) with one notch each, the global water mask on, both renderers, 1280x720.
// @status ACTIVE
//
// WHY THIS TERRAIN. The terrain is the synthetic geoid sea (N = -103.53 m at (78, 2)) with two circular plateaus of sharp edge: A is 20 m above the sea, radius 300 m, centred 1,000 m east of (78, 2) at longitude 78.008989; B is 34 m above the sea, radius 300 m, centred 2,000 m east at longitude 78.017977. Plateau centres are `lon = 78 + east / (6378137 * cos(2 deg)) * 180 / PI`. N is the literal -103.53 m (the EGM2008 grid at (78, 2), rounded to 0.01 m); every absolute height below is N plus an offset, and the rig spec pins N against the bake.
//
// THE STEP DATA is the `diveGateStep` dial. The main step is placed at the sea point (78, 2) at N + 150 m and wheels twelve notches; the surface there must read N within one metre. The lateral path then moves the camera by offsets from the placement point: 1,000 m east is plateau A (window: 19 to 21 m above the geoid), 2,000 m east is plateau B (window: 33 to 35 m above the geoid). Each lateral step is at N + 60 m and wheels one notch, so the camera meets each bluff while diving. `diveGatePathExpected` is one answer per lateral step. `diveCollisionDisabled`, `diveGateExpected` and the path are laid over by the cell's pages (`dive`, `control`); the values here are the `dive` page's.
//
// WHAT IT PROVES. With collision off, the dive at the open sea is allowed, and the gate read at each lateral step (a read that writes nothing; the gate is stateless) must match the registered answer: allow at plateau A (a dive is in progress, depth > 0: the 25 m exit band), refuse at plateau B; a step whose surface is outside its window is NOT RUN, not judged. The idle twin of this cell is `water-proof-dg-bluff-idle`.
//
// GATE-ONLY FRAMES, for the reason of `water-proof-dg-geoid-sea`: no stage dial or imagery the kit declares draws a height-dependent reference on both renderers, so a frame compare of this cell says nothing about the gate; the gate verdicts are the whole acceptance.
//
// WHAT THE OFFLINE STAND-IN CANNOT PROVE. The bluffs are circles of constant height with a vertical edge: a real coast has a slope and a shelf, and a real tile mesh interpolates across it. The cell's `geoidReceipt` checks the engine's geoid against the baked N within 0.5 m before the verdicts are judged.
//
// WHO RENDERS IT. `probe-landing-cells.mjs --cells E-DG-bluff-diving`, both renderers.

export default Object.freeze({
  id: "water-proof-dg-bluff-diving",
  tags: ["water"],
  page: "Apps/CesiumViewer/index.html",
  renderers: ["webgl", "webgpu"],
  description:
    "CesiumViewer with the camera at (78, 2), 150 m above a synthetic geoid sea (N = -103.53 m) with two plateaus (A: +20 m, radius 300 m, 1,000 m east; B: +34 m, radius 300 m, 2,000 m east), global water mask on; the main dive step at the open sea, then a lateral path with one wheel notch over plateau A and plateau B; the clock pinned to 06:30Z on the June solstice; 1280x720, both renderers.",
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
      // The open sea point, N + 150 m.
      lon: 78,
      lat: 2,
      height: 46.47,
      heading: 0,
      pitch: -0.6,
      wheelNotches: 12,
      settleFramesBeforeFirst: 120,
      settleFramesPerNotch: 30,
      // N - 1 m to N + 1 m.
      globeHeightWindow: { min: -104.53, max: -102.53 },
      lateral: {
        steps: [
          {
            // 1,000 m east of (78, 2): plateau A, 20 m above the sea. Camera at N + 60 m.
            label: "plateau-A",
            east: 1000,
            height: -43.53,
            wheelNotches: 1,
            globeHeightWindow: { relativeTo: "geoid", min: 19, max: 21 },
          },
          {
            // 2,000 m east of (78, 2): plateau B, 34 m above the sea. Camera at N + 60 m.
            label: "plateau-B",
            east: 2000,
            height: -43.53,
            wheelNotches: 1,
            globeHeightWindow: { relativeTo: "geoid", min: 33, max: 35 },
          },
        ],
        settleFramesPerStep: 30,
      },
    },
    diveCollisionDisabled: true,
    diveGateExpected: "allow",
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
