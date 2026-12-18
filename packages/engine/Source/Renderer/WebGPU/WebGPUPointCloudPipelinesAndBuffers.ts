import {
  BoundingSphere,
  Cartesian3,
  EncodedCartesian3,
  Matrix4,
} from "@cesium/core";
import { gpuData } from "./webgpuTypeHelpers.js";
import type { WebGPUPointCloudLODProcessorInstance } from "./WebGPUPointCloudLODProcessor.js";
import { ShaderDefineExt2, ShaderSourceId } from "./WebGPUShaderDefines.js";
import { makeSceneFBTargets } from "./WebGPUSceneFBTargetHelpers.js";
import { createQuadVB } from "./WebGPUUnitGeometryCache.js";
import { resolveSceneDepthStencil } from "./WebGPUDepthConfig.js";
import { getAvailableFrameCommandEncoder } from "./WebGPUFrameCommandEncoder.js";
import type {
  WebGPURenderPipelineCache,
  WebGPURenderPipelineDescriptor,
} from "./WebGPURenderPipelineCache.js";
import { unpackPointCloudColor } from "../../Scene/PointCloudAttributeUtils.js";
import { createPointCloudRteHistory } from "./WebGPUPointCloudRteHistory.js";
import { getWebGPUPointCloudSharedLayouts } from "./WebGPUPointCloudSharedLayouts.js";
import {
  POINT_CLOUD_WGSL,
  getPointCloudShaderModuleCache,
  preprocessPointCloudWGSL,
} from "./WebGPUPointCloudShaders.js";

/** Record a point-cloud buffer copy on the frame encoder when available. */
function copyPointCloudBuffer(
  context: CesiumGraphicsContext,
  device: GPUDevice,
  label: string,
  source: GPUBuffer,
  destination: GPUBuffer,
  size: number,
): void {
  const frameEncoder = getAvailableFrameCommandEncoder(context);
  const encoder =
    frameEncoder ?? device.createCommandEncoder({ label: `${label} (orphan)` });
  encoder.copyBufferToBuffer(source, 0, destination, 0, size);
  if (!frameEncoder) {
    device.queue.submit([encoder.finish()]);
  }
}

/**
 * Narrowed view of the CesiumJS `PointCloud` shape that this renderer
 * actually touches. The upstream type uses a generic index signature
 * (`[key: string]: unknown`) which makes arithmetic + property access
 * fail TypeScript's strict checks. Declaring the specific fields here
 * keeps the strict index signature in place for any fields we DON'T
 * reference while letting hot-path code compile without inline casts.
 *
 * Kept local to this file — callers elsewhere in the engine shouldn't
 * need to know about LOD internals.
 */
/**
 * Shape of the parsed-content blob produced by Cesium's point cloud
 * loader (PntsParser / 3D Tiles Point Cloud). Both layouts — raw LAS
 * and 3D Tiles tiles — populate the same fields, so this single shape
 * covers both loader paths. Declared separately so the interleaved
 * accesses in `buildInstanceBuffer` type-check as arrays of the right
 * numeric shape.
 */
interface PointCloudParsedContent {
  positions?:
    | ArrayLike<number>
    | {
        typedArray?: ArrayLike<number>;
        isQuantized?: boolean;
        quantizedVolumeScale?: { x: number; y: number; z: number };
        quantizedVolumeOffset?: { x: number; y: number; z: number };
        quantizedRange?: number;
      };
  colors?:
    | ArrayLike<number>
    | {
        typedArray?: ArrayLike<number>;
        componentDatatype?: number;
        componentCount?: number;
        isRGB565?: boolean;
        constantColor?: {
          red: number;
          green: number;
          blue: number;
          alpha: number;
        };
      };
  rtcCenter?: CesiumCartesian3;
}

interface PointCloudLike {
  _webgpuCache?: CesiumOpaqueObject | PointCloudCache | undefined;
  _parsedContent?: PointCloudParsedContent;
  _pointCloud?: { _parsedContent?: PointCloudParsedContent };
  _pointsLength?: number;
  enableGPULOD?: boolean;
  modelMatrix?: CesiumMatrix4;
  geometricError?: number;
  /** Cull beyond this world distance; undefined uses camera far, while 0 is a Float32-safe disable sentinel. */
  lodFarDistance?: number;
  // WebGL attenuation parity inputs (PointCloud.js).
  attenuation?: boolean;
  geometricErrorScale?: number;
  // True when a constant style pointSize is active — WebGL gives the style
  // priority over attenuation, so the attenuation clamp must be disabled.
  _webgpuStylePointSizeActive?: boolean;
  _webgpuPointSize?: number;
  _isRGB565?: boolean;
  _isTranslucent?: boolean;
  _constantColor?: { red: number; green: number; blue: number; alpha: number };
  _highlightColor?: { red: number; green: number; blue: number; alpha: number };
  _opaquePass?: number;
  _cull?: boolean;
  _webgpuLocalBoundingSphere?: CesiumBoundingSphere;
  _boundingSphere?: CesiumBoundingSphere;
  boundingSphere?: CesiumBoundingSphere;
  // Allow pass-through for anything else the buildInstanceBuffer /
  // frustum extraction paths read — keeps the typed surface minimal
  // while preserving the upstream escape hatch.
  [key: string]: unknown;
}

