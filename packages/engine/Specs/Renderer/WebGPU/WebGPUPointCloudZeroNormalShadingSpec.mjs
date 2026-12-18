import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import * as esbuild from "esbuild";
import {
  compileFunction,
  extractFunction,
  mat4,
  stripComments,
  vec,
  vec4,
} from "../../../../../Tools/visual-regression/lib/wgsl-mini-eval.mjs";

// Behaviour of the WebGPU point cloud's normal shading against the WebGL point
// cloud's (the vertex shader Scene/PointCloud.js builds): when the cloud has
// normals and normal shading is on, a point's colour is multiplied by
// max(czm_getLambertDiffuse(lightDirectionEC, normalEC), 0.4); otherwise it is
// not shaded. czm_octDecode returns the zero vector for an oct pair of zeros, a
// float normal is used as stored, and the Lambert term of a zero normal is 0,
// so on WebGL a zero normal draws at the 0.4 floor.
//
// Each case runs the renderer's own update on a recording device, reads the
// per-point normal lanes and the uniform block it uploads, and runs the normal
// functions of the shader module it compiled (vertex, then fragment) with the
// repo's WGSL evaluator, so every shading factor below comes from the code that
// ships. The WebGL expectation is computed from the formula above, for a model
// matrix that is a rotation; with a scaled model matrix WebGL's factor also
// scales (its normal is not normalised), which this spec does not cover.

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../../../../");
const engineSrc = path.join(root, "packages/engine/Source");

for (const [name, value] of Object.entries({
  GPUBufferUsage: {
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
  },
  GPUTextureUsage: {
    COPY_SRC: 1,
    COPY_DST: 2,
    TEXTURE_BINDING: 4,
    STORAGE_BINDING: 8,
    RENDER_ATTACHMENT: 16,
  },
  GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
  GPUMapMode: { READ: 1, WRITE: 2 },
})) {
  globalThis[name] ??= value;
}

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

// A shader module under Shaders/WebGPU is generated from its .wgsl by the
// build. Where the build has not run, the .wgsl text stands in for it, so the
// spec runs on a clean checkout as well as on a built tree.
const generatedShaderPlugin = {
  name: "generated-wgsl-module",
  setup(build) {
    build.onResolve({ filter: /Shaders[\\/]WebGPU[\\/].*\.js$/ }, (args) => {
      const candidateJs = path.resolve(args.resolveDir, args.path);
      const candidateWgsl = `${candidateJs.slice(0, -3)}.wgsl`;
      if (!fs.existsSync(candidateJs) && fs.existsSync(candidateWgsl)) {
        return { path: candidateWgsl, namespace: "generated-wgsl" };
      }
      return undefined;
    });
    build.onLoad({ filter: /.*/, namespace: "generated-wgsl" }, (args) => ({
      contents: `export default ${JSON.stringify(fs.readFileSync(args.path, "utf8"))};`,
      loader: "js",
    }));
  },
};

