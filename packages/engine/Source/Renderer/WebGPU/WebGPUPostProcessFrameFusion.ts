/// <reference types="@webgpu/types" />
/**
 * Guarded display-tail pass fusion helper extracted from
 * `WebGPUPostProcessFrameChain.ts`.
 *
 * Eliminates the terminal `IdentityBlit` full-screen render pass ONLY when:
 *   1. `Tonemap` is enabled and live,
 *   2. Every intervening stage (`UserStage`, `LibraryStage`, `ColorGrading`,
 *      `CustomStage`, `FXAA`, FrameGraph live tail nodes, and `LensRain`) is
 *      inactive,
 *   3. `intermediateFormat === canvasFormat`, and
 *   4. `_identityColorMode === IdentityBlitColorMode.IDENTITY` (`0`).
 *
 * When GradeLut is also active under those exact invariants, `Tonemap` writes
 * to one intermediate target and `GradeLut` writes straight to `destView`,
 * fusing `GradeLut + IdentityBlit` with bit-identical numeric output.
 *
 * @module WebGPUPostProcessFrameFusion
 */

import type { CompiledStage } from "./WebGPUPostProcessSinglePassStages.js";
import type { WebGPUUserPostProcessStage } from "./WebGPUUserPostProcessStage.js";
import type { WebGPULibraryPostProcessStage } from "./WebGPULibraryPostProcessStage.js";
import type {
  CompiledFrameGraphPlan,
  WebGPUPostProcessFrameGraph,
} from "./WebGPUPostProcessFrameGraph.js";
import { getRealismStateForHost } from "./WebGPUPostProcessRealismBindings.js";
import {
  executeRealismDisplayStages,
  hasActiveRealismDisplayStages,
} from "./WebGPUPostProcessRealismChain.js";
import { createSinglePassStagePipeline } from "./WebGPUPostProcessFormatPipelines.js";

type TonemapFusionStage = CompiledStage & {
  _canvasPipeline?: GPURenderPipeline;
  _canvasTargetFormat?: GPUTextureFormat;
  _canvasDevice?: GPUDevice;
  _canvasShaderModule?: GPUShaderModule;
};

export interface DisplayTailPlanState {
  readonly plan: CompiledFrameGraphPlan;
  readonly liveIds: ReadonlySet<string>;
}

export interface DisplayTailFusionHost {
  _device: GPUDevice | null;
  _frameGraph?: WebGPUPostProcessFrameGraph;
  // True when the terminal display stage may write straight to the canvas and
  // skip the final blit. False runs every stage into the intermediate format
  // and ends with the blit.
  _fuseDisplayTail?: boolean;
  _intermediateFormat?: GPUTextureFormat;
  _canvasFormat?: GPUTextureFormat;
  _identityColorMode?: number;
  _sampler: GPUSampler | null;
  _tonemapStage: CompiledStage | null;
  _colorGradingStage: CompiledStage | null;
  _fxaaStage: CompiledStage | null;
  _userStages: WebGPUUserPostProcessStage[];
  _libraryStages: WebGPULibraryPostProcessStage[];
  _customStages: CompiledStage[];
  _pingView: GPUTextureView | null;
  _pongView: GPUTextureView | null;
  _width?: number;
  _height?: number;
  _executeSinglePassStage(
    encoder: GPUCommandEncoder,
    stage: CompiledStage,
    sourceView: GPUTextureView,
    targetView: GPUTextureView,
  ): void;
  _executeCopyStage(
    encoder: GPUCommandEncoder,
    sourceView: GPUTextureView,
    targetView: GPUTextureView,
  ): void;
}

function hasAnyEnabledStage(
  list: ReadonlyArray<{ enabled: boolean }>,
  prefix: string,
  liveIds: ReadonlySet<string> | null,
): boolean {
  for (let i = 0; i < list.length; i++) {
    if (list[i].enabled && (!liveIds || liveIds.has(`${prefix}:${i}`))) {
      return true;
    }
  }
  return false;
}

function hasExecutableLiveNodes(
  activePlan: CompiledFrameGraphPlan | null | undefined,
): boolean {
  if (!activePlan) {
    return false;
  }
  for (let i = 0; i < activePlan.liveNodes.length; i++) {
    if (typeof activePlan.liveNodes[i].execute === "function") {
      return true;
    }
  }
  return false;
}

/**
 * Evaluates all strict safety guards before fusing the terminal display blit.
 */
