import * as Cesium from "cesium";

const viewer = await Cesium.Viewer.createAsync("cesiumContainer", {
  contextOptions: { renderer: "webgpu", useReverseZ: true },
  terrain: Cesium.Terrain.fromWorldTerrain({ requestWaterMask: true }),
  shouldAnimate: true,
});
window.viewer = viewer;

// Enable reflective water + G-buffer normals so SSR has crisp reflective surfaces
// and coastal skyline silhouettes to ray-march against. Keep globalWaterMask off
// so World Terrain's 30 m water mask draws crisp SF Bay shorelines without 1:50M
// Natural Earth polygon chords.
viewer.scene.globe.enableLighting = true;
if (viewer.scene.skyAtmosphere) {
  viewer.scene.globe.dynamicAtmosphereLighting = true;
  viewer.scene.globe.dynamicAtmosphereLightingFromSun = true;
  viewer.scene.skyAtmosphere.useScatteringLut = true;
  viewer.scene.skyAtmosphere.multipleScattering = true;
  viewer.scene.skyAtmosphere.hillaireLut = true;
  viewer.scene.skyAtmosphere.lutFollowsAtmosphereCoefficients = true;
  viewer.scene.skyAtmosphere.lutExtendedScattering = true;
  viewer.scene.skyAtmosphere.lutRebakePacing = true;
  viewer.scene.skyAtmosphere.ozone = true;
  viewer.scene.skyAtmosphere.improvedMiePhase = true;
  viewer.scene.skyAtmosphere.altitudeAwareSkyView = true;
  viewer.scene.skyAtmosphere.atmosphereLightIntensity = 22.0;
  viewer.scene.skyAtmosphere.atmosphereRayleighCoefficient =
    new Cesium.Cartesian3(5.802e-6, 13.558e-6, 33.1e-6);
  viewer.scene.skyAtmosphere.atmosphereRayleighScaleHeight = 8000.0;
  viewer.scene.skyAtmosphere.atmosphereMieCoefficient = new Cesium.Cartesian3(
    6.5e-6,
    6.5e-6,
    6.5e-6,
  );
  viewer.scene.skyAtmosphere.atmosphereMieScaleHeight = 1200.0;
  viewer.scene.skyAtmosphere.atmosphereMieAnisotropy = 0.8;
}
viewer.scene.aerialPerspective = true;
viewer.scene.aerialPerspectiveFroxel = true;
const urlParams = new URLSearchParams(window.location.search);
const initialGoogle3DTiles = urlParams.get("google3d") === "1";
const initialFftHarbor = urlParams.get("fft") !== "0";

viewer.scene.globe.depthTestAgainstTerrain = true;
viewer.scene.globe.showWaterEffect = true;
viewer.scene.globe.globalWaterMask = false;
viewer.scene.globe.lakeWaterMask = true;
viewer.scene.globe.riverWaterMask = true;
viewer.scene.globe.enableEnhancedOcean = true;
viewer.scene.globe.enableOceanShoreDetail = true;
viewer.scene.globe.maximumScreenSpaceError = 4.0;
viewer.scene.globe.oceanDeepColor = { x: 0.007, y: 0.022, z: 0.044 };
viewer.scene.globe.oceanDarkening = 0.82;
viewer.scene.globe.oceanReflectivity = 0.022;
viewer.scene.globe.oceanFoamThreshold = 0.76;
viewer.scene.globe.oceanCelestialReflection = true;
viewer.scene.globe.oceanCelestialSunIntensity = 4.2;
viewer.scene.globe.oceanCelestialRoughness = 0.068;
if (initialFftHarbor) {
  viewer.scene.globe.hydroClipmapQuality = "medium";
  viewer.scene.globe.autoHydroClipmap = true;
  const harborOcean = viewer.scene.globe.water.ocean;
  harborOcean.spectrumModel = "hasselmann";
  harborOcean.cascadeLengths = [180, 32, 7];
  harborOcean.windSpeed = 5.2;
  harborOcean.windDirection = Cesium.Math.toRadians(285);
  harborOcean.choppiness = 0.68;
  harborOcean.detailScale = 1.25;
  harborOcean.foamStrength = 0.06;
  harborOcean.deepColor = new Cesium.Color(0.008, 0.024, 0.044, 1.0);
  harborOcean.celestialReflection = true;
  harborOcean.skyCloudReflectionProbe = true;
  // Planar FFT harbor patch covers all of SF Bay in a single draw call (~4.3 ms
  // total GPU @ 60 FPS vs ~18 ms with 48-node wholeEarthCdlod at 66 m AGL).
  harborOcean.wholeEarthCdlod = false;
  harborOcean.autoWholeEarthCdlod = false;
  harborOcean.enabled = !initialGoogle3DTiles;
}
viewer.scene.msaaSamples = 1;
viewer.scene.ssrFresnelF0 = 0.26;
viewer.scene.ssrFresnelPower = 1.65;
viewer.clock.currentTime = Cesium.JulianDate.fromIso8601(
  "2026-06-21T19:45:00Z",
);

