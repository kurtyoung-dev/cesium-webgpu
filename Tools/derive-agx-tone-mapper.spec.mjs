// derive-agx-tone-mapper.spec.mjs
//
// @purpose Binds the four AgX shader copies (GLSL, WGSL f32, WGSL f16, the csm chunk) to Tools/derive-agx-tone-mapper.mjs: every numeric literal accounted for, no value equal to a published AgX value of the same role, the reference operator's laws (infinite input and the glint included), each copy executed from its own text against the reference at the shipped look and at a non-default one, no copy outside the table, and both searches reproducing their stored parameters.
// @status ACTIVE
//
// WHAT IS EXECUTED, AND HOW FAR. Each copy is read from the engine source (the
// WGSL file through the engine's own preprocessor, once per variant) and run by
// `Tools/visual-regression/lib/wgsl-mini-eval.mjs`, which evaluates the copy's
// own statements: no arithmetic is transcribed here. Two declared text steps
// come first: the GLSL copy's declarations are respelled as WGSL (`float x =`
// becomes `let x =`, a function header becomes `fn name(p: type)`, a `const`
// gets a WGSL type), and the f16 variant's `h` literal suffixes are dropped.
// For the test look a third step writes that look's values over the copy's
// own HUE_KEEP, SATURATION, ROLLOFF and ROLLOFF_START declarations.
// Precision model: every literal and every operation result is rounded to f32
// (`Math.fround`), with correctly rounded builtins (a device's `pow` and
// `log2` may be less exact). The f16 copy runs its operator in f32 by its own
// text; its f16 output, and its input where its signature takes f16, are
// modelled by rounding them with `Math.f16round`. The kit cannot run a whole fragment entry point, so the
// spec calls the operator function the entry point calls.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  AMPLIFICATION_LIMIT,
  BOTTOM_CODE,
  CURVE,
  DIFFUSE_WHITE_CODE,
  END_STOP_CODES,
  EXPOSURES,
  GAMUT,
  LOOKS,
  MID_GREY,
  SAMPLES,
  SHIPPED_LOOK,
  amplification,
  curve,
  evaluate,
  formatLiteral,
  matrices,
  operator,
  searchCurve,
  searchGamut,
  shaderConstants,
} from "./derive-agx-tone-mapper.mjs";
import {
  compileFunction,
  readConstants,
  stripComments,
  vec,
} from "./visual-regression/lib/wgsl-mini-eval.mjs";
import {
  preprocess,
  readEngineShader,
  shaderDefines,
} from "./visual-regression/lib/wgsl-variant.mjs";
import {
  ENGINE_SOURCE_ROOT,
  engineShaderPath,
} from "./visual-regression/lib/engine-shader-source.mjs";

// The table names each copy by its path below packages/engine/Source, the form
// the engine sweep below reports; each is resolved through the kit.
const engineRelative = (absolute) =>
  path.relative(ENGINE_SOURCE_ROOT, absolute).split(path.sep).join("/");

const TONEMAPPING_WGSL = engineRelative(
  engineShaderPath("Shaders/WebGPU/PostProcess/Tonemapping.wgsl"),
);

// The four copies: one table, and every assertion below is one loop over it.
const COPIES = Object.freeze([
  {
    id: "glsl",
    file: "Shaders/PostProcessStages/AgxTonemapping.glsl",
    language: "glsl",
    prefix: "AGX_",
    fn: "agx",
    variant: (s) => s,
    f16: false,
  },
  {
    id: "wgsl-f32",
    file: TONEMAPPING_WGSL,
    language: "wgsl",
    prefix: "AGX_",
    fn: "agx",
    variant: (s) => preprocess(s, 0, 0, 0),
    f16: false,
  },
  {
    id: "wgsl-f16",
    file: TONEMAPPING_WGSL,
    language: "wgsl",
    prefix: "AGX_",
    fn: "agx",
    variant: (s) =>
      preprocess(s, 0, 0, shaderDefines.ShaderDefineExt.SHADER_F16),
    f16: true,
  },
  {
    id: "csm-chunk",
    file: engineRelative(
      engineShaderPath("Shaders/WebGPU/chunks/functions/csm_tonemapping.wgsl"),
    ),
    language: "wgsl",
    prefix: "CSM_AGX_",
    fn: "csm_agx",
    variant: (s) => s,
    f16: false,
  },
]);

// The helpers of the operator, in the order a copy declares them; the last is
// the operator the caller invokes.
const FUNCTIONS = ["Curve", "FitGamut", "ToOklab", "FromOklab", "Tonemap"];

// The only literals the operator's functions may hold outside the generated
// constant block: zero and one (clamps, guards, blends) and the three of the
// cube root.
const STRUCTURAL = new Set([0, 1, 3]);

