// RUNNER REQUIREMENT: Node >= 22.18. This spec statically imports `.ts` modules
// (WebGPUCloudMarchFeatures.ts, WebGPUPipelineRequestGuard.ts), which relies on
// Node's built-in type stripping (on by default from Node 22.18).
// @purpose Pins that the cloud march pipeline request built from a CloudMarchFeatures object is observably identical to the positional-argument request it replaced: same pipeline-cache key, definesHi for the module cache and the pipeline descriptor, fragment entry point and colour-target formats, and the same variant sequence from selectCloudMarchPipeline, over a sweep of emit, preview, moments, primary reuse, cache state and format; the base answers are captured from the base revision, never typed.
// @status ACTIVE
//
// HOW IT WORKS. The base revision's requestCloudMarchPipeline /
// selectCloudMarchPipeline (positional arguments) and the worktree's (features
// object) are sliced from the renderer, with the worktree request helpers read
// from their current recipe and pipeline owners. They run together through
// esbuild in one node:vm sandbox with fakes. Both are driven over the same
// enumerated cases and every observable request is recorded as a string.
//
// CAPTURE MODE. `CLOUD_MARCH_FEATURES_CAPTURE=1 node --test <this spec>` reads
// the base renderer through `git show <baseRevision>:<path>`, runs the sweep on
// it and writes fixtures/cloud-march-features-base.json (with the base
// revision and the renderer blob id). Normal mode reads only that fixture and
// the worktree, so it runs in a folder with no `.git`.
//
// WHAT IT CATCHES. A feature bit that stops reaching the defines (the moments
// bit made unreachable, the preview or primary-reuse mask dropped, the
// moments-off fallback of the progressive ladder removed) or a changed default
// when the features argument is omitted. The mutant tests below load the
// worktree code with each of those made unreachable and require the
// comparison to go red. Later features added to CloudMarchFeatures stay
// green as long as a request that names none of them behaves as the base did.
//
// THE LIVE FEATURES. The base sweep never sets a cache flag a later feature
// reads, so the features themselves are pinned separately, for every field
// `cloudMarchActiveFeatures` returns: the cache flag that reports the feature
// live puts exactly its define into the request the renderer builds by default
// and into the variant `selectCloudMarchPipeline` returns; each rung of the
// fallback ladder returns the variant without its feature when only that one
// is ready, after requesting the documented sequence; and with nothing ready
// the ladder requests every rung in order. Each of those is made unreachable
// in turn (the field read in `cloudMarchActiveFeatures`, each rung's branch)
// and the matching test must go red.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { transform } from "esbuild";
import { bundle, SPLIT_COMPANIONS } from "./lib/engine-stub-bundler.mjs";
import { shaderDefines } from "./lib/wgsl-variant.mjs";

// Imported after wgsl-variant.mjs has run: the engine .ts modules name their
// siblings with a .js suffix, which that module's resolution hook maps back.
const featuresModule =
  await import("../../packages/engine/Source/Renderer/WebGPU/WebGPUCloudMarchFeatures.ts");
const { WebGPUPipelineRequestGuard } =
  await import("../../packages/engine/Source/Renderer/WebGPU/WebGPUPipelineRequestGuard.ts");
const {
  CLOUD_QF_NOISE_BAKED,
  CLOUD_QF_MULTI_DECK,
  CLOUD_QF_HIGH_PRECISION,
  CLOUD_QF_PLANET_DENSITY,
} =
  await import("../../packages/engine/Source/Renderer/WebGPU/WebGPUCloudTierPresets.ts");

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..");
const BASE_REVISION = "85bcb89ff23edf5b170e8f896d885efee8e61812";
const RENDERER_PATH =
  "packages/engine/Source/Renderer/WebGPU/WebGPUProceduralCloudRenderer.ts";
const FEATURES_PATH =
  "packages/engine/Source/Renderer/WebGPU/WebGPUCloudMarchFeatures.ts";
const RECIPE_PATH =
  "packages/engine/Source/Renderer/WebGPU/WebGPUCloudMarchRecipe.ts";
const PIPELINES_PATH =
  "packages/engine/Source/Renderer/WebGPU/WebGPUCloudMarchPipelines.ts";
const CHECKERBOARD_PATH =
  "packages/engine/Source/Renderer/WebGPU/WebGPUCloudCheckerboard.ts";
const FIXTURE = path.join(here, "fixtures", "cloud-march-features-base.json");
const CAPTURE = process.env.CLOUD_MARCH_FEATURES_CAPTURE === "1";
const { ShaderDefineHi, ShaderDefineExt, ShaderDefineExt2, ShaderSourceId } =
  shaderDefines;
const EXT_SCALE = 0x100000000;
const variantWord = (variant, word) =>
  word === "Ext" ? Math.floor(variant / EXT_SCALE) : variant % EXT_SCALE;
const variantIntersects = (variant, mask) =>
  (variantWord(variant, "Hi") & variantWord(mask, "Hi")) !== 0 ||
  (variantWord(variant, "Ext") & variantWord(mask, "Ext")) !== 0;
const removeVariantMask = (variant, mask) =>
  (variantWord(variant, "Hi") & ~variantWord(mask, "Hi")) +
  (variantWord(variant, "Ext") & ~variantWord(mask, "Ext")) * EXT_SCALE;

const FORMATS = ["rgba16float", "bgra8unorm"];
const MODES = ["pending", "sync", "async"];

function lf(text) {
  return text.replace(/\r\n/g, "\n");
}

function replaceOnce(source, anchor, replacement) {
  const count = source.split(anchor).length - 1;
  assert.equal(count, 1, `anchor must occur once, found ${count}: ${anchor}`);
  return source.replace(anchor, () => replacement);
}

// The worktree renderer binds its march request to the shared request owner,
// `requestCloudMarchVariant` in the pipeline owner; the base revision declared
// the request inline. Each slice starts at its own revision's declaration.
const WORKTREE_MARCH_BEGIN =
  "const requestCloudMarchPipeline = requestCloudMarchVariant.bind(";
const BASE_MARCH_BEGIN = "function requestCloudMarchPipeline(";

function sliceMarchFunctions(renderer, beginAnchor = WORKTREE_MARCH_BEGIN) {
  const begin = renderer.indexOf(beginAnchor);
  const end = renderer.indexOf("function initializeCloudPipeline(", begin);
  assert(
    begin >= 0 && end > begin,
    "march functions not found in the renderer",
  );
  return renderer.slice(begin, end);
}

function worktreeRenderer() {
  const directory = path.dirname(RENDERER_PATH);
  const host = path.basename(RENDERER_PATH, ".ts");
  return [host, ...(SPLIT_COMPANIONS.get(host) ?? [])]
    .map((stem) =>
      lf(fs.readFileSync(path.join(root, directory, `${stem}.ts`), "utf8")),
    )
    .join("\n");
}

