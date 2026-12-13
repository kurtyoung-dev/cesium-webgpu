// @purpose Executes actual staged renderer and RootBridge in the existing startup GPU recorder.
// @status ACTIVE
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { root, read, dependencies } from "../consumer-tests/support.mjs";
export { root, dependencies };
const require = createRequire(path.join(root, "package.json"));
const { build } = require("esbuild");
const { bundle } = await import(
  pathToFileURL(
    path.join(root, "Tools/visual-regression/lib/engine-stub-bundler.mjs"),
  )
);
const startupPath =
  "Tools/visual-regression/cloud-march-startup-test-support.mjs";
let startupText = read(startupPath);
const rootMatch = /const root = path\.resolve\([\s\S]*?\n\);/;
assert.equal(
  [...startupText.matchAll(new RegExp(rootMatch.source, "g"))].length,
  1,
);
startupText = startupText.replace(
  rootMatch,
  "const root = " + JSON.stringify(root) + ";",
);
startupText = startupText.replace(
  /from "(\.\/[^"]+)"/g,
  (_m, spec) =>
    "from " +
    JSON.stringify(
      pathToFileURL(path.resolve(root, "Tools/visual-regression", spec)).href,
    ),
);
assert.equal(
  startupText.split("const fixture = makeCloudFixture();").length,
  2,
);
startupText = startupText.replace(
  "const fixture = makeCloudFixture();",
  "const fixture = makeCleanupFixture(engine);",
);
let cleanupText = read(
  "Tools/visual-regression/cloud-context-feature-cleanup.support.mjs",
);
const fixtureRelative =
  "Tools/visual-regression/webgpu-cloud-godray-current-mask-order.spec.mjs";
assert.equal(cleanupText.split(JSON.stringify(fixtureRelative)).length, 2);
cleanupText = cleanupText.replace(
  JSON.stringify(fixtureRelative),
  JSON.stringify(path.join(root, fixtureRelative)),
);
cleanupText = cleanupText.replace(
  'from "esbuild";',
  "from " +
    JSON.stringify(pathToFileURL(require.resolve("esbuild")).href) +
    ";",
);
const cleanupURL =
  "data:text/javascript;base64," + Buffer.from(cleanupText).toString("base64");
startupText =
  "import {makeCleanupFixture} from " +
  JSON.stringify(cleanupURL) +
  ";\n" +
  startupText;
for (const dependency of [
  fixtureRelative,
  "Tools/visual-regression/cloud-noise-async-test-support.mjs",
  "Tools/visual-regression/lib/engine-stub-bundler.mjs",
])
  read(dependency);
const runCall = `return engine.executeProceduralClouds(
        fixture.context,
        fixture.frameState,
        fixture.color,
        fixture.depth,
        fixture.output,
        nextConfig,
      );`;
