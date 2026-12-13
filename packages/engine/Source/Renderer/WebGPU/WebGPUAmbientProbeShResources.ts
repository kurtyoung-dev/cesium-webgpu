/// <reference types="@webgpu/types" />
/**
 * Pipeline, 7-texture 9-coefficient SH-L2 clipmap, and bind-group lifecycle
 * helper for `AmbientProbeVolume`.
 *
 * Keeps core-WebGPU compliance: `relightL0L1` binds 3 `rgba16float` storage
 * textures and `relightL2` binds 4 (`<= 4` per stage), using `[gridSize, gridSize, halfZ]`
 * dimensions matching local ENU Up-axis coordinates (`Eomer-P0-3`, `Eomer-P1-4`).
 *
 * @module WebGPUAmbientProbeShResources
 */

import AmbientProbeRelightWGSL from "../../Shaders/WebGPU/Compute/AmbientProbeRelight.js";
import AmbientProbeApplyWGSL from "../../Shaders/WebGPU/Primitive/AmbientProbeApply.js";
import {
  makeBindGroupLayout,
  sampler,
  storageTexture,
  texture,
  uniformBuffer,
  Stage,
} from "./WebGPUBindGroupLayoutHelpers.js";

export const PROBE_UNIT_CUBE_VERTS = new Float32Array([
  -1, -1, -1, 1, -1, -1, 1, 1, -1, -1, 1, -1, -1, -1, 1, 1, -1, 1, 1, 1, 1, -1,
  1, 1,
]);

export const PROBE_UNIT_CUBE_INDICES = new Uint16Array([
  0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 1, 2, 6, 1, 6, 5, 2, 3,
  7, 2, 7, 6, 3, 0, 4, 3, 4, 7,
]);

export const SH_TEXTURE_COUNT = 7;

export interface ProbeGpuState {
  device: GPUDevice;
  gridSize: number;
  halfZ: number;
  // Two ping-pong sets of 7 rgba16float 3D textures encoding 9 RGB SH-L2 coeffs + skyVis/occ
  texturesA: GPUTexture[];
  texturesB: GPUTexture[];
  viewsA: GPUTextureView[];
  viewsB: GPUTextureView[];
  pingIndex: 0 | 1;
  probeSampler: GPUSampler;
  vertexBuffer: GPUBuffer;
  indexBuffer: GPUBuffer;
  relightUBO: GPUBuffer;
  applyUBO: GPUBuffer;
  relightData: Float32Array;
  applyData: Float32Array;
  l0l1BGL: GPUBindGroupLayout;
  l2BGL: GPUBindGroupLayout;
  applyBGL: GPUBindGroupLayout;
  l0l1Pipeline: GPUComputePipeline;
  l2Pipeline: GPUComputePipeline;
  l0l1BindGroups: [GPUBindGroup, GPUBindGroup];
  l2BindGroups: [GPUBindGroup, GPUBindGroup];
  tier2SinglePassActive: boolean;
  tier2Pipeline: GPUComputePipeline | null;
  tier2BindGroups: [GPUBindGroup, GPUBindGroup] | null;
  applyModule: GPUShaderModule;
  applyPipelines: Map<string, GPURenderPipeline>;
  applyBindGroups: [GPUBindGroup, GPUBindGroup];
  computeDispatches: number;
  drawCalls: number;
}

export function supportsAmbientProbeTier2SinglePass(
  device: GPUDevice | null | undefined,
): boolean {
  if (!device?.features?.has?.("texture-formats-tier2")) {
    return false;
  }
  const maxStorage = device.limits?.maxStorageTexturesPerShaderStage ?? 0;
  return maxStorage >= SH_TEXTURE_COUNT;
}

