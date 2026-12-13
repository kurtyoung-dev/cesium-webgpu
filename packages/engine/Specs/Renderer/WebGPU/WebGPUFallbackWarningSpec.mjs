/**
 * Pure-Node behaviour spec: a WebGPU path that cannot honour a requested
 * material or custom shader, and draws a reduced fallback instead, says so once
 * per graphics context in a RELEASE build, through the context's own log (whose
 * prefix names the renderer type and the context id).
 *
 * Every module under test is bundled from its release view: the text the
 * release pragma plugin hands to esbuild (`releasePragmaView`, which applies the
 * build's own `constructRegex` over every pragma). A warning left inside a
 * `//>>includeStart('debug', ...)` region is absent from that view, so the spec
 * fails for it exactly as a release build would stay silent.
 *
 * The class: every fallback site reports through `warnWebGPUFallbackOnce`.
 * `SITES` enumerates them; one loop asserts, for each, that the first fallback
 * logs one warning naming the requested type on the context it happened on, a
 * repeat on the same context logs nothing, a second context logs its own, and a
 * supported type logs nothing.
 *
 * Run:
 * npm run test-model-webgpu
 * node --test packages/engine/Specs/Renderer/WebGPU/WebGPUFallbackWarningSpec.mjs
 */
import { Matrix4 } from "@cesium/core";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { bundle } from "../../../../../Tools/visual-regression/lib/engine-stub-bundler.mjs";
import { releasePragmaView } from "../../../../../Tools/c16/lib/flavour-views.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const WEBGPU = resolve(HERE, "../../../Source/Renderer/WebGPU");
const RENDERER = resolve(HERE, "../../../Source/Renderer");
const CORE_DIR = resolve(HERE, "../../../Source/Core");

const REAL = ["defined", "WebGPUFallbackWarning", "WebGPUShaderDefines"];

const loaded = new Map();

/**
 * Bundles a module from its release view, with Core, the warning helper and
 * `extraReal` kept real and every other dependency stubbed. A generated shader
 * string module is replaced by an empty string, because a module interpolates
 * its chunks into a template at load time.
 */
async function loadRelease(path, { stubSources = {}, extraReal = [] } = {}) {
  if (loaded.has(path)) {
    return loaded.get(path);
  }
  const raw = (await readFile(path, "utf8")).split("\r\n").join("\n");
  const source = releasePragmaView(raw);
  const shaderStubs = {};
  for (const [, specifier] of source.matchAll(
    /from\s+"([^"]*\/Shaders\/[^"]+\.js)"/g,
  )) {
    shaderStubs[specifier] = 'export default "";';
  }
  const namespace = await bundle({
    path,
    source,
    real: [...REAL, ...extraReal],
    realDir: CORE_DIR,
    stubSources: { ...shaderStubs, ...stubSources },
  });
  loaded.set(path, namespace);
  return namespace;
}

/** A context that records what reaches its log. */
function makeContext(id) {
  const logs = [];
  return {
    id,
    logs,
    log(level, message) {
      logs.push({ level, message });
    },
  };
}

/**
 * Runs `body` with console.warn and console.log recorded, so a warning that
 * bypasses the context log is seen.
 */
async function withConsole(body) {
  const seen = [];
  const original = { warn: console.warn, log: console.log };
  console.warn = (...args) => seen.push(["warn", args.join(" ")]);
  console.log = (...args) => seen.push(["log", args.join(" ")]);
  try {
    await body();
  } finally {
    console.warn = original.warn;
    console.log = original.log;
  }
  return seen;
}

// A permissive stand-in for GPU objects the polyline collection path touches
// after its warning: every property is another stand-in, every call returns one.
function permissive() {
  return new Proxy(function () {}, {
    get: (...trap) => (typeof trap[1] === "symbol" ? undefined : permissive()),
    apply: () => permissive(),
    construct: () => permissive(),
  });
}

const MODEL_ADMISSION_STUB = [
  "export const WebGPUModelPreparationDemand = { REJECTED: 'rejected' };",
  "export function classifyWebGPUModelPreparationDemand() { return { demand: 'rejected' }; }",
  "export function consumeWebGPUModelPreparationAdmissionGap() { return false; }",
  "export function getWebGPUModelPreparationStatistics() { return undefined; }",
  "export function markWebGPUModelPreparationRejected() {}",
  "export function recordWebGPUModelPreparationDecision() {}",
].join("\n");

/**
 * A globe material of `type`: "CustomFabric" is declared in GLSL only, the
 * others carry a WGSL source.
 */
function globeMaterial(type) {
  return {
    type,
    uniforms: {},
    wgslShaderSource: type === "CustomFabric" ? "" : "fn czm_getMaterial() {}",
  };
}

/**
 * Stands in for the material pipeline builder's refusals: null without a WGSL
 * source, null for a build that fails, a pipeline otherwise.
 */
function globeMaterialBuilder(material) {
  globeMaterialBuilder.calls++;
  if (!material.wgslShaderSource || material.type.startsWith("Broken")) {
    return null;
  }
  return { pipeline: { label: material.type }, entry: {} };
}
globeMaterialBuilder.calls = 0;

