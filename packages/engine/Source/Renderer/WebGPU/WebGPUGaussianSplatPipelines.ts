import Pass from "../Pass.js";
import WebGPUDrawCommand, {
  type WebGPUPipelineConfig,
} from "./WebGPUDrawCommand.js";
import {
  makeBindGroupLayout,
  uniformBuffer,
  storageBuffer,
  Stage,
} from "./WebGPUBindGroupLayoutHelpers.js";
import { preprocess } from "./WebGPUShaderPreprocessor.js";
import {
  ShaderDefine,
  ShaderDefineHi,
  ShaderSourceId,
} from "./WebGPUShaderDefines.js";
import { WebGPUOIT } from "./WebGPUOIT.js";
import type {
  WebGPURenderPipelineCache,
  WebGPURenderPipelineDescriptor,
} from "./WebGPURenderPipelineCache.js";
import { buildPickPipelineDescriptor } from "./WebGPUPickCommandHelpers.js";
import {
  getEffectsBindGroupLayout,
  getPlaceholderEffects,
} from "./WebGPUEffectsBindGroup.js";
// Use the scene-framebuffer target helper so the pipeline matches the active
// scene format.
import { makeSceneFBTargets } from "./WebGPUSceneFBTargetHelpers.js";
import {
  SPLAT_WGSL,
  getSplatModuleCache,
} from "./WebGPUGaussianSplatShader.js";
import {
  SPLAT_VERTEX_BUFFERS,
  type GaussianSplatCache,
} from "./WebGPUGaussianSplatDataAndSort.js";

interface SplatPipelineResources {
  shaderModule: GPUShaderModule;
  oitShaderModule: GPUShaderModule | null;
  bgl: GPUBindGroupLayout;
  layout: GPUPipelineLayout;
  colorDescriptor: WebGPURenderPipelineDescriptor;
  oitDescriptor: WebGPURenderPipelineDescriptor | null;
  pickDescriptor: WebGPURenderPipelineDescriptor;
  // Same as `colorDescriptor`, but with `depthWriteEnabled: true`. It routes
  // through the central cache with the color descriptor.
  depthWriteDescriptor: WebGPURenderPipelineDescriptor;
  // The source and explicit pipeline configuration required by the dynamic OIT
  // fallback. They are built unconditionally so the fallback never sees a
  // half-published pair.
  oitFallbackShaderCode: string;
  oitFallbackConfig: WebGPUPipelineConfig;
}

/**
 * Build the synchronous resources (shader modules, BGL, pipeline layout)
 * and the descriptor objects passed to `WebGPURenderPipelineCache`.
 *
 * Resources are shareable by material settings, so primitives with identical
 * settings reuse one `GPURenderPipeline` per color, OIT, and pick variant.
 */
