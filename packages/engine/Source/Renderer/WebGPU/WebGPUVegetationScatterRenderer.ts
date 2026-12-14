/// <reference types="@webgpu/types" />
/**
 * WebGPU compute biome vegetation scatter dispatcher and indirect draw manager.
 *
 * Uses cached shader modules (`ShaderSourceId.VEGETATION_SCATTER` and
 * `ShaderSourceId.VEGETATION_RENDER`), reusable storage buffers sized up to
 * `VEGETATION_MAX_INSTANCES` (65,536), and emits `Pass.OPAQUE` indirect draws
 * compatible with `WebGPUGPUCuller` and `WebGPUIndirectDrawManager`.
 *
 * @module Renderer/WebGPU/WebGPUVegetationScatterRenderer
 */

import { Cartesian3, Matrix4 } from "@cesium/core";
import Pass from "../Pass.js";
import VegetationScatterWGSL from "../../Shaders/WebGPU/Compute/VegetationScatter.js";
import VegetationPBRWGSL from "../../Shaders/WebGPU/Model/VegetationPBR.js";
import {
  computeGeodeticEnuFrame,
  encodeRteHighLow,
  VEGETATION_INSTANCE_STRIDE_BYTES,
  VEGETATION_MAX_INSTANCES,
  type VegetationScatterCollection,
} from "../../Scene/VegetationScatterCollection.js";
import {
  makeBindGroupLayout,
  storageBuffer,
  uniformBuffer,
  Stage,
} from "./WebGPUBindGroupLayoutHelpers.js";
import { resolveSceneDepthStencil } from "./WebGPUDepthConfig.js";
import { isDeviceReverseZ } from "./WebGPUDeviceInvalidationBus.js";
import WebGPUDrawCommand from "./WebGPUDrawCommand.js";
import { isWebGPULogDepthActive } from "./WebGPULogDepth.js";
import { isSceneFBMrtMode } from "./WebGPUSceneFBTargetHelpers.js";
import { WebGPUShaderModuleCache } from "./WebGPUShaderModuleCache.js";
import { ShaderDefine, ShaderSourceId } from "./WebGPUShaderDefines.js";

const SCATTER_UNIFORM_FLOATS = 28;
const SCATTER_UNIFORM_BYTES = SCATTER_UNIFORM_FLOATS * 4;
const INDIRECT_BUFFER_BYTES = 20;
const VIEW_UNIFORM_FLOATS = 64; // 256 bytes aligned
const VIEW_UNIFORM_BYTES = VIEW_UNIFORM_FLOATS * 4;

// Crossed octahedral foliage card cluster (position xyz, normal xyz, uv xy)
const FOLIAGE_CARD_VERTICES = new Float32Array([
  -0.5, 0.0, 0.0, 0.0, 1.0, 0.25, 0.0, 0.0, 0.5, 0.0, 0.0, 0.0, 1.0, 0.25, 1.0,
  0.0, 0.5, 0.0, 1.6, 0.0, 1.0, 0.25, 1.0, 1.0, -0.5, 0.0, 1.6, 0.0, 1.0, 0.25,
  0.0, 1.0, 0.0, -0.5, 0.0, 1.0, 0.0, 0.25, 0.0, 0.0, 0.0, 0.5, 0.0, 1.0, 0.0,
  0.25, 1.0, 0.0, 0.0, 0.5, 1.6, 1.0, 0.0, 0.25, 1.0, 1.0, 0.0, -0.5, 1.6, 1.0,
  0.0, 0.25, 0.0, 1.0,
]);
const FOLIAGE_CARD_INDICES = new Uint16Array([
  0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7,
]);

export interface WebGPUVegetationDrawState {
  readonly instanceBuffer: GPUBuffer;
  readonly indirectArgsBuffer: GPUBuffer;
  readonly viewUniformBuffer: GPUBuffer;
  readonly vertexBuffer: GPUBuffer;
  readonly indexBuffer: GPUBuffer;
  readonly indexCount: number;
  readonly renderModule: GPUShaderModule;
  readonly renderBindGroup: GPUBindGroup;
  readonly maxInstances: number;
  readonly castsCsmShadow: boolean;
}

