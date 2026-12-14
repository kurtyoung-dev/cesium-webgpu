// @purpose Verifies restricted WGSL expression parsing distinguishes scalar comparisons from generic constructor calls.
// @status ACTIVE

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  compileFunction,
  evaluate,
  laneCount,
  mat4,
  parseExpression,
  stripComments,
  tokenize,
  vec,
  vec2,
  vec4,
} from "./lib/wgsl-mini-eval.mjs";
import { composeRendererTemplate } from "./lib/engine-shader-source.mjs";

function parseComplete(source) {
  const tokens = tokenize(source);
  const parsed = parseExpression(tokens, 0);
  assert.equal(parsed.next, tokens.length, "expression must parse completely");
  return parsed.node;
}

function evaluateComplete(source, environment) {
  return evaluate(parseComplete(source), environment);
}

test("PREREPAIR RED: identifier-left less-than comparisons parse completely and evaluate both outcomes", () => {
  const cases = [
    [
      "cameraAltitude < deckBottom",
      { cameraAltitude: 1000.0, deckBottom: 1500.0 },
      true,
    ],
    [
      "cameraAltitude < deckBottom",
      { cameraAltitude: 2000.0, deckBottom: 1500.0 },
      false,
    ],
    [
      "cameraAltitude<deckBottom",
      { cameraAltitude: 1000.0, deckBottom: 1500.0 },
      true,
    ],
    [
      "cameraAltitude + margin < deckBottom * scale && deckTop > deckBottom",
      {
        cameraAltitude: 1000.0,
        margin: 250.0,
        deckBottom: 750.0,
        scale: 2.0,
        deckTop: 2000.0,
      },
      true,
    ],
    [
      "camera.altitude < deck.bottom",
      { camera: { altitude: 2000.0 }, deck: { bottom: 1500.0 } },
      false,
    ],
  ];

  for (const [source, environment, expected] of cases) {
    assert.equal(evaluateComplete(source, environment), expected, source);
  }
});

test("vec2, vec3, and injected vec4 f32 constructors remain calls", () => {
  const vec2Expression = parseComplete("vec2<f32>(1.0, 2.0)");
  const vec3Expression = parseComplete("vec3<f32>(1.0, 2.0, 3.0)");
  const vec4Expression = parseComplete("vec4<f32>(1.0, 2.0, 3.0, 4.0)");
  let vec4Calls = 0;
  const environment = {
    __functions: {
      vec4: (x, y, z, w) => {
        vec4Calls += 1;
        return { x, y, z, w };
      },
    },
  };

  assert.deepEqual(
    { type: vec2Expression.type, name: vec2Expression.name },
    { type: "call", name: "vec2" },
  );
  assert.deepEqual(
    { type: vec3Expression.type, name: vec3Expression.name },
    { type: "call", name: "vec3" },
  );
  assert.deepEqual(
    { type: vec4Expression.type, name: vec4Expression.name },
    { type: "call", name: "vec4" },
  );
  assert.deepEqual(evaluate(vec2Expression, environment), {
    x: 1.0,
    y: 2.0,
    z: 0.0,
  });
  assert.deepEqual(evaluate(vec3Expression, environment), {
    x: 1.0,
    y: 2.0,
    z: 3.0,
  });
  assert.deepEqual(evaluate(vec4Expression, environment), {
    x: 1.0,
    y: 2.0,
    z: 3.0,
    w: 4.0,
  });
  assert.equal(vec4Calls, 1);
});

test("generic-call-shaped comparison text remains an unsupported call", () => {
  assert.throws(
    () =>
      evaluateComplete("cameraAltitude<deckBottom>(deckTop)", {
        cameraAltitude: 3.0,
        deckBottom: 2.0,
        deckTop: 1.0,
      }),
    /^Error: unsupported call cameraAltitude$/u,
  );
});

test("malformed generic and unfinished comparison expressions throw", () => {
  assert.throws(() => parseComplete("vec3<f32>(1.0"));
  assert.throws(() => parseComplete("cameraAltitude <"));
});

// ── The one vector rule ─────────────────────────────────────────────────────
//
// Two batches grew this evaluator on the same night. One added a `vec4` whose
// flattening counted a 2-vector's zero-filled representation as three lanes and
// which outranked a caller-injected constructor; the other added a rounding
// hook that rebuilt every vector as a 3-vector. Each was green on the runner
// its own lane ran. The cases below exercise the arities and the injection in
// single expressions, so neither addition can be reintroduced in isolation.

