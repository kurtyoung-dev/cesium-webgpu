/**
 * Pure descriptor construction and compact cache-key state serializers for
 * `WebGPURenderPipelineCache`.
 *
 * @module WebGPURenderPipelineDescriptorBuilder
 */

import {
  getSceneDepthFormat,
  isDeviceReverseZ,
  isSceneDepthStencilResolved,
  resolveSceneDepthCompare,
  resolveSceneDepthStencil,
} from "./WebGPUDeviceInvalidationBus.js";
import type {
  PipelineVariant,
  WebGPURenderPipelineDescriptor,
} from "./WebGPURenderPipelineTypes.js";

/**
 * Compact signature for one stencil face state.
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
 * Compact, default-normalized signature for one blend component.
 */
export function blendComponentSignature(component: GPUBlendComponent): string {
  return `${component.operation ?? "add"}.${component.srcFactor ?? "one"}.${component.dstFactor ?? "zero"}`;
}

/**
 * Complete signature for a color target's blend state. An absent blend block
 * stays distinct from an explicitly enabled replacement blend.
 */
export function blendStateSignature(blend: GPUBlendState | undefined): string {
  if (blend === undefined) {
    return "-";
  }
  return `${blendComponentSignature(blend.color)}/${blendComponentSignature(blend.alpha)}`;
}

/**
 * Resolve the target state submitted to `createRenderPipelineAsync`.
 * Variant blend and write-mask fields fill only omitted target fields;
 * the caller's descriptor array is never mutated.
 */
export function resolveColorTargets(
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
 * Deterministic key signature for pipeline-overridable shader constants.
 */
export function pipelineConstantsSignature(
  constants?: Record<string, GPUPipelineConstantValue>,
): string {
  if (!constants) {
    return "";
  }
  const keys = Object.keys(constants);
  if (keys.length === 0) {
    return "";
  }
  keys.sort();
  return keys.map((k) => `${k}=${constants[k]}`).join(",");
}

/**
 * Build a complete `GPURenderPipelineDescriptor` with variant overrides and
 * reverse-Z / scene-depth-format resolution applied.
 */
export function buildRenderPipelineGpuDescriptor(
  device: GPUDevice,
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
      ...(descriptor.vertex.constants
        ? { constants: descriptor.vertex.constants }
        : {}),
    },
  };

  if (descriptor.fragment) {
    result.fragment = {
      module: descriptor.fragment.module,
      entryPoint: descriptor.fragment.entryPoint,
      targets: resolveColorTargets(descriptor.fragment.targets, variant),
      ...(descriptor.fragment.constants
        ? { constants: descriptor.fragment.constants }
        : {}),
    };
  }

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

  const stencilFront =
    variant?.stencilFront ?? descriptor.depthStencil?.stencilFront;
  const stencilBack =
    variant?.stencilBack ?? descriptor.depthStencil?.stencilBack;
  const hasStencilOps = stencilFront !== undefined || stencilBack !== undefined;
  const depthDisabled = variant?.depthTest === false;

  const needsDepthStencil =
    descriptor.depthStencil !== undefined ||
    variant?.depthTest === true ||
    hasStencilOps;
  if (needsDepthStencil) {
    const rawSceneFmt = getSceneDepthFormat(device);
    const effectiveSceneFmt: GPUTextureFormat =
      typeof rawSceneFmt === "string" ? rawSceneFmt : "depth24plus-stencil8";
    let format = descriptor.depthStencil?.format || "depth24plus";
    if (
      hasStencilOps &&
      (format === "depth24plus" || format === "depth32float")
    ) {
      format = effectiveSceneFmt;
    }
    const rawDepthStencil: GPUDepthStencilState = {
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
    const baseAlreadyResolved =
      isSceneDepthStencilResolved(descriptor.depthStencil) === true;
    if (depthDisabled) {
      result.depthStencil = {
        ...rawDepthStencil,
        format:
          format === "depth24plus-stencil8" ||
          format === "depth32float-stencil8"
            ? effectiveSceneFmt
            : format,
      };
    } else if (baseAlreadyResolved) {
      const revZ = isDeviceReverseZ(device) === true;
      const neg = (v: number | undefined): number | undefined => {
        return v === undefined || v === 0 ? v : -v;
      };
      result.depthStencil = {
        ...rawDepthStencil,
        format:
          format === "depth24plus-stencil8" ||
          format === "depth32float-stencil8"
            ? effectiveSceneFmt
            : format,
        depthCompare:
          variant?.depthCompare !== undefined
            ? resolveSceneDepthCompare(variant.depthCompare, revZ)
            : rawDepthStencil.depthCompare,
        depthBias:
          variant?.depthBias !== undefined
            ? revZ
              ? neg(variant.depthBias)
              : variant.depthBias
            : rawDepthStencil.depthBias,
        depthBiasSlopeScale:
          variant?.depthBiasSlopeScale !== undefined
            ? revZ
              ? neg(variant.depthBiasSlopeScale)
              : variant.depthBiasSlopeScale
            : rawDepthStencil.depthBiasSlopeScale,
        depthBiasClamp:
          variant?.depthBiasClamp !== undefined
            ? revZ
              ? neg(variant.depthBiasClamp)
              : variant.depthBiasClamp
            : rawDepthStencil.depthBiasClamp,
      };
    } else {
      const maybeResolved = resolveSceneDepthStencil(device, rawDepthStencil);
      result.depthStencil =
        maybeResolved && typeof maybeResolved.format === "string"
          ? maybeResolved
          : rawDepthStencil;
    }
  }

  if (descriptor.multisample) {
    result.multisample = descriptor.multisample;
  }

  return result;
}

