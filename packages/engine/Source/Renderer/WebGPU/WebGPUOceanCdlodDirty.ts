/// <reference types="@webgpu/types" />
/**
 * Exact float-compare dirty tracking and coalesced slice uniform staging for
 * WebGPU ocean rendering (`WebGPUOceanCdlod.ts` and `WebGPUOceanRenderer.ts`).
 *
 * Keeps `WebGPUOceanCdlod.ts` strictly below the 950-line cap while preventing
 * redundant `queue.writeBuffer` uploads on static CDLOD leaf sets and
 * coalescing `slice 0` ocean + atmosphere uniforms into a single 704-byte write.
 *
 * @module WebGPUOceanCdlodDirty
 * @private
 */
import { CDLOD_NODE_STRIDE_BYTES } from "../../Scene/EllipsoidalOceanQuadtree.js";
import { stageFrameBufferWrite } from "./WebGPUFrameUploadRing.js";
import type { OceanCache, OceanDrawState } from "./WebGPUOceanComputeChain.js";

const OCEAN_SLICE0_COMBINED_FLOATS = 180; // 512B offset + 208B atmo (52 floats) = 720B (<= 768B)
const OCEAN_SLICE0_COMBINED_BYTES = OCEAN_SLICE0_COMBINED_FLOATS * 4;
const OCEAN_ATMO_START_FLOAT = 128; // 512 / 4

interface CdlodNodeMirror {
  lastByteLength: number;
  mirror: Float32Array | null;
}

interface DrawUniformMirror {
  cameraMirror: Float32Array | null;
  combinedMirror: Float32Array | null;
  lastCameraBuffer: GPUBuffer | null;
  lastOceanBuffer: GPUBuffer | null;
}

const cdlodNodeMirrors = new WeakMap<OceanCache, CdlodNodeMirror>();
const drawUniformMirrors = new WeakMap<OceanDrawState, DrawUniformMirror>();
const scratchSlice0Combined = new Float32Array(OCEAN_SLICE0_COMBINED_FLOATS);

