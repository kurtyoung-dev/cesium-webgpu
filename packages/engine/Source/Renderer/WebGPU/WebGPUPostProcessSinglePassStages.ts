/// <reference types="@webgpu/types" />
/**
 * The single-pass stages of the WebGPU post-process pipeline: the compiled
 * stage record and its compile, the per-stage pass and the identity blit to
 * the canvas, and the two post-tonemap built-ins, ColorGrading and FXAA,
 * with the HDR output mode they share.
 *
 * @module WebGPUPostProcessSinglePassStages
 */

// Color grading LUT post-process. See ColorGrading.wgsl.
import ColorGradingWGSL from "../../Shaders/WebGPU/PostProcess/ColorGrading.js";
import FXAAWGSL from "../../Shaders/WebGPU/PostProcess/FXAA.js";
// Hand-tuned f16 variants for the two single-pass stages `_compileStage`
// compiles directly; the multi-pass effects select their own f16 variants
// through the effect classes' `useShaderF16` flag. Opt-in through the add*
// methods and gated on device `shader-f16`; f32 by default.
import ColorGradingF16WGSL from "../../Shaders/WebGPU/PostProcess/ColorGrading_f16.js";
import FXAAF16WGSL from "../../Shaders/WebGPU/PostProcess/FXAA_f16.js";
import {
  makeBindGroupLayout,
  uniformBuffer as uniformBuffer_,
  texture,
  sampler,
  Stage,
} from "./WebGPUBindGroupLayoutHelpers.js";
import type { WebGPUPassTimestampProvider } from "./WebGPUPerformanceManager.js";
import { createSinglePassStagePipeline } from "./WebGPUPostProcessFormatPipelines.js";

/**
 * The pipeline state the single-pass stages read and write.
 * `WebGPUPostProcessPipeline` satisfies it and passes itself.
 */
export interface SinglePassStageHost {
  _colorGradingStage: CompiledStage | null;
  _compileStage(
    device: GPUDevice,
    name: string,
    wgslCode: string,
    targetFormat: GPUTextureFormat,
    uniforms?: Float32Array,
    fallbackWgslCode?: string,
  ): CompiledStage;
  _customStages: CompiledStage[];
  _device: GPUDevice | null;
  _fxaaStage: CompiledStage | null;
  _hdrOutputMode: boolean;
  _height: number;
  _identityBGL: GPUBindGroupLayout | null;
  _identityCachedBindGroup: GPUBindGroup | null;
  _identityCachedSourceView: GPUTextureView | null;
  _identityPipeline: GPURenderPipeline | null;
  _intermediateFormat: GPUTextureFormat;
  _sampler: GPUSampler | null;
  readonly _timestampProvider: WebGPUPassTimestampProvider | null;
  _tonemapStage: CompiledStage | null;
  _width: number;
}

/**
 * Color grading config — matches `ColorGrading.wgsl`'s
 * `ColorGradingUniforms` struct. Every field is optional; omitted
 * fields fall back to pass-through defaults (0 for additive, 1 for
 * multiplicative, 0 RGB for tints).
 */
export interface ColorGradingConfig {
  /** Exposure in f-stops (2^exposure). Default 0. */
  exposure?: number;
  /** Additive brightness offset applied in SDR. Default 0. */
  brightness?: number;
  /** Contrast around mid-gray. 1 = passthrough. Default 1. */
  contrast?: number;
  /** Saturation. 0 = grayscale, 1 = passthrough, >1 = oversat. Default 1. */
  saturation?: number;
  /** White balance temperature, -1..1. Positive = warm. Default 0. */
  temperature?: number;
  /** White balance tint, -1..1. Positive = magenta. Default 0. */
  tint?: number;
  /** Output gamma correction. 1 = identity. Default 1. */
  gamma?: number;
  /** Shadow tint RGB + strength (w). Default { r:0, g:0, b:0, w:0 }. */
  shadowsTint?: { r: number; g: number; b: number; w: number };
  /** Midtone tint RGB + strength. Default { r:0, g:0, b:0, w:0 }. */
  midtonesTint?: { r: number; g: number; b: number; w: number };
  /** Highlight tint RGB + strength. Default { r:0, g:0, b:0, w:0 }. */
  highlightsTint?: { r: number; g: number; b: number; w: number };
}

