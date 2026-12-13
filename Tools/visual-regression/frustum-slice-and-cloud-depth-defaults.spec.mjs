/**
 * @purpose Pins that a WebGPU page that sets nothing new runs every frustum slice and clears globe depth and draws the depth plane after every globe pass, as the main line does, and gives volumetric clouds the scene depth left by the last frustum; and that the context options pruneFrustumSliceWork and retainCloudVisibilityDepth restore the pruning and the retained cloud depth.
 * @status ACTIVE
 *
 * The frustum loop reads `evaluateFrustumSlice`: it skips a slice when
 * `skip` is true, and clears globe depth and draws the depth plane after the
 * globe pass when `hasPostClearCommands || needsUnderwaterComposite`. The main
 * line's loop has no skip, and clears globe depth and draws the depth plane
 * after every globe pass whenever `clearGlobeDepth` is set: over three slices
 * it runs three globe passes and three depth planes (MAIN_LOOP_COUNTS). The ON
 * table names every pass id whose commands alone leave a non-first slice
 * skipped, and why the main line's loop never ran that pass in such a slice.
 */
import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { installWebGPUModuleHooks } from "./lib/webgpu-recording-device.mjs";

installWebGPUModuleHooks();

const directory = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(directory, "../..");
const engineSource = resolve(repoRoot, "packages/engine/Source");
const load = (path) => import(pathToFileURL(resolve(engineSource, path)).href);

const { default: Pass } = await load("Renderer/Pass.js");
const slicePlan = await load(
  "Renderer/WebGPU/WebGPUSceneRendererFrustumSlicePlan.ts",
);
const visibilityDepth = await load(
  "Renderer/WebGPU/WebGPUSceneVisibilityDepth.ts",
);
const { shouldCopyFrustumGlobeDepth } = await load(
  "Renderer/WebGPU/WebGPUSceneRendererFrustumDepthHelpers.ts",
);
const { executeFrustumLoop } = await load(
  "Renderer/WebGPU/WebGPUSceneRendererFrustumLoop.ts",
);

// The main line's frustum loop over three slices with the globe in the
// farthest and clearGlobeDepth set: every slice runs its globe pass and each is
// followed by the globe-depth clear and the depth plane.
const MAIN_LOOP_COUNTS = Object.freeze({ globe: 3, depthPlane: 3 });

const PASS_IDS = Object.entries(Pass)
  .filter(([name, id]) => name !== "NUMBER_OF_PASSES" && Number.isInteger(id))
  .sort((a, b) => a[1] - b[1]);

function frustumWith(passId) {
  const indices = new Array(Pass.NUMBER_OF_PASSES).fill(0);
  const commands = Array.from({ length: Pass.NUMBER_OF_PASSES }, () => []);
  if (passId !== undefined) {
    indices[passId] = 1;
    commands[passId] = [{}];
  }
  return { indices, commands };
}

function sceneWith(options) {
  return {
    camera: { positionCartographic: { height: 800 } },
    context: options === undefined ? {} : { _options: options },
  };
}

// Every frustum a slice can carry: empty, or the commands of one pass id.
const FRUSTUMS = [
  { label: "empty", passId: undefined },
  ...PASS_IDS.map(([name, id]) => ({ label: name, passId: id })),
];

test("a page that sets nothing new: every slice runs and clears globe depth after its globe pass", () => {
  for (const options of [undefined, {}, { pruneFrustumSliceWork: false }]) {
    for (const f of FRUSTUMS) {
      for (let i = 0; i < 3; i++) {
        const slice = slicePlan.evaluateFrustumSlice(
          frustumWith(f.passId),
          sceneWith(options),
          false,
          i,
          3,
        );
        const at = `${JSON.stringify(options)} ${f.label} slice ${i}`;
        assert.equal(slice.skip, false, `${at}: every slice runs`);
        assert.equal(
          slice.hasPostClearCommands || slice.needsUnderwaterComposite,
          true,
          `${at}: globe depth is cleared after the globe pass`,
        );
      }
    }
  }
});

