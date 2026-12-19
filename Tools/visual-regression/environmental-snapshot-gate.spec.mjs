// @purpose Pins which full-screen environmental stages run when this frame's post-processed snapshot was and was not copied, including the non-cloud stages the C13-46 narrowing reaches.
// @status ACTIVE

// F16. The C13-46 cloud-lifecycle relocation narrowed
// `executeEnvironmentalEffects` from
//
//   snapshotView = context._postProcessSnapshotView ?? undefined
//
// — a context field that survives from frame to frame and is set when the
// snapshot texture is *allocated* — to
//
//   snapshotView = cloudFrame.displaySnapshotView ?? undefined
//
// — a per-frame value the post-frustum chain populates only after it has
// actually encoded `copyTextureToTexture` from this frame's post-processed
// canvas into that texture.
//
// The narrowing is deliberate and it is *not* cloud-scoped: every full-screen
// environmental stage hangs off the same `composition`, so NPR outlines,
// contact shadows, SSR and volumetric fog are narrowed with it. Astra's
// mask-order spec asserts the cloud half ("copy failure must not feed raw or
// historical color to the late pass"); the non-cloud half was unasserted,
// which is the sign-off this file exists to make checkable.
//
// What is asserted here is the observable stage behaviour, not the shape of
// the expression: which feature renderers the chain asks to execute, and which
// texture identity they are handed. The last test is the inertness control —
// it restores the pre-change fallback and requires the narrowing assertion to
// go red, so the guard cannot pass because the branch is dead.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import FeatureRendererKey from "../../packages/engine/Source/Renderer/FeatureRendererKey.js";
import { bundle } from "./lib/engine-stub-bundler.mjs";
import { enableEngineTsResolution } from "./lib/engine-ts-resolver.mjs";

const webgpuDirectory = fileURLToPath(
  new URL("../../packages/engine/Source/Renderer/WebGPU/", import.meta.url),
);
const entryPath = path.join(
  webgpuDirectory,
  "WebGPUSceneRendererEnvironmentalEffects.ts",
);

// Bounded fakes. The compositor's real body allocates a ping texture on a
// GPUDevice, which this spec has no use for: what matters is that a
// composition exists (or does not) and which view each stage is handed. The
// cloud-renderer stub keeps IBL publication and error reporting observable
// without pulling the 5,500-line renderer into the bundle.
const COMPOSITOR_STUB = `
export function beginEnvironmentalEffectsComposition(context, snapshotView) {
  return {
    snapshotView,
    pingView: "ping-view",
    sourceView: snapshotView,
    targetView: "ping-view",
    wrote: false,
  };
}
export function commitEnvironmentalFullscreenStage(state, recorded) {
  if (!recorded) {
    return;
  }
  state.sourceView = state.targetView;
  state.targetView =
    state.sourceView === state.snapshotView ? state.pingView : state.snapshotView;
  state.wrote = true;
}
export function commitEnvironmentalInPlaceStage(state, recorded) {
  state.wrote = state.wrote || recorded;
}
export function presentEnvironmentalEffectsComposition() {
  return true;
}
export function selectEnvironmentalWeatherRoute() {
  return "present-then-canvas";
}
// The pre-tonemap HDR composition runs only when the post-frustum chain passes
// preTonemapHdr, which needs scene.unifiedLinearHdr; no harness here sets it,
// so reaching either entry point is a failure.
export function beginPreTonemapHdrEnvironmentalComposition() {
  throw new Error("pre-tonemap HDR composition reached with unifiedLinearHdr off");
}
export function resolvePreTonemapHdrCompositionResult() {
  throw new Error("pre-tonemap HDR composition reached with unifiedLinearHdr off");
}
`;

const CLOUD_RENDERER_STUB = `
export function beginCloudFrameAttempt() {
  return null;
}
export function finishNegativeCloudFrameAttempt() {
  return null;
}
export const iblPublications = [];
export function publishCloudIblCoverage(context, config) {
  iblPublications.push(config);
}
export const reportedErrors = [];
export function reportCloudLifecycleError(context, message, error) {
  reportedErrors.push({ contextId: context?.id, message, error });
}
`;

async function loadEnvironmentalEffects(mutate, label) {
  const source = readFileSync(entryPath, "utf8").replaceAll("\r\n", "\n");
  return bundle({
    path: entryPath,
    source:
      source +
      '\nexport {shouldExecuteWebGPUSceneFrame} from "./WebGPUSceneRendererEnvironmentDemand.js";\n',
    real: [
      "FeatureRendererKey",
      "AtmosphericEffects",
      "AtmosphereDerivedLighting",
      "WebGPUSceneRendererEnvironmentDemand",
      // The demand reads whether a globe cloud frame was recorded; with none
      // recorded it adds no demand.
      "WebGPUSceneRendererGlobePreparation",
    ],
    stubSources: {
      "./WebGPUEnvironmentalEffectsCompositor.js": COMPOSITOR_STUB,
      "./WebGPUProceduralCloudRenderer.js": CLOUD_RENDERER_STUB,
    },
    mutate,
    label,
  });
}

