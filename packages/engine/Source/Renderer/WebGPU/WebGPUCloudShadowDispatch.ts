/// <reference types="@webgpu/types" />
import {
  makeBindGroupLayout,
  uniformBuffer,
  storageBuffer,
  texture,
  sampler,
  Stage,
} from "./WebGPUBindGroupLayoutHelpers.js";
import {
  CLOUD_SHADOW_CASCADE_COUNT,
  CLOUD_SHADOW_CASCADE_STRIDE_BYTES,
  CLOUD_SHADOW_FORMAT,
  CLOUD_SHADOW_SIZE,
  CLOUD_SHADOW_UNIFORM_BYTES,
  type CloudCache,
  type CloudPreparationLease,
} from "./WebGPUCloudCacheTypes.js";
import { verifyCloudMutationLease } from "./WebGPUCloudDestroyLifecycle.js";

// The quality-dial resolver does NOT live here. `WebGPUCloudTierPresets.ts` is
// the single source: `resolveTier` spells the `"auto"` altitude bands once and
// `CLOUD_TIER_PRESETS` spells the `(24,3)/(48,4)/(96,8)` step counts once, so an
// edit to the tier table reaches uniform floats 44 and 45. The step counts, the
// band comparisons and the `6 * sqrt(raw / 64)` escape-hatch arithmetic all
// belong to that module; a second copy here would make the table inert.

