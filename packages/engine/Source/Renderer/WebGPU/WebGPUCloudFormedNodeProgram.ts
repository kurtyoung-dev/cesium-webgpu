import Columns from "../../Shaders/WebGPU/Compute/CloudFormedNodeColumns.js";
import Mips from "../../Shaders/WebGPU/Compute/CloudFormedNodeMips.js";
import Material from "../../Shaders/WebGPU/Compute/CloudSpatialProxyMaterial.js";
import { preprocess } from "./WebGPUShaderPreprocessor.js";
import { ShaderDefineHi } from "./WebGPUShaderDefines.js";
import { cloudDensityComputeProgram } from "./WebGPUCloudDensityCacheProgram.js";
import {
  cloudSpatialProxyReflection,
  type CloudSpatialProxyBinding,
} from "./WebGPUCloudSpatialProxyProgram.js";
import type { CloudFormedNodePlan } from "./WebGPUCloudFormedNodePlan.js";

export function cloudFormedNodeProgramSources(plan: CloudFormedNodePlan): {
  source: string;
  mipSource: string;
  bindings: CloudSpatialProxyBinding[];
  mipBindings: CloudSpatialProxyBinding[];
  buildBytes: 48;
  mipDomainBytes: 32;
} | null {
  if (!plan.current()) {
    return null;
  }
  const inputs = plan.source.inputs;
  const flags = inputs.definesHi | ShaderDefineHi.CLOUD_NOISE_BAKED_ONLY;
  // Select the caller's actual detailed law before generic closure extraction.
  const selected = preprocess(
    [inputs.source, Columns, Material].join("\n"),
    0,
    flags,
    inputs.definesExt,
  );
  const column = cloudSpatialProxyReflection(
    cloudDensityComputeProgram(selected, "", "cloudSpatialProxyBuildMain"),
  );
  const mip = cloudSpatialProxyReflection(preprocess(Mips, 0, flags, 0));
  for (const binding of column.bindings) {
    if (binding.name === "cloudSpatialProxyBuild") {
      binding.entry.buffer!.minBindingSize = 48;
    }
    if (binding.name === "cloudFormedNodeWeights") {
      binding.entry.buffer!.minBindingSize = 4;
    }
  }
  for (const binding of mip.bindings) {
    if (binding.name === "cloudFormedNodeMipDomain") {
      binding.entry.buffer!.minBindingSize = 32;
    }
  }
  const limits = inputs.device.limits;
  const supported = (bindings: readonly CloudSpatialProxyBinding[]): boolean =>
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
  const sourceBindings = new Set([3, 4, 5, 6, 7, 8, 15, 31]);
  if (
    !supported(column.bindings) ||
    !supported(mip.bindings) ||
    column.bindings.some((value) =>
      value.group === 0
        ? !sourceBindings.has(value.binding)
        : ![0, 1, 2].includes(value.binding),
    ) ||
    mip.bindings.some(
      (value) => value.group !== 0 || ![0, 1, 2].includes(value.binding),
    )
  ) {
    return null;
  }
  return {
    source: column.source,
    mipSource: mip.source,
    bindings: column.bindings,
    mipBindings: mip.bindings,
    buildBytes: 48,
    mipDomainBytes: 32,
  };
}
