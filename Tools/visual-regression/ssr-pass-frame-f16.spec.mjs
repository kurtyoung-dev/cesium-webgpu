// ssr-pass-frame-f16.spec.mjs — the f16 variant of the screen-space reflections
// pass maps between NDC and screen UV exactly as the f32 variant does, and
// obeys the same frame, coverage and refinement laws.
//
// @purpose Executes the frame helpers of ScreenSpaceReflections_f16.wgsl and ScreenSpaceReflections.wgsl with wgsl-mini-eval and requires identical results; runs ssr-pass-frame.spec.mjs (the f32 laws against independent references) over the f16 text through SSR_SHADER_PATH and requires it green; requires each inertness image of the f16 text to turn the named checks red.
// @status ACTIVE
//
// Run: node --test Tools/visual-regression/ssr-pass-frame-f16.spec.mjs
//
// WHAT IT PROVES. `ScreenSpaceReflections_f16.wgsl` is a separate file from the
// f32 shader, selected when the context opts in (`useShaderF16`) and the device
// grants `shader-f16`. Two things are required of it:
//   P. Its frame helpers (the full-screen triangle's corners, NDC to UV, UV to
//      NDC, the depth it unprojects with, reconstruct and project) return what
//      the f32 file's return for the same inputs, with log depth off and on.
//      HELPERS is the table; one loop compares every row.
//   F. Whatever the f32 file is proven to do against references built
//      independently of the shader (ssr-pass-frame.spec.mjs: coverage, the
//      round trip, an independent projection, the bisection refinement), the
//      f16 file does too. That spec reads the shader named by `SSR_SHADER_PATH`;
//      this one points it at the f16 file and reads the verdict.
//
// HOW IT AVOIDS CERTIFYING ITSELF. Every number comes out of the shipped texts
// through `wgsl-mini-eval`; group P compares one text with the other, and group
// F takes its verdict from the f32 spec's independent references. The M group
// applies the f32 spec's six inertness images (the corners the pass drew before
// the fix, a lost Y flip on either side of the frame, an unreachable log
// reverse, a one-sided bisection walk) to a COPY of the f16 text in the lane
// temp root; each must turn the check it exists for red, which also proves
// `SSR_SHADER_PATH` is honoured (a run that ignored it would read the f32 file
// and stay green). The file on disk is never touched.
//
// WHAT IT DELIBERATELY DOES NOT PROVE. That the f16 module compiles (naga and
// the Edge leg do); that `vertexMain` calls `ssrFullScreenCorner` and
// `ssrNdcToUV` (an entry point with a builtin input is outside the evaluator's
// subset, as in the f32 spec); that the f16 pipeline is the one selected; and
// the f16 `traceRay` bisection cadence. `traceRay` (loops and texture fetches)
// is outside the evaluator's subset. F's "bisection refinement" runs the f16
// file's own `ssrBisectStep`, but the step cadence around it is transcribed in
// the f32 spec's `refine()`: a cadence change in the f16 `traceRay` alone is
// not seen here. No Edge cell runs the f16 walk yet (row
// NEW-KIT-SSR-F16-DIAL).

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { withLaneTmp } from "../lib/lane-tmp.mjs";
import { readEngineShader } from "./lib/engine-shader-source.mjs";
import { preprocess, shaderDefines } from "./lib/wgsl-variant.mjs";
import {
  compileFunction,
  mat4,
  stripComments,
  vec4,
} from "./lib/wgsl-mini-eval.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");
const FRAME_SPEC = path.join(HERE, "ssr-pass-frame.spec.mjs");
const RAW_SSR = readEngineShader(
  "Shaders/WebGPU/PostProcess/ScreenSpaceReflections.wgsl",
);
const F16 = preprocess(RAW_SSR, 0, 0, shaderDefines.ShaderDefineExt.SHADER_F16);
const F32 = preprocess(RAW_SSR, 0, 0, 0);

// ───────── P. the two texts map the frame the same way ──────────────────────

