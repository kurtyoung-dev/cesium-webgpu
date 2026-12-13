import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

globalThis.GPUBufferUsage ??= {
  UNIFORM: 0x0040,
  COPY_DST: 0x0008,
  STORAGE: 0x0080,
};

import * as esbuild from "esbuild";
import { enableEngineTsResolution } from "../../../../../Tools/visual-regression/lib/engine-ts-resolver.mjs";

enableEngineTsResolution();

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../../../..");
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

const SHARED_SINGLETON_EXTERNALS = [
  /buildModuleUrl\.js$/,
  /WebGPUModelCustomShaderTranspiler\.(js|ts)$/,
  /WebGPUNagaTranspiler\.(js|ts)$/,
  /WebGPUShaderDefines\.(js|ts)$/,
];

const tsResolvePlugin = {
  name: "cesium-ts-ext-wave7b",
  setup(build) {
    build.onResolve({ filter: /^\.\.?\/.*\.js$/ }, (args) => {
      const candidateJs = path.resolve(args.resolveDir, args.path);
      const resolvedPath = fs.existsSync(candidateJs)
        ? candidateJs
        : `${candidateJs.slice(0, -3)}.ts`;
      if (!fs.existsSync(resolvedPath)) {
        return undefined;
      }
      if (SHARED_SINGLETON_EXTERNALS.some((re) => re.test(args.path))) {
        return { path: pathToFileURL(resolvedPath).href, external: true };
      }
      if (!fs.existsSync(candidateJs)) {
        return { path: resolvedPath };
      }
      return undefined;
    });
  },
};

async function importBundledTs(rel) {
  const result = await esbuild.build({
    entryPoints: [path.join(engineSrc, rel)],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    plugins: [tsResolvePlugin],
  });
  const encoded = Buffer.from(result.outputFiles[0].text).toString("base64");
  return import(`data:text/javascript;base64,${encoded}`);
}

const {
  requestModelCustomShaderTranspile,
  clearModelCustomShaderTranspileCache,
} = await importEngine("Renderer/WebGPU/WebGPUModelCustomShaderTranspiler.ts");
const { NagaShaderTranslator } = await importEngine(
  "Renderer/WebGPU/WebGPUNagaTranspiler.ts",
);
const {
  ensureModelCustomShaderResources,
  shouldPrepareModelCustomShaderResources,
} = await importBundledTs(
  "Renderer/WebGPU/WebGPUModelBuffersAndCustomShaders.ts",
);
const {
  MODEL_IMAGERY_UBO_BYTE_LENGTH,
  resolveModelImageryDraping,
  destroyModelImageryDraping,
} = await importBundledTs("Renderer/WebGPU/WebGPUModelImageryDraping.ts");
const { BGL_FLAG_IMAGERY_DRAPING, buildMaterialBGL } = await importBundledTs(
  "Renderer/WebGPU/WebGPUModelMaterialBGLAndSamplers.ts",
);
const { composeModelColorShaderSource } = await importBundledTs(
  "Renderer/WebGPU/WebGPUModelShaderComposition.ts",
);
const { default: WebGPUModelPipelineCache } = await importBundledTs(
  "Renderer/WebGPU/WebGPUModelPipelineCache.ts",
);
const { preprocess } = await importEngine(
  "Renderer/WebGPU/WebGPUShaderPreprocessor.ts",
);
const { ShaderDefine, ShaderDefineExt2 } = await importEngine(
  "Renderer/WebGPU/WebGPUShaderDefines.ts",
);
const { generateCustomShaderWGSL, packUniformBuffer } = await importEngine(
  "Scene/Model/CustomShaderWGSLPipelineStage.js",
);
const CustomShaderMode = (await importEngine("Scene/Model/CustomShaderMode.js"))
  .default;
const LightingModel = (await importEngine("Scene/Model/LightingModel.js"))
  .default;
