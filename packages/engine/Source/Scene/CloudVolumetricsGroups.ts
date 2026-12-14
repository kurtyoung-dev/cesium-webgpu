/**
 * Structured 4-group configuration façade (`layer`, `weather`, `lighting`,
 * `quality`, plus `storms` slot) for {@link CloudVolumetrics}.
 *
 * Installed as non-enumerable properties so flat config spreads
 * (`{ ...collection.volumetric }`) remain 100% flat and backward-compatible
 * with every existing `cloud*` property and uniform packer.
 *
 * @module CloudVolumetricsGroups
 * @private
 */

import {
  CloudStormRegistry,
  type CloudStormOptions,
} from "./CloudStormRegistry.js";

export interface CloudVolumetricsHost {
  enabled: boolean;
  cloudCoverage: number;
  cloudLayerBottom: number;
  cloudLayerTop: number;
  cloudDensity: number;
  cloudPuffSize: number;
  cloudType: number;
  cloudMultiDeck?: boolean;
  cloudWindSpeed: number;
  cloudWindDirection: { x: number; y: number };
  cloudWeatherMap: boolean;
  cloudWeatherStrength: number;
  cloudWeatherChannelStrength: number;
  cloudWeatherWorkers: boolean;
  cloudWeatherSeed: string | number;
  cloudGeographicWind: boolean;
  cloudSilverLiningIntensity: number;
  cloudPhaseForwardG: number;
  cloudPhaseBackG: number;
  cloudPhaseBlend: number;
  cloudAmbientIntensity: number;
  cloudAerialStrength: number;
  cloudExposure: number;
  cloudMsDecayScatter: number;
  cloudMsDecayExtinction: number;
  cloudMsDecayPhase: number;
  cloudCastShadows: boolean;
  cloudShadowCascades: boolean;
  cloudContributesIBL: boolean;
  cloudVolumetricQuality: string;
  cloudQuality: number;
  cloudErosionStrength?: number;
  cloudHighPrecision?: boolean;
  [key: string]: unknown;
}

export interface CloudVolumetricGroupOptions {
  layer?: Partial<{
    enabled: boolean;
    coverage: number;
    bottom: number;
    top: number;
    density: number;
    puffSize: number;
    cloudType: number;
    multiDeck: boolean;
    cirrusCoverage: number | undefined;
    cirrusDensity: number;
    cirrusBottom: number;
    cirrusTop: number;
  }>;
  weather?: Partial<{
    windSpeed: number;
    windDirection: { x: number; y: number };
    weatherMap: boolean;
    weatherStrength: number;
    channelStrength: number;
    workers: boolean;
    seed: string | number;
    geographicWind: boolean;
  }>;
  lighting?: Partial<{
    silverLining: number;
    phaseForwardG: number;
    phaseBackG: number;
    phaseBlend: number;
    ambientIntensity: number;
    aerialStrength: number;
    exposure: number;
    msDecayScatter: number;
    msDecayExtinction: number;
    msDecayPhase: number;
    castShadows: boolean;
    shadowCascades: boolean;
    contributesIBL: boolean;
  }>;
  quality?: Partial<{
    preset: string;
    rawSteps: number;
    erosionStrength: number | undefined;
    highPrecision: boolean;
  }>;
  storms?: unknown[];
}