/**
 * The fallback sites. `trigger(module, context, type)` runs the site's real
 * code for a requested `type`; `unsupported` reaches the fallback and
 * `supported` lists types the site renders natively.
 */
const SITES = [
  {
    name: "Primitive material (selectMaterialShader)",
    path: resolve(WEBGPU, "WebGPUPrimitiveShaders.js"),
    extraReal: ["WebGPUPrimitiveShaderTemplates"],
    unsupported: ["CustomFabric", "PolylineGlow"],
    supported: ["Color", "Image", "Stripe"],
    trigger: (m, context, type) =>
      m.selectMaterialShader({ type }, false, true, true, context),
  },
  {
    name: "polyline Primitive material (selectPolylineMaterialShader)",
    path: resolve(WEBGPU, "WebGPUPrimitiveShaders.js"),
    unsupported: ["Grid", "CustomFabric"],
    supported: ["Color", "PolylineDash", "PolylineArrow", "Image"],
    trigger: (m, context, type) =>
      m.selectPolylineMaterialShader({ type }, context),
  },
  {
    name: "PolylineCollection material (pipeline build)",
    path: resolve(WEBGPU, "WebGPUPolylineRenderer.js"),
    unsupported: ["Image", "CustomFabric"],
    supported: ["Color", "PolylineDash", "PolylineGlow"],
    trigger: (m, context, type) => {
      context._scenePipelineFormatGeneration = 0;
      const frameState = { context, camera: permissive() };
      // The warning precedes the shader module and pipeline build, which run
      // against stand-ins and may refuse; only the log is asserted.
      try {
        m.prepareMaterialTypeFrameResources(
          {},
          permissive(),
          context,
          type,
          0,
          false,
          frameState,
          Matrix4.IDENTITY,
          1,
        );
      } catch {
        // The stand-in device is not a pipeline factory.
      }
    },
  },
  {
    name: "GroundPrimitive material (resolveMaterialState)",
    path: resolve(WEBGPU, "WebGPUGroundPrimitiveRenderer.js"),
    unsupported: ["CustomFabric"],
    supported: ["Color", "Stripe", "Checkerboard", "Grid", "Image"],
    trigger: (m, context, type) =>
      m.resolveMaterialState(
        { appearance: { material: { type, uniforms: {} } } },
        context,
      ),
  },
  {
    name: "GroundPolylinePrimitive material (resolveMaterialState)",
    path: resolve(WEBGPU, "WebGPUGroundPolylineRenderer.js"),
    unsupported: ["CustomFabric"],
    supported: ["Color", "PolylineDash", "PolylineGlow", "Stripe"],
    trigger: (m, context, type) =>
      m.resolveMaterialState(
        { appearance: { material: { type, uniforms: {} } } },
        context,
      ),
  },
  {
    // The tile loop's decision, over a builder that refuses as the material
    // pipeline builder does: no WGSL source, or a build that fails.
    name: "Globe material (resolveGlobeTileMaterial)",
    path: resolve(WEBGPU, "WebGPUGlobeSurfaceRenderer.ts"),
    // The decision lives in the renderer; the warning it raises is the
    // material module's own, so that module stays real.
    extraReal: ["WebGPUGlobeMaterial"],
    unsupported: ["CustomFabric", "BrokenWgslFabric"],
    supported: ["WgslFabric"],
    trigger: (m, context, type) =>
      m.resolveGlobeTileMaterial(
        context,
        globeMaterial(type),
        true,
        globeMaterialBuilder,
      ),
  },
  {
    name: "Model GLSL-only customShader (updateWebGPUModel)",
    path: resolve(WEBGPU, "WebGPUModelRenderer.ts"),
    stubSources: {
      "./WebGPUModelPreparationAdmission.js": MODEL_ADMISSION_STUB,
    },
    // Companion modules size their scratch arrays from these at load time.
    extraReal: ["WebGPUModelCameraArena"],
    // The site keys one warning per context; the "type" is the shader's form.
    unsupported: ["glsl-only"],
    supported: ["wgsl"],
    named: "customShader",
    trigger: (m, context, type) =>
      m.updateWebGPUModel(
        {
          show: true,
          ready: true,
          customShader:
            type === "wgsl"
              ? { wgslFragmentShaderText: "fn f() {}" }
              : { fragmentShaderText: "void fragmentMain() {}" },
        },
        { context, commandList: [] },
      ),
  },
];

