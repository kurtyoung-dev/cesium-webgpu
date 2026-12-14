import * as Cesium from "cesium";

// Works on BOTH WebGPU (FFT Doppler rip waves + 32k GPU streamlines + toroidal clipmap)
// and WebGL2 (192 KiB u_hydroFlowClipmap ocean/tidal/river flow parity).
const viewer = await Cesium.Viewer.createAsync("cesiumContainer", {
  terrain: Cesium.Terrain.fromWorldTerrain({ requestWaterMask: true }),
  shouldAnimate: true,
  baseLayerPicker: true,
  navigationInstructionsInitiallyVisible: false,
});

window.viewer = viewer;
const scene = viewer.scene;
const globe = scene.globe;

const TIDE_EPOCH_MS = Date.parse("2026-06-29T12:00:00Z");
const M2_PERIOD_HOURS = 12.4206012;

globe.enableLighting = true;
globe.showWaterEffect = true;
globe.globalWaterMask = true;
globe.lakeWaterMask = true;
globe.riverWaterMask = true;
globe.enableEnhancedOcean = true;
globe.hydroClipmapQuality = "medium";
// World Terrain's 30 m water mask reaches the ocean through the globe's own
// ocean-only clipmap, which the globe builds only when asked.
globe.autoHydroClipmap = true;
globe.water.flowAdvectionEnabled = true;

viewer.clock.shouldAnimate = true;
viewer.clock.multiplier = 1.0;
viewer.clock.currentTime = Cesium.JulianDate.fromDate(new Date(TIDE_EPOCH_MS));

const PRESETS = {
  gyres: {
    label: "Global Ocean Gyres",
    lonDeg: -62.0,
    latDeg: 32.0,
    heightM: 4800000,
    headingDeg: 0,
    pitchDeg: -86,
    streamlines: true,
    fftOcean: false,
    windSpeed: 10.0,
    windDirDeg: 225,
    tideHours: 0.0,
  },
  gulfStream: {
    label: "Gulf Stream Rip Waves",
    lonDeg: -70.5,
    latDeg: 35.6,
    heightM: 180,
    headingDeg: 235,
    pitchDeg: -17,
    streamlines: false,
    fftOcean: true,
    windSpeed: 16.0,
    windDirDeg: 225,
    tideHours: 1.2,
  },
  kuroshio: {
    label: "Kuroshio Current Jet",
    lonDeg: 141.0,
    latDeg: 34.2,
    heightM: 2400000,
    headingDeg: 0,
    pitchDeg: -82,
    streamlines: true,
    fftOcean: false,
    windSpeed: 12.0,
    windDirDeg: 215,
    tideHours: 2.0,
  },
  fundy: {
    label: "Bay of Fundy Tides",
    lonDeg: -64.35,
    latDeg: 45.32,
    heightM: 1850,
    headingDeg: 65,
    pitchDeg: -26,
    streamlines: false,
    fftOcean: true,
    windSpeed: 9.0,
    windDirDeg: 240,
    tideHours: 0.0,
  },
  amazon: {
    label: "Amazon Tidal River",
    lonDeg: -49.75,
    latDeg: -0.35,
    heightM: 1150,
    headingDeg: 72,
    pitchDeg: -28,
    streamlines: false,
    fftOcean: false,
    windSpeed: 7.5,
    windDirDeg: 95,
    tideHours: 3.1,
  },
  agulhas: {
    label: "Agulhas Retroflection",
    lonDeg: 21.5,
    latDeg: -37.2,
    heightM: 2600000,
    headingDeg: 0,
    pitchDeg: -82,
    streamlines: true,
    fftOcean: false,
    windSpeed: 16.0,
    windDirDeg: 270,
    tideHours: 4.5,
  },
};

const dom = {
  panel: document.getElementById("hydroFlowPanel"),
  togglePanelBtn: document.getElementById("togglePanelBtn"),
  flowEnabledCb: document.getElementById("flowEnabledCb"),
  streamlinesCb: document.getElementById("streamlinesCb"),
  fftOceanCb: document.getElementById("fftOceanCb"),
  tidePhaseSlider: document.getElementById("tidePhaseSlider"),
  tidePhaseVal: document.getElementById("tidePhaseVal"),
  playTideBtn: document.getElementById("playTideBtn"),
  windSpeedSlider: document.getElementById("windSpeedSlider"),
  windSpeedVal: document.getElementById("windSpeedVal"),
  windDirSlider: document.getElementById("windDirSlider"),
  windDirVal: document.getElementById("windDirVal"),
  opposeCurrentBtn: document.getElementById("opposeCurrentBtn"),
  clipmapQualitySelect: document.getElementById("clipmapQualitySelect"),
  telemetryBox: document.getElementById("telemetryBox"),
  presetButtons: [
    document.getElementById("presetGyres"),
    document.getElementById("presetGulfStream"),
    document.getElementById("presetKuroshio"),
    document.getElementById("presetFundy"),
    document.getElementById("presetAmazon"),
    document.getElementById("presetAgulhas"),
  ],
};

