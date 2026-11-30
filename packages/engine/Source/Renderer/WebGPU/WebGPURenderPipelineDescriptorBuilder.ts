/**
 * Descriptor construction and the compact state signatures used in cache keys
 * by `WebGPURenderPipelineCache`.
 *
 * @module WebGPURenderPipelineDescriptorBuilder
 */

import type {
  PipelineVariant,
  WebGPURenderPipelineDescriptor,
} from "./WebGPURenderPipelineTypes.js";

/**
 * Compact signature for one stencil face state. Hand-serialized instead of
 * `JSON.stringify` because `generateCacheKey` runs on every cache lookup and
 * a four-field template beats a serializer walk; the four fields are the
 * complete `GPUStencilFaceState` surface.
 *
 * @param face the stencil face state, or undefined
 * @returns the signature, or the empty string when absent
 */
export function stencilFaceSignature(
  face: GPUStencilFaceState | undefined,
): string {
  if (face === undefined) {
    return "";
  }
  return `${face.compare ?? ""}.${face.failOp ?? ""}.${face.depthFailOp ?? ""}.${face.passOp ?? ""}`;
}

/**
 * Compact, default-normalized signature for one blend component. WebGPU's
 * dictionary defaults are part of pipeline identity even when a caller omits
 * them, so `{}` and the explicitly-spelled replacement component deliberately
 * produce the same signature.
 */
function blendComponentSignature(component: GPUBlendComponent): string {
  return `${component.operation ?? "add"}.${component.srcFactor ?? "one"}.${component.dstFactor ?? "zero"}`;
}

/**
 * Complete signature for a color target's blend state. An absent blend block
 * stays distinct from an explicitly enabled replacement blend: the latter is
 * still a blend-enabled pipeline state and is invalid for non-blendable target
 * formats even though its arithmetic happens to replace the destination.
 */
export function blendStateSignature(blend: GPUBlendState | undefined): string {
  if (blend === undefined) {
    return "-";
  }
  return `${blendComponentSignature(blend.color)}/${blendComponentSignature(blend.alpha)}`;
}

/**
 * Resolve the target state the pipeline builder will actually submit. A
 * descriptor target is the explicit contract, so variant blend/write-mask
 * fields only fill omitted target fields. The input descriptor is never
 * mutated, and the original array is retained when the variant changes
 * nothing.
 */
function resolveColorTargets(
  targets: Array<GPUColorTargetState | null>,
  variant?: PipelineVariant,
): Array<GPUColorTargetState | null> {
  const variantBlend = variant?.blend;
  const variantWriteMask =
    variant?.colorWriteMask === undefined
      ? undefined
      : variant.colorWriteMask & 0xf;
  if (variantBlend === undefined && variantWriteMask === undefined) {
    return targets;
  }

  let changed = false;
  const resolved = targets.map((target) => {
    if (target === null) {
      return target;
    }
    const blend = target.blend ?? variantBlend;
    const writeMask = target.writeMask ?? variantWriteMask;
    if (blend === target.blend && writeMask === target.writeMask) {
      return target;
    }
    changed = true;
    return {
      ...target,
      ...(blend === undefined ? {} : { blend }),
      ...(writeMask === undefined ? {} : { writeMask }),
    };
  });
  return changed ? resolved : targets;
}

/**
 * Build GPURenderPipelineDescriptor with variants applied
 *
 * @param descriptor - Base pipeline descriptor
 * @param variant - Variant configuration to apply
 * @returns Complete GPURenderPipelineDescriptor
 */