interface PointCloudPipelineEntry {
  descriptor: WebGPURenderPipelineDescriptor;
  pipeline: GPURenderPipeline | null;
  pending: boolean;
  error?: unknown;
  errorReported?: boolean;
}

interface PointCloudCache {
  /** Exact GPU-resource ownership tuple; invalidated on device recovery. */
  context: CesiumGraphicsContext;
  device: GPUDevice;
  resourceGeneration: number;
  sharedLayouts: ReturnType<typeof getWebGPUPointCloudSharedLayouts>;
  rteHistory: ReturnType<typeof createPointCloudRteHistory>;
  uniformScratch: Float32Array;
  uniformBuffer: GPUBuffer | null;
  pipeline: GPURenderPipeline | null;
  shaderModule: GPUShaderModule | null;
  bindGroup: GPUBindGroup | null;
  quadVertexBuffer: GPUBuffer | null;
  instanceBuffer: GPUBuffer | null;
  instanceAllowsStorage: boolean;
  instanceCount: number;
  command: CesiumAnyDrawCommand | null;
  initialized: boolean;
  translucent: boolean;
  lastRevision: number;

  // Default-path pipeline resolves through `webgpuPipelineCache`; the entry
  // slot holds the descriptor + the in-flight tracking flag. Two PointCloud
  // instances sharing the same canvas format now share a single pipeline.
  pipelineEntry: PointCloudPipelineEntry | null;
  defaultBgl: GPUBindGroupLayout | null;

  // ── GPU LOD path (opt-in when pointCloud.enableGPULOD === true) ──
  //
  // Compiled lazily on first frame the flag is true. The LOD pipeline
  // reads instance data from a storage buffer (same bytes as the VB
  // path above — we back them with the same GPUBuffer but add STORAGE
  // usage) and looks up the actual instance via `visibleIndices[iidx]`.
  // `instanceCountBuffer` is a 16-byte indirect draw arg buffer that
  // the LOD processor's visibleCount is copied into each frame.
  lodPipeline: GPURenderPipeline | null;
  lodProcessor: WebGPUPointCloudLODProcessorInstance | null;
  lodProcessorPromise: Promise<WebGPUPointCloudLODProcessorInstance> | null;
  lodProcessorFailed: boolean;
  lodBindGroupLayout: GPUBindGroupLayout | null;
  lodStorageBindGroup: GPUBindGroup | null;
  lodIndirectBuffer: GPUBuffer | null;
  lodPositionsX: Float32Array | null;
  lodPositionsY: Float32Array | null;
  lodPositionsZ: Float32Array | null;
  /** Reused local-space culling inputs; model motion only rewrites params. */
  lodFrustumPlanes: Float32Array;
  lodCameraPositionLocal: [number, number, number];
  lodModelLinear: Float32Array;
  lodRtcCenter: Cartesian3;
  lodUploadedRevision: number;
  lodCommand: CesiumAnyDrawCommand | null;
  lodActive: boolean;
  defaultEdlSource: PointCloudEDLSource | null;
  lodEdlSource: PointCloudEDLSource | null;

  // Same pattern for the LOD pipeline. Held alongside the LOD pipeline slot so
  // the resolve helper can re-resolve every frame until the pipeline
  // materializes.
  lodPipelineEntry: PointCloudPipelineEntry | null;
  lodDefaultBgl: GPUBindGroupLayout | null;

  // Per-particle prev-position mirror of `instanceBuffer` so the velocity VS
  // reads (current, previous) position pairs from two parallel 40-byte instance
  // streams. Same lifecycle as PointPrimitive's `prevInstanceBuffer`: captured
  // before the GPU instance upload, retained one-frame-lagged. NULL when no
  // animated point cloud has been seen on this device yet (TAA off-path stays
  // cheap).
  prevInstanceBuffer: GPUBuffer | null;
  // CPU-side reference to THIS frame's instance data — the
  // interleaved Float32Array `buildInstanceBuffer` produced. Set on
  // every revision-change rebuild. Per-frame the velocity helper uses
  // this as the source for "what becomes prev next frame" (it does
  // NOT upload from this directly — the GPU `instanceBuffer` already
  // carries it).
  instanceData: Float32Array | null;
  // CPU-side reference to the PREVIOUS frame's instance data. On the
  // first frame this is null; the velocity helper seeds it from
  // `instanceData` so velocity = 0 at startup. After every successful
  // velocity dispatch, the helper assigns `prevInstanceData =
  // instanceData` so next frame's prev tracks the PREVIOUS frame's
  // data (the PointPrimitive velocity pattern). For the typical static
  // 3D-Tiles point cloud both refs point at the same Float32Array so
  // velocity stays zero; for animated content where each frame
  // re-runs `buildInstanceBuffer`, this captures the actual per-frame
  // delta.
  prevInstanceData: Float32Array | null;
  // Lazy velocity pipeline. Builds the first frame TAA is on; cached
  // thereafter. Cleared on format invalidation.
  velocityPipelineEntry: PointCloudPipelineEntry | null;
  velocityCommand: CesiumAnyDrawCommand | null;

