// Rig record for the cloud wind-tensor overlay from orbit over a weather-map
// deck, the scene of the switch cells E-SW-cloud-debug-wind-tensor and its
// three other modes.
//
// @purpose Rig record for the landing switch cells E-SW-cloud-debug-wind-tensor, -mode2, -mode3 and -mode4: a nadir camera 2,600 km over (-95, 38) at the pinned instant 2026-06-21T18:00:00Z, the managed volumetric deck on with the weather map on and one deck (no multi-deck), coverage 0.6, density 0.9.
// @status ACTIVE
//
// THE OVERLAY'S ONE PATH. The cloud march draws the wind-tensor overlay only
// in its orbital weather-map branch: a camera 210,000 m up or higher, the
// weather map on, no multi-deck (and none of the realized-preview, vertical
// or populations variants, which this rig asks for none of). This rig:
//
//   camera height   2,600,000 m (210,000 m or more)
//   weather map     on  (`cloudWeatherMap: true`)
//   multi-deck      off (`cloudMultiDeck: false`)
//
// It is `weather-map-wide-on`'s view with the clock pinned and the deck count
// stated, so the four modes are drawn over one weather state.
//
// WHO RENDERS IT. `probe-landing-cells.mjs --cells
// E-SW-cloud-debug-wind-tensor` (and `-mode2`, `-mode3`, `-mode4`), through
// `lib/landing-cell-stage.mjs` (the `cloud*` dials through the cloud probe
// harness) and the switch dial `switchCloudDebugWindTensor` of
// `lib/landing-switch-dials.mjs`.

export default Object.freeze({
  id: "cloud-wind-tensor-orbit-wx",
  tags: ["weather"],
  page: "Apps/CesiumViewer/index.html",
  renderers: ["webgpu"],
  description:
    "The weather-map deck from orbit: nadir 2,600 km over (-95, 38) at the pinned instant 2026-06-21T18:00:00Z; the managed volumetric deck on with the weather map on and a single deck, coverage 0.6, density 0.9, layer 1,500 to 4,000 m, wind 0; 1024x768, WebGPU only.",
  declaredBy: "weather-map-wide-on (clock pinned, single deck stated)",
  camera: {
    lon: -95,
    lat: 38,
    height: 2600000,
    heading: 0,
    pitch: -1.5707963267948966,
    roll: 0,
  },
  clock: "2026-06-21T18:00:00Z",
  dials: {
    cloudsEnabled: true,
    cloudWeatherMap: true,
    cloudCoverage: 0.6,
    cloudDensity: 0.9,
    cloudLayerBottom: 1500,
    cloudLayerTop: 4000,
    cloudWindSpeed: 0,
    cloudMultiDeck: false,
  },
  viewport: {
    width: 1024,
    height: 768,
  },
  readiness: {
    kind: "settleFrames",
    frames: 120,
  },
});
