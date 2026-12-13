import { defined } from "@cesium/core";
import WebGPUBuffer from "./WebGPUBuffer.js";
import WebGPUDrawCommand, {
  type IndexFormat,
  type WebGPUCommandOwner,
} from "./WebGPUDrawCommand.js";
import type { CesiumRenderStateLike } from "./RenderStateToPipelineVariant.js";
import { uniformBuffer, Stage } from "./WebGPUBindGroupLayoutHelpers.js";
import {
  getCachedPrimitiveBGL,
  getCachedPrimitivePipelineLayout,
  getCachedPrimitiveRenderPipeline,
  getCachedPrimitiveShaderModule,
} from "./WebGPUPrimitivePipelineCache.js";
import { preprocess as preprocessShaderSource } from "./WebGPUShaderPreprocessor.js";
import { ShaderDefine } from "./WebGPUShaderDefines.js";
import { isWebGPUPickLogDepthActive } from "./WebGPULogDepth.js";
import { resolveSceneDepthStencil } from "./WebGPUDepthConfig.js";

// Per-instance colour and pick identity for Primitives built from
// PolylineGeometry (PolylineColorAppearance and PolylineMaterialAppearance).
//
// A Primitive combines its geometry instances into as few geometries as it
// can, so one geometry usually holds every instance of the batch. Each vertex
// carries the `batchId` of the instance it came from, and the instance's colour
// and pick colour are looked up through it, as the WebGL vertex shader does
// with the batch table texture.
//
// The pick draw reuses the colour appearance's screen-space ribbon shader over
// a vertex buffer whose colour slot holds the vertex's pick colour, so the pick
// footprint is the ribbon itself. A material that discards fragments inside the
// ribbon (dash gaps, an arrow's head outline) is still picked there.

/** Floats per vertex of the colour-appearance layout the pick draw uses. */
const PICK_FLOATS_PER_VERTEX = 42;
/** First float of the colour slot in that layout. */
const PICK_COLOR_OFFSET = 20;
/** First float of the projected 2D positions in that layout. */
const PICK_2D_OFFSET = 24;
/** Floats of projected 2D positions (six vec3 attributes). */
const PICK_2D_FLOATS = 18;
/** The shared head (positions, previous and next positions, expandAndWidth). */
const SHARED_HEAD_FLOATS = 20;

const PICK_CAMERA_BYTES = 512;
const PLACEHOLDER_MATERIAL_BYTES = 16;

interface ColorLike {
  red: number;
  green: number;
  blue: number;
  alpha: number;
}

interface BatchedColorValue {
  red?: number;
  green?: number;
  blue?: number;
  alpha?: number;
  x?: number;
  y?: number;
  z?: number;
  w?: number;
}

interface BatchTableLike {
  getBatchedAttribute(
    instanceIndex: number,
    attributeIndex: number,
    result?: unknown,
  ): BatchedColorValue | undefined;
}

interface PolylinePickPrimitiveLike {
  _numberOfInstances?: number;
  _allowPicking?: boolean;
  _pickIds?: Array<{ color?: ColorLike }>;
  _batchTable?: BatchTableLike;
  _batchTableAttributeIndices?: { color?: number };
}

interface ShaderModuleHandle {
  module: GPUShaderModule;
}

interface VertexLayoutLike {
  floatsPerVertex?: number;
  stride?: number;
  layout: GPUVertexBufferLayout;
}

/** The pick resources a polyline command family keeps on its cache. */
export interface PolylinePickCache {
  pickPipeline?: GPURenderPipeline;
  pickShaderModule?: ShaderModuleHandle;
  pickLogDepthEnabled?: boolean;
  pickPipelineFormat?: string;
  pickCameraBindGroupLayout?: GPUBindGroupLayout;
  pickMaterialBindGroupLayout?: GPUBindGroupLayout;
  pickMaterialBuffer?: GPUBuffer;
  pickMaterialBindGroup?: GPUBindGroup;
  pickVertexBuffers?: WebGPUBuffer[];
  pickCameraBuffers?: GPUBuffer[];
  pickCameraBindGroups?: GPUBindGroup[];
  indexBuffers?: Array<GPUBuffer | WebGPUBuffer>;
  indexFormats?: IndexFormat[];
  indexCounts?: number[];
  vertexCounts?: number[];
}

/** A polyline pick command with the markers the pick path reads. */
type PolylinePickCommand = WebGPUDrawCommand & {
  _webgpuCameraBuffer?: GPUBuffer;
  _webgpuShaderType?: string;
  _isPickCommand?: boolean;
  _isPolylineAppearance?: boolean;
  _label?: string;
};

