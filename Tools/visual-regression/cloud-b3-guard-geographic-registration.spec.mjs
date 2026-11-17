// @purpose Executes the shipped material-flow noise-offset entry and shows it maps a world position through the ellipsoid-normal registration (not the geocentric direction), with an inertness mutant that drops the mapping.
// @status ACTIVE
//
// WHAT IT PINS. `cloud-geographic-registration.spec.mjs` runs the registration
// helpers, `worldToWeatherUV`, `cloudMaterialDirection` and the octree sector
// bounds against an analytic ellipsoid oracle. It does not reach
// `cloudMaterialNoiseOffset`, the entry the march calls for the density noise
// offset, whose `cloudWeatherNormalCoordinates` call is what registers the flow
// field to the weather grid on the density path. This spec executes that entry
// from the shipped `CloudMaterialFlow.wgsl` (the geographic-wind,
// non-transition variant) with the flow lookup replaced by an identity probe, so the value that
// comes back IS the direction the entry hands to the lookup.
//
// WHERE THE GUARD LIVES. `CloudMaterialFlow.wgsl` and `CloudRayEllipsoid.wgsl`;
// the first is a file the geographic-registration unit changes after the W5/W6
// wave, so on a tree without that unit this spec is red by design.
//
// THE TRANSITION VARIANT. The `CLOUD_WEATHER_TRANSITION` variant of the same
// entry iterates two snapshot banks in a loop, which the shader evaluator does
// not run (it fails closed on a loop). The tests after the first mutant run that
// variant's shipped statements through a small bounded statement runner built
// on the evaluator's expression engine, and pin its registration, per-bank
// age, altitude and blend weight, with their own mutants.
import assert from "node:assert/strict";
import test from "node:test";
import {
  compileFunction,
  evaluate,
  extractFunction,
  parseExpression,
  stripComments,
  tokenize,
  vec,
  laneValues,
} from "./lib/wgsl-mini-eval.mjs";
import { readEngineShader } from "./lib/engine-shader-source.mjs";
import { hiVariant, ShaderDefineHi } from "./lib/wgsl-variant.mjs";

const axes = [6378137, 6378137, 6356752.314245];
const WORLD_TO_NOISE = 0.0003000000142492354;
const MAPPED_LINE =
  "let direction = cloudWeatherNormalCoordinates(radial, cloudShellAxes(0.0));\n  let altitude = select(";

// A point on the ellipsoid surface at geodetic longitude and latitude, built
// from the support function so the oracle shares no code with the shader.
function surface(lon, lat) {
  const n = [
    Math.cos(lat) * Math.cos(lon),
    Math.cos(lat) * Math.sin(lon),
    Math.sin(lat),
  ];
  const support = Math.sqrt(
    n.reduce((sum, v, i) => sum + axes[i] ** 2 * v ** 2, 0),
  );
  return n.map((v, i) => (axes[i] ** 2 * v) / support);
}

const angular = (p) => Math.atan2(p[2], Math.hypot(p[0], p[1]));

function noiseOffsetFunction(flowSource) {
  const kernel = stripComments(
    readEngineShader("Shaders/WebGPU/Environment/CloudRayEllipsoid.wgsl"),
  );
  const globals = { __functions: {} };
  globals.__functions.cloudShellAxes = () => vec(...axes);
  globals.__functions.cloudWeatherNormalCoordinates = compileFunction(
    kernel,
    "cloudWeatherNormalCoordinates",
    globals,
  );
  // The flow lookup is an identity probe: the offset it returns is the
  // direction the entry passed in, and the altitude lookup is flat.
  globals.__functions.cloudMaterialOffsetAt = (direction) => direction;
  globals.__functions.cloudMaterialAltitude = () => 0;
  globals.cloud = { materialFlowEnabled: 1, materialFlowAge: 0 };
  globals.cloudMaterialFlow = { grid: { w: 1 } };
  globals.CLOUD_DENSITY_WORLD_TO_NOISE = WORLD_TO_NOISE;
  return compileFunction(
    // The evaluator reads plain numerals, so the unsigned literal suffix is dropped.
    stripComments(
      hiVariant(flowSource, ShaderDefineHi.CLOUD_GEOGRAPHIC_WIND),
    ).replace(/\b(\d+)u\b/g, "$1"),
    "cloudMaterialNoiseOffset",
    globals,
  );
}

