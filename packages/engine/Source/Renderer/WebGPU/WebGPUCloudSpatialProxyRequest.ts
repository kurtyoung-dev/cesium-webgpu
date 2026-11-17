import { validPackedWeatherCloudMaterial } from "../../Scene/Weather/WeatherCloudMaterialCodec.js";
import { validPackedWeatherVertical } from "../../Scene/Weather/WeatherVerticalField.js";
import { validPackedWeatherCloudLayers } from "../../Scene/Weather/WeatherCloudLayers.js";
import { validCloudMaterialFlow } from "../../Scene/Weather/CloudMaterialFlow.js";
import type { PackedWeatherSnapshot } from "../../Scene/Weather/WeatherProvider.js";
import {
  CLOUD_QF_MULTI_DECK,
  CLOUD_QF_NOISE_BAKED,
  CLOUD_QF_HIGH_PRECISION,
  CLOUD_QF_PLANET_DENSITY,
} from "./WebGPUCloudTierPresets.js";
import { ShaderDefineHi, ShaderDefineExt } from "./WebGPUShaderDefines.js";
import {
  cloudSpatialProxyMaterialKey,
  cloudSpatialProxyWidth,
  cloudSpatialProxyHeightSamples,
  packCloudSpatialProxyMaterial,
} from "./WebGPUCloudSpatialProxyMaterial.js";
import type {
  CloudSpatialProxyInputs,
  CloudSpatialProxyRequest,
  CloudSpatialProxySourceSnapshot,
} from "./WebGPUCloudSpatialProxyTypes.js";

function buffers(
  snapshot: PackedWeatherSnapshot | undefined,
): ArrayBufferView[] {
  if (!snapshot) {
    return [];
  }
  return [
    snapshot.bytes,
    snapshot.vertical?.bytes,
    snapshot.material?.bytes,
    snapshot.layers?.bytes,
    ...(snapshot.layers?.materials?.map((value) => value?.bytes) ?? []),
    snapshot.flow?.displacement,
    snapshot.flow?.velocity,
    snapshot.flow?.altitudes,
    snapshot.flow?.fronts,
  ].filter((value): value is Uint8Array | Float32Array => value !== undefined);
}

// Bytes the request's currency check reads per publication buffer: all of a
// buffer up to this size, and this many evenly spaced positions of a larger
// one, so the check costs no more for a larger publication.
const BYTE_SAMPLES = 1024;

interface ByteSample {
  readonly byteLength: number;
  readonly offsets: Uint32Array;
  readonly values: Uint8Array;
}

function sampleBytes(view: ArrayBufferView): ByteSample {
  const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  const count = Math.min(BYTE_SAMPLES, bytes.length);
  const offsets = new Uint32Array(count);
  const values = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    const offset =
      count === 1 ? 0 : Math.round((i * (bytes.length - 1)) / (count - 1));
    offsets[i] = offset;
    values[i] = bytes[offset];
  }
  return { byteLength: bytes.length, offsets, values };
}

function sampleMatches(view: ArrayBufferView, sample: ByteSample): boolean {
  if (view.byteLength !== sample.byteLength) {
    return false;
  }
  const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  for (let i = 0; i < sample.offsets.length; i++) {
    if (bytes[sample.offsets[i]] !== sample.values[i]) {
      return false;
    }
  }
  return true;
}

function validSnapshot(
  snapshot: PackedWeatherSnapshot,
  inputs: CloudSpatialProxyInputs,
): boolean {
  const { width, height } = snapshot;
  return (
    Number.isSafeInteger(width) &&
    width > 0 &&
    Number.isSafeInteger(height) &&
    height > 0 &&
    Number.isSafeInteger(snapshot.contentVersion) &&
    snapshot.contentVersion >= 0 &&
    snapshot.bytes instanceof Uint8Array &&
    snapshot.bytes.length === width * height * 4 &&
    (!inputs.vertical ||
      validPackedWeatherVertical(snapshot.vertical, width, height)) &&
    (!inputs.populations ||
      (inputs.vertical &&
        validPackedWeatherCloudLayers(snapshot.layers, width, height))) &&
    (!inputs.typedMaterials ||
      (validPackedWeatherCloudMaterial(snapshot.material) &&
        (!inputs.populations ||
          snapshot.layers?.materials?.every(
            (value) =>
              value === undefined || validPackedWeatherCloudMaterial(value),
          ) === true))) &&
    (!inputs.geographic || validCloudMaterialFlow(snapshot.flow))
  );
}

