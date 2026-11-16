// Rig record for the water landing's leg 2, cell orbit-disc, flags ON with the river mask ON.
//
// @purpose Rig record for the water landing's leg 2 (EDGE_LEG_WATER.md), the river twin of cell orbit-disc, flags ON: the full disc from 20,000 km over the Atlantic (-40, 15, 20000000 m, heading 0, pitch -1.5707963) on the ellipsoid terrain with the local Natural Earth II imagery at 16:00Z on the June solstice with the wave clock's epoch pinned to the same instant (waterSimulationEpoch), globalWaterMask and riverWaterMask on and every other water dial at its default (enhanced ocean off), both renderers, 1280x720, tiles settled then 240 frames; it differs from water-orbit-disc in the river mask alone.
// @status ACTIVE
//
// Signed: Eastbight (water-kit round 3).
//
// WHY A SEPARATE RIG. `water-orbit-disc` sets `riverWaterMask: false`, so the
// first sitting's reading of the sheet's "ON moves only on river pixels" (row
// A4) was taken with no river mask: the property it names was never
// exercised. A rig that has banked readings keeps its meaning, so that record
// is left as it is and this one stands beside it: the same camera, clock,
// terrain, imagery, viewport and readiness, value for value, with the river
// mask on. A pair of captures of the two on one renderer differs in the river
// mask alone; the OFF twin `water-orbit-disc-off` stays the flags-off
// baseline of both.
//
// WHAT IT SHOWS. The ocean of the day-side disc, the Gulf of Guinea at 0 N 0 E
// included, with the river mask a tree with the water batch bakes and uploads
// beside the global mask.
//
// ON A TREE WITHOUT THE WATER BATCH (`a999954e2b`) `globalWaterMask` and
// `riverWaterMask` read back `applied: false` (the globe has no such property
// there), so a BEFORE capture of this rig is its OFF twin's.
//
// READINESS. The sheet's "settleTiles, then 240 frames": the probe renders
// at the pinned clock until `globe.tilesLoaded` holds, then `readiness.frames`.
//
// THE WAVE EPOCH. As `water-orbit-disc`: `waterSimulationEpoch` pins the wave
// clock to the clock's own instant, so the wave phase is the same on every run.
//
// WHO RENDERS IT. A cell of `lib/water-cell-table.mjs` that names it. None
// does yet: the registry holds the rig, and a capture-pair cell (this rig
// against the flags-ON twin it differs from in the river mask alone) is the
// cell that would run it.

export default Object.freeze({
  id: "water-orbit-disc-rivers",
  tags: ["water"],
  page: "Apps/CesiumViewer/index.html",
  renderers: ["webgl", "webgpu"],
  description:
    "The full disc from 20,000 km over the Atlantic (-40, 15, 20000000 m, heading 0, pitch -1.5707963) on the ellipsoid terrain with Natural Earth II imagery at 16:00Z on the June solstice, globalWaterMask and riverWaterMask on, enhanced ocean off: water-orbit-disc with the river mask on.",
  declaredBy:
    "EDGE_LEG_WATER.md leg 2 water-orbit-disc, its river-mask-on twin (water-kit round 3)",
  camera: {
    lon: -40,
    lat: 15,
    height: 20000000,
    heading: 0,
    pitch: -1.5707963,
    roll: 0,
  },
  clock: "2026-06-21T16:00:00Z",
  dials: {
    pinClock: true,
    waterSimulationEpoch: "2026-06-21T16:00:00Z",
    terrain: "ellipsoid",
    imagery: "naturalEarth",
    globalWaterMask: true,
    lakeWaterMask: false,
    riverWaterMask: true,
    enableEnhancedOcean: false,
  },
  viewport: {
    width: 1280,
    height: 720,
  },
  readiness: {
    kind: "settleFrames",
    frames: 240,
  },
});
