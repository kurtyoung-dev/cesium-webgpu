/// <reference types="@webgpu/types" />
/**
 * The post-process pipelines whose colour-target format is baked in: the
 * single-pass stages and the identity blit to the canvas.
 *
 * A single-pass stage (Tonemap, ColorGrading, FXAA and every custom stage)
 * bakes its colour-target format into its `GPURenderPipeline`, while the pass
 * that runs it attaches a ping-pong view whose format is the pipeline's
 * current intermediate format. The two must agree or the pass fails
 * validation and the stage renders nothing. The intermediate format follows
 * `highDynamicRange` (rgba16float) and, in SDR, the canvas format, so it can
 * change for the life of a stage that is created only once. The identity blit
 * writes the canvas itself, so it must match the presentation format, which
 * `useHDRCanvasOutput` switches between the preferred format and rgba16float.
 *
 * Rebuilding a stage in place, rather than dropping it and re-adding it, keeps
 * everything it carries that is independent of the target format: its
 * uniform buffer and therefore every value written into it at runtime (the
 * tonemap mode, exposure and dither, the colour grade, the FXAA texel size and
 * `hdrMode`), its enabled flag, its shader module and its bind-group layout.
 * Only the render pipeline, which is the one format-bound object, is replaced.
 *
 * @module WebGPUPostProcessFormatPipelines
 */

import {
  makeBindGroupLayout,
  texture,
  sampler,
  Stage,
} from "./WebGPUBindGroupLayoutHelpers.js";
import type { NegotiatedCanvasColorSpace } from "./WebGPUContextCanvasConfig.js";

/**
 * The fields of a compiled single-pass stage that a retarget reads and
 * replaces. The pipeline's own stage record satisfies it structurally.
 */
export interface RetargetableStage {
  name: string;
  pipeline: GPURenderPipeline;
  bindGroupLayout: GPUBindGroupLayout;
  shaderModule: GPUShaderModule;
  targetFormat: GPUTextureFormat;
  cachedBindGroup?: GPUBindGroup;
  cachedSourceView?: GPUTextureView;
}

/**
 * Builds the fullscreen-triangle render pipeline a single-pass stage runs
 * with. The one descriptor serves both the first compile and every retarget,
 * so the two cannot drift apart.
 */
export function createSinglePassStagePipeline(
  device: GPUDevice,
  name: string,
  shaderModule: GPUShaderModule,
  bindGroupLayout: GPUBindGroupLayout,
  targetFormat: GPUTextureFormat,
): GPURenderPipeline {
  const pipelineLayout = device.createPipelineLayout({
    label: `PostProcess-${name}-PipelineLayout`,
    bindGroupLayouts: [bindGroupLayout],
  });
  return device.createRenderPipeline({
    label: `PostProcess-${name}-Pipeline`,
    layout: pipelineLayout,
    vertex: { module: shaderModule, entryPoint: "vertexMain" },
    fragment: {
      module: shaderModule,
      entryPoint: "fragmentMain",
      targets: [{ format: targetFormat }],
    },
    primitive: { topology: "triangle-list" },
  });
}

/**
 * Rebuilds, on the device that compiled them, the render pipeline of every
 * stage whose baked target format differs from `targetFormat`. Stages already
 * at that format, and null slots, are left untouched, so calling this on a
 * plain resize compiles nothing.
 *
 * The device must be the one each stage's module and layout were created on:
 * GPU objects cannot cross devices, and a device change is served by the
 * pipeline's owner dropping the whole pipeline.
 *
 * @returns The number of stages rebuilt.
 */
export function retargetSinglePassStages(
  device: GPUDevice,
  stages: ReadonlyArray<RetargetableStage | null>,
  targetFormat: GPUTextureFormat,
): number {
  let rebuilt = 0;
  for (const stage of stages) {
    if (!stage || stage.targetFormat === targetFormat) {
      continue;
    }
    stage.pipeline = createSinglePassStagePipeline(
      device,
      stage.name,
      stage.shaderModule,
      stage.bindGroupLayout,
      targetFormat,
    );
    stage.targetFormat = targetFormat;
    // The layout is unchanged, but the cached group was built against the
    // ping-pong view the format change has just replaced.
    stage.cachedBindGroup = undefined;
    stage.cachedSourceView = undefined;
    rebuilt++;
  }
  return rebuilt;
}