// With pruning on, these pass ids alone leave a non-first slice skipped. The
// main line's loop never ran them in such a slice, for the reason given.
const PRUNABLE = Object.freeze({
  empty: "no commands",
  ENVIRONMENT: "the loop runs it only when i === 0",
  COMPUTE: "View puts compute commands in the compute list, never a frustum",
  CESIUM_3D_TILE_PLANAR_FILL_ID: "the WebGPU loop has no executor for it",
  OVERLAY:
    "View puts overlay commands in the overlay list; the WebGPU overlay pass reads the nearest frustum after the loop",
});

test("pruneFrustumSliceWork skips only slices whose commands the main line's loop never ran", () => {
  const skipped = [];
  for (const f of FRUSTUMS) {
    const slice = slicePlan.evaluateFrustumSlice(
      frustumWith(f.passId),
      sceneWith({ pruneFrustumSliceWork: true }),
      false,
      1,
      3,
    );
    if (slice.skip) {
      skipped.push(f.label);
    }
  }
  assert.deepEqual(skipped.sort(), Object.keys(PRUNABLE).sort());
  // The first slice always runs, and a slice under water composites.
  const first = slicePlan.evaluateFrustumSlice(
    frustumWith(undefined),
    sceneWith({ pruneFrustumSliceWork: true }),
    false,
    0,
    3,
  );
  assert.equal(first.skip, false);
  const globeOnly = slicePlan.evaluateFrustumSlice(
    frustumWith(Pass.GLOBE),
    sceneWith({ pruneFrustumSliceWork: true }),
    false,
    2,
    3,
  );
  assert.equal(globeOnly.skip, false);
  assert.equal(globeOnly.hasPostClearCommands, false, "no clear after globe");
});

/**
 * Runs the frustum loop over three slices (by default the globe only in the
 * farthest) on a host that counts globe passes, depth-plane draws and
 * globe-depth copies.
 */
function runLoopCounts(options, globeInEverySlice = false) {
  const counts = { globe: 0, depthPlane: 0, copy: 0 };
  const frustum = (near, far, globeCount) => {
    const f = frustumWith(globeCount > 0 ? Pass.GLOBE : undefined);
    return { ...f, near, far };
  };
  const host = {
    _globeDepth: {
      executeCopyDepth() {
        counts.copy++;
      },
      globeDepthTexture: null,
      globeDepthTextureView: null,
    },
    _sceneFramebuffer: {
      colorTarget: {
        getDepthTexture: () => undefined,
        getDepthSampleableView: () => null,
      },
    },
    _oit: null,
    _translucentTileClassification: null,
    _cpuPassProfiler: { beginPass() {}, endPass() {} },
    _splatOITDeferral: false,
    _capturedFrustumRanges: [],
    _currentFrustumIndex: 0,
    _deferredOITSplats: null,
    _updateFrustumUniforms() {},
    _clearDepthStencil() {},
    _executePassCommands() {},
    _executeGlobePass() {
      counts.globe++;
    },
    _renderDepthPlane() {
      counts.depthPlane++;
    },
    _execute3DTilePasses() {},
    _executeOpaquePass() {},
    _executeTranslucentPass() {},
    _captureRefractionScene() {},
    _resumeScenePass() {},
  };
  const context = {
    uniformState: { updatePass() {}, inverseProjection: null },
    _currentCommandEncoder: {},
    currentRenderPassEncoder: {},
    endCurrentRenderPass() {
      this.currentRenderPassEncoder = null;
    },
    _msaaSamples: 1,
  };
  const scene = {
    mode: 3,
    globe: { show: false },
    camera: {
      frustum: { near: 1, far: 1000 },
      positionCartographic: { height: 500 },
    },
    context: options === undefined ? {} : { _options: options },
    _frameState: { frameNumber: 0 },
    _view: {
      frustumCommandsList: [
        frustum(1, 10, globeInEverySlice ? 1 : 0),
        frustum(10, 100, globeInEverySlice ? 1 : 0),
        frustum(100, 1000, 1),
      ],
    },
  };
  executeFrustumLoop(
    host,
    {
      scene,
      context,
      passState: {},
      picking: false,
      usePostProcess: true,
      sceneFbLoad: false,
      useGlobeDepthFramebuffer: true,
      clearGlobeDepth: true,
      useDepthPlane: true,
    },
    0.9999,
  );
  return counts;
}

