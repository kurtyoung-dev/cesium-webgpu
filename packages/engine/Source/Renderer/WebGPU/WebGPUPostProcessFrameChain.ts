/// <reference types="@webgpu/types" />
/**
 * The frame chain of `WebGPUPostProcessPipeline.execute`: the pre-tonemap
 * linear chain, in the order the pipeline's module header documents, and the
 * display tail from tonemap to the final blit.
 *
 * @module WebGPUPostProcessFrameChain
 */

import type {
  BloomEffect,
  AmbientOcclusionEffect,
  DepthOfFieldEffect,
} from "./WebGPUPostProcessEffects.js";
import type { WebGPUTAAEffect } from "./WebGPUTAAEffect.js";
import type { WebGPUMotionBlurEffect } from "./WebGPUMotionBlurEffect.js";
import type { WebGPUUserPostProcessStage } from "./WebGPUUserPostProcessStage.js";
import type { WebGPULibraryPostProcessStage } from "./WebGPULibraryPostProcessStage.js";
import type { GodRayEffect } from "./WebGPUGodRayEffect.js";
import type { SunHaloEffect } from "./WebGPUSunHaloEffect.js";
import type { SunBloomEffect } from "./WebGPUSunBloomEffect.js";
import type { HeatShimmerEffect } from "./WebGPUHeatShimmerEffect.js";
import type { ColdOpticsEffect } from "./WebGPUColdOpticsEffect.js";
import type { AerialPerspectiveEffect } from "./WebGPUAerialPerspectiveEffect.js";
import type { WebGPUAutoExposure } from "./WebGPUAutoExposure.js";
import type { WebGPUPassTimestampProvider } from "./WebGPUPerformanceManager.js";
import type { CompiledStage } from "./WebGPUPostProcessSinglePassStages.js";
import { dispatchAutoExposureToTonemap } from "./WebGPUPostProcessTonemapStage.js";
import { executeRealismLinearStages } from "./WebGPUPostProcessRealismChain.js";
import {
  executeGuardedFusedDisplayTail,
  executeUnfusedDisplayTail,
} from "./WebGPUPostProcessFrameFusion.js";
import type {
  CompiledFrameGraphPlan,
  FrameGraphNode,
  FrameGraphResourceDescriptor,
  TransientTextureDesc,
  WebGPUPostProcessFrameGraph,
} from "./WebGPUPostProcessFrameGraph.js";

interface ActiveChainPlanState {
  readonly plan: CompiledFrameGraphPlan;
  readonly liveIds: ReadonlySet<string>;
  readonly sourceView: GPUTextureView;
}

const activeFramePlanByGraph = new WeakMap<
  WebGPUPostProcessFrameGraph,
  ActiveChainPlanState
>();

/**
 * The pipeline state the frame chain reads, including what the auto-exposure
 * dispatch it calls reads.
 * `WebGPUPostProcessPipeline` satisfies it and passes itself.
 */
export interface FrameChainHost {
  _aerialPerspectiveEffect: AerialPerspectiveEffect | null;
  _aoEffect: AmbientOcclusionEffect | null;
  _autoExposure: WebGPUAutoExposure | null;
  _bloomEffect: BloomEffect | null;
  _canvasFormat?: GPUTextureFormat;
  _coldOpticsEffect: ColdOpticsEffect | null;
  _colorGradingStage: CompiledStage | null;
  _customStages: CompiledStage[];
  _device: GPUDevice | null;
  _dofEffect: DepthOfFieldEffect | null;
  _executeCopyStage(
    encoder: GPUCommandEncoder,
    sourceView: GPUTextureView,
    targetView: GPUTextureView,
  ): void;
  _executeSinglePassStage(
    encoder: GPUCommandEncoder,
    stage: CompiledStage,
    sourceView: GPUTextureView,
    targetView: GPUTextureView,
  ): void;
  _frameGraph?: WebGPUPostProcessFrameGraph;
  _fuseDisplayTail?: boolean;
  _fxaaStage: CompiledStage | null;
  _godRayEffect: GodRayEffect | null;
  _heatShimmerEffect: HeatShimmerEffect | null;
  _height?: number;
  _identityColorMode?: number;
  _intermediateFormat?: GPUTextureFormat;
  _lastSceneColorTexture: GPUTexture | null;
  _libraryStages: WebGPULibraryPostProcessStage[];
  _manualExposure: number;
  _motionBlurEffect: WebGPUMotionBlurEffect | null;
  _pingTexture: GPUTexture | null;
  _pingView: GPUTextureView | null;
  _pongTexture: GPUTexture | null;
  _pongView: GPUTextureView | null;
  _sampler: GPUSampler | null;
  _sunBloomEffect: SunBloomEffect | null;
  _sunHaloEffect: SunHaloEffect | null;
  _taaEffect: WebGPUTAAEffect | null;
  readonly _timestampProvider: WebGPUPassTimestampProvider | null;
  _tonemapStage: CompiledStage | null;
  _userStages: WebGPUUserPostProcessStage[];
  _width?: number;
  _writeTonemappingExposure(exposure: number): void;
}

