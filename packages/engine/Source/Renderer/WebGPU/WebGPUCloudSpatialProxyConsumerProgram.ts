/// <reference types="@webgpu/types" />
import { preprocess } from "./WebGPUShaderPreprocessor.js";
import {
  cloudSpatialProxyConsumerPolicy,
  type CloudSpatialProxyConsumerPolicy,
} from "./WebGPUCloudSpatialProxyQuery.js";
import type { CloudSpatialProxyRequest } from "./WebGPUCloudSpatialProxyTypes.js";
import Proxy from "../../Shaders/WebGPU/Environment/CloudSpatialProxy.js";
import Access from "../../Shaders/WebGPU/Environment/CloudSpatialProxyAccess.js";
import Sampling from "../../Shaders/WebGPU/Environment/CloudSpatialProxySampling.js";
import FootprintMath from "../../Shaders/WebGPU/Environment/CloudSpatialProxyFootprintMath.js";
import Footprint from "../../Shaders/WebGPU/Environment/CloudSpatialProxyFootprint.js";
import Joint from "../../Shaders/WebGPU/Environment/CloudSpatialJointProxy.js";
import Transport from "../../Shaders/WebGPU/Environment/CloudSpatialProxyTransport.js";
import FormedQuery from "../../Shaders/WebGPU/Environment/CloudFormedNodeQuery.js";

export interface CloudSpatialProxyConsumerBinding {
  readonly group: number;
  readonly binding: number;
  readonly name: string;
  readonly entry: GPUBindGroupLayoutEntry;
}
export interface CloudSpatialProxyConsumerProgram {
  readonly source: string;
  readonly definesHi: number;
  readonly definesExt: number;
  readonly bindings: readonly CloudSpatialProxyConsumerBinding[];
  readonly sampledTextures: number;
  readonly storageBuffers: number;
}

function functionRange(source: string, name: string): [number, number] | null {
  const expression = new RegExp(
    `(?:@\\w+(?:\\([^)]*\\))?\\s*)*fn\\s+${name}\\s*\\(`,
  );
  const match = expression.exec(source);
  if (!match) {
    return null;
  }
  let end = source.indexOf("{", match.index),
    depth = 1;
  if (end < 0) {
    return null;
  }
  while (++end < source.length && depth > 0) {
    if (source[end] === "{") {
      depth++;
    }
    if (source[end] === "}") {
      depth--;
    }
  }
  return depth === 0 ? [match.index, end] : null;
}