/** Globe passes and depth-plane draws of one loop run. */
function runLoop(options) {
  const { globe, depthPlane } = runLoopCounts(options);
  return { globe, depthPlane };
}

test("the frustum loop with nothing set runs every slice and draws the depth plane after every globe pass", () => {
  for (const options of [undefined, { pruneFrustumSliceWork: false }]) {
    assert.deepEqual(
      runLoop(options),
      MAIN_LOOP_COUNTS,
      `${JSON.stringify(options)}: every slice runs`,
    );
  }
  assert.deepEqual(
    runLoop({ pruneFrustumSliceWork: true }),
    { globe: 1, depthPlane: 0 },
    "pruning skips the empty slices and the clear no command needs",
  );
});

const cloudScene = { mode: 3, _frameState: { useLogDepth: true } };
const cloudContext = (options) => ({
  pickDepthFullFrustumLogEncode: true,
  _reverseZ: false,
  hasVolumetricCloudRequest: true,
  ...(options === undefined ? {} : { _options: options }),
});

test("a page that sets nothing new: clouds read the scene depth left by the last frustum", () => {
  for (const options of [
    undefined,
    {},
    { retainCloudVisibilityDepth: false },
  ]) {
    assert.equal(
      visibilityDepth.shouldRetainCloudVisibilityDepth(
        cloudScene,
        cloudContext(options),
        false,
      ),
      false,
      `${JSON.stringify(options)}: clouds read the scene depth`,
    );
    assert.equal(
      visibilityDepth.shouldRetainCloudVisibilityDepth(
        cloudScene,
        { ...cloudContext(options), _reverseZ: true },
        false,
      ),
      false,
      `${JSON.stringify(options)} reverse-Z`,
    );
  }
});

test("retainCloudVisibilityDepth retains every frustum's depth for the clouds", () => {
  const on = { retainCloudVisibilityDepth: true };
  assert.equal(
    visibilityDepth.shouldRetainCloudVisibilityDepth(
      cloudScene,
      cloudContext(on),
      false,
    ),
    true,
  );
  assert.equal(
    visibilityDepth.shouldRetainCloudVisibilityDepth(
      cloudScene,
      cloudContext(on),
      true,
    ),
    false,
    "never while picking",
  );
  assert.equal(
    visibilityDepth.shouldRetainCloudVisibilityDepth(
      cloudScene,
      { ...cloudContext(on), hasVolumetricCloudRequest: false },
      false,
    ),
    false,
    "only with clouds",
  );
});

test("a page that sets nothing new copies globe depth after every slice's globe pass", () => {
  // The main line copies after every globe pass: three slices with the globe,
  // three copies.
  for (const options of [undefined, { pruneFrustumSliceWork: false }]) {
    assert.equal(
      runLoopCounts(options, true).copy,
      3,
      `${JSON.stringify(options)}: globe depth is copied after every globe pass`,
    );
  }
  assert.equal(
    runLoopCounts({ pruneFrustumSliceWork: true }, true).copy,
    1,
    "pruning copies only where a reader needs it (here the nearest slice)",
  );
  // The rule itself: a farther slice with no depth reader and a nearer globe.
  const empty = { indices: new Array(Pass.NUMBER_OF_PASSES).fill(0) };
  const farther = {
    hasTerrainClassification: false,
    oceanReadsGlobePassDepth: false,
    retainTarget: undefined,
    hasLaterGlobeFrustum: true,
  };
  for (const pruneWork of [undefined, false]) {
    assert.equal(
      shouldCopyFrustumGlobeDepth(empty, 0, 3, { ...farther, pruneWork }),
      true,
      `pruneWork ${pruneWork}: the copy runs`,
    );
  }
  assert.equal(
    shouldCopyFrustumGlobeDepth(empty, 0, 3, { ...farther, pruneWork: true }),
    false,
  );
});

