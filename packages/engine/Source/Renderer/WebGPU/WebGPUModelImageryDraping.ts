/// <reference types="@webgpu/types" />
/**
 * 3D Tiles imagery draping (`tileset.imageryLayers`) for WebGPU models.
 *
 * Packs visible/ready imagery tiles intersecting the model into a reusable
 * `texture_2d_array<f32>` (binding 57) plus a 528-byte uniform buffer
 * (binding 56), reusing `@group(3) @binding(9)` `atmosphereLutSampler` so no
 * extra fragment sampler slot is consumed.
 *
 * @module WebGPUModelImageryDraping
 * @private
 */

import { defined } from "@cesium/core";
import ImageryState from "../../Scene/ImageryState.js";
import { getWebGPUTextureForDevice } from "./Stubs/WebGLStubTexture.js";
import {
  resolveModelVectorAndOutlineBindings,
  type ResolvedModelVectorAndOutlineBindings,
} from "./WebGPUModelVectorAndOutlineHelpers.js";
import { ShaderDefineExt2 } from "./WebGPUShaderDefines.js";
import type { StubTextureWrapper } from "./Stubs/WebGLStubTypes.js";
import type {
  ModelLike,
  ModelWebGPUCache,
  PipelineCacheLike,
  PrimitiveGeometry,
  PrimitiveRenderData,
} from "./WebGPUModelTypes.js";

export const MODEL_IMAGERY_UBO_BINDING = 56;
export const MODEL_IMAGERY_ARRAY_BINDING = 57;
export const MAX_MODEL_IMAGERY_TILES = 8;
export const MODEL_IMAGERY_UBO_BYTE_LENGTH = 528;
export const MODEL_IMAGERY_TILE_SIZE = 256;

const MERCATOR_MAX_LAT = 1.4844222297453322;

export interface ModelImageryDrapingState {
  uboBuffer: GPUBuffer | null;
  uboData: Float32Array;
  arrayTexture: GPUTexture | null;
  arrayView: GPUTextureView | null;
  entries: GPUBindGroupEntry[] | null;
  lastTileKey: string;
}

export interface ResolvedModelImageryDraping {
  active: boolean;
  definesExt2: number;
  entries: GPUBindGroupEntry[] | null;
}

export interface ResolvedModelExt2AndImageryBindings extends ResolvedModelVectorAndOutlineBindings {
  imageryActive: boolean;
}

interface ImageryRectLike {
  west?: number;
  south?: number;
  east?: number;
  north?: number;
}

interface ImageryTileLike {
  state?: number;
  level?: number;
  x?: number;
  y?: number;
  rectangle?: ImageryRectLike;
  texture?:
    (StubTextureWrapper & { _texture?: StubTextureWrapper | null }) | null;
  _webgpuMercatorTexture?: GPUTexture | null;
  _webgpuReprojectedTexture?: GPUTexture | null;
}

interface ImageryLayerLike {
  show?: boolean;
  alpha?: number;
  brightness?: number;
  contrast?: number;
  gamma?: number;
  hue?: number;
  saturation?: number;
  splitDirection?: number;
  cutoutRectangle?: ImageryRectLike | null;
  imageryProvider?: {
    tilingScheme?: {
      projection?: {
        constructor?: { name?: string };
      } | null;
    } | null;
  } | null;
  _imageryCache?: Record<string, ImageryTileLike | undefined> | null;
}

interface ImageryCoverageLike {
  imagery?: ImageryTileLike | null;
}

interface ModelPrimitiveImageryLike {
  _runtimePrimitive?: unknown;
  _currentImageryLayers?: ImageryLayerLike[];
  _coveragesPerLayer?: ImageryCoverageLike[][];
}

interface ImageryLayerCollectionLike {
  length?: number;
  get?(index: number): ImageryLayerLike | undefined;
}

interface ModelWithImageryLike extends ModelLike {
  imageryLayers?: ImageryLayerCollectionLike | null;
  _modelImagery?: {
    _modelPrimitiveImageries?: ModelPrimitiveImageryLike[] | null;
  } | null;
}

interface BlitTileCandidate {
  layer: ImageryLayerLike;
  imagery: ImageryTileLike;
  view: GPUTextureView;
  flipY: boolean;
  forceMercator?: boolean;
  keyPart: string;
}

interface DeviceBlitResources {
  bgl: GPUBindGroupLayout;
  sampler: GPUSampler;
  pipelineNormal: GPURenderPipeline;
  pipelineFlipY: GPURenderPipeline;
}

