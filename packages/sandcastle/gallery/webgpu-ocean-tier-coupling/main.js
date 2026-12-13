import * as Cesium from "cesium";

const viewer = await Cesium.Viewer.createAsync("cesiumContainer", {
  contextOptions: { renderer: "webgpu" },
  qualityPreset: "high",
  timeline: false,
  animation: false,
});

const scene = viewer.scene;
const globe = scene.globe;
window.viewer = viewer;

viewer.clock.currentTime = Cesium.JulianDate.fromIso8601(
  "2026-06-21T20:00:00Z",
);
viewer.clock.shouldAnimate = false;

globe.water.ocean.enabled = true;
globe.water.ocean.windSpeed = 12.0;

const syntheticHydroTile = {
  sourceId: "overture-maps-water",
  baseWidth: 8,
  baseHeight: 8,
  levels: [
    {
      level: 0,
      width: 8,
      height: 8,
      hydroRgba: new Uint8Array(8 * 8 * 4).fill(255),
      bathyRgba: new Uint8Array(8 * 8 * 4).fill(64),
    },
  ],
  waterCoverage: 1.0,
  meanDepthMeters: 85.0,
  hasAuthoritativeHydrography: true,
};

const enableCoupling = document.getElementById("enableCoupling");
const enableHydro = document.getElementById("enableHydro");
const windSlider = document.getElementById("windSlider");
const windVal = document.getElementById("windVal");
const presetSelect = document.getElementById("presetSelect");
const statusEl = document.getElementById("oceanStatus");

function syncOcean() {
  const wind = Number(windSlider.value);
  windVal.textContent = String(wind);
  globe.water.ocean.windSpeed = wind;
  scene.qualityPreset = presetSelect.value;
  const prim = globe.water.ocean.primitive;
  if (prim) {
    prim.enableTierCoupling = enableCoupling.checked;
    prim.hydrographyTile = enableHydro.checked ? syntheticHydroTile : null;
  }
  scene.requestRender();
}

function setAltitudeView(heightMeters, pitchDeg) {
  viewer.camera.setView({
    destination: Cesium.Cartesian3.fromDegrees(-159.52, 22.24, heightMeters),
    orientation: {
      heading: Cesium.Math.toRadians(225),
      pitch: Cesium.Math.toRadians(pitchDeg),
      roll: 0,
    },
  });
  scene.requestRender();
}

scene.postRender.addEventListener(() => {
  const prim = globe.water.ocean.primitive;
  if (!prim) {
    statusEl.textContent = "Ocean primitive not attached";
    return;
  }
  const ssrW =
    typeof prim._ssrWeight === "number" ? prim._ssrWeight.toFixed(2) : "—";
  const envW =
    typeof prim._envMapWeight === "number"
      ? prim._envMapWeight.toFixed(2)
      : "—";
  statusEl.textContent = `Tier: ${prim._activeWaterTierName ?? "pending"} (#${prim._activeWaterTierId ?? "?"}) | Coupled: ${Boolean(prim.enableTierCoupling)} | HydroBypass: ${Boolean(prim._hydrographyBypassHeuristic)} | SSR/Env: ${ssrW}/${envW}`;
});

enableCoupling.addEventListener("change", syncOcean);
enableHydro.addEventListener("change", syncOcean);
windSlider.addEventListener("input", syncOcean);
presetSelect.addEventListener("change", syncOcean);
document
  .getElementById("altOrbitBtn")
  .addEventListener("click", () => setAltitudeView(250000, -55));
document
  .getElementById("altFlightBtn")
  .addEventListener("click", () => setAltitudeView(2200, -24));
document
  .getElementById("altSeaBtn")
  .addEventListener("click", () => setAltitudeView(18, -12));

setAltitudeView(2200, -24);
syncOcean();