function resolveChainDimensions(host: FrameChainHost): {
  w: number;
  h: number;
  fmt: GPUTextureFormat;
  canvasFmt: GPUTextureFormat;
} {
  const w = Math.max(1, host._width || 1);
  const h = Math.max(1, host._height || 1);
  const fmt = host._intermediateFormat || host._canvasFormat || "bgra8unorm";
  const canvasFmt = host._canvasFormat || fmt;
  return { w, h, fmt, canvasFmt };
}

function compileFullFramePlan(
  host: FrameChainHost,
  fg: WebGPUPostProcessFrameGraph,
  hasDepth: boolean,
  hasMotion: boolean,
  hasNormal: boolean,
): CompiledFrameGraphPlan {
  const { w, h, fmt, canvasFmt } = resolveChainDimensions(host);
  const apReady = Boolean(host._aerialPerspectiveEffect?.enabled && hasDepth);
  const sunBloomReady = Boolean(
    host._sunBloomEffect?.enabled && !host._sunBloomEffect.inert,
  );
  const sunHaloReady = Boolean(
    host._sunHaloEffect?.enabled && !host._sunHaloEffect.inert,
  );
  const aoReady = Boolean(host._aoEffect?.enabled && hasDepth);
  const bloomReady = Boolean(host._bloomEffect?.enabled);
  const godRayReady = Boolean(host._godRayEffect?.enabled && hasDepth);
  const dofReady = Boolean(host._dofEffect?.enabled && hasDepth);
  const aeReady = Boolean(host._autoExposure?.enabled && host._device);
  const shimmerReady = Boolean(
    host._heatShimmerEffect?.enabled &&
    (host._heatShimmerEffect.intensity ?? 1) > 0.001,
  );
  const coldReady = Boolean(
    host._coldOpticsEffect?.enabled &&
    (host._coldOpticsEffect.intensity ?? 1) > 0.001,
  );
  const taaReady = Boolean(host._taaEffect?.enabled);
  const mbReady = Boolean(
    host._motionBlurEffect?.enabled &&
    hasDepth &&
    (host._motionBlurEffect.intensity ?? 1) > 0,
  );
  const tonemapReady = Boolean(host._tonemapStage?.enabled);
  const cgReady = Boolean(host._colorGradingStage?.enabled);
  const fxaaReady = Boolean(host._fxaaStage?.enabled);
  const flagsMask =
    (hasDepth ? 1 : 0) |
    (hasMotion ? 2 : 0) |
    (hasNormal ? 4 : 0) |
    (apReady ? 8 : 0) |
    (sunBloomReady ? 16 : 0) |
    (sunHaloReady ? 32 : 0) |
    (aoReady ? 64 : 0) |
    (bloomReady ? 128 : 0) |
    (godRayReady ? 256 : 0) |
    (dofReady ? 512 : 0) |
    (aeReady ? 1024 : 0) |
    (shimmerReady ? 2048 : 0) |
    (coldReady ? 4096 : 0) |
    (taaReady ? 8192 : 0) |
    (mbReady ? 16384 : 0) |
    (tonemapReady ? 32768 : 0) |
    (cgReady ? 65536 : 0) |
    (fxaaReady ? 131072 : 0);

  let signature: string;
  const sigHost = host as unknown as Record<string, unknown>;
  const noExtraStages =
    host._userStages.length === 0 &&
    host._libraryStages.length === 0 &&
    host._customStages.length === 0 &&
    fg.auxiliaryNodes.length === 0;
  const colorMode = host._identityColorMode ?? 0;
  if (
    noExtraStages &&
    sigHost._ppSigW === w &&
    sigHost._ppSigH === h &&
    sigHost._ppSigFmt === fmt &&
    sigHost._ppSigCanvasFmt === canvasFmt &&
    sigHost._ppSigColorMode === colorMode &&
    sigHost._ppSigMask === flagsMask &&
    sigHost._ppSigCached !== undefined
  ) {
    signature = sigHost._ppSigCached as string;
  } else {
    let userMask = "";
    for (let i = 0; i < host._userStages.length; i++) {
      userMask += host._userStages[i].enabled ? "1" : "0";
    }
    let libMask = "";
    for (let i = 0; i < host._libraryStages.length; i++) {
      libMask += host._libraryStages[i].enabled ? "1" : "0";
    }
    let customMask = "";
    for (let i = 0; i < host._customStages.length; i++) {
      customMask += host._customStages[i].enabled ? "1" : "0";
    }
    let auxSig = "";
    for (let i = 0; i < fg.auxiliaryNodes.length; i++) {
      const n = fg.auxiliaryNodes[i];
      if (i > 0) {
        auxSig += ";";
      }
      auxSig += `${n.id}:${n.reads.join(",")}:${n.writes.join(",")}:${n.nonCullable ? 1 : 0}`;
    }
    signature = `${w}x${h}|${fmt}|${canvasFmt}|${colorMode}|${flagsMask}|${userMask}|${libMask}|${customMask}|${auxSig}`;
    if (noExtraStages) {
      sigHost._ppSigW = w;
      sigHost._ppSigH = h;
      sigHost._ppSigFmt = fmt;
      sigHost._ppSigCanvasFmt = canvasFmt;
      sigHost._ppSigColorMode = colorMode;
      sigHost._ppSigMask = flagsMask;
      sigHost._ppSigCached = signature;
    }
  }

  return fg.getOrCompilePlan(signature, () => {
    const usage = (
      typeof GPUTextureUsage !== "undefined"
        ? GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING
        : 20
    ) as GPUTextureUsageFlags;
    const fullDesc: TransientTextureDesc = {
      width: w,
      height: h,
      format: fmt,
      usage,
      sampleCount: 1,
    };
    const halfDesc: TransientTextureDesc = {
      width: Math.max(1, Math.floor(w / 2)),
      height: Math.max(1, Math.floor(h / 2)),
      format: fmt,
      usage,
      sampleCount: 1,
    };
    const resources = new Map<string, FrameGraphResourceDescriptor>();
    const addImported = (id: string) =>
      resources.set(id, {
        id,
        imported: true,
        virtualOnly: false,
        historyPersistent: false,
        transientDesc: null,
      });
    const addTransient = (id: string, desc: TransientTextureDesc) =>
      resources.set(id, {
        id,
        imported: false,
        virtualOnly: false,
        historyPersistent: false,
        transientDesc: desc,
      });

    addImported("scene_color");
    addImported("canvas_present");
    if (hasDepth) {
      addImported("scene_depth");
    }
    if (hasMotion) {
      addImported("motion_vectors");
    }
    if (hasNormal) {
      addImported("gbuffer_normal");
    }
    resources.set("tonemap_exposure_ubo", {
      id: "tonemap_exposure_ubo",
      imported: false,
      virtualOnly: true,
      historyPersistent: false,
      transientDesc: null,
    });

    const nodes: FrameGraphNode[] = [];
    let colorRes = "scene_color";
    const pushFullStage = (
      id: string,
      extraReads: string[],
      outId: string,
      persistent = false,
      extraHalfId?: string,
    ) => {
      const writes: string[] = [];
      if (extraHalfId) {
        addTransient(extraHalfId, halfDesc);
        writes.push(extraHalfId);
      }
      if (persistent) {
        resources.set(outId, {
          id: outId,
          imported: false,
          virtualOnly: false,
          historyPersistent: true,
          transientDesc: null,
        });
      } else {
        addTransient(outId, fullDesc);
      }
      writes.push(outId);
      nodes.push({ id, reads: [colorRes, ...extraReads], writes });
      colorRes = outId;
    };

    if (apReady) {
      pushFullStage("AerialPerspective", ["scene_depth"], "ap_color");
    }
    if (sunBloomReady) {
      pushFullStage("SunBloom", [], "sun_bloom_color");
    }
    if (sunHaloReady) {
      pushFullStage("SunHalo", [], "sun_halo_color");
    }
    if (aoReady) {
      pushFullStage(
        "AmbientOcclusion",
        hasNormal ? ["scene_depth", "gbuffer_normal"] : ["scene_depth"],
        "ao_color",
      );
    }
    if (bloomReady) {
      pushFullStage("Bloom", [], "bloom_color", false, "bloom_half_scratch");
    }
    if (godRayReady) {
      pushFullStage(
        "GodRay",
        ["scene_depth"],
        "godray_color",
        false,
        "godray_half_scratch",
      );
    }
    if (dofReady) {
      pushFullStage("DepthOfField", ["scene_depth"], "dof_color");
    }
    if (aeReady) {
      nodes.push({
        id: "AutoExposure",
        reads: [colorRes],
        writes: ["tonemap_exposure_ubo"],
      });
    }
    if (shimmerReady) {
      pushFullStage(
        "HeatShimmer",
        hasDepth ? ["scene_depth"] : [],
        "shimmer_color",
      );
    }
    if (coldReady) {
      pushFullStage(
        "ColdOptics",
        hasDepth ? ["scene_depth"] : [],
        "cold_optics_color",
      );
    }
    if (taaReady) {
      const taaExtra: string[] = [];
      if (hasDepth) {
        taaExtra.push("scene_depth");
      }
      if (hasMotion) {
        taaExtra.push("motion_vectors");
      }
      if (hasNormal) {
        taaExtra.push("gbuffer_normal");
      }
      pushFullStage("TAA", taaExtra, "taa_history_color", true);
    }
    if (mbReady) {
      pushFullStage(
        "MotionBlur",
        hasMotion ? ["scene_depth", "motion_vectors"] : ["scene_depth"],
        "motion_blur_color",
      );
    }
    if (tonemapReady) {
      pushFullStage(
        "Tonemap",
        aeReady ? ["tonemap_exposure_ubo"] : [],
        "tonemap_color",
      );
    }
    for (let i = 0; i < host._userStages.length; i++) {
      if (host._userStages[i].enabled) {
        pushFullStage(
          `UserStage:${i}`,
          hasDepth ? ["scene_depth"] : [],
          `user_stage_${i}_color`,
          true,
        );
      }
    }
    for (let i = 0; i < host._libraryStages.length; i++) {
      if (host._libraryStages[i].enabled) {
        pushFullStage(
          `LibraryStage:${i}`,
          hasDepth ? ["scene_depth"] : [],
          `library_stage_${i}_color`,
          true,
        );
      }
    }
    if (cgReady) {
      pushFullStage("ColorGrading", [], "color_grading_color");
    }
    for (let i = 0; i < host._customStages.length; i++) {
      if (host._customStages[i].enabled) {
        pushFullStage(`CustomStage:${i}`, [], `custom_stage_${i}_color`);
      }
    }
    if (fxaaReady) {
      pushFullStage("FXAA", [], "fxaa_color");
    }

    nodes.push({
      id: "PostProcess-IdentityBlit",
      reads: [colorRes],
      writes: ["canvas_present"],
      nonCullable: true,
    });
    return { nodes, resources };
  });
}

