/// <reference types="@webgpu/types" />
import { ShaderDefineExt2 } from "./WebGPUShaderDefines.js";
import { resolveVectorTileBuffer } from "./WebGPUVectorTileResources.js";
import type {
  ModelLike,
  PipelineCacheLike,
  PrimitiveGeometry,
  PrimitiveRenderData,
} from "./WebGPUModelTypes.js";

export interface ResolvedModelVectorAndOutlineBindings {
  clippingBuffer: GPUBuffer;
  vectorBuffer: GPUBuffer;
  outlineBuffer: GPUBuffer;
  definesExt2: number;
}

type VectorAwareModel = ModelLike & {
  isClippingPolygonsEnabled?: () => boolean;
  _clippingPolygonData?: unknown;
  _vectorData?: { show?: boolean } | null;
};

/**
 * Ensures `primCache.outlineBuffer` holds the latest CPU `outlineCoordinates`
 * `Float32Array` for binding 9 of group 2, falling back to the shared
 * placeholder buffer when `CESIUM_primitive_outline` is absent.
 */
function ensurePrimitiveOutlineStorageBuffer(
  device: GPUDevice,
  pipelineCache: PipelineCacheLike,
  primCache: PrimitiveRenderData,
  geometry: PrimitiveGeometry,
): GPUBuffer {
  const fallback =
    pipelineCache.defaultOutlineBuffer ?? pipelineCache.defaultJointBuffer;
  const coords = geometry.outlineCoordinates ?? null;
  if (!coords || coords.length === 0) {
    if (primCache.outlineBuffer) {
      primCache.outlineBuffer.destroy();
      primCache.outlineBuffer = null;
      primCache._outlineSourceTypedArray = null;
    }
    return fallback;
  }

  if (
    primCache.outlineBuffer &&
    primCache._outlineSourceTypedArray === coords
  ) {
    return primCache.outlineBuffer;
  }

  primCache.outlineBuffer?.destroy();
  const byteLength = Math.max(16, Math.ceil(coords.byteLength / 4) * 4);
  const buffer = device.createBuffer({
    label: "Model primitive outline coords",
    size: byteLength,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(
    buffer,
    0,
    coords.buffer,
    coords.byteOffset,
    coords.byteLength,
  );
  primCache.outlineBuffer = buffer;
  primCache._outlineSourceTypedArray = coords;
  return buffer;
}

/**
 * Resolves the per-model vector/clipping storage buffers (bindings 7 & 8) and
 * per-primitive outline buffer (binding 9), and computes `MODEL_VECTOR_LOOKUP`
 * (`ShaderDefineExt2`). Invalidates cached pipelines on the primitive when
 * `definesExt2` transitions so vector-draped pipelines never alias bare ones.
 */
export function resolveModelVectorAndOutlineBindings(
  device: GPUDevice,
  pipelineCache: PipelineCacheLike,
  model: ModelLike,
  primCache: PrimitiveRenderData,
  geometry: PrimitiveGeometry,
): ResolvedModelVectorAndOutlineBindings {
  const m = model as VectorAwareModel;
  const defaultVec =
    pipelineCache.defaultVectorDataBuffer ??
    pipelineCache.defaultInstancingBuffer;

  const clipEnabled =
    typeof m.isClippingPolygonsEnabled === "function"
      ? m.isClippingPolygonsEnabled()
      : Boolean(
          m._clippingPolygons?.enabled !== false &&
          (m._clippingPolygons?.length ?? 0) > 0,
        );
  const clippingBuffer = clipEnabled
    ? resolveVectorTileBuffer(device, m._clippingPolygonData, defaultVec)
    : defaultVec;

  const vectorSource = m._vectorData?.show === true ? m._vectorData : null;
  const vectorBuffer = resolveVectorTileBuffer(
    device,
    vectorSource,
    defaultVec,
  );
  const outlineBuffer = ensurePrimitiveOutlineStorageBuffer(
    device,
    pipelineCache,
    primCache,
    geometry,
  );

  const definesExt2 =
    vectorBuffer !== defaultVec ? ShaderDefineExt2.MODEL_VECTOR_LOOKUP : 0;

  if ((primCache._modelDefinesExt2 ?? 0) !== definesExt2) {
    primCache._modelDefinesExt2 = definesExt2;
    primCache._pipelineNeedsRefetch = true;
    primCache.pickPipeline = null;
    primCache.snapPipeline = null;
    primCache.pickHoverPipeline = null;
    primCache.pickPrecisePass1Pipeline = null;
    primCache.pickPrecisePass2Pipeline = null;
    primCache.depthWritePipeline = null;
    primCache.translucentPipeline = null;
    primCache.silhouettePipeline = null;
    primCache.silhouetteColorPipeline = null;
    primCache.velocityPipeline = null;
  }

  return {
    clippingBuffer,
    vectorBuffer,
    outlineBuffer,
    definesExt2,
  };
}

/**
 * Releases per-primitive outline storage resources on teardown or rebuild.
 */
export function destroyPrimitiveOutlineResources(
  primCache: PrimitiveRenderData | undefined,
): void {
  if (!primCache) {
    return;
  }
  if (primCache.outlineBuffer) {
    try {
      primCache.outlineBuffer.destroy();
    } finally {
      primCache.outlineBuffer = null;
      primCache._outlineSourceTypedArray = null;
    }
  }
}
