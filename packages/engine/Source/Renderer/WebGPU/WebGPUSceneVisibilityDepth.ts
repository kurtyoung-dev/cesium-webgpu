/// <reference types="@webgpu/types" />
/**
 * Preserves common forward logarithmic terrain depth across destructive frustum
 * or primitive clears so late volumetric clouds see terrain ridges instead of
 * painting over foreground silhouettes.
 *
 * Supports both Forward Log-Depth and Reverse-Z views (converting each Reverse-Z
 * frustum slice into canonical camera `[camNear, camFar]` forward log-depth in
 * `r32float` for multi-frustum min-merging).
 *
 * @module WebGPUSceneVisibilityDepth
 */

import {
  hasCanonicalDepthDemand,
  hasVolumetricCloudDemand,
} from "./WebGPUSceneRendererEnvironmentDemand.js";

export interface VisibilityDepthFrustumOptions {
  reverseZ?: boolean;
  packedFormat?: "rgba8unorm" | "rgba32float";
  sliceNear?: number;
  sliceFar?: number;
  camNear?: number;
  camFar?: number;
  isOrthographic?: boolean;
}

export const packGlobeDepthWGSL = /* wgsl */ `
fn packGlobeDepthFmt(d: f32, packedFloat: bool, reverseZ: bool) -> vec4<f32> {
  if (reverseZ) {
    if (d <= 0.0) {
      return vec4<f32>(0.0);
    }
    if (packedFloat) {
      return vec4<f32>(d, 0.0, 0.0, 0.0);
    }
  } else if (d >= 1.0) {
    return vec4<f32>(0.0);
  } else if (packedFloat) {
    return vec4<f32>(d, 0.0, 0.0, 0.0);
  }
  let r = floor(d * 255.0) / 255.0;
  let g = floor((d - r) * 65025.0) / 255.0;
  let b = floor((d - r - g / 255.0) * 16581375.0) / 255.0;
  return vec4<f32>(r, g, b, 1.0);
}
`;

export function buildSceneVisibilityDepthWgsl(
  multisampled: boolean,
  packedFloat: boolean = false,
  reverseZ: boolean = false,
): string {
  const depthType = multisampled
    ? "texture_depth_multisampled_2d"
    : "texture_depth_2d";
  const reverseZUniformBlock = reverseZ
    ? /* wgsl */ `
struct VisibilityDepthParams {
  sliceNearFar: vec4<f32>,
  extra: vec4<f32>,
};
@group(0) @binding(2) var<uniform> params: VisibilityDepthParams;

fn toCanonicalLogDepth(rawDepth: f32) -> f32 {
  if (rawDepth <= 0.0) {
    return 1.0;
  }
  let safeNear = max(params.sliceNearFar.x, 1.0e-4);
  let safeFar = max(params.sliceNearFar.y, safeNear + 1.0);
  var eyeDist: f32;
  if (params.extra.x > 0.5) {
    eyeDist = safeFar - rawDepth * (safeFar - safeNear);
  } else {
    let ratio = safeNear / safeFar;
    eyeDist = safeNear / max(ratio + rawDepth * (1.0 - ratio), 1.0e-12);
  }
  let logZ = log2(max(eyeDist - params.sliceNearFar.z, 0.0) + 1.0) * params.sliceNearFar.w;
  return clamp(logZ, 0.0, 0.999998);
}
`
    : "";
  const visExpr = reverseZ ? "toCanonicalLogDepth(raw)" : "raw";
  const packCall = `packGlobeDepthFmt(raw, ${packedFloat ? "true" : "false"}, ${reverseZ ? "true" : "false"})`;

  return /* wgsl */ `
@group(0) @binding(0) var scene: ${depthType};
@group(0) @binding(1) var retained: texture_2d<f32>;
${reverseZUniformBlock}
@vertex fn vertexMain(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
  let x = f32((i << 1u) & 2u);
  let y = f32(i & 2u);
  return vec4<f32>(x * 2.0 - 1.0, y * 2.0 - 1.0, 0.0, 1.0);
}

${packGlobeDepthWGSL}

struct PackedDepth {
  @location(0) globe: vec4<f32>,
  @location(1) visibility: f32,
}

@fragment fn scalarSave(@builtin(position) p: vec4<f32>) -> @location(0) f32 {
  let raw = textureLoad(scene, vec2<i32>(p.xy), 0);
  return ${visExpr};
}

@fragment fn scalarMerge(@builtin(position) p: vec4<f32>) -> @location(0) f32 {
  let pixel = vec2<i32>(p.xy);
  let raw = textureLoad(scene, pixel, 0);
  return min(${visExpr}, textureLoad(retained, pixel, 0).r);
}

@fragment fn packedSave(@builtin(position) p: vec4<f32>) -> PackedDepth {
  let raw = textureLoad(scene, vec2<i32>(p.xy), 0);
  return PackedDepth(${packCall}, ${visExpr});
}

@fragment fn packedMerge(@builtin(position) p: vec4<f32>) -> PackedDepth {
  let pixel = vec2<i32>(p.xy);
  let raw = textureLoad(scene, pixel, 0);
  return PackedDepth(${packCall}, min(${visExpr}, textureLoad(retained, pixel, 0).r));
}
`;
}