export function cloudSpatialProxyConsumerSource(
  source: string,
  formed = false,
): string | null {
  const original = source.match(/\bfn\s+integrateCloudView\s*\(/g);
  const ambient = functionRange(source, "cloudPopulationAmbientColors");
  if (
    original?.length !== 1 ||
    !ambient ||
    source.includes("fn cloudSpatialProxyView(") ||
    source.includes("fn integrateCloudViewDetailed(")
  ) {
    return null;
  }
  // Derive the shared hemisphere law from the detailed renderer's source.
  const sharedAmbient = source
    .slice(...ambient)
    .replace("cloudPopulationAmbientColors", "cloudSpatialProxyAmbientColors");
  let composed = [
    source.replace(
      /\bfn\s+integrateCloudView\s*\(/,
      "fn integrateCloudViewDetailed(",
    ),
    Proxy,
    Access,
    Sampling,
    FootprintMath,
    Footprint,
    Joint,
    sharedAmbient,
    Transport,
  ].join("\n");
  if (!formed) {
    return composed;
  }
  // Keep the detailed transport owners and adapt only regional access.
  for (const name of [
    "cloudSpatialProxyMoments",
    "cloudSpatialProxyPixel",
    "cloudSpatialProxyCellAtLatitude",
    "cloudSpatialProxyForRay",
  ]) {
    if (composed.includes("fn ".concat(name, "Global("))) {
      return null;
    }
    const range = functionRange(composed, name);
    if (
      !range ||
      (composed.match(new RegExp("\\bfn\\s+".concat(name, "\\s*\\("), "g"))
        ?.length ?? 0) !== 1
    ) {
      return null;
    }
    const original = composed.slice(...range);
    const adapted = original.replace(
      "fn ".concat(name, "("),
      "fn ".concat(name, "Global("),
    );
    if (adapted === original) {
      return null;
    }
    composed = composed.slice(0, range[0]) + adapted + composed.slice(range[1]);
  }
  return `${composed}\n${FormedQuery}`;
}

function entryClosure(source: string): string | null {
  const raw = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n]*/g, "");
  const declarations = [
    ...raw.matchAll(/(?:@\w+(?:\([^)]*\))?\s*)*fn\s+(\w+)\s*\(/g),
  ];
  const functions = new Map<string, string>(),
    ranges: [number, number][] = [];
  for (const declaration of declarations) {
    const range = functionRange(raw, declaration[1]);
    if (!range || functions.has(declaration[1])) {
      return null;
    }
    functions.set(declaration[1], raw.slice(...range));
    ranges.push(range);
  }
  const pending = ["vertexMain", "fragmentMain", "fragmentCloudMaskMain"];
  const selected = new Set<string>();
  while (pending.length > 0) {
    const name = pending.pop()!;
    if (selected.has(name)) {
      continue;
    }
    const body = functions.get(name);
    if (!body) {
      return null;
    }
    selected.add(name);
    for (const call of body.matchAll(/\b(\w+)\s*\(/g)) {
      if (call[1] !== name && functions.has(call[1])) {
        pending.push(call[1]);
      }
    }
  }
  let globals = raw;
  for (const [start, end] of ranges.sort((a, b) => b[0] - a[0])) {
    globals = globals.slice(0, start) + globals.slice(end);
  }
  return `${globals}\n${[...selected].map((name) => functions.get(name)).join("\n")}`;
}

export function cloudSpatialProxyConsumerReflection(source: string): {
  source: string;
  bindings: CloudSpatialProxyConsumerBinding[];
} | null {
  const expression =
    /@group\((\d+)\)\s*@binding\((\d+)\)\s*var(?:<([^>]+)>)?\s+(\w+)\s*:\s*([^;]+);/g;
  const resources = [...source.matchAll(expression)],
    body = source.replace(expression, "");
  const bindings: CloudSpatialProxyConsumerBinding[] = [];
  for (const match of resources) {
    const [, groupText, bindingText, address = "", name, type] = match;
    if (!new RegExp(`\\b${name}\\b`).test(body)) {
      source = source.replace(match[0], "");
      continue;
    }
    const group = Number(groupText),
      binding = Number(bindingText);
    if (
      group !== 0 ||
      bindings.some((v) => v.group === group && v.binding === binding)
    ) {
      return null;
    }
    const entry: GPUBindGroupLayoutEntry = {
      binding,
      visibility: GPUShaderStage.FRAGMENT,
    };
    if (address === "uniform") {
      if (name !== "cloud" && name !== "cloudSpatialProxyFrame") {
        return null;
      }
      entry.buffer = {
        type: "uniform",
        minBindingSize: name === "cloud" ? 784 : 48,
      };
    } else if (address.replace(/\s/g, "") === "storage,read") {
      if (name !== "cloudWeatherMaterials" && name !== "cloudMaterialFlow") {
        return null;
      }
      entry.buffer = {
        type: "read-only-storage",
        minBindingSize: name === "cloudWeatherMaterials" ? 160 : 48,
      };
    } else if (type.trim() === "sampler") {
      entry.sampler = { type: "filtering" };
    } else if (/^texture_(2d|2d_array|3d)<f32>$/.test(type.trim())) {
      entry.texture = {
        viewDimension: type.includes("2d_array")
          ? "2d-array"
          : type.includes("3d")
            ? "3d"
            : "2d",
        sampleType:
          name === "depthTex" || name === "cloudSpatialProxyTexture"
            ? "unfilterable-float"
            : "float",
      };
    } else {
      return null;
    }
    bindings.push({ group, binding, name, entry });
  }
  return { source, bindings: bindings.sort((a, b) => a.binding - b.binding) };
}

interface ReflectedConsumer {
  readonly source: string;
  readonly bindings: CloudSpatialProxyConsumerBinding[];
}

// The composed, preprocessed and reflected consumer depends only on the march
// source, the formed route and the defines. Building it scans the whole march
// source several times, and the program is asked for on every prepare, so the
// last few results are kept; a hit costs a string comparison, which is a
// pointer comparison for the renderer's one source constant.
const REFLECTED_CONSUMER_CACHE_SIZE = 8;
const reflectedConsumers: {
  source: string;
  formed: boolean;
  definesHi: number;
  definesExt: number;
  reflected: ReflectedConsumer | null;
}[] = [];

// A copy of plain binding records, nested descriptors included.
function copyRecord<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map(copyRecord) as T;
  }
  if (value !== null && typeof value === "object") {
    const copy: Record<string, unknown> = {};
    for (const [key, field] of Object.entries(value)) {
      copy[key] = copyRecord(field);
    }
    return copy as T;
  }
  return value;
}