export function buildRenderPipelineGpuDescriptor(
  descriptor: WebGPURenderPipelineDescriptor,
  variant?: PipelineVariant,
): GPURenderPipelineDescriptor {
  const result: GPURenderPipelineDescriptor = {
    label: descriptor.name,
    layout: descriptor.layout || "auto",
    vertex: {
      module: descriptor.vertex.module,
      entryPoint: descriptor.vertex.entryPoint,
      buffers: descriptor.vertex.buffers,
    },
  };

  // Fragment shader (optional). Variant blend and colorWriteMask state fills
  // only fields omitted by an individual target. Targets that spell either
  // field explicitly keep it: pipeline descriptors are the explicit
  // contract, while variants carry compatibility state for otherwise-bare
  // descriptors. resolveColorTargets shallow-clones only changed targets and
  // never mutates the caller's descriptor.
  if (descriptor.fragment) {
    result.fragment = {
      module: descriptor.fragment.module,
      entryPoint: descriptor.fragment.entryPoint,
      targets: resolveColorTargets(descriptor.fragment.targets, variant),
    };
  }

  // Primitive state with variant overrides
  result.primitive = {
    topology:
      variant?.topology || descriptor.primitive?.topology || "triangle-list",
    cullMode:
      variant?.cullMode !== undefined
        ? variant.cullMode
        : descriptor.primitive?.cullMode || "back",
    frontFace: variant?.frontFace || descriptor.primitive?.frontFace || "ccw",
    stripIndexFormat: descriptor.primitive?.stripIndexFormat,
    unclippedDepth: descriptor.primitive?.unclippedDepth,
  };

  // Depth stencil state with variant overrides. A false depthTest disables
  // depth COMPARISON and depth WRITES — comparison becomes `always` and
  // writes are off, because retaining the descriptor's compare or write flag
  // would silently leave depth testing active. It does not remove the
  // attachment: a descriptor that declares a depthStencil block is rendering
  // into a pass that has a depth attachment, and a pipeline built without the
  // block is incompatible with that pass ("Attachment state is not
  // compatible"), so the depth-disabled pipeline keeps the block with the
  // descriptor's own format. Only a color-only descriptor — no depthStencil
  // and no stencil ops — still produces no depth state.
  //
  // When the variant
  // introduces stencil ops and the descriptor's format is
  // depth-only, auto-upgrade to `depth24plus-stencil8` — otherwise
  // WebGPU validation errors on "stencil ops present but format has
  // no stencil aspect". Matches the behavior of
  // WebGPUPipelineDescriptorBuilder._ensureDepthStencil.
  const stencilFront =
    variant?.stencilFront ?? descriptor.depthStencil?.stencilFront;
  const stencilBack =
    variant?.stencilBack ?? descriptor.depthStencil?.stencilBack;
  const hasStencilOps = stencilFront !== undefined || stencilBack !== undefined;
  const depthDisabled = variant?.depthTest === false;

  // Write/compare/bias fields modify a selected depth state; they do not
  // independently require a depth attachment on a color-only pipeline.
  const needsDepthStencil =
    descriptor.depthStencil !== undefined ||
    variant?.depthTest === true ||
    hasStencilOps;
  if (needsDepthStencil) {
    let format = descriptor.depthStencil?.format || "depth24plus";
    if (
      hasStencilOps &&
      (format === "depth24plus" || format === "depth32float")
    ) {
      format = "depth24plus-stencil8";
    }
    result.depthStencil = {
      format,
      depthWriteEnabled: depthDisabled
        ? false
        : variant?.depthWrite !== undefined
          ? variant.depthWrite
          : (descriptor.depthStencil?.depthWriteEnabled ?? true),
      depthCompare: depthDisabled
        ? "always"
        : variant?.depthCompare ||
          descriptor.depthStencil?.depthCompare ||
          // Default to `less-equal` (not `less`) — at planetary scale,
          // FP32 can project Z to exactly the far plane and `less`
          // would discard those fragments. See WebGPUContext.
          "less-equal",
      stencilFront,
      stencilBack,
      stencilReadMask:
        variant?.stencilReadMask ?? descriptor.depthStencil?.stencilReadMask,
      stencilWriteMask:
        variant?.stencilWriteMask ?? descriptor.depthStencil?.stencilWriteMask,
      depthBias: variant?.depthBias ?? descriptor.depthStencil?.depthBias,
      depthBiasSlopeScale:
        variant?.depthBiasSlopeScale ??
        descriptor.depthStencil?.depthBiasSlopeScale,
      depthBiasClamp:
        variant?.depthBiasClamp ?? descriptor.depthStencil?.depthBiasClamp,
    };
  }

  // Multisample state
  if (descriptor.multisample) {
    result.multisample = descriptor.multisample;
  }

  return result;
}
