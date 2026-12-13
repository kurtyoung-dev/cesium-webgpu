/// <reference types="@webgpu/types" />
/**
 * The recreate protocol and teardown of the WebGPU post-process pipeline:
 * `initialize` (drop the size- and format-bound effects, retarget the
 * single-pass stages, reallocate the ping-pong textures, rebuild the identity
 * blit), `resize` and `setCanvasFormat`, which re-enter it, and `destroy`.
 *
 * @module WebGPUPostProcessLifecycle
 */

import type {
  BloomEffect,
  AmbientOcclusionEffect,
  DepthOfFieldEffect,
} from "./WebGPUPostProcessEffects.js";
import type { WebGPUTAAEffect } from "./WebGPUTAAEffect.js";
import type { WebGPUMotionBlurEffect } from "./WebGPUMotionBlurEffect.js";
import type { WebGPULibraryPostProcessStage } from "./WebGPULibraryPostProcessStage.js";
import type { GodRayEffect } from "./WebGPUGodRayEffect.js";
import type { SunHaloEffect } from "./WebGPUSunHaloEffect.js";
import type { SunBloomEffect } from "./WebGPUSunBloomEffect.js";
import type { HeatShimmerEffect } from "./WebGPUHeatShimmerEffect.js";
import type { ColdOpticsEffect } from "./WebGPUColdOpticsEffect.js";
import type { AerialPerspectiveEffect } from "./WebGPUAerialPerspectiveEffect.js";
import type { WebGPUAutoExposure } from "./WebGPUAutoExposure.js";
import type { CompiledStage } from "./WebGPUPostProcessSinglePassStages.js";
import {
  createIdentityBlitPipeline,
  retargetSinglePassStages,
} from "./WebGPUPostProcessFormatPipelines.js";
import type { WebGPUPostProcessFrameGraph } from "./WebGPUPostProcessFrameGraph.js";
import { destroyRealismStages } from "./WebGPUPostProcessRealismChain.js";

/**
 * The pipeline state the recreate protocol and teardown read and write.
 * `WebGPUPostProcessPipeline` satisfies it and passes itself.
 */
export interface LifecycleHost {
  _aerialPerspectiveEffect: AerialPerspectiveEffect | null;
  _aoEffect: AmbientOcclusionEffect | null;
  _autoExposure: WebGPUAutoExposure | null;
  _bloomEffect: BloomEffect | null;
  _canvasFormat: GPUTextureFormat;
  _coldOpticsEffect: ColdOpticsEffect | null;
  _colorGradingStage: CompiledStage | null;
  _customStages: CompiledStage[];
  _destroyTextures(): void;
  _device: GPUDevice | null;
  _dofEffect: DepthOfFieldEffect | null;
  _frameGraph?: WebGPUPostProcessFrameGraph;
  _fxaaStage: CompiledStage | null;
  _godRayEffect: GodRayEffect | null;
  _hdr: boolean;
  _hdrOutputMode: boolean;
  _heatShimmerEffect: HeatShimmerEffect | null;
  _height: number;
  _identityBGL: GPUBindGroupLayout | null;
  _identityCachedBindGroup: GPUBindGroup | null;
  _identityCachedSourceView: GPUTextureView | null;
  _identityFormat?: GPUTextureFormat;
  _identityPipeline: GPURenderPipeline | null;
  _identityPipelineByMode?: Map<number, GPURenderPipeline>;
  _intermediateFormat: GPUTextureFormat;
  _isDestroyed: boolean;
  _libraryStages: WebGPULibraryPostProcessStage[];
  _motionBlurEffect: WebGPUMotionBlurEffect | null;
  _pingTexture: GPUTexture | null;
  _pingView: GPUTextureView | null;
  _pongTexture: GPUTexture | null;
  _pongView: GPUTextureView | null;
  _sampler: GPUSampler | null;
  _sunBloomEffect: SunBloomEffect | null;
  _sunHaloEffect: SunHaloEffect | null;
  _taaEffect: WebGPUTAAEffect | null;
  _tonemapStage: CompiledStage | null;
  _width: number;
  _initialized?: boolean;
  clearLibraryStages(): void;
  clearUserWGSLStages(): void;
  initialize(
    device: GPUDevice,
    width: number,
    height: number,
    canvasFormat: GPUTextureFormat,
    highDynamicRange?: boolean,
  ): void;
}

/**
 * Initialize the pipeline with device and viewport.
 *
 * @param highDynamicRange When true, the ping-pong textures use
 *   `rgba16float` instead of the canvas format, so the entire
 *   post-process chain (bloom, tonemapping, color grading) operates
 *   in linear HDR space. The final blit to the canvas swap chain
 *   (always SDR) is handled by the identity pipeline or the last
 *   stage's render pass. When false, all textures match the canvas
 *   format (typically `bgra8unorm`).
 */
