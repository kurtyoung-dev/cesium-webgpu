// @purpose Pins the order of the environmental stages: in pre-tonemap HDR frames the stages that shade the opaque surface (contact shadows, SSR) run first, the caller's aerial-perspective stage next, then the stages in the air or on the screen (clouds, outlines, weather, aurora, fog); frames composited after the tone map keep their order and never run the aerial-perspective stage.
// @status ACTIVE
//
// Aerial perspective is light scattered between the eye and the opaque
// surface, so what shades that surface must come before it and what lies in
// the air or on the screen must composite over it. The real
// `executeEnvironmentalEffects` runs here with fake feature renderers; the
// compositor stub keeps the real commit rule (a stage that recorded advances
// the composition to its target). A texture view is a name and its contents a
// string, and each stage wraps what it read, so the composition's result
// spells out the order. The last test makes the surface-first block
// unreachable and requires the order assertion to go red.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import FeatureRendererKey from "../../packages/engine/Source/Renderer/FeatureRendererKey.js";
import { bundle } from "./lib/engine-stub-bundler.mjs";

const entryPath = fileURLToPath(
  new URL(
    "../../packages/engine/Source/Renderer/WebGPU/WebGPUSceneRendererEnvironmentalEffects.ts",
    import.meta.url,
  ),
);

const HARNESS = "globalThis.__envOrderHarness";

const COMPOSITOR_STUB = `
const read = (view) => ${HARNESS}.contents.get(view) ?? view;
export function beginPreTonemapHdrEnvironmentalComposition(context, sourceView) {
  ${HARNESS}.contents.set("side-a", read(sourceView));
  return {
    snapshotView: "side-a",
    pingView: "ping",
    sourceView: "side-a",
    targetView: "ping",
    wrote: false,
    format: "rgba16float",
  };
}
export function beginEnvironmentalEffectsComposition(context, snapshotView) {
  return {
    snapshotView,
    pingView: "ping",
    sourceView: snapshotView,
    targetView: "ping",
    wrote: false,
  };
}
export function commitEnvironmentalFullscreenStage(state, recorded) {
  if (!recorded || !state.sourceView || !state.targetView) {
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
export function resolvePreTonemapHdrCompositionResult(context, state) {
  if (!state || !state.wrote || !state.sourceView) {
    return null;
  }
  return { colorView: state.sourceView, colorTexture: "texture" };
}
`;

const CLOUD_RENDERER_STUB = `
export function beginCloudFrameAttempt() {
  return null;
}
export function finishNegativeCloudFrameAttempt() {
  return null;
}
export function publishCloudIblCoverage() {}
export function reportCloudLifecycleError(context, message, error) {
  ${HARNESS}.errors.push(message + ": " + (error && error.message));
}
`;

function loadEnvironmentalEffects(mutate, label) {
  const source = readFileSync(entryPath, "utf8").replaceAll("\r\n", "\n");
  return bundle({
    path: entryPath,
    source,
    real: [
      "FeatureRendererKey",
      "AtmosphericEffects",
      "AtmosphereDerivedLighting",
      "WebGPUSceneRendererEnvironmentDemand",
    ],
    stubSources: {
      "./WebGPUEnvironmentalEffectsCompositor.js": COMPOSITOR_STUB,
      "./WebGPUProceduralCloudRenderer.js": CLOUD_RENDERER_STUB,
    },
    mutate,
    label,
  });
}

let realModule = null;
function realEnvironmentalEffects() {
  realModule ??= loadEnvironmentalEffects();
  return realModule;
}

const ALL_STAGES = {
  clouds: true,
  outlines: true,
  contact: true,
  ssr: true,
  weather: true,
  aurora: true,
  fog: true,
};
const NO_STAGES = {
  clouds: false,
  outlines: false,
  contact: false,
  ssr: false,
  weather: false,
  aurora: false,
  fog: false,
};

