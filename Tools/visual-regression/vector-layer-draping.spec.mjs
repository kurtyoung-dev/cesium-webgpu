// vector-layer-draping.spec.mjs — C11-213 / UP144-VECTOR-LAYER-WGSL acceptance.
// @purpose Acceptance for WebGPU vector-layer draping, polylines and polygon fills: GLSL-derived oracles vs real storage-buffer packer/WGSL indexing, ten named mutations.
// @status ACTIVE
//
// Pure Node, real modules, no browser:
//   node --test Tools/visual-regression/vector-layer-draping.spec.mjs
//
// WHAT THE ROW ASKED
// ------------------
// Upstream v1.144 (PR #13577) drapes clamped `BufferPolylineCollection`
// geometry onto terrain: `VectorPipeline` bakes a per-tile grid-indexed segment
// lookup, `VectorPipeline.packPolylineTextures` realizes it as five WebGL
// textures, and `VectorCommon.glsl::vectorPolylineRender` reads them back with
// `texelFetch` from the globe fragment shader under `#ifdef HAS_VECTOR_LAYER`.
// None of that existed on WebGPU: `GlobeTerrain.wgsl` had no vector path, and
// the bake unconditionally built WebGL `Texture` objects.
//
// WHAT SHIPPED (and why it is not a five-texture transliteration)
// ---------------------------------------------------------------
// `texelFetch` in the GLSL is not texture sampling — it is WebGL2's only way to
// random-access a buffer from a fragment shader (nearest, integer coords,
// power-of-two padding, no filtering). WebGPU has read-only storage buffers, and
// it also has a hard budget the GLSL never had: the globe pipeline layout
// charges `GLOBE_NON_IMAGERY_FRAGMENT_TEXTURES` = 12 fragment sampled textures
// besides the imagery slots, and on a default-limit adapter
// (`maxSampledTexturesPerShaderStage` = 16, the WebGPU spec floor) the reduced
// 4-slot imagery layout already lands on exactly 16. Five more sampled textures
// would take it to 21 and break the globe outright there. So the WGSL twin reads
// ONE storage buffer packed by `WebGPUVectorTileResources.packVectorTileWords`.
//
// That makes the packer the load-bearing new artifact, and this spec's core is
// an EQUIVALENCE PROOF over it:
//
//   * the ORACLE evaluates `VectorCommon.glsl`'s algorithm against the raw
//     `VectorTileData` CPU tables, including the power-of-two texel addressing
//     `vectorIndexToUv` + `texelFetch` imply. It is written from the GLSL, never
//     from the packer or the WGSL.
//   * the SUBJECT evaluates `GlobeTerrain.wgsl::vectorPolylineRender`'s index
//     arithmetic against the REAL packer's output, with every header word index
//     read out of the shader source rather than restated here.
//
// Both are run over a raster of sample points on real `packPolylineGrid` output.
// Agreement is what "the WGSL twin matches the GLSL" means operationally.
//
// MUTATIONS (each re-introduces a concrete defect and must be DETECTED)
// --------------------------------------------------------------------
//   M1  the original defect: WebGPU has no vector path at all (identity FS tail)
//   M2  the bake ignores the backend and builds WebGL textures anyway
//   M3  colour channel order flipped (BGRA) in the packed primitive record
//   M4  cell start read as `cellEnd[i]` instead of `cellEnd[i-1]` (off-by-one)
//   M5  segment→primitive indirection dropped (segment index used as material)
//   M6  a SINGULAR UV Jacobian inverted to the ZERO matrix instead of
//       abandoning the fragment (NEW-WEBGPU-VECTOR-DRAPING-HORIZONTAL-STREAKS)
//   M7  the singular-Jacobian guard restored to an exactly-zero-determinant
//       test, which a near-singular edge-on skirt walks straight through
//
// The polygon family (v1.144, re-gated in v1.145; section P) carries four
// more. They take a `p` suffix because `M7` above was already taken by the
// time this brief was written, and renumbering a mutation whose id is cited
// in the ledger would be worse than a suffix:
//   M7p  the polygon grid's cell start read as `cellEnd[i]` (off-by-one)
//   M8p  the polygon edge→primitive indirection dropped
//   M9p  the LAYOUT mutation: the packed polygon-edge run displaced by ONE
//        WORD with the header that points at it left untouched
//   M10p the defect this section closed: a polygons-only bake packed as `null`
//        and claimed by the backend anyway
//
// A mutation that the assertions still pass is a spec that proves nothing, so
// each is asserted to FAIL.
//
// WHY M6 NEEDED A NEW AXIS (and why the first five could not have caught it)
// -------------------------------------------------------------------------
// The evaluators below take `screenFromUv` PRE-INVERTED, because the GLSL takes
// it from `dFdx`/`dFdy` and a CPU evaluator cannot observe those. That put the
// INVERSION itself outside the equivalence proof — and the inversion is where
// the backends actually diverged. GLSL has an `inverse()` builtin; WGSL does
// not, so the WGSL twin hand-rolled one, and its singular-matrix fallback
// returned the ZERO matrix. Zero is not "no answer": it collapses
// `length(screenFromUv * offsetUv)` to 0, which is `< lineWidth` for the FIRST
// segment in the cell however far away that segment is.
//
// Terrain SKIRT quads make that fire on every tile. `HeightmapTessellator`
// derives a skirt vertex's u/v from the UNMOVED edge longitude/latitude, so a
// north/south skirt strip carries a bit-identical `v` (and an east/west strip a
// bit-identical `u`) — the Jacobian is EXACTLY singular, not nearly so. WebGL
// divides by that zero, compares against Inf/NaN, and drapes nothing; WebGPU
// painted the whole skirt ring of every vector-carrying tile with that tile's
// first segment colour. In the C11-213 acceptance frame that showed up as faint
// lines lying exactly on the level-6 tile-row boundaries.
//
// So this file now models the inversion on both sides (`glslScreenFromUv` /
// `wgslScreenFromUv`), pins the skirt precondition against the REAL tessellator
// (E1), and requires the zero-matrix fallback to be detected (M6).

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { enableEngineTsResolution } from "./lib/engine-ts-resolver.mjs";
import { readEngineShader } from "./lib/engine-shader-source.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..");

const glslCommonPath = path.join(
  root,
  "packages/engine/Source/Shaders/VectorCommon.glsl",
);
const glslGlobePath = path.join(
  root,
  "packages/engine/Source/Shaders/GlobeFS.glsl",
);
const layoutsPath = path.join(
  root,
  "packages/engine/Source/Renderer/WebGPU/WebGPUGlobeSurfaceLayouts.ts",
);
const rendererPath = path.join(
  root,
  "packages/engine/Source/Renderer/WebGPU/WebGPUGlobeSurfaceRenderer.ts",
);
const rendererBindGroupsPath = path.join(
  root,
  "packages/engine/Source/Renderer/WebGPU/WebGPUGlobeWaterAndMaterialBindGroups.ts",
);
const featureRenderersPath = path.join(
  root,
  "packages/engine/Source/Renderer/WebGPU/WebGPUFeatureRenderers.ts",
);
const vectorPipelinePath = path.join(
  root,
  "packages/engine/Source/Core/VectorPipeline.js",
);
const vectorProviderPath = path.join(
  root,
  "packages/engine/Source/Core/VectorProvider.js",
);

const wgsl = readEngineShader("Shaders/WebGPU/Globe/GlobeTerrain.wgsl", {
  eol: "native",
});
const glslCommon = fs.readFileSync(glslCommonPath, "utf8");
const glslGlobe = fs.readFileSync(glslGlobePath, "utf8");
const layoutsTs = fs.readFileSync(layoutsPath, "utf8");
const rendererTs =
  fs.readFileSync(rendererPath, "utf8") +
  "\n" +
  fs.readFileSync(rendererBindGroupsPath, "utf8");
const featureRenderersTs = fs.readFileSync(featureRenderersPath, "utf8");
const vectorPipelineJs = fs.readFileSync(vectorPipelinePath, "utf8");
const vectorProviderJs = fs.readFileSync(vectorProviderPath, "utf8");

enableEngineTsResolution();

const VectorPipeline = (await import(pathToFileURL(vectorPipelinePath).href))
  .default;

const engineModule = async (relative) => {
  const enginePath = path.join(root, "packages/engine/Source", relative);
  const fullPath =
    !fs.existsSync(enginePath) && relative.startsWith("Core/")
      ? path.join(root, "packages/core/Source", relative.slice(5))
      : enginePath;
  return (await import(pathToFileURL(fullPath).href)).default;
};

// Real modules — E1 measures the skirt UVs the singular Jacobian comes from
// rather than restating them.
const HeightmapTessellator = await engineModule("Core/HeightmapTessellator.js");
const Rectangle = await engineModule("Core/Rectangle.js");
const Cartesian2 = await engineModule("Core/Cartesian2.js");

const {
  packVectorTileWords,
  prepareWebGPUVectorTileData,
  resolveVectorTileBuffer,
  VECTOR_TILE_HEADER_WORDS,
  VECTOR_TILE_PLACEHOLDER_BYTES,
  VECTOR_TILE_GRID_WIDTH,
  VECTOR_TILE_GRID_HEIGHT,
  VECTOR_TILE_SEGMENT_COUNT,
  VECTOR_TILE_PRIMITIVE_COUNT,
  VECTOR_TILE_CELL_END_BASE,
  VECTOR_TILE_SEGMENTS_BASE,
  VECTOR_TILE_SEGMENT_PRIMITIVE_BASE,
  VECTOR_TILE_PRIMITIVES_BASE,
  VECTOR_TILE_POLYGON_GRID_WIDTH,
  VECTOR_TILE_POLYGON_GRID_HEIGHT,
  VECTOR_TILE_POLYGON_EDGE_COUNT,
  VECTOR_TILE_POLYGON_CELL_END_BASE,
  VECTOR_TILE_POLYGON_EDGES_BASE,
  VECTOR_TILE_POLYGON_EDGE_PRIMITIVE_BASE,
  VECTOR_PRIMITIVE_STRIDE,
  // A real function over real inputs, for the ground-metre section (F) below:
  // it is what stands between an unwritten uniform and an infinite
  // pixels-per-metre scale in the shader.
  vectorTileMetersPerUv,
} = await import(
  pathToFileURL(
    path.join(
      root,
      "packages/engine/Source/Renderer/WebGPU/WebGPUVectorTileResources.ts",
    ),
  ).href
);

// ═══════════════════════════════════════════════════════════════════════
// Header word indices, READ OUT OF THE SHADER. The packer and the shader
// are a matched pair; taking the subject evaluator's constants from the
// TS side alone would let the pair drift with the spec still green.
// ═══════════════════════════════════════════════════════════════════════

function wgslHeaderIndex(name) {
  const match = wgsl.match(new RegExp(`const ${name}: u32 = ([0-9]+)u;`));
  assert.ok(match, `GlobeTerrain.wgsl declares no ${name}`);
  return Number(match[1]);
}

const SHADER_HEADER = {
  gridWidth: wgslHeaderIndex("VECTOR_TILE_GRID_WIDTH"),
  gridHeight: wgslHeaderIndex("VECTOR_TILE_GRID_HEIGHT"),
  segmentCount: wgslHeaderIndex("VECTOR_TILE_SEGMENT_COUNT"),
  primitiveCount: wgslHeaderIndex("VECTOR_TILE_PRIMITIVE_COUNT"),
  cellEndBase: wgslHeaderIndex("VECTOR_TILE_CELL_END_BASE"),
  segmentsBase: wgslHeaderIndex("VECTOR_TILE_SEGMENTS_BASE"),
  segmentPrimitiveBase: wgslHeaderIndex("VECTOR_TILE_SEGMENT_PRIMITIVE_BASE"),
  primitivesBase: wgslHeaderIndex("VECTOR_TILE_PRIMITIVES_BASE"),
  polygonGridWidth: wgslHeaderIndex("VECTOR_TILE_POLYGON_GRID_WIDTH"),
  polygonGridHeight: wgslHeaderIndex("VECTOR_TILE_POLYGON_GRID_HEIGHT"),
  polygonEdgeCount: wgslHeaderIndex("VECTOR_TILE_POLYGON_EDGE_COUNT"),
  polygonCellEndBase: wgslHeaderIndex("VECTOR_TILE_POLYGON_CELL_END_BASE"),
  polygonEdgesBase: wgslHeaderIndex("VECTOR_TILE_POLYGON_EDGES_BASE"),
  polygonEdgePrimitiveBase: wgslHeaderIndex(
    "VECTOR_TILE_POLYGON_EDGE_PRIMITIVE_BASE",
  ),
};

// The primitive record's stride, read out of the SHADER for the same reason:
// three lanes share this run and the WGSL declaration is where a backend read
// resolves it. `wgslHeaderIndex`'s pattern matches any module-level `u32` const.
const SHADER_PRIMITIVE_STRIDE = wgslHeaderIndex("VECTOR_PRIMITIVE_STRIDE");

// ═══════════════════════════════════════════════════════════════════════
// The PRIMITIVES-RUN STRIDE, read out of the shader for the same reason the
// header indices are. The packer strides by the TS constant and the shader
// reads by this one; they are a matched pair, and the subject evaluator below
// deliberately takes THIS one so that leaving either side at the old value is
// a behavioural failure rather than a missing assertion.
// ═══════════════════════════════════════════════════════════════════════

function wgslConstantU32(name) {
  const match = wgsl.match(new RegExp(`const ${name}: u32 = ([0-9]+)u;`));
  assert.ok(match, `GlobeTerrain.wgsl declares no ${name}`);
  return Number(match[1]);
}

const WGSL_PRIMITIVE_STRIDE = wgslConstantU32("VECTOR_PRIMITIVE_STRIDE");

// ═══════════════════════════════════════════════════════════════════════
// The RECORD'S OWN ADDRESSING, read out of `vectorPrimitiveRecord`.
//
// The stride alone does not pin the layout: a record can be strided correctly
// and still be read one primitive along, or its two colour words swapped. Both
// of those are edits to three lines of the shader, and a model carrying its own
// copy of the offsets would stay green through either. These three reads are
// what make an on-disk shift of the pick run turn this file red.
// ═══════════════════════════════════════════════════════════════════════

const RECORD_BODY = wgslFunctionBody("vectorPrimitiveRecord");

/**
 * The primitive-index bias inside the record's base address. Canonically zero
 * (`primitivesBase + primitiveIndex * VECTOR_PRIMITIVE_STRIDE`); a shader that
 * reads `(primitiveIndex + 1)` records one primitive along, which is the layout
 * mutation this spec has to detect.
 */
function wgslRecordIndexBias() {
  const canonical =
    /let p = primitivesBase \+ primitiveIndex \* VECTOR_PRIMITIVE_STRIDE;/;
  if (canonical.test(RECORD_BODY)) {
    return 0;
  }
  const shifted = RECORD_BODY.match(
    /let p = primitivesBase \+ \(primitiveIndex \+ ([0-9]+)u\) \* VECTOR_PRIMITIVE_STRIDE;/,
  );
  assert.ok(
    shifted,
    "vectorPrimitiveRecord no longer addresses the run in a form this spec can read",
  );
  return Number(shifted[1]);
}

const WGSL_RECORD_INDEX_BIAS = wgslRecordIndexBias();

/** The word offset a named field is read at, inside the record. */
function wgslRecordWordOffset(field) {
  const match = RECORD_BODY.match(
    new RegExp(
      `record\\.${field} = unpack4x8unorm\\(vectorTileData\\[p( \\+ ([0-9]+)u)?\\]\\);`,
    ),
  );
  assert.ok(match, `vectorPrimitiveRecord no longer reads record.${field}`);
  return Number(match[2] ?? 0);
}

const WGSL_COLOR_WORD_OFFSET = wgslRecordWordOffset("color");
const WGSL_PICK_WORD_OFFSET = wgslRecordWordOffset("pickColor");

// ═══════════════════════════════════════════════════════════════════════
// PICK-COMPOSITE REACHABILITY, read out of the shader's own control flow.
//
// The pick path is three statements in three functions, and each of them can
// be made INERT without disappearing. A model that assumed they run would stay
// green while the shipped shader wrote `camera.pickColor` over every draped
// line — which is the defect this whole section exists to keep out. So the
// model asks the source whether each statement is REACHED, and an
// `if (false && …)` guard moves the model, not just a string match.
// ═══════════════════════════════════════════════════════════════════════

/**
 * Body of one WGSL function, by brace matching, with line comments stripped.
 * Throws when the function is gone, so a rename fails loudly.
 */
function wgslFunctionBody(name) {
  const stripped = wgsl.replace(/\/\/[^\n]*/g, "");
  const start = stripped.indexOf(`fn ${name}(`);
  assert.notEqual(start, -1, `GlobeTerrain.wgsl has no fn ${name}`);
  const open = stripped.indexOf("{", start);
  assert.notEqual(open, -1, `fn ${name} has no body`);
  let depth = 0;
  for (let i = open; i < stripped.length; i++) {
    if (stripped[i] === "{") {
      depth++;
    } else if (stripped[i] === "}") {
      depth--;
      if (depth === 0) {
        return stripped.slice(open + 1, i);
      }
    }
  }
  throw new Error(`fn ${name} has an unbalanced body`);
}

/**
 * Constant-folds a WGSL condition to `true`, `false`, or `null` (not decidable
 * without running the shader). Deliberately narrow: it folds only LITERAL
 * shapes, and answers `null` for everything else, so an ordinary runtime guard
 * is never mistaken for a dead one.
 *
 * LIMIT, stated, because `null` reads as LIVE at the call site: a guard on a
 * named `const` flag, a relational fold (`1 > 2`), a disjunction
 * (`false || false`), a non-numeric equality (`false == true`), or parens
 * around a whole conjunction (`(false && true)`) all fold to `null` and so
 * read as REACHED. Widening the literal set does not close the class — the
 * shape real code disables with is a named flag, and that needs declaration
 * resolution rather than folding. Gate `G PICK` on Edge covers the residue.
 */
function foldWgslCondition(condition) {
  let text = condition.replace(/\s+/g, " ").trim();
  // Normalise the literal-only spellings of a constant before folding, so a
  // pair of parentheses, a negation, or a comparison of two numeric literals
  // cannot smuggle an inert guard past this. Still deliberately narrow: only
  // operands that contain NO identifier are rewritten, so an ordinary runtime
  // guard is never mistaken for a dead one. Bounded at 8 passes.
  for (let pass = 0; pass < 8; pass++) {
    const previous = text;
    text = text
      .replace(/\(\s*(true|false)\s*\)/g, "$1")
      .replace(/!\s*true\b/g, "false")
      .replace(/!\s*false\b/g, "true")
      .replace(/\b(\d+)\s*(==|!=)\s*(\d+)\b/g, (_all, a, op, b) =>
        (op === "==") === (Number(a) === Number(b)) ? "true" : "false",
      )
      .trim();
    if (text === previous) {
      break;
    }
  }
  if (/\|\|/.test(text)) {
    return null;
  }
  if (
    text === "false" ||
    /^false\s*&&/.test(text) ||
    /&&\s*false\b/.test(text)
  ) {
    return false;
  }
  if (text === "true") {
    return true;
  }
  return null;
}

/**
 * Whether `needle` is REACHED inside `body`, rather than merely present in it.
 *
 * Walks the body tracking brace depth and the `if` / `else` guard each block
 * sits under; a block whose guard constant-folds to false is inert and so is
 * everything inside it. Throws when the needle is absent, so deletion is a
 * loud failure and inertness is a `false` — the two ways a statement stops
 * running, both caught, neither silently.
 *
 * LIMIT, stated: it models `if`/`else` guards only. A statement made
 * unreachable some other way (an early `return` above it, a loop bound that
 * cannot be entered) reads as live here; the naga leg and the Edge probe are
 * what cover those.
 */
function wgslStatementIsLive(body, needle) {
  assert.ok(
    body.includes(needle),
    `GlobeTerrain.wgsl no longer contains the statement: ${needle}`,
  );
  const dead = [];
  let pendingDead = null;
  let lastClosedDead = null;
  for (let i = 0; i < body.length; i++) {
    if (body.startsWith(needle, i)) {
      return !dead.some(Boolean);
    }
    const char = body[i];
    if (char === "{") {
      dead.push(pendingDead === true);
      pendingDead = null;
      continue;
    }
    if (char === "}") {
      lastClosedDead = dead.pop() === true;
      continue;
    }
    // `else` / `else if`: the previous block's guard decided this one's.
    if (
      body.startsWith("else", i) &&
      !/[A-Za-z0-9_]/.test(body[i - 1] ?? " ") &&
      !/[A-Za-z0-9_]/.test(body[i + 4] ?? " ")
    ) {
      pendingDead = lastClosedDead === false ? null : false;
      i += 3;
      continue;
    }
    if (
      body.startsWith("if", i) &&
      !/[A-Za-z0-9_]/.test(body[i - 1] ?? " ") &&
      !/[A-Za-z0-9_]/.test(body[i + 2] ?? " ")
    ) {
      const open = body.indexOf("(", i);
      assert.notEqual(open, -1, "an `if` with no condition");
      let depth = 0;
      let close = -1;
      for (let j = open; j < body.length; j++) {
        if (body[j] === "(") depth++;
        else if (body[j] === ")") {
          depth--;
          if (depth === 0) {
            close = j;
            break;
          }
        }
      }
      assert.notEqual(close, -1, "an `if` with an unbalanced condition");
      const folded = foldWgslCondition(body.slice(open + 1, close));
      pendingDead = folded === false ? true : null;
      i = close;
      continue;
    }
  }
  throw new Error(`unreachable: ${needle} was found but not walked to`);
}

const PICK_MAIN_BODY = wgslFunctionBody("fragmentPickMain");
const PICK_OVER_BODY = wgslFunctionBody("vectorPickColorOver");
const POLYLINE_RENDER_BODY = wgslFunctionBody("vectorPolylineRender");

/** The pick entry point runs the drape search for its index side effect. */
const WGSL_PICK_SEARCH_LIVE = wgslStatementIsLive(
  PICK_MAIN_BODY,
  "_ = vectorPolylineRender(",
);
/** …and writes the composite's answer rather than the globe's own colour. */
const WGSL_PICK_COMPOSITE_LIVE = wgslStatementIsLive(
  PICK_MAIN_BODY,
  "out.color = vectorPickColorOver(camera.pickColor);",
);
/** The colour path publishes the nearest primitive the pick path reads. */
const WGSL_PICK_INDEX_PUBLISHED = wgslStatementIsLive(
  POLYLINE_RENDER_BODY,
  "vectorPickPrimitiveIndex = i32(nearestPrimitiveIndex);",
);
// WHERE the shader publishes the index is as load-bearing as WHETHER it does.
// Above the coverage early-out, every fragment on a vector-carrying tile
// publishes `nearestPrimitiveIndex` — 0u for an empty cell — so the whole tile
// picks the first primitive while the COLOR pass stays byte-identical.
// `VectorCommon.glsl` publishes below its own early-out; parse the position
// rather than assume it.
const WGSL_PICK_PUBLISHED_BELOW_COVERAGE_EARLY_OUT = (() => {
  const publishAt = POLYLINE_RENDER_BODY.indexOf(
    "vectorPickPrimitiveIndex = i32(nearestPrimitiveIndex);",
  );
  const earlyOutAt = POLYLINE_RENDER_BODY.indexOf(
    "if (nearestEdgeDistance > coverageRadius) {",
  );
  // `indexOf` answers -1, and -1 COMPARES as a number: an anchor that was
  // reworded or reformatted would quietly decide this flag rather than fail.
  // Both anchors must be present for the comparison to carry any meaning.
  assert.notEqual(
    publishAt,
    -1,
    "vectorPolylineRender no longer publishes the pick index",
  );
  assert.notEqual(
    earlyOutAt,
    -1,
    "vectorPolylineRender's coverage early-out is no longer spelled " +
      "`if (nearestEdgeDistance > coverageRadius) {` — re-derive this anchor",
  );
  return publishAt > earlyOutAt;
})();
/** The composite answers with the covering primitive's own pick colour. */
const WGSL_PICK_RETURNS_PRIMITIVE_COLOR = wgslStatementIsLive(
  PICK_OVER_BODY,
  "return pickColor;",
);
/**
 * A zero pick word leaves the surface's own answer standing. Anchored on the
 * guard itself because both of this function's fallbacks return the same
 * expression; removing or falsifying the guard changes this text, and
 * `wgslStatementIsLive` throws on a needle that is no longer there.
 */
const WGSL_PICK_ZERO_FALLS_BACK = wgslStatementIsLive(
  PICK_OVER_BODY,
  "if (all(pickColor == vec4<f32>(0.0)))",
);

// ═══════════════════════════════════════════════════════════════════════
// The coverage radius — a value the two backends deliver by DIFFERENT
// mechanisms and must nonetheless agree on.
//
// GLSL picks it at compile time from `#ifdef VECTOR_ANTIALIAS`. WGSL cannot:
// its vector gate is a runtime read (a define would fork every globe pipeline
// variant), so the radius arrives as a tile-uniform float written by
// `WebGPUGlobeSurfaceTileUB` from the same `vectorProvider.antialias` the
// WebGL define is derived from. Both numbers are read out of their real
// sources here rather than restated, so the pair cannot drift with this spec
// still green.
// ═══════════════════════════════════════════════════════════════════════