function references(inputs: CloudSpatialProxyInputs): readonly unknown[] {
  const epochs = [inputs.publication, inputs.previousPublication].flatMap(
    (snapshot) =>
      snapshot
        ? [
            snapshot.vertical,
            snapshot.material,
            snapshot.layers,
            snapshot.layers?.materials,
            snapshot.layers?.bounds,
            ...(snapshot.layers?.bounds ?? []),
            ...(snapshot.layers?.materials ?? []),
            snapshot.flow,
          ]
        : [],
  );
  return [
    inputs.device,
    inputs.shape,
    inputs.detail,
    inputs.noiseSampler,
    inputs.shapeKey,
    inputs.detailKey,
    inputs.weather,
    inputs.weatherSampler,
    inputs.publication,
    inputs.previousWeather,
    inputs.previousPublication,
    inputs.materialBuffer,
    inputs.formedMoments,
    inputs.formedMoments?.plan,
    inputs.formedMoments?.domain,
    inputs.formedMoments?.current,
    inputs.formedMoments?.matches,
    inputs.formedMoments?.acquire,
    inputs.current,
    ...epochs,
    ...buffers(inputs.publication),
    ...buffers(inputs.previousPublication),
  ];
}

export function cloudSpatialProxyBaseRequest(
  request: CloudSpatialProxyRequest,
): CloudSpatialProxyRequest {
  if (!request.inputs.formedMoments) {
    return request;
  }
  const inputs = { ...request.inputs };
  delete inputs.formedMoments;
  return { ...request, inputs };
}

function formedCurrent(request: CloudSpatialProxyRequest): boolean {
  const publication = request.inputs.formedMoments;
  if (!publication) {
    return true;
  } // A bare request is also needed to capture its plan.
  try {
    return (
      request.options.cloudSpatialProxyFormedMoments === true &&
      publication.current() === true &&
      publication.matches(cloudSpatialProxyBaseRequest(request)) === true
    );
  } catch {
    return false;
  }
}

function formedDomainValues(request: CloudSpatialProxyRequest): number[] {
  const domain = request.options.cloudSpatialProxyFormedDomain;
  return domain === undefined
    ? []
    : Array.isArray(domain)
      ? [domain.length, ...domain]
      : [NaN];
}

function witnessed(inputs: CloudSpatialProxyInputs): boolean {
  try {
    return inputs.current() === true;
  } catch {
    return false;
  }
}

function values(request: CloudSpatialProxyRequest): number[] {
  const i = request.inputs;
  return [
    i.resourceGeneration,
    i.noiseGeneration,
    i.materialGeneration,
    i.definesHi,
    i.definesExt,
    i.sampledTextures,
    i.storageBuffers,
    ...metadata(i.publication),
    ...metadata(i.previousPublication),
    Number(i.typedMaterials),
    Number(i.populations),
    Number(i.vertical),
    Number(i.geographic),
    Number(i.transition),
    Number(request.options.cloudSpatialHlod === true),
    Number(request.options.cloudSpatialImpostor === true),
    Number(request.options.cloudSpatialProxyJointDecks === true),
    Number(request.options.cloudSpatialProxyFormedMoments === true),
    ...formedDomainValues(request),
    cloudSpatialProxyWidth(request.options),
    cloudSpatialProxyHeightSamples(request.options),
    ...cloudSpatialProxyMaterialKey(
      request.data,
      request.options.cloudSpatialProxyFormedMoments === true,
    ),
    ...request.wind,
  ];
}

