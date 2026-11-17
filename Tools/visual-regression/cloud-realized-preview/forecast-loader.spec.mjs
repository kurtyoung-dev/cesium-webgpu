// @purpose Keeps the progressive startup fixture on the actual resolved source-intent helper and kills an inert real helper.
// @status ACTIVE
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
let root = path.dirname(fileURLToPath(import.meta.url));
while (!fs.existsSync(path.join(root, "packages/engine/Source")))
  root = path.dirname(root);
const { bundle } = await import(
  pathToFileURL(
    path.join(root, "Tools/visual-regression/lib/engine-stub-bundler.mjs"),
  )
);
const fixture =
  process.env.CLOUD_D2_FORECAST_FIXTURE ||
  path.join(
    root,
    "Tools/visual-regression/webgpu-cloud-godray-current-mask-order.spec.mjs",
  );
const text = fs.readFileSync(fixture, "utf8");
const start = text.indexOf("const REAL_MASK_PATHS = ["),
  end = text.indexOf("const REAL_INTEGRATION_PATHS", start);
assert(start >= 0 && end > start);
// eslint-disable-next-line no-new-func -- test harness executes the shipped source text it asserts on
const real = new Function(
  text.slice(start, end) + ";return REAL_MASK_PATHS;",
)();
const webgpu = path.join(root, "packages/engine/Source/Renderer/WebGPU");
async function load(inert = false, paths = real) {
  return bundle({
    path: path.join(webgpu, "CloudForecastLoaderProof.ts"),
    source:
      'import { cloudRealizedPreviewSourceOff } from "./WebGPUCloudRealizedPreview.js"; export { cloudRealizedPreviewSourceOff };',
    real: paths,
    overrides: inert
      ? [
          {
            basename: "WebGPUCloudRealizedPreview.ts",
            label: "inert actual source-intent predicate",
            mutate(source) {
              // The return spans lines after formatting; match it under either line ending.
              const n = /return \(\s*config\.cloudWeatherMap === false &&/g;
              assert.equal((source.match(n) ?? []).length, 1);
              return source.replace(
                n,
                "return (false && config.cloudWeatherMap === false &&",
              );
            },
          },
        ]
      : [],
  });
}
function predicate(api) {
  const f = api.cloudRealizedPreviewSourceOff;
  assert.equal(f({}), false);
  assert.equal(f({ cloudWeatherMap: false }), true);
  assert.equal(
    f({ cloudWeatherMap: false, weatherProvider: { isPreparing: true } }),
    false,
  );
}
test("progressive fixture resolves the actual helper with strict source intent", async () => {
  assert(real.includes("WebGPUCloudRealizedPreview.ts"));
  predicate(await load());
});
test("missing actual helper and inert actual source predicate fail the same behavior", async () => {
  const missing = await load(
    false,
    real.filter((x) => x !== "WebGPUCloudRealizedPreview.ts"),
  );
  assert.equal(typeof missing.cloudRealizedPreviewSourceOff, "function");
  const proxy = missing.cloudRealizedPreviewSourceOff({});
  assert.equal(typeof proxy, "function");
  assert.equal(Boolean(proxy), true);
  assert.notEqual(proxy, true);
  assert.throws(() => predicate(missing), assert.AssertionError);
  const inert = await load(true);
  assert.throws(() => predicate(inert), assert.AssertionError);
});
