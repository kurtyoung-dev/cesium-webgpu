// Rig record for the quality-preset cell E-QP-default: the default 3D viewer
// at a pinned instant with the scene quality preset "high" set on its scene.
//
// @purpose Rig record for the landing cell E-QP-default (lib/landing-quality-preset-cells.mjs): default-3d-pinned (CesiumViewer's own camera, pinned clock 2026-06-21T18:00:00Z, 1280x720, 240 settle frames, both renderers) with `scene.qualityPreset = "high"` set by the `sceneQualityPreset` dial of lib/taa-dials.mjs after the page is built, the way a Viewer page that passes `qualityPreset` has it set (Viewer.js sets it through the same setter once CesiumWidget has attached the globe).
// @status ACTIVE
//
// WHAT THE DIAL SETS. The public setter `Scene#qualityPreset`
// (packages/engine/Source/Scene/Scene.js), which applies the preset table of
// Scene/QualityPreset.ts to the scene and its globe. The dial reads the preset
// back and records what the scene holds after it (`taaEnabled`, `msaaSamples`,
// the FXAA switch, the globe's screen-space error, the cloud and volumetric
// fog tiers, the context's reverse-Z), without judging those values, so a tree
// whose preset writes less still renders the page.
//
// WHAT IT DOES NOT SET. The preset's reverse-Z depth is a context option a
// Viewer takes only at construction (`resolveViewerReverseZForPreset`); a
// setter on a built page cannot change it, and the engine warns once when a
// preset that wants reverse-Z is set on a forward-Z context. Both arms of a
// base-vs-tip run share that, so the pair still isolates what the tree changes.
//
// WHO RENDERS IT. `probe-landing-cells.mjs --cells E-QP-default`, page `high`
// (the rig as declared) beside page `control` (the dial set to null: the page
// sets no preset).

export default Object.freeze({
  id: "quality-preset-high-pinned",
  tags: ["quality-preset"],
  page: "Apps/CesiumViewer/index.html",
  renderers: ["webgl", "webgpu"],
  description:
    'default-3d-pinned with scene.qualityPreset = "high": CesiumViewer\'s own camera, pinned instant 2026-06-21T18:00:00Z, 1280x720, both renderers.',
  declaredBy: 'default-3d-pinned (plus sceneQualityPreset "high")',
  camera: null,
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