assert.equal(
  startupText.split(runCall).length,
  2,
  "one existing startup entry call",
);
startupText = startupText.replace(
  runCall,
  `const view = { get effectiveContext() { return fixture.context; } };
      const plan = Object.freeze({frameNumber: fixture.frameState.frameNumber, view});
      const attempt = engine.beginCloudFrameAttempt(fixture.context, fixture.frameState, plan);
      const outcome = engine.prepareCloudFrameAndEncodeMask(fixture.context, fixture.frameState, attempt, fixture.color, fixture.depth, nextConfig, false);
      try {
        engine.completePreparedCloudMask(outcome);
        return engine.executePreparedCloudFrame(fixture.context, fixture.frameState, fixture.color, fixture.depth, fixture.output, outcome);
      } finally { engine.cancelPreparedCloudFrame(outcome); }`,
);
assert.equal(startupText.split("fixture.submitEncoder(encoder);").length, 2);
startupText = startupText.replace(
  "fixture.submitEncoder(encoder);",
  "fixture.submitEncoder(encoder); fixture.context._drainCommandEncoderSubmitCallbacks(encoder, false);",
);
const startup = await import(
  "data:text/javascript;base64," + Buffer.from(startupText).toString("base64")
);
export const gpu = "packages/engine/Source/Renderer/WebGPU/";
export async function loadRenderer(mutate = (s) => s) {
  const mapFile = process.env.CLOUD_R6_CURRENT_OVERRIDES;
  const map = mapFile
    ? JSON.parse(fs.readFileSync(path.resolve(root, mapFile), "utf8"))
    : {};
  const sourceRoot = path.join(root, "packages/engine/Source");
  const names = [
    "executeProceduralClouds",
    "ensureCloudCache",
    "destroyProceduralCloudResources",
    "beginCloudFrameAttempt",
    "prepareCloudFrameAndEncodeMask",
    "executePreparedCloudFrame",
    "completePreparedCloudMask",
    "cancelPreparedCloudFrame",
  ];
  const source = [
    `export { ${names.join(", ")} } from "./WebGPUProceduralCloudRenderer.js";`,
    'export { CloudSpatialProxyRootBridge } from "./WebGPUCloudSpatialProxyRootBridge.js";',
    'export { GraphicsContext } from "../GraphicsContext.js";',
    'export { WebGPUContext } from "./WebGPUContext.js";',
    'export { registerWebGPUFeatureRenderers } from "./WebGPUFeatureRenderers.js";',
  ].join("\n");
  // This is the existing context-cleanup loader's real-source seam, extended
  // narrowly to select explicit canonical overrides and raw shader text.
  // No engine classes or cloud preparation functions are replaced.
  const result = await build({
    stdin: {
      contents: source,
      resolveDir: path.join(root, gpu),
      sourcefile: "RendererFormedTransportHarness.ts",
      loader: "ts",
    },
    bundle: true,
    write: false,
    format: "esm",
    target: "es2022",
    platform: "node",
    logLevel: "silent",
    plugins: [
      {
        name: "actual-formed-transport-source",
        setup(api) {
          api.onResolve({ filter: /./ }, (args) => {
            if (!args.path.startsWith(".") && !path.isAbsolute(args.path))
              return undefined;
            let file = path.resolve(args.resolveDir, args.path);
            if (!file.startsWith(sourceRoot + path.sep)) return undefined;
            const relative = path.relative(root, file).replaceAll("\\", "/");
            if (relative.includes("/Shaders/") && relative.endsWith(".js")) {
              const raw =
                relative.slice(0, -3) +
                (relative.includes("/Shaders/WebGPU/") ? ".wgsl" : ".glsl");
              if (
                Object.hasOwn(map, raw) ||
                fs.existsSync(path.join(root, raw))
              )
                return {
                  path: path.join(root, raw),
                  namespace: "actual-shader",
                };
            }
            if (
              relative.endsWith(".js") &&
              (Object.hasOwn(map, relative.slice(0, -3) + ".ts") ||
                !fs.existsSync(file))
            )
              file = file.slice(0, -3) + ".ts";
            return { path: file };
          });
          api.onLoad({ filter: /./, namespace: "actual-shader" }, (args) => ({
            contents:
              "export default " +
              JSON.stringify(
                read(path.relative(root, args.path).replaceAll("\\", "/")),
              ) +
              ";",
            loader: "js",
          }));
          api.onLoad({ filter: /\.[jt]s$/ }, (args) => {
            if (!args.path.startsWith(sourceRoot + path.sep)) return undefined;
            const relative = path
              .relative(root, args.path)
              .replaceAll("\\", "/");
            let contents = read(relative);
            if (
              relative === gpu + "WebGPUProceduralCloudRenderer.ts" ||
              relative === gpu + "WebGPUCloudRegionalAndWeatherTextures.ts" ||
              (mutate.length >= 2 &&
                relative === gpu + "WebGPUCloudFrameUniformPacker.ts")
            )
              contents = mutate(contents, path.basename(args.path));
            return {
              contents,
              loader: args.path.endsWith(".ts") ? "ts" : "js",
              resolveDir: path.dirname(args.path),
            };
          });
        },
      },
    ],
  });
  // Execute the closed actual graph through the same shared test bundler.
  // The prebundle resolves every engine dependency; generic proxy stubs are
  // not used for any engine module in this transport witness.
  const api = await bundle({
    path: path.join(root, gpu, "RendererFormedTransportClosed.mjs"),
    source: result.outputFiles[0].text,
    real: [],
  });
  return {
    api,
    make(config = {}) {
      return startup.makeStartupFixture(api, config, { renderReady: true });
    },
    settle: startup.flushPromises,
  };
}
export function once(source, before, after) {
  assert.equal(
    source.split(before).length,
    2,
    "unique renderer transport mutant",
  );
  return source.replace(before, after);
}