const buildModuleUrl = (await importEngine("Core/buildModuleUrl.js")).default;
buildModuleUrl.setBaseUrl(pathToFileURL(`${engineSrc}/`).href);
const UniformType = (await importEngine("Scene/Model/UniformType.js")).default;
const ImageryState = (await importEngine("Scene/ImageryState.js")).default;
const Cartesian3 = (await importEngine("Core/Cartesian3.js")).default;

const nagaTranslator = new NagaShaderTranslator();

function makeMockDevice(log) {
  let idCounter = 0;
  return {
    limits: {
      maxSampledTexturesPerShaderStage: 16,
      maxSamplersPerShaderStage: 16,
    },
    createBindGroupLayout(desc) {
      const rec = { id: ++idCounter, label: desc.label, entries: desc.entries };
      log?.bgls?.push(rec);
      return rec;
    },
    createPipelineLayout(desc) {
      const rec = {
        id: ++idCounter,
        label: desc.label,
        bindGroupLayouts: desc.bindGroupLayouts,
      };
      log?.pipelineLayouts?.push(rec);
      return rec;
    },
    createBuffer(desc) {
      const buf = {
        id: ++idCounter,
        label: desc.label,
        size: desc.size,
        destroyed: false,
        destroy() {
          this.destroyed = true;
        },
      };
      log?.buffers?.push(buf);
      return buf;
    },
    createTexture(desc) {
      const tex = {
        id: ++idCounter,
        label: desc.label,
        size: desc.size,
        destroyed: false,
        createView(vdesc) {
          return { tex, viewDesc: vdesc };
        },
        destroy() {
          this.destroyed = true;
        },
      };
      log?.textures?.push(tex);
      return tex;
    },
    createSampler() {
      return { id: ++idCounter };
    },
    createShaderModule() {
      return { id: ++idCounter };
    },
    createBindGroup(desc) {
      return { id: ++idCounter, layout: desc.layout, entries: desc.entries };
    },
    queue: {
      writeBuffer(buffer, offset, data) {
        log?.writes?.push({
          buffer,
          offset,
          byteLength: data?.byteLength ?? 0,
        });
      },
      submit() {},
    },
  };
}

function makeComposeHost(overrides = {}) {
  return {
    _logDepthEnabled: true,
    _splitEnabled: false,
    _modelColorEnabled: false,
    _silhouetteEnabled: false,
    _waterSceneVolumeEnabled: false,
    _modelDefinesExt2: 0,
    _metadataWGSL: "",
    _metadataClassHash: 0,
    _metadataMatTransport: false,
    _metadataPickWGSL: "",
    _metadataPickClassHash: 0,
    _customShaderWGSL: "",
    _customShaderClassHash: 0,
    _normalizeMaterialDefines: (md) => (md | 0) >>> 0,
    ...overrides,
  };
}

test("Wave 7B-1: GLSL CustomShader transpiles, generates WGSL stage, and validates under Naga v27 with ModelPBRComplete", async () => {
  clearModelCustomShaderTranspileCache();
  const cs = {
    mode: "MODIFY_MATERIAL",
    translucencyMode: 0,
    uniforms: {
      u_mix: { type: UniformType.FLOAT, value: 0.75 },
      u_tint: { type: UniformType.VEC3, value: new Cartesian3(1.0, 0.4, 0.2) },
    },
    fragmentShaderText: `
      void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {
        float stripe = clamp(fsInput.attributes.positionMC.y * u_mix, 0.0, 1.0);
        vec2 uv = fsInput.attributes.texCoord_0;
        vec4 vc = fsInput.attributes.color_0;
        material.diffuse = mix(material.diffuse, u_tint * vc.rgb, stripe * (0.5 + 0.5 * uv.x));
      }
    `,
  };

  let readyCount = 0;
  const entry = requestModelCustomShaderTranspile(cs, () => {
    readyCount++;
  });
  assert.equal(entry.status, "pending");
  await entry.promise;
  assert.equal(entry.status, "ready");
  assert.equal(readyCount, 1);
  assert.ok(entry.wgslFragment.includes("fn czm_customFragmentMain"));

  const generated = generateCustomShaderWGSL({
    ...cs,
    wgslFragmentShaderText: entry.wgslFragment,
  });
  assert.ok(generated && typeof generated.wgsl === "string");

  const composed = composeModelColorShaderSource(
    makeComposeHost({
      _customShaderWGSL: generated.wgsl,
      _customShaderClassHash: generated.classHash,
    }),
    ShaderDefine.MODEL_HAS_WGSL_CUSTOM_SHADER,
    ShaderDefine.LOG_DEPTH,
  );
  const wgsl = preprocess(
    composed.fullSource,
    composed.effectiveDefines,
    0,
    composed.effectiveDefinesExt,
    composed.effectiveDefinesExt2,
  );
  const nagaRes = await nagaTranslator.translate(wgsl, "fragment", "wgsl");
  assert.ok(nagaRes !== undefined);
});

