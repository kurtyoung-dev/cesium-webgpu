/**
 * Handles WebGPU rendering of PointPrimitiveCollection.
 * Points are rendered as instanced screen-space quads (6 vertices per point)
 * because WebGPU has no gl_PointSize/gl_PointCoord support.
 *
 * Instance data layout (64 bytes per point, 4 x vec4):
 *   `location(0)` posHighAndSize:   vec4f — encodedPosition.high.xyz, pixelSize
 *   `location(1)` posLowAndOutline: vec4f — encodedPosition.low.xyz, outlineWidth
 *   `location(2)` color:            vec4f — color rgba
 *   `location(3)` outColorAndShow:  vec4f — outlineColor.rgb, show(0/1)
 *
 * Uniforms (256 bytes, aligned):
 *   mvpRelativeToEye:              mat4x4<f32> (64 bytes)  — RTE model-view-projection
 *   viewportSize:                  vec2<f32>   (8 bytes)
 *   splitPos:                      f32         (4 bytes)
 *   pad:                           f32         (4 bytes)
 *   encodedCameraPositionMCHigh:   vec3<f32>   (12 bytes)  — RTE camera high bits
 *   pad1:                          f32         (4 bytes)
 *   encodedCameraPositionMCLow:    vec3<f32>   (12 bytes)  — RTE camera low bits
 *   pad2:                          f32         (4 bytes)
 *
 * @private
 * @module WebGPUPointPrimitiveRenderer
 */
import { Cartesian3, defined, EncodedCartesian3, Matrix4 } from "@cesium/core";
import BlendOption from "../../Scene/BlendOption.js";
import Pass from "../Pass.js";
import WebGPUBuffer from "./WebGPUBuffer.js";
import {
  makeBindGroupLayout,
  uniformBuffer,
  Stage,
} from "./WebGPUBindGroupLayoutHelpers.js";
import WebGPUDrawCommand from "./WebGPUDrawCommand.js";
import WebGPUCollectionCameraUB from "./WebGPUCollectionCameraUB.js";
import { getCollectionShaderSource } from "./WebGPUCollectionShaders.js";
// Preprocess a non-LOG_DEPTH point color source for the OIT accumulation
// variant (`cmd._shaderCode`). The variant is inert unless OIT is enabled.
import { preprocess as preprocessShaderSource } from "./WebGPUShaderPreprocessor.js";
// Build color targets from the scene framebuffer configuration.
import { makeSceneFBTargets } from "./WebGPUSceneFBTargetHelpers.js";
import {
  ShaderDefine,
  ShaderDefineExt2,
  ShaderSourceId,
} from "./WebGPUShaderDefines.js";
import {
  isWebGPULogDepthActive,
  isWebGPUPickLogDepthActive,
  recordLogDepthEncoder,
} from "./WebGPULogDepth.js";
import {
  getSceneNearDepth,
  resolveSceneDepthStencil,
} from "./WebGPUDepthConfig.js";
import SceneMode from "../../Scene/SceneMode.js";
import {
  encodeDisableDepthTestDistance,
  packNearFarScalar,
} from "./WebGPUCollectionPackHelpers.js";
import { descriptorToGPU } from "./WebGPUPipelineDescriptorUtils.js";
// The shared collection base owns the resident-instance manager, pipeline
// format invalidation, the 2D/CV coplanar-depth flag, pick-buffer management,
// and the permanent collection sentinels. Points retain their specialized
// packing, define scan, and descriptors.
import {
  beginCollectionFrame,
  endCollectionFrame,
  invalidatePipelinesOnSceneFormatChange,
  computeNoDepthTest,
  pipelineKeyWithDepthFlag,
  getOrCreateInstanceManager,
  syncInstancesAndConsume,
  validateInstanceSyncResult,
  ensurePickInstanceBuffer,
  writePickInstances,
  makeDeviceShaderModuleCacheAccessor,
} from "./WebGPUCollectionRendererBase.js";

// =========================================================================
// Constants
// =========================================================================

/**
 * Floats per instance: 7 vec4 = 28 floats. The first five slots include
 * `perInstanceFlags`; slot 5 carries `translucencyByDistance` and slot 6
 * carries `scaleByDistance` for the corresponding eye-distance variants.
 * Point primitives have no pixelOffset attribute, so they do not consume
 * the EYE_DISTANCE_PIXEL_OFFSET variant.
 */
const FLOATS_PER_INSTANCE = 28;
/** Bytes per instance: 28 * 4 = 112 bytes */
const BYTES_PER_INSTANCE = FLOATS_PER_INSTANCE * 4;
/** Vertices per quad: 6 (2 triangles, no index buffer needed) */
const VERTICES_PER_QUAD = 6;
/** Uniform buffer size in bytes: 72 floats, 16-byte aligned */
const UNIFORM_BUFFER_SIZE = 288;

// Scratch variables
const scratchModelView = new Matrix4();
const scratchModelViewRTE = new Matrix4();
const scratchMVPRTE = new Matrix4();
const scratchInverseModel = new Matrix4();
const scratchCameraPositionMC = new Cartesian3();
const scratchEncodedCamera = new EncodedCartesian3();
const scratchEncodedPosition = new EncodedCartesian3();
const scratchPrevModelRTE = new Matrix4();
const scratchPrevMVPRTE = new Matrix4();
const scratchPrevCameraPositionMC = new Cartesian3();
const scratchPrevEncodedCamera = new EncodedCartesian3();

// =========================================================================
// Instance Data Building
// =========================================================================

/**
 * Slot-presence predicate shared by the resident-instance manager and the
 * pick builder. Points (unlike billboards) keep hidden primitives IN the
 * packed stream — `_show` is packed into the instance record (slot 15)
 * and the shader collapses hidden quads — so a `show` toggle is a plain
 * property edit (partial write), never a slot shift. Only holes (removed
 * entries pending compaction, `null` per `PointPrimitiveCollection.remove`)
 * have no slot, and removal always arrives with `_createVertexArray`.
 * @private
 */
function isPointInstance(point) {
  return defined(point);
}

/**
 * Packs one point's 28-float instance record at `offset` floats into `out`.
 * The resident-instance manager calls this for a single changed slot so
 * neighboring records do not need to be repacked.
 * @private
 */
function packPointInstance(out, offset, point) {
  const position = point._actualPosition || point._position;

  // RTE: Encode position into high/low 32-bit float pairs
  // This enables sub-meter precision at planetary-scale coordinates
  EncodedCartesian3.fromCartesian(position, scratchEncodedPosition);
  const high = scratchEncodedPosition.high;
  const low = scratchEncodedPosition.low;

  // posHighAndSize: encodedPosition.high.xyz, pixelSize
  out[offset + 0] = high.x;
  out[offset + 1] = high.y;
  out[offset + 2] = high.z;
  out[offset + 3] = point._pixelSize;

  // posLowAndOutline: encodedPosition.low.xyz, outlineWidth
  out[offset + 4] = low.x;
  out[offset + 5] = low.y;
  out[offset + 6] = low.z;
  out[offset + 7] = point._outlineWidth;

  // color: rgba
  const color = point._color;
  out[offset + 8] = color.red;
  out[offset + 9] = color.green;
  out[offset + 10] = color.blue;
  out[offset + 11] = color.alpha;

  // outColorAndShow: outlineColor.rgb, show (suppressed when folded into an EntityCluster)
  const outlineColor = point._outlineColor;
  out[offset + 12] = outlineColor.red;
  out[offset + 13] = outlineColor.green;
  out[offset + 14] = outlineColor.blue;
  out[offset + 15] = point._show && point._clusterShow !== false ? 1.0 : 0.0;

  // Depth-test, split, and distance-display flags.
  //   x: disableDepthTestDistance (raw meters; squared in shader)
  //   y: splitDirection (-1 LEFT / 0 NONE / +1 RIGHT)
  //   z: distanceDisplayCondition.near^2
  //   w: distanceDisplayCondition.far^2
  out[offset + 16] = encodeDisableDepthTestDistance(
    point._disableDepthTestDistance,
  );
  out[offset + 17] = point._splitDirection ?? 0.0;
  const ddc = point._distanceDisplayCondition;
  if (ddc) {
    const ddcNear = typeof ddc.near === "number" ? ddc.near : 0.0;
    const ddcFar =
      typeof ddc.far === "number" ? ddc.far : Number.POSITIVE_INFINITY;
    out[offset + 18] = ddcNear * ddcNear;
    out[offset + 19] = isFinite(ddcFar) ? ddcFar * ddcFar : Number.MAX_VALUE;
  } else {
    out[offset + 18] = 0.0;
    out[offset + 19] = Number.MAX_VALUE;
  }

  // The translucencyByDistance and scaleByDistance scalars are both
  // multiplicative, so their identity value is 1.0. Points have no
  // pixelOffset attribute and therefore need no pixel-offset scalar.
  packNearFarScalar(out, offset + 20, point._translucencyByDistance, 1.0);
  packNearFarScalar(out, offset + 24, point._scaleByDistance, 1.0);
}

