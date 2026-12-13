/// <reference types="@webgpu/types" />
/**
 * Phase 3 activation wrapper for the HiZPyramid + OcclusionTest compute
 * shaders. Owns the GPU resources that the pair of shaders needs:
 *
 *   - Hi-Z pyramid texture (`r32float`, mipmapped, built bottom-up from
 *     the previous frame's depth buffer)
 *   - Per-mip bind groups for the `HiZPyramid.wgsl` compute pass
 *   - SOA sphere storage buffers matching `SOABoundingSphereLayout`
 *   - OcclusionParams UBO + visibility output storage buffer
 *   - Staging buffer for async `mapAsync` readback
 *
 * The dispatcher exposes three entry points:
 *
 *   buildHiZPyramid(encoder, depthTextureView, mipLevels)
 *     — Records a compute pass per mip level that reduces the input
 *       depth into the Hi-Z mip chain. Mip 0 is the caller's depth
 *       texture; mips 1..N are the dispatcher's pyramid texture.
 *
 *   dispatchOcclusionTest(encoder, soa, params)
 *     — Uploads the SOA sphere buffers + OcclusionParams UBO, encodes
 *       the occlusion test compute pass, and copies the visibility
 *       output into the staging buffer for readback next frame.
 *
 *   readbackVisibility() : Promise<Uint8Array | null>
 *     — Maps the staging buffer, reads it into a Uint8Array, and
 *       unmaps. Returns `null` when no test has been dispatched yet
 *       or when the readback is already in-flight from a previous call.
 *
 * The JS fallback (OcclusionCulling with everything treated as visible)
 * is still the authoritative path until the consumer wires the current
 * frame's depth texture into `buildHiZPyramid`. This dispatcher is the
 * GPU-side half of that wiring; the Scene integration is a separate
 * step (tracked in the backlog).
 *
 * @private
 * Reference: Stephen Hill and Daniel Collin, "Practical, Dynamic Visibility
 * for Games", GPU Pro 2 (2011) — the depth-pyramid form of hierarchical-Z
 * occlusion culling this dispatcher builds and tests against, in which a
 * bounding volume is rejected when its nearest depth is behind the
 * conservative maximum stored at the mip level matching its screen extent.
 *
 * @module WebGPUHiZOcclusionDispatcher
 */

import { isDeviceReverseZ } from "./WebGPUDepthConfig.js";
import {
  allocateHiZOcclusionResources,
  computeMipLevels,
  halveDim,
  HI_Z_PARAMS_BYTES,
  OCCLUSION_PARAMS_BYTES,
  resolveHiZMipBindGroup,
  specializeHiZImmediateSource,
  supportsHiZImmediateParams,
  type HiZMipLevel,
  type HiZOcclusionResources,
} from "./WebGPUHiZOcclusionResources.js";

class WebGPUHiZOcclusionDispatcher {
  private _device: GPUDevice;

  /**
   * The device this dispatcher captured at construction. Exposed so the
   * per-context cache can tell a live instance from one left behind by a
   * device-loss recovery, which reuses the context object the cache is keyed on.
   */
  get device(): GPUDevice {
    return this._device;
  }
  // The central compute-pipeline cache, injected before `allocate()`.
  private _computePipelineCache:
    | import("./WebGPUComputePipelineCache.js").WebGPUComputePipelineCache
    | null = null;

