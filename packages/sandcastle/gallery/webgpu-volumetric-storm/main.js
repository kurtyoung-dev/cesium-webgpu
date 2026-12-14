import * as Cesium from "cesium";

// The backend is selectable with ?renderer= (default webgpu).
const renderer =
  new URLSearchParams(window.location.search).get("renderer") || "webgpu";
const viewer = await Cesium.Viewer.createAsync("cesiumContainer", {
  contextOptions: { renderer },
  shouldAnimate: true,
  animation: true,
  timeline: true,
});
window.viewer = viewer;

const scene = viewer.scene;
const globe = scene.globe;
const clouds = globe.defaultCloudCollection;
const vol = clouds.volumetric;

scene.skyAtmosphere.show = true;
if (scene.skyAtmosphere) {
  globe.dynamicAtmosphereLighting = true;
  globe.dynamicAtmosphereLightingFromSun = true;
  scene.skyAtmosphere.useScatteringLut = true;
  scene.skyAtmosphere.multipleScattering = true;
  scene.skyAtmosphere.hillaireLut = true;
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
  scene.aerialPerspective = true;
  scene.aerialPerspectiveFroxel = true;
}
viewer.clock.multiplier = 1.0;

const defaultTerrainProvider = new Cesium.EllipsoidTerrainProvider();
const orographicTerrainProvider = new Cesium.CustomHeightmapTerrainProvider({
  width: 32,
  height: 32,
  callback(x, y, level) {
    const scheme = orographicTerrainProvider.tilingScheme;
    const rect = scheme.tileXYToRectangle(x, y, level);
    const out = new Float32Array(32 * 32);
    const peakLon = Cesium.Math.toRadians(-121.76);
    const peakLat = Cesium.Math.toRadians(46.85);
    for (let row = 0; row < 32; row++) {
      const lat = Cesium.Math.lerp(rect.north, rect.south, row / 31);
      const dLatKm = (lat - peakLat) * 6371.0;
      for (let col = 0; col < 32; col++) {
        const lon = Cesium.Math.lerp(rect.west, rect.east, col / 31);
        const dLonKm = (lon - peakLon) * 6371.0 * Math.cos(peakLat);
        // Dramatic N-S Alpine / Cascades ridge (3,850 m main peak + flanking spurs)
        // with steep windward west face and broad leeward east rain-shadow valley.
        const ridgeCore = Math.exp(
          -(dLonKm * dLonKm) / (2 * 6.5 * 6.5) -
            (dLatKm * dLatKm) / (2 * 22.0 * 22.0),
        );
        const summit = Math.exp(
          -(dLonKm * dLonKm + dLatKm * dLatKm) / (2 * 4.2 * 4.2),
        );
        const spurN = Math.exp(
          -(
            (dLonKm + 5.0) * (dLonKm + 5.0) +
            (dLatKm - 11.0) * (dLatKm - 11.0)
          ) /
            (2 * 4.8 * 4.8),
        );
        const spurS = Math.exp(
          -(
            (dLonKm - 3.0) * (dLonKm - 3.0) +
            (dLatKm + 12.0) * (dLatKm + 12.0)
          ) /
            (2 * 5.2 * 5.2),
        );
        const ripples =
          1.0 +
          0.16 * Math.sin(dLonKm * 0.55 + dLatKm * 0.35) +
          0.1 * Math.cos(dLatKm * 0.72 - dLonKm * 0.42);
        const h =
          (ridgeCore * 2350 + summit * 1550 + spurN * 1250 + spurS * 1100) *
          ripples;
        out[row * 32 + col] = Math.max(0.0, h);
      }
    }
    return out;
  },
});

function setOceanWater(enabled) {
  const on = Boolean(enabled);
  globe.globalWaterMask = on;
  globe.showWaterEffect = on;
  globe.enableEnhancedOcean = on;
  globe.oceanCelestialReflection = on;
  globe.oceanCelestialSunIntensity = on ? 4.6 : 1.0;
  globe.oceanCelestialRoughness = on ? 0.085 : 0.06;
  globe.oceanDarkening = on ? 0.66 : 0.6;
  globe.oceanReflectivity = on ? 0.068 : 0.04;
  // Flat ocean ellipsoid + volumetric clouds have no polygonal silhouette edges;
  // msaaSamples=1 and SSE=4.0 cut 4x MSAA ocean resolve overhead while keeping
  // ocean glint, waves, and cloud shadows pixel-identical at 60 FPS.
  scene.msaaSamples = on ? 1 : 4;
  globe.maximumScreenSpaceError = on ? 4.0 : 2.0;
  globe.oceanDeepColor = on
    ? { x: 0.004, y: 0.028, z: 0.095 }
    : { x: 0.008, y: 0.045, z: 0.12 };
}

