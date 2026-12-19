/**
 * Froxel-grid participating media renderer (`CELESTIAL_ATMOSPHERE_DESIGN.md`
 * §4.8). Types, bind-group caches, and async warmup live in
 * `WebGPUVolumetricFogBindGroups.ts`, and uniform packing / compute dispatch
 * live in `WebGPUVolumetricFogUniforms.ts` so every module stays < 1,000 lines.
 *
 * @module WebGPUVolumetricFogRenderer
 */

/// <reference types="@webgpu/types" />

import {
  isDeviceReverseZ,
  shouldRebuildForDevice,
} from "./WebGPUDeviceInvalidationBus.js";
import { isWebGPULogDepthActive } from "./WebGPULogDepth.js";
import type { CloudFogLayer } from "./WebGPUCloudCacheTypes.js";
import {
  GROUND_FOG_BAND_HEIGHT,
  GROUND_FOG_PEAK_EXTINCTION,
} from "./WebGPUGroundFogBand.js";
import type { WebGPURenderPipelineCache } from "./WebGPURenderPipelineCache.js";
import type { WebGPUComputePipelineCache } from "./WebGPUComputePipelineCache.js";
import { buildVolumetricFogResources } from "./WebGPUVolumetricFogResources.js";
import { resolveSceneDepthStencil } from "./WebGPUDepthConfig.js";
import {
  COMPOSITE_UNIFORMS_BYTES,
  COMPOSITE_UNIFORMS_FLOATS,
  FOG_TEMPORAL_BLEND_ALPHA,
  FOG_TEMPORAL_UNIFORMS_BYTES,
  FOG_TEMPORAL_UNIFORMS_FLOATS,
  QUALITY_RESOLUTIONS,
  VOLUMETRIC_FOG_PARAMS_BYTES,
  VOLUMETRIC_FOG_PARAMS_FLOATS,
  clearFogCompositeBindGroupCache,
  clearFogTemporalResolveBindGroupCache,
  getOrCreateFogCompositeBindGroup,
  getOrCreateFogTemporalResolveBindGroup,
  getVolumetricFogShaderModuleCache,
  type FogCompositeBindGroupEntry,
  type FogTemporalResolveBindGroupEntry,
  type GroundFogDiagnostics,
  type QualityKey,
  type VolumetricFogResources,
} from "./WebGPUVolumetricFogBindGroups.js";
import {
  packAndDispatchVolumetricFogUpdate,
  resolveVolumetricFogSleepState,
  type VolumetricFogUpdateState,
} from "./WebGPUVolumetricFogUniforms.js";

export {
  COMPOSITE_UNIFORMS_BYTES,
  COMPOSITE_UNIFORMS_FLOATS,
  FOG_TEMPORAL_BLEND_ALPHA,
  FOG_TEMPORAL_UNIFORMS_BYTES,
  FOG_TEMPORAL_UNIFORMS_FLOATS,
  QUALITY_RESOLUTIONS,
  VOLUMETRIC_FOG_PARAMS_BYTES,
  VOLUMETRIC_FOG_PARAMS_FLOATS,
  clearFogCompositeBindGroupCache,
  clearFogTemporalResolveBindGroupCache,
  getOrCreateFogCompositeBindGroup,
  getOrCreateFogTemporalResolveBindGroup,
  getVolumetricFogShaderModuleCache,
};

export type {
  FogCompositeBindGroupEntry,
  FogTemporalResolveBindGroupEntry,
  GroundFogDiagnostics,
  QualityKey,
  VolumetricFogResources,
};

class WebGPUVolumetricFogRenderer {
  private _device: GPUDevice;
  private _resources: VolumetricFogResources | null = null;
  private _isDestroyed = false;
  private _computePipelineCache: WebGPUComputePipelineCache | null = null;
  private _frozen = false;
  private _snapshotRegistered = false;
  private _snapshotService: {
    registerFreezable(
      name: string,
      freezable: { freeze(): void; thaw(): void },
    ): void;
    unregisterFreezable(name: string): void;
  } | null = null;
  private _updatesDispatched = 0;
  private _updatesSkippedFrozen = 0;
  private _composites = 0;
  private _lastEnabled = false;
  private _updateState: VolumetricFogUpdateState = {
    temporalFrameIndex: 0,
    temporalResolvedThisFrame: false,
    sleeping: false,
    prevCameraWC: null,
    groundFogDiagnostics: {
      active: false,
      intensity: 0,
      bandHeight: GROUND_FOG_BAND_HEIGHT,
      peakDensity: GROUND_FOG_PEAK_EXTINCTION,
      referenceAltitude: 0,
      terrainHeight: 0,
      cameraAltitude: 0,
      ambientStrength: 0,
      albedo: { r: 0, g: 0, b: 0 },
      anisotropy: 0,
      surfaceRelativeAltitude: false,
      baseSurfaceAltitude: 0,
    },
  };