interface CollectionGpuState {
  device: GPUDevice;
  instanceBuffer: GPUBuffer;
  indirectBuffer: GPUBuffer;
  uniformBuffer: GPUBuffer;
  viewUniformBuffer: GPUBuffer;
  vertexBuffer: GPUBuffer;
  indexBuffer: GPUBuffer;
  indexCount: number;
  computeModule: GPUShaderModule;
  renderModule: GPUShaderModule;
  renderModuleKey: string;
  computePipeline: GPUComputePipeline;
  computeBindGroup: GPUBindGroup;
  renderBindGroupLayout: GPUBindGroupLayout;
  renderPipelineLayout: GPUPipelineLayout;
  renderBindGroup: GPUBindGroup;
  renderPipelines: Map<string, GPURenderPipeline>;
  maxInstances: number;
  dirtyVersion: number;
  uploadedRevision: number;
}

/** Coordinates GPU compute scatter and indirect draw buffer lifecycle. */
export class WebGPUVegetationScatterRenderer {
  private readonly _moduleCache = new Map<GPUDevice, WebGPUShaderModuleCache>();
  private readonly _collections = new Map<object, CollectionGpuState>();
  private readonly _scatterUniformF32 = new Float32Array(
    SCATTER_UNIFORM_FLOATS,
  );
  private readonly _scatterUniformU32 = new Uint32Array(
    this._scatterUniformF32.buffer,
  );
  private readonly _viewUniformF32 = new Float32Array(VIEW_UNIFORM_FLOATS);
  private readonly _scratchVp = new Matrix4();
  private readonly _scratchViewRot = new Matrix4();

  private _getModuleCache(device: GPUDevice): WebGPUShaderModuleCache {
    let cache = this._moduleCache.get(device);
    if (!cache) {
      cache = new WebGPUShaderModuleCache(device);
      this._moduleCache.set(device, cache);
    }
    return cache;
  }

