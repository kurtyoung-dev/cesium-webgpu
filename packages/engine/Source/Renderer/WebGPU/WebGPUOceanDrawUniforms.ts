/// <reference types="@webgpu/types" />
/**
 * Draw-time uniform packing, render bind-group assembly, and per-frustum slice
 * bind-group resolution for `WebGPUOceanRenderer.ts`.
 *
 * Logarithmic depth encode bounds (`_logDepthEncodeNearFar`,
 * `_logDepthEncodeFactor`) and active frustum-slice bounds
 * (`_currentFrustumNearFar`) are read directly from their typed `Float32Array`
 * publications on `UniformState` and `WebGPUContext` so multi-frustum scenes
 * decode packed scene depth against the frame-stable camera range while
 * re-expressing each slice's raster depth on that range while the slice bounds
 * stay published for the water's own eye depth. When a
 * surface spans more than one frustum slice in a single frame, slice `0` writes
 * the persistent uniform buffers on `OceanCache` and slices `> 0` write
 * dedicated per-slice uniform buffers (`OceanSliceSlot`) so `queue.writeBuffer`
 * never clobbers an earlier slice before GPU execution.
 *
 * @private
 */
import Cartesian3 from "../../Core/Cartesian3.js";
import EncodedCartesian3 from "../../Core/EncodedCartesian3.js";
import Matrix4 from "../../Core/Matrix4.js";
import { m4Values } from "./webgpuTypeHelpers.js";
import type { WebGPUContext } from "./WebGPUContext.js";
import type { OceanCache } from "./WebGPUOceanComputeChain.js";

/**
 * Packed depth the deferred FFT ocean measures its refraction column against,
 * set per context by the frame loop before each ocean draw and kept until the
 * next ocean frustum sets it, so the ocean's update ahead of the frame loop
 * reads the last ocean frustum's choice. Absent, the ocean reads the context's
 * published packed globe depth. The frame loop sets the frame's accumulated
 * packed depth here (`accumulateOceanRefractionDepth`); a frustum that clears
 * globe depth after the globe pass adds its globe-pass depth to it, so the
 * column ends on the seabed rather than on the depth plane or the far plane.
 */
const oceanRefractionDepthViews = new WeakMap<object, GPUTextureView>();

/**
 * Set (or, with null, clear) the packed depth the ocean's refraction reads on
 * `context`.
 */
export function setOceanRefractionDepthView(
  context: object,
  view: GPUTextureView | null,
): void {
  if (view) {
    oceanRefractionDepthViews.set(context, view);
  } else {
    oceanRefractionDepthViews.delete(context);
  }
}

/**
 * The packed depth view the ocean binds for its refraction column: the frame
 * loop's per-frustum choice, else the context's published globe depth.
 */
export function resolveOceanRefractionDepthView(
  context: WebGPUContext,
): GPUTextureView | null {
  return (
    oceanRefractionDepthViews.get(context) ?? context._globeDepthView ?? null
  );
}

/**
 * Whether the frustum about to draw the ocean kept the globe's depth in the
 * depth attachment, set per context by the frame loop before each ocean draw.
 * With the logarithmic depth buffer off, a kept globe depth was written on the
 * camera's whole depth range and a cleared one leaves the depth plane's
 * slice-range depth, so the ocean writes its own depth on the matching scale.
 * Never set reads as not kept.
 */
const oceanGlobeDepthKept = new WeakMap<object, boolean>();

/**
 * Record whether the depth attachment the next ocean draw tests against holds
 * the globe's camera-range depth (`true`) or slice-range depth (`false`).
 */
export function setOceanGlobeDepthKept(context: object, kept: boolean): void {
  oceanGlobeDepthKept.set(context, kept);
}

