/// <reference types="@webgpu/types" />
/**
 * WebGPU FFT spectral ocean renderer (planar + ellipsoidal CDLOD).
 * References: Tessendorf SIGGRAPH; gasgiant/FFT-Ocean, Popov72/OceanDemo, BarthPaleologue/WebTide (MIT; LICENSE.md).
 * @private
 */
import { Cartesian3, EncodedCartesian3 } from "@cesium/core";
import OceanSurfaceWGSL from "../../Shaders/WebGPU/Ocean/OceanSurface.js";
import {
  makeBindGroupLayout,
  uniformBuffer,
  storageBuffer,
  texture as textureEntry,
  sampler as samplerEntry,
  Stage,
} from "./WebGPUBindGroupLayoutHelpers.js";
import { ShaderDefine, ShaderSourceId } from "./WebGPUShaderDefines.js";
import { isWebGPULogDepthActive } from "./WebGPULogDepth.js";
import {
  N,
  LOG2N,
  CASCADE_COUNT,
  DEFAULT_CASCADE_LENGTHS,
  createOceanComputeResources,
  getOceanShaderModuleCache,
  recordOceanComputeChain,
  resolveOceanIfftKernel,
  type OceanCache,
  type OceanDrawState,
} from "./WebGPUOceanComputeChain.js";
import {
  advanceAndWriteOceanMultiRateStep,
  trackOceanMultiRateMotion,
  type OceanPrimitiveLike,
} from "./WebGPUOceanSpdAndMultiRate.js";
import {
  isSceneFBMrtMode,
  makeSceneFBTargets,
} from "./WebGPUSceneFBTargetHelpers.js";
import { getAvailableFrameCommandEncoder } from "./WebGPUFrameCommandEncoder.js";
import { dispatchOceanSpindriftAndWakes } from "./WebGPUOceanSpindriftAndWakes.js";
import {
  getOceanFragmentConstants,
  hasOceanRenderStateChanged,
  isOceanShaderF16Active,
  rebuildOceanRenderPipelineState,
  reportOceanPipelineFailure,
  resolveOceanSurfaceShaderSource,
  shouldUploadVesselWakeBuffer,
  tryResolveSubmergedRenderPipeline,
  type OceanLogContext,
} from "./WebGPUOceanLifecycle.js";
import { resolveSceneDepthStencil } from "./WebGPUDepthConfig.js";
import {
  initializeOceanDraw,
  prepareOceanRenderBindGroupAndCamera,
  preparePlanarOceanDrawCommand,
  writeOceanAtmoUniformBlock,
} from "./WebGPUOceanPipelineSetup.js";
import { dispatchUnderwaterVolumeGodRays } from "./WebGPUUnderwaterVolumePass.js";
import { dispatchCoastalShallowWaterCompute } from "./WebGPUShallowWaterCompute.js";
import {
  createOceanGrid,
  packOceanViewAndRefractionTail,
  resolveOceanWindMacroScale,
} from "./WebGPUOceanDrawUniforms.js";
import {
  getOceanViewResources,
  selectOceanDraw,
  markOceanEncoderUse,
  destroyOceanOwner,
  destroyOceanContextResources,
  releaseOceanViewResources,
} from "./WebGPUOceanOwnership.js";
import type { WebGPUContext } from "./WebGPUContext.js";
import { resolveOceanSimulationSeconds } from "../../Scene/OceanSurfacePrimitive.js";
import {
  buildOceanCdlodPipelineDescriptor,
  ensureOceanCdlodResources,
  uploadAndConfigureOceanCdlodDraw,
} from "./WebGPUOceanCdlod.js";
import { applyOceanTierCoupling } from "./WebGPUOceanTierCoupling.js";
import type {
  WebGPURenderPipelineCache,
  WebGPURenderPipelineDescriptor,
} from "./WebGPURenderPipelineCache.js";

const scratchAnchorEnc = { high: new Cartesian3(), low: new Cartesian3() };

function requestComputePipelines(
  device: GPUDevice,
  descs: GPUComputePipelineDescriptor[],
  cache: OceanCache,
  context: OceanLogContext,
): void {
  const assign = (pipelines: GPUComputePipeline[]): void => {
    cache.initPipeline = pipelines[0];
    cache.twiddlePipeline = pipelines[1];
    cache.evolvePipeline = pipelines[2];
    cache.ifftHPipeline = pipelines[3];
    cache.ifftVPipeline = pipelines[4];
    cache.mergePipeline = pipelines[5];
    cache.stockhamHPipeline = pipelines[6];
    cache.stockhamVPipeline = pipelines[7];
    cache.foamAdvectPipeline = pipelines[8] ?? null;
    cache.spdMipPipeline = pipelines[9] ?? null;
    cache.computePipelinesReady = true;
  };
  if (typeof device.createComputePipelineAsync === "function") {
    cache.computePipelinesReady = false;
    const generation = cache.computeGeneration;
    Promise.all(descs.map((d) => device.createComputePipelineAsync(d)))
      .then((pipelines) => {
        if (cache.computeGeneration !== generation) {
          return;
        }
        assign(pipelines);
        cache.paramsDirty = true;
      })
      .catch((error: unknown) => {
        if (cache.computeGeneration !== generation) {
          return;
        }
        cache.computePipelinesFailed = true;
        reportOceanPipelineFailure(context, "Ocean compute", error);
      });
  } else {
    assign(descs.map((d) => device.createComputePipeline(d)));
  }
}

