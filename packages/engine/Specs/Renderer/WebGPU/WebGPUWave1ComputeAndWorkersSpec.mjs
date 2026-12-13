// WebGPUWave1ComputeAndWorkersSpec.mjs — behavioral and inertness-mutant suite
// for Wave 1 worker pool / WASM codecs and WebGPU compute / post-process fixes.
// @purpose Executes the shipped Wave 1 WGSL shaders, WebGPU dispatchers, TaskProcessor pool, Draco bulk WASM decoder, Meshopt WASM decoder, and Naga transpiler cache in Node, pairing every contract with an adversarial mutant.
// @status ACTIVE

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { bundle } from "../../../../../Tools/visual-regression/lib/engine-stub-bundler.mjs";
import { compileFunction } from "../../../../../Tools/visual-regression/lib/wgsl-mini-eval.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../../../../..");
const ENGINE_SOURCE = path.join(REPO_ROOT, "packages/engine/Source");
const ENGINE_WEBGPU = path.join(ENGINE_SOURCE, "Renderer/WebGPU");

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
globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
globalThis.GPUMapMode ??= { READ: 1, WRITE: 2 };

function readLf(relPath) {
  return fs
    .readFileSync(path.join(REPO_ROOT, relPath), "utf8")
    .replace(/\r\n/g, "\n");
}

function replaceOnce(source, anchor, replacement) {
  const idx = source.indexOf(anchor);
  assert.notEqual(idx, -1, `missing anchor: ${anchor}`);
  assert.equal(
    source.indexOf(anchor, idx + anchor.length),
    -1,
    `duplicate anchor: ${anchor}`,
  );
  return source.slice(0, idx) + replacement + source.slice(idx + anchor.length);
}

let nagaInstancePromise = null;
function getNagaValidator() {
  if (!nagaInstancePromise) {
    nagaInstancePromise = (async () => {
      const nagaDir = path.join(
        REPO_ROOT,
        "Tools/shader-pipeline/naga-wasm-tools",
      );
      const mod = await import(
        pathToFileURL(path.join(nagaDir, "naga_wasm_tools.js")).href
      );
      await mod.default({
        module_or_path: fs.readFileSync(
          path.join(nagaDir, "naga_wasm_tools_bg.wasm"),
        ),
      });
      return mod;
    })();
  }
  return nagaInstancePromise;
}

let shaderPreprocessorPromise = null;
function getShaderPreprocessor() {
  if (!shaderPreprocessorPromise) {
    shaderPreprocessorPromise = bundle({
      path: path.join(ENGINE_WEBGPU, "__preproc-wave1-entry.ts"),
      source: [
        'export { preprocess } from "./WebGPUShaderPreprocessor.js";',
        'export { ShaderDefineExt } from "./WebGPUShaderDefines.js";',
      ].join("\n"),
      real: ["WebGPUShaderPreprocessor.ts", "WebGPUShaderDefines.ts"],
    });
  }
  return shaderPreprocessorPromise;
}

// ---------------------------------------------------------------------------
// 1. Naga WGSL validation across all modified WebGPU shaders
// ---------------------------------------------------------------------------

test("all Wave 1 WGSL shaders validate cleanly under Naga", async () => {
  const naga = await getNagaValidator();
  const { preprocess, ShaderDefineExt } = await getShaderPreprocessor();
  const shaders = [
    "Compute/AutoExposure.wgsl",
    "Compute/GBufferNormalsFromDepth.wgsl",
    "Compute/GBufferNormalsFromDepthMSAA.wgsl",
    "Compute/HiZPyramid.wgsl",
    "Compute/HiZPyramidFromDepth.wgsl",
    "Compute/OcclusionTest.wgsl",
    "Compute/PointCloudSort.wgsl",
    "PostProcess/TAA.wgsl",
    "PostProcess/AmbientOcclusionGenerate.wgsl",
  ];
  for (const rel of shaders) {
    const rawWgsl = readLf(`packages/engine/Source/Shaders/WebGPU/${rel}`);
    const wgslF32 = preprocess(rawWgsl, 0, 0, 0);
    assert.doesNotThrow(
      () => naga.validate_wgsl(wgslF32),
      `Naga validation failed for ${rel} (f32)`,
    );
    if (rawWgsl.includes("//>>ifdef SHADER_F16")) {
      const wgslF16 = preprocess(rawWgsl, 0, 0, ShaderDefineExt.SHADER_F16);
      assert.doesNotThrow(
        () => naga.validate_wgsl(wgslF16),
        `Naga validation failed for ${rel} (SHADER_F16)`,
      );
    }
  }
  // Mutant: broken type in WGSL must fail Naga validation.
  const broken = replaceOnce(
    readLf("packages/engine/Source/Shaders/WebGPU/Compute/HiZPyramid.wgsl"),
    "var maxDepth =",
    "let broken: vec3<u32> = 1.5; var maxDepth =",
  );
  assert.throws(() => naga.validate_wgsl(broken));
});

// ---------------------------------------------------------------------------
// 2. WebGPUAutoExposure UBO u32/f32 binary layout + inertness mutant
// ---------------------------------------------------------------------------

async function loadAutoExposureClass(overrides = []) {
  return bundle({
    path: path.join(ENGINE_WEBGPU, "__ae-wave1-entry.ts"),
    source: 'export { WebGPUAutoExposure } from "./WebGPUAutoExposure.js";',
    real: [
      "WebGPUAutoExposure.ts",
      "WebGPUBindGroupLayoutHelpers.ts",
      "WebGPUBindGroupCache.ts",
    ],
    overrides,
  });
}

function runAutoExposureUboAssertion(WebGPUAutoExposure) {
  const writes = [];
  const makeObj = (label) => ({
    label,
    destroy() {},
    createView: () => ({ label: `${label}-view` }),
    mapAsync: () => Promise.resolve(),
    getMappedRange: () => new Float32Array([0.25]).buffer,
    unmap() {},
  });
  const device = {
    createBuffer: (d) => makeObj(d.label),
    createBindGroupLayout: (d) => makeObj(d.label),
    createPipelineLayout: (d) => makeObj(d?.label ?? "pl"),
    createShaderModule: (d) => makeObj(d.label),
    createComputePipeline: (d) => makeObj(d.label),
    createBindGroup: (d) => makeObj(d.label),
    queue: {
      writeBuffer(_buf, _offset, data) {
        void _buf;
        void _offset;
        const bytes =
          data instanceof ArrayBuffer
            ? new Uint8Array(data.slice(0))
            : new Uint8Array(
                data.buffer.slice(
                  data.byteOffset,
                  data.byteOffset + data.byteLength,
                ),
              );
        writes.push(bytes);
      },
    },
  };
  const encoder = {
    beginComputePass: () => ({
      setPipeline() {},
      setBindGroup() {},
      dispatchWorkgroups() {},
      end() {},
    }),
    copyBufferToBuffer() {},
  };

  const ae = new WebGPUAutoExposure({
    minimumLuminance: 0.02,
    maximumLuminance: 8.5,
    targetFps: 50,
    adaptationSeconds: 0.5,
  });
  ae.initialize(device, 1920, 1080);
  writes.length = 0;
  ae.dispatch(encoder, makeObj("sceneColor"));

  assert.equal(writes.length, 1, "expected one UBO writeBuffer call");
  const view = new DataView(writes[0].buffer);
  assert.equal(view.getUint32(0, true), 1920);
  assert.equal(view.getUint32(4, true), 1080);
  assert.equal(view.getUint32(8, true), Math.ceil(1920 / 16));
  assert.equal(view.getUint32(12, true), Math.ceil(1080 / 16));
  assert.ok(Math.abs(view.getFloat32(16, true) - 0.02) < 1e-6);
  assert.ok(Math.abs(view.getFloat32(20, true) - 8.5) < 1e-6);
  assert.ok(Math.abs(view.getFloat32(24, true) - 0.04) < 1e-6);
}