const SUBMERGED_FOOTING_M = 30.0;
const SF_BAY_EGM2008_SEA_LEVEL_M = -32.3;

// Pre-linearize sRGB bytes (pow(c/255, 2.2)) because WebGPU PrimitiveMatImageLit
// samples rgba8unorm canvas textures directly in linear space without sRGB decode.
function linearRgbCss(r, g, b, scale = 1.0) {
  const ch = (v) =>
    Math.max(
      0,
      Math.min(
        255,
        Math.round(
          Math.pow(Math.max(0, Math.min(255, v * scale)) / 255, 2.2) * 255,
        ),
      ),
    );
  return `rgb(${ch(r)},${ch(g)},${ch(b)})`;
}

// Power-of-two (256x512) luminous architectural curtain-wall cladding + subtle
// panel seams so WebGPU SPD mipmaps keep facades warm and crisp without striping.
function createArchitecturalFacadeCanvas(rgb, floors, bays) {
  const canvas = document.createElement("canvas");
  canvas.width = 256;
  canvas.height = 512;
  const ctx = canvas.getContext("2d");
  const [r, g, b] = rgb;
  ctx.fillStyle = linearRgbCss(r, g, b, 1.0);
  ctx.fillRect(0, 0, 256, 512);

  const floorH = 512 / floors;
  const bayW = 256 / bays;
  for (let fy = 0; fy < floors; fy++) {
    const y0 = fy * floorH;
    // Subtle sunlit panel-to-panel architectural variation (keeps facades bright).
    ctx.fillStyle = linearRgbCss(r * 0.9, g * 0.91, b * 0.93, 1.0);
    ctx.fillRect(0, y0 + floorH * 0.24, 256, floorH * 0.44);
    for (let bx = 0; bx < bays; bx++) {
      const shade = 0.94 + (((fy * 7 + bx * 13) % 5) - 2) * 0.025;
      ctx.fillStyle = linearRgbCss(r * 0.93, g * 0.95, b * 0.97, shade);
      ctx.fillRect(bx * bayW + 2, y0 + floorH * 0.28, bayW - 4, floorH * 0.36);
    }
    // Crisp spandrel ledge + fine horizontal shadow reveal.
    ctx.fillStyle = linearRgbCss(r, g, b, 1.02);
    ctx.fillRect(0, y0, 256, floorH * 0.22);
    ctx.fillStyle = linearRgbCss(r, g, b, 0.85);
    ctx.fillRect(0, y0 + floorH - 1.5, 256, 1.5);
  }
  // Fine vertical pilasters & corner reveals.
  for (let bx = 0; bx <= bays; bx++) {
    const x = Math.min(253, Math.round(bx * bayW));
    ctx.fillStyle = linearRgbCss(r, g, b, bx === 0 || bx === bays ? 0.9 : 0.95);
    ctx.fillRect(x, 0, bx === 0 || bx === bays ? 4 : 2, 512);
  }
  // Subtle base plinth trim at the Embarcadero seawall deck.
  ctx.fillStyle = linearRgbCss(r, g, b, 0.86);
  ctx.fillRect(0, 486, 256, 26);
  return canvas;
}