/**
 * Output color-space conversion modes for the terminal canvas blit pass.
 *
 * Specialized per pipeline variant so the default pass-through (`IDENTITY`)
 * compiles to a single `textureSample` with zero uniform buffers and zero
 * shader branches.
 */
export const IdentityBlitColorMode = Object.freeze({
  /** Direct pass-through (SDR `srgb`, or linear Rec.709 HDR into `srgb-linear`). */
  IDENTITY: 0,
  /** Linear Rec.709 HDR -> linear Display-P3 (`display-p3-linear` swapchain). */
  LINEAR_REC709_TO_DISPLAY_P3_LINEAR: 1,
  /** Linear Rec.709 HDR -> extended gamma Display-P3 (`display-p3` swapchain fallback). */
  LINEAR_REC709_TO_DISPLAY_P3_GAMMA: 2,
  /** sRGB-encoded SDR source -> linear `srgb-linear` swapchain. */
  SRGB_TO_SRGB_LINEAR: 3,
  /** sRGB-encoded SDR source -> linear `display-p3-linear` swapchain. */
  SRGB_TO_DISPLAY_P3_LINEAR: 4,
});

export type IdentityBlitColorModeValue =
  (typeof IdentityBlitColorMode)[keyof typeof IdentityBlitColorMode];

export function resolveIdentityBlitColorMode(
  hdrCanvasOutput: boolean,
  hdrOutputMode: boolean,
  negotiatedColorSpace: NegotiatedCanvasColorSpace = "srgb",
): IdentityBlitColorModeValue {
  if (!hdrCanvasOutput) {
    return IdentityBlitColorMode.IDENTITY;
  }
  if (hdrOutputMode) {
    if (negotiatedColorSpace === "display-p3-linear") {
      return IdentityBlitColorMode.LINEAR_REC709_TO_DISPLAY_P3_LINEAR;
    }
    if (negotiatedColorSpace === "display-p3") {
      return IdentityBlitColorMode.LINEAR_REC709_TO_DISPLAY_P3_GAMMA;
    }
    return IdentityBlitColorMode.IDENTITY;
  }
  // `useHDRCanvasOutput` is true while `highDynamicRange` is false: the source
  // framebuffer holds sRGB-encoded colors, so linear swapchains decode once to
  // preserve SDR midtone brightness without washout.
  if (negotiatedColorSpace === "display-p3-linear") {
    return IdentityBlitColorMode.SRGB_TO_DISPLAY_P3_LINEAR;
  }
  if (negotiatedColorSpace === "srgb-linear") {
    return IdentityBlitColorMode.SRGB_TO_SRGB_LINEAR;
  }
  return IdentityBlitColorMode.IDENTITY;
}

function buildIdentityBlitFragmentBody(
  colorMode: IdentityBlitColorModeValue,
): string {
  switch (colorMode) {
    case IdentityBlitColorMode.LINEAR_REC709_TO_DISPLAY_P3_LINEAR:
      return `
  let src = textureSample(srcTex, srcSamp, uv);
  let p3 = rec709ToDisplayP3Linear(src.rgb);
  return vec4f(p3, src.a);`;
    case IdentityBlitColorMode.LINEAR_REC709_TO_DISPLAY_P3_GAMMA:
      return `
  let src = textureSample(srcTex, srcSamp, uv);
  let p3Linear = rec709ToDisplayP3Linear(src.rgb);
  return vec4f(linearToSrgbExtended(p3Linear), src.a);`;
    case IdentityBlitColorMode.SRGB_TO_SRGB_LINEAR:
      return `
  let src = textureSample(srcTex, srcSamp, uv);
  return vec4f(srgbToLinear(src.rgb), src.a);`;
    case IdentityBlitColorMode.SRGB_TO_DISPLAY_P3_LINEAR:
      return `
  let src = textureSample(srcTex, srcSamp, uv);
  let lin = srgbToLinear(src.rgb);
  return vec4f(rec709ToDisplayP3Linear(lin), src.a);`;
    case IdentityBlitColorMode.IDENTITY:
    default:
      return `
  return textureSample(srcTex, srcSamp, uv);`;
  }
}