function assertRegistered(flowSource) {
  const offset = noiseOffsetFunction(flowSource);
  for (const lon of [-3.1, -1.2, 0, 2.2]) {
    for (const lat of [-1.3, -0.7, 0.7, 1.3]) {
      for (const height of [0, 6000]) {
        const p = surface(lon, lat);
        const length = Math.hypot(...p);
        const world = p.map((v) => v + (v / length) * height);
        const direction = laneValues(offset(vec(...world))).map(
          (v) => v / WORLD_TO_NOISE,
        );
        assert.ok(direction.every(Number.isFinite));
        // The surface-normal latitude, not the geocentric one: the two differ
        // by up to a few milliradians away from the poles and the equator.
        assert.ok(
          Math.abs(angular(direction) - lat) < 1e-9,
          JSON.stringify({ lon, lat, height, mapped: angular(direction) }),
        );
      }
    }
  }
}

test("the geographic-wind noise-offset entry hands the flow lookup the ellipsoid-normal direction", () => {
  assertRegistered(
    readEngineShader("Shaders/WebGPU/Environment/CloudMaterialFlow.wgsl"),
  );
});

test("the geocentric and ellipsoid-normal latitudes differ at the sampled points, so the check can tell them apart", () => {
  const p = surface(0.4, 0.7);
  const geocentric = angular(p);
  assert.ok(Math.abs(geocentric - 0.7) > 1e-3, String(geocentric));
});

test("inertness mutant: an entry that passes the radial direction through fails the registration check", () => {
  const source = readEngineShader(
    "Shaders/WebGPU/Environment/CloudMaterialFlow.wgsl",
  );
  assert.equal(
    source.split(MAPPED_LINE).length - 1,
    1,
    "the mapped line occurs once in the geographic-wind noise-offset entry",
  );
  const mutant = source.replace(
    MAPPED_LINE,
    () => "let direction = radial;\n  let altitude = select(",
  );
  assert.notEqual(mutant, source);
  assert.doesNotThrow(
    () => noiseOffsetFunction(mutant),
    "the mutant must parse before its behaviour is tested",
  );
  assert.throws(() => assertRegistered(mutant), assert.AssertionError);
});

// ---------------------------------------------------------------------------
// The CLOUD_WEATHER_TRANSITION variant of the same entry.
//
// The shader evaluator reads one guarded return and refuses a loop, so it
// cannot run this variant, which iterates two snapshot banks. The runner below
// executes the SHIPPED statements of that variant (let, var, assignment, `+=`,
// guarded `continue`/`return` and a bounded `for`) over the evaluator's own
// expression engine, and refuses anything else, so the loop is bounded by the
// runner and no arithmetic is transcribed. The flow lookup is a probe: it
// records the bank, direction, age and altitude each iteration hands it and
// returns the direction scaled by (bank + 1), so the blend weights show in the
// result.
// ---------------------------------------------------------------------------
const WEATHER_TRANSITION = ShaderDefineHi.CLOUD_WEATHER_TRANSITION;
const FLOW_AGE = 10;
const PREVIOUS_FLOW_AGE = 20;
const FLOW_ALTITUDE = 123;
const LOOP_BOUND = 8;

function closing(tokens, from) {
  const open = tokens[from].text;
  const close = { "(": ")", "{": "}" }[open];
  let depth = 0;
  for (let k = from; k < tokens.length; k += 1) {
    if (tokens[k].text === open) depth += 1;
    else if (tokens[k].text === close && --depth === 0) return k;
  }
  throw new Error(`unclosed ${open}`);
}

function statementEnd(tokens, from) {
  let depth = 0;
  for (let k = from; k < tokens.length; k += 1) {
    const text = tokens[k].text;
    if (text === "(") depth += 1;
    else if (text === ")") depth -= 1;
    else if (text === ";" && depth === 0) return k;
  }
  throw new Error("statement without a terminating semicolon");
}

