// @purpose Pins detailed cloud layout extraction against the original initializer descriptor.
// @status ACTIVE
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { transform } from "esbuild";
import ts from "typescript";
const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const rendererDir = path.join(root, "packages/engine/Source/Renderer/WebGPU");
const helperFile = path.join(rendererDir, "WebGPUCloudMainLayout.ts");
const rendererFile = path.join(rendererDir, "WebGPUProceduralCloudRenderer.ts");
// The renderer's initializer hands the cache to this companion's
// initializeCloudPipelineState, which builds the layout.
const factoryFile = path.join(rendererDir, "WebGPUCloudBindGroupFactory.ts");
const original =
  'function initializeCloudPipeline(\r\n  device: GPUDevice,\r\n  cache: CloudCache,\r\n  canvasFormat: GPUTextureFormat,\r\n  lease: CloudPreparationLease,\r\n): void {\r\n  verifyCloudMutationLease(cache, lease);\r\n  if (cache.initialized) return;\r\n\r\n  cache.bindGroupLayout = makeBindGroupLayout(device, "ProceduralClouds BGL", [\r\n    texture(0, Stage.FRAGMENT),\r\n    texture(1, Stage.FRAGMENT, { sampleType: "unfilterable-float" }),\r\n    sampler(2, Stage.FRAGMENT),\r\n    uniformBuffer(3, Stage.FRAGMENT),\r\n    // Weather map, a depth-1 2d-array, and its sampler.\r\n    texture(4, Stage.FRAGMENT, { viewDimension: "2d-array" }),\r\n    sampler(5, Stage.FRAGMENT),\r\n    // Baked 3D shape and detail noise, and their sampler.\r\n    texture(6, Stage.FRAGMENT, { viewDimension: "3d" }),\r\n    texture(7, Stage.FRAGMENT, { viewDimension: "3d" }),\r\n    sampler(8, Stage.FRAGMENT),\r\n    // Atmosphere LUTs — sky-view, multiple-scattering, transmittance — and a\r\n    // linear sampler. Declared unconditionally, with 1×1 black placeholders when\r\n    // off or unbaked, so the layout never forks; the shader gates the samples on\r\n    // the mode bits.\r\n    texture(9, Stage.FRAGMENT),\r\n    texture(10, Stage.FRAGMENT),\r\n    texture(11, Stage.FRAGMENT),\r\n    sampler(12, Stage.FRAGMENT),\r\n    texture(14, Stage.FRAGMENT, { viewDimension: "3d" }),\r\n    storageBuffer(15, Stage.FRAGMENT, { readOnly: true }),\r\n    texture(17, Stage.FRAGMENT, { viewDimension: "3d" }),\r\n    uniformBuffer(18, Stage.FRAGMENT),\r\n    storageBuffer(19, Stage.FRAGMENT, { readOnly: true }),\r\n    texture(20, Stage.FRAGMENT, { viewDimension: "3d" }),\r\n    uniformBuffer(21, Stage.FRAGMENT),\r\n    texture(22, Stage.FRAGMENT, { viewDimension: "3d" }),\r\n    uniformBuffer(23, Stage.FRAGMENT),\r\n    uniformBuffer(26, Stage.FRAGMENT),\r\n    texture(29, Stage.FRAGMENT, { viewDimension: "2d-array" }),\r\n    storageBuffer(30, Stage.FRAGMENT, { readOnly: true }),\r\n    {\r\n      binding: 31,\r\n      visibility: Stage.FRAGMENT,\r\n      buffer: { type: "read-only-storage", minBindingSize: 160 },\r\n    },\r\n  ]);\r\n\r\n  cache.sampler = device.createSampler({\r\n    magFilter: "linear",\r\n    minFilter: "linear",\r\n    addressModeU: "clamp-to-edge",\r\n    addressModeV: "clamp-to-edge",\r\n  });\r\n\r\n  // The weather map is a global equirectangular image, so it wraps in longitude\r\n  // and clamps at the poles.\r\n  cache.weatherSampler = device.createSampler({\r\n    magFilter: "linear",\r\n    minFilter: "linear",\r\n    addressModeU: "repeat",\r\n    addressModeV: "clamp-to-edge",\r\n  });\r\n\r\n  // Linear clamp sampler for the atmosphere LUTs, matching SkyAtmosphere\'s\r\n  // `lutSampler` and AerialPerspective\'s `texSampler` conventions so the cloud\r\n  // air-light and ambient terms sample the LUTs identically to the visible sky.\r\n  cache.lutSampler = device.createSampler({\r\n    label: "ProceduralClouds LUT Sampler",\r\n    magFilter: "linear",\r\n    minFilter: "linear",\r\n    addressModeU: "clamp-to-edge",\r\n    addressModeV: "clamp-to-edge",\r\n  });\r\n\r\n  cache.uniformBuffer = device.createBuffer({\r\n    label: "ProceduralClouds UB",\r\n    size: Math.max(CLOUD_UNIFORM_BYTES, 256),\r\n    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,\r\n  });\r\n\r\n  cache.typedWeather = new CloudTypedWeather(device, lease.context);\r\n  cache.initialized = true;\r\n}';
