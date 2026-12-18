// Rig record for the quality-preset cell E-QP-orbit: the globe from orbit at a
// pinned instant with the scene quality preset "high" set on its scene.
//
// @purpose Rig record for the landing cell E-QP-orbit (lib/landing-quality-preset-cells.mjs): the caribbean-orbit saved-view camera (12,000 km over -70.104, 18.485, looking straight down, the limb in the frame) on the CesiumViewer page at the pinned instant 2026-06-21T18:00:00Z, 1280x720, 240 settle frames, both renderers, with `scene.qualityPreset = "high"` set by the `sceneQualityPreset` dial of lib/taa-dials.mjs.
// @status ACTIVE
//
// THE POSE. The camera is caribbean-orbit's, value for value; that rig keeps
// the page's own clock, so two runs differ in the sun before any code does.
// This one pins the clock of default-3d-pinned (the sub-solar point is near
// 90 W at 18:00Z, so the Caribbean is in daylight). Everything the preset
// does and does not set is as rigs/quality-preset-high-pinned.mjs says.
//
// WHO RENDERS IT. `probe-landing-cells.mjs --cells E-QP-orbit`, page `high`
// beside page `control` (the page sets no preset).

export default Object.freeze({
  id: "quality-preset-high-orbit-pinned",
  tags: ["quality-preset"],
  page: "Apps/CesiumViewer/index.html",
  renderers: ["webgl", "webgpu"],
  description:
    'Orbit: the caribbean-orbit camera (12,000 km over -70.104, 18.485) at the pinned instant 2026-06-21T18:00:00Z with scene.qualityPreset = "high", 1280x720, both renderers.',
  declaredBy: 'caribbean-orbit (clock pinned, plus sceneQualityPreset "high")',
  camera: {
    lon: -70.10368589552938,
    lat: 18.485,
    height: 12000000,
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