function acquireStageSlots(
  fg: WebGPUPostProcessFrameGraph | undefined,
  device: GPUDevice | null,
  w: number,
  h: number,
  fmt: GPUTextureFormat,
  currentView: GPUTextureView,
  sourceView: GPUTextureView,
  useSharedFull: boolean,
  useSharedHalf: boolean,
): {
  outView: GPUTextureView | undefined;
  halfView: GPUTextureView | undefined;
} {
  if (!fg || !device || (!useSharedFull && !useSharedHalf)) {
    return { outView: undefined, halfView: undefined };
  }
  const fullSlot = useSharedFull
    ? fg.acquireFullResTarget(device, w, h, fmt, [currentView, sourceView])
    : null;
  const halfSlot = useSharedHalf
    ? fg.acquireHalfResTarget(device, w, h, fmt, [currentView, sourceView])
    : null;
  return { outView: fullSlot?.view, halfView: halfSlot?.view };
}

function commitStageSlots(
  fg: WebGPUPostProcessFrameGraph | undefined,
  slots: {
    outView: GPUTextureView | undefined;
    halfView: GPUTextureView | undefined;
  },
  currentView: GPUTextureView,
  nextView: GPUTextureView,
): GPUTextureView {
  if (!fg) {
    return nextView;
  }
  if (slots.halfView) {
    fg.releaseView(slots.halfView);
  }
  if (nextView === currentView) {
    if (slots.outView) {
      fg.releaseView(slots.outView);
    }
  } else {
    fg.releaseView(currentView);
  }
  return nextView;
}

