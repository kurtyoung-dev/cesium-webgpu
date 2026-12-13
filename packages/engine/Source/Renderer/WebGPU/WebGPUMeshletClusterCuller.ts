/// <reference types="@webgpu/types" />
/**
 * 64-triangle meshlet cluster compute culler (`Wave 14D`).
 *
 * Pre-partitions large indexed geometry into 64-triangle meshlet clusters with
 * bounding spheres + normal-cone backface bounds, and executes
 * `MeshletClusterCull.wgsl` on the GPU to emit compacted `DrawIndexedIndirect`
 * records and atomic visible-cluster counts with zero CPU readback.
 *
 * Uses erasable TypeScript (`Object.freeze`, no TS `enum`).
 *
 * @module WebGPUMeshletClusterCuller
 */

import MeshletClusterCullWGSL from "../../Shaders/WebGPU/Compute/MeshletClusterCull.js";
import {
  makeBindGroupLayout,
  storageBuffer,
  uniformBuffer,
  Stage,
} from "./WebGPUBindGroupLayoutHelpers.js";

export const MESHLET_TRIANGLES_PER_CLUSTER = 64;

export interface MeshletClusterDescriptor {
  readonly center: readonly [number, number, number];
  readonly radius: number;
  readonly coneAxis: readonly [number, number, number];
  readonly coneCutoff: number;
  readonly indexOffset: number;
  readonly indexCount: number;
  readonly vertexOffset?: number;
  readonly instanceCount?: number;
}

export function buildMeshletClustersFromIndexedMesh(
  positions: ArrayLike<number>,
  indices: ArrayLike<number>,
  trianglesPerCluster: number = MESHLET_TRIANGLES_PER_CLUSTER,
): MeshletClusterDescriptor[] {
  const triCount = Math.floor(indices.length / 3);
  const clusters: MeshletClusterDescriptor[] = [];
  const stepTris = Math.max(1, trianglesPerCluster);

  for (let startTri = 0; startTri < triCount; startTri += stepTris) {
    const endTri = Math.min(triCount, startTri + stepTris);
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;
    let nx = 0;
    let ny = 0;
    let nz = 0;

    for (let t = startTri; t < endTri; t++) {
      const i0 = indices[t * 3] * 3;
      const i1 = indices[t * 3 + 1] * 3;
      const i2 = indices[t * 3 + 2] * 3;
      const x0 = positions[i0];
      const y0 = positions[i0 + 1];
      const z0 = positions[i0 + 2];
      const x1 = positions[i1];
      const y1 = positions[i1 + 1];
      const z1 = positions[i1 + 2];
      const x2 = positions[i2];
      const y2 = positions[i2 + 1];
      const z2 = positions[i2 + 2];
      minX = Math.min(minX, x0, x1, x2);
      minY = Math.min(minY, y0, y1, y2);
      minZ = Math.min(minZ, z0, z1, z2);
      maxX = Math.max(maxX, x0, x1, x2);
      maxY = Math.max(maxY, y0, y1, y2);
      maxZ = Math.max(maxZ, z0, z1, z2);

      const ux = x1 - x0;
      const uy = y1 - y0;
      const uz = z1 - z0;
      const vx = x2 - x0;
      const vy = y2 - y0;
      const vz = z2 - z0;
      const fnx = uy * vz - uz * vy;
      const fny = uz * vx - ux * vz;
      const fnz = ux * vy - uy * vx;
      const fLen = Math.hypot(fnx, fny, fnz) || 1;
      nx += fnx / fLen;
      ny += fny / fLen;
      nz += fnz / fLen;
    }

    const cx = 0.5 * (minX + maxX);
    const cy = 0.5 * (minY + maxY);
    const cz = 0.5 * (minZ + maxZ);
    const radius = 0.5 * Math.hypot(maxX - minX, maxY - minY, maxZ - minZ);
    const nLen = Math.hypot(nx, ny, nz);
    const ax = nLen > 1e-6 ? nx / nLen : 0;
    const ay = nLen > 1e-6 ? ny / nLen : 0;
    const az = nLen > 1e-6 ? nz / nLen : 1;

    let minDot = 1.0;
    if (nLen > 1e-6) {
      for (let t = startTri; t < endTri; t++) {
        const i0 = indices[t * 3] * 3;
        const i1 = indices[t * 3 + 1] * 3;
        const i2 = indices[t * 3 + 2] * 3;
        const ux = positions[i1] - positions[i0];
        const uy = positions[i1 + 1] - positions[i0 + 1];
        const uz = positions[i1 + 2] - positions[i0 + 2];
        const vx = positions[i2] - positions[i0];
        const vy = positions[i2 + 1] - positions[i0 + 1];
        const vz = positions[i2 + 2] - positions[i0 + 2];
        const fnx = uy * vz - uz * vy;
        const fny = uz * vx - ux * vz;
        const fnz = ux * vy - uy * vx;
        const fLen = Math.hypot(fnx, fny, fnz) || 1;
        minDot = Math.min(
          minDot,
          (fnx / fLen) * ax + (fny / fLen) * ay + (fnz / fLen) * az,
        );
      }
    }
    const halfAngleSin =
      minDot <= 0 || nLen <= 1e-6
        ? 1.0
        : Math.sqrt(Math.max(0, 1 - minDot * minDot));

    clusters.push({
      center: [cx, cy, cz],
      radius,
      coneAxis: [ax, ay, az],
      coneCutoff: halfAngleSin,
      indexOffset: startTri * 3,
      indexCount: (endTri - startTri) * 3,
      vertexOffset: 0,
      instanceCount: 1,
    });
  }
  return clusters;
}