const GRID_VERTEX_LAYOUT: GPUVertexBufferLayout[] = [
  {
    arrayStride: 8,
    stepMode: "vertex",
    attributes: [{ shaderLocation: 0, offset: 0, format: "float32x2" }],
  },
];

function createOceanRenderLayouts(device: GPUDevice, cache: OceanCache): void {
  cache.renderBindGroupLayout = makeBindGroupLayout(
    device,
    "Ocean render BGL",
    [
      uniformBuffer(0, Stage.VERTEX_FRAGMENT),
      uniformBuffer(1, Stage.VERTEX_FRAGMENT),
      textureEntry(2, Stage.VERTEX_FRAGMENT, {
        sampleType: "float",
        viewDimension: "2d-array",
      }),
      samplerEntry(3, Stage.VERTEX_FRAGMENT, "filtering"),
      textureEntry(4, Stage.VERTEX_FRAGMENT, {
        sampleType: "float",
        viewDimension: "2d-array",
      }),
      textureEntry(5, Stage.VERTEX_FRAGMENT, { sampleType: "float" }),
      textureEntry(6, Stage.VERTEX_FRAGMENT, {
        sampleType: "unfilterable-float",
      }),
      textureEntry(7, Stage.VERTEX_FRAGMENT, {
        sampleType: "float",
        viewDimension: "2d-array",
      }),
      storageBuffer(8, Stage.VERTEX_FRAGMENT, { readOnly: true }),
      uniformBuffer(9, Stage.VERTEX_FRAGMENT),
      textureEntry(10, Stage.VERTEX_FRAGMENT, { sampleType: "float" }),
      textureEntry(11, Stage.VERTEX_FRAGMENT, { sampleType: "float" }),
      textureEntry(14, Stage.VERTEX_FRAGMENT, { sampleType: "float" }),
      textureEntry(15, Stage.VERTEX_FRAGMENT, { sampleType: "float" }),
    ],
  );
  cache.renderPipelineLayout = device.createPipelineLayout({
    bindGroupLayouts: [cache.renderBindGroupLayout],
  });
}

function buildOceanRenderPipelineDescriptor(
  device: GPUDevice,
  renderPipelineLayout: GPUPipelineLayout,
  sceneFormat: GPUTextureFormat,
  sampleCount: number,
  logDepthActive: boolean,
  mrtActive: boolean,
  useShaderF16 = false,
): {
  renderModule: GPUShaderModule;
  renderPipelineDescriptor: WebGPURenderPipelineDescriptor;
} {
  const renderModule = getOceanShaderModuleCache(device).getOrCreate(
    ShaderSourceId.OCEAN_SURFACE,
    resolveOceanSurfaceShaderSource(OceanSurfaceWGSL, useShaderF16),
    logDepthActive ? ShaderDefine.LOG_DEPTH : 0,
    "Ocean surface",
    useShaderF16 ? 1 : 0,
  );
  const baseDs: GPUDepthStencilState = {
    format: "depth24plus-stencil8",
    depthWriteEnabled: true,
    depthCompare: "less-equal",
  };
  const resolvedDs = resolveSceneDepthStencil(device, baseDs);
  const renderPipelineDescriptor: WebGPURenderPipelineDescriptor = {
    name: `Ocean pipeline [${sceneFormat}/ms=${sampleCount}/mrt=${mrtActive ? 1 : 0}/ld=${logDepthActive ? 1 : 0}${useShaderF16 ? "/f16=1" : ""}]`,
    layout: renderPipelineLayout,
    vertex: {
      module: renderModule,
      entryPoint: "vertexMain",
      buffers: GRID_VERTEX_LAYOUT,
    },
    fragment: {
      module: renderModule,
      entryPoint: mrtActive ? "fragmentMainMrt" : "fragmentMain",
      ...(getOceanFragmentConstants(device, logDepthActive)
        ? { constants: getOceanFragmentConstants(device, logDepthActive) }
        : {}),
      targets: makeSceneFBTargets(sceneFormat, {
        translucent: true,
        emitsGBuffer: mrtActive,
      }),
    },
    primitive: { topology: "triangle-list", cullMode: "none" },
    depthStencil:
      resolvedDs && typeof resolvedDs.format === "string" ? resolvedDs : baseDs,
    multisample: sampleCount > 1 ? { count: sampleCount } : undefined,
  };
  return { renderModule, renderPipelineDescriptor };
}

