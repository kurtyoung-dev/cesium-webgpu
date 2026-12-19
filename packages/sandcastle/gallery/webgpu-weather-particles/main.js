import * as Cesium from "cesium";

const viewer = await Cesium.Viewer.createAsync("cesiumContainer", {
  contextOptions: { renderer: "webgpu" },
  terrain: Cesium.Terrain.fromWorldTerrain(),
  shouldAnimate: true,
});
viewer.clock.currentTime = Cesium.JulianDate.fromIso8601(
  "2026-06-21T20:00:00Z",
);
viewer.clock.multiplier = 1.0;

const viewModel = {
  enabled: true,
  weatherType: "0",
  intensity: 0.85,
  windSpeed: 16,
};

function applyWeather() {
  const scene = viewer.scene;
  scene.enableWeather = Boolean(viewModel.enabled);
  scene.weatherSpawnRadius = 140;
  scene.weatherType = parseInt(viewModel.weatherType, 10);
  scene.weatherIntensity = Number(viewModel.intensity);
  scene.weatherWindSpeed = Number(viewModel.windSpeed);
  scene.requestRender();
}

Cesium.knockout.track(viewModel);
const toolbar = document.getElementById("toolbar");
Cesium.knockout.applyBindings(viewModel, toolbar);
for (const name in viewModel) {
  if (Object.prototype.hasOwnProperty.call(viewModel, name)) {
    Cesium.knockout.getObservable(viewModel, name).subscribe(applyWeather);
  }
}
applyWeather();

viewer.camera.setView({
  destination: Cesium.Cartesian3.fromDegrees(-122.42, 37.81, 420),
  orientation: {
    heading: Cesium.Math.toRadians(300),
    pitch: Cesium.Math.toRadians(-10),
  },
});