  // LOD-path parallel storage buffer mirroring `instanceBuffer` with the
  // PREVIOUS frame's interleaved data. Same 40-byte stride; only positions
  // (floats 0-5) are read by the LOD velocity VS.
  lodPrevInstanceBuffer: GPUBuffer | null;
  // Lazy LOD velocity pipeline. Has its own descriptor (storageBGL
  // includes binding 2 for prev SSBO; the regular LOD pipeline only
  // declares bindings 0-1, so a different BGL is needed). Resolved on
  // the first LOD-active TAA frame.
  lodVelocityPipelineEntry: PointCloudPipelineEntry | null;
  lodVelocityCommand: CesiumAnyDrawCommand | null;
  lodVelocityBindGroup: GPUBindGroup | null;
  lodVelocityStorageBGL: GPUBindGroupLayout | null;

  // Monotonic counter bumped at every site that (re)writes `instanceBuffer`
  // CONTENT (the single rebuild site — the LOD path only uploads positions to
  // the LOD processor's own buffers, never `instanceBuffer`). `pointCount`
  // alone is an insufficient content-change signal (two static clouds could
  // share a count, and a count that returns to a prior value would alias), so a
  // dedicated monotonic counter is used. When the identity-case prev buffer
  // already holds this revision's bytes the per-frame CPU re-upload is skipped.
  instanceDataRevision: number;
  // The `instanceDataRevision` whose bytes currently reside in
  // `prevInstanceBuffer` (default VB path). `undefined` = unknown/stale →
  // re-seed. Reset to undefined on prev-buffer realloc (T-4).
  prevBufferRevision: number | undefined;
  // Same marker for the LOD storage-path prev buffer (`lodPrevInstanceBuffer`),
  // which has its own independent realloc lifecycle.
  lodPrevBufferRevision: number | undefined;
  atomicSplatDispatcher?:
    | import("./WebGPUPointCloudSplatDispatcher.js").WebGPUPointCloudSplatDispatcher
    | null;
  atomicSplatPosHigh?: Float32Array | null;
  atomicSplatPosLow?: Float32Array | null;
  atomicSplatPackedColors?: Uint32Array | null;
  atomicSplatRevision?: number;
  atomicSplatHighlightKey?: string;
  atomicSplatOutput?:
    | import("./WebGPUPointCloudSplatDispatcher.js").PointCloudAtomicSplatOutput
    | null;
  atomicSplatCompositeCommand?: CesiumAnyDrawCommand | null;
  atomicSplatDispatches?: number;
  auxInstanceBuffer?: GPUBuffer | null;
  auxRevisionKey?: string;
  hasAuxAttrs?: boolean;
  // True when the aux buffer's normal lanes hold the cloud's own normals;
  // a style alone zero-fills them.
  hasNormals?: boolean;
  styleTranslucent?: boolean;
  shaderCode?: string | null;
  pickColorBuffer?: GPUBuffer | null;
  pickColorRevision?: string;
  pickPipeline?: GPURenderPipeline | null;
  pickPipelinePending?: boolean;
  pickCommand?: CesiumAnyDrawCommand | null;
  ownedPickId?: {
    color?: { red: number; green: number; blue: number; alpha: number };
    destroy?: () => void;
  } | null;
}

/**
 * The raw GPU resources tagged onto a point-cloud color command so
 * `WebGPUPointCloudEyeDomeLighting` can re-issue the same instanced point draw
 * into its off-screen (color + packed-depth) framebuffer, through the point
 * draw shader compiled for the eye-dome targets (`PointCloudEDLDepth.wgsl` for
 * a GPU-LOD cloud). All fields alias the live `PointCloudCache` buffers; the
 * EDL renderer never mutates them.
 */
export interface PointCloudEDLSource {
  device?: GPUDevice | null;
  resourceGeneration?: number;
  uniformBuffer: GPUBuffer | null;
  quadVertexBuffer: GPUBuffer | null;
  instanceBuffer: GPUBuffer | null;
  instanceCount: number;
  /**
   * The per-point normal and style buffer the normal color draw binds in
   * slot 2, or null when the cloud has neither normals nor a style.
   */
  auxInstanceBuffer?: GPUBuffer | null;
  /** Active atmosphere/effects resources used by the normal color draw. */
  effectsBindGroup?: GPUBindGroup | null;
  effectsBindGroupLayout?: GPUBindGroupLayout | null;
  /** LOD storage indirection; when present EDL replays drawIndirect. */
  lodStorageBindGroup?: GPUBindGroup | null;
  lodStorageBindGroupLayout?: GPUBindGroupLayout | null;
  drawIndirectBuffer?: GPUBuffer | null;
}