  /**
   * Pipeline-cache injection point. Set before `allocate()`.
   */
  _setComputePipelineCache(
    cache:
      | import("./WebGPUComputePipelineCache.js").WebGPUComputePipelineCache
      | null,
  ): void {
    this._computePipelineCache = cache;
  }
  private _resources: HiZOcclusionResources | null = null;
  private _hiZShaderModule: GPUShaderModule | null = null;
  private _hiZFromDepthShaderModule: GPUShaderModule | null = null;
  private _occlusionShaderModule: GPUShaderModule | null = null;
  private _useSubgroups: boolean = false;
  private _useImmediates: boolean = false;
  private _hiZSubgroupEntry: boolean = false;
  private _hiZFromDepthSubgroupEntry: boolean = false;
  private _hiZUseImmediates: boolean = false;
  private _hiZFromDepthUseImmediates: boolean = false;
  private _hiZHasReverseZOverride: boolean = false;
  private _hiZFromDepthHasReverseZOverride: boolean = false;
  private _occlusionHasReverseZOverride: boolean = false;
  // Diagnostic counters.
  private _hiZBuilds = 0;
  private _hiZBuildsSkipped = 0;
  private _occlusionDispatches = 0;
  private _successfulReadbacks = 0;
  private _failedReadbacks = 0;
  private _inFlightReadback = false;
  // ── Deferred / double-buffered readback state (Wave-0 P0 residual fix) ──
  // The dispatch copies visibility into staging[_stagingWriteIdx]; the
  // mapAsync for a buffer is deferred to the NEXT dispatch (by which point
  // that buffer's copy has been submitted), and is never issued for the
  // buffer being written this frame. `_latestVisibility` caches the most
  // recently decoded result; `readbackVisibility()` returns it.
  private _stagingWriteIdx = 0;
  private _pendingReadIdx = -1;
  private _pendingReadCount = 0;
  private _stagingMapping: boolean[] = [false, false];
  private _latestVisibility: Uint32Array | null = null;
  // Tracks which frame the pyramid was last
  // built for. Per-frustum dispatches in the same frame share the
  // same depth texture and can reuse the previously-built pyramid.
  // -1 sentinel means "not built yet this session".
  private _lastBuiltFrameId: number = -1;
  // See setDepthTexture. True = mip-0 input is a depth
  // texture (texture_depth_2d); false = a color texture (texture_2d<f32>,
  // the MSAA-resolved r16float depth).
  private _mip0IsDepthFormat: boolean = true;
  // Reused scratch arrays for per-frame UBO uploads.
  private _hiZParamsScratch = new Uint32Array(8);
  private _occlusionParamsScratch = new ArrayBuffer(OCCLUSION_PARAMS_BYTES);
  private _occlusionParamsFloats: Float32Array;
  private _occlusionParamsU32: Uint32Array;
  private _rteCenterXScratch: Float32Array | null = null;
  private _rteCenterYScratch: Float32Array | null = null;
  private _rteCenterZScratch: Float32Array | null = null;

  constructor(device: GPUDevice) {
    this._device = device;
    this._useSubgroups = Boolean(
      device.features?.has?.("subgroups" as GPUFeatureName),
    );
    this._useImmediates = supportsHiZImmediateParams(device);
    this._occlusionParamsFloats = new Float32Array(
      this._occlusionParamsScratch,
    );
    this._occlusionParamsU32 = new Uint32Array(this._occlusionParamsScratch);
  }

  private _prepareSubgroupSource(wgsl: string): {
    code: string;
    hasSubgroupEntry: boolean;
  } {
    if (typeof wgsl !== "string") {
      return { code: wgsl, hasSubgroupEntry: false };
    }
    const subgroupBlockRegex =
      /\/\/ __SUBGROUP_BLOCK_START__[\s\S]*?\/\/ __SUBGROUP_BLOCK_END__/;
    const hasBlock = subgroupBlockRegex.test(wgsl);
    if (this._useSubgroups && hasBlock) {
      return {
        code: `enable subgroups;\n${wgsl}`,
        hasSubgroupEntry: true,
      };
    }
    return {
      code: wgsl.replace(
        subgroupBlockRegex,
        "// (subgroup variant stripped — feature not present)",
      ),
      hasSubgroupEntry: false,
    };
  }

  /**
   * Inject the HiZPyramid.wgsl source. Called once on first use from
   * `OcclusionCulling.initialize()`. The shader module is cached for
   * the lifetime of the dispatcher.
   */
  setHiZShaderSource(wgsl: string): void {
    if (this._hiZShaderModule) return;
    const prepared = this._prepareSubgroupSource(wgsl);
    const imm = specializeHiZImmediateSource(
      prepared.code,
      this._useImmediates,
    );
    this._hiZSubgroupEntry = prepared.hasSubgroupEntry;
    this._hiZUseImmediates = imm.hasImmediateParams;
    this._hiZHasReverseZOverride =
      typeof wgsl === "string" && wgsl.includes("OVR_REVERSE_Z");
    this._hiZShaderModule = this._device.createShaderModule({
      label: "HiZPyramid_Shader",
      code: imm.code,
    });
  }

  /**
   * Inject the HiZPyramidFromDepth.wgsl source — the variant that reads
   * `texture_depth_2d` (sampleType "depth") so mip 0 can be built
   * directly from the native depth attachment without a format copy.
   */
  setHiZFromDepthShaderSource(wgsl: string): void {
    if (this._hiZFromDepthShaderModule) return;
    const prepared = this._prepareSubgroupSource(wgsl);
    const imm = specializeHiZImmediateSource(
      prepared.code,
      this._useImmediates,
    );
    this._hiZFromDepthSubgroupEntry = prepared.hasSubgroupEntry;
    this._hiZFromDepthUseImmediates = imm.hasImmediateParams;
    this._hiZFromDepthHasReverseZOverride =
      typeof wgsl === "string" && wgsl.includes("OVR_REVERSE_Z");
    this._hiZFromDepthShaderModule = this._device.createShaderModule({
      label: "HiZPyramidFromDepth_Shader",
      code: imm.code,
    });
  }