test("a vector constructor flattens its arguments' lanes and demands its own arity", () => {
  const cases = [
    // The expression that broke: a 2-vector through arithmetic, then two
    // scalars. Counting the representation's third component makes it five.
    [
      "vec4<f32>(uv * 2.0 - 1.0, 1.0, 1.0)",
      { uv: { x: 0.25, y: 0.75 } },
      { x: -0.5, y: 0.5, z: 1.0, w: 1.0 },
      4,
    ],
    [
      "vec4<f32>(a, b)",
      { a: vec2(1.0, 2.0), b: vec2(3.0, 4.0) },
      { x: 1.0, y: 2.0, z: 3.0, w: 4.0 },
      4,
    ],
    [
      "vec4<f32>(a, 4.0)",
      { a: vec(1.0, 2.0, 3.0) },
      { x: 1.0, y: 2.0, z: 3.0, w: 4.0 },
      4,
    ],
    [
      "vec4<f32>(a, 3.0, 4.0)",
      { a: vec2(1.0, 2.0) },
      { x: 1.0, y: 2.0, z: 3.0, w: 4.0 },
      4,
    ],
    [
      "vec4<f32>(1.0, 2.0, 3.0, 4.0)",
      {},
      { x: 1.0, y: 2.0, z: 3.0, w: 4.0 },
      4,
    ],
    ["vec4<f32>(7.0)", {}, { x: 7.0, y: 7.0, z: 7.0, w: 7.0 }, 4],
    [
      "vec4<f32>(vec2<f32>(1.0, 2.0), vec2<f32>(3.0, 4.0))",
      {},
      { x: 1.0, y: 2.0, z: 3.0, w: 4.0 },
      4,
    ],
    [
      "vec4<f32>(vec3<f32>(1.0, 2.0, 3.0), 4.0)",
      {},
      { x: 1.0, y: 2.0, z: 3.0, w: 4.0 },
      4,
    ],
    ["vec3<f32>(vec2<f32>(1.0, 2.0), 3.0)", {}, { x: 1.0, y: 2.0, z: 3.0 }, 3],
    ["vec3<f32>(5.0)", {}, { x: 5.0, y: 5.0, z: 5.0 }, 3],
    ["vec2<f32>(1.0, 2.0)", {}, { x: 1.0, y: 2.0, z: 0.0 }, 2],
    ["vec2<f32>(5.0)", {}, { x: 5.0, y: 5.0, z: 0.0 }, 2],
  ];

  for (const [source, environment, expected, lanes] of cases) {
    const actual = evaluateComplete(source, environment);
    assert.deepEqual(actual, expected, source);
    assert.equal(laneCount(actual), lanes, `${source} lane count`);
  }
});

test("a constructor given the wrong number of lanes names itself and the count", () => {
  const cases = [
    [
      "vec4<f32>(a, 1.0, 1.0)",
      { a: vec(1.0, 2.0, 3.0) },
      "vec4 given 5 components, needs 4",
    ],
    ["vec4<f32>(1.0, 2.0, 3.0)", {}, "vec4 given 3 components, needs 4"],
    [
      "vec4<f32>(a, b, 1.0)",
      { a: vec2(1.0, 2.0), b: vec2(3.0, 4.0) },
      "vec4 given 5 components, needs 4",
    ],
    [
      "vec3<f32>(a)",
      { a: vec4(1.0, 2.0, 3.0, 4.0) },
      "vec3 given 4 components, needs 3",
    ],
    ["vec2<f32>(1.0, 2.0, 3.0)", {}, "vec2 given 3 components, needs 2"],
  ];

  for (const [source, environment, message] of cases) {
    assert.throws(
      () => evaluateComplete(source, environment),
      (error) => error.message === message,
      source,
    );
  }
});

test("a caller-injected constructor outranks the built-in at every arity", () => {
  const calls = [];
  const environment = {
    uv: vec2(0.25, 0.75),
    __functions: {
      vec2: (...args) => {
        calls.push(["vec2", args.length]);
        return { injected: "vec2", args };
      },
      vec3: (...args) => {
        calls.push(["vec3", args.length]);
        return { injected: "vec3", args };
      },
      vec4: (...args) => {
        calls.push(["vec4", args.length]);
        return { injected: "vec4", args };
      },
    },
  };

  const four = evaluateComplete("vec4<f32>(uv, 1.0, 1.0)", environment);
  assert.equal(four.injected, "vec4");
  assert.equal(
    four.args.length,
    3,
    "the injection sees the arguments, not lanes",
  );
  assert.deepEqual(
    { x: four.args[0].x, y: four.args[0].y },
    { x: 0.25, y: 0.75 },
  );
  assert.equal(
    evaluateComplete("vec3<f32>(1.0, 2.0, 3.0)", environment).injected,
    "vec3",
  );
  assert.equal(
    evaluateComplete("vec2<f32>(1.0, 2.0)", environment).injected,
    "vec2",
  );
  assert.deepEqual(calls, [
    ["vec4", 3],
    ["vec3", 3],
    ["vec2", 2],
  ]);
});

