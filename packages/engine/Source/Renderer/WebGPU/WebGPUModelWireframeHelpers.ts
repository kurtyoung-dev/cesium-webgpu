/// <reference types="@webgpu/types" />
import { PrimitiveType } from "@cesium/core";
import { realizeModelPrimitiveTopology } from "./WebGPUModelTopology.js";
import type {
  ModelLike,
  PipelineCacheLike,
  PrimitiveGeometry,
  PrimitiveRenderData,
} from "./WebGPUModelTypes.js";

export interface WireframeIndexBuildResult {
  indices: Uint16Array | Uint32Array;
  indexFormat: GPUIndexFormat;
  indexCount: number;
}

export interface EffectiveDrawIndexArgs {
  indexBuffer: GPUBuffer | undefined;
  indexCount: number;
  indexFormat: GPUIndexFormat;
}

/**
 * Expands a `triangle-list` index stream (or sequential non-indexed triangle
 * vertices `0..vertexCount-1`) into a `line-list` index buffer containing 3
 * edges (`i0,i1`, `i1,i2`, `i2,i0`) per triangle. Upgrades cleanly to `uint32`
 * whenever any vertex index exceeds `65535`.
 */
export function buildTriangleListWireframeIndices(
  sourceIndices: Uint16Array | Uint32Array | null | undefined,
  vertexCount: number,
): WireframeIndexBuildResult | null {
  const sourceCount =
    sourceIndices && sourceIndices.length > 0
      ? sourceIndices.length
      : vertexCount;
  const triangleCount = Math.floor(sourceCount / 3);
  if (triangleCount <= 0) {
    return null;
  }

  let maxIndex = 0;
  if (sourceIndices && sourceIndices.length > 0) {
    for (let t = 0; t < triangleCount; t++) {
      const b = t * 3;
      const i0 = sourceIndices[b];
      const i1 = sourceIndices[b + 1];
      const i2 = sourceIndices[b + 2];
      if (i0 > maxIndex) {
        maxIndex = i0;
      }
      if (i1 > maxIndex) {
        maxIndex = i1;
      }
      if (i2 > maxIndex) {
        maxIndex = i2;
      }
    }
  } else {
    maxIndex = triangleCount * 3 - 1;
  }

  const indexCount = triangleCount * 6;
  const useUint32 = maxIndex > 65535;
  const out = useUint32
    ? new Uint32Array(indexCount)
    : new Uint16Array(indexCount);

  for (let t = 0; t < triangleCount; t++) {
    const sb = t * 3;
    const db = t * 6;
    const i0 =
      sourceIndices && sourceIndices.length > 0 ? sourceIndices[sb] : sb;
    const i1 =
      sourceIndices && sourceIndices.length > 0
        ? sourceIndices[sb + 1]
        : sb + 1;
    const i2 =
      sourceIndices && sourceIndices.length > 0
        ? sourceIndices[sb + 2]
        : sb + 2;
    out[db] = i0;
    out[db + 1] = i1;
    out[db + 2] = i1;
    out[db + 3] = i2;
    out[db + 4] = i2;
    out[db + 5] = i0;
  }

  return {
    indices: out,
    indexFormat: useUint32 ? "uint32" : "uint16",
    indexCount,
  };
}

function getTriangleListIndicesForWireframe(
  geometry: PrimitiveGeometry,
): Uint16Array | Uint32Array | null | undefined {
  const rawType = geometry.primitiveType;
  if (
    rawType === PrimitiveType.TRIANGLE_FAN ||
    rawType === PrimitiveType.TRIANGLE_STRIP
  ) {
    const realized = realizeModelPrimitiveTopology({
      primitiveType: rawType,
      indexData: geometry.indexData ?? null,
      vertexCount: geometry.vertexCount,
      indexSourceComponentBytes: geometry.indexSourceComponentBytes,
    });
    if (realized.topology === "triangle-list") {
      return realized.indexData;
    }
    if (realized.topology === "triangle-strip" && realized.indexData) {
      const strip = realized.indexData;
      const triIndices: number[] = [];
      const restart =
        realized.stripIndexFormat === "uint32" ? 0xffffffff : 0xffff;
      for (let i = 0; i + 2 < strip.length; i++) {
        const a = strip[i];
        const b = strip[i + 1];
        const c = strip[i + 2];
        if (a === restart || b === restart || c === restart) {
          continue;
        }
        if (i % 2 === 0) {
          triIndices.push(a, b, c);
        } else {
          triIndices.push(b, a, c);
        }
      }
      return realized.stripIndexFormat === "uint32"
        ? new Uint32Array(triIndices)
        : new Uint16Array(triIndices);
    }
  }
  return geometry.indexData ?? null;
}

