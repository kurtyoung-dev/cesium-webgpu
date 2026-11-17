/// <reference types="@webgpu/types" />
import { WebGPUShaderModuleCache } from "./WebGPUShaderModuleCache.js";
import { preprocess } from "./WebGPUShaderPreprocessor.js";
import {
  ShaderDefineHi,
  ShaderDefineExt,
  ShaderSourceId,
} from "./WebGPUShaderDefines.js";
import { cloudDensityComputeProgram } from "./WebGPUCloudDensityCacheProgram.js";
import { requestCloudProducerPair } from "./WebGPUCloudWorkBudgets.js";
import Columns from "../../Shaders/WebGPU/Compute/CloudSpatialProxyColumns.js";
import Material from "../../Shaders/WebGPU/Compute/CloudSpatialProxyMaterial.js";
import Population from "../../Shaders/WebGPU/Compute/CloudPopulationProxyColumns.js";
import Mips from "../../Shaders/WebGPU/Compute/CloudSpatialProxyMips.js";
import type { CloudSpatialProxyInputs } from "./WebGPUCloudSpatialProxyTypes.js";
import { cloudFormedNodeProgramSources } from "./WebGPUCloudFormedNodeProgram.js";

export interface CloudSpatialProxyProgram {
  readonly source: string;
  readonly mipSource: string;
  readonly buildBytes: 32 | 48;
  readonly bindings: readonly CloudSpatialProxyBinding[];
  readonly columns: GPUComputePipeline;
  readonly mips: GPUComputePipeline;
  readonly sourceLayout: GPUBindGroupLayout;
  readonly outputLayout: GPUBindGroupLayout;
  readonly mipLayout: GPUBindGroupLayout;
}

export interface CloudSpatialProxyBinding {
  group: number;
  binding: number;
  name: string;
  kind: "uniform" | "storage" | "texture" | "storageTexture" | "sampler";
  entry: GPUBindGroupLayoutEntry;
}

// The function closure is already selected by the shared density-program
// builder. Drop unused global resources too, so the explicit layout describes
// the actual compute entry point rather than every renderer pass in its input.
export function cloudSpatialProxyReflection(source: string): {
  source: string;
  bindings: CloudSpatialProxyBinding[];
} {
  const declaration =
    /@group\((\d+)\)\s*@binding\((\d+)\)\s*var(?:<([^>]+)>)?\s+(\w+)\s*:\s*([^;]+);/g;
  const resources = [...source.matchAll(declaration)];
  const body = source.replace(declaration, "");
  const bindings: CloudSpatialProxyBinding[] = [];
  for (const match of resources) {
    const [, groupText, bindingText, address = "", name, type] = match;
    if (!new RegExp(`\\b${name}\\b`).test(body)) {
      source = source.replace(match[0], "");
      continue;
    }
    const group = Number(groupText),
      binding = Number(bindingText);
    const entry: GPUBindGroupLayoutEntry = {
      binding,
      visibility: GPUShaderStage.COMPUTE,
    };
    let kind: CloudSpatialProxyBinding["kind"];
    if (address === "uniform") {
      kind = "uniform";
      entry.buffer = {
        type: "uniform",
        minBindingSize: name === "cloud" ? 784 : 32,
      };
    } else if (address.replace(/\s/g, "") === "storage,read") {
      kind = "storage";
      entry.buffer = {
        type: "read-only-storage",
        minBindingSize: name === "cloudWeatherMaterials" ? 160 : 48,
      };
    } else if (type.startsWith("texture_storage_2d_array<rgba32float")) {
      kind = "storageTexture";
      entry.storageTexture = {
        access: "write-only",
        format: "rgba32float",
        viewDimension: "2d-array",
      };
    } else if (type === "sampler") {
      kind = "sampler";
      entry.sampler = { type: "filtering" };
    } else if (/^texture_(2d_array|3d)<f32>$/.test(type.trim())) {
      kind = "texture";
      entry.texture = {
        viewDimension: type.includes("3d") ? "3d" : "2d-array",
        sampleType: name === "proxyMipSource" ? "unfilterable-float" : "float",
      };
    } else {
      throw new Error("Unsupported cloud geographic producer binding.");
    }
    if (
      bindings.some(
        (value) => value.group === group && value.binding === binding,
      )
    ) {
      throw new Error("Aliased cloud geographic producer binding.");
    }
    bindings.push({ group, binding, name, kind, entry });
  }
  return {
    source,
    bindings: bindings.sort(
      (a, b) => a.group - b.group || a.binding - b.binding,
    ),
  };
}

