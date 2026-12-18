/// <reference types="@webgpu/types" />
/**
 * Lifetime of the WebGPU globe's per-tile terrain buffers.
 *
 * A tile's vertex and index buffers, its lazily realized shadow-cast uniform
 * buffer and its debug wireframe index buffer live as long as the globe keeps
 * the tile loaded. When the buffers are realized for a surface tile, the
 * renderer records a lease in the tile's backend-owned `rendererResources`
 * slot. `GlobeSurfaceTile#freeResources` calls the slot's `destroy()` when the
 * quadtree unloads the tile, and each lease then releases its cache entry.
 *
 * Release never destroys a buffer inline. The quadtree unloads tiles after the
 * frame's commands are recorded and before they are submitted, so a buffer
 * destroyed there could still be bound by a command in the frame's command
 * buffer, and the submit would fail validation. Released buffers go to the
 * context's deferred-destroy queue instead, which frees them once the work
 * submitted with the frame has completed. A mesh replacement retires the
 * buffers it replaces the same way.
 *
 * A lease releases its entry only while the entry is still the one it leased:
 * the cache key is the tile's coordinates, so an entry that was rebuilt, torn
 * down, or taken over by another globe at the same coordinates is left alone.
 *
 * @module WebGPUGlobeTileResidency
 */

import { deferResourceDestroy } from "./WebGPUDeferredResourceDestroy.js";
import type {
  TileGPUResources,
  WebGPUGlobeLogicalCounters,
} from "./WebGPUGlobeSurfaceTypes.js";

/** Byte size of the per-tile terrain shadow-cast uniform block. */
export const TERRAIN_SHADOW_UNIFORM_SIZE = 96;

/** The part of the WebGPU context that retires buffers after a submit. */
interface DeferredBufferDestroyContext {
  scheduleBufferDestroy?(buffer: GPUBuffer | null | undefined): void;
}

/** The renderer state a lease reads when it releases a tile. */
export interface TileResidencyHost {
  readonly _device: GPUDevice | null;
  readonly _tileBufferCache: Map<string, TileGPUResources>;
  readonly _logicalCounters?: WebGPUGlobeLogicalCounters | null;
  readonly _wireframeIndexCache?: Map<string, { buffer: GPUBuffer }>;
  _webgpuContext?: DeferredBufferDestroyContext | null;
}

/** One renderer's hold on the buffers it realized for one surface tile. */
interface TileLease {
  host: TileResidencyHost;
  tileKey: string;
  resources: TileGPUResources;
}

/**
 * The object a surface tile keeps in its `rendererResources` slot. Scene code
 * only calls `destroy()`, when it frees the tile. A tile carries one lease per
 * renderer that realized it: normally one, more when views on different
 * devices draw the same globe or after a device is replaced.
 */
class GlobeTileRendererResources {
  leases: TileLease[] = [];

  destroy(): undefined {
    const leases = this.leases;
    this.leases = [];
    for (const lease of leases) {
      releaseTileLease(lease);
    }
    return undefined;
  }
}

/** A surface tile seen through the one slot this module writes. */
interface SurfaceTileResourceSlot {
  rendererResources?: unknown;
}

export function tileResourceBytes(resources: TileGPUResources): number {
  return (
    (resources.vertexBuffer.size ?? 0) +
    (resources.indexBuffer.size ?? 0) +
    (resources.shadowCastUB?.size ?? 0)
  );
}

export function recordTileResourcesRetired(
  host: { readonly _logicalCounters?: WebGPUGlobeLogicalCounters | null },
  resources: TileGPUResources,
): void {
  const counters = host._logicalCounters;
  if (!counters) {
    return;
  }
  counters.tileBufferRetirements = (counters.tileBufferRetirements ?? 0) + 1;
  counters.tileBufferLiveEntries = Math.max(
    0,
    (counters.tileBufferLiveEntries ?? 0) - 1,
  );
  counters.tileBufferLiveBytes = Math.max(
    0,
    (counters.tileBufferLiveBytes ?? 0) - tileResourceBytes(resources),
  );
}

