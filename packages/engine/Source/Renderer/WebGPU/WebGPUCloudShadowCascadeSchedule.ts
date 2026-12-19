/// <reference types="@webgpu/types" />
/**
 * Shared cloud shadow map and staggered, non-clearing cascade scheduler for
 * {@link WebGPUCloudShadowDispatch}.
 *
 * Renders all 3 cascades on initialization with `loadOp: "clear"`, then reuses
 * unchanged cascades across frames using `loadOp: "load"` and refreshes only
 * dirty cascades on staggered intervals (near 120 ms, mid 360 ms, far 900 ms).
 *
 * @module WebGPUCloudShadowCascadeSchedule
 * @private
 */
import {
  CLOUD_SHADOW_CASCADE_COUNT,
  WGS84_EQUATORIAL_RADIUS,
  WGS84_POLAR_RADIUS,
  type CloudCache,
} from "./WebGPUCloudCacheTypes.js";
import {
  ShaderDefineExt,
  ShaderDefineExt2,
  ShaderDefineHi,
} from "./WebGPUShaderDefines.js";
import {
  CLOUD_QF_HIGH_PRECISION,
  CLOUD_QF_MULTI_DECK,
  CLOUD_QF_NOISE_BAKED,
  CLOUD_QF_PLANET_DENSITY,
} from "./WebGPUCloudTierPresets.js";

/** Height interval integrated by the selected shadow shader. @private */
export function cloudShadowReceiverBounds(cache: CloudCache): {
  shadowBottomMeters: number;
  shadowTopMeters: number;
} {
  // Mirror cloudShadowMain's selected program, including the packed weather
  // transition. Population columns use their own shell before storm expansion.
  const u = cache.uniformData;
  const selected = cache.selectedMarchDefinesHi;
  const populations =
    (selected & ShaderDefineHi.CLOUD_WEATHER_POPULATIONS) !== 0;
  const vertical = (selected & ShaderDefineHi.CLOUD_WEATHER_VERTICAL) !== 0;
  let shadowBottomMeters = vertical ? u[114] : u[40];
  let shadowTopMeters = vertical ? u[115] : u[41];
  if (populations) {
    shadowBottomMeters = Math.min(u[114], u[116], u[118]);
    shadowTopMeters = Math.max(u[115], u[117], u[119]);
  } else if (
    cache.toroidalClipmap &&
    ((cache.selectedMarchDefinesExt2 ?? 0) &
      ShaderDefineExt2.CLOUD_TOROIDAL_CLIPMAP) !==
      0
  ) {
    shadowBottomMeters = Math.min(
      shadowBottomMeters,
      cache.toroidalClipmap.expandedBaseMeters,
    );
    shadowTopMeters = Math.max(
      shadowTopMeters,
      cache.toroidalClipmap.expandedTopMeters,
    );
  }
  return { shadowBottomMeters, shadowTopMeters };
}