  private _ensureCollectionState(
    device: GPUDevice,
    collection: VegetationScatterCollection,
  ): CollectionGpuState {
    const existing = this._collections.get(collection);
    const maxInstances = Math.min(
      VEGETATION_MAX_INSTANCES,
      Math.max(1, collection.options.maxInstances ?? VEGETATION_MAX_INSTANCES),
    );
    if (
      existing &&
      existing.device === device &&
      existing.maxInstances === maxInstances
    ) {
      return existing;
    }
    if (existing) {
      this._destroyCollectionState(existing);
    }

    const cache = this._getModuleCache(device);
    const computeModule = cache.getOrCreate(
      ShaderSourceId.VEGETATION_SCATTER,
      VegetationScatterWGSL,
      0,
      "VegetationScatter compute",
    );
    const renderModule = cache.getOrCreate(
      ShaderSourceId.VEGETATION_RENDER,
      VegetationPBRWGSL,
      0,
      "VegetationPBR render",
    );

    const GPUBufUsage = globalThis.GPUBufferUsage ?? {
      STORAGE: 0x0080,
      INDIRECT: 0x0100,
      UNIFORM: 0x0040,
      COPY_DST: 0x0008,
      VERTEX: 0x0020,
      INDEX: 0x0010,
    };

    const instanceBuffer = device.createBuffer({
      label: "VegetationScatter instances",
      size: maxInstances * VEGETATION_INSTANCE_STRIDE_BYTES,
      usage: GPUBufUsage.STORAGE | GPUBufUsage.COPY_DST,
    });
    const indirectBuffer = device.createBuffer({
      label: "VegetationScatter indirect args",
      size: INDIRECT_BUFFER_BYTES,
      usage: GPUBufUsage.STORAGE | GPUBufUsage.INDIRECT | GPUBufUsage.COPY_DST,
    });
    const paramUniformBuffer = device.createBuffer({
      label: "VegetationScatter params",
      size: SCATTER_UNIFORM_BYTES,
      usage: GPUBufUsage.UNIFORM | GPUBufUsage.COPY_DST,
    });
    const viewUniformBuffer = device.createBuffer({
      label: "VegetationPBR view UB",
      size: VIEW_UNIFORM_BYTES,
      usage: GPUBufUsage.UNIFORM | GPUBufUsage.COPY_DST,
    });
    const vertexBuffer = device.createBuffer({
      label: "VegetationPBR mesh VB",
      size: FOLIAGE_CARD_VERTICES.byteLength,
      usage: GPUBufUsage.VERTEX | GPUBufUsage.COPY_DST,
    });
    device.queue.writeBuffer(vertexBuffer, 0, FOLIAGE_CARD_VERTICES);
    const indexBuffer = device.createBuffer({
      label: "VegetationPBR mesh IB",
      size: FOLIAGE_CARD_INDICES.byteLength,
      usage: GPUBufUsage.INDEX | GPUBufUsage.COPY_DST,
    });
    device.queue.writeBuffer(indexBuffer, 0, FOLIAGE_CARD_INDICES);

    const bgl = makeBindGroupLayout(device, "VegetationScatter BGL", [
      uniformBuffer(0, Stage.COMPUTE),
      storageBuffer(1, Stage.COMPUTE, { readOnly: false }),
      storageBuffer(2, Stage.COMPUTE, { readOnly: false }),
    ]);
    const pipelineLayout = device.createPipelineLayout({
      label: "VegetationScatter PL",
      bindGroupLayouts: [bgl],
    });
    const computePipeline = device.createComputePipeline({
      label: "VegetationScatter Pipeline",
      layout: pipelineLayout,
      compute: { module: computeModule, entryPoint: "main" },
    });
    const computeBindGroup = device.createBindGroup({
      label: "VegetationScatter BG",
      layout: bgl,
      entries: [
        { binding: 0, resource: { buffer: paramUniformBuffer } },
        { binding: 1, resource: { buffer: instanceBuffer } },
        { binding: 2, resource: { buffer: indirectBuffer } },
      ],
    });

    const renderBindGroupLayout = makeBindGroupLayout(
      device,
      "VegetationPBR Render BGL",
      [
        uniformBuffer(0, Stage.VERTEX | Stage.FRAGMENT),
        storageBuffer(1, Stage.VERTEX, { readOnly: true }),
      ],
    );
    const renderPipelineLayout = device.createPipelineLayout({
      label: "VegetationPBR Render PL",
      bindGroupLayouts: [renderBindGroupLayout],
    });
    const renderBindGroup = device.createBindGroup({
      label: "VegetationPBR Render BG",
      layout: renderBindGroupLayout,
      entries: [
        { binding: 0, resource: { buffer: viewUniformBuffer } },
        { binding: 1, resource: { buffer: instanceBuffer } },
      ],
    });

    const state: CollectionGpuState = {
      device,
      instanceBuffer,
      indirectBuffer,
      uniformBuffer: paramUniformBuffer,
      viewUniformBuffer,
      vertexBuffer,
      indexBuffer,
      indexCount: FOLIAGE_CARD_INDICES.length,
      computeModule,
      renderModule,
      renderModuleKey: "0",
      computePipeline,
      computeBindGroup,
      renderBindGroupLayout,
      renderPipelineLayout,
      renderBindGroup,
      renderPipelines: new Map(),
      maxInstances,
      dirtyVersion: 0,
      uploadedRevision: -1,
    };
    this._collections.set(collection, state);
    return state;
  }

  private _destroyCollectionState(state: CollectionGpuState): void {
    state.instanceBuffer.destroy?.();
    state.indirectBuffer.destroy?.();
    state.uniformBuffer.destroy?.();
    state.viewUniformBuffer.destroy?.();
    state.vertexBuffer.destroy?.();
    state.indexBuffer.destroy?.();
    state.renderPipelines.clear();
  }

  private _getOrCreateRenderPipeline(
    device: GPUDevice,
    state: CollectionGpuState,
    colorFormat: GPUTextureFormat,
    depthFormat: GPUTextureFormat,
    sampleCount: number,
    logDepthActive: boolean,
    mrtActive: boolean,
  ): GPURenderPipeline {
    const reverseZ = isDeviceReverseZ(device);
    const key = `${colorFormat}|${depthFormat}|${sampleCount}|${logDepthActive}|${mrtActive}|${reverseZ}`;
    const existing = state.renderPipelines.get(key);
    if (existing) {
      return existing;
    }
    const defines = logDepthActive ? ShaderDefine.LOG_DEPTH : 0;
    const renderModule = this._getModuleCache(device).getOrCreate(
      ShaderSourceId.VEGETATION_RENDER,
      VegetationPBRWGSL,
      defines,
      `VegetationPBR render (logDepth=${logDepthActive})`,
    );
    const targets: GPUColorTargetState[] = mrtActive
      ? [{ format: colorFormat }, { format: "rgba16float" }]
      : [{ format: colorFormat }];
    const pipeline = device.createRenderPipeline({
      label: `VegetationPBR ${key}`,
      layout: state.renderPipelineLayout,
      vertex: {
        module: renderModule,
        entryPoint: "vertexMain",
        constants: { OVR_REVERSE_Z: reverseZ ? 1 : 0 },
        buffers: [
          {
            arrayStride: 32,
            attributes: [
              { shaderLocation: 0, offset: 0, format: "float32x3" },
              { shaderLocation: 1, offset: 12, format: "float32x3" },
              { shaderLocation: 2, offset: 24, format: "float32x2" },
            ],
          },
        ],
      },
      fragment: {
        module: renderModule,
        entryPoint: mrtActive ? "fragmentMainMrt" : "fragmentMain",
        targets,
      },
      primitive: { topology: "triangle-list", cullMode: "none" },
      depthStencil: {
        format: depthFormat,
        depthWriteEnabled: true,
        depthCompare: reverseZ ? "greater-equal" : "less-equal",
      },
      multisample: sampleCount > 1 ? { count: sampleCount } : undefined,
    });
    state.renderPipelines.set(key, pipeline);
    return pipeline;
  }