export function cloudSpatialProxyProgramSources(
  inputs: CloudSpatialProxyInputs,
): {
  source: string;
  mipSource: string;
  bindings: CloudSpatialProxyBinding[];
  mipBindings: CloudSpatialProxyBinding[];
  buildBytes: 32 | 48;
} | null {
  if (inputs.formedMoments) {
    if (!inputs.formedMoments.current()) {
      return null;
    }
    return cloudFormedNodeProgramSources(inputs.formedMoments.plan);
  }
  const allowed =
    ShaderDefineHi.CLOUD_GEOGRAPHIC_WIND |
    ShaderDefineHi.CLOUD_WEATHER_VERTICAL |
    ShaderDefineHi.CLOUD_WEATHER_POPULATIONS |
    ShaderDefineHi.CLOUD_JOINT_SPATIAL_PROXY |
    ShaderDefineHi.CLOUD_NOISE_BAKED_ONLY |
    ShaderDefineHi.CLOUD_MORPHOLOGY_BASE_ONLY;
  if (
    inputs.transition ||
    (inputs.populations &&
      (inputs.definesHi & ShaderDefineHi.CLOUD_JOINT_SPATIAL_PROXY) !== 0) ||
    (inputs.definesHi & ~allowed) !== 0 ||
    (inputs.definesExt & ~ShaderDefineExt.CLOUD_WEATHER_MATERIAL) !== 0
  ) {
    return null;
  }
  const flags = inputs.definesHi | ShaderDefineHi.CLOUD_NOISE_BAKED_ONLY;
  const selected = preprocess(
    [inputs.source, Columns, Material, Population].join("\n"),
    0,
    flags,
    inputs.definesExt,
  );
  const compute = cloudDensityComputeProgram(
    selected,
    "",
    "cloudSpatialProxyBuildMain",
  );
  const reflected = cloudSpatialProxyReflection(compute);
  const mip = cloudSpatialProxyReflection(preprocess(Mips, 0, flags, 0));
  const limits = inputs.device.limits;
  const valid = (bindings: readonly CloudSpatialProxyBinding[]): boolean =>
    bindings.every((value) => value.group < 2) &&
    bindings.filter((value) => value.kind === "texture").length <=
      Math.min(16, limits.maxSampledTexturesPerShaderStage) &&
    bindings.filter((value) => value.kind === "storage").length <=
      Math.min(8, limits.maxStorageBuffersPerShaderStage) &&
    bindings.filter((value) => value.kind === "storageTexture").length <=
      limits.maxStorageTexturesPerShaderStage &&
    bindings.filter((value) => value.kind === "uniform").length <=
      limits.maxUniformBuffersPerShaderStage &&
    bindings.filter((value) => value.kind === "sampler").length <=
      limits.maxSamplersPerShaderStage;
  if (!valid(reflected.bindings) || !valid(mip.bindings)) {
    return null;
  }
  const allowedSource = new Set([3, 4, 5, 6, 7, 8, 15, 31]);
  if (
    reflected.bindings.some((value) =>
      value.group === 0
        ? !allowedSource.has(value.binding)
        : ![0, 1].includes(value.binding),
    )
  ) {
    return null;
  }
  return {
    source: reflected.source,
    mipSource: mip.source,
    bindings: reflected.bindings,
    mipBindings: mip.bindings,
    buildBytes: 32,
  };
}

