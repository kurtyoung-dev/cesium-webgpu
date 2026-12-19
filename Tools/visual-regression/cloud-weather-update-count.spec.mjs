// @purpose Pins that each cloud collection's scene-clock weather is ticked exactly once per frame on the real per-frame update order, on a context with a cloud feature renderer (WebGPU) and on one without (WebGL), with a census that fails closed when the frame path gains an import this spec does not account for.
// @status ACTIVE

// A collection's `_updateWeather` advances the weather state it publishes with
// its volumetric configuration, and the scene clock is read from the frame, so
// a second call in one frame is wasted work and a second tick of the provider.
// Two callers exist by design and must never overlap: `Globe.beginFrame` ticks
// the globe's managed deck (the deck is not a primitive, so no `update` reaches
// it), and `CloudCollection.update` ticks a collection that is a scene
// primitive. A third caller, such as a scene-level hook that ticks every
// collection after the globe has begun its frame, doubles the work for every
// collection it reaches. Nothing else fails when that happens: the picture is
// the same, only the cost and the provider's tick count change.
//
// WHICH PART OF THE FRAME IS REAL
//   Real:    Globe.prototype.beginFrame (a real Globe, its surface and tile
//            provider stubbed), then ViewportExecutor's updateAndRenderPrimitives,
//            which is the function Scene's render path calls to update the ground
//            primitives and the primitives, then the real PrimitiveCollection
//            update and the real CloudCollection.update and _updateWeather, and
//            the real CloudWeatherState. Any module named in REAL below is real,
//            including a Scene module the frame path imports later.
//   Stubbed: the Scene object (a bag carrying the frame state and the two
//            primitive collections), every step Scene.render runs between the
//            globe's beginFrame and the primitives update (environment, TAA,
//            alternate renderer), the globe's render, and the context (feature
//            renderer lookup, status and readiness, a volumetric-cloud request
//            slot and the frame lists). The order beginFrame then
//            updateAndRenderPrimitives is written out in this file; Scene.js
//            itself cannot run in Node.
//
// THE CENSUS FAILS CLOSED
//   The bundler keeps only the REAL modules and answers every other import with
//   a Proxy that does nothing, so a module the frame path starts importing is a
//   silent no-op here. The census reads the import lists of Globe.js,
//   ViewportExecutor.js, PrimitiveCollection.js and CloudCollection.js, and of
//   every REAL Scene module they reach, and turns the spec red for any Scene
//   module, and any cloud, weather, feature-renderer or volumetric module, that
//   is neither REAL nor on the STUBBED list with a reason.
//
// The cloud collections' option that asks for the WebGL fallback is set on in
// every drive, so a frame-path hook gated on it is exercised whenever it exists.
//
// The imported-helper controls load the exact banked weather-fallback helper
// (fixtures/cloud-weather-update-count-3490b-hook.mjs, pinned by hash) into the
// real frame path and require the managed-deck count, not a missing context
// API, to reject it; a synthetic hook module checks the same count with the
// option on and off.
//
// Behaviour measured: how many times `_updateWeather` runs per collection per
// frame, and how many times the collection's weather state is ticked.
//
// Each mutant imports the engine again with a second tick injected in the real
// frame path, or with a real caller made unreachable, and requires the same
// expectations to fail.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { bundle, scanImports, stem } from "./lib/engine-stub-bundler.mjs";

const sceneDirectory = fileURLToPath(
  new URL("../../packages/engine/Source/Scene/", import.meta.url),
).replace(/[\\/]$/, "");
const FRAMES = 3;

// Modules the bundler keeps real, by extensionless basename. The census and the
// bundle read this one list.
const REAL = [
  "CloudCollection",
  // The collection's moved helpers, real with it.
  "CloudCollectionHelpers",
  "CloudVolumetrics",
  // The volumetric groups (layer / weather / lighting / quality) and the storm
  // registry they construct, real with CloudVolumetrics.
  "CloudVolumetricsGroups",
  "CloudStormRegistry",
  "CloudVolumetricCacheControls",
  "CloudSpatialProxyControls",
  "CloudRegionalControls",
  "CloudRenderMode",
  "CloudType",
  "CloudWeatherFallback",
  "CloudWeatherState",
  "CumulusCloud",
  "FeatureRendererKey",
  "PrimitiveCollection",
  "ViewportExecutor",
  // updateShadowMaps, moved out of ViewportExecutor; real with it.
  "ViewportShadows",
  "SceneMode",
  "Pass",
  "createGuid",
  "Event",
  "destroyObject",
  "DeveloperError",
  "Check",
  "Frozen",
  "defined",
  "Math",
];

