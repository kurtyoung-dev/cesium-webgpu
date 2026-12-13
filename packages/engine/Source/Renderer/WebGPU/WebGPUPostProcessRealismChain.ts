/// <reference types="@webgpu/types" />
/**
 * Lazy host-keyed execution chain for realism post-process passes:
 * 4-layer Black Marble SkyGlow, AiryRainbow LUT, bilateral-grid LocalTone,
 * Oklab 32^3 GradeLut, and capillary LensRain.
 *
 * Delegates state management, 2-slot ping-pong bind-group caching (0 steady-
 * state `createBindGroup` calls per frame), cached 1x1 far-depth placeholder,
 * and async pipeline warmup to `WebGPUPostProcessRealismBindings`.
 *
 * @module WebGPUPostProcessRealismChain
 */

import AiryRainbowWGSL from "../../Shaders/WebGPU/PostProcess/AiryRainbow.js";
import BlackMarbleSkyGlowWGSL from "../../Shaders/WebGPU/PostProcess/BlackMarbleSkyGlow.js";
import GradeLutApplyWGSL from "../../Shaders/WebGPU/PostProcess/GradeLutApply.js";
import GradeLutBakeWGSL from "../../Shaders/WebGPU/PostProcess/GradeLutBake.js";
import LensRainWGSL from "../../Shaders/WebGPU/PostProcess/LensRain.js";
import LocalToneCompositeWGSL from "../../Shaders/WebGPU/PostProcess/LocalToneComposite.js";
import LocalToneGridWGSL from "../../Shaders/WebGPU/PostProcess/LocalToneGrid.js";
import {
  packSkyGlowContributorsRTE,
  type SkyGlowContributor,
} from "../../Scene/Atmosphere/BlackMarbleSkyGlow.js";
import { readRealismSnapshotFromScene } from "./WebGPUPostProcessRealismSync.js";
import {
  DEPTH_MODE_FORWARD_Z,
  DEPTH_MODE_REVERSE_Z,
  isDeviceReverseZ,
  resolveSceneDepthMode,
} from "./WebGPUDepthConfig.js";
import {
  executeSurfaceTrackComposite,
  type SurfaceTrackStampInput,
} from "./WebGPUSurfaceTrackClipmap.js";
import { m4Values } from "./webgpuTypeHelpers.js";
import {
  hasWgslSubgroups,
  specializeLocalToneGridWgsl,
} from "./WebGPUWave15ShaderSpecializer.js";
import {
  copyRotationMat4,
  destroyRealismStagesForOwner,
  ensureAiryRainbowResources,
  ensureGradeLutResources,
  ensureLensRainResources,
  ensureLocalToneResources,
  ensureRealismFarDepthPlaceholderView,
  ensureSkyGlowBGLAndUBO,
  getOrCreateRealismState,
  getRealismStateForHost,
  registerRealismOwnerHost,
  resolveRealismActiveForHostOrOwner,
  resolveTwoSlotBindGroup,
  warmRealismPipelinesAsync,
  type RealismChainHost,
  type RealismChainState,
} from "./WebGPUPostProcessRealismBindings.js";

export type { RealismChainHost };