/**
 * Generate cache key prefix parts from descriptor and variant before appending
 * shader identity and define words.
 */
export function generateRenderPipelineCacheKeyParts(
  device: GPUDevice,
  descriptor: WebGPURenderPipelineDescriptor,
  variant: PipelineVariant | undefined,
  objectIdentity: (obj: object | undefined | null) => number,
): string[] {
  const parts = [descriptor.name];

  if (variant) {
    if (variant.depthTest !== undefined) {
      parts.push(`dt:${variant.depthTest}`);
    }
    if (variant.depthWrite !== undefined) {
      parts.push(`dw:${variant.depthWrite}`);
    }
    if (variant.depthCompare) {
      parts.push(`dc:${variant.depthCompare}`);
    }
    if (variant.cullMode !== undefined) {
      parts.push(`cm:${variant.cullMode}`);
    }
    if (variant.frontFace) {
      parts.push(`ff:${variant.frontFace}`);
    }
    if (variant.topology) {
      parts.push(`tp:${variant.topology}`);
    }
    if (variant.stencilFront) {
      parts.push(`sf:${stencilFaceSignature(variant.stencilFront)}`);
    }
    if (variant.stencilBack) {
      parts.push(`sb:${stencilFaceSignature(variant.stencilBack)}`);
    }
    if (variant.stencilReadMask !== undefined) {
      parts.push(`srm:${variant.stencilReadMask}`);
    }
    if (variant.stencilWriteMask !== undefined) {
      parts.push(`swm:${variant.stencilWriteMask}`);
    }
    if (variant.depthBias !== undefined) {
      parts.push(`db:${variant.depthBias}`);
    }
    if (variant.depthBiasSlopeScale !== undefined) {
      parts.push(`dbs:${variant.depthBiasSlopeScale}`);
    }
    if (variant.depthBiasClamp !== undefined) {
      parts.push(`dbc:${variant.depthBiasClamp}`);
    }
  }

  if (descriptor.multisample?.count !== undefined) {
    parts.push(`ms:${descriptor.multisample.count}`);
  }
  if (typeof descriptor.depthStencil?.format === "string") {
    parts.push(`df:${descriptor.depthStencil.format}`);
  }
  const targets = descriptor.fragment?.targets;
  const variantWriteMask =
    variant?.colorWriteMask === undefined
      ? undefined
      : variant.colorWriteMask & 0xf;
  if (targets && targets.length > 0) {
    const targetSig = targets
      .map((t, i) => {
        if (t === null) {
          return `${i}:null`;
        }
        const wm = t.writeMask ?? variantWriteMask ?? 0xf;
        return `${i}:${t.format}:${wm}:${blendStateSignature(t.blend ?? variant?.blend)}`;
      })
      .join(",");
    parts.push(`tg:${targetSig}`);
  }
  const vtxBuffers = descriptor.vertex?.buffers;
  if (vtxBuffers && vtxBuffers.length > 0) {
    const vtxSig = vtxBuffers
      .map((b, bi) => {
        if (!b) {
          return `${bi}:null`;
        }
        const attrs = (b.attributes ?? [])
          .map((a) => `${a.shaderLocation}@${a.offset}/${a.format}`)
          .join(";");
        return `${bi}:${b.arrayStride}/${b.stepMode ?? "vertex"}/[${attrs}]`;
      })
      .join(",");
    parts.push(`vx:${vtxSig}`);
  }

  const layout = descriptor.layout;
  if (layout !== undefined && layout !== "auto") {
    parts.push(`pl:${objectIdentity(layout)}`);
  }
  const primitive = descriptor.primitive;
  if (primitive) {
    parts.push(
      `pr:${primitive.topology ?? ""}/${primitive.cullMode ?? ""}/${primitive.frontFace ?? ""}/${primitive.stripIndexFormat ?? ""}/${primitive.unclippedDepth ? 1 : 0}`,
    );
  }
  const ds = descriptor.depthStencil;
  if (ds && typeof ds.format === "string") {
    parts.push(
      `dz:${ds.depthWriteEnabled ? 1 : 0}/${ds.depthCompare ?? ""}/${ds.depthBias ?? 0}/${ds.depthBiasSlopeScale ?? 0}/${ds.depthBiasClamp ?? 0}/${ds.stencilReadMask ?? ""}/${ds.stencilWriteMask ?? ""}/${stencilFaceSignature(ds.stencilFront)}/${stencilFaceSignature(ds.stencilBack)}`,
    );
  }
  const multisample = descriptor.multisample;
  if (multisample) {
    parts.push(
      `mx:${multisample.mask ?? ""}/${multisample.alphaToCoverageEnabled ? 1 : 0}`,
    );
  }
  const vtxConstSig = pipelineConstantsSignature(descriptor.vertex?.constants);
  if (vtxConstSig) {
    parts.push(`vc:${vtxConstSig}`);
  }
  const fragConstSig = pipelineConstantsSignature(
    descriptor.fragment?.constants,
  );
  if (fragConstSig) {
    parts.push(`fc:${fragConstSig}`);
  }
  if (isDeviceReverseZ(device) === true) {
    parts.push("rz:1");
  }
  return parts;
}
