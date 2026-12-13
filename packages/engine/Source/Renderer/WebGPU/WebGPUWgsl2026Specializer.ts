/// <reference types="@webgpu/types" />
/**
 * Runtime WGSL 2026 language-feature and extension specializer (`Wave 14A`).
 *
 * Synthesizes `requires linear_indexing;`, `requires uniform_buffer_standard_layout;`,
 * `enable f16;`, and `enable subgroups;` in TypeScript ONLY at runtime when the
 * active adapter/device exposes those extensions. On-disk `.wgsl` templates stay
 * 100% pure core WGSL so `naga v27` and legacy browsers validate them cleanly.
 *
 * @module WebGPUWgsl2026Specializer
 */

export interface Wgsl2026SpecializationRequest {
  readonly linearIndexing?: boolean;
  readonly uniformBufferStandardLayout?: boolean;
  readonly f16?: boolean;
  readonly subgroups?: boolean;
}

export interface Wgsl2026Capabilities {
  readonly linearIndexing: boolean;
  readonly uniformBufferStandardLayout: boolean;
  readonly f16: boolean;
  readonly subgroups: boolean;
}

function hasWgslLanguageFeature(name: string): boolean {
  if (typeof navigator === "undefined" || !navigator.gpu) {
    return false;
  }
  const wgslFeatures = (
    navigator.gpu as unknown as {
      wgslLanguageFeatures?: { has?: (feature: string) => boolean };
    }
  ).wgslLanguageFeatures;
  return Boolean(wgslFeatures?.has?.(name));
}

export function queryWgsl2026Capabilities(
  device: GPUDevice | null | undefined,
): Readonly<Wgsl2026Capabilities> {
  const hasF16 = Boolean(device?.features?.has?.("shader-f16"));
  const hasSubgroups = Boolean(device?.features?.has?.("subgroups"));
  return Object.freeze({
    linearIndexing: hasWgslLanguageFeature("linear_indexing"),
    uniformBufferStandardLayout: hasWgslLanguageFeature(
      "uniform_buffer_standard_layout",
    ),
    f16: hasF16,
    subgroups: hasSubgroups,
  });
}

export function specializeWgslSource(
  source: string,
  device: GPUDevice | null | undefined,
  request: Wgsl2026SpecializationRequest,
  overrideCaps?: Partial<Wgsl2026Capabilities>,
): { code: string; appliedDirectives: readonly string[] } {
  const detected = queryWgsl2026Capabilities(device);
  const caps: Wgsl2026Capabilities = {
    linearIndexing: overrideCaps?.linearIndexing ?? detected.linearIndexing,
    uniformBufferStandardLayout:
      overrideCaps?.uniformBufferStandardLayout ??
      detected.uniformBufferStandardLayout,
    f16: overrideCaps?.f16 ?? detected.f16,
    subgroups: overrideCaps?.subgroups ?? detected.subgroups,
  };

  const directives: string[] = [];
  if (
    request.linearIndexing &&
    caps.linearIndexing &&
    !source.includes("requires linear_indexing;")
  ) {
    directives.push("requires linear_indexing;");
  }
  if (
    request.uniformBufferStandardLayout &&
    caps.uniformBufferStandardLayout &&
    !source.includes("requires uniform_buffer_standard_layout;")
  ) {
    directives.push("requires uniform_buffer_standard_layout;");
  }
  if (request.f16 && caps.f16 && !source.includes("enable f16;")) {
    directives.push("enable f16;");
  }
  if (
    request.subgroups &&
    caps.subgroups &&
    !source.includes("enable subgroups;")
  ) {
    directives.push("enable subgroups;");
  }

  if (directives.length === 0) {
    return { code: source, appliedDirectives: Object.freeze([]) };
  }
  return {
    code: `${directives.join("\n")}\n${source}`,
    appliedDirectives: Object.freeze(directives),
  };
}
