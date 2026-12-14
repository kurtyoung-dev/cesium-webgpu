// globe-terrain-default-variant-identity.spec.mjs - W-A1 of the water landing (R-3, PF-3).
// @purpose Pins that every default variant of GlobeTerrain.wgsl (the 32 lo-define combinations at definesHi 0, and with UNDERWATER_OPTICS alone) preprocesses to the shader a default WebGPU globe compiles at the pinned base (Batch 1722, cfdba88562; before that the shader before the water landing), byte for byte outside the two uniform structs (whose allowed differences are comments, four padding words now named and the TileUniforms tail members appended after the last base member), with the MATERIAL_APPLY variants (a globe material is bound, so never the no-material default) allowed exactly one named hunk, the material's water-mask sample, and that the opt-in WATER_PROVIDER_PARITY variant is that shader plus exactly the three named water parity blocks; each check has a mutant that must turn it red.
// @status ACTIVE
//
// WHY. The water landing added about 2,800 lines to GlobeTerrain.wgsl. Before W-A1
// the default variant still carried some of them as dead or equivalent text (a
// rewritten foam body, the stochastic-wave and ellipsoid helpers, a hoisted wave
// fade, a new `computeEnhancedOcean` parameter, a re-derived ocean normal), which
// the compiler parses and validates on every default globe. The Edge executor's E11
// measured the WebGPU compile at 3400 -> 4029 ms. W-A1 put every water-only function,
// member use and branch behind `//>>ifdef ENHANCED_OCEAN`, with the shipped text in
// the `//>>else` arm, so the default variant IS the shipped shader.
//
// THE ALLOW-LIST, one hunk class at a time. Inside `struct CameraUniforms` and
// `struct TileUniforms` only:
//   - comments (no code);
//   - `_pad3` is named `vesselWakeGate` (the vessel-wake camera lane);
//   - `_pad4` is named `oceanTransitionDeficit` (the tier-transition fade lane);
//   - `oceanTideHeight: f32,` is declared at tile float 493, the implicit alignment
//     gap before the 8-byte-aligned `vec2<f32>` (the struct size and every offset are
//     unchanged; `TILE_UNIFORM_FLOATS` stays 496).
//   - `_padEyeCartographic` is named `oceanWaveSeconds` (the unwrapped wave clock
//     the opt-in classic waves read; water round 6).
//   - `TileUniforms` ends in `TILE_TAIL_MEMBERS` (`hasRawWaterMask` at float 496,
//     then `terrainPbrControl` at 497 and `terrainEnuPhase` at 498-499, the words
//     that were the explicit pad to 500), appended after `vectorMetersPerUv`. Only
//     as the struct's last three members: every base offset (0-495) is unchanged,
//     and the same lines anywhere else are a layout move the check sees.
//     `hasRawWaterMask` is read only inside MATERIAL_APPLY (below), the two
//     terrain members only inside their own terrain defines.
// A renamed or added word changes no instruction, and none moves a base offset.
//
// THE MATERIAL HUNK (`MATERIAL_WATER_MASK_HUNK`). MATERIAL_APPLY is set only when
// `globe.material` is bound, so a no-material globe never compiles it. Those 16
// variants are the base plus exactly one hunk between two fixed anchors: the
// base's `matInput.waterMask = 0.0` (a TODO) becomes GlobeFS.glsl's mask sample
// (NEW-WATER-GLOBE-MATERIAL-WATER-MASK). The check puts the base line back in
// place of the hunk, which must match the constant byte for byte, and then
// requires the base digest; a different hunk is not put back and mismatches.
// What the hunk does is pinned by executing it, in globe-classic-ocean-default-
// parity section H against GlobeFS.glsl's law. The 16 no-material variants
// take no hunk. Anything else, in or outside the structs, must be
// byte-identical: there is NO default move (seat ruling R-2026-10-23-S8).
//
// THE OPT-IN PARITY VARIANT (water round 6). GlobeFS.glsl's classic waves and
// coast band sit under the hi bit `WATER_PROVIDER_PARITY`, which the globe sets
// only while a water classification provider feeds it, each bounded in the
// shader by `// water-parity-r5 begin <name>` / `// water-parity-r5 end <name>`:
//   - `classic-wave-helper`: an insertion, GlobeFS.glsl's czm_getWaterNoise waves;
//   - `classic-waves`: replaces the wave march block of `computeEnhancedOcean`;
//   - `coast-band`: replaces the texel-footprint coast band with fwidth(mask).
// Tests 10-11 cut exactly those three blocks out of the parity variant (and the
// text they replace out of the base, between fixed anchors) and require the rest
// to equal the base. Their behaviour is pinned by globe-classic-ocean-default-parity
// section I, executed against the GLSL twin.
//
// THE REFERENCE. `BASE_VARIANT_SHA256` holds the sha256 of each base variant after
// the same allow-list normalisation, computed from `git show
// cfdba88562:<GlobeTerrain.wgsl>` (Batch 1722) through the engine preprocessor and
// the same restoring steps the working-tree shader takes;
// `BASE_PARITY_CUT_SHA256` the same with the two replaced regions cut between
// their anchors. When the base commit is reachable (a full clone), test 3
// recomputes both tables from it, so neither can drift from what it claims to be.
// A deliberate change to the default globe shader updates this table in its own
// reviewed batch (`NEW-WATER-DEFAULT-OCEAN-PARITY` is that batch for the ocean).
//
// THE BASE MOVED ONCE (a seat call, `DEFERRED_WORK.md` row
// `GLOBE-DEFAULT-VARIANT-MOVED-IN-1718`). Until Batch 1722 the base was
// `a999954e2b`, the shader before the water landing. Batch 1718 changed the
// default variant's code in 25 hunks (43 code lines out, 85 in), among them the
// ground atmosphere marched per vertex while the camera is inside the fog
// horizon, WebGL's 1.6 saturation of the ground atmosphere under HDR, the
// terrain-exaggeration normal and the 2D day/night terminator; Batches 1719 to
// 1722 changed comments only. Tests 1, 2, 10 and 13 were red from then on. What
// those hunks draw was measured in Edge on Batch 1716, 1717, 1718 and 1721: the
// default orbit view is pixel-identical on WebGPU, the HDR globe moved toward
// WebGL, and the ground views differ on 0.2 % of pixels or fewer, almost all by
// one level. The tables were then computed again at Batch 1722 with this
// file's own functions. The allow-list below names the water landing's
// differences from the older base and not Batch 1718's 25 hunks, and no test
// checks any longer that the list is the whole difference from `a999954e2b`.
// Against the new base each of its steps restores the same text on both sides,
// and every mutant test (5 to 7, 9, 11, 13 to 19) still detects.
//
// LINE ENDINGS: the repo checks out CRLF; every read is normalised to `\n`.
//
// Run: node --test Tools/visual-regression/globe-terrain-default-variant-identity.spec.mjs

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  ShaderDefine,
  ShaderDefineHi,
  preprocess,
  readEngineShader,
} from "./lib/wgsl-variant.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..");

