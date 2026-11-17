/**
 * `@builtin(primitive_index)` capability detection and pipeline-augmentation
 * utilities.
 *
 * `@builtin(primitive_index)` is a WGSL fragment-shader builtin that gives the
 * triangle index (0..N-1) of the rasterized primitive within the current draw
 * call. It enables wireframe overlays, per-face debug coloring, and per-
 * triangle picking *without* a geometry shader and without a separate pick
 * framebuffer pass.
 *
 * WebGL has no equivalent — `gl_PrimitiveID` exists only in geometry shaders,
 * which WebGL doesn't expose. So this is a WebGPU-only capability.
 *
 * The builtin belongs to an optional WebGPU feature. A module may use it only
 * on a device created with the `primitive-index` feature, and only when the
 * module opens with the `enable primitive_index;` directive, which like every
 * WGSL directive must precede all declarations. On any other device, or
 * without the directive, `createShaderModule` reports a validation error.
 *
 * Companion WGSL chunk: `Shaders/WebGPU/chunks/functions/csm_primitiveIndex.wgsl`
 * provides `csm_debugFaceColor`, `csm_encodePrimitiveIndex`, and
 * `csm_isWireframeEdge` helpers.
 *
 * @example
 * if (WebGPUPrimitiveIndexUtils.isSupported(device)) {
 *   const faceColorFS = device.createShaderModule({
 *     code: WebGPUPrimitiveIndexUtils.generateFaceColorWGSL(),
 *   });
 * }
 * @module WebGPUPrimitiveIndexUtils
 */

/// <reference types="@webgpu/types" />

/**
 * The WebGPU feature a device must be created with before any of its shader
 * modules may read `@builtin(primitive_index)`.
 */
export const PRIMITIVE_INDEX_FEATURE = "primitive-index" as GPUFeatureName;

/**
 * The WGSL directive a module must open with to read
 * `@builtin(primitive_index)`. It must come before every declaration.
 */
export const PRIMITIVE_INDEX_ENABLE_DIRECTIVE = "enable primitive_index;";

/**
 * Utilities for the WebGPU `@builtin(primitive_index)` fragment input.
 */
export class WebGPUPrimitiveIndexUtils {
  /**
   * Whether shader modules created on `device` may read
   * `@builtin(primitive_index)`: true exactly when the device was created
   * with the `primitive-index` feature. A device's feature set is fixed at
   * creation, so the answer never changes for a given device.
   */
  static isSupported(device: GPUDevice): boolean {
    return device.features.has(PRIMITIVE_INDEX_FEATURE);
  }

  /**
   * Generates a fragment shader that draws each triangle in a deterministic
   * distinct color, useful for visually inspecting tile triangulation,
   * polygon earcut output, or model mesh structure.
   *
   * The shader reads no vertex-stage varying, so its module can pair with any
   * vertex module that emits clip-space positions. The text is a complete
   * fragment module that opens with the `enable primitive_index;` directive:
   * create it as a module of its own (concatenated after other declarations,
   * the directive would no longer come first), on a device for which
   * {@link WebGPUPrimitiveIndexUtils.isSupported} is true.
   */
  static generateFaceColorWGSL(): string {
    return `
${PRIMITIVE_INDEX_ENABLE_DIRECTIVE}

@fragment
fn fragmentMain(@builtin(primitive_index) primIndex: u32)
    -> @location(0) vec4<f32> {
  let r = f32((primIndex * 73u) & 255u) / 255.0;
  let g = f32((primIndex * 151u + 31u) & 255u) / 255.0;
  let b = f32((primIndex * 211u + 89u) & 255u) / 255.0;
  return vec4<f32>(r, g, b, 1.0);
}
`.trim();
  }

  /**
   * Generates a fragment shader that encodes the triangle index as a 32-bit
   * RGBA8 color, suitable for readback through a pick framebuffer to perform
   * per-triangle picking without a separate pick render pass.
   * Like {@link WebGPUPrimitiveIndexUtils.generateFaceColorWGSL}, the text is
   * a complete fragment module that opens with `enable primitive_index;`.
   */
  static generatePrimitivePickWGSL(): string {
    return `
${PRIMITIVE_INDEX_ENABLE_DIRECTIVE}

@fragment
fn fragmentMain(@builtin(primitive_index) primIndex: u32)
    -> @location(0) vec4<f32> {
  let r = f32((primIndex >>  0u) & 255u) / 255.0;
  let g = f32((primIndex >>  8u) & 255u) / 255.0;
  let b = f32((primIndex >> 16u) & 255u) / 255.0;
  let a = f32((primIndex >> 24u) & 255u) / 255.0;
  return vec4<f32>(r, g, b, a);
}
`.trim();
  }

  /**
   * Decodes the RGBA8 color produced by `generatePrimitivePickWGSL()` back
   * into a triangle index. Use after `device.queue.copyTextureToBuffer` +
   * mapAsync.
   */
  static decodePrimitivePick(rgba: Uint8Array, offset: number = 0): number {
    return (
      rgba[offset] |
      (rgba[offset + 1] << 8) |
      (rgba[offset + 2] << 16) |
      (rgba[offset + 3] << 24)
    );
  }
}

export default WebGPUPrimitiveIndexUtils;