function makeHarness(stages) {
  const harness = { contents: new Map(), executions: [], errors: [] };
  const read = (view) => harness.contents.get(view) ?? view;
  const draw = (name, sourceView, targetView) => {
    harness.executions.push(name);
    harness.contents.set(targetView, `${name}(${read(sourceView)})`);
    return true;
  };
  const renderers = new Map([
    [
      FeatureRendererKey.NPR_OUTLINES,
      { execute: (c, f, src, d, n, dst) => draw("outlines", src, dst) },
    ],
    [
      FeatureRendererKey.CONTACT_SHADOWS,
      { execute: (c, f, src, d, n, dst) => draw("contact", src, dst) },
    ],
    [
      FeatureRendererKey.SCREEN_SPACE_REFLECTIONS,
      { execute: (c, f, src, d, n, dst) => draw("ssr", src, dst) },
    ],
    [
      FeatureRendererKey.AURORA,
      { execute: (c, f, src, d, dst) => draw("aurora", src, dst) },
    ],
    [
      FeatureRendererKey.VOLUMETRIC_FOG,
      {
        update: () => {},
        composite: (c, f, src, d, dst) => draw("fog", src, dst),
      },
    ],
    [
      FeatureRendererKey.WEATHER_PARTICLES,
      {
        update: () => {},
        render: (c, f, cfg, pass) => {
          harness.executions.push("weather");
          if (pass && typeof pass === "object" && pass.view) {
            harness.contents.set(pass.view, `weather(${read(pass.view)})`);
          }
          return true;
        },
      },
    ],
  ]);
  const context = {
    id: "ctx-surface-order",
    _depthStencilView: "depth-stencil-view",
    _depthTextureView: "depth-texture-view",
    currentTextureView: "canvas-view",
    currentRenderPassEncoder: null,
    presentationFormat: "bgra8unorm",
    depthFormat: "depth24plus-stencil8",
    getFeatureRenderer: (key) => renderers.get(key) ?? null,
    endCurrentRenderPass: () => {},
    resumeDefaultRenderPass: () => "canvas-pass",
    beginRenderPass: (descriptor) => ({
      view: descriptor.colorAttachments[0].view,
    }),
    markCanvasContentWritten: () => {},
    log: (level, message) => harness.errors.push(`${level}: ${message}`),
  };
  const scene = {
    _enableSSR: stages.ssr,
    _enableNPROutlines: stages.outlines,
    _enableContactShadows: stages.contact,
    _enableWeather: stages.weather,
    aurora: { enabled: stages.aurora },
    globe: { defaultCloudCollection: undefined },
    _view: {
      gBufferFramebuffer: { normalRoughnessTexture: "normal-roughness-view" },
    },
    _frameState: {
      frameNumber: 7,
      atmosphericConditions: { volumetricFog: { enabled: stages.fog } },
    },
  };
  const plan = Object.freeze({
    frameNumber: 7,
    view: null,
    request: null,
    config: undefined,
    active: stages.clouds,
    captureRequested: false,
  });
  const cloudRenderer = {
    isPreparedCloudFrame: () => true,
    executePreparedCloudFrame: (c, f, src, d, dst) => draw("clouds", src, dst),
  };
  const cloudFrame = (displaySnapshotView) =>
    Object.freeze({
      plan,
      renderer: stages.clouds ? cloudRenderer : null,
      preparation: stages.clouds
        ? Object.freeze({ kind: "prepared", plan, maskView: null })
        : null,
      negativeReason: stages.clouds ? null : "inactive",
      displaySnapshotView,
      depthView: "canonical-depth",
    });
  return { harness, read, config: { scene, context }, cloudFrame };
}

function runPreTonemap(module, stages, applyAerialPerspective) {
  const h = makeHarness(stages);
  globalThis.__envOrderHarness = h.harness;
  try {
    const result = module.executeEnvironmentalEffects(
      h.config,
      h.cloudFrame(null),
      {
        preTonemapHdr: true,
        preTonemapSourceView: "scene",
        width: 64,
        height: 32,
        applyAerialPerspective: applyAerialPerspective
          ? (sourceView, targetView, targetFormat) =>
              applyAerialPerspective(h, sourceView, targetView, targetFormat)
          : undefined,
      },
    );
    assert.deepEqual(h.harness.errors, [], "a stage reported an error");
    return {
      executions: h.harness.executions,
      result: result ? h.read(result.colorView) : null,
    };
  } finally {
    delete globalThis.__envOrderHarness;
  }
}

function hazeStage(h, sourceView, targetView, targetFormat) {
  h.harness.executions.push(`aerial-perspective:${targetFormat}`);
  h.harness.contents.set(targetView, `ap(${h.read(sourceView)})`);
  return true;
}