interface PickContextLike {
  pickPipelineFormat?: string;
  _pickLogDepthWriteEnabled?: boolean;
}

interface PickFrameStateLike {
  useLogDepth?: boolean;
}

/**
 * Reads one instance's colour from the batch table as RGBA floats in [0, 1].
 * A Color value is used as is; a packed Cartesian4 holding bytes is divided by
 * 255.
 *
 * @param {BatchTableLike} batchTable The primitive's batch table.
 * @param {number} instanceIndex The instance (batch id).
 * @param {number} colorIndex The batch table attribute index of `color`.
 * @returns {number[]|undefined} The colour, or undefined when it cannot be read.
 * @private
 */
function readBatchTableColor(
  batchTable: BatchTableLike,
  instanceIndex: number,
  colorIndex: number,
): number[] | undefined {
  let value: BatchedColorValue | undefined;
  try {
    value = batchTable.getBatchedAttribute(instanceIndex, colorIndex);
  } catch {
    return undefined;
  }
  if (!defined(value)) {
    return undefined;
  }
  if (defined(value.red)) {
    return [value.red, value.green ?? 0, value.blue ?? 0, value.alpha ?? 1];
  }
  if (defined(value.x)) {
    const r = value.x;
    const g = value.y ?? 0;
    const b = value.z ?? 0;
    const a = value.w ?? 0;
    return r > 1.0 || g > 1.0 || b > 1.0 || a > 1.0
      ? [r / 255.0, g / 255.0, b / 255.0, a / 255.0]
      : [r, g, b, a];
  }
  return undefined;
}

/**
 * Resolves every instance's batch-table colour, indexed by batch id.
 *
 * @param {PolylinePickPrimitiveLike} primitive The primitive.
 * @returns {Array<number[]|undefined>|undefined} One entry per instance, or
 *   undefined when the primitive has no per-instance colour attribute.
 * @private
 */
function resolveInstanceColors(
  primitive: PolylinePickPrimitiveLike,
): Array<number[] | undefined> | undefined {
  const batchTable = primitive._batchTable;
  const colorIndex = primitive._batchTableAttributeIndices?.color;
  if (!defined(batchTable) || !defined(colorIndex)) {
    return undefined;
  }
  const count = primitive._numberOfInstances ?? 0;
  const colors = new Array<number[] | undefined>(count);
  for (let k = 0; k < count; k++) {
    colors[k] = readBatchTableColor(batchTable, k, colorIndex);
  }
  return colors;
}

/**
 * Returns a geometry's per-vertex batch ids when it carries one per vertex.
 *
 * @param {object} attributes The geometry's attributes.
 * @param {number} numVertices The geometry's vertex count.
 * @returns {ArrayLike<number>|undefined} The batch ids.
 * @private
 */
function getVertexBatchIds(
  attributes: { batchId?: { values?: ArrayLike<number> } },
  numVertices: number,
): ArrayLike<number> | undefined {
  const values = attributes.batchId?.values;
  return defined(values) && values.length >= numVertices ? values : undefined;
}

/**
 * Packs the pick vertex buffer for one polyline geometry in the
 * colour-appearance layout. The shared head (positions, previous and next
 * positions, expandAndWidth) and the projected 2D positions are copied from the
 * geometry's colour or material vertex data; the colour slot holds the pick
 * colour of the vertex's instance.
 *
 * @param {Float32Array} source The geometry's colour or material vertex data.
 * @param {number} sourceFloatsPerVertex Floats per vertex of `source`.
 * @param {number} source2DOffset First float of the projected 2D positions in `source`.
 * @param {number} numVertices The vertex count.
 * @param {ArrayLike<number>|undefined} batchIds Per-vertex batch ids.
 * @param {Array<{color?: ColorLike}>} pickIds The primitive's pick ids, by instance.
 * @param {number} geometryIndex The geometry's index, used when it has no batch ids.
 * @returns {Float32Array} The pick vertex data.
 * @private
 */