const TERRAIN_REL = "Shaders/WebGPU/Globe/GlobeTerrain.wgsl";
const BASE_COMMIT = "cfdba88562";
const terrain = readEngineShader(TERRAIN_REL);

/** The five lo flags GlobeTerrain.wgsl reads, in the order the table enumerates them. */
const LO_FLAGS = [
  "GEODETIC_NORMAL",
  "LOG_DEPTH",
  "GLOBE_IMAGERY_REDUCED",
  "MATERIAL_APPLY",
  "CAPTURE_MODE",
];

function loMask(combination) {
  let mask = 0;
  LO_FLAGS.forEach((flag, bit) => {
    if (combination & (1 << bit)) {
      mask |= ShaderDefine[flag];
    }
  });
  return mask;
}

/** The CameraUniforms tail after `eyeEllipsoidCurvature` (floats 262-271), comments stripped. */
const CAMERA_TAIL_MEMBERS = [
  "rovSpotlightGain: f32,",
  "emergenceWetness: f32,",
  "waterCameraControl: vec4<f32>,",
  "waterWaveGroupControl: vec4<f32>,",
];

/** Restore `_padEyeCurvature: vec2<f32>,` where the water camera tail ends the struct. */
function dropCameraTail(lines) {
  const end = lines.length - 1 - CAMERA_TAIL_MEMBERS.length;
  const tail = lines.slice(end, lines.length - 1);
  return tail.length === CAMERA_TAIL_MEMBERS.length &&
    tail.every((line, k) => line === CAMERA_TAIL_MEMBERS[k])
    ? [
        ...lines.slice(0, end),
        "_padEyeCurvature: vec2<f32>,",
        lines[lines.length - 1],
      ]
    : lines;
}

/** The TileUniforms tail after `vectorMetersPerUv` (floats 496-499), comments stripped. */
const TILE_TAIL_MEMBERS = [
  "hasRawWaterMask: f32,",
  "terrainPbrControl: f32,",
  "terrainEnuPhase: vec2<f32>,",
];

/** Drop the tail members only where they are the struct's last members. */
function dropTileTail(lines) {
  const end = lines.length - 1 - TILE_TAIL_MEMBERS.length;
  const tail = lines.slice(end, lines.length - 1);
  return tail.length === TILE_TAIL_MEMBERS.length &&
    tail.every((line, k) => line === TILE_TAIL_MEMBERS[k])
    ? [...lines.slice(0, end), lines[lines.length - 1]]
    : lines;
}

