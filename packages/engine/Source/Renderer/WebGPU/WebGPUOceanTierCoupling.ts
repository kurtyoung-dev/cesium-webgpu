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
    cdlodEnabled: primitive._cdlodEnabled === true,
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
      pressureHpa: 1013.25,
      pressureGradientHpaPer100Km: 0.0,
      stormSurgeMeters: 0.0,
      cloudCoverage: 0.0,
      precipitationRate: 0.0,
      gustVariance: 0.0,
      effectiveDirectionalSpreadExponent: 2.0,
      gustFoamMultiplier: 1.0,
      jonswapFetchMeters: 80000.0,
      jonswapGamma: 3.3,
      smallWaveMultiplier: 1.0,
      rainSurfaceRoughnessBoost: 0.0,
      cloudTransmittance: 1.0,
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
