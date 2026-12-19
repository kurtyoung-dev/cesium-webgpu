/// <reference types="@webgpu/types" />
/**
 * The scheduled cloud shadow passes, used only while a cloud config sets
 * `cloudShadowScheduling: true`. The shadow map is reused while the camera,
 * sun, weather and cloud dials it was drawn with are unchanged (re-rendered
 * at most every 220 ms, 500 ms above 250 km), a planet-wide frame replaces the
 * local one above 250 km, and the cascade atlas redraws only its stale
 * cascades. Without the option {@link encodeCloudShadowPasses} draws the map
 * and every cascade each frame.
 *
 * @private
 */
import {
  CLOUD_PLANETARY_SHADOW_SIZE,
  CLOUD_SHADOW_CASCADE_COUNT,
  CLOUD_SHADOW_CASCADE_FOOTPRINTS_M,
  CLOUD_SHADOW_CASCADE_STEPS,
  CLOUD_SHADOW_CASCADE_STRIDE_BYTES,
  CLOUD_SHADOW_CASCADE_STRIDE_FLOATS,
  CLOUD_SHADOW_FOOTPRINT_M,
  CLOUD_SHADOW_LIGHT_STEPS,
  CLOUD_SHADOW_SIZE,
  CLOUD_SHADOW_UNIFORM_BYTES,
  WGS84_EQUATORIAL_RADIUS,
  WGS84_POLAR_RADIUS,
  timedCloudPass,
  type CloudCache,
  type CloudNonColorBindings,
} from "./WebGPUCloudCacheTypes.js";
import type { CloudNoiseBindings } from "./WebGPUCloudNoisePreparation.js";
import { getOrCreateCloudShadowBindGroup } from "./WebGPUCloudShadowBindGroupCache.js";
import {
  commitCloudShadowCascadeState,
  planCloudShadowCascades,
  planCloudShadowMap,
} from "./WebGPUCloudShadowCascadeSchedule.js";
import { selectLocalCloudShadowTarget } from "./WebGPUCloudShadowTargets.js";
import { ensureCascadeResources } from "./WebGPUCloudShadowDispatch.js";
import {
  computeCloudShadowFrame,
  computePlanetaryCloudShadowFrame,
  writeCloudShadowInverseViewProjectionRelativeToEye,
  writeCloudShadowViewProjection,
} from "./WebGPUCloudShadowFrame.js";
import { markHeavyCloudComputeFrame } from "./WebGPUFastClockBudget.js";
import { ShaderDefineExt2 } from "./WebGPUShaderDefines.js";

/**
 * Binds the toroidal clipmap at group 1 when the selected march compiled with
 * `CLOUD_TOROIDAL_CLIPMAP`, the same test the shadow pipeline layout makes.
 */
export function bindCloudShadowClipmapGroup(
  pass: GPURenderPassEncoder,
  cache: CloudCache,
): void {
  if (
    cache.toroidalClipmap &&
    ((cache.selectedMarchDefinesExt2 ?? 0) &
      ShaderDefineExt2.CLOUD_TOROIDAL_CLIPMAP) !==
      0
  ) {
    pass.setBindGroup(1, cache.toroidalClipmap.bindGroup);
  }
}

/**
 * Encodes the cloud shadow map and, with `cloudShadowCascades`, the cascade
 * atlas, reusing what is still current. `camPos` is the camera position and
 * `sunDir` the sun direction, both world coordinates.
 */
