/**
 * Unified WebGPU ocean type definitions and cross-tier contract re-exports.
 *
 * Bridges the backend-agnostic `Scene/WaterTierContract` definitions with the
 * WebGPU ocean compute/draw structures (`OceanIfftKernel`, `OceanDrawState`,
 * `OceanCache`) so shaders and passes consume one canonical contract.
 *
 * @module Renderer/WebGPU/WebGPUOceanTypes
 */

export {
  computeSsrEnvMapHandover,
  coupleSynopticWindAndBathymetry,
  DEFAULT_WATER_SSR_REACH_METERS,
  packUnifiedWaveState,
  resolveActiveWaterTier,
  SSR_ENV_HANDOVER_END_ALTITUDE_M,
  SSR_ENV_HANDOVER_START_ALTITUDE_M,
  UNIFIED_WAVE_UNIFORM_FLOATS,
  WATER_TIER_CATALOG,
  WATER_TIER_COUNT,
  WATER_TIER_IDS,
  type SsrEnvMapHandover,
  type UnifiedWaveCouplingInput,
  type UnifiedWaveState,
  type WaterTierDescriptor,
  type WaterTierId,
  type WaterTierName,
  type WaterTierResolutionInput,
} from "../../Scene/WaterTierContract.js";

export {
  getOceanShaderModuleCache,
  resolveOceanIfftKernel,
  type OceanCache,
  type OceanDrawState,
  type OceanIfftKernel,
} from "./WebGPUOceanComputeChain.js";

export interface WebGPUOceanReflectionParams {
  eyeHeightMeters: number;
  waterRoughness?: number;
  maxSsrReachMeters?: number;
  hasDynamicEnvProbe?: boolean;
}
