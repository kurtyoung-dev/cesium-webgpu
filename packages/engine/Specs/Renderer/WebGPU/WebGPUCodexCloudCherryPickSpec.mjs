// Verifies R8 sampled cloud shape sidecar lifecycle, forward log-depth
// terrain-over-cloud visibility retention with Reverse-Z guards, dated
// regional weather coverage residency, Naga v27 WGSL compilation, and file ceilings.
// @status ACTIVE

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  createFakeGpuDevice,
  engineSourceDir,
  ensureWave11HooksRegistered,
  importBundledTs,
  importEngine,
  loadNagaAndPreprocess,
} from "./wave11SpecHarness.mjs";

ensureWave11HooksRegistered();
const { naga, defaultVariant } = await loadNagaAndPreprocess();

const { CloudSampledShapeLease, visibleCloudShapeView } = await importBundledTs(
  "Renderer/WebGPU/WebGPUCloudSampledShape.ts",
);
const {
  buildSceneVisibilityDepthWgsl,
  preserveCloudDepthOnEncoder,
  resolveRetainTerrainTarget,
  shouldRetainCloudVisibilityDepth,
} = await importBundledTs("Renderer/WebGPU/WebGPUSceneVisibilityDepth.ts");
const { registerDeviceDepthConfig } = await importBundledTs(
  "Renderer/WebGPU/WebGPUDepthConfig.ts",
);
const { WebGPURenderTarget } = await importBundledTs(
  "Renderer/WebGPU/WebGPURenderTarget.ts",
);
const { WeatherProvider } = await importBundledTs(
  "Scene/Weather/WeatherProvider.ts",
);
const { default: CloudVolumetrics } = await importEngine(
  "Scene/CloudVolumetrics.js",
);

function flushAsyncWork(ms = 25) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function loadProceduralCloudsSource() {
  const parts = [
    "CloudDensityDomain.wgsl",
    "CloudMarchSampling.wgsl",
    "CloudSolarLighting.wgsl",
    "CloudAerialTransport.wgsl",
    "CloudAirLight.wgsl",
    "CloudDensityFormation.wgsl",
    "CloudDensityMoments.wgsl",
    "CloudMaterialFlow.wgsl",
    "CloudWeatherTransition.wgsl",
    "CloudWeatherMaterial.wgsl",
    "CloudWeatherVertical.wgsl",
    "CloudPopulationWeather.wgsl",
    "CloudPopulationLighting.wgsl",
    "CloudPopulationMarch.wgsl",
    "CloudSpatialOccupancy.wgsl",
    "CloudWeatherVolumeBounds.wgsl",
    "CloudDensityCache.wgsl",
    "CloudPrimaryDensity.wgsl",
    "CloudLightingBudget.wgsl",
    "CloudDeepShadow.wgsl",
    "CloudDirectionalLighting.wgsl",
    "CloudRayEllipsoid.wgsl",
    "CloudRealizedPreviewDensity.wgsl",
    "CloudRealizedPreviewView.wgsl",
    "CloudRealizedPreviewShadow.wgsl",
    "ProceduralClouds.wgsl",
    "CloudLightMarch.wgsl",
    "CloudDeckResolve.wgsl",
    "CloudViewIntegration.wgsl",
  ];
  return parts
    .map((name) =>
      readFileSync(
        path.join(engineSourceDir, "Shaders/WebGPU/Environment", name),
        "utf8",
      ),
    )
    .join("\n");
}

