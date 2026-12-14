/**
 * @purpose Pins that the WebGPU frustum loop scans the frame for a reader of the last globe frustum's depth copy only for a context created with pruneUnreadGlobeDepthCopy: with that option off, no slice reads the frame-state flags the scan reads and the globe-depth copies are the main line's; with it on, the scan runs and a frame with no depth reader skips the copy.
 * @status ACTIVE
 *
 * The scan (`hasFinalFrustumGlobeDepthConsumer`) is the only code the loop
 * reaches that reads `frameState.debugShowGlobeDepth` and
 * `frameState.moonPhysicalDepthRoute`, so reads of those two keys through a
 * proxied frame state are the observable of "the scan ran". The copies are
 * counted at the globe depth's `executeCopyDepth`.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

// The repository root is the nearest ancestor holding the engine source, so
// the file runs from `Tools/visual-regression` and from a lane folder alike.
let repoRoot = dirname(fileURLToPath(import.meta.url));
while (
  !existsSync(resolve(repoRoot, "packages/engine/Source/Renderer/Pass.js"))
) {
  const parent = dirname(repoRoot);
  assert.notEqual(parent, repoRoot, "no repository root above this spec");
  repoRoot = parent;
}
const engineSource = resolve(repoRoot, "packages/engine/Source");
const load = (path) => import(pathToFileURL(resolve(engineSource, path)).href);

const { installWebGPUModuleHooks } = await import(
  pathToFileURL(
    resolve(
      repoRoot,
      "Tools/visual-regression/lib/webgpu-recording-device.mjs",
    ),
  ).href
);
installWebGPUModuleHooks();

const { default: Pass } = await load("Renderer/Pass.js");
const { executeFrustumLoop } = await load(
  "Renderer/WebGPU/WebGPUSceneRendererFrustumLoop.ts",
);

const SCAN_KEYS = new Set(["debugShowGlobeDepth", "moonPhysicalDepthRoute"]);

function frustum(near, far, passIds) {
  const indices = new Array(Pass.NUMBER_OF_PASSES).fill(0);
  const commands = Array.from({ length: Pass.NUMBER_OF_PASSES }, () => []);
  for (const id of passIds) {
    indices[id] = 1;
    commands[id] = [{}];
  }
  return { indices, commands, near, far };
}

/**
 * Runs the loop over three slices with the globe in every slice (plus
 * `extraPassIds` in the nearest) and returns the globe-depth copies and the
 * scan's frame-state reads.
 */
function runLoop(options, extraPassIds = []) {
  const counts = { copy: 0, scanReads: 0 };
  const frameState = new Proxy(
    { frameNumber: 0 },
    {
      get(target, key, receiver) {
        if (SCAN_KEYS.has(key)) {
          counts.scanReads++;
        }
        return Reflect.get(target, key, receiver);
      },
    },
  );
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
    _executeGlobePass() {},
    _renderDepthPlane() {},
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
    _options: options,
  };
  const scene = {
    mode: 3,
    globe: { show: false },
    camera: {
      frustum: { near: 1, far: 1000 },
      positionCartographic: { height: 500 },
    },
    context,
    _frameState: frameState,
    _view: {
      frustumCommandsList: [
        frustum(1, 10, [Pass.GLOBE, ...extraPassIds]),
        frustum(10, 100, [Pass.GLOBE]),
        frustum(100, 1000, [Pass.GLOBE]),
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

test("pruneUnreadGlobeDepthCopy off: no slice runs the consumer scan and the copies are the main line's", () => {
  // Without pruning the main line copies after all three globe passes; with
  // pruneFrustumSliceWork alone, only the nearest slice copies.
  const cases = [
    [undefined, 3],
    [{}, 3],
    [{ pruneFrustumSliceWork: false }, 3],
    [{ pruneUnreadGlobeDepthCopy: false }, 3],
    [{ pruneFrustumSliceWork: true }, 1],
    [{ pruneFrustumSliceWork: true, pruneUnreadGlobeDepthCopy: false }, 1],
  ];
  for (const [options, copies] of cases) {
    const at = JSON.stringify(options) ?? "no options";
    const counts = runLoop(options);
    assert.equal(
      counts.scanReads,
      0,
      `${at}: the consumer scan read the frame state ${counts.scanReads} times`,
    );
    assert.equal(counts.copy, copies, `${at}: globe-depth copies`);
  }
});

test("pruneUnreadGlobeDepthCopy on: the scan runs, and the copy is skipped only when nothing reads it", () => {
  const on = { pruneFrustumSliceWork: true, pruneUnreadGlobeDepthCopy: true };
  const bare = runLoop(on);
  assert.ok(
    bare.scanReads > 0,
    "the consumer scan must read the frame state once the option is on",
  );
  assert.equal(
    bare.copy,
    0,
    "a frame with no reader of globe depth skips the last globe frustum's copy",
  );
  const withOpaque = runLoop(on, [Pass.OPAQUE]);
  assert.ok(withOpaque.scanReads > 0);
  assert.equal(
    withOpaque.copy,
    1,
    "an opaque command reads globe depth, so the nearest slice copies",
  );
});