const _deviceBlitCache = new WeakMap<GPUDevice, DeviceBlitResources>();
const _gpuTexViewCache = new WeakMap<GPUTexture, GPUTextureView>();

function getOrCreateCachedView(tex: GPUTexture): GPUTextureView {
  let view = _gpuTexViewCache.get(tex);
  if (!defined(view)) {
    view = tex.createView();
    _gpuTexViewCache.set(tex, view);
  }
  return view;
}

function latToMercatorY(lat: number): number {
  const clamped = Math.max(-MERCATOR_MAX_LAT, Math.min(MERCATOR_MAX_LAT, lat));
  return Math.log(Math.tan(Math.PI * 0.25 + clamped * 0.5));
}

function isWebMercatorLayer(layer: ImageryLayerLike): boolean {
  const projName =
    layer.imageryProvider?.tilingScheme?.projection?.constructor?.name;
  return projName === "WebMercatorProjection";
}

function resolveTileView(
  tile: ImageryTileLike | null | undefined,
  device: GPUDevice,
  resourceGeneration: number,
): { view: GPUTextureView; flipY: boolean; forceMercator?: boolean } | null {
  if (!defined(tile) || tile.state !== ImageryState.READY) {
    return null;
  }
  if (defined(tile._webgpuMercatorTexture)) {
    return {
      view: getOrCreateCachedView(tile._webgpuMercatorTexture),
      flipY: false,
      forceMercator: true,
    };
  }
  if (defined(tile._webgpuReprojectedTexture)) {
    return {
      view: getOrCreateCachedView(tile._webgpuReprojectedTexture),
      flipY: false,
      forceMercator: false,
    };
  }
  if (!defined(tile.texture)) {
    return null;
  }
  const rawTex = tile.texture._texture ?? tile.texture;
  const resolved = getWebGPUTextureForDevice(
    rawTex as StubTextureWrapper,
    device,
    resourceGeneration,
  );
  if (!defined(resolved?.view)) {
    return null;
  }
  return {
    view: resolved.view,
    flipY: Boolean((rawTex as { flipY?: boolean }).flipY),
  };
}

function collectReadyImageryTiles(
  device: GPUDevice,
  model: ModelWithImageryLike,
  cache: ModelWebGPUCache,
  primCache?: PrimitiveRenderData | null,
): BlitTileCandidate[] {
  const candidates: BlitTileCandidate[] = [];
  const seen = new Set<string>();
  const gen = cache.resourceGeneration;
  const primImageries = model._modelImagery?._modelPrimitiveImageries;

  if (Array.isArray(primImageries) && primImageries.length > 0) {
    const ordered: ModelPrimitiveImageryLike[] = [];
    for (let i = 0; i < primImageries.length; i++) {
      const pi = primImageries[i];
      if (defined(primCache) && pi?._runtimePrimitive === primCache) {
        ordered.unshift(pi);
      } else if (defined(pi)) {
        ordered.push(pi);
      }
    }
    for (
      let p = 0;
      p < ordered.length && candidates.length < MAX_MODEL_IMAGERY_TILES;
      p++
    ) {
      const pi = ordered[p];
      const layers = pi._currentImageryLayers;
      const covs = pi._coveragesPerLayer;
      if (!Array.isArray(layers) || !Array.isArray(covs)) {
        continue;
      }
      const len = Math.min(layers.length, covs.length);
      for (
        let li = 0;
        li < len && candidates.length < MAX_MODEL_IMAGERY_TILES;
        li++
      ) {
        const layer = layers[li];
        if (
          !defined(layer) ||
          layer.show === false ||
          (layer.alpha ?? 1.0) <= 0.0
        ) {
          continue;
        }
        const layerCovs = covs[li];
        if (!Array.isArray(layerCovs)) {
          continue;
        }
        for (
          let ci = 0;
          ci < layerCovs.length && candidates.length < MAX_MODEL_IMAGERY_TILES;
          ci++
        ) {
          const imagery = layerCovs[ci]?.imagery;
          const texInfo = resolveTileView(imagery, device, gen);
          if (!defined(texInfo) || !defined(imagery?.rectangle)) {
            continue;
          }
          const uid = `${li}:${imagery.level ?? 0}:${imagery.x ?? 0}:${imagery.y ?? 0}:${texInfo.flipY ? 1 : 0}`;
          if (seen.has(uid)) {
            continue;
          }
          seen.add(uid);
          candidates.push({
            layer,
            imagery,
            view: texInfo.view,
            flipY: texInfo.flipY,
            forceMercator: texInfo.forceMercator,
            keyPart: uid,
          });
        }
      }
    }
  }

  if (candidates.length === 0 && defined(model.imageryLayers)) {
    const layersCol = model.imageryLayers;
    const count = layersCol.length ?? 0;
    for (
      let li = 0;
      li < count && candidates.length < MAX_MODEL_IMAGERY_TILES;
      li++
    ) {
      const layer = layersCol.get?.(li);
      if (
        !defined(layer) ||
        layer.show === false ||
        (layer.alpha ?? 1.0) <= 0.0 ||
        !defined(layer._imageryCache)
      ) {
        continue;
      }
      const cacheTiles = Object.values(layer._imageryCache).filter(
        (t): t is ImageryTileLike =>
          defined(t) && t.state === ImageryState.READY,
      );
      cacheTiles.sort((a, b) => (b.level ?? 0) - (a.level ?? 0));
      for (
        let ti = 0;
        ti < cacheTiles.length && candidates.length < MAX_MODEL_IMAGERY_TILES;
        ti++
      ) {
        const imagery = cacheTiles[ti];
        const texInfo = resolveTileView(imagery, device, gen);
        if (!defined(texInfo) || !defined(imagery.rectangle)) {
          continue;
        }
        const uid = `${li}:${imagery.level ?? 0}:${imagery.x ?? 0}:${imagery.y ?? 0}:${texInfo.flipY ? 1 : 0}`;
        if (seen.has(uid)) {
          continue;
        }
        seen.add(uid);
        candidates.push({
          layer,
          imagery,
          view: texInfo.view,
          flipY: texInfo.flipY,
          forceMercator: texInfo.forceMercator,
          keyPart: uid,
        });
      }
    }
  }

  return candidates;
}

