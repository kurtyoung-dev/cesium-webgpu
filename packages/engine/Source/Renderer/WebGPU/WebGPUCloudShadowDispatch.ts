/// <reference types="@webgpu/types" />
import type { AsyncResourceMonitor } from "./AsyncResourceMonitor.js";
import {
  makeBindGroupLayout,
  sampler,
  Stage,
  storageBuffer,
  texture,
  uniformBuffer,
} from "./WebGPUBindGroupLayoutHelpers.js";
import { beginCloudFrameAttempt } from "./WebGPUCloudBindGroupFactory.js";
import {
  CLOUD_SHADOW_CASCADE_COUNT,
  CLOUD_SHADOW_CASCADE_FOOTPRINTS_M,
  CLOUD_SHADOW_CASCADE_STEPS,
  CLOUD_SHADOW_CASCADE_STRIDE_BYTES,
  CLOUD_SHADOW_CASCADE_STRIDE_FLOATS,
  CLOUD_SHADOW_FOOTPRINT_M,
  CLOUD_SHADOW_FORMAT,
  CLOUD_SHADOW_LIGHT_STEPS,
  CLOUD_SHADOW_SIZE,
  CLOUD_SHADOW_UNIFORM_BYTES,
  WGS84_EQUATORIAL_RADIUS,
  WGS84_POLAR_RADIUS,
  openCloudFrameAttempts,
  timedCloudPass,
  type CloudCache,
  type CloudNonColorBindings,
  type CloudPreparationLease,
} from "./WebGPUCloudCacheTypes.js";
import {
  cancelPreparedCloudFrame,
  completePreparedCloudMask,
  executePreparedCloudFrame,
} from "./WebGPUCloudCompositeAndMaskPass.js";
import { isViewFeatureResourcesCurrent } from "../../Scene/ViewFeatureResources.js";
import {
  cloudDensityCacheProgram,
  cloudDensityComputeProgram,
} from "./WebGPUCloudDensityCacheProgram.js";
import { verifyCloudMutationLease } from "./WebGPUCloudDestroyLifecycle.js";
import type { CloudNoiseBindings } from "./WebGPUCloudNoisePreparation.js";
import { CloudCpuStage } from "./WebGPUCloudObservability.js";
import { getOrCreateCloudShadowBindGroup } from "./WebGPUCloudShadowBindGroupCache.js";
import {
  computeCloudShadowFrame,
  writeCloudShadowInverseViewProjectionRelativeToEye,
  writeCloudShadowViewProjection,
} from "./WebGPUCloudShadowFrame.js";
import { cloudShadowReceiverBounds } from "./WebGPUCloudShadowCascadeSchedule.js";
import {
  bindCloudShadowClipmapGroup,
  encodeScheduledCloudShadowPasses,
} from "./WebGPUCloudShadowScheduled.js";
import {
  invalidateCloudShadowSchedule,
  isCloudShadowPipelineAwaited,
  requestCloudShadowPipeline,
  selectLocalCloudShadowTarget,
  takeUnreportedCloudShadowFailure,
} from "./WebGPUCloudShadowTargets.js";
import { createRenderPipelinePreferAsync } from "./WebGPUPostProcessEffects.js";
import { prepareCloudFrameAndEncodeMask } from "./WebGPUProceduralCloudRenderer.js";
import { ShaderDefineHi } from "./WebGPUShaderDefines.js";

export {
  prepareCloudAuxiliaryVolumes,
  type PreparedCloudAuxiliaryVolumes,
} from "./WebGPUCloudAuxiliaryVolumes.js";

export interface CloudProducerSourceProviders {
  readonly getDensityProducerSource: () => string;
  readonly getVerticalDensityProducerSource: () => string;
  readonly getDeepShadowProducerSource: () => string;
  readonly getVerticalDeepShadowProducerSource: () => string;
}

