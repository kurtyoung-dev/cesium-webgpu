/// <reference types="@webgpu/types" />
/**
 * GPU `ParticleSystem` compute simulator (`ParticleSimulate.wgsl`).
 *
 * Advances camera-relative RTE particle positions, applies drag/wind/gravity,
 * interpolates start/end color and scale over normalized lifetime, and compacts
 * surviving particle indices directly into `aliveIndicesBuffer` + indexed
 * indirect draw arguments (`[6, aliveCount, 0, 0, 0]`) with zero CPU readback.
 * Uses `subgroupExclusiveAdd` coalesced atomic reservation when `subgroups` is
 * enabled on the device.
 *
 * @private
 * @module WebGPUParticleComputeDispatcher
 */

import ParticleSimulateSource from "../../Shaders/WebGPU/Compute/ParticleSimulate.js";
import type { WebGPUComputePipelineCache } from "./WebGPUComputePipelineCache.js";
import {
  makeBindGroupLayout,
  storageBuffer,
  uniformBuffer,
  Stage,
} from "./WebGPUBindGroupLayoutHelpers.js";

const PARTICLE_STRIDE_BYTES = 64; // 16 floats per GPUParticle
const SIM_PARAMS_BYTES = 192; // 12 vec4s = 48 floats

export interface ParticleComputeStepParams {
  emitterOriginRTE?: { x: number; y: number; z: number };
  cameraDelta?: { x: number; y: number; z: number };
  deltaTime: number;
  dragCoefficient?: number;
  gravityAccel?: { x: number; y: number; z: number };
  windVelocity?: { x: number; y: number; z: number };
  emitCount: number;
  startColor?: { red: number; green: number; blue: number; alpha: number };
  endColor?: { red: number; green: number; blue: number; alpha: number };
  minLife?: number;
  maxLife?: number;
  minSpeed?: number;
  maxSpeed?: number;
  startScale?: number;
  endScale?: number;
  emitterRadius?: number;
  randomSeed?: number;
  emitterType?: number;
  emitterBasis?: ArrayLike<number>;
  emitterDimensions?: { x: number; y: number; z: number };
}

export interface ParticleComputeBuffers {
  particleBuffer: GPUBuffer;
  aliveIndicesBuffer: GPUBuffer;
  indirectDrawArgsBuffer: GPUBuffer;
  maxParticles: number;
}

function prepareParticleShader(
  wgsl: string,
  enableSubgroups: boolean,
): { code: string; hasSubgroupEntry: boolean } {
  const blockRegex =
    /(?:\/\/>>)?\/\/ __SUBGROUP_BLOCK_START__[\s\S]*?(?:\/\/>>)?\/\/ __SUBGROUP_BLOCK_END__/;
  const hasBlock = blockRegex.test(wgsl);
  if (enableSubgroups && hasBlock) {
    return { code: `enable subgroups;\n${wgsl}`, hasSubgroupEntry: true };
  }
  return {
    code: wgsl.replace(blockRegex, "// subgroup entry stripped"),
    hasSubgroupEntry: false,
  };
}

interface SharedParticleComputeResources {
  bgl: GPUBindGroupLayout;
  resetPipeline: GPUComputePipeline;
  simPipeline: GPUComputePipeline;
  hasSubgroupSim: boolean;
}

const _particleComputeDeviceCache = new WeakMap<
  GPUDevice,
  Map<string, SharedParticleComputeResources>
>();

export class WebGPUParticleComputeDispatcher {
  private _device: GPUDevice;
  private _computeCache: WebGPUComputePipelineCache | null;
  private _useSubgroups: boolean;
  private _hasSubgroupSim = false;
  private _initialized = false;
  private _isDestroyed = false;

  private _bgl: GPUBindGroupLayout | null = null;
  private _resetPipeline: GPUComputePipeline | null = null;
  private _simPipeline: GPUComputePipeline | null = null;

  private _maxParticles = 0;
  private _paramsBuffer: GPUBuffer | null = null;
  private _particleBuffer: GPUBuffer | null = null;
  private _aliveIndicesBuffer: GPUBuffer | null = null;
  private _indirectArgsBuffer: GPUBuffer | null = null;
  private _bindGroup: GPUBindGroup | null = null;

  private _paramsBuf = new ArrayBuffer(SIM_PARAMS_BYTES);
  private _paramsF32: Float32Array;
  private _paramsU32: Uint32Array;
  private _stepsDispatched = 0;

  constructor(
    device: GPUDevice,
    options: { computePipelineCache?: WebGPUComputePipelineCache | null } = {},
  ) {
    this._device = device;
    this._computeCache = options.computePipelineCache ?? null;
    this._useSubgroups = Boolean(
      device.features?.has?.("subgroups" as GPUFeatureName),
    );
    this._paramsF32 = new Float32Array(this._paramsBuf);
    this._paramsU32 = new Uint32Array(this._paramsBuf);
  }