/**
 * Runs the frustum loop over one slice whose opaque list holds an FFT ocean
 * surface (and, when `laterPassId` is given, one command of that pass), on a
 * scene with a picking object, and records the render-pass events from the
 * ocean draw on (the pre-ocean repack before it is not recorded) and whether a scene pass is open when the loop returns.
 */
function runOceanSlice(laterPassId) {
  const events = [];
  const f = frustumWith(laterPassId);
  f.indices[Pass.OPAQUE] = 1;
  f.commands[Pass.OPAQUE] = [
    {
      _isOceanSurface: true,
      execute() {
        events.push("ocean");
      },
    },
  ];
  const host = {
    _globeDepth: {
      executeCopyDepth() {},
      executeUpdateDepth() {
        events.push("repack");
      },
      globeDepthTexture: null,
      globeDepthTextureView: null,
    },
    _sceneFramebuffer: {
      colorTarget: {
        getDepthTexture: () => undefined,
        getDepthSampleableView: () => null,
      },
    },
    _oit: null,
    _translucentTileClassification: null,
    _cpuPassProfiler: { beginPass() {}, endPass() {} },
    _splatOITDeferral: false,
    _capturedFrustumRanges: [],
    _currentFrustumIndex: 0,
    _deferredOITSplats: null,
    _updateFrustumUniforms() {},
    _clearDepthStencil() {},
    _executePassCommands() {},
    _executeGlobePass() {},
    _renderDepthPlane() {},
    _execute3DTilePasses() {},
    _executeOpaquePass() {},
    _executeTranslucentPass() {},
    _captureRefractionScene() {},
    _resumeScenePass(context) {
      context.currentRenderPassEncoder = {};
      events.push("resume");
    },
  };
  const context = {
    uniformState: { updatePass() {}, inverseProjection: null },
    _currentCommandEncoder: {},
    currentRenderPassEncoder: {},
    endCurrentRenderPass() {
      this.currentRenderPassEncoder = null;
      events.push("end");
    },
    _msaaSamples: 1,
  };
  const scene = {
    mode: 3,
    globe: { show: false },
    camera: {
      frustum: { near: 1, far: 1000 },
      positionCartographic: { height: 500 },
    },
    context: {},
    _frameState: { frameNumber: 0 },
    _picking: { getPickDepth: () => undefined },
    _view: { frustumCommandsList: [{ ...f, near: 1, far: 1000 }] },
  };
  executeFrustumLoop(
    host,
    {
      scene,
      context,
      passState: {},
      picking: false,
      usePostProcess: true,
      sceneFbLoad: false,
      useGlobeDepthFramebuffer: true,
      clearGlobeDepth: true,
      useDepthPlane: true,
    },
    0.9999,
  );
  return {
    events: events.slice(events.indexOf("ocean")),
    passOpenAfterLoop: context.currentRenderPassEncoder !== null,
  };
}

test("after the post-ocean pick-depth repack the scene pass resumes whatever the slice draws next, as the main line does", () => {
  const oceanLast = runOceanSlice(undefined);
  assert.deepEqual(
    { events: oceanLast.events, open: oceanLast.passOpenAfterLoop },
    { events: ["ocean", "end", "repack", "resume"], open: true },
    "ocean surface as the slice's last draw: the scene pass resumes after the repack and stays open for the post-frustum chain",
  );
  // Negative control: a translucent command after the ocean.
  const translucentAfter = runOceanSlice(Pass.TRANSLUCENT);
  assert.deepEqual(translucentAfter.events, [
    "ocean",
    "end",
    "repack",
    "resume",
  ]);
  assert.equal(translucentAfter.passOpenAfterLoop, true);
});