function invokeWithPooledTargets(
  fg: WebGPUPostProcessFrameGraph | undefined,
  device: GPUDevice | null,
  w: number,
  h: number,
  fmt: GPUTextureFormat,
  currentView: GPUTextureView,
  sourceView: GPUTextureView,
  useSharedFull: boolean,
  useSharedHalf: boolean,
  run: (
    outputTargetView?: GPUTextureView | null,
    halfResScratchView?: GPUTextureView | null,
  ) => GPUTextureView,
): GPUTextureView {
  const slots = acquireStageSlots(
    fg,
    device,
    w,
    h,
    fmt,
    currentView,
    sourceView,
    useSharedFull,
    useSharedHalf,
  );
  let nextView: GPUTextureView;
  try {
    nextView = run(slots.outView, slots.halfView);
  } catch (err) {
    if (fg) {
      if (slots.halfView) {
        fg.releaseView(slots.halfView);
      }
      if (slots.outView) {
        fg.releaseView(slots.outView);
      }
    }
    throw err;
  }
  return commitStageSlots(fg, slots, currentView, nextView);
}

/**
 * The pre-tonemap chain of `WebGPUPostProcessPipeline.execute`: aerial
 * perspective through motion blur, in the frame's order, with the
 * auto-exposure dispatch at its place. Returns the view the chain ends on.
 */
