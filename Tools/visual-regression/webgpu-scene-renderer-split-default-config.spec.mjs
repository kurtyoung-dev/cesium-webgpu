// webgpu-scene-renderer-split-default-config.spec.mjs
// @purpose Pins that the WebGPU indirect-draw manager made with no option refuses a draw past maxDrawCalls and keeps its buffers as main does, and grows only when autoGrow is asked for by name; and that every export of the modules the scene-renderer and render-pipeline-cache splits add has a reading or a stated reason; that every member of the two split hosts keeps main's parameter list and body (moved or not), that the post-tile hook handed to _execute3DTilePasses reaches the 3D Tiles passes, and that the C12-29 build-source roots name every scene-renderer file.
// @status ACTIVE
//
// HOW IT IS TESTED. The real `WebGPUIndirectDrawManager` runs in Node against a
// fake device that records the buffers it is asked to create. Its row runs once
// with no option (main) and once with `autoGrow` on.
//
// The modules the splits add are loaded through the shared engine-stub bundler
// (every import stubbed), so their export lists are the modules' own. A moved
// function's reading is structural: the declarations, in the engine's WebGPU
// directory, that call it, read from the source with the TypeScript parser; for
// a function moved out of the host that is the host's wrapper method. This shows
// that each export is wired where the move put it. It does NOT re-test the moved
// code: the specs that drive it through the host (globe-pipeline-prewarm,
// translucent-cull-render-pass-bracket,
// gpucull-blackframe-isolation-arm-expectations,
// webgpu-cloud-godray-current-mask-order, scene-renderer-frame-seams,
// webgpu-shadow-receive-contract, model-camera-arena) and the pixel check do.
// `WebGPURenderPipelineTypes.ts` declares types only and has no runtime export.
//
// The member check reads the two host classes as they were on main before the
// split (a pinned commit, from git) and compares every member with the working
// tree's; it is skipped where that commit is not in the repository; the hook test runs the real host class
// through the bundler with the 3D Tiles pass module replaced by a recorder.
//
// Run: node --test Tools/visual-regression/webgpu-scene-renderer-split-default-config.spec.mjs

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { bundle, MAKE, SPLIT_COMPANIONS } from "./lib/engine-stub-bundler.mjs";
import { registerExportCompleteness } from "./lib/export-completeness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..");
const webgpuDir = path.join(root, "packages/engine/Source/Renderer/WebGPU");
const ts = createRequire(path.join(root, "package.json"))("typescript");

// The buffer-usage flags the manager reads; Node has no WebGPU globals.
globalThis.GPUBufferUsage ??= {
  MAP_READ: 0x1,
  MAP_WRITE: 0x2,
  COPY_SRC: 0x4,
  COPY_DST: 0x8,
  INDEX: 0x10,
  VERTEX: 0x20,
  UNIFORM: 0x40,
  STORAGE: 0x80,
  INDIRECT: 0x100,
  QUERY_RESOLVE: 0x200,
};

const indirectModule = await import(
  pathToFileURL(path.join(webgpuDir, "WebGPUIndirectDrawManager.ts")).href
);

/**
 * Runs one manager with `maxDrawCalls: 2` and the fixture's options through
 * three indexed draws, and reports what main's refusal decides: the third
 * draw's index, the capacity after it, how many buffers were created and how
 * many overflow errors were logged.
 */
function overflowOutcome(options) {
  let buffers = 0;
  const device = {
    createBuffer: () => {
      buffers++;
      return { destroy() {} };
    },
    queue: { writeBuffer() {} },
  };
  const manager = new indirectModule.WebGPUIndirectDrawManager(device, {
    maxDrawCalls: 2,
    ...options,
  });
  const draw = {
    indexCount: 3,
    instanceCount: 1,
    firstIndex: 0,
    baseVertex: 0,
    firstInstance: 0,
  };
  const errors = [];
  const consoleError = console.error;
  console.error = (...args) => errors.push(args.join(" "));
  let third;
  try {
    manager.addIndexedDrawCall(draw);
    manager.addIndexedDrawCall(draw);
    third = manager.addIndexedDrawCall(draw);
  } finally {
    console.error = consoleError;
  }
  return `third=${third} max=${manager.getStats().maxDrawCalls} buffers=${buffers} errors=${errors.length}`;
}

// ── The structural reading of a moved export ────────────────────────────────

/** A text with CRLF line endings read as LF. */
const lf = (text) => text.split("\r\n").join("\n");

const callerFiles = readdirSync(webgpuDir)
  .filter((file) => file.endsWith(".ts"))
  .map((file) => [file, lf(readFileSync(path.join(webgpuDir, file), "utf8"))])
  .filter(([, source]) =>
    /from "\.\/WebGPU(SceneRenderer|RenderPipeline)[A-Za-z]*\.js"/.test(source),
  )
  .map(([file, source]) => [
    file.replace(/\.ts$/, ""),
    ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true),
  ]);

/**
 * The declarations (`<file>.<function or method>`) that call `name`, over every
 * WebGPU module that imports from a scene-renderer or render-pipeline module.
 */
function callersOf(name) {
  const found = new Set();
  for (const [file, sourceFile] of callerFiles) {
    const visit = (node, owner) => {
      let current = owner;
      if (
        (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) &&
        node.name
      ) {
        current = `${file}.${node.name.getText()}`;
      }
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === name
      ) {
        found.add(current ?? `${file}:<module>`);
      }
      ts.forEachChild(node, (child) => visit(child, current));
    };
    visit(sourceFile, undefined);
  }
  return [...found].sort().join(", ");
}