function reflectedConsumer(
  request: CloudSpatialProxyRequest,
  policy: CloudSpatialProxyConsumerPolicy,
): ReflectedConsumer | null {
  const formed = policy.formedMoments === true;
  let entry = reflectedConsumers.find(
    (value) =>
      value.formed === formed &&
      value.definesHi === policy.definesHi &&
      value.definesExt === policy.definesExt &&
      value.source === request.inputs.source,
  );
  if (!entry) {
    const composed = cloudSpatialProxyConsumerSource(
      request.inputs.source,
      policy.formedMoments === true,
    );
    const preprocessed =
      composed && preprocess(composed, 0, policy.definesHi, policy.definesExt);
    const selected = preprocessed && entryClosure(preprocessed);
    entry = {
      source: request.inputs.source,
      formed,
      definesHi: policy.definesHi,
      definesExt: policy.definesExt,
      reflected:
        (selected && cloudSpatialProxyConsumerReflection(selected)) || null,
    };
    reflectedConsumers.unshift(entry);
    reflectedConsumers.length = Math.min(
      reflectedConsumers.length,
      REFLECTED_CONSUMER_CACHE_SIZE,
    );
  }
  // Callers receive their own binding records, never the cached ones.
  return entry.reflected
    ? {
        source: entry.reflected.source,
        bindings: copyRecord(entry.reflected.bindings),
      }
    : null;
}

export function cloudSpatialProxyConsumerProgram(
  request: CloudSpatialProxyRequest,
  options = request.options,
): CloudSpatialProxyConsumerProgram | null {
  const policy = cloudSpatialProxyConsumerPolicy(request, options);
  if (!policy) {
    return null;
  }
  const reflected = reflectedConsumer(request, policy);
  if (!reflected) {
    return null;
  }
  const sampledTextures = reflected.bindings.filter(
    (v) => v.entry.texture,
  ).length;
  const storageBuffers = reflected.bindings.filter(
    (v) => v.entry.buffer?.type === "read-only-storage",
  ).length;
  const uniforms = reflected.bindings.filter(
    (v) => v.entry.buffer?.type === "uniform",
  ).length;
  const samplers = reflected.bindings.filter((v) => v.entry.sampler).length;
  const limits = request.inputs.device.limits;
  if (
    sampledTextures > Math.min(16, limits.maxSampledTexturesPerShaderStage) ||
    storageBuffers > Math.min(8, limits.maxStorageBuffersPerShaderStage) ||
    uniforms > limits.maxUniformBuffersPerShaderStage ||
    samplers > limits.maxSamplersPerShaderStage ||
    !reflected.bindings.some(
      (v) =>
        v.binding === 27 &&
        v.entry.texture?.sampleType === "unfilterable-float",
    ) ||
    !reflected.bindings.some(
      (v) => v.binding === 28 && v.entry.buffer?.minBindingSize === 48,
    )
  ) {
    return null;
  }
  return {
    ...reflected,
    definesHi: policy.definesHi,
    definesExt: policy.definesExt,
    sampledTextures,
    storageBuffers,
  };
}