test("arithmetic keeps the arity it was handed, and mixing arities throws", () => {
  const environment = {
    two: vec2(1.0, 2.0),
    three: vec(1.0, 2.0, 3.0),
    four: vec4(1.0, 2.0, 3.0, 4.0),
  };

  // A scalar splats to the vector's own arity; the 2-vector's zero-filled
  // third component is NOT a lane the operator may write.
  const scaled = evaluateComplete("two * 2.0 - 1.0", environment);
  assert.deepEqual(scaled, { x: 1.0, y: 3.0, z: 0.0 });
  assert.equal(laneCount(scaled), 2);

  const scaledFour = evaluateComplete("four * 2.0", environment);
  assert.deepEqual(scaledFour, { x: 2.0, y: 4.0, z: 6.0, w: 8.0 });
  assert.equal(laneCount(scaledFour), 4);

  for (const [source, message] of [
    ["two + three", "mixed vec2 and vec3 operands"],
    ["three + four", "mixed vec3 and vec4 operands"],
    ["four - two", "mixed vec4 and vec2 operands"],
  ]) {
    assert.throws(
      () => evaluateComplete(source, environment),
      (error) => error.message === message,
      source,
    );
  }
});

test("the rounding hook keeps every lane it was handed", () => {
  // The matrix product is the one place a 4-vector is produced by arithmetic,
  // so it is where a rounding hook that rebuilds vectors as 3-vectors drops
  // the w lane. Both additions meet here.
  const environment = {
    m: mat4([0.1, 0, 0, 0, 0, 0.1, 0, 0, 0, 0, 0.1, 0, 0, 0, 0, 0.1]),
    v: vec4(1.0, 1.0, 1.0, 1.0),
    __round: Math.fround,
  };

  const product = evaluateComplete("m * v", environment);
  assert.equal(laneCount(product), 4, "the product is still four lanes");
  assert.deepEqual(product, {
    x: Math.fround(0.1),
    y: Math.fround(0.1),
    z: Math.fround(0.1),
    w: Math.fround(0.1),
  });
  assert.equal(evaluateComplete("(m * v).w", environment), Math.fround(0.1));
  assert.equal(evaluateComplete("(m * v)[3]", environment), Math.fround(0.1));
  assert.equal(
    laneCount(evaluateComplete("vec2<f32>(0.1, 0.2)", environment)),
    2,
    "the hook does not widen a 2-vector either",
  );
});

test("a subscript names the arity it ran off the end of", () => {
  const environment = {
    two: vec2(1.0, 2.0),
    three: vec(1.0, 2.0, 3.0),
    four: vec4(1.0, 2.0, 3.0, 4.0),
  };

  assert.equal(evaluateComplete("two[1]", environment), 2.0);
  assert.equal(evaluateComplete("three[2]", environment), 3.0);
  assert.equal(evaluateComplete("four[3]", environment), 4.0);
  for (const [source, message] of [
    ["two[2]", "subscript 2 out of range for a vec2"],
    ["three[3]", "subscript 3 out of range for a vec3"],
  ]) {
    assert.throws(
      () => evaluateComplete(source, environment),
      (error) => error.message === message,
      source,
    );
  }
});

test("a 4-vector's swizzles are views, not components", () => {
  const environment = { four: vec4(1.0, 2.0, 3.0, 4.0) };

  assert.deepEqual(evaluateComplete("four", environment), {
    x: 1.0,
    y: 2.0,
    z: 3.0,
    w: 4.0,
  });
  const xy = evaluateComplete("four.xy", environment);
  assert.deepEqual(xy, { x: 1.0, y: 2.0, z: 0.0 });
  assert.equal(laneCount(xy), 2, "a .xy swizzle is a 2-vector");
  assert.deepEqual(evaluateComplete("four.xyz", environment), {
    x: 1.0,
    y: 2.0,
    z: 3.0,
  });
  assert.deepEqual(
    evaluateComplete("vec4<f32>(four.xy, four.xy)", environment),
    { x: 1.0, y: 2.0, z: 1.0, w: 2.0 },
    "a swizzle contributes the lanes it has",
  );
});

test("a vector constructor refuses a matrix and rounds the lanes it was handed", () => {
  // Both are code this batch ADDED that no case above reads: the matrix
  // refusal, and the rounding of a constructor's own lanes. Made inert —
  // `if (false && isMat4(a))`, and `return constructVector(...)` with no
  // `quantize` — every other case in this file still passes.
  const m = mat4(new Array(16).fill(1));
  for (const [source, message] of [
    ["vec4<f32>(m)", "vec4 cannot be built from a matrix"],
    ["vec3<f32>(m, 1.0, 2.0)", "vec3 cannot be built from a matrix"],
    ["vec2<f32>(1.0, m)", "vec2 cannot be built from a matrix"],
  ]) {
    assert.throws(
      () => evaluateComplete(source, { m }),
      (error) => error.message === message,
      source,
    );
  }

  // A lane that reaches a constructor unrounded is rounded by it, as every
  // other operation's result is.
  const hook = { a: 0.1, __round: Math.fround };
  assert.deepEqual(evaluateComplete("vec4<f32>(a, 1.0, 1.0, 1.0)", hook), {
    x: Math.fround(0.1),
    y: 1.0,
    z: 1.0,
    w: 1.0,
  });
  assert.deepEqual(evaluateComplete("vec2<f32>(a, 2.0)", hook), {
    x: Math.fround(0.1),
    y: 2.0,
    z: 0.0,
  });
});

