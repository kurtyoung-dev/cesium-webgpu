/// <reference types="@webgpu/types" />
/**
 * MSFS 2024-inspired 2x2 Bayer quarter-res checkerboard raymarch + depth-aware
 * temporal resolve helper module.
 *
 * Allocates quarter-res color and cloud depth (`ceil(halfW/2) x ceil(halfH/2)`)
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
  CLOUD_MARCH_EMITTED_FORMAT,
  CLOUD_TEMPORAL_FORMAT,
  CLOUD_UPSCALE_DEPTH_SIGMA,
  type CloudCache,
  type CloudPreparationLease,
} from "./WebGPUCloudCacheTypes.js";
import { computeCloudEnuWindDisplacement } from "./WebGPUCloudDensityDomain.js";
import { CLOUD_MATERIAL_FLOW_OFFSET } from "./WebGPUCloudUniformLayout.js";
import { CLOUD_TEMPORAL_RESET_WIND_JUMP } from "./WebGPUCloudTemporalHistory.js";
import { isDeviceReverseZ } from "./WebGPUDepthConfig.js";
import {
  CLOUD_MARCH_EMITTED_SLOT,
  CLOUD_OWNED_ATTACHMENTS,
} from "./WebGPUCloudReconstructionAttachments.js";
import { verifyCloudMutationLease } from "./WebGPUCloudDestroyLifecycle.js";
import type { CloudTierPreset } from "./WebGPUCloudTierPresets.js";
import { ShaderDefineExt2, ShaderSourceId } from "./WebGPUShaderDefines.js";
import { WebGPUShaderModuleCache } from "./WebGPUShaderModuleCache.js";

const checkerboardModuleCaches = new WeakMap<
  GPUDevice,
  WebGPUShaderModuleCache
>();
function getCheckerboardModuleCache(
  device: GPUDevice,
): WebGPUShaderModuleCache {
  let c = checkerboardModuleCaches.get(device);
  if (!c) {
    c = new WebGPUShaderModuleCache(device);
    checkerboardModuleCaches.set(device, c);
  }
  return c;
}

const MAX_WIND_BACKTRACE_METRES = 2500.0;

export interface CloudWindAdvectionResult {
  readonly wdx: number;
  readonly wdy: number;
  readonly wdz: number;
  readonly adaptiveBlend: number;
}

/**
 * Publishes the absolute ENU noise displacement from the uploaded cloud uniforms.
 * A geographic flow field owns its displacement independently of the scalar wind.
 */
export function publishPackedCloudWind(
  cache: CloudCache,
  frame: number | undefined,
) {
  const wind = (cache.scalarWind ??= {
    frame: undefined,
    east: 0,
    north: 0,
    hasDisplacement: false,
  });
  const data = cache.uniformData;
  if (data[CLOUD_MATERIAL_FLOW_OFFSET + 1] > 0.5) {
    wind.frame = undefined;
    wind.hasDisplacement = false;
    wind.east = 0;
    wind.north = 0;
    return wind;
  }
  const distance = data[35] * data[50];
  const east = data[48] * distance;
  const north = data[49] * distance;
  // The coverage pass clears frame before each upload. Compare successive
  // displacements, independent of when a shadow or a rolling stripe was drawn.
  const valid =
    frame !== undefined &&
    data[43] > 0 &&
    Number.isFinite(east) &&
    Number.isFinite(north);
  const windJump =
    valid &&
    wind.hasDisplacement &&
    Math.hypot(east - wind.east, north - wind.north) >
      MAX_WIND_BACKTRACE_METRES;
  if (windJump) {
    cache.toroidalClipmap?.invalidateColumns();
    cache.shadowSnapEpoch = (cache.shadowSnapEpoch ?? 0) + 1;
  }
  wind.hasDisplacement = valid;
  wind.east = east;
  wind.north = north;
  wind.frame = frame;
  return wind;
}

/**
 * Computes per-frame local ENU wind displacement for temporal reprojection and
 * adaptive blend scaling (supports high clock multipliers up to 2,500 m/frame).
 */
