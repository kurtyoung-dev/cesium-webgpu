/// <reference types="@webgpu/types" />
import {
  DEFAULT_COMMAND_MATERIAL_SORT_ID,
  DEFAULT_COMMAND_SORT_LAYER,
  DEFAULT_COMMAND_SORT_PRIORITY,
  getCommandDistanceSquaredForSort,
  isCommandOrderingGPUEncodable,
  normalizeCommandMaterialSortId,
  normalizeCommandSortByte,
} from "../../Renderer/CommandOrdering.js";
import FeatureRendererKey from "../FeatureRendererKey.js";
import type { WebGPUContext } from "./WebGPUContext.js";
import { isWebGPULogDepthActive } from "./WebGPULogDepth.js";
import type { WebGPUSceneRenderer } from "./WebGPUSceneRenderer.js";

export function dispatchSceneHiZForNextFrame(
  host: WebGPUSceneRenderer,
  context: WebGPUContext,
  commands: CesiumAnyDrawCommand[],
  count: number,
  frustumCommands?: CesiumFrustumCommands,
): void {
  // The caller enforces the `_hiZActive` gate.
  if (count <= 0) {
    return;
  }
  if (host._hiZReadbackInFlight) {
    return;
  }

  const fr = context.getFeatureRenderer?.(FeatureRendererKey.HI_Z_OCCLUSION) as
    | {
        init?: (w: number, h: number, max: number) => boolean;
        dispatch?: (
          encoder: GPUCommandEncoder,
          depthView: GPUTextureView,
          soa: {
            centerX: Float32Array;
            centerY: Float32Array;
            centerZ: Float32Array;
            radius: Float32Array;
            count: number;
          },
          params: {
            viewProjection: ArrayLike<number>;
            screenWidth: number;
            screenHeight: number;
            nearPlane: number;
            farPlane: number;
            logDepthEnabled?: boolean;
            logDepthFactor?: number;
            projScaleY?: number;
            mip0IsDepthFormat?: boolean;
          },
          frameId?: number,
        ) => boolean;
        readback?: (count: number) => Promise<Uint32Array | null>;
      }
    | null
    | undefined;
  if (!fr || !fr.dispatch || !fr.readback) {
    return;
  }

  const ctxAny = context as unknown as {
    drawingBufferWidth: number;
    drawingBufferHeight: number;
    _currentCommandEncoder: GPUCommandEncoder | null;
    depthOnlyTextureView: GPUTextureView | null;
    _msaaSamples?: number;
    _logDepthWriteEnabled?: boolean;
    uniformState?: {
      viewProjection?: ArrayLike<number>;
      viewProjectionRelativeToEye?: ArrayLike<number>;
      cameraPosition?: { x: number; y: number; z: number };
      projection?: ArrayLike<number>;
      currentFrustumNear?: number;
      currentFrustumFar?: number;
      oneOverLog2FarDepthFromNearPlusOne?: number;
      frameState?: { frameNumber?: number; useLogDepth?: boolean };
    };
  };
  const encoder = ctxAny._currentCommandEncoder;
  // The hierarchical-Z pyramid must read the depth written by the scene
  // opaque pass. The WebGPU renderer renders into
  // `_sceneFramebuffer` (post-process is mandatory), so the opaque depth
  // lands in the scene framebuffer's depth attachment, not the context's
  // default `_depthTexture`. Reading `context.depthOnlyTextureView` (the
  // default depth) supplies an unwritten, clear-value 1.0 texture, making the
  // pyramid entirely far depth. Then `sphereNearZ > maxHiZ` never holds and
  // the hit ratio remains zero
  // regardless of how correct the OcclusionTest math was. Source the same
  // sampleable depth the velocity / AO / DoF compute passes bind
  // (`_sceneFramebuffer.depthSampleableView`, MSAA-resolved to sampleCount 1
  // when needed). Fall back to the context default only if the framebuffer
  // isn't up yet.
  const depthView =
    host._sceneFramebuffer?.depthSampleableView ?? ctxAny.depthOnlyTextureView;
  if (!encoder || !depthView) {
    return;
  }
  const w = ctxAny.drawingBufferWidth || 1;
  const h = ctxAny.drawingBufferHeight || 1;

  if (
    !host._hiZAllocated ||
    host._hiZAllocatedFor.width !== w ||
    host._hiZAllocatedFor.height !== h ||
    host._hiZAllocatedFor.capacity < count
  ) {
    const cap = Math.max(count, host._hiZAllocatedFor.capacity);
    const ok = fr.init?.(w, h, cap) ?? false;
    if (!ok) {
      return;
    }
    host._hiZAllocated = true;
    host._hiZAllocatedFor = { width: w, height: h, capacity: cap };
  }

  let soa = host._hiZSphereSoA;
  if (!soa || soa.capacity < count) {
    const cap = Math.max(count, soa?.capacity ?? 0);
    soa = {
      centerX: new Float32Array(cap),
      centerY: new Float32Array(cap),
      centerZ: new Float32Array(cap),
      radius: new Float32Array(cap),
      capacity: cap,
    };
    host._hiZSphereSoA = soa;
  }
  const us = ctxAny.uniformState;
  const camPos = us?.cameraPosition;
  const useRte = Boolean(us?.viewProjectionRelativeToEye && camPos);
  const vp = useRte ? us?.viewProjectionRelativeToEye : us?.viewProjection;
  if (!vp) {
    return;
  }

  let valid = 0;
  for (let i = 0; i < count; i++) {
    const bv = commands[i].boundingVolume as
      | {
          center?: { x: number; y: number; z: number };
          radius?: number;
          boundingSphere?: { radius?: number };
        }
      | undefined;
    const c = bv?.center;
    if (!c) {
      continue;
    }
    soa.centerX[valid] = useRte ? c.x - camPos!.x : c.x;
    soa.centerY[valid] = useRte ? c.y - camPos!.y : c.y;
    soa.centerZ[valid] = useRte ? c.z - camPos!.z : c.z;
    soa.radius[valid] = bv?.radius ?? bv?.boundingSphere?.radius ?? 0;
    valid++;
  }
  if (valid === 0) {
    return;
  }

  // Prefer the per-frustum near and far values forwarded through
  // `frustumCommands` over the uniform-state
  // values, which `Scene.executeCommands` overwrites after the
  // last frustum iteration. Tighter bounds = more aggressive
  // occlusion test. Fallback chain: per-frustum → uniformState →
  // loose default. The loose default still produces correct
  // visibility (just less aggressive culling).
  // The hierarchical-Z pyramid is built from the depth attachment, which the
  // renderer-wide logarithmic-depth
  // buffer writes in log space. Forward `useLogDepth` + the precomputed
  // `czm_oneOverLog2FarDepthFromNearPlusOne` value so the occlusion-test WGSL
  // encodes the sphere's nearest depth into the same space. Without this
  // the comparison is linear-vs-log and collapses to all-visible
  // and produces a zero hit ratio. `nearPlane` must be the frustum
  // near used by the depth write so the log encoding matches; we already
  // forward the per-frustum near above.
  const logDepthEnabled = isWebGPULogDepthActive(ctxAny, us?.frameState);
  const nearPlane = frustumCommands?.near ?? us?.currentFrustumNear ?? 1.0;
  const farPlane = frustumCommands?.far ?? us?.currentFrustumFar ?? 1e9;
  let logDepthFactor = 0.0;
  if (logDepthEnabled && farPlane > nearPlane) {
    const log2Far = Math.log2(farPlane - nearPlane + 1.0);
    logDepthFactor = log2Far > 0.0 ? 1.0 / log2Far : 0.0;
  }
  const mip0IsDepthFormat =
    depthView !== host._sceneFramebuffer?.depthSampleableView ||
    (ctxAny._msaaSamples ?? 1) <= 1;
  const projScaleY =
    typeof us?.projection?.[5] === "number" && us.projection[5] > 0.0
      ? Math.abs(us.projection[5])
      : 1.0;
  const params = {
    viewProjection: vp,
    screenWidth: w,
    screenHeight: h,
    nearPlane,
    farPlane,
    logDepthEnabled,
    logDepthFactor,
    projScaleY,
    mip0IsDepthFormat,
  };

  // Pass the frame counter so per-frustum dispatches in the same frame share
  // one pyramid build.
  const frameId = us?.frameState?.frameNumber ?? -1;
  const ok = fr.dispatch(
    encoder,
    depthView,
    {
      centerX: soa.centerX,
      centerY: soa.centerY,
      centerZ: soa.centerZ,
      radius: soa.radius,
      count: valid,
    },
    params,
    frameId,
  );
  if (!ok) {
    return;
  }

  host._hiZDispatchCount++;
  host._hiZReadbackInFlight = true;
  fr.readback(valid)
    .then((flags: Uint32Array | null) => {
      host._hiZReadbackInFlight = false;
      if (flags) {
        host._lastHiZVisibility = { flags, count: valid };
      }
    })
    .catch(() => {
      host._hiZReadbackInFlight = false;
    });
}

