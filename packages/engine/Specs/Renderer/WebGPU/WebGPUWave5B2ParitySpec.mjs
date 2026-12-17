import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import * as esbuild from "esbuild";
import { enableEngineTsResolution } from "../../../../../Tools/visual-regression/lib/engine-ts-resolver.mjs";

enableEngineTsResolution();

globalThis.HTMLCanvasElement ??= class HTMLCanvasElement {};
globalThis.HTMLImageElement ??= class HTMLImageElement {};
globalThis.HTMLVideoElement ??= class HTMLVideoElement {};
globalThis.OffscreenCanvas ??= class OffscreenCanvas {};
globalThis.ImageBitmap ??= class ImageBitmap {};

globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
globalThis.GPUTextureUsage ??= {
  COPY_SRC: 1,
  COPY_DST: 2,
  TEXTURE_BINDING: 4,
  STORAGE_BINDING: 8,
  RENDER_ATTACHMENT: 16,
};
globalThis.GPUBufferUsage ??= {
  MAP_READ: 1,
  MAP_WRITE: 2,
  COPY_SRC: 4,
  COPY_DST: 8,
  INDEX: 16,
  VERTEX: 32,
  UNIFORM: 64,
  STORAGE: 128,
  INDIRECT: 256,
  QUERY_RESOLVE: 512,
};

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

