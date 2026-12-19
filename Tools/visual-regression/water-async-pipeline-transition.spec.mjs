// water-async-pipeline-transition.spec.mjs — verification spec for async water shader compilation and smooth transition.
// @purpose Verifies non-blocking asynchronous compute and render pipeline compilation for OceanRenderer, fallback pipeline retention during ENHANCED_OCEAN toggles in GlobeSurfaceRenderer, and smooth transition ramps. The globe material's water mask (MATERIAL_APPLY) is executed and pinned in globe-classic-ocean-default-parity.spec.mjs section H.
// @status ACTIVE
//
// Tests 1-6 pin the shipped structure (and run the real tier module for the fade, the stash and the Tier 2 decision); test 7 pins the call sites of the async entry resolve and the cached fallback and runs against a copy without them (water-spec-mutants.mjs).
//
// Run: node --test Tools/visual-regression/water-async-pipeline-transition.spec.mjs

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { enableEngineTsResolution } from "./lib/engine-ts-resolver.mjs";
import {
  assertCallSiteLive,
  assertInertnessMutantTurnsRed,
  stripUses,
} from "./water-spec-mutants.mjs";
import { readEngineShader } from "./lib/engine-shader-source.mjs";

enableEngineTsResolution();

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..");

// The tier logic lives in WebGPUGlobeSurfaceOceanTiers.ts; these tests run the real
// module instead of reading its text.
const {
  GlobeOceanTierTransition,
  resolveUnderwaterTier,
  stashResolvedPipelinesAsFallback,
} = await import(
  pathToFileURL(
    path.join(
      root,
      "packages/engine/Source/Renderer/WebGPU/WebGPUGlobeSurfaceOceanTiers.ts",
    ),
  ).href
);

const globeTypesPath = path.join(
  root,
  "packages/engine/Source/Renderer/WebGPU/WebGPUGlobeSurfaceTypes.ts",
);
const globePipelinesPath = path.join(
  root,
  "packages/engine/Source/Renderer/WebGPU/WebGPUGlobeSurfacePipelines.ts",
);
const globeRendererPath = path.join(
  root,
  "packages/engine/Source/Renderer/WebGPU/WebGPUGlobeSurfaceRenderer.ts",
);
const globeCameraUBPath = path.join(
  root,
  "packages/engine/Source/Renderer/WebGPU/WebGPUGlobeSurfaceCameraUB.ts",
);
const oceanRendererPath = path.join(
  root,
  "packages/engine/Source/Renderer/WebGPU/WebGPUOceanRenderer.ts",
);

const globeTypesSrc = fs.readFileSync(globeTypesPath, "utf8");
const globePipelinesSrc = fs.readFileSync(globePipelinesPath, "utf8");
const globeRendererSrc = fs.readFileSync(globeRendererPath, "utf8");
const globeCameraUBSrc = fs.readFileSync(globeCameraUBPath, "utf8");
const globeWgslSrc = readEngineShader(
  "Shaders/WebGPU/Globe/GlobeTerrain.wgsl",
  { eol: "native" },
);
const oceanRendererSrc = fs.readFileSync(oceanRendererPath, "utf8");
// The ocean's compute and render pipeline requests are built in
// WebGPUOceanPipelineSetup.ts; the dispatch gate and warmup stay in the renderer.
const oceanPipelineSetupSrc = fs.readFileSync(
  path.join(
    root,
    "packages/engine/Source/Renderer/WebGPU/WebGPUOceanPipelineSetup.ts",
  ),
  "utf8",
);
// LF copies, so method and function bodies are cut the same on every checkout.
const globeRendererLf = globeRendererSrc.split("\r\n").join("\n");
const globePipelinesLf = globePipelinesSrc.split("\r\n").join("\n");

// Every `_apply...State` flip of the globe renderer that wipes `_pipelineCache`,
// classified. "stash": the flip changes only shader defines, so the resolved
// pipelines stay valid for the layout and are kept as fallbacks while the new
// variant compiles. "drop": the flip swaps the pipeline layout
// (`_toroidalPipelineLayout`, WebGPUGlobeSurfacePipelines.ts), so no pipeline
// built for the old layout may stand in and the fallbacks are cleared. A new
// flip must be added here, on its merits, before this spec passes.
const PIPELINE_CACHE_FLIPS = [
  ["_applyEnhancedOceanState", "stash"],
  ["_applyWaterProviderParityState", "stash"],
  ["_applyUnderwaterOpticsState", "stash"],
  ["_applySurfaceWeatheringState", "stash"],
  ["_applyTerrainPbrSynthesisState", "stash"],
  ["_applyToroidalClipmapState", "drop"],
];