// ── The same rule inside the builtins ───────────────────────────────────────
//
// The rule above stopped at `BUILTINS`, where `length`, `dot` and `normalize`
// read three fixed components and every scalar builtin answered `NaN` for a
// vector. That left a 4-vector losing its `w` to `length` — the lane loss the
// rounding hook was fixed for — and, once mixing arities became a throw, made
// `normalize(vec2) * vec2` (legal WGSL, and shipped text in
// `Ocean/OceanInitialSpectrum.wgsl`) refuse to evaluate at all, while
// `vec3<f32>(normalize(vec2))` (illegal WGSL) quietly returned a value built
// from the 2-vector's zero filler. The cases below read the numbers, so the
// rule cannot stop at the builtins again.

test("a vector-reading builtin reads the lanes its argument has", () => {
  const environment = {
    two: vec2(3.0, 4.0),
    three: vec(1.0, 2.0, 2.0),
    four: vec4(1.0, 2.0, 3.0, 4.0),
  };

  // `w` reaches the sum: three fixed components answer 3.7416573867739413 and
  // 14 for these two.
  assert.equal(evaluateComplete("length(four)", environment), Math.sqrt(30));
  assert.equal(evaluateComplete("dot(four, four)", environment), 30);
  assert.equal(evaluateComplete("length(two)", environment), 5);
  assert.equal(evaluateComplete("length(three)", environment), 3);
  assert.equal(evaluateComplete("dot(two, two)", environment), 25);
  assert.equal(evaluateComplete("dot(three, three)", environment), 9);

  const unitFour = evaluateComplete("normalize(four)", environment);
  assert.equal(laneCount(unitFour), 4, "a 4-vector normalises to four lanes");
  assert.equal(unitFour.w, 4 / Math.sqrt(30));
  const unitTwo = evaluateComplete("normalize(two)", environment);
  assert.equal(laneCount(unitTwo), 2, "a 2-vector normalises to two lanes");
  assert.deepEqual(unitTwo, { x: 0.6, y: 0.8, z: 0.0 });
});

test("a normalised 2-vector still combines with the vector it came from", () => {
  // Every row here evaluates at the pre-wave base and must keep evaluating: a
  // builtin that answers a 2-vector with a 3-vector turns the arity refusal
  // into a refusal of legal WGSL.
  const scaled = evaluateComplete(
    "normalize(vec2<f32>(1.0, 0.0)) * vec2<f32>(2.0, 3.0)",
    {},
  );
  assert.deepEqual(scaled, { x: 2.0, y: 0.0, z: 0.0 });
  assert.equal(laneCount(scaled), 2);

  const summed = evaluateComplete(
    "normalize(vec2<f32>(3.0, 4.0)) + vec2<f32>(1.0, 1.0)",
    {},
  );
  assert.deepEqual(summed, { x: 1.6, y: 1.8, z: 0.0 });
  assert.equal(laneCount(summed), 2);

  const lifted = evaluateComplete(
    "vec3<f32>(normalize(vec2<f32>(3.0, 4.0)), 1.0)",
    {},
  );
  assert.deepEqual(lifted, { x: 0.6, y: 0.8, z: 1.0 });
  assert.equal(laneCount(lifted), 3);
});

test("a scalar builtin is lifted component-wise over the lanes it is handed", () => {
  const environment = {
    two: vec2(4.0, 9.0),
    three: vec(-1.0, 2.0, 0.5),
    four: vec4(1.0, 2.0, 3.0, 4.0),
  };

  const cases = [
    ["abs(three)", { x: 1.0, y: 2.0, z: 0.5 }, 3],
    ["clamp(three, 0.0, 1.0)", { x: 0.0, y: 1.0, z: 0.5 }, 3],
    ["min(four, 2.0)", { x: 1.0, y: 2.0, z: 2.0, w: 2.0 }, 4],
    // A vector operand used to throw `unsupported operator max` here, because
    // the only vector path `max` had went through an operator table holding
    // `+ - * /`.
    ["max(four, 2.0)", { x: 2.0, y: 2.0, z: 3.0, w: 4.0 }, 4],
    ["max(four, four)", { x: 1.0, y: 2.0, z: 3.0, w: 4.0 }, 4],
    ["sqrt(two)", { x: 2.0, y: 3.0, z: 0.0 }, 2],
    ["pow(two, 2.0)", { x: 16.0, y: 81.0, z: 0.0 }, 2],
    ["smoothstep(0.0, 1.0, three)", { x: 0.0, y: 1.0, z: 0.5 }, 3],
  ];

  for (const [source, expected, lanes] of cases) {
    const actual = evaluateComplete(source, environment);
    assert.deepEqual(actual, expected, source);
    assert.equal(laneCount(actual), lanes, `${source} lane count`);
  }

  // The scalar arguments still take the scalar path, unchanged.
  assert.equal(evaluateComplete("abs(-2.0)", environment), 2.0);
  assert.equal(evaluateComplete("clamp(5.0, 0.0, 1.0)", environment), 1.0);
  assert.equal(evaluateComplete("max(1.0, 2.0)", environment), 2.0);
  assert.equal(evaluateComplete("min(1.0, 2.0)", environment), 1.0);
  assert.equal(evaluateComplete("smoothstep(0.0, 1.0, 0.5)", environment), 0.5);
});

