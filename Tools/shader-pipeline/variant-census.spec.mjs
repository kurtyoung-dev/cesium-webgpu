// variant-census.spec.mjs - the shader variant census finds the masks a
// renderer requests, validates each preprocessed variant, and reports what it
// cannot see.
//
// @purpose Drives the census over small engine-shaped fixture trees (a source with one flag, a branch naga rejects, a leftover //>> line, an unknown flag, an unpreprocessed createShaderModule) with the real preprocessor, registry and naga, and pins its findings and its charter exit codes.
// @status ACTIVE
//
// Run: node --test Tools/shader-pipeline/variant-census.spec.mjs
//
// Each fixture is a scan root shaped like packages/engine/Source: a renderer
// under Renderer/WebGPU that imports a shader from Shaders/WebGPU and requests
// it through the module cache. The define registry, the preprocessor and naga
// are the checkout's own; only the scanned tree is a fixture.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { mkLaneTmp, removeLaneTmp } from "../lib/lane-tmp.mjs";
import { EXIT, formatSummary, runCensus } from "./variant-census.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");
const CENSUS = path.join(HERE, "variant-census.mjs");
const LOG_DEPTH = "0x8000/0x0/0x0/0x0";
const ZERO = "0x0/0x0/0x0/0x0";

const tiny = (logBranch) => `struct Out { @builtin(position) p: vec4<f32> };
@vertex fn vs() -> Out {
  var o: Out;
//>>ifdef LOG_DEPTH
  ${logBranch}
//>>else
  o.p = vec4<f32>(0.0, 0.0, 0.0, 1.0);
//>>endif
  return o;
}
`;
const TINY = tiny("o.p = vec4<f32>(0.0, 0.0, 0.5, 1.0);");
const BROKEN = tiny("o.p = vec4<f32>(not_declared_anywhere);");
const LEFTOVER = `${TINY}//>>ifndef LOG_DEPTH\n`;
const UNKNOWN = TINY.replace(
  "//>>ifdef LOG_DEPTH",
  "//>>ifdef NOT_A_REGISTERED_FLAG",
);

const RENDERER_HEAD = `import TinyWGSL from "../../Shaders/WebGPU/Tiny.js";
import { ShaderDefine, ShaderSourceId } from "./WebGPUShaderDefines.js";
`;
// Line 4: the prewarm list; line 5: a mask computed at runtime (a gap).
const TINY_RENDERER = `${RENDERER_HEAD}export function warm(cache, logDepth, mask) {
  cache.prewarm(ShaderSourceId.GLOBE_TERRAIN, TinyWGSL, [0, ShaderDefine.LOG_DEPTH], "tiny");
  cache.getOrCreate(ShaderSourceId.GLOBE_TERRAIN, TinyWGSL, mask, "tiny runtime");
}
`;

/** Writes a fixture scan root; returns its path. `files` maps relative path to text. */
function fixture(t, files) {
  const dir = mkLaneTmp("variant-census-spec");
  t.after(() => removeLaneTmp(dir));
  const all = {
    "Shaders/WebGPU/Tiny.wgsl": TINY,
    "Renderer/WebGPU/TinyRenderer.ts": TINY_RENDERER,
    ...files,
  };
  for (const [rel, text] of Object.entries(all)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
  }
  return dir;
}

const sourceOf = (report, origin) =>
  report.sources.find((s) => s.source === origin);

test("V1: a prewarm list's masks are found, preprocessed and validated; a runtime mask is a gap", async (t) => {
  const report = await runCensus({ root: ROOT, scanRoot: fixture(t, {}) });
  const tinySource = sourceOf(report, "Shaders/WebGPU/Tiny.wgsl");
  assert.ok(tinySource, "the imported shader is resolved to its .wgsl");
  assert.deepEqual(tinySource.sourceIds, ["GLOBE_TERRAIN(1)"]);
  assert.deepEqual(tinySource.flags, ["LOG_DEPTH"]);
  const reachable = tinySource.variants.filter((v) => v.tier === "reachable");
  assert.deepEqual(
    reachable.map((v) => v.mask).sort(),
    [ZERO, LOG_DEPTH].sort(),
  );
  assert.ok(
    reachable.every((v) => v.status === "PASS" && v.bytes > 0),
    "both variants validate",
  );
  const gap = report.gaps.find(
    (g) => g.where === "Renderer/WebGPU/TinyRenderer.ts:5",
  );
  assert.ok(
    gap,
    `the runtime mask is reported as a gap: ${JSON.stringify(report.gaps)}`,
  );
  assert.match(gap.reason, /runtime/);
  assert.equal(report.failures.length, 0);
  assert.equal(report.structural.length, 0);
  assert.equal(report.exitCode, EXIT.PASS);
});