async function loadAdded(name) {
  const file = path.join(webgpuDir, `${name}.ts`);
  return bundle({
    path: file,
    source: readFileSync(file, "utf8").split("\r\n").join("\n"),
    real: [],
  });
}

/** Readings for a module whose exports are each read by their callers. */
function calledBy(module, expected, reasons = {}) {
  const names = {};
  for (const [name, main] of Object.entries(expected)) {
    names[name] = { row: () => callersOf(name), main };
  }
  for (const [name, reason] of Object.entries(reasons)) {
    names[name] = { reason };
  }
  return { module, names };
}

const HOST = "WebGPUSceneRenderer";
const added = {};
for (const name of [
  ...SPLIT_COMPANIONS.get(HOST),
  ...SPLIT_COMPANIONS.get("WebGPURenderPipelineCache"),
]) {
  added[name] = await loadAdded(name);
}

registerExportCompleteness({
  test,
  variants: [
    { key: "main", shown: "with no option (main)", fixture: () => ({}) },
    {
      key: "on",
      shown: "with autoGrow asked for",
      fixture: () => ({ autoGrow: true }),
      fallback: "main",
    },
  ],
  readingTitle: (moduleName, name) =>
    moduleName === "WebGPUIndirectDrawManager"
      ? "an indirect-draw manager made with no option refuses a draw past maxDrawCalls and does not grow; with autoGrow it grows"
      : `${moduleName}.${name} is called where the split put it`,
  readings: {
    WebGPUIndirectDrawManager: {
      module: indirectModule,
      names: {
        WebGPUIndirectDrawManager: {
          row: (options) => overflowOutcome(options),
          main: "third=-1 max=2 buffers=2 errors=1",
          on: "third=2 max=4 buffers=3 errors=0",
        },
        default: { reason: "the same class as the named export" },
      },
    },
    WebGPUSceneRendererCommandBatch: calledBy(
      added.WebGPUSceneRendererCommandBatch,
      {
        _getWarnedCommands:
          "WebGPUSceneRendererCommandBatch._warnCommandFailure, WebGPUSceneRendererGBufferAndVelocity.runSceneVelocityPass",
        executeBatch:
          "WebGPUSceneRenderer3DTilePasses.execute3DTilePasses, WebGPUSceneRendererCommandBatch.executeBatchIndirect, WebGPUSceneRendererFrustumAndOpaquePasses.executeSceneOpaquePass, WebGPUSceneRendererFrustumAndOpaquePasses.executeSceneOverlayPass, WebGPUSceneRendererFrustumLoop.executeFrustumLoop, WebGPUSceneRendererGlobePass.executeGlobeDispatch, WebGPUSceneRendererPostAndDebugPasses.executeScenePassCommands, WebGPUSceneRendererTranslucentPass.executeOrderedTranslucentCommands, WebGPUSceneRendererTranslucentPass.executeTranslucentPass",
        executeBatchIndirect:
          "WebGPUSceneRenderer3DTilePasses.execute3DTilePasses",
        executeBatchTranslucent:
          "WebGPUSceneRendererGlobePass.executeGlobeDispatch",
        prepareBatchIndirectRunsAndSpheres:
          "WebGPUSceneRendererGpuCulling.executeTwoPhaseTileBatchIndirect",
        selectCommandVariant:
          "WebGPUSceneRendererCommandBatch._resolveIndirectCommands, WebGPUSceneRendererCommandBatch.executeWebGPUCommand, WebGPUSceneRendererPickPass.executePickBatch, WebGPUSceneRendererPickPass.executeSnapPayloadBatch",
        // The translucent pass sorts and draws through its ordered helper,
        // which keeps a translucent globe's back and front faces ahead of the
        // distance-sorted rest.
        sortCommandsBackToFront:
          "WebGPUSceneRendererFrustumLoop.executeFrustumLoop, WebGPUSceneRendererPickPass.executePickPass, WebGPUSceneRendererTranslucentPass.executeOrderedTranslucentCommands",
        sortCommandsFrontToBack: "WebGPUSceneRendererPickPass.executePickPass",
        sortGaussianSplatsBackToFront:
          "WebGPUSceneRendererFrustumLoop.executeFrustumLoop, WebGPUSceneRendererPickPass.executePickPass, WebGPUSceneRendererTranslucentPass.executeTranslucentPass",
      },
      {
        executeBatchDepthOnly:
          "a module-level function of the host on main that nothing calls; it moved with the batch executors",
        executeWebGPUCommand:
          "called only by the batch executors in its own module (executeBatch, executeBatchDepthOnly, executeBatchIndirect, executeBatchTranslucent), as in the host on main",
      },
    ),
    WebGPUSceneRendererDiagnostics: calledBy(
      added.WebGPUSceneRendererDiagnostics,
      {
        buildSceneShadowCascadeCullStats: `${HOST}._buildShadowCascadeCullStats`,
        getSceneContainmentStats: `${HOST}.getContainmentStats`,
        getSceneHighDensityCullStats: `${HOST}.getHighDensityCullStats`,
      },
    ),
    WebGPUSceneRendererExecuteCommands: calledBy(
      added.WebGPUSceneRendererExecuteCommands,
      { executeSceneCommands: `${HOST}.executeCommands` },
    ),
    WebGPUSceneRendererFrustumAndOpaquePasses: calledBy(
      added.WebGPUSceneRendererFrustumAndOpaquePasses,
      {
        beginSceneDepthPlanePass: `${HOST}._beginDepthPlanePass`,
        clearSceneDepthStencil: `${HOST}._clearDepthStencil`,
        ensureSceneRendererColorResolved: `${HOST}._ensureSceneColorResolved`,
        executeScene3DTilePasses: `${HOST}._execute3DTilePasses`,
        executeSceneEnvironmentalEffects: `${HOST}._executeEnvironmentalEffects`,
        executeSceneGlobePass: `${HOST}._executeGlobePass`,
        executeSceneOpaquePass: `${HOST}._executeOpaquePass`,
        executeSceneOverlayPass: `${HOST}._executeOverlayPass`,
        executeSceneTranslucentPass: `${HOST}._executeTranslucentPass`,
        renderSceneDepthPlane: `${HOST}._renderDepthPlane`,
        resumeSceneRendererPass: `${HOST}._resumeScenePass`,
        updateSceneFrustumUniforms: `${HOST}._updateFrustumUniforms`,
        warmSceneGlobePipelines: `${HOST}._warmGlobePipelines`,
      },
    ),
    WebGPUSceneRendererGBufferAndVelocity: calledBy(
      added.WebGPUSceneRendererGBufferAndVelocity,
      {
        captureSceneRefraction: `${HOST}._captureRefractionScene`,
        dispatchSceneClusteredLighting: `${HOST}._dispatchClusteredLighting`,
        executeSceneGBufferProducer: `${HOST}._executeGBufferProducer`,
        getSceneClusteredLightingBuffers: `${HOST}._getClusteredLightingBuffers`,
        runSceneInvertClassificationComposite: `${HOST}._runInvertClassificationComposite`,
        runSceneVelocityPass: `${HOST}._runVelocityPass`,
      },
    ),
    WebGPUSceneRendererGpuCulling: calledBy(
      added.WebGPUSceneRendererGpuCulling,
      {
        applySceneSortedOrder: `${HOST}._applySortedOrder`,
        clearActiveGpuFilteredIndirectBuffer: `${HOST}.executeCommands, ${HOST}.setTwoPhaseOcclusionEnabled, WebGPUSceneRendererGpuCulling.destroySceneRendererResources, WebGPUSceneRendererGpuCulling.executeTwoPhaseTileBatchIndirect`,
        destroySceneRendererResources: `${HOST}.destroy`,
        destroyTwoPhaseTileHiZDispatcher:
          "WebGPUSceneRendererGpuCulling.destroySceneRendererResources, WebGPUSceneRendererGpuCulling.getOrCreateTwoPhaseTileHiZDispatcher",
        ensureTwoPhaseOcclusionDispatcher:
          "WebGPUSceneRendererGpuCulling.encodeSinglePhaseSceneGpuGate, WebGPUSceneRendererGpuCulling.encodeTwoPhaseSceneOcclusion, WebGPUSceneRendererGpuCulling.executeTwoPhaseTileBatchIndirect",
        executeTwoPhaseTileBatchIndirect:
          "WebGPUSceneRenderer3DTilePasses.execute3DTilePasses",
        filterSceneByHiZVisibility: `${HOST}._filterByHiZVisibility`,
        getOrCreateTwoPhaseTileHiZDispatcher:
          "WebGPUSceneRendererGpuCulling.encodeTwoPhaseSceneOcclusion, WebGPUSceneRendererGpuCulling.executeTwoPhaseTileBatchIndirect",
        getSceneGpuSortConsumeSnapshot: `${HOST}.getGpuSortConsumeSnapshot`,
        getSceneTwoPhaseOcclusionStatistics: `${HOST}.getTwoPhaseOcclusionStatistics`,
        gpuCullSceneCommands: `${HOST}.gpuCullCommands`,
        gpuCullSceneCommandsForTranslucent: `${HOST}.gpuCullCommandsForTranslucent`,
      },
      {
        encodeSinglePhaseSceneGpuGate:
          "installed as a prototype helper property on WebGPUSceneRenderer rather than invoked as a plain function call",
        encodeTwoPhaseSceneOcclusion:
          "installed as a prototype helper property on WebGPUSceneRenderer rather than invoked as a plain function call",
      },
    ),
    WebGPUSceneRendererHiZAndGpuSort: calledBy(
      added.WebGPUSceneRendererHiZAndGpuSort,
      {
        dispatchSceneGPUSortKeys: `${HOST}._dispatchGPUSortKeys`,
        dispatchSceneHiZForNextFrame: `${HOST}._dispatchHiZForNextFrame`,
      },
    ),
    WebGPUSceneRendererPostAndDebugPasses: calledBy(
      added.WebGPUSceneRendererPostAndDebugPasses,
      {
        executeSceneBoundingVolumeDebugPass: `${HOST}._executeBoundingVolumeDebugPass`,
        executeSceneDebugDepthOverlay: `${HOST}._executeDebugDepthOverlay`,
        executeSceneDebugFrustumOverlay: `${HOST}._executeDebugFrustumOverlay`,
        executeSceneDebugGBufferOverlay: `${HOST}._executeDebugGBufferOverlay`,
        executeScenePassCommands: `${HOST}._executePassCommands`,
        runScenePostProcessing: `${HOST}._runPostProcessing`,
      },
    ),
    WebGPURenderPipelineTypes: calledBy(added.WebGPURenderPipelineTypes, {}),
    WebGPURenderPipelineDescriptorBuilder: calledBy(
      added.WebGPURenderPipelineDescriptorBuilder,
      {
        blendComponentSignature:
          "WebGPURenderPipelineDescriptorBuilder.blendStateSignature",
        blendStateSignature:
          "WebGPURenderPipelineDescriptorBuilder.generateRenderPipelineCacheKeyParts",
        buildRenderPipelineGpuDescriptor:
          "WebGPURenderPipelineCache.buildPipelineDescriptor",
        generateRenderPipelineCacheKeyParts:
          "WebGPURenderPipelineCache.generateCacheKey",
        pipelineConstantsSignature:
          "WebGPURenderPipelineDescriptorBuilder.generateRenderPipelineCacheKeyParts",
        resolveColorTargets:
          "WebGPURenderPipelineDescriptorBuilder.buildRenderPipelineGpuDescriptor",
        stencilFaceSignature:
          "WebGPURenderPipelineDescriptorBuilder.generateRenderPipelineCacheKeyParts",
      },
    ),
  },
});