  /**
   * Inject the OcclusionTest.wgsl source.
   */
  setOcclusionShaderSource(wgsl: string): void {
    if (this._occlusionShaderModule) return;
    this._occlusionHasReverseZOverride =
      typeof wgsl === "string" && wgsl.includes("OVR_REVERSE_Z");
    this._occlusionShaderModule = this._device.createShaderModule({
      label: "OcclusionTest_Shader",
      code: wgsl,
    });
  }

  /**
   * Whether both shader modules have been injected. Until this
   * returns true, `allocate()` cannot create the pipelines and
   * `buildHiZPyramid` / `dispatchOcclusionTest` are no-ops.
   */
  get shadersReady(): boolean {
    return !!this._hiZShaderModule && !!this._occlusionShaderModule;
  }

  /**
   * Diagnostic snapshot for the central debug surface.
   */
  getStatistics(): {
    allocated: boolean;
    shadersReady: boolean;
    useSubgroups: boolean;
    reverseZ: boolean;
    hiZBuilds: number;
    occlusionDispatches: number;
    successfulReadbacks: number;
    failedReadbacks: number;
    inFlightReadback: boolean;
    inputWidth: number;
    inputHeight: number;
    mipLevels: number;
    maxCommands: number;
  } {
    return {
      allocated: !!this._resources,
      shadersReady: this.shadersReady,
      useSubgroups: this._hiZSubgroupEntry,
      reverseZ: isDeviceReverseZ(this._device),
      hiZBuilds: this._hiZBuilds,
      occlusionDispatches: this._occlusionDispatches,
      successfulReadbacks: this._successfulReadbacks,
      failedReadbacks: this._failedReadbacks,
      inFlightReadback: this._inFlightReadback,
      inputWidth: this._resources?.inputWidth ?? 0,
      inputHeight: this._resources?.inputHeight ?? 0,
      mipLevels: this._resources?.totalMipLevels ?? 0,
      maxCommands: this._resources?.maxCommands ?? 0,
    };
  }

  /**
   * Allocate or reallocate GPU resources for a depth buffer of the given
   * dimensions and a maximum command count. Called from
   * `OcclusionCulling.initialize()` and again whenever the viewport
   * resizes.
   *
   * Returns true on success, false if the shader modules aren't loaded
   * or the device is missing a required feature.
   */
  allocate(
    inputWidth: number,
    inputHeight: number,
    maxCommands: number,
    maxMipLevels: number = 12,
  ): boolean {
    if (!this.shadersReady) return false;
    if (inputWidth <= 0 || inputHeight <= 0 || maxCommands <= 0) return false;

    // Already allocated for this exact configuration — reuse.
    if (
      this._resources &&
      this._resources.inputWidth === inputWidth &&
      this._resources.inputHeight === inputHeight &&
      this._resources.maxCommands >= maxCommands
    ) {
      return true;
    }

    this.destroy();

    this._stagingWriteIdx = 0;
    this._pendingReadIdx = -1;
    this._pendingReadCount = 0;
    this._stagingMapping = [false, false];

    this._resources = allocateHiZOcclusionResources(
      this._device,
      inputWidth,
      inputHeight,
      maxCommands,
      maxMipLevels,
      {
        hiZShaderModule: this._hiZShaderModule!,
        hiZFromDepthShaderModule: this._hiZFromDepthShaderModule,
        occlusionShaderModule: this._occlusionShaderModule!,
        hiZSubgroupEntry: this._hiZSubgroupEntry,
        hiZFromDepthSubgroupEntry: this._hiZFromDepthSubgroupEntry,
        hiZUseImmediates: this._hiZUseImmediates,
        hiZFromDepthUseImmediates: this._hiZFromDepthUseImmediates,
        hiZHasReverseZOverride: this._hiZHasReverseZOverride,
        hiZFromDepthHasReverseZOverride: this._hiZFromDepthHasReverseZOverride,
        occlusionHasReverseZOverride: this._occlusionHasReverseZOverride,
        computePipelineCache: this._computePipelineCache,
      },
    );
    return true;
  }

  /**
   * GPU visibility buffer (`array<u32>`, 0 = occluded, non-zero = visible)
   * written by `OcclusionTest.wgsl`, exposed for zero-readback GPU indirect
   * compaction and two-phase disocclusion passes.
   */
  get visibilityBuffer(): GPUBuffer | null {
    return this._resources?.visibilityBuffer ?? null;
  }

