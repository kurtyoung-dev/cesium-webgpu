import { ShaderDefineHi, ShaderDefineExt } from "./WebGPUShaderDefines.js";
import {
  CLOUD_QF_MULTI_DECK,
  CLOUD_QF_NOISE_BAKED,
  CLOUD_QF_HIGH_PRECISION,
  CLOUD_QF_PLANET_DENSITY,
} from "./WebGPUCloudTierPresets.js";
import type {
  CloudSpatialProxyOptions,
  CloudSpatialProxyRequest,
} from "./WebGPUCloudSpatialProxyTypes.js";

export interface CloudSpatialProxyReaderOptions extends CloudSpatialProxyOptions {
  cloudSpatialProxyHlodSteps?: number;
  cloudSpatialProxyMinDistance?: number;
  cloudSpatialProxyImpostorRatio?: number;
}

export type ReaderOptions = CloudSpatialProxyReaderOptions;

export interface CloudSpatialProxyConsumerPolicy {
  readonly kind: "single" | "joint" | "population";
  readonly formedMoments?: true;
  readonly domain?: readonly number[];
  readonly definesHi: number;
  readonly definesExt: number;
  readonly sourceDefinesHi: number;
  readonly sourceDefinesExt: number;
  readonly options: Readonly<CloudSpatialProxyReaderOptions>;
  readonly key: string;
}

const optionNames = new Set([
  "cloudSpatialHlod",
  "cloudSpatialImpostor",
  "cloudSpatialProxyJointDecks",
  "cloudSpatialProxyWidth",
  "cloudSpatialProxyHeightSamples",
  "cloudSpatialProxyRowsPerFrame",
  "cloudSpatialProxyHlodSteps",
  "cloudSpatialProxyMinDistance",
  "cloudSpatialProxyImpostorRatio",
  "cloudSpatialProxyFormedMoments",
  "cloudSpatialProxyFormedDomain",
]);

function finite(
  value: number | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  return Math.max(
    minimum,
    Math.min(maximum, Number.isFinite(value) ? value! : fallback),
  );
}

/** The private query carries only the admitted, serialized radial domain. @private */
export function validCloudSpatialProxyFormedDomain(
  domain: readonly number[],
): boolean {
  return (
    domain.length === 4 &&
    domain.every(
      (value) => Number.isFinite(value) && Math.fround(value) === value,
    ) &&
    domain[0] >= 0 &&
    domain[0] < 1 &&
    domain[1] >= 0 &&
    domain[2] > 0 &&
    domain[2] <= 1 &&
    domain[3] > 0 &&
    domain[3] <= 1 &&
    domain[1] + domain[3] <= 1 &&
    !(domain[2] === 1 && domain[3] === 1)
  );
}
export function writeCloudSpatialProxyQuery(
  target: Float32Array,
  ready: boolean,
  options: CloudSpatialProxyReaderOptions,
  levels: number,
  width: number,
  formedDomain?: readonly number[],
): void {
  if (target.length !== 12) {
    throw new RangeError("Cloud geographic query requires twelve floats.");
  }
  if (
    (options.cloudSpatialProxyFormedMoments === true) !==
    (formedDomain !== undefined)
  ) {
    throw new RangeError(
      "Cloud geographic query representation does not match its domain.",
    );
  }
  if (formedDomain && !validCloudSpatialProxyFormedDomain(formedDomain)) {
    throw new RangeError(
      "Cloud formed query requires a serialized regional domain.",
    );
  }
  target.fill(0);
  target.set([
    Number(ready),
    Number(options.cloudSpatialHlod === true),
    Number(options.cloudSpatialImpostor === true),
    Math.floor(finite(options.cloudSpatialProxyHlodSteps, 4, 2, 16)),
    finite(options.cloudSpatialProxyMinDistance, 100000, 0, 10000000),
    finite(options.cloudSpatialProxyImpostorRatio, 4, 2, 32),
    levels,
    width,
  ]);
  if (formedDomain) {
    target.set(formedDomain, 8);
  }
}