/** Texture identities the chain could hand a stage. Only one is legitimate. */
const SNAPSHOT_VIEW = "post-process-snapshot-view";
const RAW_SCENE_VIEW = "raw-hdr-scene-color-view";
const CANVAS_VIEW = "canvas-view";
const DEPTH_VIEW = "depth-stencil-view";

function makeHarness({ snapshotCopied }) {
  const executions = [];
  const renderers = new Map();
  const record = (name) => ({
    execute: (...args) => {
      executions.push({ name, sourceView: args[2] });
      return true;
    },
  });
  renderers.set(FeatureRendererKey.NPR_OUTLINES, record("npr-outlines"));
  renderers.set(FeatureRendererKey.CONTACT_SHADOWS, record("contact-shadows"));
  renderers.set(FeatureRendererKey.SCREEN_SPACE_REFLECTIONS, record("ssr"));
  renderers.set(FeatureRendererKey.VOLUMETRIC_FOG, {
    update: () => {},
    composite: (...args) => {
      executions.push({ name: "volumetric-fog", sourceView: args[2] });
      return true;
    },
  });
  renderers.set(FeatureRendererKey.WEATHER_PARTICLES, {
    update: () => {},
    render: (...args) => {
      executions.push({ name: "weather", sourceView: args[3] });
      return true;
    },
  });

  const context = {
    id: "ctx-f16-harness",
    _depthStencilView: DEPTH_VIEW,
    _sceneColorView: RAW_SCENE_VIEW,
    currentTextureView: CANVAS_VIEW,
    _postProcessSnapshotView: SNAPSHOT_VIEW,
    currentRenderPassEncoder: null,
    presentationFormat: "bgra8unorm",
    depthFormat: "depth24plus-stencil8",
    consumeVolumetricCloudRequest: () => undefined,
    getFeatureRenderer: (key) => renderers.get(key) ?? null,
    endCurrentRenderPass: () => {},
    resumeDefaultRenderPass: () => "canvas-pass",
    log: () => {},
  };

  const scene = {
    // Every non-cloud full-screen stage is on, so a frame that runs none of
    // them is the narrowing and not a scene that simply asked for nothing.
    _enableSSR: true,
    _enableNPROutlines: true,
    _enableContactShadows: true,
    _enableWeather: true,
    _enableHeatShimmer: false,
    globe: { defaultCloudCollection: undefined },
    _view: {
      gBufferFramebuffer: { normalRoughnessTexture: "normal-roughness-view" },
    },
    _frameState: {
      frameNumber: 7,
      atmosphericConditions: { volumetricFog: { enabled: true } },
    },
  };

  const cloudFrame = Object.freeze({
    plan: Object.freeze({
      frameNumber: 7,
      request: null,
      config: undefined,
      active: false,
      captureRequested: false,
    }),
    renderer: null,
    preparation: null,
    negativeReason: "inactive",
    displaySnapshotView: snapshotCopied ? SNAPSHOT_VIEW : null,
  });

  return { config: { scene, context }, cloudFrame, executions };
}

function namesOf(executions) {
  return executions.map((entry) => entry.name);
}

