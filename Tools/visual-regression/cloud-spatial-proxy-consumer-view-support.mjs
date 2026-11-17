import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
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

const readerSource = current;
globalThis.GPUShaderStage = { COMPUTE: 4 };
globalThis.GPUBufferUsage = { UNIFORM: 1, COPY_DST: 2 };
globalThis.GPUTextureUsage = {
  TEXTURE_BINDING: 1,
  STORAGE_BINDING: 2,
  COPY_SRC: 4,
};

export async function load(mutate = (text) => text) {
  const result = await build({
    stdin: {
      resolveDir: readerSource,
      contents:
        'export * from "./WebGPUCloudSpatialProxyView.js";' +
        'export * from "./WebGPUCloudSpatialProxyQuery.js";' +
        'export * from "./WebGPUCloudSpatialProxy.js";' +
        'export {ShaderDefineHi as H,ShaderDefineExt as E} from "./WebGPUShaderDefines.js";' +
        'export {beginCloudCommandFrame} from "./WebGPUCloudCommandLedger.js";' +
        'export {cloudWeatherMaterialBytes} from "./WebGPUCloudWeatherMaterial.js";' +
        'export {cloudWorkBudgetStatistics} from "./WebGPUCloudWorkBudgets.js";' +
        'export {CloudInputMemory} from "./WebGPUCloudInputMemory.js";' +
        'export {snapshotCloudGpuMemory} from "./WebGPUCloudMemoryUsage.js";' +
        'export {CLOUD_QF_NOISE_BAKED,CLOUD_QF_HIGH_PRECISION,CLOUD_QF_PLANET_DENSITY,CLOUD_QF_MULTI_DECK} from "./WebGPUCloudTierPresets.js";',
    },
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
    plugins: [
      {
        name: "actual-staged-reader-and-producer",
        setup(b) {
          b.onResolve({ filter: /\.js$/ }, (args) => {
            if (args.path.endsWith("WebGPUShaderDefines.js"))
              return { path: registryProposal };
            if (args.path.includes("Shaders/")) {
              const name = path.basename(args.path, ".js") + ".wgsl";
              const chosen = shaderDirectories
                .map((dir) => path.join(dir, name))
                .find((p) => fs.existsSync(p));
              return {
                path: chosen
                  ? chosen
                  : path
                      .resolve(path.dirname(args.importer), args.path)
                      .replace(/\.js$/, ".wgsl"),
                namespace: "wgsl-source",
              };
            }
            if (
              args.importer &&
              args.importer !== "<stdin>" &&
              !staged.some((dir) => args.importer.startsWith(dir))
            )
              return;
            const name = path.basename(args.path, ".js") + ".ts";
            if (args.path.startsWith("./")) {
              for (const dir of staged) {
                const chosen = path.join(dir, name);
                if (fs.existsSync(chosen)) return { path: chosen };
              }
            }
            const target = path.resolve(current, args.path);
            const ts = target.replace(/\.js$/, ".ts");
            return { path: fs.existsSync(ts) ? ts : target };
          });
          b.onLoad({ filter: /.*/, namespace: "wgsl-source" }, (args) => ({
            contents: `export default ${JSON.stringify(fs.readFileSync(args.path, "utf8"))};`,
            loader: "js",
          }));
          b.onLoad(
            { filter: /WebGPUCloudSpatialProxy(?:View|Query)\.ts$/ },
            (args) => ({
              contents: mutate(
                fs.readFileSync(args.path, "utf8"),
                path.basename(args.path),
              ),
              loader: "ts",
            }),
          );
        },
      },
    ],
  });
  return import(
    `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`
  );
}

const march = composeRendererTemplate(
  "Renderer/WebGPU/WebGPUProceduralCloudRenderer.ts",
  "PROCEDURAL_CLOUDS_SOURCE",
  (relative) =>
    fs.readFileSync(
      path.join(root, "packages/engine/Source", relative),
      "utf8",
    ),
);
const existing = fs.readFileSync(fixturePath, "utf8");
const start = existing.indexOf("function device() {");
const end = existing.indexOf('test("real assembled');
assert.ok(
  start >= 0 && end > start,
  "the existing producer fixture remains extractable",
);
// eslint-disable-next-line no-new-func -- test harness executes the shipped source text it asserts on
const drivers = new Function(
  "api",
  "march",
  "assert",
  "tick",
  existing.slice(start, end) + "\nreturn {fixture,finish};",
);
const tick = () => new Promise((resolve) => setImmediate(resolve));
export function fixture(api, variant = "base") {
  const kit = drivers(api, march, assert, tick);
  const f = kit.fixture(api, variant);
  const create = f.d.createTexture;
  f.d.createTexture = (descriptor) => {
    const value = create(descriptor);
    const extent = descriptor.size;
    Object.assign(value, {
      dimension: descriptor.dimension ?? "2d",
      width: extent[0],
      height: extent[1] ?? 1,
      depthOrArrayLayers: extent[2] ?? 1,
      sampleCount: descriptor.sampleCount ?? 1,
      mipLevelCount: descriptor.mipLevelCount ?? 1,
    });
    return value;
  };
  f.finish = () => kit.finish(f);
  return f;
}

export function reader(api, f, retireOverride) {
  const retirements = [];
  const retire =
    retireOverride ??
    ((resource, success, failed) =>
      retirements.push({ resource, success, failed }));
  const view = new api.CloudSpatialProxyView(f.d, f.p, retire);
  const ack = () => {
    for (const item of retirements.splice(0)) {
      item.resource.destroy();
      item.success();
    }
  };
  return { view, retirements, ack };
}

export function owner(mode = "accept", duringAdmission) {
  const encoder = {};
  const callbacks = [];
  const value = {
    encoder,
    callbacks,
    calls: 0,
    enqueueAfterCommandEncoderSubmit(candidate, callback) {
      value.calls++;
      assert.equal(candidate, encoder, "only the exact encoder is registered");
      duringAdmission?.();
      if (mode === "throw") throw new Error("admission failed");
      if (mode === "reject") return false;
      if (mode === "early") {
        callback(true);
        return true;
      }
      callbacks.push(callback);
      return true;
    },
    settle(submitted = true) {
      for (const callback of callbacks) callback(submitted);
    },
  };
  return value;
}
export function queryUpload(f, binding) {
  const writes = f.d.uploads.filter((item) => item.buffer === binding.uniform);
  assert.equal(writes.length, 1, "a query epoch is uploaded exactly once");
  return [...new Float32Array(writes[0].bytes.buffer)];
}
