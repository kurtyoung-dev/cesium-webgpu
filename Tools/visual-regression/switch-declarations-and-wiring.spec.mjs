/**
 * @purpose Pins that each of the seven WebGPU switches is declared off for a page that sets nothing and reaches its reader through the engine's own wiring: the real SkyAtmosphere and AtmosphericConditions, the real WebGPUContext options, the feature-flag update, a device-loss recovery and the scene renderer's resource pass; and that aerial perspective marches with the medium the tables are baked from.
 * @status ACTIVE
 *
 * The main line's values are literals here (its renderer constants and its
 * aerial-perspective call pass the same five coefficients; it had no
 * depolarization, no Draine phase and no ozone in the haze). Every case runs the
 * engine's own code; nothing reads a git ref.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  installWebGPUModuleHooks,
  recordingDevice,
} from "./lib/webgpu-recording-device.mjs";

installWebGPUModuleHooks();

const directory = dirname(fileURLToPath(import.meta.url));
const engineSource = resolve(directory, "../../packages/engine/Source");
const load = (path) => {
  const eng = resolve(engineSource, path);
  if (!fs.existsSync(eng) && path.startsWith("Core/")) {
    const core = resolve(
      directory,
      "../../packages/core/Source",
      path.slice("Core/".length),
    );
    if (fs.existsSync(core)) {
      return import(pathToFileURL(core).href);
    }
  }
  return import(pathToFileURL(eng).href);
};

const { default: SkyAtmosphere } = await load("Scene/SkyAtmosphere.js");
const { default: AtmosphericConditions } = await load(
  "Scene/AtmosphericConditions.js",
);
const { WebGPUContext } = await load("Renderer/WebGPU/WebGPUContext.ts");
const { WebGPUDeviceLossRecovery } = await load(
  "Renderer/WebGPU/WebGPUDeviceLossRecovery.ts",
);
const { ensureResources } = await load(
  "Renderer/WebGPU/WebGPUSceneRendererEnsureResources.ts",
);
const packing = await load("Renderer/WebGPU/WebGPUModelVertexPacking.ts");
const slicePlan = await load(
  "Renderer/WebGPU/WebGPUSceneRendererFrustumSlicePlan.ts",
);
const visibilityDepth = await load(
  "Renderer/WebGPU/WebGPUSceneVisibilityDepth.ts",
);
const skyRenderer = await load(
  "Renderer/WebGPU/WebGPUSkyAtmosphereRenderer.js",
);
const fogRenderer = await load(
  "Renderer/WebGPU/WebGPUVolumetricFogRenderer.ts",
);
const frameData = await load("Renderer/WebGPU/WebGPUPostProcessFrameData.ts");
const { default: Pass } = await load("Renderer/Pass.js");

// The main line's atmosphere medium: the table bake's constants and the
// coefficients its aerial-perspective call passes.
const MAIN_MEDIUM = Object.freeze({
  rayleighCoefficient: [5.5e-6, 13.0e-6, 22.4e-6],
  mieCoefficient: [21e-6, 21e-6, 21e-6],
  rayleighScaleHeight: 8500.0,
  mieScaleHeight: 1200.0,
  mieAnisotropy: 0.758,
});
// The main line's "auto" fog grid.
const MAIN_AUTO_FOG_GRID = Object.freeze({ width: 80, height: 45, depth: 64 });
const MEDIUM_FOG_GRID = Object.freeze({ width: 160, height: 90, depth: 128 });

const CONTEXT_SWITCHES = Object.freeze([
  "fuseDisplayTail",
  "packModelNormalsTangents",
  "pruneFrustumSliceWork",
  "retainCloudVisibilityDepth",
]);

function fakeCanvas() {
  return {
    width: 4,
    height: 4,
    getContext: () => null,
    addEventListener() {},
    removeEventListener() {},
  };
}

/** The real AtmosphericConditions of a scene with a globe (its leaves read neither). */
function realConditions() {
  return new AtmosphericConditions({}, {});
}

/** A real WebGPUContext built from the options a page passes. */
function realContext(options) {
  return new WebGPUContext(fakeCanvas(), options);
}

