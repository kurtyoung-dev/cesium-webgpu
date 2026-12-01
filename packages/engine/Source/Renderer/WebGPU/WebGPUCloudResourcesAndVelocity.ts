/// <reference types="@webgpu/types" />
import EncodedCartesian3 from "../../Core/EncodedCartesian3.js";
import Cartesian3 from "../../Core/Cartesian3.js";
import Pass from "../Pass.js";
import WebGPUDrawCommand from "./WebGPUDrawCommand.js";
import WebGPUCollectionCameraUB from "./WebGPUCollectionCameraUB.js";
import type {
  WebGPURenderPipelineCache,
  WebGPURenderPipelineDescriptor,
} from "./WebGPURenderPipelineCache.js";
import {
  validateInstancedDrawBuffer,
  type CollectionRenderCache,
} from "./WebGPUCollectionRendererBase.js";

export const scratchEncoded = { high: new Cartesian3(), low: new Cartesian3() };

export interface CloudCache extends CollectionRenderCache {
  quadVertexBuffer: GPUBuffer | null;
  instanceBuffer: GPUBuffer | null;
  uniformBuffer: GPUBuffer | null;
  pipeline: GPURenderPipeline | null;
  shaderModule: GPUShaderModule | null;
  bindGroup: GPUBindGroup | null;
  // Group-0 layout, retained so the per-slice resolver can rebuild bind
  // groups, plus the per-collection per-slice camera-UB pool and resolver
  // factory.
  bindGroupLayout?: GPUBindGroupLayout | null;
  cameraUB?: WebGPUCollectionCameraUB;
  noiseTexture: GPUTexture | null;
  noiseTextureView: GPUTextureView | null;
  sampler: GPUSampler | null;
  instanceCount: number;
  command: CesiumAnyDrawCommand | null;
  initialized: boolean;
  lastCloudCount: number;
  // The pipeline arrives asynchronously from
  // `WebGPURenderPipelineCache.getPipeline()`; this tracks whether a request
  // is in flight so it is not re-issued every frame.
  pipelineRequestPending: boolean;
  pipelineDescriptor: WebGPURenderPipelineDescriptor | null;

  // Motion-vector slots, on the same lifecycle as the point-cloud renderer:
  //   - `instanceData` tracks this frame's interleaved Float32Array.
  //   - `prevInstanceData` is promoted from `instanceData` after the velocity
  //     dispatch.
  //   - `prevInstanceBuffer` is the GPU mirror of the previous positions.
  //   - `velocityPipelineDescriptor` and `velocityPipeline` resolve through
  //     the central pipeline cache.
  // Static cloud collections have previous equal to current, so velocity is
  // zero and the camera-only TAA fallback carries the motion. Collections
  // whose positions the application updates per frame get real per-cloud
  // velocity.
  instanceData: Float32Array | null;
  prevInstanceData: Float32Array | null;
  prevInstanceBuffer: GPUBuffer | null;
  velocityPipeline: GPURenderPipeline | null;
  velocityPipelineDescriptor: WebGPURenderPipelineDescriptor | null;
  velocityPipelineRequestPending: boolean;
  // Monotonic counter bumped at the single `instanceBuffer` content-write
  // site, which fires on a cloud count change or on per-cloud property edits
  // (the rebuild gate reads the collection dirty state). The identity-case
  // prev buffer re-seeds once via `copyBufferToBuffer` and then skips the
  // per-frame CPU re-upload.
  instanceDataRevision: number;
  // The `instanceDataRevision` resident in `prevInstanceBuffer`; `undefined`
  // means unknown or stale and forces a re-seed. Reset when the prev buffer is
  // reallocated.
  prevBufferRevision: number | undefined;
}

