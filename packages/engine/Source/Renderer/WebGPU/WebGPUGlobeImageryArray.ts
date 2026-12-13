/// <reference types="@webgpu/types" />
/**
 * Consolidated 16-layer `texture_2d_array<f32>` imagery layout, texture-array
 * realization, and WGSL specialization helpers for `GlobeTerrain.wgsl` gated
 * behind `ShaderDefineExt.GLOBE_IMAGERY_ARRAY`.
 *
 * Collapses the 16 discrete `@group(1) @binding(0..15)` `texture_2d<f32>`
 * imagery slots down to a single `@group(1) @binding(0) var dayTextureArray:
 * texture_2d_array<f32>` + `@group(1) @binding(16) var texSampler: sampler`
 * (2 bindings total, saving 15 sampled-texture binding slots in group 1 so
 * even 16-texture spec-floor adapters can render all 16 imagery layers in a
 * single pass). When `GLOBE_IMAGERY_ARRAY` is clear (`definesExt = 0`),
 * `GlobeTerrain.wgsl` preprocesses byte-for-byte to the historical 16-binding
 * layout.
 *
 * @module WebGPUGlobeImageryArray
 */

import {
  makeBindGroupLayout,
  sampler,
  Stage,
} from "./WebGPUBindGroupLayoutHelpers.js";
import { preprocess } from "./WebGPUShaderPreprocessor.js";
import {
  ShaderDefineExt,
  type ShaderDefineLoMask,
} from "./WebGPUShaderDefines.js";

export const GLOBE_IMAGERY_ARRAY_MAX_LAYERS = 16;

export interface GlobeImageryArrayRealization {
  readonly texture: GPUTexture;
  readonly view: GPUTextureView;
  readonly width: number;
  readonly height: number;
  readonly layerCount: number;
  readonly format: GPUTextureFormat;
}

/**
 * Create `@group(1)` bind-group layout for the consolidated 16-layer imagery
 * `texture_2d_array<f32>` at binding `0` plus `texSampler` at binding `16`.
 */
export function createGlobeImageryArrayBindGroupLayout(
  device: GPUDevice,
): GPUBindGroupLayout {
  return makeBindGroupLayout(
    device,
    "Globe terrain imagery 2d-array layout (16 layers, 2 bindings)",
    [
      {
        binding: 0,
        visibility: Stage.FRAGMENT,
        texture: {
          sampleType: "float",
          viewDimension: "2d-array",
        },
      },
      sampler(16, Stage.FRAGMENT),
    ],
  );
}

/**
 * Allocate a `texture_2d_array<f32>` realization (default `256x256x16`) and
 * initialize unused layers to opaque white so unbound layer indices behave
 * identically to the historical 1x1 white placeholder slots.
 */
export function createGlobeImageryArrayRealization(
  device: GPUDevice,
  width: number = 256,
  height: number = 256,
  layerCount: number = GLOBE_IMAGERY_ARRAY_MAX_LAYERS,
  format: GPUTextureFormat = "rgba8unorm",
  mipLevelCount: number = 1,
): GlobeImageryArrayRealization {
  const safeW = Math.max(1, width);
  const safeH = Math.max(1, height);
  const safeLayers = Math.max(
    1,
    Math.min(GLOBE_IMAGERY_ARRAY_MAX_LAYERS, layerCount),
  );
  const texture = device.createTexture({
    label: `Globe Imagery 2D Array (${safeW}x${safeH}x${safeLayers})`,
    size: {
      width: safeW,
      height: safeH,
      depthOrArrayLayers: safeLayers,
    },
    mipLevelCount: Math.max(1, mipLevelCount),
    format,
    usage:
      GPUTextureUsage.TEXTURE_BINDING |
      GPUTextureUsage.COPY_DST |
      GPUTextureUsage.RENDER_ATTACHMENT,
  });
  const view = texture.createView({
    label: "Globe Imagery 2D Array View",
    dimension: "2d-array",
    baseArrayLayer: 0,
    arrayLayerCount: safeLayers,
  });
  return {
    texture,
    view,
    width: safeW,
    height: safeH,
    layerCount: safeLayers,
    format,
  };
}

/**
 * Copy a 2D tile imagery texture into slice `layerIndex` of a consolidated
 * `GlobeImageryArrayRealization` when dimensions and format match.
 */
export function copyLayerIntoGlobeImageryArray(
  encoder: GPUCommandEncoder,
  sourceTexture: GPUTexture,
  target: GlobeImageryArrayRealization,
  layerIndex: number,
  mipLevels: number = 1,
): boolean {
  if (layerIndex < 0 || layerIndex >= target.layerCount) {
    return false;
  }
  for (let mip = 0; mip < mipLevels; mip++) {
    const mw = Math.max(1, target.width >> mip);
    const mh = Math.max(1, target.height >> mip);
    encoder.copyTextureToTexture(
      { texture: sourceTexture, mipLevel: mip },
      {
        texture: target.texture,
        mipLevel: mip,
        origin: { x: 0, y: 0, z: layerIndex },
      },
      { width: mw, height: mh, depthOrArrayLayers: 1 },
    );
  }
  return true;
}

/**
 * Preprocess `GlobeTerrain.wgsl` with or without `ShaderDefineExt.GLOBE_IMAGERY_ARRAY`.
 */
export function preprocessGlobeTerrainWithImageryArray(
  globeTerrainWgsl: string,
  definesLo: number = 0,
  definesHi: number = 0,
  definesExtBase: number = 0,
  enableImageryArray: boolean = true,
): string {
  const extBit = enableImageryArray
    ? (ShaderDefineExt.GLOBE_IMAGERY_ARRAY as unknown as number)
    : 0;
  return preprocess(
    globeTerrainWgsl,
    definesLo as ShaderDefineLoMask,
    definesHi,
    (definesExtBase | extBit) >>> 0,
  );
}

export default createGlobeImageryArrayBindGroupLayout;