function glslCoverageRadii() {
  const block = glslCommon.match(
    /#ifdef VECTOR_ANTIALIAS[\s\S]*?const float vectorCoverageRadius = ([0-9.]+);[\s\S]*?#else[\s\S]*?const float vectorCoverageRadius = ([0-9.]+);[\s\S]*?#endif/,
  );
  assert.ok(
    block,
    "VectorCommon.glsl no longer declares vectorCoverageRadius under #ifdef VECTOR_ANTIALIAS",
  );
  return { antialiased: Number(block[1]), hard: Number(block[2]) };
}

const GLSL_COVERAGE_RADIUS = glslCoverageRadii();

// `WebGPUGlobeSurfaceTypes.ts` declares a TypeScript `enum`, which Node's
// strip-only TS loader refuses, so its constants are read out of the source
// the way the sibling globe UB specs already read them. Reading beats
// restating: a rename fails the assertion instead of silently freezing a
// number this spec invented.
const globeTypesTs = fs.readFileSync(
  path.join(
    root,
    "packages/engine/Source/Renderer/WebGPU/WebGPUGlobeSurfaceTypes.ts",
  ),
  "utf8",
);

function globeTypesConstant(name) {
  const match = globeTypesTs.match(
    new RegExp(`export const ${name} = (-?[0-9.]+);`),
  );
  assert.ok(match, `WebGPUGlobeSurfaceTypes.ts declares no ${name}`);
  return Number(match[1]);
}

const VECTOR_COVERAGE_RADIUS_OFFSET = globeTypesConstant(
  "VECTOR_COVERAGE_RADIUS_OFFSET",
);
const VECTOR_COVERAGE_RADIUS_ANTIALIASED = globeTypesConstant(
  "VECTOR_COVERAGE_RADIUS_ANTIALIASED",
);
const VECTOR_COVERAGE_RADIUS_HARD = globeTypesConstant(
  "VECTOR_COVERAGE_RADIUS_HARD",
);
const TILE_UNIFORM_FLOATS = globeTypesConstant("TILE_UNIFORM_FLOATS");

// The shipping default: `VectorProvider.antialias` defaults to true, so this
// is the radius every default-configured frame runs on, on both backends.
const DEFAULT_COVERAGE_RADIUS = GLSL_COVERAGE_RADIUS.antialiased;

// ═══════════════════════════════════════════════════════════════════════
// The stroke geometry, CAPTURED from each shader rather than restated.
//
// Both evaluators below are JS models, so a model carrying its own copy of
// the arithmetic would stay green while the shader it stands for was edited
// underneath it — the model would be certifying itself. These two reads are
// what tie the models to the real files: the factor each shader actually
// multiplies the width by, and whether it actually keeps the NEAREST edge.
// Change either in the source and the corresponding model changes with it,
// so the width tests fail on the shader rather than on a transcription.
// ═══════════════════════════════════════════════════════════════════════

function capturedFactor(source, pattern, label) {
  const match = source.match(pattern);
  assert.ok(match, `${label}: the half-width factor is no longer readable`);
  const value = Number(match[1]);
  assert.ok(Number.isFinite(value), `${label}: unparsable half-width factor`);
  return value;
}

const GLSL_HALF_WIDTH_FACTOR = capturedFactor(
  glslCommon,
  /float halfWidth = abs\(width\) \* ([0-9.]+);/,
  "VectorCommon.glsl",
);
const WGSL_HALF_WIDTH_FACTOR = capturedFactor(
  wgsl,
  /let halfWidth = abs\(lineWidth\) \* ([0-9.]+);/,
  "GlobeTerrain.wgsl",
);

/**
 * Whether each shader keeps the nearest edge rather than compositing the first
 * segment it finds in range. Read from the source for the same reason as the
 * factors above: an inert selection must move the model, not just the file.
 */
const GLSL_SELECTS_NEAREST =
  /(?<!&&\s)if \(edgeDistance < nearestEdgeDistance\)/.test(glslCommon);
const WGSL_SELECTS_NEAREST =
  /if \(edgeDistance < nearestEdgeDistance\) \{/.test(wgsl);

/**
 * Whether the WGSL still takes its coverage radius from the uniform. A shader
 * that hard-codes it no longer answers to `vectorProvider.antialias`, so the
 * model drops to a hard edge and the cross-backend comparison sees it — an
 * inert uniform read must fail as behaviour, not only as a missing string.
 */
const WGSL_READS_COVERAGE_UNIFORM =
  /max\(tile\.vectorCoverageRadius, 0\.0\)/.test(wgsl);

// ═══════════════════════════════════════════════════════════════════════
// ORACLE — VectorCommon.glsl, transcribed from the GLSL only.
// ═══════════════════════════════════════════════════════════════════════

// Duplicated from `VectorPipeline._nextPowerOfTwoSize` on purpose: the width /
// colour textures the GLSL reads are sized by it, so the oracle needs the same
// padding rule without importing the module it is checking.
function nextPowerOfTwoSize(count) {
  const pow2 = (n) => {
    let v = 1;
    while (v < n) v *= 2;
    return v;
  };
  const width = pow2(Math.max(1, Math.ceil(Math.sqrt(count))));
  const height = pow2(Math.max(1, Math.ceil(count / width)));
  return [width, height];
}

function concatBytes(arrays) {
  let total = 0;
  for (const a of arrays) total += a.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.length;
  }
  return out;
}

// Widths reach the GLSL through an R32F texture, so they concatenate by VALUE.
// Mirrors what `VectorPipeline.packPrimitiveTextures` does when it fills
// `widthTextureView`, without importing the module under test.
function concatValues(arrays) {
  let total = 0;
  for (const a of arrays) total += a.length;
  const out = new Float32Array(total);
  let offset = 0;
  for (const a of arrays) {
    for (let i = 0; i < a.length; i++) out[offset + i] = a[i];
    offset += a.length;
  }
  return out;
}

// GLSL/WGSL `smoothstep`. Both languages define it identically, so one
// implementation serves both evaluators.
function smoothstep(low, high, x) {
  const t = Math.min(1, Math.max(0, (x - low) / (high - low)));
  return t * t * (3 - 2 * t);
}

// GLSL `vectorIndexToUv` + `texelFetch` on a row-major arrayBufferView:
// (u, v) = (index % W, index / W), and the fetched texel is row v, column u —
// i.e. linear texel `v * W + u`. Kept explicit so a change to either half of
// that identity shows up here.
function texelIndex(index, textureWidth) {
  const v = Math.floor(index / textureWidth);
  const u = index - v * textureWidth;
  return v * textureWidth + u;
}

function glslOffsetToLine(px, py, ax, ay, bx, by) {
  const abx = bx - ax;
  const aby = by - ay;
  const abLengthSquared = abx * abx + aby * aby;
  if (abLengthSquared < 1.0e-8) {
    return [px - ax, py - ay];
  }
  const t = Math.min(
    1,
    Math.max(0, ((px - ax) * abx + (py - ay) * aby) / abLengthSquared),
  );
  return [px - (ax + t * abx), py - (ay + t * aby)];
}

function alphaComposite(vectorColor, base) {
  const a = vectorColor[3];
  return [
    vectorColor[0] * a + base[0] * (1 - a),
    vectorColor[1] * a + base[1] * (1 - a),
    vectorColor[2] * a + base[2] * (1 - a),
    vectorColor[3] * 1 + base[3] * (1 - a),
  ];
}

function applyScreenFromUv(screenFromUv, offset) {
  // Column-major 2x2 (both languages): m = [c0 | c1].
  return [
    screenFromUv[0][0] * offset[0] + screenFromUv[1][0] * offset[1],
    screenFromUv[0][1] * offset[0] + screenFromUv[1][1] * offset[1],
  ];
}

// ═══════════════════════════════════════════════════════════════════════
// The Jacobian INVERSION — the step the equivalence proof used to skip.
// Both thresholds are read out of the shaders, not restated, because the
// two must stay the same number for the backends to agree by construction.
// ═══════════════════════════════════════════════════════════════════════

function shaderSingularEpsilon(source, expression, label) {
  const match = source.match(
    new RegExp(`abs\\(${expression}\\)\\s*<\\s*([0-9.]+e-?[0-9]+)`),
  );
  assert.ok(match, `${label} declares no singular-Jacobian threshold`);
  return Number(match[1]);
}

const GLSL_USES_JACOBIAN = /abs\(uvJacobianDet\)\s*<\s*[0-9.]+e-?[0-9]+/.test(
  glslCommon,
);

const WGSL_SINGULAR_EPSILON = shaderSingularEpsilon(
  wgsl,
  "uvJacobianDet",
  "GlobeTerrain.wgsl",
);
const GLSL_SINGULAR_EPSILON = GLSL_USES_JACOBIAN
  ? shaderSingularEpsilon(glslCommon, "uvJacobianDet", "VectorCommon.glsl")
  : WGSL_SINGULAR_EPSILON;

/**
 * The CONDITION-NUMBER ceiling (`NEW-WEBGL-VECTOR-DRAPING-RESIDUAL-EXTENT`).
 * Read out of each shader for the same reason the epsilon is: the two backends
 * only agree by construction if they abandon the fragment at the same number.
 */
function shaderConditionCeiling(source, label) {
  const match = source.match(
    /VECTOR_UV_JACOBIAN_MAX_CONDITION[^=]*=\s*([0-9.]+e-?[0-9]+)/,
  );
  assert.ok(match, `${label} declares no VECTOR_UV_JACOBIAN_MAX_CONDITION`);
  return Number(match[1]);
}

const WGSL_CONDITION_CEILING = shaderConditionCeiling(
  wgsl,
  "GlobeTerrain.wgsl",
);
const GLSL_CONDITION_CEILING = GLSL_USES_JACOBIAN
  ? shaderConditionCeiling(glslCommon, "VectorCommon.glsl")
  : WGSL_CONDITION_CEILING;

/**
 * Whether the shader's abandon test ACTUALLY applies the ceiling. Declaring the
 * constant is not the same as using it, and a model that assumed the guard
 * exists would keep this file green while the shipped shader painted skirts
 * again. Behaviour follows the source rather than the other way round.
 */
const CONDITION_GUARD_EXPRESSION =
  /uvJacobianNormSquared\s*>\s*VECTOR_UV_JACOBIAN_MAX_CONDITION\s*\*\s*abs\(uvJacobianDet\)/;
const WGSL_HAS_CONDITION_GUARD = CONDITION_GUARD_EXPRESSION.test(wgsl);
const GLSL_HAS_CONDITION_GUARD = GLSL_USES_JACOBIAN
  ? CONDITION_GUARD_EXPRESSION.test(glslCommon)
  : WGSL_HAS_CONDITION_GUARD;

function determinant2x2(c0, c1) {
  return c0[0] * c1[1] - c1[0] * c0[1];
}

function inverse2x2(c0, c1, det) {
  const invDet = 1 / det;
  return [
    [c1[1] * invDet, -c0[1] * invDet],
    [-c1[0] * invDet, c0[0] * invDet],
  ];
}

function normSquared2x2(c0, c1) {
  return c0[0] * c0[0] + c0[1] * c0[1] + c1[0] * c1[0] + c1[1] * c1[1];
}

/**
 * `‖M‖_F² / |det|` is exactly `κ + 1/κ` for a 2x2, so this IS the condition
 * number, read without a square root and without any dependence on the
 * matrix's overall scale. Both shaders compute it verbatim.
 */
function conditionRatio(c0, c1) {
  const det = Math.abs(determinant2x2(c0, c1));
  return det === 0 ? Number.POSITIVE_INFINITY : normSquared2x2(c0, c1) / det;
}

/**
 * The two-term abandon test both shaders now run before inverting.
 * `mutate.absoluteSingularEpsilonOnly` drops the condition term, restoring the
 * Batch-834 guard that only ever caught an EXACTLY zero determinant — the
 * defect `NEW-WEBGL-VECTOR-DRAPING-RESIDUAL-EXTENT` was filed against.
 */
function jacobianIsUnusable(uvDx, uvDy, epsilon, ceiling, hasGuard, mutate) {
  if (Math.abs(determinant2x2(uvDx, uvDy)) < epsilon) {
    return true;
  }
  if (mutate.absoluteSingularEpsilonOnly || !hasGuard) {
    return false;
  }
  return conditionRatio(uvDx, uvDy) > ceiling;
}

/**
 * `VectorCommon.glsl`'s inverse UV Jacobian. `null` means "this fragment can
 * have no pixel-space distance, so nothing is ever in range" — which is what
 * the GLSL produces both before the explicit guard (Inf/NaN from `inverse()`,
 * every comparison false) and after it (an early return).
 */
function glslScreenFromUv(uvDx, uvDy, mutate = {}) {
  if (
    jacobianIsUnusable(
      uvDx,
      uvDy,
      GLSL_SINGULAR_EPSILON,
      GLSL_CONDITION_CEILING,
      GLSL_HAS_CONDITION_GUARD,
      mutate,
    )
  ) {
    return null;
  }
  return inverse2x2(uvDx, uvDy, determinant2x2(uvDx, uvDy));
}

/**
 * `GlobeTerrain.wgsl::vectorPolylineRender`'s inverse UV Jacobian.
 * `mutate.singularJacobianZeroMatrix` restores the Batch-827 fallback that
 * returned the ZERO matrix instead of abandoning the fragment.
 */
function wgslScreenFromUv(uvDx, uvDy, mutate = {}) {
  if (
    jacobianIsUnusable(
      uvDx,
      uvDy,
      WGSL_SINGULAR_EPSILON,
      WGSL_CONDITION_CEILING,
      WGSL_HAS_CONDITION_GUARD,
      mutate,
    )
  ) {
    return mutate.singularJacobianZeroMatrix
      ? [
          [0, 0],
          [0, 0],
        ]
      : null;
  }
  return inverse2x2(uvDx, uvDy, determinant2x2(uvDx, uvDy));
}

/**
 * `VectorCommon.glsl::vectorPolylineRender` over the raw VectorTileData.
 * `screenFromUv` is supplied pre-inverted; the GLSL takes it from dFdx/dFdy,
 * which a CPU evaluator cannot observe.
 */
function glslVectorPolylineRender(
  data,
  uv,
  screenFromUv,
  baseColor,
  coverageRadius = DEFAULT_COVERAGE_RADIUS,
  pickOut = null,
) {
  const grid = data.polylineGridCellIndices;
  const gridWidth = grid[0];
  const gridHeight = grid[1];
  const cellX = Math.min(
    gridWidth - 1,
    Math.max(0, Math.trunc(uv[0] * gridWidth)),
  );
  const cellY = Math.min(
    gridHeight - 1,
    Math.max(0, Math.trunc(uv[1] * gridHeight)),
  );
  const cellIndex = cellX + cellY * gridWidth;

  const indexEnd = grid[cellIndex + 2];
  const indexStart = cellIndex === 0 ? 0 : grid[cellIndex + 1];

  const segmentTextureWidth = data.polylineSegmentTextureWidth;
  const [primitiveTextureWidth] = nextPowerOfTwoSize(data.primitiveCount);
  const widthValues = concatValues(data.widths);
  const colorBytes = concatBytes(data.colors);

  // Signed distance to the NEAREST edge, negative inside the stroke. Only the
  // nearest segment composites: consecutive segments overlap at their shared
  // vertex, and compositing each in turn darkens the joints.
  let nearestEdgeDistance = 1.0e30;
  let nearestTexel = -1;
  // `VectorCommon.glsl` keeps the primitive INDEX in `vectorPickPrimitiveIndex`
  // and re-addresses the pick texture with it; the texel above is the same
  // index through `vectorIndexToUv`, since the pick texture is sized from the
  // same primitive count.
  let nearestPrimitive = -1;

  for (let i = indexStart; i < indexEnd; i++) {
    const st = texelIndex(i, segmentTextureWidth);
    const ax = data.polylineSegmentTexels[st * 4];
    const ay = data.polylineSegmentTexels[st * 4 + 1];
    const bx = data.polylineSegmentTexels[st * 4 + 2];
    const by = data.polylineSegmentTexels[st * 4 + 3];

    const primitiveIndex = data.polylineSegmentPrimitiveIndicesTexels[st];
    const pt = texelIndex(primitiveIndex, primitiveTextureWidth);
    // R32F read: the stored VALUE is the full stroke width, signed since
    // 1.145 (negative marks ground meters).
    const width = widthValues[pt];
    const halfWidth = Math.abs(width) * GLSL_HALF_WIDTH_FACTOR;

    const offset = glslOffsetToLine(uv[0], uv[1], ax, ay, bx, by);
    const screen = applyScreenFromUv(screenFromUv, offset);
    const edgeDistance = Math.hypot(screen[0], screen[1]) - halfWidth;

    if (!GLSL_SELECTS_NEAREST || edgeDistance < nearestEdgeDistance) {
      nearestEdgeDistance = edgeDistance;
      nearestTexel = pt;
      nearestPrimitive = primitiveIndex;
    }

    // Saturated — no further segment can raise coverage.
    if (nearestEdgeDistance <= -coverageRadius) {
      break;
    }
  }

  if (nearestEdgeDistance > coverageRadius) {
    return baseColor;
  }

  const coverage =
    coverageRadius > 0
      ? 1 - smoothstep(-coverageRadius, coverageRadius, nearestEdgeDistance)
      : 1;

  // `VectorCommon.glsl` line 226: the pick index is published HERE, after the
  // coverage early-outs, so a fragment the stroke does not reach leaves the
  // -1 that `vectorPickColorOver` reads as "no vector over this fragment".
  if (pickOut !== null) {
    pickOut.primitiveIndex = nearestPrimitive;
  }

  return alphaComposite(
    [
      colorBytes[nearestTexel * 4] / 255,
      colorBytes[nearestTexel * 4 + 1] / 255,
      colorBytes[nearestTexel * 4 + 2] / 255,
      (colorBytes[nearestTexel * 4 + 3] / 255) * coverage,
    ],
    baseColor,
  );
}

// ═══════════════════════════════════════════════════════════════════════
// SUBJECT — GlobeTerrain.wgsl::vectorPolylineRender over the packed words.
// `mutate` lets a test re-introduce a specific defect in the reader.
// ═══════════════════════════════════════════════════════════════════════

/**
 * `GlobeTerrain.wgsl::vectorPrimitiveRecord` — the ONE place the shader
 * addresses the primitives run, modelled the same way: one stride, applied
 * once. `mutate.strideTwo` restores the pre-pick stride in the READER only,
 * which is what a WGSL constant left at 2 while the packer moved to 3 does.
 * `mutate.pickRunShifted` reads the pick word of the NEXT primitive, the
 * layout mutation the proof bar asks for.
 */
function wgslPrimitiveRecord(words, floats, primitivesBase, index, mutate) {
  const stride = mutate.strideTwo ? 2 : WGSL_PRIMITIVE_STRIDE;
  // Both biases come from the shader: `WGSL_RECORD_INDEX_BIAS` from the
  // record's base address, `mutate.pickRunShifted` from a test that wants the
  // same defect without editing the file.
  const bias = WGSL_RECORD_INDEX_BIAS + (mutate.pickRunShifted ? 1 : 0);
  const p = primitivesBase + (index + bias) * stride;
  return {
    signedWidth: floats[p],
    color: (words[p + WGSL_COLOR_WORD_OFFSET] ?? 0) >>> 0,
    pickColor:
      stride > WGSL_PICK_WORD_OFFSET
        ? (words[p + WGSL_PICK_WORD_OFFSET] ?? 0) >>> 0
        : 0,
  };
}

function wgslVectorPolylineRender(
  words,
  uv,
  screenFromUv,
  baseColor,
  mutate = {},
  coverageRadius = DEFAULT_COVERAGE_RADIUS,
  pickOut = null,
) {
  if (words === null) {
    return baseColor;
  }
  const floats = new Float32Array(words.buffer, words.byteOffset, words.length);

  const gridWidth = words[SHADER_HEADER.gridWidth];
  const gridHeight = words[SHADER_HEADER.gridHeight];
  if (gridWidth === 0 || gridHeight === 0) {
    return baseColor;
  }
  const segmentCount = words[SHADER_HEADER.segmentCount];
  const primitiveCount = words[SHADER_HEADER.primitiveCount];
  if (segmentCount === 0 || primitiveCount === 0) {
    return baseColor;
  }
  const cellEndBase = words[SHADER_HEADER.cellEndBase];
  const segmentsBase = words[SHADER_HEADER.segmentsBase];
  const segmentPrimitiveBase = words[SHADER_HEADER.segmentPrimitiveBase];
  const primitivesBase = words[SHADER_HEADER.primitivesBase];

  const cellX = Math.min(
    gridWidth - 1,
    Math.max(0, Math.trunc(uv[0] * gridWidth)),
  );
  const cellY = Math.min(
    gridHeight - 1,
    Math.max(0, Math.trunc(uv[1] * gridHeight)),
  );
  const cellIndex = cellX + cellY * gridWidth;

  let indexEnd = words[cellEndBase + cellIndex];
  let indexStart = 0;
  if (cellIndex !== 0) {
    indexStart = mutate.cellStartOffByOne
      ? words[cellEndBase + cellIndex]
      : words[cellEndBase + cellIndex - 1];
  }
  indexEnd = Math.min(indexEnd, segmentCount);
  indexStart = Math.min(indexStart, indexEnd);

  // `mutate.fullWidth` restores the pre-1.145 test — the stroke's FULL width
  // used as its half-extent, which is the ~2x-too-wide draped polyline the
  // upstream sync introduced on this backend.
  // `mutate.firstHit` restores the pre-1.145 selection — composite the first
  // segment in range instead of the nearest one.
  const radius =
    mutate.fullWidth || mutate.firstHit || !WGSL_READS_COVERAGE_UNIFORM
      ? 0
      : coverageRadius;

  let nearestEdgeDistance = 1.0e30;
  let nearestPrimitiveIndex = 0;

  for (let i = indexStart; i < indexEnd; i++) {
    const s = segmentsBase + i * 4;
    const ax = floats[s];
    const ay = floats[s + 1];
    const bx = floats[s + 2];
    const by = floats[s + 3];

    const primitiveIndex = mutate.dropIndirection
      ? Math.min(i, primitiveCount - 1)
      : Math.min(words[segmentPrimitiveBase + i], primitiveCount - 1);
    const lineWidth = wgslPrimitiveRecord(
      words,
      floats,
      primitivesBase,
      primitiveIndex,
      mutate,
    ).signedWidth;
    const halfWidth = mutate.fullWidth
      ? Math.abs(lineWidth)
      : Math.abs(lineWidth) * WGSL_HALF_WIDTH_FACTOR;

    const offset = glslOffsetToLine(uv[0], uv[1], ax, ay, bx, by);
    const screen = applyScreenFromUv(screenFromUv, offset);
    const edgeDistance = Math.hypot(screen[0], screen[1]) - halfWidth;

    const keepsNearest = WGSL_SELECTS_NEAREST && !mutate.firstHit;
    if (!keepsNearest || edgeDistance < nearestEdgeDistance) {
      nearestEdgeDistance = edgeDistance;
      nearestPrimitiveIndex = primitiveIndex;
    }

    if (!keepsNearest ? edgeDistance < 0 : nearestEdgeDistance <= -radius) {
      break;
    }
  }

  // The shader's publish sits BELOW its own coverage early-out. When it does
  // not, an uncovered fragment publishes `nearestPrimitiveIndex` anyway — 0 for
  // an empty cell — and the whole tile answers with the first primitive while
  // the colour it returns is unchanged. Model whichever position the source has.
  if (pickOut !== null && !WGSL_PICK_PUBLISHED_BELOW_COVERAGE_EARLY_OUT) {
    pickOut.primitiveIndex = WGSL_PICK_INDEX_PUBLISHED
      ? nearestPrimitiveIndex
      : -1;
  }

  if (nearestEdgeDistance > radius) {
    return baseColor;
  }

  const coverage =
    radius > 0 ? 1 - smoothstep(-radius, radius, nearestEdgeDistance) : 1;

  // `vectorPickPrimitiveIndex = i32(nearestPrimitiveIndex)` — modelled HERE,
  // below the coverage early-out, only while the shader publishes it here too;
  // the site above carries the other position. WHETHER it publishes at all is
  // still `WGSL_PICK_INDEX_PUBLISHED`, and the GLSL publishes at this point.
  if (pickOut !== null && WGSL_PICK_PUBLISHED_BELOW_COVERAGE_EARLY_OUT) {
    pickOut.primitiveIndex = WGSL_PICK_INDEX_PUBLISHED
      ? nearestPrimitiveIndex
      : -1;
  }

  const packed = wgslPrimitiveRecord(
    words,
    floats,
    primitivesBase,
    nearestPrimitiveIndex,
    mutate,
  ).color;
  // unpack4x8unorm: low byte first.
  return alphaComposite(
    [
      (packed & 0xff) / 255,
      ((packed >>> 8) & 0xff) / 255,
      ((packed >>> 16) & 0xff) / 255,
      (((packed >>> 24) & 0xff) / 255) * coverage,
    ],
    baseColor,
  );
}

