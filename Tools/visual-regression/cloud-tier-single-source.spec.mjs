// cloud-tier-single-source.spec.mjs — the cloud tier table is the ONLY
// producer of every preset-derived cloud uniform.
// @purpose Executes the real preset→uniform seam, derives float indices from the packer and WGSL struct, and retains the deleted resolver's oracle except the named aerial-promotion and realized-history jitter changes.
// @status ACTIVE
//
// WHY THIS EXISTS
// ---------------
// Editing the cloud tier table moved no pixel.
//
// Two modules each resolved the cloud quality dial. `WebGPUCloudTierPresets.ts`
// held `CLOUD_TIER_PRESETS`, described itself as "the single source of truth",
// and supplied the structural dials (noise source, half-res, temporal, jitter,
// octaves). The renderer held a private `resolveCloudQuality()` carrying its
// OWN `(24,3)/(48,4)/(96,8)` step literals and its OWN copy of the `"auto"`
// altitude bands — and it was THAT copy whose output reached the packed uniform
// the shader reads as `maxSteps`. Three more preset fields (`powderStrength`,
// `isotropicFloor`, `ambientFloor`) had no uniform slot at all. So a maintainer
// could raise tier 3 to 128 primary steps, re-read both docstrings confirming
// the table was authoritative, rebuild, and see a byte-identical frame.
//
// That is the defect class this file exists to make impossible: a table whose
// edits are inert, with documentation asserting the opposite. Nothing here
// reads a comment — the float indices are DERIVED from the packer and
// cross-derived from the WGSL struct, and the propagation assertions EXECUTE
// the engine's real resolver rather than grepping for its shape.
//
// WHAT IS ASSERTED
// ----------------
//  1. PROPAGATION. Mutating a row of `CLOUD_TIER_PRESETS` changes the value
//     that reaches the float the shader reads, for six fields on every tier.
//     The mutation is applied to the real exported table, driven through the
//     real `buildCloudQualityInputs` → `resolveCloudPreset` →
//     `buildCloudQualityBlock` chain, and restored in a `finally`.
//  2. INDEX. Each value's flat float index is derived by WALKING the packer
//     (`data[offset++]`, `offset += <named constant>`, and the two guarded
//     branch arms that must advance equally), then cross-checked against the
//     WGSL `CloudUniforms` struct under the uniform address-space layout rules.
//     The walk's final offset must equal the renderer's own
//     `CLOUD_UNIFORM_FLOATS`, so an appended row cannot desynchronise the
//     allocation from the writes. The two-sided derivation technique is
//     `celestial-uniform-offsets.spec.mjs`'s; this file reuses it and extends
//     it with the sequential-offset walk that packer needs.
//  3. BYTE-IDENTITY. The deleted `resolveCloudQuality`, the deleted
//     `lightSampleScale` expression and the deleted `qualityFlags` assembly are
//     transcribed below as a reference implementation out of
//     `git show 9f3723b0b32be87348553c3535893acdec37aeb3:…` (the file's own last
//     commit there is b7d7d1f5e9f2e5aa1308eb3bedbd07bbb6659210). A wide input
//     sweep asserts the live path reproduces them exactly except the deliberate
//     differences in item 6, with `Object.is` so `NaN` and `-0` compare honestly.
//  4. ONE SPELLING of the `"auto"` altitude bands survives under
//     `packages/engine/Source/Renderer/WebGPU/`, asserted both as a census and
//     as the behavioural coupling between the tier bands and the aerial
//     default's band edge.
//  5. THE AERIAL DEFAULT (`C13-N20`'s promotion clause): an explicit
//     `cloudAerialMode` wins in both directions, only an unset dial consults
//     the predicate, and the predicate's threshold is `disableAltitudeMeters`
//     inclusive — pinned with a NON-default band edge so it is the threshold
//     that is asserted and not the number 100000. "Unset" is two spellings: a
//     config that declares no dial, and the public `"auto"` default.
//  6. DELIBERATE NON-IDENTITIES. With `cloudAerialMode` unset and the predicate
//     firing, float
//     108 and bit 8 of float 74 now turn on where HEAD left them clear. The
//     exception set is derived from the live predicate rather than restated, so
//     the assertion holds whichever form that predicate takes — and it must be
//     non-empty, so it cannot pass vacuously. Lower tiers also clear jitter when
//     half-resolution rendering or temporal accumulation is inactive; cinematic
//     keeps its requested spatial jitter. cloud-temporal-jitter.spec.mjs executes
//     that allocation policy and its inertness mutants independently.
//  7. INERTNESS MUTANTS. Seven, each making a fix unreachable in a COPY of the
//     engine module under `os.tmpdir()`, then asserting the property the real
//     module satisfies goes red on the copy.
//  8. THE PROMOTION IS REACHABLE (`R-2026-09-16-4`). Item 5 proves the clause
//     fires for an unset dial; this proves a dial can BE unset through the
//     public API. The real `CloudVolumetrics` object is driven into the
//     renderer's own expression above and below the band edge, and the OUTPUT
//     asserted is uniform float 108. Before this, `CloudVolumetrics` defaulted
//     the dial to a string and `CloudCollection` — the only producer of a cloud
//     config in the tree — spread it verbatim, so item 5's property was true of
//     code no caller could reach.
//
// Run: node --test Tools/visual-regression/cloud-tier-single-source.spec.mjs

import { defined } from "@cesium/core";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { enableEngineTsResolution } from "./lib/engine-ts-resolver.mjs";

enableEngineTsResolution();

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..");

// This checkout is CRLF; the REPO-TOOLING-SOURCE-ANCHOR-FRAGILITY class has
// cost this fleet several cycles, so every text read is normalised.
const read = (relativePath) =>
  fs.readFileSync(path.join(root, relativePath), "utf8").replace(/\r\n/g, "\n");

const PRESETS_TS =
  "packages/engine/Source/Renderer/WebGPU/WebGPUCloudTierPresets.ts";
const RENDERER_TS =
  "packages/engine/Source/Renderer/WebGPU/WebGPUProceduralCloudRenderer.ts";
const DENSITY_TS =
  "packages/engine/Source/Renderer/WebGPU/WebGPUCloudDensityDomain.ts";
// The append-only tail rows name their float counts in their own modules.
const LAYOUT_TS =
  "packages/engine/Source/Renderer/WebGPU/WebGPUCloudUniformLayout.ts";
const AIR_LIGHT_TS =
  "packages/engine/Source/Renderer/WebGPU/WebGPUCloudAirLight.ts";
const CLOUDS_WGSL =
  "packages/engine/Source/Shaders/WebGPU/Environment/ProceduralClouds.wgsl";
const WEBGPU_DIR = "packages/engine/Source/Renderer/WebGPU";

const presetsSource = read(PRESETS_TS);
import { readCloudRendererFamilySourceSync } from "./lib/cloud-renderer-family-source.mjs";

const rendererSource = readCloudRendererFamilySourceSync();
void RENDERER_TS;
const wgslSource = read(CLOUDS_WGSL);

// The preset module has no relative imports, which is why Node 22's native
// type stripping can load the `.ts` directly: Node will not resolve a `./x.js`
// specifier to `x.ts`, so a module with any would fail here. Asserted rather
// than assumed, because adding one would silently break every execution below.
assert.equal(
  /^\s*import\s/m.test(presetsSource),
  false,
  "WebGPUCloudTierPresets.ts must stay import-free so the seam is executable from Node",
);

const live = await import(pathToFileURL(path.join(root, PRESETS_TS)).href);

// ── Comment stripping, shared by the walker and the expression extractors ───

/**
 * Remove `//` and block comments, keeping the line count identical so line
 * numbers stay usable. String and template bodies are blanked by default, so a
 * brace or a `//` inside one cannot be mistaken for code; pass `keepStrings`
 * when the text is going to be EXECUTED, where the literals are the meaning.
 *
 * @param {string} text Source text.
 * @param {{keepStrings?: boolean}} [options] Literal handling.
 * @returns {string}
 */
