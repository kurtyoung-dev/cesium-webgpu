/**
 * The SceneRenderer surface the multi-frustum dispatch loop
 * (`executeFrustumLoop` in `WebGPUSceneRendererFrustumLoop.ts`) reads, writes
 * and calls back into.
 *
 * @module WebGPUSceneRendererFrustumLoopHost
 */

import type { WebGPUContext } from "./WebGPUContext.js";
import type { WebGPUCpuPassProfiler } from "./WebGPUCpuPassProfiler.js";
import type { WebGPUGlobeDepth } from "./WebGPUGlobeDepth.js";
import type { WebGPUOIT } from "./WebGPUOIT.js";
import type { WebGPUSceneFramebuffer } from "./WebGPUSceneFramebuffer.js";
import type { WebGPURenderFrameConfig } from "./WebGPUSceneRenderer.js";
import type { WebGPUTranslucentTileClassification } from "./WebGPUTranslucentTileClassification.js";

/**
 * SceneRenderer surface the frustum-loop helper reaches back to.
 * Fields precede method callbacks.
 */
export interface FrustumLoopHost {
  // Field reads
  _globeDepth: WebGPUGlobeDepth | null;
  _sceneFramebuffer: WebGPUSceneFramebuffer | null;
  _oit: WebGPUOIT | null;
  _translucentTileClassification: WebGPUTranslucentTileClassification | null;
  _cpuPassProfiler: WebGPUCpuPassProfiler;
  // OIT deferral for Gaussian splats is opt-in. The default value, false,
  // keeps WebGL-parity inline execution. See the flag on WebGPUSceneRenderer.
  _splatOITDeferral: boolean;

  // Field writes
  _capturedFrustumRanges: { near: number; far: number }[];
  _currentFrustumIndex: number;
  _deferredOITSplats: {
    commands: CesiumAnyDrawCommand[];
    count: number;
  } | null;

  // Method callbacks
  _updateFrustumUniforms(
    uniformState: CesiumUniformState,
    near: number,
    far: number,
    scene: CesiumScene,
  ): void;
  _clearDepthStencil(context: WebGPUContext): void;
  _executePassCommands(
    frustumCommands: CesiumFrustumCommands,
    passIndex: number,
    scene: CesiumScene,
    context: WebGPUContext,
    passState: CesiumPassState,
  ): void;
  _executeGlobePass(
    frustumCommands: CesiumFrustumCommands,
    config: WebGPURenderFrameConfig,
  ): void;
  _renderDepthPlane(
    config: WebGPURenderFrameConfig,
    passKind: "scene" | "pick",
  ): void;
  _execute3DTilePasses(
    frustumCommands: CesiumFrustumCommands,
    config: WebGPURenderFrameConfig,
    onAfterTileMainPass?: () => void,
  ): void;
  _executeOpaquePass(
    frustumCommands: CesiumFrustumCommands,
    config: WebGPURenderFrameConfig,
  ): void;
  _executeTranslucentPass(
    frustumCommands: CesiumFrustumCommands,
    config: WebGPURenderFrameConfig,
  ): void;
  _captureRefractionScene(config: WebGPURenderFrameConfig): void;
  _resumeScenePass(context: WebGPUContext): void;
}
