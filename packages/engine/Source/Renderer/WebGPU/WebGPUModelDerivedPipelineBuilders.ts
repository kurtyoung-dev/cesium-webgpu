/// <reference types="@webgpu/types" />
import {
  MODEL_TOPOLOGY_TRIANGLE_LIST,
  modelPrimitiveState,
  type ModelTopologyRealization,
} from "./WebGPUModelTopology.js";
import { recordCreatePickPipelineWallTime } from "./WebGPUModelPipelineCache.js";
import { createVertexBufferLayout } from "./WebGPUModelVertexAndColorBuilders.js";
import { makeSceneFBTargets } from "./WebGPUSceneFBTargetHelpers.js";

/**
 * A local mirror of the context's pick-format clamp, for construction time —
 * before the first `maybeUpdateForSceneFormat` can read
 * `context.pickPipelineFormat`. It must match that property: 8-bit unorm scene
 * formats pass through, and anything else, float or HDR, clamps to
 * `rgba8unorm`.
 * @private
 */
export function clampToPickFormat(format: GPUTextureFormat): GPUTextureFormat {
  return format === "bgra8unorm" || format === "rgba8unorm"
    ? format
    : "rgba8unorm";
}

/**
 * The pick pipeline. It mirrors `createPipeline` for vertex stage, layout and
 * depth state, but its fragment entry is `fragmentPickMain`, which writes
 * `material.pickColor`, and it has no blend: the pick framebuffer must receive
 * byte-exact pick IDs for the readback.
 *
 * Depth write is forced on for every alpha mode, including ALPHA_BLEND. The lit
 * path disables depth write for blend so translucent layers composite without
 * z-fighting, but the pick path needs it so the front-most fragment wins the
 * pick, matching `RenderState.depthMask = true` on the WebGL pick pass.
 * Translucent picking resolves to the first non-discarded fragment;
 * depth-correct alpha-blended picking would need OIT integration on the pick
 * framebuffer.
 *
 * Cull mode follows the doubleSided flag, as the lit pipeline does, so a back
 * face that would not render also does not pick.
 *
 * @private
 */