function stripComments(text, { keepStrings = false } = {}) {
  let out = "";
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    const d = text[i + 1];
    if (c === "/" && d === "/") {
      while (i < n && text[i] !== "\n") {
        i++;
      }
      continue;
    }
    if (c === "/" && d === "*") {
      i += 2;
      while (i < n && !(text[i] === "*" && text[i + 1] === "/")) {
        if (text[i] === "\n") {
          out += "\n";
        }
        i++;
      }
      i += 2;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      const quote = c;
      out += c;
      i++;
      while (i < n) {
        if (text[i] === "\\") {
          out += keepStrings ? text.slice(i, i + 2) : "  ";
          i += 2;
          continue;
        }
        if (text[i] === quote) {
          out += quote;
          i++;
          break;
        }
        if (keepStrings) {
          out += text[i];
        } else {
          out += text[i] === "\n" ? "\n" : " ";
        }
        i++;
      }
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

// Stripped once: the renderer is a quarter of a megabyte and the sweeps below
// consult it tens of thousands of times.
//
// This copy KEEPS its string literals, because the text below gets EXECUTED and
// `cloudAerialMode === "physical"` means nothing once the literal is blanked.
// The packer walk takes the other treatment — its own blanked strip, inside
// `walkPacker` — because the renderer's `console.error` template literals carry
// `${…}` braces a brace-counting block model would otherwise read as blocks.
const rendererCode = stripComments(rendererSource, { keepStrings: true });

// ── Named integer constants, resolved from source rather than restated ──────

/** @type {Record<string, string>} */
const constantExpressions = {};
for (const raw of [
  rendererSource,
  read(DENSITY_TS),
  read(LAYOUT_TS),
  read(AIR_LIGHT_TS),
]) {
  const text = stripComments(raw);
  for (const m of text.matchAll(
    /(?:export\s+)?const\s+([A-Z][A-Z0-9_]*)\s*=\s*([^;]+);/g,
  )) {
    constantExpressions[m[1]] = m[2].trim();
  }
}

/**
 * Evaluate a named constant whose definition is a sum of integer literals and
 * other named constants. Anything else throws, so a constant that grows a real
 * expression fails loudly instead of being silently mis-resolved.
 *
 * @param {string} name Constant identifier.
 * @param {Set<string>} [seen] Cycle guard.
 * @returns {number}
 */
function evalConstant(name, seen = new Set()) {
  assert.equal(seen.has(name), false, `cyclic constant ${name}`);
  seen.add(name);
  const expr = constantExpressions[name];
  assert.ok(expr !== undefined, `constant ${name} not found in the engine`);
  let total = 0;
  for (const part of expr.split("+").map((p) => p.trim())) {
    if (/^\d+$/.test(part)) {
      total += Number(part);
    } else {
      assert.match(part, /^[A-Z][A-Z0-9_]*$/, `unmodelled term "${part}"`);
      total += evalConstant(part, seen);
    }
  }
  return total;
}

// ── The packer walk ─────────────────────────────────────────────────────────
//
// The cloud packer does NOT write literal indices the way the celestial
// packers do; it runs a single `offset` cursor from 0 through
// `CLOUD_UNIFORM_FLOATS`. So the flat index of a value is derived by walking
// the statements in order:
//
//   • `data[offset++] = <expr>;`            advances 1
//   • `for (let i = 0; i < N; i++) data[offset++] = …`  advances N, as does
//     the same loop with a braced body on the following lines
//   • `offset += <named constant>;`         advances that constant
//   • `if (…) { … } else { … }`             advances ONCE — both arms are
//     required to advance equally, which is the whole point of the `else`
//     arms (`offset += 16` opposite a 16-iteration matrix copy, and the
//     all-zero encoded-camera fallback opposite the encoded split). A naive
//     line count that adds both arms runs 32 floats long per matrix and
//     silently shifts every later index.

/**
 * Walk the packer and return every `data[offset++]` write with its derived
 * flat float index, plus the final offset.
 *
 * @param {string} source Renderer source text.
 * @returns {{writes: {index:number,line:number,slot:number|null,text:string}[], finalOffset:number}}
 */
/** Each tail writer the packer calls, and the constant naming the floats it writes. */
const TAIL_WRITERS = {
  writeCloudMaterialFlowUniforms: "CLOUD_MATERIAL_FLOW_FLOATS",
  writeCloudAirLightUniforms: "CLOUD_AIR_LIGHT_FLOATS",
};

function walkPacker(source) {
  const rawLines = source.split("\n");
  const codeLines = stripComments(source).split("\n");
  assert.equal(
    rawLines.length,
    codeLines.length,
    "comment strip changed lines",
  );

  const startIdx = codeLines.findIndex((l) => l.trim() === "let offset = 0;");
  assert.ok(startIdx >= 0, "the packer's `let offset = 0;` anchor moved");
  const endIdx = codeLines.findIndex(
    (l, i) =>
      i > startIdx &&
      (l.includes("device.queue.writeBuffer(cache.uniformBuffer") ||
        l.includes("stageFrameBufferWrite(device, cache.uniformBuffer")),
  );
  assert.ok(endIdx > startIdx, "the packer's writeBuffer anchor moved");

  let offset = 0;
  let depth = 0;
  /** @type {Map<number, number>} */
  const blockEntryOffset = new Map();
  /** @type {Map<number, number>} */
  const pendingArmAdvance = new Map();
  /** @type {Map<number, number>} Repeat count of each braced `for (let i = 0; i < N; i++) {` block, by depth. */
  const blockRepeats = new Map();
  let elseContinuation = false;
  const writes = [];

  for (let i = startIdx; i <= endIdx; i++) {
    const code = codeLines[i];
    const trimmed = code.trim();
    const opens = (code.match(/\{/g) ?? []).length;
    const closes = (code.match(/\}/g) ?? []).length;
    const isElse = /^\}\s*else\b/.test(trimmed);
    const blockLoop =
      /^for\s*\(\s*let\s+\w+\s*=\s*0;\s*\w+\s*<\s*(\d+);[^)]*\)\s*\{$/.exec(
        trimmed,
      );

    if (isElse) {
      // Close of an arm: bank how far it advanced and rewind for the next one.
      const entry = blockEntryOffset.get(depth) ?? 0;
      pendingArmAdvance.set(depth, offset - entry);
      offset = entry;
      elseContinuation = opens === 0;
    }

    const writeCount = (code.match(/data\[offset\+\+\]/g) ?? []).length;
    if (writeCount > 0) {
      assert.equal(
        opens + closes,
        0,
        `line ${i + 1} mixes a brace with a packed write; the walk's block model cannot see it`,
      );
      const loop = /for\s*\(\s*let\s+\w+\s*=\s*0;\s*\w+\s*<\s*(\d+);/.exec(
        code,
      );
      let repeats = loop ? Number(loop[1]) : 1;
      for (const blockRepeat of blockRepeats.values()) {
        repeats *= blockRepeat;
      }
      // A multi-line statement carries its slot comment on the line that ends
      // it, so the statement's terminator is what is read for the cross-check.
      let end = i;
      while (end < endIdx && !codeLines[end].trimEnd().endsWith(";")) {
        end++;
      }
      const slotComment = /\/\/\s*(\d+)\b/.exec(rawLines[end]);
      for (let r = 0; r < repeats; r++) {
        for (let w = 0; w < writeCount; w++) {
          writes.push({
            index: offset,
            line: i + 1,
            slot: slotComment ? Number(slotComment[1]) : null,
            text: rawLines[i].trim(),
          });
          offset++;
        }
      }
    }

    const jump = /offset\s*\+=\s*([A-Za-z_]\w*|\d+)\s*;/.exec(code);
    if (jump) {
      offset += /^\d+$/.test(jump[1]) ? Number(jump[1]) : evalConstant(jump[1]);
    }
    // A tail row packed by its own module's writer, `offset = writeX(...)`,
    // advances by the float count that module declares for it.
    const writer = /offset\s*=\s*(write\w+)\(/.exec(code);
    if (writer) {
      const floats = TAIL_WRITERS[writer[1]];
      assert.ok(floats, `unmodelled tail writer ${writer[1]}`);
      offset += evalConstant(floats);
    }

    for (let k = 0; k < closes - (isElse ? 1 : 0); k++) {
      const closing = depth;
      depth--;
      blockRepeats.delete(closing);
      if (pendingArmAdvance.has(closing)) {
        const elseAdvance = offset - (blockEntryOffset.get(closing) ?? 0);
        assert.equal(
          elseAdvance,
          pendingArmAdvance.get(closing),
          `the guarded block closing at line ${i + 1} has arms that advance the packer by different amounts`,
        );
        pendingArmAdvance.delete(closing);
      }
    }
    for (let k = 0; k < opens - (isElse ? 1 : 0); k++) {
      depth++;
      if (!elseContinuation) {
        pendingArmAdvance.delete(depth);
      }
      blockEntryOffset.set(depth, offset);
      if (blockLoop) {
        blockRepeats.set(depth, Number(blockLoop[1]));
      }
      elseContinuation = false;
    }
    if (isElse && opens > 0) {
      blockEntryOffset.set(depth, offset);
    }
  }

  return { writes, finalOffset: offset };
}

const packerWalk = walkPacker(rendererSource);

/**
 * The derived flat float index of the write whose statement text contains a
 * given expression. The expression is the packer's real intent, not a comment
 * about it, and it must resolve to exactly one index.
 *
 * @param {string} expression Substring of the write statement.
 * @returns {number}
 */
function packedIndexOf(expression) {
  const hits = packerWalk.writes.filter((w) => w.text.includes(expression));
  assert.ok(hits.length > 0, `no packed write of "${expression}" — it moved`);
  const indices = new Set(hits.map((h) => h.index));
  assert.equal(
    indices.size,
    1,
    `"${expression}" is packed at more than one index: ${[...indices]}`,
  );
  return hits[0].index;
}

// ── WGSL uniform address-space layout (spec §14.4.4) ────────────────────────
//
// Lifted from `celestial-uniform-offsets.spec.mjs`, which introduced this
// two-sided derivation for the star cubemap and sprite buffers. Same rules,
// applied to `CloudUniforms`.

/** @type {Record<string, {align:number,size:number}>} */
const WGSL_TYPES = {
  f32: { align: 4, size: 4 },
  i32: { align: 4, size: 4 },
  u32: { align: 4, size: 4 },
  "vec2<f32>": { align: 8, size: 8 },
  // vec3 has size 12 but alignment 16 — the trap the explicit `_pad*` members
  // in this struct exist to make visible.
  "vec3<f32>": { align: 16, size: 12 },
  "vec4<f32>": { align: 16, size: 16 },
  "mat4x4<f32>": { align: 16, size: 64 },
};

const roundUp = (value, multiple) => Math.ceil(value / multiple) * multiple;

/**
 * Members of a named WGSL struct, in declaration order, comments stripped.
 *
 * @param {string} source WGSL text.
 * @param {string} name Struct name.
 * @returns {{name:string,type:string}[]}
 */
function parseStruct(source, name) {
  const start = source.indexOf(`struct ${name} {`);
  assert.ok(start >= 0, `struct ${name} not found`);
  const open = source.indexOf("{", start);
  const close = source.indexOf("\n};", open);
  assert.ok(close > open, `struct ${name} is not terminated`);
  const body = source
    .slice(open + 1, close)
    .split("\n")
    .map((line) => line.replace(/\/\/.*$/, "").trim())
    .filter((line) => line.length > 0)
    .join(" ");
  const members = [];
  for (const decl of body.split(",")) {
    const trimmed = decl.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const m = /^([A-Za-z_]\w*)\s*:\s*(.+)$/.exec(trimmed);
    assert.ok(m, `unparsed struct member in ${name}: "${trimmed}"`);
    members.push({ name: m[1], type: m[2].trim() });
  }
  return members;
}

/**
 * Byte offset of every member plus the struct's own size.
 *
 * @param {{name:string,type:string}[]} members Parsed members.
 * @returns {{offsets:Record<string,number>,size:number}}
 */
function layout(members) {
  /** @type {Record<string, number>} */
  const offsets = {};
  let cursor = 0;
  let structAlign = 1;
  for (const member of members) {
    const info = WGSL_TYPES[member.type];
    assert.ok(info, `unmodelled WGSL type "${member.type}"`);
    structAlign = Math.max(structAlign, info.align);
    cursor = roundUp(cursor, info.align);
    offsets[member.name] = cursor;
    cursor += info.size;
  }
  return { offsets, size: roundUp(cursor, structAlign) };
}

const cloudStruct = layout(parseStruct(wgslSource, "CloudUniforms"));

// ── Executing the renderer's own expressions ────────────────────────────────
//
// The packer cannot be imported (the renderer pulls in the whole scene graph
// through `./x.js` specifiers Node cannot resolve to `.ts`), so the two places
// where the renderer still decides something are executed as extracted source
// text over a supplied scope. That runs the renderer's REAL expression rather
// than a paraphrase of it: a mutant that changes the text changes the result.

/**
 * The right-hand side of a single `const <name> = …;` in the renderer.
 *
 * @param {string} name Identifier.
 * @param {string} [code] Comment-stripped renderer source; defaults to the real
 *   one. A mutant copy is passed here so the mutated expression is extracted
 *   exactly the way the live one is.
 * @returns {string}
 */
function assignmentRhs(name, code = rendererCode) {
  const key = `const ${name} =`;
  const at = code.indexOf(key);
  assert.ok(at >= 0, `\`const ${name} =\` moved or changed shape`);
  const semi = code.indexOf(";", at);
  assert.ok(semi > at, `\`const ${name}\` has no terminator`);
  return code.slice(at + key.length, semi).trim();
}

const aerialLutOnRhs = assignmentRhs("aerialLutOn");
const ambientLutOnRhs = assignmentRhs("ambientLutOn");

/**
 * The renderer's real `aerialLutOn` expression, compiled once. The predicate
 * is a parameter, which is what lets the tests below substitute it; both the
 * one- and two-argument call shapes are fed, so this pins the WIRING and not
 * the predicate's arity.
 */
// eslint-disable-next-line no-new-func -- the point is to execute the renderer's OWN expression text rather than a paraphrase of it, so a mutant that edits that text changes this result
const aerialLutOnFn = new Function(
  "globeForLut",
  "qualityInputs",
  "cloudPreset",
  "shouldDefaultPhysicalAerial",
  `return (${aerialLutOnRhs});`,
);

/**
 * Evaluate that expression against the live predicate.
 *
 * @param {string|undefined} cloudAerialMode The explicit dial, if any.
 * @param {object} inputs Resolver inputs.
 * @param {object} preset Resolved preset.
 * @returns {boolean}
 */
function evaluateAerialLutOn(cloudAerialMode, inputs, preset) {
  return aerialLutOnFn(
    { cloudAerialMode },
    inputs,
    preset,
    live.shouldDefaultPhysicalAerial,
  );
}

/**
 * The object literal the renderer passes to `buildCloudQualityBlock` as this
 * frame's runtime facts, extracted and compiled once so the per-frame wiring
 * is executed as written rather than paraphrased.
 *
 * @returns {(cache:object, halfResActive:boolean, temporalActive:boolean, config:object) => object}
 */
function compileRuntimeFacts() {
  const call = rendererCode.indexOf("buildCloudQualityBlock(cloudPreset, {");
  assert.ok(call >= 0, "the `buildCloudQualityBlock` call site moved");
  const open = rendererCode.indexOf("{", call);
  let depth = 0;
  let end = -1;
  for (let i = open; i < rendererCode.length; i++) {
    if (rendererCode[i] === "{") {
      depth++;
    } else if (rendererCode[i] === "}") {
      depth--;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  assert.ok(end > open, "the runtime-fact object literal is unbalanced");
  // eslint-disable-next-line no-new-func -- same contract: the renderer's real runtime-fact object literal, executed as written
  return new Function(
    "cache",
    "halfResActive",
    "temporalActive",
    "config",
    `return (${rendererCode.slice(open, end + 1)});`,
  );
}

const runtimeFactsFn = compileRuntimeFacts();

/**
 * The renderer's post-tail bit folds: the statements that read the already
 * packed flags float back out of `data` and OR extra bits into it.
 *
 * Anchored on that behaviour rather than on surrounding prose — the slice runs
 * from the first fold to the end of the statement carrying the LAST read-back
 * of that float — so editing a comment cannot move it.
 *
 * @param {number} flagIndex The flags float, derived from the packer walk.
 * @returns {{source: string, start: number}}
 */
function foldBlockSource(flagIndex) {
  const slot = `data[${flagIndex}]`;
  const start = rendererCode.indexOf(`if (aerialLutOn || ambientLutOn) {`);
  assert.ok(start >= 0, "the first LUT-coupling fold moved");
  // A fold WRITES the flags float back (`data[N] = ...`); a later plain read of
  // it (3460's geographic-flow eligibility test) is not a fold and must not
  // stretch the slice into unrelated code.
  const isWrite = (at) =>
    /^\s*=(?!=)/.test(
      rendererCode.slice(at + slot.length, at + slot.length + 4),
    );
  let last = rendererCode.indexOf(slot, start);
  assert.ok(last > start, `nothing folds into ${slot} after the pack`);
  for (
    let next = last;
    next >= 0;
    next = rendererCode.indexOf(slot, next + 1)
  ) {
    if (isWrite(next)) {
      last = next;
    }
  }
  const end = rendererCode.indexOf("}", last);
  assert.ok(end > last, "the last fold block is unterminated");
  const source = rendererCode.slice(start, end + 1);
  const opens = (source.match(/\{/g) ?? []).length;
  const closes = (source.match(/\}/g) ?? []).length;
  assert.equal(opens, closes, "the extracted fold slice is unbalanced");
  return { source, start };
}

const JS_KEYWORDS = new Set([
  "if",
  "else",
  "let",
  "const",
  "var",
  "return",
  "true",
  "false",
  "null",
  "undefined",
  "typeof",
  "new",
  "Math",
  "Number",
  "Object",
  "console",
]);

/**
 * Identifiers a block of extracted source READS from its enclosing scope —
 * property names and names it declares itself excluded.
 *
 * @param {string} body Extracted source.
 * @returns {Set<string>}
 */
function freeIdentifiers(body) {
  body = body.replace(/"[^"]*"/g, "");
  const declaredHere = new Set();
  for (const m of body.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g)) {
    declaredHere.add(m[1]);
  }
  const free = new Set();
  for (const m of body.matchAll(/(\.?)\b([A-Za-z_$][\w$]*)\b/g)) {
    const [, dot, name] = m;
    if (dot === "." || JS_KEYWORDS.has(name) || declaredHere.has(name)) {
      continue;
    }
    free.add(name);
  }
  return free;
}

// ── HEAD reference implementation ───────────────────────────────────────────
//
// Transcribed out of
//   git show 9f3723b0b32be87348553c3535893acdec37aeb3:packages/engine/Source/
//     Renderer/WebGPU/WebGPUProceduralCloudRenderer.ts
// (that file's own last commit there is b7d7d1f5e9f2e5aa1308eb3bedbd07bbb6659210).
// These three fragments are what `C13-N10` deleted. They are the yardstick the
// live path has to reproduce, not a restatement of it.

/**
 * The deleted private resolver, verbatim: its own step table and its own copy
 * of the `"auto"` altitude bands.
 *
 * @param {object} inputs Resolver inputs.
 * @returns {{maxSteps:number,lightSteps:number}}
 */
function headResolveCloudQuality(inputs) {
  // A hand-set step count overrides the preset.
  const raw = inputs.rawCloudQuality;
  if (typeof raw === "number" && raw !== 64) {
    // Light steps scale with sqrt(maxSteps / 64) so a custom value gets a
    // sensible light-march count without a second knob.
    const lightSteps = Math.max(2, Math.round(6 * Math.sqrt(raw / 64)));
    return { maxSteps: raw, lightSteps };
  }
  let preset = inputs.preset ?? "auto";
  if (preset !== "low" && preset !== "medium" && preset !== "high") {
    // Auto + unknown strings → altitude-driven resolution.
    if (inputs.cameraHeightMeters >= inputs.disableAltitudeMeters) {
      preset = "low";
    } else if (inputs.cameraHeightMeters <= inputs.enableAltitudeMeters) {
      preset = "high";
    } else {
      preset = "medium";
    }
  }
  if (preset === "low") {
    return { maxSteps: 24, lightSteps: 3 };
  }
  if (preset === "high") {
    return { maxSteps: 96, lightSteps: 8 };
  }
  return { maxSteps: 48, lightSteps: 4 };
}

/**
 * The deleted inline `lightSampleScale` derivation at float 78 — a second
 * spelling of what `CloudTierPreset.lightSampleScale` already stated.
 *
 * @param {object} preset Resolved preset.
 * @returns {number}
 */
function headLightSampleScale(preset) {
  return preset.noiseSource === live.CloudNoiseSource.LIVE || preset.tier >= 3
    ? 1.0
    : 0.5;
}

/**
 * The deleted inline `qualityFlags` assembly at float 74. HEAD spelled the
 * baked-resident test as `cache.noiseBaked && cache.noise !== null` at the
 * packing site; the live path passes exactly that as `bakedNoiseResident`.
 *
 * @param {object} preset Resolved preset.
 * @param {object} runtime Per-frame facts.
 * @returns {number}
 */
function headQualityFlags(preset, runtime) {
  const noiseBakedBit =
    preset.noiseSource === live.CloudNoiseSource.BAKED &&
    runtime.bakedNoiseResident
      ? live.CLOUD_QF_NOISE_BAKED
      : 0;
  const halfResBit = runtime.halfResActive ? live.CLOUD_QF_HALF_RES : 0;
  const temporalBit = runtime.temporalActive ? live.CLOUD_QF_TEMPORAL : 0;
  const jitterBit = preset.jitterEnabled ? live.CLOUD_QF_JITTER : 0;
  const lightConeBit = preset.lightConeSampling ? live.CLOUD_QF_LIGHT_CONE : 0;
  return (
    noiseBakedBit |
    halfResBit |
    temporalBit |
    jitterBit |
    lightConeBit |
    ((Math.min(7, preset.multiScatterOctaves) & 7) <<
      live.CLOUD_QF_OCTAVES_SHIFT)
  );
}

/**
 * The deleted erosion-floor derivation at float 79.
 *
 * @param {object} config Cloud config.
 * @param {object} preset Resolved preset.
 * @returns {number}
 */
function headErosionStrength(config, preset) {
  return config.cloudErosionStrength ?? (preset.tier <= 1 ? 0.1 : 0.18);
}

/**
 * The deleted aerial-mode derivation at float 108 and bit 8: an explicit
 * `"physical"` and nothing else.
 *
 * @param {string|undefined} cloudAerialMode The explicit dial, if any.
 * @returns {boolean}
 */
function headAerialLutOn(cloudAerialMode) {
  return cloudAerialMode === "physical";
}

// ── The input sweep ─────────────────────────────────────────────────────────

const PRESET_DIALS = [
  undefined,
  "auto",
  "low",
  "medium",
  "high",
  // Unknown strings must fall through to the altitude bands, exactly as the
  // deleted resolver's `!== low && !== medium && !== high` test did — including
  // the case-variant spellings a caller is most likely to get wrong.
  "ultra",
  "",
  "AUTO",
  "Low",
];

const BANDS = [
  // No `atmosphericConditions` at all, so the module's own defaults apply.
  { label: "defaults", clouds: undefined, enable: 50_000, disable: 100_000 },
  {
    label: "custom",
    clouds: {
      volumetricEnableAltitude: 10_000,
      volumetricDisableAltitude: 20_000,
    },
    enable: 10_000,
    disable: 20_000,
  },
  // Inverted: the disable edge BELOW the enable edge. The deleted resolver
  // tested disable first, so the inversion resolves to low everywhere above
  // 50 km; a reordering of the two comparisons would break this row.
  {
    label: "inverted",
    clouds: {
      volumetricEnableAltitude: 200_000,
      volumetricDisableAltitude: 50_000,
    },
    enable: 200_000,
    disable: 50_000,
  },
];

const HEIGHTS = [
  -1000,
  0,
  9_999.9,
  10_000,
  19_999.9,
  20_000,
  49_999.9,
  50_000,
  50_000.1,
  75_000,
  99_999.9,
  100_000,
  100_000.1,
  150_000,
  1e9,
  NaN,
];

const RAW_QUALITIES = [undefined, 64, 0, -0, 1, 32, 128, 1000, NaN];

const RUNTIME_FACTS = [
  { bakedNoiseResident: false, halfResActive: false, temporalActive: false },
  { bakedNoiseResident: true, halfResActive: false, temporalActive: false },
  { bakedNoiseResident: true, halfResActive: true, temporalActive: false },
  { bakedNoiseResident: true, halfResActive: true, temporalActive: true },
];

// `"auto"` sits with `undefined` rather than with the explicit values: it is
// the PUBLIC spelling of unset (`CloudVolumetrics`'s shipped default,
// R-2026-09-16-4), and the renderer reads the two as one state. Section 7
// pins that; the deviation sweep below admits both.
const AERIAL_MODES = [
  undefined,
  "auto",
  "physical",
  "heuristic",
  "",
  "PHYSICAL",
];

/**
 * Every (dial, band, height, rawQuality) point, as the duck-typed config the
 * renderer hands the resolver plus the resolved inputs and preset.
 *
 * @returns {{label:string,config:object,inputs:object,preset:object}[]}
 */
function sweepPoints() {
  const points = [];
  for (const dial of PRESET_DIALS) {
    for (const band of BANDS) {
      for (const height of HEIGHTS) {
        for (const raw of RAW_QUALITIES) {
          const config = {
            cloudVolumetricQuality: dial,
            cloudQuality: raw,
            atmosphericConditions: band.clouds
              ? { clouds: band.clouds }
              : undefined,
          };
          const inputs = live.buildCloudQualityInputs(config, height);
          points.push({
            label: `dial=${String(dial)} band=${band.label} h=${height} raw=${String(raw)}`,
            config,
            inputs,
            preset: live.resolveCloudPreset(inputs),
          });
        }
      }
    }
  }
  return points;
}

const SWEEP = sweepPoints();

// ── 1. The walk, and the allocation it must agree with ──────────────────────

test("the packer walk reproduces the renderer's own CLOUD_UNIFORM_FLOATS", () => {
  const declared = evalConstant("CLOUD_UNIFORM_FLOATS");
  assert.equal(
    packerWalk.finalOffset,
    declared,
    "the packer's writes and the buffer allocation have desynchronised: a row was appended to one and not the other",
  );
  // The count is not restated here — it is derived from the constant's own
  // definition — but it must remain a whole number of 16-byte rows, or the
  // uniform buffer is not bindable.
  assert.equal(declared % 4, 0, "the uniform block must stay 16-byte aligned");
});

test("every derived index agrees with the packer's own slot comments", () => {
  // The walk's self-check. The comments are NOT the source of truth for
  // anything below; if the derivation disagrees with them, one of the two is
  // wrong and a human has to look.
  const commented = packerWalk.writes.filter((w) => w.slot !== null);
  assert.ok(
    commented.length > 80,
    `only ${commented.length} packed writes carry a slot comment; the cross-check has lost its sample`,
  );
  const disagreements = commented
    .filter((w) => w.slot !== w.index)
    .map((w) => `line ${w.line}: derived ${w.index}, comment ${w.slot}`);
  assert.deepEqual(disagreements, []);
});

// ── 2. Which float each preset-derived value lands in ───────────────────────

/** block field → (packer expression, WGSL struct member) */
const PACKED_FIELDS = {
  maxSteps: ["qualityBlock.maxSteps", "maxSteps"],
  lightSteps: ["qualityBlock.lightSteps", "lightSteps"],
  qualityFlags: ["qualityBlock.qualityFlags", "qualityFlags"],
  lightSampleScale: ["qualityBlock.lightSampleScale", "lightSampleScale"],
  erosionStrength: ["qualityBlock.erosionStrength", "erosionStrength"],
  // The tier lighting row, floats 172-174. It had a packer and no WGSL member
  // while C13-N11's shader half was outstanding; now that the struct declares
  // the three, they are checked by the same packer-against-offset comparison
  // as every field above.
  powderStrength: ["qualityBlock.powderStrength", "powderStrength"],
  isotropicFloor: ["qualityBlock.isotropicFloor", "isotropicFloor"],
  ambientFloor: ["qualityBlock.ambientFloor", "ambientFloor"],
};

const AERIAL_MODE_EXPRESSION = "aerialLutOn ? 1.0 : 0.0";

/** The tier lighting row's fields, in slot order. */
const TIER_LIGHTING_MEMBERS = [
  "powderStrength",
  "isotropicFloor",
  "ambientFloor",
];

test("each preset-derived pack index equals its WGSL CloudUniforms offset", () => {
  for (const [field, [expression, member]] of Object.entries(PACKED_FIELDS)) {
    assert.ok(
      member in cloudStruct.offsets,
      `CloudUniforms member ${member} disappeared`,
    );
    assert.equal(
      packedIndexOf(expression),
      cloudStruct.offsets[member] / 4,
      `${field}: the packer writes a different float than the shader reads`,
    );
  }
  assert.equal(
    packedIndexOf(AERIAL_MODE_EXPRESSION),
    cloudStruct.offsets.aerialLutMode / 4,
    "aerialLutMode: the packer writes a different float than the shader reads",
  );
});

test("the layout model applies the vec3 alignment rule (negative control)", () => {
  // Borrowed from celestial-uniform-offsets.spec.mjs. If this ever passes with
  // 12 instead of 16 the model has become a packed-layout model and every
  // offset above is checked against the wrong arithmetic.
  const { offsets, size } = layout([
    { name: "a", type: "vec3<f32>" },
    { name: "b", type: "f32" },
    { name: "c", type: "vec4<f32>" },
    { name: "d", type: "f32" },
  ]);
  assert.equal(offsets.a, 0);
  assert.equal(offsets.b, 12, "an f32 fills a vec3's tail slot");
  assert.equal(offsets.c, 16, "a vec4 must round up to its 16-byte alignment");
  assert.equal(offsets.d, 32);
  assert.equal(size, 48, "the struct rounds up to its strictest alignment");
});

test("the tier lighting row has its shader consumer and closes the block (C13-N11)", () => {
  // This test was written as a pending one: `powderStrength`, `isotropicFloor`
  // and `ambientFloor` had uniform slots and a packer that filled them while
  // the WGSL struct still ended before them, so the row was inert. WebGPU
  // permits a shader struct shorter than the bound buffer, which is exactly why
  // appending the row was byte-identical. C13-N11's shader half has landed, so
  // the three are now members, the offset comparison above covers them, and
  // what is left to check here is the shape of the row itself.
  const structFloats = cloudStruct.size / 4;
  const bufferFloats = evalConstant("CLOUD_UNIFORM_FLOATS");
  assert.equal(
    bufferFloats,
    structFloats,
    "the shader struct and the uniform buffer no longer describe the same block",
  );
  const indices = TIER_LIGHTING_MEMBERS.map((field) => {
    const index = packedIndexOf(PACKED_FIELDS[field][0]);
    assert.equal(
      index,
      cloudStruct.offsets[field] / 4,
      `${field} is packed into a float the shader does not read it from`,
    );
    return index;
  });
  // Contiguous at 172-174, followed by the pad that completes the 16-byte row.
  // The row closed the block until the append-only tail grew past it (the
  // flow tail at 176), so it is pinned where it sits, under the slot rule:
  // a slot is never moved, and the tail only grows.
  assert.deepEqual(indices, [172, 173, 174]);
  assert.ok(bufferFloats >= 176, "the frozen prefix ends at 175");
});

test("every CLOUD_QF_* bit matches its WGSL twin", () => {
  // The reference implementation below uses the live `CLOUD_QF_*` exports, so
  // a renumbered bit would be invisible to it. It is not invisible here: the
  // shader's own constants are the independent source.
  const wgslBits = {};
  for (const m of wgslSource.matchAll(
    /const\s+QF_([A-Z_]+):\s*u32\s*=\s*(\d+)u/g,
  )) {
    wgslBits[m[1]] = Number(m[2]);
  }
  assert.ok(
    Object.keys(wgslBits).length >= 10,
    "the WGSL QF_ constant block moved",
  );
  for (const [name, value] of Object.entries(wgslBits)) {
    const jsName = `CLOUD_QF_${name}`;
    assert.ok(jsName in live, `${jsName} is missing from the preset module`);
    assert.equal(live[jsName], value, `${jsName} disagrees with the shader`);
  }
});

// ── 3. Propagation: a table edit reaches the packed float ───────────────────

/** preset field → (block field, dial that selects the tier) */
const PROPAGATED_FIELDS = {
  primarySteps: "maxSteps",
  lightSteps: "lightSteps",
  lightSampleScale: "lightSampleScale",
  powderStrength: "powderStrength",
  isotropicFloor: "isotropicFloor",
  ambientFloor: "ambientFloor",
};

const TIER_DIALS = { 1: "low", 2: "medium", 3: "high", 4: "interactive" };

const NEUTRAL_RUNTIME = {
  bakedNoiseResident: true,
  halfResActive: true,
  temporalActive: true,
  erosionStrengthOverride: undefined,
};

/**
 * Drive one config through the whole live seam.
 *
 * @param {object} config Duck-typed cloud config.
 * @param {number} height Camera height in metres.
 * @param {object} runtime Per-frame facts.
 * @returns {object} The quality block.
 */
function driveBlock(config, height, runtime) {
  const inputs = live.buildCloudQualityInputs(config, height);
  return live.buildCloudQualityBlock(live.resolveCloudPreset(inputs), runtime);
}

test("mutating a tier row changes the value that reaches its packed float", () => {
  // Sentinels chosen so that no field can be satisfied by another field's
  // value or by any default in the table.
  const SENTINELS = {
    primarySteps: 37,
    lightSteps: 11,
    lightSampleScale: 0.734,
    powderStrength: 0.271828,
    isotropicFloor: 0.161803,
    ambientFloor: 0.314159,
  };

  for (const [tierIndex, dial] of Object.entries(TIER_DIALS)) {
    const row = live.CLOUD_TIER_PRESETS[Number(tierIndex)];
    assert.equal(row.tier, Number(tierIndex), "the tier table was reordered");
    for (const [presetField, blockField] of Object.entries(PROPAGATED_FIELDS)) {
      const original = row[presetField];
      const sentinel = SENTINELS[presetField];
      assert.notEqual(
        original,
        sentinel,
        `the sentinel for ${presetField} collides with tier ${tierIndex}'s real value`,
      );
      try {
        row[presetField] = sentinel;
        const block = driveBlock(
          { cloudVolumetricQuality: dial },
          0,
          NEUTRAL_RUNTIME,
        );
        assert.equal(
          block[blockField],
          sentinel,
          `tier ${tierIndex}: editing ${presetField} did not reach ${blockField} — the table is not the producer`,
        );
      } finally {
        row[presetField] = original;
      }
      assert.equal(row[presetField], original, "the table was not restored");
    }
  }
});

test("tier 0's row also feeds the block, though no dial selects it", () => {
  // Tier 0 is the "pass does not run" baseline; `resolveTier` only ever
  // returns 1-3, so the full chain cannot reach it. The block builder still
  // has to read the row rather than a constant, which is what a future
  // "volumetric off" tier would depend on.
  const row = live.CLOUD_TIER_PRESETS[0];
  const original = row.primarySteps;
  try {
    row.primarySteps = 5;
    assert.equal(live.buildCloudQualityBlock(row, NEUTRAL_RUNTIME).maxSteps, 5);
  } finally {
    row.primarySteps = original;
  }
  assert.equal(row.primarySteps, original);
});

test("the packed step counts are floats 44 and 45, not 12 and 13", () => {
  // The campaign plan says slots 12 and 13. Both derivations say otherwise, and
  // they are independent: the packer walk counts 44 writes ahead of the step
  // counts, and the WGSL struct's own layout puts `maxSteps` at byte 176.
  assert.equal(packedIndexOf("qualityBlock.maxSteps"), 44);
  assert.equal(packedIndexOf("qualityBlock.lightSteps"), 45);
  assert.equal(cloudStruct.offsets.maxSteps, 176);
  assert.equal(cloudStruct.offsets.lightSteps, 180);
});

// ── 4. Byte-identity with the deleted resolver ──────────────────────────────

test("every step count reproduces the deleted resolveCloudQuality exactly", () => {
  for (const point of SWEEP) {
    const reference = headResolveCloudQuality(point.inputs);
    // The march budget is the one deliberate change since. The sweep names no
    // viewport, so it costs the reference 1920×1080 canvas, where raw 1000 and
    // a NaN step count are the only asks it cannot hold; their ask must still
    // be HEAD's, and cloud-march-budget.spec.mjs pins what they resolve to.
    const budget = live.describeCloudMarchBudget(point.inputs, point.preset);
    const raw = point.inputs.rawCloudQuality;
    if (budget.budgetApplied !== (raw === 1000 || Number.isNaN(raw))) {
      assert.fail(`${point.label}: budgetApplied ${budget.budgetApplied}`);
    }
    const block = live.buildCloudQualityBlock(
      budget.budgetApplied ? budget.asked : point.preset,
      NEUTRAL_RUNTIME,
    );
    if (!Object.is(block.maxSteps, reference.maxSteps)) {
      assert.fail(
        `${point.label}: maxSteps ${block.maxSteps} ≠ HEAD ${reference.maxSteps}`,
      );
    }
    if (!Object.is(block.lightSteps, reference.lightSteps)) {
      assert.fail(
        `${point.label}: lightSteps ${block.lightSteps} ≠ HEAD ${reference.lightSteps}`,
      );
    }
  }
});

test("lightSampleScale reproduces the deleted inline derivation exactly", () => {
  for (const point of SWEEP) {
    const block = live.buildCloudQualityBlock(point.preset, NEUTRAL_RUNTIME);
    const reference = headLightSampleScale(point.preset);
    if (!Object.is(block.lightSampleScale, reference)) {
      assert.fail(
        `${point.label}: lightSampleScale ${block.lightSampleScale} ≠ HEAD ${reference}`,
      );
    }
  }
});

test("qualityFlags and erosionStrength retain the deleted assembly except lower-tier fallback jitter", () => {
  let changedJitterCases = 0;
  for (const point of SWEEP) {
    for (const facts of RUNTIME_FACTS) {
      for (const override of [undefined, 0.42]) {
        const config = { ...point.config, cloudErosionStrength: override };
        // The renderer's own runtime-fact wiring, executed as written.
        const runtime = runtimeFactsFn(
          {
            noiseBaked: facts.bakedNoiseResident,
            noise: facts.bakedNoiseResident ? {} : null,
          },
          facts.halfResActive,
          facts.temporalActive,
          config,
        );
        if (runtime.bakedNoiseResident !== facts.bakedNoiseResident) {
          assert.fail("the renderer's bakedNoiseResident wiring changed shape");
        }
        const block = live.buildCloudQualityBlock(point.preset, runtime);
        const referenceFlags = headQualityFlags(point.preset, facts);
        const lowerTierFallback =
          point.preset.tier < 3 &&
          (!facts.halfResActive || !facts.temporalActive);
        const expectedFlags = lowerTierFallback
          ? referenceFlags & ~live.CLOUD_QF_JITTER
          : referenceFlags;
        if (referenceFlags !== expectedFlags) changedJitterCases++;
        if (!Object.is(block.qualityFlags, expectedFlags)) {
          assert.fail(
            `${point.label}: qualityFlags ${block.qualityFlags} ≠ historical flags with realized jitter ${expectedFlags}`,
          );
        }
        const referenceErosion = headErosionStrength(config, point.preset);
        if (!Object.is(block.erosionStrength, referenceErosion)) {
          assert.fail(
            `${point.label}: erosionStrength ${block.erosionStrength} ≠ HEAD ${referenceErosion}`,
          );
        }
      }
    }
  }
  assert.ok(
    changedJitterCases > 0,
    "the historical jitter exception is exercised",
  );
});

// ── 5. One spelling of the altitude bands ──────────────────────────────────

test("only one module under Renderer/WebGPU compares against the altitude bands", () => {
  const band =
    /cameraHeight\w*\s*(?:>=|<=|>|<)\s*[\w.]*(?:D|d)isableAltitude\w*|cameraHeight\w*\s*(?:>=|<=|>|<)\s*[\w.]*(?:E|e)nableAltitude\w*/g;
  /** @type {Record<string, number>} */
  const census = {};
  for (const entry of fs.readdirSync(path.join(root, WEBGPU_DIR), {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!entry.isFile() || !/\.(ts|js)$/.test(entry.name)) {
      continue;
    }
    const rel = path
      .join(
        path.relative(
          path.join(root, WEBGPU_DIR),
          entry.parentPath ?? entry.path,
        ),
        entry.name,
      )
      .replace(/\\/g, "/");
    const hits = (
      stripComments(read(path.join(WEBGPU_DIR, rel))).match(band) ?? []
    ).length;
    if (hits > 0) {
      census[rel] = hits;
    }
  }
  assert.deepEqual(
    Object.keys(census),
    ["WebGPUCloudTierPresets.ts"],
    "a second module compares the camera height against the cloud altitude bands",
  );
  // Two comparisons, both in `resolveTier`, plus the aerial default's reuse of
  // the SAME disable edge — which is a deliberate sharing, documented at the
  // predicate. A fourth is a duplicate.
  assert.equal(
    census["WebGPUCloudTierPresets.ts"],
    3,
    "the band comparisons in the preset module changed count; a new one is a second spelling unless it is sharing the edge deliberately",
  );
});

test("the aerial default's edge is the same edge the auto bands use", () => {
  // The behavioural form of the same property, and the one that survives a
  // refactor the grep census would miss: wherever the predicate fires under an
  // `"auto"` dial, the camera is at or above the tier bands' own disable edge.
  let fired = 0;
  for (const point of SWEEP) {
    if (point.config.cloudVolumetricQuality !== undefined) {
      continue;
    }
    if (live.shouldDefaultPhysicalAerial(point.inputs, point.preset)) {
      fired++;
      assert.ok(
        point.inputs.cameraHeightMeters >= point.inputs.disableAltitudeMeters,
        `${point.label}: the aerial default fired below the tier bands' disable edge`,
      );
    }
  }
  assert.ok(fired > 0, "the aerial default never fired across the sweep");
});

// ── 6. The aerial-mode default (C13-N20's promotion clause) ─────────────────

test("an explicit cloudAerialMode wins in both directions", () => {
  for (const point of SWEEP.slice(0, 400)) {
    assert.equal(
      evaluateAerialLutOn("physical", point.inputs, point.preset),
      true,
      `${point.label}: an explicit "physical" must turn the LUT path on anywhere`,
    );
    // `"auto"` is deliberately absent: it is the unset spelling, not an
    // explicit choice, and the test below is the one that owns it.
    for (const explicit of ["heuristic", "", "PHYSICAL"]) {
      assert.equal(
        evaluateAerialLutOn(explicit, point.inputs, point.preset),
        false,
        `${point.label}: an explicit "${explicit}" must keep the analytic term, even above the band edge`,
      );
    }
  }
});

test("only an unset dial consults the altitude predicate", () => {
  // The predicate is replaced with one that would flip every answer. If any
  // explicit dial still consults it, the substitution shows up.
  const fn = aerialLutOnFn;
  const always = () => true;
  const never = () => false;
  for (const point of SWEEP.slice(0, 400)) {
    for (const explicit of ["physical", "heuristic", "", "PHYSICAL"]) {
      const withAlways = fn(
        { cloudAerialMode: explicit },
        point.inputs,
        point.preset,
        always,
      );
      const withNever = fn(
        { cloudAerialMode: explicit },
        point.inputs,
        point.preset,
        never,
      );
      assert.equal(
        withAlways,
        withNever,
        `${point.label}: an explicit "${explicit}" still consulted the predicate`,
      );
    }
    // Unset has TWO spellings — a config that declares no dial at all, and the
    // public `"auto"` default (R-2026-09-16-4). Both must consult the
    // predicate, or the default reaches nothing.
    for (const unset of [{}, { cloudAerialMode: "auto" }]) {
      const label = `${point.label}: ${JSON.stringify(unset)}`;
      assert.equal(fn(unset, point.inputs, point.preset, always), true, label);
      assert.equal(fn(unset, point.inputs, point.preset, never), false, label);
    }
  }
});

test("the aerial default's threshold is disableAltitudeMeters, inclusive", () => {
  // A NON-default edge, so what is pinned is the threshold and not the number
  // 100000. The `"high"` dial is used because it is the one input that keeps
  // the predicate satisfiable whatever tier coupling it carries.
  for (const edge of [20_000, 100_000, 250_000]) {
    const config = {
      cloudVolumetricQuality: "high",
      atmosphericConditions: {
        clouds: {
          volumetricEnableAltitude: 1_000,
          volumetricDisableAltitude: edge,
        },
      },
    };
    const at = (height) => {
      const inputs = live.buildCloudQualityInputs(config, height);
      return live.shouldDefaultPhysicalAerial(
        inputs,
        live.resolveCloudPreset(inputs),
      );
    };
    assert.equal(at(edge - 1), false, `below ${edge} the default must be off`);
    assert.equal(at(edge), true, `at exactly ${edge} the default must be on`);
    assert.equal(at(edge + 1), true, `above ${edge} the default must be on`);
    // And it is the altitude that decides, not the enable edge or the dial.
    assert.equal(at(edge * 10), true);
  }
});

test("the aerial default is the ONLY deviation from HEAD, and it is real", () => {
  // Item 3's sweep has exactly one exception, and it is derived from the live
  // predicate rather than restated, so this holds whatever form the predicate
  // takes. Everything else must be byte-identical to HEAD.
  let deviations = 0;
  for (const point of SWEEP) {
    for (const mode of AERIAL_MODES) {
      const liveOn = evaluateAerialLutOn(mode, point.inputs, point.preset);
      const headOn = headAerialLutOn(mode);
      if (liveOn === headOn) {
        continue;
      }
      deviations++;
      assert.ok(
        mode === undefined || mode === "auto",
        `${point.label}: an EXPLICIT "${mode}" diverged from HEAD — only an unset dial may, and unset is spelled either way (R-2026-09-16-4)`,
      );
      assert.equal(
        liveOn,
        true,
        `${point.label}: the deviation must be HEAD-off → live-on, never the reverse`,
      );
      assert.equal(
        live.shouldDefaultPhysicalAerial(point.inputs, point.preset),
        true,
        `${point.label}: the deviation came from somewhere other than the predicate`,
      );
    }
  }
  assert.ok(
    deviations > 0,
    "C13-N20's promotion clause never fires anywhere in the sweep — the row's visible change is absent",
  );
});

test("the aerial bit is folded into the flags float AFTER the main assembly", () => {
  const flagIndex = packedIndexOf("qualityBlock.qualityFlags");
  const flagsWrite = rendererCode.indexOf(
    "data[offset++] = qualityBlock.qualityFlags",
  );
  assert.ok(flagsWrite >= 0, "the qualityFlags pack moved");
  const { source: foldSource, start: fold } = foldBlockSource(flagIndex);
  assert.ok(fold > flagsWrite, "the LUT-coupling fold moved ahead of the pack");

  // Execute the renderer's real fold over a buffer seeded with the block's
  // flags, and assert bit 8 tracks `aerialLutOn` and nothing else does. The
  // scope is built from the fold's OWN free identifiers, so a fold that starts
  // reading something new says so instead of throwing a ReferenceError.
  const names = [...freeIdentifiers(foldSource)];
  // eslint-disable-next-line no-new-func -- same contract: the renderer's real bit-fold block, executed as written
  const runFold = new Function(...names, foldSource);
  const floats = evalConstant("CLOUD_UNIFORM_FLOATS");
  for (const aerial of [false, true]) {
    for (const baked of [false, true]) {
      const data = new Float32Array(floats);
      const block = live.buildCloudQualityBlock(live.CLOUD_TIER_PRESETS[2], {
        ...NEUTRAL_RUNTIME,
        bakedNoiseResident: baked,
      });
      data[flagIndex] = block.qualityFlags;
      const scope = {
        data,
        config: {},
        aerialLutOn: aerial,
        ambientLutOn: false,
        multiDeckOn: false,
        highPrecisionOn: false,
        qualityBlock: block,
        ...Object.fromEntries(
          Object.entries(live).filter(([k]) => k.startsWith("CLOUD_QF_")),
        ),
      };
      for (const name of names) {
        assert.ok(
          name in scope,
          `the fold now reads \`${name}\`, which this harness does not model — extend the scope rather than deleting the assertion`,
        );
      }
      for (const [value, mode] of [
        [undefined, 0],
        [null, 0],
        ["2", 0],
        [-1, 0],
        [NaN, 0],
        [1, 1],
        [2.75, 2],
        [3, 3],
        [4, 4],
        [9, 4],
      ]) {
        scope.config = { cloudDebugWindTensor: value };
        data[flagIndex] = block.qualityFlags;
        runFold(...names.map((name) => scope[name]));
        const flags =
          block.qualityFlags |
          (aerial ? live.CLOUD_QF_AERIAL_LUT : 0) |
          (baked ? live.CLOUD_QF_PLANET_DENSITY : 0);
        assert.equal(data[flagIndex], flags | (mode << 14));
      }
      data[flagIndex] = block.qualityFlags;
      scope.config = {};
      runFold(...names.map((name) => scope[name]));

      const bakedBitSet =
        (block.qualityFlags & live.CLOUD_QF_NOISE_BAKED) !== 0;
      assert.equal(bakedBitSet, baked, "bit 0 must track the resident bake");
      // With the ambient, multi-deck and high-precision modes all off, the
      // folds may set exactly two bits: 8 from `aerialLutOn`, and 13 from bit 0.
      const expected =
        block.qualityFlags |
        (aerial ? live.CLOUD_QF_AERIAL_LUT : 0) |
        (bakedBitSet ? live.CLOUD_QF_PLANET_DENSITY : 0);
      assert.equal(
        data[flagIndex],
        expected,
        `the folds changed a bit other than 8 and 13 (aerial=${aerial}, baked=${baked})`,
      );
      assert.equal(
        (data[flagIndex] & live.CLOUD_QF_AERIAL_LUT) !== 0,
        aerial,
        `bit 8 of float ${flagIndex} must track aerialLutOn`,
      );
      // Bit 13 is never set without bit 0 — the dependency the renderer's own
      // comment claims, checked rather than trusted.
      if ((data[flagIndex] & live.CLOUD_QF_PLANET_DENSITY) !== 0) {
        assert.ok(
          bakedBitSet,
          "bit 13 was set without bit 0: the planet-density domain cannot be selected without a resident bake",
        );
      }
    }
  }
  // The aerial mode float and bit 8 are two spellings of one decision, and the
  // ambient mode is a separate dial that must not be entangled with it.
  assert.equal(ambientLutOnRhs.includes("cloudAmbientSource"), true);
  assert.equal(ambientLutOnRhs.includes("cloudAerialMode"), false);
});

test("the bit-folds read only values the renderer declares", () => {
  // A fold that reads an identifier nothing declares is a ReferenceError at
  // runtime and a TS2304 at compile time — and it is invisible to every
  // assertion above, because those execute the fold with a supplied scope.
  const stripped = rendererCode;
  const body = foldBlockSource(
    packedIndexOf("qualityBlock.qualityFlags"),
  ).source;
  /**
   * Whether the renderer binds a name anywhere: a declaration, an entry in a
   * multi-line import list, or a typed parameter.
   *
   * @param {string} name Identifier.
   * @returns {boolean}
   */
  const isBound = (name) =>
    new RegExp(`\\b(?:const|let|var|function)\\s+${name}\\b`).test(stripped) ||
    new RegExp(`^\\s*${name},\\s*$`, "m").test(stripped) ||
    new RegExp(`\\bimport\\s+${name}\\b`).test(stripped) ||
    new RegExp(`[(,]\\s*${name}\\s*:`).test(stripped);

  // Negative control: the predicate has to be ABLE to report a name missing,
  // or the assertion below is decorative. This is the shape the defect took —
  // a fold left reading a local that the refactor deleted.
  assert.equal(isBound("noiseBakedBitThatNeverExisted"), false);

  const undeclared = [...freeIdentifiers(body)].filter((n) => !isBound(n));
  assert.deepEqual(
    undeclared,
    [],
    "the qualityFlags fold reads an identifier the renderer never binds — that is a ReferenceError at runtime and a TS2304 at compile time",
  );
});

// ── 7. Inertness mutants ───────────────────────────────────────────────────

/**
 * Copy the preset module into a fresh directory under `os.tmpdir()`, apply a
 * text mutation, import the copy, hand it to a check, and remove the sandbox.
 *
 * @param {(source:string) => string} mutate Source transform.
 * @param {(mutated:object) => Promise<void>|void} check Assertions.
 * @returns {Promise<void>}
 */
async function withMutant(mutate, check) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cloud-tier-mutant-"));
  // The sandbox must be under the OS temp root, structurally, not by
  // convention: this spec writes files and a mistake here writes them into a
  // repository.
  assert.ok(
    path.resolve(dir).startsWith(path.resolve(os.tmpdir()) + path.sep),
    `the mutant sandbox ${dir} escaped os.tmpdir()`,
  );
  try {
    const file = path.join(dir, "WebGPUCloudTierPresets.ts");
    const mutated = mutate(presetsSource);
    assert.notEqual(mutated, presetsSource, "the mutation did not apply");
    fs.writeFileSync(file, mutated);
    await check(await import(pathToFileURL(file).href));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Replace exactly one occurrence, failing loudly if the anchor moved.
 *
 * @param {string} source Text.
 * @param {string} from Anchor.
 * @param {string} to Replacement.
 * @returns {string}
 */
function replaceOnce(source, from, to) {
  const first = source.indexOf(from);
  assert.ok(first >= 0, `mutation anchor not found: ${from}`);
  assert.equal(
    source.indexOf(from, first + 1),
    -1,
    `mutation anchor is not unique: ${from}`,
  );
  return source.slice(0, first) + to + source.slice(first + from.length);
}

test("MUTANT a: step counts pinned back to the deleted literal table go inert", async () => {
  await withMutant(
    (source) =>
      replaceOnce(
        source,
        "  return CLOUD_TIER_PRESETS[resolveTier(inputs)];",
        [
          "  const mutantTier = resolveTier(inputs);",
          "  const mutantLegacy = [",
          "    [0, 0],",
          "    [24, 3],",
          "    [48, 4],",
          "    [96, 8],",
          "    [64, 5],",
          "  ][mutantTier];",
          "  return {",
          "    ...CLOUD_TIER_PRESETS[mutantTier],",
          "    primarySteps: mutantLegacy[0],",
          "    lightSteps: mutantLegacy[1],",
          "  };",
        ].join("\n"),
      ),
    (mutant) => {
      const row = mutant.CLOUD_TIER_PRESETS[3];
      row.primarySteps = 128;
      const inputs = mutant.buildCloudQualityInputs(
        { cloudVolumetricQuality: "high" },
        0,
      );
      const block = mutant.buildCloudQualityBlock(
        mutant.resolveCloudPreset(inputs),
        NEUTRAL_RUNTIME,
      );
      assert.equal(
        block.maxSteps,
        96,
        "the mutant was supposed to restore the deleted literal table",
      );
      // The property the real module passes:
      assert.notEqual(
        block.maxSteps,
        128,
        "mutant a did not make the table edit inert",
      );
    },
  );
});

test("MUTANT b: lightSampleScale pinned back to the deleted expression goes inert", async () => {
  await withMutant(
    (source) =>
      replaceOnce(
        source,
        "    lightSampleScale: preset.lightSampleScale,",
        [
          "    lightSampleScale:",
          "      preset.noiseSource === CloudNoiseSource.LIVE || preset.tier >= 3",
          "        ? 1.0",
          "        : 0.5,",
        ].join("\n"),
      ),
    (mutant) => {
      const row = mutant.CLOUD_TIER_PRESETS[2];
      row.lightSampleScale = 0.734;
      const inputs = mutant.buildCloudQualityInputs(
        { cloudVolumetricQuality: "medium" },
        0,
      );
      const block = mutant.buildCloudQualityBlock(
        mutant.resolveCloudPreset(inputs),
        NEUTRAL_RUNTIME,
      );
      assert.equal(block.lightSampleScale, 0.5);
      assert.notEqual(
        block.lightSampleScale,
        0.734,
        "mutant b did not make the preset field inert",
      );
    },
  );
});

test("MUTANT c: the aerial default forced off removes the promotion clause", async () => {
  await withMutant(
    (source) =>
      replaceOnce(
        source,
        "  return inputs.cameraHeightMeters >= inputs.disableAltitudeMeters;",
        "  return false && inputs.cameraHeightMeters >= inputs.disableAltitudeMeters;",
      ),
    (mutant) => {
      const config = {
        cloudVolumetricQuality: "high",
        atmosphericConditions: {
          clouds: {
            volumetricEnableAltitude: 1_000,
            volumetricDisableAltitude: 20_000,
          },
        },
      };
      const inputs = mutant.buildCloudQualityInputs(config, 200_000);
      const preset = mutant.resolveCloudPreset(inputs);
      assert.equal(
        mutant.shouldDefaultPhysicalAerial(inputs, preset),
        false,
        "mutant c did not make the promotion clause unreachable",
      );
      // And with the predicate inert, the renderer's unset-dial branch returns
      // HEAD's answer everywhere — the deviation assertion above goes red.
      assert.equal(
        aerialLutOnFn({}, inputs, preset, mutant.shouldDefaultPhysicalAerial),
        headAerialLutOn(undefined),
      );
    },
  );
});

test("MUTANT d: moving the step-count pack shifts every derived index", () => {
  // The index derivation's own inertness control. If the walk were reading the
  // slot comments rather than counting, inserting a write would not move it.
  const mutated = replaceOnce(
    rendererSource,
    "    data[offset++] = qualityBlock.maxSteps; // 44 maxSteps",
    [
      "    data[offset++] = 0.0; // 44 injected",
      "    data[offset++] = qualityBlock.maxSteps; // 44 maxSteps",
    ].join("\n"),
  );
  const walk = walkPacker(mutated);
  const moved = walk.writes.filter((w) =>
    w.text.includes("qualityBlock.maxSteps"),
  );
  assert.equal(moved.length, 1);
  assert.equal(
    moved[0].index,
    45,
    "the walk did not follow the inserted write",
  );
  assert.equal(
    walk.finalOffset,
    packerWalk.finalOffset + 1,
    "the walk did not notice the buffer overrunning its allocation",
  );
});

test("MUTANT e: a second band comparison is caught by the census", () => {
  // The census's inertness control, run over text rather than the filesystem so
  // no engine file is touched.
  const band =
    /cameraHeight\w*\s*(?:>=|<=|>|<)\s*[\w.]*(?:D|d)isableAltitude\w*|cameraHeight\w*\s*(?:>=|<=|>|<)\s*[\w.]*(?:E|e)nableAltitude\w*/g;
  const before = (stripComments(presetsSource).match(band) ?? []).length;
  assert.equal(before, 3, "the preset module's band-comparison count changed");
  const resurrected = `${presetsSource}\nfunction mutantBands(inputs) {\n  return inputs.cameraHeightMeters >= inputs.disableAltitudeMeters ? 1 : 2;\n}\n`;
  const after = (stripComments(resurrected).match(band) ?? []).length;
  assert.equal(
    after,
    before + 1,
    "the census regex does not see a resurrected band comparison",
  );
});

// ── 8. The tier-lighting pin (seat ruling on lane Manwë's freeze) ──────────
//
// `C13-N10` gave `powderStrength`, `isotropicFloor` and `ambientFloor` uniform
// slots (floats 172-174) and `C13-N11` gives them a shader reader. The values
// the table carried before that were aspirational — written while nothing read
// them — and NONE of the five `powderStrength` values was the 0.5 the shader
// hard-codes at `ProceduralClouds.wgsl:2537`. Wiring the slots while keeping
// them would retune the image inside a plumbing batch; tiers 0 and 1, at powder
// 0, would delete the powder term outright (lane Manwë measured 99.52 %), and
// tier 2's `isotropicFloor` of 0.02 was measured inert across 324 stations.
//
// So all five preset objects are PINNED to the shader's pre-wiring behaviour —
// powder 0.5, both floors 0 — and per-tier tuning is its own row,
// `C13-N11-TUNE`, with an Edge capture. This guard is what makes that pin a
// fact rather than a comment: without it the pin can be reverted and every
// other test in this file stays green, which is exactly what an adversarial
// verifier demonstrated before it was added.

/** The pre-wiring behaviour of the shader, which the pin reproduces exactly. */
const PINNED_TIER_LIGHTING = Object.freeze({
  powderStrength: 0.5,
  isotropicFloor: 0,
  ambientFloor: 0,
});

/**
 * Every preset object that can reach floats 172-174: the four table rows plus
 * the `cloudQuality !== 64` escape hatch, which is a fifth preset literal and
 * would otherwise be the one path that loses the powder term.
 *
 * @param {object} mod The preset module under test.
 * @returns {{label:string, preset:object}[]}
 */
function everyPresetCarryingTierLighting(mod) {
  const rows = mod.CLOUD_TIER_PRESETS.map((preset) => ({
    label: `CLOUD_TIER_PRESETS[${preset.tier}]`,
    preset,
  }));
  // Any value other than 64 takes the escape hatch; 32 is arbitrary among them.
  rows.push({
    label: "resolveCloudPreset escape hatch (cloudQuality !== 64)",
    preset: mod.resolveCloudPreset({
      preset: undefined,
      rawCloudQuality: 32,
      cameraHeightMeters: 1000,
      enableAltitudeMeters: 50000,
      disableAltitudeMeters: 100000,
    }),
  });
  return rows;
}

test("every preset pins the tier-lighting dials to the shader's pre-wiring values", () => {
  const rows = everyPresetCarryingTierLighting(live);
  assert.equal(
    rows.length,
    6,
    "expected five tier rows plus the escape hatch to carry the tier lighting dials",
  );
  for (const { label, preset } of rows) {
    for (const [field, expected] of Object.entries(PINNED_TIER_LIGHTING)) {
      assert.ok(
        Object.is(preset[field], expected),
        `${label}.${field} is ${preset[field]}, not the pinned ${expected}. ` +
          `This batch is plumbing, not retuning: floats 172-174 become live ` +
          `when C13-N11 lands, so a value other than the shader's pre-wiring ` +
          `powder 0.5 / zero floors changes the image. Per-tier tuning is row ` +
          `C13-N11-TUNE, which owes an Edge capture.`,
      );
    }
  }
});

test("the pinned values are what the block actually packs, on every path", () => {
  // The pin is only worth anything if it survives the resolve→block chain, so
  // this asserts the packed block rather than the table a second time.
  for (const dial of ["low", "medium", "high", "auto", undefined]) {
    for (const raw of [undefined, 64, 32]) {
      const inputs = live.buildCloudQualityInputs(
        { cloudVolumetricQuality: dial, cloudQuality: raw },
        1000,
      );
      const block = live.buildCloudQualityBlock(
        live.resolveCloudPreset(inputs),
        {
          bakedNoiseResident: true,
          halfResActive: false,
          temporalActive: false,
          erosionStrengthOverride: undefined,
        },
      );
      const where = `dial=${String(dial)} rawCloudQuality=${String(raw)}`;
      assert.ok(Object.is(block.powderStrength, 0.5), `${where}: float 172`);
      assert.ok(Object.is(block.isotropicFloor, 0), `${where}: float 173`);
      assert.ok(Object.is(block.ambientFloor, 0), `${where}: float 174`);
    }
  }
});

test("MUTANT f: un-pinning any tier-lighting site goes red", async () => {
  // The verifier's M3b: revert all five sites to the aspirational values. The
  // guard above must notice. Run per-site as well, so a single drifted row is
  // caught and not only a wholesale revert.
  const perSite = [
    [
      "tier 0/1 powder back to 0",
      /powderStrength: 0\.5,/,
      "powderStrength: 0,",
    ],
    ["a floor back to 0.02", /isotropicFloor: 0,/, "isotropicFloor: 0.02,"],
    ["a floor back to 0.05", /ambientFloor: 0,/, "ambientFloor: 0.05,"],
  ];
  for (const [label, from, to] of perSite) {
    await withMutant(
      (source) => source.replace(from, to),
      (mutated) => {
        const rows = everyPresetCarryingTierLighting(mutated);
        const drifted = rows.filter(({ preset }) =>
          Object.entries(PINNED_TIER_LIGHTING).some(
            ([field, expected]) => !Object.is(preset[field], expected),
          ),
        );
        assert.ok(
          drifted.length > 0,
          `${label}: the guard did not see the un-pinned site`,
        );
      },
    );
  }
});

// ── 7. The promotion is reachable through the public API ───────────────────
//
// R-2026-09-16-4. Section 6 proves the clause fires for an UNSET dial. It could
// not fire at all: `CloudVolumetrics` defaulted `cloudAerialMode` to a string,
// `CloudCollection._resolveVolumetricConfig` spreads that object verbatim, and
// the collection is the tree's only producer of a volumetric-cloud request — so
// the renderer saw a string on every frame and the unset arm was dead code.
// These tests drive the REAL public object into the renderer's own expression
// text, so they go red if the shipped default stops reaching the clause for any
// reason, including one nobody anticipated here.
//
// Bit 8 is not re-asserted: section 6 already pins it to `aerialLutOn`. What is
// asserted here is the other spelling, uniform float 108, through the packer's
// own expression.

const CLOUD_VOLUMETRICS_JS = "packages/engine/Source/Scene/CloudVolumetrics.js";
const CLOUD_COLLECTION_JS = "packages/engine/Source/Scene/CloudCollection.js";

const CloudVolumetrics = (
  await import(pathToFileURL(path.join(root, CLOUD_VOLUMETRICS_JS)).href)
).default;

// eslint-disable-next-line no-new-func -- the packer's own float expression, executed as written
const aerialModeFloat = new Function(
  "aerialLutOn",
  `return (${AERIAL_MODE_EXPRESSION});`,
);

/** What a collection publishes to the renderer, built the way the collection builds it. */
const publishedConfig = (overrides) => ({ ...new CloudVolumetrics(overrides) });

/** Comfortably above every band edge in the sweep, and a plausible orbital view. */
const ORBITAL_HEIGHT_M = 250_000;
/** Comfortably below every band edge in the sweep. */
const LOW_HEIGHT_M = 5_000;

/**
 * Resolve a published config at a height, then evaluate the renderer's real
 * `aerialLutOn` expression against it.
 *
 * @param {object} config The published config.
 * @param {number} height Camera height in metres.
 * @returns {{on:boolean,fires:boolean}} The flag, and whether the predicate fired.
 */
function aerialAt(config, height) {
  const inputs = live.buildCloudQualityInputs(config, height);
  const preset = live.resolveCloudPreset(inputs);
  return {
    on: evaluateAerialLutOn(config.cloudAerialMode, inputs, preset),
    fires: live.shouldDefaultPhysicalAerial(inputs, preset),
  };
}

test("a collection left at its defaults reaches the promotion above the band edge", () => {
  const config = publishedConfig();
  const { on, fires } = aerialAt(config, ORBITAL_HEIGHT_M);
  assert.equal(
    fires,
    true,
    "the altitude predicate does not fire at the height this test uses — re-derive the height, the assertion below would pass vacuously",
  );
  assert.equal(
    on,
    true,
    `the shipped default ${JSON.stringify(config.cloudAerialMode)} never reaches C13-N20's promotion clause: the row's visible change cannot happen through the public API`,
  );
  assert.equal(
    aerialModeFloat(on),
    1.0,
    "uniform float 108 (aerialLutMode) stays off for a default collection above the band edge",
  );
});

test("the same defaults keep the analytic term below the band edge", () => {
  const config = publishedConfig();
  const { on, fires } = aerialAt(config, LOW_HEIGHT_M);
  assert.equal(fires, false, "the predicate fired below the band edge");
  assert.equal(
    on,
    false,
    "the default promoted the LUT path below the band edge — that is a blanket promotion, not C13-N20's",
  );
  assert.equal(aerialModeFloat(on), 0.0);
});

test("the shipped default behaves exactly like a config that declares no dial", () => {
  // The two spellings of unset must be ONE state everywhere, not merely at the
  // two heights above. This is what makes the public default the thing section
  // 6's sweep already reasons about.
  const dial = new CloudVolumetrics().cloudAerialMode;
  assert.notEqual(
    dial,
    undefined,
    "the public dial is unset-by-undefined again; this spec's premise (a named default) needs re-deriving",
  );
  for (const point of SWEEP) {
    assert.equal(
      evaluateAerialLutOn(dial, point.inputs, point.preset),
      evaluateAerialLutOn(undefined, point.inputs, point.preset),
      `${point.label}: the public default ${JSON.stringify(dial)} and an undeclared dial disagree`,
    );
  }
});

test("an explicit dial still wins over the default, in both directions", () => {
  assert.equal(
    aerialAt(
      publishedConfig({ cloudAerialMode: "heuristic" }),
      ORBITAL_HEIGHT_M,
    ).on,
    false,
    'an explicit "heuristic" was overridden by the promotion above the band edge',
  );
  assert.equal(
    aerialAt(publishedConfig({ cloudAerialMode: "physical" }), LOW_HEIGHT_M).on,
    true,
    'an explicit "physical" was not honoured below the band edge',
  );
  assert.equal(
    new CloudVolumetrics({ cloudAerialMode: "heuristic" }).cloudAerialMode,
    "heuristic",
    "the constructor stopped honouring an explicit dial",
  );
});

test("the collection publishes the dial verbatim, so the twin above is the real path", () => {
  // The tests above build the published config themselves. That twin is only
  // honest while the collection really does spread the volumetrics object
  // without touching this dial, which is what this pins.
  const source = read(CLOUD_COLLECTION_JS);
  const at = source.indexOf("_resolveVolumetricConfig() {");
  assert.ok(at > 0, "_resolveVolumetricConfig moved or was renamed");
  const body = source.slice(at, source.indexOf("\n  }", at));
  assert.match(
    body,
    /\.\.\.this\.volumetric,/,
    "the collection no longer spreads the volumetrics object; the twin in this section is stale",
  );
  assert.equal(
    /cloudAerialMode/.test(body),
    false,
    "the collection now rewrites cloudAerialMode on its way out; the twin in this section is stale",
  );
});

/**
 * Copy `CloudVolumetrics.js` and the modules it imports into a fresh
 * directory under `os.tmpdir()`, mutate the first, and import it. The siblings
 * are copied unmodified, so the mutant is the shipped module with one line
 * changed and nothing else, and the frozen tree is never mutated in place.
 *
 * @param {(source: string) => string} mutate Source transform.
 * @param {(CloudVolumetrics: Function) => void|Promise<void>} check Assertions.
 */
async function withApiMutant(mutate, check) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cloud-api-mutant-"));
  assert.ok(
    path.resolve(dir).startsWith(path.resolve(os.tmpdir()) + path.sep),
    `the mutant sandbox ${dir} escaped os.tmpdir()`,
  );
  try {
    fs.mkdirSync(path.join(dir, "Scene"));
    fs.mkdirSync(path.join(dir, "Core"));
    // `Check.js` validates the class's accessors; it brings `defined.js` and
    // `DeveloperError.js` with it.
    for (const [from, to] of [
      ["packages/engine/Source/Scene/CloudType.js", "Scene/CloudType.js"],
      [
        "packages/engine/Source/Scene/CloudVolumetricCacheControls.ts",
        "Scene/CloudVolumetricCacheControls.ts",
      ],
      [
        "packages/engine/Source/Scene/CloudSpatialProxyControls.ts",
        "Scene/CloudSpatialProxyControls.ts",
      ],
      [
        "packages/engine/Source/Scene/CloudRegionalControls.ts",
        "Scene/CloudRegionalControls.ts",
      ],
      [
        "packages/engine/Source/Scene/CloudVolumetricsGroups.ts",
        "Scene/CloudVolumetricsGroups.ts",
      ],
      [
        "packages/engine/Source/Scene/CloudStormRegistry.ts",
        "Scene/CloudStormRegistry.ts",
      ],
      ["packages/core/Source/Frozen.js", "Core/Frozen.js"],
      ["packages/core/Source/Check.js", "Core/Check.js"],
      ["packages/core/Source/defined.js", "Core/defined.js"],
      ["packages/core/Source/DeveloperError.js", "Core/DeveloperError.js"],
    ]) {
      fs.copyFileSync(path.join(root, from), path.join(dir, to));
    }
    // The engine modules import from `@cesium/core`, which a sandbox under
    // `os.tmpdir()` cannot resolve; point that specifier at a barrel in the
    // sandbox. The barrel takes the three copied core modules, and the math
    // types the storm registry needs from the core sources in place, so the
    // spec runs in a tree that has not been built.
    const coreSourceUrl = (name) =>
      pathToFileURL(path.join(root, "packages/core/Source", `${name}.js`)).href;
    fs.writeFileSync(
      path.join(dir, "Core", "index.js"),
      [
        'export { default as Check } from "./Check.js";',
        'export { default as DeveloperError } from "./DeveloperError.js";',
        'export { default as Frozen } from "./Frozen.js";',
        ...["Cartesian3", "Cartographic", "Ellipsoid", "Math"].map(
          (name) =>
            `export { default as ${name} } from ${JSON.stringify(coreSourceUrl(name))};`,
        ),
        "",
      ].join("\n"),
    );
    const toSandboxCore = (text) =>
      text.replace('from "@cesium/core"', 'from "../Core/index.js"');
    for (const sibling of [
      "CloudType.js",
      "CloudVolumetricCacheControls.ts",
      "CloudSpatialProxyControls.ts",
      "CloudRegionalControls.ts",
      "CloudVolumetricsGroups.ts",
      "CloudStormRegistry.ts",
    ]) {
      const copied = path.join(dir, "Scene", sibling);
      fs.writeFileSync(copied, toSandboxCore(fs.readFileSync(copied, "utf8")));
    }
    const source = read(CLOUD_VOLUMETRICS_JS);
    const mutated = mutate(source);
    assert.notEqual(mutated, source, "the mutation did not apply");
    const file = path.join(dir, "Scene", "CloudVolumetrics.js");
    fs.writeFileSync(file, toSandboxCore(mutated));
    await check((await import(pathToFileURL(file).href)).default);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('MUTANT f: restoring the `?? "heuristic"` default makes the promotion dead again', async () => {
  await withApiMutant(
    (source) =>
      replaceOnce(
        source,
        'options.cloudAerialMode ?? "auto"',
        'options.cloudAerialMode ?? "heuristic"',
      ),
    (Mutant) => {
      const config = { ...new Mutant() };
      assert.equal(
        config.cloudAerialMode,
        "heuristic",
        "mutant f did not change the default",
      );
      const inputs = live.buildCloudQualityInputs(config, ORBITAL_HEIGHT_M);
      const preset = live.resolveCloudPreset(inputs);
      assert.equal(
        live.shouldDefaultPhysicalAerial(inputs, preset),
        true,
        "the predicate stopped firing under the mutant, so it would prove nothing",
      );
      const on = evaluateAerialLutOn(config.cloudAerialMode, inputs, preset);
      assert.equal(
        on,
        false,
        "mutant f did not make the promotion unreachable: section 7 would pass over the very defect it exists for",
      );
      assert.equal(aerialModeFloat(on), 0.0);
    },
  );
});

test('MUTANT g: making the renderer\'s `"auto"` arm inert kills it from the other end', () => {
  // The fix has two halves — a public default that spells "unset", and a
  // renderer that recognises that spelling — and either half alone is inert.
  // This mutant leaves the public dial alone and makes the renderer stop
  // reading it. The OUTPUT must go back to HEAD's.
  const mutantRhs = assignmentRhs(
    "aerialLutOn",
    stripComments(
      replaceOnce(
        rendererSource,
        'globeForLut.cloudAerialMode === "auto"',
        'false && globeForLut.cloudAerialMode === "auto"',
      ),
      { keepStrings: true },
    ),
  );
  assert.notEqual(
    mutantRhs,
    aerialLutOnRhs,
    "mutant g did not reach the expression",
  );
  // eslint-disable-next-line no-new-func -- same contract as aerialLutOnFn: the mutated expression, executed as written
  const mutantFn = new Function(
    "globeForLut",
    "qualityInputs",
    "cloudPreset",
    "shouldDefaultPhysicalAerial",
    `return (${mutantRhs});`,
  );
  const config = publishedConfig();
  const inputs = live.buildCloudQualityInputs(config, ORBITAL_HEIGHT_M);
  const preset = live.resolveCloudPreset(inputs);
  const on = mutantFn(
    { cloudAerialMode: config.cloudAerialMode },
    inputs,
    preset,
    live.shouldDefaultPhysicalAerial,
  );
  assert.equal(on, false, "mutant g did not make the auto arm inert");
  assert.equal(
    aerialModeFloat(on),
    0.0,
    "the mutated OUTPUT is unchanged, so section 7 is not load-bearing",
  );
  assert.equal(
    mutantFn({}, inputs, preset, live.shouldDefaultPhysicalAerial),
    true,
    "mutant g also broke the undeclared-dial arm, so it is not the narrow mutation this test claims",
  );
});

// ── 9. The class's validated dials reach the renderer configuration ────────
//
// R-2026-09-26-11 (option C). `CloudVolumetrics` is an ES6 class whose
// validated dials are OWN ENUMERABLE instance accessors, because the
// collection forwards it with an object spread (`{ ...this.volumetric }`), and
// a spread copies own enumerable properties only: a prototype accessor, or a
// non-enumerable one, would be dropped on the way to the renderer without an
// error. These tests execute the collection's real `_resolveVolumetricConfig`
// body, read out of CloudCollection.js, against a real instance, so a dial that
// stops being forwarded for any reason is red here. The mutants make the
// validated accessor non-enumerable, and the experimental namespace
// enumerable, and each must turn the forwarding check red.

/** The collection's real `_resolveVolumetricConfig`, executed as written. */
function collectionResolver(mutate = (text) => text) {
  const source = mutate(read(CLOUD_COLLECTION_JS));
  const header = "_resolveVolumetricConfig() {";
  const at = source.indexOf(header);
  assert.ok(at > 0, "_resolveVolumetricConfig moved or was renamed");
  const close = source.indexOf("\n  }\n", at);
  assert.ok(close > at, "_resolveVolumetricConfig has no method-depth close");
  // eslint-disable-next-line no-new-func -- the collection's own method body, executed as written
  const resolve = new Function(
    "defined",
    source.slice(at + header.length, close),
  );
  return function () {
    return resolve.call(this, defined);
  };
}

/** Every dial the class declares: each `this.x = options.x` it assigns. */
function declaredDials(source) {
  return [
    ...source.matchAll(
      /^\s*this\.([A-Za-z_$][\w$]*)\s*=\s*(?:cloneXY\(\s*)?options\./gm,
    ),
  ].map((m) => m[1]);
}

/**
 * Build a collection's renderer configuration from a real instance of the
 * given class and require every declared dial to arrive with its value.
 *
 * @param {Function} VolumetricsClass The class under test (live or a mutant).
 */
function assertDialsForward(VolumetricsClass, resolver = collectionResolver()) {
  const dials = declaredDials(read(CLOUD_VOLUMETRICS_JS));
  assert.ok(
    dials.includes("cloudProgressiveStartup"),
    "fixture: the validated dial is declared",
  );
  assert.ok(dials.length > 40, `fixture: ${dials.length} dials declared`);
  // The validated dial is set away from its default: the renderer reads it as
  // `config.cloudProgressiveStartup === true`, so a dropped copy would read as
  // the default and only a `true` that fails to arrive is visible.
  const instance = new VolumetricsClass({ cloudProgressiveStartup: true });
  const config = resolver.call({
    volumetric: instance,
    _cloudType: VolumetricsClass.DEFAULT_CLOUD_TYPE,
  });
  for (const dial of dials) {
    assert.ok(
      Object.hasOwn(config, dial),
      `${dial} does not reach the renderer configuration`,
    );
    if (dial !== "cloudType") {
      assert.deepEqual(
        config[dial],
        instance[dial],
        `${dial} changed in transit`,
      );
    }
  }
  assert.equal(config.cloudProgressiveStartup, true);
  assert.equal(
    Object.hasOwn(config, "experimental"),
    false,
    "the experimental namespace reached the configuration as a nested key",
  );
  // The namespace's own enumerable dials join the configuration flat, under
  // the names the renderer reads, as the collection's second spread puts them.
  const experimentalDials = Object.keys(instance.experimental);
  assert.ok(
    experimentalDials.includes("cloudDistantDensityMoments"),
    "fixture: the experimental dial is declared",
  );
  for (const dial of experimentalDials) {
    assert.ok(
      Object.hasOwn(config, dial),
      `experimental ${dial} does not reach the renderer configuration`,
    );
    assert.equal(
      config[dial],
      instance.experimental[dial],
      `experimental ${dial} changed in transit`,
    );
  }
}

/**
 * An experimental dial's accessor contract: an own enumerable accessor on the
 * namespace (no prototype twin), the default, a rejected non-boolean that is
 * not stored, and the constructor's `options.experimental` honoured through
 * the same setter.
 */
function assertExperimentalBooleanDial(dial) {
  const instance = new CloudVolumetrics();
  const descriptor = Object.getOwnPropertyDescriptor(
    instance.experimental,
    dial,
  );
  assert.equal(typeof descriptor?.get, "function", `${dial}: an accessor`);
  assert.equal(descriptor.enumerable, true, `${dial}: enumerable`);
  assert.equal(
    Object.hasOwn(instance, dial),
    false,
    `${dial}: not a core dial`,
  );
  assert.equal(instance.experimental[dial], false, `${dial}: the default`);
  assert.throws(
    () => {
      instance.experimental[dial] = "true";
    },
    (error) => error?.name === "DeveloperError",
    `${dial}: a non-boolean is rejected when set`,
  );
  assert.equal(instance.experimental[dial], false, `${dial}: not stored`);
  instance.experimental[dial] = true;
  assert.equal(instance.experimental[dial], true);
  assert.equal(
    new CloudVolumetrics({ experimental: { [dial]: true } }).experimental[dial],
    true,
    `${dial}: the constructor reads options.experimental`,
  );
  assert.throws(
    () => new CloudVolumetrics({ experimental: { [dial]: 1 } }),
    (error) => error?.name === "DeveloperError",
    `${dial}: the constructor validates through the same setter`,
  );
}

test("every dial CloudVolumetrics declares reaches _resolveVolumetricConfig()", () => {
  assertDialsForward(CloudVolumetrics);
});

test("the validated dial is an own enumerable instance accessor that rejects a non-boolean", () => {
  const instance = new CloudVolumetrics();
  const descriptor = Object.getOwnPropertyDescriptor(
    instance,
    "cloudProgressiveStartup",
  );
  assert.equal(typeof descriptor?.get, "function", "an accessor");
  assert.equal(descriptor.enumerable, true, "enumerable");
  assert.equal(
    Object.getOwnPropertyDescriptor(
      CloudVolumetrics.prototype,
      "cloudProgressiveStartup",
    ),
    undefined,
    "no prototype twin a spread would skip",
  );
  assert.equal(instance.cloudProgressiveStartup, false, "the default");
  assert.throws(
    () => {
      instance.cloudProgressiveStartup = "true";
    },
    (error) => error?.name === "DeveloperError",
    "a non-boolean is rejected when set",
  );
  assert.equal(
    instance.cloudProgressiveStartup,
    false,
    "a rejected set is not stored",
  );
  instance.cloudProgressiveStartup = true;
  assert.equal(instance.cloudProgressiveStartup, true);
  assert.throws(
    () => new CloudVolumetrics({ cloudProgressiveStartup: 0 }),
    (error) => error?.name === "DeveloperError",
    "the constructor validates through the same setter",
  );
  const namespace = Object.getOwnPropertyDescriptor(instance, "experimental");
  assert.equal(namespace?.enumerable, false, "the namespace is not forwarded");
  assert.equal(typeof instance.experimental, "object");
  assert.notEqual(
    new CloudVolumetrics().experimental,
    instance.experimental,
    "each instance owns its namespace",
  );
});

/**
 * The renderer's march-pipeline selection, executed as written: the slice from
 * `requestCloudMarchPipeline` to `initializeCloudPipeline` (the request, the
 * progressive-startup predicate and the selection) through esbuild into a fresh
 * VM context, driven by a fake pipeline cache whose asynchronous compiles stay
 * pending until the harness resolves them.
 *
 * @param {string} renderer Renderer source (live or a mutant).
 * @returns {Promise<object>} The executed functions and the fake's state.
 */
async function loadStartupSelection(renderer) {
  const { transform } = await import("esbuild");
  const { runInNewContext } = await import("node:vm");
  const { shaderDefines } = await import("./lib/wgsl-variant.mjs");
  const { CLOUD_QF_NOISE_BAKED, CLOUD_QF_MULTI_DECK } = await import(
    pathToFileURL(path.join(root, WEBGPU_DIR, "WebGPUCloudTierPresets.ts")).href
  );
  const { WebGPUPipelineRequestGuard } = await import(
    pathToFileURL(path.join(root, WEBGPU_DIR, "WebGPUPipelineRequestGuard.ts"))
      .href
  );
  const begin = renderer.indexOf(
    "const requestCloudMarchPipeline = requestCloudMarchVariant.bind(",
  );
  const end = renderer.indexOf("function initializeCloudPipeline(", begin);
  assert.ok(begin > 0 && end > begin, "the selection slice moved");
  // Execute the extracted production helpers in the same sandbox as the
  // renderer slice; the preset assertions and mutable pipeline fake stay intact.
  const helpers = [
    ["WebGPUCloudMarchRecipe.ts", "cloudMarchDefines"],
    ["WebGPUCloudMarchRecipe.ts", "cloudMarchDefinesExt"],
    ["WebGPUCloudMarchRecipe.ts", "cloudMarchDefinesExt2"],
    ["WebGPUCloudMarchPipelines.ts", "requestCloudMarchVariant"],
    ["WebGPUCloudMarchPipelines.ts", "prepareCloudMarchVariant"],
  ]
    .map(([owner, name]) => {
      const source = read(path.join(WEBGPU_DIR, owner));
      const declarations = [
        ...source.matchAll(
          new RegExp("^export function " + name + "(?=\\s*[<(])", "gm"),
        ),
      ];
      assert.equal(
        declarations.length,
        1,
        owner + ": exact declaration " + name,
      );
      const start = declarations[0].index;
      const finish = source.indexOf("\n}", start);
      assert.ok(finish > start, owner + ": whole exported helper " + name);
      return source.slice(start, finish + 2).replace(/^export /, "");
    })
    .join("\n");
  const transformed = await transform(
    helpers + "\n" + renderer.slice(begin, end),
    {
      loader: "ts",
      format: "cjs",
    },
  );
  const fns = runInNewContext(
    `${transformed.code}
({
  select: selectCloudMarchPipeline,
  progressive: cloudProgressiveStartupRequested,
});`,
    {
      ...(await import(
        pathToFileURL(
          path.join(root, WEBGPU_DIR, "WebGPUCloudMarchFeatures.ts"),
        ).href
      )),
      WebGPUShaderModuleCache: class {
        getOrCreate(sourceId, source, lo, label, salt, hi) {
          return { hi };
        }
      },
      performance: globalThis.performance,
      ShaderDefineHi: shaderDefines.ShaderDefineHi,
      ShaderSourceId: shaderDefines.ShaderSourceId,
      ShaderDefineExt: shaderDefines.ShaderDefineExt,
      ShaderDefineExt2: shaderDefines.ShaderDefineExt2,
      CLOUD_QF_HIGH_PRECISION: live.CLOUD_QF_HIGH_PRECISION,
      CLOUD_QF_PLANET_DENSITY: live.CLOUD_QF_PLANET_DENSITY,
      CLOUD_QF_NOISE_BAKED,
      CLOUD_QF_MULTI_DECK,
      CLOUD_MARCH_EMIT_DEFINES_HI:
        shaderDefines.ShaderDefineHi.CLOUD_MARCH_EMIT_RECONSTRUCTION,
      CLOUD_MARCH_EMITTED_FORMAT: "rg32float",
      PROCEDURAL_CLOUDS_SOURCE: "fixture",
      CLOUD_TEMPORAL_RESET_RESOURCE: 8,
    },
  );
  const requested = [];
  const pending = new Map();
  const cache = {
    uniformData: new Float32Array(176),
    bindGroupLayout: {},
    marchPipelines: new Map(),
    marchRequestGuard: new WebGPUPipelineRequestGuard(),
    marchModules: null,
    marchPipelineLayout: null,
    startupPreviewDrawn: false,
    usingStartupPreview: false,
    temporalHistoryPendingResetReasons: 0,
  };
  const context = {
    _device: { createPipelineLayout: () => ({}) },
    _cloudCache: cache,
    webgpuPipelineCache: {
      getPipelineSync: () => undefined,
      getPipeline: (descriptor) => {
        requested.push(descriptor.definesHi);
        return new Promise((resolve) => {
          pending.set(descriptor.definesHi, resolve);
        });
      },
    },
  };
  return {
    ...fns,
    cache,
    context,
    requested,
    pending,
    previewBit: shaderDefines.ShaderDefineHi.CLOUD_LIGHTING_PREVIEW,
  };
}

/**
 * The default configuration draws no cloud frame while a startup pipeline is
 * pending: the collection's default configuration, and one that omits the
 * field, select nothing until the final march pipeline is ready, and the
 * preview recipe is never requested. The round-5 default drew the preview
 * pipeline as soon as it resolved, while the final pipeline was still
 * compiling: the frame the Edge leg captured with a black band below the
 * horizon.
 *
 * @param {Function} VolumetricsClass The class under test (live or a mutant).
 * @param {string} renderer Renderer source (live or a mutant).
 */
async function assertDefaultDrawsNoPendingFrame(VolumetricsClass, renderer) {
  const calls = [
    ...stripComments(renderer).matchAll(
      /selectCloudMarchPipeline\(\s*context,\s*cache,\s*marchFormat,\s*([^,]+),/g,
    ),
  ];
  assert.equal(calls.length, 1, "one per-frame selection call");
  assert.equal(
    calls[0][1].trim(),
    "cloudProgressiveStartupRequested(config)",
    "the per-frame selection reads the predicate with the frame's config",
  );
  const collectionConfig = collectionResolver().call({
    volumetric: new VolumetricsClass(),
    _cloudType: VolumetricsClass.DEFAULT_CLOUD_TYPE,
  });
  for (const [label, config] of [
    ["the collection's default configuration", collectionConfig],
    ["a configuration without the field", {}],
  ]) {
    const h = await loadStartupSelection(renderer);
    const progressive = h.progressive(config);
    // Exactly what a drawn frame records in the renderer.
    const frame = () => {
      const pipeline = h.select(h.context, h.cache, "rgba16float", progressive);
      if (pipeline) {
        h.cache.startupPreviewDrawn ||= h.cache.usingStartupPreview;
      }
      return pipeline;
    };
    for (let i = 0; i < 4; i++) {
      assert.equal(frame(), null, `${label}: a cloud frame was drawn`);
    }
    // Every compile but the final march lands; the final stays pending.
    for (const [bits, resolve] of h.pending) {
      if (bits !== 0) {
        resolve({ bits });
      }
    }
    await Promise.resolve();
    for (let i = 0; i < 4; i++) {
      assert.equal(
        frame(),
        null,
        `${label}: a cloud frame was drawn while the final pipeline was pending`,
      );
    }
    assert.equal(h.cache.usingStartupPreview, false, `${label}: preview`);
    assert.deepEqual(h.requested, [0], `${label}: only the final recipe`);
    const final = { final: true };
    h.pending.get(0)(final);
    await Promise.resolve();
    assert.equal(frame(), final, `${label}: the final pipeline draws`);
    assert.equal(progressive, false, `${label}: progressive startup is off`);
  }
}

test("the default configuration draws no cloud frame while a startup pipeline is pending", async () => {
  await assertDefaultDrawsNoPendingFrame(CloudVolumetrics, rendererSource);
});

test("MUTANT j: the round-5 public default (progressive startup on) is caught", async () => {
  await withApiMutant(
    (source) =>
      replaceOnce(
        source,
        "options.cloudProgressiveStartup ?? false",
        "options.cloudProgressiveStartup ?? true",
      ),
    async (Mutant) => {
      await assert.rejects(
        () => assertDefaultDrawsNoPendingFrame(Mutant, rendererSource),
        assert.AssertionError,
        "the check survived a default that draws the preview frame",
      );
    },
  );
});

test("MUTANT k: the renderer predicate restored to the round-5 `!== false` is caught", async () => {
  await assert.rejects(
    () =>
      assertDefaultDrawsNoPendingFrame(
        CloudVolumetrics,
        replaceOnce(
          rendererSource,
          "return config.cloudProgressiveStartup === true;",
          "return config.cloudProgressiveStartup !== false;",
        ),
      ),
    assert.AssertionError,
    "the check survived a renderer that treats a missing field as on",
  );
});

test("MUTANT l: the per-frame selection made to bypass the predicate is caught", async () => {
  await assert.rejects(
    () =>
      assertDefaultDrawsNoPendingFrame(
        CloudVolumetrics,
        replaceOnce(
          rendererSource,
          "      marchFormat,\n      cloudProgressiveStartupRequested(config),\n",
          "      marchFormat,\n      true || cloudProgressiveStartupRequested(config),\n",
        ),
      ),
    assert.AssertionError,
    "the check survived a selection call that never reaches the predicate",
  );
});

test("MUTANT h: the validated accessor made non-enumerable is dropped by the forwarding, and the check sees it", async () => {
  await withApiMutant(
    (source) =>
      replaceOnce(
        source,
        "cloudProgressiveStartup: {\n        enumerable: true,",
        "cloudProgressiveStartup: {\n        enumerable: false,",
      ),
    (Mutant) => {
      assert.throws(
        () => assertDialsForward(Mutant),
        assert.AssertionError,
        "the forwarding check survived a non-enumerable accessor",
      );
    },
  );
});

test("MUTANT i: the experimental namespace made enumerable leaks a nested key, and the check sees it", async () => {
  await withApiMutant(
    (source) =>
      replaceOnce(
        source,
        "value: experimental,\n      enumerable: false,",
        "value: experimental,\n      enumerable: true,",
      ),
    (Mutant) => {
      assert.throws(
        () => assertDialsForward(Mutant),
        assert.AssertionError,
        "the forwarding check survived an enumerable namespace",
      );
    },
  );
});

test("cloudDistantDensityMoments is an experimental validated accessor that reaches the configuration flat", () => {
  assertExperimentalBooleanDial("cloudDistantDensityMoments");
  const instance = new CloudVolumetrics({
    experimental: { cloudDistantDensityMoments: true },
  });
  const config = collectionResolver().call({
    volumetric: instance,
    _cloudType: CloudVolumetrics.DEFAULT_CLOUD_TYPE,
  });
  assert.equal(config.cloudDistantDensityMoments, true);
});

test("MUTANT j: the collection's experimental spread removed drops the experimental dials, and the check sees it", () => {
  const resolver = collectionResolver((text) =>
    replaceOnce(text, "      ...this.volumetric.experimental,\n", ""),
  );
  assert.throws(
    () => assertDialsForward(CloudVolumetrics, resolver),
    assert.AssertionError,
    "the forwarding check survived a dropped experimental spread",
  );
});

test("cloudWeatherSeed is an own enumerable validated accessor taking a string or a finite number", () => {
  const instance = new CloudVolumetrics();
  const descriptor = Object.getOwnPropertyDescriptor(
    instance,
    "cloudWeatherSeed",
  );
  assert.equal(typeof descriptor?.get, "function", "an accessor");
  assert.equal(descriptor.enumerable, true, "enumerable");
  assert.equal(
    Object.getOwnPropertyDescriptor(
      CloudVolumetrics.prototype,
      "cloudWeatherSeed",
    ),
    undefined,
    "no prototype twin a spread would skip",
  );
  assert.equal(instance.cloudWeatherSeed, 1, "the default");
  for (const bad of [Number.NaN, Infinity, null, {}, true]) {
    assert.throws(
      () => {
        instance.cloudWeatherSeed = bad;
      },
      (error) => error?.name === "DeveloperError",
      `${String(bad)} is rejected when set`,
    );
  }
  assert.equal(instance.cloudWeatherSeed, 1, "a rejected set is not stored");
  instance.cloudWeatherSeed = "shared-key";
  assert.equal(instance.cloudWeatherSeed, "shared-key");
  instance.cloudWeatherSeed = 7;
  assert.equal(instance.cloudWeatherSeed, 7);
  assert.equal(
    new CloudVolumetrics({ cloudWeatherSeed: "a" }).cloudWeatherSeed,
    "a",
  );
  assert.throws(
    () => new CloudVolumetrics({ cloudWeatherSeed: Number.NaN }),
    (error) => error?.name === "DeveloperError",
    "the constructor validates through the same setter",
  );
});

test("cloudGeographicWind is an own enumerable validated accessor that rejects a non-boolean", () => {
  const instance = new CloudVolumetrics();
  const descriptor = Object.getOwnPropertyDescriptor(
    instance,
    "cloudGeographicWind",
  );
  assert.equal(typeof descriptor?.get, "function", "an accessor");
  assert.equal(descriptor.enumerable, true, "enumerable");
  assert.equal(
    Object.getOwnPropertyDescriptor(
      CloudVolumetrics.prototype,
      "cloudGeographicWind",
    ),
    undefined,
    "no prototype twin a spread would skip",
  );
  assert.equal(instance.cloudGeographicWind, false, "the default");
  assert.throws(
    () => {
      instance.cloudGeographicWind = "true";
    },
    (error) => error?.name === "DeveloperError",
    "a non-boolean is rejected when set",
  );
  assert.equal(
    instance.cloudGeographicWind,
    false,
    "a rejected set is not stored",
  );
  instance.cloudGeographicWind = true;
  assert.equal(instance.cloudGeographicWind, true);
  assert.throws(
    () => new CloudVolumetrics({ cloudGeographicWind: 1 }),
    (error) => error?.name === "DeveloperError",
    "the constructor validates through the same setter",
  );
});

test("cloudReusePrimaryIntegral is an experimental validated accessor that reaches the configuration flat", () => {
  assertExperimentalBooleanDial("cloudReusePrimaryIntegral");
  const instance = new CloudVolumetrics({
    experimental: { cloudReusePrimaryIntegral: true },
  });
  const config = collectionResolver().call({
    volumetric: instance,
    _cloudType: CloudVolumetrics.DEFAULT_CLOUD_TYPE,
  });
  assert.equal(config.cloudReusePrimaryIntegral, true);
  assert.equal(config.cloudDistantDensityMoments, false);
});