/**
 * `_invalidatePipelines(stashFallback = true)`, read from the renderer: the
 * stash arm and the drop arm, each followed by the clear both arms share.
 */
function invalidateArms() {
  const start = globeRendererLf.search(
    /\b_invalidatePipelines\(stashFallback = true\): void \{/,
  );
  assert.ok(
    start >= 0,
    "_invalidatePipelines is a method of the globe renderer",
  );
  const end = globeRendererLf.indexOf("\n  }\n", start);
  assert.ok(end > start, "_invalidatePipelines has a closed body");
  const arms =
    /if \(stashFallback\) \{([\s\S]*?)\} else \{([\s\S]*?)\}\n([\s\S]*)$/.exec(
      globeRendererLf.slice(start, end),
    );
  assert.ok(arms, "_invalidatePipelines stashes or drops, then clears");
  return { stash: arms[1] + arms[3], drop: arms[2] + arms[3] };
}

/**
 * The body of one renderer `_apply...State(enabled: boolean)` method, with a
 * call of `_invalidatePipelines` replaced by the arm it runs (no argument: the
 * stash arm; `false`: the drop arm), so a flip is read for what it does.
 */
function flipBody(name) {
  const start = globeRendererLf.search(
    new RegExp(`\\b${name}\\(enabled: boolean\\): void \\{`),
  );
  assert.ok(start >= 0, `${name} is a method of the globe renderer`);
  const end = globeRendererLf.indexOf("\n  }\n", start);
  assert.ok(end > start, `${name} has a closed body`);
  const arms = invalidateArms();
  return globeRendererLf
    .slice(start, end)
    .replaceAll("this._invalidatePipelines();", arms.stash)
    .replaceAll("this._invalidatePipelines(false);", arms.drop);
}

/** The flips in PIPELINE_CACHE_FLIPS are exactly the renderer's flips that clear `_pipelineCache`. */
function assertPipelineCacheFlipCensus() {
  const declared = [
    ...globeRendererLf.matchAll(
      /^ {2}(?:public |private )?(_apply\w+State)\(enabled: boolean\): void \{/gm,
    ),
  ].map((match) => match[1]);
  const clearing = declared
    .filter((name) => /this\._pipelineCache\.clear\(\);/.test(flipBody(name)))
    .sort();
  assert.deepEqual(
    clearing,
    PIPELINE_CACHE_FLIPS.map(([name]) => name).sort(),
    "every renderer flip that clears _pipelineCache is classified in PIPELINE_CACHE_FLIPS, and no other",
  );
}

test("1. GlobePipelineEntry and resolveGlobePipelineEntry retain fallbackPipeline during async compile", () => {
  assert.match(
    globeTypesSrc,
    /fallbackPipeline\?:\s*GPURenderPipeline\s*\|\s*null;/,
    "GlobePipelineEntry must carry optional fallbackPipeline",
  );
  const resolveStart = globePipelinesLf.indexOf(
    "export function resolveGlobePipelineEntry(",
  );
  assert.ok(resolveStart >= 0, "resolveGlobePipelineEntry is exported");
  const resolveEnd = globePipelinesLf.indexOf("\n}\n", resolveStart);
  assert.ok(
    resolveEnd > resolveStart,
    "resolveGlobePipelineEntry has a closed body",
  );
  const resolveBody = globePipelinesLf.slice(resolveStart, resolveEnd);
  assert.match(
    resolveBody,
    /return\s+entry\.fallbackPipeline\s*\?\?\s*null;/,
    "resolveGlobePipelineEntry must return entry.fallbackPipeline while pending",
  );
  assert.match(
    globePipelinesSrc,
    /entry\.fallbackPipeline\s*=\s*null;\s*entry\.pending\s*=\s*false;\s*host\._noteEnhancedOceanPipelineResolved\?\.\(entry\);/,
    "resolveGlobePipelineEntry must clear fallbackPipeline and notify host when async compile resolves",
  );
  assert.match(
    globePipelinesSrc,
    /fallbackPipeline:\s*host\._fallbackPipelineCache\?\.get\(cacheKey\)\s*\?\?\s*null/,
    "pipeline selectors must seed fallbackPipeline from host._fallbackPipelineCache",
  );
});

test("2. WebGPUGlobeSurfaceRenderer preserves prior pipelines on _applyEnhancedOceanState and computes smooth deficit ramp", () => {
  assert.match(
    globeRendererSrc,
    /public\s+_fallbackPipelineCache:\s*Map<string,\s*GPURenderPipeline>\s*=\s*new\s+Map\(\);/,
    "Renderer must own _fallbackPipelineCache",
  );
  // The stash runs in the renderer before the cache is wiped, in every flip
  // that keeps the pipeline layout (PIPELINE_CACHE_FLIPS); the one flip that
  // changes the layout drops the fallbacks instead.
  const stashThenClear =
    /stashResolvedPipelinesAsFallback\(\s*this\._pipelineCache,\s*this\._fallbackPipelineCache,?\s*\);[\s\S]*?this\._pipelineCache\.clear\(\);/;
  const dropThenClear =
    /this\._fallbackPipelineCache\.clear\(\);[\s\S]*?this\._pipelineCache\.clear\(\);/;
  assertPipelineCacheFlipCensus();
  for (const [name, kind] of PIPELINE_CACHE_FLIPS) {
    const body = flipBody(name);
    if (kind === "stash") {
      assert.match(
        body,
        stashThenClear,
        `${name} must stash resolved pipelines as fallbacks before clearing _pipelineCache`,
      );
    } else {
      assert.match(
        body,
        dropThenClear,
        `${name} changes the pipeline layout: it must drop the fallbacks before clearing _pipelineCache`,
      );
      assert.doesNotMatch(
        body,
        /stashResolvedPipelinesAsFallback\(/,
        `${name} must not keep a pipeline built for the other layout as a fallback`,
      );
    }
  }
  // A stash runs inline or through `_invalidatePipelines()`, whose own stash
  // site is one of the renderer's; every call of the helper counts as a stash.
  assert.equal(
    (
      invalidateArms().stash.match(
        /stashResolvedPipelinesAsFallback\(\s*this\._pipelineCache,/g,
      ) ?? []
    ).length,
    1,
    "_invalidatePipelines stashes once in its stash arm",
  );
  assert.equal(
    PIPELINE_CACHE_FLIPS.filter(([, kind]) => kind === "stash").length,
    (
      globeRendererSrc.match(
        /stashResolvedPipelinesAsFallback\(\s*this\._pipelineCache,/g,
      ) ?? []
    ).length -
      1 +
      (globeRendererSrc.match(/this\._invalidatePipelines\(\);/g) ?? []).length,
    "every stash of _pipelineCache in the renderer is a classified flip",
  );
  // And the stash itself, run on the real function: a resolved pipeline, or a pending
  // entry's own fallback, survives the wipe; an empty cache leaves the fallbacks alone.
  const resolved = { name: "tier1" };
  const prior = { name: "tier0" };
  const fallbacks = new Map([["stale", { name: "stale" }]]);
  stashResolvedPipelinesAsFallback(
    new Map([
      ["a", { pipeline: resolved, fallbackPipeline: null }],
      ["b", { pipeline: null, fallbackPipeline: prior }],
      ["c", { pipeline: null, fallbackPipeline: null }],
    ]),
    fallbacks,
  );
  assert.deepEqual([...fallbacks.keys()], ["a", "b"]);
  assert.equal(fallbacks.get("a"), resolved);
  assert.equal(fallbacks.get("b"), prior);
  stashResolvedPipelinesAsFallback(new Map(), fallbacks);
  assert.deepEqual(
    [...fallbacks.keys()],
    ["a", "b"],
    "the second flip of a compound change must not drop the fallbacks the first one kept",
  );
  assert.match(
    globeRendererSrc,
    /public\s+_getOceanTransitionDeficit\(\):\s*number/,
    "Renderer must expose _getOceanTransitionDeficit()",
  );
  assert.match(
    globeCameraUBSrc,
    /host\._getOceanTransitionDeficit\s*\?\s*host\._getOceanTransitionDeficit\(\)\s*:\s*0/,
    "CameraUB must pack _getOceanTransitionDeficit into camera._pad4 slot",
  );

  // The deficit ramp, read from the shipped GlobeOceanTierTransition on a fake clock
  // rather than from a copy of its formula.
  let nowMs = 1000;
  const transition = new GlobeOceanTierTransition(() => nowMs);
  transition.onEnhancedChanged(true, true);
  assert.equal(transition.deficit, 1.0, "deficit holds at 1.0 while pending");
  const entry = {};
  transition.stamp(entry, true);
  transition.noteResolved(entry);
  const deficitAt = (elapsedMs, frame) => {
    nowMs = 1000 + elapsedMs;
    transition.beginFrame(frame);
    return transition.deficit;
  };
  assert.equal(
    deficitAt(0, 1),
    1.0,
    "deficit starts at 1.0 (0% enhanced offset)",
  );
  assert.equal(deficitAt(300, 2), 0.5, "deficit is 0.5 at midpoint");
  let prev = 1.0;
  for (let ms = 10, frame = 3; ms <= 590; ms += 10, frame++) {
    const cur = deficitAt(ms, frame);
    assert.ok(cur <= prev, `deficit must decrease monotonically at ${ms}ms`);
    prev = cur;
  }
  assert.equal(deficitAt(600, 100), 0.0, "deficit reaches 0.0 at 600ms");
  const stale = {};
  transition.invalidate();
  transition.onEnhancedChanged(false, true);
  transition.stamp(stale, true);
  transition.invalidate();
  transition.noteResolved(stale);
  assert.equal(
    transition.deficit,
    0.0,
    "a resolution from before a cache wipe must not restart the fade",
  );
});

test("3. GlobeTerrain.wgsl applies oceanTransition ramp and masks foamFactor", () => {
  assert.match(
    globeWgslSrc,
    /foamFactor\s*=\s*computeFoam\(waveN,\s*distance\)\s*\*\s*waterMaskValue;/,
    "shared wave block must mask foamFactor by waterMaskValue",
  );
  assert.match(
    globeWgslSrc,
    /let\s+oceanTransition\s*=\s*1\.0\s*-\s*clamp\(camera\.oceanTransitionDeficit,\s*0\.0,\s*1\.0\);/,
    "ENHANCED_OCEAN must derive oceanTransition from camera.oceanTransitionDeficit",
  );
  assert.match(
    globeWgslSrc,
    /let\s+waterOffset\s*=\s*\(blendedBase\s*-\s*baseColor\)\s*\*\s*(?:waterMaskValue|openWaterMask)\s*\*\s*oceanTransition;/,
    "ENHANCED_OCEAN must modulate waterOffset by oceanTransition",
  );
  // The foam takes the water-column cloud scale, which stays 1.0 unless
  // cloud shadows are on.
  assert.match(
    globeWgslSrc,
    /color\s*=\s*mix\(color,\s*foamColor\s*\*\s*waterBodyScale,\s*foamFactor\);/,
    "ENHANCED_OCEAN must mix foamColor by foamFactor",
  );
  assert.match(
    globeWgslSrc,
    /var\s+waterBodyScale\s*=\s*1\.0;\s*if\s*\(camera\.cloudShadowControl\.x\s*>\s*0\.5\)\s*\{/,
    "the foam's cloud scale must be 1.0 with cloud shadows off",
  );
});

test("4. WebGPUOceanRenderer compiles compute and render pipelines asynchronously and ramps warmup over 45 frames", () => {
  assert.match(
    oceanPipelineSetupSrc,
    /if\s*\(typeof\s+device\.createComputePipelineAsync\s*===\s*"function"\)/,
    "initializeOceanResources must prefer device.createComputePipelineAsync",
  );
  // One async request per descriptor the compute chain returns (eight with
  // the Stockham pair); ocean-fft-controls GL-05a/f and
  // water-ocean-stockham-ifft count the requests the device actually sees.
  assert.match(
    oceanPipelineSetupSrc,
    /Promise\.all\(\s*descs\.map\(\(d\)\s*=>\s*device\.createComputePipelineAsync\(d\)\)/,
    "every FFT ocean compute pipeline must compile via createComputePipelineAsync",
  );
  assert.match(
    oceanPipelineSetupSrc,
    /if\s*\(typeof\s+device\.createRenderPipelineAsync\s*===\s*"function"\)/,
    "tryResolveRenderPipeline must prefer createRenderPipelineAsync when central cache is absent",
  );
  assert.match(
    oceanRendererSrc,
    /if\s*\(!renderReady\s*\|\|\s*!cache\.computePipelinesReady\)\s*\{\s*return;\s*\}/,
    "updateWebGPUOcean must gate dispatch and draw emission on both renderReady and computePipelinesReady",
  );
  assert.match(
    oceanRendererSrc,
    /const\s+warmupT\s*=\s*Math\.min\(1\.0,\s*draw\.readyFrames\s*\/\s*45\.0\);/,
    "updateWebGPUOcean must compute a 45-frame warmup ramp after pipelines resolve",
  );
});

test("5. 3-Tier Lazy Async Pipeline: Tier 0 (definesHi=0), Tier 1 (ENHANCED_OCEAN), and Tier 2 (UNDERWATER_OPTICS < +500m) preprocess cleanly and pass Naga", async () => {
  const { preprocess, ShaderDefineHi } = await import("./lib/wgsl-variant.mjs");

  assert.equal(
    ShaderDefineHi.UNDERWATER_OPTICS,
    1 << 6,
    "ShaderDefineHi.UNDERWATER_OPTICS must be pinned to hi-word bit 6",
  );

  // Tier 0: Boot prewarmed classic water (definesHi = 0)
  const tier0 = preprocess(globeWgslSrc, 0, 0);
  assert.ok(
    !tier0.includes("fn computeCoxMunkOrbitalGlint(") &&
      !tier0.includes("fn computeUnderwaterVerticalOpticsAndBenthic("),
    "Tier 0 (definesHi = 0) must strip enhanced surface and underwater helpers for ultra-fast boot compile",
  );

  // Tier 1: Async surface enhanced ocean (definesHi = ENHANCED_OCEAN, camera >= 500 m)
  const tier1 = preprocess(globeWgslSrc, 0, ShaderDefineHi.ENHANCED_OCEAN);
  assert.ok(
    tier1.includes("fn computeCoxMunkOrbitalGlint(") &&
      tier1.includes("fn computePolarSeaIceAndGlacialPlume("),
    "Tier 1 (ENHANCED_OCEAN) must include surface enhanced ocean helpers",
  );
  assert.ok(
    !tier1.includes("let rovHeadlampRestore =") &&
      !tier1.includes("let volumetricGodRays ="),
    "Tier 1 (ENHANCED_OCEAN without UNDERWATER_OPTICS) must strip heavy underwater instructions for orbital/aviation cameras",
  );

  // Tier 2: Lazy async underwater pipeline (definesHi = ENHANCED_OCEAN | UNDERWATER_OPTICS, camera < 500 m)
  const tier2 = preprocess(
    globeWgslSrc,
    0,
    ShaderDefineHi.ENHANCED_OCEAN | ShaderDefineHi.UNDERWATER_OPTICS,
  );
  assert.ok(
    tier2.includes("let meniscusGlow =") &&
      tier2.includes("let volumetricGodRays =") &&
      tier2.includes("let rovHeadlampRestore =") &&
      tier2.includes("let benthicMicroRelief ="),
    "Tier 2 (ENHANCED_OCEAN | UNDERWATER_OPTICS) must include full Subnautica underwater and benthic optics",
  );

  assert.match(
    globeRendererSrc,
    /public\s+_applyUnderwaterOpticsState\(enabled:\s*boolean\):\s*void/,
    "WebGPUGlobeSurfaceRenderer must expose _applyUnderwaterOpticsState for lazy Tier 2 switching",
  );
  // Tier 2 below +500 m, released above +1500 m: the shipped decision, run on the eye.
  assert.equal(resolveUnderwaterTier(true, false, 400, false).wanted, true);
  assert.equal(resolveUnderwaterTier(true, false, 600, false).wanted, false);
  assert.equal(
    resolveUnderwaterTier(true, false, 1400, true).wanted,
    true,
    "an active Tier 2 holds until +1500 m",
  );
  assert.equal(resolveUnderwaterTier(true, false, 1600, true).wanted, false);
  assert.equal(
    resolveUnderwaterTier(false, false, 100, false).wanted,
    false,
    "Tier 2 is never wanted without enhanced ocean",
  );
  assert.match(
    globeRendererSrc,
    /resolveUnderwaterTier\(\s*this\._enhancedOceanEnabled,/,
    "WebGPUGlobeSurfaceRenderer must take the Tier 2 decision from resolveUnderwaterTier",
  );

  const nagaDir = path.join(root, "Tools/shader-pipeline/naga-wasm-tools");
  const naga = await import(
    pathToFileURL(path.join(nagaDir, "naga_wasm_tools.js")).href
  );
  await naga.default({
    module_or_path: fs.readFileSync(
      path.join(nagaDir, "naga_wasm_tools_bg.wasm"),
    ),
  });

  assert.doesNotThrow(() => {
    naga.validate_wgsl(tier0);
    naga.validate_wgsl(tier1);
    naga.validate_wgsl(tier2);
  });
});

test("6. First-render bootstrap fallback pipeline, same-frame fallback preservation, speculative quantized prewarm, and SFU zero-weight guards", () => {
  assert.match(
    globePipelinesSrc,
    /function\s+resolveCachedFallbackPipeline\(/,
    "WebGPUGlobeSurfacePipelines must provide resolveCachedFallbackPipeline for instant Frame-0 rendering while async compilation runs",
  );
  assert.match(
    globePipelinesSrc,
    /host\._centralPipelineCache\.warm\(quantizedDescriptor\);/,
    "WebGPUGlobeSurfacePipelines must speculatively warm quantized (BITS12) counterpart when unquantized ENHANCED_OCEAN pipeline is created",
  );
  // Same-frame compound flips keep their fallbacks: the guard on an empty cache lives in
  // stashResolvedPipelinesAsFallback (run on the real function in test 2), and every
  // "stash" flip of PIPELINE_CACHE_FLIPS goes through it.
  assertPipelineCacheFlipCensus();
  for (const [name, kind] of PIPELINE_CACHE_FLIPS) {
    if (kind === "stash") {
      assert.match(
        flipBody(name),
        /stashResolvedPipelinesAsFallback\(\s*this\._pipelineCache,/,
        `${name} must stash through stashResolvedPipelinesAsFallback`,
      );
    }
  }
  assert.match(
    globeRendererSrc,
    /public\s+_noteEnhancedOceanFallbackUsed\(\):\s*void/,
    "WebGPUGlobeSurfaceRenderer must expose _noteEnhancedOceanFallbackUsed to arm smooth cross-fade when bootstrap fallback is served",
  );
  assert.match(
    globeWgslSrc,
    /if\s*\(distFade\s*<=\s*1\.0e-4\)\s*\{\s*return\s+0\.0;\s*\}/,
    "computeFoam must early-out when distFade <= 1.0e-4 above 65 km",
  );
  assert.match(
    globeWgslSrc,
    /if\s*\(rawCrest\s*<=\s*1\.0e-4\)\s*\{\s*return\s+0\.0;\s*\}/,
    "computeFoam must early-out when rawCrest <= 1.0e-4 in wave troughs",
  );
  assert.match(
    globeWgslSrc,
    /if\s*\(microSurfaceGate\s*>\s*1\.0e-4\)/,
    "computeEnhancedOcean must guard microSurfaceGate (catsPawGust + surfactantSlick) on zero-weight range",
  );
  assert.match(
    globeWgslSrc,
    /if\s*\(mesoBandWeight\s*>\s*1\.0e-4\)/,
    "computeEnhancedOcean must guard mesoSurfaceMod on mesoBandWeight > 1.0e-4",
  );
});

// Tests 1 and 6 are text pins on definitions; a definition keeps matching after every
// call to it is deleted. These pin the call sites of the async tier fallback and run
// against a copy without them.
test("7. inertness: the selectors resolve through the async entry and the cached fallback, and the checks go red when those calls are removed", () => {
  for (const [name, replacement] of [
    ["resolveGlobePipelineEntry", "null"],
    ["resolveCachedFallbackPipeline", "null"],
  ]) {
    assertInertnessMutantTurnsRed(
      `async tier fallback (${name})`,
      globePipelinesSrc,
      (text) => stripUses(text, name, replacement, { call: true }),
      (text) =>
        assertCallSiteLive(text, name, `async tier fallback (${name})`, {
          call: true,
        }),
    );
  }
});