export function createPickPipeline(
  device: GPUDevice,
  shaderModule: GPUShaderModule,
  pipelineLayout: GPUPipelineLayout,
  presentationFormat: GPUTextureFormat,
  depthFormat: GPUTextureFormat,
  alphaMode: number,
  doubleSided: boolean,
  hasTexCoord1: boolean,
  hasFeatureId0: boolean,
  hasMetadata: number | boolean = false,
  // Realized topology axis of the primitive being pipelined.
  topology: ModelTopologyRealization = MODEL_TOPOLOGY_TRIANGLE_LIST,
  // When log depth is active the supplied `shaderModule` is the LOG_DEPTH
  // variant, whose `fragmentPickMain` writes a log `@builtin(frag_depth)`, and
  // the label is tagged `[ld]`. Only OPAQUE and MASK picks write that log
  // depth, since they already write depth; BLEND stays depth-test-only, because
  // `depthWriteEnabled` below is `!isBlend` regardless of this flag.
  pickLogActive: boolean = false,
) {
  const cullMode = doubleSided ? "none" : "back";
  // A translucent (BLEND) primitive must not write depth on the pick
  // framebuffer. With depth write on, the first translucent fragment drawn at a
  // pixel writes both colour and depth, and every later fragment — including
  // opaque geometry visible through the translucent surface — fails
  // `less-equal` against the translucent's z and never reaches the pick
  // framebuffer. Leaving depth write off for BLEND, matching the colour
  // pipeline, keeps the opaque depth as the gate: translucent fragments pass
  // less-equal against opaque z, and opaque-behind-translucent stays pickable.
  //
  // Among several translucents at different depths in front of opaque geometry
  // the last drawn wins, since all pass the depth test and each overwrites the
  // colour. That is arbitrary, but no more so than first-drawn-wins; resolving
  // it by perceptual visibility would need weighted OIT-quality accumulation
  // and a composite resolve, which is what would let a pick select the building
  // behind a tinted glass facade rather than the glass.
  const isBlend = alphaMode === 2;
  const label = `Model PBR pick [alpha=${alphaMode},ds=${doubleSided}]${
    pickLogActive ? " [ld]" : ""
  }`;
  // Timed here, not at the `getPickPipeline` call site: every argument above
  // this point — including the caller's `_getOrCreateShaderModule` and
  // `_getOrCreatePipelineLayout` calls, which happen before this function is
  // even entered, since JS evaluates a call's arguments before the call —
  // has already run by the time control reaches this line. Starting the
  // timer here, and reading it back immediately before `return`, wraps only
  // the synchronous `device.createRenderPipeline` call this function makes,
  // which is the one that can be expensive.
  //>>includeStart('debug', pragmas.debug);
  const pickPipelineBuildStart = performance.now();
  //>>includeEnd('debug');
  const pipeline = device.createRenderPipeline({
    label,
    layout: pipelineLayout,
    vertex: {
      module: shaderModule,
      entryPoint: "vertexMain",
      buffers: createVertexBufferLayout(
        hasTexCoord1,
        hasFeatureId0,
        hasMetadata,
      ),
    },
    fragment: {
      module: shaderModule,
      entryPoint: "fragmentPickMain",
      targets: [{ format: presentationFormat }],
    },
    primitive: modelPrimitiveState(topology, cullMode),
    depthStencil: {
      format: depthFormat,
      // The pick-log switch changes the encoding of the depth a pick pipeline
      // writes, not which pipelines write. OPAQUE and MASK picks (`!isBlend`)
      // already write depth, so under the switch their `fragmentPickMain`
      // writes a log frag_depth into the shared pick framebuffer. BLEND picks
      // stay depth-test-only so opaque-behind-translucent remains pickable; the
      // log module still runs, so its frag_depth compares coherently against
      // the log buffer, it is simply not written. The switch therefore never
      // forces a blend pick to write depth.
      depthWriteEnabled: !isBlend,
      depthCompare: "less-equal",
    },
  });
  //>>includeStart('debug', pragmas.debug);
  recordCreatePickPipelineWallTime(performance.now() - pickPipelineBuildStart);
  //>>includeEnd('debug');
  return pipeline;
}

/**
 * The snapping-pass pipeline: structurally the pick pipeline, with the same
 * layout, vertex stage, cull mode and depth state and no blend, differing in
 * two respects:
 *
 *   - the fragment entry is `fragmentSnapMain`, which writes the compact
 *     RG32Uint snap payload (exact pick key / edge-tagged f32 eye-depth bits)
 *     instead of the RGBA8 pick color, and
 *   - the single color target is {@link SNAP_PAYLOAD_FORMAT}, the format
 *     of `WebGPUSnapFramebuffer`'s payload attachment. WebGPU validates a
 *     pipeline's attachment state against the render pass at draw time, so a
 *     pick-format pipeline dispatched into the snap payload pass would
 *     invalidate the whole command buffer.
 *
 * `rg32uint` is a core renderable integer format and is not blendable; the snap
 * payload must reach the attachment byte-exact anyway, so no blend state is
 * requested.
 *
 * Depth follows the pick pipeline exactly (`depthWriteEnabled: !isBlend`,
 * `less-equal`). The snap payload pass shares the pick mini-frame's depth
 * attachment, already populated by the ordinary pick fleet during the occluder
 * phase — that is how snapless commands (globe, primitives, collections) still
 * occlude snappable geometry behind them, which is upstream's depth-only
 * fallback expressed with WebGPU's attachment-compatibility rules.
 *
 * The label carries both distinguishing axes, the snap payload format and the
 * log-depth state, following the descriptor-name convention. Like every model
 * pipeline except the colour one, this uses the direct
 * `device.createRenderPipeline` hatch and never consults the central pipeline
 * cache, so name aliasing is structurally impossible here; the markers are kept
 * so a future migration onto the central cache inherits a correct name.
 *
 * @private
 */
