import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build, transformSync } from "esbuild";
import {
  mkLaneTmp,
  removeLaneTmp,
} from "../../../../../Tools/lib/lane-tmp.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../../../..");
const engineSourceDir = path.join(repoRoot, "packages/engine/Source");
const engineSourcePrefix = pathToFileURL(engineSourceDir + path.sep).href;
const canonicalCesiumWasmGlueUrl = pathToFileURL(
  path.join(
    repoRoot,
    "packages/engine/Source/ThirdParty/Workers/cesium_wasm.js",
  ),
).href;
const mutantScratchDir = mkLaneTmp("wave7-mutants-", {
  laneName: process.env.CESIUM_LANE ?? "eldacar",
});
const mutantScratchPrefix = pathToFileURL(mutantScratchDir + path.sep).href;
let mutantSeq = 0;

if (typeof globalThis.GPUMapMode === "undefined") {
  globalThis.GPUMapMode = { READ: 1, WRITE: 2 };
}
if (typeof globalThis.GPUBufferUsage === "undefined") {
  globalThis.GPUBufferUsage = {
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
}
if (typeof globalThis.GPUTextureUsage === "undefined") {
  globalThis.GPUTextureUsage = {
    COPY_SRC: 1,
    COPY_DST: 2,
    TEXTURE_BINDING: 4,
    STORAGE_BINDING: 8,
    RENDER_ATTACHMENT: 16,
  };
}
if (typeof globalThis.GPUShaderStage === "undefined") {
  globalThis.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
}
if (typeof globalThis.GPUColorWrite === "undefined") {
  globalThis.GPUColorWrite = { RED: 1, GREEN: 2, BLUE: 4, ALPHA: 8, ALL: 15 };
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier.endsWith("ThirdParty/Workers/cesium_wasm.js") ||
      specifier.endsWith("ThirdParty\\Workers\\cesium_wasm.js")
    ) {
      return { url: canonicalCesiumWasmGlueUrl, shortCircuit: true };
    }
    const effectiveContext =
      context.parentURL?.startsWith(mutantScratchPrefix) &&
      !specifier.startsWith(".") &&
      !specifier.startsWith("/") &&
      !specifier.startsWith("file:") &&
      !specifier.startsWith("node:")
        ? { ...context, parentURL: import.meta.url }
        : context;
    try {
      return nextResolve(specifier, effectiveContext);
    } catch (err) {
      if (
        err?.code === "ERR_MODULE_NOT_FOUND" &&
        specifier.endsWith(".js") &&
        context.parentURL?.startsWith("file:")
      ) {
        const tsCandidate = new URL(
          `${specifier.slice(0, -3)}.ts`,
          context.parentURL,
        );
        if (existsSync(fileURLToPath(tsCandidate))) {
          return { url: tsCandidate.href, shortCircuit: true };
        }
      }
      throw err;
    }
  },
  load(url, context, nextLoad) {
    if (url.startsWith(engineSourcePrefix) && url.endsWith(".ts")) {
      const tsSource = readFileSync(fileURLToPath(url), "utf8");
      const { code } = transformSync(tsSource, {
        loader: "ts",
        format: "esm",
        target: "es2022",
      });
      return { format: "module", source: code, shortCircuit: true };
    }
    if (url.startsWith(engineSourcePrefix) && url.endsWith(".js")) {
      return nextLoad(url, { ...context, format: "module" });
    }
    return nextLoad(url, context);
  },
});

after(() => {
  removeLaneTmp(mutantScratchDir);
});

function createRecordingDevice(featureSet = ["shader-f16"]) {
  const features = new Set(featureSet);
  const renderPasses = [];
  const bufferWrites = [];
  const createdTextures = [];
  const createdShaderModules = [];
  let nextId = 1;
  const device = {
    features: { has: (name) => features.has(name) },
    limits: {
      maxSampledTexturesPerShaderStage: 32,
      maxSamplersPerShaderStage: 32,
      maxStorageBuffersPerShaderStage: 16,
      maxVertexBuffers: 16,
    },
    queue: {
      writeBuffer(buffer, offset, data, dataOffset = 0, size) {
        const view = ArrayBuffer.isView(data)
          ? new Uint8Array(
              data.buffer,
              data.byteOffset + dataOffset,
              size ?? data.byteLength - dataOffset,
            )
          : new Uint8Array(data, dataOffset, size);
        bufferWrites.push({ buffer, offset, bytes: view.slice() });
      },
      writeTexture() {},
      submit() {},
    },
    createShaderModule(desc) {
      const mod = {
        id: nextId++,
        label: desc?.label ?? "",
        code: desc?.code ?? "",
      };
      createdShaderModules.push(mod);
      return mod;
    },
    createBindGroupLayout: (d) => ({
      id: nextId++,
      label: d?.label ?? "",
      entries: d?.entries ?? [],
    }),
    createPipelineLayout: (d) => ({
      id: nextId++,
      label: d?.label ?? "",
      ...d,
    }),
    createRenderPipeline: (d) => ({
      id: nextId++,
      label: d?.label ?? "",
      ...d,
    }),
    createRenderPipelineAsync: async (d) => ({
      id: nextId++,
      label: d?.label ?? "",
      ...d,
    }),
    createBuffer(d) {
      return {
        id: nextId++,
        label: d?.label ?? "",
        size: d?.size ?? 0,
        usage: d?.usage ?? 0,
        destroy() {},
      };
    },
    createTexture(d) {
      const texId = nextId++;
      const tex = {
        id: texId,
        label: d?.label ?? "",
        size: d?.size,
        format: d?.format ?? "rgba16float",
        usage: d?.usage ?? 0,
        sampleCount: d?.sampleCount ?? 1,
        createView: (vd) => ({
          id: nextId++,
          textureId: texId,
          label: vd?.label ?? "",
          aspect: vd?.aspect ?? "all",
        }),
        destroy() {},
      };
      createdTextures.push(tex);
      return tex;
    },
    createSampler: (d) => ({ id: nextId++, label: d?.label ?? "" }),
    createBindGroup: (d) => ({
      id: nextId++,
      label: d?.label ?? "",
      entries: d?.entries ?? [],
    }),
    createCommandEncoder: () => ({
      beginRenderPass(d) {
        const rec = { label: d?.label ?? "", draws: 0 };
        return {
          setPipeline() {},
          setBindGroup() {},
          draw() {
            rec.draws++;
          },
          end() {
            renderPasses.push(rec);
          },
        };
      },
      finish: () => ({}),
    }),
  };
  return {
    device,
    renderPasses,
    bufferWrites,
    createdTextures,
    createdShaderModules,
  };
}