function expression(tokens, env) {
  const parsed = parseExpression(tokens, 0);
  assert.equal(parsed.next, tokens.length, "the expression is consumed whole");
  return evaluate(parsed.node, env);
}

// Runs a statement list; returns {kind: "return", value} or {kind: "continue"}
// when control leaves the list that way, otherwise undefined.
function runStatements(tokens, env, moduleScope) {
  let pos = 0;
  while (pos < tokens.length) {
    const first = tokens[pos].text;
    if (first === "let" || first === "var") {
      const end = statementEnd(tokens, pos);
      assert.equal(
        tokens[pos + 2].text,
        "=",
        "a typed binding is outside the subset",
      );
      env[tokens[pos + 1].text] = expression(tokens.slice(pos + 3, end), env);
      pos = end + 1;
    } else if (first === "return") {
      const end = statementEnd(tokens, pos);
      return {
        kind: "return",
        value: expression(tokens.slice(pos + 1, end), env),
      };
    } else if (first === "continue") {
      return { kind: "continue" };
    } else if (first === "if") {
      const close = closing(tokens, pos + 1);
      const taken = expression(tokens.slice(pos + 2, close), env);
      assert.equal(tokens[close + 1].text, "{");
      const end = closing(tokens, close + 1);
      if (taken === true) {
        const exit = runStatements(
          tokens.slice(close + 2, end),
          env,
          moduleScope,
        );
        if (exit) return exit;
      }
      pos = end + 1;
      assert.notEqual(tokens[pos]?.text, "else", "else is outside the subset");
    } else if (first === "for") {
      const close = closing(tokens, pos + 1);
      const header = tokens.slice(pos + 2, close);
      const cuts = header.flatMap((t, k) => (t.text === ";" ? [k] : []));
      assert.equal(cuts.length, 2, "for (init; test; step)");
      const [init, test, step] = [
        header.slice(0, cuts[0]),
        header.slice(cuts[0] + 1, cuts[1]),
        header.slice(cuts[1] + 1),
      ];
      assert.equal(init[0].text, "var");
      assert.equal(init[2].text, "=");
      const name = init[1].text;
      assert.equal(step.map((t) => t.text).join(""), `${name}++`);
      const end = closing(tokens, close + 1);
      const body = tokens.slice(close + 2, end);
      env[name] = expression(init.slice(3), env);
      for (let turns = 0; expression(test, env) === true; env[name] += 1) {
        assert.ok(++turns <= LOOP_BOUND, "the loop stays inside its bound");
        const exit = runStatements(body, env, moduleScope);
        if (exit?.kind === "return") return exit;
      }
      pos = end + 1;
    } else {
      assert.equal(tokens[pos].kind, "id", `unsupported statement at ${first}`);
      const compound = tokens[pos + 1].text === "+";
      assert.equal(tokens[pos + (compound ? 2 : 1)].text, "=");
      const end = statementEnd(tokens, pos);
      const right = tokens.slice(pos + (compound ? 3 : 2), end);
      const value = expression(
        compound
          ? [
              tokens[pos],
              { kind: "punct", text: "+" },
              { kind: "punct", text: "(" },
              ...right,
              { kind: "punct", text: ")" },
            ]
          : right,
        env,
      );
      // A module-scope variable is assigned in place; a local stays local.
      (Object.hasOwn(moduleScope, first) ? moduleScope : env)[first] = value;
      pos = end + 1;
    }
  }
  return undefined;
}