function createExtendedFakeGpuDevice(options = {}) {
  const base = createFakeGpuDevice();
  const computeDispatches = [];
  const bufferCopies = [];
  const createdTextures = [];
  const createdPipelines = [];
  let resolveLost;
  const lostPromise = new Promise((resolve) => {
    resolveLost = resolve;
  });
  const errorScopeStack = [];

  const origCreateTexture = base.device.createTexture.bind(base.device);
  base.device.createTexture = (desc) => {
    const tex = origCreateTexture(desc);
    tex.mipLevelCount = desc.mipLevelCount ?? 1;
    createdTextures.push(tex);
    return tex;
  };
  base.device.createComputePipelineAsync = async (desc) => {
    const p = {
      kind: "compute-async",
      label: desc.label,
      desc,
      getBindGroupLayout(index) {
        return { pipeline: desc.label, index };
      },
    };
    createdPipelines.push(p);
    return p;
  };
  base.device.pushErrorScope = (filter) => {
    errorScopeStack.push(filter);
  };
  base.device.popErrorScope = async () => {
    errorScopeStack.pop();
    return options.errorScopeError ?? null;
  };
  base.device.lost = lostPromise;
  base.device.queue.onSubmittedWorkDone = async () => {};

  const origCreateEncoder = base.device.createCommandEncoder.bind(base.device);
  base.device.createCommandEncoder = (desc) => {
    const enc = origCreateEncoder(desc);
    const origBeginCompute = enc.beginComputePass.bind(enc);
    enc.beginComputePass = (passDesc) => {
      const cp = origBeginCompute(passDesc);
      const origDispatch = cp.dispatchWorkgroups.bind(cp);
      cp.dispatchWorkgroups = (x, y, z) => {
        computeDispatches.push([x, y, z]);
        origDispatch(x, y, z);
      };
      return cp;
    };
    enc.copyBufferToTexture = (source, destination, copySize) => {
      bufferCopies.push({ source, destination, copySize });
    };
    return enc;
  };

  return {
    ...base,
    computeDispatches,
    bufferCopies,
    createdTextures,
    createdPipelines,
    triggerLost: () => resolveLost?.({ reason: "destroyed", message: "lost" }),
  };
}

function flushMicrotasks(turns = 8) {
  let chain = Promise.resolve();
  for (let i = 0; i < turns; i++) {
    chain = chain.then(() => undefined);
  }
  return chain;
}

