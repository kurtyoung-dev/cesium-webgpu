// @purpose Execute actual compiled cloud-view integration against a recorded detailed-march boundary.
// @status ACTIVE
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";
import { createHash } from "node:crypto";
import { transformSync } from "esbuild";

export const VIEW =
  "packages/engine/Source/Shaders/WebGPU/Environment/CloudViewIntegration.wgsl";
const DEFINES = "packages/engine/Source/Renderer/WebGPU/WebGPUShaderDefines.ts";
const INCLUDE_CHUNKS =
  "packages/engine/Source/Renderer/WebGPU/WebGPUWgslIncludeChunks.ts";
const BEACH_CHUNKS =
  "packages/engine/Source/Renderer/WebGPU/WebGPUWgslBeachSurfChunks.ts";
const OCEAN_CHUNKS =
  "packages/engine/Source/Renderer/WebGPU/WebGPUWgslOceanChunks.ts";
const PREPROCESSOR =
  "packages/engine/Source/Renderer/WebGPU/WebGPUShaderPreprocessor.ts";
const CLOUD =
  "packages/engine/Source/Shaders/WebGPU/Environment/ProceduralClouds.wgsl";
const MINI = "Tools/visual-regression/lib/wgsl-mini-eval.mjs";
const RUNTIME =
  "Tools/visual-regression/cloud-spatial-proxy-consumer-wgsl-eval.mjs";
export const hash = (text) => createHash("sha256").update(text).digest("hex");

function findRoot() {
  let root = path.dirname(fileURLToPath(import.meta.url));
  while (!fs.existsSync(path.join(root, "packages/engine/Source"))) {
    const parent = path.dirname(root);
    assert.notEqual(parent, root, "test checkout has engine Source");
    root = parent;
  }
  return root;
}

export function sourceReader({ repoRoot, overrides } = {}) {
  const root = path.resolve(
    repoRoot ?? process.env.CLOUD_SINGLE_DECK_REPO_ROOT ?? findRoot(),
  );
  assert(fs.statSync(path.join(root, "packages/engine/Source")).isDirectory());
  if (overrides === undefined) {
    const file = process.env.CLOUD_SINGLE_DECK_OVERRIDES;
    overrides = file
      ? JSON.parse(fs.readFileSync(path.resolve(root, file), "utf8"))
      : {};
  }
  assert(
    overrides && typeof overrides === "object" && !Array.isArray(overrides),
    "source overrides are a path map",
  );
  for (const [name, file] of Object.entries(overrides)) {
    assert(
      name && typeof file === "string" && file.length > 0,
      "each override names an explicit source file",
    );
  }
  const dependencies = new Map();
  const read = (relative) => {
    const target = Object.hasOwn(overrides, relative)
      ? path.resolve(root, overrides[relative])
      : path.resolve(root, relative);
    const bytes = fs.readFileSync(target);
    dependencies.set(relative, {
      path: relative,
      target,
      bytes: bytes.length,
      sha256: hash(bytes),
    });
    return bytes.toString("utf8").replace(/\r\n/g, "\n");
  };
  return { root, read, dependencies };
}

function executeTs(source, filename, require) {
  const module = { exports: {} };
  const code = transformSync(source, {
    loader: "ts",
    format: "cjs",
    target: "es2022",
  }).code;
  runInNewContext(
    code,
    { module, exports: module.exports, require },
    { filename, timeout: 2000 },
  );
  return module.exports;
}

export function stripOneSingleDeckBlock(
  lines,
  directive,
  requirePresent = true,
) {
  const starts = lines.flatMap((line, index) =>
    line.trim() === directive ? [index] : [],
  );
  if (!requirePresent && starts.length === 0) {
    return lines;
  }
  assert.equal(
    starts.length,
    1,
    "one explicit single-deck specialization block",
  );
  const start = starts[0];
  let depth = 1,
    otherwise = -1,
    end = -1;
  for (let index = start + 1; index < lines.length; index++) {
    const line = lines[index].trim();
    if (/^\/\/>>ifdef [A-Z_][A-Z0-9_]*$/.test(line)) depth++;
    else if (line === "//>>else" && depth === 1) {
      assert.equal(otherwise, -1, "one specialization fallback");
      otherwise = index;
    } else if (line === "//>>endif") {
      depth--;
      if (depth === 0) {
        end = index;
        break;
      }
    }
  }
  assert(
    otherwise > start && end > otherwise,
    "balanced specialization with preserved generic fallback",
  );
  return [
    ...lines.slice(0, start),
    ...lines.slice(otherwise + 1, end),
    ...lines.slice(end + 1),
  ];
}