function buildSplatPipelineResources(
  device: GPUDevice,
  format: GPUTextureFormat,
  logDepthActive: boolean,
  sampleCount: number,
  pickFormat: GPUTextureFormat = "rgba8unorm",
  pickLogActive: boolean = false,
  packedWasmLayout: boolean = false,
  sphericalHarmonics: boolean = false,
): SplatPipelineResources {
  // The record-layout axis lives in the high define word
  // (`ShaderDefineHi.SPLAT_PACKED_WASM`; the lo word is full at bit 30). It is
  // orthogonal to log depth and applies to every variant built here: color,
  // depth-write, pick, OIT and velocity all read the same storage buffer, so a
  // variant compiled against the other stride would decode garbage rather than
  // simply look different.
  //
  // The view-dependent-color axis uses the same high word. It applies
  // to every variant for the same reason: pick and velocity share `vertexMain`
  // (whose colour output the OIT fragment path also consumes), so compiling one
  // of them without the SH term would make the pick footprint and the OIT
  // colour disagree with the colour pass.
  const layoutDefinesHi =
    (packedWasmLayout ? ShaderDefineHi.SPLAT_PACKED_WASM : 0) |
    (sphericalHarmonics ? ShaderDefineHi.SPLAT_SPHERICAL_HARMONICS : 0);
  const layoutMarker = packedWasmLayout ? 1 : 0;
  const shMarker = sphericalHarmonics ? 1 : 0;
  // Color and depth-write variants use the log-depth module when active so the
  // splat fragment shader writes `@builtin(frag_depth)`. OIT uses the base
  // module because its injection expects the bare `@location(0)`
  // `fragmentMain`; its pass does not write depth. Pick selects its module from
  // the independent pick-depth switch below.
  const moduleCache = getSplatModuleCache(device);
  const smBase = moduleCache.getOrCreate(
    ShaderSourceId.GAUSSIAN_SPLAT,
    SPLAT_WGSL,
    0,
    `GaussianSplat [packed=${layoutMarker}/sh=${shMarker}]`,
    0,
    layoutDefinesHi,
  );
  const sm = logDepthActive
    ? moduleCache.getOrCreate(
        ShaderSourceId.GAUSSIAN_SPLAT,
        SPLAT_WGSL,
        ShaderDefine.LOG_DEPTH,
        `GaussianSplat [log/packed=${layoutMarker}/sh=${shMarker}]`,
        0,
        layoutDefinesHi,
      )
    : smBase;
  // Pick uses its own log-depth switch rather than the scene switch. When
  // active, `fragmentPickMain` writes logarithmic depth into the shared pick
  // framebuffer; otherwise it uses the hyperbolic base module. The module
  // deduplicates with `sm` when both switches agree.
  const pickModule = pickLogActive
    ? moduleCache.getOrCreate(
        ShaderSourceId.GAUSSIAN_SPLAT,
        SPLAT_WGSL,
        ShaderDefine.LOG_DEPTH,
        `GaussianSplat [log/packed=${layoutMarker}/sh=${shMarker}]`,
        0,
        layoutDefinesHi,
      )
    : smBase;
  const bgl = makeBindGroupLayout(device, "GaussianSplat BGL", [
    uniformBuffer(0, Stage.VERTEX_FRAGMENT),
    // Splat attributes, the sorted-index permutation, and the previous-frame
    // splat mirror are read-only vertex-stage storage. One group-0 layout is shared
    // by the color / pick / velocity / depth-write pipelines (each statically
    // references the subset it needs — unused bindings are still provided so
    // the bind group matches the shared pipeline layout).
    storageBuffer(1, Stage.VERTEX, { readOnly: true }),
    storageBuffer(2, Stage.VERTEX, { readOnly: true }),
    storageBuffer(3, Stage.VERTEX, { readOnly: true }),
    // Packed spherical-harmonic coefficients are declared unconditionally,
    // like the WGSL binding, so both shader variants share
    // one BGL / bind group / pipeline layout. A layout may legally carry an
    // entry the shader does not reference, which is what the non-SH variant is.
    storageBuffer(4, Stage.VERTEX, { readOnly: true }),
  ]);
  // Append the shared effects layout at slot 1 so the WGSL fog block at
  // `@group(1)` resolves. The shared layout applies
  // to the pick, velocity, OIT, and depth-write pipelines too (all
  // built with this same `layout` below).
  const effectsBGL = getEffectsBindGroupLayout(device);
  const layout = device.createPipelineLayout({
    bindGroupLayouts: [bgl, effectsBGL],
  });

  const colorDescriptor: WebGPURenderPipelineDescriptor = {
    name: `GaussianSplat color pipeline [ld=${logDepthActive ? 1 : 0}/ms=${sampleCount}/packed=${layoutMarker}/sh=${shMarker}]`,
    layout,
    vertex: {
      module: sm,
      entryPoint: "vertexMain",
      buffers: SPLAT_VERTEX_BUFFERS,
    },
    fragment: {
      module: sm,
      entryPoint: "fragmentMain",
      // Use the scene-framebuffer color target while preserving the
      // premultiplied-alpha blend.
      targets: makeSceneFBTargets(format, {
        blend: {
          color: { srcFactor: "one", dstFactor: "one-minus-src-alpha" },
          alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha" },
        },
      }),
    },
    primitive: { topology: "triangle-list", cullMode: "none" },
    depthStencil: {
      format: "depth24plus-stencil8",
      depthWriteEnabled: false,
      // less-equal for planetary-scale precision robustness.
      depthCompare: "less-equal",
    },
    // Scene-framebuffer pipelines bake the MSAA sample count; otherwise their
    // attachment state mismatches the multisampled render pass and invalidates
    // the command buffer.
    multisample: { count: sampleCount },
  };

  // GS-WSR: OIT pipeline variant for weighted-sum rendering. WGSL injection
  // can fail (returns null), in which case OIT support is skipped — same
  // semantics as the pre-cache path. Inject on the defines=0-preprocessed
  // source so the injector sees the bare-@location(0) fragmentMain.
  let oitShaderModule: GPUShaderModule | null = null;
  let oitDescriptor: WebGPURenderPipelineDescriptor | null = null;
  try {
    // The layout axis must reach the OIT source: a module
    // compiled from the other stride would decode garbage, not merely blend
    // differently. The spherical-harmonic axis must also match, or OIT would
    // composite the base colour while the color pass composites the
    // view-dependent one. Both ride `layoutDefinesHi`. LOG_DEPTH stays cleared
    // here (the injector expects the bare `@location(0)` fragmentMain and the
    // OIT pass has depthWriteEnabled:false).
    const baseCode = preprocess(SPLAT_WGSL, 0, layoutDefinesHi);
    const oitCode = WebGPUOIT.injectOITOutput(baseCode, "fragmentMain");
    oitShaderModule = device.createShaderModule({
      label: `GaussianSplat-OIT-GS-WSR [packed=${layoutMarker}/sh=${shMarker}]`,
      code: oitCode,
    });
    oitDescriptor = {
      name: `GaussianSplat-OIT-Pipeline [packed=${layoutMarker}/sh=${shMarker}]`,
      layout,
      vertex: {
        module: oitShaderModule,
        entryPoint: "vertexMain",
        buffers: SPLAT_VERTEX_BUFFERS,
      },
      fragment: {
        module: oitShaderModule,
        entryPoint: "fragmentMain",
        targets: WebGPUOIT.OIT_TARGETS,
      },
      primitive: { topology: "triangle-list", cullMode: "none" },
      depthStencil: {
        format: "depth24plus-stencil8",
        depthWriteEnabled: false,
        // less-equal for planetary-scale precision robustness.
        depthCompare: "less-equal",
      },
      // OIT pass is multisampled (WebGPUOIT._sampleCount tracks _msaaSamples).
      multisample: { count: sampleCount },
    };
  } catch {
    // OIT variant creation is non-fatal — falls back to standard alpha blending
  }

  // Build the pick descriptor explicitly because its vertex module can differ
  // from the color descriptor's log-depth module. The helper strips blending
  // and installs the single pick target.
  const pickDescriptor: WebGPURenderPipelineDescriptor =
    buildPickPipelineDescriptor(
      {
        ...colorDescriptor,
        vertex: { ...colorDescriptor.vertex, module: pickModule },
      },
      "fragmentPickMain",
      // Use the context's pick format rather than the potentially floating-point
      // scene format.
      pickFormat,
      {
        // Keep a distinct [ld] name so the central
        // cache never serves the hyperbolic pick pipeline for the log module.
        name: pickLogActive
          ? `GaussianSplat pick pipeline [ld/packed=${layoutMarker}/sh=${shMarker}]`
          : `GaussianSplat pick pipeline [packed=${layoutMarker}/sh=${shMarker}]`,
        // Write log `frag_depth` into the shared pick framebuffer only when the
        // fleet is log (gate on); otherwise stay depth-test-only (byte-
        // identical to the hyperbolic pick).
        forceDepthWriteEnabled: pickLogActive,
      },
    );
  // The pick fragment module follows the independent pick-depth switch: base
  // when disabled and log depth when enabled.
  if (pickDescriptor.fragment) {
    pickDescriptor.fragment.module = pickModule;
  }

  // Depth-write variant of the color pipeline. Same module / layout / vertex /
  // fragment / blend as the color pipeline; the only delta is
  // `depthWriteEnabled: true` so the splat surface populates the scene-FB depth
  // attachment when this variant is bound. The splat command's
  // `classificationDepthPipeline` points here; `WebGPUDrawCommand.execute`
  // swaps to it when `depthForTranslucentClassification` is set on the command,
  // matching the translucent-classification mechanism used by models.
  const depthWriteDescriptor: WebGPURenderPipelineDescriptor = {
    ...colorDescriptor,
    name: `GaussianSplat depth-write pipeline [ld=${logDepthActive ? 1 : 0}/ms=${sampleCount}/packed=${layoutMarker}/sh=${shMarker}]`,
    depthStencil: {
      format: "depth24plus-stencil8",
      depthWriteEnabled: true,
      depthCompare: "less-equal",
    },
  };

  // The dynamic fallback in `WebGPUSceneRendererTranslucentPass` builds an OIT pipeline
  // for any command carrying `_shaderCode` but no `_oitPipeline`, and when the
  // command carries no `_pipelineConfig` it substitutes `layout: "auto"`. The
  // splat vertex shader reads multiple group-0 storage buffers plus a uniform
  // buffer through an explicit `GPUPipelineLayout`, and the command's cached
  // bind groups were created against that layout. Binding them to an auto-derived layout is a
  // WebGPU validation error, so the fallback publishes preprocessed source and
  // its explicit layout together.
  //
  // Built unconditionally rather than inside the `try` above: `oitDescriptor` is null
  // exactly when `injectOITOutput` threw, and that is one of the two states in
  // which the fallback is reached (the other is a pipeline-cache resolution
  // that has not resolved yet, where the fallback can succeed and must therefore
  // have the real layout). The fields mirror `oitDescriptor` term for term, so
  // a fallback pipeline is the same pipeline the renderer would have built —
  // `createOITPipeline` supplies `WebGPUOIT.OIT_TARGETS` and forces
  // `depthWriteEnabled: false` itself, which is why neither appears here.
  const oitFallbackShaderCode = preprocess(SPLAT_WGSL, 0, layoutDefinesHi);
  const oitFallbackConfig: WebGPUPipelineConfig = {
    label: `GaussianSplat [packed=${layoutMarker}/sh=${shMarker}]`,
    layout,
    vertexBuffers: SPLAT_VERTEX_BUFFERS,
    vertexEntryPoint: "vertexMain",
    fragmentEntryPoint: "fragmentMain",
    primitive: { topology: "triangle-list", cullMode: "none" },
    depthStencil: {
      format: "depth24plus-stencil8",
      depthWriteEnabled: false,
      depthCompare: "less-equal",
    },
    multisample: { count: sampleCount },
  };

  return {
    shaderModule: sm,
    oitShaderModule,
    bgl,
    layout,
    colorDescriptor,
    oitDescriptor,
    pickDescriptor,
    depthWriteDescriptor,
    oitFallbackShaderCode,
    oitFallbackConfig,
  };
}