/** The allow-list: inside the two uniform structs, drop comments and the tail, map the three words. */
function normaliseStructs(text) {
  return text.replace(
    /^struct (CameraUniforms|TileUniforms) \{[\s\S]*?^\}/gm,
    (block, name) => {
      const lines = block
        .split("\n")
        .map((line) => line.replace(/\/\/.*$/, "").trim())
        .filter((line) => line.length > 0 && line !== "oceanTideHeight: f32,");
      return (
        name === "TileUniforms" ? dropTileTail(lines) : dropCameraTail(lines)
      )
        .join("\n")
        .replace(/\bvesselWakeGate: f32,/, "_pad3: f32,")
        .replace(/\boceanTransitionDeficit: f32,/, "_pad4: f32,")
        .replace(/\boceanWaveSeconds: f32,/, "_padEyeCartographic: f32,");
    },
  );
}

const MATERIAL_AFTER = "  matInput.aspect = input.v_aspect;\n";
const MATERIAL_BEFORE = "  let m = czm_getMaterial(matInput);\n";
const MATERIAL_BASE_LINE =
  "  matInput.waterMask = 0.0;  // TODO wire from water-mask texture path\n";
/** The one hunk a MATERIAL_APPLY variant may carry, as the preprocessor emits it. */
const MATERIAL_WATER_MASK_HUNK = [
  "  // GlobeFS.glsl's `materialInput.waterMask = mask` under HAS_WATER_MASK:",
  "  // the tile coordinates translated and scaled into the mask, V flipped, the",
  "  // red channel. Gated on the mask alone, not on `flags.x`, because WebGL hands",
  "  // the material the mask with `globe.showWaterEffect` off (the water-mask",
  "  // elevation demo turns it off). Without a mask it stays 0.0 (GLSL leaves the",
  "  // member unwritten).",
  "  var matWaterMask = 0.0;",
  "  if (tile.hasRawWaterMask > 0.5) {",
  "    let matWmTS = tile.waterMaskTranslationAndScale;",
  "    let matWaterUVUnflipped = geoUV * matWmTS.zw + matWmTS.xy;",
  "    let matWaterUV = vec2<f32>(matWaterUVUnflipped.x, 1.0 - matWaterUVUnflipped.y);",
  "    matWaterMask = textureSampleLevel(waterMaskTexture, waterMaskSampler, matWaterUV, 0.0).r;",
  "  }",
  "  matInput.waterMask = matWaterMask;",
  "",
].join("\n");

/**
 * Put the base material line back where the variant carries exactly
 * `MATERIAL_WATER_MASK_HUNK` between the two anchors. A variant without the
 * material block (no MATERIAL_APPLY), or with any other text there, is
 * returned unchanged, so the digest comparison sees it.
 *
 * @returns {{text: string, restored: boolean}}
 */
function restoreMaterialBase(variant) {
  const i = variant.indexOf(MATERIAL_AFTER);
  if (i < 0 || variant.split(MATERIAL_AFTER).length !== 2) {
    return { text: variant, restored: false };
  }
  const from = i + MATERIAL_AFTER.length;
  const to = variant.indexOf(MATERIAL_BEFORE, from);
  if (to < 0 || variant.slice(from, to) !== MATERIAL_WATER_MASK_HUNK) {
    return { text: variant, restored: false };
  }
  return {
    text: variant.slice(0, from) + MATERIAL_BASE_LINE + variant.slice(to),
    restored: true,
  };
}

/**
 * Exact pipeline-specialization override hunks (`OVR_REVERSE_Z` far-plane Z
 * clamp and `OVR_GLOBE_ALLOW_DISCARD` Early-Z discard gates). Every default and
 * parity variant must carry each hunk at its exact count; restoring the base
 * text lets the digest table stay anchored directly to `BASE_COMMIT`.
 */
const PIPELINE_OVERRIDE_HUNKS = [
  {
    count: 1,
    current: [
      "  return (rayleigh + mie) * camera.atmosphereLightDirectionAndIntensity.w;",
      "}",
      "",
      "// Pipeline-overridable specialization flags:",
      "// - `OVR_REVERSE_Z`: selects Reverse-Z (`z = 0` far plane) vs Forward-Z (`z = w`",
      "//   far plane) for the orbital far-plane clip clamp in `processVertex`.",
      "// - `OVR_GLOBE_ALLOW_DISCARD`: specializes out fragment `discard` paths when",
      "//   no clipping planes, clipping polygons, cartographic limit rectangle, or",
      "//   enhanced-ocean sea-level lid cutout is active, preserving hardware Early-Z.",
      "override OVR_REVERSE_Z: bool = false;",
      "override OVR_GLOBE_ALLOW_DISCARD: bool = true;",
      "",
      "fn processVertex(position: vec3<f32>, textureCoordinates: vec2<f32>,",
    ].join("\n"),
    base: [
      "  return (rayleigh + mie) * camera.atmosphereLightDirectionAndIntensity.w;",
      "}",
      "",
      "fn processVertex(position: vec3<f32>, textureCoordinates: vec2<f32>,",
    ].join("\n"),
  },
  {
    count: 1,
    current: [
      "  out.position.z = select(",
      "    min(out.position.z, out.position.w),",
      "    max(out.position.z, 0.0),",
      "    OVR_REVERSE_Z,",
      "  );",
    ].join("\n"),
    base: "  out.position.z = min(out.position.z, out.position.w);",
  },
  {
    count: 2,
    current:
      "  if (OVR_GLOBE_ALLOW_DISCARD && globeClipByPlanes(input.v_positionEC)) { discard; }",
    base: "  if (globeClipByPlanes(input.v_positionEC)) { discard; }",
  },
  {
    count: 1,
    current:
      "  if (OVR_GLOBE_ALLOW_DISCARD && effects.clippingPolygonCount > 0u) {",
    base: "  if (effects.clippingPolygonCount > 0u) {",
  },
  {
    count: 1,
    current: "  if (OVR_GLOBE_ALLOW_DISCARD && tile.flags.y > 0.5) {",
    base: "  if (tile.flags.y > 0.5) {",
  },
];

