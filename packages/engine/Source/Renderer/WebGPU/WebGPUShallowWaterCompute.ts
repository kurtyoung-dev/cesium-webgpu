/// <reference types="@webgpu/types" />
/**
 * Lazy opt-in GPU compute 2D Shallow-Water Equations (SWE) coastal and harbor
 * solver dispatcher for `WebGPUOceanRenderer.ts`.
 *
 * Strictly zero-cost when `coastalSweEnabled` is off (`_coastalSweEnabled !== true`):
 * zero shader modules, compute pipelines, state/bathymetry/surface textures,
 * uniform buffers, or compute dispatches are allocated or recorded unless a
 * scene explicitly opts into coastal SWE simulation.
 *
 * @private
 */
import CoastalShallowWaterSolver, {
  COASTAL_SWE_MAX_SUBSTEPS,
  DEFAULT_COASTAL_SWE_GRID_SIZE,
} from "../../Scene/CoastalShallowWaterSolver.js";
import WaterShallowSweWGSL from "../../Shaders/WebGPU/Ocean/WaterShallowSwe.js";
import {
  makeBindGroupLayout,
  Stage,
  storageTexture,
  texture as textureEntry,
  uniformBuffer,
} from "./WebGPUBindGroupLayoutHelpers.js";
import type { WebGPUContext } from "./WebGPUContext.js";
import { getAvailableFrameCommandEncoder } from "./WebGPUFrameCommandEncoder.js";
import {
  getOceanShaderModuleCache,
  type OceanCache,
} from "./WebGPUOceanComputeChain.js";
import {
  destroyShallowWaterComputeHandles,
  reportOceanPipelineFailure,
  safeDestroyGpuHandle,
  type OceanLogContext,
} from "./WebGPUOceanLifecycle.js";
import type { OceanPrimitiveLike } from "./WebGPUOceanSpdAndMultiRate.js";
import { ShaderSourceId } from "./WebGPUShaderDefines.js";

export { destroyShallowWaterComputeHandles };

export const COASTAL_SWE_UNIFORM_BYTES = 96;
export const COASTAL_SWE_WORKGROUP_XY = 16;
const DEFAULT_DESINGULARIZATION_EPS_H4 = 1.0e-16;

const COASTAL_SWE_PASS_DESCRIPTOR: Readonly<GPUComputePassDescriptor> =
  Object.freeze({ label: "Coastal 2D SWE solver" });

function logPermanentSweError(context: OceanLogContext, message: string): void {
  if (typeof context.log === "function") {
    context.log("error", message);
  } else {
    console.error(`[CesiumJS:webgpu:${context.id ?? "unknown"}] ${message}`);
  }
}

