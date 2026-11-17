// @purpose Bundles real context destruction methods with shader imports stubbed.
// @status ACTIVE
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const context = fileURLToPath(
  new URL(
    "../../packages/engine/Source/Renderer/WebGPU/WebGPUContext.ts",
    import.meta.url,
  ),
);
const helper = fileURLToPath(
  new URL(
    "../../packages/engine/Source/Renderer/WebGPU/WebGPUDeferredResourceDestroy.ts",
    import.meta.url,
  ),
);

export async function loadContext(mutate = (source) => source, contextSource) {
  const result = await build({
    entryPoints: [context],
    bundle: true,
    format: "esm",
    target: "es2022",
    write: false,
    logLevel: "silent",
    plugins: [
      {
        name: "ack-source-fixture",
        setup(builder) {
          builder.onResolve({ filter: /\/Shaders\// }, (args) => ({
            path: args.path,
            namespace: "shader-fixture",
          }));
          builder.onLoad({ filter: /.*/, namespace: "shader-fixture" }, () => ({
            contents: 'export default "";',
            loader: "js",
          }));
          builder.onLoad(
            { filter: /WebGPUDeferredResourceDestroy\.ts$/ },
            () => ({
              contents: mutate(fs.readFileSync(helper, "utf8")),
              loader: "ts",
            }),
          );
          if (contextSource)
            builder.onLoad({ filter: /WebGPUContext\.ts$/ }, () => ({
              contents: contextSource,
              loader: "ts",
            }));
        },
      },
    ],
  });
  return (
    await import(
      `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`
    )
  ).WebGPUContext;
}

export function makeContext(Context, { failSubmit = false } = {}) {
  const events = [];
  let resolve, reject;
  const done = new Promise((a, b) => {
    resolve = a;
    reject = b;
  });
  const ctx = Object.create(Context.prototype);
  Object.assign(ctx, {
    _device: {
      queue: {
        submit() {
          events.push("submit");
          if (failSubmit) throw new Error("submit failed");
        },
        onSubmittedWorkDone() {
          events.push("work-done-request");
          return done;
        },
      },
    },
    _pendingTextureDestroys: [],
    _isDestroyed: false,
    _terminallyLost: false,
    _currentCommandEncoder: {
      finish() {
        events.push("finish");
        return {};
      },
    },
    _currentRenderPassEncoder: null,
    _currentTextureView: null,
    _afterFrameSubmitCallbacks: [],
    _afterCommandEncoderSubmitCallbacks: new Map(),
    _pendingTextureMipJobs: [],
    _pendingTextureMipJobKeys: new WeakMap(),
    log() {
      events.push("callback-error");
    },
  });
  return { ctx, events, resolve, reject };
}