let nagaValidatorPromise = null;
function getNagaValidator() {
  if (!nagaValidatorPromise) {
    nagaValidatorPromise = (async () => {
      const nagaDir = path.join(
        repoRoot,
        "Tools/shader-pipeline/naga-wasm-tools",
      );
      const naga = await import(
        pathToFileURL(path.join(nagaDir, "naga_wasm_tools.js")).href
      );
      await naga.default({
        module_or_path: readFileSync(
          path.join(nagaDir, "naga_wasm_tools_bg.wasm"),
        ),
      });
      return naga;
    })();
  }
  return nagaValidatorPromise;
}

async function importEngineMutant(relFromEngineSource, mutateFn) {
  const absTarget = path.join(engineSourceDir, relFromEngineSource);
  // Mutant anchors are written with LF; a CRLF checkout is normalised first so
  // a multi-line anchor matches on every platform.
  const original = readFileSync(absTarget, "utf8").split("\r\n").join("\n");
  const mutated = mutateFn(original);
  assert.notEqual(
    mutated,
    original,
    `Mutant on ${relFromEngineSource} produced identical source`,
  );
  const outFile = path.join(
    mutantScratchDir,
    `mutant-${++mutantSeq}-${path.basename(relFromEngineSource)}.mjs`,
  );
  await build({
    stdin: {
      contents: mutated,
      resolveDir: path.dirname(absTarget),
      sourcefile: absTarget,
      loader: absTarget.endsWith(".ts") ? "ts" : "js",
    },
    bundle: true,
    packages: "external",
    format: "esm",
    platform: "neutral",
    target: "es2022",
    outfile: outFile,
    plugins: [
      {
        name: "resolve-ts-and-wasm",
        setup(b) {
          b.onResolve({ filter: /cesium_wasm\.js$/ }, () => ({
            path: canonicalCesiumWasmGlueUrl,
            external: true,
          }));
          b.onResolve({ filter: /^\..*\.js$/ }, (args) => {
            const tsPath = path.resolve(
              args.resolveDir,
              `${args.path.slice(0, -3)}.ts`,
            );
            if (existsSync(tsPath)) {
              return { path: tsPath };
            }
            return null;
          });
        },
      },
    ],
  });
  return import(pathToFileURL(outFile).href);
}

function readWgsl(relPath) {
  return readFileSync(
    path.join(engineSourceDir, "Shaders/WebGPU", relPath),
    "utf8",
  );
}