export function undoSingleDeckSpecialization(source) {
  assert.equal(typeof source, "string", "historical shader source is text");
  let lines = source.replace(/\r\n/g, "\n").split("\n");
  lines = stripOneSingleDeckBlock(
    lines,
    "//>>ifdef CLOUD_SINGLE_DECK_PREVIEW",
    true,
  );
  lines = stripOneSingleDeckBlock(
    lines,
    "//>>ifdef CLOUD_SINGLE_DECK_FULL",
    false,
  );
  // The opt-in linear-HDR tone map keeps the historical tone map as its
  // fallback, so undoing it is the same narrow strip.
  lines = stripOneSingleDeckBlock(lines, "//>>ifdef CLOUD_LINEAR_HDR", false);
  const historical = lines.join("\n");
  const pin = JSON.parse(
    fs.readFileSync(
      new URL(
        "./fixtures/cloud-single-deck-preview-off-hashes.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  assert.equal(
    hash(historical),
    pin.rawLfSha256,
    "reconstructed historical shader matches independent raw LF pin",
  );
  return historical;
}

export async function loadSubject(options = {}) {
  const reader = sourceReader(options);
  const rejectImport = (name) => {
    throw new Error("unexpected shader test dependency " + name);
  };
  const registry = executeTs(reader.read(DEFINES), DEFINES, rejectImport);
  const includeChunks = executeTs(
    reader.read(INCLUDE_CHUNKS),
    INCLUDE_CHUNKS,
    (name) => {
      // Execute the two import-free registry companions with the same reader.
      if (name === "./WebGPUWgslBeachSurfChunks.js") {
        return executeTs(reader.read(BEACH_CHUNKS), BEACH_CHUNKS, rejectImport);
      }
      if (name === "./WebGPUWgslOceanChunks.js") {
        return executeTs(reader.read(OCEAN_CHUNKS), OCEAN_CHUNKS, rejectImport);
      }
      return rejectImport(name);
    },
  );
  const preprocessor = executeTs(
    reader.read(PREPROCESSOR),
    PREPROCESSOR,
    (name) => {
      if (name === "./WebGPUShaderDefines.js") return registry;
      if (name === "./WebGPUWgslIncludeChunks.js") return includeChunks;
      return rejectImport(name);
    },
  );
  const shiftDeclaration = reader
    .read(CLOUD)
    .match(/^const QF_OCTAVES_SHIFT:\s*u32\s*=\s*(\d+)u\s*;/m);
  assert(
    shiftDeclaration,
    "actual octave-shift declaration is a finite integer",
  );
  reader.read(MINI);
  let evaluator = reader.read(RUNTIME);
  const change = (from, to) => {
    assert.equal(
      evaluator.split(from).length,
      2,
      "one shared evaluator extension anchor",
    );
    evaluator = evaluator.replace(from, to);
  };
  change(
    'new URL("./lib/wgsl-mini-eval.mjs", import.meta.url)',
    "new URL(" +
      JSON.stringify(pathToFileURL(path.join(reader.root, MINI)).href) +
      ")",
  );
  change(
    "function binary(a, operator, b) {",
    "function binary(a, operator, b, round) {",
  );
  change(
    'return expression(mini.tokenize("a " + operator + " b"), { a, b });',
    'return expression(mini.tokenize("a " + operator + " b"), { a, b, __round: round });',
  );
  change(
    "compound ? binary(target.get(), tokens[assign - 1].text, value) : value,",
    "compound ? binary(target.get(), tokens[assign - 1].text, value, globals.__round) : value,",
  );
  const runtime = await import(
    "data:text/javascript;base64," + Buffer.from(evaluator).toString("base64")
  );
  const mini = await import(pathToFileURL(path.join(reader.root, MINI)).href);
  reader.read("Tools/visual-regression/lib/wgsl-function-body.mjs");
  const mutations = await import(
    pathToFileURL(
      path.join(
        reader.root,
        "Tools/visual-regression/lib/wgsl-function-body.mjs",
      ),
    ).href
  );
  const shader = reader.read(VIEW);
  const H = registry.ShaderDefineHi,
    E = registry.ShaderDefineExt;
  assert(
    Number.isSafeInteger(E.CLOUD_SINGLE_DECK_PREVIEW) &&
      E.CLOUD_SINGLE_DECK_PREVIEW > 0,
    "actual registry supplies single-deck specialization",
  );
  const hi =
    H.CLOUD_NOISE_BAKED_ONLY |
    H.CLOUD_MORPHOLOGY_BASE_ONLY |
    H.CLOUD_LIGHTING_PREVIEW;
  const off = preprocessor.preprocess(shader, 0, hi, 0);
  const on = preprocessor.preprocess(
    shader,
    0,
    hi,
    E.CLOUD_SINGLE_DECK_PREVIEW,
  );
  return {
    ...reader,
    registry,
    preprocess: preprocessor.preprocess,
    shader,
    off,
    on,
    hi,
    runtime,
    mini,
    replaceFunctionBody: mutations.replaceFunctionBody,
    octaveShift: Number(shiftDeclaration[1]),
  };
}

export function caseFor(
  subject,
  {
    alpha = 0.37,
    phase = 0.125,
    octaves = 3,
    depth = 0.63,
    bottom = 1700.5,
    top = 4900.25,
    rayOrigin = [1.25, -2.5, 3.75],
    rayDir = [0.125, -0.25, 0.5],
    centerHigh = [6378136, -4194304, 2097152],
    centerLow = [0.25, -0.5, 0.125],
    hazed = [3.125, 0.45, 1.75],
  } = {},
) {
  const f = Math.fround,
    vector = (values) => subject.runtime.vec(...values.map(f));
  const cloud = {
    cloudLayerBottom: f(bottom),
    cloudLayerTop: f(top),
    qualityFlags: (octaves << subject.octaveShift) | 1 | (1 << 12),
  };
  const args = [
    vector(rayOrigin),
    vector(rayDir),
    f(depth),
    vector(centerHigh),
    vector(centerLow),
    f(phase),
  ];
  return {
    cloud,
    args,
    deck: { alpha: f(alpha), hazed: vector(hazed) },
    octaves,
  };
}

// This interpreter passes objects by identity. Accept just the one local
// address pattern used by the compiled view shader, including mutated inputs.
function viewFunctions(subject, compiled, globals) {
  const signature =
    /fn compositeCloudDeck\(\s*result: ptr<function, CloudViewResult>,/g;
  const calls = /compositeCloudDeck\(\s*&result,/g;
  assert.equal(compiled.match(signature)?.length, 1);
  const count = compiled.match(/\bcompositeCloudDeck\(/g).length - 1;
  assert.ok(count > 0);
  assert.equal(compiled.match(calls)?.length, count);
  const source = compiled
    .replace(signature, "fn compositeCloudDeck(result: CloudViewResult,")
    .replace(calls, "compositeCloudDeck(result,")
    .replace(/fn compositeCloudDeck\([\s\S]*?\n\}/, (body) =>
      body.replaceAll("(*result).", "result."),
    );
  return subject.runtime.runtime(source, globals, [
    "compositeCloudDeck",
    "integrateCloudView",
  ]);
}

export function evaluateIntegration(subject, compiled, sample) {
  const calls = [],
    queries = [];
  const g = {
    __round: Math.fround,
    cloud: { ...sample.cloud },
    QF_OCTAVES_SHIFT: subject.octaveShift,
    __zero: (type) => {
      assert.equal(
        type,
        "CloudViewResult",
        "only the actual result struct requires zero initialization",
      );
      return { radiance: subject.runtime.vec(0, 0, 0), alpha: 0 };
    },
    __functions: {
      multiDeckEnabled: () => {
        queries.push("multiDeckEnabled");
        return false;
      },
      marchDeck: (...args) => {
        calls.push(args);
        return sample.deck;
      },
    },
  };
  const functions = viewFunctions(subject, compiled, g);
  return {
    result: functions.integrateCloudView(...sample.args),
    calls,
    queries,
  };
}

export function expectedMarchArgs(sample) {
  const [origin, direction, depth, high, low, phase] = sample.args;
  return [
    origin,
    direction,
    depth,
    sample.cloud.cloudLayerBottom,
    sample.cloud.cloudLayerTop,
    sample.octaves,
    high,
    low,
    phase,
  ];
}

export function prepareMutation(subject, rewrite) {
  const mutated = rewrite(subject.on);
  assert.notEqual(
    mutated,
    subject.on,
    "executed mutant changes actual compiled source",
  );
  viewFunctions(subject, mutated, {
    __round: Math.fround,
    __functions: {},
    __zero: () => ({}),
  });
  return mutated;
}