  /**
   * Allocated command capacity of the SOA bounding-sphere and visibility buffers.
   */
  get maxCommands(): number {
    return this._resources?.maxCommands ?? 0;
  }

  /**
   * Bind the current frame's depth texture as the mip-0 input for the
   * Hi-Z pyramid build. Must be called before `buildHiZPyramid`.
   *
   * The dispatcher keeps a reference to the view, not the underlying
   * texture, so the caller is responsible for ensuring the texture
   * stays alive for the duration of the frame.
   */
  setDepthTexture(
    depthTextureView: GPUTextureView,
    mip0IsDepthFormat: boolean = true,
  ): void {
    if (!this._resources) return;
    this._resources.boundDepthTextureView = depthTextureView;
    // The depth view passed in is expected to be a full mip-0 view
    // of the source depth texture. Store it directly — the per-mip
    // bind groups reference it.
    this._resources.depthMip0View = depthTextureView;
    // Whether mip 0's input view is a true depth texture
    // (`texture_depth_2d`, single-sample scene) or a color texture
    // (`texture_2d<f32>`, e.g. the MSAA-resolved r16float depth the scene
    // framebuffer exposes as `depthSampleableView`). The r16float resolve is
    // not bindable as `texture_depth_2d`, so mip 0 must use the standard
    // `texture_2d<f32>` pipeline in that case or the dispatch silently fails
    // (visibility stays 0 → hitRatio 0).
    this._mip0IsDepthFormat = mip0IsDepthFormat;
  }

