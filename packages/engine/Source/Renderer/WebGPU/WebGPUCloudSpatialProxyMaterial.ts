import { cloudDensityCacheMaterialSlots } from "./WebGPUCloudDensityCache.js";
import {
  writeCloudDensityOriginPhases,
  writeCloudMorphologyOriginHighLow,
} from "./WebGPUCloudDensityDomain.js";
import {
  CLOUD_QF_NOISE_BAKED,
  CLOUD_QF_MULTI_DECK,
  CLOUD_QF_HIGH_PRECISION,
  CLOUD_QF_PLANET_DENSITY,
} from "./WebGPUCloudTierPresets.js";
import type {
  CloudSpatialProxyOptions,
  CloudSpatialTriple,
} from "./WebGPUCloudSpatialProxyTypes.js";

export const cloudSpatialProxyDensityFlags =
  CLOUD_QF_NOISE_BAKED |
  CLOUD_QF_MULTI_DECK |
  CLOUD_QF_HIGH_PRECISION |
  CLOUD_QF_PLANET_DENSITY;

const materialSlots = Object.freeze([
  ...new Set([
    ...cloudDensityCacheMaterialSlots,
    72,
    103,
    140,
    141,
    142,
    143,
    171,
    175,
    176,
    177,
    178,
    179,
  ]),
]);

export function cloudSpatialProxyMaterialKey(
  data: Float32Array,
  formed = false,
): number[] {
  const key = materialSlots.map((index) =>
    index === 74 ? data[index] & cloudSpatialProxyDensityFlags : data[index],
  );
  // Formed columns evaluate the actual detailed camera and noise coordinates.
  if (formed) {
    key.push(...data.slice(120, 128), ...data.slice(148, 168));
  }
  return key;
}

export function packCloudSpatialProxyMaterial(
  data: Float32Array,
  wind: CloudSpatialTriple,
  formed = false,
): Float32Array {
  const result = data.slice();
  result[74] &= cloudSpatialProxyDensityFlags;
  if (formed) {
    return result;
  }
  result.fill(0, 120, 128);
  writeCloudDensityOriginPhases(
    result,
    148,
    wind[0],
    wind[1],
    wind[2],
    data[96],
  );
  writeCloudMorphologyOriginHighLow(
    result,
    160,
    wind[0],
    wind[1],
    wind[2],
    0,
    0,
    0,
    0,
  );
  return result;
}

export function cloudSpatialProxyWidth(
  options: CloudSpatialProxyOptions,
): number {
  return [128, 256, 512, 1024].includes(options.cloudSpatialProxyWidth ?? 0)
    ? options.cloudSpatialProxyWidth!
    : 256;
}

export function cloudSpatialProxyHeightSamples(
  options: CloudSpatialProxyOptions,
): number {
  return options.cloudSpatialProxyHeightSamples === 4
    ? 4
    : options.cloudSpatialProxyHeightSamples === 16
      ? 16
      : 8;
}

export function cloudSpatialProxyRows(
  options: CloudSpatialProxyOptions,
  height: number,
): number {
  const rows = options.cloudSpatialProxyRowsPerFrame ?? 8;
  return Math.max(
    1,
    Math.min(height, Number.isFinite(rows) ? Math.floor(rows) : 8),
  );
}