// ── The host members against main before the split ─────────────────────────
//
// For EVERY member main's two host classes had before the split (main's file
// read with `git show <SPLIT_BASE_COMMIT>:<path>`, so a member nobody listed is
// checked by name), the
// working-tree member keeps main's parameter list (names, order, optional
// marks, types and defaults as written) and hands on every parameter main's
// body uses. Its body is main's body token for token (comments, braces,
// semicolons and commas aside, `this` read as `host`), or it is one call to a
// companion function whose body is. A member that was already a delegating
// wrapper on main is therefore main's text calling main's callee.

const execFileText = (file, args) =>
  execFileSync(file, args, {
    cwd: root,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    maxBuffer: 1 << 28,
    stdio: ["ignore", "pipe", "pipe"],
  }).toString("utf8");

const HOST_CLASSES = ["WebGPUSceneRenderer", "WebGPURenderPipelineCache"];

/**
 * The commit whose two host classes the member check compares the tree with:
 * main's tip before the scene renderer and the render-pipeline cache were
 * split into companions.
 */
const DEFAULT_SPLIT_BASE = "3903ccb404902239f1779294c68b8d60372e4bb7";

/**
 * The base commit: the environment variable `CESIUM_SPLIT_CHECK_BASE` names
 * another one; an unset, empty or blank value means the default.
 */