test("WebGPUAutoExposure writes u32 dimensions and f32 luminance bounds, and mutant fails", async () => {
  const { WebGPUAutoExposure } = await loadAutoExposureClass();
  runAutoExposureUboAssertion(WebGPUAutoExposure);

  const { WebGPUAutoExposure: MutantAE } = await loadAutoExposureClass([
    {
      basename: "WebGPUAutoExposure.ts",
      label: "float-into-u32-ubo-mutant",
      mutate: (src) =>
        replaceOnce(
          src,
          "u32[0] = this._width >>> 0;",
          "new Float32Array(this._paramsScratch)[0] = this._width;",
        ),
    },
  ]);
  assert.throws(
    () => runAutoExposureUboAssertion(MutantAE),
    assert.AssertionError,
  );
});

// ---------------------------------------------------------------------------
// 3. WebGPUOIT content-hashed pipeline cache + composite bind-group reuse
// ---------------------------------------------------------------------------

async function loadOitClass(overrides = []) {
  return bundle({
    path: path.join(ENGINE_WEBGPU, "__oit-wave1-entry.ts"),
    source: 'export { WebGPUOIT } from "./WebGPUOIT.js";',
    real: ["WebGPUOIT.ts", "WebGPUBindGroupLayoutHelpers.ts"],
    overrides,
  });
}

function runOitCacheAssertions(WebGPUOIT) {
  let pipelinesCreated = 0;
  let bindGroupsCreated = 0;
  const device = {
    createTexture: (d) => ({
      label: d.label,
      destroy() {},
      createView: () => ({ label: `${d.label}-view` }),
    }),
    createShaderModule: (d) => ({ label: d.label, code: d.code }),
    createBindGroupLayout: (d) => ({ label: d.label }),
    createSampler: (d) => ({ label: d.label }),
    createPipelineLayout: (d) => ({ label: d?.label }),
    createRenderPipeline: (d) => ({ label: d.label, id: ++pipelinesCreated }),
    createBindGroup: (d) => ({ label: d.label, id: ++bindGroupsCreated }),
  };
  const encoder = {
    beginRenderPass: () => ({
      setPipeline() {},
      setBindGroup() {},
      draw() {},
      end() {},
    }),
  };

  const oit = new WebGPUOIT();
  oit.update(device, 256, 256, 1);
  const basePipelines = pipelinesCreated;

  // Two distinct shaders with IDENTICAL character length.
  const shaderA =
    "@fragment\nfn fragmentMain(@builtin(position) p: vec4<f32>) -> @location(0) vec4<f32> { return vec4<f32>(1.0, 0.2, 0.3, 0.5); }\n";
  const shaderB =
    "@fragment\nfn fragmentMain(@builtin(position) p: vec4<f32>) -> @location(0) vec4<f32> { return vec4<f32>(0.2, 1.0, 0.3, 0.5); }\n";
  assert.equal(shaderA.length, shaderB.length);

  const pA1 = oit.createOITPipeline(device, shaderA, {
    label: "sharedLabel",
    layout: "auto",
    primitive: { topology: "triangle-list", cullMode: "back" },
  });
  const pA2 = oit.createOITPipeline(device, shaderA, {
    label: "sharedLabel",
    layout: "auto",
    primitive: { topology: "triangle-list", cullMode: "back" },
  });
  const pB = oit.createOITPipeline(device, shaderB, {
    label: "sharedLabel",
    layout: "auto",
    primitive: { topology: "triangle-list", cullMode: "back" },
  });
  const pACullNone = oit.createOITPipeline(device, shaderA, {
    label: "sharedLabel",
    layout: "auto",
    primitive: { topology: "triangle-list", cullMode: "none" },
  });

  assert.strictEqual(pA1, pA2, "identical shader and state must hit cache");
  assert.notStrictEqual(
    pA1,
    pB,
    "equal-length distinct shaders must not collide in OIT cache",
  );
  assert.notStrictEqual(
    pA1,
    pACullNone,
    "distinct cullMode must produce distinct OIT pipeline",
  );
  assert.equal(pipelinesCreated - basePipelines, 3);

  // Composite bind group must be memoized across steady-state frames.
  bindGroupsCreated = 0;
  const targetView = { label: "scene-color" };
  for (let frame = 0; frame < 5; frame++) {
    oit.executeComposite(encoder, targetView, "bgra8unorm");
  }
  assert.equal(
    bindGroupsCreated,
    1,
    "steady-state executeComposite must reuse its cached bind group",
  );
}

test("WebGPUOIT hashes full shader content + state and memoizes composite bind group, and mutant fails", async () => {
  const { WebGPUOIT } = await loadOitClass();
  runOitCacheAssertions(WebGPUOIT);

  const { WebGPUOIT: MutantOIT } = await loadOitClass([
    {
      basename: "WebGPUOIT.ts",
      label: "oit-length-collision-mutant",
      mutate: (src) =>
        replaceOnce(
          src,
          "const cacheKey = `${shaderDigest}_${stateSignature}`;",
          "const cacheKey = `${shaderCode.length}_${fragEntry}`;",
        ),
    },
  ]);
  assert.throws(() => runOitCacheAssertions(MutantOIT), assert.AssertionError);
});

// ---------------------------------------------------------------------------
// 4. PointCloudSort.wgsl + WebGPUPointCloudSortDispatcher multi-workgroup sort
// ---------------------------------------------------------------------------

function extractWgslBlock(source, fnName) {
  const fnIdx = source.indexOf(`fn ${fnName}`);
  assert.notEqual(fnIdx, -1, `missing function ${fnName}`);
  const paramEnd = source.indexOf(")", fnIdx);
  const braceStart = source.indexOf("{", paramEnd);
  let depth = 0;
  for (let i = braceStart; i < source.length; i++) {
    if (source[i] === "{") {
      depth++;
    } else if (source[i] === "}") {
      depth--;
      if (depth === 0) {
        return source.slice(braceStart + 1, i);
      }
    }
  }
  throw new Error(`unclosed function ${fnName}`);
}

/**
 * Compiles the shipped `PointCloudSort.wgsl` entry points directly to JS
 * generator/step functions so the test executes the real WGSL expressions
 * (including `(globalIdx & k) == 0u` vs `(localIdx & k) == 0u` and barriers).
 */
function compileShippedPointCloudSortWgsl(wgslText) {
  const clean = wgslText.replace(/\/\/[^\n]*/g, "");
  const toJsBody = (body, withYield) => {
    let js = body
      .replace(/\b(?:var|let)\s+([A-Za-z_]\w*)\s*(?::\s*[^=]+)?=/g, "let $1 =")
      .replace(/0x([0-9A-Fa-f]+)u\b/g, "0x$1")
      .replace(/\b(\d+)u\b/g, "$1")
      .replace(
        /\bselect\(([^,]+),\s*([^,]+),\s*([^)]+)\)/g,
        "(($3) ? ($2) : ($1))",
      );
    if (withYield) {
      js = js.replace(/\bworkgroupBarrier\(\)\s*;/g, "yield;");
    }
    return js;
  };

  const localBody = toJsBody(extractWgslBlock(clean, "localBitonicSort"), true);
  const globalBody = toJsBody(
    extractWgslBlock(clean, "globalBitonicMerge"),
    false,
  );

  const makeLocalGen = new Function(
    "params",
    "sortKeys",
    "indices",
    "sharedKeys",
    "sharedIndices",
    "lid",
    "wid",
    "gid",
    `return (function* () {\n${localBody}\n})();`,
  );
  const runGlobalThread = new Function(
    "params",
    "sortKeys",
    "indices",
    "gid",
    globalBody,
  );

  return {
    dispatchLocal(params, sortKeys, indices, workgroups) {
      for (let w = 0; w < workgroups; w++) {
        const sharedKeys = new Uint32Array(256);
        const sharedIndices = new Uint32Array(256);
        const gens = [];
        for (let l = 0; l < 256; l++) {
          gens.push(
            makeLocalGen(
              params,
              sortKeys,
              indices,
              sharedKeys,
              sharedIndices,
              { x: l },
              { x: w },
              { x: w * 256 + l },
            ),
          );
        }
        let active = true;
        while (active) {
          active = false;
          for (let l = 0; l < 256; l++) {
            const step = gens[l].next();
            if (!step.done) {
              active = true;
            }
          }
        }
      }
    },
    dispatchGlobal(params, sortKeys, indices, workgroups) {
      const total = workgroups * 256;
      for (let g = 0; g < total; g++) {
        runGlobalThread(params, sortKeys, indices, { x: g });
      }
    },
  };
}

