// @purpose Executes the voxel pick-id pack function extracted from the live WebGPU voxel shader and the decode arithmetic extracted from the live Scene.pickVoxel, and requires decode(encode(tile, sample)) to return (tile, sample), the bytes to be the big-endian id WebGL's packVoxelPickId writes, and no sample to encode to the cleared pixel; and executes the live VoxelPrimitive.update on the feature-renderer path and the live initFromProvider, and requires the input dimensions that decode divides by to be the provider's padded, metadata-ordered dimensions before the renderer runs.
// @status ACTIVE
//
// Neither side is matched as text. The encoder is whatever function the two
// emit sites of the cell-pick fragment call, taken from the shader source and
// run; the decoder is the statements of `Scene.pickVoxel` between the pick-id
// sum and the `VoxelCell` construction, taken from `Scene.js` and run. A
// change to either that breaks the round trip fails here whatever its shape.
//
// What the run models and what it does not: WGSL `u32` arithmetic is modelled
// as exact integer arithmetic reduced modulo 2^32 where a value is bound, which
// is exact while every intermediate stays a safe integer (asserted); `f32` is
// modelled at conversions and bindings, and a `u32(...)` of anything but one
// name or member fails the compile. The attachment is `rgba8unorm`, so each
// written channel becomes `round(channel * 255)`. Nothing here runs a GPU: that
// the shader compiles and the pass writes these bytes is the browser probe's.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import Cartesian3 from "../../packages/core/Source/Cartesian3.js";
import VoxelMetadataOrder from "../../packages/engine/Source/Scene/VoxelMetadataOrder.js";

const normalizeLines = (source) => source.replace(/\r\n/gu, "\n");

const engineSource = (path) =>
  normalizeLines(
    readFileSync(
      new URL(`../../packages/engine/Source/${path}`, import.meta.url),
      "utf8",
    ),
  );
const helpersSource = engineSource("Scene/VoxelPrimitiveHelpers.js");
const primitiveSource = engineSource("Scene/VoxelPrimitive.js");
const uploadSource = engineSource("Renderer/WebGPU/WebGPUVoxelDataUpload.ts");

const rendererSource = normalizeLines(
  readFileSync(
    new URL(
      "../../packages/engine/Source/Renderer/WebGPU/WebGPUVoxelRenderer.ts",
      import.meta.url,
    ),
    "utf8",
  ),
);
const sceneSource = normalizeLines(
  readFileSync(
    new URL("../../packages/engine/Source/Scene/Scene.js", import.meta.url),
    "utf8",
  ),
);

// ---------------------------------------------------------------------------
// Source extraction
// ---------------------------------------------------------------------------

/** Drop line comments, keeping the `//>>` preprocessor pragmas. */
function stripComments(source) {
  return source
    .split("\n")
    .map((line) => line.replace(/\/\/(?!>>).*$/u, ""))
    .join("\n");
}

function extractBalancedBody(source, signatureIndex, label) {
  const openIndex = source.indexOf("{", signatureIndex);
  assert.notEqual(openIndex, -1, `missing opening brace: ${label}`);
  let depth = 0;
  for (let index = openIndex; index < source.length; index++) {
    if (source[index] === "{") {
      depth++;
    } else if (source[index] === "}") {
      depth--;
      if (depth === 0) {
        return source.slice(openIndex + 1, index);
      }
    }
  }
  throw new Error(`unbalanced body: ${label}`);
}

/** Resolve `//>>ifdef` / `//>>ifndef` / `//>>else` / `//>>endif` for a define set. */
function preprocess(source, defines) {
  const output = [];
  const stack = [];
  let active = true;
  for (const line of source.split("\n")) {
    const pragma = /^\s*\/\/>>(ifdef|ifndef|else|endif)\b\s*(\w*)/u.exec(line);
    if (!pragma) {
      assert.doesNotMatch(line, /\/\/>>/u, `unhandled pragma: ${line.trim()}`);
      if (active) {
        output.push(line);
      }
      continue;
    }
    const [, kind, name] = pragma;
    if (kind === "ifdef" || kind === "ifndef") {
      const condition = defines.has(name) === (kind === "ifdef");
      stack.push({ parentActive: active, condition });
      active = active && condition;
    } else if (kind === "else") {
      const frame = stack.at(-1);
      assert.ok(frame, "//>>else without //>>ifdef");
      active = frame.parentActive && !frame.condition;
    } else {
      const frame = stack.pop();
      assert.ok(frame, "//>>endif without //>>ifdef");
      active = frame.parentActive;
    }
  }
  assert.equal(stack.length, 0, "unterminated //>>ifdef");
  return output.join("\n");
}