function ensureCoastalSwePipelines(
  device: GPUDevice,
  cache: OceanCache,
  logContext: OceanLogContext,
): boolean {
  if (cache.coastalSwePipelinesReady) {
    return true;
  }
  if (cache.coastalSwePipelinesFailed) {
    return false;
  }
  if (!cache.coastalSweInitBGL) {
    cache.coastalSweInitBGL = makeBindGroupLayout(
      device,
      "Coastal 2D SWE init BGL",
      [
        uniformBuffer(0, Stage.COMPUTE),
        textureEntry(2, Stage.COMPUTE, { sampleType: "unfilterable-float" }),
        storageTexture(3, Stage.COMPUTE, "rgba32float", {
          access: "write-only",
        }),
        storageTexture(4, Stage.COMPUTE, "rgba16float", {
          access: "write-only",
        }),
      ],
    );
  }
  if (!cache.coastalSweStepBGL) {
    cache.coastalSweStepBGL = makeBindGroupLayout(
      device,
      "Coastal 2D SWE step BGL",
      [
        uniformBuffer(0, Stage.COMPUTE),
        textureEntry(1, Stage.COMPUTE, { sampleType: "unfilterable-float" }),
        textureEntry(2, Stage.COMPUTE, { sampleType: "unfilterable-float" }),
        storageTexture(3, Stage.COMPUTE, "rgba32float", {
          access: "write-only",
        }),
        storageTexture(4, Stage.COMPUTE, "rgba16float", {
          access: "write-only",
        }),
      ],
    );
  }
  if (!cache.coastalSwePackBGL) {
    cache.coastalSwePackBGL = makeBindGroupLayout(
      device,
      "Coastal 2D SWE pack BGL",
      [
        uniformBuffer(0, Stage.COMPUTE),
        textureEntry(1, Stage.COMPUTE, { sampleType: "unfilterable-float" }),
        textureEntry(2, Stage.COMPUTE, { sampleType: "unfilterable-float" }),
        storageTexture(4, Stage.COMPUTE, "rgba16float", {
          access: "write-only",
        }),
      ],
    );
  }
  if (cache.coastalSwePipelinesRequested) {
    return false;
  }

  const shaderModule = getOceanShaderModuleCache(device).getOrCreate(
    ShaderSourceId.WATER_SHALLOW_SWE,
    WaterShallowSweWGSL,
    0,
    "Coastal 2D SWE solver",
  );
  const initDesc: GPUComputePipelineDescriptor = {
    label: "Coastal 2D SWE init pipeline",
    layout: device.createPipelineLayout({
      bindGroupLayouts: [cache.coastalSweInitBGL],
    }),
    compute: {
      module: shaderModule,
      entryPoint: "initCoastalSweStateMain",
    },
  };
  const stepDesc: GPUComputePipelineDescriptor = {
    label: "Coastal 2D SWE step pipeline",
    layout: device.createPipelineLayout({
      bindGroupLayouts: [cache.coastalSweStepBGL],
    }),
    compute: {
      module: shaderModule,
      entryPoint: "stepCoastalSweMain",
    },
  };
  const packDesc: GPUComputePipelineDescriptor = {
    label: "Coastal 2D SWE surface pack pipeline",
    layout: device.createPipelineLayout({
      bindGroupLayouts: [cache.coastalSwePackBGL],
    }),
    compute: {
      module: shaderModule,
      entryPoint: "packCoastalSweSurfaceMain",
    },
  };

  cache.coastalSwePipelinesRequested = true;
  if (typeof device.createComputePipelineAsync === "function") {
    const generation = cache.computeGeneration;
    Promise.all([
      device.createComputePipelineAsync(initDesc),
      device.createComputePipelineAsync(stepDesc),
      device.createComputePipelineAsync(packDesc),
    ])
      .then((pipelines) => {
        if (cache.computeGeneration !== generation) {
          return;
        }
        cache.coastalSweInitPipeline = pipelines[0];
        cache.coastalSweStepPipeline = pipelines[1];
        cache.coastalSwePackPipeline = pipelines[2];
        cache.coastalSwePipelinesReady = true;
      })
      .catch((error: unknown) => {
        if (cache.computeGeneration !== generation) {
          return;
        }
        cache.coastalSwePipelinesFailed = true;
        reportOceanPipelineFailure(logContext, "Coastal 2D SWE solver", error);
      });
    return false;
  }

  cache.coastalSweInitPipeline = device.createComputePipeline(initDesc);
  cache.coastalSweStepPipeline = device.createComputePipeline(stepDesc);
  cache.coastalSwePackPipeline = device.createComputePipeline(packDesc);
  cache.coastalSwePipelinesReady = true;
  return true;
}

