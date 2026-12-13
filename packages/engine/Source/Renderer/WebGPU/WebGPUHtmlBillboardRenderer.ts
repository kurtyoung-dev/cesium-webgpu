/// <reference types="@webgpu/types" />
/**
 * WebGPU RTE camera-facing billboard renderer for `HtmlBillboardCollection` (`Wave 14B`).
 *
 * Uses `Pass.TRANSLUCENT` with `0` G-buffer bindings, hardware
 * `resolveSceneDepthStencil`, `makeSceneFBTargets(colorFormat, { translucent: true })`,
 * `cmd._shaderCode` left unset, and deterministic `GPUTexture`/`GPUBuffer` destruction.
 *
 * @module WebGPUHtmlBillboardRenderer
 */

import { Cartesian3, Matrix4 } from "@cesium/core";
import Pass from "../Pass.js";
import HtmlBillboardWGSL from "../../Shaders/WebGPU/Primitive/HtmlBillboard.js";
import {
  rasterizeHtmlBillboardSurface,
  type HtmlBillboardCollection,
  type HtmlBillboardEntry,
} from "../../Scene/HtmlBillboardCollection.js";
import {
  makeBindGroupLayout,
  sampler,
  texture,
  uniformBuffer,
  Stage,
} from "./WebGPUBindGroupLayoutHelpers.js";
import { resolveSceneDepthStencil } from "./WebGPUDepthConfig.js";
import { isDeviceReverseZ } from "./WebGPUDeviceInvalidationBus.js";
import WebGPUDrawCommand from "./WebGPUDrawCommand.js";
import {
  isSceneFBMrtMode,
  makeSceneFBTargets,
} from "./WebGPUSceneFBTargetHelpers.js";
import type { WebGPUContext } from "./WebGPUContext.js";

const QUAD_VERTS = new Float32Array([-1, -1, 1, -1, 1, 1, -1, -1, 1, 1, -1, 1]);

const BUF_VERTEX =
  typeof GPUBufferUsage !== "undefined"
    ? GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST
    : 0x28;
const BUF_UNIFORM =
  typeof GPUBufferUsage !== "undefined"
    ? GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    : 0x48;
const TEX_USAGE =
  typeof GPUTextureUsage !== "undefined"
    ? GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    : 0x06;

interface BillboardGpuSlot {
  tex: GPUTexture;
  view: GPUTextureView;
  ubo: GPUBuffer;
  bg: GPUBindGroup;
  width: number;
  height: number;
  mode: string;
}

interface CollectionGpuState {
  device: GPUDevice;
  vb: GPUBuffer;
  sampler: GPUSampler;
  bgl: GPUBindGroupLayout;
  module: GPUShaderModule;
  pipelines: Map<string, GPURenderPipeline>;
  slots: Map<string, BillboardGpuSlot>;
  activeIds: Set<string>;
  uboData: Float32Array;
  drawCalls: number;
  destroy: (prim: HtmlBillboardCollection) => void;
}

const scratchRelEye = new Cartesian3();
const scratchVp = new Float32Array(16);

function getOrCreatePipeline(
  device: GPUDevice,
  state: CollectionGpuState,
  colorFormat: GPUTextureFormat,
  depthFormat: GPUTextureFormat,
  sampleCount: number,
): GPURenderPipeline {
  const depthStencil = resolveSceneDepthStencil(device, {
    format: depthFormat,
    depthWriteEnabled: false,
    depthCompare: "less-equal",
  });
  const reverseZ = isDeviceReverseZ(device) ? 1 : 0;
  const mrt = isSceneFBMrtMode() ? 1 : 0;
  const key = `${colorFormat}:${depthStencil.format}:${reverseZ}:${sampleCount}:${mrt}`;
  const existing = state.pipelines.get(key);
  if (existing) {
    return existing;
  }
  const pipeline = device.createRenderPipeline({
    label: `HtmlBillboard [${key}]`,
    layout: device.createPipelineLayout({ bindGroupLayouts: [state.bgl] }),
    vertex: {
      module: state.module,
      entryPoint: "vertexMain",
      constants: { OVR_REVERSE_Z: reverseZ },
      buffers: [
        {
          arrayStride: 8,
          attributes: [{ shaderLocation: 0, offset: 0, format: "float32x2" }],
        },
      ],
    },
    fragment: {
      module: state.module,
      entryPoint: "fragmentMain",
      targets: makeSceneFBTargets(colorFormat, {
        translucent: true,
        blend: {
          color: {
            srcFactor: "one",
            dstFactor: "one-minus-src-alpha",
            operation: "add",
          },
          alpha: {
            srcFactor: "one",
            dstFactor: "one-minus-src-alpha",
            operation: "add",
          },
        },
      }),
    },
    primitive: { topology: "triangle-list", cullMode: "none" },
    depthStencil,
    multisample: { count: Math.max(1, sampleCount) },
  });
  state.pipelines.set(key, pipeline);
  return pipeline;
}