// ─── GPU sort keys ─────────────────────────────────────────────────────

/**
 * Threshold-gated GPU sort-key generation, dispatched after the opaque pass
 * to overlap with rasterization. A bitonic pass sorts the generated keys and
 * returns a tagged permutation for next-frame consumption. JavaScript order
 * remains authoritative when the list cannot be represented by GPU keys.
 *
 * Returns true if a dispatch was issued, false otherwise (below
 * threshold, missing FR, no encoder, no camera state).
 */
export function dispatchSceneGPUSortKeys(
  host: WebGPUSceneRenderer,
  context: WebGPUContext,
  commands: CesiumAnyDrawCommand[],
  count: number,
): boolean {
  // The caller enforces the `_gpuSortActive` gate.
  if (count <= 0) {
    return false;
  }
  for (let i = 0; i < count; i++) {
    if (!isCommandOrderingGPUEncodable(commands[i])) {
      return false;
    }
  }

  const fr = context.getFeatureRenderer?.(FeatureRendererKey.GPU_SORT_KEYS) as
    | {
        init?: (max: number) => boolean;
        dispatch?: (
          encoder: GPUCommandEncoder,
          soa: {
            distanceSquared: Float32Array;
            renderLayers: Uint32Array;
            sortPriorities: Uint32Array;
            materialSortIds: Uint32Array;
            count: number;
          },
          params: {
            sortMode: number;
          },
        ) => boolean;
        // The sort and readback chain uses a tag-paired ring.
        runBitonicSort?: (encoder: GPUCommandEncoder, count: number) => boolean;
        prepareIndicesReadback?: (
          encoder: GPUCommandEncoder,
          count: number,
          tag?: unknown,
        ) => void;
        latestSortedIndices?: () => {
          indices: Uint32Array;
          count: number;
          tag: unknown;
        } | null;
      }
    | null
    | undefined;
  if (!fr || !fr.dispatch) {
    return false;
  }

  const ctxAny = context as unknown as {
    _currentCommandEncoder: GPUCommandEncoder | null;
    uniformState?: {
      cameraPosition?: { x: number; y: number; z: number };
      camera?: { positionWC?: { x: number; y: number; z: number } };
    };
  };
  const encoder = ctxAny._currentCommandEncoder;
  if (!encoder) {
    return false;
  }
  const camPos =
    ctxAny.uniformState?.cameraPosition ??
    ctxAny.uniformState?.camera?.positionWC;
  if (!camPos) {
    return false;
  }

  // Lazy alloc — the dispatcher's `init(maxCommands)` only needs to
  // run once per peak count. We grow on demand to track the largest
  // batch encountered in the session.
  if (host._sortKeysAllocatedFor < count) {
    const ok = fr.init?.(count) ?? false;
    if (!ok) {
      return false;
    }
    host._sortKeysAllocatedFor = count;
  }

  let soa = host._sortKeysSoA;
  if (!soa || soa.capacity < count) {
    const cap = Math.max(count, soa?.capacity ?? 0);
    soa = {
      distanceSquared: new Float32Array(cap),
      renderLayers: new Uint32Array(cap),
      sortPriorities: new Uint32Array(cap),
      materialSortIds: new Uint32Array(cap),
      capacity: cap,
    };
    host._sortKeysSoA = soa;
  }
  // Build the compaction map alongside the structure-of-arrays inputs. The
  // live GPU path requires every command to
  // expose the same finite `boundingVolume.distanceSquaredTo(camera)` term
  // the CPU comparator uses. A list containing an unsortable command stays
  // entirely on the CPU; no center-distance approximation or partial-list
  // reconstruction is permitted. The compaction map remains paired with
  // readback tags for protocol compatibility, but is identity for live
  // dispatches. Record `compactedToOriginal[slot] = original` explicitly so
  // the delayed readback remains paired with the command generation that
  // produced it even if this protocol gains compaction again later.
  let compaction = host._sortCompactionScratch;
  if (!compaction || compaction.compactedToOriginal.length < count) {
    compaction = {
      compactedToOriginal: new Uint32Array(count),
      skipped: [] as number[],
    };
    host._sortCompactionScratch = compaction;
  }
  const compactedToOriginal = compaction.compactedToOriginal;
  const skipped = compaction.skipped;
  skipped.length = 0;
  let valid = 0;
  for (let i = 0; i < count; i++) {
    const cmd = commands[i];
    const distanceSquared = getCommandDistanceSquaredForSort(cmd, camPos);
    if (distanceSquared === undefined) {
      return false;
    }
    soa.distanceSquared[valid] = distanceSquared;
    soa.renderLayers[valid] = normalizeCommandSortByte(
      cmd.sortLayer,
      DEFAULT_COMMAND_SORT_LAYER,
    );
    soa.sortPriorities[valid] = normalizeCommandSortByte(
      cmd.sortPriority,
      DEFAULT_COMMAND_SORT_PRIORITY,
    );
    soa.materialSortIds[valid] = normalizeCommandMaterialSortId(
      cmd.materialSortId ?? DEFAULT_COMMAND_MATERIAL_SORT_ID,
    );
    compactedToOriginal[valid] = i;
    valid++;
  }
  if (valid === 0) {
    return false;
  }

  const ok = fr.dispatch(
    encoder,
    {
      distanceSquared: soa.distanceSquared,
      renderLayers: soa.renderLayers,
      sortPriorities: soa.sortPriorities,
      materialSortIds: soa.materialSortIds,
      count: valid,
    },
    {
      sortMode: 0 /* SORT_MODE_FRONT_TO_BACK — opaque early-Z */,
    },
  );
  if (!ok) {
    return false;
  }
  host._sortKeysDispatches++;

  // Chain the bitonic sort and deferred-ring readback. Snapshot this
  // dispatch's compaction map and pass it as the readback `tag` so
  // the decoded indices (surfaced 1-2 frames later by the ring) stay
  // paired with the exact compaction that produced them. Each frame we
  // then pull the latest decoded pair and store it in
  // `_lastSortedIndices` for `_applySortedOrder` to consume.
  if (
    fr.runBitonicSort &&
    fr.prepareIndicesReadback &&
    fr.latestSortedIndices
  ) {
    const sortOk = fr.runBitonicSort(encoder, valid);
    if (sortOk) {
      // Snapshot the compaction map for this dispatch. The scratch
      // arrays are reused next frame, so copy the valid slice + the
      // skipped list; the ring surfaces this decode on a later frame.
      const c2oSnapshot = compactedToOriginal.slice(0, valid);
      const skippedSnapshot = skipped.slice();
      const tag: GpuSortReadbackTag = {
        validCount: valid,
        originalCount: count,
        compactedToOriginal: c2oSnapshot,
        skipped: skippedSnapshot,
      };
      // Debug-only capture of the compacted SOA inputs for the probe,
      // carried on the tag so it stays paired with these indices.
      //>>includeStart('debug', pragmas.debug);
      tag.debug = {
        validCount: valid,
        originalCount: count,
        sortMode: 0,
        cameraPosition: { x: camPos.x, y: camPos.y, z: camPos.z },
        distanceSquared: Array.from(soa.distanceSquared.subarray(0, valid)),
        renderLayers: Array.from(soa.renderLayers.subarray(0, valid)),
        sortPriorities: Array.from(soa.sortPriorities.subarray(0, valid)),
        materialSortIds: Array.from(soa.materialSortIds.subarray(0, valid)),
        sortedCompactedIndices: [],
        compactedToOriginal: Array.from(c2oSnapshot),
        skipped: skippedSnapshot.slice(),
        appliedOrderLength: 0,
        consumeEnabled: host.gpuSortConsumeEnabled,
      };
      //>>includeEnd('debug');
      fr.prepareIndicesReadback(encoder, valid, tag);

      // Pull the latest decoded pair (may be from a prior frame). The
      // ring guarantees the indices and tag come from the same dispatch.
      const latest = fr.latestSortedIndices();
      if (latest && latest.indices) {
        const t = latest.tag as GpuSortReadbackTag | null;
        if (t && latest.indices.length === t.validCount) {
          host._lastSortedIndices = {
            indices: latest.indices,
            count: t.validCount,
            originalCount: t.originalCount,
            compactedToOriginal: t.compactedToOriginal,
            skipped: t.skipped,
          };
          //>>includeStart('debug', pragmas.debug);
          if (t.debug) {
            t.debug.sortedCompactedIndices = Array.from(latest.indices);
            host._gpuSortDebugCapture = t.debug;
          }
          //>>includeEnd('debug');
        }
      }
    }
  }
  return true;
}

// Debug capture returned by `getGpuSortConsumeSnapshot()` for the
// acceptance probe. Only populated under the debug pragma.
interface GpuSortDebugCapture {
  validCount: number;
  originalCount: number;
  sortMode: number;
  cameraPosition: { x: number; y: number; z: number };
  distanceSquared: number[];
  renderLayers: number[];
  sortPriorities: number[];
  materialSortIds: number[];
  sortedCompactedIndices: number[];
  compactedToOriginal: number[];
  skipped: number[];
  appliedOrderLength: number;
  consumeEnabled: boolean;
}

// An opaque tag travels through the dispatcher's readback ring so the decoded
// compacted sorted indices
// stay paired with the exact compaction map from the dispatch that
// produced them, even though the ring surfaces the decode 1-2 frames
// later. `debug` is populated only under the debug pragma.
interface GpuSortReadbackTag {
  validCount: number;
  originalCount: number;
  compactedToOriginal: Uint32Array;
  skipped: number[];
  debug?: GpuSortDebugCapture;
}

export type { GpuSortDebugCapture, GpuSortReadbackTag };