export function syncRealismStages(
  host: RealismChainHost | null | undefined,
  scene: unknown,
  ownerKey?: object | null,
): void {
  if (!host?._device || typeof host._device !== "object") {
    return;
  }
  if (ownerKey && typeof ownerKey === "object") {
    registerRealismOwnerHost(ownerKey, host);
  }
  const fmt = host._intermediateFormat || host._canvasFormat || "bgra8unorm";
  const s = getOrCreateRealismState(host, host._device, fmt);
  const activeFlag = readRealismSnapshotFromScene(scene, s.snapshot);
  s.active = typeof activeFlag === "boolean" ? activeFlag : false;
  if (s.active && !s.asyncWarmStarted) {
    const gridWgsl = specializeLocalToneGridWgsl(
      LocalToneGridWGSL,
      hasWgslSubgroups(host._device),
    );
    warmRealismPipelinesAsync(s, gridWgsl);
  }
  const sc = scene as {
    _frameState?: {
      useLogDepth?: boolean;
      context?: {
        _logDepthWriteEnabled?: boolean;
        _reverseZ?: boolean;
        uniformState?: {
          inverseProjection?: object | ArrayLike<number>;
          inverseView?: object | ArrayLike<number>;
          currentFrustum?: { x?: number; y?: number };
          sunDirectionWC?: { x: number; y: number; z: number };
        };
      };
      camera?: {
        positionWC?: { x: number; y: number; z: number };
        positionCartographic?: { height?: number };
        frustum?: { near?: number; far?: number };
      };
      nightCityLights?: {
        contributors?: ReadonlyArray<SkyGlowContributor>;
      };
    };
    realismPostProcess?: {
      skyGlow?: { contributors?: ReadonlyArray<SkyGlowContributor> };
      surfaceTracks?: { stamps?: ReadonlyArray<SurfaceTrackStampInput> };
    };
    surfaceTrackStamps?: ReadonlyArray<SurfaceTrackStampInput>;
  } | null;
  const ctx = sc?._frameState?.context;
  const us = ctx?.uniformState;
  if (us?.inverseProjection) {
    const arr = m4Values(us.inverseProjection);
    for (let i = 0; i < 16; i++) {
      s.inverseProjection[i] = arr[i] ?? 0;
    }
  }
  if (us?.inverseView) {
    copyRotationMat4(
      m4Values(us.inverseView) as unknown as { [index: number]: number },
      s.inverseViewRotation,
    );
  }
  s.depthMode = ctx
    ? resolveSceneDepthMode(ctx, sc?._frameState)
    : isDeviceReverseZ(host._device)
      ? DEPTH_MODE_REVERSE_Z
      : DEPTH_MODE_FORWARD_Z;
  s.nearPlane =
    us?.currentFrustum?.x ?? sc?._frameState?.camera?.frustum?.near ?? 0.1;
  s.farPlane =
    us?.currentFrustum?.y ?? sc?._frameState?.camera?.frustum?.far ?? 1.0e8;
  if (us?.sunDirectionWC) {
    s.sunDirWC = [
      us.sunDirectionWC.x,
      us.sunDirectionWC.y,
      us.sunDirectionWC.z,
    ];
  }
  if (sc?._frameState?.camera?.positionWC) {
    s.cameraPosWC = sc._frameState.camera.positionWC;
  }
  s.cameraAltMeters =
    sc?._frameState?.camera?.positionCartographic?.height ?? 1000.0;
  s.skyGlowContributors =
    sc?.realismPostProcess?.skyGlow?.contributors ??
    sc?._frameState?.nightCityLights?.contributors ??
    null;
  s.surfaceTrackStamps =
    sc?.realismPostProcess?.surfaceTracks?.stamps ??
    sc?.surfaceTrackStamps ??
    null;
}

export function hasActiveRealismStages(
  hostOrOwner: RealismChainHost | object | null | undefined,
): boolean {
  if (!hostOrOwner) {
    return false;
  }
  return resolveRealismActiveForHostOrOwner(hostOrOwner);
}

/**
 * Returns true when any Wave 11 realism display stage (GradeLut or LensRain)
 * will actually emit a render pass this frame so guarded FrameChain fusion
 * can evaluate cleanly without breaking intervening passes.
 */
export function hasActiveRealismDisplayStages(
  host: RealismChainHost | null | undefined,
): boolean {
  if (!host) {
    return false;
  }
  const s = getRealismStateForHost(host);
  if (!s || !s.active) {
    return false;
  }
  const gl =
    s.snapshot.gradeLutEnabled && s.snapshot.gradeLutIntensity > 1.0e-5;
  const lr =
    s.snapshot.lensRainEnabled && s.snapshot.lensRainIntensity > 1.0e-5;
  return gl || lr;
}

function acquireOutputTarget(
  host: RealismChainHost,
  currentView: GPUTextureView,
  sourceView: GPUTextureView,
): { view: GPUTextureView; releasePrev: boolean } {
  const fg = host._frameGraph;
  const device = host._device;
  if (fg && device) {
    const w = Math.max(1, host._width || 1);
    const h = Math.max(1, host._height || 1);
    const fmt = host._intermediateFormat || host._canvasFormat || "bgra8unorm";
    const slot = fg.acquireFullResTarget(device, w, h, fmt, [
      currentView,
      sourceView,
    ]);
    return { view: slot.view, releasePrev: true };
  }
  return { view: sourceView, releasePrev: false };
}