/**
 * Builds a Float32Array of per-instance data from the collection's point primitives.
 *
 * Retained for export compatibility (test harnesses); the render path now
 * goes through `WebGPUResidentInstanceBuffer.sync` + `packPointInstance`.
 *
 * @param {PointPrimitiveCollection} collection - The point collection
 * @returns {{ instanceData: Float32Array, visibleCount: number }}
 * @private
 */
function buildInstanceData(collection) {
  const points = collection._pointPrimitives;
  const length = collection._pointPrimitivesLength;

  const instanceData = new Float32Array(length * FLOATS_PER_INSTANCE);
  let visibleCount = 0;

  for (let i = 0; i < length; i++) {
    const point = points[i];
    if (!isPointInstance(point)) {
      continue;
    }
    packPointInstance(instanceData, visibleCount * FLOATS_PER_INSTANCE, point);
    visibleCount++;
  }

  return { instanceData, visibleCount };
}

/**
 * Builds pick-variant instance data with pick colors instead of display colors.
 * Layout matches PointPrimitivePick.wgsl:
 *   `location(0)` posHighAndSize, `location(1)` posLowAndOutline,
 *   `location(2)` pickColorIn, `location(3)` showVec
 * @private
 */
function buildPickInstanceData(collection, context) {
  const points = collection._pointPrimitives;
  const length = collection._pointPrimitivesLength;
  const instanceData = new Float32Array(length * FLOATS_PER_INSTANCE);
  let visibleCount = 0;

  for (let i = 0; i < length; i++) {
    const point = points[i];
    if (!defined(point)) {
      continue;
    }

    const offset = visibleCount * FLOATS_PER_INSTANCE;
    const position = point._actualPosition || point._position;
    EncodedCartesian3.fromCartesian(position, scratchEncodedPosition);
    const high = scratchEncodedPosition.high;
    const low = scratchEncodedPosition.low;

    instanceData[offset + 0] = high.x;
    instanceData[offset + 1] = high.y;
    instanceData[offset + 2] = high.z;
    instanceData[offset + 3] = point._pixelSize;
    instanceData[offset + 4] = low.x;
    instanceData[offset + 5] = low.y;
    instanceData[offset + 6] = low.z;
    instanceData[offset + 7] = point._outlineWidth;

    // Pick color from the primitive's OWN pick-id factory.
    //
    // Register the same wrapper shape as the WebGL path. Registering the bare
    // `point` (`context.createPickId(point, "point")`) would cause a resolved pick
    // to hand user code a PointPrimitive whose `.primitive` / `.collection` /
    // `.id` all read `undefined`, where WebGL hands back
    // `{primitive, collection, id}` (`PointPrimitive.getPickId`,
    // PointPrimitive.js:454-467 — which already passes the same `"point"`
    // kind). Worse, the bare shape aliases the registered target with the
    // primitive itself, so `PointPrimitive`'s `id` setter
    // (PointPrimitive.js:409-412, `this._pickId.object.id = value`) re-enters
    // its OWN accessor and recurses without bound. Route through the shared
    // factory so both backends register one shape and one kind.
    const pc = point.getPickId(context).color;
    instanceData[offset + 8] = pc.red;
    instanceData[offset + 9] = pc.green;
    instanceData[offset + 10] = pc.blue;
    instanceData[offset + 11] = pc.alpha;

    // show flag (matching color path's clusterShow suppression)
    instanceData[offset + 12] =
      point._show && point._clusterShow !== false ? 1.0 : 0.0;
    instanceData[offset + 13] = 0.0;
    instanceData[offset + 14] = 0.0;
    instanceData[offset + 15] = 0.0;

    // Use the color path's depth-test, split, and distance-display flags.
    // Pick visibility must match color visibility so an invisible point is
    // also unpickable.
    instanceData[offset + 16] = encodeDisableDepthTestDistance(
      point._disableDepthTestDistance,
    );
    instanceData[offset + 17] = point._splitDirection ?? 0.0;
    const ddc = point._distanceDisplayCondition;
    if (ddc) {
      const ddcNear = typeof ddc.near === "number" ? ddc.near : 0.0;
      const ddcFar =
        typeof ddc.far === "number" ? ddc.far : Number.POSITIVE_INFINITY;
      instanceData[offset + 18] = ddcNear * ddcNear;
      instanceData[offset + 19] = isFinite(ddcFar)
        ? ddcFar * ddcFar
        : Number.MAX_VALUE;
    } else {
      instanceData[offset + 18] = 0.0;
      instanceData[offset + 19] = Number.MAX_VALUE;
    }
    // Mirror the color path's distance-based translucency and scale.
    packNearFarScalar(
      instanceData,
      offset + 20,
      point._translucencyByDistance,
      1.0,
    );
    packNearFarScalar(instanceData, offset + 24, point._scaleByDistance, 1.0);

    visibleCount++;
  }

  return { instanceData, visibleCount };
}

// =========================================================================
// Pipeline Creation
// =========================================================================

/**
 * Instance vertex buffer layout with instance step mode and a 112-byte
 * stride. The final 32 bytes hold the two NearFarScalar values.
 * @private
 */
const INSTANCE_BUFFER_LAYOUT = {
  arrayStride: BYTES_PER_INSTANCE,
  stepMode: "instance",
  attributes: [
    { shaderLocation: 0, offset: 0, format: "float32x4" }, // posHighAndSize
    { shaderLocation: 1, offset: 16, format: "float32x4" }, // posLowAndOutline
    { shaderLocation: 2, offset: 32, format: "float32x4" }, // color
    { shaderLocation: 3, offset: 48, format: "float32x4" }, // outColorAndShow
    // Depth-test, split, and distance-display flags.
    { shaderLocation: 4, offset: 64, format: "float32x4" },
    // Translucency and scale by distance. These attributes are always
    // declared so one layout serves every shader variant.
    { shaderLocation: 5, offset: 80, format: "float32x4" },
    { shaderLocation: 6, offset: 96, format: "float32x4" },
  ],
};

/**
 * Second vertex-buffer layout for the velocity pipeline. It uses the same
 * per-instance stride
 * as the regular instance buffer (the renderer keeps a one-frame-lagged
 * mirror of the same data); the velocity VS only reads positions via
 * locations 7-8, the next free slots after the current VS's 0-6
 * attribute set.
 * @private
 */
const VELOCITY_PREV_INSTANCE_BUFFER_LAYOUT = {
  arrayStride: BYTES_PER_INSTANCE,
  stepMode: "instance",
  attributes: [
    // prevPosHighAndSize at byte 0 — mirrors location 0.
    { shaderLocation: 7, offset: 0, format: "float32x4" },
    // prevPosLowAndOutline at byte 16 — mirrors location 1.
    { shaderLocation: 8, offset: 16, format: "float32x4" },
  ],
};

/**
 * Creates the render pipeline for point primitive rendering.
 *
 * @param {GPUDevice} device - The WebGPU device
 * @param {string} shaderCode - WGSL shader source
 * @param {GPUTextureFormat} format - Canvas presentation format
 * @param {GPUTextureFormat} depthFormat - Depth texture format
 * @param {boolean} [translucent=false] - Whether to enable alpha blending
 * @returns {{ pipeline: GPURenderPipeline, bindGroupLayout: GPUBindGroupLayout }}
 * @private
 */
function createPointBindGroupLayout(device) {
  return makeBindGroupLayout(device, "PointPrimitive bind group layout", [
    uniformBuffer(0, Stage.VERTEX_FRAGMENT),
  ]);
}

/**
 * Build the cache-friendly descriptor for the color pipeline. The actual
 * `GPURenderPipeline` is materialized by the central pipeline cache so
 * two PointPrimitiveCollections rendering with the same (format, depth
 * format, blend, defines) tuple share one pipeline.
 *
 * The central cache owns pipeline materialization and reuse.
 * @private
 */
const _pointDeviceLayouts = new WeakMap();

