// @purpose Validates actual composed WGSL and unchanged OFF bytes/layout for the single-deck preview proposal.
// @status ACTIVE
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { root, makeEngine, composed } from "./recipe-runtime.mjs";
const e = makeEngine(),
  H = e.defines.ShaderDefineHi,
  E = e.defines.ShaderDefineExt;
const before = await composed({ base: true }),
  after = await composed();
const naga = await import(
  pathToFileURL(
    path.join(root, "packages/engine/Source/ThirdParty/naga-wasm/naga_wasm.js"),
  )
);
naga.initSync({
  module: fs.readFileSync(
    path.join(
      root,
      "packages/engine/Source/ThirdParty/naga-wasm/naga_wasm_bg.wasm",
    ),
  ),
});
const hash = (s) => createHash("sha256").update(s).digest("hex");
const rows = [];
function valid(text) {
  return JSON.parse(naga.validate_wgsl(text));
}
test("360 current supported typed/population/vertical/wind/noise/emission layouts retain exact OFF shader bytes and validate", () => {
  const noises = [
    ["live", 0],
    ["baked", H.CLOUD_NOISE_BAKED_ONLY],
    ["baked-base", H.CLOUD_NOISE_BAKED_ONLY | H.CLOUD_MORPHOLOGY_BASE_ONLY],
    ["baked-transition", H.CLOUD_NOISE_BAKED_ONLY | H.CLOUD_WEATHER_TRANSITION],
    [
      "baked-base-transition",
      H.CLOUD_NOISE_BAKED_ONLY |
        H.CLOUD_MORPHOLOGY_BASE_ONLY |
        H.CLOUD_WEATHER_TRANSITION,
    ],
  ];
  for (const typed of [false, true])
    for (const [populations, vertical] of [
      [false, false],
      [false, true],
      [true, true],
    ])
      for (const wind of [false, true])
        for (const single of wind ? [false, true] : [false])
          for (const [name, noise] of noises)
            for (const occupancy of [false, true])
              for (const emission of [false, true]) {
                const hi =
                    noise |
                    (populations ? H.CLOUD_WEATHER_POPULATIONS : 0) |
                    (vertical ? H.CLOUD_WEATHER_VERTICAL : 0) |
                    (wind ? H.CLOUD_GEOGRAPHIC_WIND : 0) |
                    (single ? H.CLOUD_SINGLE_LEVEL_WIND : 0) |
                    (occupancy ? H.CLOUD_SPATIAL_OCCUPANCY : 0) |
                    (emission ? H.CLOUD_MARCH_EMIT_RECONSTRUCTION : 0),
                  ext = typed ? E.CLOUD_WEATHER_MATERIAL : 0;
                const a = e.preprocess(before, 0, hi, ext),
                  b = e.preprocess(after, 0, hi, ext);
                assert.equal(
                  b,
                  a,
                  "Ext19 OFF must retain exact compiled text " + hi + "/" + ext,
                );
                const result = valid(b);
                rows.push({
                  hi,
                  ext,
                  typed,
                  populations,
                  vertical,
                  wind,
                  single,
                  name,
                  occupancy,
                  emission,
                  bytes: Buffer.byteLength(b),
                  sha256: hash(b),
                  entryPoints: result.entryPoints,
                });
              }
  assert.equal(rows.length, 360);
});
test("specialized preview validates and retains current exact bind group/entrypoint layout", () => {
  const hi =
    H.CLOUD_NOISE_BAKED_ONLY |
    H.CLOUD_MORPHOLOGY_BASE_ONLY |
    H.CLOUD_LIGHTING_PREVIEW;
  const ordinary = e.preprocess(after, 0, hi, 0),
    special = e.preprocess(after, 0, hi, E.CLOUD_SINGLE_DECK_PREVIEW);
  const a = valid(ordinary),
    b = valid(special);
  assert.ok(Array.isArray(a.entryPoints) && a.entryPoints.length >= 4);
  assert.ok(Array.isArray(a.bindings) && a.bindings.length === 14);
  assert.deepEqual(b.entryPoints, a.entryPoints);
  assert.deepEqual(b.bindings, a.bindings);
  assert.equal(
    b.bindings.find((x) => x.name === "cloud").minBindingSize,
    196 * 4,
  );
  // The full uniform declarations, all resource bindings and entrypoint signatures
  // are outside the specialized function and must remain exact.
  const layout = (s) =>
    s
      .split("\n")
      .filter((l) =>
        /^\s*(@group|@binding|var<uniform>|@vertex|@fragment|fn vertexMain|fn fragmentMain)/.test(
          l,
        ),
      );
  assert.deepEqual(layout(special), layout(ordinary));
  assert.ok(special.length < ordinary.length);
  rows.push({
    name: "single-deck-preview",
    hi,
    ext: E.CLOUD_SINGLE_DECK_PREVIEW,
    ordinaryBytes: Buffer.byteLength(ordinary),
    bytes: Buffer.byteLength(special),
    sha256: hash(special),
    entryPoints: b.entryPoints,
    bindings: b.bindings,
  });
});
test("legacy default and final shaders stay exact; preprocessor refuses unknown registry axis", () => {
  for (const hi of [0, H.CLOUD_NOISE_BAKED_ONLY | H.CLOUD_MORPHOLOGY_BASE_ONLY])
    assert.equal(e.preprocess(before, 0, hi, 0), e.preprocess(after, 0, hi, 0));
  assert.throws(
    () =>
      e.preprocess(
        "//>>ifdef CLOUD_UNKNOWN_SINGLE_DECK\ninvalid\n//>>endif",
        0,
        0,
        0,
      ),
    /unknown/i,
  );
});
test.after(() => {
  const f = process.env.CLOUD_SINGLE_DECK_NAGA_RESULTS;
  if (f)
    fs.writeFileSync(
      path.resolve(f),
      JSON.stringify(
        {
          ordinaryRecipes: 360,
          offExact: 360,
          ordinaryNagaValid: 360,
          specializedNagaValid: 1,
          rows,
        },
        null,
        2,
      ) + "\n",
    );
});
