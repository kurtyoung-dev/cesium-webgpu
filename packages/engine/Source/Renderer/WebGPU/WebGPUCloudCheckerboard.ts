/// <reference types="@webgpu/types" />
/**
 * MSFS 2024-inspired 2x2 Bayer quarter-res checkerboard raymarch + depth-aware
 * temporal resolve helper module.
 *
 * Allocates a dedicated quarter-res target (`ceil(halfW/2) x ceil(halfH/2)`)
 * while leaving `cache.halfTexture` / `cache.halfWidth` / `cache.halfHeight`
 * untouched so MRT reconstruction, primary reuse, morphing, and orthographic
 * paths remain 100% invariant.
 *
 * @module WebGPUCloudCheckerboard
 * @private
 */
import CloudTemporalResolveWGSL from "../../Shaders/WebGPU/Environment/CloudTemporalResolve.js";
import {
  makeBindGroupLayout,
  sampler,
  Stage,
  texture,
  uniformBuffer,
} from "./WebGPUBindGroupLayoutHelpers.js";
import {
  CLOUD_HALF_FORMAT,
  CLOUD_TEMPORAL_FORMAT,
  CLOUD_UPSCALE_DEPTH_SIGMA,
  type CloudCache,
  type CloudPreparationLease,
} from "./WebGPUCloudCacheTypes.js";
import { isDeviceReverseZ } from "./WebGPUDepthConfig.js";
import {
  CLOUD_MARCH_EMITTED_SLOT,
  CLOUD_OWNED_ATTACHMENTS,
} from "./WebGPUCloudReconstructionAttachments.js";
import { computeCloudEnuWindDisplacement } from "./WebGPUCloudDensityDomain.js";
import { verifyCloudMutationLease } from "./WebGPUCloudDestroyLifecycle.js";
import type { CloudTierPreset } from "./WebGPUCloudTierPresets.js";
import { ShaderDefineExt2 } from "./WebGPUShaderDefines.js";
import { preprocess } from "./WebGPUShaderPreprocessor.js";

export interface CloudWindAdvectionResult {
  readonly wdx: number;
  readonly wdy: number;
  readonly wdz: number;
  readonly adaptiveBlend: number;
}

/**
 * Computes per-frame local ENU wind displacement for temporal reprojection and
 * adaptive blend scaling (supports high clock multipliers up to 2,500 m/frame).
 */
export function computeCloudWindAdvectionDelta(
  cache: CloudCache,
  config: CloudVolumetricsConfig,
  cloudPreset: CloudTierPreset,
  currentCamera: { x: number; y: number; z: number } | undefined,
  transformsValid: boolean,
  curCloudTime: number,
): CloudWindAdvectionResult {
  let adaptiveBlend = Math.max(
    1 / 16,
    Math.min(1, cloudPreset.temporalUpdateFraction || 1 / 8),
  );
  let wdx = 0.0;
  let wdy = 0.0;
  let wdz = 0.0;

  const prevCloudTime = cache.temporalPrevCloudTimeSeconds;
  cache.temporalPrevCloudTimeSeconds = curCloudTime;
  if (
    transformsValid &&
    !cache.temporalFirstFrame &&
    currentCamera !== undefined &&
    typeof prevCloudTime === "number" &&
    Number.isFinite(curCloudTime)
  ) {
    const dtCloud = curCloudTime - prevCloudTime;
    const windSpeed = config.cloudWindSpeed ?? 15.0;
    const windDisp = Math.abs(dtCloud * windSpeed);
    if (windDisp > 0.01 && windDisp <= 2500.0) {
      const wx = config.cloudWindDirection?.x ?? 0.7;
      const wy = config.cloudWindDirection?.y ?? 0.3;
      const wLen = Math.hypot(wx, wy) || 1.0;
      const disp = computeCloudEnuWindDisplacement(
        currentCamera.x,
        currentCamera.y,
        currentCamera.z,
        wx / wLen,
        wy / wLen,
        dtCloud * windSpeed,
      );
      wdx = disp[0];
      wdy = disp[1];
      wdz = disp[2];
    }
    if (windDisp > 15.0) {
      // Cap fast-clock (600x-3600x) adaptive blend smoothly so high time
      // multipliers never spike temporal weight into checkerboard flicker.
      const cappedDisp = Math.min(windDisp - 15.0, 220.0);
      adaptiveBlend = Math.min(0.48, adaptiveBlend + cappedDisp / 720.0);
    }
  }

  return { wdx, wdy, wdz, adaptiveBlend };
}