// The literals of the operator this one replaced that identify a published
// implementation, held only as digests (the first 16 hex digits of SHA-256 of
// `String(value)`, value taken without its sign): its inset and outset matrix
// entries, its exposure range, its sigmoid coefficients and its chroma
// roll-off coefficients. Role-free values it also held (zero, one, a half, six,
// one third, small epsilons) and the Oklab matrices are not listed. None may
// come back, in a copy or in the generator's output.
const REMOVED_DIGESTS = new Set([
  "0003dc8ba4e379d0",
  "006193c141e2bc92",
  "02bcdf4c2abb68df",
  "0349158ed1327685",
  "039b1ad254befdf9",
  "081475cf0e4c96f7",
  "0983cd102c7e976f",
  "0f6f1561c8a4942c",
  "1778e31697721442",
  "1b339079e9b89772",
  "1bd2870febb59643",
  "231bd58a2f7a50f4",
  "2af765db0219612b",
  "39bef1761c5d6330",
  "3b3b4f624be9b8c3",
  "3d4f7fe57ba1d394",
  "3d8a774eaf8f8ac6",
  "3f45e17d61ba1edc",
  "41d3709037d51b67",
  "46d3d6e77827002e",
  "4b20bc68974a8405",
  "5411a7c850d25e17",
  "5a324f7d91ecc6cf",
  "5d5dc8b23b015c8b",
  "7cca69234bbb782c",
  "7d0535f43e486d34",
  "a08f47cf1dcbfa15",
  "b3fd47237676a435",
  "bad67e764cfc1a78",
  "c319d3829eb228b4",
  "d08409a38fee59ce",
  "d08b4acbb341d57c",
  "d12d6c3a36f4e014",
  "d35e6b85bb18a24e",
  "da00cd149367a297",
  "dd0239552032aa89",
  "de0071bf406cfd5a",
  "dea347f1e08c1c07",
  "f48c17eeaa08f046",
  "fe637f93ba6a4ac9",
  "ff08c14a06d8852e",
]);
const digest = (v) =>
  crypto
    .createHash("sha256")
    .update(String(Math.abs(v)))
    .digest("hex")
    .slice(0, 16);

const NUMBER = /(?<![A-Za-z0-9_.])(\d+\.\d*|\.\d+|\d+)(?:[eE][-+]?\d+)?h?/g;
const literals = (text) =>
  [...text.matchAll(NUMBER)].map((m) => Number(m[0].replace(/h$/, "")));
// In a constant's value a minus sign belongs to the literal.
const SIGNED = /(?<![A-Za-z0-9_.])-?(\d+\.\d*|\.\d+|\d+)(?:[eE][-+]?\d+)?/g;
const signedLiterals = (text) =>
  [...text.matchAll(SIGNED)].map((m) => Number(m[0]));

const f32 = Math.fround;
const f16 = Math.f16round;
// f16 on a device that flushes subnormals (below 2^-14) to zero.
const f16Flushed = (v) => (Math.abs(f16(v)) < 2 ** -14 ? 0 : f16(v));
const display8 = (v) => 255 * Math.pow(Math.min(1, Math.max(0, v)), 1 / 2.2);
const REFERENCE = operator(GAMUT, LOOKS[SHIPPED_LOOK]);

// A look that is not the shipped one: every look setting the shipped look
// holds at "no change" (and so multiplies by zero) is moved off it. Each copy
// runs at this look by substituting these constants in its own text.
const TEST_LOOK = Object.freeze({
  ...LOOKS[SHIPPED_LOOK],
  hueKeep: 0.4,
  saturation: 0.8,
  rolloff: 0.6,
  rolloffStart: 0.7,
});
const TEST_LOOK_CONSTANTS = {
  HUE_KEEP: TEST_LOOK.hueKeep,
  SATURATION: TEST_LOOK.saturation,
  ROLLOFF: TEST_LOOK.rolloff,
  ROLLOFF_START: TEST_LOOK.rolloffStart,
};

// Values published AgX implementations use, by role (sobotka/AgX as the
// replaced licence entry recorded it, the minimal AgX shader, three.js and
// Filament for the range; Blender's AgX for the powers, the slope and the
// pivot). None of ours may lie within the margin of the published value of its
// role: at least half a stop at each range end and on the span, 0.1 on a power
// and on the slope.
const HALF_STOP = 0.5;
const PUBLISHED_STOPS_BELOW = 10;
const PUBLISHED_STOPS_ABOVE = 6.5;
const PUBLISHED_SPAN = PUBLISHED_STOPS_BELOW + PUBLISHED_STOPS_ABOVE;
const OURS = curve(LOOKS[SHIPPED_LOOK]);
const NOT_EQUAL = Object.freeze([
  {
    role: "stops under middle grey (bottom end)",
    published: PUBLISHED_STOPS_BELOW,
    ours: CURVE.stopsBelow,
    margin: HALF_STOP,
  },
  {
    role: "stops over middle grey (top end)",
    published: PUBLISHED_STOPS_ABOVE,
    ours: CURVE.stopsAbove,
    margin: HALF_STOP,
  },
  {
    role: "span of the range, stops",
    published: PUBLISHED_SPAN,
    ours: CURVE.stopsBelow + CURVE.stopsAbove,
    margin: HALF_STOP,
  },
  { role: "toe power", published: 1.5, ours: CURVE.toe, margin: 0.1 },
  { role: "shoulder power", published: 1.5, ours: CURVE.shoulder, margin: 0.1 },
  { role: "slope at the pivot", published: 2.4, ours: OURS.slope, margin: 0.1 },
  {
    role: "pivot in (encoded middle grey)",
    published: PUBLISHED_STOPS_BELOW / PUBLISHED_SPAN,
    ours: OURS.pivotIn,
    margin: 0.02,
  },
  {
    role: "pivot out (curve value at middle grey)",
    published: Math.pow(MID_GREY, 1 / 2.4),
    ours: OURS.pivotOut,
    margin: 0.01,
  },
]);