function transitionEntry(flowSource) {
  const kernel = stripComments(
    readEngineShader("Shaders/WebGPU/Environment/CloudRayEllipsoid.wgsl"),
  );
  const text = stripComments(
    hiVariant(
      flowSource,
      ShaderDefineHi.CLOUD_GEOGRAPHIC_WIND | WEATHER_TRANSITION,
    ),
  ).replace(/\b(\d+)u\b/g, "$1");
  const { params, body } = extractFunction(text, "cloudMaterialNoiseOffset");
  assert.deepEqual(params, ["worldPosition"]);
  const bodyTokens = tokenize(body);
  return (worldPosition, { weight, enabled = 1 }) => {
    const calls = [];
    const moduleScope = { __functions: {}, cloudMaterialFlowBank: 0 };
    moduleScope.__functions.cloudShellAxes = () => vec(...axes);
    moduleScope.__functions.cloudWeatherNormalCoordinates = compileFunction(
      kernel,
      "cloudWeatherNormalCoordinates",
      moduleScope,
    );
    // Bank 0 holds a layered field, bank 1 a single-layer one.
    moduleScope.__functions.cloudMaterialFlowGrid = () => ({
      w: moduleScope.cloudMaterialFlowBank === 0 ? 3 : 1,
    });
    moduleScope.__functions.cloudMaterialAltitude = () => FLOW_ALTITUDE;
    moduleScope.__functions.cloudMaterialOffsetAt = (
      direction,
      age,
      altitude,
    ) => {
      const bank = moduleScope.cloudMaterialFlowBank;
      const lanes = laneValues(direction);
      calls.push({ bank, age, altitude, direction: lanes });
      return vec(...lanes.map((v) => v * (bank + 1)));
    };
    moduleScope.cloud = {
      materialFlowEnabled: enabled,
      materialFlowAge: FLOW_AGE,
      previousMaterialFlowAge: PREVIOUS_FLOW_AGE,
      weatherTransitionWeight: weight,
    };
    moduleScope.CLOUD_DENSITY_WORLD_TO_NOISE = WORLD_TO_NOISE;
    const env = Object.create(moduleScope);
    env.worldPosition = worldPosition;
    const exit = runStatements(bodyTokens, env, moduleScope);
    assert.equal(exit?.kind, "return", "the entry returns");
    return {
      calls,
      result: laneValues(exit.value),
      bankAfter: moduleScope.cloudMaterialFlowBank,
    };
  };
}

function assertTransitionRegistered(flowSource) {
  const run = transitionEntry(flowSource);
  const registered = (lanes, lat, label) => {
    assert.ok(lanes.every(Number.isFinite), label);
    assert.ok(Math.abs(angular(lanes) - lat) < 1e-9, label);
  };
  for (const lon of [-2.2, 0.4]) {
    for (const lat of [-1.1, 0.7]) {
      for (const height of [0, 6000]) {
        const p = surface(lon, lat);
        const length = Math.hypot(...p);
        const world = vec(...p.map((v) => v + (v / length) * height));
        const label = JSON.stringify({ lon, lat, height });
        const both = run(world, { weight: 0.5 });
        assert.deepEqual(
          both.calls.map((c) => c.bank),
          [0, 1],
          label,
        );
        assert.deepEqual(
          both.calls.map((c) => c.age),
          [FLOW_AGE, PREVIOUS_FLOW_AGE],
          label,
        );
        assert.deepEqual(
          both.calls.map((c) => c.altitude),
          [FLOW_ALTITUDE, 0],
          `${label}: only the layered bank reads an altitude`,
        );
        for (const call of both.calls) {
          registered(
            call.direction,
            lat,
            `${label}: bank ${call.bank} lookup direction`,
          );
        }
        // weight * 1 + (1 - weight) * 2 = 1.5 of the registered direction.
        registered(
          both.result.map((v) => v / (1.5 * WORLD_TO_NOISE)),
          lat,
          `${label}: blended result`,
        );
        assert.equal(both.bankAfter, 0, `${label}: the bank is restored`);
        // The extremes run one bank: weight 0 the previous, weight 1 the current.
        const previousOnly = run(world, { weight: 0 });
        assert.deepEqual(
          previousOnly.calls.map((c) => c.bank),
          [1],
          label,
        );
        registered(
          previousOnly.result.map((v) => v / (2 * WORLD_TO_NOISE)),
          lat,
          `${label}: weight 0`,
        );
        const currentOnly = run(world, { weight: 1 });
        assert.deepEqual(
          currentOnly.calls.map((c) => c.bank),
          [0],
          label,
        );
        registered(
          currentOnly.result.map((v) => v / WORLD_TO_NOISE),
          lat,
          `${label}: weight 1`,
        );
        const off = run(world, { weight: 0.5, enabled: 0 });
        assert.deepEqual(
          off.calls,
          [],
          `${label}: a disabled flow reads nothing`,
        );
        assert.deepEqual(off.result, [0, 0, 0], label);
      }
    }
  }
}

