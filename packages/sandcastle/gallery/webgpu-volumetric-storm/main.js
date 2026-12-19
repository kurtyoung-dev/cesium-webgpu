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

scene.highDynamicRange = true;
scene.unifiedLinearHdr = true;
scene.tonemapper = Cesium.Tonemapper.AGX;
scene.exposure = 1.0;
scene.sunBloom = true;
scene.skyAtmosphere.show = true;
if (scene.skyAtmosphere) {
  globe.enableLighting = true;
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
  scene.skyAtmosphere.atmosphereLightIntensity = 36.0;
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
  // OceanSurfacePrimitive renders the live 3D FFT sea; skip duplicate per-tile
  // ENHANCED_OCEAN Gerstner evaluation on GlobeTerrain tiles underneath it.
  globe.enableEnhancedOcean = false;
  globe.oceanCelestialReflection = on;
  globe.oceanCelestialSunIntensity = on ? 4.8 : 1.0;
  globe.oceanCelestialRoughness = on ? 0.082 : 0.06;
  globe.oceanDarkening = on ? 0.74 : 0.6;
  globe.oceanReflectivity = on ? 0.024 : 0.04;
  // Keep msaaSamples=1 steady across all cloud/ocean presets (avoiding 4<->1
  // MSAA framebuffer rebuilds and 4x resolve overhead across volumetric scenes).
  scene.msaaSamples = 1;
  globe.maximumScreenSpaceError = on ? 4.0 : 2.0;
  globe.oceanDeepColor = on
    ? { x: 0.004, y: 0.022, z: 0.072 }
    : { x: 0.008, y: 0.045, z: 0.12 };
  if (scene.skyAtmosphere) {
    const mie = on ? 2.8e-6 : 5.5e-6;
    scene.skyAtmosphere.atmosphereMieCoefficient = new Cesium.Cartesian3(
      mie,
      mie,
      mie,
    );
  }
  if (globe.water?.ocean) {
    const oc = globe.water.ocean;
    oc.enabled = on;
    if (on) {
      oc.wholeEarthCdlod = true;
      oc.autoWholeEarthCdlod = true;
      oc.cdlodMaxNodes = 72;
      oc.celestialReflection = true;
      oc.skyCloudReflectionProbe = true;
      oc.spectrumModel = "hasselmann";
      oc.cascadeLengths = [379, 67, 11];
      oc.windSpeed = 13.0;
      oc.windDirection = Cesium.Math.toRadians(235);
      oc.choppiness = 1.42;
      oc.foamStrength = 0.85;
      oc.deepColor = new Cesium.Color(0.004, 0.022, 0.072, 1.0);
    }
  }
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
    vf.leanTemporalResolve = overrides.leanTemporalResolve ?? true;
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

// The engine's own moonlight setting, read once before any preset writes it.
// A preset without lunar lighting returns the switch to this value.
const engineMoonLight =
  globe.atmosphericConditions?.lighting?.enableMoonLight === true;

function setLunarLighting(enabled, moonIntensity = 0.34) {
  const on = Boolean(enabled);
  const lighting = globe.atmosphericConditions?.lighting;
  if (lighting) {
    lighting.enableMoonLight = on || engineMoonLight;
    lighting.enableDualLightAtmosphere = on;
    lighting.moonIntensity = on ? moonIntensity : 0.05;
  }
  if (scene.moon) {
    scene.moon.show = true;
    scene.moon.onlySunLighting = !on;
  }
  if (scene.skyBox?.starField) {
    scene.skyBox.starField.show = on;
    // Linear-HDR starfield radiance scaling lives in WebGPUStarFieldRenderer; keep
    // public intensity near photographic 1.2x so stars remain crisp pinpoint dots.
    scene.skyBox.starField.lunarGlareEnabled = false;
    scene.skyBox.starField.intensity = on ? 2.8 : 1.0;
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
      setVolumetricGodRays(true, {
        quality: "balanced",
        leanTemporalResolve: true,
        density: 0.000034,
        falloff: 0.00095,
        fogAnisotropy: 0.84,
        ambientStrength: 0.004,
        maxDistance: 48000,
      });
      vol.storms.clear();
      vol.cloudWeatherMap = false;
      vol.cloudCoverage = 0.22;
      vol.cloudDensity = 0.36;
      vol.cloudLayerBottom = 2100;
      vol.cloudLayerTop = 4400;
      vol.cloudCirrusCoverage = 0.48;
      vol.cloudCirrusDensity = 0.3;
      vol.cloudWindSpeed = 18.0;
      vol.cloudSilverLiningIntensity = 1.55;
      vol.cloudMultiDeck = false;
      vol.storms.add({
        id: "oklahoma-supercell",
        type: Cesium.CloudStormType.SUPERCELL_CB,
        longitude: -97.5,
        latitude: 35.4,
        radius: 24000,
        baseAltitude: 2100,
        topAltitude: 15000,
        anvilAltitude: 10400,
        anvilSpread: 34000,
        coreRadius: 7200,
        shearEast: 20000,
        shearNorth: 4500,
        lightningRate: 1.0,
        rainIntensity: 1.0,
        mammatusStrength: 0.85,
        intensity: 1.0,
      });
      setTimeUtc("2026-06-21T22:45:00Z");
      // Frame from sunlit WSW flank so late-afternoon western sun carves
      // blazing ivory cauliflower updrafts against deep cobalt shadow flanks,
      // while showing the sheared anvil, descending dark rain curtain, and
      // huge cloud shadow across the plains below.
      viewer.camera.setView({
        destination: Cesium.Cartesian3.fromDegrees(-97.86, 35.18, 2200),
        orientation: {
          heading: Cesium.Math.toRadians(58),
          pitch: Cesium.Math.toRadians(4.2),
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
      "Low-elevation golden sunset across sculpted cumulus towers, warm cloud-base underlighting, crepuscular god rays, high Cirrus veils, and sparkling Pacific waves.",
    apply() {
      setLunarLighting(false);
      setOrographicTerrain(false);
      setOceanWater(true);
      setVolumetricGodRays(true, {
        quality: "balanced",
        leanTemporalResolve: true,
        density: 0.000042,
        falloff: 0.00085,
        fogAnisotropy: 0.84,
        ambientStrength: 0.0002,
        maxDistance: 36000,
      });
      vol.storms.clear();
      vol.cloudWeatherMap = false;
      vol.cloudCoverage = 0.34;
      vol.cloudDensity = 0.82;
      vol.cloudLayerBottom = 1650;
      vol.cloudLayerTop = 7400;
      vol.cloudCirrusCoverage = 0.52;
      vol.cloudCirrusDensity = 0.36;
      vol.cloudWindSpeed = 14.0;
      vol.cloudSilverLiningIntensity = 1.65;
      vol.cloudMultiDeck = false;
      if (globe.water?.ocean) {
        globe.water.ocean.windSpeed = 14.5;
        globe.water.ocean.choppiness = 1.56;
        globe.water.ocean.celestialSunIntensity = 5.4;
      }
      viewer.clock.multiplier = 1.0;
      setTimeUtc("2026-06-22T04:56:00Z");
      // Low-altitude flight beneath billowing sunset cumulus congestus (870 m
      // below cloudLayerBottom so zero in-cloud vapor occludes the Pacific sun path
      // or diagonal amber god rays piercing between violet-indigo cloud undersides).
      viewer.camera.setView({
        destination: Cesium.Cartesian3.fromDegrees(-158.38, 21.25, 780),
        orientation: {
          heading: Cesium.Math.toRadians(292),
          pitch: Cesium.Math.toRadians(1.5),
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
      setLunarLighting(false);
      setOrographicTerrain(false);
      setOceanWater(false);
      setVolumetricGodRays(false);
      vol.storms.clear();
      vol.cloudWeatherMap = true;
      vol.cloudWeatherSeed = "cesium-synoptic-default";
      vol.cloudCoverage = 0.56;
      vol.cloudDensity = 0.46;
      vol.cloudLayerBottom = 1300;
      vol.cloudLayerTop = 5800;
      vol.cloudCirrusCoverage = 0.58;
      vol.cloudCirrusDensity = 0.4;
      vol.cloudWindSpeed = 16.0;
      vol.cloudSilverLiningIntensity = 0.95;
      vol.cloudMultiDeck = false;
      viewer.clock.multiplier = 60.0;
      setTimeUtc("2026-06-21T13:30:00Z");
      // Frame midday sunlit North Atlantic / British Isles Cyclone #4 (-2.7 lon,
      // 53.5 lat) with its coiled comma eye, beaded cold front, clear dry slot,
      // and post-frontal open-cell marine honeycomb field.
      viewer.camera.setView({
        destination: Cesium.Cartesian3.fromDegrees(-12.0, 45.5, 2950000),
        orientation: {
          heading: Cesium.Math.toRadians(16),
          pitch: Cesium.Math.toRadians(-72),
          roll: 0,
        },
      });
    },
  },
  {
    id: "cold-front-dive",
    label: "Dive Into Cold Front",
    description:
      "Low-altitude flight approach into a 12 km convective cold-front squall wall with towering sunlit cauliflower turrets, cobalt bases, wispy cirrus, bold diagonal god rays, and glittering ocean shadows.",
    apply() {
      setLunarLighting(false);
      setOrographicTerrain(false);
      setOceanWater(true);
      setVolumetricGodRays(true, {
        quality: "balanced",
        leanTemporalResolve: true,
        density: 0.000095,
        falloff: 0.00065,
        fogAnisotropy: 0.84,
        ambientStrength: 0.0002,
        maxDistance: 36000,
        multiScatter: false,
        msOctaves: 1,
      });
      vol.storms.clear();
      vol.cloudWeatherMap = false;
      vol.cloudNoiseMorphology = "perlin-worley";
      vol.cloudCoverage = 0.29;
      vol.cloudDensity = 0.8;
      vol.cloudLayerBottom = 1850;
      vol.cloudLayerTop = 7900;
      vol.cloudCirrusCoverage = 0.42;
      vol.cloudCirrusDensity = 0.3;
      vol.cloudWindSpeed = 20.0;
      vol.cloudSilverLiningIntensity = 1.5;
      vol.cloudMultiDeck = false;
      if (globe.water?.ocean) {
        globe.water.ocean.windSpeed = 14.0;
        globe.water.ocean.choppiness = 1.5;
        globe.water.ocean.celestialSunIntensity = 5.0;
      }
      viewer.clock.multiplier = 1.0;
      // Late-afternoon sun cross-lighting sculpted broken cumulus towers from
      // camera front-right for deep Rayleigh blue sky pockets, cobalt undersides,
      // bold diagonal crepuscular god rays, and glittering ocean shadows.
      setTimeUtc("2026-06-21T18:10:00Z");
      viewer.camera.setView({
        destination: Cesium.Cartesian3.fromDegrees(-10.85, 46.7, 920),
        orientation: {
          heading: Cesium.Math.toRadians(256),
          pitch: Cesium.Math.toRadians(-2.0),
          roll: 0,
        },
      });
    },
  },
  {
    id: "lunar-marine-night",
    label: "Lunar Marine Night",
    description:
      "Full Moon (99.8%) rising 10 deg above midnight-navy Pacific swells with visible Moon disc, upper-sky StarField, cool silver-blue rim-lit marine clouds, and sparkling silver moonglade.",
    apply() {
      setOrographicTerrain(false);
      setOceanWater(true);
      setVolumetricGodRays(false);
      setLunarLighting(true, 0.16);
      vol.storms.clear();
      vol.cloudWeatherMap = false;
      vol.cloudNoiseMorphology = "perlin-worley";
      vol.cloudCoverage = 0.27;
      vol.cloudDensity = 0.52;
      vol.cloudLayerBottom = 2350;
      vol.cloudLayerTop = 4600;
      vol.cloudCirrusCoverage = 0.16;
      vol.cloudCirrusDensity = 0.14;
      vol.cloudWindSpeed = 12.0;
      vol.cloudSilverLiningIntensity = 1.95;
      vol.cloudMultiDeck = false;
      if (globe.water?.ocean) {
        globe.water.ocean.windSpeed = 12.5;
        globe.water.ocean.choppiness = 1.44;
        globe.water.ocean.celestialMoonIntensity = 2.4;
        globe.water.ocean.celestialRoughness = 0.072;
      }
      viewer.clock.multiplier = 1.0;
      // Astronomical Full Moon (99.8% phase, el=+16.4 deg, az=129.0 deg, sunEl=-22.3 deg)
      // in true astronomical night above silver-rimmed marine clouds & moonglade.
      setTimeUtc("2026-06-30T07:05:00Z");
      viewer.camera.setView({
        destination: Cesium.Cartesian3.fromDegrees(-158.15, 21.35, 850),
        orientation: {
          heading: Cesium.Math.toRadians(129.0),
          pitch: Cesium.Math.toRadians(2.5),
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
const WIND_DEBUG_MODES = [
  "Off",
  "Composite + Clouds",
  "850hPa Spiral Wind",
  "Updraft / Downdraft (w)",
  "250hPa Jet & Shear",
];
addSelect(
  "Wind Tensor Debug",
  WIND_DEBUG_MODES,
  () =>
    WIND_DEBUG_MODES[
      Math.max(
        0,
        Math.min(4, Number(vol.experimental.cloudDebugWindTensor ?? 0)),
      )
    ],
  (label) => {
    vol.experimental.cloudDebugWindTensor = Math.max(
      0,
      WIND_DEBUG_MODES.indexOf(label),
    );
  },
);

panel.appendChild(statusEl);

applyPreset("supercell");