const BUF_USAGE_STORAGE =
  typeof GPUBufferUsage !== "undefined"
    ? GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    : 0x88;
const BUF_USAGE_INDIRECT =
  typeof GPUBufferUsage !== "undefined"
    ? GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_SRC
    : 0x184;
const BUF_USAGE_UNIFORM =
  typeof GPUBufferUsage !== "undefined"
    ? GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    : 0x48;

export class WebGPUMeshletClusterCuller {
  private readonly _device: GPUDevice;
  private readonly _bgl: GPUBindGroupLayout;
  private readonly _resetPipeline: GPUComputePipeline;
  private readonly _cullPipeline: GPUComputePipeline;
  private readonly _paramsBuffer: GPUBuffer;
  private readonly _paramsData = new ArrayBuffer(128);
  private readonly _paramsF32 = new Float32Array(this._paramsData);
  private readonly _paramsU32 = new Uint32Array(this._paramsData);
  private _clustersBuffer: GPUBuffer | null = null;
  private _indirectBuffer: GPUBuffer | null = null;
  private _countBuffer: GPUBuffer | null = null;
  private _bg: GPUBindGroup | null = null;
  private _capacity = 0;
  private _dispatches = 0;

  constructor(device: GPUDevice) {
    this._device = device;
    this._bgl = makeBindGroupLayout(device, "MeshletClusterCull BGL", [
      uniformBuffer(0, Stage.COMPUTE, { minBindingSize: 128 }),
      storageBuffer(1, Stage.COMPUTE, { readOnly: true }),
      storageBuffer(2, Stage.COMPUTE, { readOnly: false }),
      storageBuffer(3, Stage.COMPUTE, { readOnly: false }),
    ]);
    const mod = device.createShaderModule({
      label: "MeshletClusterCull.wgsl",
      code: MeshletClusterCullWGSL,
    });
    const layout = device.createPipelineLayout({
      bindGroupLayouts: [this._bgl],
    });
    this._resetPipeline = device.createComputePipeline({
      label: "MeshletClusterReset",
      layout,
      compute: { module: mod, entryPoint: "resetMeshletCull" },
    });
    this._cullPipeline = device.createComputePipeline({
      label: "MeshletClusterCull",
      layout,
      compute: { module: mod, entryPoint: "cullMeshletClusters" },
    });
    this._paramsBuffer = device.createBuffer({
      label: "MeshletClusterCull Params",
      size: 128,
      usage: BUF_USAGE_UNIFORM,
    });
  }

  get dispatches(): number {
    return this._dispatches;
  }

