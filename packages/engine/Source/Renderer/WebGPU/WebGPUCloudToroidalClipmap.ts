/// <reference types="@webgpu/types" />
/**
 * 3-Ring MSFS 2024-inspired Toroidal 3D Cloud Clipmap + Storm Stamp GPU owner.
 *
 * Packs both 3D clipmap rings into a single 128x128x128 rgba8unorm 3D atlas
 * (8 MiB, density and detail banks with 32 slices per ring in each bank)
 * and a core-spec 32x32x16 rgba8unorm metric
 * anisotropic 3D SDF brick atlas (64 KB; slices 0..7 = Ring 0, 8..15 = Ring 1).
 *
 * Keeping `@group(1)` to just 2 sampled 3D textures guarantees fragment-stage
 * sampled texture count stays at 13 + 2 = 15 <= 16 (WebGPU core spec floor).
 *
 * @private
 */
import { stageFrameBufferWrite } from "./WebGPUFrameUploadRing.js";
import { CloudReflectionFrame } from "./WebGPUCloudReflectionFrame.js";
import CloudDensityDomainWGSL from "../../Shaders/WebGPU/Environment/CloudDensityDomain.js";
import CloudColumnProfileWGSL from "../../Shaders/WebGPU/Environment/CloudColumnProfile.js";
import { ShaderSourceId } from "./WebGPUShaderDefines.js";
import { WebGPUShaderModuleCache } from "./WebGPUShaderModuleCache.js";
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
  CLOUD_CLIPMAP_SDF_PARAM_BYTES,
  CloudClipmapAdvectionScheduler,
  CloudColumnWind,
  computeCloudSdfWindMaskBits,
  createCloudClipmapRing,
  createCloudClipmapSdfLayout,
  createCloudClipmapUpdateLayout,
  getOrCreateCloudClipmapUpdateBindGroup,
  packCloudSdfParams,
  resetCloudClipmapRing,
  resetCloudClipmapRings,
  type CloudClipmapRingState as RingState,
} from "./WebGPUCloudClipmapAdvection.js";
import {
  WGS84_EQUATORIAL_RADIUS,
  WGS84_POLAR_RADIUS,
} from "./WebGPUCloudCacheTypes.js";

export const CLOUD_CLIPMAP_XY = 128;
export const CLOUD_CLIPMAP_Z = 32;
export const CLOUD_CLIPMAP_ATLAS_Z = CLOUD_CLIPMAP_Z * 4; // two rings in each bank
export const CLOUD_CLIPMAP_OCC_XY = 32;
export const CLOUD_CLIPMAP_OCC_Z = 8;
export const CLOUD_CLIPMAP_OCC_ATLAS_Z = CLOUD_CLIPMAP_OCC_Z * 2; // 16 slices
export const CLOUD_CLIPMAP_RING0_CELL_M = 625.0; // 128 * 625 = 80 km
export const CLOUD_CLIPMAP_RING1_CELL_M = 3125.0; // 128 * 3125 = 400 km
export const CLOUD_CLIPMAP_MAX_HEIGHT_M = 16000.0;
export const CLOUD_CLIPMAP_WARP_EXP = 1.65;
export const CLOUD_CLIPMAP_UNIFORM_FLOATS = 64; // 256 bytes
export const CLOUD_CLIPMAP_UNIFORM_BYTES = CLOUD_CLIPMAP_UNIFORM_FLOATS * 4;
export { CLOUD_CLIPMAP_UPDATE_PARAM_BYTES } from "./WebGPUCloudClipmapAdvection.js";
export const CLOUD_MAX_STORM_STAMPS = 32;
export const CLOUD_STORM_STAMP_FLOATS = 32; // 8 x vec4 = 128 bytes
export const CLOUD_STORM_STAMP_BUFFER_BYTES =
  16 + CLOUD_MAX_STORM_STAMPS * CLOUD_STORM_STAMP_FLOATS * 4; // 4,112 bytes

