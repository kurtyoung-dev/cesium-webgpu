// Rig record for alpine dawn ENU-RTE terrain PBR & WorldCover showcase.
// @purpose Showcase rig for Alpine dawn terrain PBR synthesis, snowlines, and atmosphere over the Pennine Alps.
// @status ACTIVE

export default Object.freeze({
  id: "msfs-alpine-dawn-terrain-pbr",
  tags: ["globe", "weather"],
  page: "Apps/CesiumViewer/index.html",
  renderers: ["webgpu", "webgl"],
  description:
    "Alpine dawn showcase over the Matterhorn exercising ENU tangent-space RTE terrain PBR rock strata, snowline accumulation, and twilight scattering.",
  camera: {
    lon: 7.6586,
    lat: 45.9763,
    height: 4800,
    heading: 0.785398,
    pitch: -0.20944,
    roll: 0,
  },
  clock: "2026-07-18T04:45:00Z",
  dials: {
    imagery: "naturalEarth",
    terrain: "ellipsoid",
    highDynamicRange: true,
    skyAtmosphereShow: true,
    skyAtmosphereMultipleScattering: true,
    skyAtmosphereGroundAlbedo: 0.35,
  },
  viewport: {
    width: 1280,
    height: 720,
  },
  readiness: {
    kind: "settleFrames",
    frames: 32,
  },
});