interface ModuleOwner {
  cache: WebGPUShaderModuleCache;
  sources: Map<string, number>;
  lost: boolean;
}
const modules = new WeakMap<GPUDevice, ModuleOwner>();
const programs = new WeakMap<
  GPUDevice,
  Map<string, Promise<CloudSpatialProxyProgram>>
>();
function moduleOwner(device: GPUDevice): ModuleOwner {
  let owner = modules.get(device);
  if (!owner) {
    owner = {
      cache: new WebGPUShaderModuleCache(device),
      sources: new Map(),
      lost: false,
    };
    modules.set(device, owner);
    const current = owner;
    void device.lost?.then(() => {
      current.lost = true;
      current.cache.destroy();
      current.sources.clear();
      programs.delete(device);
    });
  }
  return owner;
}
function sourceSalt(owner: ModuleOwner, source: string): number {
  let salt = owner.sources.get(source);
  if (salt === undefined) {
    salt = owner.sources.size + 1;
    owner.sources.set(source, salt);
  }
  return salt;
}

export function requestCloudSpatialProxyProgram(
  inputs: CloudSpatialProxyInputs,
): Promise<CloudSpatialProxyProgram | null> {
  const owner = moduleOwner(inputs.device);
  if (owner.lost) {
    return Promise.reject(new Error("Cloud proxy device is lost."));
  }
  const source = cloudSpatialProxyProgramSources(inputs);
  if (!source) {
    return Promise.resolve(null);
  }
  let cache = programs.get(inputs.device);
  if (!cache) {
    cache = new Map();
    programs.set(inputs.device, cache);
  }
  const key = JSON.stringify([
    inputs.definesHi,
    inputs.definesExt,
    source.source,
    source.mipSource,
    source.bindings,
    source.mipBindings,
  ]);
  const old = cache.get(key);
  if (old) {
    return old;
  }
  const device = inputs.device;
  const layout = (
    bindings: readonly CloudSpatialProxyBinding[],
    group: number,
  ): GPUBindGroupLayout =>
    device.createBindGroupLayout({
      entries: bindings
        .filter((value) => value.group === group)
        .map((value) => value.entry),
    });
  const sourceLayout = layout(source.bindings, 0),
    outputLayout = layout(source.bindings, 1),
    mipLayout = layout(source.mipBindings, 0);
  const result = requestCloudProducerPair(device, [
    () =>
      device.createComputePipelineAsync({
        label: "Cloud geographic columns",
        layout: device.createPipelineLayout({
          bindGroupLayouts: [sourceLayout, outputLayout],
        }),
        compute: {
          module: owner.cache.getOrCreate(
            ShaderSourceId.CLOUD_SPATIAL_PROXY_COLUMNS,
            source.source,
            0,
            "Cloud geographic columns",
            sourceSalt(owner, source.source),
            inputs.definesHi,
            inputs.definesExt,
          ),
          entryPoint: "cloudSpatialProxyBuildMain",
        },
      }),
    () =>
      device.createComputePipelineAsync({
        label: "Cloud geographic hierarchy",
        layout: device.createPipelineLayout({ bindGroupLayouts: [mipLayout] }),
        compute: {
          module: owner.cache.getOrCreate(
            ShaderSourceId.CLOUD_SPATIAL_PROXY_MIPS,
            source.mipSource,
            0,
            "Cloud geographic hierarchy",
            sourceSalt(owner, source.mipSource),
            inputs.definesHi,
            inputs.definesExt,
          ),
          entryPoint: "cloudSpatialProxyMipMain",
        },
      }),
  ]).then(([columns, mips]) => ({
    ...source,
    columns,
    mips,
    sourceLayout,
    outputLayout,
    mipLayout,
  }));
  cache.set(key, result);
  result.catch(() => cache!.delete(key));
  return result;
}