// Merge shader: a full-screen triangle whose fragment re-writes the source's
// packed depth texel onto the accumulation target only where the texel holds a
// surface; every other texel is discarded so the target keeps what an earlier
// frustum left there.
const OCEAN_DEPTH_MERGE_WGSL = /* wgsl */ `
@group(0) @binding(0) var sourceDepth: texture_2d<f32>;

struct VertexOutput {
  @builtin(position) position: vec4<f32>,
};

@vertex
fn vertexMain(@builtin(vertex_index) vertexIndex: u32) -> VertexOutput {
  var positions = array<vec2<f32>, 3>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>( 3.0, -1.0),
    vec2<f32>(-1.0,  3.0)
  );
  var out: VertexOutput;
  out.position = vec4<f32>(positions[vertexIndex], 0.0, 1.0);
  return out;
}

// The packed depth marks a surface with alpha 1; (0, 0, 0, 0) is no surface.
fn holdsSurface(packed: vec4<f32>) -> bool {
  return packed.w >= 0.5;
}

@fragment
fn fragmentMain(in: VertexOutput) -> @location(0) vec4<f32> {
  let packed = textureLoad(sourceDepth, vec2<i32>(in.position.xy), 0);
  if (!holdsSurface(packed)) {
    discard;
  }
  return packed;
}
`;

interface OceanDepthAccumulation {
  texture: GPUTexture;
  view: GPUTextureView;
  width: number;
  height: number;
  format: GPUTextureFormat;
}

interface OceanDepthMergePipeline {
  pipeline: GPURenderPipeline;
  layout: GPUBindGroupLayout;
}

const oceanDepthAccumulations = new WeakMap<object, OceanDepthAccumulation>();
const oceanDepthMergePipelines = new WeakMap<
  GPUDevice,
  Map<GPUTextureFormat, OceanDepthMergePipeline>
>();

function resolveOceanDepthMergePipeline(
  context: WebGPUContext,
  device: GPUDevice,
  format: GPUTextureFormat,
): OceanDepthMergePipeline | null {
  let byFormat = oceanDepthMergePipelines.get(device);
  if (!byFormat) {
    byFormat = new Map();
    oceanDepthMergePipelines.set(device, byFormat);
  }
  const cached = byFormat.get(format);
  if (cached) {
    return cached;
  }
  try {
    const shaderModule = device.createShaderModule({
      label: "OceanRefractionDepthMerge-Shader",
      code: OCEAN_DEPTH_MERGE_WGSL,
    });
    const layout = device.createBindGroupLayout({
      label: "OceanRefractionDepthMerge-BindGroupLayout",
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.FRAGMENT,
          texture: { sampleType: "unfilterable-float" },
        },
      ],
    });
    const pipeline = device.createRenderPipeline({
      label: "OceanRefractionDepthMerge-Pipeline",
      layout: device.createPipelineLayout({
        label: "OceanRefractionDepthMerge-PipelineLayout",
        bindGroupLayouts: [layout],
      }),
      vertex: { module: shaderModule, entryPoint: "vertexMain" },
      fragment: {
        module: shaderModule,
        entryPoint: "fragmentMain",
        targets: [{ format }],
      },
      primitive: { topology: "triangle-list" },
    });
    const created = { pipeline, layout };
    byFormat.set(format, created);
    return created;
  } catch (error) {
    context.log(
      "error",
      `Ocean refraction depth merge pipeline creation failed: ${String(error)}`,
    );
    return null;
  }
}

/**
 * Keep the packed depth the ocean's refraction reads cumulative across the
 * frustum slices of one frame. The first ocean frustum of the frame copies the
 * packed depth in whole; each later one writes its own texels over it only
 * where they hold a surface, so a texel that is empty in the nearer frustum
 * keeps the surface a farther frustum's tiles left there, and a texel empty in
 * every frustum stays empty (an absorbed column).
 *
 * The accumulation texture belongs to `owner` and is recreated when the
 * source's size or format changes; a recreated texture is filled by a whole
 * copy because there is nothing to merge onto.
 *
 * @returns The accumulation texture's stable view, or null when there is no
 * device.
 */