function getPointDeviceLayouts(device) {
  let cached = _pointDeviceLayouts.get(device);
  if (!cached) {
    const bindGroupLayout = createPointBindGroupLayout(device);
    const pipelineLayout = device.createPipelineLayout({
      label: "PointPrimitive pipeline layout",
      bindGroupLayouts: [bindGroupLayout],
    });
    cached = { bindGroupLayout, pipelineLayout };
    _pointDeviceLayouts.set(device, cached);
  }
  return cached;
}

function buildPointColorDescriptor(
  device,
  shaderModule,
  format,
  depthFormat,
  translucent,
  bindGroupLayout,
  defines,
  sampleCount,
  noDepthTest,
  definesExt2 = 0,
) {
  const shared = _pointDeviceLayouts.get(device);
  const pipelineLayout =
    shared && shared.bindGroupLayout === bindGroupLayout
      ? shared.pipelineLayout
      : device.createPipelineLayout({
          label: "PointPrimitive pipeline layout",
          bindGroupLayouts: [bindGroupLayout],
        });

  const blendState = translucent
    ? {
        color: {
          srcFactor: "src-alpha",
          dstFactor: "one-minus-src-alpha",
          operation: "add",
        },
        alpha: {
          srcFactor: "one",
          dstFactor: "one-minus-src-alpha",
          operation: "add",
        },
      }
    : undefined;

  return {
    name: `PointPrimitive ${translucent ? "translucent" : "opaque"} [${format}/${depthFormat}/defines=0x${defines.toString(16)}${definesExt2 ? `/ext2=0x${definesExt2.toString(16)}` : ""}/ms=${sampleCount ?? 1}${noDepthTest ? "/noDepth" : ""}]`,
    layout: pipelineLayout,
    vertex: {
      module: shaderModule,
      entryPoint: "vertexMain",
      buffers: [INSTANCE_BUFFER_LAYOUT],
      constants: { OVR_NEAR_DEPTH_NDC: getSceneNearDepth(device) },
    },
    fragment: {
      module: shaderModule,
      entryPoint: "fragmentMain",
      // Build the scene-framebuffer target through the shared helper.
      // `blendState` is caller-provided and its exact reference matters for
      // cache identity, so pass it through unchanged.
      targets: makeSceneFBTargets(format, { blend: blendState }),
    },
    primitive: {
      topology: "triangle-list",
      cullMode: "none",
    },
    depthStencil: resolveSceneDepthStencil(device, {
      format: depthFormat,
      // Disable depth writes and tests in settled 2D/CV so coplanar
      // map-surface points draw on top of the flat
      // map instead of losing the `less-equal` test to z-fighting against it.
      // See WebGPUBillboardRenderer for the full rationale; mirrors the
      // PolylineCollection implementation. 3D and mid-morph are unchanged.
      depthWriteEnabled: noDepthTest ? false : !translucent,
      depthCompare: noDepthTest ? "always" : "less-equal",
    }),
    // Match the scene framebuffer's MSAA sample count; see the billboard renderer.
    multisample: sampleCount > 1 ? { count: sampleCount } : undefined,
  };
}

/**
 * Descriptor for the velocity pipeline variant. It uses the same vertex
 * layout,
 * shader module / pipeline layout as the regular point pipeline;
 * the fragment entry is `fragmentVelocityMain` and the target format
 * is `rg16float` (the scene-FB velocity texture format). Depth is
 * read-only so fragments behind opaque geometry fail the depth test.
 * Mirrors `buildBillboardVelocityDescriptor`.
 * @private
 */
function buildPointVelocityDescriptor(
  device,
  shaderModule,
  depthFormat,
  bindGroupLayout,
  defines,
) {
  const shared = _pointDeviceLayouts.get(device);
  const pipelineLayout =
    shared && shared.bindGroupLayout === bindGroupLayout
      ? shared.pipelineLayout
      : device.createPipelineLayout({
          label: "PointPrimitive velocity pipeline layout",
          bindGroupLayouts: [bindGroupLayout],
        });
  return {
    name: `PointPrimitive velocity [${depthFormat}/defines=0x${defines.toString(16)}]`,
    layout: pipelineLayout,
    vertex: {
      module: shaderModule,
      entryPoint: "vertexVelocityMain",
      buffers: [INSTANCE_BUFFER_LAYOUT, VELOCITY_PREV_INSTANCE_BUFFER_LAYOUT],
      constants: { OVR_NEAR_DEPTH_NDC: getSceneNearDepth(device) },
    },
    fragment: {
      module: shaderModule,
      entryPoint: "fragmentVelocityMain",
      targets: [{ format: "rg16float" }],
    },
    primitive: { topology: "triangle-list", cullMode: "none" },
    depthStencil: resolveSceneDepthStencil(device, {
      format: depthFormat,
      depthWriteEnabled: false,
      depthCompare: "less-equal",
    }),
  };
}

/**
 * Build the cache-friendly descriptor for the pick pipeline.
 *
 * The central cache owns pipeline materialization and reuse.
 * @private
 */
function buildPointPickDescriptor(
  device,
  shaderModule,
  format,
  depthFormat,
  bindGroupLayout,
  defines,
) {
  const shared = _pointDeviceLayouts.get(device);
  const pipelineLayout =
    shared && shared.bindGroupLayout === bindGroupLayout
      ? shared.pipelineLayout
      : device.createPipelineLayout({
          label: "PointPrimitive pick pipeline layout",
          bindGroupLayouts: [bindGroupLayout],
        });
  // Shader-module identity and the defines mask distinguish the LOG_DEPTH
  // variant structurally. Keep the explicit `[ld]` suffix as defense in depth
  // and so cache descriptions and diagnostics distinguish logarithmic from
  // hyperbolic pick pipelines at a glance.
  const ldSuffix = defines & ShaderDefine.LOG_DEPTH ? " [ld]" : "";
  return {
    name: `PointPrimitive pick [${format}/${depthFormat}/defines=0x${defines.toString(16)}${ldSuffix}]`,
    layout: pipelineLayout,
    vertex: {
      module: shaderModule,
      entryPoint: "vertexMain",
      buffers: [INSTANCE_BUFFER_LAYOUT],
      constants: { OVR_NEAR_DEPTH_NDC: getSceneNearDepth(device) },
    },
    fragment: {
      module: shaderModule,
      entryPoint: "fragmentMain",
      targets: [{ format }],
    },
    primitive: { topology: "triangle-list", cullMode: "none" },
    depthStencil: resolveSceneDepthStencil(device, {
      format: depthFormat,
      // Nearer pick producers back-clip farther ones in the shared pick FBO,
      // so log-depth fragment output composes with the other producers while
      // retaining the existing write and compare behavior.
      depthWriteEnabled: true,
      depthCompare: "less-equal",
    }),
  };
}

/**
 * Resolve a single pipeline (color or pick) through the central cache.
 * Returns the existing GPU pipeline if cached, otherwise kicks off async
 * creation via the cache and returns null. Synchronous fallback when no
 * central cache is wired (legacy callers / WebGL).
 *
 * The `entry` is a slot object that gets mutated:
 *   { pipeline: GPURenderPipeline | null, pending: boolean }
 *
 * The central cache owns pipeline materialization and reuse.
 * @private
 */
function tryResolvePointPipeline(device, pipelineCache, descriptor, entry) {
  if (entry.pipeline) {
    return entry.pipeline;
  }
  if (pipelineCache) {
    const sync = pipelineCache.getPipelineSync(descriptor);
    if (sync) {
      entry.pipeline = sync;
      entry.pending = false;
      return sync;
    }
    if (!entry.pending) {
      entry.pending = true;
      pipelineCache
        .getPipeline(descriptor)
        .then((p) => {
          entry.pipeline = p;
          entry.pending = false;
        })
        .catch(() => {
          // Errors already logged by the cache; clear in-flight flag so
          // subsequent frames can retry.
          entry.pending = false;
        });
    }
    return null;
  }
  // Fallback path — direct synchronous creation. Matches pre-migration
  // behavior for WebGL contexts or when the central cache isn't wired.
  entry.pipeline = device.createRenderPipeline(descriptorToGPU(descriptor));
  entry.pending = false;
  return entry.pipeline;
}

// Module-level shader-module cache keyed by GPUDevice. Shared across every
// PointPrimitiveCollection rendered on a given device. The shared collection
// base provides the per-device WeakMap accessor so all collection renderers
// use one deduplication implementation.
const getPointShaderModuleCache = makeDeviceShaderModuleCacheAccessor();