// Place sunlit architectural landmarks (ordered South -> North along the Embarcadero)
// anchored at each site's exact World Terrain bay surface height (2.0 m freeboard,
// 28 m submerged footing) linked by a continuous terraced concrete seawall promenade.
const waterfrontStructures = [
  {
    lon: -122.3894,
    lat: 37.7936,
    w: 26,
    d: 26,
    z: 102,
    waterline: initialFftHarbor ? SF_BAY_EGM2008_SEA_LEVEL_M : -38.4,
    pierW: 54,
    pierD: 56,
    rgb: [222, 108, 60],
    cap: "#cf6236",
    floors: 22,
    bays: 6,
    podium: { dLon: -0.00014, dLat: 0.00016, w: 18, d: 18, z: 22 },
  },
  {
    lon: -122.3888,
    lat: 37.7948,
    w: 22,
    d: 56,
    z: 38,
    waterline: initialFftHarbor ? SF_BAY_EGM2008_SEA_LEVEL_M : -45.7,
    pierW: 40,
    pierD: 74,
    rgb: [226, 62, 54],
    cap: "#c83830",
    floors: 8,
    bays: 12,
  },
  {
    lon: -122.3886,
    lat: 37.796,
    w: 30,
    d: 30,
    z: 82,
    waterline: initialFftHarbor ? SF_BAY_EGM2008_SEA_LEVEL_M : -50.9,
    pierW: 46,
    pierD: 48,
    rgb: [246, 240, 228],
    cap: "#ebe3d5",
    floors: 18,
    bays: 8,
    podium: { dLon: -0.00016, dLat: -0.00016, w: 18, d: 16, z: 20 },
  },
  {
    lon: -122.3878,
    lat: 37.7975,
    w: 32,
    d: 24,
    z: 76,
    waterline: initialFftHarbor ? SF_BAY_EGM2008_SEA_LEVEL_M : -53.3,
    pierW: 48,
    pierD: 42,
    rgb: [244, 194, 78],
    cap: "#dfb040",
    floors: 16,
    bays: 8,
    podium: { dLon: -0.00012, dLat: -0.00015, w: 16, d: 18, z: 18 },
  },
];

const pierFreeboardM = initialFftHarbor ? 3.8 : 2.2;
const deckTotalH = pierFreeboardM + SUBMERGED_FOOTING_M;

// Weathered sunlit concrete pier deck texture with slab expansion joints & dark fender edge.
function createPierDeckCanvas() {
  const canvas = document.createElement("canvas");
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = linearRgbCss(208, 204, 195, 1.0);
  ctx.fillRect(0, 0, 256, 256);
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      const shade = 0.92 + (((x * 11 + y * 17) % 7) - 3) * 0.02;
      ctx.fillStyle = linearRgbCss(212, 208, 198, shade);
      ctx.fillRect(x * 32 + 1, y * 32 + 1, 30, 30);
    }
  }
  ctx.strokeStyle = linearRgbCss(138, 134, 128, 1.0);
  ctx.lineWidth = 2;
  for (let i = 0; i <= 8; i++) {
    ctx.beginPath();
    ctx.moveTo(i * 32, 0);
    ctx.lineTo(i * 32, 256);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(0, i * 32);
    ctx.lineTo(256, i * 32);
    ctx.stroke();
  }
  return canvas;
}
const seawallConcrete = new Cesium.ImageMaterialProperty({
  image: createPierDeckCanvas(),
  transparent: false,
});
const seawallFender = Cesium.Color.fromCssColorString("#242729");
const pilingTimber = Cesium.Color.fromCssColorString("#2d261f");

// Link consecutive waterfront piers with a wide continuous seawall promenade
// and dark waterline fender / timber piling skirts honoring local terrain heights.
const degToM = 111320.0;
for (let i = 0; i < waterfrontStructures.length - 1; i++) {
  const a = waterfrontStructures[i];
  const b = waterfrontStructures[i + 1];
  const cosLat = Math.cos(Cesium.Math.toRadians(0.5 * (a.lat + b.lat)));
  const dxE = (b.lon - a.lon) * degToM * cosLat;
  const dyN = (b.lat - a.lat) * degToM;
  const spanDist = Math.hypot(dxE, dyN);
  const headingRad = Math.atan2(dxE, dyN);
  const steps = 3;
  const segLen = spanDist / steps + 12.0;
  for (let k = 0; k < steps; k++) {
    const t = (k + 0.5) / steps;
    const lon = Cesium.Math.lerp(a.lon, b.lon, t);
    const lat = Cesium.Math.lerp(a.lat, b.lat, t);
    const localWl = Cesium.Math.lerp(a.waterline, b.waterline, t);
    const posDeck = Cesium.Cartesian3.fromDegrees(
      lon - 0.00018,
      lat,
      localWl - SUBMERGED_FOOTING_M + deckTotalH * 0.5,
    );
    const orient = Cesium.Transforms.headingPitchRollQuaternion(
      posDeck,
      new Cesium.HeadingPitchRoll(headingRad - Math.PI * 0.5, 0, 0),
    );
    viewer.entities.add({
      position: posDeck,
      orientation: orient,
      box: {
        dimensions: new Cesium.Cartesian3(segLen, 54.0, deckTotalH),
        material: seawallConcrete,
      },
    });
    // Dark timber waterline fender & AO skirt along bayside face of seawall.
    viewer.entities.add({
      position: Cesium.Cartesian3.fromDegrees(
        lon + 0.0001,
        lat,
        localWl + 0.45,
      ),
      orientation: orient,
      box: {
        dimensions: new Cesium.Cartesian3(segLen, 2.8, 1.3),
        material: pilingTimber,
      },
    });
  }
}