async function importEngine() {
  const result = await esbuild.build({
    stdin: {
      contents: [
        'export { updateWebGPUPointCloud, destroyWebGPUPointCloudResources } from "./Renderer/WebGPU/WebGPUPointCloudRenderer.js";',
        'export { POINT_CLOUD_WGSL } from "./Renderer/WebGPU/WebGPUPointCloudShaders.js";',
        'export { preprocess } from "./Renderer/WebGPU/WebGPUShaderPreprocessor.js";',
        'export { ShaderDefine, ShaderDefineExt2 } from "./Renderer/WebGPU/WebGPUShaderDefines.js";',
        'export { default as Cesium3DTileStyle } from "./Scene/Cesium3DTileStyle.js";',
        'export { Cartesian3, Matrix3, Matrix4 } from "@cesium/core";',
      ].join("\n"),
      resolveDir: engineSrc,
      sourcefile: "zero-normal-shading-spec-entry.js",
      loader: "js",
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    logLevel: "silent",
    plugins: [generatedShaderPlugin, tsResolvePlugin],
  });
  const encoded = Buffer.from(result.outputFiles[0].text).toString("base64");
  return import(`data:text/javascript;base64,${encoded}`);
}

const {
  updateWebGPUPointCloud,
  destroyWebGPUPointCloudResources,
  POINT_CLOUD_WGSL,
  preprocess,
  ShaderDefine,
  ShaderDefineExt2,
  Cesium3DTileStyle,
  Cartesian3,
  Matrix3,
  Matrix4,
} = await importEngine();

// A device that records the buffers written and the shader modules compiled,
// and returns plain objects for everything else.
function recordingDevice() {
  const writes = [];
  const modules = [];
  let nextId = 1;
  const make = (desc) => ({ id: nextId++, ...desc });
  const device = {
    features: { has: () => false },
    limits: {
      maxVertexBuffers: 16,
      maxStorageBuffersPerShaderStage: 16,
      maxSampledTexturesPerShaderStage: 32,
      maxSamplersPerShaderStage: 16,
    },
    pushErrorScope() {},
    popErrorScope: async () => null,
    queue: {
      writeBuffer: (buffer, offset, data) =>
        writes.push({ buffer, offset, data }),
      writeTexture() {},
      submit() {},
    },
    createBuffer: (desc) => ({
      ...make(desc),
      destroy() {},
      getMappedRange: () => new ArrayBuffer(desc.size),
      unmap() {},
    }),
    createShaderModule: (desc) => {
      const module = make(desc);
      modules.push(module);
      return module;
    },
    createBindGroupLayout: make,
    createPipelineLayout: make,
    createBindGroup: make,
    createRenderPipeline: make,
    createRenderPipelineAsync: async (desc) => make(desc),
    createComputePipeline: make,
    createComputePipelineAsync: async (desc) => make(desc),
    createSampler: make,
    createTexture: (desc) => ({
      ...make(desc),
      createView: () => make({}),
      destroy() {},
    }),
    createCommandEncoder: () => {
      const pass = {
        setPipeline() {},
        setBindGroup() {},
        setVertexBuffer() {},
        setIndexBuffer() {},
        draw() {},
        drawIndexed() {},
        drawIndirect() {},
        dispatchWorkgroups() {},
        end() {},
      };
      return {
        beginRenderPass: () => pass,
        beginComputePass: () => pass,
        clearBuffer() {},
        copyBufferToBuffer() {},
        copyBufferToTexture() {},
        copyTextureToTexture() {},
        finish: () => ({}),
      };
    },
  };
  return { device, writes, modules };
}

const LIGHT = Cartesian3.normalize(
  new Cartesian3(0.3, -0.5, 0.81),
  new Cartesian3(),
);
const ROTATION = Matrix3.fromRotationZ(0.7, new Matrix3());

function modelMatrix(scale) {
  const scaled = Matrix3.multiplyByScalar(ROTATION, scale, new Matrix3());
  return Matrix4.fromRotationTranslation(
    scaled,
    new Cartesian3(1000.0, -2000.0, 3000.0),
    new Matrix4(),
  );
}

// World-space normals at 0, 180, and 60 degrees from the light, and a zero
// normal, taken back into model space through the rotation.
function testNormals() {
  const helper = Cartesian3.normalize(
    Cartesian3.cross(LIGHT, Cartesian3.UNIT_Z, new Cartesian3()),
    new Cartesian3(),
  );
  const at60 = Cartesian3.add(
    Cartesian3.multiplyByScalar(LIGHT, 0.5, new Cartesian3()),
    Cartesian3.multiplyByScalar(helper, Math.sqrt(3) / 2, new Cartesian3()),
    new Cartesian3(),
  );
  const inverse = Matrix3.transpose(ROTATION, new Matrix3());
  const toModel = (world) =>
    Matrix3.multiplyByVector(inverse, world, new Cartesian3());
  const facing = toModel(LIGHT);
  const away = Cartesian3.negate(facing, new Cartesian3());
  const zero = new Cartesian3(0.0, 0.0, 0.0);
  return [facing, away, zero, toModel(at60)].flatMap((n) => [n.x, n.y, n.z]);
}

// The WebGL point cloud's factor for a model-space normal under a rotation:
// max(max(dot(L, R n), 0), 0.4), and 0.4 for a zero normal.
function webglFactor(normal) {
  const world = Matrix3.multiplyByVector(ROTATION, normal, new Cartesian3());
  return Math.max(Math.max(Cartesian3.dot(LIGHT, world), 0.0), 0.4);
}

function drawCloud(cloud, options = {}) {
  const recorder = recordingDevice();
  const identity = Matrix4.clone(Matrix4.IDENTITY, new Matrix4());
  const frameState = {
    context: {
      device: recorder.device,
      resourceGeneration: 1,
      drawingBufferWidth: 320,
      drawingBufferHeight: 240,
      scenePipelineFormat: "rgba16float",
      uniformState: {
        view: identity,
        projection: identity,
        cameraPosition: new Cartesian3(0.0, 0.0, 10.0),
        currentFrustum: { x: 0.1, y: 1000.0 },
        lightDirectionWC: Cartesian3.clone(LIGHT, new Cartesian3()),
      },
    },
    frameNumber: 1,
    commandList: [],
    pixelRatio: 1.0,
    ...options.frameState,
  };
  updateWebGPUPointCloud(cloud, frameState);
  const cache = cloud._webgpuCache;
  const uniformWrite = recorder.writes.findLast(
    (w) => w.buffer === cache.uniformBuffer,
  );
  assert.ok(uniformWrite, "the update writes the point draw's uniform block");
  const uniforms = new Float32Array(
    uniformWrite.data.buffer ?? uniformWrite.data,
    uniformWrite.data.byteOffset ?? 0,
    96,
  ).slice();
  const auxWrite = recorder.writes.findLast(
    (w) => cache.auxInstanceBuffer && w.buffer === cache.auxInstanceBuffer,
  );
  const aux = auxWrite
    ? new Float32Array(
        auxWrite.data.buffer ?? auxWrite.data,
        auxWrite.data.byteOffset ?? 0,
        cloud._pointsLength * 8,
      ).slice()
    : null;
  const drawModule = recorder.modules.find((m) =>
    String(m.label).startsWith("PointCloud shader (aux)"),
  );
  destroyWebGPUPointCloudResources(cloud);
  return { cache, uniforms, aux, drawModule };
}

// The shading factor of each point, through the module's own vertex and
// fragment normal functions, with the uniform block the update wrote.
function shadingFactors(moduleCode, uniforms, aux, count) {
  const source = stripComments(moduleCode);
  const u = {
    modelMatrix: mat4(Array.from(uniforms.subarray(44, 60))),
    lightDirAndNormalShading: vec4(
      uniforms[76],
      uniforms[77],
      uniforms[78],
      uniforms[79],
    ),
  };
  const normalWS = compileFunction(source, "pointCloudNormalWS", { u });
  const shade = compileFunction(source, "pointCloudNormalShading", { u });
  const factors = [];
  for (let i = 0; i < count; i++) {
    const normalMS = vec(aux[i * 8], aux[i * 8 + 1], aux[i * 8 + 2]);
    factors.push(shade(normalWS(normalMS)));
  }
  return factors;
}

function assertFactors(actual, expected, label) {
  assert.equal(actual.length, expected.length, label);
  for (let i = 0; i < expected.length; i++) {
    assert.ok(
      Math.abs(actual[i] - expected[i]) < 1.0e-4,
      `${label}: point ${i} is shaded ${actual[i]}, expected ${expected[i]}`,
    );
  }
}

function cloudWithFloatNormals(normals, extra = {}) {
  const count = normals.length / 3;
  return {
    _pointsLength: count,
    _parsedContent: {
      positions: { typedArray: Float32Array.from(Array(count * 3).keys()) },
      normals: { typedArray: new Float32Array(normals) },
    },
    modelMatrix: modelMatrix(1.0),
    _webgpuNormalShading: true,
    ...extra,
  };
}

test("a zero float normal in a cloud with normals draws at the 0.4 floor, as on WebGL", () => {
  const normals = testNormals();
  const { cache, uniforms, aux, drawModule } = drawCloud(
    cloudWithFloatNormals(normals),
  );
  assert.equal(cache.hasAuxAttrs, true);
  assert.ok(drawModule, "the cloud draws through the aux variant");
  const expected = [0, 1, 2, 3].map((i) =>
    webglFactor(Cartesian3.unpack(normals, i * 3)),
  );
  assert.deepEqual(
    expected.map((f) => Math.round(f * 1000) / 1000),
    [1.0, 0.4, 0.4, 0.5],
  );
  assertFactors(
    shadingFactors(drawModule.code, uniforms, aux, 4),
    expected,
    "float normals",
  );
});

test("an oct-encoded pair of zeros draws at the 0.4 floor, as on WebGL", () => {
  const cloud = {
    _pointsLength: 2,
    _parsedContent: {
      positions: { typedArray: new Float32Array([0, 0, 0, 1, 0, 0]) },
      normals: {
        typedArray: new Uint8Array([0, 0, 128, 128]),
        octEncoded: true,
      },
    },
    modelMatrix: modelMatrix(1.0),
    _webgpuNormalShading: true,
  };
  const { uniforms, aux, drawModule } = drawCloud(cloud);
  assert.ok(drawModule, "the cloud draws through the aux variant");
  assert.deepEqual(Array.from(aux.subarray(0, 3)), [0, 0, 0]);
  const decoded = Cartesian3.unpack(aux, 8);
  assertFactors(
    shadingFactors(drawModule.code, uniforms, aux, 2),
    [0.4, webglFactor(decoded)],
    "oct normals",
  );
});

test("a styled cloud without normals stays unshaded, as on WebGL", () => {
  const cloud = {
    _pointsLength: 3,
    _parsedContent: {
      positions: {
        typedArray: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
      },
    },
    modelMatrix: modelMatrix(1.0),
    style: new Cesium3DTileStyle({ pointSize: 8 }),
    _webgpuNormalShading: true,
  };
  const { cache, uniforms, aux, drawModule } = drawCloud(cloud);
  // The style alone gives the cloud the per-point buffer, with its normal
  // lanes zero-filled, and the draw uses the variant that reads them.
  assert.equal(cache.hasAuxAttrs, true);
  assert.ok(drawModule, "the cloud draws through the aux variant");
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(Array.from(aux.subarray(i * 8, i * 8 + 3)), [0, 0, 0]);
  }
  assertFactors(
    shadingFactors(drawModule.code, uniforms, aux, 3),
    [1.0, 1.0, 1.0],
    "styled cloud without normals",
  );
});