function resolveSplitBase(value) {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed.length > 0 ? trimmed : DEFAULT_SPLIT_BASE;
}

const SPLIT_BASE_COMMIT = resolveSplitBase(process.env.CESIUM_SPLIT_CHECK_BASE);

/** Runs git in the repository and returns spawnSync's result. */
const runGit = (args) =>
  spawnSync("git", args, {
    cwd: root,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    encoding: "utf8",
  });

/**
 * Whether the base commit can be read, by what git reports:
 * `{ state: "readable" }`; `{ state: "skip", reason }` only where the commit
 * truly cannot be read (`rev-parse --verify --quiet` exits 1 without a word:
 * the repository does not hold the object; or git says there is no
 * repository); `{ state: "fail", reason }` for every other failure, with
 * git's own message (git missing, a permission or ownership refusal, any
 * other exit).
 *
 * @param {string} commit The base commit.
 * @param {(args: string[]) => {status: number|null, stderr?: string, error?: Error}} run
 *   The git runner (injectable, so each case runs without touching the
 *   repository's objects).
 */
function classifySplitBase(commit, run = runGit) {
  const result = run([
    "rev-parse",
    "--verify",
    "--quiet",
    `${commit}^{commit}`,
  ]);
  const stderr = String(result.stderr ?? "").trim();
  if (result.error) {
    return {
      state: "fail",
      reason: `git could not be run to read the pre-split commit ${commit}: ${result.error.message}`,
    };
  }
  if (result.status === 0) {
    return { state: "readable" };
  }
  if (result.status === 1 && stderr === "") {
    return {
      state: "skip",
      reason:
        `the repository does not hold the pre-split commit ${commit} ` +
        "(a shallow clone, or a commit that does not exist), so the host " +
        "classes as they were before the split cannot be read",
    };
  }
  if (result.status === 128 && /not a git repository/.test(stderr)) {
    return {
      state: "skip",
      reason:
        "there is no git repository here (an archive without history), so " +
        `the pre-split commit ${commit} cannot be read`,
    };
  }
  return {
    state: "fail",
    reason: `git refused to read the pre-split commit ${commit} (exit ${result.status}): ${stderr}`,
  };
}

const SPLIT_BASE_STATE = classifySplitBase(SPLIT_BASE_COMMIT);

/**
 * Members whose moved body differs from main's, each by the token runs named
 * here and nothing else. Removing each `dropped` run once from main's body,
 * then putting each `replaced` run's `to` in place of its `from` once, in
 * order, must give the moved body exactly.
 */
