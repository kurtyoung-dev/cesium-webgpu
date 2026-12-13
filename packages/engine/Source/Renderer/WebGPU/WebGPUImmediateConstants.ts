/// <reference types="@webgpu/types" />
/**
 * Runtime WebGPU immediate-constants helper with strict <= 64 B cap, BOTH
 * compute (`GPUComputePassEncoder`) and render (`GPURenderPassEncoder`) pass
 * prototype feature checks, runtime-only `var<immediate>` WGSL synthesis (0
 * on-disk `var<immediate>` declarations), and universal `var<uniform>` +
 * `device.queue.writeBuffer` fallback.
 *
 * @module WebGPUImmediateConstants
 */

export const MAX_IMMEDIATE_CONSTANT_BYTES = 64;

export interface ImmediateConstantCapabilities {
  maxImmediateSize?: number;
}

export interface ImmediateConstantSupport {
  supported: boolean;
  maxImmediateSize: number;
  computeSupported: boolean;
  renderSupported: boolean;
}

/**
 * Probes runtime `setImmediates` support on BOTH compute and render pass
 * prototypes plus `maxImmediateSize >= byteLength` (capped at 64 bytes).
 */
export function probeImmediateConstantSupport(
  device: Pick<GPUDevice, "limits"> | null | undefined,
  capabilities?: ImmediateConstantCapabilities | null,
  requiredBytes: number = 16,
): ImmediateConstantSupport {
  const rawMax =
    capabilities?.maxImmediateSize ??
    (device?.limits as { maxImmediateSize?: number } | undefined)
      ?.maxImmediateSize ??
    0;
  const maxImmediateSize = Math.min(
    MAX_IMMEDIATE_CONSTANT_BYTES,
    Math.max(0, Number.isFinite(rawMax) ? rawMax : 0),
  );
  const computeProto = (
    globalThis as {
      GPUComputePassEncoder?: { prototype?: { setImmediates?: unknown } };
    }
  ).GPUComputePassEncoder?.prototype;
  const renderProto = (
    globalThis as {
      GPURenderPassEncoder?: { prototype?: { setImmediates?: unknown } };
    }
  ).GPURenderPassEncoder?.prototype;
  const computeMethod = typeof computeProto?.setImmediates === "function";
  const renderMethod = typeof renderProto?.setImmediates === "function";
  const withinBudget =
    requiredBytes > 0 &&
    requiredBytes <= MAX_IMMEDIATE_CONSTANT_BYTES &&
    maxImmediateSize >= requiredBytes;
  const computeSupported = computeMethod && withinBudget;
  const renderSupported = renderMethod && withinBudget;
  return {
    supported: computeSupported || renderSupported,
    maxImmediateSize,
    computeSupported,
    renderSupported,
  };
}

/**
 * Synthesizes a runtime `var<immediate>` block ONLY when `useImmediate` is
 * true; otherwise returns `source` unchanged with standard `var<uniform>`.
 */
export function specializeShaderImmediateBlock(
  source: string,
  uniformDeclPattern: RegExp,
  varName: string,
  structName: string,
  useImmediate: boolean,
): string {
  if (!useImmediate) {
    return source;
  }
  return source.replace(
    uniformDeclPattern,
    `var<immediate> ${varName}: ${structName};`,
  );
}

/**
 * Writes <= 64 B hot constants via `pass.setImmediates(...)` when the target
 * pass kind supports immediates cleanly; otherwise updates `fallbackBuffer`
 * through `device.queue.writeBuffer(...)`. Returns `"immediate"` or `"uniform"`.
 */
export function writePassImmediateOrUniform(
  device: GPUDevice,
  pass: { setImmediates?: (offset: number, data: BufferSource) => void },
  passKind: "compute" | "render",
  byteOffset: number,
  data: ArrayBufferView<ArrayBuffer>,
  fallbackBuffer: GPUBuffer,
  support: ImmediateConstantSupport,
): "immediate" | "uniform" {
  const canUsePass =
    data.byteLength <= MAX_IMMEDIATE_CONSTANT_BYTES &&
    data.byteLength <= support.maxImmediateSize &&
    typeof pass?.setImmediates === "function" &&
    (passKind === "render"
      ? support.renderSupported
      : support.computeSupported);
  if (canUsePass) {
    pass.setImmediates!(byteOffset, data);
    return "immediate";
  }
  device.queue.writeBuffer(fallbackBuffer, byteOffset, data);
  return "uniform";
}