const tsResolvePlugin = {
  name: "cesium-ts-ext",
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

async function importBundledTs(relPath) {
  const result = await esbuild.build({
    entryPoints: [path.join(engineSrc, relPath)],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    plugins: [tsResolvePlugin],
  });
  const encoded = Buffer.from(result.outputFiles[0].text).toString("base64");
  return import(`data:text/javascript;base64,${encoded}`);
}

const { ShaderDefine } = await importEngine(
  "Renderer/WebGPU/WebGPUShaderDefines.ts",
);
const { preprocess } = await importEngine(
  "Renderer/WebGPU/WebGPUShaderPreprocessor.ts",
);
const { WebGPUOIT } = await importEngine("Renderer/WebGPU/WebGPUOIT.ts");
const {
  assembleMaterialWGSLSource,
  buildMaterialPrelude,
  rewriteMaterialBody,
} = await importEngine("Renderer/WebGPU/WebGPUGlobeMaterial.ts");
const { POINT_CLOUD_PICK_WGSL, preprocessPointCloudWGSL } = await importEngine(
  "Renderer/WebGPU/WebGPUPointCloudShaders.ts",
);
const {
  decodePointCloudNormals,
  evaluatePointCloudAuxAttributes,
  buildPointCloudPickColorData,
} = await importBundledTs("Renderer/WebGPU/WebGPUPointCloudPickAndStyle.ts");
const { WebGPUPickDepthFramebuffer } = await importBundledTs(
  "Renderer/WebGPU/WebGPUPickDepthFramebuffer.ts",
);
const {
  MAX_SELECTED_PICK_IDS,
  resolveStageSelectionState,
  collectionNeedsPostProcessSelectedPass,
  executePostProcessSelectedIdPass,
} = await importBundledTs("Renderer/WebGPU/WebGPUPostProcessSelectedPass.ts");

const { default: Material } = await importEngine("Scene/Material.js");
const { default: Color } = await importEngine("Core/Color.js");
const { default: Cesium3DTileStyle } = await importEngine(
  "Scene/Cesium3DTileStyle.js",
);

const nagaDir = path.join(root, "Tools/shader-pipeline/naga-wasm-tools");
const naga = await import(
  pathToFileURL(path.join(nagaDir, "naga_wasm_tools.js")).href
);
await naga.default({
  module_or_path: fs.readFileSync(
    path.join(nagaDir, "naga_wasm_tools_bg.wasm"),
  ),
});

const readWgsl = (rel) =>
  fs.readFileSync(path.join(engineSrc, rel), "utf8").replace(/\r\n/g, "\n");

test("Wave 5B-2: Built-in BumpMap, NormalMap, Water materials emit valid WGSL and substitute channels", () => {
  const globeBase = readWgsl("Shaders/WebGPU/Globe/GlobeTerrain.wgsl");

  for (const type of ["BumpMap", "NormalMap", "Water"]) {
    const mat = Material.fromType(type);
    assert.ok(
      typeof mat.wgslShaderSource === "string" &&
        mat.wgslShaderSource.length > 0,
      `${type} must populate wgslShaderSource`,
    );
    if (type === "BumpMap") {
      assert.doesNotMatch(mat.wgslShaderSource, /\.channel\b/);
      assert.match(mat.wgslShaderSource, /\.r\b/);
    }
    if (type === "NormalMap") {
      assert.doesNotMatch(mat.wgslShaderSource, /\.channels\b/);
      assert.match(mat.wgslShaderSource, /\.rgb\b/);
    }
    if (type === "Water") {
      assert.match(mat.wgslShaderSource, /czm_getWaterNoise/);
    }

    const built = buildMaterialPrelude(mat);
    assert.ok(built, `${type} prelude must not be null`);
    if (type === "Water") {
      assert.deepEqual(built.textureNames, ["specularMap", "normalMap"]);
    } else {
      assert.deepEqual(built.textureNames, ["image"]);
    }

    const rewritten = rewriteMaterialBody(
      mat.wgslShaderSource,
      built.uboLayout,
      built.textureNames,
    );
    if (type === "Water") {
      assert.doesNotMatch(rewritten, /\bczm_frameNumber\b/);
      assert.match(rewritten, /\(tile\.time \* 60\.0\)/);
    }

    const combined = assembleMaterialWGSLSource(
      globeBase,
      built.prelude,
      rewritten,
    );
    const compiled = preprocess(
      combined,
      ShaderDefine.MATERIAL_APPLY | ShaderDefine.LOG_DEPTH,
    );
    assert.doesNotThrow(
      () => naga.validate_wgsl(compiled),
      `GlobeTerrain + ${type} failed Naga v27`,
    );
  }

  // Regression: undefined optional texture uniform (e.g. specularMap: undefined)
  // must remain classified as a texture slot so `<name>Sampler` is rewritten.
  const waterNoSpec = Material.fromType("Water", {
    specularMap: undefined,
    normalMap: "/Assets/Textures/waterNormalsSmall.jpg",
  });
  const waterBuilt = buildMaterialPrelude(waterNoSpec);
  assert.ok(waterBuilt !== null);
  assert.ok(waterBuilt.textureNames.includes("specularMap"));
  assert.ok(waterBuilt.textureNames.includes("normalMap"));
  const waterRewritten = rewriteMaterialBody(
    waterNoSpec.wgslShaderSource,
    waterBuilt.uboLayout,
    waterBuilt.textureNames,
  );
  assert.equal(/\bspecularMapSampler\b/.test(waterRewritten), false);
  assert.equal(/\bnormalMapSampler\b/.test(waterRewritten), false);
});

test("Wave 5B-2: PointCloud WGSL (base, aux, OIT, pick) validates in Naga v27", () => {
  const baseCode = preprocessPointCloudWGSL(false);
  const auxCode = preprocessPointCloudWGSL(true);

  assert.doesNotThrow(() => naga.validate_wgsl(baseCode), "PointCloud base");
  assert.doesNotThrow(() => naga.validate_wgsl(auxCode), "PointCloud aux");
  assert.doesNotThrow(
    () => naga.validate_wgsl(POINT_CLOUD_PICK_WGSL),
    "PointCloud pick",
  );

  for (const [label, wgsl] of [
    ["PointCloud base + OIT", baseCode],
    ["PointCloud aux + OIT", auxCode],
  ]) {
    const oitWgsl = WebGPUOIT.injectOITOutput(wgsl, "fragmentMain");
    assert.match(oitWgsl, /@builtin\(frag_depth\)/);
    assert.doesNotThrow(() => naga.validate_wgsl(oitWgsl), label);
  }
});

test("Wave 5B-2: PointCloud aux attributes decode oct16P normals, realize style, and stay 0 B when idle", () => {
  // Unstyled + no normals => 0 B
  assert.equal(
    evaluatePointCloudAuxAttributes(
      {},
      { positions: new Float32Array([0, 0, 0]) },
      1,
    ),
    null,
  );

  // Oct-16P encode (0, 0, 1) -> (127.5, 127.5) ~ (128, 128)
  const decoded = decodePointCloudNormals(
    { normals: { typedArray: new Uint8Array([128, 128]), octEncoded: true } },
    1,
    255.0,
  );
  assert.ok(decoded !== null);
  assert.ok(decoded[2] > 0.99, `expected +Z oct decode, got ${decoded[2]}`);

  const style = new Cesium3DTileStyle({
    color: "color('red', 0.5)",
    show: "${id} > 0",
    pointSize: 7,
  });
  const aux = evaluatePointCloudAuxAttributes(
    { style },
    {
      positions: new Float32Array([0, 0, 0, 1, 0, 0]),
      normals: { typedArray: new Float32Array([0, 0, 1, 0, 1, 0]) },
      styleableProperties: {
        id: { typedArray: new Float32Array([0, 2]), componentCount: 1 },
      },
    },
    2,
    2.0,
  );
  assert.ok(aux !== null);
  assert.equal(aux.styleTranslucent, true);
  // Point 0 hidden (-1.0), point 1 shown with pointSize 7 * pixelRatio 2 = 14
  assert.equal(aux.data[3], -1.0);
  assert.equal(aux.data[11], 14.0);
  assert.ok(Math.abs(aux.data[12] - 1.0) < 1e-5);
  assert.ok(Math.abs(aux.data[15] - 0.5) < 1e-5);

  const pickData = buildPointCloudPickColorData(
    {},
    {
      _batchTable: {
        getPickId: (bid) => ({
          color: new Color(bid === 1 ? 0.5 : 0.25, 0, 0, 1),
        }),
      },
    },
    { batchIds: new Uint16Array([0, 1]) },
    2,
  );
  assert.equal(pickData[0], 0.25);
  assert.equal(pickData[4], 0.5);
});

// The WebGL reference: `czm_octDecode` (Shaders/Builtin/Functions/octDecode.glsl),
// transcribed. `PointCloud.js` reads a legacy Draco normal as its `.zxy`.
function czmOctDecode(sx, sy, range) {
  if (sx === 0 && sy === 0) {
    return [0, 0, 0];
  }
  const ex = (sx / range) * 2 - 1;
  const ey = (sy / range) * 2 - 1;
  let v = [ex, ey, 1 - Math.abs(ex) - Math.abs(ey)];
  if (v[2] < 0) {
    const signNotZero = (a) => (a >= 0 ? 1 : -1);
    v = [
      (1 - Math.abs(ey)) * signNotZero(ex),
      (1 - Math.abs(ex)) * signNotZero(ey),
      v[2],
    ];
  }
  const len = Math.hypot(v[0], v[1], v[2]);
  return [v[0] / len, v[1] / len, v[2] / len];
}

function assertNormalsNear(data, stride, expected, label) {
  for (let i = 0; i < expected.length; i++) {
    for (let c = 0; c < 3; c++) {
      const got = data[i * stride + c];
      assert.ok(
        Math.abs(got - expected[i][c]) < 1e-5,
        `${label}: point ${i} component ${c} is ${got}, expected ${expected[i][c]}`,
      );
    }
  }
}

test("PointCloud aux attributes read a legacy Draco point cloud's oct normals in zxy order, as WebGL does", () => {
  // Ten-bit Draco normals, as the legacy loader records them.
  const range = 1023;
  const encoded = new Uint16Array([1023, 512, 300, 800, 512, 0, 100, 950]);
  const aux = evaluatePointCloudAuxAttributes(
    { _isOctEncodedDraco: true, _octEncodedRange: range },
    { positions: new Float32Array(12), normals: { typedArray: encoded } },
    4,
  );
  assert.ok(aux !== null);
  const expected = [];
  for (let i = 0; i < 4; i++) {
    const [x, y, z] = czmOctDecode(encoded[i * 2], encoded[i * 2 + 1], range);
    expected.push([z, x, y]);
  }
  assertNormalsNear(aux.data, 8, expected, "Draco zxy");
  // (1023, 512) decodes to about +x, which Draco's order makes about +y.
  assert.ok(aux.data[1] > 0.99, `expected about +y, got ${aux.data[1]}`);
});

test("PointCloud aux attributes keep oct16P and three-value normals in xyz order", () => {
  const oct = new Uint8Array([255, 128, 40, 200]);
  const octAux = evaluatePointCloudAuxAttributes(
    { _octEncodedRange: 0 },
    {
      positions: new Float32Array(6),
      normals: { typedArray: oct, octEncoded: true },
    },
    2,
  );
  assert.ok(octAux !== null);
  assertNormalsNear(
    octAux.data,
    8,
    [czmOctDecode(255, 128, 255), czmOctDecode(40, 200, 255)],
    "oct16P",
  );

  // A Draco flag never reorders normals that are not oct-encoded.
  const xyzAux = evaluatePointCloudAuxAttributes(
    { _isOctEncodedDraco: true, _octEncodedRange: 1023 },
    {
      positions: new Float32Array(6),
      normals: { typedArray: new Float32Array([1, 0, 0, 0, 0, 2]) },
    },
    2,
  );
  assert.ok(xyzAux !== null);
  assertNormalsNear(
    xyzAux.data,
    8,
    [
      [1, 0, 0],
      [0, 0, 1],
    ],
    "xyz",
  );
});

test("PointCloud normal decode reads an oct pair of zeros as the zero vector, as czm_octDecode does", () => {
  const decoded = decodePointCloudNormals(
    {
      normals: {
        typedArray: new Uint8Array([0, 0, 128, 128]),
        octEncoded: true,
      },
    },
    2,
    255.0,
  );
  assert.ok(decoded !== null);
  assertNormalsNear(
    decoded,
    3,
    [[0, 0, 0], czmOctDecode(128, 128, 255)],
    "zero pair",
  );
});

test("Wave 5B-2: WebGPUPickDepthFramebuffer allocates 0 B until update() and exposes pick depth marker", () => {
  let created = 0;
  let destroyed = 0;
  let lastBeginArgs = null;
  const mockPickFBO = {
    colorView: { id: "color" },
    depthView: { id: "depth" },
    depthTexture: { id: "tex" },
    width: 64,
    height: 32,
    isDestroyed: () => destroyed > 0,
    begin: (rect, vp) => {
      lastBeginArgs = { rect: { ...rect }, vp };
      return { framebuffer: mockPickFBO };
    },
    destroy: () => {
      destroyed++;
    },
  };
  const mockCtx = {
    drawingBufferHeight: 32,
    createPickFramebuffer: () => {
      created++;
      return mockPickFBO;
    },
  };

  const fbo = new WebGPUPickDepthFramebuffer(mockCtx);
  assert.equal(created, 0, "must allocate 0 GPU resources at construction");
  assert.equal(fbo._isWebGPUPickFBO, true);
  assert.equal(fbo._isWebGPUPickDepthFBO, true);
  assert.equal(fbo.framebuffer, null);

  const ps = fbo.update(
    mockCtx,
    { x: 10, y: 5 },
    { x: 0, y: 0, width: 64, height: 32 },
  );
  assert.equal(created, 1);
  assert.equal(ps.framebuffer._isWebGPUPickDepthFBO, true);
  assert.equal(lastBeginArgs.rect.x, 10);
  assert.equal(lastBeginArgs.rect.y, 26);

  fbo.destroy();
  assert.equal(destroyed, 1);
  assert.equal(fbo.isDestroyed(), true);
});

test("Wave 5B-2: EdgeDetection.wgsl validates in Naga v27 and stage.selected honors undefined vs [] vs [feature]", () => {
  const edgeWgsl = readWgsl("Shaders/WebGPU/PostProcess/EdgeDetection.wgsl");
  assert.doesNotThrow(() => naga.validate_wgsl(edgeWgsl), "EdgeDetection.wgsl");
  assert.match(edgeWgsl, /@group\(0\) @binding\(3\) var idTexture/);
  assert.match(edgeWgsl, /fn czm_selected/);

  const stateAll = resolveStageSelectionState({ selected: undefined });
  assert.equal(stateAll.mode, 0);
  assert.equal(
    collectionNeedsPostProcessSelectedPass({
      _stages: [{ enabled: true, selected: undefined }],
    }),
    false,
  );

  const stateEmpty = resolveStageSelectionState({ selected: [] });
  assert.equal(stateEmpty.mode, 2);
  assert.equal(
    collectionNeedsPostProcessSelectedPass({
      _stages: [{ enabled: true, selected: [] }],
    }),
    false,
  );

  const mockFeature = { pickId: { color: Color.fromBytes(12, 34, 56, 255) } };
  const statePicked = resolveStageSelectionState({ selected: [mockFeature] });
  assert.equal(statePicked.mode, 1);
  assert.equal(statePicked.count, 1);
  assert.ok(Math.abs(statePicked.pickColors[0] - 12 / 255) < 1e-6);
  assert.ok(Math.abs(statePicked.pickColors[1] - 34 / 255) < 1e-6);
  assert.ok(Math.abs(statePicked.pickColors[2] - 56 / 255) < 1e-6);
  assert.equal(
    collectionNeedsPostProcessSelectedPass({
      _stages: [
        {
          enabled: true,
          _stages: [{ enabled: true, selected: [mockFeature] }],
        },
      ],
    }),
    true,
  );
  assert.equal(MAX_SELECTED_PICK_IDS, 16);

  // Idle gate: executePostProcessSelectedIdPass returns null and never touches ensureIdTarget.
  let idAllocated = false;
  const idleResult = executePostProcessSelectedIdPass(
    {
      _sceneFramebuffer: {
        ensureIdTarget: () => {
          idAllocated = true;
          return null;
        },
      },
    },
    {
      context: {},
      scene: { environmentState: { usePostProcessSelected: false } },
    },
    {},
  );
  assert.equal(idleResult, null);
  assert.equal(idAllocated, false);
});

test("Wave 5B-2: All modified <1,000L TS files remain <1,000 lines and Scene/ stays WebGPU-import-free", () => {
  const tsFiles = [
    "Renderer/WebGPU/WebGPUGlobeMaterial.ts",
    "Renderer/WebGPU/WebGPUGlobeWaterAndMaterialBindGroups.ts",
    "Renderer/WebGPU/WebGPUPointCloudPickAndStyle.ts",
    "Renderer/WebGPU/WebGPUPointCloudPipelinesAndBuffers.ts",
    "Renderer/WebGPU/WebGPUPointCloudRenderer.ts",
    "Renderer/WebGPU/WebGPUPointCloudShaders.ts",
    "Renderer/WebGPU/WebGPUPickDepthFramebuffer.ts",
    "Renderer/WebGPU/WebGPUSceneFramebuffer.ts",
    "Renderer/WebGPU/WebGPUPostProcessSelectedPass.ts",
    "Renderer/WebGPU/WebGPULibraryPostProcessStage.ts",
    "Renderer/WebGPU/WebGPUPostProcessUserStages.ts",
    "Renderer/WebGPU/WebGPUSceneRendererPostAndDebugPasses.ts",
  ];
  for (const rel of tsFiles) {
    const lines = fs
      .readFileSync(path.join(engineSrc, rel), "utf8")
      .split("\n").length;
    assert.ok(lines < 1000, `${rel} exceeded 1,000 lines (${lines}L)`);
  }

  for (const rel of [
    "Scene/MaterialHelpers.js",
    "Scene/Material.js",
    "Scene/PointCloud.js",
    "Scene/View.js",
  ]) {
    const src = fs.readFileSync(path.join(engineSrc, rel), "utf8");
    assert.doesNotMatch(
      src,
      /Renderer\/WebGPU\//,
      `${rel} leaked WebGPU import`,
    );
  }
});