function packPolylinePickVertices(
  source: Float32Array,
  sourceFloatsPerVertex: number,
  source2DOffset: number,
  numVertices: number,
  batchIds: ArrayLike<number> | undefined,
  pickIds: Array<{ color?: ColorLike }>,
  geometryIndex: number,
): Float32Array {
  const out = new Float32Array(numVertices * PICK_FLOATS_PER_VERTEX);
  const fallback = pickIds[Math.min(geometryIndex, pickIds.length - 1)]?.color;
  for (let v = 0; v < numVertices; v++) {
    const src = v * sourceFloatsPerVertex;
    const dst = v * PICK_FLOATS_PER_VERTEX;
    for (let f = 0; f < SHARED_HEAD_FLOATS; f++) {
      out[dst + f] = source[src + f];
    }
    for (let f = 0; f < PICK_2D_FLOATS; f++) {
      out[dst + PICK_2D_OFFSET + f] = source[src + source2DOffset + f];
    }
    const color = defined(batchIds)
      ? (pickIds[batchIds[v] | 0]?.color ?? fallback)
      : fallback;
    if (defined(color)) {
      out[dst + PICK_COLOR_OFFSET] = color.red;
      out[dst + PICK_COLOR_OFFSET + 1] = color.green;
      out[dst + PICK_COLOR_OFFSET + 2] = color.blue;
      out[dst + PICK_COLOR_OFFSET + 3] = color.alpha;
    }
  }
  return out;
}

/**
 * Returns the first float of the projected 2D positions (the attribute at
 * shader location 8) in a polyline vertex layout.
 *
 * @param {VertexLayoutLike} vertexLayout A polyline vertex layout.
 * @returns {number} The float offset.
 * @private
 */
function getProjectedPositionOffset(vertexLayout: VertexLayoutLike): number {
  for (const attribute of vertexLayout.layout.attributes) {
    if (attribute.shaderLocation === 8) {
      return attribute.offset / Float32Array.BYTES_PER_ELEMENT;
    }
  }
  return PICK_2D_OFFSET;
}

/**
 * Returns true when the primitive asks to be picked and has pick ids.
 * @private
 */
function isPolylinePickable(primitive: PolylinePickPrimitiveLike): boolean {
  return (
    primitive._allowPicking === true &&
    defined(primitive._pickIds) &&
    primitive._pickIds.length > 0
  );
}

/**
 * Builds, or returns the cached, pick pipeline for a polyline command family.
 * It runs the colour-appearance ribbon shader into the single pick target:
 * no blending, depth writes on, logarithmic depth when the pick fleet writes
 * it. The pipeline is rebuilt when the pick log-depth state or the pick format
 * changes.
 *
 * @param {GPUDevice} device The device.
 * @param {PickContextLike} context The context.
 * @param {PickFrameStateLike} frameState The frame state.
 * @param {PolylinePickCache} cache The command family's cache.
 * @param {string} colorAppearanceSource The colour-appearance WGSL source.
 * @param {VertexLayoutLike} vertexLayout The colour-appearance vertex layout.
 * @returns {GPURenderPipeline} The pick pipeline.
 * @private
 */
function ensurePolylinePickPipeline(
  device: GPUDevice,
  context: PickContextLike,
  frameState: PickFrameStateLike,
  cache: PolylinePickCache,
  colorAppearanceSource: string,
  vertexLayout: VertexLayoutLike,
): GPURenderPipeline {
  const pickLogActive = isWebGPUPickLogDepthActive(context, frameState);
  const format =
    context.pickPipelineFormat ??
    (navigator.gpu.getPreferredCanvasFormat() as string);
  if (
    defined(cache.pickPipeline) &&
    cache.pickLogDepthEnabled === pickLogActive &&
    cache.pickPipelineFormat === format
  ) {
    return cache.pickPipeline;
  }
  cache.pickLogDepthEnabled = pickLogActive;
  cache.pickPipelineFormat = format;

  cache.pickShaderModule = getCachedPrimitiveShaderModule(
    device,
    preprocessShaderSource(
      colorAppearanceSource,
      pickLogActive ? ShaderDefine.LOG_DEPTH : 0,
    ),
    `PolylineColorAppearance Pick Shader${pickLogActive ? " [ld]" : ""}`,
  );
  cache.pickCameraBindGroupLayout = getCachedPrimitiveBGL(
    device,
    "Polyline Pick Camera BGL",
    [uniformBuffer(0, Stage.VERTEX_FRAGMENT)],
  );
  cache.pickMaterialBindGroupLayout = getCachedPrimitiveBGL(
    device,
    "Polyline Pick Material BGL",
    [uniformBuffer(0, Stage.VERTEX_FRAGMENT)],
  );
  if (!defined(cache.pickMaterialBuffer)) {
    cache.pickMaterialBuffer = device.createBuffer({
      size: PLACEHOLDER_MATERIAL_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      label: "Polyline Pick Placeholder Material UB",
    });
  }
  cache.pickMaterialBindGroup = device.createBindGroup({
    layout: cache.pickMaterialBindGroupLayout,
    entries: [{ binding: 0, resource: { buffer: cache.pickMaterialBuffer } }],
  });

  cache.pickPipeline = getCachedPrimitiveRenderPipeline(device, {
    label: `Polyline Pick Pipeline${pickLogActive ? " [ld]" : ""}`,
    layout: getCachedPrimitivePipelineLayout(
      device,
      [cache.pickCameraBindGroupLayout, cache.pickMaterialBindGroupLayout],
      "Polyline Pick PL",
    ),
    vertex: {
      module: cache.pickShaderModule.module,
      entryPoint: "vertexMain",
      buffers: [vertexLayout.layout],
    },
    fragment: {
      module: cache.pickShaderModule.module,
      entryPoint: "fragmentMain",
      targets: [{ format: format as GPUTextureFormat }],
    },
    primitive: {
      topology: "triangle-list",
      cullMode: "none",
      frontFace: "ccw",
    },
    // The pick framebuffer's depth attachment has the scene's depth format, so
    // the state takes the scene's format and, under reverse-Z, its compare.
    depthStencil: resolveSceneDepthStencil(device, {
      format: "depth24plus-stencil8",
      depthWriteEnabled: true,
      depthCompare: "less-equal",
    }),
  });
  // The camera bind groups were built against the previous layout.
  cache.pickCameraBindGroups = [];
  return cache.pickPipeline;
}

