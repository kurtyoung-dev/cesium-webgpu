// cloud-renderer-family-source.mjs — reads the decomposed procedural cloud
// renderer host plus its companion modules in execution order.
//
// @purpose Reads WebGPUProceduralCloudRenderer.ts and its decomposed WebGPUCloud* companion modules in linear execution order so source-inspecting cloud specs remain invariant across <1,000-line module splits.
// @status ACTIVE

import fs from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

/** Absolute path of `packages/engine/Source/Renderer/WebGPU`. */
export const CLOUD_RENDERER_DIR = path.resolve(
  here,
  "../../../packages/engine/Source/Renderer/WebGPU",
);

/**
 * Ordered list of the decomposed `WebGPUProceduralCloudRenderer` module family,
 * preserving the original host file's top-to-bottom execution sequence.
 */
export const CLOUD_RENDERER_FAMILY_FILENAMES = Object.freeze([
  "WebGPUCloudCacheTypes.ts",
  "WebGPUCloudBindGroupFactory.ts",
  "WebGPUCloudRegionalAndWeatherTextures.ts",
  "WebGPUCloudRegionalResources.ts",
  "WebGPUCloudTemporalResources.ts",
  "WebGPUCloudTemporalAndAttachments.ts",
  "WebGPUProceduralCloudRenderer.ts",
  "WebGPUCloudFrameUniformPacker.ts",
  "WebGPUCloudShadowDispatch.ts",
  "WebGPUCloudCompositeAndMaskPass.ts",
  "WebGPUCloudDestroyLifecycle.ts",
]);

/**
 * Synchronously reads and concatenates the cloud renderer family sources.
 *
 * @param {{ rootDir?: string, eol?: "lf" | "native" }} [options]
 * @returns {string}
 */
export function readCloudRendererFamilySourceSync({
  rootDir = CLOUD_RENDERER_DIR,
  eol = "lf",
} = {}) {
  const joined = CLOUD_RENDERER_FAMILY_FILENAMES.map((filename) =>
    fs.readFileSync(path.join(rootDir, filename), "utf8"),
  ).join("\n");
  return eol === "lf" ? joined.replace(/\r\n/g, "\n") : joined;
}

/**
 * Asynchronously reads and concatenates the cloud renderer family sources.
 *
 * @param {{ rootDir?: string, eol?: "lf" | "native" }} [options]
 * @returns {Promise<string>}
 */
export async function readCloudRendererFamilySource({
  rootDir = CLOUD_RENDERER_DIR,
  eol = "lf",
} = {}) {
  const parts = await Promise.all(
    CLOUD_RENDERER_FAMILY_FILENAMES.map((filename) =>
      readFile(path.join(rootDir, filename), "utf8"),
    ),
  );
  const joined = parts.join("\n");
  return eol === "lf" ? joined.replace(/\r\n/g, "\n") : joined;
}
