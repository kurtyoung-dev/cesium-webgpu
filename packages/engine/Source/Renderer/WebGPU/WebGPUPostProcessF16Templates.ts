/// <reference types="@webgpu/types" />
/**
 * Unified `SHADER_F16` (`ShaderDefineExt.SHADER_F16`) preprocessor template
 * resolver for WebGPU post-processing shaders, plus device capability helper
 * for automatic `shader-f16` selection when requested.
 *
 * All post-process shaders carrying `//>>ifdef SHADER_F16` blocks preprocess
 * to their exact historical `f32` source when `useShaderF16 === false`, and to
 * their `enable f16;` half-precision source when `useShaderF16 === true`.
 *
 * @module WebGPUPostProcessF16Templates
 */

import { preprocess } from "./WebGPUShaderPreprocessor.js";
import {
  ShaderDefineExt,
  type ShaderDefineLoMask,
} from "./WebGPUShaderDefines.js";

export function resolvePostProcessF16Source<T = string>(
  unifiedWgsl: T,
  useShaderF16: boolean,
  fallbackF16Token?: T,
): T | string {
  if (typeof unifiedWgsl !== "string") {
    return useShaderF16 && fallbackF16Token !== undefined
      ? fallbackF16Token
      : unifiedWgsl;
  }
  const definesExt = useShaderF16
    ? (ShaderDefineExt.SHADER_F16 as unknown as number)
    : 0;
  return preprocess(unifiedWgsl, 0 as ShaderDefineLoMask, 0, definesExt);
}

/**
 * Resolve whether half-precision (`shader-f16`) post-process shaders should be
 * used given an optional caller preference (`boolean | undefined`) and a live
 * `GPUDevice`. When `explicitPreference` is omitted (`undefined`), enables f16
 * automatically iff `device.features.has("shader-f16")` is true.
 */
export function resolveAutoShaderF16(
  device: { features?: { has?: (name: string) => boolean } } | null | undefined,
  explicitPreference?: boolean,
): boolean {
  const deviceHasF16 = Boolean(device?.features?.has?.("shader-f16"));
  if (!deviceHasF16) {
    return false;
  }
  if (explicitPreference === undefined) {
    return true;
  }
  return Boolean(explicitPreference);
}

export default resolvePostProcessF16Source;