const scratchEncoded = { high: new Cartesian3(), low: new Cartesian3() };

/**
 * Build the cache-friendly descriptor for the default-path PointCloud
 * pipeline. The actual `GPURenderPipeline` materializes through
 * `webgpuPipelineCache.getPipeline()` so two PointCloud instances at the
 * same canvas format share one pipeline.
 *
 * @private
 */
function buildPipelineDescriptor(
  device: GPUDevice,
  format: GPUTextureFormat,
  sampleCount: number,
  translucent: boolean,
  sharedLayouts: ReturnType<typeof getWebGPUPointCloudSharedLayouts>,
  hasAuxAttrs = false,
): {
  descriptor: WebGPURenderPipelineDescriptor;
  shaderModule: GPUShaderModule;
  bgl: GPUBindGroupLayout;
  shaderCode: string;
} {
  const moduleCache = getPointCloudShaderModuleCache(device);
  const ext2 = hasAuxAttrs ? ShaderDefineExt2.POINT_CLOUD_HAS_AUX_ATTRS : 0;
  const shaderCode = preprocessPointCloudWGSL(hasAuxAttrs);
  const shaderModule = moduleCache.getOrCreate(
    ShaderSourceId.POINT_CLOUD,
    POINT_CLOUD_WGSL,
    0,
    hasAuxAttrs ? "PointCloud shader (aux)" : "PointCloud shader",
    0,
    0,
    0,
    ext2,
  );
  const bgl = sharedLayouts.uniformBindGroupLayout;
  const vertexBuffers: GPUVertexBufferLayout[] = [
    {
      arrayStride: 8,
      stepMode: "vertex" as GPUVertexStepMode,
      attributes: [
        {
          shaderLocation: 0,
          offset: 0,
          format: "float32x2" as GPUVertexFormat,
        },
      ],
    },
    {
      arrayStride: 40,
      stepMode: "instance" as GPUVertexStepMode,
      attributes: [
        {
          shaderLocation: 1,
          offset: 0,
          format: "float32x3" as GPUVertexFormat,
        },
        {
          shaderLocation: 2,
          offset: 12,
          format: "float32x3" as GPUVertexFormat,
        },
        {
          shaderLocation: 3,
          offset: 24,
          format: "float32x4" as GPUVertexFormat,
        },
      ],
    },
  ];
  if (hasAuxAttrs) {
    vertexBuffers.push({
      arrayStride: 32,
      stepMode: "instance" as GPUVertexStepMode,
      attributes: [
        {
          shaderLocation: 4,
          offset: 0,
          format: "float32x4" as GPUVertexFormat,
        },
        {
          shaderLocation: 5,
          offset: 16,
          format: "float32x4" as GPUVertexFormat,
        },
      ],
    });
  }
  const descriptor: WebGPURenderPipelineDescriptor = {
    name: `PointCloud pipeline [${format}/ms=${sampleCount}/${
      translucent ? "translucent" : "opaque"
    }${hasAuxAttrs ? "/aux" : ""}]`,
    layout: sharedLayouts.defaultPipelineLayout,
    vertex: {
      module: shaderModule,
      entryPoint: "vertexMain",
      buffers: vertexBuffers,
    },
    fragment: {
      module: shaderModule,
      entryPoint: "fragmentMain",
      // Opaque targets must omit blend entirely; WebGPU's fixed-function
      // blend stage is only enabled for source/public alpha content.
      targets: makeSceneFBTargets(
        format,
        translucent ? { translucent: true } : {},
      ),
    },
    primitive: { topology: "triangle-list", cullMode: "none" },
    depthStencil: {
      format: "depth24plus-stencil8",
      // Match PointCloud.js RenderState: translucent points blend and test
      // depth but do not write it; opaque points retain normal depth writes.
      depthWriteEnabled: !translucent,
      // less-equal for planetary-scale precision robustness.
      depthCompare: "less-equal",
    },
    // Match the scene framebuffer's MSAA sample count. Without this the
    // pipeline is single-sample and WebGPU rejects it as attachment-state
    // incompatible with the (MSAA) Scene Framebuffer Render Pass, silently
    // dropping every point-cloud draw.
    multisample: sampleCount > 1 ? { count: sampleCount } : undefined,
  };
  return { descriptor, shaderModule, bgl, shaderCode };
}

/**
 * Velocity pipeline.
 * Same UBO BGL as the color path; vertex layout adds a second
 * 40-byte instance buffer at slot 1 carrying prev-frame positions
 * (locations 4 and 5). Outputs to rg16float matching the TAA
 * dispatcher's velocity texture format.
 * @private
 */