async function checkScheduledSnapshotCopies(mutate) {
  const chainPath = path.join(
    webgpuDirectory,
    "WebGPUSceneRendererPostFrustumChain.ts",
  );
  const source = readFileSync(chainPath, "utf8");
  const { executePostFrustumChain, executeEnvironmentalEffects } = await bundle(
    {
      path: chainPath,
      mutate,
      label: "weather-only snapshot",
      source:
        source +
        '\nexport {executeEnvironmentalEffects} from "./WebGPUSceneRendererEnvironmentalEffects.js";\n',
      real: [
        "FeatureRendererKey",
        "WebGPUSceneRendererEnvironmentalEffects",
        "AtmosphericEffects",
        "AtmosphereDerivedLighting",
        "WebGPUSceneRendererEnvironmentDemand",
      ],
      stubSources: {
        "./WebGPUEnvironmentalEffectsCompositor.js": COMPOSITOR_STUB,
        "./WebGPUProceduralCloudRenderer.js":
          CLOUD_RENDERER_STUB +
          "\nexport function invalidateCloudFrameMask() {}",
      },
    },
  );
  const cases = [
    { name: "disabled" },
    { name: "weather only", weather: true, stages: ["weather"] },
    {
      name: "post-process effects missing normals",
      outlines: true,
      contact: true,
    },
    { name: "cold SSR", ssr: true, cold: true },
    { name: "managed cloud with cold renderer", clouds: true },
    {
      name: "cloud preparation invalidated by post-processing",
      clouds: true,
      invalidate: true,
    },
    {
      name: "ready cloud",
      clouds: true,
      ready: true,
      copy: true,
      stages: ["clouds"],
    },
    {
      name: "ready SSR without a normal buffer",
      ssr: true,
      copy: true,
      stages: ["ssr"],
    },
    {
      name: "two normal consumers share one copy",
      outlines: true,
      contact: true,
      normals: true,
      copy: true,
      stages: ["npr-outlines", "contact-shadows"],
    },
    {
      name: "weather alone while fog loads",
      weather: true,
      fog: true,
      cold: true,
      stages: ["weather"],
    },
    {
      name: "fog reads weather composition",
      fog: true,
      weather: true,
      copy: true,
      stages: ["weather", "volumetric-fog"],
    },
    {
      name: "failed copy leaves weather drawable",
      ssr: true,
      weather: true,
      copy: true,
      fail: true,
      stages: ["weather"],
    },
  ];
  for (const item of cases) {
    const { config, executions } = makeHarness({ snapshotCopied: false });
    const { scene, context } = config;
    const noop = () => {};
    Object.assign(scene, {
      _enableWeather: !!item.weather,
      _enableSSR: !!item.ssr,
      _enableNPROutlines: !!item.outlines,
      _enableContactShadows: !!item.contact,
    });
    scene._view.gBufferFramebuffer.normalRoughnessTexture = item.normals
      ? "normals"
      : null;
    scene._frameState.atmosphericConditions.volumetricFog.enabled = !!item.fog;
    if (item.clouds) {
      scene.globe.defaultCloudCollection = {
        renderMode: 1,
        volumetric: { enabled: true },
        _resolveVolumetricConfig: () => ({ enabled: true }),
      };
    }
    let copies = 0;
    let valid = !!(item.ready || item.invalidate);
    const preparationPlan = {};
    Object.assign(context, {
      device: {},
      _currentCommandEncoder: {
        copyTextureToTexture(source, destination, size) {
          assert.equal(source.texture, "canvas");
          assert.equal(destination.texture, "snapshot-texture");
          assert.deepEqual(size, {
            width: 320,
            height: 180,
            depthOrArrayLayers: 1,
          });
          copies++;
          if (item.fail) {
            throw new Error("copy failed");
          }
        },
      },
      _postProcessSnapshotTexture: "snapshot-texture",
      _postProcessSnapshotWidth: 320,
      _postProcessSnapshotHeight: 180,
      _context: { getCurrentTexture: () => "canvas" },
      getFeatureRendererReadiness: () =>
        valid
          ? {
              kind: "ready",
              renderer: {
                prepareCloudFrameAndEncodeMask: () => ({
                  kind: "prepared",
                  plan: preparationPlan,
                }),
                isPreparedCloudFrame: () => valid,
                executePreparedCloudFrame: (_context, _frame, view) => {
                  executions.push({ name: "clouds", sourceView: view });
                  return true;
                },
              },
            }
          : { kind: "loading" },
    });
    if (item.cold) {
      const lookup = context.getFeatureRenderer;
      context.getFeatureRenderer = (key) =>
        key === FeatureRendererKey.WEATHER_PARTICLES ? lookup(key) : undefined;
    }
    const host = {
      _executeOverlayPass: noop,
      _renderDepthPlane: noop,
      _executeGBufferProducer: noop,
      _runInvertClassificationComposite: noop,
      _runVelocityPass: noop,
      _executeBoundingVolumeDebugPass: noop,
      _ensureSceneColorResolved: noop,
      _runPostProcessing() {
        if (item.invalidate) {
          valid = false;
        }
      },
      _ppDebugLogged: true,
      _executeEnvironmentalEffects: executeEnvironmentalEffects,
    };
    executePostFrustumChain(host, context, config, []);
    assert.equal(copies, Number(!!item.copy), item.name);
    assert.deepEqual(namesOf(executions), item.stages ?? [], item.name);
    if (item.copy && !item.fail) {
      const firstReader = executions.find((e) => e.name !== "weather");
      assert.equal(firstReader?.sourceView, SNAPSHOT_VIEW, item.name);
    }
  }
}

test("the frame scheduler copies display color only when an eligible full-screen stage can read it", () =>
  checkScheduledSnapshotCopies());

test("copying color for particle-only frames fails the scheduler check", async () => {
  await assert.rejects(
    () =>
      checkScheduledSnapshotCopies((source) =>
        source.replace(
          "      fullscreenStages &&",
          "      (fullscreenStages || config.scene._enableWeather) &&",
        ),
      ),
    (error) =>
      error.code === "ERR_ASSERTION" && error.message.includes("weather only"),
  );
});

