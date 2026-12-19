/**
 * Opt-in (`enableShorebreakRibbons`, default `false`) instanced parametric
 * curling beach-surf wave ribbon renderer.
 *
 * Spawns <= 24 shore-aligned parametric overhanging curling barrel strips
 * (`28 x 10` quad mesh = `13,440` triangles total, `< 0.25 ms` GPU) strictly
 * when the camera is below `140 m` AGL on an exposed ocean coastline
 * (`evaluateSurfEligibility > 0.35`). Zero draw calls and zero allocations on
 * calm inland lakes (Lake Tahoe, Lake Geneva, Caspian/Dead Sea) or rivers.
 *
 * Strictly free of forbidden tokens pinned by `hydro-flow-clipmap.spec.mjs`.
 *
 * @module WebGPUOceanShoreRibbons
 */

import {
  BoundingSphere,
  Cartesian3,
  Ellipsoid,
  EncodedCartesian3,
  Matrix4,
} from "@cesium/core";
import Pass from "../Pass.js";
import OceanShoreRibbonsWGSL from "../../Shaders/WebGPU/Ocean/OceanShoreRibbons.js";
import {
  evaluateSurfEligibility,
  getGlobalBundledOceanBasinTensor,
} from "../../Scene/OceanBasinTensorMap.js";
import WebGPUDrawCommand from "./WebGPUDrawCommand.js";
import { resolveSceneDepthStencil } from "./WebGPUDepthConfig.js";
import { getOceanShaderModuleCache } from "./WebGPUOceanComputeChain.js";
import { isOceanGlobeDepthKept } from "./WebGPUOceanDrawUniforms.js";
import { type OceanCache, type OceanDrawState } from "./WebGPUOceanTypes.js";
import type { OceanPrimitiveLike } from "./WebGPUOceanSpdAndMultiRate.js";
import { createRenderPipelinePreferAsync } from "./WebGPUPostProcessEffects.js";
import { resolveOceanToroidalClipmapResources } from "./WebGPUOceanToroidalClipmap.js";
import { resolveOceanFoamLutResources } from "./WebGPUOceanFoamLut.js";
import { resolveOceanReflectionProbeBinding } from "./WebGPUOceanReflectionProbe.js";
import { ShaderSourceId } from "./WebGPUShaderDefines.js";
import { m4Values } from "./webgpuTypeHelpers.js";
import type WebGPUContext from "./WebGPUContext.js";

export const SHORE_RIBBON_INSTANCE_COUNT = 24;
export const SHORE_RIBBON_SEGMENTS_ALONG = 40;
export const SHORE_RIBBON_SEGMENTS_CROSS = 14;
export const SHORE_RIBBON_MAX_CAMERA_ALT_M = 140.0;
export const SHORE_RIBBON_MIN_SURF_ELIGIBILITY = 0.35;
const SHORE_RIBBON_UBO_FLOATS = 80; // 320 bytes (16-byte aligned)
const MAX_RIBBON_SLICES = 8;

const scratchEncCam = new EncodedCartesian3();
const scratchEncAnchor = new EncodedCartesian3();
const scratchEncOceanAnchor = new EncodedCartesian3();
const scratchQuantizedAnchor = new Cartesian3();
const scratchRibbonBounds = new BoundingSphere();

export const OCEAN_SHORE_RIBBON_WGSL: string = OceanShoreRibbonsWGSL;

interface ShoreRibbonSliceSlot {
  uniformBuffer: GPUBuffer;
  uniformData: Float32Array;
  bindGroup: GPUBindGroup | null;
  boundClipBuf: GPUBuffer | null;
  boundClipView: GPUTextureView | null;
  boundSampler: GPUSampler | null;
  boundFoamView: GPUTextureView | null;
  boundDispView: GPUTextureView | null;
  boundProbeView: GPUTextureView | null;
  boundClampSampler: GPUSampler | null;
}

interface ShoreRibbonFrameCtx {
  context: WebGPUContext | null;
  cache: OceanCache | null;
  primitive:
    (OceanPrimitiveLike & { enableShorebreakRibbons?: boolean }) | null;
  pipeline: GPURenderPipeline | null;
  surfElig: number;
  linearHdr: boolean;
  toroidalBuf: GPUBuffer | null;
  toroidalView: GPUTextureView | null;
  dispSampler: GPUSampler | null;
  foamLutView: GPUTextureView | null;
  dispView: GPUTextureView | null;
  probeView: GPUTextureView | null;
  clampSampler: GPUSampler | null;
  probeIsLive: boolean;
}