function initializeOceanResources(
  context: CesiumGraphicsContext,
  device: GPUDevice,
  cache: OceanCache,
  sceneFormat: GPUTextureFormat,
  sampleCount: number,
  sceneGen: number,
  logDepthActive: boolean,
  mrtActive: boolean,
  wholeEarthCdlod = false,
  useShaderF16 = false,
): void {
  cache.device = device;
  cache.computeGeneration += 1;
  cache.renderPipelineGeneration += 1;
  cache.computePipelinesReady = false;
  cache.computePipelinesFailed = false;
  cache.renderPipeline = null;
  cache.renderPipelineFailed = false;
  cache.renderPipelineRequestPending = false;
  cache.submergedRenderPipeline = cache.submergedRenderPipelineDescriptor =
    null;
  cache.submergedRenderPipelineRequestPending =
    cache.submergedRenderPipelineFailed = false;
  cache.readyFrames = 0;
  cache.hasValidBake = false;
  cache.lastDispatchedTime = Number.NaN;
  cache.activeFoamIndex = 0;
  cache.command = null;

  const computeDescs = createOceanComputeResources(device, cache);

  requestComputePipelines(
    device,
    computeDescs,
    cache,
    context as unknown as OceanLogContext,
  );

  // ── Render pipeline & persistent render bind groups ──
  createOceanRenderLayouts(device, cache);
  if (wholeEarthCdlod) {
    ensureOceanCdlodResources(device, cache);
  }
  const { renderModule, renderPipelineDescriptor } = wholeEarthCdlod
    ? buildOceanCdlodPipelineDescriptor(
        device,
        cache.cdlodPipelineLayout!,
        sceneFormat,
        sampleCount,
        logDepthActive,
        mrtActive,
        useShaderF16,
      )
    : buildOceanRenderPipelineDescriptor(
        device,
        cache.renderPipelineLayout,
        sceneFormat,
        sampleCount,
        logDepthActive,
        mrtActive,
        useShaderF16,
      );
  cache.renderShaderModule = renderModule;
  cache.renderPipelineDescriptor = renderPipelineDescriptor;

  createOceanGrid(device, cache);
  cache._scenePipelineFormat = sceneFormat;
  cache._msaaSamples = sampleCount;
  cache._pipelineFormatGeneration = sceneGen;
  cache._logDepthEnabled = logDepthActive;
  cache._mrtActive = mrtActive;
  cache._wholeEarthCdlod = wholeEarthCdlod;
  cache._useShaderF16 = useShaderF16;
  cache.initialized = true;
  cache.paramsDirty = true;
}

function tryResolveRenderPipeline(
  device: GPUDevice,
  pipelineCache: WebGPURenderPipelineCache | null | undefined,
  cache: OceanDrawState,
  context: OceanLogContext,
): boolean {
  if (cache.renderPipeline) {
    return true;
  }
  if (cache.renderPipelineFailed) {
    return false;
  }
  const desc = cache.renderPipelineDescriptor;
  if (!desc) {
    return false;
  }
  const generation = cache.renderPipelineGeneration;
  const resolved = (p: GPURenderPipeline): void => {
    if (cache.renderPipelineGeneration !== generation) {
      return;
    }
    cache.renderPipeline = p;
    cache.renderPipelineRequestPending = false;
  };
  const failed = (error: unknown): void => {
    if (cache.renderPipelineGeneration !== generation) {
      return;
    }
    cache.renderPipelineRequestPending = false;
    cache.renderPipelineFailed = true;
    reportOceanPipelineFailure(context, desc.name ?? "Ocean render", error);
  };
  if (pipelineCache) {
    if (cache.renderPipelineRequestPending) {
      return false;
    }
    const sync = pipelineCache.getPipelineSync(desc);
    if (sync) {
      cache.renderPipeline = sync;
      cache.renderPipelineRequestPending = false;
      return true;
    }
    cache.renderPipelineRequestPending = true;
    pipelineCache.getPipeline(desc).then(resolved).catch(failed);
    return false;
  }
  const gpuDesc: GPURenderPipelineDescriptor = {
    label: desc.name,
    layout: desc.layout ?? "auto",
    vertex: desc.vertex,
    fragment: desc.fragment,
    primitive: desc.primitive,
    depthStencil: desc.depthStencil,
    multisample: desc.multisample,
  };
  if (typeof device.createRenderPipelineAsync === "function") {
    if (!cache.renderPipelineRequestPending) {
      cache.renderPipelineRequestPending = true;
      device.createRenderPipelineAsync(gpuDesc).then(resolved).catch(failed);
    }
    return false;
  }
  cache.renderPipeline = device.createRenderPipeline(gpuDesc);
  return true;
}