export function encodeScheduledCloudShadowPasses(
  context: CesiumGraphicsContext,
  device: GPUDevice,
  encoder: GPUCommandEncoder,
  frameState: CesiumFrameState,
  cache: CloudCache,
  config: CloudVolumetricsConfig,
  weatherView: GPUTextureView,
  noise: CloudNoiseBindings,
  materialFlowBuffer: GPUBuffer,
  nonColorBindings: CloudNonColorBindings,
  camPos: CesiumCartesian3 | undefined,
  sunDir: CesiumCartesian3 | undefined,
): void {
  const counters = cache.observability;
  const {
    cpx,
    cpy,
    cpz,
    sdx,
    sdy,
    sdz,
    snx,
    sny,
    snz,
    localSunUp,
    noActiveStorms,
    nighttimeSkip,
    planetaryShadowMode,
    useFastPlanetaryWeatherShadow,
    shadowNowMs,
    shadowBottomMeters,
    shadowTopMeters,
    shadowKey,
    shadowFullKey,
    weatherBusyThisFrame,
    shadowCanReuse,
  } = planCloudShadowMap(context, frameState, cache, config);
  if (nighttimeSkip) {
    cache.shadowActive = false;
    cache.shadowCascadeActive = false;
    cache.shadowLastRenderKey = undefined;
    cache.shadowLastRenderTimeMs = undefined;
    cache.shadowCascadeInitialized = false;
    cache.shadowCascadeLastKeys = undefined;
    cache.shadowCascadeLastTimesMs = undefined;
    return;
  }
  // Swap active shadow target between 512^2 local map and dedicated 1024^2
  // visible-cap planetary map with zero destroy/recreate churn across 250 km.
  if (planetaryShadowMode) {
    if (!cache.planetaryShadowTexture) {
      cache.planetaryShadowTexture = device.createTexture({
        label:
          "CloudShadow Planetary Map (1024x1024 visible-cap optical depth)",
        size: {
          width: CLOUD_PLANETARY_SHADOW_SIZE,
          height: CLOUD_PLANETARY_SHADOW_SIZE,
          depthOrArrayLayers: 1,
        },
        format: "r16float",
        usage:
          GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
      cache.planetaryShadowView = cache.planetaryShadowTexture.createView();
    }
    if (cache.shadowView !== cache.planetaryShadowView) {
      cache.localShadowTexture ??= cache.shadowTexture;
      cache.localShadowView ??= cache.shadowView;
      cache.shadowTexture = cache.planetaryShadowTexture;
      cache.shadowView = cache.planetaryShadowView!;
      cache.shadowSize = CLOUD_PLANETARY_SHADOW_SIZE;
    }
  } else {
    selectLocalCloudShadowTarget(cache);
  }
  const camDir = frameState.camera?.directionWC;
  let frameOk: boolean;
  if (shadowCanReuse) {
    frameOk = true;
    cache.shadowAbsorption = planetaryShadowMode ? 0.075 : 0.04;
    cache.shadowActive = true;
    counters.shadowSize = cache.shadowSize;
  } else {
    frameOk = planetaryShadowMode
      ? computePlanetaryCloudShadowFrame(
          cache.shadowFrame,
          sdx,
          sdy,
          sdz,
          WGS84_EQUATORIAL_RADIUS,
          cpx,
          cpy,
          cpz,
          camDir?.x,
          camDir?.y,
          camDir?.z,
        )
      : computeCloudShadowFrame(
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
    writeCloudShadowViewProjection(cache.shadowSunViewVP, 0, cache.shadowFrame);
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
    // Value 1.0 routes planetary weather shadows into the single-step analytic
    // visible-cap path (~3 fetches/texel vs 180 -> ~0.20 ms GPU, 4-6x sharper).
    const grazingClipmapLocal =
      !planetaryShadowMode &&
      !useFastPlanetaryWeatherShadow &&
      noActiveStorms &&
      localSunUp < 0.18 &&
      (cache.toroidalClipmap?.uniformData?.[19] ?? 0) > 0.5;
    cache.shadowUniformData[19] = useFastPlanetaryWeatherShadow
      ? 1.0
      : grazingClipmapLocal
        ? Math.max(8, Math.round(8 + (Math.max(0, localSunUp) / 0.18) * 8))
        : CLOUD_SHADOW_LIGHT_STEPS;
    device.queue.writeBuffer(
      cache.shadowUniformBuffer!,
      0,
      cache.shadowUniformData,
    );
    cache.shadowAbsorption = planetaryShadowMode ? 0.075 : 0.04;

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
    if (
      ((cache.selectedMarchDefinesExt2 ?? 0) &
        ShaderDefineExt2.CLOUD_TOROIDAL_CLIPMAP) !==
        0 &&
      cache.toroidalClipmap?.bindGroup
    ) {
      shadowPass.setBindGroup(1, cache.toroidalClipmap.bindGroup);
    }
    shadowPass.draw(3);
    shadowPass.end();
    cache.shadowActive = frameOk;
    if (!frameOk) {
      cache.shadowLastRenderKey = undefined;
    }
    if (frameOk) {
      cache.shadowBottomMeters = shadowBottomMeters;
      cache.shadowTopMeters = shadowTopMeters;
      cache.shadowLastRenderKey = shadowFullKey;
      cache.shadowLastRenderTimeMs = shadowNowMs;
      cache.shadowLastSnapSunDir = [snx, sny, snz];
      if (typeof frameState.frameNumber === "number") {
        cache.shadowRenderedFrame = frameState.frameNumber;
        markHeavyCloudComputeFrame(context, frameState.frameNumber, "shadow");
      }
    }
    counters.shadowPassCount++;
    counters.shadowSize = cache.shadowSize;
  }

  if (config.cloudShadowCascades === true && !planetaryShadowMode) {
    const cascadeOk = ensureCascadeResources(device, cache);
    if (!cascadeOk) {
      console.error(
        `[CesiumJS:webgpu:ctx-${context.id ?? "?"}] Cloud shadow cascade atlas allocation failed; falling back to single beer-shadow-map.`,
      );
    } else {
      const cascadePlan = planCloudShadowCascades(
        cache,
        shadowKey,
        shadowFullKey,
        shadowNowMs,
        !shadowCanReuse || weatherBusyThisFrame,
      );
      if (cascadePlan.reuseAll) {
        cache.shadowCascadeActive = frameOk;
        counters.shadowCascadeSize = cache.shadowCascadeSize;
        counters.shadowCascadeCount = CLOUD_SHADOW_CASCADE_COUNT;
      } else {
        const cud = cache.shadowCascadeUniformData;
        for (const ci of cascadePlan.dirtyCascades) {
          const base = ci * CLOUD_SHADOW_CASCADE_STRIDE_FLOATS;
          const fwd = cache.shadowCascadeVP.subarray(ci * 16, ci * 16 + 16);
          const invVP = cud.subarray(base, base + 16);
          const cascadeFrame = cache.shadowCascadeFrames[ci];
          if (planetaryShadowMode && ci === CLOUD_SHADOW_CASCADE_COUNT - 1) {
            computePlanetaryCloudShadowFrame(
              cascadeFrame,
              sdx,
              sdy,
              sdz,
              WGS84_EQUATORIAL_RADIUS,
            );
          } else {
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
          }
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
          cud[base + 19] = useFastPlanetaryWeatherShadow
            ? 2.0
            : CLOUD_SHADOW_CASCADE_STEPS[ci];
          const byteOff = ci * CLOUD_SHADOW_CASCADE_STRIDE_BYTES;
          device.queue.writeBuffer(
            cache.shadowCascadeUniformBuffer!,
            byteOff,
            cud.buffer,
            cud.byteOffset + byteOff,
            CLOUD_SHADOW_CASCADE_STRIDE_BYTES,
          );
        }
        const cascadePass = encoder.beginRenderPass(
          timedCloudPass(context, {
            label: "CloudShadow cascade atlas pass",
            colorAttachments: [
              {
                view: cache.shadowCascadeView!,
                clearValue: { r: 0, g: 0, b: 0, a: 0 },
                loadOp: cascadePlan.clearAtlas ? "clear" : "load",
                storeOp: "store",
              },
            ],
          }),
        );
        cascadePass.setPipeline(cache.shadowPipeline!);
        for (const ci of cascadePlan.dirtyCascades) {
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
          if (
            ((cache.selectedMarchDefinesExt2 ?? 0) &
              ShaderDefineExt2.CLOUD_TOROIDAL_CLIPMAP) !==
              0 &&
            cache.toroidalClipmap?.bindGroup
          ) {
            cascadePass.setBindGroup(1, cache.toroidalClipmap.bindGroup);
          }
          cascadePass.draw(3);
        }
        cascadePass.end();
        if (frameOk) {
          commitCloudShadowCascadeState(
            cache,
            cascadePlan.dirtyCascades,
            shadowFullKey,
            shadowNowMs,
          );
          if (typeof frameState.frameNumber === "number") {
            cache.shadowRenderedFrame = frameState.frameNumber;
          }
        }
        cache.shadowCascadeActive = frameOk;
        counters.shadowPassCount++;
        counters.shadowCascadeSize = cache.shadowCascadeSize;
        counters.shadowCascadeCount = CLOUD_SHADOW_CASCADE_COUNT;
      }
    }
  }
}