/**
 * Builds and caches the GPU line-list wireframe index buffer for a primitive
 * when `model.debugWireframe === true` and applies the matching topology state
 * on `pipelineCache`. Leaves pipeline topology restored when inactive.
 */
export function syncPrimitiveWireframeState(
  device: GPUDevice,
  pipelineCache: PipelineCacheLike,
  model: ModelLike,
  primCache: PrimitiveRenderData,
  geometry: PrimitiveGeometry,
): boolean {
  const rawType = geometry.primitiveType;
  const isTriangleType =
    rawType === PrimitiveType.TRIANGLES ||
    rawType === PrimitiveType.TRIANGLE_STRIP ||
    rawType === PrimitiveType.TRIANGLE_FAN;
  const canWireframe = model.debugWireframe === true && isTriangleType;
  const prevActive = primCache._wireframeActive === true;
  if (prevActive !== canWireframe) {
    primCache._wireframeActive = canWireframe;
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

  if (!canWireframe) {
    pipelineCache.setPrimitiveTopology(
      primCache.topology,
      primCache.stripIndexFormat,
    );
    return false;
  }

  const sourceKey =
    geometry.indexData ?? geometry.positionData ?? primCache.indexBuffer;
  if (
    !primCache.wireframeIndexBuffer ||
    primCache.wireframeSourceKey !== sourceKey
  ) {
    primCache.wireframeIndexBuffer?.destroy();
    primCache.wireframeIndexBuffer = null;
    primCache.wireframeIndexCount = 0;

    const triIndices = getTriangleListIndicesForWireframe(geometry);
    const built = buildTriangleListWireframeIndices(
      triIndices,
      geometry.vertexCount,
    );
    if (built) {
      const byteLength = Math.max(
        4,
        Math.ceil(built.indices.byteLength / 4) * 4,
      );
      const buffer = device.createBuffer({
        label: "Model debug wireframe indices",
        size: byteLength,
        usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
      });
      const uploadBytes = new Uint8Array(
        built.indices.buffer,
        built.indices.byteOffset,
        built.indices.byteLength,
      );
      if (byteLength === uploadBytes.byteLength) {
        device.queue.writeBuffer(buffer, 0, uploadBytes);
      } else {
        const padded = new Uint8Array(byteLength);
        padded.set(uploadBytes);
        device.queue.writeBuffer(buffer, 0, padded);
      }
      primCache.wireframeIndexBuffer = buffer;
      primCache.wireframeIndexCount = built.indexCount;
      primCache.wireframeIndexFormat = built.indexFormat;
      primCache.wireframeSourceKey = sourceKey;
    }
  }

  if (
    primCache.wireframeIndexBuffer &&
    (primCache.wireframeIndexCount ?? 0) > 0
  ) {
    pipelineCache.setPrimitiveTopology("line-list", undefined);
    return true;
  }

  pipelineCache.setPrimitiveTopology(
    primCache.topology,
    primCache.stripIndexFormat,
  );
  return false;
}

/**
 * Returns the active index buffer/count/format for a primitive draw command,
 * substituting cached line-list wireframe indices when `debugWireframe` is active.
 */
export function getEffectiveDrawIndexArgs(
  primCache: PrimitiveRenderData,
): EffectiveDrawIndexArgs {
  if (
    primCache._wireframeActive === true &&
    primCache.wireframeIndexBuffer &&
    (primCache.wireframeIndexCount ?? 0) > 0
  ) {
    return {
      indexBuffer: primCache.wireframeIndexBuffer,
      indexCount: primCache.wireframeIndexCount ?? 0,
      indexFormat: primCache.wireframeIndexFormat ?? "uint16",
    };
  }
  return {
    indexBuffer: primCache.indexBuffer || undefined,
    indexCount: primCache.indexCount || 0,
    indexFormat: primCache.indexFormat || "uint16",
  };
}

/**
 * Releases cached GPU wireframe index buffers on primitive teardown.
 */
export function destroyPrimitiveWireframeResources(
  primCache: PrimitiveRenderData | undefined,
): void {
  if (!primCache) {
    return;
  }
  if (primCache.wireframeIndexBuffer) {
    try {
      primCache.wireframeIndexBuffer.destroy();
    } finally {
      primCache.wireframeIndexBuffer = null;
      primCache.wireframeIndexCount = 0;
      primCache.wireframeSourceKey = undefined;
    }
  }
}
