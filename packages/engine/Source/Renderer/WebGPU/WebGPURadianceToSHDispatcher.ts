/// <reference types="@webgpu/types" />
/**
 * Specialized `@workgroup_size(256)` spherical-harmonic (L2) radiance cubemap
 * projection pipeline builder for `ProjectRadianceToSH.wgsl`.
 *
 * Selects the `enable subgroups; subgroupAdd(...)` fast-path (`IBL_SH_SUBGROUPS`)
 * when `device.features.has("subgroups")`, and falls back to the 256-thread
 * `var<workgroup>` shared-memory tree reduction when `subgroups` is unavailable
 * or the device rejects the subgroup variant.
 *
 * @module WebGPURadianceToSHDispatcher
 */

import ProjectRadianceToSHWGSL from "../../Shaders/WebGPU/Compute/ProjectRadianceToSH.js";
import { preprocess } from "./WebGPUShaderPreprocessor.js";
import {
  ShaderDefineExt,
  type ShaderDefineLoMask,
} from "./WebGPUShaderDefines.js";
import {
  warnWebGPUFallbackOnce,
  type FallbackLogContext,
} from "./WebGPUFallbackWarning.js";

export interface RadianceToSHKernel {
  pipeline: GPUComputePipeline;
  bindGroupLayout: GPUBindGroupLayout;
  usesSubgroups: boolean;
  wgslCode: string;
}

const SUBGROUP_RADIANCE_TO_SH_WGSL = /* wgsl */ `
enable subgroups;

@group(0) @binding(0) var radianceCube: texture_cube<f32>;
@group(0) @binding(1) var radianceSampler: sampler;
@group(0) @binding(2) var<storage, read_write> shOut: SHOut;
@group(0) @binding(3) var<uniform> params: Params;

struct SHOut {
  c: array<vec4<f32>, 9>,
  control: vec4<f32>,
};

struct Params {
  intensity: f32,
  _pad0: f32,
  _pad1: f32,
  _pad2: f32,
};

const TWO_SQRT_PI: f32 = 3.5449077018110318;
const PI: f32 = 3.14159265358979323846;
const SAMPLES: i32 = 256;
const SOLID_ANGLE: f32 = 1.0 / 256.0;

fn computeShBasis(index: u32, s: vec3<f32>) -> f32 {
  switch (index) {
    case 0u: { return 1.0 / TWO_SQRT_PI; }
    case 1u: { return -sqrt(3.0) * s.y / TWO_SQRT_PI; }
    case 2u: { return sqrt(3.0) * s.z / TWO_SQRT_PI; }
    case 3u: { return -sqrt(3.0) * s.x / TWO_SQRT_PI; }
    case 4u: { return sqrt(15.0) * s.y * s.x / TWO_SQRT_PI; }
    case 5u: { return -sqrt(15.0) * s.y * s.z / TWO_SQRT_PI; }
    case 6u: { return sqrt(5.0) * (3.0 * s.z * s.z - 1.0) / 2.0 / TWO_SQRT_PI; }
    case 7u: { return -sqrt(15.0) * s.x * s.z / TWO_SQRT_PI; }
    case 8u: { return sqrt(15.0) * (s.x * s.x - s.y * s.y) / 2.0 / TWO_SQRT_PI; }
    default: { return 0.0; }
  }
}

fn vdcRadicalInverse(iIn: i32) -> f32 {
  return f32(reverseBits(u32(max(iIn, 0)))) * 2.3283064365386963e-10;
}

fn hammersley2D(i: i32, N: i32) -> vec2<f32> {
  return vec2<f32>(f32(i) / f32(N), vdcRadicalInverse(i));
}

var<workgroup> sgSums: array<vec3<f32>, 64>;

@compute @workgroup_size(256)
fn main(
  @builtin(local_invocation_id) lid: vec3<u32>,
  @builtin(subgroup_invocation_id) sgLane: u32,
  @builtin(subgroup_size) sgSize: u32,
) {
  let tid = lid.x;
  let sgIdx = tid / max(sgSize, 1u);
  let sgCount = (256u + max(sgSize, 1u) - 1u) / max(sgSize, 1u);

  let xi = hammersley2D(i32(tid), SAMPLES);
  let phi = 2.0 * PI * xi.x;
  let cosTheta = 1.0 - 2.0 * sqrt(max(1.0 - xi.y * xi.y, 0.0));
  let sinTheta = sqrt(max(1.0 - cosTheta * cosTheta, 0.0));
  let direction = normalize(
    vec3<f32>(sinTheta * cos(phi), cosTheta, sinTheta * sin(phi)),
  );
  let lookupDirection = vec3<f32>(-direction.x, -direction.y, direction.z);
  let color = textureSampleLevel(radianceCube, radianceSampler, lookupDirection, 0.0);
  let weightedColor = color.rgb * (SOLID_ANGLE * sinTheta);

  for (var coeffIdx: u32 = 0u; coeffIdx < 9u; coeffIdx = coeffIdx + 1u) {
    let sgTotal = subgroupAdd(weightedColor * computeShBasis(coeffIdx, direction));
    if (sgLane == 0u && sgIdx < 64u) {
      sgSums[sgIdx] = sgTotal;
    }
    workgroupBarrier();

    if (tid == 0u) {
      var total = vec3<f32>(0.0);
      let limit = min(sgCount, 64u);
      for (var s: u32 = 0u; s < limit; s = s + 1u) {
        total = total + sgSums[s];
      }
      shOut.c[coeffIdx] = vec4<f32>(total * params.intensity, 0.0);
    }
    workgroupBarrier();
  }

  if (tid == 0u) {
    shOut.control = vec4<f32>(0.0, 0.0, 0.0, 1.0);
  }
}
`;

