// Rig record for Horizon 3 Pillar 6 night sky with geomagnetic/OH airglow and Rayleigh depolarization.
// @purpose Rig record for landing cell E-H3-atmo-night: 1280x720 WebGPU/WebGL2 night horizon-limb capture verifying airglow limb emission and zero NaN/TDR stability.
// @status ACTIVE

export default Object.freeze({
  id: "h3-atmo-pillar6-night-airglow",
  tags: ["globe"],
  page: "Apps/CesiumViewer/index.html",
  renderers: ["webgpu", "webgl"],
  description:
    "Horizon 3 Pillar 6 night horizon-limb airglow rig verifying night glow emission and dark-sky stability.",
  camera: {
    lon: 140.0,
    lat: 25.0,
    height: 120000,
    heading: 0,
    pitch: -0.191986,
    roll: 0,
  },
  clock: "2026-07-18T14:30:00Z",
  dials: {
    imagery: "naturalEarth",
    terrain: "ellipsoid",
    highDynamicRange: true,
    skyAtmosphereShow: true,
    skyAtmosphereMultipleScattering: true,
    skyAtmosphereTwilightAirglowStrength: 0.6,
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
