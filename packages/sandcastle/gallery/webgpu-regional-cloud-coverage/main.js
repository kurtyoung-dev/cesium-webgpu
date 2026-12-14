import * as Cesium from "cesium";

const viewer = await Cesium.Viewer.createAsync("cesiumContainer", {
  contextOptions: { renderer: "webgpu", useReverseZ: true },
  qualityPreset: "high",
  shouldAnimate: true,
});

const scene = viewer.scene;
const globe = scene.globe;
window.viewer = viewer;

const FIXED_ISO = "2026-06-21T18:00:00.000Z";
const FIXED_TIME_MS = Date.parse(FIXED_ISO);
viewer.clock.currentTime = Cesium.JulianDate.fromIso8601(FIXED_ISO);
viewer.clock.shouldAnimate = true;
viewer.clock.multiplier = 1.0;

scene.highDynamicRange = true;
scene.skyAtmosphere.show = true;

let regionalFetches = 0;

function createOfflineRegionalSource() {
  const width = 128;
  const height = 128;
  const bounds = {
    west: Cesium.Math.toRadians(-106),
    east: Cesium.Math.toRadians(-84),
    south: Cesium.Math.toRadians(28),
    north: Cesium.Math.toRadians(46),
  };
  const baseSource = new Cesium.SyntheticWeatherSource();
  return {
    getCapabilities() {
      return {
        label: "Offline Dated Regional Storm Cell",
        timeSupport: "historical",
      };
    },
    async fetchField(request) {
      const field = await baseSource.fetchField(request);
      // Attenuate global background so the sharper 128x128 regional storm reads clearly
      const scaled = field.cloudCover
        ? field.cloudCover.map((v) => v * 0.12)
        : field.cloudCover;
      return {
        ...field,
        cloudCover: scaled,
        source: "offline-regional-storm",
        validTime: FIXED_ISO,
      };
    },
    regionalCoverage: {
      describe(timeMs, lon, lat) {
        if (
          lon < bounds.west ||
          lon > bounds.east ||
          lat < bounds.south ||
          lat > bounds.north
        ) {
          return undefined;
        }
        return {
          id: "na-storm-cell-0",
          source: "offline-regional-storm",
          timeMs,
          layer: "coverage",
          encoding: "observed-inferred-rgba8",
          bounds,
          width,
          height,
        };
      },
      async fetch(descriptor) {
        regionalFetches += 1;
        const bytes = new Uint8Array(width * height * 4);
        for (let y = 0; y < height; y++) {
          const ny = (y / (height - 1)) * 2 - 1;
          for (let x = 0; x < width; x++) {
            const nx = (x / (width - 1)) * 2 - 1;
            const r = Math.hypot(nx * 0.9, ny * 1.1);
            const swirl = 0.5 + 0.5 * Math.sin(nx * 4.5 + ny * 3.0);
            const storm = Math.max(
              0,
              Math.min(1, (1.1 - r) * (0.65 + 0.35 * swirl)),
            );
            const idx = (y * width + x) * 4;
            bytes[idx + 0] = Math.round(storm * 245);
            bytes[idx + 1] = 255;
            bytes[idx + 2] = 0;
            bytes[idx + 3] = 0;
          }
        }
        return { ...descriptor, bytes };
      },
    },
  };
}

const provider = new Cesium.WeatherProvider(createOfflineRegionalSource());
provider.setTime(new Date(FIXED_TIME_MS));

globe.defaultCloudCollection.enableVolumetric = true;
globe.defaultCloudCollection.volumetric.weatherProvider = provider;
globe.defaultCloudCollection.volumetric.experimental.cloudRegionalCoverage = true;
globe.defaultCloudCollection.volumetric.cloudCoverage = 0.55;
globe.defaultCloudCollection.volumetric.cloudDensity = 0.45;

viewer.camera.setView({
  destination: Cesium.Cartesian3.fromDegrees(-95.0, 32.5, 650000),
  orientation: {
    heading: Cesium.Math.toRadians(0),
    pitch: Cesium.Math.toRadians(-56),
    roll: 0,
  },
});

const enableRegional = document.getElementById("enableRegional");
const hdrToggle = document.getElementById("hdrToggle");
const covSlider = document.getElementById("covSlider");
const covVal = document.getElementById("covVal");
const presetSelect = document.getElementById("presetSelect");
const statusEl = document.getElementById("regCloudStatus");

function syncClouds() {
  covVal.textContent = Number(covSlider.value).toFixed(2);
  scene.highDynamicRange = hdrToggle.checked;
  scene.qualityPreset = presetSelect.value;
  globe.defaultCloudCollection.volumetric.experimental.cloudRegionalCoverage =
    enableRegional.checked;
  globe.defaultCloudCollection.volumetric.cloudCoverage = Number(
    covSlider.value,
  );
  scene.requestRender();
}

scene.postRender.addEventListener(() => {
  statusEl.textContent = `HDR: ${scene.highDynamicRange} | ReverseZ: ${scene.context.reverseZ} | Regional: ${globe.defaultCloudCollection.volumetric.experimental.cloudRegionalCoverage} | Fetches: ${regionalFetches} | Preset: ${scene.qualityPreset}`;
});

enableRegional.addEventListener("change", syncClouds);
hdrToggle.addEventListener("change", syncClouds);
covSlider.addEventListener("input", syncClouds);
presetSelect.addEventListener("change", syncClouds);

syncClouds();
