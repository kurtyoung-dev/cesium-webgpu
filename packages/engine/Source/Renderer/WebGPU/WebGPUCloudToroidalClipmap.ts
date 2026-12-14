/// <reference types="@webgpu/types" />
/**
 * 3-Ring MSFS 2024-inspired Toroidal 3D Cloud Clipmap + Storm Stamp GPU owner.
 *
 * Packs both 3D clipmap rings into a single 128x128x64 rgba8unorm 3D atlas
 * (8 MB total VRAM; slices 0..31 = Ring 0 80 km @ 625 m/voxel, slices 32..63 =
 * Ring 1 400 km @ 3125 m/voxel) and a core-spec 32x32x16 rgba8unorm metric
 * anisotropic 3D SDF brick atlas (64 KB; slices 0..7 = Ring 0, 8..15 = Ring 1).
 *
 * Keeping `@group(1)` to just 2 sampled 3D textures guarantees fragment-stage
 * sampled texture count stays at 13 + 2 = 15 <= 16 (WebGPU core spec floor).
 *
 * @private
 */
import CloudClipmapUpdateWGSL from "../../Shaders/WebGPU/Compute/CloudClipmapUpdate.js";
import CloudClipmapSdfWGSL from "../../Shaders/WebGPU/Compute/CloudClipmapSdf.js";
import type { CloudStormRegistry } from "../../Scene/CloudStormRegistry.js";
import {
  makeBindGroupLayout,
  sampler,
  Stage,
  storageBuffer,
  texture,
  uniformBuffer,
} from "./WebGPUBindGroupLayoutHelpers.js";
import { createComputePipelinePreferAsync } from "./WebGPUPostProcessEffects.js";
import {
  computeEnuBasisAtEcef,
  WebGPUCloudStormExtinction,
} from "./WebGPUCloudStormExtinction.js";
import { WebGPUCloudStormNvdf } from "./WebGPUCloudStormNvdf.js";
import {
  WebGPUCloudOrographicField,
  type GlobeHeightSource,
} from "./WebGPUCloudOrographicField.js";
import {
  CloudClipmapAdvectionScheduler,
  type CloudClipmapRingScheduleState,
} from "./WebGPUCloudClipmapAdvection.js";
import {
  WGS84_EQUATORIAL_RADIUS,
  WGS84_POLAR_RADIUS,
} from "./WebGPUCloudCacheTypes.js";

export const CLOUD_CLIPMAP_XY = 128;
export const CLOUD_CLIPMAP_Z = 32;
export const CLOUD_CLIPMAP_ATLAS_Z = CLOUD_CLIPMAP_Z * 2; // 64 slices (Ring 0 + Ring 1)
export const CLOUD_CLIPMAP_OCC_XY = 32;
export const CLOUD_CLIPMAP_OCC_Z = 8;
export const CLOUD_CLIPMAP_OCC_ATLAS_Z = CLOUD_CLIPMAP_OCC_Z * 2; // 16 slices
export const CLOUD_CLIPMAP_RING0_CELL_M = 625.0; // 128 * 625 = 80 km
export const CLOUD_CLIPMAP_RING1_CELL_M = 3125.0; // 128 * 3125 = 400 km
export const CLOUD_CLIPMAP_MAX_HEIGHT_M = 16000.0;
export const CLOUD_CLIPMAP_WARP_EXP = 1.65;
export const CLOUD_CLIPMAP_UNIFORM_FLOATS = 64; // 256 bytes
export const CLOUD_CLIPMAP_UNIFORM_BYTES = CLOUD_CLIPMAP_UNIFORM_FLOATS * 4;
export const CLOUD_CLIPMAP_UPDATE_PARAM_BYTES = 144; // 9 x vec4 (+ orographicBounds)
export const CLOUD_MAX_STORM_STAMPS = 32;
export const CLOUD_STORM_STAMP_FLOATS = 32; // 8 x vec4 = 128 bytes
export const CLOUD_STORM_STAMP_BUFFER_BYTES =
  16 + CLOUD_MAX_STORM_STAMPS * CLOUD_STORM_STAMP_FLOATS * 4; // 4,112 bytes

interface RingState extends CloudClipmapRingScheduleState {
  readonly updateUniformBuffers: [GPUBuffer, GPUBuffer];
  readonly updateUniformF32: Float32Array;
  readonly updateUniformI32: Int32Array;
  updateBindGroups: [GPUBindGroup | null, GPUBindGroup | null];
  updateWeatherView: GPUTextureView | null;
  updateShapeView: GPUTextureView | null;
}

