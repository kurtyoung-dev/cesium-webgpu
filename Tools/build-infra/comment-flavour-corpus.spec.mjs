// comment-flavour-corpus.spec.mjs — every tracked shader and script agrees with the transforms that read its comments.
// @purpose Whole-corpus agreement between the source and the comment-reading transforms: minify-time WGSL strip vs the scanner, runtime GLSL doc-comment strip (no throw, same code, same czm_ set), no release-pragma anchor inside prose or inside a generated shader module, and a census of the engine code that reads shader source text, pinned to its classification.
// @status ACTIVE
//
// WHAT THIS GUARDS. Three transforms read comment TEXT, and each can make one
// build flavour ship something the source does not say:
//
//   - the minify-time WGSL strip does not nest block comments, while WGSL and
//     the comment scanner do, so a nested or glob-bearing block comment leaves
//     its tail in the minified module as code;
//   - the runtime GLSL strip in `ShaderSource` throws on a one-line `/** */`,
//     swallows the next function when a `//` sits on a doc block's closing
//     line, and harvests `czm_` dependencies from single-star comments it
//     leaves in place;
//   - the release pragma strip has no line anchor, so prose that quotes
//     `//>>includeStart('debug', pragmas.debug)` opens a strip region, in a
//     script or in the module the build generates from a shader.
//
// Scene and renderer code also reads shader source text directly. The census
// test pins every such reader that matches tracked shader text to its
// classification in `Tools/c16/lib/shader-text-readers.mjs`, so a reader that
// is added, moved or respelled fails here until it is classified. A second
// census pins every `RegExp(...)` call under the same directories to its
// classification there, because a regex built at runtime is invisible to the
// literal harvest; while one is unclassified the gate refuses every shader
// comment edit, and this census names it.
//
// Every tracked file in the shipping trees is checked with the same views
// the comment-only gate applies to an edited file (`Tools/c16/lib/flavour-views.mjs`),
// so a file that already disagrees is found here rather than at the next
// comment edit. Each corpus test also injects the defect it guards into a real
// file and requires the check to report it, so a check that has gone blind
// fails instead of reading as a clean corpus.
//
// WHY `git ls-files`. The shipping trees also hold gitignored build output
// when a build has run; "tracked" keeps the corpus the same on a built and an
// unbuilt checkout.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { build } from "esbuild";

import {
  engineShaderPath,
  readEngineShader,
} from "../visual-regression/lib/engine-shader-source.mjs";
import {
  flavourForPath,
  flavourProblems,
  prosePragmaAnchors,
  shaderReaderProblems,
} from "../c16/lib/flavour-views.mjs";
import {
  READER_USES,
  RUNTIME_REGEX_USES,
  readerModelGaps,
  readerSpans,
  runtimeRegexSites,
  shaderTextReaders,
  readerElements,
} from "../c16/lib/shader-text-readers.mjs";

let ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
while (!existsSync(path.join(ROOT, "CLAUDE.md"))) {
  const parent = path.dirname(ROOT);
  assert.notEqual(
    parent,
    ROOT,
    "corpus must resolve an actual repository root",
  );
  ROOT = parent;
}
const READER_MODULE = fileURLToPath(
  new URL("../c16/lib/shader-text-readers.mjs", import.meta.url),
);
const SHIPPING_TREES = ["packages/engine/Source", "packages/widgets/Source"];

/**
 * Tracked files under the shipping trees that a flavour applies to.
 *
 * @param {string} flavour Flavour name from `flavourForPath`.
 * @returns {string[]} Repo-relative paths.
 */
function trackedFiles(flavour) {
  return execFileSync("git", ["ls-files", "-z", "--", ...SHIPPING_TREES], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 1e9,
  })
    .split("\0")
    .filter((relPath) => relPath !== "" && flavourForPath(relPath) === flavour);
}

/**
 * Every file of a flavour whose view disagrees with its source.
 *
 * @param {string} flavour Flavour name.
 * @param {number} minimum Smallest believable corpus size.
 * @returns {string[]} One line per problem.
 */
function corpusProblems(flavour, minimum) {
  const files = trackedFiles(flavour);
  assert.ok(
    files.length >= minimum,
    `expected at least ${minimum} tracked ${flavour} files, found ${files.length}`,
  );
  const problems = [];
  for (const relPath of files) {
    const source = readFileSync(path.join(ROOT, relPath), "utf8");
    for (const problem of flavourProblems(source, relPath)) {
      problems.push(`${relPath}: ${problem.detail}`);
    }
  }
  return problems;
}

/**
 * A tracked file's text, line endings folded to LF.
 *
 * @param {string} relPath Repo-relative path.
 * @returns {string} File text.
 */
function readTracked(relPath) {
  return readFileSync(
    relPath === "Tools/c16/lib/shader-text-readers.mjs"
      ? READER_MODULE
      : path.join(ROOT, relPath),
    "utf8",
  ).replace(/\r\n/g, "\n");
}

test("every tracked WGSL file reads the same to the minify strip and the scanner", () => {
  assert.deepEqual(corpusProblems("wgsl-minify", 300), []);

  const relPath = path
    .relative(ROOT, engineShaderPath("Shaders/WebGPU/Globe/GlobeTerrain.wgsl"))
    .split(path.sep)
    .join("/");
  const source = readEngineShader("Shaders/WebGPU/Globe/GlobeTerrain.wgsl");
  assert.deepEqual(flavourProblems(source, relPath), [], "control");
  const injected = `/* Shaders under Shaders/WebGPU/**/*.wgsl only. */\n${source}`;
  assert.match(
    flavourProblems(injected, relPath)[0]?.detail ?? "",
    /nested block comment\(s\) at line\(s\) 1\b/,
    "a nested block comment injected into a real shader must be reported",
  );
});

