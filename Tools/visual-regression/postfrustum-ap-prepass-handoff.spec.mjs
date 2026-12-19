// @purpose Pins the pre-tonemap aerial-perspective hand-off of the post-frustum chain: with aerial perspective, HDR and unified linear HDR on, the chain hands the environmental composition a stage that hazes the opaque surface once, inside the composition, and post-processing skips its own pass only when that stage recorded; with a switch off, or when the stage cannot draw, post-processing hazes the scene exactly once.
// @status ACTIVE
//
// The chain (`WebGPUSceneRendererPostFrustumChain.ts`) runs real; every module
// it imports is replaced by a bounded fake, and the host, the context and the
// post-process pipeline are plain objects. A texture view is a name and its
// contents a string, and each pass wraps what it reads, so the canvas spells
// out the frame: `ap(...)` is an aerial-perspective pass, `env(...)` the
// stages composited over the hazed surface (clouds, fog), `tm(...)` the
// post-process tail. The order of the stages inside the composition is pinned
// by `environmental-surface-stage-order.spec.mjs` against the real function;
// here the fake composition calls the chain's stage between its surface and
// air halves, as that function does.
//
// The fake aerial-perspective effect reproduces the two properties of the real
// `AerialPerspectiveEffect.execute` the hand-off relies on: after
// `setSkipPostProcessOnce(true)` the next call returns its source view and
// clears the flag, and a call that cannot draw returns its source view. The
// post-process fake calls `execute` only when the frame chain's node would:
// the effect is enabled and the node runs (depth bound, node live).
//
// Negative controls: a page that sets nothing, and each switch turned off on
// its own, must show no composition stage and the same frame as before. The
// last two tests make the stage unreachable and delete the chain's per-frame
// reset of the skip, and require the matching assertion to go red, so neither
// passes because a branch is dead.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { bundle } from "./lib/engine-stub-bundler.mjs";

const chainPath = fileURLToPath(
  new URL(
    "../../packages/engine/Source/Renderer/WebGPU/WebGPUSceneRendererPostFrustumChain.ts",
    import.meta.url,
  ),
);

const HARNESS = "globalThis.__apPrepassHarness";

const STUBS = {
  "../FeatureRendererKey.js": "export default { PROCEDURAL_CLOUDS: 1 };",
  "./WebGPUCloudPreviewContinuity.js": `
export function beginCloudPreviewFrame() {}
export function finishCloudPreviewFrame() {}
`,
  "./WebGPUSceneRendererEnsureResources.js": `
export function ensurePostProcessSnapshotTexture() {}
`,
  "./WebGPUProceduralCloudRenderer.js": `
export function invalidateCloudFrameMask() {}
export function reportCloudLifecycleError(context, message, error) {
  ${HARNESS}.errors.push(message + ": " + (error && error.message));
}
`,
  "./WebGPUSceneRendererEnvironmentDemand.js": `
export function hasCanonicalDepthDemand(scene) {
  return scene.aerialPerspective === true;
}
`,
  "./WebGPUSceneRendererEnvironmentalEffects.js": `
export function resolveCloudFramePlan() {
  return { active: false, captureRequested: false, config: null };
}
export function beginResolvedCloudFrameAttempt() { return null; }
export function finishResolvedCloudFrameAttempt() { return null; }
export function publishResolvedCloudFrameIbl() {}
export function isPreparedCloudFrameOutcome() { return false; }
export function resolveEnvironmentalFullscreenStages() {
  return ${HARNESS}.envActive ? { fog: {} } : null;
}
export function hasActiveEnvironmentalEffects() {
  return ${HARNESS}.envActive === true;
}
export function executeEnvironmentalEffects(config, frame, options) {
  const harness = ${HARNESS};
  const read = (view) => harness.contents.get(view) ?? view;
  harness.preTonemapSources.push(options && options.preTonemapSourceView);
  if (!harness.compositionBegins) {
    return null;
  }
  harness.contents.set("side-a", read(options.preTonemapSourceView));
  let source = "side-a";
  let target = "ping";
  let wrote = false;
  const commit = (recorded) => {
    if (recorded) {
      source = target;
      target = source === "side-a" ? "ping" : "side-a";
      wrote = true;
    }
  };
  if (options.applyAerialPerspective) {
    harness.phase = "composition";
    commit(options.applyAerialPerspective(source, target, "rgba16float"));
    harness.phase = "chain";
  }
  if (harness.envWrites) {
    harness.contents.set(target, "env(" + read(source) + ")");
    commit(true);
  }
  return wrote ? { colorView: source, colorTexture: "hdr-texture" } : null;
}
`,
};