export interface CloudClipmapFrameInputs {
  readonly cameraX: number;
  readonly cameraY: number;
  readonly cameraZ: number;
  readonly cameraHeightM: number;
  readonly coverage: number;
  readonly windSpeed: number;
  readonly windDirX: number;
  readonly windDirY: number;
  readonly timeSeconds: number;
  readonly weatherMapEnabled: boolean;
  readonly weatherStrength: number;
  readonly weatherContentVersion: number;
  readonly layerBottomM: number;
  readonly layerTopM: number;
  readonly multiDeck: boolean;
  readonly cirrusCoverage: number;
  readonly cirrusDensity: number;
  readonly cirrusBottomM: number;
  readonly cirrusTopM: number;
  readonly weatherView: GPUTextureView;
  readonly weatherSampler: GPUSampler;
  readonly shapeView: GPUTextureView;
  readonly noiseSampler: GPUSampler;
  readonly sunDirX?: number;
  readonly sunDirY?: number;
  readonly sunDirZ?: number;
  readonly stormRegistry?: CloudStormRegistry;
  readonly globeHeightSource?: GlobeHeightSource;
  readonly maxConvectiveTopM?: number;
  readonly deferRollingStripe?: boolean;
}

function createCloudClipmapGroup1Layout(device: GPUDevice): GPUBindGroupLayout {
  return makeBindGroupLayout(device, "CloudToroidalClipmap @group(1) BGL", [
    uniformBuffer(0, Stage.FRAGMENT),
    texture(1, Stage.FRAGMENT, { viewDimension: "3d" }),
    texture(2, Stage.FRAGMENT, { viewDimension: "3d" }),
    sampler(3, Stage.FRAGMENT),
    storageBuffer(4, Stage.FRAGMENT, { readOnly: true }),
    storageBuffer(5, Stage.FRAGMENT, { readOnly: true }),
  ]);
}

export class WebGPUCloudToroidalClipmap {
  readonly device: GPUDevice;
  readonly bindGroupLayout: GPUBindGroupLayout;
  readonly uniformBuffer: GPUBuffer;
  readonly uniformData = new Float32Array(CLOUD_CLIPMAP_UNIFORM_FLOATS);
  readonly stormBuffer: GPUBuffer;
  readonly stormExtinction: WebGPUCloudStormExtinction;
  readonly stormNvdf: WebGPUCloudStormNvdf;
  readonly orographicField: WebGPUCloudOrographicField;
  readonly sampler: GPUSampler;
  readonly bindGroup: GPUBindGroup;

  private readonly _atlasTexture: GPUTexture;
  private readonly _atlasSampleView: GPUTextureView;
  private readonly _atlasStorageView: GPUTextureView;
  private readonly _occAtlasTexture: GPUTexture;
  private readonly _occAtlasSampleView: GPUTextureView;
  private readonly _occAtlasStorageView: GPUTextureView;
  private readonly _occScratchTexture: GPUTexture;
  private readonly _occScratchSampleView: GPUTextureView;
  private readonly _occScratchStorageView: GPUTextureView;
  private readonly _sdfUniformBuffer: GPUBuffer;
  private readonly _sdfUniformI32 = new Int32Array(8);
  private readonly _sdfUniformF32 = new Float32Array(
    this._sdfUniformI32.buffer,
  );
  private readonly _sdfInitBindGroup: GPUBindGroup;
  private readonly _sdfScratchToOccBindGroup: GPUBindGroup;
  private readonly _sdfOccToScratchBindGroup: GPUBindGroup;

  private readonly _updateBgl: GPUBindGroupLayout;
  private readonly _sdfBgl: GPUBindGroupLayout;
  private _updatePipeline: GPUComputePipeline | null = null;
  private _sdfInitPipeline: GPUComputePipeline | null = null;
  private _sdfSweepXPipeline: GPUComputePipeline | null = null;
  private _sdfSweepYPipeline: GPUComputePipeline | null = null;
  private _sdfSweepZPipeline: GPUComputePipeline | null = null;
  private _pipelinesRequested = false;
  private _rings: [RingState, RingState];
  private readonly _scheduler = new CloudClipmapAdvectionScheduler();

  private _anchorValid = false;
  private _anchorX = 0;
  private _anchorY = 0;
  private _anchorZ = 0;
  private _eastX = 1;
  private _eastY = 0;
  private _eastZ = 0;
  private _northX = 0;
  private _northY = 0;
  private _northZ = 1;
  private _upX = 0;
  private _upY = 1;
  private _upZ = 0;
  private _activeStormCount = 0;
  private _stormMaxTopM = 0;
  private _stormMinBaseM = 0;
  private _stormShadowKey = "0:0";
  private _nvdfReady = false;
  private _destroyed = false;