export function executeLinearChain(
  host: FrameChainHost,
  encoder: GPUCommandEncoder,
  sourceView: GPUTextureView,
  depth: GPUTextureView | null,
  motionView: GPUTextureView | null | undefined,
  gBufferNormalView: GPUTextureView | null | undefined,
): GPUTextureView {
  let currentView = sourceView;
  const fg = host._frameGraph;
  const device = host._device;
  const { w, h, fmt } = resolveChainDimensions(host);
  let liveIds: ReadonlySet<string> | null = null;
  if (fg && device) {
    const plan = compileFullFramePlan(
      host,
      fg,
      depth !== null,
      Boolean(motionView),
      Boolean(gBufferNormalView),
    );
    const set = new Set<string>();
    for (let i = 0; i < plan.liveNodes.length; i++) {
      set.add(plan.liveNodes[i].id);
    }
    liveIds = set;
    activeFramePlanByGraph.set(fg, { plan, liveIds: set, sourceView });
  }

  // 0. Aerial Perspective — unified per-pixel atmosphere over the whole
  // scene. Runs first so the distance haze and inscatter participate in AO,
  // bloom and tonemap downstream, matching how WebGL applies the ground
  // atmosphere inside the globe fragment shader before post-process. Needs
  // depth to recover per-pixel distance, and passes through unmodified when
  // depth is null.
  if (
    host._aerialPerspectiveEffect?.enabled &&
    depth &&
    (!liveIds || liveIds.has("AerialPerspective"))
  ) {
    const ap = host._aerialPerspectiveEffect;
    currentView = invokeWithPooledTargets(
      fg,
      device,
      w,
      h,
      fmt,
      currentView,
      sourceView,
      Boolean(ap.useSharedOutputTarget),
      false,
      (outView) =>
        host._aerialPerspectiveEffect!.execute(
          encoder,
          currentView,
          depth,
          host._sampler!,
          outView,
        ),
    );
  }

  // 0.4 SunBloom — the bright-pass glow around the Sun. Runs BEFORE the
  // halo, mirroring the WebGL chain, where the halo is the last stage of
  // `SunPostProcess` precisely so it is never fed back into the bright pass.
  // The two terms are then separable: the glow is the display's response to
  // the scene's supra-white luminance, the halo is scattering inside the
  // observer's optics, and neither reads the other's output. The effect
  // self-skips (returns `sourceView` untouched) while the Sun's projected
  // geometry is unusable.
  if (host._sunBloomEffect?.enabled) {
    if (!liveIds || liveIds.has("SunBloom")) {
      const slots = acquireStageSlots(
        fg,
        device,
        w,
        h,
        fmt,
        currentView,
        sourceView,
        Boolean(host._sunBloomEffect.useSharedOutputTarget),
        false,
      );
      const nextView = host._sunBloomEffect.execute(
        encoder,
        currentView,
        depth,
        host._sampler!,
        host._timestampProvider ?? undefined,
        slots.outView,
      );
      currentView = commitStageSlots(fg, slots, currentView, nextView);
    }
  }

  // 0.5 SunHalo — screen-space solar veiling glare.
  // Runs BEFORE AO/bloom/tonemap, mirroring WebGL, where `SunPostProcess`
  // executes during environment rendering and copies into the scene
  // framebuffer, so everything downstream sees the halo. Needs no depth:
  // veiling glare is scattering inside the observer's optics and is
  // deliberately not occluded by scene geometry. The effect self-skips
  // (returns `sourceView` untouched) when its amplitude is exactly 0, so
  // an eclipsed or disabled halo costs one branch, not a pass.
  if (host._sunHaloEffect?.enabled && (!liveIds || liveIds.has("SunHalo"))) {
    const slots = acquireStageSlots(
      fg,
      device,
      w,
      h,
      fmt,
      currentView,
      sourceView,
      Boolean(host._sunHaloEffect.useSharedOutputTarget),
      false,
    );
    const nextView = host._sunHaloEffect.execute(
      encoder,
      currentView,
      depth,
      host._sampler!,
      slots.outView,
    );
    currentView = commitStageSlots(fg, slots, currentView, nextView);
  }

  // 1. Ambient Occlusion. Needs depth, and optionally reads the G-buffer
  // normal.
  if (
    host._aoEffect?.enabled &&
    depth &&
    (!liveIds || liveIds.has("AmbientOcclusion"))
  ) {
    const ao = host._aoEffect;
    currentView = invokeWithPooledTargets(
      fg,
      device,
      w,
      h,
      fmt,
      currentView,
      sourceView,
      Boolean(ao.useSharedOutputTarget),
      false,
      (outView) =>
        host._aoEffect!.execute(
          encoder,
          currentView,
          depth,
          host._sampler!,
          gBufferNormalView ?? null,
          host._timestampProvider ?? undefined,
          outView,
        ),
    );
  }

  // 2. Bloom
  if (host._bloomEffect?.enabled && (!liveIds || liveIds.has("Bloom"))) {
    const slots = acquireStageSlots(
      fg,
      device,
      w,
      h,
      fmt,
      currentView,
      sourceView,
      Boolean(host._bloomEffect.useSharedOutputTarget),
      Boolean(host._bloomEffect.useSharedHalfResScratch),
    );
    const nextView = host._bloomEffect.execute(
      encoder,
      currentView,
      depth,
      host._sampler!,
      host._timestampProvider ?? undefined,
      slots.outView,
      slots.halfView,
    );
    currentView = commitStageSlots(fg, slots, currentView, nextView);
  }

  // 2.5 GodRays, AFTER Bloom — so the shaft does NOT participate in the
  // bloom. (This comment used to claim the opposite of the order it sits in.)
  // The pass is still before Tonemapping, so the buffer it adds into is
  // pre-tonemap scene colour, which is the space `GodRayConfig.sunRadiance`
  // is expressed in. Whether the shaft SHOULD bloom, and which colour space
  // the emitter belongs in, is a reviewed ordering contract that has not been
  // written yet, and it is tracked in the ledger. Do not reorder here.
  // Needs depth to gate the chord march on sky versus geometry.
  if (host._godRayEffect?.enabled && depth) {
    if (!liveIds || liveIds.has("GodRay")) {
      const gr = host._godRayEffect;
      currentView = invokeWithPooledTargets(
        fg,
        device,
        w,
        h,
        fmt,
        currentView,
        sourceView,
        Boolean(gr.useSharedOutputTarget),
        Boolean(gr.useSharedHalfResScratch),
        (outView, halfView) =>
          host._godRayEffect!.execute(
            encoder,
            currentView,
            depth,
            host._sampler!,
            outView,
            halfView,
          ),
      );
    }
  }

  // 3. Depth of Field (needs depth)
  if (
    host._dofEffect?.enabled &&
    depth &&
    (!liveIds || liveIds.has("DepthOfField"))
  ) {
    const dof = host._dofEffect;
    currentView = invokeWithPooledTargets(
      fg,
      device,
      w,
      h,
      fmt,
      currentView,
      sourceView,
      Boolean(dof.useSharedOutputTarget),
      false,
      (outView) =>
        host._dofEffect!.execute(
          encoder,
          currentView,
          depth,
          host._sampler!,
          host._timestampProvider ?? undefined,
          outView,
        ),
    );
  }

  if (!liveIds || liveIds.has("AutoExposure")) {
    dispatchAutoExposureToTonemap(host, encoder, currentView, sourceView);
  }

  // 3.7 HeatShimmer, an animated screen-space UV warp. Placed after aerial
  // perspective, AO, bloom, godray and DoF but before TAA and tonemap, so
  // the warp lives in the HDR scene colour and participates in temporal AA
  // and the tone curve. A warp applied post-tonemap would shimmer the SDR
  // signal and miss TAA accumulation entirely. Depth is passed through but
  // tolerated as null: the warp is depth-independent unless the depth fade
  // is configured.
  if (
    host._heatShimmerEffect?.enabled &&
    (!liveIds || liveIds.has("HeatShimmer"))
  ) {
    const hs = host._heatShimmerEffect;
    currentView = invokeWithPooledTargets(
      fg,
      device,
      w,
      h,
      fmt,
      currentView,
      sourceView,
      Boolean(hs.useSharedOutputTarget),
      false,
      (outView) =>
        host._heatShimmerEffect!.execute(
          encoder,
          currentView,
          depth,
          host._sampler!,
          outView,
        ),
    );
  }

  // 3.8 ColdOptics, the 22-degree ice-crystal halo and sun-dog sky overlay.
  // Placed alongside the other sky and atmosphere overlays, after aerial
  // perspective and heat shimmer but before TAA and tonemap, so the additive
  // halo lives in the HDR scene colour and participates in temporal AA and
  // the tone curve. Reads depth to draw only on sky pixels, letting geometry
  // pass through, and tolerates a null depth view.
  if (
    host._coldOpticsEffect?.enabled &&
    (!liveIds || liveIds.has("ColdOptics"))
  ) {
    const co = host._coldOpticsEffect;
    currentView = invokeWithPooledTargets(
      fg,
      device,
      w,
      h,
      fmt,
      currentView,
      sourceView,
      Boolean(co.useSharedOutputTarget),
      false,
      (outView) =>
        host._coldOpticsEffect!.execute(
          encoder,
          currentView,
          depth,
          host._sampler!,
          outView,
        ),
    );
  }

  // TAA executes here, before the tonemap at step 4, so it always operates
  // on the pre-tonemap linear `currentView`. TAA's internal reversible Karis
  // tonemap weighting requires linear input; the module docstring carries
  // the full argument.
  if (host._taaEffect?.enabled && (!liveIds || liveIds.has("TAA"))) {
    // The per-pixel motion-vector view is passed through. When the scene
    // renderer has not run a velocity pass, because model velocity output is
    // disabled, `motionView` is null and the TAA effect binds its 1×1 zero
    // placeholder, so the fragment stage falls through to depth reprojection
    // for that frame.
    //
    // `gBufferNormalView` lets TAA's disocclusion test reject on normal
    // divergence at silhouette pixels. It is null until the G-buffer
    // framebuffer is allocated, and the TAA shader's sentinel check handles
    // the placeholder transparently.
    const nextView = host._taaEffect.execute(
      encoder,
      currentView,
      depth,
      host._sampler!,
      motionView ?? null,
      gBufferNormalView ?? null,
    );
    if (fg && nextView !== currentView) {
      fg.releaseView(currentView);
    }
    currentView = nextView;
  }

  // 3.9 Velocity-buffer motion blur. Runs after TAA so it smears the
  // temporally-resolved colour, and before tonemap so the depth texture's
  // projection stays consistent with the effect's unproject. Needs depth;
  // when depth is null or the effect is inert, with `intensity <= 0`, it
  // passes `currentView` through unchanged and records no pass. Reuses the
  // same `motionView` MRT velocity that TAA consumes.
  if (
    host._motionBlurEffect?.enabled &&
    depth &&
    (!liveIds || liveIds.has("MotionBlur"))
  ) {
    const mb = host._motionBlurEffect;
    currentView = invokeWithPooledTargets(
      fg,
      device,
      w,
      h,
      fmt,
      currentView,
      sourceView,
      Boolean(mb.useSharedOutputTarget),
      false,
      (outView) =>
        host._motionBlurEffect!.execute(
          encoder,
          currentView,
          depth,
          host._sampler!,
          motionView ?? null,
          outView,
        ),
    );
  }

  return executeRealismLinearStages(
    host,
    encoder,
    currentView,
    depth,
    sourceView,
  );
}