test("a builtin refuses what it cannot read a lane count from", () => {
  const environment = {
    m: mat4(new Array(16).fill(1)),
    two: vec2(1.0, 2.0),
    three: vec(1.0, 2.0, 3.0),
  };

  for (const [source, message] of [
    // Illegal WGSL that the built-in `normalize` used to make look legal by
    // handing a constructor the 2-vector's zero filler as a third lane.
    [
      "vec3<f32>(normalize(vec2<f32>(3.0, 4.0)))",
      "vec3 given 2 components, needs 3",
    ],
    [
      "vec4<f32>(normalize(vec2<f32>(3.0, 4.0)), 1.0)",
      "vec4 given 3 components, needs 4",
    ],
    ["dot(two, three)", "mixed vec2 and vec3 operands"],
    ["max(two, three)", "mixed vec2 and vec3 operands"],
    ["clamp(three, two, 1.0)", "mixed vec3 and vec2 operands"],
    ["length(1.0)", "length takes a vector"],
    ["dot(three, 1.0)", "dot takes a vector"],
    ["normalize(m)", "normalize takes a vector"],
    ["abs(m)", "abs cannot be applied to a matrix"],
    ["max(m, 1.0)", "max cannot be applied to a matrix"],
  ]) {
    assert.throws(
      () => evaluateComplete(source, environment),
      (error) => error.message === message,
      source,
    );
  }
});

test("ceil, floor and exp2 obey the same lane rule as every other scalar builtin", () => {
  const environment = {
    two: vec2(1.2, -1.2),
    three: vec(1.5, -1.5, 2.0),
    four: vec4(0.1, 1.9, -0.1, -1.9),
  };

  for (const [source, expected, lanes] of [
    ["ceil(two)", { x: 2.0, y: -1.0, z: 0.0 }, 2],
    ["floor(two)", { x: 1.0, y: -2.0, z: 0.0 }, 2],
    ["ceil(three)", { x: 2.0, y: -1.0, z: 2.0 }, 3],
    ["floor(three)", { x: 1.0, y: -2.0, z: 2.0 }, 3],
    ["ceil(four)", { x: 1.0, y: 2.0, z: -0.0, w: -1.0 }, 4],
    ["floor(four)", { x: 0.0, y: 1.0, z: -1.0, w: -2.0 }, 4],
    ["exp2(three)", { x: 2 ** 1.5, y: 2 ** -1.5, z: 4.0 }, 3],
  ]) {
    const actual = evaluateComplete(source, environment);
    assert.deepEqual(actual, expected, source);
    assert.equal(laneCount(actual), lanes, `${source} lane count`);
  }

  // The scalar path, and the identities a sampling law leans on.
  assert.equal(evaluateComplete("ceil(3.2)", environment), 4);
  assert.equal(evaluateComplete("floor(3.8)", environment), 3);
  assert.equal(evaluateComplete("ceil(-3.2)", environment), -3);
  assert.equal(evaluateComplete("floor(-3.2)", environment), -4);
  assert.equal(evaluateComplete("exp2(10.0)", environment), 1024);
  assert.ok(
    Math.abs(evaluateComplete("exp2(log2(7.0))", environment) - 7) < 1e-12,
  );
  assert.throws(
    () => evaluateComplete("ceil(m)", { m: mat4(new Array(16).fill(1)) }),
    (error) => error.message === "ceil cannot be applied to a matrix",
  );

  // Bound to f32 rounding, `exp2` lands on the nearest representable value
  // rather than on the f64 one — the property a quantisation law needs.
  const rounded = evaluateComplete("exp2(x)", { x: 0.1, __round: Math.fround });
  assert.equal(rounded, Math.fround(2 ** Math.fround(0.1)));
  assert.notEqual(rounded, 2 ** 0.1);
});

