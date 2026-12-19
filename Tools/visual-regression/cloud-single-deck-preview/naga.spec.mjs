// @purpose Validates actual composed WGSL and unchanged OFF bytes/layout for the single-deck preview proposal.
// @status ACTIVE
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { root, makeEngine, composed, census } from "./recipe-runtime.mjs";
import { stripOneSingleDeckBlock } from "./cloud-single-deck-preview-test-support.mjs";
const e = makeEngine(),
  H = e.defines.ShaderDefineHi,
  E = e.defines.ShaderDefineExt;
// Exercise the live generic arm even if the independently frozen source drifts.
// Remove only Ext19 here.
const after = (await composed()).replace(/\r\n/g, "\n");
const before = stripOneSingleDeckBlock(
  after.split("\n"),
  "//>>ifdef CLOUD_SINGLE_DECK_PREVIEW",
).join("\n");
assert.doesNotMatch(before, /CLOUD_SINGLE_DECK_PREVIEW/);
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
const historical = "not-run";
let offExact = 0;
let ordinaryNagaValid = 0;
let specializedNagaValid = 0;
let defaultAndFinal = false;
function valid(text) {
  return JSON.parse(naga.validate_wgsl(text));
}
function* ordinaryRecipes() {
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
                yield {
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
                };
              }
}

test("360 live OFF layouts retain generic shader bytes and validate", () => {
  const failures = [];
  for (const recipe of ordinaryRecipes()) {
    const { hi, ext } = recipe;
    const a = e.preprocess(before, 0, hi, ext);
    const b = e.preprocess(after, 0, hi, ext);
    const row = {
      ...recipe,
      bytes: Buffer.byteLength(b),
      sha256: hash(b),
      exact: a === b,
    };
    rows.push(row);
    if (row.exact) offExact++;
    else failures.push("Ext19 OFF changed " + hi + "/" + ext);
    try {
      const result = valid(b);
      assert.ok(
        Array.isArray(result.entryPoints) && result.entryPoints.length >= 4,
      );
      row.entryPoints = result.entryPoints;
      ordinaryNagaValid++;
    } catch (error) {
      row.error = String(error);
      failures.push(hi + "/" + ext + " " + row.error);
    }
  }
  assert.equal(rows.length, 360);
  assert.equal(failures.length, 0, failures.slice(0, 3).join("\n"));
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
  specializedNagaValid++;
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
  defaultAndFinal = true;
});
test.after(() => {
  const f = process.env.CLOUD_SINGLE_DECK_NAGA_RESULTS;
  if (f)
    fs.writeFileSync(
      path.resolve(f),
      JSON.stringify(
        {
          ordinaryRecipes: rows.length - specializedNagaValid,
          offExact,
          ordinaryNagaValid,
          specializedNagaValid,
          defaultAndFinal,
          historical,
          inputs: census(),
          rows,
        },
        null,
        2,
      ) + "\n",
    );
});