function setVolumetricGodRays(enabled, overrides = {}) {
  const vf = globe.atmosphericConditions?.volumetricFog;
  if (!vf) {
    return;
  }
  vf.enabled = Boolean(enabled);
  if (vf.enabled) {
    vol.cloudCastShadows = true;
    vf.quality = overrides.quality ?? "low";
    vf.temporal = true;
    vf.cloudShadowHiFi = true;
    vf.cloudGodRays = true;
    vf.iblAmbient = true;
    vf.surfaceRelativeAltitude = true;
    vf.density = overrides.density ?? 0.000018;
    vf.falloff = overrides.falloff ?? 0.00115;
    vf.fogAnisotropy = overrides.fogAnisotropy ?? 0.86;
    vf.ambientStrength = overrides.ambientStrength ?? 0.16;
    vf.maxDistance = overrides.maxDistance ?? 36000;
    vf.multiScatter = overrides.multiScatter ?? false;
    vf.msOctaves = overrides.msOctaves ?? 1;
  } else {
    vf.cloudGodRays = false;
    vf.multiScatter = false;
    vf.msOctaves = 1;
  }
}

function setOrographicTerrain(enabled) {
  const target = enabled ? orographicTerrainProvider : defaultTerrainProvider;
  if (viewer.terrainProvider !== target) {
    viewer.terrainProvider = target;
  }
}

// The interactive tier is the half-resolution temporal 64 x 5 tier; "high" is
// the full-resolution 96 x 8 tier.
clouds.enableVolumetric = true;
// The 3D cloud clipmap (storm stamps, cirrus deck, orographic lift), the
// half-resolution checkerboard march, scheduled cloud shadows and the GPU
// synoptic fronts are switched on here; each is off until a page sets it.
vol.experimental.cloudToroidalClipmap = true;
vol.experimental.cloudCheckerboardMarch = true;
vol.experimental.cloudShadowScheduling = true;
vol.experimental.cloudSynopticEvolution = true;
vol.cloudCastShadows = true;
vol.cloudVolumetricQuality = "interactive";
vol.cloudAmbientSource = "sky-lut";

function setTimeUtc(iso) {
  const t = Cesium.JulianDate.fromIso8601(iso);
  viewer.clock.currentTime = t.clone();
  viewer.clock.shouldAnimate = true;
}

function setHourUtc(hour) {
  const wrapped = ((hour % 24) + 24) % 24;
  const h = Math.floor(wrapped);
  const m = Math.round((wrapped - h) * 60) % 60;
  setTimeUtc(
    `2026-06-21T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00Z`,
  );
}

