// Rig record for the model light-colour cell: the Wood Tower of
// `ssr-off-model-over-plane` lit through `Model#lightColor` with its
// image-based lighting off, on both renderers.
//
// @purpose Rig record for the Model#lightColor parity leg: the Wood Tower glTF of ssr-off-model-over-plane, on the bare WGS84 ellipsoid (offline page, no imagery) at 100 W, 40 N, with `lightColor` (1.0, 0.1, 0.05), the model's image-based lighting factor (0, 0), HDR, aerial perspective and multisample anti-aliasing off (msaaSamples 1), the clock pinned to the December solstice at 18:40 UTC (solar noon at 100 W: the sun 27 degrees up, due south, on the tower's south face), the camera and 1280x720 viewport of ssr-off-model-over-plane, scene.enableSSR off, both renderers; the subject of landing cell E-MODEL-light-color (lib/landing-model-light-cells.mjs).
// @status ACTIVE
//
// WHAT IT IS FOR. With `lightColor` set, a model's direct term is lit with
// that colour in place of the scene light's colour and intensity
// (Model/LightingStageFS.glsl, USE_CUSTOM_LIGHT_COLOR, on WebGL; the model
// light block on WebGPU), so the tower's sunlit faces turn red while the
// ellipsoid and the sky do not change. The cell stages this rig three ways on
// each renderer: `lit` (as declared), `control` (the same model dial without
// `lightColor`) and `no-model` (the model dial null, the frame the tower's
// footprint is read against). lib/metrics/model-light-colour.mjs reads the
// tower's sunlit faces on `lit` against `control`.
//
// WHY THE LIGHTING IS PINNED. The light colour reaches the direct term only,
// so the model's image-based lighting factor is (0, 0) on both pages: the
// sunlit faces are lit by the sun alone and `lit` differs from `control` in
// the light colour alone. The clock puts a low sun square on the south face
// the camera sees, so those faces are bright enough to sit above the dark end
// of the display transform. HDR is off so both renderers end in the same
// inline tone map (PBR Neutral, then a 1/2.2 power), and aerial perspective is
// off so the scene light stays the white sun at intensity 2.0. MSAA is off
// (msaaSamples 1; the scene default is 4) so no tower pixel is a resolve of
// tower and sky samples: such an edge pixel keeps its sky share on both pages,
// ranks among the brighter half of the control frame, and dilutes the sunlit
// ratio the cell reads.
//
// The page, asset, camera, viewport, readiness and the model's position are
// ssr-off-model-over-plane's.

export default Object.freeze({
  id: "model-light-color",
  tags: ["model-shading"],
  page: "Apps/CesiumViewer/index.html?offline=true",
  renderers: ["webgl", "webgpu"],
  description:
    "The Wood Tower glTF of ssr-off-model-over-plane on the bare WGS84 ellipsoid (offline page, no imagery) at 100 W, 40 N, model.lightColor (1.0, 0.1, 0.05), model image-based lighting factor (0, 0), HDR, aerial perspective and MSAA off (msaaSamples 1), the same camera and 1280x720 viewport, clock 2026-12-21T18:40:00Z (low sun due south), scene.enableSSR off, both renderers.",
  camera: Object.freeze({
    lon: -100.00093683,
    lat: 39.99801864,
    height: 20,
    heading: 0,
    pitch: -0.10471975511965977,
    roll: 0,
  }),
  clock: "2026-12-21T18:40:00Z",
  asset: "Apps/SampleData/models/WoodTower/Wood_Tower.glb",
  dials: Object.freeze({
    terrain: "ellipsoid",
    imagery: "none",
    enableSSR: false,
    highDynamicRange: false,
    aerialPerspective: false,
    msaaSamples: 1,
    model: Object.freeze({
      lon: -100,
      lat: 40,
      height: 0,
      heading: 0,
      imageBasedLighting: Object.freeze({
        imageBasedLightingFactor: Object.freeze([0, 0]),
      }),
      lightColor: Object.freeze([1.0, 0.1, 0.05]),
    }),
  }),
  viewport: Object.freeze({
    width: 1280,
    height: 720,
  }),
  readiness: Object.freeze({
    kind: "settleFrames",
    frames: 300,
  }),
});