  get device(): GPUDevice {
    return this._device;
  }

  initialize(shaderSource: string = ParticleSimulateSource): void {
    if (this._initialized || this._isDestroyed) {
      return;
    }
    let deviceMap = _particleComputeDeviceCache.get(this._device);
    if (!deviceMap) {
      deviceMap = new Map();
      _particleComputeDeviceCache.set(this._device, deviceMap);
    }
    const cacheKey = `${this._useSubgroups ? 1 : 0}:${shaderSource}`;
    let shared = deviceMap.get(cacheKey);
    if (!shared) {
      const prepared = prepareParticleShader(shaderSource, this._useSubgroups);
      const module = this._device.createShaderModule({
        label: "ParticleSimulate_Shader",
        code: prepared.code,
      });

      const bgl = makeBindGroupLayout(this._device, "ParticleSimulate_BGL", [
        uniformBuffer(0, Stage.COMPUTE),
        storageBuffer(1, Stage.COMPUTE),
        storageBuffer(2, Stage.COMPUTE),
        storageBuffer(3, Stage.COMPUTE),
      ]);
      const layout = this._device.createPipelineLayout({
        label: "ParticleSimulate_Layout",
        bindGroupLayouts: [bgl],
      });

      const simEntry = prepared.hasSubgroupEntry
        ? "simulateAndCompactParticlesSubgroup"
        : "simulateAndCompactParticles";

      const createPipe = (entryPoint: string): GPUComputePipeline => {
        if (this._computeCache) {
          return this._computeCache.getOrCreateSync({
            name: `ParticleSimulate_${entryPoint}`,
            layout,
            compute: { module, entryPoint },
          });
        }
        return this._device.createComputePipeline({
          label: `ParticleSimulate_${entryPoint}`,
          layout,
          compute: { module, entryPoint },
        });
      };

      shared = {
        bgl,
        resetPipeline: createPipe("resetParticleIndirectArgs"),
        simPipeline: createPipe(simEntry),
        hasSubgroupSim: prepared.hasSubgroupEntry,
      };
      deviceMap.set(cacheKey, shared);
    }

    this._bgl = shared.bgl;
    this._resetPipeline = shared.resetPipeline;
    this._simPipeline = shared.simPipeline;
    this._hasSubgroupSim = shared.hasSubgroupSim;
    this._paramsBuffer = this._device.createBuffer({
      label: "ParticleSimulate_Params",
      size: SIM_PARAMS_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });

    this._initialized = true;
  }

  ensureCapacity(maxParticles: number): void {
    if (!this._initialized) {
      this.initialize();
    }
    if (maxParticles <= this._maxParticles && this._particleBuffer) {
      return;
    }
    const cap = Math.max(64, maxParticles);
    this._destroyParticleBuffers();
    this._maxParticles = cap;

    this._particleBuffer = this._device.createBuffer({
      label: "ParticleSimulate_Particles",
      size: cap * PARTICLE_STRIDE_BYTES,
      usage:
        GPUBufferUsage.STORAGE |
        GPUBufferUsage.VERTEX |
        GPUBufferUsage.COPY_SRC |
        GPUBufferUsage.COPY_DST,
    });
    this._aliveIndicesBuffer = this._device.createBuffer({
      label: "ParticleSimulate_AliveIndices",
      size: cap * 4,
      usage:
        GPUBufferUsage.STORAGE |
        GPUBufferUsage.COPY_SRC |
        GPUBufferUsage.COPY_DST,
    });
    this._indirectArgsBuffer = this._device.createBuffer({
      label: "ParticleSimulate_IndirectArgs",
      size: 24, // 5 indexed indirect u32s + 1 emitted counter u32
      usage:
        GPUBufferUsage.INDIRECT |
        GPUBufferUsage.STORAGE |
        GPUBufferUsage.COPY_SRC |
        GPUBufferUsage.COPY_DST,
    });

    this._bindGroup = this._device.createBindGroup({
      label: "ParticleSimulate_BG",
      layout: this._bgl!,
      entries: [
        { binding: 0, resource: { buffer: this._paramsBuffer! } },
        { binding: 1, resource: { buffer: this._particleBuffer } },
        { binding: 2, resource: { buffer: this._aliveIndicesBuffer } },
        { binding: 3, resource: { buffer: this._indirectArgsBuffer } },
      ],
    });
  }