export function createSnapPipeline(
  device: GPUDevice,
  shaderModule: GPUShaderModule,
  pipelineLayout: GPUPipelineLayout,
  snapFormat: GPUTextureFormat,
  depthFormat: GPUTextureFormat,
  alphaMode: number,
  doubleSided: boolean,
  hasTexCoord1: boolean,
  hasFeatureId0: boolean,
  hasMetadata: number | boolean = false,
  topology: ModelTopologyRealization = MODEL_TOPOLOGY_TRIANGLE_LIST,
  pickLogActive: boolean = false,
) {
  const cullMode = doubleSided ? "none" : "back";
  const isBlend = alphaMode === 2;
  const label = `Model PBR snap [alpha=${alphaMode},ds=${doubleSided}] [sf=${snapFormat}]${
    pickLogActive ? " [ld]" : ""
  }`;
  return device.createRenderPipeline({
    label,
    layout: pipelineLayout,
    vertex: {
      module: shaderModule,
      entryPoint: "vertexMain",
      buffers: createVertexBufferLayout(
        hasTexCoord1,
        hasFeatureId0,
        hasMetadata,
      ),
    },
    fragment: {
      module: shaderModule,
      entryPoint: "fragmentSnapMain",
      targets: [{ format: snapFormat }],
    },
    primitive: modelPrimitiveState(topology, cullMode),
    depthStencil: {
      format: depthFormat,
      depthWriteEnabled: !isBlend,
      depthCompare: "less-equal",
    },
  });
}

/**
 * The model metadata-pick pipeline that produces `scene.pickMetadata`. It has
 * the same vertex stage, layout, single-target pick colour attachment and depth
 * state as {@link createPickPipeline}, differing only in its fragment entry:
 * `fragmentPickMetadataMain` writes the picked property's components into the
 * RGBA8 pick framebuffer through the generated `metadataPickingStage`.
 *
 * The depth setup matches the regular pick pipeline — depth write on for opaque
 * and mask, off for blend, less-equal compare — so the visible surface's
 * metadata wins and the picked pixel is the surface a regular pick would
 * select.
 *
 * @private
 */
export function createPickMetadataPipeline(
  device: GPUDevice,
  shaderModule: GPUShaderModule,
  pipelineLayout: GPUPipelineLayout,
  presentationFormat: GPUTextureFormat,
  depthFormat: GPUTextureFormat,
  alphaMode: number,
  doubleSided: boolean,
  hasTexCoord1: boolean,
  hasFeatureId0: boolean,
  hasMetadata: number | boolean = false,
  // Realized topology axis of the primitive being pipelined.
  topology: ModelTopologyRealization = MODEL_TOPOLOGY_TRIANGLE_LIST,
  // See createPickPipeline.
  pickLogActive: boolean = false,
) {
  const cullMode = doubleSided ? "none" : "back";
  const isBlend = alphaMode === 2;
  return device.createRenderPipeline({
    label: `Model PBR pick-metadata [alpha=${alphaMode},ds=${doubleSided}]${
      pickLogActive ? " [ld]" : ""
    }`,
    layout: pipelineLayout,
    vertex: {
      module: shaderModule,
      entryPoint: "vertexMain",
      buffers: createVertexBufferLayout(
        hasTexCoord1,
        hasFeatureId0,
        hasMetadata,
      ),
    },
    fragment: {
      module: shaderModule,
      entryPoint: "fragmentPickMetadataMain",
      targets: [{ format: presentationFormat }],
    },
    primitive: modelPrimitiveState(topology, cullMode),
    depthStencil: {
      format: depthFormat,
      // See createPickPipeline. An opaque or mask metadata-pick writes log
      // frag_depth under the switch; BLEND stays depth-test-only, and the
      // switch never changes which pipeline writes.
      depthWriteEnabled: !isBlend,
      depthCompare: "less-equal",
    },
  });
}