/** Plan the shared map before scheduling any optional cascade tiles. */
export function planCloudShadowMap(
  context: CesiumGraphicsContext,
  frameState: CesiumFrameState,
  cache: CloudCache,
  config: CloudVolumetricsConfig,
) {
  const us = frameState.context?.uniformState ?? context.uniformState;
  const camPos = frameState.camera?.positionWC;
  const sunDir = us?.sunDirectionWC ?? us?.sunDirectionEC;
  const cpx = camPos?.x ?? 0;
  const cpy = camPos?.y ?? 0;
  const cpz = camPos?.z ?? 0;
  const sdx = sunDir?.x ?? 0;
  const sdy = sunDir?.y ?? 1;
  const sdz = sunDir?.z ?? 0;
  const camR = Math.hypot(cpx, cpy, cpz);
  const rEllip =
    camR > 1.0
      ? camR /
        Math.hypot(
          cpx / WGS84_EQUATORIAL_RADIUS,
          cpy / WGS84_EQUATORIAL_RADIUS,
          cpz / WGS84_POLAR_RADIUS,
        )
      : WGS84_EQUATORIAL_RADIUS;
  const geodeticH = cache.uniformData[63];
  const camAltM =
    camR > 1.0 && Number.isFinite(geodeticH) && geodeticH > 0.0
      ? geodeticH
      : Math.max(0.0, camR - rEllip);
  const planetaryShadowMode = camAltM >= 200000.0;
  const stormKey = cache.toroidalClipmap?.stormShadowKey ?? "0:0";
  const noActiveStorms = stormKey.endsWith(":0");
  const weatherMapActive = (cache.uniformData[64] ?? 0.0) > 0.5;
  const useFastPlanetaryWeatherShadow =
    planetaryShadowMode && weatherMapActive && noActiveStorms;
  // The same column gates view and shadow. Spend two density samples on
  // a distant weather layer and keep full integration for hero storms.
  const grid = cache.toroidalClipmap?.uniformData;
  const gridBand = Math.round((grid?.[19] ?? 0) * 8);
  const pixelBand = Math.round(Math.log2(Math.max(120, grid?.[58] ?? 1)) * 4);
  const posStep = planetaryShadowMode ? 80000 : 150;
  const camDir = frameState.camera?.directionWC;
  const cdx = camDir?.x ?? 0;
  const cdy = camDir?.y ?? 0;
  const cdz = camDir?.z ?? 0;
  const dirKey = planetaryShadowMode
    ? `d=${Math.round(cdx * 16)},${Math.round(cdy * 16)},${Math.round(cdz * 16)}|`
    : "";
  const shadowNowMs =
    typeof performance !== "undefined" ? performance.now() : Date.now();
  const sunLen = Math.hypot(sdx, sdy, sdz);
  const snx = sunLen > 1e-6 ? sdx / sunLen : 0.0;
  const sny = sunLen > 1e-6 ? sdy / sunLen : 1.0;
  const snz = sunLen > 1e-6 ? sdz / sunLen : 0.0;
  let localSunUp = 1.0;
  if (camR > 1.0) {
    const invA2 = 1.0 / (WGS84_EQUATORIAL_RADIUS * WGS84_EQUATORIAL_RADIUS);
    const invB2 = 1.0 / (WGS84_POLAR_RADIUS * WGS84_POLAR_RADIUS);
    const nx = cpx * invA2,
      ny = cpy * invA2,
      nz = cpz * invB2;
    const nLen = Math.hypot(nx, ny, nz);
    if (nLen > 1e-18) {
      localSunUp = (nx * snx + ny * sny + nz * snz) / nLen;
    }
  }
  const nighttimeSkip = !planetaryShadowMode && localSunUp < -0.09;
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
  // A different page can use the same UTC, sun and parent weather.
  // Include selection so a fallback draw cannot certify its replacement.
  const regional = cache.regionalCoverageActive === true;
  const selectedRegional =
    (cache.selectedMarchDefinesExt &
      ShaderDefineExt.CLOUD_REGIONAL_WEATHER_COVERAGE) !==
    0;
  const coverageKey =
    regional || selectedRegional
      ? `r=${regional ? cache.regionalResources?.arrayUploads : 0}:${selectedRegional ? 1 : 0}|`
      : "";
  // An ordinary program can switch precision or decks without changing
  // modules. Both the main map and all cascade tiles use this prefix.
  const densityFlags =
    cache.uniformData[74] &
    (CLOUD_QF_NOISE_BAKED |
      CLOUD_QF_PLANET_DENSITY |
      CLOUD_QF_HIGH_PRECISION |
      CLOUD_QF_MULTI_DECK);
  // A moving local column can stop inside the old 30 m bucket. Preserve
  // its exact wind phase through reversals, even inside the refresh delay.
  // No change in phase means the texture can still be reused indefinitely.
  const windDistance = (config.cloudWindSpeed ?? 15.0) * cache.uniformData[35];
  const followWind =
    gridBand > 0 &&
    !planetaryShadowMode &&
    config.cloudShadowCascades !== true &&
    !regional &&
    !selectedRegional &&
    !cache.geographicWindRequested &&
    (config.cloudCoverage ?? 0.5) > 0;
  const localWind = followWind ? `w=${windDistance}|` : "|";
  const { shadowBottomMeters, shadowTopMeters } =
    cloudShadowReceiverBounds(cache);
  // A held clock can reuse a map indefinitely. Keep its receiver bounds and
  // every cascade in sync even when a layer moves less than 50 metres.
  // A stopped clock can hold the same time while the columns catch up.
  // Separate the limited map from the settled map even during the refresh
  // delay, while keeping normal pacing between consecutive limited frames.
  const limited = followWind && cache.toroidalClipmap?.columnWindLimited;
  const shadowKey =
    `${limited ? "limited|" : ""}${planetaryShadowMode ? 1 : 0}|${Math.round(cpx / posStep)}|${Math.round(cpy / posStep)}|${Math.round(cpz / posStep)}|${dirKey}` +
    `${cache.shadowSnapEpoch ?? 0}|` +
    `${Math.round((config.cloudCoverage ?? 0.5) * 100)}|` +
    `${Math.round((config.cloudDensity ?? 0.3) * 100)}|` +
    `${shadowBottomMeters}|${shadowTopMeters}|` +
    `${densityFlags}|` +
    `${weatherMapActive ? 1 : 0}|${cache.uniformData[65]}|${stormKey}|` +
    `${cache.uniformData[50]}|${cache.uniformData[48]}|${cache.uniformData[49]}|` +
    `${cache.toroidalClipmap?.columnHardShadowKey ?? ""}|${coverageKey}`;
  const coveragePhase = regional
    ? `|${cache.regionalPrepared?.temporalAlpha}`
    : "";
  const shadowFullKey =
    `${shadowKey}${cache.toroidalClipmap?.columnShadowKey ?? ""}|${localWind}` +
    `${Math.round(sdx * 200)}|${Math.round(sdy * 200)}|${Math.round(sdz * 200)}|` +
    `${cache.weatherContentVersion}|${followWind ? "" : Math.round(windDistance / 30)}|${gridBand}|${pixelBand}${coveragePhase}`;
  const shadowRefreshMs = planetaryShadowMode ? 75.0 : 220.0;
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
  return {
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
  };
}

