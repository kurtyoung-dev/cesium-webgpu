/// <reference types="@webgpu/types" />
/**
 * Camera-centered `2048x2048` (`0.25 m/texel`, `512 m x 512 m`) toroidal
 * snow/mud track deformation grid manager and CPU mass-conservation oracle.
 *
 * Uses a `16 MiB` packed `f16x2` (`u32`) storage buffer so surface tracks incur
 * `0` extra sampled textures against `_bindGroupLayout2`.
 *
 * @module WebGPUSurfaceTrackClipmap
 */

import SurfaceTrackStampWGSL from "../../Shaders/WebGPU/Compute/SurfaceTrackStamp.js";
import SurfaceTrackCompositeWGSL from "../../Shaders/WebGPU/PostProcess/SurfaceTrackComposite.js";
import {
  makeBindGroupLayout,
  sampler as samplerEntry,
  storageBuffer,
  texture as textureEntry,
  uniformBuffer,
  Stage,
} from "./WebGPUBindGroupLayoutHelpers.js";

export const TRACK_CLIPMAP_GRID_SIZE = 2048;
export const TRACK_CLIPMAP_TEXELS_PER_METER = 4.0;
export const TRACK_CLIPMAP_CELL_BYTES = 4;

export interface SurfaceTrackStampInput {
  relEastM: number;
  relNorthM: number;
  headingRad: number;
  halfWidthM?: number;
}

export interface SurfaceTrackClipmapState {
  device: GPUDevice;
  bgl: GPUBindGroupLayout;
  clearPipeline: GPUComputePipeline;
  stampPipeline: GPUComputePipeline;
  cellBuffer: GPUBuffer;
  ubo: GPUBuffer;
  uboData: Float32Array;
  bindGroup: GPUBindGroup;
  compBgl?: GPUBindGroupLayout;
  compPipelines?: Map<GPUTextureFormat, GPURenderPipeline>;
  compUbo?: GPUBuffer;
  compUboData?: Float32Array;
}

export interface SurfaceTrackCompositeParams {
  device: GPUDevice;
  encoder: GPUCommandEncoder;
  currentView: GPUTextureView;
  targetView: GPUTextureView;
  depthView: GPUTextureView;
  sampler: GPUSampler;
  format: GPUTextureFormat;
  inverseProjection: Float32Array;
  inverseViewRotation: Float32Array;
  cameraPosWC: { x: number; y: number; z: number };
  sunDirWC: readonly [number, number, number];
  depthMode: number;
  nearPlane: number;
  farPlane: number;
  strength: number;
  stamps?: ReadonlyArray<SurfaceTrackStampInput>;
}

const trackStateByDevice = new WeakMap<GPUDevice, SurfaceTrackClipmapState>();

/**
 * Pure CPU reference evaluating the mass-conserving 1D cross-section integral
 * `trough + 2 * berm` for unit tests and balance verification.
 */
export function evaluateTrackCrossSectionBalance(
  halfWidthM: number,
  sampleStepM: number = 0.05,
): { troughArea: number; bermArea: number; netResidual: number } {
  const hw = Math.max(0.25, halfWidthM);
  const maxR = hw * 2.2;
  const smoothstep = (e0: number, e1: number, x: number): number => {
    const t = Math.max(
      0.0,
      Math.min(1.0, (x - e0) / Math.max(e1 - e0, 1.0e-6)),
    );
    return t * t * (3.0 - 2.0 * t);
  };
  let troughArea = 0;
  let bermArea = 0;
  const bermCenter = hw * 1.45;
  const bermHalf = Math.max(hw * 0.65, 0.2);
  for (let x = -maxR; x <= maxR; x += sampleStepM) {
    const ax = Math.abs(x);
    const trough = -(1.0 - smoothstep(hw * 0.5, hw * 0.95, ax)) * 0.85;
    const d = Math.abs(ax - bermCenter) / bermHalf;
    const berm = Math.max(0.0, 1.0 - d * d) * 0.725;
    troughArea += -trough * sampleStepM;
    bermArea += berm * sampleStepM;
  }
  return {
    troughArea,
    bermArea,
    netResidual: Math.abs(bermArea - troughArea),
  };
}