function runSkyGlowPass(
  host: RealismChainHost,
  s: RealismChainState,
  encoder: GPUCommandEncoder,
  currentView: GPUTextureView,
  sourceView: GPUTextureView,
): GPUTextureView {
  const { device, format, snapshot } = s;
  if (!snapshot.skyGlowEnabled || snapshot.skyGlowIntensity <= 1.0e-5) {
    return currentView;
  }
  const cont = s.skyGlowContributors;
  if (!cont || cont.length === 0) {
    return currentView;
  }
  ensureSkyGlowBGLAndUBO(s);
  if (!s.sgPipeline) {
    const mod = device.createShaderModule({
      label: "BlackMarbleSkyGlow WGSL",
      code: BlackMarbleSkyGlowWGSL,
    });
    s.sgPipeline = device.createRenderPipeline({
      label: "BlackMarbleSkyGlow Pipeline",
      layout: device.createPipelineLayout({ bindGroupLayouts: [s.sgBGL!] }),
      vertex: { module: mod, entryPoint: "vertexMain" },
      fragment: {
        module: mod,
        entryPoint: "fragmentMain",
        targets: [{ format }],
      },
      primitive: { topology: "triangle-list" },
    });
  }
  s.sgUboData.set(s.inverseProjection, 0);
  s.sgUboData.set(s.inverseViewRotation, 16);
  const camLen = Math.hypot(s.cameraPosWC.x, s.cameraPosWC.y, s.cameraPosWC.z);
  const sunElev =
    camLen > 1.0
      ? (s.sunDirWC[0] * s.cameraPosWC.x +
          s.sunDirWC[1] * s.cameraPosWC.y +
          s.sunDirWC[2] * s.cameraPosWC.z) /
        camLen
      : s.sunDirWC[2];
  const nightDot = Math.max(0.0, 0.25 - sunElev);
  const nightFactor = Math.min(1.0, nightDot * 2.2);
  const packedCont = s.sgUboData.subarray(40, 72);
  const count = packSkyGlowContributorsRTE(cont, s.cameraPosWC, packedCont);
  s.sgUboData[32] = nightFactor;
  s.sgUboData[33] = snapshot.skyGlowIntensity;
  s.sgUboData[34] = count;
  s.sgUboData[35] = s.cameraAltMeters;
  s.sgUboData[36] = s.depthMode === DEPTH_MODE_REVERSE_Z ? 1.0 : 0.0;
  s.sgUboData[37] = 0.0;
  s.sgUboData[38] = 0.0;
  s.sgUboData[39] = 0.0;
  device.queue.writeBuffer(
    s.sgUBO!,
    0,
    s.sgUboData as Float32Array<ArrayBuffer>,
  );

  const target = acquireOutputTarget(host, currentView, sourceView);
  if (target.view === currentView) {
    return currentView;
  }
  const bg = resolveTwoSlotBindGroup(
    s.sgBGCache,
    [currentView, host._sampler, s.sgUBO],
    () =>
      device.createBindGroup({
        layout: s.sgBGL!,
        entries: [
          { binding: 0, resource: currentView },
          { binding: 1, resource: host._sampler! },
          { binding: 2, resource: { buffer: s.sgUBO! } },
        ],
      }),
  );
  const clearValue = { r: 0, g: 0, b: 0, a: 1 };
  const sgPass = encoder.beginRenderPass({
    label: "BlackMarbleSkyGlow Pass",
    colorAttachments: [
      { view: target.view, loadOp: "clear", clearValue, storeOp: "store" },
    ],
  });
  sgPass.setPipeline(s.sgPipeline);
  sgPass.setBindGroup(0, bg);
  sgPass.draw(3);
  sgPass.end();
  if (target.releasePrev) {
    host._frameGraph?.releaseView(currentView);
  }
  return target.view;
}