/**
 * Ensures dedicated quarter-res target and depth-aware checkerboard temporal
 * resolve pipeline/bind groups exist without touching `cache.halfTexture`.
 */
export function ensureCloudCheckerboardResources(
  device: GPUDevice,
  cache: CloudCache,
  halfW: number,
  halfH: number,
  depthView: GPUTextureView,
  lease: CloudPreparationLease,
): boolean {
  verifyCloudMutationLease(cache, lease);
  const qW = Math.max(1, Math.ceil(halfW / 2));
  const qH = Math.max(1, Math.ceil(halfH / 2));

  if (
    !cache.quarterTexture ||
    cache.quarterWidth !== qW ||
    cache.quarterHeight !== qH
  ) {
    cache.quarterTexture?.destroy();
    cache.quarterTexture = device.createTexture({
      label: "ProceduralClouds Quarter-Res Checkerboard Target",
      size: { width: qW, height: qH, depthOrArrayLayers: 1 },
      format: CLOUD_HALF_FORMAT,
      usage:
        GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    cache.quarterView = cache.quarterTexture.createView();
    cache.quarterWidth = qW;
    cache.quarterHeight = qH;
    cache.temporalCheckerboardBindGroups = [null, null];
    cache.temporalCheckerboardSourceView = null;
  }

  if (!cache.temporalCheckerboardPipeline) {
    cache.temporalCheckerboardBgl = makeBindGroupLayout(
      device,
      "CloudTemporalResolve Checkerboard BGL",
      [
        texture(0, Stage.FRAGMENT),
        texture(1, Stage.FRAGMENT),
        sampler(2, Stage.FRAGMENT),
        uniformBuffer(3, Stage.FRAGMENT),
        texture(4, Stage.FRAGMENT, { sampleType: "unfilterable-float" }),
      ],
    );
    const cbModule = device.createShaderModule({
      label: "CloudTemporalResolve shader (checkerboard)",
      code: preprocess(
        CloudTemporalResolveWGSL,
        0,
        0,
        0,
        ShaderDefineExt2.CLOUD_CHECKERBOARD_MARCH,
      ),
    });
    cache.temporalCheckerboardPipeline = device.createRenderPipeline({
      label: "CloudTemporalResolve pipeline (checkerboard)",
      layout: device.createPipelineLayout({
        label: "CloudTemporalResolve checkerboard layout",
        bindGroupLayouts: [cache.temporalCheckerboardBgl],
      }),
      vertex: { module: cbModule, entryPoint: "vertexMain" },
      fragment: {
        module: cbModule,
        entryPoint: "fragmentMain",
        targets: [{ format: CLOUD_TEMPORAL_FORMAT }],
      },
      primitive: { topology: "triangle-list" },
    });
  }

  const bgs = (cache.temporalCheckerboardBindGroups ??= [null, null]);
  if (
    cache.quarterView &&
    cache.temporalCheckerboardBgl &&
    cache.temporalUniformBuffer &&
    cache.temporalSampler &&
    cache.temporalHistoryView[0] &&
    cache.temporalHistoryView[1] &&
    (!bgs[0] ||
      !bgs[1] ||
      cache.temporalCheckerboardSourceView !== cache.quarterView ||
      cache.temporalCheckerboardDepthView !== depthView)
  ) {
    for (let readIndex = 0; readIndex < 2; readIndex++) {
      bgs[readIndex] = device.createBindGroup({
        label: `CloudTemporalResolve checkerboard BG (read ${readIndex})`,
        layout: cache.temporalCheckerboardBgl,
        entries: [
          { binding: 0, resource: cache.quarterView },
          { binding: 1, resource: cache.temporalHistoryView[readIndex]! },
          { binding: 2, resource: cache.temporalSampler },
          { binding: 3, resource: { buffer: cache.temporalUniformBuffer } },
          { binding: 4, resource: depthView },
        ],
      });
    }
    cache.temporalCheckerboardSourceView = cache.quarterView;
    cache.temporalCheckerboardDepthView = depthView;
  }

  return (
    !!cache.quarterView &&
    !!cache.temporalCheckerboardPipeline &&
    !!bgs[0] &&
    !!bgs[1]
  );
}

/**
 * Returns the 1-based Bayer 2x2 slot (1..4) for checkerboard temporal resolve,
 * or 0 when checkerboard marching is inactive for this frame.
 */
export function resolveCheckerboardBayerSlot(
  checkerboardActive: boolean,
  frameCounter: number,
): number {
  if (!checkerboardActive) {
    return 0.0;
  }
  return ((frameCounter >>> 0) & 3) + 1;
}

export function buildCloudMarchColorAttachments(
  cache: CloudCache,
  emitReconstruction: boolean,
  useCheckerboard: boolean,
): GPURenderPassColorAttachment[] {
  const targetView = useCheckerboard ? cache.quarterView! : cache.halfView!;
  if (emitReconstruction) {
    return [
      {
        view: cache.halfView!,
        clearValue: { r: 0, g: 0, b: 0, a: 0 },
        loadOp: "clear" as const,
        storeOp: "store" as const,
      },
      {
        view: cache.attachmentViews[CLOUD_MARCH_EMITTED_SLOT - 1]!,
        clearValue:
          CLOUD_OWNED_ATTACHMENTS[CLOUD_MARCH_EMITTED_SLOT - 1].clearValue,
        loadOp: "clear" as const,
        storeOp: "store" as const,
      },
    ];
  }
  return [
    {
      view: targetView,
      clearValue: { r: 0, g: 0, b: 0, a: 0 },
      loadOp: "clear" as const,
      storeOp: "store" as const,
    },
  ];
}

export function packCloudUpscaleUniforms(
  device: GPUDevice,
  cache: CloudCache,
  data: Float32Array,
  canvasW: number,
  canvasH: number,
  depthTextureView: GPUTextureView,
): void {
  const ud = cache.upscaleUniformData;
  ud[0] = canvasW;
  ud[1] = canvasH;
  ud[2] = 1.0 / Math.max(canvasW, 1);
  ud[3] = 1.0 / Math.max(canvasH, 1);
  ud[4] = cache.halfWidth;
  ud[5] = cache.halfHeight;
  ud[6] = 1.0 / Math.max(cache.halfWidth, 1);
  ud[7] = 1.0 / Math.max(cache.halfHeight, 1);
  const upscaleDirectRevZ =
    Boolean(
      (
        depthTextureView as GPUTextureView & {
          __isDirectReverseZCloudDepth?: boolean;
        }
      ).__isDirectReverseZCloudDepth,
    ) && isDeviceReverseZ(device);
  const safeNear = Math.max(data[105] || 0.1, 1.0e-4);
  const safeFar = Math.max(data[106] || 1.0e8, safeNear + 1.0);
  ud[8] = CLOUD_UPSCALE_DEPTH_SIGMA;
  ud[9] = upscaleDirectRevZ ? safeNear : 0;
  ud[10] = upscaleDirectRevZ ? 1.0 / Math.log2(safeFar - safeNear + 1.0) : 0;
  ud[11] = upscaleDirectRevZ ? 1.0 + safeNear / safeFar : 0;
  device.queue.writeBuffer(cache.upscaleUniformBuffer!, 0, ud);
}

/**
 * Sets `cache.checkerboardActive` and the march's
 * `CLOUD_CHECKERBOARD_MARCH` bit in `cache.marchOptionDefinesExt2`. The quarter-resolution checkerboard march
 * runs only when the config sets `cloudCheckerboardMarch` and the frame marches
 * at half resolution with temporal history, without reconstruction or
 * attachments, spatial HLOD or impostors, or a primary-reuse capture.
 */
export function updateCloudCheckerboardActive(
  config: CloudVolumetricsConfig,
  cache: CloudCache,
  packed: { readonly halfResActive: boolean; readonly temporalActive: boolean },
  captureRequested: boolean,
): void {
  const options = config as CloudVolumetricsConfig & {
    cloudCheckerboardMarch?: boolean;
    cloudSpatialHlod?: boolean;
    cloudSpatialImpostor?: boolean;
  };
  cache.checkerboardActive =
    options.cloudCheckerboardMarch === true &&
    packed.halfResActive &&
    packed.temporalActive &&
    !cache.reconstructionEnabled &&
    !cache.attachmentsEnabled &&
    options.cloudSpatialHlod !== true &&
    options.cloudSpatialImpostor !== true &&
    !(captureRequested && config.cloudReusePrimaryIntegral === true);
  const bit = ShaderDefineExt2.CLOUD_CHECKERBOARD_MARCH;
  cache.marchOptionDefinesExt2 =
    ((cache.marchOptionDefinesExt2 ?? 0) & ~bit) |
    (cache.checkerboardActive ? bit : 0);
}
