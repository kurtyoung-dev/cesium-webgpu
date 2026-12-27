// library-stage-name-test.spec.mjs — the adapter's uniform-name test and the engine's own post-process stages.
// @purpose Pins that no post-process library stage the WebGPU transpile adapter can reach builds its uniform-name test, which is why the comment gate classifies that regular expression as unrelated to shipped shader text.
// @status ACTIVE
//
// Run after a build: node --test Tools/c16/library-stage-name-test.spec.mjs
//
// The stages are the engine's own, and engine source imports modules that only
// a build writes: the index of `@cesium/core`, the JavaScript twin of each
// shader and the list of the built-in functions. A checkout without a build has
// none of them, so this file is no part of `test-c16`, which the build-free
// guards job runs; `test-build-infra-built` runs it.

import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { RUNTIME_REGEX_USES } from "./lib/shader-text-readers.mjs";

const ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));

// The adapter's name test (`new RegExp(`\\b${name}\\b`)`) is classified
// "unrelated": no PostProcessStageLibrary stage reaches it with a name. A
// collection entry reaches the adapter only when it carries its own fragment
// shader and is neither an intercepted library stage nor the depth-of-field
// composite; the adapter packs a subset of the stage's uniform keys, so every
// key is offered here. The adapter runs as the engine ships it, with the
// global RegExp constructor recorded, so the test observes whether the name
// test is ever built for a library stage's shader text.
test("no library stage the post-process adapter can reach builds its uniform-name test", async () => {
  const ADAPTER = "Renderer/WebGPU/WebGPUGlslTranspileAdapter.ts";
  const rows = Object.entries(RUNTIME_REGEX_USES).filter(
    ([key, entry]) =>
      key.startsWith(`${ADAPTER}|`) &&
      key.includes("${name}") &&
      entry.use === "unrelated",
  );
  assert.equal(rows.length, 1, "the adapter's name-test row");

  const { enableEngineTsResolution } =
    await import("../visual-regression/lib/engine-ts-resolver.mjs");
  enableEngineTsResolution();
  const engine = (relativePath) =>
    import(
      pathToFileURL(path.join(ROOT, "packages/engine/Source", relativePath))
        .href
    );
  const { default: Library } = await engine("Scene/PostProcessStageLibrary.js");
  const { normalizePostProcessGlslToVulkan450 } = await engine(ADAPTER);
  const { getLibraryStageKey } = await engine(
    "Renderer/WebGPU/WebGPULibraryPostProcessStage.ts",
  );
  const DEPTH_OF_FIELD = new Set([
    "czm_depth_of_field",
    "czm_depth_of_field_blur",
    "czm_depth_of_field_composite",
  ]);

  const factories = Object.keys(Library)
    .filter((name) => /^create\w*Stage$/.test(name))
    .sort();
  assert.ok(factories.length > 0, "the library has stage factories");
  const stages = [];
  for (const factory of factories) {
    stages.push(Library[factory]());
    if (/Tonemapping/.test(factory)) {
      stages.push(Library[factory](true));
    }
  }

  const OriginalRegExp = globalThis.RegExp;
  const normalizeRecordingNameTests = (label, glsl, keys, nameTests) => {
    const nameSources = new Set(keys.map((key) => `\\b${key}\\b`));
    globalThis.RegExp = new Proxy(OriginalRegExp, {
      construct(target, args) {
        if (nameSources.has(String(args[0]))) {
          nameTests.push(`${label}: ${args[0]}`);
        }
        return Reflect.construct(target, args);
      },
    });
    try {
      return normalizePostProcessGlslToVulkan450(glsl, keys);
    } finally {
      globalThis.RegExp = OriginalRegExp;
    }
  };

  // Control: an application's stage packing a key its GLSL never declares
  // does build the name test, so the recording below can see one.
  const controlNameTests = [];
  normalizeRecordingNameTests(
    "control",
    "void main() { out_FragColor = vec4(u_undeclared); }",
    ["u_undeclared"],
    controlNameTests,
  );
  assert.deepEqual(controlNameTests, ["control: \\bu_undeclared\\b"]);

  const reaching = [];
  const nameTests = [];
  for (const stage of stages) {
    const glsl = stage._fragmentShader ?? stage.fragmentShader;
    if (
      typeof glsl !== "string" ||
      glsl.length === 0 ||
      getLibraryStageKey(stage.name) !== null ||
      DEPTH_OF_FIELD.has(stage.name)
    ) {
      continue;
    }
    const keys = Object.keys(stage.uniforms ?? {}).filter(
      (key) => key !== "webgpuAutoTranspile",
    );
    const result = normalizeRecordingNameTests(
      stage.name,
      glsl,
      keys,
      nameTests,
    );
    if (result.ok) {
      reaching.push(stage.name);
    }
  }
  assert.ok(
    reaching.length > 0,
    "at least one library stage passes the adapter's earlier refusals",
  );
  assert.deepEqual(nameTests, []);
});