function buildTier2SinglePassRelightWgsl(): string {
  // Runtime-synthesized 7-storage-texture single-pass compute shader used ONLY
  // when `texture-formats-tier2` and `maxStorageTexturesPerShaderStage >= 7` are verified.
  return [
    "struct ProbeRelightUniforms {",
    "  sunDirAndIntensity : vec4<f32>,",
    "  sunColorAndElev    : vec4<f32>,",
    "  skyZenithAndMix    : vec4<f32>,",
    "  skyHorizonAndGrid  : vec4<f32>,",
    "  groundAlbedoAndOcc : vec4<f32>,",
    "};",
    "@group(0) @binding(0) var<uniform> relight : ProbeRelightUniforms;",
    "@group(0) @binding(1) var prevSh0 : texture_3d<f32>;",
    "@group(0) @binding(2) var prevSh1 : texture_3d<f32>;",
    "@group(0) @binding(3) var prevSh2 : texture_3d<f32>;",
    "@group(0) @binding(4) var prevSh3 : texture_3d<f32>;",
    "@group(0) @binding(5) var prevSh4 : texture_3d<f32>;",
    "@group(0) @binding(6) var prevSh5 : texture_3d<f32>;",
    "@group(0) @binding(7) var prevSh6 : texture_3d<f32>;",
    "@group(0) @binding(8) var nextSh0 : texture_storage_3d<rgba16float, write>;",
    "@group(0) @binding(9) var nextSh1 : texture_storage_3d<rgba16float, write>;",
    "@group(0) @binding(10) var nextSh2 : texture_storage_3d<rgba16float, write>;",
    "@group(0) @binding(11) var nextSh3 : texture_storage_3d<rgba16float, write>;",
    "@group(0) @binding(12) var nextSh4 : texture_storage_3d<rgba16float, write>;",
    "@group(0) @binding(13) var nextSh5 : texture_storage_3d<rgba16float, write>;",
    "@group(0) @binding(14) var nextSh6 : texture_storage_3d<rgba16float, write>;",
    "@compute @workgroup_size(4, 4, 4)",
    "fn relightTier2All7(@builtin(global_invocation_id) gid: vec3<u32>) {",
    "  let n = max(1, i32(relight.skyHorizonAndGrid.w));",
    "  let halfZ = max(1, n / 2);",
    "  let coord = vec3<i32>(gid.xyz);",
    "  if (coord.x >= n || coord.y >= n || coord.z >= halfZ) { return; }",
    "  let uvw = (vec3<f32>(coord) + vec3<f32>(0.5)) / vec3<f32>(f32(n), f32(n), f32(halfZ));",
    "  let skyVis = clamp(0.28 + 0.72 * uvw.z, 0.12, 1.0);",
    "  let canyon = smoothstep(0.65, 0.05, length(uvw.xy - vec2<f32>(0.5))) * relight.groundAlbedoAndOcc.w;",
    "  let sunVis = clamp(max(0.0, relight.sunColorAndElev.w + 0.15) * (1.0 - 0.5 * canyon) * skyVis, 0.0, 1.0);",
    "  let skyCol = mix(relight.skyHorizonAndGrid.rgb, relight.skyZenithAndMix.rgb, clamp(uvw.z, 0.0, 1.0)) * skyVis;",
    "  let s = normalize(relight.sunDirAndIntensity.xyz);",
    "  let sunCol = relight.sunColorAndElev.rgb * relight.sunDirAndIntensity.w * sunVis * 0.65;",
    "  let groundCol = relight.groundAlbedoAndOcc.rgb * (0.25 + 0.75 * sunVis) * 0.55;",
    "  let offsetXY = (uvw.xy - vec2<f32>(0.5)) * 0.25;",
    "  let c00 = (skyCol + groundCol + sunCol) * 0.5 * (1.0 / (0.282095 * 3.14159265));",
    "  let c1y = (sunCol * s.y + skyCol * offsetXY.y) * 0.95;",
    "  let c1z = (skyCol * 0.72 - groundCol * 0.55 + sunCol * s.z) * 0.95;",
    "  let c1x = (sunCol * s.x + skyCol * offsetXY.x) * 0.95;",
    "  let sb2 = sunCol * 0.35;",
    "  let hemiZ = (skyCol + groundCol) * 0.18;",
    "  let c2m2 = sb2 * (1.092548 * s.x * s.y);",
    "  let c2m1 = sb2 * (1.092548 * s.y * s.z);",
    "  let c2_0 = sb2 * (0.315392 * (3.0 * s.z * s.z - 1.0)) + hemiZ * 0.315392;",
    "  let c2p1 = sb2 * (1.092548 * s.x * s.z);",
    "  let c2p2 = sb2 * (0.546274 * (s.x * s.x - s.y * s.y));",
    "  let hist = clamp(relight.skyZenithAndMix.w, 0.0, 0.95);",
    "  textureStore(nextSh0, coord, mix(vec4<f32>(c00, c1y.x), textureLoad(prevSh0, coord, 0), hist));",
    "  textureStore(nextSh1, coord, mix(vec4<f32>(c1y.yz, c1z.xy), textureLoad(prevSh1, coord, 0), hist));",
    "  textureStore(nextSh2, coord, mix(vec4<f32>(c1z.z, c1x), textureLoad(prevSh2, coord, 0), hist));",
    "  textureStore(nextSh3, coord, mix(vec4<f32>(c2m2, c2m1.x), textureLoad(prevSh3, coord, 0), hist));",
    "  textureStore(nextSh4, coord, mix(vec4<f32>(c2m1.yz, c2_0.xy), textureLoad(prevSh4, coord, 0), hist));",
    "  textureStore(nextSh5, coord, mix(vec4<f32>(c2_0.z, c2p1), textureLoad(prevSh5, coord, 0), hist));",
    "  textureStore(nextSh6, coord, mix(vec4<f32>(c2p2, clamp(1.0 - 0.5 * canyon, 0.2, 1.0)), textureLoad(prevSh6, coord, 0), hist));",
    "}",
  ].join("\n");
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

export function buildProbeShGpuState(
  device: GPUDevice,
  gridSize: number,
): ProbeGpuState {
  const halfZ = Math.max(1, Math.floor(gridSize / 2));
  const texturesA: GPUTexture[] = [];
  const texturesB: GPUTexture[] = [];
  const viewsA: GPUTextureView[] = [];
  const viewsB: GPUTextureView[] = [];

  for (let i = 0; i < SH_TEXTURE_COUNT; i++) {
    const tA = device.createTexture({
      label: `AmbientProbe SH${i} A`,
      size: [gridSize, gridSize, halfZ],
      dimension: "3d",
      format: "rgba16float",
      usage: TEX_USAGE_3D,
    });
    const tB = device.createTexture({
      label: `AmbientProbe SH${i} B`,
      size: [gridSize, gridSize, halfZ],
      dimension: "3d",
      format: "rgba16float",
      usage: TEX_USAGE_3D,
    });
    texturesA.push(tA);
    texturesB.push(tB);
    viewsA.push(tA.createView({ dimension: "3d" }));
    viewsB.push(tB.createView({ dimension: "3d" }));
  }

  const probeSampler = device.createSampler({
    label: "AmbientProbe LinearClamp",
    magFilter: "linear",
    minFilter: "linear",
    addressModeU: "clamp-to-edge",
    addressModeV: "clamp-to-edge",
    addressModeW: "clamp-to-edge",
  });

  const vertexBuffer = device.createBuffer({
    label: "AmbientProbe UnitCube VB",
    size: PROBE_UNIT_CUBE_VERTS.byteLength,
    usage: BUF_USAGE_VERTEX,
  });
  device.queue.writeBuffer(vertexBuffer, 0, PROBE_UNIT_CUBE_VERTS);

  const indexBuffer = device.createBuffer({
    label: "AmbientProbe UnitCube IB",
    size: PROBE_UNIT_CUBE_INDICES.byteLength,
    usage: BUF_USAGE_INDEX,
  });
  device.queue.writeBuffer(indexBuffer, 0, PROBE_UNIT_CUBE_INDICES);

  const relightUBO = device.createBuffer({
    label: "AmbientProbe Relight UBO",
    size: 80,
    usage: BUF_USAGE_UNIFORM,
  });
  const applyUBO = device.createBuffer({
    label: "AmbientProbe Apply UBO",
    size: 128,
    usage: BUF_USAGE_UNIFORM,
  });

  const l0l1BGL = makeBindGroupLayout(device, "AmbientProbe Relight L0L1 BGL", [
    uniformBuffer(0, Stage.COMPUTE, { minBindingSize: 80 }),
    texture(1, Stage.COMPUTE, { sampleType: "float", viewDimension: "3d" }),
    texture(2, Stage.COMPUTE, { sampleType: "float", viewDimension: "3d" }),
    texture(3, Stage.COMPUTE, { sampleType: "float", viewDimension: "3d" }),
    storageTexture(4, Stage.COMPUTE, "rgba16float", { viewDimension: "3d" }),
    storageTexture(5, Stage.COMPUTE, "rgba16float", { viewDimension: "3d" }),
    storageTexture(6, Stage.COMPUTE, "rgba16float", { viewDimension: "3d" }),
  ]);

  const l2BGL = makeBindGroupLayout(device, "AmbientProbe Relight L2 BGL", [
    uniformBuffer(0, Stage.COMPUTE, { minBindingSize: 80 }),
    texture(1, Stage.COMPUTE, { sampleType: "float", viewDimension: "3d" }),
    texture(2, Stage.COMPUTE, { sampleType: "float", viewDimension: "3d" }),
    texture(3, Stage.COMPUTE, { sampleType: "float", viewDimension: "3d" }),
    texture(4, Stage.COMPUTE, { sampleType: "float", viewDimension: "3d" }),
    storageTexture(5, Stage.COMPUTE, "rgba16float", { viewDimension: "3d" }),
    storageTexture(6, Stage.COMPUTE, "rgba16float", { viewDimension: "3d" }),
    storageTexture(7, Stage.COMPUTE, "rgba16float", { viewDimension: "3d" }),
    storageTexture(8, Stage.COMPUTE, "rgba16float", { viewDimension: "3d" }),
  ]);

  const applyBGL = makeBindGroupLayout(device, "AmbientProbe Apply SH-L2 BGL", [
    uniformBuffer(0, Stage.VERTEX_FRAGMENT, { minBindingSize: 128 }),
    texture(1, Stage.FRAGMENT, { sampleType: "float", viewDimension: "3d" }),
    texture(2, Stage.FRAGMENT, { sampleType: "float", viewDimension: "3d" }),
    texture(3, Stage.FRAGMENT, { sampleType: "float", viewDimension: "3d" }),
    texture(4, Stage.FRAGMENT, { sampleType: "float", viewDimension: "3d" }),
    texture(5, Stage.FRAGMENT, { sampleType: "float", viewDimension: "3d" }),
    texture(6, Stage.FRAGMENT, { sampleType: "float", viewDimension: "3d" }),
    texture(7, Stage.FRAGMENT, { sampleType: "float", viewDimension: "3d" }),
    sampler(8, Stage.FRAGMENT, "filtering"),
  ]);

  const relightModule = device.createShaderModule({
    label: "AmbientProbeRelight.wgsl",
    code: AmbientProbeRelightWGSL,
  });
  const l0l1Pipeline = device.createComputePipeline({
    label: "AmbientProbe Relight L0L1",
    layout: device.createPipelineLayout({ bindGroupLayouts: [l0l1BGL] }),
    compute: { module: relightModule, entryPoint: "relightL0L1" },
  });
  const l2Pipeline = device.createComputePipeline({
    label: "AmbientProbe Relight L2",
    layout: device.createPipelineLayout({ bindGroupLayouts: [l2BGL] }),
    compute: { module: relightModule, entryPoint: "relightL2" },
  });
  const applyModule = device.createShaderModule({
    label: "AmbientProbeApply.wgsl",
    code: AmbientProbeApplyWGSL,
  });

  const mkL0L1BG = (src: GPUTextureView[], dst: GPUTextureView[]) =>
    device.createBindGroup({
      layout: l0l1BGL,
      entries: [
        { binding: 0, resource: { buffer: relightUBO } },
        { binding: 1, resource: src[0] },
        { binding: 2, resource: src[1] },
        { binding: 3, resource: src[2] },
        { binding: 4, resource: dst[0] },
        { binding: 5, resource: dst[1] },
        { binding: 6, resource: dst[2] },
      ],
    });

  const mkL2BG = (src: GPUTextureView[], dst: GPUTextureView[]) =>
    device.createBindGroup({
      layout: l2BGL,
      entries: [
        { binding: 0, resource: { buffer: relightUBO } },
        { binding: 1, resource: src[3] },
        { binding: 2, resource: src[4] },
        { binding: 3, resource: src[5] },
        { binding: 4, resource: src[6] },
        { binding: 5, resource: dst[3] },
        { binding: 6, resource: dst[4] },
        { binding: 7, resource: dst[5] },
        { binding: 8, resource: dst[6] },
      ],
    });

  const mkApplyBG = (views: GPUTextureView[]) =>
    device.createBindGroup({
      layout: applyBGL,
      entries: [
        { binding: 0, resource: { buffer: applyUBO } },
        { binding: 1, resource: views[0] },
        { binding: 2, resource: views[1] },
        { binding: 3, resource: views[2] },
        { binding: 4, resource: views[3] },
        { binding: 5, resource: views[4] },
        { binding: 6, resource: views[5] },
        { binding: 7, resource: views[6] },
        { binding: 8, resource: probeSampler },
      ],
    });

  const tier2SinglePassActive = supportsAmbientProbeTier2SinglePass(device);
  let tier2Pipeline: GPUComputePipeline | null = null;
  let tier2BindGroups: [GPUBindGroup, GPUBindGroup] | null = null;
  if (tier2SinglePassActive) {
    const tier2BGL = makeBindGroupLayout(
      device,
      "AmbientProbe Relight Tier2 7x BGL",
      [
        uniformBuffer(0, Stage.COMPUTE, { minBindingSize: 80 }),
        texture(1, Stage.COMPUTE, { sampleType: "float", viewDimension: "3d" }),
        texture(2, Stage.COMPUTE, { sampleType: "float", viewDimension: "3d" }),
        texture(3, Stage.COMPUTE, { sampleType: "float", viewDimension: "3d" }),
        texture(4, Stage.COMPUTE, { sampleType: "float", viewDimension: "3d" }),
        texture(5, Stage.COMPUTE, { sampleType: "float", viewDimension: "3d" }),
        texture(6, Stage.COMPUTE, { sampleType: "float", viewDimension: "3d" }),
        texture(7, Stage.COMPUTE, { sampleType: "float", viewDimension: "3d" }),
        storageTexture(8, Stage.COMPUTE, "rgba16float", {
          viewDimension: "3d",
        }),
        storageTexture(9, Stage.COMPUTE, "rgba16float", {
          viewDimension: "3d",
        }),
        storageTexture(10, Stage.COMPUTE, "rgba16float", {
          viewDimension: "3d",
        }),
        storageTexture(11, Stage.COMPUTE, "rgba16float", {
          viewDimension: "3d",
        }),
        storageTexture(12, Stage.COMPUTE, "rgba16float", {
          viewDimension: "3d",
        }),
        storageTexture(13, Stage.COMPUTE, "rgba16float", {
          viewDimension: "3d",
        }),
        storageTexture(14, Stage.COMPUTE, "rgba16float", {
          viewDimension: "3d",
        }),
      ],
    );
    const tier2Mod = device.createShaderModule({
      label: "AmbientProbeRelight_Tier2_7Tex",
      code: buildTier2SinglePassRelightWgsl(),
    });
    tier2Pipeline = device.createComputePipeline({
      label: "AmbientProbe Relight Tier2 SinglePass",
      layout: device.createPipelineLayout({ bindGroupLayouts: [tier2BGL] }),
      compute: { module: tier2Mod, entryPoint: "relightTier2All7" },
    });
    const mkTier2BG = (src: GPUTextureView[], dst: GPUTextureView[]) =>
      device.createBindGroup({
        layout: tier2BGL,
        entries: [
          { binding: 0, resource: { buffer: relightUBO } },
          { binding: 1, resource: src[0] },
          { binding: 2, resource: src[1] },
          { binding: 3, resource: src[2] },
          { binding: 4, resource: src[3] },
          { binding: 5, resource: src[4] },
          { binding: 6, resource: src[5] },
          { binding: 7, resource: src[6] },
          { binding: 8, resource: dst[0] },
          { binding: 9, resource: dst[1] },
          { binding: 10, resource: dst[2] },
          { binding: 11, resource: dst[3] },
          { binding: 12, resource: dst[4] },
          { binding: 13, resource: dst[5] },
          { binding: 14, resource: dst[6] },
        ],
      });
    tier2BindGroups = [mkTier2BG(viewsA, viewsB), mkTier2BG(viewsB, viewsA)];
  }

  return {
    device,
    gridSize,
    halfZ,
    texturesA,
    texturesB,
    viewsA,
    viewsB,
    pingIndex: 0,
    probeSampler,
    vertexBuffer,
    indexBuffer,
    relightUBO,
    applyUBO,
    relightData: new Float32Array(20),
    applyData: new Float32Array(32),
    l0l1BGL,
    l2BGL,
    applyBGL,
    l0l1Pipeline,
    l2Pipeline,
    l0l1BindGroups: [mkL0L1BG(viewsA, viewsB), mkL0L1BG(viewsB, viewsA)],
    l2BindGroups: [mkL2BG(viewsA, viewsB), mkL2BG(viewsB, viewsA)],
    tier2SinglePassActive,
    tier2Pipeline,
    tier2BindGroups,
    applyModule,
    applyPipelines: new Map(),
    applyBindGroups: [mkApplyBG(viewsA), mkApplyBG(viewsB)],
    computeDispatches: 0,
    drawCalls: 0,
  };
}

export function destroyProbeShGpuState(s: ProbeGpuState): void {
  for (const t of s.texturesA) {
    t.destroy();
  }
  for (const t of s.texturesB) {
    t.destroy();
  }
  s.vertexBuffer.destroy();
  s.indexBuffer.destroy();
  s.relightUBO.destroy();
  s.applyUBO.destroy();
}