// Grounded Embarcadero low-rise pier sheds & waterfront warehouse infill blocks
// bridging the 4 landmarks into a continuous realistic bayfront silhouette.
const waterfrontSheds = [
  {
    lon: -122.3892,
    lat: 37.7942,
    w: 28,
    d: 34,
    z: 16,
    wl: initialFftHarbor ? SF_BAY_EGM2008_SEA_LEVEL_M : -42.0,
    rgb: [212, 204, 192],
    cap: "#b2aa9c",
    floors: 3,
    bays: 8,
  },
  {
    lon: -122.3889,
    lat: 37.7955,
    w: 30,
    d: 28,
    z: 18,
    wl: initialFftHarbor ? SF_BAY_EGM2008_SEA_LEVEL_M : -48.2,
    rgb: [198, 188, 176],
    cap: "#a49c92",
    floors: 4,
    bays: 7,
  },
  {
    lon: -122.3884,
    lat: 37.7968,
    w: 26,
    d: 38,
    z: 15,
    wl: initialFftHarbor ? SF_BAY_EGM2008_SEA_LEVEL_M : -52.1,
    rgb: [218, 208, 194],
    cap: "#b6aca0",
    floors: 3,
    bays: 9,
  },
];
for (const sh of waterfrontSheds) {
  const shBase = sh.wl + pierFreeboardM;
  const shTotalH = sh.z + SUBMERGED_FOOTING_M;
  const shMat = new Cesium.ImageMaterialProperty({
    image: createArchitecturalFacadeCanvas(sh.rgb, sh.floors, sh.bays),
    transparent: false,
  });
  viewer.entities.add({
    position: Cesium.Cartesian3.fromDegrees(
      sh.lon,
      sh.lat,
      shBase - SUBMERGED_FOOTING_M + shTotalH * 0.5,
    ),
    box: {
      dimensions: new Cesium.Cartesian3(sh.w, sh.d, shTotalH),
      material: shMat,
    },
  });
  viewer.entities.add({
    position: Cesium.Cartesian3.fromDegrees(
      sh.lon,
      sh.lat,
      shBase + sh.z + 0.7,
    ),
    box: {
      dimensions: new Cesium.Cartesian3(sh.w + 0.5, sh.d + 0.5, 1.4),
      material: Cesium.Color.fromCssColorString(sh.cap),
    },
  });
}

