/// <reference types="@webgpu/types" />

/**
 * Ordered composition state for the WebGPU environmental-effects chain.
 *
 * The post-process snapshot is side A of a two-texture graph. A single lazy
 * canvas-format texture is side B. Full-screen effects always sample the
 * current side and render to the other side, so WebGPU never sees a texture as
 * both a sampled resource and a render attachment in the same pass. Weather
 * geometry does not sample scene color and may therefore draw in-place. The
 * final accumulated side is blitted to the canvas once at the tail.
 *
 * The state object and GPU resources are retained per context. Settled frames
 * allocate neither a cursor nor a final-blit bind group. Two bind groups cover
 * the only possible source identities (snapshot and ping), including parity
 * changes when an effect is toggled.
 *
 * @private
 */

import {
  makeBindGroupLayout,
  texture,
  Stage,
} from "./WebGPUBindGroupLayoutHelpers.js";
import {
  createIdentityBlitPipeline,
  IdentityBlitColorMode,
} from "./WebGPUPostProcessFormatPipelines.js";

const FINAL_BLIT_WGSL = /* wgsl */ `
struct VertexOutput {
  @builtin(position) position : vec4f,
};

@vertex
fn vertexMain(@builtin(vertex_index) vertexIndex : u32) -> VertexOutput {
  var positions = array<vec2f, 3>(
    vec2f(-1.0, -1.0),
    vec2f( 3.0, -1.0),
    vec2f(-1.0,  3.0)
  );
  var output : VertexOutput;
  output.position = vec4f(positions[vertexIndex], 0.0, 1.0);
  return output;
}

@group(0) @binding(0) var sourceTexture : texture_2d<f32>;

@fragment
fn fragmentMain(input : VertexOutput) -> @location(0) vec4f {
  return textureLoad(sourceTexture, vec2i(input.position.xy), 0);
}
`;

interface FinalBlitBindGroupEntry {
  sourceView: GPUTextureView;
  bindGroup: GPUBindGroup;
}

interface EnvironmentalCompositorCache {
  device: GPUDevice;
  format: GPUTextureFormat;
  depthFormat: GPUTextureFormat;
  width: number;
  height: number;
  pingTexture: GPUTexture;
  pingView: GPUTextureView;
  bindGroupLayout: GPUBindGroupLayout;
  pipeline: GPURenderPipeline;
  finalBindGroups: [
    FinalBlitBindGroupEntry | null,
    FinalBlitBindGroupEntry | null,
  ];
  state: EnvironmentalCompositionState;
}

export interface EnvironmentalCompositionState {
  snapshotView: GPUTextureView | null;
  pingView: GPUTextureView | null;
  sourceView: GPUTextureView | null;
  targetView: GPUTextureView | null;
  wrote: boolean;
  format?: GPUTextureFormat;
}

export interface PreTonemapHdrCompositionResult {
  colorView: GPUTextureView;
  colorTexture: GPUTexture;
}

interface HdrEnvironmentalCompositorCache {
  device: GPUDevice;
  width: number;
  height: number;
  sideATexture: GPUTexture;
  sideAView: GPUTextureView;
  pingTexture: GPUTexture;
  pingView: GPUTextureView;
  blitSampler: GPUSampler;
  blitBindGroupLayout: GPUBindGroupLayout;
  blitPipeline: GPURenderPipeline;
  blitSourceView: GPUTextureView | null;
  blitBindGroup: GPUBindGroup | null;
  state: EnvironmentalCompositionState;
}

export type EnvironmentalWeatherRoute =
  "offscreen-before-fog" | "present-then-canvas" | "direct-canvas";

export interface EnvironmentalPresentationPlan {
  readonly mode: "bypass-final-blit" | "ping-pong-then-blit";
  readonly needsPingTexture: boolean;
  readonly needsFinalBlit: boolean;
}

/**
 * Pure presentation routing policy for environmental fullscreen effects.
 * A single fullscreen effect without in-place weather or following fog writes
 * directly to the final target without allocating a ping texture or running
 * `FINAL_BLIT_WGSL`.
 */