/**
 * Prewarm the color + pick modules for the common define sets. Idempotent
 * per device. See `_initShaderCache` in `WebGPUGlobeSurfaceRenderer.ts`
 * for the "move shader compile off the render path" rationale.
 * @private
 */
function prewarmPointShaders(device, colorSource, pickSource) {
  const cache = getPointShaderModuleCache(device);
  if (cache._pointPrewarmed) {
    return;
  }
  const D = ShaderDefine;
  // Points consume five distance-related defines. Seed the most common
  // combinations to move their shader compilation off the render path.
  const D_DDC_TRANS =
    D.DISTANCE_DISPLAY_CONDITION | D.EYE_DISTANCE_TRANSLUCENCY;
  const D_ALL_DIST =
    D.DISTANCE_DISPLAY_CONDITION |
    D.EYE_DISTANCE_TRANSLUCENCY |
    D.EYE_DISTANCE_SCALING;
  const D_PROD = D.DISABLE_DEPTH_DISTANCE | D.SPLIT_ENABLED | D_ALL_DIST;
  const defineSets = [
    0,
    D.DISABLE_DEPTH_DISTANCE,
    D.SPLIT_ENABLED,
    D.DISTANCE_DISPLAY_CONDITION,
    D.EYE_DISTANCE_TRANSLUCENCY,
    D.EYE_DISTANCE_SCALING,
    D.DISABLE_DEPTH_DISTANCE | D.SPLIT_ENABLED,
    D_DDC_TRANS,
    D_ALL_DIST,
    D_PROD,
  ];
  cache.prewarm(
    ShaderSourceId.POINT_PRIMITIVE_COLOR,
    colorSource,
    defineSets,
    "PointPrimitive color shader",
  );
  cache.prewarm(
    ShaderSourceId.POINT_PRIMITIVE_PICK,
    pickSource,
    defineSets,
    "PointPrimitive pick shader",
  );
  cache._pointPrewarmed = true;
}

/**
 * Per-frame scan for the active defines. Mirrors Billboard/Label.
 * Point consumes 5 of the 6 distance-related defines (no pixelOffset).
 * @private
 */
function computePointDefinesForFrame(collection, frameState) {
  let defines = 0;
  // Enable the renderer-wide LOG_DEPTH
  // bit when the master switch + per-frame flag are on. The bit keys the
  // shader-module cache AND the pipeline maps/names, so the flip rebuilds
  // through the normal keyed-miss path. Inert while the switch defaults
  // FALSE (defines unchanged, byte-identical shaders).
  if (isWebGPULogDepthActive(frameState?.context, frameState)) {
    defines |= ShaderDefine.LOG_DEPTH;
  }
  const frameMin =
    typeof frameState?.minimumDisableDepthTestDistance === "number"
      ? frameState.minimumDisableDepthTestDistance
      : 0.0;
  if (frameMin !== 0.0) {
    defines |= ShaderDefine.DISABLE_DEPTH_DISTANCE;
  }
  const points = collection._pointPrimitives;
  const length = collection._pointPrimitivesLength;
  const all =
    ShaderDefine.DISABLE_DEPTH_DISTANCE |
    ShaderDefine.SPLIT_ENABLED |
    ShaderDefine.DISTANCE_DISPLAY_CONDITION |
    ShaderDefine.EYE_DISTANCE_TRANSLUCENCY |
    ShaderDefine.EYE_DISTANCE_SCALING;
  for (let i = 0; i < length; i++) {
    if ((defines & all) === all) {
      break;
    }
    const p = points[i];
    if (!defined(p)) {
      continue;
    }
    if (
      (defines & ShaderDefine.DISABLE_DEPTH_DISTANCE) === 0 &&
      typeof p._disableDepthTestDistance === "number" &&
      p._disableDepthTestDistance !== 0.0
    ) {
      defines |= ShaderDefine.DISABLE_DEPTH_DISTANCE;
    }
    if (
      (defines & ShaderDefine.SPLIT_ENABLED) === 0 &&
      p._splitDirection !== undefined &&
      p._splitDirection !== 0.0
    ) {
      defines |= ShaderDefine.SPLIT_ENABLED;
    }
    // Enable only the distance variants used by this collection.
    if (
      (defines & ShaderDefine.DISTANCE_DISPLAY_CONDITION) === 0 &&
      defined(p._distanceDisplayCondition)
    ) {
      defines |= ShaderDefine.DISTANCE_DISPLAY_CONDITION;
    }
    if (
      (defines & ShaderDefine.EYE_DISTANCE_TRANSLUCENCY) === 0 &&
      defined(p._translucencyByDistance)
    ) {
      defines |= ShaderDefine.EYE_DISTANCE_TRANSLUCENCY;
    }
    if (
      (defines & ShaderDefine.EYE_DISTANCE_SCALING) === 0 &&
      defined(p._scaleByDistance)
    ) {
      defines |= ShaderDefine.EYE_DISTANCE_SCALING;
    }
  }
  return defines;
}

// =========================================================================
// Uniform Updates
// =========================================================================

/**
 * Packs RTE uniform data into a Float32Array.
 *
 * Layout (72 floats, 288-byte buffer) — matches the CameraUniforms struct in
 * PointPrimitiveColor.wgsl. PointPrimitivePick.wgsl binds the same buffer and
 * declares the same leading fields:
 *   [0-15]  mvpRelativeToEye (mat4x4) — MVP with translation zeroed
 *   [16-17] viewportSize (vec2)
 *   [18]    splitPosition (f32, framebuffer pixels)
 *   [19]    minimumDisableDepthTestDistance (f32, meters)
 *   [20-22] encodedCameraPositionMCHigh (vec3)
 *   [23]    _pad0 (f32)
 *   [24-26] encodedCameraPositionMCLow (vec3)
 *   [27]    _pad1 (f32)
 *   [28-43] previousMvpRelativeToEye (mat4x4)
 *   [44-46] previousEncodedCameraPositionMCHigh (vec3)
 *   [47]    _pad2 (f32)
 *   [48-50] previousEncodedCameraPositionMCLow (vec3)
 *   [51]    _pad3 (f32)
 *   [52-67] previousViewProjection (mat4x4)
 *   [68-71] logDepth (vec4)
 *
 * @param {Float32Array} uniformData - Target array (at least 72 floats)
 * @param {object} frameState - CesiumJS frame state
 * @param {Matrix4} modelMatrix - Collection's model matrix
 * @private
 */