function restorePipelineOverrideBase(variant) {
  let out = variant;
  for (const { count, current, base } of PIPELINE_OVERRIDE_HUNKS) {
    const parts = out.split(current);
    if (parts.length - 1 !== count) {
      return { text: variant, restored: false };
    }
    out = parts.join(base);
  }
  return { text: out, restored: true };
}

const PARITY_MARK = "// water-parity-r5";
const PARITY_INSERTIONS = ["classic-wave-helper"];
const PARITY_REPLACEMENTS = [
  {
    name: "classic-waves",
    after: "  let showOceanWaves = tile.flags.z > 0.5;\n",
    before: "  // Classic WebGL-parity ocean styling, the default.\n",
  },
  {
    name: "coast-band",
    after: "    // mask footprint per pixel increases at lower zoom.\n",
    before:
      "    let coastCoverage = smoothstep(0.5 - coastBand, 0.5 + coastBand, waterMask);\n",
  },
];

/**
 * Cut the parity hunks out of a preprocessed WATER_PROVIDER_PARITY variant. On the
 * shader side (`marked`) each region must be exactly its BEGIN/END block; on
 * the base side the same anchors bound the shipped text the block replaced.
 */
function cutParityRegions(text, marked) {
  let out = text;
  if (marked) {
    for (const name of PARITY_INSERTIONS) {
      const begin = `${PARITY_MARK} begin ${name}\n`;
      const end = `${PARITY_MARK} end ${name}\n`;
      const i = out.indexOf(begin);
      const j = out.indexOf(end);
      assert.ok(
        i >= 0 && j > i && out.split(begin).length === 2,
        `one ${name} block`,
      );
      // An insertion: the base has nothing in its place.
      out = out.slice(0, i) + out.slice(j + end.length);
    }
  }
  for (const { name, after, before } of PARITY_REPLACEMENTS) {
    assert.equal(out.split(after).length - 1, 1, `one ${name} start anchor`);
    const i = out.indexOf(after) + after.length;
    const j = out.indexOf(before, i);
    assert.ok(j >= i, `${name} end anchor after its start`);
    const region = out.slice(i, j);
    if (marked) {
      const lines = region.replace(/\n+$/, "").split("\n");
      assert.match(lines[0], new RegExp(`^\\s*${PARITY_MARK} begin ${name}$`));
      assert.match(
        lines[lines.length - 1],
        new RegExp(`^\\s*${PARITY_MARK} end ${name}$`),
      );
    }
    out = out.slice(0, i) + `<<${name}>>\n` + out.slice(j);
  }
  return out;
}

const sha256 = (text) =>
  crypto.createHash("sha256").update(text, "utf8").digest("hex");

/**
 * sha256 of each normalised variant of `source` at a given hi word; with
 * `cut`, the parity regions are cut first (`marked`: the shader side, whose
 * regions must be exactly their blocks).
 */
function variantDigests(
  source,
  definesHi,
  { cut = false, marked = true } = {},
) {
  return Array.from(
    { length: 1 << LO_FLAGS.length },
    (ignored, combination) => {
      const preprocessed = preprocess(source, loMask(combination), definesHi);
      const afterOverrides = restorePipelineOverrideBase(preprocessed).text;
      const variant = restoreMaterialBase(afterOverrides).text;
      return sha256(
        normaliseStructs(cut ? cutParityRegions(variant, marked) : variant),
      );
    },
  );
}

/** The combinations whose variant differs from the base table, byte for byte. */
function mismatches(source, definesHi) {
  const digests = variantDigests(source, definesHi);
  return digests
    .map((digest, combination) =>
      digest === BASE_VARIANT_SHA256[combination] ? -1 : combination,
    )
    .filter((combination) => combination >= 0);
}

/** The combinations whose parity variant, its three blocks cut, differs from the base. */
function parityMismatches(source) {
  const digests = variantDigests(source, ShaderDefineHi.WATER_PROVIDER_PARITY, {
    cut: true,
  });
  return digests
    .map((digest, combination) =>
      digest === BASE_PARITY_CUT_SHA256[combination] ? -1 : combination,
    )
    .filter((combination) => combination >= 0);
}

