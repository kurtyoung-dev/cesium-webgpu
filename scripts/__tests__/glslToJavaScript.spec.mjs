// The GLSL step deletes the modules of shaders that no longer exist. The
// modules under Shaders/WebGPU are written by the WGSL step, so no .glsl file
// matches them, and a step that takes them for leftovers empties the engine's
// WebGPU shaders for every task that runs after it.
// @purpose Regression that both GLSL-to-JavaScript steps remove stale GLSL modules and leave the WGSL modules in place.
// @status ACTIVE

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { withLaneTmp } from "../../Tools/lib/lane-tmp.mjs";

const SHADERS = "packages/engine/Source/Shaders";

for (const module of ["build-utilities.js", "build.js"]) {
  test(`${module} removes stale GLSL modules and keeps the WGSL ones`, () =>
    withLaneTmp("glsl-step-", (directory) => {
      const at = (relative) => path.join(directory, relative);
      const write = (relative, text) => {
        mkdirSync(path.dirname(at(relative)), { recursive: true });
        writeFileSync(at(relative), text);
      };
      write(`${SHADERS}/Kept.glsl`, "void main() {}\n");
      write(`${SHADERS}/Stale.js`, "export default '';\n");
      write(`${SHADERS}/Builtin/Functions/one.glsl`, "float czm_one() {}\n");
      write(`${SHADERS}/WebGPU/BasicColor.js`, "export default '';\n");
      write(`${SHADERS}/WebGPU/Ocean/OceanSurface.js`, "export default '';\n");
      write("Build/.keep", "");

      const url = new URL(`../${module}`, import.meta.url).href;
      execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `const { glslToJavaScript } = await import(${JSON.stringify(url)});
           await glslToJavaScript(false, "Build/minifyShaders.state", "engine");`,
        ],
        { cwd: directory, stdio: "pipe" },
      );

      assert.ok(existsSync(at(`${SHADERS}/Kept.js`)), "Kept.js was written");
      assert.ok(!existsSync(at(`${SHADERS}/Stale.js`)), "Stale.js is gone");
      assert.ok(existsSync(at(`${SHADERS}/WebGPU/BasicColor.js`)));
      assert.ok(existsSync(at(`${SHADERS}/WebGPU/Ocean/OceanSurface.js`)));
    }));
}