// Modules in the census scope that are deliberately Proxy stubs, each with the
// reason the behaviour under test does not depend on them.
const STUBBED = new Map(
  Object.entries({
    GlobeSurfaceShaderSet:
      "the globe's surface shader cache, read only when the globe draws, and its render is replaced",
    WaterClassificationProvider:
      "a water data provider the globe constructs; no weather or cloud tick reads it",
    GlobalCoastlineWaterClassificationProvider:
      "a water data provider the globe constructs; no weather or cloud tick reads it",
    BathymetryTensorMap:
      "a bathymetry data map the globe constructs; no weather or cloud tick reads it",
    OceanBasinTensorMap:
      "the ocean basin tensor's parser and registry; the globe fetches and parses it once, only after globalWaterMask's coastline load or while an ocean-only hydro clipmap exists (both off by default), and no weather or cloud tick reads it",
    GlobeSurfaceTileProvider:
      "the terrain tile provider; beginFrame's tile work runs against its stub and the cloud tick does not read it",
    GlobeSurfaceTileProviderRendering:
      "the tile provider's draw helpers; Globe reads only its pipeline warm, which Scene's globe setter calls and this spec's scene bag never runs, and the cloud tick does not read it",
    GlobeTranslucency:
      "the globe's translucency state, unrelated to the cloud tick",
    ImageryLayer: "imagery, unrelated to the cloud tick",
    ImageryLayerCollection: "imagery, unrelated to the cloud tick",
    TileMapServiceImageryProvider:
      "the default imagery provider the globe constructs, unrelated to the cloud tick",
    GlobeNightImagery: "night imagery, unrelated to the cloud tick",
    CelestialWaterReflection:
      "a water reflection input, unrelated to the cloud tick",
    GlobeOceanWaveClock: "the ocean wave clock, unrelated to the cloud tick",
    findGlobeHeightTile:
      "the quadtree walk Globe.getHeight and the dive gate read the height's tile with; no weather or cloud tick reads it",
    QuadtreePrimitive:
      "terrain quadtree traversal, driven by the stubbed tile provider",
    ShadowMode: "a constant table the globe's draw path reads",
    SceneRenderer:
      "command execution helpers that updateAndRenderPrimitives does not reach before the cloud ticks",
    SceneDebug:
      "frustum debug planes, which do not read cloud collections or weather",
    BlendingState:
      "a render-state constant table for the billboard draw path, which is not run",
    CloudCollectionFS:
      "billboard fragment shader source, used only when commands are built",
    CloudCollectionVS:
      "billboard vertex shader source, used only when commands are built",
    CloudNoiseFS: "noise texture shader source, used only on the draw path",
    CloudNoiseVS: "noise texture shader source, used only on the draw path",
    CloudOctreeIndex:
      "billboard octree culling index, skipped for volumetric decks and unrelated to weather ticks",
    PMTilesHydroArchive:
      "optional hydrography archive loader on Globe, unrelated to the cloud tick",
    ToroidalHydroClipmap:
      "optional toroidal hydrography clipmap on Globe, unrelated to the cloud tick",
    HydroFlowClipmap:
      "optional flow-advection clipmap on Globe, constructed only when flowAdvectionEnabled or hydroFlowUrl is set; no weather or cloud tick reads it",
    WorldTerrainWaterMaskProvider:
      "optional ocean-only water mask for the auto hydro clipmap, off by default; no weather or cloud tick reads it",
    AtmosphericEffects:
      "optional regional weather column coupling, off by default and unrelated to the cloud tick count",
    WasmQuantizedMeshBridge:
      "the terrain height-grid WASM bridge the globe constructor touches only so bundlers keep its hooks; no weather or cloud tick reads it",
    WeatherProvider:
      "the weather data provider behind CloudWeatherState; the tick is counted at the state's update",
    SynopticWeatherSource:
      "a weather source behind the provider; the tick is counted at the state's update",
  }),
);

// A specifier is in the census scope when it names a Scene sibling, or a
// cloud, weather, feature-renderer or volumetric module wherever it lives.
function inCensusScope(specifier) {
  return (
    specifier.startsWith("./") ||
    /Cloud|Weather|FeatureRenderer|Volumetric/.test(stem(specifier))
  );
}

// Every static import, re-export and dynamic import specifier of a module.
function importSpecifiers(source) {
  const specifiers = new Set();
  const patterns = [
    /^import\s+(?:[^;"']*?\sfrom\s*)?["']([^"']+)["']/gm,
    /^export\s+[^;"']*?\sfrom\s*["']([^"']+)["']/gm,
    /\bimport\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      specifiers.add(match[1]);
    }
  }
  return [...specifiers];
}

const CENSUS_ROOTS = [
  "Globe.js",
  "ViewportExecutor.js",
  "PrimitiveCollection.js",
  "CloudCollection.js",
];

function resolveSceneModule(importer, specifier) {
  const resolved = path.resolve(path.dirname(importer), specifier);
  if (!resolved.startsWith(sceneDirectory + path.sep)) {
    return undefined;
  }
  const candidates = [resolved, resolved.replace(/\.js$/, ".ts")];
  return candidates.find((candidate) => existsSync(candidate));
}

/**
 * Walks the import lists of the frame path: the four roots and every REAL
 * Scene module reached from them. Returns the in-scope imports that are
 * neither REAL nor STUBBED, as `file: specifier` strings.
 *
 * @param {Record<string, string>} [sources] Replacement source text by file
 *   basename, so a test can plant an import.
 */
function unclassifiedFrameImports(sources = {}) {
  const real = new Set(REAL);
  const unclassified = [];
  const visited = new Set();
  const queue = CENSUS_ROOTS.map((name) => path.join(sceneDirectory, name));
  while (queue.length > 0) {
    const file = queue.shift();
    if (visited.has(file)) {
      continue;
    }
    visited.add(file);
    const text = (
      sources[path.basename(file)] ?? readFileSync(file, "utf8")
    ).replaceAll("\r\n", "\n");
    for (const specifier of importSpecifiers(text)) {
      const name = stem(specifier);
      if (real.has(name)) {
        const next = resolveSceneModule(file, specifier);
        if (next !== undefined) {
          queue.push(next);
        }
      } else if (inCensusScope(specifier) && !STUBBED.has(name)) {
        unclassified.push(`${path.basename(file)}: ${specifier}`);
      }
    }
  }
  return unclassified;
}

const engineSourceDirectory = path.resolve(sceneDirectory, "..");
const hookPath = fileURLToPath(
  new URL(
    "./fixtures/cloud-weather-update-count-3490b-hook.mjs",
    import.meta.url,
  ),
);
const HOOK_STEM = "cloud-weather-update-count-3490b-hook";
const HOOK_IMPORT =
  "../../../../Tools/visual-regression/fixtures/cloud-weather-update-count-3490b-hook.mjs";
const BANKED_SOURCE_SHA256 =
  "6087d08a8216af1442efb3aa681f5a003dedbeafcf7a9086201c65ac5bce59b3";
const hookSource = readFileSync(hookPath, "utf8").replaceAll("\r\n", "\n");
// The formatter sentinel is outside the verbatim function body. The final
// LF belongs to the relocated ESM file; the banked patch has no trailing LF.
const canonicalHookSource = hookSource
  .replace("// prettier-ignore\n", "")
  .replace(/\n$/, "")
  .replace(
    '"../../../packages/engine/Source/Renderer/FeatureRendererKey.js"',
    '"../Renderer/FeatureRendererKey.js"',
  )
  .replace(
    '"../../../packages/engine/Source/Scene/SceneMode.js"',
    '"./SceneMode.js"',
  );
assert.equal(
  createHash("sha256").update(canonicalHookSource).digest("hex"),
  BANKED_SOURCE_SHA256,
  "3490b fixture must retain the exact banked source apart from its two relocated import paths",
);