export function initializePipeline(
  host: LifecycleHost,
  device: GPUDevice,
  width: number,
  height: number,
  canvasFormat: GPUTextureFormat,
  highDynamicRange: boolean = false,
): void {
  if (width <= 0 || height <= 0) return;

  // The identity blit writes the canvas, so it is bound to the device and
  // the presentation format, which `useHDRCanvasOutput` switches between
  // the preferred format and rgba16float.
  const outputChanged =
    host._device !== device || host._canvasFormat !== canvasFormat;
  const sameDevice = host._device === device;
  const needsRecreate =
    outputChanged ||
    host._width !== width ||
    host._height !== height ||
    host._hdr !== highDynamicRange;

  if (!needsRecreate && host._initialized) return;

  if (outputChanged) {
    host._identityPipeline = null;
    host._identityPipelineByMode?.clear();
    host._identityCachedBindGroup = null;
    host._identityCachedSourceView = null;
  }

  host._device = device;
  host._width = width;
  host._height = height;
  host._canvasFormat = canvasFormat;
  host._hdr = highDynamicRange;

  host._destroyTextures();

  // Reset the built-in effects so the configure path recreates them at the
  // current intermediate format and size. Each is created once — the `addX`
  // methods guard with `if (this._bloomEffect) return` — so without this an
  // HDR toggle or a resize would leave them holding their first-creation
  // 8-bit or wrong-size intermediate textures, which clamps HDR highlights
  // before the tonemap ever sees them. Only runs on a real recreate, meaning
  // a device, size or HDR change, never per frame.
  //
  // Every effect below owns intermediates sized AND formatted against
  // `_intermediateFormat`, so both a resize and an HDR toggle must drop all
  // of them. Dropping is only half a protocol: the other half is that
  // `configureWebGPUPostProcessPipeline` re-adds each one on the same frame.
  // That holds only while every re-add gate there tests the LIVE slot
  // (`!pipeline.bloomEffect`) rather than a sticky `cache.*Initialized`
  // latch, which by construction never fires a second time and so drops the
  // effect permanently. Seven of these eleven were latched that way until
  // AR-009; if you add an effect to this list, add it with a live-slot gate.
  host._bloomEffect?.destroy();
  host._aoEffect?.destroy();
  host._dofEffect?.destroy();
  host._godRayEffect?.destroy();
  host._sunHaloEffect?.destroy();
  host._sunBloomEffect?.destroy();
  host._heatShimmerEffect?.destroy();
  host._coldOpticsEffect?.destroy();
  host._aerialPerspectiveEffect?.destroy();
  host._taaEffect?.destroy();
  host._motionBlurEffect?.destroy();
  host._bloomEffect = null;
  host._aoEffect = null;
  host._dofEffect = null;
  host._godRayEffect = null;
  host._sunHaloEffect = null;
  host._sunBloomEffect = null;
  host._heatShimmerEffect = null;
  host._coldOpticsEffect = null;
  host._aerialPerspectiveEffect = null;
  host._taaEffect = null;
  host._motionBlurEffect = null;

  // When HDR is on, intermediate textures use rgba16float so the full
  // dynamic range from the scene framebuffer survives through bloom,
  // tonemapping, and color grading. The final blit downsamples to the
  // canvas swap chain format (bgra8unorm).
  const intermediateFormat: GPUTextureFormat = highDynamicRange
    ? "rgba16float"
    : canvasFormat;
  host._intermediateFormat = intermediateFormat;
  // The single-pass stages are not dropped like the effects above: each is
  // created once, by the resource allocator or the configure pass, and holds
  // runtime uniform state. A format change rebuilds their pipelines in place.
  if (sameDevice) {
    retargetSinglePassStages(
      device,
      [
        host._tonemapStage,
        host._colorGradingStage,
        host._fxaaStage,
        ...host._customStages,
      ],
      intermediateFormat,
    );
  }

  if (!host._frameGraph) {
    const textureDesc: GPUTextureDescriptor = {
      size: { width, height },
      format: intermediateFormat,
      usage:
        GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    };

    host._pingTexture = device.createTexture({
      ...textureDesc,
      label: "PostProcess-Ping",
    });
    host._pongTexture = device.createTexture({
      ...textureDesc,
      label: "PostProcess-Pong",
    });
    host._pingView = host._pingTexture.createView();
    host._pongView = host._pongTexture.createView();
  }

  if (!host._sampler) {
    host._sampler = device.createSampler({
      label: "PostProcess-Sampler",
      magFilter: "linear",
      minFilter: "linear",
    });
  }

  // The identity-blit pipeline depends on the device and canvas format, not
  // the size; `outputChanged` above dropped it when either moved.
  if (!host._identityPipeline) {
    const blit = createIdentityBlitPipeline(device, canvasFormat);
    host._identityPipeline = blit.pipeline;
    host._identityBGL = blit.bindGroupLayout;
    host._identityFormat = canvasFormat;
    host._identityPipelineByMode?.set(0, blit.pipeline);
  }
  host._initialized = true;
}

/**
 * Resize all pipeline textures and effects to match a new viewport size.
 */