function runAiryRainbowPass(
  host: RealismChainHost,
  s: RealismChainState,
  encoder: GPUCommandEncoder,
  currentView: GPUTextureView,
  depthView: GPUTextureView | null,
  sourceView: GPUTextureView,
): GPUTextureView {
  const { device, format, snapshot } = s;
  if (!snapshot.airyRainbowEnabled || snapshot.airyRainbowIntensity <= 1.0e-5) {
    return currentView;
  }
  const effectiveDepth = depthView ?? ensureRealismFarDepthPlaceholderView(s);
  ensureAiryRainbowResources(s);
  if (!s.rbPipeline) {
    const mod = device.createShaderModule({
      label: "AiryRainbow WGSL",
      code: AiryRainbowWGSL,
    });
    s.rbPipeline = device.createRenderPipeline({
      label: "AiryRainbow Pipeline",
      layout: device.createPipelineLayout({ bindGroupLayouts: [s.rbBGL!] }),
      vertex: { module: mod, entryPoint: "vertexMain" },
      fragment: {
        module: mod,
        entryPoint: "fragmentMain",
        targets: [{ format }],
      },
      primitive: { topology: "triangle-list" },
    });
  }
  s.rbUboData.set(s.inverseProjection, 0);
  s.rbUboData.set(s.inverseViewRotation, 16);
  s.rbUboData[32] = s.sunDirWC[0];
  s.rbUboData[33] = s.sunDirWC[1];
  s.rbUboData[34] = s.sunDirWC[2];
  s.rbUboData[35] = snapshot.airyRainbowIntensity;
  s.rbUboData[36] = snapshot.airyRainbowDropletMm;
  s.rbUboData[37] = 1.0;
  s.rbUboData[38] = s.nearPlane;
  s.rbUboData[39] = s.depthMode;
  device.queue.writeBuffer(
    s.rbUBO!,
    0,
    s.rbUboData as Float32Array<ArrayBuffer>,
  );

  const target = acquireOutputTarget(host, currentView, sourceView);
  if (target.view === currentView) {
    return currentView;
  }
  const bg = resolveTwoSlotBindGroup(
    s.rbBGCache,
    [currentView, effectiveDepth, s.rbLutView, host._sampler, s.rbUBO],
    () =>
      device.createBindGroup({
        layout: s.rbBGL!,
        entries: [
          { binding: 0, resource: currentView },
          { binding: 1, resource: effectiveDepth },
          { binding: 2, resource: s.rbLutView! },
          { binding: 3, resource: host._sampler! },
          { binding: 4, resource: { buffer: s.rbUBO! } },
        ],
      }),
  );
  const rbPass = encoder.beginRenderPass({
    label: "AiryRainbow Pass",
    colorAttachments: [
      {
        view: target.view,
        loadOp: "clear",
        clearValue: { r: 0, g: 0, b: 0, a: 1 },
        storeOp: "store",
      },
    ],
  });
  rbPass.setPipeline(s.rbPipeline);
  rbPass.setBindGroup(0, bg);
  rbPass.draw(3);
  rbPass.end();
  if (target.releasePrev) {
    host._frameGraph?.releaseView(currentView);
  }
  return target.view;
}