function getOrCreateBlitResources(
  device: GPUDevice,
): DeviceBlitResources | null {
  const existing = _deviceBlitCache.get(device);
  if (defined(existing)) {
    return existing;
  }
  if (
    typeof device.createShaderModule !== "function" ||
    typeof device.createRenderPipeline !== "function" ||
    typeof device.createBindGroupLayout !== "function" ||
    typeof device.createPipelineLayout !== "function" ||
    typeof device.createSampler !== "function"
  ) {
    return null;
  }

  const blitWgsl = /* wgsl */ `
struct VSOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};
@group(0) @binding(0) var srcTex: texture_2d<f32>;
@group(0) @binding(1) var srcSamp: sampler;

fn blitVS(vid: u32, flipY: bool) -> VSOut {
  let x = f32(i32(vid & 1u) * 2) * 2.0 - 1.0;
  let y = f32(i32(vid >> 1u) * 2) * 2.0 - 1.0;
  let u = x * 0.5 + 0.5;
  let vRaw = 0.5 - y * 0.5;
  var out: VSOut;
  out.pos = vec4<f32>(x, y, 0.0, 1.0);
  out.uv = vec2<f32>(u, select(vRaw, 1.0 - vRaw, flipY));
  return out;
}

@vertex fn vsNormal(@builtin(vertex_index) vid: u32) -> VSOut {
  return blitVS(vid, false);
}

@vertex fn vsFlipY(@builtin(vertex_index) vid: u32) -> VSOut {
  return blitVS(vid, true);
}

@fragment fn fsMain(inp: VSOut) -> @location(0) vec4<f32> {
  return textureSampleLevel(srcTex, srcSamp, clamp(inp.uv, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0);
}
`;
  const module = device.createShaderModule({
    label: "Model imagery tile blit WGSL",
    code: blitWgsl,
  });
  const fragmentStage = globalThis.GPUShaderStage?.FRAGMENT ?? 0x2;
  const bgl = device.createBindGroupLayout({
    label: "Model imagery blit BGL",
    entries: [
      {
        binding: 0,
        visibility: fragmentStage,
        texture: { sampleType: "float" },
      },
      { binding: 1, visibility: fragmentStage, sampler: { type: "filtering" } },
    ],
  });
  const layout = device.createPipelineLayout({
    label: "Model imagery blit layout",
    bindGroupLayouts: [bgl],
  });
  const makePipe = (entryPoint: string, label: string) =>
    device.createRenderPipeline({
      label,
      layout,
      vertex: { module, entryPoint },
      fragment: {
        module,
        entryPoint: "fsMain",
        targets: [{ format: "rgba8unorm" }],
      },
      primitive: { topology: "triangle-list" },
    });
  const res: DeviceBlitResources = {
    bgl,
    sampler: device.createSampler({
      magFilter: "linear",
      minFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
    }),
    pipelineNormal: makePipe("vsNormal", "Model imagery blit normal"),
    pipelineFlipY: makePipe("vsFlipY", "Model imagery blit flipY"),
  };
  _deviceBlitCache.set(device, res);
  return res;
}