test("normal shading turned off leaves every point unshaded, zero normal included", () => {
  const { uniforms, aux, drawModule } = drawCloud(
    cloudWithFloatNormals(testNormals(), { _webgpuNormalShading: false }),
  );
  assertFactors(
    shadingFactors(drawModule.code, uniforms, aux, 4),
    [1.0, 1.0, 1.0, 1.0],
    "normal shading off",
  );
});

test("the model matrix's scale does not decide which points are shaded", () => {
  // WebGPU keeps the rigid-matrix factors at every scale. WebGL's factor
  // follows the inverse-transpose normal matrix and so changes with the scale;
  // that difference is not covered here.
  const normals = testNormals();
  const rigid = [0, 1, 2, 3].map((i) =>
    webglFactor(Cartesian3.unpack(normals, i * 3)),
  );
  for (const scale of [0.05, 20.0]) {
    const { uniforms, aux, drawModule } = drawCloud(
      cloudWithFloatNormals(normals, { modelMatrix: modelMatrix(scale) }),
    );
    assertFactors(
      shadingFactors(drawModule.code, uniforms, aux, 4),
      rigid,
      `model scale ${scale}`,
    );
  }
});

test("the eye-dome lighting redraw shades with the same functions and the same uniform block", () => {
  // The redraw compiles the point draw shader with the eye-dome target added,
  // in its aux variant, and binds the cloud's own uniform buffer.
  const replayCode = preprocess(
    POINT_CLOUD_WGSL,
    ShaderDefine.POINT_CLOUD_EDL_DEPTH,
    0,
    0,
    ShaderDefineExt2.POINT_CLOUD_HAS_AUX_ATTRS,
  );
  const normals = testNormals();
  const withNormals = drawCloud(cloudWithFloatNormals(normals));
  assertFactors(
    shadingFactors(replayCode, withNormals.uniforms, withNormals.aux, 4),
    [0, 1, 2, 3].map((i) => webglFactor(Cartesian3.unpack(normals, i * 3))),
    "eye-dome redraw, float normals",
  );
  const styled = drawCloud({
    _pointsLength: 2,
    _parsedContent: {
      positions: { typedArray: new Float32Array([0, 0, 0, 1, 0, 0]) },
    },
    modelMatrix: modelMatrix(1.0),
    style: new Cesium3DTileStyle({ pointSize: 8 }),
    _webgpuNormalShading: true,
  });
  assertFactors(
    shadingFactors(replayCode, styled.uniforms, styled.aux, 2),
    [1.0, 1.0],
    "eye-dome redraw, styled cloud without normals",
  );
});