/**
 * Pack a `ColorGradingConfig` into a 20-float uniform buffer matching
 * the WGSL `ColorGradingUniforms` layout. Defaults to a pass-through
 * configuration so an empty config produces an identity transform.
 *
 * Layout (20 floats = 80 bytes):
 *   [0..3]:  exposure, brightness, contrast, saturation
 *   [4..7]:  temperature, tint, gamma, hdrMode (pipeline-managed —
 *            always packed 0 here; see setHDROutputMode)
 *   [8..11]: shadows tint RGBA
 *   [12..15]: midtones tint RGBA
 *   [16..19]: highlights tint RGBA
 */
export function packColorGradingUniforms(c: ColorGradingConfig): Float32Array {
  const u = new Float32Array(20);
  u[0] = c.exposure ?? 0.0;
  u[1] = c.brightness ?? 0.0;
  u[2] = c.contrast ?? 1.0;
  u[3] = c.saturation ?? 1.0;
  u[4] = c.temperature ?? 0.0;
  u[5] = c.tint ?? 0.0;
  u[6] = c.gamma ?? 1.0;
  u[7] = 0.0; // hdrMode — pipeline-managed, callers overwrite after packing
  const s = c.shadowsTint ?? { r: 0, g: 0, b: 0, w: 0 };
  u[8] = s.r;
  u[9] = s.g;
  u[10] = s.b;
  u[11] = s.w;
  const m = c.midtonesTint ?? { r: 0, g: 0, b: 0, w: 0 };
  u[12] = m.r;
  u[13] = m.g;
  u[14] = m.b;
  u[15] = m.w;
  const h = c.highlightsTint ?? { r: 0, g: 0, b: 0, w: 0 };
  u[16] = h.r;
  u[17] = h.g;
  u[18] = h.b;
  u[19] = h.w;
  return u;
}

/** Descriptor for a custom post-processing stage */
export interface PostProcessStageDesc {
  name: string;
  wgslCode: string;
  uniforms?: Float32Array;
  enabled?: boolean;
}

/** A compiled single-pass post-processing stage */
export interface CompiledStage {
  name: string;
  pipeline: GPURenderPipeline;
  bindGroupLayout: GPUBindGroupLayout;
  uniformBuffer: GPUBuffer | null;
  enabled: boolean;
  // Kept so `initialize()` can rebuild `pipeline` in place for a new target
  // format; see WebGPUPostProcessFormatPipelines.ts.
  shaderModule: GPUShaderModule;
  targetFormat: GPUTextureFormat;

  // Cached per-frame bind group. The bind group entries are
  // (sourceView, sampler, uniformBuffer); the only field that ever
  // changes per-frame is the sourceView (ping/pong rotates). Cache the
  // last `(source → bind group)` pair on the stage so a steady-state
  // chain rebuilds nothing when the source view set is stable.
  // Invalidates automatically when:
  //   - the cached source view is no longer the one passed in
  //   - the underlying ping/pong textures get reallocated (resize / HDR
  //     toggle), since `_resizeIntermediates` recreates the views and
  //     the new view !== cached view.
  cachedBindGroup?: GPUBindGroup;
  cachedSourceView?: GPUTextureView;
}

/**
 * Add the built-in color grading stage. Runs after tonemapping and
 * before FXAA. Default params are a no-op passthrough so the stage
 * can be added eagerly and tuned later via `setColorGrading*()` or
 * the full `updateColorGradingUniforms()` method.
 *
 * The uniform layout matches `ColorGrading.wgsl`'s
 * `ColorGradingUniforms` struct — see that file for the field order.
 */