export function getOrCreateSurfaceTrackClipmap(
  device: GPUDevice,
): SurfaceTrackClipmapState {
  const existing = trackStateByDevice.get(device);
  if (existing) {
    return existing;
  }
  const bgl = makeBindGroupLayout(device, "SurfaceTrackClipmap BGL", [
    uniformBuffer(0, Stage.COMPUTE),
    storageBuffer(1, Stage.COMPUTE, { readOnly: false }),
  ]);
  const mod = device.createShaderModule({
    label: "SurfaceTrackStamp WGSL",
    code: SurfaceTrackStampWGSL,
  });
  const pl = device.createPipelineLayout({ bindGroupLayouts: [bgl] });
  const clearPipeline = device.createComputePipeline({
    label: "SurfaceTrack Clear",
    layout: pl,
    compute: { module: mod, entryPoint: "clearMain" },
  });
  const stampPipeline = device.createComputePipeline({
    label: "SurfaceTrack Stamp",
    layout: pl,
    compute: { module: mod, entryPoint: "stampMain" },
  });
  const cellBuffer = device.createBuffer({
    label: "SurfaceTrack 2048x2048 Storage",
    size:
      TRACK_CLIPMAP_GRID_SIZE *
      TRACK_CLIPMAP_GRID_SIZE *
      TRACK_CLIPMAP_CELL_BYTES,
    usage: GPUBufferUsage.STORAGE,
  });
  const uboData = new Float32Array(40);
  const ubo = device.createBuffer({
    label: "SurfaceTrack UB",
    size: uboData.byteLength,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const bindGroup = device.createBindGroup({
    layout: bgl,
    entries: [
      { binding: 0, resource: { buffer: ubo } },
      { binding: 1, resource: { buffer: cellBuffer } },
    ],
  });
  const state: SurfaceTrackClipmapState = {
    device,
    bgl,
    clearPipeline,
    stampPipeline,
    cellBuffer,
    ubo,
    uboData,
    bindGroup,
  };
  trackStateByDevice.set(device, state);
  return state;
}

export function dispatchSurfaceTrackStamps(
  device: GPUDevice,
  stamps: ReadonlyArray<SurfaceTrackStampInput>,
  decayFactor: number = 0.995,
): SurfaceTrackClipmapState | null {
  if (!stamps || stamps.length === 0) {
    return null;
  }
  const s = getOrCreateSurfaceTrackClipmap(device);
  const u = s.uboData;
  const count = Math.min(8, stamps.length);
  u[0] = TRACK_CLIPMAP_TEXELS_PER_METER;
  u[1] = TRACK_CLIPMAP_GRID_SIZE;
  u[2] = decayFactor;
  u[3] = count;
  u[4] = 0;
  u[5] = 0;
  u[6] = 1;
  u[7] = 0;
  for (let i = 0; i < count; i++) {
    const st = stamps[i];
    u[8 + i * 4 + 0] = st.relEastM;
    u[8 + i * 4 + 1] = st.relNorthM;
    u[8 + i * 4 + 2] = st.headingRad;
    u[8 + i * 4 + 3] = st.halfWidthM ?? 1.1;
  }
  device.queue.writeBuffer(s.ubo, 0, u as Float32Array<ArrayBuffer>);

  const enc = device.createCommandEncoder({ label: "SurfaceTrack Dispatch" });
  const pass = enc.beginComputePass({ label: "SurfaceTrack Stamp Pass" });
  pass.setPipeline(s.stampPipeline);
  pass.setBindGroup(0, s.bindGroup);
  pass.dispatchWorkgroups(
    TRACK_CLIPMAP_GRID_SIZE / 8,
    TRACK_CLIPMAP_GRID_SIZE / 8,
    1,
  );
  pass.end();
  device.queue.submit([enc.finish()]);
  return s;
}

/**
 * Composites toroidally stored `2048x2048` track relief onto terrain pixels via
 * depth reprojection and dispatches any new stamps first when provided.
 */
export function executeSurfaceTrackComposite(
  p: SurfaceTrackCompositeParams,
): boolean {
  if (p.strength <= 1.0e-5) {
    return false;
  }
  if (p.stamps && p.stamps.length > 0) {
    dispatchSurfaceTrackStamps(p.device, p.stamps);
  }
  const s = getOrCreateSurfaceTrackClipmap(p.device);
  if (!s.compBgl) {
    s.compBgl = makeBindGroupLayout(p.device, "SurfaceTrackComposite BGL", [
      textureEntry(0, Stage.FRAGMENT),
      textureEntry(1, Stage.FRAGMENT, { sampleType: "unfilterable-float" }),
      samplerEntry(2, Stage.FRAGMENT),
      storageBuffer(3, Stage.FRAGMENT, { readOnly: true }),
      uniformBuffer(4, Stage.FRAGMENT),
    ]);
    s.compPipelines = new Map();
    s.compUboData = new Float32Array(52);
    s.compUbo = p.device.createBuffer({
      label: "SurfaceTrackComposite UB",
      size: s.compUboData.byteLength,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
  }
  let pipe = s.compPipelines!.get(p.format);
  if (!pipe) {
    const mod = p.device.createShaderModule({
      label: "SurfaceTrackComposite WGSL",
      code: SurfaceTrackCompositeWGSL,
    });
    pipe = p.device.createRenderPipeline({
      label: `SurfaceTrackComposite [${p.format}]`,
      layout: p.device.createPipelineLayout({
        bindGroupLayouts: [s.compBgl],
      }),
      vertex: { module: mod, entryPoint: "vertexMain" },
      fragment: {
        module: mod,
        entryPoint: "fragmentMain",
        targets: [{ format: p.format }],
      },
      primitive: { topology: "triangle-list" },
    });
    s.compPipelines!.set(p.format, pipe);
  }
  const len = Math.max(
    1.0,
    Math.hypot(p.cameraPosWC.x, p.cameraPosWC.y, p.cameraPosWC.z),
  );
  const upX = p.cameraPosWC.x / len;
  const upY = p.cameraPosWC.y / len;
  const upZ = p.cameraPosWC.z / len;
  let eastX = -upY;
  let eastY = upX;
  const eastZ = 0.0;
  const eastLen = Math.hypot(eastX, eastY, eastZ);
  if (eastLen > 1.0e-5) {
    eastX /= eastLen;
    eastY /= eastLen;
  } else {
    eastX = 1.0;
    eastY = 0.0;
  }
  const northX = upY * eastZ - upZ * eastY;
  const northY = upZ * eastX - upX * eastZ;
  const northZ = upX * eastY - upY * eastX;

  const u = s.compUboData!;
  u.set(p.inverseProjection.subarray(0, 16), 0);
  u.set(p.inverseViewRotation.subarray(0, 16), 16);
  u[32] = eastX;
  u[33] = eastY;
  u[34] = eastZ;
  u[35] = TRACK_CLIPMAP_GRID_SIZE;
  u[36] = northX;
  u[37] = northY;
  u[38] = northZ;
  u[39] = TRACK_CLIPMAP_TEXELS_PER_METER;
  u[40] = upX;
  u[41] = upY;
  u[42] = upZ;
  u[43] = p.depthMode;
  u[44] = p.sunDirWC[0];
  u[45] = p.sunDirWC[1];
  u[46] = p.sunDirWC[2];
  u[47] = p.strength;
  u[48] = Math.max(1.0e-3, p.nearPlane);
  u[49] = Math.max(u[48] + 1.0, p.farPlane);
  u[50] = 0.0;
  u[51] = 0.0;
  p.device.queue.writeBuffer(s.compUbo!, 0, u as Float32Array<ArrayBuffer>);

  const bg = p.device.createBindGroup({
    layout: s.compBgl,
    entries: [
      { binding: 0, resource: p.currentView },
      { binding: 1, resource: p.depthView },
      { binding: 2, resource: p.sampler },
      { binding: 3, resource: { buffer: s.cellBuffer } },
      { binding: 4, resource: { buffer: s.compUbo! } },
    ],
  });
  const pass = p.encoder.beginRenderPass({
    label: "SurfaceTrack Composite Pass",
    colorAttachments: [
      {
        view: p.targetView,
        loadOp: "clear",
        clearValue: { r: 0, g: 0, b: 0, a: 1 },
        storeOp: "store",
      },
    ],
  });
  pass.setPipeline(pipe);
  pass.setBindGroup(0, bg);
  pass.draw(3);
  pass.end();
  return true;
}

export function destroySurfaceTrackClipmap(device: GPUDevice): void {
  const s = trackStateByDevice.get(device);
  if (!s) {
    return;
  }
  try {
    s.cellBuffer.destroy();
    s.ubo.destroy();
    s.compUbo?.destroy();
    s.compPipelines?.clear();
  } catch {
    // Lost-device cleanup guard.
  }
  trackStateByDevice.delete(device);
}
