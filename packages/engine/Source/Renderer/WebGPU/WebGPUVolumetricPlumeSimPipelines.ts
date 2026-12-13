/// <reference types="@webgpu/types" />
/**
 * Pipeline, 3D texture, and bind-group lifecycle helper for `VolumetricPlumePrimitive`
 * (MacCormack advection, curl vorticity confinement, Red-Black SOR pressure projection).
 *
 * Strictly `< 500` lines; extracted from `WebGPUVolumetricPlumeRenderer.ts` per
 * `CLAUDE.md` file-size discipline (`Eomer-P0-3`, `Eomer-P1-3`).
 *
 * @module WebGPUVolumetricPlumeSimPipelines
 */

import PlumeFluidSimWGSL from "../../Shaders/WebGPU/Compute/PlumeFluidSim.js";
import VolumetricPlumeRaymarchWGSL from "../../Shaders/WebGPU/Primitive/VolumetricPlumeRaymarch.js";
import {
  makeBindGroupLayout,
  sampler,
  storageTexture,
  texture,
  uniformBuffer,
  Stage,
} from "./WebGPUBindGroupLayoutHelpers.js";

export const PLUME_UNIT_CUBE_VERTS = new Float32Array([
  -1, -1, -1, 1, -1, -1, 1, 1, -1, -1, 1, -1, -1, -1, 1, 1, -1, 1, 1, 1, 1, -1,
  1, 1,
]);

export const PLUME_UNIT_CUBE_INDICES = new Uint16Array([
  0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 1, 2, 6, 1, 6, 5, 2, 3,
  7, 2, 7, 6, 3, 0, 4, 3, 4, 7,
]);

export interface PlumeGpuState {
  device: GPUDevice;
  dims: readonly [number, number, number];
  // 2x scalar/velocity ping-pong pairs + 1 MacCormack temporary scalar field
  velFields: [GPUTexture, GPUTexture];
  velViews: [GPUTextureView, GPUTextureView];
  scalarFields: [GPUTexture, GPUTexture];
  scalarViews: [GPUTextureView, GPUTextureView];
  tempVelField: GPUTexture;
  tempVelView: GPUTextureView;
  tempScalarField: GPUTexture;
  tempScalarView: GPUTextureView;
  pingIndex: 0 | 1;
  fieldSampler: GPUSampler;
  vertexBuffer: GPUBuffer;
  indexBuffer: GPUBuffer;
  stageUBOs: GPUBuffer[];
  stageScratch: Float32Array;
  renderUBO: GPUBuffer;
  renderData: Float32Array;
  simBGL: GPUBindGroupLayout;
  renderBGL: GPUBindGroupLayout;
  advectFwdPipeline: GPUComputePipeline;
  advectMcPipeline: GPUComputePipeline;
  vorticityDivPipeline: GPUComputePipeline;
  pressureSorPipeline: GPUComputePipeline;
  projectVelPipeline: GPUComputePipeline;
  // Indexed [pingIndex][stepSlot] for 0-allocation per-frame dispatch
  stepBindGroups: [GPUBindGroup[], GPUBindGroup[]];
  renderModule: GPUShaderModule;
  renderPipelines: Map<string, GPURenderPipeline>;
  renderBindGroups: [GPUBindGroup, GPUBindGroup];
  computeDispatches: number;
  drawCalls: number;
}

const TEX_USAGE_3D =
  typeof GPUTextureUsage !== "undefined"
    ? GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING
    : 12;
const BUF_USAGE_VERTEX =
  typeof GPUBufferUsage !== "undefined"
    ? GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST
    : 0x28;
const BUF_USAGE_INDEX =
  typeof GPUBufferUsage !== "undefined"
    ? GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST
    : 0x18;
const BUF_USAGE_UNIFORM =
  typeof GPUBufferUsage !== "undefined"
    ? GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    : 0x48;

// 10 compute stages per step: advFwd, advMc, vortDiv, 6 SOR passes, project
export const PLUME_STAGE_COUNT = 10;

