/**
 * @purpose Pins what a WebGPU page that sets nothing new hands the atmosphere table bake and which froxel grid its volumetric fog builds, against the main line's constants, and that each opt-in switch restores the extended behaviour.
 * @status ACTIVE
 *
 * The atmosphere table bake (`dispatchAtmosphereLUT`) feeds globe fog, clouds
 * and every other table consumer. With nothing set, the bake receives the
 * main line's renderer constants (literals below), and
 * the two existing sky options `multipleScattering` and `improvedMiePhase`
 * shape the visible sky alone. `lutFollowsAtmosphereCoefficients` and
 * `lutExtendedScattering` opt into the sky's coefficients and the extended
 * bake. The volumetric fog resolves `quality: "auto"` to the low grid unless
 * `autoQualityFromDeviceLimits` is set.
 *
 * The specs drive the renderers' own entry points on a recording device and
 * read back what the bake was given and which grid was built.
 */
import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  installWebGPUModuleHooks,
  recordingDevice,
} from "./lib/webgpu-recording-device.mjs";

installWebGPUModuleHooks();

const directory = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(directory, "../..");
const engineWebGPU = resolve(
  repoRoot,
  "packages/engine/Source/Renderer/WebGPU",
);

const skyModule = await import(
  pathToFileURL(resolve(engineWebGPU, "WebGPUSkyAtmosphereRenderer.js")).href
);
const fogModule = await import(
  pathToFileURL(resolve(engineWebGPU, "WebGPUVolumetricFogRenderer.ts")).href
);

// The main line's table-bake constants (its renderer's DEFAULT_* values).
const MAIN_BAKE = Object.freeze({
  rayleighCoefficient: [5.5e-6, 13.0e-6, 22.4e-6],
  mieCoefficient: [21e-6, 21e-6, 21e-6],
  rayleighScaleHeight: 8500.0,
  mieScaleHeight: 1200.0,
  mieAnisotropy: 0.758,
});

// The stock SkyAtmosphere's coefficient properties (Scene/SkyAtmosphere.js).
const STOCK_SKY_COEFFICIENTS = Object.freeze({
  atmosphereRayleighCoefficient: { x: 5.5e-6, y: 13.0e-6, z: 28.4e-6 },
  atmosphereMieCoefficient: { x: 21e-6, y: 21e-6, z: 21e-6 },
  atmosphereRayleighScaleHeight: 10000.0,
  atmosphereMieScaleHeight: 3200.0,
  atmosphereMieAnisotropy: 0.9,
});

function stockSky(overrides = {}) {
  return {
    show: true,
    multipleScattering: false,
    useScatteringLut: false,
    ozone: false,
    improvedMiePhase: false,
    altitudeAwareSkyView: false,
    groundAlbedo: 0.3,
    rayleighDepolarization: 0.0,
    atmosphereLightIntensity: 50.0,
    ...STOCK_SKY_COEFFICIENTS,
    ...overrides,
  };
}

/** Runs one sky update and returns the parameter blocks the sun bake got. */
function bakeInputsFor(skyAtmosphere) {
  const { device } = recordingDevice();
  const bakes = [];
  const view = (label) => ({ kind: "textureView", label });
  const performanceManager = {
    shouldRecomputeAtmosphereLUT: () => true,
    shouldRecomputeMoonAtmosphereLUT: () => false,
    invalidateAtmosphereLUT() {},
    invalidateMoonAtmosphereLUT() {},
    ensureAtmosphereLUTResources: () => ({
      transmittanceView: view("t"),
      inscatterView: view("i"),
      moonTransmittanceView: view("mt"),
      moonInscatterView: view("mi"),
      multipleScatterView: view("ms"),
      skyViewView: view("sv"),
    }),
    dispatchAtmosphereLUT(encoder, dev, params, target) {
      bakes.push({ target, params });
      return true;
    },
    dispatchAtmosphereExtendedLUT: () => true,
  };
  const frameState = {
    context: {
      device,
      presentationFormat: "bgra8unorm",
      depthFormat: "depth24plus-stencil8",
      scenePipelineFormat: "bgra8unorm",
      _msaaSamples: 1,
      _scenePipelineFormatGeneration: 0,
      supportsComputeShaders: true,
      performanceManager,
      volumetricCloudFrameNumber: -10,
    },
    frameNumber: 100,
    mode: 3,
    passes: { render: true },
    sunDirectionWC: { x: 0.0, y: 0.6, z: 0.8 },
    camera: {
      positionWC: { x: 6378137.0 + 2500.0, y: 0.0, z: 0.0 },
      positionCartographic: { height: 2500.0 },
    },
    atmosphericConditions: undefined,
  };
  try {
    skyModule.updateWebGPUSkyAtmosphere(skyAtmosphere, frameState);
  } catch {
    // Draw-command assembly past the bake needs a real device.
  }
  return bakes.filter((b) => b.target === "sun").map((b) => b.params);
}