  constructor(device: GPUDevice) {
    this.device = device;
    this.bindGroupLayout = createCloudClipmapGroup1Layout(device);

    this.uniformBuffer = device.createBuffer({
      label: "CloudToroidalClipmap UB (256B)",
      size: CLOUD_CLIPMAP_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.stormBuffer = device.createBuffer({
      label: "CloudStormStamps Storage (4112B)",
      size: CLOUD_STORM_STAMP_BUFFER_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(this.stormBuffer, 0, new Uint32Array(4));
    this.stormExtinction = new WebGPUCloudStormExtinction(
      device,
      this.stormBuffer,
    );
    this.stormNvdf = new WebGPUCloudStormNvdf(
      device,
      this.stormExtinction.auxBuffer,
    );
    this.orographicField = new WebGPUCloudOrographicField(device);

    this.sampler = device.createSampler({
      label: "CloudToroidalClipmap Wrap Sampler",
      magFilter: "linear",
      minFilter: "linear",
      addressModeU: "repeat",
      addressModeV: "repeat",
      addressModeW: "clamp-to-edge",
    });

    this._atlasTexture = device.createTexture({
      label: "CloudToroidalClipmap Atlas (128x128x64 rgba8unorm, 8 MB)",
      size: {
        width: CLOUD_CLIPMAP_XY,
        height: CLOUD_CLIPMAP_XY,
        depthOrArrayLayers: CLOUD_CLIPMAP_ATLAS_Z,
      },
      format: "rgba8unorm",
      dimension: "3d",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
    });
    this._atlasSampleView = this._atlasTexture.createView({ dimension: "3d" });
    this._atlasStorageView = this._atlasTexture.createView({ dimension: "3d" });

    this._occAtlasTexture = device.createTexture({
      label:
        "CloudToroidalClipmap Metric SDF Atlas (32x32x16 rgba8unorm, 64 KB)",
      size: {
        width: CLOUD_CLIPMAP_OCC_XY,
        height: CLOUD_CLIPMAP_OCC_XY,
        depthOrArrayLayers: CLOUD_CLIPMAP_OCC_ATLAS_Z,
      },
      format: "rgba8unorm",
      dimension: "3d",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
    });
    this._occAtlasSampleView = this._occAtlasTexture.createView({
      dimension: "3d",
    });
    this._occAtlasStorageView = this._occAtlasTexture.createView({
      dimension: "3d",
    });

    this._occScratchTexture = device.createTexture({
      label:
        "CloudToroidalClipmap Metric SDF Scratch (32x32x16 rgba8unorm, 64 KB)",
      size: {
        width: CLOUD_CLIPMAP_OCC_XY,
        height: CLOUD_CLIPMAP_OCC_XY,
        depthOrArrayLayers: CLOUD_CLIPMAP_OCC_ATLAS_Z,
      },
      format: "rgba8unorm",
      dimension: "3d",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
    });
    this._occScratchSampleView = this._occScratchTexture.createView({
      dimension: "3d",
    });
    this._occScratchStorageView = this._occScratchTexture.createView({
      dimension: "3d",
    });

    this._sdfUniformBuffer = device.createBuffer({
      label: "CloudClipmapSdf Params UB (32B)",
      size: 32,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });

    this._updateBgl = device.createBindGroupLayout({
      label: "CloudClipmapUpdate Compute BGL",
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "uniform" },
        },
        {
          binding: 1,
          visibility: GPUShaderStage.COMPUTE,
          texture: { viewDimension: "2d-array" },
        },
        {
          binding: 2,
          visibility: GPUShaderStage.COMPUTE,
          sampler: { type: "filtering" },
        },
        {
          binding: 3,
          visibility: GPUShaderStage.COMPUTE,
          texture: { viewDimension: "3d" },
        },
        {
          binding: 4,
          visibility: GPUShaderStage.COMPUTE,
          sampler: { type: "filtering" },
        },
        {
          binding: 5,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: {
            access: "write-only",
            format: "rgba8unorm",
            viewDimension: "3d",
          },
        },
        {
          binding: 6,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "read-only-storage" },
        },
      ],
    });

    this._sdfBgl = device.createBindGroupLayout({
      label: "CloudClipmapSdf Compute BGL",
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "uniform" },
        },
        {
          binding: 1,
          visibility: GPUShaderStage.COMPUTE,
          texture: { viewDimension: "3d" },
        },
        {
          binding: 2,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: {
            access: "write-only",
            format: "rgba8unorm",
            viewDimension: "3d",
          },
        },
      ],
    });

    this._sdfInitBindGroup = device.createBindGroup({
      label: "CloudClipmapSdf Init BG (atlas -> scratch)",
      layout: this._sdfBgl,
      entries: [
        { binding: 0, resource: { buffer: this._sdfUniformBuffer } },
        { binding: 1, resource: this._atlasSampleView },
        { binding: 2, resource: this._occScratchStorageView },
      ],
    });
    this._sdfScratchToOccBindGroup = device.createBindGroup({
      label: "CloudClipmapSdf BG (scratch -> occ)",
      layout: this._sdfBgl,
      entries: [
        { binding: 0, resource: { buffer: this._sdfUniformBuffer } },
        { binding: 1, resource: this._occScratchSampleView },
        { binding: 2, resource: this._occAtlasStorageView },
      ],
    });
    this._sdfOccToScratchBindGroup = device.createBindGroup({
      label: "CloudClipmapSdf BG (occ -> scratch)",
      layout: this._sdfBgl,
      entries: [
        { binding: 0, resource: { buffer: this._sdfUniformBuffer } },
        { binding: 1, resource: this._occAtlasSampleView },
        { binding: 2, resource: this._occScratchStorageView },
      ],
    });

    this._rings = [
      this._createRing(0, CLOUD_CLIPMAP_RING0_CELL_M),
      this._createRing(1, CLOUD_CLIPMAP_RING1_CELL_M),
    ];

    this.bindGroup = device.createBindGroup({
      label: "CloudToroidalClipmap @group(1) BG",
      layout: this.bindGroupLayout,
      entries: [
        { binding: 0, resource: { buffer: this.uniformBuffer } },
        { binding: 1, resource: this._atlasSampleView },
        { binding: 2, resource: this._occAtlasSampleView },
        { binding: 3, resource: this.sampler },
        { binding: 4, resource: { buffer: this.stormBuffer } },
        { binding: 5, resource: { buffer: this.stormExtinction.auxBuffer } },
      ],
    });
  }

  get isReady(): boolean {
    return !this._destroyed;
  }

  get ringsInitialized(): boolean {
    return this._rings[0].initialized && this._rings[1].initialized;
  }

  get stormShadowKey(): string {
    return this._stormShadowKey;
  }

  setNvdfReady(ready: boolean): void {
    this._nvdfReady = ready;
  }

  setActiveStormCount(
    count: number,
    maxStormTopM = 0,
    minStormBaseM = 0,
  ): void {
    this._activeStormCount = Math.max(
      0,
      Math.min(CLOUD_MAX_STORM_STAMPS, count | 0),
    );
    this._stormMaxTopM = count > 0 ? Math.max(0, maxStormTopM) : 0;
    this._stormMinBaseM = count > 0 ? Math.max(0, minStormBaseM) : 0;
  }

  private _createRing(index: number, cellSizeM: number): RingState {
    const updateUniformBuffers: [GPUBuffer, GPUBuffer] = [
      this.device.createBuffer({
        label: `CloudClipmapUpdate Ring ${index} UB 0`,
        size: CLOUD_CLIPMAP_UPDATE_PARAM_BYTES,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      }),
      this.device.createBuffer({
        label: `CloudClipmapUpdate Ring ${index} UB 1`,
        size: CLOUD_CLIPMAP_UPDATE_PARAM_BYTES,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      }),
    ];
    const buf = new ArrayBuffer(CLOUD_CLIPMAP_UPDATE_PARAM_BYTES);
    return {
      cellSizeM,
      updateUniformBuffers,
      updateUniformF32: new Float32Array(buf),
      updateUniformI32: new Int32Array(buf),
      updateBindGroups: [null, null],
      updateWeatherView: null,
      updateShapeView: null,
      initialized: false,
      centerGridX: 0,
      centerGridY: 0,
      lastHardKey: "",
      lastDynamicKey: "",
      sweepRow: 0,
      pendingDynamicSweep: false,
      pendingHardRefresh: false,
    };
  }

  private _requestPipelines(): void {
    if (this._pipelinesRequested || this._destroyed) {
      return;
    }
    this._pipelinesRequested = true;
    const module = this.device.createShaderModule({
      label: "CloudClipmapUpdate compute shader",
      code: CloudClipmapUpdateWGSL,
    });
    createComputePipelinePreferAsync(
      this.device,
      {
        label: "CloudClipmapUpdate voxels pipeline",
        layout: this.device.createPipelineLayout({
          label: "CloudClipmapUpdate voxels layout",
          bindGroupLayouts: [this._updateBgl],
        }),
        compute: { module, entryPoint: "updateClipmapVoxels" },
      },
      (pipeline) => {
        if (!this._destroyed) {
          this._updatePipeline = pipeline;
        }
      },
    );
    const sdfModule = this.device.createShaderModule({
      label: "CloudClipmapSdf compute shader",
      code: CloudClipmapSdfWGSL,
    });
    const sdfLayout = this.device.createPipelineLayout({
      label: "CloudClipmapSdf layout",
      bindGroupLayouts: [this._sdfBgl],
    });
    const requestSdfStage = (
      entryPoint: string,
      assign: (p: GPUComputePipeline) => void,
    ): void => {
      createComputePipelinePreferAsync(
        this.device,
        {
          label: `CloudClipmapSdf ${entryPoint}`,
          layout: sdfLayout,
          compute: { module: sdfModule, entryPoint },
        },
        (pipeline) => {
          if (!this._destroyed) {
            assign(pipeline);
          }
        },
      );
    };
    requestSdfStage("initBrickSdf", (p) => {
      this._sdfInitPipeline = p;
    });
    requestSdfStage("sweepSdfX", (p) => {
      this._sdfSweepXPipeline = p;
    });
    requestSdfStage("sweepSdfY", (p) => {
      this._sdfSweepYPipeline = p;
    });
    requestSdfStage("sweepSdfZ", (p) => {
      this._sdfSweepZPipeline = p;
    });
  }

  private _reanchor(camX: number, camY: number, camZ: number): void {
    const basis = computeEnuBasisAtEcef(camX, camY, camZ);
    this._anchorX = basis.surfaceAnchor[0];
    this._anchorY = basis.surfaceAnchor[1];
    this._anchorZ = basis.surfaceAnchor[2];
    this._eastX = basis.east[0];
    this._eastY = basis.east[1];
    this._eastZ = basis.east[2];
    this._northX = basis.north[0];
    this._northY = basis.north[1];
    this._northZ = basis.north[2];
    this._upX = basis.up[0];
    this._upY = basis.up[1];
    this._upZ = basis.up[2];
    this._anchorValid = true;
    for (const ring of this._rings) {
      ring.initialized = false;
      ring.lastHardKey = "";
      ring.lastDynamicKey = "";
      ring.sweepRow = 0;
      ring.pendingDynamicSweep = false;
      ring.pendingHardRefresh = false;
    }
    this._scheduler.reset();
  }

  private _getOrCreateUpdateBindGroup(
    ring: RingState,
    slot: 0 | 1,
    weatherView: GPUTextureView,
    weatherSampler: GPUSampler,
    shapeView: GPUTextureView,
    noiseSampler: GPUSampler,
  ): GPUBindGroup {
    if (
      ring.updateWeatherView !== weatherView ||
      ring.updateShapeView !== shapeView
    ) {
      ring.updateBindGroups[0] = null;
      ring.updateBindGroups[1] = null;
      ring.updateWeatherView = weatherView;
      ring.updateShapeView = shapeView;
    }
    const existing = ring.updateBindGroups[slot];
    if (existing) {
      return existing;
    }
    const created = this.device.createBindGroup({
      label: `CloudClipmapUpdate BG slot ${slot}`,
      layout: this._updateBgl,
      entries: [
        { binding: 0, resource: { buffer: ring.updateUniformBuffers[slot] } },
        { binding: 1, resource: weatherView },
        { binding: 2, resource: weatherSampler },
        { binding: 3, resource: shapeView },
        { binding: 4, resource: noiseSampler },
        { binding: 5, resource: this._atlasStorageView },
        { binding: 6, resource: { buffer: this.orographicField.heightBuffer } },
      ],
    });
    ring.updateBindGroups[slot] = created;
    return created;
  }

  update(
    context: CesiumGraphicsContext,
    encoder: GPUCommandEncoder,
    inputs: CloudClipmapFrameInputs,
  ): void {
    if (this._destroyed) {
      return;
    }
    // Compile clipmap compute pipelines lazily on first active update (after
    // ProceduralClouds render pipeline is ready) so Frame 0 compile never stalls.
    if (!this._pipelinesRequested && inputs.cameraHeightM < 120000.0) {
      this._requestPipelines();
    }

    if (!this._anchorValid) {
      this._reanchor(inputs.cameraX, inputs.cameraY, inputs.cameraZ);
    } else {
      const dx = inputs.cameraX - this._anchorX;
      const dy = inputs.cameraY - this._anchorY;
      const dz = inputs.cameraZ - this._anchorZ;
      const localEast = dx * this._eastX + dy * this._eastY + dz * this._eastZ;
      const localNorth =
        dx * this._northX + dy * this._northY + dz * this._northZ;
      if (Math.hypot(localEast, localNorth) > 220000.0) {
        this._reanchor(inputs.cameraX, inputs.cameraY, inputs.cameraZ);
      }
    }

    const camRelX = inputs.cameraX - this._anchorX;
    const camRelY = inputs.cameraY - this._anchorY;
    const camRelZ = inputs.cameraZ - this._anchorZ;
    const camEast =
      camRelX * this._eastX + camRelY * this._eastY + camRelZ * this._eastZ;
    const camNorth =
      camRelX * this._northX + camRelY * this._northY + camRelZ * this._northZ;

    const sdfReady =
      this._sdfInitPipeline !== null &&
      this._sdfSweepXPipeline !== null &&
      this._sdfSweepYPipeline !== null &&
      this._sdfSweepZPipeline !== null;
    const shouldUpdateRings =
      inputs.cameraHeightM < 120000.0 &&
      this._updatePipeline !== null &&
      sdfReady;

    const oro = this.orographicField.update(
      inputs.globeHeightSource,
      this._anchorX,
      this._anchorY,
      this._anchorZ,
      this._eastX,
      this._eastY,
      this._eastZ,
      this._northX,
      this._northY,
      this._northZ,
      Math.round(camEast / this._rings[0].cellSizeM),
      Math.round(camNorth / this._rings[0].cellSizeM),
      this._rings[0].cellSizeM,
    );
    const hardKey =
      `${Math.round(inputs.coverage * 50)}|${Math.round(inputs.layerBottomM / 100)}|` +
      `${Math.round(inputs.layerTopM / 100)}|${inputs.weatherMapEnabled ? 1 : 0}`;
    const dynamicKey = `${inputs.weatherContentVersion}|${Math.round((inputs.windSpeed * inputs.timeSeconds) / 180)}`;
    const nowMs =
      typeof performance !== "undefined" ? performance.now() : Date.now();

    if (shouldUpdateRings) {
      const halfXY = CLOUD_CLIPMAP_XY >> 1;
      const schedule = this._scheduler.planFrame(this._rings, {
        clipmapXY: CLOUD_CLIPMAP_XY,
        camEast,
        camNorth,
        hardKey,
        dynamicKey,
        nowMs,
        oroHasDirtyRect: oro.hasDirtyRect,
        oroCoarseCompleted: oro.coarseCompleted,
        oroDirtyMinGx: oro.dirtyMinGx,
        oroDirtyMinGy: oro.dirtyMinGy,
        oroDirtyMaxGx: oro.dirtyMaxGx,
        oroDirtyMaxGy: oro.dirtyMaxGy,
        deferRollingStripe: inputs.deferRollingStripe === true,
      });

      for (const plan of schedule.ringPlans) {
        const ri = plan.ringIndex;
        const ring = this._rings[ri];
        const f32 = ring.updateUniformF32;
        const i32 = ring.updateUniformI32;
        f32[0] = this._anchorX;
        f32[1] = this._anchorY;
        f32[2] = this._anchorZ;
        f32[3] = ring.cellSizeM;
        f32[4] = this._eastX;
        f32[5] = this._eastY;
        f32[6] = this._eastZ;
        f32[7] = CLOUD_CLIPMAP_MAX_HEIGHT_M;
        f32[8] = this._northX;
        f32[9] = this._northY;
        f32[10] = this._northZ;
        f32[11] = CLOUD_CLIPMAP_WARP_EXP;
        f32[12] = this._upX;
        f32[13] = this._upY;
        f32[14] = this._upZ;
        f32[15] = inputs.coverage;
        f32[16] = inputs.windSpeed * inputs.timeSeconds;
        f32[17] = inputs.windDirX;
        f32[18] = inputs.windDirY;
        f32[19] = inputs.weatherMapEnabled ? 1.0 : 0.0;
        f32[20] = inputs.weatherStrength;
        f32[21] = inputs.layerBottomM;
        f32[22] = inputs.layerTopM;
        f32[23] = inputs.multiDeck ? 1.0 : 0.0;
        f32[28] = WGS84_EQUATORIAL_RADIUS;
        f32[29] = WGS84_POLAR_RADIUS;
        f32[30] = ri;
        f32[31] = inputs.windSpeed;
        f32[32] = oro.minGx;
        f32[33] = oro.minGy;
        f32[34] = oro.hasTerrain ? 1.0 : 0.0;
        f32[35] = 0.0;

        for (let rectIdx = 0; rectIdx < plan.rects.length; rectIdx++) {
          const rect = plan.rects[rectIdx];
          if (rect.cols <= 0 || rect.rows <= 0) {
            continue;
          }
          const slot = (rectIdx & 1) as 0 | 1;
          i32[24] = rect.gx0;
          i32[25] = rect.gy0;
          i32[26] = rect.cols;
          i32[27] = rect.rows;
          this.device.queue.writeBuffer(
            ring.updateUniformBuffers[slot],
            0,
            f32,
          );
          const updateBg = this._getOrCreateUpdateBindGroup(
            ring,
            slot,
            inputs.weatherView,
            inputs.weatherSampler,
            inputs.shapeView,
            inputs.noiseSampler,
          );
          const pass = encoder.beginComputePass({
            label: `CloudClipmapUpdate Ring ${ri}`,
          });
          pass.setPipeline(this._updatePipeline!);
          pass.setBindGroup(0, updateBg);
          pass.dispatchWorkgroups(
            Math.ceil(rect.cols / 8),
            Math.ceil(rect.rows / 8),
            CLOUD_CLIPMAP_Z,
          );
          pass.end();
        }

        ring.centerGridX = plan.targetGx;
        ring.centerGridY = plan.targetGy;
        if (plan.markInitialized) {
          ring.initialized = true;
        }
        if (plan.advanceHardKey) {
          ring.lastHardKey = hardKey;
        }
        if (plan.advanceDynamicKey) {
          ring.lastDynamicKey = dynamicKey;
        }
      }

      if (schedule.runSdfPass) {
        const r0s = this._rings[0];
        const r1s = this._rings[1];
        this._sdfUniformI32[0] = Math.floor((r0s.centerGridX - halfXY) / 4);
        this._sdfUniformI32[1] = Math.floor((r0s.centerGridY - halfXY) / 4);
        this._sdfUniformI32[2] = Math.floor((r1s.centerGridX - halfXY) / 4);
        this._sdfUniformI32[3] = Math.floor((r1s.centerGridY - halfXY) / 4);
        this._sdfUniformF32[4] = CLOUD_CLIPMAP_RING0_CELL_M * 4.0;
        this._sdfUniformF32[5] = CLOUD_CLIPMAP_RING1_CELL_M * 4.0;
        this._sdfUniformF32[6] = CLOUD_CLIPMAP_MAX_HEIGHT_M;
        this._sdfUniformF32[7] = CLOUD_CLIPMAP_WARP_EXP;
        this.device.queue.writeBuffer(
          this._sdfUniformBuffer,
          0,
          this._sdfUniformI32,
        );
        const sdfPass = encoder.beginComputePass({
          label: "CloudClipmap Metric 3D SDF (4-Pass)",
        });
        sdfPass.setPipeline(this._sdfInitPipeline!);
        sdfPass.setBindGroup(0, this._sdfInitBindGroup);
        sdfPass.dispatchWorkgroups(
          CLOUD_CLIPMAP_OCC_XY / 4,
          CLOUD_CLIPMAP_OCC_XY / 4,
          CLOUD_CLIPMAP_OCC_ATLAS_Z / 4,
        );
        sdfPass.setPipeline(this._sdfSweepXPipeline!);
        sdfPass.setBindGroup(0, this._sdfScratchToOccBindGroup);
        sdfPass.dispatchWorkgroups(
          CLOUD_CLIPMAP_OCC_XY / 8,
          CLOUD_CLIPMAP_OCC_XY / 4,
          CLOUD_CLIPMAP_OCC_ATLAS_Z / 2,
        );
        sdfPass.setPipeline(this._sdfSweepYPipeline!);
        sdfPass.setBindGroup(0, this._sdfOccToScratchBindGroup);
        sdfPass.dispatchWorkgroups(
          CLOUD_CLIPMAP_OCC_XY / 8,
          CLOUD_CLIPMAP_OCC_XY / 4,
          CLOUD_CLIPMAP_OCC_ATLAS_Z / 2,
        );
        sdfPass.setPipeline(this._sdfSweepZPipeline!);
        sdfPass.setBindGroup(0, this._sdfScratchToOccBindGroup);
        sdfPass.dispatchWorkgroups(
          CLOUD_CLIPMAP_OCC_XY / 4,
          CLOUD_CLIPMAP_OCC_XY / 4,
          CLOUD_CLIPMAP_OCC_ATLAS_Z / 4,
        );
        sdfPass.end();
      }
    }

    const u = this.uniformData;
    const r0 = this._rings[0];
    const r1 = this._rings[1];
    u[0] = camRelX;
    u[1] = camRelY;
    u[2] = camRelZ;
    u[3] = r0.cellSizeM;
    u[4] = camRelX;
    u[5] = camRelY;
    u[6] = camRelZ;
    u[7] = r1.cellSizeM;
    u[8] = this._eastX;
    u[9] = this._eastY;
    u[10] = this._eastZ;
    u[11] = CLOUD_CLIPMAP_MAX_HEIGHT_M;
    u[12] = this._northX;
    u[13] = this._northY;
    u[14] = this._northZ;
    u[15] = 1.0 / CLOUD_CLIPMAP_WARP_EXP;
    u[16] = this._upX;
    u[17] = this._upY;
    u[18] = this._upZ;
    const altFade =
      inputs.cameraHeightM >= 90000.0
        ? 0.0
        : inputs.cameraHeightM <= 45000.0
          ? 1.0
          : 1.0 - (inputs.cameraHeightM - 45000.0) / 45000.0;
    u[19] = r0.initialized && r1.initialized ? altFade : 0.0;
    u[20] = r0.centerGridX * r0.cellSizeM;
    u[21] = r0.centerGridY * r0.cellSizeM;
    u[22] = r1.centerGridX * r1.cellSizeM;
    u[23] = r1.centerGridY * r1.cellSizeM;
    u[24] = CLOUD_CLIPMAP_XY * 0.5 * r0.cellSizeM; // 40 km
    u[25] = CLOUD_CLIPMAP_XY * 0.5 * r1.cellSizeM; // 200 km
    u[26] = 160000.0;
    u[27] = 200000.0;
    u[28] = inputs.cirrusCoverage;
    u[29] = inputs.cirrusDensity;
    u[30] = inputs.cirrusBottomM;
    u[31] = inputs.cirrusTopM;
    this._nvdfReady = this.stormNvdf.ensureBaked(
      encoder,
      this._activeStormCount,
    );
    const extPack = this.stormExtinction.update(
      encoder,
      inputs.stormRegistry,
      this._activeStormCount,
      inputs.cameraX,
      inputs.cameraY,
      inputs.cameraZ,
      inputs.sunDirX ?? 0.0,
      inputs.sunDirY ?? 1.0,
      inputs.sunDirZ ?? 0.0,
      inputs.timeSeconds,
      inputs.cameraHeightM,
    );
    this._stormShadowKey = `${inputs.stormRegistry?.version ?? 0}:${this._activeStormCount}`;

    const activeMask =
      (r0.initialized ? 1 : 0) |
      (r1.initialized ? 2 : 0) |
      (this._activeStormCount > 0 ? 4 : 0) |
      (extPack.valid ? 8 : 0) |
      (this._nvdfReady ? 16 : 0);
    u[32] = activeMask;
    u[33] = this._activeStormCount;
    u[34] = inputs.timeSeconds;
    u[35] = this._stormMaxTopM;
    u[36] = this._stormMinBaseM;
    u[37] = extPack.halfXY;
    u[38] = extPack.minAltM;
    u[39] = extPack.maxAltM;
    u[40] = extPack.centerRelX;
    u[41] = extPack.centerRelY;
    u[42] = extPack.centerRelZ;
    u[43] = extPack.valid ? 1.0 : 0.0;
    u[44] = extPack.eastX;
    u[45] = extPack.eastY;
    u[46] = extPack.eastZ;
    u[47] = this._nvdfReady ? 1.0 : 0.0;
    u[48] = extPack.northX;
    u[49] = extPack.northY;
    u[50] = extPack.northZ;
    u[51] = 0.0;
    u[52] = extPack.upX;
    u[53] = extPack.upY;
    u[54] = extPack.upZ;
    u[55] = 0.0;
    // Only expand the vertical march shell for 12.5 km convective cold-front
    // clipmap towers while the 3D clipmap itself is active (< 90 km altitude).
    // In orbit (u[19] == 0), keeping effDeckTop == deckTop preserves all 8
    // orbital march steps inside the active cloud deck.
    u[56] = u[19] > 0.01 ? (inputs.maxConvectiveTopM ?? 0.0) : 0.0;
    u[57] = 0.0;
    u[58] = 0.0;
    u[59] = 0.0;
    u[60] = 0.0;
    u[61] = 0.0;
    u[62] = 0.0;
    u[63] = 0.0;

    const stageCtx = context as CesiumGraphicsContext & {
      stageFrameBufferWrite?: (
        dst: GPUBuffer,
        dstOffset: number,
        data: ArrayBufferLike | ArrayBufferView,
        dataOffset?: number,
        size?: number,
      ) => boolean;
    };
    if (
      typeof stageCtx.stageFrameBufferWrite !== "function" ||
      !stageCtx.stageFrameBufferWrite(
        this.uniformBuffer,
        0,
        u,
        0,
        CLOUD_CLIPMAP_UNIFORM_BYTES,
      )
    ) {
      this.device.queue.writeBuffer(this.uniformBuffer, 0, u);
    }
  }

  /** Read-only N-1 view of live 3D cloud clipmap & storm stamps for ocean reflection probe. */
  getReflectionProbeInputs(): {
    device: GPUDevice;
    atlasView: GPUTextureView;
    stormBuffer: GPUBuffer;
    activeStormCount: number;
    ring0HalfExtentM: number;
    ring1HalfExtentM: number;
    ring0BaseAltM: number;
    ring0TopAltM: number;
    ring0OffsetX: number;
    ring0OffsetY: number;
    ring1OffsetX: number;
    ring1OffsetY: number;
    ready: boolean;
  } | null {
    if (this._destroyed || !this._anchorValid) {
      return null;
    }
    const u = this.uniformData;
    const r0Half = u[24] > 0 ? u[24] : 40000.0;
    const r1Half = u[25] > 0 ? u[25] : 200000.0;
    return {
      device: this.device,
      atlasView: this._atlasSampleView,
      stormBuffer: this.stormBuffer,
      activeStormCount: this._activeStormCount,
      ring0HalfExtentM: r0Half,
      ring1HalfExtentM: r1Half,
      ring0BaseAltM: 2200.0,
      ring0TopAltM: u[11] > 2200.0 ? Math.min(u[11], 12000.0) : 10500.0,
      ring0OffsetX: (u[20] ?? 0.0) / (2.0 * r0Half),
      ring0OffsetY: (u[21] ?? 0.0) / (2.0 * r0Half),
      ring1OffsetX: (u[22] ?? 0.0) / (2.0 * r1Half),
      ring1OffsetY: (u[23] ?? 0.0) / (2.0 * r1Half),
      ready: this._rings[0].initialized && !this._destroyed,
    };
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    for (const ring of this._rings) {
      ring.updateUniformBuffers[0].destroy();
      ring.updateUniformBuffers[1].destroy();
    }
    this._atlasTexture.destroy();
    this._occAtlasTexture.destroy();
    this._occScratchTexture.destroy();
    this._sdfUniformBuffer.destroy();
    this.uniformBuffer.destroy();
    this.stormBuffer.destroy();
    this.stormExtinction.destroy();
    this.stormNvdf.destroy();
    this.orographicField.destroy();
  }
}
