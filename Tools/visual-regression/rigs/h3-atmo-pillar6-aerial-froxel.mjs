// Rig record for Horizon 3 Pillar 6 froxel aerial perspective with jitter and aerosol noise.
// @purpose Rig record for landing cell E-H3-atmo-aerial: 1280x720 WebGPU/WebGL2 mid-altitude oblique terrain view exercising froxel aerial perspective, ray-march jitter, and aerosol noise forwarding.
// @status ACTIVE

export default Object.freeze({
  id: "h3-atmo-pillar6-aerial-froxel",
  tags: ["globe", "weather"],
  page: "Apps/CesiumViewer/index.html",
  renderers: ["webgpu", "webgl"],
  description:
    "Horizon 3 Pillar 6 froxel aerial perspective rig verifying transmittance/inscatter haze forwarding with rayMarchJitterStrength and aerosolNoiseStrength.",
  camera: {
    lon: -119.5383,
    lat: 37.8651,
    height: 4500,
    heading: 1.134464,
    pitch: -0.20944,
    roll: 0,
  },
  clock: "2026-07-18T18:15:00Z",
  dials: {
    imagery: "naturalEarth",
    terrain: "ellipsoid",
    highDynamicRange: true,
    skyAtmosphereShow: true,
    skyAtmosphereMultipleScattering: true,
    skyAtmosphereAerialPerspectiveEnabled: true,
    skyAtmosphereAerialPerspectiveFroxel: true,
    skyAtmosphereAerialPerspectiveStrength: 1.25,
    skyAtmosphereAerosolNoiseStrength: 0.35,
    skyAtmosphereRayMarchJitterStrength: 1.0,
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
