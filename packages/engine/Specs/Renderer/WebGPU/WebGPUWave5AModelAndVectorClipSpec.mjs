import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { enableEngineTsResolution } from "../../../../../Tools/visual-regression/lib/engine-ts-resolver.mjs";

enableEngineTsResolution();

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../../../../");
const engineSrc = path.join(root, "packages/engine/Source");
const coreSrc = path.join(root, "packages/core/Source");
const importEngine = (rel) => {
  const eng = path.join(engineSrc, rel);
  if (!fs.existsSync(eng) && rel.startsWith("Core/")) {
    const core = path.join(coreSrc, rel.slice("Core/".length));
    if (fs.existsSync(core)) {
      return import(pathToFileURL(core).href);
    }
  }
  return import(pathToFileURL(eng).href);
};

const { ShaderDefine, ShaderDefineExt2, ShaderDefineHi } = await importEngine(
  "Renderer/WebGPU/WebGPUShaderDefines.ts",
);
const { preprocess } = await importEngine(
  "Renderer/WebGPU/WebGPUShaderPreprocessor.ts",
);
const { substituteClusteredLightingGroup } = await importEngine(
  "Renderer/WebGPU/WebGPUClusteredLightingBGL.ts",
);
const { packVectorTileWords, packClippingPolygonWords } = await importEngine(
  "Renderer/WebGPU/WebGPUVectorTileResources.ts",
);
const { buildTriangleListWireframeIndices } = await importEngine(
  "Renderer/WebGPU/WebGPUModelWireframeHelpers.ts",
);
const { realizeModelPrimitiveTopology } = await importEngine(
  "Renderer/WebGPU/WebGPUModelTopology.ts",
);
const { default: PrimitiveType } = await importEngine("Core/PrimitiveType.js");

const nagaDir = path.join(root, "Tools/shader-pipeline/naga-wasm-tools");
const naga = await import(
  pathToFileURL(path.join(nagaDir, "naga_wasm_tools.js")).href
);
await naga.default({
  module_or_path: fs.readFileSync(
    path.join(nagaDir, "naga_wasm_tools_bg.wasm"),
  ),
});

const globeWgsl = fs
  .readFileSync(
    path.join(engineSrc, "Shaders/WebGPU/Globe/GlobeTerrain.wgsl"),
    "utf8",
  )
  .replace(/\r\n/g, "\n");
const modelWgsl = fs
  .readFileSync(
    path.join(engineSrc, "Shaders/WebGPU/Model/ModelPBRComplete.wgsl"),
    "utf8",
  )
  .replace(/\r\n/g, "\n");
const clusteredChunk = fs
  .readFileSync(
    path.join(
      engineSrc,
      "Shaders/WebGPU/chunks/structs/ClusteredLighting.wgsl",
    ),
    "utf8",
  )
  .replace(/\r\n/g, "\n");
const fullModelSource = `${substituteClusteredLightingGroup(clusteredChunk, 3)}\n${modelWgsl}`;

test("Wave 5A: GlobeTerrain.wgsl validates in Naga v27 with GLOBE_VECTOR_CLIP and emits zero clipping symbols when off", () => {
  const bare = preprocess(globeWgsl, 0, 0, 0, 0);
  assert.equal(bare.includes("globeClippingData"), false);
  assert.equal(bare.includes("fn globeVectorClip"), false);
  assert.doesNotThrow(() => naga.validate_wgsl(bare));

  const clipped = preprocess(
    globeWgsl,
    0,
    0,
    0,
    ShaderDefineExt2.GLOBE_VECTOR_CLIP,
  );
  assert.equal(clipped.includes("globeClippingData"), true);
  assert.equal(clipped.includes("fn globeVectorClip"), true);
  assert.doesNotThrow(() => naga.validate_wgsl(clipped));

  const clippedToroidal = preprocess(
    globeWgsl,
    0,
    ShaderDefineHi.WATER_TOROIDAL_CLIPMAP,
    0,
    ShaderDefineExt2.GLOBE_VECTOR_CLIP,
  );
  assert.doesNotThrow(() => naga.validate_wgsl(clippedToroidal));
});

test("Wave 5A: ModelPBRComplete.wgsl validates in Naga v27 across base, KHR textures, velocity, vector lookup, and outline variants", () => {
  const variants = [
    ["base (outline enabled)", 0, 0],
    ["KHR textures (outline enabled)", ShaderDefine.MODEL_HAS_KHR_TEXTURES, 0],
    ["MODEL_HAS_VELOCITY", 0, ShaderDefineExt2.MODEL_HAS_VELOCITY],
    [
      "MODEL_VECTOR_LOOKUP + outline",
      ShaderDefine.MODEL_HAS_KHR_TEXTURES,
      ShaderDefineExt2.MODEL_VECTOR_LOOKUP,
    ],
    [
      "MODEL_VECTOR_LOOKUP + MODEL_HAS_VELOCITY",
      ShaderDefine.MODEL_HAS_KHR_TEXTURES,
      ShaderDefineExt2.MODEL_VECTOR_LOOKUP |
        ShaderDefineExt2.MODEL_HAS_VELOCITY,
    ],
  ];

  for (const [label, definesLo, definesExt2] of variants) {
    const code = preprocess(fullModelSource, definesLo, 0, 0, definesExt2);
    assert.doesNotThrow(
      () => naga.validate_wgsl(code),
      `Naga validation failed for ${label}`,
    );
  }
});