/**
 * Releases a tile's shadow-cast uniform buffer and its accounting. `destroy`
 * defaults to an immediate destroy, which suits a buffer of a replaced device;
 * a buffer that may still be bound by this frame's commands passes a deferred
 * destroy instead.
 */
export function retireTerrainShadowCastUniformBuffer(
  resources: TileGPUResources,
  destroy: (buffer: GPUBuffer) => void = (buffer) => buffer.destroy(),
): void {
  const buffer = resources.shadowCastUB;
  if (!buffer) {
    return;
  }

  const byteSize = buffer.size ?? TERRAIN_SHADOW_UNIFORM_SIZE;
  destroy(buffer);
  resources.shadowCastUB = undefined;
  resources.shadowCastDevice = undefined;

  const counters = resources.shadowCastCounters;
  if (!counters) {
    return;
  }
  counters.terrainShadowUniformBufferRetirements =
    (counters.terrainShadowUniformBufferRetirements ?? 0) + 1;
  counters.terrainShadowUniformBufferLiveEntries = Math.max(
    0,
    (counters.terrainShadowUniformBufferLiveEntries ?? 0) - 1,
  );
  counters.terrainShadowUniformBufferLiveBytes = Math.max(
    0,
    (counters.terrainShadowUniformBufferLiveBytes ?? 0) - byteSize,
  );
  counters.tileBufferLiveBytes = Math.max(
    0,
    (counters.tileBufferLiveBytes ?? 0) - byteSize,
  );
}

/**
 * Hands a buffer to the context's deferred-destroy queue, which frees it after
 * the frame's submitted work completes. Without a bound context the buffer
 * waits for the device queue's submitted work instead.
 */
function scheduleTileBufferDestroy(
  host: TileResidencyHost,
  buffer: GPUBuffer,
): void {
  const ctx = host._webgpuContext;
  if (ctx?.scheduleBufferDestroy) {
    ctx.scheduleBufferDestroy(buffer);
  } else {
    deferResourceDestroy(host._device, buffer);
  }
}

/**
 * Retires a tile's buffers (shadow-cast uniform buffer first, so the byte
 * accounting subtracts it once, then the vertex and index buffers) through the
 * deferred-destroy queue. The caller removes the cache entry.
 */
export function retireTileGPUResources(
  host: TileResidencyHost,
  resources: TileGPUResources,
): void {
  retireTerrainShadowCastUniformBuffer(resources, (buffer) =>
    scheduleTileBufferDestroy(host, buffer),
  );
  recordTileResourcesRetired(host, resources);
  scheduleTileBufferDestroy(host, resources.vertexBuffer);
  scheduleTileBufferDestroy(host, resources.indexBuffer);
}

function releaseTileLease(lease: TileLease): void {
  const host = lease.host;
  const tileKey = lease.tileKey;
  if (host._tileBufferCache.get(lease.tileKey) !== lease.resources) {
    return;
  }
  host._tileBufferCache.delete(tileKey);
  retireTileGPUResources(host, lease.resources);
  const wireframeCache = host._wireframeIndexCache;
  const wireframe = wireframeCache?.get(tileKey);
  if (wireframeCache && wireframe) {
    wireframeCache.delete(tileKey);
    scheduleTileBufferDestroy(host, wireframe.buffer);
  }
}

/**
 * Records that `host` realized `resources` for the surface tile `owner`, so
 * that freeing the tile releases them. A later realization by the same
 * renderer (a mesh replacement) replaces its lease. No-op without an owner.
 */
export function leaseTileGPUResources(
  host: TileResidencyHost,
  owner: object | undefined,
  tileKey: string,
  resources: TileGPUResources,
): void {
  if (!owner) {
    return;
  }
  const tile = owner as SurfaceTileResourceSlot;
  const current = tile.rendererResources;
  let slot: GlobeTileRendererResources;
  if (current === undefined) {
    slot = new GlobeTileRendererResources();
    tile.rendererResources = slot;
  } else if (current instanceof GlobeTileRendererResources) {
    slot = current;
  } else {
    return;
  }
  for (const lease of slot.leases) {
    if (lease.host === host) {
      lease.tileKey = tileKey;
      lease.resources = resources;
      return;
    }
  }
  slot.leases.push({ host, tileKey, resources });
}
