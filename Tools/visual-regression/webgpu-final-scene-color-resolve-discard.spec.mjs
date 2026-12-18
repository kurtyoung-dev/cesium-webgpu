// @purpose Pins that the post-frustum chain's scene-color resolve, the last of the frame, discards the multisampled samples while still writing the resolve target, and that every mid-frame resolve keeps them for the scene segment that resumes after it.
// @status ACTIVE

// Scene color is resolved on demand: each consumer of the single-sample scene
// color opens a zero-draw resolve pass first. A mid-frame resolve must keep
// the multisampled samples (`storeOp: "store"`), because a later scene segment
// resumes with `loadOp: "load"`. The resolve the post-frustum chain makes is
// the frame's last: nothing loads the multisampled color again before the next
// frame's first segment clears it. Storing it there writes every sample back
// to memory for nothing (33 MB a frame at 1080p with 4 samples), which on a
// tile-based GPU is real bandwidth.
//
// What is asserted is observable on the frame's command encoder: the render
// passes recorded by the real chain and the real mid-frame stages, through the
// scene renderer's own `_ensureSceneColorResolved`, the real demand resolve
// and the real render target, against fakes for the device and encoder. The
// host is an object on `WebGPUSceneRenderer.prototype`, so every hop between a
// caller and the encoder is the renderer's own code. No WebGPU device, browser
// or build is used.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { bundle } from "./lib/engine-stub-bundler.mjs";

const webgpuDirectory = fileURLToPath(
  new URL("../../packages/engine/Source/Renderer/WebGPU/", import.meta.url),
);

const CLOUD_RENDERER_STUB = `
export function reportCloudLifecycleError(context, message, error) {
  throw error ?? new Error(message);
}
export function invalidateCloudFrameMask() {}
export function beginCloudFrameAttempt() {
  return null;
}
export function finishNegativeCloudFrameAttempt() {
  return null;
}
export function publishCloudIblCoverage() {}
`;

// No clouds and no full-screen environmental stage: the chain's only
// scene-color work is its resolve.
const ENVIRONMENTAL_EFFECTS_STUB = `
export function resolveCloudFramePlan() {
  return Object.freeze({
    frameNumber: 1,
    request: null,
    config: undefined,
    active: false,
    captureRequested: false,
  });
}
export function beginResolvedCloudFrameAttempt() {
  return null;
}
export function finishResolvedCloudFrameAttempt() {
  return null;
}
export function isPreparedCloudFrameOutcome() {
  return false;
}
export function publishResolvedCloudFrameIbl() {}
export function resolveEnvironmentalFullscreenStages() {
  return null;
}
export function hasActiveEnvironmentalEffects() {
  return false;
}
export function executeEnvironmentalEffects() {
  throw new Error("pre-tonemap HDR path reached with unifiedLinearHdr off");
}
`;

const bundles = new Map();

function loadModule(basename, options) {
  if (!bundles.has(basename)) {
    const entryPath = path.join(webgpuDirectory, basename);
    const source = readFileSync(entryPath, "utf8").replaceAll("\r\n", "\n");
    bundles.set(basename, bundle({ path: entryPath, source, ...options }));
  }
  return bundles.get(basename);
}

function loadChain() {
  return loadModule("WebGPUSceneRendererPostFrustumChain.ts", {
    real: ["FeatureRendererKey", "WebGPUSceneRendererEnvironmentDemand"],
    stubSources: {
      "./WebGPUProceduralCloudRenderer.js": CLOUD_RENDERER_STUB,
      "./WebGPUSceneRendererEnvironmentalEffects.js":
        ENVIRONMENTAL_EFFECTS_STUB,
    },
  });
}

// The renderer's split companions (the demand resolve, the G-buffer and
// refraction stages, the debug passes) stay real with it.
function loadRenderer() {
  return loadModule("WebGPUSceneRenderer.ts", { real: [] });
}

function loadRenderTarget() {
  return loadModule("WebGPURenderTarget.ts", { real: [] });
}