function buildVelocityPipelineDescriptor(
  shaderModule: GPUShaderModule,
  sharedLayouts: ReturnType<typeof getWebGPUPointCloudSharedLayouts>,
): WebGPURenderPipelineDescriptor {
  return {
    name: "PointCloud velocity pipeline",
    layout: sharedLayouts.defaultPipelineLayout,
    vertex: {
      module: shaderModule,
      entryPoint: "vertexVelocityMain",
      buffers: [
        {
          arrayStride: 8,
          stepMode: "vertex" as GPUVertexStepMode,
          attributes: [
            {
              shaderLocation: 0,
              offset: 0,
              format: "float32x2" as GPUVertexFormat,
            },
          ],
        },
        {
          arrayStride: 40,
          stepMode: "instance" as GPUVertexStepMode,
          attributes: [
            {
              shaderLocation: 1,
              offset: 0,
              format: "float32x3" as GPUVertexFormat,
            },
            {
              shaderLocation: 2,
              offset: 12,
              format: "float32x3" as GPUVertexFormat,
            },
            {
              shaderLocation: 3,
              offset: 24,
              format: "float32x4" as GPUVertexFormat,
            },
          ],
        },
        {
          // Prev-position stream. Same 40-byte stride; only positions are read
          // (locations 4-5). Color/size at offset 24 is ignored by
          // `vertexVelocityMain`.
          arrayStride: 40,
          stepMode: "instance" as GPUVertexStepMode,
          attributes: [
            {
              shaderLocation: 4,
              offset: 0,
              format: "float32x3" as GPUVertexFormat,
            },
            {
              shaderLocation: 5,
              offset: 12,
              format: "float32x3" as GPUVertexFormat,
            },
          ],
        },
      ],
    },
    fragment: {
      module: shaderModule,
      entryPoint: "fragmentVelocityMain",
      targets: [{ format: "rg16float" as GPUTextureFormat }],
    },
    primitive: { topology: "triangle-list", cullMode: "none" },
    depthStencil: {
      format: "depth24plus-stencil8",
      depthWriteEnabled: false,
      depthCompare: "less-equal",
    },
  };
}

/**
 * Convert our cache-friendly descriptor back into the WebGPU descriptor
 * shape for the fallback path (no central cache available).
 * @private
 */
function _pcDescriptorToGPU(
  device: GPUDevice,
  d: WebGPURenderPipelineDescriptor,
): GPURenderPipelineDescriptor {
  return {
    label: d.name,
    layout: d.layout ?? "auto",
    vertex: {
      module: d.vertex.module,
      entryPoint: d.vertex.entryPoint,
      buffers: d.vertex.buffers,
      ...(d.vertex.constants ? { constants: d.vertex.constants } : {}),
    },
    fragment: d.fragment
      ? {
          module: d.fragment.module,
          entryPoint: d.fragment.entryPoint,
          targets: d.fragment.targets,
          ...(d.fragment.constants ? { constants: d.fragment.constants } : {}),
        }
      : undefined,
    primitive: d.primitive,
    depthStencil: resolveSceneDepthStencil(device, d.depthStencil),
    multisample: d.multisample,
  };
}

/**
 * Resolve a PointCloud pipeline (default or LOD) through the central
 * pipeline cache. Returns the existing GPU pipeline if cached; otherwise
 * kicks off async creation and returns null.
 *
 * Mirrors `tryResolvePolylinePipeline`.
 * @private
 */
function tryResolvePointCloudPipeline(
  device: GPUDevice,
  pipelineCache: WebGPURenderPipelineCache | null | undefined,
  entry: PointCloudPipelineEntry,
): GPURenderPipeline | null {
  if (entry.pipeline) {
    return entry.pipeline;
  }
  // A terminal async compile failure is surfaced by the owner's next update.
  // Never restart it every frame; device/generation invalidation creates a
  // fresh cache/entry and is the explicit retry boundary.
  if (entry.error) {
    return null;
  }
  if (pipelineCache) {
    const sync = pipelineCache.getPipelineSync(entry.descriptor);
    if (sync) {
      entry.pipeline = sync;
      entry.pending = false;
      return sync;
    }
    if (!entry.pending) {
      entry.pending = true;
      pipelineCache
        .getPipeline(entry.descriptor)
        .then((p) => {
          entry.pipeline = p;
          entry.pending = false;
        })
        .catch((error: unknown) => {
          entry.pending = false;
          entry.error = new Error(
            `WebGPU point-cloud pipeline '${entry.descriptor.name}' failed to compile`,
            { cause: error },
          );
        });
    }
    return null;
  }
  entry.pipeline = device.createRenderPipeline(
    _pcDescriptorToGPU(device, entry.descriptor),
  );
  entry.pending = false;
  return entry.pipeline;
}

function throwUnreportedPointCloudPipelineError(cache: PointCloudCache): void {
  const entries = [
    cache.pipelineEntry,
    cache.lodPipelineEntry,
    cache.velocityPipelineEntry,
    cache.lodVelocityPipelineEntry,
  ];
  for (const entry of entries) {
    if (entry?.error && entry.errorReported !== true) {
      entry.errorReported = true;
      throw entry.error;
    }
  }
}