let chainModulePromise = null;

function loadChain(mutate, label) {
  const source = readFileSync(chainPath, "utf8").replaceAll("\r\n", "\n");
  return bundle({
    path: chainPath,
    source,
    real: [],
    stubSources: STUBS,
    mutate,
    label,
  });
}

function realChain() {
  chainModulePromise ??= loadChain();
  return chainModulePromise;
}

class FakeAerialPerspective {
  constructor() {
    this.enabled = true;
    this.canDraw = true;
    this.skip = false;
    this.canonicalDepth = null;
    this.calls = [];
  }
  setCanonicalDepthView(view) {
    this.canonicalDepth = view;
  }
  setSkipPostProcessOnce(skip) {
    this.skip = skip;
  }
  execute(encoder, sourceView, depthView, sampler, outputTargetView) {
    const harness = globalThis.__apPrepassHarness;
    const read = (view) => harness.contents.get(view) ?? view;
    this.calls.push({
      phase: harness.phase,
      source: read(sourceView),
      depthView: this.canonicalDepth ?? depthView,
      sampler,
      target: outputTargetView ?? null,
    });
    if (this.skip) {
      this.skip = false;
      return sourceView;
    }
    if (!this.canDraw) {
      return sourceView;
    }
    const target = outputTargetView ?? "ap-own-target";
    harness.contents.set(target, `ap(${read(sourceView)})`);
    return target;
  }
}

/**
 * Builds one frame's fakes. `switches` defaults to every switch on.
 */
function makeFrame(switches = {}) {
  const s = {
    aerialPerspective: true,
    highDynamicRange: true,
    unifiedLinearHdr: true,
    usePostProcess: true,
    envActive: true,
    envWrites: true,
    compositionBegins: true,
    apCanDraw: true,
    postApNodeRuns: true,
    intermediateFormat: "rgba16float",
    sampler: "pp-sampler",
    apRegistered: true,
    ...switches,
  };
  const harness = {
    envActive: s.envActive,
    envWrites: s.envWrites,
    compositionBegins: s.compositionBegins,
    postApNodeRuns: s.postApNodeRuns,
    contents: new Map(),
    preTonemapSources: [],
    errors: [],
    phase: "chain",
    canvas: null,
  };
  const ap = s.apRegistered ? new FakeAerialPerspective() : null;
  if (ap) {
    ap.enabled = s.aerialPerspective === true;
    ap.canDraw = s.apCanDraw;
  }
  const pipeline = {
    _aerialPerspectiveEffect: ap,
    _sampler: s.sampler,
    _intermediateFormat: s.intermediateFormat,
    godRayEffect: undefined,
    hasNonInertActiveStages: true,
    _autoExposure: null,
    _frameGraph: null,
    _identityColorMode: 0,
    _userStages: [],
    _libraryStages: [],
  };
  const host = {
    _postProcess: pipeline,
    _ppDebugLogged: true,
    _sceneFramebuffer: {
      resolveCloudDepth: () => "canonical-depth",
      colorTarget: {
        getColorTextureView: () => "scene",
        getColorTexture: () => ({ width: 64, height: 32 }),
      },
    },
    _executeOverlayPass() {},
    _renderDepthPlane() {},
    _executeGBufferProducer() {},
    _runInvertClassificationComposite() {},
    _runVelocityPass() {},
    _executeBoundingVolumeDebugPass() {},
    _ensureSceneColorResolved() {},
    _runPostProcessing(config, overrideSourceView) {
      if (!config.usePostProcess) {
        // The real pass logs an error and writes nothing to the canvas.
        harness.canvas = "black";
        return;
      }
      harness.phase = "post-process";
      let view = overrideSourceView ?? "scene";
      const effect = pipeline._aerialPerspectiveEffect;
      // The frame chain's node runs only for an enabled effect with depth
      // bound and the node live in the frame plan.
      if (effect?.enabled && harness.postApNodeRuns) {
        view = effect.execute(
          "encoder",
          view,
          "raw-depth",
          pipeline._sampler,
          "pp-target",
        );
      }
      harness.canvas = `tm(${harness.contents.get(view) ?? view})`;
      harness.phase = "chain";
    },
    _executeEnvironmentalEffects() {
      if (harness.envActive && harness.envWrites) {
        harness.canvas = `env(${harness.canvas})`;
      }
    },
  };
  const scene = {
    _frameState: {},
    camera: { frustum: { near: 1, far: 1e7, fov: 1 } },
  };
  for (const key of [
    "aerialPerspective",
    "highDynamicRange",
    "unifiedLinearHdr",
  ]) {
    if (s[key] !== undefined) {
      scene[key] = s[key];
    }
  }
  const context = {
    _options: {},
    _currentCommandEncoder: "encoder",
    _depthStencilView: "raw-depth",
    _sceneColorView: "raw-color",
    _canvas: { width: 64, height: 32 },
    _presentationFormat: "bgra8unorm",
    _sceneColorFormat: "rgba16float",
    _sceneHasTransmission: true,
    _reverseZ: false,
    device: {},
    drawingBufferWidth: 64,
    drawingBufferHeight: 32,
    canvasColorTouchedThisFrame: true,
    endCurrentRenderPass() {},
    getFeatureRendererReadiness: () => ({ kind: "absent" }),
    markCanvasContentWritten() {},
  };
  const config = {
    scene,
    context,
    usePostProcess: s.usePostProcess,
    clearGlobeDepth: true,
  };
  return { harness, host, context, config, ap };
}

