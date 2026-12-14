/// <reference types="@webgpu/types" />
/**
 * Temporal Anti-Aliasing post-process effect. Accumulates jittered frames
 * into a history buffer using neighborhood clamping to suppress ghosting.
 *
 * Toggle: `scene.taaEnabled` (default false).
 * Pipeline position: after ColorGrading, before FXAA.
 *
 * Requires:
 *   - Sub-pixel camera jitter (interleaved-gradient-noise sequence)
 *   - History ping-pong textures (managed internally)
 *   - Depth texture for future motion vector reprojection
 *
 * @private
 * @module WebGPUTAAEffect
 */

import {
  createRenderPipelinePreferAsync,
  type PostProcessEffect,
} from "./WebGPUPostProcessEffects.js";
import type { DebugStatsObject } from "../GraphicsContext.js";

import TAASource from "../../Shaders/WebGPU/PostProcess/TAA.js";
import { isDeviceReverseZ } from "./WebGPUDeviceInvalidationBus.js";
import {
  makeBindGroupLayout,
  uniformBuffer,
  texture,
  sampler,
  Stage,
} from "./WebGPUBindGroupLayoutHelpers.js";
import {
  WebGPUParityManager,
  type HistorySlotId,
} from "./WebGPUParityManager.js";
import {
  _invertMatrix4,
  halton,
  ignJitter,
  applyProjectionJitterToScratch,
} from "./WebGPUTAAMath.js";
import { WebGPUTSRCompute } from "./WebGPUTSRCompute.js";
import { stageFrameBufferWrite } from "./WebGPUFrameUploadRing.js";

export { _invertMatrix4, halton, ignJitter, applyProjectionJitterToScratch };

// TAA params UBO layout (256-byte aligned, 240 bytes of content):
//   offset   0: texelSize          vec2<f32>   (8B)
//   offset   8: blendWeight        f32         (4B)
//   offset  12: frameIndex         u32         (4B)
//   offset  16: jitterOffset       vec2<f32>   (8B)
//   offset  24: historyValid       u32         (4B)   — 0 on the first post-jitter frame; suppresses reprojection
//   offset  28: _pad0              u32         (4B)
//   offset  32: currentVpRte       mat4x4<f32> (64B)  — used to unproject current depth → eye-relative
//   offset  96: previousVpRte      mat4x4<f32> (64B)  — reprojects previous eye-relative → previous NDC
//   offset 160: inverseCurrentVpRte mat4x4<f32>(64B)  — CPU-precomputed once/frame so the shader skips per-pixel inverse
//   offset 224: cameraDelta        vec3<f32>   (12B)  — currentCameraWC - previousCameraWC, FP64 on CPU
//   offset 236: reactiveStrength   f32         (4B)   — specular / translucency / contrast reactive mask weight
// Padded to 256 for UBO minimum binding alignment.
const TAA_PARAMS_BYTES = 256;
const TAA_PARAMS_FLOATS = TAA_PARAMS_BYTES / 4;

export class WebGPUTAAEffect implements PostProcessEffect {
  readonly name = "TAA";
  enabled = false;
  tsrEnabled = false;
  sharpness = 0.25;
  reactiveStrength = 0.35;

  private _device: GPUDevice | null = null;
  private _tsrCompute: WebGPUTSRCompute | null = null;
  private _pipeline: GPURenderPipeline | null = null;
  private _pipelineEpoch = 0;
  private _bindGroupLayout: GPUBindGroupLayout | null = null;
  // A 1×1 zero-RG placeholder for the motion texture binding, used when no
  // per-pixel velocity is available because the model velocity pass is
  // inactive. The fragment branch reads `(0, 0)` and falls back to the
  // depth-reprojection path.
  private _motionPlaceholderView: GPUTextureView | null = null;
  // A 1×1 G-buffer normal-roughness placeholder. The shader reads (0,0,0,0)
  // as the load-op-clear sentinel and skips the normal-divergence
  // disocclusion test. Bound when the host passes no real G-buffer view —
  // early frames before the framebuffer is allocated, or non-WebGPU paths.
  private _gBufferPlaceholderView: GPUTextureView | null = null;
  private _paramsBuffer: GPUBuffer | null = null;
  private _paramsScratch = new Float32Array(TAA_PARAMS_FLOATS);
  private _paramsU32 = new Uint32Array(this._paramsScratch.buffer);
  private _resolveBindGroups: [GPUBindGroup | null, GPUBindGroup | null] = [
    null,
    null,
  ];
  private _resolveBindGroupKeys: [
    {
      source: GPUTextureView;
      history: GPUTextureView;
      depth: GPUTextureView;
      motion: GPUTextureView;
      gBuffer: GPUTextureView;
    } | null,
    {
      source: GPUTextureView;
      history: GPUTextureView;
      depth: GPUTextureView;
      motion: GPUTextureView;
      gBuffer: GPUTextureView;
    } | null,
  ] = [null, null];