export function resolveEnvironmentalPresentationPlan(options: {
  fullscreenStageCount: number;
  hasInPlaceWeather: boolean;
  fogFollows: boolean;
}): EnvironmentalPresentationPlan {
  const { fullscreenStageCount, hasInPlaceWeather, fogFollows } = options;
  if (fullscreenStageCount <= 0) {
    return {
      mode: "bypass-final-blit",
      needsPingTexture: false,
      needsFinalBlit: false,
    };
  }
  if (fullscreenStageCount === 1 && !hasInPlaceWeather && !fogFollows) {
    return {
      mode: "bypass-final-blit",
      needsPingTexture: false,
      needsFinalBlit: false,
    };
  }
  return {
    mode: "ping-pong-then-blit",
    needsPingTexture: true,
    needsFinalBlit: true,
  };
}

const compositorCaches = new WeakMap<
  CesiumGraphicsContext,
  EnvironmentalCompositorCache
>();
const hdrCompositorCaches = new WeakMap<
  CesiumGraphicsContext,
  HdrEnvironmentalCompositorCache
>();

function createCompositorCache(
  device: GPUDevice,
  format: GPUTextureFormat,
  depthFormat: GPUTextureFormat,
  width: number,
  height: number,
): EnvironmentalCompositorCache {
  const pingTexture = device.createTexture({
    label: "EnvironmentalEffects ping texture",
    size: { width, height, depthOrArrayLayers: 1 },
    format,
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    sampleCount: 1,
  });
  const pingView = pingTexture.createView({
    label: "EnvironmentalEffects ping view",
  });
  const bindGroupLayout = makeBindGroupLayout(
    device,
    "EnvironmentalEffects final blit BGL",
    [texture(0, Stage.FRAGMENT)],
  );
  const shader = device.createShaderModule({
    label: "EnvironmentalEffects final blit shader",
    code: FINAL_BLIT_WGSL,
  });
  const pipeline = device.createRenderPipeline({
    label: "EnvironmentalEffects final blit pipeline",
    layout: device.createPipelineLayout({
      label: "EnvironmentalEffects final blit pipeline layout",
      bindGroupLayouts: [bindGroupLayout],
    }),
    vertex: { module: shader, entryPoint: "vertexMain" },
    fragment: {
      module: shader,
      entryPoint: "fragmentMain",
      targets: [{ format }],
    },
    primitive: { topology: "triangle-list" },
    // The final blit is drawn into `resumeDefaultRenderPass()`'s canvas pass,
    // which always carries a depth-stencil attachment (`_beginDefaultRenderPass`
    // attaches `_depthTextureView`, which `beginFrame` populates every frame).
    // A pipeline with no depthStencil state is incompatible with that pass, so
    // `setPipeline` fails validation, the pass is invalidated, and the whole
    // frame's command buffer is dropped at submit — a black canvas on any frame
    // with an environmental effect enabled. Depth is neither written nor tested
    // here: `always` keeps every fragment of the full-screen triangle, so the
    // blit output is identical to the no-depth-state pipeline and stays correct
    // under either depth convention (`less-equal` against this triangle's z=0
    // would silently discard the present under reversed-Z). The stencil state
    // defaults to all-`keep`, so the pass's stored depth/stencil is unchanged.
    depthStencil: {
      format: depthFormat,
      depthWriteEnabled: false,
      depthCompare: "always",
    },
  });
  return {
    device,
    format,
    depthFormat,
    width,
    height,
    pingTexture,
    pingView,
    bindGroupLayout,
    pipeline,
    finalBindGroups: [null, null],
    state: {
      snapshotView: null,
      pingView: null,
      sourceView: null,
      targetView: null,
      wrote: false,
    },
  };
}