function packUniforms(uniformData, frameState, modelMatrix) {
  const context = frameState.context;
  const uniformState = context.uniformState;
  const canvas = context.canvas;

  // Step 1: Compute modelView = view * model
  // Use uniformState.view instead of camera.viewMatrix for 2D/Columbus View support
  Matrix4.multiply(uniformState.view, modelMatrix, scratchModelView);

  // Step 2: Create modelViewRTE = modelView with translation column zeroed
  // This removes the large translation that causes float32 precision loss
  Matrix4.clone(scratchModelView, scratchModelViewRTE);
  scratchModelViewRTE[12] = 0.0;
  scratchModelViewRTE[13] = 0.0;
  scratchModelViewRTE[14] = 0.0;

  // Step 3: Compute mvpRelativeToEye = projection * modelViewRTE
  // Use uniformState.projection for 2D/Columbus View support
  Matrix4.multiply(uniformState.projection, scratchModelViewRTE, scratchMVPRTE);

  // Write mvpRelativeToEye matrix (16 floats at offset 0)
  Matrix4.pack(scratchMVPRTE, uniformData, 0);

  // Write viewport size (2 floats at offset 16)
  uniformData[16] = canvas.width;
  uniformData[17] = canvas.height;

  // Convert the fractional split cutoff to framebuffer pixels.
  const splitFraction =
    typeof frameState?.splitPosition === "number"
      ? frameState.splitPosition
      : 0.0;
  const drawingBufferWidth = context?.drawingBufferWidth ?? canvas.width ?? 0.0;
  uniformData[18] = splitFraction * drawingBufferWidth;

  // Frame-wide fallback threshold in meters; the shader squares it.
  uniformData[19] =
    typeof frameState?.minimumDisableDepthTestDistance === "number"
      ? frameState.minimumDisableDepthTestDistance
      : 0.0;

  // Step 4: Compute encoded camera position in model coordinates
  // cameraPositionMC = inverseModel * cameraPositionWorld
  Matrix4.inverse(modelMatrix, scratchInverseModel);
  Matrix4.multiplyByPoint(
    scratchInverseModel,
    frameState.camera.positionWC,
    scratchCameraPositionMC,
  );

  // Step 5: Encode camera position MC as high/low float pairs
  EncodedCartesian3.fromCartesian(
    scratchCameraPositionMC,
    scratchEncodedCamera,
  );

  // Write encodedCameraPositionMCHigh (3 floats at offset 20 + 1 pad)
  const camHigh = scratchEncodedCamera.high;
  uniformData[20] = camHigh.x;
  uniformData[21] = camHigh.y;
  uniformData[22] = camHigh.z;
  uniformData[23] = 0.0; // _pad1

  // Write encodedCameraPositionMCLow (3 floats at offset 24 + 1 pad)
  const camLow = scratchEncodedCamera.low;
  uniformData[24] = camLow.x;
  uniformData[25] = camLow.y;
  uniformData[26] = camLow.z;
  uniformData[27] = 0.0; // _pad2

  // Previous-frame twin of `mvpRelativeToEye` at slots 28..43.
  // `previousViewProjectionRelativeToEye` is already the previous projection
  // times the previous view with its translation column zeroed, so composing
  // it with the model matrix (translation zeroed too) is the whole model step.
  const prevVPRTE = uniformState.previousViewProjectionRelativeToEye;
  if (prevVPRTE) {
    Matrix4.clone(modelMatrix, scratchPrevModelRTE);
    scratchPrevModelRTE[12] = 0.0;
    scratchPrevModelRTE[13] = 0.0;
    scratchPrevModelRTE[14] = 0.0;
    Matrix4.multiply(prevVPRTE, scratchPrevModelRTE, scratchPrevMVPRTE);
    Matrix4.pack(scratchPrevMVPRTE, uniformData, 28);
  } else {
    Matrix4.pack(Matrix4.IDENTITY, uniformData, 28);
  }

  // Previous encoded camera split at slots 44..46 and 48..50, in model
  // coordinates like the current one. It has to be the camera of the SAME
  // frame as the matrix above, so it reuses `scratchInverseModel`.
  const prevCameraPositionWC = uniformState.previousCameraPosition;
  if (prevCameraPositionWC) {
    Matrix4.multiplyByPoint(
      scratchInverseModel,
      prevCameraPositionWC,
      scratchPrevCameraPositionMC,
    );
    EncodedCartesian3.fromCartesian(
      scratchPrevCameraPositionMC,
      scratchPrevEncodedCamera,
    );
    uniformData[44] = scratchPrevEncodedCamera.high.x;
    uniformData[45] = scratchPrevEncodedCamera.high.y;
    uniformData[46] = scratchPrevEncodedCamera.high.z;
    uniformData[48] = scratchPrevEncodedCamera.low.x;
    uniformData[49] = scratchPrevEncodedCamera.low.y;
    uniformData[50] = scratchPrevEncodedCamera.low.z;
  } else {
    uniformData[44] = 0.0;
    uniformData[45] = 0.0;
    uniformData[46] = 0.0;
    uniformData[48] = 0.0;
    uniformData[49] = 0.0;
    uniformData[50] = 0.0;
  }
  uniformData[47] = 0.0;
  uniformData[51] = 0.0;

  // previousViewProjection occupies slots 52..67 (16 floats, 64 bytes).
  // `UniformState.update()` caches last frame's viewProjection before
  // overwriting the current frame's state. It is kept ahead of the log-depth
  // tail for the camera-uniform layout rule; the velocity stage reads the
  // relative-to-eye pair above instead.
  const prevVP = uniformState.previousViewProjection;
  if (prevVP) {
    Matrix4.pack(prevVP, uniformData, 52);
  } else {
    Matrix4.pack(Matrix4.IDENTITY, uniformData, 52);
  }

  // Renderer-wide logDepth vec4
  // (near, far, factor, reserved) at floats 68-71 (struct tail). Same encode
  // frustum every producer packs; unconditional — only the LOG_DEPTH shader
  // variant reads it.
  //
  // The log-depth encode frustum must be the full camera frustum, not the per-slice
  // `currentFrustum`. The globe bakes its log-depth uniform ONCE at scene
  // update (full frustum) and replays unchanged across slices; it stashes that
  // exact near/far on `uniformState._logDepthEncodeNearFar`. When this collection
  // REPACKS per slice (2D/CV), reading the live `currentFrustum` would encode log
  // depth against the SLICE's narrow near/far — a different curve than the globe's
  // — so the point's frag_depth no longer compares correctly against the globe and
  // the point loses the depth test (the CV occlusion). Prefer the stashed
  // full-frustum encode so the collection's log depth matches the globe's in every
  // slice; fall back to `currentFrustum` only before the loop populates the stash.
  const ldEncode = uniformState._logDepthEncodeNearFar;
  const ldFrustum = uniformState.currentFrustum;
  let ldNear = ldFrustum ? ldFrustum.x : 0.0;
  let ldFar = ldFrustum ? ldFrustum.y : 0.0;
  // When the stashed full-frustum encode is available, both the near/far AND
  // the factor must come from it (the uniformState factor is per-slice and would
  // mismatch the full-frustum near/far). Recompute the factor from the chosen
  // pair so encode + factor are always self-consistent.
  let ldFactor =
    typeof uniformState.oneOverLog2FarDepthFromNearPlusOne === "number"
      ? uniformState.oneOverLog2FarDepthFromNearPlusOne
      : 0.0;
  if (ldEncode && ldEncode[1] > ldEncode[0]) {
    ldNear = ldEncode[0];
    ldFar = ldEncode[1];
    const ldLog2Far = Math.log2(ldFar - ldNear + 1.0);
    ldFactor = ldLog2Far > 0.0 ? 1.0 / ldLog2Far : 0.0;
  } else if (!(ldFactor > 0.0) && ldFar > ldNear) {
    const ldLog2Far = Math.log2(ldFar - ldNear + 1.0);
    ldFactor = ldLog2Far > 0.0 ? 1.0 / ldLog2Far : 0.0;
  }
  uniformData[68] = ldNear;
  uniformData[69] = ldFar;
  uniformData[70] = ldFactor;
  //>>includeStart('debug', pragmas.debug);
  // Publish the pair baked by this producer. Points use the stashed
  // full-frustum pair rather than the live per-slice pair, so exposing it
  // permits a direct comparison with producers that use the other policy.
  recordLogDepthEncoder(uniformState, "collection", ldNear, ldFar, ldFactor);
  //>>includeEnd('debug');
  // The HDR gamma value occupies float 71 (`camera.logDepth.w`).
  // Carries czm_gamma (uniformState.gamma, default 2.2) when
  // `scene.highDynamicRange` is on (`frameState.useHDR`), else 0. The fragment
  // shader mirrors WebGL PointPrimitiveCollectionFS.glsl's `#ifdef HDR`
  // czm_gammaCorrect sRGB→linear decode when this is > 0.5. Zero on the default
  // SDR path → byte-identical.
  uniformData[71] =
    frameState?.useHDR === true
      ? typeof uniformState?.gamma === "number"
        ? uniformState.gamma
        : 2.2
      : 0.0;
}

// =========================================================================
// Main Render Function
// =========================================================================

/**
 * Creates or updates WebGPU draw commands for a PointPrimitiveCollection.
 * Called from PointPrimitiveCollection.update() when isWebGPU is true.
 *
 * Manages a GPU cache on the collection (_webgpuCache) containing:
 * - pipeline, bindGroupLayout (created once)
 * - instanceBuffer, uniformBuffer, bindGroup (created/updated as needed)
 * - colorCommand (the WebGPUDrawCommand)
 *
 * @param {PointPrimitiveCollection} collection - The point collection
 * @param {object} frameState - CesiumJS frame state
 * @param {object} commandList - Array to push draw commands into
 * @private
 */
function updateWebGPUPointPrimitives(collection, frameState, commandList) {
  // Guard the whole update against re-entry and infinite loops.
  // `beginCollectionFrame` increments a
  // per-collection depth and logs (throttled) if this update is re-entered
  // for the same collection before returning; `endCollectionFrame` in the
  // finally always settles it back to 0.
  if (!defined(collection._webgpuCache)) {
    collection._webgpuCache = {};
  }
  beginCollectionFrame(collection._webgpuCache, "PointPrimitive");
  try {
    _updateWebGPUPointPrimitivesInner(collection, frameState, commandList);
  } finally {
    endCollectionFrame(collection._webgpuCache);
  }
}