const shaderSource = stripComments(rendererSource);

/** The statements that write the cell-pick colour, for one define set. */
function pickEmitSites(defines) {
  const signature = "fn fragmentPickVoxelMain(";
  const signatureIndex = shaderSource.indexOf(signature);
  assert.notEqual(signatureIndex, -1, "missing the cell-pick fragment entry");
  const body = preprocess(
    extractBalancedBody(shaderSource, signatureIndex, signature),
    defines,
  );
  const writes = [...body.matchAll(/\bout\.color\s*=\s*([^;]+);/gu)].map(
    (match) => match[1].replace(/\s+/gu, " ").trim(),
  );
  // The entry zero-initialises its output before any discard; every other
  // write is an emit site.
  assert.equal(writes[0], "vec4<f32>(0.0)", "the entry's zero initialiser");
  return writes.slice(1);
}

/** The pack function's parameter names and body, by its name. */
function extractPackFunction(name) {
  const signature = new RegExp(
    `\\bfn ${name}\\(([^)]*)\\)\\s*->\\s*vec4<f32>\\s*\\{`,
    "u",
  ).exec(shaderSource);
  assert.ok(signature, `missing pack function: fn ${name}(...) -> vec4<f32>`);
  const parameters = signature[1].split(",").map((parameter) => {
    const [parameterName, type] = parameter.split(":").map((s) => s.trim());
    assert.equal(type, "f32", `${name}: parameter ${parameterName} is f32`);
    return parameterName;
  });
  const body = extractBalancedBody(shaderSource, signature.index, name);
  assert.doesNotMatch(body, /\$\{/u, "the pack function is plain WGSL");
  return { parameters, body };
}

// ---------------------------------------------------------------------------
// Running the WGSL pack function
// ---------------------------------------------------------------------------

const TWO_POW_32 = 4294967296;

/** WGSL `u32(f32)`: truncate toward zero, saturating at the type's range. */
function u32(value) {
  return Math.min(Math.max(Math.trunc(value), 0), TWO_POW_32 - 1);
}

/** Reduce an exact integer result to the 32 bits a `u32` binding keeps. */
function wrapU32(value) {
  assert.ok(
    Number.isSafeInteger(value),
    `u32 model left exact range: ${value}`,
  );
  return value - Math.floor(value / TWO_POW_32) * TWO_POW_32;
}

const f32 = Math.fround;
const fract = (value) => f32(value - Math.floor(value));
const vec4f = (...components) => {
  assert.equal(components.length, 4, "vec4<f32> takes four scalars here");
  return components.map(f32);
};
const div4 = (vector, divisor) =>
  vector.map((component) => f32(component / f32(divisor)));

/**
 * Rewrite the pack function's statements as JavaScript. The forms it uses
 * that JavaScript does not read as WGSL does are each given the helper of the
 * same meaning: a `let` bound to a `u32` or an `f32` value, the `u` literal
 * suffix, the logical right shift of a `u32`, and a `vec4<f32>` constructor
 * optionally divided by a scalar. A statement of any other form fails the
 * compile rather than running as something else.
 *
 * A `u32(...)` conversion is read only where its argument is one name or one
 * member. Arithmetic inside the conversion would run here in doubles and on a
 * GPU in 32-bit floats, so a float sum or product converted whole fails the
 * compile instead of passing as exact.
 */
function wgslPackToJs(body) {
  assert.doesNotMatch(
    body,
    /\bu32\((?![A-Za-z_][\w.]*\s*\))/u,
    "the pack function converts float arithmetic to u32: this compile reads u32() of one name or member only",
  );
  const unsignedNames = new Set();
  const isUnsigned = (expression) =>
    /\bu32\(|\b\d+u\b/u.test(expression) ||
    [...unsignedNames].some((name) =>
      new RegExp(`\\b${name}\\b`, "u").test(expression),
    );
  const expressionToJs = (expression) =>
    expression
      .replace(/\b(\d+)u\b/gu, "$1")
      .replace(/>>/gu, ">>>")
      .replace(/\bvec4<f32>\(/gu, "vec4f(")
      .replace(/\bfloor\(/gu, "Math.floor(");

  const statements = body
    .split(";")
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
  const lines = statements.map((statement) => {
    const binding = /^let\s+([A-Za-z_]\w*)\s*=\s*([\s\S]+)$/u.exec(statement);
    if (binding) {
      const [, name, expression] = binding;
      if (isUnsigned(expression)) {
        unsignedNames.add(name);
        return `const ${name} = wrapU32(${expressionToJs(expression)});`;
      }
      return `const ${name} = f32(${expressionToJs(expression)});`;
    }
    const result =
      /^return\s+(vec4<f32>\([\s\S]*\))\s*(?:\/\s*([0-9.]+))?$/u.exec(
        statement,
      );
    assert.ok(
      result,
      `the pack function uses a form not rewritten: ${statement}`,
    );
    return `return div4(${expressionToJs(result[1])}, ${result[2] ?? "1.0"});`;
  });
  const runnable = lines.join("\n");
  assert.doesNotMatch(
    runnable,
    /\b(?:let|var|select|bitcast|i32|vec[234])\b|<[a-z0-9]+>|\d+u\b/u,
    "the pack function uses a form this compile does not rewrite",
  );
  return runnable;
}

/** The bytes an `rgba8unorm` attachment stores for a written colour. */
function toUnorm8(colour) {
  return colour.map((channel) =>
    Math.round(Math.min(Math.max(channel, 0), 1) * 255),
  );
}

function compileEncoder(name) {
  const { parameters, body } = extractPackFunction(name);
  assert.equal(
    parameters.length,
    4,
    "the pack function takes the tile and the cell's three components",
  );
  // eslint-disable-next-line no-new-func
  const execute = new Function(
    ...parameters,
    "u",
    "u32",
    "wrapU32",
    "f32",
    "fract",
    "vec4f",
    "div4",
    `"use strict";\n${wgslPackToJs(body)}`,
  );
  // The emit sites hand the pack function a cell, and the function builds the
  // sample index from it. The cell of a sample index is its three digits in
  // the tile's input dimensions; each digit is a whole number a float holds.
  return (tile, sample, inputDimensions) => {
    const { x, y } = inputDimensions;
    const cell = [
      sample % x,
      Math.floor(sample / x) % y,
      Math.floor(sample / (x * y)),
    ];
    return toUnorm8(
      execute(
        f32(tile),
        ...cell.map(f32),
        { inputDimensions },
        u32,
        wrapU32,
        f32,
        fract,
        vec4f,
        div4,
      ),
    );
  };
}

// ---------------------------------------------------------------------------
// Running the Scene.pickVoxel decode
// ---------------------------------------------------------------------------

function compileDecoder() {
  const methodIndex = sceneSource.indexOf(
    "\n  pickVoxel(windowPosition, width, height) {",
  );
  assert.notEqual(methodIndex, -1, "missing Scene.pickVoxel");
  const method = extractBalancedBody(sceneSource, methodIndex, "pickVoxel");
  const start = method.indexOf("const pickId =");
  const end = method.indexOf("return VoxelCell.fromKeyframeNode(");
  assert.ok(start !== -1 && end > start, "missing the pick-id decode");
  // eslint-disable-next-line no-new-func
  const execute = new Function(
    "voxelCoordinate",
    "voxelPrimitive",
    "defined",
    `"use strict";\n${method.slice(start, end)}\nreturn { tileIndex, sampleIndex };`,
  );
  return (bytes, inputDimensions) => {
    const resolved = [];
    const decoded = execute(
      bytes,
      {
        inputDimensions,
        // Every tile resolves, so a decode that returns nothing does so on
        // the id alone and never because a tile happened to be missing.
        _getPickKeyframeNode: (tileIndex) => {
          resolved.push(tileIndex);
          return {};
        },
      },
      (value) => value !== undefined && value !== null,
    );
    if (decoded !== undefined) {
      assert.deepEqual(resolved, [decoded.tileIndex], "the tile it resolves");
    }
    return decoded;
  };
}

// ---------------------------------------------------------------------------
// Cases
// ---------------------------------------------------------------------------

/** The big-endian bytes of `tile * x * y * z + sample + 1`. */
function referenceBytes(tile, sample, { x, y, z }) {
  const id = BigInt(tile) * BigInt(x * y * z) + BigInt(sample) + 1n;
  assert.ok(id < 2n ** 32n, "the case fits 32 bits");
  return [24n, 16n, 8n, 0n].map((shift) => Number((id >> shift) & 0xffn));
}

const BIG = { x: 64, y: 64, z: 64 };
const BIG_LAST = 64 * 64 * 64 - 1;

let emitFunctionName;

test("both cell-pick emit sites write the same pack function's result", () => {
  const names = [];
  for (const [label, defines, tileArgument] of [
    ["density gate", [], "tileSlot"],
    ["density gate, log depth", ["LOG_DEPTH"], "tileSlot"],
    ["user custom shader", ["VOXEL_USER_CUSTOM_SHADER"], "winnerTileSlot"],
    [
      "user custom shader, log depth",
      ["VOXEL_USER_CUSTOM_SHADER", "LOG_DEPTH"],
      "winnerTileSlot",
    ],
  ]) {
    const emits = pickEmitSites(new Set(defines));
    assert.equal(emits.length, 1, `${label}: one emit site`);
    const call =
      /^([A-Za-z_]\w*)\((\w+), (\w+)\.x, (\w+)\.y, (\w+)\.z\)$/u.exec(emits[0]);
    assert.ok(call, `${label}: the emit is one pack call, got ${emits[0]}`);
    assert.equal(call[2], tileArgument, `${label}: the tile it packs`);
    assert.deepEqual(
      call.slice(3),
      ["cell", "cell", "cell"],
      `${label}: the cell it packs, component by component`,
    );
    names.push(call[1]);
  }
  assert.equal(new Set(names).size, 1, "one pack function for every variant");
  emitFunctionName = names[0];
});

function compileLiveEncoder() {
  const emits = pickEmitSites(new Set());
  const call = /^([A-Za-z_]\w*)\(/u.exec(emits[0] ?? "");
  assert.ok(call, "the emit site calls a pack function");
  if (emitFunctionName !== undefined) {
    assert.equal(call[1], emitFunctionName);
  }
  return compileEncoder(call[1]);
}

test("decode(encode(tile, sample)) is (tile, sample) at the edges of the layout", () => {
  const encode = compileLiveEncoder();
  const decode = compileDecoder();
  const cases = [
    // The root tile's sample 0, the samples either side of one byte and of
    // the 65,280 a base-255 pair could carry, and the tile's last sample.
    ...[0, 254, 255, 256, 65279, 65280, 65281, BIG_LAST].map((s) => [0, s]),
    // Refined tiles, at the first and the last sample.
    ...[1, 255, 256, 1000].flatMap((t) => [
      [t, 0],
      [t, BIG_LAST],
    ]),
  ];
  assert.equal(cases.length, 16);
  for (const [tile, sample] of cases) {
    const bytes = encode(tile, sample, BIG);
    const label = `tile ${tile} sample ${sample} -> [${bytes}]`;
    assert.notDeepEqual(bytes, [0, 0, 0, 0], `${label}: the cleared pixel`);
    assert.deepEqual(
      bytes,
      referenceBytes(tile, sample, BIG),
      `${label}: the big-endian bytes of tile * samplesPerTile + sample + 1`,
    );
    assert.deepEqual(
      decode(bytes, BIG),
      { tileIndex: tile, sampleIndex: sample },
      label,
    );
  }
});

test("every sample of a tile round-trips and none encodes to the cleared pixel", () => {
  const encode = compileLiveEncoder();
  const decode = compileDecoder();
  const failures = [];
  const check = (tile, sample, dims) => {
    const bytes = encode(tile, sample, dims);
    const decoded = decode(bytes, dims);
    const reference = referenceBytes(tile, sample, dims);
    if (
      bytes.every((byte) => byte === 0) ||
      bytes.some((byte, index) => byte !== reference[index]) ||
      decoded === undefined ||
      decoded.tileIndex !== tile ||
      decoded.sampleIndex !== sample
    ) {
      failures.push({ tile, sample, dims, bytes, decoded });
    }
  };
  // Every sample of a 64^3 root tile: 262,144 ids across three bytes.
  for (let sample = 0; sample <= BIG_LAST && failures.length < 5; sample++) {
    check(0, sample, BIG);
  }
  // Tiles whose input dimensions differ per axis, and the probes' own tiles,
  // over every atlas slot a depth-3 octree holds.
  for (const dims of [
    { x: 2, y: 3, z: 4 },
    { x: 4, y: 4, z: 4 },
    { x: 2, y: 2, z: 2 },
    { x: 5, y: 1, z: 7 },
  ]) {
    const samples = dims.x * dims.y * dims.z;
    for (let tile = 0; tile < 585 && failures.length < 5; tile++) {
      for (let sample = 0; sample < samples; sample++) {
        check(tile, sample, dims);
      }
    }
  }
  assert.deepEqual(failures, []);
});

test("a sample index above 2^24 round-trips: the index is built in unsigned integers, not in floats", () => {
  const encode = compileLiveEncoder();
  const decode = compileDecoder();
  // One tile of 512 x 512 x 128 samples. Its odd sample indices above
  // 16,777,216 have no 32-bit float, so an index built in floats would name
  // a neighbouring cell.
  const dims = { x: 512, y: 512, z: 128 };
  const last = 512 * 512 * 128 - 1;
  assert.notEqual(Math.fround(16777217), 16777217, "the premise of the case");
  for (const sample of [16777215, 16777216, 16777217, 25000001, last]) {
    const bytes = encode(0, sample, dims);
    const label = `sample ${sample} -> [${bytes}]`;
    assert.deepEqual(bytes, referenceBytes(0, sample, dims), label);
    assert.deepEqual(
      decode(bytes, dims),
      { tileIndex: 0, sampleIndex: sample },
      label,
    );
  }
});

test("the compile refuses an index summed in floats and converted to u32 whole", () => {
  // Valid WGSL that rounds above 2^24 on a GPU. Evaluated in doubles it would
  // pass every case above, so the compile must not accept it.
  const summedInFloats = [
    "let sampleIndex = u32(cellX + u.inputDimensions.x * (cellY + u.inputDimensions.y * cellZ))",
    "let pickId = u32(tileIndex) + sampleIndex + 1u",
    "return vec4<f32>(f32(pickId >> 24u), f32(pickId >> 16u), f32(pickId >> 8u), f32(pickId)) / 255.0",
  ].join(";\n");
  assert.throws(
    () => wgslPackToJs(summedInFloats),
    /converts float arithmetic to u32/u,
  );
  // The same statements with each component converted alone compile.
  assert.doesNotThrow(() =>
    wgslPackToJs(
      summedInFloats.replace(
        "u32(cellX + u.inputDimensions.x * (cellY + u.inputDimensions.y * cellZ))",
        "u32(cellX) + u32(u.inputDimensions.x) * (u32(cellY) + u32(u.inputDimensions.y) * u32(cellZ))",
      ),
    ),
  );
  assert.doesNotThrow(() => compileLiveEncoder());
});

test("four zero bytes decode as nothing, and the root tile's sample 0 does not encode to them", () => {
  const encode = compileLiveEncoder();
  const decode = compileDecoder();
  for (const dims of [BIG, { x: 2, y: 3, z: 4 }, { x: 1, y: 1, z: 1 }]) {
    assert.equal(decode([0, 0, 0, 0], dims), undefined);
    assert.deepEqual(encode(0, 0, dims), [0, 0, 0, 1]);
    assert.deepEqual(decode([0, 0, 0, 1], dims), {
      tileIndex: 0,
      sampleIndex: 0,
    });
  }
});

// ---------------------------------------------------------------------------
// The input dimensions the decode divides by
// ---------------------------------------------------------------------------
//
// `Scene.pickVoxel` splits the id by the primitive's `inputDimensions`. The
// functions below run the live sources that set them: `setProviderDimensions`
// and `initFromProvider` of VoxelPrimitiveHelpers.js, and the `update` method
// of VoxelPrimitive.js on the branch that hands the primitive to a feature
// renderer. The primitive is a stand-in holding the fields the constructor
// makes; the feature renderer is a recorder.

const isDefined = (value) => value !== undefined && value !== null;
const triple = (value) => [value.x, value.y, value.z];

function exportedFunction(source, name) {
  const signature = `\nexport function ${name}(`;
  const index = source.indexOf(signature);
  assert.notEqual(index, -1, `missing ${name}`);
  const close = source.indexOf(")", index);
  return {
    parameters: source
      .slice(index + signature.length, close)
      .split(",")
      .map((parameter) => parameter.trim()),
    body: extractBalancedBody(source, close, name),
  };
}

function compileSetProviderDimensions() {
  const { parameters, body } = exportedFunction(
    helpersSource,
    "setProviderDimensions",
  );
  // eslint-disable-next-line no-new-func
  const run = new Function(
    "Cartesian3",
    "VoxelMetadataOrder",
    ...parameters,
    `"use strict";\n${body}`,
  );
  return (primitive, provider) =>
    run(Cartesian3, VoxelMetadataOrder, primitive, provider);
}

/** The WebGL path: the live `initFromProvider`, its traversal stubbed out. */
function compileInitFromProvider() {
  const { parameters, body } = exportedFunction(
    helpersSource,
    "initFromProvider",
  );
  // eslint-disable-next-line no-new-func
  const run = new Function(
    "Cartesian3",
    "Color",
    "clone",
    "defined",
    "VoxelTraversal",
    "setTraversalUniforms",
    "setProviderDimensions",
    ...parameters,
    `"use strict";\n${body}`,
  );
  const setProviderDimensions = compileSetProviderDimensions();
  class VoxelTraversal {
    constructor() {
      this.textureMemoryByteLength = 0;
    }
  }
  return (primitive, provider) =>
    run(
      Cartesian3,
      { clone: (color) => color },
      (value) => ({ ...value }),
      isDefined,
      VoxelTraversal,
      () => {},
      setProviderDimensions,
      primitive,
      provider,
      { createPickId: () => ({ color: {} }) },
    );
}

/**
 * The feature-renderer path: the live `VoxelPrimitive.update` with a renderer
 * that is ready. Returns the input dimensions the renderer saw on the
 * primitive each time it was handed it.
 */
function compileFeatureRendererUpdate() {
  const index = primitiveSource.indexOf("\n  update(frameState) {");
  assert.notEqual(index, -1, "missing VoxelPrimitive.update");
  const body = extractBalancedBody(primitiveSource, index, "update");
  // eslint-disable-next-line no-new-func
  const run = new Function(
    "defined",
    "resolveFeatureRendererReadiness",
    "FeatureRendererKey",
    "setProviderDimensions",
    "frameState",
    `"use strict";\n${body}`,
  );
  const setProviderDimensions = compileSetProviderDimensions();
  return (primitive) => {
    const seenByRenderer = [];
    const renderer = {
      update: (owner) => seenByRenderer.push(triple(owner.inputDimensions)),
      isReady: () => false,
    };
    run.call(
      primitive,
      isDefined,
      () => ({ kind: "ready", renderer }),
      { VOXEL_PRIMITIVE: 0 },
      setProviderDimensions,
      { passes: {}, context: {}, afterRender: [] },
    );
    return seenByRenderer;
  };
}

/**
 * The sample convention the WebGPU data upload builds from a provider. The
 * renderer packs its `inputDimensions` into the uniform the pick fragment
 * multiplies by, so it has to be what the decode divides by.
 */
function compileUploadConvention() {
  const start = uploadSource.indexOf("const dims = provider.dimensions;");
  const end = uploadSource.indexOf(
    "const voxelCount = width * height * depth;",
  );
  assert.ok(start !== -1 && end > start, "missing the upload convention");
  const statements = stripComments(uploadSource.slice(start, end)).replace(
    ": VoxelSampleConvention | null",
    "",
  );
  // eslint-disable-next-line no-new-func
  const run = new Function(
    "provider",
    "VoxelShapeType",
    "VoxelMetadataOrder",
    `"use strict";\n${statements}\nreturn convention;`,
  );
  return (provider) => run(provider, SHAPES, VoxelMetadataOrder);
}

const SHAPES = { BOX: "BOX", ELLIPSOID: "ELLIPSOID", CYLINDER: "CYLINDER" };

/** The provider-derived fields as the VoxelPrimitive constructor leaves them. */
function constructedPrimitive(provider) {
  return {
    _provider: provider,
    _dimensions: new Cartesian3(),
    _inputDimensions: new Cartesian3(),
    _paddingBefore: new Cartesian3(),
    _paddingAfter: new Cartesian3(),
    _uniforms: {
      dimensions: new Cartesian3(),
      inputDimensions: new Cartesian3(),
      paddingBefore: new Cartesian3(),
      paddingAfter: new Cartesian3(),
    },
    _uniformMap: {},
    _shape: { shaderDefines: {}, shaderUniforms: {} },
    statistics: {},
    _ready: false,
    get inputDimensions() {
      return this._inputDimensions;
    },
  };
}

const providerFields = (primitive) => ({
  dimensions: triple(primitive._dimensions),
  paddingBefore: triple(primitive._paddingBefore),
  paddingAfter: triple(primitive._paddingAfter),
  inputDimensions: triple(primitive.inputDimensions),
});

// Each expectation is written out by hand: dimensions + paddingBefore +
// paddingAfter, with y and z exchanged for Y-up metadata. All six padding
// terms are non-zero and the three sums differ, so a computation that loses
// one term, or exchanges the wrong pair, gives another triple. The one-cell
// case is the smallest tile there is: a computation that cannot return 1 on
// an axis fails it. Every number is whole, as a provider's are; what the two
// computations do with a fraction is not compared here.
const PADDED = {
  dimensions: new Cartesian3(8, 6, 4),
  paddingBefore: new Cartesian3(1, 2, 3),
  paddingAfter: new Cartesian3(5, 7, 11),
};
const PROVIDER_CASES = [
  {
    label: "Z-up, one cell",
    provider: {
      dimensions: new Cartesian3(1, 1, 1),
      metadataOrder: VoxelMetadataOrder.Z_UP,
    },
    expected: {
      dimensions: [1, 1, 1],
      paddingBefore: [0, 0, 0],
      paddingAfter: [0, 0, 0],
      inputDimensions: [1, 1, 1],
    },
  },
  {
    label: "Z-up, no padding",
    provider: {
      dimensions: new Cartesian3(2, 3, 4),
      metadataOrder: VoxelMetadataOrder.Z_UP,
    },
    expected: {
      dimensions: [2, 3, 4],
      paddingBefore: [0, 0, 0],
      paddingAfter: [0, 0, 0],
      inputDimensions: [2, 3, 4],
    },
  },
  {
    label: "Y-up, no padding",
    provider: {
      dimensions: new Cartesian3(2, 3, 4),
      metadataOrder: VoxelMetadataOrder.Y_UP,
    },
    expected: {
      dimensions: [2, 3, 4],
      paddingBefore: [0, 0, 0],
      paddingAfter: [0, 0, 0],
      inputDimensions: [2, 4, 3],
    },
  },
  {
    label: "Z-up, padded",
    provider: { ...PADDED, metadataOrder: VoxelMetadataOrder.Z_UP },
    expected: {
      dimensions: [8, 6, 4],
      paddingBefore: [1, 2, 3],
      paddingAfter: [5, 7, 11],
      inputDimensions: [14, 15, 18],
    },
  },
  {
    label: "Y-up, padded",
    provider: { ...PADDED, metadataOrder: VoxelMetadataOrder.Y_UP },
    expected: {
      dimensions: [8, 6, 4],
      paddingBefore: [1, 2, 3],
      paddingAfter: [5, 7, 11],
      inputDimensions: [14, 18, 15],
    },
  },
];

test("initFromProvider gives the primitive the provider's padded dimensions in metadata order", () => {
  const initFromProvider = compileInitFromProvider();
  for (const { label, provider, expected } of PROVIDER_CASES) {
    const primitive = constructedPrimitive(provider);
    initFromProvider(primitive, provider);
    assert.deepEqual(providerFields(primitive), expected, label);
    assert.deepEqual(
      triple(primitive._uniforms.inputDimensions),
      expected.inputDimensions,
      `${label}: the uniform`,
    );
  }
});

test("one update on the feature-renderer path sets the same dimensions before the renderer runs", () => {
  const initFromProvider = compileInitFromProvider();
  const update = compileFeatureRendererUpdate();
  for (const { label, provider, expected } of PROVIDER_CASES) {
    const reference = constructedPrimitive(provider);
    initFromProvider(reference, provider);

    const primitive = constructedPrimitive(provider);
    assert.deepEqual(triple(primitive.inputDimensions), [0, 0, 0]);
    const seenByRenderer = update(primitive);
    assert.deepEqual(
      seenByRenderer,
      [expected.inputDimensions],
      `${label}: what the renderer sees when it is handed the primitive`,
    );
    assert.deepEqual(providerFields(primitive), expected, label);
    assert.deepEqual(
      providerFields(primitive),
      providerFields(reference),
      `${label}: the same fields as the WebGL init`,
    );
  }
});

test("after that update the live decode resolves a filled target to a finite tile and sample", () => {
  const update = compileFeatureRendererUpdate();
  const decode = compileDecoder();
  for (const { label, provider, expected } of PROVIDER_CASES) {
    const [x, y, z] = expected.inputDimensions;
    const last = x * y * z - 1;
    const primitive = constructedPrimitive(provider);

    // Before any update the divisor is zero and no tile can be resolved.
    const cold = decode(
      referenceBytes(3, last, { x, y, z }),
      primitive.inputDimensions,
    );
    assert.equal(Number.isFinite(cold.tileIndex), false, `${label}: cold`);

    update(primitive);
    for (const [tile, sample] of [
      [0, 0],
      [0, last],
      [3, last],
      [584, 0],
    ]) {
      const decoded = decode(
        referenceBytes(tile, sample, { x, y, z }),
        primitive.inputDimensions,
      );
      assert.deepEqual(
        decoded,
        { tileIndex: tile, sampleIndex: sample },
        `${label}: tile ${tile} sample ${sample}`,
      );
    }
  }
});

test("the uploaded sample convention the renderer packs holds the same input dimensions", () => {
  const update = compileFeatureRendererUpdate();
  const uploadConvention = compileUploadConvention();
  for (const { label, provider, expected } of PROVIDER_CASES) {
    const primitive = constructedPrimitive(provider);
    update(primitive);
    for (const shape of Object.values(SHAPES)) {
      const convention = uploadConvention({ ...provider, shape });
      assert.deepEqual(
        triple(convention.inputDimensions),
        triple(primitive.inputDimensions),
        `${label}, ${shape}`,
      );
      assert.deepEqual(
        triple(convention.inputDimensions),
        expected.inputDimensions,
        `${label}, ${shape}: by hand`,
      );
    }
  }
});