test("Wave 7B-1: unsupported GLSL CustomShader constructs fail closed without unhandled rejections", async () => {
  clearModelCustomShaderTranspileCache();
  const cases = [
    {
      name: "czm_frameNumber",
      cs: {
        fragmentShaderText:
          "void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) { material.diffuse = vec3(czm_frameNumber); }",
      },
    },
    {
      name: "sampler2D uniform",
      cs: {
        fragmentShaderText:
          "uniform sampler2D u_tex; void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) { material.diffuse = vec3(1.0); }",
      },
    },
    {
      name: "fsInput.featureIds",
      cs: {
        fragmentShaderText:
          "void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) { material.diffuse = vec3(float(fsInput.featureIds.featureId_0)); }",
      },
    },
    {
      name: "vertexShaderText",
      cs: {
        vertexShaderText:
          "void vertexMain(VertexInput vsInput, inout czm_modelVertexOutput vsOutput) {}",
        fragmentShaderText:
          "void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) { material.diffuse = vec3(1.0); }",
      },
    },
  ];

  for (const c of cases) {
    const entry = requestModelCustomShaderTranspile(c.cs);
    if (entry.promise) {
      await entry.promise;
    }
    assert.equal(entry.status, "failed", `Expected ${c.name} to fail closed`);
    assert.ok(entry.error && entry.error.length > 0);
  }
});

test("Wave 7B-1: ensureModelCustomShaderResources upgrades pending -> ready GLSL shader and invalidates primitive pipelines", async () => {
  clearModelCustomShaderTranspileCache();
  const cs = {
    mode: "MODIFY_MATERIAL",
    translucencyMode: 0,
    uniforms: {
      u_scale: { type: UniformType.FLOAT, value: 0.5 },
    },
    fragmentShaderText:
      "void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) { material.diffuse *= u_scale; }",
  };
  const log = { buffers: [], writes: [] };
  const device = makeMockDevice(log);
  const primCache = {
    materialDefines: 0,
    _customShaderWGSL: null,
    _customShaderClassHash: 0,
    _pipelineNeedsRefetch: false,
    textureEntries: [{ binding: 2 }],
  };
  const cache = {
    device,
    resourceGeneration: 1,
    primitives: { "0_0": primCache },
    _customShader: null,
  };
  const model = { customShader: cs };

  assert.equal(shouldPrepareModelCustomShaderResources(model, cache), true);

  // Frame 0 while async naga-wasm transpile is pending -> no crash, stays inactive
  ensureModelCustomShaderResources(device, model, cache);
  assert.equal(cache._customShader, null);
  assert.equal(primCache._pipelineNeedsRefetch, false);

  // Await transpilation completion
  const entry = requestModelCustomShaderTranspile(cs);
  await entry.promise;
  assert.equal(entry.status, "ready");

  // Frame 1 upgrades cache & primitive state
  ensureModelCustomShaderResources(device, model, cache);
  assert.ok(cache._customShader !== null);
  assert.ok(
    (primCache.materialDefines & ShaderDefine.MODEL_HAS_WGSL_CUSTOM_SHADER) !==
      0,
  );
  assert.equal(primCache._pipelineNeedsRefetch, true);
  assert.equal(primCache.textureEntries, null);
  assert.equal(log.buffers.length, 1);

  // Removal retires buffer and strips define cleanly
  model.customShader = undefined;
  ensureModelCustomShaderResources(device, model, cache);
  assert.equal(cache._customShader, null);
  assert.equal(log.buffers[0].destroyed, true);
  assert.equal(
    primCache.materialDefines & ShaderDefine.MODEL_HAS_WGSL_CUSTOM_SHADER,
    0,
  );
});

