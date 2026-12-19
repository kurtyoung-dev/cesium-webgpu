import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import * as esbuild from "esbuild";
import { enableEngineTsResolution } from "../../../../../Tools/visual-regression/lib/engine-ts-resolver.mjs";
import {
  evaluate,
  parseExpression,
  stripComments,
  tokenize,
} from "../../../../../Tools/visual-regression/lib/wgsl-mini-eval.mjs";

enableEngineTsResolution();

// Which feature a quantized feature ID selects on WebGPU. A feature ID that
// Draco quantized decodes to within half a step of its integer, on either
// side; WebGL rounds it with `czm_round` (FeatureIdPipelineStage.js) and so
// selects feature k for every decoded value near k. These tests decode IDs
// through the model path's own CPU conversion (`ensureFloat32`), then run the
// shipped WGSL that turns the varying into an index (the vertex write of
// `featureId0` and every fragment-stage conversion of it) through the
// repository's WGSL evaluator, with every value on the nearest f32. They
// assert the selected feature, not the shader's text. What only a GPU can
// show (the flat interpolation and the batch-texture fetch) is the Edge leg's.

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../../../../");
const engineSrc = path.join(root, "packages/engine/Source");

// For inertness runs only: CESIUM_SPEC_SOURCE_OVERRIDES is a JSON map from a
// path under packages/engine/Source to a file that stands in for it, so a
// mutant copy kept in lane temp replaces the shipped file without touching it.
const sourceOverrides = JSON.parse(
  process.env.CESIUM_SPEC_SOURCE_OVERRIDES ?? "{}",
);
const engineRelative = (file) =>
  path.relative(engineSrc, file).split(path.sep).join("/");
const readEngineSource = (rel) =>
  fs.readFileSync(sourceOverrides[rel] ?? path.join(engineSrc, rel), "utf8");

const sourceOverridePlugin = {
  name: "feature-id-source-override",
  setup(build) {
    build.onLoad({ filter: /\.(ts|js)$/ }, (args) => {
      const stand = sourceOverrides[engineRelative(args.path)];
      if (stand === undefined) {
        return undefined;
      }
      return {
        contents: fs.readFileSync(stand, "utf8"),
        loader: args.path.endsWith(".ts") ? "ts" : "js",
        resolveDir: path.dirname(args.path),
      };
    });
  },
};

const tsResolvePlugin = {
  name: "cesium-ts-ext-feature-id",
  setup(build) {
    build.onResolve({ filter: /^\.\.?\/.*\.js$/ }, (args) => {
      const candidateJs = path.resolve(args.resolveDir, args.path);
      if (!fs.existsSync(candidateJs)) {
        const candidateTs = `${candidateJs.slice(0, -3)}.ts`;
        if (fs.existsSync(candidateTs)) {
          return { path: candidateTs };
        }
      }
      return undefined;
    });
  },
};

// Generated shader modules exist only after a build; these tests draw nothing,
// so a missing one is replaced by an empty source and the tests stay build-free.
const generatedShaderStubPlugin = {
  name: "feature-id-generated-shader-stub",
  setup(build) {
    build.onResolve({ filter: /Shaders\/.*\.js$/ }, (args) => {
      const resolved = path.resolve(args.resolveDir, args.path);
      if (fs.existsSync(resolved)) {
        return undefined;
      }
      return { path: resolved, namespace: "feature-id-shader-stub" };
    });
    build.onLoad({ filter: /.*/, namespace: "feature-id-shader-stub" }, () => ({
      contents: 'export default "";',
      loader: "js",
    }));
  },
};

async function importBundledTs(relPath) {
  const result = await esbuild.build({
    entryPoints: [path.join(engineSrc, relPath)],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    plugins: [generatedShaderStubPlugin, tsResolvePlugin, sourceOverridePlugin],
  });
  const encoded = Buffer.from(result.outputFiles[0].text).toString("base64");
  return import(`data:text/javascript;base64,${encoded}`);
}

