// @purpose Reads actual formed-law Source with explicit portable overrides and executes production TS selectors in memory.
// @status ACTIVE
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
const here = path.dirname(fileURLToPath(import.meta.url));
function findRoot(start) {
  for (let p = start; ; p = path.dirname(p)) {
    if (
      fs.existsSync(path.join(p, "packages/engine/Source")) &&
      fs.existsSync(path.join(p, "package.json"))
    )
      return p;
    if (path.dirname(p) === p)
      throw Error("cannot find Cesium repository root");
  }
}
export const root = process.env.CESIUM_REPO_ROOT
  ? path.resolve(process.env.CESIUM_REPO_ROOT)
  : findRoot(here);
const mapping = process.env.CLOUD_R6_CURRENT_OVERRIDES;
const mapPath = mapping ? path.resolve(mapping) : null,
  mapBytes = mapPath ? fs.readFileSync(mapPath) : null;
export const overrides = mapBytes ? JSON.parse(mapBytes) : {};
export const dependencies = new Map();
if (mapPath)
  dependencies.set(path.relative(root, mapPath).replaceAll("\\", "/"), {
    path: path.relative(root, mapPath).replaceAll("\\", "/"),
    readPath: mapPath,
    bytes: mapBytes,
  });
export function read(relative) {
  if (path.isAbsolute(relative) || relative.split(/[\\/]/).includes(".."))
    throw Error("expected canonical repository-relative Source path");
  const physical = path.resolve(root, overrides[relative] ?? relative);
  const bytes = fs.readFileSync(physical);
  const previous = dependencies.get(relative);
  if (previous && !previous.bytes.equals(bytes))
    throw Error("law Source changed during execution: " + relative);
  if (!previous)
    dependencies.set(relative, { path: relative, readPath: physical, bytes });
  return bytes.toString("utf8").replace(/\r\n/g, "\n");
}
export const environment = "packages/engine/Source/Shaders/WebGPU/Environment/";
export const compute = "packages/engine/Source/Shaders/WebGPU/Compute/";
export const renderer = "packages/engine/Source/Renderer/WebGPU/";
const require = createRequire(path.join(root, "package.json")),
  ts = require("typescript");
export const compilerVersion = ts.version;
const compilerPath = require.resolve("typescript");
dependencies.set(path.relative(root, compilerPath).replaceAll("\\", "/"), {
  path: path.relative(root, compilerPath).replaceAll("\\", "/"),
  readPath: compilerPath,
  bytes: fs.readFileSync(compilerPath),
});
export function engine(mutations = {}) {
  const cache = new Map();
  const load = (relative) => {
    if (cache.has(relative)) return cache.get(relative).exports;
    const module = { exports: {} };
    cache.set(relative, module);
    let source = read(relative);
    if (mutations[relative]) source = mutations[relative](source);
    if (relative.endsWith(".wgsl")) {
      module.exports = { __esModule: true, default: source };
      return module.exports;
    }
    const code = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
      },
    }).outputText;
    const local = (specifier) => {
      if (!specifier.startsWith(".")) {
        const resolved = require.resolve(specifier);
        if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
          const key = path.relative(root, resolved).replaceAll("\\", "/"),
            bytes = fs.readFileSync(resolved),
            previous = dependencies.get(key);
          if (previous && !previous.bytes.equals(bytes))
            throw Error("runtime dependency changed");
          if (!previous)
            dependencies.set(key, { path: key, readPath: resolved, bytes });
        }
        return require(specifier);
      }
      const file = path.posix.normalize(
        path.posix.join(path.posix.dirname(relative), specifier),
      );
      const tries =
        file.includes("/Shaders/") && file.endsWith(".js")
          ? [file.slice(0, -3) + ".wgsl", file]
          : [file, file.replace(/\.js$/, ".ts")];
      const selected = tries.find(
        (p) => Object.hasOwn(overrides, p) || fs.existsSync(path.join(root, p)),
      );
      if (!selected) throw Error("missing production dependency " + file);
      return load(selected);
    };
    // eslint-disable-next-line no-new-func -- test harness executes the shipped source text it asserts on
    new Function("require", "module", "exports", code)(
      local,
      module,
      module.exports,
    );
    return module.exports;
  };
  return {
    load,
    defines: () => load(renderer + "WebGPUShaderDefines.ts"),
    preprocess: (...args) =>
      load(renderer + "WebGPUShaderPreprocessor.ts").preprocess(...args),
  };
}
read("Tools/visual-regression/lib/engine-shader-source.mjs");
const shared = await import(
  pathToFileURL(
    path.join(root, "Tools/visual-regression/lib/engine-shader-source.mjs"),
  )
);
export function detailedSource() {
  return shared.composeRendererTemplate(
    "Renderer/WebGPU/WebGPUProceduralCloudRenderer.ts",
    "PROCEDURAL_CLOUDS_SOURCE",
    (relative) => read("packages/engine/Source/" + relative),
  );
}
export function program({ base = false, wind = false, mutations = {} } = {}) {
  globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
  const api = engine(mutations),
    { ShaderDefineHi: H, ShaderDefineExt: E } = api.defines();
  const definesHi =
    H.CLOUD_WEATHER_POPULATIONS |
    H.CLOUD_WEATHER_VERTICAL |
    H.CLOUD_NOISE_BAKED_ONLY |
    (base ? H.CLOUD_MORPHOLOGY_BASE_ONLY : 0) |
    (wind ? H.CLOUD_GEOGRAPHIC_WIND : 0);
  if (definesHi & H.CLOUD_DENSITY_MOMENTS)
    throw Error("law witness must retain the actual non-moment erosion branch");
  const input = {
    definesHi,
    definesExt: E.CLOUD_WEATHER_MATERIAL,
    source: detailedSource(),
    device: {
      limits: {
        maxSampledTexturesPerShaderStage: 16,
        maxStorageBuffersPerShaderStage: 8,
        maxStorageTexturesPerShaderStage: 8,
        maxUniformBuffersPerShaderStage: 16,
        maxSamplersPerShaderStage: 16,
      },
    },
  };
  const plan = { current: () => true, source: { inputs: input } };
  const selected = api
    .load(renderer + "WebGPUCloudFormedNodeProgram.ts")
    .cloudFormedNodeProgramSources(plan);
  if (!selected)
    throw Error("actual production formed program refused witness");
  return { api, H, E, input, selected };
}
export function mutateOnce(source, before, after) {
  if (source.split(before).length !== 2)
    throw Error("law mutant source drift: " + before);
  return source.replace(before, after);
}