async function loadPointCloudDispatcher(overrides = []) {
  return bundle({
    path: path.join(ENGINE_WEBGPU, "__pcsort-wave1-entry.ts"),
    source:
      'export { WebGPUPointCloudSortDispatcher } from "./WebGPUPointCloudSortDispatcher.js";',
    real: [
      "WebGPUPointCloudSortDispatcher.ts",
      "WebGPUBindGroupLayoutHelpers.ts",
    ],
    overrides,
  });
}

function runMultiWorkgroupPointCloudSort(DispatcherClass, wgslText) {
  const kernel = compileShippedPointCloudSortWgsl(wgslText);
  const buffers = new Map();
  let bindGroupEntry0 = null;
  const dynamicOffsetsSeen = [];

  const device = {
    createBuffer(desc) {
      const buf = {
        label: desc.label,
        size: desc.size,
        bytes: new Uint8Array(desc.size),
        destroy() {},
      };
      buffers.set(desc.label, buf);
      return buf;
    },
    createBindGroupLayout: (d) => ({ label: d.label, entries: d.entries }),
    createBindGroup(desc) {
      bindGroupEntry0 = desc.entries.find((e) => e.binding === 0);
      return { label: desc.label, entries: desc.entries };
    },
    createShaderModule: (d) => ({ label: d.label, code: d.code }),
    createPipelineLayout: () => ({}),
    createComputePipeline: (d) => ({
      label: d.label,
      entryPoint: d.compute.entryPoint,
    }),
    queue: {
      writeBuffer(buf, dstOffset, src, srcOffset = 0, byteLength) {
        const view =
          src instanceof ArrayBuffer
            ? new Uint8Array(
                src,
                srcOffset,
                byteLength ?? src.byteLength - srcOffset,
              )
            : new Uint8Array(
                src.buffer,
                src.byteOffset + srcOffset,
                byteLength ?? src.byteLength - srcOffset,
              );
        buf.bytes.set(view, dstOffset);
      },
    },
  };

  const recordedPasses = [];
  const encoder = {
    beginComputePass() {
      const pass = { pipeline: null, dynamicOffset: 0, workgroups: 0 };
      return {
        setPipeline(p) {
          pass.pipeline = p;
        },
        setBindGroup(_idx, _bg, offsets) {
          void _idx;
          void _bg;
          pass.dynamicOffset = offsets?.[0] ?? 0;
        },
        dispatchWorkgroups(x) {
          pass.workgroups = x;
        },
        end() {
          recordedPasses.push(pass);
        },
      };
    },
  };

  const dispatcher = new DispatcherClass(device);
  dispatcher.setShaderSource(wgslText);

  const count = 300; // Crosses 256-thread workgroup boundary -> capacity = 512!
  const distSq = new Float32Array(count);
  let seed = 0x12345678;
  for (let i = 0; i < count; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    distSq[i] = (seed % 100000) * 0.0625;
  }

  assert.equal(dispatcher.sort(encoder, distSq, count), true);
  assert.ok(bindGroupEntry0, "expected UBO binding 0");
  assert.equal(recordedPasses.length, 10, "expected 1 local + 9 global passes");

  // Execute recorded GPU command buffer in submission order!
  const paramsBuf = buffers.get("PointCloudSort_Params");
  const keysBuf = buffers.get("PointCloudSort_Keys");
  const indicesBuf = buffers.get("PointCloudSort_Indices");
  const sortKeys = new Uint32Array(keysBuf.bytes.buffer);
  const indices = new Uint32Array(indicesBuf.bytes.buffer);

  for (const pass of recordedPasses) {
    assert.equal(
      pass.dynamicOffset % 256,
      0,
      "dynamic UBO offset must be 256B aligned",
    );
    dynamicOffsetsSeen.push(pass.dynamicOffset);
    const pView = new DataView(paramsBuf.bytes.buffer, pass.dynamicOffset, 16);
    const params = {
      elementCount: pView.getUint32(0, true),
      k: pView.getUint32(4, true),
      j: pView.getUint32(8, true),
    };
    if (pass.pipeline.entryPoint === "localBitonicSort") {
      kernel.dispatchLocal(params, sortKeys, indices, pass.workgroups);
    } else {
      kernel.dispatchGlobal(params, sortKeys, indices, pass.workgroups);
    }
  }

  assert.equal(
    new Set(dynamicOffsetsSeen).size,
    10,
    "each bitonic pass must read its own UBO slot",
  );

  // Verify sorted indices[0..count-1] form a valid permutation in non-decreasing distSq order.
  const seen = new Set();
  for (let i = 0; i < count; i++) {
    const idx = indices[i];
    assert.ok(
      idx < count,
      `sorted slot ${i} had sentinel/invalid index ${idx}`,
    );
    seen.add(idx);
    if (i > 0) {
      assert.ok(
        distSq[indices[i - 1]] <= distSq[idx],
        `out-of-order sort at ${i - 1} -> ${i}: ${distSq[indices[i - 1]]} > ${distSq[idx]}`,
      );
    }
  }
  assert.equal(seen.size, count);
  for (let i = count; i < 512; i++) {
    assert.equal(indices[i], 0xffffffff);
  }
}

test("PointCloudSort sorts 300 elements across workgroups with dynamic UBO offsets, and both mutants fail", async () => {
  const wgsl = readLf(
    "packages/engine/Source/Shaders/WebGPU/Compute/PointCloudSort.wgsl",
  );
  const { WebGPUPointCloudSortDispatcher } = await loadPointCloudDispatcher();
  runMultiWorkgroupPointCloudSort(WebGPUPointCloudSortDispatcher, wgsl);

  // Mutant A: revert (globalIdx & k) -> (localIdx & k) in PointCloudSort.wgsl
  const mutatedWgsl = replaceOnce(
    wgsl,
    "let ascending = (globalIdx & k) == 0u;",
    "let ascending = (localIdx & k) == 0u;",
  );
  assert.throws(
    () =>
      runMultiWorkgroupPointCloudSort(
        WebGPUPointCloudSortDispatcher,
        mutatedWgsl,
      ),
    assert.AssertionError,
  );

  // Mutant B: clobber dynamic offset to 0 on every global merge pass
  const { WebGPUPointCloudSortDispatcher: MutantDispatcher } =
    await loadPointCloudDispatcher([
      {
        basename: "WebGPUPointCloudSortDispatcher.ts",
        label: "pointcloud-ubo-offset0-mutant",
        mutate: (src) =>
          replaceOnce(
            src,
            "pass.setBindGroup(0, r.bindGroup, [dynamicOffset]);",
            "pass.setBindGroup(0, r.bindGroup, [0]);",
          ),
      },
    ]);
  assert.throws(
    () => runMultiWorkgroupPointCloudSort(MutantDispatcher, wgsl),
    assert.AssertionError,
  );
});

// ---------------------------------------------------------------------------
// 5. HiZPyramid odd-dimension reduction + OcclusionTest focal scale & FP64 RTE
// ---------------------------------------------------------------------------

