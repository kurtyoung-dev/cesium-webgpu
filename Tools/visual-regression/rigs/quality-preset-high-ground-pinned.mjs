// Rig record for the quality-preset cell E-QP-ground: the ground view of
// E-W-ground at its pinned instant with the scene quality preset "high" set.
//
// @purpose Rig record for the landing cell E-QP-ground (lib/landing-quality-preset-cells.mjs): the camera of the ground cell E-W-ground (800 m over -95, 39, heading east, pitched 16 degrees up, the horizon across the frame) at its pinned instant 2026-06-21T18:00:00Z on the CesiumViewer page with none of its weather dials, 1280x720, 240 settle frames, both renderers, with `scene.qualityPreset = "high"` set by the `sceneQualityPreset` dial of lib/taa-dials.mjs.
// @status ACTIVE
//
// THE POSE. Camera and clock are w3-ew-ground's, value for value; the page
// keeps its own scene otherwise. Everything the preset does and does not set
// is as rigs/quality-preset-high-pinned.mjs says.
//
// WHO RENDERS IT. `probe-landing-cells.mjs --cells E-QP-ground`, page `high`
// beside page `control` (the page sets no preset).

export default Object.freeze({
  id: "quality-preset-high-ground-pinned",
  tags: ["quality-preset"],
  page: "Apps/CesiumViewer/index.html",
  renderers: ["webgl", "webgpu"],
  description:
    'Ground: the E-W-ground camera (800 m over -95, 39, heading east, pitched 16 degrees up) at 2026-06-21T18:00:00Z with scene.qualityPreset = "high" and no other dial, 1280x720, both renderers.',
  declaredBy:
    'w3-ew-ground (camera and clock only, plus sceneQualityPreset "high")',
  camera: {
    lon: -95,
    lat: 39,
    height: 800,
    heading: 1.5707963267948966,
    pitch: 0.2792526803190927,
    roll: 0,
  },
  clock: "2026-06-21T18:00:00Z",
  dials: Object.freeze({
    sceneQualityPreset: "high",
  }),
  viewport: {
    width: 1280,
    height: 720,
  },
  readiness: {
    kind: "settleFrames",
    frames: 240,
  },
});