const MAX_PARAMS_SLOTS = 64;
const PARAMS_SLOT_STRIDE = 256;

interface DepthPass {
  pipeline: GPURenderPipeline;
  layout: GPUBindGroupLayout;
  hasParams: boolean;
  groups: WeakMap<GPUTextureView, WeakMap<GPUTextureView, GPUBindGroup>>;
}

interface DepthResources {
  modules: GPUShaderModule[];
  passes: DepthPass[];
  paramsBuffer: GPUBuffer | null;
  paramsStaging: Float32Array;
  paramsCursor: number;
}

const devices = new WeakMap<GPUDevice, DepthResources>();

function getDepthPass(
  device: GPUDevice,
  multisampled: boolean,
  merge: boolean,
  pack: boolean,
  packedFormat: "rgba8unorm" | "rgba32float" = "rgba8unorm",
  reverseZ: boolean = false,
): { pass: DepthPass; resources: DepthResources } {
  let resources = devices.get(device);
  if (!resources) {
    resources = {
      modules: [],
      passes: [],
      paramsBuffer: null,
      paramsStaging: new Float32Array(8),
      paramsCursor: 0,
    };
    devices.set(device, resources);
  }
  const sampleMode = Number(multisampled);
  const packedFloat = packedFormat === "rgba32float";
  const moduleIdx =
    (sampleMode * 2 + Number(reverseZ)) * 2 + Number(packedFloat);
  const passIndex = moduleIdx * 4 + Number(pack) * 2 + Number(merge);
  const cached = resources.passes[passIndex];
  if (cached) {
    return { pass: cached, resources };
  }

  const entryPoint = (pack ? "packed" : "scalar") + (merge ? "Merge" : "Save");
  const label = `Scene visibility depth ${entryPoint} ${multisampled ? "MSAA" : "1x"}${reverseZ ? " RevZ" : ""}`;
  resources.modules[moduleIdx] ??= device.createShaderModule({
    label: `Scene visibility depth ${multisampled ? "MSAA" : "1x"}${packedFloat ? " f32" : ""}${reverseZ ? " RevZ" : ""}`,
    code: buildSceneVisibilityDepthWgsl(multisampled, packedFloat, reverseZ),
  });
  const module = resources.modules[moduleIdx];
  const bindings: GPUBindGroupLayoutEntry[] = [
    {
      binding: 0,
      visibility: GPUShaderStage.FRAGMENT,
      texture: { sampleType: "depth", multisampled },
    },
  ];
  if (merge) {
    bindings.push({
      binding: 1,
      visibility: GPUShaderStage.FRAGMENT,
      texture: { sampleType: "unfilterable-float" },
    });
  }
  if (reverseZ) {
    if (!resources.paramsBuffer) {
      resources.paramsBuffer = device.createBuffer({
        label: "Scene visibility depth ReverseZ params",
        size: MAX_PARAMS_SLOTS * PARAMS_SLOT_STRIDE,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
    }
    bindings.push({
      binding: 2,
      visibility: GPUShaderStage.FRAGMENT,
      buffer: {
        type: "uniform",
        hasDynamicOffset: true,
        minBindingSize: 32,
      },
    });
  }
  const layout = device.createBindGroupLayout({ label, entries: bindings });
  const targets: GPUColorTargetState[] = pack
    ? [{ format: packedFormat }, { format: "r32float" }]
    : [{ format: "r32float" }];
  const pipeline = device.createRenderPipeline({
    label,
    layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
    vertex: { module, entryPoint: "vertexMain" },
    fragment: { module, entryPoint, targets },
    primitive: { topology: "triangle-list" },
  });
  const pass: DepthPass = {
    layout,
    pipeline,
    hasParams: reverseZ,
    groups: new WeakMap(),
  };
  resources.passes[passIndex] = pass;
  return { pass, resources };
}

/** Records a depth checkpoint or final min-merge onto `destination`. */
export function recordSceneVisibilityDepth(
  encoder: GPUCommandEncoder,
  device: GPUDevice,
  multisampled: boolean,
  scene: GPUTextureView,
  retained: GPUTextureView | undefined,
  destination: GPUTextureView,
  globePass?: GPURenderPassDescriptor,
  options?: VisibilityDepthFrustumOptions,
): void {
  const reverseZ = options?.reverseZ === true;
  const packedFormat = options?.packedFormat ?? "rgba8unorm";
  const { pass: depthPass, resources } = getDepthPass(
    device,
    multisampled,
    retained !== undefined,
    globePass !== undefined,
    packedFormat,
    reverseZ,
  );
  const { layout, pipeline, hasParams, groups } = depthPass;
  let dynamicOffset = 0;
  if (hasParams && resources.paramsBuffer) {
    const slotIdx = resources.paramsCursor++ % MAX_PARAMS_SLOTS;
    dynamicOffset = slotIdx * PARAMS_SLOT_STRIDE;
    const camNear = Math.max(
      options?.camNear ?? options?.sliceNear ?? 0.1,
      1.0e-4,
    );
    const camFar = Math.max(
      options?.camFar ?? options?.sliceFar ?? 1.0e9,
      camNear + 1.0,
    );
    const sliceNear = Math.max(options?.sliceNear ?? camNear, 1.0e-4);
    const sliceFar = Math.max(options?.sliceFar ?? camFar, sliceNear + 1.0);
    const invLog2 = 1.0 / Math.log2(camFar - camNear + 1.0);
    const s = resources.paramsStaging;
    s[0] = sliceNear;
    s[1] = sliceFar;
    s[2] = camNear;
    s[3] = invLog2;
    s[4] = options?.isOrthographic === true ? 1.0 : 0.0;
    s[5] = 0.0;
    s[6] = 0.0;
    s[7] = 0.0;
    device.queue.writeBuffer(
      resources.paramsBuffer,
      dynamicOffset,
      s.buffer as ArrayBuffer,
      s.byteOffset,
      32,
    );
  }
  let byRetained = groups.get(scene);
  if (!byRetained) {
    byRetained = new WeakMap();
    groups.set(scene, byRetained);
  }
  const key = retained ?? scene;
  let group = byRetained.get(key);
  if (!group) {
    const entries: GPUBindGroupEntry[] = [{ binding: 0, resource: scene }];
    if (retained) {
      entries.push({ binding: 1, resource: retained });
    }
    if (hasParams && resources.paramsBuffer) {
      entries.push({
        binding: 2,
        resource: { buffer: resources.paramsBuffer, offset: 0, size: 32 },
      });
    }
    group = device.createBindGroup({ layout, entries });
    byRetained.set(key, group);
  }
  const colorAttachments = globePass
    ? Array.from(globePass.colorAttachments)
    : [];
  colorAttachments.push({
    view: destination,
    loadOp: "clear",
    clearValue: [1, 0, 0, 0],
    storeOp: "store",
  });
  const pass = encoder.beginRenderPass({
    label: "Scene visibility depth",
    ...globePass,
    colorAttachments,
  });
  pass.setPipeline(pipeline);
  if (hasParams) {
    pass.setBindGroup(0, group, [dynamicOffset]);
  } else {
    pass.setBindGroup(0, group);
  }
  pass.draw(3);
  pass.end();
}

/**
 * Returns true for 3D non-picking frames (Forward Log-Depth or Reverse-Z) that
 * need multi-frustum terrain depth preserved across clears for clouds. Only a
 * context created with `retainCloudVisibilityDepth` retains it; otherwise the
 * clouds read the scene depth left by the last frustum. With
 * `retainCanonicalVisibilityDepth` as well, the depth is also retained for
 * volumetric fog, ground fog and aerial perspective when no clouds are drawn.
 */
export function shouldRetainCloudVisibilityDepth(
  scene: {
    mode?: number;
    _frameState?: { useLogDepth?: boolean };
  },
  context: {
    pickDepthFullFrustumLogEncode?: boolean;
    _reverseZ?: boolean;
    hasVolumetricCloudRequest?: boolean;
    _options?: {
      retainCloudVisibilityDepth?: boolean;
      retainCanonicalVisibilityDepth?: boolean;
    };
  },
  picking: boolean,
): boolean {
  return (
    context._options?.retainCloudVisibilityDepth === true &&
    !picking &&
    scene.mode === 3 &&
    ((scene._frameState?.useLogDepth === true &&
      context.pickDepthFullFrustumLogEncode === true) ||
      context._reverseZ === true) &&
    (hasVolumetricCloudDemand(scene, context) ||
      (context._options?.retainCanonicalVisibilityDepth === true &&
        hasCanonicalDepthDemand(scene, context)))
  );
}

/** Preserves current scene depth on `encoder` outside the globe-depth copy path. */
export function preserveCloudDepthOnEncoder(
  target:
    | {
        preserveCloudDepth?: (
          encoder: GPUCommandEncoder,
          globePass?: GPURenderPassDescriptor,
          frustumOptions?: VisibilityDepthFrustumOptions,
        ) => boolean;
      }
    | null
    | undefined,
  context: {
    _currentCommandEncoder?: GPUCommandEncoder;
    endCurrentRenderPass?: () => void;
  },
  resumeHost?: { _resumeScenePass: (ctx: unknown) => void },
  frustumOptions?: VisibilityDepthFrustumOptions,
): void {
  const encoder = context._currentCommandEncoder;
  if (!target?.preserveCloudDepth || !encoder) {
    return;
  }
  context.endCurrentRenderPass?.();
  target.preserveCloudDepth(encoder, undefined, frustumOptions);
  resumeHost?._resumeScenePass(context);
}

/** Computes whether terrain-pass depth must be retained before globe-depth clear. */
export function resolveRetainTerrainTarget<T>(
  retainVisibility: boolean,
  globeShown: boolean,
  clearGlobeDepth: boolean | undefined,
  debugDepthViz: boolean,
  globeIndexCount: number | undefined,
  visibilityTarget: T | null | undefined,
): T | undefined {
  const active =
    retainVisibility &&
    globeShown &&
    Boolean(clearGlobeDepth) &&
    !debugDepthViz &&
    (globeIndexCount ?? 0) > 0;
  return active ? (visibilityTarget ?? undefined) : undefined;
}
