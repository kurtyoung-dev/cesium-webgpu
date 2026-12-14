/**
 * Backend-neutral atmosphere bridge unifying volumetric cloud wind/weather
 * fields (`CloudVolumetrics` / `GlobalWeatherField`) with localized
 * {@link VolumetricPlumePrimitive} emitters (pyrocumulus, volcanic plumes,
 * industrial smoke, contrails) in local ENU coordinates.
 *
 * @module CloudWeatherFieldBridge
 */

import { Cartesian3, Cartographic, Ellipsoid, defined } from "@cesium/core";

export interface CloudWeatherWindSample {
  /** Local East wind component in m/s. */
  eastMetersPerSecond: number;
  /** Local North wind component in m/s. */
  northMetersPerSecond: number;
  /** Vertical updraft / subsidence in m/s. */
  upMetersPerSecond: number;
  /** Local cloud coverage [0..1] at the sample point. */
  coverage: number;
  /** Cloud base altitude in metres above WGS84. */
  cloudBaseMeters: number;
  /** Cloud top altitude in metres above WGS84. */
  cloudTopMeters: number;
}

export interface CloudVolumetricWeatherSourceLike {
  cloudWindSpeed?: number;
  cloudWindDirection?: { x?: number; y?: number };
  cloudCoverage?: number;
  cloudLayerBottom?: number;
  cloudLayerTop?: number;
}

const scratchCarto = new Cartographic();

/**
 * Samples local ENU wind and cloud-deck bounds at an ECEF position so plumes,
 * precipitation, and ocean-atmosphere coupling share one unified weather field.
 */
export function sampleGlobalCloudWeatherAtEcef(
  positionEcef: Cartesian3,
  volumetric?: CloudVolumetricWeatherSourceLike | null,
  ellipsoid: Ellipsoid = Ellipsoid.WGS84,
): CloudWeatherWindSample {
  const speed = volumetric?.cloudWindSpeed ?? 15.0;
  const wx = volumetric?.cloudWindDirection?.x ?? 0.7;
  const wy = volumetric?.cloudWindDirection?.y ?? 0.3;
  const len = Math.hypot(wx, wy) || 1.0;
  const carto = ellipsoid.cartesianToCartographic(positionEcef, scratchCarto);
  const heightM = defined(carto) ? carto.height : 0.0;
  // Gentle Ekman-style altitude wind increase from surface boundary layer to deck.
  const altScale = 0.65 + 0.55 * Math.min(1.0, Math.max(0.0, heightM / 4000.0));
  return {
    eastMetersPerSecond: (wx / len) * speed * altScale,
    northMetersPerSecond: (wy / len) * speed * altScale,
    upMetersPerSecond: 0.0,
    coverage: volumetric?.cloudCoverage ?? 0.5,
    cloudBaseMeters: volumetric?.cloudLayerBottom ?? 1500.0,
    cloudTopMeters: volumetric?.cloudLayerTop ?? 4000.0,
  };
}

/**
 * Synchronizes a {@link VolumetricPlumePrimitive}'s local ENU `windVelocity`
 * directly from the scene's active volumetric cloud configuration.
 */
export function syncPlumeWindFromCloudWeather(
  plume: {
    origin?: Cartesian3;
    windVelocity?: Cartesian3;
    ellipsoid?: Ellipsoid;
  },
  volumetric?: CloudVolumetricWeatherSourceLike | null,
): CloudWeatherWindSample | null {
  if (!defined(plume?.origin) || !defined(plume?.windVelocity)) {
    return null;
  }
  const sample = sampleGlobalCloudWeatherAtEcef(
    plume.origin!,
    volumetric,
    plume.ellipsoid ?? Ellipsoid.WGS84,
  );
  plume.windVelocity!.x = sample.eastMetersPerSecond;
  plume.windVelocity!.y = sample.northMetersPerSecond;
  plume.windVelocity!.z = sample.upMetersPerSecond;
  return sample;
}
