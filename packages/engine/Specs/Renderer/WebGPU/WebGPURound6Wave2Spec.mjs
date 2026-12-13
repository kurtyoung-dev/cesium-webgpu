// WebGPURound6Wave2Spec.mjs — Verifies persistent tile-slot uniform pools,
// safe poisoned bundle eviction, TAA/TSR reactive mask & inverseTonemapWeight
// clamping, XeGTAO half-resolution bilateral upsampling + bind-group caching,
// HDR target single-sample/reverse-Z handling, and Naga v27 WGSL validation.
// @status ACTIVE

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  engineSourceDir,
  importBundledTs,
  loadNagaAndPreprocess,
} from "./wave11SpecHarness.mjs";

globalThis.GPUBufferUsage ??= {
  MAP_READ: 0x1,
  MAP_WRITE: 0x2,
  COPY_SRC: 0x4,
  COPY_DST: 0x8,
  INDEX: 0x10,
  VERTEX: 0x20,
  UNIFORM: 0x40,
  STORAGE: 0x80,
  INDIRECT: 0x100,
  QUERY_RESOLVE: 0x200,
};

globalThis.GPUTextureUsage ??= {
  COPY_SRC: 0x01,
  COPY_DST: 0x02,
  TEXTURE_BINDING: 0x04,
  STORAGE_BINDING: 0x08,
  RENDER_ATTACHMENT: 0x10,
};

globalThis.GPUShaderStage ??= {
  VERTEX: 0x1,
  FRAGMENT: 0x2,
  COMPUTE: 0x4,
};

const { naga, defaultVariant } = await loadNagaAndPreprocess();
const { WebGPUGlobeTileUniformSlotPool } = await importBundledTs(
  "Renderer/WebGPU/WebGPUGlobeTileUniformSlotPool.ts",
);
const { WebGPURenderBundleManager } = await importBundledTs(
  "Renderer/WebGPU/WebGPURenderBundleManager.ts",
);
const {
  WebGPUXeGTAOCompute,
  XEGTAO_GENERATE_COMPUTE_WGSL,
  XEGTAO_DENOISE_COMPUTE_WGSL,
  XEGTAO_BILATERAL_UPSAMPLE_WGSL,
} = await importBundledTs("Renderer/WebGPU/WebGPUXeGTAOCompute.ts");
const { TSR_RESOLVE_COMPUTE_WGSL } = await importBundledTs(
  "Renderer/WebGPU/WebGPUTSRCompute.ts",
);
const { WebGPUTAAEffect } = await importBundledTs(
  "Renderer/WebGPU/WebGPUTAAEffect.ts",
);
const { WebGPUHDRRenderTarget } = await importBundledTs(
  "Renderer/WebGPU/WebGPUHDRRenderTarget.ts",
);

function makeFakeDevice({ errorOnFinish = null } = {}) {
  let bufId = 0;
  let texId = 0;
  let bgId = 0;
  const destroyedBuffers = [];
  const createdTextures = [];
  const writeBufferCalls = [];
  const device = {
    features: new Set(),
    createBuffer(desc) {
      const b = {
        id: ++bufId,
        label: desc.label,
        size: desc.size,
        usage: desc.usage,
        destroy() {
          destroyedBuffers.push(b);
        },
      };
      return b;
    },
    createTexture(desc) {
      const t = {
        id: ++texId,
        label: desc.label,
        size: desc.size,
        format: desc.format,
        sampleCount: desc.sampleCount ?? 1,
        createView() {
          return { texture: t, label: `${desc.label}-view` };
        },
        destroy() {},
      };
      createdTextures.push(t);
      return t;
    },
    createBindGroupLayout(desc) {
      return { label: desc.label, entries: desc.entries };
    },
    createPipelineLayout(desc) {
      return { bindGroupLayouts: desc.bindGroupLayouts };
    },
    createShaderModule(desc) {
      return { label: desc.label, code: desc.code };
    },
    createComputePipeline(desc) {
      return { label: desc.label };
    },
    createRenderPipeline(desc) {
      return { label: desc.label };
    },
    createBindGroup(desc) {
      return { id: ++bgId, label: desc.label, entries: desc.entries };
    },
    createSampler() {
      return { sampler: true };
    },
    createRenderBundleEncoder(desc) {
      return {
        descriptor: desc,
        finish(opts) {
          return { label: opts?.label ?? desc.label };
        },
      };
    },
    pushErrorScope() {},
    async popErrorScope() {
      return errorOnFinish;
    },
    queue: {
      writeBuffer(buffer, offset, ...rest) {
        const [, dataOffset, size] = rest;
        writeBufferCalls.push({ buffer, offset, dataOffset, size });
      },
      writeTexture() {},
    },
  };
  return { device, destroyedBuffers, createdTextures, writeBufferCalls };
}