function ensureCoastalSweResources(
  device: GPUDevice,
  cache: OceanCache,
  gridSize: number,
  logContext: OceanLogContext,
): boolean {
  if (!cache.coastalSweParamsBuffer) {
    cache.coastalSweParamsBuffer = device.createBuffer({
      label: "Coastal 2D SWE params UB",
      size: COASTAL_SWE_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
  }
  if (!cache.coastalSweParamsScratch) {
    cache.coastalSweParamsScratch = new ArrayBuffer(COASTAL_SWE_UNIFORM_BYTES);
    cache.coastalSweParamsU32 = new Uint32Array(cache.coastalSweParamsScratch);
    cache.coastalSweParamsF32 = new Float32Array(cache.coastalSweParamsScratch);
  }

  if (
    !cache.coastalSweStateTextures ||
    !cache.coastalSweBedTexture ||
    !cache.coastalSweSurfaceTexture ||
    cache.coastalSweGridSize !== gridSize
  ) {
    if (cache.coastalSweStateTextures) {
      safeDestroyGpuHandle(cache.coastalSweStateTextures[0]);
      safeDestroyGpuHandle(cache.coastalSweStateTextures[1]);
    }
    safeDestroyGpuHandle(cache.coastalSweBedTexture);
    safeDestroyGpuHandle(cache.coastalSweSurfaceTexture);

    const texExtent = {
      width: gridSize,
      height: gridSize,
      depthOrArrayLayers: 1,
    };
    const stateUsage =
      GPUTextureUsage.TEXTURE_BINDING |
      GPUTextureUsage.STORAGE_BINDING |
      GPUTextureUsage.COPY_DST;
    const stateA = device.createTexture({
      label: "Coastal 2D SWE state A",
      size: texExtent,
      format: "rgba32float",
      usage: stateUsage,
    });
    const stateB = device.createTexture({
      label: "Coastal 2D SWE state B",
      size: texExtent,
      format: "rgba32float",
      usage: stateUsage,
    });
    const bedTex = device.createTexture({
      label: "Coastal 2D SWE bed bathymetry",
      size: texExtent,
      format: "r32float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    const surfTex = device.createTexture({
      label: "Coastal 2D SWE surface output",
      size: texExtent,
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
    });

    if (!stateA || !stateB || !bedTex || !surfTex) {
      logPermanentSweError(
        logContext,
        "Coastal 2D SWE solver failed to allocate state, bed, or surface textures.",
      );
      return false;
    }

    const viewA = stateA.createView({ label: "Coastal 2D SWE state A view" });
    const viewB = stateB.createView({ label: "Coastal 2D SWE state B view" });
    const bedView = bedTex.createView({ label: "Coastal 2D SWE bed view" });
    const surfSample = surfTex.createView({
      label: "Coastal 2D SWE surface sample view",
    });
    const surfStorage = surfTex.createView({
      label: "Coastal 2D SWE surface storage view",
    });

    cache.coastalSweStateTextures = [stateA, stateB];
    cache.coastalSweStateViews = [viewA, viewB];
    cache.coastalSweBedTexture = bedTex;
    cache.coastalSweBedView = bedView;
    cache.coastalSweSurfaceTexture = surfTex;
    cache.coastalSweSurfaceSampleView = surfSample;
    cache.coastalSweSurfaceStorageView = surfStorage;
    cache.coastalSweGridSize = gridSize;
    cache.coastalSwePingIndex = 0;
    cache.coastalSweStateInitialized = false;
    cache._coastalSweBedVer = -1;
    cache._coastalSweResetVer = -1;
    cache.coastalSweInitBindGroup = null;
    cache.coastalSweStepBindGroups = undefined;
    cache.coastalSwePackBindGroups = undefined;
  }

  if (
    !cache.coastalSweInitBindGroup ||
    !cache.coastalSweStepBindGroups ||
    !cache.coastalSwePackBindGroups
  ) {
    const paramsBuf = cache.coastalSweParamsBuffer;
    const views = cache.coastalSweStateViews;
    const bedView = cache.coastalSweBedView;
    const surfStorage = cache.coastalSweSurfaceStorageView;
    if (
      !paramsBuf ||
      !views ||
      !bedView ||
      !surfStorage ||
      !cache.coastalSweInitBGL ||
      !cache.coastalSweStepBGL ||
      !cache.coastalSwePackBGL
    ) {
      return false;
    }
    cache.coastalSweInitBindGroup = device.createBindGroup({
      label: "Coastal 2D SWE init BG",
      layout: cache.coastalSweInitBGL,
      entries: [
        { binding: 0, resource: { buffer: paramsBuf } },
        { binding: 2, resource: bedView },
        { binding: 3, resource: views[0] },
        { binding: 4, resource: surfStorage },
      ],
    });
    cache.coastalSweStepBindGroups = [
      device.createBindGroup({
        label: "Coastal 2D SWE step BG 0->1",
        layout: cache.coastalSweStepBGL,
        entries: [
          { binding: 0, resource: { buffer: paramsBuf } },
          { binding: 1, resource: views[0] },
          { binding: 2, resource: bedView },
          { binding: 3, resource: views[1] },
          { binding: 4, resource: surfStorage },
        ],
      }),
      device.createBindGroup({
        label: "Coastal 2D SWE step BG 1->0",
        layout: cache.coastalSweStepBGL,
        entries: [
          { binding: 0, resource: { buffer: paramsBuf } },
          { binding: 1, resource: views[1] },
          { binding: 2, resource: bedView },
          { binding: 3, resource: views[0] },
          { binding: 4, resource: surfStorage },
        ],
      }),
    ];
    cache.coastalSwePackBindGroups = [
      device.createBindGroup({
        label: "Coastal 2D SWE pack BG 0",
        layout: cache.coastalSwePackBGL,
        entries: [
          { binding: 0, resource: { buffer: paramsBuf } },
          { binding: 1, resource: views[0] },
          { binding: 2, resource: bedView },
          { binding: 4, resource: surfStorage },
        ],
      }),
      device.createBindGroup({
        label: "Coastal 2D SWE pack BG 1",
        layout: cache.coastalSwePackBGL,
        entries: [
          { binding: 0, resource: { buffer: paramsBuf } },
          { binding: 1, resource: views[1] },
          { binding: 2, resource: bedView },
          { binding: 4, resource: surfStorage },
        ],
      }),
    ];
  }
  return true;
}

function packCoastalSweUniforms(
  u32: Uint32Array,
  f32: Float32Array,
  solver: CoastalShallowWaterSolver,
  substepDt: number,
  inflowU: number = 0.0,
  inflowV: number = 0.0,
): void {
  const n = solver.gridSize;
  const dx = solver.cellSizeMeters;
  const swell = solver.incidentSwell;
  const hasSwell = swell !== undefined && swell.amplitudeMeters > 0.0;
  const originXM = solver.cellCenterX(0) - (0.5 - 0.5 * n) * dx;
  const originYM = solver.cellCenterY(0) - (0.5 - 0.5 * n) * dx;

  u32[0] = n >>> 0;
  u32[1] = Math.max(0, solver.spongeWidthTexels) >>> 0;
  u32[2] = solver.spongeStrength <= 0.0 ? 1 : 0;
  u32[3] = hasSwell ? 1 : 0;

  f32[4] = substepDt;
  f32[5] = dx;
  f32[6] = solver.gravity;
  f32[7] = solver.seaLevelMeters;
  f32[8] = solver.manningN * solver.manningN;
  f32[9] = DEFAULT_DESINGULARIZATION_EPS_H4;
  f32[10] = solver.spongeStrength;
  f32[11] = solver.foamDecayTauSeconds;
  f32[12] = solver.simulationTimeSeconds;
  f32[13] = originXM;
  f32[14] = originYM;
  f32[15] = hasSwell ? swell.amplitudeMeters : 0.0;
  f32[16] = hasSwell
    ? (2.0 * Math.PI) / Math.max(2.0, swell.wavelengthMeters)
    : 0.0;
  f32[17] = hasSwell ? swell.directionX : 1.0;
  f32[18] = hasSwell ? swell.directionY : 0.0;
  f32[19] = hasSwell ? swell.phaseRadians : 0.0;
  f32[20] = Number.isFinite(inflowU) ? inflowU : 0.0;
  f32[21] = Number.isFinite(inflowV) ? inflowV : 0.0;
  f32[22] = 0.0;
  f32[23] = 0.0;
}

/**
 * Evaluate the opt-in coastal 2D SWE gate and, when `_coastalSweEnabled === true`,
 * record CFL-clamped Kurganov-Petrova SWE compute dispatches onto the active
 * frame command encoder.
 */
export function dispatchCoastalShallowWaterCompute(
  device: GPUDevice,
  cache: OceanCache,
  wgpuContext: WebGPUContext,
  p: OceanPrimitiveLike,
): void {
  if (p._coastalSweEnabled !== true) {
    cache.coastalSweActive = false;
    cache.coastalSweSurfaceView = null;
    cache.coastalSweHalfExtentM = 0.0;
    return;
  }

  if (cache._coastalSwePassInFlight) {
    //>>includeStart('debug', pragmas.debug);
    if (
      !cache._coastalSweReentryLogged &&
      typeof wgpuContext.log === "function"
    ) {
      cache._coastalSweReentryLogged = true;
      wgpuContext.log(
        "warn",
        "Coastal 2D SWE compute dispatch skipped recursive re-entry.",
      );
    }
    //>>includeEnd('debug');
    return;
  }

  let solver = p._coastalSweSolver;
  if (!solver || solver.isDestroyed()) {
    solver = new CoastalShallowWaterSolver({
      gridSize: DEFAULT_COASTAL_SWE_GRID_SIZE,
      cellSizeMeters: p._coastalSweCellSizeM,
    });
    p._coastalSweSolver = solver;
  }

  if (!ensureCoastalSwePipelines(device, cache, wgpuContext)) {
    cache.coastalSweActive = false;
    cache.coastalSweSurfaceView = null;
    cache.coastalSweHalfExtentM = 0.0;
    return;
  }

  const gridSize = solver.gridSize;
  if (!ensureCoastalSweResources(device, cache, gridSize, wgpuContext)) {
    cache.coastalSweActive = false;
    cache.coastalSweSurfaceView = null;
    cache.coastalSweHalfExtentM = 0.0;
    return;
  }

  if (
    !cache.coastalSweBedTexture ||
    !cache.coastalSweStateTextures ||
    !cache.coastalSweParamsBuffer ||
    !cache.coastalSweParamsScratch ||
    !cache.coastalSweParamsU32 ||
    !cache.coastalSweParamsF32 ||
    !cache.coastalSweInitPipeline ||
    !cache.coastalSweStepPipeline ||
    !cache.coastalSwePackPipeline ||
    !cache.coastalSweInitBindGroup ||
    !cache.coastalSweStepBindGroups ||
    !cache.coastalSwePackBindGroups
  ) {
    return;
  }

  cache._coastalSwePassInFlight = true;
  try {
    const texExtent = {
      width: gridSize,
      height: gridSize,
      depthOrArrayLayers: 1,
    };
    if (cache._coastalSweBedVer !== solver.bathymetryVersion) {
      const bedBuf = solver.getBedFloat32Buffer();
      device.queue.writeTexture(
        { texture: cache.coastalSweBedTexture },
        bedBuf,
        { bytesPerRow: gridSize * 4, rowsPerImage: gridSize },
        texExtent,
      );
      cache._coastalSweBedVer = solver.bathymetryVersion;
    }

    let needsGpuInit = !cache.coastalSweStateInitialized;
    let needsSurfacePack = false;
    if (
      cache._coastalSweResetVer !== solver.resetVersion ||
      solver.uploadedResetVersion !== solver.resetVersion
    ) {
      if (solver.resetVersion > 1) {
        const stateBuf = solver.getStateRgba32Buffer();
        device.queue.writeTexture(
          { texture: cache.coastalSweStateTextures[0] },
          stateBuf,
          { bytesPerRow: gridSize * 16, rowsPerImage: gridSize },
          texExtent,
        );
        cache.coastalSwePingIndex = 0;
        cache.coastalSweStateInitialized = true;
        needsGpuInit = false;
        needsSurfacePack = true;
      } else {
        needsGpuInit = true;
      }
      cache._coastalSweResetVer = solver.resetVersion;
      solver.uploadedResetVersion = solver.resetVersion;
    }

    const frameDt =
      typeof p._coastalSweFrameDt === "number" &&
      Number.isFinite(p._coastalSweFrameDt) &&
      p._coastalSweFrameDt >= 0.0
        ? p._coastalSweFrameDt
        : 1.0 / 60.0;
    const plan = solver.computeStableStepPlan(
      frameDt,
      COASTAL_SWE_MAX_SUBSTEPS,
    );
    packCoastalSweUniforms(
      cache.coastalSweParamsU32,
      cache.coastalSweParamsF32,
      solver,
      plan.substepDt,
      cache._hydroFlowAnchorU ?? 0.0,
      cache._hydroFlowAnchorV ?? 0.0,
    );
    device.queue.writeBuffer(
      cache.coastalSweParamsBuffer,
      0,
      cache.coastalSweParamsScratch,
    );

    const wgCount = Math.ceil(gridSize / COASTAL_SWE_WORKGROUP_XY);
    if (needsGpuInit || plan.substeps > 0 || needsSurfacePack) {
      const frameEncoder = getAvailableFrameCommandEncoder(wgpuContext);
      const encoder =
        frameEncoder ??
        device.createCommandEncoder({ label: "Coastal 2D SWE solver" });
      const passDesc =
        wgpuContext.withComputePassTimestamps?.(
          COASTAL_SWE_PASS_DESCRIPTOR,
          "Coastal 2D SWE solver",
        ) ?? COASTAL_SWE_PASS_DESCRIPTOR;
      const pass = encoder.beginComputePass(passDesc);
      if (needsGpuInit) {
        pass.setPipeline(cache.coastalSweInitPipeline);
        pass.setBindGroup(0, cache.coastalSweInitBindGroup);
        pass.dispatchWorkgroups(wgCount, wgCount, 1);
        cache.coastalSwePingIndex = 0;
        cache.coastalSweStateInitialized = true;
      }
      for (let s = 0; s < plan.substeps; s++) {
        const ping = cache.coastalSwePingIndex ?? 0;
        pass.setPipeline(cache.coastalSweStepPipeline);
        pass.setBindGroup(0, cache.coastalSweStepBindGroups[ping]);
        pass.dispatchWorkgroups(wgCount, wgCount, 1);
        cache.coastalSwePingIndex = (1 - ping) as 0 | 1;
        needsSurfacePack = false;
      }
      if (needsSurfacePack) {
        const activePing = cache.coastalSwePingIndex ?? 0;
        pass.setPipeline(cache.coastalSwePackPipeline);
        pass.setBindGroup(0, cache.coastalSwePackBindGroups[activePing]);
        pass.dispatchWorkgroups(wgCount, wgCount, 1);
      }
      pass.end();
      if (!frameEncoder) {
        device.queue.submit([encoder.finish()]);
      }
    }

    p._coastalSweSwashRunupM =
      solver.maxSwashRunupMeters > 0
        ? solver.maxSwashRunupMeters
        : (p._coastalSweSwashRunupM ?? 0.0);
    p._coastalSweRollerFoam =
      solver.activeRollerFoamMean > 0
        ? solver.activeRollerFoamMean
        : (p._coastalSweRollerFoam ?? 0.0);
    cache.coastalSweActive = true;
    cache.coastalSweSurfaceView = cache.coastalSweSurfaceSampleView ?? null;
    cache.coastalSweHalfExtentM = solver.halfExtentMeters;
  } finally {
    cache._coastalSwePassInFlight = false;
  }
}
