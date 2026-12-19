// @purpose Executes actual engine recipe/cache/caller functions with explicit source overrides for the single-deck preview tests.
// @status ACTIVE
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
const here = path.dirname(fileURLToPath(import.meta.url));
function findRoot() {
  let p = here;
  for (;;) {
    if (fs.existsSync(path.join(p, "packages/engine/Source"))) return p;
    const next = path.dirname(p);
    if (next === p) throw Error("repository root missing");
    p = next;
  }
}
export const root = process.env.CESIUM_REPO_ROOT || findRoot();
const nativeRequire = createRequire(path.join(root, "package.json"));
const ts = nativeRequire("typescript");
export const reads = new Map();
const overridePath = process.env.CLOUD_SINGLE_DECK_OVERRIDES;
const raw = overridePath
  ? JSON.parse(fs.readFileSync(overridePath, "utf8"))
  : {};
export const overrides = Object.fromEntries(
  Object.entries(raw).map(([p, f]) => [p, path.resolve(root, f)]),
);
export function read(relative, { base = false, mutations = {} } = {}) {
  const file = (!base && overrides[relative]) || path.join(root, relative);
  const bytes = fs.readFileSync(file);
  reads.set(file, {
    path: path.relative(root, file).replaceAll("\\", "/"),
    bytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  });
  const text = bytes.toString("utf8").replace(/\r\n/g, "\n");
  return mutations[relative] ? mutations[relative](text) : text;
}
export const gpu = "packages/engine/Source/Renderer/WebGPU/";
export const shade = "packages/engine/Source/Shaders/WebGPU/Environment/";
export function makeEngine({ base = false, mutations = {} } = {}) {
  const cache = new Map();
  function load(relative) {
    if (cache.has(relative)) return cache.get(relative).exports;
    const source = read(relative, { base, mutations }),
      module = { exports: {} };
    cache.set(relative, module);
    const result = ts.transpileModule(source, {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
        esModuleInterop: true,
      },
    });
    const errors = (result.diagnostics || []).filter(
      (d) => d.category === ts.DiagnosticCategory.Error,
    );
    if (errors.length)
      throw Error(
        ts.formatDiagnosticsWithColorAndContext(errors, {
          getCanonicalFileName: (f) => f,
          getCurrentDirectory: () => root,
          getNewLine: () => "\n",
        }),
      );
    function require(spec) {
      if (!spec.startsWith(".")) return nativeRequire(spec);
      let rel = path.posix.normalize(
        path.posix.join(path.posix.dirname(relative), spec),
      );
      if (!fs.existsSync(path.join(root, rel)) && rel.endsWith(".js"))
        rel = rel.slice(0, -3) + ".ts";
      return load(rel);
    }
    // eslint-disable-next-line no-new-func -- test harness executes the shipped source text it asserts on
    new Function("require", "module", "exports", result.outputText)(
      require,
      module,
      module.exports,
    );
    return module.exports;
  }
  return {
    load,
    recipe: load(gpu + "WebGPUCloudMarchRecipe.ts"),
    features: load(gpu + "WebGPUCloudMarchFeatures.ts"),
    defines: load(gpu + "WebGPUShaderDefines.ts"),
    presets: load(gpu + "WebGPUCloudTierPresets.ts"),
    preprocess: load(gpu + "WebGPUShaderPreprocessor.ts").preprocess,
  };
}
export function functionSource(text, name) {
  const begin = text.indexOf("function " + name + "(");
  if (begin < 0) throw Error("function missing " + name);
  // The body ends where the parser says: a parameter typed with an object
  // literal carries braces that brace counting from `begin` would close on.
  const parsed = ts.createSourceFile(
    "source.ts",
    text,
    ts.ScriptTarget.Latest,
    true,
  );
  const declaration = parsed.statements.find(
    (node) => ts.isFunctionDeclaration(node) && node.name?.text === name,
  );
  if (!declaration?.body) throw Error("unclosed function " + name);
  return text.slice(begin, declaration.body.end);
}
export async function composed({ base = false } = {}) {
  const { undoSingleDeckSpecialization } =
    await import("./cloud-single-deck-preview-test-support.mjs");
  const { composeRendererTemplate } = await import(
    pathToFileURL(
      path.join(root, "Tools/visual-regression/lib/engine-shader-source.mjs"),
    )
  );
  return composeRendererTemplate(
    "Renderer/WebGPU/WebGPUProceduralCloudRenderer.ts",
    "PROCEDURAL_CLOUDS_SOURCE",
    (p) => {
      const source = read("packages/engine/Source/" + p);
      return base && p.endsWith("/CloudViewIntegration.wgsl")
        ? undoSingleDeckSpecialization(source)
        : source;
    },
  );
}
export function caller(engine, { mutate = (s) => s } = {}) {
  const renderer = read(gpu + "WebGPUProceduralCloudRenderer.ts");
  const binding = renderer.match(
    /const requestCloudMarchPipeline = requestCloudMarchVariant\.bind\([\s\S]*?\);/,
  );
  if (!binding) throw Error("missing renderer march binding");
  const request = functionSource(
    read(gpu + "WebGPUCloudMarchPipelines.ts"),
    "requestCloudMarchVariant",
  );
  const program = [
    request,
    binding[0],
    functionSource(renderer, "selectCloudMarchPipeline"),
  ].join("\n");
  const code = ts.transpileModule(mutate(program), {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.None,
    },
  }).outputText;
  const vars = {
    ...engine.recipe,
    ...engine.features,
    prepareCloudMarchVariant: engine.load(gpu + "WebGPUCloudMarchPipelines.ts")
      .prepareCloudMarchVariant,
    PROCEDURAL_CLOUDS_SOURCE: read(shade + "CloudViewIntegration.wgsl"),
    CLOUD_MARCH_EMIT_DEFINES_HI:
      engine.defines.ShaderDefineHi.CLOUD_MARCH_EMIT_RECONSTRUCTION,
    CLOUD_MARCH_EMITTED_FORMAT: "rgba16float",
    CLOUD_TEMPORAL_RESET_RESOURCE: engine.load(
      gpu + "WebGPUCloudTemporalHistory.ts",
    ).CLOUD_TEMPORAL_RESET_RESOURCE,
  };
  // eslint-disable-next-line no-new-func -- test harness executes the shipped source text it asserts on
  return new Function(
    ...Object.keys(vars),
    code + "\nreturn {requestCloudMarchPipeline,selectCloudMarchPipeline};",
  )(...Object.values(vars));
}
export function fixture(engine) {
  let nextId = 0;
  const modules = [],
    descriptors = [],
    pending = [];
  const device = {
    createShaderModule(d) {
      const m = { ...d, id: ++nextId };
      modules.push(m);
      return m;
    },
    createPipelineLayout(d) {
      return { ...d, id: ++nextId };
    },
  };
  const Guard = engine.load(
    gpu + "WebGPUPipelineRequestGuard.ts",
  ).WebGPUPipelineRequestGuard;
  const cache = {
    uniformData: new Float32Array(196),
    bindGroupLayout: {},
    marchModules: null,
    marchPipelines: new Map(),
    marchPipelineLayout: null,
    marchRequestGuard: new Guard(),
    geographicWindRequested: false,
    selectedMarchPipeline: null,
    startupPreviewDrawn: false,
    temporalHistoryPendingResetReasons: 0,
  };
  cache.uniformData[74] = engine.presets.CLOUD_QF_NOISE_BAKED;
  const context = {
    _device: device,
    _cloudCache: cache,
    webgpuPipelineCache: {
      getPipelineSync(d) {
        descriptors.push(d);
        return null;
      },
      getPipeline(d) {
        let resolve, reject;
        const promise = new Promise((r, j) => {
          resolve = r;
          reject = j;
        });
        const row = { d, promise, resolve, reject };
        pending.push(row);
        return promise;
      },
    },
  };
  return {
    cache,
    context,
    device,
    modules,
    descriptors,
    pending,
    settle(i) {
      const pipeline = { id: ++nextId, label: pending[i].d.name };
      pending[i].resolve(pipeline);
      return pipeline;
    },
  };
}
export function census() {
  return [...reads.values()].sort((a, b) => a.path.localeCompare(b.path));
}