  // Motion-vector state fed by `updateMotionVectorParams()` before each
  // `execute()` call. Kept as FP64 Float64Arrays so the CPU-side composition
  // (especially `inverse(currentVpRte)`) preserves precision; FP32 down-cast
  // happens only when we write to the uniform scratch.
  private _currentVpRte = new Float64Array(16);
  private _previousVpRte = new Float64Array(16);
  private _inverseCurrentVpRte = new Float64Array(16);
  private _cameraDelta: [number, number, number] = [0, 0, 0];
  private _motionVectorsValid = false;
  private _logDepthEnabled = false;
  private _depthModeOverride: number | null = null;
  private _frustumNear = 0.1;
  private _frustumFar = 1.0e8;

  // History ping-pong. Phase tracking is delegated to WebGPUParityManager,
  // which owns the "current read / current write" decision for every history
  // effect so individual consumers can't double-flip, miss-flip, or flip at
  // the wrong point in their lifecycle. TAA owns its own manager with one
  // consumer and one slot; Hi-Z reprojection and auto-exposure do not share its
  // monotonic frame counter.
  private _historyTextures: [GPUTexture | null, GPUTexture | null] = [
    null,
    null,
  ];
  private _historyViews: [GPUTextureView | null, GPUTextureView | null] = [
    null,
    null,
  ];
  private readonly _parityManager = new WebGPUParityManager();
  private _historySlotId: HistorySlotId | null = null;
  // `_skipNextBlend` preserves the old reset-on-resize behaviour: when the
  // history textures are freshly allocated their contents aren't a valid
  // previous frame, so we return the source view unchanged on the next
  // `execute()` call and let frame N+2 be the first real blend.
  private _skipNextBlend = true;

  private _width = 0;
  private _height = 0;
  private _format: GPUTextureFormat = "bgra8unorm";
  private _sampler: GPUSampler | null = null;
  // A dedicated nearest sampler for the depth binding. WebGPU forbids a
  // depth texture sample type paired with a filtering sampler in the same
  // static texture/sampler pair, and pipeline creation fails outright on it.
  // The same arrangement appears in `WebGPUGlobeDepth` and
  // `WebGPUDebugDepthOverlay`.
  private _depthSampler: GPUSampler | null = null;

  // TAA jitter has two coordinate-space representations. Keeping distinct
  // names prevents the projection path (NDC) from accidentally consuming the
  // half-amplitude resolve offset (UV), which was the old live-path bug.
  //
  // `projectionJitterNdc*` is the sub-pixel sample offset supplied to
  // `applyProjectionJitterToScratch`. `resolveJitterUv*` is exactly half that
  // amplitude because one UV unit spans two NDC units. The resolve shader
  // subtracts the UV value from `fragCoord / textureSize`.
  projectionJitterNdcX = 0;
  projectionJitterNdcY = 0;
  resolveJitterUvX = 0;
  resolveJitterUvY = 0;

  /** Blend weight: fraction of current frame in the blend (0.1 = 10%). */
  blendWeight = 0.1;

  // Debug-only resolve counter, recording how many times the temporal-resolve
  // render pass was actually encoded, meaning it passed every early-return
  // guard in `execute()`. Incremented under a debug pragma, so production
  // builds report 0 through `getStatistics().resolveCount` while unminified
  // builds let a probe assert that the resolve stage runs at all.
  private _resolveCount = 0;

