import * as Cesium from "cesium";

const viewer = await Cesium.Viewer.createAsync("cesiumContainer", {
  contextOptions: { renderer: "webgpu" },
  timeline: false,
  animation: false,
});

const scene = viewer.scene;
window.viewer = viewer;

const lonDeg = -122.42;
const latDeg = 37.78;
const spanDeg = 0.004;

const vegetation = new Cesium.VegetationScatterCollection({
  show: true,
  west: Cesium.Math.toRadians(lonDeg - spanDeg),
  south: Cesium.Math.toRadians(latDeg - spanDeg),
  east: Cesium.Math.toRadians(lonDeg + spanDeg),
  north: Cesium.Math.toRadians(latDeg + spanDeg),
  gridCols: 40,
  gridRows: 40,
  maxInstances: 4096,
  seed: 2026,
  biome: "temperate-forest",
  windX: 3.0,
  windY: 1.2,
  bendScale: 0.12,
  species: [
    { speciesId: 0, weight: 0.6, minHeightMeters: 6, maxHeightMeters: 16 },
    { speciesId: 1, weight: 0.4, minHeightMeters: 3, maxHeightMeters: 9 },
  ],
});

scene.primitives.add(vegetation);

viewer.camera.setView({
  destination: Cesium.Cartesian3.fromDegrees(lonDeg, latDeg - 0.0022, 48),
  orientation: {
    heading: Cesium.Math.toRadians(0),
    pitch: Cesium.Math.toRadians(-14),
    roll: 0,
  },
});

const vegShow = document.getElementById("vegShow");
const windSlider = document.getElementById("windSlider");
const windVal = document.getElementById("windVal");
const hdrToggle = document.getElementById("hdrToggle");
const presetSelect = document.getElementById("presetSelect");
const statusEl = document.getElementById("vegStatus");

function syncUi() {
  vegetation.show = vegShow.checked;
  vegetation.options.windX = Number(windSlider.value);
  windVal.textContent = Number(windSlider.value).toFixed(1);
  scene.highDynamicRange = hdrToggle.checked;
  scene.qualityPreset = presetSelect.value;
  statusEl.textContent = `Backend: ${scene.context.rendererType} | Preset: ${scene.qualityPreset} | HDR: ${scene.highDynamicRange}`;
  scene.requestRender();
}

vegShow.addEventListener("change", syncUi);
windSlider.addEventListener("input", syncUi);
hdrToggle.addEventListener("change", syncUi);
presetSelect.addEventListener("change", syncUi);

syncUi();
