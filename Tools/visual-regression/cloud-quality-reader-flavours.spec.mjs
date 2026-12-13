// cloud-quality-reader-flavours.spec.mjs - the fixed-quality cloud fragment reader gives the same code in both build flavours.
// @purpose Proves that the runtime substitution of the packed cloud quality read (`u32(cloud.qualityFlags)`) yields the same compiled code whether the shader text arrives with its comments (unminified build) or without them (minified build), at both places the substitution is written.
// @status ACTIVE
//
// A runtime reader of shader text must answer the same in both build flavours:
// the minified flavour has every comment stripped (`wgslModuleContents(text,
// true)` in `scripts/build.js`), so a reader that skips comments by pattern
// can hide a read in one flavour and substitute it in the other. The class is
// "a comment shape around or inside a quality read", and the table below
// enumerates its cases; one loop asserts every case at both sites.
//
// The two sites are driven through the engine's own code, bundled with
// `lib/engine-stub-bundler.mjs`: `fixedCloudQualitySource` in
// `WebGPUCloudScalarZeroMarch.ts`, reached through `prepareCloudMarchVariant`
// in `WebGPUCloudMarchPipelines.ts`, and the inline substitution
// `prepareCloudMarchVariant` falls back to when that function is absent. The
// shader module cache is replaced by a recorder, so the assertion reads the
// exact text handed to shader-module creation.

import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { wgslModuleContents } from "../../scripts/build.js";
import { bundle } from "./lib/engine-stub-bundler.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");
const rendererDir = path.join(
  repoRoot,
  "packages/engine/Source/Renderer/WebGPU",
);
const shaderRoot = path.join(repoRoot, "packages/engine/Source/Shaders/WebGPU");
const pipelinesPath = path.join(rendererDir, "WebGPUCloudMarchPipelines.ts");

const NEEDLE = "u32(cloud.qualityFlags)";
const FLAGS = 13615;
const LITERAL = `${FLAGS}u`;

// Each case: a shader text and how many quality reads its CODE holds (what
// remains once comments are stripped). The substitution must replace exactly
// those, and the two flavours must compile to the same code.
const CASES = [
  {
    name: "an ordinary read",
    text: "let q = u32(cloud.qualityFlags);\n",
    codeReads: 1,
  },
  {
    name: "a read after a block comment that holds a line-comment opener",
    text: "let q = /* a // b */ u32(cloud.qualityFlags);\n",
    codeReads: 1,
  },
  {
    name: "a read after a block comment that holds `//`, at line start",
    text: "/* a // b */ u32(cloud.qualityFlags)\n",
    codeReads: 1,
  },
  {
    name: "a read after a multi-line block comment whose last line holds `//`",
    text: "/* a\n   // b */ let q = u32(cloud.qualityFlags);\n",
    codeReads: 1,
  },
  {
    name: "two reads on one line around a block comment that holds `//`",
    text: "let q = u32(cloud.qualityFlags) /* // */ & u32(cloud.qualityFlags);\n",
    codeReads: 2,
  },
  {
    name: "a read inside a line comment",
    text: "let q = 1u; // was u32(cloud.qualityFlags)\n",
    codeReads: 0,
  },
  {
    name: "a read inside a block comment",
    text: "let q = /* u32(cloud.qualityFlags) */ 1u;\n",
    codeReads: 0,
  },
  {
    name: "a read split by a block comment",
    text: "let q = u32(cloud./* c */qualityFlags);\n",
    codeReads: 0,
  },
  {
    name: "a read after a line comment that holds a URL",
    text: "// see https://example.invalid/a\nlet q = u32(cloud.qualityFlags);\n",
    codeReads: 1,
  },
  {
    name: "a read on a pragma line the stripper keeps",
    text: "//>> u32(cloud.qualityFlags)\nlet q = 1u;\n",
    codeReads: 1,
  },
  {
    name: "CRLF line endings around a block comment that holds `//`",
    text: "let q = /* a // b */ u32(cloud.qualityFlags);\r\nlet r = u32(cloud.qualityFlags);\r\n",
    codeReads: 2,
  },
];

/** The text the GPU compiles from a flavour: comments stripped, as the minified build strips them. */
function codeOf(text) {
  return wgslModuleContents(text, true);
}

function count(text, needle) {
  return text.split(needle).length - 1;
}

/**
 * Asserts the flavour law for one reader on one shader text: both flavours,
 * after the substitution, compile to the same code, and that code holds the
 * literal in place of every read and no read.
 */
function assertFlavourLaw(reader, text, codeReads, label) {
  const unminified = text;
  const minified = wgslModuleContents(text, true);
  const fromUnminified = codeOf(reader(unminified));
  const fromMinified = codeOf(reader(minified));
  assert.equal(
    fromUnminified,
    fromMinified,
    `${label}: the two build flavours compile to different code`,
  );
  assert.equal(
    count(fromMinified, NEEDLE),
    0,
    `${label}: a quality read survives the substitution`,
  );
  assert.equal(
    count(fromMinified, LITERAL) - count(codeOf(text), LITERAL),
    codeReads,
    `${label}: the substitution replaced a different number of reads`,
  );
}

