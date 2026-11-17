// @purpose Proves historical generic source bytes and the selected view/mask/shadow realization and ABI.
// @status ACTIVE
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  engine,
  source,
  E,
  previewHi,
  family,
  ordinaryRecipes,
  hash,
  root,
} from "./support.mjs";
const fixture = JSON.parse(
  fs.readFileSync(
    new URL("./fixtures/ordinary-hashes.json", import.meta.url),
    "utf8",
  ),
);
const off = engine.preprocess(
    source,
    0,
    previewHi,
    E.CLOUD_SINGLE_DECK_PREVIEW,
  ),
  on = engine.preprocess(source, 0, previewHi, family);
test("362 pinned current ordinary/final/ON/unknown source recipes stay byte exact", () => {
  const rows = ordinaryRecipes();
  assert.equal(rows.length, 362);
  assert.equal(fixture.rows.length, rows.length);
  rows.forEach((r, i) => {
    assert.deepEqual(r, { hi: fixture.rows[i].hi, ext: fixture.rows[i].ext });
    assert.equal(
      hash(engine.preprocess(source, 0, r.hi, r.ext)),
      fixture.rows[i].sha256,
    );
  });
});
test("selected family removes legacy and weather graph, retains actual entrypoints and shader ABI", () => {
  for (const n of [
    "legacyCloudDensity",
    "legacyCloudBaseDensity",
    "legacyBakedBase",
    "legacyCloudDensityCoordinates",
    "worldToWeatherUV",
    "decodeWeatherChannels",
    "lightMarchCone",
  ])
    assert(!new RegExp("\\bfn\\s+" + n + "\\s*\\(").test(on), n);
  assert(!on.includes("if (cloud.weatherMapEnabled > 0.5)"));
  for (const n of [
    "vertexMain",
    "fragmentMain",
    "fragmentCloudMaskMain",
    "cloudShadowMain",
  ])
    assert(new RegExp("\\bfn\\s+" + n + "\\s*\\(").test(on), n);
  assert(on.includes("fn highPrecisionEnabled() -> bool {\n  return true;"));
  assert(on.includes("fn planetDensityEnabled() -> bool {\n  return true;"));
  for (const binding of [3, 4, 5])
    assert(on.includes("@binding(" + binding + ")"));
});
const naga = await import(
  pathToFileURL(
    path.join(root, "packages/engine/Source/ThirdParty/naga-wasm/naga_wasm.js"),
  ).href
);
naga.initSync({
  module: fs.readFileSync(
    path.join(
      root,
      "packages/engine/Source/ThirdParty/naga-wasm/naga_wasm_bg.wasm",
    ),
  ),
});
test("actual selected shader validates and retains every ordinary entrypoint and binding including 784B cloud and weather4/5", () => {
  const a = JSON.parse(naga.validate_wgsl(off)),
    b = JSON.parse(naga.validate_wgsl(on)),
    sort = (x) =>
      [...x].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  assert.deepEqual(sort(b.entryPoints), sort(a.entryPoints));
  assert.deepEqual(sort(b.bindings), sort(a.bindings));
  assert.equal(b.bindings.find((x) => x.name === "cloud").minBindingSize, 784);
  assert(b.bindings.some((x) => x.binding === 4));
  assert(b.bindings.some((x) => x.binding === 5));
});
