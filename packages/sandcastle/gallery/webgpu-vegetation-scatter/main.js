import * as Cesium from "cesium";

const viewer = await Cesium.Viewer.createAsync("cesiumContainer", {
  contextOptions: { renderer: "webgpu" },
  terrain: Cesium.Terrain.fromWorldTerrain({ requestWaterMask: true }),
  shouldAnimate: true,
});

const scene = viewer.scene;
scene.globe.enableLighting = true;
scene.globe.depthTestAgainstTerrain = true;
viewer.clock.currentTime = Cesium.JulianDate.fromIso8601(
  "2026-06-21T19:30:00Z",
);
window.viewer = viewer;

// [WIP] Global camera-following vegetation scatter groundwork:
// snaps world-locked cells around the camera anywhere on Earth, resolves local
// latitude/elevation biomes, samples World Terrain heights (`globe.getHeight`),
// excludes submerged ocean cells, and exposes an async `tileProvider` hook for
// future ESA WorldCover / Overture Landcover PMTiles streaming.
const vegetation = new Cesium.VegetationScatterCollection({
  show: true,
  globalStreaming: true,
  globe: scene.globe,
  cellStepMeters: 240,
  activeSpanMeters: 950,
  maxStreamingAltitudeMeters: 8500,
  minLandElevationMeters: 1.5,
  gridCols: 44,
  gridRows: 44,
  maxInstances: 4096,
  seed: 2026,
  windX: 3.0,
  windY: 1.2,
  bendScale: 0.12,
});

scene.primitives.add(vegetation);

const BIOME_SITES = {
  ggp: {
    label: "Golden Gate Park",
    lon: -122.486,
    lat: 37.768,
    height: 185,
    heading: 15,
    pitch: -20,
    time: "2026-06-21T19:30:00Z",
  },
  yosemite: {
    label: "Yosemite Valley",
    lon: -119.594,
    lat: 37.742,
    height: 1550,
    heading: 65,
    pitch: -18,
    time: "2026-06-21T19:00:00Z",
  },
  amazon: {
    label: "Amazon Basin",
    lon: -60.62,
    lat: -3.12,
    height: 220,
    heading: 40,
    pitch: -22,
    time: "2026-06-21T15:30:00Z",
  },
  norway: {
    label: "Norwegian Fjord",
    lon: 7.12,
    lat: 62.105,
    height: 460,
    heading: 310,
    pitch: -22,
    time: "2026-06-21T11:30:00Z",
  },
  kyoto: {
    label: "Kyoto Cedar Hills",
    lon: 135.79,
    lat: 35.065,
    height: 360,
    heading: 35,
    pitch: -20,
    time: "2026-06-21T03:00:00Z",
  },
};

function flyToSite(key) {
  const s = BIOME_SITES[key] ?? BIOME_SITES.ggp;
  viewer.clock.currentTime = Cesium.JulianDate.fromIso8601(s.time);
  viewer.camera.setView({
    destination: Cesium.Cartesian3.fromDegrees(s.lon, s.lat, s.height),
    orientation: {
      heading: Cesium.Math.toRadians(s.heading),
      pitch: Cesium.Math.toRadians(s.pitch),
      roll: 0,
    },
  });
  vegetation.markDirty();
  scene.requestRender();
}

flyToSite("ggp");

const vegShow = document.getElementById("vegShow");
const globalMode = document.getElementById("globalMode");
const windSlider = document.getElementById("windSlider");
const windVal = document.getElementById("windVal");
const hdrToggle = document.getElementById("hdrToggle");
const presetSelect = document.getElementById("presetSelect");
const siteSelect = document.getElementById("siteSelect");
const statusEl = document.getElementById("vegStatus");

function syncUi() {
  vegetation.show = vegShow.checked;
  vegetation.options.globalStreaming = globalMode.checked;
  vegetation.options.windX = Number(windSlider.value);
  windVal.textContent = Number(windSlider.value).toFixed(1);
  scene.highDynamicRange = hdrToggle.checked;
  scene.qualityPreset = presetSelect.value;
  vegetation.markDirty();
  scene.requestRender();
}

let lastHudMs = 0;
scene.postRender.addEventListener(() => {
  const now = performance.now();
  if (now - lastHudMs < 200) {
    return;
  }
  lastHudMs = now;
  const st = vegetation.streamingStats;
  statusEl.textContent = [
    `[WIP] Mode: ${st.mode} | Backend: ${scene.context.rendererType}`,
    `Cell: ${st.activeCellKey || "pending"} | Biome: ${st.biome}`,
    `Trees: ${st.instanceCount} | Water rejected: ${st.waterRejectedCells} | Mean DEM: ${st.meanElevationMeters.toFixed(1)} m`,
    `Active: ${st.active} | Preset: ${scene.qualityPreset}`,
  ].join("\n");
});

vegShow.addEventListener("change", syncUi);
globalMode.addEventListener("change", syncUi);
windSlider.addEventListener("input", syncUi);
hdrToggle.addEventListener("change", syncUi);
presetSelect.addEventListener("change", syncUi);
siteSelect.addEventListener("change", () => flyToSite(siteSelect.value));

syncUi();