function shaderPaths(dir = shaderRoot) {
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...shaderPaths(full));
    } else if (entry.name.endsWith(".wgsl")) {
      found.push(full);
    }
  }
  return found;
}

const MODULE_CACHE_RECORDER = [
  "export class WebGPUShaderModuleCache {",
  "  getOrCreate(id, source) {",
  "    globalThis.__cloudQualityReaderSources.push(source);",
  "    return { recorded: true };",
  "  }",
  "}",
].join("\n");

// The march module without `fixedCloudQualitySource`, so the pipeline module
// takes its inline substitution.
const SCALAR_ZERO_WITHOUT_READER = [
  "export const fixedCloudQualitySource = undefined;",
  "export const reserveCloudMarchUpgrade = undefined;",
].join("\n");

async function loadPipelines(withoutReader) {
  return bundle({
    path: pipelinesPath,
    source: readFileSync(pipelinesPath, "utf8").split("\r\n").join("\n"),
    real: ["WebGPUCloudScalarZeroMarch", "WebGPUShaderDefines"],
    stubSources: {
      "./WebGPUShaderModuleCache.js": MODULE_CACHE_RECORDER,
      ...(withoutReader
        ? { "./WebGPUCloudScalarZeroMarch.js": SCALAR_ZERO_WITHOUT_READER }
        : {}),
    },
  });
}

/** The text `prepareCloudMarchVariant` hands to shader-module creation for a fixed-quality fragment. */
function readerThrough(prepareCloudMarchVariant) {
  return (source) => {
    const sources = [];
    globalThis.__cloudQualityReaderSources = sources;
    const context = { _device: {}, webgpuPipelineCache: {} };
    const cache = {
      bindGroupLayout: {},
      marchModules: null,
      // Every key is already resident, so the call stops after the module.
      marchPipelines: { get: () => ({}), has: () => true, set() {} },
      marchPipelineLayout: null,
      marchRequestGuard: {},
    };
    const prepared = prepareCloudMarchVariant(
      context,
      cache,
      source,
      { format: "rgba16float", definesHi: 0 },
      "rgba16float",
      false,
      false,
      false,
      { vertex: {}, flags: FLAGS },
    );
    assert.ok(prepared, "prepareCloudMarchVariant returned nothing");
    assert.equal(sources.length, 1, "expected one shader module request");
    return sources[0];
  };
}

const SITES = [
  {
    name: "fixedCloudQualitySource",
    load: async () => {
      const module = await loadPipelines(false);
      return readerThrough(module.prepareCloudMarchVariant);
    },
  },
  {
    name: "the inline substitution of prepareCloudMarchVariant",
    load: async () => {
      const module = await loadPipelines(true);
      return readerThrough(module.prepareCloudMarchVariant);
    },
  },
];

test.after(() => {
  delete globalThis.__cloudQualityReaderSources;
});

for (const site of SITES) {
  test(`${site.name}: every comment shape gives the same code in both build flavours`, async () => {
    const reader = await site.load();
    const failures = [];
    for (const row of CASES) {
      try {
        assertFlavourLaw(reader, row.text, row.codeReads, row.name);
      } catch (error) {
        failures.push(error.message.split("\n")[0]);
      }
    }
    assert.deepEqual(failures, []);
  });

  test(`${site.name}: every shader of the tree gives the same code in both build flavours`, async () => {
    const reader = await site.load();
    const paths = shaderPaths();
    assert.ok(paths.length > 100, "the shader corpus was not found");
    const failures = [];
    let reads = 0;
    for (const file of paths) {
      const text = readFileSync(file, "utf8");
      const codeReads = count(codeOf(text), NEEDLE);
      reads += codeReads;
      try {
        assertFlavourLaw(
          reader,
          text,
          codeReads,
          path.relative(shaderRoot, file).split(path.sep).join("/"),
        );
      } catch (error) {
        failures.push(error.message.split("\n")[0]);
      }
    }
    assert.deepEqual(failures, []);
    assert.ok(reads > 0, "no shader of the tree holds a quality read");
  });
}

test("negative control: a reader that skips line comments by pattern breaks the law", () => {
  const commentSkipping = (source) =>
    source.replace(/\/\/[^\n]*|u32\(cloud\.qualityFlags\)/g, (token) =>
      token.startsWith("//") ? token : LITERAL,
    );
  const broken = CASES.filter((row) => {
    try {
      assertFlavourLaw(commentSkipping, row.text, row.codeReads, row.name);
      return false;
    } catch {
      return true;
    }
  }).map((row) => row.name);
  assert.ok(
    broken.includes(
      "a read after a block comment that holds a line-comment opener",
    ),
    `the table no longer catches the comment-skipping reader: ${broken.join("; ")}`,
  );
});

test("negative control: a reader that substitutes nothing breaks the law", () => {
  const identity = (source) => source;
  assert.throws(() =>
    assertFlavourLaw(identity, CASES[0].text, CASES[0].codeReads, "identity"),
  );
});