function runLocalTonePass(
  host: RealismChainHost,
  s: RealismChainState,
  encoder: GPUCommandEncoder,
  currentView: GPUTextureView,
  sourceView: GPUTextureView,
): GPUTextureView {
  const { device, format, snapshot } = s;
  if (!snapshot.localToneEnabled || snapshot.localToneContrast <= 1.0e-5) {
    return currentView;
  }
  const w = Math.max(1, host._width || 1);
  const h = Math.max(1, host._height || 1);
  ensureLocalToneResources(s);
  if (!s.ltClearPipeline) {
    const ltCode =
      s.ltGridWgslSource ??
      specializeLocalToneGridWgsl(LocalToneGridWGSL, hasWgslSubgroups(device));
    s.ltGridWgslSource = ltCode;
    const gridMod = device.createShaderModule({
      label: "LocalToneGrid WGSL",
      code: ltCode,
    });
    const gridPl = device.createPipelineLayout({
      bindGroupLayouts: [s.ltGridBGL!],
    });
    s.ltClearPipeline = device.createComputePipeline({
      label: "LocalTone Clear",
      layout: gridPl,
      compute: { module: gridMod, entryPoint: "clearMain" },
    });
    s.ltSplatPipeline = device.createComputePipeline({
      label: "LocalTone Splat",
      layout: gridPl,
      compute: { module: gridMod, entryPoint: "splatMain" },
    });
    const compMod = device.createShaderModule({
      label: "LocalToneComposite WGSL",
      code: LocalToneCompositeWGSL,
    });
    s.ltCompPipeline = device.createRenderPipeline({
      label: "LocalTone Composite Pipeline",
      layout: device.createPipelineLayout({ bindGroupLayouts: [s.ltCompBGL!] }),
      vertex: { module: compMod, entryPoint: "vertexMain" },
      fragment: {
        module: compMod,
        entryPoint: "fragmentMain",
        targets: [{ format }],
      },
      primitive: { topology: "triangle-list" },
    });
  }
  s.ltUboData[0] = w;
  s.ltUboData[1] = h;
  s.ltUboData[2] = -8.0;
  s.ltUboData[3] = 1.0 / 16.0;
  s.ltUboData[4] = snapshot.localToneContrast;
  s.ltUboData[5] = snapshot.localToneDetail;
  s.ltUboData[6] = snapshot.localToneShadowLift;
  s.ltUboData[7] = snapshot.localToneHighlightProtect;
  device.queue.writeBuffer(
    s.ltUBO!,
    0,
    s.ltUboData as Float32Array<ArrayBuffer>,
  );

  const gridBg = resolveTwoSlotBindGroup(
    s.ltGridBGCache,
    [currentView, s.ltGridBuffer, s.ltUBO],
    () =>
      device.createBindGroup({
        layout: s.ltGridBGL!,
        entries: [
          { binding: 0, resource: currentView },
          { binding: 1, resource: { buffer: s.ltGridBuffer! } },
          { binding: 2, resource: { buffer: s.ltUBO! } },
        ],
      }),
  );
  const cPass = encoder.beginComputePass({ label: "LocalTone Build Grid" });
  cPass.setBindGroup(0, gridBg);
  cPass.setPipeline(s.ltClearPipeline);
  cPass.dispatchWorkgroups(256, 8, 1);
  cPass.setPipeline(s.ltSplatPipeline!);
  cPass.dispatchWorkgroups(Math.ceil(w / 8), Math.ceil(h / 8), 1);
  cPass.end();

  const target = acquireOutputTarget(host, currentView, sourceView);
  if (target.view === currentView) {
    return currentView;
  }
  const rBg = resolveTwoSlotBindGroup(
    s.ltCompBGCache,
    [currentView, s.ltGridBuffer, s.ltUBO],
    () =>
      device.createBindGroup({
        layout: s.ltCompBGL!,
        entries: [
          { binding: 0, resource: currentView },
          { binding: 1, resource: { buffer: s.ltGridBuffer! } },
          { binding: 2, resource: { buffer: s.ltUBO! } },
        ],
      }),
  );
  const rPass = encoder.beginRenderPass({
    label: "LocalTone Composite Pass",
    colorAttachments: [
      {
        view: target.view,
        loadOp: "clear",
        clearValue: { r: 0, g: 0, b: 0, a: 1 },
        storeOp: "store",
      },
    ],
  });
  rPass.setPipeline(s.ltCompPipeline!);
  rPass.setBindGroup(0, rBg);
  rPass.draw(3);
  rPass.end();
  if (target.releasePrev) {
    host._frameGraph?.releaseView(currentView);
  }
  return target.view;
}

