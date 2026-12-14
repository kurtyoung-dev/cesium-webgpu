// globe-terrain-default-variant-identity.spec.mjs - W-A1 of the water landing (R-3, PF-3).
// @purpose Pins that every default variant of GlobeTerrain.wgsl (the 32 lo-define combinations at definesHi 0, and with UNDERWATER_OPTICS alone) preprocesses to the shader a default WebGPU globe compiles at the pinned base (Batch 1724, cda48cc291; before that Batch 1722, and first the shader before the water landing), byte for byte outside the two uniform structs (whose allowed differences are comments, four padding words now named and the TileUniforms tail members appended after the last base member), with the MATERIAL_APPLY variants (a globe material is bound, so never the no-material default) allowed exactly one named hunk, the material's water-mask sample, and that the opt-in WATER_PROVIDER_PARITY variant is that shader plus exactly the three named water parity blocks; each check has a mutant that must turn it red.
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
// cda48cc291:<GlobeTerrain.wgsl>` (Batch 1724) through the engine preprocessor and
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
// THE BASE MOVED AGAIN at Batch 1724 (a seat call, `DEFERRED_WORK.md` row
// `GLOBE-DEFAULT-VARIANT-MOVED-IN-1724`). That batch, the second Antigravity
// intake, changed the default variant's code in 7 hunks (9 code lines out, 24
// in): an edge fade, a height gate and a cool tint for the cloud ground shadow,
// which a page switches on (`cloudShadowControl.x`); a storm flash behind
// `translucencyControl.w`, zero on a page that sets nothing; and the G-buffer
// normal of terrain without vertex normals, which was the constant a zero
// vertex normal decodes to and is now the ellipsoid normal. Only opt-in
// screen-space passes read that normal. The ten default cells of the landing
// probe were measured in Edge on the landing tree against Batch 1723; the
// reading is in the row. Tests 1, 2, 10 and 13 were red in Batch 1724 alone,
// because a table can only be computed from a commit that exists. The tables
// below are that commit's, computed with this file's own functions.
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
const BASE_COMMIT = "cda48cc291";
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
  "8a316e40d95b8c26f3dc2ebcf8899a41cbe2ddd71bff37fd69072ba348801075",
  "7b8b54690e77312fbb7f6e798ef3e73313dbb38b2ef857d3f9f2d0820e1023f8",
  "4f5e7095bb0e9410d1012c2f4eabe9b23e626c475d498c57ce7099f4f9188ba4",
  "1e98e2fed17fb125425e204325bbed8641082c3c13803e1ff7dcecd3fa344bdd",
  "bfcc843ddc8c6a203c9a35c07d03d5af7c7b929289a9716df9f14146b78bb50d",
  "e11860b23d99687206b555c054c0fb502f1d5ea3dee1199964d67c4f18098223",
  "bb152daea22422e7f8212d84834a683f0a246a76b65ad180e327434ae951b3ca",
  "dc4be41a031ef2905b61d3e0514c2354891eb87162408ae0c723bf959ebac9c9",
  "a074c1e2826c54c3d9b910d490da07351b61ec2d3a61ce411f81f758bef141a1",
  "b219cded26515a8ceb9af3a18e9a51774aa3fb1fb8e2f50daf5afccb2cc19527",
  "ac7d5ef839821ed4ede3793564f42c0917b75213e7b8ea186d6afa95a28baf09",
  "a6fbf67c3a2edc8b70e463c7dd0f9511dcc9e07d2376bde9bff3dd46e6a09b7e",
  "0efac2a5473f8e34e1c9f992c3980f14e604eb66d176e711269b5aa78481ae48",
  "3fc223e4d33008ad676b4e191f172b807eb56a0489edc89b34e735524a10cbff",
  "42c596cedc6b5cfdb4c190b9fcc8ffcea83d22f1b3ad9229728f9cf77c12af77",
  "78115c0d6dfbf5643999fe69b468eda3e8e5819ce7522e43f46fc32d65b08dc6",
  "2d2068a1def3e27883f05ba73ba84f0709bdce2e9b55b9414c25190282e7299e",
  "eb60d084799373a047143405e6671b63dabb5bccfc9bb519e509efbf5b6a6088",
  "3ac9515cb34ae507f1d718cde56542595f937837d0f9c79dc55388b2e2465042",
  "f3897abf331b947c0f7870f22bafd5065ef9dcc4a33e000e60c89a443a732a30",
  "8dd6c1b68687b6f12a3a512d5f4b98263ee4f879639242511503687290758a85",
  "50e45431fa1e1081f9582bf9e90fca13a447d2e4047355507bac0a02689ec7bd",
  "3e1cf3c1f1f5432efe16d70dd191560f105ce4add50bc612af2a3eb0eecdf510",
  "4300eb373c25ca474894f4161fc64bb1b1c59608fcb5d6db2d97646240d848e6",
  "287f03df665a59db2dfd803777ff7fcab3dcb1ae7497cc604e8789ecbfccbfea",
  "91045f17612147cd885110b75e5396ab5422837d84b4fab48bce74cf9664d567",
  "d39f1ecf4149418250de4e933d4e64b0ac9620ae5f43df2d91588360638cf05b",
  "e26e91375177aa8fffb1e49b367d3c373fec1d290c83fd63fdd1bcf555a6c787",
  "1a13936c0c3e44dc319156436e5fa4faa3307100ab7ee8d9884209152f2da9e1",
  "ae8a7ebdddabdebb343b9ee4689b56e346d46db3261d1e78d36e3120dcd9514b",
  "3856ece35014e1d768e11b4df34f0c882348c3e26c57425aef1e7b97b11b7de7",
  "5900ba3d07525af6efd7538b706005de27f97844eb3bff9e4a56ccfc3ba1da7c",
];

