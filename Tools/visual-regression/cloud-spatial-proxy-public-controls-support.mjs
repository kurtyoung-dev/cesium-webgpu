import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import ts from "typescript";

let root = path.dirname(fileURLToPath(import.meta.url));
while (!fs.existsSync(path.join(root, "packages/engine/Source"))) {
  const parent = path.dirname(root);
  assert.notEqual(parent, root);
  root = parent;
}
export { root };
const engine = path.join(root, "packages/engine/Source");
const overrideFile = process.env.CLOUD_SPATIAL_PUBLIC_OVERRIDES;
const overrides = overrideFile
  ? JSON.parse(fs.readFileSync(overrideFile, "utf8"))
  : {};
const baseline = process.env.CLOUD_SPATIAL_PUBLIC_BASELINE === "1";
const expectedImports = {
  "Scene/CloudVolumetrics.js": [
    "./CloudType.js",
    "../Core/Check.js",
    "../Core/DeveloperError.js",
    "../Core/Frozen.js",
    "./CloudVolumetricCacheControls.js",
    "./CloudSpatialProxyControls.js",
    "./CloudRegionalControls.js",
  ],
  "Scene/CloudVolumetricCacheControls.ts": ["../Core/Check.js"],
  "Scene/CloudSpatialProxyControls.ts": [
    "../Core/Check.js",
    "../Core/DeveloperError.js",
  ],
  "Scene/CloudRegionalControls.ts": [
    "../Core/Check.js",
    "../Core/DeveloperError.js",
  ],
};
export const defaults = Object.freeze({
  cloudSpatialHlod: false,
  cloudSpatialImpostor: false,
  cloudSpatialProxyJointDecks: false,
  cloudSpatialProxyWidth: 256,
  cloudSpatialProxyHeightSamples: 8,
  cloudSpatialProxyRowsPerFrame: 8,
  cloudSpatialProxyHlodSteps: 4,
  cloudSpatialProxyMinDistance: 100000,
  cloudSpatialProxyImpostorRatio: 4,
});
export const selected = Object.freeze({
  cloudSpatialHlod: true,
  cloudSpatialImpostor: true,
  cloudSpatialProxyJointDecks: true,
  cloudSpatialProxyWidth: 1024,
  cloudSpatialProxyHeightSamples: 16,
  cloudSpatialProxyRowsPerFrame: 11,
  cloudSpatialProxyHlodSteps: 9,
  cloudSpatialProxyMinDistance: 234567,
  cloudSpatialProxyImpostorRatio: 7.5,
});
let serial = 0;
export function subject(relative) {
  return fs
    .readFileSync(overrides[relative] ?? path.join(engine, relative), "utf8")
    .replace(/\r\n/g, "\n");
}
export async function loadControls(mutations = [], { release = false } = {}) {
  const loaded = new Map(),
    applied = new Set(),
    stripped = new Map();
  const strip = release
    ? (
        await import(pathToFileURL(path.join(root, "scripts/build.js")).href)
      ).constructRegex("debug", false)
    : undefined;
  const result = await build({
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    metafile: true,
    logLevel: "silent",
    stdin: {
      resolveDir: root,
      contents: [
        'export {default as CloudVolumetrics} from "./packages/engine/Source/Scene/CloudVolumetrics.js";',
        'export {default as CloudCollection} from "./packages/engine/Source/Scene/CloudCollection.js";',
        'export {default as DeveloperError} from "./packages/core/Source/DeveloperError.js";',
        'export * from "./packages/engine/Source/Renderer/WebGPU/WebGPUCloudSpatialProxyRootOptions.ts";',
        'export * from "./packages/engine/Source/Renderer/WebGPU/WebGPUCloudSpatialProxyQuery.ts";',
        'export * from "./packages/engine/Source/Renderer/WebGPU/WebGPUCloudSpatialProxyMaterial.ts";',
      ].join("\n"),
    },
    plugins: [
      {
        name: "actual-public-controls-through-real-collection",
        setup(b) {
          b.onResolve({ filter: /\.[jt]s$/ }, (args) => {
            if (!args.path.startsWith(".") && !path.isAbsolute(args.path))
              return;
            const absolute = path.resolve(args.resolveDir, args.path);
            const relative = path
              .relative(engine, absolute)
              .replaceAll(String.fromCharCode(92), "/");
            if (relative.startsWith("Shaders/") && relative.endsWith(".js")) {
              const raw = absolute.replace(/\.js$/, ".glsl");
              if (fs.existsSync(raw))
                return { path: raw, namespace: "actual-shader" };
            }
            if (baseline && relative === "Scene/CloudVolumetrics.js")
              return { path: absolute };
            if (overrides[relative]) return { path: absolute };
            const typed = relative.replace(/\.js$/, ".ts");
            if (overrides[typed]) return { path: path.join(engine, typed) };
          });
          b.onLoad({ filter: /.*/, namespace: "actual-shader" }, (args) => {
            loaded.set(path.relative(engine, args.path), args.path);
            return {
              contents: `export default ${JSON.stringify(fs.readFileSync(args.path, "utf8"))};`,
              loader: "js",
            };
          });
          b.onLoad({ filter: /\.[jt]s$/ }, (args) => {
            const relative = path
              .relative(engine, args.path)
              .replaceAll(String.fromCharCode(92), "/");
            const physical =
              baseline && relative === "Scene/CloudVolumetrics.js"
                ? args.path
                : (overrides[relative] ?? args.path);
            let source = fs
              .readFileSync(physical, "utf8")
              .replace(/\r\n/g, "\n");
            for (const [index, mutation] of mutations.entries()) {
              if (mutation.file !== relative) continue;
              assert.equal(
                source.split(mutation.before).length - 1,
                1,
                "unique actual control mutation",
              );
              source = source.replace(mutation.before, () => mutation.after);
              applied.add(index);
            }
            const expected = expectedImports[relative];
            if (expected) {
              const parsed = ts.createSourceFile(
                args.path,
                source,
                ts.ScriptTarget.Latest,
                true,
              );
              assert.equal(
                parsed.parseDiagnostics.length,
                0,
                "valid Source before behavioral predicate",
              );
              const imports = [];
              function inspect(node) {
                if (
                  ts.isImportDeclaration(node) ||
                  ts.isExportDeclaration(node)
                ) {
                  if (node.moduleSpecifier) {
                    assert(ts.isStringLiteral(node.moduleSpecifier));
                    imports.push(node.moduleSpecifier.text);
                  }
                } else if (
                  ts.isImportEqualsDeclaration(node) ||
                  (ts.isCallExpression(node) &&
                    (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
                      (ts.isIdentifier(node.expression) &&
                        node.expression.text === "require")))
                )
                  assert.fail("Undeclared Scene control module-loading form.");
                ts.forEachChild(node, inspect);
              }
              inspect(parsed);
              assert.deepEqual(
                imports,
                baseline && relative === "Scene/CloudVolumetrics.js"
                  ? expected.slice(0, 4)
                  : expected,
                "fail-closed actual Scene import census",
              );
              assert(
                imports.every((name) => !name.includes("Renderer/")),
                "Scene controls are backend-neutral",
              );
            }
            if (strip) {
              const production = source.replace(strip, "");
              if (production !== source) stripped.set(relative, physical);
              source = production;
            }
            loaded.set(relative, physical);
            return {
              contents: source,
              loader: args.path.endsWith(".ts") ? "ts" : "js",
              resolveDir: path.dirname(args.path),
            };
          });
        },
      },
    ],
  });
  assert.equal(
    applied.size,
    mutations.length,
    "every control mutant reached actual Source",
  );
  const api = await import(
    "data:text/javascript;base64," +
      Buffer.from(result.outputFiles[0].text + "\n// " + serial++).toString(
        "base64",
      )
  );
  return { api, loaded, inputs: result.metafile.inputs, stripped };
}