/** Runs one sky update and returns the parameter block the sun bake got. */
function sunBakeFor(skyAtmosphere) {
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
    skyRenderer.updateWebGPUSkyAtmosphere(skyAtmosphere, frameState);
  } catch {
    // Draw-command assembly past the bake needs a real device.
  }
  return bakes.find((b) => b.target === "sun")?.params;
}

/** Runs the aerial-perspective frame update and returns its frame data. */
function hazeFrameDataFor(skyAtmosphere, sceneOptions = {}) {
  const frames = [];
  const effect = new Proxy(
    {},
    {
      get: (target, name) =>
        name === "setFrameData" ? (data) => frames.push(data) : () => {},
    },
  );
  const scene = {
    context: {
      uniformState: {
        cameraPosition: { x: 6378137.0 + 2500.0, y: 0.0, z: 0.0 },
        sunDirectionWC: { x: 0.0, y: 0.6, z: 0.8 },
        inverseProjection: new Array(16).fill(0),
        inverseView: new Array(16).fill(0),
      },
    },
    camera: { frustum: { near: 1.0, far: 1.0e7 } },
    skyAtmosphere,
    ...sceneOptions,
  };
  frameData.updateAerialPerspectiveFrameData(
    { aerialPerspectiveEffect: effect },
    scene,
  );
  assert.equal(frames.length, 1, "the haze received one frame-data block");
  return frames[0];
}

/** A real SkyAtmosphere with every main-line option that touches the medium on. */
function busySky() {
  const sky = new SkyAtmosphere();
  sky.multipleScattering = true;
  sky.improvedMiePhase = true;
  sky.ozone = true;
  sky.rayleighDepolarization = 0.2;
  return sky;
}

function assertMainMedium(block, label) {
  for (const [field, value] of Object.entries(MAIN_MEDIUM)) {
    assert.deepEqual(block[field], value, `${label}: ${field}`);
  }
}

test("a page that sets nothing declares every switch off", () => {
  const sky = new SkyAtmosphere();
  assert.equal(
    sky.lutFollowsAtmosphereCoefficients,
    false,
    "SkyAtmosphere.lutFollowsAtmosphereCoefficients defaults off",
  );
  assert.equal(
    sky.lutExtendedScattering,
    false,
    "SkyAtmosphere.lutExtendedScattering defaults off",
  );
  const conditions = realConditions();
  assert.equal(
    conditions.volumetricFog.autoQualityFromDeviceLimits,
    false,
    "volumetricFog.autoQualityFromDeviceLimits defaults off",
  );
  // The context keeps the page's options; the factory adds only its adapter.
  for (const options of [{}, { ...{}, prefetchedAdapter: undefined }]) {
    const context = realContext(options);
    for (const name of CONTEXT_SWITCHES) {
      assert.notEqual(
        context._options[name],
        true,
        `contextOptions.${name} is off for a page that sets nothing`,
      );
    }
  }
});

test("the real sky's switches reach the table bake", () => {
  const off = sunBakeFor(busySky());
  assertMainMedium(off, "lutFollowsAtmosphereCoefficients off");
  assert.equal(
    off.improvedMiePhase,
    false,
    "lutExtendedScattering off: Draine",
  );
  assert.equal(
    off.sphericalMultiScatter,
    false,
    "lutExtendedScattering off: spherical gather",
  );
  assert.equal(
    off.rayleighDepolarization,
    0.0,
    "lutExtendedScattering off: depolarization",
  );
  const sky = busySky();
  sky.lutFollowsAtmosphereCoefficients = true;
  sky.lutExtendedScattering = true;
  const on = sunBakeFor(sky);
  assert.deepEqual(on.rayleighCoefficient, [
    sky.atmosphereRayleighCoefficient.x,
    sky.atmosphereRayleighCoefficient.y,
    sky.atmosphereRayleighCoefficient.z,
  ]);
  assert.equal(on.mieAnisotropy, sky.atmosphereMieAnisotropy);
  assert.equal(on.improvedMiePhase, true);
  assert.equal(on.sphericalMultiScatter, true);
  assert.equal(on.rayleighDepolarization, 0.2);
});

