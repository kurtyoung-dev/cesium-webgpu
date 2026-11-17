import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
export { fixture } from "./cloud-spatial-proxy-consumer-view-support.mjs";
import { composeRendererTemplate } from "./lib/engine-shader-source.mjs";
const fileHere = path.dirname(fileURLToPath(import.meta.url));
const overlay = process.env.CESIUM_CLOUD_PROXY_TEST_OVERLAY
  ? JSON.parse(
      fs.readFileSync(process.env.CESIUM_CLOUD_PROXY_TEST_OVERLAY, "utf8"),
    )
  : null;
export const root = overlay?.root ?? path.resolve(fileHere, "../..");
const current = path.join(root, "packages/engine/Source/Renderer/WebGPU");
const staged = overlay?.sourceDirectories ?? [current];
const shaderDirectories = overlay?.shaderDirectories ?? [
  path.join(root, "packages/engine/Source/Shaders/WebGPU/Environment"),
  path.join(root, "packages/engine/Source/Shaders/WebGPU/Compute"),
];
const registryProposal =
  overlay?.registry ?? path.join(current, "WebGPUShaderDefines.ts");
const fixturePath =
  overlay?.producerFixture ??
  path.join(
    root,
    "Tools/visual-regression/cloud-spatial-proxy-producer.spec.mjs",
  );
const source = current;
export const here = overlay?.artifacts ?? fileHere;
export const captureArtifacts = Boolean(overlay?.artifacts);
globalThis.GPUShaderStage = { FRAGMENT: 2, VERTEX: 1, COMPUTE: 4 };
const dependencies = new Map();
let captured = false;
function record(absolute) {
  const bytes = fs.readFileSync(absolute);
  dependencies.set(path.relative(root, absolute), {
    path: path.relative(root, absolute),
    bytes: bytes.length,
    sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
  });
  return bytes.toString("utf8");
}
export const march = composeRendererTemplate(
  "Renderer/WebGPU/WebGPUProceduralCloudRenderer.ts",
  "PROCEDURAL_CLOUDS_SOURCE",
  (relative) => record(path.join(root, "packages/engine/Source", relative)),
);
export async function load(mutate = (text) => text) {
  const result = await build({
    stdin: {
      resolveDir: source,
      contents:
        'export * from "./WebGPUCloudSpatialProxyConsumerProgram.js";' +
        'export * from "./WebGPUCloudSpatialProxyQuery.js";' +
        'export * from "./WebGPUCloudSpatialProxy.js";' +
        'export {ShaderDefineHi as H,ShaderDefineExt as E} from "./WebGPUShaderDefines.js";' +
        'export {cloudWeatherMaterialBytes} from "./WebGPUCloudWeatherMaterial.js";' +
        'export {beginCloudCommandFrame} from "./WebGPUCloudCommandLedger.js";' +
        'export {CLOUD_QF_NOISE_BAKED,CLOUD_QF_HIGH_PRECISION,CLOUD_QF_PLANET_DENSITY,CLOUD_QF_MULTI_DECK} from "./WebGPUCloudTierPresets.js";',
    },
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
    metafile: true,
    plugins: [
      {
        name: "actual-staged-consumer",
        setup(b) {
          b.onResolve({ filter: /\.js$/ }, (a) => {
            if (a.path.endsWith("WebGPUShaderDefines.js"))
              return { path: registryProposal };
            if (a.path.includes("Shaders/")) {
              const name = path.basename(a.path, ".js") + ".wgsl";
              const found = shaderDirectories
                .map((dir) => path.join(dir, name))
                .find((p) => fs.existsSync(p));
              return {
                path:
                  found ??
                  path
                    .resolve(path.dirname(a.importer), a.path)
                    .replace(/\.js$/, ".wgsl"),
                namespace: "wgsl",
              };
            }
            if (
              a.importer &&
              a.importer !== "<stdin>" &&
              !staged.some((dir) => a.importer.startsWith(dir))
            )
              return;
            const name = path.basename(a.path, ".js") + ".ts";
            if (a.path.startsWith("./"))
              for (const dir of staged) {
                const found = path.join(dir, name);
                if (fs.existsSync(found)) return { path: found };
              }
            const found = path.resolve(current, a.path),
              ts = found.replace(/\.js$/, ".ts");
            return { path: fs.existsSync(ts) ? ts : found };
          });
          b.onLoad({ filter: /.*/, namespace: "wgsl" }, (a) => ({
            contents:
              "export default " +
              JSON.stringify(
                mutate(fs.readFileSync(a.path, "utf8"), path.basename(a.path)),
              ) +
              ";",
            loader: "js",
          }));
          b.onLoad(
            { filter: /WebGPUCloudSpatialProxyConsumerProgram\.ts$/ },
            (a) => ({
              contents: mutate(
                fs.readFileSync(a.path, "utf8"),
                path.basename(a.path),
              ),
              loader: "ts",
            }),
          );
        },
      },
    ],
  });
  if (!captured && overlay?.artifacts) {
    captured = true;
    for (const input of Object.keys(result.metafile.inputs)) {
      if (input !== "<stdin>")
        record(path.resolve(input.replace(/^wgsl:/, "")));
    }
    record(fixturePath);
    for (const input of [
      "cloud-spatial-proxy-consumer-view-support.mjs",
      "cloud-spatial-proxy-consumer-wgsl-eval.mjs",
      "cloud-spatial-proxy-consumer-shader-support.mjs",
      "cloud-spatial-proxy-consumer-shader.spec.mjs",
    ])
      record(path.join(fileHere, input));
    fs.writeFileSync(
      path.join(here, "tested-installable-dependencies.json"),
      JSON.stringify([...dependencies.values()], null, 2),
    );
  }
  return import(
    "data:text/javascript;base64," +
      Buffer.from(result.outputFiles[0].text).toString("base64")
  );
}
export async function naga() {
  const directory = path.join(
    root,
    "packages/engine/Source/ThirdParty/naga-wasm",
  );
  const result = await import(
    new URL("file:///" + directory.replaceAll("\\", "/") + "/naga_wasm.js")
  );
  await result.default({
    module_or_path: fs.readFileSync(path.join(directory, "naga_wasm_bg.wasm")),
  });
  return result;
}