function fakeDevice() {
  return {
    createTexture(descriptor) {
      return {
        label: descriptor.label,
        sampleCount: descriptor.sampleCount,
        width: descriptor.size.width,
        height: descriptor.size.height,
        createView() {
          return { texture: this, label: `${descriptor.label}-view` };
        },
        destroy() {},
      };
    },
  };
}

function withTextureUsage(run) {
  const saved = globalThis.GPUTextureUsage;
  globalThis.GPUTextureUsage ??= {
    COPY_SRC: 1,
    COPY_DST: 2,
    TEXTURE_BINDING: 4,
    STORAGE_BINDING: 8,
    RENDER_ATTACHMENT: 16,
  };
  return run().finally(() => {
    globalThis.GPUTextureUsage = saved;
  });
}

/**
 * A multisampled frame: a real render target, a recording encoder and a host
 * on the real renderer prototype. The stages the chain only sequences are
 * no-ops on the host itself; the prototype's own methods stay reachable.
 */
async function makeFrame({ sampleCount = 4, elision = true } = {}) {
  const { WebGPURenderTarget } = await loadRenderTarget();
  const { WebGPUSceneRenderer } = await loadRenderer();
  const colorTarget = new WebGPURenderTarget(fakeDevice(), {
    name: "SceneFB",
    width: 64,
    height: 32,
    colorFormats: ["bgra8unorm"],
    sampleCount,
  });
  const passes = [];
  const resumes = [];
  const encoder = {
    beginRenderPass(descriptor) {
      passes.push(descriptor);
      return { end() {} };
    },
    copyTextureToTexture() {
      throw new Error("no copy is expected in this frame");
    },
  };
  const context = {
    id: "ctx-final-resolve-harness",
    _device: fakeDevice(),
    _msaaSamples: sampleCount,
    _sceneColorResolveElisionEnabled: elision,
    _sceneColorResolvePending: true,
    _currentCommandEncoder: encoder,
    _sceneHasTransmission: false,
    hasVolumetricCloudRequest: false,
    uniformState: {},
    endCurrentRenderPass() {},
    resumeDefaultRenderPass() {},
    // WebGPUContext hands the resolve's descriptor to per-pass GPU timing,
    // which with timing off returns the descriptor unchanged.
    withRenderPassTimestamps(descriptor) {
      return descriptor;
    },
  };
  const host = Object.create(WebGPUSceneRenderer.prototype);
  Object.assign(host, {
    _postProcess: null,
    _sceneFramebuffer: {
      colorTarget,
      captureRefraction: () => false,
      refractionView: null,
    },
    _ppDebugLogged: true,
    _width: 64,
    _height: 32,
    _invertClassStencilReady: false,
    _executeOverlayPass() {},
    _renderDepthPlane() {},
    _executeGBufferProducer() {},
    _runInvertClassificationComposite() {},
    _runVelocityPass() {},
    _executeBoundingVolumeDebugPass() {},
    _runPostProcessing() {},
    _executeEnvironmentalEffects() {},
    _resumeScenePass(ctx) {
      resumes.push(ctx);
    },
  });
  const scene = {
    globe: {},
    _frameState: { frameNumber: 1, atmosphericConditions: {} },
  };
  const config = {
    scene,
    context,
    clearGlobeDepth: true,
    usePostProcess: true,
  };
  const resolvePasses = () =>
    passes.filter((d) =>
      (d.colorAttachments ?? []).some((a) => a && a.resolveTarget),
    );
  return {
    WebGPUSceneRenderer,
    colorTarget,
    context,
    host,
    config,
    passes,
    resumes,
    resolvePasses,
  };
}