// Three-channel worley-FBM noise baked into a 3D-to-2D atlas, a CPU port of
// `CloudNoiseFS.glsl`'s worley plus `CloudCollection.js`'s packing. The cloud
// fragment shader samples it at `NOISE_DETAIL * cloudPoint` through the WGSL
// `voxelToUV` and a manual trilinear blend, matching the WebGL path so the
// erosion grain agrees.
//
// A 64-voxel cube at detail 8 reproduces the WebGL 128-voxel/detail-16 grain
// frequency (cells per tile = slice / detail = 8) and tile period (also 8, in
// `cloudPoint` space) at an eighth of the generation cost. These packing
// dimensions have to stay in lock-step with the WGSL constants
// `NOISE_SLICE`, `NOISE_ROWS`, `NOISE_INV_ROWS` and `NOISE_DETAIL`.
//
// The worley cell points depend only on cells wrapped to [0, slice / detail),
// that is [0, 8) per axis, so the 8³ = 512 unique points are precomputed once
// and the per-voxel loop runs without trigonometry, which keeps the one-time
// generation well under a frame-budget hitch even at 1024 by 256.
const NOISE_TEX_SLICE = 64;

const NOISE_TEX_ROWS = 4;

const NOISE_TEX_DETAIL = 8.0;

export function createNoiseTexture(device: GPUDevice): {
  texture: GPUTexture;
  view: GPUTextureView;
} {
  const SLICE = NOISE_TEX_SLICE;
  const ROWS = NOISE_TEX_ROWS;
  const DETAIL = NOISE_TEX_DETAIL;
  const width = (SLICE * SLICE) / ROWS; // 1024
  const height = SLICE * ROWS; // 256
  const invRows = 1.0 / ROWS;
  const wrapRange = SLICE / DETAIL; // 8 — worley cell wrap period (integers)
  const data = new Uint8Array(width * height * 4);

  const fract = (x: number): number => x - Math.floor(x);
  const glslMod = (x: number, y: number): number => x - y * Math.floor(x / y);
  const wrap = (v: number, r: number): number => {
    if (v < 0) {
      const m = glslMod(Math.abs(v), r);
      return glslMod(r - m, r);
    }
    return glslMod(v, r);
  };

  // Precompute random3(cell) for every wrapped integer cell in [0, wrapRange)³.
  const wr = Math.round(wrapRange);
  const cellPts = new Float32Array(wr * wr * wr * 3);
  for (let cz = 0; cz < wr; cz++) {
    for (let cy = 0; cy < wr; cy++) {
      for (let cx = 0; cx < wr; cx++) {
        const d1 = cx * 127.1 + cy * 311.7 + cz * 932.8;
        const d2 = cx * 269.5 + cy * 183.3 + cz * 421.4;
        const b = ((cz * wr + cy) * wr + cx) * 3;
        cellPts[b] = fract(Math.sin(d1 - d2));
        cellPts[b + 1] = fract(Math.cos(d1 * d2));
        cellPts[b + 2] = fract(d1 * d2);
      }
    }
  }

  // worleyNoise(P, F): shortest distance to a feature point in the 3×3×3
  // neighborhood, cells wrapped to [0, wrapRange). Mirrors CloudNoiseFS.
  const worley = (px: number, py: number, pz: number, freq: number): number => {
    const Px = px * freq;
    const Py = py * freq;
    const Pz = pz * freq;
    const ccx = Math.floor(Px);
    const ccy = Math.floor(Py);
    const ccz = Math.floor(Pz);
    const fx = Px - ccx;
    const fy = Py - ccy;
    const fz = Pz - ccz;
    let shortest = 1000.0;
    for (let oz = -1; oz <= 1; oz++) {
      for (let oy = -1; oy <= 1; oy++) {
        for (let ox = -1; ox <= 1; ox++) {
          const cellx = wrap(ccx + ox, wrapRange);
          const celly = wrap(ccy + oy, wrapRange);
          const cellz = wrap(ccz + oz, wrapRange);
          const b = ((cellz * wr + celly) * wr + cellx) * 3;
          const dx = fx - (ox + cellPts[b]);
          const dy = fy - (oy + cellPts[b + 1]);
          const dz = fz - (oz + cellPts[b + 2]);
          const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
          if (d < shortest) {
            shortest = d;
          }
        }
      }
    }
    return shortest;
  };

  // 3-octave FBM at a given outer scale (persistence 0.625).
  const worleyFBM = (
    px: number,
    py: number,
    pz: number,
    scale: number,
  ): number => {
    let noise = 0.0;
    let freq = 1.0;
    let persistence = 0.625;
    for (let i = 0; i < 3; i++) {
      noise +=
        worley(px * scale, py * scale, pz * scale, freq * scale) * persistence;
      persistence *= 0.5;
      freq *= 2.0;
    }
    return noise;
  };

  const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

  for (let py = 0; py < height; py++) {
    const y = glslMod(py, SLICE);
    const sliceRow = Math.floor(py / SLICE);
    for (let px = 0; px < width; px++) {
      // pixel → voxel (inverse of voxelToUV / CloudNoiseFS main).
      const x = glslMod(px, SLICE);
      const z = Math.floor(px / SLICE) + sliceRow * invRows * SLICE;
      const posx = x / DETAIL;
      const posy = y / DETAIL;
      const posz = z / DETAIL;
      const idx = (py * width + px) * 4;
      data[idx] = Math.round(clamp01(worleyFBM(posx, posy, posz, 1.0)) * 255);
      data[idx + 1] = Math.round(
        clamp01(worleyFBM(posx, posy, posz, 2.0)) * 255,
      );
      data[idx + 2] = Math.round(
        clamp01(worleyFBM(posx, posy, posz, 3.0)) * 255,
      );
      data[idx + 3] = 255;
    }
  }

  const texture = device.createTexture({
    size: { width, height },
    format: "rgba8unorm",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  device.queue.writeTexture(
    { texture },
    data,
    { bytesPerRow: width * 4 },
    { width, height },
  );
  return { texture, view: texture.createView() };
}

export function createQuadVB(device: GPUDevice): GPUBuffer {
  const v = new Float32Array([-1, -1, 1, -1, 1, 1, -1, -1, 1, 1, -1, 1]);
  const buf = device.createBuffer({
    size: v.byteLength,
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(buf, 0, v);
  return buf;
}

export function buildInstanceBuffer(
  device: GPUDevice,
  collection: CesiumObjectWithWebGPUCache,
): { buffer: GPUBuffer; count: number; instanceData: Float32Array } {
  const clouds = collection._clouds || [];
  const count = clouds.length || collection.length || 0;
  if (count === 0) {
    return {
      buffer: device.createBuffer({ size: 48, usage: GPUBufferUsage.VERTEX }),
      count: 0,
      instanceData: new Float32Array(0),
    };
  }
  // Per instance: posHigh(12) + posLow(12) + scaleAndBrightness(16) + color(16)
  //             + maximumSize(12) = 68 bytes.
  const data = new Float32Array(count * 17);
  let visibleCount = 0;
  for (let i = 0; i < count; i++) {
    const rawCloud =
      clouds[i] || (collection.get ? collection.get(i) : undefined);
    if (!rawCloud) {
      continue;
    }
    const cloud = rawCloud as {
      show?: boolean;
      position?: CesiumCartesian3;
      scale?: CesiumCartesian2;
      brightness?: number;
      slice?: number;
      color?: CesiumColor;
      maximumSize?: CesiumCartesian3;
    };
    // Per-cloud show flag, honoured here as it is on the WebGL path.
    if (cloud.show === false) {
      continue;
    }
    const pos = cloud.position || new Cartesian3();
    EncodedCartesian3.fromCartesian(pos, scratchEncoded);
    const off = visibleCount * 17;
    data[off] = scratchEncoded.high.x;
    data[off + 1] = scratchEncoded.high.y;
    data[off + 2] = scratchEncoded.high.z;
    data[off + 3] = scratchEncoded.low.x;
    data[off + 4] = scratchEncoded.low.y;
    data[off + 5] = scratchEncoded.low.z;
    // Defaults mirror CumulusCloud: scale (20,12), slice -1.0 (no slice plane).
    const sx = cloud.scale?.x ?? 20.0;
    const sy = cloud.scale?.y ?? 12.0;
    data[off + 6] = sx;
    data[off + 7] = sy;
    data[off + 8] = cloud.brightness ?? 1.0;
    data[off + 9] = cloud.slice ?? -1.0;
    const c = cloud.color;
    data[off + 10] = c?.red ?? 1.0;
    data[off + 11] = c?.green ?? 1.0;
    data[off + 12] = c?.blue ?? 1.0;
    data[off + 13] = c?.alpha ?? 0.8;
    // maximumSize (CumulusCloud default = (scale.x, scale.y, min(sx,sy)/1.5)).
    const ms = cloud.maximumSize;
    data[off + 14] = ms?.x ?? sx;
    data[off + 15] = ms?.y ?? sy;
    data[off + 16] = ms?.z ?? Math.min(sx, sy) / 1.5;
    visibleCount++;
  }
  const buffer = device.createBuffer({
    // `COPY_SRC` so the velocity prev-buffer identity seed and count-change
    // seed can `copyBufferToBuffer` from here into `prevInstanceBuffer` on the
    // GPU, where the identical bytes already reside. Mirrors the splat
    // renderer.
    size: data.byteLength,
    usage:
      GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
  });
  device.queue.writeBuffer(buffer, 0, data);
  // The instance count is `visibleCount`, the clouds whose `show` is true,
  // while the buffer stays sized for the full collection slot count so
  // toggling `show` does not force a reallocation on the next rewrite. The
  // interleaved data is handed back so the velocity helper can keep a
  // CPU-side prev mirror.
  return { buffer, count: visibleCount, instanceData: data };
}

/**
 * Resolve the cloud pipeline through the central pipeline cache. If the
 * cache is unavailable (no WebGPU context, or device not yet present),
 * falls back to a direct `device.createRenderPipeline()`.
 *
 * Returns synchronously when the pipeline is already cached; otherwise
 * kicks off async creation and returns false so the caller can skip the
 * frame and try again next tick. Mirrors `tryResolveEllipsoidPipelines`.
 */
export function tryResolveCloudPipeline(
  device: GPUDevice,
  pipelineCache: WebGPURenderPipelineCache | null | undefined,
  cache: CloudCache,
): boolean {
  if (cache.pipeline) {
    return true;
  }
  const desc = cache.pipelineDescriptor;
  if (!desc) {
    return false;
  }

  if (pipelineCache) {
    const sync = pipelineCache.getPipelineSync(desc);
    if (sync) {
      cache.pipeline = sync;
      cache.pipelineRequestPending = false;
      return true;
    }
    if (!cache.pipelineRequestPending) {
      cache.pipelineRequestPending = true;
      pipelineCache
        .getPipeline(desc)
        .then((p) => {
          cache.pipeline = p;
          cache.pipelineRequestPending = false;
        })
        .catch(() => {
          // Errors already logged by the cache; clear the in-flight flag
          // so the next frame retries.
          cache.pipelineRequestPending = false;
        });
    }
    return false;
  }

  // Fallback for when there is no central cache, such as a WebGL-backed
  // graphics context: create the pipeline synchronously.
  cache.pipeline = device.createRenderPipeline({
    label: desc.name,
    layout: desc.layout ?? "auto",
    vertex: {
      module: desc.vertex.module,
      entryPoint: desc.vertex.entryPoint,
      buffers: desc.vertex.buffers,
    },
    fragment: desc.fragment
      ? {
          module: desc.fragment.module,
          entryPoint: desc.fragment.entryPoint,
          targets: desc.fragment.targets,
        }
      : undefined,
    primitive: desc.primitive,
    depthStencil: desc.depthStencil,
    multisample: desc.multisample,
  });
  return true;
}

/**
 * Upload previous positions, build or fetch the velocity pipeline, and attach
 * `velocityCommand` to the cache's color command. The TAA pass walks the
 * command list for `cmd.velocityCommand` and dispatches it into the rg16float
 * velocity texture. Mirrors the point-cloud renderer.
 *
 * Skipped entirely when TAA is off and no prev buffer has been allocated yet,
 * which keeps the off path free.
 *
 * Two cases fall into the GPU self-copy below:
 *   1. The first frame, where `prevInstanceData` is null. Seeding by copying
 *      current onto previous makes this frame emit a velocity of zero; the
 *      promotion at the end of this function then captures this frame's data
 *      as previous, so the next frame has a real delta.
 *   2. A cloud-count change, where the collection added or removed clouds
 *      across frames. The prev buffer carries the old count's data, and the
 *      self-copy emits a velocity of zero for the transition — correct,
 *      because there is no index correspondence between the old and new
 *      clouds at the same slot. Subsequent frames at the new count resume
 *      real delta capture.
 *
 * @private
 */
export function attachCloudVelocityCommand(
  device: GPUDevice,
  context: CesiumGraphicsContext,
  frameState: CesiumFrameState,
  cache: CloudCache,
): void {
  const taaEnabledThisFrame = frameState.taaEnabled === true;
  if (!taaEnabledThisFrame && !cache.prevInstanceBuffer) {
    if (cache.command) {
      (cache.command as { velocityCommand?: unknown }).velocityCommand =
        undefined;
    }
    return;
  }
  if (!cache.instanceBuffer || cache.instanceCount === 0) {
    return;
  }

  const requiredBytes = cache.instanceCount * 68;
  if (
    !cache.prevInstanceBuffer ||
    cache.prevInstanceBuffer.size < requiredBytes
  ) {
    if (cache.prevInstanceBuffer) {
      cache.prevInstanceBuffer.destroy();
    }
    cache.prevInstanceBuffer = device.createBuffer({
      label: "Cloud prev instances",
      size: requiredBytes,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
    // The prev buffer was reallocated, so the resident revision is stale.
    cache.prevBufferRevision = undefined;
  }

  // Revision skip plus GPU self-copy.
  const prevSrc = cache.prevInstanceData;
  const isIdentity = prevSrc === cache.instanceData; // static: prev IS curr
  if (
    isIdentity &&
    cache.prevInstanceBuffer &&
    cache.prevInstanceBuffer.size >= requiredBytes
  ) {
    // Identity case, meaning static clouds: the bytes already reside in
    // `instanceBuffer` on the GPU. Seed `prevInstanceBuffer` from it once,
    // then skip while the data revision is unchanged. Geometry velocity is
    // zero either way.
    if (cache.prevBufferRevision !== cache.instanceDataRevision) {
      const encoder = device.createCommandEncoder({
        label: "Cloud prev identity-seed",
      });
      encoder.copyBufferToBuffer(
        cache.instanceBuffer,
        0,
        cache.prevInstanceBuffer,
        0,
        requiredBytes,
      );
      device.queue.submit([encoder.finish()]);
      cache.prevBufferRevision = cache.instanceDataRevision;
    }
    // Otherwise the content is static and already resident, so nothing is
    // uploaded; that is where the per-frame saving comes from.
  } else if (prevSrc && prevSrc.byteLength >= requiredBytes) {
    // Animated path, where previous and current are distinct arrays.
    device.queue.writeBuffer(
      cache.prevInstanceBuffer,
      0,
      prevSrc.buffer,
      prevSrc.byteOffset,
      requiredBytes,
    );
    cache.prevBufferRevision = undefined;
  } else {
    // First-frame seed or count mismatch, handled by a GPU copy.
    const encoder = device.createCommandEncoder({
      label: "Cloud prev seed",
    });
    encoder.copyBufferToBuffer(
      cache.instanceBuffer,
      0,
      cache.prevInstanceBuffer,
      0,
      requiredBytes,
    );
    device.queue.submit([encoder.finish()]);
    cache.prevBufferRevision = undefined;
  }

  // Lazy velocity pipeline build. It reuses the color bind-group layout
  // because the velocity vertex shader reads the same uniform buffer, whose
  // camera struct carries `prevViewProjection`.
  if (!cache.velocityPipelineDescriptor && cache.shaderModule) {
    // The velocity pipeline shares the color pipeline's layout (BGL).
    // Pull it from the existing color descriptor for layout consistency.
    const layout = cache.pipelineDescriptor?.layout;
    if (layout) {
      cache.velocityPipelineDescriptor = {
        name: `CloudCollection velocity pipeline [ld=${
          (cache as unknown as { _logDepthEnabled?: boolean })
            ._logDepthEnabled === true
            ? 1
            : 0
        }]`,
        layout,
        vertex: {
          module: cache.shaderModule,
          entryPoint: "vertexVelocityMain",
          buffers: [
            {
              arrayStride: 8,
              stepMode: "vertex" as GPUVertexStepMode,
              attributes: [
                {
                  shaderLocation: 0,
                  offset: 0,
                  format: "float32x2" as GPUVertexFormat,
                },
              ],
            },
            {
              arrayStride: 68,
              stepMode: "instance" as GPUVertexStepMode,
              attributes: [
                {
                  shaderLocation: 1,
                  offset: 0,
                  format: "float32x3" as GPUVertexFormat,
                },
                {
                  shaderLocation: 2,
                  offset: 12,
                  format: "float32x3" as GPUVertexFormat,
                },
                {
                  shaderLocation: 3,
                  offset: 24,
                  format: "float32x4" as GPUVertexFormat,
                },
                {
                  shaderLocation: 4,
                  offset: 40,
                  format: "float32x4" as GPUVertexFormat,
                },
              ],
            },
            {
              // Prev-position stream (positions only — locs 5/6 of
              // the same 68-byte stride; color/scale/maximumSize at offset
              // 24+ are ignored by the velocity VS).
              arrayStride: 68,
              stepMode: "instance" as GPUVertexStepMode,
              attributes: [
                {
                  shaderLocation: 5,
                  offset: 0,
                  format: "float32x3" as GPUVertexFormat,
                },
                {
                  shaderLocation: 6,
                  offset: 12,
                  format: "float32x3" as GPUVertexFormat,
                },
              ],
            },
          ],
        },
        fragment: {
          module: cache.shaderModule,
          entryPoint: "fragmentVelocityMain",
          targets: [{ format: "rg16float" as GPUTextureFormat }],
        },
        primitive: { topology: "triangle-list", cullMode: "none" },
        depthStencil: {
          format: "depth24plus-stencil8",
          depthWriteEnabled: false,
          depthCompare: "less-equal",
        },
      };
    }
  }
  if (
    !cache.velocityPipeline &&
    cache.velocityPipelineDescriptor &&
    !cache.velocityPipelineRequestPending
  ) {
    const ctxAny = context as unknown as {
      webgpuPipelineCache?: WebGPURenderPipelineCache | null;
    };
    const pipelineCache = ctxAny.webgpuPipelineCache ?? null;
    if (pipelineCache) {
      const sync = pipelineCache.getPipelineSync(
        cache.velocityPipelineDescriptor,
      );
      if (sync) {
        cache.velocityPipeline = sync;
      } else {
        cache.velocityPipelineRequestPending = true;
        pipelineCache
          .getPipeline(cache.velocityPipelineDescriptor)
          .then((p) => {
            cache.velocityPipeline = p;
            cache.velocityPipelineRequestPending = false;
          })
          .catch(() => {
            cache.velocityPipelineRequestPending = false;
          });
      }
    } else {
      // Fallback synchronous creation when no central cache.
      const desc = cache.velocityPipelineDescriptor;
      cache.velocityPipeline = device.createRenderPipeline({
        label: desc.name,
        layout: desc.layout ?? "auto",
        vertex: {
          module: desc.vertex.module,
          entryPoint: desc.vertex.entryPoint,
          buffers: desc.vertex.buffers,
        },
        fragment: desc.fragment
          ? {
              module: desc.fragment.module,
              entryPoint: desc.fragment.entryPoint,
              targets: desc.fragment.targets,
            }
          : undefined,
        primitive: desc.primitive,
        depthStencil: desc.depthStencil,
      });
    }
  }

  if (
    cache.command &&
    cache.velocityPipeline &&
    cache.prevInstanceBuffer &&
    cache.quadVertexBuffer
  ) {
    // Clamp the velocity instanced draw to what the current and previous
    // instance buffers hold, at 68 bytes per instance. The prev buffer is
    // grown to `instanceCount * 68` just above, so this is inert on the happy
    // path.
    const safeVelocityInstanceCount = validateInstancedDrawBuffer(
      cache.instanceBuffer,
      cache.instanceCount,
      68,
      "CloudCollection velocity",
    );
    (cache.command as { velocityCommand?: unknown }).velocityCommand =
      new WebGPUDrawCommand({
        pipeline: cache.velocityPipeline,
        bindGroups: [cache.bindGroup],
        vertexBuffers: [
          cache.quadVertexBuffer,
          cache.instanceBuffer,
          cache.prevInstanceBuffer,
        ],
        vertexCount: 6,
        instanceCount: safeVelocityInstanceCount,
        pass: Pass.TRANSLUCENT,
      });
  } else if (cache.command) {
    (cache.command as { velocityCommand?: unknown }).velocityCommand =
      undefined;
  }

  // Promote `instanceData` → `prevInstanceData` for next frame.
  if (cache.instanceData) {
    cache.prevInstanceData = cache.instanceData;
  }
}
