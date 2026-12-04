/**
 * Pure-Node behaviour spec for WebGPU billboard quad placement.
 *
 * The class: every per-billboard input WebGL's billboard vertex shader uses to
 * place a quad corner (`BillboardCollectionVS.glsl` `addScreenSpaceOffset` and
 * `czm_eyeOffset`) must reach the WebGPU quad the same way: horizontal and
 * vertical origin, pixel offset (y down in the API, flipped in the shader),
 * translate (label glyph and background layout), scale (zero included),
 * rotation of the scaled image, image size, `sizeInMeters`, eye offset, and the
 * three-point depth check's origin.
 *
 * Nothing here re-implements the WebGPU side. For each placement path (the
 * billboard colour, velocity and pick vertex stages, the label glyph colour
 * and velocity stages) the spec:
 *
 *   1. packs a real `Billboard` with the renderer's own packer (its source is
 *      extracted and run; the renderer module itself needs build outputs);
 *   2. maps the packed floats to the shader's input names through the
 *      renderer's vertex-buffer layout and the shader's `VertexInput` struct;
 *   3. evaluates the vertex stage's own `let` / `var` bindings that place a
 *      corner, in source order, with `wgsl-mini-eval` (ifdef'd reassignments
 *      are not run: the distance gates are off), and the shader's own helper
 *      functions;
 *   4. compares the corner with WebGL's formula for the same inputs, and, for
 *      unrotated quads, with the upstream `Billboard.getScreenSpaceBoundingBox`.
 *
 * The anchor's eye offset and the `sizeInMeters` image offset are compared with
 * WebGL's eye-space formulas for a real camera and two model matrices, and the
 * three shaders are validated with naga in every define variant they carry.
 *
 * Last, each vertex stage is run statement by statement (its variant with no
 * define set) from its first statement to the one that writes
 * `output.position`, with the packed instance record and the packed camera
 * block, in the pixel and the meters branch; the clip position it writes is
 * compared with WebGL's `czm_projection * addScreenSpaceOffset(...)`, computed
 * from WebGL's formula, for every case and corner.
 *
 * Run: node --test packages/engine/Specs/Renderer/WebGPU/WebGPUBillboardPlacementSpec.mjs
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import BoundingRectangle from "../../../Source/Core/BoundingRectangle.js";
import Cartesian2 from "../../../Source/Core/Cartesian2.js";
import Cartesian3 from "../../../Source/Core/Cartesian3.js";
import Color from "../../../Source/Core/Color.js";
import defined from "../../../Source/Core/defined.js";
import EncodedCartesian3 from "../../../Source/Core/EncodedCartesian3.js";
import Matrix4 from "../../../Source/Core/Matrix4.js";
import Billboard from "../../../Source/Scene/Billboard.js";
import HeightReference from "../../../Source/Scene/HeightReference.js";
import HorizontalOrigin from "../../../Source/Scene/HorizontalOrigin.js";
import SDFSettings from "../../../Source/Scene/SDFSettings.js";
import VerticalOrigin from "../../../Source/Scene/VerticalOrigin.js";
import {
  compileFunction,
  evaluate,
  isVec,
  laneValues,
  mat4,
  parseExpression,
  stripComments,
  tokenize,
  vec,
  vec2,
  vec4,
} from "../../../../../Tools/visual-regression/lib/wgsl-mini-eval.mjs";
import {
  ENGINE_SOURCE_ROOT,
  readEngineShader,
} from "../../../../../Tools/visual-regression/lib/engine-shader-source.mjs";
import {
  preprocess,
  ShaderDefine,
  ShaderDefineHi,
} from "../../../../../Tools/visual-regression/lib/wgsl-variant.mjs";

/** Reads an engine source module with LF line endings. */
const readModule = (relative) =>
  readFileSync(resolve(ENGINE_SOURCE_ROOT, relative), "utf8").replace(
    /\r\n/g,
    "\n",
  );

// ── Source extraction ───────────────────────────────────────────────────────

/**
 * The text of a brace-delimited declaration that starts at `marker`.
 *
 * @param {string} source Source text.
 * @param {string} marker Text that opens the declaration.
 * @returns {string} The declaration.
 */
function extractBlock(source, marker) {
  const start = source.indexOf(marker);
  assert.ok(start >= 0, `${marker} not found`);
  const open = source.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === "{") {
      depth++;
    } else if (source[i] === "}") {
      depth--;
      if (depth === 0) {
        return source.slice(start, i + 1);
      }
    }
  }
  throw new Error(`${marker} is not terminated`);
}

/**
 * Module-scope `const NAME = new Type();` scratch declarations.
 *
 * @param {string} source Renderer source.
 * @returns {string} The declarations.
 */
function scratchDeclarations(source) {
  return (source.match(/^const scratch\w+ = new \w+\(\);$/gm) ?? []).join("\n");
}

const INJECTED = {
  BoundingRectangle,
  Cartesian2,
  Cartesian3,
  Color,
  defined,
  EncodedCartesian3,
  HeightReference,
  Matrix4,
  VerticalOrigin,
  SDF_EDGE: 1.0 - SDFSettings.CUTOFF,
};

/**
 * Runs named functions of a renderer module with the engine classes they
 * close over, and returns the last one.
 *
 * @param {string} source Renderer source.
 * @param {string[]} names Function names, the returned one last.
 * @returns {Function} The last function.
 */