export function cloudSpatialProxyConsumerPolicy(
  request: CloudSpatialProxyRequest,
  options: CloudSpatialProxyReaderOptions = request.options,
): CloudSpatialProxyConsumerPolicy | null {
  if (!options) {
    return null;
  }
  const inputs = request.inputs;
  const formed = options.cloudSpatialProxyFormedMoments === true;
  const publication = inputs.formedMoments;
  if (formed !== (publication !== undefined)) {
    return null;
  }
  if (
    formed &&
    (!inputs.typedMaterials ||
      !inputs.populations ||
      !inputs.vertical ||
      !publication!.current() ||
      !publication!.matches(request) ||
      !validCloudSpatialProxyFormedDomain(publication!.domain) ||
      !options.cloudSpatialProxyFormedDomain ||
      options.cloudSpatialProxyFormedDomain.length !== 4 ||
      !options.cloudSpatialProxyFormedDomain.every(
        (value, index) =>
          Number.isFinite(value) &&
          Math.fround(value) === publication!.domain[index],
      ) ||
      !publication!.current())
  ) {
    return null;
  }
  const allowed =
    ShaderDefineHi.CLOUD_GEOGRAPHIC_WIND |
    ShaderDefineHi.CLOUD_WEATHER_VERTICAL |
    ShaderDefineHi.CLOUD_WEATHER_POPULATIONS |
    ShaderDefineHi.CLOUD_JOINT_SPATIAL_PROXY |
    ShaderDefineHi.CLOUD_NOISE_BAKED_ONLY |
    ShaderDefineHi.CLOUD_MORPHOLOGY_BASE_ONLY;
  const mandatory =
    CLOUD_QF_NOISE_BAKED | CLOUD_QF_HIGH_PRECISION | CLOUD_QF_PLANET_DENSITY;
  if (
    !options ||
    Reflect.ownKeys(options).some(
      (name) => typeof name !== "string" || !optionNames.has(name),
    ) ||
    [
      options.cloudSpatialHlod,
      options.cloudSpatialImpostor,
      options.cloudSpatialProxyJointDecks,
      options.cloudSpatialProxyFormedMoments,
    ].some((value) => value !== undefined && typeof value !== "boolean") ||
    (options.cloudSpatialHlod !== true &&
      options.cloudSpatialImpostor !== true) ||
    request.data.length !== 196 ||
    !request.data.every(Number.isFinite) ||
    request.wind.length !== 3 ||
    !request.wind.every(Number.isFinite) ||
    !Number.isSafeInteger(inputs.definesHi) ||
    inputs.definesHi < 0 ||
    inputs.definesHi >= 2 ** 31 ||
    !Number.isSafeInteger(inputs.definesExt) ||
    inputs.definesExt < 0 ||
    inputs.definesExt >= 2 ** 21 ||
    (inputs.definesHi & ~allowed) !== 0 ||
    (inputs.definesExt & ~ShaderDefineExt.CLOUD_WEATHER_MATERIAL) !== 0 ||
    inputs.transition ||
    inputs.previousWeather !== undefined ||
    inputs.previousPublication !== undefined ||
    inputs.typedMaterials !==
      ((inputs.definesExt & ShaderDefineExt.CLOUD_WEATHER_MATERIAL) !== 0) ||
    inputs.populations !==
      ((inputs.definesHi & ShaderDefineHi.CLOUD_WEATHER_POPULATIONS) !== 0) ||
    inputs.vertical !==
      ((inputs.definesHi & ShaderDefineHi.CLOUD_WEATHER_VERTICAL) !== 0) ||
    inputs.geographic !==
      ((inputs.definesHi & ShaderDefineHi.CLOUD_GEOGRAPHIC_WIND) !== 0) ||
    inputs.geographic !== request.data[177] > 0.5 ||
    (inputs.populations && !inputs.vertical) ||
    (request.data[74] & mandatory) !== mandatory ||
    request.data[175] !== 0 ||
    !Number.isInteger(inputs.sampledTextures) ||
    inputs.sampledTextures < 1 ||
    inputs.sampledTextures + 1 >
      Math.min(16, inputs.device.limits.maxSampledTexturesPerShaderStage) ||
    !Number.isInteger(inputs.storageBuffers) ||
    inputs.storageBuffers < 0 ||
    inputs.storageBuffers >
      Math.min(8, inputs.device.limits.maxStorageBuffersPerShaderStage) ||
    inputs.device.limits.maxUniformBufferBindingSize < 48 ||
    inputs.device.limits.maxBufferSize < 48
  ) {
    return null;
  }
  const multiDeck = (request.data[74] & CLOUD_QF_MULTI_DECK) !== 0;
  const joint =
    (inputs.definesHi & ShaderDefineHi.CLOUD_JOINT_SPATIAL_PROXY) !== 0;
  const askedJoint = options.cloudSpatialProxyJointDecks === true;
  if (
    (inputs.populations && (joint || askedJoint)) ||
    (!inputs.populations && (multiDeck !== joint || joint !== askedJoint))
  ) {
    return null;
  }
  const kind = inputs.populations ? "population" : joint ? "joint" : "single";
  const normalized = Object.freeze({
    ...options,
    cloudSpatialProxyHlodSteps: Math.floor(
      finite(options.cloudSpatialProxyHlodSteps, 4, 2, 16),
    ),
    cloudSpatialProxyMinDistance: finite(
      options.cloudSpatialProxyMinDistance,
      100000,
      0,
      10000000,
    ),
    cloudSpatialProxyImpostorRatio: finite(
      options.cloudSpatialProxyImpostorRatio,
      4,
      2,
      32,
    ),
  });
  const sourceDefinesHi = inputs.definesHi;
  const sourceDefinesExt = inputs.definesExt;
  return Object.freeze({
    kind,
    ...(formed
      ? { formedMoments: true as const, domain: publication!.domain }
      : {}),
    definesHi: sourceDefinesHi | ShaderDefineHi.CLOUD_SPATIAL_PROXY,
    definesExt: sourceDefinesExt,
    sourceDefinesHi,
    sourceDefinesExt,
    options: normalized,
    key: JSON.stringify([
      kind,
      sourceDefinesHi,
      sourceDefinesExt,
      normalized.cloudSpatialHlod === true,
      normalized.cloudSpatialImpostor === true,
      normalized.cloudSpatialProxyHlodSteps,
      normalized.cloudSpatialProxyMinDistance,
      normalized.cloudSpatialProxyImpostorRatio,
      ...(formed ? ["formed-regional", ...publication!.domain] : []),
    ]),
  });
}