// Every Scene/cloud import reachable through the real frame modules is either
// real or named here. Reasons apply only to this update-count fixture, never to
// general scene/render correctness. An unclassified new helper fails before build.
const FRAME_STUB_REASONS = {
  "Scene/GlobeSurfaceShaderSet.js":
    "No shader compilation; globe rendering is outside the update-count assertion.",
  "Scene/WaterClassificationProvider.js":
    "Water providers are constructor placeholders; no water data is requested.",
  "Scene/GlobalCoastlineWaterClassificationProvider.js":
    "No coastline data is requested by these cloud frames.",
  "Scene/BathymetryTensorMap.js":
    "No bathymetry load or water classification is driven.",
  // TypeScript module, keyed by the `.js` specifier Globe names.
  "Scene/OceanBasinTensorMap.js":
    "No ocean basin tensor load is driven: Globe fetches it only after globalWaterMask's coastline load or for an ocean-only hydro clipmap, both off here.",
  "Scene/GlobeSurfaceTileProvider.js":
    "Terrain tile work is excluded; managed-cloud beginFrame remains real.",
  "Scene/GlobeSurfaceTileProviderRendering.js":
    "No tile draw or pipeline warm runs; only Scene's globe setter, not run here, calls the warm.",
  "Scene/GlobeTranslucency.js": "No globe draw or translucency is executed.",
  "Scene/ImageryLayer.js": "No imagery rendering is executed.",
  "Scene/ImageryLayerCollection.js":
    "Globe constructor placeholder; no imagery collection behavior is asserted.",
  "Scene/TileMapServiceImageryProvider.js":
    "No imagery service or network is requested.",
  "Scene/GlobeNightImagery.js":
    "Night-imagery reconciliation is outside cloud-weather ownership.",
  "Scene/CelestialWaterReflection.js":
    "Only unrelated water-default constants are consumed.",
  "Scene/GlobeOceanWaveClock.js":
    "Ocean clock behavior is independent of cloud weather ticks.",
  "Scene/findGlobeHeightTile.js":
    "The height-tile quadtree walk of Globe.getHeight is not reached by a weather tick.",
  "Scene/QuadtreePrimitive.js":
    "Terrain traversal/rendering is excluded from this fixture.",
  "Scene/ShadowMode.js": "Only unrelated globe shadow defaults are consumed.",
  "Scene/SceneRenderer.js":
    "Command execution is outside the primitive update phase being counted.",
  "Scene/SceneDebug.js": "Debug-frustum drawing is excluded.",
  "Scene/BlendingState.js":
    "Only billboard draw setup would consume this state.",
  "Scene/Weather/WeatherProvider.js":
    "No weather generation is requested; actual CloudWeatherState.update entries are counted.",
  "Scene/Weather/SynopticWeatherSource.js":
    "Field generation is outside the once-per-frame ownership assertion.",
  "Shaders/CloudCollectionFS.js":
    "Billboard shader text is not compiled by this update-count fixture.",
  "Shaders/CloudCollectionVS.js":
    "Billboard shader text is not compiled by this update-count fixture.",
  "Shaders/CloudNoiseFS.js": "No WebGL cloud noise draw is executed.",
  "Shaders/CloudNoiseVS.js": "No WebGL cloud noise draw is executed.",
  "Scene/CloudCollectionHelpers.js":
    "Billboard vertex/command helpers are outside the weather update-count assertion.",
  "Scene/CloudOctreeIndex.js":
    "Billboard spatial octree index is skipped on volumetric decks.",
  // Keyed, as every row here, by the `.js` specifier the importer names; the
  // module itself is TypeScript.
  "Scene/PMTilesHydroArchive.js":
    "Optional hydrography archive streaming is unrelated to cloud weather ticks.",
  "Scene/ToroidalHydroClipmap.js":
    "Optional toroidal hydrography clipmap is unrelated to cloud weather ticks.",
  "Scene/HydroFlowClipmap.js":
    "Optional flow-advection clipmap; constructed only when flowAdvectionEnabled or hydroFlowUrl is set, never by a weather tick.",
  "Scene/WorldTerrainWaterMaskProvider.js":
    "Optional ocean-only water mask for the auto hydro clipmap, off by default; no weather tick reads it.",
  "Scene/AtmosphericEffects.js":
    "Optional regional weather column coupling is off by default and does not tick WeatherProvider.",
  "Scene/WasmQuantizedMeshBridge.js":
    "The globe constructor touches the terrain height-grid WASM bridge only to keep its hooks bundled; no weather tick reads it.",
};

function assertFrameImports({
  entryPath,
  entrySource,
  real,
  overrides = [],
  allowHookStub = false,
  stubSources = {},
}) {
  const realStems = new Set(real.map(stem));
  const visited = new Set(),
    pending = [[entryPath, entrySource]];
  while (pending.length) {
    const [modulePath, provided] = pending.pop();
    if (visited.has(modulePath)) continue;
    visited.add(modulePath);
    let source =
      provided ?? readFileSync(modulePath, "utf8").replaceAll("\r\n", "\n");
    for (const override of overrides) {
      if (stem(override.basename) === stem(modulePath))
        source = override.mutate(source);
    }
    const imports = new Set(scanImports(source).keys());
    for (const match of source.matchAll(/^import\s*["']([^"']+)["']/gm))
      imports.add(match[1]);
    for (const match of source.matchAll(
      /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
    ))
      imports.add(match[1]);
    for (const specifier of imports) {
      if (!specifier.startsWith(".")) continue;
      // A module whose source this spec supplies inline is classified by that source.
      if (Object.hasOwn(stubSources, specifier)) continue;
      let target = path.resolve(path.dirname(modulePath), specifier);
      const base = stem(target);
      if (base === HOOK_STEM && allowHookStub) continue; // Only the explicit old-blindness diagnostic uses this.
      const relative = path
        .relative(engineSourceDirectory, target)
        .replaceAll("\\", "/");
      const governed =
        relative.startsWith("Scene/") ||
        /^Cloud/.test(base) ||
        base === HOOK_STEM;
      const isReal = realStems.has(base);
      if (governed && !isReal) {
        assert.ok(
          FRAME_STUB_REASONS[relative],
          "unclassified frame import: " +
            path.basename(modulePath) +
            " -> " +
            specifier,
        );
      }
      if (isReal && !visited.has(target)) {
        if (!existsSync(target) && target.endsWith(".js"))
          target = target.slice(0, -3) + ".ts";
        pending.push([target, undefined]);
      }
    }
  }
}

function injectBankedHook(source) {
  source = replaceOnce(
    source,
    'import SceneMode from "./SceneMode.js";',
    'import SceneMode from "./SceneMode.js";\nimport updateCloudWeatherFallback from "' +
      HOOK_IMPORT +
      '";',
  );
  return replaceOnce(
    source,
    "    scene._globe.render(frameState);\n  }\n}\n\nfunction executeWebVRCommands(",
    "    scene._globe.render(frameState);\n  }\n  updateCloudWeatherFallback(scene, frameState);\n}\n\nfunction executeWebVRCommands(",
  );
}

