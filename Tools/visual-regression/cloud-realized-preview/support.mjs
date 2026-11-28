// @purpose Loads the actual realized preview proposal or installed live Source through existing cloud test readers.
// @status ACTIVE
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
let root = path.dirname(fileURLToPath(import.meta.url));
while (!fs.existsSync(path.join(root, "packages/engine/Source")))
  root = path.dirname(root);
export { root };
const single = path.join(
  root,
  "Tools/visual-regression/cloud-single-deck-preview",
);
export const kit = await import(
  pathToFileURL(path.join(single, "recipe-runtime.mjs")).href
);
export const viewKit = await import(
  pathToFileURL(path.join(single, "cloud-single-deck-preview-test-support.mjs"))
    .href
);
export const gpu = "packages/engine/Source/Renderer/WebGPU/";
const map = process.env.CLOUD_D2_REALIZED_OVERRIDES;
export const overrides = map
  ? JSON.parse(fs.readFileSync(path.resolve(map), "utf8"))
  : {};
export const reader = viewKit.sourceReader({ repoRoot: root, overrides });
const shared = await import(
  pathToFileURL(
    path.join(root, "Tools/visual-regression/lib/engine-shader-source.mjs"),
  ).href
);
export const source = shared.composeRendererTemplate(
  "Renderer/WebGPU/WebGPUProceduralCloudRenderer.ts",
  "PROCEDURAL_CLOUDS_SOURCE",
  (r) => reader.read("packages/engine/Source/" + r),
);
export const engine = kit.makeEngine();
export const H = engine.defines.ShaderDefineHi,
  E = engine.defines.ShaderDefineExt,
  P = engine.presets;
export const previewHi =
  H.CLOUD_NOISE_BAKED_ONLY |
  H.CLOUD_MORPHOLOGY_BASE_ONLY |
  H.CLOUD_LIGHTING_PREVIEW;
export const family = E.CLOUD_SINGLE_DECK_PREVIEW | E.CLOUD_REALIZED_PREVIEW;
export const hash = (s) => createHash("sha256").update(s).digest("hex");
export function packed() {
  const d = new Float32Array(196);
  d[74] =
    P.CLOUD_QF_NOISE_BAKED |
    P.CLOUD_QF_PLANET_DENSITY |
    P.CLOUD_QF_HIGH_PRECISION;
  return d;
}
export const sourceOff = engine.load(
  gpu + "WebGPUCloudRealizedPreview.ts",
).cloudRealizedPreviewSourceOff;
export const ext = (d = packed(), f = { preview: true }, knownOff = true) =>
  engine.recipe.cloudMarchDefinesExt(d, f, false, 0, knownOff);
/** The same request with `cloudSingleDeckSpecialization` set. */
export const extOn = (d = packed(), f = {}, knownOff = true) =>
  engine.recipe.cloudMarchDefinesExt(d, f, false, 0, knownOff, true);
export const tick = async () => {
  await Promise.resolve();
  await Promise.resolve();
};
export const read = reader.read;
export function ordinaryRecipes() {
  const rows = [],
    noises = [
      0,
      H.CLOUD_NOISE_BAKED_ONLY,
      H.CLOUD_NOISE_BAKED_ONLY | H.CLOUD_MORPHOLOGY_BASE_ONLY,
      H.CLOUD_NOISE_BAKED_ONLY | H.CLOUD_WEATHER_TRANSITION,
      H.CLOUD_NOISE_BAKED_ONLY |
        H.CLOUD_MORPHOLOGY_BASE_ONLY |
        H.CLOUD_WEATHER_TRANSITION,
    ];
  for (const typed of [false, true])
    for (const [pop, vertical] of [
      [false, false],
      [false, true],
      [true, true],
    ])
      for (const wind of [false, true])
        for (const single of wind ? [false, true] : [false])
          for (const noise of noises)
            for (const occupancy of [false, true])
              for (const emit of [false, true]) {
                const hi =
                  noise |
                  (pop ? H.CLOUD_WEATHER_POPULATIONS : 0) |
                  (vertical ? H.CLOUD_WEATHER_VERTICAL : 0) |
                  (wind ? H.CLOUD_GEOGRAPHIC_WIND : 0) |
                  (single ? H.CLOUD_SINGLE_LEVEL_WIND : 0) |
                  (occupancy ? H.CLOUD_SPATIAL_OCCUPANCY : 0) |
                  (emit ? H.CLOUD_MARCH_EMIT_RECONSTRUCTION : 0);
                rows.push({ hi, ext: typed ? E.CLOUD_WEATHER_MATERIAL : 0 });
              }
  rows.push(
    { hi: previewHi, ext: 0 },
    { hi: previewHi, ext: E.CLOUD_SINGLE_DECK_PREVIEW },
  );
  return rows;
}
