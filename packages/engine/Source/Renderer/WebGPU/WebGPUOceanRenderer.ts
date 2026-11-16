/// <reference types="@webgpu/types" />
/**
 * WebGPU FFT spectral ocean renderer.
 *
 * A GPU FFT ocean: a per-frame compute chain synthesizes an animated wave
 * displacement + foam map from a JONSWAP or Phillips spectrum, and an RTE-
 * anchored ENU grid patch samples it to render a displaced, Fresnel-shaded
 * ocean surface on the globe.
 *
 * Compute chain (three 256×256 cascades in one array texture):
 *   1. initial-spectrum  h0(k) / conj(h0(-k))       (once / on param change)
 *   2. twiddle-precompute butterfly index+factor LUT (once)
 *   3. time-evolve        h(k,t) → packed Dy+iDx, Dz (per frame)
 *   4. inverse FFT        rows then columns, both fields: two shared-memory
 *                         Stockham dispatches, or 4 * log2(N) ping-pong ones
 *                         under `ifftKernel: "pingpong"`
 *                         (WebGPUOceanComputeChain.ts)
 *   5. merge              → filterable rgba16float (Dx, Dy, Dz, foam)
 *
 * Opt-in and default-off: the entire GPU resource set is allocated lazily on
 * the first `update()` of an enabled `OceanSurfacePrimitive`, so nothing is
 * allocated or dispatched while the feature is off and frames stay
 * byte-identical. WebGL contexts never register this renderer, so an
 * `OceanSurfacePrimitive` renders nothing on WebGL — a documented no-op rather
 * than a fallback.
 *
 * References:
 *   - Jerry Tessendorf, "Simulating Ocean Water" (SIGGRAPH course notes) — the
 *     Phillips spectrum and the dispersion relation, implemented from the
 *     published equations.
 *   - gasgiant/FFT-Ocean (MIT, © 2020 Ivan Pensionerov), Popov72/OceanDemo
 *     (MIT, WGSL port) and BarthPaleologue/WebTide (MIT, © 2024 Barthélemy
 *     Paléologue) — the FFT butterfly and spectrum packing. See the
 *     Third-Party section of `LICENSE.md`. The sign and index conventions used
 *     here were CPU-validated against a brute-force IDFT before porting.
 *
 * @private
 */
import Cartesian3 from "../../Core/Cartesian3.js";
import EncodedCartesian3 from "../../Core/EncodedCartesian3.js";
import Pass from "../Pass.js";
import WebGPUDrawCommand from "./WebGPUDrawCommand.js";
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
} from "./WebGPUOceanComputeChain.js";
import {
  isSceneFBMrtMode,
  makeSceneFBTargets,
} from "./WebGPUSceneFBTargetHelpers.js";
import { getAvailableFrameCommandEncoder } from "./WebGPUFrameCommandEncoder.js";
import {
  createEmptyOceanCache,
  destroyOceanGpuHandles,
  hasOceanRenderStateChanged,
  rebuildOceanRenderPipelineState,
  reportOceanPipelineFailure,
  teardownOceanCache,
  type OceanLogContext,
} from "./WebGPUOceanLifecycle.js";
import {
  CAMERA_UNIFORM_FLOATS,
  OCEAN_UNIFORM_FLOATS,
  packOceanCameraUniforms,
  packOceanViewAndRefractionTail,
  rebuildOceanRenderBindGroup,
  resolveOceanRefractionDepthView,
  resolveOceanRenderBindGroup,
} from "./WebGPUOceanDrawUniforms.js";
import type { WebGPUContext } from "./WebGPUContext.js";
// The simulation clock law. It lives beside the surface it belongs to rather
// than here, so a node spec can execute it without standing up a device — the
// same split `computeSeaLevelOffset` and `resolveCelestialReflection` already
// make, and the same direction of import the globe's camera-UB packer uses for
// `isUndergroundVisible`.
import { resolveOceanSimulationSeconds } from "../../Scene/OceanSurfacePrimitive.js";
import { OCEAN_VESSEL_WAKE_BUFFER_BYTES } from "../../Scene/OceanVesselWakePacker.js";
import type {
  WebGPURenderPipelineCache,
  WebGPURenderPipelineDescriptor,
} from "./WebGPURenderPipelineCache.js";