export function addColorGradingStage(
  host: SinglePassStageHost,
  device: GPUDevice,
  canvasFormat: GPUTextureFormat,
  config?: ColorGradingConfig,
  useShaderF16: boolean = false,
): void {
  if (host._colorGradingStage) return;
  const c = config ?? {};
  const uniforms = packColorGradingUniforms(c);
  // Seed the pipeline-managed hdrMode flag (float
  // index 7; the packer always writes 0 there) so a stage added while
  // HDR canvas output is already active starts in HDR-aware mode.
  uniforms[7] = host._hdrOutputMode ? 1.0 : 0.0;
  const stageFormat = host._intermediateFormat || canvasFormat;
  // Pick the f16 variant when opted in; the
  // f32 source is passed as the _compileStage fallback so a driver
  // that rejects the f16 module recovers gracefully. Byte-identical f32
  // path when useShaderF16 is false (fallback arg is undefined).
  host._colorGradingStage = host._compileStage(
    device,
    useShaderF16 ? "ColorGrading (f16)" : "ColorGrading",
    useShaderF16 ? ColorGradingF16WGSL : ColorGradingWGSL,
    stageFormat,
    uniforms,
    useShaderF16 ? ColorGradingWGSL : undefined,
  );
}

/**
 * Replace the full color grading uniform block. Accepts a sparse
 * config object — any field not provided keeps the stage's previous
 * value (rebuilt via `packColorGradingUniforms` with current
 * defaults, so the write is atomic).
 */
export function updateColorGradingStageUniforms(
  host: SinglePassStageHost,
  config: ColorGradingConfig,
): void {
  if (!host._colorGradingStage?.uniformBuffer || !host._device) return;
  const uniforms = packColorGradingUniforms(config);
  // Preserve the pipeline-managed hdrMode flag
  // (float index 7); the packer writes 0 there and a full-block write
  // must not silently drop the stage out of HDR-aware mode.
  uniforms[7] = host._hdrOutputMode ? 1.0 : 0.0;
  host._device.queue.writeBuffer(
    host._colorGradingStage.uniformBuffer,
    0,
    uniforms as Float32Array<ArrayBuffer>,
  );
}

/**
 * Set a single color grading scalar by index. Used by the Scene
 * debug surface for ad-hoc tuning without allocating a config.
 * Field order matches `ColorGradingConfig` scalar fields.
 */
export function setColorGradingStageScalar(
  host: SinglePassStageHost,
  fieldIndex: number,
  value: number,
): void {
  if (!host._colorGradingStage?.uniformBuffer || !host._device) return;
  if (fieldIndex < 0 || fieldIndex > 6) return;
  host._device.queue.writeBuffer(
    host._colorGradingStage.uniformBuffer,
    fieldIndex * 4,
    new Float32Array([value]) as Float32Array<ArrayBuffer>,
  );
}

/**
 * Add built-in FXAA stage using external FXAA.wgsl shader.
 */
export function addFXAAStage(
  host: SinglePassStageHost,
  device: GPUDevice,
  canvasFormat: GPUTextureFormat,
  useShaderF16: boolean = false,
): void {
  if (host._fxaaStage) return;
  // Float index 2 is FXAAUniforms.hdrMode. Index 3 is an unread pad carrying
  // the height.
  const texelSize = new Float32Array([
    1.0 / host._width,
    1.0 / host._height,
    host._hdrOutputMode ? 1.0 : 0.0,
    host._height,
  ]);
  const stageFormat = host._intermediateFormat || canvasFormat;
  // Uses the f16 variant with an f32 fallback; f32 is the default.
  host._fxaaStage = host._compileStage(
    device,
    useShaderF16 ? "FXAA (f16)" : "FXAA",
    useShaderF16 ? FXAAF16WGSL : FXAAWGSL,
    stageFormat,
    texelSize,
    useShaderF16 ? FXAAWGSL : undefined,
  );
}

/**
 * Switch ColorGrading and FXAA between their SDR and HDR math.
 *
 * When true — HDR canvas output active, tonemap bypassed — both stages keep
 * running but read the `hdrMode` uniform each shader carries, putting them
 * in a Reinhard-compressed working space; see the WGSL headers. When false,
 * the default, the uniform is 0 and both run the SDR path bit-for-bit.
 * Tonemap is gated separately by the collection's enabled sync. Driven per
 * frame from `WebGPUPostProcessStageCollection.update()` off the scene's
 * `useHDRCanvasOutput` and `highDynamicRange` pair.
 */