  /**
   * Dispatches compute scatter into GPU indirect storage buffers, updates
   * view uniforms, and submits a `Pass.OPAQUE` indirect draw command.
   */
  update(
    device: GPUDevice,
    collection: VegetationScatterCollection,
    context?: Record<string, unknown>,
    frameState?: Record<string, unknown> & {
      commandList?: unknown[];
      highDynamicRange?: boolean;
      useLogDepth?: boolean;
      camera?: {
        positionWC?: { x: number; y: number; z: number };
        frustum?: { near?: number; far?: number };
      };
    },
  ): WebGPUVegetationDrawState | null {
    if (!collection.show) {
      return null;
    }
    const opts = collection.options;
    if (opts.globalStreaming === true && !collection.streamingStats.active) {
      return null;
    }
    const state = this._ensureCollectionState(device, collection);
    const west = opts.west ?? -2.138;
    const south = opts.south ?? 0.659;
    const east = opts.east ?? -2.137;
    const north = opts.north ?? 0.66;
    const midLon = 0.5 * (west + east);
    const midLat = 0.5 * (south + north);
    const midEcef = Cartesian3.fromRadians(
      midLon,
      midLat,
      opts.globalStreaming === true
        ? collection.streamingStats.meanElevationMeters
        : 0.0,
    );
    const rte = encodeRteHighLow(midEcef.x, midEcef.y, midEcef.z);
    const enu = computeGeodeticEnuFrame(midEcef.x, midEcef.y, midEcef.z);

    const cols = Math.max(1, Math.floor(opts.gridCols ?? 32));
    const rows = Math.max(1, Math.floor(opts.gridRows ?? 32));
    const dLonM = Math.max(
      1.0,
      Math.abs(east - west) * 6378137.0 * Math.max(0.1, Math.cos(midLat)),
    );
    const dLatM = Math.max(1.0, Math.abs(north - south) * 6378137.0);

    const cpuSynced =
      opts.globalStreaming === true ? collection._cpuSyncedBuffer : null;
    if (cpuSynced) {
      if (state.uploadedRevision !== collection._contentRevision) {
        const uploadCount = Math.min(
          cpuSynced.instanceCount,
          state.maxInstances,
        );
        if (uploadCount > 0) {
          device.queue.writeBuffer(
            state.instanceBuffer,
            0,
            cpuSynced.buffer,
            0,
            uploadCount * VEGETATION_INSTANCE_STRIDE_BYTES,
          );
        }
        device.queue.writeBuffer(
          state.indirectBuffer,
          0,
          new Uint32Array([state.indexCount, uploadCount, 0, 0, 0]),
        );
        state.uploadedRevision = collection._contentRevision;
      }
      state.dirtyVersion += 1;
    } else {
      let minH = 4.0;
      let maxH = 14.0;
      if (opts.species && opts.species.length > 0) {
        let lo = Infinity;
        let hi = -Infinity;
        for (let i = 0; i < opts.species.length; i++) {
          const sp = opts.species[i];
          const sMin = sp.minHeightMeters ?? 4.0;
          const sMax = sp.maxHeightMeters ?? 14.0;
          if (sMin < lo) {
            lo = sMin;
          }
          if (sMax > hi) {
            hi = sMax;
          }
        }
        if (Number.isFinite(lo)) {
          minH = lo;
        }
        if (Number.isFinite(hi)) {
          maxH = hi;
        }
      }
      const minScale = minH / 10.0;
      const scaleSpan = Math.max(0.05, (maxH - minH) / 10.0);

      const f = this._scatterUniformF32;
      const u = this._scatterUniformU32;
      f.fill(0);
      f.set([rte.high[0], rte.high[1], rte.high[2], minScale], 0);
      f.set([rte.low[0], rte.low[1], rte.low[2], scaleSpan], 4);
      f.set([enu.east[0], enu.east[1], enu.east[2], 0], 8);
      f.set([enu.north[0], enu.north[1], enu.north[2], 0], 12);
      f.set([enu.up[0], enu.up[1], enu.up[2], 0], 16);
      u[20] = cols >>> 0;
      u[21] = rows >>> 0;
      u[22] = (opts.seed ?? 1337) >>> 0;
      u[23] = state.maxInstances >>> 0;
      f[24] = dLonM;
      f[25] = dLatM;
      f[26] = 1.0;
      f[27] = Math.max(1, opts.species?.length ?? 1);

      device.queue.writeBuffer(
        state.uniformBuffer,
        0,
        f as Float32Array<ArrayBuffer>,
      );
      const zeroIndirect = new Uint32Array([state.indexCount, 0, 0, 0, 0]);
      device.queue.writeBuffer(state.indirectBuffer, 0, zeroIndirect);

      const enc = device.createCommandEncoder({
        label: "VegetationScatter encoder",
      });
      const pass = enc.beginComputePass({ label: "VegetationScatter pass" });
      pass.setPipeline(state.computePipeline);
      pass.setBindGroup(0, state.computeBindGroup);
      pass.dispatchWorkgroups(Math.ceil((cols * rows) / 64), 1, 1);
      pass.end();
      device.queue.submit([enc.finish()]);
      state.dirtyVersion += 1;
    }

    const us = (
      context as { uniformState?: Record<string, unknown> } | undefined
    )?.uniformState as
      | {
          view?: Matrix4;
          projection?: Matrix4;
          sunDirectionWC?: { x: number; y: number; z: number };
          frustum2DWidth?: number;
        }
      | undefined;
    const camPos = frameState?.camera?.positionWC ?? midEcef;
    const camRte = encodeRteHighLow(camPos.x, camPos.y, camPos.z);
    const vf = this._viewUniformF32;
    vf.fill(0);
    if (us?.view && us?.projection) {
      Matrix4.clone(us.view, this._scratchViewRot);
      this._scratchViewRot[12] = 0.0;
      this._scratchViewRot[13] = 0.0;
      this._scratchViewRot[14] = 0.0;
      this._scratchViewRot[15] = 1.0;
      Matrix4.multiply(us.projection, this._scratchViewRot, this._scratchVp);
      Matrix4.pack(this._scratchVp, vf, 0);
    } else {
      vf[0] = 1;
      vf[5] = 1;
      vf[10] = 1;
      vf[15] = 1;
    }
    vf.set([camRte.high[0], camRte.high[1], camRte.high[2], 0], 16);
    vf.set([camRte.low[0], camRte.low[1], camRte.low[2], 0], 20);
    vf.set([enu.east[0], enu.east[1], enu.east[2], 0], 24);
    vf.set([enu.north[0], enu.north[1], enu.north[2], 0], 28);
    vf.set([enu.up[0], enu.up[1], enu.up[2], 0], 32);
    const sunDir = us?.sunDirectionWC ?? { x: 0.4, y: 0.6, z: 0.7 };
    vf.set([sunDir.x, sunDir.y, sunDir.z, 0], 36);
    vf.set(
      [
        opts.windX ?? 2.0,
        opts.windY ?? 0.5,
        state.dirtyVersion * 0.016,
        opts.bendScale ?? 0.08,
      ],
      40,
    );
    const fadeEnd =
      opts.globalStreaming === true
        ? Math.max(2200.0, (opts.activeSpanMeters ?? 950.0) * 2.2)
        : 2200.0;
    vf.set([650.0, fadeEnd, 0.35, 0.2], 44);
    const nearPlane = Math.max(0.1, frameState?.camera?.frustum?.near ?? 1.0);
    const farPlane = Math.max(
      nearPlane + 1.0,
      frameState?.camera?.frustum?.far ?? 1e8,
    );
    vf.set(
      [
        nearPlane,
        1.0 / Math.log2(Math.max(2.0, farPlane - nearPlane + 1.0)),
        0.0,
        0.0,
      ],
      48,
    );
    vf.set([frameState?.highDynamicRange === true ? 1.0 : 0.0, 0, 0, 0], 52);
    device.queue.writeBuffer(
      state.viewUniformBuffer,
      0,
      vf as Float32Array<ArrayBuffer>,
    );

    if (context && Array.isArray(frameState?.commandList)) {
      const ctxAny = context as {
        scenePipelineFormat?: GPUTextureFormat;
        presentationFormat?: GPUTextureFormat;
        _msaaSamples?: number;
        depthFormat?: GPUTextureFormat;
        _logDepthWriteEnabled?: boolean;
      };
      const colorFormat: GPUTextureFormat =
        ctxAny.scenePipelineFormat ?? ctxAny.presentationFormat ?? "bgra8unorm";
      const depthFormat =
        resolveSceneDepthStencil(device, {
          format: ctxAny.depthFormat ?? "depth24plus-stencil8",
        })?.format ?? "depth24plus-stencil8";
      const sampleCount = ctxAny._msaaSamples ?? 1;
      const logDepthActive = isWebGPULogDepthActive(ctxAny, frameState);
      const mrtActive = isSceneFBMrtMode();
      const pipeline = this._getOrCreateRenderPipeline(
        device,
        state,
        colorFormat,
        depthFormat,
        sampleCount,
        logDepthActive,
        mrtActive,
      );
      const cmd = new WebGPUDrawCommand({
        pipeline,
        bindGroups: [state.renderBindGroup],
        vertexBuffers: [state.vertexBuffer],
        indexBuffer: state.indexBuffer,
        indexFormat: "uint16",
        drawIndirectBuffer: state.indirectBuffer,
        drawIndirectOffset: 0,
        pass: Pass.OPAQUE,
        owner: collection as unknown as WebGPUDrawCommand["owner"],
      });
      frameState.commandList.push(cmd);
    }

    const allGrass =
      (opts.species?.length ?? 0) > 0 &&
      opts.species!.every((sp) => sp.isGrassCard === true);

    return {
      instanceBuffer: state.instanceBuffer,
      indirectArgsBuffer: state.indirectBuffer,
      viewUniformBuffer: state.viewUniformBuffer,
      vertexBuffer: state.vertexBuffer,
      indexBuffer: state.indexBuffer,
      indexCount: state.indexCount,
      renderModule: state.renderModule,
      renderBindGroup: state.renderBindGroup,
      maxInstances: state.maxInstances,
      castsCsmShadow: !allGrass,
    };
  }

