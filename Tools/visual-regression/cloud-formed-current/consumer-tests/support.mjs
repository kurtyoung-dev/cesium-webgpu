// @purpose Loads exact consumer proposal or live Source and reuses the existing GPU fixture for regional consumer checks.
// @status ACTIVE
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
Error.stackTraceLimit = 0;
const here = path.dirname(fileURLToPath(import.meta.url));
function discover() {
  let p = here;
  for (;;) {
    if (fs.existsSync(path.join(p, "packages/engine/Source"))) return p;
    const n = path.dirname(p);
    if (n === p) throw Error("repository root missing");
    p = n;
  }
}
export const root = path.resolve(
  process.env.CLOUD_R6_CURRENT_REPO_ROOT || discover(),
);
const require = createRequire(path.join(root, "package.json"));
const ts = require("typescript");
export const dependencies = new Map();
const mapFile =
  process.env.CLOUD_R6_CURRENT_OVERRIDES ||
  process.env.CLOUD_FORMED_CONSUMER_OVERRIDES;
const overrides = mapFile
  ? JSON.parse(fs.readFileSync(path.resolve(root, mapFile), "utf8"))
  : {};
const overlayDir = process.env.CLOUD_FORMED_CONSUMER_SOURCE_DIR;
export function read(relative, { base = false, mutations = {} } = {}) {
  const directoryFile = overlayDir && path.join(overlayDir, relative);
  const overlay =
    !base &&
    (overrides[relative] ||
      (directoryFile && fs.existsSync(directoryFile)
        ? directoryFile
        : undefined));
  const file = overlay
    ? path.resolve(root, overlay)
    : path.join(root, relative);
  const b = fs.readFileSync(file);
  dependencies.set(file, {
    path: path.relative(root, file).replaceAll("\\", "/"),
    bytes: b.length,
    sha256: createHash("sha256").update(b).digest("hex"),
  });
  const text = b.toString("utf8").replace(/\r\n/g, "\n");
  return mutations[relative] ? mutations[relative](text) : text;
}
export const gpu = "packages/engine/Source/Renderer/WebGPU/";
export const shader =
  "packages/engine/Source/Shaders/WebGPU/Environment/CloudFormedNodeQuery.wgsl";