export function accumulateOceanRefractionDepth(
  context: WebGPUContext,
  owner: object,
  source: GPUTexture,
  encoder: GPUCommandEncoder,
  firstOfFrame: boolean,
): GPUTextureView | null {
  const device = context.device;
  if (!device) {
    return null;
  }
  let accumulation = oceanDepthAccumulations.get(owner);
  let copyWhole = firstOfFrame;
  if (
    !accumulation ||
    accumulation.width !== source.width ||
    accumulation.height !== source.height ||
    accumulation.format !== source.format
  ) {
    accumulation?.texture.destroy();
    const texture = device.createTexture({
      label: "Ocean refraction accumulated depth",
      size: [source.width, source.height, 1],
      format: source.format,
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_DST |
        GPUTextureUsage.RENDER_ATTACHMENT,
    });
    accumulation = {
      texture,
      view: texture.createView(),
      width: source.width,
      height: source.height,
      format: source.format,
    };
    oceanDepthAccumulations.set(owner, accumulation);
    copyWhole = true;
  }
  if (copyWhole) {
    encoder.copyTextureToTexture(
      { texture: source },
      { texture: accumulation.texture },
      [source.width, source.height, 1],
    );
    return accumulation.view;
  }
  const merge = resolveOceanDepthMergePipeline(context, device, source.format);
  if (!merge) {
    return accumulation.view;
  }
  const bindGroup = device.createBindGroup({
    label: "OceanRefractionDepthMerge-BindGroup",
    layout: merge.layout,
    entries: [{ binding: 0, resource: source.createView() }],
  });
  const pass = encoder.beginRenderPass({
    label: "OceanRefractionDepthMerge-Pass",
    colorAttachments: [
      { view: accumulation.view, loadOp: "load", storeOp: "store" },
    ],
  });
  pass.setPipeline(merge.pipeline);
  pass.setBindGroup(0, bindGroup);
  pass.draw(3);
  pass.end();
  return accumulation.view;
}

export const CAMERA_UNIFORM_FLOATS = 44;
export const OCEAN_UNIFORM_FLOATS = 76;

export interface OceanSliceSlot {
  cameraUB: GPUBuffer;
  cameraData: Float32Array;
  oceanUB: GPUBuffer;
  oceanData: Float32Array;
  bindGroup: GPUBindGroup | null;
  bindGroups: [GPUBindGroup | null, GPUBindGroup | null];
  refractionView: GPUTextureView | null;
  globeDepthView: GPUTextureView | null;
}

const scratchEncoded = { high: new Cartesian3(), low: new Cartesian3() };
const scratchMVP = new Matrix4();
const scratchMVRTE = new Matrix4();

/**
 * Pack relative-to-eye camera projection, viewport dimensions, full-camera
 * logarithmic-depth encode bounds, double-float encoded camera position, and
 * previous-frame view-projection into a 44-float staging array.
 */