function descriptorToGPU(
  d: WebGPURenderPipelineDescriptor,
): GPURenderPipelineDescriptor {
  return {
    label: d.name,
    layout: d.layout ?? "auto",
    vertex: {
      module: d.vertex.module,
      entryPoint: d.vertex.entryPoint,
      buffers: d.vertex.buffers,
    },
    fragment: d.fragment
      ? {
          module: d.fragment.module,
          entryPoint: d.fragment.entryPoint,
          targets: d.fragment.targets,
        }
      : undefined,
    primitive: d.primitive,
    depthStencil: d.depthStencil,
    multisample: d.multisample,
  };
}

/**
 * Resolve the color, OIT, and pick pipelines through the central pipeline
 * cache. Returns true once the color + pick pipelines are ready
 * (OIT is best-effort — null OIT is a valid steady-state result so it
 * never blocks the ready signal).
 */
function tryResolveSplatPipelines(
  device: GPUDevice,
  pipelineCache: WebGPURenderPipelineCache | null | undefined,
  resources: SplatPipelineResources,
  cache: GaussianSplatCache,
): boolean {
  if (cache.pipeline && cache.pickPipeline) {
    return true;
  }

  if (pipelineCache) {
    const colorSync = pipelineCache.getPipelineSync(resources.colorDescriptor);
    const pickSync = pipelineCache.getPipelineSync(resources.pickDescriptor);
    const oitSync = resources.oitDescriptor
      ? pipelineCache.getPipelineSync(resources.oitDescriptor)
      : null;
    // Resolve the depth-write variant with color and pick. A miss is non-fatal:
    // color still works, while classification depth remains unavailable until
    // the variant resolves.
    const depthWriteSync = pipelineCache.getPipelineSync(
      resources.depthWriteDescriptor,
    );
    if (colorSync && pickSync) {
      cache.pipeline = colorSync;
      cache.pickPipeline = pickSync;
      cache.oitPipeline = oitSync ?? null;
      cache.depthWritePipeline = depthWriteSync ?? null;
      cache.pipelineRequestPending = false;
      return true;
    }
    if (!cache.pipelineRequestPending) {
      const requestToken = cache.pipelineRequestGuard.beginRequest(resources);
      cache.pipelineRequestPending = true;
      const work: Promise<unknown>[] = [
        pipelineCache.getPipeline(resources.colorDescriptor).then((p) => {
          cache.pipelineRequestGuard.publishIfCurrent(requestToken, () => {
            cache.pipeline = p;
          });
        }),
        pipelineCache.getPipeline(resources.pickDescriptor).then((p) => {
          cache.pipelineRequestGuard.publishIfCurrent(requestToken, () => {
            cache.pickPipeline = p;
          });
        }),
        pipelineCache
          .getPipeline(resources.depthWriteDescriptor)
          .then((p) => {
            cache.pipelineRequestGuard.publishIfCurrent(requestToken, () => {
              cache.depthWritePipeline = p;
            });
          })
          .catch(() => {
            // Depth-write variant failure is non-fatal — the color path
            // still works without it; classification-depth swap becomes
            // a no-op until the variant can be resolved.
            cache.pipelineRequestGuard.publishIfCurrent(requestToken, () => {
              cache.depthWritePipeline = null;
            });
          }),
      ];
      if (resources.oitDescriptor) {
        work.push(
          pipelineCache
            .getPipeline(resources.oitDescriptor)
            .then((p) => {
              cache.pipelineRequestGuard.publishIfCurrent(requestToken, () => {
                cache.oitPipeline = p;
              });
            })
            .catch(() => {
              // OIT failure is non-fatal — the color pass still works.
              cache.pipelineRequestGuard.publishIfCurrent(requestToken, () => {
                cache.oitPipeline = null;
              });
            }),
        );
      }
      Promise.all(work)
        .then(() => {
          cache.pipelineRequestGuard.publishIfCurrent(requestToken, () => {
            cache.pipelineRequestPending = false;
          });
        })
        .catch(() => {
          cache.pipelineRequestGuard.publishIfCurrent(requestToken, () => {
            cache.pipelineRequestPending = false;
          });
        });
    }
    return false;
  }

  // Without a central cache, create the pipelines synchronously.
  cache.pipeline = device.createRenderPipeline(
    descriptorToGPU(resources.colorDescriptor),
  );
  cache.pickPipeline = device.createRenderPipeline(
    descriptorToGPU(resources.pickDescriptor),
  );
  cache.depthWritePipeline = device.createRenderPipeline(
    descriptorToGPU(resources.depthWriteDescriptor),
  );
  if (resources.oitDescriptor) {
    try {
      cache.oitPipeline = device.createRenderPipeline(
        descriptorToGPU(resources.oitDescriptor),
      );
    } catch {
      cache.oitPipeline = null;
    }
  }
  return true;
}