// sha256 of normaliseStructs(preprocess(base GlobeTerrain.wgsl, loMask(i), 0)),
// i = 0..31.
const BASE_VARIANT_SHA256 = [
  "15ff593f40b67b18d60ef1c39c203f97893b7f48ef0ef0f86bf39a913a15f2b4",
  "b145f8eabc7f08afd3bf67a7c8f1713bbcddf78b155415cb9052407986b73ac3",
  "770ee0b131644953f75086c5754235158a407f4971680688a8df1a8d8c3ed358",
  "0b8a3e8fdd824e922cd70bdd7cef1053ed88d78aa1648e9fd35e3c72b3d82ff8",
  "414ffd380adb12a1d9fdf191f08d022ead5040a0771a0e25c1124ff67c48c138",
  "a5f911b2fea6b24d15ea075a63d4815499bd592088ac5d3b991cad2c4dec20d0",
  "f3bc1de32329d943a68ade76bba9768acbc470cd7975183176746591c63e109b",
  "3969891f324cc7c0a39de5cc099e703b24e45a6e7e56b4fb14aab566329425f5",
  "c1f44bde77cc194ed9f53ba27df946c68528b067a40977fbe4f9465e35551004",
  "aef8dcf9d8504e609a1aa4957cb4f7d144875526f489fe6f72e84319cb3910e1",
  "320ccc18960dda2830712397f9b91d01e6e5f6821446540f8a89f1f21901f2cb",
  "0a0fa77c79093cfd786d2557760a9e5d3c02a54eca5655034d547f8fdb4048bf",
  "3951f9d09f461ac8d231deb74445f9e33a9dc78dd8873528c67e856c77a736c3",
  "3953e8a16dae90fbb2be619b0547eb9d0e02239f580a78647c6b1a6c38566c38",
  "803e2c308e8c030c709efccbe21c1cded9dfe67105a7c8b381176709c4cd5099",
  "4c633e49309e2986f58094321c0e6154d606ee105beb80a0a63f1e0532ea53bd",
  "c2f1d06227d951fa36bd4b7f24a4a4bd782ce77057061986b1cce3c600edbef9",
  "46338d89f422f7eba361eadbf74f13be7f9919a7d07f4e289306ccd550e3d7c3",
  "44e5899f1d5adb403fb9cc4ab78959a89b80751686831c193436d532d85e69b8",
  "b4e180a12a6294a149bbe0cd19cb7d0f2180729b2cadbc4361c183fdefb84d5e",
  "d022752bd7c8de98cc83f416a7183e5573d3bf0e9a8ad9351eca7d4c59b741db",
  "1b738e7d196b601b58f4d45d15d603fd0d998d2741bfe28166d991fc9b20b3d7",
  "b1516e2e3b1695a1d1c516317b3b59476ddc007f2eb4c2f571a15925df168f3a",
  "179beaa6a14044fba04663a1a907e1e7f7a5177e2fa0404f1f9f9028e6e05aa3",
  "848b99a80b82588f514fb790b596733e73ca6481a992811b1ac98c9564d18df6",
  "d339133ed939118d13632bf39f3719c059d969016f5997cf04ed298f9023ea38",
  "543fd9a506147d445433d0729c64ff9d6f5f622a068c5051aedf54b104fd5bfd",
  "c728031eff0b184aaf6b293803ce31a6e5cea8672b0d9651e9a899c4b1ecc170",
  "9ed677d52e4708448d459c0e6f831b57d86033639161931bbf599591e2901a19",
  "7940db7f546abb20ba1451d7e2b785b4fe867226763bcdd7f6e26b56f1b5668b",
  "50232eeeb0a80be31f54da9269f5e668dbbd3064ba99517c607bbacd3969369a",
  "7767cfeac323d8613ffb8388afb1f9feba15ac880fb6c3eddb5a6fa10d328ba7",
];