export function createCloudProducerSourceProviders(
  proceduralCloudsSource: string,
  deepShadowBuildWGSL: string,
): CloudProducerSourceProviders {
  let deepShadowSource: string | undefined;
  let densitySource: string | undefined;
  let verticalDensitySource: string | undefined;
  let verticalDeepShadowSource: string | undefined;
  return Object.freeze({
    getDeepShadowProducerSource: () =>
      (deepShadowSource ??= cloudDensityComputeProgram(
        proceduralCloudsSource,
        deepShadowBuildWGSL,
        "cloudDeepShadowBuildMain",
        ShaderDefineHi.CLOUD_DENSITY_SAMPLE_CACHE |
          ShaderDefineHi.CLOUD_DEEP_SHADOW_CACHE,
      )),
    getDensityProducerSource: () =>
      (densitySource ??= cloudDensityCacheProgram(proceduralCloudsSource)),
    getVerticalDensityProducerSource: () =>
      (verticalDensitySource ??= cloudDensityCacheProgram(
        proceduralCloudsSource,
        ShaderDefineHi.CLOUD_WEATHER_VERTICAL,
      )),
    getVerticalDeepShadowProducerSource: () =>
      (verticalDeepShadowSource ??= cloudDensityComputeProgram(
        proceduralCloudsSource,
        deepShadowBuildWGSL,
        "cloudDeepShadowBuildMain",
        ShaderDefineHi.CLOUD_DENSITY_SAMPLE_CACHE |
          ShaderDefineHi.CLOUD_DEEP_SHADOW_CACHE |
          ShaderDefineHi.CLOUD_WEATHER_VERTICAL,
      )),
  });
}

