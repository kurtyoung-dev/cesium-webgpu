// @purpose Loads the production cloud renderer for progressive-startup tests and can restore the previous forecast skip in memory.
// @status ACTIVE

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bundle } from "./lib/engine-stub-bundler.mjs";
import { loadStartupEngine } from "./cloud-march-startup-test-support.mjs";

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const webgpu = path.join(root, "packages/engine/Source/Renderer/WebGPU");

export async function loadProgressiveEngine({
  restoreForecastSkip = false,
} = {}) {
  if (!restoreForecastSkip) return loadStartupEngine();
  const kit = fs.readFileSync(
    path.join(
      root,
      "Tools/visual-regression/webgpu-cloud-godray-current-mask-order.spec.mjs",
    ),
    "utf8",
  );
  const start = kit.indexOf("const REAL_MASK_PATHS = [");
  const end = kit.indexOf("const REAL_INTEGRATION_PATHS", start);
  assert.ok(start >= 0 && end > start);
  // eslint-disable-next-line no-new-func -- test harness executes the shipped source text it asserts on
  const real = new Function(
    `${kit.slice(start, end)}; return REAL_MASK_PATHS;`,
  )();
  const source = [
    'export { executeProceduralClouds, ensureCloudCache, destroyProceduralCloudResources } from "./WebGPUProceduralCloudRenderer.js";',
    'export { ShaderDefineHi } from "./WebGPUShaderDefines.js";',
  ].join("\n");
  return bundle({
    path: path.join(webgpu, "CloudProgressiveStartupTestHarness.ts"),
    source,
    real,
    stubSources: Object.fromEntries(
      [
        ...fs
          .readFileSync(
            path.join(webgpu, "WebGPUProceduralCloudRenderer.ts"),
            "utf8",
          )
          .matchAll(
            /^import \w+ from "(\.\.\/\.\.\/Shaders\/WebGPU\/Environment\/\w+\.js)";/gm,
          ),
      ].map(([, specifier]) => [
        specifier,
        "export default " +
          JSON.stringify(
            fs.readFileSync(
              path.resolve(
                root,
                "packages/engine/Source",
                specifier.replace("../../", "").replace(/\.js$/, ".wgsl"),
              ),
              "utf8",
            ),
          ) +
          ";",
      ]),
    ),
    preseed: [path.join(webgpu, "WebGPUProceduralCloudRenderer.ts")],
    overrides: [
      {
        basename: "WebGPUCloudMarchRecipe.ts",
        label: "restore progressive forecast skip",
        mutate(text) {
          const anchor = "): CloudMarchRecipe | null {";
          assert.equal(
            text.split(anchor).length - 1,
            1,
            "forecast function anchor must remain unique",
          );
          return text.replace(
            anchor,
            `${anchor}\n  if (config.cloudProgressiveStartup === true) return null;`,
          );
        },
      },
    ],
  });
}