async function loadFramePath({
  globeMutate,
  label,
  overrides = [],
  stubSources,
  importedHook = false,
  hideImportedHook = false,
  allowHookStub = false,
} = {}) {
  const globePath = path.join(sceneDirectory, "Globe.js");
  const source =
    readFileSync(globePath, "utf8").replaceAll("\r\n", "\n") +
    "\n" +
    'import FrameCloudCollection from "./CloudCollection.js";\n' +
    'import FrameCloudRenderMode from "./CloudRenderMode.js";\n' +
    'import FramePrimitiveCollection from "./PrimitiveCollection.js";\n' +
    'import FrameSceneMode from "./SceneMode.js";\n' +
    'import FrameFeatureRendererKey from "../Renderer/FeatureRendererKey.js";\n' +
    'import { updateAndRenderPrimitives as frameUpdateAndRenderPrimitives } from "./ViewportExecutor.js";\n' +
    "export { FrameCloudCollection as CloudCollection, FrameCloudRenderMode as CloudRenderMode, FramePrimitiveCollection as PrimitiveCollection, FrameSceneMode as SceneMode, FrameFeatureRendererKey as FeatureRendererKey, frameUpdateAndRenderPrimitives as updateAndRenderPrimitives };\n";
  const frameOverrides = [...overrides];
  if (importedHook)
    frameOverrides.unshift({
      basename: "ViewportExecutor.js",
      mutate: injectBankedHook,
      label: "verbatim imported 3490b hook",
    });
  const real = [
    ...REAL,
    ...(importedHook && !hideImportedHook ? [HOOK_STEM] : []),
  ];
  assertFrameImports({
    entryPath: globePath,
    entrySource: globeMutate ? globeMutate(source) : source,
    real,
    overrides: frameOverrides,
    allowHookStub,
    stubSources,
  });
  return bundle({
    path: globePath,
    source,
    real,
    preseed: [
      "CloudCollection.js",
      "CloudWeatherState.js",
      "CumulusCloud.js",
      "PrimitiveCollection.js",
      "ViewportExecutor.js",
    ].map((name) => path.join(sceneDirectory, name)),
    mutate: globeMutate,
    label,
    overrides: frameOverrides,
    stubSources,
  });
}

let baseline;
function loadBaseline() {
  baseline ??= loadFramePath();
  return baseline;
}

// ---------------------------------------------------------------------------
// The census.
// ---------------------------------------------------------------------------

test("census: every Scene, cloud and weather import on the frame path is real or a reasoned stub", () => {
  assert.deepEqual(
    unclassifiedFrameImports(),
    [],
    "a frame-path import is neither in REAL nor in STUBBED: the bundler would stub it silently",
  );
});

test("census: no module is both real and stubbed, and every stub has a reason", () => {
  assert.deepEqual(
    REAL.filter((name) => STUBBED.has(name)),
    [],
  );
  for (const [name, reason] of STUBBED) {
    assert.ok(reason.length > 20, `${name} needs a one-line reason`);
  }
});

const PLANTED_IMPORTS = [
  {
    label: "a side-effect cloud import in ViewportExecutor",
    file: "ViewportExecutor.js",
    line: 'import "./CloudSomething.js";',
    expected: "ViewportExecutor.js: ./CloudSomething.js",
  },
  {
    label: "a default cloud import in ViewportExecutor",
    file: "ViewportExecutor.js",
    line: 'import updateSomething from "./CloudSomething.js";',
    expected: "ViewportExecutor.js: ./CloudSomething.js",
  },
  {
    label: "a multi-line named Scene import in Globe",
    file: "Globe.js",
    line: 'import {\n  alpha,\n  beta,\n} from "./SceneSomething.js";',
    expected: "Globe.js: ./SceneSomething.js",
  },
  {
    label: "a Scene import in PrimitiveCollection",
    file: "PrimitiveCollection.js",
    line: 'import Something from "./SomethingElse.js";',
    expected: "PrimitiveCollection.js: ./SomethingElse.js",
  },
  {
    label: "a re-export in CloudCollection",
    file: "CloudCollection.js",
    line: 'export { thing } from "./CloudSomething.js";',
    expected: "CloudCollection.js: ./CloudSomething.js",
  },
  {
    label: "a dynamic import in CloudCollection",
    file: "CloudCollection.js",
    line: 'const later = () => import("./CloudSomething.js");',
    expected: "CloudCollection.js: ./CloudSomething.js",
  },
  {
    label: "a weather import outside the Scene directory",
    file: "CloudCollection.js",
    line: 'import Elsewhere from "../Renderer/WeatherElsewhere.js";',
    expected: "CloudCollection.js: ../Renderer/WeatherElsewhere.js",
  },
  {
    label: "a Scene import in a real module the roots reach",
    file: "CloudWeatherState.js",
    line: 'import Hidden from "./CloudHidden.js";',
    expected: "CloudWeatherState.js: ./CloudHidden.js",
  },
];

function readSceneSource(file) {
  return readFileSync(path.join(sceneDirectory, file), "utf8").replaceAll(
    "\r\n",
    "\n",
  );
}

for (const planted of PLANTED_IMPORTS) {
  test(`census: ${planted.label} turns the spec red`, () => {
    const found = unclassifiedFrameImports({
      [planted.file]: `${planted.line}\n${readSceneSource(planted.file)}`,
    });
    assert.deepEqual(found, [planted.expected]);
  });
}

test("census: an import of a real module is accepted", () => {
  assert.deepEqual(
    unclassifiedFrameImports({
      "ViewportExecutor.js": `import Mode from "./SceneMode.js";\n${readSceneSource("ViewportExecutor.js")}`,
    }),
    [],
  );
});

function assertRealControlCompanions(api) {
  const collection = new api.CloudCollection();
  const experimental = collection.volumetric.experimental;
  for (const key of ["cloudDensityCacheSize", "cloudSpatialHlod"]) {
    const descriptor = Object.getOwnPropertyDescriptor(experimental, key);
    assert.equal(
      typeof descriptor?.get,
      "function",
      key + " actual helper getter",
    );
    assert.equal(
      typeof descriptor?.set,
      "function",
      key + " actual helper setter",
    );
    assert.equal(
      descriptor.enumerable,
      true,
      key + " must reach collection flattening",
    );
  }
  assert.equal(experimental.cloudDensityCacheSize, 32);
  assert.equal(experimental.cloudSpatialHlod, false);
  experimental.cloudDensityCacheSize = 64;
  experimental.cloudSpatialHlod = true;
  const config = collection._resolveVolumetricConfig();
  assert.equal(config.cloudDensityCacheSize, 64);
  assert.equal(config.cloudSpatialHlod, true);
}