/** Projected footprint at the cloud deck, in metres per march pixel. @private */
export function cloudColumnLod(pixelWidthM: number): {
  grid: number;
  satellite: number;
} {
  // Retain the fine grid up to a quarter of its 625 m cell. Stop updating
  // before a pixel covers a whole cell. Both limits are independent of zoom.
  const k = Math.min(
    1,
    Math.max(0, (pixelWidthM / CLOUD_CLIPMAP_RING0_CELL_M - 0.25) / 0.6),
  );
  const x = Math.min(1, Math.max(0, (pixelWidthM - 120) / 1130));
  return { grid: 1 - k * k * (3 - 2 * k), satellite: x * x * (3 - 2 * x) };
}

export interface CloudClipmapFrameInputs {
  readonly view?: object | null;
  readonly frameNumber?: number;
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
  readonly cloudPixelWidthM?: number;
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

const clipmapModuleCaches = new WeakMap<GPUDevice, WebGPUShaderModuleCache>();
const getClipmapModuleCache = (device: GPUDevice): WebGPUShaderModuleCache => {
  let c = clipmapModuleCaches.get(device);
  if (!c) {
    c = new WebGPUShaderModuleCache(device);
    clipmapModuleCaches.set(device, c);
  }
  return c;
};
export class WebGPUCloudToroidalClipmap {
  readonly device: GPUDevice;
  readonly bindGroupLayout: GPUBindGroupLayout;
  readonly uniformBuffer: GPUBuffer;
  readonly uniformData = new Float32Array(CLOUD_CLIPMAP_UNIFORM_FLOATS);
  readonly stormBuffer: GPUBuffer;
  readonly stormData = new Float32Array(CLOUD_STORM_STAMP_BUFFER_BYTES / 4);
  readonly stormExtinction: WebGPUCloudStormExtinction;
  readonly stormNvdf: WebGPUCloudStormNvdf;
  readonly orographicField: WebGPUCloudOrographicField;
  readonly sampler: GPUSampler;
  readonly bindGroup: GPUBindGroup;