test("aerial perspective marches with the medium the tables are baked from", () => {
  const off = hazeFrameDataFor(busySky());
  assertMainMedium(off, "haze, lutFollowsAtmosphereCoefficients off");
  assert.equal(off.ozoneEnabled, false, "haze, switch off: no ozone");
  assert.equal(off.ozoneCoefficient, undefined, "haze, switch off: no ozone");
  assert.equal(
    off.improvedMiePhase,
    false,
    "haze, lutExtendedScattering off: Henyey-Greenstein",
  );
  assert.equal(
    off.rayleighDepolarization,
    0.0,
    "haze, lutExtendedScattering off: no depolarization",
  );

  const followSky = busySky();
  followSky.lutFollowsAtmosphereCoefficients = true;
  followSky.atmosphereMieCoefficient = { x: 30e-6, y: 30e-6, z: 30e-6 };
  followSky.atmosphereOzoneCoefficient = { x: 1e-6, y: 2e-6, z: 3e-7 };
  const follow = hazeFrameDataFor(followSky);
  const r = followSky.atmosphereRayleighCoefficient;
  assert.deepEqual(follow.rayleighCoefficient, [r.x, r.y, r.z]);
  assert.equal(
    follow.rayleighScaleHeight,
    followSky.atmosphereRayleighScaleHeight,
  );
  assert.equal(follow.mieScaleHeight, followSky.atmosphereMieScaleHeight);
  assert.equal(follow.mieAnisotropy, followSky.atmosphereMieAnisotropy);
  const m = followSky.atmosphereMieCoefficient;
  assert.deepEqual(follow.mieCoefficient, [m.x, m.y, m.z]);
  const oz = followSky.atmosphereOzoneCoefficient;
  assert.deepEqual(follow.ozoneCoefficient, [oz.x, oz.y, oz.z]);
  assert.equal(follow.ozoneEnabled, true);
  assert.equal(follow.improvedMiePhase, false, "coefficients alone: no Draine");

  const extendedSky = busySky();
  extendedSky.lutExtendedScattering = true;
  const extended = hazeFrameDataFor(extendedSky);
  assertMainMedium(extended, "extended scattering alone");
  assert.equal(extended.improvedMiePhase, true);
  assert.equal(extended.rayleighDepolarization, 0.2);
});

/** Updates the fog once on a capable device and returns its grid. */
function fogGridFor(volumetricFog) {
  const { device } = recordingDevice({
    limits: {
      maxStorageBufferBindingSize: 2 ** 31,
      maxComputeInvocationsPerWorkgroup: 1024,
    },
  });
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
    fogRenderer.updateWebGPUVolumetricFog(context, frameState, {});
  } catch {
    // Dispatch encoding past the grid build may need a real device.
  }
  return fogRenderer.getWebGPUVolumetricFogStatistics(context)?.dimensions;
}

test("the real fog defaults build the main line's grid on a capable device", () => {
  const fog = realConditions().volumetricFog;
  fog.enabled = true;
  fog.quality = "auto";
  assert.deepEqual(
    fogGridFor(fog),
    MAIN_AUTO_FOG_GRID,
    "volumetricFog.autoQualityFromDeviceLimits default: the low grid",
  );
  fog.autoQualityFromDeviceLimits = true;
  assert.deepEqual(fogGridFor(fog), MEDIUM_FOG_GRID);
});

/** Runs the scene renderer's resource pass and returns its post-process pipeline. */
function postProcessFor(options) {
  const { device } = recordingDevice();
  const host = { _postProcess: null };
  const context = {
    _device: device,
    device,
    _options: options,
    presentationFormat: "bgra8unorm",
    drawingBufferWidth: 64,
    drawingBufferHeight: 64,
    _msaaSamples: 1,
    _scenePipelineFormatGeneration: 0,
    onDeviceInvalidated: () => () => {},
  };
  try {
    ensureResources(host, {
      context,
      scene: { context, _frameState: {} },
      usePostProcess: true,
    });
  } catch {
    // Resources past the post-process pipeline need a fuller context.
  }
  assert.ok(host._postProcess, "the resource pass created the pipeline");
  return host._postProcess;
}

test("fuseDisplayTail reaches the post-process pipeline the scene renderer creates", () => {
  assert.equal(
    postProcessFor(realContext({})._options)._fuseDisplayTail,
    false,
    "fuseDisplayTail: a page that sets nothing gets the unfused tail",
  );
  assert.equal(
    postProcessFor({ fuseDisplayTail: true })._fuseDisplayTail,
    true,
    "fuseDisplayTail: the option turns fusion on",
  );
});

