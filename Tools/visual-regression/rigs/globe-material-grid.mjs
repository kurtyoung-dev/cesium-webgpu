// Rig record for the globe-material-lighting switch cell: the built-in Grid globe material over the coast.
//
// @purpose Rig record for the switch-pair cell E-SW-globe-material-lighting: San Francisco's coast from 50 km (-122.45, 37.75, 50000 m, heading 0, pitch -1.2) on the ellipsoid terrain with Natural Earth II imagery at 16:00Z on the June solstice, with globe.material set to the built-in Grid material at its default uniforms, both renderers, 1280x720, 120 settled frames.
// @status ACTIVE
//
// WHY THE GRID MATERIAL. Globe#enableMaterialLighting lets a globe material
// add its emission, re-light the surface from its normal and add a specular
// highlight. Grid's WGSL block sets an emission equal to its diffuse colour
// (half the grid colour), and it needs no image, so with the switch on the
// emission is added over the whole surface. It sets no normal and no
// specular, so the re-light and the highlight do not act on this scene.
//
// THE SCENE. The camera, clock, terrain and imagery of
// `globe-material-water-mask`, without the water dials: the grid alone is
// the material, and the switch is the only difference between the two pages
// of the cell.

export default Object.freeze({
  id: "globe-material-grid",
  tags: ["globe"],
  page: "Apps/CesiumViewer/index.html",
  renderers: ["webgl", "webgpu"],
  description:
    "San Francisco's coast from 50 km (-122.45, 37.75, 50000 m, heading 0, pitch -1.2) on the ellipsoid terrain with Natural Earth II imagery at 16:00Z on the June solstice, with the built-in Grid globe material at its default uniforms.",
  declaredBy:
    "the globe-material-lighting switch cell (lib/landing-switch-cells.mjs)",
  camera: {
    lon: -122.45,
    lat: 37.75,
    height: 50000,
    heading: 0,
    pitch: -1.2,
    roll: 0,
  },
  clock: "2026-06-21T16:00:00Z",
  dials: {
    pinClock: true,
    terrain: "ellipsoid",
    imagery: "naturalEarth",
    globeMaterial: "Grid",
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
