import * as Cesium from "cesium";

const viewer = await Cesium.Viewer.createAsync("cesiumContainer", {
  contextOptions: { renderer: "webgpu", useReverseZ: true },
  terrain: Cesium.Terrain.fromWorldTerrain({ requestWaterMask: true }),
  qualityPreset: "high",
  shouldAnimate: true,
});

const scene = viewer.scene;
const globe = scene.globe;
window.viewer = viewer;

viewer.clock.currentTime = Cesium.JulianDate.fromIso8601(
  "2026-06-21T20:00:00Z",
);
viewer.clock.shouldAnimate = true;
viewer.clock.multiplier = 1.0;

globe.enableLighting = true;
if (scene.skyAtmosphere) {
  globe.dynamicAtmosphereLighting = true;
  globe.dynamicAtmosphereLightingFromSun = true;
  scene.skyAtmosphere.useScatteringLut = true;
  scene.skyAtmosphere.multipleScattering = true;
  scene.skyAtmosphere.hillaireLut = true;
  scene.skyAtmosphere.lutFollowsAtmosphereCoefficients = true;
  scene.skyAtmosphere.lutExtendedScattering = true;
  scene.skyAtmosphere.lutRebakePacing = true;
  scene.skyAtmosphere.ozone = true;
  scene.skyAtmosphere.improvedMiePhase = true;
  scene.skyAtmosphere.altitudeAwareSkyView = true;
  scene.skyAtmosphere.atmosphereLightIntensity = 22.0;
  scene.skyAtmosphere.atmosphereRayleighCoefficient = new Cesium.Cartesian3(
    5.802e-6,
    13.558e-6,
    33.1e-6,
  );
  scene.skyAtmosphere.atmosphereRayleighScaleHeight = 8000.0;
  scene.skyAtmosphere.atmosphereMieCoefficient = new Cesium.Cartesian3(
    5.5e-6,
    5.5e-6,
    5.5e-6,
  );
  scene.skyAtmosphere.atmosphereMieScaleHeight = 1200.0;
  scene.skyAtmosphere.atmosphereMieAnisotropy = 0.8;
}
scene.aerialPerspective = true;
scene.aerialPerspectiveFroxel = true;
globe.depthTestAgainstTerrain = true;
globe.showWaterEffect = true;
// Use World Terrain's 30 m water mask for crisp coastlines instead of carving
// 1:50M Natural Earth polygons across bays, while keeping inland lakes/rivers.
globe.globalWaterMask = false;
globe.lakeWaterMask = true;
globe.riverWaterMask = true;
globe.enableEnhancedOcean = true;
globe.enableOceanShoreDetail = true;
globe.hydroClipmapQuality = "medium";
// World Terrain's 30 m water mask reaches the ocean through the globe's own
// ocean-only clipmap, which the globe builds only when asked.
globe.autoHydroClipmap = true;
scene.msaaSamples = 1;
globe.maximumScreenSpaceError = 4.0;
globe.water.flowAdvectionEnabled = true;
globe.water.ocean.choppiness = 1.66;
globe.water.ocean.foamStrength = 1.3;
globe.water.ocean.spectrumModel = "hasselmann";
globe.water.ocean.deepColor = new Cesium.Color(0.005, 0.036, 0.095, 1.0);
globe.water.ocean.cascadeLengths = [379, 67, 11];
globe.water.ocean.windSpeed = 12.0;
globe.water.ocean.windDirection = Cesium.Math.toRadians(225);
globe.water.ocean.enabled = true;
globe.water.ocean.celestialReflection = true;
globe.water.ocean.skyCloudReflectionProbe = true;
globe.water.ocean.wholeEarthCdlod = true;
globe.water.ocean.autoWholeEarthCdlod = true;
globe.water.ocean.cdlodMaxNodes = 64;

const enableCoupling = document.getElementById("enableCoupling");
const enableHydro = document.getElementById("enableHydro");
const enableFlow = document.getElementById("enableFlow");
const enableRibbons = document.getElementById("enableRibbons");
const windSlider = document.getElementById("windSlider");
const windVal = document.getElementById("windVal");
const windDirSlider = document.getElementById("windDirSlider");
const windDirVal = document.getElementById("windDirVal");
const presetSelect = document.getElementById("presetSelect");
const clipmapPresetSelect = document.getElementById("clipmapPresetSelect");
const statusEl = document.getElementById("oceanStatus");