// sha256 of normaliseStructs(cutParityRegions(preprocess(base GlobeTerrain.wgsl,
// loMask(i), 0), false)), i = 0..31: the base with the two replaced regions cut.
const BASE_PARITY_CUT_SHA256 = [
  "8c6a5ae4952a5f49466792f01bb9216e75053ac3bb3d17766567c3d3bd697b9d",
  "1f334d0aeb4ac9f31df1e616f5fa8f86052a8d5bcaf14973392a1a0b30bf8e74",
  "6772c4cbcbf905a0c4338345f2edba0143fdcf04bd28d89799b0f8dacad6d4f1",
  "d231c0631b09dcf597ceb5170cded9bba7d527ce2e772c35b829de2a5c1816f7",
  "29398efeec79023dfaa42bc5eeef82358c510132cea39b5e2c9ff3ef1d2d7cd8",
  "460386895efc1e146c28677ecf5a0dde6ded28935510cc2d9244c7364b0d21a4",
  "fe29593a5b6d9bec1b95b94f28723dd0f97ecb9a8648915f935e3680643322cc",
  "6d0f150c54726be43b0540977b10c8963c24744098c166bf981a8eeefe2926db",
  "9326e5a4d05587e14645f3fdbcfb5b649fc234d143a28945398f628f81e146d6",
  "e175f96c7609b751aa97db73d585b832629a323553efc239f657e1846b0c4fcb",
  "3f7a1632b994cae6b05c8bdd55c170db7ba6474949a16c39dca2e3a4f471d844",
  "1b3a1e167fdfdf23ed2d249c015eb9835e5060e786cea68a0f3d0439d0ab2d5b",
  "632c9956dfbbd2d59935f53b0533fcfb846fe467e53da8cf823f98d159de6b69",
  "cf6d3e99420fea2dac3efc6670b8347ed33a9a8bcad1524efdd45bb380087f29",
  "ff538aaadbab627de16d9d573a658ddad3ca8536f3424029b83015e546ff712d",
  "80db190ef0c7876360ba7e90d731bcc4b59d3b203a2436242c9ac230c96291e6",
  "2a5ca0ae8485b477d225aed965c229c990d0fc0763fdb0a231ea1557253c2ca6",
  "afbdd099ceab8d0004f2abb624d0183cc441aa24c240502f11904d028f042da8",
  "627d4159968b1704a164b554509b19968b91b02f57bfa25e225b24bafca86337",
  "d35cb3b035d80e3cc5a4ad19a6542f1a169936f52b0f4fa3199193b8f2a4c416",
  "8583e2714cfe0d239eaee7bd0a312e329605d8367909cb93bab45a543561bfd1",
  "207ced2e8d9f22cae746aeace1c54c120ac58aa7984d7fca638b99a68b77cc99",
  "f5af5afb4721b9ae81293cd881a235c29659f8fc14e07ba82abedc6dc3785b32",
  "fce2a3ecf747ad8696245b7ccebd6abd6556242cdccbb5f3bb658c26e2eeadc9",
  "31d179a160e3ba86a9964d1122a719ae458c9bff86db9d477ef2ce2c4435f7c7",
  "95132ab2fcb24032f104674bbbf0b5211785e4254af0f37a24eca6f3353baf32",
  "88f6eb9aa28ab80f79ee84f4017676eb7d82feec7bd704a27b4c501519f21797",
  "78ce8c8064fb3f7e92fde2d2d66d0ab66bb5ee917add041989e4a92668a8df72",
  "74d74ac59d0085716e30aeb7ef4b7293591fe8300778a509bde76bd5360ecb0c",
  "871f1be6b38e97d6a6bb9b40464a53dc6d4c7e4dcf6534093d25c4ba4a84016b",
  "d1d2c74d0c5c6ff3b498c23a5d10b8bd403e22b0882249dd34d041155005296e",
  "a134b01c1338110f068039b67d713d3d25e061581063fa5735466c95bc96bfac",
];

test("1: all 32 default variants (definesHi 0) equal the shipped shader under the allow-list, with nothing cut", () => {
  assert.deepEqual(mismatches(terrain, 0), []);
});

test("2: UNDERWATER_OPTICS alone changes no default variant (it only compiles inside the enhanced arm)", () => {
  assert.deepEqual(mismatches(terrain, ShaderDefineHi.UNDERWATER_OPTICS), []);
});

test("3: the table is the base commit's own variants (skipped when the base commit is not in this clone)", (t) => {
  const shown = spawnSync(
    "git",
    [
      "-C",
      root,
      "show",
      `${BASE_COMMIT}:packages/engine/Source/${TERRAIN_REL}`,
    ],
    { encoding: "utf8", maxBuffer: 1 << 26 },
  );
  if (shown.status !== 0) {
    t.skip(`${BASE_COMMIT} is not reachable here`);
    return;
  }
  const base = shown.stdout.replace(/\r\n/g, "\n");
  assert.deepEqual(variantDigests(base, 0), BASE_VARIANT_SHA256);
  assert.deepEqual(
    variantDigests(base, 0, { cut: true, marked: false }),
    BASE_PARITY_CUT_SHA256,
  );
});

test("4: the enhanced and the parity variants are not the default one (control: the checks can see the water text)", () => {
  assert.equal(mismatches(terrain, ShaderDefineHi.ENHANCED_OCEAN).length, 32);
  assert.equal(
    mismatches(terrain, ShaderDefineHi.WATER_PROVIDER_PARITY).length,
    32,
    "if the parity variant matched the table, test 1 would prove nothing about the gate",
  );
});

