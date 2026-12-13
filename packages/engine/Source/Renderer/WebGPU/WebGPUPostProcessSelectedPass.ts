/// <reference types="@webgpu/types" />
/**
 * Lazy scene ID-pass & `stage.selected` mask orchestration for WebGPU
 * post-processing (`PostProcessStage.selected`, `EdgeDetection`, `Silhouette`).
 *
 * Preserves CesiumJS three-state selection semantics:
 *   - `selected === undefined` -> mode `0` (effect applies to all features, 0 B ID pass)
 *   - `selected = []` (or 0 valid pick IDs) -> mode `2` (effect applies to zero features, 0 B ID pass)
 *   - `selected = [f0, ...]` (>= 1 valid pick ID) -> mode `1` (lazily renders scene ID target)
 *
 * @private
 * @module WebGPUPostProcessSelectedPass
 */

import Pass from "../Pass.js";
import type { WebGPUContext } from "./WebGPUContext.js";
import type { WebGPURenderFrameConfig } from "./WebGPUSceneRendererCommandBatch.js";
import { executePickBatch } from "./WebGPUSceneRendererPickPass.js";
import type { WebGPUSceneRenderer } from "./WebGPUSceneRenderer.js";

export const MAX_SELECTED_PICK_IDS = 16;

export interface StageSelectionState {
  /** 0 = apply to all (`selected === undefined`), 1 = mask to `pickColors`, 2 = empty selection (`[]` -> draw nothing). */
  mode: 0 | 1 | 2;
  /** Number of populated pick-ID RGBA entries in `pickColors` (0..16). */
  count: number;
  /** Flat RGBA floats (64 floats = 16 vec4<f32>). */
  pickColors: Float32Array;
}

interface PickColorLike {
  red?: number;
  green?: number;
  blue?: number;
  alpha?: number;
}

interface FeatureLike {
  pickIds?: Array<{ color?: PickColorLike } | undefined>;
  pickId?: { color?: PickColorLike };
}

interface StageLike {
  enabled?: boolean;
  selected?: FeatureLike[];
  _combinedSelected?: FeatureLike[];
  _stages?: StageLike[];
}

function quantizeByteFloat(value: number | undefined, fallback = 0.0): number {
  const v =
    typeof value === "number" && Number.isFinite(value) ? value : fallback;
  return Math.min(255, Math.max(0, Math.round(v * 255.0))) / 255.0;
}

function pushFeaturePickColors(
  features: readonly FeatureLike[],
  out: Float32Array,
  startIndex: number,
): number {
  let count = startIndex;
  for (let i = 0; i < features.length && count < MAX_SELECTED_PICK_IDS; i++) {
    const f = features[i];
    if (!f) {
      continue;
    }
    if (Array.isArray(f.pickIds)) {
      for (
        let j = 0;
        j < f.pickIds.length && count < MAX_SELECTED_PICK_IDS;
        j++
      ) {
        const c = f.pickIds[j]?.color;
        if (!c) {
          continue;
        }
        const off = count * 4;
        out[off] = quantizeByteFloat(c.red);
        out[off + 1] = quantizeByteFloat(c.green);
        out[off + 2] = quantizeByteFloat(c.blue);
        out[off + 3] = quantizeByteFloat(c.alpha, 1.0);
        count++;
      }
    } else if (f.pickId?.color) {
      const c = f.pickId.color;
      const off = count * 4;
      out[off] = quantizeByteFloat(c.red);
      out[off + 1] = quantizeByteFloat(c.green);
      out[off + 2] = quantizeByteFloat(c.blue);
      out[off + 3] = quantizeByteFloat(c.alpha, 1.0);
      count++;
    }
  }
  return count;
}

function collectSelectedLists(
  stage: StageLike | null | undefined,
  hasDefinedList: { value: boolean },
  collected: FeatureLike[],
): void {
  if (!stage) {
    return;
  }
  const direct = stage._combinedSelected ?? stage.selected;
  if (Array.isArray(direct)) {
    hasDefinedList.value = true;
    for (let i = 0; i < direct.length; i++) {
      collected.push(direct[i]);
    }
  }
  if (Array.isArray(stage._stages)) {
    for (let i = 0; i < stage._stages.length; i++) {
      collectSelectedLists(stage._stages[i], hasDefinedList, collected);
    }
  }
}