/**
 * Uploads previous splat positions, resolves the velocity pipeline, and
 * attaches `velocityCommand` to the cached color command.
 *
 * Falls into the GPU self-copy branch on:
 *   1. First frame ever — `prevSplatData` is null. Velocity = 0
 *      (no continuous "previous" exists).
 *   2. Splat-count change across revisions — prev byteLength
 *      mismatches the required size; emit velocity = 0 for the
 *      transition (no continuous index correspondence).
 *
 * @private
 */
function attachSplatVelocityCommand(
  device: GPUDevice,
  context: CesiumGraphicsContext,
  frameState: CesiumFrameState,
  resources: SplatPipelineResources,
  cache: GaussianSplatCache,
): void {
  const taaEnabledThisFrame = frameState.taaEnabled === true;
  if (!taaEnabledThisFrame && !cache.prevSplatBuffer) {
    if (cache.command) {
      (cache.command as { velocityCommand?: unknown }).velocityCommand =
        undefined;
    }
    return;
  }
  if (!cache.splatBuffer || cache.splatCount === 0) {
    return;
  }

  // Stride comes from the resident layout (32 packed or 64 legacy),
  // not a literal. A 64 here against packed data would allocate (and self-copy)
  // twice the source size and blow past `splatBuffer`'s extent on the seed
  // `copyBufferToBuffer`.
  const requiredBytes = cache.splatCount * cache.splatRecordBytes;
  if (!cache.prevSplatBuffer || cache.prevSplatBuffer.size < requiredBytes) {
    if (cache.prevSplatBuffer) {
      cache.prevSplatBuffer.destroy();
    }
    // Previous splats use a read-only storage buffer at group 0 binding 3. The
    // velocity vertex shader reads it through sortedIndices[instance_index]
    // (parallel to the current splat fetch). The bind group references it, so
    // rebuild the bind group after realloc.
    cache.prevSplatBuffer = device.createBuffer({
      label: "GaussianSplat prev splats",
      size: requiredBytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    // Rebuild the bind group immediately against the new prev buffer so the
    // velocity command built this frame and the color command (which shares
    // the bind group) reference a valid group-0 binding 3.
    const res = (
      cache as GaussianSplatCache & {
        _pipelineResources?: SplatPipelineResources;
      }
    )._pipelineResources;
    if (
      res &&
      cache.uniformBuffer &&
      cache.splatBuffer &&
      cache.sortedIndexBuffer
    ) {
      cache.bindGroup = device.createBindGroup({
        layout: res.bgl,
        entries: [
          { binding: 0, resource: { buffer: cache.uniformBuffer } },
          { binding: 1, resource: { buffer: cache.splatBuffer } },
          { binding: 2, resource: { buffer: cache.sortedIndexBuffer } },
          { binding: 3, resource: { buffer: cache.prevSplatBuffer } },
          // Always bound, using a placeholder when the content has no coefficients.
          { binding: 4, resource: { buffer: cache.shBuffer! } },
        ],
      });
      // Color/pick commands captured the old bind group; refresh slot 0 while
      // preserving the per-frame effects BG already in slot 1.
      if (cache.command) {
        const cmdBGs = (cache.command as { bindGroups?: GPUBindGroup[] })
          .bindGroups;
        const effSlot =
          cmdBGs && cmdBGs[1]
            ? cmdBGs[1]
            : getPlaceholderEffects(device).bindGroup;
        (cache.command as { bindGroups?: GPUBindGroup[] }).bindGroups = [
          cache.bindGroup,
          effSlot,
        ];
      }
      cache.pickCommand = null;
    }
    // Reallocation makes the resident previous-buffer revision stale.
    cache.prevBufferRevision = undefined;
  }

  // Static data uses a revision guard and a GPU self-copy.
  const prevSrc = cache.prevSplatData;
  const isIdentity = prevSrc === cache.splatData; // static: prev IS curr
  if (
    isIdentity &&
    cache.prevSplatBuffer &&
    cache.prevSplatBuffer.size >= requiredBytes
  ) {
    // Identity (static splats): the bytes already reside in `splatBuffer` on
    // the GPU. Seed `prevSplatBuffer` once, then skip while the data revision is
    // unchanged. Geometry velocity is zero either way.
    if (cache.prevBufferRevision !== cache.instanceDataRevision) {
      const encoder = device.createCommandEncoder({
        label: "GaussianSplat prev identity-seed",
      });
      encoder.copyBufferToBuffer(
        cache.splatBuffer,
        0,
        cache.prevSplatBuffer,
        0,
        requiredBytes,
      );
      device.queue.submit([encoder.finish()]);
      cache.prevBufferRevision = cache.instanceDataRevision;
    }
    // Static and already resident requires no further work.
  } else if (prevSrc && prevSrc.byteLength >= requiredBytes) {
    // Animated data uses the distinct-array path.
    device.queue.writeBuffer(
      cache.prevSplatBuffer,
      0,
      prevSrc.buffer,
      prevSrc.byteOffset,
      requiredBytes,
    );
    cache.prevBufferRevision = undefined;
  } else {
    // First-frame seed or count mismatch uses a GPU copy.
    const encoder = device.createCommandEncoder({
      label: "GaussianSplat prev seed",
    });
    encoder.copyBufferToBuffer(
      cache.splatBuffer,
      0,
      cache.prevSplatBuffer,
      0,
      requiredBytes,
    );
    device.queue.submit([encoder.finish()]);
    cache.prevBufferRevision = undefined;
  }

  // Lazy velocity pipeline build. Reuses the color BGL since the
  // velocity VS reads from the same uniform buffer.
  if (
    !cache.velocityPipelineDescriptor &&
    cache.shaderModule &&
    cache.pipelineLayout
  ) {
    cache.velocityPipelineDescriptor = {
      // `cache.shaderModule` is selected by `logDepthActive`, and a switch flip
      // clears this descriptor so it rebuilds. Module identity separates the
      // variants structurally; the `ld=` marker remains in the name so cache
      // diagnostics identify which variant is active.
      name: `GaussianSplat velocity pipeline [ld=${
        cache.logDepthEnabled ? 1 : 0
      }/packed=${cache.layoutPacked ? 1 : 0}/sh=${cache.shEnabled ? 1 : 0}]`,
      layout: cache.pipelineLayout,
      vertex: {
        module: cache.shaderModule,
        entryPoint: "vertexVelocityMain",
        // Only the quad vertex buffer is bound. The
        // velocity VS reads the current splat (binding 1) and prev splat
        // (binding 3) from group-0 storage via sortedIndices[instance_index].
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
        const requestToken = cache.pipelineRequestGuard.beginRequest(resources);
        const descriptor = cache.velocityPipelineDescriptor;
        cache.velocityPipelineRequestPending = true;
        pipelineCache
          .getPipeline(descriptor)
          .then((p) => {
            cache.pipelineRequestGuard.publishIfCurrent(requestToken, () => {
              cache.velocityPipeline = p;
              cache.velocityPipelineRequestPending = false;
            });
          })
          .catch(() => {
            cache.pipelineRequestGuard.publishIfCurrent(requestToken, () => {
              cache.velocityPipelineRequestPending = false;
            });
          });
      }
    } else {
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
    cache.prevSplatBuffer &&
    cache.quadVertexBuffer &&
    cache.splatBuffer
  ) {
    // Velocity path shares the color pipeline layout (effectsBGL at
    // slot 1); placeholder is safe — `vertexVelocityMain`/`fragmentVelocityMain`
    // don't sample atmosphere bindings.
    const velocityEffectsBG = getPlaceholderEffects(device).bindGroup;
    (cache.command as { velocityCommand?: unknown }).velocityCommand =
      new WebGPUDrawCommand({
        pipeline: cache.velocityPipeline,
        bindGroups: [cache.bindGroup, velocityEffectsBG],
        // Only the quad vertex buffer is bound; current and
        // prev splats are read from group-0 storage bindings 1/3.
        vertexBuffers: [cache.quadVertexBuffer],
        vertexCount: 6,
        instanceCount: cache.splatCount,
        pass: Pass.GAUSSIAN_SPLATS,
      });
  } else if (cache.command) {
    (cache.command as { velocityCommand?: unknown }).velocityCommand =
      undefined;
  }

  if (cache.splatData) {
    cache.prevSplatData = cache.splatData;
  }
}

export {
  buildSplatPipelineResources,
  descriptorToGPU,
  tryResolveSplatPipelines,
  attachSplatVelocityCommand,
};
export type { SplatPipelineResources };