test("frame bootstrap executes both real Scene control companions", async () => {
  assertRealControlCompanions(await loadBaseline());
});

for (const [name, before, after] of [
  [
    "cache descriptors",
    "...createCloudVolumetricCacheDescriptors(),",
    "...(false ? createCloudVolumetricCacheDescriptors() : {}),",
  ],
  [
    "spatial controls",
    "    installCloudSpatialProxyControls(experimental, options.experimental);",
    "    if (false) installCloudSpatialProxyControls(experimental, options.experimental);",
  ],
]) {
  test(
    "unreachable " + name + " fail the same actual companion predicate",
    async () => {
      const api = await loadFramePath({
        overrides: [
          {
            basename: "CloudVolumetrics.js",
            label: "inert " + name,
            mutate: (source) => replaceOnce(source, before, after),
          },
        ],
      });
      assert.throws(() => assertRealControlCompanions(api), {
        name: "AssertionError",
        message: /actual helper getter/,
      });
    },
  );
}

test("real Scene companions also reject an inert unexpected helper import", async () => {
  await assert.rejects(
    loadFramePath({
      overrides: [
        {
          basename: "CloudSpatialProxyControls.ts",
          label: "unclassified companion dependency",
          mutate: (source) =>
            'import "./CloudControlsUnclassified.js";\n' + source,
        },
      ],
    }),
    {
      name: "AssertionError",
      message:
        /unclassified frame import: CloudSpatialProxyControls.ts -> .*CloudControlsUnclassified/,
    },
  );
});

// ---------------------------------------------------------------------------
// The drive.
// ---------------------------------------------------------------------------

/**
 * Counts every `_updateWeather` call on the collection and every tick of the
 * weather state it owns, wherever the call comes from.
 */
function instrument(collection) {
  const counters = { updates: 0, ticks: 0, primitiveUpdates: 0 };
  const realPrimitiveUpdate = collection.update;
  collection.update = function (frameState) {
    counters.primitiveUpdates++;
    return realPrimitiveUpdate.call(this, frameState);
  };
  const realUpdateWeather = collection._updateWeather;
  collection._updateWeather = function (frameState) {
    counters.updates++;
    return realUpdateWeather.call(this, frameState);
  };
  let held = collection._weatherState;
  const wrap = (state) => {
    if (state && !state.__counted) {
      const realUpdate = state.update;
      state.update = function (...args) {
        counters.ticks++;
        return realUpdate.apply(this, args);
      };
      state.__counted = true;
    }
    return state;
  };
  Object.defineProperty(collection, "_weatherState", {
    configurable: true,
    get: () => held,
    set: (value) => {
      held = wrap(value);
    },
  });
  held = wrap(held);
  return counters;
}

/**
 * A context with the surface the frame path reads. WebGPU carries the cloud
 * collection feature renderer (unless noConsumer withholds it) and a
 * volumetric-cloud request slot that a request fills and a consume empties;
 * every status, readiness and lookup call is recorded. The procedural-cloud
 * fallback renderer is ready on both backends when fallbackRenderer is set,
 * and counts the frames it is driven.
 */
function makeContext(
  webgpu,
  FeatureRendererKey,
  { noConsumer = false, fallbackRenderer = false } = {},
) {
  const calls = {
    status: [],
    readiness: [],
    lookups: [],
    requests: 0,
    consumed: 0,
    fallbackRenderer: 0,
  };
  const collectionRenderer = { update() {} },
    proceduralRenderer = fallbackRenderer
      ? {
          updateFallback() {
            calls.fallbackRenderer++;
          },
        }
      : {};
  const states = new Map([
    [
      FeatureRendererKey.CLOUD_COLLECTION,
      webgpu && !noConsumer
        ? { kind: "ready", renderer: collectionRenderer, generation: 0 }
        : { kind: "unsupported", generation: 0 },
    ],
    [
      FeatureRendererKey.PROCEDURAL_CLOUDS,
      webgpu || fallbackRenderer
        ? { kind: "ready", renderer: proceduralRenderer, generation: 0 }
        : { kind: "unsupported", generation: 0 },
    ],
  ]);
  const state = (key) => {
    assert.ok(states.has(key), "fixture must classify feature key " + key);
    return states.get(key);
  };
  const context = {
    calls,
    instancedArrays: true,
    _volumetricCloudRequest: undefined,
    getFeatureRendererStatus(key) {
      calls.status.push(key);
      return state(key);
    },
    getFeatureRendererReadiness(key) {
      calls.readiness.push(key);
      return state(key);
    },
    getFeatureRenderer(key) {
      calls.lookups.push(key);
      const readiness = state(key);
      return readiness.kind === "ready" ? readiness.renderer : undefined;
    },
    get hasVolumetricCloudRequest() {
      return this._volumetricCloudRequest?.enabled === true;
    },
    consumeVolumetricCloudRequest() {
      calls.consumed++;
      const request = this._volumetricCloudRequest;
      this._volumetricCloudRequest = undefined;
      return request;
    },
  };
  if (webgpu)
    context.requestVolumetricClouds = (config) => {
      calls.requests++;
      context._volumetricCloudRequest = config;
    };
  return context;
}

/**
 * Drives `frames` frames through beginFrame then the primitives update and
 * returns, per frame, the counters' change for the managed deck and the user
 * collection.
 */