// ═══════════════════════════════════════════════════════════════════════
// Fixture — a real bake through `VectorPipeline.packPolylineGrid`.
// ═══════════════════════════════════════════════════════════════════════

function buildBakedTile() {
  // Enough segments (>16) that `packPolylineGrid` builds a MULTI-CELL grid;
  // a 1x1 grid would make the cell-offset arithmetic vacuous.
  const polylineSegments = [];
  const polylineSegmentPrimitiveIndices = [];
  for (let i = 0; i < 40; i++) {
    const t = i / 40;
    // Alternating near-horizontal and near-vertical strokes across the tile.
    if (i % 2 === 0) {
      polylineSegments.push([0.02, t, 0.98, t + 0.01]);
    } else {
      polylineSegments.push([t, 0.02, t + 0.01, 0.98]);
    }
    polylineSegmentPrimitiveIndices.push(i % 3);
  }

  const result = {
    show: true,
    polylineSegments,
    polylineSegmentPrimitiveIndices,
    primitiveCount: 3,
    // Distinct widths AND asymmetric colours: a channel-order or an
    // indirection defect has to change the answer. `Float32Array` since 1.145
    // — widths are signed values now rather than bytes, and 4.5 is fractional,
    // so a packer that routed them back through a byte buffer would truncate
    // it.
    widths: [new Float32Array([4.5, 9, 21])],
    colors: [
      new Uint8Array([255, 32, 8, 255, 16, 200, 64, 128, 4, 8, 250, 200]),
    ],
    // Pick ids the way `VectorPipeline._writePickColor` writes them:
    // `Color.fromRgba(key)` little-endian, so alpha is the key's HIGH BYTE and
    // payload, never an opacity. The three keys are 0x01020304, 0x00000101 and
    // 0x01000000 — the last a multiple of 2^24, whose RGB is all zero, so a
    // reader that dropped alpha would resolve it to "nothing picked" while the
    // pick word itself is non-zero. All three are distinct and non-zero, which
    // is what makes a shifted or mis-strided read observable rather than a
    // coincidence.
    pickColors: [new Uint8Array([4, 3, 2, 1, 1, 1, 0, 0, 0, 0, 0, 1])],
    // `packPolylineGrid` pads each segment's cell footprint by its half-width
    // converted to tile UV, and 1.145 made that conversion read these two
    // fields off the tile data (`_halfWidthToTileUv`). Without them the padding
    // is NaN, every cell range collapses to empty, and the fixture bakes to a
    // grid holding no segments at all — which is what a bake carrying only the
    // pre-1.145 fields silently produces. The values are `VectorProvider`'s own
    // default and a mid-latitude level-6 tile's ground size.
    minimumTileScreenPixels: 256.0,
    metersPerUv: new Cartesian2(435000.0, 435000.0),
  };
  VectorPipeline.packPolylineGrid(result);
  return result;
}

// A representative anisotropic Jacobian inverse: uv→pixels is not uniform in
// x and y, which is exactly the case the `screenFromUv` matrix exists for.
const SCREEN_FROM_UV = [
  [900, 0],
  [-120, 640],
];

// The FORWARD Jacobians the shaders actually receive (`dpdx`/`dpdy` of the tile
// UV), for the tests that exercise the inversion instead of assuming it.
//
// A tile interior: uv→pixels is anisotropic but invertible.
const INTERIOR_JACOBIAN = {
  uvDx: [1 / 900, 0],
  uvDy: [1 / 640 / 7.5, 1 / 640],
};
// A NORTH/SOUTH terrain skirt quad: `v` is bit-identical at all four corners
// (E1 proves this against the real tessellator), so both of its derivatives are
// exactly 0 and the determinant is exactly 0 — not merely small.
const SKIRT_JACOBIAN_NS = {
  uvDx: [1 / 310, 0],
  uvDy: [1 / 9000, 0],
};
// An EAST/WEST skirt quad: the constant axis is `u` instead.
const SKIRT_JACOBIAN_WE = {
  uvDx: [0, 1 / 9000],
  uvDy: [0, 1 / 310],
};

// ── The SAME skirts as the shader actually receives them
// (`NEW-WEBGL-VECTOR-DRAPING-RESIDUAL-EXTENT`).
//
// The two above are the skirt's exact algebra. The shader never sees that: it
// sees `dFdx`/`dpdy` of a PERSPECTIVE-INTERPOLATED varying, and interpolating a
// bit-identical attribute still divides by the interpolated 1/w, so the
// recovered constant axis carries an ulp-scale residue instead of landing on
// the edge value. At nadir the skirt is edge-on, its screen footprint collapses
// to a fraction of a row, and that collapse both amplifies the residue and
// inflates the varying axis' derivatives.
//
// Scaled to the C11-213 acceptance frame: a level-6 tile 320.6 px wide gives a
// true `du/dx` of 1/320.6 = 3.12e-3, and the numbers below inflate it ~9x —
// which is what it takes to report the 139-px-distant fragment measured at
// (710, 259) as inside a 16 px line.
const SKIRT_JACOBIAN_NS_SLIVER = {
  uvDx: [0.028, 3.0e-7],
  uvDy: [0.011, -1.1e-7],
};
const SKIRT_JACOBIAN_WE_SLIVER = {
  uvDx: [3.0e-7, 0.028],
  uvDy: [-1.1e-7, 0.011],
};
// The true uv-per-pixel of that frame's level-6 tile, for the tests that need
// to state how far off the corrupted metric is.
const ACCEPTANCE_FRAME_TRUE_UV_PER_PIXEL = 1 / 320.6;

function sampleRaster() {
  const points = [];
  for (let iy = 0; iy < 24; iy++) {
    for (let ix = 0; ix < 24; ix++) {
      points.push([(ix + 0.5) / 24, (iy + 0.5) / 24]);
    }
  }
  return points;
}

const BASE = [0.25, 0.5, 0.75, 1.0];

function compareBackends(baked, words, options = {}) {
  const radius = options.coverageRadius ?? DEFAULT_COVERAGE_RADIUS;
  const differences = [];
  for (const uv of sampleRaster()) {
    const expected = glslVectorPolylineRender(
      baked,
      uv,
      SCREEN_FROM_UV,
      BASE,
      radius,
    );
    const actual = options.identity
      ? BASE
      : wgslVectorPolylineRender(
          options.words ?? words,
          uv,
          SCREEN_FROM_UV,
          BASE,
          options.mutate ?? {},
          radius,
        );
    for (let c = 0; c < 4; c++) {
      if (Math.abs(expected[c] - actual[c]) > 1e-6) {
        differences.push({ uv, channel: c, expected, actual });
        break;
      }
    }
  }
  return differences;
}

/**
 * Same comparison, but the `screenFromUv` matrix is INVERTED by each backend's
 * own model from a shared forward Jacobian — so a divergence in the inversion
 * (M6) is inside the proof instead of outside it. A `null` matrix means the
 * fragment is left untouched, which is the whole point on a skirt quad.
 */
function compareBackendsFromJacobian(baked, words, jacobian, mutate = {}) {
  const { uvDx, uvDy } = jacobian;
  // The GLSL model sees the mutation too: `absoluteSingularEpsilonOnly` is a
  // defect in BOTH shaders, so a leg that only mutated WebGPU would score it as
  // a cross-backend disagreement and miss the point.
  const glslMatrix = glslScreenFromUv(uvDx, uvDy, mutate);
  const wgslMatrix = wgslScreenFromUv(uvDx, uvDy, mutate);
  const differences = [];
  let painted = 0;
  for (const uv of sampleRaster()) {
    const expected =
      glslMatrix === null
        ? BASE
        : glslVectorPolylineRender(baked, uv, glslMatrix, BASE);
    const actual =
      wgslMatrix === null
        ? BASE
        : wgslVectorPolylineRender(words, uv, wgslMatrix, BASE);
    if (actual.some((v, i) => Math.abs(v - BASE[i]) > 1e-6)) {
      painted++;
    }
    for (let c = 0; c < 4; c++) {
      if (Math.abs(expected[c] - actual[c]) > 1e-6) {
        differences.push({ uv, channel: c, expected, actual });
        break;
      }
    }
  }
  return { differences, painted, samples: sampleRaster().length };
}

// ═══════════════════════════════════════════════════════════════════════
// P. THE POLYGON FAMILY (CesiumJS 1.144, re-gated in 1.145).
//
// `VectorCommon.glsl` gained `vectorPolygonRender` alongside the polyline
// twin: a second, INDEPENDENTLY SIZED grid whose per-cell edges were clipped
// to the cell on the CPU so each cell's loops close, and an even-odd
// horizontal ray cast over the cell's edges decides coverage. Edges arrive
// GROUPED BY PRIMITIVE, and each group's fill composites when the group ends.
// On WebGPU there was no polygon path at all: the packer returned `null`
// unless the three POLYLINE tables were present, and the claim path returned
// `true` anyway — so a polygons-only tile was taken over by WebGPU, dropped,
// and the WebGL texture fallback suppressed along with it.
//
// Same construction as the polyline section above and for the same reason:
//
//   * ORACLE  — `glslVectorPolygonRender`, written from `VectorCommon.glsl`
//     (`vectorEdgeCrossesRay`, `vectorCompositePolygonFill`,
//     `vectorPolygonRender`) over the raw `VectorTileData` tables, including
//     the power-of-two texel addressing `texelFetch` implies. It reads
//     NEITHER the packer nor the WGSL, so agreement is evidence rather than
//     tautology.
//   * SUBJECT — `wgslVectorPolygonRender`, the WGSL's index arithmetic over
//     the REAL packer's words, with every header index read out of the shader
//     source (`SHADER_HEADER.polygon*`).
//
// There is no Jacobian on this path: polygon coverage is inside/outside with
// no width and no anti-aliasing, so the whole `screenFromUv` apparatus the
// polyline section needs has no analogue here.
//
// The ray test itself is shared between the two evaluators, on the same
// footing as `glslOffsetToLine` above: both shaders declare it as a
// line-for-line port. `POLYGON_RAY_TEST_MATCHES` closes the gap that sharing
// opens by capturing the comparison out of each shader's own source, so a
// divergence in the half-open interval cannot hide behind one JS function.
// ═══════════════════════════════════════════════════════════════════════

// `VectorCommon.glsl::vectorEdgeCrossesRay`. The half-open interval (`>` on
// both endpoints, then `<` on the intersection) is what counts a ray through a
// shared vertex exactly once; flipping either comparison double-counts and
// inverts parity for every fragment on that scanline.
function edgeCrossesRay(edge, p) {
  if (edge[1] > p[1] === edge[3] > p[1]) {
    return false;
  }
  const t = (p[1] - edge[1]) / (edge[3] - edge[1]);
  const xIntersect = edge[0] + t * (edge[2] - edge[0]);
  return p[0] < xIntersect;
}

// The same three comparisons, captured out of each shader. Sharing one JS ray
// test above is only safe while the two sources agree on these.
function shaderRayTest(source, label) {
  const match = source.match(
    /\(edge\.y > p\.y\) ==(=?) \(edge\.w > p\.y\)[\s\S]{0,240}?return p\.x (<) xIntersect;/,
  );
  assert.ok(match, `${label} declares no half-open ray test`);
  return `endpoints:>,>|intersect:${match[2]}`;
}
const POLYGON_RAY_TEST_MATCHES =
  shaderRayTest(glslCommon, "VectorCommon.glsl") ===
  shaderRayTest(wgsl, "GlobeTerrain.wgsl");

// `VectorCommon.glsl::vectorCompositePolygonFill` over the raw tables. A
// negative index is the "no group yet" sentinel, and an outside pixel is a
// no-op.
function glslCompositePolygonFill(
  baseColor,
  primitiveIndex,
  inside,
  primitiveTextureWidth,
  colorBytes,
) {
  if (!inside || primitiveIndex < 0) {
    return baseColor;
  }
  const pt = texelIndex(primitiveIndex, primitiveTextureWidth);
  return alphaComposite(
    [
      colorBytes[pt * 4] / 255,
      colorBytes[pt * 4 + 1] / 255,
      colorBytes[pt * 4 + 2] / 255,
      colorBytes[pt * 4 + 3] / 255,
    ],
    baseColor,
  );
}

/** `VectorCommon.glsl::vectorPolygonRender` over the raw VectorTileData. */
function glslVectorPolygonRender(data, uv, baseColor) {
  const grid = data.polygonGridCellIndices;
  const gridWidth = grid[0];
  const gridHeight = grid[1];
  const cellX = Math.min(
    gridWidth - 1,
    Math.max(0, Math.trunc(uv[0] * gridWidth)),
  );
  const cellY = Math.min(
    gridHeight - 1,
    Math.max(0, Math.trunc(uv[1] * gridHeight)),
  );
  const cellIndex = cellX + cellY * gridWidth;

  const indexEnd = grid[cellIndex + 2];
  const indexStart = cellIndex === 0 ? 0 : grid[cellIndex + 1];

  const edgeTextureWidth = data.polygonEdgeTextureWidth;
  const [primitiveTextureWidth] = nextPowerOfTwoSize(data.primitiveCount);
  const colorBytes = concatBytes(data.colors);

  let color = baseColor;
  let currentPrimitive = -1;
  let inside = false;

  for (let i = indexStart; i < indexEnd; i++) {
    const et = texelIndex(i, edgeTextureWidth);
    const edge = [
      data.polygonEdgeTexels[et * 4],
      data.polygonEdgeTexels[et * 4 + 1],
      data.polygonEdgeTexels[et * 4 + 2],
      data.polygonEdgeTexels[et * 4 + 3],
    ];
    // `int(texelFetch(...).r)` truncates toward zero; the -1 fill stays -1.
    const primitiveIndex = Math.trunc(
      data.polygonEdgePrimitiveIndicesTexels[et],
    );

    if (primitiveIndex !== currentPrimitive) {
      color = glslCompositePolygonFill(
        color,
        currentPrimitive,
        inside,
        primitiveTextureWidth,
        colorBytes,
      );
      currentPrimitive = primitiveIndex;
      inside = false;
    }

    if (edgeCrossesRay(edge, uv)) {
      inside = !inside;
    }
  }

  // The last group has no trailing edge to trigger its composite.
  return glslCompositePolygonFill(
    color,
    currentPrimitive,
    inside,
    primitiveTextureWidth,
    colorBytes,
  );
}

// ═══════════════════════════════════════════════════════════════════════
// SUBJECT — GlobeTerrain.wgsl::vectorPolygonRender over the packed words.
// `mutate` lets a test re-introduce a specific defect in the reader.
// ═══════════════════════════════════════════════════════════════════════

// `GlobeTerrain.wgsl::vectorCompositePolygonFill`, reading the packed primitive
// record through the shared stride the way `vectorPrimitiveRecord` does.
function wgslCompositePolygonFill(
  words,
  baseColor,
  primitivesBase,
  primitiveIndex,
  inside,
) {
  if (!inside || primitiveIndex < 0) {
    return baseColor;
  }
  const p = primitivesBase + primitiveIndex * SHADER_PRIMITIVE_STRIDE;
  const packed = words[p + 1] >>> 0;
  // unpack4x8unorm: low byte first.
  return alphaComposite(
    [
      (packed & 0xff) / 255,
      ((packed >>> 8) & 0xff) / 255,
      ((packed >>> 16) & 0xff) / 255,
      ((packed >>> 24) & 0xff) / 255,
    ],
    baseColor,
  );
}

function wgslVectorPolygonRender(words, uv, baseColor, mutate = {}) {
  if (words === null) {
    return baseColor;
  }
  const floats = new Float32Array(words.buffer, words.byteOffset, words.length);

  const gridWidth = words[SHADER_HEADER.polygonGridWidth];
  const gridHeight = words[SHADER_HEADER.polygonGridHeight];
  if (gridWidth === 0 || gridHeight === 0) {
    return baseColor;
  }
  const edgeCount = words[SHADER_HEADER.polygonEdgeCount];
  const primitiveCount = words[SHADER_HEADER.primitiveCount];
  if (edgeCount === 0 || primitiveCount === 0) {
    return baseColor;
  }

  const cellEndBase = words[SHADER_HEADER.polygonCellEndBase];
  const edgesBase = words[SHADER_HEADER.polygonEdgesBase];
  const edgePrimitiveBase = words[SHADER_HEADER.polygonEdgePrimitiveBase];
  const primitivesBase = words[SHADER_HEADER.primitivesBase];

  const cellX = Math.min(
    gridWidth - 1,
    Math.max(0, Math.trunc(uv[0] * gridWidth)),
  );
  const cellY = Math.min(
    gridHeight - 1,
    Math.max(0, Math.trunc(uv[1] * gridHeight)),
  );
  const cellIndex = cellX + cellY * gridWidth;

  let indexEnd = words[cellEndBase + cellIndex];
  let indexStart = 0;
  if (cellIndex !== 0) {
    indexStart = mutate.cellStartOffByOne
      ? words[cellEndBase + cellIndex]
      : words[cellEndBase + cellIndex - 1];
  }
  indexEnd = Math.min(indexEnd, edgeCount);
  indexStart = Math.min(indexStart, indexEnd);

  let color = baseColor;
  let currentPrimitive = -1;
  let inside = false;

  for (let i = indexStart; i < indexEnd; i++) {
    const e = edgesBase + i * 4;
    const edge = [floats[e], floats[e + 1], floats[e + 2], floats[e + 3]];
    const primitiveIndex = mutate.dropIndirection
      ? Math.min(i, primitiveCount - 1)
      : Math.min(words[edgePrimitiveBase + i], primitiveCount - 1);

    if (primitiveIndex !== currentPrimitive) {
      color = wgslCompositePolygonFill(
        words,
        color,
        primitivesBase,
        currentPrimitive,
        inside,
      );
      currentPrimitive = primitiveIndex;
      inside = false;
    }

    if (edgeCrossesRay(edge, uv)) {
      inside = !inside;
    }
  }

  return wgslCompositePolygonFill(
    words,
    color,
    primitivesBase,
    currentPrimitive,
    inside,
  );
}

// ═══════════════════════════════════════════════════════════════════════
// Polygon fixtures — real bakes through `VectorPipeline.packPolygonGrid`.
// ═══════════════════════════════════════════════════════════════════════

/**
 * A closed ring as `packPolygonRings` leaves it: a flat, tile-UV
 * [x0, y0, x1, y1, …] loop with no repeated closing vertex.
 */
function ringPolygon(centreX, centreY, radiusX, radiusY, vertexCount, phase) {
  const ring = new Float64Array(vertexCount * 2);
  for (let i = 0; i < vertexCount; i++) {
    const angle = phase + (2 * Math.PI * i) / vertexCount;
    ring[i * 2] = centreX + radiusX * Math.cos(angle);
    ring[i * 2 + 1] = centreY + radiusY * Math.sin(angle);
  }
  return ring;
}

/**
 * Two OVERLAPPING translucent areas, the first carrying a hole.
 *
 * Overlap is what makes the group-composite order observable: in the shared
 * region both fills apply, in primitive order, and a reader that composited
 * once or in the other order lands on a different colour. The hole is what
 * makes the even-odd parity observable: inside it the enclosing fill must NOT
 * apply. Ring order matches `packPolygonRings` — outer, then that polygon's
 * holes, then the next polygon — which is the grouping `packPolygonGrid`
 * relies on.
 *
 * ~68 edges, so `packPolygonGrid` builds a MULTI-CELL grid (its target is 16
 * per cell); a 1x1 grid would make the cell-offset arithmetic vacuous.
 */
function buildBakedPolygonTile() {
  const result = {
    show: true,
    polygonRings: [
      ringPolygon(0.36, 0.42, 0.26, 0.22, 28, 0.11),
      ringPolygon(0.36, 0.42, 0.08, 0.07, 12, 0.31),
      ringPolygon(0.64, 0.6, 0.24, 0.26, 28, 0.53),
    ],
    polygonRingPrimitiveIndices: [0, 0, 1],
    primitiveCount: 2,
    // Widths are unused by fills and `packPolygonCollectionData` zero-fills
    // them; keeping that here means a packer that mixed the two runs up shows
    // as a zero stroke rather than an accidental match.
    widths: [new Float32Array([0, 0])],
    // Asymmetric AND translucent: a channel-order flip moves the answer, and
    // partial alpha makes the composite order matter in the overlap.
    colors: [new Uint8Array([255, 32, 8, 200, 16, 200, 64, 140])],
    minimumTileScreenPixels: 256.0,
    metersPerUv: new Cartesian2(435000.0, 435000.0),
  };
  VectorPipeline.packPolygonGrid(result);
  return result;
}

/** A bake carrying BOTH families, from the two single-family fixtures. */
function buildBakedMixedTile() {
  const polylines = buildBakedTile();
  const polygons = buildBakedPolygonTile();

  // One shared primitive index space, exactly as `VectorProvider` builds it:
  // the polyline collection's primitives first, then the polygon collection's,
  // with each family's indices already offset by the primitives ahead of it.
  const polygonIndexOffset = polylines.primitiveCount;
  const polygonEdgePrimitiveIndicesTexels = Float32Array.from(
    polygons.polygonEdgePrimitiveIndicesTexels,
    (index) => (index < 0 ? index : index + polygonIndexOffset),
  );

  return {
    show: true,
    hasPolylines: true,
    hasPolygons: true,
    primitiveCount: polylines.primitiveCount + polygons.primitiveCount,
    widths: [...polylines.widths, ...polygons.widths],
    colors: [...polylines.colors, ...polygons.colors],
    polylineSegmentTexels: polylines.polylineSegmentTexels,
    polylineSegmentTextureWidth: polylines.polylineSegmentTextureWidth,
    polylineSegmentTextureHeight: polylines.polylineSegmentTextureHeight,
    polylineSegmentPrimitiveIndicesTexels:
      polylines.polylineSegmentPrimitiveIndicesTexels,
    polylineGridCellIndices: polylines.polylineGridCellIndices,
    polygonEdgeTexels: polygons.polygonEdgeTexels,
    polygonEdgeTextureWidth: polygons.polygonEdgeTextureWidth,
    polygonEdgeTextureHeight: polygons.polygonEdgeTextureHeight,
    polygonEdgePrimitiveIndicesTexels,
    polygonGridCellIndices: polygons.polygonGridCellIndices,
  };
}

/**
 * Oracle vs subject over the sample raster, for the polygon family.
 * `options.words` substitutes a mutated buffer; `options.mutate` a defect in
 * the reader; `options.identity` the pre-fix backend that drapes nothing.
 */
function comparePolygonBackends(baked, words, options = {}) {
  const differences = [];
  for (const uv of sampleRaster()) {
    const expected = glslVectorPolygonRender(baked, uv, BASE);
    const actual = options.identity
      ? BASE
      : wgslVectorPolygonRender(
          options.words === undefined ? words : options.words,
          uv,
          BASE,
          options.mutate ?? {},
        );
    for (let c = 0; c < 4; c++) {
      if (Math.abs(expected[c] - actual[c]) > 1e-6) {
        differences.push({ uv, channel: c, expected, actual });
        break;
      }
    }
  }
  return differences;
}

/**
 * Move the packed polygon-edge run one word later WITHOUT touching the header
 * that points at it — the layout mutation the engine proof bar requires. This
 * is a producer-side defect, not a reader-side one: the buffer is what a packer
 * with an off-by-one run base would have written, and the UNMUTATED reader has
 * to disagree with the oracle over it.
 */
function shiftPackedPolygonEdgeRun(words) {
  const edgesBase = words[SHADER_HEADER.polygonEdgesBase];
  const shifted = new Uint32Array(words.length + 1);
  shifted.set(words.subarray(0, edgesBase), 0);
  shifted[edgesBase] = 0;
  shifted.set(words.subarray(edgesBase), edgesBase + 1);
  return shifted;
}

// ═══════════════════════════════════════════════════════════════════════
// A. Packing contract
// ═══════════════════════════════════════════════════════════════════════