for (const site of SITES) {
  test(`${site.name}: a release build warns once per context`, async () => {
    const m = await loadRelease(site.path, site);
    for (const type of site.unsupported) {
      const a = makeContext("ctx-a");
      const b = makeContext("ctx-b");
      const consoleSeen = await withConsole(async () => {
        await site.trigger(m, a, type);
        await site.trigger(m, a, type);
        await site.trigger(m, b, type);
      });
      assert.equal(
        a.logs.length,
        1,
        `${site.name}: "${type}" must warn exactly once on its context in a release build; got ${JSON.stringify(a.logs)}`,
      );
      assert.equal(
        a.logs[0].level,
        "warn",
        `${site.name}: logged as a warning`,
      );
      assert.ok(
        a.logs[0].message.includes(site.named ?? `"${type}"`),
        `${site.name}: the warning names what was requested: ${a.logs[0].message}`,
      );
      assert.equal(
        b.logs.length,
        1,
        `${site.name}: "${type}" warns once on each context, so a second context logs its own`,
      );
      assert.deepEqual(
        consoleSeen,
        [],
        `${site.name}: with a context in hand the warning goes through context.log, not the console`,
      );
    }
    for (const type of site.supported) {
      const c = makeContext("ctx-c");
      await site.trigger(m, c, type);
      assert.deepEqual(
        c.logs,
        [],
        `${site.name}: supported type "${type}" must not warn`,
      );
    }
  });
}

test("Globe material tile loop: a GLSL-only material reaches the builder and warns; a pass without the material does neither", async () => {
  const m = await loadRelease(
    resolve(WEBGPU, "WebGPUGlobeSurfaceRenderer.ts"),
    { extraReal: ["WebGPUGlobeMaterial"] },
  );
  const glslOnly = makeContext("ctx-glsl");
  globeMaterialBuilder.calls = 0;
  assert.equal(
    m.resolveGlobeTileMaterial(
      glslOnly,
      globeMaterial("CustomFabric"),
      true,
      globeMaterialBuilder,
    ),
    null,
    "Globe material: a GLSL-only material draws the tile without it",
  );
  assert.equal(
    globeMaterialBuilder.calls,
    1,
    "Globe material: a GLSL-only material is offered to the builder",
  );
  assert.equal(glslOnly.logs.length, 1, "Globe material: and is reported");
  assert.ok(glslOnly.logs[0].message.includes("no WGSL source"));

  const broken = makeContext("ctx-broken");
  m.resolveGlobeTileMaterial(
    broken,
    globeMaterial("BrokenWgslFabric"),
    true,
    globeMaterialBuilder,
  );
  assert.ok(
    broken.logs[0]?.message.includes("could not build"),
    "Globe material: a failed build is reported as one",
  );

  const built = makeContext("ctx-built");
  const result = m.resolveGlobeTileMaterial(
    built,
    globeMaterial("WgslFabric"),
    true,
    globeMaterialBuilder,
  );
  assert.equal(result?.pipeline.label, "WgslFabric", "the tile takes it");
  assert.deepEqual(built.logs, []);

  const skipped = makeContext("ctx-skipped");
  globeMaterialBuilder.calls = 0;
  assert.equal(
    m.resolveGlobeTileMaterial(
      skipped,
      globeMaterial("CustomFabric"),
      false,
      globeMaterialBuilder,
    ),
    null,
  );
  assert.equal(
    m.resolveGlobeTileMaterial(skipped, undefined, true, globeMaterialBuilder),
    null,
  );
  assert.equal(
    globeMaterialBuilder.calls,
    0,
    "Globe material: a pass without the material builds nothing",
  );
  assert.deepEqual(skipped.logs, [], "Globe material: and reports nothing");
});

test("through GraphicsContext.log the warning carries the renderer type and context id", async () => {
  const shaders = await loadRelease(
    resolve(WEBGPU, "WebGPUPrimitiveShaders.js"),
    { extraReal: ["WebGPUPrimitiveShaderTemplates"] },
  );
  const gcPath = resolve(RENDERER, "GraphicsContext.ts");
  const gcSource = (await readFile(gcPath, "utf8")).split("\r\n").join("\n");
  const gc = await bundle({
    path: gcPath,
    source: gcSource,
    real: ["defined"],
  });
  const GraphicsContext = gc.default;
  const context = Object.create(GraphicsContext.prototype, {
    id: { value: "a3f7c0de-1111-2222-3333-444455556666" },
    rendererType: { value: "webgpu" },
  });
  const seen = await withConsole(() => {
    shaders.selectMaterialShader(
      { type: "ContextPrefixFabric" },
      false,
      true,
      true,
      context,
    );
  });
  assert.equal(seen.length, 1, "one console warning");
  assert.equal(seen[0][0], "warn");
  assert.ok(
    seen[0][1].startsWith("[CesiumJS:webgpu:a3f7c0de] "),
    `the warning is prefixed with the renderer type and context id: ${seen[0][1]}`,
  );
  assert.ok(seen[0][1].includes('"ContextPrefixFabric"'));
});

test("without a context the warning goes to the console once, tagged webgpu", async () => {
  const { warnWebGPUFallbackOnce } = await loadRelease(
    resolve(WEBGPU, "WebGPUFallbackWarning.ts"),
  );
  let built = 0;
  const message = () => {
    built++;
    return "a fallback happened";
  };
  const seen = await withConsole(() => {
    assert.equal(warnWebGPUFallbackOnce(undefined, "spec", "k", message), true);
    assert.equal(
      warnWebGPUFallbackOnce(undefined, "spec", "k", message),
      false,
    );
  });
  assert.deepEqual(seen, [["warn", "[CesiumJS:webgpu] a fallback happened"]]);
  assert.equal(built, 1, "a repeat does not build the message again");
});