  private _columnRevision = 0;
  private _reflectionFrame?: CloudReflectionFrame;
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
  private readonly _sdfUniformI32 = new Int32Array(
    CLOUD_CLIPMAP_SDF_PARAM_BYTES / 4,
  );
  private readonly _sdfUniformF32 = new Float32Array(
    this._sdfUniformI32.buffer,
  );
  private _lastSdfWindMaskBits = 0;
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
  private readonly _wind = new CloudColumnWind();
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
      label: "CloudToroidalClipmap Atlas (128x128x128 rgba8unorm, 8 MiB)",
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
      label: "CloudClipmapSdf Params UB (48B)",
      size: CLOUD_CLIPMAP_SDF_PARAM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });

    this._updateBgl = createCloudClipmapUpdateLayout(device);
    this._sdfBgl = createCloudClipmapSdfLayout(device);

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

  /** Match the single-deck shell used by marchDeck, including resolved towers. */
  get expandedTopMeters(): number {
    return Math.max(this.uniformData[56], this.stormTopMeters);
  }

  get stormTopMeters(): number {
    return this.uniformData[33] > 0.5 ? this.uniformData[35] : 0;
  }

  get hasConvectiveExpansion(): boolean {
    return this.uniformData[56] > 0;
  }

  get expandedBaseMeters(): number {
    return this.uniformData[33] > 0.5 ? this.uniformData[36] : Infinity;
  }

  // Invalidate shadows on completed updates, never on individual stripes of a sweep.
  get columnShadowKey(): string {
    const [inner, outer] = this._rings;
    return `${inner.lastHardKey}/${outer.lastHardKey}/${inner.lastDynamicKey}/${outer.lastDynamicKey}`;
  }
  get columnWindLimited(): boolean {
    return this._wind.limited;
  }
  get columnHardShadowKey(): string {
    return `${this._rings[0].lastHardKey}/${this._rings[1].lastHardKey}`;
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
    return createCloudClipmapRing(this.device, index, cellSizeM);
  }

  private _requestPipelines(): void {
    if (this._pipelinesRequested || this._destroyed) {
      return;
    }
    this._pipelinesRequested = true;
    const modCache = getClipmapModuleCache(this.device);
    const module = modCache.getOrCreate(
      ShaderSourceId.PROCEDURAL_CLOUDS,
      `${CloudDensityDomainWGSL}\n${CloudColumnProfileWGSL}\n${CloudClipmapUpdateWGSL}`,
      0,
      "CloudClipmapUpdate compute shader",
      0x43434d55,
    );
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
    const sdfModule = modCache.getOrCreate(
      ShaderSourceId.PROCEDURAL_CLOUDS,
      CloudClipmapSdfWGSL,
      0,
      "CloudClipmapSdf compute shader",
      0x43434d53,
    );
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
    resetCloudClipmapRings(this._rings, true);
    this._lastSdfWindMaskBits = 0;
    this._scheduler.reset();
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
    const footprint = inputs.cloudPixelWidthM ?? inputs.cameraHeightM / 800;
    const lod = cloudColumnLod(footprint);
    if (!this._pipelinesRequested && lod.grid > 0) {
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
      lod.grid > 0 && this._updatePipeline !== null && sdfReady;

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
      `${Math.round(inputs.layerTopM / 100)}|${inputs.weatherMapEnabled ? 1 : 0}|` +
      `${inputs.weatherStrength}|${inputs.windSpeed}|${inputs.windDirX}|${inputs.windDirY}`;
    const nowMs =
      typeof performance !== "undefined" ? performance.now() : Date.now();

    // A provider can finish a coarse scan without a dirty rectangle while the grid is paused.
    if (!shouldUpdateRings && (oro.hasDirtyRect || oro.coarseCompleted)) {
      this._rings[0].pendingHardRefresh = true;
    }
    if (shouldUpdateRings) {
      // Clear and repopulate both rings in the same frame. Ordinary slider
      // changes can be staggered, but a stale outer ring leaves distant towers.
      for (const ring of this._rings) {
        if (
          ring.initialized &&
          ring.updateUniformF32[15] <= 0 !== inputs.coverage <= 0
        ) {
          resetCloudClipmapRing(ring, false);
        }
      }
      this._wind.advance(
        inputs.windSpeed * inputs.timeSeconds,
        this._rings,
        this.uniformData,
        nowMs,
      );
      const dynamicKey = `${inputs.weatherContentVersion}|${this._wind.centerMeters}`;
      const halfXY = CLOUD_CLIPMAP_XY >> 1;
      const schedule = this._scheduler.planFrame(this._rings, {
        clipmapXY: CLOUD_CLIPMAP_XY,
        resumingGrid: this.uniformData[19] === 0,
        camEast,
        camNorth,
        hardKey,
        dynamicKey,
        nowMs,
        oroHasDirtyRect: oro.hasDirtyRect,
        oroCoarseCompleted:
          oro.coarseCompleted ||
          this._rings[0].updateUniformF32[34] > 0 !== oro.hasTerrain,
        oroDirtyMinGx: oro.dirtyMinGx,
        oroDirtyMinGy: oro.dirtyMinGy,
        oroDirtyMaxGx: oro.dirtyMaxGx,
        oroDirtyMaxGy: oro.dirtyMaxGy,
        deferRollingStripe: inputs.deferRollingStripe === true,
      });

      this._columnRevision += Number(
        schedule.ringPlans.some((plan) => plan.rects.length > 0),
      );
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
        f32[16] = this._wind.positions[0];
        f32[17] = inputs.windDirX;
        f32[18] = inputs.windDirY;
        f32[19] = inputs.weatherMapEnabled ? 1.0 : 0.0;
        f32[20] = inputs.weatherStrength;
        f32[21] = inputs.layerBottomM;
        f32[22] = inputs.layerTopM;
        f32[23] = this._wind.positions[1];
        f32[28] = WGS84_EQUATORIAL_RADIUS;
        f32[29] = WGS84_POLAR_RADIUS;
        f32[30] = ri;
        f32[31] = inputs.windSpeed;
        f32[32] = oro.minGx;
        f32[33] = oro.minGy;
        f32[34] = oro.hasTerrain ? 1.0 : 0.0;
        f32[35] = this._wind.positions[2];

        for (let rectIdx = 0; rectIdx < plan.rects.length; rectIdx++) {
          const rect = plan.rects[rectIdx];
          if (rect.cols <= 0 || rect.rows <= 0) {
            continue;
          }
          const slot = rectIdx;
          i32[24] = rect.gx0;
          i32[25] = rect.gy0;
          i32[26] = rect.cols;
          i32[27] = rect.rows;
          this.device.queue.writeBuffer(
            ring.updateUniformBuffers[slot],
            0,
            f32,
          );
          const updateBg = getOrCreateCloudClipmapUpdateBindGroup(
            this.device,
            this._updateBgl,
            this._atlasStorageView,
            this.orographicField.heightBuffer,
            ring,
            slot,
            inputs.weatherView,
            inputs.weatherSampler,
            inputs.shapeView,
            inputs.noiseSampler,
          );
          const updateDesc: GPUComputePassDescriptor = {
            label: `CloudClipmapUpdate Ring ${ri}`,
          };
          const pass = encoder.beginComputePass(
            context?.withComputePassTimestamps?.(updateDesc) ?? updateDesc,
          );
          pass.setPipeline(this._updatePipeline!);
          pass.setBindGroup(0, updateBg);
          pass.dispatchWorkgroups(
            Math.ceil(rect.cols / 8),
            Math.ceil(rect.rows / 8),
            CLOUD_CLIPMAP_Z,
          );
          pass.end();
        }

        this._wind.record(ring, plan.advanceDynamicKey);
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

      const sdfMaskBits = computeCloudSdfWindMaskBits(this.uniformData);
      if (
        schedule.runSdfPass ||
        (this.ringsInitialized &&
          sdfMaskBits !== (this._lastSdfWindMaskBits ?? 0))
      ) {
        this._lastSdfWindMaskBits = packCloudSdfParams(
          this._sdfUniformI32,
          this._sdfUniformF32,
          this._rings[0],
          this._rings[1],
          halfXY,
          CLOUD_CLIPMAP_RING0_CELL_M * 4.0,
          CLOUD_CLIPMAP_RING1_CELL_M * 4.0,
          CLOUD_CLIPMAP_MAX_HEIGHT_M,
          CLOUD_CLIPMAP_WARP_EXP,
          this.uniformData,
        );
        this.device.queue.writeBuffer(
          this._sdfUniformBuffer,
          0,
          this._sdfUniformI32,
        );
        const sdfDesc: GPUComputePassDescriptor = {
          label: "CloudClipmap Metric 3D SDF (4-Pass)",
        };
        const sdfPass = encoder.beginComputePass(
          context?.withComputePassTimestamps?.(sdfDesc) ?? sdfDesc,
        );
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
    u[19] = shouldUpdateRings && this.ringsInitialized ? lod.grid : 0;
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
    u[57] = lod.satellite;
    const extra = Math.max(
      0,
      (inputs.maxConvectiveTopM ?? 0) - inputs.layerTopM,
    );
    u[56] = extra > 0 ? inputs.layerTopM + extra * (1 - u[57]) : 0;
    u[58] = footprint;
    u[59] = 0.0;
    u[63] = 0.0;

    stageFrameBufferWrite(this.device, this.uniformBuffer, 0, u);
    this._reflectionFrame =
      u[19] > 0 && this.ringsInitialized
        ? new CloudReflectionFrame(
            context,
            encoder,
            inputs,
            this._columnRevision,
            this._abandonAtlas,
          )
        : undefined;
  }

  // The scheduler advances during recording, so abandoned commands require a fresh anchor.
  private readonly _abandonAtlas = (frame: CloudReflectionFrame): void => {
    if (this._reflectionFrame === frame) {
      this._anchorValid = false;
      this.invalidateColumns();
    }
  };

  /** Keep the terrain anchor but require a complete density field before reuse. */
  invalidateColumns(): void {
    this._reflectionFrame = undefined;
    resetCloudClipmapRings(this._rings, false);
    this._lastSdfWindMaskBits = 0;
  }

  /** The atlas and its coordinate frame must be consumed together. */
  getReflectionProbeInputs() {
    const frame = this._reflectionFrame;
    if (this._destroyed || !frame) {
      return null;
    }
    return {
      device: this.device,
      atlasView: this._atlasSampleView,
      frame,
      activeStormCount: this._activeStormCount,
      grid: this.uniformData,
      storms: this.stormData,
      ready: true,
    };
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    for (const ring of this._rings) {
      for (const buffer of ring.updateUniformBuffers) {
        buffer.destroy();
      }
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