const NEAR = 0.5;
const FAR = 400;
const ASPECT = 16 / 9;
const FOCAL = 1 / Math.tan(0.5);
const A = FAR / (NEAR - FAR);
const B = (NEAR * FAR) / (NEAR - FAR);
// A [0, 1]-depth perspective looking down -z and its closed-form inverse,
// column-major. Group P only needs the same matrices in both texts; group F
// checks the frame against an independently inverted projection.
// prettier-ignore
const PROJECTION = [
  FOCAL / ASPECT, 0, 0, 0,
  0, FOCAL, 0, 0,
  0, 0, A, -1,
  0, 0, B, 0,
];
// prettier-ignore
const INVERSE = [
  ASPECT / FOCAL, 0, 0, 0,
  0, 1 / FOCAL, 0, 0,
  0, 0, 0, 1 / B,
  0, 0, -1, A / B,
];

/**
 * Compile one helper from a shader text with the uniform it reads bound,
 * failing as an assertion when the text does not define it.
 *
 * @param {string} label Which text, for messages.
 * @param {string} source Shader text.
 * @param {string[]} names Helpers to compile, callees first.
 * @param {boolean} logOn The log-depth flag.
 * @returns {Record<string, Function>} The helpers by name.
 */
function bind(label, source, names, logOn) {
  const src = stripComments(source);
  const globals = {
    ssr: {
      projection: mat4(PROJECTION),
      inverseProjection: mat4(INVERSE),
      flags: vec4(0, logOn ? 1 : 0, NEAR, FAR),
    },
    __functions: {},
  };
  const out = {};
  for (const name of names) {
    try {
      out[name] = compileFunction(src, name, globals);
    } catch (error) {
      assert.fail(`${label} does not define ${name}: ${error.message}`);
    }
    globals.__functions[name] = out[name];
  }
  return out;
}

// Every helper either text calls on the way between NDC and UV, in call
// order, so each is compiled after the helpers it calls.
const FRAME_HELPERS = [
  "ssrFullScreenCorner",
  "ssrNdcToUV",
  "ssrUVToNdc",
  "logDepthReverse",
  "ssrNdcDepth",
  "reconstructViewPosition",
  "projectToScreen",
];

const NDC_GRID = [];
for (const x of [-1.5, -1, -0.62, 0, 0.37, 1, 3]) {
  for (const y of [-1, -0.8, 0, 0.25, 1, 3]) {
    NDC_GRID.push({ x, y });
  }
}
const UV_GRID = [];
for (const x of [0, 0.03, 0.5, 0.71, 1]) {
  for (const y of [0, 0.04, 0.5, 0.96, 1]) {
    UV_GRID.push({ x, y });
  }
}
const DEPTHS = [0.05, 0.5, 0.97];
const VIEW_POINTS = [
  { x: 0, y: 2, z: -5 },
  { x: 3, y: -0.5, z: -12 },
  { x: -4, y: 1.5, z: -30 },
  { x: 20, y: -9, z: -90 },
];

const lanes = (v) => (typeof v === "number" ? [v] : [v.x, v.y, v.z ?? 0]);

// Each row: a helper, and the inputs it is called with in both texts.
const HELPERS = [
  { name: "ssrFullScreenCorner", inputs: [[0], [1], [2]] },
  { name: "ssrNdcToUV", inputs: NDC_GRID.map((ndc) => [ndc]) },
  { name: "ssrUVToNdc", inputs: UV_GRID.map((uv) => [uv]) },
  { name: "ssrNdcDepth", inputs: DEPTHS.map((d) => [d]) },
  {
    name: "reconstructViewPosition",
    inputs: UV_GRID.flatMap((uv) => DEPTHS.map((d) => [uv, d])),
  },
  { name: "projectToScreen", inputs: VIEW_POINTS.map((p) => [p]) },
];

