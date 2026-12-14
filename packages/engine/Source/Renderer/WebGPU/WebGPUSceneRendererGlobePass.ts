/**
 * Globe-pass dispatch logic for `WebGPUSceneRenderer`.
 *
 * Scope is the logic portion of `_executeGlobePass`: the translucency branch,
 * cached opaque `GPURenderBundle` replay (backed by persistent frame-stable
 * tile-slot uniform slabs) when `scene.useGlobeRenderBundles` is `true`, and
 * the default per-command `executeBatch` dispatch.
 *
 * Nothing here reaches back into the SceneRenderer instance, which is what lets
 * it be a free function.
 *
 * @module WebGPUSceneRendererGlobePass
 */

import { getSceneDepthFormat } from "./WebGPUDepthConfig.js";
import type {
  BundleEncoderDescriptor,
  WebGPURenderBundleManager,
} from "./WebGPURenderBundleManager.js";
import { isSceneFBMrtMode } from "./WebGPUSceneFBTargetHelpers.js";
import {
  executeBatch,
  executeBatchTranslucent,
  type WebGPURenderFrameConfig,
} from "./WebGPUSceneRenderer.js";

interface GlobeBundleCommand {
  _pipeline?: GPURenderPipeline;
  _bindGroups?: ReadonlyArray<GPUBindGroup>;
  _bindGroup0DynamicOffsets?: Iterable<number>;
  _vertexBuffer?: GPUBuffer;
  _indexBuffer?: GPUBuffer;
  _indexCount?: number;
  _indexFormat?: GPUIndexFormat;
  derivedCommands?: unknown;
  isRenderCommand?: boolean;
  beforeExecute?: unknown;
  afterExecute?: unknown;
}

const _bundleObjectIds = new WeakMap<object, number>();
let _nextBundleObjectId = 1;

function objectIdentityId(obj: object): number {
  let id = _bundleObjectIds.get(obj);
  if (id === undefined) {
    id = _nextBundleObjectId++;
    _bundleObjectIds.set(obj, id);
  }
  return id;
}

function tryBuildGlobeBundleKey(
  commands: CesiumAnyDrawCommand[],
  count: number,
  slotPoolGen: number,
): string | null {
  if (count <= 0) {
    return null;
  }
  // Zero-allocation dual-32-bit FNV-1a/Murmur hash over command identities,
  // avoiding hundreds of temporary template strings and Array.from() calls/frame.
  let h1 = (2166136261 ^ slotPoolGen ^ (count << 16)) >>> 0;
  let h2 = (0x9e3779b9 ^ (slotPoolGen * 2654435761) ^ count) >>> 0;
  for (let i = 0; i < count; i++) {
    const cmd = commands[i] as unknown as GlobeBundleCommand;
    if (
      !cmd ||
      !cmd._pipeline ||
      !cmd._bindGroups ||
      cmd._bindGroups.length === 0 ||
      !cmd._vertexBuffer ||
      !cmd._indexBuffer ||
      typeof cmd._indexCount !== "number" ||
      cmd._indexCount <= 0 ||
      cmd.derivedCommands ||
      cmd.isRenderCommand === true ||
      typeof cmd.beforeExecute === "function" ||
      typeof cmd.afterExecute === "function"
    ) {
      return null;
    }
    const pId = objectIdentityId(cmd._pipeline);
    const vId = objectIdentityId(cmd._vertexBuffer);
    const iId = objectIdentityId(cmd._indexBuffer);
    const idxFmt = cmd._indexFormat === "uint32" ? 1 : 0;
    h1 = Math.imul(h1 ^ pId, 16777619) >>> 0;
    h2 = Math.imul(h2 ^ ((pId << 7) | (pId >>> 25)), 2246822519) >>> 0;
    const bgs = cmd._bindGroups;
    for (let g = 0; g < bgs.length; g++) {
      const bgId = objectIdentityId(bgs[g]);
      h1 = Math.imul(h1 ^ bgId, 16777619) >>> 0;
      h2 = Math.imul(h2 ^ (bgId + g * 31), 2246822519) >>> 0;
    }
    const dyn = cmd._bindGroup0DynamicOffsets;
    if (dyn !== undefined) {
      if (Array.isArray(dyn) || ArrayBuffer.isView(dyn)) {
        const arr = dyn as ArrayLike<number>;
        for (let k = 0; k < arr.length; k++) {
          const off = arr[k] | 0;
          h1 = Math.imul(h1 ^ off, 16777619) >>> 0;
          h2 = Math.imul(h2 ^ (off + 17), 2246822519) >>> 0;
        }
      } else {
        for (const off of dyn) {
          h1 = Math.imul(h1 ^ (off | 0), 16777619) >>> 0;
          h2 = Math.imul(h2 ^ ((off | 0) + 17), 2246822519) >>> 0;
        }
      }
    }
    h1 = Math.imul(h1 ^ vId, 16777619) >>> 0;
    h1 = Math.imul(h1 ^ iId, 16777619) >>> 0;
    h1 = Math.imul(h1 ^ ((cmd._indexCount << 1) | idxFmt), 16777619) >>> 0;
    h2 = Math.imul(h2 ^ (vId ^ (iId << 3) ^ cmd._indexCount), 2246822519) >>> 0;
  }
  return `globe_g${slotPoolGen}_n${count}_${h1.toString(36)}_${h2.toString(36)}`;
}