test("V2: a reachable variant naga rejects is a FAIL naming the source id, the mask and the call", async (t) => {
  const scanRoot = fixture(t, {
    "Shaders/WebGPU/Broken.wgsl": BROKEN,
    "Renderer/WebGPU/BrokenRenderer.ts": `import BrokenWGSL from "../../Shaders/WebGPU/Broken.js";
import { ShaderDefine, ShaderSourceId } from "./WebGPUShaderDefines.js";
export function draw(cache, logDepth) {
  cache.getOrCreate(ShaderSourceId.BILLBOARD_COLLECTION, BrokenWGSL, logDepth ? ShaderDefine.LOG_DEPTH : 0, "b");
}
`,
  });
  const report = await runCensus({ root: ROOT, scanRoot });
  assert.equal(report.failures.length, 1, JSON.stringify(report.failures));
  const [failure] = report.failures;
  assert.deepEqual(failure.sourceIds, ["BILLBOARD_COLLECTION(2)"]);
  assert.equal(failure.mask, LOG_DEPTH);
  assert.match(failure.sites[0], /^Renderer\/WebGPU\/BrokenRenderer\.ts:4 /);
  // Negative controls: the other arm of the ternary and the clean shader stay valid.
  const broken = sourceOf(report, "Shaders/WebGPU/Broken.wgsl");
  assert.equal(broken.variants.find((v) => v.mask === ZERO).status, "PASS");
  assert.ok(
    sourceOf(report, "Shaders/WebGPU/Tiny.wgsl").variants.every(
      (v) => v.status === "PASS",
    ),
  );
  assert.equal(report.exitCode, EXIT.FAIL);
});

test("V3: a //>> line the preprocessor does not recognise is structural even though naga accepts it", async (t) => {
  const scanRoot = fixture(t, {
    "Shaders/WebGPU/Leftover.wgsl": LEFTOVER,
    "Renderer/WebGPU/LeftoverRenderer.ts": `import LeftoverWGSL from "../../Shaders/WebGPU/Leftover.js";
import { ShaderSourceId } from "./WebGPUShaderDefines.js";
export function draw(cache) {
  cache.getOrCreate(ShaderSourceId.POINT_CLOUD, LeftoverWGSL, 0, "l");
}
`,
  });
  const report = await runCensus({ root: ROOT, scanRoot });
  const leftovers = report.structural.filter(
    (s) => s.kind === "leftover-directive",
  );
  assert.ok(leftovers.length > 0, JSON.stringify(report.structural));
  assert.ok(leftovers.every((s) => s.where === "Shaders/WebGPU/Leftover.wgsl"));
  assert.match(leftovers[0].detail, /\/\/>>ifndef LOG_DEPTH/);
  assert.equal(
    report.failures.length,
    0,
    "the leftover line is a comment to naga",
  );
  assert.equal(report.exitCode, EXIT.STRUCTURAL);
});

test("V4: a //>>ifdef flag in no define word is structural, at its file and line", async (t) => {
  const report = await runCensus({
    root: ROOT,
    scanRoot: fixture(t, { "Shaders/WebGPU/Unknown.wgsl": UNKNOWN }),
  });
  const unknown = report.structural.filter((s) => s.kind === "unknown-flag");
  assert.deepEqual(
    unknown.map((s) => s.where),
    ["Shaders/WebGPU/Unknown.wgsl:4"],
  );
  assert.match(unknown[0].detail, /NOT_A_REGISTERED_FLAG/);
  assert.equal(report.exitCode, EXIT.STRUCTURAL);
});

test("V5: createShaderModule given a source that still carries //>>ifdef is structural", async (t) => {
  const scanRoot = fixture(t, {
    "Renderer/WebGPU/RawRenderer.ts": `${RENDERER_HEAD}export function make(device) {
  return device.createShaderModule({ code: TinyWGSL });
}
`,
  });
  const report = await runCensus({ root: ROOT, scanRoot });
  const raw = report.structural.filter(
    (s) => s.kind === "unpreprocessed-directive-source",
  );
  assert.deepEqual(
    raw.map((s) => s.where),
    ["Renderer/WebGPU/RawRenderer.ts:4"],
  );
  assert.equal(report.exitCode, EXIT.STRUCTURAL);
});