function metadata(snapshot: PackedWeatherSnapshot | undefined): number[] {
  if (!snapshot) {
    return [-1];
  }
  const fields = [snapshot.material, ...(snapshot.layers?.materials ?? [])];
  return [
    snapshot.width,
    snapshot.height,
    snapshot.contentVersion,
    snapshot.timeMs ?? -1,
    snapshot.vertical?.minimumBase ?? -1,
    snapshot.vertical?.maximumTop ?? -1,
    snapshot.flow?.width ?? -1,
    snapshot.flow?.height ?? -1,
    snapshot.flow?.timeMs ?? -1,
    snapshot.flow?.epochTimeMs ?? -1,
    ...fields.flatMap((field) => [field?.width ?? -1, field?.height ?? -1]),
    ...(snapshot.layers?.bounds.flatMap((bounds) => [
      bounds?.minimumBase ?? -1,
      bounds?.maximumTop ?? -1,
    ]) ?? []),
  ];
}

// Copy only the publication fields consumed by the proxy. Provider context such
// as environmentalTensors.sample is callable and is neither serializable nor a
// density input; original publication identity remains witnessed separately.
function copyPublication(
  snapshot: PackedWeatherSnapshot,
): PackedWeatherSnapshot {
  const {
    width,
    height,
    contentVersion,
    timeMs,
    bytes,
    vertical,
    material,
    layers,
    flow,
    validTime,
    presentWeather,
    packStats,
  } = snapshot;
  return structuredClone({
    width,
    height,
    contentVersion,
    timeMs,
    bytes,
    vertical,
    material,
    layers,
    flow,
    validTime,
    presentWeather,
    packStats,
  });
}

