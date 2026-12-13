/// <reference types="@webgpu/types" />
/**
 * Pipeline layout, shader module cache, and render pipeline resolution helpers
 * extracted from {@link WebGPUWeatherRenderer} to keep modules compact and
 * support dynamic output target formats (e.g. `rgba16float` in pre-tonemap
 * linear-HDR composition vs swapchain `bgra8unorm` in SDR).
 *
 * @private
 */

import WeatherParticlesWGSL from "../../Shaders/WebGPU/Compute/WeatherParticles.js";
import WeatherParticleRenderWGSL from "../../Shaders/WebGPU/Compute/WeatherParticleRender.js";
import {
  makeBindGroupLayout,
  uniformBuffer,
  storageBuffer,
  texture,
  Stage,
} from "./WebGPUBindGroupLayoutHelpers.js";
import { ShaderSourceId } from "./WebGPUShaderDefines.js";
import { WebGPUShaderModuleCache } from "./WebGPUShaderModuleCache.js";
import type {
  WebGPURenderPipelineCache,
  WebGPURenderPipelineDescriptor,
} from "./WebGPURenderPipelineCache.js";
import { resolveSceneDepthStencil } from "./WebGPUDepthConfig.js";

export interface WeatherRenderPipelineHostCache {
  renderPipeline: GPURenderPipeline | null;
  renderBindGroupLayout: GPUBindGroupLayout | null;
  fallbackDepthTexture: GPUTexture | null;
  fallbackDepthView: GPUTextureView | null;
  renderUniformBuffer: GPUBuffer | null;
  renderInitialized: boolean;
  renderPipelineRequestPending: boolean;
  renderPipelineDescriptor: WebGPURenderPipelineDescriptor | null;
  renderPipelineFormat?: GPUTextureFormat;
  renderPipelineDepthFormat?: GPUTextureFormat;
}

export interface WeatherLayout {
  bindings: GPUBindGroupLayout;
  pipeline: GPUPipelineLayout;
}

const _weatherShaderModuleCaches = new WeakMap<
  GPUDevice,
  WebGPUShaderModuleCache
>();
const computeLayouts = new WeakMap<GPUDevice, WeatherLayout>();
const renderLayouts = new WeakMap<GPUDevice, WeatherLayout>();

export function getWeatherShaderModuleCache(
  device: GPUDevice,
): WebGPUShaderModuleCache {
  let cache = _weatherShaderModuleCaches.get(device);
  if (!cache) {
    cache = new WebGPUShaderModuleCache(device);
    _weatherShaderModuleCaches.set(device, cache);
  }
  return cache;
}

export function weatherLayout(
  device: GPUDevice,
  render: boolean,
): WeatherLayout {
  const layouts = render ? renderLayouts : computeLayouts;
  let layout = layouts.get(device);
  if (!layout) {
    const bindings = render
      ? makeBindGroupLayout(device, "Weather render BGL", [
          storageBuffer(0, Stage.VERTEX, { readOnly: true }),
          uniformBuffer(1, Stage.VERTEX_FRAGMENT),
          texture(2, Stage.FRAGMENT, { sampleType: "unfilterable-float" }),
        ])
      : makeBindGroupLayout(device, "Weather BGL", [
          storageBuffer(0, Stage.COMPUTE),
          uniformBuffer(1, Stage.COMPUTE),
        ]);
    layout = {
      bindings,
      pipeline: device.createPipelineLayout({ bindGroupLayouts: [bindings] }),
    };
    layouts.set(device, layout);
  }
  return layout;
}

export function getWeatherComputeShaderModule(
  device: GPUDevice,
): GPUShaderModule {
  return getWeatherShaderModuleCache(device).getOrCreate(
    ShaderSourceId.WEATHER_PARTICLES_COMPUTE,
    WeatherParticlesWGSL,
    0,
    "WeatherParticles compute",
  );
}

/**
 * Initialize or retarget the weather particle render pipeline descriptor for
 * the active `(format, depthFormat)` target pair.
 */