test("V6: the command line writes JSON and text and exits with the charter code", async (t) => {
  const scanRoot = fixture(t, {
    "Shaders/WebGPU/Broken.wgsl": BROKEN,
    "Renderer/WebGPU/BrokenRenderer.ts": `import BrokenWGSL from "../../Shaders/WebGPU/Broken.js";
import { ShaderDefine, ShaderSourceId } from "./WebGPUShaderDefines.js";
export function draw(cache) {
  cache.prewarm(ShaderSourceId.BILLBOARD_COLLECTION, BrokenWGSL, [ShaderDefine.LOG_DEPTH], "b");
}
`,
  });
  const outDir = path.join(scanRoot, "census-out");
  const run = spawnSync(
    process.execPath,
    [CENSUS, "--root", ROOT, "--scan", scanRoot, "--out", outDir, "--quiet"],
    { encoding: "utf8", env: process.env },
  );
  assert.equal(run.status, EXIT.FAIL, run.stderr);
  const json = JSON.parse(
    fs.readFileSync(path.join(outDir, "variant-census.json"), "utf8"),
  );
  assert.equal(json.verdict, "FAIL");
  assert.match(
    fs.readFileSync(path.join(outDir, "variant-census.txt"), "utf8"),
    /^variant-census: FAIL \(exit 1\)/,
  );
  const bad = spawnSync(process.execPath, [CENSUS, "--no-such-flag"], {
    encoding: "utf8",
  });
  assert.equal(bad.status, EXIT.ERROR);
});

const BROKEN_FILES = { "Shaders/WebGPU/Broken.wgsl": BROKEN };

test("V7: a preprocess imported under another name is a request (aliased and namespace imports)", async (t) => {
  const scanRoot = fixture(t, {
    ...BROKEN_FILES,
    "Renderer/WebGPU/AliasRenderer.ts": `import BrokenWGSL from "../../Shaders/WebGPU/Broken.js";
import { preprocess as preprocessShaderSource } from "./WebGPUShaderPreprocessor.js";
import * as Preprocessor from "./WebGPUShaderPreprocessor.js";
import { ShaderDefine } from "./WebGPUShaderDefines.js";
export const a = preprocessShaderSource(BrokenWGSL, ShaderDefine.LOG_DEPTH);
export const b = Preprocessor.preprocess(BrokenWGSL, 0);
`,
  });
  const report = await runCensus({ root: ROOT, scanRoot });
  const broken = sourceOf(report, "Shaders/WebGPU/Broken.wgsl");
  assert.ok(broken, "the aliased calls reach the census");
  assert.deepEqual(broken.requests.sort(), [
    "Renderer/WebGPU/AliasRenderer.ts:5",
    "Renderer/WebGPU/AliasRenderer.ts:6",
  ]);
  assert.equal(report.failures.length, 1);
  assert.equal(report.failures[0].mask, LOG_DEPTH);
  assert.equal(report.exitCode, EXIT.FAIL);
});

test("V8: getOrPreprocessWgsl is a request; a source composed at runtime is a counted gap that keeps its masks", async (t) => {
  const scanRoot = fixture(t, {
    ...BROKEN_FILES,
    "Renderer/WebGPU/BaseRenderer.ts": `import BrokenWGSL from "../../Shaders/WebGPU/Broken.js";
import { ShaderDefine, ShaderSourceId } from "./WebGPUShaderDefines.js";
export function base(host) {
  host._shaderModuleCache.getOrPreprocessWgsl(ShaderSourceId.GLOBE_TERRAIN, BrokenWGSL, ShaderDefine.LOG_DEPTH, 0, 0, 0, 0);
  return host._shaderModuleCache.getOrCreate(ShaderSourceId.GLOBE_TERRAIN, host._shaderCode, ShaderDefine.LOG_DEPTH, "g");
}
`,
  });
  const report = await runCensus({ root: ROOT, scanRoot });
  const requested = sourceOf(report, "Shaders/WebGPU/Broken.wgsl");
  assert.ok(requested, "the getOrPreprocessWgsl request reaches the census");
  assert.deepEqual(requested.requests, ["Renderer/WebGPU/BaseRenderer.ts:4"]);
  assert.equal(
    report.failures.length,
    1,
    "the getOrPreprocessWgsl variant is validated",
  );
  const gap = report.gaps.find(
    (g) => g.where === "Renderer/WebGPU/BaseRenderer.ts:5",
  );
  assert.ok(gap, `the runtime source is a gap: ${JSON.stringify(report.gaps)}`);
  assert.match(gap.reason, /source .*runtime/);
  const kept = report.maskOnly.find(
    (m) => m.where === "Renderer/WebGPU/BaseRenderer.ts:5",
  );
  assert.deepEqual(kept?.masks, [LOG_DEPTH]);
  assert.equal(report.totals.gaps, report.gaps.length);
  assert.ok(
    formatSummary(report)
      .split("\n")[0]
      .endsWith(`; ${report.gaps.length} request sites are gaps`),
    "the verdict line itself counts the gaps",
  );
});