const _identityBlitCache = new WeakMap<
  GPUDevice,
  Map<
    string,
    { pipeline: GPURenderPipeline; bindGroupLayout: GPUBindGroupLayout }
  >
>();
const _identityBlitInflight = new WeakMap<
  GPUDevice,
  Map<string, Promise<boolean>>
>();

function buildIdentityBlitPipelineSetup(
  device: GPUDevice,
  targetFormat: GPUTextureFormat,
  colorMode: IdentityBlitColorModeValue,
  existingBindGroupLayout?: GPUBindGroupLayout | null,
): {
  descriptor: GPURenderPipelineDescriptor;
  bindGroupLayout: GPUBindGroupLayout;
} {
  const helpers =
    colorMode === IdentityBlitColorMode.IDENTITY
      ? ""
      : `
fn rec709ToDisplayP3Linear(rgb: vec3f) -> vec3f {
  return vec3f(
    0.822462 * rgb.r + 0.177538 * rgb.g,
    0.033194 * rgb.r + 0.966806 * rgb.g,
    0.017083 * rgb.r + 0.072397 * rgb.g + 0.910520 * rgb.b
  );
}

fn srgbToLinearChannel(c: f32) -> f32 {
  let a = abs(c);
  let lin = select(pow((a + 0.055) / 1.055, 2.4), a / 12.92, a <= 0.04045);
  return select(-lin, lin, c >= 0.0);
}

fn srgbToLinear(rgb: vec3f) -> vec3f {
  return vec3f(
    srgbToLinearChannel(rgb.r),
    srgbToLinearChannel(rgb.g),
    srgbToLinearChannel(rgb.b)
  );
}

fn linearToSrgbExtendedChannel(c: f32) -> f32 {
  let a = abs(c);
  let enc = select(1.055 * pow(a, 1.0 / 2.4) - 0.055, 12.92 * a, a <= 0.0031308);
  return select(-enc, enc, c >= 0.0);
}

fn linearToSrgbExtended(rgb: vec3f) -> vec3f {
  return vec3f(
    linearToSrgbExtendedChannel(rgb.r),
    linearToSrgbExtendedChannel(rgb.g),
    linearToSrgbExtendedChannel(rgb.b)
  );
}
`;

  const code = `
@group(0) @binding(0) var srcTex: texture_2d<f32>;
@group(0) @binding(1) var srcSamp: sampler;
${helpers}
struct VsOut { @builtin(position) pos: vec4f, @location(0) uv: vec2f };

@vertex fn vertexMain(@builtin(vertex_index) vi: u32) -> VsOut {
  var out: VsOut;
  let x = f32(i32(vi & 1u)) * 4.0 - 1.0;
  let y = f32(i32(vi >> 1u)) * 4.0 - 1.0;
  out.pos = vec4f(x, y, 0.0, 1.0);
  out.uv  = vec2f((x + 1.0) * 0.5, (1.0 - y) * 0.5);
  return out;
}

@fragment fn fragmentMain(@location(0) uv: vec2f) -> @location(0) vec4f {${buildIdentityBlitFragmentBody(
    colorMode,
  )}
}
`;

  const suffix =
    colorMode === IdentityBlitColorMode.IDENTITY ? "" : `-Mode${colorMode}`;
  const module = device.createShaderModule({
    label: `PostProcess-IdentityBlit-Shader${suffix}`,
    code,
  });

  const bindGroupLayout =
    existingBindGroupLayout ??
    makeBindGroupLayout(device, "PostProcess-IdentityBlit-BGL", [
      texture(0, Stage.FRAGMENT),
      sampler(1, Stage.FRAGMENT),
    ]);

  const descriptor: GPURenderPipelineDescriptor = {
    label: `PostProcess-IdentityBlit-Pipeline${suffix}`,
    layout: device.createPipelineLayout({
      bindGroupLayouts: [bindGroupLayout],
    }),
    vertex: { module, entryPoint: "vertexMain" },
    fragment: {
      module,
      entryPoint: "fragmentMain",
      targets: [{ format: targetFormat }],
    },
    primitive: { topology: "triangle-list" },
  };
  return { descriptor, bindGroupLayout };
}

