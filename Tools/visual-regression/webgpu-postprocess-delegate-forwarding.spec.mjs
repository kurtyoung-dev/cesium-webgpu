// webgpu-postprocess-delegate-forwarding.spec.mjs — the WebGPU post-process
// pipeline's delegate methods forward every argument, in order, to the
// function that carries their contract. Pure Node: no browser, no GPU, no build.
//
// @purpose Pins, over one table of the WebGPUPostProcessPipeline methods that delegate to the post-process seam modules, that each call reaches its seam function with the pipeline first (where the function takes it) and every argument after it in order, and that a returned value comes back.
// @status ACTIVE
//
// ── WHAT THIS PINS ──────────────────────────────────────────────────────────
//
// Each delegate is called with a distinct sentinel per parameter while its seam
// module is replaced by a recorder; the recorder must see exactly the seam
// function the table names, with the pipeline and the sentinels in order. The
// table is checked against the class's own prototype: every method the class
// defines, other than the four it implements itself, must have a row.
//
// This spec has no form before the split: the delegates do not exist in the
// unsplit file, so it cannot be run against it. What it guards is the
// forwarding the split introduced.
//
// ── HOW IT REACHES THE CODE ─────────────────────────────────────────────────
//
// The real class, bundled from a synthetic entry with every module under
// `Renderer/WebGPU/` kept real (`realDir`) except the five seam modules the
// delegates call, which are replaced by recorders through their import
// specifiers. No source text is read or matched.

import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { bundle } from "./lib/engine-stub-bundler.mjs";

const directory = dirname(fileURLToPath(import.meta.url));
const engineWebGPU = resolve(
  directory,
  "../../packages/engine/Source/Renderer/WebGPU",
);

/** Every source file of the directory, scanned for stub bindings up front. */
function directorySources() {
  return readdirSync(engineWebGPU, { recursive: true })
    .map(String)
    .filter((name) => /\.(ts|js)$/.test(name) && !name.endsWith(".d.ts"))
    .map((name) => join(engineWebGPU, name));
}

/** The seam modules the delegates call, with the functions each exports to them. */
const SEAMS = {
  "./WebGPUPostProcessTonemapStage.js": [
    "addTonemappingStage",
    "setTonemapDitherUniform",
    "setTonemappingExposureUniform",
    "setTonemappingModeUniform",
    "setTonemapPreExposureInvScaleUniform",
    "setTonemapPurkinjeUniform",
    "writeTonemappingExposure",
  ],
  "./WebGPUPostProcessSinglePassStages.js": [
    "addColorGradingStage",
    "addFXAAStage",
    "compileSinglePassStage",
    "executeIdentityBlit",
    "executeSinglePassStage",
    "packColorGradingUniforms",
    "setColorGradingStageScalar",
    "setSinglePassHDROutputMode",
    "updateColorGradingStageUniforms",
    "updateSinglePassStageUniforms",
  ],
  "./WebGPUPostProcessEffectRegistration.js": [
    "clearLibraryStageList",
    "clearUserWGSLStageList",
    "registerAerialPerspective",
    "registerAmbientOcclusion",
    "registerAutoExposure",
    "registerBloom",
    "registerColdOptics",
    "registerCustomStage",
    "registerDepthOfField",
    "registerGodRay",
    "registerHeatShimmer",
    "registerLibraryStage",
    "registerMotionBlur",
    "registerSunBloom",
    "registerSunHalo",
    "registerTAA",
    "registerUserWGSLStage",
    "setSunBloomEffectFrameState",
    "setSunHaloEffectFrameState",
    "syncRegisteredLibraryStage",
  ],
  "./WebGPUPostProcessFrameEntry.js": ["executePostProcessFrame"],
  "./WebGPUPostProcessLifecycle.js": [
    "destroyPipeline",
    "destroyPipelineTextures",
    "followCanvasFormat",
    "initializePipeline",
    "resizePipeline",
  ],
};

const stubSources = {};
for (const [specifier, names] of Object.entries(SEAMS)) {
  stubSources[specifier] = names
    .map(
      (name) =>
        `export function ${name}(...args) {\n` +
        `  (globalThis.__seamCalls ??= []).push({ name: ${JSON.stringify(name)}, args });\n` +
        `  return { returned: ${JSON.stringify(name)} };\n` +
        "}",
    )
    .join("\n");
}

const { WebGPUPostProcessPipeline } = await bundle({
  path: resolve(engineWebGPU, "__pp-delegate-forwarding-entry.ts"),
  source:
    'export { WebGPUPostProcessPipeline } from "./WebGPUPostProcessPipeline.js";',
  real: [],
  realDir: engineWebGPU,
  preseed: directorySources(),
  stubSources,
});

/**
 * The delegates: [method, seam function, number of parameters, whether the
 * seam function takes the pipeline first, whether the method returns the
 * seam function's value].
 */