function ensureCompositorCache(
  context: CesiumGraphicsContext,
): EnvironmentalCompositorCache | null {
  const contextState = context as unknown as {
    _device?: GPUDevice | null;
    _canvas?: HTMLCanvasElement;
    presentationFormat?: GPUTextureFormat;
    _canvasFormat?: GPUTextureFormat;
  };
  const device = contextState._device;
  const width = contextState._canvas?.width ?? 0;
  const height = contextState._canvas?.height ?? 0;
  if (!device || width <= 0 || height <= 0) {
    return null;
  }
  const format =
    contextState.presentationFormat ??
    contextState._canvasFormat ??
    "bgra8unorm";
  // Same source and fallback the weather renderer keys its canvas-pass pipeline
  // off (WebGPUWeatherRenderer, `context.depthFormat ?? "depth24plus-stencil8"`)
  // so both canvas-pass pipelines and the pass itself cannot disagree.
  const depthFormat = context.depthFormat ?? "depth24plus-stencil8";
  const previous = compositorCaches.get(context);
  if (
    previous &&
    previous.device === device &&
    previous.format === format &&
    previous.depthFormat === depthFormat &&
    previous.width === width &&
    previous.height === height
  ) {
    return previous;
  }
  previous?.pingTexture.destroy();
  const next = createCompositorCache(
    device,
    format,
    depthFormat,
    width,
    height,
  );
  compositorCaches.set(context, next);
  return next;
}

/**
 * Select the render target opposite `sourceView`.
 *
 * Exported for a GPU-free contract test. `null` means the source is not one of
 * this graph's two owned identities, which is a caller error rather than a
 * reason to risk a sample/render alias.
 */
export function selectEnvironmentalCompositionTarget(
  sourceView: GPUTextureView,
  snapshotView: GPUTextureView,
  pingView: GPUTextureView,
): GPUTextureView | null {
  if (sourceView === snapshotView) {
    return pingView;
  }
  if (sourceView === pingView) {
    return snapshotView;
  }
  return null;
}

/**
 * Pure routing policy for weather's geometry insertion point. Exported so the
 * no-extra-blit weather-only path is contract tested without a GPU.
 */
export function selectEnvironmentalWeatherRoute(
  fogFollows: boolean,
  hasComposition: boolean,
  compositionHasWrites: boolean,
): EnvironmentalWeatherRoute {
  if (fogFollows && hasComposition) {
    return "offscreen-before-fog";
  }
  if (compositionHasWrites) {
    return "present-then-canvas";
  }
  return "direct-canvas";
}

/** Begin one frame's composition graph. The returned object is reused. */
export function beginEnvironmentalEffectsComposition(
  context: CesiumGraphicsContext,
  snapshotView: GPUTextureView,
): EnvironmentalCompositionState | null {
  const cache = ensureCompositorCache(context);
  if (!cache) {
    return null;
  }
  const state = cache.state;
  state.snapshotView = snapshotView;
  state.pingView = cache.pingView;
  state.sourceView = snapshotView;
  state.targetView = cache.pingView;
  state.wrote = false;
  state.format = cache.format;
  return state;
}

function ensureHdrCompositorCache(
  context: CesiumGraphicsContext,
  width: number,
  height: number,
): HdrEnvironmentalCompositorCache | null {
  const contextState = context as unknown as {
    _device?: GPUDevice | null;
  };
  const device = contextState._device;
  if (!device || width <= 0 || height <= 0) {
    return null;
  }
  const previous = hdrCompositorCaches.get(context);
  if (
    previous &&
    previous.device === device &&
    previous.width === width &&
    previous.height === height
  ) {
    return previous;
  }
  previous?.sideATexture.destroy();
  previous?.pingTexture.destroy();
  const usage =
    GPUTextureUsage.RENDER_ATTACHMENT |
    GPUTextureUsage.TEXTURE_BINDING |
    GPUTextureUsage.COPY_SRC;
  const sideATexture = device.createTexture({
    label: "EnvironmentalEffects HDR side A",
    size: { width, height, depthOrArrayLayers: 1 },
    format: "rgba16float",
    usage,
    sampleCount: 1,
  });
  const sideAView = sideATexture.createView({
    label: "EnvironmentalEffects HDR side A view",
  });
  const pingTexture = device.createTexture({
    label: "EnvironmentalEffects HDR ping",
    size: { width, height, depthOrArrayLayers: 1 },
    format: "rgba16float",
    usage,
    sampleCount: 1,
  });
  const pingView = pingTexture.createView({
    label: "EnvironmentalEffects HDR ping view",
  });
  const blitSampler = device.createSampler({
    label: "EnvironmentalEffects HDR blit sampler",
    magFilter: "linear",
    minFilter: "linear",
    addressModeU: "clamp-to-edge",
    addressModeV: "clamp-to-edge",
  });
  const { pipeline: blitPipeline, bindGroupLayout: blitBindGroupLayout } =
    createIdentityBlitPipeline(
      device,
      "rgba16float",
      IdentityBlitColorMode.IDENTITY,
    );
  const next: HdrEnvironmentalCompositorCache = {
    device,
    width,
    height,
    sideATexture,
    sideAView,
    pingTexture,
    pingView,
    blitSampler,
    blitBindGroupLayout,
    blitPipeline,
    blitSourceView: null,
    blitBindGroup: null,
    state: {
      snapshotView: sideAView,
      pingView,
      sourceView: sideAView,
      targetView: pingView,
      wrote: false,
      format: "rgba16float",
    },
  };
  hdrCompositorCaches.set(context, next);
  return next;
}