export function captureCloudSpatialProxyRequest(
  request: CloudSpatialProxyRequest,
): CloudSpatialProxySourceSnapshot | null {
  const { inputs, data, wind, options } = request;
  const mandatory =
    CLOUD_QF_NOISE_BAKED | CLOUD_QF_HIGH_PRECISION | CLOUD_QF_PLANET_DENSITY;
  const variantsAgree =
    inputs.typedMaterials ===
      ((inputs.definesExt & ShaderDefineExt.CLOUD_WEATHER_MATERIAL) !== 0) &&
    inputs.populations ===
      ((inputs.definesHi & ShaderDefineHi.CLOUD_WEATHER_POPULATIONS) !== 0) &&
    inputs.vertical ===
      ((inputs.definesHi & ShaderDefineHi.CLOUD_WEATHER_VERTICAL) !== 0) &&
    inputs.geographic ===
      ((inputs.definesHi & ShaderDefineHi.CLOUD_GEOGRAPHIC_WIND) !== 0) &&
    inputs.transition ===
      ((inputs.definesHi & ShaderDefineHi.CLOUD_WEATHER_TRANSITION) !== 0);
  if (
    (options.cloudSpatialHlod !== true &&
      options.cloudSpatialImpostor !== true) ||
    data.length !== 196 ||
    !data.every(Number.isFinite) ||
    !wind.every(Number.isFinite) ||
    !witnessed(inputs) ||
    !formedCurrent(request) ||
    inputs.source.length === 0 ||
    !variantsAgree ||
    inputs.definesHi >= 2 ** 31 ||
    inputs.definesExt >= 2 ** 21 ||
    inputs.geographic !== data[177] > 0.5 ||
    !Number.isInteger(inputs.sampledTextures) ||
    inputs.sampledTextures < 1 ||
    inputs.sampledTextures >
      Math.min(16, inputs.device.limits.maxSampledTexturesPerShaderStage) ||
    !Number.isInteger(inputs.storageBuffers) ||
    inputs.storageBuffers < 0 ||
    inputs.storageBuffers >
      Math.min(8, inputs.device.limits.maxStorageBuffersPerShaderStage) ||
    ![
      inputs.resourceGeneration,
      inputs.noiseGeneration,
      inputs.materialGeneration,
      inputs.definesHi,
      inputs.definesExt,
    ].every((value) => Number.isSafeInteger(value) && value >= 0) ||
    !validSnapshot(inputs.publication, inputs) ||
    (inputs.typedMaterials &&
      (!inputs.materialBuffer ||
        !Number.isSafeInteger(inputs.materialBuffer.size) ||
        inputs.materialBuffer.size < 160 ||
        inputs.materialBuffer.size >
          inputs.device.limits.maxStorageBufferBindingSize)) ||
    (inputs.transition &&
      (!inputs.previousWeather ||
        !inputs.previousPublication ||
        !validSnapshot(inputs.previousPublication, inputs) ||
        inputs.previousPublication.width !== inputs.publication.width ||
        inputs.previousPublication.height !== inputs.publication.height)) ||
    (!inputs.transition &&
      (inputs.previousWeather !== undefined ||
        inputs.previousPublication !== undefined)) ||
    (data[74] & mandatory) !== mandatory ||
    data[175] !== 0 ||
    ((data[74] & CLOUD_QF_MULTI_DECK) !== 0 &&
      !inputs.populations &&
      options.cloudSpatialProxyJointDecks !== true)
  ) {
    return null;
  }
  const sourceInputs = { ...inputs };
  const sourceRefs = references(inputs);
  const sourceValues = values(request);
  if (!sourceValues.every(Number.isFinite)) {
    return null;
  }
  const originals = [
    ...buffers(inputs.publication),
    ...buffers(inputs.previousPublication),
  ];
  // No engine path writes a published buffer in place: a snapshot is frozen, a
  // new slice brings new buffers (or an equal slice's unchanged ones), and the
  // buffers' identities and the snapshots' content versions are compared below.
  // A fixed sample of each buffer's bytes is compared as well, so a provider
  // that writes a published buffer against the snapshot contract is still
  // caught at the sampled positions, at a cost independent of the size.
  const samples = originals.map(sampleBytes);
  const immutableInputs = Object.freeze({
    ...inputs,
    publication: copyPublication(inputs.publication),
    previousPublication: inputs.previousPublication
      ? copyPublication(inputs.previousPublication)
      : undefined,
  });
  const copiedReferences = references(immutableInputs);
  const copiedMetadata = [
    ...metadata(immutableInputs.publication),
    ...metadata(immutableInputs.previousPublication),
  ];
  const material = packCloudSpatialProxyMaterial(
    data,
    wind,
    options.cloudSpatialProxyFormedMoments === true,
  );
  const materialGuard = material.slice();
  const byteMatches = (views: ArrayBufferView[]): boolean =>
    views.length === samples.length &&
    views.every((view, index) => sampleMatches(view, samples[index]));
  const current = (): boolean => {
    const refs = references(inputs),
      key = values(request);
    const copied = [
      ...buffers(immutableInputs.publication),
      ...buffers(immutableInputs.previousPublication),
    ];
    const cloneReferences = references(immutableInputs);
    const cloneKey = [
      ...metadata(immutableInputs.publication),
      ...metadata(immutableInputs.previousPublication),
    ];
    return (
      witnessed(inputs) &&
      formedCurrent(request) &&
      inputs.source === sourceInputs.source &&
      refs.length === sourceRefs.length &&
      refs.every((value, index) => value === sourceRefs[index]) &&
      key.length === sourceValues.length &&
      key.every((value, index) => Object.is(value, sourceValues[index])) &&
      byteMatches([
        ...buffers(inputs.publication),
        ...buffers(inputs.previousPublication),
      ]) &&
      cloneReferences.length === copiedReferences.length &&
      cloneReferences.every(
        (value, index) => value === copiedReferences[index],
      ) &&
      byteMatches(copied) &&
      cloneKey.length === copiedMetadata.length &&
      cloneKey.every((value, index) =>
        Object.is(value, copiedMetadata[index]),
      ) &&
      material.every((value, index) => Object.is(value, materialGuard[index]))
    );
  };
  const width = cloudSpatialProxyWidth(options);
  return Object.freeze({
    inputs: immutableInputs,
    material,
    wind: Object.freeze([...wind]) as readonly [number, number, number],
    width,
    heightSamples: cloudSpatialProxyHeightSamples(options),
    layers: inputs.populations
      ? inputs.geographic
        ? 3
        : 2
      : (data[74] & CLOUD_QF_MULTI_DECK) !== 0 &&
          options.cloudSpatialProxyJointDecks
        ? 6
        : 3,
    current,
    matches(next: CloudSpatialProxyRequest): boolean {
      const refs = references(next.inputs),
        key = values(next);
      return (
        current() &&
        witnessed(next.inputs) &&
        formedCurrent(next) &&
        next.inputs.source === sourceInputs.source &&
        refs.length === sourceRefs.length &&
        refs.every((value, index) => value === sourceRefs[index]) &&
        key.length === sourceValues.length &&
        key.every((value, index) => Object.is(value, sourceValues[index]))
      );
    },
  });
}