export function buildRadianceToSHSource(useSubgroups: boolean): string {
  const definesExt = useSubgroups
    ? (ShaderDefineExt.IBL_SH_SUBGROUPS as unknown as number)
    : 0;
  const unifiedTemplate = `//>>ifdef IBL_SH_SUBGROUPS\n${SUBGROUP_RADIANCE_TO_SH_WGSL}\n//>>else\n${ProjectRadianceToSHWGSL}\n//>>endif`;
  return preprocess(unifiedTemplate, 0 as ShaderDefineLoMask, 0, definesExt);
}

/**
 * Builds the 256-thread `var<workgroup>` tree-reduction pipeline, which runs
 * on every device.
 */
function createSharedMemoryPipeline(
  device: GPUDevice,
  pipelineLayout: GPUPipelineLayout,
): { pipeline: GPUComputePipeline; wgslCode: string } {
  const wgslCode = buildRadianceToSHSource(false);
  const module = device.createShaderModule({
    label: "DynEnvMap SH Module (workgroup-tree, wg256)",
    code: wgslCode,
  });
  const pipeline = device.createComputePipeline({
    label: "DynEnvMap SH Pipeline (workgroup-tree, wg256)",
    layout: pipelineLayout,
    compute: { module, entryPoint: "main" },
  });
  return { pipeline, wgslCode };
}

function buildSubgroupKernel(
  device: GPUDevice,
  pipelineLayout: GPUPipelineLayout,
  bindGroupLayout: GPUBindGroupLayout,
): RadianceToSHKernel | undefined {
  try {
    const wgslCode = buildRadianceToSHSource(true);
    const module = device.createShaderModule({
      label: "DynEnvMap SH Module (subgroups, wg256)",
      code: wgslCode,
    });
    const pipeline = device.createComputePipeline({
      label: "DynEnvMap SH Pipeline (subgroups, wg256)",
      layout: pipelineLayout,
      compute: { module, entryPoint: "main" },
    });
    return { pipeline, bindGroupLayout, usesSubgroups: true, wgslCode };
  } catch {
    return undefined;
  }
}

/**
 * Builds the subgroup kernel inside a `validation` and an `internal` error
 * scope.
 *
 * A device that advertises `subgroups` can still reject the variant, and it
 * reports a rejected shader module or pipeline through its error scopes after
 * the calls return, not by throwing. The kernel is returned at once; when
 * either scope reports an error, the same kernel object is switched to the
 * shared-memory pipeline, so a caller that cached it dispatches the working
 * pipeline from then on, and the switch is reported once on `context`.
 * Dispatches recorded before the device reports the error still use the
 * rejected pipeline.
 *
 * Returns `undefined` when building the variant throws.
 */
function createSubgroupKernel(
  device: GPUDevice,
  pipelineLayout: GPUPipelineLayout,
  bindGroupLayout: GPUBindGroupLayout,
  context: FallbackLogContext | undefined,
): RadianceToSHKernel | undefined {
  const scoped =
    typeof device.pushErrorScope === "function" &&
    typeof device.popErrorScope === "function";
  if (!scoped) {
    return buildSubgroupKernel(device, pipelineLayout, bindGroupLayout);
  }
  device.pushErrorScope("internal");
  device.pushErrorScope("validation");
  const kernel = buildSubgroupKernel(device, pipelineLayout, bindGroupLayout);
  // Scopes pop in the reverse order of their push.
  const validationError = device.popErrorScope();
  const internalError = device.popErrorScope();
  Promise.all([validationError, internalError]).then(
    ([validation, internal]) => {
      const error = validation ?? internal;
      if (kernel && error) {
        const fallback = createSharedMemoryPipeline(device, pipelineLayout);
        kernel.pipeline = fallback.pipeline;
        kernel.usesSubgroups = false;
        kernel.wgslCode = fallback.wgslCode;
        warnWebGPUFallbackOnce(
          context,
          "radiance-to-sh",
          "subgroups",
          () =>
            `The device rejected the subgroup spherical-harmonic projection ` +
            `pipeline (${error.message}); using the shared-memory reduction.`,
        );
      }
    },
    () => {
      // A scope that cannot be popped leaves the kernel as built.
    },
  );
  return kernel;
}

export function createRadianceToSHKernel(
  device: GPUDevice,
  forceDisableSubgroups: boolean = false,
  context?: FallbackLogContext,
): RadianceToSHKernel {
  const supportsSubgroups =
    !forceDisableSubgroups && Boolean(device.features?.has?.("subgroups"));

  const bindGroupLayout = device.createBindGroupLayout({
    label: "DynEnvMap SH BGL",
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.COMPUTE,
        texture: { sampleType: "float", viewDimension: "cube" },
      },
      {
        binding: 1,
        visibility: GPUShaderStage.COMPUTE,
        sampler: { type: "filtering" },
      },
      {
        binding: 2,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: "storage" },
      },
      {
        binding: 3,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: "uniform" },
      },
    ],
  });

  const pipelineLayout = device.createPipelineLayout({
    label: "DynEnvMap SH PipelineLayout",
    bindGroupLayouts: [bindGroupLayout],
  });

  if (supportsSubgroups) {
    const kernel = createSubgroupKernel(
      device,
      pipelineLayout,
      bindGroupLayout,
      context,
    );
    if (kernel) {
      return kernel;
    }
  }

  const fallback = createSharedMemoryPipeline(device, pipelineLayout);
  return {
    pipeline: fallback.pipeline,
    bindGroupLayout,
    usesSubgroups: false,
    wgslCode: fallback.wgslCode,
  };
}

export default createRadianceToSHKernel;