for (const s of waterfrontStructures) {
  viewer.entities.add({
    position: Cesium.Cartesian3.fromDegrees(
      s.lon,
      s.lat,
      s.waterline - SUBMERGED_FOOTING_M + deckTotalH * 0.5,
    ),
    box: {
      dimensions: new Cesium.Cartesian3(s.pierW, s.pierD, deckTotalH),
      material: seawallConcrete,
    },
  });
  viewer.entities.add({
    position: Cesium.Cartesian3.fromDegrees(s.lon, s.lat, s.waterline + 0.35),
    box: {
      dimensions: new Cesium.Cartesian3(s.pierW + 1.6, s.pierD + 1.6, 0.7),
      material: seawallFender,
    },
  });

  const baseAlt = s.waterline + pierFreeboardM;
  const totalHeight = s.z + SUBMERGED_FOOTING_M;
  const facadeCanvas = createArchitecturalFacadeCanvas(s.rgb, s.floors, s.bays);
  const facadeMat = new Cesium.ImageMaterialProperty({
    image: facadeCanvas,
    transparent: false,
  });
  viewer.entities.add({
    position: Cesium.Cartesian3.fromDegrees(
      s.lon,
      s.lat,
      baseAlt - SUBMERGED_FOOTING_M + totalHeight * 0.5,
    ),
    box: {
      dimensions: new Cesium.Cartesian3(s.w, s.d, totalHeight),
      material: facadeMat,
    },
  });
  // Solid roof parapet cap + recessed penthouse crown (prevents facade UVs on roof).
  viewer.entities.add({
    position: Cesium.Cartesian3.fromDegrees(s.lon, s.lat, baseAlt + s.z + 1.0),
    box: {
      dimensions: new Cesium.Cartesian3(s.w + 0.6, s.d + 0.6, 2.0),
      material: Cesium.Color.fromCssColorString(s.cap),
    },
  });
  viewer.entities.add({
    position: Cesium.Cartesian3.fromDegrees(s.lon, s.lat, baseAlt + s.z + 4.0),
    box: {
      dimensions: new Cesium.Cartesian3(s.w * 0.66, s.d * 0.66, 4.2),
      material: Cesium.Color.fromCssColorString(s.cap),
    },
  });
  if (s.podium) {
    const p = s.podium;
    const pTotalH = p.z + SUBMERGED_FOOTING_M;
    viewer.entities.add({
      position: Cesium.Cartesian3.fromDegrees(
        s.lon + p.dLon,
        s.lat + p.dLat,
        baseAlt - SUBMERGED_FOOTING_M + pTotalH * 0.5,
      ),
      box: {
        dimensions: new Cesium.Cartesian3(p.w, p.d, pTotalH),
        material: facadeMat,
      },
    });
    viewer.entities.add({
      position: Cesium.Cartesian3.fromDegrees(
        s.lon + p.dLon,
        s.lat + p.dLat,
        baseAlt + p.z + 0.8,
      ),
      box: {
        dimensions: new Cesium.Cartesian3(p.w + 0.4, p.d + 0.4, 1.6),
        material: Cesium.Color.fromCssColorString(s.cap),
      },
    });
  }
}

const viewModel = {
  enabled: true,
  google3DTiles: initialGoogle3DTiles,
  osmBuildings: false,
  maxDistance: 620,
  thickness: 1.6,
  maxSteps: 24,
  stride: 2.8,
  reflectionStrength: 0.96,
};

let osmBuildingsTileset = null;
let osmBuildingsPending = false;
let google3DTileset = null;
let google3DPending = false;
let bayOceanPrimitive = null;

// SF Bay open-water clipping polygon (CCW) hugging just east of the Embarcadero
// pier tips so Google Photorealistic 3D Tiles keep real 3D Ferry Building, piers,
// Telegraph Hill, and Financial District skyline while yielding bay water to
// live WebGPU animated ocean + SSR.
const SF_BAY_WATER_CLIP_DEGREES = [
  -122.345, 37.775, -122.345, 37.818, -122.4018, 37.8105, -122.3974, 37.8042,
  -122.3944, 37.7988, -122.391, 37.795, -122.3895, 37.7912, -122.3835, 37.783,
];

function ensureBayOceanPrimitive() {
  if (bayOceanPrimitive || !Cesium.OceanSurfacePrimitive) {
    return bayOceanPrimitive;
  }
  bayOceanPrimitive = viewer.scene.primitives.add(
    new Cesium.OceanSurfacePrimitive({
      show: false,
      patchLength: 220.0,
      patchExtent: 2600.0,
      windSpeed: 4.4,
      windDirection: Cesium.Math.toRadians(285),
      choppiness: 0.52,
      heightScale: 0.34,
      detailScale: 0.65,
      foamStrength: 0.1,
      bathymetryDepthMeters: 28.0,
      deepColor: new Cesium.Color(0.055, 0.145, 0.245, 1.0),
      shallowColor: new Cesium.Color(0.11, 0.28, 0.38, 1.0),
      verticalDatum: Cesium.VerticalDatum.ELLIPSOID,
      tideEnabled: true,
      tideCallback: () => -32.3,
      celestialReflection: true,
      skyCloudReflectionProbe: true,
      celestialRoughness: 0.065,
      celestialSunIntensity: 2.8,
    }),
  );
  return bayOceanPrimitive;
}