export function ensureShadowResources(
  device: GPUDevice,
  cache: CloudCache,
  lease: CloudPreparationLease,
  monitor?: AsyncResourceMonitor,
): boolean {
  verifyCloudMutationLease(cache, lease);
  if (!cache.shadowPlaceholderView) {
    const ph = device.createTexture({
      label: "CloudShadow Placeholder (1x1 zero r16float)",
      size: { width: 1, height: 1, depthOrArrayLayers: 1 },
      format: CLOUD_SHADOW_FORMAT,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    device.queue.writeTexture(
      { texture: ph },
      new Uint16Array([0]),
      { bytesPerRow: 2, rowsPerImage: 1 },
      { width: 1, height: 1, depthOrArrayLayers: 1 },
    );
    cache.shadowPlaceholderTexture = ph;
    cache.shadowPlaceholderView = ph.createView();
  }
  if (!cache.shadowSampler) {
    cache.shadowSampler = device.createSampler({
      label: "CloudShadow Sampler",
      magFilter: "linear",
      minFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
    });
  }
  if (
    !cache.shadowTexture ||
    (cache.shadowSize !== CLOUD_SHADOW_SIZE &&
      cache.shadowTexture !== cache.planetaryShadowTexture)
  ) {
    cache.shadowTexture?.destroy();
    cache.shadowTexture = device.createTexture({
      label: "CloudShadow Map (sun-view optical depth)",
      size: {
        width: CLOUD_SHADOW_SIZE,
        height: CLOUD_SHADOW_SIZE,
        depthOrArrayLayers: 1,
      },
      format: CLOUD_SHADOW_FORMAT,
      usage:
        GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    cache.shadowView = cache.shadowTexture.createView();
    cache.shadowSize = CLOUD_SHADOW_SIZE;
    cache.localShadowTexture = cache.shadowTexture;
    cache.localShadowView = cache.shadowView;
  }
  if (!cache.shadowUniformBuffer) {
    cache.shadowUniformBuffer = device.createBuffer({
      label: "CloudShadow UB",
      size: Math.max(CLOUD_SHADOW_UNIFORM_BYTES, 256),
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
  }
  if (!cache.shadowBindGroupLayout) {
    cache.shadowBindGroupLayout = makeBindGroupLayout(
      device,
      "CloudShadow BGL",
      [
        uniformBuffer(3, Stage.FRAGMENT),
        texture(4, Stage.FRAGMENT, { viewDimension: "2d-array" }),
        sampler(5, Stage.FRAGMENT),
        texture(6, Stage.FRAGMENT, { viewDimension: "3d" }),
        texture(7, Stage.FRAGMENT, { viewDimension: "3d" }),
        sampler(8, Stage.FRAGMENT),
        sampler(12, Stage.FRAGMENT),
        uniformBuffer(13, Stage.FRAGMENT),
        storageBuffer(15, Stage.FRAGMENT, { readOnly: true }),
        texture(17, Stage.FRAGMENT, { viewDimension: "3d" }),
        uniformBuffer(18, Stage.FRAGMENT),
        texture(20, Stage.FRAGMENT, { viewDimension: "3d" }),
        uniformBuffer(21, Stage.FRAGMENT),
        texture(22, Stage.FRAGMENT, { viewDimension: "3d" }),
        uniformBuffer(23, Stage.FRAGMENT),
        texture(29, Stage.FRAGMENT, { viewDimension: "2d-array" }),
        storageBuffer(30, Stage.FRAGMENT, { readOnly: true }),
        {
          binding: 31,
          visibility: Stage.FRAGMENT,
          buffer: { type: "read-only-storage", minBindingSize: 160 },
        },
      ],
    );
  }
  requestCloudShadowPipeline(
    device,
    cache,
    (module, bindGroupLayouts, onResolved, onRejected) =>
      createRenderPipelinePreferAsync(
        device,
        {
          label: "CloudShadow pipeline",
          layout: device.createPipelineLayout({
            label: "CloudShadow pipeline layout",
            bindGroupLayouts,
          }),
          vertex: { module, entryPoint: "vertexMain" },
          fragment: {
            module,
            entryPoint: "cloudShadowMain",
            targets: [{ format: CLOUD_SHADOW_FORMAT }],
          },
          primitive: { topology: "triangle-list" },
        },
        onResolved,
        onRejected,
      ),
    monitor,
  );
  return (
    !!cache.shadowView &&
    !!cache.shadowPipeline &&
    !!cache.shadowBindGroupLayout &&
    !!cache.shadowUniformBuffer
  );
}

export function ensureCascadeResources(
  device: GPUDevice,
  cache: CloudCache,
): boolean {
  if (
    !cache.shadowCascadeTexture ||
    cache.shadowCascadeSize !== CLOUD_SHADOW_SIZE
  ) {
    cache.shadowCascadeTexture?.destroy();
    cache.shadowCascadeTexture = device.createTexture({
      label: "CloudShadow Cascade Atlas (sun-view optical depth, 3 tiles)",
      size: {
        width: CLOUD_SHADOW_SIZE,
        height: CLOUD_SHADOW_SIZE * CLOUD_SHADOW_CASCADE_COUNT,
        depthOrArrayLayers: 1,
      },
      format: CLOUD_SHADOW_FORMAT,
      usage:
        GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    cache.shadowCascadeView = cache.shadowCascadeTexture.createView();
    cache.shadowCascadeSize = CLOUD_SHADOW_SIZE;
    cache.shadowCascadeInitialized = false;
  }
  if (!cache.shadowCascadeUniformBuffer) {
    cache.shadowCascadeUniformBuffer = device.createBuffer({
      label: "CloudShadow Cascade UB (3×256B)",
      size: CLOUD_SHADOW_CASCADE_COUNT * CLOUD_SHADOW_CASCADE_STRIDE_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
  }
  return (
    !!cache.shadowCascadeView &&
    !!cache.shadowCascadeUniformBuffer &&
    !!cache.shadowPipeline &&
    !!cache.shadowBindGroupLayout
  );
}

export function encodeCloudShadowPasses(
  context: CesiumGraphicsContext,
  device: GPUDevice,
  encoder: GPUCommandEncoder,
  frameState: CesiumFrameState,
  cache: CloudCache,
  config: CloudVolumetricsConfig,
  lease: CloudPreparationLease,
  weatherView: GPUTextureView,
  noise: CloudNoiseBindings,
  materialFlowBuffer: GPUBuffer,
  nonColorBindings: CloudNonColorBindings,
): void {
  const counters = cache.observability;
  const stages = cache.cpuStages;

  cache.shadowActive = false;
  cache.shadowCascadeActive = false;
  cache.shadowPublicationFrame = undefined;
  cache.shadowPublicationView = null;
  cache.shadowPendingWrite = null;
  let shadowStageOpen = false;
  try {
    stages.beginStage(CloudCpuStage.SHADOW);
    shadowStageOpen = true;
    if (config.cloudCastShadows === true) {
      const shadowOk = ensureShadowResources(
        device,
        cache,
        lease,
        (
          context as CesiumGraphicsContext & {
            readonly asyncResources?: AsyncResourceMonitor;
          }
        ).asyncResources,
      );
      const failure = takeUnreportedCloudShadowFailure(cache);
      if (failure) {
        console.error(
          `[CesiumJS:webgpu:ctx-${context.id ?? "?"}] Cloud shadow pipeline failed to compile; it is not requested again for this cloud program.`,
          failure.error,
        );
      }
      if (!shadowOk) {
        if (!isCloudShadowPipelineAwaited(cache)) {
          console.error(
            `[CesiumJS:webgpu:ctx-${context.id ?? "?"}] Cloud shadow map allocation failed; falling back to no-shadow placeholder.`,
          );
        }
      } else {
        const camPos = context.uniformState?.cameraPosition;
        const sunDir = context.uniformState?.sunDirectionWC;
        if (
          (
            config as CloudVolumetricsConfig & {
              cloudShadowScheduling?: boolean;
            }
          ).cloudShadowScheduling === true
        ) {
          encodeScheduledCloudShadowPasses(
            context,
            device,
            encoder,
            frameState,
            cache,
            config,
            weatherView,
            noise,
            materialFlowBuffer,
            nonColorBindings,
            camPos,
            sunDir,
          );
        } else {
          // A local draw replaces the projection described by any scheduled key.
          selectLocalCloudShadowTarget(cache);
          invalidateCloudShadowSchedule(cache);
          const cpx = camPos?.x ?? 0;
          const cpy = camPos?.y ?? 0;
          const cpz = camPos?.z ?? 0;
          const sdx = sunDir?.x ?? 0;
          const sdy = sunDir?.y ?? 1;
          const sdz = sunDir?.z ?? 0;
          const frameOk = computeCloudShadowFrame(
            cache.shadowFrame,
            cpx,
            cpy,
            cpz,
            sdx,
            sdy,
            sdz,
            CLOUD_SHADOW_FOOTPRINT_M,
            WGS84_EQUATORIAL_RADIUS,
            WGS84_POLAR_RADIUS,
          );
          if (!frameOk) {
            console.error(
              `[CesiumJS:webgpu:ctx-${context.id ?? "?"}] Cloud shadow sun-view frame is degenerate; leaving the shadow map inert this frame.`,
            );
          }
          writeCloudShadowViewProjection(
            cache.shadowSunViewVP,
            0,
            cache.shadowFrame,
          );
          writeCloudShadowInverseViewProjectionRelativeToEye(
            cache.shadowUniformData,
            0,
            cache.shadowFrame,
            cpx,
            cpy,
            cpz,
          );
          cache.shadowUniformData[16] = sdx;
          cache.shadowUniformData[17] = sdy;
          cache.shadowUniformData[18] = sdz;
          cache.shadowUniformData[19] = CLOUD_SHADOW_LIGHT_STEPS;
          device.queue.writeBuffer(
            cache.shadowUniformBuffer!,
            0,
            cache.shadowUniformData,
          );
          cache.shadowAbsorption = 0.04;

          const shadowBindGroup = getOrCreateCloudShadowBindGroup(
            device,
            cache.shadowBindGroups,
            0,
            cache.shadowBindGroupLayout!,
            cache.uniformBuffer!,
            weatherView,
            cache.weatherSampler!,
            noise.shapeView,
            noise.detailView,
            noise.sampler,
            cache.shadowUniformBuffer!,
            0,
            CLOUD_SHADOW_UNIFORM_BYTES,
            materialFlowBuffer,
            nonColorBindings.occupancyView,
            nonColorBindings.occupancyUniformBuffer,
            nonColorBindings.densityCacheView,
            nonColorBindings.densityCacheUniform,
            nonColorBindings.deepShadowView,
            nonColorBindings.deepShadowUniform,
            nonColorBindings.weatherTransition,
            nonColorBindings.weatherMaterialBuffer,
            nonColorBindings.densityCacheUniformSize ?? 48,
            nonColorBindings.lutSampler,
          );
          const shadowPass = encoder.beginRenderPass(
            timedCloudPass(context, {
              label: "CloudShadow map pass",
              colorAttachments: [
                {
                  view: cache.shadowView!,
                  clearValue: { r: 0, g: 0, b: 0, a: 0 },
                  loadOp: "clear",
                  storeOp: "store",
                },
              ],
            }),
          );
          shadowPass.setPipeline(cache.shadowPipeline!);
          shadowPass.setBindGroup(0, shadowBindGroup);
          bindCloudShadowClipmapGroup(shadowPass, cache);
          shadowPass.draw(3);
          shadowPass.end();
          cache.shadowActive = frameOk;
          if (frameOk) {
            const bounds = cloudShadowReceiverBounds(cache);
            cache.shadowBottomMeters = bounds.shadowBottomMeters;
            cache.shadowTopMeters = bounds.shadowTopMeters;
            if (typeof frameState.frameNumber === "number") {
              cache.shadowRenderedFrame = frameState.frameNumber;
            }
          }
          counters.shadowPassCount++;
          counters.shadowSize = cache.shadowSize;

          if (config.cloudShadowCascades === true) {
            const cascadeOk = ensureCascadeResources(device, cache);
            if (!cascadeOk) {
              console.error(
                `[CesiumJS:webgpu:ctx-${context.id ?? "?"}] Cloud shadow cascade atlas allocation failed; falling back to single beer-shadow-map.`,
              );
            } else {
              const cud = cache.shadowCascadeUniformData;
              for (let ci = 0; ci < CLOUD_SHADOW_CASCADE_COUNT; ci++) {
                const base = ci * CLOUD_SHADOW_CASCADE_STRIDE_FLOATS;
                const fwd = cache.shadowCascadeVP.subarray(
                  ci * 16,
                  ci * 16 + 16,
                );
                const invVP = cud.subarray(base, base + 16);
                const cascadeFrame = cache.shadowCascadeFrames[ci];
                computeCloudShadowFrame(
                  cascadeFrame,
                  cpx,
                  cpy,
                  cpz,
                  sdx,
                  sdy,
                  sdz,
                  CLOUD_SHADOW_CASCADE_FOOTPRINTS_M[ci],
                  WGS84_EQUATORIAL_RADIUS,
                  WGS84_POLAR_RADIUS,
                );
                writeCloudShadowViewProjection(fwd, 0, cascadeFrame);
                writeCloudShadowInverseViewProjectionRelativeToEye(
                  invVP,
                  0,
                  cascadeFrame,
                  cpx,
                  cpy,
                  cpz,
                );
                cud[base + 16] = sdx;
                cud[base + 17] = sdy;
                cud[base + 18] = sdz;
                cud[base + 19] = CLOUD_SHADOW_CASCADE_STEPS[ci];
              }
              device.queue.writeBuffer(
                cache.shadowCascadeUniformBuffer!,
                0,
                cud,
              );
              const cascadePass = encoder.beginRenderPass(
                timedCloudPass(context, {
                  label: "CloudShadow cascade atlas pass",
                  colorAttachments: [
                    {
                      view: cache.shadowCascadeView!,
                      clearValue: { r: 0, g: 0, b: 0, a: 0 },
                      loadOp: "clear",
                      storeOp: "store",
                    },
                  ],
                }),
              );
              cascadePass.setPipeline(cache.shadowPipeline!);
              for (let ci = 0; ci < CLOUD_SHADOW_CASCADE_COUNT; ci++) {
                cascadePass.setViewport(
                  0,
                  ci * CLOUD_SHADOW_SIZE,
                  CLOUD_SHADOW_SIZE,
                  CLOUD_SHADOW_SIZE,
                  0,
                  1,
                );
                const cascadeBindGroup = getOrCreateCloudShadowBindGroup(
                  device,
                  cache.shadowBindGroups,
                  ci + 1,
                  cache.shadowBindGroupLayout!,
                  cache.uniformBuffer!,
                  weatherView,
                  cache.weatherSampler!,
                  noise.shapeView,
                  noise.detailView,
                  noise.sampler,
                  cache.shadowCascadeUniformBuffer!,
                  ci * CLOUD_SHADOW_CASCADE_STRIDE_BYTES,
                  CLOUD_SHADOW_UNIFORM_BYTES,
                  materialFlowBuffer,
                  nonColorBindings.occupancyView,
                  nonColorBindings.occupancyUniformBuffer,
                  nonColorBindings.densityCacheView,
                  nonColorBindings.densityCacheUniform,
                  nonColorBindings.deepShadowView,
                  nonColorBindings.deepShadowUniform,
                  nonColorBindings.weatherTransition,
                  nonColorBindings.weatherMaterialBuffer,
                  nonColorBindings.densityCacheUniformSize ?? 48,
                  nonColorBindings.lutSampler,
                );
                cascadePass.setBindGroup(0, cascadeBindGroup);
                bindCloudShadowClipmapGroup(cascadePass, cache);
                cascadePass.draw(3);
              }
              cascadePass.end();
              cache.shadowCascadeActive = frameOk;
              counters.shadowPassCount++;
              counters.shadowCascadeSize = cache.shadowCascadeSize;
              counters.shadowCascadeCount = CLOUD_SHADOW_CASCADE_COUNT;
            }
          }
        }
      }
      const attempt = openCloudFrameAttempts.get(context);
      const frameView =
        (frameState as CesiumFrameState & { view?: object }).view ?? null;
      if (cache.shadowActive || cache.shadowCascadeActive) {
        if (
          !attempt ||
          (isViewFeatureResourcesCurrent(attempt.view, context) &&
            !attempt.shadowViewReleased)
        ) {
          const pubFrame = attempt?.frameNumber ?? frameState.frameNumber;
          const pubView = attempt?.view ?? frameView;
          cache.shadowPublicationFrame = pubFrame;
          cache.shadowPublicationView = pubView;
          const ticket = { lease, encoder };
          cache.shadowPendingWrite = ticket;
          const accepted = context.enqueueAfterCommandEncoderSubmit?.(
            encoder,
            (submitted) => {
              if (cache.shadowPendingWrite === ticket) {
                cache.shadowPendingWrite = null;
              }
              if (
                !submitted &&
                cache.shadowPublicationFrame === pubFrame &&
                cache.shadowPublicationView === pubView
              ) {
                cache.shadowActive = false;
                cache.shadowCascadeActive = false;
                cache.shadowPublicationFrame = undefined;
                cache.shadowPublicationView = null;
              }
            },
          );
          if (!accepted) {
            cache.shadowPendingWrite = null;
          }
        }
      }
    }
    stages.endStage(CloudCpuStage.SHADOW);
    shadowStageOpen = false;
  } finally {
    if (shadowStageOpen) {
      stages.endStage(CloudCpuStage.SHADOW);
    }
  }
}

/**
 * Execute the procedural cloud rendering pass through the split preparation
 * and late-composite operations. Scene coordination uses those operations
 * directly so postprocessing can consume the mask between them.
 */
export function executeProceduralClouds(
  context: CesiumGraphicsContext,
  frameState: CesiumFrameState,
  colorTextureView: GPUTextureView,
  depthTextureView: GPUTextureView,
  outputView: GPUTextureView,
  config: CloudVolumetricsConfig,
): boolean {
  const planIdentity = Object.freeze({ frameNumber: frameState.frameNumber });
  const captureRequested = context._cloudCache?.maskCaptureEnabled === true;
  const attempt = beginCloudFrameAttempt(context, frameState, planIdentity);
  const outcome = prepareCloudFrameAndEncodeMask(
    context,
    frameState,
    attempt,
    colorTextureView,
    depthTextureView,
    config,
    captureRequested,
  );
  try {
    return executePreparedCloudFrame(
      context,
      frameState,
      colorTextureView,
      depthTextureView,
      outputView,
      outcome,
    );
  } finally {
    completePreparedCloudMask(outcome);
    cancelPreparedCloudFrame(outcome);
  }
}
