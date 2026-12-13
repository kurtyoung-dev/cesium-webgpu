#!/usr/bin/env node
// Static validation of the PostProcess `_f16.wgsl` shader variants
// (PARITY-F16-POSTPROCESS) through naga's wgsl-in frontend + validator
// (Tools/shader-pipeline/naga-wasm-tools). Anything naga rejects —
// including `enable f16;` semantic errors — fails the run.
// @purpose Naga-WASM compile gate for every PostProcess *_f16.wgsl variant; exit 1 on rejection. For machines whose GPU lacks shader-f16.
// @status ACTIVE
//
// This is the compile-verification companion to
// probe-postprocess-f16.mjs for machines whose GPU does not grant the
// `shader-f16` device feature (e.g. NVIDIA Pascal), where the browser
// can never compile the f16 variants at runtime.
//
// Usage (from repo root): node Tools/visual-regression/validate-f16-wgsl.mjs
import { readFileSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import init, {
  validate_wgsl,
} from "../shader-pipeline/naga-wasm-tools/naga_wasm_tools.js";
import { preprocess, shaderDefines } from "./lib/wgsl-variant.mjs";

const { ShaderDefineExt } = shaderDefines;
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..");
await init({
  module_or_path: readFileSync(
    join(
      here,
      "..",
      "shader-pipeline",
      "naga-wasm-tools",
      "naga_wasm_tools_bg.wasm",
    ),
  ),
});

const F16_SHADERS = [
  "AmbientOcclusionGenerate.wgsl",
  "AmbientOcclusionModulate.wgsl",
  "BloomComposite.wgsl",
  "BrightPass.wgsl",
  "ColorGrading.wgsl",
  "DepthOfField.wgsl",
  "FXAA.wgsl",
  "FidelityFXUpscale.wgsl",
  "GaussianBlur1D.wgsl",
  "GodRayComposite.wgsl",
  "GodRayGenerate.wgsl",
  "ScreenSpaceReflections.wgsl",
  "Tonemapping.wgsl",
];

const dir = join(repoRoot, "packages/engine/Source/Shaders/WebGPU/PostProcess");
let fail = 0;
for (const f of F16_SHADERS) {
  const src = preprocess(
    readFileSync(join(dir, f), "utf8"),
    0,
    0,
    ShaderDefineExt.SHADER_F16,
  );
  try {
    validate_wgsl(src);
    console.log(`OK    ${f} (SHADER_F16)`);
  } catch (e) {
    fail++;
    console.log(`FAIL  ${f} (SHADER_F16): ${String(e).slice(0, 500)}`);
  }
}
console.log(fail === 0 ? "ALL VALID" : `${fail} FAILED`);
process.exit(fail === 0 ? 0 : 1);
