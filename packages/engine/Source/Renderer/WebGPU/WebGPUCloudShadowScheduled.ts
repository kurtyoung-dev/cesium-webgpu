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
} from "./WebGPUCloudShadowCascadeSchedule.js";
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
  const cpx = camPos?.x ?? 0;
  const cpy = camPos?.y ?? 0;
  const cpz = camPos?.z ?? 0;
  const sdx = sunDir?.x ?? 0;
  const sdy = sunDir?.y ?? 1;
  const sdz = sunDir?.z ?? 0;
  const camAltM = Math.max(
    0.0,
    Math.hypot(cpx, cpy, cpz) - WGS84_EQUATORIAL_RADIUS,
  );
  const planetaryShadowMode = camAltM > 250000.0;
  const stormKey = cache.toroidalClipmap?.stormShadowKey ?? "0:0";
  const noActiveStorms = stormKey.endsWith(":0");
  const weatherMapActive = (cache.uniformData[64] ?? 0.0) > 0.5;
  const useFastPlanetaryWeatherShadow =
    planetaryShadowMode && weatherMapActive && noActiveStorms;
  const posStep = planetaryShadowMode ? 500000 : 150;
  const shadowNowMs =
    typeof performance !== "undefined" ? performance.now() : Date.now();
  const sunLen = Math.hypot(sdx, sdy, sdz);
  const snx = sunLen > 1e-6 ? sdx / sunLen : 0.0;
  const sny = sunLen > 1e-6 ? sdy / sunLen : 1.0;
  const snz = sunLen > 1e-6 ? sdz / sunLen : 0.0;
  const prevSnapSun = cache.shadowLastSnapSunDir;
  if (prevSnapSun) {
    const sunDotSnap =
      prevSnapSun[0] * snx + prevSnapSun[1] * sny + prevSnapSun[2] * snz;
    // Only bump the hard snap epoch on large discontinuous sun jumps (> ~16 deg,
    // e.g. preset change or manual timeline scrub). Continuous 600x-3600x
    // playback advances shadowLastSnapSunDir every ~120 ms (~1.8 deg -> dot=0.9995)
    // so all 4 shadow maps never stampede on the same frame.
    if (sunDotSnap < 0.96) {
      cache.shadowSnapEpoch = (cache.shadowSnapEpoch ?? 0) + 1;
    }
  }
  const shadowKey =
    `${planetaryShadowMode ? 1 : 0}|${Math.round(cpx / posStep)}|${Math.round(cpy / posStep)}|${Math.round(cpz / posStep)}|` +
    `${cache.shadowSnapEpoch ?? 0}|` +
    `${Math.round((config.cloudCoverage ?? 0.5) * 100)}|` +
    `${Math.round((config.cloudDensity ?? 0.3) * 100)}|` +
    `${Math.round((config.cloudLayerBottom ?? 1500) / 50)}|` +
    `${Math.round((config.cloudLayerTop ?? 4000) / 50)}|` +
    `${(config as Record<string, unknown>).cloudMultiDeck === true ? 1 : 0}|` +
    `${stormKey}|`;
  const shadowWindAdv =
    (config.cloudWindSpeed ?? 15.0) * (cache.uniformData[35] ?? 0.0);
  const shadowFullKey =
    `${shadowKey}${Math.round(sdx * 200)}|${Math.round(sdy * 200)}|${Math.round(sdz * 200)}|` +
    `${cache.weatherContentVersion}|${Math.round(shadowWindAdv / 30)}`;
  const shadowRefreshMs = planetaryShadowMode ? 500.0 : 220.0;
  const weatherBusyThisFrame =
    typeof frameState.frameNumber === "number" &&
    cache.weatherDispatchedFrame === frameState.frameNumber;
  const staticMatched =
    cache.shadowLastRenderKey !== undefined &&
    cache.shadowLastRenderKey.startsWith(shadowKey);
  const shadowCanReuse =
    cache.shadowView !== null &&
    cache.shadowLastRenderKey !== undefined &&
    (cache.shadowLastRenderKey === shadowFullKey ||
      (staticMatched &&
        ((typeof cache.shadowLastRenderTimeMs === "number" &&
          shadowNowMs - cache.shadowLastRenderTimeMs < shadowRefreshMs) ||
          weatherBusyThisFrame)));
  let frameOk: boolean;
  if (shadowCanReuse) {
    frameOk = true;
    cache.shadowAbsorption = 0.04;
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
    cache.shadowUniformData[19] = useFastPlanetaryWeatherShadow
      ? 1.0
      : CLOUD_SHADOW_LIGHT_STEPS;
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
    if (frameOk) {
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

  if (config.cloudShadowCascades === true) {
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
            ? 1.0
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
