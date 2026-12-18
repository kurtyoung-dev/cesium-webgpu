// Rig record for the quality-preset cell E-QP-flight: the flight view of E-F
// at its pinned instant with the scene quality preset "high" set on its scene.
//
// @purpose Rig record for the landing cell E-QP-flight (lib/landing-quality-preset-cells.mjs): the camera of the flight cell E-F (2,500 m over -100, 40, heading north, pitched 12 degrees down) at E-F's pinned instant 2026-06-21T21:40:00Z on the CesiumViewer page with none of E-F's cloud, HDR or MSAA dials, 1280x720, 240 settle frames, both renderers, with `scene.qualityPreset = "high"` set by the `sceneQualityPreset` dial of lib/taa-dials.mjs.
// @status ACTIVE
//
// THE POSE. Camera and clock are cloud-flight-multideck-hdr-1080p's, value
// for value; the page keeps its own scene otherwise, so what the preset
// changes is the only setting this rig adds. Everything the preset does and
// does not set is as rigs/quality-preset-high-pinned.mjs says.
//
// WHO RENDERS IT. `probe-landing-cells.mjs --cells E-QP-flight`, page `high`
// beside page `control` (the page sets no preset).

export default Object.freeze({
  id: "quality-preset-high-flight-pinned",
  tags: ["quality-preset"],
  page: "Apps/CesiumViewer/index.html",
  renderers: ["webgl", "webgpu"],
  description:
    'Flight: the E-F camera (2,500 m over -100, 40, pitched 12 degrees down) at 2026-06-21T21:40:00Z with scene.qualityPreset = "high" and no other dial, 1280x720, both renderers.',
  declaredBy:
    'cloud-flight-multideck-hdr-1080p (camera and clock only, plus sceneQualityPreset "high")',
  camera: {
    lon: -100,
    lat: 40,
    height: 2500,
    heading: 0,
    pitch: -0.20943951023931953,
    roll: 0,
  },
  clock: "2026-06-21T21:40:00Z",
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
