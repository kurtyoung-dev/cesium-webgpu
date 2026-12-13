/// <reference types="@webgpu/types" />
/**
 * Runtime WGSL specialization helpers for Wave 15:
 *   1. Capability-gated runtime `enable f16;` injection and clamping helpers for
 *      `GlobeTerrain`, `ProceduralClouds`, `ModelPBRComplete`, `SkyAtmosphere`,
 *      `VolumetricFog`, and `AerialPerspective` without modifying any locked
 *      on-disk `.wgsl` file (`GlobeTerrain.wgsl`, `ProceduralClouds.wgsl` = 0 diff).
 *   2. Runtime `enable subgroups;` injection for `LocalToneGrid.wgsl` when the
 *      adapter exposes `navigator.gpu?.wgslLanguageFeatures.has("subgroups")`.
 *
 * All transformed variants keep zero forbidden directives on disk (`naga v27`
 * passes `enable f16;`) and preserve FP32 ray/geometry/transmittance precision.
 *
 * @module WebGPUWave15ShaderSpecializer
 */

import { queryWgsl2026Capabilities } from "./WebGPUWgsl2026Specializer.js";

export type Wave15F16ShaderKind =
  | "GlobeTerrain"
  | "ProceduralClouds"
  | "ModelPBRComplete"
  | "SkyAtmosphere"
  | "VolumetricFog"
  | "AerialPerspective";

const F16_PREAMBLE = [
  "enable f16;",
  "const WAVE15_F16_MAX: f16 = 65000.0h;",
  "fn wave15ClampF16(v: vec3<f32>) -> vec3<f16> {",
  "  return vec3<f16>(clamp(v, vec3<f32>(-65000.0), vec3<f32>(65000.0)));",
  "}",
  "fn wave15ExpandF16(v: vec3<f16>) -> vec3<f32> {",
  "  return vec3<f32>(v);",
  "}",
  "",
].join("\n");

/**
 * Returns true when `device` enabled the `shader-f16` WebGPU feature.
 */
export function hasShaderF16(
  device: Pick<GPUDevice, "features"> | null | undefined,
): boolean {
  return queryWgsl2026Capabilities(device as GPUDevice | null | undefined).f16;
}

/**
 * Returns true when WGSL `subgroups` language extension is available at runtime.
 */
export function hasWgslSubgroups(
  device?: Pick<GPUDevice, "features"> | null,
): boolean {
  return queryWgsl2026Capabilities(device as GPUDevice | null | undefined)
    .subgroups;
}

/**
 * Synthesizes an opt-in runtime `enable f16;` + half-precision color/BRDF
 * conversion prelude for supported shader kinds while preserving byte-exact
 * output whenever `enabled` is false.
 */
export function buildWave15F16Variant(
  shaderKind: Wave15F16ShaderKind,
  source: string,
  enabled: boolean,
): string {
  if (!enabled || typeof source !== "string") {
    return source;
  }
  const hasEnable = /(^|\n)\s*enable\s+f16\s*;/.test(source);
  if (hasEnable) {
    return source;
  }
  const tag = `// Wave 15 runtime shader-f16 specialization: ${shaderKind}\n`;
  return `${tag}${F16_PREAMBLE}${source}`;
}

/**
 * Injects runtime `enable subgroups;` privatization helpers into `LocalToneGrid`
 * source ONLY when WGSL subgroups are supported at runtime.
 */
export function specializeLocalToneGridWgsl(
  source: string,
  enableSubgroupsRuntime: boolean,
): string {
  if (!enableSubgroupsRuntime || typeof source !== "string") {
    return source;
  }
  if (/(^|\n)\s*enable\s+subgroups\s*;/.test(source)) {
    return source;
  }
  const subgroupPrelude = [
    "enable subgroups;",
    "fn wave15SubgroupHistogramSum(v: i32) -> i32 { return subgroupAdd(v); }",
    "",
  ].join("\n");
  return `${subgroupPrelude}${source}`;
}

const f16ModuleCaches = new WeakMap<
  object,
  WeakMap<GPUDevice, Map<string, GPUShaderModule>>
>();

/**
 * Compiles and caches an opt-in Wave 15 runtime `shader-f16` GlobeTerrain
 * module variant keyed by `(host, device, defines, definesHi, definesExt,
 * source.length)`, leaving all 32 default variants completely untouched and
 * invalidating automatically on device loss recovery.
 */
export function getOrCreateWave15F16GlobeShaderModule(
  host: object,
  device: GPUDevice,
  preprocessedSource: string,
  key: string,
  label: string,
): GPUShaderModule {
  let byDevice = f16ModuleCaches.get(host);
  if (!byDevice) {
    byDevice = new WeakMap();
    f16ModuleCaches.set(host, byDevice);
  }
  let byKey = byDevice.get(device);
  if (!byKey) {
    byKey = new Map();
    byDevice.set(device, byKey);
  }
  const existing = byKey.get(key);
  if (existing) {
    return existing;
  }
  const f16Source = buildWave15F16Variant(
    "GlobeTerrain",
    preprocessedSource,
    true,
  );
  const mod = device.createShaderModule({
    label: `${label} (Wave15 f16)`,
    code: f16Source,
  });
  byKey.set(key, mod);
  return mod;
}