  dispatchStep(
    encoder: GPUCommandEncoder,
    maxParticles: number,
    step: ParticleComputeStepParams,
  ): ParticleComputeBuffers | null {
    if (!this._initialized) {
      this.initialize();
    }
    if (this._isDestroyed || maxParticles <= 0) {
      return null;
    }
    this.ensureCapacity(maxParticles);

    const f = this._paramsF32;
    const u = this._paramsU32;
    const origin = step.emitterOriginRTE;
    f[0] = origin?.x ?? 0;
    f[1] = origin?.y ?? 0;
    f[2] = origin?.z ?? 0;
    f[3] = Math.max(0, step.deltaTime);

    const camDelta = step.cameraDelta;
    f[4] = camDelta?.x ?? 0;
    f[5] = camDelta?.y ?? 0;
    f[6] = camDelta?.z ?? 0;
    f[7] = step.dragCoefficient ?? 0.0;

    const grav = step.gravityAccel;
    f[8] = grav?.x ?? 0;
    f[9] = grav?.y ?? 0;
    f[10] = grav?.z ?? 0;
    u[11] = Math.max(0, Math.floor(step.emitCount)) >>> 0;

    const wind = step.windVelocity;
    f[12] = wind?.x ?? 0;
    f[13] = wind?.y ?? 0;
    f[14] = wind?.z ?? 0;
    u[15] = this._maxParticles >>> 0;

    const sc = step.startColor;
    f[16] = sc?.red ?? 1;
    f[17] = sc?.green ?? 1;
    f[18] = sc?.blue ?? 1;
    f[19] = sc?.alpha ?? 1;

    const ec = step.endColor;
    f[20] = ec?.red ?? 1;
    f[21] = ec?.green ?? 1;
    f[22] = ec?.blue ?? 1;
    f[23] = ec?.alpha ?? 0;

    f[24] = step.minLife ?? 1.0;
    f[25] = step.maxLife ?? 3.0;
    f[26] = step.minSpeed ?? 1.0;
    f[27] = step.maxSpeed ?? 5.0;

    f[28] = step.startScale ?? 1.0;
    f[29] = step.endScale ?? 0.5;
    f[30] = step.emitterRadius ?? 1.0;
    f[31] = step.randomSeed ?? 0.125;

    const basis = step.emitterBasis;
    f[32] = basis ? basis[0] : 1.0;
    f[33] = basis ? basis[1] : 0.0;
    f[34] = basis ? basis[2] : 0.0;
    f[35] = step.emitterType ?? 0;

    f[36] = basis ? basis[3] : 0.0;
    f[37] = basis ? basis[4] : 1.0;
    f[38] = basis ? basis[5] : 0.0;
    f[39] = 0.0;

    f[40] = basis ? basis[6] : 0.0;
    f[41] = basis ? basis[7] : 0.0;
    f[42] = basis ? basis[8] : 1.0;
    f[43] = 0.0;

    const dims = step.emitterDimensions;
    const fallbackR = step.emitterRadius ?? 1.0;
    f[44] = dims?.x ?? fallbackR;
    f[45] = dims?.y ?? fallbackR;
    f[46] = dims?.z ?? fallbackR;
    f[47] = 0.0;

    this._device.queue.writeBuffer(this._paramsBuffer!, 0, this._paramsBuf);

    const workgroups = Math.ceil(this._maxParticles / 256);
    const pass = encoder.beginComputePass({ label: "ParticleSimulate_Pass" });
    pass.setPipeline(this._resetPipeline!);
    pass.setBindGroup(0, this._bindGroup!);
    pass.dispatchWorkgroups(1, 1, 1);

    pass.setPipeline(this._simPipeline!);
    pass.setBindGroup(0, this._bindGroup!);
    pass.dispatchWorkgroups(workgroups, 1, 1);
    pass.end();

    this._stepsDispatched++;
    return {
      particleBuffer: this._particleBuffer!,
      aliveIndicesBuffer: this._aliveIndicesBuffer!,
      indirectDrawArgsBuffer: this._indirectArgsBuffer!,
      maxParticles: this._maxParticles,
    };
  }

  getStatistics(): {
    initialized: boolean;
    useSubgroups: boolean;
    maxParticles: number;
    stepsDispatched: number;
  } {
    return {
      initialized: this._initialized,
      useSubgroups: this._hasSubgroupSim,
      maxParticles: this._maxParticles,
      stepsDispatched: this._stepsDispatched,
    };
  }

  private _destroyParticleBuffers(): void {
    this._particleBuffer?.destroy();
    this._aliveIndicesBuffer?.destroy();
    this._indirectArgsBuffer?.destroy();
    this._particleBuffer = null;
    this._aliveIndicesBuffer = null;
    this._indirectArgsBuffer = null;
    this._bindGroup = null;
  }

  destroy(): void {
    if (this._isDestroyed) {
      return;
    }
    this._destroyParticleBuffers();
    this._paramsBuffer?.destroy();
    this._paramsBuffer = null;
    this._initialized = false;
    this._isDestroyed = true;
  }
}

export default WebGPUParticleComputeDispatcher;