function assertMainBake(params, label) {
  // Default weather: humidity 0.5 and air quality 1.0 scale both by 1.
  assert.deepEqual(
    params.rayleighCoefficient,
    MAIN_BAKE.rayleighCoefficient,
    `${label}: Rayleigh coefficient`,
  );
  assert.deepEqual(
    params.mieCoefficient,
    MAIN_BAKE.mieCoefficient,
    `${label}: Mie coefficient`,
  );
  assert.equal(
    params.rayleighScaleHeight,
    MAIN_BAKE.rayleighScaleHeight,
    `${label}: Rayleigh scale height`,
  );
  assert.equal(
    params.mieScaleHeight,
    MAIN_BAKE.mieScaleHeight,
    `${label}: Mie scale height`,
  );
  assert.equal(
    params.mieAnisotropy,
    MAIN_BAKE.mieAnisotropy,
    `${label}: Mie anisotropy`,
  );
  // The main line's bake has no phase or gather controls; these are the
  // values that leave the kernels on its paths.
  assert.equal(params.improvedMiePhase, false, `${label}: improved Mie phase`);
  assert.equal(
    params.sphericalMultiScatter,
    false,
    `${label}: spherical multiple scattering`,
  );
  assert.equal(params.observerAltitude, 0.0, `${label}: observer altitude`);
  assert.equal(
    params.rayleighDepolarization,
    0.0,
    `${label}: Rayleigh depolarization`,
  );
}

// Every page that sets only options the main line already had. Each must bake
// what the main line bakes.
const MAIN_PAGES = Object.freeze([
  { label: "stock sky, nothing set", sky: {} },
  {
    label: "sky multiple scattering on (E-F)",
    sky: { multipleScattering: true },
  },
  { label: "improved Mie phase on", sky: { improvedMiePhase: true } },
  { label: "sky-view LUT on", sky: { useScatteringLut: true } },
  {
    label: "multiple scattering and improved Mie phase on",
    sky: { multipleScattering: true, improvedMiePhase: true },
  },
]);

test("a page that sets only the main line's sky options bakes the main line's tables", () => {
  for (const page of MAIN_PAGES) {
    const bakes = bakeInputsFor(stockSky(page.sky));
    assert.equal(bakes.length, 1, `${page.label}: one sun bake`);
    assertMainBake(bakes[0], page.label);
  }
});

test("lutFollowsAtmosphereCoefficients bakes the sky's own coefficients", () => {
  const [params] = bakeInputsFor(
    stockSky({ lutFollowsAtmosphereCoefficients: true }),
  );
  const c = STOCK_SKY_COEFFICIENTS;
  assert.deepEqual(params.rayleighCoefficient, [
    c.atmosphereRayleighCoefficient.x,
    c.atmosphereRayleighCoefficient.y,
    c.atmosphereRayleighCoefficient.z,
  ]);
  assert.deepEqual(params.mieCoefficient, [21e-6, 21e-6, 21e-6]);
  assert.equal(params.rayleighScaleHeight, c.atmosphereRayleighScaleHeight);
  assert.equal(params.mieScaleHeight, c.atmosphereMieScaleHeight);
  assert.equal(params.mieAnisotropy, c.atmosphereMieAnisotropy);
  // A sky without the properties falls back to the constants.
  const [bare] = bakeInputsFor(
    stockSky({
      lutFollowsAtmosphereCoefficients: true,
      atmosphereRayleighCoefficient: undefined,
      atmosphereMieScaleHeight: undefined,
    }),
  );
  assert.deepEqual(bare.rayleighCoefficient, MAIN_BAKE.rayleighCoefficient);
  assert.equal(bare.mieScaleHeight, MAIN_BAKE.mieScaleHeight);
});