const importEngine = (rel) =>
  import(pathToFileURL(path.join(engineSrc, rel)).href);

const { ensureFloat32 } = await importEngine(
  "Scene/Model/ModelAttributeConversion.js",
);
const { preprocess } = await importEngine(
  "Renderer/WebGPU/WebGPUShaderPreprocessor.ts",
);
const { ShaderDefine } = await importEngine(
  "Renderer/WebGPU/WebGPUShaderDefines.ts",
);
const { updateWebGPUModelPointCloudPrimitive } = await importBundledTs(
  "Renderer/WebGPU/WebGPUModelPointCloudBridge.ts",
);
const { buildPointCloudPickColorData } = await importBundledTs(
  "Renderer/WebGPU/WebGPUPointCloudPickAndStyle.ts",
);

// Draco's quantizer, `floor(value * maxQuantized / range + 0.5)` over a
// minimum of 0, and the scalar quantization the glTF loader records for it
// (GltfVertexBufferLoader.js, getQuantizationInformation): the offset is the
// minimum and the step is `range * (1 / maxQuantized)`.
function dracoQuantizedFeatureIds(range, bits) {
  const maxQuantized = (1 << bits) - 1;
  const quantized = new Uint16Array(range + 1);
  for (let id = 0; id <= range; id++) {
    quantized[id] = Math.floor((id * maxQuantized) / range + 0.5);
  }
  return {
    quantized,
    quantization: {
      quantizedVolumeOffset: 0,
      quantizedVolumeStepSize: range * (1.0 / maxQuantized),
    },
  };
}

function decodeFeatureIds(range, bits) {
  const { quantized, quantization } = dracoQuantizedFeatureIds(range, bits);
  return ensureFloat32(quantized, { quantization }, 1);
}

// ---- The shipped WGSL, as the model pipeline compiles it with a feature ID
// attribute: the vertex write of the varying and every fragment-stage
// conversion of it to a feature index.

const modelWgsl = stripComments(
  preprocess(
    readEngineSource("Shaders/WebGPU/Model/ModelPBRComplete.wgsl"),
    ShaderDefine.MODEL_HAS_FEATURE_ID_0,
  ),
);
const metadataStage = readEngineSource(
  "Scene/Model/MetadataWGSLPipelineStage.js",
);

function expressionsOf(text, pattern) {
  const found = [...text.matchAll(pattern)].map((m) => m[1].trim());
  return found.map((source) => ({
    source,
    node: parseExpression(tokenize(source), 0).node,
  }));
}

const vertexWrites = expressionsOf(
  modelWgsl,
  /output\.featureId0\s*=\s*([^;]+);/g,
);
const batchIdAssignments = expressionsOf(
  modelWgsl,
  /currentFeatureId\s*=\s*([^;]*input\.featureId0[^;]*);/g,
);
const batchColorIndices = expressionsOf(
  modelWgsl,
  /lookupBatchColor\(([^;]*currentFeatureId[^;]*)\);/g,
);
const pickIndices = expressionsOf(
  modelWgsl,
  /fidInt\s*=\s*([^;]*input\.featureId0[^;]*);/g,
);
const tableIndices = expressionsOf(
  metadataStage,
  /let metadataTableCol = ([^;]*metadataFeatureId[^;]*);/g,
);

// The same shader compiled for an instanced primitive without a feature ID
// attribute: the varying is written from the instance's feature ID, which a
// float instance accessor copies into the instance buffer as it is.
const instancedWgsl = stripComments(
  preprocess(readEngineSource("Shaders/WebGPU/Model/ModelPBRComplete.wgsl"), 0),
);
const instancedWrites = expressionsOf(
  instancedWgsl,
  /output\.featureId0\s*=\s*([^;]+);/g,
);

const f32 = { __round: Math.fround };

