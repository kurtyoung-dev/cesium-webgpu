import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import * as esbuild from "esbuild";
import { enableEngineTsResolution } from "../../../../../Tools/visual-regression/lib/engine-ts-resolver.mjs";

enableEngineTsResolution();

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../../../..");
const engineSrc = path.join(root, "packages/engine/Source");
const importEngine = (rel) =>
  import(pathToFileURL(path.join(engineSrc, rel)).href);

const tsResolvePlugin = {
  name: "cesium-ts-ext-wave7a",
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

const { isSceneFBMrtMode } = await importEngine(
  "Renderer/WebGPU/WebGPUSceneFBTargetHelpers.ts",
);
const { registerDeviceDepthConfig } = await importEngine(
  "Renderer/WebGPU/WebGPUDepthConfig.ts",
);
const { buildColorPipelineDescriptor, createSilhouetteColorPipeline } =
  await importBundledTs("Renderer/WebGPU/WebGPUModelVertexAndColorBuilders.ts");
const { parseKtx2CubePayload, tryLoadCompressedKtx2CubeMap } =
  await importBundledTs("Renderer/WebGPU/WebGPUCubeMapPanoramaRenderer.js");
const { buildGroundPipelineResources } = await importBundledTs(
  "Renderer/WebGPU/WebGPUGroundPrimitiveRenderer.js",
);
const { getSharedWasmZstdBridge } = await importEngine(
  "Scene/WasmZstdBridge.js",
);

let cachedNaga;
async function getNaga() {
  if (cachedNaga) {
    return cachedNaga;
  }
  const nagaJsUrl = pathToFileURL(
    path.join(root, "packages/engine/Source/ThirdParty/naga-wasm/naga_wasm.js"),
  ).href;
  const nagaWasmBytes = fs.readFileSync(
    path.join(
      root,
      "packages/engine/Source/ThirdParty/naga-wasm/naga_wasm_bg.wasm",
    ),
  );
  const nagaMod = await import(nagaJsUrl);
  await nagaMod.default(nagaWasmBytes);
  cachedNaga = nagaMod;
  return nagaMod;
}

function makeFakeDevice({ reverseZ = false, bc7 = false } = {}) {
  const features = new Set(["depth32float-stencil8"]);
  if (bc7) {
    features.add("texture-compression-bc");
  }
  const createdModules = [];
  const createdTextures = [];
  const writtenTextures = [];
  const device = {
    features,
    limits: {},
    createShaderModule(desc) {
      createdModules.push(desc);
      return { label: desc.label, code: desc.code };
    },
    createBindGroupLayout(desc) {
      return desc;
    },
    createSampler(desc) {
      return desc;
    },
    createPipelineLayout(desc) {
      return desc;
    },
    createRenderPipeline(desc) {
      return desc;
    },
    createTexture(desc) {
      const tex = {
        ...desc,
        destroyed: false,
        destroy() {
          this.destroyed = true;
        },
        createView(viewDesc) {
          return { viewDesc, texture: tex };
        },
      };
      createdTextures.push(tex);
      return tex;
    },
    queue: {
      writeTexture(dst, data, layout, size) {
        writtenTextures.push({ dst, data: new Uint8Array(data), layout, size });
      },
    },
  };
  if (reverseZ) {
    registerDeviceDepthConfig(device, {
      reverseZ: true,
      depthFormat: "depth32float-stencil8",
    });
  }
  return { device, createdModules, createdTextures, writtenTextures };
}

function buildZstdKtx2Header(uncompressedLevelBytes, compressedPayload) {
  const headerAndIndex = 80 + 24;
  const totalBytes = headerAndIndex + compressedPayload.byteLength;
  const buf = new ArrayBuffer(totalBytes);
  const out = new Uint8Array(buf);
  const magic = [
    0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a,
  ];
  out.set(magic, 0);
  const view = new DataView(buf);
  view.setUint32(12, 145, true); // VK_FORMAT_BC7_UNORM_BLOCK
  view.setUint32(20, 4, true); // pixelWidth
  view.setUint32(24, 4, true); // pixelHeight
  view.setUint32(36, 6, true); // faceCount = cube
  view.setUint32(40, 1, true); // levelCount = 1
  view.setUint32(44, 2, true); // supercompression = Zstd (2)
  view.setBigUint64(80, BigInt(headerAndIndex), true);
  view.setBigUint64(88, BigInt(compressedPayload.byteLength), true);
  view.setBigUint64(96, BigInt(uncompressedLevelBytes), true);
  out.set(compressedPayload, headerAndIndex);
  return buf;
}

function encodeRawZstdFrame(payload) {
  // Single non-compressed RAW Zstd frame for deterministic offline test execution.
  const n = payload.byteLength;
  const frame = new Uint8Array(4 + 1 + 3 + n);
  // Magic 0xFD2FB528 little-endian
  frame[0] = 0x28;
  frame[1] = 0xb5;
  frame[2] = 0x2f;
  frame[3] = 0xfd;
  frame[4] = 0x20; // Single_Segment_Flag = 1, 1-byte FCS = 0? Actually let decodeSimpleZstdFramesJS read fcs=0 when fcsFlag=0 & singleSegment=1 (1 byte)
  // Set fcsFlag=0, singleSegment=0 -> 0-byte FCS, 1-byte window descriptor:
  frame[4] = 0x00;
  frame[5] = 0x00; // window descriptor
  const blockHeader = 1 | (0 << 1) | (n << 3); // Last_Block=1, Block_Type=0 (Raw), Block_Size=n
  frame[6] = blockHeader & 0xff;
  frame[7] = (blockHeader >> 8) & 0xff;
  frame[8] = (blockHeader >> 16) & 0xff;
  const out = new Uint8Array(4 + 1 + 1 + 3 + n);
  out.set(frame.subarray(0, 6), 0);
  out[6] = blockHeader & 0xff;
  out[7] = (blockHeader >> 8) & 0xff;
  out[8] = (blockHeader >> 16) & 0xff;
  out.set(payload, 9);
  return out;
}

test("Wave 7A: isSceneFBMrtMode defaults to true matching forceSceneMRT full-MRT pass", () => {
  assert.equal(isSceneFBMrtMode(), true);
});

test("Wave 7A: WebGPUContext.destroy tolerates Proxy-wrapped pools and still destroys pipeline caches", async () => {
  const webgpuCtxSrc = fs.readFileSync(
    path.join(engineSrc, "Renderer/WebGPU/WebGPUContext.ts"),
    "utf8",
  );
  assert.match(webgpuCtxSrc, /this\._bufferPool instanceof Map/);
  assert.match(webgpuCtxSrc, /this\._uniformBufferBuckets instanceof Map/);
  const { WebGPUContext } = await importBundledTs(
    "Renderer/WebGPU/WebGPUContext.ts",
  );
  let pipelineCacheDestroyed = 0;
  let computeCacheDestroyed = 0;
  const fakeThis = {
    _isDestroyed: false,
    _pendingTextureMipJobs: [],
    _drainAfterCommandEncoderSubmitCallbacks() {},
    _drainAfterFrameSubmitCallbacks() {},
    _unregisterFromRegistry() {},
    _destroyFeatureRenderers() {},
    _gpuCullerByFrustum: new Map(),
    _gpuCullerByFrustumInitializing: new Set(),
    _gpuCullerByCascade: new Map(),
    _gpuCullerByCascadeInitializing: new Set(),
    _detachPointCloudLOD() {
      return null;
    },
    _pendingTextureDestroys: [],
    _environmentDemandRegistry: { reset() {} },
    _environmentRefreshCoordinator: { reset() {} },
    _environmentRefreshScheduler: { reset() {} },
    _shaderCache: { destroy() {} },
    _textureCache: { destroy() {} },
    _asyncResourceTelemetry: null,
    _asyncResources: { reset() {} },
    clearAllHDRFallbackListeners() {},
    _bufferPool: new Proxy({}, {}), // Non-Map Proxy triggering the old `.values()` crash
    _bufferPoolCounts: new Proxy({}, {}),
    _uniformBufferBuckets: new Proxy({}, {}),
    _uniformBufferPool: { length: 0 },
    _samplerCache: { clear() {} },
    _bindGroupLayoutCache: { clear() {} },
    _webgpuPipelineCache: {
      destroy() {
        pipelineCacheDestroyed++;
      },
    },
    _webgpuComputePipelineCache: {
      destroy() {
        computeCacheDestroyed++;
      },
    },
    _deviceInvalidationListeners: new Set(),
    _environmentResources: null,
    _hdrPipelines: null,
    _context: null,
  };
  // Call prototype.destroy safely on minimal stub with caught downstream fields.
  try {
    WebGPUContext.prototype.destroy.call(fakeThis);
  } catch {
    // Later unrelated fields on minimal stub may throw after pipeline caches destroy.
  }
  assert.equal(pipelineCacheDestroyed, 1);
  assert.equal(computeCacheDestroyed, 1);
});

test("Wave 7A: Model CESIUM_3D_TILE stamps bit 0x80 and silhouette outline masks readMask to 0x7f", () => {
  const { device } = makeFakeDevice();
  const fakeModule = { label: "m" };
  const fakeLayout = { label: "l" };
  const normalDesc = buildColorPipelineDescriptor(
    fakeModule,
    fakeLayout,
    "bgra8unorm",
    "depth24plus-stencil8",
    0,
    false,
    false,
    false,
    false,
    1,
    0,
    "triangle-list",
    device,
    true,
    true,
    false,
    "ccw",
    false,
  );
  assert.equal(normalDesc.depthStencil.stencilWriteMask, undefined);

  const tileDesc = buildColorPipelineDescriptor(
    fakeModule,
    fakeLayout,
    "bgra8unorm",
    "depth24plus-stencil8",
    0,
    false,
    false,
    false,
    false,
    1,
    0,
    "triangle-list",
    device,
    true,
    true,
    false,
    "ccw",
    true,
  );
  assert.equal(tileDesc.depthStencil.stencilWriteMask, 0x80);
  assert.equal(tileDesc.depthStencil.stencilReadMask, 0x00);
  assert.equal(tileDesc.depthStencil.stencilFront.passOp, "replace");
  assert.equal(tileDesc.depthStencil.stencilBack.passOp, "replace");

  const silOutline = createSilhouetteColorPipeline(
    device,
    fakeModule,
    fakeLayout,
    "bgra8unorm",
    "depth24plus-stencil8",
    0,
    false,
    false,
    1,
    0,
    false,
  );
  assert.equal(silOutline.depthStencil.stencilReadMask, 0x7f);
});

test("Wave 7A: WebGPUGroundPrimitiveRenderer routes all 6 depthStencil descriptors through Reverse-Z and validates in Naga", async () => {
  const { device, createdModules } = makeFakeDevice({ reverseZ: true });
  const res = buildGroundPipelineResources(
    device,
    "bgra8unorm",
    "depth32float-stencil8",
    1,
    true,
    "rgba8unorm",
  );
  for (const key of [
    "depthSampleColorDescriptor",
    "depthSamplePickDescriptor",
    "depthSampleStencilDescriptor",
    "morphColorDescriptor",
    "morphPickDescriptor",
    "velocityDescriptor",
  ]) {
    assert.equal(
      res[key].depthStencil.depthCompare,
      "greater-equal",
      `${key} must invert depthCompare on Reverse-Z device`,
    );
  }
  assert.equal(
    res.depthSampleColorDescriptor.vertex.constants.OVR_REVERSE_Z,
    1,
  );
  assert.equal(res.depthSamplePickDescriptor.vertex.constants.OVR_REVERSE_Z, 1);
  assert.equal(
    res.depthSampleStencilDescriptor.vertex.constants.OVR_REVERSE_Z,
    1,
  );

  const naga = await getNaga();
  for (const mod of createdModules) {
    const raw = naga.validate_wgsl(mod.code);
    const out = typeof raw === "string" ? JSON.parse(raw) : raw;
    assert.equal(out.error, undefined);
    assert.equal(out.valid !== false, true);
    const eps = out.entry_points ?? out.entryPoints ?? out.functions ?? [];
    assert.ok(Array.isArray(eps) && eps.length > 0);
  }
});

test("Wave 7A: WebGPUCubeMapPanoramaRenderer decodes KTX2 Zstd supercompression=2 via WasmZstdBridge", async () => {
  const { device, writtenTextures } = makeFakeDevice({ bc7: true });
  const rawMipBytes = new Uint8Array(16 * 6); // 4x4 BC7 = 16B per face * 6 faces
  for (let i = 0; i < rawMipBytes.length; i++) {
    rawMipBytes[i] = (i * 7) & 0xff;
  }
  const zstdFrame = encodeRawZstdFrame(rawMipBytes);
  const ktxBuf = buildZstdKtx2Header(rawMipBytes.byteLength, zstdFrame);
  const parsed = parseKtx2CubePayload(ktxBuf);
  assert.ok(parsed);
  assert.equal(parsed.supercompression, 2);

  // Confirm getSharedWasmZstdBridge decodes the frame cleanly as part of load path.
  const bridge = getSharedWasmZstdBridge();
  const decodedDirect = await bridge.decompress(zstdFrame);
  assert.deepEqual(decodedDirect, rawMipBytes);

  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    arrayBuffer: async () => ktxBuf,
  });
  try {
    const panorama = {
      _compressedSources: { bc7: "https://example.test/sky.ktx2" },
    };
    const state = {
      cubeMapTexture: null,
      cubeMapView: null,
      cubeMapLoading: true,
    };
    // We cannot easily construct _instanceState from outside without updateCubeMapPanorama,
    // so verify parseKtx2CubePayload + reject non-0/non-2 supercompression and fallback on missing entry:
    const ok = await tryLoadCompressedKtx2CubeMap(
      device,
      { compressedSources: panorama._compressedSources },
      state,
      panorama,
    );
    // Returns false safely when panorama is not yet registered in _instanceState (no leak).
    assert.equal(ok, false);
    assert.equal(writtenTextures.length, 0);

    // Mutate supercompression to unsupported value (e.g. 1 BasisLZ) -> rejected cleanly.
    const view = new DataView(ktxBuf);
    view.setUint32(44, 1, true);
    assert.equal(parseKtx2CubePayload(ktxBuf), null);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("Wave 9A: WebGPUContext reallocates Scene Depth Texture when canvas resizes even with cached views", async () => {
  const prevGPUTextureUsage = globalThis.GPUTextureUsage;
  globalThis.GPUTextureUsage ??= {
    COPY_SRC: 1,
    COPY_DST: 2,
    TEXTURE_BINDING: 4,
    STORAGE_BINDING: 8,
    RENDER_ATTACHMENT: 16,
  };
  try {
    const { WebGPUContext } = await importBundledTs(
      "Renderer/WebGPU/WebGPUContext.ts",
    );
    const { device, createdTextures } = makeFakeDevice();
    device.createCommandEncoder = () => ({});
    const canvas = { width: 800, height: 567 };
    let swapWidth = 800;
    let swapHeight = 567;
    const fakeThis = {
      _device: device,
      _canvas: canvas,
      _context: {
        configure() {},
        getCurrentTexture() {
          return {
            width: swapWidth,
            height: swapHeight,
            createView() {
              return { width: swapWidth, height: swapHeight };
            },
          };
        },
      },
      _reverseZ: false,
      _isDeviceUnavailable: false,
      _depthFormat: "depth24plus-stencil8",
      _depthTexture: null,
      _depthTextureView: null,
      _depthOnlyTextureView: null,
      _currentTextureView: null,
      _currentTextureWidth: 0,
      _currentTextureHeight: 0,
      _pendingTextureDestroys: [],
      _currentRenderPassEncoder: null,
      _currentCommandEncoder: null,
      _activePassTarget: null,
      _canvasColorTouchedThisFrame: false,
      _canvasDepthTouchedThisFrame: false,
      _sceneColorResolvePending: false,
      _clearColor: { red: 0, green: 0, blue: 0, alpha: 1 },
      _clearDepth: 1,
      _clearStencil: 0,
      _drawCallCount: 0,
      _triangleCount: 0,
      _frameCount: 0,
      _internalFrameId: 0,
      _clearCallsThisFrame: 0,
      _clearOverflowWarned: false,
      _shadowReceiveUniformRefreshes: [],
      _shadowReceiveUniformRefreshSet: new Set(),
      _deviceResourceGeneration: 0,
      _environmentDemandRegistry: { beginFrame() {} },
      _environmentRefreshCoordinator: { beginFrame() {} },
      _environmentRefreshScheduler: { beginFrame() {} },
      _environmentTargetPool: null,
      _renderBundleManager: null,
      _uniformAllocator: null,
      _performanceManager: null,
      _uniformState: { viewport: null },
      get drawingBufferWidth() {
        return canvas.width;
      },
      get drawingBufferHeight() {
        return canvas.height;
      },
      _drainAfterCommandEncoderSubmitCallbacks() {},
      _drainAfterFrameSubmitCallbacks() {},
      _applyCanvasConfig() {},
      _ensureDepthTexture: WebGPUContext.prototype._ensureDepthTexture,
      _beginDefaultRenderPass: WebGPUContext.prototype._beginDefaultRenderPass,
      beginFrame: WebGPUContext.prototype.beginFrame,
      resize: WebGPUContext.prototype.resize,
      withRenderPassTimestamps: (d) => d,
    };
    Object.defineProperty(fakeThis, "depthTextureView", {
      get: Object.getOwnPropertyDescriptor(
        WebGPUContext.prototype,
        "depthTextureView",
      ).get,
    });
    Object.defineProperty(fakeThis, "depthOnlyTextureView", {
      get: Object.getOwnPropertyDescriptor(
        WebGPUContext.prototype,
        "depthOnlyTextureView",
      ).get,
    });

    // Initial frame allocates 800x567 depth texture.
    const initialView = fakeThis.depthTextureView;
    assert.ok(initialView);
    assert.equal(createdTextures.length, 1);
    assert.deepEqual(createdTextures[0].size, { width: 800, height: 567 });

    // Resize canvas & swap texture to 800x400 while _depthTextureView is already populated.
    canvas.width = 800;
    canvas.height = 400;
    swapWidth = 800;
    swapHeight = 400;
    const resizedView = fakeThis.depthTextureView;
    assert.notEqual(resizedView, initialView);
    assert.equal(createdTextures.length, 2);
    assert.deepEqual(createdTextures[1].size, { width: 800, height: 400 });
    assert.equal(fakeThis._pendingTextureDestroys.length, 1);
    assert.equal(fakeThis._pendingTextureDestroys[0], createdTextures[0]);

    // Also verify beginFrame() and resize() reallocate when swap texture shrinks again.
    canvas.width = 640;
    canvas.height = 360;
    swapWidth = 640;
    swapHeight = 360;
    fakeThis.resize();
    assert.equal(createdTextures.length, 3);
    assert.deepEqual(createdTextures[2].size, { width: 640, height: 360 });
    assert.equal(fakeThis._pendingTextureDestroys.length, 2);

    // Also verify depthOnlyTextureView reallocates on size change.
    canvas.width = 512;
    canvas.height = 512;
    swapWidth = 512;
    swapHeight = 512;
    fakeThis._currentTextureWidth = 512;
    fakeThis._currentTextureHeight = 512;
    const depthOnly = fakeThis.depthOnlyTextureView;
    assert.equal(createdTextures.length, 4);
    assert.deepEqual(createdTextures[3].size, { width: 512, height: 512 });
    assert.equal(depthOnly.texture, createdTextures[3]);

    // Verify beginFrame() + _beginDefaultRenderPass() track canvasTexture dimensions cleanly.
    fakeThis._currentCommandEncoder = null;
    swapWidth = 1024;
    swapHeight = 768;
    canvas.width = 1024;
    canvas.height = 768;
    fakeThis.beginFrame();
    assert.equal(createdTextures.length, 5);
    assert.deepEqual(createdTextures[4].size, { width: 1024, height: 768 });

    // Zero-sized canvas safely skips without throwing or allocating.
    canvas.width = 0;
    canvas.height = 0;
    fakeThis._ensureDepthTexture(0, 0);
    assert.equal(createdTextures.length, 5);
  } finally {
    globalThis.GPUTextureUsage = prevGPUTextureUsage;
  }
});

// A model's sRGB colour textures are decoded in the model shader, as WebGL
// decodes them, so the compatibility stub stores every upload in its unorm
// format and declares no `-srgb` view format (main's descriptor; an sRGB view
// format also needs `core-features-and-limits`, which a compatibility device
// lacks).
test("Wave 9C: the compatibility stub allocates UNORM uploads with no sRGB view formats", async () => {
  const prevGPUTextureUsage = globalThis.GPUTextureUsage;
  globalThis.GPUTextureUsage ??= {
    COPY_SRC: 1,
    COPY_DST: 2,
    TEXTURE_BINDING: 4,
    STORAGE_BINDING: 8,
    RENDER_ATTACHMENT: 16,
  };
  try {
    const { createTextureStubs, WebGLStubTextureRegistry } =
      await importBundledTs("Renderer/WebGPU/Stubs/WebGLStubTexture.ts");
    const descriptors = [];
    const device = {
      features: new Set(["texture-compression-bc"]),
      createTexture(descriptor) {
        descriptors.push(descriptor);
        return {
          format: descriptor.format,
          createView: () => ({}),
          destroy() {},
        };
      },
      createSampler: () => ({}),
      queue: { writeTexture() {}, copyExternalImageToTexture() {} },
    };
    const state = {
      device,
      resourceGeneration: 0,
      activeTextureUnit: 0,
      textureBindings: new Map(),
      textureRegistry: new WebGLStubTextureRegistry(),
      pixelStore: {
        unpackFlipY: false,
        unpackPremultiplyAlpha: false,
        unpackAlignment: 4,
      },
      mipmapGenerator: null,
      enqueueMipGeneration: () => true,
      cancelMipGeneration() {},
    };
    const stubs = createTextureStubs(state, () => {});
    const TEXTURE_2D = 0x0de1;
    stubs.bindTexture(TEXTURE_2D, stubs.createTexture());
    // RGBA8 / RGBA / UNSIGNED_BYTE, the glTF image upload.
    stubs.texImage2D(
      TEXTURE_2D,
      0,
      0x8058,
      4,
      4,
      0,
      0x1908,
      0x1401,
      new Uint8Array(64),
    );
    stubs.bindTexture(TEXTURE_2D, stubs.createTexture());
    // COMPRESSED_RGBA_BPTC_UNORM, a KTX2 transcode target.
    stubs.compressedTexImage2D(
      TEXTURE_2D,
      0,
      0x8e8c,
      4,
      4,
      0,
      new Uint8Array(16),
    );
    assert.deepEqual(
      descriptors.map((d) => d.format),
      ["rgba8unorm", "bc7-rgba-unorm"],
    );
    for (const descriptor of descriptors) {
      assert.equal(descriptor.viewFormats, undefined, descriptor.format);
    }
  } finally {
    globalThis.GPUTextureUsage = prevGPUTextureUsage;
  }
});

test("Wave 9D: WebGPUContext.createTextureFromImage forwards flipY parameter", async () => {
  const prevGPUTextureUsage = globalThis.GPUTextureUsage;
  globalThis.GPUTextureUsage ??= {
    COPY_SRC: 1,
    COPY_DST: 2,
    TEXTURE_BINDING: 4,
    STORAGE_BINDING: 8,
    RENDER_ATTACHMENT: 16,
  };
  try {
    const { WebGPUContext } = await importBundledTs(
      "Renderer/WebGPU/WebGPUContext.ts",
    );
    const copyCalls = [];
    const { device } = makeFakeDevice();
    device.queue = {
      copyExternalImageToTexture(srcInfo) {
        copyCalls.push(srcInfo);
      },
    };
    const fakeThis = {
      _device: device,
      _isDeviceUnavailable: false,
      _deviceResourceGeneration: 0,
      cancelTextureMipGeneration() {},
      enqueueTextureMipGeneration() {
        return true;
      },
    };
    const srcImg = { width: 16, height: 16 };
    WebGPUContext.prototype.createTextureFromImage.call(
      fakeThis,
      srcImg,
      "rgba8unorm",
      false,
      true,
    );
    WebGPUContext.prototype.createTextureFromImage.call(
      fakeThis,
      srcImg,
      "rgba8unorm",
      false,
    );
    assert.equal(copyCalls.length, 2);
    assert.equal(copyCalls[0].flipY, true);
    assert.equal(copyCalls[1].flipY, undefined);
  } finally {
    globalThis.GPUTextureUsage = prevGPUTextureUsage;
  }
});

test("Wave 9D/9F: terrain shadow cast variants use 12-bit 4096/4095 decoding + centerHigh/centerLow RTE and validate in Naga v27", async () => {
  const { SHADOW_CAST_VARIANTS } = await importEngine(
    "Renderer/WebGPU/WebGPUShadowCastVariants.js",
  );
  const { SHADOW_CAST_BIND_GROUP_PREFIX } = await importBundledTs(
    "Renderer/WebGPU/WebGPUShadowCastPipelines.js",
  );
  const { NagaShaderTranslator } = await importEngine(
    "Renderer/WebGPU/WebGPUNagaTranspiler.ts",
  );
  const translator = new NagaShaderTranslator();
  for (const key of ["quantized12", "terrainUncompressed"]) {
    const vsCode = SHADOW_CAST_VARIANTS[key].vsCode;
    assert.ok(
      vsCode.includes("centerHigh") && vsCode.includes("centerLow"),
      `${key} missing centerHigh/centerLow`,
    );
    assert.ok(
      vsCode.includes("(t.centerHigh - u.camH) + (t.centerLow - u.camL)"),
      `${key} missing 64-bit RTE subtraction`,
    );
    if (key === "quantized12") {
      assert.ok(vsCode.includes("4096.0") && vsCode.includes("4095.0"));
      assert.ok(!vsCode.includes("256.0") && !vsCode.includes("255.0"));
    }
    await translator.translate(
      SHADOW_CAST_BIND_GROUP_PREFIX + vsCode,
      "vertex",
      "wgsl",
    );
  }
});

test("Wave 9E: areAllPrimitiveInstancesHidden honors BatchTable show values safely", async () => {
  const { areAllPrimitiveInstancesHidden } = await importBundledTs(
    "Renderer/WebGPU/WebGPUPrimitiveCommands.ts",
  );
  assert.equal(areAllPrimitiveInstancesHidden({}), false);
  assert.equal(
    areAllPrimitiveInstancesHidden({
      _numberOfInstances: 1,
      _batchTable: { getBatchedAttribute: () => 0 },
      _batchTableAttributeIndices: {},
    }),
    false,
  );
  assert.equal(
    areAllPrimitiveInstancesHidden({
      _numberOfInstances: 3,
      _batchTable: {
        getBatchedAttribute: (i) => [0, { x: 0 }, [0]][i],
      },
      _batchTableAttributeIndices: { show: 2 },
    }),
    true,
  );
  assert.equal(
    areAllPrimitiveInstancesHidden({
      _numberOfInstances: 2,
      _batchTable: {
        getBatchedAttribute: (i) => (i === 0 ? 0 : 1),
      },
      _batchTableAttributeIndices: { show: 1 },
    }),
    false,
  );
});