function runGradeLutPass(
  host: RealismChainHost,
  s: RealismChainState,
  encoder: GPUCommandEncoder,
  currentView: GPUTextureView,
  sourceView: GPUTextureView,
  directDestView?: GPUTextureView,
): GPUTextureView {
  const { device, format, snapshot } = s;
  if (!snapshot.gradeLutEnabled || snapshot.gradeLutIntensity <= 1.0e-5) {
    return currentView;
  }
  ensureGradeLutResources(s);
  if (!s.glBakePipeline) {
    const bMod = device.createShaderModule({
      label: "GradeLutBake WGSL",
      code: GradeLutBakeWGSL,
    });
    s.glBakePipeline = device.createComputePipeline({
      label: "GradeLutBake Pipeline",
      layout: device.createPipelineLayout({ bindGroupLayouts: [s.glBakeBGL!] }),
      compute: { module: bMod, entryPoint: "bakeMain" },
    });
    const aMod = device.createShaderModule({
      label: "GradeLutApply WGSL",
      code: GradeLutApplyWGSL,
    });
    s.glApplyPipeline = device.createRenderPipeline({
      label: "GradeLutApply Pipeline",
      layout: device.createPipelineLayout({
        bindGroupLayouts: [s.glApplyBGL!],
      }),
      vertex: { module: aMod, entryPoint: "vertexMain" },
      fragment: {
        module: aMod,
        entryPoint: "fragmentMain",
        targets: [{ format }],
      },
      primitive: { topology: "triangle-list" },
    });
  }
  const hdrMode = format === "rgba16float" ? 1.0 : 0.0;
  const hdrScale = hdrMode > 0.5 ? 8.0 : 1.0;
  const bakeKey = `${snapshot.gradeLutContrast}:${snapshot.gradeLutSaturation}:${snapshot.gradeLutWarmth}:${snapshot.gradeLutTint}:${hdrScale}`;
  if (s.glLastBakeKey !== bakeKey) {
    s.glLastBakeKey = bakeKey;
    s.glBakeUboData[0] = 32;
    s.glBakeUboData[1] = snapshot.gradeLutContrast;
    s.glBakeUboData[2] = snapshot.gradeLutSaturation;
    s.glBakeUboData[3] = snapshot.gradeLutWarmth;
    s.glBakeUboData[4] = snapshot.gradeLutTint;
    s.glBakeUboData[5] = hdrScale;
    s.glBakeUboData[6] = snapshot.localToneShadowLift;
    s.glBakeUboData[7] = snapshot.localToneHighlightProtect;
    device.queue.writeBuffer(
      s.glBakeUBO!,
      0,
      s.glBakeUboData as Float32Array<ArrayBuffer>,
    );
    const bBg = resolveTwoSlotBindGroup(
      s.glBakeBGCache,
      [s.glLutView, s.glBakeUBO],
      () =>
        device.createBindGroup({
          layout: s.glBakeBGL!,
          entries: [
            { binding: 0, resource: s.glLutView! },
            { binding: 1, resource: { buffer: s.glBakeUBO! } },
          ],
        }),
    );
    const bPass = encoder.beginComputePass({ label: "GradeLut 32^3 Bake" });
    bPass.setPipeline(s.glBakePipeline);
    bPass.setBindGroup(0, bBg);
    bPass.dispatchWorkgroups(8, 8, 8);
    bPass.end();
  }
  s.glApplyUboData[0] = 32;
  s.glApplyUboData[1] = snapshot.gradeLutIntensity;
  s.glApplyUboData[2] = hdrMode;
  s.glApplyUboData[3] = hdrScale;
  device.queue.writeBuffer(
    s.glApplyUBO!,
    0,
    s.glApplyUboData as Float32Array<ArrayBuffer>,
  );

  const target = directDestView
    ? { view: directDestView, releasePrev: directDestView !== currentView }
    : acquireOutputTarget(host, currentView, sourceView);
  if (target.view === currentView) {
    return currentView;
  }
  const aBg = resolveTwoSlotBindGroup(
    s.glApplyBGCache,
    [currentView, s.glLutView, host._sampler, s.glApplyUBO],
    () =>
      device.createBindGroup({
        layout: s.glApplyBGL!,
        entries: [
          { binding: 0, resource: currentView },
          { binding: 1, resource: s.glLutView! },
          { binding: 2, resource: host._sampler! },
          { binding: 3, resource: { buffer: s.glApplyUBO! } },
        ],
      }),
  );
  const pass = encoder.beginRenderPass({
    label: "GradeLut Apply Pass",
    colorAttachments: [
      {
        view: target.view,
        loadOp: "clear",
        clearValue: { r: 0, g: 0, b: 0, a: 1 },
        storeOp: "store",
      },
    ],
  });
  pass.setPipeline(s.glApplyPipeline!);
  pass.setBindGroup(0, aBg);
  pass.draw(3);
  pass.end();
  if (target.releasePrev) {
    host._frameGraph?.releaseView(currentView);
  }
  return target.view;
}