export function resizePipeline(
  host: LifecycleHost,
  width: number,
  height: number,
): void {
  if (!host._device || width <= 0 || height <= 0) return;
  if (width === host._width && height === host._height) return;

  host.initialize(host._device, width, height, host._canvasFormat, host._hdr);

  // The ten `?.resize()` calls that stood here were unreachable: the
  // `initialize()` above destroys and nulls every effect slot before they
  // could run, so each was an optional-chain no-op on `null`. They are
  // removed rather than made live (AR-009, finding `LIGHT-6`). In-place
  // resize would not be cheaper: each effect owns a `resize()` that calls
  // its own `initialize()`, which re-runs `_createPipelines()`, and
  // `createFullscreenPipeline` builds a fresh `GPUShaderModule` and
  // `GPURenderPipeline` without consulting `WebGPUShaderModuleCache` or
  // `WebGPURenderPipelineCache`. Both routes pay the same compiles per
  // resize, so the only real difference is the re-add gates, which live in
  // `WebGPUPostProcessStageCollection`. One route also keeps the HDR toggle
  // correct: an effect owns a `resize()` that preserves `this._format` and so
  // could never move it onto the new `_intermediateFormat`.

  // Intercepted library built-ins own their
  // output (and silhouette-edge) intermediates; realloc on resize.
  for (const stage of host._libraryStages) {
    stage.resize(width, height);
  }

  // Update FXAA texel size (index 2 = hdrMode — preserve it across the
  // full-block resize write).
  if (host._fxaaStage?.uniformBuffer && host._device) {
    const texelSize = new Float32Array([
      1.0 / width,
      1.0 / height,
      host._hdrOutputMode ? 1.0 : 0.0,
      height,
    ]);
    host._device.queue.writeBuffer(
      host._fxaaStage.uniformBuffer,
      0,
      texelSize as Float32Array<ArrayBuffer>,
    );
  }
}

/**
 * Follow a presentation-format change, such as a `useHDRCanvasOutput`
 * toggle reconfiguring the canvas, by re-running `initialize()` at the
 * current size and HDR mode. The configure pass calls this every frame
 * before its re-add gates, so the effects the recreate drops come back on
 * the same frame.
 */
export function followCanvasFormat(
  host: LifecycleHost,
  canvasFormat: GPUTextureFormat,
): void {
  if (!host._device || canvasFormat === host._canvasFormat) {
    return;
  }
  host.initialize(
    host._device,
    host._width,
    host._height,
    canvasFormat,
    host._hdr,
  );
}

export function destroyPipelineTextures(host: LifecycleHost): void {
  if (host._frameGraph) {
    host._frameGraph.destroyTransientPool();
  } else {
    host._pingTexture?.destroy();
    host._pongTexture?.destroy();
  }
  host._pingTexture = null;
  host._pongTexture = null;
  host._pingView = null;
  host._pongView = null;
}

export function destroyPipeline(host: LifecycleHost): void {
  if (host._isDestroyed) return;
  host._initialized = false;
  host._destroyTextures();

  host._tonemapStage?.uniformBuffer?.destroy();
  host._colorGradingStage?.uniformBuffer?.destroy();
  host._fxaaStage?.uniformBuffer?.destroy();
  for (const stage of host._customStages) {
    stage.uniformBuffer?.destroy();
  }
  host._customStages = [];

  host._bloomEffect?.destroy();
  host._aoEffect?.destroy();
  host._dofEffect?.destroy();
  host._godRayEffect?.destroy();
  host._sunHaloEffect?.destroy();
  host._sunBloomEffect?.destroy();
  host._heatShimmerEffect?.destroy();
  host._coldOpticsEffect?.destroy();
  host._aerialPerspectiveEffect?.destroy();
  host._autoExposure?.destroy();
  // TAA's history textures and params uniform buffer are real GPU
  // allocations, so they are dropped with the rest.
  host._taaEffect?.destroy();
  host._motionBlurEffect?.destroy();
  // Library-stage and user-WGSL-stage intermediates and uniform buffers.
  host.clearLibraryStages();
  host.clearUserWGSLStages();
  host._bloomEffect = null;
  host._aoEffect = null;
  host._dofEffect = null;
  host._godRayEffect = null;
  host._sunHaloEffect = null;
  host._sunBloomEffect = null;
  host._heatShimmerEffect = null;
  host._coldOpticsEffect = null;
  host._aerialPerspectiveEffect = null;
  host._autoExposure = null;
  host._taaEffect = null;
  host._motionBlurEffect = null;

  host._tonemapStage = null;
  host._colorGradingStage = null;
  host._fxaaStage = null;
  // Identity pipeline + BGL are lightweight GPU objects with no backing
  // buffers — the GC handles them. Null the references for safety.
  destroyRealismStages(host);
  host._identityPipeline = null;
  host._identityPipelineByMode?.clear();
  host._identityBGL = null;
  host._identityCachedBindGroup = null;
  host._identityCachedSourceView = null;
  host._isDestroyed = true;
}