export const CLOUD_SHADOW_CASCADE_INTERVALS_MS: readonly [
  number,
  number,
  number,
] = Object.freeze([120.0, 360.0, 900.0]);

export interface CloudShadowCascadePlan {
  readonly dirtyCascades: readonly number[];
  readonly clearAtlas: boolean;
  readonly reuseAll: boolean;
}

/**
 * Selects which cloud shadow cascades must be rendered on the current frame.
 * Guarantees a full clear + 3-cascade populate on initial creation or texture
 * recreation, and preserves untouched cascade viewports via `loadOp: "load"` on
 * incremental updates.
 */
export function planCloudShadowCascades(
  cache: CloudCache,
  staticKey: string,
  fullKey: string,
  nowMs: number,
  deferIncremental = false,
): CloudShadowCascadePlan {
  if (
    !cache.shadowCascadeInitialized ||
    !cache.shadowCascadeLastKeys ||
    !cache.shadowCascadeLastTimesMs
  ) {
    return {
      dirtyCascades: [0, 1, 2],
      clearAtlas: true,
      reuseAll: false,
    };
  }

  const hardDirty: number[] = [];
  const incDirty: number[] = [];
  for (let ci = 0; ci < CLOUD_SHADOW_CASCADE_COUNT; ci++) {
    const prevFull = cache.shadowCascadeLastKeys[ci];
    const prevTime = cache.shadowCascadeLastTimesMs[ci];
    if (prevFull === fullKey) {
      continue;
    }
    const staticUnchanged =
      typeof prevFull === "string" && prevFull.startsWith(staticKey);
    if (!staticUnchanged) {
      hardDirty.push(ci);
      continue;
    }
    const intervalMs = CLOUD_SHADOW_CASCADE_INTERVALS_MS[ci] ?? 360.0;
    if (nowMs - prevTime < intervalMs) {
      continue;
    }
    incDirty.push(ci);
  }

  if (hardDirty.length > 0) {
    const allDirty =
      incDirty.length > 0 ? [...hardDirty, ...incDirty] : hardDirty;
    return {
      dirtyCascades: allDirty,
      clearAtlas: false,
      reuseAll: false,
    };
  }

  if (incDirty.length === 0 || deferIncremental) {
    return {
      dirtyCascades: [],
      clearAtlas: false,
      reuseAll: true,
    };
  }

  // Incremental staggered refreshes cap to strictly 1 cascade per frame (picking
  // the most overdue ratio) so LCM multiples (120/360/900 ms) never stampede.
  let bestCi = incDirty[0];
  let bestRatio = -1.0;
  for (let i = 0; i < incDirty.length; i++) {
    const ci = incDirty[i];
    const intervalMs = CLOUD_SHADOW_CASCADE_INTERVALS_MS[ci] ?? 360.0;
    const ratio = (nowMs - cache.shadowCascadeLastTimesMs[ci]) / intervalMs;
    if (ratio > bestRatio) {
      bestRatio = ratio;
      bestCi = ci;
    }
  }
  return {
    dirtyCascades: [bestCi],
    clearAtlas: false,
    reuseAll: false,
  };
}

/**
 * Records completed cascade keys and timestamps strictly for the cascades
 * rendered this frame so untouched cascades keep their true staleness age.
 */
export function commitCloudShadowCascadeState(
  cache: CloudCache,
  renderedCascades: readonly number[],
  fullKey: string,
  nowMs: number,
): void {
  if (!cache.shadowCascadeLastKeys) {
    cache.shadowCascadeLastKeys = ["", "", ""];
  }
  if (!cache.shadowCascadeLastTimesMs) {
    cache.shadowCascadeLastTimesMs = [-1e9, -1e9, -1e9];
  }
  for (let i = 0; i < renderedCascades.length; i++) {
    const ci = renderedCascades[i];
    if (ci >= 0 && ci < CLOUD_SHADOW_CASCADE_COUNT) {
      cache.shadowCascadeLastKeys[ci] = fullKey;
      cache.shadowCascadeLastTimesMs[ci] = nowMs;
    }
  }
  cache.shadowCascadeInitialized = true;
}