  constructor(device: GPUDevice) {
    this._device = device;
  }

  get device(): GPUDevice {
    return this._device;
  }

  asFreezable(): {
    name: string;
    freeze: () => void;
    thaw: () => void;
    isFrozen: () => boolean;
  } {
    return {
      name: "webgpu-volumetric-fog",
      freeze: () => {
        this._frozen = true;
      },
      thaw: () => {
        this._frozen = false;
      },
      isFrozen: () => this._frozen,
    };
  }

  getStatistics(): {
    enabled: boolean;
    sleeping: boolean;
    frozen: boolean;
    snapshotRegistered: boolean;
    destroyed: boolean;
    resolutionKey: string | null;
    dimensions: { width: number; height: number; depth: number } | null;
    updatesDispatched: number;
    updatesSkippedFrozen: number;
    composites: number;
    groundFog: GroundFogDiagnostics;
  } {
    const r = this._resources;
    const gfd = this._updateState.groundFogDiagnostics;
    return {
      groundFog: {
        ...gfd,
        albedo: { ...gfd.albedo },
      },
      enabled: this._lastEnabled,
      sleeping: this._updateState.sleeping,
      frozen: this._frozen,
      snapshotRegistered: this._snapshotRegistered,
      destroyed: this._isDestroyed,
      resolutionKey: r ? r.resolutionKey : null,
      dimensions: r
        ? { width: r.width, height: r.height, depth: r.depth }
        : null,
      updatesDispatched: this._updatesDispatched,
      updatesSkippedFrozen: this._updatesSkippedFrozen,
      composites: this._composites,
    };
  }

  private _resolveQuality(
    quality: string | undefined,
    scene: CesiumScene | undefined,
    autoFromDeviceLimits = false,
  ): QualityKey {
    if (
      quality === "high" ||
      quality === "medium" ||
      quality === "balanced" ||
      quality === "low"
    ) {
      return quality;
    }
    const vpt = (
      scene as unknown as {
        visualPerformanceTarget?: {
          enabled?: boolean;
          resolveInitialQualityTier?: (
            device: GPUDevice,
          ) => "low" | "medium" | "high";
        };
      }
    )?.visualPerformanceTarget;
    if (
      vpt?.enabled === true &&
      typeof vpt.resolveInitialQualityTier === "function"
    ) {
      return vpt.resolveInitialQualityTier(this._device);
    }
    // Without the opt-in, "auto" is the conservative low grid.
    if (!autoFromDeviceLimits) {
      return "low";
    }
    const limits = this._device?.limits;
    const maxStorage = limits?.maxStorageBufferBindingSize ?? 0;
    const maxWorkgroup = limits?.maxComputeInvocationsPerWorkgroup ?? 0;
    if (maxStorage >= 128 * 1024 * 1024 && maxWorkgroup >= 256) {
      return "medium";
    }
    return "low";
  }

  private _ensureResources(quality: QualityKey): VolumetricFogResources {
    if (this._resources && this._resources.resolutionKey === quality) {
      return this._resources;
    }
    if (this._resources) {
      this._destroyResources();
    }
    this._resources = buildVolumetricFogResources(
      this._device,
      quality,
      this._computePipelineCache,
    );
    return this._resources;
  }

  private _destroyResources(): void {
    if (!this._resources) return;
    const r = this._resources;
    r.densityTexture.destroy();
    r.scatteringTexture.destroy();
    r.integratedTexture.destroy();
    r.shadowPlaceholderTexture.destroy();
    r.iblTransmittancePlaceholderTexture.destroy();
    r.iblShPlaceholderBuffer.destroy();
    r.beerShadowPlaceholderTexture.destroy();
    r.temporalHistoryTexture[0]?.destroy();
    r.temporalHistoryTexture[1]?.destroy();
    r.temporalPlaceholderTexture.destroy();
    r.temporalUniformBuffer.destroy();
    clearFogTemporalResolveBindGroupCache(r);
    r.paramsBuffer.destroy();
    r.compositeUniformBuffer.destroy();
    clearFogCompositeBindGroupCache(r);
    this._resources = null;
  }

