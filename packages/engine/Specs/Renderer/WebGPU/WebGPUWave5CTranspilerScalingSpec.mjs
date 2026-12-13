import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import * as esbuild from "esbuild";
import { enableEngineTsResolution } from "../../../../../Tools/visual-regression/lib/engine-ts-resolver.mjs";

enableEngineTsResolution();

const tsResolvePlugin = {
  name: "cesium-ts-ext-wave5c",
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

async function importBundledTs(absPath) {
  const result = await esbuild.build({
    entryPoints: [absPath],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    plugins: [tsResolvePlugin],
  });
  const encoded = Buffer.from(result.outputFiles[0].text).toString("base64");
  return import(`data:text/javascript;base64,${encoded}`);
}

// How many debug pragma blocks are open at `index`; code at depth 0 stays in a
// release build.
function debugPragmaDepth(source, index) {
  const before = source.slice(0, index);
  const opened = before.match(/\/\/>>includeStart\(\s*['"]debug['"]/g) ?? [];
  const closed = before.match(/\/\/>>includeEnd\(\s*['"]debug['"]/g) ?? [];
  return opened.length - closed.length;
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../../../../..");
const WEBGPU_DIR = path.join(
  REPO_ROOT,
  "packages/engine/Source/Renderer/WebGPU",
);
const SCENE_DIR = path.join(REPO_ROOT, "packages/engine/Source/Scene");

test("WebGPUGlslTranspileAdapter: live naga-wasm PostProcessStage GLSL->WGSL + std140 schema + fail-closed gates", async () => {
  const {
    normalizePostProcessGlslToVulkan450,
    requestCachedPostProcessGlslTranspile,
    transpileCustomShaderGlslAsync,
    clearGlslTranspileAdapterCache,
  } = await import(
    pathToFileURL(path.join(WEBGPU_DIR, "WebGPUGlslTranspileAdapter.ts")).href
  );
  clearGlslTranspileAdapterCache();

  const glslSource = `
    precision highp float;
    uniform sampler2D colorTexture;
    uniform vec3 tintColor;
    uniform float strength;
    varying vec2 v_textureCoordinates;
    void main() {
      vec4 c = texture2D(colorTexture, v_textureCoordinates);
      gl_FragColor = vec4(mix(c.rgb, c.rgb * tintColor, strength), c.a);
    }
  `;

  const normalized = normalizePostProcessGlslToVulkan450(glslSource, [
    "strength",
  ]);
  assert.equal(normalized.ok, true);
  assert.deepEqual(normalized.uniformNames, ["tintColor", "strength"]);
  assert.deepEqual(normalized.uniformSchema, {
    tintColor: { type: "vec3", offset: 0 },
    strength: { type: "float", offset: 12 },
  });

  const entry = requestCachedPostProcessGlslTranspile(glslSource, ["strength"]);
  await entry.promise;
  assert.equal(entry.status, "ready", entry.error ?? "");
  assert.match(entry.wgsl ?? "", /\bfn fragmentMain\(/);
  assert.deepEqual(entry.uniformSchema, normalized.uniformSchema);

  // Caching returns identical entry object synchronously on repeated call.
  const cached = requestCachedPostProcessGlslTranspile(glslSource, [
    "strength",
  ]);
  assert.equal(cached, entry);

  // Fail-closed checks: czm_*, depthTexture, int uniform, >60B budget, extra sampler.
  assert.equal(
    normalizePostProcessGlslToVulkan450(
      "uniform sampler2D colorTexture; void main() { gl_FragColor = vec4(czm_frameNumber); }",
    ).ok,
    false,
  );
  assert.equal(
    normalizePostProcessGlslToVulkan450(
      "uniform sampler2D colorTexture; uniform sampler2D depthTexture; void main() { gl_FragColor = vec4(1.0); }",
    ).ok,
    false,
  );
  assert.equal(
    normalizePostProcessGlslToVulkan450(
      "uniform sampler2D colorTexture; uniform int steps; void main() { gl_FragColor = vec4(float(steps)); }",
    ).ok,
    false,
  );
  assert.equal(
    normalizePostProcessGlslToVulkan450(
      "uniform sampler2D colorTexture; uniform sampler2D auxTex; void main() { gl_FragColor = vec4(1.0); }",
    ).ok,
    false,
  );
  assert.equal(
    normalizePostProcessGlslToVulkan450(
      "uniform sampler2D colorTexture; uniform vec4 a; uniform vec4 b; uniform vec4 c; uniform vec4 d; void main() { gl_FragColor = a + b + c + d; }",
    ).ok,
    false,
  );

  // CustomShader GLSL snippet live transpile + fail-closed gate.
  const csOk = await transpileCustomShaderGlslAsync(
    "void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) { material.diffuse = vec3(fsInput.uv, 0.5); }",
  );
  assert.equal(csOk.ok, true, csOk.reason ?? "");
  assert.ok((csOk.wgsl ?? "").length > 0);

  const csRejected = await transpileCustomShaderGlslAsync(
    "void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) { material.diffuse = czm_sunDirectionWC; }",
  );
  assert.equal(csRejected.ok, false);
});

test("WebGPUGlslTranspileAdapter isolation & permanent customShader warning", async () => {
  const engineIndex = fs.readFileSync(
    path.join(REPO_ROOT, "packages/engine/index.js"),
    "utf8",
  );
  assert.equal(engineIndex.includes("WebGPUGlslTranspileAdapter"), false);

  const compatSrc = fs.readFileSync(
    path.join(REPO_ROOT, "scripts/bundleVariantPlugin.js"),
    "utf8",
  );
  assert.equal(compatSrc.includes("WebGPUGlslTranspileAdapter"), false);

  for (const layerDir of [
    "Source/Scene",
    "Source/Core",
    "Source/DataSources",
  ]) {
    const absDir = path.join(REPO_ROOT, "packages/engine", layerDir);
    const stack = [absDir];
    while (stack.length > 0) {
      const cur = stack.pop();
      for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
        const full = path.join(cur, ent.name);
        if (ent.isDirectory()) {
          stack.push(full);
        } else if (/\.(js|ts)$/.test(ent.name)) {
          const text = fs.readFileSync(full, "utf8");
          assert.equal(
            text.includes("WebGPUGlslTranspileAdapter"),
            false,
            `${full} must never reference WebGPUGlslTranspileAdapter`,
          );
        }
      }
    }
  }

  // Both customShader warnings are permanent. The model frame setup warns
  // when a customShader's text cannot be used, outside every debug pragma
  // block. The model renderer calls the fallback-warning helper under the
  // GLSL-only condition, outside every debug pragma block, and the helper's
  // own log calls sit outside every debug pragma block too, so a release
  // build keeps all of them.
  const modelSetupSrc = fs.readFileSync(
    path.join(WEBGPU_DIR, "WebGPUModelFrameSetup.ts"),
    "utf8",
  );
  const warnIdx = modelSetupSrc.search(
    /oneTimeWarning\(\s*"WebGPUModel\.customShader"/,
  );
  assert.notEqual(warnIdx, -1);
  // Ensure the warning is NOT inside a debug pragma block.
  const preceding = modelSetupSrc.slice(Math.max(0, warnIdx - 250), warnIdx);
  const lastStart = preceding.lastIndexOf("includeStart('debug'");
  const lastEnd = preceding.lastIndexOf("includeEnd('debug'");
  assert.ok(
    lastStart <= lastEnd,
    "WebGPUModel.customShader warning must be permanent",
  );

  const modelRendererSrc = fs.readFileSync(
    path.join(WEBGPU_DIR, "WebGPUModelRenderer.ts"),
    "utf8",
  );
  const call =
    /warnWebGPUFallbackOnce\(\s*[^,()]+,\s*"model-custom-shader",\s*"glsl-only",/.exec(
      modelRendererSrc,
    );
  assert.ok(
    call,
    'WebGPUModelRenderer must warn through warnWebGPUFallbackOnce(context, "model-custom-shader", "glsl-only", ...)',
  );
  assert.equal(
    debugPragmaDepth(modelRendererSrc, call.index),
    0,
    "the GLSL-only customShader warning must be permanent",
  );
  const guard = modelRendererSrc.slice(
    modelRendererSrc.lastIndexOf("if (", call.index),
    call.index,
  );
  assert.match(guard, /\bdefined\(model\.customShader\)/);
  assert.match(
    guard,
    /!defined\(model\.customShader\.wgslFragmentShaderText\)/,
  );
  assert.match(guard, /!defined\(model\.customShader\.wgslVertexShaderText\)/);

  const helperPath = path.join(WEBGPU_DIR, "WebGPUFallbackWarning.ts");
  const helperSrc = fs.readFileSync(helperPath, "utf8");
  for (const sink of ['context.log("warn"', "console.warn("]) {
    const at = helperSrc.indexOf(sink);
    assert.notEqual(at, -1, `WebGPUFallbackWarning must log through ${sink}`);
    assert.equal(
      debugPragmaDepth(helperSrc, at),
      0,
      `WebGPUFallbackWarning's ${sink} must be permanent`,
    );
  }
  const { warnWebGPUFallbackOnce } = await importBundledTs(helperPath);
  const logged = [];
  const context = { log: (level, message) => logged.push({ level, message }) };
  const warn = () =>
    warnWebGPUFallbackOnce(
      context,
      "model-custom-shader",
      "glsl-only",
      () => "GLSL-only customShader ignored",
    );
  assert.equal(warn(), true);
  assert.equal(warn(), false);
  assert.deepEqual(logged, [
    { level: "warn", message: "GLSL-only customShader ignored" },
  ]);
});

test("WasmProjectionBridge enforces WGS84 ellipsoid guard and Globe.js registers WasmQuantizedMeshBridge", async () => {
  const { WasmProjectionBridge } = await import(
    pathToFileURL(path.join(SCENE_DIR, "WasmProjectionBridge.ts")).href
  );
  const { default: Ellipsoid } = await import(
    pathToFileURL(path.join(REPO_ROOT, "packages/core/Source/Ellipsoid.js"))
      .href
  );

  const bridge = new WasmProjectionBridge();
  const inCoords = new Float64Array([0.1, 0.2]);
  const outMerc = new Float64Array(2);
  assert.equal(
    bridge.batchWebMercatorProject(inCoords, 1, outMerc, Ellipsoid.WGS84),
    1,
  );
  assert.throws(
    () => bridge.batchWebMercatorProject(inCoords, 1, outMerc, Ellipsoid.MOON),
    /WGS84/,
  );

  const inGeo = new Float64Array([0.1, 0.2, 100.0]);
  const outEcef = new Float64Array(3);
  assert.equal(
    bridge.batchGeodeticToEcef(inGeo, 1, outEcef, Ellipsoid.WGS84),
    1,
  );
  assert.throws(
    () => bridge.batchGeodeticToEcef(inGeo, 1, outEcef, Ellipsoid.MOON),
    /WGS84/,
  );
  bridge.destroy();

  const globeSrc = fs.readFileSync(path.join(SCENE_DIR, "Globe.js"), "utf8");
  assert.match(
    globeSrc,
    /import\s+\{\s*getSharedWasmQuantizedMeshBridge\s*\}\s+from\s+"\.\/WasmQuantizedMeshBridge\.js";/,
  );
  assert.match(globeSrc, /getSharedWasmQuantizedMeshBridge\(\);/);

  const qmTerrainSrc = fs.readFileSync(
    path.join(
      REPO_ROOT,
      "packages/engine/Source/Core/QuantizedMeshTerrainData.js",
    ),
    "utf8",
  );
  assert.equal(qmTerrainSrc.includes("WasmQuantizedMeshBridge"), false);
});

test("GPU scaling & CO-12 classifier structural contracts", () => {
  const batchPath = path.join(WEBGPU_DIR, "WebGPUSceneRendererCommandBatch.ts");
  const batchSrc = fs.readFileSync(batchPath, "utf8");
  const lineCount = batchSrc.split(/\r?\n/).length;
  assert.ok(
    lineCount < 1000,
    `WebGPUSceneRendererCommandBatch.ts is ${lineCount} lines (>= 1000)`,
  );
  assert.match(
    batchSrc,
    /!manager\.indexed \|\| manager\.strideInBytes !== 20/,
  );
  assert.match(batchSrc, /_resolveIndirectCommands/);

  const bundleMgrSrc = fs.readFileSync(
    path.join(WEBGPU_DIR, "WebGPURenderBundleManager.ts"),
    "utf8",
  );
  assert.match(bundleMgrSrc, /popErrorScope\(\)[\s\S]*?\.catch\(/);

  for (const file of [
    "WebGPUGroundPolylineRenderer.js",
    "WebGPUVector3DTilePrimitiveRenderer.js",
    "WebGPUVector3DTileClampedPolylinesRenderer.js",
  ]) {
    const src = fs.readFileSync(path.join(WEBGPU_DIR, file), "utf8");
    assert.equal(
      src.includes("classificationOpaque"),
      false,
      `${file} must not still reference stale classificationOpaque slot`,
    );
    assert.equal(
      src.includes("classificationTranslucent"),
      false,
      `${file} must not still reference stale classificationTranslucent slot`,
    );
  }
});

test("WebGPUModelPointCloudBridge routes styled/attenuated POINTS models while keeping <1000L bounds and point-list topology intact", async () => {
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

  const { shouldUseModelPointCloudBridge } = await importBundledTs(
    path.join(WEBGPU_DIR, "WebGPUModelPointCloudBridge.ts"),
  );
  const { default: Cesium3DTileStyle } = await import(
    pathToFileURL(path.join(SCENE_DIR, "Cesium3DTileStyle.js")).href
  );
  const { default: PrimitiveType } = await import(
    pathToFileURL(path.join(REPO_ROOT, "packages/core/Source/PrimitiveType.js"))
      .href
  );

  // TRIANGLES stay on Model renderer even if attenuation/style present.
  assert.equal(
    shouldUseModelPointCloudBridge(
      { pointCloudShading: { attenuation: true } },
      { primitiveType: PrimitiveType.TRIANGLES },
    ),
    false,
  );
  // Plain POINTS with shading off and no pointSize > 1 stay on WebGPU point-list.
  assert.equal(
    shouldUseModelPointCloudBridge(
      { pointCloudShading: { attenuation: false } },
      { primitiveType: PrimitiveType.POINTS },
    ),
    false,
  );
  // Classifiers never divert to point cloud quads.
  assert.equal(
    shouldUseModelPointCloudBridge(
      { classificationType: 0, pointCloudShading: { attenuation: true } },
      { primitiveType: PrimitiveType.POINTS },
    ),
    false,
  );
  // Attenuation or styled pointSize > 1 opt in to quad expansion.
  assert.equal(
    shouldUseModelPointCloudBridge(
      { pointCloudShading: { attenuation: true } },
      { primitiveType: PrimitiveType.POINTS },
    ),
    true,
  );
  assert.equal(
    shouldUseModelPointCloudBridge(
      {
        pointCloudShading: { attenuation: false },
        style: new Cesium3DTileStyle({ pointSize: 18 }),
      },
      { primitiveType: PrimitiveType.POINTS },
    ),
    true,
  );

  for (const fname of [
    "WebGPUModelRenderer.ts",
    "WebGPUModelCacheCleanup.ts",
    "WebGPUModelPointCloudBridge.ts",
    "WebGPUModelTypes.ts",
  ]) {
    const lineCount = fs
      .readFileSync(path.join(WEBGPU_DIR, fname), "utf8")
      .split(/\r?\n/).length;
    assert.ok(
      lineCount < 1000,
      `${fname} must stay < 1000 lines (got ${lineCount})`,
    );
  }
});