test("every tracked GLSL file survives the runtime comment strip unchanged", () => {
  assert.deepEqual(corpusProblems("glsl-runtime", 300), []);

  const relPath =
    "packages/engine/Source/Shaders/Builtin/Functions/getSkyAtmosphereLightDirection.glsl";
  const source = readTracked(relPath);
  assert.deepEqual(flavourProblems(source, relPath), [], "control");
  assert.ok(
    source.startsWith("/**"),
    "the builtin no longer opens with a doc block; pick another subject",
  );
  const demoted = `/*${source.slice(3)}`;
  assert.match(
    flavourProblems(demoted, relPath)
      .map((problem) => problem.detail)
      .join("; "),
    /gained \[czm_/,
    "a doc block demoted to /* must surface its czm_ names as dependencies",
  );
  const oneLine = `/** One line. */\n${source}`;
  assert.match(
    flavourProblems(oneLine, relPath)[0]?.detail ?? "",
    /throws/,
    "a one-line doc block must be reported as a throw",
  );
});

test("no tracked script opens or closes a release strip region from prose", () => {
  assert.deepEqual(corpusProblems("release-pragma", 1000), []);

  const relPath = "packages/engine/Source/Renderer/WebGPU/WebGPUContext.ts";
  const source = readTracked(relPath);
  const pair = "//>>includeStart('debug', pragmas.debug);";
  const at = source.indexOf(pair);
  assert.ok(at > 0, "the subject no longer carries a debug pragma pair");
  assert.deepEqual(prosePragmaAnchors(source), [], "control");
  const lineStart = source.lastIndexOf("\n", at) + 1;
  const injected = `${source.slice(0, lineStart)}// Kept outside \`${pair}\` on purpose.\n${source.slice(lineStart)}`;
  const anchors = prosePragmaAnchors(injected);
  assert.equal(anchors.length, 1, JSON.stringify(anchors));
  assert.equal(anchors[0].anchor, "start");
});

test("no generated shader module is cut by the release strip", () => {
  // The two corpus tests above already run this check on every tracked
  // shader; this one proves it can see a real file's module being cut.
  const relPath =
    "packages/engine/Source/Shaders/Builtin/Functions/RGBToXYZ.glsl";
  const source = readTracked(relPath);
  assert.deepEqual(flavourProblems(source, relPath), [], "control");
  const injected = `// Quoting \`//>>includeStart('debug', pragmas.debug)\` here.\n${source}// Closed by \`//>>includeEnd('debug')\`.\n`;
  assert.match(
    flavourProblems(injected, relPath)[0]?.detail ?? "",
    /release strip removes text from the generated unminified shader module/,
  );
});

/**
 * Harvested readers that match at least one tracked shader, by key, and the
 * table's keys that none of them carries.
 *
 * @param {{shaderTextReaders: Function, readerSpans: Function, READER_USES: object}} readers
 *   The reader module.
 * @returns {{unclassified: string[], stale: string[]}} Mismatches.
 */
function censusMismatch(readers) {
  const shaders = execFileSync(
    "git",
    ["ls-files", "-z", "--", "packages/engine/Source"],
    { cwd: ROOT, encoding: "utf8", maxBuffer: 1e9 },
  )
    .split("\0")
    .filter((relPath) => /\.(?:glsl|wgsl)$/.test(relPath))
    .map((relPath) => readTracked(relPath));
  assert.ok(shaders.length >= 600, `found ${shaders.length} tracked shaders`);
  const reading = readers
    .shaderTextReaders()
    .filter((reader) => !reader.unharvested)
    .filter((reader) =>
      shaders.some((text) => readers.readerSpans(reader, text).length > 0),
    )
    .map((reader) => reader.key);
  const table = Object.keys(readers.READER_USES);
  return {
    unclassified: reading.filter((key) => !table.includes(key)),
    stale: table.filter((key) => !reading.includes(key)),
  };
}

test("every engine reader of shader text is classified, and the table names no other", async () => {
  assert.deepEqual(
    censusMismatch({ shaderTextReaders, readerSpans, READER_USES }),
    { unclassified: [], stale: [] },
    "a reader was added, moved or respelled: classify it in shader-text-readers.mjs",
  );
  for (const [key, entry] of Object.entries(READER_USES)) {
    if (entry.use === "exempt") {
      assert.ok(entry.reason?.length > 0, `${key} is exempt without a reason`);
    }
  }
  const known = shaderTextReaders().filter(
    (reader) => READER_USES[reader.key] !== undefined,
  );
  for (const reader of known) {
    if (reader.use === "rewrites") {
      assert.ok(
        reader.matcher.global && !reader.perLine,
        `${reader.key} rewrites in place but is not a global replace pattern`,
      );
    }
  }

  // A reader dropped from the table must surface as unclassified.
  const modulePath = READER_MODULE;
  const row = '  ["Scene/BatchTable.js", "void main", "decides"],\n';
  const source = readTracked("Tools/c16/lib/shader-text-readers.mjs");
  assert.equal(source.split(row).length, 2, "the BatchTable row moved");
  const mutated = source
    .replace(row, "")
    .replace(
      /from "(\.{1,2}\/[^"]+)"/g,
      (_, specifier) =>
        `from "${pathToFileURL(path.resolve(path.dirname(modulePath), specifier)).href}"`,
    )
    .replaceAll(
      "import.meta.url",
      JSON.stringify(pathToFileURL(modulePath).href),
    );
  const mutant = await import(
    `data:text/javascript;base64,${Buffer.from(mutated, "utf8").toString("base64")}`
  );
  assert.deepEqual(censusMismatch(mutant), {
    unclassified: ['Scene/BatchTable.js|"void main"'],
    stale: [],
  });
});

/**
 * A real shader with one line of prose added above its first line, checked by
 * the shader-text readers against the unedited file.
 *
 * @param {string} relPath Repo-relative shader path.
 * @param {string} prose The comment line to add.
 * @returns {string} The first problem's detail, or "".
 */
function readerDetailForProse(relPath, prose) {
  const language = relPath.endsWith(".wgsl") ? "wgsl" : "glsl";
  const source = readTracked(relPath);
  assert.deepEqual(
    shaderReaderProblems(source, source, language),
    [],
    `control: ${relPath}`,
  );
  return (
    shaderReaderProblems(source, `${prose}\n${source}`, language)[0]?.detail ??
    ""
  );
}