  initialize(
    device: GPUDevice,
    width: number,
    height: number,
    format: GPUTextureFormat,
  ): void {
    this._device = device;
    this._format = format;
    this._width = width;
    this._height = height;

    // Params UBO
    this._paramsBuffer = device.createBuffer({
      label: "TAA_Params",
      size: TAA_PARAMS_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });

    // Sampler
    this._sampler = device.createSampler({
      label: "TAA_Sampler",
      magFilter: "linear",
      minFilter: "linear",
    });

    // The nearest sampler for the depth binding; see the `_depthSampler`
    // field comment. Colour, history, motion and G-buffer keep the linear
    // sampler — only depth routes through this one.
    this._depthSampler = device.createSampler({
      label: "TAA_DepthSampler",
      magFilter: "nearest",
      minFilter: "nearest",
    });

    // Bind group layout. Binding 5 is the per-pixel motion-vector texture,
    // rg16float, written by the model fragment shader at `@location(1)` when
    // MRT velocity output is enabled. Bound to a 1×1 zero placeholder when
    // the velocity pass is inactive; the branch in `reprojectUV` falls back
    // to depth reprojection when the sample reads as zero.
    this._bindGroupLayout = makeBindGroupLayout(device, "TAA_BGL", [
      texture(0, Stage.FRAGMENT),
      texture(1, Stage.FRAGMENT),
      texture(2, Stage.FRAGMENT, { sampleType: "unfilterable-float" }),
      sampler(3, Stage.FRAGMENT),
      uniformBuffer(4, Stage.FRAGMENT),
      texture(5, Stage.FRAGMENT),
      // G-buffer normal-roughness texture for the disocclusion
      // normal-divergence test. Bound to a 1×1 sentinel placeholder when the
      // host passes no real G-buffer view; the shader's sentinel check,
      // `length < 0.1`, skips the test on those frames.
      texture(6, Stage.FRAGMENT),
      // The non-filtering depth sampler; see `_depthSampler`.
      sampler(7, Stage.FRAGMENT, "non-filtering"),
    ]);

    // Render pipeline
    const shaderModule = device.createShaderModule({
      label: "TAA_Shader",
      code: TAASource,
    });

    const epoch = ++this._pipelineEpoch;
    this._pipeline = null;
    createRenderPipelinePreferAsync(
      device,
      {
        label: "TAA_Pipeline",
        layout: device.createPipelineLayout({
          bindGroupLayouts: [this._bindGroupLayout],
        }),
        vertex: {
          module: shaderModule,
          entryPoint: "vertexMain",
        },
        fragment: {
          module: shaderModule,
          entryPoint: "fragmentMain",
          targets: [{ format }],
        },
        primitive: { topology: "triangle-list" },
      },
      (p) => {
        if (this._pipelineEpoch === epoch) {
          this._pipeline = p;
        }
      },
    );

    this._allocateHistoryTextures(width, height, format);

    // A 1×1 zero-filled rg16float placeholder for the motion-vector binding.
    // The fragment stage treats (0, 0) as no sample available and falls back
    // to depth reprojection, which is the correct behaviour when no model
    // velocity pass has populated the real texture.
    const placeholderTex = device.createTexture({
      label: "TAA Motion Placeholder",
      size: [1, 1, 1],
      format: "rg16float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    // rg16float = 2 × 16-bit floats = 4 bytes; zero-fill is the bit
    // pattern (0, 0, 0, 0).
    device.queue.writeTexture(
      { texture: placeholderTex },
      new Uint8Array([0, 0, 0, 0]),
      { bytesPerRow: 4, rowsPerImage: 1 },
      { width: 1, height: 1, depthOrArrayLayers: 1 },
    );
    this._motionPlaceholderView = placeholderTex.createView();

    // A 1×1 rgba16float G-buffer normal-roughness placeholder, matching
    // `MRT_NORMAL_ROUGHNESS_FORMAT` so the binding slot's format check passes
    // against the layout entry. The zero fill reads as (0,0,0,0), which the
    // shader's `length < 0.1` sentinel treats as no real normal here, skip
    // the divergence test.
    const gBufferPlaceholderTex = device.createTexture({
      label: "TAA G-Buffer Placeholder",
      size: [1, 1, 1],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    // rgba16float = 4 × 16-bit floats = 8 bytes per pixel. Zero-fill.
    device.queue.writeTexture(
      { texture: gBufferPlaceholderTex },
      new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0]),
      { bytesPerRow: 8, rowsPerImage: 1 },
      { width: 1, height: 1, depthOrArrayLayers: 1 },
    );
    this._gBufferPlaceholderView = gBufferPlaceholderTex.createView();
  }

  get tsrCompute(): WebGPUTSRCompute | null {
    return this._tsrCompute;
  }

  resize(width: number, height: number): void {
    if (width === this._width && height === this._height) {
      return;
    }
    this._width = width;
    this._height = height;
    // `_allocateHistoryTextures` also sets `_skipNextBlend = true` so the
    // next execute() returns the source view without blending stale history.
    this._allocateHistoryTextures(width, height, this._format);
    if (this._tsrCompute && this._device) {
      this._tsrCompute.initialize(this._device, width, height);
    }
  }

  /**
   * Invalidate the temporal history without reallocating it. Called by the
   * configure pass on the disabled-to-enabled rising edge: while TAA is off
   * the history textures keep whatever the last enabled frame wrote, and
   * blending 90% of a stale scene into the first re-enabled frame flashes old
   * content. The next `execute()` then passes the source through unblended
   * and accumulation restarts clean on the frame after.
   */
  resetHistory(): void {
    this._skipNextBlend = true;
    this._tsrCompute?.resetHistory();
  }

  execute(
    encoder: GPUCommandEncoder,
    sourceView: GPUTextureView,
    depthView: GPUTextureView | null,
    _sampler: GPUSampler,
    motionView: GPUTextureView | null = null,
    // G-buffer normal-roughness view for the disocclusion normal-divergence
    // test. Null falls back to the 1×1 sentinel placeholder.
    gBufferNormalView: GPUTextureView | null = null,
  ): GPUTextureView {
    if (
      !this._device ||
      !this._pipeline ||
      !this._paramsBuffer ||
      !this._sampler ||
      !this._depthSampler ||
      !this._bindGroupLayout ||
      this._historySlotId === null
    ) {
      return sourceView;
    }

    // Advance the parity counter EXACTLY ONCE per frame, here at the
    // execute entry point. The ParityManager resolves read/write slots
    // from `frameIndex` — `read()` returns pair[(frameIndex-1) & 1] and
    // `write()` returns pair[frameIndex & 1], so a single advance gives
    // us both sides of the ping-pong for free.
    this._parityManager.advanceFrame();

    const historyReadView = this._parityManager.read<GPUTextureView>(
      this._historySlotId,
    );
    const historyWriteView = this._parityManager.write<GPUTextureView>(
      this._historySlotId,
    );

    // First frame / post-resize: skip blending — the "previous" history
    // slot contains undefined contents. Next frame will blend normally.
    if (this._skipNextBlend) {
      this._skipNextBlend = false;
      return sourceView;
    }

    // Upload params.
    const p = this._paramsScratch;
    p[0] = 1.0 / this._width;
    p[1] = 1.0 / this._height;
    p[2] = this.blendWeight;
    const u32View = this._paramsU32;
    u32View[3] = this._parityManager.frameIndex;
    p[4] = this.resolveJitterUvX;
    p[5] = this.resolveJitterUvY;
    // historyValid gates reprojection: 0 on the very first frame where the
    // "previous" VP is still identity, so the shader skips motion-vector
    // math and falls back to the unjittered-UV sample.
    u32View[6] = this._motionVectorsValid ? 1 : 0;
    u32View[7] = 0;
    // currentVpRte (offset 32, floats 8..23).
    for (let i = 0; i < 16; i++) {
      p[8 + i] = this._currentVpRte[i];
    }
    // previousVpRte (offset 96, floats 24..39).
    for (let i = 0; i < 16; i++) {
      p[24 + i] = this._previousVpRte[i];
    }
    // inverseCurrentVpRte (offset 160, floats 40..55).
    for (let i = 0; i < 16; i++) {
      p[40 + i] = this._inverseCurrentVpRte[i];
    }
    // cameraDelta (offset 224, floats 56..58 + pad at 59).
    p[56] = this._cameraDelta[0];
    p[57] = this._cameraDelta[1];
    p[58] = this._cameraDelta[2];
    p[59] = this.reactiveStrength;
    // logDepthParams (offset 240, floats 60..63).
    const logActive =
      this._logDepthEnabled &&
      this._frustumFar > this._frustumNear &&
      this._frustumNear > 0;
    const depthMode =
      this._depthModeOverride ??
      (logActive ? 1.0 : isDeviceReverseZ(this._device) === true ? 2.0 : 0.0);
    p[60] = depthMode;
    p[61] = this._frustumNear;
    p[62] = this._frustumFar;
    p[63] =
      depthMode > 0.5 && depthMode < 1.5
        ? Math.log2(this._frustumFar - this._frustumNear + 1.0)
        : 0.0;
    stageFrameBufferWrite(this._device, this._paramsBuffer, 0, p);

    // Use a dummy depth view if none provided.
    // The TAA shader currently doesn't use depth for motion vectors,
    // but the bind group layout requires it.
    if (!depthView) {
      // Can't run without depth — pass through. Parity already advanced.
      return sourceView;
    }

    if (this.tsrEnabled === true) {
      if (!this._tsrCompute) {
        this._tsrCompute = new WebGPUTSRCompute();
      }
      if (
        !this._tsrCompute.isReady ||
        this._tsrCompute.width !== this._width ||
        this._tsrCompute.height !== this._height
      ) {
        this._tsrCompute.initialize(this._device, this._width, this._height);
      }
      const writeSlot = this._parityManager.frameIndex & 1;
      const tsrOut = this._tsrCompute.execute(
        encoder,
        sourceView,
        historyReadView,
        depthView,
        motionView,
        {
          blendWeight: this.blendWeight,
          historyValid: this._motionVectorsValid,
          jitterUvX: this.resolveJitterUvX,
          jitterUvY: this.resolveJitterUvY,
          sharpness: this.sharpness,
          reactiveStrength: this.reactiveStrength,
          depthMode,
          near: this._frustumNear,
          far: this._frustumFar,
          cameraDelta: this._cameraDelta,
          previousVpRte: this._previousVpRte,
          inverseCurrentVpRte: this._inverseCurrentVpRte,
          historyWriteTexture: this._historyTextures[writeSlot],
          historyFormat: this._format,
        },
      );
      if (tsrOut !== null) {
        //>>includeStart('debug', pragmas.debug);
        this._resolveCount++;
        //>>includeEnd('debug');
        return tsrOut;
      }
    }

    // Build bind group. Binding 5 is the per-pixel motion-vector texture,
    // falling back to the 1×1 zero placeholder when no velocity-aware
    // geometry has populated a real one; the fragment stage reads zero and
    // routes through depth reprojection.
    const motionBindView = motionView ?? this._motionPlaceholderView;
    const gBufferBindView = gBufferNormalView ?? this._gBufferPlaceholderView;
    if (!motionBindView || !gBufferBindView) {
      // Should never happen — both placeholders are allocated at initialize().
      return sourceView;
    }
    const bindGroupSlot = this._parityManager.frameIndex & 1;
    const cachedKey = this._resolveBindGroupKeys[bindGroupSlot];
    let bg = this._resolveBindGroups[bindGroupSlot];
    if (
      !bg ||
      !cachedKey ||
      cachedKey.source !== sourceView ||
      cachedKey.history !== historyReadView ||
      cachedKey.depth !== depthView ||
      cachedKey.motion !== motionBindView ||
      cachedKey.gBuffer !== gBufferBindView
    ) {
      bg = this._device.createBindGroup({
        label: `TAA_BG_${bindGroupSlot}`,
        layout: this._bindGroupLayout,
        entries: [
          { binding: 0, resource: sourceView },
          { binding: 1, resource: historyReadView },
          { binding: 2, resource: depthView },
          { binding: 3, resource: this._sampler },
          { binding: 4, resource: { buffer: this._paramsBuffer } },
          { binding: 5, resource: motionBindView },
          { binding: 6, resource: gBufferBindView },
          // The non-filtering depth sampler; see `_depthSampler`.
          { binding: 7, resource: this._depthSampler },
        ],
      });
      this._resolveBindGroups[bindGroupSlot] = bg;
      this._resolveBindGroupKeys[bindGroupSlot] = {
        source: sourceView,
        history: historyReadView,
        depth: depthView,
        motion: motionBindView,
        gBuffer: gBufferBindView,
      };
    }

    // Render into the write history slot.
    const pass = encoder.beginRenderPass({
      label: "TAA_Pass",
      colorAttachments: [
        {
          view: historyWriteView,
          loadOp: "clear",
          storeOp: "store",
          clearValue: { r: 0, g: 0, b: 0, a: 1 },
        },
      ],
    });
    pass.setPipeline(this._pipeline);
    pass.setBindGroup(0, bg);
    pass.draw(3, 1, 0, 0);
    pass.end();

    //>>includeStart('debug', pragmas.debug);
    // The resolve pass was actually encoded this frame.
    this._resolveCount++;
    //>>includeEnd('debug');

    // Parity was already advanced at the top of execute() — no manual
    // flip needed here. Returning `historyWriteView` matches the old
    // behaviour: the pass just wrote into `pair[frameIndex & 1]`, and
    // next frame's `read()` will pick it up as `pair[(frameIndex) & 1]`
    // since frameIndex will have advanced by 1.
    return historyWriteView;
  }

  /**
   * Push motion-vector matrices + camera delta from the caller (typically
   * `Scene.js` pulling from `UniformState`). Called once per frame before
   * `execute()`. Operates in FP64 on the CPU so the inverse of
   * `currentVpRte` preserves precision before the shader consumes it.
   *
   * @param currentVpRte - Current-frame view-projection RTE: projection ×
   *   (view with translation zeroed). What the main scene rendered with.
   * @param previousVpRte - Previous-frame view-projection RTE (snapshot
   *   from `UniformState.previousViewProjectionRelativeToEye`).
   * @param cameraDeltaX/Y/Z - `currentCameraWC - previousCameraWC`,
   *   computed in FP64 on CPU. Applied as `previousEyeRel = currentEyeRel + delta`
   *   inside the TAA shader to shift eye-relative coords between frames
   *   without reconstructing world-space positions.
   * @param valid - False on the first frame (no meaningful previous
   *   snapshot); the shader skips motion-vector math in that case.
   */
  updateMotionVectorParams(
    currentVpRte: ArrayLike<number>,
    previousVpRte: ArrayLike<number>,
    cameraDeltaX: number,
    cameraDeltaY: number,
    cameraDeltaZ: number,
    valid: boolean,
  ): void {
    for (let i = 0; i < 16; i++) {
      this._currentVpRte[i] = currentVpRte[i];
      this._previousVpRte[i] = previousVpRte[i];
    }
    _invertMatrix4(this._currentVpRte, this._inverseCurrentVpRte);
    this._cameraDelta[0] = cameraDeltaX;
    this._cameraDelta[1] = cameraDeltaY;
    this._cameraDelta[2] = cameraDeltaZ;
    this._motionVectorsValid = valid;
  }

  /**
   * Supply the overall camera frustum bracket and renderer-wide logarithmic
   * depth state so depth-based reprojection reverses logarithmic depth before
   * multiplying by `inverseCurrentVpRte`.
   */
  setLogDepth(
    logDepthEnabled: boolean | number,
    near: number,
    far: number,
  ): void {
    if (typeof logDepthEnabled === "number") {
      this._depthModeOverride = logDepthEnabled;
      this._logDepthEnabled = logDepthEnabled > 0.5 && logDepthEnabled < 1.5;
    } else {
      this._depthModeOverride = null;
      this._logDepthEnabled = logDepthEnabled;
    }
    if (Number.isFinite(near) && Number.isFinite(far) && far > near) {
      this._frustumNear = near;
      this._frustumFar = far;
    }
  }

  /**
   * Compute jitter offset for the current frame.
   *
   * Uses interleaved gradient noise rather than Halton 2/3, for the temporal
   * decorrelation reasons set out in `ignJitter`'s docblock. Halton stays
   * exported as a helper for debug visualizations but does not drive this
   * path.
   *
   * Returns both representations explicitly: `projectionNdc*` drives the
   * scratch projection and `resolveUv*` is the exact NDC/2 value uploaded to
   * the resolve shader. No `frameIndex % 16` modulo is applied, because
   * interleaved gradient noise has no pattern period — it is pseudo-random
   * across all frame indices.
   */
  computeJitter(
    frameIndex: number,
    screenWidth: number,
    screenHeight: number,
  ): {
    projectionNdcX: number;
    projectionNdcY: number;
    resolveUvX: number;
    resolveUvY: number;
  } {
    const hx = ignJitter(frameIndex, 0);
    const hy = ignJitter(frameIndex, 1);
    const resolveUvX = (hx - 0.5) / screenWidth;
    const resolveUvY = (hy - 0.5) / screenHeight;
    const projectionNdcX = resolveUvX * 2.0;
    const projectionNdcY = resolveUvY * 2.0;
    this.projectionJitterNdcX = projectionNdcX;
    this.projectionJitterNdcY = projectionNdcY;
    this.resolveJitterUvX = resolveUvX;
    this.resolveJitterUvY = resolveUvY;
    return { projectionNdcX, projectionNdcY, resolveUvX, resolveUvY };
  }

  /**
   * Zero both coordinate-space representations. Snapshot/freeze uses this so
   * diagnostics and the resolve UBO cannot retain the previous frame's sample.
   * The camera frustum itself is never mutated; raster jitter is applied only
   * to the renderer's reusable scratch frustum.
   */
  resetJitter(): void {
    this.projectionJitterNdcX = 0;
    this.projectionJitterNdcY = 0;
    this.resolveJitterUvX = 0;
    this.resolveJitterUvY = 0;
  }

  getStatistics(): DebugStatsObject {
    return {
      enabled: this.enabled,
      // Derived from the ParityManager so the stat stays in sync with
      // whatever slot the manager returns from `read()/write()` this frame.
      frameCounter: this._parityManager.frameIndex,
      blendWeight: this.blendWeight,
      projectionJitterNdcX: this.projectionJitterNdcX,
      projectionJitterNdcY: this.projectionJitterNdcY,
      resolveJitterUvX: this.resolveJitterUvX,
      resolveJitterUvY: this.resolveJitterUvY,
      // `historyIndex` retains its historical meaning: which slot is the
      // WRITE slot this frame (= `frameIndex & 1` for phaseOffset 0).
      historyIndex: this._parityManager.frameIndex & 1,
      // Debug-pragma counter: always 0 in production builds, where the
      // increment is stripped, and the real encode count in unminified ones.
      resolveCount: this._resolveCount,
    };
  }

  destroy(): void {
    this._pipelineEpoch++;
    this._tsrCompute?.destroy();
    this._tsrCompute = null;
    for (let i = 0; i < 2; i++) {
      if (this._historyTextures[i]) {
        this._historyTextures[i]!.destroy();
        this._historyTextures[i] = null;
        this._historyViews[i] = null;
      }
    }
    if (this._paramsBuffer) {
      this._paramsBuffer.destroy();
      this._paramsBuffer = null;
    }
    this._pipeline = null;
    this._bindGroupLayout = null;
    this._resolveBindGroups = [null, null];
    this._resolveBindGroupKeys = [null, null];
    this._device = null;
  }

  private _allocateHistoryTextures(
    width: number,
    height: number,
    format: GPUTextureFormat,
  ): void {
    if (!this._device) {
      return;
    }
    for (let i = 0; i < 2; i++) {
      if (this._historyTextures[i]) {
        this._historyTextures[i]!.destroy();
      }
      this._historyTextures[i] = this._device.createTexture({
        label: `TAA_History_${i}`,
        size: { width, height },
        format,
        usage:
          GPUTextureUsage.RENDER_ATTACHMENT |
          GPUTextureUsage.TEXTURE_BINDING |
          GPUTextureUsage.COPY_DST,
      });
      this._historyViews[i] = this._historyTextures[i]!.createView({
        label: `TAA_History_${i}_View`,
      });
    }

    // Register or rebind the slot on the ParityManager. Rebinding
    // preserves the slot's phase so frames that happen AFTER a resize
    // still alternate read/write correctly; `_skipNextBlend` flags the
    // next execute() to pass through without blending because the newly
    // allocated textures have undefined contents.
    const pair: [GPUTextureView, GPUTextureView] = [
      this._historyViews[0]!,
      this._historyViews[1]!,
    ];
    if (this._historySlotId === null) {
      this._historySlotId = this._parityManager.register<GPUTextureView>(
        "taa-history",
        pair,
      );
    } else {
      this._parityManager.rebind<GPUTextureView>(this._historySlotId, pair);
    }
    // History view identity changed. Drop both parity entries in the same
    // allocation path so no stale texture view can survive a resize.
    this._resolveBindGroups = [null, null];
    this._resolveBindGroupKeys = [null, null];
    this._skipNextBlend = true;
  }
}