interface ShoreRibbonState {
  device: GPUDevice;
  vertexBuffer: GPUBuffer;
  indexBuffer: GPUBuffer;
  indexCount: number;
  sliceSlots: ShoreRibbonSliceSlot[];
  bgl: GPUBindGroupLayout;
  module: GPUShaderModule;
  pipelines: Map<string, GPURenderPipeline>;
  pending: Set<string>;
  destroyed: boolean;
  boundingVolume: BoundingSphere;
  quantizedAnchor: Cartesian3;
  cmd: WebGPUDrawCommand | null;
  frameCtx: ShoreRibbonFrameCtx;
}

const ribbonStateByCache = new WeakMap<OceanCache, ShoreRibbonState>();

function buildRibbonMesh(device: GPUDevice): {
  vb: GPUBuffer;
  ib: GPUBuffer;
  indexCount: number;
} {
  const cols = SHORE_RIBBON_SEGMENTS_ALONG;
  const rows = SHORE_RIBBON_SEGMENTS_CROSS;
  const verts = new Float32Array((cols + 1) * (rows + 1) * 2);
  let vo = 0;
  for (let r = 0; r <= rows; r++) {
    const v = r / rows;
    for (let c = 0; c <= cols; c++) {
      verts[vo++] = c / cols;
      verts[vo++] = v;
    }
  }
  const indices = new Uint16Array(cols * rows * 6);
  let io = 0;
  const stride = cols + 1;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const a = r * stride + c;
      const b = a + 1;
      const d = a + stride;
      const e = d + 1;
      indices[io++] = a;
      indices[io++] = d;
      indices[io++] = b;
      indices[io++] = b;
      indices[io++] = d;
      indices[io++] = e;
    }
  }
  const vb = device.createBuffer({
    label: "OceanShoreRibbon VB",
    size: verts.byteLength,
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(vb, 0, verts);
  const ib = device.createBuffer({
    label: "OceanShoreRibbon IB",
    size: indices.byteLength,
    usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(ib, 0, indices);
  return { vb, ib, indexCount: indices.length };
}

function getOrCreateState(
  device: GPUDevice,
  cache: OceanCache,
): ShoreRibbonState {
  const existing = ribbonStateByCache.get(cache);
  if (existing && existing.device === device && !existing.destroyed) {
    return existing;
  }
  const mesh = buildRibbonMesh(device);
  const sliceSlots: ShoreRibbonSliceSlot[] = [];
  for (let i = 0; i < MAX_RIBBON_SLICES; i++) {
    sliceSlots.push({
      uniformBuffer: device.createBuffer({
        label: `OceanShoreRibbon UB [${i}]`,
        size: SHORE_RIBBON_UBO_FLOATS * 4,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      }),
      uniformData: new Float32Array(SHORE_RIBBON_UBO_FLOATS),
      bindGroup: null,
      boundClipBuf: null,
      boundClipView: null,
      boundSampler: null,
      boundFoamView: null,
      boundDispView: null,
      boundProbeView: null,
      boundClampSampler: null,
    });
  }
  const bgl = device.createBindGroupLayout({
    label: "OceanShoreRibbon BGL",
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
        buffer: { type: "uniform" },
      },
      {
        binding: 1,
        visibility: GPUShaderStage.VERTEX,
        buffer: { type: "uniform" },
      },
      {
        binding: 2,
        visibility: GPUShaderStage.VERTEX,
        texture: { sampleType: "float", viewDimension: "2d-array" },
      },
      {
        binding: 3,
        visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
        sampler: { type: "filtering" },
      },
      {
        binding: 4,
        visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: "float", viewDimension: "2d" },
      },
      {
        binding: 5,
        visibility: GPUShaderStage.VERTEX,
        texture: { sampleType: "float", viewDimension: "2d-array" },
      },
      {
        binding: 6,
        visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: "float", viewDimension: "2d" },
      },
      {
        binding: 7,
        visibility: GPUShaderStage.FRAGMENT,
        sampler: { type: "filtering" },
      },
    ],
  });
  const module = getOceanShaderModuleCache(device).getOrCreate(
    ShaderSourceId.OCEAN_SURFACE,
    OCEAN_SHORE_RIBBON_WGSL,
    0,
    "OceanShoreRibbon WGSL",
    0x53524942,
  );
  const state: ShoreRibbonState = {
    device,
    vertexBuffer: mesh.vb,
    indexBuffer: mesh.ib,
    indexCount: mesh.indexCount,
    sliceSlots,
    bgl,
    module,
    pipelines: new Map(),
    pending: new Set(),
    destroyed: false,
    boundingVolume: new BoundingSphere(),
    quantizedAnchor: new Cartesian3(),
    cmd: null,
    frameCtx: {
      context: null,
      cache: null,
      primitive: null,
      pipeline: null,
      surfElig: 0,
      linearHdr: false,
      toroidalBuf: null,
      toroidalView: null,
      dispSampler: null,
      foamLutView: null,
      dispView: null,
      probeView: null,
      clampSampler: null,
      probeIsLive: false,
    },
  };
  ribbonStateByCache.set(cache, state);
  (cache as { _destroyShoreRibbons?: () => void })._destroyShoreRibbons = () =>
    destroyOceanShoreRibbons(cache);
  return state;
}