function _updateWebGPUPointPrimitivesInner(
  collection,
  frameState,
  commandList,
) {
  const context = frameState.context;
  const device = context.device;
  const length = collection._pointPrimitivesLength;

  if (length === 0) {
    return;
  }

  // Cache initialized by the outer `updateWebGPUPointPrimitives` wrapper.
  const cache = collection._webgpuCache;

  // Points support distance display, translucency by distance, and scale by
  // distance. They have no pixelOffset attribute, so the corresponding
  // eye-distance variant does not apply.

  // Prewarm shader modules (idempotent per device).
  const colorShaderCode = getCollectionShaderSource("pointColor");
  const pickShaderCode = getCollectionShaderSource("pointPick");
  prewarmPointShaders(device, colorShaderCode, pickShaderCode);

  // Shared bind-group layout; pipelines vary per defines + shader module.
  if (!defined(cache.bindGroupLayout)) {
    cache.bindGroupLayout = getPointDeviceLayouts(device).bindGroupLayout;
  }

  // Select the pipeline matching this frame's point state.
  const defines = computePointDefinesForFrame(collection, frameState);
  // `cache.pipelines` maps
  // `defines → { descriptor, pipeline, pending }`. The descriptor is
  // built once per (defines) and passed to the central
  // `WebGPURenderPipelineCache`; the pipeline arrives async on the first
  // request, then synchronously on subsequent frames.
  if (!defined(cache.pipelines)) {
    cache.pipelines = new Map();
    // The velocity pipeline cache uses the same define key as the regular
    // pipeline so a point collection's color and velocity pipelines
    // stay in lockstep.
    cache.velocityPipelines = new Map();
  }
  // Invalidate every cached pipeline when the scene format changes. The
  // shared base owns the format-generation guard.
  invalidatePipelinesOnSceneFormatChange(cache, context, [
    cache.pipelines,
    cache.pickPipelines,
    cache.velocityPipelines,
  ]);
  // Settled 2D/CV draws coplanar points
  // on top of the flat map with the depth test disabled. Fold the flag into
  // the pipeline-cache key as its own dimension (`defines * 2 + flag`)
  // rather than consuming a shader-define bit, so 3D keeps its
  // `less-equal` variant byte-identical. (Shared base helpers.)
  const noDepthTest = computeNoDepthTest(frameState);
  const basePipelineKey = pipelineKeyWithDepthFlag(defines, noDepthTest);
  const resolvePointColorVariant = (isTranslucent, definesExt2) => {
    const key = `${basePipelineKey}|tr=${isTranslucent ? 1 : 0}|ext2=${definesExt2}`;
    let entry = cache.pipelines.get(key);
    if (!defined(entry)) {
      const format = context.scenePipelineFormat || "bgra8unorm";
      const depthFmt = context.depthFormat || "depth24plus-stencil8";
      const moduleCache = getPointShaderModuleCache(device);
      const shaderModule = moduleCache.getOrCreate(
        ShaderSourceId.POINT_PRIMITIVE_COLOR,
        colorShaderCode,
        defines,
        "PointPrimitive color shader",
        0,
        0,
        0,
        definesExt2,
      );
      const sampleCount = context._msaaSamples ?? 1;
      entry = {
        descriptor: buildPointColorDescriptor(
          device,
          shaderModule,
          format,
          depthFmt,
          isTranslucent,
          cache.bindGroupLayout,
          defines,
          sampleCount,
          noDepthTest,
          definesExt2,
        ),
        pipeline: null,
        pending: false,
        oitShaderCode: isTranslucent
          ? preprocessShaderSource(colorShaderCode, defines, 0, 0, definesExt2)
          : undefined,
      };
      cache.pipelines.set(key, entry);
    }
    const resolved = tryResolvePointPipeline(
      device,
      context.webgpuPipelineCache ?? null,
      entry.descriptor,
      entry,
    );
    return { entry, pipeline: resolved };
  };

  const isSplitBlend =
    collection._blendOption === BlendOption.OPAQUE_AND_TRANSLUCENT;
  const primaryTranslucent = isSplitBlend
    ? false
    : collection._blendOption !== BlendOption.OPAQUE;
  const primaryExt2 = isSplitBlend
    ? ShaderDefineExt2.POINT_PRIMITIVE_OPAQUE_PASS
    : 0;
  const { entry: pipelineEntry, pipeline } = resolvePointColorVariant(
    primaryTranslucent,
    primaryExt2,
  );
  let translucentEntry;
  let translucentPipeline = null;
  if (isSplitBlend) {
    const res = resolvePointColorVariant(
      true,
      ShaderDefineExt2.POINT_PRIMITIVE_TRANSLUCENT_PASS,
    );
    translucentEntry = res.entry;
    translucentPipeline = res.pipeline;
  }
  if (!defined(pipeline) || (isSplitBlend && !defined(translucentPipeline))) {
    // Pipeline still materializing. Skip this frame's draw — the next
    // frame picks it up synchronously via `getPipelineSync`.
    return;
  }
  cache.pipeline = pipeline;
  cache.currentDefines = defines;

  // --- Uniform buffer (created once, updated every frame) ---
  if (!defined(cache.uniformBuffer)) {
    cache.uniformBuffer = WebGPUBuffer.createUniformBuffer(
      device,
      UNIFORM_BUFFER_SIZE,
      "PointPrimitive uniforms",
    );
    cache.uniformData = new Float32Array(UNIFORM_BUFFER_SIZE / 4);
  }

  // Update uniforms every frame (camera moves)
  const modelMatrix = collection.modelMatrix || Matrix4.IDENTITY;
  packUniforms(cache.uniformData, frameState, modelMatrix);
  device.queue.writeBuffer(
    cache.uniformBuffer.buffer,
    0,
    cache.uniformData.buffer,
    0,
    UNIFORM_BUFFER_SIZE,
  );

  // --- Bind group (recreated if uniform buffer changes) ---
  if (!defined(cache.bindGroup)) {
    cache.bindGroup = device.createBindGroup({
      label: "PointPrimitive bind group",
      layout: cache.bindGroupLayout,
      entries: [
        { binding: 0, resource: { buffer: cache.uniformBuffer.buffer } },
      ],
    });
  }

  // Resolve the camera uniform buffer per frustum slice. The static
  // `cache.bindGroup` above carries the
  // slice-0 / single-frustum bake (packed just above); the resolver repacks
  // + binds a DISTINCT per-slice buffer at draw time so each depth slice the
  // multi-frustum loop re-executes this command in gets its OWN projection.
  // Group 0 is camera-UB-only for points (no atlas/depth), so no extraEntries.
  if (!defined(cache.cameraUB)) {
    cache.cameraUB = new WebGPUCollectionCameraUB(device, "PointPrimitive");
  }
  cache.cameraUB.bindUniformState(context.uniformState);
  // In SCENE2D, COLUMBUS_VIEW, and MORPHING, repack the camera uniform
  // buffer per slice at
  // DRAW time so `mvpRelativeToEye` is baked against the live slice
  // projection (WebGPU depth range + per-band near/far) instead of the
  // stale WebGL-range update-time snapshot. SCENE3D remains snapshot-only
  // to preserve its existing byte sequence.
  const repackPerSlice = frameState.mode !== SceneMode.SCENE3D;
  cache.cameraResolver = cache.cameraUB.makeResolver({
    bufferSize: UNIFORM_BUFFER_SIZE,
    bindGroupLayout: cache.bindGroupLayout,
    pack: (data) => packUniforms(data, frameState, modelMatrix),
    repackPerSlice: repackPerSlice,
  });

  // --- Instance data — resident-instance partial-write path ---
  // A settled collection uploads nothing; a sparse change repacks
  // + uploads only the changed slots' byte ranges. The manager owns the
  // resident CPU array, the GPU vertex buffer, the _index→slot map, and
  // the slot-aligned velocity prev mirror (TAA motion vectors) — it
  // subsumes the former all-or-nothing `needsRebuild` gate.
  const taaEnabledThisFrame = frameState.taaEnabled === true;
  // Lazily create the resident instance manager through the shared base.
  const instanceManager = getOrCreateInstanceManager(
    cache,
    device,
    "PointPrimitive instances",
  );

  // Structural invalidations the manager can't see from the dirty list
  // alone. `_createVertexArray` covers add/remove/removeAll/mode-change/
  // 2D-CV modelMatrix change (read BEFORE _consumeDirtyState clears it);
  // a defines rotation means a stale colorCommand could reference a
  // pipeline that doesn't match this frame's defines, so rebuild data +
  // command together; MORPHING recomputes every `_actualPosition` per
  // frame without dirtying. Mirrors the billboard wiring (no atlas guid
  // here — points sample no texture).
  const forceFullRebuild =
    collection._createVertexArray === true ||
    cache._instanceDefines !== defines ||
    cache._instanceSceneMode !== frameState.mode ||
    frameState.mode === SceneMode.MORPHING;

  // ORDERING (load-bearing): capture + sync the dirty list FIRST, then
  // consume. `_consumeDirtyState` resets `_pointPrimitivesToUpdateIndex`,
  // so syncing after the consume would always see an empty dirty list and
  // never perform a partial write. The capture→sync→consume ordering is
  // enforced structurally by `syncInstancesAndConsume`: it runs the
  // sync against the captured dirty snapshot, THEN invokes the consume.
  // Without it, `_createVertexArray`/`_dirty` stay set on the WebGPU path:
  // `updateMode` re-projects every position every frame AND a moved point
  // can never re-enqueue (the `if (!_dirty)` guard in
  // `_updatePointPrimitive`) so it renders stale. See
  // PointPrimitiveCollection._consumeDirtyState.
  const syncResult = syncInstancesAndConsume(
    instanceManager,
    {
      items: collection._pointPrimitives,
      length: length,
      dirtyList: collection._pointPrimitivesToUpdate,
      dirtyCount: collection._pointPrimitivesToUpdateIndex,
      packInstance: packPointInstance,
      isVisible: isPointInstance,
      floatsPerInstance: FLOATS_PER_INSTANCE,
      bytesPerInstance: BYTES_PER_INSTANCE,
      forceFullRebuild: forceFullRebuild,
      mirrorPrev: taaEnabledThisFrame,
    },
    () => collection._consumeDirtyState(),
  );
  cache._instanceDefines = defines;
  cache._instanceSceneMode = frameState.mode;

  // Sentinel 2 (null-target guard) — a non-zero visible count with a null
  // buffer is a hard bug; `validateInstanceSyncResult` logs it (permanent)
  // and returns false. Also covers the empty-collection case (visibleCount
  // 0 → false) without a log.
  const visibleCount = syncResult.visibleCount;
  if (!validateInstanceSyncResult(syncResult, "PointPrimitive")) {
    cache.colorCommand = undefined;
    cache.translucentColorCommand = undefined;
    return;
  }
  cache.instanceBuffer = syncResult.buffer;
  cache.visibleCount = visibleCount;

  // Create draw command (instanced: 6 verts per quad, N instances).
  // Recreated every frame (cheap object) so pipeline/defines rotation,
  // blend-option changes, and visible-count changes are always reflected
  // — mirrors the billboard wiring.
  // The command must run after the globe; Pass.ENVIRONMENT would run too
  // early and allow points to paint over the sky. Use the enum member rather
  // than a numeric literal because additions to Pass can change literal
  // meanings. Point primitives use discard-based alpha cutoffs, so OPAQUE is
  // safe when the collection is all opaque.
  //
  // Keep the collapsed command in Pass.OPAQUE for every blend option.
  // Moving it to Pass.TRANSLUCENT introduces back-to-front sorting and
  // "actual near" frustum republication, which changes globe occlusion.
  // The WebGL selection is the parity authority:
  //   PointPrimitiveCollection.js:827 — `opaqueCommand || !opaqueAndTranslucent ? Pass.OPAQUE : Pass.TRANSLUCENT`
  // With OPAQUE_AND_TRANSLUCENT WebGL emits a PAIR (even index opaque, odd
  // translucent); this port collapses that pair to one blended draw in
  // Pass.OPAQUE.
  // Note BlendOption.TRANSLUCENT also resolves to Pass.OPAQUE in WebGL, via
  // the `!opaqueAndTranslucent` clause — so a single bin is the faithful
  // collapse, not a simplification. Blend-mode-dependent choices below key
  // off the BLEND OPTION, never off this bin. Pinned by
  // Tools/visual-regression/collection-pass-routing.spec.mjs.
  // For `BlendOption.OPAQUE_AND_TRANSLUCENT`, emit the WebGL-faithful 2-command
  // pair: an opaque depth-writing Pass.OPAQUE draw (alpha >= 0.995) plus a
  // blended Pass.TRANSLUCENT draw (alpha < 0.995) carrying OIT metadata.
  const pointPass = Pass.OPAQUE;
  cache.colorCommand = new WebGPUDrawCommand({
    pipeline: cache.pipeline,
    bindGroups: [cache.bindGroup],
    bindGroupResolvers: [cache.cameraResolver],
    vertexBuffers: [cache.instanceBuffer],
    vertexCount: VERTICES_PER_QUAD,
    instanceCount: visibleCount,
    pass: pointPass,
    owner: collection,
    boundingVolume: collection._boundingVolume,
    modelMatrix: modelMatrix,
    sortLayer: collection._commandOrdering.sortLayer,
    sortPriority: collection._commandOrdering.sortPriority,
    materialSortId: collection._commandOrdering.materialSortId,
    cull: true,
    renderState:
      isSplitBlend || collection._blendOption === BlendOption.OPAQUE
        ? collection._rsOpaque
        : collection._rsTranslucent,
    // The pipeline's own depth write; the forwarded render state can claim
    // a depth write this pipeline does not do.
    pipelineWritesDepth:
      pipelineEntry.descriptor.depthStencil.depthWriteEnabled,
  });

  if (isSplitBlend && defined(translucentPipeline)) {
    const tc = new WebGPUDrawCommand({
      pipeline: translucentPipeline,
      bindGroups: [cache.bindGroup],
      bindGroupResolvers: [cache.cameraResolver],
      vertexBuffers: [cache.instanceBuffer],
      vertexCount: VERTICES_PER_QUAD,
      instanceCount: visibleCount,
      pass: Pass.TRANSLUCENT,
      owner: collection,
      boundingVolume: collection._boundingVolume,
      modelMatrix: modelMatrix,
      sortLayer: collection._commandOrdering.sortLayer,
      sortPriority: collection._commandOrdering.sortPriority,
      materialSortId: collection._commandOrdering.materialSortId,
      cull: true,
      renderState: collection._rsTranslucent,
    });
    if (defined(translucentEntry?.oitShaderCode)) {
      tc._shaderCode = translucentEntry.oitShaderCode;
      tc._pipelineConfig = {
        label: "OIT PointPrimitive",
        layout: translucentEntry.descriptor.layout,
        vertexBuffers: translucentEntry.descriptor.vertex.buffers,
        vertexEntryPoint: "vertexMain",
        fragmentEntryPoint: "fragmentMain",
        primitive: translucentEntry.descriptor.primitive,
        depthStencil: translucentEntry.descriptor.depthStencil,
        multisample: undefined,
      };
    }
    cache.translucentColorCommand = tc;
  } else {
    cache.translucentColorCommand = undefined;
    if (
      collection._blendOption !== BlendOption.OPAQUE &&
      defined(pipelineEntry.oitShaderCode)
    ) {
      cache.colorCommand._shaderCode = pipelineEntry.oitShaderCode;
      cache.colorCommand._pipelineConfig = {
        label: "OIT PointPrimitive",
        layout: pipelineEntry.descriptor.layout,
        vertexBuffers: pipelineEntry.descriptor.vertex.buffers,
        vertexEntryPoint: "vertexMain",
        fragmentEntryPoint: "fragmentMain",
        primitive: pipelineEntry.descriptor.primitive,
        depthStencil: pipelineEntry.descriptor.depthStencil,
        multisample: undefined,
      };
    }
  }

  // Attach the velocity command. The TAA pass walks the command list for
  // `cmd.velocityCommand` and dispatches it into the rg16float velocity
  // texture. The prev mirror is slot-aligned with the current buffer by
  // the resident-instance manager (partial writes mirror the prev slot
  // too — see WebGPUResidentInstanceBuffer), so the velocity VS reads
  // matching instances at locations 7/8.
  if (taaEnabledThisFrame && defined(syncResult.prevBuffer)) {
    // Resolve the velocity pipeline lazily.
    let velEntry = cache.velocityPipelines.get(cache.currentDefines ?? 0);
    if (!defined(velEntry)) {
      const depthFmt2 = context.depthFormat || "depth24plus-stencil8";
      const moduleCache2 = getPointShaderModuleCache(device);
      const shaderModule2 = moduleCache2.getOrCreate(
        ShaderSourceId.POINT_PRIMITIVE_COLOR,
        colorShaderCode,
        cache.currentDefines ?? 0,
        "PointPrimitive color shader",
      );
      velEntry = {
        descriptor: buildPointVelocityDescriptor(
          device,
          shaderModule2,
          depthFmt2,
          cache.bindGroupLayout,
          cache.currentDefines ?? 0,
        ),
        pipeline: null,
        pending: false,
      };
      cache.velocityPipelines.set(cache.currentDefines ?? 0, velEntry);
    }
    const velocityPipeline = tryResolvePointPipeline(
      device,
      context.webgpuPipelineCache ?? null,
      velEntry.descriptor,
      velEntry,
    );
    if (defined(velocityPipeline)) {
      cache.colorCommand.velocityCommand = new WebGPUDrawCommand({
        pipeline: velocityPipeline,
        bindGroups: [cache.bindGroup],
        bindGroupResolvers: [cache.cameraResolver],
        vertexBuffers: [cache.instanceBuffer, syncResult.prevBuffer],
        vertexCount: VERTICES_PER_QUAD,
        instanceCount: visibleCount,
        pass: pointPass,
        owner: collection,
        boundingVolume: collection._boundingVolume,
        modelMatrix: modelMatrix,
        sortLayer: collection._commandOrdering.sortLayer,
        sortPriority: collection._commandOrdering.sortPriority,
        materialSortId: collection._commandOrdering.materialSortId,
        cull: true,
      });
    } else {
      cache.colorCommand.velocityCommand = undefined;
    }
  } else {
    cache.colorCommand.velocityCommand = undefined;
  }

  // --- Pick pass handling ---
  if (frameState.passes.pick) {
    _pushPickCommand(
      collection,
      context,
      device,
      cache,
      modelMatrix,
      commandList,
      frameState,
    );
  }

  // Push color draw command(s) for render passes
  if (frameState.passes.render) {
    if (defined(cache.colorCommand)) {
      commandList.push(cache.colorCommand);
    }
    if (defined(cache.translucentColorCommand)) {
      commandList.push(cache.translucentColorCommand);
    }
  }
}

