/// <reference types="@webgpu/types" />
import { stageFrameBufferWrite } from "./WebGPUFrameUploadRing.js";
import {
  writeOceanSlice0UniformsCoalesced,
  writeOceanSliceAtmosphereUniforms,
} from "./WebGPUOceanCdlodDirty.js";
/**
 * Draw-time uniform packing, render bind-group assembly, and per-frustum slice
 * bind-group resolution for `WebGPUOceanRenderer.ts`.
 *
 * Reads full-camera depth bounds and active frustum-slice bounds from
 * `UniformState` and `WebGPUContext`, routing slices `> 0` through dedicated
 * `OceanSliceSlot` uniform buffers so `queue.writeBuffer` never clobbers an
 * earlier slice before GPU execution.
 *
 * @private
 */
import { Cartesian3, EncodedCartesian3, Matrix4 } from "@cesium/core";
import {
  writeCloudShadowViewProjectionRelativeToEye,
  type CloudShadowFrame,
} from "./WebGPUCloudShadowFrame.js";
import { m4Values } from "./webgpuTypeHelpers.js";
import type { WebGPUContext } from "./WebGPUContext.js";
import type { CloudCache } from "./WebGPUCloudCacheTypes.js";
import type { OceanCache, OceanDrawState } from "./WebGPUOceanComputeChain.js";
import { getPlaceholderHydroFlowBuffer } from "./WebGPUHydroFlowBuffer.js";
import { packLiveAtmosphericOceanSkyProbe } from "./WebGPUOceanSkyDomeProbe.js";
import {
  applyStormCouplingToOceanAtmosphere,
  applyStormLightningToOceanSky,
} from "./WebGPUOceanWeatherCoupling.js";
import { resolveOceanToroidalClipmapResources } from "./WebGPUOceanToroidalClipmap.js";
import { resolveOceanFoamLutResources } from "./WebGPUOceanFoamLut.js";
import { resolveOceanReflectionProbeBinding } from "./WebGPUOceanReflectionProbe.js";
export { createOceanGrid } from "./WebGPUOceanLifecycle.js";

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

/**
 * Whether the camera is above the altitude at which the ocean's refraction
 * scene is captured, set per context by the frame loop before each ocean draw.
 * Never set reads as not above.
 */
const oceanAboveRefractionAltitude = new WeakMap<object, boolean>();

/**
 * Record whether the next ocean draw runs with the camera above the
 * refraction-capture altitude. With no captured scene behind the surface there,
 * the ocean draws the open sea as a closed water body.
 */