interface OceanPrimitiveLike {
  show?: boolean;
  _enabled?: boolean;
  _resolutionN?: number;
  // spectrum params
  _patchLength?: number;
  _patchExtent?: number;
  _gravity?: number;
  _windDirX?: number;
  _windDirZ?: number;
  _windSpeed?: number;
  _amplitude?: number;
  _smallWave?: number;
  _dirDamp?: number;
  _choppiness?: number;
  _heightScale?: number;
  _foamThreshold?: number;
  _foamScale?: number;
  _foamStrength?: number;
  _detailScale?: number;
  _timeSpeed?: number;
  /**
   * The instant the wave phase counts from, a `JulianDate`. Undefined until
   * the first frame that carries a scene time, which adopts it; a caller may
   * pin it to make the surface reproducible across pages. Typed structurally
   * rather than as the class, so this interface keeps its existing shape of
   * describing the surface by the fields the renderer touches.
   */
  _simulationEpoch?: object;
  _epochPinned?: boolean;
  // per-frame anchor state (packed by the primitive)
  _anchor?: Cartesian3;
  _east?: Cartesian3;
  _north?: Cartesian3;
  _up?: Cartesian3;
  _uvOffsetX?: number;
  _uvOffsetY?: number;
  _sunDirection?: Cartesian3;
  _celestialEnable?: number;
  _celestialResolvedRoughness?: number;
  _celestialResolvedSunIntensity?: number;
  _celestialSinAngularRadius?: number;
  _celestialMoonDirection?: { x: number; y: number; z: number };
  _celestialMoonPhase?: number;
  _celestialResolvedMoonIntensity?: number;
  _celestialMoonSinAngularRadius?: number;
  _invRadius?: number;
  _deepColor?: { x: number; y: number; z: number };
  _shallowColor?: { x: number; y: number; z: number };
  _bathymetryDepthM?: number;
  _bathymetryJerlovType?: number;
  _spectrumModel?: string;
  _cascadeLengths?: ArrayLike<number>;
  _cascadeUvOffsets?: ArrayLike<number>;
  _foamDecayTau?: number;
  _jonswapGamma?: number;
  _jonswapFetchMeters?: number;
  _directionalSpreadExponent?: number;
  _vesselWakeData?: Float32Array;
  _vesselWakeCount?: number;
  _vesselWakeIntensity?: number;
  _paramsDirty?: boolean;
  /** "stockham" (default) or "pingpong"; see WebGPUOceanComputeChain.ts. */
  _ifftKernel?: string;
  _webgpuCache?: unknown;
}

const scratchAnchorEnc = { high: new Cartesian3(), low: new Cartesian3() };