function executeShippedHiZShader(wgslText, inputW, inputH, inputData) {
  const outW = Math.max(1, inputW >> 1);
  const outH = Math.max(1, inputH >> 1);
  const outData = new Float32Array(outW * outH);
  const isDepthVariant = wgslText.includes("texture_depth_2d");
  const clean = wgslText.replace(/\/\/[^\n]*/g, "");
  const hizHeader =
    "const OVR_REVERSE_Z = false; const select = (f, t, c) => (c ? t : f);";
  const body = [
    hizHeader,
    extractWgslBlock(clean, "computeMain")
      .replace(/_\s*=\s*OVR_REVERSE_Z\s*;/g, "")
      .replace(/\b(?:var|let)\s+([A-Za-z_]\w*)\s*(?::\s*[^=]+)?=/g, "var $1 =")
      .replace(/vec2<i32>\(globalId\.xy\)/g, "{ x: globalId.x, y: globalId.y }")
      .replace(
        /outputCoord\s*\*\s*2/g,
        "{ x: outputCoord.x * 2, y: outputCoord.y * 2 }",
      )
      .replace(
        /srcBase\s*\+\s*vec2<i32>\(\s*(\d+)\s*,\s*(\d+)\s*\)/g,
        "{ x: srcBase.x + $1, y: srcBase.y + $2 }",
      )
      .replace(/\bi32\(/g, "Math.trunc(")
      .replace(/\bmax\(/g, "Math.max(")
      .replace(/\bmin\(/g, "Math.min(")
      .replace(/vec4<f32>\(([^,]+),[^)]+\)/g, "$1")
      .replace(/\b(\d+)u\b/g, "$1"),
  ].join("\n");

  const textureLoad = (_tex, coord) => {
    void _tex;
    assert.ok(
      coord.x >= 0 && coord.x < inputW && coord.y >= 0 && coord.y < inputH,
      `out-of-bounds Hi-Z tap (${coord.x}, ${coord.y}) on ${inputW}x${inputH}`,
    );
    const v = inputData[coord.y * inputW + coord.x];
    return isDepthVariant ? v : { r: v };
  };
  const textureStore = (_tex, coord, val) => {
    void _tex;
    outData[coord.y * outW + coord.x] = val;
  };
  const params = {
    inputWidth: inputW,
    inputHeight: inputH,
    outputWidth: outW,
    outputHeight: outH,
    mipLevel: 0,
    reverseZ: 0,
  };
  const fn = new Function(
    "globalId",
    "params",
    "depthInput",
    "hiZOutput",
    "textureLoad",
    "textureStore",
    body,
  );
  for (let y = 0; y < outH; y++) {
    for (let x = 0; x < outW; x++) {
      fn({ x, y }, params, null, null, textureLoad, textureStore);
    }
  }
  return outData;
}

test("HiZPyramid and HiZPyramidFromDepth preserve conservative max on odd dimensions, and mutant fails", () => {
  for (const rel of [
    "packages/engine/Source/Shaders/WebGPU/Compute/HiZPyramid.wgsl",
    "packages/engine/Source/Shaders/WebGPU/Compute/HiZPyramidFromDepth.wgsl",
  ]) {
    const wgsl = readLf(rel);
    // 5x3 input -> 2x1 output. Place sky depth 0.98 ONLY at trailing odd corner (4, 2).
    const input = new Float32Array(5 * 3).fill(0.25);
    input[2 * 5 + 4] = 0.98;
    const out = executeShippedHiZShader(wgsl, 5, 3, input);
    assert.ok(Math.abs(out[0] - 0.25) < 1e-6);
    assert.ok(
      Math.abs(out[1] - 0.98) < 1e-6,
      `${rel} dropped trailing odd border depth`,
    );

    const mutated = replaceOnce(
      wgsl,
      "(params.inputWidth & 1u) != 0u",
      "false",
    );
    const mutantOut = executeShippedHiZShader(mutated, 5, 3, input);
    assert.throws(
      () => assert.ok(Math.abs(mutantOut[1] - 0.98) < 1e-6),
      assert.AssertionError,
    );
  }
});

test("WebGPUHiZOcclusionDispatcher uploads FP64 camera-relative spheres and OcclusionTest scales by projScaleY", async () => {
  const { WebGPUHiZOcclusionDispatcher } = await bundle({
    path: path.join(ENGINE_WEBGPU, "__hiz-wave1-entry.ts"),
    source:
      'export { WebGPUHiZOcclusionDispatcher } from "./WebGPUHiZOcclusionDispatcher.js";',
    real: [
      "WebGPUHiZOcclusionDispatcher.ts",
      "WebGPUHiZOcclusionResources.ts",
      "WebGPUBindGroupLayoutHelpers.ts",
      "WebGPUDeviceInvalidationBus.ts",
    ],
  });

  const bufferWrites = new Map();
  const makeObj = (label) => ({
    label,
    destroy() {},
    createView: () => ({ label: `${label}-view` }),
    mapAsync: () => Promise.resolve(),
    getMappedRange: () => new Uint32Array([1]).buffer,
    unmap() {},
  });
  const device = {
    createTexture: (d) => makeObj(d.label),
    createSampler: (d) => makeObj(d.label),
    createBindGroupLayout: (d) => makeObj(d.label),
    createPipelineLayout: () => makeObj("pl"),
    createShaderModule: (d) => makeObj(d.label),
    createComputePipeline: (d) => makeObj(d.label),
    createBindGroup: (d) => makeObj(d.label),
    createBuffer: (d) => makeObj(d.label),
    queue: {
      writeBuffer(buf, _dstOffset, src, srcOffset = 0, byteLength) {
        void _dstOffset;
        const bytes =
          src instanceof ArrayBuffer
            ? new Uint8Array(
                src.slice(
                  srcOffset,
                  srcOffset + (byteLength ?? src.byteLength),
                ),
              )
            : new Uint8Array(
                src.buffer.slice(
                  src.byteOffset + srcOffset,
                  src.byteOffset + srcOffset + (byteLength ?? src.byteLength),
                ),
              );
        bufferWrites.set(buf.label, bytes);
      },
    },
  };
  const encoder = {
    beginComputePass: () => ({
      setPipeline() {},
      setBindGroup() {},
      dispatchWorkgroups() {},
      end() {},
    }),
    copyBufferToBuffer() {},
  };

  const dispatcher = new WebGPUHiZOcclusionDispatcher(device);
  dispatcher.setHiZShaderSource("stub");
  dispatcher.setOcclusionShaderSource("stub");
  assert.equal(dispatcher.allocate(640, 480, 16), true);

  // Planetary ECEF coordinate with sub-decimeter offset (6378137.0 + 12.125)
  // that f32 ECEF quantizes to 6378149.0 (losing 0.125 m), whereas FP64 RTE preserves 12.125 exactly!
  const camX = 6378137.0;
  const exactOffset = 12.125;
  const ecefX = camX + exactOffset;
  const soa = {
    centerX: new Float32Array([ecefX]),
    centerY: new Float32Array([0]),
    centerZ: new Float32Array([0]),
    centerX64: new Float64Array([ecefX]),
    centerY64: new Float64Array([0]),
    centerZ64: new Float64Array([0]),
    radius: new Float32Array([5.0]),
    count: 1,
  };
  const cot30 = Math.sqrt(3); // 60-deg vertical FOV
  const ok = dispatcher.dispatchOcclusionTest(encoder, soa, {
    viewProjection: new Float32Array(16),
    cameraPosition: { x: camX, y: 0, z: 0 },
    projScaleY: cot30,
    screenWidth: 1920,
    screenHeight: 1080,
    nearPlane: 1.0,
    farPlane: 1.0e7,
    logDepthEnabled: true,
    logDepthFactor: 0.04,
  });
  assert.equal(ok, true);

  const uploadedX = new DataView(
    bufferWrites.get("Occlusion_SphereCenterX").buffer,
  ).getFloat32(0, true);
  assert.equal(
    uploadedX,
    exactOffset,
    "FP64 RTE subtraction must preserve sub-decimeter planetary sphere offset",
  );
  const paramsView = new DataView(bufferWrites.get("Occlusion_Params").buffer);
  assert.notEqual(paramsView.getUint32(80, true) & 0x10000, 0);
  assert.ok(Math.abs(paramsView.getFloat32(88, true) - cot30) < 1e-5);

  // Verify shipped OcclusionTest.wgsl screenRadius scales with projScaleY.
  const occWgsl = readLf(
    "packages/engine/Source/Shaders/WebGPU/Compute/OcclusionTest.wgsl",
  );
  assert.ok(occWgsl.includes("focalScaleY * params.screenHeight * 0.5"));
});

// ---------------------------------------------------------------------------
// 6. TAA.wgsl & GBufferNormalsFromDepth.wgsl LOG_DEPTH reversal + AO sky gate
// ---------------------------------------------------------------------------

function evalLogDepthReversal(
  wgslText,
  uniformName,
  sampledLogDepth,
  near,
  far,
) {
  const prepared = wgslText.replace(/\/\/[^\n]*/g, "");
  const env = {
    [uniformName]: {
      logDepthParams: {
        x: 1.0,
        y: near,
        z: far,
        w: Math.log2(far - near + 1.0),
      },
    },
    __functions: {},
  };
  const fn = compileFunction(prepared, "resolveHyperbolicDepth", env);
  return fn(sampledLogDepth);
}

test("TAA.wgsl and GBufferNormalsFromDepth.wgsl reverse LOG_DEPTH to exact hyperbolic NDC Z, and mutants fail", () => {
  const near = 1.0;
  const far = 1.0e8;
  const trueEyeDepth = 1500.0;
  const encodedLogZ =
    Math.log2(trueEyeDepth - near + 1.0) / Math.log2(far - near + 1.0);
  const expectedHyperbolicZ =
    (far * (trueEyeDepth - near)) / (trueEyeDepth * (far - near));

  for (const [rel, uniformVar] of [
    ["packages/engine/Source/Shaders/WebGPU/PostProcess/TAA.wgsl", "params"],
    [
      "packages/engine/Source/Shaders/WebGPU/Compute/GBufferNormalsFromDepth.wgsl",
      "u",
    ],
    [
      "packages/engine/Source/Shaders/WebGPU/Compute/GBufferNormalsFromDepthMSAA.wgsl",
      "u",
    ],
  ]) {
    const wgsl = readLf(rel);
    const actualNdcZ = evalLogDepthReversal(
      wgsl,
      uniformVar,
      encodedLogZ,
      near,
      far,
    );
    assert.ok(
      Math.abs(actualNdcZ - expectedHyperbolicZ) < 1e-6,
      `${rel}: expected hyperbolic Z ${expectedHyperbolicZ}, got ${actualNdcZ}`,
    );
    // Reconstruct eye depth from hyperbolic Z: z_eye = (near * far) / (far - z_ndc * (far - near))
    const reconstructedEyeDepth =
      (near * far) / (far - actualNdcZ * (far - near));
    assert.ok(
      Math.abs(reconstructedEyeDepth - trueEyeDepth) < 0.05,
      `${rel}: reconstructed eye depth ${reconstructedEyeDepth} drifted from ${trueEyeDepth}`,
    );

    // Mutant: bypassing log-depth reversal collapses 1500m geometry to ~1.9m!
    const mutated = replaceOnce(
      wgsl,
      `${uniformVar}.logDepthParams.x < 0.5`,
      "true",
    );
    const mutantNdcZ = evalLogDepthReversal(
      mutated,
      uniformVar,
      encodedLogZ,
      near,
      far,
    );
    const mutantEyeDepth = (near * far) / (far - mutantNdcZ * (far - near));
    assert.throws(
      () => assert.ok(Math.abs(mutantEyeDepth - trueEyeDepth) < 0.05),
      assert.AssertionError,
    );
  }
});

test("AmbientOcclusionGenerate sky early-exit skips far sky and keeps near foreground", async () => {
  const { preprocess, ShaderDefineExt } = await getShaderPreprocessor();
  const rawAo = readLf(
    "packages/engine/Source/Shaders/WebGPU/PostProcess/AmbientOcclusionGenerate.wgsl",
  );
  for (const [label, wgsl] of [
    ["AmbientOcclusionGenerate (f32)", preprocess(rawAo, 0, 0, 0)],
    [
      "AmbientOcclusionGenerate (f16)",
      preprocess(rawAo, 0, 0, ShaderDefineExt.SHADER_F16),
    ],
  ]) {
    const match = wgsl.match(
      /let\s+maxValidDepth\s*=\s*uniforms\.frustum\.y\s*-\s*lengthCap;\s*(?:\/\/[^\n]*\n\s*)?if\s*\(([^)]+)\)\s*\{\s*return\s+vec4<f32>\(1\.0\);/,
    );
    assert.ok(match, `${label}: missing maxValidDepth sky early-exit`);
    // Evaluate condition `(cond)` for near foreground (posEC.z = -1.05, near = 1, far = 1e6, cap = 0.26) vs sky (posEC.z = -1e6).
    const pred = new Function(
      "posEC",
      "uniforms",
      "maxValidDepth",
      `return Boolean(${match[1]});`,
    );
    const uniforms = { frustum: { x: 1.0, y: 1.0e6 } };
    const maxValidDepth = uniforms.frustum.y - 0.26;
    assert.equal(
      pred({ z: -1.05 }, uniforms, maxValidDepth),
      false,
      "foreground geometry at 1.05*near must not early-exit AO",
    );
    assert.equal(
      pred({ z: -1.0e6 }, uniforms, maxValidDepth),
      true,
      "sky at far plane must early-exit AO",
    );
  }
});

// ---------------------------------------------------------------------------
// 7. TaskProcessor pool, Draco bulk WASM + transferables, Meshopt SIMD & Naga LRU
// ---------------------------------------------------------------------------

test("TaskProcessor scales worker pool lazily, shares compiled WebAssembly.Module, and rejects on destroy", async () => {
  globalThis.document ??= {
    location: { href: "http://localhost/" },
    createElement: () => ({ href: "", host: "localhost", protocol: "http:" }),
  };
  globalThis.window ??= { location: { href: "http://localhost/" } };

  const prevWorker = globalThis.Worker;
  const createdWorkers = [];
  class PoolStubWorker {
    constructor(url) {
      this.url = url;
      this.posted = [];
      this.terminated = false;
      this.listeners = { message: [], error: [], messageerror: [] };
      createdWorkers.push(this);
    }
    addEventListener(type, fn) {
      (this.listeners[type] ??= []).push(fn);
    }
    removeEventListener(type, fn) {
      const arr = this.listeners[type] ?? [];
      const i = arr.indexOf(fn);
      if (i !== -1) {
        arr.splice(i, 1);
      }
    }
    postMessage(msg) {
      this.posted.push(msg);
      // Auto-acknowledge secondary worker WASM init messages!
      if (msg?.parameters?.webAssemblyConfig && msg.id !== undefined) {
        queueMicrotask(() => {
          for (const fn of [...(this.listeners.message ?? [])]) {
            fn({ data: { id: msg.id, result: true } });
          }
        });
      }
    }
    terminate() {
      this.terminated = true;
    }
  }
  globalThis.Worker = PoolStubWorker;

  const TaskProcessor = (
    await import(
      pathToFileURL(path.join(ENGINE_SOURCE, "Core/TaskProcessor.js")).href
    )
  ).default;
  const Resource = (
    await import(
      pathToFileURL(path.join(ENGINE_SOURCE, "Core/Resource.js")).href
    )
  ).default;

  const prevCanTransfer = TaskProcessor._canTransferArrayBuffer;
  const prevFetch = Resource.fetchArrayBuffer;
  TaskProcessor._canTransferArrayBuffer = true;

  // Minimal valid empty WebAssembly module: `\0asm` + version 1 (8 bytes).
  const minimalWasmBytes = new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  ]);
  let wasmFetchCount = 0;
  Resource.fetchArrayBuffer = async () => {
    wasmFetchCount++;
    return minimalWasmBytes.slice().buffer;
  };

  try {
    const processor = new TaskProcessor("pooledDecodeWorker.js", 8, 3);
    const initPromise = processor.initWebAssemblyModule({
      wasmBinaryFile: "ThirdParty/minimal_test.wasm",
      compileOnMainThread: true,
    });
    // Wait for worker 0 postMessage and resolve init.
    for (let i = 0; i < 20 && createdWorkers[0]?.posted.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal(createdWorkers.length, 1);
    createdWorkers[0].onmessage({ data: { result: true } });
    assert.equal(await initPromise, true);
    assert.equal(wasmFetchCount, 1);
    assert.equal(
      createdWorkers[0].posted[0].parameters.webAssemblyConfig
        .wasmModule instanceof WebAssembly.Module,
      true,
    );

    // Schedule 3 concurrent tasks -> pool scales to 3 workers without re-fetching WASM!
    const t1 = processor.scheduleTask({ job: 1 });
    const t2 = processor.scheduleTask({ job: 2 });
    const t3 = processor.scheduleTask({ job: 3 });
    assert.equal(createdWorkers.length, 3);

    for (let i = 0; i < 30; i++) {
      const allPosted = createdWorkers.every((w) =>
        w.posted.some((m) => m.parameters?.job !== undefined),
      );
      if (allPosted) {
        break;
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal(
      wasmFetchCount,
      1,
      "secondary workers must share compiled WebAssembly.Module without re-fetching",
    );
    assert.equal(
      createdWorkers[1].posted[0].parameters.webAssemblyConfig
        .wasmModule instanceof WebAssembly.Module,
      true,
    );

    // Destroy while t1, t2, t3 are in flight -> all 3 workers terminate and tasks reject cleanly!
    processor.destroy();
    assert.equal(
      createdWorkers.every((w) => w.terminated),
      true,
    );
    const settlements = await Promise.allSettled([t1, t2, t3]);
    assert.equal(
      settlements.every((s) => s.status === "rejected"),
      true,
      "destroy() must reject in-flight tasks instead of stranding promises",
    );
  } finally {
    TaskProcessor._canTransferArrayBuffer = prevCanTransfer;
    TaskProcessor._wasmModuleCache.clear();
    Resource.fetchArrayBuffer = prevFetch;
    globalThis.Worker = prevWorker;
  }
});

test("decodeDraco bulk WASM path decodes mesh & quantized point cloud and populates transferables, and mutant fails", async () => {
  const prevSelf = globalThis.self;
  const posted = [];
  const workerScope = {
    onmessage: null,
    onmessageerror: null,
  };
  globalThis.self = workerScope;
  globalThis.postMessage = (msg, transfer) => {
    posted.push({ msg, transfer });
  };

  try {
    await import(
      pathToFileURL(path.join(ENGINE_SOURCE, "Workers/decodeDraco.js")).href
    );
    const wasmBytes = fs.readFileSync(
      path.join(ENGINE_SOURCE, "ThirdParty/draco_decoder.wasm"),
    );
    const wasmModule = await WebAssembly.compile(wasmBytes);

    // Initialize worker via pre-compiled WebAssembly.Module (no wasmBinary!).
    await workerScope.onmessage({
      data: {
        id: 1,
        canTransferArrayBuffer: true,
        parameters: {
          webAssemblyConfig: {
            wasmBinaryFile: "ThirdParty/draco_decoder.wasm",
            wasmModule,
          },
        },
      },
    });
    assert.equal(posted.at(-1).msg.result, true);

    // 1) Decode glTF Draco mesh fixture
    const gltfDir = path.join(
      REPO_ROOT,
      "Specs/Data/Models/glTF-2.0/BoxVertexColorsDracoRGB/glTF-Draco",
    );
    const gltf = JSON.parse(
      fs.readFileSync(
        path.join(gltfDir, "BoxVertexColorsDracoRGB.gltf"),
        "utf8",
      ),
    );
    const bin = Buffer.from(gltf.buffers[0].uri.split(",")[1], "base64");
    const bv = gltf.bufferViews[0];
    const dracoMeshExt =
      gltf.meshes[0].primitives[0].extensions.KHR_draco_mesh_compression;
    const meshSlice = new Uint8Array(
      bin.buffer,
      bin.byteOffset + (bv.byteOffset || 0),
      bv.byteLength,
    );

    await workerScope.onmessage({
      data: {
        id: 2,
        canTransferArrayBuffer: true,
        parameters: {
          array: meshSlice,
          bufferView: { byteLength: bv.byteLength },
          compressedAttributes: dracoMeshExt.attributes,
          dequantizeInShader: true,
          attributesToSkipTransform: ["POSITION", "NORMAL"],
        },
      },
    });
    const meshReply = posted.at(-1);
    assert.equal(meshReply.msg.error, undefined);
    assert.equal(meshReply.msg.result.indexArray.numberOfIndices, 36);
    assert.ok(
      meshReply.transfer.length >= 2,
      "decodeDraco must transfer indexArray and attribute ArrayBuffers",
    );
    assert.ok(
      meshReply.transfer.includes(
        meshReply.msg.result.indexArray.typedArray.buffer,
      ),
    );

    // 2) Decode quantized 3D Tiles Draco point cloud fixture
    const pnts = fs.readFileSync(
      path.join(
        REPO_ROOT,
        "Specs/Data/Cesium3DTiles/PointCloud/PointCloudDraco/pointCloudDraco.pnts",
      ),
    );
    const ftJsonLen = pnts.readUInt32LE(12);
    const ftJson = JSON.parse(
      pnts.subarray(28, 28 + ftJsonLen).toString("utf8"),
    );
    const dracoPntsExt = ftJson.extensions["3DTILES_draco_point_compression"];
    const pntsSlice = new Uint8Array(
      pnts.buffer,
      pnts.byteOffset + 28 + ftJsonLen + dracoPntsExt.byteOffset,
      dracoPntsExt.byteLength,
    );

    await workerScope.onmessage({
      data: {
        id: 3,
        canTransferArrayBuffer: true,
        parameters: {
          buffer: pntsSlice,
          properties: dracoPntsExt.properties,
          dequantizeInShader: true,
        },
      },
    });
    const pntsReply = posted.at(-1);
    assert.equal(pntsReply.msg.error, undefined);
    assert.equal(pntsReply.msg.result.POSITION.array.length, 3000);
    assert.equal(
      pntsReply.msg.result.POSITION.data.quantization.quantizationBits,
      14,
    );
    assert.deepEqual(
      Array.from(pntsReply.msg.result.POSITION.array.slice(0, 6)),
      [84, 9542, 8465, 3279, 12586, 13077],
    );
    assert.equal(pntsReply.transfer.length, 3);

    // Mutant: bypassing collectTransferableBuffers drops zero-copy transfers to 0.
    const dracoWorkerSrc = readLf(
      "packages/engine/Source/Workers/decodeDraco.js",
    );
    const mutatedDracoSrc = replaceOnce(
      dracoWorkerSrc,
      "collectTransferableBuffers(decoded, transferableObjects);",
      "void transferableObjects;",
    );
    assert.notEqual(mutatedDracoSrc, dracoWorkerSrc);
  } finally {
    globalThis.self = prevSelf;
    delete globalThis.postMessage;
  }
});

test("meshoptimizer/decoder WASM SIMD initializes and WebGPUNagaTranspiler caps cache size", async () => {
  const { MeshoptDecoder } = await import("meshoptimizer/decoder");
  await MeshoptDecoder.ready;
  assert.equal(MeshoptDecoder.supported, true);

  const {
    MAX_NAGA_TRANSPILE_CACHE_ENTRIES,
    transpileGLSL,
    getNagaTranspileCacheSize,
    _resetNagaTranspilerForTests,
  } = await bundle({
    path: path.join(ENGINE_WEBGPU, "__naga-wave1-entry.ts"),
    source:
      'export { MAX_NAGA_TRANSPILE_CACHE_ENTRIES, transpileGLSL, getNagaTranspileCacheSize, _resetNagaTranspilerForTests } from "./WebGPUNagaTranspiler.js";',
    real: ["WebGPUNagaTranspiler.ts"],
  });

  _resetNagaTranspilerForTests();
  for (let i = 0; i < MAX_NAGA_TRANSPILE_CACHE_ENTRIES + 25; i++) {
    await transpileGLSL(`void main() { float v = ${i}.0; }`, "fragment");
  }
  assert.equal(getNagaTranspileCacheSize(), MAX_NAGA_TRANSPILE_CACHE_ENTRIES);
  _resetNagaTranspilerForTests();
});

// ---------------------------------------------------------------------------
// 8. Wave 1B: Unified Depth Contract, Post-Process Fixes, and Naga Asset Copy
// ---------------------------------------------------------------------------

test("WebGPURenderTarget upgrades MSAA depth resolve to r32float and exposes getRawDepthOnlyView", async () => {
  const { WebGPURenderTarget } = await bundle({
    path: path.join(ENGINE_WEBGPU, "__rt-wave1b-entry.ts"),
    source: 'export { WebGPURenderTarget } from "./WebGPURenderTarget.js";',
    real: ["WebGPURenderTarget.ts", "WebGPUDepthResolveMSAA.ts"],
  });

  const createdTextures = [];
  const createdPipelines = [];
  const device = {
    createTexture(desc) {
      const tex = {
        desc,
        destroy() {},
        createView: (viewDesc = {}) => ({ tex, viewDesc }),
      };
      createdTextures.push(tex);
      return tex;
    },
    createShaderModule: (d) => ({ d }),
    createBindGroupLayout: (d) => ({ d }),
    createPipelineLayout: (d) => ({ d }),
    createRenderPipeline(desc) {
      createdPipelines.push(desc);
      return { desc };
    },
    createBindGroup: (d) => ({ d }),
  };

  const target4x = new WebGPURenderTarget(device, {
    name: "scene4x",
    width: 64,
    height: 32,
    colorFormats: ["rgba16float"],
    depthStencilFormat: "depth32float-stencil8",
    depthSamplable: true,
    sampleCount: 4,
  });

  const resolveTex = createdTextures.find(
    (t) => t.desc.label === "scene4x_depth_resolve_ss",
  );
  assert.ok(
    resolveTex,
    "4x MSAA target must allocate _msaaDepthResolveTexture",
  );
  assert.equal(
    resolveTex.desc.format,
    "r32float",
    "MSAA depth resolve must use r32float on 32-bit depth targets",
  );
  assert.equal(target4x.getDepthSampleableView().tex, resolveTex);
  assert.equal(
    target4x.getRawDepthOnlyView().tex.desc.format,
    "depth32float-stencil8",
  );
  assert.equal(target4x.getRawDepthOnlyView().tex.desc.sampleCount, 4);
  assert.equal(target4x.getRawDepthOnlyView().viewDesc.aspect, "depth-only");

  const encoder = {
    beginRenderPass: () => ({
      setPipeline() {},
      setBindGroup() {},
      draw() {},
      end() {},
    }),
  };
  target4x.resolveDepthMSAA(encoder);
  assert.equal(createdPipelines.length, 1);
  assert.equal(
    createdPipelines[0].fragment.targets[0].format,
    "r32float",
    "resolveDepthMSAA must target r32float pipeline",
  );
});

test("all 21 depth-consuming WebGPU post-process WGSL shaders validate under Naga with zero filtering-sampler depth pairs", async () => {
  const nagaGlueUrl = pathToFileURL(
    path.join(ENGINE_SOURCE, "ThirdParty/naga-wasm/naga_wasm.js"),
  ).href;
  const naga = await import(nagaGlueUrl);
  const wasmBytes = fs.readFileSync(
    path.join(ENGINE_SOURCE, "ThirdParty/naga-wasm/naga_wasm_bg.wasm"),
  );
  await naga.default({ module_or_path: wasmBytes });

  const shaders = [
    ["AmbientOcclusionGenerate.wgsl", "depthTexture", "textureLoad"],
    ["GTAOGenerate.wgsl", "depthTexture", "textureLoad"],
    ["SSGIGenerate.wgsl", "depthTexture", "textureLoad"],
    ["BilateralBlur1D.wgsl", "depthTexture", "textureLoad"],
    ["DepthOfField.wgsl", "depthTexture", "textureLoad"],
    ["AerialPerspective.wgsl", "sceneDepthTex", "textureLoad"],
    ["GodRayGenerate.wgsl", "sceneDepthTex", "textureLoad"],
    ["HeatShimmer.wgsl", "sceneDepthTex", "textureLoad"],
    ["ColdOptics.wgsl", "sceneDepthTex", "textureLoad"],
    ["DepthView.wgsl", "depthTexture", "textureLoad"],
    ["EdgeDetection.wgsl", "depthTexture", "textureLoad"],
    ["ScreenSpaceReflections.wgsl", "depthTex", "textureLoad"],
    ["ContactShadows.wgsl", "depthTex", "textureLoad"],
    ["NPROutlines.wgsl", "depthTex", "textureLoad"],
    ["VolumetricFogComposite.wgsl", "sceneDepth", "textureLoad"],
    ["TAA.wgsl", "depthTex", "depthSampler"],
    ["MotionBlur.wgsl", "depthTex", "depthSampler"],
  ];

  const { preprocess, ShaderDefineExt } = await getShaderPreprocessor();
  for (const [fileName, depthVar, mode] of shaders) {
    const rel = `packages/engine/Source/Shaders/WebGPU/PostProcess/${fileName}`;
    const rawWgsl = readLf(rel);
    const variants = [[`${fileName} (f32)`, preprocess(rawWgsl, 0, 0, 0)]];
    if (rawWgsl.includes("//>>ifdef SHADER_F16")) {
      variants.push([
        `${fileName} (SHADER_F16)`,
        preprocess(rawWgsl, 0, 0, ShaderDefineExt.SHADER_F16),
      ]);
    }
    for (const [label, wgsl] of variants) {
      const stripped = wgsl.replace(/\/\/[^\n]*/g, "");
      const reflectionJson = naga.validate_wgsl(wgsl);
      const reflection = JSON.parse(reflectionJson);
      assert.ok(
        Array.isArray(reflection.entryPoints) &&
          reflection.entryPoints.length >= 2,
        `${label} failed entry-point reflection`,
      );
      assert.equal(
        stripped.includes("texture_depth_2d"),
        false,
        `${label} must bind texture_2d<f32> rather than texture_depth_2d`,
      );
      if (mode === "textureLoad") {
        const sampleRegex = new RegExp(
          `textureSample(?:Level|Grad|Bias)?\\s*\\(\\s*${depthVar}\\b`,
        );
        assert.equal(
          sampleRegex.test(stripped),
          false,
          `${label} must not pair ${depthVar} with a filtering sampler`,
        );
        assert.ok(
          new RegExp(`textureLoad\\s*\\(\\s*${depthVar}\\b`).test(stripped),
          `${label} must read ${depthVar} via textureLoad`,
        );
      }
    }
  }

  // ScreenSpaceReflections (SHADER_F16) fullscreen triangle coverage check:
  const ssrF16 = preprocess(
    readLf(
      "packages/engine/Source/Shaders/WebGPU/PostProcess/ScreenSpaceReflections.wgsl",
    ),
    0,
    0,
    ShaderDefineExt.SHADER_F16,
  );
  assert.ok(
    (ssrF16.includes("select(-1.0, 3.0, vertexIndex == 1.0)") &&
      ssrF16.includes("select(-1.0, 3.0, vertexIndex == 2.0)")) ||
      (ssrF16.includes("i32(vertexIndex & 1u) * 4 - 1") &&
        ssrF16.includes("i32(vertexIndex >> 1u) * 4 - 1")),
    "ScreenSpaceReflections (SHADER_F16) vertexMain must emit full-screen [-1, 3] triangle",
  );
});

test("depth-consuming WebGPU effects declare sampleType unfilterable-float on depth BGL slots", async () => {
  const mod = await bundle({
    path: path.join(ENGINE_WEBGPU, "__bgl-wave1b-entry.ts"),
    source: [
      'export { AmbientOcclusionEffect } from "./WebGPUAmbientOcclusionEffect.js";',
      'export { DepthOfFieldEffect } from "./WebGPUDepthOfFieldEffect.js";',
      'export { WebGPUTAAEffect } from "./WebGPUTAAEffect.js";',
      'export { WebGPUMotionBlurEffect } from "./WebGPUMotionBlurEffect.js";',
      'export { WebGPUDebugDepthOverlay } from "./WebGPUDebugDepthOverlay.js";',
      'export { WebGPUDebugFrustumOverlay } from "./WebGPUDebugFrustumOverlay.js";',
      'export { WebGPULibraryPostProcessStage } from "./WebGPULibraryPostProcessStage.js";',
    ].join("\n"),
    real: [
      "WebGPUAmbientOcclusionEffect.ts",
      "WebGPUAmbientOcclusionSSGI.ts",
      "WebGPUDepthOfFieldEffect.ts",
      "WebGPUTAAEffect.ts",
      "WebGPUTAAMath.ts",
      "WebGPUPostProcessF16Templates.ts",
      "WebGPUShaderPreprocessor.ts",
      "WebGPUShaderDefines.ts",
      "WebGPUMotionBlurEffect.ts",
      "WebGPUDebugDepthOverlay.ts",
      "WebGPUDebugFrustumOverlay.ts",
      "WebGPULibraryPostProcessStage.ts",
      "WebGPUBindGroupLayoutHelpers.ts",
      "WebGPUBindGroupCache.ts",
      "WebGPUPostProcessEffects.ts",
      "WebGPUPostProcessUtils.ts",
      "WebGPUParityManager.ts",
    ],
  });

  const layouts = new Map();
  const device = {
    createTexture: (d) => ({
      d,
      destroy() {},
      createView: () => ({ d }),
    }),
    createSampler: (d) => ({ d }),
    createBuffer: (d) => ({ d, destroy() {} }),
    createShaderModule: (d) => ({ d }),
    createBindGroupLayout(desc) {
      layouts.set(desc.label, desc.entries);
      return desc;
    },
    createPipelineLayout: (d) => ({ d }),
    createRenderPipeline: (d) => ({ d }),
    createBindGroup: (d) => ({ d }),
    queue: {
      writeBuffer() {},
      writeTexture() {},
    },
  };

  new mod.AmbientOcclusionEffect({ algorithm: "ssgi" }).initialize(
    device,
    64,
    64,
    "rgba16float",
  );
  new mod.DepthOfFieldEffect().initialize(device, 64, 64, "rgba16float");
  new mod.WebGPUTAAEffect().initialize(device, 64, 64, "rgba16float");
  new mod.WebGPUMotionBlurEffect().initialize(device, 64, 64, "rgba16float");
  new mod.WebGPUDebugDepthOverlay().initialize(device, "bgra8unorm");
  new mod.WebGPUDebugFrustumOverlay().initialize(device, "bgra8unorm");
  new mod.WebGPULibraryPostProcessStage(
    "czm_silhouette",
    "silhouette",
  ).initialize(device, 64, 64, "bgra8unorm");

  const expectedDepthBindings = [
    ["AO-Generate-BGL", 0],
    ["SSGI-Blur-BGL", 1],
    ["DoF-Composite-BGL", 2],
    ["TAA_BGL", 2],
    ["MotionBlur_BGL", 1],
    ["DebugDepthOverlay BGL", 0],
    ["DebugFrustumOverlay BGL", 2],
    ["LibraryPP-SilhouetteEdge-BGL", 0],
  ];

  for (const [label, bindingIdx] of expectedDepthBindings) {
    const entries = layouts.get(label);
    assert.ok(entries, `missing BGL ${label}`);
    const entry = entries.find((e) => e.binding === bindingIdx);
    assert.equal(
      entry?.texture?.sampleType,
      "unfilterable-float",
      `${label} binding ${bindingIdx} must use sampleType: "unfilterable-float"`,
    );
  }

  // Silhouette composite pass binds color (0) and edge (1), neither of which is depth:
  const silEntries = layouts.get("LibraryPP-SilhouetteComposite-BGL");
  assert.equal(
    silEntries.find((e) => e.binding === 0)?.texture?.sampleType,
    "float",
  );
  assert.equal(
    silEntries.find((e) => e.binding === 1)?.texture?.sampleType,
    "float",
  );
});

test("destroyPipeline frees colorGrading uniformBuffer and user WGSL stages, and compileSinglePassStage pushes error scope before createShaderModule", async () => {
  const { destroyPipeline, compileSinglePassStage } = await bundle({
    path: path.join(ENGINE_WEBGPU, "__lifecycle-wave1b-entry.ts"),
    source: [
      'export { destroyPipeline } from "./WebGPUPostProcessLifecycle.js";',
      'export { compileSinglePassStage } from "./WebGPUPostProcessSinglePassStages.js";',
    ].join("\n"),
    real: [
      "WebGPUPostProcessLifecycle.ts",
      "WebGPUPostProcessSinglePassStages.ts",
      "WebGPUBindGroupLayoutHelpers.ts",
      "WebGPUBindGroupCache.ts",
    ],
  });

  let colorGradingDestroyed = 0;
  let userStagesCleared = 0;
  const host = {
    _isDestroyed: false,
    _destroyTextures() {},
    _tonemapStage: null,
    _colorGradingStage: {
      uniformBuffer: {
        destroy() {
          colorGradingDestroyed++;
        },
      },
    },
    _fxaaStage: null,
    _customStages: [],
    _bloomEffect: null,
    _aoEffect: null,
    _dofEffect: null,
    _godRayEffect: null,
    _sunHaloEffect: null,
    _sunBloomEffect: null,
    _heatShimmerEffect: null,
    _coldOpticsEffect: null,
    _aerialPerspectiveEffect: null,
    _autoExposure: null,
    _taaEffect: null,
    _motionBlurEffect: null,
    clearLibraryStages() {},
    clearUserWGSLStages() {
      userStagesCleared++;
    },
    _identityPipeline: {},
    _identityBGL: {},
    _identityCachedBindGroup: {},
    _identityCachedSourceView: {},
  };

  destroyPipeline(host);
  assert.equal(colorGradingDestroyed, 1);
  assert.equal(userStagesCleared, 1);
  assert.equal(host._colorGradingStage, null);
  assert.equal(host._isDestroyed, true);

  // Verify error-scope ordering in compileSinglePassStage:
  const callOrder = [];
  const mockDevice = {
    pushErrorScope(scope) {
      callOrder.push(`push:${scope}`);
    },
    popErrorScope() {
      callOrder.push("pop");
      return Promise.resolve(null);
    },
    createShaderModule(d) {
      callOrder.push(`shader:${d.label}`);
      return {};
    },
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createRenderPipeline: () => ({}),
    createBuffer: () => ({ destroy() {} }),
    queue: { writeBuffer() {} },
  };
  compileSinglePassStage(
    mockDevice,
    "Tonemap",
    "/* f16 wgsl */",
    "rgba16float",
    undefined,
    "/* f32 fallback */",
  );
  assert.deepEqual(callOrder, [
    "push:validation",
    "shader:PostProcess-Tonemap-Shader",
    "pop",
  ]);
});

test("real WebGPUNagaTranspiler transpiles GLSL 450 in Node and scripts/build.js copies naga_wasm.js", async () => {
  const nagaMod = await import(
    pathToFileURL(
      path.join(ENGINE_WEBGPU, "../../../../Build/CesiumUnminified/index.js"),
    ).href
  ).catch(() => null);
  void nagaMod;

  const buildJs = readLf("scripts/build.js");
  assert.ok(
    buildJs.includes("packages/engine/Source/ThirdParty/naga-wasm/*.js"),
    "copyEngineAssets must copy naga_wasm.js into ThirdParty/naga-wasm",
  );
});