// The feature index each fragment-stage reader computes for one attribute
// value, or, with `instanced`, for one instance feature ID.
function selectedFeatures(attributeValue, instanced = false) {
  const writes = instanced ? instancedWrites : vertexWrites;
  assert.equal(writes.length, 1, "one vertex write of featureId0");
  const value = Math.fround(attributeValue);
  const varying = evaluate(writes[0].node, {
    ...f32,
    input: { featureId0: value },
    instanceFeatureId0: value,
  });
  const fragmentInput = { featureId0: varying };
  const selected = {};
  for (const assignment of batchIdAssignments) {
    const currentFeatureId = evaluate(assignment.node, {
      ...f32,
      input: fragmentInput,
    });
    for (const index of batchColorIndices) {
      selected[`batch colour and show: ${index.source}`] = evaluate(
        index.node,
        { ...f32, currentFeatureId },
      );
    }
  }
  for (const index of pickIndices) {
    selected[`pick: ${index.source}`] = evaluate(index.node, {
      ...f32,
      input: fragmentInput,
    });
  }
  for (const index of tableIndices) {
    selected[`property table: ${index.source}`] = evaluate(index.node, {
      ...f32,
      metadataFeatureId: varying,
    });
  }
  return selected;
}

function assertSelects(attributeValue, expected, label, instanced = false) {
  for (const [reader, index] of Object.entries(
    selectedFeatures(attributeValue, instanced),
  )) {
    assert.equal(
      index,
      expected,
      `${label}: attribute ${attributeValue} selects feature ${index} in ${reader}, not ${expected}`,
    );
  }
}

// Exact counts, so a new reader of the varying shows up here and is added to
// the cases below.
test("the shader's feature ID readers are all found", () => {
  assert.equal(vertexWrites.length, 1);
  assert.equal(instancedWrites.length, 1, "the instanced write");
  assert.equal(batchIdAssignments.length, 1, "the batch-styling read");
  assert.equal(batchColorIndices.length, 2, "the batch colour lookups");
  assert.equal(pickIndices.length, 3, "the pick conversions");
  assert.equal(tableIndices.length, 1, "the property-table conversion");
});

test("a non-integer instance feature ID selects the feature WebGL's czm_round selects", () => {
  // WebGL: int(czm_round(a_instanceFeatureId_0)), czm_round(x) = floor(x + 0.5).
  for (const value of [2.999755859375, 0.75, 4.25, 6.6, 1023.9, 7.0001]) {
    const webgl = Math.floor(Math.fround(Math.fround(value) + 0.5));
    assertSelects(value, webgl, "instance feature ID", true);
  }
  for (const id of [0, 1, 5, 65535, 8388609]) {
    assertSelects(id, id, "integer instance feature ID", true);
  }
});

test("a Draco-quantized feature ID decoded just below its integer selects that feature (range 4, ID 3)", () => {
  const decoded = decodeFeatureIds(4, 12);
  assert.equal(decoded[3], 2.999755859375, "the fixture decodes below 3");
  assertSelects(decoded[3], 3, "range 4, ID 3");
});

test("every ID of every 12-bit Draco range up to 300 selects its own feature on WebGPU", () => {
  let checked = 0;
  let belowInteger = 0;
  for (let range = 1; range <= 300; range++) {
    const decoded = decodeFeatureIds(range, 12);
    for (let id = 0; id <= range; id++) {
      if (decoded[id] < id) {
        belowInteger++;
      }
      assertSelects(decoded[id], id, `12 bits, range ${range}, ID ${id}`);
      checked++;
    }
  }
  assert.equal(checked, 45450);
  // The sweep reaches the values that matter: decodes on both sides.
  assert.ok(belowInteger > 10000, `${belowInteger} decodes below their ID`);
});