function assertSurfaceThenHazeThenAir(run) {
  assert.deepEqual(
    run.executions,
    [
      "contact",
      "ssr",
      "aerial-perspective:rgba16float",
      "clouds",
      "outlines",
      "weather",
      "aurora",
      "fog",
    ],
    "contact shadows and SSR shade the surface before aerial perspective; " +
      "clouds, outlines, weather, aurora and fog come after it",
  );
  assert.equal(
    run.result,
    "fog(aurora(weather(outlines(clouds(ap(ssr(contact(scene))))))))",
  );
}

test("pre-tonemap with aerial perspective: surface stages, then the haze, then the air and screen stages", async () => {
  const module = await realEnvironmentalEffects();
  assertSurfaceThenHazeThenAir(runPreTonemap(module, ALL_STAGES, hazeStage));
});

test("pre-tonemap without aerial perspective: the surface stages still run before the clouds", async () => {
  const module = await realEnvironmentalEffects();
  const run = runPreTonemap(module, ALL_STAGES, null);
  assert.deepEqual(run.executions, [
    "contact",
    "ssr",
    "clouds",
    "outlines",
    "weather",
    "aurora",
    "fog",
  ]);
  assert.equal(
    run.result,
    "fog(aurora(weather(outlines(clouds(ssr(contact(scene)))))))",
  );
});

test("pre-tonemap, the aerial-perspective stage records nothing: the composition stays on its source", async () => {
  const module = await realEnvironmentalEffects();
  const run = runPreTonemap(module, ALL_STAGES, (h) => {
    h.harness.executions.push("aerial-perspective:not-recorded");
    return false;
  });
  assert.equal(
    run.result,
    "fog(aurora(weather(outlines(clouds(ssr(contact(scene)))))))",
  );
});

test("pre-tonemap, the aerial-perspective stage throws: it is reported and the later stages still run", async () => {
  const module = await realEnvironmentalEffects();
  const h = makeHarness(ALL_STAGES);
  globalThis.__envOrderHarness = h.harness;
  try {
    const result = module.executeEnvironmentalEffects(
      h.config,
      h.cloudFrame(null),
      {
        preTonemapHdr: true,
        preTonemapSourceView: "scene",
        width: 64,
        height: 32,
        applyAerialPerspective: () => {
          throw new Error("no pipeline");
        },
      },
    );
    assert.deepEqual(h.harness.errors, [
      "warn: Aerial perspective failed: no pipeline",
    ]);
    assert.equal(
      h.read(result.colorView),
      "fog(aurora(weather(outlines(clouds(ssr(contact(scene)))))))",
    );
  } finally {
    delete globalThis.__envOrderHarness;
  }
});

test("pre-tonemap, only the aerial-perspective stage writes: the result is the hazed surface", async () => {
  const module = await realEnvironmentalEffects();
  const run = runPreTonemap(module, NO_STAGES, hazeStage);
  assert.deepEqual(run.executions, ["aerial-perspective:rgba16float"]);
  assert.equal(run.result, "ap(scene)");
});

test("after the tone map: the stage order is unchanged and aerial perspective never runs here", async () => {
  const module = await realEnvironmentalEffects();
  const h = makeHarness(ALL_STAGES);
  globalThis.__envOrderHarness = h.harness;
  let hookCalls = 0;
  try {
    module.executeEnvironmentalEffects(h.config, h.cloudFrame("snapshot"), {
      applyAerialPerspective: () => {
        hookCalls++;
        return true;
      },
    });
  } finally {
    delete globalThis.__envOrderHarness;
  }
  assert.deepEqual(h.harness.errors, []);
  assert.deepEqual(h.harness.executions, [
    "clouds",
    "outlines",
    "contact",
    "ssr",
    "weather",
    "aurora",
    "fog",
  ]);
  assert.equal(hookCalls, 0);
});

test("inertness: an unreachable surface-first block turns the order assertion red", async () => {
  const mutated = await loadEnvironmentalEffects(
    (text) =>
      text.replace(
        "  if (preTonemapHdr) {\n    runSurfaceShadingStages(",
        "  if (false && preTonemapHdr) {\n    runSurfaceShadingStages(",
      ),
    "unreachable surface-first block",
  );
  assert.throws(
    () =>
      assertSurfaceThenHazeThenAir(
        runPreTonemap(mutated, ALL_STAGES, hazeStage),
      ),
    assert.AssertionError,
  );
});