test("with this frame's snapshot copied, every enabled full-screen stage runs off it", async () => {
  const { executeEnvironmentalEffects } = await loadEnvironmentalEffects();
  const harness = makeHarness({ snapshotCopied: true });
  executeEnvironmentalEffects(harness.config, harness.cloudFrame);

  assert.deepEqual(namesOf(harness.executions), [
    "npr-outlines",
    "contact-shadows",
    "ssr",
    "weather",
    "volumetric-fog",
  ]);
  assert.equal(
    harness.executions[0].sourceView,
    SNAPSHOT_VIEW,
    "the first full-screen stage must sample this frame's post-processed snapshot",
  );
  for (const entry of harness.executions) {
    assert.notEqual(
      entry.sourceView,
      RAW_SCENE_VIEW,
      `${entry.name} must never sample raw HDR scene color`,
    );
  }
});

test("with no snapshot copied this frame, no full-screen stage runs and none reads raw or canvas color", async () => {
  const { executeEnvironmentalEffects } = await loadEnvironmentalEffects();
  const harness = makeHarness({ snapshotCopied: false });
  executeEnvironmentalEffects(harness.config, harness.cloudFrame);

  // The narrowing, stated for the non-cloud stages by name. Skipping is the
  // defensible outcome: the alternative each of these would otherwise get is
  // the previous frame's snapshot contents or a colour-space-mismatched raw
  // HDR read, both of which are wrong output rather than absent output.
  for (const skipped of [
    "npr-outlines",
    "contact-shadows",
    "ssr",
    "volumetric-fog",
  ]) {
    assert.ok(
      !namesOf(harness.executions).includes(skipped),
      `${skipped} must not run without this frame's snapshot`,
    );
  }
  for (const entry of harness.executions) {
    assert.ok(
      entry.sourceView !== RAW_SCENE_VIEW && entry.sourceView !== SNAPSHOT_VIEW,
      `${entry.name} must not be handed a scene-colour source this frame`,
    );
  }
});

test("weather geometry still runs without a snapshot, because it samples no scene colour", async () => {
  // The narrowing must not become "the environmental chain does nothing". A
  // stage that does not sample the snapshot has no reason to be suppressed by
  // its absence, and weather is the stage that proves the chain still ran.
  const { executeEnvironmentalEffects } = await loadEnvironmentalEffects();
  const harness = makeHarness({ snapshotCopied: false });
  executeEnvironmentalEffects(harness.config, harness.cloudFrame);
  assert.deepEqual(namesOf(harness.executions), ["weather"]);
});

test("particle update and draw share the active view and its resident surface height", async () => {
  const { executeEnvironmentalEffects } = await loadEnvironmentalEffects();
  const { config, cloudFrame } = makeHarness({ snapshotCopied: false });
  const { scene, context } = config;
  const heights = [375, Number.NaN, undefined];
  const observed = [];
  scene.globe.getHeight = (position) => {
    assert.equal(position, scene._frameState.camera.positionCartographic);
    return heights.shift();
  };
  let updating;
  context.getFeatureRenderer = (key) =>
    key === FeatureRendererKey.WEATHER_PARTICLES
      ? {
          update(_context, _frame, options) {
            updating = options;
          },
          render(_context, _frame, options) {
            assert.equal(options, updating);
            assert.equal(options.view, scene._view);
            observed.push(options.groundAltitude);
            return true;
          },
        }
      : undefined;
  for (const longitude of [-1, 0, 1]) {
    scene._view = {};
    scene._frameState.camera = {
      positionCartographic: { longitude, latitude: 0, height: 2000 },
    };
    executeEnvironmentalEffects(config, cloudFrame);
  }
  assert.deepEqual(observed, [375, 0, 0]);
  assert.equal(heights.length, 0);
});