async function syncGoogle3DTiles() {
  const want = Boolean(viewModel.google3DTiles);
  if (google3DTileset) {
    google3DTileset.show = want;
    viewer.scene.globe.show = !want;
    viewer.entities.show = !want;
    if (initialFftHarbor) {
      viewer.scene.globe.water.ocean.enabled = !want;
    }
    const bayOcean = ensureBayOceanPrimitive();
    if (bayOcean) {
      bayOcean.show = want;
    }
    viewer.scene.requestRender();
    return;
  }
  if (!want || google3DPending || !Cesium.createGooglePhotorealistic3DTileset) {
    return;
  }
  google3DPending = true;
  try {
    const tileset = await Cesium.createGooglePhotorealistic3DTileset(
      { onlyUsingWithGoogleGeocoder: true },
      {
        maximumScreenSpaceError: 18,
        dynamicScreenSpaceError: true,
        dynamicScreenSpaceErrorDensity: 0.00278,
        dynamicScreenSpaceErrorFactor: 20.0,
        dynamicScreenSpaceErrorHeightFalloff: 0.25,
        cacheBytes: 512 * 1024 * 1024,
        maximumCacheOverflowBytes: 256 * 1024 * 1024,
      },
    );
    tileset.delightPhotogrammetry = true;
    tileset.clippingPolygons = new Cesium.ClippingPolygonCollection({
      polygons: [
        new Cesium.ClippingPolygon({
          positions: Cesium.Cartesian3.fromDegreesArray(
            SF_BAY_WATER_CLIP_DEGREES,
          ),
        }),
      ],
    });
    google3DTileset = viewer.scene.primitives.add(tileset);
    const active = Boolean(viewModel.google3DTiles);
    google3DTileset.show = active;
    viewer.scene.globe.show = !active;
    viewer.entities.show = !active;
    if (initialFftHarbor) {
      viewer.scene.globe.water.ocean.enabled = !active;
    }
    const bayOcean = ensureBayOceanPrimitive();
    if (bayOcean) {
      bayOcean.show = active;
    }
    viewer.scene.requestRender();
  } catch (err) {
    console.warn("Google Photorealistic 3D Tiles unavailable:", err);
  } finally {
    google3DPending = false;
  }
}

async function syncOsmBuildings() {
  const want = Boolean(viewModel.osmBuildings);
  if (osmBuildingsTileset) {
    osmBuildingsTileset.show = want;
    viewer.scene.requestRender();
    return;
  }
  if (!want || osmBuildingsPending || !Cesium.createOsmBuildingsAsync) {
    return;
  }
  osmBuildingsPending = true;
  try {
    const tileset = await Cesium.createOsmBuildingsAsync();
    osmBuildingsTileset = viewer.scene.primitives.add(tileset);
    osmBuildingsTileset.show = Boolean(viewModel.osmBuildings);
    viewer.scene.requestRender();
  } catch (err) {
    console.warn("OSM 3D Buildings unavailable:", err);
  } finally {
    osmBuildingsPending = false;
  }
}

function applySSR() {
  const scene = viewer.scene;
  scene.enableSSR = Boolean(viewModel.enabled);
  scene.ssrTemporalDenoise = Boolean(viewModel.enabled);
  scene.ssrHalfResolution = Boolean(viewModel.enabled);
  scene.ssrMaxDistance = Number(viewModel.maxDistance);
  scene.ssrThickness = Number(viewModel.thickness);
  scene.ssrMaxSteps = Math.round(Number(viewModel.maxSteps));
  scene.ssrStride = Number(viewModel.stride);
  scene.ssrReflectionStrength = Number(viewModel.reflectionStrength);
  void syncGoogle3DTiles();
  void syncOsmBuildings();
  scene.requestRender();
}

Cesium.knockout.track(viewModel);
const toolbar = document.getElementById("toolbar");
Cesium.knockout.applyBindings(viewModel, toolbar);
for (const name in viewModel) {
  if (Object.prototype.hasOwnProperty.call(viewModel, name)) {
    Cesium.knockout.getObservable(viewModel, name).subscribe(applySSR);
  }
}
applySSR();

viewer.camera.setView({
  destination: Cesium.Cartesian3.fromDegrees(-122.3822, 37.7964, 34),
  orientation: {
    heading: Cesium.Math.toRadians(262),
    pitch: Cesium.Math.toRadians(-11.0),
  },
});
