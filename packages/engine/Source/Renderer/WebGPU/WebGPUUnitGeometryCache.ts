/// <reference types="@webgpu/types" />
/**
 * Shared unit-quad vertex buffer factory for WebGPU instanced/billboard passes.
 *
 * @module WebGPUUnitGeometryCache
 */

const UNIT_QUAD_VERTICES = new Float32Array([
  -1, -1, 1, -1, 1, 1, -1, -1, 1, 1, -1, 1,
]);

/**
 * Allocates a 6-vertex `[-1, 1]` 2D quad vertex buffer on `device`.
 */
export function createQuadVB(
  device: GPUDevice,
  label: string = "Unit quad VB",
): GPUBuffer {
  const buf = device.createBuffer({
    label,
    size: UNIT_QUAD_VERTICES.byteLength,
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(buf, 0, UNIT_QUAD_VERTICES);
  return buf;
}
