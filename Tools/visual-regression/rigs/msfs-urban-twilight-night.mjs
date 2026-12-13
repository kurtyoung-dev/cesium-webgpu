// Rig record for urban twilight metro lighting and atmospheric scattering showcase.
// @purpose Showcase rig for San Francisco Bay twilight illumination, skyline framing, and horizon haze.
// @status ACTIVE

export default Object.freeze({
  id: "msfs-urban-twilight-night",
  tags: ["globe"],
  page: "Apps/CesiumViewer/index.html",
  renderers: ["webgpu", "webgl"],
  description:
    "Urban twilight showcase over San Francisco Bay pairing low-elevation twilight scatter with urban landcover framing.",
  camera: {
    lon: -122.4194,
    lat: 37.7749,
    height: 4500,
    heading: 1.047198,
    pitch: -0.174533,
    roll: 0,
  },
  clock: "2026-07-18T03:40:00Z",
  dials: {
    imagery: "naturalEarth",
    terrain: "ellipsoid",
    highDynamicRange: true,
    skyAtmosphereShow: true,
    skyAtmosphereMultipleScattering: true,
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