/**
 * The model capture pipeline. It renders the model's lit `fragmentMain` into a
 * single cube-face colour attachment with no MRT slot 1, a transient
 * no-stencil `depth24plus` depth target and no MSAA, matching the
 * `WebGPUDynamicEnvironmentMapCapture` per-face render pass shape. The
 * `CAPTURE_MODE` shader define, folded into the module the caller fetches,
 * drops the `@location(1) normalRoughness` output so the fragment stage matches
 * that single target; a target-count mismatch is a hard WebGPU validation
 * error.
 *
 * Differences from the on-screen colour pipeline (`createPipeline`):
 *   - a single colour target, `faceFormat`, with no G-buffer slot 1
 *   - `depthFormat = depth24plus`, no stencil
 *   - `sampleCount = 1`, no MSAA
 *   - `cullMode = "none"` (disableCulling): the 6 ENU cube-face cameras render
 *     left-handed for the screen-matched basis, which flips triangle winding;
 *     rather than fight the winding sign per face the capture pass disables
 *     culling and lets the depth test pick the nearest surface (correct for a
 *     reflection source — mirrors the globe capture pipeline).
 *
 * The write is opaque, with no blend: the per-face pass composites the model
 * over the already-captured globe and sky through the render pass's
 * `loadOp: 'load'` and the shared depth buffer, so the model depth-tests
 * against the globe rather than blending against it.
 *
 * @private
 */
export function createCapturePipeline(
  device: GPUDevice,
  shaderModule: GPUShaderModule,
  pipelineLayout: GPUPipelineLayout,
  faceFormat: GPUTextureFormat,
  doubleSided: boolean,
  hasTexCoord1: boolean,
  hasFeatureId0: boolean,
  hasMetadata: number | boolean = false,
  // Realized topology axis of the primitive being pipelined.
  topology: ModelTopologyRealization = MODEL_TOPOLOGY_TRIANGLE_LIST,
) {
  return device.createRenderPipeline({
    label: `Model PBR capture [face=${faceFormat},ds=${doubleSided}]`,
    layout: pipelineLayout,
    vertex: {
      module: shaderModule,
      entryPoint: "vertexMain",
      buffers: createVertexBufferLayout(
        hasTexCoord1,
        hasFeatureId0,
        hasMetadata,
      ),
    },
    fragment: {
      module: shaderModule,
      entryPoint: "fragmentMain",
      // CAPTURE_MODE module emits FragOutput { @location(0) color } only.
      targets: [{ format: faceFormat, writeMask: 0xf }],
    },
    // disableCulling — cube-face render is left-handed; depth picks nearest.
    primitive: modelPrimitiveState(topology, "none"),
    depthStencil: {
      format: "depth24plus",
      depthWriteEnabled: true,
      depthCompare: "less-equal",
    },
    // Always single-sample (no MSAA) for the capture pass.
  });
}

/**
 * The hover-pick pipeline variant for BLEND primitives. It uses
 * `fragmentPickHoverMain`, which discards translucent fragments stochastically
 * through Interleaved Gradient Noise, with survival probability equal to the
 * effective alpha. Because the dither does the alpha gating, depth write can
 * stay on and the standard depth test picks the closest surviving fragment, at
 * the same render-pass cost as an opaque pick.
 *
 * @private
 */
export function createPickHoverPipeline(
  device: GPUDevice,
  shaderModule: GPUShaderModule,
  pipelineLayout: GPUPipelineLayout,
  presentationFormat: GPUTextureFormat,
  depthFormat: GPUTextureFormat,
  doubleSided: boolean,
  hasTexCoord1: boolean,
  hasFeatureId0: boolean,
  hasMetadata: number | boolean = false,
  // Realized topology axis of the primitive being pipelined.
  topology: ModelTopologyRealization = MODEL_TOPOLOGY_TRIANGLE_LIST,
  // See createPickPipeline. Depth write is already true here, because
  // dither-gated blend competes on the standard depth test.
  pickLogActive: boolean = false,
) {
  const cullMode = doubleSided ? "none" : "back";
  const label = `Model PBR pick-hover [BLEND,ds=${doubleSided}]${
    pickLogActive ? " [ld]" : ""
  }`;
  return device.createRenderPipeline({
    label,
    layout: pipelineLayout,
    vertex: {
      module: shaderModule,
      entryPoint: "vertexMain",
      buffers: createVertexBufferLayout(
        hasTexCoord1,
        hasFeatureId0,
        hasMetadata,
      ),
    },
    fragment: {
      module: shaderModule,
      entryPoint: "fragmentPickHoverMain",
      targets: [{ format: presentationFormat }],
    },
    primitive: modelPrimitiveState(topology, cullMode),
    depthStencil: {
      format: depthFormat,
      depthWriteEnabled: true,
      depthCompare: "less-equal",
    },
  });
}