test("particle dispatch samples the active camera on command-empty weather frames", async () => {
  const { executeEnvironmentalEffects, shouldExecuteWebGPUSceneFrame } =
    await loadEnvironmentalEffects();
  const { config, cloudFrame, executions } = makeHarness({
    snapshotCopied: false,
  });
  const { scene, context } = config;
  Object.assign(scene, {
    _enableWeather: false,
    _enableSSR: false,
    _enableNPROutlines: false,
    _enableContactShadows: false,
  });
  scene._frameState.atmosphericConditions.volumetricFog.enabled = false;
  const samples = [];
  scene.globe.defaultCloudCollection = {
    volumetric: {
      weatherProvider: {
        getPresentWeatherAt(longitude, latitude) {
          samples.push([longitude, latitude]);
          return { ww: longitude < 0 ? 65 : 0, visibilityKm: 2 };
        },
      },
    },
  };
  const precipitation = { dataDriven: false };
  scene.globe.atmosphericConditions = { effects: { precipitation } };
  const wet = { longitude: -1, latitude: 0.4, height: 100 };
  const clear = { longitude: 1, latitude: -0.6, height: 200 };
  const orbit = { ...wet, height: 750000 };
  scene.camera = { positionCartographic: clear };
  scene._frameState.camera = { positionCartographic: wet };
  assert.equal(shouldExecuteWebGPUSceneFrame(0, scene, context), false);
  precipitation.dataDriven = true;
  assert.equal(shouldExecuteWebGPUSceneFrame(0, scene, context), true);
  assert.equal(
    samples.length,
    0,
    "checking frame eligibility must not sample the provider",
  );
  const wetView = {};
  for (const position of [wet, clear, orbit]) {
    scene._view = position === wet ? wetView : {};
    scene._frameState.camera.positionCartographic = position;
    executeEnvironmentalEffects(config, cloudFrame);
  }
  assert.deepEqual(namesOf(executions), ["weather"]);
  assert.deepEqual(samples, [
    [wet.longitude, wet.latitude],
    [clear.longitude, clear.latitude],
  ]);
  assert.equal(scene._enableWeather, false);
  precipitation.dataDriven = false;
  assert.equal(shouldExecuteWebGPUSceneFrame(0, scene, context), false);
  scene._view = wetView;
  assert.equal(shouldExecuteWebGPUSceneFrame(0, scene, {}), false);
  assert.equal(shouldExecuteWebGPUSceneFrame(0, scene, context), true);
  const suspended = [];
  context.getFeatureRendererStatus = (key) => {
    assert.equal(key, FeatureRendererKey.WEATHER_PARTICLES);
    return {
      kind: "ready",
      renderer: { suspendView: (view) => suspended.push(view) },
    };
  };
  executeEnvironmentalEffects(config, cloudFrame);
  assert.deepEqual(suspended, [wetView]);
  assert.equal(shouldExecuteWebGPUSceneFrame(0, scene, context), false);
});

test("particle update, draw and dry suspension share each fallback owner", async () => {
  const { executeEnvironmentalEffects, shouldExecuteWebGPUSceneFrame } =
    await loadEnvironmentalEffects();
  const { config, cloudFrame } = makeHarness({ snapshotCopied: false });
  const { context, scene } = config;
  Object.assign(scene, {
    _view: undefined,
    _enableSSR: false,
    _enableNPROutlines: false,
    _enableContactShadows: false,
  });
  scene._frameState.atmosphericConditions.volumetricFog.enabled = false;
  const draws = [],
    suspended = [];
  let updated;
  const weather = {
    update(_ctx, _frame, options) {
      updated = options.view;
    },
    render(_ctx, _frame, options) {
      assert.equal(options.view, updated);
      draws.push(options.view);
      return true;
    },
    suspendView(view) {
      suspended.push(view);
    },
  };
  context.getFeatureRenderer = (key) =>
    key === FeatureRendererKey.WEATHER_PARTICLES ? weather : undefined;
  context.getFeatureRendererStatus = () => ({
    kind: "ready",
    renderer: weather,
  });
  const cameras = [{}, {}, undefined];
  for (const camera of cameras) {
    scene._frameState.camera = camera;
    executeEnvironmentalEffects(config, cloudFrame);
    assert.equal(draws.at(-1), camera ?? context);
  }
  scene._enableWeather = false;
  for (const camera of cameras) {
    scene._frameState.camera = camera;
    assert.equal(shouldExecuteWebGPUSceneFrame(0, scene, context), true);
    executeEnvironmentalEffects(config, cloudFrame);
    assert.equal(suspended.at(-1), camera ?? context);
    assert.equal(shouldExecuteWebGPUSceneFrame(0, scene, context), false);
  }
  assert.deepEqual(draws, suspended);
  assert.equal(draws.length, 3);
});