// The published encoding, u = (log2 x - min_ev) / (max_ev - min_ev), and the
// distance every copy's own encoding must keep from it over the copy's range,
// as functions (the largest difference): half a stop in the published
// encoding's units. Two encodings of different span cross at one exposure, so
// the least difference is reported, not bounded; the span and the encoded
// middle grey that fix an encoding are rows of NOT_EQUAL.
const publishedEncoding = (log2x) =>
  (log2x - (Math.log2(MID_GREY) - PUBLISHED_STOPS_BELOW)) / PUBLISHED_SPAN;
const ENCODING_DISTANCE = HALF_STOP / PUBLISHED_SPAN;

/**
 * The copy's region: from its first generated constant to the end of its
 * operator function, comments removed.
 */
function region(copy) {
  const text = stripComments(
    copy.variant(readEngineShader(copy.file)).replace(/\r\n/g, "\n"),
  );
  const startRe =
    copy.language === "wgsl"
      ? new RegExp(`^const ${copy.prefix}`, "m")
      : new RegExp(`^const (?:vec3|float) ${copy.prefix}`, "m");
  const start = text.search(startRe);
  assert.ok(start >= 0, `${copy.id}: no generated constant block`);
  const mainRe =
    copy.language === "wgsl"
      ? new RegExp(`\\bfn ${copy.fn}Tonemap\\s*\\(`)
      : new RegExp(`\\bvec3 ${copy.fn}Tonemap\\s*\\(`);
  const mainAt = text.search(mainRe);
  assert.ok(mainAt > start, `${copy.id}: no ${copy.fn}Tonemap after the block`);
  let depth = 0;
  let end = text.indexOf("{", mainAt);
  for (; end < text.length; end++) {
    if (text[end] === "{") depth++;
    else if (text[end] === "}" && --depth === 0) break;
  }
  return { text, body: text.slice(start, end + 1) };
}

