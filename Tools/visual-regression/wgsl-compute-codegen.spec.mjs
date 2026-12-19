// wgsl-compute-codegen.spec.mjs — pins lib/wgsl-compute-codegen.mjs: the f32
// rounding and u32/i32 wrapping it emits (observed by running a kernel), the
// generator split for barrier-reaching functions, `continue`, the scalar
// clamp / fract / mix builtins and min / max / clamp on f32 vectors (observed
// by running kernels), and that every
// construct outside its type rules throws (with inertness mutants on both).

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { parseComputeModule } from "./lib/wgsl-compute-parser.mjs";
import { generateComputeModule } from "./lib/wgsl-compute-codegen.mjs";
import { compileComputeModule } from "./lib/wgsl-compute-exec.mjs";
import { importMutated } from "./lib/import-mutated.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CODEGEN = path.join(HERE, "lib/wgsl-compute-codegen.mjs");
const EXEC = path.join(HERE, "lib/wgsl-compute-exec.mjs");

const generate = (source, codegen = generateComputeModule) =>
  codegen(parseComputeModule(source));

// One invocation writes four results into a 1x1 rgba32float texture.
const ARITHMETIC = `
@group(0) @binding(0) var Out: texture_storage_2d<rgba32float, write>;
@compute @workgroup_size(1, 1, 1)
fn main(@builtin(local_invocation_id) lid: vec3<u32>) {
  let a = (0.1f + 0.2f) - 0.3f;
  let wrapped = 4294967295u + 2u;
  let product = 65537u * 65537u;
  let negative = i32(lid.x) - 2147483647i - 2i;
  textureStore(Out, vec2<i32>(0, 0), vec4<f32>(a, f32(wrapped), f32(product), f32(negative)));
}
`;

function runArithmetic(exec) {
  const out = {
    width: 1,
    height: 1,
    format: "rgba32float",
    data: new Float32Array(4),
  };
  exec.compileComputeModule(ARITHMETIC).dispatch("main", { 0: out }, [1]);
  return Array.from(out.data);
}

function checkArithmetic(exec) {
  const [a, wrapped, product, negative] = runArithmetic(exec);
  const f = Math.fround;
  // (0.1 + 0.2) - 0.3 is 0 when the sum is rounded to f32 before the
  // subtraction and -7.45e-9 when it is not; the texture store alone would
  // hide the difference, so the residual is what is stored.
  assert.equal(
    a,
    f(f(f(0.1) + f(0.2)) - f(0.3)),
    "every f32 operation rounds, not only the final store",
  );
  assert.notEqual(f(f(0.1) + f(0.2) - f(0.3)), a, "the case can tell");
  assert.equal(wrapped, 1, "u32 addition wraps");
  assert.equal(product, f((65537 * 65537) % 2 ** 32), "u32 multiply wraps");
  assert.equal(negative, f(2147483647), "i32 subtraction wraps to +2^31-1");
}

test("emitted arithmetic rounds f32 and wraps u32 / i32", () => {
  checkArithmetic({ compileComputeModule });
});

test("MUTANT: an f32 operator emitted without F goes red", async () => {
  // The code generator has no imports, so its mutated text loads as a data:
  // URL; the runtime is then loaded with its codegen import pointed at it.
  const source = fs.readFileSync(CODEGEN, "utf8").replace(/\r\n/g, "\n");
  const anchor = "      return `F(${a} ${op} ${b})`;";
  assert.equal(source.split(anchor).length, 2, "anchor occurs once");
  const mutatedUrl = `data:text/javascript;base64,${Buffer.from(
    source.replace(anchor, () => "      return `(${a} ${op} ${b})`;"),
  ).toString("base64")}`;
  const exec = await importMutated(EXEC, [
    [`"${pathToFileURL(CODEGEN).href}"`, `"${mutatedUrl}"`],
  ]);
  assert.throws(() => checkArithmetic(exec), assert.AssertionError);
});