/**
 * Builds and pushes a pick draw command. Pick pipeline and instance buffer
 * are cached on _webgpuCache alongside the color pipeline.
 * @private
 */
function _pushPickCommand(
  collection,
  context,
  device,
  cache,
  modelMatrix,
  commandList,
  frameState,
) {
  // The pick pipeline mirrors the color pipeline's visibility defines so
  // the pick region matches what is visible on screen. `cache.pickPipelines`
  // maps
  // `defines → { descriptor, pipeline, pending }` and the actual GPU
  // pipeline is materialized via `context.webgpuPipelineCache`.
  //
  // The pick module's LOG_DEPTH define uses the separate pick-fleet switch
  // (`isWebGPUPickLogDepthActive`), NOT the scene log switch baked into
  // `currentDefines`. Strip the scene LOG_DEPTH bit and re-add it only when the
  // pick fleet is active. With the switch off, the pick shader emits a
  // single-`@location(0)` output and the shared pick FBO stays uniformly
  // hyperbolic. The `defines` bit is
  // carried into the descriptor name (+ `[ld]`) so the pipeline cache rebuilds on
  // a flip. The pick reuses the color camera UB, which already packs the log
  // lanes (floats 68-71).
  const pickLogActive = isWebGPUPickLogDepthActive(context, frameState);
  const pickDefines =
    ((cache.currentDefines ?? 0) & ~ShaderDefine.LOG_DEPTH) |
    (pickLogActive ? ShaderDefine.LOG_DEPTH : 0);
  if (!defined(cache.pickPipelines)) {
    cache.pickPipelines = new Map();
  }
  let pickEntry = cache.pickPipelines.get(pickDefines);
  if (!defined(pickEntry)) {
    const pickShader = getCollectionShaderSource("pointPick");
    // Object-ID readback is byte-exact and single-sample. In HDR the scene
    // attachment is float, while the pick framebuffer intentionally stays
    // rgba8unorm; both sides consume the context's one pick-format contract.
    const format = context.pickPipelineFormat || "rgba8unorm";
    const depthFmt = context.depthFormat || "depth24plus-stencil8";
    const moduleCache = getPointShaderModuleCache(device);
    const pickModule = moduleCache.getOrCreate(
      ShaderSourceId.POINT_PRIMITIVE_PICK,
      pickShader,
      pickDefines,
      "PointPrimitive pick shader",
    );
    if (!defined(cache.pickBindGroupLayout)) {
      cache.pickBindGroupLayout = getPointDeviceLayouts(device).bindGroupLayout;
    }
    pickEntry = {
      descriptor: buildPointPickDescriptor(
        device,
        pickModule,
        format,
        depthFmt,
        cache.pickBindGroupLayout,
        pickDefines,
      ),
      pipeline: null,
      pending: false,
    };
    cache.pickPipelines.set(pickDefines, pickEntry);
    // Pick bind group also needs (re)building on first pick pipeline
    // creation; reuses the shared uniform buffer.
    if (!defined(cache.pickBindGroup)) {
      cache.pickBindGroup = device.createBindGroup({
        layout: cache.pickBindGroupLayout,
        entries: [
          { binding: 0, resource: { buffer: cache.uniformBuffer.buffer } },
        ],
      });
    }
  }
  const pickPipeline = tryResolvePointPipeline(
    device,
    context.webgpuPipelineCache ?? null,
    pickEntry.descriptor,
    pickEntry,
  );
  if (!defined(pickPipeline)) {
    // Pick pipeline still materializing — skip this frame's pick draw.
    return;
  }
  cache.pickPipeline = pickPipeline;

  const pickResult = buildPickInstanceData(collection, context);
  if (pickResult.visibleCount === 0) {
    return;
  }

  // The shared pick buffer grows on demand and carries an overflow sentinel.
  // `writePickInstances`
  // clamps + logs if the payload would overrun the buffer, then returns
  // the safe instance count for the draw.
  const pickSize = pickResult.visibleCount * BYTES_PER_INSTANCE;
  const pickBuffer = ensurePickInstanceBuffer(
    cache,
    device,
    pickSize,
    "PointPrimitive pick instances",
  );
  const safePickCount = writePickInstances(
    device,
    pickBuffer,
    pickResult.instanceData,
    pickResult.visibleCount,
    BYTES_PER_INSTANCE,
    "PointPrimitive",
  );

  cache.pickCommand = new WebGPUDrawCommand({
    pipeline: cache.pickPipeline,
    bindGroups: [cache.pickBindGroup],
    vertexBuffers: [pickBuffer],
    vertexCount: VERTICES_PER_QUAD,
    instanceCount: safePickCount,
    pass: Pass.OPAQUE,
    owner: collection,
    boundingVolume: collection._boundingVolume,
    modelMatrix: modelMatrix,
    sortLayer: collection._commandOrdering.sortLayer,
    sortPriority: collection._commandOrdering.sortPriority,
    materialSortId: collection._commandOrdering.materialSortId,
    cull: true,
    // Pick pass is OPAQUE — use `_rsOpaque` so pick-FBO depth behavior
    // matches the color-opaque path. Falls back to `_rsTranslucent`
    // when the collection is TRANSLUCENT-only.
    renderState: collection._rsOpaque ?? collection._rsTranslucent,
    // Mark this command as exclusive to the pick pass.
    pickOnly: true,
  });

  commandList.push(cache.pickCommand);
}