test("f32 and i32 convert a scalar and refuse a vector", () => {
  assert.equal(evaluateComplete("f32(3)", {}), 3);
  assert.equal(evaluateComplete("f32(n)", { n: 1234567 }), 1234567);
  // THE DOCUMENTED IDENTITY, AND A MUTANT SURVIVED WITHOUT IT. With no
  // `__round` bound, evaluation stays f64 and `f32(x)` is a NO-OP — an `f32`
  // that applied `Math.fround` unconditionally passed every case above,
  // because none of them evaluated it on a value `fround` moves. With the hook
  // bound, and only then, it rounds. (Sigismond, H6.)
  assert.equal(evaluateComplete("f32(0.1)", {}), 0.1);
  assert.equal(
    evaluateComplete("f32(x)", { x: 0.1, __round: Math.fround }),
    Math.fround(0.1),
  );
  assert.notEqual(Math.fround(0.1), 0.1);
  assert.equal(evaluateComplete("i32(3.9)", {}), 3);
  assert.equal(evaluateComplete("i32(-3.9)", {}), -3);
  assert.equal(evaluateComplete("i32(0.0)", {}), 0);
  // `f32(i32(x))` is the round trip a step count takes in the shipped march.
  assert.equal(evaluateComplete("f32(i32(96.7))", {}), 96);
  // A vector conversion is not WGSL and is refused rather than quietly lifted.
  for (const source of ["f32(v)", "i32(v)"]) {
    assert.throws(
      () => evaluateComplete(source, { v: vec(1.0, 2.0, 3.0) }),
      /takes a scalar/,
      source,
    );
  }
  // An injected callable still outranks the builtin, as it does for every
  // other name in the table.
  assert.equal(
    evaluateComplete("f32(2.0)", { __functions: { f32: () => 41 } }),
    41,
  );
});

test("the shipped log-depth inverse now EXECUTES out of its own source", () => {
  // Before `exp2` existed in the table this function parsed and then threw
  // `unsupported call exp2`, so every depth figure in this campaign was a
  // transcription of the shader rather than a reading of it.
  // The march as the renderer compiles it, through the shared assembler.
  const source = stripComments(
    composeRendererTemplate(
      "Renderer/WebGPU/WebGPUProceduralCloudRenderer.ts",
      "PROCEDURAL_CLOUDS_SOURCE",
    ),
  );
  const logDepthToEyeDistance = compileFunction(
    source,
    "logDepthToEyeDistance",
    {},
  );

  // The documented inverse: `exp2(logZ * log2(far - near + 1)) - 1 + near`.
  for (const [logZ, near, far] of [
    [0.5, 1, 1e8],
    [1.0, 1, 1e8],
    [0.25, 10, 5e8],
  ]) {
    const expected = 2 ** (logZ * Math.log2(far - near + 1)) - 1 + near;
    const actual = logDepthToEyeDistance(logZ, near, far);
    assert.ok(
      Math.abs(actual - expected) <= Math.abs(expected) * 1e-12,
      `logDepthToEyeDistance(${logZ}, ${near}, ${far}) = ${actual}, expected ${expected}`,
    );
  }
  // logZ 0 is the near plane and logZ 1 is the far plane.
  assert.ok(Math.abs(logDepthToEyeDistance(0, 1, 1e8) - 1) < 1e-9);
  assert.ok(Math.abs(logDepthToEyeDistance(1, 1, 1e8) - 1e8) < 1e-3);
});

test("MUTATION control: with the three new entries unreachable the shader function throws again", async () => {
  // Unreachable, not deleted: the entries stay in the table under names no
  // call site can resolve. That is what "unreachable" means for an object
  // literal, and it reproduces exactly the state the table shipped in.
  const original = readFileSync(
    path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      "lib",
      "wgsl-mini-eval.mjs",
    ),
    "utf8",
  ).replaceAll("\r\n", "\n");
  let mutated = original;
  for (const name of ["exp2", "ceil", "floor"]) {
    const entry = `  ${name}: componentWise("${name}"`;
    assert.equal(mutated.split(entry).length - 1, 1, `${name} entry`);
    mutated = mutated.replace(
      entry,
      `  ${name}Unreachable: componentWise("${name}"`,
    );
  }
  assert.notEqual(mutated, original, "the mutation did not apply");
  const mutant = await import(
    `data:text/javascript;base64,${Buffer.from(mutated).toString("base64")}`
  );
  // The harness really loaded the mutant and not the module this file imported.
  assert.notEqual(mutant.compileFunction, compileFunction);

  // The march as the renderer compiles it, through the shared assembler.
  const source = stripComments(
    composeRendererTemplate(
      "Renderer/WebGPU/WebGPUProceduralCloudRenderer.ts",
      "PROCEDURAL_CLOUDS_SOURCE",
    ),
  );
  const inert = mutant.compileFunction(source, "logDepthToEyeDistance", {});
  assert.throws(
    () => inert(0.5, 1, 1e8),
    /unsupported call exp2/,
    "the inert table still evaluated the shader's depth inverse",
  );
  // And the real one, on the same source, still answers.
  assert.ok(
    compileFunction(source, "logDepthToEyeDistance", {})(0.5, 1, 1e8) > 0,
  );
});

