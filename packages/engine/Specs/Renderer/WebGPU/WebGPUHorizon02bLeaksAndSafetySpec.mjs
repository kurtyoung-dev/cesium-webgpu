import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { before, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { transformSync } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../../../..");
const engineSourcePrefix = pathToFileURL(
  path.join(repoRoot, "packages/engine/Source") + path.sep,
).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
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

function ensureWebGPUGlobals() {
  if (!globalThis.GPUBufferUsage) {
    globalThis.GPUBufferUsage = {
      MAP_READ: 0x0001,
      MAP_WRITE: 0x0002,
      COPY_SRC: 0x0004,
      COPY_DST: 0x0008,
      INDEX: 0x0010,
      VERTEX: 0x0020,
      UNIFORM: 0x0040,
      STORAGE: 0x0080,
      INDIRECT: 0x0100,
      QUERY_RESOLVE: 0x0200,
    };
  }
  if (!globalThis.GPUTextureUsage) {
    globalThis.GPUTextureUsage = {
      COPY_SRC: 0x01,
      COPY_DST: 0x02,
      TEXTURE_BINDING: 0x04,
      STORAGE_BINDING: 0x08,
      RENDER_ATTACHMENT: 0x10,
    };
  }
  if (!globalThis.GPUShaderStage) {
    globalThis.GPUShaderStage = {
      VERTEX: 0x1,
      FRAGMENT: 0x2,
      COMPUTE: 0x4,
    };
  }
}

function makeMockDevice(label = "mock-device", options = {}) {
  const destroyed = { buffers: [], textures: [] };
  let lostResolve;
  const lost = new Promise((r) => {
    lostResolve = r;
  });
  let submittedResolve;
  let queueWorkPromise = Promise.resolve();
  const device = {
    label,
    features: new Set(options.features ?? []),
    limits: options.limits ?? {
      maxBufferSize: 256 * 1024 * 1024,
      maxStorageBufferBindingSize: 128 * 1024 * 1024,
      maxUniformBufferBindingSize: 65536,
      maxTextureDimension2D: 8192,
      maxBindGroups: 4,
    },
    lost,
    _resolveLost: lostResolve,
    destroyed,
    setQueueWorkPromise(p) {
      queueWorkPromise = p;
    },
    createControlledQueueWork() {
      queueWorkPromise = new Promise((r) => {
        submittedResolve = r;
      });
      return () => submittedResolve();
    },
    queue: {
      writeBuffer() {},
      writeTexture() {},
      copyExternalImageToTexture() {},
      submit() {},
      onSubmittedWorkDone() {
        return queueWorkPromise;
      },
    },
    createShaderModule(desc) {
      return { label: desc?.label, _device: device };
    },
    createBindGroupLayout(desc) {
      return { label: desc?.label, _device: device };
    },
    createPipelineLayout(desc) {
      return { label: desc?.label, _device: device };
    },
    createSampler(desc) {
      return { label: desc?.label, _device: device };
    },
    createRenderPipeline(desc) {
      return {
        label: desc?.label,
        _device: device,
        getBindGroupLayout() {
          return { _device: device };
        },
      };
    },
    createComputePipeline(desc) {
      return { label: desc?.label, _device: device };
    },
    createBuffer(desc) {
      const buf = {
        label: desc?.label,
        size: desc?.size ?? 256,
        _device: device,
        isDestroyed: false,
        destroy() {
          if (!buf.isDestroyed) {
            buf.isDestroyed = true;
            destroyed.buffers.push(buf);
          }
        },
      };
      return buf;
    },
    createTexture(desc) {
      const tex = {
        label: desc?.label,
        width: desc?.size?.[0] ?? desc?.size?.width ?? 1,
        height: desc?.size?.[1] ?? desc?.size?.height ?? 1,
        _device: device,
        isDestroyed: false,
        createView() {
          return { _device: device, _tex: tex };
        },
        destroy() {
          if (!tex.isDestroyed) {
            tex.isDestroyed = true;
            destroyed.textures.push(tex);
          }
        },
      };
      return tex;
    },
    createBindGroup(desc) {
      return { label: desc?.label, layout: desc?.layout, _device: device };
    },
    createCommandEncoder() {
      const passStub = {
        setPipeline() {},
        setBindGroup() {},
        draw() {},
        dispatchWorkgroups() {},
        end() {},
      };
      return {
        beginRenderPass() {
          return passStub;
        },
        beginComputePass() {
          return passStub;
        },
        copyTextureToTexture() {},
        finish() {
          return {};
        },
      };
    },
    destroy() {
      lostResolve({ reason: "destroyed", message: "destroyed" });
    },
  };
  return device;
}

describe("Horizon 0.2b: Resource Leaks, Device-Loss & Encoder Safety", () => {
  let FeatureRendererKey;
  let registerWebGPUFeatureRenderers;
  let executeSSR;
  let destroySSRResources;
  let executeNPROutlines;
  let destroyNPROutlineResources;
  let executeContactShadows;
  let destroyContactShadowsResources;
  let destroyWebGPUPrimitiveResources;
  let destroyWebGPUGroundPrimitiveResources;
  let Primitive;
  let GroundPrimitive;
  let ClassificationPrimitive;
  let GroundPolylinePrimitive;
  let SkyAtmosphere;
  let destroyWebGPUBillboardResources;
  let destroyWebGPULabelResources;
  let destroyWebGPUPointResources;
  let destroyWebGPUPolylineResources;
  let updateWebGPUHtmlBillboardCollection;
  let destroyWebGPUHtmlBillboardCollectionResources;
  let HtmlBillboardCollection;
  let WebGPUDrawCommand;
  let WebGPUDevicePool;
  let createCubeMapBindGroups;
  let createCubeMapDrawCommand;
  let resetCubeMapCache;
  let reprojectWebMercatorWebGPU;
  let destroyWebGPUImageryReprojectionResources;
  let deferResourceDestroy;
  let WebGPUIndirectDrawManager;
  let WebGPUSceneFramebuffer;
  let gpuCullSceneCommandsForTranslucent;
  let Cartesian3;
  let Matrix4;

  before(async () => {
    ensureWebGPUGlobals();
    ({ default: FeatureRendererKey } =
      await import("../../../Source/Renderer/FeatureRendererKey.js"));
    ({ registerWebGPUFeatureRenderers } =
      await import("../../../Source/Renderer/WebGPU/WebGPUFeatureRenderers.js"));
    ({ executeSSR, destroySSRResources } =
      await import("../../../Source/Renderer/WebGPU/WebGPUSSREffect.js"));
    ({ executeNPROutlines, destroyNPROutlineResources } =
      await import("../../../Source/Renderer/WebGPU/WebGPUNPROutlineEffect.js"));
    ({ executeContactShadows, destroyContactShadowsResources } =
      await import("../../../Source/Renderer/WebGPU/WebGPUContactShadowsEffect.js"));
    ({ destroyWebGPUPrimitiveResources } =
      await import("../../../Source/Renderer/WebGPU/WebGPUPrimitiveCommands.js"));
    ({ destroyWebGPUGroundPrimitiveResources } =
      await import("../../../Source/Renderer/WebGPU/WebGPUGroundPrimitiveRenderer.js"));
    ({ default: Primitive } =
      await import("../../../Source/Scene/Primitive.js"));
    ({ default: GroundPrimitive } =
      await import("../../../Source/Scene/GroundPrimitive.js"));
    ({ default: ClassificationPrimitive } =
      await import("../../../Source/Scene/ClassificationPrimitive.js"));
    ({ default: GroundPolylinePrimitive } =
      await import("../../../Source/Scene/GroundPolylinePrimitive.js"));
    ({ default: SkyAtmosphere } =
      await import("../../../Source/Scene/SkyAtmosphere.js"));
    ({ destroyWebGPUBillboardResources } =
      await import("../../../Source/Renderer/WebGPU/WebGPUBillboardRenderer.js"));
    ({ destroyWebGPULabelResources } =
      await import("../../../Source/Renderer/WebGPU/WebGPULabelRenderer.js"));
    ({ destroyWebGPUPointResources } =
      await import("../../../Source/Renderer/WebGPU/WebGPUPointPrimitiveRenderer.js"));
    ({ destroyWebGPUPolylineResources } =
      await import("../../../Source/Renderer/WebGPU/WebGPUPolylineRenderer.js"));
    ({
      updateWebGPUHtmlBillboardCollection,
      destroyWebGPUHtmlBillboardCollectionResources,
    } =
      await import("../../../Source/Renderer/WebGPU/WebGPUHtmlBillboardRenderer.js"));
    ({ default: HtmlBillboardCollection } =
      await import("../../../Source/Scene/HtmlBillboardCollection.js"));
    ({ default: WebGPUDrawCommand } =
      await import("../../../Source/Renderer/WebGPU/WebGPUDrawCommand.js"));
    ({ default: WebGPUDevicePool } =
      await import("../../../Source/Renderer/WebGPU/WebGPUDevicePool.js"));
    ({
      createBindGroups: createCubeMapBindGroups,
      createDrawCommand: createCubeMapDrawCommand,
      resetCache: resetCubeMapCache,
    } = await import("../../../Source/Renderer/WebGPU/WebGPUCubeMapPanoramaRenderer.js"));
    ({ reprojectWebMercatorWebGPU, destroyWebGPUImageryReprojectionResources } =
      await import("../../../Source/Renderer/WebGPU/WebGPUImageryReprojection.js"));
    ({ deferResourceDestroy } =
      await import("../../../Source/Renderer/WebGPU/WebGPUDeferredResourceDestroy.js"));
    ({ WebGPUIndirectDrawManager } =
      await import("../../../Source/Renderer/WebGPU/WebGPUIndirectDrawManager.js"));
    ({ WebGPUSceneFramebuffer } =
      await import("../../../Source/Renderer/WebGPU/WebGPUSceneFramebuffer.js"));
    ({ gpuCullSceneCommandsForTranslucent } =
      await import("../../../Source/Renderer/WebGPU/WebGPUSceneRendererGpuCulling.js"));
    ({ default: Cartesian3 } =
      await import("../../../../core/Source/Cartesian3.js"));
    ({ default: Matrix4 } = await import("../../../../core/Source/Matrix4.js"));
  });

  it("1. Feature renderers expose destroy/destroyContext and SSR/NPR/ContactShadows invalidate stale-device caches", async () => {
    const syncRegs = new Map();
    const lazyLoaders = new Map();
    const fakeContext = {
      registerFeatureRenderer(key, fr) {
        syncRegs.set(key, fr);
      },
      registerFeatureRendererLoader(key, loader) {
        lazyLoaders.set(key, loader);
      },
    };
    registerWebGPUFeatureRenderers(fakeContext);

    assert.equal(
      typeof syncRegs.get(FeatureRendererKey.PRIMITIVE)?.destroy,
      "function",
    );
    assert.equal(
      typeof syncRegs.get(FeatureRendererKey.SKY_ATMOSPHERE)?.destroy,
      "function",
    );
    assert.equal(
      typeof syncRegs.get(FeatureRendererKey.VOLUMETRIC_FOG)?.destroyContext,
      "function",
    );

    for (const key of [
      FeatureRendererKey.SCREEN_SPACE_REFLECTIONS,
      FeatureRendererKey.NPR_OUTLINES,
      FeatureRendererKey.CONTACT_SHADOWS,
    ]) {
      const loader = lazyLoaders.get(key);
      assert.equal(typeof loader, "function");
      const loaded = await loader();
      assert.equal(typeof loaded.destroyContext, "function");
    }

    const deviceA = makeMockDevice("A");
    const deviceB = makeMockDevice("B");
    const ctx = {
      _device: deviceA,
      _canvas: { width: 64, height: 64 },
      _canvasFormat: "bgra8unorm",
      presentationFormat: "bgra8unorm",
      uniformState: {
        projection: Matrix4.IDENTITY,
        inverseProjection: Matrix4.IDENTITY,
      },
    };
    const dummyView = {};

    executeSSR(
      ctx,
      { context: ctx },
      dummyView,
      dummyView,
      dummyView,
      dummyView,
      {},
    );
    executeNPROutlines(
      ctx,
      { context: ctx },
      dummyView,
      dummyView,
      dummyView,
      dummyView,
      {},
    );
    executeContactShadows(
      ctx,
      { context: ctx },
      dummyView,
      dummyView,
      dummyView,
      dummyView,
      {},
    );

    assert.equal(ctx._ssrCache.device, deviceA);
    assert.equal(ctx._nprOutlineCache.device, deviceA);
    assert.equal(ctx._contactShadowsCache.device, deviceA);

    const ssrBufA = ctx._ssrCache.uniformBuffer;
    const nprBufA = ctx._nprOutlineCache.uniformBuffer;
    const csBufA = ctx._contactShadowsCache.uniformBuffer;

    ctx._device = deviceB;
    executeSSR(
      ctx,
      { context: ctx },
      dummyView,
      dummyView,
      dummyView,
      dummyView,
      {},
    );
    executeNPROutlines(
      ctx,
      { context: ctx },
      dummyView,
      dummyView,
      dummyView,
      dummyView,
      {},
    );
    executeContactShadows(
      ctx,
      { context: ctx },
      dummyView,
      dummyView,
      dummyView,
      dummyView,
      {},
    );

    assert.equal(ssrBufA.isDestroyed, true);
    assert.equal(nprBufA.isDestroyed, true);
    assert.equal(csBufA.isDestroyed, true);
    assert.equal(ctx._ssrCache.device, deviceB);
    assert.equal(ctx._nprOutlineCache.device, deviceB);
    assert.equal(ctx._contactShadowsCache.device, deviceB);

    destroySSRResources(ctx);
    destroyNPROutlineResources(ctx);
    destroyContactShadowsResources(ctx);
  });

  it("2. Primitive, GroundPrimitive, ClassificationPrimitive, GroundPolylinePrimitive, and SkyAtmosphere destroy GPU caches", () => {
    const dev = makeMockDevice("prim");
    const b1 = dev.createBuffer();
    const b2 = dev.createBuffer();
    const b3 = dev.createBuffer();
    const b4 = dev.createBuffer();
    const t1 = dev.createTexture();
    const fakePrimitive = {
      _webgpuCache: {
        materialBuffer: b1,
        vertexBuffers: [b2],
        indexBuffers: [undefined],
        cameraBuffers: [b3],
        defaultTexture: t1,
      },
      _webgpuPolylineCache: { materialBuffer: b4 },
      _webgpuPolylineMatCache: { fallbackMaterialTexture: dev.createTexture() },
    };
    destroyWebGPUPrimitiveResources(fakePrimitive);
    assert.equal(b1.isDestroyed, true);
    assert.equal(b2.isDestroyed, true);
    assert.equal(b3.isDestroyed, true);
    assert.equal(b4.isDestroyed, true);
    assert.equal(t1.isDestroyed, true);
    assert.equal(fakePrimitive._webgpuCache, undefined);
    assert.equal(fakePrimitive._webgpuPolylineCache, undefined);
    assert.equal(fakePrimitive._webgpuPolylineMatCache, undefined);

    const ubo1 = dev.createBuffer();
    const ubo2 = dev.createBuffer();
    const matTex = dev.createTexture();
    const fakeGP = {
      _webgpuCache: {
        uniformBuffer: dev.createBuffer(),
        frustumStateUBOs: [ubo1, ubo2],
        materialImageTexture: matTex,
      },
    };
    destroyWebGPUGroundPrimitiveResources(fakeGP);
    assert.equal(ubo1.isDestroyed, true);
    assert.equal(ubo2.isDestroyed, true);
    assert.equal(matTex.isDestroyed, true);
    assert.equal(fakeGP._webgpuCache, undefined);

    // Verify Scene destroy() methods call _featureRenderer.destroy(this).
    for (const [Proto, extra] of [
      [Primitive.prototype, { _va: [], _pickIds: [] }],
      [GroundPrimitive.prototype, {}],
      [ClassificationPrimitive.prototype, {}],
      [GroundPolylinePrimitive.prototype, {}],
      [SkyAtmosphere.prototype, { _command: {} }],
    ]) {
      let calledWith = null;
      const stub = {
        ...extra,
        isDestroyed() {
          return false;
        },
        _featureRenderer: {
          destroy(target) {
            calledWith = target;
          },
        },
      };
      Proto.destroy.call(stub);
      assert.equal(calledWith, stub);
    }
  });

  it("3. Overlay destroy hooks, HTML billboard slot pruning, and WebGPUDrawCommand.clone() fixes", () => {
    const dev = makeMockDevice("overlay");
    const makeSpy = () => ({
      destroyed: false,
      destroy() {
        this.destroyed = true;
      },
    });

    const bbCam = makeSpy();
    const bbDepth = makeSpy();
    const bbCol = {
      _webgpuCache: { cameraUB: bbCam, globeDepthPlaceholder: bbDepth },
    };
    destroyWebGPUBillboardResources(bbCol);
    assert.equal(bbCam.destroyed, true);
    assert.equal(bbDepth.destroyed, true);

    const lblCam = makeSpy();
    const lblDepth = makeSpy();
    const lblCol = {
      _webgpuLabelCache: { cameraUB: lblCam, globeDepthPlaceholder: lblDepth },
    };
    destroyWebGPULabelResources(lblCol);
    assert.equal(lblCam.destroyed, true);
    assert.equal(lblDepth.destroyed, true);

    const ptCam = makeSpy();
    const ptCol = { _webgpuCache: { cameraUB: ptCam } };
    destroyWebGPUPointResources(ptCol);
    assert.equal(ptCam.destroyed, true);

    const plPick = makeSpy();
    const plCamUB = makeSpy();
    const plVelCamUB = makeSpy();
    const plCol = {
      _webgpuCache: {
        pickCameraBuffer: plPick,
        cameraUB_Color: plCamUB,
        velCameraUB_Color: plVelCamUB,
      },
    };
    destroyWebGPUPolylineResources(plCol);
    assert.equal(plPick.destroyed, true);
    assert.equal(plCamUB.destroyed, true);
    assert.equal(plVelCamUB.destroyed, true);

    // WebGPUDrawCommand.clone() preserves depthForTranslucentClassification + classificationDepthPipeline
    const clsPipeline = dev.createRenderPipeline({ label: "cls-depth" });
    const baseCmd = new WebGPUDrawCommand({
      pipeline: dev.createRenderPipeline({ label: "base" }),
      vertexBuffers: [dev.createBuffer()],
      vertexCount: 3,
      depthForTranslucentClassification: true,
      classificationDepthPipeline: clsPipeline,
    });
    const cloned = baseCmd.clone();
    assert.equal(cloned.depthForTranslucentClassification, true);
    assert.equal(cloned.classificationDepthPipeline, clsPipeline);

    // HTML billboard slot pruning when entry ID removed or collection cleared
    const htmlCol = new HtmlBillboardCollection();
    const bA = htmlCol.add({
      id: "slot-a",
      position: new Cartesian3(6378137, 0, 0),
      width: 32,
      height: 16,
      html: "<span>A</span>",
    });
    const bB = htmlCol.add({
      id: "slot-b",
      position: new Cartesian3(6378137, 100, 0),
      width: 32,
      height: 16,
      html: "<span>B</span>",
    });
    assert.ok(bA && bB);
    const frameCtx = {
      device: dev,
      drawingBufferWidth: 100,
      drawingBufferHeight: 100,
      depthFormat: "depth24plus-stencil8",
      uniformState: { viewProjectionRelativeToEye: Matrix4.IDENTITY },
    };
    const fs = {
      context: frameCtx,
      camera: { positionWC: new Cartesian3(6378137, 0, 1000) },
      commandList: [],
    };
    updateWebGPUHtmlBillboardCollection(htmlCol, fs);
    assert.equal(htmlCol._webgpuState.slots.size, 2);
    const removedSlot = htmlCol._webgpuState.slots.get("slot-b");
    htmlCol.remove(bB);
    updateWebGPUHtmlBillboardCollection(htmlCol, fs);
    assert.equal(htmlCol._webgpuState.slots.size, 1);
    assert.equal(htmlCol._webgpuState.slots.has("slot-b"), false);
    assert.equal(removedSlot.tex.isDestroyed, true);
    assert.equal(removedSlot.ubo.isDestroyed, true);

    const remainingSlot = htmlCol._webgpuState.slots.get("slot-a");
    htmlCol.removeAll();
    updateWebGPUHtmlBillboardCollection(htmlCol, fs);
    assert.equal(htmlCol._webgpuState.slots.size, 0);
    assert.equal(remainingSlot.tex.isDestroyed, true);
    assert.equal(remainingSlot.ubo.isDestroyed, true);
    destroyWebGPUHtmlBillboardCollectionResources(htmlCol);
  });

  it("4. WebGPUDevicePool partitions reverseZ vs forward-Z and module caches isolate per device", async () => {
    const prevNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    let createdCount = 0;
    const mockGpu = {
      getPreferredCanvasFormat: () => "bgra8unorm",
      requestAdapter: async () => ({
        features: new Set(["depth32float-stencil8"]),
        limits: {
          maxBufferSize: 256 * 1024 * 1024,
          maxStorageBufferBindingSize: 128 * 1024 * 1024,
          maxUniformBufferBindingSize: 65536,
          maxTextureDimension2D: 8192,
          maxBindGroups: 4,
        },
        requestDevice: async () =>
          makeMockDevice(`pool-dev-${++createdCount}`, {
            features: ["depth32float-stencil8"],
          }),
      }),
    };
    Object.defineProperty(globalThis, "navigator", {
      value: { gpu: mockGpu },
      configurable: true,
    });
    try {
      WebGPUDevicePool._resetInstance();
      const pool = WebGPUDevicePool.instance;
      const fwd1 = await pool.acquireDevice({
        reverseZ: false,
        skipAdaptiveNegotiation: true,
      });
      const fwd2 = await pool.acquireDevice({
        reverseZ: false,
        skipAdaptiveNegotiation: true,
      });
      const rev = await pool.acquireDevice({
        reverseZ: true,
        skipAdaptiveNegotiation: true,
      });
      assert.equal(fwd1.device, fwd2.device);
      assert.equal(fwd2.isShared, true);
      assert.notEqual(rev.device, fwd1.device);
      assert.equal(rev.isShared, false);
      pool.releaseDevice(fwd1.device);
      pool.releaseDevice(fwd2.device);
      pool.releaseDevice(rev.device);
      WebGPUDevicePool._resetInstance();
    } finally {
      if (prevNav) {
        Object.defineProperty(globalThis, "navigator", prevNav);
      } else {
        delete globalThis.navigator;
      }
    }

    // Per-device isolation in CubeMapPanoramaRenderer & ImageryReprojection
    resetCubeMapCache();
    destroyWebGPUImageryReprojectionResources();
    const dev1 = makeMockDevice("iso-1");
    const dev2 = makeMockDevice("iso-2");
    const bg1 = createCubeMapBindGroups(
      dev1,
      dev1.createBuffer(),
      dev1.createSampler(),
      {},
    );
    const bg2 = createCubeMapBindGroups(
      dev2,
      dev2.createBuffer(),
      dev2.createSampler(),
      {},
    );
    assert.equal(bg1.bindGroup0._device, dev1);
    assert.equal(bg2.bindGroup0._device, dev2);
    createCubeMapDrawCommand(
      dev1,
      "bgra8unorm",
      dev1.createBuffer(),
      dev1.createBuffer(),
      36,
      bg1.bindGroup0,
      bg1.bindGroup1,
      1,
    );
    assert.equal(bg1.bindGroup0.layout._device, dev1);

    const tex1 = dev1.createTexture({ size: [8, 8, 1] });
    const tex2 = dev2.createTexture({ size: [8, 8, 1] });
    reprojectWebMercatorWebGPU(dev1, tex1, 8, 8, -0.5, 0.5);
    reprojectWebMercatorWebGPU(dev2, tex2, 8, 8, -0.5, 0.5);
    // dev1's cached UBO must remain alive when dev2 reprojects
    assert.equal(dev1.destroyed.buffers.length, 0);
    destroyWebGPUImageryReprojectionResources(dev1);
    assert.equal(dev1.destroyed.buffers.length, 1);
    assert.equal(dev2.destroyed.buffers.length, 0);
    destroyWebGPUImageryReprojectionResources();
    assert.equal(dev2.destroyed.buffers.length, 1);
    resetCubeMapCache();
  });

  it("5. Mid-frame destroys defer until queue.onSubmittedWorkDone resolves", async () => {
    const dev = makeMockDevice("defer");
    let flushWork = dev.createControlledQueueWork();

    const buf = dev.createBuffer({ label: "deferred-buf" });
    deferResourceDestroy(dev, buf);
    assert.equal(buf.isDestroyed, false);
    flushWork();
    await Promise.resolve();
    assert.equal(buf.isDestroyed, true);

    flushWork = dev.createControlledQueueWork();
    const manager = new WebGPUIndirectDrawManager(dev, {
      maxDrawCalls: 2,
      autoGrow: true,
    });
    const oldIndirect = manager.indirectBuffer;
    assert.equal(manager.ensureCapacity(8), true);
    assert.notEqual(manager.indirectBuffer, oldIndirect);
    assert.equal(oldIndirect.isDestroyed, false);
    flushWork();
    await Promise.resolve();
    assert.equal(oldIndirect.isDestroyed, true);
    manager.destroy();

    flushWork = dev.createControlledQueueWork();
    const fb = new WebGPUSceneFramebuffer();
    fb.update(dev, 64, 64, false, 1, "bgra8unorm");
    const firstColorTex = fb.colorTexture;
    fb.update(dev, 128, 128, false, 1, "bgra8unorm");
    assert.equal(firstColorTex.isDestroyed, false);
    flushWork();
    await Promise.resolve();
    assert.equal(firstColorTex.isDestroyed, true);
    fb.destroy();
  });

  it("6. Translucent GPU culler isolates per-frustum cullers and guards concurrent readbacks", async () => {
    const makeFakeCuller = () => {
      let resolveReadback;
      return {
        initialized: true,
        dispatches: 0,
        readbacks: 0,
        uploadBoundingSpheres() {},
        uploadFrustumPlanes() {},
        dispatch() {
          this.dispatches++;
        },
        prepareReadback() {
          this.readbacks++;
        },
        readResults(count) {
          return new Promise((r) => {
            resolveReadback = (flags) =>
              r({ objectCount: count, visibilityFlags: flags });
          });
        },
        resolve(flags) {
          resolveReadback(flags);
        },
      };
    };

    const culler0 = makeFakeCuller();
    const culler1 = makeFakeCuller();
    const context = {
      _currentCommandEncoder: {},
      getGPUCullerForTranslucentFrustum(idx) {
        return idx === 0 ? culler0 : culler1;
      },
    };
    const host = {
      _currentFrustumIndex: 0,
      _gpuCullTranslucentDispatchCount: 0,
      _gpuCullLastTranslucentInput: 0,
      _gpuCullLastTranslucentFiltered: 0,
      _gpuCullFilterPoolTranslucent: [],
      _lastCullResultsTranslucent: null,
    };
    const cmds = [
      { id: "c0", boundingVolume: { center: { x: 0, y: 0, z: 0 }, radius: 1 } },
      { id: "c1", boundingVolume: { center: { x: 1, y: 0, z: 0 }, radius: 1 } },
    ];
    const cv = { planes: [{ x: 0, y: 0, z: 1, w: 0 }] };

    // Dispatch frustum 0 and frustum 1 concurrently in the same frame
    host._currentFrustumIndex = 0;
    gpuCullSceneCommandsForTranslucent(host, cmds, context, cv, 2);
    // Second call on frustum 0 while readback is pending must skip dispatch/prepareReadback
    gpuCullSceneCommandsForTranslucent(host, cmds, context, cv, 2);
    assert.equal(culler0.dispatches, 1);
    assert.equal(culler0.readbacks, 1);

    host._currentFrustumIndex = 1;
    gpuCullSceneCommandsForTranslucent(host, cmds, context, cv, 2);
    assert.equal(culler1.dispatches, 1);
    assert.equal(culler1.readbacks, 1);

    // Resolve with different visibility masks per frustum
    culler0.resolve(new Uint8Array([1, 0]));
    culler1.resolve(new Uint8Array([0, 1]));
    await Promise.resolve();
    await Promise.resolve();

    host._currentFrustumIndex = 0;
    const out0 = gpuCullSceneCommandsForTranslucent(host, cmds, context, cv, 2);
    assert.deepEqual(
      out0.map((c) => c.id),
      ["c0"],
    );

    host._currentFrustumIndex = 1;
    const out1 = gpuCullSceneCommandsForTranslucent(host, cmds, context, cv, 2);
    assert.deepEqual(
      out1.map((c) => c.id),
      ["c1"],
    );
  });
});