function createGrid(device: GPUDevice, cache: OceanCache): void {
  const res = 200; // quads per side
  const verts = new Float32Array((res + 1) * (res + 1) * 2);
  let vi = 0;
  for (let j = 0; j <= res; j++) {
    const ty = (j / res) * 2.0 - 1.0;
    const cdlodRadialY = Math.sign(ty) * (0.35 * Math.abs(ty) + 0.65 * ty * ty);
    for (let i = 0; i <= res; i++) {
      const tx = (i / res) * 2.0 - 1.0;
      const cdlodRadialX =
        Math.sign(tx) * (0.35 * Math.abs(tx) + 0.65 * tx * tx);
      verts[vi++] = cdlodRadialX; // [-1.0, 1.0] radial CDLOD-graded
      verts[vi++] = cdlodRadialY;
    }
  }
  const indices = new Uint32Array(res * res * 6);
  let ii = 0;
  const stride = res + 1;
  for (let j = 0; j < res; j++) {
    for (let i = 0; i < res; i++) {
      const a = j * stride + i;
      const b = a + 1;
      const c = a + stride;
      const d = c + 1;
      indices[ii++] = a;
      indices[ii++] = c;
      indices[ii++] = b;
      indices[ii++] = b;
      indices[ii++] = c;
      indices[ii++] = d;
    }
  }
  const vb = device.createBuffer({
    label: "Ocean grid VB",
    size: verts.byteLength,
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(vb, 0, verts);
  const ib = device.createBuffer({
    label: "Ocean grid IB",
    size: indices.byteLength,
    usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(ib, 0, indices);
  cache.gridVertexBuffer = vb;
  cache.gridIndexBuffer = ib;
  cache.gridIndexCount = indices.length;
}

const GRID_VERTEX_LAYOUT: GPUVertexBufferLayout[] = [
  {
    arrayStride: 8,
    stepMode: "vertex",
    attributes: [{ shaderLocation: 0, offset: 0, format: "float32x2" }],
  },
];

/**
 * Create the compute pipelines, asynchronously where the device allows.
 * A rejection logs once and leaves the cache in a terminal failed state; a
 * result from a superseded generation is dropped.
 */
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

function buildOceanRenderPipelineDescriptor(
  device: GPUDevice,
  renderPipelineLayout: GPUPipelineLayout,
  sceneFormat: GPUTextureFormat,
  sampleCount: number,
  logDepthActive: boolean,
  mrtActive: boolean,
): {
  renderModule: GPUShaderModule;
  renderPipelineDescriptor: WebGPURenderPipelineDescriptor;
} {
  const renderModule = getOceanShaderModuleCache(device).getOrCreate(
    ShaderSourceId.OCEAN_SURFACE,
    OceanSurfaceWGSL,
    logDepthActive ? ShaderDefine.LOG_DEPTH : 0,
    "Ocean surface",
  );
  const renderPipelineDescriptor: WebGPURenderPipelineDescriptor = {
    name: `Ocean pipeline [${sceneFormat}/ms=${sampleCount}/mrt=${mrtActive ? 1 : 0}/ld=${logDepthActive ? 1 : 0}]`,
    layout: renderPipelineLayout,
    vertex: {
      module: renderModule,
      entryPoint: "vertexMain",
      buffers: GRID_VERTEX_LAYOUT,
    },
    fragment: {
      module: renderModule,
      entryPoint: mrtActive ? "fragmentMainMrt" : "fragmentMain",
      targets: makeSceneFBTargets(sceneFormat, {
        translucent: true,
        emitsGBuffer: mrtActive,
      }),
    },
    primitive: { topology: "triangle-list", cullMode: "none" },
    depthStencil: {
      format: "depth24plus-stencil8",
      depthWriteEnabled: true,
      depthCompare: "less-equal",
    },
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
): void {
  cache.device = device;
  cache.computeGeneration += 1;
  cache.renderPipelineGeneration += 1;
  cache.computePipelinesReady = false;
  cache.computePipelinesFailed = false;
  cache.renderPipeline = null;
  cache.renderPipelineFailed = false;
  cache.renderPipelineRequestPending = false;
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
    ],
  );
  cache.renderPipelineLayout = device.createPipelineLayout({
    bindGroupLayouts: [cache.renderBindGroupLayout],
  });
  const { renderModule, renderPipelineDescriptor } =
    buildOceanRenderPipelineDescriptor(
      device,
      cache.renderPipelineLayout,
      sceneFormat,
      sampleCount,
      logDepthActive,
      mrtActive,
    );
  cache.renderShaderModule = renderModule;
  cache.renderPipelineDescriptor = renderPipelineDescriptor;

  createGrid(device, cache);
  cache.cameraUniformBuffer = device.createBuffer({
    label: "Ocean camera UB",
    size: 256,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  cache.oceanUniformBuffer = device.createBuffer({
    label: "Ocean UB",
    size: OCEAN_UNIFORM_FLOATS * 4,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  cache.vesselEmitterBuffer = device.createBuffer({
    label: "Ocean vessel wakes",
    size: OCEAN_VESSEL_WAKE_BUFFER_BYTES,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  rebuildOceanRenderBindGroup(device, cache, context as WebGPUContext);

  cache._scenePipelineFormat = sceneFormat;
  cache._msaaSamples = sampleCount;
  cache._pipelineFormatGeneration = sceneGen;
  cache._logDepthEnabled = logDepthActive;
  cache._mrtActive = mrtActive;
  cache.initialized = true;
  cache.paramsDirty = true;
}

function tryResolveRenderPipeline(
  device: GPUDevice,
  pipelineCache: WebGPURenderPipelineCache | null | undefined,
  cache: OceanCache,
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
  // A result is applied only while this render generation is still current.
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
    const sync = pipelineCache.getPipelineSync(desc);
    if (sync) {
      cache.renderPipeline = sync;
      cache.renderPipelineRequestPending = false;
      return true;
    }
    if (!cache.renderPipelineRequestPending) {
      cache.renderPipelineRequestPending = true;
      pipelineCache.getPipeline(desc).then(resolved).catch(failed);
    }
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

  if (!p._webgpuCache) {
    p._webgpuCache = createEmptyOceanCache(
      new Float32Array(CAMERA_UNIFORM_FLOATS),
      new Float32Array(OCEAN_UNIFORM_FLOATS),
    );
  }
  const cache = p._webgpuCache as OceanCache;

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

  if (!cache.initialized || cache.device !== device) {
    if (cache.initialized || cache.device !== null) {
      destroyOceanGpuHandles(cache);
    }
    initializeOceanResources(
      context,
      device,
      cache,
      sceneFormat,
      sampleCount,
      sceneGen,
      logDepthActive,
      mrtActive,
    );
  } else if (
    hasOceanRenderStateChanged(
      cache,
      sceneFormat,
      sampleCount,
      sceneGen,
      logDepthActive,
      mrtActive,
    )
  ) {
    const { renderModule, renderPipelineDescriptor } =
      buildOceanRenderPipelineDescriptor(
        device,
        cache.renderPipelineLayout!,
        sceneFormat,
        sampleCount,
        logDepthActive,
        mrtActive,
      );
    rebuildOceanRenderPipelineState(
      cache,
      renderModule,
      renderPipelineDescriptor,
      sceneFormat,
      sampleCount,
      sceneGen,
      logDepthActive,
      mrtActive,
    );
  }

  if (cache.computePipelinesFailed || cache.renderPipelineFailed) {
    // Terminal until a re-initialisation; the one error was already logged.
    return;
  }
  const renderReady = tryResolveRenderPipeline(
    device,
    ctxState.webgpuPipelineCache ?? null,
    cache,
    context as unknown as OceanLogContext,
  );
  if (!renderReady || !cache.computePipelinesReady) {
    return;
  }

  // The sleep decision (orbit above 15 km, submerged below 80 m) is made once,
  // in OceanSurfacePrimitive.update, against the height above the sea surface;
  // the primitive returns before this renderer runs, so there is no second
  // predicate here.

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

  // Wave phase advances with SCENE time (`frameState.time`), not with the
  // render loop. When `frameState.time` is absent on an off-frame or direct
  // update, phase continues from `cache.simulationSeconds` by one nominal 60 Hz
  // step. When `frameState.time` is present and unchanged after a completed
  // bake, the compute pass is skipped completely (`0` passes, `0` dispatches).
  const elapsedSeconds = resolveOceanSimulationSeconds(p, frameState);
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

  if (!pausedSceneTime) {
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
      iff[12] = cL0;
      iff[13] = cL1;
      iff[14] = cL2;
      iff[15] = p._jonswapGamma ?? 3.3;
      iff[16] = p._jonswapFetchMeters ?? 100000.0;
      iff[17] = p._directionalSpreadExponent ?? 12.0;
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
    tu[1] = CASCADE_COUNT;
    tf[2] = cL0;
    tf[3] = gravity;
    tf[4] = time;
    tf[5] = p._bathymetryDepthM ?? 0.0;
    tf[6] = cL0;
    tf[7] = cL1;
    tf[8] = cL2;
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
    mf[7] = CASCADE_COUNT;
    mf[8] = cL0;
    mf[9] = cL1;
    mf[10] = cL2;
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
    device.queue.writeBuffer(cache.foamAdvectParamsBuffer!, 0, foamBuf);
  }

  // ── Compute chain ──
  if (!pausedSceneTime) {
    const frameEncoder = getAvailableFrameCommandEncoder(context);
    const enc =
      frameEncoder ?? device.createCommandEncoder({ label: "Ocean compute" });
    const computePass = enc.beginComputePass(
      context.withComputePassTimestamps?.(OCEAN_COMPUTE_PASS_DESCRIPTOR) ??
        OCEAN_COMPUTE_PASS_DESCRIPTOR,
    );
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
  cache.readyFrames = (cache.readyFrames ?? 0) + 1;
  const warmupT = Math.min(1.0, cache.readyFrames / 45.0);
  const warmupRamp = warmupT * warmupT * (3.0 - 2.0 * warmupT);
  const effectiveWarmup = p._epochPinned ? 1.0 : warmupRamp;

  if (cache.vesselEmitterBuffer && p._vesselWakeData) {
    device.queue.writeBuffer(
      cache.vesselEmitterBuffer,
      0,
      p._vesselWakeData as Float32Array<ArrayBuffer>,
    );
  }

  // ── Render bind group (rebuilt only when live backdrop/depth views rotate) ──
  const wgpuContext = context as WebGPUContext;
  if (
    cache._lastRefractionView !== (wgpuContext._refractionSceneView ?? null) ||
    cache._lastGlobeDepthView !== resolveOceanRefractionDepthView(wgpuContext)
  ) {
    cache.renderBindGroup = null;
    cache.renderBindGroups = [null, null];
  }
  const activeFoam: 0 | 1 = cache.activeFoamIndex === 1 ? 1 : 0;
  cache.renderBindGroup = cache.renderBindGroups[activeFoam];
  if (!cache.renderBindGroup) {
    rebuildOceanRenderBindGroup(device, cache, wgpuContext);
  }

  // ── Camera uniforms (RTE) ──
  const us = context.uniformState;
  const cd = cache.cameraUniformData;
  packOceanCameraUniforms(us, wgpuContext, cd);
  device.queue.writeBuffer(cache.cameraUniformBuffer!, 0, cd);

  // ── Ocean uniforms ──
  const od = cache.oceanUniformData;
  EncodedCartesian3.fromCartesian(p._anchor!, scratchAnchorEnc);
  od[0] = scratchAnchorEnc.high.x;
  od[1] = scratchAnchorEnc.high.y;
  od[2] = scratchAnchorEnc.high.z;
  od[3] = 0;
  od[4] = scratchAnchorEnc.low.x;
  od[5] = scratchAnchorEnc.low.y;
  od[6] = scratchAnchorEnc.low.z;
  od[7] = 0;
  const east = p._east!;
  const north = p._north!;
  const up = p._up!;
  const patchExtent = p._patchExtent ?? 3000.0;
  od[8] = east.x;
  od[9] = east.y;
  od[10] = east.z;
  od[11] = patchExtent;
  od[12] = north.x;
  od[13] = north.y;
  od[14] = north.z;
  od[15] = p._invRadius ?? 1.0 / 6371000.0;
  od[16] = up.x;
  od[17] = up.y;
  od[18] = up.z;
  od[19] = patchLength;
  const sun = p._sunDirection ?? { x: 0, y: 0, z: 1 };
  od[20] = sun.x;
  od[21] = sun.y;
  od[22] = sun.z;
  od[23] = (p._foamStrength ?? 1.0) * effectiveWarmup;
  const deep = p._deepColor ?? { x: 0.02, y: 0.08, z: 0.13 };
  od[24] = deep.x;
  od[25] = deep.y;
  od[26] = deep.z;
  od[27] = 70000.0; // waveFadeNear
  const shallow = p._shallowColor ?? { x: 0.05, y: 0.22, z: 0.32 };
  od[28] = shallow.x;
  od[29] = shallow.y;
  od[30] = shallow.z;
  od[31] = 1.0e6; // waveFadeFar
  od[32] = p._uvOffsetX ?? 0.0;
  od[33] = p._uvOffsetY ?? 0.0;
  od[34] = 1.0 / N; // texelSize
  od[35] = (p._detailScale ?? 1.0) * effectiveWarmup;
  // Celestial-reflection tail. The primitive resolves these ahead of the
  // backend branch and publishes all four as exactly 0 while the reflection
  // is off, which is what the tail held before the feature existed -- so an
  // off ocean writes byte-identical uniform data.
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
  packOceanViewAndRefractionTail(us, wgpuContext, od);
  od[64] = cL0;
  od[65] = cL1;
  od[66] = cL2;
  od[67] = CASCADE_COUNT;
  od[68] = p._vesselWakeCount ?? 0.0;
  od[69] = (p._vesselWakeIntensity ?? 0.0) * effectiveWarmup;
  od[70] = cache.simulationSeconds;
  od[71] = 0.0;
  // Cascades 1 and 2 sample at their own tile length plus their own carried
  // phase (east, north each), and the primitive carries the anchor frame to
  // the new anchor by parallel transport, so the anchor rebase moves none of
  // them at a fixed sea point at any latitude.
  const cascadeUv = p._cascadeUvOffsets;
  od[72] = cascadeUv?.[0] ?? 0.0;
  od[73] = cascadeUv?.[1] ?? 0.0;
  od[74] = cascadeUv?.[2] ?? 0.0;
  od[75] = cascadeUv?.[3] ?? 0.0;
  device.queue.writeBuffer(cache.oceanUniformBuffer!, 0, od);

  // ── Draw command ──
  if (!cache.command) {
    cache.command = new WebGPUDrawCommand({
      pipeline: cache.renderPipeline!,
      bindGroups: [cache.renderBindGroup!],
      bindGroupResolvers: [
        () => resolveOceanRenderBindGroup(device, cache, wgpuContext),
      ],
      vertexBuffers: [cache.gridVertexBuffer!],
      indexBuffer: cache.gridIndexBuffer!,
      indexFormat: "uint32",
      indexCount: cache.gridIndexCount,
      instanceCount: 1,
      pass: Pass.OPAQUE,
      _isOceanSurface: true,
    });
  }
  const command = cache.command;
  command.pipeline = cache.renderPipeline!;
  command.bindGroups[0] = cache.renderBindGroup!;
  command.bindGroup = command.bindGroups[0];
  command.bindGroupResolvers = [
    () => resolveOceanRenderBindGroup(device, cache, wgpuContext),
  ];
  command.boundingVolume = undefined;
  command.cull = false;
  command._isOceanSurface = true;
  frameState.oceanFftActive = true;
  frameState.commandList.push(command);
}

function destroyWebGPUOceanResources(primObj: unknown): void {
  const p = primObj as OceanPrimitiveLike;
  const cache = p._webgpuCache as OceanCache | undefined;
  if (!cache) {
    return;
  }
  teardownOceanCache(cache);
  p._webgpuCache = undefined;
}

export { updateWebGPUOcean, destroyWebGPUOceanResources };
export default { updateWebGPUOcean, destroyWebGPUOceanResources };