export function buildPlumeGpuState(
  device: GPUDevice,
  dims: readonly [number, number, number],
): PlumeGpuState {
  const make3d = (label: string) =>
    device.createTexture({
      label,
      size: [dims[0], dims[1], dims[2]],
      dimension: "3d",
      format: "rgba16float",
      usage: TEX_USAGE_3D,
    });

  const v0Tex = make3d("VolumetricPlume Vel 0");
  const v1Tex = make3d("VolumetricPlume Vel 1");
  const s0Tex = make3d("VolumetricPlume Scalar 0");
  const s1Tex = make3d("VolumetricPlume Scalar 1");
  const tvTex = make3d("VolumetricPlume TempVel");
  const tsTex = make3d("VolumetricPlume TempScalar");

  const v0 = v0Tex.createView({ dimension: "3d" });
  const v1 = v1Tex.createView({ dimension: "3d" });
  const s0 = s0Tex.createView({ dimension: "3d" });
  const s1 = s1Tex.createView({ dimension: "3d" });
  const tv = tvTex.createView({ dimension: "3d" });
  const ts = tsTex.createView({ dimension: "3d" });

  const fieldSampler = device.createSampler({
    label: "VolumetricPlume LinearClamp",
    magFilter: "linear",
    minFilter: "linear",
    addressModeU: "clamp-to-edge",
    addressModeV: "clamp-to-edge",
    addressModeW: "clamp-to-edge",
  });

  const vertexBuffer = device.createBuffer({
    label: "VolumetricPlume UnitCube VB",
    size: PLUME_UNIT_CUBE_VERTS.byteLength,
    usage: BUF_USAGE_VERTEX,
  });
  device.queue.writeBuffer(vertexBuffer, 0, PLUME_UNIT_CUBE_VERTS);

  const indexBuffer = device.createBuffer({
    label: "VolumetricPlume UnitCube IB",
    size: PLUME_UNIT_CUBE_INDICES.byteLength,
    usage: BUF_USAGE_INDEX,
  });
  device.queue.writeBuffer(indexBuffer, 0, PLUME_UNIT_CUBE_INDICES);

  const stageUBOs: GPUBuffer[] = [];
  for (let i = 0; i < PLUME_STAGE_COUNT; i++) {
    stageUBOs.push(
      device.createBuffer({
        label: `VolumetricPlume StageUBO ${i}`,
        size: 80,
        usage: BUF_USAGE_UNIFORM,
      }),
    );
  }
  const renderUBO = device.createBuffer({
    label: "VolumetricPlume Render UBO",
    size: 160,
    usage: BUF_USAGE_UNIFORM,
  });

  const simBGL = makeBindGroupLayout(device, "VolumetricPlume Sim BGL", [
    uniformBuffer(0, Stage.COMPUTE, { minBindingSize: 80 }),
    texture(1, Stage.COMPUTE, { sampleType: "float", viewDimension: "3d" }),
    texture(2, Stage.COMPUTE, { sampleType: "float", viewDimension: "3d" }),
    texture(3, Stage.COMPUTE, { sampleType: "float", viewDimension: "3d" }),
    storageTexture(4, Stage.COMPUTE, "rgba16float", { viewDimension: "3d" }),
    storageTexture(5, Stage.COMPUTE, "rgba16float", { viewDimension: "3d" }),
    sampler(6, Stage.COMPUTE, "filtering"),
  ]);
  const renderBGL = makeBindGroupLayout(device, "VolumetricPlume Render BGL", [
    uniformBuffer(0, Stage.VERTEX_FRAGMENT, { minBindingSize: 160 }),
    texture(1, Stage.FRAGMENT, { sampleType: "float", viewDimension: "3d" }),
    sampler(2, Stage.FRAGMENT, "filtering"),
  ]);

  const simModule = device.createShaderModule({
    label: "PlumeFluidSim.wgsl",
    code: PlumeFluidSimWGSL,
  });
  const simPL = device.createPipelineLayout({
    label: "VolumetricPlume Sim PL",
    bindGroupLayouts: [simBGL],
  });
  const mkCompute = (entryPoint: string) =>
    device.createComputePipeline({
      label: `VolumetricPlume_${entryPoint}`,
      layout: simPL,
      compute: { module: simModule, entryPoint },
    });

  const advectFwdPipeline = mkCompute("advectForward");
  const advectMcPipeline = mkCompute("advectMacCormack");
  const vorticityDivPipeline = mkCompute("forcesAndVorticity");
  const pressureSorPipeline = mkCompute("pressureSorPass");
  const projectVelPipeline = mkCompute("projectVelocity");

  const renderModule = device.createShaderModule({
    label: "VolumetricPlumeRaymarch.wgsl",
    code: VolumetricPlumeRaymarchWGSL,
  });

  const mkSimBG = (
    ubo: GPUBuffer,
    velIn: GPUTextureView,
    scalarIn: GPUTextureView,
    auxIn: GPUTextureView,
    velOut: GPUTextureView,
    scalarOut: GPUTextureView,
  ) =>
    device.createBindGroup({
      layout: simBGL,
      entries: [
        { binding: 0, resource: { buffer: ubo } },
        { binding: 1, resource: velIn },
        { binding: 2, resource: scalarIn },
        { binding: 3, resource: auxIn },
        { binding: 4, resource: velOut },
        { binding: 5, resource: scalarOut },
        { binding: 6, resource: fieldSampler },
      ],
    });

  // For pingIndex p in {0, 1}: cur = A (0) or B (1), next = 1 - p
  const buildStageBGs = (p: 0 | 1): GPUBindGroup[] => {
    const vCur = p === 0 ? v0 : v1;
    const sCur = p === 0 ? s0 : s1;
    const vNxt = p === 0 ? v1 : v0;
    const sNxt = p === 0 ? s1 : s0;
    // Stage 0: advFwd (cur -> tmp)
    // Stage 1: advMc  (cur, tmp -> nxt)
    // Stage 2: vortDiv (nxt -> cur)
    // Stages 3..8: Red-Black SOR 6 passes (cur -> nxt -> cur -> nxt -> cur -> nxt -> cur)
    // Stage 9: projectVelocity (cur -> nxt), so final field sits in nxt (index 1 - p)!
    const list: GPUBindGroup[] = [
      mkSimBG(stageUBOs[0], vCur, sCur, sCur, tv, ts),
      mkSimBG(stageUBOs[1], vCur, sCur, ts, vNxt, sNxt),
      mkSimBG(stageUBOs[2], vNxt, sNxt, tv, vCur, sCur),
    ];
    let pSrcS = sCur;
    let pDstS = sNxt;
    for (let s = 3; s <= 8; s++) {
      list.push(mkSimBG(stageUBOs[s], vCur, pSrcS, tv, vNxt, pDstS));
      const tmp = pSrcS;
      pSrcS = pDstS;
      pDstS = tmp;
    }
    // After 6 toggles (even), result of SOR lies in sCur; project reads (vCur, sCur) -> writes (vNxt, sNxt).
    list.push(mkSimBG(stageUBOs[9], vCur, sCur, ts, vNxt, sNxt));
    return list;
  };

  const renderBindGroups: [GPUBindGroup, GPUBindGroup] = [
    device.createBindGroup({
      layout: renderBGL,
      entries: [
        { binding: 0, resource: { buffer: renderUBO } },
        { binding: 1, resource: s0 },
        { binding: 2, resource: fieldSampler },
      ],
    }),
    device.createBindGroup({
      layout: renderBGL,
      entries: [
        { binding: 0, resource: { buffer: renderUBO } },
        { binding: 1, resource: s1 },
        { binding: 2, resource: fieldSampler },
      ],
    }),
  ];

  return {
    device,
    dims,
    velFields: [v0Tex, v1Tex],
    velViews: [v0, v1],
    scalarFields: [s0Tex, s1Tex],
    scalarViews: [s0, s1],
    tempVelField: tvTex,
    tempVelView: tv,
    tempScalarField: tsTex,
    tempScalarView: ts,
    pingIndex: 0,
    fieldSampler,
    vertexBuffer,
    indexBuffer,
    stageUBOs,
    stageScratch: new Float32Array(20),
    renderUBO,
    renderData: new Float32Array(40),
    simBGL,
    renderBGL,
    advectFwdPipeline,
    advectMcPipeline,
    vorticityDivPipeline,
    pressureSorPipeline,
    projectVelPipeline,
    stepBindGroups: [buildStageBGs(0), buildStageBGs(1)],
    renderModule,
    renderPipelines: new Map(),
    renderBindGroups,
    computeDispatches: 0,
    drawCalls: 0,
  };
}

export function destroyPlumeGpuState(s: PlumeGpuState): void {
  s.velFields[0].destroy();
  s.velFields[1].destroy();
  s.scalarFields[0].destroy();
  s.scalarFields[1].destroy();
  s.tempVelField.destroy();
  s.tempScalarField.destroy();
  s.vertexBuffer.destroy();
  s.indexBuffer.destroy();
  for (const ubo of s.stageUBOs) {
    ubo.destroy();
  }
  s.renderUBO.destroy();
}