function driveFrames(
  api,
  {
    webgpu,
    managedOn,
    userOn,
    frames = FRAMES,
    fallbackOn = true,
    noConsumer = false,
    managedShow = true,
    fallbackRenderer = false,
  },
) {
  const { default: Globe, CloudCollection, PrimitiveCollection } = api;
  const context = makeContext(webgpu, api.FeatureRendererKey, {
    noConsumer,
    fallbackRenderer,
  });
  const globe = new Globe({ maximumRadius: 6378137, minimumRadius: 6356752 });
  globe.render = () => {};
  const managed = globe.defaultCloudCollection;
  managed.enableVolumetric = managedOn;
  managed.volumetric.cloudWeatherMap = true;
  // This excluded dial exists only in the banked hook fixture and the synthetic
  // hook module, not the engine.
  managed.volumetric.cloudWeatherFallback = fallbackOn;
  managed.show = managedShow;
  const managedCounters = instrument(managed);

  const primitives = new PrimitiveCollection();
  const user = new CloudCollection({ enableVolumetric: userOn });
  user.volumetric.cloudWeatherMap = true;
  user.volumetric.cloudWeatherFallback = fallbackOn;
  const userCounters = instrument(user);
  primitives.add(user);

  const frameState = {
    context,
    frameNumber: 0,
    mode: api.SceneMode.SCENE3D,
    passes: { render: true, pick: false, pickVoxel: false },
    afterRender: [],
    commandList: [],
    shadowMaps: [],
    shadowState: { shadowsEnabled: false, lastDirtyTime: 0 },
    time: undefined,
  };
  const scene = {
    _frameState: frameState,
    frameState,
    mode: frameState.mode,
    _globe: globe,
    get globe() {
      return this._globe;
    },
    _groundPrimitives: new PrimitiveCollection(),
    _primitives: primitives,
  };

  const perFrame = [];
  try {
    for (let frame = 0; frame < frames; frame++) {
      frameState.frameNumber++;
      frameState.time = { dayNumber: 2461333, secondsOfDay: 43200 + frame };
      const before = {
        managed: { ...managedCounters },
        user: { ...userCounters },
      };
      globe.beginFrame(frameState);
      api.updateAndRenderPrimitives(scene);
      perFrame.push({
        managed: {
          updates: managedCounters.updates - before.managed.updates,
          ticks: managedCounters.ticks - before.managed.ticks,
          primitiveUpdates:
            managedCounters.primitiveUpdates - before.managed.primitiveUpdates,
        },
        user: {
          updates: userCounters.updates - before.user.updates,
          ticks: userCounters.ticks - before.user.ticks,
          primitiveUpdates:
            userCounters.primitiveUpdates - before.user.primitiveUpdates,
        },
      });
    }
    return {
      perFrame,
      managedState: managed._weatherState !== undefined,
      userState: user._weatherState !== undefined,
      fallbackRendererCalls: context.calls.fallbackRenderer,
      contextCalls: context.calls,
      fallbackOn,
      publicGlobeMatches: scene.globe === globe,
    };
  } finally {
    managed._weatherState?.destroy();
    user._weatherState?.destroy();
  }
}

/**
 * The expectations of one run. WebGPU: each collection whose deck is on is
 * ticked exactly once per frame, by exactly one caller. WebGL: a collection is
 * ticked at most once per frame and never creates weather state.
 */
function assertWeatherTickedOncePerFrame(run, { webgpu, managedOn, userOn }) {
  run.perFrame.forEach((frame, index) => {
    const at = `frame ${index + 1}`;
    assert.equal(
      frame.user.primitiveUpdates,
      1,
      `${at}: the primitives update reaches the user collection`,
    );
    assert.equal(
      frame.managed.primitiveUpdates,
      0,
      `${at}: the managed deck is not a primitive, no update reaches it`,
    );
    assert.equal(
      frame.managed.updates,
      1,
      `${at}: the managed deck is updated once by the globe's beginFrame`,
    );
    if (webgpu) {
      assert.equal(
        frame.user.updates,
        1,
        `${at}: a user collection is updated once by its own update`,
      );
      assert.equal(frame.managed.ticks, managedOn ? 1 : 0, `${at}: managed`);
      assert.equal(frame.user.ticks, userOn ? 1 : 0, `${at}: user`);
    } else {
      assert.ok(
        frame.user.updates <= 1,
        `${at}: at most one update of the user collection`,
      );
      assert.equal(frame.managed.ticks, 0, `${at}: no weather tick on WebGL`);
      assert.equal(frame.user.ticks, 0, `${at}: no weather tick on WebGL`);
    }
  });
  assert.equal(run.managedState, webgpu && managedOn, "managed weather state");
  assert.equal(run.userState, webgpu && userOn, "user weather state");
}

const SCENARIOS = [
  { name: "the managed deck only", managedOn: true, userOn: false },
  { name: "a user collection only", managedOn: false, userOn: true },
  {
    name: "the managed deck and a user collection",
    managedOn: true,
    userOn: true,
  },
];

for (const webgpu of [true, false]) {
  for (const scenario of SCENARIOS) {
    test(`${webgpu ? "WebGPU" : "WebGL"}: ${scenario.name} tick their weather once per frame`, async () => {
      const api = await loadBaseline();
      const options = { webgpu, ...scenario };
      assertWeatherTickedOncePerFrame(driveFrames(api, options), options);
    });
  }
}

// ---------------------------------------------------------------------------
// Inertness mutants: the same drive, with the real frame path altered.
// ---------------------------------------------------------------------------

/** Replaces `from` by `to`, which must occur exactly once in `source`. */
function replaceOnce(source, from, to) {
  assert.equal(
    source.split(from).length,
    2,
    `the anchor must occur exactly once: ${from.slice(0, 60)}`,
  );
  return source.replace(from, () => to);
}

const GLOBE_BEGIN_FRAME_CALL =
  "    this._defaultCloudCollection?._updateWeather?.(frameState);";
const COLLECTION_UPDATE_CALL =
  "      this._updateWeather(frameState);\n      if (";
const COLLECTION_RENDERER_GATE =
  "      defined(\n        frameState.context?.getFeatureRenderer?.(\n          FeatureRendererKey.CLOUD_COLLECTION,";
const PRIMITIVES_UPDATE_CALL = "    scene._primitives.update(frameState);";
const EXECUTOR_LAST_IMPORT = 'import SceneMode from "./SceneMode.js";';
const EXECUTOR_GLOBE_RENDER = "    scene._globe.render(frameState);\n  }\n";

/**
 * A module with the shape of a frame-path hook that ticks the managed deck
 * when an option asks for the WebGL fallback, then drives the procedural-cloud
 * fallback renderer. It carries the numeric keys inline because a stub module
 * cannot import.
 */