test("round breaks a tie toward the even integer, per lane, and refuses a matrix", () => {
  // Worked by hand: ties go to the even neighbour (0.5 -> 0, 1.5 -> 2,
  // 2.5 -> 2, 3.5 -> 4, -2.5 -> -2, -3.5 -> -4); everything else is nearest.
  const cases = [
    [0.5, 0],
    [1.5, 2],
    [2.5, 2],
    [3.5, 4],
    [-2.5, -2],
    [-3.5, -4],
    [2.4, 2],
    [2.6, 3],
    [-2.4, -2],
    [-2.6, -3],
    [7, 7],
  ];
  for (const [input, want] of cases) {
    assert.equal(
      evaluateComplete("round(x)", { x: input }),
      want,
      `round(${input})`,
    );
  }
  const lanes = evaluateComplete("round(v)", { v: vec(0.5, 1.5, 2.5) });
  assert.deepEqual({ ...lanes }, { x: 0, y: 2, z: 2 });
  // The neighbour that is NOT in the table still throws, and so does a matrix.
  assert.throws(() => evaluateComplete("roundEven(x)", { x: 2.5 }), {
    message: "unsupported call roundEven",
  });
  assert.throws(
    () => evaluateComplete("round(m)", { m: mat4(Array(16).fill(0)) }),
    /cannot be applied to a matrix/,
  );
});

test("& is the bitwise and of two integers or the and of two bools, and nothing else", () => {
  // 12 = 1100b, 10 = 1010b -> 1000b = 8; 255 & 15 = 15; (3 + 4) & 1 = 7 & 1 = 1.
  assert.equal(evaluateComplete("12 & 10", {}), 8);
  assert.equal(evaluateComplete("255 & 15", {}), 15);
  assert.equal(evaluateComplete("(a + b) & 1", { a: 3, b: 4 }), 1);
  // Non-negative operands are u32: the top bit survives; a negative one is i32.
  assert.equal(evaluateComplete("4294967295 & 65535", {}), 65535);
  assert.equal(evaluateComplete("4294967295 & 4294967295", {}), 4294967295);
  assert.equal(evaluateComplete("-1 & 5", {}), 5);
  assert.equal(evaluateComplete("(n & 15) == 3", { n: 19 }), true);
  assert.equal(evaluateComplete("true & false", {}), false);
  assert.equal(evaluateComplete("true & (1 < 2)", {}), true);
  // `&&` is still the short-circuit and, not two `&`.
  assert.equal(evaluateComplete("(1 < 2) && (2 < 3)", {}), true);
  // Unsupported neighbours throw.
  assert.throws(() => evaluateComplete("1.5 & 1", {}), /& takes two integers/);
  assert.throws(() => evaluateComplete("true & 1", {}), /& takes two integers/);
  assert.throws(
    () => evaluateComplete("v & v", { v: vec(1, 2, 3) }),
    /& takes two integers/,
  );
  assert.throws(() => tokenize("1 | 2"), /unexpected character "\|"/);
  assert.throws(() => evaluateComplete("&x", { x: 1 }), /unexpected token &/);
});

test("! negates a bool, leaves != alone, and refuses a number", () => {
  assert.equal(evaluateComplete("!flag", { flag: false }), true);
  assert.equal(evaluateComplete("!(2 < 1)", {}), true);
  assert.equal(evaluateComplete("!(1 < 2)", {}), false);
  assert.equal(evaluateComplete("!!flag", { flag: true }), true);
  assert.equal(evaluateComplete("!a && b", { a: false, b: true }), true);
  assert.equal(evaluateComplete("1 != 2", {}), true);
  assert.equal(evaluateComplete("2 != 2", {}), false);
  assert.throws(() => evaluateComplete("!x", { x: 1 }), /! takes a bool/);
});

test("a block with bindings, assignments and an else chain runs; a loop or a member store still throws", () => {
  const run = (src, name, globals = {}) =>
    compileFunction(stripComments(src), name, globals);
  // if body with a binding and an assignment: 3 > 2 -> k = 6, acc = 7.
  const guarded = run(
    `fn f(x: f32) -> f32 {
       var acc = 1.0;
       if (x > 2.0) { let k = x * 2.0; acc = k + 1.0; }
       return acc;
     }`,
    "f",
  );
  assert.equal(guarded(3), 7);
  assert.equal(guarded(1), 1);
  // else if / else: exactly one branch.
  const chain = run(
    `fn g(x: f32) -> f32 {
       var r = 9.0;
       if (x < 0.0) { r = -1.0; } else if (x == 0.0) { r = 0.0; } else { r = 1.0; }
       return r;
     }`,
    "g",
  );
  assert.deepEqual([chain(-5), chain(0), chain(9)], [-1, 0, 1]);
  // a return nested two blocks deep ends the function; falling out continues.
  const nested = run(
    `fn h(x: f32) -> f32 {
       if (x > 0.0) { let y = x + 1.0; if (y > 3.0) { return y; } }
       return 0.0;
     }`,
    "h",
  );
  assert.deepEqual([nested(5), nested(1), nested(-1)], [6, 0, 0]);
  // compound assignment: a = 1 + 3 = 4, then * 2 = 8.
  const compound = run(
    `fn c(x: f32) -> f32 {
       var a = 1.0;
       if (x > 0.0) { a += x; a *= 2.0; }
       return a;
     }`,
    "c",
  );
  assert.equal(compound(3), 8);
  assert.equal(compound(0), 1);
  // A binding made inside a block does not exist after it.
  assert.throws(
    () =>
      run(
        `fn s(x: f32) -> f32 { if (x > 0.0) { let k = 1.0; } return k; }`,
        "s",
      )(1),
    /unbound identifier k/,
  );
  // Neighbours still refused: an undeclared target, a module-scope target
  // (the caller's bindings are never written), a member store, a loop, and a
  // function that never returns.
  const globals = { G: 1 };
  assert.throws(
    () => run(`fn u() -> f32 { zz = 1.0; return 0.0; }`, "u")(),
    /assignment to undeclared zz/,
  );
  assert.throws(
    () => run(`fn m() -> f32 { G = 3.0; return G; }`, "m", globals)(),
    /assignment to undeclared G/,
  );
  assert.equal(globals.G, 1);
  assert.throws(
    () =>
      run(
        `fn p(v: vec3<f32>) -> f32 { v.x = 1.0; return 0.0; }`,
        "p",
      )(vec(0, 0, 0)),
    /unsupported statement starting at v/,
  );
  assert.throws(
    () =>
      run(
        `fn l() -> f32 { for (var i = 0; i < 2; i += 1) { } return 0.0; }`,
        "l",
      )(),
    /unsupported statement starting at for/,
  );
  assert.throws(
    () => run(`fn n(x: f32) -> f32 { if (x > 0.0) { let k = 1.0; } }`, "n")(1),
    /n fell through without returning/,
  );
});