const PRESETS = [
  {
    id: "supercell",
    label: "Supercell Anvil",
    description:
      "Towering 15.5 km Cumulonimbus with sheared Incus anvil, overshooting top, mammatus lobes, rain shaft, volumetric god rays, and internal lightning.",
    apply() {
      setOrographicTerrain(false);
      setOceanWater(false);
      setVolumetricGodRays(true);
      vol.storms.clear();
      vol.cloudCoverage = 0.28;
      vol.cloudDensity = 0.36;
      vol.cloudLayerBottom = 1200;
      vol.cloudLayerTop = 3800;
      vol.cloudCirrusCoverage = 0.38;
      vol.cloudCirrusDensity = 0.24;
      vol.cloudWindSpeed = 18.0;
      vol.cloudSilverLiningIntensity = 1.0;
      vol.cloudMultiDeck = false;
      vol.storms.add({
        id: "oklahoma-supercell",
        type: Cesium.CloudStormType.SUPERCELL_CB,
        longitude: -97.5,
        latitude: 35.4,
        radius: 26000,
        baseAltitude: 1200,
        topAltitude: 15500,
        anvilAltitude: 10600,
        anvilSpread: 46000,
        coreRadius: 8500,
        shearEast: 24000,
        shearNorth: 6000,
        lightningRate: 1.0,
        rainIntensity: 0.9,
        mammatusStrength: 0.85,
        intensity: 1.0,
      });
      setTimeUtc("2026-06-21T22:45:00Z");
      viewer.camera.setView({
        destination: Cesium.Cartesian3.fromDegrees(-97.45, 35.02, 5200),
        orientation: {
          heading: Cesium.Math.toRadians(6),
          pitch: Cesium.Math.toRadians(4),
          roll: 0,
        },
      });
    },
  },
  {
    id: "cumulus-cirrus",
    label: "Cumulus + Cirrus",
    description:
      "Fair-weather cumulus over coastal waters beneath a high-altitude 8.5-13.5 km wispy Cirrus ice deck with volumetric crepuscular god rays.",
    apply() {
      setOrographicTerrain(false);
      setOceanWater(false);
      setVolumetricGodRays(true);
      vol.storms.clear();
      vol.cloudCoverage = 0.48;
      vol.cloudDensity = 0.36;
      vol.cloudLayerBottom = 1300;
      vol.cloudLayerTop = 3600;
      vol.cloudCirrusCoverage = 0.56;
      vol.cloudCirrusDensity = 0.32;
      vol.cloudWindSpeed = 12.0;
      vol.cloudSilverLiningIntensity = 1.05;
      vol.cloudMultiDeck = false;
      setTimeUtc("2026-06-21T20:15:00Z");
      viewer.camera.setView({
        destination: Cesium.Cartesian3.fromDegrees(-157.95, 21.18, 4600),
        orientation: {
          heading: Cesium.Math.toRadians(35),
          pitch: Cesium.Math.toRadians(-4),
          roll: 0,
        },
      });
    },
  },
  {
    id: "hurricane-orbit",
    label: "Cat 5 Hurricane",
    description:
      "Orbital view of a Category 5 tropical cyclone in the Gulf with clear eye, eyewall, spiral rainbands, and cast shadows.",
    apply() {
      setOrographicTerrain(false);
      setOceanWater(false);
      setVolumetricGodRays(false);
      vol.storms.clear();
      vol.cloudCoverage = 0.18;
      vol.cloudDensity = 0.34;
      vol.cloudLayerBottom = 1100;
      vol.cloudLayerTop = 3800;
      vol.cloudCirrusCoverage = 0.32;
      vol.cloudCirrusDensity = 0.22;
      vol.cloudWindSpeed = 24.0;
      vol.cloudSilverLiningIntensity = 0.9;
      vol.cloudMultiDeck = false;
      vol.storms.add({
        id: "gulf-cat5",
        type: Cesium.CloudStormType.HURRICANE,
        longitude: -88.0,
        latitude: 25.5,
        radius: 360000,
        coreRadius: 32000,
        baseAltitude: 450,
        topAltitude: 15000,
        intensity: 1.0,
      });
      setTimeUtc("2026-08-28T17:30:00Z");
      viewer.camera.setView({
        destination: Cesium.Cartesian3.fromDegrees(-88.0, 22.8, 820000),
        orientation: {
          heading: Cesium.Math.toRadians(0),
          pitch: Cesium.Math.toRadians(-72),
          roll: 0,
        },
      });
    },
  },
  {
    id: "hurricane-eyewall",
    label: "Eyewall Dive",
    description:
      "Inside the calm stadium eye of the Category 5 hurricane looking up at the towering asymmetric eyewall.",
    apply() {
      setOrographicTerrain(false);
      setOceanWater(false);
      setVolumetricGodRays(false);
      vol.storms.clear();
      vol.cloudCoverage = 0.18;
      vol.cloudDensity = 0.34;
      vol.cloudLayerBottom = 1100;
      vol.cloudLayerTop = 3800;
      vol.cloudCirrusCoverage = 0.45;
      vol.cloudCirrusDensity = 0.26;
      vol.cloudWindSpeed = 28.0;
      vol.cloudSilverLiningIntensity = 1.05;
      vol.cloudMultiDeck = false;
      vol.storms.add({
        id: "gulf-cat5",
        type: Cesium.CloudStormType.HURRICANE,
        longitude: -88.0,
        latitude: 25.5,
        radius: 360000,
        coreRadius: 32000,
        baseAltitude: 450,
        topAltitude: 15000,
        intensity: 1.0,
      });
      setTimeUtc("2026-08-28T17:30:00Z");
      viewer.camera.setView({
        destination: Cesium.Cartesian3.fromDegrees(-88.0, 25.44, 4800),
        orientation: {
          heading: Cesium.Math.toRadians(15),
          pitch: Cesium.Math.toRadians(8),
          roll: 0,
        },
      });
    },
  },
  {
    id: "tornado",
    label: "EF-4 Tornado",
    description:
      "Localized helical tornado condensation funnel, ground debris skirt, and rotating supercell wall cloud.",
    apply() {
      setOrographicTerrain(false);
      setOceanWater(false);
      setVolumetricGodRays(false);
      vol.storms.clear();
      vol.cloudCoverage = 0.55;
      vol.cloudDensity = 0.42;
      vol.cloudLayerBottom = 1400;
      vol.cloudLayerTop = 4400;
      vol.cloudCirrusCoverage = 0.25;
      vol.cloudCirrusDensity = 0.2;
      vol.cloudWindSpeed = 26.0;
      vol.cloudSilverLiningIntensity = 0.85;
      vol.cloudMultiDeck = false;
      vol.storms.add({
        id: "moore-supercell",
        type: Cesium.CloudStormType.SUPERCELL_CB,
        longitude: -97.48,
        latitude: 35.36,
        radius: 24000,
        baseAltitude: 1500,
        topAltitude: 14800,
        anvilAltitude: 10200,
        anvilSpread: 40000,
        coreRadius: 7500,
        shearEast: 20000,
        shearNorth: 6000,
        intensity: 0.9,
      });
      vol.storms.add({
        id: "moore-tornado",
        type: Cesium.CloudStormType.TORNADO,
        longitude: -97.48,
        latitude: 35.34,
        radius: 3600,
        coreRadius: 170,
        baseAltitude: 0,
        topAltitude: 2100,
        anvilAltitude: 1450,
        spinSpeed: 2.8,
        intensity: 1.0,
      });
      setTimeUtc("2026-05-20T21:30:00Z");
      viewer.camera.setView({
        destination: Cesium.Cartesian3.fromDegrees(-97.48, 35.316, 360),
        orientation: {
          heading: Cesium.Math.toRadians(0),
          pitch: Cesium.Math.toRadians(8),
          roll: 0,
        },
      });
    },
  },
  {
    id: "golden-hour",
    label: "Golden Hour",
    description:
      "Low-elevation sunset above sunlit cumulus tops, volumetric crepuscular god rays, and glowing high Cirrus veils.",
    apply() {
      setOrographicTerrain(false);
      setOceanWater(false);
      setVolumetricGodRays(true);
      vol.storms.clear();
      vol.cloudCoverage = 0.44;
      vol.cloudDensity = 0.38;
      vol.cloudLayerBottom = 1400;
      vol.cloudLayerTop = 3600;
      vol.cloudCirrusCoverage = 0.65;
      vol.cloudCirrusDensity = 0.34;
      vol.cloudWindSpeed = 14.0;
      vol.cloudSilverLiningIntensity = 1.45;
      vol.cloudMultiDeck = false;
      setTimeUtc("2026-06-22T01:08:00Z");
      viewer.camera.setView({
        destination: Cesium.Cartesian3.fromDegrees(-95.0, 38.5, 5800),
        orientation: {
          heading: Cesium.Math.toRadians(296),
          pitch: Cesium.Math.toRadians(-3),
          roll: 0,
        },
      });
    },
  },
  {
    id: "orographic-mountains",
    label: "Orographic Peaks",
    description:
      "Token-free procedural Alpine/Rainier ridge driving real windward orographic cap clouds, leeward rain-shadow clearing, lenticular wave stacks, and god rays.",
    apply() {
      setOrographicTerrain(true);
      setOceanWater(false);
      setVolumetricGodRays(true);
      vol.storms.clear();
      vol.cloudCoverage = 0.28;
      vol.cloudDensity = 0.36;
      vol.cloudLayerBottom = 1350;
      vol.cloudLayerTop = 3100;
      vol.cloudCirrusCoverage = 0.42;
      vol.cloudCirrusDensity = 0.24;
      vol.cloudWindSpeed = 20.0;
      vol.cloudWindDirection = { x: 1.0, y: 0.08 };
      vol.cloudSilverLiningIntensity = 1.15;
      vol.cloudMultiDeck = false;
      vol.storms.add({
        id: "rainier-lenticular",
        type: Cesium.CloudStormType.LENTICULAR,
        longitude: -121.76,
        latitude: 46.85,
        radius: 6800,
        coreRadius: 5200,
        baseAltitude: 4150,
        topAltitude: 6050,
        intensity: 0.92,
      });
      setTimeUtc("2026-06-21T23:45:00Z");
      viewer.camera.setView({
        destination: Cesium.Cartesian3.fromDegrees(-122.14, 46.6, 6200),
        orientation: {
          heading: Cesium.Math.toRadians(44),
          pitch: Cesium.Math.toRadians(-8),
          roll: 0,
        },
      });
    },
  },
  {
    id: "synoptic-fronts-orbit",
    label: "Global Synoptic Fronts (Orbit)",
    description:
      "Live 1440x721 GPU Norwegian-model frontal cyclones, sweeping cold-front squall arcs, sloping warm-front shields, subtropical highs, and seasonal ITCZ evolving in real time.",
    apply() {
      setOrographicTerrain(false);
      setOceanWater(false);
      setVolumetricGodRays(false);
      vol.storms.clear();
      vol.cloudWeatherMap = true;
      vol.cloudCoverage = 0.62;
      vol.cloudDensity = 0.42;
      vol.cloudLayerBottom = 1300;
      vol.cloudLayerTop = 5200;
      vol.cloudCirrusCoverage = 0.46;
      vol.cloudCirrusDensity = 0.28;
      vol.cloudWindSpeed = 16.0;
      vol.cloudSilverLiningIntensity = 0.95;
      vol.cloudMultiDeck = false;
      viewer.clock.multiplier = 600.0;
      setTimeUtc("2026-06-21T16:30:00Z");
      viewer.camera.setView({
        destination: Cesium.Cartesian3.fromDegrees(-42.0, 34.0, 9000000),
        orientation: {
          heading: 0,
          pitch: Cesium.Math.toRadians(-88),
          roll: 0,
        },
      });
    },
  },
  {
    id: "cold-front-dive",
    label: "Dive Into Cold Front",
    description:
      "Low-altitude flight approach into a 12 km convective cold-front squall wall coupled directly from the global synoptic weather map into the 3D cloud clipmap and cirrus shield.",
    apply() {
      setOrographicTerrain(false);
      setOceanWater(true);
      setVolumetricGodRays(true, {
        quality: "medium",
        density: 0.000024,
        falloff: 0.00052,
        fogAnisotropy: 0.84,
        ambientStrength: 0.01,
        maxDistance: 46000,
        multiScatter: false,
        msOctaves: 1,
      });
      vol.storms.clear();
      vol.cloudWeatherMap = true;
      vol.cloudWeatherSeed = "cesium-synoptic-default";
      vol.cloudNoiseMorphology = "perlin-worley";
      vol.cloudCoverage = 0.64;
      vol.cloudDensity = 0.92;
      vol.cloudLayerBottom = 1350;
      vol.cloudLayerTop = 10800;
      vol.cloudCirrusCoverage = 0.36;
      vol.cloudCirrusDensity = 0.48;
      vol.cloudWindSpeed = 20.0;
      vol.cloudSilverLiningIntensity = 1.45;
      vol.cloudMultiDeck = false;
      viewer.clock.multiplier = 1.0;
      setTimeUtc("2026-06-21T17:35:00Z");
      // Flight-altitude warm-sector approach in the clear Atlantic corridor right
      // beside sys[4]'s live cold-front convective wall (2.9 km cruise altitude),
      // cross-lit ~45 deg front-left from the WNW sun so towering 10.8-13.4 km
      // cauliflower cumulus rise on the right flank with sunlit ivory crowns &
      // deep cobalt-indigo undersides while diagonal crepuscular god rays slant
      // onto the glittering ocean sun path below.
      viewer.camera.setView({
        destination: Cesium.Cartesian3.fromDegrees(-11.35, 46.85, 2900),
        orientation: {
          heading: Cesium.Math.toRadians(326),
          pitch: Cesium.Math.toRadians(-4.2),
          roll: 0,
        },
      });
    },
  },
];