test("prose that spells out what a shader-text reader matches is caught in real shaders", () => {
  assert.match(
    readerDetailForProse(
      "packages/engine/Source/Shaders/Appearances/PerInstanceColorAppearanceVS.glsl",
      "// Per-instance colour: void main forwards each instance's colour and eye-space normal.",
    ),
    /Scene\/BatchTable\.js\|"void main".*matches 1 time\(s\) in the old text and 2 in the new/,
  );
  assert.match(
    readerDetailForProse(
      "packages/engine/Source/Shaders/Appearances/PerInstanceColorAppearanceFS.glsl",
      "// One colour target: this writes out_FragColor, not out_FragData.",
    ),
    /Scene\/DerivedCommand\.js\|"out_FragData".*matches 0 time\(s\) in the old text and 1 in the new/,
  );
  assert.match(
    readerDetailForProse(
      "packages/engine/Source/Shaders/WebGPU/Compute/EnvCubeMipDownsample.wgsl",
      "// Format-agnostic: dstTex is declared texture_storage_2d_array<rgba16float, write>",
    ),
    /texture_storage_2d_array<rgba16float, write>.*matches 1 time\(s\) in the old text and 2 in the new/,
  );

  const pointMaterial =
    "packages/engine/Source/Shaders/WebGPU/Collections/BufferPointMaterial.wgsl";
  const points = readTracked(pointMaterial);
  const importLine = points.match(/^[ \t]*#import\s+\w+\s*;?/m)?.[0];
  assert.ok(importLine !== undefined, "the subject no longer imports a chunk");
  assert.match(
    shaderReaderProblems(
      points,
      `/* Point material.\n${importLine.trim()}\n*/\n${points}`,
      "wgsl",
    )[0]?.detail ?? "",
    /WebGPUBufferPrimitiveRenderer\.ts.*matches \d+ time\(s\) in the old text and \d+ in the new/,
  );

  const relPath =
    "packages/engine/Source/Shaders/WebGPU/Compute/FrustumCull.wgsl";
  const source = readTracked(relPath);
  const prose = "// `// __SUBGROUP_BLOCK_*__` text still inside the line.";
  assert.ok(source.includes(prose), "the subject's prose line moved");
  const spelled = source.replace(
    prose,
    "// `// __SUBGROUP_BLOCK_START__` / `// __SUBGROUP_BLOCK_END__` text still\n// inside the line.",
  );
  assert.match(
    shaderReaderProblems(source, spelled, "wgsl")[0]?.detail ?? "",
    /__SUBGROUP_BLOCK_START__.*matches 1 time\(s\) in the old text and 2 in the new/,
  );
  const sentinelSites = shaderTextReaders().filter((reader) =>
    reader.key.includes("__SUBGROUP_BLOCK_START__"),
  );
  assert.equal(sentinelSites.length, 7, JSON.stringify(sentinelSites));
});

test("every runtime-built regex in the reader roots is classified, and the model is complete", () => {
  const sites = runtimeRegexSites().map((site) => site.key);
  const table = Object.keys(RUNTIME_REGEX_USES);
  assert.deepEqual(
    {
      unclassified: sites.filter((key) => !table.includes(key)),
      stale: table.filter((key) => !sites.includes(key)),
    },
    { unclassified: [], stale: [] },
    "a RegExp(...) call was added, moved or changed: classify it in shader-text-readers.mjs RUNTIME_REGEX_TABLE",
  );
  assert.deepEqual(readerModelGaps(), []);
});

/**
 * The first shader-text reader problem after one exact edit of a real shader.
 *
 * @param {string} relPath Repo-relative shader path.
 * @param {string} anchor Text that occurs once in the shader.
 * @param {string} replacement Its replacement.
 * @returns {string} Every problem's detail, joined.
 */
function readerDetailForEdit(relPath, anchor, replacement) {
  const language = relPath.endsWith(".wgsl") ? "wgsl" : "glsl";
  const source = readTracked(relPath);
  assert.equal(
    source.split(anchor).length,
    2,
    `the anchor moved in ${relPath}`,
  );
  assert.deepEqual(shaderReaderProblems(source, source, language), []);
  return shaderReaderProblems(
    source,
    source.replace(anchor, replacement),
    language,
  )
    .map((problem) => problem.detail)
    .join("; ");
}

test("prose that a runtime-built or array-needle reader reads is caught in real shaders", () => {
  const imageWidth = "    float imageWidth = float(imageDimensions.x);\n";
  assert.match(
    readerDetailForEdit(
      "packages/engine/Source/Shaders/Materials/BumpMapMaterial.glsl",
      imageWidth,
      "    // imageDimensions is not declared above: Material.js prepends\n    // `uniform ivec3 imageDimensions;` because WebGL cannot query a texture's size.\n" +
        imageWidth,
    ),
    /unharvested:material-uniform-declaration.*matches \d+ time\(s\) in the old text and \d+ in the new/,
  );
  assert.match(
    readerDetailForEdit(
      "packages/engine/Source/Shaders/Appearances/PerInstanceFlatColorAppearanceFS.glsl",
      "in vec4 v_color;\n",
      "// Flat shading: this shader declares no v_positionEC varying, so a shadow receiver\n// reconstructs the eye-space position from depth.\nin vec4 v_color;\n",
    ),
    /unharvested:shader-source-position-varying.*matches 0 time\(s\) in the old text and 1 in the new/,
  );
  const lit =
    "packages/engine/Source/Shaders/WebGPU/Primitive/PrimitiveMatColorLit.wgsl";
  assert.match(
    readerDetailForEdit(
      lit,
      "@fragment\nfn fragmentMain(",
      "@fragment\n// Lit output: the shaded colour and the packed normal and roughness.\nfn fragmentMain(",
    ),
    /unharvested:oit-entry \(.*matches 1 time\(s\) in the old text and 0 in the new/,
  );
  assert.match(
    readerDetailForEdit(
      lit,
      "struct FragOutput {\n",
      "struct FragOutput {\n    // One entry per render target: {color, normalRoughness}.\n",
    ),
    /unharvested:oit-struct-braces/,
  );
});

test("a comment the minified GLSL module reads differently is caught in a real shader", () => {
  const relPath =
    "packages/engine/Source/Shaders/Builtin/Functions/RGBToXYZ.glsl";
  const source = readTracked(relPath);
  const anchor =
    "    // light. Every non-black input is bit-for-bit unchanged.\n";
  assert.equal(
    source.split(anchor).length,
    2,
    "the subject's prose line moved",
  );
  const backslash = String.fromCharCode(92);
  const diagram = `${anchor}    // In gamut:  /${backslash}\n    //           /  ${backslash}\n`;
  assert.match(
    flavourProblems(source.replace(anchor, diagram), relPath)
      .map((problem) => problem.detail)
      .join("; "),
    /minify-time GLSL comment strip leaves different code/,
  );
});

/**
 * Resolves what a build writes to the source it writes it from, so a bundle of
 * engine modules is the same on a built and an unbuilt checkout: a WGSL module
 * is read from its shader, and `@cesium/core` hands out the one class these
 * modules take from it.
 */
const generatedModulesFromSource = {
  name: "generated-modules-from-source",
  setup(builder) {
    builder.onResolve({ filter: /\/Shaders\/WebGPU\/.*\.js$/ }, (args) => ({
      path: path.resolve(args.resolveDir, args.path.replace(/\.js$/, ".wgsl")),
    }));
    builder.onLoad({ filter: /\.wgsl$/ }, (args) => ({
      contents: readFileSync(args.path, "utf8").replace(/\r\n/g, "\n"),
      loader: "text",
    }));
    builder.onResolve({ filter: /^@cesium\/core$/ }, (args) => ({
      path: args.path,
      namespace: "core-source",
    }));
    builder.onLoad({ filter: /.*/, namespace: "core-source" }, () => ({
      contents:
        'export { default as Queue } from "./packages/core/Source/Queue.js";',
      resolveDir: ROOT,
    }));
  },
};

/**
 * The files of a bundle that git ignores, which are the ones a build writes.
 *
 * @param {object} metafile esbuild's record of the bundle.
 * @returns {string[]} Repo-relative paths.
 */
function generatedInputs(metafile) {
  const ignored = new Set(
    execFileSync(
      "git",
      ["ls-files", "-z", "-o", "-i", "--exclude-standard", "--", "packages"],
      { cwd: ROOT, encoding: "utf8", maxBuffer: 1e9 },
    ).split("\0"),
  );
  const inputs = Object.keys(metafile.inputs);
  assert.ok(
    inputs.some((input) => input.endsWith("WebGPUCloudSpatialProxyProgram.ts")),
    "the record names files as git does",
  );
  return inputs.filter((input) => ignored.has(input));
}

let cloudReaderSerial = 0;
async function cloudReaders(edits = []) {
  const applied = new Set();
  const result = await build({
    absWorkingDir: ROOT,
    metafile: true,
    stdin: {
      resolveDir: ROOT,
      contents: [
        'export { cloudSpatialProxyConsumerSource, cloudSpatialProxyConsumerReflection } from "./packages/engine/Source/Renderer/WebGPU/WebGPUCloudSpatialProxyConsumerProgram.ts";',
        'export { cloudSpatialProxyReflection } from "./packages/engine/Source/Renderer/WebGPU/WebGPUCloudSpatialProxyProgram.ts";',
      ].join("\n"),
    },
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    logLevel: "silent",
    plugins: [
      generatedModulesFromSource,
      {
        name: "actual-cloud-reader-source",
        setup(builder) {
          builder.onLoad(
            { filter: /WebGPUCloudSpatialProxy(?:Consumer)?Program\.ts$/ },
            (args) => {
              let contents = readFileSync(args.path, "utf8").replace(
                /\r\n/g,
                "\n",
              );
              for (const [index, edit] of edits.entries()) {
                if (path.basename(args.path) !== edit.file) continue;
                const before = edit.pattern
                  ? contents.match(edit.pattern)?.[0]
                  : edit.before;
                assert(before, "actual production reader mutation anchor");
                assert.equal(
                  contents.split(before).length - 1,
                  1,
                  "unique actual production reader mutation",
                );
                contents = contents.replace(
                  before,
                  () => edit.after ?? before.replace("if (", "if (false && "),
                );
                applied.add(index);
              }
              return {
                contents,
                loader: "ts",
                resolveDir: path.dirname(args.path),
              };
            },
          );
        },
      },
    ],
  });
  assert.equal(applied.size, edits.length);
  assert.deepEqual(
    generatedInputs(result.metafile),
    [],
    "the bundle reads no file that only a build writes",
  );
  globalThis.GPUShaderStage ??= { FRAGMENT: 2, COMPUTE: 4 };
  return import(
    "data:text/javascript;base64," +
      Buffer.from(
        result.outputFiles[0].text + "\n// " + cloudReaderSerial++,
      ).toString("base64")
  );
}

async function readerModelMutant(before, after) {
  let source = readTracked("Tools/c16/lib/shader-text-readers.mjs");
  assert.equal(
    source.split(before).length - 1,
    1,
    "unique actual reader-model mutation",
  );
  source = source
    .replace(before, () => after)
    .replace(
      /from "(\.{1,2}\/[^\"]+)"/g,
      (_, specifier) =>
        `from "${pathToFileURL(path.resolve(path.dirname(READER_MODULE), specifier)).href}"`,
    )
    .replaceAll(
      "import.meta.url",
      JSON.stringify(pathToFileURL(READER_MODULE).href),
    );
  return import(
    "data:text/javascript;base64," + Buffer.from(source).toString("base64")
  );
}

const RESOURCE_READERS = [
  [
    "cloud-spatial-consumer-resource-use",
    "cloudSpatialProxyConsumerReflection",
  ],
  ["cloud-spatial-producer-resource-use", "cloudSpatialProxyReflection"],
];
function assertResourceReaders(
  api,
  model = { shaderTextReaders, readerSpans, readerElements },
) {
  const text =
    "@group(0) @binding(9) var arbitraryProbe: sampler;\nfn entry() {}\n";
  for (const [id, method] of RESOURCE_READERS) {
    const reader = model
      .shaderTextReaders()
      .find((value) => value.key.endsWith("unharvested:" + id));
    assert(reader, "modelled actual binding-use reader: " + id);
    assert.equal(reader.use, "decides");
    assert.equal(api[method](text).bindings.length, 0, method);
    const mentioned = "// arbitraryProbe\n" + text;
    assert.equal(
      api[method](mentioned).bindings.length,
      1,
      method + " reads comment references",
    );
    assert.deepEqual(model.readerSpans(reader, text), []);
    const spans = model.readerSpans(reader, mentioned);
    assert.equal(spans.length, 1);
    assert.equal(mentioned.slice(...spans[0]), "arbitraryProbe");
    assert.notDeepEqual(
      model.readerElements(reader, text, "wgsl"),
      model.readerElements(reader, mentioned, "wgsl"),
    );
    const unrelated = "// Ordinary prose about lighting.\n" + text;
    assert.equal(api[method](unrelated).bindings.length, 0);
    assert.deepEqual(
      model.readerSpans(reader, unrelated),
      [],
      "unrelated prose is not an all-word reader",
    );
    const joined =
      "@group(0) @binding(9) var shared: sampler;\n// sh@group(0) @binding(10) var removed: sampler;ared\nfn entry() {}\n";
    const unjoined = joined.replace(";ared", ";ard");
    assert.equal(
      api[method](joined).bindings.length,
      1,
      "deletion can join a name across a declaration",
    );
    assert.equal(api[method](unjoined).bindings.length, 0);
    assert.equal(model.readerSpans(reader, joined).length, 1);
    assert.equal(model.readerSpans(reader, unjoined).length, 0);
    assert.match(
      joined.slice(...model.readerSpans(reader, joined)[0]),
      /^sh@group.*;ared$/,
    );
    const volume =
      "@group(0) @binding(9) var dimensionProbe: texture_3d<f32>;\nfn entry() { let size = textureDimensions(dimensionProbe); }\n";
    const annotated = "// 2d_array is discussed here as prose.\n" + volume;
    assert.equal(
      api[method](volume).bindings[0].entry.texture.viewDimension,
      "3d",
    );
    assert.equal(
      api[method](annotated).bindings[0].entry.texture.viewDimension,
      "3d",
      "type selection reads the captured type, not arbitrary prose",
    );
    assert.equal(
      api[method](volume.replace("texture_3d", "texture_2d_array")).bindings[0]
        .entry.texture.viewDimension,
      "2d-array",
    );
    assert.deepEqual(
      model.readerElements(reader, volume, "wgsl"),
      model.readerElements(reader, annotated, "wgsl"),
    );
  }
}

const AMBIENT =
  "fn cloudPopulationAmbientColors() -> vec3<f32> {\n  return vec3<f32>(0.1234567);\n}\nfn integrateCloudView() {}\n";
function assertFunctionReaders(
  api,
  model = { shaderTextReaders, readerSpans },
) {
  const selector = model
    .shaderTextReaders()
    .find((value) =>
      value.key.endsWith("unharvested:cloud-spatial-consumer-function"),
    );
  const braces = model
    .shaderTextReaders()
    .find((value) =>
      value.key.endsWith("unharvested:cloud-spatial-consumer-function-braces"),
    );
  assert(selector && braces);
  const count = (source) => {
    const composed = api.cloudSpatialProxyConsumerSource(source);
    assert.notEqual(composed, null, "actual ambient range must be reachable");
    return composed.split("return vec3<f32>(0.1234567);").length - 1;
  };
  assert.equal(count(AMBIENT), 2);
  const named = "// fn cloudPopulationAmbientColors() {}\n" + AMBIENT;
  assert.equal(count(named), 1, "first named raw function can come from prose");
  assert.equal(
    model.readerSpans(selector, named).length,
    model.readerSpans(selector, AMBIENT).length + 1,
  );
  const closed = AMBIENT.replace("{\n", "{\n// }\n");
  assert.equal(
    count(closed),
    1,
    "raw brace in prose terminates the copied range",
  );
  assert.equal(
    model.readerSpans(braces, closed).length,
    model.readerSpans(braces, AMBIENT).length + 1,
  );
  assert.equal(count("// Ordinary prose about lighting.\n" + AMBIENT), 2);
}

test("actual cloud reflection readers observe only declared binding names, including deletion joins", async () => {
  assertResourceReaders(await cloudReaders());
});

test("actual raw cloud function lookup and brace scan are represented by deciding readers", async () => {
  assertFunctionReaders(await cloudReaders());
  const source = AMBIENT;
  const poisoned = "// fn integrateCloudView(\n" + source;
  const api = await cloudReaders();
  assert.notEqual(api.cloudSpatialProxyConsumerSource(source), null);
  assert.equal(
    api.cloudSpatialProxyConsumerSource(poisoned),
    null,
    "raw occurrence count is a real production guard",
  );
  assert(
    shaderReaderProblems(source, poisoned, "wgsl").some((problem) =>
      problem.detail.includes("integrateCloudView"),
    ),
  );
});

test("cloud resource span and narrow-name controls reject blind or all-word model mutants", async () => {
  const api = await cloudReaders();
  const blind = await readerModelMutant(
    "return resourceReferenceSpans(text);",
    "return [];",
  );
  assert.throws(() => assertResourceReaders(api, blind), assert.AssertionError);
  const allWords = await readerModelMutant(
    "resourceReferences: reader.resourceReferences,",
    "resourceReferences: false,",
  );
  assert.throws(
    () => assertResourceReaders(api, allWords),
    assert.AssertionError,
  );
});

test("cloud function-selector and brace model inertness fail the same extraction predicate", async () => {
  const api = await cloudReaders();
  for (const id of [
    "cloud-spatial-consumer-function",
    "cloud-spatial-consumer-function-braces",
  ]) {
    const source = readTracked("Tools/c16/lib/shader-text-readers.mjs");
    const start = source.indexOf(`id: "${id}"`),
      end = source.indexOf('language: "wgsl"', start);
    assert(start >= 0 && end > start);
    const before = source.slice(start, end),
      after = before.replace(/matcher:\s*\/[^\n]+\/g,/, "matcher: /a^/g,");
    assert.notEqual(
      after,
      before,
      "actual named reader matcher was made inert",
    );
    const mutant = await readerModelMutant(before, after);
    assert.throws(
      () => assertFunctionReaders(api, mutant),
      assert.AssertionError,
    );
  }
});

test("actual cloud reflection and function-range inertness fail the same behavioral predicates", async () => {
  for (const file of [
    "WebGPUCloudSpatialProxyConsumerProgram.ts",
    "WebGPUCloudSpatialProxyProgram.ts",
  ]) {
    const mutant = await cloudReaders([
      { file, pattern: /if \(!new RegExp\([\s\S]*?\)\.test\(body\)\) \{/ },
    ]);
    assert.throws(() => assertResourceReaders(mutant), assert.AssertionError);
  }
  const mutant = await cloudReaders([
    {
      file: "WebGPUCloudSpatialProxyConsumerProgram.ts",
      before:
        'const ambient = functionRange(source, "cloudPopulationAmbientColors");',
      after: "const ambient = [0, 0] as [number, number];",
    },
  ]);
  assert.throws(() => assertFunctionReaders(mutant), assert.AssertionError);
});

// The formed adapter reads declarations before preprocessing and closure stripping.
const FORMED_CONSUMER_FILE =
  "Renderer/WebGPU/WebGPUCloudSpatialProxyConsumerProgram.ts";
const FORMED_COUNT_READER_ID = "cloud-spatial-consumer-formed-function-count";
const FORMED_CONSUMER_NAMES = [
  "cloudSpatialProxyMoments",
  "cloudSpatialProxyPixel",
  "cloudSpatialProxyCellAtLatitude",
  "cloudSpatialProxyForRay",
];

function formedCountReader(model = { shaderTextReaders, readerSpans }) {
  const reader = model
    .shaderTextReaders()
    .find((value) =>
      value.key.endsWith("unharvested:" + FORMED_COUNT_READER_ID),
    );
  assert.ok(reader, "the actual finite formed function count is modelled");
  assert.equal(reader.use, "decides");
  assert.equal(reader.language, "wgsl");
  assert.equal(reader.view, "raw");
  return reader;
}

function assertFiniteFormedCounts(model = { shaderTextReaders, readerSpans }) {
  const reader = formedCountReader(model);
  for (const name of FORMED_CONSUMER_NAMES) {
    const text = "// fn\t" + name + " (\n";
    const spans = model.readerSpans(reader, text);
    assert.equal(
      spans.length,
      1,
      name + " is a finite count target in raw prose",
    );
    assert.match(text.slice(...spans[0]), new RegExp(name));
  }
  const unrelated = [
    "// fn unrelatedReaderProbe(",
    "// fn cloudSpatialProxyMomentsGlobal(",
    "// myfn cloudSpatialProxyMoments(",
    "// fn cloudspatialproxymoments(",
    "// fn cloudSpatialProxyMomentsSuffix(",
  ].join("\n");
  assert.deepEqual(
    model.readerSpans(reader, unrelated),
    [],
    "the new count widening is finite, case-sensitive and word-bounded",
  );
}

function formedModelBlock(source) {
  const start = source.indexOf('id: "' + FORMED_COUNT_READER_ID + '"');
  const end = source.indexOf("\n  },", start);
  assert.ok(start >= 0 && end > start, "actual finite formed reader block");
  return source.slice(start, end);
}

test("formed composition reads all four raw Global and duplicate declarations while OFF stays available", async () => {
  const api = await cloudReaders();
  assert.notEqual(
    api.cloudSpatialProxyConsumerSource(AMBIENT, true),
    null,
    "the actual imported four-helper composition reaches its formed path",
  );
  for (const name of FORMED_CONSUMER_NAMES) {
    for (const suffix of ["Global", ""]) {
      const comment = "// fn " + name + suffix + "(\n" + AMBIENT;
      assert.equal(
        api.cloudSpatialProxyConsumerSource(comment, true),
        null,
        name + suffix + " in a comment changes the production decision",
      );
      assert.notEqual(
        api.cloudSpatialProxyConsumerSource(comment, false),
        null,
        "ordinary composition remains available",
      );
    }
  }
});

test("the actual formed Global guard is load-bearing even for fn text embedded in a larger token", async () => {
  const before =
    'if (composed.includes("fn ".concat(name, "Global("))) {\n      return null;\n    }';
  const api = await cloudReaders();
  const inert = await cloudReaders([
    {
      file: "WebGPUCloudSpatialProxyConsumerProgram.ts",
      before,
      after:
        'if (false && composed.includes("fn ".concat(name, "Global("))) {\n      return null;\n    }',
    },
  ]);
  for (const name of FORMED_CONSUMER_NAMES) {
    const poisoned = "// myfn " + name + "Global(\n" + AMBIENT;
    assert.equal(api.cloudSpatialProxyConsumerSource(poisoned, true), null);
    assert.notEqual(
      inert.cloudSpatialProxyConsumerSource(poisoned, true),
      null,
      "removing only the actual includes guard restores bad acceptance",
    );
  }
});

test("formed count reader has exactly the four runtime names and its inert matcher fails that predicate", async () => {
  assertFiniteFormedCounts();
  const source = readTracked("Tools/c16/lib/shader-text-readers.mjs");
  const before = formedModelBlock(source);
  const after = before.replace(/matcher:\s*\/[\s\S]*?\/g,/, "matcher: /a^/g,");
  assert.notEqual(after, before, "the actual finite matcher was made inert");
  const inert = await readerModelMutant(before, after);
  assert.throws(() => assertFiniteFormedCounts(inert), assert.AssertionError);
});

test("formed fn prefix is raw WGSL deciding input rather than an in-comment rewrite", () => {
  const reader = shaderTextReaders().find(
    (value) => value.key === FORMED_CONSUMER_FILE + '|"fn "',
  );
  assert.ok(reader, "literal prefix harvest is classified");
  assert.equal(reader.use, "decides");
  assert.equal(reader.language, "wgsl");
  assert.equal(reader.view, "raw");
  const before = "// Ordinary prose.\n" + AMBIENT;
  const after = "// myfn cloudSpatialProxyPixelGlobal(\n" + AMBIENT;
  assert.notDeepEqual(
    readerElements(reader, before, "wgsl"),
    readerElements(reader, after, "wgsl"),
    "raw literal matching has no identifier boundary",
  );
  const rewriting = { ...reader, use: "rewrites" };
  assert.deepEqual(
    readerElements(rewriting, before, "wgsl"),
    readerElements(rewriting, after, "wgsl"),
    "an inert rewrite classification hides the production comment hazard",
  );
  const stripped = (text) => text.replace(/\/\/[^\n]*/g, "");
  assert.deepEqual(
    readerElements(reader, stripped(before), "wgsl"),
    readerElements(reader, stripped(after), "wgsl"),
    "a stripped view also hides the raw-reader hazard",
  );
});

test("formed runtime classification and finite-name source pins fail closed when either drifts", async () => {
  const sites = runtimeRegexSites().filter(
    (site) =>
      site.key.startsWith(FORMED_CONSUMER_FILE + "|") &&
      site.key.includes("concat(name") &&
      site.key.endsWith(', "g")'),
  );
  assert.equal(sites.length, 1, "the exact added runtime count site");
  assert.equal(RUNTIME_REGEX_USES[sites[0].key]?.use, "modelled");
  assert.equal(
    RUNTIME_REGEX_USES[sites[0].key]?.detail,
    FORMED_COUNT_READER_ID,
  );
  const source = readTracked("Tools/c16/lib/shader-text-readers.mjs");
  const table = source.indexOf("const RUNTIME_REGEX_TABLE");
  const reference = source.indexOf('"' + FORMED_COUNT_READER_ID + '",', table);
  const start = source.lastIndexOf("  [", reference);
  const end = source.indexOf("  ],", reference);
  assert.ok(
    table >= 0 && reference > table && start > table && end > reference,
  );
  const before = source.slice(start, end);
  assert.ok(before.includes("RegExp("), "the actual new runtime row");
  const missingSite = await readerModelMutant(
    before,
    before.replace("RegExp(", "RegExp__missing("),
  );
  assert.match(
    missingSite.readerModelGaps().join("\n"),
    /unclassified runtime-built reader.*WebGPUCloudSpatialProxyConsumerProgram/,
    "a respelled runtime row cannot certify the live site",
  );

  const block = formedModelBlock(source);
  const pin = block.match(
    /pins:\s*\[\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/,
  )?.[1];
  assert.ok(pin, "the finite name array/site are pinned to actual Source");
  const missingPin = await readerModelMutant(
    block,
    block.replace(pin, '"__missing_formed_count_pin__"'),
  );
  assert.ok(
    missingPin
      .readerModelGaps()
      .some((gap) => gap.includes(FORMED_COUNT_READER_ID)),
    "a missing finite-name pin makes the model incomplete",
  );
});

// Source completeness must bind the finite names to active code, not an old decoy.
let formedSourceModelSerial = 0;
let formedSourceOverrideActive = false;
async function formedSourceAstSubject() {
  const module = await import("typescript");
  const ts = module.default ?? module;
  const relative = "packages/engine/Source/" + FORMED_CONSUMER_FILE;
  const source = readTracked(relative);
  const parsed = ts.createSourceFile(
    relative,
    source,
    ts.ScriptTarget.Latest,
    true,
  );
  assert.equal(
    parsed.parseDiagnostics.length,
    0,
    "actual consumer Source parses",
  );
  const functions = parsed.statements.filter(
    (node) =>
      ts.isFunctionDeclaration(node) &&
      node.name?.text === "cloudSpatialProxyConsumerSource",
  );
  assert.equal(functions.length, 1, "one actual top-level consumer");
  const loops = [];
  function visit(node) {
    if (
      ts.isForOfStatement(node) &&
      ts.isArrayLiteralExpression(node.expression) &&
      node.statement.getText(parsed).includes('composed.includes("fn "')
    )
      loops.push(node);
    ts.forEachChild(node, visit);
  }
  visit(functions[0].body);
  assert.equal(loops.length, 1, "actual formed loop");
  const loop = loops[0],
    oldLoop = loop.getText(parsed);
  const names = loop.expression.elements.map((node) => {
    assert.ok(ts.isStringLiteral(node));
    return node.text;
  });
  assert.deepEqual(names, FORMED_CONSUMER_NAMES);
  const header = source.slice(
    loop.getStart(parsed),
    loop.statement.getStart(parsed) + 1,
  );
  const replace = (node, text) =>
    source.slice(0, node.getStart(parsed)) + text + source.slice(node.end);
  const array = loop.expression.getText(parsed);
  const fifth = replace(
    loop.expression,
    array.slice(0, -1) + '  "cloudSpatialProxyReviewFifth",\n  ]',
  );
  const reordered = replace(
    loop.expression,
    array
      .replace('"' + names[0] + '"', '"__FORMED_SWAP__"')
      .replace('"' + names[1] + '"', '"' + names[0] + '"')
      .replace('"__FORMED_SWAP__"', '"' + names[1] + '"'),
  );
  const oldHeaderComment = "\n/* " + header + " */\n";
  assert.ok(
    !oldLoop.includes("'") && !oldLoop.includes("`") && !oldLoop.includes("${"),
    "the actual old loop is safe in both inert decoy forms",
  );
  const oldLoopString =
    "\nconst __formedOldLoopString = '" + oldLoop.replace(/\s+/g, " ") + "';\n";
  const oldLoopTemplate =
    "\nconst __formedOldLoopTemplate = `" + oldLoop + "`;\n";
  const renamerBefore = '"fn ".concat(name, "Global("),';
  assert.equal(
    oldLoop.split(renamerBefore).length - 1,
    1,
    "actual renamer argument",
  );
  const renamer = replace(
    loop,
    oldLoop.replace(renamerBefore, '"fn ".concat(name, "ChangedGlobal("),'),
  );
  const duplicate = replace(
    loop,
    oldLoop.replace(
      "{",
      "{\n" +
        'const __formedDuplicateCount = new RegExp("\\\\bfn\\\\s+".concat(name, "\\\\s*\\\\("), "g");',
    ),
  );
  const nestedAt = functions[0].body.end - 1;
  const changedForNested =
    fifth.slice(0, nestedAt + (fifth.length - source.length)) +
    "\nfor (const __formedDead of []) {\n" +
    oldLoop +
    "\n}\n" +
    fifth.slice(nestedAt + (fifth.length - source.length));
  const cases = [
    ["fifth with old header only in comment", fifth + oldHeaderComment],
    ["reorder with old header only in comment", reordered + oldHeaderComment],
    ["fifth with old whole loop only in string", fifth + oldLoopString],
    ["fifth with old whole loop only in template", fifth + oldLoopTemplate],
    [
      "fifth with separate unreachable old loop",
      fifth + "\nif (false) {\n" + oldLoop + "\n}\n",
    ],
    ["fifth with nested unreachable old loop", changedForNested],
    [
      "changed renamer with old loop decoy",
      renamer + "\n/* " + oldLoop + " */\n",
    ],
    ["duplicate exact count site", duplicate],
    [
      "unchanged owner with separate fifth-name reader function",
      source +
        "\nfunction __formedAdditionalReader(composed: string) {\n" +
        oldLoop.replace(
          array,
          array.slice(0, -1) + '  "cloudSpatialProxyReviewFifth",\n  ]',
        ) +
        "\n}\n",
    ],
  ];
  for (const [name, text] of cases) {
    assert.equal(
      ts.createSourceFile(relative, text, ts.ScriptTarget.Latest, true)
        .parseDiagnostics.length,
      0,
      name + " is a syntax-valid Source counterfactual",
    );
  }
  const benign = replace(
    loop,
    oldLoop.replace(
      "const range =",
      "// A harmless note about the retained declaration.\n    const range =",
    ),
  );
  return { ts, source, cases, benign };
}

async function modelOnFormedSource(subject, { inertAst = false } = {}) {
  const fsModule = (await import("node:fs")).default;
  const { syncBuiltinESMExports } = await import("node:module");
  const tsModule = await import("typescript");
  const ts = tsModule.default ?? tsModule;
  const sourcePath = path.resolve(
    ROOT,
    "packages/engine/Source",
    FORMED_CONSUMER_FILE,
  );
  const originalRead = fsModule.readFileSync;
  let model = readTracked("Tools/c16/lib/shader-text-readers.mjs");
  if (inertAst) {
    const parsed = ts.createSourceFile(
      READER_MODULE,
      model,
      ts.ScriptTarget.Latest,
      true,
    );
    const functions = parsed.statements.filter(
      (node) =>
        ts.isFunctionDeclaration(node) &&
        node.name?.text === "activeLoopAstMatches",
    );
    assert.equal(functions.length, 1, "one actual active-loop AST guard");
    assert.ok(functions[0].body);
    const open = functions[0].body.getStart(parsed) + 1;
    model = model.slice(0, open) + "\nreturn true;\n" + model.slice(open);
  }
  model = model
    .replace(
      /from "(\.{1,2}\/[^"]+)"/g,
      (_, specifier) =>
        'from "' +
        pathToFileURL(path.resolve(path.dirname(READER_MODULE), specifier))
          .href +
        '"',
    )
    .replaceAll(
      "import.meta.url",
      JSON.stringify(pathToFileURL(READER_MODULE).href),
    );
  assert.equal(
    formedSourceOverrideActive,
    false,
    "Source overrides are serialized",
  );
  formedSourceOverrideActive = true;
  fsModule.readFileSync = function (fileName, ...args) {
    const value =
      fileName instanceof URL ? fileURLToPath(fileName) : String(fileName);
    if (path.resolve(value).toLowerCase() === sourcePath.toLowerCase()) {
      const encoding =
        typeof args[0] === "string" ? args[0] : args[0]?.encoding;
      return encoding ? subject : Buffer.from(subject);
    }
    return originalRead.call(this, fileName, ...args);
  };
  syncBuiltinESMExports();
  try {
    const api = await import(
      "data:text/javascript;base64," +
        Buffer.from(
          model + "\n// formed-source-case " + formedSourceModelSerial++,
        ).toString("base64")
    );
    const gaps = api.readerModelGaps();
    const reader = api
      .shaderTextReaders()
      .find((value) =>
        value.key.endsWith("unharvested:" + FORMED_COUNT_READER_ID),
      );
    return { gaps, reader };
  } finally {
    fsModule.readFileSync = originalRead;
    syncBuiltinESMExports();
    formedSourceOverrideActive = false;
  }
}

test("active formed loop AST accepts actual Source and harmless in-loop prose", async () => {
  const subject = await formedSourceAstSubject();
  for (const source of [subject.source, subject.benign]) {
    const model = await modelOnFormedSource(source);
    assert.deepEqual(
      model.gaps,
      [],
      "the actual unchanged active loop stays covered",
    );
    assert.ok(
      model.reader?.activeLoopAst,
      "the finite reader advertises its active-loop binding",
    );
  }
});

test("active formed loop AST refuses changed code despite old comments, strings and dead-loop decoys", async () => {
  const subject = await formedSourceAstSubject();
  for (const [name, source] of subject.cases) {
    const { gaps } = await modelOnFormedSource(source);
    assert.ok(gaps.length > 0, name + " must leave an active Source-model gap");
    assert.ok(
      gaps.some((gap) => gap.includes(FORMED_COUNT_READER_ID)),
      name,
    );
  }
});

test("making the actual active-loop AST guard inert restores the same bad decoy acceptance", async () => {
  const subject = await formedSourceAstSubject();
  for (const [name, source] of subject.cases) {
    const normal = await modelOnFormedSource(source);
    assert.ok(
      normal.gaps.length > 0,
      name + " positive refusal remains reachable",
    );
    const inert = await modelOnFormedSource(source, { inertAst: true });
    assert.deepEqual(
      inert.gaps,
      [],
      name + " raw pins alone accept the inactive old copy",
    );
  }
});