function ensureSlot(
  device: GPUDevice,
  state: CollectionGpuState,
  entry: HtmlBillboardEntry,
): BillboardGpuSlot {
  const existing = state.slots.get(entry.id);
  if (existing && !entry._dirty) {
    return existing;
  }
  const surf = rasterizeHtmlBillboardSurface(entry);
  if (
    existing &&
    existing.width === surf.width &&
    existing.height === surf.height
  ) {
    device.queue.writeTexture(
      { texture: existing.tex },
      surf.data as Uint8Array<ArrayBuffer>,
      { bytesPerRow: surf.width * 4, rowsPerImage: surf.height },
      { width: surf.width, height: surf.height, depthOrArrayLayers: 1 },
    );
    existing.mode = surf.mode;
    entry._dirty = false;
    return existing;
  }
  if (existing) {
    existing.tex.destroy();
    existing.ubo.destroy();
  }
  const tex = device.createTexture({
    label: `HtmlBillboard_Tex_${entry.id}`,
    size: [surf.width, surf.height, 1],
    format: "rgba8unorm",
    usage: TEX_USAGE,
  });
  device.queue.writeTexture(
    { texture: tex },
    surf.data as Uint8Array<ArrayBuffer>,
    { bytesPerRow: surf.width * 4, rowsPerImage: surf.height },
    { width: surf.width, height: surf.height, depthOrArrayLayers: 1 },
  );
  const view = tex.createView();
  const ubo = device.createBuffer({
    label: `HtmlBillboard_UBO_${entry.id}`,
    size: 112,
    usage: BUF_UNIFORM,
  });
  const bg = device.createBindGroup({
    label: `HtmlBillboard_BG_${entry.id}`,
    layout: state.bgl,
    entries: [
      { binding: 0, resource: { buffer: ubo } },
      { binding: 1, resource: view },
      { binding: 2, resource: state.sampler },
    ],
  });
  entry._dirty = false;
  const slot: BillboardGpuSlot = {
    tex,
    view,
    ubo,
    bg,
    width: surf.width,
    height: surf.height,
    mode: surf.mode,
  };
  state.slots.set(entry.id, slot);
  return slot;
}