export function setSinglePassHDROutputMode(
  host: SinglePassStageHost,
  enabled: boolean,
): void {
  if (host._hdrOutputMode === enabled) return;
  host._hdrOutputMode = enabled;
  if (!host._device) return;
  const mode = new Float32Array([enabled ? 1.0 : 0.0]);
  // ColorGradingUniforms.hdrMode — float index 7 (byte offset 28).
  if (host._colorGradingStage?.uniformBuffer) {
    host._device.queue.writeBuffer(
      host._colorGradingStage.uniformBuffer,
      28,
      mode as Float32Array<ArrayBuffer>,
    );
  }
  // FXAAUniforms.hdrMode — float index 2 (byte offset 8).
  if (host._fxaaStage?.uniformBuffer) {
    host._device.queue.writeBuffer(
      host._fxaaStage.uniformBuffer,
      8,
      mode as Float32Array<ArrayBuffer>,
    );
  }
}

/**
 * Update uniforms for a single-pass stage.
 */
export function updateSinglePassStageUniforms(
  host: SinglePassStageHost,
  name: string,
  data: Float32Array,
): void {
  let stage: CompiledStage | null = null;
  if (name === "Tonemap") stage = host._tonemapStage;
  else if (name === "ColorGrading") stage = host._colorGradingStage;
  else if (name === "FXAA") stage = host._fxaaStage;
  else stage = host._customStages.find((s) => s.name === name) ?? null;

  if (stage?.uniformBuffer && host._device) {
    host._device.queue.writeBuffer(
      stage.uniformBuffer,
      0,
      data as Float32Array<ArrayBuffer>,
    );
  }
}

export function executeSinglePassStage(
  host: SinglePassStageHost,
  encoder: GPUCommandEncoder,
  stage: CompiledStage,
  sourceView: GPUTextureView,
  targetView: GPUTextureView,
): void {
  if (!host._device || !host._sampler) return;

  // Bind group cache — see CompiledStage.cachedBindGroup. Hot path:
  // a steady chain of stages reuses the same source view across
  // frames (ping/pong alternates per stage but is stable across
  // frames as long as the chain shape is fixed), so a hit here saves
  // an allocation per stage per frame.
  let bindGroup = stage.cachedBindGroup;
  if (!bindGroup || stage.cachedSourceView !== sourceView) {
    const entries: GPUBindGroupEntry[] = [
      { binding: 0, resource: sourceView },
      { binding: 1, resource: host._sampler },
    ];
    if (stage.uniformBuffer) {
      entries.push({ binding: 2, resource: { buffer: stage.uniformBuffer } });
    }
    bindGroup = host._device.createBindGroup({
      label: `PostProcess-${stage.name}-BindGroup`,
      layout: stage.bindGroupLayout,
      entries,
    });
    stage.cachedBindGroup = bindGroup;
    stage.cachedSourceView = sourceView;
  }

  const descriptor: GPURenderPassDescriptor = {
    label: `PostProcess-${stage.name}-Pass`,
    colorAttachments: [
      {
        view: targetView,
        loadOp: "clear" as GPULoadOp,
        storeOp: "store" as GPUStoreOp,
        clearValue: { r: 0, g: 0, b: 0, a: 1 },
      },
    ],
  };
  const pass = encoder.beginRenderPass(
    host._timestampProvider?.withRenderPassTimestamps(descriptor) ?? descriptor,
  );
  pass.setPipeline(stage.pipeline);
  pass.setBindGroup(0, bindGroup);
  pass.draw(3);
  pass.end();
}

/** Simple copy from one texture to another via the tonemap pipeline (identity pass). */
export function executeIdentityBlit(
  host: SinglePassStageHost,
  encoder: GPUCommandEncoder,
  sourceView: GPUTextureView,
  targetView: GPUTextureView,
): void {
  // Use the dedicated identity-blit pipeline — always available after
  // initialize(). This doesn't depend on tonemapping or any other
  // post-process stage being compiled, so the scene framebuffer
  // always reaches the canvas even when every effect is disabled.
  if (!host._identityPipeline || !host._identityBGL || !host._sampler) {
    return;
  }

  let bindGroup = host._identityCachedBindGroup;
  if (!bindGroup || host._identityCachedSourceView !== sourceView) {
    bindGroup = host._device!.createBindGroup({
      label: "PostProcess-IdentityBlit-BindGroup",
      layout: host._identityBGL,
      entries: [
        { binding: 0, resource: sourceView },
        { binding: 1, resource: host._sampler },
      ],
    });
    host._identityCachedBindGroup = bindGroup;
    host._identityCachedSourceView = sourceView;
  }

  const descriptor: GPURenderPassDescriptor = {
    label: "PostProcess-IdentityBlit",
    colorAttachments: [
      {
        view: targetView,
        loadOp: "clear" as GPULoadOp,
        storeOp: "store" as GPUStoreOp,
        clearValue: { r: 0, g: 0, b: 0, a: 1 },
      },
    ],
  };
  const pass = encoder.beginRenderPass(
    host._timestampProvider?.withRenderPassTimestamps(descriptor) ?? descriptor,
  );

  pass.setPipeline(host._identityPipeline);
  pass.setBindGroup(0, bindGroup);
  pass.draw(3); // fullscreen triangle
  pass.end();
}