async function moduleOf(source, imports = {}) {
  const { code } = await transform(source, { loader: "ts", format: "cjs" });
  const module = { exports: {} };
  runInNewContext(code, {
    module,
    exports: module.exports,
    require: (name) => {
      assert.ok(imports[name], "unexpected helper import " + name);
      return imports[name];
    },
  });
  return module.exports;
}
const helpers = await moduleOf(
  fs.readFileSync(
    path.join(rendererDir, "WebGPUBindGroupLayoutHelpers.ts"),
    "utf8",
  ),
);
async function helper(source = fs.readFileSync(helperFile, "utf8")) {
  return (
    await moduleOf(source, { "./WebGPUBindGroupLayoutHelpers.js": helpers })
  ).cloudMainBindGroupLayoutEntries;
}
const normalize = (value) => JSON.parse(JSON.stringify(value));
async function capture(source, entries, name = "initializeCloudPipeline") {
  const { code } = await transform(source, { loader: "ts", format: "cjs" });
  const sentinel = new Error("captured layout");
  let descriptor;
  const device = {
    createBindGroupLayout(value) {
      descriptor = normalize(value);
      throw sentinel;
    },
  };
  const scope = {
    ...helpers,
    verifyCloudMutationLease() {},
    cloudMainBindGroupLayoutEntries: entries,
  };
  runInNewContext(code + "\nthis.invoke=" + name + ";", scope);
  assert.throws(
    () => scope.invoke(device, {}, "rgba8unorm", {}),
    (error) => error === sentinel,
  );
  return descriptor;
}
async function assertEquivalent(entries) {
  const before = await capture(original),
    actual = normalize(entries());
  assert.deepEqual(actual, before.entries);
  assert.equal(JSON.stringify(actual), JSON.stringify(before.entries));
  return before;
}
test("original initializer captured descriptor equals extracted helper and refactored initializer", async () => {
  const entries = await helper(),
    before = await assertEquivalent(entries);
  const declaration = (file, name) => {
    const text = fs.readFileSync(file, "utf8"),
      ast = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true),
      fn = ast.statements.find(
        (node) => ts.isFunctionDeclaration(node) && node.name?.text === name,
      );
    assert.ok(fn, name + " is declared in " + path.basename(file));
    // From the `function` keyword, so an `export` modifier is not evaluated.
    const start = text.indexOf("function " + name, fn.getStart(ast));
    return { text, body: text.slice(start, fn.end) };
  };
  const renderer = declaration(rendererFile, "initializeCloudPipeline");
  assert.match(
    renderer.body,
    /initializeCloudPipelineState\(device, cache, lease\)/,
  );
  assert.ok(renderer.text.includes('from "./WebGPUCloudBindGroupFactory.js"'));
  const state = declaration(factoryFile, "initializeCloudPipelineState");
  assert.match(state.body, /cloudMainBindGroupLayoutEntries\(\)/);
  assert.ok(state.text.includes('from "./WebGPUCloudMainLayout.js"'));
  assert.deepEqual(
    await capture(state.body, entries, "initializeCloudPipelineState"),
    before,
  );
});
test("all bindings, resource types, fragment visibility and existing defaults remain exact", async () => {
  const entries = (await helper())();
  assert.deepEqual(
    normalize(entries.map((e) => e.binding)),
    [
      0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 14, 15, 17, 18, 19, 20, 21, 22,
      23, 26, 29, 30, 31,
    ],
  );
  assert.equal(new Set(entries.map((e) => e.binding)).size, entries.length);
  for (const entry of entries) {
    assert.equal(entry.visibility, helpers.Stage.FRAGMENT);
    assert.equal(
      [entry.texture, entry.buffer, entry.sampler, entry.storageTexture].filter(
        Boolean,
      ).length,
      1,
    );
  }
  assert.equal(entries.filter((e) => e.texture).length, 13);
  assert.equal(
    entries.filter((e) => e.buffer?.type === "read-only-storage").length,
    4,
  );
  assert.equal(
    entries.find((e) => e.binding === 31).buffer.minBindingSize,
    160,
  );
  const first = entries.find((e) => e.binding === 0);
  assert.equal(first.texture.viewDimension, "2d");
  assert.equal(first.texture.sampleType, "float");
  entries[0].visibility = 0;
  assert.equal((await helper())()[0].visibility, helpers.Stage.FRAGMENT);
});
test("visibility and minimum binding size production mutants fail original descriptor equality", async () => {
  for (const [from, to] of [
    ["texture(0, Stage.FRAGMENT)", "texture(0, Stage.VERTEX)"],
    ["minBindingSize: 160", "minBindingSize: 159"],
  ]) {
    const source = fs.readFileSync(helperFile, "utf8");
    assert.ok(source.includes(from));
    await assert.rejects(
      assertEquivalent(await helper(source.replace(from, to))),
      assert.AssertionError,
    );
  }
});