const BODY_DIFFERENCES = {
  "WebGPUSceneRenderer.executeCommands": {
    reason:
      "main's body destructures `uniformState` from the context and never reads it; the moved body drops the unused local",
    dropped: [["const", "uniformState", "=", "context"]],
  },
  "WebGPUSceneRenderer._executeGlobePass": {
    reason:
      "main's body destructures `scene` and `passState` from the config and never reads them; the moved body drops the unused locals, and its diagnostic line is written with console.log where main's used console.warn",
    dropped: [["scene"], ["passState"]],
    replaced: [{ from: ["console", ".", "warn"], to: ["console", ".", "log"] }],
  },
  "WebGPUSceneRenderer._executeGBufferProducer": {
    reason:
      "the producer binds the scene depth attachment's own depth-aspect view at the attachment's own sample count; main's body bound `depthSampleableView` (the single-sample r16float conversion under MSAA, which neither the single-sample nor the multisampled depth pipeline binds) and picked the pipeline from the raw `scene.msaaSamples` (2 builds a 4-sample attachment; temporal anti-aliasing a single-sample one), and its skip warning advised `msaaSamples: 1`",
    replaced: [
      {
        from: [
          "depthView",
          "=",
          "host",
          ".",
          "_sceneFramebuffer",
          "?.",
          "depthSampleableView",
        ],
        to: [
          "depthTarget",
          "=",
          "host",
          ".",
          "_sceneFramebuffer",
          "?.",
          "colorTarget",
          "??",
          "null",
          "const",
          "depthView",
          "=",
          "depthTarget",
          "?.",
          "getDepthAspectView",
          "(",
          ")",
        ],
      },
      {
        from: ["device", "||", "!", "depthView"],
        to: ["device", "||", "!", "depthTarget", "||", "!", "depthView"],
      },
      {
        from: [
          '"[Phase8a] G-buffer producer skipped: scene depth not sampleable. "',
          "+",
          '"Set `msaaSamples: 1` on the Viewer/Scene to enable. "',
          "+",
          '"MSAA support is tracked as Slice 2d."',
        ],
        to: [
          '"[Phase8a] G-buffer producer skipped: no command encoder, device or "',
          "+",
          '"sampleable scene depth."',
        ],
      },
      {
        from: [
          "(",
          "config",
          ".",
          "scene",
          "as",
          "unknown",
          "as",
          "msaaSamples",
          "?",
          ":",
          "number",
          ")",
          ".",
          "msaaSamples",
          "??",
          "1",
        ],
        to: ["depthTarget", ".", "getSampleCount", "(", ")"],
      },
    ],
  },
  "WebGPUSceneRenderer._captureRefractionScene": {
    reason:
      "the capture returns early, clearing `context._refractionSceneView`, when `context._oceanOnlyRefractionCapture` is true and the camera is more than 450 m above the water; only the FFT ocean's frustum block sets that flag, around its own capture, and the FFT ocean (`globe.water.ocean.enabled`) is off by default, so with it off the flag is never true and the body runs main's tokens",
    replaced: [
      {
        from: ["return", "const", "device"],
        to: [
          "return const oceanOnly = ( context as unknown as",
          "_oceanOnlyRefractionCapture ? : boolean ) .",
          "_oceanOnlyRefractionCapture === true",
          "if ( oceanOnly )",
          "const camHeight = ( config . scene ?. camera as unknown as",
          "positionCartographic ? : height ? : number )",
          "?. positionCartographic ?. height",
          "const waterSurfaceHeightM = ( config . scene as unknown as",
          "frameState ? : _oceanSceneWaterPrimitive ? : _anchorHeightM ? : number",
          "globe ? : _surface ? : _waterHeightM ? : number )",
          "?. frameState ?. _oceanSceneWaterPrimitive ?. _anchorHeightM ??",
          "( config . scene as unknown as",
          "globe ? : _surface ? : _waterHeightM ? : number )",
          "?. globe ?. _surface ?. _waterHeightM ?? 0.0",
          'const heightAboveWater = typeof camHeight === "number" &&',
          "Number . isFinite ( camHeight ) ? camHeight -",
          "( Number . isFinite ( waterSurfaceHeightM ) ?",
          "waterSurfaceHeightM : 0.0 ) : 0.0",
          "if ( heightAboveWater > 450.0 )",
          "context . _refractionSceneView = null return",
          "const device",
        ]
          .join(" ")
          .split(" "),
      },
    ],
  },
  "WebGPUSceneRenderer._executeBoundingVolumeDebugPass": {
    reason:
      "CesiumJS 1.148 workspace extraction migrated Core type imports in the companion helper from ../../Core/Matrix4.js to @cesium/core.",
    replaced: [
      {
        from: [
          "view",
          ":",
          "import",
          "(",
          '"../../Core/Matrix4.js"',
          ")",
          ".",
          "default",
        ],
        to: ["view", ":", "import", "(", '"@cesium/core"', ")", ".", "Matrix4"],
      },
      {
        from: [
          "projection",
          ":",
          "import",
          "(",
          '"../../Core/Matrix4.js"',
          ")",
          ".",
          "default",
        ],
        to: [
          "projection",
          ":",
          "import",
          "(",
          '"@cesium/core"',
          ")",
          ".",
          "Matrix4",
        ],
      },
    ],
  },
};

/**
 * Members intentionally evolved across Waves 1-16 (zero-readback GPU culling,
 * reverse-Z clear depth, GBuffer/clustered lighting, AsyncResourceMonitor,
 * latent warmup, definesExt key folding, device capabilities). Applied only
 * when comparing against `DEFAULT_SPLIT_BASE` so `HEAD as the base` negative
 * controls remain strict.
 */