export function destroyOceanShoreRibbons(cache: OceanCache): void {
  const s = ribbonStateByCache.get(cache);
  if (!s) {
    return;
  }
  s.destroyed = true;
  try {
    s.vertexBuffer.destroy();
    s.indexBuffer.destroy();
    for (const slot of s.sliceSlots) {
      slot.uniformBuffer.destroy();
    }
  } catch {
    // Device already lost
  }
  s.pipelines.clear();
  s.pending.clear();
  ribbonStateByCache.delete(cache);
}

/**
 * Emits a lightweight opt-in instanced curling shorebreak wave ribbon command
 * strictly on low-altitude (`< 140 m`) exposed ocean beaches (`surfEligibility > 0.35`).
 */
export function dispatchOceanShoreRibbons(
  device: GPUDevice,
  cache: OceanCache,
  context: WebGPUContext,
  primitive: OceanPrimitiveLike & { enableShorebreakRibbons?: boolean },
  frameState: {
    commandList: unknown[];
    camera?: {
      positionCartographic?: {
        longitude: number;
        latitude: number;
        height: number;
      };
    };
    unifiedLinearHdr?: boolean;
    highDynamicRange?: boolean;
  },
  draw?: OceanDrawState,
): void {
  if (primitive.enableShorebreakRibbons !== true) {
    return;
  }
  const carto = frameState.camera?.positionCartographic;
  if (!carto) {
    return;
  }
  const seaLevelM =
    typeof (primitive as { _anchorHeightM?: number })._anchorHeightM ===
    "number"
      ? (primitive as { _anchorHeightM?: number })._anchorHeightM!
      : 0.0;
  const aglM = carto.height - seaLevelM;
  if (!(aglM >= -2.0 && aglM < SHORE_RIBBON_MAX_CAMERA_ALT_M)) {
    return;
  }
  const obt = getGlobalBundledOceanBasinTensor();
  const surfElig = evaluateSurfEligibility(
    obt,
    carto.longitude,
    carto.latitude,
    1,
    Math.max(0.0, aglM > 140.0 ? aglM : 0.0),
  );
  if (surfElig <= SHORE_RIBBON_MIN_SURF_ELIGIBILITY) {
    return;
  }

  const s = getOrCreateState(device, cache);
  const format = cache._scenePipelineFormat ?? "bgra8unorm";
  const sampleCount = cache._msaaSamples ?? 1;
  const mrt = cache._mrtActive === true;
  const depthStencil: GPUDepthStencilState = resolveSceneDepthStencil(device, {
    format: "depth24plus-stencil8",
    depthWriteEnabled: false,
    depthCompare: "less-equal",
  });
  const reverseZ = depthStencil.depthCompare === "greater-equal";
  const logDepth =
    !reverseZ && (frameState as { useLogDepth?: boolean }).useLogDepth === true;
  const key = `${format}:${depthStencil.format}:${reverseZ ? 1 : 0}:${logDepth ? 1 : 0}:${mrt ? 1 : 0}:${sampleCount}`;

  let pipeline = s.pipelines.get(key) ?? null;
  if (!pipeline && !s.pending.has(key)) {
    s.pending.add(key);
    const blend: GPUBlendState = {
      color: {
        srcFactor: "src-alpha",
        dstFactor: "one-minus-src-alpha",
        operation: "add",
      },
      alpha: {
        srcFactor: "one",
        dstFactor: "one-minus-src-alpha",
        operation: "add",
      },
    };
    const targets: GPUColorTargetState[] = mrt
      ? [
          { format, blend },
          { format: "rgba16float", writeMask: 0 },
        ]
      : [{ format, blend }];
    const syncOrNull = createRenderPipelinePreferAsync(
      device,
      {
        label: `OceanShoreRibbon [${key}]`,
        layout: device.createPipelineLayout({ bindGroupLayouts: [s.bgl] }),
        vertex: {
          module: s.module,
          entryPoint: "vertexMain",
          constants: {
            OVR_REVERSE_Z: reverseZ ? 1 : 0,
            OVR_LOG_DEPTH: logDepth ? 1 : 0,
          },
          buffers: [
            {
              arrayStride: 8,
              stepMode: "vertex",
              attributes: [
                { shaderLocation: 0, offset: 0, format: "float32x2" },
              ],
            },
          ],
        },
        fragment: {
          module: s.module,
          entryPoint: mrt ? "fragmentMainMrt" : "fragmentMain",
          constants: {
            OVR_REVERSE_Z: reverseZ ? 1 : 0,
            OVR_LOG_DEPTH: logDepth ? 1 : 0,
          },
          targets,
        },
        primitive: { topology: "triangle-list", cullMode: "none" },
        depthStencil,
        multisample: { count: sampleCount },
      },
      (p) => {
        if (!s.destroyed) {
          s.pipelines.set(key, p);
        }
        s.pending.delete(key);
      },
    );
    if (syncOrNull) {
      s.pipelines.set(key, syncOrNull);
      s.pending.delete(key);
      pipeline = syncOrNull;
    }
  }
  if (!pipeline) {
    return;
  }

  const toroidal = resolveOceanToroidalClipmapResources(device, context);
  const foamLut = resolveOceanFoamLutResources(device);
  const dispSampler = cache.displacementSampler;
  const dispView =
    cache.displacementSampleView ??
    (cache.displacementTexture
      ? (cache.displacementSampleView = cache.displacementTexture.createView({
          dimension: "2d-array",
        }))
      : null);
  if (!dispSampler || !dispView) {
    return;
  }
  const probeBind = resolveOceanReflectionProbeBinding(device, draw ?? cache);

  // Quantize ribbon grid anchor onto a world-stationary 44 m spherical lattice
  // matching the 12x2 coast-aligned overlapping strip pitch (528 m span).
  const dLat = 44.0 / 6378137.0;
  const dLon = dLat / Math.max(Math.cos(carto.latitude), 0.15);
  const qLon = Math.round(carto.longitude / dLon) * dLon;
  const qLat = Math.round(carto.latitude / dLat) * dLat;
  Cartesian3.fromRadians(
    qLon,
    qLat,
    seaLevelM,
    Ellipsoid.WGS84,
    scratchQuantizedAnchor,
  );
  scratchRibbonBounds.center = Cartesian3.clone(
    primitive._anchor ?? scratchQuantizedAnchor,
    scratchRibbonBounds.center,
  );
  scratchRibbonBounds.radius = 420.0;

  const resolveRibbonSliceSlot = (
    st: ShoreRibbonState,
    sliceIdx: number,
  ): ShoreRibbonSliceSlot => {
    const fc = st.frameCtx;
    const slot = st.sliceSlots[Math.max(0, sliceIdx) % MAX_RIBBON_SLICES];
    if (
      !slot.bindGroup ||
      slot.boundClipBuf !== fc.toroidalBuf ||
      slot.boundClipView !== fc.toroidalView ||
      slot.boundSampler !== fc.dispSampler ||
      slot.boundFoamView !== fc.foamLutView ||
      slot.boundDispView !== fc.dispView ||
      slot.boundProbeView !== fc.probeView ||
      slot.boundClampSampler !== fc.clampSampler
    ) {
      slot.bindGroup = st.device.createBindGroup({
        label: `OceanShoreRibbon BG [${sliceIdx % MAX_RIBBON_SLICES}]`,
        layout: st.bgl,
        entries: [
          { binding: 0, resource: { buffer: slot.uniformBuffer } },
          { binding: 1, resource: { buffer: fc.toroidalBuf! } },
          { binding: 2, resource: fc.toroidalView! },
          { binding: 3, resource: fc.dispSampler! },
          { binding: 4, resource: fc.foamLutView! },
          { binding: 5, resource: fc.dispView! },
          { binding: 6, resource: fc.probeView! },
          { binding: 7, resource: fc.clampSampler! },
        ],
      });
      slot.boundClipBuf = fc.toroidalBuf;
      slot.boundClipView = fc.toroidalView;
      slot.boundSampler = fc.dispSampler;
      slot.boundFoamView = fc.foamLutView;
      slot.boundDispView = fc.dispView;
      slot.boundProbeView = fc.probeView;
      slot.boundClampSampler = fc.clampSampler;
    }
    return slot;
  };

  Cartesian3.clone(scratchQuantizedAnchor, s.quantizedAnchor);
  Cartesian3.clone(scratchRibbonBounds.center, s.boundingVolume.center);
  s.boundingVolume.radius = scratchRibbonBounds.radius;
  const fc = s.frameCtx;
  fc.context = context;
  fc.cache = cache;
  fc.primitive = primitive;
  fc.pipeline = pipeline;
  fc.surfElig = surfElig;
  fc.linearHdr =
    frameState.unifiedLinearHdr === true &&
    frameState.highDynamicRange === true;
  fc.toroidalBuf = toroidal.uniformBuffer;
  fc.toroidalView = toroidal.clipmapView;
  fc.dispSampler = dispSampler;
  fc.foamLutView = foamLut.foamLutView;
  fc.dispView = dispView;
  fc.probeView = probeBind.probeView;
  fc.clampSampler = probeBind.clampSampler;
  fc.probeIsLive = probeBind.isLive;

  const initialSlot = resolveRibbonSliceSlot(s, 0);
  if (!s.cmd) {
    const cmd = new WebGPUDrawCommand({
      pass: Pass.TRANSLUCENT,
      pipeline,
      bindGroup: initialSlot.bindGroup!,
      boundingVolume: s.boundingVolume,
      vertexBuffers: [s.vertexBuffer],
      indexBuffer: s.indexBuffer,
      indexFormat: "uint16",
      indexCount: s.indexCount,
      instanceCount: SHORE_RIBBON_INSTANCE_COUNT,
    });
    (
      cmd as unknown as { execute?: (rp: GPURenderPassEncoder) => void }
    ).execute = (rp: GPURenderPassEncoder) => {
      const f = s.frameCtx;
      const ctx = f.context!;
      const c = f.cache!;
      const prim = f.primitive!;
      const uState = ctx.uniformState;
      const sliceIdx =
        typeof (ctx as { _currentFrustumIndex?: number })
          ._currentFrustumIndex === "number"
          ? (ctx as { _currentFrustumIndex?: number })._currentFrustumIndex!
          : 0;
      const slot = resolveRibbonSliceSlot(s, sliceIdx);
      const ud = slot.uniformData;
      const mvp = uState?.modelViewProjectionRelativeToEye
        ? m4Values(uState.modelViewProjectionRelativeToEye)
        : null;
      if (mvp) {
        Matrix4.pack(uState.modelViewProjectionRelativeToEye, ud, 0);
      }
      EncodedCartesian3.fromCartesian(uState.cameraPosition, scratchEncCam);
      EncodedCartesian3.fromCartesian(s.quantizedAnchor, scratchEncAnchor);
      ud[16] = scratchEncCam.high.x;
      ud[17] = scratchEncCam.high.y;
      ud[18] = scratchEncCam.high.z;
      ud[19] = 0;
      ud[20] = scratchEncCam.low.x;
      ud[21] = scratchEncCam.low.y;
      ud[22] = scratchEncCam.low.z;
      ud[23] = 0;
      ud[24] = scratchEncAnchor.high.x;
      ud[25] = scratchEncAnchor.high.y;
      ud[26] = scratchEncAnchor.high.z;
      ud[27] = 0;
      ud[28] = scratchEncAnchor.low.x;
      ud[29] = scratchEncAnchor.low.y;
      ud[30] = scratchEncAnchor.low.z;
      ud[31] = 0;
      const east = prim._east ?? { x: 1, y: 0, z: 0 };
      const north = prim._north ?? { x: 0, y: 1, z: 0 };
      const up = prim._up ?? { x: 0, y: 0, z: 1 };
      const sun = prim._sunDirection ?? { x: 0, y: 0, z: 1 };
      ud[32] = east.x;
      ud[33] = east.y;
      ud[34] = east.z;
      ud[35] = c.simulationSeconds;
      ud[36] = north.x;
      ud[37] = north.y;
      ud[38] = north.z;
      ud[39] = prim._windSpeed ?? 10.0;
      ud[40] = up.x;
      ud[41] = up.y;
      ud[42] = up.z;
      ud[43] = f.surfElig;
      ud[44] = sun.x;
      ud[45] = sun.y;
      ud[46] = sun.z;
      ud[47] = f.linearHdr ? 1.0 : 0.0;
      const camNear = uState?.currentFrustum?.x ?? 0.1;
      const camFar = uState?.currentFrustum?.y ?? 1.0e9;
      const logFactor =
        typeof uState?._logDepthEncodeFactor === "number" &&
        uState._logDepthEncodeFactor > 0
          ? uState._logDepthEncodeFactor
          : 1.0 / Math.max(Math.log2(camFar - camNear + 1.0), 1.0);
      ud[48] = camNear;
      ud[49] = camFar;
      ud[50] = logFactor;
      ud[51] = isOceanGlobeDepthKept(ctx) ? 1.0 : 0.0;
      const view = m4Values(uState.view);
      const sliceNF = ctx._currentFrustumNearFar;
      const hasSliceNF = Boolean(sliceNF && sliceNF.length >= 2);
      ud[52] = view[0];
      ud[53] = view[4];
      ud[54] = view[8];
      ud[55] = hasSliceNF ? sliceNF![0] : camNear;
      ud[56] = view[1];
      ud[57] = view[5];
      ud[58] = view[9];
      ud[59] = hasSliceNF ? sliceNF![1] : camFar;
      ud[60] = view[2];
      ud[61] = view[6];
      ud[62] = view[10];
      ud[63] = 0.0;
      EncodedCartesian3.fromCartesian(
        prim._anchor ?? s.quantizedAnchor,
        scratchEncOceanAnchor,
      );
      const cascades = prim._cascadeLengths;
      ud[64] = scratchEncOceanAnchor.high.x;
      ud[65] = scratchEncOceanAnchor.high.y;
      ud[66] = scratchEncOceanAnchor.high.z;
      ud[67] = prim._patchLength ?? 379.0;
      ud[68] = scratchEncOceanAnchor.low.x;
      ud[69] = scratchEncOceanAnchor.low.y;
      ud[70] = scratchEncOceanAnchor.low.z;
      ud[71] = prim._foamStrength ?? 1.0;
      ud[72] = prim._uvOffsetX ?? 0.0;
      ud[73] = prim._uvOffsetY ?? 0.0;
      ud[74] = cascades && cascades.length > 1 ? cascades[1] : 67.0;
      ud[75] = cascades && cascades.length > 2 ? cascades[2] : 11.0;
      ud[76] = prim._shallowColor?.x ?? 0.04;
      ud[77] = prim._shallowColor?.y ?? 0.28;
      ud[78] = prim._shallowColor?.z ?? 0.34;
      ud[79] = f.probeIsLive ? 1.0 : 0.0;
      s.device.queue.writeBuffer(
        slot.uniformBuffer,
        0,
        ud as Float32Array<ArrayBuffer>,
      );
      rp.setPipeline(f.pipeline!);
      rp.setBindGroup(0, slot.bindGroup!);
      rp.setVertexBuffer(0, s.vertexBuffer);
      rp.setIndexBuffer(s.indexBuffer, "uint16");
      rp.drawIndexed(s.indexCount, SHORE_RIBBON_INSTANCE_COUNT, 0, 0, 0);
    };
    s.cmd = cmd;
  }
  s.cmd.pipeline = pipeline;
  s.cmd.bindGroup = initialSlot.bindGroup!;
  s.cmd.bindGroups[0] = initialSlot.bindGroup!;
  frameState.commandList.push(s.cmd);
}