export function engine({ base = false, mutations = {} } = {}) {
  const cache = new Map();
  function load(relative) {
    if (cache.has(relative)) return cache.get(relative).exports;
    if (relative.endsWith(".wgsl"))
      return { default: read(relative, { base, mutations }), __esModule: true };
    const source = read(relative, { base, mutations }),
      module = { exports: {} };
    cache.set(relative, module);
    const compiled = ts.transpileModule(source, {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
        esModuleInterop: true,
      },
    });
    function requireModule(spec) {
      if (!spec.startsWith(".")) return require(spec);
      let p = path.posix.normalize(
        path.posix.join(path.posix.dirname(relative), spec),
      );
      if (p.includes("/Shaders/") && p.endsWith(".js"))
        return load(p.slice(0, -3) + ".wgsl");
      if (p.endsWith(".js") && !fs.existsSync(path.join(root, p)))
        p = p.slice(0, -3) + ".ts";
      if (
        p.endsWith(".js") &&
        (overrides[p.slice(0, -3) + ".ts"] ||
          (overlayDir &&
            fs.existsSync(path.join(overlayDir, p.slice(0, -3) + ".ts"))))
      )
        p = p.slice(0, -3) + ".ts";
      return load(p);
    }
    // eslint-disable-next-line no-new-func -- test harness executes the shipped source text it asserts on
    new Function("require", "module", "exports", compiled.outputText)(
      requireModule,
      module,
      module.exports,
    );
    return module.exports;
  }
  const defines = load(gpu + "WebGPUShaderDefines.ts"),
    presets = load(gpu + "WebGPUCloudTierPresets.ts");
  return {
    load,
    ...defines,
    ...presets,
    ...load(gpu + "WebGPUCloudSpatialProxyQuery.ts"),
    ...load(gpu + "WebGPUCloudSpatialProxyConsumerProgram.ts"),
    ...load(gpu + "WebGPUCloudSpatialProxyView.ts"),
    ...load(gpu + "WebGPUCloudSpatialProxy.ts"),
    ...(!base ? load(gpu + "WebGPUCloudFormedMoments.ts") : {}),
    ...load(gpu + "WebGPUCloudSpatialProxyRequest.ts"),
    ...load(gpu + "WebGPUCloudWeatherMaterial.ts"),
    ...load(gpu + "WebGPUCloudCommandLedger.ts"),
    ...load(gpu + "WebGPUCloudWorkBudgets.ts"),
  };
}
export async function detailedSource(options = {}) {
  const mod = await import(
    pathToFileURL(
      path.join(root, "Tools/visual-regression/lib/engine-shader-source.mjs"),
    )
  );
  return mod.composeRendererTemplate(
    "Renderer/WebGPU/WebGPUProceduralCloudRenderer.ts",
    "PROCEDURAL_CLOUDS_SOURCE",
    (p) => read("packages/engine/Source/" + p, options),
  );
}
export async function fixture(api, variant = "population") {
  const original = read(
    "Tools/visual-regression/cloud-spatial-proxy-producer.spec.mjs",
  );
  const start = original.indexOf("function device() {"),
    end = original.indexOf('test("real assembled');
  assert.ok(start >= 0 && end > start, "existing producer fixture anchors");
  const api2 = { ...api, H: api.ShaderDefineHi, E: api.ShaderDefineExt };
  const march = await detailedSource(),
    tick = () => new Promise((r) => setImmediate(r));
  // eslint-disable-next-line no-new-func -- test harness executes the shipped source text it asserts on
  const drivers = new Function(
    "api",
    "march",
    "assert",
    "tick",
    original.slice(start, end) + "\nreturn {fixture};",
  );
  const f = drivers(api2, march, assert, tick).fixture(api2, variant);
  return f;
}
export function installGpuConstants() {
  globalThis.GPUShaderStage = { COMPUTE: 4, FRAGMENT: 2, VERTEX: 1 };
  globalThis.GPUBufferUsage = { UNIFORM: 1, COPY_DST: 2, STORAGE: 4 };
  globalThis.GPUTextureUsage = {
    TEXTURE_BINDING: 1,
    STORAGE_BINDING: 2,
    COPY_SRC: 4,
  };
}
export function attachFormed(api, f, domain = [0.92, 0.24, 0.12, 0.1]) {
  const raw = Object.freeze([...domain]);
  f.r.options.cloudSpatialProxyFormedMoments = true;
  f.r.options.cloudSpatialProxyFormedDomain = raw;
  f.r.options.cloudSpatialProxyHeightSamples = 16;
  const owner = new api.CloudFormedMomentsOwner(f.d, (resource, done, failed) =>
    f.pending.push({ resource, success: done, failed }),
  );
  const publication = owner.prepare(f.r, { domain: raw }, f.context);
  assert.ok(publication, "real typed formed recipe captured from base request");
  f.r = { ...f.r, inputs: { ...f.r.inputs, formedMoments: publication } };
  return { owner, publication, domain: publication.domain, rawDomain: raw };
}
export function outputBoundary(api, f) {
  const source = api.captureCloudSpatialProxyRequest(f.r);
  assert.ok(source, "actual enriched source snapshot");
  const layers = source.layers,
    width = source.width;
  const texture = {
    dimension: "2d",
    format: "rgba32float",
    sampleCount: 1,
    width,
    height: width / 2,
    depthOrArrayLayers: layers,
    mipLevelCount: Math.log2(width) + 1,
    usage: GPUTextureUsage.TEXTURE_BINDING,
  };
  const view = { texture, dimension: "2d-array" };
  let references = 0,
    encoderReferences = 0;
  f.p.acquire = () => {
    let released = false;
    references++;
    return {
      source,
      texture,
      view,
      levels: texture.mipLevelCount,
      index: 0,
      current: () => !released && source.current(),
      release() {
        if (!released) {
          released = true;
          references--;
        }
      },
      retainForEncoder(owner, encoder) {
        if (released || !source.current()) return false;
        let done = false;
        encoderReferences++;
        const release = () => {
          if (!done) {
            done = true;
            encoderReferences--;
          }
        };
        try {
          if (owner.enqueueAfterCommandEncoderSubmit(encoder, () => release()))
            return true;
        } catch {}
        release();
        return false;
      },
    };
  };
  return {
    source,
    texture,
    get references() {
      return references;
    },
    get encoderReferences() {
      return encoderReferences;
    },
  };
}
export function reader(api, f) {
  const retired = [];
  const view = new api.CloudSpatialProxyView(
    f.d,
    f.p,
    (resource, done, failed) => retired.push({ resource, done, failed }),
  );
  return {
    view,
    retired,
    ack() {
      for (const r of retired.splice(0)) {
        r.resource.destroy();
        r.done();
      }
    },
  };
}
export function encoderOwner(mode = "accept") {
  const encoder = {},
    callbacks = [];
  return {
    encoder,
    callbacks,
    enqueueAfterCommandEncoderSubmit(candidate, callback) {
      if (candidate !== encoder) return false;
      if (mode === "reject") return false;
      if (mode === "early") {
        callback(true);
        return true;
      }
      callbacks.push(callback);
      return true;
    },
    settle(value = true) {
      for (const cb of callbacks) cb(value);
    },
  };
}
export async function shaderRuntime(text = read(shader), globals = {}) {
  const r = await import(
    pathToFileURL(
      path.join(
        root,
        "Tools/visual-regression/cloud-spatial-proxy-consumer-wgsl-eval.mjs",
      ),
    )
  );
  const functions = globals.__functions || {};
  const names = [...text.matchAll(/\bfn\s+(\w+)\s*\(/g)].map((x) => x[1]);
  const env = {
    __round: Math.fround,
    ...globals,
    __functions: { ...functions },
  };
  r.runtime(text, env, names);
  return { ...r, functions: env.__functions, env };
}
export function census() {
  return [...dependencies.values()].sort((a, b) =>
    a.path.localeCompare(b.path),
  );
}