/**
 * The precise-pick depth pre-pass for BLEND primitives. It writes depth and
 * stencil but no colour, so that `createPickPrecisePass2Pipeline` can identify
 * the geometrically closest translucent fragment per pixel.
 *
 * State:
 *   - depthWriteEnabled: true — records the closest translucent depth
 *   - depthCompare: less-equal — the standard depth test
 *   - stencil writes ref=1 on pass — marks a pixel whose translucent fragment
 *     won the depth test
 *   - colorWriteMask: 0 — no colour output; pass 2 writes colour
 *
 * @private
 */
export function createPickPrecisePass1Pipeline(
  device: GPUDevice,
  shaderModule: GPUShaderModule,
  pipelineLayout: GPUPipelineLayout,
  presentationFormat: GPUTextureFormat,
  depthFormat: GPUTextureFormat,
  doubleSided: boolean,
  hasTexCoord1: boolean,
  hasFeatureId0: boolean,
  hasMetadata: number | boolean = false,
  // Realized topology axis of the primitive being pipelined.
  topology: ModelTopologyRealization = MODEL_TOPOLOGY_TRIANGLE_LIST,
  // Reuses `fragmentPickMain`, so it takes the same pick-gated module; the
  // label carries `[ld]` when active. Depth-write is already true, since this
  // pass records the closest translucent log depth.
  pickLogActive: boolean = false,
) {
  const cullMode = doubleSided ? "none" : "back";
  const label = `Model PBR pick-precise pass1 [BLEND,ds=${doubleSided}]${
    pickLogActive ? " [ld]" : ""
  }`;
  // Stencil ops only valid on depth-stencil formats. Sniff the format.
  const hasStencil =
    depthFormat === "depth24plus-stencil8" ||
    depthFormat === "depth32float-stencil8";
  const stencilState: Partial<GPUDepthStencilState> = hasStencil
    ? {
        stencilFront: {
          compare: "always",
          failOp: "keep",
          depthFailOp: "keep",
          passOp: "replace",
        },
        stencilBack: {
          compare: "always",
          failOp: "keep",
          depthFailOp: "keep",
          passOp: "replace",
        },
        stencilReadMask: 0xff,
        stencilWriteMask: 0xff,
      }
    : {};
  return device.createRenderPipeline({
    label,
    layout: pipelineLayout,
    vertex: {
      module: shaderModule,
      entryPoint: "vertexMain",
      buffers: createVertexBufferLayout(
        hasTexCoord1,
        hasFeatureId0,
        hasMetadata,
      ),
    },
    fragment: {
      module: shaderModule,
      entryPoint: "fragmentPickMain",
      // colorWriteMask: 0 → fragment output is dropped; only depth +
      // stencil writes apply.
      targets: [{ format: presentationFormat, writeMask: 0 }],
    },
    primitive: modelPrimitiveState(topology, cullMode),
    depthStencil: {
      format: depthFormat,
      depthWriteEnabled: true,
      depthCompare: "less-equal",
      ...stencilState,
    },
  });
}

/**
 * The precise-pick colour pass for BLEND primitives. It runs in the same
 * render pass as pass 1, sharing the depth and stencil attachments, and
 * writes pickColor only on fragments where stencil equals 1 and depth equals
 * the current value. That isolates the single closest translucent fragment per
 * pixel, so pick winner selection is deterministic.
 *
 * State:
 *   - depthWriteEnabled: false  — pass 1 already wrote final depth
 *   - depthCompare: equal       — only the closest fragment passes
 *   - stencil compare: equal w/ ref=1 — only pass-1 winners participate
 *   - colorWriteMask: ALL       — actual pickColor output
 *
 * Used in conjunction with pass 1; never standalone.
 *
 * @private
 */