test("a weather-only scene wakes once per dated publication and shares it across views", async (t) => {
  enableEngineTsResolution();
  const [
    { WeatherProvider },
    { default: CloudCollection },
    { default: JulianDate },
    { callAfterRenderFunctions },
  ] = await Promise.all([
    import("../../packages/engine/Source/Scene/Weather/WeatherProvider.ts"),
    import("../../packages/engine/Source/Scene/CloudCollection.js"),
    import("../../packages/core/Source/JulianDate.js"),
    import("../../packages/engine/Source/Scene/SceneUtilities.js"),
  ]);
  const { executeEnvironmentalEffects } = await loadEnvironmentalEffects();
  const { config, cloudFrame } = makeHarness({ snapshotCopied: false });
  const { scene, context } = config;
  const requests = [];
  const provider = new WeatherProvider({
    fetchField({ time }) {
      return new Promise((resolve) =>
        requests.push({
          time: time.toISOString(),
          finish(ww) {
            resolve({
              validTime: time.toISOString(),
              registration: "cell",
              gridWidth: 2,
              gridHeight: 2,
              bounds: { west: 0, east: 1, south: 0, north: 1 },
              ww: new Float32Array(4).fill(ww),
              coverage: new Float32Array(4).fill(0.5),
            });
          },
        }),
      );
    },
  });
  t.after(() => provider.setSource(null));
  provider.setQuantizeHours(0);
  provider.setTimeMode("scene");
  const deck = new CloudCollection();
  deck.show = false;
  deck.volumetric.weatherProvider = provider;
  scene.globe.defaultCloudCollection = deck;
  const precipitation = { dataDriven: false };
  const frame = scene._frameState;
  scene.globe.atmosphericConditions = frame.atmosphericConditions = {
    _globe: scene.globe,
    effects: { precipitation },
  };
  Object.assign(scene, {
    weatherType: 2,
    weatherIntensity: 0.29,
    requestRenderMode: true,
    _enableWeather: false,
  });
  let repaints = 0;
  scene.requestRender = () => repaints++;
  frame.afterRender = [];
  frame.context = context;
  frame.camera = {
    positionCartographic: { longitude: 0.5, latitude: 0.2, height: 140 },
  };
  const setHour = (hour) => {
    frame.time = JulianDate.fromIso8601(`2025-04-02T${hour}:00:00Z`);
  };
  setHour(12);
  const draws = [];
  const particleRenderer = {
    update() {},
    render(_context, _frame, p) {
      draws.push([p.type, p.intensity]);
      return true;
    },
  };
  context.getFeatureRenderer = (key) =>
    key === FeatureRendererKey.WEATHER_PARTICLES ? particleRenderer : undefined;
  const views = [{}, {}];
  const visit = (view) => {
    scene._view = view;
    deck._updateWeather(frame);
    executeEnvironmentalEffects(config, cloudFrame);
  };
  const finish = async (index, ww) => {
    assert.equal(requests.length, index + 1);
    const publication = new Promise((resolve) => {
      const remove = provider.changed.addEventListener(() => {
        remove();
        resolve();
      });
    });
    requests[index].finish(ww);
    await publication;
    assert.equal(frame.afterRender.length, 1);
    callAfterRenderFunctions(scene);
  };
  visit(views[0]);
  assert.equal(requests.length, 0);
  assert.equal(provider.changed.numberOfListeners, 0);
  assert.deepEqual(draws, []);
  scene._enableWeather = true;
  visit(views[0]);
  assert.deepEqual(draws.at(-1), ["fog", 0.29]);
  assert.equal(requests.length, 0);
  assert.equal(provider.changed.numberOfListeners, 0);
  precipitation.dataDriven = true;
  visit(views[0]);
  visit(views[1]);
  assert.equal(provider.changed.numberOfListeners, 1);
  assert.equal(requests[0].time, "2025-04-02T12:00:00.000Z");
  await finish(0, 96);
  assert.equal(repaints, 1);
  visit(views[1]);
  assert.equal(draws.at(-1)[0], "hail");
  setHour(13);
  visit(views[0]);
  visit(views[1]);
  assert.deepEqual(
    draws.at(-1),
    ["fog", 0.29],
    "pending UTC must restore manual settings",
  );
  assert.equal(requests[1].time, "2025-04-02T13:00:00.000Z");
  await finish(1, 73);
  assert.equal(repaints, 2);
  visit(views[0]);
  assert.equal(draws.at(-1)[0], "snow");
  assert.equal(requests.length, 2);
  assert.equal(deck.volumetric.enabled, false);
  precipitation.dataDriven = false;
  visit(views[0]);
  assert.deepEqual(draws.at(-1), ["fog", 0.29]);
  assert.equal(provider.changed.numberOfListeners, 0);
  precipitation.dataDriven = true;
  visit(views[0]);
  assert.equal(provider.changed.numberOfListeners, 1);
  deck.destroy();
  assert.equal(provider.changed.numberOfListeners, 0);
  callAfterRenderFunctions(scene);
  assert.equal(repaints, 2);
});