test("Wave 5A: packVectorTileWords declines primitiveCount=0 while packClippingPolygonWords packs union+hole polygons", () => {
  const clippingBake = {
    primitiveCount: 0,
    polygonGridCellIndices: new Uint32Array([1, 1, 2]),
    polygonEdgeTexels: new Float32Array([
      0.1, 0.2, 0.8, 0.2, 0.8, 0.2, 0.1, 0.8,
    ]),
    polygonEdgePrimitiveIndicesTexels: new Float32Array([0, 0]),
  };
  assert.equal(packVectorTileWords(clippingBake), null);
  const packed = packClippingPolygonWords(clippingBake);
  assert.ok(packed instanceof Uint32Array && packed.length >= 14);
  assert.equal(packed[8], 1);
  assert.equal(packed[9], 1);
  assert.equal(packed[10], 2);
});

test("Wave 5A: wireframe helper expands TRIANGLES, non-indexed triangles, TRIANGLE_FAN, and >65535 indices cleanly", () => {
  const tri = buildTriangleListWireframeIndices(
    new Uint16Array([0, 1, 2, 2, 3, 0]),
    4,
  );
  assert.deepEqual([...tri.indices], [0, 1, 1, 2, 2, 0, 2, 3, 3, 0, 0, 2]);
  assert.equal(tri.indexFormat, "uint16");

  const nonIndexed = buildTriangleListWireframeIndices(null, 3);
  assert.deepEqual([...nonIndexed.indices], [0, 1, 1, 2, 2, 0]);
  assert.equal(nonIndexed.indexFormat, "uint16");

  const fanRealized = realizeModelPrimitiveTopology({
    primitiveType: PrimitiveType.TRIANGLE_FAN,
    indexData: new Uint16Array([0, 1, 2, 3]),
    vertexCount: 4,
    indexSourceComponentBytes: 2,
  });
  assert.equal(fanRealized.topology, "triangle-list");
  const fanWire = buildTriangleListWireframeIndices(fanRealized.indexData, 4);
  assert.deepEqual([...fanWire.indices], [0, 1, 1, 2, 2, 0, 0, 2, 2, 3, 3, 0]);

  const big = buildTriangleListWireframeIndices(
    new Uint32Array([0, 70000, 70001]),
    70002,
  );
  assert.equal(big.indexFormat, "uint32");
  assert.ok(big.indices instanceof Uint32Array);
});

test("Wave 5A: all previously-<1,000L WebGPU TypeScript files remain strictly under 1,000 lines", () => {
  const files = [
    "Renderer/WebGPU/WebGPUVectorTileResources.ts",
    "Renderer/WebGPU/WebGPUGlobeSurfaceLayouts.ts",
    "Renderer/WebGPU/WebGPUGlobeToroidalClipmap.ts",
    "Renderer/WebGPU/WebGPUGlobeWaterAndMaterialBindGroups.ts",
    "Renderer/WebGPU/WebGPUGlobeFrameEffectsBindGroups.ts",
    "Renderer/WebGPU/WebGPUGlobeSurfaceRenderer.ts",
    "Renderer/WebGPU/WebGPUGlobeSurfaceShaders.ts",
    "Renderer/WebGPU/WebGPUModelCameraArena.ts",
    "Renderer/WebGPU/WebGPUModelCameraAndCapturePack.ts",
    "Renderer/WebGPU/WebGPUModelLightUniformPack.ts",
    "Renderer/WebGPU/WebGPUModelMaterialAndLightPack.ts",
    "Renderer/WebGPU/WebGPUModelDeviceResources.ts",
    "Renderer/WebGPU/WebGPUModelShaderComposition.ts",
    "Renderer/WebGPU/WebGPUModelPipelineCache.ts",
    "Renderer/WebGPU/WebGPUModelTypes.ts",
    "Renderer/WebGPU/WebGPUModelIBLAndInstanceBindGroups.ts",
    "Renderer/WebGPU/WebGPUModelVectorAndOutlineHelpers.ts",
    "Renderer/WebGPU/WebGPUModelWireframeHelpers.ts",
    "Renderer/WebGPU/WebGPUModelCacheCleanup.ts",
    "Renderer/WebGPU/WebGPUModelPrimitiveResourcePrep.ts",
    "Renderer/WebGPU/WebGPUModelPrimitiveColorAndPick.ts",
  ];
  for (const rel of files) {
    const count = fs
      .readFileSync(path.join(engineSrc, rel), "utf8")
      .split(/\r?\n/).length;
    assert.ok(count < 1000, `${rel} exceeded line cap: ${count} lines`);
  }
});