function ensureDrapingState(
  device: GPUDevice,
  cache: ModelWebGPUCache,
): ModelImageryDrapingState {
  if (defined(cache._imageryDraping)) {
    return cache._imageryDraping;
  }
  const bufUsageUniform = globalThis.GPUBufferUsage?.UNIFORM ?? 0x0040;
  const bufUsageCopyDst = globalThis.GPUBufferUsage?.COPY_DST ?? 0x0008;
  const texUsageBinding = globalThis.GPUTextureUsage?.TEXTURE_BINDING ?? 0x04;
  const texUsageAttachment =
    globalThis.GPUTextureUsage?.RENDER_ATTACHMENT ?? 0x10;
  const texUsageCopyDst = globalThis.GPUTextureUsage?.COPY_DST ?? 0x02;
  const uboBuffer = device.createBuffer({
    label: "Model imagery draping UBO",
    size: MODEL_IMAGERY_UBO_BYTE_LENGTH,
    usage: bufUsageUniform | bufUsageCopyDst,
  });
  const arrayTexture = device.createTexture({
    label: "Model imagery draping array",
    size: [
      MODEL_IMAGERY_TILE_SIZE,
      MODEL_IMAGERY_TILE_SIZE,
      MAX_MODEL_IMAGERY_TILES,
    ],
    format: "rgba8unorm",
    usage: texUsageBinding | texUsageAttachment | texUsageCopyDst,
  });
  const arrayView = arrayTexture.createView({
    dimension: "2d-array",
    baseArrayLayer: 0,
    arrayLayerCount: MAX_MODEL_IMAGERY_TILES,
  });
  const state: ModelImageryDrapingState = {
    uboBuffer,
    uboData: new Float32Array(MODEL_IMAGERY_UBO_BYTE_LENGTH / 4),
    arrayTexture,
    arrayView,
    entries: [
      { binding: MODEL_IMAGERY_UBO_BINDING, resource: { buffer: uboBuffer } },
      { binding: MODEL_IMAGERY_ARRAY_BINDING, resource: arrayView },
    ],
    lastTileKey: "",
  };
  cache._imageryDraping = state;
  return state;
}