test("packModelNormalsTangents reaches the device through the context and through a device-loss recovery", async () => {
  for (const [options, expected] of [
    [realContext({})._options, false],
    [{ packModelNormalsTangents: true }, true],
  ]) {
    const { device } = recordingDevice();
    const self = {
      _uniformState: {},
      _options: options,
      _featureFlags: new Set(),
      _device: device,
      log() {},
    };
    WebGPUContext.prototype._updateFeatureFlags.call(self);
    assert.equal(
      packing.isModelNormalTangentPackingRequested(device),
      expected,
      `packModelNormalsTangents ${JSON.stringify(options)}: the context's device`,
    );
  }
  for (const [options, expected] of [
    [{}, false],
    [{ packModelNormalsTangents: true }, true],
  ]) {
    const { device } = recordingDevice();
    const recovery = Object.create(WebGPUDeviceLossRecovery.prototype);
    recovery._host = {
      _options: options,
      _adapter: null,
      _device: null,
      _deviceFromPool: false,
      _isDestroyed: false,
      _isTerminallyLost: false,
    };
    recovery._maxAttempts = 1;
    recovery._operations = { delay: async () => {} };
    // Abort right after the replacement device's state is rebuilt.
    let checks = 0;
    recovery._shouldAbort = () => ++checks >= 4;
    recovery._acquireCandidate = async () => ({ device });
    recovery._releaseCandidate = () => {};
    await recovery._attemptRecovery();
    assert.equal(checks, 4, "the recovery reached the rebuilt device");
    assert.equal(
      packing.isModelNormalTangentPackingRequested(device),
      expected,
      `packModelNormalsTangents ${JSON.stringify(options)}: the recovered device`,
    );
  }
});

test("pruneFrustumSliceWork and retainCloudVisibilityDepth read the real context's options", () => {
  const context = realContext({});
  const emptyFrustum = {
    indices: new Array(Pass.NUMBER_OF_PASSES).fill(0),
    commands: [],
  };
  const slice = slicePlan.evaluateFrustumSlice(
    emptyFrustum,
    { camera: { positionCartographic: { height: 800 } }, context },
    false,
    1,
    3,
  );
  assert.equal(
    slice.skip,
    false,
    "pruneFrustumSliceWork off: every slice runs",
  );
  assert.equal(
    slice.hasPostClearCommands,
    true,
    "pruneFrustumSliceWork off: globe depth is cleared",
  );
  const cloudContext = {
    _options: context._options,
    pickDepthFullFrustumLogEncode: true,
    _reverseZ: false,
    hasVolumetricCloudRequest: true,
  };
  assert.equal(
    visibilityDepth.shouldRetainCloudVisibilityDepth(
      { mode: 3, _frameState: { useLogDepth: true } },
      cloudContext,
      false,
    ),
    false,
    "retainCloudVisibilityDepth off: clouds read the last frustum's depth",
  );
});

/**
 * Runs two sky updates on one context and returns how often the second one
 * invalidated the table bake, after `change` was applied to the sky.
 */