describe("Codex Cloud Cherry-Picks Verification", () => {
  it("validates CloudShapeRedPack, ProceduralClouds, and 1x/MSAA SceneVisibilityDepth through Naga v27", () => {
    const packRaw = readFileSync(
      path.join(
        engineSourceDir,
        "Shaders/WebGPU/Compute/CloudShapeRedPack.wgsl",
      ),
      "utf8",
    );
    const cloudsSource = loadProceduralCloudsSource();
    assert.doesNotThrow(
      () => naga.validate_wgsl(defaultVariant(packRaw)),
      "CloudShapeRedPack.wgsl failed Naga v27 validation",
    );
    assert.doesNotThrow(
      () => naga.validate_wgsl(defaultVariant(cloudsSource)),
      "ProceduralClouds.wgsl failed Naga v27 validation",
    );
    assert.doesNotThrow(
      () => naga.validate_wgsl(buildSceneVisibilityDepthWgsl(false)),
      "buildSceneVisibilityDepthWgsl(false) failed Naga v27 validation",
    );
    assert.doesNotThrow(
      () => naga.validate_wgsl(buildSceneVisibilityDepthWgsl(true)),
      "buildSceneVisibilityDepthWgsl(true) failed Naga v27 validation",
    );
  });

  it("enforces bypass guards, compressed-3D exclusion, 8-mip packing, shared reuse, and loss handling for WebGPUCloudSampledShape", async () => {
    const {
      device,
      computeDispatches,
      bufferCopies,
      createdTextures,
      triggerLost,
    } = createExtendedFakeGpuDevice();
    const shapeView = { label: "rgba8-view" };
    const shapeTexture = {
      label: "CloudNoise_Shape",
      format: "rgba8unorm",
      createView: () => ({ label: "mip-view" }),
    };
    const compressedTexture = {
      label: "CloudNoise_Compressed3D",
      format: "bc3-rgba-unorm",
      createView: () => ({ label: "bc3-mip" }),
    };

    const makeCache = (overrides = {}) => ({
      executeSerial: 1,
      usingStartupPreview: false,
      noise: {
        shapeTexture,
        shapeSampleView: shapeView,
        shapeRes: 128,
        shapeMipLevelCount: 8,
      },
      ...overrides,
    });

    assert.equal(
      visibleCloudShapeView(device, makeCache(), shapeView, false, true),
      undefined,
    );
    assert.equal(
      visibleCloudShapeView(device, makeCache(), shapeView, true, false),
      undefined,
    );
    assert.equal(
      visibleCloudShapeView(
        device,
        makeCache({ usingStartupPreview: true }),
        shapeView,
        true,
        true,
      ),
      undefined,
    );

    const afterRenderSerialZero = [];
    const coldCache = makeCache({ executeSerial: 0 });
    assert.equal(
      visibleCloudShapeView(
        device,
        coldCache,
        shapeView,
        true,
        true,
        afterRenderSerialZero,
      ),
      undefined,
    );
    assert.equal(afterRenderSerialZero.length, 1);
    assert.equal(coldCache.sampledShape, undefined);

    const compressedCache = makeCache({
      noise: {
        shapeTexture: compressedTexture,
        shapeSampleView: shapeView,
        shapeRes: 128,
        shapeMipLevelCount: 8,
      },
    });
    assert.equal(
      visibleCloudShapeView(device, compressedCache, shapeView, true, true),
      undefined,
    );
    assert.equal(compressedCache.sampledShape, undefined);

    // Cold frame -> async compute pipeline compile -> 8-mip pack -> published view
    const activeCache = makeCache();
    const afterRenderFirst = [];
    assert.equal(
      visibleCloudShapeView(
        device,
        activeCache,
        shapeView,
        true,
        true,
        afterRenderFirst,
      ),
      undefined,
    );
    assert.ok(activeCache.sampledShape);
    assert.equal(afterRenderFirst.length, 1);

    await flushMicrotasks();
    const afterRenderPack = [];
    assert.equal(
      visibleCloudShapeView(
        device,
        activeCache,
        shapeView,
        true,
        true,
        afterRenderPack,
      ),
      undefined,
    );
    assert.equal(computeDispatches.length, 8);
    assert.equal(bufferCopies.length, 8);
    assert.equal(createdTextures.length, 1);
    assert.equal(createdTextures[0].format, "r8unorm");
    assert.equal(createdTextures[0].mipLevelCount, 8);

    await flushMicrotasks();
    const secondCache = makeCache();
    const publishedView = visibleCloudShapeView(
      device,
      activeCache,
      shapeView,
      true,
      true,
    );
    const sharedView = visibleCloudShapeView(
      device,
      secondCache,
      shapeView,
      true,
      true,
    );
    assert.ok(publishedView);
    assert.equal(sharedView, publishedView);
    assert.equal(createdTextures.length, 1);

    // Refcounted cleanup destroys texture only when the last lease releases
    activeCache.sampledShape.destroy();
    assert.equal(createdTextures[0].destroyed, false);
    secondCache.sampledShape.destroy();
    assert.equal(createdTextures[0].destroyed, true);

    // Device loss blocks new leases and fails an existing one
    const leaseBeforeLoss = new CloudSampledShapeLease(device);
    triggerLost();
    await flushMicrotasks();
    assert.equal(
      visibleCloudShapeView(device, makeCache(), shapeView, true, true),
      undefined,
    );
    leaseBeforeLoss.destroy();
  });

  it("gates ground-level visibility depth to 3D forward log-depth with cloud demand and keeps Reverse-Z safe", () => {
    const forwardScene = {
      mode: 3,
      _frameState: { useLogDepth: true },
      cloudVolumetrics: { enabled: true },
    };
    // Retention is opt-in through the context option
    // `retainCloudVisibilityDepth`.
    const forwardContext = {
      pickDepthFullFrustumLogEncode: true,
      _reverseZ: false,
      hasVolumetricCloudRequest: true,
      _options: { retainCloudVisibilityDepth: true },
    };

    assert.equal(
      shouldRetainCloudVisibilityDepth(forwardScene, forwardContext, false),
      true,
    );
    assert.equal(
      shouldRetainCloudVisibilityDepth(forwardScene, forwardContext, true),
      false,
    );
    assert.equal(
      shouldRetainCloudVisibilityDepth(
        { ...forwardScene, mode: 2 },
        forwardContext,
        false,
      ),
      false,
    );
    assert.equal(
      shouldRetainCloudVisibilityDepth(
        forwardScene,
        { ...forwardContext, _reverseZ: true },
        false,
      ),
      true,
    );
    assert.equal(
      shouldRetainCloudVisibilityDepth(
        { mode: 3, _frameState: { useLogDepth: true } },
        { ...forwardContext, hasVolumetricCloudRequest: false },
        false,
      ),
      false,
    );

    assert.equal(
      resolveRetainTerrainTarget(true, true, true, false, 12, "target"),
      "target",
    );
    assert.equal(
      resolveRetainTerrainTarget(true, true, true, false, 0, "target"),
      undefined,
    );
    assert.equal(
      resolveRetainTerrainTarget(true, true, true, true, 12, "target"),
      undefined,
    );

    const { device: forwardDevice, renderPasses } =
      createExtendedFakeGpuDevice();
    registerDeviceDepthConfig(forwardDevice, {
      reverseZ: false,
      depthStencilFormat: "depth24plus-stencil8",
    });
    const rt = new WebGPURenderTarget(forwardDevice, {
      name: "CloudVisTest",
      width: 16,
      height: 16,
      colorFormats: ["rgba8unorm"],
      depthStencilFormat: "depth24plus-stencil8",
      depthSamplable: true,
    });
    const enc = forwardDevice.createCommandEncoder();
    const contextMock = {
      _currentCommandEncoder: enc,
      endCurrentRenderPassCalls: 0,
      endCurrentRenderPass() {
        this.endCurrentRenderPassCalls++;
      },
    };
    const resumeHost = {
      resumed: 0,
      _resumeScenePass() {
        this.resumed++;
      },
    };

    rt.beginCloudDepthView();
    preserveCloudDepthOnEncoder(rt, contextMock, resumeHost);
    assert.equal(contextMock.endCurrentRenderPassCalls, 1);
    assert.equal(resumeHost.resumed, 1);
    assert.equal(renderPasses.length, 1);

    const mergedView = rt.resolveCloudDepth(enc, 0.1, 1e9, false, false);
    assert.ok(mergedView);
    assert.equal(renderPasses.length, 2);
    rt.destroyTextures();

    // Reverse-Z device now preserves visibility depth into float cloud depth
    // and resolves through OVR_REVERSE_Z_FLOAT.
    const { device: reverseDevice } = createExtendedFakeGpuDevice();
    registerDeviceDepthConfig(reverseDevice, {
      reverseZ: true,
      depthStencilFormat: "depth32float-stencil8",
    });
    const rtRev = new WebGPURenderTarget(reverseDevice, {
      name: "CloudVisRevZ",
      width: 16,
      height: 16,
      colorFormats: ["rgba8unorm"],
      depthStencilFormat: "depth32float-stencil8",
      depthSamplable: true,
    });
    const encRev = reverseDevice.createCommandEncoder();
    assert.equal(rtRev.preserveCloudDepth(encRev), true);
    const revMerged = rtRev.resolveCloudDepth(encRev, 0.1, 1e9, false, false);
    assert.ok(revMerged);
    rtRev.destroyTextures();

    // WebGPUGlobeDepth must keep Reverse-Z OVR_REVERSE_Z_FLOAT and depth <= 0.0 intact
    const globeDepthSrc = readFileSync(
      path.join(engineSourceDir, "Renderer/WebGPU/WebGPUGlobeDepth.ts"),
      "utf8",
    );
    assert.ok(globeDepthSrc.includes("OVR_REVERSE_Z_FLOAT"));
    assert.ok(globeDepthSrc.includes("depth <= 0.0"));
  });

  it("shares regional weather page transfers across views, aborts cleanly, and respects time changes", async () => {
    const t0 = new Date("2025-05-01T12:00:00.000Z");
    const t1 = new Date("2025-05-01T13:00:00.000Z");
    const bounds = { west: -0.2, south: -0.2, east: 0.2, north: 0.2 };
    const descriptor = {
      id: "page-t0",
      source: "test-nwp",
      timeMs: t0.getTime(),
      layer: "coverage",
      bounds,
      width: 8,
      height: 8,
    };

    let fetchCount = 0;
    let abortedSignals = 0;
    let resolvePendingFetch;
    const source = {
      getCapabilities: () => ({
        supportsTime: true,
        minTime: t0,
        maxTime: t1,
      }),
      fetchField: async ({ time }) => {
        const dt = time instanceof Date ? time : t0;
        const n = 4 * 4;
        const cov = new Float32Array(n).fill(0.4);
        return {
          source: "test-nwp",
          validTime: dt.toISOString(),
          registration: "cell",
          gridWidth: 4,
          gridHeight: 4,
          bounds: {
            west: -Math.PI,
            south: -Math.PI / 2,
            east: Math.PI,
            north: Math.PI / 2,
          },
          coverage: cov,
          noDataValue: Number.NaN,
        };
      },
      regionalCoverage: {
        describe: (timeMs) =>
          timeMs === t0.getTime() ? descriptor : undefined,
        fetch: (...args) => {
          const [, signal] = args;
          fetchCount++;
          signal.addEventListener("abort", () => {
            abortedSignals++;
          });
          return new Promise((resolve) => {
            resolvePendingFetch = resolve;
          });
        },
      },
    };

    const provider = new WeatherProvider(source);
    let changedEvents = 0;
    provider.changed.addEventListener(() => {
      changedEvents++;
    });
    provider.setTime(t0);
    assert.equal(provider.getPackedPublication(8, 4), null);
    await flushAsyncWork(50);

    const snapshot = provider.getPackedPublication(8, 4)?.current;
    assert.ok(snapshot, `Expected snapshot (lastError=${provider.lastError})`);
    assert.equal(snapshot.fieldSource, "test-nwp");
    const initialVersion = snapshot.contentVersion;

    const demand = { longitude: 0, latitude: 0, metersPerPixel: 500 };
    const viewA = { id: "A" };
    const viewB = { id: "B" };

    // Two concurrent views share one in-flight transfer and return null while loading
    assert.equal(provider.getRegionalCoverage(snapshot, demand, viewA), null);
    assert.equal(provider.getRegionalCoverage(snapshot, demand, viewB), null);
    await flushMicrotasks(4);
    assert.equal(fetchCount, 1);
    assert.equal(provider.getPackedPublication(8, 4)?.current, snapshot);
    assert.equal(
      provider.getPackedPublication(8, 4)?.current.contentVersion,
      initialVersion,
    );

    const changedBeforeReady = changedEvents;
    const rawTileBytes = new Uint8Array(8 * 8 * 2);
    for (let i = 0; i < rawTileBytes.length; i += 2) {
      rawTileBytes[i] = 128;
      rawTileBytes[i + 1] = 255;
    }
    resolvePendingFetch({ ...descriptor, bytes: rawTileBytes });
    await flushMicrotasks(8);
    assert.ok(changedEvents > changedBeforeReady);

    const tileA = provider.getRegionalCoverage(snapshot, demand, viewA);
    const tileB = provider.getRegionalCoverage(snapshot, demand, viewB);
    assert.ok(tileA);
    assert.equal(tileA, tileB);
    assert.equal(tileA.id, "page-t0");

    // Releasing one view keeps page active; advancing time clears residency and rejects stale snapshot
    provider.releaseRegionalCoverage(viewA);
    assert.equal(abortedSignals, 0);
    provider.setTime(t1);
    provider.getPackedPublication(8, 4);
    await flushAsyncWork(50);
    assert.equal(abortedSignals, 1);
    assert.equal(provider.getRegionalCoverage(snapshot, demand, viewB), null);

    // Pending transfer aborts when the sole consumer releases before completion
    const descB = { ...descriptor, id: "page-pending-abort" };
    let abortSignalPending;
    const providerPending = new WeatherProvider({
      ...source,
      regionalCoverage: {
        describe: () => descB,
        fetch: (...args) => {
          const [, signal] = args;
          abortSignalPending = signal;
          return new Promise(() => {});
        },
      },
    });
    providerPending.setTime(t0);
    providerPending.getPackedPublication(8, 4);
    await flushAsyncWork(50);
    const snapPending = providerPending.getPackedPublication(8, 4)?.current;
    assert.equal(
      providerPending.getRegionalCoverage(snapPending, demand, viewA),
      null,
    );
    await flushMicrotasks(4);
    assert.equal(abortSignalPending?.aborted, false);
    providerPending.releaseRegionalCoverage(viewA);
    assert.equal(abortSignalPending?.aborted, true);
  });

  it("enforces < 1000-line file ceilings and default-off experimental.cloudSampledShape", () => {
    const filesToCheck = [
      "Renderer/WebGPU/WebGPUSceneRendererFrustumLoop.ts",
      "Renderer/WebGPU/WebGPUCloudCompositeAndMaskPass.ts",
      "Renderer/WebGPU/WebGPURenderTarget.ts",
      "Scene/Weather/WeatherProvider.ts",
    ];
    for (const rel of filesToCheck) {
      const lineCount = readFileSync(
        path.join(engineSourceDir, rel),
        "utf8",
      ).split("\n").length;
      assert.ok(
        lineCount < 1000,
        `${rel} has ${lineCount} lines (must be strictly < 1000)`,
      );
    }
    const clouds = new CloudVolumetrics();
    assert.equal(clouds.experimental.cloudSampledShape, false);
  });
});