export function computeCloudWindAdvectionDelta(
  cache: CloudCache,
  cloudPreset: CloudTierPreset,
  transformsValid: boolean,
  camera: { x: number; y: number; z: number } | undefined,
  frame?: number,
): CloudWindAdvectionResult {
  let adaptiveBlend = Math.max(
    1 / 16,
    Math.min(1, cloudPreset.temporalUpdateFraction || 1 / 8),
  );
  let wdx = 0.0;
  let wdy = 0.0;
  let wdz = 0.0;

  // Subtract in the wind's local frame before projecting into ECEF. The
  // shader applies the basis at the material point, so changing the camera
  // alone must never be mistaken for movement of the cloud.
  const data = cache.uniformData;
  const previousEast = cache.temporalPrevWindEast;
  const previousNorth = cache.temporalPrevWindNorth;
  if (
    !transformsValid ||
    !camera ||
    data[CLOUD_MATERIAL_FLOW_OFFSET + 1] > 0.5
  ) {
    cache.temporalPrevWindEast = undefined;
    cache.temporalPrevWindNorth = undefined;
    return { wdx, wdy, wdz, adaptiveBlend };
  }
  const { east, north } =
    frame !== undefined && cache.scalarWind?.frame === frame
      ? cache.scalarWind
      : publishPackedCloudWind(cache, undefined);
  cache.temporalPrevWindEast = east;
  cache.temporalPrevWindNorth = north;
  if (
    !cache.temporalFirstFrame &&
    previousEast !== undefined &&
    previousNorth !== undefined
  ) {
    const dx = previousEast - east;
    const dy = previousNorth - north;
    const windDisp = Math.hypot(dx, dy);
    if (windDisp > MAX_WIND_BACKTRACE_METRES) {
      // A skipped backtrace would blend unrelated clouds at the same pixel.
      // The anchors above already point at the new field for the next frame.
      cache.temporalHistoryPendingResetReasons |=
        CLOUD_TEMPORAL_RESET_WIND_JUMP;
    } else if (windDisp > 0.0) {
      [wdx, wdy, wdz] = computeCloudEnuWindDisplacement(
        camera.x,
        camera.y,
        camera.z,
        dx,
        dy,
        1.0,
      );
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
    !cache.quarterDepthTexture ||
    cache.quarterWidth !== qW ||
    cache.quarterHeight !== qH
  ) {
    cache.quarterTexture?.destroy();
    cache.quarterDepthTexture?.destroy();
    cache.quarterTexture = device.createTexture({
      label: "ProceduralClouds Quarter-Res Checkerboard Target",
      size: { width: qW, height: qH, depthOrArrayLayers: 1 },
      format: CLOUD_HALF_FORMAT,
      usage:
        GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    cache.quarterView = cache.quarterTexture.createView();
    cache.quarterDepthTexture = device.createTexture({
      label: "ProceduralClouds checkerboard front and weighted depth",
      size: { width: qW, height: qH, depthOrArrayLayers: 1 },
      format: CLOUD_MARCH_EMITTED_FORMAT,
      usage:
        GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    cache.quarterDepthView = cache.quarterDepthTexture.createView();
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
        texture(5, Stage.FRAGMENT, { sampleType: "unfilterable-float" }),
      ],
    );
    const cbModule = getCheckerboardModuleCache(device).getOrCreate(
      ShaderSourceId.PROCEDURAL_CLOUDS,
      CloudTemporalResolveWGSL,
      0,
      "CloudTemporalResolve shader (checkerboard)",
      0x43434231,
      0,
      0,
      ShaderDefineExt2.CLOUD_CHECKERBOARD_MARCH,
    );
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
    cache.quarterDepthView &&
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
          { binding: 5, resource: cache.quarterDepthView },
        ],
      });
    }
    cache.temporalCheckerboardSourceView = cache.quarterView;
    cache.temporalCheckerboardDepthView = depthView;
  }

  return (
    !!cache.quarterView &&
    !!cache.quarterDepthView &&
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
  if (emitReconstruction || useCheckerboard) {
    return [
      {
        view: targetView,
        clearValue: { r: 0, g: 0, b: 0, a: 0 },
        loadOp: "clear" as const,
        storeOp: "store" as const,
      },
      {
        view: useCheckerboard
          ? cache.quarterDepthView!
          : cache.attachmentViews[CLOUD_MARCH_EMITTED_SLOT - 1]!,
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
  // Pack sharp orbital upscale blend into unused float 12 (0..1 above 55-110 km)
  // so orbital cloud decks avoid 6x6 full-res tent-filter PSF smearing.
  const camAltM = Math.max(
    0.0,
    Math.hypot(data[32] || 0, data[33] || 0, data[34] || 0) - 6378137.0,
  );
  const orbT = Math.min(1.0, Math.max(0.0, (camAltM - 55000.0) / 55000.0));
  ud[12] = orbT * orbT * (3.0 - 2.0 * orbT);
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
  const camAltM =
    cache.uniformData && cache.uniformData.length > 34
      ? Math.max(
          0.0,
          Math.hypot(
            cache.uniformData[32] || 0,
            cache.uniformData[33] || 0,
            cache.uniformData[34] || 0,
          ) - 6378137.0,
        )
      : 0.0;
  // Bypass quarter-res 480x270 checkerboard in orbit with altitude hysteresis
  // (> 70 km off, < 55 km back on) so orbital clouds march at >= 960x540.
  if (camAltM > 70000.0) {
    cache.orbitalCheckerboardBypassed = true;
  } else if (camAltM < 55000.0) {
    cache.orbitalCheckerboardBypassed = false;
  }
  cache.checkerboardActive =
    options.cloudCheckerboardMarch === true &&
    !cache.orbitalCheckerboardBypassed &&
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