export function packOceanCameraUniforms(
  us: CesiumUniformState,
  context: WebGPUContext,
  cd: Float32Array,
): void {
  Matrix4.clone(us.view, scratchMVRTE);
  scratchMVRTE[12] = 0;
  scratchMVRTE[13] = 0;
  scratchMVRTE[14] = 0;
  const mvp = m4Values(
    Matrix4.multiply(us.projection, scratchMVRTE, scratchMVP),
  );
  for (let i = 0; i < 16; i++) {
    cd[i] = mvp[i];
  }
  const canvas = context._canvas;
  cd[16] = canvas ? canvas.width : 1920;
  cd[17] = canvas ? canvas.height : 1080;

  const encodeNF = us._logDepthEncodeNearFar ?? context._logDepthEncodeNearFar;
  const hasEncodeNF = Boolean(encodeNF && encodeNF.length >= 2);
  const ldNear = hasEncodeNF ? encodeNF![0] : (us.currentFrustum?.x ?? 0.0);
  const ldFar = hasEncodeNF ? encodeNF![1] : (us.currentFrustum?.y ?? 0.0);
  let ldFactor = 0.0;
  if (hasEncodeNF) {
    if (
      typeof us._logDepthEncodeFactor === "number" &&
      us._logDepthEncodeFactor > 0.0
    ) {
      ldFactor = us._logDepthEncodeFactor;
    }
  } else if (
    typeof us.oneOverLog2FarDepthFromNearPlusOne === "number" &&
    us.oneOverLog2FarDepthFromNearPlusOne > 0.0
  ) {
    ldFactor = us.oneOverLog2FarDepthFromNearPlusOne;
  }
  if (!(ldFactor > 0.0) && ldFar > ldNear) {
    const log2Far = Math.log2(ldFar - ldNear + 1.0);
    ldFactor = log2Far > 0.0 ? 1.0 / log2Far : 0.0;
  }
  cd[18] = ldNear;
  cd[19] = ldFar;

  EncodedCartesian3.fromCartesian(us.cameraPosition, scratchEncoded);
  cd[20] = scratchEncoded.high.x;
  cd[21] = scratchEncoded.high.y;
  cd[22] = scratchEncoded.high.z;
  cd[23] = ldFactor;
  cd[24] = scratchEncoded.low.x;
  cd[25] = scratchEncoded.low.y;
  cd[26] = scratchEncoded.low.z;
  cd[27] = 0;

  const prevVP = us.previousViewProjection;
  if (prevVP) {
    Matrix4.pack(prevVP, cd, 28);
  } else {
    cd.fill(0, 28, 44);
    cd[28] = 1;
    cd[33] = 1;
    cd[38] = 1;
    cd[43] = 1;
  }
}

/**
 * Pack the upper-left 3x3 world-to-eye rotation rows, active frustum-slice
 * `[near, far]`, and live refraction/packed-depth availability flags into
 * floats `48..63` of the ocean uniform staging array. Float `61` is 1 when
 * the frustum kept the globe's camera-range depth (see
 * `setOceanGlobeDepthKept`).
 */
export function packOceanViewAndRefractionTail(
  us: CesiumUniformState,
  context: WebGPUContext,
  od: Float32Array,
): void {
  const view = m4Values(us.view);
  const sliceNF = context._currentFrustumNearFar;
  const hasSliceNF = Boolean(sliceNF && sliceNF.length >= 2);
  const sliceNear = hasSliceNF ? sliceNF![0] : (us.currentFrustum?.x ?? 0.1);
  const sliceFar = hasSliceNF ? sliceNF![1] : (us.currentFrustum?.y ?? 1.0e9);
  const refractionActive = context._refractionSceneView ? 1.0 : 0.0;
  const globeDepthActive = resolveOceanRefractionDepthView(context) ? 1.0 : 0.0;

  od[48] = view[0];
  od[49] = view[4];
  od[50] = view[8];
  od[51] = sliceNear;
  od[52] = view[1];
  od[53] = view[5];
  od[54] = view[9];
  od[55] = sliceFar;
  od[56] = view[2];
  od[57] = view[6];
  od[58] = view[10];
  od[59] = refractionActive;
  od[60] = globeDepthActive;
  od[61] = oceanGlobeDepthKept.get(context) === true ? 1.0 : 0.0;
  od[62] = 0.0;
  od[63] = 0.0;
}

/**
 * Build (or rebuild) the two persistent slice-0 ping-pong render bind groups on
 * `cache` (one per `foamHistory` slot), binding live refraction and packed
 * globe-depth views when published and falling back to a single-layer 2D view
 * of the surface's displacement texture when absent so zero placeholder
 * textures are allocated and zero per-frame `createBindGroup` calls occur.
 */