export function installCloudVolumetricGroups(
  host: CloudVolumetricsHost,
  options: CloudVolumetricGroupOptions = {},
): void {
  const layer = {
    get enabled() {
      return host.enabled;
    },
    set enabled(v: boolean) {
      host.enabled = v;
    },
    get coverage() {
      return host.cloudCoverage;
    },
    set coverage(v: number) {
      host.cloudCoverage = v;
    },
    get bottom() {
      return host.cloudLayerBottom;
    },
    set bottom(v: number) {
      host.cloudLayerBottom = v;
    },
    get top() {
      return host.cloudLayerTop;
    },
    set top(v: number) {
      host.cloudLayerTop = v;
    },
    get density() {
      return host.cloudDensity;
    },
    set density(v: number) {
      host.cloudDensity = v;
    },
    get puffSize() {
      return host.cloudPuffSize;
    },
    set puffSize(v: number) {
      host.cloudPuffSize = v;
    },
    get cloudType() {
      return host.cloudType;
    },
    set cloudType(v: number) {
      host.cloudType = v;
    },
    get multiDeck() {
      return host.cloudMultiDeck === true;
    },
    set multiDeck(v: boolean) {
      host.cloudMultiDeck = v;
    },
    get cirrusCoverage() {
      return host.cloudCirrusCoverage as number | undefined;
    },
    set cirrusCoverage(v: number | undefined) {
      host.cloudCirrusCoverage = v;
    },
    get cirrusDensity() {
      return (host.cloudCirrusDensity as number) ?? 0.55;
    },
    set cirrusDensity(v: number) {
      host.cloudCirrusDensity = v;
    },
    get cirrusBottom() {
      return (host.cloudCirrusBottom as number) ?? 8500.0;
    },
    set cirrusBottom(v: number) {
      host.cloudCirrusBottom = v;
    },
    get cirrusTop() {
      return (host.cloudCirrusTop as number) ?? 13500.0;
    },
    set cirrusTop(v: number) {
      host.cloudCirrusTop = v;
    },
  };

  const weather = {
    get windSpeed() {
      return host.cloudWindSpeed;
    },
    set windSpeed(v: number) {
      host.cloudWindSpeed = v;
    },
    get windDirection() {
      return host.cloudWindDirection;
    },
    set windDirection(v: { x: number; y: number }) {
      host.cloudWindDirection = { x: v?.x ?? 0.0, y: v?.y ?? 0.0 };
    },
    get weatherMap() {
      return host.cloudWeatherMap;
    },
    set weatherMap(v: boolean) {
      host.cloudWeatherMap = v;
    },
    get weatherStrength() {
      return host.cloudWeatherStrength;
    },
    set weatherStrength(v: number) {
      host.cloudWeatherStrength = v;
    },
    get channelStrength() {
      return host.cloudWeatherChannelStrength;
    },
    set channelStrength(v: number) {
      host.cloudWeatherChannelStrength = v;
    },
    get workers() {
      return host.cloudWeatherWorkers;
    },
    set workers(v: boolean) {
      host.cloudWeatherWorkers = v;
    },
    get seed() {
      return host.cloudWeatherSeed;
    },
    set seed(v: string | number) {
      host.cloudWeatherSeed = v;
    },
    get geographicWind() {
      return host.cloudGeographicWind;
    },
    set geographicWind(v: boolean) {
      host.cloudGeographicWind = v;
    },
  };

  const lighting = {
    get silverLining() {
      return host.cloudSilverLiningIntensity;
    },
    set silverLining(v: number) {
      host.cloudSilverLiningIntensity = v;
    },
    get phaseForwardG() {
      return host.cloudPhaseForwardG;
    },
    set phaseForwardG(v: number) {
      host.cloudPhaseForwardG = v;
    },
    get phaseBackG() {
      return host.cloudPhaseBackG;
    },
    set phaseBackG(v: number) {
      host.cloudPhaseBackG = v;
    },
    get phaseBlend() {
      return host.cloudPhaseBlend;
    },
    set phaseBlend(v: number) {
      host.cloudPhaseBlend = v;
    },
    get ambientIntensity() {
      return host.cloudAmbientIntensity;
    },
    set ambientIntensity(v: number) {
      host.cloudAmbientIntensity = v;
    },
    get aerialStrength() {
      return host.cloudAerialStrength;
    },
    set aerialStrength(v: number) {
      host.cloudAerialStrength = v;
    },
    get exposure() {
      return host.cloudExposure;
    },
    set exposure(v: number) {
      host.cloudExposure = v;
    },
    get msDecayScatter() {
      return host.cloudMsDecayScatter;
    },
    set msDecayScatter(v: number) {
      host.cloudMsDecayScatter = v;
    },
    get msDecayExtinction() {
      return host.cloudMsDecayExtinction;
    },
    set msDecayExtinction(v: number) {
      host.cloudMsDecayExtinction = v;
    },
    get msDecayPhase() {
      return host.cloudMsDecayPhase;
    },
    set msDecayPhase(v: number) {
      host.cloudMsDecayPhase = v;
    },
    get castShadows() {
      return host.cloudCastShadows;
    },
    set castShadows(v: boolean) {
      host.cloudCastShadows = v;
    },
    get shadowCascades() {
      return host.cloudShadowCascades;
    },
    set shadowCascades(v: boolean) {
      host.cloudShadowCascades = v;
    },
    get contributesIBL() {
      return host.cloudContributesIBL;
    },
    set contributesIBL(v: boolean) {
      host.cloudContributesIBL = v;
    },
  };

  const quality = {
    get preset() {
      return host.cloudVolumetricQuality;
    },
    set preset(v: string) {
      host.cloudVolumetricQuality = v;
    },
    get rawSteps() {
      return host.cloudQuality;
    },
    set rawSteps(v: number) {
      host.cloudQuality = v;
    },
    get erosionStrength() {
      return host.cloudErosionStrength;
    },
    set erosionStrength(v: number | undefined) {
      host.cloudErosionStrength = v;
    },
    get highPrecision() {
      return host.cloudHighPrecision !== false;
    },
    set highPrecision(v: boolean) {
      host.cloudHighPrecision = v;
    },
  };

  if (options.layer) {
    Object.assign(layer, options.layer);
  }
  if (options.weather) {
    Object.assign(weather, options.weather);
  }
  if (options.lighting) {
    Object.assign(lighting, options.lighting);
  }
  if (options.quality) {
    Object.assign(quality, options.quality);
  }

  const stormRegistry = new CloudStormRegistry();
  if (Array.isArray(options.storms)) {
    for (const s of options.storms) {
      if (s && typeof s === "object") {
        stormRegistry.add(s as CloudStormOptions);
      }
    }
  }

  for (const [name, value] of [
    ["layer", layer],
    ["weather", weather],
    ["lighting", lighting],
    ["quality", quality],
    ["storms", stormRegistry],
  ] as const) {
    Object.defineProperty(host, name, {
      value,
      enumerable: false,
      writable: false,
      configurable: true,
    });
  }
}
