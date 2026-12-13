/// <reference types="@webgpu/types" />
/**
 * Optional `@blend_src(0)` / `@blend_src(1)` dual-source blending transmittance
 * and `var<immediate>` push-constant fast-path helpers for `WebGPUOIT`, gated
 * by `ShaderDefineExt.DUAL_SOURCE_OIT` when `device.features.has("dual-source-blending")`.
 *
 * When dual-source blending is supported and enabled, translucent fragments can
 * emit weighted color on `@location(0) @blend_src(0)` and per-channel `(1 - alpha)`
 * transmittance on `@location(0) @blend_src(1)` into a single color target
 * without allocating a separate `r8unorm` revealage render target. When
 * unavailable or disabled, callers fall back seamlessly to the 2-target MRT
 * Weighted Blended OIT path.
 *
 * @module WebGPUDualSourceOIT
 */

import { preprocess } from "./WebGPUShaderPreprocessor.js";
import {
  ShaderDefineExt,
  type ShaderDefineLoMask,
} from "./WebGPUShaderDefines.js";

export const DUAL_SOURCE_OIT_TEMPLATE_WGSL = /* wgsl */ `
//>>ifdef DUAL_SOURCE_OIT
enable dual_source_blending;

struct DualSourceOITImmediateParams {
  weightScale: f32,
  alphaClampMax: f32,
  nearDepthNdc: f32,
  reverseZ: f32,
};

struct DualSourceOITOutput {
  @location(0) @blend_src(0) premulAccum: vec4<f32>,
  @location(0) @blend_src(1) transmittance: vec4<f32>,
};

fn csm_dualSourceOitOutput(premulColor: vec4<f32>, weightScale: f32) -> DualSourceOITOutput {
  let a = clamp(premulColor.a, 0.0, 0.9999);
  var out: DualSourceOITOutput;
  out.premulAccum = vec4<f32>(premulColor.rgb * weightScale, a);
  out.transmittance = vec4<f32>(1.0 - a, 1.0 - a, 1.0 - a, 1.0 - a);
  return out;
}
//>>else
struct FallbackSingleTargetOITOutput {
  @location(0) premulAccum: vec4<f32>,
};

fn csm_dualSourceOitOutput(premulColor: vec4<f32>, weightScale: f32) -> FallbackSingleTargetOITOutput {
  var out: FallbackSingleTargetOITOutput;
  out.premulAccum = vec4<f32>(premulColor.rgb * weightScale, clamp(premulColor.a, 0.0, 0.9999));
  return out;
}
//>>endif
`;

export function supportsDualSourceBlending(
  device: { features?: { has?: (name: string) => boolean } } | null | undefined,
): boolean {
  return Boolean(device?.features?.has?.("dual-source-blending"));
}

export function supportsImmediatePushConstants(
  device: { features?: { has?: (name: string) => boolean } } | null | undefined,
): boolean {
  return Boolean(
    device?.features?.has?.("immediates") ||
    device?.features?.has?.("chromium-experimental-immediate-data"),
  );
}

export function buildDualSourceOITHeader(enableDualSource: boolean): string {
  const extMask = enableDualSource
    ? (ShaderDefineExt.DUAL_SOURCE_OIT as unknown as number)
    : 0;
  return preprocess(
    DUAL_SOURCE_OIT_TEMPLATE_WGSL,
    0 as ShaderDefineLoMask,
    0,
    extMask,
  );
}

/**
 * Build the single-attachment `GPUColorTargetState` using WebGPU dual-source
 * blend factors (`one` + `src1` for color/transmittance attenuation) when
 * `dual-source-blending` is active, or standard premultiplied alpha fallback
 * otherwise.
 */
export function buildDualSourceColorTargetState(
  format: GPUTextureFormat,
  enableDualSource: boolean,
): GPUColorTargetState {
  if (!enableDualSource) {
    return {
      format,
      blend: {
        color: {
          srcFactor: "one",
          dstFactor: "one-minus-src-alpha",
          operation: "add",
        },
        alpha: {
          srcFactor: "one",
          dstFactor: "one-minus-src-alpha",
          operation: "add",
        },
      },
      writeMask: GPUColorWrite.ALL,
    };
  }
  return {
    format,
    blend: {
      color: {
        srcFactor: "one" as GPUBlendFactor,
        dstFactor: "src1" as GPUBlendFactor,
        operation: "add",
      },
      alpha: {
        srcFactor: "zero" as GPUBlendFactor,
        dstFactor: "src1-alpha" as GPUBlendFactor,
        operation: "add",
      },
    },
    writeMask: GPUColorWrite.ALL,
  };
}

export default buildDualSourceOITHeader;