function loadFunctions(source, names) {
  const body = `${scratchDeclarations(source)}\n${names
    .map((name) => extractBlock(source, `function ${name}(`))
    .join("\n")}\nreturn ${names[names.length - 1]};`;
  const factory = new Function(...Object.keys(INJECTED), body);
  return factory(...Object.values(INJECTED));
}

/**
 * Shader location to byte offset, read from a vertex-buffer layout constant.
 *
 * @param {string} source Renderer source.
 * @param {string} name Layout constant name.
 * @returns {Map<number, number>} Location to byte offset.
 */
function layoutOffsets(source, name) {
  const block = extractBlock(source, `const ${name} = {`);
  const offsets = new Map();
  const re =
    /shaderLocation:\s*(\d+),\s*offset:\s*(\d+),\s*format:\s*"float32x4"/g;
  for (let hit = re.exec(block); hit; hit = re.exec(block)) {
    offsets.set(Number(hit[1]), Number(hit[2]));
  }
  return offsets;
}

/**
 * `@location(N) name: vec4<f32>` members of a WGSL struct.
 *
 * @param {string} shader WGSL text.
 * @param {string} structName Struct name.
 * @returns {Map<string, number>} Member name to location.
 */
function structLocations(shader, structName) {
  const block = extractBlock(shader, `struct ${structName} {`);
  const out = new Map();
  const re = /@location\((\d+)\)\s+(\w+)\s*:\s*vec4<f32>/g;
  for (let hit = re.exec(block); hit; hit = re.exec(block)) {
    out.set(hit[2], Number(hit[1]));
  }
  return out;
}

/**
 * A mini-eval 4-vector that also answers the `.zw` swizzle.
 *
 * @param {number[]} lanes Four floats.
 * @returns {object} The vector.
 */
function attribute(lanes) {
  const v = vec4(lanes[0], lanes[1], lanes[2], lanes[3]);
  Object.defineProperty(v, "zw", { value: vec2(lanes[2], lanes[3]) });
  return v;
}

/**
 * The `let` / `var` bindings of a WGSL function body in source order.
 *
 * @param {string} fnText Function text.
 * @returns {{name: string, expr: string}[]} The bindings.
 */
function bindings(fnText) {
  const text = stripComments(fnText);
  const out = [];
  const re = /\b(?:let|var)\s+(\w+)\s*(?::\s*[^=]+)?=\s*([^;]+);/g;
  for (let hit = re.exec(text); hit; hit = re.exec(text)) {
    out.push({ name: hit[1], expr: hit[2] });
  }
  return out;
}

/** The vertex order of the quad, read from the shader's `QUAD_UVS`. */
function quadDirections(shader) {
  const block = /const QUAD_UVS = array<vec2<f32>, 6>\(([\s\S]*?)\);/.exec(
    shader,
  );
  assert.ok(block, "QUAD_UVS not found");
  const out = [];
  const re = /vec2<f32>\(\s*([-0-9.]+)\s*,\s*([-0-9.]+)\s*\)/g;
  for (let hit = re.exec(block[1]); hit; hit = re.exec(block[1])) {
    out.push([Number(hit[1]), Number(hit[2])]);
  }
  assert.equal(out.length, 6, "QUAD_UVS must list six vertices");
  return out;
}

const exprValue = (expr, env) =>
  evaluate(parseExpression(tokenize(expr), 0).node, env);

// ── The placement paths ─────────────────────────────────────────────────────

const BILLBOARD_RENDERER = "Renderer/WebGPU/WebGPUBillboardRenderer.js";
const LABEL_RENDERER = "Renderer/WebGPU/WebGPULabelRenderer.js";
const BILLBOARD_SHADER = "Shaders/WebGPU/Collections/BillboardCollection.wgsl";
const PICK_SHADER = "Shaders/WebGPU/Collections/BillboardCollectionPick.wgsl";
const SDF_SHADER = "Shaders/WebGPU/Collections/BillboardCollectionSDF.wgsl";

const BILLBOARD_PACKER = [
  "encodeDisableDepthTestDistance",
  "packNearFarScalar",
  "packBillboardPlacement",
  "packBillboardInstance",
];

const PATHS = [
  {
    id: "billboard colour",
    shader: BILLBOARD_SHADER,
    entry: "fn vertexMain(",
    input: "VertexInput",
    renderer: BILLBOARD_RENDERER,
    layout: "INSTANCE_BUFFER_LAYOUT",
    packer: BILLBOARD_PACKER,
  },
  {
    id: "billboard velocity",
    shader: BILLBOARD_SHADER,
    entry: "fn vertexVelocityMain(",
    input: "VelocityVertexInput",
    renderer: BILLBOARD_RENDERER,
    layout: "INSTANCE_BUFFER_LAYOUT",
    packer: BILLBOARD_PACKER,
  },
  {
    id: "billboard pick (also label glyph pick)",
    shader: PICK_SHADER,
    entry: "fn vertexMain(",
    input: "VertexInput",
    renderer: BILLBOARD_RENDERER,
    layout: "INSTANCE_BUFFER_LAYOUT",
    packer: BILLBOARD_PACKER,
  },
  {
    id: "label glyph colour",
    shader: SDF_SHADER,
    entry: "fn vertexMain(",
    input: "VertexInput",
    renderer: LABEL_RENDERER,
    layout: "SDF_INSTANCE_BUFFER_LAYOUT",
    packer: [
      "encodeDisableDepthTestDistance",
      "packNearFarScalar",
      "packSDFGlyphInstance",
    ],
    label: true,
  },
  {
    id: "label glyph velocity",
    shader: SDF_SHADER,
    entry: "fn vertexVelocityMain(",
    input: "VelocityVertexInput",
    renderer: LABEL_RENDERER,
    layout: "SDF_INSTANCE_BUFFER_LAYOUT",
    packer: [
      "encodeDisableDepthTestDistance",
      "packNearFarScalar",
      "packSDFGlyphInstance",
    ],
    label: true,
  },
];

const TRIG = { __functions: { cos: Math.cos, sin: Math.sin } };

/**
 * Everything one path needs, from the shipped sources.
 *
 * @param {object} path A row of PATHS.
 * @returns {object} The loaded path.
 */
function loadPath(path) {
  const shader = readEngineShader(path.shader);
  const renderer = readModule(path.renderer);
  const helpers = {};
  for (const name of [
    "billboardImageOffset",
    "billboardMetersToClip",
    "billboardEyeOffset",
    "translateRelativeToEye",
  ]) {
    helpers[name] = compileFunction(stripComments(shader), name, TRIG);
  }
  const fnText = extractBlock(shader, path.entry);
  const locations = structLocations(shader, path.input);
  const offsets = layoutOffsets(renderer, path.layout);
  return {
    path,
    shader,
    fnText,
    bindings: bindings(fnText),
    directions: quadDirections(shader),
    pack: loadFunctions(renderer, path.packer),
    floatsPerInstance: Number(
      /const FLOATS_PER_\w*INSTANCE = (\d+);/.exec(renderer)[1],
    ),
    attributes(record) {
      const named = {};
      for (const [name, location] of locations) {
        if (!offsets.has(location)) {
          continue;
        }
        const at = offsets.get(location) / 4;
        named[name] = attribute(Array.from(record.slice(at, at + 4)));
      }
      return named;
    },
    globals: { __functions: { ...TRIG.__functions, ...helpers } },
    helpers,
  };
}

const LOADED = PATHS.map(loadPath);

/**
 * Packs one billboard with a path's packer.
 *
 * @param {object} loaded A loaded path.
 * @param {Billboard} bb The billboard.
 * @returns {Float32Array} Its instance record.
 */
function packRecord(loaded, bb) {
  const record = new Float32Array(loaded.floatsPerInstance);
  loaded.pack(record, 0, bb);
  return record;
}

/**
 * Evaluates the path's corner-placement bindings for one vertex.
 *
 * @param {object} loaded A loaded path.
 * @param {object} input Attribute name to vector.
 * @param {number[]} direction The vertex's corner.
 * @returns {object} Binding name to value.
 */
function evaluateCorner(loaded, input, direction) {
  const env = Object.create(loaded.globals);
  env.input = input;
  env.direction = exprValue(`vec2<f32>(${direction[0]}, ${direction[1]})`, {});
  const wanted = new Set([
    "baseScale",
    "rotation",
    "basePixelOffset",
    "billboardWidth",
    "billboardHeight",
    "glyphWidth",
    "glyphHeight",
    "effectiveScale",
    "translate",
    "effectivePixelOffset",
    "size",
    "imageOffset",
    "screenOffset",
  ]);
  for (const { name, expr } of loaded.bindings) {
    if (wanted.has(name)) {
      env[name] = exprValue(expr, env);
    }
  }
  assert.ok(
    "imageOffset" in env && "screenOffset" in env,
    `${loaded.path.id}: the vertex stage must bind imageOffset and screenOffset`,
  );
  return env;
}

/**
 * The condition guarding a path's meters branch, evaluated for one input.
 *
 * @param {object} loaded A loaded path.
 * @param {object} input Attribute name to vector.
 * @returns {boolean} Whether the meters branch runs.
 */
function metersBranchTaken(loaded, input) {
  const hit =
    /if\s*\(([^{]*)\)\s*\{\s*clipPos = clipPos \+ billboardMetersToClip\(/.exec(
      stripComments(loaded.fnText),
    );
  assert.ok(hit, `${loaded.path.id}: no meters branch`);
  return exprValue(hit[1].trim(), { input });
}

// ── Running a vertex stage to `output.position` ─────────────────────────────

/** The statement that ends the part of a stage these tests run. */
const POSITION_WRITE = "output.position = clipPos;";

/** Bindings the caller seeds: the vertex's corner, which reads `QUAD_UVS`. */
const SEEDED = new Set(["cornerIndex", "direction"]);

/**
 * Parses one WGSL expression to a mini-eval node; all of the text must parse.
 *
 * @param {string} text Expression text.
 * @returns {object} The node.
 */
function expressionNode(text) {
  const tokens = tokenize(text);
  const parsed = parseExpression(tokens, 0);
  assert.equal(
    parsed.next,
    tokens.length,
    `the expression ${JSON.stringify(text.trim())} parses to its end`,
  );
  return parsed.node;
}

/**
 * The index of the bracket that closes the one at `open`.
 *
 * @param {string} text Source text.
 * @param {number} open Index of the opening bracket.
 * @returns {number} Index of its partner.
 */
function closingIndex(text, open) {
  const pair = { "(": ")", "{": "}" }[text[open]];
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === text[open]) {
      depth++;
    } else if (text[i] === pair) {
      depth--;
      if (depth === 0) {
        return i;
      }
    }
  }
  throw new Error(`unbalanced ${text[open]} at ${open}`);
}

/**
 * One simple statement: a binding, a declaration, an assignment (plain or
 * compound, to a name or to one member) or a return.
 *
 * @param {string} text The statement without its `;`.
 * @returns {object} The statement.
 */
function simpleStatement(text) {
  const binding =
    /^(?:let|var)\s+(\w+)\s*(?::\s*[^=]+?)?\s*(?:=\s*([\s\S]+))?$/.exec(text);
  if (binding) {
    const [, name, init] = binding;
    if (SEEDED.has(name)) {
      return { kind: "seeded", name };
    }
    if (init === undefined) {
      return { kind: "declare", name };
    }
    return { kind: "bind", name, node: expressionNode(init) };
  }
  if (/^return\b/.test(text)) {
    return { kind: "return" };
  }
  const assignment = /^(\w+)(?:\.(\w+))?\s*([-+*/]?)=\s*([\s\S]+)$/.exec(text);
  assert.ok(assignment, `unsupported statement: ${text}`);
  const [, name, member, op, value] = assignment;
  return { kind: "assign", name, member, op, node: expressionNode(value) };
}

/**
 * Parses a run of WGSL statements: simple statements and `if` / `else if` /
 * `else` chains. Anything else fails the parse.
 *
 * @param {string} text Statements, comments stripped.
 * @returns {object[]} The statements.
 */
function parseStatements(text) {
  const out = [];
  let i = 0;
  const skipSpace = () => {
    while (i < text.length && /\s/.test(text[i])) {
      i++;
    }
  };
  for (skipSpace(); i < text.length; skipSpace()) {
    if (/^if\s*\(/.test(text.slice(i, i + 8))) {
      const branches = [];
      let otherwise = null;
      for (;;) {
        const open = text.indexOf("(", i);
        const close = closingIndex(text, open);
        const bodyOpen = text.indexOf("{", close);
        assert.equal(text.slice(close + 1, bodyOpen).trim(), "", "if body");
        const bodyClose = closingIndex(text, bodyOpen);
        branches.push({
          condition: expressionNode(text.slice(open + 1, close)),
          body: parseStatements(text.slice(bodyOpen + 1, bodyClose)),
        });
        i = bodyClose + 1;
        skipSpace();
        if (/^else\s+if\s*\(/.test(text.slice(i, i + 16))) {
          i = text.indexOf("if", i);
          continue;
        }
        if (/^else\s*\{/.test(text.slice(i, i + 16))) {
          const elseOpen = text.indexOf("{", i);
          const elseClose = closingIndex(text, elseOpen);
          otherwise = parseStatements(text.slice(elseOpen + 1, elseClose));
          i = elseClose + 1;
        }
        break;
      }
      out.push({ kind: "if", branches, otherwise });
      continue;
    }
    const end = text.indexOf(";", i);
    assert.ok(end > i, `a statement ends with ; at ${text.slice(i, i + 40)}`);
    const statement = text.slice(i, end).trim();
    assert.ok(!statement.includes("{"), `unsupported statement: ${statement}`);
    out.push(simpleStatement(statement));
    i = end + 1;
  }
  return out;
}

/**
 * A path's vertex stage, in its variant with no define set, from its first
 * statement to the write of `output.position`.
 *
 * @param {object} loaded A loaded path.
 * @returns {object[]} The parsed statements.
 */
function loadStage(loaded) {
  const text = stripComments(preprocess(loaded.shader, 0, 0));
  const fn = extractBlock(text, loaded.path.entry);
  const end = fn.indexOf(POSITION_WRITE);
  assert.ok(end > 0, `${loaded.path.id}: the stage writes ${POSITION_WRITE}`);
  return parseStatements(
    fn.slice(fn.indexOf("{") + 1, end + POSITION_WRITE.length),
  );
}

/** Sets a name in the stage's scope, replacing whatever it held. */
function setName(env, name, value) {
  Object.defineProperty(env, name, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

/**
 * Binds `name` to `compute()`. A binding the evaluator cannot compute (the
 * previous-frame inputs of a velocity stage live in a buffer this spec does
 * not pack) throws when it is read, so only an unused one is let through.
 */
function bindName(env, name, compute) {
  let value;
  try {
    value = compute();
  } catch (error) {
    Object.defineProperty(env, name, {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error(`${name} is read but did not evaluate: ${error}`);
      },
    });
    return;
  }
  setName(env, name, value);
}

/** `a op b` for a compound assignment to a scalar. */
function compound(op, a, b) {
  assert.ok(
    typeof a === "number" && typeof b === "number",
    `compound ${op}= on scalars`,
  );
  return { "+": a + b, "-": a - b, "*": a * b, "/": a / b }[op];
}

const LANES = { x: 0, y: 1, z: 2, w: 3 };

/** A vector of `lanes.length` lanes. */
function vectorOf(lanes) {
  return lanes.length === 4
    ? vec4(...lanes)
    : lanes.length === 3
      ? vec(...lanes)
      : vec2(...lanes);
}

/**
 * Runs parsed statements in `env`.
 *
 * @param {object[]} statements The statements.
 * @param {object} env The scope.
 * @returns {boolean} Whether a `return` ran.
 */
function runStatements(statements, env) {
  for (const s of statements) {
    if (s.kind === "seeded") {
      assert.ok(Object.hasOwn(env, s.name), `${s.name} is seeded`);
    } else if (s.kind === "declare") {
      setName(env, s.name, {});
    } else if (s.kind === "bind") {
      bindName(env, s.name, () => evaluate(s.node, env));
    } else if (s.kind === "return") {
      return true;
    } else if (s.kind === "if") {
      const taken = s.branches.find(({ condition }) => {
        const value = evaluate(condition, env);
        assert.equal(typeof value, "boolean", "an if condition is a boolean");
        return value;
      });
      const body = taken ? taken.body : s.otherwise;
      if (body && runStatements(body, env)) {
        return true;
      }
    } else {
      const value = evaluate(s.node, env);
      if (s.member === undefined) {
        setName(env, s.name, s.op ? compound(s.op, env[s.name], value) : value);
      } else if (isVec(env[s.name])) {
        const lanes = laneValues(env[s.name]);
        const at = LANES[s.member];
        assert.ok(at < lanes.length, `${s.name}.${s.member} is a lane`);
        lanes[at] = s.op ? compound(s.op, lanes[at], value) : value;
        setName(env, s.name, vectorOf(lanes));
      } else {
        const target = env[s.name];
        target[s.member] = s.op
          ? compound(s.op, target[s.member], value)
          : value;
      }
    }
  }
  return false;
}

/**
 * Runs a path's stage for one vertex and reads the clip position it writes.
 *
 * @param {object} loaded A loaded path.
 * @param {object[]} stage The path's parsed stage.
 * @param {object} input Attribute name to vector.
 * @param {object} camera The `camera` binding.
 * @param {number} cornerIndex The vertex's index in the quad.
 * @param {number[]} direction The vertex's corner.
 * @returns {number[]} `output.position`.
 */
function stagePosition(loaded, stage, input, camera, cornerIndex, direction) {
  const env = Object.create(loaded.globals);
  setName(env, "input", input);
  setName(env, "camera", camera);
  setName(env, "cornerIndex", cornerIndex);
  setName(
    env,
    "direction",
    exprValue(`vec2<f32>(${direction[0]}, ${direction[1]})`, {}),
  );
  assert.equal(
    runStatements(stage, env),
    false,
    `${loaded.path.id}: the stage returns before it writes output.position`,
  );
  const p = env.output.position;
  return [p.x, p.y, p.z, p.w];
}

// ── WebGL's formula ─────────────────────────────────────────────────────────

/**
 * WebGL's corner offset from the anchor, y up: `BillboardCollectionVS.glsl`
 * unpacks origin (packed with BASELINE as BOTTOM by
 * `BillboardCollection.writeCompressedAttrib0`), negates the pixel offset's y
 * when it unpacks it, and `addScreenSpaceOffset` adds
 * `originTranslate + rotate(halfSize * (direction * 2 - 1))` (meters when
 * `sizeInMeters`, else pixels) and `translate + pixelOffset` (pixels).
 *
 * @param {object} c The billboard case.
 * @param {number[]} direction The corner in {0, 1}^2.
 * @returns {{image: number[], screen: number[]}} Image and screen parts.
 */
function webglCorner(c, direction) {
  const vertical =
    c.verticalOrigin === VerticalOrigin.BASELINE
      ? VerticalOrigin.BOTTOM
      : c.verticalOrigin;
  const halfX = c.width * c.scale * 0.5 * (direction[0] * 2 - 1);
  const halfY = c.height * c.scale * 0.5 * (direction[1] * 2 - 1);
  const originX = c.horizontalOrigin * Math.abs(halfX);
  const originY = vertical * Math.abs(halfY);
  let rx = halfX;
  let ry = halfY;
  // The rotation reaches both shaders as a 32-bit float attribute.
  const rotation = Math.fround(c.rotation);
  if (rotation !== 0.0) {
    const cos = Math.cos(rotation);
    const sin = Math.sin(rotation);
    rx = cos * halfX - sin * halfY;
    ry = sin * halfX + cos * halfY;
  }
  return {
    image: [originX + rx, originY + ry],
    screen: [
      c.translate[0] + c.pixelOffset[0],
      c.translate[1] - c.pixelOffset[1],
    ],
  };
}

// ── Fixtures ────────────────────────────────────────────────────────────────

const COLLECTION = { _updateBillboard() {} };
const POSITION = new Cartesian3(4517590.9, 837081.9, 4426389.5);

/**
 * A real `Billboard` for one case. Label cases carry the fields
 * `LabelCollection` gives its glyph billboards.
 *
 * @param {object} c The case.
 * @param {boolean} label Whether it is a label glyph.
 * @returns {Billboard} The billboard.
 */
function makeBillboard(c, label) {
  const bb = new Billboard(
    {
      position: POSITION,
      width: c.width,
      height: c.height,
      scale: c.scale,
      rotation: c.rotation,
      horizontalOrigin: c.horizontalOrigin,
      verticalOrigin: c.verticalOrigin,
      pixelOffset: new Cartesian2(c.pixelOffset[0], c.pixelOffset[1]),
      eyeOffset: c.eyeOffset ?? Cartesian3.ZERO,
      sizeInMeters: c.sizeInMeters ?? false,
    },
    COLLECTION,
  );
  bb._setTranslate(new Cartesian2(c.translate[0], c.translate[1]));
  if (label) {
    bb._labelHorizontalOrigin =
      c.labelHorizontalOrigin ?? HorizontalOrigin.LEFT;
  }
  return bb;
}

const H = [
  HorizontalOrigin.LEFT,
  HorizontalOrigin.CENTER,
  HorizontalOrigin.RIGHT,
];
const V = [
  VerticalOrigin.TOP,
  VerticalOrigin.CENTER,
  VerticalOrigin.BOTTOM,
  VerticalOrigin.BASELINE,
];

/** The case table: every origin pair, with and without rotation, pixel offset, scale and translate. */
const CASES = [];
for (const horizontalOrigin of H) {
  for (const verticalOrigin of V) {
    for (const rotation of [0.0, 0.6]) {
      for (const pixelOffset of [
        [0, 0],
        [13, -21],
      ]) {
        for (const scale of [1.0, 2.5]) {
          for (const translate of [
            [0, 0],
            [6, -4.25],
          ]) {
            CASES.push({
              horizontalOrigin,
              verticalOrigin,
              rotation,
              pixelOffset,
              scale,
              translate,
              width: 40,
              height: 24,
            });
          }
        }
      }
    }
  }
}

const near = (a, b, tolerance, message) =>
  assert.ok(
    Math.abs(a - b) <= tolerance * Math.max(1, Math.abs(a), Math.abs(b)),
    `${message}: ${a} vs ${b}`,
  );

// ── Tests ───────────────────────────────────────────────────────────────────

for (const loaded of LOADED) {
  test(`${loaded.path.id}: every corner of every origin case lands where WebGL puts it`, () => {
    let compared = 0;
    for (const c of CASES) {
      const bb = makeBillboard(c, loaded.path.label);
      const input = loaded.attributes(packRecord(loaded, bb));
      // The velocity stages do not apply the distance gates, and neither does
      // a case here, so every path places the same corners.
      for (const direction of loaded.directions) {
        const env = evaluateCorner(loaded, input, direction);
        const expected = webglCorner(c, direction);
        const label = `${JSON.stringify(c)} direction ${direction}`;
        near(env.imageOffset.x, expected.image[0], 1e-9, `${label} image x`);
        near(env.imageOffset.y, expected.image[1], 1e-9, `${label} image y`);
        near(env.screenOffset.x, expected.screen[0], 1e-9, `${label} screen x`);
        near(env.screenOffset.y, expected.screen[1], 1e-9, `${label} screen y`);
        compared++;
      }
    }
    assert.equal(compared, CASES.length * 6);
  });

  test(`${loaded.path.id}: unrotated quads fill the upstream screen-space bounding box`, () => {
    for (const c of CASES) {
      if (c.rotation !== 0.0 || c.translate[0] !== 0 || c.translate[1] !== 0) {
        continue;
      }
      const bb = makeBillboard(c, loaded.path.label);
      const input = loaded.attributes(packRecord(loaded, bb));
      const xs = [];
      const ys = [];
      for (const direction of loaded.directions) {
        const env = evaluateCorner(loaded, input, direction);
        // Window coordinates run y down.
        xs.push(env.imageOffset.x + env.screenOffset.x);
        ys.push(-(env.imageOffset.y + env.screenOffset.y));
      }
      const box = Billboard.getScreenSpaceBoundingBox(
        bb,
        new Cartesian2(c.pixelOffset[0], c.pixelOffset[1]),
        new BoundingRectangle(),
      );
      const label = JSON.stringify(c);
      near(Math.min(...xs), box.x, 1e-9, `${label} left`);
      near(Math.max(...xs), box.x + box.width, 1e-9, `${label} right`);
      near(Math.min(...ys), box.y, 1e-9, `${label} top`);
      near(Math.max(...ys), box.y + box.height, 1e-9, `${label} bottom`);
    }
  });

  test(`${loaded.path.id}: a zero scale collapses the quad`, () => {
    const c = { ...CASES[0], scale: 0.0, pixelOffset: [5, 7] };
    const input = loaded.attributes(
      packRecord(loaded, makeBillboard(c, loaded.path.label)),
    );
    for (const direction of loaded.directions) {
      const env = evaluateCorner(loaded, input, direction);
      assert.ok(
        env.imageOffset.x === 0 && env.imageOffset.y === 0,
        "a zero-scale corner has no image extent",
      );
    }
  });

  test(`${loaded.path.id}: sizeInMeters selects the meters branch only when set`, () => {
    for (const sizeInMeters of [false, true]) {
      const c = { ...CASES[0], sizeInMeters };
      const input = loaded.attributes(
        packRecord(loaded, makeBillboard(c, loaded.path.label)),
      );
      assert.equal(
        metersBranchTaken(loaded, input),
        sizeInMeters,
        `sizeInMeters=${sizeInMeters}`,
      );
    }
  });
}

// ── Camera-dependent inputs: eye offset and sizeInMeters ─────────────────────

/**
 * A frame state the camera packers accept: a perspective camera about
 * 2.4 km from the billboard, looking at it.
 *
 * @param {Matrix4} modelMatrix Collection model matrix.
 * @param {number} [pixelRatio] The frame's pixel ratio.
 * @returns {object} The frame state, its view, projection, camera, and the
 *   frustum and viewport WebGL's `czm_metersPerPixel` reads.
 */
function makeFrameState(modelMatrix, pixelRatio = 1.0) {
  const target = Matrix4.multiplyByPoint(
    modelMatrix,
    POSITION,
    new Cartesian3(),
  );
  const cameraWC = Cartesian3.add(
    target,
    new Cartesian3(2000.0, -1000.0, -1000.0),
    new Cartesian3(),
  );
  const direction = Cartesian3.normalize(
    Cartesian3.subtract(target, cameraWC, new Cartesian3()),
    new Cartesian3(),
  );
  const right = Cartesian3.normalize(
    Cartesian3.cross(direction, Cartesian3.UNIT_Z, new Cartesian3()),
    new Cartesian3(),
  );
  const up = Cartesian3.cross(right, direction, new Cartesian3());
  const view = Matrix4.computeView(
    cameraWC,
    direction,
    up,
    right,
    new Matrix4(),
  );
  const fovY = 1.0;
  const near = 1.0;
  const width = 1024;
  const height = 768;
  const projection = Matrix4.computePerspectiveFieldOfView(
    fovY,
    width / height,
    near,
    1.0e7,
    new Matrix4(),
  );
  // `czm_frustumPlanes` of that symmetric frustum.
  const top = near * Math.tan(fovY / 2);
  const uniformState = {
    view,
    projection,
    currentFrustum: { x: 1.0, y: 1.0e7 },
    oneOverLog2FarDepthFromNearPlusOne: 1.0 / Math.log2(1.0e7),
    gamma: 2.2,
  };
  return {
    view,
    projection,
    cameraWC,
    frustum: { near, top, right: top * (width / height) },
    viewport: { width, height },
    pixelRatio,
    frameState: {
      context: {
        uniformState,
        canvas: { width, height },
        drawingBufferWidth: width,
      },
      camera: { positionWC: cameraWC },
      mode: 3,
      pixelRatio,
      splitPosition: 0.0,
      minimumDisableDepthTestDistance: 0.0,
      useHDR: false,
    },
  };
}

const MODEL_MATRICES = [
  ["identity model matrix", Matrix4.IDENTITY],
  [
    "rotated and translated model matrix",
    Matrix4.multiplyByTranslation(
      Matrix4.fromRotationTranslation(
        {
          0: Math.cos(0.3),
          1: Math.sin(0.3),
          2: 0,
          3: -Math.sin(0.3),
          4: Math.cos(0.3),
          5: 0,
          6: 0,
          7: 0,
          8: 1,
        },
        new Cartesian3(120.0, -80.0, 35.0),
        new Matrix4(),
      ),
      Cartesian3.ZERO,
      new Matrix4(),
    ),
  ],
];

/** Size and alignment, in floats, of the uniform member types. */
const UNIFORM_MEMBER = {
  f32: { size: 1, align: 1 },
  "vec2<f32>": { size: 2, align: 2 },
  "vec3<f32>": { size: 3, align: 4 },
  "vec4<f32>": { size: 4, align: 4 },
  "mat4x4<f32>": { size: 16, align: 4 },
};

/**
 * The camera block a path's renderer packs, read member by member at the
 * offsets the shader's own `CameraUniforms` struct gives them.
 *
 * @param {object} loaded A loaded path.
 * @param {object} frameState Frame state.
 * @param {Matrix4} modelMatrix Collection model matrix.
 * @returns {object} The `camera` binding.
 */
function packCamera(loaded, frameState, modelMatrix) {
  const struct = extractBlock(loaded.shader, "struct CameraUniforms {");
  const members = stripComments(struct)
    .split("\n")
    .map((line) => /^\s*(\w+)\s*:\s*([\w<>]+)\s*,?\s*$/.exec(line))
    .filter(Boolean)
    .map((hit) => ({ name: hit[1], type: hit[2] }));
  const fields = members.map(({ name }) => name);
  assert.deepEqual(
    fields.slice(0, 5),
    [
      "mvpRelativeToEye",
      "eyeToModel",
      "encodedCameraHigh",
      "logDepthNear",
      "encodedCameraLow",
    ],
    `${loaded.path.id}: camera block head`,
  );
  const renderer = readModule(loaded.path.renderer);
  const packUniforms = loadFunctions(renderer, ["packUniforms"]);
  const size = Number(/const UNIFORM_BUFFER_SIZE = (\d+);/.exec(renderer)[1]);
  const data = new Float32Array(size / 4);
  packUniforms(data, frameState, modelMatrix, {});
  const camera = {};
  let offset = 0;
  for (const { name, type } of members) {
    const member = UNIFORM_MEMBER[type];
    assert.ok(member, `${loaded.path.id}: camera member ${name}: ${type}`);
    offset = Math.ceil(offset / member.align) * member.align;
    const lanes = Array.from(data.slice(offset, offset + member.size));
    camera[name] =
      member.size === 1
        ? lanes[0]
        : member.size === 16
          ? mat4(lanes)
          : vectorOf(lanes);
    offset += member.size;
  }
  assert.ok(offset <= data.length, `${loaded.path.id}: camera block fits`);
  return camera;
}

/**
 * Evaluates a path's bindings up to and including `clipPos`, the anchor the
 * quad corners are added to.
 *
 * @param {object} loaded A loaded path.
 * @param {object} input Attribute name to vector.
 * @param {object} camera The `camera` binding.
 * @returns {number[]} The anchor's clip position.
 */
function anchorClip(loaded, input, camera) {
  const env = Object.create(loaded.globals);
  env.input = input;
  env.camera = camera;
  for (const { name, expr } of loaded.bindings) {
    if (["posHigh", "posLow", "positionRTE"].includes(name)) {
      env[name] = exprValue(expr, env);
    }
    if (name === "clipPos") {
      const clip = exprValue(expr, env);
      return [clip.x, clip.y, clip.z, clip.w];
    }
  }
  throw new Error(`${loaded.path.id}: no clipPos binding`);
}

/**
 * WebGL's anchor: `czm_modelViewRelativeToEye * czm_translateRelativeToEye`,
 * then `czm_eyeOffset` (Builtin/Functions/eyeOffset.glsl), then the
 * projection. Computed in double precision from the unencoded position.
 *
 * @param {Matrix4} view View matrix.
 * @param {Matrix4} projection Projection matrix.
 * @param {Matrix4} modelMatrix Model matrix.
 * @param {Cartesian3} cameraWC Camera position.
 * @param {number[]} eyeOffset Eye offset in meters.
 * @returns {number[]} Clip position.
 */
function webglAnchorClip(view, projection, modelMatrix, cameraWC, eyeOffset) {
  const moved = webglAnchorEye(view, modelMatrix, cameraWC, eyeOffset);
  const clip = Matrix4.multiplyByVector(
    projection,
    { x: moved.x, y: moved.y, z: moved.z, w: 1.0 },
    { x: 0, y: 0, z: 0, w: 0 },
  );
  return [clip.x, clip.y, clip.z, clip.w];
}

/**
 * WebGL's anchor in eye space: `czm_modelViewRelativeToEye *
 * czm_translateRelativeToEye`, then `czm_eyeOffset`.
 *
 * @param {Matrix4} view View matrix.
 * @param {Matrix4} modelMatrix Model matrix.
 * @param {Cartesian3} cameraWC Camera position.
 * @param {number[]} eyeOffset Eye offset in meters.
 * @returns {Cartesian3} The anchor in eye coordinates.
 */
function webglAnchorEye(view, modelMatrix, cameraWC, eyeOffset) {
  const modelView = Matrix4.multiply(view, modelMatrix, new Matrix4());
  const modelViewRte = Matrix4.clone(modelView, new Matrix4());
  modelViewRte[12] = 0.0;
  modelViewRte[13] = 0.0;
  modelViewRte[14] = 0.0;
  const cameraMC = Matrix4.multiplyByPoint(
    Matrix4.inverse(modelMatrix, new Matrix4()),
    cameraWC,
    new Cartesian3(),
  );
  const rte = Cartesian3.subtract(POSITION, cameraMC, new Cartesian3());
  const ec = Matrix4.multiplyByPoint(modelViewRte, rte, new Cartesian3());
  const length = Math.sqrt(Cartesian3.dot(ec, ec) + 1.0);
  const along = eyeOffset[2] / length;
  return new Cartesian3(
    ec.x + eyeOffset[0] + ec.x * along,
    ec.y + eyeOffset[1] + ec.y * along,
    ec.z + ec.z * along,
  );
}

/**
 * WebGL's corner: `gl_Position = czm_projection * addScreenSpaceOffset(...)`
 * (BillboardCollectionVS.glsl). `czm_metersPerPixel` of the anchor is
 * `max(pixelWidth, pixelHeight) * czm_pixelRatio`, from the frustum planes and
 * the viewport; the image part is in meters for `sizeInMeters` and in pixels
 * otherwise, the translate and the pixel offset always in pixels.
 *
 * @param {object} frame A frame from `makeFrameState`.
 * @param {Matrix4} modelMatrix Model matrix.
 * @param {object} c The billboard case.
 * @param {number[]} direction The corner in {0, 1}^2.
 * @returns {number[]} Clip position.
 */
function webglCornerClip(frame, modelMatrix, c, direction) {
  const positionEC = webglAnchorEye(
    frame.view,
    modelMatrix,
    frame.cameraWC,
    [0, 0, 0],
  );
  const distanceToPixel = -positionEC.z;
  const inverseNear = 1.0 / frame.frustum.near;
  const pixelHeight =
    (2.0 * distanceToPixel * frame.frustum.top * inverseNear) /
    frame.viewport.height;
  const pixelWidth =
    (2.0 * distanceToPixel * frame.frustum.right * inverseNear) /
    frame.viewport.width;
  const mpp = Math.max(pixelWidth, pixelHeight) * frame.pixelRatio;
  const { image, screen } = webglCorner(c, direction);
  const imageScale = c.sizeInMeters ? 1.0 : mpp;
  const clip = Matrix4.multiplyByVector(
    frame.projection,
    {
      x: positionEC.x + image[0] * imageScale + screen[0] * mpp,
      y: positionEC.y + image[1] * imageScale + screen[1] * mpp,
      z: positionEC.z,
      w: 1.0,
    },
    { x: 0, y: 0, z: 0, w: 0 },
  );
  return [clip.x, clip.y, clip.z, clip.w];
}

const EYE_OFFSETS = [
  [0, 0, 0],
  [5, -3, 0],
  [0, 0, -40],
  [-2.5, 4, 25],
];

for (const loaded of LOADED) {
  for (const [modelName, modelMatrix] of MODEL_MATRICES) {
    test(`${loaded.path.id}, ${modelName}: the eye offset moves the anchor as czm_eyeOffset does`, () => {
      const { view, projection, cameraWC, frameState } =
        makeFrameState(modelMatrix);
      const camera = packCamera(loaded, frameState, modelMatrix);
      const still = webglAnchorClip(
        view,
        projection,
        modelMatrix,
        cameraWC,
        [0, 0, 0],
      );
      // The relative-to-eye split carries the position to a few millimetres.
      const tolerance = 1e-5 * Math.abs(still[3]);
      for (const [eyeOffset, heightReferenced] of EYE_OFFSETS.flatMap((e) => [
        [e, false],
        [e, true],
      ])) {
        const c = {
          ...CASES[0],
          eyeOffset: new Cartesian3(eyeOffset[0], eyeOffset[1], eyeOffset[2]),
        };
        const bb = makeBillboard(c, loaded.path.label);
        if (heightReferenced) {
          bb._heightReference = HeightReference.CLAMP_TO_GROUND;
        }
        const input = loaded.attributes(packRecord(loaded, bb));
        const got = anchorClip(loaded, input, camera);
        // BillboardCollection.writeEyeOffset lengthens z by 0.5 percent for a
        // height-referenced billboard.
        const written = [
          eyeOffset[0],
          eyeOffset[1],
          heightReferenced ? eyeOffset[2] * 1.005 : eyeOffset[2],
        ];
        const want = webglAnchorClip(
          view,
          projection,
          modelMatrix,
          cameraWC,
          written,
        );
        for (let i = 0; i < 4; i++) {
          assert.ok(
            Math.abs(got[i] - want[i]) < tolerance,
            `eye offset ${eyeOffset} height-referenced ${heightReferenced} clip[${i}]: ${got[i]} vs WebGL ${want[i]}`,
          );
        }
        if (eyeOffset.some((v) => v !== 0)) {
          // The offset is large against the tolerance, so the check above
          // cannot pass for an anchor that ignores it.
          const moved = Math.max(...want.map((v, i) => Math.abs(v - still[i])));
          assert.ok(
            moved > 100 * tolerance,
            `eye offset ${eyeOffset} moves the anchor`,
          );
        }
      }
    });

    test(`${loaded.path.id}, ${modelName}: a sizeInMeters image offset is an eye-space offset in meters`, () => {
      const { projection, frameState } = makeFrameState(modelMatrix);
      const camera = packCamera(loaded, frameState, modelMatrix);
      for (const c of CASES.filter((k) => k.translate[0] === 0)) {
        const meters = { ...c, sizeInMeters: true };
        const input = loaded.attributes(
          packRecord(loaded, makeBillboard(meters, loaded.path.label)),
        );
        for (const direction of loaded.directions) {
          const env = evaluateCorner(loaded, input, direction);
          const got = loaded.helpers.billboardMetersToClip(
            env.imageOffset,
            camera.mvpRelativeToEye,
            camera.eyeToModel,
          );
          const image = webglCorner(meters, direction).image;
          const want = Matrix4.multiplyByVector(
            projection,
            { x: image[0], y: image[1], z: 0.0, w: 0.0 },
            { x: 0, y: 0, z: 0, w: 0 },
          );
          for (const lane of ["x", "y", "w"]) {
            assert.ok(
              Math.abs(got[lane] - want[lane]) <=
                1e-5 * Math.max(1, Math.abs(want.x), Math.abs(want.y)),
              `${JSON.stringify(meters)} ${direction} clip ${lane}: ${got[lane]} vs ${want[lane]}`,
            );
          }
        }
      }
    });
  }
}

// ── The corner's clip position, through `output.position` ───────────────────
//
// Each stage runs from its first statement to the write of `output.position`
// (`runStatements`), so the corner assembly (`clipPos.x/y += ...` in the pixel
// and the meters branch) is what is compared, not only the offsets it reads.
// The pixel ratio is not 1, so the pixel-to-clip factor must carry it.

/** A pixel ratio other than 1, as on a high-density display. */
const STAGE_PIXEL_RATIO = 1.25;

for (const loaded of LOADED) {
  for (const sizeInMeters of [false, true]) {
    const title = sizeInMeters
      ? `${loaded.path.id}: sizeInMeters corners land where WebGL puts them, at output.position`
      : `${loaded.path.id}: every corner of every origin case lands where WebGL puts it, at output.position`;
    test(title, () => {
      const stage = loadStage(loaded);
      let compared = 0;
      let moved = 0;
      for (const [modelName, modelMatrix] of MODEL_MATRICES) {
        const frame = makeFrameState(modelMatrix, STAGE_PIXEL_RATIO);
        const camera = packCamera(loaded, frame.frameState, modelMatrix);
        for (const c of CASES) {
          const k = { ...c, sizeInMeters };
          const input = loaded.attributes(
            packRecord(loaded, makeBillboard(k, loaded.path.label)),
          );
          for (const [index, direction] of loaded.directions.entries()) {
            const got = stagePosition(
              loaded,
              stage,
              input,
              camera,
              index,
              direction,
            );
            const want = webglCornerClip(frame, modelMatrix, k, direction);
            // The anchor is carried to a few millimetres (see the eye offset
            // test); one pixel moves clip x by 2 * w / 1024, about 200 times
            // this tolerance.
            const tolerance = 1e-5 * Math.abs(want[3]);
            for (let lane = 0; lane < 4; lane++) {
              assert.ok(
                Math.abs(got[lane] - want[lane]) <= tolerance,
                `${modelName} ${JSON.stringify(k)} direction ${direction} clip[${lane}]: ${got[lane]} vs WebGL ${want[lane]}`,
              );
            }
            const anchor = webglAnchorClip(
              frame.view,
              frame.projection,
              modelMatrix,
              frame.cameraWC,
              [0, 0, 0],
            );
            if (Math.abs(want[0] - anchor[0]) > 100 * tolerance) {
              moved++;
            }
            compared++;
          }
        }
      }
      assert.equal(compared, MODEL_MATRICES.length * CASES.length * 6);
      // Most corners sit well away from the anchor, so a stage that left the
      // quad on its anchor could not pass.
      assert.ok(moved > compared / 2, `${moved} of ${compared} corners move`);
    });
  }
}

test("a zero eye offset leaves the relative-to-eye position untouched", () => {
  for (const loaded of LOADED) {
    const p = exprValue("vec3<f32>(1234.5, -987.25, 4321.125)", {});
    const zero = exprValue("vec3<f32>(0.0, 0.0, 0.0)", {});
    const same = loaded.helpers.billboardEyeOffset(
      p,
      zero,
      mat4([2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 1]),
    );
    assert.deepEqual([same.x, same.y, same.z], [p.x, p.y, p.z], loaded.path.id);
  }
});

// ── The three-point depth check's origin ─────────────────────────────────────

for (const loaded of LOADED.filter(
  (l) =>
    l.path.entry === "fn vertexMain(" &&
    l.path.id !== "billboard pick (also label glyph pick)",
)) {
  test(`${loaded.path.id}: the depth-check origin is chosen as WebGL chooses it`, () => {
    const binding = loaded.bindings.find(
      (b) => b.name === "depthOrigin" || b.name === "depthOriginLabel",
    );
    assert.ok(binding, "the depth check reads an origin");
    for (const labelHorizontalOrigin of [undefined, ...H]) {
      for (const c of CASES.filter((k) => k.rotation === 0 && k.scale === 1)) {
        const bb = makeBillboard(c, false);
        bb._labelHorizontalOrigin = labelHorizontalOrigin;
        const input = loaded.attributes(packRecord(loaded, bb));
        const got = exprValue(binding.expr, { input });
        // BillboardCollectionVS.glsl: depthOrigin.x is the label's
        // horizontal origin when one was packed, else origin.x;
        // depthOrigin.y is origin.y (BASELINE unpacks as BOTTOM).
        const vertical =
          c.verticalOrigin === VerticalOrigin.BASELINE
            ? VerticalOrigin.BOTTOM
            : c.verticalOrigin;
        const wantX = defined(labelHorizontalOrigin)
          ? labelHorizontalOrigin
          : c.horizontalOrigin;
        assert.deepEqual(
          [got.x, got.y],
          [wantX, vertical],
          `${JSON.stringify(c)} label origin ${labelHorizontalOrigin}`,
        );
      }
    }
  });
}

// ── The shaders compile ─────────────────────────────────────────────────────

test("the billboard and label shaders validate in every define variant they carry", async () => {
  const naga = resolve(
    ENGINE_SOURCE_ROOT,
    "../../../Tools/shader-pipeline/naga-wasm-tools",
  );
  const validator = await import(
    pathToFileURL(resolve(naga, "naga_wasm_tools.js")).href
  );
  await validator.default({
    module_or_path: readFileSync(resolve(naga, "naga_wasm_tools_bg.wasm")),
  });
  for (const file of [BILLBOARD_SHADER, PICK_SHADER, SDF_SHADER]) {
    const source = readEngineShader(file);
    const names = new Set(
      [...source.matchAll(/\/\/>>ifn?def\s+(\w+)/g)].map((hit) => hit[1]),
    );
    // No define, each define alone, and every define together.
    const variants = [[0, 0, "none"]];
    let lo = 0;
    let hi = 0;
    for (const name of names) {
      const inLo = name in ShaderDefine;
      assert.ok(inLo || name in ShaderDefineHi, `${file}: ${name} is a define`);
      const bits = inLo ? [ShaderDefine[name], 0] : [0, ShaderDefineHi[name]];
      lo |= bits[0];
      hi |= bits[1];
      variants.push([...bits, name]);
    }
    variants.push([lo, hi, "all"]);
    for (const [definesLo, definesHi, label] of variants) {
      assert.doesNotThrow(
        () => validator.validate_wgsl(preprocess(source, definesLo, definesHi)),
        `${file} (${label})`,
      );
    }
  }
});