async function runFrame(chain, frame) {
  globalThis.__apPrepassHarness = frame.harness;
  try {
    chain.executePostFrustumChain(frame.host, frame.context, frame.config, []);
  } finally {
    delete globalThis.__apPrepassHarness;
  }
  assert.deepEqual(frame.harness.errors, [], "the chain reported an error");
  return frame;
}

function hazeCount(view) {
  return (view.match(/ap\(/g) ?? []).length;
}

function assertHazedBeforeEnvironment(frame) {
  assert.equal(
    frame.harness.canvas,
    "tm(env(ap(scene)))",
    "with aerial perspective, HDR and unified linear HDR on, the opaque " +
      "scene must be hazed once inside the composition, before clouds and " +
      "fog, and post-processing must not haze the composite again",
  );
  const inComposition = frame.ap.calls.filter((c) => c.phase === "composition");
  assert.equal(
    inComposition.length,
    1,
    "exactly one aerial-perspective pass inside the composition",
  );
  assert.deepEqual(inComposition[0], {
    phase: "composition",
    source: "scene",
    depthView: "canonical-depth",
    sampler: "pp-sampler",
    target: "ping",
  });
  assert.deepEqual(
    frame.harness.preTonemapSources,
    ["scene"],
    "the composition starts from the raw scene colour",
  );
}

function assertHazedOnceWhenNothingWrites(frame) {
  assert.equal(
    frame.harness.canvas,
    "tm(ap(scene))",
    "when no other stage writes, the composition carries the hazed surface " +
      "and post-processing must not haze it again",
  );
}

function assertNextFrameHazed(frame) {
  assert.equal(
    frame.harness.canvas,
    "env(tm(ap(scene)))",
    "a skip left by the previous frame must not remove this frame's haze",
  );
}

test("all switches on, an environmental stage writes: scene hazed once, before clouds and fog", async () => {
  const chain = await realChain();
  const frame = await runFrame(chain, makeFrame());
  assertHazedBeforeEnvironment(frame);
  assert.equal(hazeCount(frame.harness.canvas), 1);
});

test("all switches on, no other stage writes: the scene is hazed once", async () => {
  const chain = await realChain();
  const frame = await runFrame(chain, makeFrame({ envWrites: false }));
  assertHazedOnceWhenNothingWrites(frame);
});

test("the composition cannot begin: post-processing hazes the raw scene once", async () => {
  const chain = await realChain();
  const frame = await runFrame(chain, makeFrame({ compositionBegins: false }));
  assert.equal(frame.harness.canvas, "tm(ap(scene))");
  assert.deepEqual(
    frame.ap.calls.map((c) => c.phase),
    ["post-process"],
  );
});

test("aerial perspective cannot draw: the composition stays on its source", async () => {
  const chain = await realChain();
  const frame = await runFrame(chain, makeFrame({ apCanDraw: false }));
  assert.equal(
    frame.harness.canvas,
    "tm(env(scene))",
    "a stage that recorded nothing must not advance the composition onto " +
      "an unwritten target, nor tell post-processing to skip",
  );
  assert.equal(frame.ap.skip, false);
});

test("post-process format differs from the composition: post-processing hazes as before", async () => {
  const chain = await realChain();
  const frame = await runFrame(
    chain,
    makeFrame({ intermediateFormat: "bgra8unorm" }),
  );
  assert.equal(frame.harness.canvas, "tm(ap(env(scene)))");
  assert.deepEqual(
    frame.ap.calls.map((c) => c.phase),
    ["post-process"],
  );
});

test("pipeline without a sampler: no pre-pass, post-processing hazes as before", async () => {
  const chain = await realChain();
  const frame = await runFrame(chain, makeFrame({ sampler: null }));
  assert.equal(frame.harness.canvas, "tm(ap(env(scene)))");
  assert.deepEqual(
    frame.ap.calls.map((c) => c.phase),
    ["post-process"],
  );
});

test("a page that sets nothing: no aerial perspective anywhere, frame unchanged", async () => {
  const chain = await realChain();
  const frame = await runFrame(
    chain,
    makeFrame({
      aerialPerspective: undefined,
      highDynamicRange: false,
      unifiedLinearHdr: undefined,
      envActive: false,
      apRegistered: false,
    }),
  );
  assert.equal(frame.harness.canvas, "tm(scene)");
  assert.deepEqual(frame.harness.preTonemapSources, []);
});

for (const [name, switches, canvas, phases] of [
  [
    "unifiedLinearHdr off",
    { unifiedLinearHdr: false },
    "env(tm(ap(scene)))",
    ["post-process"],
  ],
  [
    "highDynamicRange off",
    { highDynamicRange: false },
    "env(tm(ap(scene)))",
    ["post-process"],
  ],
  ["usePostProcess off", { usePostProcess: false }, "env(black)", []],
  [
    "no environmental effect active",
    { envActive: false },
    "tm(ap(scene))",
    ["post-process"],
  ],
]) {
  test(`${name}: no pre-pass, the frame is the one post-processing makes`, async () => {
    const chain = await realChain();
    const frame = await runFrame(chain, makeFrame(switches));
    assert.equal(frame.harness.canvas, canvas);
    assert.deepEqual(
      frame.ap.calls.map((c) => c.phase),
      phases,
      "no aerial-perspective pass runs outside post-processing",
    );
    assert.deepEqual(frame.harness.preTonemapSources, []);
  });
}

test("aerial perspective off: no aerial-perspective pass in either place", async () => {
  const chain = await realChain();
  const frame = await runFrame(chain, makeFrame({ aerialPerspective: false }));
  assert.equal(frame.harness.canvas, "tm(env(scene))");
  assert.deepEqual(frame.ap.calls, []);
});

/**
 * Frame one hazes inside the composition while its post-process node does not
 * run, so the skip it set is never consumed; frame two must still be hazed.
 */
async function runSkipOutlivesFrame(chain) {
  const first = makeFrame({ postApNodeRuns: false });
  await runFrame(chain, first);
  assert.equal(first.harness.canvas, "tm(env(ap(scene)))");
  assert.equal(
    first.ap.skip,
    true,
    "precondition: the skip outlived frame one",
  );
  const second = makeFrame({ unifiedLinearHdr: false });
  second.host._postProcess._aerialPerspectiveEffect = first.ap;
  await runFrame(chain, second);
  return second;
}

test("a skip that outlives its frame does not reach the next frame", async () => {
  const chain = await realChain();
  assertNextFrameHazed(await runSkipOutlivesFrame(chain));
});

test("inertness: an unreachable composition stage turns the hazed-once assertion red", async () => {
  const mutated = await loadChain(
    (text) =>
      text.replace(
        "            apEffect?.enabled === true &&\n            apEncoder &&\n            ppSampler\n",
        "            false &&\n            apEffect?.enabled === true &&\n            apEncoder &&\n            ppSampler\n",
      ),
    "unreachable composition stage",
  );
  const frame = await runFrame(mutated, makeFrame());
  assert.throws(
    () => assertHazedBeforeEnvironment(frame),
    assert.AssertionError,
  );
});

test("inertness: without the per-frame reset the next-frame assertion goes red", async () => {
  const mutated = await loadChain(
    // The reset writes whether the camera is under water; a page that sets
    // nothing is above it, so the reset clears the skip.
    (text) =>
      text.replace(
        "    apEffect.setSkipPostProcessOnce(cameraSubmerged);\n",
        "",
      ),
    "per-frame reset removed",
  );
  const second = await runSkipOutlivesFrame(mutated);
  assert.throws(() => assertNextFrameHazed(second), assert.AssertionError);
});