// ── Build compact UI overlay ─────────────────────────────────────────────────
const panel = document.getElementById("cloudPanel");
const heading = document.createElement("h2");
heading.textContent = "Volumetric Clouds & Storms";
panel.appendChild(heading);

const subtitle = document.createElement("div");
subtitle.className = "subtitle";
subtitle.textContent =
  "Unified 3D Clipmap, Cirrus Ice Deck & Nubis3 ENU Storms";
panel.appendChild(subtitle);

const presetGrid = document.createElement("div");
presetGrid.className = "presets";
const presetButtons = new Map();
const statusEl = document.createElement("div");
statusEl.className = "status";

const refreshers = [];

function applyPreset(id) {
  const preset = PRESETS.find((p) => p.id === id) || PRESETS[0];
  preset.apply();
  presetButtons.forEach((btn, key) => {
    btn.classList.toggle("active", key === preset.id);
  });
  statusEl.textContent = preset.description;
  refreshers.forEach((fn) => fn());
  scene.requestRender();
}

for (const preset of PRESETS) {
  const btn = document.createElement("button");
  btn.textContent = preset.label;
  btn.title = preset.description;
  btn.addEventListener("click", () => applyPreset(preset.id));
  presetGrid.appendChild(btn);
  presetButtons.set(preset.id, btn);
}
panel.appendChild(presetGrid);