/**
 * Initialize a pre-tonemap linear-HDR (`rgba16float`) composition graph from
 * `resolvedSceneColorView`. Uses a shader blit (`createIdentityBlitPipeline`)
 * instead of `copyTextureToTexture` so `rg11b10ufloat` scene targets widen to
 * `rgba16float` without WebGPU validation errors.
 */
export function beginPreTonemapHdrEnvironmentalComposition(
  context: CesiumGraphicsContext,
  resolvedSceneColorView: GPUTextureView,
  width: number,
  height: number,
): EnvironmentalCompositionState | null {
  const cache = ensureHdrCompositorCache(context, width, height);
  const hdrContext = context as unknown as {
    _currentCommandEncoder?: GPUCommandEncoder | null;
    endCurrentRenderPass?: () => void;
  };
  const encoder = hdrContext._currentCommandEncoder;
  if (!cache || !encoder) {
    return null;
  }
  hdrContext.endCurrentRenderPass?.();
  if (cache.blitSourceView !== resolvedSceneColorView || !cache.blitBindGroup) {
    cache.blitBindGroup = cache.device.createBindGroup({
      label: "EnvironmentalEffects HDR pre-blit bind group",
      layout: cache.blitBindGroupLayout,
      entries: [
        { binding: 0, resource: resolvedSceneColorView },
        { binding: 1, resource: cache.blitSampler },
      ],
    });
    cache.blitSourceView = resolvedSceneColorView;
  }
  const pass = encoder.beginRenderPass({
    label: "EnvironmentalEffects HDR scene widen blit",
    colorAttachments: [
      {
        view: cache.sideAView,
        loadOp: "clear",
        storeOp: "store",
        clearValue: { r: 0, g: 0, b: 0, a: 1 },
      },
    ],
  });
  pass.setPipeline(cache.blitPipeline);
  pass.setBindGroup(0, cache.blitBindGroup);
  pass.draw(3);
  pass.end();

  const state = cache.state;
  state.snapshotView = cache.sideAView;
  state.pingView = cache.pingView;
  state.sourceView = cache.sideAView;
  state.targetView = cache.pingView;
  state.wrote = false;
  state.format = "rgba16float";
  return state;
}

/** Resolve the active pre-tonemap HDR color view and backing texture. */
export function resolvePreTonemapHdrCompositionResult(
  context: CesiumGraphicsContext,
  state: EnvironmentalCompositionState | null,
): PreTonemapHdrCompositionResult | null {
  if (!state?.wrote || !state.sourceView) {
    return null;
  }
  const cache = hdrCompositorCaches.get(context);
  if (!cache) {
    return null;
  }
  if (state.sourceView === cache.sideAView) {
    return { colorView: cache.sideAView, colorTexture: cache.sideATexture };
  }
  if (state.sourceView === cache.pingView) {
    return { colorView: cache.pingView, colorTexture: cache.pingTexture };
  }
  return null;
}