export function canFuseTonemapGradeLutBlit(
  host: DisplayTailFusionHost,
  liveIds: ReadonlySet<string> | null,
  activePlan: CompiledFrameGraphPlan | null | undefined,
  fmt: GPUTextureFormat,
  canvasFmt: GPUTextureFormat,
): boolean {
  if (!host._tonemapStage?.enabled) {
    return false;
  }
  if (liveIds && !liveIds.has("Tonemap")) {
    return false;
  }
  if ((host._identityColorMode ?? 0) !== 0) {
    return false;
  }
  const rs = getRealismStateForHost(host);
  const gradeLutActive = Boolean(
    rs?.active &&
    rs.snapshot.gradeLutEnabled &&
    rs.snapshot.gradeLutIntensity > 1.0e-5,
  );
  // GradeLut still requires `fmt === canvasFmt`; Tonemap alone can target
  // `canvasFmt` directly via its lazily compiled `_canvasPipeline`.
  if (fmt !== canvasFmt && (gradeLutActive || !host._device)) {
    return false;
  }
  if (
    hasAnyEnabledStage(host._userStages, "UserStage", liveIds) ||
    hasAnyEnabledStage(host._libraryStages, "LibraryStage", liveIds) ||
    hasAnyEnabledStage(host._customStages, "CustomStage", liveIds)
  ) {
    return false;
  }
  if (
    host._colorGradingStage?.enabled &&
    (!liveIds || liveIds.has("ColorGrading"))
  ) {
    return false;
  }
  if (host._fxaaStage?.enabled && (!liveIds || liveIds.has("FXAA"))) {
    return false;
  }
  if (hasExecutableLiveNodes(activePlan)) {
    return false;
  }
  if (
    rs?.active &&
    rs.snapshot.lensRainEnabled &&
    rs.snapshot.lensRainIntensity > 1.0e-5
  ) {
    return false;
  }
  return true;
}

/**
 * Executes the guarded fused display tail (`Tonemap -> destView`, or
 * `Tonemap -> mid -> GradeLut -> destView`), returning `true` when executed.
 */
export function executeGuardedFusedDisplayTail(
  host: DisplayTailFusionHost,
  encoder: GPUCommandEncoder,
  currentView: GPUTextureView,
  destView: GPUTextureView,
  sourceView: GPUTextureView,
  liveIds: ReadonlySet<string> | null,
  activePlan: CompiledFrameGraphPlan | null | undefined,
  w: number,
  h: number,
  fmt: GPUTextureFormat,
  canvasFmt: GPUTextureFormat,
): boolean {
  if (!canFuseTonemapGradeLutBlit(host, liveIds, activePlan, fmt, canvasFmt)) {
    return false;
  }
  const rs = getRealismStateForHost(host);
  const gradeLutActive = Boolean(
    rs?.active &&
    rs.snapshot.gradeLutEnabled &&
    rs.snapshot.gradeLutIntensity > 1.0e-5,
  );
  const fg = host._frameGraph;
  const device = host._device;
  if (!gradeLutActive) {
    const stage = host._tonemapStage! as TonemapFusionStage;
    const origPipeline = stage.pipeline;
    if (fmt !== canvasFmt && device) {
      if (
        !stage._canvasPipeline ||
        stage._canvasTargetFormat !== canvasFmt ||
        stage._canvasDevice !== device ||
        stage._canvasShaderModule !== stage.shaderModule
      ) {
        stage._canvasPipeline = createSinglePassStagePipeline(
          device,
          `${stage.name}-Canvas`,
          stage.shaderModule,
          stage.bindGroupLayout,
          canvasFmt,
        );
        stage._canvasTargetFormat = canvasFmt;
        stage._canvasDevice = device;
        stage._canvasShaderModule = stage.shaderModule;
      }
      stage.pipeline = stage._canvasPipeline;
    }
    try {
      host._executeSinglePassStage(encoder, stage, currentView, destView);
    } finally {
      stage.pipeline = origPipeline;
    }
    fg?.releaseView(currentView);
    return true;
  }

  let midView: GPUTextureView;
  if (fg && device) {
    const slot = fg.acquireFullResTarget(device, w, h, fmt, [
      currentView,
      sourceView,
      destView,
    ]);
    host._executeSinglePassStage(
      encoder,
      host._tonemapStage!,
      currentView,
      slot.view,
    );
    fg.releaseView(currentView);
    midView = slot.view;
  } else {
    const ping = host._pingView!;
    midView = ping === currentView ? host._pongView! : ping;
    host._executeSinglePassStage(
      encoder,
      host._tonemapStage!,
      currentView,
      midView,
    );
  }
  executeRealismDisplayStages(host, encoder, midView, sourceView, destView);
  fg?.releaseView(midView);
  return true;
}

/**
 * Fallback unfused display tail: Tonemap, user/library stages,
 * ColorGrading, custom stages, FXAA, GradeLut/LensRain, and final copy blit.
 */