let activePresetKey = "gyres";
let streamlinesLayer;
let playTideCycle = false;
let tidePhaseHours = 0.0;
let lastAnimMs = performance.now();
let lastTelemetryMs = 0;

function compassFromUV(u, v) {
  const deg = ((Math.atan2(u, v) * 180) / Math.PI + 360) % 360;
  const dirs = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
  return `${dirs[Math.round(deg / 45) % 8]} ${String(Math.round(deg)).padStart(3, "0")}°`;
}

function clipmapVramMiB(preset) {
  if (preset === "low") {
    return "2.5";
  }
  if (preset === "high") {
    return "30.6";
  }
  if (preset === "ultra") {
    return "40.0";
  }
  return "10.0";
}

function syncStreamlinesLayer() {
  const want =
    Boolean(dom.flowEnabledCb.checked) &&
    Boolean(dom.streamlinesCb.checked) &&
    typeof Cesium.FlowFieldWindLayer === "function";

  if (!want) {
    if (streamlinesLayer) {
      scene.primitives.remove(streamlinesLayer);
      streamlinesLayer = undefined;
    }
    return;
  }

  const clipmap = globe.hydroFlowClipmap;
  if (!clipmap) {
    return;
  }
  if (!streamlinesLayer) {
    streamlinesLayer = scene.primitives.add(
      new Cesium.FlowFieldWindLayer({
        hydroFlowClipmap: clipmap,
        particleCount: 36000,
        speedScale: 0.0028,
        maxSpeed: 1.8,
        pixelSize: 4.0,
        alpha: 0.95,
        heightOffset: 24000,
        colorSlow: Cesium.Color.fromCssColorString("#38bdf8"),
        colorFast: Cesium.Color.fromCssColorString("#ffffff"),
      }),
    );
  }
}

function applyTideClock(hours) {
  tidePhaseHours =
    ((hours % M2_PERIOD_HOURS) + M2_PERIOD_HOURS) % M2_PERIOD_HOURS;
  viewer.clock.currentTime = Cesium.JulianDate.fromDate(
    new Date(TIDE_EPOCH_MS + tidePhaseHours * 3600 * 1000),
  );
  dom.tidePhaseSlider.value = tidePhaseHours.toFixed(2);
  dom.tidePhaseVal.textContent = `${tidePhaseHours.toFixed(2)} h`;
}

function syncEngine() {
  const flowOn = Boolean(dom.flowEnabledCb.checked);
  globe.water.flowAdvectionEnabled = flowOn;
  globe.hydroClipmapQuality = dom.clipmapQualitySelect.value;

  const windSpeed = Number(dom.windSpeedSlider.value);
  const windDirDeg = Number(dom.windDirSlider.value);
  dom.windSpeedVal.textContent = `${windSpeed.toFixed(1)} m/s`;
  dom.windDirVal.textContent = `${Math.round(windDirDeg)}°`;

  const wantFft = Boolean(dom.fftOceanCb.checked);
  if (globe.water.hasOcean || wantFft) {
    const ocean = globe.water.ocean;
    ocean.enabled = wantFft;
    if (wantFft) {
      ocean.ifftKernel = "stockham";
      ocean.spectrumModel = "jonswap";
      ocean.cascadeLengths = [379, 67, 11];
      ocean.wholeEarthCdlod = true;
      ocean.deepColor = new Cesium.Color(0.014, 0.092, 0.195, 1.0);
      ocean.windSpeed = windSpeed;
      ocean.windDirection = Cesium.Math.toRadians(windDirDeg);
      ocean.tideEnabled = true;
      ocean.tideExaggeration = activePresetKey === "fundy" ? 4.5 : 1.5;
      ocean.celestialReflection = true;
    }
  }

  syncStreamlinesLayer();
  scene.requestRender();
}

function selectPreset(key, immediate = false) {
  const preset = PRESETS[key];
  if (!preset) {
    return;
  }
  activePresetKey = key;
  for (const btn of dom.presetButtons) {
    if (btn) {
      btn.setAttribute("aria-pressed", String(btn.dataset.preset === key));
    }
  }
  dom.flowEnabledCb.checked = true;
  dom.streamlinesCb.checked = preset.streamlines;
  dom.fftOceanCb.checked = preset.fftOcean;
  dom.windSpeedSlider.value = String(preset.windSpeed);
  dom.windDirSlider.value = String(preset.windDirDeg);
  applyTideClock(preset.tideHours);

  const view = {
    destination: Cesium.Cartesian3.fromDegrees(
      preset.lonDeg,
      preset.latDeg,
      preset.heightM,
    ),
    orientation: {
      heading: Cesium.Math.toRadians(preset.headingDeg),
      pitch: Cesium.Math.toRadians(preset.pitchDeg),
      roll: 0,
    },
  };
  if (immediate) {
    viewer.camera.setView(view);
  } else {
    viewer.camera.flyTo({ ...view, duration: 1.6 });
  }
  syncEngine();
}

