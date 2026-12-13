// WebGPUHorizon3Pillar4And5Spec.mjs — Verifies Horizon 3 / Batch H (Pillars 4 & 5):
// 1. WebGPUContext.buildRenderCommand override + RenderCommand native WebGPU
//    unwrapping in WebGPUSceneRendererCommandBatch.executeWebGPUCommand (closes
//    NEW-WEBGPU-CONTEXT-BUILDRENDERCOMMAND-MISSING-OVERRIDE).
// 2. WebGPUIndirectDrawManager range submitBatch, reusable flush scratch, and
//    multiDrawIndexedIndirect / multiDrawIndirect fast path + standard fallback.
// 3. prepareBatchIndirectRunsAndSpheres steady-state buffer reuse and RTE spheres.
// 4. Pillar 5 layering boundary (0 Scene -> Renderer/WebGPU imports, pinned Core
//    allowlist, <= 999L ceiling, WebGPUModelMetadata facade parity).
// @status ACTIVE

import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import ts from "typescript";

import { enableEngineTsResolution } from "../../../../../Tools/visual-regression/lib/engine-ts-resolver.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../../../..");
const engineSourceDir = path.join(repoRoot, "packages/engine/Source");

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".ts")) {
      const source = fs.readFileSync(fileURLToPath(url), "utf8");
      return {
        format: "module",
        source: ts.transpileModule(source, {
          compilerOptions: {
            module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ES2022,
            verbatimModuleSyntax: false,
          },
        }).outputText,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

enableEngineTsResolution();

globalThis.GPUMapMode ??= { READ: 1, WRITE: 2 };
globalThis.GPUTextureUsage ??= Object.freeze({
  COPY_SRC: 1,
  COPY_DST: 2,
  TEXTURE_BINDING: 4,
  STORAGE_BINDING: 8,
  RENDER_ATTACHMENT: 16,
  TRANSIENT_ATTACHMENT: 32,
});
globalThis.GPUBufferUsage ??= Object.freeze({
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
});
globalThis.GPUShaderStage ??= Object.freeze({
  VERTEX: 1,
  FRAGMENT: 2,
  COMPUTE: 4,
});

const importEngine = (relPath) =>
  import(pathToFileURL(path.join(engineSourceDir, relPath)).href);

const { default: WebGPUContext } = await importEngine(
  "Renderer/WebGPU/WebGPUContext.ts",
);
const { default: RenderCommand } = await importEngine(
  "Renderer/WebGPU/RenderCommand.js",
);
const { default: WebGPUDrawCommand } = await importEngine(
  "Renderer/WebGPU/WebGPUDrawCommand.ts",
);
const { executeWebGPUCommand, prepareBatchIndirectRunsAndSpheres } =
  await importEngine("Renderer/WebGPU/WebGPUSceneRendererCommandBatch.ts");
const { WebGPUIndirectDrawManager } = await importEngine(
  "Renderer/WebGPU/WebGPUIndirectDrawManager.ts",
);
const modelPropAttr = await importEngine(
  "Scene/Model/ModelPropertyAttributeData.js",
);
const webgpuModelMetadata = await importEngine(
  "Renderer/WebGPU/WebGPUModelMetadata.js",
);

function makeFakeDevice(writeLog = []) {
  return {
    features: new Set(),
    limits: {},
    queue: {
      writeBuffer(buffer, offset, data, dataOffset, size) {
        writeLog.push({ buffer, offset, data, dataOffset, size });
      },
      async onSubmittedWorkDone() {},
    },
    createBuffer(desc) {
      return {
        label: desc.label,
        size: desc.size,
        usage: desc.usage,
        destroy() {},
      };
    },
    destroy() {},
  };
}

function makeFakeContext(device) {
  const canvas = {
    width: 64,
    height: 64,
    clientWidth: 64,
    clientHeight: 64,
    getContext() {
      return {
        configure() {},
        unconfigure() {},
        getCurrentTexture: () => ({ createView: () => ({}) }),
      };
    },
  };
  const ctx = new WebGPUContext(canvas, {});
  ctx._device = device;
  return ctx;
}

function walkFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (/\.(js|ts)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

describe("Horizon 3 / Batch H — Pillars 4 & 5", () => {
  it("WebGPUContext.buildRenderCommand overrides GraphicsContext and executes via RenderCommand", () => {
    const ctx = makeFakeContext(makeFakeDevice());
    try {
      const hintOnly = new RenderCommand({
        shaderHint: "pbr",
        count: 6,
        instanceCount: 2,
      });
      const builtHint = hintOnly.getNativeCommand(ctx);
      assert.equal(builtHint.isWebGPUDrawCommand, true);
      assert.equal(builtHint.shaderHint, "pbr");
      assert.doesNotThrow(() => hintOnly.execute(ctx, {}));

      const pipeline = { label: "rc-pipeline" };
      const vb = { size: 64, label: "rc-vb" };
      const directDraw = ctx.buildRenderCommand({
        pipeline,
        vertexBuffer: vb,
        vertexCount: 12,
        instanceCount: 3,
      });
      assert.equal(directDraw instanceof WebGPUDrawCommand, true);

      const nativeRc = new RenderCommand({
        vertexData: { buffer: vb },
        count: 12,
        instanceCount: 3,
      });
      nativeRc.pipeline = pipeline;
      const builtDraw = nativeRc.getNativeCommand(ctx);
      assert.equal(builtDraw instanceof WebGPUDrawCommand, true);
      assert.equal(builtDraw.vertexCount, 12);
      assert.equal(builtDraw.instanceCount, 3);

      const calls = [];
      const passEncoder = {
        setPipeline(p) {
          calls.push(["pipeline", p]);
        },
        setVertexBuffer(slot, b) {
          calls.push(["vb", slot, b]);
        },
        draw(v, inst, fv, fi) {
          calls.push(["draw", v, inst, fv, fi]);
        },
      };
      ctx._currentRenderPassEncoder = passEncoder;
      executeWebGPUCommand(nativeRc, {}, ctx, {});
      assert.deepEqual(calls, [
        ["pipeline", pipeline],
        ["vb", 0, vb],
        ["draw", 12, 3, 0, 0],
      ]);
    } finally {
      ctx.destroy();
    }
  });

  it("WebGPUIndirectDrawManager supports zero-slice range submitBatch, reusable flush scratch, and multiDraw fallback", () => {
    const writes = [];
    const device = makeFakeDevice(writes);
    const manager = new WebGPUIndirectDrawManager(device, {
      maxDrawCalls: 16,
      indexed: true,
    });

    const commands = [
      { indexCount: 99, instanceCount: 1 },
      {
        indexCount: 12,
        instanceCount: 2,
        firstIndex: 6,
        baseVertex: 1,
        firstInstance: 0,
      },
      {
        _indexCount: 24,
        _instanceCount: 3,
        firstIndex: 18,
        baseVertex: 4,
        firstInstance: 2,
      },
      { indexCount: 88, instanceCount: 1 },
    ];
    manager.beginFrame();
    const first = manager.submitBatch(commands, 1, 3);
    assert.equal(first, 0);
    assert.equal(manager.drawCount, 2);
    const stats = manager.getStats();
    assert.equal(stats.totalInstances, 5);
    assert.equal(stats.totalVerticesOrIndices, 12 * 2 + 24 * 3);

    manager.flush();
    const firstCountWrite = writes.find(
      (w) => w.buffer === manager.drawCountBuffer,
    );
    assert.ok(firstCountWrite);
    assert.equal(firstCountWrite.data[0], 2);

    writes.length = 0;
    manager.beginFrame();
    manager.submitBatch(commands, 0, 1);
    manager.flush();
    const secondCountWrite = writes.find(
      (w) => w.buffer === manager.drawCountBuffer,
    );
    assert.ok(secondCountWrite);
    assert.equal(secondCountWrite.data[0], 1);
    assert.equal(secondCountWrite.data.buffer, firstCountWrite.data.buffer);

    const multiCalls = [];
    manager.executeBatchIndexed(
      {
        multiDrawIndexedIndirect(buf, off, cnt) {
          multiCalls.push([buf, off, cnt]);
        },
        drawIndexedIndirect() {
          throw new Error("should use multiDrawIndexedIndirect when available");
        },
      },
      1,
      4,
    );
    assert.deepEqual(multiCalls, [[manager.indirectBuffer, 20, 4]]);

    const fallbackCalls = [];
    manager.executeBatchIndexed(
      {
        drawIndexedIndirect(buf, off) {
          fallbackCalls.push([buf, off]);
        },
      },
      1,
      3,
    );
    assert.deepEqual(fallbackCalls, [
      [manager.indirectBuffer, 20],
      [manager.indirectBuffer, 40],
      [manager.indirectBuffer, 60],
    ]);
    manager.destroy();
  });

  it("prepareBatchIndirectRunsAndSpheres reuses per-context TypedArray scratch across frames", () => {
    const writes = [];
    const ctx = makeFakeContext(makeFakeDevice(writes));
    try {
      const pipeline = { label: "pipe" };
      const bindGroups = [{ label: "bg0" }];
      const vertexBuffers = [{ buffer: { size: 128 } }];
      const indexBuffer = { buffer: { size: 128 } };
      const cmds = [
        {
          isWebGPUDrawCommand: true,
          pipeline,
          bindGroups,
          vertexBuffers,
          indexBuffer,
          indexFormat: "uint16",
          indexCount: 36,
          instanceCount: 1,
          boundingVolume: { center: { x: 110, y: 220, z: 330 }, radius: 15 },
        },
        {
          isWebGPUDrawCommand: true,
          pipeline,
          bindGroups,
          vertexBuffers,
          indexBuffer,
          indexFormat: "uint16",
          indexCount: 48,
          instanceCount: 2,
          boundingVolume: undefined,
        },
      ];
      const camPos = { x: 100, y: 200, z: 300 };

      const frame1 = prepareBatchIndirectRunsAndSpheres(
        cmds,
        cmds.length,
        {},
        ctx,
        {},
        true,
        camPos,
      );
      assert.ok(frame1);
      assert.equal(frame1.runs.length, 1);
      assert.equal(frame1.soa.count, 2);
      assert.deepEqual(Array.from(frame1.soa.centerX), [10, 0]);
      assert.deepEqual(Array.from(frame1.soa.centerY), [20, 0]);
      assert.deepEqual(Array.from(frame1.soa.centerZ), [30, 0]);
      assert.deepEqual(Array.from(frame1.soa.radius), [
        15,
        Math.fround(1.0e12),
      ]);

      const frame2 = prepareBatchIndirectRunsAndSpheres(
        cmds,
        cmds.length,
        {},
        ctx,
        {},
        true,
        camPos,
      );
      assert.ok(frame2);
      assert.equal(frame2.soa.centerX.buffer, frame1.soa.centerX.buffer);
      assert.equal(frame2.soa.centerY.buffer, frame1.soa.centerY.buffer);
      assert.equal(frame2.soa.centerZ.buffer, frame1.soa.centerZ.buffer);
      assert.equal(frame2.soa.radius.buffer, frame1.soa.radius.buffer);
    } finally {
      ctx.destroy();
    }
  });

  it("enforces Pillar 5 layering boundaries, < 1000L ceilings, and WebGPUModelMetadata parity", () => {
    const sceneFiles = walkFiles(path.join(engineSourceDir, "Scene"));
    const sceneToWebgpu = [];
    for (const f of sceneFiles) {
      const txt = fs.readFileSync(f, "utf8");
      if (/^\s*import\b[^;]*Renderer\/WebGPU\//m.test(txt)) {
        sceneToWebgpu.push(path.relative(repoRoot, f));
      }
    }
    assert.deepEqual(
      sceneToWebgpu,
      [],
      `Scene must have 0 Renderer/WebGPU imports, found: ${sceneToWebgpu.join(", ")}`,
    );

    const pinnedCoreViolators = new Set([
      "AttributeCompression.js",
      "Cesium3DTilesTerrainGeometryProcessor.js",
      "Cesium3DTilesTerrainProvider.js",
      "PixelFormat.js",
      "TerrainMesh.js",
      "TerrainPicker.js",
      "VectorPipeline.js",
      "VectorProvider.js",
    ]);
    const coreFiles = walkFiles(path.join(engineSourceDir, "Core"));
    const unexpectedCoreImports = [];
    for (const f of coreFiles) {
      const base = path.basename(f);
      if (pinnedCoreViolators.has(base)) {
        continue;
      }
      const txt = fs.readFileSync(f, "utf8");
      if (/^\s*import\b[^;]*\.\.\/(Scene|Renderer)\//m.test(txt)) {
        unexpectedCoreImports.push(base);
      }
    }
    assert.deepEqual(
      unexpectedCoreImports,
      [],
      `Unexpected Core -> Scene/Renderer imports: ${unexpectedCoreImports.join(", ")}`,
    );

    for (const rel of [
      "packages/engine/Source/Renderer/WebGPU/RenderCommand.d.ts",
      "packages/engine/Source/Renderer/WebGPU/WebGPUIndirectDrawManager.ts",
      "packages/engine/Source/Renderer/WebGPU/WebGPUSceneRendererCommandBatch.ts",
      "packages/engine/Source/Scene/Model/ModelPropertyAttributeData.js",
      "packages/engine/Source/Renderer/WebGPU/WebGPUModelMetadata.js",
      "packages/engine/Specs/Renderer/WebGPU/WebGPUHorizon3Pillar4And5Spec.mjs",
    ]) {
      const txt = fs.readFileSync(path.join(repoRoot, rel), "utf8");
      const lines = txt.split("\n").length;
      assert.equal(lines <= 999, true, `${rel} exceeded 999 lines (${lines})`);
    }

    for (const lfRel of [
      "packages/engine/Source/Renderer/WebGPU/RenderCommand.d.ts",
      "packages/engine/Source/Renderer/WebGPU/WebGPUIndirectDrawManager.ts",
      "packages/engine/Source/Scene/Model/ModelPropertyAttributeData.js",
      "packages/engine/Specs/Renderer/WebGPU/WebGPUHorizon3Pillar4And5Spec.mjs",
    ]) {
      const txt = fs.readFileSync(path.join(repoRoot, lfRel), "utf8");
      assert.equal(txt.includes("\r"), false, `${lfRel} contains CR bytes`);
    }

    assert.equal(
      webgpuModelMetadata.resolveMetadataAttributeData,
      modelPropAttr.resolvePropertyAttributeVec4,
    );
    assert.equal(
      webgpuModelMetadata.primitiveHasPropertyAttribute,
      modelPropAttr.primitiveHasPropertyAttribute,
    );
    assert.equal(
      webgpuModelMetadata.resolvePropertyTableLayout,
      modelPropAttr.resolvePropertyTableLayout,
    );
    assert.equal(
      webgpuModelMetadata.primitiveHasPropertyTable,
      modelPropAttr.primitiveHasPropertyTable,
    );
    assert.equal(
      webgpuModelMetadata.PROPERTY_TABLE_BINDING,
      modelPropAttr.PROPERTY_TABLE_BINDING,
    );
    assert.equal(
      webgpuModelMetadata.PROPERTY_TABLE_SAMPLER_BINDING,
      modelPropAttr.PROPERTY_TABLE_SAMPLER_BINDING,
    );
    assert.equal(
      webgpuModelMetadata.resolvePropertyTextureLayout,
      modelPropAttr.resolvePropertyTextureLayout,
    );
    assert.equal(
      webgpuModelMetadata.primitiveHasPropertyTexture,
      modelPropAttr.primitiveHasPropertyTexture,
    );
  });
});