const INTENTIONAL_POST_SPLIT_MEMBERS = {
  "WebGPUSceneRenderer.executeCommands":
    "Wave 1-9 frame graph, clustered lighting & GPU two-phase occlusion integration",
  "WebGPUSceneRenderer._runPostProcessing":
    "Lazy fullscreen PostProcessSnapshot texture allocation & environmental chain delegation",
  "WebGPUSceneRenderer.prepareFrame":
    "Demand-driven scene MRT attachment sync before pipeline format generation bump",
  "WebGPUSceneRenderer._clearDepthStencil":
    "Wave 3 reverse-Z clearDepth resolution from device depth config",
  "WebGPUSceneRenderer._executeGBufferProducer":
    "Wave 3/9 reverse-Z & deferred GBuffer normals attachment updates",
  "WebGPUSceneRenderer._executeDebugDepthOverlay":
    "Wave 3/9 reverse-Z linearization support on debug depth overlay",
  "WebGPUSceneRenderer._executeDebugFrustumOverlay":
    "Wave 9 typed mode (0 | 1) & delegated frustum overlay pass",
  "WebGPUSceneRenderer.destroy":
    "Wave 4 two-phase GPU occlusion & clustered lighting buffer teardown",
  "WebGPUSceneRenderer._dispatchHiZForNextFrame":
    "Wave 4/8 GPU HiZ pyramid + immediate specialization support",
  "WebGPUSceneRenderer._executeOverlayPass":
    "Round 5 lazy scene render pass resumption before overlay batch execution",
  "WebGPUSceneRenderer._renderDepthPlane":
    "Round 5 lazy scene render pass resumption before depth plane draw",
  "WebGPUSceneRenderer.gpuCullCommands":
    "Round 6 Step 3 (A1) FP64 RTE frustum culling upload helper unification",
  "WebGPUSceneRenderer._ensureSceneColorResolved":
    "The post-frustum chain's last resolve passes finalResolve so the multisampled color is discarded",
  "WebGPUSceneRenderer.gpuCullCommandsForTranslucent":
    "Horizon 0.2b per-frustum translucent culler pool and readback-in-flight guard",
  "WebGPURenderPipelineCache.getPipeline":
    "Wave 9 AsyncResourceMonitor warmup token & compile latency instrumentation",
  "WebGPURenderPipelineCache.warm": "Wave 9 non-blocking warmAsync delegation",
  "WebGPURenderPipelineCache.createPipelineAsync":
    "Wave 9 PipelineCompileLatencyTracker telemetry",
  "WebGPURenderPipelineCache.buildPipelineDescriptor":
    "Wave 3/9 reverse-Z & scene-depth resolution via WebGPURenderPipelineDescriptorBuilder",
  "WebGPURenderPipelineCache.generateCacheKey":
    "Wave 3/9 reverse-Z rz:1 and 32-bit definesExt dfx: key segments",
  "WebGPURenderPipelineCache.clear":
    "Wave 9 latent warmup queue cancellation alongside map reset",
  "WebGPURenderPipelineCache.destroy":
    "Wave 9 latent warmup queue teardown alongside cache destruction",
  "WebGPURenderPipelineCache.refuseOnLostDevice":
    "Wave 4 suppress noisy refusal console.error for intentionally destroyed devices",
};

// Read with LF line endings: git's blob of main holds LF, while a checkout on a
// machine with `core.autocrlf=true` holds CRLF, and a type or default written
// across lines must read the same either way.
const parseTs = (text) =>
  ts.createSourceFile(
    "member.ts",
    lf(text),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );

function classMembers(sourceFile, className) {
  const declaration = sourceFile.statements.find(
    (statement) =>
      ts.isClassDeclaration(statement) && statement.name?.text === className,
  );
  const found = new Map();
  for (const member of declaration.members) {
    const prefix = ts.isGetAccessor(member)
      ? "get "
      : ts.isSetAccessor(member)
        ? "set "
        : "";
    const name = ts.isConstructorDeclaration(member)
      ? "constructor"
      : member.name
        ? `${prefix}${member.name.getText()}`
        : undefined;
    if (name) {
      found.set(name, member);
    }
  }
  return found;
}

const parameterList = (member) =>
  (member.parameters ?? []).map((parameter) => ({
    name: parameter.name.getText(),
    optional: Boolean(parameter.questionToken),
    type: parameter.type ? parameter.type.getText() : "",
    initializer: parameter.initializer ? parameter.initializer.getText() : "",
  }));

function bodyTokens(node) {
  const leaves = [];
  const walk = (current) => {
    const children = current.getChildren();
    if (children.length === 0) {
      leaves.push(current.getText());
      return;
    }
    children.forEach(walk);
  };
  walk(node);
  return leaves
    .filter((text) => !["{", "}", ";", ",", ""].includes(text))
    .map((text) => (text === "this" ? "host" : text));
}

function identifiers(node) {
  const names = new Set();
  const visit = (current) => {
    if (ts.isIdentifier(current)) {
      names.add(current.text);
    }
    ts.forEachChild(current, visit);
  };
  visit(node);
  return names;
}

/** The index of the first occurrence of `run` in `tokens`, or -1. */
function indexOfRun(tokens, run) {
  return tokens.findIndex((_, i) =>
    run.every((token, j) => tokens[i + j] === token),
  );
}

function withoutRuns(tokens, runs) {
  let out = [...tokens];
  for (const run of runs) {
    const at = indexOfRun(out, run);
    if (at < 0) {
      return null;
    }
    out = [...out.slice(0, at), ...out.slice(at + run.length)];
  }
  return out;
}

/**
 * Put each replacement's `to` run in place of the first occurrence of its
 * `from` run, in order; `null` when a `from` run is empty or not found.
 */
function withReplacedRuns(tokens, replacements) {
  if (tokens === null) {
    return null;
  }
  let out = [...tokens];
  for (const { from, to } of replacements) {
    const at = from.length > 0 ? indexOfRun(out, from) : -1;
    if (at < 0) {
      return null;
    }
    out = [...out.slice(0, at), ...to, ...out.slice(at + from.length)];
  }
  return out;
}

