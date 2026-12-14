// Rig record for the switch cells of the Draco loader and the settled
// collection scans: a Draco-compressed glTF and one label over it on the bare
// ellipsoid, offline.
//
// @purpose Rig record for the landing switch cells E-SW-draco-wait-for-decoder, E-SW-draco-dequantize-in-worker and E-SW-skip-settled-scans - the Draco-compressed Cesium Milk Truck (Apps/SampleData/models/DracoCompressed) with one label above it, on the bare WGS84 ellipsoid with no imagery (offline page) at 100 W, 40 N, seen from 22 m south and 3 m up, clock pinned to the June solstice at 18:00 UTC, both renderers, 1280x720.
// @status ACTIVE
//
// WHAT IT IS FOR. The repository's other model rigs load glTF without Draco
// compression, and no rig builds a billboard, label or point collection
// through the landing stage. This rig gives three opt-in switches something
// to act on: `DracoLoader.waitForFreeDecoder` and
// `DracoLoader.dequantizeInWorker` act when a Draco primitive is decoded (the
// truck's meshes carry KHR_draco_mesh_compression, required), and
// `scene.skipSettledCollectionScans` acts on the label's billboard collection
// once nothing about it changes.
//
// THE SCENE is the SSR rigs' offline page, terrain and clock: the page is
// CesiumViewer with `offline=true` (no world terrain, no base layer), the
// dials pin the ellipsoid and no imagery, so the ground is the globe's base
// colour. The truck stands at 100 W, 40 N with its base on the ellipsoid; the
// label sits 7 m above it. The camera looks north from 22 m south and 3 m up,
// pitched 5 degrees down: the truck sits a little below the centre of the
// frame and the label above it, both inside the 60 degree horizontal field of
// view. The subject dials refuse a page on which either is not ready or not
// in the frame, so a framing that misses one makes the cell NOT RUN rather
// than measure an empty frame.
//
// WHO RENDERS IT. `probe-landing-cells.mjs --cells E-SW-<group>` for the
// three switch cells above (lib/landing-switch-cells.mjs).

export default Object.freeze({
  id: "draco-truck-label-pinned",
  tags: ["billboard"],
  page: "Apps/CesiumViewer/index.html?offline=true",
  renderers: ["webgl", "webgpu"],
  description:
    "Draco-compressed Cesium Milk Truck with one label 7 m above it on the bare WGS84 ellipsoid (offline page: no terrain stream, no imagery) at 100 W, 40 N, seen from 22 m south and 3 m up, pitch -5 deg; 1280x720, clock pinned to the June solstice at 18:00 UTC, both renderers.",
  camera: {
    lon: -100,
    lat: 39.99980184,
    height: 3,
    heading: 0,
    pitch: -0.08726646259971647,
    roll: 0,
  },
  clock: "2026-06-21T18:00:00Z",
  asset: "Apps/SampleData/models/DracoCompressed/CesiumMilkTruck.gltf",
  dials: {
    terrain: "ellipsoid",
    imagery: "none",
    model: {
      lon: -100,
      lat: 40,
      height: 0,
      heading: 0,
    },
    label: {
      lon: -100,
      lat: 40,
      height: 7,
      text: "Draco",
    },
  },
  viewport: {
    width: 1280,
    height: 720,
  },
  readiness: {
    kind: "settleFrames",
    frames: 300,
  },
});