/**
 * How far a clockless frame advances the wave phase: one frame at the nominal
 * sixty hertz, which is the rate the surface ran at before it was given a
 * clock. Only reached when `frameState.time` is absent.
 */
const FALLBACK_FRAME_SECONDS = 1.0 / 60.0;

/**
 * The one compute pass the FFT chain runs in. A module constant so the default
 * path hands the device the same object every frame (no per-frame allocation),
 * and so the GPU pass profiler keys the chain on this exact label.
 */
const OCEAN_COMPUTE_PASS_DESCRIPTOR: Readonly<GPUComputePassDescriptor> =
  Object.freeze({ label: "Ocean FFT single-pass compute chain" });

function updateWebGPUOcean(
  primObj: unknown,
  frameState: CesiumFrameState,
): void {
  const p = primObj as OceanPrimitiveLike;
  const context = frameState.context;
  const device: GPUDevice = context.device;
  if (!device) {
    return;
  }
  if (p.show === false || p._enabled !== true || !p._anchor) {
    return;
  }

  const logicalView = (frameState as CesiumFrameState & { view?: object }).view;
  const owner = getOceanViewResources(p, context, logicalView);
  if (!owner) {
    return;
  }
  const elapsedSeconds = resolveOceanSimulationSeconds(p, frameState);
  const availableEncoder = getAvailableFrameCommandEncoder(context);
  // Independent GraphicsContexts may submit in either order. Once a device
  // has multiple context owners, publish its FFT to their common queue before
  // either reads it. A single context still records directly in the frame.
  const frameEncoder =
    owner.simulation.contextUsers.size === 1 ? availableEncoder : null;
  const drawEncoder =
    availableEncoder ?? (context as WebGPUContext).currentCommandEncoder;
  const binding = selectOceanDraw(owner, drawEncoder, (candidate) => {
    return (
      elapsedSeconds !== undefined &&
      !candidate.paramsDirty &&
      candidate.hasValidBake &&
      resolveOceanIfftKernel(p._ifftKernel) ===
        candidate.lastDispatchedKernel &&
      Math.abs(
        elapsedSeconds * (p._timeSpeed ?? 1.0) - candidate.lastDispatchedTime,
      ) <= 1.0e-6
    );
  });
  const { draw, cache } = binding;
  draw.logicalView = logicalView;
  p._webgpuCache = cache;
  cache._advanceMultiRate ??= advanceAndWriteOceanMultiRateStep;

  const ctxState = context as unknown as {
    scenePipelineFormat?: GPUTextureFormat;
    presentationFormat?: GPUTextureFormat;
    _msaaSamples?: number;
    _scenePipelineFormatGeneration?: number;
    webgpuPipelineCache?: WebGPURenderPipelineCache | null;
  };
  const sceneFormat: GPUTextureFormat =
    ctxState.scenePipelineFormat ?? ctxState.presentationFormat ?? "bgra8unorm";
  const sampleCount = ctxState._msaaSamples ?? 1;
  const sceneGen = ctxState._scenePipelineFormatGeneration ?? 0;
  const logDepthActive = isWebGPULogDepthActive(
    context as unknown as { _logDepthWriteEnabled?: boolean },
    frameState as unknown as { useLogDepth?: boolean },
  );
  const mrtActive = isSceneFBMrtMode();
  const wholeEarthCdlod =
    (p as { _effectiveWholeEarthCdlod?: boolean })._effectiveWholeEarthCdlod ===
      true || p._wholeEarthCdlod === true;
  const useShaderF16 = isOceanShaderF16Active(context, device);
  if (p.enableTierCoupling === true) {
    applyOceanTierCoupling(
      p as Parameters<typeof applyOceanTierCoupling>[0],
      frameState,
    );
  }

  if (!cache.initialized) {
    initializeOceanResources(
      context,
      device,
      cache,
      sceneFormat,
      sampleCount,
      sceneGen,
      logDepthActive,
      mrtActive,
      wholeEarthCdlod,
      useShaderF16,
    );
  }
  if (!draw.cameraUniformBuffer) {
    initializeOceanDraw(context, device, cache, draw);
  }
  if (
    hasOceanRenderStateChanged(
      draw,
      sceneFormat,
      sampleCount,
      sceneGen,
      logDepthActive,
      mrtActive,
      wholeEarthCdlod,
      useShaderF16,
    )
  ) {
    if (wholeEarthCdlod) {
      ensureOceanCdlodResources(device, cache);
    }
    const { renderModule, renderPipelineDescriptor } = wholeEarthCdlod
      ? buildOceanCdlodPipelineDescriptor(
          device,
          cache.cdlodPipelineLayout!,
          sceneFormat,
          sampleCount,
          logDepthActive,
          mrtActive,
          useShaderF16,
        )
      : buildOceanRenderPipelineDescriptor(
          device,
          cache.renderPipelineLayout!,
          sceneFormat,
          sampleCount,
          logDepthActive,
          mrtActive,
          useShaderF16,
        );
    rebuildOceanRenderPipelineState(
      draw,
      renderModule,
      renderPipelineDescriptor,
      sceneFormat,
      sampleCount,
      sceneGen,
      logDepthActive,
      mrtActive,
      wholeEarthCdlod,
      useShaderF16,
    );
    cache._wholeEarthCdlod = wholeEarthCdlod;
    cache._useShaderF16 = useShaderF16;
  }

  if (
    draw !== cache &&
    !draw.renderPipeline &&
    cache.renderPipeline &&
    !hasOceanRenderStateChanged(
      cache,
      sceneFormat,
      sampleCount,
      sceneGen,
      logDepthActive,
      mrtActive,
      wholeEarthCdlod,
      useShaderF16,
    )
  ) {
    draw.renderPipeline = cache.renderPipeline;
  }
  if (cache.computePipelinesFailed || draw.renderPipelineFailed) {
    // Terminal until a re-initialisation; the one error was already logged.
    return;
  }
  const renderReady = tryResolveRenderPipeline(
    device,
    ctxState.webgpuPipelineCache ?? null,
    draw,
    context as unknown as OceanLogContext,
  );
  if (!renderReady || !cache.computePipelinesReady) {
    return;
  }

  // ── Resolve 3-cascade domain lengths [250, 42, 7] m & simulation clock ──
  const patchLength = p._patchLength ?? DEFAULT_CASCADE_LENGTHS[0];
  const rawCascades = p._cascadeLengths;
  const cL0 =
    rawCascades && rawCascades.length >= 1 && rawCascades[0] > 0
      ? patchLength !== DEFAULT_CASCADE_LENGTHS[0] &&
        rawCascades[0] === DEFAULT_CASCADE_LENGTHS[0]
        ? patchLength
        : rawCascades[0]
      : patchLength;
  const cL1 =
    rawCascades && rawCascades.length >= 2 && rawCascades[1] > 0
      ? rawCascades[1]
      : DEFAULT_CASCADE_LENGTHS[1];
  const cL2 =
    rawCascades && rawCascades.length >= 3 && rawCascades[2] > 0
      ? rawCascades[2]
      : DEFAULT_CASCADE_LENGTHS[2];
  const gravity = p._gravity ?? 9.81;
  const bake = cache.paramsDirty || p._paramsDirty === true;
  trackOceanMultiRateMotion(
    cache,
    p,
    (
      context.uniformState as unknown as {
        cameraPosition?: { x: number; y: number; z: number };
      }
    )?.cameraPosition,
  );

  // Wave phase advances with SCENE time (`frameState.time`), not with the
  // render loop. When `frameState.time` is absent on an off-frame or direct
  // update, phase continues from `cache.simulationSeconds` by one nominal 60 Hz
  // step. When `frameState.time` is present and unchanged after a completed
  // bake, the compute pass is skipped completely (`0` passes, `0` dispatches).
  cache.simulationSeconds =
    elapsedSeconds !== undefined
      ? elapsedSeconds
      : cache.simulationSeconds + FALLBACK_FRAME_SECONDS;
  const timeSpeed = p._timeSpeed ?? 1.0;
  const time = cache.simulationSeconds * timeSpeed;
  const activeKernel = resolveOceanIfftKernel(p._ifftKernel);
  const pausedSceneTime =
    cache.hasValidBake === true &&
    !bake &&
    cache.lastDispatchedKernel === activeKernel &&
    elapsedSeconds !== undefined &&
    Math.abs(time - cache.lastDispatchedTime) <= 1.0e-6;
  const skipHighOrbitFft =
    wholeEarthCdlod &&
    p._fftComputeActive === false &&
    Boolean(cache.hasValidBake);

  if (!pausedSceneTime && !skipHighOrbitFft) {
    let firstLayer = 0;
    let activeLayers = CASCADE_COUNT;
    // Without multi-rate cascades the step runs once, to reset a schedule.
    if (
      cache._advanceMultiRate &&
      (p._multiRateCascades === true || (cache.firstCascadeLayer ?? 0) !== 0)
    ) {
      ({ firstLayer, activeLayers } = cache._advanceMultiRate(
        device,
        cache,
        p,
        activeKernel,
        bake,
      ));
    }

    if (bake) {
      const initBuf = new ArrayBuffer(80);
      const iu = new Uint32Array(initBuf);
      const iff = new Float32Array(initBuf);
      iu[0] = N;
      iu[1] = CASCADE_COUNT;
      iff[2] = cL0;
      iff[3] = gravity;
      iff[4] = p._windDirX ?? 1.0;
      iff[5] = p._windDirZ ?? 0.0;
      iff[6] = p._windSpeed ?? 12.0;
      iff[7] = p._amplitude ?? 1.0;
      iff[8] = p._smallWave ?? 1.0;
      iff[9] = p._dirDamp ?? 0.15;
      iff[10] = p._bathymetryDepthM ?? 0.0;
      iu[11] = p._spectrumModel === "phillips" ? 0 : 1;
      if (p._spectrumModel === "hasselmann") {
        iu[11] = 2;
      }
      iff[12] = cL0;
      iff[13] = cL1;
      iff[14] = cL2;
      iff[15] = p._jonswapGamma ?? 3.3;
      iff[16] = p._jonswapFetchMeters ?? 100000.0;
      iff[17] = p._directionalSpreadExponent ?? 12.0;
      iff[18] = Math.max(0.0, Math.min(1.0, p._standingWaveRatio ?? 0.0));
      iff[19] = p._youngSeaGain ?? 1.0;
      device.queue.writeBuffer(cache.initParamsBuffer!, 0, initBuf);
      device.queue.writeBuffer(
        cache.twiddleParamsBuffer!,
        0,
        new Uint32Array([N, LOG2N, 0, 0]),
      );
    }

    const timeBuf = cache.timeParamsScratch!;
    const tu =
      cache.timeParamsU32 ?? (cache.timeParamsU32 = new Uint32Array(timeBuf));
    const tf =
      cache.timeParamsF32 ?? (cache.timeParamsF32 = new Float32Array(timeBuf));
    tu[0] = N;
    tu[1] = activeLayers;
    tf[2] = cL0;
    tf[3] = gravity;
    tf[4] = time;
    tf[5] = p._bathymetryDepthM ?? 0.0;
    tf[6] = cL0;
    tf[7] = cL1;
    tf[8] = cL2;
    tu[9] = firstLayer;
    device.queue.writeBuffer(cache.timeParamsBuffer!, 0, timeBuf);

    const mergeBuf = cache.mergeParamsScratch!;
    const mu =
      cache.mergeParamsU32 ??
      (cache.mergeParamsU32 = new Uint32Array(mergeBuf));
    const mf =
      cache.mergeParamsF32 ??
      (cache.mergeParamsF32 = new Float32Array(mergeBuf));
    mu[0] = N;
    mu[1] = 0;
    mf[2] = cL0;
    mf[3] = p._choppiness ?? 1.0;
    mf[4] = p._heightScale ?? 1.0;
    mf[5] = p._foamThreshold ?? 0.6;
    mf[6] = p._foamScale ?? 1.2;
    mf[7] = activeLayers;
    mf[8] = cL0;
    mf[9] = cL1;
    mf[10] = cL2;
    mu[11] = firstLayer;
    device.queue.writeBuffer(cache.mergeParamsBuffer!, 0, mergeBuf);

    const foamBuf = cache.foamAdvectParamsScratch!;
    const fu =
      cache.foamAdvectParamsU32 ??
      (cache.foamAdvectParamsU32 = new Uint32Array(foamBuf));
    const ff =
      cache.foamAdvectParamsF32 ??
      (cache.foamAdvectParamsF32 = new Float32Array(foamBuf));
    const advectDt =
      bake || !Number.isFinite(cache.lastDispatchedTime)
        ? FALLBACK_FRAME_SECONDS
        : Math.max(
            0.0,
            Math.min(0.25, Math.abs(time - cache.lastDispatchedTime)),
          );
    fu[0] = N;
    fu[1] = CASCADE_COUNT;
    ff[2] = advectDt;
    ff[3] = p._foamDecayTau ?? 2.5;
    ff[4] = p._windDirX ?? 1.0;
    ff[5] = p._windDirZ ?? 0.0;
    ff[6] = p._windSpeed ?? 12.0;
    ff[7] = p._foamStrength ?? 1.0;
    ff[8] = cL0;
    ff[9] = cL1;
    ff[10] = cL2;
    fu[11] = bake ? 1 : 0;
    if (foamBuf.byteLength >= 64) {
      fu[12] = firstLayer;
      const lt = cache.lastLayerFoamTime;
      for (let l = 0; l < CASCADE_COUNT; l++) {
        const prevT = lt ? lt[l] : Number.NaN;
        const fresh = bake || !Number.isFinite(prevT);
        const upd = fresh || l >= firstLayer;
        // Without multi-rate cascades every layer takes word 2's step.
        ff[13 + l] =
          p._multiRateCascades !== true
            ? 0.0
            : !lt
              ? advectDt
              : fresh
                ? FALLBACK_FRAME_SECONDS
                : upd
                  ? Math.max(0.0, Math.min(1.0, Math.abs(time - prevT)))
                  : 0.0;
        if (lt && upd) {
          lt[l] = time;
        }
      }
    }
    device.queue.writeBuffer(cache.foamAdvectParamsBuffer!, 0, foamBuf);
  }

  // ── Compute chain ──
  if (!pausedSceneTime && !skipHighOrbitFft) {
    const enc =
      frameEncoder ?? device.createCommandEncoder({ label: "Ocean compute" });
    const computePass = enc.beginComputePass(
      context.withComputePassTimestamps?.(OCEAN_COMPUTE_PASS_DESCRIPTOR) ??
        OCEAN_COMPUTE_PASS_DESCRIPTOR,
    );
    cache.useSpdMipPyramid = p.spdMipPyramid === true;
    recordOceanComputeChain(computePass, cache, activeKernel, bake);
    if (bake) {
      cache.paramsDirty = false;
      p._paramsDirty = false;
    }
    computePass.end();
    if (!frameEncoder) {
      device.queue.submit([enc.finish()]);
    }
    cache.hasValidBake = true;
    cache.lastDispatchedTime = time;
    cache.lastDispatchedKernel = activeKernel;
  }

  cache.frameNumber++;
  draw.readyFrames = (draw.readyFrames ?? 0) + 1;
  const warmupT = Math.min(1.0, draw.readyFrames / 45.0);
  const warmupRamp = warmupT * warmupT * (3.0 - 2.0 * warmupT);
  const effectiveWarmup = p._epochPinned ? 1.0 : warmupRamp;

  if (draw.vesselEmitterBuffer && p._vesselWakeData) {
    if (
      draw !== cache ||
      shouldUploadVesselWakeBuffer(
        cache,
        p._vesselWakeData,
        p._vesselWakeCount,
        12,
      )
    ) {
      device.queue.writeBuffer(
        draw.vesselEmitterBuffer,
        0,
        p._vesselWakeData as Float32Array<ArrayBuffer>,
      );
    }
  }

  // ── Render bind group (rebuilt only when live backdrop/depth/shadow views rotate) ──
  const wgpuContext = context as WebGPUContext;
  const submergedDepthM = Math.max(0.0, p._cameraSubmergedDepthM ?? 0.0);
  draw._submergedDepthM = submergedDepthM;
  cache._submergedDepthM = submergedDepthM;
  if (p.underwaterGodRays === true) {
    dispatchUnderwaterVolumeGodRays(device, cache, wgpuContext, p);
  } else {
    cache._underwaterCompositeActive = false;
    cache.underwaterGodRaysActive = false;
    cache.underwaterGodRaysView = null;
  }
  dispatchCoastalShallowWaterCompute(device, cache, wgpuContext, p);
  dispatchOceanSpindriftAndWakes(device, cache, wgpuContext, p, frameState);
  draw._atmoSource = p;
  cache._atmoSource = p;
  cache.coastalNightGlowIntensity = p._coastalNightGlowIntensity ?? 0.0;
  prepareOceanRenderBindGroupAndCamera(device, cache, wgpuContext, draw);
  const od = draw.oceanUniformData;
  const set4 = (
    o: number,
    v: { x: number; y: number; z: number },
    w: number,
  ): void => {
    od[o] = v.x;
    od[o + 1] = v.y;
    od[o + 2] = v.z;
    od[o + 3] = w;
  };
  EncodedCartesian3.fromCartesian(p._anchor!, scratchAnchorEnc);
  const windX = (p._windSpeed ?? 0.0) > 1.0e-4 ? (p._windDirX ?? 0.0) : 0.0;
  const windZ = (p._windSpeed ?? 0.0) > 1.0e-4 ? (p._windDirZ ?? 0.0) : 0.0;
  const wLen = Math.hypot(windX, windZ);
  const wScale = resolveOceanWindMacroScale(p, wLen);
  const windMacro = p.windMacroVariation === true && wLen > 1.0e-6;
  set4(0, scratchAnchorEnc.high, windMacro ? windX * wScale : 0.0);
  set4(4, scratchAnchorEnc.low, windMacro ? windZ * wScale : 0.0);
  set4(8, p._east!, p._patchExtent ?? 3000.0);
  set4(12, p._north!, p._invRadius ?? 1.0 / 6371000.0);
  set4(16, p._up!, patchLength);
  set4(
    20,
    p._sunDirection ?? { x: 0, y: 0, z: 1 },
    (p._foamStrength ?? 1.0) * effectiveWarmup,
  );
  set4(24, p._deepColor ?? { x: 0.02, y: 0.08, z: 0.13 }, 70000.0);
  set4(28, p._shallowColor ?? { x: 0.05, y: 0.22, z: 0.32 }, 1.0e6);
  od[32] = p._uvOffsetX ?? 0.0;
  od[33] = p._uvOffsetY ?? 0.0;
  od[34] = 1.0 / N;
  od[35] = (p._detailScale ?? 1.0) * effectiveWarmup;
  od[36] = p._celestialEnable ?? 0.0;
  od[37] = p._celestialResolvedRoughness ?? 0.0;
  od[38] = p._celestialResolvedSunIntensity ?? 0.0;
  od[39] = p._celestialSinAngularRadius ?? 0.0;
  const moon = p._celestialMoonDirection ?? { x: 0.0, y: 0.0, z: 0.0 };
  od[40] = moon.x;
  od[41] = moon.y;
  od[42] = moon.z;
  od[43] = p._celestialMoonPhase ?? 0.0;
  od[44] = p._celestialResolvedMoonIntensity ?? 0.0;
  od[45] = p._celestialMoonSinAngularRadius ?? 0.0;
  od[46] = p._bathymetryDepthM ?? 0.0;
  od[47] = p._bathymetryJerlovType ?? 0.0;
  packOceanViewAndRefractionTail(context.uniformState, wgpuContext, od, cache);
  od[64] = cL0;
  od[65] = cL1;
  od[66] = cL2;
  od[67] = CASCADE_COUNT;
  od[68] = p._vesselWakeCount ?? 0.0;
  od[69] = (p._vesselWakeIntensity ?? 0.0) * effectiveWarmup;
  od[70] = cache.simulationSeconds;
  od[71] = wholeEarthCdlod ? (p._hullExclusionCount ?? 0.0) : 0.0;
  const cascadeUv = p._cascadeUvOffsets;
  od[72] = cascadeUv?.[0] ?? 0.0;
  od[73] = cascadeUv?.[1] ?? 0.0;
  od[74] = cascadeUv?.[2] ?? 0.0;
  od[75] = cascadeUv?.[3] ?? 0.0;
  device.queue.writeBuffer(draw.oceanUniformBuffer!, 0, od);
  writeOceanAtmoUniformBlock(device, cache, wgpuContext, draw, p);

  // ── Draw command ──
  const activePipeline =
    p.underwaterWaveCeiling === true && submergedDepthM > 0.05
      ? (tryResolveSubmergedRenderPipeline(
          device,
          ctxState.webgpuPipelineCache ?? null,
          cache,
          context as unknown as OceanLogContext,
          draw,
        ) ?? draw.renderPipeline!)
      : draw.renderPipeline!;
  if (wholeEarthCdlod) {
    const cdlodCmd = uploadAndConfigureOceanCdlodDraw(
      device,
      cache,
      wgpuContext,
      p._cdlodNodeData,
      p._cdlodLeafCount ?? 0,
      p._hullExclusionData,
      {
        gpuIndirectCull: p._gpuIndirectCull === true,
        frameState,
        occupancyTexture: p._cdlodOccupancyTexture,
        renderPipelineOverride: activePipeline,
        hullExclusionCount: p._hullExclusionCount,
      },
      draw,
    );
    if (cdlodCmd) {
      markOceanEncoderUse(
        binding,
        context,
        drawEncoder,
        !pausedSceneTime && !skipHighOrbitFft && !!frameEncoder,
      );
      frameState.oceanFftActive = true;
      frameState.commandList.push(cdlodCmd);
    }
    return;
  }
  const command = preparePlanarOceanDrawCommand(
    device,
    cache,
    wgpuContext,
    draw,
    activePipeline,
  );
  markOceanEncoderUse(
    binding,
    context,
    drawEncoder,
    !pausedSceneTime && !skipHighOrbitFft && !!frameEncoder,
  );
  frameState.oceanFftActive = true;
  frameState.commandList.push(command);
}

function destroyWebGPUOceanResources(primObj: unknown): void {
  destroyOceanOwner(primObj as OceanPrimitiveLike);
}

export {
  updateWebGPUOcean,
  destroyWebGPUOceanResources,
  destroyOceanContextResources,
  releaseOceanViewResources,
};
export default { updateWebGPUOcean, destroyWebGPUOceanResources };