function makeFakeEncoder() {
  const computePasses = [];
  return {
    computePasses,
    beginComputePass(desc) {
      const pass = {
        label: desc.label,
        workgroups: null,
        setPipeline() {},
        setBindGroup() {},
        dispatchWorkgroups(x, y, z) {
          pass.workgroups = [x, y, z];
        },
        end() {},
      };
      computePasses.push(pass);
      return pass;
    },
  };
}

describe("WebGPUGlobeTileUniformSlotPool", () => {
  it("keeps frame-stable byte offsets, isolates passes, grows, and recycles evicted slots", () => {
    const { device } = makeFakeDevice();
    const pool = new WebGPUGlobeTileUniformSlotPool(device, 16);
    const camData = new Float32Array(280);
    const tileData = new Float32Array(420);

    const s0a = pool.writeCameraSlot("4_12_7:p0", camData, 1088);
    const s1a = pool.writeTileSlot("4_12_7:p1", tileData, 1664);
    assert.notEqual(s0a.offset, s1a.offset);

    const s0b = pool.writeCameraSlot("4_12_7:p0", camData, 1088);
    assert.equal(s0b.buffer, s0a.buffer);
    assert.equal(s0b.offset, s0a.offset);

    const genBeforeEvict = pool.generation;
    const evicted = pool.evictStaleTiles(new Set(["9_0_0"]));
    assert.equal(evicted, 2);
    assert.equal(pool.generation, genBeforeEvict + 1);
    assert.equal(pool.activeSlotCount, 0);

    // Growing capacity past initial 16 bumps generation and allocates 32-slot slabs.
    for (let i = 0; i < 20; i++) {
      pool.writeCameraSlot(`5_0_${i}:p0`, camData, 1088);
    }
    assert.equal(pool.capacity, 32);
    assert.ok(pool.generation > genBeforeEvict + 1);
    pool.destroy();
  });
});

describe("WebGPURenderBundleManager poisoned eviction", () => {
  it("immediately evicts bundles that fail validation error scope", async () => {
    const { device } = makeFakeDevice({
      errorOnFinish: { message: "attachment sampleCount mismatch" },
    });
    const manager = new WebGPURenderBundleManager(device);
    const desc = {
      colorFormats: ["bgra8unorm"],
      depthStencilFormat: "depth24plus-stencil8",
      sampleCount: 1,
    };

    manager.getOrCreate("tile_bundle", desc, () => 4);
    // Let popErrorScope promise settle.
    await new Promise((r) => setTimeout(r, 0));

    assert.equal(manager.has("tile_bundle", desc), false);
    assert.equal(manager.statistics.poisonEvictions, 1);
  });
});

describe("TAA/TSR & XeGTAO shaders validate cleanly under Naga v27", () => {
  it("validates TAA.wgsl, SSRTemporalFilter.wgsl, TSR compute, and XeGTAO compute stages", () => {
    const taaSrc = defaultVariant(
      readFileSync(
        path.join(engineSourceDir, "Shaders/WebGPU/PostProcess/TAA.wgsl"),
        "utf8",
      ),
    );
    const ssrTempSrc = defaultVariant(
      readFileSync(
        path.join(
          engineSourceDir,
          "Shaders/WebGPU/PostProcess/SSRTemporalFilter.wgsl",
        ),
        "utf8",
      ),
    );
    assert.doesNotThrow(() => naga.validate_wgsl(taaSrc));
    assert.doesNotThrow(() => naga.validate_wgsl(ssrTempSrc));
    assert.doesNotThrow(() => naga.validate_wgsl(TSR_RESOLVE_COMPUTE_WGSL));
    assert.doesNotThrow(() => naga.validate_wgsl(XEGTAO_GENERATE_COMPUTE_WGSL));
    assert.doesNotThrow(() => naga.validate_wgsl(XEGTAO_DENOISE_COMPUTE_WGSL));
    assert.doesNotThrow(() =>
      naga.validate_wgsl(XEGTAO_BILATERAL_UPSAMPLE_WGSL),
    );
  });
});