/**
 * Commit a full-screen stage only when it actually recorded its output pass.
 * A culled or not-yet-ready renderer leaves the graph on the previous source.
 */
export function commitEnvironmentalFullscreenStage(
  state: EnvironmentalCompositionState,
  recorded: boolean,
): void {
  if (!recorded || !state.sourceView || !state.targetView) {
    return;
  }
  state.sourceView = state.targetView;
  state.targetView = selectEnvironmentalCompositionTarget(
    state.sourceView,
    state.snapshotView!,
    state.pingView!,
  );
  state.wrote = true;
}

/** Record that geometry modified the current source in-place. */
export function commitEnvironmentalInPlaceStage(
  state: EnvironmentalCompositionState,
  recorded: boolean,
): void {
  state.wrote ||= recorded;
}

function getFinalBlitBindGroup(
  cache: EnvironmentalCompositorCache,
  sourceView: GPUTextureView,
): GPUBindGroup {
  for (let i = 0; i < cache.finalBindGroups.length; i++) {
    const entry = cache.finalBindGroups[i];
    if (entry?.sourceView === sourceView) {
      return entry.bindGroup;
    }
  }
  const bindGroup = cache.device.createBindGroup({
    label: "EnvironmentalEffects final blit bind group",
    layout: cache.bindGroupLayout,
    entries: [{ binding: 0, resource: sourceView }],
  });
  const slot = cache.finalBindGroups[0] === null ? 0 : 1;
  cache.finalBindGroups[slot] = { sourceView, bindGroup };
  return bindGroup;
}

/**
 * Present the accumulated graph once. Returns false when no environmental
 * stage wrote, leaving the already-post-processed canvas untouched.
 */
export function presentEnvironmentalEffectsComposition(
  context: CesiumGraphicsContext,
  state: EnvironmentalCompositionState,
): boolean {
  if (!state.wrote || !state.sourceView) {
    return false;
  }
  const cache = compositorCaches.get(context);
  if (!cache) {
    return false;
  }
  const pass = (
    context as unknown as {
      resumeDefaultRenderPass?: () => GPURenderPassEncoder | null;
    }
  ).resumeDefaultRenderPass?.();
  if (!pass) {
    return false;
  }
  pass.setPipeline(cache.pipeline);
  pass.setBindGroup(0, getFinalBlitBindGroup(cache, state.sourceView));
  pass.draw(3);
  return true;
}

/** Release the compositor's context-owned texture eagerly. */
export function destroyEnvironmentalEffectsCompositor(
  context: CesiumGraphicsContext,
): void {
  const cache = compositorCaches.get(context);
  cache?.pingTexture.destroy();
  compositorCaches.delete(context);

  const hdrCache = hdrCompositorCaches.get(context);
  hdrCache?.sideATexture.destroy();
  hdrCache?.pingTexture.destroy();
  hdrCompositorCaches.delete(context);

  // The snapshot is side A of this graph even though allocation lives in the
  // scene-renderer resource step. Clear both sides together so a pooled device
  // cannot retain one canvas-sized texture after Context teardown, and device
  // recovery cannot reuse an old-generation view.
  const snapshotOwner = context as unknown as {
    _postProcessSnapshotTexture?: GPUTexture | null;
    _postProcessSnapshotView?: GPUTextureView | null;
    _postProcessSnapshotWidth?: number;
    _postProcessSnapshotHeight?: number;
    _postProcessSnapshotDevice?: GPUDevice | null;
    _postProcessSnapshotFormat?: GPUTextureFormat | null;
  };
  snapshotOwner._postProcessSnapshotTexture?.destroy();
  snapshotOwner._postProcessSnapshotTexture = null;
  snapshotOwner._postProcessSnapshotView = null;
  snapshotOwner._postProcessSnapshotWidth = 0;
  snapshotOwner._postProcessSnapshotHeight = 0;
  snapshotOwner._postProcessSnapshotDevice = null;
  snapshotOwner._postProcessSnapshotFormat = null;
}