function bakeInvalidationsAfter(change) {
  const { device } = recordingDevice();
  let invalidations = 0;
  const view = (label) => ({ kind: "textureView", label });
  const performanceManager = {
    shouldRecomputeAtmosphereLUT: () => false,
    shouldRecomputeMoonAtmosphereLUT: () => false,
    invalidateAtmosphereLUT() {
      invalidations++;
    },
    invalidateMoonAtmosphereLUT() {},
    ensureAtmosphereLUTResources: () => ({
      transmittanceView: view("t"),
      inscatterView: view("i"),
      moonTransmittanceView: view("mt"),
      moonInscatterView: view("mi"),
      multipleScatterView: view("ms"),
      skyViewView: view("sv"),
    }),
    dispatchAtmosphereLUT: () => true,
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
  const sky = new SkyAtmosphere();
  const update = () => {
    try {
      skyRenderer.updateWebGPUSkyAtmosphere(sky, frameState);
    } catch {
      // Draw-command assembly past the bake needs a real device.
    }
  };
  update();
  assert.ok(invalidations > 0, "the first frame bakes");
  invalidations = 0;
  change(sky);
  frameState.frameNumber++;
  update();
  return invalidations;
}

test("a table-bake switch set after the first frame re-bakes the tables", () => {
  assert.equal(
    bakeInvalidationsAfter(() => {}),
    0,
    "an unchanged sky keeps its tables",
  );
  assert.ok(
    bakeInvalidationsAfter((sky) => {
      sky.lutFollowsAtmosphereCoefficients = true;
    }) > 0,
    "lutFollowsAtmosphereCoefficients set after the first frame re-bakes",
  );
  assert.ok(
    bakeInvalidationsAfter((sky) => {
      sky.lutExtendedScattering = true;
    }) > 0,
    "lutExtendedScattering set after the first frame re-bakes",
  );
});

/** Runs one full sky update and returns the sky shell's uniform words. */
function skyShellUniformsFor(skyAtmosphere, frameStateOptions = {}) {
  const { device } = recordingDevice();
  const writes = [];
  const writeBuffer = device.queue.writeBuffer?.bind(device.queue);
  device.queue.writeBuffer = (buffer, offset, data, ...rest) => {
    writes.push({ label: buffer?.label, data });
    return writeBuffer?.(buffer, offset, data, ...rest);
  };
  const view = (label) => ({ kind: "textureView", label });
  const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const frameState = {
    context: {
      device,
      presentationFormat: "bgra8unorm",
      depthFormat: "depth24plus-stencil8",
      scenePipelineFormat: "bgra8unorm",
      _msaaSamples: 1,
      _scenePipelineFormatGeneration: 0,
      supportsComputeShaders: true,
      volumetricCloudFrameNumber: -10,
      performanceManager: {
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
        dispatchAtmosphereLUT: () => true,
        dispatchAtmosphereExtendedLUT: () => true,
      },
    },
    frameNumber: 100,
    mode: 3,
    passes: { render: true },
    sunDirectionWC: { x: 0.0, y: 0.6, z: 0.8 },
    camera: {
      positionWC: { x: 6378137.0 + 2500.0, y: 0.0, z: 0.0 },
      positionCartographic: { height: 2500.0 },
      frustum: { near: 1, far: 1e7, left: -1, right: 1, top: 1, bottom: -1 },
      viewMatrix: identity,
      inverseViewMatrix: identity,
      directionWC: { x: 0, y: 0, z: -1 },
      upWC: { x: 0, y: 1, z: 0 },
      rightWC: { x: 1, y: 0, z: 0 },
    },
    atmosphericConditions: undefined,
    ...frameStateOptions,
  };
  skyRenderer.updateWebGPUSkyAtmosphere(skyAtmosphere, frameState);
  const write = writes.find((w) => w.label === "SkyAtmosphere uniforms");
  assert.ok(write, "the sky shell wrote its uniforms");
  return write.data instanceof ArrayBuffer
    ? new Float32Array(write.data)
    : new Float32Array(
        write.data.buffer,
        write.data.byteOffset,
        write.data.byteLength / 4,
      );
}

test("the sky shell's depolarization word follows lutExtendedScattering", () => {
  const sky = new SkyAtmosphere();
  sky.rayleighDepolarization = 0.2;
  assert.equal(
    skyShellUniformsFor(sky)[107],
    0,
    "sky shell, lutExtendedScattering off: depolarization word is 0",
  );
  sky.lutExtendedScattering = true;
  assert.equal(skyShellUniformsFor(sky)[107], Math.fround(0.2));
});

const { default: Scene } = await load("Scene/Scene.js");
const { cloudLinearHdrActive } = await load(
  "Renderer/WebGPU/WebGPUCloudMarchFeatures.ts",
);
const { bundle } = await import("./lib/engine-stub-bundler.mjs");
const POST_FRUSTUM_CHAIN = resolve(
  engineSource,
  "Renderer/WebGPU/WebGPUSceneRendererPostFrustumChain.ts",
);

// The main line's frame tail for an HDR page with clouds and post-processing:
// the clouds march into the canvas format, the tone map runs on the scene
// colour, and the environmental effects composite after it.
const MAIN_HDR_CLOUD_TAIL = Object.freeze([
  "cloud march into the canvas format",
  "post-process from the scene colour",
  "environmental effects after the tone map",
]);

/** A real Scene's accessors over a bare frame state, as an HDR page. */
function hdrScene() {
  const scene = Object.create(Scene.prototype);
  scene._frameState = {};
  scene._hdr = true;
  Object.defineProperty(scene, "camera", {
    value: { frustum: { near: 1.0, far: 1.0e7, fov: 1.0 } },
  });
  return scene;
}

/**
 * Runs the real post-frustum chain for one HDR frame with clouds and returns
 * the order of the cloud march, the tone map and the environmental effects.
 */
async function hdrCloudTailFor(scene) {
  const source = fs
    .readFileSync(POST_FRUSTUM_CHAIN, "utf8")
    .replace(/\r\n/g, "\n");
  const chain = await bundle({
    path: POST_FRUSTUM_CHAIN,
    source,
    real: [],
    stubSources: {
      "../FeatureRendererKey.js":
        "export default { PROCEDURAL_CLOUDS: 'clouds' };",
      "./WebGPUCloudPreviewContinuity.js":
        "export function beginCloudPreviewFrame() {}\nexport function finishCloudPreviewFrame() {}",
      "./WebGPUSceneRendererEnsureResources.js":
        "export function ensurePostProcessSnapshotTexture() {}",
      "./WebGPUProceduralCloudRenderer.js": [
        "export function invalidateCloudFrameMask() {}",
        "export function reportCloudLifecycleError(context, message) { globalThis.__hdrTail.push('error: ' + message); }",
      ].join("\n"),
      "./WebGPUSceneRendererEnvironmentalEffects.js": [
        "export function resolveCloudFramePlan() { return { active: true, config: {}, captureRequested: false }; }",
        "export function beginResolvedCloudFrameAttempt() { return {}; }",
        "export function publishResolvedCloudFrameIbl() {}",
        "export function finishResolvedCloudFrameAttempt() { return null; }",
        "export function isPreparedCloudFrameOutcome(frame) { return frame?.preparation?.kind === 'prepared'; }",
        "export function resolveEnvironmentalFullscreenStages() { return { clouds: true }; }",
        "export function hasActiveEnvironmentalEffects() { return true; }",
        "export function executeEnvironmentalEffects() { globalThis.__hdrTail.push('environmental effects before the tone map'); return { colorView: 'hdr-environmental-view', colorTexture: null }; }",
      ].join("\n"),
    },
  });
  const tail = [];
  globalThis.__hdrTail = tail;
  const renderer = {
    prepareCloudFrameAndEncodeMask(...args) {
      tail.push(`cloud march into ${args[7] ?? "the canvas format"}`);
      return { kind: "prepared", plan: {}, maskView: "mask" };
    },
    completePreparedCloudMask() {},
    cancelPreparedCloudFrame() {},
  };
  const host = {
    _postProcess: { godRayEffect: undefined },
    _sceneFramebuffer: {
      colorTarget: { getColorTextureView: () => "scene-colour-view" },
      resolveCloudDepth: () => "cloud-depth-view",
    },
    _ppDebugLogged: true,
    _executeOverlayPass() {},
    _renderDepthPlane() {},
    _executeGBufferProducer() {},
    _runInvertClassificationComposite() {},
    _runVelocityPass() {},
    _executeBoundingVolumeDebugPass() {},
    _ensureSceneColorResolved() {},
    _runPostProcessing(config, sourceView) {
      tail.push(
        sourceView === undefined
          ? "post-process from the scene colour"
          : `post-process from the ${sourceView === "hdr-environmental-view" ? "HDR environmental colour" : sourceView}`,
      );
    },
    _executeEnvironmentalEffects() {
      tail.push("environmental effects after the tone map");
    },
  };
  const context = {
    device: {},
    _currentCommandEncoder: { copyTextureToTexture() {} },
    _sceneColorView: "scene-colour-view",
    _depthStencilView: "depth-view",
    _canvas: { width: 64, height: 32 },
    endCurrentRenderPass() {},
    getFeatureRendererReadiness: () => ({ kind: "ready", renderer }),
    _context: { getCurrentTexture: () => ({}) },
  };
  chain.executePostFrustumChain(
    host,
    context,
    { scene, usePostProcess: true, clearGlobeDepth: true },
    [],
  );
  delete globalThis.__hdrTail;
  return tail;
}

test("unifiedLinearHdr is declared off and an HDR page with clouds keeps the main line's frame tail", async () => {
  const bare = Object.create(Scene.prototype);
  bare._frameState = {};
  assert.equal(
    bare.unifiedLinearHdr,
    false,
    "Scene.unifiedLinearHdr defaults off for a page that sets nothing",
  );
  const scene = hdrScene();
  assert.deepEqual(
    await hdrCloudTailFor(scene),
    MAIN_HDR_CLOUD_TAIL,
    "unifiedLinearHdr off: the HDR cloud frame tail is the main line's",
  );
  scene.unifiedLinearHdr = true;
  assert.equal(scene._frameState.unifiedLinearHdr, true);
  assert.deepEqual(await hdrCloudTailFor(scene), [
    "cloud march into rgba16float",
    "environmental effects before the tone map",
    "post-process from the HDR environmental colour",
  ]);
});

test("unifiedLinearHdr is the one source of the clouds', the sky's and the haze's linear HDR", () => {
  assert.equal(
    cloudLinearHdrActive({}, "rgba16float"),
    false,
    "cloud march, unifiedLinearHdr off: tone-mapped radiance on an rgba16float target",
  );
  const bothOn = { unifiedLinearHdr: true, highDynamicRange: true };
  assert.equal(
    cloudLinearHdrActive(bothOn, "rgba16float"),
    true,
    "cloud march, unifiedLinearHdr and highDynamicRange on: linear radiance",
  );
  assert.equal(
    cloudLinearHdrActive({ unifiedLinearHdr: true }, "rgba16float"),
    false,
    "cloud march, unifiedLinearHdr without highDynamicRange: tone-mapped radiance",
  );
  assert.equal(cloudLinearHdrActive(bothOn, "bgra8unorm"), false);
  const sky = new SkyAtmosphere();
  assert.equal(
    skyShellUniformsFor(sky)[63],
    0,
    "sky shell, unifiedLinearHdr off: display-referred output",
  );
  assert.equal(
    skyShellUniformsFor(sky, bothOn)[63],
    1,
    "sky shell, unifiedLinearHdr and highDynamicRange on: linear output",
  );
  assert.equal(
    skyShellUniformsFor(sky, { unifiedLinearHdr: true })[63],
    0,
    "sky shell, unifiedLinearHdr without highDynamicRange: display-referred output",
  );
  assert.equal(
    hazeFrameDataFor(new SkyAtmosphere()).linearHdrOutput,
    false,
    "haze, unifiedLinearHdr off: display-referred output",
  );
  assert.equal(
    hazeFrameDataFor(new SkyAtmosphere(), bothOn).linearHdrOutput,
    true,
    "haze, unifiedLinearHdr and highDynamicRange on: linear output",
  );
  assert.equal(
    hazeFrameDataFor(new SkyAtmosphere(), { unifiedLinearHdr: true })
      .linearHdrOutput,
    false,
    "haze, unifiedLinearHdr without highDynamicRange: display-referred output",
  );
});

const cloudStartup = await import("./cloud-march-startup-test-support.mjs");
const { ShaderDefineExt2 } = await load(
  "Renderer/WebGPU/WebGPUShaderDefines.ts",
);
let cloudStartupEngine;

/**
 * Runs the real cloud renderer for two frames on an rgba16float target, the
 * noise bake settling between them so the second frame selects the steady
 * march, and returns the linear-HDR state after each frame and how many march
 * variants it asked the pipeline cache for with CLOUD_LINEAR_HDR.
 */
async function realCloudMarchOnFloatTarget(frameStateOptions) {
  cloudStartupEngine ??= await cloudStartup.loadStartupEngine();
  const fixture = cloudStartup.makeStartupFixture(cloudStartupEngine);
  fixture.context._canvasFormat = "rgba16float";
  Object.assign(fixture.frameState, frameStateOptions);
  fixture.run();
  await cloudStartup.flushPromises();
  const firstFrame = fixture.cache.linearHdrActive === true;
  await fixture.settleNoise();
  await fixture.settleMarch();
  fixture.run();
  await cloudStartup.flushPromises();
  return {
    reachedSteadySelection: fixture.cache.executeSerial === 1,
    linearHdr: [
      firstFrame,
      fixture.cache.linearHdrActive === true,
      fixture.marchRequests.filter(
        (request) =>
          (request.descriptor.definesExt2 &
            ShaderDefineExt2.CLOUD_LINEAR_HDR) !==
          0,
      ).length,
    ],
  };
}

test("the real cloud prepare path selects the linear-HDR march only with unifiedLinearHdr and highDynamicRange", async () => {
  const unset = await realCloudMarchOnFloatTarget({});
  assert.equal(unset.reachedSteadySelection, true);
  assert.deepEqual(
    unset.linearHdr,
    [false, false, 0],
    "real cloud prepare, unifiedLinearHdr unset on an rgba16float target: no linear-HDR march",
  );
  const flagAlone = await realCloudMarchOnFloatTarget({
    unifiedLinearHdr: true,
    highDynamicRange: false,
  });
  assert.deepEqual(
    flagAlone.linearHdr,
    [false, false, 0],
    "real cloud prepare, unifiedLinearHdr without highDynamicRange: no linear-HDR march",
  );
  const both = await realCloudMarchOnFloatTarget({
    unifiedLinearHdr: true,
    highDynamicRange: true,
  });
  assert.equal(both.reachedSteadySelection, true);
  assert.deepEqual(
    both.linearHdr,
    [true, true, 1],
    "real cloud prepare, unifiedLinearHdr and highDynamicRange on: the linear-HDR march",
  );
});

const { default: Matrix3 } = await load("Core/Matrix3.js");
const { default: SceneMode } = await load("Scene/SceneMode.js");

/** Runs the WebGL sky update and returns its third analytic opt-in uniform. */
function webglSkyOptIn2For(skyAtmosphere) {
  const frameState = {
    mode: SceneMode.SCENE3D,
    passes: { render: true },
    context: {
      getFeatureRenderer: () => undefined,
      uniformState: { inverseViewRotation: Matrix3.IDENTITY },
    },
  };
  try {
    skyAtmosphere.update(frameState, undefined);
  } catch {
    // The draw command past the uniforms needs a real WebGL context.
  }
  return skyAtmosphere._analyticOptIn2;
}

test("the WebGL sky applies rayleighDepolarization only with lutExtendedScattering", () => {
  const sky = new SkyAtmosphere();
  sky.rayleighDepolarization = 0.2;
  assert.equal(
    webglSkyOptIn2For(sky).z,
    0,
    "WebGL sky, lutExtendedScattering off: no depolarization",
  );
  sky.lutExtendedScattering = true;
  assert.equal(webglSkyOptIn2For(sky).z, 0.2);
});

test("pre-tonemap AerialPerspective reads linearSampler/_sampler instead of nonexistent _linearSampler", () => {
  const postChainSrc = fs.readFileSync(
    resolve(
      engineSource,
      "Renderer/WebGPU/WebGPUSceneRendererPostFrustumChain.ts",
    ),
    "utf8",
  );
  const ppSrc = fs.readFileSync(
    resolve(engineSource, "Renderer/WebGPU/WebGPUPostProcessPipeline.ts"),
    "utf8",
  );
  // The chain reads the pipeline's sampler through `linearSampler` or the
  // `_sampler` field that getter returns; both are the same object.
  const checkChain = (text) => {
    assert.equal(
      text.includes("?._linearSampler"),
      false,
      "WebGPUSceneRendererPostFrustumChain must not read nonexistent _linearSampler",
    );
    assert.match(
      text,
      /const ppSampler = host\._postProcess\?\.(?:linearSampler|_sampler);/,
      "pre-tonemap AerialPerspective must resolve linearSampler from WebGPUPostProcessPipeline",
    );
  };
  checkChain(postChainSrc);
  assert.match(
    ppSrc.replace(/\r\n/g, "\n"),
    /get linearSampler\(\): GPUSampler \| null \{\n\s*return this\._sampler;/,
    "WebGPUPostProcessPipeline must expose linearSampler returning _sampler",
  );
  // The defect this pins: reading a field the pipeline does not have.
  const anchor = postChainSrc.includes("host._postProcess?.linearSampler;")
    ? "host._postProcess?.linearSampler;"
    : "host._postProcess?._sampler;";
  assert.equal(postChainSrc.split(anchor).length - 1, 1);
  assert.throws(
    () =>
      checkChain(
        postChainSrc.replace(anchor, "host._postProcess?._linearSampler;"),
      ),
    assert.AssertionError,
  );
});