function buildInstanceBuffer(
  device: GPUDevice,
  pointCloud: PointCloudLike,
  allowStorage: boolean,
): {
  buffer: GPUBuffer;
  count: number;
  // SOA model-local positions for the GPU LOD processor. Only populated
  // when `allowStorage` is true — saves 12 MB/million points otherwise.
  localX: Float32Array | null;
  localY: Float32Array | null;
  localZ: Float32Array | null;
  rtcX: number;
  rtcY: number;
  rtcZ: number;
  // Retained interleaved instance data so the velocity path can mirror it into
  // the prev-instance GPU buffer per frame. Same lifecycle as the GPU buffer
  // (rebuilt on revision change).
  instanceData: Float32Array;
} {
  // Read point positions, colors from pointCloud._drawCommand or _parsedContent
  const parsedContent =
    pointCloud._parsedContent || pointCloud._pointCloud?._parsedContent;
  if (!parsedContent || !parsedContent.positions) {
    return {
      buffer: device.createBuffer({ size: 40, usage: GPUBufferUsage.VERTEX }),
      count: 0,
      localX: null,
      localY: null,
      localZ: null,
      rtcX: 0.0,
      rtcY: 0.0,
      rtcZ: 0.0,
      instanceData: new Float32Array(0),
    };
  }

  // `_parsedContent.positions` / `.colors` are the attribute wrappers produced
  // by `PntsParser.parse` — `{ typedArray, isQuantized, quantized*, ... }` for
  // positions and `{ typedArray, componentDatatype, isRGB565 }` for colors —
  // NOT raw arrays. Unwrap `.typedArray` (with a defensive fall-through for the
  // legacy raw-array shape) so this decode works against the current parser
  // output. Also honour POSITION_QUANTIZED (16-bit dequantize with volume
  // scale/offset) and the RTC center so quantized clouds land in the right
  // place instead of at the ellipsoid origin.
  const posAttr = parsedContent.positions as unknown as {
    typedArray?: ArrayLike<number>;
    length?: number;
    isQuantized?: boolean;
    quantizedVolumeScale?: { x: number; y: number; z: number };
    quantizedVolumeOffset?: { x: number; y: number; z: number };
    quantizedRange?: number;
  };
  const positions: ArrayLike<number> =
    posAttr.typedArray ?? (parsedContent.positions as ArrayLike<number>);
  const colorAttr = parsedContent.colors as unknown as {
    typedArray?: ArrayLike<number>;
    componentDatatype?: number;
    componentCount?: number;
    isRGB565?: boolean;
    constantColor?: {
      red: number;
      green: number;
      blue: number;
      alpha: number;
    };
  } | null;
  const colors: ArrayLike<number> | null | undefined =
    colorAttr?.typedArray ??
    (parsedContent.colors as ArrayLike<number> | null | undefined);
  const colorsAreBytes =
    colors instanceof Uint8Array ||
    colors instanceof Uint8ClampedArray ||
    (colorAttr !== null &&
      colorAttr !== undefined &&
      colorAttr.componentDatatype === 5121); // UNSIGNED_BYTE
  const isRGB565 =
    pointCloud._isRGB565 === true || colorAttr?.isRGB565 === true;
  // PntsParser marks RGBA content translucent even when every alpha happens to
  // be 255. Draco adds an explicit componentCount in the shared decode stage.
  const colorComponentCount =
    colorAttr?.componentCount ?? (pointCloud._isTranslucent === true ? 4 : 3);
  const constantColor = colorAttr?.constantColor ??
    pointCloud._constantColor ?? {
      red: 0.25,
      green: 0.25,
      blue: 0.25,
      alpha: 1,
    };
  const decodedColor = new Float32Array(4);
  // Immutable descriptor shared by every point in this build. Keep it outside
  // the million-point loop so format support does not add allocation churn.
  const colorDecodeOptions = {
    colors,
    componentCount: colorComponentCount,
    colorsAreBytes,
    isRGB565,
    constantColor,
  };

  const pointCount = positions.length / 3;

  // Quantized-position dequantize parameters (POSITION_QUANTIZED). When not
  // quantized these stay inert (scale=1, offset=0, range=1) so the raw f32
  // positions pass through unchanged.
  const isQuantized = posAttr.isQuantized === true;
  const qScale = posAttr.quantizedVolumeScale ?? { x: 1, y: 1, z: 1 };
  const qOffset = posAttr.quantizedVolumeOffset ?? { x: 0, y: 0, z: 0 };
  const qRange =
    posAttr.quantizedRange && posAttr.quantizedRange > 0
      ? posAttr.quantizedRange
      : (1 << 16) - 1;

  // RTC center — quantized/local point positions are relative to this ECEF
  // anchor. Added after dequantize, BEFORE the model-matrix transform.
  const rtc = (parsedContent as unknown as { rtcCenter?: CesiumCartesian3 })
    .rtcCenter;
  const rtcX = rtc?.x ?? 0;
  const rtcY = rtc?.y ?? 0;
  const rtcZ = rtc?.z ?? 0;

  // 40 bytes per instance: posHigh(12) + posLow(12) + color RGBA(16).
  // Point size is per-cloud (not per-point) on this renderer and lives in the
  // dynamic UBO, which leaves the fourth lane available for real alpha.
  const data = new Float32Array(pointCount * 10);

  // Immutable model-local SOA arrays used by the LOD processor. Allocated only
  // when the caller plans to potentially activate GPU LOD — the
  // storage adds 12 bytes/point in CPU memory which isn't free.
  const localX = allowStorage ? new Float32Array(pointCount) : null;
  const localY = allowStorage ? new Float32Array(pointCount) : null;
  const localZ = allowStorage ? new Float32Array(pointCount) : null;

  const srcPosScratch = new Cartesian3();

  for (let i = 0; i < pointCount; i++) {
    let sx = positions[i * 3];
    let sy = positions[i * 3 + 1];
    let sz = positions[i * 3 + 2];
    if (isQuantized) {
      sx = (sx / qRange) * qScale.x + qOffset.x;
      sy = (sy / qRange) * qScale.y + qOffset.y;
      sz = (sz / qRange) * qScale.z + qOffset.z;
    }
    srcPosScratch.x = sx + rtcX;
    srcPosScratch.y = sy + rtcY;
    srcPosScratch.z = sz + rtcZ;

    // RTE invariant: the interleaved draw record stays in model/local space.
    // The shader subtracts a model-space camera and applies the cleaned
    // view*model matrix exactly once. Baking world space here would apply the
    // model again in color and velocity. The LOD SOA follows this same local
    // invariant; its small per-frame params transform the camera/frustum.
    EncodedCartesian3.fromCartesian(srcPosScratch, scratchEncoded);

    if (localX) {
      // Keep the LOD SOA relative to RTC_CENTER. RTC is frequently an
      // Earth-scale ECEF anchor; casting position+RTC to f32 here would erase
      // centimetre-scale detail before the compute shader sees it.
      localX[i] = sx;
      localY![i] = sy;
      localZ![i] = sz;
    }

    const off = i * 10;
    data[off] = scratchEncoded.high.x;
    data[off + 1] = scratchEncoded.high.y;
    data[off + 2] = scratchEncoded.high.z;
    data[off + 3] = scratchEncoded.low.x;
    data[off + 4] = scratchEncoded.low.y;
    data[off + 5] = scratchEncoded.low.z;

    // Decode from the backend-neutral PNTS descriptor into reusable scratch;
    // no per-point allocations and no format branches in the draw hot path.
    unpackPointCloudColor(colorDecodeOptions, i, decodedColor);
    data[off + 6] = decodedColor[0];
    data[off + 7] = decodedColor[1];
    data[off + 8] = decodedColor[2];
    data[off + 9] = decodedColor[3];
  }

  // When GPU LOD might activate, OR in STORAGE usage so the same buffer
  // can back both the VB-instanced default path and the storage-backed
  // LOD path without duplicating 40 bytes/point of GPU memory.
  // COPY_SRC so the velocity prev-buffer identity-seed / count-change
  // seed can copyBufferToBuffer(instanceBuffer -> prevInstanceBuffer) on the
  // GPU (the identical bytes already reside here). Mirrors the splat renderer,
  // which added COPY_SRC for the same reason.
  let usage =
    GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
  if (allowStorage) {
    usage |= GPUBufferUsage.STORAGE;
  }
  const buffer = device.createBuffer({
    size: data.byteLength,
    usage,
  });
  device.queue.writeBuffer(buffer, 0, gpuData(data));
  return {
    buffer,
    count: pointCount,
    localX,
    localY,
    localZ,
    rtcX,
    rtcY,
    rtcZ,
    // Hand the interleaved data back so the velocity path can keep a CPU-side
    // prev mirror across the rebuild boundary.
    instanceData: data,
  };
}