const DELEGATES = Object.freeze([
  ["initialize", "initializePipeline", 5, true, false],
  ["addTonemapping", "addTonemappingStage", 6, true, false],
  ["setTonemappingMode", "setTonemappingModeUniform", 1, true, false],
  ["setTonemappingExposure", "setTonemappingExposureUniform", 1, true, false],
  ["_writeTonemappingExposure", "writeTonemappingExposure", 1, true, false],
  ["setTonemapDither", "setTonemapDitherUniform", 1, true, false],
  ["setTonemapPurkinje", "setTonemapPurkinjeUniform", 2, true, false],
  [
    "setTonemapPreExposureInvScale",
    "setTonemapPreExposureInvScaleUniform",
    1,
    true,
    false,
  ],
  ["addColorGrading", "addColorGradingStage", 4, true, false],
  [
    "updateColorGradingUniforms",
    "updateColorGradingStageUniforms",
    1,
    true,
    false,
  ],
  ["setColorGradingScalar", "setColorGradingStageScalar", 2, true, false],
  ["addFXAA", "addFXAAStage", 3, true, false],
  ["addTAA", "registerTAA", 2, true, false],
  ["addMotionBlur", "registerMotionBlur", 2, true, false],
  ["addAutoExposure", "registerAutoExposure", 3, true, false],
  ["addBloom", "registerBloom", 4, true, false],
  ["addSunHalo", "registerSunHalo", 2, true, false],
  ["setSunHaloFrameState", "setSunHaloEffectFrameState", 1, true, false],
  ["addSunBloom", "registerSunBloom", 2, true, false],
  ["setSunBloomFrameState", "setSunBloomEffectFrameState", 1, true, false],
  ["addAmbientOcclusion", "registerAmbientOcclusion", 4, true, false],
  ["addUserWGSLStage", "registerUserWGSLStage", 7, true, false],
  ["clearUserWGSLStages", "clearUserWGSLStageList", 0, true, false],
  ["addLibraryStage", "registerLibraryStage", 2, true, true],
  ["syncLibraryStage", "syncRegisteredLibraryStage", 4, true, false],
  ["clearLibraryStages", "clearLibraryStageList", 0, true, false],
  ["addDepthOfField", "registerDepthOfField", 4, true, false],
  ["addGodRay", "registerGodRay", 4, true, false],
  ["addHeatShimmer", "registerHeatShimmer", 3, true, false],
  ["addColdOptics", "registerColdOptics", 3, true, false],
  ["addAerialPerspective", "registerAerialPerspective", 3, true, false],
  ["addCustomStage", "registerCustomStage", 3, true, false],
  ["execute", "executePostProcessFrame", 7, true, false],
  ["resize", "resizePipeline", 2, true, false],
  ["setCanvasFormat", "followCanvasFormat", 1, true, false],
  ["setHDROutputMode", "setSinglePassHDROutputMode", 1, true, false],
  ["updateStageUniforms", "updateSinglePassStageUniforms", 2, true, false],
  ["_executeSinglePassStage", "executeSinglePassStage", 4, true, false],
  ["_executeCopyStage", "executeIdentityBlit", 3, true, false],
  ["_compileStage", "compileSinglePassStage", 6, false, true],
  ["_destroyTextures", "destroyPipelineTextures", 0, true, false],
  ["destroy", "destroyPipeline", 0, true, false],
]);

/** The methods the class implements itself rather than delegating. */
const OWN_METHODS = new Set([
  "constructor",
  "setStageEnabled",
  "setIdentityBlitColorMode",
  "getBindGroupCacheStats",
  "getFrameGraphStats",
]);

test("the table names every delegating method of the class", () => {
  const proto = WebGPUPostProcessPipeline.prototype;
  const methods = Object.getOwnPropertyNames(proto).filter((name) => {
    const d = Object.getOwnPropertyDescriptor(proto, name);
    return typeof d.value === "function" && !OWN_METHODS.has(name);
  });
  assert.deepEqual(
    methods.sort(),
    DELEGATES.map(([method]) => method).sort(),
    "every method the class does not implement itself has a row",
  );
  assert.equal(DELEGATES.length, 42);
  assert.equal(
    DELEGATES.reduce((sum, row) => sum + row[2], 0),
    108,
    "the delegates carry 108 arguments",
  );
});

for (const [method, seam, arity, takesPipeline, returns] of DELEGATES) {
  test(`${method} forwards its ${arity} argument(s), in order, to ${seam}`, () => {
    const pipeline = new WebGPUPostProcessPipeline();
    const args = Array.from({ length: arity }, (_, i) => ({
      sentinel: `${method}#${i}`,
    }));
    globalThis.__seamCalls = [];
    const result = pipeline[method](...args);
    const calls = globalThis.__seamCalls;
    assert.equal(calls.length, 1, "one seam call");
    assert.equal(calls[0].name, seam, "the seam function");
    const expected = takesPipeline ? [pipeline, ...args] : args;
    assert.equal(
      calls[0].args.length,
      expected.length,
      "the number of arguments",
    );
    for (let i = 0; i < expected.length; i++) {
      assert.equal(calls[0].args[i], expected[i], `argument ${i}`);
    }
    if (returns) {
      assert.deepEqual(
        result,
        { returned: seam },
        "the seam's value is returned",
      );
    }
  });
}