export function rebuildOceanRenderBindGroup(
  device: GPUDevice,
  cache: OceanCache,
  context: WebGPUContext,
): GPUBindGroup {
  const dispView =
    cache.displacementSampleView ??
    (cache.displacementSampleView = cache.displacementTexture!.createView({
      dimension: "2d-array",
    }));
  const fallback2DView =
    cache.displacementFallback2DView ??
    (cache.displacementFallback2DView = cache.displacementTexture!.createView({
      dimension: "2d",
      baseArrayLayer: 0,
      arrayLayerCount: 1,
      baseMipLevel: 0,
      mipLevelCount: 1,
    }));
  const slopeView =
    cache.slopeSampleView ??
    (cache.slopeSampleView = cache.slopeTexture!.createView({
      dimension: "2d-array",
    }));
  const foamView0 =
    cache.foamSampleViews[0] ??
    (cache.foamSampleViews[0] = cache.foamHistory[0].createView({
      dimension: "2d-array",
    }));
  const foamView1 =
    cache.foamSampleViews[1] ??
    (cache.foamSampleViews[1] = cache.foamHistory[1].createView({
      dimension: "2d-array",
    }));
  const liveRefractionView = context._refractionSceneView ?? null;
  const liveGlobeDepthView = resolveOceanRefractionDepthView(context);

  const makeSlotBindGroup = (
    slotIdx: 0 | 1,
    foamView: GPUTextureView,
  ): GPUBindGroup =>
    device.createBindGroup({
      label: `Ocean render BG [${slotIdx}]`,
      layout: cache.renderBindGroupLayout!,
      entries: [
        { binding: 0, resource: { buffer: cache.cameraUniformBuffer! } },
        { binding: 1, resource: { buffer: cache.oceanUniformBuffer! } },
        { binding: 2, resource: dispView },
        { binding: 3, resource: cache.displacementSampler! },
        { binding: 4, resource: slopeView },
        { binding: 5, resource: liveRefractionView ?? fallback2DView },
        { binding: 6, resource: liveGlobeDepthView ?? fallback2DView },
        { binding: 7, resource: foamView },
        { binding: 8, resource: { buffer: cache.vesselEmitterBuffer! } },
      ],
    });

  cache.renderBindGroups = [
    makeSlotBindGroup(0, foamView0),
    makeSlotBindGroup(1, foamView1),
  ];
  const foamSlot: 0 | 1 = cache.activeFoamIndex === 1 ? 1 : 0;
  cache.renderBindGroup = cache.renderBindGroups[foamSlot];
  cache._lastRefractionView = liveRefractionView;
  cache._lastGlobeDepthView = liveGlobeDepthView;
  return cache.renderBindGroup!;
}

/**
 * Draw-time bind-group resolver invoked inside `WebGPUDrawCommand.execute`
 * after the frustum loop has published the active slice's projection,
 * `_currentFrustumNearFar`, `_globeDepthView`, and `_refractionSceneView`.
 */