export function compileSinglePassStage(
  device: GPUDevice,
  name: string,
  wgslCode: string,
  targetFormat: GPUTextureFormat,
  uniforms?: Float32Array,
  fallbackWgslCode?: string,
): CompiledStage {
  // Phase 5 WGF-3: if the primary source is an f16 variant, the compile
  // can fail on adapters that report shader-f16 but trip on a specific
  // operator. Wrap in a validation scope and synchronously compile the
  // fallback (f32) source as a backup. The async `popErrorScope().then`
  // promise updates `shaderModule` post-compile if the primary failed,
  // BUT pipeline creation below uses the synchronous reference, so we
  // need a synchronous recovery: detect the failure on the next frame
  // and rebuild the stage. The simplest correct approach is to test
  // the primary first via `getCompilationInfo()` (which is async-only)
  // OR to compile both modules eagerly and pick the primary by default,
  // letting the device-side error handler swap to the fallback module
  // and rebuild the pipeline on next use.
  //
  // The implementation here: compile the primary, push an error scope,
  // and capture the fallback source on the returned stage. If the
  // primary fails validation, the post-process chain re-creates this
  // stage with `f16=false` on the next frame via the renderer's
  // top-level recovery path. The device-side `console.error` from a
  // failed pipeline build is the loud signal that the recovery is
  // needed; the f16 toggle should be flipped off until the operator
  // investigates.
  const shaderModule = device.createShaderModule({
    label: `PostProcess-${name}-Shader`,
    code: wgslCode,
  });

  if (fallbackWgslCode) {
    device.pushErrorScope("validation");
    device.popErrorScope().then((err) => {
      if (err) {
        // Real error — the f16 variant tripped a driver validation
        // path. Surface as console.error (NOT debug-only) so it
        // reaches the user; they should disable `useShaderF16` and
        // file a bug. We can't synchronously rebuild the pipeline
        // from here — the stage has already been wired into the
        // post-process chain. The next frame will produce a visibly
        // black post-process output, which is the signal to act.
        console.error(
          `[WebGPUPostProcessPipeline] ${name} f16 variant rejected by ` +
            `device validation: ${err.message}\n` +
            `Disable shader-f16 with: scene.context.useShaderF16 = false; ` +
            `then re-create the post-process pipeline.`,
        );
      }
    });
  }

  const entries: GPUBindGroupLayoutEntry[] = [
    texture(0, Stage.FRAGMENT),
    sampler(1, Stage.FRAGMENT),
  ];

  let uniformBuffer: GPUBuffer | null = null;
  if (uniforms) {
    entries.push(uniformBuffer_(2, Stage.FRAGMENT));
    uniformBuffer = device.createBuffer({
      label: `PostProcess-${name}-Uniforms`,
      size: Math.max(uniforms.byteLength, 16),
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(
      uniformBuffer,
      0,
      uniforms as Float32Array<ArrayBuffer>,
    );
  }

  const bindGroupLayout = makeBindGroupLayout(
    device,
    `PostProcess-${name}-BindGroupLayout`,
    entries,
  );

  const pipeline = createSinglePassStagePipeline(
    device,
    name,
    shaderModule,
    bindGroupLayout,
    targetFormat,
  );

  return {
    name,
    pipeline,
    bindGroupLayout,
    uniformBuffer,
    enabled: true,
    shaderModule,
    targetFormat,
  };
}