function baseRenderer() {
  const run = (args) =>
    execFileSync("git", ["-C", root, ...args], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
  return {
    source: lf(run(["show", `${BASE_REVISION}:${RENDERER_PATH}`])),
    blob: run(["rev-parse", `${BASE_REVISION}:${RENDERER_PATH}`]).trim(),
  };
}

// The features module, run from source with anchor replacements applied: the
// module is TypeScript, so it goes through esbuild rather than a data: import.
async function mutatedFeatures(replacements) {
  let source = lf(fs.readFileSync(path.join(root, FEATURES_PATH), "utf8"));
  for (const [anchor, replacement] of replacements) {
    source = replaceOnce(source, anchor, replacement);
  }
  const { code } = await transform(source, { loader: "ts", format: "cjs" });
  const module = { exports: {} };
  runInNewContext(code, {
    exports: module.exports,
    module,
    require: (specifier) => {
      assert.equal(specifier, "./WebGPUShaderDefines.js");
      return { ShaderDefineHi, ShaderDefineExt };
    },
  });
  return { ...module.exports };
}

const state = { log: null, modules: null };

class FakeModules {
  getOrCreate(sourceId, source, bits, label, extra, hi, ext = 0) {
    const variant = hi + ext * EXT_SCALE;
    state.log.modules.push(variant);
    if (!state.modules.has(variant)) {
      state.modules.set(variant, {});
    }
    return state.modules.get(variant);
  }
}

// Builds the two entry points from a renderer's march functions. `features` is
// the features module's exports spread into the sandbox (absent for the base,
// which has none).
function currentHelper(relativePath, name, sources) {
  const source = lf(
    sources[relativePath] ??
      fs.readFileSync(path.join(root, relativePath), "utf8"),
  );
  const declarations = [
    ...source.matchAll(
      new RegExp("^export function " + name + "(?=\\s*[<(])", "gm"),
    ),
  ];
  assert.equal(declarations.length, 1, relativePath + ": " + name);
  const begin = declarations[0].index;
  const end = source.indexOf("\n}", begin);
  assert.ok(
    end > begin,
    relativePath + ": " + name + " has a whole function body",
  );
  return source.slice(begin, end + 2).replace(/^export /, "");
}

function unownedMarchFrame(context) {
  const frameState = { frameNumber: 1, passes: { render: true } };
  const plan = {};
  return {
    attempt: { context, plan, view: null, frameNumber: frameState.frameNumber },
    frameState,
  };
}

// Bundle whole owners so the real pending map and preview state stay private to
// the implementation. Only the recording shader module cache is supplied below.
function marchOwners(pipelineSource) {
  return bundle({
    path: path.resolve(
      root,
      path.dirname(PIPELINES_PATH),
      "CloudMarchFeatureHarness.ts",
    ),
    source: [
      'export { cloudMarchRecipeKey, prepareCloudMarchVariant, requirePendingCloudMarch } from "./WebGPUCloudMarchPipelines.js";',
      'export { requiresOrdinaryCloudMarch, selectCloudPreviewDraw, stageCloudPreview } from "./WebGPUCloudPreviewContinuity.js";',
      'export { cloudScalarZeroSource, scalarZeroDraw, scalarZeroMarchHi } from "./WebGPUCloudScalarZeroMarch.js";',
    ].join("\n"),
    real: [
      "WebGPUCloudMarchPipelines.ts",
      "WebGPUCloudPreviewContinuity.ts",
      "WebGPUCloudScalarZeroMarch.ts",
      "WebGPUShaderDefines.ts",
    ],
    overrides: pipelineSource
      ? [
          {
            basename: path.basename(PIPELINES_PATH),
            label: "mutated march pipeline owner",
            mutate: () => pipelineSource,
          },
        ]
      : [],
  });
}
const currentMarchOwners = marchOwners();

// Actual production helpers share the renderer sandbox, including mutated
// feature exports and FakeModules. The independent base keeps its inline code.
async function buildHarness(marchSource, features, helperSources = {}) {
  const helpers = features
    ? [
        currentHelper(RECIPE_PATH, "cloudMarchDefines", helperSources),
        currentHelper(RECIPE_PATH, "cloudMarchDefinesExt", helperSources),
        currentHelper(RECIPE_PATH, "cloudMarchDefinesExt2", helperSources),
        currentHelper(
          PIPELINES_PATH,
          "requestCloudMarchVariant",
          helperSources,
        ),
      ].join("\n")
    : "";
  const { code } = await transform(helpers + "\n" + marchSource, {
    loader: "ts",
    format: "cjs",
  });
  const owners = helperSources[PIPELINES_PATH]
    ? marchOwners(helperSources[PIPELINES_PATH])
    : currentMarchOwners;
  const sandbox = {
    ...(features && (await owners)),
    ...(features ?? {}),
    unownedMarchFrame,
    WebGPUShaderModuleCache: FakeModules,
    performance: globalThis.performance,
    ShaderDefineHi,
    ShaderDefineExt,
    ShaderDefineExt2,
    ShaderSourceId,
    CLOUD_QF_NOISE_BAKED,
    CLOUD_QF_MULTI_DECK,
    CLOUD_QF_HIGH_PRECISION,
    CLOUD_QF_PLANET_DENSITY,
    CLOUD_MARCH_EMIT_DEFINES_HI: ShaderDefineHi.CLOUD_MARCH_EMIT_RECONSTRUCTION,
    CLOUD_MARCH_EMITTED_FORMAT: "rg32float",
    PROCEDURAL_CLOUDS_SOURCE: "fixture",
    CLOUD_TEMPORAL_RESET_RESOURCE: 8,
    console,
  };
  const fns = runInNewContext(
    `${code}\n({request: requestCloudMarchPipeline, select: selectCloudMarchPipeline});`,
    sandbox,
  );
  if (!features) {
    return fns;
  }
  return {
    request: fns.request,
    select(context, cache, format, progressive) {
      const { attempt, frameState } = unownedMarchFrame(context);
      return fns.select(
        context,
        cache,
        format,
        progressive,
        attempt,
        frameState,
        null,
        undefined,
      );
    },
  };
}

// One call adapter per argument convention. `args` is {preview, moments,
// primary}; `moments` and `primary` may be undefined (not passed).
function positionalCall(fns, context, cache, format, emit, args) {
  return fns.request(
    context,
    cache,
    format,
    emit,
    args.preview,
    args.moments,
    args.primary,
  );
}

// The same request in the features-object convention. A request that passes
// nothing leaves the argument off, so the default is exercised; otherwise the
// object starts from the cache's active features, as the base's default
// `moments` did, and the named fields override them.
function featuresCaller(featuresExports) {
  return (fns, context, cache, format, emit, args) => {
    if (
      args.preview === false &&
      args.moments === undefined &&
      args.primary === undefined
    ) {
      return fns.request(context, cache, format, emit);
    }
    const features = {
      ...featuresExports.cloudMarchActiveFeatures(cache),
      preview: args.preview,
    };
    if (args.moments !== undefined) {
      features.moments = args.moments;
    }
    if (args.primary !== undefined) {
      features.primaryReuseDefinesHi = args.primary;
    }
    return fns.request(context, cache, format, emit, features);
  };
}

const MORPHOLOGY_SLOTS = [
  [],
  [[75, 0.2]],
  [[128, 0.5]],
  [
    [132, 2],
    [133, 1],
  ],
  [
    [132, 2],
    [133, 0],
  ],
  [
    [132, 0.4],
    [133, 1],
  ],
  [
    [136, 1],
    [137, 1],
  ],
  [
    [140, 1],
    [141, 1],
  ],
  [[168, 0.4]],
];

function cacheStates() {
  const states = [];
  for (const bake of [false, true]) {
    for (const slots of MORPHOLOGY_SLOTS) {
      for (const wind of [undefined, true]) {
        for (const dme of [undefined, false, true]) {
          states.push({ bake, slots, wind, dme });
        }
      }
    }
  }
  return states;
}

function requestCases() {
  const cases = [];
  const primaries = [
    undefined,
    0,
    ShaderDefineHi.CLOUD_DENSITY_MOMENTS |
      ShaderDefineHi.CLOUD_NOISE_BAKED_ONLY,
    ShaderDefineHi.CLOUD_NOISE_BAKED_ONLY |
      ShaderDefineHi.CLOUD_MORPHOLOGY_BASE_ONLY |
      ShaderDefineHi.CLOUD_GEOGRAPHIC_WIND,
  ];
  for (const cacheState of cacheStates()) {
    for (const emit of [false, true]) {
      for (const preview of [false, true]) {
        for (const moments of [undefined, false, true]) {
          for (const primary of primaries) {
            for (const format of FORMATS) {
              for (const mode of MODES) {
                cases.push({
                  kind: "request",
                  cacheState,
                  emit,
                  args: { preview, moments, primary },
                  format,
                  mode,
                });
              }
            }
          }
        }
      }
    }
  }
  return cases;
}

const SELECT_SCENARIOS = [
  "none",
  "all",
  "previewOnly",
  "momentsOff",
  "momentsOnly",
  "asyncAll",
];

function selectCases() {
  const cases = [];
  const states = [
    { bake: false, slots: [], wind: undefined },
    { bake: true, slots: [], wind: undefined },
    { bake: true, slots: [], wind: true },
    { bake: true, slots: [[75, 0.2]], wind: undefined },
  ];
  for (const base of states) {
    for (const dme of [undefined, false, true]) {
      for (const progressive of [false, true]) {
        for (const previewDrawn of [false, true]) {
          for (const format of FORMATS) {
            for (const scenario of SELECT_SCENARIOS) {
              cases.push({
                kind: "select",
                cacheState: { ...base, dme },
                progressive,
                previewDrawn,
                format,
                scenario,
              });
            }
          }
        }
      }
    }
  }
  return cases;
}

function allCases() {
  return [...requestCases(), ...selectCases()];
}

function caseId(c) {
  return JSON.stringify(c, (_key, value) =>
    value === undefined ? "undefined" : value,
  );
}

function makeCache(spec, previewDrawn = false) {
  const data = new Float32Array(176);
  data[74] = spec.bake ? CLOUD_QF_NOISE_BAKED : 0;
  for (const [index, value] of spec.slots) {
    data[index] = value;
  }
  return {
    uniformData: data,
    bindGroupLayout: {},
    marchPipelines: new Map(),
    marchRequestGuard: new WebGPUPipelineRequestGuard(),
    marchModules: new FakeModules(),
    marchPipelineLayout: null,
    startupPreviewDrawn: previewDrawn,
    usingStartupPreview: false,
    temporalHistoryPendingResetReasons: 0,
    densityMomentsEnabled: spec.dme,
    geographicWindRequested: spec.wind,
    maskPipeline: {},
    shadowPipeline: {},
    ...(spec.flags ?? {}),
  };
}

function describeDescriptor(d, cache) {
  return {
    name: d.name,
    definesHi: d.definesHi,
    ...(d.definesExt ? { definesExt: d.definesExt } : {}),
    vertex: d.vertex.entryPoint,
    entry: d.fragment.entryPoint,
    targets: d.fragment.targets.map((t) => t.format),
    topology: d.primitive.topology,
    layout: d.layout === cache.marchPipelineLayout,
  };
}

function makeContext(cache, log, readyFor, resolves) {
  return {
    _device: {
      createPipelineLayout: () => {
        log.layouts++;
        return {};
      },
    },
    _cloudCache: cache,
    webgpuPipelineCache: {
      getPipelineSync: (d) => {
        log.sync.push(describeDescriptor(d, cache));
        return readyFor(d.definesHi + (d.definesExt ?? 0) * EXT_SCALE)
          ? { id: d.definesHi + (d.definesExt ?? 0) * EXT_SCALE }
          : undefined;
      },
      getPipeline: (d) => {
        log.async.push(describeDescriptor(d, cache));
        return resolves
          ? Promise.resolve({
              id:
                `async${d.definesHi}` +
                (d.definesExt ? `:ext=${d.definesExt}` : ""),
            })
          : new Promise(() => {});
      },
    },
  };
}

async function settle() {
  for (let i = 0; i < 4; i++) {
    await Promise.resolve();
  }
}

function freshLog() {
  state.log = { modules: [], sync: [], async: [], layouts: 0 };
  state.modules = new Map();
  return state.log;
}

function cacheSnapshot(cache) {
  return {
    entries: Array.from(cache.marchPipelines, ([key, value]) => [
      key,
      value ? value.id : null,
    ]),
    selectedDefinesHi: cache.selectedMarchDefinesHi,
    maskIsSelectedModule:
      cache.maskShaderModule !== undefined &&
      cache.maskShaderModule ===
        state.modules.get(
          cache.selectedMarchDefinesHi +
            (cache.selectedMarchDefinesExt ?? 0) * EXT_SCALE,
        ),
    maskPipelineReset: cache.maskPipeline === null,
    shadowPipelineReset: cache.shadowPipeline === null,
  };
}

async function observeRequest(fns, call, c) {
  const cache = makeCache(c.cacheState);
  const log = freshLog();
  const context = makeContext(
    cache,
    log,
    () => c.mode === "sync",
    c.mode === "async",
  );
  const first = call(fns, context, cache, c.format, c.emit, c.args);
  await settle();
  const second = call(fns, context, cache, c.format, c.emit, c.args);
  await settle();
  return JSON.stringify({
    first: first ? first.id : null,
    second: second ? second.id : null,
    log,
    cache: cacheSnapshot(cache),
  });
}

function scenarioReady(scenario) {
  const preview = ShaderDefineHi.CLOUD_LIGHTING_PREVIEW;
  const moments = ShaderDefineHi.CLOUD_DENSITY_MOMENTS;
  switch (scenario) {
    case "all":
      return () => true;
    case "previewOnly":
      return (hi) => (hi & preview) !== 0;
    case "momentsOff":
      return (hi) => (hi & (preview | moments)) === 0;
    case "momentsOnly":
      return (hi) => (hi & moments) !== 0 && (hi & preview) === 0;
    default:
      return () => false;
  }
}

async function observeSelect(fns, c) {
  const cache = makeCache(c.cacheState, c.previewDrawn);
  const log = freshLog();
  const context = makeContext(
    cache,
    log,
    scenarioReady(c.scenario),
    c.scenario === "asyncAll",
  );
  const steps = [];
  for (let step = 0; step < 4; step++) {
    if (step === 2) {
      cache.startupPreviewDrawn = true;
    }
    const before = {
      modules: log.modules.length,
      sync: log.sync.length,
      async: log.async.length,
    };
    const pipeline = fns.select(context, cache, c.format, c.progressive);
    steps.push({
      returned: pipeline ? pipeline.id : null,
      variants: log.modules.slice(before.modules),
      sync: log.sync.slice(before.sync),
      async: log.async.slice(before.async),
      usingStartupPreview: cache.usingStartupPreview,
      resetReasons: cache.temporalHistoryPendingResetReasons,
      isSelected: pipeline === cache.selectedMarchPipeline,
      cache: cacheSnapshot(cache),
    });
    await settle();
  }
  return JSON.stringify({ steps });
}

async function observeAll(fns, call) {
  const cases = allCases();
  const observations = [];
  for (const c of cases) {
    observations.push(
      c.kind === "request"
        ? await observeRequest(fns, call, c)
        : await observeSelect(fns, c),
    );
  }
  return { cases, observations };
}

function caseDigest(cases) {
  const hash = createHash("sha256");
  for (const c of cases) {
    hash.update(caseId(c)).update("\n");
  }
  return hash.digest("hex");
}

// The sweep repeats a small set of distinct answers, so the fixture stores each
// distinct observation once and one table index per case.
function packObservations(observations) {
  const table = [];
  const index = new Map();
  const outcomes = observations.map((text) => {
    if (!index.has(text)) {
      index.set(text, table.length);
      table.push(text);
    }
    return index.get(text);
  });
  return { table, outcomes };
}

function readFixture() {
  assert(
    fs.existsSync(FIXTURE),
    "fixture missing: run with CLOUD_MARCH_FEATURES_CAPTURE=1 to capture it from the base revision",
  );
  const fixture = JSON.parse(fs.readFileSync(FIXTURE, "utf8"));
  return {
    ...fixture,
    observations: fixture.observations.map(shadowKeptObservation),
  };
}

// The base dropped the shadow pipeline together with the mask pipeline when the
// selected march module changed. The current request drops only the mask: the
// shadow keeps drawing its last pipeline until the new module's compile
// resolves (requestCloudShadowPipeline, pinned in the selected-emission traces
// below). Every base snapshot therefore pairs the two resets, and the current
// answer is the base's with the shadow never reset by the march request.
function shadowKeptObservation(text) {
  const observation = JSON.parse(text);
  const snapshots = observation.steps
    ? observation.steps.map((step) => step.cache)
    : [observation.cache];
  for (const snapshot of snapshots) {
    assert.equal(
      snapshot.shadowPipelineReset,
      snapshot.maskPipelineReset,
      "the base resets the shadow pipeline exactly when it resets the mask",
    );
    snapshot.shadowPipelineReset = false;
  }
  return JSON.stringify(observation);
}

function mismatches(fixture, observations) {
  const found = [];
  for (let i = 0; i < observations.length; i++) {
    if (fixture.observations[fixture.outcomes[i]] !== observations[i]) {
      found.push(i);
    }
  }
  return found;
}

// This historical fixture predates the single-deck identity. Eligibility uses
// only its case inputs and its recorded neutral-preview Hi word.
const SINGLE_DECK_PREVIEW_EXT = ShaderDefineExt.CLOUD_SINGLE_DECK_PREVIEW;
const NEUTRAL_PREVIEW_HI =
  ShaderDefineHi.CLOUD_NOISE_BAKED_ONLY |
  ShaderDefineHi.CLOUD_MORPHOLOGY_BASE_ONLY |
  ShaderDefineHi.CLOUD_LIGHTING_PREVIEW;

function ordinaryPreviewCase(c) {
  if (!c.cacheState.bake || c.cacheState.wind) return false;
  if (Object.values(c.cacheState.flags ?? {}).some(Boolean)) return false;
  if (c.kind === "request") {
    const moments = c.args.moments ?? c.cacheState.dme ?? false;
    return (
      c.args.preview === true &&
      !c.emit &&
      c.args.primary === undefined &&
      !moments
    );
  }
  return c.progressive === true && !(c.cacheState.dme ?? false);
}

function previewIdentity(value, direction) {
  const ordinary = NEUTRAL_PREVIEW_HI;
  const specialized = ordinary + SINGLE_DECK_PREVIEW_EXT * EXT_SCALE;
  const pairs = [
    [ordinary, specialized],
    [
      "async" + ordinary,
      "async" + ordinary + ":ext=" + SINGLE_DECK_PREVIEW_EXT,
    ],
  ];
  for (const format of FORMATS) {
    const key = format + ":" + ordinary;
    pairs.push([key, key + ":ext=" + SINGLE_DECK_PREVIEW_EXT]);
    pairs.push([
      "ProceduralClouds " + key,
      "ProceduralClouds " + key + ":ext=" + SINGLE_DECK_PREVIEW_EXT,
    ]);
  }
  for (const [plain, special] of pairs) {
    if (value === (direction === "specialized" ? plain : special)) {
      return direction === "specialized" ? special : plain;
    }
  }
  return value;
}

function previewObservation(text, c, direction) {
  if (!ordinaryPreviewCase(c)) return text;
  const observation = JSON.parse(text);
  const descriptor = (value) => {
    const changes =
      value.definesHi === NEUTRAL_PREVIEW_HI &&
      (direction === "specialized"
        ? value.definesExt === undefined
        : value.definesExt === SINGLE_DECK_PREVIEW_EXT);
    if (!changes) return value;
    const mapped = {};
    for (const [key, entry] of Object.entries(value)) {
      if (key === "definesExt" && direction === "ordinary") continue;
      mapped[key] = key === "name" ? previewIdentity(entry, direction) : entry;
      if (key === "definesHi" && direction === "specialized") {
        mapped.definesExt = SINGLE_DECK_PREVIEW_EXT;
      }
    }
    return mapped;
  };
  const cache = (value) => ({
    ...value,
    entries: value.entries.map(([key, entry]) => [
      previewIdentity(key, direction),
      previewIdentity(entry, direction),
    ]),
  });
  if (observation.steps) {
    observation.steps = observation.steps.map((step) => ({
      ...step,
      returned: previewIdentity(step.returned, direction),
      variants: step.variants.map((value) => previewIdentity(value, direction)),
      sync: step.sync.map(descriptor),
      async: step.async.map(descriptor),
      cache: cache(step.cache),
    }));
  } else {
    observation.first = previewIdentity(observation.first, direction);
    observation.second = previewIdentity(observation.second, direction);
    observation.log = {
      ...observation.log,
      modules: observation.log.modules.map((value) =>
        previewIdentity(value, direction),
      ),
      sync: observation.log.sync.map(descriptor),
      async: observation.log.async.map(descriptor),
    };
    observation.cache = cache(observation.cache);
  }
  return JSON.stringify(observation);
}

function specializedFixtureExpectations(fixture, cases) {
  const expected = [];
  const counts = {
    cases: cases.length,
    eligible: 0,
    ineligible: 0,
    eligibleRequests: 0,
    eligibleSelections: 0,
    eligibleIdentities: 0,
    primary: 0,
    emitted: 0,
    wind: 0,
    moments: 0,
    morphology: 0,
  };
  for (let i = 0; i < cases.length; i++) {
    const c = cases[i];
    const historical = fixture.observations[fixture.outcomes[i]];
    const identities = requestedVariants(historical).filter(
      (hi) => hi === NEUTRAL_PREVIEW_HI,
    ).length;
    if (ordinaryPreviewCase(c) && identities > 0) {
      counts.eligible++;
      counts[
        c.kind === "request" ? "eligibleRequests" : "eligibleSelections"
      ]++;
      counts.eligibleIdentities += identities;
    } else {
      counts.ineligible++;
    }
    if (c.kind === "request" && c.args.primary !== undefined) counts.primary++;
    if (c.kind === "request" && c.emit) counts.emitted++;
    if (c.cacheState.wind) counts.wind++;
    if (
      (c.kind === "request" ? c.args.moments : undefined) ??
      c.cacheState.dme ??
      false
    )
      counts.moments++;
    if (c.cacheState.slots.length > 0) counts.morphology++;
    expected.push(previewObservation(historical, c, "specialized"));
  }
  return { expected, counts };
}

function assertSpecializedFixture(fixture, cases, observations) {
  const { expected, counts } = specializedFixtureExpectations(fixture, cases);
  const bad = [];
  for (let i = 0; i < expected.length; i++) {
    if (expected[i] !== observations[i]) bad.push(i);
  }
  assert.deepEqual(
    bad.slice(0, 3).map((i) => ({
      case: caseId(cases[i]),
      expected: expected[i],
      now: observations[i],
    })),
    [],
    bad.length + " raw identities differ from the historical prediction",
  );
  return counts;
}

async function worktreeObservationsRaw(
  featuresExports,
  rendererSource,
  helperSources = {},
) {
  const fns = await buildHarness(
    sliceMarchFunctions(rendererSource ?? worktreeRenderer()),
    featuresExports,
    helperSources,
  );
  return observeAll(fns, featuresCaller(featuresExports));
}

async function worktreeObservations(
  featuresExports,
  rendererSource,
  helperSources = {},
) {
  const { cases, observations } = await worktreeObservationsRaw(
    featuresExports,
    rendererSource,
    helperSources,
  );
  return {
    cases,
    observations: observations.map((text, i) =>
      previewObservation(text, cases[i], "ordinary"),
    ),
  };
}

function requestedVariants(observation) {
  const parsed = JSON.parse(observation);
  return parsed.steps
    ? parsed.steps.flatMap((step) => step.variants)
    : parsed.log.modules;
}

if (CAPTURE) {
  test("capture the base revision's march requests into the fixture", async () => {
    const { source, blob } = baseRenderer();
    const fns = await buildHarness(
      sliceMarchFunctions(source, BASE_MARCH_BEGIN),
      undefined,
    );
    const { cases, observations } = await observeAll(fns, positionalCall);
    const { table, outcomes } = packObservations(observations);
    fs.writeFileSync(
      FIXTURE,
      JSON.stringify({
        baseRevision: BASE_REVISION,
        rendererPath: RENDERER_PATH,
        rendererBlob: blob,
        capturedBy:
          "CLOUD_MARCH_FEATURES_CAPTURE=1 node --test Tools/visual-regression/cloud-march-features.spec.mjs",
        caseCount: cases.length,
        caseDigest: caseDigest(cases),
        observations: table,
        outcomes,
      }) + "\n",
    );
  });
}

test("the fixture was captured from the base revision over the cases this spec enumerates", () => {
  const fixture = readFixture();
  assert.equal(fixture.baseRevision, BASE_REVISION);
  assert.match(fixture.rendererBlob, /^[0-9a-f]{40}$/);
  const cases = allCases();
  assert.equal(fixture.caseCount, cases.length);
  assert.equal(fixture.outcomes.length, cases.length);
  assert.equal(
    fixture.caseDigest,
    caseDigest(cases),
    "the case enumeration changed: recapture the fixture",
  );
});

test("the sweep is not degenerate: the base fixture reaches every entry point, target list and define bit", () => {
  const fixture = readFixture();
  const text = fixture.observations.join("\n");
  assert(text.includes('"entry":"fragmentCloudPrimaryMain"'));
  assert(text.includes('"entry":"fragmentMain"'));
  assert(text.includes('"targets":["rgba16float","rg32float"]'));
  assert(text.includes('"targets":["bgra8unorm","r8unorm","rg32float"]'));
  const variants = fixture.observations.flatMap(requestedVariants);
  for (const bit of [
    "CLOUD_DENSITY_MOMENTS",
    "CLOUD_LIGHTING_PREVIEW",
    "CLOUD_GEOGRAPHIC_WIND",
    "CLOUD_MORPHOLOGY_BASE_ONLY",
    "CLOUD_NOISE_BAKED_ONLY",
    "CLOUD_PRIMARY_REUSE",
    "CLOUD_MARCH_EMIT_RECONSTRUCTION",
  ]) {
    assert(
      variants.some((hi) => (hi & ShaderDefineHi[bit]) !== 0),
      `no base observation requests ${bit}`,
    );
  }
  assert(fixture.observations.length > 100);
});

test("the features-object request matches the base's positional request over the full sweep", async () => {
  const fixture = readFixture();
  const { cases, observations } = await worktreeObservations(featuresModule);
  assert.equal(cases.length, fixture.caseCount);
  const bad = mismatches(fixture, observations);
  assert.deepEqual(
    bad.slice(0, 3).map((i) => ({
      case: caseId(cases[i]),
      base: fixture.observations[fixture.outcomes[i]],
      now: observations[i],
    })),
    [],
    `${bad.length} of ${cases.length} cases differ from the base`,
  );
});

test("raw single-deck preview identities match independent historical-fixture predictions", async (t) => {
  const fixture = readFixture();
  const { cases, observations } = await worktreeObservationsRaw(featuresModule);
  const counts = assertSpecializedFixture(fixture, cases, observations);
  for (const name of [
    "eligible",
    "ineligible",
    "eligibleRequests",
    "eligibleSelections",
    "primary",
    "emitted",
    "wind",
    "moments",
    "morphology",
  ]) {
    assert(counts[name] > 0, "nondegenerate specialization cases: " + name);
  }
  t.diagnostic("single-deck-specialization-counts " + JSON.stringify(counts));
});

test("an unreachable actual Ext specialization fails the raw historical-fixture oracle", async () => {
  const fixture = readFixture();
  const source = replaceOnce(
    lf(fs.readFileSync(path.join(root, RECIPE_PATH), "utf8")),
    "    features.preview === true &&",
    "    false && features.preview === true &&",
  );
  const { cases, observations } = await worktreeObservationsRaw(
    featuresModule,
    undefined,
    { [RECIPE_PATH]: source },
  );
  assert.throws(
    () => assertSpecializedFixture(fixture, cases, observations),
    assert.AssertionError,
  );
});

test("mutant: the moments bit made unreachable in cloudMarchFeatureDefines is detected", async () => {
  const fixture = readFixture();
  const mutated = await mutatedFeatures([
    ["features.moments ?", "false && features.moments ?"],
  ]);
  const { observations } = await worktreeObservations(mutated);
  assert(
    mismatches(fixture, observations).length > 0,
    "the comparison did not notice the dead moments bit",
  );
});

test("mutant: the cache's active features made unreachable is detected", async () => {
  const fixture = readFixture();
  const mutated = await mutatedFeatures([
    [
      "moments: cache.densityMomentsEnabled ?? false,",
      "moments: false && (cache.densityMomentsEnabled ?? false),",
    ],
  ]);
  const { observations } = await worktreeObservations(mutated);
  assert(mismatches(fixture, observations).length > 0);
});

const REQUEST_MUTANTS = [
  [
    "the preview flag",
    "(features.preview\n",
    "(false && features.preview\n",
    RECIPE_PATH,
  ],
  [
    "the primary-reuse request",
    "const primaryReuse = features.primaryReuseDefinesHi !== undefined;",
    "const primaryReuse = false && features.primaryReuseDefinesHi !== undefined;",
    PIPELINES_PATH,
  ],
  [
    "the emit defines",
    "  const definesHi = cloudMarchDefines(\n    cache.uniformData,\n    features,\n    cache.geographicWindRequested,\n    emit ? CLOUD_MARCH_EMIT_DEFINES_HI : 0,\n  );",
    "  const definesHi = cloudMarchDefines(\n    cache.uniformData,\n    features,\n    cache.geographicWindRequested,\n    false && emit ? CLOUD_MARCH_EMIT_DEFINES_HI : 0,\n  );",
    PIPELINES_PATH,
  ],
  [
    "the moments-off fallback of the progressive ladder",
    "if (!pipeline && !preview && active.moments) {",
    "if (false && !pipeline && !preview && active.moments) {",
  ],
  [
    "the preview fallback request",
    "if (!pipeline && progressive) {",
    "if (false && !pipeline && progressive) {",
  ],
];

for (const [
  name,
  anchor,
  replacement,
  owner = RENDERER_PATH,
] of REQUEST_MUTANTS) {
  test(`mutant: ${name} made unreachable in its request owner is detected`, async () => {
    const fixture = readFixture();
    const source = replaceOnce(
      lf(fs.readFileSync(path.join(root, owner), "utf8")),
      anchor,
      replacement,
    );
    const { observations } = await worktreeObservations(
      featuresModule,
      owner === RENDERER_PATH ? source : undefined,
      owner === RENDERER_PATH ? {} : { [owner]: source },
    );
    assert(
      mismatches(fixture, observations).length > 0,
      `the comparison did not notice ${name} made unreachable`,
    );
  });
}

// Each optional feature the cache can report turns on exactly its own define,
// and nothing when the preview is drawn. The fields come from the features
// module itself (`cloudMarchActiveFeatures`), so a feature added later is
// checked as soon as it exists; one this table does not name fails the test.
const FEATURE_DEFINES = {
  materials: { define: "CLOUD_WEATHER_MATERIAL", word: "Ext", needs: [] },
  moments: { define: "CLOUD_DENSITY_MOMENTS", needs: [] },
  spatial: { define: "CLOUD_SPATIAL_OCCUPANCY", needs: [] },
  bounds: { define: "CLOUD_WEATHER_VOLUME_BOUNDS", needs: ["spatial"] },
  density: { define: "CLOUD_DENSITY_SAMPLE_CACHE", needs: [] },
  primary: { define: "CLOUD_PRIMARY_DENSITY_CACHE", needs: ["density"] },
  deep: { define: "CLOUD_DEEP_SHADOW_CACHE", needs: [] },
  directional: { define: "CLOUD_DIRECTIONAL_LIGHTING", needs: [] },
  contribution: { define: "CLOUD_CONTRIBUTION_LIGHTING", needs: [] },
  transition: { define: "CLOUD_WEATHER_TRANSITION", needs: [] },
  vertical: { define: "CLOUD_WEATHER_VERTICAL", needs: [] },
  populations: { define: "CLOUD_WEATHER_POPULATIONS", needs: [] },
};

// The definesHi each live feature adds to a request, measured through the
// renderer's own request on the fake pipeline cache.
async function featureBits(featuresExports) {
  const fns = await buildHarness(
    sliceMarchFunctions(worktreeRenderer()),
    featuresExports,
  );
  const definesOf = async (features) => {
    const cache = makeCache({ bake: true, slots: [], dme: false, wind: false });
    const log = freshLog();
    const context = makeContext(cache, log, () => true, false);
    fns.request(context, cache, "rgba16float", false, features);
    await settle();
    const selected = log.sync.at(-1);
    // These calls fix baked neutral morphology, no wind, no emit and no multi-deck.
    const expectedSingleDeck =
      features.preview === true &&
      features.primaryReuseDefinesHi === undefined &&
      features.primaryReuseDefinesExt === undefined &&
      Object.keys(FEATURE_DEFINES).every((field) => !features[field])
        ? SINGLE_DECK_PREVIEW_EXT
        : 0;
    assert.equal(
      (selected.definesExt ?? 0) & SINGLE_DECK_PREVIEW_EXT,
      expectedSingleDeck,
      "fixed neutral feature probe has exact specialization identity",
    );
    const variant = selected.definesHi + (selected.definesExt ?? 0) * EXT_SCALE;
    return expectedSingleDeck
      ? removeVariantMask(variant, SINGLE_DECK_PREVIEW_EXT * EXT_SCALE)
      : variant;
  };
  const bits = {};
  for (const field of Object.keys(
    featuresExports.cloudMarchActiveFeatures({}),
  )) {
    const entry = FEATURE_DEFINES[field];
    assert.ok(entry, `live feature "${field}" has no expected define here`);
    const base = Object.fromEntries(entry.needs.map((need) => [need, true]));
    const without = await definesOf({ ...base });
    const withIt = await definesOf({ ...base, [field]: true });
    const previewWith = await definesOf({
      ...base,
      [field]: true,
      preview: true,
    });
    const previewWithout = await definesOf({ ...base, preview: true });
    bits[field] = {
      added: variantWord(withIt, entry.word) ^ variantWord(without, entry.word),
      preview:
        variantWord(previewWith, entry.word) ^
        variantWord(previewWithout, entry.word),
    };
  }
  return bits;
}

test("every live march feature adds exactly its own define, and none under the preview", async () => {
  const bits = await featureBits(featuresModule);
  assert.ok(Object.keys(bits).length > 0, "no live feature was checked");
  for (const [field, { added, preview }] of Object.entries(bits)) {
    assert.equal(
      added,
      (FEATURE_DEFINES[field].word === "Ext"
        ? ShaderDefineExt
        : ShaderDefineHi)[FEATURE_DEFINES[field].define],
      `${field} adds ${FEATURE_DEFINES[field].define}`,
    );
    assert.equal(preview, 0, `${field} compiles nothing into the preview`);
  }
});

test("mutant: each live feature's define dropped from cloudMarchFeatureDefines is detected", async () => {
  const live = Object.keys(featuresModule.cloudMarchActiveFeatures({}));
  for (const field of live) {
    const name = FEATURE_DEFINES[field].define;
    const word = FEATURE_DEFINES[field].word ?? "Hi";
    const mutated = await mutatedFeatures([
      [`ShaderDefine${word}.${name}`, "0"],
    ]);
    const bits = await featureBits(mutated);
    assert.notEqual(
      bits[field].added,
      (word === "Ext" ? ShaderDefineExt : ShaderDefineHi)[name],
      `dropping ${name} went unnoticed`,
    );
  }
});

// The cache flag that reports each optional feature live, as the frame sets it
// after the feature's owner prepared.
const FEATURE_CACHE_FLAGS = {
  materials: "weatherMaterialsRequested",
  transition: "weatherTransitionRequested",
  vertical: "weatherVerticalRequested",
  populations: "weatherPopulationsRequested",
  moments: "densityMomentsEnabled",
  spatial: "spatialOccupancyActive",
  bounds: "weatherBoundsActive",
  density: "densityCacheActive",
  primary: "primaryDensityActive",
  deep: "deepShadowActive",
  directional: "directionalLightingRequested",
  contribution: "contributionLightingActive",
};

function liveFields(featuresExports) {
  const fields = Object.keys(featuresExports.cloudMarchActiveFeatures({}));
  for (const field of fields) {
    assert.ok(
      FEATURE_CACHE_FLAGS[field],
      `live feature "${field}" has no cache flag here`,
    );
  }
  return fields;
}

// A field together with the fields it needs before its define applies.
function withNeeds(fields) {
  const all = new Set();
  for (const field of fields) {
    for (const need of FEATURE_DEFINES[field].needs) {
      all.add(need);
    }
    all.add(field);
  }
  return [...all];
}

function cacheFlags(fields) {
  return Object.fromEntries(
    fields.map((field) => [FEATURE_CACHE_FLAGS[field], true]),
  );
}

const PLAIN_CACHE = { bake: true, slots: [], dme: undefined, wind: undefined };

// The definesHi each live feature's cache flag puts into the default request
// and into the variant select returns, with every pipeline ready.
async function cacheFlagBits(featuresExports, rendererSource) {
  const fns = await buildHarness(
    sliceMarchFunctions(rendererSource ?? worktreeRenderer()),
    featuresExports,
  );
  const observe = async (fields) => {
    const requestCache = makeCache({
      ...PLAIN_CACHE,
      flags: cacheFlags(fields),
    });
    let log = freshLog();
    fns.request(
      makeContext(requestCache, log, () => true, false),
      requestCache,
      "rgba16float",
      false,
    );
    await settle();
    const descriptor = log.sync.at(-1);
    const request =
      descriptor.definesHi + (descriptor.definesExt ?? 0) * EXT_SCALE;
    const selectCache = makeCache({
      ...PLAIN_CACHE,
      flags: cacheFlags(fields),
    });
    log = freshLog();
    const selected = fns.select(
      makeContext(selectCache, log, () => true, false),
      selectCache,
      "rgba16float",
      false,
    );
    await settle();
    return { request, select: selected ? selected.id : null };
  };
  const bits = {};
  for (const field of liveFields(featuresExports)) {
    const needs = FEATURE_DEFINES[field].needs;
    const without = await observe(needs);
    const withIt = await observe([...needs, field]);
    bits[field] = {
      request:
        variantWord(withIt.request, FEATURE_DEFINES[field].word) ^
        variantWord(without.request, FEATURE_DEFINES[field].word),
      select:
        withIt.select === null || without.select === null
          ? null
          : variantWord(withIt.select, FEATURE_DEFINES[field].word) ^
            variantWord(without.select, FEATURE_DEFINES[field].word),
    };
  }
  return bits;
}

function cacheFlagMismatches(bits) {
  const wrong = [];
  for (const [field, { request, select }] of Object.entries(bits)) {
    const expected = (
      FEATURE_DEFINES[field].word === "Ext" ? ShaderDefineExt : ShaderDefineHi
    )[FEATURE_DEFINES[field].define];
    if (request !== expected || select !== expected) {
      wrong.push(
        `${field}: request ${request}, select ${select}, want ${expected}`,
      );
    }
  }
  return wrong;
}

test("each live feature's cache flag puts exactly its define into the default request and the selected variant", async () => {
  const bits = await cacheFlagBits(featuresModule);
  assert.ok(Object.keys(bits).length > 0, "no live feature was checked");
  assert.deepEqual(cacheFlagMismatches(bits), []);
});

test("mutant: each live feature's cache flag made unreachable in cloudMarchActiveFeatures is detected", async () => {
  for (const field of liveFields(featuresModule)) {
    const flag = FEATURE_CACHE_FLAGS[field];
    const mutated = await mutatedFeatures([
      [
        `${field}: cache.${flag} ?? false,`,
        `${field}: false && (cache.${flag} ?? false),`,
      ],
    ]);
    const wrong = cacheFlagMismatches(await cacheFlagBits(mutated));
    assert.ok(
      wrong.some((line) => line.startsWith(`${field}:`)),
      `the dead ${flag} read went unnoticed`,
    );
  }
});

// The fallback ladder of selectCloudMarchPipeline, in order: a rung runs when
// every field it names is live and active and no earlier request was ready,
// and requests the active features with the fields it drops turned off. The
// last rung is nested in the spatial rung, so it follows it directly.
const LADDER = [
  { when: ["contribution"], drops: ["contribution"] },
  { when: ["primary"], drops: ["primary"] },
  { when: ["deep"], drops: ["deep"] },
  { when: ["density"], drops: ["density", "deep"] },
  { when: ["moments"], drops: ["moments", "density", "deep"] },
  { when: ["spatial"], drops: ["spatial", "density", "deep"] },
  {
    when: ["spatial", "moments"],
    drops: ["spatial", "moments", "density", "deep"],
    anchor: "if (!pipeline && active.moments) {",
  },
  { when: ["materials"], drops: ["materials"] },
];

function rungAnchor(rung) {
  return (
    rung.anchor ?? `if (!pipeline && !preview && active.${rung.when[0]}) {`
  );
}

// The definesHi a request for `features` compiles, built from the expected
// define table rather than from cloudMarchFeatureDefines.
function expectedDefines(base, live, features) {
  let hi = variantWord(base, "Hi");
  let ext = variantWord(base, "Ext");
  for (const field of live) {
    const { define, needs, word } = FEATURE_DEFINES[field];
    if (features[field] && needs.every((need) => features[need])) {
      if (word === "Ext") {
        ext |= ShaderDefineExt[define];
      } else {
        hi |= ShaderDefineHi[define];
      }
    }
  }
  return hi + ext * EXT_SCALE;
}

// The requests the documented ladder makes for `active`, stopping at the first
// ready variant, and the variant it returns.
function expectedLadder(base, live, active, ready) {
  const requested = [expectedDefines(base, live, active)];
  if (ready(requested[0])) {
    return { requested, returned: requested[0] };
  }
  for (const rung of LADDER) {
    if (!rung.when.every((field) => live.includes(field) && active[field])) {
      continue;
    }
    const features = { ...active };
    for (const field of rung.drops) {
      features[field] = false;
    }
    const hi = expectedDefines(base, live, features);
    requested.push(hi);
    if (ready(hi)) {
      return { requested, returned: hi };
    }
  }
  return { requested, returned: null };
}

function liveRungs(live) {
  return LADDER.filter((rung) =>
    rung.when.every((field) => live.includes(field)),
  );
}

// Runs one select over a cache whose live flags are `fields`, with `ready`
// deciding which variants the fake pipeline cache has, against the documented
// ladder. Returns the differences.
async function ladderDifferences(fns, live, fields, ready) {
  const cache = makeCache({ ...PLAIN_CACHE, flags: cacheFlags(fields) });
  const log = freshLog();
  const returned = fns.select(
    makeContext(cache, log, ready, false),
    cache,
    "rgba16float",
    false,
  );
  await settle();
  const base = removeVariantMask(log.modules[0], featureMask(live));
  const active = Object.fromEntries(fields.map((field) => [field, true]));
  const expected = expectedLadder(base, live, active, ready);
  const observed = {
    requested: log.modules,
    returned: returned ? returned.id : null,
  };
  return JSON.stringify(observed) === JSON.stringify(expected)
    ? null
    : `fields ${fields.join("+")}: ${JSON.stringify(observed)} != documented ${JSON.stringify(expected)}`;
}

function featureMask(live) {
  let hi = 0,
    ext = 0;
  for (const field of live) {
    const { define, word } = FEATURE_DEFINES[field];
    if (word === "Ext") {
      ext |= ShaderDefineExt[define];
    } else {
      hi |= ShaderDefineHi[define];
    }
  }
  return hi + ext * EXT_SCALE;
}

// Per rung: only variants without the rung's features are ready, so the ladder
// must reach that rung and return its variant.
async function rungDifferences(rendererSource) {
  const fns = await buildHarness(
    sliceMarchFunctions(rendererSource ?? worktreeRenderer()),
    featuresModule,
  );
  const live = liveFields(featuresModule);
  const found = {};
  for (const rung of liveRungs(live)) {
    const fields = withNeeds(rung.when);
    const without = featureMask(rung.when);
    const difference = await ladderDifferences(
      fns,
      live,
      fields,
      (variant) => !variantIntersects(variant, without),
    );
    if (difference) {
      found[rung.when.join("+")] = difference;
    }
  }
  return found;
}

// Every live feature active and nothing ready: the ladder requests every rung.
async function fullLadderDifference(rendererSource) {
  const fns = await buildHarness(
    sliceMarchFunctions(rendererSource ?? worktreeRenderer()),
    featuresModule,
  );
  const live = liveFields(featuresModule);
  return ladderDifferences(fns, live, live, () => false);
}

test("each live rung of the fallback ladder returns the variant without its feature when only that one is ready", async () => {
  const live = liveFields(featuresModule);
  assert.ok(liveRungs(live).length > 0, "no live rung was checked");
  assert.deepEqual(await rungDifferences(), {});
});

test("with every live feature active and nothing ready the ladder requests the documented sequence", async () => {
  assert.equal(await fullLadderDifference(), null);
});

test("mutant: each live rung made unreachable in selectCloudMarchPipeline is detected", async () => {
  const live = liveFields(featuresModule);
  for (const rung of liveRungs(live)) {
    const source = replaceOnce(
      worktreeRenderer(),
      rungAnchor(rung),
      rungAnchor(rung).replace("if (", "if (false && "),
    );
    const name = rung.when.join("+");
    const found = await rungDifferences(source);
    assert.ok(found[name], `the dead ${name} rung went unnoticed per rung`);
    assert.notEqual(
      await fullLadderDifference(source),
      null,
      `the dead ${name} rung went unnoticed in the full ladder`,
    );
  }
});

// Execute the real preparation and late-draw caller slices in the existing VM.
function selectedEmissionBlock(source, marker, from = 0) {
  const start = source.indexOf(marker, from);
  assert(start >= 0, marker);
  const open = source.indexOf("{", start);
  let end = open + 1,
    depth = 1;
  for (; depth && end < source.length; end++) {
    if (source[end] === "{") depth++;
    if (source[end] === "}") depth--;
  }
  assert.equal(depth, 0);
  return source.slice(start, end);
}
function selectedEmissionStatement(source, marker, from = 0) {
  const start = source.indexOf(marker, from),
    end = source.indexOf(";", start);
  assert(start >= 0 && end > start, marker);
  return source.slice(start, end + 1);
}
async function selectedEmissionHarness(
  renderer = worktreeRenderer(),
  helpers = {},
  features = featuresModule,
) {
  const start = renderer.indexOf("    const marchFormat = halfResActive");
  const end = renderer.indexOf("    if (!marchPipeline) {", start);
  assert(start >= 0 && end > start);
  const preparation = renderer.slice(start, end);
  const gate = selectedEmissionStatement(
    renderer,
    "    const emitReconstruction =",
  );
  // The draw reads the checkerboard decision the composite makes right after
  // the gate, the colour attachments now built by the checkerboard module and
  // the clipmap group-1 bind; all three are cut from their sources.
  const checkerboardGate = selectedEmissionStatement(
    renderer,
    "    const useCheckerboard =",
    renderer.indexOf(gate),
  );
  const draw = selectedEmissionBlock(
    renderer,
    "    if (!reusedPrimary) {",
    renderer.indexOf(gate),
  );
  const drawHelpers = [
    selectedEmissionBlock(renderer, "function bindCloudClipmapGroup1("),
    currentHelper(CHECKERBOARD_PATH, "buildCloudMarchColorAttachments", {}),
  ].join("\n");
  // The engine builds the mask pipeline only while it is absent, so the slice
  // keeps that guard: it survives later frames until the march selection
  // invalidates it. The shadow pipeline is requested asynchronously for the
  // selected module, through the real request call and its owner, and the
  // last good one keeps drawing until the rig's device settles the compile.
  const maskBlock = selectedEmissionBlock(
    renderer,
    "  if (\n    requireMaskPipeline &&\n    !cache.maskPipeline &&",
  );
  const shadowRequest = selectedEmissionStatement(
    renderer,
    "  requestCloudShadowPipeline(\n    device,\n    cache,",
  );
  const shadowOwner = [
    "function cloudShadowClipmapLayout(",
    "function requestCloudShadowPipeline(",
  ].map((marker) => {
    const begin = renderer.indexOf("export " + marker);
    const end = renderer.indexOf("\n}", begin);
    assert(begin >= 0 && end > begin, marker);
    return renderer.slice(begin + "export ".length, end + 2);
  });
  assert(
    maskBlock.includes("cache.maskPipeline = device.createRenderPipeline(") &&
      shadowRequest.includes('entryPoint: "cloudShadowMain"') &&
      shadowOwner[1].includes("cache.shadowPipeline = pipeline;"),
  );
  const constants = ["CLOUD_HALF_FORMAT", "CLOUD_SHADOW_FORMAT"]
    .map((name) => {
      const match = renderer.match(
        new RegExp("const " + name + "[^=]*=[^;]+;"),
      );
      assert(match);
      return match[0];
    })
    .join("\n");
  const extension =
    constants +
    "\n" +
    selectedEmissionBlock(
      renderer,
      "function cloudReconstructionVariantReady(",
    ) +
    "\n" +
    drawHelpers +
    "\nlet cloudShadowRequestSerial = 0;\n" +
    shadowOwner.join("\n") +
    String.raw`
const shadowCompiles = [];
const createRenderPipelinePreferAsync = (_device, descriptor, onResolved, onRejected) => {
  shadowCompiles.push({ descriptor, onResolved, onRejected });
};
const Stage = { FRAGMENT: 2 };
const makeBindGroupLayout = () => ({});
const uniformBuffer = () => ({});
const texture = () => ({});
const sampler = () => ({});
const storageBuffer = () => ({});
const CLOUD_MARCH_EMITTED_SLOT = 1;
const CLOUD_OWNED_ATTACHMENTS = [{clearValue:{r:-1,g:0,b:0,a:0}}];
const timedCloudPass = (_context,descriptor) => descriptor;
const selectFixedLowCloudMarchPipeline = () => ({ fixedEligible: false, fixedPipeline: null });
requestCloudMarchPipeline.frameCalls = {
  prepare(context,cache,halfResActive,config) {
    const { attempt, frameState } = unownedMarchFrame(context);
    const hdrDefine = 0, targetFormat = "bgra8unorm", weather = null, weatherCurrent = undefined;
    ${preparation}
    return marchPipeline;
  },
  draw(context,cache,attachmentsReady,reusedPrimary,encoder,bindGroup,spatialDraw = undefined) {
    const { attempt, frameState } = unownedMarchFrame(context);
    const config = {}, cloudPreset = { tier: 2 }, data = cache.uniformData, packed = undefined, proceduralCloudsSource = "", marchPipeline = undefined, uploadedQualityFlags = 0, CLOUD_QUALITY_FLAGS_SLOT = 74, scalarZeroSourceFactory = undefined, attemptView = null;
    ${gate}
    ${checkerboardGate}
    ${draw}
    return emitReconstruction;
  },
  nonColor(cache,device,requireMaskPipeline) { const monitor = undefined; ${maskBlock} ${shadowRequest} return {mask:cache.maskPipeline,shadow:cache.shadowPipeline,requested:shadowCompiles.map((c) => c.descriptor)}; },
  settleShadow() { for (const c of shadowCompiles.splice(0)) c.onResolved({ descriptor: c.descriptor }); },
  primary(context,cache,reuseRequested,reuseEmitDepth) { const hdrDefine = 0; ${selectedEmissionStatement(renderer, "    const reuseMarchPipeline =")} return reuseMarchPipeline; },
};`;
  const fns = await buildHarness(
    sliceMarchFunctions(renderer) + "\n" + extension,
    features,
    helpers,
  );
  return { ...fns, frame: fns.request.frameCalls };
}
async function selectedEmissionFixture({
  bake = true,
  retained = false,
  progressive = false,
  preview = false,
  readyActive = false,
  materials = false,
  readyExt,
  renderer,
  helpers,
  features,
} = {}) {
  const fns = await selectedEmissionHarness(renderer, helpers, features),
    cache = makeCache({
      bake,
      slots: [],
      dme: false,
      flags: {
        deepShadowActive: true,
        directionalLightingRequested: retained,
        weatherMaterialsRequested: materials,
        maskPipeline: null,
        shadowPipeline: null,
      },
    }),
    log = freshLog();
  const plain = bake
    ? ShaderDefineHi.CLOUD_NOISE_BAKED_ONLY |
      ShaderDefineHi.CLOUD_MORPHOLOGY_BASE_ONLY
    : 0;
  const base =
    plain | (retained ? ShaderDefineHi.CLOUD_DIRECTIONAL_LIGHTING : 0);
  const active = base | ShaderDefineHi.CLOUD_DEEP_SHADOW_CACHE,
    emit = ShaderDefineHi.CLOUD_MARCH_EMIT_RECONSTRUCTION,
    primary = ShaderDefineHi.CLOUD_PRIMARY_REUSE,
    ext = readyExt ?? (materials ? ShaderDefineExt.CLOUD_WEATHER_MATERIAL : 0),
    gates = new Map();
  const context = makeContext(
    cache,
    log,
    (hi) =>
      hi === (readyActive ? active : base) + ext * EXT_SCALE ||
      (preview && (hi & ShaderDefineHi.CLOUD_LIGHTING_PREVIEW) !== 0) ||
      (hi & primary) !== 0,
    false,
  );
  context.webgpuPipelineCache.getPipeline = (d) => {
    log.async.push(describeDescriptor(d, cache));
    // Pending compiles are keyed by the whole variant, both define words.
    const variant = d.definesHi + (d.definesExt ?? 0) * EXT_SCALE;
    return new Promise((resolve) => {
      assert(!gates.has(variant), "one pending request per variant");
      gates.set(variant, resolve);
    });
  };
  context._device.createRenderPipeline = (descriptor) => ({ descriptor });
  Object.assign(cache, {
    reconstructionEnabled: true,
    attachmentEmitPipeline: {},
    attachmentEmitBindGroup: {},
    attachmentViews: [{}],
    halfView: {},
    // The shadow bind group layout the shadow preparation made earlier in the
    // frame, and the device the shadow compile belongs to.
    shadowBindGroupLayout: {},
    device: context._device,
  });
  const config = { cloudProgressiveStartup: progressive };
  function release(hi) {
    const resolve = gates.get(hi);
    assert(resolve, "requested variant " + hi);
    gates.delete(hi);
    resolve({ id: hi });
  }
  const shadowModuleOf = (pipeline) =>
    pipeline?.descriptor.fragment.module ?? null;
  function frame(half = true, reusedPrimary = false) {
    const shadowBefore = shadowModuleOf(cache.shadowPipeline);
    const ordinary = fns.frame.prepare(context, cache, half, config),
      calls = [],
      drawCalls = [],
      passes = [];
    const encoder = {
      beginRenderPass: (d) => {
        passes.push(d);
        return {
          setPipeline: (p) => calls.push(p),
          setBindGroup() {},
          draw: (n) => {
            drawCalls.push(n);
            assert.equal(n, 3);
          },
          end() {},
        };
      },
    };
    const nonColor = fns.frame.nonColor(cache, context._device, true);
    const shadowWhilePending = shadowModuleOf(nonColor.shadow);
    const shadowRequests = Array.from(nonColor.requested, (d) => ({
      module: d.fragment.module,
      entry: d.fragment.entryPoint,
    }));
    fns.frame.settleShadow();
    const emitted =
      half && ordinary
        ? fns.frame.draw(context, cache, true, reusedPrimary, encoder, {})
        : false;
    const selected = cache.selectedMarchDefinesHi;
    return {
      ordinary: ordinary?.id ?? null,
      selected,
      visible: calls[0]?.id ?? null,
      pipelineSets: calls.length,
      draws: drawCalls.length,
      drawCalls,
      emitted,
      targets: passes[0]?.colorAttachments.length ?? 0,
      halfEmit: cache.halfEmitPipeline?.id ?? null,
      maskModule: nonColor.mask.descriptor.fragment.module,
      shadowBefore,
      shadowWhilePending,
      shadowRequests,
      shadowModule: shadowModuleOf(cache.shadowPipeline),
      selectedModule: state.modules.get(selected),
      requestedStillActive: cache.deepShadowActive,
      retainedStillRequested:
        !retained || cache.directionalLightingRequested === true,
      halfPipeline: cache.halfPipeline?.id ?? null,
      fullPipeline: cache.pipeline?.id ?? null,
    };
  }
  return {
    fns,
    cache,
    context,
    log,
    plain,
    retained,
    base,
    active,
    emit,
    primary,
    ext,
    release,
    pending: () => [...gates.keys()],
    frame,
  };
}
async function selectedEmissionTrace(
  bake,
  renderer,
  retained = false,
  helpers = undefined,
) {
  const f = await selectedEmissionFixture({
    bake,
    renderer,
    retained,
    helpers,
  });
  if (retained) {
    f.fns.request(f.context, f.cache, "rgba16float", true, {});
    f.release(f.plain | f.emit);
    await settle();
  }
  f.fns.request(f.context, f.cache, "rgba16float", true);
  f.release(f.active | f.emit);
  await settle();
  const independentlyReady = f.frame();
  f.fns.request(f.context, f.cache, "rgba16float", true, {
    ...featuresModule.cloudMarchActiveFeatures(f.cache),
    deep: false,
  });
  f.release(f.base | f.emit);
  await settle();
  const matchingReady = f.frame();
  f.release(f.active);
  await settle();
  const upgraded = f.frame();
  return { ...f, independentlyReady, matchingReady, upgraded };
}
function assertSelectedEmissionFamily(row, emit) {
  assert(
    Number.isInteger(row.ordinary),
    "ordinary pipeline id must be an integer",
  );
  assert(
    Number.isInteger(row.visible),
    "visible pipeline id must be an integer",
  );
  assert(
    Number.isInteger(row.selected),
    "selected feature mask must be an integer",
  );
  assert.equal(row.pipelineSets, 1);
  assert.equal(row.draws, 1);
  assert.deepEqual(row.drawCalls, [3], "the visible pass must issue draw(3)");
  assert.equal(
    row.visible & ~emit,
    row.selected,
    "visible march must use selected ordinary feature family",
  );
  assert.equal(row.ordinary, row.selected);
  assert.equal(row.retainedStillRequested, true);
  assert.equal(
    row.maskModule,
    row.selectedModule,
    "mask module follows ordinary selection",
  );
  // The shadow pipeline is compiled asynchronously: a selected module the
  // shadow does not draw yet is requested once, with the shadow entry point;
  // the last good shadow pipeline keeps drawing while that compile is pending;
  // the rig's device then settles it and the shadow follows the selection.
  assert.deepEqual(
    row.shadowRequests,
    row.shadowBefore === row.selectedModule
      ? []
      : [{ module: row.selectedModule, entry: "cloudShadowMain" }],
    "shadow requests the selected module once",
  );
  assert.equal(
    row.shadowWhilePending,
    row.shadowBefore,
    "shadow keeps its last pipeline while the new module compiles",
  );
  assert.equal(
    row.shadowModule,
    row.selectedModule,
    "shadow module follows ordinary selection",
  );
  assert.equal(
    row.requestedStillActive,
    true,
    "requested features must not be dropped",
  );
}
for (const bake of [true, false])
  test(
    "selected emission family remains coherent while independent async variants settle (baked=" +
      bake +
      ")",
    async () => {
      const trace = await selectedEmissionTrace(bake, undefined, bake);
      assert.equal(trace.independentlyReady.selected, trace.base);
      assertSelectedEmissionFamily(trace.independentlyReady, trace.emit);
      assertSelectedEmissionFamily(trace.matchingReady, trace.emit);
      assert.equal(
        trace.matchingReady.emitted,
        true,
        "matching fallback emission must become usable",
      );
      assert.equal(trace.matchingReady.targets, 2);
      assertSelectedEmissionFamily(trace.upgraded, trace.emit);
      assert.equal(
        trace.upgraded.selected,
        trace.active,
        "ready requested family must upgrade",
      );
      assert.equal(trace.upgraded.visible, trace.active | trace.emit);
    },
  );
test("selected emission healthy companions preserve preview, full resolution and primary reuse", async () => {
  const preview = await selectedEmissionFixture({
    preview: true,
    progressive: true,
  });
  const p = preview.frame();
  assert(p.selected & ShaderDefineHi.CLOUD_LIGHTING_PREVIEW);
  assertSelectedEmissionFamily(p, preview.emit);
  assert.equal(p.halfEmit, null);
  assert.equal(p.emitted, false);
  assert.equal(p.targets, 1);
  const full = await selectedEmissionFixture();
  const r = full.frame(false);
  assert.equal(r.visible, null);
  assert.equal(r.halfPipeline, null);
  assert.equal(r.halfEmit, null);
  assert.equal(r.fullPipeline, r.selected);
  assert.equal(r.maskModule, r.selectedModule);
  assert.equal(
    full.log.modules.some((hi) => (hi & full.emit) !== 0),
    false,
  );
  const reuse = await selectedEmissionFixture({ bake: false });
  const ordinary = reuse.frame();
  const primary = reuse.fns.frame.primary(
    reuse.context,
    reuse.cache,
    true,
    true,
  );
  assert(primary);
  assert.equal(primary.id & ~(reuse.primary | reuse.emit), ordinary.selected);
  assert.equal(reuse.cache.selectedMarchDefinesHi, ordinary.selected);
  assert.equal(reuse.log.sync.at(-1).entry, "fragmentCloudPrimaryMain");
  assert.deepEqual(Array.from(reuse.log.sync.at(-1).targets), [
    "rgba16float",
    "r8unorm",
    "rg32float",
  ]);
  const skipped = reuse.frame(true, true);
  assert.equal(
    skipped.draws,
    0,
    "primary reuse must skip the ordinary half march",
  );
});

test("selected emission callsite and selector override inerts lose the same family oracle", async () => {
  const healthy = await selectedEmissionTrace(true, undefined, true);
  assertSelectedEmissionFamily(healthy.independentlyReady, healthy.emit);
  const renderer = worktreeRenderer();
  const oldCall =
    "    cache.halfEmitPipeline =\n      halfResActive &&\n      marchPipeline &&\n      !cache.usingStartupPreview &&\n      cache.reconstructionEnabled\n        ? requestCloudMarchPipeline(context, cache, CLOUD_HALF_FORMAT, true)\n        : null;";
  const callsite = replaceOnce(
    renderer,
    selectedEmissionStatement(renderer, "    cache.halfEmitPipeline ="),
    oldCall,
  );
  // The selected-recipe rule lives in the recipe module's cloudMarchDefines.
  const override = {
    [RECIPE_PATH]: replaceOnce(
      lf(fs.readFileSync(path.join(root, RECIPE_PATH), "utf8")),
      "  if (features.selectedDefinesHi !== undefined) {",
      "  if (false && features.selectedDefinesHi !== undefined) {",
    ),
  };
  for (const [source, helpers] of [
    [callsite, undefined],
    [renderer, override],
  ]) {
    const trace = await selectedEmissionTrace(true, source, true, helpers);
    assert.throws(
      () => assertSelectedEmissionFamily(trace.independentlyReady, trace.emit),
      /visible march must use selected ordinary feature family/,
    );
    assert.equal(
      trace.upgraded.ordinary,
      trace.active,
      "ordinary requested-family upgrade stays healthy under the inert",
    );
    assert.equal(trace.upgraded.maskModule, trace.upgraded.selectedModule);
    assert.equal(trace.upgraded.shadowModule, trace.upgraded.selectedModule);
  }
});

// The bound emitting half march carries the selected recipe's extended word,
// executed through the real preparation slice with typed materials requested.
// A typed selection binds the typed emitting family; an ordinary fallback
// selected while typed materials are requested binds the ordinary emitting
// family, whose high word equals the active recipe's.
async function selectedEmissionExtTrace(typedSelected, options = {}) {
  const f = await selectedEmissionFixture({
    bake: true,
    materials: true,
    readyActive: !typedSelected,
    readyExt: typedSelected ? ShaderDefineExt.CLOUD_WEATHER_MATERIAL : 0,
    ...options,
  });
  const config = { cloudProgressiveStartup: false };
  f.fns.frame.prepare(f.context, f.cache, true, config);
  for (const variant of f.pending()) {
    if ((variantWord(variant, "Hi") & f.emit) !== 0) {
      f.release(variant);
    }
  }
  await settle();
  f.fns.frame.prepare(f.context, f.cache, true, config);
  return {
    selectedHi: f.cache.selectedMarchDefinesHi,
    selectedExt: f.cache.selectedMarchDefinesExt,
    bound: f.cache.halfEmitPipeline?.id ?? null,
    active: f.active,
    base: f.base,
    emit: f.emit,
  };
}
function assertSelectedEmissionExt(trace) {
  assert.equal(
    trace.bound,
    (trace.selectedHi | trace.emit) + trace.selectedExt * EXT_SCALE,
    "the bound emitting pipeline is the selected recipe's, both define words",
  );
}
const SELECTED_EXT_CASES = [
  {
    name: "typed selection",
    typed: true,
    expect: (t) =>
      t.selectedHi === t.base &&
      t.selectedExt === ShaderDefineExt.CLOUD_WEATHER_MATERIAL,
  },
  {
    name: "ordinary fallback while typed materials are requested",
    typed: false,
    expect: (t) => t.selectedHi === t.active && t.selectedExt === 0,
  },
];
async function selectedEmissionExtVerdicts(options) {
  const verdicts = [];
  for (const { name, typed, expect } of SELECTED_EXT_CASES) {
    const trace = await selectedEmissionExtTrace(typed, options);
    assert.ok(expect(trace), name + ": the ladder selected the case's recipe");
    try {
      assertSelectedEmissionExt(trace);
      verdicts.push("green");
    } catch (error) {
      assert.match(error.message, /the selected recipe's, both define words/);
      verdicts.push("red");
    }
  }
  return verdicts;
}

test("selected emission binds the selected recipe's extended word for a typed selection and for an ordinary fallback", async () => {
  assert.deepEqual(await selectedEmissionExtVerdicts(), ["green", "green"]);
});

// The renderer's two emitting half-march requests, one argument a line: the
// bound request carries the selected recipe, the warm one the active recipe.
const SELECTED_EXT_LINE =
  "            selectedDefinesExt: cache.selectedMarchDefinesExt,\n";
const BOUND_EMISSION_REQUEST =
  "? requestCloudMarchPipeline(\n" +
  "          context,\n" +
  "          cache,\n" +
  "          CLOUD_HALF_FORMAT,\n" +
  "          true,\n" +
  "          {\n" +
  "            selectedDefinesHi: cache.selectedMarchDefinesHi,\n" +
  SELECTED_EXT_LINE +
  "          },\n" +
  "          hdrDefine,\n" +
  "        )";
const ACTIVE_EMISSION_REQUEST =
  "? requestCloudMarchPipeline(\n" +
  "          context,\n" +
  "          cache,\n" +
  "          CLOUD_HALF_FORMAT,\n" +
  "          true,\n" +
  "          undefined,\n" +
  "          hdrDefine,\n" +
  "        )";
const WARM_EMISSION_CALL =
  "requestCloudMarchPipeline(\n" +
  "        context,\n" +
  "        cache,\n" +
  "        CLOUD_HALF_FORMAT,\n" +
  "        true,\n" +
  "        undefined,\n" +
  "        hdrDefine,\n" +
  "      );\n";
const WARM_EMISSION_REQUEST = "      " + WARM_EMISSION_CALL;

test("selected emission Ext mutants: each is red on its own case", async () => {
  const renderer = worktreeRenderer();
  const callsite = replaceOnce(
    renderer,
    BOUND_EMISSION_REQUEST,
    BOUND_EMISSION_REQUEST.replace(SELECTED_EXT_LINE, ""),
  );
  const reselected = replaceOnce(
    renderer,
    BOUND_EMISSION_REQUEST,
    ACTIVE_EMISSION_REQUEST,
  );
  const inertFeatures = await mutatedFeatures([
    [
      "    (features.primaryReuseDefinesHi === undefined\n      ? features.selectedDefinesExt\n      : undefined) ??",
      "    (false && features.primaryReuseDefinesHi === undefined\n      ? features.selectedDefinesExt\n      : undefined) ??",
    ],
  ]);
  const mutants = [
    {
      name: "the call site passes no selected Ext word",
      options: { renderer: callsite },
      verdicts: ["red", "green"],
    },
    {
      name: "the selected Ext word made unreachable in the features module",
      options: { features: inertFeatures },
      verdicts: ["red", "green"],
    },
    {
      name: "the emitting request reselected from the active features",
      options: { renderer: reselected },
      verdicts: ["red", "red"],
    },
  ];
  for (const { name, options, verdicts } of mutants) {
    assert.deepEqual(
      await selectedEmissionExtVerdicts(options),
      verdicts,
      name,
    );
  }
});

// The frame's emitting half march requests, executed through the real
// preparation slice. While the ladder draws a simpler variant, the bound
// emitting pipeline is the selected recipe's and the active recipe's emitting
// pipeline is requested beside it, never bound.
async function warmEmissionTrace(renderer, readyActive = false) {
  const f = await selectedEmissionFixture({
    bake: true,
    renderer,
    readyActive,
  });
  const config = { cloudProgressiveStartup: false };
  const emitting = () =>
    f.log.async.filter((d) => (d.definesHi & f.emit) !== 0);
  const requestedBefore = f.log.async.length + f.log.sync.length;
  f.fns.frame.prepare(f.context, f.cache, true, config);
  const firstFrame = {
    selected: f.cache.selectedMarchDefinesHi,
    emitting: emitting().map((d) => d.definesHi),
    emittingTargets: emitting().map((d) => d.targets.length),
    bound: f.cache.halfEmitPipeline?.id ?? null,
    requests: f.log.async.length + f.log.sync.length - requestedBefore,
  };
  // Settle every emitting compile the first frame started.
  for (const hi of firstFrame.emitting) {
    f.release(hi);
  }
  await settle();
  const afterSettle = f.log.async.length + f.log.sync.length;
  const lookupsBefore = f.log.modules.length;
  f.fns.frame.prepare(f.context, f.cache, true, config);
  const secondFrame = {
    selected: f.cache.selectedMarchDefinesHi,
    bound: f.cache.halfEmitPipeline?.id ?? null,
    requests: f.log.async.length + f.log.sync.length - afterSettle,
    moduleLookups: f.log.modules.length - lookupsBefore,
  };
  return { ...f, firstFrame, secondFrame };
}
// The emitting pipeline is requested with the selected recipe.
function assertBoundEmissionRecipe(trace) {
  assert.ok(
    trace.firstFrame.emitting.includes(trace.firstFrame.selected | trace.emit),
    "the emitting pipeline is requested with the selected recipe",
  );
}
// The emitting variant of the active recipe is requested in the same frame.
function assertWarmEmissionRequested(trace) {
  assert.notEqual(
    trace.active,
    trace.firstFrame.selected,
    "ladder is climbing",
  );
  assert.ok(
    trace.firstFrame.emitting.includes(trace.active | trace.emit),
    "the active recipe's emitting pipeline is requested while a simpler one draws",
  );
  assert.deepEqual(
    trace.firstFrame.emittingTargets,
    trace.firstFrame.emitting.map(() => 2),
    "both requests are emitting pipelines with the emitted-depth target",
  );
}
// Both emitting pipelines are ready and the frame binds the selected recipe's.
function assertWarmEmissionNotBound(trace) {
  assert.equal(
    trace.secondFrame.bound,
    trace.secondFrame.selected | trace.emit,
    "the warm request's pipeline must never become cache.halfEmitPipeline",
  );
  assert.equal(
    trace.secondFrame.selected,
    trace.firstFrame.selected,
    "the warm request moves no selected-variant state",
  );
}
const WARM_ORACLES = [
  [assertBoundEmissionRecipe, /requested with the selected recipe/],
  [assertWarmEmissionRequested, /requested while a simpler one draws/],
  [assertWarmEmissionNotBound, /must never become cache.halfEmitPipeline/],
];
function warmOracleVerdicts(trace) {
  return WARM_ORACLES.map(([oracle, message]) => {
    try {
      oracle(trace);
      return "green";
    } catch (error) {
      assert.match(error.message, message);
      return "red";
    }
  });
}

test("warm emission (a): while a simpler variant draws the emitting pipeline is requested with the selected recipe", async () => {
  const trace = await warmEmissionTrace();
  assert.equal(trace.firstFrame.selected, trace.base);
  assert.notEqual(trace.firstFrame.selected, trace.active);
  assertBoundEmissionRecipe(trace);
});

test("warm emission (b): while a simpler variant draws the active recipe's emitting pipeline is requested as well", async () => {
  const trace = await warmEmissionTrace();
  assertWarmEmissionRequested(trace);
  assert.deepEqual(
    [...trace.firstFrame.emitting].sort(),
    [trace.base | trace.emit, trace.active | trace.emit].sort(),
    "exactly the selected and the active emitting variants compile",
  );
  assert.equal(
    trace.secondFrame.requests,
    0,
    "once both emitting variants are in the pipeline map a frame compiles nothing",
  );
});

test("warm emission (c): the warm request's ready pipeline is not what cache.halfEmitPipeline holds", async () => {
  const trace = await warmEmissionTrace();
  assertWarmEmissionNotBound(trace);
  assert.equal(trace.secondFrame.bound, trace.base | trace.emit);
});

test("warm emission: once the ladder reaches the active recipe the warm request is a pipeline map hit", async () => {
  const trace = await warmEmissionTrace(undefined, true);
  assert.equal(trace.firstFrame.selected, trace.active);
  assert.deepEqual(
    trace.firstFrame.emitting,
    [trace.active | trace.emit],
    "one emitting compile, not two",
  );
  assert.equal(trace.secondFrame.bound, trace.active | trace.emit);
  assert.equal(trace.secondFrame.requests, 0);
  // A steady frame makes three march requests, all pipeline map hits: the
  // ladder's, the bound emitting one and the warm one. Without the warm
  // request it makes two.
  assert.equal(trace.secondFrame.moduleLookups, 3);
  const without = await warmEmissionTrace(
    replaceOnce(worktreeRenderer(), WARM_EMISSION_REQUEST, ""),
    true,
  );
  assert.equal(without.secondFrame.moduleLookups, 2);
});

test("warm emission mutants: each is red on its own case", async () => {
  const renderer = worktreeRenderer();
  const warm = WARM_EMISSION_REQUEST;
  const bound = BOUND_EMISSION_REQUEST;
  const mutants = [
    {
      name: "the warm request removed",
      source: replaceOnce(renderer, warm, ""),
      verdicts: ["green", "red", "green"],
    },
    {
      name: "the warm request's result assigned to cache.halfEmitPipeline",
      source: replaceOnce(
        renderer,
        warm,
        "      cache.halfEmitPipeline = " + WARM_EMISSION_CALL,
      ),
      verdicts: ["green", "green", "red"],
    },
    {
      name: "the bound request made with the active recipe",
      source: replaceOnce(renderer, bound, ACTIVE_EMISSION_REQUEST),
      verdicts: ["red", "green", "red"],
    },
  ];
  assert.deepEqual(warmOracleVerdicts(await warmEmissionTrace()), [
    "green",
    "green",
    "green",
  ]);
  for (const { name, source, verdicts } of mutants) {
    assert.deepEqual(
      warmOracleVerdicts(await warmEmissionTrace(source)),
      verdicts,
      name,
    );
  }
});

test("selected emission mask and shadow invalidation made unreachable loses the module oracle", async () => {
  const healthy = await selectedEmissionTrace(true, undefined, true);
  assertSelectedEmissionFamily(healthy.upgraded, healthy.emit);
  const renderer = worktreeRenderer();
  const pipelines = lf(
    fs.readFileSync(path.join(root, PIPELINES_PATH), "utf8"),
  );
  // The march request publishes the selected module and drops the mask
  // pipeline; the shadow pipeline is replaced by its own request, once per
  // module, and installed only when that compile resolves.
  const kept = "    cache.maskShaderModule = module;\n";
  const maskNull = "    cache.maskPipeline = null;\n";
  const mutants = [
    {
      name: "the invalidation after the module publish unreachable",
      helpers: {
        [PIPELINES_PATH]: replaceOnce(
          pipelines,
          kept + maskNull,
          kept + "    return ready;\n",
        ),
      },
      message: /mask module follows ordinary selection/,
    },
    {
      name: "mask invalidation dropped",
      helpers: {
        [PIPELINES_PATH]: replaceOnce(pipelines, kept + maskNull, kept),
      },
      message: /mask module follows ordinary selection/,
    },
    {
      name: "the shadow's per-module request made unreachable",
      source: replaceOnce(
        renderer,
        "    (cache.shadowPipeline && cache.shadowPipelineModule === module) ||\n",
        "    cache.shadowPipeline ||\n",
      ),
      message: /shadow requests the selected module once/,
    },
    {
      name: "the shadow install made unreachable",
      source: replaceOnce(
        renderer,
        "          cache.shadowPipeline = pipeline;\n",
        "          if (false) cache.shadowPipeline = pipeline;\n",
      ),
      message: /shadow module follows ordinary selection/,
    },
    {
      name: "the shadow dropped with the mask while its compile is pending",
      helpers: {
        [PIPELINES_PATH]: replaceOnce(
          pipelines,
          kept + maskNull,
          kept + maskNull + "    cache.shadowPipeline = null;\n",
        ),
      },
      message: /shadow keeps its last pipeline while the new module compiles/,
    },
  ];
  for (const { name, source, helpers, message } of mutants) {
    const trace = await selectedEmissionTrace(true, source, true, helpers);
    assert.throws(
      () => assertSelectedEmissionFamily(trace.upgraded, trace.emit),
      message,
      name,
    );
    assert.equal(
      trace.upgraded.ordinary,
      trace.active,
      name + ": the ordinary upgrade stays healthy",
    );
    assert.equal(
      trace.upgraded.visible,
      trace.active | trace.emit,
      name + ": the emitting variant still follows the selection",
    );
  }
});

async function assertExtendedRequests({
  features = featuresModule,
  renderer = worktreeRenderer(),
  helpers = {},
} = {}) {
  const fns = await buildHarness(
    sliceMarchFunctions(renderer),
    features,
    helpers,
  );
  const materialBit = ShaderDefineExt.CLOUD_WEATHER_MATERIAL;
  const pendingCache = makeCache({
    ...PLAIN_CACHE,
    flags: { weatherMaterialsRequested: true },
  });
  let log = freshLog();
  const fallback = fns.select(
    makeContext(
      pendingCache,
      log,
      (variant) => variantWord(variant, "Ext") === 0,
      false,
    ),
    pendingCache,
    "rgba16float",
    false,
  );
  assert.ok(
    fallback,
    "pending typed recipe must retain the complete zero-Ext detailed fallback",
  );
  assert.deepEqual(
    log.modules.map((variant) => variantWord(variant, "Ext")),
    [materialBit, 0],
    "module cache observes typed request followed by ordinary fallback",
  );
  assert.equal(log.sync[0].definesExt, materialBit);
  assert.equal(
    log.sync[1].definesExt,
    undefined,
    "zero-Ext descriptor fixture remains unchanged",
  );
  assert.equal(pendingCache.selectedMarchDefinesExt, 0);
  assert.equal(
    pendingCache.marchPipelines.size,
    2,
    "typed and ordinary variants occupy different pipeline keys",
  );
  assert.notEqual(
    state.modules.get(log.modules[0]),
    state.modules.get(log.modules[1]),
    "typed and ordinary module objects do not alias",
  );

  const readyCache = makeCache({
    ...PLAIN_CACHE,
    flags: { weatherMaterialsRequested: true },
  });
  log = freshLog();
  const context = makeContext(readyCache, log, () => true, false);
  const selected = fns.select(context, readyCache, "rgba16float", false);
  assert.ok(selected);
  assert.equal(readyCache.selectedMarchDefinesExt, materialBit);
  assert.equal(readyCache.maskShaderModule, state.modules.get(selected.id));
  fns.request(context, readyCache, "rgba16float", false, {
    primaryReuseDefinesHi: readyCache.selectedMarchDefinesHi,
    primaryReuseDefinesExt: readyCache.selectedMarchDefinesExt,
  });
  assert.equal(
    log.sync.at(-1).definesExt,
    materialBit,
    "primary reuse retains the selected Ext word",
  );
  assert.equal(variantWord(log.modules.at(-1), "Ext"), materialBit);
  fns.request(context, readyCache, "rgba16float", false, {
    materials: true,
    preview: true,
  });
  assert.equal(
    variantWord(log.modules.at(-1), "Ext"),
    0,
    "preview excludes typed material",
  );
}
test("extended material requests retain module identity, cache separation, exact reuse and ordinary fallback", async () => {
  await assertExtendedRequests();
});
test("mutant: Ext forwarding, cache key, material fallback and primary reuse made inert are detected", async () => {
  const renderer = worktreeRenderer();
  await assert.rejects(
    () =>
      assertExtendedRequests({
        renderer: replaceOnce(
          renderer,
          "if (!pipeline && !preview && active.materials) {",
          "if (false && !pipeline && !preview && active.materials) {",
        ),
      }),
    assert.AssertionError,
  );
  const pipelines = lf(
    fs.readFileSync(path.join(root, PIPELINES_PATH), "utf8"),
  );
  await assert.rejects(
    () =>
      assertExtendedRequests({
        helpers: {
          [PIPELINES_PATH]: replaceOnce(
            pipelines,
            "    moduleDefinesHi,\n    definesExt,\n    definesExt2,\n  );",
            "    moduleDefinesHi,\n    0,\n    definesExt2,\n  );",
          ),
        },
      }),
    assert.AssertionError,
  );
  await assert.rejects(
    () =>
      assertExtendedRequests({
        helpers: {
          [PIPELINES_PATH]: replaceOnce(
            pipelines,
            'const ordinaryKey = `${format}:${definesHi}${definesExt ? `:ext=${definesExt}` : ""}',
            "const ordinaryKey = `${format}:${definesHi}",
          ),
        },
      }),
    assert.AssertionError,
  );
  const muted = await mutatedFeatures([
    [
      "features.primaryReuseDefinesExt ??",
      "(features.primaryReuseDefinesExt !== undefined ? 0 : undefined) ??",
    ],
  ]);
  await assert.rejects(
    () => assertExtendedRequests({ features: muted }),
    assert.AssertionError,
  );
});