test("a helper function is called when the caller hands it over, and is an unsupported call when it is not", () => {
  // The shipped ocean helper, read out of its own source: a polynomial under
  // |x| < 0.125, `sin` above it. x = 0.1: 0.1 * (1 + 0.01 * (-0.16666667 +
  // 0.01 * 0.008333333)) = 0.0998334166633; x = 1: sin(1) = 0.8414709848.
  const source = stripComments(`
    fn oceanExactSmallSin(x: f32) -> f32 {
      let x2 = x * x;
      let poly = x * (1.0 + x2 * (-0.16666667 + x2 * 0.008333333));
      return select(sin(x), poly, abs(x) < 0.125);
    }
    fn caller(x: f32) -> f32 { return oceanExactSmallSin(x) * 2.0; }`);
  const trig = { sin: Math.sin };
  const helper = compileFunction(source, "oceanExactSmallSin", {
    __functions: trig,
  });
  assert.ok(Math.abs(helper(0.1) - 0.0998334166633) < 1e-9);
  assert.equal(helper(0), 0);
  assert.ok(Math.abs(helper(1) - 0.8414709848) < 1e-9);
  const withHelper = compileFunction(source, "caller", {
    __functions: { ...trig, oceanExactSmallSin: helper },
  });
  assert.ok(Math.abs(withHelper(1) - 1.6829419696) < 1e-9);
  const without = compileFunction(source, "caller", { __functions: trig });
  assert.throws(() => without(1), {
    message: "unsupported call oceanExactSmallSin",
  });
});

test("inverseSqrt is 1 / sqrt per lane, and the GLSL spelling is still an unsupported call", () => {
  // Worked by hand: 1 / sqrt(4) = 0.5; 1 / sqrt(0.25) = 2; 1 / sqrt(1) = 1.
  assert.equal(evaluateComplete("inverseSqrt(4.0)", {}), 0.5);
  assert.equal(evaluateComplete("inverseSqrt(0.25)", {}), 2);
  const lanes = evaluateComplete("inverseSqrt(v)", { v: vec(1, 4, 16) });
  assert.deepEqual({ ...lanes }, { x: 1, y: 0.5, z: 0.25 });
  assert.throws(() => evaluateComplete("inversesqrt(4.0)", {}), {
    message: "unsupported call inversesqrt",
  });
});

test("cross is the right-handed vec3 product and refuses any other arity", () => {
  // Worked by hand: x cross y = z; y cross x = -z; (1,2,3) cross (4,5,6) =
  // (2*6 - 3*5, 3*4 - 1*6, 1*5 - 2*4) = (-3, 6, -3).
  const axes = { a: vec(1, 0, 0), b: vec(0, 1, 0) };
  assert.deepEqual(
    { ...evaluateComplete("cross(a, b)", axes) },
    {
      x: 0,
      y: 0,
      z: 1,
    },
  );
  assert.deepEqual(
    { ...evaluateComplete("cross(b, a)", axes) },
    {
      x: 0,
      y: 0,
      z: -1,
    },
  );
  const general = { a: vec(1, 2, 3), b: vec(4, 5, 6) };
  assert.deepEqual(
    { ...evaluateComplete("cross(a, b)", general) },
    {
      x: -3,
      y: 6,
      z: -3,
    },
  );
  assert.throws(
    () => evaluateComplete("cross(a, b)", { a: vec2(1, 0), b: vec2(0, 1) }),
    /cross takes two vec3/,
  );
  assert.throws(
    () => evaluateComplete("cross(1.0, 2.0)", {}),
    /cross takes a vector/,
  );
});