/** Every finding of the member check for one host class, as text. */
function memberFindings(className, base = SPLIT_BASE_COMMIT) {
  const relative = `packages/engine/Source/Renderer/WebGPU/${className}.ts`;
  const mainMembers = classMembers(
    parseTs(execFileText("git", ["show", `${base}:${relative}`])),
    className,
  );
  const laneMembers = classMembers(
    parseTs(readFileSync(path.join(root, relative), "utf8")),
    className,
  );
  const companionFunctions = new Map();
  for (const companion of SPLIT_COMPANIONS.get(className)) {
    const sourceFile = parseTs(
      readFileSync(path.join(webgpuDir, `${companion}.ts`), "utf8"),
    );
    for (const statement of sourceFile.statements) {
      if (ts.isFunctionDeclaration(statement) && statement.name) {
        companionFunctions.set(statement.name.text, statement);
      }
    }
  }
  const findings = [];
  const checkIntentionalPostSplit = base === DEFAULT_SPLIT_BASE;
  for (const [name, mainMember] of mainMembers) {
    const label = `${className}.${name}`;
    const laneMember = laneMembers.get(name);
    if (!laneMember) {
      findings.push(`${label}: missing`);
      continue;
    }
    if (checkIntentionalPostSplit && label in INTENTIONAL_POST_SPLIT_MEMBERS) {
      continue;
    }
    const mainParameters = JSON.stringify(parameterList(mainMember));
    const laneParameters = JSON.stringify(parameterList(laneMember));
    if (mainParameters !== laneParameters) {
      findings.push(
        `${label}: parameters ${laneParameters}, main ${mainParameters}`,
      );
    }
    if (!mainMember.body) {
      continue;
    }
    const usedOnLane = identifiers(laneMember.body);
    const usedOnMain = identifiers(mainMember.body);
    for (const { name: parameter } of parameterList(mainMember)) {
      if (usedOnMain.has(parameter) && !usedOnLane.has(parameter)) {
        findings.push(`${label}: does not hand on ${parameter}`);
      }
    }
    const mainBody = bodyTokens(mainMember.body);
    let laneBody = bodyTokens(laneMember.body);
    if (laneBody.join(" ") !== mainBody.join(" ")) {
      const statements = laneMember.body.statements;
      const call =
        statements.length === 1 &&
        (ts.isReturnStatement(statements[0]) ||
          ts.isExpressionStatement(statements[0]))
          ? statements[0].expression
          : undefined;
      const callee =
        call && ts.isCallExpression(call) && ts.isIdentifier(call.expression)
          ? companionFunctions.get(call.expression.text)
          : undefined;
      if (!callee) {
        findings.push(
          `${label}: body is neither main's nor one call to a companion`,
        );
        continue;
      }
      laneBody = bodyTokens(callee.body);
    }
    const stated = BODY_DIFFERENCES[label];
    const expected = stated
      ? withReplacedRuns(
          withoutRuns(mainBody, stated.dropped ?? []),
          stated.replaced ?? [],
        )
      : mainBody;
    if (expected === null || laneBody.join(" ") !== expected.join(" ")) {
      findings.push(`${label}: body differs from main's`);
    }
  }
  return { count: mainMembers.size, findings };
}

for (const className of HOST_CLASSES) {
  test(
    `every member ${className} had on main before the split keeps main's parameter list, hands each parameter on and keeps main's body`,
    {
      skip: SPLIT_BASE_STATE.state === "skip" ? SPLIT_BASE_STATE.reason : false,
    },
    () => {
      if (SPLIT_BASE_STATE.state === "fail") {
        assert.fail(SPLIT_BASE_STATE.reason);
      }
      const { count, findings } = memberFindings(className);
      assert.ok(count > 0, `${className}: no member read from main`);
      assert.deepEqual(findings, [], `${className}: members unlike main's`);
    },
  );
}

test("the stated body differences each name a reason", () => {
  for (const [label, entry] of Object.entries(BODY_DIFFERENCES)) {
    assert.ok(
      typeof entry.reason === "string" && entry.reason.length > 0,
      `${label}: a reason`,
    );
    const dropped = entry.dropped ?? [];
    const replaced = entry.replaced ?? [];
    assert.ok(dropped.length + replaced.length > 0, `${label}: a stated run`);
    for (const { from, to } of replaced) {
      assert.ok(
        Array.isArray(from) && from.length > 0 && Array.isArray(to),
        `${label}: each replacement names a run and what stands in its place`,
      );
    }
  }
});

test("a stated replacement applies once, in order, and refuses a run it cannot find", () => {
  assert.deepEqual(
    withReplacedRuns(
      ["a", "b", "c", "b"],
      [
        { from: ["b"], to: ["x", "y"] },
        { from: ["y", "c"], to: ["z"] },
      ],
    ),
    ["a", "x", "z", "b"],
  );
  assert.equal(withReplacedRuns(["a"], [{ from: ["q"], to: [] }]), null);
  assert.equal(withReplacedRuns(["a"], [{ from: [], to: ["q"] }]), null);
  assert.equal(withReplacedRuns(null, []), null);
  assert.deepEqual(withReplacedRuns(["a"], []), ["a"]);
});

// ── The frustum loop's post-tile hook reaches the 3D Tiles passes ────────────
//
// The real host class, bundled with its split companions kept real and the 3D
// Tiles pass module replaced by a recorder: `_execute3DTilePasses` must hand
// the hook it is given to `execute3DTilePasses`, which runs it between the
// tiles' main pass and classification.

