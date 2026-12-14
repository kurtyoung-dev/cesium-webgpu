import * as Cesium from "cesium";

const viewer = await Cesium.Viewer.createAsync("cesiumContainer", {
  contextOptions: { renderer: "webgpu" },
  shouldAnimate: true,
});

const scene = viewer.scene;
window.viewer = viewer;

// Night polar solstice for crisp auroral curtains against Earth limb
viewer.clock.currentTime = Cesium.JulianDate.fromIso8601(
  "2026-12-21T01:30:00Z",
);
viewer.clock.shouldAnimate = true;
viewer.clock.multiplier = 1.0;

scene.globe.enableLighting = true;
scene.highDynamicRange = true;
scene.aurora = {
  enabled: true,
  activity: 6 / 9,
  intensityScale: 1.8,
  minAltitudeMeters: 100000,
  maxAltitudeMeters: 350000,
  curtainSteps: 14,
};

function buildSyntheticOvationPacket(kpFraction) {
  const w = 360;
  const h = 181;
  const data = new Float32Array(w * h);
  const centerLatDeg = 67.5 - kpFraction * 14.0;
  const sigmaDeg = 4.2 + kpFraction * 2.5;
  for (let y = 0; y < h; y++) {
    const latDeg = 90 - y;
    const absLat = Math.abs(latDeg);
    const dLat = (absLat - centerLatDeg) / sigmaDeg;
    const band = Math.exp(-dLat * dLat);
    if (band < 0.02) {
      continue;
    }
    for (let x = 0; x < w; x++) {
      const lonRad = ((x - 180) * Math.PI) / 180;
      const curtain =
        0.55 +
        0.45 * Math.sin(lonRad * 11 + kpFraction * 6.0) * Math.cos(lonRad * 5);
      data[y * w + x] = Math.max(
        0,
        Math.min(1, band * (0.65 + 0.55 * curtain)),
      );
    }
  }
  return {
    oval: {
      authority: "ovation",
      frame: "geographic",
      hemisphere: "both",
      gridWidth: w,
      gridHeight: h,
      intensity: data,
      bounds: {
        west: -Math.PI,
        south: -Math.PI / 2,
        east: Math.PI,
        north: Math.PI / 2,
      },
      intensityScale: "normalized",
    },
  };
}

const enableAurora = document.getElementById("enableAurora");
const modeSelect = document.getElementById("modeSelect");
const kpSlider = document.getElementById("kpSlider");
const intensitySlider = document.getElementById("intensitySlider");
const hdrToggle = document.getElementById("hdrToggle");
const kpVal = document.getElementById("kpVal");
const intVal = document.getElementById("intVal");
const statusEl = document.getElementById("auroraStatus");

const ovalModel = new Cesium.AuroralOvalModel();

function applyAuroraConfig() {
  const kp = Number(kpSlider.value);
  const kpFrac = kp / 9;
  kpVal.textContent = String(kp);
  intVal.textContent = Number(intensitySlider.value).toFixed(1);
  scene.highDynamicRange = hdrToggle.checked;
  scene.aurora = {
    enabled: enableAurora.checked,
    activity: kpFrac,
    intensityScale: Number(intensitySlider.value),
    minAltitudeMeters: 100000,
    maxAltitudeMeters: 350000,
    curtainSteps: 14,
    spaceWeatherPacket:
      modeSelect.value === "ovation"
        ? buildSyntheticOvationPacket(kpFrac)
        : undefined,
  };
  const b = ovalModel.boundaries(kp, 0.0, Cesium.AuroralOvalHemisphere.NORTH);
  statusEl.textContent = `Renderer: ${scene.context.rendererType} | HDR: ${scene.highDynamicRange} | Mode: ${modeSelect.value} | North Oval: ${Cesium.Math.toDegrees(b.equatorwardLatitude).toFixed(1)}°..${Cesium.Math.toDegrees(b.polewardLatitude).toFixed(1)}°`;
  scene.requestRender();
}

function setArcticOrbit() {
  viewer.camera.setView({
    destination: Cesium.Cartesian3.fromDegrees(19.0, 56.0, 2400000),
    orientation: {
      heading: Cesium.Math.toRadians(0),
      pitch: Cesium.Math.toRadians(-35),
      roll: 0,
    },
  });
}

function setTromsoGround() {
  viewer.camera.setView({
    destination: Cesium.Cartesian3.fromDegrees(18.95, 69.65, 180),
    orientation: {
      heading: Cesium.Math.toRadians(180),
      pitch: Cesium.Math.toRadians(22),
      roll: 0,
    },
  });
}

function setAntarcticOrbit() {
  viewer.camera.setView({
    destination: Cesium.Cartesian3.fromDegrees(120.0, -55.0, 2400000),
    orientation: {
      heading: Cesium.Math.toRadians(180),
      pitch: Cesium.Math.toRadians(-35),
      roll: 0,
    },
  });
}

enableAurora.addEventListener("change", applyAuroraConfig);
modeSelect.addEventListener("change", applyAuroraConfig);
kpSlider.addEventListener("input", applyAuroraConfig);
intensitySlider.addEventListener("input", applyAuroraConfig);
hdrToggle.addEventListener("change", applyAuroraConfig);
document
  .getElementById("viewOrbitBtn")
  .addEventListener("click", setArcticOrbit);
document
  .getElementById("viewTromsoBtn")
  .addEventListener("click", setTromsoGround);
document
  .getElementById("viewAustralisBtn")
  .addEventListener("click", setAntarcticOrbit);

setArcticOrbit();
applyAuroraConfig();
