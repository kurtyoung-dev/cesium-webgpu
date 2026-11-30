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
// The member check reads main's two host classes from git and compares every
// member with the working tree's; the hook test runs the real host class
// through the bundler with the 3D Tiles pass module replaced by a recorder.
//
// Run: node --test Tools/visual-regression/webgpu-scene-renderer-split-default-config.spec.mjs

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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
          "WebGPUSceneRendererGBufferAndVelocity.runSceneVelocityPass",
        executeBatch:
          "WebGPUSceneRenderer3DTilePasses.execute3DTilePasses, WebGPUSceneRendererFrustumAndOpaquePasses.executeSceneOpaquePass, WebGPUSceneRendererFrustumAndOpaquePasses.executeSceneOverlayPass, WebGPUSceneRendererFrustumLoop.executeFrustumLoop, WebGPUSceneRendererGlobePass.executeGlobeDispatch, WebGPUSceneRendererPostAndDebugPasses.executeScenePassCommands, WebGPUSceneRendererTranslucentPass.executeTranslucentPass",
        executeBatchIndirect:
          "WebGPUSceneRenderer3DTilePasses.execute3DTilePasses",
        executeBatchTranslucent:
          "WebGPUSceneRendererGlobePass.executeGlobeDispatch",
        selectCommandVariant:
          "WebGPUSceneRendererPickPass.executePickBatch, WebGPUSceneRendererPickPass.executeSnapPayloadBatch",
        sortCommandsBackToFront:
          "WebGPUSceneRendererFrustumLoop.executeFrustumLoop, WebGPUSceneRendererPickPass.executePickPass, WebGPUSceneRendererTranslucentPass.executeTranslucentPass",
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
        executeSceneEnvironmentalEffects: `${HOST}._executeEnvironmentalEffects`,
        executeSceneGlobePass: `${HOST}._executeGlobePass`,
        executeSceneOpaquePass: `${HOST}._executeOpaquePass`,
        executeSceneOverlayPass: `${HOST}._executeOverlayPass`,
        renderSceneDepthPlane: `${HOST}._renderDepthPlane`,
        resumeSceneRendererPass: `${HOST}._resumeScenePass`,
        updateSceneFrustumUniforms: `${HOST}._updateFrustumUniforms`,
      },
    ),
    WebGPUSceneRendererGBufferAndVelocity: calledBy(
      added.WebGPUSceneRendererGBufferAndVelocity,
      {
        captureSceneRefraction: `${HOST}._captureRefractionScene`,
        executeSceneGBufferProducer: `${HOST}._executeGBufferProducer`,
        runSceneInvertClassificationComposite: `${HOST}._runInvertClassificationComposite`,
        runSceneVelocityPass: `${HOST}._runVelocityPass`,
      },
    ),
    WebGPUSceneRendererGpuCulling: calledBy(
      added.WebGPUSceneRendererGpuCulling,
      {
        applySceneSortedOrder: `${HOST}._applySortedOrder`,
        destroySceneRendererResources: `${HOST}.destroy`,
        filterSceneByHiZVisibility: `${HOST}._filterByHiZVisibility`,
        getSceneGpuSortConsumeSnapshot: `${HOST}.getGpuSortConsumeSnapshot`,
        gpuCullSceneCommands: `${HOST}.gpuCullCommands`,
        gpuCullSceneCommandsForTranslucent: `${HOST}.gpuCullCommandsForTranslucent`,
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
        blendStateSignature: "WebGPURenderPipelineCache.generateCacheKey",
        buildRenderPipelineGpuDescriptor:
          "WebGPURenderPipelineCache.buildPipelineDescriptor",
        stencilFaceSignature: "WebGPURenderPipelineCache.generateCacheKey",
      },
    ),
  },
});

// ── The host members against main ───────────────────────────────────────────
//
// For EVERY member main's two host classes have (main's file read with
// `git show HEAD:<path>`, so a member nobody listed is checked by name), the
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
  }).toString("utf8");

const HOST_CLASSES = ["WebGPUSceneRenderer", "WebGPURenderPipelineCache"];

/**
 * Members whose moved body differs from main's, each by the token runs named
 * here and nothing else. Removing each run once from main's body must give the
 * moved body exactly.
 */
const BODY_DIFFERENCES = {
  "WebGPUSceneRenderer.executeCommands": {
    reason:
      "main's body destructures `uniformState` from the context and never reads it; the moved body drops the unused local",
    dropped: [["const", "uniformState", "=", "context"]],
  },
  "WebGPUSceneRenderer._executeGlobePass": {
    reason:
      "main's body destructures `scene` and `passState` from the config and never reads them; the moved body drops the unused locals",
    dropped: [["scene"], ["passState"]],
  },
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

/** Every finding of the member check for one host class, as text. */
function memberFindings(className) {
  const relative = `packages/engine/Source/Renderer/WebGPU/${className}.ts`;
  const mainMembers = classMembers(
    parseTs(execFileText("git", ["show", `HEAD:${relative}`])),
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
  for (const [name, mainMember] of mainMembers) {
    const label = `${className}.${name}`;
    const laneMember = laneMembers.get(name);
    if (!laneMember) {
      findings.push(`${label}: missing`);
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
    const expected = BODY_DIFFERENCES[label]
      ? withoutRuns(mainBody, BODY_DIFFERENCES[label].dropped)
      : mainBody;
    if (expected === null || laneBody.join(" ") !== expected.join(" ")) {
      findings.push(`${label}: body differs from main's`);
    }
  }
  return { count: mainMembers.size, findings };
}

for (const className of HOST_CLASSES) {
  test(`every member ${className} has on main keeps main's parameter list, hands each parameter on and keeps main's body`, () => {
    const { count, findings } = memberFindings(className);
    assert.ok(count > 0, `${className}: no member read from main`);
    assert.deepEqual(findings, [], `${className}: members unlike main's`);
  });
}

test("the stated body differences each name a reason", () => {
  for (const [label, entry] of Object.entries(BODY_DIFFERENCES)) {
    assert.ok(
      typeof entry.reason === "string" && entry.reason.length > 0,
      `${label}: a reason`,
    );
  }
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