  private _ensureTemporalHistory(r: VolumetricFogResources): boolean {
    if (
      r.temporalHistoryAllocated &&
      r.temporalHistoryTexture[0] &&
      r.temporalHistoryTexture[1]
    ) {
      return true;
    }
    try {
      const usage =
        GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING;
      for (let i = 0; i < 2; i++) {
        const tex = this._device.createTexture({
          label: `VolumetricFog_TemporalHistory_${i}`,
          size: {
            width: r.width,
            height: r.height,
            depthOrArrayLayers: r.depth,
          },
          format: "rgba16float",
          dimension: "3d",
          usage,
        });
        r.temporalHistoryTexture[i] = tex;
        r.temporalHistoryStorageView[i] = tex.createView({
          label: `VolumetricFog_TemporalHistory_${i}_StorageView`,
          dimension: "3d",
        });
        r.temporalHistorySampleView[i] = tex.createView({
          label: `VolumetricFog_TemporalHistory_${i}_SampleView`,
          dimension: "3d",
        });
      }
      r.temporalRead = 0;
      r.temporalFirstFrame = true;
      clearFogTemporalResolveBindGroupCache(r);
      r.temporalHistoryAllocated = true;
      return true;
    } catch (e) {
      console.error(
        `[CesiumJS:webgpu:ctx-?] VolumetricFog temporal history allocation failed (${r.width}x${r.height}x${r.depth}); falling back to non-temporal.`,
        e,
      );
      r.temporalHistoryTexture[0]?.destroy();
      r.temporalHistoryTexture[1]?.destroy();
      r.temporalHistoryTexture = [null, null];
      r.temporalHistoryStorageView = [null, null];
      r.temporalHistorySampleView = [null, null];
      r.temporalHistoryAllocated = false;
      return false;
    }
  }

  update(
    context: CesiumGraphicsContext,
    frameState: CesiumFrameState,
    scene: CesiumScene,
  ): void {
    if (this._isDestroyed) return;
    const ac = frameState.atmosphericConditions;
    const vf = ac && ac.volumetricFog ? ac.volumetricFog : undefined;
    const groundFog =
      ac && ac.effects && ac.effects.groundFog
        ? ac.effects.groundFog
        : undefined;
    const groundFogActive = groundFog?.enabled === true;
    const fogMasterOn = vf?.enabled === true;
    if (!fogMasterOn && !groundFogActive) {
      this._lastEnabled = false;
      this._updateState.historyVP = undefined;
      this._updateState.temporalResolvedThisFrame = false;
      this._updateState.sleeping = false;
      return;
    }
    this._lastEnabled = true;

    const wasSleeping = this._updateState.sleeping;
    const nowSleeping = resolveVolumetricFogSleepState(
      frameState.camera,
      scene,
      wasSleeping,
    );
    this._updateState.sleeping = nowSleeping;
    if (nowSleeping) {
      this._updateState.temporalResolvedThisFrame = false;
      return;
    }
    if (wasSleeping) {
      this._updateState.prevCameraWC = null;
      if (this._resources) {
        this._resources.temporalFirstFrame = true;
      }
    }

    const device: GPUDevice = context.device;
    if (!device) return;

    this._computePipelineCache = context.webgpuComputePipelineCache ?? null;

    const quality = this._resolveQuality(
      vf?.quality,
      scene,
      vf?.autoQualityFromDeviceLimits === true,
    );
    const r = this._ensureResources(quality);

    if (!this._snapshotRegistered && scene && scene.snapshotMode) {
      scene.snapshotMode.registerFreezable(
        "webgpu-volumetric-fog",
        this.asFreezable(),
      );
      this._snapshotRegistered = true;
      this._snapshotService = scene.snapshotMode;
    }
    if (this._frozen) {
      this._updatesSkippedFrozen++;
      return;
    }

    const previousDispatch = this._updateState.temporalFrameIndex;

    packAndDispatchVolumetricFogUpdate(
      context,
      frameState,
      scene,
      r,
      (res) => this._ensureTemporalHistory(res),
      this._updateState,
    );
    if (this._updateState.temporalFrameIndex !== previousDispatch) {
      this._updatesDispatched++;
    }
  }

