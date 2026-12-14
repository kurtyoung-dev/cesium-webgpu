import * as Cesium from "cesium";

// Force WebGPU — God Rays is a WebGPU-only effect today.
const viewer = await Cesium.Viewer.createAsync("cesiumContainer", {
  contextOptions: { renderer: "webgpu" },
  terrain: Cesium.Terrain.fromWorldTerrain(),
  shouldAnimate: true,
});
viewer.scene.globe.enableLighting = true;
// Pin golden-hour sunset over Marin Headlands / Golden Gate so the sun sits just
// above the western ridge and casts crisp radial crepuscular god rays.
viewer.clock.currentTime = Cesium.JulianDate.fromIso8601(
  "2026-06-21T03:05:00Z",
);
viewer.clock.multiplier = 1.0;

const viewModel = {
  enabled: true,
  density: 0.96,
  decay: 0.95,
  weight: 0.65,
  exposure: 0.22,
  sampleCount: 64,
};

function applyConfig() {
  viewer.scene.godRayEnabled = Boolean(viewModel.enabled);
  viewer.scene.godRayConfig = {
    density: Number(viewModel.density),
    decay: Number(viewModel.decay),
    weight: Number(viewModel.weight),
    exposure: Number(viewModel.exposure),
    sampleCount: Math.round(Number(viewModel.sampleCount)),
  };
  viewer.scene.requestRender();
}

Cesium.knockout.track(viewModel);
const toolbar = document.getElementById("toolbar");
Cesium.knockout.applyBindings(viewModel, toolbar);
for (const name in viewModel) {
  if (Object.prototype.hasOwnProperty.call(viewModel, name)) {
    Cesium.knockout.getObservable(viewModel, name).subscribe(applyConfig);
  }
}
applyConfig();

viewer.camera.setView({
  destination: Cesium.Cartesian3.fromDegrees(-122.42, 37.78, 850),
  orientation: {
    heading: Cesium.Math.toRadians(295),
    pitch: Cesium.Math.toRadians(4),
  },
});
