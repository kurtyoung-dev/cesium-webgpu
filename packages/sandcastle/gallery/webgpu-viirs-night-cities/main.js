import * as Cesium from "cesium";

const viewer = await Cesium.Viewer.createAsync("cesiumContainer", {
  contextOptions: { renderer: "webgpu" },
  shouldAnimate: true,
});

const scene = viewer.scene;
window.viewer = viewer;

scene.globe.enableLighting = true;
scene.globe.nightImagery = true;
scene.highDynamicRange = true;

// Global night-side orbital presets — each jumps the UTC clock to local night
// (~23:00 local solar time) so VIIRS global corridors + globe night imagery
// illuminate cleanly anywhere on Earth.
const NIGHT_REGIONS = {
  tokyo: {
    label: "Tokyo & Kanto Plain",
    lon: 139.5,
    lat: 33.2,
    height: 920000,
    heading: 5,
    pitch: -62,
    time: "2026-06-21T14:00:00Z",
  },
  europe: {
    label: "Western Europe",
    lon: 4.5,
    lat: 47.0,
    height: 1450000,
    heading: 0,
    pitch: -65,
    time: "2026-06-21T23:30:00Z",
  },
  usEast: {
    label: "US East Coast",
    lon: -75.5,
    lat: 37.5,
    height: 1250000,
    heading: 350,
    pitch: -62,
    time: "2026-06-21T04:30:00Z",
  },
  nile: {
    label: "Nile Delta & Cairo",
    lon: 31.2,
    lat: 27.5,
    height: 1050000,
    heading: 0,
    pitch: -62,
    time: "2026-06-21T21:30:00Z",
  },
  india: {
    label: "Northern India",
    lon: 79.0,
    lat: 24.5,
    height: 1450000,
    heading: 0,
    pitch: -64,
    time: "2026-06-21T18:00:00Z",
  },
  saoPaulo: {
    label: "São Paulo & Rio",
    lon: -45.5,
    lat: -25.8,
    height: 1100000,
    heading: 0,
    pitch: -62,
    time: "2026-06-21T02:30:00Z",
  },
};

function flyToRegion(key) {
  const r = NIGHT_REGIONS[key] ?? NIGHT_REGIONS.tokyo;
  viewer.clock.currentTime = Cesium.JulianDate.fromIso8601(r.time);
  viewer.clock.shouldAnimate = true;
  viewer.clock.multiplier = 1.0;
  viewer.camera.setView({
    destination: Cesium.Cartesian3.fromDegrees(r.lon, r.lat, r.height),
    orientation: {
      heading: Cesium.Math.toRadians(r.heading),
      pitch: Cesium.Math.toRadians(r.pitch),
      roll: 0,
    },
  });
  scene.requestRender();
}

const enableViirs = document.getElementById("enableViirs");
const globalCatalogToggle = document.getElementById("globalCatalogToggle");
const regionSelect = document.getElementById("regionSelect");
const radSlider = document.getElementById("radSlider");
const ledSlider = document.getElementById("ledSlider");
const hdrToggle = document.getElementById("hdrToggle");
const radVal = document.getElementById("radVal");
const ledVal = document.getElementById("ledVal");
const statusEl = document.getElementById("viirsStatus");

function syncViirs() {
  const radScale = Number(radSlider.value) / 85.0;
  const led = Number(ledSlider.value);
  radVal.textContent = `${Number(radSlider.value)}%`;
  ledVal.textContent = led.toFixed(2);
  scene.highDynamicRange = hdrToggle.checked;

  // [WIP] Enable the global 64-corridor permissive NASA VIIRS Black Marble
  // catalog so orbiting anywhere on Earth's night side automatically feeds the
  // nearest 8 skyglow contributors & linear-HDR surface emission.
  scene.nightCityLights = enableViirs.checked
    ? {
        enabled: true,
        globalCatalog: globalCatalogToggle.checked,
        radianceScale: radScale,
        roadDensity: 0.85,
        buildingFraction: 0.72,
        ledFraction: led,
        cells: globalCatalogToggle.checked
          ? undefined
          : [
              {
                longitudeRad: Cesium.Math.toRadians(139.767),
                latitudeRad: Cesium.Math.toRadians(35.681),
                viirsRadianceNwCm2Sr: 115 * radScale,
                roadDensity: 0.9,
                ledFraction: led,
              },
              {
                longitudeRad: Cesium.Math.toRadians(139.638),
                latitudeRad: Cesium.Math.toRadians(35.443),
                viirsRadianceNwCm2Sr: 92 * radScale,
                roadDensity: 0.8,
                ledFraction: led,
              },
            ],
      }
    : { enabled: false };
  scene.requestRender();
}

let lastHudMs = 0;
scene.postRender.addEventListener(() => {
  const now = performance.now();
  if (now - lastHudMs < 200) {
    return;
  }
  lastHudMs = now;
  const pub = scene._frameState?.nightCityLights;
  if (pub?.enabled) {
    statusEl.textContent = [
      `[WIP] Mode: ${pub.mode} | Tile: ${pub.activeTileKey ?? "local"}`,
      `Nearest: ${pub.activeRegionName ?? "Manual Cells"}`,
      `Contributors: ${pub.contributorCount} | Stage: ${pub.surfaceEmission.stage}`,
      `Bloom: ${pub.surfaceEmission.streetBloomIntensity.toFixed(2)} | HDR: ${scene.highDynamicRange}`,
    ].join("\n");
  } else {
    statusEl.textContent = "[WIP] VIIRS Skyglow: disabled";
  }
});

enableViirs.addEventListener("change", syncViirs);
globalCatalogToggle.addEventListener("change", syncViirs);
radSlider.addEventListener("input", syncViirs);
ledSlider.addEventListener("input", syncViirs);
hdrToggle.addEventListener("change", syncViirs);
regionSelect.addEventListener("change", () => flyToRegion(regionSelect.value));

flyToRegion("tokyo");
syncViirs();