test("Wave 7B-2: ModelPBRComplete.wgsl validates under Naga v27 with MODEL_HAS_IMAGERY_DRAPING and CustomShader", async () => {
  clearModelCustomShaderTranspileCache();
  const cs = {
    mode: "MODIFY_MATERIAL",
    uniforms: { u_gain: { type: UniformType.FLOAT, value: 1.2 } },
    fragmentShaderText:
      "void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) { material.diffuse *= u_gain; }",
  };
  const entry = requestModelCustomShaderTranspile(cs);
  await entry.promise;
  const generated = generateCustomShaderWGSL({
    ...cs,
    wgslFragmentShaderText: entry.wgslFragment,
  });

  // 1) Imagery draping alone
  {
    const composed = composeModelColorShaderSource(
      makeComposeHost({
        _modelDefinesExt2: ShaderDefineExt2.MODEL_HAS_IMAGERY_DRAPING,
      }),
      0,
      ShaderDefine.LOG_DEPTH,
      undefined,
      ShaderDefineExt2.MODEL_HAS_IMAGERY_DRAPING,
    );
    const wgsl = preprocess(
      composed.fullSource,
      composed.effectiveDefines,
      0,
      composed.effectiveDefinesExt,
      composed.effectiveDefinesExt2,
    );
    assert.ok(wgsl.includes("fn applyModelImageryDraping"));
    await nagaTranslator.translate(wgsl, "fragment", "wgsl");
  }

  // 2) Imagery draping + WGSL CustomShader combined
  {
    const composed = composeModelColorShaderSource(
      makeComposeHost({
        _modelDefinesExt2: ShaderDefineExt2.MODEL_HAS_IMAGERY_DRAPING,
        _customShaderWGSL: generated.wgsl,
        _customShaderClassHash: generated.classHash,
      }),
      ShaderDefine.MODEL_HAS_WGSL_CUSTOM_SHADER,
      ShaderDefine.LOG_DEPTH,
      undefined,
      ShaderDefineExt2.MODEL_HAS_IMAGERY_DRAPING,
    );
    const wgsl = preprocess(
      composed.fullSource,
      composed.effectiveDefines,
      0,
      composed.effectiveDefinesExt,
      composed.effectiveDefinesExt2,
    );
    await nagaTranslator.translate(wgsl, "fragment", "wgsl");
  }
});