  /**
   * Encode the per-mip Hi-Z pyramid build into the given command
   * encoder. Must be called after `setDepthTexture`. No-op when
   * the dispatcher isn't allocated or shaders aren't loaded.
   *
   * Pass `frameId` to dedupe the rebuild
   * across multiple per-frustum dispatch calls in the same frame.
   * The depth texture is shared across frustums so the pyramid is
   * frame-stable; rebuilding 3× per frame for a 3-frustum scene was
   * pure waste. Pass the same `frameId` from every call site in a
   * given frame; the second call onward is a fast no-op that bumps
   * `_hiZBuildsSkipped`. Pass -1 to force a rebuild (e.g., after
   * the depth texture changes mid-frame).
   */
  buildHiZPyramid(encoder: GPUCommandEncoder, frameId: number = -1): boolean {
    const r = this._resources;
    if (!r || !r.boundDepthTextureView || !this.shadersReady) return false;

    // Dedupe within the same frame.
    if (frameId >= 0 && this._lastBuiltFrameId === frameId) {
      this._hiZBuildsSkipped++;
      return true;
    }

    for (let m = 0; m < r.mipLevels.length; m++) {
      const mip = r.mipLevels[m];
      // Mip 0 samples input depth; mips 1..N reuse cached single-mip views.
      const inputView =
        m === 0
          ? r.boundDepthTextureView
          : (mip.cachedSelfInputView ??= r.hiZTexture.createView({
              label: `HiZ_Pyramid_Mip${m - 1}_In`,
              dimension: "2d",
              baseMipLevel: m - 1,
              mipLevelCount: 1,
            }));

      // Upload per-mip params.
      // HiZParams.mipLevel is 0 for the shader (textureLoad expects a
      // mip index relative to the bound view, and each per-mip bind
      // group binds exactly one mip as input — so mipLevel is always
      // the 0 of that single-mip view).
      this._hiZParamsScratch[0] =
        m === 0 ? r.inputWidth : r.mipLevels[m - 1].width;
      this._hiZParamsScratch[1] =
        m === 0 ? r.inputHeight : r.mipLevels[m - 1].height;
      this._hiZParamsScratch[2] = mip.width;
      this._hiZParamsScratch[3] = mip.height;
      this._hiZParamsScratch[4] = 0; // mipLevel relative to single-mip input view
      this._hiZParamsScratch[5] = isDeviceReverseZ(this._device) ? 1 : 0;
      this._hiZParamsScratch[6] = 0;
      this._hiZParamsScratch[7] = 0;
      if (!r.useImmediates && mip.paramsBuffer) {
        this._device.queue.writeBuffer(
          mip.paramsBuffer,
          0,
          this._hiZParamsScratch.buffer,
        );
      }

      // For mip 0, use the depth-format pipeline when available (reads
      // texture_depth_2d directly from the scene depth attachment). For
      // mips 1+, use the standard r32float pipeline.
      const useDepthPipeline =
        m === 0 &&
        this._mip0IsDepthFormat &&
        r.hiZFromDepthPipeline &&
        r.hiZFromDepthBindGroupLayout;
      const layout = useDepthPipeline
        ? r.hiZFromDepthBindGroupLayout!
        : r.hiZBindGroupLayout;
      const pipeline = useDepthPipeline
        ? r.hiZFromDepthPipeline!
        : r.hiZPipeline;
      const subgroupTile = useDepthPipeline
        ? this._hiZFromDepthSubgroupEntry
        : this._hiZSubgroupEntry;

      const bg = resolveHiZMipBindGroup(
        this._device,
        r,
        mip,
        m,
        inputView,
        layout,
      );

      const tileDim = subgroupTile ? 8 : 16;
      const workgroupsX = Math.ceil(mip.width / tileDim);
      const workgroupsY = Math.ceil(mip.height / tileDim);
      const pass = encoder.beginComputePass({
        label: `HiZ_Pass_Mip${m}`,
      });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bg);
      if (r.useImmediates && typeof pass.setImmediates === "function") {
        pass.setImmediates(0, this._hiZParamsScratch, 0, 8);
      }
      pass.dispatchWorkgroups(workgroupsX, workgroupsY, 1);
      pass.end();
    }
    this._hiZBuilds++;
    this._lastBuiltFrameId = frameId;
    return true;
  }

  /**
   * Upload SOA sphere data + OcclusionParams, encode the occlusion
   * test compute pass, and schedule an async readback of the
   * visibility buffer. Must be called after `buildHiZPyramid`.
   *
   * @param encoder Active command encoder.
   * @param soa The SOA bounding sphere layout (Float32Arrays).
   * @param params View-projection + screen dims + near/far.
   */
  private _uploadSpheresAndEncodeOcclusionPass(
    r: HiZOcclusionResources,
    encoder: GPUCommandEncoder,
    soa: {
      centerX: Float32Array;
      centerY: Float32Array;
      centerZ: Float32Array;
      centerX64?: Float64Array;
      centerY64?: Float64Array;
      centerZ64?: Float64Array;
      radius: Float32Array;
      count: number;
    },
    params: {
      viewProjection: ArrayLike<number>;
      screenWidth: number;
      screenHeight: number;
      nearPlane: number;
      farPlane: number;
      logDepthEnabled?: boolean;
      reverseZ?: boolean;
      logDepthFactor?: number;
      projScaleY?: number;
      cameraPosition?: { x: number; y: number; z: number };
    },
    passLabel: string,
  ): void {
    const device = this._device;
    const byteLen = soa.count * 4;
    let uploadX = soa.centerX;
    let uploadY = soa.centerY;
    let uploadZ = soa.centerZ;
    if (
      params.cameraPosition &&
      soa.centerX64 &&
      soa.centerY64 &&
      soa.centerZ64
    ) {
      if (
        !this._rteCenterXScratch ||
        this._rteCenterXScratch.length < r.maxCommands
      ) {
        this._rteCenterXScratch = new Float32Array(r.maxCommands);
        this._rteCenterYScratch = new Float32Array(r.maxCommands);
        this._rteCenterZScratch = new Float32Array(r.maxCommands);
      }
      const camX = params.cameraPosition.x;
      const camY = params.cameraPosition.y;
      const camZ = params.cameraPosition.z;
      const rx = this._rteCenterXScratch;
      const ry = this._rteCenterYScratch!;
      const rz = this._rteCenterZScratch!;
      for (let i = 0; i < soa.count; i++) {
        rx[i] = soa.centerX64[i] - camX;
        ry[i] = soa.centerY64[i] - camY;
        rz[i] = soa.centerZ64[i] - camZ;
      }
      uploadX = rx;
      uploadY = ry;
      uploadZ = rz;
    }
    device.queue.writeBuffer(
      r.sphereCenterXBuffer,
      0,
      uploadX.buffer,
      uploadX.byteOffset,
      byteLen,
    );
    device.queue.writeBuffer(
      r.sphereCenterYBuffer,
      0,
      uploadY.buffer,
      uploadY.byteOffset,
      byteLen,
    );
    device.queue.writeBuffer(
      r.sphereCenterZBuffer,
      0,
      uploadZ.buffer,
      uploadZ.byteOffset,
      byteLen,
    );
    device.queue.writeBuffer(
      r.sphereRadiusBuffer,
      0,
      soa.radius.buffer,
      soa.radius.byteOffset,
      byteLen,
    );

    const f = this._occlusionParamsFloats;
    for (let i = 0; i < 16; i++) {
      f[i] = params.viewProjection[i];
    }
    f[16] = params.screenWidth;
    f[17] = params.screenHeight;
    f[18] = params.nearPlane;
    f[19] = params.farPlane;
    const mipBits = r.pyramidMips & 0xffff;
    const logFlagBit = params.logDepthEnabled ? 0x10000 : 0;
    const revZActive = params.reverseZ ?? isDeviceReverseZ(this._device);
    const reverseZFlagBit = !params.logDepthEnabled && revZActive ? 0x20000 : 0;
    this._occlusionParamsU32[20] =
      (mipBits | logFlagBit | reverseZFlagBit) >>> 0;
    this._occlusionParamsU32[21] = soa.count;
    this._occlusionParamsFloats[22] =
      typeof params.projScaleY === "number" && params.projScaleY > 0.0
        ? params.projScaleY
        : 1.0;
    this._occlusionParamsFloats[23] = params.logDepthFactor ?? 0.0;
    device.queue.writeBuffer(
      r.occlusionParamsBuffer,
      0,
      this._occlusionParamsScratch,
    );

    const workgroupsX = Math.ceil(soa.count / 256);
    const pass = encoder.beginComputePass({ label: passLabel });
    pass.setPipeline(r.occlusionPipeline);
    pass.setBindGroup(0, r.occlusionBindGroup);
    pass.dispatchWorkgroups(workgroupsX, 1, 1);
    pass.end();
  }

  dispatchOcclusionTest(
    encoder: GPUCommandEncoder,
    soa: {
      centerX: Float32Array;
      centerY: Float32Array;
      centerZ: Float32Array;
      centerX64?: Float64Array;
      centerY64?: Float64Array;
      centerZ64?: Float64Array;
      radius: Float32Array;
      count: number;
    },
    params: {
      viewProjection: ArrayLike<number>;
      screenWidth: number;
      screenHeight: number;
      nearPlane: number;
      farPlane: number;
      logDepthEnabled?: boolean;
      reverseZ?: boolean;
      logDepthFactor?: number;
      projScaleY?: number;
      cameraPosition?: { x: number; y: number; z: number };
    },
  ): boolean {
    const r = this._resources;
    if (!r || !this.shadersReady) return false;
    if (soa.count <= 0 || soa.count > r.maxCommands) return false;

    this._pumpPendingReadback(r);

    let widx = this._stagingWriteIdx;
    if (this._stagingMapping[widx]) {
      widx ^= 1;
      if (this._stagingMapping[widx]) return false;
    }

    this._uploadSpheresAndEncodeOcclusionPass(
      r,
      encoder,
      soa,
      params,
      "Occlusion_Pass",
    );

    encoder.copyBufferToBuffer(
      r.visibilityBuffer,
      0,
      r.stagingBuffers[widx],
      0,
      soa.count * 4,
    );
    this._pendingReadIdx = widx;
    this._pendingReadCount = soa.count;
    this._stagingWriteIdx = widx ^ 1;
    this._occlusionDispatches++;
    return true;
  }

  /**
   * Zero-readback GPU occlusion dispatch. Uploads RTE bounding spheres and
   * `OcclusionParams`, encodes `OcclusionTest.wgsl` directly into
   * `visibilityBuffer`, and skips all staging `copyBufferToBuffer` / `mapAsync`
   * readbacks so downstream compute compaction consumes `visibilityBuffer`
   * in the same command submission.
   */
  dispatchOcclusionGpuOnly(
    encoder: GPUCommandEncoder,
    soa: {
      centerX: Float32Array;
      centerY: Float32Array;
      centerZ: Float32Array;
      centerX64?: Float64Array;
      centerY64?: Float64Array;
      centerZ64?: Float64Array;
      radius: Float32Array;
      count: number;
    },
    params: {
      viewProjection: ArrayLike<number>;
      screenWidth: number;
      screenHeight: number;
      nearPlane: number;
      farPlane: number;
      logDepthEnabled?: boolean;
      reverseZ?: boolean;
      logDepthFactor?: number;
      projScaleY?: number;
      cameraPosition?: { x: number; y: number; z: number };
    },
  ): GPUBuffer | null {
    const r = this._resources;
    if (
      !r ||
      !this.shadersReady ||
      soa.count <= 0 ||
      soa.count > r.maxCommands
    ) {
      return null;
    }

    this._uploadSpheresAndEncodeOcclusionPass(
      r,
      encoder,
      soa,
      params,
      "Occlusion_Pass_ZeroReadback",
    );

    this._occlusionDispatches++;
    return r.visibilityBuffer;
  }

  /**
   * Deferred-readback pump (Wave-0 P0 residual fix). Maps the staging buffer
   * written by a PRIOR dispatch — by the time this runs (the start of the
   * next dispatch) that copy has been submitted, so `mapAsync` is legal
   * ("after the command buffer has been submitted") and the buffer is NOT
   * the one about to be written this frame. Decodes into `_latestVisibility`.
   * No-op when there's nothing pending or the slot is still mapping.
   */
  private _pumpPendingReadback(r: HiZOcclusionResources): void {
    const idx = this._pendingReadIdx;
    if (idx < 0 || this._stagingMapping[idx]) return;
    const count = this._pendingReadCount;
    this._pendingReadIdx = -1;
    if (count <= 0) return;
    const buf = r.stagingBuffers[idx];
    this._stagingMapping[idx] = true;
    this._inFlightReadback = true;
    buf
      .mapAsync(GPUMapMode.READ, 0, Math.min(count * 4, r.maxCommands * 4))
      .then(() => {
        const mapped = buf.getMappedRange(0, count * 4);
        const out = new Uint32Array(count);
        out.set(new Uint32Array(mapped));
        buf.unmap();
        this._latestVisibility = out;
        this._successfulReadbacks++;
      })
      .catch(() => {
        try {
          buf.unmap();
        } catch {
          // not mapped — device lost / already unmapped
        }
        this._failedReadbacks++;
      })
      .finally(() => {
        this._stagingMapping[idx] = false;
        this._inFlightReadback = false;
      });
  }

  /**
   * Return the most recently decoded visibility (one u32 per command,
   * 0 = occluded, nonzero = visible). Readback itself is now deferred +
   * double-buffered inside `dispatchOcclusionTest` / `_pumpPendingReadback`
   * (mapAsync runs at the next dispatch, after the prior copy submitted), so
   * this entry point just hands back the cache — preserving the existing
   * `fr.readback().then(store)` caller contract with zero map-vs-submit races.
   */
  async readbackVisibility(count: number): Promise<Uint32Array | null> {
    void count;
    return this._latestVisibility;
  }

  /**
   * Release all GPU resources. Idempotent.
   */
  destroy(): void {
    const r = this._resources;
    if (!r) return;
    try {
      r.hiZTexture.destroy();
      r.sphereCenterXBuffer.destroy();
      r.sphereCenterYBuffer.destroy();
      r.sphereCenterZBuffer.destroy();
      r.sphereRadiusBuffer.destroy();
      r.occlusionParamsBuffer.destroy();
      r.visibilityBuffer.destroy();
      for (const sb of r.stagingBuffers) {
        sb.destroy();
      }
      for (const mip of r.mipLevels) {
        mip.paramsBuffer?.destroy();
      }
    } catch (_e) {
      // Defensive — second destroy() is a no-op.
    }
    this._resources = null;
    this._latestVisibility = null;
    this._pendingReadIdx = -1;
    this._stagingMapping = [false, false];
  }
}

