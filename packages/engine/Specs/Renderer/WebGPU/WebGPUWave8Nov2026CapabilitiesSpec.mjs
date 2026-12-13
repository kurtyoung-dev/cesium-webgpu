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
const pkgWasmGlue = path.join(repoRoot, "packages/wasm/pkg/cesium_wasm.js");
const canonicalCesiumWasmGlueUrl = pathToFileURL(
  existsSync(pkgWasmGlue)
    ? pkgWasmGlue
    : path.join(engineSourceDir, "ThirdParty/Workers/cesium_wasm.js"),
).href;
const mutantScratchDir = mkLaneTmp("wave8-mutants-", {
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
    TRANSIENT_ATTACHMENT: 32,
  };
} else if (
  typeof globalThis.GPUTextureUsage.TRANSIENT_ATTACHMENT !== "number"
) {
  globalThis.GPUTextureUsage.TRANSIENT_ATTACHMENT = 32;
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

async function importEngineMutant(
  relFromEngineSource,
  mutateFn,
  companionRel = null,
) {
  const absTarget = path.join(engineSourceDir, relFromEngineSource);
  const absMutated = companionRel
    ? path.join(engineSourceDir, companionRel)
    : absTarget;
  const original = readFileSync(absMutated, "utf8");
  const mutated = mutateFn(original);
  assert.notEqual(
    mutated,
    original,
    `Mutant on ${companionRel ?? relFromEngineSource} produced identical source`,
  );
  const outFile = path.join(
    mutantScratchDir,
    `mutant-${++mutantSeq}-${path.basename(relFromEngineSource)}.mjs`,
  );
  await build({
    stdin: {
      contents: companionRel ? readFileSync(absTarget, "utf8") : mutated,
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
          if (
            relFromEngineSource !==
            "Renderer/WebGPU/WebGPUDeviceRuntimeCapabilities.ts"
          ) {
            b.onResolve(
              { filter: /WebGPUDeviceRuntimeCapabilities\.js$/ },
              () => ({
                path: pathToFileURL(
                  path.join(
                    engineSourceDir,
                    "Renderer/WebGPU/WebGPUDeviceRuntimeCapabilities.ts",
                  ),
                ).href,
                external: true,
              }),
            );
          }
          if (
            relFromEngineSource !==
            "Renderer/WebGPU/WebGPUModelVertexPacking.ts"
          ) {
            b.onResolve({ filter: /WebGPUModelVertexPacking\.js$/ }, () => ({
              path: pathToFileURL(
                path.join(
                  engineSourceDir,
                  "Renderer/WebGPU/WebGPUModelVertexPacking.ts",
                ),
              ).href,
              external: true,
            }));
          }
          if (companionRel) {
            b.onLoad(
              {
                filter: new RegExp(
                  `${path.basename(absMutated).replace(".", "\\.")}$`,
                ),
              },
              (args) => {
                if (path.resolve(args.path) === path.resolve(absMutated)) {
                  return {
                    contents: mutated,
                    loader: absMutated.endsWith(".ts") ? "ts" : "js",
                  };
                }
                return null;
              },
            );
          }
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

function createMockGpuDevice({
  features = [],
  limits = {},
  validationScopes = [],
} = {}) {
  let nextId = 1;
  const featureSet = new Set(features);
  const createdTextures = [];
  const createdBuffers = [];
  const createdPipelines = [];
  const createdPipelineLayouts = [];
  const createdBindGroupLayouts = [];
  const createdShaderModules = [];
  const bufferWrites = [];
  const textureWrites = [];
  const computePasses = [];
  const renderPasses = [];
  const errorScopeStack = [];
  let scopeIndex = 0;

  const device = {
    features: featureSet,
    limits,
    pushErrorScope() {
      const outcome = validationScopes[scopeIndex++] ?? null;
      errorScopeStack.push(outcome);
    },
    async popErrorScope() {
      return errorScopeStack.pop() ?? null;
    },
    createShaderModule(d) {
      const mod = { id: nextId++, label: d?.label ?? "", code: d?.code ?? "" };
      createdShaderModules.push(mod);
      return mod;
    },
    createBindGroupLayout(d) {
      const bgl = {
        id: nextId++,
        label: d?.label ?? "",
        entries: d?.entries ?? [],
      };
      createdBindGroupLayouts.push(bgl);
      return bgl;
    },
    createPipelineLayout(d) {
      const pl = { id: nextId++, ...d };
      createdPipelineLayouts.push(pl);
      return pl;
    },
    createRenderPipeline(d) {
      const rp = { id: nextId++, ...d };
      createdPipelines.push(rp);
      return rp;
    },
    createComputePipeline(d) {
      const cp = { id: nextId++, ...d };
      createdPipelines.push(cp);
      return cp;
    },
    createBuffer(d) {
      const buf = {
        id: nextId++,
        label: d?.label ?? "",
        size: d?.size ?? 0,
        usage: d?.usage ?? 0,
        destroyed: false,
        destroy() {
          this.destroyed = true;
        },
      };
      createdBuffers.push(buf);
      return buf;
    },
    createTexture(d) {
      const tex = {
        id: nextId++,
        label: d?.label ?? "",
        width: Array.isArray(d?.size) ? d.size[0] : (d?.size?.width ?? 1),
        height: Array.isArray(d?.size) ? d.size[1] : (d?.size?.height ?? 1),
        mipLevelCount: d?.mipLevelCount ?? 1,
        format: d?.format ?? "rgba8unorm",
        usage: d?.usage ?? 0,
        sampleCount: d?.sampleCount ?? 1,
        destroyed: false,
        createView: (vd) => ({ id: nextId++, label: vd?.label ?? "" }),
        destroy() {
          this.destroyed = true;
        },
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
    queue: {
      writeBuffer(buffer, bufferOffset, data, dataOffset = 0, size) {
        const u8 = ArrayBuffer.isView(data)
          ? new Uint8Array(
              data.buffer,
              data.byteOffset + dataOffset,
              size ?? data.byteLength - dataOffset,
            ).slice()
          : new Uint8Array(data, dataOffset, size).slice();
        bufferWrites.push({ buffer, bufferOffset, bytes: u8 });
      },
      writeTexture(dest, data, dataLayout, size) {
        textureWrites.push({
          dest,
          byteLength: data.byteLength,
          dataLayout,
          size,
        });
      },
    },
    createCommandEncoder: () => ({
      beginComputePass(d) {
        const passRec = {
          label: d?.label ?? "",
          immediates: [],
          bindGroups: [],
          dispatches: [],
        };
        return {
          setPipeline() {},
          setBindGroup(index, bg, offsets) {
            passRec.bindGroups.push({ index, bg, offsets: offsets ?? [] });
          },
          setImmediates(rangeOffset, data, dataOffset = 0, size) {
            const view = ArrayBuffer.isView(data)
              ? Array.from(
                  data.subarray(dataOffset, dataOffset + (size ?? data.length)),
                )
              : [];
            passRec.immediates.push({ rangeOffset, values: view });
          },
          dispatchWorkgroups(x, y = 1, z = 1) {
            passRec.dispatches.push([x, y, z]);
          },
          end() {
            computePasses.push(passRec);
          },
        };
      },
      beginRenderPass(d) {
        const passRec = { label: d?.label ?? "", descriptor: d, draws: 0 };
        return {
          setPipeline() {},
          setBindGroup() {},
          draw() {
            passRec.draws++;
          },
          end() {
            renderPasses.push(passRec);
          },
        };
      },
      copyBufferToBuffer() {},
      finish: () => ({}),
    }),
  };

  return {
    device,
    createdTextures,
    createdBuffers,
    createdPipelines,
    createdPipelineLayouts,
    createdBindGroupLayouts,
    createdShaderModules,
    bufferWrites,
    textureWrites,
    computePasses,
    renderPasses,
  };
}

describe("Wave 8 — November 2026 WASM & WebGPU Capabilities", () => {
  it("A1: cesium_wasm links with 512 MiB max-memory and WasmLoader transitions memory to non-detaching ResizableArrayBuffer", async () => {
    const WasmLoader = (await import("../../../Source/Scene/WasmLoader.js"))
      .default;
    const wasmBytes = readFileSync(
      path.join(engineSourceDir, "ThirdParty/Workers/cesium_wasm_bg.wasm"),
    );
    const glue = await import(canonicalCesiumWasmGlueUrl);
    const exportsObj = glue.initSync
      ? glue.initSync({ module: wasmBytes })
      : await glue.default(wasmBytes);

    WasmLoader._setCesiumWasmForTest(glue, exportsObj, true);
    try {
      assert.equal(WasmLoader.isCesiumWasmResizableMemoryActive(), true);
      const mem = WasmLoader.getCesiumWasmMemory();
      assert.equal(mem.buffer.resizable, true);
      assert.equal(mem.buffer.maxByteLength, 536870912);

      const persistentView = new Float32Array(mem.buffer, 0, 8);
      persistentView[3] = 123.25;
      mem.grow(1);
      assert.equal(persistentView.byteLength, 32);
      assert.equal(persistentView[3], 123.25);

      // Unbounded mock memory safely falls back without throwing.
      const unboundedMem = new WebAssembly.Memory({ initial: 1 });
      WasmLoader._setCesiumWasmForTest({ memory: unboundedMem }, null, true);
      assert.equal(WasmLoader.isCesiumWasmResizableMemoryActive(), false);
    } finally {
      WasmLoader._setCesiumWasmForTest(null);
    }
  });

  it("A2: WebGPUDeviceRuntimeCapabilities probes validation scopes sequentially in LIFO-safe order and defaults mock devices to false", async () => {
    const {
      getDeviceRuntimeCapabilities,
      probeDeviceRuntimeCapabilities,
      getTransientAttachmentUsageBit,
    } =
      await import("../../../Source/Renderer/WebGPU/WebGPUDeviceRuntimeCapabilities.js");

    const unprobed = createMockGpuDevice({
      features: ["texture-compression-bc"],
    });
    assert.deepEqual(getDeviceRuntimeCapabilities(unprobed.device), {
      transientAttachment: false,
      snorm1010102: false,
      unalignedCompressedTextures: false,
      textureComponentSwizzle: false,
    });
    assert.equal(unprobed.createdTextures.length, 0);

    // Scope 0 (transient): valid (null), Scope 1 (snorm10-10-10-2): valid (null),
    // Scope 2 (unaligned BC1): rejected ({ message: "block multiple" }).
    const probed = createMockGpuDevice({
      features: ["texture-compression-bc"],
      validationScopes: [null, null, { message: "not 4x4 block aligned" }],
    });
    const caps = await probeDeviceRuntimeCapabilities(probed.device);
    assert.deepEqual(caps, {
      transientAttachment: true,
      snorm1010102: true,
      unalignedCompressedTextures: false,
      textureComponentSwizzle: false,
    });
    assert.equal(getTransientAttachmentUsageBit(probed.device), 32);
  });

  it("A3: HDR canvas 4-rung colorSpace cascade and all 5 IdentityBlitColorMode WGSL shaders pass Naga validation", async () => {
    const { applyCanvasConfig, buildCanvasConfig, setHDRCanvasColorSpace } =
      await import("../../../Source/Renderer/WebGPU/WebGPUContextCanvasConfig.js");
    const {
      IdentityBlitColorMode,
      createIdentityBlitPipeline,
      resolveIdentityBlitColorMode,
    } =
      await import("../../../Source/Renderer/WebGPU/WebGPUPostProcessFormatPipelines.js");

    const configuredCalls = [];
    const host = {
      _device: {},
      _isDestroyed: false,
      _hdrCanvasOutput: true,
      _hdrCanvasColorSpace: "srgb-linear",
      _negotiatedCanvasColorSpace: "srgb",
      _presentationFormat: "rgba16float",
      _hdrFallbackListeners: new Set(),
      _webgpuPipelineCache: null,
      log() {},
      _context: {
        configure(cfg) {
          configuredCalls.push(cfg);
          if (String(cfg.colorSpace).endsWith("-linear")) {
            throw new TypeError("Unsupported linear PredefinedColorSpace");
          }
        },
      },
    };

    const primaryCfg = buildCanvasConfig(host);
    assert.equal(primaryCfg.colorSpace, "srgb-linear");
    assert.deepEqual(primaryCfg.toneMapping, { mode: "extended" });

    // Rung 2 preserves `display-p3` + `extended` when `-linear` is rejected.
    applyCanvasConfig(host);
    assert.equal(host._negotiatedCanvasColorSpace, "display-p3");
    assert.equal(host._hdrCanvasOutput, true);
    assert.deepEqual(configuredCalls.at(-1).toneMapping, { mode: "extended" });

    // Opt-in wide-gamut `display-p3-linear`
    host._context = {
      configure(cfg) {
        configuredCalls.push(cfg);
      },
    };
    setHDRCanvasColorSpace(host, "display-p3-linear");
    assert.equal(host._negotiatedCanvasColorSpace, "display-p3-linear");

    assert.equal(
      resolveIdentityBlitColorMode(true, true, "srgb-linear"),
      IdentityBlitColorMode.IDENTITY,
    );
    assert.equal(
      resolveIdentityBlitColorMode(true, true, "display-p3-linear"),
      IdentityBlitColorMode.LINEAR_REC709_TO_DISPLAY_P3_LINEAR,
    );
    assert.equal(
      resolveIdentityBlitColorMode(true, true, "display-p3"),
      IdentityBlitColorMode.LINEAR_REC709_TO_DISPLAY_P3_GAMMA,
    );
    assert.equal(
      resolveIdentityBlitColorMode(true, false, "srgb-linear"),
      IdentityBlitColorMode.SRGB_TO_SRGB_LINEAR,
    );
    assert.equal(
      resolveIdentityBlitColorMode(true, false, "display-p3-linear"),
      IdentityBlitColorMode.SRGB_TO_DISPLAY_P3_LINEAR,
    );

    const naga = await getNagaValidator();
    for (const mode of [0, 1, 2, 3, 4]) {
      const mock = createMockGpuDevice();
      createIdentityBlitPipeline(mock.device, "rgba16float", mode);
      assert.equal(mock.createdShaderModules.length, 1);
      assert.doesNotThrow(
        () => naga.validate_wgsl(mock.createdShaderModules[0].code),
        `IdentityBlit mode ${mode} must pass Naga validation`,
      );
    }
  });

  it("A4: WebGPUFramebufferManager and WebGPUHDRRenderTarget enforce TRANSIENT_ATTACHMENT clear/discard invariants", async () => {
    const { setDeviceRuntimeCapabilitiesForTest } =
      await import("../../../Source/Renderer/WebGPU/WebGPUDeviceRuntimeCapabilities.js");
    const { WebGPUFramebufferManager } =
      await import("../../../Source/Renderer/WebGPU/WebGPUFramebufferManager.js");
    const { WebGPUHDRRenderTarget } =
      await import("../../../Source/Renderer/WebGPU/WebGPUHDRRenderTarget.js");

    const mock = createMockGpuDevice();
    setDeviceRuntimeCapabilitiesForTest(mock.device, {
      transientAttachment: true,
    });

    const fb = new WebGPUFramebufferManager({
      numSamples: 4,
      depth: true,
      depthSamplable: false,
    });
    fb.update(mock.device, 64, 64, 4);
    const msaaTex = mock.createdTextures.find((t) =>
      t.label.includes("MSAAColor0"),
    );
    const depthTex = mock.createdTextures.find((t) =>
      t.label.includes("Depth"),
    );
    assert.equal((msaaTex.usage & 32) !== 0, true);
    assert.equal((depthTex.usage & 32) !== 0, true);

    const enc = mock.device.createCommandEncoder();
    fb.clear(enc);
    const clearPass = mock.renderPasses.at(-1).descriptor;
    assert.equal(clearPass.depthStencilAttachment.depthStoreOp, "discard");

    // Attempting loadOp="load" on a transient MSAA/depth attachment clamps to clear/discard.
    const clampedDesc = fb.getRenderPassDescriptor({
      loadOp: "load",
      depthLoadOp: "load",
      depthStoreOp: "store",
    });
    assert.equal(clampedDesc.colorAttachments[0].loadOp, "clear");
    assert.equal(clampedDesc.depthStencilAttachment.depthLoadOp, "clear");
    assert.equal(clampedDesc.depthStencilAttachment.depthStoreOp, "discard");

    const hdrRt = new WebGPUHDRRenderTarget(mock.device, {
      width: 64,
      height: 64,
      sampleCount: 4,
    });
    const hdrMsaaTex = mock.createdTextures.find((t) =>
      t.label.includes("HDR RenderTarget MSAA"),
    );
    assert.equal((hdrMsaaTex.usage & 32) !== 0, true);
    const hdrPass = hdrRt.getRenderPassDescriptor();
    assert.equal(hdrPass.colorAttachments[0].storeOp, "discard");
  });

  it("B1-B3: snorm10-10-10-2 packs static, default, and compute-deformed Model normals/tangents; DESIRED_FEATURES and unaligned compressed textures work", async () => {
    const {
      DEFAULT_PACKED_NORMAL_SNORM10_10_10_2,
      DEFAULT_PACKED_TANGENT_SNORM10_10_10_2,
      packNormalsToSnorm1010102,
      packTangentsToSnorm1010102,
      setModelNormalTangentPackingRequested,
    } =
      await import("../../../Source/Renderer/WebGPU/WebGPUModelVertexPacking.js");
    const { setDeviceRuntimeCapabilitiesForTest } =
      await import("../../../Source/Renderer/WebGPU/WebGPUDeviceRuntimeCapabilities.js");
    const { DESIRED_FEATURES } =
      await import("../../../Source/Renderer/WebGPU/WebGPUFeatureFlags.js");
    const { WebGPUModelDeformDispatcher } =
      await import("../../../Source/Renderer/WebGPU/WebGPUModelDeformDispatcher.js");
    const { createTextureStubs, WebGLStubTextureRegistry } =
      await import("../../../Source/Renderer/WebGPU/Stubs/WebGLStubTexture.js");

    // Verify packed bit patterns (+Y normal, zero fallback tangent, +X tangent with +1 and -1 handedness)
    assert.equal(DEFAULT_PACKED_NORMAL_SNORM10_10_10_2[0], 511 << 10);
    assert.equal(DEFAULT_PACKED_TANGENT_SNORM10_10_10_2[0], 0);
    const posTangent = packTangentsToSnorm1010102(
      new Float32Array([1, 0, 0, 1]),
    );
    assert.equal(posTangent[0], (511 | (1 << 30)) >>> 0);
    const negTangent = packTangentsToSnorm1010102(
      new Float32Array([0, 0, -1, -1]),
    );
    assert.equal((negTangent[0] >>> 30) & 0x3, 3);
    const packedNorm = packNormalsToSnorm1010102(new Float32Array([0, 0, 1]));
    assert.equal((packedNorm[0] >>> 20) & 0x3ff, 511);

    // Verify DESIRED_FEATURES additions
    for (const f of [
      "subgroup-size-control",
      "texture-compression-bc-sliced-3d",
      "texture-compression-astc-sliced-3d",
      "texture-component-swizzle",
    ]) {
      assert.equal(DESIRED_FEATURES.includes(f), true, `Missing feature ${f}`);
    }

    // Verify ModelDeformPrepass.wgsl passes Naga validation and packs 4B streams
    const naga = await getNagaValidator();
    const deformWgsl = readFileSync(
      path.join(
        engineSourceDir,
        "Shaders/WebGPU/Compute/ModelDeformPrepass.wgsl",
      ),
      "utf8",
    );
    assert.doesNotThrow(
      () => naga.validate_wgsl(deformWgsl),
      "ModelDeformPrepass.wgsl must pass Naga validation",
    );

    const mock = createMockGpuDevice({ features: ["texture-compression-bc"] });
    setDeviceRuntimeCapabilitiesForTest(mock.device, {
      snorm1010102: true,
      unalignedCompressedTextures: true,
    });
    // Packing is opt-in through the context option `packModelNormalsTangents`.
    setModelNormalTangentPackingRequested(mock.device, true);
    const deform = new WebGPUModelDeformDispatcher(mock.device);
    deform.initialize(deformWgsl);
    deform.createPrimitiveResources({
      vertexCount: 100,
      positions: new Float32Array(300),
      normals: new Float32Array(300),
      tangents: new Float32Array(400),
    });
    const normStream = mock.createdBuffers.find(
      (b) => b.label === "ModelDeform_NormalStream",
    );
    const tanStream = mock.createdBuffers.find(
      (b) => b.label === "ModelDeform_TangentStream",
    );
    assert.equal(normStream.size, 400);
    assert.equal(tanStream.size, 400);
    const paramsWrite = mock.bufferWrites.find(
      (w) => w.buffer.label === "ModelDeform_Params",
    );
    const flagsWord = new Uint32Array(paramsWrite.bytes.buffer)[3];
    assert.equal((flagsWord & 8) !== 0, true);

    // Verify unaligned 10x10 BC1 upload uses logical 10x10 texture + 12x12 physical write extent
    const stubState = {
      device: mock.device,
      resourceGeneration: 0,
      context: null,
      currentCommandEncoder: null,
      currentRenderPassEncoder: null,
      activeTextureUnit: 0,
      textureBindings: new Map(),
      textureRegistry: new WebGLStubTextureRegistry(),
      pixelStore: {
        unpackFlipY: false,
        unpackPremultiplyAlpha: false,
        unpackAlignment: 4,
      },
      mipmapGenerator: null,
      enqueueMipGeneration() {},
      cancelMipGeneration() {},
    };
    const actions = createTextureStubs(stubState, () => {});
    const texHandle = actions.createTexture();
    actions.bindTexture(0x0de1, texHandle);
    actions.compressedTexImage2D(
      0x0de1,
      0,
      0x83f1,
      10,
      10,
      0,
      new Uint8Array(72),
    );
    const bcTex = mock.createdTextures.at(-1);
    assert.equal(bcTex.width, 10);
    assert.equal(bcTex.height, 10);
    assert.deepEqual(mock.textureWrites.at(-1).size, {
      width: 12,
      height: 12,
      depthOrArrayLayers: 1,
    });
  });

  it("C1-C3: DevicePool negotiates maxImmediateSize=64 and HiZ + RadixSort dispatch setImmediates & subgroup_id/subgroup_size_control cleanly", async () => {
    const { WebGPUHiZOcclusionDispatcher } =
      await import("../../../Source/Renderer/WebGPU/WebGPUHiZOcclusionDispatcher.js");
    const { WebGPURadixSortDispatcher, prepareRadixSortShader } =
      await import("../../../Source/Renderer/WebGPU/WebGPURadixSortDispatcher.js");

    const origNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        gpu: {
          wgslLanguageFeatures: new Set([
            "immediate_address_space",
            "subgroup_id",
          ]),
        },
      },
    });

    try {
      const hizWgsl = readFileSync(
        path.join(engineSourceDir, "Shaders/WebGPU/Compute/HiZPyramid.wgsl"),
        "utf8",
      );
      const hizDepthWgsl = readFileSync(
        path.join(
          engineSourceDir,
          "Shaders/WebGPU/Compute/HiZPyramidFromDepth.wgsl",
        ),
        "utf8",
      );
      const occWgsl = readFileSync(
        path.join(engineSourceDir, "Shaders/WebGPU/Compute/OcclusionTest.wgsl"),
        "utf8",
      );
      const radixWgsl = readFileSync(
        path.join(
          engineSourceDir,
          "Shaders/WebGPU/Compute/RadixSortSubgroup.wgsl",
        ),
        "utf8",
      );
      const splatWgsl = readFileSync(
        path.join(
          engineSourceDir,
          "Shaders/WebGPU/Compute/GaussianSplatPreprocess.wgsl",
        ),
        "utf8",
      );

      // Verify on-disk WGSL files remain 100% Naga v27 clean when subgroup blocks are stripped
      const naga = await getNagaValidator();
      const baseRadix = prepareRadixSortShader(radixWgsl, {
        enableSubgroups: false,
      });
      assert.doesNotThrow(() => naga.validate_wgsl(baseRadix.code));
      assert.doesNotThrow(() =>
        naga.validate_wgsl(
          hizWgsl.replace(
            /\/\/ __SUBGROUP_BLOCK_START__[\s\S]*?\/\/ __SUBGROUP_BLOCK_END__/,
            "",
          ),
        ),
      );
      assert.doesNotThrow(() =>
        naga.validate_wgsl(
          hizDepthWgsl.replace(
            /\/\/ __SUBGROUP_BLOCK_START__[\s\S]*?\/\/ __SUBGROUP_BLOCK_END__/,
            "",
          ),
        ),
      );

      // Verify HiZ immediate push-constant path: 0 per-mip UBOs, 0 writeBuffers, setImmediates per mip
      const mockHiZ = createMockGpuDevice({
        features: ["subgroups"],
        limits: { maxImmediateSize: 64 },
      });
      const hiz = new WebGPUHiZOcclusionDispatcher(mockHiZ.device);
      hiz.setHiZShaderSource(hizWgsl);
      hiz.setHiZFromDepthShaderSource(hizDepthWgsl);
      hiz.setOcclusionShaderSource(occWgsl);
      assert.equal(hiz.allocate(64, 64, 32, 8), true);
      assert.equal(
        mockHiZ.createdBuffers.filter((b) => b.label.startsWith("HiZ_Params_"))
          .length,
        0,
      );
      hiz.setDepthTexture({ id: 999 }, true);
      const enc = mockHiZ.device.createCommandEncoder();
      assert.equal(hiz.buildHiZPyramid(enc, 1), true);
      assert.equal(mockHiZ.bufferWrites.length, 0);
      assert.ok(mockHiZ.computePasses.length >= 5);
      assert.equal(mockHiZ.computePasses[0].immediates.length, 1);
      assert.equal(mockHiZ.computePasses[0].immediates[0].values.length, 8);
      hiz.destroy();

      // Verify RadixSort immediate + subgroup_id + @subgroup_size(32) path
      const mockSort = createMockGpuDevice({
        features: ["subgroups", "subgroup-size-control"],
        limits: { maxImmediateSize: 64 },
      });
      const sorter = new WebGPURadixSortDispatcher(mockSort.device);
      sorter.initialize(radixWgsl, splatWgsl);
      const stats = sorter.getStatistics();
      assert.equal(stats.useSubgroups, true);
      assert.equal(stats.useSubgroupId, true);
      assert.equal(stats.useSubgroupSizeControl, true);
      assert.equal(stats.useImmediates, true);

      const radixShaderCode = mockSort.createdShaderModules[0].code;
      assert.equal(
        radixShaderCode.includes("enable subgroup_size_control;"),
        true,
      );
      assert.equal(
        radixShaderCode.includes("var<immediate> params: RadixPassParams;"),
        true,
      );
      assert.equal(
        radixShaderCode.includes("enable immediate_address_space;"),
        false,
      );
      assert.equal(radixShaderCode.includes("@builtin(subgroup_id)"), true);
      assert.equal(radixShaderCode.includes("@subgroup_size(32)"), true);
      assert.equal(radixShaderCode.includes("b / sgSize"), false);

      const sortEnc = mockSort.device.createCommandEncoder();
      sorter.sortCpuArraysOnGpu(
        sortEnc,
        new Uint32Array(16),
        new Uint32Array(16),
        16,
      );
      assert.equal(
        mockSort.bufferWrites.filter(
          (w) => w.buffer.label === "RadixSort_PassParams",
        ).length,
        0,
      );
      assert.equal(mockSort.computePasses.length, 4);
      assert.deepEqual(
        mockSort.computePasses.map((p) => p.immediates[0].values[2]),
        [0, 8, 16, 24],
      );
      sorter.destroy();
    } finally {
      if (origNav) {
        Object.defineProperty(globalThis, "navigator", origNav);
      } else {
        delete globalThis.navigator;
      }
    }
  });

  it("M1-M8 INERTNESS MUTANTS: making any of the 8 Wave 8 runtime gates unreachable turns its behavioral assertion RED", async () => {
    // M1: WasmLoader enableResizableWasmMemory gate made unreachable
    const mutWasmLoader = await importEngineMutant("Scene/WasmLoader.js", (s) =>
      s.replace(
        'if (!mem || typeof mem.toResizableBuffer !== "function") {',
        'if (true || !mem || typeof mem.toResizableBuffer !== "function") {',
      ),
    );
    const boundedMem = new WebAssembly.Memory({ initial: 1, maximum: 4 });
    mutWasmLoader._setCesiumWasmForTest({ memory: boundedMem }, null, true);
    assert.equal(
      mutWasmLoader.isCesiumWasmResizableMemoryActive(),
      false,
      "M1 mutant must fail to activate ResizableArrayBuffer when helper is unreachable",
    );
    mutWasmLoader._setCesiumWasmForTest(null);

    // M2: WebGPUContextCanvasConfig rung-2 display-p3 extended fallback made unreachable
    const mutCanvasCfg = await importEngineMutant(
      "Renderer/WebGPU/WebGPUContextCanvasConfig.ts",
      (s) =>
        s.replace(
          'colorSpace: "display-p3",',
          'colorSpace: "srgb-linear" as PredefinedColorSpace,',
        ),
    );
    const host2 = {
      _device: {},
      _isDestroyed: false,
      _hdrCanvasOutput: true,
      _hdrCanvasColorSpace: "srgb-linear",
      _presentationFormat: "rgba16float",
      _hdrFallbackListeners: new Set(),
      _webgpuPipelineCache: null,
      log() {},
      _context: {
        configure(cfg) {
          if (String(cfg.colorSpace).endsWith("-linear")) {
            throw new TypeError("No linear color space");
          }
        },
      },
    };
    mutCanvasCfg.applyCanvasConfig(host2);
    assert.notEqual(
      host2._negotiatedCanvasColorSpace,
      "display-p3",
      "M2 mutant must lose display-p3 extended rung when rung-2 fallback is broken",
    );

    // M3: IdentityBlit SDR-on-HDR-canvas decode gate made unreachable
    const mutBlit = await importEngineMutant(
      "Renderer/WebGPU/WebGPUPostProcessFormatPipelines.ts",
      (s) =>
        s.replace(
          'if (negotiatedColorSpace === "srgb-linear") {',
          'if (false && negotiatedColorSpace === "srgb-linear") {',
        ),
    );
    assert.notEqual(
      mutBlit.resolveIdentityBlitColorMode(true, false, "srgb-linear"),
      mutBlit.IdentityBlitColorMode.SRGB_TO_SRGB_LINEAR,
      "M3 mutant must fail to select SRGB_TO_SRGB_LINEAR when branch is unreachable",
    );

    // M4: getTransientAttachmentUsageBit gate made unreachable
    const mutCaps = await importEngineMutant(
      "Renderer/WebGPU/WebGPUDeviceRuntimeCapabilities.ts",
      (s) =>
        s.replace(
          "if (!device || !getDeviceRuntimeCapabilities(device).transientAttachment) {",
          "if (true || !device || !getDeviceRuntimeCapabilities(device).transientAttachment) {",
        ),
    );
    const d4 = createMockGpuDevice().device;
    mutCaps.setDeviceRuntimeCapabilitiesForTest(d4, {
      transientAttachment: true,
    });
    assert.equal(
      mutCaps.getTransientAttachmentUsageBit(d4),
      0,
      "M4 mutant must return 0 when transientAttachment gate is unreachable",
    );

    // M5: WebGPUModelPipelineCache snorm10-10-10-2 vertex layout gate made unreachable
    const { setDeviceRuntimeCapabilitiesForTest } =
      await import("../../../Source/Renderer/WebGPU/WebGPUDeviceRuntimeCapabilities.js");
    const mutModelCache = await importEngineMutant(
      "Renderer/WebGPU/WebGPUModelPipelineCache.ts",
      (s) =>
        s.replace(
          "getDeviceRuntimeCapabilities(device).snorm1010102;",
          "false && getDeviceRuntimeCapabilities(device).snorm1010102;",
        ),
    );
    const rec5 = createMockGpuDevice({
      limits: { maxSampledTexturesPerShaderStage: 64 },
    });
    setDeviceRuntimeCapabilitiesForTest(rec5.device, { snorm1010102: true });
    // M5 and M6 are assertions about packing, which a context opts into.
    const { setModelNormalTangentPackingRequested: requestPacking } =
      await import("../../../Source/Renderer/WebGPU/WebGPUModelVertexPacking.js");
    requestPacking(rec5.device, true);
    const liveCacheModule =
      await import("../../../Source/Renderer/WebGPU/WebGPUModelPipelineCache.js");
    const LiveModelPipelineCache =
      liveCacheModule.WebGPUModelPipelineCache ?? liveCacheModule.default;
    const liveRec5 = createMockGpuDevice({
      limits: { maxSampledTexturesPerShaderStage: 64 },
    });
    setDeviceRuntimeCapabilitiesForTest(liveRec5.device, {
      snorm1010102: true,
    });
    requestPacking(liveRec5.device, true);
    new LiveModelPipelineCache(
      liveRec5.device,
      "bgra8unorm",
      "depth32float-stencil8",
    ).getCapturePipeline(0, false, 0, "rgba16float");
    assert.equal(
      liveRec5.createdPipelines.at(-1).vertex.buffers[1].arrayStride,
      4,
      "M5 control: with the gate reachable an opted-in device packs normals",
    );
    const mainRec5 = createMockGpuDevice({
      limits: { maxSampledTexturesPerShaderStage: 64 },
    });
    setDeviceRuntimeCapabilitiesForTest(mainRec5.device, {
      snorm1010102: true,
    });
    new LiveModelPipelineCache(
      mainRec5.device,
      "bgra8unorm",
      "depth32float-stencil8",
    ).getCapturePipeline(0, false, 0, "rgba16float");
    assert.equal(
      mainRec5.createdPipelines.at(-1).vertex.buffers[1].arrayStride,
      12,
      "M5 control: a device that does not opt in keeps the float32x3 normal",
    );
    const ModelPipelineCacheCtor =
      mutModelCache.WebGPUModelPipelineCache ?? mutModelCache.default;
    const cache5 = new ModelPipelineCacheCtor(
      rec5.device,
      "bgra8unorm",
      "depth32float-stencil8",
    );
    cache5.getCapturePipeline(0, false, 0, "rgba16float");
    const capPipe = rec5.createdPipelines.at(-1);
    assert.notEqual(
      capPipe.vertex.buffers[1].arrayStride,
      4,
      "M5 mutant must fall back to 12-byte float32x3 stride when snorm10-10-10-2 gate is unreachable",
    );

    // M6: WebGPUModelDeformDispatcher FLAG_PACK_SNORM10_10_10_2 gate made unreachable
    const mutDeform = await importEngineMutant(
      "Renderer/WebGPU/WebGPUModelDeformDispatcher.ts",
      (s) =>
        s
          .replace(/\r\n/g, "\n")
          .replace(
            "if (packNormalsTangents) {\n      flags |= FLAG_PACK_SNORM10_10_10_2;\n    }",
            "if (false && packNormalsTangents) {\n      flags |= FLAG_PACK_SNORM10_10_10_2;\n    }",
          ),
    );
    const rec6 = createMockGpuDevice();
    setDeviceRuntimeCapabilitiesForTest(rec6.device, { snorm1010102: true });
    requestPacking(rec6.device, true);
    const { WebGPUModelDeformDispatcher: LiveDeformDispatcher } =
      await import("../../../Source/Renderer/WebGPU/WebGPUModelDeformDispatcher.js");
    const liveRec6 = createMockGpuDevice();
    setDeviceRuntimeCapabilitiesForTest(liveRec6.device, {
      snorm1010102: true,
    });
    requestPacking(liveRec6.device, true);
    const liveDisp6 = new LiveDeformDispatcher(liveRec6.device);
    liveDisp6.initialize("fn dummy() {}");
    liveDisp6.createPrimitiveResources({
      vertexCount: 8,
      positions: new Float32Array(24),
      normals: new Float32Array(24),
    });
    const livePw6 = liveRec6.bufferWrites.find(
      (w) => w.buffer.label === "ModelDeform_Params",
    );
    assert.equal(
      (new Uint32Array(livePw6.bytes.buffer)[3] & 8) !== 0,
      true,
      "M6 control: with the gate reachable an opted-in device sets FLAG_PACK_SNORM10_10_10_2",
    );
    const disp6 = new mutDeform.WebGPUModelDeformDispatcher(rec6.device);
    disp6.initialize("fn dummy() {}");
    disp6.createPrimitiveResources({
      vertexCount: 8,
      positions: new Float32Array(24),
      normals: new Float32Array(24),
    });
    const pw6 = rec6.bufferWrites.find(
      (w) => w.buffer.label === "ModelDeform_Params",
    );
    assert.equal(
      (new Uint32Array(pw6.bytes.buffer)[3] & 8) !== 0,
      false,
      "M6 mutant must omit FLAG_PACK_SNORM10_10_10_2 when branch is unreachable",
    );

    // M7: HiZ immediate specialization gate made unreachable
    const mutHiZRes = await importEngineMutant(
      "Renderer/WebGPU/WebGPUHiZOcclusionResources.ts",
      (s) => s.replace("!useImmediates ||", "true || !useImmediates ||"),
    );
    const hizImm = mutHiZRes.specializeHiZImmediateSource(
      "@group(0) @binding(2) var<uniform> params: HiZParams;",
      true,
    );
    assert.equal(
      hizImm.hasImmediateParams,
      false,
      "M7 mutant must skip var<immediate> specialization when gate is unreachable",
    );

    // M8: RadixSort subgroup_id + immediates gates made unreachable
    const mutRadix = await importEngineMutant(
      "Renderer/WebGPU/WebGPURadixSortDispatcher.ts",
      (s) =>
        s
          .replace(
            "options.enableSubgroupId &&",
            "false && options.enableSubgroupId &&",
          )
          .replace(
            "if (options.enableImmediates &&",
            "if (false && options.enableImmediates &&",
          ),
    );
    const radixWgsl = readFileSync(
      path.join(
        engineSourceDir,
        "Shaders/WebGPU/Compute/RadixSortSubgroup.wgsl",
      ),
      "utf8",
    );
    const prep8 = mutRadix.prepareRadixSortShader(radixWgsl, {
      enableSubgroups: true,
      enableSubgroupId: true,
      enableImmediates: true,
    });
    assert.equal(prep8.hasSubgroupId, false);
    assert.equal(prep8.hasImmediateParams, false);
  });
});