function addSlider(labelText, min, max, step, getter, setter, decimals = 2) {
  const row = document.createElement("div");
  row.className = "row";
  const label = document.createElement("label");
  label.textContent = labelText;
  const input = document.createElement("input");
  input.type = "range";
  input.min = String(min);
  input.max = String(max);
  input.step = String(step);
  const val = document.createElement("span");
  val.className = "val";

  const sync = () => {
    const v = getter();
    input.value = String(v);
    val.textContent = Number(v).toFixed(decimals);
  };
  sync();
  refreshers.push(sync);

  input.addEventListener("input", () => {
    const v = Number(input.value);
    val.textContent = v.toFixed(decimals);
    setter(v);
    scene.requestRender();
  });

  row.appendChild(label);
  row.appendChild(input);
  row.appendChild(val);
  panel.appendChild(row);
}

function addToggle(labelText, getter, setter) {
  const row = document.createElement("div");
  row.className = "row";
  const label = document.createElement("label");
  label.textContent = labelText;
  const input = document.createElement("input");
  input.type = "checkbox";

  const sync = () => {
    input.checked = Boolean(getter());
  };
  sync();
  refreshers.push(sync);

  input.addEventListener("change", () => {
    setter(input.checked);
    scene.requestRender();
  });

  row.appendChild(label);
  row.appendChild(input);
  panel.appendChild(row);
}