export function setOceanAboveRefractionAltitude(
  context: object,
  above: boolean,
): void {
  oceanAboveRefractionAltitude.set(context, above);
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

// Packed RGBA8 depth marks a surface with alpha 1; Reverse-Z float depth stores
// positive depth in packed.x with packed.w == 0; (0, 0, 0, 0) is no surface.
fn holdsSurface(packed: vec4<f32>) -> bool {
  return packed.x > 0.0 || packed.w >= 0.5;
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
  refractionBindGroup?: GPUBindGroup;
  refractionSourceTexture?: GPUTexture;
  refractionSourceView?: GPUTextureView;
  refractionLayout?: GPUBindGroupLayout;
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
 * Pre-warms the ocean refraction depth-merge pipeline asynchronously so
 * multi-frustum refraction encounters zero synchronous compile stalls.
 */
export function prewarmOceanDrawMergePipeline(
  device: GPUDevice,
  format: GPUTextureFormat,
): Promise<OceanDepthMergePipeline | null> {
  let byFormat = oceanDepthMergePipelines.get(device);
  if (!byFormat) {
    byFormat = new Map();
    oceanDepthMergePipelines.set(device, byFormat);
  }
  const cached = byFormat.get(format);
  if (cached) {
    return Promise.resolve(cached);
  }
  if (typeof device.createRenderPipelineAsync !== "function") {
    return Promise.resolve(null);
  }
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
  const mapRef = byFormat;
  return device
    .createRenderPipelineAsync({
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
    })
    .then((pipeline) => {
      const existing = mapRef.get(format);
      if (existing) {
        return existing;
      }
      const created = { pipeline, layout };
      mapRef.set(format, created);
      return created;
    })
    .catch((): OceanDepthMergePipeline | null => null);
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
  if (
    !accumulation.refractionBindGroup ||
    accumulation.refractionSourceTexture !== source ||
    accumulation.refractionLayout !== merge.layout
  ) {
    const sourceView = source.createView();
    accumulation.refractionBindGroup = device.createBindGroup({
      label: "OceanRefractionDepthMerge-BindGroup",
      layout: merge.layout,
      entries: [{ binding: 0, resource: sourceView }],
    });
    accumulation.refractionSourceTexture = source;
    accumulation.refractionSourceView = sourceView;
    accumulation.refractionLayout = merge.layout;
  }
  const bindGroup = accumulation.refractionBindGroup;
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

type OceanDrawContext = WebGPUContext &
  Pick<CesiumGraphicsContext, "_cloudCache">;

export const CAMERA_UNIFORM_FLOATS = 44;
export const OCEAN_UNIFORM_FLOATS = 76;
export const OCEAN_ATMO_UNIFORM_FLOATS = 48;
export const OCEAN_ATMO_BUFFER_OFFSET = 512;
export const OCEAN_COMBINED_UNIFORM_BYTES = 768;

export interface OceanAtmosphereSource {
  _celestialEnable?: number;
  _starGlintIntensity?: number;
  _siderealPhaseRad?: number;
  _rainCapillaryDamp?: number;
  _rainSplashRoughnessBoost?: number;
  _macroAoStrength?: number;
  _synopticState?: {
    cloudCoverage: number;
    cloudTransmittance: number;
    gustVariance?: number;
  };
  _octSkyProbe?: {
    weights: ArrayLike<number>;
    zenithTint?: readonly [number, number, number];
    horizonTint?: readonly [number, number, number];
    zenithColor?: readonly [number, number, number];
    horizonColor?: readonly [number, number, number];
    cloudCoverage: number;
    blendWeight: number;
  };
}

export interface OceanSliceSlot {
  cameraUB: GPUBuffer;
  cameraData: Float32Array;
  oceanUB: GPUBuffer;
  oceanData: Float32Array;
  bindGroup: GPUBindGroup | null;
  bindGroups: [GPUBindGroup | null, GPUBindGroup | null];
  refractionView: GPUTextureView | null;
  globeDepthView: GPUTextureView | null;
  cloudShadowView?: GPUTextureView | null;
  godRaysView?: GPUTextureView | null;
  coastalSweView?: GPUTextureView | null;
  wakeFieldView?: GPUTextureView | null;
  hydroFlowBuffer?: GPUBuffer | null;
  toroidalClipmapView?: GPUTextureView | null;
  skyCloudProbeView?: GPUTextureView | null;
}

function isValidOceanShadowPublication(
  cloud: CloudCache | undefined,
  device: GPUDevice | undefined,
  us: CesiumUniformState | null | undefined,
  logicalView: object | undefined,
  activeEncoder: GPUCommandEncoder | null | undefined,
): cloud is CloudCache {
  if (!cloud) {
    return false;
  }
  if (device && cloud.device && cloud.device !== device) {
    return false;
  }
  const frame = us?.frameState as
    (CesiumFrameState & { view?: object }) | undefined;
  if (frame?.mode !== undefined && frame.mode !== 3) {
    return false;
  }
  if (
    cloud.shadowPendingWrite &&
    (cloud.shadowPublicationFrame !== frame?.frameNumber ||
      cloud.shadowPendingWrite.encoder !== activeEncoder ||
      !cloud.shadowPendingWrite.lease.usable)
  ) {
    return false;
  }
  if (
    (logicalView || frame?.view || cloud.shadowPublicationView) &&
    (cloud.shadowPublicationView !== (frame?.view ?? logicalView) ||
      (logicalView && frame?.view && frame.view !== logicalView))
  ) {
    return false;
  }
  if (
    cloud.shadowPublicationFrame !== undefined &&
    frame?.frameNumber !== undefined &&
    cloud.shadowPublicationFrame !== frame.frameNumber &&
    cloud.shadowPublicationFrame !== frame.frameNumber - 1
  ) {
    return false;
  }
  return true;
}

export function resolveLiveCloudShadowView(
  context: OceanDrawContext,
  device: GPUDevice | undefined = context._device,
  draw?: OceanDrawState,
): GPUTextureView | null {
  const cc = context._cloudCache;
  if (
    !isValidOceanShadowPublication(
      cc,
      device,
      context.uniformState,
      draw?.logicalView,
      context.currentCommandEncoder ?? context._currentCommandEncoder,
    )
  ) {
    return null;
  }
  if (
    cc.shadowCascadeActive &&
    cc.shadowCascadeView &&
    (!cc.shadowCascadeFrames.length ||
      cc.shadowCascadeFrames.every((part) => part.valid))
  ) {
    return cc.shadowCascadeView;
  }
  if (cc.shadowActive && cc.shadowView && cc.shadowFrame?.valid !== false) {
    return cc.shadowView;
  }
  return null;
}

export function resolveOceanWindMacroScale(
  source: {
    _windSpeed?: number;
    _macroVariationStrength?: number;
    _synopticState?: { gustVariance?: number };
  },
  wLen: number,
): number {
  if (!(wLen > 1.0e-6)) {
    return 0.0;
  }
  const wSpd = source._windSpeed ?? 0.0;
  const macroGain = Math.max(
    0.0,
    Math.min(2.0, source._macroVariationStrength ?? 1.0),
  );
  if (wSpd <= 3.2 || macroGain <= 0.0) {
    return 1.0 / wLen;
  }
  const gust = Math.max(
    0.0,
    Math.min(1.0, source._synopticState?.gustVariance ?? 0.0),
  );
  const effWind = wSpd * (1.0 + 0.35 * gust);
  const t = Math.max(0.0, Math.min(1.0, (effWind - 3.2) / 8.3));
  const chopFactor = Math.min(1.5, t * t * (3.0 - 2.0 * t) * macroGain);
  return (1.0 + chopFactor) / wLen;
}

export function packOceanAtmosphereUniforms(
  us: CesiumUniformState | null | undefined,
  context: OceanDrawContext,
  source: OceanAtmosphereSource | null | undefined,
  ad: Float32Array,
  device: GPUDevice | undefined = context._device,
  draw?: OceanDrawState,
): void {
  const camPos = us?.cameraPosition;
  const eyeX = camPos?.x ?? 0.0;
  const eyeY = camPos?.y ?? 0.0;
  const eyeZ = camPos?.z ?? 0.0;
  const cc = context._cloudCache;
  const validShadow = isValidOceanShadowPublication(
    cc,
    device,
    us ?? context.uniformState,
    draw?.logicalView,
    context.currentCommandEncoder ?? context._currentCommandEncoder,
  )
    ? cc
    : undefined;
  let shadowMode = 0.0;
  let shadowFrame: CloudShadowFrame | null = null;
  if (validShadow?.shadowCascadeActive && validShadow.shadowCascadeView) {
    const camAltApprox = Math.max(
      0.0,
      Math.hypot(eyeX, eyeY, eyeZ) - 6371000.0,
    );
    const preferredIdx = camAltApprox > 7500.0 ? 2 : 1;
    if (validShadow.shadowCascadeFrames?.[preferredIdx]?.valid) {
      shadowMode = preferredIdx === 2 ? 3.0 : 2.0;
      shadowFrame = validShadow.shadowCascadeFrames[preferredIdx]!;
    } else if (validShadow.shadowCascadeFrames?.[0]?.valid) {
      shadowMode = 4.0;
      shadowFrame = validShadow.shadowCascadeFrames[0];
    }
  } else if (
    validShadow?.shadowActive &&
    validShadow.shadowView &&
    validShadow.shadowFrame?.valid
  ) {
    shadowMode = 1.0;
    shadowFrame = validShadow.shadowFrame;
  }
  if (shadowFrame) {
    writeCloudShadowViewProjectionRelativeToEye(
      ad,
      0,
      shadowFrame,
      eyeX,
      eyeY,
      eyeZ,
    );
  } else {
    ad.fill(0.0, 0, 16);
    ad[0] = 1.0;
    ad[5] = 1.0;
    ad[10] = 1.0;
    ad[15] = 1.0;
  }

  const synTrans = source?._synopticState?.cloudTransmittance;
  ad[16] = shadowMode;
  ad[17] = shadowMode > 0.0 ? (validShadow?.shadowAbsorption ?? 0.04) : 0.0;
  ad[18] = shadowMode > 0.0 ? (validShadow?.shadowStrength ?? 1.0) : 0.0;
  ad[19] =
    typeof synTrans === "number" && Number.isFinite(synTrans)
      ? Math.max(0.02, Math.min(1.0, synTrans))
      : 1.0;

  const celOn = (source?._celestialEnable ?? 0.0) > 0.0;
  ad[20] = celOn ? Math.max(0.0, source?._starGlintIntensity ?? 0.0) : 0.0;
  ad[21] = celOn ? (source?._siderealPhaseRad ?? 0.0) : 0.0;
  const rainDamp = Math.max(
    0.25,
    Math.min(1.0, source?._rainCapillaryDamp ?? 1.0),
  );
  const aoStrength = Math.max(
    0.0,
    Math.min(2.0, source?._macroAoStrength ?? 1.0),
  );
  ad[22] =
    aoStrength === 1.0
      ? rainDamp
      : aoStrength <= 0.0
        ? -rainDamp
        : rainDamp + 4.0 * Math.max(1.0, Math.round(aoStrength * 100.0));
  ad[23] = Math.max(
    0.0,
    Math.min(0.08, source?._rainSplashRoughnessBoost ?? 0.0),
  );
  applyStormCouplingToOceanAtmosphere(context, camPos, ad);

  const probe = source?._octSkyProbe;
  const zTint = probe?.zenithTint ?? probe?.zenithColor;
  const hTint = probe?.horizonTint ?? probe?.horizonColor;
  if (
    probe &&
    zTint &&
    hTint &&
    probe.blendWeight > 0.0 &&
    probe.weights.length >= 16
  ) {
    for (let i = 0; i < 16; i++) {
      ad[24 + i] = probe.weights[i];
    }
    ad[40] = zTint[0];
    ad[41] = zTint[1];
    ad[42] = zTint[2];
    ad[43] = Math.max(0.0, Math.min(1.0, probe.blendWeight));
    ad[44] = hTint[0];
    ad[45] = hTint[1];
    ad[46] = hTint[2];
    ad[47] = Math.max(0.0, Math.min(1.0, probe.cloudCoverage));
  } else {
    const sunDir = us?.sunDirectionWC ?? us?.lightDirectionWC;
    const packedLive = packLiveAtmosphericOceanSkyProbe(
      sunDir,
      camPos,
      source?._synopticState?.cloudCoverage ?? 0.0,
      ad,
    );
    if (!packedLive) {
      ad.fill(0.0, 24, 48);
    }
  }
  applyStormLightningToOceanSky(context, camPos, ad);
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
  cache?: OceanCache,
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
  cd[27] = cache?.coastalNightGlowIntensity ?? 0.0;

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
 * floats `48..63` of the ocean uniform staging array. Float `59` is 1 with a
 * captured refraction scene, -1 without one while the camera is above the
 * refraction-capture altitude (see `setOceanAboveRefractionAltitude`) and 0
 * without one otherwise. Float `61` is 1 when the frustum kept the globe's
 * camera-range depth (see `setOceanGlobeDepthKept`).
 */
export function packOceanViewAndRefractionTail(
  us: CesiumUniformState,
  context: WebGPUContext,
  od: Float32Array,
  cache?: Pick<
    OceanCache,
    | "underwaterGodRaysActive"
    | "_submergedDepthM"
    | "coastalSweActive"
    | "coastalSweHalfExtentM"
  >,
): void {
  const view = m4Values(us.view);
  const sliceNF = context._currentFrustumNearFar;
  const hasSliceNF = Boolean(sliceNF && sliceNF.length >= 2);
  const sliceNear = hasSliceNF ? sliceNF![0] : (us.currentFrustum?.x ?? 0.1);
  const sliceFar = hasSliceNF ? sliceNF![1] : (us.currentFrustum?.y ?? 1.0e9);
  const refractionAvailability = context._refractionSceneView
    ? 1.0
    : oceanAboveRefractionAltitude.get(context) === true
      ? -1.0
      : 0.0;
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
  od[59] = refractionAvailability;
  od[60] = globeDepthActive;
  od[61] = oceanGlobeDepthKept.get(context) === true ? 1.0 : 0.0;
  od[62] = cache?.underwaterGodRaysActive
    ? Math.max(cache._submergedDepthM ?? 1.0, 0.1)
    : 0.0;
  od[63] = cache?.coastalSweActive ? (cache.coastalSweHalfExtentM ?? 0.0) : 0.0;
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
  context: OceanDrawContext,
  draw: OceanDrawState = cache,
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
  const liveCloudShadowView = resolveLiveCloudShadowView(context, device, draw);
  const liveGodRaysView = cache.underwaterGodRaysView ?? null;
  const liveCoastalSweView = cache.coastalSweSurfaceView ?? null;
  const liveWakeFieldView = cache.wakeFieldView ?? null;
  const liveHydroFlowBuffer =
    cache.hydroFlowBuffer ?? getPlaceholderHydroFlowBuffer(device);
  const toroidal = resolveOceanToroidalClipmapResources(device, context);
  const probeBind = resolveOceanReflectionProbeBinding(device);
  const oceanBytes = OCEAN_UNIFORM_FLOATS * 4;
  const atmoBytes = OCEAN_ATMO_UNIFORM_FLOATS * 4;

  const makeSlotBindGroup = (
    slotIdx: 0 | 1,
    foamView: GPUTextureView,
  ): GPUBindGroup =>
    device.createBindGroup({
      label: `Ocean render BG [${slotIdx}]`,
      layout: cache.renderBindGroupLayout!,
      entries: [
        { binding: 0, resource: { buffer: draw.cameraUniformBuffer! } },
        {
          binding: 1,
          resource: {
            buffer: draw.oceanUniformBuffer!,
            offset: 0,
            size: oceanBytes,
          },
        },
        { binding: 2, resource: dispView },
        { binding: 3, resource: cache.displacementSampler! },
        { binding: 4, resource: slopeView },
        { binding: 5, resource: liveRefractionView ?? fallback2DView },
        { binding: 6, resource: liveGlobeDepthView ?? fallback2DView },
        { binding: 7, resource: foamView },
        { binding: 8, resource: { buffer: draw.vesselEmitterBuffer! } },
        {
          binding: 9,
          resource: {
            buffer: draw.oceanUniformBuffer!,
            offset: OCEAN_ATMO_BUFFER_OFFSET,
            size: atmoBytes,
          },
        },
        { binding: 10, resource: liveCloudShadowView ?? fallback2DView },
        { binding: 11, resource: liveGodRaysView ?? fallback2DView },
        { binding: 14, resource: liveCoastalSweView ?? fallback2DView },
        { binding: 15, resource: liveWakeFieldView ?? fallback2DView },
        { binding: 16, resource: { buffer: liveHydroFlowBuffer } },
        { binding: 17, resource: { buffer: toroidal.uniformBuffer } },
        { binding: 18, resource: toroidal.clipmapView },
        {
          binding: 19,
          resource: resolveOceanFoamLutResources(device).foamLutView,
        },
        { binding: 20, resource: probeBind.probeView },
        { binding: 21, resource: probeBind.clampSampler },
      ],
    });

  draw.renderBindGroups = [
    makeSlotBindGroup(0, foamView0),
    makeSlotBindGroup(1, foamView1),
  ];
  const foamSlot: 0 | 1 =
    (draw.drawFoamIndex ?? cache.activeFoamIndex) === 1 ? 1 : 0;
  draw.renderBindGroup = draw.renderBindGroups[foamSlot];
  draw._lastRefractionView = liveRefractionView;
  draw._lastGlobeDepthView = liveGlobeDepthView;
  draw._lastCloudShadowView = liveCloudShadowView;
  draw._lastUnderwaterGodRaysView = liveGodRaysView;
  draw._lastCoastalSweView = liveCoastalSweView;
  draw._lastWakeFieldView = liveWakeFieldView;
  draw._lastHydroFlowBuffer = liveHydroFlowBuffer;
  draw._lastToroidalClipmapView = toroidal.liveView;
  draw._lastSkyCloudProbeView = probeBind.probeView;
  return draw.renderBindGroup!;
}

/**
 * Draw-time bind-group resolver invoked inside `WebGPUDrawCommand.execute`
 * after the frustum loop has published the active slice's projection,
 * `_currentFrustumNearFar`, `_globeDepthView`, and `_refractionSceneView`.
 */
export function resolveOceanRenderBindGroup(
  device: GPUDevice,
  cache: OceanCache,
  context: OceanDrawContext,
  draw: OceanDrawState = cache,
): GPUBindGroup {
  const sliceIndex = context._currentFrustumIndex ?? 0;
  const us = context.uniformState;
  const liveRefractionView = context._refractionSceneView ?? null;
  const liveGlobeDepthView = resolveOceanRefractionDepthView(context);
  const liveCloudShadowView = resolveLiveCloudShadowView(context, device, draw);
  const liveGodRaysView = cache.underwaterGodRaysView ?? null;
  const liveCoastalSweView = cache.coastalSweSurfaceView ?? null;
  const liveWakeFieldView = cache.wakeFieldView ?? null;
  const liveHydroFlowBuffer =
    cache.hydroFlowBuffer ?? getPlaceholderHydroFlowBuffer(device);
  const toroidal = resolveOceanToroidalClipmapResources(device, context);
  const probeBind = resolveOceanReflectionProbeBinding(device);
  const foamSlot: 0 | 1 =
    (draw.drawFoamIndex ?? cache.activeFoamIndex) === 1 ? 1 : 0;
  const ad =
    draw.oceanAtmoData ??
    cache.oceanAtmoData ??
    (draw.oceanAtmoData = new Float32Array(OCEAN_ATMO_UNIFORM_FLOATS));
  packOceanAtmosphereUniforms(
    us,
    context,
    draw._atmoSource ?? cache._atmoSource,
    ad,
    device,
    draw,
  );

  if (sliceIndex <= 0) {
    if (us) {
      packOceanCameraUniforms(us, context, draw.cameraUniformData, cache);
      packOceanViewAndRefractionTail(us, context, draw.oceanUniformData, cache);
    }
    writeOceanSlice0UniformsCoalesced(
      device,
      draw,
      us ? draw.cameraUniformData : null,
      draw.oceanUniformData,
      ad,
      true,
    );
    if (
      !draw.renderBindGroups[0] ||
      !draw.renderBindGroups[1] ||
      draw._lastRefractionView !== liveRefractionView ||
      draw._lastGlobeDepthView !== liveGlobeDepthView ||
      draw._lastCloudShadowView !== liveCloudShadowView ||
      draw._lastUnderwaterGodRaysView !== liveGodRaysView ||
      draw._lastCoastalSweView !== liveCoastalSweView ||
      draw._lastWakeFieldView !== liveWakeFieldView ||
      draw._lastHydroFlowBuffer !== liveHydroFlowBuffer ||
      draw._lastToroidalClipmapView !== toroidal.liveView ||
      draw._lastSkyCloudProbeView !== probeBind.probeView
    ) {
      return rebuildOceanRenderBindGroup(device, cache, context, draw);
    }
    draw.renderBindGroup = draw.renderBindGroups[foamSlot];
    return draw.renderBindGroup!;
  }

  if (!draw.sliceSlots) {
    draw.sliceSlots = new Map<number, OceanSliceSlot>();
  }
  let slot = draw.sliceSlots.get(sliceIndex);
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
      cloudShadowView: null,
      godRaysView: null,
      coastalSweView: null,
      wakeFieldView: null,
      hydroFlowBuffer: null,
      toroidalClipmapView: null,
    };
    draw.sliceSlots.set(sliceIndex, slot);
  }

  slot.oceanData.set(draw.oceanUniformData);
  if (us) {
    packOceanCameraUniforms(us, context, slot.cameraData, cache);
    packOceanViewAndRefractionTail(us, context, slot.oceanData, cache);
  } else {
    slot.cameraData.set(draw.cameraUniformData);
  }
  stageFrameBufferWrite(device, slot.cameraUB, 0, slot.cameraData);
  stageFrameBufferWrite(device, slot.oceanUB, 0, slot.oceanData);
  writeOceanSliceAtmosphereUniforms(device, draw, ad);

  if (
    !slot.bindGroups[0] ||
    !slot.bindGroups[1] ||
    slot.refractionView !== liveRefractionView ||
    slot.globeDepthView !== liveGlobeDepthView ||
    slot.cloudShadowView !== liveCloudShadowView ||
    slot.godRaysView !== liveGodRaysView ||
    slot.coastalSweView !== liveCoastalSweView ||
    slot.wakeFieldView !== liveWakeFieldView ||
    slot.hydroFlowBuffer !== liveHydroFlowBuffer ||
    slot.toroidalClipmapView !== toroidal.liveView ||
    slot.skyCloudProbeView !== probeBind.probeView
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
    const atmoBytes = OCEAN_ATMO_UNIFORM_FLOATS * 4;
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
          { binding: 8, resource: { buffer: draw.vesselEmitterBuffer! } },
          {
            binding: 9,
            resource: {
              buffer: draw.oceanUniformBuffer!,
              offset: OCEAN_ATMO_BUFFER_OFFSET,
              size: atmoBytes,
            },
          },
          { binding: 10, resource: liveCloudShadowView ?? fallback2DView },
          { binding: 11, resource: liveGodRaysView ?? fallback2DView },
          { binding: 14, resource: liveCoastalSweView ?? fallback2DView },
          { binding: 15, resource: liveWakeFieldView ?? fallback2DView },
          { binding: 16, resource: { buffer: liveHydroFlowBuffer } },
          { binding: 17, resource: { buffer: toroidal.uniformBuffer } },
          { binding: 18, resource: toroidal.clipmapView },
          {
            binding: 19,
            resource: resolveOceanFoamLutResources(device).foamLutView,
          },
          { binding: 20, resource: probeBind.probeView },
          { binding: 21, resource: probeBind.clampSampler },
        ],
      });
    slot.bindGroups = [makeSliceBG(0, foamView0), makeSliceBG(1, foamView1)];
    slot.refractionView = liveRefractionView;
    slot.globeDepthView = liveGlobeDepthView;
    slot.cloudShadowView = liveCloudShadowView;
    slot.godRaysView = liveGodRaysView;
    slot.coastalSweView = liveCoastalSweView;
    slot.wakeFieldView = liveWakeFieldView;
    slot.hydroFlowBuffer = liveHydroFlowBuffer;
    slot.toroidalClipmapView = toroidal.liveView;
    slot.skyCloudProbeView = probeBind.probeView;
  }

  slot.bindGroup = slot.bindGroups[foamSlot];
  return slot.bindGroup!;
}