/**
 * Creates the pick command for one polyline geometry. It draws the pick vertex
 * data with the colour command's index buffer and its own polyline camera
 * uniform buffer, which the per-frame pick update rewrites in the polyline
 * layout.
 *
 * @param {object} options The inputs.
 * @returns {WebGPUDrawCommand} The pick command.
 * @private
 */
function createPolylinePickCommand(options: {
  device: GPUDevice;
  cache: PolylinePickCache;
  geometryIndex: number;
  pickVertexData: Float32Array;
  cameraData: Float32Array;
  pass: number;
  owner: WebGPUCommandOwner;
  renderState: CesiumRenderStateLike | undefined;
}): PolylinePickCommand {
  const { device, cache, geometryIndex: i } = options;
  const vertexBuffers = (cache.pickVertexBuffers ??= []);
  const cameraBuffers = (cache.pickCameraBuffers ??= []);
  const cameraBindGroups = (cache.pickCameraBindGroups ??= []);

  if (defined(vertexBuffers[i])) {
    vertexBuffers[i].destroy();
  }
  vertexBuffers[i] = WebGPUBuffer.createVertexBuffer(
    device,
    options.pickVertexData,
    `Polyline Pick VB ${i}`,
  );

  let cameraBindGroup = cameraBindGroups[i];
  if (!defined(cameraBuffers[i])) {
    cameraBuffers[i] = device.createBuffer({
      size: PICK_CAMERA_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      label: `Polyline Pick Camera UB ${i}`,
    });
    cameraBindGroup = undefined;
  }
  device.queue.writeBuffer(
    cameraBuffers[i],
    0,
    options.cameraData.buffer,
    options.cameraData.byteOffset,
    PICK_CAMERA_BYTES,
  );
  if (!defined(cameraBindGroup)) {
    cameraBindGroup = device.createBindGroup({
      label: `Polyline Pick Camera BG ${i}`,
      layout: cache.pickCameraBindGroupLayout as GPUBindGroupLayout,
      entries: [{ binding: 0, resource: { buffer: cameraBuffers[i] } }],
    });
    cameraBindGroups[i] = cameraBindGroup;
  }

  const indexBuffer = cache.indexBuffers?.[i];
  const pickCommand: PolylinePickCommand = new WebGPUDrawCommand({
    pipeline: cache.pickPipeline as GPURenderPipeline,
    bindGroups: [cameraBindGroup, cache.pickMaterialBindGroup as GPUBindGroup],
    vertexBuffer: vertexBuffers[i],
    indexBuffer: indexBuffer,
    indexFormat: cache.indexFormats?.[i],
    vertexCount: defined(indexBuffer) ? undefined : cache.vertexCounts?.[i],
    indexCount: defined(indexBuffer) ? cache.indexCounts?.[i] : undefined,
    pass: options.pass,
    owner: options.owner,
    renderState: options.renderState,
  });
  pickCommand._webgpuCameraBuffer = cameraBuffers[i];
  pickCommand._webgpuShaderType = "pick";
  pickCommand._isPickCommand = true;
  pickCommand._isPolylineAppearance = true;
  pickCommand._label = "polyline pick";
  return pickCommand;
}

export {
  PICK_FLOATS_PER_VERTEX as POLYLINE_PICK_FLOATS_PER_VERTEX,
  createPolylinePickCommand,
  ensurePolylinePickPipeline,
  getProjectedPositionOffset,
  getVertexBatchIds,
  isPolylinePickable,
  packPolylinePickVertices,
  readBatchTableColor,
  resolveInstanceColors,
};