test("whole 16-bit ranges and a 12-bit range at a step of 1 select their features", () => {
  for (const [range, bits] of [
    [1000, 16],
    [40000, 16],
    [4095, 12],
  ]) {
    const decoded = decodeFeatureIds(range, bits);
    for (let id = 0; id <= range; id++) {
      assertSelects(decoded[id], id, `${bits} bits, range ${range}, ID ${id}`);
    }
  }
});

test("feature IDs that are already integers select the same features as before", () => {
  for (const id of [0, 1, 2, 3, 255, 4095, 65535, 8388609, 16777215]) {
    assertSelects(id, id, "integer ID");
  }
});

// ---- The point-cloud bridge, which hands the same attribute to the point
// cloud's CPU pick and style path as its batch IDs.

function bridgeFrame() {
  return {
    model: { pointCloudShading: { attenuation: true } },
    frameState: { pixelRatio: 1, context: {}, commandList: [] },
    context: {},
    cache: {},
    pipelineWarmupOnly: true,
    commandList: [],
  };
}

function bridgeBatchIds(featureIdAttribute, pointCount) {
  const frame = bridgeFrame();
  const attributes = [
    {
      semantic: "POSITION",
      componentsPerAttribute: 3,
      typedArray: Float32Array.from(Array(pointCount * 3).keys()),
    },
  ];
  if (featureIdAttribute !== undefined) {
    attributes.push(featureIdAttribute);
  }
  const runtimePrimitive = {
    primitive: { primitiveType: 0, attributes, morphTargets: [] },
  };
  const node = {
    nodeIdx: 0,
    nodeModelMatrix: new Float64Array([
      1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
    ]),
  };
  try {
    updateWebGPUModelPointCloudPrimitive(frame, node, 0, runtimePrimitive);
  } catch {
    // The draw after the hand-off needs a GPU device; Node has none. The
    // hand-off itself has run by then.
  }
  const record = frame.cache._pointCloudBridgeAdapters?.["0_0"];
  assert.ok(record, "the bridge made its point-cloud adapter");
  return record.adapter._parsedContent.batchIds;
}

function pickedFeatures(batchIds, featureCount) {
  // One pick colour per feature; red carries the feature's index.
  const pickIds = [...Array(featureCount).keys()].map((index) => ({
    color: { red: index, green: 0, blue: 0, alpha: 1 },
  }));
  const pointCount = batchIds.length;
  const colors = buildPointCloudPickColorData(
    {},
    { _batchTable: { _pickIds: pickIds } },
    { batchIds },
    pointCount,
  );
  const picked = [];
  for (let i = 0; i < pointCount; i++) {
    picked.push(colors[i * 4 + 3] === 1 ? colors[i * 4] : -1);
  }
  return picked;
}

test("the point-cloud bridge hands quantized feature IDs on as the features they select", () => {
  const range = 11;
  const { quantized, quantization } = dracoQuantizedFeatureIds(range, 12);
  const batchIds = bridgeBatchIds(
    {
      semantic: "_FEATURE_ID",
      setIndex: 0,
      componentsPerAttribute: 1,
      typedArray: quantized,
      quantization,
    },
    range + 1,
  );
  const expected = [...Array(range + 1).keys()];
  assert.deepEqual(pickedFeatures(batchIds, range + 1), expected);
});

test("the point-cloud bridge passes integer feature IDs on unchanged", () => {
  const ids = new Float32Array([0, 1, 2, 3, 2, 1]);
  const batchIds = bridgeBatchIds(
    {
      semantic: "_FEATURE_ID",
      setIndex: 0,
      componentsPerAttribute: 1,
      typedArray: ids,
    },
    ids.length,
  );
  assert.equal(batchIds, ids, "the same array, not a copy");
  assert.deepEqual(pickedFeatures(batchIds, 4), [0, 1, 2, 3, 2, 1]);
});

test("the point-cloud bridge hands on no batch IDs for a point cloud without feature IDs", () => {
  assert.equal(bridgeBatchIds(undefined, 6), undefined);
});
