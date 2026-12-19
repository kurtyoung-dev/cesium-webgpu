/// <reference types="@webgpu/types" />
/**
 * Opt-in temporal variance-clamped denoiser for screen-space reflections.
 * Allocated lazily only when `scene.ssrTemporalDenoise === true`, preserving the
 * single-pass default `executeSSR` pipeline and resource contract.
 *
 * @module WebGPUSSRTemporalFilter
 */

import SSRTemporalFilterWGSL from "../../Shaders/WebGPU/PostProcess/SSRTemporalFilter.js";
import { ShaderSourceId } from "./WebGPUShaderDefines.js";
import { WebGPUShaderModuleCache } from "./WebGPUShaderModuleCache.js";

const ssrTemporalModuleCaches = new WeakMap<
  GPUDevice,
  WebGPUShaderModuleCache
>();
function getSsrTemporalModuleCache(device: GPUDevice): WebGPUShaderModuleCache {
  let c = ssrTemporalModuleCaches.get(device);
  if (!c) {
    c = new WebGPUShaderModuleCache(device);
    ssrTemporalModuleCaches.set(device, c);
  }
  return c;
}
import {
  makeBindGroupLayout,
  sampler,
  texture,
  uniformBuffer,
  Stage,
} from "./WebGPUBindGroupLayoutHelpers.js";
import type { WebGPUPassTimestampProvider } from "./WebGPUPerformanceManager.js";

export interface SSRTemporalFilterState {
  shaderModule: GPUShaderModule | null;
  pipeline: GPURenderPipeline | null;
  pipelineMrt: GPURenderPipeline | null;
  pipelineCompositeMrt: GPURenderPipeline | null;
  bgl: GPUBindGroupLayout | null;
  bglComposite: GPUBindGroupLayout | null;
  layout: GPUPipelineLayout | null;
  layoutComposite: GPUPipelineLayout | null;
  ubo: GPUBuffer | null;
  sampler: GPUSampler | null;
  rawTexture: GPUTexture | null;
  rawView: GPUTextureView | null;
  historyTextures: [GPUTexture | null, GPUTexture | null];
  historyViews: [GPUTextureView | null, GPUTextureView | null];
  cachedBindGroups: [GPUBindGroup | null, GPUBindGroup | null];
  cachedDepthViews: [GPUTextureView | null, GPUTextureView | null];
  cachedCompositeBindGroups: [GPUBindGroup | null, GPUBindGroup | null];
  cachedCompositeDepthViews: [GPUTextureView | null, GPUTextureView | null];
  cachedCompositeColorViews: [GPUTextureView | null, GPUTextureView | null];
  historyIndex: 0 | 1;
  hasValidHistory: boolean;
  width: number;
  height: number;
  rawWidth: number;
  rawHeight: number;
  format: GPUTextureFormat | null;
  uniformData: Float32Array;
}

const TEMPORAL_UNIFORM_FLOATS = 44;

function multiplyMat4(
  a: ArrayLike<number>,
  b: ArrayLike<number>,
  out: Float32Array,
  offset: number,
): void {
  for (let c = 0; c < 4; c++) {
    const c4 = c * 4;
    const b0 = b[c4] ?? 0;
    const b1 = b[c4 + 1] ?? 0;
    const b2 = b[c4 + 2] ?? 0;
    const b3 = b[c4 + 3] ?? 0;
    for (let r = 0; r < 4; r++) {
      out[offset + c4 + r] =
        (a[r] ?? 0) * b0 +
        (a[4 + r] ?? 0) * b1 +
        (a[8 + r] ?? 0) * b2 +
        (a[12 + r] ?? 0) * b3;
    }
  }
}

export function createSSRTemporalFilterState(): SSRTemporalFilterState {
  return {
    shaderModule: null,
    pipeline: null,
    pipelineMrt: null,
    pipelineCompositeMrt: null,
    bgl: null,
    bglComposite: null,
    layout: null,
    layoutComposite: null,
    ubo: null,
    sampler: null,
    rawTexture: null,
    rawView: null,
    historyTextures: [null, null],
    historyViews: [null, null],
    cachedBindGroups: [null, null],
    cachedDepthViews: [null, null],
    cachedCompositeBindGroups: [null, null],
    cachedCompositeDepthViews: [null, null],
    cachedCompositeColorViews: [null, null],
    historyIndex: 0,
    hasValidHistory: false,
    width: 0,
    height: 0,
    rawWidth: 0,
    rawHeight: 0,
    format: null,
    uniformData: new Float32Array(TEMPORAL_UNIFORM_FLOATS),
  };
}

