/**
 * Resolves G-buffer normal-roughness emission for opaque lit primitive water
 * pipelines without overloading global shader-define bits.
 *
 * Opaque `matWaterLit` primitives write perturbed eye-space wave normals and
 * roughness to scene-framebuffer color slot 1 (`fragmentMainMrt`) only when the
 * scene render pass uses the two-target MRT topology (`isSceneFBMrtMode()`) and
 * the context attachment-demand record does not suppress the G-buffer. All
 * other material pipelines, translucent water, depth-fail twins, and
 * single-target passes bind `fragmentMain` with `emitsGBuffer: false`.
 *
 * @private
 * @module WebGPUPrimitiveWaterMrt
 */
import { isSceneFBMrtMode } from "./WebGPUSceneFBTargetHelpers.js";

export interface MaterialWaterMrtContextLike {
  _attachmentDemand?: {
    gbufferDemanded?: boolean;
  } | null;
}

export interface MaterialWaterMrtTargetConfig {
  mrtActive: boolean;
  emitsGBuffer: boolean;
  fragmentEntryPoint: "fragmentMain" | "fragmentMainMrt";
}

export function resolveMaterialWaterMrtConfig(
  shaderType: string,
  translucent: boolean,
  context: MaterialWaterMrtContextLike,
): MaterialWaterMrtTargetConfig {
  const mrtActive = isSceneFBMrtMode();
  const demand = context._attachmentDemand;
  const gbufferDemanded = demand ? demand.gbufferDemanded !== false : true;
  const emitsGBuffer =
    shaderType === "matWaterLit" &&
    !translucent &&
    mrtActive &&
    gbufferDemanded;
  return {
    mrtActive,
    emitsGBuffer,
    fragmentEntryPoint: emitsGBuffer ? "fragmentMainMrt" : "fragmentMain",
  };
}