test("Wave 7B-2: buildMaterialBGL respects 16 sampled/sampler limits and PipelineCache separates imagery ext2 keys", () => {
  const log = {
    bgls: [],
    pipelineLayouts: [],
    buffers: [],
    textures: [],
    writes: [],
  };
  const device = makeMockDevice(log);

  // Base + imagery draping BGL stays within WebGPU minimum 16 sampled / 16 samplers and adds 0 samplers
  const bglNoImg = buildMaterialBGL(device, 0);
  const bglImg = buildMaterialBGL(device, BGL_FLAG_IMAGERY_DRAPING);
  const samplersNoImg = bglNoImg.entries.filter((e) => e.sampler).length;
  const samplersImg = bglImg.entries.filter((e) => e.sampler).length;
  const texturesImg = bglImg.entries.filter((e) => e.texture).length;
  assert.equal(samplersImg, samplersNoImg);
  assert.ok(texturesImg <= 16, `sampled textures ${texturesImg} <= 16`);
  assert.ok(
    bglImg.entries.some(
      (e) => e.binding === 56 && e.buffer?.type === "uniform",
    ),
  );
  assert.ok(
    bglImg.entries.some(
      (e) => e.binding === 57 && e.texture?.viewDimension === "2d-array",
    ),
  );

  // CustomShader + imagery draping BGL stays within limits
  const bglCsImg = buildMaterialBGL(
    device,
    ShaderDefine.MODEL_HAS_WGSL_CUSTOM_SHADER | BGL_FLAG_IMAGERY_DRAPING,
  );
  assert.ok(bglCsImg.entries.filter((e) => e.texture).length <= 16);
  assert.ok(bglCsImg.entries.filter((e) => e.sampler).length <= 16);

  // PipelineCache _getOrCreateMaterialBGL and _getOrCreatePipelineLayout never alias ext2
  const cacheStub = Object.create(WebGPUModelPipelineCache.prototype);
  cacheStub._device = device;
  cacheStub._materialBGLCache = new Map();
  cacheStub._pipelineLayoutCache = new Map();
  cacheStub._cameraBGL = { id: 901 };
  cacheStub._instanceBGL = { id: 902 };
  cacheStub._effectsBGL = { id: 903 };
  cacheStub._modelDefinesExt2 = 0;

  const bglBare = cacheStub.getOrCreateMaterialBGL(0);
  const plBare = cacheStub.getOrCreatePipelineLayout(0);
  cacheStub.setModelDefinesExt2(ShaderDefineExt2.MODEL_HAS_IMAGERY_DRAPING);
  const bglDraped = cacheStub.getOrCreateMaterialBGL(0);
  const plDraped = cacheStub.getOrCreatePipelineLayout(0);
  assert.notEqual(bglBare, bglDraped);
  assert.notEqual(plBare, plDraped);
});