export function executeUnfusedDisplayTail(
  host: DisplayTailFusionHost,
  encoder: GPUCommandEncoder,
  currentView: GPUTextureView,
  destView: GPUTextureView,
  depth: GPUTextureView | null,
  sourceView: GPUTextureView,
  liveIds: ReadonlySet<string> | null,
  activeState: DisplayTailPlanState | undefined,
  w: number,
  h: number,
  fmt: GPUTextureFormat,
  canvasFmt: GPUTextureFormat = host._canvasFormat ?? fmt,
): void {
  const fg = host._frameGraph;
  const device = host._device;
  const views = [host._pingView!, host._pongView!];
  let viewIndex = 0;
  const runSinglePassTarget = (stage: CompiledStage): GPUTextureView => {
    if (fg && device) {
      const slot = fg.acquireFullResTarget(device, w, h, fmt, [
        currentView,
        sourceView,
        destView,
      ]);
      host._executeSinglePassStage(encoder, stage, currentView, slot.view);
      fg.releaseView(currentView);
      return slot.view;
    }
    const targetView = views[viewIndex];
    host._executeSinglePassStage(encoder, stage, currentView, targetView);
    viewIndex = (viewIndex + 1) % 2;
    return targetView;
  };

  if (host._tonemapStage?.enabled && (!liveIds || liveIds.has("Tonemap"))) {
    currentView = runSinglePassTarget(host._tonemapStage);
  }

  for (const [prefix, list] of [
    ["UserStage", host._userStages],
    ["LibraryStage", host._libraryStages],
  ] as const) {
    for (let i = 0; i < list.length; i++) {
      const stage = list[i];
      if (!stage.enabled || (liveIds && !liveIds.has(`${prefix}:${i}`))) {
        continue;
      }
      const nextView = stage.execute(
        encoder,
        currentView,
        depth,
        host._sampler!,
      );
      if (fg && nextView !== currentView) {
        fg.releaseView(currentView);
      }
      currentView = nextView;
    }
  }

  const singlePassStages: CompiledStage[] = [];
  if (
    host._colorGradingStage?.enabled &&
    (!liveIds || liveIds.has("ColorGrading"))
  ) {
    singlePassStages.push(host._colorGradingStage);
  }

  for (let i = 0; i < host._customStages.length; i++) {
    const s = host._customStages[i];
    if (s.enabled && (!liveIds || liveIds.has(`CustomStage:${i}`))) {
      singlePassStages.push(s);
    }
  }
  if (host._fxaaStage?.enabled && (!liveIds || liveIds.has("FXAA"))) {
    singlePassStages.push(host._fxaaStage);
  }

  const lastStage =
    singlePassStages.length > 0
      ? singlePassStages[singlePassStages.length - 1]
      : undefined;
  const canFuseLastSinglePass =
    host._fuseDisplayTail === true &&
    Boolean(fg) &&
    Boolean(lastStage?.pipeline) &&
    (host._identityColorMode ?? 0) === 0 &&
    !hasExecutableLiveNodes(activeState?.plan) &&
    !hasActiveRealismDisplayStages(host) &&
    (fmt === canvasFmt || Boolean(device));

  if (canFuseLastSinglePass) {
    const lastIdx = singlePassStages.length - 1;
    for (let i = 0; i < lastIdx; i++) {
      currentView = runSinglePassTarget(singlePassStages[i]);
    }
    const terminalStage = singlePassStages[lastIdx] as TonemapFusionStage;
    const origPipeline = terminalStage.pipeline;
    if (fmt !== canvasFmt && device) {
      if (
        !terminalStage._canvasPipeline ||
        terminalStage._canvasTargetFormat !== canvasFmt ||
        terminalStage._canvasDevice !== device ||
        terminalStage._canvasShaderModule !== terminalStage.shaderModule
      ) {
        terminalStage._canvasPipeline = createSinglePassStagePipeline(
          device,
          `${terminalStage.name}-Canvas`,
          terminalStage.shaderModule,
          terminalStage.bindGroupLayout,
          canvasFmt,
        );
        terminalStage._canvasTargetFormat = canvasFmt;
        terminalStage._canvasDevice = device;
        terminalStage._canvasShaderModule = terminalStage.shaderModule;
      }
      terminalStage.pipeline = terminalStage._canvasPipeline;
    }
    try {
      host._executeSinglePassStage(
        encoder,
        terminalStage,
        currentView,
        destView,
      );
    } finally {
      terminalStage.pipeline = origPipeline;
    }
    fg?.releaseView(currentView);
    return;
  }

  for (let i = 0; i < singlePassStages.length; i++) {
    currentView = runSinglePassTarget(singlePassStages[i]);
  }

  if (activeState) {
    for (let i = 0; i < activeState.plan.liveNodes.length; i++) {
      activeState.plan.liveNodes[i].execute?.(encoder);
    }
  }

  currentView = executeRealismDisplayStages(
    host,
    encoder,
    currentView,
    sourceView,
  );
  host._executeCopyStage(encoder, currentView, destView);
  fg?.releaseView(currentView);
}