function frameHookSource({ proceduralClouds, scene3D, volumetric }) {
  return `
export default function updateCloudWeatherFallback(scene, frameState) {
  if (!frameState.passes.render) {
    return;
  }
  const context = frameState.context;
  const collection = scene.globe?.defaultCloudCollection;
  const managed = scene.globe?.show !== false ? collection : undefined;
  const eligible =
    managed?.show !== false &&
    managed?.renderMode === ${volumetric} &&
    managed.volumetric?.enabled === true;
  const managedFallback =
    eligible && managed.volumetric.cloudWeatherFallback === true;
  if (managedFallback) {
    collection?._updateWeather?.(frameState);
  }
  if (
    frameState.mode !== ${scene3D} ||
    (!context.hasVolumetricCloudRequest && !managedFallback)
  ) {
    const status = context.getFeatureRendererStatus(${proceduralClouds});
    status.renderer?.updateFallback?.(frameState, undefined);
    return;
  }
  const readiness = context.getFeatureRendererReadiness(${proceduralClouds});
  if (readiness.kind !== "ready") {
    return;
  }
  const renderer = context.getFeatureRenderer(${proceduralClouds});
  if (!renderer?.updateFallback) {
    return;
  }
  const request = context.consumeVolumetricCloudRequest();
  const config =
    request?.enabled === true
      ? request
      : managedFallback
        ? managed._resolveVolumetricConfig()
        : undefined;
  renderer.updateFallback(frameState, config);
}
`;
}

/** The executor rewrite that imports the hook and calls it after the globe renders. */
function installFrameHook(source) {
  const imported = replaceOnce(
    source,
    EXECUTOR_LAST_IMPORT,
    `${EXECUTOR_LAST_IMPORT}\nimport updateCloudWeatherFallback from "./CloudWeatherFallback.js";`,
  );
  return replaceOnce(
    imported,
    EXECUTOR_GLOBE_RENDER,
    `${EXECUTOR_GLOBE_RENDER}  updateCloudWeatherFallback(scene, frameState);\n`,
  );
}

const MUTANTS = [
  {
    label: "a second tick of the managed deck next to the beginFrame call",
    globeMutate: (source) =>
      replaceOnce(
        source,
        GLOBE_BEGIN_FRAME_CALL,
        `${GLOBE_BEGIN_FRAME_CALL}\n${GLOBE_BEGIN_FRAME_CALL}`,
      ),
    reason: /frame 1: the managed deck is updated once/,
    scenario: { webgpu: true, managedOn: true, userOn: false },
  },
  {
    label: "the beginFrame call made unreachable",
    globeMutate: (source) =>
      replaceOnce(
        source,
        GLOBE_BEGIN_FRAME_CALL,
        `    if (false) ${GLOBE_BEGIN_FRAME_CALL.trim()}`,
      ),
    reason: /frame 1: the managed deck is updated once/,
    scenario: { webgpu: true, managedOn: true, userOn: false },
  },
  {
    label: "a second tick inside CloudCollection.update",
    collectionMutate: (source) =>
      replaceOnce(
        source,
        COLLECTION_UPDATE_CALL,
        "      this._updateWeather(frameState);\n      this._updateWeather(frameState);\n      if (",
      ),
    reason: /frame 1: a user collection is updated once/,
    scenario: { webgpu: true, managedOn: false, userOn: true },
  },
  {
    label: "the CloudCollection.update call made unreachable",
    collectionMutate: (source) =>
      replaceOnce(
        source,
        COLLECTION_UPDATE_CALL,
        "      if (false) this._updateWeather(frameState);\n      if (",
      ),
    reason: /frame 1: a user collection is updated once/,
    scenario: { webgpu: true, managedOn: false, userOn: true },
  },
  {
    label:
      "a scene-level hook that ticks every collection after the primitives update",
    executorMutate: (source) =>
      replaceOnce(
        source,
        PRIMITIVES_UPDATE_CALL,
        `${PRIMITIVES_UPDATE_CALL}\n` +
          "    scene._globe._defaultCloudCollection?._updateWeather?.(frameState);\n" +
          "    scene._primitives.get(0)?._updateWeather?.(frameState);",
      ),
    reason: /frame 1: the managed deck is updated once/,
    scenario: { webgpu: true, managedOn: true, userOn: true },
  },
  {
    label: "the feature-renderer gate removed from the weather tick",
    collectionMutate: (source) =>
      replaceOnce(
        source,
        COLLECTION_RENDERER_GATE,
        `      true ||\n${COLLECTION_RENDERER_GATE}`,
      ),
    reason: /no weather tick on WebGL/,
    scenario: { webgpu: false, managedOn: true, userOn: true },
  },
  ...[true, false].map((webgpu) => ({
    label: `a fallback hook in a new module, called from the frame path with its option on (${webgpu ? "WebGPU" : "WebGL"})`,
    hook: true,
    reason: /frame 1: the managed deck is updated once/,
    scenario: { webgpu, managedOn: true, userOn: false },
  })),
];

async function loadMutantFramePath(mutant) {
  const overrides = [];
  if (mutant.collectionMutate) {
    overrides.push({
      basename: "CloudCollection.js",
      mutate: mutant.collectionMutate,
      label: mutant.label,
    });
  }
  if (mutant.executorMutate) {
    overrides.push({
      basename: "ViewportExecutor.js",
      mutate: mutant.executorMutate,
      label: mutant.label,
    });
  }
  let stubSources;
  if (mutant.hook) {
    const api = await loadBaseline();
    overrides.push({
      basename: "ViewportExecutor.js",
      mutate: installFrameHook,
      label: mutant.label,
    });
    stubSources = {
      "./CloudWeatherFallback.js": frameHookSource({
        proceduralClouds: api.FeatureRendererKey.PROCEDURAL_CLOUDS,
        scene3D: api.SceneMode.SCENE3D,
        volumetric: api.CloudRenderMode.VOLUMETRIC,
      }),
    };
  }
  return loadFramePath({
    globeMutate: mutant.globeMutate,
    label: mutant.label,
    overrides,
    stubSources,
  });
}

for (const mutant of MUTANTS) {
  test(`mutant: ${mutant.label} turns the expectations red`, async () => {
    const api = await loadMutantFramePath(mutant);
    assert.throws(
      () =>
        assertWeatherTickedOncePerFrame(
          driveFrames(api, mutant.scenario),
          mutant.scenario,
        ),
      { name: "AssertionError", message: mutant.reason },
      `${mutant.label} must fail the once-per-frame expectations`,
    );
  });
}

for (const webgpu of [true, false]) {
  test(`control: the same fallback hook with its option off is reached and stays green (${webgpu ? "WebGPU" : "WebGL"})`, async () => {
    const api = await loadMutantFramePath({
      label: "the fallback hook with its option off",
      hook: true,
    });
    const options = {
      webgpu,
      managedOn: true,
      userOn: true,
      fallbackOn: false,
      fallbackRenderer: true,
    };
    const run = driveFrames(api, options);
    assertWeatherTickedOncePerFrame(run, options);
    assert.equal(
      run.fallbackRendererCalls,
      FRAMES,
      "the hook ran every frame, so the green result is the option and not an unreached hook",
    );
  });
}