/**
 * Background async pre-warm of the IdentityBlit pipeline into the per-device
 * cache so `createIdentityBlitPipeline` hits with zero synchronous stall.
 */
export async function warmIdentityBlitPipelineAsync(
  device: GPUDevice,
  targetFormat: GPUTextureFormat,
  colorMode: IdentityBlitColorModeValue = IdentityBlitColorMode.IDENTITY,
): Promise<boolean> {
  const key = `${targetFormat}|${colorMode}`;
  if (_identityBlitCache.get(device)?.has(key)) {
    return false;
  }
  let inflightMap = _identityBlitInflight.get(device);
  const existing = inflightMap?.get(key);
  if (existing) {
    return existing;
  }
  if (typeof device.createRenderPipelineAsync !== "function") {
    return false;
  }
  if (!inflightMap) {
    inflightMap = new Map();
    _identityBlitInflight.set(device, inflightMap);
  }
  const task = (async () => {
    try {
      const { descriptor, bindGroupLayout } = buildIdentityBlitPipelineSetup(
        device,
        targetFormat,
        colorMode,
      );
      const pipeline = await device.createRenderPipelineAsync(descriptor);
      const byKey =
        _identityBlitCache.get(device) ??
        new Map<
          string,
          { pipeline: GPURenderPipeline; bindGroupLayout: GPUBindGroupLayout }
        >();
      if (!byKey.has(key)) {
        byKey.set(key, { pipeline, bindGroupLayout });
        _identityBlitCache.set(device, byKey);
      }
      return true;
    } catch {
      return false;
    } finally {
      _identityBlitInflight.get(device)?.delete(key);
    }
  })();
  inflightMap.set(key, task);
  return task;
}

/**
 * Builds a minimal fullscreen-triangle pipeline that samples a source
 * texture and writes it to the canvas target, optionally applying a
 * compile-time swapchain color-space conversion when `colorMode` is non-zero.
 */
export function createIdentityBlitPipeline(
  device: GPUDevice,
  targetFormat: GPUTextureFormat,
  colorMode: IdentityBlitColorModeValue = IdentityBlitColorMode.IDENTITY,
  existingBindGroupLayout?: GPUBindGroupLayout | null,
): { pipeline: GPURenderPipeline; bindGroupLayout: GPUBindGroupLayout } {
  const key = `${targetFormat}|${colorMode}`;
  const byKey =
    _identityBlitCache.get(device) ??
    new Map<
      string,
      { pipeline: GPURenderPipeline; bindGroupLayout: GPUBindGroupLayout }
    >();
  const cached = byKey.get(key);
  if (
    cached &&
    (!existingBindGroupLayout ||
      cached.bindGroupLayout === existingBindGroupLayout)
  ) {
    return cached;
  }
  const { descriptor, bindGroupLayout } = buildIdentityBlitPipelineSetup(
    device,
    targetFormat,
    colorMode,
    existingBindGroupLayout,
  );
  const pipeline = device.createRenderPipeline(descriptor);
  const entry = { pipeline, bindGroupLayout };
  if (!existingBindGroupLayout) {
    byKey.set(key, entry);
    _identityBlitCache.set(device, byKey);
  }
  return entry;
}