for (const logOn of [false, true]) {
  for (const row of HELPERS) {
    test(`P ${row.name} (log depth ${logOn ? "on" : "off"}): the f16 text returns what the f32 text returns`, () => {
      const f32 = bind("the f32 text", F32, FRAME_HELPERS, logOn);
      const f16 = bind("the f16 text", F16, FRAME_HELPERS, logOn);
      for (const args of row.inputs) {
        const expected = lanes(f32[row.name](...args));
        const actual = lanes(f16[row.name](...args));
        assert.equal(actual.length, expected.length);
        actual.forEach((value, lane) => {
          assert.ok(
            Math.abs(value - expected[lane]) <=
              1e-12 * Math.max(1, Math.abs(expected[lane])),
            `${row.name}(${JSON.stringify(args)}) lane ${lane}: f16 ${value}, f32 ${expected[lane]}`,
          );
        });
      }
    });
  }
}

// ───────── F. the f32 laws hold over the f16 text ────────────────────────────

/**
 * The environment of the f32 spec's run. A child started from inside a test
 * would otherwise inherit the runner's context variable and report to its
 * parent instead of printing its own verdict.
 *
 * @param {string} shaderPath Absolute path of the shader to read.
 * @returns {NodeJS.ProcessEnv} The environment.
 */
function childEnv(shaderPath) {
  const env = { ...process.env, SSR_SHADER_PATH: shaderPath };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

/**
 * Run the f32 spec over a shader file and parse its TAP verdict.
 *
 * @param {string} shaderPath Absolute path of the shader to read.
 * @returns {Promise<{status: number|null, ok: string[], notOk: string[], pass: number, fail: number, stderr: string}>}
 */
function runFrameSpec(shaderPath) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(
      process.execPath,
      ["--test", "--test-reporter=tap", FRAME_SPEC],
      { cwd: ROOT, env: childEnv(shaderPath), timeout: 120000 },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (status) => {
      const lines = stdout.split("\n");
      const names = (prefix) =>
        lines
          .filter((l) => l.startsWith(prefix))
          .map((l) => l.replace(/^(not )?ok \d+ - /, "").split(" ")[0]);
      const count = (key) =>
        Number(
          (lines.find((l) => l.startsWith(`# ${key} `)) ?? "").split(" ")[2],
        );
      resolveRun({
        status,
        ok: names("ok "),
        notOk: names("not ok "),
        pass: count("pass"),
        fail: count("fail"),
        stderr,
      });
    });
  });
}

/**
 * Replace one exact fragment, failing if it is not there exactly once.
 *
 * @param {string} source Shader text.
 * @param {string} from Fragment.
 * @param {string} to Replacement.
 * @returns {string} The mutated text.
 */
function mutate(source, from, to) {
  const at = source.indexOf(from);
  assert.ok(at >= 0, `mutant target not found in the f16 shader: ${from}`);
  assert.equal(
    source.indexOf(from, at + 1),
    -1,
    `mutant target not unique in the f16 shader: ${from}`,
  );
  return source.slice(0, at) + to + source.slice(at + from.length);
}

const BISECT_RETURN =
  "return select(pos + halfStep, pos - halfStep, (diff > 0.0) == (hitDiff > 0.0));";

// The f32 spec's six inertness images, and the checks each must turn red.
const MUTANTS = {
  oldCorners: {
    edit: (s) =>
      mutate(
        mutate(
          s,
          "select(-1.0, 3.0, vertexIndex == 1.0)",
          "select(-1.0, 1.0, vertexIndex == 1.0)",
        ),
        "select(-1.0, 3.0, vertexIndex == 2.0)",
        "select(-1.0, 1.0, vertexIndex == 2.0)",
      ),
    red: ["A1", "A2"],
  },
  noUnprojectFlip: {
    edit: (s) =>
      mutate(
        s,
        "return vec2<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);",
        "return vec2<f32>(uv.x * 2.0 - 1.0, uv.y * 2.0 - 1.0);",
      ),
    red: ["B1", "B2", "B4", "B5"],
  },
  noProjectFlip: {
    edit: (s) =>
      mutate(
        s,
        "return vec2<f32>(ndc.x * 0.5 + 0.5, 1.0 - (ndc.y * 0.5 + 0.5));",
        "return vec2<f32>(ndc.x * 0.5 + 0.5, ndc.y * 0.5 + 0.5);",
      ),
    red: ["B1", "B2", "B4", "B5"],
  },
  logDepthUnreachable: {
    edit: (s) =>
      mutate(s, "if (ssr.flags.y > 0.5", "if (false && ssr.flags.y > 0.5"),
    red: ["B5"],
    // The flag-off path does not need the log reverse.
    green: ["B1", "B4"],
  },
  alwaysBack: {
    edit: (s) => mutate(s, BISECT_RETURN, "return pos - halfStep;"),
    red: ["C1"],
  },
  neverBack: {
    edit: (s) => mutate(s, BISECT_RETURN, "return pos + halfStep;"),
    red: ["C1"],
  },
};