function packUniforms(
  uniformState: CesiumUniformState,
  rteHistory: ReturnType<typeof createPointCloudRteHistory>,
  modelMatrix: Matrix4 | CesiumMatrix4,
  logActive: boolean,
  drawingBufferWidth: number,
  drawingBufferHeight: number,
  attenuationScale: number,
  pointSize: number,
  highlightColor: { red: number; green: number; blue: number; alpha: number },
  data: Float32Array,
  normalShading = false,
): Float32Array {
  // 384-byte layout: current RTE snapshot, draw controls, previous RTE
  // snapshot, current model, log/highlight, previous encoded camera,
  // directional light/normalShading, and mvRelativeToEye.
  const currentRte = rteHistory.current;
  const previousRte = rteHistory.previous;
  Matrix4.pack(currentRte.mvpRelativeToEye, data, 0);
  data[16] = currentRte.encodedCameraHigh.x;
  data[17] = currentRte.encodedCameraHigh.y;
  data[18] = currentRte.encodedCameraHigh.z;
  data[19] = 0;
  data[20] = currentRte.encodedCameraLow.x;
  data[21] = currentRte.encodedCameraLow.y;
  data[22] = currentRte.encodedCameraLow.z;
  data[23] = 0;

  // viewportSize must be the REAL render-target size — `UniformState` has
  // no `_context`, so it cannot be read off the uniform state itself; the
  // caller passes context.drawingBufferWidth/Height.
  data[24] = drawingBufferWidth;
  data[25] = drawingBufferHeight;
  data[26] = pointSize;
  // Per-point attenuation numerator (0 = disabled); the shaders clamp
  // min(attenuation / eyeDepth, bakedMaxSize).
  data[27] = attenuationScale;

  Matrix4.pack(previousRte.mvpRelativeToEye, data, 28);

  // Current model matrix at floats 44..59 is only used to rotate relative
  // vectors/reconstruct the current camera for atmosphere effects.
  Matrix4.pack(modelMatrix as Matrix4, data, 44);

  // Log-depth lanes at floats 60..63.
  // near/far from the current frustum; factor = oneOverLog2FarDepthFromNearPlusOne
  // (derived if UniformState doesn't expose it); w = the per-frame active flag
  // (mirrors isWebGPULogDepthActive). When w==0 the shaders fall back to the
  // rasterizer's hyperbolic z, so this is inert unless the master switch is on.
  const frustum = (
    uniformState as { currentFrustum?: { x: number; y: number } }
  ).currentFrustum;
  const near = frustum?.x ?? 0.0;
  const far = frustum?.y ?? 0.0;
  let factor =
    (uniformState as { oneOverLog2FarDepthFromNearPlusOne?: number })
      .oneOverLog2FarDepthFromNearPlusOne ?? 0.0;
  if (!(factor > 0.0) && far > near) {
    const l = Math.log2(far - near + 1.0);
    factor = l > 0.0 ? 1.0 / l : 0.0;
  }
  data[60] = near;
  data[61] = far;
  data[62] = factor;
  data[63] = logActive ? 1.0 : 0.0;
  data[64] = highlightColor.red;
  data[65] = highlightColor.green;
  data[66] = highlightColor.blue;
  data[67] = highlightColor.alpha;
  data[68] = previousRte.encodedCameraHigh.x;
  data[69] = previousRte.encodedCameraHigh.y;
  data[70] = previousRte.encodedCameraHigh.z;
  data[71] = 0.0;
  data[72] = previousRte.encodedCameraLow.x;
  data[73] = previousRte.encodedCameraLow.y;
  data[74] = previousRte.encodedCameraLow.z;
  data[75] = 0.0;
  const lightDir =
    (
      uniformState as {
        lightDirectionWC?: { x: number; y: number; z: number };
        sunDirectionWC?: { x: number; y: number; z: number };
      }
    ).lightDirectionWC ??
    (uniformState as { sunDirectionWC?: { x: number; y: number; z: number } })
      .sunDirectionWC;
  data[76] = lightDir?.x ?? 0.0;
  data[77] = lightDir?.y ?? 0.0;
  data[78] = lightDir?.z ?? 1.0;
  data[79] = normalShading ? 1.0 : 0.0;
  const mvRte =
    (currentRte as { mvRelativeToEye?: Matrix4 }).mvRelativeToEye ??
    Matrix4.IDENTITY;
  Matrix4.pack(mvRte, data, 80);
  return data;
}