// Imported-helper proof controls for the excluded banked fallback.

function assertBankedHookCounts(run, webgpu, { noConsumer = false } = {}) {
  assert.equal(
    run.publicGlobeMatches,
    true,
    "the imported hook sees public scene.globe",
  );
  assert.equal(run.fallbackOn, true, "the fallback option is live");
  run.perFrame.forEach((frame, i) => {
    assert.equal(
      frame.managed.updates,
      2,
      "banked hook frame " + (i + 1) + ": managed updates must reach two",
    );
    assert.equal(
      frame.managed.ticks,
      webgpu && !noConsumer ? 2 : 0,
      "banked hook: actual weather-state ticks",
    );
    assert.equal(
      frame.user.updates,
      webgpu && !noConsumer ? 1 : 0,
      "banked hook reaches only the managed collection",
    );
    assert.equal(
      frame.user.ticks,
      webgpu && !noConsumer ? 1 : 0,
      "user weather is not duplicated",
    );
  });
  assert.ok(
    run.contextCalls.readiness.length + run.contextCalls.status.length >=
      FRAMES,
    "the imported hook must reach a concrete feature status/readiness API",
  );
}

test("frame import census rejects a new inert Scene/cloud helper before it can become a no-op stub", async () => {
  await assert.rejects(
    loadFramePath({
      overrides: [
        {
          basename: "ViewportExecutor.js",
          label: "unclassified imported helper",
          mutate: (source) =>
            'import neverCalledCloudHelper from "./CloudWeatherUnclassified.js";\n' +
            source,
        },
      ],
    }),
    {
      name: "AssertionError",
      message: /unclassified frame import.*CloudWeatherUnclassified/,
    },
  );
});

test("frame import census also rejects an inert side-effect Scene import", async () => {
  await assert.rejects(
    loadFramePath({
      overrides: [
        {
          basename: "ViewportExecutor.js",
          label: "unclassified side-effect helper",
          mutate: (source) =>
            'import "./CloudWeatherUnclassified.js";\n' + source,
        },
      ],
    }),
    {
      name: "AssertionError",
      message: /unclassified frame import.*CloudWeatherUnclassified/,
    },
  );
});

for (const webgpu of [true, false]) {
  test(
    (webgpu ? "WebGPU" : "WebGL") +
      ": exact imported 3490b hook is rejected specifically by managed update count",
    async (t) => {
      const api = await loadFramePath({ importedHook: true });
      const scenario = {
        webgpu,
        managedOn: true,
        userOn: true,
        fallbackOn: true,
      };
      const run = driveFrames(api, scenario);
      assertBankedHookCounts(run, webgpu);
      let countFailure;
      assert.throws(
        () => assertWeatherTickedOncePerFrame(run, scenario),
        (error) => {
          countFailure = { name: error.name, message: error.message };
          return (
            error.name === "AssertionError" &&
            /frame 1: the managed deck is updated once/.test(error.message)
          );
        },
        "the banked helper must fail by count, never by a missing context API",
      );
      t.diagnostic(
        "B2_COUNTEREXAMPLE " +
          JSON.stringify({ webgpu, scenario, run, countFailure }),
      );
    },
  );
}

test("imported-hook control catches the old permissive-stubber blindness", async () => {
  await assert.rejects(
    loadFramePath({ importedHook: true, hideImportedHook: true }),
    {
      name: "AssertionError",
      message:
        /unclassified frame import.*cloud-weather-update-count-3490b-hook/,
    },
  );
  // Explicitly reproduce the old allowlist mistake only as an adversary. The
  // ordinary once-per-frame assertion passes, but the imported control fails.
  const api = await loadFramePath({
    importedHook: true,
    hideImportedHook: true,
    allowHookStub: true,
  });
  const scenario = {
    webgpu: true,
    managedOn: true,
    userOn: true,
    fallbackOn: true,
  };
  const blind = driveFrames(api, scenario);
  assertWeatherTickedOncePerFrame(blind, scenario);
  assert.throws(() => assertBankedHookCounts(blind, true), {
    name: "AssertionError",
    message: /managed updates must reach two/,
  });
});

test("imported-hook count control rejects an unreachable banked weather call", async () => {
  const api = await loadFramePath({
    importedHook: true,
    overrides: [
      {
        basename: HOOK_STEM,
        label: "banked call made inert",
        mutate: (source) =>
          replaceOnce(
            source,
            "  if (managedFallback) { collection?._updateWeather?.(frameState); }",
            "  if (false && managedFallback) { collection?._updateWeather?.(frameState); }",
          ),
      },
    ],
  });
  const scenario = {
    webgpu: true,
    managedOn: true,
    userOn: true,
    fallbackOn: true,
  };
  const inert = driveFrames(api, scenario);
  assertWeatherTickedOncePerFrame(inert, scenario);
  assert.throws(() => assertBankedHookCounts(inert, true), {
    name: "AssertionError",
    message: /managed updates must reach two/,
  });
});

for (const control of [
  { name: "fallback off", managedOn: true, userOn: false, fallbackOn: false },
  {
    name: "managed volumetric deck disabled",
    managedOn: false,
    fallbackOn: true,
  },
]) {
  test(
    "imported-hook control: " + control.name + " preserves one managed update",
    async () => {
      const api = await loadFramePath({ importedHook: true });
      const scenario = { webgpu: true, userOn: true, ...control };
      const run = driveFrames(api, scenario);
      assertWeatherTickedOncePerFrame(run, scenario);
      assert.ok(
        run.contextCalls.status.length + run.contextCalls.readiness.length >=
          FRAMES,
        "the off/disabled control still executes the imported helper",
      );
    },
  );
}

test("no cloud consumer creates no weather state; imported fallback still exposes duplicate managed calls", async () => {
  const scenario = {
    webgpu: true,
    managedOn: true,
    userOn: true,
    noConsumer: true,
    fallbackOn: true,
  };
  const normal = driveFrames(await loadBaseline(), scenario);
  assertWeatherTickedOncePerFrame(normal, { ...scenario, webgpu: false });
  const banked = driveFrames(
    await loadFramePath({ importedHook: true }),
    scenario,
  );
  assertBankedHookCounts(banked, true, { noConsumer: true });
  assert.throws(
    () =>
      assertWeatherTickedOncePerFrame(banked, { ...scenario, webgpu: false }),
    { name: "AssertionError", message: /the managed deck is updated once/ },
  );
});