export function createPickPrecisePass2Pipeline(
  device: GPUDevice,
  shaderModule: GPUShaderModule,
  pipelineLayout: GPUPipelineLayout,
  presentationFormat: GPUTextureFormat,
  depthFormat: GPUTextureFormat,
  doubleSided: boolean,
  hasTexCoord1: boolean,
  hasFeatureId0: boolean,
  hasMetadata: number | boolean = false,
  // Realized topology axis of the primitive being pipelined.
  topology: ModelTopologyRealization = MODEL_TOPOLOGY_TRIANGLE_LIST,
  // Reuses `fragmentPickMain`, so it takes the same pick-gated module; the
  // label carries `[ld]` when active. Depth-write stays false: this pass
  // depth-tests `equal` against the log depth pass 1 wrote, and both use
  // `fragmentPickMain` so the log frag_depth values match. Enabling depth-write
  // here would corrupt the two-pass equal-test winner selection.
  pickLogActive: boolean = false,
) {
  const cullMode = doubleSided ? "none" : "back";
  const label = `Model PBR pick-precise pass2 [BLEND,ds=${doubleSided}]${
    pickLogActive ? " [ld]" : ""
  }`;
  const hasStencil =
    depthFormat === "depth24plus-stencil8" ||
    depthFormat === "depth32float-stencil8";
  const stencilState: Partial<GPUDepthStencilState> = hasStencil
    ? {
        stencilFront: {
          compare: "equal",
          failOp: "keep",
          depthFailOp: "keep",
          passOp: "keep",
        },
        stencilBack: {
          compare: "equal",
          failOp: "keep",
          depthFailOp: "keep",
          passOp: "keep",
        },
        stencilReadMask: 0xff,
        stencilWriteMask: 0xff,
      }
    : {};
  return device.createRenderPipeline({
    label,
    layout: pipelineLayout,
    vertex: {
      module: shaderModule,
      entryPoint: "vertexMain",
      buffers: createVertexBufferLayout(
        hasTexCoord1,
        hasFeatureId0,
        hasMetadata,
      ),
    },
    fragment: {
      module: shaderModule,
      entryPoint: "fragmentPickMain",
      targets: [{ format: presentationFormat }],
    },
    primitive: modelPrimitiveState(topology, cullMode),
    depthStencil: {
      format: depthFormat,
      depthWriteEnabled: false,
      depthCompare: "equal",
      ...stencilState,
    },
  });
}

/**
 * The velocity-only pipeline variant consumed by temporal antialiasing. A
 * single `rg16float` colour target matches the scene-framebuffer velocity
 * texture format. The vertex stage and bind-group layout are identical to the
 * colour pipeline; only the fragment entry (`fragmentVelocityMain`) and the
 * target format differ.
 *
 * Depth is bound read-only (`depthWriteEnabled: false`,
 * `depthCompare: less-equal`) so the velocity pass shares the scene depth from
 * the main colour pass — fragments behind opaque geometry fail the depth test
 * and don't emit velocity. The velocity pass runs after the main colour pass
 * closes, so the depth attachment has to be loaded with `depthLoadOp: load` at
 * the pass level; that's a render-pass concern, not a pipeline concern.
 *
 * Cull mode follows the doubleSided flag, matching the colour pipeline, so
 * velocity is emitted from exactly the same fragments the colour pass shaded —
 * there is no risk of velocity for back-faces that weren't drawn.
 *
 * @private
 */