  get indirectBuffer(): GPUBuffer | null {
    return this._indirectBuffer;
  }

  uploadClusters(clusters: readonly MeshletClusterDescriptor[]): void {
    const count = Math.max(1, clusters.length);
    if (count > this._capacity || !this._clustersBuffer) {
      this._clustersBuffer?.destroy();
      this._indirectBuffer?.destroy();
      this._countBuffer?.destroy();
      this._capacity = count;
      this._clustersBuffer = this._device.createBuffer({
        label: "MeshletClusterBounds",
        size: count * 48,
        usage: BUF_USAGE_STORAGE,
      });
      this._indirectBuffer = this._device.createBuffer({
        label: "MeshletIndirectCmds",
        size: count * 20,
        usage: BUF_USAGE_INDIRECT,
      });
      this._countBuffer = this._device.createBuffer({
        label: "MeshletVisibleCount",
        size: 16,
        usage: BUF_USAGE_INDIRECT,
      });
      this._bg = this._device.createBindGroup({
        label: "MeshletClusterCull BG",
        layout: this._bgl,
        entries: [
          { binding: 0, resource: { buffer: this._paramsBuffer } },
          { binding: 1, resource: { buffer: this._clustersBuffer } },
          { binding: 2, resource: { buffer: this._indirectBuffer } },
          { binding: 3, resource: { buffer: this._countBuffer } },
        ],
      });
    }

    const buf = new ArrayBuffer(count * 48);
    const f32 = new Float32Array(buf);
    const u32 = new Uint32Array(buf);
    const i32 = new Int32Array(buf);
    for (let i = 0; i < clusters.length; i++) {
      const c = clusters[i];
      const base = i * 12;
      f32[base + 0] = c.center[0];
      f32[base + 1] = c.center[1];
      f32[base + 2] = c.center[2];
      f32[base + 3] = c.radius;
      f32[base + 4] = c.coneAxis[0];
      f32[base + 5] = c.coneAxis[1];
      f32[base + 6] = c.coneAxis[2];
      f32[base + 7] = c.coneCutoff;
      u32[base + 8] = c.indexOffset >>> 0;
      u32[base + 9] = c.indexCount >>> 0;
      i32[base + 10] = c.vertexOffset ?? 0;
      u32[base + 11] = c.instanceCount ?? 1;
    }
    this._device.queue.writeBuffer(this._clustersBuffer, 0, buf);
  }

  dispatchCull(
    encoder: GPUCommandEncoder,
    clusterCount: number,
    frustumPlanes: ArrayLike<number>,
    cameraPosLocal: readonly [number, number, number],
    enableConeCull: boolean = true,
  ): void {
    if (clusterCount <= 0 || !this._bg) {
      return;
    }
    for (let i = 0; i < 24; i++) {
      this._paramsF32[i] = frustumPlanes[i] ?? 0;
    }
    this._paramsF32[24] = cameraPosLocal[0];
    this._paramsF32[25] = cameraPosLocal[1];
    this._paramsF32[26] = cameraPosLocal[2];
    this._paramsF32[27] = 1.0;
    this._paramsU32[28] = clusterCount >>> 0;
    this._paramsU32[29] = enableConeCull ? 1 : 0;
    this._device.queue.writeBuffer(this._paramsBuffer, 0, this._paramsData);

    const pass = encoder.beginComputePass({ label: "MeshletClusterCull" });
    pass.setPipeline(this._resetPipeline);
    pass.setBindGroup(0, this._bg);
    pass.dispatchWorkgroups(1, 1, 1);

    pass.setPipeline(this._cullPipeline);
    pass.setBindGroup(0, this._bg);
    pass.dispatchWorkgroups(Math.ceil(clusterCount / 64), 1, 1);
    pass.end();
    this._dispatches++;
  }

  destroy(): void {
    this._paramsBuffer.destroy();
    this._clustersBuffer?.destroy();
    this._indirectBuffer?.destroy();
    this._countBuffer?.destroy();
    this._clustersBuffer = null;
    this._indirectBuffer = null;
    this._countBuffer = null;
    this._bg = null;
  }
}
