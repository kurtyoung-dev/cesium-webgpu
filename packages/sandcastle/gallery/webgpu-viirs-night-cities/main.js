import * as Cesium from "cesium";

const viewer = await Cesium.Viewer.createAsync("cesiumContainer", {
  contextOptions: { renderer: "webgpu" },
  timeline: false,
  animation: false,
});

const scene = viewer.scene;
window.viewer = viewer;

// Night over Tokyo Bay (14:00Z = 23:00 JST)
viewer.clock.currentTime = Cesium.JulianDate.fromIso8601(
  "2026-06-21T14:00:00Z",
);
viewer.clock.shouldAnimate = false;

scene.globe.enableLighting = true;
scene.globe.nightImagery = true;
scene.highDynamicRange = true;

viewer.camera.setView({
  destination: Cesium.Cartesian3.fromDegrees(139.68, 35.45, 22000),
  orientation: {
    heading: Cesium.Math.toRadians(15),
    pitch: Cesium.Math.toRadians(-12),
    roll: 0,
  },
});

const enableViirs = document.getElementById("enableViirs");
const radSlider = document.getElementById("radSlider");
const ledSlider = document.getElementById("ledSlider");
const hdrToggle = document.getElementById("hdrToggle");
const radVal = document.getElementById("radVal");
const ledVal = document.getElementById("ledVal");
const statusEl = document.getElementById("viirsStatus");

function syncViirs() {
  const rad = Number(radSlider.value);
  const led = Number(ledSlider.value);
  radVal.textContent = String(rad);
  ledVal.textContent = led.toFixed(2);
  scene.highDynamicRange = hdrToggle.checked;

  scene.nightCityLights = enableViirs.checked
    ? {
        enabled: true,
        representativeRadianceNwCm2Sr: rad,
        roadDensity: 0.85,
        buildingFraction: 0.72,
        ledFraction: led,
        cells: [
          {
            longitudeRad: Cesium.Math.toRadians(139.767),
            latitudeRad: Cesium.Math.toRadians(35.681),
            viirsRadianceNwCm2Sr: rad,
            roadDensity: 0.9,
            ledFraction: led,
          },
          {
            longitudeRad: Cesium.Math.toRadians(139.638),
            latitudeRad: Cesium.Math.toRadians(35.443),
            viirsRadianceNwCm2Sr: rad * 0.8,
            roadDensity: 0.8,
            ledFraction: led,
          },
        ],
      }
    : { enabled: false };
  scene.requestRender();
}

scene.postRender.addEventListener(() => {
  const pub = scene._frameState?.nightCityLights;
  if (pub?.enabled) {
    statusEl.textContent = `Contributors: ${pub.contributorCount} | Stage: ${pub.surfaceEmission.stage} | Bloom: ${pub.surfaceEmission.streetBloomIntensity.toFixed(2)}`;
  } else {
    statusEl.textContent = "VIIRS Skyglow: disabled";
  }
});

enableViirs.addEventListener("change", syncViirs);
radSlider.addEventListener("input", syncViirs);
ledSlider.addEventListener("input", syncViirs);
hdrToggle.addEventListener("change", syncViirs);

syncViirs();