test("Wave 7B-2: resolveModelImageryDraping packs 528B uniform buffer and destroyModelImageryDraping cleans up", () => {
  const log = {
    bgls: [],
    pipelineLayouts: [],
    buffers: [],
    textures: [],
    writes: [],
  };
  const device = makeMockDevice(log);
  const cache = { device, resourceGeneration: 1 };

  const fakeTexView = { id: "tileView0" };
  const fakeTexture = {
    _getWebGPUTextureForDevice: (dev, gen) =>
      dev === device && gen === 1 ? { view: fakeTexView, flipY: false } : null,
    flipY: false,
  };
  const layer = {
    show: true,
    alpha: 0.85,
    brightness: 1.1,
    contrast: 1.0,
    gamma: 1.0,
    hue: 0.0,
    saturation: 1.0,
    splitDirection: 0,
    imageryProvider: {
      tilingScheme: {
        projection: { constructor: { name: "WebMercatorProjection" } },
      },
    },
    _imageryCache: {
      t0: {
        state: ImageryState.READY,
        level: 4,
        x: 1,
        y: 2,
        rectangle: { west: -1.0, south: 0.2, east: -0.9, north: 0.3 },
        texture: fakeTexture,
      },
    },
  };
  const model = {
    imageryLayers: {
      length: 1,
      get: (i) => (i === 0 ? layer : undefined),
    },
    _modelImagery: null,
  };

  // Inactive when no imageryLayers
  const off = resolveModelImageryDraping(
    device,
    { imageryLayers: { length: 0 } },
    cache,
    0,
  );
  assert.equal(off.active, false);
  assert.equal(off.definesExt2, 0);

  // Active via _imageryCache fallback
  const on = resolveModelImageryDraping(device, model, cache, 320);
  assert.equal(on.active, true);
  assert.equal(on.definesExt2, ShaderDefineExt2.MODEL_HAS_IMAGERY_DRAPING);
  assert.equal(on.entries.length, 2);
  assert.equal(on.entries[0].binding, 56);
  assert.equal(on.entries[1].binding, 57);
  assert.equal(log.buffers[0].size, MODEL_IMAGERY_UBO_BYTE_LENGTH);
  assert.equal(log.writes[0].byteLength, MODEL_IMAGERY_UBO_BYTE_LENGTH);
  assert.equal(cache._imageryDraping.uboData[0], 1);
  assert.equal(cache._imageryDraping.uboData[1], 320);
  assert.ok(Math.abs(cache._imageryDraping.uboData[36] - 0.85) < 1e-5);
  assert.equal(cache._imageryDraping.uboData[71], 1.0); // WebMercator flag

  // Teardown destroys GPU buffer and texture cleanly
  destroyModelImageryDraping(cache);
  assert.equal(cache._imageryDraping, null);
  assert.equal(log.buffers[0].destroyed, true);
  assert.equal(log.textures[0].destroyed, true);

  // Native _webgpuMercatorTexture tile path also resolves cleanly
  const mercModel = {
    imageryLayers: {
      length: 1,
      get: () => ({
        show: true,
        alpha: 1.0,
        _imageryCache: {
          t1: {
            state: ImageryState.READY,
            level: 5,
            x: 2,
            y: 3,
            rectangle: { west: -0.5, south: 0.1, east: -0.4, north: 0.2 },
            _webgpuMercatorTexture: {
              createView: () => ({ id: "mercView" }),
            },
          },
        },
      }),
    },
  };
  const mercOn = resolveModelImageryDraping(device, mercModel, cache, 0);
  assert.equal(mercOn.active, true);
  assert.equal(cache._imageryDraping.uboData[71], 1.0);
  destroyModelImageryDraping(cache);
});

test("Wave 7B hygiene: all Wave 7B TypeScript files stay strictly below 1000 lines", () => {
  const tsFiles = [
    "packages/engine/Source/Renderer/WebGPU/WebGPUModelCustomShaderTranspiler.ts",
    "packages/engine/Source/Renderer/WebGPU/WebGPUModelBuffersAndCustomShaders.ts",
    "packages/engine/Source/Renderer/WebGPU/WebGPUModelImageryDraping.ts",
    "packages/engine/Source/Renderer/WebGPU/WebGPUModelMaterialBGLAndSamplers.ts",
    "packages/engine/Source/Renderer/WebGPU/WebGPUModelPipelineCache.ts",
    "packages/engine/Source/Renderer/WebGPU/WebGPUModelPrimitiveResourcePrep.ts",
    "packages/engine/Source/Renderer/WebGPU/WebGPUModelIBLAndInstanceBindGroups.ts",
    "packages/engine/Source/Renderer/WebGPU/WebGPUModelCacheCleanup.ts",
    "packages/engine/Source/Renderer/WebGPU/WebGPUModelTypes.ts",
  ];
  for (const rel of tsFiles) {
    const lines = fs
      .readFileSync(path.join(root, rel), "utf8")
      .split("\n").length;
    assert.ok(lines < 1000, `${rel} has ${lines} lines (must be < 1000)`);
  }
});