test("V9: a preprocess joined into a larger module is a gap, not a validated module", async (t) => {
  const scanRoot = fixture(t, {
    "Renderer/WebGPU/JoinRenderer.ts": `import TinyWGSL from "../../Shaders/WebGPU/Tiny.js";
import { preprocess } from "./WebGPUShaderPreprocessor.js";
export const joined = preprocess(TinyWGSL, 0) + "fn extra() {}";
`,
  });
  const report = await runCensus({ root: ROOT, scanRoot });
  const gap = report.gaps.find(
    (g) => g.where === "Renderer/WebGPU/JoinRenderer.ts:3",
  );
  assert.ok(gap, JSON.stringify(report.gaps));
  assert.match(gap.reason, /joined/);
  assert.ok(
    !sourceOf(report, "Shaders/WebGPU/Tiny.wgsl").requests.includes(
      "Renderer/WebGPU/JoinRenderer.ts:3",
    ),
  );
});

test("V10: a define of one word passed in another word's argument is structural", async (t) => {
  const scanRoot = fixture(t, {
    "Renderer/WebGPU/WordRenderer.ts": `${RENDERER_HEAD}import { ShaderDefineHi } from "./WebGPUShaderDefines.js";
export function draw(cache) {
  cache.getOrCreate(ShaderSourceId.GLOBE_TERRAIN, TinyWGSL, ShaderDefineHi.ENHANCED_OCEAN, "w");
}
`,
  });
  const report = await runCensus({ root: ROOT, scanRoot });
  const mismatch = report.structural.filter((s) => s.kind === "word-mismatch");
  assert.deepEqual(
    mismatch.map((s) => s.where),
    ["Renderer/WebGPU/WordRenderer.ts:5"],
  );
  assert.match(mismatch[0].detail, /hi-word define .* lo argument/);
  assert.equal(report.exitCode, EXIT.STRUCTURAL);
});

const subgroupsSource = (branch) => `//>>ifdef LOG_DEPTH
${branch}
//>>endif
@compute @workgroup_size(1) fn main() {}
`;
const prewarmOf = (
  file,
) => `import SgWGSL from "../../Shaders/WebGPU/${file}.js";
import { ShaderDefine, ShaderSourceId } from "./WebGPUShaderDefines.js";
export function warm(cache) {
  cache.prewarm(ShaderSourceId.VOXEL_PRIMITIVE, SgWGSL, [0, ShaderDefine.LOG_DEPTH], "sg");
}
`;

test("V11: a reachable variant naga cannot judge (subgroups) is UNSCORED, never PASS, and the census is STRUCTURAL", async (t) => {
  const scanRoot = fixture(t, {
    "Shaders/WebGPU/Sg.wgsl": subgroupsSource("enable subgroups;"),
    "Renderer/WebGPU/SgRenderer.ts": prewarmOf("Sg"),
  });
  const report = await runCensus({ root: ROOT, scanRoot });
  const sg = sourceOf(report, "Shaders/WebGPU/Sg.wgsl");
  const byMask = Object.fromEntries(sg.variants.map((v) => [v.mask, v.status]));
  assert.deepEqual(byMask, { [ZERO]: "PASS", [LOG_DEPTH]: "UNSCORED" });
  assert.equal(report.unscored.length, 1);
  assert.equal(report.unscored[0].extension, "subgroups");
  assert.equal(report.failures.length, 0);
  assert.equal(report.exitCode, EXIT.STRUCTURAL);
  assert.match(
    formatSummary(report),
    /^variant-census: STRUCTURAL .*1 reachable variant UNSCORED/,
  );
});

test("V12: a real WGSL error that merely says 'not supported' is a FAIL, not UNSCORED", async (t) => {
  const scanRoot = fixture(t, {
    "Shaders/WebGPU/Const.wgsl": subgroupsSource(
      "fn f() -> f32 { return 1.0; }\nconst c = f();",
    ),
    "Renderer/WebGPU/ConstRenderer.ts": prewarmOf("Const"),
  });
  const report = await runCensus({ root: ROOT, scanRoot });
  assert.equal(report.unscored.length, 0);
  assert.equal(report.failures.length, 1);
  assert.match(report.failures[0].error, /not supported in a const context/);
  assert.equal(report.exitCode, EXIT.FAIL);
});

test("V13: a destructured runtime mask is a gap, not a same-named file constant", async (t) => {
  const scanRoot = fixture(t, {
    "Renderer/WebGPU/DestructRenderer.ts": `${RENDERER_HEAD}const defines = 0;
export function draw(cache, options) {
  const { defines } = options;
  cache.getOrCreate(ShaderSourceId.GLOBE_TERRAIN, TinyWGSL, defines, "d");
}
`,
  });
  const report = await runCensus({ root: ROOT, scanRoot });
  assert.ok(
    report.gaps.some(
      (g) => g.where === "Renderer/WebGPU/DestructRenderer.ts:6",
    ),
    JSON.stringify(report.gaps),
  );
});