function isPointCloudTranslucent(
  pointCloud: PointCloudLike,
  styleTranslucent = false,
): boolean {
  return (
    pointCloud._isTranslucent === true ||
    styleTranslucent === true ||
    (pointCloud._constantColor?.alpha ?? 1.0) < 1.0 ||
    (pointCloud._highlightColor?.alpha ?? 1.0) < 1.0
  );
}

/** Refresh the command's world-space sphere from backend-neutral local data. */
function updatePointCloudBoundingVolume(
  pointCloud: PointCloudLike,
  modelMatrix: Matrix4 | CesiumMatrix4,
): CesiumBoundingSphere | undefined {
  const local = pointCloud._webgpuLocalBoundingSphere;
  if (!local) {
    return pointCloud.boundingSphere ?? pointCloud._boundingSphere;
  }

  const world = pointCloud._boundingSphere ?? new BoundingSphere();
  BoundingSphere.transform(
    local as BoundingSphere,
    modelMatrix as Matrix4,
    world as BoundingSphere,
  );
  pointCloud._boundingSphere = world;
  return world;
}

export {
  copyPointCloudBuffer,
  createQuadVB,
  buildPipelineDescriptor,
  buildVelocityPipelineDescriptor,
  _pcDescriptorToGPU,
  tryResolvePointCloudPipeline,
  throwUnreportedPointCloudPipelineError,
  buildInstanceBuffer,
  packUniforms,
  isPointCloudTranslucent,
  updatePointCloudBoundingVolume,
};
export type {
  PointCloudParsedContent,
  PointCloudLike,
  PointCloudPipelineEntry,
  PointCloudCache,
};