test("the chain's resolve, the frame's last, writes the resolve target and discards the samples", () =>
  withTextureUsage(async () => {
    const { executePostFrustumChain } = await loadChain();
    const frame = await makeFrame();
    executePostFrustumChain(frame.host, frame.context, frame.config, []);

    const resolves = frame.resolvePasses();
    assert.equal(resolves.length, 1, "the chain must resolve scene color once");
    const [attachment] = resolves[0].colorAttachments;
    assert.equal(
      attachment.resolveTarget,
      frame.colorTarget.getColorTextureView(0),
      "the resolve must write the single-sample view the later stages read",
    );
    assert.equal(
      attachment.view,
      frame.colorTarget.getColorAttachmentView(0),
      "the resolve must read the multisampled attachment",
    );
    assert.equal(attachment.loadOp, "load");
    assert.equal(
      attachment.storeOp,
      "discard",
      "nothing loads the multisampled color after the last resolve; storing it writes every sample back for nothing",
    );
    assert.equal(frame.context._sceneColorResolvePending, false);
  }));

// The three stages that resolve inside the frame, each driven through the
// renderer's own method. Refraction capture resumes the scene pass with
// `loadOp: "load"` right after its resolve; invert classification and the
// bounding-volume debug pass run before the chain's resolve.
const MID_FRAME_CALLERS = [
  {
    name: "refraction capture",
    method: "_captureRefractionScene",
    arrange(frame) {
      frame.context._sceneHasTransmission = true;
    },
  },
  {
    name: "invert classification",
    method: "_runInvertClassificationComposite",
    arrange(frame) {
      frame.config.useInvertClassification = true;
      frame.config.scene._invertClassification = {};
    },
  },
  {
    name: "bounding-volume debug",
    method: "_executeBoundingVolumeDebugPass",
    arrange(frame) {
      frame.config.scene._frameState.commandList = [
        { debugShowBoundingVolume: true, boundingVolume: {} },
      ];
    },
  },
];

test("every mid-frame resolve keeps the samples for the scene segment that resumes after it", async (t) => {
  for (const caller of MID_FRAME_CALLERS) {
    await t.test(`${caller.name} keeps the samples`, () =>
      withTextureUsage(async () => {
        const frame = await makeFrame();
        caller.arrange(frame);
        frame.WebGPUSceneRenderer.prototype[caller.method].call(
          frame.host,
          frame.config,
        );
        const resolves = frame.resolvePasses();
        assert.equal(
          resolves.length,
          1,
          `${caller.name} must resolve scene color once`,
        );
        assert.equal(resolves[0].colorAttachments[0].loadOp, "load");
        assert.equal(
          resolves[0].colorAttachments[0].storeOp,
          "store",
          `${caller.name}: a resumed segment loads the multisampled color; a discard here would erase the scene`,
        );
      }),
    );
  }
});

test("the renderer's demand resolve called with the context alone keeps the samples", () =>
  withTextureUsage(async () => {
    const frame = await makeFrame();
    frame.host._ensureSceneColorResolved(frame.context);
    const resolves = frame.resolvePasses();
    assert.equal(resolves.length, 1);
    assert.equal(resolves[0].colorAttachments[0].storeOp, "store");
  }));

test("after a mid-frame resolve with no new draws, the chain opens no second resolve", () =>
  withTextureUsage(async () => {
    const { executePostFrustumChain } = await loadChain();
    const frame = await makeFrame();
    frame.host._ensureSceneColorResolved(frame.context);
    executePostFrustumChain(frame.host, frame.context, frame.config, []);
    const resolves = frame.resolvePasses();
    assert.equal(resolves.length, 1);
    assert.equal(resolves[0].colorAttachments[0].storeOp, "store");
  }));

test("negative controls: single-sample and the eager-resolve fallback open no demand resolve", () =>
  withTextureUsage(async () => {
    const { executePostFrustumChain } = await loadChain();
    for (const options of [{ sampleCount: 1 }, { elision: false }]) {
      const frame = await makeFrame(options);
      executePostFrustumChain(frame.host, frame.context, frame.config, []);
      assert.equal(
        frame.passes.length,
        0,
        `no resolve pass expected for ${JSON.stringify(options)}`,
      );
    }
  }));