// ─── Feature renderer factory + entry points ───────────────────────
//
// One dispatcher instance per WebGPUContext, cached in a WeakMap so
// the consumer doesn't have to thread the reference through. The
// factory also loads the shader sources on first use so the WGSL
// stays in `Source/Shaders/WebGPU/Compute/` and the build pipeline
// owns the JS-wrapper generation.

import { shouldRebuildForDevice } from "./WebGPUDeviceInvalidationBus.js";
import HiZPyramidSource from "../../Shaders/WebGPU/Compute/HiZPyramid.js";
import HiZPyramidFromDepthSource from "../../Shaders/WebGPU/Compute/HiZPyramidFromDepth.js";
import OcclusionTestSource from "../../Shaders/WebGPU/Compute/OcclusionTest.js";

const _instances = new WeakMap<object, WebGPUHiZOcclusionDispatcher>();

function getOrCreateDispatcher(context: {
  device: GPUDevice | null | undefined;
}): WebGPUHiZOcclusionDispatcher | null {
  if (!context || !context.device) return null;
  let inst = _instances.get(context);
  // The cache stays keyed on the context because that is what callers hold,
  // but a context outlives the device it was created with: device-loss
  // recovery hands the same object back with a replacement device. Presence
  // alone would therefore return a dispatcher whose pipelines and buffers
  // belong to the dead device, so the cached value is revalidated too.
  if (inst && shouldRebuildForDevice(inst, context.device)) {
    try {
      inst.destroy();
    } catch {
      // A lost device can reject native teardown; the replacement still builds.
    }
    _instances.delete(context);
    inst = undefined;
  }
  if (!inst) {
    inst = new WebGPUHiZOcclusionDispatcher(context.device);
    inst.setHiZShaderSource(HiZPyramidSource);
    inst.setHiZFromDepthShaderSource(HiZPyramidFromDepthSource);
    inst.setOcclusionShaderSource(OcclusionTestSource);
    _instances.set(context, inst);
  }
  return inst;
}