function syncOcean(applyQualityPreset = false) {
  const wind = Number(windSlider.value);
  const windDirDeg = Number(windDirSlider.value);
  windVal.textContent = String(wind);
  windDirVal.textContent = String(windDirDeg);
  globe.water.ocean.windSpeed = wind;
  globe.water.ocean.windDirection = Cesium.Math.toRadians(windDirDeg);
  globe.water.flowAdvectionEnabled = Boolean(enableFlow.checked);
  globe.hydroClipmapQuality = clipmapPresetSelect.value;
  if (applyQualityPreset) {
    scene.qualityPreset = presetSelect.value;
  }
  globe.water.ocean.enabled = Boolean(enableHydro.checked);
  if (enableRibbons) {
    globe.water.ocean.enableShorebreakRibbons = Boolean(enableRibbons.checked);
  }
  const prim = globe.water.ocean.primitive;
  if (prim) {
    prim.enableTierCoupling = enableCoupling.checked;
    prim.hydrographyTile = null;
  }
  scene.requestRender();
}

function setAltitudeView(
  heightMeters,
  pitchDeg,
  lonDeg = -159.505,
  latDeg = 22.252,
  headingDeg = 195,
) {
  viewer.camera.setView({
    destination: Cesium.Cartesian3.fromDegrees(lonDeg, latDeg, heightMeters),
    orientation: {
      heading: Cesium.Math.toRadians(headingDeg),
      pitch: Cesium.Math.toRadians(pitchDeg),
      roll: 0,
    },
  });
  scene.requestRender();
}

let initialPrimSynced = false;
let lastStatusUpdateMs = 0;
scene.postRender.addEventListener(() => {
  const primNow = globe.water.ocean.primitive;
  if (primNow && !initialPrimSynced) {
    initialPrimSynced = true;
    syncOcean();
  }
  const now = performance.now();
  if (now - lastStatusUpdateMs < 250) {
    return;
  }
  lastStatusUpdateMs = now;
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
  let flowText = "Flow: off (0 B)";
  const flowCm = globe.hydroFlowClipmap;
  if (flowCm && flowCm.enabled) {
    const carto = viewer.camera.positionCartographic;
    const kb = ((flowCm.gpuByteLength ?? 294976) / 1024).toFixed(1);
    if (carto && typeof flowCm.sampleAt === "function") {
      const s = flowCm.sampleAt(carto.longitude, carto.latitude);
      const spd = Math.hypot(s.uMps, s.vMps);
      flowText = `Flow: ${spd.toFixed(2)} m/s (${kb} KiB shared)`;
    } else {
      flowText = `Flow: active (${kb} KiB shared)`;
    }
  }
  const clipmapTiles = globe._worldTerrainWaterMaskProvider?.tileCount ?? 0;
  statusEl.textContent =
    `Tier: ${prim._activeWaterTierName ?? "pending"} (#${prim._activeWaterTierId ?? "?"}) | ` +
    `Coupled: ${Boolean(prim.enableTierCoupling)} | 30mMasks: ${clipmapTiles} | ` +
    `SSR/Env: ${ssrW}/${envW} | ${flowText}`;
});

enableCoupling.addEventListener("change", () => syncOcean(false));
enableHydro.addEventListener("change", () => syncOcean(false));
enableFlow.addEventListener("change", () => syncOcean(false));
if (enableRibbons) {
  enableRibbons.addEventListener("change", () => syncOcean(false));
}
windSlider.addEventListener("input", () => syncOcean(false));
windDirSlider.addEventListener("input", () => syncOcean(false));
presetSelect.addEventListener("change", () => syncOcean(true));
clipmapPresetSelect.addEventListener("change", () => syncOcean(false));
document
  .getElementById("altOrbitBtn")
  .addEventListener("click", () => setAltitudeView(250000, -55));
document
  .getElementById("altFlightBtn")
  .addEventListener("click", () => setAltitudeView(2200, -24));
document
  .getElementById("altSeaBtn")
  .addEventListener("click", () => setAltitudeView(22, -7.5));
const altBeachBtn = document.getElementById("altBeachBtn");
if (altBeachBtn) {
  altBeachBtn.addEventListener("click", () => {
    if (enableRibbons) {
      enableRibbons.checked = true;
    }
    scene.enableSSR = true;
    scene.ssrTemporalDenoise = true;
    scene.ssrHalfResolution = true;
    scene.ssrReflectionStrength = 0.88;
    windSlider.value = "11";
    windDirSlider.value = "215";
    setAltitudeView(29, -11.0, -159.5045, 22.2072, 165);
    syncOcean(false);
  });
}
document.getElementById("altGulfStreamBtn").addEventListener("click", () => {
  enableFlow.checked = true;
  windSlider.value = "15";
  windDirSlider.value = "225";
  viewer.clock.currentTime = Cesium.JulianDate.fromIso8601(
    "2026-06-21T16:30:00Z",
  );
  setAltitudeView(180, -16, -70.5, 35.6, 235);
  syncOcean();
});

setAltitudeView(1200, -22);
syncOcean();