export function updateWebGPUHtmlBillboardCollection(
  collection: HtmlBillboardCollection,
  frameState: {
    context: WebGPUContext;
    camera: { positionWC: Cartesian3 };
    commandList: unknown[];
    drawingBufferWidth?: number;
    drawingBufferHeight?: number;
  },
): void {
  const context = frameState?.context;
  const device = context?.device;
  let state = collection._webgpuState as CollectionGpuState | undefined;
  if (!device || !collection.show || collection.length === 0) {
    if (state && collection.length === 0 && state.slots.size > 0) {
      for (const slot of state.slots.values()) {
        slot.tex.destroy();
        slot.ubo.destroy();
      }
      state.slots.clear();
    }
    return;
  }
  if (!state || state.device !== device) {
    if (state) {
      destroyWebGPUHtmlBillboardCollectionResources(collection);
    }
    const vb = device.createBuffer({
      label: "HtmlBillboard Quad VB",
      size: QUAD_VERTS.byteLength,
      usage: BUF_VERTEX,
    });
    device.queue.writeBuffer(vb, 0, QUAD_VERTS);
    const smp = device.createSampler({
      label: "HtmlBillboard Sampler",
      magFilter: "linear",
      minFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
    });
    const bgl = makeBindGroupLayout(device, "HtmlBillboard BGL", [
      uniformBuffer(0, Stage.VERTEX_FRAGMENT, { minBindingSize: 112 }),
      texture(1, Stage.FRAGMENT, { sampleType: "float", viewDimension: "2d" }),
      sampler(2, Stage.FRAGMENT, "filtering"),
    ]);
    const module = device.createShaderModule({
      label: "HtmlBillboard.wgsl",
      code: HtmlBillboardWGSL,
    });
    state = {
      device,
      vb,
      sampler: smp,
      bgl,
      module,
      pipelines: new Map(),
      slots: new Map(),
      activeIds: new Set(),
      uboData: new Float32Array(28),
      drawCalls: 0,
      destroy: destroyWebGPUHtmlBillboardCollectionResources,
    };
    collection._webgpuState = state;
  }

  const ctxViewProj =
    context.uniformState?.viewProjectionRelativeToEye ??
    context.uniformState?.viewProjection;
  if (!ctxViewProj) {
    return;
  }
  Matrix4.toArray(ctxViewProj, scratchVp);
  const camWC = frameState.camera.positionWC;
  const vpW =
    context.drawingBufferWidth ?? frameState.drawingBufferWidth ?? 1280;
  const vpH =
    context.drawingBufferHeight ?? frameState.drawingBufferHeight ?? 720;
  const ctxMeta = context as unknown as {
    scenePipelineFormat?: GPUTextureFormat;
    _scenePipelineFormat?: GPUTextureFormat;
    _msaaSamples?: number;
    msaaSamples?: number;
    sampleCount?: number;
  };
  const colorFormat =
    ctxMeta.scenePipelineFormat ??
    ctxMeta._scenePipelineFormat ??
    "rgba16float";
  const depthFormat = context.depthFormat ?? "depth24plus-stencil8";
  const sampleCount =
    ctxMeta._msaaSamples ?? ctxMeta.msaaSamples ?? ctxMeta.sampleCount ?? 1;
  const pipeline = getOrCreatePipeline(
    device,
    state,
    colorFormat,
    depthFormat,
    sampleCount,
  );

  state.activeIds.clear();
  for (const entry of collection.billboards) {
    state.activeIds.add(entry.id);
    if (!entry.show) {
      continue;
    }
    const slot = ensureSlot(device, state, entry);
    Cartesian3.subtract(entry.position, camWC, scratchRelEye);
    const u = state.uboData;
    u.set(scratchVp, 0);
    u[16] = scratchRelEye.x;
    u[17] = scratchRelEye.y;
    u[18] = scratchRelEye.z;
    u[19] = entry.scale;
    u[20] = entry.width;
    u[21] = entry.height;
    u[22] = entry.pixelOffset.x;
    u[23] = entry.pixelOffset.y;
    u[24] = vpW;
    u[25] = vpH;
    u[26] = 1.0;
    u[27] = 0.1;
    device.queue.writeBuffer(slot.ubo, 0, u as Float32Array<ArrayBuffer>);

    const cmd = new WebGPUDrawCommand({
      pipeline,
      bindGroups: [slot.bg],
      vertexBuffers: [state.vb],
      vertexCount: 6,
      pass: Pass.TRANSLUCENT,
      boundingVolume: collection._boundingSphere,
      owner:
        collection as unknown as import("./WebGPUDrawCommand.js").WebGPUCommandOwner,
    });
    cmd._shaderCode = undefined;
    frameState.commandList.push(cmd);
    state.drawCalls++;
  }
  for (const [id, slot] of state.slots) {
    if (!state.activeIds.has(id)) {
      slot.tex.destroy();
      slot.ubo.destroy();
      state.slots.delete(id);
    }
  }
}

export function destroyWebGPUHtmlBillboardCollectionResources(
  collection: HtmlBillboardCollection,
): void {
  const state = collection._webgpuState as CollectionGpuState | undefined;
  if (!state) {
    return;
  }
  for (const slot of state.slots.values()) {
    slot.tex.destroy();
    slot.ubo.destroy();
  }
  state.slots.clear();
  state.vb.destroy();
  collection._webgpuState = undefined;
}

export function getWebGPUHtmlBillboardCollectionStatistics(
  collection: HtmlBillboardCollection,
): { activeSlots: number; drawCalls: number } {
  const state = collection._webgpuState as CollectionGpuState | undefined;
  return {
    activeSlots: state?.slots.size ?? 0,
    drawCalls: state?.drawCalls ?? 0,
  };
}