test("a failing precipitation provider leaves fog drawable", async () => {
  const { executeEnvironmentalEffects } = await loadEnvironmentalEffects();
  const { config, cloudFrame, executions } = makeHarness({
    snapshotCopied: true,
  });
  config.scene.globe.atmosphericConditions = {
    effects: { precipitation: { dataDriven: true } },
  };
  config.scene.globe.defaultCloudCollection = {
    volumetric: {
      weatherProvider: {
        getPresentWeatherAt() {
          throw new Error("invalid weather");
        },
      },
    },
  };
  config.scene._frameState.camera = {
    positionCartographic: { longitude: 0, latitude: 0, height: 0 },
  };
  const warnings = [];
  config.context.log = (_level, message) => warnings.push(message);
  executeEnvironmentalEffects(config, cloudFrame);
  assert.deepEqual(namesOf(executions), [
    "npr-outlines",
    "contact-shadows",
    "ssr",
    "volumetric-fog",
  ]);
  assert.deepEqual(warnings, ["Weather update failed: invalid weather"]);
});

test("the narrowing is live: restoring the pre-change fallback puts the stages back", async () => {
  // Inertness control. The mutation makes the narrowing unreachable by
  // restoring exactly the expression C13-46 replaced, so the value can never
  // be absent when a scene-colour view exists. If the guard above still passed
  // under this mutation it would be asserting nothing.
  const { executeEnvironmentalEffects } = await loadEnvironmentalEffects(
    (source) =>
      source.replace(
        "const snapshotView = cloudFrame.displaySnapshotView ?? undefined;",
        "const snapshotView =\n    cloudFrame.displaySnapshotView ??\n    context._sceneColorView ??\n    context.currentTextureView;",
      ),
    "restore the pre-C13-46 snapshot fallback",
  );
  const harness = makeHarness({ snapshotCopied: false });
  executeEnvironmentalEffects(harness.config, harness.cloudFrame);
  assert.deepEqual(
    namesOf(harness.executions),
    ["npr-outlines", "contact-shadows", "ssr", "weather", "volumetric-fog"],
    "the mutant must run the very stages the narrowing suppresses",
  );
  assert.equal(
    harness.executions[0].sourceView,
    RAW_SCENE_VIEW,
    "and must hand them the raw HDR read the narrowing exists to prevent",
  );
});

test("the environmental stage no longer consumes the cloud request", async () => {
  // `resolveCloudFramePlan` consumes the published request once, upstream in
  // the post-frustum chain. A second consumption here would clear a request
  // the chain had already acted on and desynchronise the IBL coverage
  // publication from the deck that is actually rendering.
  const { executeEnvironmentalEffects } = await loadEnvironmentalEffects();
  const harness = makeHarness({ snapshotCopied: true });
  let consumed = 0;
  harness.config.context.consumeVolumetricCloudRequest = () => {
    consumed += 1;
    return undefined;
  };
  executeEnvironmentalEffects(harness.config, harness.cloudFrame);
  assert.equal(
    consumed,
    0,
    "the request is consumed once, by the post-frustum chain, not again here",
  );
});

test("half precision log depth can erase orbital cloud layers while f32 preserves them", () => {
  const near = 0.1,
    far = 1e10,
    layerDepth = 2500;
  const encode = (distance) =>
    Math.log2(distance - near + 1) / Math.log2(far - near + 1);
  const decode = (value) => 2 ** (value * Math.log2(far - near + 1)) - 1 + near;
  let erased = 0;
  for (let distance = 1e7; distance < 1.4e7; distance += 10000) {
    const depth = encode(distance);
    const half = Math.round(depth * 2048) / 2048;
    erased += decode(half) < distance - layerDepth;
    assert(Math.abs(decode(Math.fround(depth)) - distance) < 25);
  }
  assert(
    erased > 100,
    "half-depth orbital clipping must be reproduced by the regression",
  );
});

test("MSAA depth resolve caches independent f16 and f32 pipelines for each device", async () => {
  const depthPath = path.join(webgpuDirectory, "WebGPUDepthResolveMSAA.ts");
  const { getDepthResolvePipeline } = await bundle({
    path: depthPath,
    source: readFileSync(depthPath, "utf8"),
    real: [],
    stubSources: {
      "../../Shaders/WebGPU/PostProcess/DepthResolveMSAA.js":
        'export default "fixture";',
    },
  });
  const previous = globalThis.GPUShaderStage;
  globalThis.GPUShaderStage = { FRAGMENT: 2 };
  try {
    const formats = [];
    const device = {
      createShaderModule: () => ({}),
      createBindGroupLayout: () => ({}),
      createPipelineLayout: () => ({}),
      createRenderPipeline: (descriptor) => {
        formats.push(descriptor.fragment.targets[0].format);
        return {};
      },
    };
    const half = getDepthResolvePipeline(device),
      full = getDepthResolvePipeline(device, "r32float");
    assert.notEqual(half, full);
    assert.equal(getDepthResolvePipeline(device), half);
    assert.equal(getDepthResolvePipeline(device, "r32float"), full);
    assert.deepEqual(formats, ["r16float", "r32float"]);
  } finally {
    globalThis.GPUShaderStage = previous;
  }
});