  destroy(): void {
    for (const state of this._collections.values()) {
      this._destroyCollectionState(state);
    }
    this._collections.clear();
  }
}

const _contextRenderers = new WeakMap<
  object,
  WebGPUVegetationScatterRenderer
>();

export function updateWebGPUVegetationScatter(
  context: { _device?: GPUDevice },
  collection: VegetationScatterCollection,
  frameState?: Record<string, unknown>,
): WebGPUVegetationDrawState | null {
  if (!context._device || !collection.show) {
    return null;
  }
  let renderer = _contextRenderers.get(context);
  if (!renderer) {
    renderer = new WebGPUVegetationScatterRenderer();
    _contextRenderers.set(context, renderer);
  }
  return renderer.update(context._device, collection, context, frameState);
}

/**
 * Encodes an opaque foliage scatter draw onto an active render pass encoder.
 */
export function renderWebGPUVegetationScatter(
  passEncoder: GPURenderPassEncoder,
  pipeline: GPURenderPipeline,
  drawState: WebGPUVegetationDrawState,
): void {
  passEncoder.setPipeline(pipeline);
  passEncoder.setBindGroup(0, drawState.renderBindGroup);
  passEncoder.setVertexBuffer(0, drawState.vertexBuffer);
  passEncoder.setIndexBuffer(drawState.indexBuffer, "uint16");
  passEncoder.drawIndexedIndirect(drawState.indirectArgsBuffer, 0);
}

export function destroyWebGPUVegetationResources(context: object): void {
  const renderer = _contextRenderers.get(context);
  if (renderer) {
    renderer.destroy();
    _contextRenderers.delete(context);
  }
}