// Allocates or reallocates the shadow map, its pipeline, uniform buffer and
// placeholder, building the dedicated shadow bind-group layout with only the
// bindings `cloudShadowMain` references: `CloudUniforms` at 3, weather at 4 and
// 5, noise at 6, 7 and 8, and `CloudShadowUniforms` at 13. Returns false when
// anything cannot allocate, and the caller then falls back to the placeholder.
// The placeholder is built once and the map is fixed-size, so recreation is
// guarded only by `shadowSize`. The sun-view frame itself is owned by
// `WebGPUCloudShadowFrame.ts`, which computes the footprint centre as a WGS84
// geodetic surface projection in f64 and emits the matrices relative to a
// caller-supplied eye, so no planet-scale magnitude reaches an f32 matrix entry.
export function ensureShadowResources(
  device: GPUDevice,
  cache: CloudCache,
  lease: CloudPreparationLease,
): boolean {
  verifyCloudMutationLease(cache, lease);
  // 1×1 r16float zero placeholder: optical depth 0 gives transmittance 1, which
  // is no shadow.
  if (!cache.shadowPlaceholderView) {
    const ph = device.createTexture({
      label: "CloudShadow Placeholder (1x1 zero r16float)",
      size: { width: 1, height: 1, depthOrArrayLayers: 1 },
      format: CLOUD_SHADOW_FORMAT,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    // f16(0.0) = 0x0000.
    device.queue.writeTexture(
      { texture: ph },
      new Uint16Array([0]),
      { bytesPerRow: 2, rowsPerImage: 1 },
      { width: 1, height: 1, depthOrArrayLayers: 1 },
    );
    cache.shadowPlaceholderTexture = ph;
    cache.shadowPlaceholderView = ph.createView();
  }
  if (!cache.shadowSampler) {
    cache.shadowSampler = device.createSampler({
      label: "CloudShadow Sampler",
      magFilter: "linear",
      minFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
    });
  }
  // The shadow target (square, fixed size).
  if (!cache.shadowTexture || cache.shadowSize !== CLOUD_SHADOW_SIZE) {
    cache.shadowTexture?.destroy();
    cache.shadowTexture = device.createTexture({
      label: "CloudShadow Map (sun-view optical depth)",
      size: {
        width: CLOUD_SHADOW_SIZE,
        height: CLOUD_SHADOW_SIZE,
        depthOrArrayLayers: 1,
      },
      format: CLOUD_SHADOW_FORMAT,
      usage:
        GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    cache.shadowView = cache.shadowTexture.createView();
    cache.shadowSize = CLOUD_SHADOW_SIZE;
  }
  if (!cache.shadowUniformBuffer) {
    cache.shadowUniformBuffer = device.createBuffer({
      label: "CloudShadow UB",
      size: Math.max(CLOUD_SHADOW_UNIFORM_BYTES, 256),
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
  }
  if (!cache.shadowPipeline) {
    cache.shadowBindGroupLayout = makeBindGroupLayout(
      device,
      "CloudShadow BGL",
      [
        uniformBuffer(3, Stage.FRAGMENT), // CloudUniforms (shell/wind/density)
        texture(4, Stage.FRAGMENT, { viewDimension: "2d-array" }), // weather
        sampler(5, Stage.FRAGMENT),
        texture(6, Stage.FRAGMENT, { viewDimension: "3d" }), // shape noise
        texture(7, Stage.FRAGMENT, { viewDimension: "3d" }), // detail noise
        sampler(8, Stage.FRAGMENT),
        uniformBuffer(13, Stage.FRAGMENT), // CloudShadowUniforms (sun-view)
        storageBuffer(15, Stage.FRAGMENT, { readOnly: true }),
        texture(17, Stage.FRAGMENT, { viewDimension: "3d" }),
        uniformBuffer(18, Stage.FRAGMENT),
        texture(20, Stage.FRAGMENT, { viewDimension: "3d" }),
        uniformBuffer(21, Stage.FRAGMENT),
        texture(22, Stage.FRAGMENT, { viewDimension: "3d" }),
        uniformBuffer(23, Stage.FRAGMENT),
        texture(29, Stage.FRAGMENT, { viewDimension: "2d-array" }),
        storageBuffer(30, Stage.FRAGMENT, { readOnly: true }),
        {
          binding: 31,
          visibility: Stage.FRAGMENT,
          buffer: { type: "read-only-storage", minBindingSize: 160 },
        },
      ],
    );
    const shaderModule = cache.maskShaderModule!;
    cache.shadowPipeline = device.createRenderPipeline({
      label: "CloudShadow pipeline",
      layout: device.createPipelineLayout({
        label: "CloudShadow pipeline layout",
        bindGroupLayouts: [cache.shadowBindGroupLayout],
      }),
      vertex: { module: shaderModule, entryPoint: "vertexMain" },
      fragment: {
        module: shaderModule,
        entryPoint: "cloudShadowMain",
        targets: [{ format: CLOUD_SHADOW_FORMAT }],
      },
      primitive: { topology: "triangle-list" },
    });
  }
  return (
    !!cache.shadowView &&
    !!cache.shadowPipeline &&
    !!cache.shadowBindGroupLayout &&
    !!cache.shadowUniformBuffer
  );
}

// Allocate or reallocate the 3-cascade shadow atlas + its cascade uniform
// buffer. Reuses the single-map's pipeline + BGL (`ensureShadowResources` must
// have succeeded first — the caller guarantees this), so only the atlas target
// and the 256-aligned uniform buffer are cascade-specific. The atlas stacks
// `CLOUD_SHADOW_CASCADE_COUNT` square tiles vertically (tile 0 = top = finest).
// Returns false (→ caller falls back to the single map) if allocation fails.
export function ensureCascadeResources(
  device: GPUDevice,
  cache: CloudCache,
): boolean {
  if (
    !cache.shadowCascadeTexture ||
    cache.shadowCascadeSize !== CLOUD_SHADOW_SIZE
  ) {
    cache.shadowCascadeTexture?.destroy();
    cache.shadowCascadeTexture = device.createTexture({
      label: "CloudShadow Cascade Atlas (sun-view optical depth, 3 tiles)",
      size: {
        width: CLOUD_SHADOW_SIZE,
        height: CLOUD_SHADOW_SIZE * CLOUD_SHADOW_CASCADE_COUNT,
        depthOrArrayLayers: 1,
      },
      format: CLOUD_SHADOW_FORMAT,
      usage:
        GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    cache.shadowCascadeView = cache.shadowCascadeTexture.createView();
    cache.shadowCascadeSize = CLOUD_SHADOW_SIZE;
  }
  if (!cache.shadowCascadeUniformBuffer) {
    cache.shadowCascadeUniformBuffer = device.createBuffer({
      label: "CloudShadow Cascade UB (3×256B)",
      size: CLOUD_SHADOW_CASCADE_COUNT * CLOUD_SHADOW_CASCADE_STRIDE_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
  }
  return (
    !!cache.shadowCascadeView &&
    !!cache.shadowCascadeUniformBuffer &&
    !!cache.shadowPipeline &&
    !!cache.shadowBindGroupLayout
  );
}
