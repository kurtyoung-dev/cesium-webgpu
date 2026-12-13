/// <reference types="@webgpu/types" />
/**
 * Two-pass WebGPU AMD FidelityFX Super Resolution 1.0 (EASU + RCAS) upscaler
 * and CPU reference evaluators.
 *
 * Pass 1 (`mode = 0`) runs 12-tap Edge-Adaptive Spatial Upsampling (EASU) with
 * `[min4, max4]` deringing from a lower-resolution source into an output-sized
 * intermediate target. Pass 2 (`mode = 1`) runs 5-tap Robust Contrast-Adaptive
 * Sharpening (RCAS) with a bounded negative lobe (`w >= -0.1875`) into the
 * destination view.
 *
 * Reference: GPUOpen-Effects/FidelityFX-FSR (MIT License, Copyright (c) 2021
 * Advanced Micro Devices, Inc.) & Rolandjg/fableflight (MIT).
 */

import FidelityFXUpscaleWGSL from "../../Shaders/WebGPU/PostProcess/FidelityFXUpscale.js";
import { resolvePostProcessF16Source } from "./WebGPUPostProcessF16Templates.js";
import {
  makeBindGroupLayout,
  sampler as samplerEntry,
  texture as textureEntry,
  uniformBuffer as uniformBufferEntry,
  Stage,
} from "./WebGPUBindGroupLayoutHelpers.js";
import type { WebGPUPassTimestampProvider } from "./WebGPUPerformanceManager.js";

export interface FidelityFXUpscaleConfig {
  sharpness?: number;
  rcasEnabled?: boolean;
  inputResolutionScale?: number;
}

const UNIFORM_FLOATS = 8;
const UNIFORM_BYTES = UNIFORM_FLOATS * 4;

export class WebGPUFSRUpscaler {
  enabled = true;
  private _device: GPUDevice | null = null;
  private _outputWidth = 0;
  private _outputHeight = 0;
  private _format: GPUTextureFormat = "rgba16float";
  private _sharpness = 0.25;
  private _rcasEnabled = true;
  private _inputResolutionScale = 1.0;
  private _pipeline: GPURenderPipeline | null = null;
  private _bindGroupLayout: GPUBindGroupLayout | null = null;
  private _sampler: GPUSampler | null = null;
  private _easuUniformBuffer: GPUBuffer | null = null;
  private _rcasUniformBuffer: GPUBuffer | null = null;
  private _intermediateTexture: GPUTexture | null = null;
  private _intermediateView: GPUTextureView | null = null;
  private _easuStaging = new Float32Array(UNIFORM_FLOATS);
  private _rcasStaging = new Float32Array(UNIFORM_FLOATS);

