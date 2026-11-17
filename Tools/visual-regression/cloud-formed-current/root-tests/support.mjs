// @purpose Reuses actual engine loading and existing GPU fixtures for the combined Root/owner boundary.
// @status ACTIVE
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import {
  engine,
  detailedSource,
  read,
  root,
  gpu,
} from "../consumer-tests/support.mjs";
export { root, gpu };
const kit = await import(
  pathToFileURL(
    path.join(
      root,
      "Tools/visual-regression/cloud-spatial-proxy-root-support.mjs",
    ),
  )
);
export const settle = kit.settle;
let cached;
export function api(mutations = {}) {
  globalThis.GPUTextureUsage = {
    COPY_SRC: 1,
    COPY_DST: 2,
    TEXTURE_BINDING: 4,
    STORAGE_BINDING: 8,
    RENDER_ATTACHMENT: 16,
  };
  globalThis.GPUBufferUsage = {
    MAP_READ: 1,
    MAP_WRITE: 2,
    COPY_SRC: 4,
    COPY_DST: 8,
    INDEX: 16,
    VERTEX: 32,
    UNIFORM: 64,
    STORAGE: 128,
  };
  globalThis.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
  if (Object.keys(mutations).length === 0 && cached) return cached;
  const a = engine({ mutations });
  Object.assign(a, { H: a.ShaderDefineHi, E: a.ShaderDefineExt });
  for (const name of [
    "WebGPUCloudSpatialProxyRootAdapter",
    "WebGPUCloudSpatialProxyRootBridge",
    "WebGPUCloudSpatialProxyRootEpoch",
    "WebGPUCloudSpatialProxyRootOptions",
    "WebGPUCloudDensityMoments",
    "WebGPUCloudFormedNodePlan",
    "WebGPUCloudNoisePreparation",
    "WebGPUCloudSpatialProxyInputLayout",
    "WebGPUCloudMemoryUsage",
  ])
    Object.assign(a, a.load(gpu + name + ".ts"));
  Object.assign(
    a,
    a.load("packages/engine/Source/Scene/Weather/WeatherCloudMaterialCodec.ts"),
  );
  if (Object.keys(mutations).length === 0) cached = a;
  return a;
}
export async function fixture({
  mutations = {},
  formed = true,
  retire = "queued",
  geographic = false,
  typed = true,
} = {}) {
  const a = api(mutations),
    g = kit.gpuFixture(),
    attempts = [],
    submits = [];
  const submit = g.device.queue.submit.bind(g.device.queue);
  g.device.queue.submit = (b) => {
    submits.push(b);
    submit(b);
  };
  const retirement = (resource, done, failed) => {
    const r = { resource, done, failed, settled: false };
    attempts.push(r);
    if (retire === "immediate") {
      resource.destroy();
      r.settled = true;
      done();
    }
  };
  const baked = await kit.bakedNoise(a, g);
  const f = kit.requestFixture(a, g, baked, {
    width: 16,
    height: 8,
    typed,
    vertical: true,
    populations: true,
    geographic,
  });
  f.request.inputs.source = await detailedSource();
  f.request.data[43] = 0.5;
  f.request.data[46] = 1;
  f.request.data[64] = 1;
  f.request.data[65] = 1;
  f.request.data[72] = 100000;
  f.request.data[101] = 1;
  f.request.data[102] = 1;
  f.request.data[103] = 1;
  f.request.data.set([1000, 4000, 1000, 4000, 1000, 4000], 114);
  f.request.options.cloudSpatialProxyHeightSamples = 16;
  if (formed) {
    f.request.options.cloudSpatialProxyFormedMoments = true;
    f.request.options.cloudSpatialProxyFormedDomain = Object.freeze([
      0.92, 0.24, 0.12, 0.1,
    ]);
  }
  const epoch = new a.CloudSpatialProxyRootEpoch(),
    adapter = new a.CloudSpatialProxyRootAdapter(g.device, retirement),
    scope = {},
    viewKey = {};
  const callbacks = [],
    encoders = new Set();
  let number = 0;
  const context = {
    _device: g.device,
    resourceGeneration: 1,
    enqueueAfterCommandEncoderSubmit(encoder, callback) {
      if (!encoders.has(encoder)) return false;
      callbacks.push({ encoder, callback });
      return true;
    },
  };
  function capture(request = f.request, key = viewKey) {
    const r = epoch.capture(request);
    assert.ok(r, "base logical source epoch");
    return {
      request: r,
      noise: f.source,
      context,
      frame: { scope, number: number++ },
      viewKey: key,
      encoderCurrent: (e) => encoders.has(e),
    };
  }
  async function ready(key = viewKey) {
    for (let i = 0; i < 600; i++) {
      const selected = adapter.prepare(capture(f.request, key));
      if (selected) return selected;
      await settle();
    }
    assert.fail("actual RootAdapter did not select completed formed field");
  }
  function encoder() {
    const e = g.device.createCommandEncoder();
    encoders.add(e);
    return e;
  }
  function settleEncoders(submitted = false) {
    for (const c of callbacks.splice(0)) c.callback(submitted);
    encoders.clear();
  }
  function ack() {
    for (const r of attempts) {
      if (r.settled) continue;
      r.settled = true;
      r.resource.destroy();
      r.done();
    }
  }
  function drain() {
    for (let i = 0; i < 5; i++) {
      adapter.retryRetirement();
      ack();
    }
  }
  return {
    a,
    g,
    f,
    baked,
    attempts,
    submits,
    retirement,
    adapter,
    epoch,
    scope,
    viewKey,
    context,
    callbacks,
    encoders,
    capture,
    ready,
    encoder,
    settleEncoders,
    ack,
    drain,
  };
}
export function member(source, name) {
  const start = source.indexOf("  " + name + "("),
    open = source.indexOf("{", start);
  assert(start >= 0 && open > start);
  let depth = 1,
    i = open + 1;
  for (; i < source.length && depth; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}") depth--;
  }
  assert.equal(depth, 0);
  return source.slice(start, i);
}
// Counts the GPU resources a scenario creates from this call on.
export function countAllocations(f) {
  const count = { created: 0 };
  for (const method of ["createTexture", "createBuffer"]) {
    const create = f.g.device[method].bind(f.g.device);
    f.g.device[method] = (...args) => {
      count.created++;
      return create(...args);
    };
  }
  return count;
}
// Bytes the device work budget holds reserved for cloud owners.
export function reservedBytes(f) {
  return f.a.cloudWorkBudgetStatistics(f.g.device)?.reservedBytes ?? 0;
}
const rootRequire = createRequire(path.join(root, "package.json"));
const typescript = rootRequire("typescript");
function resolveImport(from, spec) {
  let p = path.posix.normalize(path.posix.join(path.posix.dirname(from), spec));
  if (
    p.endsWith(".js") &&
    !p.includes("/Shaders/") &&
    !fs.existsSync(path.join(root, p))
  ) {
    p = p.slice(0, -3) + ".ts";
  }
  return p;
}
// The renderer's static value-import closure: every module its load evaluates.
// Type-only imports are elided by the transpile, dynamic import() is not followed.
export function staticClosure(entry, mutations = {}) {
  const seen = new Set();
  const queue = [entry];
  while (queue.length) {
    const file = queue.shift();
    if (seen.has(file)) continue;
    seen.add(file);
    if (file.includes("/Shaders/")) continue;
    const output = typescript.transpileModule(read(file, { mutations }), {
      compilerOptions: {
        target: typescript.ScriptTarget.ES2022,
        module: typescript.ModuleKind.ESNext,
      },
    }).outputText;
    const parsed = typescript.createSourceFile(
      "module.js",
      output,
      typescript.ScriptTarget.ES2022,
    );
    for (const statement of parsed.statements) {
      const spec =
        (typescript.isImportDeclaration(statement) ||
          typescript.isExportDeclaration(statement)) &&
        statement.moduleSpecifier?.text;
      if (spec && spec.startsWith(".")) queue.push(resolveImport(file, spec));
    }
  }
  return [...seen].filter((file) => fs.existsSync(path.join(root, file)));
}
// Evaluates the entries as CommonJS and returns the modules whose top level ran.
// A dynamic import() compiles to Promise.resolve().then(() => require(...)), so a
// module the entries import eagerly (a top-level call of a function that awaits
// an import) evaluates its target on a later job. The list is therefore read
// only after the queued jobs have run: once the list has stayed the same for
// `quiet` consecutive macrotasks, at most `limit` of them.
export async function evaluatedModules(entries, mutations = {}) {
  const quiet = 5;
  const limit = 200;
  const cache = new Map();
  function load(relative) {
    if (cache.has(relative)) return cache.get(relative).exports;
    if (relative.endsWith(".wgsl")) {
      cache.set(relative, {
        exports: { default: read(relative, { mutations }), __esModule: true },
      });
      return cache.get(relative).exports;
    }
    const module = { exports: {} };
    cache.set(relative, module);
    const compiled = typescript.transpileModule(read(relative, { mutations }), {
      compilerOptions: {
        target: typescript.ScriptTarget.ES2022,
        module: typescript.ModuleKind.CommonJS,
        esModuleInterop: true,
      },
    });
    const dependency = (spec) => {
      if (!spec.startsWith(".")) return rootRequire(spec);
      const p = resolveImport(relative, spec);
      return p.includes("/Shaders/") ? load(p.slice(0, -3) + ".wgsl") : load(p);
    };
    // eslint-disable-next-line no-new-func -- test harness executes the shipped source text it asserts on
    new Function("require", "module", "exports", compiled.outputText)(
      dependency,
      module,
      module.exports,
    );
    return module.exports;
  }
  const listed = () =>
    [...cache.keys()].filter((file) => !file.endsWith(".wgsl"));
  for (const entry of entries) load(entry);
  let count = listed().length;
  let stable = 0;
  for (let tick = 0; tick < limit && stable < quiet; tick++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    const next = listed().length;
    stable = next === count ? stable + 1 : 0;
    count = next;
  }
  assert.ok(stable >= quiet, "the evaluated module list stopped growing");
  return listed();
}
