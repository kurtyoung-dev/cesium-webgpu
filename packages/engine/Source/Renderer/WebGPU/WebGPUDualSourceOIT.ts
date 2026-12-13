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

// OIT composite shader: combines accumulation + revealage textures with opaque scene
export const OIT_COMPOSITE_WGSL = /* wgsl */ `
struct VertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@group(0) @binding(0) var accumulationTex: texture_2d<f32>;
@group(0) @binding(1) var revealageTex: texture_2d<f32>;
@group(0) @binding(2) var oitSampler: sampler;

@vertex
fn vertexMain(@builtin(vertex_index) vertexIndex: u32) -> VertexOutput {
  // Fullscreen triangle
  var positions = array<vec2<f32>, 3>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>( 3.0, -1.0),
    vec2<f32>(-1.0,  3.0)
  );
  var uvs = array<vec2<f32>, 3>(
    vec2<f32>(0.0, 1.0),
    vec2<f32>(2.0, 1.0),
    vec2<f32>(0.0, -1.0)
  );
  var out: VertexOutput;
  out.position = vec4<f32>(positions[vertexIndex], 0.0, 1.0);
  out.uv = uvs[vertexIndex];
  return out;
}

@fragment
fn fragmentMain(in: VertexOutput) -> @location(0) vec4<f32> {
  let accum = textureSample(accumulationTex, oitSampler, in.uv);
  let reveal = textureSample(revealageTex, oitSampler, in.uv).r;

  // Avoid division by zero
  let eps = 0.00001;

  // Weighted blended OIT composite
  let averageColor = accum.rgb / max(accum.a, eps);

  // revealage is the product of (1-alpha) for all fragments
  // So alpha = 1 - revealage
  let alpha = 1.0 - reveal;

  return vec4<f32>(averageColor * alpha, alpha);
}
`;

export default buildDualSourceOITHeader;