export function resolveModelImageryDraping(
  device: GPUDevice,
  model: ModelLike,
  cache: ModelWebGPUCache,
  splitPositionPx: number = 0,
  primCache?: PrimitiveRenderData | null,
): ResolvedModelImageryDraping {
  const m = model as ModelWithImageryLike;
  const hasLayers =
    defined(m.imageryLayers) && (m.imageryLayers.length ?? 0) > 0;
  if (!hasLayers) {
    return { active: false, definesExt2: 0, entries: null };
  }
  const tiles = collectReadyImageryTiles(device, m, cache, primCache);
  if (tiles.length === 0) {
    return { active: false, definesExt2: 0, entries: null };
  }

  const state = ensureDrapingState(device, cache);
  const data = state.uboData;
  data.fill(0);
  data[0] = tiles.length;
  data[1] = splitPositionPx;

  const tileKey = tiles.map((t) => t.keyPart).join("|");
  if (
    tileKey !== state.lastTileKey &&
    defined(state.arrayTexture) &&
    typeof device.createCommandEncoder === "function" &&
    typeof device.createBindGroup === "function"
  ) {
    const blitRes = getOrCreateBlitResources(device);
    if (defined(blitRes)) {
      const encoder = device.createCommandEncoder({
        label: "Model imagery tile array blit",
      });
      for (let i = 0; i < tiles.length; i++) {
        const tile = tiles[i];
        const targetView = state.arrayTexture.createView({
          dimension: "2d",
          baseArrayLayer: i,
          arrayLayerCount: 1,
        });
        const bg = device.createBindGroup({
          layout: blitRes.bgl,
          entries: [
            { binding: 0, resource: tile.view },
            { binding: 1, resource: blitRes.sampler },
          ],
        });
        const pass = encoder.beginRenderPass({
          colorAttachments: [
            {
              view: targetView,
              loadOp: "clear",
              storeOp: "store",
              clearValue: { r: 0, g: 0, b: 0, a: 0 },
            },
          ],
        });
        pass.setPipeline(
          tile.flipY ? blitRes.pipelineFlipY : blitRes.pipelineNormal,
        );
        pass.setBindGroup(0, bg);
        pass.draw(3);
        pass.end();
      }
      device.queue.submit([encoder.finish()]);
      state.lastTileKey = tileKey;
    }
  }

  for (let i = 0; i < tiles.length; i++) {
    const { layer, imagery, forceMercator } = tiles[i];
    const rect = imagery.rectangle!;
    const mercator = forceMercator ?? isWebMercatorLayer(layer);
    const west = rect.west ?? 0;
    const east = rect.east ?? 0;
    const south = rect.south ?? 0;
    const north = rect.north ?? 0;
    const southCoord = mercator ? latToMercatorY(south) : south;
    const northCoord = mercator ? latToMercatorY(north) : north;

    const rBase = 4 + i * 4;
    data[rBase] = west;
    data[rBase + 1] = southCoord;
    data[rBase + 2] = 1.0 / Math.max(1e-9, east - west);
    data[rBase + 3] = 1.0 / Math.max(1e-9, northCoord - southCoord);

    const cBase = 36 + i * 4;
    data[cBase] = layer.alpha ?? 1.0;
    data[cBase + 1] = layer.brightness ?? 1.0;
    data[cBase + 2] = layer.contrast ?? 1.0;
    data[cBase + 3] = layer.gamma ?? 1.0;

    const sBase = 68 + i * 4;
    data[sBase] = layer.hue ?? 0.0;
    data[sBase + 1] = layer.saturation ?? 1.0;
    data[sBase + 2] = layer.splitDirection ?? 0.0;
    data[sBase + 3] = mercator ? 1.0 : 0.0;

    const kBase = 100 + i * 4;
    const cutout = layer.cutoutRectangle;
    if (defined(cutout)) {
      data[kBase] = cutout.west ?? 10.0;
      data[kBase + 1] = cutout.south ?? 10.0;
      data[kBase + 2] = cutout.east ?? -10.0;
      data[kBase + 3] = cutout.north ?? -10.0;
    } else {
      data[kBase] = 10.0;
      data[kBase + 1] = 10.0;
      data[kBase + 2] = -10.0;
      data[kBase + 3] = -10.0;
    }
  }

  if (defined(state.uboBuffer)) {
    device.queue.writeBuffer(state.uboBuffer, 0, data);
  }

  return {
    active: true,
    definesExt2: ShaderDefineExt2.MODEL_HAS_IMAGERY_DRAPING,
    entries: state.entries,
  };
}

export function resolveModelExt2AndImageryBindings(
  device: GPUDevice,
  pipelineCache: PipelineCacheLike,
  model: ModelLike,
  cache: ModelWebGPUCache,
  primCache: PrimitiveRenderData,
  geometry: PrimitiveGeometry,
  splitPositionPx: number = 0,
): ResolvedModelExt2AndImageryBindings {
  const vecOut = resolveModelVectorAndOutlineBindings(
    device,
    pipelineCache,
    model,
    primCache,
    geometry,
  );
  const imgOut = resolveModelImageryDraping(
    device,
    model,
    cache,
    splitPositionPx,
    primCache,
  );
  const definesExt2 = (vecOut.definesExt2 | imgOut.definesExt2) >>> 0;
  primCache._imageryEntries = imgOut.entries;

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
    primCache._mergedMaterialBindGroupCache = undefined;
    primCache._mergedMaterialBindGroupCacheSilhouette = undefined;
    primCache._mergedMaterialBindGroupCacheTranslucent = undefined;
  }

  pipelineCache.setModelDefinesExt2?.(definesExt2);
  return {
    ...vecOut,
    definesExt2,
    imageryActive: imgOut.active,
  };
}

export function destroyModelImageryDraping(cache: ModelWebGPUCache): void {
  const state = cache._imageryDraping;
  cache._imageryDraping = null;
  if (!defined(state)) {
    return;
  }
  const ubo = state.uboBuffer;
  const tex = state.arrayTexture;
  state.uboBuffer = null;
  state.arrayTexture = null;
  state.arrayView = null;
  state.entries = null;
  try {
    ubo?.destroy();
  } finally {
    tex?.destroy();
  }
}