test("5 (mutant): a water function moved outside its ifdef is DETECTED", () => {
  // The stochastic-wave helper opens the enhanced-only helper block; moving the
  // block's `//>>ifdef` below it leaks one function body into every default variant.
  const opener =
    "//>>ifdef ENHANCED_OCEAN\n// Evaluates a zero-SFU (pure ALU triangle-quintic)";
  assert.equal(terrain.split(opener).length - 1, 1, "mutation anchor");
  const fnEnd = terrain.indexOf("\n}\n", terrain.indexOf(opener)) + 3;
  const mutant =
    terrain.slice(0, terrain.indexOf(opener)) +
    terrain.slice(
      terrain.indexOf(opener) + "//>>ifdef ENHANCED_OCEAN\n".length,
      fnEnd,
    ) +
    "//>>ifdef ENHANCED_OCEAN\n" +
    terrain.slice(fnEnd);
  assert.match(preprocess(mutant, 0, 0), /fn evaluateStochasticWaveField\(/);
  assert.equal(mismatches(mutant, 0).length, 32);
});

test("6 (mutant): a code change inside a uniform struct is DETECTED despite the allow-list", () => {
  const member = "  vectorCoverageRadius: f32,\n";
  assert.equal(terrain.split(member).length - 1, 1, "mutation anchor");
  const mutant = terrain.replace(member, "  vectorCoverageRadiusX: f32,\n");
  assert.equal(mismatches(mutant, 0).length, 32);
});

test("7 (mutant): a comment-only change OUTSIDE the structs is DETECTED (byte identity, not code identity)", () => {
  const line = "// Fog & Atmosphere\n";
  assert.ok(terrain.includes(line), "mutation anchor");
  const mutant = terrain.replace(line, "// Fog and Atmosphere\n");
  assert.equal(mismatches(mutant, 0).length, 32);
});

test("8: the parity blocks exist only in the WATER_PROVIDER_PARITY variant: none at defaults, none under ENHANCED_OCEAN", () => {
  const markers = (text) =>
    [...text.matchAll(/\/\/ water-parity-r5 begin (\S+)/g)]
      .map((m) => m[1])
      .sort();
  assert.deepEqual(markers(preprocess(terrain, 0, 0)), []);
  assert.deepEqual(
    markers(preprocess(terrain, 0, ShaderDefineHi.UNDERWATER_OPTICS)),
    [],
  );
  assert.deepEqual(
    markers(preprocess(terrain, 0, ShaderDefineHi.WATER_PROVIDER_PARITY)),
    ["classic-wave-helper", "classic-waves", "coast-band"],
  );
  for (const hi of [
    ShaderDefineHi.ENHANCED_OCEAN,
    ShaderDefineHi.ENHANCED_OCEAN | ShaderDefineHi.WATER_PROVIDER_PARITY,
  ]) {
    assert.deepEqual(markers(preprocess(terrain, 0, hi)), []);
  }
});

test("9 (mutant): a parity block leaked into the default arm is DETECTED", () => {
  // The coast-band block taken out of its gate: it then compiles in every
  // non-enhanced variant in place of the shipped band.
  const gate =
    "//>>ifdef WATER_PROVIDER_PARITY\n    // water-parity-r5 begin coast-band\n";
  const shipped =
    "    // water-parity-r5 end coast-band\n//>>else\n    let coastBand = clamp(maskScreenGrad * 1.5, 0.2, 0.5);\n//>>endif\n";
  assert.equal(terrain.split(gate).length - 1, 1, "mutation anchor");
  assert.equal(terrain.split(shipped).length - 1, 1, "mutation anchor");
  const mutant = terrain
    .replace(gate, "    // water-parity-r5 begin coast-band\n")
    .replace(shipped, "    // water-parity-r5 end coast-band\n");
  assert.match(preprocess(mutant, 0, 0), /water-parity-r5 begin coast-band/);
  assert.equal(mismatches(mutant, 0).length, 32);
});

test("10: every WATER_PROVIDER_PARITY variant is the base outside exactly the three named blocks", () => {
  assert.deepEqual(parityMismatches(terrain), []);
});

test("11 (mutant): a change on the line before a parity block is DETECTED in the parity variant", () => {
  const line =
    "  var tsPerturbationRatio: f32 = 1.0; // 1.0 = flat, 0.0 = vertical wave\n";
  assert.equal(terrain.split(line).length - 1, 1, "mutation anchor");
  const mutant = terrain.replace(
    line,
    "  var tsPerturbationRatio: f32 = 0.5; // 1.0 = flat, 0.0 = vertical wave\n",
  );
  assert.equal(parityMismatches(mutant).length, 32);
});

const MATERIAL_BIT = 1 << LO_FLAGS.indexOf("MATERIAL_APPLY");

test("12: the material hunk is put back in exactly the 16 MATERIAL_APPLY combinations, and the 16 no-material ones take no hunk", () => {
  for (const hi of [
    0,
    ShaderDefineHi.UNDERWATER_OPTICS,
    ShaderDefineHi.WATER_PROVIDER_PARITY,
  ]) {
    const restored = [];
    for (
      let combination = 0;
      combination < 1 << LO_FLAGS.length;
      combination++
    ) {
      if (
        restoreMaterialBase(preprocess(terrain, loMask(combination), hi))
          .restored
      ) {
        restored.push(combination);
      }
    }
    const material = Array.from({ length: 32 }, (ignored, c) => c).filter(
      (c) => (c & MATERIAL_BIT) !== 0,
    );
    assert.deepEqual(restored, material, `definesHi ${hi}`);
  }
});

test("13 (mutant): the material hunk without its V flip is DETECTED in every MATERIAL_APPLY variant and in no other", () => {
  const flipped =
    "    let matWaterUV = vec2<f32>(matWaterUVUnflipped.x, 1.0 - matWaterUVUnflipped.y);\n";
  assert.equal(terrain.split(flipped).length - 1, 1, "mutation anchor");
  const mutant = terrain.replace(
    flipped,
    "    let matWaterUV = vec2<f32>(matWaterUVUnflipped.x, matWaterUVUnflipped.y);\n",
  );
  assert.deepEqual(
    mismatches(mutant, 0),
    Array.from({ length: 32 }, (ignored, c) => c).filter(
      (c) => (c & MATERIAL_BIT) !== 0,
    ),
  );
});

test("14 (mutant): the tile tail members moved ahead of vectorMetersPerUv (a base offset moved) are DETECTED", () => {
  const tail =
    "  hasRawWaterMask: f32,\n" +
    terrain.slice(
      terrain.indexOf("  hasRawWaterMask: f32,\n") +
        "  hasRawWaterMask: f32,\n".length,
      terrain.indexOf("  terrainEnuPhase: vec2<f32>,\n") +
        "  terrainEnuPhase: vec2<f32>,\n".length,
    );
  const last = "  vectorMetersPerUv: vec2<f32>,\n";
  assert.equal(terrain.split(tail).length - 1, 1, "mutation anchor");
  assert.equal(terrain.split(last).length - 1, 1, "mutation anchor");
  const mutant = terrain.replace(tail, "").replace(last, tail + last);
  assert.equal(mismatches(mutant, 0).length, 32);
});

test("15 (mutant): a member appended after the tile tail is DETECTED", () => {
  const pad = "  terrainEnuPhase: vec2<f32>,\n";
  assert.equal(terrain.split(pad).length - 1, 1, "mutation anchor");
  const mutant = terrain.replace(pad, pad + "  extraTileTail: vec4<f32>,\n");
  assert.equal(mismatches(mutant, 0).length, 32);
});

test("16 (mutant): the camera tail members moved ahead of eyeToEnu (a base offset moved) are DETECTED", () => {
  const first = "  rovSpotlightGain: f32,\n";
  const lastMember = "  waterWaveGroupControl: vec4<f32>,\n";
  const start = terrain.indexOf(first);
  const end = terrain.indexOf(lastMember) + lastMember.length;
  assert.ok(start > 0 && end > start, "mutation anchor");
  const tail = terrain.slice(start, end);
  const anchor =
    "  eyeToEnu: mat3x3<f32>,\n  eyeEllipsoidCurvature: vec2<f32>,\n";
  assert.equal(terrain.split(anchor).length - 1, 1, "mutation anchor");
  const mutant = terrain.replace(tail, "").replace(anchor, tail + anchor);
  assert.equal(mismatches(mutant, 0).length, 32);
});

test("17 (mutant): a member appended after the camera tail is DETECTED", () => {
  const last = "  waterWaveGroupControl: vec4<f32>,\n";
  assert.equal(terrain.split(last).length - 1, 1, "mutation anchor");
  const mutant = terrain.replace(
    last,
    last + "  extraCameraTail: vec4<f32>,\n",
  );
  assert.equal(mismatches(mutant, 0).length, 32);
});

test("18 (mutant): a camera tail member of another type is DETECTED", () => {
  const retyped = "  emergenceWetness: f32,\n";
  assert.equal(terrain.split(retyped).length - 1, 1, "mutation anchor");
  const mutant = terrain.replace(retyped, "  emergenceWetness: vec2<f32>,\n");
  assert.equal(mismatches(mutant, 0).length, 32);
});

test("19 (mutant): tampering with either pipeline override hunk is DETECTED across all 32 default variants", () => {
  const zClamp = "    max(out.position.z, 0.0),\n";
  assert.equal(terrain.split(zClamp).length - 1, 1, "mutation anchor");
  const mutantZ = terrain.replace(zClamp, "    max(out.position.z, 0.5),\n");
  assert.equal(mismatches(mutantZ, 0).length, 32);

  const discardGate =
    "  if (OVR_GLOBE_ALLOW_DISCARD && tile.flags.y > 0.5) {\n";
  assert.equal(terrain.split(discardGate).length - 1, 1, "mutation anchor");
  const mutantDiscard = terrain.replace(
    discardGate,
    "  if (tile.flags.y > 0.5) {\n",
  );
  assert.equal(mismatches(mutantDiscard, 0).length, 32);
});