function runLensRainPass(
  host: RealismChainHost,
  s: RealismChainState,
  encoder: GPUCommandEncoder,
  currentView: GPUTextureView,
  sourceView: GPUTextureView,
): GPUTextureView {
  const { device, format, snapshot } = s;
  if (!snapshot.lensRainEnabled || snapshot.lensRainIntensity <= 1.0e-5) {
    return currentView;
  }
  ensureLensRainResources(s);
  if (!s.lrPipeline) {
    const mod = device.createShaderModule({
      label: "LensRain WGSL",
      code: LensRainWGSL,
    });
    s.lrPipeline = device.createRenderPipeline({
      label: "LensRain Pipeline",
      layout: device.createPipelineLayout({ bindGroupLayouts: [s.lrBGL!] }),
      vertex: { module: mod, entryPoint: "vertexMain" },
      fragment: {
        module: mod,
        entryPoint: "fragmentMain",
        targets: [{ format }],
      },
      primitive: { topology: "triangle-list" },
    });
  }
  const w = Math.max(1, host._width || 1);
  const h = Math.max(1, host._height || 1);
  s.lrUboData[0] = (performance.now() - s.startTimeMs) * 0.001;
  s.lrUboData[1] = snapshot.lensRainIntensity;
  s.lrUboData[2] = w / h;
  s.lrUboData[3] = snapshot.lensRainDefocus;
  s.lrUboData[4] = 0.0;
  s.lrUboData[5] = 1.0;
  s.lrUboData[6] = 0.15;
  s.lrUboData[7] = 12.0;
  device.queue.writeBuffer(
    s.lrUBO!,
    0,
    s.lrUboData as Float32Array<ArrayBuffer>,
  );

  const target = acquireOutputTarget(host, currentView, sourceView);
  if (target.view === currentView) {
    return currentView;
  }
  const bg = resolveTwoSlotBindGroup(
    s.lrBGCache,
    [currentView, host._sampler, s.lrUBO],
    () =>
      device.createBindGroup({
        layout: s.lrBGL!,
        entries: [
          { binding: 0, resource: currentView },
          { binding: 1, resource: host._sampler! },
          { binding: 2, resource: { buffer: s.lrUBO! } },
        ],
      }),
  );
  const pass = encoder.beginRenderPass({
    label: "LensRain Pass",
    colorAttachments: [
      {
        view: target.view,
        loadOp: "clear",
        clearValue: { r: 0, g: 0, b: 0, a: 1 },
        storeOp: "store",
      },
    ],
  });
  pass.setPipeline(s.lrPipeline);
  pass.setBindGroup(0, bg);
  pass.draw(3);
  pass.end();
  if (target.releasePrev) {
    host._frameGraph?.releaseView(currentView);
  }
  return target.view;
}

export function executeRealismLinearStages(
  host: RealismChainHost,
  encoder: GPUCommandEncoder,
  currentView: GPUTextureView,
  depthView: GPUTextureView | null,
  sourceView: GPUTextureView,
): GPUTextureView {
  const s = getRealismStateForHost(host);
  if (!s || !s.active || !host._sampler) {
    return currentView;
  }
  let v = currentView;
  if (
    s.snapshot.surfaceTracksEnabled &&
    s.snapshot.surfaceTrackStrength > 1.0e-5 &&
    depthView
  ) {
    const target = acquireOutputTarget(host, v, sourceView);
    if (target.view !== v) {
      const ok = executeSurfaceTrackComposite({
        device: s.device,
        encoder,
        currentView: v,
        targetView: target.view,
        depthView,
        sampler: host._sampler,
        format: s.format,
        inverseProjection: s.inverseProjection,
        inverseViewRotation: s.inverseViewRotation,
        cameraPosWC: s.cameraPosWC,
        sunDirWC: s.sunDirWC,
        depthMode: s.depthMode,
        nearPlane: s.nearPlane,
        farPlane: s.farPlane,
        strength: s.snapshot.surfaceTrackStrength,
        stamps: s.surfaceTrackStamps ?? undefined,
      });
      if (ok && target.releasePrev) {
        host._frameGraph?.releaseView(v);
      }
      if (ok) {
        v = target.view;
      }
    }
  }
  v = runSkyGlowPass(host, s, encoder, v, sourceView);
  v = runAiryRainbowPass(host, s, encoder, v, depthView, sourceView);
  v = runLocalTonePass(host, s, encoder, v, sourceView);
  return v;
}

export function executeRealismDisplayStages(
  host: RealismChainHost,
  encoder: GPUCommandEncoder,
  currentView: GPUTextureView,
  sourceView: GPUTextureView,
  directDestView?: GPUTextureView,
): GPUTextureView {
  const s = getRealismStateForHost(host);
  if (!s || !s.active || !host._sampler) {
    return currentView;
  }
  const lrActive =
    s.snapshot.lensRainEnabled && s.snapshot.lensRainIntensity > 1.0e-5;
  let v = runGradeLutPass(
    host,
    s,
    encoder,
    currentView,
    sourceView,
    !lrActive ? directDestView : undefined,
  );
  v = runLensRainPass(host, s, encoder, v, sourceView);
  return v;
}

export function destroyRealismStages(hostOrOwner: object): void {
  destroyRealismStagesForOwner(hostOrOwner);
}