test("cloud depth allocation is lazy, full precision and owned by target resize/destruction", async () => {
  const targetPath = path.join(webgpuDirectory, "WebGPURenderTarget.ts");
  const { WebGPURenderTarget } = await bundle({
    path: targetPath,
    source: readFileSync(targetPath, "utf8"),
    real: ["WebGPUDeviceInvalidationBus"],
    stubSources: {
      "./WebGPUDepthResolveMSAA.js":
        "export function dispatchDepthResolve(...args){globalThis.__cloudDepthResolveCalls.push(args);} export function dispatchReverseZToCloudLogDepth(...args){globalThis.__cloudDepthResolveCalls.push(args);}",
    },
  });
  const previousUsage = globalThis.GPUTextureUsage,
    previousCalls = globalThis.__cloudDepthResolveCalls;
  globalThis.GPUTextureUsage = {
    RENDER_ATTACHMENT: 1,
    TEXTURE_BINDING: 2,
    COPY_SRC: 4,
  };
  globalThis.__cloudDepthResolveCalls = [];
  try {
    const textures = [],
      device = {
        createTexture: (descriptor) => {
          const texture = {
            descriptor,
            destroyed: false,
            createView: (options) => ({ texture, options }),
            destroy: () => {
              texture.destroyed = true;
            },
          };
          textures.push(texture);
          return texture;
        },
      };
    const target = new WebGPURenderTarget(device, {
      name: "scene",
      width: 64,
      height: 32,
      sampleCount: 4,
      depthStencilFormat: "depth24plus-stencil8",
      depthSamplable: true,
    });
    assert.equal(
      textures.filter((t) => t.descriptor.format === "r32float").length,
      0,
    );
    const half = target.getDepthSampleableView(),
      precise = target.resolveCloudDepth({});
    assert.equal(precise.texture.descriptor.format, "r32float");
    assert.equal(target.getDepthSampleableView(), half);
    assert.equal(target.resolveCloudDepth({}), precise);
    assert.equal(
      textures.filter((t) => t.descriptor.format === "r32float").length,
      1,
    );
    assert.equal(globalThis.__cloudDepthResolveCalls.at(-1).at(-1), "r32float");
    target.resize(128, 64);
    assert.equal(precise.texture.destroyed, true);
    const resized = target.resolveCloudDepth({});
    assert.notEqual(resized, precise);
    assert.equal(resized.texture.descriptor.size.width, 128);
    target.destroy();
    assert.equal(resized.texture.destroyed, true);
    const single = new WebGPURenderTarget(device, {
      name: "single",
      width: 64,
      height: 32,
      sampleCount: 1,
      depthStencilFormat: "depth24plus-stencil8",
      depthSamplable: true,
    });
    assert.equal(single.resolveCloudDepth({}), single.getDepthSampleableView());
    single.destroy();
  } finally {
    globalThis.GPUTextureUsage = previousUsage;
    globalThis.__cloudDepthResolveCalls = previousCalls;
  }
});

test("cloud composition keeps the prepared precise depth while other effects retain scene depth", async () => {
  const { executeEnvironmentalEffects } = await loadEnvironmentalEffects();
  const harness = makeHarness({ snapshotCopied: true });
  let cloudDepth;
  const plan = { ...harness.cloudFrame.plan, active: true };
  const cloudFrame = {
    ...harness.cloudFrame,
    plan,
    depthView: "precise-cloud-depth",
    negativeReason: null,
    preparation: { kind: "prepared", plan, maskView: null },
    renderer: {
      isPreparedCloudFrame: () => true,
      executePreparedCloudFrame: (...args) => {
        cloudDepth = args[3];
        return true;
      },
    },
  };
  executeEnvironmentalEffects(harness.config, cloudFrame);
  assert.equal(cloudDepth, "precise-cloud-depth");
  assert.equal(harness.config.context._depthStencilView, DEPTH_VIEW);
});

test("cloud upscale validates with unfiltered full-precision scene depth", async () => {
  const { pathToFileURL } = await import("node:url");
  const nagaDirectory = path.resolve(
    webgpuDirectory,
    "../../../../../Tools/shader-pipeline/naga-wasm-tools",
  );
  const naga = await import(
    pathToFileURL(path.join(nagaDirectory, "naga_wasm_tools.js")).href
  );
  await naga.default({
    module_or_path: readFileSync(
      path.join(nagaDirectory, "naga_wasm_tools_bg.wasm"),
    ),
  });
  const shader = readFileSync(
    path.resolve(
      webgpuDirectory,
      "../../Shaders/WebGPU/Environment/CloudUpscale.wgsl",
    ),
    "utf8",
  );
  assert.doesNotMatch(shader, /textureSampleLevel\(sceneDepthTex/);
  assert.doesNotThrow(() => naga.validate_wgsl(shader));
});
