// Rig record for Horizon 3 Pillar 6 twilight sky atmosphere & Mie/Rayleigh optical enhancements.
// @purpose Rig record for landing cell E-H3-atmo-twilight: 1280x720 WebGPU/WebGL2 capture at low twilight solar elevation with improvedMiePhase, spherical multiple scattering, Rayleigh depolarization, and airglow enabled.
// @status ACTIVE

export default Object.freeze({
  id: "h3-atmo-pillar6-twilight",
  tags: ["globe"],
  page: "Apps/CesiumViewer/index.html",
  renderers: ["webgpu", "webgl"],
  description:
    "Horizon 3 Pillar 6 twilight horizon rig testing spherical multiple scattering, Draine Mie phase, Rayleigh depolarization, and airglow intensity.",
  camera: {
    lon: -122.4194,
    lat: 37.7749,
    height: 18000,
    heading: 4.886922,
    pitch: -0.10472,
    roll: 0,
  },
  clock: "2026-07-18T03:25:00Z",
  dials: {
    imagery: "naturalEarth",
    terrain: "ellipsoid",
    highDynamicRange: true,
    skyAtmosphereShow: true,
    skyAtmosphereMultipleScattering: true,
    skyAtmosphereImprovedMiePhase: true,
    skyAtmosphereLutExtendedScattering: true,
    skyAtmosphereLutFollowsAtmosphereCoefficients: true,
    skyAtmosphereRayleighDepolarization: 0.035,
    skyAtmosphereTwilightAirglowStrength: 0.25,
    skyAtmosphereGroundAlbedo: 0.3,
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
