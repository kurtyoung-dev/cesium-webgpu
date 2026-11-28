// Weather rig "weather-regional-east" (probe-kit harvest, weather family).
//
// @purpose The regional antimeridian tail's east pose: 250 km nadir over a CoverageJSON field whose longitude axis walks through 180.
// @status ACTIVE

export default Object.freeze({
  id: "weather-regional-east",
  tags: ["weather"],
  page: "Apps/CesiumViewer/index.html?offline=true&view=178,-5,250000,0,-90,0",
  renderers: ["webgpu"],
  description:
    "Regional antimeridian tail: 250 km nadir at local mean noon over 178 E, inside the regional field east of the seam. The field is a real CoverageJSON response (170 to 190 degrees, 5 S band, full coverage) whose axis crosses 180, answered by an intercepted EDR route. Volumetric clouds are WebGPU-only.",
  camera: {
    lon: 178,
    lat: -5,
    height: 250000,
    heading: 0,
    pitch: -1.5707963267948966,
    roll: 0,
  },
  clock: "2026-06-01T00:08:00Z",
  dials: {
    cloudCoverage: 0.5,
    cloudDensity: 0.9,
    cloudLayerBottom: 1500,
    cloudLayerTop: 4000,
    cloudWindSpeed: 0,
    cloudQuality: 96,
    cloudWeatherMap: true,
    cloudCastShadows: false,
    cloudContributesIBL: false,
    weatherSource: "coveragejson:antimeridian-regional",
  },
  pins: {
    offlineGlobe: true,
    imagery: "none",
    terrain: "ellipsoid",
    darkGlobe: true,
    groundAtmosphere: false,
    fog: false,
    sky: false,
  },
  // Opposite sides of the regional field trade cloud cover at the next forecast.
  // Every camera looks along the local vertical through the same cloud column.
  altitudeSweep: {
    times: ["2026-06-01T00:00:00.000Z", "2026-06-01T01:00:00.000Z"],
    sites: [
      { id: "east", lon: 175, lat: -5 },
      { id: "west", lon: -175, lat: -5 },
    ],
    poses: [
      { id: "ground", height: 800, pitch: 90 },
      { id: "flight", height: 10000, pitch: -90 },
      { id: "orbit", height: 250000, pitch: -90 },
    ],
    targetHeight: 2750,
    regionHalfWidthPixels: 20,
  },
  viewport: {
    width: 1024,
    height: 768,
  },
  readiness: {
    kind: "settleFrames",
    frames: 28,
  },
});