  composite(
    context: CesiumGraphicsContext,
    frameState: CesiumFrameState,
    colorView: GPUTextureView,
    depthView: GPUTextureView,
    outputView: GPUTextureView,
    outputFormat: GPUTextureFormat,
    usingCanonicalLogDepth = false,
    clouds?: CloudFogLayer,
  ): boolean {
    if (this._isDestroyed || !this._resources || this._updateState.sleeping) {
      return false;
    }
    const ac = frameState.atmosphericConditions;
    const vf = ac && ac.volumetricFog ? ac.volumetricFog : undefined;
    const groundFogActive = ac?.effects?.groundFog?.enabled === true;
    if (vf?.enabled !== true && !groundFogActive) return false;

    const device: GPUDevice = context.device;
    if (!device) return false;

    this._composites++;
    const r = this._resources;

    if (
      r.compositePipelineEntry.descriptor.fragment?.targets?.[0]?.format !==
      outputFormat
    ) {
      const prevDesc = r.compositePipelineEntry.descriptor;
      r.compositePipelineEntry.descriptor = {
        ...prevDesc,
        fragment: prevDesc.fragment
          ? {
              ...prevDesc.fragment,
              targets: [{ format: outputFormat }],
            }
          : undefined,
      };
      r.compositePipelineEntry.pipeline = null;
      r.compositePipelineEntry.pending = false;
      r.compositePipeline = null;
    }

    if (!r.compositePipeline) {
      const pipelineCache =
        (
          context as unknown as {
            webgpuPipelineCache?: WebGPURenderPipelineCache | null;
          }
        ).webgpuPipelineCache ?? null;
      const entry = r.compositePipelineEntry;
      if (entry.pipeline) {
        r.compositePipeline = entry.pipeline;
      } else if (pipelineCache) {
        const sync = pipelineCache.getPipelineSync(entry.descriptor);
        if (sync) {
          entry.pipeline = sync;
          entry.pending = false;
          r.compositePipeline = sync;
        } else {
          if (!entry.pending) {
            entry.pending = true;
            const requestedDesc = entry.descriptor;
            pipelineCache
              .getPipeline(requestedDesc)
              .then((p) => {
                if (entry.descriptor === requestedDesc) {
                  entry.pipeline = p;
                  entry.pending = false;
                }
              })
              .catch(() => {
                if (entry.descriptor === requestedDesc) {
                  entry.pending = false;
                }
              });
          }
          return false;
        }
      } else {
        const desc = entry.descriptor;
        entry.pipeline = device.createRenderPipeline({
          label: desc.name,
          layout: desc.layout ?? "auto",
          vertex: {
            module: desc.vertex.module,
            entryPoint: desc.vertex.entryPoint,
            buffers: desc.vertex.buffers,
          },
          fragment: desc.fragment
            ? {
                module: desc.fragment.module,
                entryPoint: desc.fragment.entryPoint,
                targets: desc.fragment.targets,
              }
            : undefined,
          primitive: desc.primitive,
          depthStencil: resolveSceneDepthStencil(device, desc.depthStencil),
          multisample: desc.multisample,
        });
        r.compositePipeline = entry.pipeline;
      }
    }

    const camera = frameState.camera;
    const mainEncoder = (
      context as unknown as { _currentCommandEncoder?: GPUCommandEncoder }
    )._currentCommandEncoder;
    const inverseProjection = context.uniformState?.inverseProjection;
    const layer =
      mainEncoder && clouds?.encoder === mainEncoder && inverseProjection
        ? clouds
        : undefined;
    if (inverseProjection) {
      for (let i = 0; i < 16; i++) {
        r.compositeUniformData[i] = inverseProjection[i];
      }
    } else {
      for (let i = 0; i < 16; i++) {
        r.compositeUniformData[i] = i % 5 === 0 ? 1.0 : 0.0;
      }
    }
    r.compositeUniformData[16] = camera?.frustum?.near ?? 1.0;
    r.compositeUniformData[17] = camera?.frustum?.far ?? 1.0e9;
    r.compositeUniformData[18] = vf?.maxDistance ?? 50000;
    const ctxDepthFlags = context as unknown as {
      _reverseZ?: boolean;
    };
    const compositeReverseZ =
      ctxDepthFlags._reverseZ === true || isDeviceReverseZ(device) === true;
    const compositeLogDepth = isWebGPULogDepthActive(
      context as unknown as Parameters<typeof isWebGPULogDepthActive>[0],
      frameState as unknown as Parameters<typeof isWebGPULogDepthActive>[1],
    );
    const directReverseZ =
      compositeReverseZ &&
      (depthView as GPUTextureView & { __isDirectReverseZCloudDepth?: boolean })
        .__isDirectReverseZCloudDepth === true;
    r.compositeUniformData[19] =
      usingCanonicalLogDepth || (compositeLogDepth && !directReverseZ)
        ? 0
        : compositeReverseZ
          ? 1
          : 2;
    r.compositeUniformData[20] = context.drawingBufferWidth ?? 1;
    r.compositeUniformData[21] = context.drawingBufferHeight ?? 1;
    r.compositeUniformData[22] = layer ? layer.bayerSlot + 1 : 0;
    // Limit highlights only on the display path using the resolved Sun.
    r.compositeUniformData[23] =
      r.paramsData[91] === 1 && r.paramsData[123] >= 0 ? 1 : 0;
    // Synchronized froxelNear for fogCoordinate (leaving depthParams.x as camera near
    // so sceneDepth decoding remains exact under log, Reverse-Z, and Forward-Z).
    r.compositeUniformData[24] =
      r.paramsData[4] > 0 ? r.paramsData[4] : (camera?.frustum?.near ?? 1.0);
    r.compositeUniformData[25] = 0;
    r.compositeUniformData[26] = 0;
    r.compositeUniformData[27] = 0;

    device.queue.writeBuffer(
      r.compositeUniformBuffer,
      0,
      r.compositeUniformData.buffer,
      r.compositeUniformData.byteOffset,
      r.compositeUniformData.byteLength,
    );

    let fogSourceView: GPUTextureView = r.integratedSampleView;
    if (this._updateState.temporalResolvedThisFrame) {
      const writtenIdx = r.temporalRead & 1;
      const hv = r.temporalHistorySampleView[writtenIdx];
      if (hv) {
        fogSourceView = hv;
      }
    }

    const compositeBindGroup = getOrCreateFogCompositeBindGroup(
      device,
      r,
      colorView,
      depthView,
      outputFormat,
      fogSourceView,
      layer?.color,
      layer?.range,
    );

    const useMain = !!mainEncoder;
    const encoder =
      mainEncoder ??
      device.createCommandEncoder({
        label: "VolumetricFog_CompositeEncoder (orphan)",
      });
    const pass = encoder.beginRenderPass({
      label: "VolumetricFog_CompositePass",
      colorAttachments: [
        {
          view: outputView,
          loadOp: "load",
          storeOp: "store",
        },
      ],
    });
    pass.setPipeline(r.compositePipeline);
    pass.setBindGroup(0, compositeBindGroup);
    pass.draw(3);
    pass.end();
    if (!useMain) {
      device.queue.submit([encoder.finish()]);
    }
    return true;
  }