export function createVelocityPipeline(
  device: GPUDevice,
  shaderModule: GPUShaderModule,
  pipelineLayout: GPUPipelineLayout,
  depthFormat: GPUTextureFormat,
  alphaMode: number,
  doubleSided: boolean,
  hasTexCoord1: boolean,
  hasFeatureId0: boolean,
  // The MSAA sample count. This pipeline does not read it — the parameter
  // stays so the pipeline-cache call site keeps a uniform signature across
  // pipeline builders. See the multisample note below.
  sampleCount: number = 1,
  // Metadata vertex slot 9.
  hasMetadata: number | boolean = false,
  // Realized topology axis of the primitive being pipelined.
  topology: ModelTopologyRealization = MODEL_TOPOLOGY_TRIANGLE_LIST,
) {
  void sampleCount;
  const cullMode = doubleSided ? "none" : "back";
  const label = `Model PBR velocity [alpha=${alphaMode},ds=${doubleSided}]`;
  return device.createRenderPipeline({
    label,
    layout: pipelineLayout,
    vertex: {
      module: shaderModule,
      entryPoint: "vertexMain",
      buffers: createVertexBufferLayout(
        hasTexCoord1,
        hasFeatureId0,
        hasMetadata,
      ),
    },
    fragment: {
      module: shaderModule,
      entryPoint: "fragmentVelocityMain",
      targets: [{ format: "rg16float" }],
    },
    primitive: modelPrimitiveState(topology, cullMode),
    depthStencil: {
      format: depthFormat,
      depthWriteEnabled: false,
      depthCompare: "less-equal",
    },
    // No multisample state. The velocity pass attaches the single-sample
    // velocity texture created by `WebGPUSceneFramebuffer` as its only colour
    // attachment, so the pipeline has to be single-sample to match. This must
    // stay that way: baking `{count: sampleCount}` here resolves to 4 whenever
    // scene MSAA is on, which raises a sampleCount-mismatch validation error as
    // soon as Model emits velocity commands. Model primitives do tag
    // `.velocityCommand` when `frameState.taaEnabled`, and the coupling in
    // `prepareFrame` that forces MSAA to 1 while TAA is on keeps the velocity
    // pass's single-sample attachments valid against scene depth, so a
    // single-sample pipeline is the correct match.
    //
    // The collection renderers' velocity pipelines leave multisample undefined
    // for the same reason.
  });
}

/**
 * The classification pipeline variant for `Model.classificationType`. It
 * shares the vertex stage and pipeline layout with the lit colour pipeline, so
 * the model's existing skinning, morph and instancing transforms apply
 * unchanged, but the fragment entry is `fragmentClassificationMain`, which
 * samples the globe-depth texture — already bound on `@group(3) @binding(15)`
 * via the effects bind group — and discards pixels with no classifiable
 * surface, such as sky or areas with no globe data.
 *
 * Depth state mirrors the regular GroundPrimitive classifier:
 * `depthWriteEnabled: false`, `depthCompare: less-equal`. Standard
 * src-alpha blend so the model's `baseColorFactor.a` controls the
 * classification opacity.
 *
 * @private
 */
export function createClassificationPipeline(
  device: GPUDevice,
  shaderModule: GPUShaderModule,
  pipelineLayout: GPUPipelineLayout,
  presentationFormat: GPUTextureFormat,
  depthFormat: GPUTextureFormat,
  alphaMode: number,
  doubleSided: boolean,
  hasTexCoord1: boolean,
  hasFeatureId0: boolean,
  // The MSAA sample count.
  sampleCount: number = 1,
  // Metadata vertex slot 9.
  hasMetadata: number | boolean = false,
  // Realized topology axis of the primitive being pipelined.
  topology: ModelTopologyRealization = MODEL_TOPOLOGY_TRIANGLE_LIST,
) {
  const cullMode = doubleSided ? "none" : "back";
  const label = `Model classification [alpha=${alphaMode},ds=${doubleSided}]`;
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
  return device.createRenderPipeline({
    label,
    layout: pipelineLayout,
    vertex: {
      module: shaderModule,
      entryPoint: "vertexMain",
      buffers: createVertexBufferLayout(
        hasTexCoord1,
        hasFeatureId0,
        hasMetadata,
      ),
    },
    fragment: {
      module: shaderModule,
      entryPoint: "fragmentClassificationMain",
      // The scene-framebuffer colour target, built through the shared helper.
      // Classification draws translucent overlays into the scene framebuffer.
      targets: makeSceneFBTargets(presentationFormat, { blend }),
    },
    primitive: modelPrimitiveState(topology, cullMode),
    depthStencil: {
      format: depthFormat,
      depthWriteEnabled: false,
      depthCompare: "less-equal",
    },
    multisample: sampleCount > 1 ? { count: sampleCount } : undefined,
  });
}