describe("Wave 7: Global Planetary Octree & OSS MIT Upgrades", () => {
  it("A1: Naga WASM validates all Wave 7 WGSL shaders across f32, f16, and specialization axes", async () => {
    const naga = await getNagaValidator();
    const { preprocess } =
      await import("../../../Source/Renderer/WebGPU/WebGPUShaderPreprocessor.js");
    const { ShaderDefine, ShaderDefineHi, ShaderDefineExt } =
      await import("../../../Source/Renderer/WebGPU/WebGPUShaderDefines.js");

    const assertValid = (label, code) => {
      assert.doesNotThrow(
        () => naga.validate_wgsl(code),
        `${label} must validate cleanly under Naga`,
      );
    };

    const fsrRaw = readWgsl("PostProcess/FidelityFXUpscale.wgsl");
    assertValid("FidelityFXUpscale (f32)", preprocess(fsrRaw, 0, 0, 0));
    assertValid(
      "FidelityFXUpscale (f16)",
      preprocess(fsrRaw, 0, 0, ShaderDefineExt.SHADER_F16),
    );

    assertValid(
      "Tonemapping (f32)",
      preprocess(readWgsl("PostProcess/Tonemapping.wgsl"), 0),
    );
    assertValid(
      "Tonemapping (f16)",
      preprocess(
        readWgsl("PostProcess/Tonemapping.wgsl"),
        0,
        0,
        ShaderDefineExt.SHADER_F16,
      ),
    );
    assertValid(
      "ColorGrading (f32)",
      preprocess(readWgsl("PostProcess/ColorGrading.wgsl"), 0),
    );
    assertValid(
      "ColorGrading (f16)",
      preprocess(
        readWgsl("PostProcess/ColorGrading.wgsl"),
        0,
        0,
        ShaderDefineExt.SHADER_F16,
      ),
    );
    assertValid(
      "ScreenSpaceReflections (f32)",
      preprocess(readWgsl("PostProcess/ScreenSpaceReflections.wgsl"), 0),
    );
    assertValid(
      "ScreenSpaceReflections (f16)",
      preprocess(
        readWgsl("PostProcess/ScreenSpaceReflections.wgsl"),
        0,
        0,
        ShaderDefineExt.SHADER_F16,
      ),
    );

    assertValid(
      "OceanInitialSpectrum",
      preprocess(readWgsl("Ocean/OceanInitialSpectrum.wgsl"), 0),
    );
    assertValid(
      "OceanFoamAdvect",
      preprocess(readWgsl("Ocean/OceanFoamAdvect.wgsl"), 0),
    );
    const oceanSurf = readWgsl("Ocean/OceanSurface.wgsl");
    assertValid(
      "OceanSurface (f32)",
      preprocess(oceanSurf, ShaderDefine.LOG_DEPTH, 0, 0),
    );
    assertValid(
      "OceanSurface (CDLOD)",
      preprocess(
        oceanSurf,
        ShaderDefine.LOG_DEPTH,
        0,
        ShaderDefineExt.OCEAN_ELLIPSOIDAL_CDLOD,
      ),
    );

    const globeRaw = readWgsl("Globe/GlobeTerrain.wgsl");
    assertValid(
      "GlobeTerrain (GLOBE_SURFACE_WEATHERING)",
      preprocess(
        globeRaw,
        ShaderDefine.LOG_DEPTH,
        ShaderDefineHi.ENHANCED_OCEAN,
        ShaderDefineExt.GLOBE_SURFACE_WEATHERING,
      ),
    );
    assertValid(
      "GlobeTerrain (GLOBE_SURFACE_WEATHERING + WATER_TOROIDAL_CLIPMAP)",
      preprocess(
        globeRaw,
        ShaderDefine.LOG_DEPTH,
        ShaderDefineHi.ENHANCED_OCEAN,
        ShaderDefineExt.GLOBE_SURFACE_WEATHERING |
          ShaderDefineExt.WATER_TOROIDAL_CLIPMAP,
      ),
    );

    assertValid(
      "CloudUpscale",
      preprocess(readWgsl("Environment/CloudUpscale.wgsl"), 0),
    );

    const cloudChunks =
      "CloudDensityDomain CloudMarchSampling CloudSolarLighting CloudAerialTransport CloudAirLight CloudDensityFormation CloudDensityMoments CloudMaterialFlow CloudWeatherTransition CloudWeatherMaterial CloudWeatherVertical CloudPopulationWeather CloudPopulationLighting CloudPopulationMarch CloudSpatialOccupancy CloudWeatherVolumeBounds CloudDensityCache CloudPrimaryDensity CloudLightingBudget CloudDeepShadow CloudDirectionalLighting CloudRayEllipsoid CloudRealizedPreviewDensity CloudRealizedPreviewView CloudRealizedPreviewShadow ProceduralClouds CloudLightMarch CloudDeckResolve CloudViewIntegration"
        .split(" ")
        .map((name) => readWgsl(`Environment/${name}.wgsl`))
        .join("\n");

    assertValid(
      "ProceduralClouds (CLOUD_SINGLE_DECK_FULL + CLOUD_REVERSE_Z_DEPTH)",
      preprocess(
        cloudChunks,
        0,
        ShaderDefineHi.CLOUD_NOISE_BAKED_ONLY |
          ShaderDefineHi.CLOUD_MORPHOLOGY_BASE_ONLY,
        ShaderDefineExt.CLOUD_SINGLE_DECK_FULL |
          ShaderDefineExt.CLOUD_REVERSE_Z_DEPTH,
      ),
    );
    assertValid(
      "ProceduralClouds (CLOUD_REALIZED_PREVIEW + CLOUD_REVERSE_Z_DEPTH)",
      preprocess(
        cloudChunks,
        0,
        ShaderDefineHi.CLOUD_NOISE_BAKED_ONLY |
          ShaderDefineHi.CLOUD_MORPHOLOGY_BASE_ONLY |
          ShaderDefineHi.CLOUD_LIGHTING_PREVIEW,
        ShaderDefineExt.CLOUD_SINGLE_DECK_PREVIEW |
          ShaderDefineExt.CLOUD_REALIZED_PREVIEW |
          ShaderDefineExt.CLOUD_REVERSE_Z_DEPTH,
      ),
    );
  });

  it("B1: WaterRegionCollection & ToroidalHydroHelpers support ECEF octree indexing, antimeridian wrap, polar caps, and 3D elevation", async () => {
    const { WaterRegionCollection, WaterType } =
      await import("../../../Source/Scene/WaterRegionCollection.js");
    const { appendToroidalWaterRegionPolygons } =
      await import("../../../Source/Scene/ToroidalHydroHelpers.js");

    const deg = (d) => (d * Math.PI) / 180.0;
    const regions = new WaterRegionCollection();
    for (let i = 0; i < 18; i++) {
      const lon = -160 + i * 16;
      regions.add({
        id: `lake-${i}`,
        west: deg(lon),
        south: deg(-20),
        east: deg(lon + 4),
        north: deg(-16),
        waterType: WaterType.LAKE,
      });
    }
    regions.add({
      id: "fiji-antimeridian",
      west: deg(172),
      south: deg(-22),
      east: deg(-172),
      north: deg(-12),
      waterType: WaterType.SEA,
    });
    regions.add({
      id: "arctic-cap",
      west: deg(-180),
      south: deg(84),
      east: deg(180),
      north: deg(90),
      waterType: WaterType.OCEAN,
    });
    regions.add({
      id: "titicaca-high",
      west: deg(-70.2),
      south: deg(-16.6),
      east: deg(-68.5),
      north: deg(-15.1),
      minElevationMeters: 3700,
      maxElevationMeters: 3900,
      waterType: WaterType.LAKE,
    });
    regions.add({
      id: "subterranean-basin",
      west: deg(-70.2),
      south: deg(-16.6),
      east: deg(-68.5),
      north: deg(-15.1),
      minElevationMeters: -500,
      maxElevationMeters: -300,
      waterType: WaterType.HYPERSALINE_LAKE,
    });

    assert.equal(
      regions.intersectsRectangle({
        west: deg(-178),
        south: deg(-19),
        east: deg(-175),
        north: deg(-15),
      }),
      true,
    );
    assert.notEqual(regions._octreeRoot, null);

    const fijiSlices = regions
      .queryRectangle({
        west: deg(-180),
        south: deg(-25),
        east: deg(180),
        north: deg(-10),
      })
      .filter((r) => r.id === "fiji-antimeridian");
    assert.equal(fijiSlices.length, 2);
    assert.ok(fijiSlices.every((s) => s.west <= s.east));

    assert.equal(
      regions.evaluateAtCartographic(deg(45), deg(88.5))?.id,
      "arctic-cap",
    );
    assert.equal(
      regions.evaluateAtCartographic(deg(-69.3), deg(-15.8), 3812)?.id,
      "titicaca-high",
    );
    assert.equal(
      regions.evaluateAtCartographic(deg(-69.3), deg(-15.8), -410)?.id,
      "subterranean-basin",
    );
    assert.equal(
      regions.evaluateAtCartographic(deg(-69.3), deg(-15.8), 1200),
      undefined,
    );

    const toroidalPolys = [];
    appendToroidalWaterRegionPolygons(
      regions,
      { west: deg(-180), south: deg(-25), east: deg(180), north: deg(-10) },
      toroidalPolys,
      undefined,
    );
    assert.ok(toroidalPolys.length >= 2);
  });

  it("B2: EllipsoidalOceanQuadtree, autoWholeEarthCdlod, CloudOctreeIndex, and WebGPUCloudRenderer preserve global octree culling & motion vectors", async () => {
    const Cartesian3 = (await import("../../../../core/Source/Cartesian3.js"))
      .default;
    const CullingVolume = (
      await import("../../../../core/Source/CullingVolume.js")
    ).default;
    const Cartesian4 = (await import("../../../../core/Source/Cartesian4.js"))
      .default;
    const { EllipsoidalOceanQuadtree } =
      await import("../../../Source/Scene/EllipsoidalOceanQuadtree.js");
    const { resolveEffectiveWholeEarthCdlod } =
      await import("../../../Source/Scene/OceanCdlodHelper.js");
    const { CloudOctreeIndex } =
      await import("../../../Source/Scene/CloudOctreeIndex.js");
    const { buildCloudWeatherOctree } =
      await import("../../../Source/Scene/Weather/CloudWeatherOctree.js");

    const qt = new EllipsoidalOceanQuadtree({ maxLevel: 5, maxLeaves: 128 });
    const camAntimeridian = Cartesian3.fromDegrees(-179.8, 0.0, 12000.0);
    const leaves = qt.selectNodes({
      cameraPositionWC: camAntimeridian,
      viewportHeight: 1080,
      sseThreshold: 12,
    });
    assert.ok(leaves.length > 0);
    const hitLeaf = qt.queryLeafAtCartographic((-179.8 * Math.PI) / 180.0, 0.0);
    assert.ok(hitLeaf !== undefined);
    const sphereLeaves = qt.queryLeavesInSphere(camAntimeridian, 250000.0);
    assert.ok(sphereLeaves.length > 0);
    assert.notEqual(qt._leafOctree, null);

    // Multi-frame WASM-active invalidation check (Glorfindel-B3): when
    // wasmBridge.wasmReady is true (HTTP/HTTPS pages), selectNodes returns
    // wasmLeaves early and must invalidate _leafOctree on camera motion and destroy().
    const qtWasmBacking = new EllipsoidalOceanQuadtree({
      maxLevel: 5,
      maxLeaves: 128,
    });
    const qtWasm = new EllipsoidalOceanQuadtree({
      maxLevel: 5,
      maxLeaves: 128,
    });
    qtWasm._wasmBridge = {
      wasmReady: true,
      cullChildLevel: () => null,
      buildAndPackLeaves: (...args) =>
        qtWasmBacking.selectNodes({
          cameraPositionWC: args[1].cameraPosWC,
          viewportHeight: 1080,
          sseThreshold: 12,
        }),
      destroy: () => {},
    };
    qtWasm.selectNodes({
      cameraPositionWC: Cartesian3.fromDegrees(0.0, 0.0, 8000.0),
      viewportHeight: 1080,
      sseThreshold: 12,
    });
    const eqLeaf = qtWasm.queryLeafAtCartographic(0.0, 0.0);
    assert.ok(eqLeaf !== undefined);
    const octreeFrame1 = qtWasm._leafOctree;
    assert.notEqual(octreeFrame1, null);
    const camNorthAtlantic = Cartesian3.fromDegrees(-30.0, 50.0, 8000.0);
    const wasmFrame2Leaves = qtWasm.selectNodes({
      cameraPositionWC: camNorthAtlantic,
      viewportHeight: 1080,
      sseThreshold: 12,
    });
    assert.equal(qtWasm._leafOctree, null);
    const atlLeaf = qtWasm.queryLeafAtCartographic(
      (-30.0 * Math.PI) / 180.0,
      (50.0 * Math.PI) / 180.0,
    );
    assert.ok(atlLeaf !== undefined);
    assert.ok(
      wasmFrame2Leaves.includes(atlLeaf),
      "WASM selectNodes must rebuild _leafOctree from Frame 2 leaves",
    );
    assert.notEqual(qtWasm._leafOctree, octreeFrame1);
    qtWasm.destroy();
    assert.equal(qtWasm._leafOctree, null);
    assert.equal(qtWasm.activeLeaves.length, 0);

    const primState = {
      _wholeEarthCdlod: false,
      _autoWholeEarthCdlod: true,
      _effectiveWholeEarthCdlod: false,
    };
    assert.equal(resolveEffectiveWholeEarthCdlod(primState, 3500.0), false);
    assert.equal(resolveEffectiveWholeEarthCdlod(primState, 9000.0), true);
    assert.equal(resolveEffectiveWholeEarthCdlod(primState, 7000.0), true);
    assert.equal(resolveEffectiveWholeEarthCdlod(primState, 5000.0), false);

    const clouds = [];
    for (let i = 0; i < 80; i++) {
      const pos =
        i < 40
          ? new Cartesian3(6380000 + i * 100, i * 50, 0)
          : new Cartesian3(-6380000 - i * 100, -i * 50, 0);
      clouds.push({
        show: true,
        position: pos,
        maximumSize: new Cartesian3(250, 150, 200),
        scale: new Cartesian3(20, 12, 1),
      });
    }
    const cloudIndex = new CloudOctreeIndex();
    cloudIndex.sync(clouds, true);
    assert.equal(cloudIndex.isOctreeActive, true);
    const halfSpaceFrustum = new CullingVolume([
      new Cartesian4(1, 0, 0, 0),
      new Cartesian4(1, 0, 0, 1e9),
      new Cartesian4(0, 1, 0, 1e9),
      new Cartesian4(0, -1, 0, 1e9),
      new Cartesian4(0, 0, 1, 1e9),
      new Cartesian4(0, 0, -1, 1e9),
    ]);
    const visible = cloudIndex.collectVisibleIndices(clouds, halfSpaceFrustum);
    assert.equal(visible.length, 40);
    assert.deepEqual(visible, [...Array(40).keys()]);

    // Same-frame buildCloudInstanceBuffer + selectActiveCloudInstanceStream with
    // hasDirtyEdits === true across Frame 1 -> Frame 2 must preserve Frame 1's
    // encoded split positions in prevInstanceData (Glorfindel-N1).
    const EncodedCartesian3 = (
      await import("../../../../core/Source/EncodedCartesian3.js")
    ).default;
    const { buildCloudInstanceBuffer, selectActiveCloudInstanceStream } =
      await import("../../../Source/Renderer/WebGPU/WebGPUCloudResourcesAndVelocity.js");
    const recCloud = createRecordingDevice([]);
    const mockCollection = {
      _clouds: clouds,
      length: clouds.length,
      cull: true,
      _octreeIndex: cloudIndex,
    };
    const cloudCache = {
      instanceBuffer: null,
      instanceCount: 0,
      instanceData: null,
      prevInstanceData: null,
    };
    const posFrame1 = new Cartesian3(6380000, 0, 0);
    clouds[0].position = posFrame1;
    const built1 = buildCloudInstanceBuffer(recCloud.device, mockCollection, 1);
    cloudCache.instanceBuffer = built1.buffer;
    cloudCache.instanceCount = built1.count;
    cloudCache.instanceData = built1.instanceData;
    selectActiveCloudInstanceStream(
      recCloud.device,
      mockCollection,
      { cullingVolume: halfSpaceFrustum, frameNumber: 1 },
      cloudCache,
      true,
    );
    const posFrame2 = new Cartesian3(6382500, 1400, -900);
    clouds[0].position = posFrame2;
    cloudIndex.sync(clouds, true);
    const built2 = buildCloudInstanceBuffer(recCloud.device, mockCollection, 2);
    cloudCache.instanceBuffer = built2.buffer;
    cloudCache.instanceCount = built2.count;
    cloudCache.instanceData = built2.instanceData;
    selectActiveCloudInstanceStream(
      recCloud.device,
      mockCollection,
      { cullingVolume: halfSpaceFrustum, frameNumber: 2 },
      cloudCache,
      true,
    );
    const enc1 = EncodedCartesian3.fromCartesian(posFrame1);
    const enc2 = EncodedCartesian3.fromCartesian(posFrame2);
    assert.ok(
      Math.abs(cloudCache.compactedStagingData[0] - Math.fround(enc2.high.x)) <=
        1e-5 &&
        Math.abs(
          cloudCache.compactedStagingData[3] - Math.fround(enc2.low.x),
        ) <= 1e-4,
    );
    assert.ok(
      Math.abs(cloudCache.prevInstanceData[0] - Math.fround(enc1.high.x)) <=
        1e-5 &&
        Math.abs(cloudCache.prevInstanceData[3] - Math.fround(enc1.low.x)) <=
          1e-4,
      "prevInstanceData must retain Frame 1 split position even after buildCloudInstanceBuffer ran on Frame 2",
    );

    const weatherRgba = new Uint8Array(8 * 8 * 4);
    for (let i = 0; i < 64; i++) {
      weatherRgba[i * 4] = 220;
      weatherRgba[i * 4 + 2] = i === 9 ? 16 : 200;
    }
    const oct = buildCloudWeatherOctree(weatherRgba, 8, 8, {
      equatorialRadius: 6378137,
      polarRadius: 6356752.3142,
      bottom: 1500,
      top: 4000,
      tightBounds: true,
      baseHeightStrength: 1.0,
      blockSize: 4,
    });
    assert.ok(oct.nodes.length >= 1);
    assert.ok(oct.regions.length >= 1);
  });

  it("C1: Hasselmann ocean spreading, whole-stop pre-exposure, Purkinje shift, and Oklab grading satisfy exact physical invariants", async () => {
    const { normalizeOceanSpectrumModel } =
      await import("../../../Source/Scene/OceanTideAtlasHelper.js");
    const {
      computeScenePreExposure,
      evaluateMesopicPurkinjeShift,
      evaluateOklabBcs,
      linearSrgbToOklab,
    } = await import("../../../Source/Scene/ScenePreExposure.js");
    const { encodeColorGradingModeFlag, packColorGradingUniforms } =
      await import("../../../Source/Renderer/WebGPU/WebGPUPostProcessSinglePassStages.js");

    assert.equal(normalizeOceanSpectrumModel("hasselmann"), "hasselmann");
    assert.equal(normalizeOceanSpectrumModel("jonswap"), "jonswap");
    assert.equal(normalizeOceanSpectrumModel("invalid"), undefined);

    const pre = computeScenePreExposure({
      enabled: true,
      averageLuminance: 0.0005,
    });
    assert.equal(pre.enabled, true);
    assert.ok(pre.preExposureStops > 0);
    assert.equal(pre.preExposureScale * pre.preExposureInvScale, 1.0);
    assert.equal(Math.log2(pre.preExposureScale) % 1, 0);

    const daylight = evaluateMesopicPurkinjeShift([0.6, 0.4, 0.2], 1.0, 0.8);
    assert.deepEqual(daylight, [0.6, 0.4, 0.2]);

    const starlight = evaluateMesopicPurkinjeShift(
      [0.002, 0.002, 0.002],
      1.0,
      0.8,
    );
    assert.ok(starlight[0] >= 0 && starlight[1] >= 0 && starlight[2] >= 0);
    assert.ok(
      starlight[2] > starlight[0],
      "Mesopic Purkinje rod shift must weight blue above red in scotopic light",
    );

    const baseRgb = [0.45, 0.32, 0.28];
    const baseLab = linearSrgbToOklab(baseRgb[0], baseRgb[1], baseRgb[2]);
    const baseHue = Math.atan2(baseLab[2], baseLab[1]);
    const boostedRgb = evaluateOklabBcs(baseRgb, 0.0, 1.0, 1.35);
    const boostedLab = linearSrgbToOklab(
      boostedRgb[0],
      boostedRgb[1],
      boostedRgb[2],
    );
    const boostedHue = Math.atan2(boostedLab[2], boostedLab[1]);
    assert.ok(Math.abs(boostedHue - baseHue) < 1e-5);

    const u = packColorGradingUniforms({
      brightness: 0.1,
      contrast: 1.1,
      saturation: 1.25,
      oklabGrading: true,
    });
    assert.equal(u.length, 20);
    assert.equal(u[7], 0);
    assert.equal(encodeColorGradingModeFlag(true, true), -1.0);
    assert.equal(encodeColorGradingModeFlag(false, true), -2.0);
  });

  it("C2: GlobeSurfaceWeathering, FidelityFX EASU+RCAS, direct Reverse-Z cloud depth, and getOrPreprocessWgsl memoization work end-to-end", async () => {
    const {
      resolveGlobeSurfaceWeathering,
      evaluateMikkelsenHexWeights,
      evaluateLeknerDorfWetAlbedo,
      evaluateAiryRainbowCosineLobe,
    } = await import("../../../Source/Scene/GlobeSurfaceWeathering.js");
    const { WebGPUFSRUpscaler, evaluateFidelityFXRcas5Tap } =
      await import("../../../Source/Renderer/WebGPU/WebGPUFSRUpscaler.js");
    const PostProcessStageLibrary = (
      await import("../../../Source/Scene/PostProcessStageLibrary.js")
    ).default;
    const { WebGPURenderTarget } =
      await import("../../../Source/Renderer/WebGPU/WebGPURenderTarget.js");
    const { registerDeviceDepthConfig } =
      await import("../../../Source/Renderer/WebGPU/WebGPUDeviceInvalidationBus.js");
    const { WebGPUShaderModuleCache } =
      await import("../../../Source/Renderer/WebGPU/WebGPUShaderModuleCache.js");
    const { ShaderDefine, ShaderDefineExt, ShaderSourceId } =
      await import("../../../Source/Renderer/WebGPU/WebGPUShaderDefines.js");
    const { initialCloudMarchRecipe } =
      await import("../../../Source/Renderer/WebGPU/WebGPUCloudMarchRecipe.js");

    assert.equal(resolveGlobeSurfaceWeathering({}, {}).active, false);
    const activeWeathering = resolveGlobeSurfaceWeathering(
      { surfaceWetness: 0.7, rainbowStrength: 0.45 },
      { context: { _weatherCache: { snowCover: 0.55 } } },
    );
    assert.equal(activeWeathering.active, true);
    assert.equal(activeWeathering.snowCover, 0.55);
    assert.equal(activeWeathering.wetness, 0.7);
    assert.equal(activeWeathering.rainbowStrength, 0.45);
    const weatherRainbowOnly = resolveGlobeSurfaceWeathering(
      {},
      { atmosphericConditions: { weather: { rainbowStrength: 0.65 } } },
    );
    assert.equal(weatherRainbowOnly.active, true);
    assert.equal(weatherRainbowOnly.rainbowStrength, 0.65);

    let totalHexTaps = 0;
    const gridN = 20;
    for (let iy = 0; iy < gridN; iy++) {
      for (let ix = 0; ix < gridN; ix++) {
        const hw = evaluateMikkelsenHexWeights(
          (ix + 0.5) / gridN,
          (iy + 0.5) / gridN,
        );
        const sum = hw.weights[0] + hw.weights[1] + hw.weights[2];
        assert.ok(Math.abs(sum - 1.0) < 1e-6);
        totalHexTaps += hw.activeTaps;
      }
    }
    const meanTaps = totalHexTaps / (gridN * gridN);
    assert.ok(
      meanTaps < 1.85,
      `Expected < 1.85 mean hex taps, got ${meanTaps}`,
    );

    const dry = [0.5, 0.45, 0.38];
    const wet = evaluateLeknerDorfWetAlbedo(dry, 0.85, 0.96);
    assert.ok(wet[0] < dry[0] && wet[1] < dry[1] && wet[2] < dry[2]);

    const primaryPeak = evaluateAiryRainbowCosineLobe(
      Math.cos((42 * Math.PI) / 180),
      1.0,
    );
    const offAngle = evaluateAiryRainbowCosineLobe(
      Math.cos((20 * Math.PI) / 180),
      1.0,
    );
    assert.ok(primaryPeak[0] + primaryPeak[1] + primaryPeak[2] > 0.8);
    assert.ok(offAngle[0] + offAngle[1] + offAngle[2] < 0.02);

    const rcasOut = evaluateFidelityFXRcas5Tap(
      [0.1, 0.1, 0.1],
      [0.1, 0.1, 0.1],
      [0.1, 0.1, 0.1],
      [0.9, 0.9, 0.9],
      [0.85, 0.85, 0.85],
      0.2,
    );
    assert.ok(rcasOut.every((c) => Number.isFinite(c) && c >= 0 && c <= 65000));

    const { device, renderPasses, createdTextures, createdShaderModules } =
      createRecordingDevice(["shader-f16"]);
    const upscaler = new WebGPUFSRUpscaler();
    upscaler.initialize(
      device,
      1920,
      1080,
      "rgba16float",
      { sharpness: 0.25 },
      true,
    );
    assert.ok(createdShaderModules[0].code.includes("enable f16;"));
    const enc = device.createCommandEncoder();
    upscaler.execute(enc, { id: 900 }, { id: 901 }, 1280, 720);
    assert.equal(renderPasses.length, 2);
    assert.equal(renderPasses[0].label, "FidelityFX EASU pass");
    assert.equal(renderPasses[1].label, "FidelityFX RCAS pass");
    upscaler.destroy();

    const glStage = PostProcessStageLibrary.createFidelityFXStage({
      sharpness: 0.3,
    });
    assert.equal(glStage.name, "czm_fidelityfx_upscale");
    assert.equal(glStage.uniforms.sharpness, 0.3);

    registerDeviceDepthConfig(device, {
      depthFormat: "depth32float-stencil8",
      reverseZ: true,
    });
    const texCountBefore = createdTextures.length;
    const passCountBefore = renderPasses.length;
    const rt = new WebGPURenderTarget(device, {
      name: "Wave7SceneRT",
      width: 1280,
      height: 720,
      colorFormats: ["rgba16float"],
      depthStencilFormat: "depth32float-stencil8",
      sampleCount: 1,
      depthSamplable: true,
    });
    const texAfterInit = createdTextures.length;
    assert.equal(texAfterInit - texCountBefore, 2);
    const directDepthView = rt.resolveCloudDepth(
      device.createCommandEncoder(),
      0.1,
      1.0e8,
      false,
      true,
    );
    assert.equal(directDepthView?.__isDirectReverseZCloudDepth, true);
    assert.equal(createdTextures.length, texAfterInit);
    assert.equal(renderPasses.length, passCountBefore);

    const recipe = initialCloudMarchRecipe({}, 2500, "bgra8unorm", {
      reverseZDepth: true,
      singleDeckFull: true,
    });
    assert.equal(
      recipe?.definesExt,
      ShaderDefineExt.CLOUD_SINGLE_DECK_FULL |
        ShaderDefineExt.CLOUD_REVERSE_Z_DEPTH,
    );

    const modCache = new WebGPUShaderModuleCache(device);
    const sampleWgsl =
      "//>>ifdef LOG_DEPTH\nconst K: f32 = 1.0;\n//>>else\nconst K: f32 = 0.0;\n//>>endif\n@fragment fn fragmentMain() -> @location(0) vec4<f32> { return vec4<f32>(K); }";
    const firstWgsl = modCache.getOrPreprocessWgsl(
      ShaderSourceId.GLOBE_TERRAIN,
      sampleWgsl,
      ShaderDefine.LOG_DEPTH,
    );
    const secondWgsl = modCache.getOrPreprocessWgsl(
      ShaderSourceId.GLOBE_TERRAIN,
      sampleWgsl,
      ShaderDefine.LOG_DEPTH,
    );
    assert.equal(firstWgsl, secondWgsl);
    assert.ok(firstWgsl.includes("const K: f32 = 1.0;"));
    modCache.destroy();
  });

  it("D1-D8 INERTNESS MUTANTS: making any of the 8 Wave 7 runtime gates unreachable turns its behavioral assertion RED", async () => {
    const deg = (d) => (d * Math.PI) / 180.0;

    // Mutant D1: WaterRegionCollection octree child descent made unreachable
    const mutWater = await importEngineMutant(
      "Scene/WaterRegionCollection.ts",
      (s) =>
        s.replaceAll(
          "if (!node.isLeaf && node.children) {",
          "if (false && !node.isLeaf && node.children) {",
        ),
    );
    const mutRegions = new mutWater.WaterRegionCollection();
    for (let i = 0; i < 40; i++) {
      const lon = -170 + i * 8;
      mutRegions.add({
        id: `r-${i}`,
        west: deg(lon),
        south: deg(-5),
        east: deg(lon + 0.1),
        north: deg(-4.9),
      });
    }
    const foundAll = mutRegions.queryRectangle({
      west: deg(-180),
      south: deg(-10),
      east: deg(180),
      north: deg(10),
    });
    assert.ok(
      foundAll.length < 40,
      "D1 mutant must fail to collect child octree regions when descent is unreachable",
    );

    // Mutant D2: CloudOctreeIndex culling gate bypassed
    const Cartesian3 = (await import("../../../../core/Source/Cartesian3.js"))
      .default;
    const CullingVolume = (
      await import("../../../../core/Source/CullingVolume.js")
    ).default;
    const Cartesian4 = (await import("../../../../core/Source/Cartesian4.js"))
      .default;
    const mutCloudOct = await importEngineMutant(
      "Scene/CloudOctreeIndex.ts",
      (s) =>
        s.replace(
          "if (this._root === null || !defined(cullingVolume)) {",
          "if (true || this._root === null || !defined(cullingVolume)) {",
        ),
    );
    const mutIdx = new mutCloudOct.CloudOctreeIndex();
    const testClouds = [...Array(72).keys()].map((i) => ({
      show: true,
      position: new Cartesian3(i < 36 ? 6380000 : -6380000, 0, 0),
      maximumSize: new Cartesian3(100, 100, 100),
      scale: new Cartesian3(20, 12, 1),
    }));
    mutIdx.sync(testClouds, true);
    const mutVis = mutIdx.collectVisibleIndices(
      testClouds,
      new CullingVolume([
        new Cartesian4(1, 0, 0, 0),
        new Cartesian4(1, 0, 0, 1e9),
        new Cartesian4(0, 1, 0, 1e9),
        new Cartesian4(0, -1, 0, 1e9),
        new Cartesian4(0, 0, 1, 1e9),
        new Cartesian4(0, 0, -1, 1e9),
      ]),
    );
    assert.notEqual(
      mutVis.length,
      36,
      "D2 mutant must fail frustum culling when octree traversal is bypassed",
    );

    // Mutant D3: ScenePreExposure Purkinje shift made unreachable
    const mutPre = await importEngineMutant("Scene/ScenePreExposure.ts", (s) =>
      s.replace("if (photopicY >= 0.04) {", "if (true || photopicY >= 0.04) {"),
    );
    const mutPurkinje = mutPre.evaluateMesopicPurkinjeShift(
      [0.002, 0.002, 0.002],
      1.0,
      0.8,
    );
    assert.equal(
      mutPurkinje[2] > mutPurkinje[0],
      false,
      "D3 mutant must leave scotopic RGB unshifted when Purkinje branch is unreachable",
    );

    // Mutant D4: GlobeSurfaceWeathering activation made unreachable
    const mutWeathering = await importEngineMutant(
      "Scene/GlobeSurfaceWeathering.ts",
      (s) =>
        s.replace(
          "if (snowCover <= 1.0e-5 && wetness <= 1.0e-5 && rainbowStrength <= 1.0e-5) {",
          "if (true || (snowCover <= 1.0e-5 && wetness <= 1.0e-5 && rainbowStrength <= 1.0e-5)) {",
        ),
    );
    assert.equal(
      mutWeathering.resolveGlobeSurfaceWeathering({ snowCover: 0.9 }, {})
        .active,
      false,
      "D4 mutant must keep surface weathering inactive when return is unreachable",
    );

    // Mutant D5: WebGPUFSRUpscaler RCAS pass made unreachable
    const mutFsr = await importEngineMutant(
      "Renderer/WebGPU/WebGPUFSRUpscaler.ts",
      (s) => s.replace("if (!runRcas) {", "if (true || !runRcas) {"),
    );
    const rec5 = createRecordingDevice(["shader-f16"]);
    const fsrInst = new mutFsr.WebGPUFSRUpscaler();
    fsrInst.initialize(rec5.device, 1920, 1080, "rgba16float", {
      rcasEnabled: true,
    });
    fsrInst.execute(
      rec5.device.createCommandEncoder(),
      { id: 1 },
      { id: 2 },
      960,
      540,
    );
    assert.notEqual(
      rec5.renderPasses.length,
      2,
      "D5 mutant must skip RCAS pass when _rcasEnabled branch is unreachable",
    );

    // Mutant D6: WebGPURenderTarget direct Reverse-Z fastpath made unreachable
    const mutRtMod = await importEngineMutant(
      "Renderer/WebGPU/WebGPURenderTarget.ts",
      (s) =>
        s.replace("allowDirectReverseZ &&", "false && allowDirectReverseZ &&"),
    );
    const { registerDeviceDepthConfig } =
      await import("../../../Source/Renderer/WebGPU/WebGPUDeviceInvalidationBus.js");
    const rec6 = createRecordingDevice([]);
    registerDeviceDepthConfig(rec6.device, {
      depthFormat: "depth32float-stencil8",
      reverseZ: true,
    });
    const mutRt = new mutRtMod.WebGPURenderTarget(rec6.device, {
      name: "MutRT",
      width: 640,
      height: 360,
      colorFormats: ["rgba16float"],
      depthStencilFormat: "depth32float-stencil8",
      sampleCount: 1,
      depthSamplable: true,
    });
    const view6 = mutRt.resolveCloudDepth(
      rec6.device.createCommandEncoder(),
      0.1,
      1.0e8,
      false,
      true,
    );
    assert.notEqual(
      view6?.__isDirectReverseZCloudDepth,
      true,
      "D6 mutant must allocate fallback r32float depth when direct Reverse-Z is unreachable",
    );

    // Mutant D7: WebGPUShaderModuleCache getOrPreprocessWgsl memoization made unreachable
    const mutCacheMod = await importEngineMutant(
      "Renderer/WebGPU/WebGPUShaderModuleCache.ts",
      (s) =>
        s.replace(
          "if (existing !== undefined && existing.source === source) {",
          "if (false && existing !== undefined && existing.source === source) {",
        ),
    );
    const rec7 = createRecordingDevice([]);
    const mutCache = new mutCacheMod.WebGPUShaderModuleCache(rec7.device);
    mutCache._preprocessed.set("1", {
      source: "fn f() {}",
      processed: "// SENTINEL_MEMOIZED",
    });
    const out7 = mutCache.getOrPreprocessWgsl(1, "fn f() {}", 0);
    assert.notEqual(
      out7,
      "// SENTINEL_MEMOIZED",
      "D7 mutant must bypass memoized WGSL entry when hit guard is unreachable",
    );

    // Mutant D8: EllipsoidalOceanQuadtree WASM _leafOctree invalidation made unreachable
    const mutOceanQtMod = await importEngineMutant(
      "Scene/EllipsoidalOceanQuadtree.ts",
      (s) =>
        s.replace(
          "if (Array.isArray(wasmLeaves)) {\n        this._activeLeaves = wasmLeaves;\n        this._leafOctree = null;",
          "if (Array.isArray(wasmLeaves)) {\n        this._activeLeaves = wasmLeaves;\n        if (false) { this._leafOctree = null; }",
        ),
    );
    const backing8 = new mutOceanQtMod.EllipsoidalOceanQuadtree({
      maxLevel: 5,
      maxLeaves: 128,
    });
    const mutQt8 = new mutOceanQtMod.EllipsoidalOceanQuadtree({
      maxLevel: 5,
      maxLeaves: 128,
    });
    mutQt8._wasmBridge = {
      wasmReady: true,
      cullChildLevel: () => null,
      buildAndPackLeaves: (...args) =>
        backing8.selectNodes({
          cameraPositionWC: args[1].cameraPosWC,
          viewportHeight: 1080,
          sseThreshold: 12,
        }),
      destroy: () => {},
    };
    mutQt8.selectNodes({
      cameraPositionWC: Cartesian3.fromDegrees(0.0, 0.0, 8000.0),
      viewportHeight: 1080,
      sseThreshold: 12,
    });
    mutQt8.queryLeafAtCartographic(0.0, 0.0);
    const leavesFrame2Mut = mutQt8.selectNodes({
      cameraPositionWC: Cartesian3.fromDegrees(-30.0, 50.0, 8000.0),
      viewportHeight: 1080,
      sseThreshold: 12,
    });
    const staleHit = mutQt8.queryLeafAtCartographic(
      (-30.0 * Math.PI) / 180.0,
      (50.0 * Math.PI) / 180.0,
    );
    assert.equal(
      leavesFrame2Mut.includes(staleHit),
      false,
      "D8 mutant must leave _leafOctree stale across WASM camera moves when invalidation is unreachable",
    );
  });
});