  destroy(): void {
    if (this._isDestroyed) return;
    if (this._snapshotRegistered && this._snapshotService) {
      try {
        this._snapshotService.unregisterFreezable("webgpu-volumetric-fog");
      } catch (e) {
        //>>includeStart('debug', pragmas.debug);
        console.warn("[WebGPU:VolumetricFog] unregisterFreezable failed:", e);
        //>>includeEnd('debug');
      }
      this._snapshotRegistered = false;
      this._snapshotService = null;
    }
    this._destroyResources();
    this._isDestroyed = true;
  }
}

const _instances = new WeakMap<
  CesiumGraphicsContext,
  WebGPUVolumetricFogRenderer
>();

function getOrCreate(
  context: CesiumGraphicsContext,
): WebGPUVolumetricFogRenderer {
  let inst = _instances.get(context);
  if (inst && context.device && shouldRebuildForDevice(inst, context.device)) {
    try {
      inst.destroy();
    } catch {
      // replacement still builds
    }
    _instances.delete(context);
    inst = undefined;
  }
  if (!inst) {
    inst = new WebGPUVolumetricFogRenderer(context.device);
    _instances.set(context, inst);
  }
  return inst;
}

export function updateWebGPUVolumetricFog(
  context: CesiumGraphicsContext,
  frameState: CesiumFrameState,
  scene: CesiumScene,
): void {
  if (!context || !context.device) return;
  const inst = getOrCreate(context);
  inst.update(context, frameState, scene);
}

export function compositeWebGPUVolumetricFog(
  context: CesiumGraphicsContext,
  frameState: CesiumFrameState,
  colorView: GPUTextureView,
  depthView: GPUTextureView,
  outputView: GPUTextureView,
  outputFormat: GPUTextureFormat,
  usingCanonicalLogDepth = false,
  clouds?: CloudFogLayer,
): boolean {
  if (!context || !context.device) return false;
  const inst = _instances.get(context);
  if (!inst) return false;
  return inst.composite(
    context,
    frameState,
    colorView,
    depthView,
    outputView,
    outputFormat,
    usingCanonicalLogDepth,
    clouds,
  );
}

export function destroyWebGPUVolumetricFog(
  context: CesiumGraphicsContext,
): void {
  const inst = _instances.get(context);
  if (inst) {
    inst.destroy();
    _instances.delete(context);
  }
}

export function getWebGPUVolumetricFogStatistics(
  context: CesiumGraphicsContext,
): ReturnType<WebGPUVolumetricFogRenderer["getStatistics"]> | null {
  const inst = _instances.get(context);
  return inst ? inst.getStatistics() : null;
}

export { WebGPUVolumetricFogRenderer };