test("the point draw and the eye-dome lighting redraw both run the normal functions", () => {
  const { drawModule } = drawCloud(cloudWithFloatNormals(testNormals()));
  // The redraw's module: the point draw shader with the eye-dome target added,
  // in its aux variant.
  const replayCode = preprocess(
    POINT_CLOUD_WGSL,
    ShaderDefine.POINT_CLOUD_EDL_DEPTH,
    0,
    0,
    ShaderDefineExt2.POINT_CLOUD_HAS_AUX_ATTRS,
  );
  assert.match(replayCode, /eyeDepthAndDeviceDepth/, "the eye-dome variant");
  assert.doesNotMatch(drawModule.code, /eyeDepthAndDeviceDepth/);
  for (const [label, code] of [
    ["point draw", drawModule.code],
    ["eye-dome lighting redraw", replayCode],
  ]) {
    const source = stripComments(code);
    assert.match(
      extractFunction(source, "vertexMain").body,
      /output\.normalWS = pointCloudNormalWS\(input\.normalAndSize\.xyz\);/,
      `${label}: the vertex stage`,
    );
    assert.match(
      extractFunction(source, "fragmentMain").body,
      /finalColor\.rgb \* pointCloudNormalShading\(input\.normalWS\)/,
      `${label}: the fragment stage`,
    );
  }
});