/** The constant block: name (without prefix) to its literal values. */
function constantBlock(copy, body) {
  const re =
    copy.language === "wgsl"
      ? new RegExp(
          `^const ${copy.prefix}(\\w+): (?:vec3<f32>|f32) = ([^;]+);$`,
          "gm",
        )
      : new RegExp(
          `^const (?:vec3|float) ${copy.prefix}(\\w+) = ([^;]+);$`,
          "gm",
        );
  return [...body.matchAll(re)].map((m) => ({
    name: m[1],
    values: signedLiterals(m[2].replace(/vec3(?:<f32>)?\(/, "(")),
    line: m[0],
  }));
}

/** The GLSL copy respelled as WGSL for the evaluator (declarations only). */
function glslAsWgsl(text) {
  const wgslType = { float: "f32", vec2: "vec2<f32>", vec3: "vec3<f32>" };
  return text
    .replace(
      /^const (vec3|float) (\w+) = ([^;]+);$/gm,
      (m, type, name, value) => `const ${name}: ${wgslType[type]} = ${value};`,
    )
    .replace(
      /^(float|vec2|vec3) (\w+)\(([^)]*)\)\s*\{/gm,
      (m, type, name, params) =>
        `fn ${name}(${params
          .split(",")
          .map((p) => p.trim().split(/\s+/))
          .filter((p) => p.length === 2)
          .map(([t, n]) => `${n}: ${wgslType[t]}`)
          .join(", ")}) -> ${wgslType[type]} {`,
    )
    .replace(/\b(?:float|vec2|vec3) (\w+) =/g, "let $1 =");
}

const roundValue = (v) =>
  typeof v === "number"
    ? f32(v)
    : v && typeof v === "object" && "x" in v
      ? vec(f32(v.x), f32(v.y), f32(v.z))
      : v;

/**
 * The copy as a callable: rgb array in, rgb array out. `substitute` maps a
 * constant's name (without prefix) to the value written in its place.
 */
function compileCopy(copy, substitute = {}, { flushSubnormals = false } = {}) {
  let source = region(copy).text;
  for (const [name, value] of Object.entries(substitute)) {
    const declaration = new RegExp(
      `^(const (?:float )?${copy.prefix}${name}(?:: f32)? = )[^;]+;`,
      "m",
    );
    assert.match(source, declaration, `${copy.id}: no constant ${name}`);
    source = source.replace(declaration, `$1${formatLiteral(value)};`);
  }
  if (copy.language === "glsl") source = glslAsWgsl(source);
  if (copy.f16) source = source.replace(/(\d)h\b/g, "$1");
  const constants = Object.fromEntries(
    Object.entries(readConstants(source)).map(([k, v]) => [k, roundValue(v)]),
  );
  const globals = { ...constants, __round: f32, __functions: {} };
  const names = FUNCTIONS.map((f) => `${copy.fn}${f}`);
  for (const name of names.slice(0, -1)) {
    globals.__functions[name] = compileFunction(source, name, globals);
  }
  const main = compileFunction(source, names.at(-1), globals);
  // The input is narrowed to f16 only where the operator's own signature takes
  // f16; a device may then also flush an f16 subnormal to zero.
  const takesHalf = new RegExp(
    String.raw`\bfn ${names.at(-1)}\(\s*\w+\s*:\s*vec3<f16>`,
  ).test(source);
  const narrow = flushSubnormals ? f16Flushed : f16;
  return (rgb) => {
    const input = takesHalf ? rgb.map(narrow) : rgb.map(f32);
    const out = main(vec(...input));
    const lanes = [out.x, out.y, out.z];
    return copy.f16 ? lanes.map(f16) : lanes;
  };
}

/** Inputs for the agreement measure: the objective's samples and a grey ramp. */
function agreementInputs() {
  const inputs = [];
  for (const base of SAMPLES) {
    for (const e of EXPOSURES) {
      inputs.push(base.map((v) => v * 0.18 * 2 ** e));
    }
  }
  for (let e = -12; e <= 10; e += 0.25) {
    inputs.push([0.18 * 2 ** e, 0.18 * 2 ** e, 0.18 * 2 ** e]);
  }
  return inputs;
}

/**
 * Largest channel difference from the reference, in 8-bit display steps, and
 * the input where it occurs.
 */
function agreement(run, reference = REFERENCE) {
  let worst = 0;
  let at = null;
  for (const x of agreementInputs()) {
    const a = run(x);
    const b = reference(x);
    for (let i = 0; i < 3; i++) {
      const d = Math.abs(display8(a[i]) - display8(b[i]));
      if (d > worst) {
        worst = d;
        at = { x, copy: a, reference: b };
      }
    }
  }
  return { steps: worst, at };
}

// The bound each copy must meet against the reference, in 8-bit display
// steps (the measured value is printed by the test). The f16 copy's only f16
// rounding is its output's.
const AGREEMENT_BOUND = { f32: 0.01, f16: 0.1 };

// Inputs outside the ordinary range: zero, negative, mixed, very large and
// infinite. The f16 entry point clamps its input to 65000 before the operator,
// so that is the largest finite value the f16 copy is given; the operator
// function itself is given Infinity in every copy.
const extremeInputs = (big) => [
  [0, 0, 0],
  [-1, -1, -1],
  [-1, 0.5, 2],
  [big, big, big],
  [big, 0, 0],
  [0, big, 0],
  [0, 0, big],
  [big, -5, 3],
  [1e-30, 0, 0],
  [Infinity, 0, 0],
  [0, Infinity, 0],
  [0, 0, Infinity],
  [Infinity, -5, 3],
  [Infinity, 1, Infinity],
  [Infinity, Infinity, Infinity],
];

/** The laws every operator obeys: the reference and each copy alike. */
function assertLaws(label, run, { greyTolerance, big }) {
  for (let e = -CURVE.stopsBelow; e <= CURVE.stopsAbove; e += 0.25) {
    const g = 0.18 * 2 ** e;
    const [r, gg, b] = run([g, g, g]);
    assert.ok(
      Math.abs(r - gg) <= greyTolerance && Math.abs(b - gg) <= greyTolerance,
      `${label}: grey ${g} at ${e} stops leaves grey (${r}, ${gg}, ${b})`,
    );
  }
  let previous = -Infinity;
  for (let e = -14; e <= 12; e += 1 / 16) {
    const g = 0.18 * 2 ** e;
    const y = run([g, g, g])[1];
    assert.ok(
      y >= previous - greyTolerance,
      `${label}: the grey axis decreases at ${e} stops (${previous} to ${y})`,
    );
    previous = Math.max(previous, y);
  }
  const mid = run([0.18, 0.18, 0.18]);
  assert.ok(
    mid.every((v) => Math.abs(v - 0.18) <= 0.005),
    `${label}: middle grey 0.18 comes out as ${mid.join(", ")}`,
  );
  assert.deepEqual(run([0, 0, 0]), [0, 0, 0], `${label}: 0 does not give 0`);
  for (const x of extremeInputs(big)) {
    const out = run(x);
    assert.ok(
      out.every((v) => Number.isFinite(v) && v >= 0 && v <= 1),
      `${label}: ${x.join(", ")} gives ${out.join(", ")}, not finite in [0, 1]`,
    );
  }
  const white = run([Infinity, Infinity, Infinity]);
  assert.ok(
    white.every((v) => display8(v) >= 254.5),
    `${label}: three infinite channels give ${white.join(", ")}, not white`,
  );
  // A sun glint on water, bright in red and green: near white, its channels
  // within 0.18 of each other.
  const glint = run([50, 20, 0.5]);
  assert.ok(
    glint[0] > 0.9 &&
      glint[1] > 0.88 &&
      glint[2] > 0.78 &&
      Math.max(...glint) - Math.min(...glint) < 0.18,
    `${label}: the glint (50, 20, 0.5) gives ${glint.join(", ")}`,
  );
}

test("the curve search and the gamut search reproduce the stored parameters", () => {
  assert.deepEqual(
    searchCurve(),
    { ...CURVE },
    "the curve search does not reproduce CURVE",
  );
  assert.deepEqual(
    searchGamut(),
    { k: [...GAMUT.k], rot: [...GAMUT.rot], restore: [...GAMUT.restore] },
    "the search does not reproduce GAMUT",
  );
});

test("no value of ours lies within the margin of a published AgX value of its role", (t) => {
  for (const row of NOT_EQUAL) {
    const distance = Math.abs(row.ours - row.published);
    t.diagnostic(
      `${row.role}: ours ${row.ours.toFixed(4)}, published ${row.published.toFixed(4)}, distance ${distance.toFixed(4)} (margin ${row.margin})`,
    );
    assert.ok(
      distance > row.margin,
      `${row.role}: ours ${row.ours} is within ${row.margin} of the published ${row.published}`,
    );
  }
  // The encoding each copy holds, read from its own text.
  for (const copy of COPIES) {
    const block = constantBlock(copy, region(copy).body);
    const value = (name) => block.find((c) => c.name === name).values[0];
    const scale = value("LOG_SCALE");
    const offset = value("LOG_OFFSET");
    let least = Infinity;
    let largest = 0;
    for (let i = 0; i <= 1000; i++) {
      const log2x = (i / 1000 - offset) / scale;
      const d = Math.abs(log2x * scale + offset - publishedEncoding(log2x));
      least = Math.min(least, d);
      largest = Math.max(largest, d);
    }
    t.diagnostic(
      `${copy.id}: the encoding differs from the published one by up to ${largest.toFixed(4)} (least ${least.toFixed(4)})`,
    );
    assert.ok(
      largest > ENCODING_DISTANCE,
      `${copy.id}: the encoding differs from the published one by at most ${largest} (bound ${ENCODING_DISTANCE})`,
    );
  }
});

test("the reference operator obeys the laws, keeps hue and limits the outset", () => {
  assertLaws("reference", REFERENCE, { greyTolerance: 1e-9, big: 1e6 });
  const terms = evaluate(REFERENCE);
  assert.ok(
    terms.hue <= 2.0,
    `reference: mean hue drift ${terms.hue.toFixed(3)} degrees exceeds 2.0`,
  );
  const amp = amplification(matrices(GAMUT).outset);
  assert.ok(
    amp <= AMPLIFICATION_LIMIT,
    `reference: outset amplification ${amp} exceeds ${AMPLIFICATION_LIMIT}`,
  );
  for (const { inset, outset } of [matrices(GAMUT)]) {
    for (const row of [...inset, ...outset]) {
      assert.ok(
        Math.abs(row[0] + row[1] + row[2] - 1) < 1e-12,
        "reference: a matrix row does not sum to one",
      );
    }
  }
});

test("every literal of each copy is generated, Oklab, or structural", () => {
  const expected = shaderConstants();
  for (const copy of COPIES) {
    const { body } = region(copy);
    const block = constantBlock(copy, body);
    assert.deepEqual(
      block.map((c) => c.name),
      expected.map((c) => c.name),
      `${copy.id}: the constant block's names differ from the generator's`,
    );
    for (const [i, c] of block.entries()) {
      const want = [expected[i].value].flat();
      assert.equal(
        c.values.length,
        want.length,
        `${copy.id}: ${copy.prefix}${c.name} has ${c.values.length} literals`,
      );
      for (const [lane, v] of c.values.entries()) {
        const w = want[lane];
        assert.ok(
          w === 0 ? v === 0 : Math.abs(v - w) <= 1e-8 * Math.abs(w),
          `${copy.id}: ${copy.prefix}${c.name} lane ${lane} is ${v}; the generator (${expected[i].kind}) says ${w}`,
        );
      }
    }
    // Outside the block, only structural literals.
    let rest = body;
    for (const c of block) rest = rest.replace(c.line, "");
    for (const v of literals(rest)) {
      assert.ok(
        STRUCTURAL.has(v),
        `${copy.id}: literal ${v} in the operator's functions is not generated`,
      );
    }
    // The region holds the operator's functions and nothing else.
    const declared = [
      ...rest.matchAll(
        copy.language === "wgsl"
          ? /\bfn (\w+)\s*\(/g
          : /^(?:float|vec2|vec3) (\w+)\s*\(/gm,
      ),
    ].map((m) => m[1]);
    assert.deepEqual(
      declared,
      FUNCTIONS.map((f) => `${copy.fn}${f}`),
      `${copy.id}: the operator's functions`,
    );
  }
});

test("no literal of the replaced operator comes back", () => {
  for (const copy of COPIES) {
    for (const v of literals(region(copy).body)) {
      assert.ok(
        !REMOVED_DIGESTS.has(digest(v)),
        `${copy.id}: a literal of the replaced operator is back (digest ${digest(v)})`,
      );
    }
  }
  for (const { name, value } of shaderConstants()) {
    for (const v of [value].flat()) {
      for (const form of [v, Number(formatLiteral(v))]) {
        assert.ok(
          !REMOVED_DIGESTS.has(digest(form)),
          `generator: ${name} is a literal of the replaced operator`,
        );
      }
    }
  }
});

// The engine's source tree, swept for copies of the operator: shader files,
// TypeScript and JavaScript, the two registries that hold tone-mapping text
// included. A `.js` file under Shaders/ with a `.glsl` or `.wgsl` beside it is
// the build's generated module of that file, which the sweep reads instead.
const ENGINE_SOURCE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../packages/engine/Source",
);
const REGISTRIES = [
  "Renderer/WebGPU/WGSLBuiltins.ts",
  "Renderer/WebGPU/WebGPUWgslIncludeChunks.ts",
];
// A declaration of one of the operator's functions, whose name holds `agx`
// followed by the name of a step (`Tonemap` with any ending, as in
// `agxTonemapping`, except a post-process stage factory such as
// `createAgxTonemappingStage`): a WGSL `fn`; a GLSL function (void, scalar or
// vector return) or function-like macro; a JavaScript or TypeScript function
// (generic included); a function held in a `const`, `let` or `var` (any arrow,
// async, typed, generic), assigned to a member or assigned after it is
// declared; a method or a class field (typed or not); or an object property,
// quoted or not, holding a function. SWEEP_CASES lists the shapes. Each call
// builds its own pattern without the global flag, so no match position carries
// from one file to the next. Accepted limits: an interface member typed as a
// function (`agxTonemap: (c: T) => T;`), a comment that quotes a declaration
// and a value that is not a function but starts with a parenthesis
// (`const agxCurve = (a + b) * 2;`) are flagged too, since a pattern cannot
// tell them from a copy and comments are not stripped.
const STEP_NAME = String.raw`\w*agx(?:Tonemap(?!\w*Stage\b)\w*|Curve|FitGamut|ToOklab|FromOklab)`;
const TYPE_PARAMETERS = String.raw`(?:<[^<>;]*>\s*)?`;
const FUNCTION_VALUE = String.raw`(?:async\b|function\b|\(|<[^<>;]*>\s*\(|\w+\s*=>)`;
const operatorDeclaration = () =>
  new RegExp(
    [
      String.raw`\b(?:fn|function|void|float|vec[234])\s+${STEP_NAME}\s*${TYPE_PARAMETERS}\(`,
      String.raw`#\s*define\s+${STEP_NAME}\(`,
      String.raw`\b(?:const|let|var)\s+${STEP_NAME}\s*(?::[^;]*?)?=\s*${FUNCTION_VALUE}`,
      String.raw`\.\s*${STEP_NAME}\s*=\s*${FUNCTION_VALUE}`,
      String.raw`(?:^|[{,;])\s*(?:(?:async|static|public|private|protected|readonly|override)\s+)*["']?${STEP_NAME}["']?\s*(?:${TYPE_PARAMETERS}\([^()]*\)\s*(?::[^{;]*)?\{|:\s*${FUNCTION_VALUE}|(?::[^;\n,{}]*?)?=\s*${FUNCTION_VALUE})`,
    ].join("|"),
    "im",
  );
const tonemapDeclarations = (text) =>
  [
    ...text.matchAll(
      /\b(?:fn|function|float|vec[234])\s+\w*agxTonemap\w*\s*\(/gi,
    ),
  ].length;

/** Every swept file of the engine's source, with its text, in walk order. */
function sourceEntries() {
  const entries = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (/\.(?:glsl|wgsl|ts|js|mjs)$/.test(entry.name)) {
        const base = full.replace(/\.js$/, "");
        const generated =
          full.endsWith(".js") &&
          full.includes(`${path.sep}Shaders${path.sep}`) &&
          (fs.existsSync(`${base}.glsl`) || fs.existsSync(`${base}.wgsl`));
        if (!generated) {
          entries.push({
            file: path.relative(ENGINE_SOURCE, full).split(path.sep).join("/"),
            text: fs.readFileSync(full, "utf8"),
          });
        }
      }
    }
  };
  walk(ENGINE_SOURCE);
  return entries;
}

/** The files, in order, that hold a declaration or a matrix literal of the operator. */
function filesHoldingOperator(entries) {
  const spellings = shaderConstants()
    .filter((c) => /^(?:INSET|OUTSET)_/.test(c.name))
    .flatMap((c) => c.value.map(formatLiteral));
  const declaration = operatorDeclaration();
  return entries
    .filter(
      ({ text }) =>
        declaration.test(text) || spellings.some((s) => text.includes(s)),
    )
    .map(({ file }) => file);
}

const TABLE_FILES = [...new Set(COPIES.map((c) => c.file))];

// The shapes the sweep is held to: [shape, text, whether it is the operator].
const SWEEP_CASES = Object.freeze([
  [
    "a WGSL fn",
    "fn fifth_agxTonemap(c: vec3<f32>) -> vec3<f32> { return c; }",
    true,
  ],
  [
    "a GLSL vector function",
    "vec3 czm_agxTonemapping(vec3 c) { return c; }",
    true,
  ],
  ["a step of the operator", "fn agxCurve(u: f32) -> f32 { return u; }", true],
  ["an arrow in a const", "const agxTonemap = (c) => c;", true],
  ["an arrow without parentheses", "const agxTonemap = c => c;", true],
  ["an async arrow", "const agxTonemap = async (c) => c;", true],
  [
    "a typed const",
    "const agxTonemap: (c: number[]) => number[] = (c) => c;",
    true,
  ],
  [
    "a class method",
    "class Stage {\n  agxTonemap(c) {\n    return c;\n  }\n}",
    true,
  ],
  [
    "an object property holding a function",
    "const ops = { agxTonemap: (c) => c };",
    true,
  ],
  [
    "a GLSL void function",
    "void agxTonemap(inout vec3 c) {\n  c = c;\n}",
    true,
  ],
  [
    "a TypeScript generic function",
    "function agxTonemap<T>(c: T): T { return c; }",
    true,
  ],
  ["a GLSL function-like macro", "#define agxTonemap(c) (c)", true],
  [
    "a function assigned to a member",
    "Tonemapper.agxTonemap = function (c) { return c; };",
    true,
  ],
  ["a quoted object property", 'const ops = { "agxTonemap": (c) => c };', true],
  [
    "a class field holding a function",
    "class Stage {\n  agxTonemap = (c) => c;\n}",
    true,
  ],
  [
    "a typed readonly class field",
    "class Stage {\n  readonly agxTonemap: (c: number[]) => number[] = (c) => c;\n}",
    true,
  ],
  [
    "a TypeScript generic arrow",
    "const agxTonemap = <T,>(c: T): T => c;",
    true,
  ],
  [
    "a declared variable assigned later",
    "let agxTonemap;\nagxTonemap = (c) => c;",
    true,
  ],
  [
    "a tone mapper that is not the operator",
    "fn fifthTonemap(c: vec3<f32>) -> vec3<f32> { return c; }",
    false,
  ],
  [
    "a post-process stage factory",
    "export function createAgxTonemappingStage() {\n  return undefined;\n}",
    false,
  ],
  ["a call of the operator", "mapped = agxTonemap(exposed);", false],
]);

test("the sweep finds a planted copy wherever the walk meets it", (t) => {
  const entries = sourceEntries();
  // Each case goes first, last, and right after each table file: a pattern
  // that kept its position from the file before would step over it there.
  for (const [shape, text, isOperator] of SWEEP_CASES) {
    const scratch = [];
    let n = 0;
    const plant = () => scratch.push({ file: `Planted/${n++}.wgsl`, text });
    plant();
    for (const entry of entries) {
      scratch.push(entry);
      if (TABLE_FILES.includes(entry.file)) plant();
    }
    plant();
    const found = filesHoldingOperator(scratch);
    const flagged = [...Array(n).keys()].filter((i) =>
      found.includes(`Planted/${i}.wgsl`),
    );
    t.diagnostic(
      `${isOperator ? "operator" : "not the operator"}, ${shape}: flagged at ${flagged.length} of ${n} positions`,
    );
    for (let i = 0; i < n; i++) {
      if (isOperator) {
        assert.ok(
          flagged.includes(i),
          `the sweep misses the planted copy ${i} of ${n} (${shape}: ${text})`,
        );
      } else {
        assert.ok(
          !flagged.includes(i),
          `the sweep flags ${shape}, which is not the operator, at position ${i} of ${n} (${text})`,
        );
      }
    }
  }
});

test("every copy of the operator in the engine's source is a row of the table", (t) => {
  const entries = sourceEntries();
  const files = entries.map((e) => e.file);
  for (const registry of REGISTRIES) {
    assert.ok(files.includes(registry), `the sweep did not read ${registry}`);
  }
  const holding = filesHoldingOperator(entries);
  t.diagnostic(
    `swept ${files.length} files; the operator is in ${holding.join(", ")}`,
  );
  const tableFiles = TABLE_FILES;
  for (const file of holding) {
    assert.ok(
      tableFiles.includes(file),
      `${file} holds the operator and is not a row of the table`,
    );
  }
  for (const file of tableFiles) {
    const text = readEngineShader(file, { eol: "native" });
    const declared = tonemapDeclarations(text);
    const rows = COPIES.filter((c) => c.file === file).length;
    assert.equal(
      declared,
      rows,
      `${file} declares the operator ${declared} times; the table has ${rows} rows for it`,
    );
  }
});

test("each copy, at a look that is not the shipped one, agrees with the reference at that look", (t) => {
  const reference = operator(GAMUT, TEST_LOOK);
  for (const copy of COPIES) {
    const run = compileCopy(copy, TEST_LOOK_CONSTANTS);
    const { steps, at } = agreement(run, reference);
    const bound = AGREEMENT_BOUND[copy.f16 ? "f16" : "f32"];
    t.diagnostic(
      `${copy.id}: largest difference ${steps.toFixed(4)} 8-bit steps at the test look`,
    );
    assert.ok(
      steps <= bound,
      `${copy.id}: at the test look differs from the reference by ${steps.toFixed(4)} 8-bit steps (bound ${bound}) at ${JSON.stringify(at)}`,
    );
  }
});

// The engine's display gamma, read from the engine: Scene.js sets the default,
// and every tone-mapping arm's display-linear result is shown as the code
// 255 * y^(1 / gamma) (czm_inverseGamma, Tonemapping.wgsl's inverseGamma).
const SCENE_GAMMA = Number(
  /^\s*this\.gamma = ([\d.]+);$/m.exec(
    fs.readFileSync(path.join(ENGINE_SOURCE, "Scene/Scene.js"), "utf8"),
  )[1],
);
const engineShows = (y) => 255 * Math.pow(Math.max(y, 0), 1 / SCENE_GAMMA);

test("each copy meets the curve's criteria on the codes the engine shows at its default gamma", (t) => {
  for (const copy of COPIES) {
    // An f16 input is narrowed as a device that flushes f16 subnormals would
    // narrow it: the bottom of the encoding lies below f16's smallest normal, so
    // a copy that took f16 input would lose its bottom stops there. The f16
    // output keeps its subnormals: a device that flushes them shows codes below
    // 3.1 as black from every arm of the f16 entry, this one included.
    const run = compileCopy(copy, {}, { flushSubnormals: true });
    const block = constantBlock(copy, region(copy).body);
    const value = (name) => block.find((c) => c.name === name).values[0];
    // The range ends, log2 of the scene value, from the copy's own encoding.
    const bottom = -value("LOG_OFFSET") / value("LOG_SCALE");
    const top = (1 - value("LOG_OFFSET")) / value("LOG_SCALE");
    const grey = (log2x) =>
      engineShows(run([2 ** log2x, 2 ** log2x, 2 ** log2x])[1]);
    const measured = [
      ["the bottom end, untone-mapped", engineShows(2 ** bottom), BOTTOM_CODE],
      [
        "the stop above the bottom spans",
        grey(bottom + 1) - grey(bottom),
        END_STOP_CODES,
      ],
      [
        "the stop below the top spans",
        grey(top) - grey(top - 1),
        END_STOP_CODES,
      ],
      ["diffuse white (scene 1.0) shows", grey(0), DIFFUSE_WHITE_CODE],
      [
        "middle grey shows, as every arm shows it",
        grey(Math.log2(MID_GREY)),
        engineShows(MID_GREY),
      ],
    ];
    const tolerance = AGREEMENT_BOUND[copy.f16 ? "f16" : "f32"];
    for (const [what, code, target] of measured) {
      t.diagnostic(
        `${copy.id}: ${what} ${code.toFixed(3)} codes (criterion ${target.toFixed(3)}, gamma ${SCENE_GAMMA})`,
      );
      assert.ok(
        Math.abs(code - target) <= tolerance,
        `${copy.id}: ${what} ${code} codes through the engine's encode at gamma ${SCENE_GAMMA}; the criterion is ${target}`,
      );
    }
  }
});

test("each copy, executed from its own text, obeys the laws and agrees with the reference", (t) => {
  for (const copy of COPIES) {
    const run = compileCopy(copy);
    assertLaws(copy.id, run, {
      greyTolerance: copy.f16 ? 1e-3 : 1e-5,
      big: copy.f16 ? 65000 : 1e6,
    });
    // Reported, not required: a NaN channel. The emulation's min and max
    // pass NaN on; a device's may return the other operand.
    t.diagnostic(
      `${copy.id}: (NaN, 0, 0) gives ${run([NaN, 0, 0]).join(", ")}; (NaN, NaN, NaN) gives ${run([NaN, NaN, NaN]).join(", ")}`,
    );
    const { steps, at } = agreement(run);
    const bound = AGREEMENT_BOUND[copy.f16 ? "f16" : "f32"];
    t.diagnostic(
      `${copy.id}: largest difference ${steps.toFixed(4)} 8-bit steps at ${JSON.stringify(at)}`,
    );
    assert.ok(
      steps <= bound,
      `${copy.id}: differs from the reference by ${steps.toFixed(4)} 8-bit steps (bound ${bound})`,
    );
  }
});