test("the weather-transition noise-offset entry hands both snapshot banks the ellipsoid-normal direction, with per-bank age, altitude and blend weight", () => {
  assertTransitionRegistered(
    readEngineShader("Shaders/WebGPU/Environment/CloudMaterialFlow.wgsl"),
  );
});

test("the transition runner is fail-closed: a statement outside its subset throws instead of being skipped", () => {
  const source = readEngineShader(
    "Shaders/WebGPU/Environment/CloudMaterialFlow.wgsl",
  );
  const anchor = "  cloudMaterialFlowBank = 0u;\n  return offset";
  assert.equal(source.split(anchor).length - 1, 1);
  const widened = source.replace(
    anchor,
    () => "  switch (0) { default: {} }\n  return offset",
  );
  const run = transitionEntry(widened);
  assert.throws(() => run(vec(1, 0, 0), { weight: 0.5 }));
});

test("inertness mutants: each transition-variant change below fails the transition contract", () => {
  const source = readEngineShader(
    "Shaders/WebGPU/Environment/CloudMaterialFlow.wgsl",
  );
  const guard =
    "if ((bank == 0u && weight <= 0.0) || (bank > 0u && weight >= 1.0)) { continue; }";
  const mutants = [
    [
      "registration dropped",
      "  let direction = cloudWeatherNormalCoordinates(radial, cloudShellAxes(0.0));\n  let weight",
      "  let direction = radial;\n  let weight",
    ],
    [
      "lookup fed the radial direction",
      "let value = cloudMaterialOffsetAt(direction, age, altitude);",
      "let value = cloudMaterialOffsetAt(radial, age, altitude);",
    ],
    [
      "bank skip unreachable",
      guard,
      "if (false && ((bank == 0u && weight <= 0.0) || (bank > 0u && weight >= 1.0))) { continue; }",
    ],
    [
      "previous age swapped",
      "select(cloud.materialFlowAge, cloud.previousMaterialFlowAge, bank > 0u)",
      "select(cloud.previousMaterialFlowAge, cloud.materialFlowAge, bank > 0u)",
    ],
    [
      "blend weights swapped",
      "select(weight, 1.0 - weight, bank > 0u)",
      "select(1.0 - weight, weight, bank > 0u)",
    ],
    [
      "altitude read unconditionally",
      "cloudMaterialFlowGrid().w > 1u);\n    let age",
      "true);\n    let age",
    ],
    ["bank never selected", "    cloudMaterialFlowBank = bank;\n", ""],
    [
      "bank never restored",
      "  cloudMaterialFlowBank = 0u;\n  return offset",
      "  return offset",
    ],
    [
      "disabled guard unreachable",
      "  if (cloud.materialFlowEnabled < 0.5) { return vec3<f32>(0.0); }\n  let radial = worldPosition / 6371008.8;\n  let direction = cloudWeatherNormalCoordinates(radial, cloudShellAxes(0.0));\n  let weight",
      "  if (false && cloud.materialFlowEnabled < 0.5) { return vec3<f32>(0.0); }\n  let radial = worldPosition / 6371008.8;\n  let direction = cloudWeatherNormalCoordinates(radial, cloudShellAxes(0.0));\n  let weight",
    ],
  ];
  const survivors = [];
  for (const [label, before, after] of mutants) {
    assert.equal(
      source.split(before).length - 1,
      1,
      `${label}: the subject occurs once`,
    );
    const mutant = source.replace(before, () => after);
    assert.notEqual(mutant, source);
    try {
      assertTransitionRegistered(mutant);
      survivors.push(label);
    } catch (error) {
      assert.ok(
        error instanceof assert.AssertionError,
        `${label}: ${error.message}`,
      );
    }
  }
  assert.deepEqual(
    survivors,
    [],
    "every transition mutant must turn the contract red",
  );
});