/**
 * Feature renderer entry point: lazily allocate the dispatcher's GPU
 * resources for a given depth buffer size + command cap. Called from
 * `OcclusionCulling.initialize()` on the Scene side via the feature
 * renderer registry.
 */
function initWebGPUHiZOcclusion(
  context: {
    device: GPUDevice | null | undefined;
    webgpuComputePipelineCache?:
      | import("./WebGPUComputePipelineCache.js").WebGPUComputePipelineCache
      | null;
  },
  inputWidth: number,
  inputHeight: number,
  maxCommands: number,
): boolean {
  const inst = getOrCreateDispatcher(context);
  if (!inst) return false;
  // Route pipeline creation through the central compute-pipeline cache.
  inst._setComputePipelineCache(context.webgpuComputePipelineCache ?? null);
  return inst.allocate(inputWidth, inputHeight, maxCommands);
}

/**
 * Feature renderer entry point: run one frame of Hi-Z pyramid build
 * + occlusion test. Returns true when the compute passes were
 * recorded, false when the dispatcher isn't allocated.
 *
 * The caller provides:
 *   - `encoder` — active GPU command encoder
 *   - `depthTextureView` — mip-0 view of the current frame's depth
 *   - `soa` — SOABoundingSphereLayout arrays
 *   - `params` — view-projection + screen dims + near/far
 *   - `frameId` (optional) — pass the same frame counter from every
 *     call site in a given frame so the pyramid build dedupes.
 *     Omit to force a rebuild every call (legacy).
 */