test("functions that reach a barrier become generators; others stay plain", () => {
  const { javascript } = generate(`
var<workgroup> s: array<f32, 4>;
fn plain(x: f32) -> f32 { return x * 2.0; }
fn sync() { workgroupBarrier(); }
fn outer() { sync(); }
@compute @workgroup_size(4, 1, 1)
fn main(@builtin(local_invocation_id) lid: vec3<u32>) { s[lid.x] = plain(1.0); outer(); }
`);
  assert.match(javascript, /function f_plain\(/);
  assert.match(javascript, /function\* f_sync\(/);
  assert.match(javascript, /function\* f_outer\(/, "transitively");
  assert.match(javascript, /function\* f_main\(/);
});

const REJECTED = [
  [
    "component assignment",
    "fn f() { var v = vec2<f32>(1.0, 2.0); v.x = 3.0; }",
    /component assignment/,
  ],
  ["unknown identifier", "fn f() -> f32 { return q; }", /unknown identifier q/],
  [
    "unsupported builtin",
    "fn f() -> f32 { return trunc(1.5); }",
    /unsupported call trunc/,
  ],
  [
    "clamp of a vector between scalars",
    "fn f() -> vec2<f32> { return clamp(vec2<f32>(1.0), 0.0, 0.5); }",
    /clamp on vec2<f32>, AF, AF/,
  ],
  [
    "min on vectors of two sizes",
    "fn f() -> vec2<f32> { return min(vec2<f32>(1.0), vec3<f32>(0.0)); }",
    /min on vec2<f32>, vec3<f32>/,
  ],
  [
    "max on u32 vectors",
    "fn f() -> vec2<u32> { return max(vec2<u32>(1u), vec2<u32>(2u)); }",
    /max on vec2<u32>, vec2<u32>/,
  ],
  [
    "clamp on u32",
    "fn f(a: u32) -> u32 { return clamp(a, 0u, 4u); }",
    /clamp on u32/,
  ],
  [
    "fract on a vector",
    "fn f() -> vec2<f32> { return fract(vec2<f32>(1.5)); }",
    /fract on vec2<f32>/,
  ],
  [
    "mix on vectors",
    "fn f() -> vec3<f32> { return mix(vec3<f32>(0.0), vec3<f32>(1.0), 0.5); }",
    /mix on vec3<f32>/,
  ],
  [
    "matrix constructor",
    "fn f() { let m = mat2x2<f32>(1.0, 0.0, 0.0, 1.0); }",
    /unsupported call mat2x2<f32>/,
  ],
  [
    "dot on scalars",
    "fn f() -> f32 { return dot(1.0, 2.0); }",
    /dot signature/,
  ],
  [
    "textureDimensions at a mip level",
    "@group(0) @binding(0) var T: texture_2d<f32>; fn f() { let d = textureDimensions(T, 1); }",
    /textureDimensions signature/,
  ],
  [
    "u32 + i32",
    "fn f(a: u32, b: i32) -> u32 { return a + b; }",
    /type mismatch/,
  ],
  ["non-bool condition", "fn f(a: u32) { if (a) { } }", /must be bool/],
  ["matrix type", "var<workgroup> m: array<mat4x4<f32>, 2>;", /workgroup type/],
  [
    "storage buffer",
    "@group(0) @binding(0) var<storage, read_write> b: array<f32>;",
    /unsupported module var/,
  ],
  [
    "bind group 1",
    "@group(1) @binding(0) var t: texture_2d<f32>;",
    /only bind group 0/,
  ],
  [
    "an entry parameter other than an invocation id",
    "@compute @workgroup_size(1) fn main(@builtin(workgroup_index) i: u32) { }",
    /entry parameter/,
  ],
];

function checkRejections(codegen) {
  for (const [name, source, message] of REJECTED) {
    assert.throws(() => generate(source, codegen), message, name);
  }
}

test("constructs outside the type rules throw at generation time", () => {
  checkRejections(generateComputeModule);
});

test("MUTANT: with the component-assignment refusal removed, the check goes red", async () => {
  const mutated = await importMutated(CODEGEN, [
    [
      'throw new Error("wgsl-compute-codegen: component assignment");',
      'return "";',
    ],
  ]);
  assert.throws(
    () => checkRejections(mutated.generateComputeModule),
    assert.AssertionError,
  );
});

// WGSL's `continue` in a `for` loop goes to the loop's continuing part: the
// update runs and the next iteration starts. In a nested loop it ends only the
// inner loop's iteration.
const CONTINUE = `
@group(0) @binding(0) var Out: texture_storage_2d<rgba32float, write>;
@compute @workgroup_size(1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  var evens = 0u;
  var visits = 0u;
  for (var i = 0u; i < 10u; i++) {
    visits += 1u;
    if ((i & 1u) == 1u) {
      continue;
    }
    evens += i;
  }
  var inner = 0u;
  for (var j = 0u; j < 3u; j++) {
    for (var k = 0u; k < 4u; k++) {
      if (k >= j) {
        continue;
      }
      inner += 1u;
    }
    inner += 10u;
  }
  textureStore(Out, vec2<i32>(0, 0), vec4<f32>(f32(evens), f32(visits), f32(inner), 0.0));
}
`;

test("continue skips the rest of a for body, runs the update, and ends only the innermost loop's iteration", () => {
  const out = {
    width: 1,
    height: 1,
    format: "rgba32float",
    data: new Float32Array(4),
  };
  compileComputeModule(CONTINUE).dispatch("main", { 0: out }, [1]);
  // evens 0 + 2 + 4 + 6 + 8; all ten iterations visited; the inner loop
  // counts 0, 1 and 2 for j = 0, 1, 2, and each outer iteration adds 10.
  assert.deepEqual(Array.from(out.data), [20, 10, 33, 0]);
});

// Each input texel holds (e, low, high, t); the kernel stores
// (clamp(e, low, high), fract(e), mix(low, high, t), clamp(e, 0.0, 0.5)):
// the scalar f32 forms the atmosphere LUT's base kernels use, the last with
// abstract bounds as in `extractDepolarization`.
const SCALAR_BUILTINS = `
@group(0) @binding(0) var In: texture_2d<f32>;
@group(0) @binding(1) var Out: texture_storage_2d<rgba32float, write>;
@compute @workgroup_size(1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let c = vec2<i32>(i32(gid.x), 0);
  let v = textureLoad(In, c, 0);
  textureStore(Out, c, vec4<f32>(clamp(v.x, v.y, v.z), fract(v.x), mix(v.y, v.z, v.w), clamp(v.x, 0.0, 0.5)));
}
`;

// [case, [e, low, high, t], [clamp, fract, mix, clamp to [0, 0.5]]]. WGSL
// defines clamp(e, low, high) as min(max(e, low), high), fract(e) as
// e - floor(e) (in [0, 1], 1 included: a tiny negative e rounds to 1.0 in
// f32) and mix(a, b, t) as a * (1 - t) + b * t.
const SCALAR_BUILTIN_CASES = [
  ["e inside the range", [0.25, 0, 1, 0], [0.25, 0.25, 0, 0.25]],
  ["e below low; fract of a negative e", [-3.5, -1, 2, 1], [-1, 0.5, 2, 0]],
  ["e above high", [7.75, -1, 2, 0.25], [2, 0.75, -0.25, 0.5]],
  ["low = high = e; an integer has fract 0", [2, 2, 2, 0.5], [2, 0, 2, 0.5]],
  ["e on low", [1, 1, 3, 0.5], [1, 0, 2, 0.5]],
  [
    "a tiny negative e; mix beyond t = 1",
    [Math.fround(-1e-8), 0, 1, 2],
    [0, 1, 2, 0],
  ],
];

test("clamp, fract and mix on f32 scalars compute what WGSL defines, edge values included", () => {
  const n = SCALAR_BUILTIN_CASES.length;
  const input = {
    width: n,
    height: 1,
    format: "rgba32float",
    data: Float32Array.from(SCALAR_BUILTIN_CASES.flatMap(([, e]) => e)),
  };
  const out = {
    width: n,
    height: 1,
    format: "rgba32float",
    data: new Float32Array(n * 4),
  };
  compileComputeModule(SCALAR_BUILTINS).dispatch("main", { 0: input, 1: out }, [
    n,
  ]);
  SCALAR_BUILTIN_CASES.forEach(([name, , expected], i) => {
    assert.deepEqual(
      Array.from(out.data.subarray(i * 4, i * 4 + 4)),
      expected,
      name,
    );
  });
});

// min, max and clamp on two-lane f32 vectors, as the FFT ocean's foam
// advection uses them for its stencil bounds. Texel 0 holds (e, low), texel 1
// (high, f); the kernel stores (min(e, f), max(e, f)) and
// (clamp(e, low, high), clamp(f, low, high)).
const VECTOR_MIN_MAX_CLAMP = `
@group(0) @binding(0) var In: texture_2d<f32>;
@group(0) @binding(1) var Out: texture_storage_2d<rgba32float, write>;
@compute @workgroup_size(1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let a = textureLoad(In, vec2<i32>(0, 0), 0);
  let b = textureLoad(In, vec2<i32>(1, 0), 0);
  let e = vec2<f32>(a.x, a.y);
  let lo = vec2<f32>(a.z, a.w);
  let hi = vec2<f32>(b.x, b.y);
  let f = vec2<f32>(b.z, b.w);
  textureStore(Out, vec2<i32>(0, 0), vec4<f32>(min(e, f), max(e, f)));
  textureStore(Out, vec2<i32>(1, 0), vec4<f32>(clamp(e, lo, hi), clamp(f, lo, hi)));
}
`;

function checkVectorMinMaxClamp(exec) {
  // e = (0.25, -3.5), low = (0, -1), high = (1, 2), f = (-0.5, 7.75): each
  // lane takes a different argument, so a lane read from the wrong index
  // shows. By hand: min = (-0.5, -3.5), max = (0.25, 7.75), clamp(e) =
  // (0.25, -1) (lane 1 below low), clamp(f) = (0, 2) (lane 0 below low, lane
  // 1 above high).
  const input = {
    width: 2,
    height: 1,
    format: "rgba32float",
    data: Float32Array.from([0.25, -3.5, 0, -1, 1, 2, -0.5, 7.75]),
  };
  const out = {
    width: 2,
    height: 1,
    format: "rgba32float",
    data: new Float32Array(8),
  };
  exec
    .compileComputeModule(VECTOR_MIN_MAX_CLAMP)
    .dispatch("main", { 0: input, 1: out }, [1]);
  assert.deepEqual(
    Array.from(out.data),
    [-0.5, -3.5, 0.25, 7.75, 0.25, -1, 0, 2],
  );
}

test("min, max and clamp on f32 vectors compute what WGSL defines, lane by lane", () => {
  checkVectorMinMaxClamp({ compileComputeModule });
});

test("MUTANT: a vector min/max or clamp lane read from lane 0 goes red", async () => {
  const source = fs.readFileSync(CODEGEN, "utf8").replace(/\r\n/g, "\n");
  for (const [anchor, mutated] of [
    ["Math.${e.callee}(v, b[i])", "Math.${e.callee}(v, b[0])"],
    [
      "Math.min(Math.max(v, lo[i]), hi[i])",
      "Math.min(Math.max(v, lo[i]), hi[0])",
    ],
  ]) {
    assert.equal(
      source.split(anchor).length,
      2,
      `anchor occurs once: ${anchor}`,
    );
    const mutatedUrl = `data:text/javascript;base64,${Buffer.from(
      source.replace(anchor, () => mutated),
    ).toString("base64")}`;
    const exec = await importMutated(EXEC, [
      [`"${pathToFileURL(CODEGEN).href}"`, `"${mutatedUrl}"`],
    ]);
    assert.throws(() => checkVectorMinMaxClamp(exec), assert.AssertionError);
  }
});

const ARRAY_COPY = `
@group(0) @binding(0) var InArr: texture_2d_array<f32>;
@group(0) @binding(1) var OutArr: texture_storage_2d_array<rgba16float, write>;
@compute @workgroup_size(1, 1, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let layer = i32(gid.z);
  let v = textureLoad(InArr, vec2<i32>(i32(gid.x), i32(gid.y)), layer, 0);
  textureStore(OutArr, vec2<i32>(i32(gid.x), i32(gid.y)), layer, v + vec4<f32>(f32(layer) * 10.0, 0.0, 0.0, 0.5));
}
`;

function checkArrayCodegen(exec, codegen = generateComputeModule) {
  const srcTex = {
    width: 2,
    height: 1,
    depthOrArrayLayers: 3,
    format: "rgba32float",
    data: Float32Array.from({ length: 24 }, (_, i) => i + 1),
  };
  const dstTex = {
    width: 2,
    height: 1,
    depthOrArrayLayers: 3,
    format: "rgba16float",
    data: new Float32Array(24),
  };
  exec
    .compileComputeModule(ARRAY_COPY)
    .dispatch("main", { 0: srcTex, 1: dstTex }, [2, 1, 3]);
  assert.equal(dstTex.data[0], 1, "layer 0 texel 0.x");
  assert.equal(dstTex.data[8], 19, "layer 1 texel 0.x = 9 + 10");
  assert.equal(dstTex.data[16], 37, "layer 2 texel 0.x = 17 + 20");
  assert.equal(dstTex.data[19], 20.5, "rgba16float preserves 4th channel");

  assert.throws(
    () =>
      generate(
        "@group(0) @binding(0) var A: texture_2d_array<f32>; @compute @workgroup_size(1) fn m() { let v = textureLoad(A, vec2<i32>(0, 0), 0); }",
        codegen,
      ),
    /textureLoad signature/,
  );
  assert.throws(
    () =>
      generate(
        "@group(0) @binding(0) var A: texture_storage_2d_array<rgba16float, write>; @compute @workgroup_size(1) fn m() { textureStore(A, vec2<i32>(0, 0), vec4<f32>(0.0)); }",
        codegen,
      ),
    /textureStore signature/,
  );
}

test("texture_2d_array and texture_storage_2d_array<rgba16float> codegen routes layer indices and enforces arity", () => {
  checkArrayCodegen({ compileComputeModule });
});

test("MUTANT: dropping layer index in array textureStore codegen goes red", async () => {
  const source = fs.readFileSync(CODEGEN, "utf8").replace(/\r\n/g, "\n");
  const anchor =
    "code: `H.tstore(${tex.code}, ${coord.code}, ${layer.code}, ${value.code})`,";
  assert.equal(
    source.split(anchor).length,
    2,
    "array tstore anchor occurs once",
  );
  const mutatedUrl = `data:text/javascript;base64,${Buffer.from(
    source.replace(
      anchor,
      () => "code: `H.tstore(${tex.code}, ${coord.code}, 0, ${value.code})`,",
    ),
  ).toString("base64")}`;
  const exec = await importMutated(EXEC, [
    [`"${pathToFileURL(CODEGEN).href}"`, `"${mutatedUrl}"`],
  ]);
  assert.throws(() => checkArrayCodegen(exec), assert.AssertionError);
});