// sha256 of normaliseStructs(cutParityRegions(preprocess(base GlobeTerrain.wgsl,
// loMask(i), 0), false)), i = 0..31: the base with the two replaced regions cut.
const BASE_PARITY_CUT_SHA256 = [
  "b8e6997df3861598385f20381e4ddd313ee68dc3c9cf7594668f0d70a1b0fa8d",
  "b303580f181f9465e44efac989f5fdb74333937abdaccdb28f08fc2357d9481a",
  "6e6d07f8b680658d53cdc31a3643537b01eb5e1722895dfd2fd65fec63ddcc80",
  "de27fe4006ae4671d9a29116279b2182b508bc7fbf500f63b3da32aa4e6da359",
  "ee3248afbaaa1b41bb3c1deaf255809ed7df8733b86d85f6f866cb8662ee8601",
  "d5d986ab14b48bd93984acbca38319c226d00e29ea623e52a41b3a616ae8499a",
  "4c0c0055c3936c0e60aabc09ae2d49b90e0a17d353e7b5e68aab84081a981be9",
  "2aa377324f1cae1c467fcb6310bc6b5e1a6343c6f756265634a6a164c20ec3b4",
  "18bd6fed8e4635e11dde7914e64193ae191723b482bdbb1c08f5802641d41b2b",
  "91d37e90b58f2620617f969c4538db820af984d44088f5826cb1e047780b2216",
  "925affec3b93bf83712390b70088f57a283829e71331aa29377886e1e2127daa",
  "8b747b83c6000ce2fd292468788bc6e72fcb6d361052dfa2de87ae7334b3474d",
  "d358d2476cd71eac9b9a390dfec1e6c6c2a23c65ba0d2c8655801051d35ea7fe",
  "2fc59298742e4e4b70049435c526f024fc63bf4dab5a876ea8b1b8adb66f7b24",
  "cd74fd18f9edd8284fee3e5faaa57411940cc27e375512fe52a23f263a32f3dd",
  "75ffe6df7a9e18d90ae62e45f7e064672d13cf262123c668243149150c705b9c",
  "35a448d4786ab66b4390a0450c34c715ae5a66a5f73d8cff86fab0bb57577d9f",
  "6547f5b471216a1a1bf7eacc196098d3d8519e49619eeed89dd84b4651f5acf7",
  "46cfb5bb007ddbc413a84fccaf76e30197662243667703c29477361c78951512",
  "36ff79e7017196cff063af9a1aa7927bc1e129992ada7a85dc03528d4f5778e5",
  "e58ff7e61d0e84a46f6feaff3f235ebc1ab6bacb1f4bc0fc4ff685844a01b2ae",
  "168831d6e2d2ef5df875bd31b5dc349003329dcd979497f623eb51de165e0b2e",
  "bf132caf7909ac8358f0ac8f023c28c1ad3d04fd71969aa612afbdf4eae94699",
  "a90f9057722c0a1c8b6e641cfa5b8095700eac9897d2794f31565f1fd6a0a2a3",
  "dfe5f05f2da36e9a481ea216098960a04330f64aba3974869f16630c773a6352",
  "18957502a8c261b6ad06291693646e88faafc1d89c464a3a289a5240cb185500",
  "85204131a2177da97ca542276b4421ec9bd02378d640cc4139a272c13550dc87",
  "d140ce0f46abb39d3322ab4405fb0a9a0cd05b449c1fb0b93e013ea8faf2c0ff",
  "b7fbddc8fee4475a9e0881844150aacd769c50d199907cb4cdb24949d504d9bc",
  "fa9b6ee67e87e1cc7eb80fd03b7e7543ae00fac366d222ea162f05a6ddb38835",
  "b25367eb3c7c3e69018c2f960f81e8a90567708cf270c1a4d8f14446f32e9fdf",
  "b30b6e313ca02467a345aad604b12412f3c4742e87691cdca3d278ec2dd30bb9",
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