/**
 * Resolve effective selection semantics for a library stage or composite stage.
 */
export function resolveStageSelectionState(
  stage: StageLike | null | undefined,
  scratch?: Float32Array,
): StageSelectionState {
  const pickColors = scratch ?? new Float32Array(MAX_SELECTED_PICK_IDS * 4);
  pickColors.fill(0.0);

  const hasDefinedList = { value: false };
  const features: FeatureLike[] = [];
  collectSelectedLists(stage, hasDefinedList, features);

  if (!hasDefinedList.value) {
    return { mode: 0, count: 0, pickColors };
  }

  const count = pushFeaturePickColors(features, pickColors, 0);
  if (count === 0) {
    // Explicit empty selection (`[]`) or zero extractable pick IDs -> draw nothing.
    return { mode: 2, count: 0, pickColors };
  }

  return { mode: 1, count, pickColors };
}

/**
 * True only when at least one enabled stage in `collection` carries a non-empty
 * `selected` feature array with at least one resolvable pick ID.
 */
export function collectionNeedsPostProcessSelectedPass(
  collection: { _stages?: StageLike[] } | null | undefined,
): boolean {
  const stages = collection?._stages;
  if (!Array.isArray(stages) || stages.length === 0) {
    return false;
  }
  for (let i = 0; i < stages.length; i++) {
    const s = stages[i];
    if (!s || s.enabled === false) {
      continue;
    }
    const state = resolveStageSelectionState(s);
    if (state.mode === 1 && state.count > 0) {
      return true;
    }
  }
  return false;
}

/**
 * Lazily renders the single-sample scene pick-ID pass into `SceneFramebuffer.idTarget`
 * ONLY when `scene.environmentState.usePostProcessSelected === true`. Returns the ID
 * color texture view, or `null` (0 B allocation, 0 GPU passes) otherwise.
 */