test("A1 — the TS header constants and the WGSL header constants agree", () => {
  assert.equal(VECTOR_TILE_GRID_WIDTH, SHADER_HEADER.gridWidth);
  assert.equal(VECTOR_TILE_GRID_HEIGHT, SHADER_HEADER.gridHeight);
  assert.equal(VECTOR_TILE_SEGMENT_COUNT, SHADER_HEADER.segmentCount);
  assert.equal(VECTOR_TILE_PRIMITIVE_COUNT, SHADER_HEADER.primitiveCount);
  assert.equal(VECTOR_TILE_CELL_END_BASE, SHADER_HEADER.cellEndBase);
  assert.equal(VECTOR_TILE_SEGMENTS_BASE, SHADER_HEADER.segmentsBase);
  assert.equal(
    VECTOR_TILE_SEGMENT_PRIMITIVE_BASE,
    SHADER_HEADER.segmentPrimitiveBase,
  );
  assert.equal(VECTOR_TILE_PRIMITIVES_BASE, SHADER_HEADER.primitivesBase);
  // The polygon family, APPENDED at [8].
  assert.equal(VECTOR_TILE_POLYGON_GRID_WIDTH, SHADER_HEADER.polygonGridWidth);
  assert.equal(
    VECTOR_TILE_POLYGON_GRID_HEIGHT,
    SHADER_HEADER.polygonGridHeight,
  );
  assert.equal(VECTOR_TILE_POLYGON_EDGE_COUNT, SHADER_HEADER.polygonEdgeCount);
  assert.equal(
    VECTOR_TILE_POLYGON_CELL_END_BASE,
    SHADER_HEADER.polygonCellEndBase,
  );
  assert.equal(VECTOR_TILE_POLYGON_EDGES_BASE, SHADER_HEADER.polygonEdgesBase);
  assert.equal(
    VECTOR_TILE_POLYGON_EDGE_PRIMITIVE_BASE,
    SHADER_HEADER.polygonEdgePrimitiveBase,
  );
  // Words [0..7] keep the indices v1.144 gave them — the "renumber nothing"
  // half of the layout contract, which the polygon append had to honour.
  assert.deepEqual(
    [
      VECTOR_TILE_GRID_WIDTH,
      VECTOR_TILE_GRID_HEIGHT,
      VECTOR_TILE_SEGMENT_COUNT,
      VECTOR_TILE_PRIMITIVE_COUNT,
      VECTOR_TILE_CELL_END_BASE,
      VECTOR_TILE_SEGMENTS_BASE,
      VECTOR_TILE_SEGMENT_PRIMITIVE_BASE,
      VECTOR_TILE_PRIMITIVES_BASE,
    ],
    [0, 1, 2, 3, 4, 5, 6, 7],
  );
  // The primitive record's stride is a matched pair too.
  assert.equal(VECTOR_PRIMITIVE_STRIDE, SHADER_PRIMITIVE_STRIDE);
  // Both shaders' ray tests keep the same half-open interval, which is what
  // makes one shared JS ray test in the evaluators above legitimate.
  assert.ok(
    POLYGON_RAY_TEST_MATCHES,
    "the GLSL and WGSL polygon ray tests disagree on the half-open interval",
  );
  // The primitives-run stride is one number, declared on both sides of the
  // matched pair. The behavioural leg is P2/M-p2 below; this is the cheap
  // read that names which side moved when they disagree.
  assert.equal(
    VECTOR_PRIMITIVE_STRIDE,
    WGSL_PRIMITIVE_STRIDE,
    "the TS packer and the WGSL reader stride the primitives run differently",
  );
  assert.equal(
    VECTOR_PRIMITIVE_STRIDE,
    3,
    "signed width, material colour, pick colour",
  );
  // Fourteen header words, and the placeholder is exactly that many.
  assert.equal(VECTOR_TILE_HEADER_WORDS, 14);
  assert.equal(VECTOR_TILE_PLACEHOLDER_BYTES, 56);
  assert.equal(VECTOR_TILE_PLACEHOLDER_BYTES, VECTOR_TILE_HEADER_WORDS * 4);
});

test("A2 — every run the header points at is inside the packed array", () => {
  const baked = buildBakedTile();
  const words = packVectorTileWords(baked);
  assert.ok(words instanceof Uint32Array);

  const gridWidth = words[VECTOR_TILE_GRID_WIDTH];
  const gridHeight = words[VECTOR_TILE_GRID_HEIGHT];
  const segmentCount = words[VECTOR_TILE_SEGMENT_COUNT];
  const primitiveCount = words[VECTOR_TILE_PRIMITIVE_COUNT];

  assert.ok(gridWidth > 1, "fixture must produce a multi-cell grid");
  assert.equal(gridWidth, baked.polylineGridCellIndices[0]);
  assert.equal(gridHeight, baked.polylineGridCellIndices[1]);
  assert.equal(primitiveCount, baked.primitiveCount);
  assert.equal(
    segmentCount,
    baked.polylineGridCellIndices[gridWidth * gridHeight + 1],
    "segmentCount must be the grid's final cell-end offset",
  );

  assert.equal(words[VECTOR_TILE_CELL_END_BASE], VECTOR_TILE_HEADER_WORDS);
  assert.equal(
    words[VECTOR_TILE_SEGMENTS_BASE],
    VECTOR_TILE_HEADER_WORDS + gridWidth * gridHeight,
  );
  assert.equal(
    words[VECTOR_TILE_SEGMENT_PRIMITIVE_BASE],
    words[VECTOR_TILE_SEGMENTS_BASE] + segmentCount * 4,
  );
  assert.equal(
    words[VECTOR_TILE_PRIMITIVES_BASE],
    words[VECTOR_TILE_SEGMENT_PRIMITIVE_BASE] + segmentCount,
  );
  // A polylines-only bake carries the polygon header words as the per-family
  // "nothing here" sentinel, and its runs end where the primitives run does.
  assert.equal(words[VECTOR_TILE_POLYGON_GRID_WIDTH], 0);
  assert.equal(words[VECTOR_TILE_POLYGON_GRID_HEIGHT], 0);
  assert.equal(words[VECTOR_TILE_POLYGON_EDGE_COUNT], 0);
  assert.equal(
    words.length,
    words[VECTOR_TILE_PRIMITIVES_BASE] +
      primitiveCount * VECTOR_PRIMITIVE_STRIDE,
  );
  // Every base word the shader may load is inside the buffer, even for an
  // absent family — an out-of-range base would be a robustness read, not a
  // sentinel.
  for (const base of [
    VECTOR_TILE_CELL_END_BASE,
    VECTOR_TILE_SEGMENTS_BASE,
    VECTOR_TILE_SEGMENT_PRIMITIVE_BASE,
    VECTOR_TILE_PRIMITIVES_BASE,
    VECTOR_TILE_POLYGON_CELL_END_BASE,
    VECTOR_TILE_POLYGON_EDGES_BASE,
    VECTOR_TILE_POLYGON_EDGE_PRIMITIVE_BASE,
  ]) {
    assert.ok(
      words[base] >= VECTOR_TILE_HEADER_WORDS && words[base] <= words.length,
      `header word ${base} points outside the packed array`,
    );
  }

  // Cell end offsets are monotone and never exceed segmentCount — the loop
  // bound the shader clamps against.
  let previous = 0;
  const cellEndBase = words[VECTOR_TILE_CELL_END_BASE];
  for (let i = 0; i < gridWidth * gridHeight; i++) {
    const end = words[cellEndBase + i];
    assert.ok(end >= previous, `cell ${i} end went backwards`);
    assert.ok(end <= segmentCount, `cell ${i} end past the segment run`);
    previous = end;
  }
  // Every segment→primitive entry addresses a real primitive record.
  for (let i = 0; i < segmentCount; i++) {
    const index = words[words[VECTOR_TILE_SEGMENT_PRIMITIVE_BASE] + i];
    assert.ok(index < primitiveCount, `segment ${i} indexes past primitives`);
  }
});

test("A3 — degenerate bakes pack to null so the shader gets the placeholder", () => {
  assert.equal(packVectorTileWords(undefined), null);
  assert.equal(packVectorTileWords({}), null);
  assert.equal(
    packVectorTileWords({
      polylineGridCellIndices: new Uint32Array([0, 0]),
      polylineSegmentTexels: new Float32Array(4),
      polylineSegmentPrimitiveIndicesTexels: new Float32Array(1),
      primitiveCount: 1,
      widths: [new Uint8Array([1])],
      colors: [new Uint8Array([1, 2, 3, 4])],
    }),
    null,
    "a zero-sized grid must not produce a buffer",
  );
  assert.equal(
    packVectorTileWords({
      polylineGridCellIndices: new Uint32Array([1, 1, 0]),
      polylineSegmentTexels: new Float32Array(4),
      polylineSegmentPrimitiveIndicesTexels: new Float32Array(1),
      primitiveCount: 1,
      widths: [new Uint8Array([1])],
      colors: [new Uint8Array([1, 2, 3, 4])],
    }),
    null,
    "zero packed segments must not produce a buffer",
  );
  assert.equal(
    packVectorTileWords({
      polygonGridCellIndices: new Uint32Array([1, 1, 0]),
      polygonEdgeTexels: new Float32Array(4),
      polygonEdgePrimitiveIndicesTexels: new Float32Array(1),
      primitiveCount: 1,
      widths: [new Float32Array([0])],
      colors: [new Uint8Array([1, 2, 3, 4])],
    }),
    null,
    "zero packed polygon edges must not produce a buffer either",
  );
  assert.equal(
    packVectorTileWords({
      ...buildBakedPolygonTile(),
      primitiveCount: 0,
    }),
    null,
    "no primitives means no material to composite, on either family",
  );
});

// ═══════════════════════════════════════════════════════════════════════
// B. WebGL ↔ WebGPU equivalence, and the mutations that must break it
// ═══════════════════════════════════════════════════════════════════════

test("B1 — WGSL reader over the packed buffer matches the GLSL reader over the raw tables", () => {
  const baked = buildBakedTile();
  const words = packVectorTileWords(baked);
  const differences = compareBackends(baked, words);
  assert.equal(
    differences.length,
    0,
    `backends disagreed at ${differences.length} sample(s); first: ${JSON.stringify(differences[0])}`,
  );
});

test("B2 — the fixture actually exercises the line-hit path (the comparison is not vacuous)", () => {
  const baked = buildBakedTile();
  const words = packVectorTileWords(baked);
  let hits = 0;
  const seenColors = new Set();
  for (const uv of sampleRaster()) {
    const out = wgslVectorPolylineRender(words, uv, SCREEN_FROM_UV, BASE);
    if (out.some((v, i) => Math.abs(v - BASE[i]) > 1e-6)) {
      hits++;
      seenColors.add(out.map((v) => v.toFixed(4)).join(","));
    }
  }
  assert.ok(hits > 20, `only ${hits} of 576 samples hit a line`);
  assert.ok(
    seenColors.size >= 2,
    "fixture must exercise more than one primitive's material",
  );
});

// ═══════════════════════════════════════════════════════════════════════
// P. POLYGON FILLS — equivalence, the two families together, the claim path,
// and the four polygon mutations.
//
// The mutation ids carry a `p` suffix: `M7` above is already taken (the
// exactly-zero-determinant guard, added after the original M1-M6 set), and
// renumbering a mutation whose name appears in the ledger would be worse than
// a suffix.
// ═══════════════════════════════════════════════════════════════════════

test("P1 — the polygon fixture bakes a multi-cell grid with grouped edges", () => {
  const baked = buildBakedPolygonTile();
  const grid = baked.polygonGridCellIndices;
  const gridWidth = grid[0];
  const gridHeight = grid[1];
  assert.ok(gridWidth > 1, "fixture must produce a multi-cell polygon grid");
  const edgeCount = grid[gridWidth * gridHeight + 1];
  assert.ok(edgeCount > 30, `only ${edgeCount} packed polygon edges`);

  // Within every cell, edges are grouped by primitive: the group boundary is
  // what triggers a composite, so an interleaved packing would make even-odd
  // parity meaningless. This is a property of `packPolygonGrid`, measured
  // rather than assumed — the WGSL's group loop depends on it.
  for (let cell = 0; cell < gridWidth * gridHeight; cell++) {
    const start = cell === 0 ? 0 : grid[cell + 1];
    const end = grid[cell + 2];
    const seen = new Set();
    let current = -1;
    for (let i = start; i < end; i++) {
      const index = Math.trunc(baked.polygonEdgePrimitiveIndicesTexels[i]);
      if (index !== current) {
        assert.ok(
          !seen.has(index),
          `cell ${cell} revisits primitive ${index} after leaving it`,
        );
        seen.add(index);
        current = index;
      }
    }
  }
});

test("P2 — WGSL polygon reader over the packed buffer matches the GLSL reader over the raw tables", () => {
  const baked = buildBakedPolygonTile();
  const words = packVectorTileWords(baked);
  assert.ok(words instanceof Uint32Array, "a polygons-only bake must pack");
  const differences = comparePolygonBackends(baked, words);
  assert.equal(
    differences.length,
    0,
    `backends disagreed at ${differences.length} sample(s); first: ${JSON.stringify(differences[0])}`,
  );
});

test("P3 — the polygon fixture exercises fill, hole and overlap (not vacuous)", () => {
  const baked = buildBakedPolygonTile();
  const words = packVectorTileWords(baked);
  let painted = 0;
  const seenColors = new Set();
  for (const uv of sampleRaster()) {
    const out = wgslVectorPolygonRender(words, uv, BASE);
    if (out.some((v, i) => Math.abs(v - BASE[i]) > 1e-6)) {
      painted++;
      seenColors.add(out.map((v) => v.toFixed(4)).join(","));
    }
  }
  assert.ok(painted > 40, `only ${painted} of 576 samples fell inside a fill`);
  // One colour per primitive plus the overlap's composite of the two: a reader
  // that composited only the first group, or only the last, sees two.
  assert.ok(
    seenColors.size >= 3,
    `fixture produced ${seenColors.size} distinct fills; fill + fill + overlap needs 3`,
  );

  // The hole must NOT be filled: it is inside the outer ring, and even-odd
  // parity is the only thing that can cancel it.
  const holeSample = wgslVectorPolygonRender(words, [0.36, 0.42], BASE);
  assert.deepEqual(
    holeSample.map((v) => Number(v.toFixed(6))),
    BASE.map((v) => Number(v.toFixed(6))),
    "the polygon's hole was filled",
  );
});

test("P4 — a polygons-only bake packs an empty polyline family, and vice versa", () => {
  const polygons = packVectorTileWords(buildBakedPolygonTile());
  assert.equal(polygons[VECTOR_TILE_GRID_WIDTH], 0);
  assert.equal(polygons[VECTOR_TILE_SEGMENT_COUNT], 0);
  assert.ok(polygons[VECTOR_TILE_POLYGON_EDGE_COUNT] > 0);
  // The polyline reader must early-out on it rather than walk a run that is
  // not there. `gridWidth === 0` is a PER-FAMILY sentinel now, not a verdict
  // on the whole buffer.
  for (const uv of sampleRaster()) {
    assert.deepEqual(
      wgslVectorPolylineRender(polygons, uv, SCREEN_FROM_UV, BASE),
      BASE,
    );
  }

  const polylines = packVectorTileWords(buildBakedTile());
  assert.equal(polylines[VECTOR_TILE_POLYGON_GRID_WIDTH], 0);
  assert.equal(polylines[VECTOR_TILE_POLYGON_EDGE_COUNT], 0);
  for (const uv of sampleRaster()) {
    assert.deepEqual(wgslVectorPolygonRender(polylines, uv, BASE), BASE);
  }
});

test("P5 — a mixed bake carries both families, and neither disturbs the other", () => {
  const mixed = buildBakedMixedTile();
  const words = packVectorTileWords(mixed);
  assert.ok(words[VECTOR_TILE_SEGMENT_COUNT] > 0);
  assert.ok(words[VECTOR_TILE_POLYGON_EDGE_COUNT] > 0);

  // Runs are laid out in order with no gaps and no overlap, so a reader that
  // walked one run into the next would land on garbage rather than silence.
  assert.equal(words[VECTOR_TILE_CELL_END_BASE], VECTOR_TILE_HEADER_WORDS);
  assert.equal(
    words[VECTOR_TILE_POLYGON_CELL_END_BASE],
    words[VECTOR_TILE_PRIMITIVES_BASE] +
      mixed.primitiveCount * VECTOR_PRIMITIVE_STRIDE,
  );
  assert.equal(
    words[VECTOR_TILE_POLYGON_EDGES_BASE],
    words[VECTOR_TILE_POLYGON_CELL_END_BASE] +
      words[VECTOR_TILE_POLYGON_GRID_WIDTH] *
        words[VECTOR_TILE_POLYGON_GRID_HEIGHT],
  );
  assert.equal(
    words[VECTOR_TILE_POLYGON_EDGE_PRIMITIVE_BASE],
    words[VECTOR_TILE_POLYGON_EDGES_BASE] +
      words[VECTOR_TILE_POLYGON_EDGE_COUNT] * 4,
  );
  assert.equal(
    words.length,
    words[VECTOR_TILE_POLYGON_EDGE_PRIMITIVE_BASE] +
      words[VECTOR_TILE_POLYGON_EDGE_COUNT],
  );

  // Each family reads the same as it did on its own: the polygon family's
  // primitive indices are offset into the shared index space, so the oracle
  // is run over the mixed bake's own tables.
  const polygonDifferences = comparePolygonBackends(mixed, words);
  assert.equal(
    polygonDifferences.length,
    0,
    `polygon family disagreed in a mixed tile: ${JSON.stringify(polygonDifferences[0])}`,
  );
  const polylineDifferences = compareBackends(mixed, words);
  assert.equal(
    polylineDifferences.length,
    0,
    `polyline family disagreed in a mixed tile: ${JSON.stringify(polylineDifferences[0])}`,
  );

  // Adding polygons must not move ONE polyline pixel. Same tables, same
  // answers, whether or not the buffer also carries a polygon family.
  const polylineOnly = packVectorTileWords(buildBakedTile());
  for (const uv of sampleRaster()) {
    assert.deepEqual(
      wgslVectorPolylineRender(words, uv, SCREEN_FROM_UV, BASE),
      wgslVectorPolylineRender(polylineOnly, uv, SCREEN_FROM_UV, BASE),
      `polyline output moved at ${uv} when polygons joined the tile`,
    );
  }
});