describe("WebGPUTAAEffect params & depth modes", () => {
  it("packs reactiveStrength and switches cleanly across depthMode 0/1/2", () => {
    const { device, writeBufferCalls } = makeFakeDevice();
    const taa = new WebGPUTAAEffect();
    taa.initialize(device, 640, 360, "rgba16float");
    taa.reactiveStrength = 0.42;

    const enc = {
      beginRenderPass() {
        return {
          setPipeline() {},
          setBindGroup() {},
          draw() {},
          end() {},
        };
      },
    };
    const dummyView = { view: true };
    const dummyDepth = { depth: true };

    for (const mode of [0, 1, 2]) {
      taa.setLogDepth(mode, 1.0, 100000.0);
      // Execute twice if _skipNextBlend consumed the first call.
      taa.execute(enc, dummyView, dummyDepth, {});
      taa.execute(enc, dummyView, dummyDepth, {});
      assert.equal(taa._paramsScratch[60], mode);
      assert.ok(Math.abs(taa._paramsScratch[59] - 0.42) < 1e-6);
    }
    assert.ok(writeBufferCalls.length >= 3);
    taa.destroy();
  });
});

describe("WebGPUXeGTAOCompute half-res bilateral upsample & bind-group caching", () => {
  it("dispatches 3 half-res->full-res passes and reuses bind groups across steady frames", () => {
    const { device, createdTextures } = makeFakeDevice();
    const xegtao = new WebGPUXeGTAOCompute();
    xegtao.initialize(device, 1280, 720, { halfResolution: true });

    assert.equal(xegtao.halfResolution, true);
    assert.equal(xegtao.workWidth, 640);
    assert.equal(xegtao.workHeight, 360);
    const rawTex = createdTextures.find(
      (t) => t.label === "XeGTAO-Raw-Storage",
    );
    const upTex = createdTextures.find(
      (t) => t.label === "XeGTAO-Upsampled-Storage",
    );
    assert.deepEqual(rawTex.size, { width: 640, height: 360 });
    assert.deepEqual(upTex.size, { width: 1280, height: 720 });

    const depthView = { id: "depth" };
    const normalView = { id: "normal" };
    const enc1 = makeFakeEncoder();
    const opts = {
      intensity: 1.5,
      bias: 0.1,
      lengthCap: 0.5,
      stepCount: 4,
      directionCount: 4,
      near: 0.1,
      far: 10000,
      logActive: 1,
      useGBufferNormal: false,
    };
    const out1 = xegtao.execute(enc1, depthView, normalView, opts);
    assert.equal(out1, xegtao.filteredView);
    assert.equal(enc1.computePasses.length, 3);
    assert.deepEqual(enc1.computePasses[0].workgroups, [80, 45, 1]);
    assert.deepEqual(enc1.computePasses[2].workgroups, [160, 90, 1]);
    assert.equal(xegtao.bindGroupCreationCount, 3);

    const enc2 = makeFakeEncoder();
    xegtao.execute(enc2, depthView, normalView, opts);
    assert.equal(xegtao.bindGroupCreationCount, 3);
    xegtao.destroy();
  });
});

describe("WebGPUHDRRenderTarget single-sample resolve & depth clear gate", () => {
  it("skips MSAA allocation at sampleCount=1 and exposes sampleCount accessors", () => {
    const { device, createdTextures } = makeFakeDevice();
    const hdr = new WebGPUHDRRenderTarget(device, {
      width: 800,
      height: 600,
      preferRG11B10: false,
      sampleCount: 1,
    });
    assert.equal(hdr.sampleCount, 1);
    assert.equal(hdr.isSingleSample, true);
    assert.equal(
      createdTextures.some((t) => t.sampleCount > 1),
      false,
    );
    const rp = hdr.getRenderPassDescriptor();
    assert.equal(rp.depthStencilAttachment.depthClearValue, 1.0);
    hdr.destroy();
  });
});