function dispatchWebGPUHiZOcclusion(
  context: { device: GPUDevice | null | undefined },
  encoder: GPUCommandEncoder,
  depthTextureView: GPUTextureView,
  soa: {
    centerX: Float32Array;
    centerY: Float32Array;
    centerZ: Float32Array;
    centerX64?: Float64Array;
    centerY64?: Float64Array;
    centerZ64?: Float64Array;
    radius: Float32Array;
    count: number;
  },
  params: {
    viewProjection: ArrayLike<number>;
    screenWidth: number;
    screenHeight: number;
    nearPlane: number;
    farPlane: number;
    logDepthEnabled?: boolean;
    reverseZ?: boolean;
    logDepthFactor?: number;
    projScaleY?: number;
    cameraPosition?: { x: number; y: number; z: number };
    // False when `depthTextureView` is the MSAA-resolved
    // r16float color view (must use the texture_2d<f32> mip-0 pipeline).
    mip0IsDepthFormat?: boolean;
  },
  frameId?: number,
): boolean {
  const inst = _instances.get(context);
  if (!inst) return false;
  inst.setDepthTexture(depthTextureView, params.mip0IsDepthFormat !== false);
  const ok = inst.buildHiZPyramid(encoder, frameId ?? -1);
  if (!ok) return false;
  return inst.dispatchOcclusionTest(encoder, soa, params);
}

/**
 * Feature renderer entry point: async readback of the visibility
 * results from the last dispatched occlusion test. Returns `null`
 * when the dispatcher isn't allocated or a readback is in flight.
 */
function readbackWebGPUHiZOcclusion(
  context: { device: GPUDevice | null | undefined },
  count: number,
): Promise<Uint32Array | null> {
  const inst = _instances.get(context);
  if (!inst) return Promise.resolve(null);
  return inst.readbackVisibility(count);
}

/**
 * Feature renderer entry point: return the per-context diagnostic
 * snapshot. Null when no dispatcher is allocated for this context.
 */
function getWebGPUHiZOcclusionStatistics(context: {
  device: GPUDevice | null | undefined;
}): ReturnType<WebGPUHiZOcclusionDispatcher["getStatistics"]> | null {
  const inst = _instances.get(context);
  return inst ? inst.getStatistics() : null;
}

/**
 * Feature renderer destroy entry point. Releases all GPU resources
 * for the given context's dispatcher instance.
 */
function destroyWebGPUHiZOcclusion(context: {
  device: GPUDevice | null | undefined;
}): void {
  const inst = _instances.get(context);
  if (inst) {
    inst.destroy();
    _instances.delete(context);
  }
}

export {
  WebGPUHiZOcclusionDispatcher,
  computeMipLevels,
  halveDim,
  HI_Z_PARAMS_BYTES,
  OCCLUSION_PARAMS_BYTES,
  getOrCreateDispatcher as getOrCreateWebGPUHiZDispatcher,
  initWebGPUHiZOcclusion,
  dispatchWebGPUHiZOcclusion,
  readbackWebGPUHiZOcclusion,
  getWebGPUHiZOcclusionStatistics,
  destroyWebGPUHiZOcclusion,
  type HiZMipLevel,
  type HiZOcclusionResources,
};
export default WebGPUHiZOcclusionDispatcher;