function ensureTemporalTargets(
  device: GPUDevice,
  state: SSRTemporalFilterState,
  width: number,
  height: number,
  format: GPUTextureFormat,
  halfResolution: boolean = false,
): void {
  const rawW = halfResolution ? Math.max(1, width >> 1) : width;
  const rawH = halfResolution ? Math.max(1, height >> 1) : height;
  if (
    state.rawTexture &&
    state.width === width &&
    state.height === height &&
    state.rawWidth === rawW &&
    state.rawHeight === rawH &&
    state.format === format
  ) {
    return;
  }
  state.rawTexture?.destroy();
  state.historyTextures[0]?.destroy();
  state.historyTextures[1]?.destroy();
  const fullDesc: GPUTextureDescriptor = {
    size: [width, height],
    format,
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
  };
  const rawDesc: GPUTextureDescriptor = {
    size: [rawW, rawH],
    format,
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
  };
  state.rawTexture = device.createTexture({
    ...rawDesc,
    label: "SSR Raw Target",
  });
  state.rawView = state.rawTexture.createView();
  state.historyTextures[0] = device.createTexture({
    ...fullDesc,
    label: "SSR History 0",
  });
  state.historyTextures[1] = device.createTexture({
    ...fullDesc,
    label: "SSR History 1",
  });
  state.historyViews[0] = state.historyTextures[0].createView();
  state.historyViews[1] = state.historyTextures[1].createView();
  state.hasValidHistory = false;
  state.width = width;
  state.height = height;
  state.rawWidth = rawW;
  state.rawHeight = rawH;
  state.cachedBindGroups = [null, null];
  state.cachedDepthViews = [null, null];
  state.cachedCompositeBindGroups = [null, null];
  state.cachedCompositeDepthViews = [null, null];
  state.cachedCompositeColorViews = [null, null];

  if (!state.bgl) {
    state.bgl = makeBindGroupLayout(device, "SSR Temporal BGL", [
      texture(0, Stage.FRAGMENT, { sampleType: "unfilterable-float" }),
      texture(1, Stage.FRAGMENT),
      texture(2, Stage.FRAGMENT, { sampleType: "unfilterable-float" }),
      sampler(3, Stage.FRAGMENT),
      uniformBuffer(4, Stage.FRAGMENT),
    ]);
  }
  if (!state.layout) {
    state.layout = device.createPipelineLayout({
      label: "SSR Temporal PL",
      bindGroupLayouts: [state.bgl],
    });
  }
  if (!state.sampler) {
    state.sampler = device.createSampler({
      magFilter: "linear",
      minFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
    });
  }
  if (!state.ubo) {
    state.ubo = device.createBuffer({
      label: "SSR Temporal UB",
      size: TEMPORAL_UNIFORM_FLOATS * 4,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
  }
  if (!state.pipeline || !state.pipelineMrt || state.format !== format) {
    const mod = getSsrTemporalModuleCache(device).getOrCreate(
      ShaderSourceId.VOLUMETRIC_FOG_COMPOSITE,
      SSRTemporalFilterWGSL,
      0,
      "SSR Temporal Shader",
      0x53535254,
    );
    state.shaderModule = mod;
    state.pipelineCompositeMrt = null;
    state.pipeline = device.createRenderPipeline({
      label: "SSR Temporal Pipeline",
      layout: state.layout,
      vertex: { module: mod, entryPoint: "vertexMain" },
      fragment: {
        module: mod,
        entryPoint: "fragmentMain",
        targets: [{ format }],
      },
      primitive: { topology: "triangle-list" },
    });
    state.pipelineMrt = device.createRenderPipeline({
      label: "SSR Temporal MRT Pipeline",
      layout: state.layout,
      vertex: { module: mod, entryPoint: "vertexMain" },
      fragment: {
        module: mod,
        entryPoint: "fragmentMainMrt",
        targets: [{ format }, { format }],
      },
      primitive: { topology: "triangle-list" },
    });
  }
  state.format = format;
}

function ensureCompositePipeline(
  device: GPUDevice,
  state: SSRTemporalFilterState,
): void {
  if (!state.format || !state.shaderModule) {
    return;
  }
  if (!state.bglComposite) {
    state.bglComposite = makeBindGroupLayout(
      device,
      "SSR Temporal Composite BGL",
      [
        texture(0, Stage.FRAGMENT, { sampleType: "unfilterable-float" }),
        texture(1, Stage.FRAGMENT),
        texture(2, Stage.FRAGMENT, { sampleType: "unfilterable-float" }),
        sampler(3, Stage.FRAGMENT),
        uniformBuffer(4, Stage.FRAGMENT),
        texture(5, Stage.FRAGMENT, { sampleType: "unfilterable-float" }),
      ],
    );
  }
  if (!state.layoutComposite) {
    state.layoutComposite = device.createPipelineLayout({
      label: "SSR Temporal Composite PL",
      bindGroupLayouts: [state.bglComposite],
    });
  }
  if (!state.pipelineCompositeMrt) {
    state.pipelineCompositeMrt = device.createRenderPipeline({
      label: "SSR Temporal Composite MRT Pipeline",
      layout: state.layoutComposite,
      vertex: { module: state.shaderModule, entryPoint: "vertexMain" },
      fragment: {
        module: state.shaderModule,
        entryPoint: "fragmentMainCompositeMrt",
        targets: [{ format: state.format }, { format: state.format }],
      },
      primitive: { topology: "triangle-list" },
    });
  }
}

export function resolveSSRIntermediateOutputView(
  device: GPUDevice,
  state: SSRTemporalFilterState,
  width: number,
  height: number,
  format: GPUTextureFormat,
  halfResolution: boolean = false,
): GPUTextureView {
  ensureTemporalTargets(device, state, width, height, format, halfResolution);
  return state.rawView!;
}

export function executeSSRTemporalResolve(
  device: GPUDevice,
  encoder: GPUCommandEncoder,
  state: SSRTemporalFilterState,
  depthView: GPUTextureView,
  outputView: GPUTextureView,
  inverseProjection: ArrayLike<number> | undefined,
  inverseView: ArrayLike<number> | undefined,
  previousViewProjection: ArrayLike<number> | undefined,
  logActiveFloat: number,
  logNear: number,
  logFar: number,
  colorView?: GPUTextureView | null,
  resetHistory: boolean = false,
  timestampProvider?: Partial<
    Pick<WebGPUPassTimestampProvider, "withRenderPassTimestamps">
  > | null,
): boolean {
  if (!state.pipeline || !state.rawView || !state.ubo) {
    return false;
  }
  const wrapPass = (desc: GPURenderPassDescriptor): GPURenderPassDescriptor =>
    timestampProvider?.withRenderPassTimestamps?.(desc) ?? desc;
  const useComposite = Boolean(colorView) && state.rawWidth < state.width;
  const u = state.uniformData;
  if (previousViewProjection && inverseView) {
    multiplyMat4(previousViewProjection, inverseView, u, 0);
  } else {
    u.fill(0, 0, 16);
    u[0] = 1;
    u[5] = 1;
    u[10] = 1;
    u[15] = 1;
  }
  if (inverseProjection) {
    for (let i = 0; i < 16; i++) {
      u[16 + i] = inverseProjection[i] ?? 0;
    }
  } else {
    u.fill(0, 16, 32);
    u[16] = 1;
    u[21] = 1;
    u[26] = 1;
    u[31] = 1;
  }
  u[32] = state.width;
  u[33] = state.height;
  u[34] = 1.0 / Math.max(state.width, 1);
  u[35] = 1.0 / Math.max(state.height, 1);
  u[36] = useComposite ? 0.72 : 0.85;
  u[37] = state.hasValidHistory && !resetHistory ? 1.0 : 0.0;
  u[38] = logActiveFloat;
  u[39] = 0.0;
  u[40] = logNear;
  u[41] = logFar;
  u[42] = 0.0;
  u[43] = 0.0;
  device.queue.writeBuffer(state.ubo, 0, u as Float32Array<ArrayBuffer>);

  const prevIdx = state.historyIndex;
  const nextIdx: 0 | 1 = prevIdx === 0 ? 1 : 0;
  const prevHistory = state.historyViews[prevIdx] ?? state.rawView;
  const nextHistory = state.historyViews[nextIdx];

  if (useComposite && colorView && nextHistory) {
    ensureCompositePipeline(device, state);
    if (state.pipelineCompositeMrt && state.bglComposite) {
      let cbg = state.cachedCompositeBindGroups[prevIdx];
      if (
        !cbg ||
        state.cachedCompositeDepthViews[prevIdx] !== depthView ||
        state.cachedCompositeColorViews[prevIdx] !== colorView
      ) {
        cbg = device.createBindGroup({
          layout: state.bglComposite,
          entries: [
            { binding: 0, resource: state.rawView },
            { binding: 1, resource: prevHistory },
            { binding: 2, resource: depthView },
            { binding: 3, resource: state.sampler! },
            { binding: 4, resource: { buffer: state.ubo } },
            { binding: 5, resource: colorView },
          ],
        });
        state.cachedCompositeBindGroups[prevIdx] = cbg;
        state.cachedCompositeDepthViews[prevIdx] = depthView;
        state.cachedCompositeColorViews[prevIdx] = colorView;
      }
      const pass = encoder.beginRenderPass(
        wrapPass({
          label: "SSR Half-Res Bilateral Composite MRT",
          colorAttachments: [
            {
              view: outputView,
              loadOp: "clear",
              clearValue: { r: 0, g: 0, b: 0, a: 1 },
              storeOp: "store",
            },
            {
              view: nextHistory,
              loadOp: "clear",
              clearValue: { r: 0, g: 0, b: 0, a: 0 },
              storeOp: "store",
            },
          ],
        }),
      );
      pass.setPipeline(state.pipelineCompositeMrt);
      pass.setBindGroup(0, cbg);
      pass.draw(3);
      pass.end();
      state.historyIndex = nextIdx;
      state.hasValidHistory = true;
      return true;
    }
  }
  let bg = state.cachedBindGroups[prevIdx];
  if (!bg || state.cachedDepthViews[prevIdx] !== depthView) {
    bg = device.createBindGroup({
      layout: state.bgl!,
      entries: [
        { binding: 0, resource: state.rawView },
        { binding: 1, resource: prevHistory },
        { binding: 2, resource: depthView },
        { binding: 3, resource: state.sampler! },
        { binding: 4, resource: { buffer: state.ubo } },
      ],
    });
    state.cachedBindGroups[prevIdx] = bg;
    state.cachedDepthViews[prevIdx] = depthView;
  }

  if (nextHistory && state.pipelineMrt) {
    const pass = encoder.beginRenderPass(
      wrapPass({
        label: "SSR Temporal Resolve MRT",
        colorAttachments: [
          {
            view: outputView,
            loadOp: "clear",
            clearValue: { r: 0, g: 0, b: 0, a: 1 },
            storeOp: "store",
          },
          {
            view: nextHistory,
            loadOp: "clear",
            clearValue: { r: 0, g: 0, b: 0, a: 1 },
            storeOp: "store",
          },
        ],
      }),
    );
    pass.setPipeline(state.pipelineMrt);
    pass.setBindGroup(0, bg);
    pass.draw(3);
    pass.end();
    state.historyIndex = nextIdx;
    state.hasValidHistory = true;
    return true;
  }

  const pass = encoder.beginRenderPass(
    wrapPass({
      label: "SSR Temporal Resolve",
      colorAttachments: [
        {
          view: outputView,
          loadOp: "clear",
          clearValue: { r: 0, g: 0, b: 0, a: 1 },
          storeOp: "store",
        },
      ],
    }),
  );
  pass.setPipeline(state.pipeline);
  pass.setBindGroup(0, bg);
  pass.draw(3);
  pass.end();
  if (nextHistory) {
    const histPass = encoder.beginRenderPass(
      wrapPass({
        label: "SSR Temporal History Write",
        colorAttachments: [
          {
            view: nextHistory,
            loadOp: "clear",
            clearValue: { r: 0, g: 0, b: 0, a: 1 },
            storeOp: "store",
          },
        ],
      }),
    );
    histPass.setPipeline(state.pipeline);
    histPass.setBindGroup(0, bg);
    histPass.draw(3);
    histPass.end();
    state.historyIndex = nextIdx;
    state.hasValidHistory = true;
  }
  return true;
}

export function destroySSRTemporalFilterState(
  state: SSRTemporalFilterState | undefined | null,
): void {
  if (!state) {
    return;
  }
  state.ubo?.destroy();
  state.rawTexture?.destroy();
  state.historyTextures[0]?.destroy();
  state.historyTextures[1]?.destroy();
  state.ubo = null;
  state.rawTexture = null;
  state.rawView = null;
  state.historyTextures = [null, null];
  state.historyViews = [null, null];
  state.cachedBindGroups = [null, null];
  state.cachedDepthViews = [null, null];
  state.cachedCompositeBindGroups = [null, null];
  state.cachedCompositeDepthViews = [null, null];
  state.cachedCompositeColorViews = [null, null];
  state.shaderModule = null;
  state.pipeline = null;
  state.pipelineMrt = null;
  state.pipelineCompositeMrt = null;
  state.bgl = null;
  state.bglComposite = null;
  state.layout = null;
  state.layoutComposite = null;
  state.sampler = null;
  state.hasValidHistory = false;
}
