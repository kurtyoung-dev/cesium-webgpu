import type { CloudSpatialProxyReaderOptions } from "./WebGPUCloudSpatialProxyQuery.js";

// Copy only the known proxy namespace; Query rejects unrelated config keys.
export function cloudSpatialProxyRootOptions(
  config: Readonly<CloudSpatialProxyReaderOptions>,
): Readonly<CloudSpatialProxyReaderOptions> {
  return Object.freeze({
    cloudSpatialHlod: config.cloudSpatialHlod === true,
    cloudSpatialProxyFormedMoments:
      config.cloudSpatialProxyFormedMoments === true,
    cloudSpatialProxyFormedDomain: config.cloudSpatialProxyFormedDomain,
    cloudSpatialImpostor: config.cloudSpatialImpostor === true,
    cloudSpatialProxyJointDecks: config.cloudSpatialProxyJointDecks === true,
    cloudSpatialProxyWidth: config.cloudSpatialProxyWidth ?? 256,
    cloudSpatialProxyHeightSamples: config.cloudSpatialProxyHeightSamples ?? 8,
    cloudSpatialProxyRowsPerFrame: config.cloudSpatialProxyRowsPerFrame ?? 8,
    cloudSpatialProxyHlodSteps: config.cloudSpatialProxyHlodSteps ?? 4,
    cloudSpatialProxyMinDistance: config.cloudSpatialProxyMinDistance ?? 100000,
    cloudSpatialProxyImpostorRatio: config.cloudSpatialProxyImpostorRatio ?? 4,
  });
}

/** Rejects unsupported proxy modes before a namespace snapshot can discard them. @private */
export function cloudSpatialProxyUnsupportedRequest(config: object): boolean {
  const values = config as Record<string, unknown>;
  return [
    "cloudSpatialProxyRegional",
    "cloudSpatialProxyProfiles",
    "cloudSpatialProxyResidency",
    "cloudSpatialProxyLevels",
    "cloudSpatialProxyPages",
    "cloudSpatialProxyGlobalCoverage",
    "cloudSpatialProxyFormations",
  ].some((name) => values[name] !== undefined && values[name] !== false);
}
