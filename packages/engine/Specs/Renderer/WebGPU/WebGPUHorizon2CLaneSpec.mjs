// WebGPUHorizon2CLaneSpec.mjs — Verifies Horizon 2 / Lane 2C TypeScript strictness,
// zero inline `any`, co-located `.d.ts` seams, ES2024 `Promise.withResolvers` / `AbortSignal.any`,
// and context-keyed scene depth isolation across shared GPUDevice instances.
// @status ACTIVE

import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import ts from "typescript";

import { enableEngineTsResolution } from "../../../../../Tools/visual-regression/lib/engine-ts-resolver.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../../../..");
const engineSourceDir = path.join(repoRoot, "packages/engine/Source");
const coreSourceDir = path.join(repoRoot, "packages/core/Source");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      specifier.endsWith(".js") &&
      typeof context.parentURL === "string" &&
      context.parentURL.startsWith("file:")
    ) {
      const asJs = new URL(specifier, context.parentURL);
      if (
        asJs.pathname.includes("/packages/engine/Source/Shaders/") &&
        !fs.existsSync(fileURLToPath(asJs))
      ) {
        return {
          url: "data:text/javascript,export default%20%22%22%3B",
          shortCircuit: true,
        };
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.endsWith(".ts")) {
      const source = fs.readFileSync(fileURLToPath(url), "utf8");
      return {
        format: "module",
        source: ts.transpileModule(source, {
          compilerOptions: {
            module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ES2022,
            verbatimModuleSyntax: false,
          },
        }).outputText,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

enableEngineTsResolution();

globalThis.GPUMapMode ??= { READ: 1, WRITE: 2 };
globalThis.GPUTextureUsage ??= Object.freeze({
  COPY_SRC: 1,
  COPY_DST: 2,
  TEXTURE_BINDING: 4,
  STORAGE_BINDING: 8,
  RENDER_ATTACHMENT: 16,
  TRANSIENT_ATTACHMENT: 32,
});
globalThis.GPUBufferUsage ??= Object.freeze({
  MAP_READ: 1,
  MAP_WRITE: 2,
  COPY_SRC: 4,
  COPY_DST: 8,
  INDEX: 16,
  VERTEX: 32,
  UNIFORM: 64,
  STORAGE: 128,
  INDIRECT: 256,
  QUERY_RESOLVE: 512,
});
globalThis.GPUShaderStage ??= Object.freeze({
  VERTEX: 1,
  FRAGMENT: 2,
  COMPUTE: 4,
});

const importEngine = (relPath) =>
  import(pathToFileURL(path.join(engineSourceDir, relPath)).href);

const { default: defer } = await importEngine("Core/defer.js");
const { loadWithFetchTransport } = await importEngine(
  "Core/ResourceFetchTransport.js",
);
const { default: WebGPUContext } = await importEngine(
  "Renderer/WebGPU/WebGPUContext.ts",
);
const { WebGPUFeatureFlags } = await importEngine(
  "Renderer/WebGPU/WebGPUFeatureFlags.ts",
);
const { getRegisteredContextDepthConfig } = await importEngine(
  "Renderer/WebGPU/WebGPUContextDepthRegistry.ts",
);
const { getSceneDepthFormat, getSceneClearDepth, resolveSceneDepthStencil } =
  await importEngine("Renderer/WebGPU/WebGPUDeviceInvalidationBus.ts");

function makeDepthCapableDevice(label) {
  return {
    label,
    features: new Set(["depth32float-stencil8"]),
    pushErrorScope() {},
    async popErrorScope() {
      return null;
    },
    createCommandEncoder() {
      return {
        beginRenderPass() {
          return { end() {} };
        },
        finish() {
          return {};
        },
      };
    },
    createTexture() {
      return { destroy() {}, createView() {} };
    },
    destroy() {},
    queue: {
      submit() {},
      writeTexture() {},
      onSubmittedWorkDone: async () => {},
    },
  };
}

function makeInitializedContext(device, options = {}) {
  const canvas = { width: 4, height: 4, getContext: () => null };
  const context = new WebGPUContext(canvas, options);
  context._uniformState = {
    setClipSpaceConvention() {},
    set viewport(_vp) {},
  };
  context._device = device;
  context._context = {
    getCurrentTexture() {
      return {
        createView() {
          return {};
        },
      };
    },
    unconfigure() {},
  };
  context._ensureDepthTexture = () => {};
  context._featureFlags = new WebGPUFeatureFlags();
  context._featureFlags.markEnabled(device.features);
  context._updateFeatureFlags();
  return context;
}

describe("Horizon 2 / Lane 2C — Zero `any`, TS strictness & `.d.ts` seams", () => {
  it("contains zero inline `@typescript-eslint/no-explicit-any` annotations or seatbelt rows", () => {
    const shaderCache = fs.readFileSync(
      path.join(engineSourceDir, "Renderer/WebGPU/WebGPUShaderCache.ts"),
      "utf8",
    );
    const viewportQuad = fs.readFileSync(
      path.join(engineSourceDir, "Renderer/WebGPU/WebGPUViewportQuad.ts"),
      "utf8",
    );
    const seatbelt = fs.readFileSync(
      path.join(repoRoot, "eslint.seatbelt.tsv"),
      "utf8",
    );

    assert.equal(
      shaderCache.includes("@typescript-eslint/no-explicit-any"),
      false,
    );
    assert.equal(shaderCache.includes("wrapped as any"), false);
    assert.equal(
      viewportQuad.includes("@typescript-eslint/no-explicit-any"),
      false,
    );
    assert.equal(viewportQuad.includes("Record<string, () => any>"), false);
    assert.equal(
      seatbelt.includes("@typescript-eslint/no-explicit-any"),
      false,
    );
  });

  it("enables the incremental strictness flags in engine tsconfig and creates widgets tsconfig", () => {
    const engineTsconfigPath = path.join(
      repoRoot,
      "packages/engine/tsconfig.json",
    );
    const widgetsTsconfigPath = path.join(
      repoRoot,
      "packages/widgets/tsconfig.json",
    );
    const engineParsed = ts.parseConfigFileTextToJson(
      engineTsconfigPath,
      fs.readFileSync(engineTsconfigPath, "utf8"),
    );
    const widgetsParsed = ts.parseConfigFileTextToJson(
      widgetsTsconfigPath,
      fs.readFileSync(widgetsTsconfigPath, "utf8"),
    );
    assert.equal(engineParsed.error, undefined);
    assert.equal(widgetsParsed.error, undefined);
    const engineTsconfig = engineParsed.config;
    const widgetsTsconfig = widgetsParsed.config;

    assert.equal(engineTsconfig.compilerOptions.isolatedModules, true);
    assert.equal(engineTsconfig.compilerOptions.strictBindCallApply, true);
    assert.equal(engineTsconfig.compilerOptions.verbatimModuleSyntax, true);
    assert.equal(engineTsconfig.compilerOptions.noUncheckedIndexedAccess, true);
    assert.ok(Array.isArray(widgetsTsconfig.include));
    assert.equal(
      widgetsTsconfig.compilerOptions.allowImportingTsExtensions,
      true,
    );
  });

  it("ships all 10 co-located `.d.ts` seam files", () => {
    const expectedEngineDts = [
      "Renderer/Pass.d.ts",
      "Renderer/FeatureRendererKey.d.ts",
      "Scene/SceneMode.d.ts",
      "Scene/VoxelPrimitive.d.ts",
    ];
    const expectedCoreDts = [
      "DeveloperError.d.ts",
      "Cartographic.d.ts",
      "JulianDate.d.ts",
      "Matrix3.d.ts",
      "Ellipsoid.d.ts",
      "BoundingSphere.d.ts",
    ];
    for (const relPath of expectedEngineDts) {
      assert.equal(
        fs.existsSync(path.join(engineSourceDir, relPath)),
        true,
        `Missing expected engine declaration file: ${relPath}`,
      );
    }
    for (const relPath of expectedCoreDts) {
      assert.equal(
        fs.existsSync(path.join(coreSourceDir, relPath)),
        true,
        `Missing expected core declaration file: ${relPath}`,
      );
    }
  });
});

describe("Horizon 2 / Lane 2C — ES2024 `Promise.withResolvers` and `AbortSignal.any` polish", () => {
  it("resolves and rejects via `defer()` with `Promise.withResolvers` and fallback", async () => {
    const d1 = defer();
    d1.resolve(42);
    assert.equal(await d1.promise, 42);

    const d2 = defer();
    d2.reject(new Error("boom-native"));
    await assert.rejects(d2.promise, /boom-native/);

    const originalWithResolvers = Promise.withResolvers;
    try {
      Object.defineProperty(Promise, "withResolvers", {
        value: undefined,
        configurable: true,
        writable: true,
      });

      const d3 = defer();
      d3.resolve("fallback-ok");
      assert.equal(await d3.promise, "fallback-ok");

      const d4 = defer();
      d4.reject(new Error("boom-fallback"));
      await assert.rejects(d4.promise, /boom-fallback/);
    } finally {
      Object.defineProperty(Promise, "withResolvers", {
        value: originalWithResolvers,
        configurable: true,
        writable: true,
      });
    }
  });

  it("aborts `ResourceFetchTransport` via external `abortSignal` without calling `deferred.reject`", async () => {
    const originalFetch = globalThis.fetch;
    const originalAny = AbortSignal.any;

    async function runAbortCase() {
      let capturedSignal;
      globalThis.fetch = (...args) => {
        const init = args[1];
        capturedSignal = init.signal;
        return new Promise((...pArgs) => {
          const reject = pArgs[1];
          init.signal.addEventListener(
            "abort",
            () => {
              reject(new DOMException("Aborted", "AbortError"));
            },
            { once: true },
          );
        });
      };

      const extController = new AbortController();
      let rejectedCount = 0;
      let resolvedCount = 0;
      const deferredStub = {
        resolve() {
          resolvedCount++;
        },
        reject() {
          rejectedCount++;
        },
      };

      const handle = loadWithFetchTransport(
        "https://example.invalid/asset.bin",
        "arraybuffer",
        "GET",
        undefined,
        undefined,
        deferredStub,
        { abortSignal: extController.signal },
        undefined,
      );

      assert.equal(handle.isFetchTransport, true);
      assert.equal(capturedSignal, handle.signal);
      assert.equal(handle.signal.aborted, false);

      extController.abort("user-cancelled");
      await new Promise((r) => setTimeout(r, 10));

      assert.equal(handle.signal.aborted, true);
      assert.equal(rejectedCount, 0);
      assert.equal(resolvedCount, 0);
    }

    try {
      await runAbortCase();

      Object.defineProperty(AbortSignal, "any", {
        value: undefined,
        configurable: true,
        writable: true,
      });
      await runAbortCase();
    } finally {
      Object.defineProperty(AbortSignal, "any", {
        value: originalAny,
        configurable: true,
        writable: true,
      });
      globalThis.fetch = originalFetch;
    }
  });

  it("uses runtime ES2024 guards in `Core/defer.js` and `Core/ResourceFetchTransport.js` while keeping `WebGPURenderPipelineCache.ts` <= 999 lines", () => {
    const deferSrc = fs.readFileSync(
      path.join(engineSourceDir, "Core/defer.js"),
      "utf8",
    );
    const transportSrc = fs.readFileSync(
      path.join(engineSourceDir, "Core/ResourceFetchTransport.js"),
      "utf8",
    );
    const pipelineCacheSrc = fs.readFileSync(
      path.join(
        engineSourceDir,
        "Renderer/WebGPU/WebGPURenderPipelineCache.ts",
      ),
      "utf8",
    );
    const cacheLines =
      pipelineCacheSrc.split("\n").length -
      (pipelineCacheSrc.endsWith("\n") ? 1 : 0);
    assert.equal(deferSrc.includes("Promise.withResolvers"), true);
    assert.equal(transportSrc.includes("AbortSignal.any"), true);
    assert.equal(cacheLines <= 999, true);
  });
});

describe("Horizon 2 / Lane 2C — Context-keyed scene depth isolation across shared GPUDevice", () => {
  const SYMBOL_KEYS = [
    Symbol.for("cesium.webgpu.deviceDepthConfigs"),
    Symbol.for("cesium.webgpu.contextDepthConfigs"),
    Symbol.for("cesium.webgpu.activeDepthContextByDevice"),
  ];

  function clearDepthGlobalKeys() {
    for (const sym of SYMBOL_KEYS) {
      delete globalThis[sym];
    }
  }

  it("writes zero `Symbol.for` depth keys to `globalThis` for a default Forward-Z context", () => {
    const saved = new Map(
      SYMBOL_KEYS.filter((k) => k in globalThis).map((k) => [k, globalThis[k]]),
    );
    clearDepthGlobalKeys();

    try {
      const device = makeDepthCapableDevice("default-fwd-device");
      const ctx = makeInitializedContext(device);

      for (const sym of SYMBOL_KEYS) {
        assert.equal(
          sym in globalThis,
          false,
          `Default Forward-Z context must not create ${String(sym)} on globalThis`,
        );
      }
      assert.equal(getSceneDepthFormat(ctx), "depth24plus-stencil8");
      assert.equal(getSceneClearDepth(ctx), 1.0);
      ctx.destroy();
    } finally {
      clearDepthGlobalKeys();
      for (const [k, v] of saved) {
        globalThis[k] = v;
      }
    }
  });

  it("isolates Forward-Z then Reverse-Z contexts sharing one `GPUDevice` (Order 1)", () => {
    const saved = new Map(
      SYMBOL_KEYS.filter((k) => k in globalThis).map((k) => [k, globalThis[k]]),
    );
    clearDepthGlobalKeys();

    try {
      const sharedDevice = makeDepthCapableDevice("shared-order1");
      const ctxA = makeInitializedContext(sharedDevice, { useReverseZ: false });
      const ctxB = makeInitializedContext(sharedDevice, { useReverseZ: true });

      assert.equal(getSceneDepthFormat(ctxA), "depth24plus-stencil8");
      assert.equal(getSceneClearDepth(ctxA), 1.0);
      assert.equal(getSceneDepthFormat(ctxB), "depth32float-stencil8");
      assert.equal(getSceneClearDepth(ctxB), 0.0);

      const baseStencil = {
        format: "depth24plus-stencil8",
        depthCompare: "less-equal",
      };

      ctxA.beginFrame();
      assert.equal(getSceneDepthFormat(sharedDevice), "depth24plus-stencil8");
      assert.equal(getSceneClearDepth(sharedDevice), 1.0);
      assert.equal(
        resolveSceneDepthStencil(sharedDevice, baseStencil).depthCompare,
        "less-equal",
      );
      ctxA._canvasColorTouchedThisFrame = true;
      ctxA.endFrame();

      ctxB.beginFrame();
      assert.equal(getSceneDepthFormat(sharedDevice), "depth32float-stencil8");
      assert.equal(getSceneClearDepth(sharedDevice), 0.0);
      assert.equal(
        resolveSceneDepthStencil(sharedDevice, baseStencil).depthCompare,
        "greater-equal",
      );
      ctxB._canvasColorTouchedThisFrame = true;
      ctxB.endFrame();

      ctxA.destroy();
      assert.equal(getRegisteredContextDepthConfig(ctxA), undefined);
      ctxB.destroy();
      assert.equal(getRegisteredContextDepthConfig(ctxB), undefined);
    } finally {
      clearDepthGlobalKeys();
      for (const [k, v] of saved) {
        globalThis[k] = v;
      }
    }
  });

  it("isolates Reverse-Z then Forward-Z contexts sharing one `GPUDevice` (Order 2)", () => {
    const saved = new Map(
      SYMBOL_KEYS.filter((k) => k in globalThis).map((k) => [k, globalThis[k]]),
    );
    clearDepthGlobalKeys();

    try {
      const sharedDevice2 = makeDepthCapableDevice("shared-order2");
      const ctxB2 = makeInitializedContext(sharedDevice2, {
        useReverseZ: true,
      });
      const ctxA2 = makeInitializedContext(sharedDevice2, {
        useReverseZ: false,
      });

      const fwdReg = getRegisteredContextDepthConfig(ctxA2);
      assert.ok(
        fwdReg,
        "Order-2 Forward-Z context must stay explicitly registered",
      );
      assert.equal(fwdReg.reverseZ, false);
      assert.equal(fwdReg.depthFormat, "depth24plus-stencil8");

      assert.equal(getSceneDepthFormat(ctxB2), "depth32float-stencil8");
      assert.equal(getSceneClearDepth(ctxB2), 0.0);
      assert.equal(getSceneDepthFormat(ctxA2), "depth24plus-stencil8");
      assert.equal(getSceneClearDepth(ctxA2), 1.0);

      const baseStencil = {
        format: "depth24plus-stencil8",
        depthCompare: "less-equal",
      };

      ctxB2.beginFrame();
      assert.equal(getSceneDepthFormat(sharedDevice2), "depth32float-stencil8");
      assert.equal(getSceneClearDepth(sharedDevice2), 0.0);
      assert.equal(
        resolveSceneDepthStencil(sharedDevice2, baseStencil).depthCompare,
        "greater-equal",
      );
      ctxB2._canvasColorTouchedThisFrame = true;
      ctxB2.endFrame();

      ctxA2.beginFrame();
      assert.equal(getSceneDepthFormat(sharedDevice2), "depth24plus-stencil8");
      assert.equal(getSceneClearDepth(sharedDevice2), 1.0);
      assert.equal(
        resolveSceneDepthStencil(sharedDevice2, baseStencil).depthCompare,
        "less-equal",
      );
      ctxA2._canvasColorTouchedThisFrame = true;
      ctxA2.endFrame();

      ctxB2.destroy();
      assert.equal(getRegisteredContextDepthConfig(ctxB2), undefined);
      ctxA2.destroy();
      assert.equal(getRegisteredContextDepthConfig(ctxA2), undefined);
    } finally {
      clearDepthGlobalKeys();
      for (const [k, v] of saved) {
        globalThis[k] = v;
      }
    }
  });
});