export function executePostProcessSelectedIdPass(
  host: WebGPUSceneRenderer,
  config: WebGPURenderFrameConfig,
  encoder: GPUCommandEncoder | undefined,
): GPUTextureView | null {
  const { context, scene } = config;
  const envState =
    (scene as { _environmentState?: { usePostProcessSelected?: boolean } })
      ?._environmentState ??
    (scene as { environmentState?: { usePostProcessSelected?: boolean } })
      ?.environmentState;
  if (
    !encoder ||
    envState?.usePostProcessSelected !== true ||
    !host._sceneFramebuffer
  ) {
    return null;
  }

  const pickFormat: GPUTextureFormat =
    (context as { pickPipelineFormat?: GPUTextureFormat }).pickPipelineFormat ??
    "rgba8unorm";
  const idTarget = host._sceneFramebuffer.ensureIdTarget(pickFormat);
  if (!idTarget) {
    return null;
  }
  const colorView = idTarget.getColorTextureView(0);
  const depthView = idTarget.getDepthTextureView();
  if (!colorView || !depthView) {
    return null;
  }

  const idTex = idTarget.getColorTexture(0);
  const width = Math.max(1, idTex?.width ?? context.drawingBufferWidth ?? 1);
  const height = Math.max(1, idTex?.height ?? context.drawingBufferHeight ?? 1);
  const dynamicState = {
    viewport: { x: 0, y: 0, width, height },
    scissor: { x: 0, y: 0, width, height },
  };
  const view = (
    scene as {
      _view?: {
        frustumCommandsList?: CesiumFrustumCommands[];
        passState?: CesiumPassState;
      };
    }
  )?._view;
  const frustumCommandsList = view?.frustumCommandsList ?? [];
  const passState =
    view?.passState ??
    ({
      framebuffer: undefined,
      viewport: { x: 0, y: 0, width, height },
    } as unknown as CesiumPassState);
  const numFrustums = frustumCommandsList.length;

  const wgpuContext = context as unknown as WebGPUContext & {
    _currentRenderPassEncoder?: GPURenderPassEncoder | null;
    _clearDepth?: number;
    uniformState?: CesiumUniformState;
    withRenderPassTimestamps?: (
      desc: GPURenderPassDescriptor,
      label: string,
    ) => GPURenderPassDescriptor;
  };
  const uniformState = wgpuContext.uniformState;
  const camera = scene.camera;
  const far = camera?.frustum?.far ?? 1e8;

  if (numFrustums === 0) {
    const clearDesc: GPURenderPassDescriptor = {
      label: "PostProcess Selected ID clear",
      colorAttachments: [
        {
          view: colorView,
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
          loadOp: "clear",
          storeOp: "store",
        },
      ],
      depthStencilAttachment: {
        view: depthView,
        depthClearValue: wgpuContext._clearDepth ?? 1.0,
        depthLoadOp: "clear",
        depthStoreOp: "discard",
        stencilClearValue: 0,
        stencilLoadOp: "clear",
        stencilStoreOp: "discard",
      },
    };
    const clearPass = encoder.beginRenderPass(
      wgpuContext.withRenderPassTimestamps?.(
        clearDesc,
        "PostProcess Selected ID clear",
      ) ?? clearDesc,
    );
    clearPass.end();
    return colorView;
  }

  const prevEncoder = wgpuContext._currentRenderPassEncoder ?? null;
  try {
    for (let i = 0; i < numFrustums; i++) {
      const index = numFrustums - 1 - i;
      const fc = frustumCommandsList[index];
      if (!fc) {
        continue;
      }
      if (uniformState && typeof host._updateFrustumUniforms === "function") {
        host._updateFrustumUniforms(uniformState, fc.near, far, scene);
      }
      const desc: GPURenderPassDescriptor = {
        label: `PostProcess Selected ID frustum ${i}`,
        colorAttachments: [
          {
            view: colorView,
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
            loadOp: i === 0 ? "clear" : "load",
            storeOp: "store",
          },
        ],
        depthStencilAttachment: {
          view: depthView,
          depthClearValue: wgpuContext._clearDepth ?? 1.0,
          depthLoadOp: "clear",
          depthStoreOp: "discard",
          stencilClearValue: 0,
          stencilLoadOp: "clear",
          stencilStoreOp: "discard",
        },
      };
      const pass = encoder.beginRenderPass(
        wgpuContext.withRenderPassTimestamps?.(
          desc,
          `PostProcess Selected ID frustum ${i}`,
        ) ?? desc,
      );
      wgpuContext._currentRenderPassEncoder = pass;
      pass.setViewport(0, 0, width, height, 0, 1);
      pass.setScissorRect(0, 0, width, height);
      try {
        const passes = [
          Pass.GLOBE,
          Pass.CESIUM_3D_TILE,
          Pass.VOXELS,
          Pass.OPAQUE,
          Pass.TRANSLUCENT,
        ];
        for (const p of passes) {
          executePickBatch(
            fc,
            p,
            scene,
            wgpuContext,
            passState,
            pass,
            dynamicState,
          );
        }
      } finally {
        pass.end();
        wgpuContext._currentRenderPassEncoder = null;
      }
    }
  } finally {
    wgpuContext._currentRenderPassEncoder = prevEncoder;
  }

  return colorView;
}

/**
 * Forward the lazy ID texture view (or `null` when idle) to all active library stages.
 */
export function applySelectedIdViewToLibraryStages(
  pipeline: {
    _libraryStages?: Array<{
      setSelectedIdView?: (view: GPUTextureView | null) => void;
    }>;
  },
  idView: GPUTextureView | null,
): void {
  const libStages = pipeline._libraryStages;
  if (!Array.isArray(libStages)) {
    return;
  }
  for (let i = 0; i < libStages.length; i++) {
    libStages[i]?.setSelectedIdView?.(idView);
  }
}