const FRAME_CHECKS = [
  "A1",
  "A2",
  "B1",
  "B2",
  "B3",
  "B4",
  "B5",
  "B6",
  "C1",
  "C2",
  "M0",
  "M1",
  "M2",
  "M3",
  "M4",
];

// Every run is started at once: each is its own process over its own copy of
// the shader, and they take seconds apiece, so the tests below read verdicts.
const RUNS = await withLaneTmp("ssr-f16-", async (dir) => {
  const jobs = {};
  const images = { shipped: F16, control: `// comment only\n${F16}` };
  // A mutant whose fragment is missing from the f16 text fails its own M test
  // by name; it must not stop F1 from reading the shipped file's verdict.
  const unbuilt = {};
  for (const [name, mutant] of Object.entries(MUTANTS)) {
    try {
      images[name] = mutant.edit(F16);
    } catch (error) {
      unbuilt[name] = { buildError: error.message };
    }
  }
  for (const [name, image] of Object.entries(images)) {
    jobs[name] = path.join(dir, `${name}.wgsl`);
    fs.writeFileSync(jobs[name], image);
  }
  const names = Object.keys(jobs);
  const results = await Promise.all(names.map((n) => runFrameSpec(jobs[n])));
  return {
    ...unbuilt,
    ...Object.fromEntries(names.map((n, i) => [n, results[i]])),
  };
});

test("F1 the f16 shader passes all fifteen frame, coverage and refinement checks", () => {
  assert.ok(F16.includes("enable f16;"), "F16 variant must enable f16");
  assert.ok(!F32.includes("enable f16;"), "F32 variant must not enable f16");
  const run = RUNS.shipped;
  assert.equal(run.stderr.trim(), "", "the f32 spec wrote to stderr");
  assert.deepEqual(
    run.notOk,
    [],
    `the f16 shader fails: ${run.notOk.join(", ")}`,
  );
  assert.deepEqual(run.ok, FRAME_CHECKS, "all fifteen checks ran, in order");
  assert.equal(run.pass, 15);
  assert.equal(run.fail, 0);
  assert.equal(run.status, 0);
});

test("F2 a comment-only edit of the f16 text stays green (the mutants below are not red by accident)", () => {
  const run = RUNS.control;
  assert.deepEqual(run.notOk, []);
  assert.equal(run.pass, 15);
});

for (const [name, mutant] of Object.entries(MUTANTS)) {
  test(`M ${name}: the f16 text with this image goes red where the f32 checks do`, () => {
    const run = RUNS[name];
    assert.equal(run.buildError, undefined, `${name}: ${run.buildError}`);
    assert.notEqual(run.status, 0, `${name}: the run must fail`);
    for (const check of mutant.red) {
      assert.ok(
        run.notOk.includes(check),
        `${name}: ${check} must be red (red: ${run.notOk.join(", ")})`,
      );
    }
    for (const check of mutant.green ?? []) {
      assert.ok(
        run.ok.includes(check),
        `${name}: ${check} must stay green (red: ${run.notOk.join(", ")})`,
      );
    }
  });
}