function addSelect(labelText, options, getter, setter) {
  const row = document.createElement("div");
  row.className = "row";
  const label = document.createElement("label");
  label.textContent = labelText;
  const sel = document.createElement("select");
  for (const opt of options) {
    const o = document.createElement("option");
    o.value = opt;
    o.textContent = opt;
    sel.appendChild(o);
  }
  const sync = () => {
    sel.value = String(getter());
  };
  sync();
  refreshers.push(sync);

  sel.addEventListener("change", () => {
    setter(sel.value);
    scene.requestRender();
  });

  row.appendChild(label);
  row.appendChild(sel);
  panel.appendChild(row);
}

addSlider(
  "Coverage",
  0,
  1,
  0.02,
  () => vol.cloudCoverage,
  (v) => {
    vol.cloudCoverage = v;
  },
);
addSlider(
  "Density",
  0.05,
  1,
  0.02,
  () => vol.cloudDensity,
  (v) => {
    vol.cloudDensity = v;
  },
);
addSlider(
  "Cirrus deck",
  0,
  1,
  0.02,
  () => vol.cloudCirrusCoverage ?? 0.35,
  (v) => {
    vol.cloudCirrusCoverage = v;
  },
);
addSlider(
  "Wind (m/s)",
  0,
  45,
  1,
  () => vol.cloudWindSpeed,
  (v) => {
    vol.cloudWindSpeed = v;
  },
  0,
);
addSlider(
  "UTC hour",
  0,
  24,
  0.25,
  () => {
    const d = Cesium.JulianDate.toDate(viewer.clock.currentTime);
    return d.getUTCHours() + d.getUTCMinutes() / 60;
  },
  (v) => setHourUtc(v),
  2,
);
addToggle(
  "Cloud shadows",
  () => vol.cloudCastShadows,
  (v) => {
    vol.cloudCastShadows = v;
  },
);
addToggle(
  "Volumetric god rays",
  () => Boolean(globe.atmosphericConditions?.volumetricFog?.cloudGodRays),
  (v) => {
    setVolumetricGodRays(v);
  },
);
addSelect(
  "Quality",
  ["low", "medium", "high", "interactive", "auto"],
  () => vol.cloudVolumetricQuality,
  (v) => {
    vol.cloudVolumetricQuality = v;
  },
);

panel.appendChild(statusEl);

applyPreset("supercell");