test("Wave 9C: CustomShaderWGSLPipelineStage emits CZM_CUSTOM_SHADER_UNLIT and validates in Naga v27", async () => {
  const unlitCs = generateCustomShaderWGSL({
    mode: CustomShaderMode.MODIFY_MATERIAL,
    lightingModel: LightingModel.UNLIT,
    wgslFragmentShaderText:
      "fn czm_customFragmentMain(fsInput: czm_customFragmentInput, material: ptr<function, czm_customModelMaterial>) { (*material).diffuse = vec3<f32>(0.0, 0.5, 1.0); }",
  });
  const pbrCs = generateCustomShaderWGSL({
    mode: CustomShaderMode.MODIFY_MATERIAL,
    lightingModel: LightingModel.PBR,
    wgslFragmentShaderText:
      "fn czm_customFragmentMain(fsInput: czm_customFragmentInput, material: ptr<function, czm_customModelMaterial>) { (*material).diffuse = vec3<f32>(0.0, 0.5, 1.0); }",
  });
  assert.ok(
    unlitCs.wgsl.includes("const CZM_CUSTOM_SHADER_UNLIT: bool = true;"),
  );
  assert.ok(
    pbrCs.wgsl.includes("const CZM_CUSTOM_SHADER_UNLIT: bool = false;"),
  );
  assert.notEqual(unlitCs.classHash, pbrCs.classHash);

  const composed = composeModelColorShaderSource(
    makeComposeHost({
      _customShaderWGSL: unlitCs.wgsl,
      _customShaderClassHash: unlitCs.classHash,
    }),
    ShaderDefine.MODEL_HAS_WGSL_CUSTOM_SHADER | ShaderDefine.LOG_DEPTH,
    ShaderDefine.LOG_DEPTH,
  );
  const wgsl = preprocess(
    composed.fullSource,
    composed.effectiveDefines,
    0,
    composed.effectiveDefinesExt,
    composed.effectiveDefinesExt2,
  );
  assert.ok(
    wgsl.includes("CZM_CUSTOM_SHADER_UNLIT || hasFlag(flags, FLAG_IS_UNLIT)"),
  );
  await nagaTranslator.translate(wgsl, "fragment", "wgsl");
});

test("Wave 9D: GLSL CustomShader transpiles UniformType.SAMPLER_2D and validates in Naga v27", async () => {
  clearModelCustomShaderTranspileCache();
  const cs = {
    mode: CustomShaderMode.MODIFY_MATERIAL,
    lightingModel: LightingModel.PBR,
    uniforms: {
      u_time: { type: UniformType.FLOAT, value: 0.0 },
      u_stripes: { type: UniformType.SAMPLER_2D, value: {} },
    },
    fragmentShaderText: `
      void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {
        vec2 texCoord = fsInput.attributes.texCoord_0 + 0.1 * vec2(u_time, 0.0);
        material.diffuse = texture(u_stripes, texCoord).rgb;
      }
    `,
  };
  const entry = requestModelCustomShaderTranspile(cs);
  await entry.promise;
  assert.equal(entry.status, "ready", entry.error);
  assert.ok(entry.wgslFragment.includes("textureSampleLevel("));
  assert.ok(!/\btextureSample\s*\(/.test(entry.wgslFragment));
  assert.ok(!entry.wgslFragment.includes("@group(1) @binding(51)"));
  assert.ok(!entry.wgslFragment.includes("@group(1) @binding(55)"));

  const generated = generateCustomShaderWGSL({
    mode: cs.mode,
    lightingModel: cs.lightingModel,
    uniforms: cs.uniforms,
    wgslFragmentShaderText: entry.wgslFragment,
  });
  assert.equal(packUniformBuffer(generated.uboFields, cs).byteLength, 16);
  assert.ok(!generated.wgsl.includes("_czm_pad0: vec4<f32>"));
  const composed = composeModelColorShaderSource(
    makeComposeHost({
      _customShaderWGSL: generated.wgsl,
      _customShaderClassHash: generated.classHash,
    }),
    ShaderDefine.MODEL_HAS_WGSL_CUSTOM_SHADER | ShaderDefine.LOG_DEPTH,
    ShaderDefine.LOG_DEPTH,
  );
  const wgsl = preprocess(
    composed.fullSource,
    composed.effectiveDefines,
    0,
    composed.effectiveDefinesExt,
    composed.effectiveDefinesExt2,
  );
  await nagaTranslator.translate(wgsl, "fragment", "wgsl");
});