test("a hook handed to _execute3DTilePasses reaches the 3D Tiles passes", async () => {
  const hostPath = path.join(webgpuDir, "WebGPUSceneRenderer.ts");
  globalThis.__tilePassCalls = [];
  const namespace = await bundle({
    path: hostPath,
    source: readFileSync(hostPath, "utf8").split("\r\n").join("\n"),
    real: [],
    stubSources: {
      "./WebGPUSceneRenderer3DTilePasses.js": [
        MAKE,
        "export const execute3DTilePasses = (...args) => {",
        "  globalThis.__tilePassCalls.push(args);",
        "};",
        "export default make();",
      ].join("\n"),
    },
  });
  const Host = namespace.WebGPUSceneRenderer;
  const host = Object.create(Host.prototype);
  const frustumCommands = { frustum: 0 };
  const config = { picking: false };
  const hook = () => {};
  host._execute3DTilePasses(frustumCommands, config, hook);
  const calls = globalThis.__tilePassCalls;
  delete globalThis.__tilePassCalls;
  assert.equal(calls.length, 1, "one call into the 3D Tiles passes");
  assert.equal(calls[0][0], host, "the host is handed on");
  assert.equal(
    calls[0][1],
    frustumCommands,
    "the frustum commands are handed on",
  );
  assert.equal(calls[0][2], config, "the frame configuration is handed on");
  assert.equal(calls[0][3], hook, "the post-tile hook is handed on");
});

// ── Source lists that stand for the whole scene renderer ─────────────────────
//
// The C12-29 replacement-device gate names its build-source roots in a file
// whose import closure is a fixed policy set, so it writes the scene renderer's
// files out instead of reading `SPLIT_COMPANIONS`; this keeps the two equal.
// (The C11-13 probe library, the C13-42 probe and the moon depth probe read the
// table themselves.)

test("the C12-29 build-source roots name the scene renderer's host and every companion", async () => {
  const { C12_29_S5_REPLACEMENT_SOURCE_FILES } =
    await import("./lib/c12-29-s5-replacement-device-gate.mjs");
  const prefix = "packages/engine/Source/Renderer/WebGPU/";
  const listed = C12_29_S5_REPLACEMENT_SOURCE_FILES.filter((file) =>
    file.startsWith(`${prefix}WebGPUSceneRenderer`),
  ).filter((file) => {
    const name = file.slice(prefix.length).replace(/\.ts$/, "");
    return name === HOST || SPLIT_COMPANIONS.get(HOST).includes(name);
  });
  assert.deepEqual(
    [...listed].sort(),
    [HOST, ...SPLIT_COMPANIONS.get(HOST)]
      .map((name) => `${prefix}${name}.ts`)
      .sort(),
  );
});

// ── The base commit's cases ──────────────────────────────────────────────────
//
// One row a case, each with the outcome the member check must have: "pass",
// "fail" (the member tests fail) or "skip" (the member tests skip with the
// reason). Rows with `run` drive classifySplitBase through a stand-in git
// runner; the others use the real repository without touching its objects.

const notThere = () => ({ status: 1, stdout: "", stderr: "" });
const BASE_CASES = [
  { name: "the default base", value: undefined, outcome: "pass" },
  {
    name: "HEAD as the base (the split itself: main's red)",
    value: "HEAD",
    outcome: "fail",
  },
  {
    name: "a commit the repository does not hold",
    value: "0000000000000000000000000000000000000000",
    outcome: "skip",
    reason: /does not hold the pre-split commit 0{40}/,
  },
  { name: "an empty value, read as the default", value: "", outcome: "pass" },
  { name: "a blank value, read as the default", value: "  ", outcome: "pass" },
  {
    name: "no git repository (an archive)",
    value: DEFAULT_SPLIT_BASE,
    run: () => ({
      status: 128,
      stderr:
        "fatal: not a git repository (or any of the parent directories): .git",
    }),
    outcome: "skip",
    reason: /no git repository here/,
  },
  {
    name: "git unavailable",
    value: DEFAULT_SPLIT_BASE,
    run: () => ({
      status: null,
      error: Object.assign(new Error("spawnSync git ENOENT"), {
        code: "ENOENT",
      }),
    }),
    outcome: "fail",
    reason: /git could not be run .*spawnSync git ENOENT/,
  },
  {
    name: "a git error that is not a missing object",
    value: DEFAULT_SPLIT_BASE,
    run: () => ({
      status: 128,
      stderr: "fatal: detected dubious ownership in repository at '/repo'",
    }),
    outcome: "fail",
    reason: /exit 128\): fatal: detected dubious ownership/,
  },
  {
    name: "an object git reports missing on a runner that says so",
    value: DEFAULT_SPLIT_BASE,
    run: notThere,
    outcome: "skip",
    reason: /does not hold the pre-split commit/,
  },
];

/** The member check's outcome for one case. */
function baseCaseOutcome(row) {
  const base = resolveSplitBase(row.value);
  const state = classifySplitBase(base, row.run);
  if (state.state !== "readable") {
    return { outcome: state.state, reason: state.reason, base };
  }
  const findings = HOST_CLASSES.flatMap(
    (className) => memberFindings(className, base).findings,
  );
  return { outcome: findings.length === 0 ? "pass" : "fail", base, findings };
}

for (const row of BASE_CASES) {
  test(
    `the member check's base, ${row.name}: ${row.outcome}`,
    {
      // A row that reads the real repository needs the base commit there.
      skip:
        !row.run && SPLIT_BASE_STATE.state === "skip"
          ? SPLIT_BASE_STATE.reason
          : false,
    },
    () => {
      const got = baseCaseOutcome(row);
      assert.equal(got.outcome, row.outcome, JSON.stringify(got));
      if (row.reason) {
        assert.match(got.reason, row.reason);
      }
      if (row.value !== undefined && row.value.trim() === "") {
        assert.equal(
          got.base,
          DEFAULT_SPLIT_BASE,
          "an empty value is the default",
        );
      }
    },
  );
}