export function resolveOceanRenderBindGroup(
  device: GPUDevice,
  cache: OceanCache,
  context: WebGPUContext,
): GPUBindGroup {
  const sliceIndex = context._currentFrustumIndex ?? 0;
  const us = context.uniformState;
  const liveRefractionView = context._refractionSceneView ?? null;
  const liveGlobeDepthView = resolveOceanRefractionDepthView(context);
  const foamSlot: 0 | 1 = cache.activeFoamIndex === 1 ? 1 : 0;

  if (sliceIndex <= 0) {
    if (us) {
      packOceanCameraUniforms(us, context, cache.cameraUniformData);
      device.queue.writeBuffer(
        cache.cameraUniformBuffer!,
        0,
        cache.cameraUniformData,
      );
      packOceanViewAndRefractionTail(us, context, cache.oceanUniformData);
      device.queue.writeBuffer(
        cache.oceanUniformBuffer!,
        0,
        cache.oceanUniformData,
      );
    }
    if (
      !cache.renderBindGroups[0] ||
      !cache.renderBindGroups[1] ||
      cache._lastRefractionView !== liveRefractionView ||
      cache._lastGlobeDepthView !== liveGlobeDepthView
    ) {
      return rebuildOceanRenderBindGroup(device, cache, context);
    }
    cache.renderBindGroup = cache.renderBindGroups[foamSlot];
    return cache.renderBindGroup!;
  }

  if (!cache.sliceSlots) {
    cache.sliceSlots = new Map<number, OceanSliceSlot>();
  }
  let slot = cache.sliceSlots.get(sliceIndex);
  if (!slot) {
    slot = {
      cameraUB: device.createBuffer({
        label: `Ocean camera UB [slice ${sliceIndex}]`,
        size: 256,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      }),
      cameraData: new Float32Array(CAMERA_UNIFORM_FLOATS),
      oceanUB: device.createBuffer({
        label: `Ocean UB [slice ${sliceIndex}]`,
        size: OCEAN_UNIFORM_FLOATS * 4,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      }),
      oceanData: new Float32Array(OCEAN_UNIFORM_FLOATS),
      bindGroup: null,
      bindGroups: [null, null],
      refractionView: null,
      globeDepthView: null,
    };
    cache.sliceSlots.set(sliceIndex, slot);
  }

  slot.oceanData.set(cache.oceanUniformData);
  if (us) {
    packOceanCameraUniforms(us, context, slot.cameraData);
    packOceanViewAndRefractionTail(us, context, slot.oceanData);
  } else {
    slot.cameraData.set(cache.cameraUniformData);
  }
  device.queue.writeBuffer(slot.cameraUB, 0, slot.cameraData);
  device.queue.writeBuffer(slot.oceanUB, 0, slot.oceanData);

  if (
    !slot.bindGroups[0] ||
    !slot.bindGroups[1] ||
    slot.refractionView !== liveRefractionView ||
    slot.globeDepthView !== liveGlobeDepthView
  ) {
    const dispView =
      cache.displacementSampleView ??
      (cache.displacementSampleView = cache.displacementTexture!.createView({
        dimension: "2d-array",
      }));
    const fallback2DView =
      cache.displacementFallback2DView ??
      (cache.displacementFallback2DView = cache.displacementTexture!.createView(
        {
          dimension: "2d",
          baseArrayLayer: 0,
          arrayLayerCount: 1,
          baseMipLevel: 0,
          mipLevelCount: 1,
        },
      ));
    const slopeView =
      cache.slopeSampleView ??
      (cache.slopeSampleView = cache.slopeTexture!.createView({
        dimension: "2d-array",
      }));
    const foamView0 =
      cache.foamSampleViews[0] ??
      (cache.foamSampleViews[0] = cache.foamHistory[0].createView({
        dimension: "2d-array",
      }));
    const foamView1 =
      cache.foamSampleViews[1] ??
      (cache.foamSampleViews[1] = cache.foamHistory[1].createView({
        dimension: "2d-array",
      }));
    const makeSliceBG = (
      foamIdx: 0 | 1,
      foamView: GPUTextureView,
    ): GPUBindGroup =>
      device.createBindGroup({
        label: `Ocean render BG [slice ${sliceIndex}, ${foamIdx}]`,
        layout: cache.renderBindGroupLayout!,
        entries: [
          { binding: 0, resource: { buffer: slot!.cameraUB } },
          { binding: 1, resource: { buffer: slot!.oceanUB } },
          { binding: 2, resource: dispView },
          { binding: 3, resource: cache.displacementSampler! },
          { binding: 4, resource: slopeView },
          { binding: 5, resource: liveRefractionView ?? fallback2DView },
          { binding: 6, resource: liveGlobeDepthView ?? fallback2DView },
          { binding: 7, resource: foamView },
          { binding: 8, resource: { buffer: cache.vesselEmitterBuffer! } },
        ],
      });
    slot.bindGroups = [makeSliceBG(0, foamView0), makeSliceBG(1, foamView1)];
    slot.refractionView = liveRefractionView;
    slot.globeDepthView = liveGlobeDepthView;
  }

  slot.bindGroup = slot.bindGroups[foamSlot];
  return slot.bindGroup!;
}