test("lutExtendedScattering lets multipleScattering and improvedMiePhase reach the bake", () => {
  const [both] = bakeInputsFor(
    stockSky({
      lutExtendedScattering: true,
      multipleScattering: true,
      improvedMiePhase: true,
    }),
  );
  assert.equal(both.sphericalMultiScatter, true);
  assert.equal(both.improvedMiePhase, true);
  // The extended bake alone asks for neither.
  const [neither] = bakeInputsFor(stockSky({ lutExtendedScattering: true }));
  assert.equal(neither.sphericalMultiScatter, false);
  assert.equal(neither.improvedMiePhase, false);
  // And it leaves the coefficients to their own switch.
  assert.deepEqual(neither.rayleighCoefficient, MAIN_BAKE.rayleighCoefficient);
});

// ── Volumetric fog: which froxel grid "auto" builds ─────────────────────────

// The main line's froxel grids, and its resolver: an unset or "auto" quality
// is the low grid while the visual performance target service is off.
const MAIN_FOG_GRIDS = Object.freeze({
  low: { width: 80, height: 45, depth: 64 },
  medium: { width: 160, height: 90, depth: 128 },
  high: { width: 240, height: 135, depth: 192 },
});
const MAIN_AUTO_QUALITY = "low";

/** Updates the fog once on a device with `limits` and returns its grid. */
function fogGridFor(volumetricFog, limits) {
  const { device } = recordingDevice({ limits });
  const context = {
    device,
    webgpuComputePipelineCache: null,
    webgpuPipelineCache: null,
    drawingBufferWidth: 64,
    drawingBufferHeight: 64,
  };
  const frameState = {
    context,
    atmosphericConditions: { volumetricFog },
    camera: {
      positionWC: { x: 6378137.0 + 6000.0, y: 0.0, z: 0.0 },
      frustum: { near: 1.0, far: 1.0e7 },
    },
    sunDirectionWC: { x: 0.0, y: 0.6, z: 0.8 },
  };
  try {
    fogModule.updateWebGPUVolumetricFog(context, frameState, {});
  } catch {
    // Dispatch encoding past the grid build may need a real device.
  }
  const stats = fogModule.getWebGPUVolumetricFogStatistics(context);
  return stats?.dimensions ?? null;
}

// Device limits that every desktop adapter reports at or above the
// specification defaults, which are themselves enough for the medium grid.
const CAPABLE_LIMITS = Object.freeze({
  maxStorageBufferBindingSize: 2 ** 31,
  maxComputeInvocationsPerWorkgroup: 1024,
});
const SPEC_DEFAULT_LIMITS = Object.freeze({
  maxStorageBufferBindingSize: 128 * 1024 * 1024,
  maxComputeInvocationsPerWorkgroup: 256,
});

test("a fog page that sets no quality builds the main line's grid on every device", () => {
  for (const [label, limits] of [
    ["capable adapter", CAPABLE_LIMITS],
    ["specification-default limits", SPEC_DEFAULT_LIMITS],
    [
      "below the defaults",
      { maxStorageBufferBindingSize: 1, maxComputeInvocationsPerWorkgroup: 64 },
    ],
  ]) {
    for (const quality of ["auto", undefined]) {
      const grid = fogGridFor(
        { enabled: true, density: 0.00005, quality },
        limits,
      );
      assert.deepEqual(
        grid,
        MAIN_FOG_GRIDS[MAIN_AUTO_QUALITY],
        `${label}, quality ${quality}`,
      );
    }
  }
});

test("autoQualityFromDeviceLimits picks the grid from the device", () => {
  const grid = fogGridFor(
    {
      enabled: true,
      density: 0.00005,
      quality: "auto",
      autoQualityFromDeviceLimits: true,
    },
    CAPABLE_LIMITS,
  );
  assert.deepEqual(grid, MAIN_FOG_GRIDS.medium);
  const small = fogGridFor(
    {
      enabled: true,
      density: 0.00005,
      quality: "auto",
      autoQualityFromDeviceLimits: true,
    },
    { maxStorageBufferBindingSize: 1, maxComputeInvocationsPerWorkgroup: 64 },
  );
  assert.deepEqual(small, MAIN_FOG_GRIDS.low);
  // An explicit quality is honoured either way.
  assert.deepEqual(
    fogGridFor({ enabled: true, quality: "high" }, CAPABLE_LIMITS),
    MAIN_FOG_GRIDS.high,
  );
});