function updateTelemetry() {
  const backend = String(scene.context?.rendererType ?? "unknown");
  const flowCm = globe.hydroFlowClipmap;
  const clipPreset = dom.clipmapQualitySelect.value;
  const clipMiB = clipmapVramMiB(clipPreset);

  if (!flowCm || !flowCm.enabled) {
    dom.telemetryBox.textContent =
      `Backend: ${backend} | Flow: OFF (0 B active VRAM)\n` +
      `Clipmap Preset: ${clipPreset} (${clipMiB} MiB)`;
    return;
  }

  const gpuKiB = ((flowCm.gpuByteLength ?? 294976) / 1024).toFixed(1);
  const webglKiB = ((flowCm.webglByteLength ?? 196608) / 1024).toFixed(1);
  const carto = viewer.camera.positionCartographic;
  let currentLine = "Current: sampling...";
  let tideLine = `M2 Phase: ${tidePhaseHours.toFixed(2)} h`;
  if (carto && typeof flowCm.sampleAt === "function") {
    const s = flowCm.sampleAt(carto.longitude, carto.latitude);
    const speed = Math.hypot(s.uMps, s.vMps);
    const bearing = speed > 0.02 ? compassFromUV(s.uMps, s.vMps) : "slack";
    const sgn = s.surfaceShiftM >= 0 ? "+" : "";
    currentLine = `Current: ${speed.toFixed(2)} m/s (${bearing}) | u=${s.uMps.toFixed(2)} v=${s.vMps.toFixed(2)}`;
    tideLine = `Tide Shift: ${sgn}${s.surfaceShiftM.toFixed(2)} m | Shear: ${s.turbulence.toFixed(2)} | M2 ${tidePhaseHours.toFixed(2)} h`;
  }
  dom.telemetryBox.textContent =
    `Backend: ${backend} | Flow Buffer: ${gpuKiB} KiB (WebGPU) / ${webglKiB} KiB (WebGL2) | Clipmap: ${clipMiB} MiB\n` +
    `${currentLine}\n` +
    `${tideLine}`;
}

scene.postRender.addEventListener(() => {
  const now = performance.now();
  if (playTideCycle) {
    const dtSec = Math.min(0.1, (now - lastAnimMs) / 1000);
    // 1800x acceleration: 1 full 12.42 h M2 tidal cycle every ~25 seconds
    applyTideClock(tidePhaseHours + dtSec * 0.5);
  }
  lastAnimMs = now;

  if (
    dom.flowEnabledCb.checked &&
    dom.streamlinesCb.checked &&
    !streamlinesLayer &&
    globe.hydroFlowClipmap
  ) {
    syncStreamlinesLayer();
  }

  if (now - lastTelemetryMs >= 250) {
    lastTelemetryMs = now;
    updateTelemetry();
  }
});

// Wire UI events
dom.togglePanelBtn.addEventListener("click", () => {
  const collapsed = dom.panel.classList.toggle("collapsed");
  dom.togglePanelBtn.textContent = collapsed ? "Show" : "Hide";
  dom.togglePanelBtn.setAttribute("aria-expanded", String(!collapsed));
});

for (const btn of dom.presetButtons) {
  if (btn) {
    btn.addEventListener("click", () => selectPreset(btn.dataset.preset));
  }
}

dom.flowEnabledCb.addEventListener("change", syncEngine);
dom.streamlinesCb.addEventListener("change", () => {
  if (dom.streamlinesCb.checked) {
    dom.flowEnabledCb.checked = true;
  }
  syncEngine();
});
dom.fftOceanCb.addEventListener("change", syncEngine);
dom.tidePhaseSlider.addEventListener("input", () => {
  applyTideClock(Number(dom.tidePhaseSlider.value));
  scene.requestRender();
});
dom.playTideBtn.addEventListener("click", () => {
  playTideCycle = !playTideCycle;
  lastAnimMs = performance.now();
  dom.playTideBtn.setAttribute("aria-pressed", String(playTideCycle));
  dom.playTideBtn.textContent = playTideCycle
    ? "Pause Tidal Reversal Cycle"
    : "Play 1800x Tidal Reversal Cycle";
});
dom.windSpeedSlider.addEventListener("input", syncEngine);
dom.windDirSlider.addEventListener("input", syncEngine);
dom.clipmapQualitySelect.addEventListener("change", syncEngine);
dom.opposeCurrentBtn.addEventListener("click", () => {
  const flowCm = globe.hydroFlowClipmap;
  const carto = viewer.camera.positionCartographic;
  if (flowCm && carto && typeof flowCm.sampleAt === "function") {
    const s = flowCm.sampleAt(carto.longitude, carto.latitude);
    if (Math.hypot(s.uMps, s.vMps) > 0.05) {
      const oppRad = Math.atan2(-s.vMps, -s.uMps);
      const oppDeg = ((Cesium.Math.toDegrees(oppRad) % 360) + 360) % 360;
      dom.windDirSlider.value = String(Math.round(oppDeg / 5) * 5);
    }
  }
  dom.windSpeedSlider.value = "16.0";
  dom.flowEnabledCb.checked = true;
  dom.fftOceanCb.checked = true;
  syncEngine();
});

selectPreset("gyres", true);