function recordGlobeCommandsIntoBundle(
  bundleEncoder: GPURenderBundleEncoder,
  commands: CesiumAnyDrawCommand[],
  count: number,
): number {
  for (let c = 0; c < count; c++) {
    const cmd = commands[c] as unknown as GlobeBundleCommand;
    bundleEncoder.setPipeline(cmd._pipeline!);
    const bindGroups = cmd._bindGroups!;
    for (let g = 0; g < bindGroups.length; g++) {
      if (g === 0 && cmd._bindGroup0DynamicOffsets !== undefined) {
        bundleEncoder.setBindGroup(
          0,
          bindGroups[0],
          cmd._bindGroup0DynamicOffsets,
        );
      } else {
        bundleEncoder.setBindGroup(g, bindGroups[g]);
      }
    }
    bundleEncoder.setVertexBuffer(0, cmd._vertexBuffer!);
    bundleEncoder.setIndexBuffer(
      cmd._indexBuffer!,
      cmd._indexFormat ?? "uint16",
    );
    bundleEncoder.drawIndexed(cmd._indexCount!);
  }
  return count;
}

/**
 * Dispatch the globe-surface commands for a single frustum. Caller
 * (the SceneRenderer's `_executeGlobePass` wrapper) is responsible
 * for:
 *
 *   - Skipping when `frustumCommands.indices[Pass.GLOBE]` is zero.
 *   - Running the pragma-stripped diagnostic prelude.
 *   - Calling `context.uniformState.updatePass(Pass.GLOBE)`.
 */
export function executeGlobeDispatch(
  commands: CesiumAnyDrawCommand[],
  count: number,
  config: WebGPURenderFrameConfig,
): void {
  const { scene, context, passState } = config;

  const globe = scene.globe;
  const isTranslucent =
    globe &&
    globe._surface &&
    globe._surface._tileProvider &&
    globe._surface._tileProvider.translucencyEnabled;

  if (isTranslucent) {
    executeBatchTranslucent(commands, count, scene, context, passState);
    return;
  }

  const sceneWithOpt = scene as CesiumScene & {
    useGlobeRenderBundles?: boolean;
    _view?: {
      gBufferFramebuffer?: { renderAttachmentView?: unknown } | null;
    } | null;
  };
  const ctxAny = context as unknown as {
    renderBundleManager?: WebGPURenderBundleManager | null;
    currentRenderPassEncoder?: GPURenderPassEncoder | null;
    _globeUniformSlotPoolGeneration?: number;
    scenePipelineFormat?: GPUTextureFormat;
    _msaaSamples?: number;
    device?: GPUDevice;
  };

  const renderPass = ctxAny.currentRenderPassEncoder;
  const bundleManager = ctxAny.renderBundleManager;
  const slotPoolGen = ctxAny._globeUniformSlotPoolGeneration;
  if (
    sceneWithOpt.useGlobeRenderBundles === true &&
    config.usePostProcess !== false &&
    !scene.debugCommandFilter &&
    bundleManager &&
    renderPass &&
    typeof renderPass.executeBundles === "function" &&
    typeof slotPoolGen === "number" &&
    ctxAny.device
  ) {
    const bundleKey = tryBuildGlobeBundleKey(commands, count, slotPoolGen);
    if (bundleKey !== null) {
      const sceneColorFormat =
        ctxAny.scenePipelineFormat ??
        context.presentationFormat ??
        ("bgra8unorm" as GPUTextureFormat);
      const hasSlot1Mrt =
        isSceneFBMrtMode() &&
        Boolean(sceneWithOpt._view?.gBufferFramebuffer?.renderAttachmentView);
      const descriptor: BundleEncoderDescriptor = {
        colorFormats: hasSlot1Mrt
          ? [sceneColorFormat, "rgba16float"]
          : [sceneColorFormat],
        depthStencilFormat: getSceneDepthFormat(ctxAny.device),
        sampleCount: ctxAny._msaaSamples ?? 1,
        label: "GlobeOpaqueBundle",
      };
      const bundle = bundleManager.getOrCreate(bundleKey, descriptor, (enc) =>
        recordGlobeCommandsIntoBundle(enc, commands, count),
      );
      renderPass.executeBundles([bundle]);
      return;
    }
  }

  executeBatch(commands, count, scene, context, passState);
}