  initialize(
    device: GPUDevice,
    outputWidth: number,
    outputHeight: number,
    format: GPUTextureFormat,
    config?: FidelityFXUpscaleConfig,
    useShaderF16: boolean = false,
  ): void {
    this._device = device;
    this._outputWidth = Math.max(1, outputWidth | 0);
    this._outputHeight = Math.max(1, outputHeight | 0);
    this._format = format;
    if (config) {
      this.updateConfig(config);
    }

    const wgslCode = resolvePostProcessF16Source(
      FidelityFXUpscaleWGSL,
      useShaderF16 && device.features.has("shader-f16"),
    );
    const shaderModule = device.createShaderModule({
      label: useShaderF16
        ? "FidelityFXUpscale (f16) shader"
        : "FidelityFXUpscale shader",
      code: wgslCode,
    });

    this._bindGroupLayout = makeBindGroupLayout(
      device,
      "FidelityFXUpscale BGL",
      [
        textureEntry(0, Stage.FRAGMENT),
        samplerEntry(1, Stage.FRAGMENT),
        uniformBufferEntry(2, Stage.FRAGMENT),
      ],
    );

    this._pipeline = device.createRenderPipeline({
      label: "FidelityFXUpscale pipeline",
      layout: device.createPipelineLayout({
        bindGroupLayouts: [this._bindGroupLayout],
      }),
      vertex: { module: shaderModule, entryPoint: "vertexMain" },
      fragment: {
        module: shaderModule,
        entryPoint: "fragmentMain",
        targets: [{ format }],
      },
      primitive: { topology: "triangle-list" },
    });

    this._sampler = device.createSampler({
      label: "FidelityFXUpscale sampler",
      magFilter: "linear",
      minFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
    });

    this._easuUniformBuffer = device.createBuffer({
      label: "FidelityFX EASU uniforms",
      size: UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this._rcasUniformBuffer = device.createBuffer({
      label: "FidelityFX RCAS uniforms",
      size: UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this._recreateIntermediate();
  }

  updateConfig(config: FidelityFXUpscaleConfig): void {
    if (
      typeof config.sharpness === "number" &&
      Number.isFinite(config.sharpness)
    ) {
      this._sharpness = Math.max(0.0, Math.min(2.0, config.sharpness));
    }
    if (config.rcasEnabled !== undefined) {
      this._rcasEnabled = Boolean(config.rcasEnabled);
    }
    if (
      typeof config.inputResolutionScale === "number" &&
      Number.isFinite(config.inputResolutionScale) &&
      config.inputResolutionScale > 0.0
    ) {
      this._inputResolutionScale = Math.max(
        0.25,
        Math.min(1.0, config.inputResolutionScale),
      );
    }
  }

  resize(width: number, height: number): void {
    const w = Math.max(1, width | 0);
    const h = Math.max(1, height | 0);
    if (w === this._outputWidth && h === this._outputHeight) {
      return;
    }
    this._outputWidth = w;
    this._outputHeight = h;
    this._recreateIntermediate();
  }

  private _recreateIntermediate(): void {
    if (!this._device) {
      return;
    }
    this._intermediateTexture?.destroy();
    this._intermediateTexture = this._device.createTexture({
      label: "FidelityFX EASU intermediate",
      size: { width: this._outputWidth, height: this._outputHeight },
      format: this._format,
      usage:
        GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    this._intermediateView = this._intermediateTexture.createView();
  }

  execute(
    encoder: GPUCommandEncoder,
    sourceView: GPUTextureView,
    targetView: GPUTextureView,
    inputWidth?: number,
    inputHeight?: number,
    timestampProvider?: WebGPUPassTimestampProvider,
  ): void {
    if (
      !this._device ||
      !this._pipeline ||
      !this._bindGroupLayout ||
      !this._sampler ||
      !this._easuUniformBuffer ||
      !this._rcasUniformBuffer
    ) {
      return;
    }
    const outW = this._outputWidth;
    const outH = this._outputHeight;
    const inW = Math.max(
      1,
      inputWidth ?? Math.round(outW * this._inputResolutionScale),
    );
    const inH = Math.max(
      1,
      inputHeight ?? Math.round(outH * this._inputResolutionScale),
    );

    const e = this._easuStaging;
    e[0] = inW;
    e[1] = inH;
    e[2] = 1.0 / inW;
    e[3] = 1.0 / inH;
    e[4] = outW;
    e[5] = outH;
    e[6] = this._sharpness;
    e[7] = 0.0; // Mode 0 = EASU
    this._device.queue.writeBuffer(
      this._easuUniformBuffer,
      0,
      e as Float32Array<ArrayBuffer>,
    );

    const runRcas = this._rcasEnabled && this._intermediateView !== null;
    const easuTarget = runRcas ? this._intermediateView! : targetView;
    const easuBg = this._device.createBindGroup({
      label: "FidelityFX EASU BG",
      layout: this._bindGroupLayout,
      entries: [
        { binding: 0, resource: sourceView },
        { binding: 1, resource: this._sampler },
        { binding: 2, resource: { buffer: this._easuUniformBuffer } },
      ],
    });
    const easuDesc: GPURenderPassDescriptor = {
      label: "FidelityFX EASU pass",
      colorAttachments: [
        {
          view: easuTarget,
          loadOp: "clear",
          storeOp: "store",
          clearValue: { r: 0, g: 0, b: 0, a: 1 },
        },
      ],
    };
    const easuPass = encoder.beginRenderPass(
      timestampProvider?.withRenderPassTimestamps(easuDesc) ?? easuDesc,
    );
    easuPass.setPipeline(this._pipeline);
    easuPass.setBindGroup(0, easuBg);
    easuPass.draw(3);
    easuPass.end();

    if (!runRcas) {
      return;
    }

    const r = this._rcasStaging;
    r[0] = outW;
    r[1] = outH;
    r[2] = 1.0 / outW;
    r[3] = 1.0 / outH;
    r[4] = outW;
    r[5] = outH;
    r[6] = this._sharpness;
    r[7] = 1.0; // Mode 1 = RCAS
    this._device.queue.writeBuffer(
      this._rcasUniformBuffer,
      0,
      r as Float32Array<ArrayBuffer>,
    );
    const rcasBg = this._device.createBindGroup({
      label: "FidelityFX RCAS BG",
      layout: this._bindGroupLayout,
      entries: [
        { binding: 0, resource: this._intermediateView! },
        { binding: 1, resource: this._sampler },
        { binding: 2, resource: { buffer: this._rcasUniformBuffer } },
      ],
    });
    const rcasDesc: GPURenderPassDescriptor = {
      label: "FidelityFX RCAS pass",
      colorAttachments: [
        {
          view: targetView,
          loadOp: "clear",
          storeOp: "store",
          clearValue: { r: 0, g: 0, b: 0, a: 1 },
        },
      ],
    };
    const rcasPass = encoder.beginRenderPass(
      timestampProvider?.withRenderPassTimestamps(rcasDesc) ?? rcasDesc,
    );
    rcasPass.setPipeline(this._pipeline);
    rcasPass.setBindGroup(0, rcasBg);
    rcasPass.draw(3);
    rcasPass.end();
  }

  destroy(): void {
    this._intermediateTexture?.destroy();
    this._intermediateTexture = null;
    this._intermediateView = null;
    this._easuUniformBuffer?.destroy();
    this._easuUniformBuffer = null;
    this._rcasUniformBuffer?.destroy();
    this._rcasUniformBuffer = null;
    this._pipeline = null;
    this._bindGroupLayout = null;
    this._sampler = null;
    this._device = null;
  }
}

/**
 * Pure-CPU reference for 5-tap RCAS contrast-adaptive sharpening, verifying
 * the `w >= -0.1875` denominator safety bound and `[0, 65000]` HDR clamp.
 */
export function evaluateFidelityFXRcas5Tap(
  nTap: readonly [number, number, number],
  sTap: readonly [number, number, number],
  wTap: readonly [number, number, number],
  eTap: readonly [number, number, number],
  cTap: readonly [number, number, number],
  sharpnessStops: number = 0.25,
): [number, number, number] {
  if (sharpnessStops < 0.0) {
    return [cTap[0], cTap[1], cTap[2]];
  }
  const min4R = Math.min(nTap[0], sTap[0], wTap[0], eTap[0]);
  const min4G = Math.min(nTap[1], sTap[1], wTap[1], eTap[1]);
  const min4B = Math.min(nTap[2], sTap[2], wTap[2], eTap[2]);
  const max4R = Math.max(nTap[0], sTap[0], wTap[0], eTap[0]);
  const max4G = Math.max(nTap[1], sTap[1], wTap[1], eTap[1]);
  const max4B = Math.max(nTap[2], sTap[2], wTap[2], eTap[2]);
  const ampR =
    Math.min(
      Math.min(min4R, cTap[0]),
      1.0 - Math.min(Math.max(max4R, cTap[0]), 1.0),
    ) / Math.max(max4R, 1.0e-4);
  const ampG =
    Math.min(
      Math.min(min4G, cTap[1]),
      1.0 - Math.min(Math.max(max4G, cTap[1]), 1.0),
    ) / Math.max(max4G, 1.0e-4);
  const ampB =
    Math.min(
      Math.min(min4B, cTap[2]),
      1.0 - Math.min(Math.max(max4B, cTap[2]), 1.0),
    ) / Math.max(max4B, 1.0e-4);
  const t = Math.max(0.0, Math.min(1.0, 1.0 - sharpnessStops * 0.5));
  const peak = -1.0 / (8.0 + (5.0 - 8.0) * t);
  const lobeRaw = Math.max(ampR * peak, ampG * peak, ampB * peak);
  const scale = Math.pow(2.0, -Math.max(0.0, Math.min(2.0, sharpnessStops)));
  const w = Math.max(-0.1875, Math.min(0.0, lobeRaw * scale));
  const denom = Math.max(1.0 + 4.0 * w, 0.25);
  return [
    Math.max(
      0.0,
      Math.min(
        65000.0,
        (w * (nTap[0] + sTap[0] + wTap[0] + eTap[0]) + cTap[0]) / denom,
      ),
    ),
    Math.max(
      0.0,
      Math.min(
        65000.0,
        (w * (nTap[1] + sTap[1] + wTap[1] + eTap[1]) + cTap[1]) / denom,
      ),
    ),
    Math.max(
      0.0,
      Math.min(
        65000.0,
        (w * (nTap[2] + sTap[2] + wTap[2] + eTap[2]) + cTap[2]) / denom,
      ),
    ),
  ];
}
