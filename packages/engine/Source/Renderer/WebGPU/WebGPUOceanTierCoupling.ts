/// <reference types="@webgpu/types" />
/**
 * Tier-selection, synoptic wind/bathymetry coupling, and opt-in
 * `HydrographyMaskPyramid` bridge for {@link WebGPUOceanRenderer}.
 *
 * Keeps default `OceanSurfacePrimitive` draws byte-identical when
 * `enableTierCoupling` is unset (`false`) while publishing active tier
 * metadata and coupling synoptic/hydrography signals when opted in.
 *
 * @module Renderer/WebGPU/WebGPUOceanTierCoupling
 */

import { Cartographic, Ellipsoid } from "@cesium/core";
import type FrameState from "../../Scene/FrameState.js";
import {
  shouldBypassHeuristicWaterMask,
  type HydrographyPyramidTile,
} from "../../Scene/HydrographyMaskPyramid.js";
import {
  coupleSynopticWindAndBathymetry,
  packUnifiedWaveState,
  resolveActiveWaterTier,
  UNIFIED_WAVE_UNIFORM_FLOATS,
  type UnifiedWaveState,
} from "../../Scene/WaterTierContract.js";

const MAX_HYDRO_DEPTH_M = 5000.0;

export interface OceanTierPrimitiveView {
  readonly enableTierCoupling?: boolean;
  readonly _cdlodEnabled?: boolean;
  readonly wholeEarthCdlod?: boolean;
  readonly _wholeEarthCdlod?: boolean;
  readonly _effectiveWholeEarthCdlod?: boolean;
  readonly _planarOceanEnabled?: boolean;
  readonly _enhancedOceanEnabled?: boolean;
  readonly _shallowSweEnabled?: boolean;
  readonly _inlandClipmapActive?: boolean;
  readonly _cameraSubmergedDepthM?: number;
  readonly _bathymetryDepthM?: number;
  readonly _windSpeed?: number;
  readonly _windDirX?: number;
  readonly _windDirZ?: number;
  readonly _foamStrength?: number;
  readonly _celestialResolvedRoughness?: number;
  readonly _synopticState?: {
    readonly pressureHpa?: number;
    readonly pressureGradientHpaPer100Km?: number;
    readonly stormSurgeMeters?: number;
    readonly cloudCoverage?: number;
    readonly precipitationRate?: number;
    readonly gustVariance?: number;
    readonly effectiveDirectionalSpreadExponent?: number;
    readonly gustFoamMultiplier?: number;
    readonly jonswapFetchMeters?: number;
    readonly jonswapGamma?: number;
    readonly smallWaveMultiplier?: number;
    readonly rainSurfaceRoughnessBoost?: number;
    readonly cloudTransmittance?: number;
  };
  readonly hydrographyTile?: HydrographyPyramidTile | null;
  _windSpeedMutable?: number;
  _activeWaterTierId?: number;
  _activeWaterTierName?: string;
  _unifiedWaveState?: UnifiedWaveState;
  _unifiedWaveUniforms?: Float32Array;
  _hydrographyBypassHeuristic?: boolean;
  _ssrWeight?: number;
  _envMapWeight?: number;
}

const scratchCartographic = new Cartographic();

export interface OceanTierCouplingOutcome {
  readonly tierId: number;
  readonly tierName: string;
  readonly coupled: boolean;
  readonly bypassHeuristicWaterMask: boolean;
}

/**
 * Resolves the active water tier for the frame and applies opt-in synoptic /
 * bathymetry / hydrography coupling when `primitive.enableTierCoupling === true`.
 */