/**
 * Destroys WebGPU resources cached on a PointPrimitiveCollection.
 * Called from PointPrimitiveCollection.destroy().
 *
 * @param {PointPrimitiveCollection} collection - The point collection
 * @private
 */
function destroyWebGPUPointResources(collection) {
  const cache = collection._webgpuCache;
  if (!defined(cache)) {
    return;
  }

  // The resident-instance manager owns the current instance buffer AND
  // the velocity prev mirror (cache.instanceBuffer is just an alias of
  // manager.buffer for the draw command).
  if (defined(cache.instanceManager)) {
    cache.instanceManager.destroy();
  }
  if (defined(cache.pickInstanceBuffer)) {
    cache.pickInstanceBuffer.destroy();
  }
  if (defined(cache.uniformBuffer)) {
    cache.uniformBuffer.destroy();
  }
  cache.cameraUB?.destroy?.();

  collection._webgpuCache = undefined;
}

// =========================================================================
// Exports
// =========================================================================

export {
  updateWebGPUPointPrimitives,
  destroyWebGPUPointResources,
  buildInstanceData,
  packUniforms,
  FLOATS_PER_INSTANCE,
  BYTES_PER_INSTANCE,
  VERTICES_PER_QUAD,
};

export default {
  updateWebGPUPointPrimitives,
  destroyWebGPUPointResources,
};