export const LINEAR_HDR_PRE_TONEMAP_ANCHOR = "linear_hdr_pre_tonemap";

/**
 * Registers a linear-HDR optical pass into `fg` prior to tonemapping so
 * atmospheric/volumetric optical passes execute in linear HDR inside one
 * frame graph.
 */
export function registerLinearHdrOpticalPass(
  fg: WebGPUPostProcessFrameGraph,
  id: string,
  reads: readonly string[],
  nonCullable = false,
): void {
  fg.registerAuxiliaryNode({
    id,
    reads,
    writes: [LINEAR_HDR_PRE_TONEMAP_ANCHOR],
    nonCullable,
  });
}

/**
 * The tail of `WebGPUPostProcessPipeline.execute`: tonemap, the user and
 * library stages, ColorGrading, custom stages and FXAA, then the final
 * blit to `destView`.
 */
export function executeDisplayTail(
  host: FrameChainHost,
  encoder: GPUCommandEncoder,
  currentView: GPUTextureView,
  destView: GPUTextureView,
  depth: GPUTextureView | null,
): void {
  const fg = host._frameGraph;
  const activeState = fg ? activeFramePlanByGraph.get(fg) : undefined;
  if (fg) {
    activeFramePlanByGraph.delete(fg);
  }
  const liveIds = activeState?.liveIds ?? null;
  const sourceView = activeState?.sourceView ?? currentView;
  const { w, h, fmt, canvasFmt } = resolveChainDimensions(host);

  // The terminal stage writes straight to the canvas, skipping the final
  // blit, only when the context asked for display-tail fusion.
  if (
    host._fuseDisplayTail === true &&
    executeGuardedFusedDisplayTail(
      host,
      encoder,
      currentView,
      destView,
      sourceView,
      liveIds,
      activeState?.plan,
      w,
      h,
      fmt,
      canvasFmt,
    )
  ) {
    return;
  }

  executeUnfusedDisplayTail(
    host,
    encoder,
    currentView,
    destView,
    depth,
    sourceView,
    liveIds,
    activeState,
    w,
    h,
    fmt,
    canvasFmt,
  );
}