function floatsEqual(
  a: Float32Array | null,
  b: Float32Array,
  count: number,
): boolean {
  if (!a || a.length < count) {
    return false;
  }
  for (let i = 0; i < count; i++) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

/**
 * Computes exact byte length (`<= leafCount * CDLOD_NODE_STRIDE_BYTES`) and
 * returns `0` when the active CDLOD node payload is bit-identical to the last
 * upload for this cache.
 */
export function resolveCdlodNodeUploadBytes(
  cache: OceanCache,
  nodeData: Float32Array,
  leafCount: number,
  dstBufferBytes: number,
): number {
  const clampedBytes = Math.min(
    nodeData.byteLength,
    Math.max(0, leafCount | 0) * CDLOD_NODE_STRIDE_BYTES,
    dstBufferBytes,
  );
  if (clampedBytes <= 0) {
    return 0;
  }
  const floatCount = clampedBytes >>> 2;
  let state = cdlodNodeMirrors.get(cache);
  if (!state) {
    state = { lastByteLength: 0, mirror: null };
    cdlodNodeMirrors.set(cache, state);
  }
  if (
    state.lastByteLength === clampedBytes &&
    floatsEqual(state.mirror, nodeData, floatCount)
  ) {
    return 0;
  }
  if (!state.mirror || state.mirror.length < floatCount) {
    state.mirror = new Float32Array(floatCount);
  }
  state.mirror.set(nodeData.subarray(0, floatCount));
  state.lastByteLength = clampedBytes;
  return clampedBytes;
}

/**
 * Writes `data` via `FrameUploadRing` strictly when an active frame encoder is
 * available, falling back to `device.queue.writeBuffer` for standalone compute
 * submissions so no queue-ordering hazard can occur.
 */
export function writeOceanBufferHazardSafe(
  device: GPUDevice,
  frameEncoder: GPUCommandEncoder | null,
  dstBuffer: GPUBuffer,
  dstOffset: number,
  data: ArrayBuffer | ArrayBufferView,
  dataOffset = 0,
  byteLength?: number,
): void {
  if (frameEncoder !== null) {
    stageFrameBufferWrite(
      device,
      dstBuffer,
      dstOffset,
      data,
      dataOffset,
      byteLength,
    );
    return;
  }
  if (data instanceof ArrayBuffer) {
    device.queue.writeBuffer(
      dstBuffer,
      dstOffset,
      data,
      dataOffset,
      byteLength ?? data.byteLength - dataOffset,
    );
  } else {
    device.queue.writeBuffer(
      dstBuffer,
      dstOffset,
      data.buffer as ArrayBuffer,
      data.byteOffset + dataOffset,
      byteLength ?? data.byteLength - dataOffset,
    );
  }
}

/**
 * Coalesces `slice 0` ocean (`0..304 B`) and atmosphere (`512..704 B`) uniform
 * blocks into a single `704 B` write and skips duplicate `camera`/`ocean` writes
 * when `resolveOcean*RenderBindGroup` re-packs identical slice-0 data in the
 * same frame.
 */
export function writeOceanSlice0UniformsCoalesced(
  device: GPUDevice,
  draw: OceanDrawState,
  cameraData: Float32Array | null,
  oceanData: Float32Array,
  atmoData: Float32Array,
  useStagingRing = true,
): void {
  let state = drawUniformMirrors.get(draw);
  if (!state) {
    state = {
      cameraMirror: null,
      combinedMirror: null,
      lastCameraBuffer: null,
      lastOceanBuffer: null,
    };
    drawUniformMirrors.set(draw, state);
  }

  const camBuf = draw.cameraUniformBuffer;
  if (cameraData && camBuf) {
    const camFloats = cameraData.length;
    const camSame =
      state.lastCameraBuffer === camBuf &&
      floatsEqual(state.cameraMirror, cameraData, camFloats);
    if (!camSame) {
      if (!state.cameraMirror || state.cameraMirror.length < camFloats) {
        state.cameraMirror = new Float32Array(camFloats);
      }
      state.cameraMirror.set(cameraData);
      state.lastCameraBuffer = camBuf;
      if (useStagingRing) {
        stageFrameBufferWrite(device, camBuf, 0, cameraData);
      } else {
        device.queue.writeBuffer(
          camBuf,
          0,
          cameraData as Float32Array<ArrayBuffer>,
        );
      }
    }
  }

  const oceanBuf = draw.oceanUniformBuffer;
  if (!oceanBuf) {
    return;
  }
  scratchSlice0Combined.set(oceanData, 0);
  scratchSlice0Combined.set(atmoData, OCEAN_ATMO_START_FLOAT);
  const oceanSame =
    state.lastOceanBuffer === oceanBuf &&
    floatsEqual(
      state.combinedMirror,
      scratchSlice0Combined,
      OCEAN_SLICE0_COMBINED_FLOATS,
    );
  if (!oceanSame) {
    if (!state.combinedMirror) {
      state.combinedMirror = new Float32Array(OCEAN_SLICE0_COMBINED_FLOATS);
    }
    state.combinedMirror.set(scratchSlice0Combined);
    state.lastOceanBuffer = oceanBuf;
    if (useStagingRing) {
      stageFrameBufferWrite(
        device,
        oceanBuf,
        0,
        scratchSlice0Combined.buffer,
        0,
        OCEAN_SLICE0_COMBINED_BYTES,
      );
    } else {
      device.queue.writeBuffer(
        oceanBuf,
        0,
        scratchSlice0Combined.buffer,
        0,
        OCEAN_SLICE0_COMBINED_BYTES,
      );
    }
  }
}

/**
 * Writes the atmosphere block a later frustum slice packed into the shared
 * ocean uniform buffer (`512..704 B`), and keeps the slice-0 mirror in step
 * with the buffer, so a following coalesced slice-0 write is skipped only when
 * the buffer already holds its floats.
 */
export function writeOceanSliceAtmosphereUniforms(
  device: GPUDevice,
  draw: OceanDrawState,
  atmoData: Float32Array,
): void {
  const oceanBuf = draw.oceanUniformBuffer;
  if (!oceanBuf) {
    return;
  }
  stageFrameBufferWrite(
    device,
    oceanBuf,
    OCEAN_ATMO_START_FLOAT * 4,
    atmoData.buffer,
    atmoData.byteOffset,
    atmoData.byteLength,
  );
  const state = drawUniformMirrors.get(draw);
  if (state?.combinedMirror && state.lastOceanBuffer === oceanBuf) {
    state.combinedMirror.set(atmoData, OCEAN_ATMO_START_FLOAT);
  }
}

/**
 * Writes a camera block packed outside a slice draw into the slice-0 camera
 * buffer, and keeps the slice-0 mirror in step with the buffer, so a following
 * coalesced slice-0 write is skipped only when the buffer already holds its
 * floats.
 */
export function writeOceanCameraUniforms(
  device: GPUDevice,
  draw: OceanDrawState,
  cameraData: Float32Array,
): void {
  const camBuf = draw.cameraUniformBuffer;
  if (!camBuf) {
    return;
  }
  device.queue.writeBuffer(camBuf, 0, cameraData as Float32Array<ArrayBuffer>);
  const state = drawUniformMirrors.get(draw);
  if (state) {
    if (!state.cameraMirror || state.cameraMirror.length < cameraData.length) {
      state.cameraMirror = new Float32Array(cameraData.length);
    }
    state.cameraMirror.set(cameraData);
    state.lastCameraBuffer = camBuf;
  }
}