export function applyOceanTierCoupling(
  primitive: OceanTierPrimitiveView,
  frameState: FrameState,
): OceanTierCouplingOutcome {
  let eyeHeightMeters = 25.0;
  const camPos = frameState?.camera?.positionWC;
  if (camPos) {
    const carto = Ellipsoid.WGS84.cartesianToCartographic(
      camPos,
      scratchCartographic,
    );
    if (carto && Number.isFinite(carto.height)) {
      eyeHeightMeters = Math.max(0.0, carto.height);
    }
  }

  const bypassHeuristicWaterMask = shouldBypassHeuristicWaterMask(
    primitive.hydrographyTile,
  );
  const waterDepthMeters =
    bypassHeuristicWaterMask &&
    primitive.hydrographyTile &&
    primitive.hydrographyTile.meanDepthMeters > 0
      ? Math.min(MAX_HYDRO_DEPTH_M, primitive.hydrographyTile.meanDepthMeters)
      : (primitive._bathymetryDepthM ?? 120.0);

  const tier = resolveActiveWaterTier({
    eyeHeightMeters,
    cdlodEnabled:
      primitive._cdlodEnabled === true ||
      primitive._effectiveWholeEarthCdlod === true ||
      primitive._wholeEarthCdlod === true ||
      primitive.wholeEarthCdlod === true,
    planarOceanEnabled: primitive._planarOceanEnabled === true,
    enhancedOceanEnabled: primitive._enhancedOceanEnabled !== false,
    shallowSweActive: primitive._shallowSweEnabled === true,
    inlandClipmapActive:
      primitive._inlandClipmapActive === true || bypassHeuristicWaterMask,
    submergedDepthMeters: primitive._cameraSubmergedDepthM ?? 0.0,
    waterDepthMeters,
  });

  primitive._activeWaterTierId = tier.id;
  primitive._activeWaterTierName = tier.name;
  primitive._hydrographyBypassHeuristic = bypassHeuristicWaterMask;

  if (primitive.enableTierCoupling !== true) {
    return {
      tierId: tier.id,
      tierName: tier.name,
      coupled: false,
      bypassHeuristicWaterMask,
    };
  }

  const camCarto = (
    frameState?.camera as {
      positionCartographic?: { longitude?: number; latitude?: number };
    }
  )?.positionCartographic;
  const wx = primitive._windDirX ?? 1.0;
  const wz = primitive._windDirZ ?? 0.0;
  const wspd = Math.max(0.0, primitive._windSpeed ?? 6.0);
  const syn = primitive._synopticState;
  const state = coupleSynopticWindAndBathymetry({
    longitudeRad: camCarto?.longitude ?? 0.0,
    latitudeRad: camCarto?.latitude ?? 0.0,
    eyeHeightMeters,
    waterDepthMeters,
    waterRoughness: primitive._celestialResolvedRoughness ?? 0.08,
    synopticState: {
      longitudeRad: camCarto?.longitude ?? 0.0,
      latitudeRad: camCarto?.latitude ?? 0.0,
      windU: wx * wspd,
      windV: wz * wspd,
      windSpeed: wspd,
      windHeadingRad: Math.atan2(wz, wx),
      windDirX: wx,
      windDirZ: wz,
      pressureHpa: syn?.pressureHpa ?? 1013.25,
      pressureGradientHpaPer100Km: syn?.pressureGradientHpaPer100Km ?? 0.0,
      stormSurgeMeters: syn?.stormSurgeMeters ?? 0.0,
      cloudCoverage: syn?.cloudCoverage ?? 0.0,
      precipitationRate: syn?.precipitationRate ?? 0.0,
      gustVariance: syn?.gustVariance ?? 0.0,
      effectiveDirectionalSpreadExponent:
        syn?.effectiveDirectionalSpreadExponent ?? 2.0,
      gustFoamMultiplier: syn?.gustFoamMultiplier ?? 1.0,
      jonswapFetchMeters: syn?.jonswapFetchMeters ?? 80000.0,
      jonswapGamma: syn?.jonswapGamma ?? 3.3,
      smallWaveMultiplier: syn?.smallWaveMultiplier ?? 1.0,
      rainSurfaceRoughnessBoost: syn?.rainSurfaceRoughnessBoost ?? 0.0,
      cloudTransmittance: syn?.cloudTransmittance ?? 1.0,
    },
  });
  primitive._unifiedWaveState = state;
  primitive._unifiedWaveUniforms ??= new Float32Array(
    UNIFIED_WAVE_UNIFORM_FLOATS,
  );
  packUnifiedWaveState(state, primitive._unifiedWaveUniforms, 0);
  primitive._ssrWeight = state.ssrWeight;
  primitive._envMapWeight = state.envMapWeight;

  return {
    tierId: state.tierId,
    tierName: tier.name,
    coupled: true,
    bypassHeuristicWaterMask,
  };
}

/**
 * Packs `enableTierCoupling` GPU reflection weights into `ocean.cascadeLengths.w`.
 * Returns `fallbackCascadeCount` (+3) untouched when coupling is disabled so
 * default draws stay byte-identical; when enabled, encodes a negative sentinel
 * `-(1 + round(envW*100)*0.0099 + round(ssrW*100)*2)` decoded in `OceanSurface.wgsl`.
 */
export function packOceanTierCouplingUniform(
  primitive: OceanTierPrimitiveView,
  fallbackCascadeCount: number,
): number {
  if (primitive.enableTierCoupling !== true) {
    return fallbackCascadeCount;
  }
  const envW = Math.max(0.0, Math.min(1.0, primitive._envMapWeight ?? 0.5));
  const ssrW = Math.max(0.0, Math.min(1.0, primitive._ssrWeight ?? 0.5));
  return -(
    1.0 +
    Math.round(envW * 100.0) * 0.0099 +
    Math.round(ssrW * 100.0) * 2.0
  );
}

/**
 * Decodes `packOceanTierCouplingUniform` identically to `OceanSurface.wgsl`.
 */
export function decodeOceanTierCouplingUniform(lane: number): {
  active: boolean;
  ssrWeight: number;
  envMapWeight: number;
} {
  if (!(lane < -0.5)) {
    return { active: false, ssrWeight: 0.0, envMapWeight: 0.0 };
  }
  const packed = -lane - 1.0;
  const ssrBucket = Math.floor(packed * 0.5);
  const ssrWeight = Math.max(0.0, Math.min(1.0, ssrBucket * 0.01));
  const envMapWeight = Math.max(
    0.0,
    Math.min(1.0, (packed - ssrBucket * 2.0) / 0.99),
  );
  return { active: true, ssrWeight, envMapWeight };
}