export function initializeWeatherRenderPipeline(
  device: GPUDevice,
  cache: WeatherRenderPipelineHostCache,
  format: GPUTextureFormat,
  depthFormat: GPUTextureFormat,
  renderUniformSize: number,
): void {
  const formatChanged =
    cache.renderInitialized &&
    (cache.renderPipelineFormat !== format ||
      cache.renderPipelineDepthFormat !== depthFormat);
  if (cache.renderInitialized && !formatChanged) {
    return;
  }
  if (formatChanged) {
    cache.renderPipeline = null;
    cache.renderPipelineRequestPending = false;
  }

  const shaderModule = getWeatherShaderModuleCache(device).getOrCreate(
    ShaderSourceId.WEATHER_PARTICLE_RENDER,
    WeatherParticleRenderWGSL,
    0,
    "WeatherParticle render",
  );

  const layout = weatherLayout(device, true);
  cache.renderBindGroupLayout = layout.bindings;
  const pipelineLayout = layout.pipeline;

  if (!cache.fallbackDepthView) {
    if (typeof device.createTexture === "function") {
      const texUsage =
        typeof GPUTextureUsage !== "undefined"
          ? GPUTextureUsage.TEXTURE_BINDING
          : 0x04;
      cache.fallbackDepthTexture = device.createTexture({
        label: "Weather fallback scene depth",
        size: { width: 1, height: 1, depthOrArrayLayers: 1 },
        format: "r32float",
        usage: texUsage,
      });
      cache.fallbackDepthView = cache.fallbackDepthTexture.createView();
    } else {
      cache.fallbackDepthView = {} as unknown as GPUTextureView;
    }
  }

  cache.renderPipelineDescriptor = {
    name: "Weather particle render",
    layout: pipelineLayout,
    vertex: {
      module: shaderModule,
      entryPoint: "vertexMain",
    },
    fragment: {
      module: shaderModule,
      entryPoint: "fragmentMain",
      targets: [
        {
          format,
          blend: {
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
          },
        },
      ],
    },
    primitive: { topology: "triangle-list", cullMode: "none" },
    depthStencil: {
      format: depthFormat,
      depthWriteEnabled: false,
      depthCompare: "less-equal",
    },
  };

  if (!cache.renderUniformBuffer) {
    cache.renderUniformBuffer = device.createBuffer({
      label: "Weather render uniforms",
      size: renderUniformSize,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
  }

  cache.renderPipelineFormat = format;
  cache.renderPipelineDepthFormat = depthFormat;
  cache.renderInitialized = true;
}

/**
 * Resolve the weather render pipeline through the central pipeline cache.
 * Returns true when ready, false while async compilation is still in flight.
 */
export function tryResolveWeatherRenderPipeline(
  device: GPUDevice,
  pipelineCache: WebGPURenderPipelineCache | null | undefined,
  cache: WeatherRenderPipelineHostCache,
): boolean {
  if (cache.renderPipeline) {
    return true;
  }
  const desc = cache.renderPipelineDescriptor;
  if (!desc) {
    return false;
  }

  if (pipelineCache) {
    const sync = pipelineCache.getPipelineSync(desc);
    if (sync) {
      cache.renderPipeline = sync;
      cache.renderPipelineRequestPending = false;
      return true;
    }
    if (!cache.renderPipelineRequestPending) {
      cache.renderPipelineRequestPending = true;
      pipelineCache
        .getPipeline(desc)
        .then((p) => {
          cache.renderPipeline = p;
          cache.renderPipelineRequestPending = false;
        })
        .catch(() => {
          cache.renderPipelineRequestPending = false;
        });
    }
    return false;
  }

  cache.renderPipeline = device.createRenderPipeline({
    label: desc.name,
    layout: desc.layout ?? "auto",
    vertex: {
      module: desc.vertex.module,
      entryPoint: desc.vertex.entryPoint,
      buffers: desc.vertex.buffers,
    },
    fragment: desc.fragment
      ? {
          module: desc.fragment.module,
          entryPoint: desc.fragment.entryPoint,
          targets: desc.fragment.targets,
        }
      : undefined,
    primitive: desc.primitive,
    depthStencil: resolveSceneDepthStencil(device, desc.depthStencil),
    multisample: desc.multisample,
  });
  return true;
}