test("P6 — the two families composite in the order GlobeFS.glsl composites them", () => {
  // Polygons first, then polylines: a stroke crossing a fill is drawn ON TOP
  // of it. `GlobeFS.glsl` is the authority for the order and it is read here
  // rather than restated, then the WGSL is required to match.
  const glslPolygonAt = glslGlobe.indexOf("vectorPolygonRender(");
  const glslPolylineAt = glslGlobe.indexOf("vectorPolylineRender(");
  assert.ok(glslPolygonAt > 0 && glslPolylineAt > 0);
  assert.ok(
    glslPolygonAt < glslPolylineAt,
    "GlobeFS.glsl no longer composites polygons before polylines",
  );

  // The WGSL's fragment entry does the same, and — the part a bare ordering
  // check would miss — the polygon result is what the polyline call takes as
  // its base colour, so the polygon composite cannot be a dead store.
  const call = wgsl.match(
    /let (\w+) = vectorPolygonRender\(\s*input\.v_textureCoordinates\.xy,\s*vec4<f32>\(color, alpha\),\s*\);\s*let (\w+) = vectorPolylineRender\(\s*input\.v_textureCoordinates\.xy,\s*vectorUV_dx,\s*vectorUV_dy,\s*(\w+),\s*\);/,
  );
  assert.ok(
    call,
    "GlobeTerrain.wgsl does not composite polygons then polylines at the fragment entry",
  );
  assert.equal(
    call[3],
    call[1],
    "the polyline composite ignores the polygon composite's result",
  );
  // …and the polyline result is what reaches the shaded colour.
  assert.ok(
    new RegExp(`color = ${call[2]}\\.rgb;\\s*alpha = ${call[2]}\\.a;`).test(
      wgsl,
    ),
    "the vector composite's result never reaches the fragment colour",
  );

  // …and the function itself is not inert. A `return baseColor;` planted
  // ANYWHERE in the body leaves every call site and every ordering check above
  // intact, and asserting only the FIRST statement catches only a mutation
  // planted on that one line — so the body's whole control-flow skeleton is
  // pinned here instead. (Node cannot execute WGSL; the behavioural acceptance
  // for the WGSL half is `probe-vector-draping.mjs` gate H, on the same footing
  // as the stroke-width section's gate B.)
  const wgslFunctionBody = (name) => {
    const start = wgsl.indexOf(`fn ${name}(`);
    assert.ok(start > 0, `GlobeTerrain.wgsl declares no ${name}`);
    const open = wgsl.indexOf("{", wgsl.indexOf(")", start));
    let depth = 0;
    let i = open;
    for (; i < wgsl.length; i++) {
      if (wgsl[i] === "{") {
        depth++;
      } else if (wgsl[i] === "}" && --depth === 0) {
        break;
      }
    }
    return wgsl.slice(open + 1, i).replace(/\/\/.*$/gm, "");
  };

  const polygonBody = wgslFunctionBody("vectorPolygonRender");
  assert.equal(
    (polygonBody.match(/\breturn\b/g) ?? []).length,
    3,
    "vectorPolygonRender no longer has exactly three returns (two guarded early-outs and the tail composite); an inert `return baseColor;` planted anywhere in the body is what this catches",
  );
  assert.match(
    polygonBody,
    /for \(var i = indexStart; i < indexEnd; i = i \+ 1u\) \{/,
    "vectorPolygonRender no longer walks the cell's edge range",
  );
  assert.match(
    polygonBody,
    /if \(vectorEdgeCrossesRay\(edge, vectorUv\)\) \{\s*inside = !inside;/,
    "vectorPolygonRender no longer toggles even-odd parity on a ray crossing",
  );
  assert.match(
    polygonBody,
    /if \(primitiveIndex != currentPrimitive\) \{/,
    "vectorPolygonRender no longer closes a primitive group when the index changes",
  );

  // The composite's own guard. Dropping `!inside` fills every cell that holds
  // any edge at all — a plausible-looking body that every assertion above
  // survives.
  assert.match(
    wgslFunctionBody("vectorCompositePolygonFill"),
    /if \(!inside \|\| primitiveIndex < 0\) \{\s*return baseColor;\s*\}/,
    "vectorCompositePolygonFill no longer refuses an outside pixel or the -1 sentinel",
  );
});

test("M7p — reading the polygon cell start as cellEnd[i] instead of cellEnd[i-1] is DETECTED", () => {
  const baked = buildBakedPolygonTile();
  const words = packVectorTileWords(baked);
  const differences = comparePolygonBackends(baked, words, {
    mutate: { cellStartOffByOne: true },
  });
  assert.ok(
    differences.length > 0,
    "an off-by-one polygon cell start produced identical output",
  );
});

test("M8p — dropping the polygon edge→primitive indirection is DETECTED", () => {
  const baked = buildBakedPolygonTile();
  const words = packVectorTileWords(baked);
  const differences = comparePolygonBackends(baked, words, {
    mutate: { dropIndirection: true },
  });
  assert.ok(
    differences.length > 0,
    "using the edge index as the material index produced identical output",
  );
});

test("M9p — shifting the packed polygon-edge run by ONE WORD is DETECTED", () => {
  const baked = buildBakedPolygonTile();
  const words = packVectorTileWords(baked);
  const shifted = shiftPackedPolygonEdgeRun(words);
  // Precondition: the mutation actually moved the run. A no-op mutation would
  // make the assertion below vacuous.
  assert.equal(shifted.length, words.length + 1);
  assert.notDeepEqual(
    Array.from(shifted.subarray(words[SHADER_HEADER.polygonEdgesBase])),
    Array.from(words.subarray(words[SHADER_HEADER.polygonEdgesBase])),
  );

  const differences = comparePolygonBackends(baked, words, { words: shifted });
  assert.ok(
    differences.length > 0,
    "a polygon-edge run displaced by one word produced identical output — the layout is not actually pinned",
  );

  // The same displacement applied to a MIXED tile must also break it: the
  // polygon runs sit after the primitives run, so a shift there is exactly the
  // class of defect an append-only layout change can introduce.
  const mixed = buildBakedMixedTile();
  const mixedWords = packVectorTileWords(mixed);
  const mixedDifferences = comparePolygonBackends(mixed, mixedWords, {
    words: shiftPackedPolygonEdgeRun(mixedWords),
  });
  assert.ok(mixedDifferences.length > 0);
});

test("M10p — a polygons-only bake dropped by the packer is DETECTED, and the claim path refuses it", () => {
  const baked = buildBakedPolygonTile();

  // (a) BEHAVIOUR. `null` is what the pre-fix packer returned for this bake —
  // it required the three POLYLINE tables — and the shader then binds the
  // placeholder and drapes nothing.
  const dropped = comparePolygonBackends(baked, null, { words: null });
  assert.ok(
    dropped.length > 0,
    "a polygons-only bake packed as null rendered the same as one packed correctly",
  );
  // Same statement from the other side: the pre-fix WebGPU had no polygon path
  // at all, so every fragment came back untouched.
  const inert = comparePolygonBackends(baked, null, { identity: true });
  assert.ok(inert.length > 0);

  // (b) CLAIM PATH. Claiming a bake means "callers must not construct WebGL
  // textures" (`VectorPipeline.packPrimitiveTextures`), so a claim on a family
  // that was not packed drops the tile on BOTH backends. The declared families
  // come from `VectorProvider`'s stage-1 flags, independently of this packer.
  const previousUsage = globalThis.GPUBufferUsage;
  globalThis.GPUBufferUsage = { STORAGE: 1, COPY_DST: 2 };
  const uploads = [];
  const device = {
    createBuffer: (descriptor) => ({ descriptor, destroy() {} }),
    queue: {
      writeBuffer(buffer, offset, words) {
        uploads.push(new Uint32Array(words));
      },
    },
  };
  const errors = [];
  const consoleError = console.error;
  console.error = (message) => errors.push(String(message));
  let claimed;
  let refused;
  try {
    claimed = prepareWebGPUVectorTileData(
      { device, resourceGeneration: 1 },
      { ...baked, hasPolylines: false, hasPolygons: true },
    );
    // A bake that DECLARES polygons whose stage-2 grid never materialized.
    // Nothing here can realize it, so the claim must be refused and the WebGL
    // texture path left to run.
    refused = prepareWebGPUVectorTileData(
      { device, resourceGeneration: 1 },
      { ...baked, hasPolygons: true, polygonGridCellIndices: undefined },
    );
  } finally {
    console.error = consoleError;
    globalThis.GPUBufferUsage = previousUsage;
  }

  assert.equal(
    claimed,
    true,
    "a polygons-only bake that packs must be claimed",
  );
  assert.equal(uploads.length, 1, "the claim must upload exactly one buffer");
  assert.ok(
    uploads[0][VECTOR_TILE_POLYGON_EDGE_COUNT] > 0,
    "the claimed buffer carries no polygon edges",
  );
  assert.equal(
    refused,
    false,
    "a bake declaring an unpacked geometry family was claimed anyway",
  );
  assert.equal(
    errors.length,
    1,
    "the refusal must reach the console — a silent decline is the defect",
  );
  assert.match(errors[0], /hasPolygons=true/);
});

// ═══════════════════════════════════════════════════════════════════════
// W. STROKE WIDTH.
//
// A stroke of authored width W covers the points within W/2 of its
// centreline. That is what "width" MEANS; the CLAIM is not a transcription
// of either shader, and it is what CesiumJS 1.145 moved the GLSL onto
// (nearest edge, `halfWidth = abs(width) * 0.5`) while the WGSL twin was
// left testing against the FULL width — drawing every draped polyline on
// WebGPU at roughly twice its authored size, with WebGL correct.
//
// The fixture is one straight segment and an isotropic uv→pixel matrix, so
// a sample's distance from the centreline is an exact number of pixels
// rather than something recovered from a bake. Both backends are then held
// to the geometric statement, and to each other.
//
// WHAT THE SUBJECT IS, SO A GREEN COUNT IS NOT MISREAD. Node cannot execute
// WGSL, so both evaluators are JS MODELS, parameterised from three strings
// captured out of the real shaders (see `W4b`). The claim is
// implementation-independent; the subject is not. A defect placed downstream
// of a captured string survives every test in this section — measured:
// `- halfWidth * 2.0` on the edge-distance line restores the entire 2x
// regression at 37/37 green. `W4b`'s last assertion closes that one line;
// nothing here closes the general case. **The behavioural acceptance for
// stroke width is `probe-vector-draping.mjs` gate B**, whose changed-pixel
// count ratio band [0.6, 1.67] a 2x-wide shader lands outside at ~2.0.
// ═══════════════════════════════════════════════════════════════════════

// Isotropic and invertible: a UV offset of `d / STROKE_PIXELS_PER_UV` is
// exactly `d` pixels, on both axes. Well inside the condition ceiling.
const STROKE_PIXELS_PER_UV = 1000;
const STROKE_SCREEN_FROM_UV = [
  [STROKE_PIXELS_PER_UV, 0],
  [0, STROKE_PIXELS_PER_UV],
];

/**
 * One horizontal segment at v = 0.5 carrying `widthPixels`, baked through the
 * real `packPolylineGrid` and packed by the real `packVectorTileWords`.
 */
function buildStrokeTile(widthPixels) {
  const baked = {
    show: true,
    polylineSegments: [[0.1, 0.5, 0.9, 0.5]],
    polylineSegmentPrimitiveIndices: [0],
    primitiveCount: 1,
    widths: [new Float32Array([widthPixels])],
    colors: [new Uint8Array([255, 0, 0, 255])],
    minimumTileScreenPixels: 256.0,
    metersPerUv: new Cartesian2(435000.0, 435000.0),
  };
  VectorPipeline.packPolylineGrid(baked);
  return { baked, words: packVectorTileWords(baked) };
}

/** A sample point exactly `distancePixels` above the segment's centreline. */
function strokeSample(distancePixels) {
  return [0.5, 0.5 + distancePixels / STROKE_PIXELS_PER_UV];
}

function strokeAlpha(render, distancePixels, coverageRadius) {
  // Base colour fully transparent, so the composited alpha IS the coverage.
  const out = render(
    strokeSample(distancePixels),
    [0, 0, 0, 0],
    coverageRadius,
  );
  return out[3];
}

const STROKE_WIDTHS = [1, 2, 4.5, 9, 16, 21, 40];

test("W1 — a stroke of width W covers exactly the pixels within W/2 of its centreline, on BOTH backends", () => {
  for (const width of STROKE_WIDTHS) {
    const { baked, words } = buildStrokeTile(width);
    const half = width / 2;
    const backends = {
      WebGL: (uv, base, r) =>
        glslVectorPolylineRender(baked, uv, STROKE_SCREEN_FROM_UV, base, r),
      WebGPU: (uv, base, r) =>
        wgslVectorPolylineRender(words, uv, STROKE_SCREEN_FROM_UV, base, {}, r),
    };

    for (const [name, render] of Object.entries(backends)) {
      // Hard-edged, so the boundary is a number rather than a ramp.
      const radius = GLSL_COVERAGE_RADIUS.hard;
      assert.ok(
        strokeAlpha(render, half - 0.25, radius) > 0.99,
        `${name}: width ${width} must cover a point ${half - 0.25}px from the centreline`,
      );
      assert.ok(
        strokeAlpha(render, half + 0.25, radius) < 0.01,
        `${name}: width ${width} must NOT cover a point ${half + 0.25}px from the centreline`,
      );

      // The regression band. Everything from just outside the true edge out to
      // the FULL width is what a shader testing `distance < width` paints and a
      // correct one leaves alone — on a 21px line that is a 10px-deep halo down
      // each side, which reads as a line drawn at twice its authored size.
      for (const d of [half + 0.5, half * 1.25, half * 1.5, width - 0.25]) {
        if (d <= half) {
          continue;
        }
        assert.ok(
          strokeAlpha(render, d, radius) < 0.01,
          `${name}: width ${width} must not reach ${d}px — that is the 2x-too-wide band`,
        );
      }
    }
  }
});

test("W2 — antialiased, both backends put HALF coverage exactly at half the authored width", () => {
  // For a faded edge the width is where coverage crosses 0.5. Stating it that
  // way needs no knowledge of the fade's shape, only that it is centred on the
  // true edge — so it holds a shader to the authored width even though every
  // sample near the edge is a fraction.
  for (const width of STROKE_WIDTHS) {
    const { baked, words } = buildStrokeTile(width);
    const radius = GLSL_COVERAGE_RADIUS.antialiased;
    const half = width / 2;

    const glslAlpha = strokeAlpha(
      (uv, base, r) =>
        glslVectorPolylineRender(baked, uv, STROKE_SCREEN_FROM_UV, base, r),
      half,
      radius,
    );
    const wgslAlpha = strokeAlpha(
      (uv, base, r) =>
        wgslVectorPolylineRender(words, uv, STROKE_SCREEN_FROM_UV, base, {}, r),
      half,
      radius,
    );

    assert.ok(
      Math.abs(glslAlpha - 0.5) < 1e-6,
      `WebGL: width ${width} half-coverage landed at alpha ${glslAlpha}, not 0.5`,
    );
    assert.ok(
      Math.abs(wgslAlpha - 0.5) < 1e-6,
      `WebGPU: width ${width} half-coverage landed at alpha ${wgslAlpha}, not 0.5`,
    );
  }
});

test("W3 — the two backends agree on coverage across a raster of widths and edge distances", () => {
  // The brief's observable: same widths, same edge distances, same answer.
  // Swept at both radii, so the antialiased default and the hard-edged
  // configuration are each covered. Bounded: 7 widths x 2 radii x 41 offsets.
  let compared = 0;
  let worst = 0;
  for (const width of STROKE_WIDTHS) {
    const { baked, words } = buildStrokeTile(width);
    for (const radius of [
      GLSL_COVERAGE_RADIUS.antialiased,
      GLSL_COVERAGE_RADIUS.hard,
    ]) {
      for (let i = 0; i <= 40; i++) {
        const d = (i / 40) * (width + 4);
        const uv = strokeSample(d);
        const expected = glslVectorPolylineRender(
          baked,
          uv,
          STROKE_SCREEN_FROM_UV,
          BASE,
          radius,
        );
        const actual = wgslVectorPolylineRender(
          words,
          uv,
          STROKE_SCREEN_FROM_UV,
          BASE,
          {},
          radius,
        );
        for (let c = 0; c < 4; c++) {
          worst = Math.max(worst, Math.abs(expected[c] - actual[c]));
        }
        compared++;
      }
    }
  }
  assert.ok(compared > 500, `only ${compared} comparisons — raster collapsed`);
  assert.ok(
    worst < 1e-6,
    `backends disagreed by ${worst} on a stroke-coverage sample`,
  );
});

test("W4 — testing against the FULL width instead of the half width is DETECTED", () => {
  // The mutation is the pre-1.145 WGSL, exactly: the full stroke width used as
  // the half-extent, first segment in range wins. It must break BOTH the
  // geometric statement and the cross-backend agreement — a mutation only the
  // second catches would go green the moment someone regressed the GLSL too.
  const width = 21;
  const { baked, words } = buildStrokeTile(width);
  const radius = GLSL_COVERAGE_RADIUS.hard;
  const mutate = { fullWidth: true, firstHit: true };

  const justOutside = strokeSample(width * 0.75); // > W/2, < W
  const mutantOut = wgslVectorPolylineRender(
    words,
    justOutside,
    STROKE_SCREEN_FROM_UV,
    [0, 0, 0, 0],
    mutate,
    radius,
  );
  assert.ok(
    mutantOut[3] > 0.99,
    "the mutation must actually paint past the true edge, or it is not the defect",
  );

  const correctOut = wgslVectorPolylineRender(
    words,
    justOutside,
    STROKE_SCREEN_FROM_UV,
    [0, 0, 0, 0],
    {},
    radius,
  );
  assert.ok(
    correctOut[3] < 0.01,
    "the shipped WGSL must leave that fragment alone",
  );

  const glslOut = glslVectorPolylineRender(
    baked,
    justOutside,
    STROKE_SCREEN_FROM_UV,
    [0, 0, 0, 0],
    radius,
  );
  assert.ok(
    glslOut[3] < 0.01,
    "and WebGL must agree with the shipped WGSL, not with the mutation",
  );

  // The same defect over the full fixture, through the equivalence harness.
  const fixture = buildBakedTile();
  const fixtureWords = packVectorTileWords(fixture);
  assert.ok(
    compareBackends(fixture, fixtureWords, { mutate }).length > 0,
    "a WebGPU globe drawing draped polylines at twice their width must NOT compare equal to WebGL",
  );
});

test("W4b — both shaders halve the authored width, and both keep the nearest edge", () => {
  // The two numbers the models above are driven by. Pinning them here is what
  // ties W1-W4 to the SHADERS rather than to their models: edit either file's
  // captured expression and the model moves with it, so a reverted or inert
  // half-width turns those tests red instead of leaving them green.
  //
  // The tie reaches exactly as far as the captured strings and no further. A
  // defect introduced DOWNSTREAM of an anchor — the factor left intact, the
  // damage done on the next line — is invisible to every model in this file.
  // That is measured, not supposed: `- halfWidth * 2.0` on the edge-distance
  // line restores the whole 2x-too-wide regression with this spec 37/37 green.
  // The last assertion below closes that specific evasion. The general case
  // cannot be closed here, and its acceptance is `probe-vector-draping.mjs`
  // gate B, which measures pixels.
  assert.equal(
    GLSL_HALF_WIDTH_FACTOR,
    0.5,
    "VectorCommon.glsl must test against half the authored width",
  );
  assert.equal(
    WGSL_HALF_WIDTH_FACTOR,
    GLSL_HALF_WIDTH_FACTOR,
    "GlobeTerrain.wgsl must halve the width by the same factor as the GLSL",
  );
  assert.ok(
    GLSL_SELECTS_NEAREST,
    "VectorCommon.glsl must keep the nearest edge",
  );
  assert.ok(
    WGSL_SELECTS_NEAREST,
    "GlobeTerrain.wgsl must keep the nearest edge, not the first segment in range",
  );
  assert.match(
    wgsl,
    /if \(nearestEdgeDistance <= -coverageRadius\) \{/,
    "the WGSL must break on saturated coverage, matching the GLSL's early exit",
  );
  assert.match(
    wgsl,
    /var edgeDistance = length\(screenFromUv \* offsetUv\) - halfWidth;/,
    "the edge distance must be measured against the half width itself — a factor " +
      "reintroduced here is invisible to the captured half-width above",
  );
  // `var`, not `let`, since the ground-metre arm (section F) reassigns it. The
  // PIXEL arm is still the initializer and still the default: a tile whose
  // widths are all positive never reaches the metres branch, so the pixel
  // behaviour every test above pins is the same expression it always was.
  assert.ok(
    !/let edgeDistance =/u.test(wgsl),
    "a second, shadowing edge-distance binding would split the pixel arm in two",
  );
});

test("W5 — both backends take their coverage radius from the same provider flag", () => {
  // The radius is the one input the two backends deliver differently: WebGL
  // picks a compile-time constant behind `VECTOR_ANTIALIAS`, WebGPU reads a
  // uniform, because its vector path has no compile-time arms. Different
  // mechanism, same two numbers and the same source field — assert all three.
  assert.equal(
    VECTOR_COVERAGE_RADIUS_ANTIALIASED,
    GLSL_COVERAGE_RADIUS.antialiased,
    "the antialiased radius must match VectorCommon.glsl's constant",
  );
  assert.equal(
    VECTOR_COVERAGE_RADIUS_HARD,
    GLSL_COVERAGE_RADIUS.hard,
    "the hard-edged radius must match VectorCommon.glsl's constant",
  );

  // The uniform slot exists, is inside the buffer, and the WGSL reads it.
  assert.ok(
    VECTOR_COVERAGE_RADIUS_OFFSET < TILE_UNIFORM_FLOATS,
    "the coverage radius slot must lie inside the tile uniform buffer",
  );
  assert.match(
    wgsl,
    /vectorCoverageRadius: f32,/,
    "TileUniforms must declare the coverage radius",
  );
  assert.match(
    wgsl,
    /let coverageRadius = max\(tile\.vectorCoverageRadius, 0\.0\);/,
    "vectorPolylineRender must read the radius from the uniform, not a constant",
  );

  // Both packers read the SAME provider field.
  const tileUbSource = fs.readFileSync(
    path.join(
      root,
      "packages/engine/Source/Renderer/WebGPU/WebGPUGlobeSurfaceTileUB.ts",
    ),
    "utf8",
  );
  assert.match(
    tileUbSource,
    /data\[VECTOR_COVERAGE_RADIUS_OFFSET\][\s\S]{0,200}vectorProvider\?\.antialias/,
    "the WebGPU packer must write the radius from vectorProvider.antialias",
  );
  const tileRendering = fs.readFileSync(
    path.join(
      root,
      "packages/engine/Source/Scene/GlobeSurfaceTileProviderRendering.js",
    ),
    "utf8",
  );
  assert.match(
    tileRendering,
    /vectorAntialias\s*=\s*\n?\s*tileProvider\.vectorProvider\.antialias;/,
    "the WebGL define must still come from the same provider field",
  );
});

test("M1 — re-introducing the original defect (no WebGPU vector path) is DETECTED", () => {
  const baked = buildBakedTile();
  const words = packVectorTileWords(baked);
  const differences = compareBackends(baked, words, { identity: true });
  assert.ok(
    differences.length > 0,
    "a WebGPU globe that never composites vector polylines must NOT compare equal to WebGL",
  );
});

test("M3 — a BGRA colour packing is DETECTED", () => {
  const baked = buildBakedTile();
  const words = packVectorTileWords(baked);
  const mutated = Uint32Array.from(words);
  const primitivesBase = mutated[VECTOR_TILE_PRIMITIVES_BASE];
  const primitiveCount = mutated[VECTOR_TILE_PRIMITIVE_COUNT];
  for (let i = 0; i < primitiveCount; i++) {
    const p = primitivesBase + i * SHADER_PRIMITIVE_STRIDE + 1;
    const packed = mutated[p] >>> 0;
    const r = packed & 0xff;
    const g = (packed >>> 8) & 0xff;
    const b = (packed >>> 16) & 0xff;
    const a = (packed >>> 24) & 0xff;
    mutated[p] = (b | (g << 8) | (r << 16) | (a << 24)) >>> 0;
  }
  const differences = compareBackends(baked, words, { words: mutated });
  assert.ok(
    differences.length > 0,
    "channel-order drift between packer and unpack4x8unorm must be caught",
  );
});

test("M4 — reading the cell start as cellEnd[i] instead of cellEnd[i-1] is DETECTED", () => {
  const baked = buildBakedTile();
  const words = packVectorTileWords(baked);
  const differences = compareBackends(baked, words, {
    mutate: { cellStartOffByOne: true },
  });
  assert.ok(
    differences.length > 0,
    "the grid cell [start, end) window must be load-bearing",
  );
});

test("M5 — dropping the segment→primitive indirection is DETECTED", () => {
  const baked = buildBakedTile();
  const words = packVectorTileWords(baked);
  const differences = compareBackends(baked, words, {
    mutate: { dropIndirection: true },
  });
  assert.ok(
    differences.length > 0,
    "a segment must resolve its material through the packed primitive index",
  );
});

// ═══════════════════════════════════════════════════════════════════════
// P. THE PICK COMPOSITE.
//
// `scene.pick` over a draped line returns the line on WebGL and the globe (or
// nothing) on WebGPU, because `fragmentPickMain` wrote `camera.pickColor`
// unconditionally and the primitives run had no pick word to write instead.
// The fix is one word per primitive plus a composite, and this group is the
// equivalence proof over both.
//
// The ORACLE is `VectorCommon.glsl::vectorPickColorOver` over the raw
// `pickColors` tables, addressed the way `texelFetch` addresses the pick
// texture. The SUBJECT is `GlobeTerrain.wgsl::vectorPickColorOver` over the
// REAL packer's words, strided by the constant read out of the shader and
// gated on whether each of its three statements is REACHED. Both are handed
// the same surface pick colour, so what is compared is the composite itself
// and not the two backends' different ideas of what the surface answers with
// (that difference is deliberate, and P4 is where it is asserted).
// ═══════════════════════════════════════════════════════════════════════

// A surface pick colour that is none of the fixture's three pick colours and
// is not zero, so "the surface answered" and "a primitive answered" can never
// be confused for one another.
const SURFACE_PICK = [0.9, 0.1, 0.2, 1.0];

/** `VectorCommon.glsl::vectorPickColorOver` over the raw tables. */
function glslVectorPickColorOver(
  data,
  uv,
  screenFromUv,
  surfacePick,
  coverageRadius = DEFAULT_COVERAGE_RADIUS,
) {
  const pick = { primitiveIndex: -1 };
  glslVectorPolylineRender(
    data,
    uv,
    screenFromUv,
    [0, 0, 0, 0],
    coverageRadius,
    pick,
  );
  if (pick.primitiveIndex < 0) {
    return surfacePick;
  }
  const [primitiveTextureWidth] = nextPowerOfTwoSize(data.primitiveCount);
  const texel = texelIndex(pick.primitiveIndex, primitiveTextureWidth);
  const bytes = concatBytes(data.pickColors ?? []);
  return [
    (bytes[texel * 4] ?? 0) / 255,
    (bytes[texel * 4 + 1] ?? 0) / 255,
    (bytes[texel * 4 + 2] ?? 0) / 255,
    (bytes[texel * 4 + 3] ?? 0) / 255,
  ];
}

/**
 * `GlobeTerrain.wgsl::vectorPickColorOver` over the packed words.
 *
 * Every statement the shader needs to reach for this to do anything is a
 * liveness flag, so an `if (false && …)` mutant collapses this to "the surface
 * answered" — which is precisely the pre-fix behaviour, and precisely what the
 * comparison against the GLSL oracle then fails on.
 */
function wgslVectorPickColorOver(
  words,
  uv,
  screenFromUv,
  surfacePick,
  mutate = {},
  coverageRadius = DEFAULT_COVERAGE_RADIUS,
) {
  if (words === null) {
    // A tile with nothing draped binds the all-zero placeholder; the search
    // early-outs on its zero gridWidth and the globe's own colour stands.
    return surfacePick;
  }
  if (!WGSL_PICK_SEARCH_LIVE || !WGSL_PICK_COMPOSITE_LIVE) {
    return surfacePick;
  }
  const pick = { primitiveIndex: -1 };
  wgslVectorPolylineRender(
    words,
    uv,
    screenFromUv,
    [0, 0, 0, 0],
    mutate,
    coverageRadius,
    pick,
  );
  if (pick.primitiveIndex < 0) {
    return surfacePick;
  }
  const floats = new Float32Array(words.buffer, words.byteOffset, words.length);
  const packed = wgslPrimitiveRecord(
    words,
    floats,
    words[SHADER_HEADER.primitivesBase],
    pick.primitiveIndex,
    mutate,
  ).pickColor;
  if (WGSL_PICK_ZERO_FALLS_BACK && packed === 0) {
    return surfacePick;
  }
  if (!WGSL_PICK_RETURNS_PRIMITIVE_COLOR) {
    return surfacePick;
  }
  // unpack4x8unorm: low byte first, alpha included as payload.
  return [
    (packed & 0xff) / 255,
    ((packed >>> 8) & 0xff) / 255,
    ((packed >>> 16) & 0xff) / 255,
    ((packed >>> 24) & 0xff) / 255,
  ];
}

function compareBackendsPick(baked, words, options = {}) {
  const radius = options.coverageRadius ?? DEFAULT_COVERAGE_RADIUS;
  const differences = [];
  for (const uv of sampleRaster()) {
    const expected = glslVectorPickColorOver(
      baked,
      uv,
      SCREEN_FROM_UV,
      SURFACE_PICK,
      radius,
    );
    const actual = options.identity
      ? SURFACE_PICK
      : wgslVectorPickColorOver(
          options.words ?? words,
          uv,
          SCREEN_FROM_UV,
          SURFACE_PICK,
          options.mutate ?? {},
          radius,
        );
    for (let c = 0; c < 4; c++) {
      if (Math.abs(expected[c] - actual[c]) > 1e-6) {
        differences.push({ uv, channel: c, expected, actual });
        break;
      }
    }
  }
  return differences;
}

test("P0 — every statement the pick composite needs is REACHED, not merely present", () => {
  // Read separately from the model so a red here names WHICH statement went
  // inert, instead of leaving that to be inferred from a raster diff.
  assert.ok(
    WGSL_PICK_SEARCH_LIVE,
    "fragmentPickMain no longer runs the drape search",
  );
  assert.ok(
    WGSL_PICK_COMPOSITE_LIVE,
    "fragmentPickMain no longer writes the composite's answer",
  );
  assert.ok(
    WGSL_PICK_INDEX_PUBLISHED,
    "vectorPolylineRender no longer publishes the nearest primitive",
  );
  assert.ok(
    WGSL_PICK_RETURNS_PRIMITIVE_COLOR,
    "vectorPickColorOver no longer answers with the primitive's pick colour",
  );
  // The globe's own answer is what a fragment with no vector over it keeps,
  // and it must be the backend's `camera.pickColor` — the tail
  // `Globe.beginFrame` zeroes unless `globe.pickable`. A composite that
  // hard-coded a colour here would take that decision away from the globe.
  assert.match(
    wgsl,
    /out\.color = vectorPickColorOver\(camera\.pickColor\);/,
    "the pick entry must hand the composite the globe's own pick colour",
  );
});

test("P1 — the WGSL pick composite matches the GLSL pick composite across the raster", () => {
  const baked = buildBakedTile();
  const words = packVectorTileWords(baked);
  const differences = compareBackendsPick(baked, words);
  assert.equal(
    differences.length,
    0,
    `pick composites disagreed at ${differences.length} sample(s); first: ${JSON.stringify(differences[0])}`,
  );
});

test("P2 — the comparison is not vacuous: several primitives actually answer", () => {
  const baked = buildBakedTile();
  const words = packVectorTileWords(baked);
  let answered = 0;
  const seen = new Set();
  for (const uv of sampleRaster()) {
    const out = wgslVectorPickColorOver(
      words,
      uv,
      SCREEN_FROM_UV,
      SURFACE_PICK,
    );
    if (out.some((v, i) => Math.abs(v - SURFACE_PICK[i]) > 1e-6)) {
      answered++;
      seen.add(out.map((v) => v.toFixed(4)).join(","));
    }
  }
  assert.ok(answered > 20, `only ${answered} of 576 samples picked a vector`);
  assert.ok(
    seen.size >= 2,
    "the fixture must return more than one primitive's pick colour",
  );
});

test("M-p0 — a pick pass that still writes only the globe's colour is DETECTED", () => {
  // The pre-fix behaviour, as behaviour: `fragmentPickMain` answers with
  // `camera.pickColor` everywhere. This is the shape the inertness mutant
  // (`if (false && …)` around the composite) collapses the shader to.
  const baked = buildBakedTile();
  const words = packVectorTileWords(baked);
  const differences = compareBackendsPick(baked, words, { identity: true });
  assert.ok(
    differences.length > 0,
    "a globe that never composites a draped pick colour must NOT compare equal to WebGL",
  );
});

test("M-p1 — shifting the pick run by one primitive is DETECTED", () => {
  const baked = buildBakedTile();
  const words = packVectorTileWords(baked);
  const differences = compareBackendsPick(baked, words, {
    mutate: { pickRunShifted: true },
  });
  assert.ok(
    differences.length > 0,
    "the pick word's offset inside the primitive record must be load-bearing",
  );
});

test("M-p2 — a stride left at 2 on the reader side is DETECTED", () => {
  // The packer strides by the TS constant; the reader strides by the WGSL
  // one. This is the two of them disagreeing — which is what leaving either
  // declaration behind produces, and why the pair cannot be pinned by an
  // equality assertion alone.
  const baked = buildBakedTile();
  const words = packVectorTileWords(baked);
  const differences = compareBackendsPick(baked, words, {
    mutate: { strideTwo: true },
  });
  assert.ok(
    differences.length > 0,
    "reading the primitives run at the pre-pick stride must be caught",
  );
  // The colour composite goes wrong too — a mis-strided run mis-addresses
  // every word in it, not only the one that was added.
  const colorDifferences = compareBackends(baked, words, {
    mutate: { strideTwo: true },
  });
  assert.ok(
    colorDifferences.length > 0,
    "a mis-strided primitives run must break the colour composite as well",
  );
});

test("M-p3 — a BGRA pick-colour packing is DETECTED", () => {
  // `unpack4x8unorm` is low-byte-first, and a pick colour is a packed KEY:
  // a reversed byte order does not merely tint the answer, it resolves to a
  // different object or to none. Mirrors M3 for the material colour.
  const baked = buildBakedTile();
  const words = packVectorTileWords(baked);
  const mutated = Uint32Array.from(words);
  const primitivesBase = mutated[VECTOR_TILE_PRIMITIVES_BASE];
  const primitiveCount = mutated[VECTOR_TILE_PRIMITIVE_COUNT];
  for (let i = 0; i < primitiveCount; i++) {
    const p = primitivesBase + i * VECTOR_PRIMITIVE_STRIDE + 2;
    const packed = mutated[p] >>> 0;
    const r = packed & 0xff;
    const g = (packed >>> 8) & 0xff;
    const b = (packed >>> 16) & 0xff;
    const a = (packed >>> 24) & 0xff;
    mutated[p] = (b | (g << 8) | (r << 16) | (a << 24)) >>> 0;
  }
  const differences = compareBackendsPick(baked, words, { words: mutated });
  assert.ok(
    differences.length > 0,
    "pick-channel order drift between packer and unpack4x8unorm must be caught",
  );
});

test("M-p4 — publishing the pick index ABOVE the coverage early-out is DETECTED", () => {
  // Colour-invisible: every uncovered fragment on a vector-carrying tile would
  // answer `scene.pick` with primitive 0 while the rendered image is unchanged.
  assert.ok(
    WGSL_PICK_PUBLISHED_BELOW_COVERAGE_EARLY_OUT,
    "vectorPolylineRender publishes the pick index above its coverage early-out",
  );
  // The GLSL oracle makes the same ordering, so this is parity, not a rule
  // invented here.
  assert.ok(
    glslCommon.indexOf("vectorPickPrimitiveIndex = nearestPrimitiveIndex;") >
      glslCommon.indexOf("if (nearestEdgeDistance > vectorCoverageRadius)"),
    "the GLSL oracle no longer publishes below its own coverage early-out",
  );
});

test("P3 — a tile with nothing draped answers exactly as it did before the pick word existed", () => {
  // The per-tile opt-in, as behaviour. A tile with no vector data packs to
  // null and binds the shared placeholder, so the pick pass writes the globe's
  // own colour and nothing else — byte-identical to the unconditional
  // `out.color = camera.pickColor` this replaced.
  const empty = packVectorTileWords({});
  assert.equal(empty, null, "an empty bake must still pack to the placeholder");
  for (const uv of sampleRaster()) {
    const out = wgslVectorPickColorOver(
      empty,
      uv,
      SCREEN_FROM_UV,
      SURFACE_PICK,
    );
    assert.deepEqual(out, SURFACE_PICK);
  }
  // And inside a vector-carrying tile, a fragment the stroke does not reach
  // gets the same answer. The colour assertion below is what proves the sample
  // really is off every stroke, rather than assuming it.
  const baked = buildBakedTile();
  const words = packVectorTileWords(baked);
  const missed = [0.999, 0.001];
  const color = wgslVectorPolylineRender(
    words,
    missed,
    SCREEN_FROM_UV,
    BASE,
    {},
  );
  assert.deepEqual(color, BASE, "the sample must be off every stroke");
  assert.deepEqual(
    wgslVectorPickColorOver(words, missed, SCREEN_FROM_UV, SURFACE_PICK),
    SURFACE_PICK,
    "a fragment with no vector over it must keep the globe's own pick colour",
  );
});

test("P4 — a primitive with no pick id leaves the globe's own answer standing", () => {
  // The one place the two backends deliberately differ, and the reason.
  //
  // `VectorPipeline._writePickColor` writes `Color.fromRgba(0)` — four zero
  // bytes — for a collection built without `allowPicking`, and for one frame
  // after a bake that ran before `BufferPrimitiveCollection._updatePickIds`
  // did. WebGL composites those zeros verbatim, but it can afford to: the
  // surface colour it composites them over is the literal `vec4(0.0)` that
  // `GlobeSurfaceTileProviderRendering` writes into `command.pickId`, so both
  // answers are "nothing" and the difference is unobservable.
  //
  // This backend hands the composite `camera.pickColor`, which is the globe's
  // own id when `globe.pickable` is set. Compositing a zero over that would
  // punch a hole in the globe's answer that nothing asked for, so a zero pick
  // word is read as "this primitive did not opt in" instead. The backends can
  // only disagree here when `globe.pickable` is true — a fork-only flag the
  // WebGL globe path has never honored ("Currently honored by the WebGPU
  // backend only", Globe.js).
  const baked = buildBakedTile();
  baked.pickColors = [new Uint8Array(baked.primitiveCount * 4)];
  const words = packVectorTileWords(baked);
  let covered = 0;
  for (const uv of sampleRaster()) {
    const color = wgslVectorPolylineRender(words, uv, SCREEN_FROM_UV, BASE, {});
    if (color.every((v, i) => Math.abs(v - BASE[i]) <= 1e-6)) {
      continue;
    }
    covered++;
    assert.deepEqual(
      wgslVectorPickColorOver(words, uv, SCREEN_FROM_UV, SURFACE_PICK),
      SURFACE_PICK,
      `a drawn but unpickable primitive answered at ${JSON.stringify(uv)}`,
    );
  }
  assert.ok(covered > 20, `only ${covered} samples were actually draped`);
  // A bake old enough to carry no pickColors at all packs the same zeros.
  delete baked.pickColors;
  const wordsWithoutPickRun = packVectorTileWords(baked);
  const primitivesBase = wordsWithoutPickRun[VECTOR_TILE_PRIMITIVES_BASE];
  for (let i = 0; i < baked.primitiveCount; i++) {
    assert.equal(
      wordsWithoutPickRun[primitivesBase + i * VECTOR_PRIMITIVE_STRIDE + 2],
      0,
      "a bake without pick colours must pack a zero pick word, not garbage",
    );
  }
});

test("P5 — the pick word carries all four bytes of the id, alpha included", () => {
  // The pick colour is a packed uint32 KEY (`GraphicsContext#createPickId` →
  // `Color.fromRgba`), so alpha is the key's high byte. The fixture's third id
  // is 0x01000000, whose r, g and b are all zero: a packer that treated alpha
  // as an opacity — forcing it to 255, or dropping it — would turn that id
  // into a different one, and a reader that ignored it would resolve it to
  // "nothing picked". The identity round trip through the real registry is
  // `vector-draping-pick-identity.spec.mjs`; this is the packing half.
  const baked = buildBakedTile();
  const words = packVectorTileWords(baked);
  const primitivesBase = words[VECTOR_TILE_PRIMITIVES_BASE];
  const expected = [0x01020304, 0x00000101, 0x01000000];
  for (let i = 0; i < expected.length; i++) {
    assert.equal(
      words[primitivesBase + i * VECTOR_PRIMITIVE_STRIDE + 2] >>> 0,
      expected[i] >>> 0,
      `primitive ${i}'s pick word lost bits`,
    );
  }
});

// ═══════════════════════════════════════════════════════════════════════
// E. The UV Jacobian INVERSION — NEW-WEBGPU-VECTOR-DRAPING-HORIZONTAL-STREAKS
// ═══════════════════════════════════════════════════════════════════════

test("E1 — terrain skirt strips carry a bit-identical UV axis, so their Jacobian is EXACTLY singular", () => {
  // Real tessellator, real skirts. This is the physical precondition the whole
  // defect rests on: if a skirt vertex ever got its own u/v, the determinant
  // would be merely small rather than zero and no threshold would fire.
  const width = 5;
  const height = 5;
  const baked = HeightmapTessellator.computeVertices({
    heightmap: new Float32Array(width * height),
    width,
    height,
    skirtHeight: 1000.0,
    // A real level-6 geographic tile from the C11-213 acceptance frame.
    nativeRectangle: new Rectangle(-106.875, 36.5625, -104.0625, 39.375),
    isGeographic: true,
  });
  const encoding = baked.encoding;
  const vertexCount = baked.vertices.length / encoding.stride;
  const uvAt = (index) =>
    encoding.decodeTextureCoordinates(baked.vertices, index, new Cartesian2());

  const gridVertexCount = width * height;
  assert.equal(
    vertexCount,
    gridVertexCount + width * 2 + height * 2,
    "fixture must actually have skirts",
  );

  // Skirt run order, per HeightmapTessellator: west, south, east, north.
  const runs = [
    { name: "west", start: gridVertexCount, count: height, axis: "x" },
    { name: "south", start: gridVertexCount + height, count: width, axis: "y" },
    {
      name: "east",
      start: gridVertexCount + height + width,
      count: height,
      axis: "x",
    },
    {
      name: "north",
      start: gridVertexCount + height + width + height,
      count: width,
      axis: "y",
    },
  ];
  // The grid edge each skirt run hangs from, in grid-vertex indices.
  const edges = {
    west: Array.from({ length: height }, (_, r) => r * width),
    south: Array.from({ length: width }, (_, c) => (height - 1) * width + c),
    east: Array.from({ length: height }, (_, r) => r * width + width - 1),
    north: Array.from({ length: width }, (_, c) => c),
  };

  for (const run of runs) {
    const values = [];
    for (let i = 0; i < run.count; i++) {
      values.push(uvAt(run.start + i)[run.axis]);
    }
    for (const index of edges[run.name]) {
      values.push(uvAt(index)[run.axis]);
    }
    // One distinct value across the skirt run AND the grid edge it hangs from,
    // compared with `===` so a rounding difference would fail. Every vertex of
    // every quad in the strip therefore shares this component, so all UV
    // differences within the strip are parallel and ANY screen-space Jacobian
    // built from them — whichever two triangles the index buffer makes, at
    // whatever camera — is rank 1 with an exactly zero determinant.
    const distinct = new Set(values);
    assert.equal(
      distinct.size,
      1,
      `${run.name} skirt + edge must share ONE ${run.axis} value bit-for-bit, saw ${[...distinct].join(", ")}`,
    );
    // The other component must actually vary, or the strip would be a point and
    // the singularity would be trivial rather than the real geometry.
    const otherAxis = run.axis === "x" ? "y" : "x";
    const spread = new Set(
      Array.from(
        { length: run.count },
        (_, i) => uvAt(run.start + i)[otherAxis],
      ),
    );
    assert.ok(
      spread.size > 1,
      `${run.name} skirt must span a range of ${otherAxis}`,
    );
  }
});

test("E2 — on a skirt Jacobian BOTH backends leave every fragment untouched", () => {
  const baked = buildBakedTile();
  const words = packVectorTileWords(baked);

  // Control: the same fixture, same samples, an INVERTIBLE Jacobian. If this
  // did not paint, E2 would be proving nothing.
  const interior = compareBackendsFromJacobian(baked, words, INTERIOR_JACOBIAN);
  assert.equal(interior.differences.length, 0, "interior legs must agree");
  assert.ok(
    interior.painted > 20,
    `control must drape something; painted ${interior.painted}`,
  );

  for (const [name, jacobian] of [
    ["north/south", SKIRT_JACOBIAN_NS],
    ["east/west", SKIRT_JACOBIAN_WE],
  ]) {
    assert.equal(
      glslScreenFromUv(jacobian.uvDx, jacobian.uvDy),
      null,
      `${name} skirt must have no GLSL screen-space metric`,
    );
    assert.equal(
      wgslScreenFromUv(jacobian.uvDx, jacobian.uvDy),
      null,
      `${name} skirt must have no WGSL screen-space metric`,
    );
    const skirt = compareBackendsFromJacobian(baked, words, jacobian);
    assert.equal(skirt.differences.length, 0, `${name} skirt legs disagreed`);
    assert.equal(
      skirt.painted,
      0,
      `${name} skirt painted ${skirt.painted} of ${skirt.samples} fragments; a skirt must drape NOTHING`,
    );
  }
});

test("M6 — inverting a singular Jacobian to the ZERO matrix is DETECTED", () => {
  const baked = buildBakedTile();
  const words = packVectorTileWords(baked);
  for (const [name, jacobian] of [
    ["north/south", SKIRT_JACOBIAN_NS],
    ["east/west", SKIRT_JACOBIAN_WE],
  ]) {
    const mutated = compareBackendsFromJacobian(baked, words, jacobian, {
      singularJacobianZeroMatrix: true,
    });
    assert.ok(
      mutated.differences.length > 0,
      `a zero-matrix inverse on a ${name} skirt must NOT compare equal to WebGL`,
    );
    // Not a few stray pixels: a zero screen metric makes the distance test 0 <
    // lineWidth for the first segment in EVERY cell that holds one, which is
    // what turned the skirt ring into a full-width streak in the probe frame.
    assert.ok(
      mutated.painted > mutated.samples * 0.5,
      `the defect must paint most of the skirt; painted ${mutated.painted} of ${mutated.samples}`,
    );
  }
});

test("E4 — an edge-on skirt is rejected even though its determinant is NOT zero", () => {
  // NEW-WEBGL-VECTOR-DRAPING-RESIDUAL-EXTENT. This is the case the Batch-834
  // guard could not see, and the reason it moved WebGL's numbers by exactly
  // zero pixels: the determinant is ~1e-9, twelve orders of magnitude above the
  // 1e-20 floor, so the fragment sailed through and got inverted.
  const baked = buildBakedTile();
  const words = packVectorTileWords(baked);

  for (const [name, jacobian] of [
    ["north/south", SKIRT_JACOBIAN_NS_SLIVER],
    ["east/west", SKIRT_JACOBIAN_WE_SLIVER],
  ]) {
    const det = Math.abs(determinant2x2(jacobian.uvDx, jacobian.uvDy));
    assert.ok(
      det > GLSL_SINGULAR_EPSILON * 1e6,
      `${name} sliver must be far above the exactly-singular floor to be the case under test; |det| = ${det}`,
    );
    assert.ok(
      conditionRatio(jacobian.uvDx, jacobian.uvDy) > GLSL_CONDITION_CEILING,
      `${name} sliver must be over the condition ceiling`,
    );

    // WHY it paints without the guard: the inverted matrix under-reports the
    // pixel distance of a purely-u offset by a large factor, so a segment far
    // outside the line's width still tests as inside it.
    const corrupted = inverse2x2(
      jacobian.uvDx,
      jacobian.uvDy,
      determinant2x2(jacobian.uvDx, jacobian.uvDy),
    );
    const offset = name === "north/south" ? [0.05, 0] : [0, 0.05];
    const reported = Math.hypot(...applyScreenFromUv(corrupted, offset));
    const truePixels = 0.05 / ACCEPTANCE_FRAME_TRUE_UV_PER_PIXEL;
    assert.ok(
      reported < truePixels / 4,
      `${name} sliver must badly UNDER-report distance for the defect to exist; reported ${reported.toFixed(1)} px vs true ${truePixels.toFixed(1)} px`,
    );

    assert.equal(
      glslScreenFromUv(jacobian.uvDx, jacobian.uvDy),
      null,
      `${name} sliver must have no GLSL screen-space metric`,
    );
    assert.equal(
      wgslScreenFromUv(jacobian.uvDx, jacobian.uvDy),
      null,
      `${name} sliver must have no WGSL screen-space metric`,
    );

    const skirt = compareBackendsFromJacobian(baked, words, jacobian);
    assert.equal(skirt.differences.length, 0, `${name} sliver legs disagreed`);
    assert.equal(
      skirt.painted,
      0,
      `${name} sliver painted ${skirt.painted} of ${skirt.samples} fragments; a skirt must drape NOTHING`,
    );
  }
});

test("M7 — restoring the exactly-zero-determinant-only guard is DETECTED", () => {
  // The mutation is the Batch-834 shader verbatim: keep the 1e-20 floor, drop
  // the condition term. It must bring the false positives back on BOTH
  // backends — this is not a WebGPU-only defect, which is why the mutation is
  // applied to the GLSL model too.
  const baked = buildBakedTile();
  const words = packVectorTileWords(baked);
  for (const [name, jacobian] of [
    ["north/south", SKIRT_JACOBIAN_NS_SLIVER],
    ["east/west", SKIRT_JACOBIAN_WE_SLIVER],
  ]) {
    const mutated = compareBackendsFromJacobian(baked, words, jacobian, {
      absoluteSingularEpsilonOnly: true,
    });
    assert.ok(
      mutated.painted > 0,
      `the ${name} sliver must drape again once the condition term is dropped, or this spec would pass with the defect present`,
    );
    // The exactly-singular skirts must STILL be caught by the surviving
    // 1e-20 floor, or the mutation would be proving the wrong thing.
    for (const exact of [SKIRT_JACOBIAN_NS, SKIRT_JACOBIAN_WE]) {
      assert.equal(
        glslScreenFromUv(exact.uvDx, exact.uvDy, {
          absoluteSingularEpsilonOnly: true,
        }),
        null,
        "the exactly-zero determinant must stay caught by the epsilon floor",
      );
    }
  }
});

test("E5 — the condition ceiling leaves real foreshortening alone", () => {
  // The guard must not be one-sided. A pixels→uv map that is a rotation times
  // an anisotropic scale is exactly what a grazing camera produces, and the
  // whole reason `screenFromUv` exists; rejecting it would silently delete the
  // drape at the far end of gate D's oblique view instead of fixing anything.
  // Worst case is a 45° rotation, where κ + 1/κ peaks for a given anisotropy.
  const worst = { ratio: 0, angleDeg: 0, condition: 0 };
  for (let ratio = 1; ratio <= 100; ratio++) {
    for (let angleDeg = 0; angleDeg <= 90; angleDeg += 5) {
      const a = (angleDeg * Math.PI) / 180;
      const k = 1 / ratio;
      // columns of diag(1, k) * R(a), scaled to a plausible uv-per-pixel.
      const s = 1 / 320.6;
      const c0 = [s * Math.cos(a), s * k * Math.sin(a)];
      const c1 = [-s * Math.sin(a), s * k * Math.cos(a)];
      const condition = conditionRatio(c0, c1);
      if (condition > worst.condition) {
        Object.assign(worst, { ratio, angleDeg, condition });
      }
      assert.ok(
        condition <= GLSL_CONDITION_CEILING,
        `${ratio}:1 foreshortening at ${angleDeg}° must still drape; condition ${condition.toFixed(1)} exceeded the ceiling ${GLSL_CONDITION_CEILING}`,
      );
    }
  }
  // Pin the headroom so a future tightening of the ceiling has to argue with a
  // number rather than silently eat the grazing case.
  assert.ok(
    worst.condition * 5 < GLSL_CONDITION_CEILING,
    `worst legitimate condition ${worst.condition.toFixed(1)} (${worst.ratio}:1 at ${worst.angleDeg}°) leaves under 5x headroom below the ceiling ${GLSL_CONDITION_CEILING}`,
  );
});

test("E3 — neither shader inverts a singular Jacobian, and both use the same threshold", (t) => {
  if (GLSL_USES_JACOBIAN) {
    assert.equal(
      WGSL_SINGULAR_EPSILON,
      GLSL_SINGULAR_EPSILON,
      "the two backends must abandon the fragment at the same determinant",
    );
    assert.equal(
      WGSL_CONDITION_CEILING,
      GLSL_CONDITION_CEILING,
      "the two backends must abandon the fragment at the same condition number",
    );
  }

  const wgslStart = wgsl.indexOf("fn vectorInverse2x2(");
  assert.ok(wgslStart > 0);
  const wgslRest = wgsl.slice(wgslStart);
  const wgslBody = wgslRest.slice(0, wgslRest.indexOf("\nfn ", 1));
  assert.ok(
    !/return\s+mat2x2<f32>\(\s*vec2<f32>\(0\.0,\s*0\.0\),\s*vec2<f32>\(0\.0,\s*0\.0\),?\s*\)/.test(
      wgslBody,
    ),
    "vectorInverse2x2 must not answer a singular matrix with the zero matrix — that is a distance of 0, i.e. an unconditional hit",
  );

  // The abandon has to be in the RENDER function, before any distance test.
  const renderStart = wgsl.indexOf("fn vectorPolylineRender(");
  const renderRest = wgsl.slice(renderStart);
  const renderBody = renderRest.slice(0, renderRest.indexOf("\nfn ", 1));
  const guard = renderBody.indexOf("abs(uvJacobianDet) < ");
  // Anchored on the inverted matrix being APPLIED, not on what the operand is
  // called: the two shaders name it differently (`offsetUv` / `offsetToLine`)
  // and upstream renames are not behaviour changes.
  const distanceTest = renderBody.indexOf("length(screenFromUv * ");
  assert.ok(guard > 0, "the WGSL render function must test the determinant");
  assert.ok(distanceTest > guard, "the guard must precede the distance test");
  assert.match(
    renderBody.slice(guard, distanceTest),
    /return baseColor;/,
    "a singular Jacobian must return the untouched base colour",
  );

  // The condition term has to sit in the SAME abandon, ahead of the inversion —
  // NEW-WEBGL-VECTOR-DRAPING-RESIDUAL-EXTENT is the case where the determinant
  // term alone passes and the matrix is inverted anyway.
  assert.match(
    renderBody.slice(guard, distanceTest),
    /uvJacobianNormSquared\s*>\s*VECTOR_UV_JACOBIAN_MAX_CONDITION\s*\*\s*abs\(uvJacobianDet\)/,
    "GlobeTerrain.wgsl must also abandon a badly conditioned Jacobian, not only an exactly singular one",
  );

  if (!GLSL_USES_JACOBIAN) {
    t.skip(
      "VectorCommon.glsl migrated from inverse(uvJacobian) to czm_metersPerPixel in CesiumJS 1.148; the WGSL width rule is tracked by DEFERRED_WORK.md UPSTREAM-1148-DRAPED-VECTOR-WIDTH-AND-OVER",
    );
    return;
  }

  // GLSL relied on `inverse()` being undefined for a singular matrix. It is
  // explicit now, so the two backends agree by construction rather than by
  // driver behaviour.
  const glslGuard = glslCommon.indexOf("abs(uvJacobianDet) < ");
  const glslInverse = glslCommon.indexOf("inverse(uvJacobian)");
  const glslDistance = glslCommon.indexOf("length(screenFromUv * ");
  assert.ok(glslGuard > 0 && glslInverse > glslGuard);
  assert.ok(
    glslDistance > glslInverse,
    "VectorCommon.glsl must apply screenFromUv only after inverting it",
  );
  assert.match(
    glslCommon.slice(glslGuard, glslInverse),
    /return baseColor;/,
    "VectorCommon.glsl must abandon the fragment rather than call inverse() on a singular matrix",
  );
  assert.match(
    glslCommon.slice(glslGuard, glslInverse),
    /uvJacobianNormSquared\s*>\s*VECTOR_UV_JACOBIAN_MAX_CONDITION\s*\*\s*abs\(uvJacobianDet\)/,
    "VectorCommon.glsl must also abandon a badly conditioned Jacobian, not only an exactly singular one",
  );
});

// ═══════════════════════════════════════════════════════════════════════
// C. Bake routing — the real VectorPipeline, and the mutation that skips it
// ═══════════════════════════════════════════════════════════════════════

function fakeWebGPUContext(calls) {
  return {
    getFeatureRenderer(key) {
      return {
        prepareVectorTileData(context, data) {
          calls.push({ key, context, data });
          data.rendererResources = {
            destroyed: false,
            destroy() {
              this.destroyed = true;
            },
          };
          return true;
        },
      };
    },
  };
}

// A WebGL context registers no GLOBE_SURFACE renderer. This double models that
// AND has no `_gl`, so falling through to the WebGL `Texture` path throws —
// which is exactly the observable we want ("the texture path was entered").
function fakeWebGLContext() {
  return {
    getFeatureRenderer() {
      return undefined;
    },
  };
}

test("C0 — VectorProvider offers one complete CPU bake before any WebGL realization", () => {
  for (const call of [
    "packPolylineGrid(result)",
    "packPolygonGrid(result)",
    "packPrimitiveTextures(context, result)",
    "packPolylineTextures(context, result)",
    "packPolygonTextures(context, result)",
  ]) {
    assert.equal(
      vectorProviderJs.split(call).length - 1,
      1,
      `${call} must occur exactly once in VectorProvider`,
    );
  }

  const polylineGrid = vectorProviderJs.indexOf("packPolylineGrid(result)");
  const polygonGrid = vectorProviderJs.indexOf("packPolygonGrid(result)");
  const claim = vectorProviderJs.indexOf(
    "packPrimitiveTextures(context, result)",
  );
  const polylineTextures = vectorProviderJs.indexOf(
    "packPolylineTextures(context, result)",
  );
  const polygonTextures = vectorProviderJs.indexOf(
    "packPolygonTextures(context, result)",
  );
  assert.ok(polylineGrid < claim && polygonGrid < claim);
  assert.ok(claim < polylineTextures && claim < polygonTextures);
  assert.match(
    vectorProviderJs,
    /if \(VectorPipeline\.packPrimitiveTextures\(context, result\)\) \{\s*return result;\s*\}/,
    "a backend claim must return before either WebGL texture family is constructed",
  );
});

test("C1 — one backend claim suppresses every WebGL texture family", () => {
  const baked = buildBakedTile();
  baked.polygonRings = [
    new Float64Array([0.2, 0.2, 0.8, 0.2, 0.8, 0.8, 0.2, 0.8]),
  ];
  baked.polygonRingPrimitiveIndices = [2];
  VectorPipeline.packPolygonGrid(baked);
  const calls = [];
  const context = fakeWebGPUContext(calls);
  const claimed = VectorPipeline.packPrimitiveTextures(context, baked);

  assert.equal(claimed, true);
  assert.equal(
    calls.length,
    1,
    "the backend must receive the bake exactly once",
  );
  assert.equal(calls[0].context, context);
  assert.equal(calls[0].data, baked);
  assert.ok(
    baked.polylineGridCellIndices && baked.polygonGridCellIndices,
    "both CPU lookup families must be complete before the backend claim",
  );
  assert.ok(baked.rendererResources, "backend resources must be installed");
  for (const slot of [
    "polylineSegmentTexture",
    "widthTexture",
    "colorTexture",
    "polylineSegmentPrimitiveIndicesTexture",
    "polylineGridCellIndicesTexture",
    "polygonEdgeTexture",
    "polygonEdgePrimitiveIndicesTexture",
    "polygonGridCellIndicesTexture",
  ]) {
    assert.equal(
      baked[slot],
      undefined,
      `${slot} must stay unallocated on a backend-claimed bake`,
    );
  }
});

test("C2 — with no backend renderer the WebGL shared and polyline texture paths still run", () => {
  assert.throws(
    () =>
      VectorPipeline.packPrimitiveTextures(
        fakeWebGLContext(),
        buildBakedTile(),
      ),
    "the WebGL shared primitive textures must be reached when no feature renderer claims the bake",
  );
  assert.throws(
    () =>
      VectorPipeline.packPolylineTextures(fakeWebGLContext(), buildBakedTile()),
    "the WebGL polyline texture family must remain reachable",
  );
});

test("M2 — a bake that ignores the backend is DETECTED", () => {
  // The pre-fix `packPolylineTextures`: straight to `new Texture(...)`.
  const baked = buildBakedTile();
  const calls = [];
  let threw = false;
  try {
    // Reproduce the fallback by handing the ownership arbiter a context whose
    // feature renderer DECLINES, and assert it reaches WebGL allocation.
    VectorPipeline.packPrimitiveTextures(
      {
        getFeatureRenderer(key) {
          calls.push(key);
          return { prepareVectorTileData: () => false };
        },
      },
      baked,
    );
  } catch {
    threw = true;
  }
  assert.equal(calls.length, 1);
  assert.ok(
    threw,
    "declining the bake must fall through to the WebGL texture path, proving the WebGPU branch is what suppresses it",
  );
  assert.equal(baked.rendererResources, undefined);
});

test("C3 — freeResources releases backend resources and clears the slot", () => {
  const baked = buildBakedTile();
  const calls = [];
  VectorPipeline.packPrimitiveTextures(fakeWebGPUContext(calls), baked);
  const resources = baked.rendererResources;
  VectorPipeline.freeResources(baked);
  assert.equal(resources.destroyed, true);
  assert.equal(baked.rendererResources, undefined);
});

test("C4 — resolveVectorTileBuffer refuses another device's buffer and destroyed buffers", () => {
  const deviceA = { id: "A" };
  const deviceB = { id: "B" };
  const placeholder = { id: "placeholder" };
  const realBuffer = { id: "real" };

  assert.equal(
    resolveVectorTileBuffer(deviceA, undefined, placeholder),
    placeholder,
  );
  assert.equal(
    resolveVectorTileBuffer(
      deviceA,
      { rendererResources: { device: deviceB, buffer: realBuffer } },
      placeholder,
    ),
    placeholder,
    "a buffer realized on another device must never be bound (multi-context)",
  );
  assert.equal(
    resolveVectorTileBuffer(
      deviceA,
      { rendererResources: { device: deviceA, buffer: null } },
      placeholder,
    ),
    placeholder,
    "a destroyed buffer must fall back to the placeholder",
  );
  assert.equal(
    resolveVectorTileBuffer(
      deviceA,
      { rendererResources: { device: deviceA, buffer: realBuffer } },
      placeholder,
    ),
    realBuffer,
  );
});

test("C5 — cached CPU bakes realize once per exact device generation", () => {
  const previousUsage = globalThis.GPUBufferUsage;
  globalThis.GPUBufferUsage = { STORAGE: 1, COPY_DST: 2 };
  try {
    const baked = buildBakedTile();
    const retainedGrid = baked.polylineGridCellIndices;
    const retainedSegments = baked.polylineSegmentTexels;
    const events = [];
    const makeDevice = (id) => ({
      id,
      createBuffer(descriptor) {
        const buffer = {
          id: `${id}-${events.length}`,
          destroyed: false,
          destroy() {
            this.destroyed = true;
            events.push({ type: "destroy", device: id, buffer: this });
          },
        };
        events.push({ type: "create", device: id, descriptor, buffer });
        return buffer;
      },
      queue: {
        writeBuffer(buffer, offset, words) {
          events.push({
            type: "write",
            device: id,
            buffer,
            offset,
            byteLength: words.byteLength,
          });
        },
      },
    });

    const deviceA = makeDevice("A");
    const deviceB = makeDevice("B");
    let featureLookups = 0;
    let backendClaims = 0;
    const context = {
      device: deviceA,
      resourceGeneration: 1,
      getFeatureRenderer() {
        featureLookups++;
        return {
          prepareVectorTileData(activeContext, data) {
            backendClaims++;
            return prepareWebGPUVectorTileData(activeContext, data);
          },
        };
      },
    };

    assert.equal(VectorPipeline.prepareRendererResources(context, baked), true);
    const generation1 = baked.rendererResources;
    assert.equal(VectorPipeline.prepareRendererResources(context, baked), true);
    assert.equal(baked.rendererResources, generation1);
    assert.equal(featureLookups, 1, "same tuple must bypass the registry");
    assert.equal(backendClaims, 1, "same tuple must not be claimed twice");

    context.resourceGeneration = 2;
    assert.equal(VectorPipeline.prepareRendererResources(context, baked), true);
    const generation2 = baked.rendererResources;
    assert.notEqual(generation2, generation1);
    assert.equal(generation1.buffer, null, "old generation must be destroyed");
    assert.equal(generation2.resourceGeneration, 2);

    context.device = deviceB;
    assert.equal(VectorPipeline.prepareRendererResources(context, baked), true);
    const deviceBResources = baked.rendererResources;
    assert.equal(
      generation2.buffer,
      null,
      "old device buffer must be destroyed",
    );
    assert.equal(deviceBResources.device, deviceB);
    assert.equal(VectorPipeline.prepareRendererResources(context, baked), true);
    assert.equal(featureLookups, 3);
    assert.equal(backendClaims, 3, "one claim is allowed for each exact tuple");
    assert.equal(events.filter((event) => event.type === "create").length, 3);
    assert.equal(events.filter((event) => event.type === "write").length, 3);

    assert.equal(baked.polylineGridCellIndices, retainedGrid);
    assert.equal(baked.polylineSegmentTexels, retainedSegments);
    assert.match(
      vectorProviderJs,
      /if \(!(?:intersectRectangles|this\._isStale\()[\s\S]{0,1200}?VectorPipeline\.prepareRendererResources\(context, currentData\);[\s\S]{0,80}?return currentData;/,
      "device reconciliation must happen during cached tile preparation",
    );
    assert.doesNotMatch(
      rendererTs,
      /prepareWebGPUVectorTileData\(/,
      "the draw/bind-group path must only resolve already-realized buffers",
    );
    VectorPipeline.freeResources(baked);
  } finally {
    if (previousUsage === undefined) {
      delete globalThis.GPUBufferUsage;
    } else {
      globalThis.GPUBufferUsage = previousUsage;
    }
  }
});

test("C6 — unchanged WebGL tiles negative-cache one exact context tuple", () => {
  const baked = buildBakedTile();
  let featureLookups = 0;
  const webglContext = {
    resourceGeneration: 0,
    getFeatureRenderer() {
      featureLookups++;
      return undefined;
    },
  };

  assert.equal(
    VectorPipeline.prepareRendererResources(webglContext, baked),
    false,
  );
  assert.equal(featureLookups, 1);

  for (let frame = 0; frame < 100; frame++) {
    assert.equal(
      VectorPipeline.prepareRendererResources(webglContext, baked),
      false,
    );
  }
  assert.equal(
    featureLookups,
    1,
    "the same WebGL tuple must bypass the feature-renderer registry",
  );

  webglContext.resourceGeneration = 1;
  assert.equal(
    VectorPipeline.prepareRendererResources(webglContext, baked),
    false,
  );
  assert.equal(
    featureLookups,
    2,
    "a new native-resource generation must receive one fresh probe",
  );

  let secondContextLookups = 0;
  const secondWebglContext = {
    resourceGeneration: 1,
    getFeatureRenderer() {
      secondContextLookups++;
      return undefined;
    },
  };
  assert.equal(
    VectorPipeline.prepareRendererResources(secondWebglContext, baked),
    false,
  );
  assert.equal(secondContextLookups, 1);
  assert.equal(
    VectorPipeline.prepareRendererResources(secondWebglContext, baked),
    false,
  );
  assert.equal(secondContextLookups, 1);

  VectorPipeline.freeResources(baked);
  assert.equal(baked.rendererResourceMissContext, undefined);
  assert.equal(baked.rendererResourceMissGeneration, undefined);
});

// ═══════════════════════════════════════════════════════════════════════
// D. Source contracts — lockstep and the WGSL rules that forced the shape
// ═══════════════════════════════════════════════════════════════════════

test("D1 — both twins carry a vector path", () => {
  assert.match(glslCommon, /vec4 vectorPolylineRender\(/);
  assert.match(glslGlobe, /#ifdef HAS_VECTOR_LAYER/);
  assert.match(glslGlobe, /vectorPolylineRender\(v_textureCoordinates\.xy/);
  assert.match(wgsl, /fn vectorPolylineRender\(/);
  assert.match(wgsl, /fn vectorOffsetToLine\(/);
});

test("D2 — the WGSL lookup is one read-only storage buffer at group 2 binding 11", () => {
  assert.match(
    wgsl,
    /@group\(2\) @binding\(11\) var<storage, read> vectorTileData: array<u32>;/,
    "the vector lookup must be a read-only storage buffer, not sampled textures",
  );
  assert.match(
    layoutsTs,
    /storageBuffer\(11, Stage\.FRAGMENT, \{ readOnly: true \}\)/,
    "the group-2 layout must declare binding 11 to match the WGSL",
  );
  assert.match(
    rendererTs,
    /\{ binding: 11, resource: \{ buffer: vectorBuffer \} \}/,
    "the group-2 bind group must supply binding 11 on every draw",
  );
  // The sampled-texture budget is untouched — five extra sampled textures
  // would break default-limit adapters, which is why this is a buffer.
  const typesTs = fs.readFileSync(
    path.join(
      root,
      "packages/engine/Source/Renderer/WebGPU/WebGPUGlobeSurfaceTypes.ts",
    ),
    "utf8",
  );
  assert.match(
    typesTs,
    /export const GLOBE_NON_IMAGERY_FRAGMENT_TEXTURES = 12;/,
    "adding sampled textures for the vector layer would overflow the reduced layout",
  );
});

test("D3 — derivatives are hoisted to fragment entry, never taken under the storage-buffer gate", () => {
  const start = wgsl.indexOf("fn vectorPolylineRender(");
  assert.ok(start > 0);
  // Body extends to the next top-level `fn ` declaration.
  const rest = wgsl.slice(start);
  const end = rest.indexOf("\nfn ", 1);
  const body = end > 0 ? rest.slice(0, end) : rest;
  assert.ok(
    !/\bdpdx\(|\bdpdy\(|\bfwidth\(/.test(body),
    "a derivative builtin inside the vector function would be a WGSL uniformity error (storage reads are non-uniform)",
  );
  assert.match(
    wgsl,
    /let vectorUV_dx = dpdx\(input\.v_textureCoordinates\.xy\);/,
    "the Jacobian must be taken at fragment entry, on the RAW (unclamped) tile UV like GlobeFS does",
  );
  assert.match(
    wgsl,
    /let vectorUV_dy = dpdy\(input\.v_textureCoordinates\.xy\);/,
  );
});

test("D4 — the composite runs after the underground tint and before the translucency ramp", () => {
  // Anchored on the three statements themselves, not on the comments above
  // them: `undergroundControl` / `localizedTranslucencyRectangle` are each read
  // exactly once, inside their own composite block.
  const undergroundWgsl = wgsl.indexOf(
    "let distanceFromEllipsoid = camera.undergroundControl.y;",
  );
  const vectorWgsl = wgsl.indexOf(
    "let vectorComposited = vectorPolylineRender(",
  );
  const translucencyWgsl = wgsl.indexOf(
    "let tRect = tile.localizedTranslucencyRectangle;",
  );
  assert.ok(undergroundWgsl > 0 && vectorWgsl > 0 && translucencyWgsl > 0);
  assert.ok(
    undergroundWgsl < vectorWgsl && vectorWgsl < translucencyWgsl,
    "WGSL ordering must mirror GlobeFS: UNDERGROUND_COLOR, HAS_VECTOR_LAYER, TRANSLUCENT",
  );

  // `lastIndexOf`: GlobeFS declares UNDERGROUND_COLOR / TRANSLUCENT blocks in
  // its uniform + forward-declaration prologue too; the ordering that matters
  // is the one in the composite tail of `main()`.
  const undergroundGlsl = glslGlobe.lastIndexOf("#ifdef UNDERGROUND_COLOR");
  const vectorGlsl = glslGlobe.lastIndexOf("#ifdef HAS_VECTOR_LAYER");
  const translucentGlsl = glslGlobe.lastIndexOf("#ifdef TRANSLUCENT");
  assert.ok(undergroundGlsl > 0 && vectorGlsl > 0 && translucentGlsl > 0);
  assert.ok(
    undergroundGlsl < vectorGlsl && vectorGlsl < translucentGlsl,
    "the GLSL ordering this mirrors must not have moved",
  );
});

test("D5 — the bake routes through the feature-renderer registry, not an isWebGPU test", () => {
  assert.match(
    vectorPipelineJs,
    /featureRenderer\.prepareVectorTileData\(context, result\)/,
  );
  assert.ok(
    !/isWebGPU|Renderer\/WebGPU\//.test(vectorPipelineJs),
    "Core/VectorPipeline.js must not branch on the backend or import Renderer/WebGPU (Principle 2)",
  );
  assert.match(
    featureRenderersTs,
    /prepareVectorTileData: prepareWebGPUVectorTileData,/,
    "the WebGPU GLOBE_SURFACE descriptor must expose the bake hook",
  );
});

test("D6 — the shader's per-fragment loop is bounded by the header's own segment count", () => {
  assert.match(
    wgsl,
    /indexEnd = min\(indexEnd, segmentCount\);/,
    "an unbounded per-fragment loop from a corrupt offset must be impossible",
  );
  assert.match(wgsl, /indexStart = min\(indexStart, indexEnd\);/);
});

test("D7 — GlobeTerrain.wgsl still passes naga validation with the vector path", async () => {
  const nagaDirectory = path.join(
    root,
    "Tools/shader-pipeline/naga-wasm-tools",
  );
  const naga = await import(
    pathToFileURL(path.join(nagaDirectory, "naga_wasm_tools.js")).href
  );
  await naga.default({
    module_or_path: fs.readFileSync(
      path.join(nagaDirectory, "naga_wasm_tools_bg.wasm"),
    ),
  });
  // D7 checks parse and resolution including `fragmentPickMain`; uniformity,
  // Tint and pipeline creation are first proven on Edge, so gate G remains the
  // first live check.
  assert.doesNotThrow(() => naga.validate_wgsl(expandDefines(wgsl, [])));
  assert.doesNotThrow(() =>
    naga.validate_wgsl(expandDefines(wgsl, ["GLOBE_IMAGERY_REDUCED"])),
  );
});

// `//>>ifdef` expansion for a given define set — the `//>>else` branch is the
// historical path, matching `WebGPUShaderPreprocessor`'s zero-mask contract.
function expandDefines(source, defines) {
  const active = new Set(defines);
  const out = [];
  const stack = [];
  for (const line of source.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.startsWith("//>>ifdef")) {
      const flag = trimmed.split(/\s+/)[1];
      stack.push({ emitting: active.has(flag) });
      continue;
    }
    if (trimmed.startsWith("//>>else")) {
      const top = stack[stack.length - 1];
      top.emitting = !top.emitting;
      continue;
    }
    if (trimmed.startsWith("//>>endif")) {
      stack.pop();
      continue;
    }
    if (stack.every((frame) => frame.emitting)) {
      out.push(line);
    }
  }
  return out.join("\n");
}

// ═══════════════════════════════════════════════════════════════════════
// F. GROUND-METRE widths — census C-03, `-07` items 16 (metres) + 17 (mixed).
//
// `BufferPolylineCollection.widthUnits === "meters"` makes
// `VectorPipeline.packPolylineCollectionData` NEGATE the width it bakes, and
// `VectorCommon.glsl` reads that sign to measure the stroke on the GROUND
// instead of on the screen:
//
//     mat2 metersFromUv = mat2(u_vectorMetersPerUv.x, 0.0, 0.0, u_vectorMetersPerUv.y);
//     float pixelsPerMeter = 1.0 / max(length(metersFromUv * dFdx(vectorUv)),
//                                      length(metersFromUv * dFdy(vectorUv)));
//     edgeDistance = (length(metersFromUv * offsetToLine) - halfWidth) * pixelsPerMeter;
//
// The sign was ALREADY in the packed word before this lane — the packer
// carries widths by value and `GlobeTerrain.wgsl` said so in a comment — but
// only the pixel arm existed, so `abs()` swallowed the sign and an 8 m road
// drew 8 px wide at every altitude.
//
// WebGL forks the shader three ways on `VECTOR_WIDTH_IN_METERS` /
// `VECTOR_WIDTH_MIXED_UNITS` (`GlobeSurfaceShaderSet.js`, derived from
// `vectorData.hasMeterWidths` / `hasPixelWidths`). WebGPU runs the MIXED arm
// unconditionally, per primitive, on the sign — which is a SUPERSET of all
// three GLSL arms and forks no pipeline variant, the same trade
// `vectorCoverageRadius` already makes. F6 is what makes "superset" a measured
// claim rather than an assertion: the mixed fixture is compared against each
// of the GLSL's three compile-time arms in turn.
// ═══════════════════════════════════════════════════════════════════════

const VECTOR_METERS_PER_UV_OFFSET = globeTypesConstant(
  "VECTOR_METERS_PER_UV_OFFSET",
);
const OCEAN_TIDE_HEIGHT_OFFSET = globeTypesConstant("OCEAN_TIDE_HEIGHT_OFFSET");

// ── The tile-uniform layout, DERIVED from the WGSL struct ──────────────
//
// The packer writes floats at hard-coded indices; the shader reads named
// struct members. Nothing but this derivation connects the two, and WGSL's
// uniform address space is where they can silently disagree: `vec2<f32>` has
// an 8-byte alignment, so `vectorMetersPerUv` lands at float 494 and NOT at
// 493, where `oceanTideHeight` sits — the offset a reader counting floats
// would naturally pick. Restating 494 here would prove nothing; computing it from
// the struct text proves the pair.
//
// Layout rules (WGSL §"Structure Member Layout", uniform address space):
// scalars (4,4); vec2 (8,8); vec3 (16,12); vec4 (16,16); matCxR align/size
// from its column vector; a uniform array's element stride and a uniform
// struct's alignment both round up to 16.

function wgslStructBody(source, name) {
  const opener = `\nstruct ${name} {\n`;
  const start = source.indexOf(opener);
  if (start < 0) {
    return null;
  }
  const bodyStart = start + opener.length;
  const end = source.indexOf("\n};", bodyStart);
  return end < 0 ? null : source.slice(bodyStart, end);
}

function wgslStructMembers(body) {
  const out = [];
  for (const raw of body.split("\n")) {
    const line = raw.replace(/\/\/.*$/u, "").trim();
    const match = line.match(/^([A-Za-z_]\w*)\s*:\s*(.+?),$/u);
    if (match) {
      out.push({ name: match[1], type: match[2].trim() });
    }
  }
  return out;
}

const roundUpTo = (multiple, value) => Math.ceil(value / multiple) * multiple;

function wgslTypeLayout(type, source) {
  if (type === "f32" || type === "i32" || type === "u32") {
    return { align: 4, size: 4 };
  }
  let match = type.match(/^vec([234])<[fiu]32>$/u);
  if (match) {
    const components = Number(match[1]);
    if (components === 2) {
      return { align: 8, size: 8 };
    }
    if (components === 3) {
      return { align: 16, size: 12 };
    }
    return { align: 16, size: 16 };
  }
  match = type.match(/^mat([234])x([234])<f32>$/u);
  if (match) {
    const columns = Number(match[1]);
    const column = wgslTypeLayout(`vec${match[2]}<f32>`, source);
    return {
      align: column.align,
      size: columns * roundUpTo(column.align, column.size),
    };
  }
  match = type.match(/^array<\s*(.+?)\s*,\s*(\d+)\s*>$/u);
  if (match) {
    const element = wgslTypeLayout(match[1], source);
    const stride = roundUpTo(16, roundUpTo(element.align, element.size));
    return {
      align: roundUpTo(16, element.align),
      size: Number(match[2]) * stride,
    };
  }
  const body = wgslStructBody(source, type);
  assert.ok(body, `GlobeTerrain.wgsl declares no type ${type}`);
  const nested = wgslStructLayout(body, source);
  return { align: nested.align, size: nested.size };
}

function wgslStructLayout(body, source) {
  let offset = 0;
  let align = 0;
  const offsets = {};
  for (const member of wgslStructMembers(body)) {
    const layout = wgslTypeLayout(member.type, source);
    offset = roundUpTo(layout.align, offset);
    offsets[member.name] = offset;
    offset += layout.size;
    align = Math.max(align, layout.align);
  }
  align = roundUpTo(16, align);
  return { offsets, align, size: roundUpTo(align, offset) };
}

// The struct walker is line-oriented, and this repo checks out with
// `core.autocrlf=true`, so normalize once here rather than teaching every
// anchor about `\r`.
const wgslLines = wgsl.replace(/\r\n/gu, "\n");

const TILE_UNIFORM_BODY = wgslStructBody(wgslLines, "TileUniforms");
assert.ok(TILE_UNIFORM_BODY, "GlobeTerrain.wgsl declares no TileUniforms");
const TILE_UNIFORM_LAYOUT = wgslStructLayout(TILE_UNIFORM_BODY, wgslLines);
const tileFloatOffset = (member) => {
  const byteOffset = TILE_UNIFORM_LAYOUT.offsets[member];
  assert.ok(
    byteOffset !== undefined,
    `TileUniforms declares no member ${member}`,
  );
  return byteOffset / 4;
};

// ── Switches DERIVED from the two shaders, driving the models below ────
//
// Same discipline as `WGSL_READS_COVERAGE_UNIFORM` above: each switch is read
// out of the real source and then feeds a MODEL whose output is compared
// across backends, so an arm that is present-but-inert fails as behaviour.
// Each is anchored on the ASSIGNMENT rather than on a token, because both
// shaders quote the other's expressions in their comments.

const WGSL_METERS_ARM_PATTERN =
  /if \(lineWidth < 0\.0 && metersUsable\) \{\s*\n\s*edgeDistance =\s*\n?\s*\(length\(metersPerUv \* offsetUv\) - halfWidth\) \* pixelsPerMeter;/u;
const WGSL_HAS_METERS_ARM = WGSL_METERS_ARM_PATTERN.test(wgsl);
const WGSL_READS_METERS_UNIFORM =
  /let metersPerUv = tile\.vectorMetersPerUv;/u.test(wgsl);
const WGSL_METERS_METRIC =
  /let metersPerPixel = max\(metersDx, metersDy\);/u.test(wgsl) &&
  /let metersDx = length\(metersPerUv \* uvDx\);/u.test(wgsl) &&
  /let metersDy = length\(metersPerUv \* uvDy\);/u.test(wgsl) &&
  /let pixelsPerMeter = 1\.0 \/ metersPerPixel;/u.test(wgsl);
const WGSL_GUARDS_ZERO_METRIC =
  /let metersUsable = metersPerPixel > 0\.0;/u.test(wgsl);

const GLSL_HAS_METERS_ARM =
  /float edgeDistance = \(length\(metersFromUv \* offsetToLine\) - halfWidth\) \* pixelsPerMeter;|#elif defined\(VECTOR_WIDTH_IN_METERS\)\s*\r?\n\s*float halfWidthMeters = halfWidth;/.test(
    glslCommon,
  );
const GLSL_HAS_MIXED_ARM =
  /float edgeDistance = width < 0\.0\s*\r?\n\s*\? \(length\(metersFromUv \* offsetToLine\) - halfWidth\) \* pixelsPerMeter\s*\r?\n\s*: length\(screenFromUv \* offsetToLine\) - halfWidth;|#if defined\(VECTOR_WIDTH_MIXED_UNITS\)[\s\S]{0,180}?float halfWidthMeters = width < 0\.0 \? halfWidth : halfWidth \* metersPerPixel;/.test(
    glslCommon,
  );
const GLSL_PIXELS_PER_METER =
  /float pixelsPerMeter = 1\.0 \/ max\(\s*\r?\n\s*length\(metersFromUv \* dFdx\(vectorUv\)\),\s*\r?\n\s*length\(metersFromUv \* dFdy\(vectorUv\)\)\);|float metersPerPixel = czm_metersPerPixel\(vec4\(positionEC, 1\.0\)\);/.test(
    glslCommon,
  );

// ── Shared metres arithmetic (identical in both languages, so one copy) ─
const scaleByMetersPerUv = (metersPerUv, v) => [
  metersPerUv[0] * v[0],
  metersPerUv[1] * v[1],
];
const length2 = (v) => Math.hypot(v[0], v[1]);

/**
 * `VectorCommon.glsl`'s `pixelsPerMeter`: the reciprocal of the coarser of the
 * two screen axes measured on the ground. Both shaders compute it identically;
 * `metersFromUv` is diagonal, so the mat2 product is a componentwise scale.
 */
function pixelsPerMeterOf(metersPerUv, uvDx, uvDy) {
  return (
    1.0 /
    Math.max(
      length2(scaleByMetersPerUv(metersPerUv, uvDx)),
      length2(scaleByMetersPerUv(metersPerUv, uvDy)),
    )
  );
}

/**
 * `VectorCommon.glsl`'s edge distance, in PIXELS. `arm` is the compile-time
 * selection the fork's `GlobeSurfaceShaderSet` makes from the bake:
 * `hasMeterWidths && hasPixelWidths` → "mixed", `hasMeterWidths` → "meters",
 * neither → "pixels".
 */
function glslEdgeDistance(signedWidth, offsetUv, frame, arm) {
  const halfWidth = Math.abs(signedWidth) * GLSL_HALF_WIDTH_FACTOR;
  const pixelDistance =
    length2(applyScreenFromUv(frame.screenFromUv, offsetUv)) - halfWidth;
  const usesMeters =
    (arm === "meters" && GLSL_HAS_METERS_ARM) ||
    (arm === "mixed" && GLSL_HAS_MIXED_ARM && signedWidth < 0.0);
  if (!usesMeters) {
    return pixelDistance;
  }
  return (
    (length2(scaleByMetersPerUv(frame.metersPerUv, offsetUv)) - halfWidth) *
    (GLSL_PIXELS_PER_METER
      ? pixelsPerMeterOf(frame.metersPerUv, frame.uvDx, frame.uvDy)
      : 1.0)
  );
}

/**
 * `GlobeTerrain.wgsl::vectorPolylineRender`'s edge distance, in PIXELS. One
 * runtime arm covering all three of the GLSL's compile-time ones.
 */
function wgslEdgeDistance(signedWidth, offsetUv, frame, mutate = {}) {
  const halfWidth = Math.abs(signedWidth) * WGSL_HALF_WIDTH_FACTOR;
  const pixelDistance =
    length2(applyScreenFromUv(frame.screenFromUv, offsetUv)) - halfWidth;
  const metersPerUv = mutate.metersPerUv ?? frame.metersPerUv;
  const metersPerPixel = Math.max(
    length2(scaleByMetersPerUv(metersPerUv, frame.uvDx)),
    length2(scaleByMetersPerUv(metersPerUv, frame.uvDy)),
  );
  const metersUsable = WGSL_GUARDS_ZERO_METRIC ? metersPerPixel > 0.0 : true;
  const armLive =
    WGSL_HAS_METERS_ARM &&
    WGSL_READS_METERS_UNIFORM &&
    WGSL_METERS_METRIC &&
    !mutate.dropMetersArm;
  if (!armLive || signedWidth >= 0.0 || !metersUsable) {
    return pixelDistance;
  }
  return (
    (length2(scaleByMetersPerUv(metersPerUv, offsetUv)) - halfWidth) *
    (1.0 / metersPerPixel)
  );
}

/**
 * The stroke's half-width ON SCREEN, in pixels: the perpendicular offset at
 * which the edge distance crosses zero, converted back to pixels through the
 * SAME `screenFromUv` the coverage ramp uses. This is the quantity the Edge
 * probe measures, and the quantity the acceptance is stated in.
 *
 * Found by bisection over the UV offset rather than solved analytically, so
 * the evaluators above stay the only description of the arithmetic.
 */
function strokeHalfWidthPixels(edgeDistanceFn, signedWidth, frame) {
  const along = (t) => [t, 0];
  let low = 0;
  let high = 1e-3;
  for (
    let i = 0;
    i < 200 && edgeDistanceFn(signedWidth, along(high), frame) < 0;
    i++
  ) {
    high *= 2;
  }
  for (let i = 0; i < 200; i++) {
    const mid = (low + high) * 0.5;
    if (edgeDistanceFn(signedWidth, along(mid), frame) < 0) {
      low = mid;
    } else {
      high = mid;
    }
  }
  return length2(
    applyScreenFromUv(frame.screenFromUv, along((low + high) * 0.5)),
  );
}

/**
 * `previousViewProjection`'s float offset inside `GlobeTerrain.wgsl`'s
 * `CameraUniforms` at Batch 1443. Pinned so a later member inserted AHEAD of it
 * fails F1 (see D4 there). Not the tail: `celestialMoonControl` has followed it
 * since Batch 1271.
 */
const PREVIOUS_VIEW_PROJECTION_FLOAT_OFFSET = 100;

/**
 * A mid-latitude level-16 geographic tile's ground size, from
 * `VectorProvider.computeMetersPerUv` — `(rect.width·R·cos(lat), rect.height·R)`
 * with `rect.width = rect.height = π/2^16` and `lat = 40°`. Deliberately
 * ANISOTROPIC (the x axis shortens with the cosine), which is the case
 * `metersFromUv`'s two separate components exist for; an isotropic fixture
 * would let a single-component metric pass.
 *
 * A level-6 tile — `buildBakedTile`'s 435 km, right for its padding fixture —
 * puts ~483 ground metres under every screen pixel, so an 8 m road there is
 * 0.017 px wide and the acceptance would be measuring rounding. The row's
 * user-visible subject is a ROAD, and roads are drawn at road LOD.
 */
const ACCEPTANCE_METERS_PER_UV = [234.14, 305.65];
// 8 m of road and 8 px of road: the census's own example, and two widths a
// probe can tell apart on screen.
const METRES_WIDTH = -8.0;
const PIXELS_WIDTH = 8.0;

/**
 * One camera altitude, as the shaders see it: the forward UV Jacobian scaled
 * by `octaves` doublings. Pulling the camera back doubles the UV each pixel
 * covers, which is exactly this scale — and it is the only thing that changes
 * between the two legs of the acceptance.
 */
function frameAtOctave(octaves, metersPerUv = ACCEPTANCE_METERS_PER_UV) {
  const scale = 2 ** octaves;
  const uvDx = [
    INTERIOR_JACOBIAN.uvDx[0] * scale,
    INTERIOR_JACOBIAN.uvDx[1] * scale,
  ];
  const uvDy = [
    INTERIOR_JACOBIAN.uvDy[0] * scale,
    INTERIOR_JACOBIAN.uvDy[1] * scale,
  ];
  return {
    uvDx,
    uvDy,
    metersPerUv,
    screenFromUv: glslScreenFromUv(uvDx, uvDy),
  };
}

test("F1 — the float offsets the packer writes ARE the WGSL struct's own offsets", () => {
  // Self-check first: a layout model that cannot reproduce the offsets the
  // struct already shipped with is not evidence about the new one.
  assert.equal(
    tileFloatOffset("layers"),
    0,
    "the derivation must reproduce the imagery run's offset",
  );
  assert.equal(
    tileFloatOffset("dayNightAlpha"),
    globeTypesConstant("DAY_NIGHT_ALPHA_OFFSET"),
    "the derivation must reproduce DAY_NIGHT_ALPHA_OFFSET",
  );
  assert.equal(
    tileFloatOffset("vectorCoverageRadius"),
    VECTOR_COVERAGE_RADIUS_OFFSET,
    "the derivation must reproduce the coverage radius' offset",
  );

  // The new pair.
  assert.equal(
    tileFloatOffset("vectorMetersPerUv"),
    VECTOR_METERS_PER_UV_OFFSET,
    "WebGPUGlobeSurfaceTypes.ts and GlobeTerrain.wgsl disagree about where " +
      "the metres-per-UV pair lives; the shader would read padding",
  );
  // 494 and not 493: a `vec2<f32>` is 8-byte aligned, so the float right
  // after the coverage radius is NOT where the member starts. Float 493 is
  // `oceanTideHeight`, which the tide packer writes; it is not padding.
  assert.equal(
    VECTOR_METERS_PER_UV_OFFSET,
    VECTOR_COVERAGE_RADIUS_OFFSET + 2,
    "the vec2's alignment must leave float 493 to oceanTideHeight",
  );
  assert.equal(
    tileFloatOffset("oceanTideHeight"),
    OCEAN_TIDE_HEIGHT_OFFSET,
    "WebGPUGlobeSurfaceTypes.ts and GlobeTerrain.wgsl disagree about where " +
      "oceanTideHeight lives; the shader would read the wrong float for the tide",
  );
  assert.equal(
    OCEAN_TIDE_HEIGHT_OFFSET,
    VECTOR_COVERAGE_RADIUS_OFFSET + 1,
    "oceanTideHeight is the float between the coverage radius and the vec2",
  );
  assert.equal(
    TILE_UNIFORM_LAYOUT.size / 4,
    TILE_UNIFORM_FLOATS,
    "TILE_UNIFORM_FLOATS must equal the struct the shader declares",
  );
  assert.ok(
    VECTOR_METERS_PER_UV_OFFSET + 2 <= TILE_UNIFORM_FLOATS,
    "both components must lie inside the buffer",
  );

  // Maintainer binding D4, checked in the form the code can actually satisfy.
  //
  // CLAUDE.md states the rule as "previousViewProjection at the TAIL of every
  // CameraUniforms struct". In THIS shader it is not the tail and has not been
  // since Batch 1271 (2026-08-29) appended `celestialMoonControl` after it —
  // measured, not assumed: the member sits at float 100 of a 244-float struct.
  // So the checkable content of D4 here is that the member is PRESENT and has
  // NOT MOVED: a lane that inserts a new member ahead of it silently shifts
  // every motion-vector read, which is the failure the rule exists to prevent.
  // Appending after it, as Batch 1271 did and as this lane does not do at all,
  // shifts nothing.
  const cameraBody = wgslStructBody(wgslLines, "CameraUniforms");
  assert.ok(cameraBody, "GlobeTerrain.wgsl declares no CameraUniforms");
  const cameraLayout = wgslStructLayout(cameraBody, wgslLines);
  assert.equal(
    cameraLayout.offsets.previousViewProjection / 4,
    PREVIOUS_VIEW_PROJECTION_FLOAT_OFFSET,
    "D4: previousViewProjection has MOVED inside CameraUniforms — every " +
      "motion-vector, TAA and CSM read of it now lands on another member",
  );
});

test("F2 — the packer takes both components from the tile's own baked vector data", () => {
  // Real function, real inputs. It is what stands between an unwritten uniform
  // and an infinite pixels-per-metre scale.
  assert.equal(vectorTileMetersPerUv(undefined), undefined);
  assert.equal(vectorTileMetersPerUv({}), undefined);
  assert.equal(
    vectorTileMetersPerUv({ metersPerUv: { x: 0, y: 435000 } }),
    undefined,
    "a zero axis must be rejected, not divided by",
  );
  assert.equal(
    vectorTileMetersPerUv({ metersPerUv: { x: -1, y: 435000 } }),
    undefined,
  );
  assert.equal(
    vectorTileMetersPerUv({ metersPerUv: { x: Number.NaN, y: 1 } }),
    undefined,
  );
  assert.deepEqual(vectorTileMetersPerUv({ metersPerUv: { x: 12, y: 34 } }), {
    x: 12,
    y: 34,
  });

  // …and a REAL bake supplies a usable pair, so the guard is not rejecting
  // every real tile.
  const baked = buildBakedTile();
  assert.deepEqual(vectorTileMetersPerUv(baked), {
    x: baked.metersPerUv.x,
    y: baked.metersPerUv.y,
  });

  const tileUbSource = fs.readFileSync(
    path.join(
      root,
      "packages/engine/Source/Renderer/WebGPU/WebGPUGlobeSurfaceTileUB.ts",
    ),
    "utf8",
  );
  assert.match(
    tileUbSource,
    /data\[VECTOR_METERS_PER_UV_OFFSET\] = metersPerUv\.x;/u,
    "the packer must write the x component at the declared offset",
  );
  assert.match(
    tileUbSource,
    /data\[VECTOR_METERS_PER_UV_OFFSET \+ 1\] = metersPerUv\.y;/u,
    "…and y at the next float",
  );
  assert.match(
    tileUbSource,
    /vectorTileMetersPerUv\(surfaceTile\.vectorData\)/u,
    "…from the tile's own vector data, the same object WebGL reads",
  );
  // The WebGL uniform map must still read the same field, or the two backends
  // are measuring different tiles.
  const tileRendering = fs.readFileSync(
    path.join(
      root,
      "packages/engine/Source/Scene/GlobeSurfaceTileProviderRendering.js",
    ),
    "utf8",
  );
  assert.match(
    tileRendering,
    /vectorData\.metersPerUv,\s*\n\s*uniformMapProperties\.vectorMetersPerUv,/u,
    "GlobeSurfaceTileProviderRendering must still feed u_vectorMetersPerUv " +
      "from VectorTileData.metersPerUv",
  );
});

test("F3 — one primitive stride, declared on both sides of the pair", () => {
  assert.equal(
    SHADER_PRIMITIVE_STRIDE,
    VECTOR_PRIMITIVE_STRIDE,
    "GlobeTerrain.wgsl and WebGPUVectorTileResources.ts must agree on the " +
      "words per primitive record",
  );
  assert.match(
    wgsl,
    /fn vectorPrimitiveRecord\(\s*primitivesBase: u32,\s*primitiveIndex: u32,?\s*\) -> VectorPrimitiveRecord/u,
    "every consumer of the primitives run must go through the shared helper",
  );
  assert.ok(
    !/primitivesBase \+ \w+ \* 2u/u.test(wgsl),
    "no reader may still index the primitives run with a literal stride",
  );
});

test("F4 — the metres arm agrees with the GLSL metres arm across four octaves", () => {
  assert.ok(
    GLSL_HAS_METERS_ARM,
    "VectorCommon.glsl no longer has a metres arm",
  );
  assert.ok(GLSL_PIXELS_PER_METER, "…or no longer computes pixelsPerMeter");
  for (let octave = 0; octave <= 4; octave++) {
    const frame = frameAtOctave(octave);
    for (const du of [1e-6, 1e-5, 1e-4, 1e-3, 5e-3, 2e-2]) {
      const offset = [du, 0];
      const expected = glslEdgeDistance(METRES_WIDTH, offset, frame, "meters");
      const actual = wgslEdgeDistance(METRES_WIDTH, offset, frame);
      assert.ok(
        Math.abs(expected - actual) <= 1e-9 * Math.max(1, Math.abs(expected)),
        `octave ${octave}, du ${du}: GLSL ${expected} vs WGSL ${actual}`,
      );
    }
  }
});

test("F5 — a metres stroke HALVES per octave and a pixels stroke does NOT, on both backends", () => {
  // The census C-03 acceptance, over its own bar of >= 3 octaves. Measured
  // here as the stroke's on-screen half-width in pixels.
  const legs = [];
  for (let octave = 0; octave <= 4; octave++) {
    const frame = frameAtOctave(octave);
    legs.push({
      octave,
      metresGlsl: strokeHalfWidthPixels(
        (w, o, f) => glslEdgeDistance(w, o, f, "meters"),
        METRES_WIDTH,
        frame,
      ),
      metresWgsl: strokeHalfWidthPixels(wgslEdgeDistance, METRES_WIDTH, frame),
      pixelsGlsl: strokeHalfWidthPixels(
        (w, o, f) => glslEdgeDistance(w, o, f, "pixels"),
        PIXELS_WIDTH,
        frame,
      ),
      pixelsWgsl: strokeHalfWidthPixels(wgslEdgeDistance, PIXELS_WIDTH, frame),
    });
  }

  assert.ok(
    legs[0].metresWgsl > 1.0,
    `the near metres stroke must be measurable, got ${legs[0].metresWgsl}`,
  );
  for (let i = 1; i < legs.length; i++) {
    const ratio = legs[i - 1].metresWgsl / legs[i].metresWgsl;
    assert.ok(
      Math.abs(ratio - 2.0) < 1e-3,
      `octave ${legs[i].octave}: a ground-metre stroke must halve, ratio ${ratio}`,
    );
    assert.ok(
      Math.abs(legs[i].pixelsWgsl - legs[0].pixelsWgsl) < 1e-6,
      `octave ${legs[i].octave}: a pixel stroke must not move, ` +
        `${legs[0].pixelsWgsl} → ${legs[i].pixelsWgsl}`,
    );
  }
  // Same law on WebGL, and the two backends agree leg for leg — the ratio
  // alone would be satisfied by a stroke that halved from the wrong start.
  for (const leg of legs) {
    assert.ok(
      Math.abs(leg.metresGlsl - leg.metresWgsl) <= 1e-6 * leg.metresGlsl,
      `octave ${leg.octave}: WebGL ${leg.metresGlsl} vs WebGPU ${leg.metresWgsl}`,
    );
    assert.ok(
      Math.abs(leg.pixelsGlsl - leg.pixelsWgsl) <= 1e-6 * leg.pixelsGlsl,
      `octave ${leg.octave} (pixels): WebGL ${leg.pixelsGlsl} vs WebGPU ${leg.pixelsWgsl}`,
    );
  }
  // The gap the row is filed against, stated as a number. Before this lane a
  // metres width took the PIXEL arm, so it drew at `legs[n].pixelsWgsl` at
  // every altitude. The ratio between the two families must therefore grow by
  // exactly one doubling per octave — four octaves, 16x — and that divergence
  // IS the bug's magnitude.
  const ratioAt = (i) => legs[i].pixelsWgsl / legs[i].metresWgsl;
  assert.ok(
    Math.abs(ratioAt(4) / ratioAt(0) - 16.0) < 1e-3,
    `the two families must diverge by one doubling per octave, got ` +
      `${ratioAt(0)} → ${ratioAt(4)}`,
  );
  assert.ok(
    ratioAt(4) > 4,
    "…and be plainly far apart by the top octave, not merely different",
  );
});

test("F6 — one tile carrying BOTH unit kinds draws both correctly in one frame", () => {
  // `-07` item 17. WebGPU has no mixed-units define: the runtime sign test is
  // the mixed arm, and this is the check that it is a superset rather than a
  // different behaviour.
  assert.ok(GLSL_HAS_MIXED_ARM, "VectorCommon.glsl no longer has a mixed arm");
  for (let octave = 0; octave <= 3; octave++) {
    const frame = frameAtOctave(octave);
    for (const du of [1e-5, 1e-4, 1e-3, 1e-2]) {
      const offset = [du, 0];
      for (const width of [METRES_WIDTH, PIXELS_WIDTH, -21.0, 4.5]) {
        const expected = glslEdgeDistance(width, offset, frame, "mixed");
        const actual = wgslEdgeDistance(width, offset, frame);
        assert.ok(
          Math.abs(expected - actual) <= 1e-9 * Math.max(1, Math.abs(expected)),
          `mixed octave ${octave}, width ${width}, du ${du}: ` +
            `GLSL ${expected} vs WGSL ${actual}`,
        );
      }
    }
  }
  // And the pixels-only arm is unchanged, which is what "byte-identical for a
  // tile with no metres width" means operationally.
  for (const du of [1e-5, 1e-3, 1e-2]) {
    const frame = frameAtOctave(2);
    assert.equal(
      wgslEdgeDistance(PIXELS_WIDTH, [du, 0], frame),
      glslEdgeDistance(PIXELS_WIDTH, [du, 0], frame, "pixels"),
    );
  }
});

test("F7 — an unwritten metres-per-UV uniform degrades to the pixel arm, not to a flood", () => {
  // The one deliberate divergence from the GLSL, which compiles its metres arm
  // out unless the tile baked a metres width. Here the arm is always present,
  // so an all-zero uniform would make pixelsPerMeter infinite and paint every
  // fragment with the first segment's colour. Unreachable in a shipping
  // configuration (a negative width implies a bake, which implies the uniform)
  // — assert the survivable failure anyway.
  assert.ok(
    WGSL_GUARDS_ZERO_METRIC,
    "GlobeTerrain.wgsl must gate the metres arm on a usable metric",
  );
  const frame = frameAtOctave(0);
  const flooded = wgslEdgeDistance(METRES_WIDTH, [1e-2, 0], frame, {
    metersPerUv: [0, 0],
  });
  assert.ok(
    Number.isFinite(flooded),
    `a zero metric must not produce ${flooded}`,
  );
  assert.equal(
    flooded,
    glslEdgeDistance(Math.abs(METRES_WIDTH), [1e-2, 0], frame, "pixels"),
    "…it must fall back to the pixel arm's answer for the same magnitude",
  );
});

test("M8 — dropping the metres arm restores the reported bug and is DETECTED", () => {
  const frame0 = frameAtOctave(0);
  const frame3 = frameAtOctave(3);
  const near = strokeHalfWidthPixels(
    (w, o, f) => wgslEdgeDistance(w, o, f, { dropMetersArm: true }),
    METRES_WIDTH,
    frame0,
  );
  const far = strokeHalfWidthPixels(
    (w, o, f) => wgslEdgeDistance(w, o, f, { dropMetersArm: true }),
    METRES_WIDTH,
    frame3,
  );
  assert.ok(
    Math.abs(near - far) < 1e-6,
    "without the arm the stroke stops tracking altitude — the reported bug",
  );
  const expected = strokeHalfWidthPixels(
    (w, o, f) => glslEdgeDistance(w, o, f, "meters"),
    METRES_WIDTH,
    frame3,
  );
  assert.ok(
    Math.abs(expected - far) > 1e-3 * expected,
    "…and it must not compare equal to WebGL",
  );
});

test("M9 — making the metres arm INERT (`if (false && …)`) is DETECTED", () => {
  // Absence is the easy mutation; this is the one that survives a grep for the
  // arm's text. The switch the model is derived from is anchored on the whole
  // `if (…) { edgeDistance = … }` shape, so an inert guard misses it and the
  // model falls back to pixels — which M8 has just shown fails F4/F5.
  const inert = wgsl.replace(
    "if (lineWidth < 0.0 && metersUsable) {",
    "if (false && lineWidth < 0.0 && metersUsable) {",
  );
  assert.notEqual(inert, wgsl, "the inertness mutant must apply");
  assert.ok(
    !WGSL_METERS_ARM_PATTERN.test(inert),
    "an inert arm must not satisfy the switch — otherwise this section " +
      "certifies text shape rather than behaviour",
  );
  // The same mutation applied to the model reproduces M8's failure exactly.
  const frame = frameAtOctave(2);
  assert.equal(
    wgslEdgeDistance(METRES_WIDTH, [1e-3, 0], frame, { dropMetersArm: true }),
    glslEdgeDistance(Math.abs(METRES_WIDTH), [1e-3, 0], frame, "pixels"),
  );
  assert.notEqual(
    wgslEdgeDistance(METRES_WIDTH, [1e-3, 0], frame),
    wgslEdgeDistance(METRES_WIDTH, [1e-3, 0], frame, { dropMetersArm: true }),
  );
});

test("M10 — inverting the sign test is DETECTED", () => {
  // The sign is the whole convention: read it backwards and a pixels width
  // takes the metres arm. A model driven by a switch that only asked "is there
  // an arm?" would miss this, which is why the pattern captures the test.
  const inverted = wgsl.replace(
    "if (lineWidth < 0.0 && metersUsable) {",
    "if (lineWidth > 0.0 && metersUsable) {",
  );
  assert.notEqual(inverted, wgsl, "the sign mutant must apply");
  assert.ok(
    !WGSL_METERS_ARM_PATTERN.test(inverted),
    "an inverted sign test must not satisfy the arm switch",
  );
});