export function controlMutation(key, action) {
  const file = "Scene/CloudSpatialProxyControls.ts",
    source = subject(file),
    parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const candidates = [];
  function inspect(node) {
    if (
      ts.isCallExpression(node) &&
      node.expression.getText(parsed) === "Object.defineProperties"
    )
      candidates.push(node.arguments[1]);
    ts.forEachChild(node, inspect);
  }
  inspect(parsed);
  assert.equal(candidates.length, 1);
  const descriptor = candidates[0].properties.find(
    (node) => node.name.getText(parsed) === key,
  ).initializer;
  if (action === "nonenumerable") {
    const value = descriptor.properties.find(
      (node) => node.name.getText(parsed) === "enumerable",
    ).initializer;
    return {
      file,
      before: source.slice(descriptor.getStart(parsed), descriptor.end),
      after:
        source
          .slice(descriptor.getStart(parsed), descriptor.end)
          .slice(0, value.getStart(parsed) - descriptor.getStart(parsed)) +
        "false" +
        source.slice(value.end, descriptor.end),
    };
  }
  if (action === "inert-setter") {
    const setter = descriptor.properties.find(
      (node) => node.name.getText(parsed) === "set",
    ).initializer;
    const assignment = setter.body.statements.find(
      (node) =>
        ts.isExpressionStatement(node) &&
        ts.isBinaryExpression(node.expression) &&
        node.expression.right.getText(parsed) === "value",
    );
    assert(assignment);
    const before = assignment.getText(parsed);
    return { file, before, after: "if (false) " + before };
  }
  const expression = `options?.${key} ?? ${JSON.stringify(defaults[key])}`;
  assert.equal(source.split(expression).length - 1, 1);
  return { file, before: expression, after: JSON.stringify(defaults[key]) };
}

export function projected(api, values = {}) {
  const collection = new api.CloudCollection({
    volumetric: { enabled: true, experimental: values },
  });
  const volumetric = collection.volumetric;
  const config = collection._resolveVolumetricConfig();
  return {
    collection,
    volumetric,
    config,
    options: api.cloudSpatialProxyRootOptions(config),
  };
}

export function assertConstructorPath(api, key) {
  const result = projected(api, selected);
  assert(result.volumetric instanceof api.CloudVolumetrics);
  assert.equal(
    result.config[key],
    selected[key],
    "actual collection flattening must carry constructor value: " + key,
  );
  assert.equal(
    result.options[key],
    selected[key],
    "actual RootOptions must receive constructor value: " + key,
  );
}

export function assertSetterPath(api, key) {
  const result = projected(api);
  const descriptor = Object.getOwnPropertyDescriptor(
    result.volumetric.experimental,
    key,
  );
  assert.equal(typeof descriptor?.get, "function");
  assert.equal(typeof descriptor?.set, "function");
  result.volumetric.experimental[key] = selected[key];
  const config = result.collection._resolveVolumetricConfig(),
    options = api.cloudSpatialProxyRootOptions(config);
  assert.equal(
    config[key],
    selected[key],
    "actual collection flattening must carry setter value: " + key,
  );
  assert.equal(
    options[key],
    selected[key],
    "actual RootOptions must receive setter value: " + key,
  );
}
