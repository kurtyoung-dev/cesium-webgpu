import awaitlessAssert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { build } from "esbuild";

export async function loadContextFeatureCleanup(overrides = {}) {
  const directory = path.resolve("packages/engine/Source/Renderer/WebGPU");
  const result = await build({
    stdin: {
      contents: [
        'export { GraphicsContext } from "../GraphicsContext.js";',
        'export { WebGPUContext } from "./WebGPUContext.js";',
        'export { registerWebGPUFeatureRenderers } from "./WebGPUFeatureRenderers.js";',
        'export { default as FeatureRendererKey } from "../FeatureRendererKey.js";',
        'export { WebGPUDevicePool } from "./WebGPUDevicePool.js";',
        'export { CloudTypedWeather } from "./WebGPUCloudTypedWeather.js";',
        'export { ensureCloudCache, destroyProceduralCloudResources, destroyCloudContextResources, beginCloudFrameAttempt, prepareCloudFrameAndEncodeMask, setCloudTransmittanceCapture, completePreparedCloudMask } from "./WebGPUProceduralCloudRenderer.js";',
      ].join("\n"),
      resolveDir: directory,
      sourcefile: "ContextFeatureCleanupHarness.ts",
      loader: "ts",
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    plugins: [
      {
        name: "context-cleanup-source",
        setup(api) {
          api.onResolve({ filter: /\/Shaders\// }, (args) => ({
            path: args.path,
            namespace: "shader-text",
          }));
          api.onLoad({ filter: /.*/, namespace: "shader-text" }, () => ({
            contents: 'export default "";',
            loader: "js",
          }));
          api.onLoad(
            {
              filter:
                /GraphicsContext\.ts$|WebGPUFeatureRenderers\.ts$|FeatureRendererContextCleanup\.ts$/,
            },
            (args) => {
              const before = fs
                .readFileSync(args.path, "utf8")
                .replace(/\r\n/g, "\n");
              const mutate = overrides[path.basename(args.path)];
              return {
                contents: mutate ? mutate(before) : before,
                loader: "ts",
              };
            },
          );
        },
      },
    ],
  });
  return import(
    "data:text/javascript;base64," +
      Buffer.from(result.outputFiles[0].text).toString("base64")
  );
}
export function makeCleanupFixture(engine) {
  const kit = fs
    .readFileSync(
      "Tools/visual-regression/webgpu-cloud-godray-current-mask-order.spec.mjs",
      "utf8",
    )
    .replace(/\r\n/g, "\n");
  const body = kit.slice(
    kit.indexOf("let nextId = 0;"),
    kit.indexOf("function installActualContextContract("),
  );
  // eslint-disable-next-line no-new-func -- test harness executes the shipped source text it asserts on
  const fixture = new Function("assert", body + "\nreturn makeCloudFixture();")(
    awaitlessAssert,
  );
  const context = new engine.GraphicsContext();
  Object.defineProperties(
    context,
    Object.getOwnPropertyDescriptors(fixture.context),
  );
  Object.setPrototypeOf(context, engine.WebGPUContext.prototype);
  delete context.scheduleCloudResourceDestroy;
  delete context.enqueueAfterCommandEncoderSubmit;
  Object.assign(context, {
    _afterCommandEncoderSubmitCallbacks: new Map(),
    _commandEncoderSubmitCallbacksDraining: false,
    _afterFrameSubmitCallbacks: [],
    _pendingTextureDestroys: [],
    _pendingTextureMipJobs: [],
    _pendingTextureMipJobKeys: new WeakMap(),
    _isDestroyed: false,
    _terminallyLost: false,
    _gpuCullerByFrustum: new Map(),
    _gpuCullerByCascade: new Map(),
    _gpuCullerByFrustumInitializing: new Set(),
    _gpuCullerByCascadeInitializing: new Set(),
    _environmentDemandRegistry: { reset() {} },
    _environmentRefreshCoordinator: { reset() {} },
    _environmentRefreshScheduler: { reset() {} },
    _shaderCache: { destroy() {} },
    _textureCache: {},
    _bufferPool: new Map(),
    _samplerCache: new Map(),
    _bindGroupLayoutCache: new Map(),
    _bindGroupCache: new Map(),
    _deviceInvalidationBus: { clear() {} },
    _cacheRegistry: { clear() {} },
    _featureFlags: new Set(),
    _hdrFallbackListeners: new Set(),
    _shadowReceiveUniformRefreshSet: new Set(),
    _gl: {
      destroyCompatibilityTextureHandles() {},
      destroyCompatibilityBufferHandles() {},
    },
    _unregisterFromRegistry() {},
    _submitPendingTextureMipJobs() {},
    log(level, message) {
      fixture.cleanupErrors.push({ level, message });
    },
  });
  context._device.destroy = () => {
    fixture.deviceDestroyed = (fixture.deviceDestroyed ?? 0) + 1;
  };
  fixture.cleanupErrors = [];
  context._context.unconfigure = () => {};
  fixture.context = context;
  fixture.frameState.context = context;
  engine.registerWebGPUFeatureRenderers(context);
  return fixture;
}
