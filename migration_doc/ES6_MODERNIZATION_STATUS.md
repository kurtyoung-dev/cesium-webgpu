# ES6 / TypeScript Modernization Status

**Scope:** Canonical source only — `packages/engine/Source/` and `packages/widgets/Source/`; section 7 also carries the size records of the probe kit under `Tools/visual-regression/`.
**Excluded:** root `Source/` (build output), `Build/`, `node_modules/`, `**/ThirdParty/**`, `**/Workers/**` (generated), and `*.d.ts`.

**Nature of this document:** This is an **inventory of remaining pre-ES6 surface**, not a mandate to mass-rewrite. Per the ES6 rule (`.claude/skills/engine-code-standards/SKILL.md`): *"When making >10 lines of changes to a file, modernize pre-ES6 patterns (var→const/let, prototype→class, Object.defineProperties→get/set, string concat→template literals); NEVER modernize a file you are not otherwise touching."* Conversions are **opportunistic on-touch**, not a campaign.

> Note: raw grep counts differ between scan passes depending on whether shader-string files and generated chunks were filtered. Where scans disagree, the lower (canonical-JS-only) figure is the load-bearing one and the discrepancy is called out. Treat all counts as approximate.

> **Refreshed 2026-09-05** (Batch 1424, `dc58236ebd`, doc-fitness follow-up G-41): the three headline
> counts at §1 and §3 below were re-measured directly, not carried forward from the prior pass —
> `find packages/engine/Source/Renderer/WebGPU -name '*.ts' ! -name '*.d.ts' | wc -l` → 240,
> `find packages/engine/Source/Renderer/WebGPU -name '*.js' | wc -l` → 34, and for the engine+widgets
> total per this doc's own §Scope exclusions, `find packages/engine/Source packages/widgets/Source
> -name '*.ts' ! -name '*.d.ts' ! -path '*/ThirdParty/*' ! -path '*/Workers/*' | wc -l` → 275 with the
> `*.js` equivalent → 1,193. The per-subsystem breakdown table in §3 (rows other than the WebGPU-only
> and Renderer parent rows) was not re-derived in this pass and may still carry stale per-directory
> splits. **Fix round 1 (2026-09-05):** the Renderer parent row was found to contradict its own
> WebGPU-only child (240 `.ts` exceeding a 177 `.ts` parent) and was re-measured —
> `find packages/engine/Source/Renderer -name '*.ts' ! -name '*.d.ts' | wc -l` → 256,
> `find packages/engine/Source/Renderer -name '*.js' | wc -l` → 87. **Fix round 2 (2026-09-05):**
> the Scene row was found to contradict the same headline (a stated 1 `.ts` file, but Renderer's
> 256 alone already falls short of the 275 total by 19) and was re-measured —
> `find packages/engine/Source/Scene -name '*.ts' ! -name '*.d.ts' | wc -l` → 19,
> `find packages/engine/Source/Scene -name '*.js' | wc -l` → 621. The 19 are real tracked source
> files, not an artifact of the command: 7 in `Scene/` proper (`AtmosphericEffects.ts`,
> `EnvironmentFrustumDemand.ts`, `HdrDisplayCapability.ts`, `LightTypes.ts`,
> `SkyBoxResolutionPolicy.ts`, `StarFieldMath.ts`, `WaterClassificationProvider.ts`) and 12 under
> `Scene/Weather/`. With this row corrected, §3's `.ts` column now sums to 256 + 19 + 0 + 0 + 0 + 0
> = 275, matching the headline exactly — `Renderer` and `Scene` are the only two in-scope
> directories holding any `.ts` at all. The `Core`, `DataSources`, and `Shaders` `.js`
> counts remain unverified this pass and stay hedged with `~` (`Shaders` is the special case — its
> `.js` are build-generated into this same canonical tree and gitignored, so the tracked count is
> 0; see the row note in §3); `Services` (`6`) is exact and not
> hedged.

---

## 1. Executive Summary

The fork is **substantially modernized**. The prototype-based-class era is essentially over in canonical source: there are **zero `*.prototype = ` constructor-function class definitions** (the only `Object.create(...prototype)` chains are 4 legitimate abstract-base subclasses in `Scene/TilePathResolver.js`). ES6 `class` syntax is the norm — ~545 files use `class`, and every one of the 240 WebGPU `.ts` files (measured 2026-09-05, see note above) is full modern ES2022 (arrow fns, `const`/`let`, template literals, `?.`, `??`, async/await, class getters — no `var`, no `Object.defineProperties`).

What **remains** is concentrated in two idioms inside the legacy `.js` half of the codebase:

1. **`Object.defineProperties` getter/setter blocks** (~99–107 occurrences across ~81–87 files) — the dominant remaining pre-ES6 pattern. Heaviest in `DataSources/*Graphics.js` (BillboardGraphics, ModelGraphics, PolygonGraphics — 40–60+ properties each) and `DataSources/Entity.js`.
2. **`this._private` convention + convention-based privacy** (~4,530 assignments) instead of ES2022 `#private` fields (only **1** `#field` exists in the whole canonical tree).

Plus a long tail: scattered `.apply()`/`.bind()` + `arguments` (~29 files), `=== undefined` coexisting with the `defined()` helper (~193 raw checks), `hasOwnProperty` (~101 uses, zero `Object.hasOwn`), and minor string-concat in data-source parsers. There is **no remaining `var` in actual JavaScript** — the 100+ `var` grep hits are all WGSL shader strings (`var<uniform>`, `var material:`) embedded in JS template literals, which are syntactically required and not modernizable.

The TypeScript story is bifurcated: the **WebGPU renderer is ~87% TS**, while **Core / Scene / DataSources are ~0% TS** (still ES6-class JavaScript). That JS remainder is where all the legacy idioms above live.

---

## 2. Remaining Pre-ES6 Patterns

| Pattern | Approx count (canonical JS) | Files | Worst offenders | Notes |
|---|---|---|---|---|
| **`var` (real JS)** | **0** | 0 | — | All ~100–1,200 grep hits are WGSL shader strings in template literals (`WebGPUGroundPolylineRenderer.js` 46, `Scene/Material.js` 16, `WebGPUVector3DTileClampedPolylinesRenderer.js` 16, `WebGPUShadowMapRenderer.js` 10). Not modernizable; ESLint `no-var` ignores string contents. |
| **Prototype-as-class (`X.prototype = `)** | **0** | 0 | — | Constructor-function classes fully eliminated. |
| **`Object.create(Base.prototype)` chains** | 4 | 1 | `Scene/TilePathResolver.js` (4 subclasses of abstract base) | Legitimate abstract-base inheritance; **leave as-is**. |
| **`.prototype.method = function`** | ~319 *(broad scan)* | ~54 | `Scene/Expression.js` (42 — AST `Node` eval), `Renderer/WebGPU/WGSLShaderBuilder.js` (24), `Renderer/createUniform.js` (13), `Renderer/createUniformArray.js` (13), `DataSources/Static*Batch.js` (7–9 each), `Scene/PolylineCollection.js` (9) | Broad scan counts internal helper structs + builder structs that haven't been promoted to `class`. The conflicting "0 prototype" scan was counting only `X.prototype = ` reassignment; method-attachment on a constructor's prototype still exists. **Genuine class candidates when touched.** |
| **`Object.defineProperties`** | **~99–107** | **~81–87** | `Scene/AtmosphericConditions.js` (9 facade-leaf blocks), `DataSources/ModelGraphics.js` (~60 props, single largest block), `DataSources/BillboardGraphics.js` (~40+), `DataSources/PolygonGraphics.js`, `DataSources/Entity.js` (2 blocks, ~40 props), `Scene/PostProcessStageLibrary.js` (4), `Scene/TilePathResolver.js` (5), `DataSources/GeoJsonDataSource.js` (2) | **Dominant remaining pre-ES6 pattern.** Many use `createPropertyDescriptor(...)` factories (Graphics classes) — these are *not* trivial 1:1 `get`/`set` conversions. |
| **`Object.defineProperty` (singular)** | ~9 | small utils | `Core/Resource.js`, `Core/Check.js` | Minor. |
| **CommonJS `require` / `module.exports`** | **~0** | 0 | (3 `require` hits are in `Workers/` / `ThirdParty/` — excluded) | Canonical source is ES-modules-only. Clean. |
| **`.apply()` / `.bind()`** | ~29 files | 29 | `Core/wrapFunction.js` (2, with `arguments`), `Scene/MetadataComponentType.js` (4), `Renderer/Context.js` (2), `Scene/GaussianSplatPrimitive.js` (2), `Core/Event.js` (1) | Could become spread/arrow; low value, some intentional. |
| **`arguments` object** | 1 | 1 | `Core/wrapFunction.js` | Convert to rest params on-touch. |
| **`=== undefined` / `typeof === "undefined"`** | ~193 (excl. 98 in excluded `google-earth-dbroot-parser.js`) | ~47 | `Core/Cesium3DTilesTerrain*.js` (4–7 each) | Coexists with `defined()` helper; stylistic inconsistency, not a bug. |
| **`hasOwnProperty` (vs `Object.hasOwn`)** | ~101 | ~82 | scattered | Zero `Object.hasOwn` adoption. |
| **String concat (`" + "`)** | ~10–15% of string-building | tail | KML/GeoJSON/GPX parsers, `Scene/AtmosphericConditions.js` (1) | ~85–90% already template literals. Bulk of remaining concat is in excluded ThirdParty parsers. |
| **`for (var ... in/of)`** | 0 | 0 | — | Clean (1 hit was excluded ThirdParty). |
| **IIFE module wrappers** | 0 | 0 | — | 116 IIFE hits are legitimate closures/init, not module wrappers. |

---

## 3. TypeScript vs JavaScript Balance

**Overall (engine + widgets, excluding `.d.ts`):** 275 `.ts` vs 1,193 `.js` → **~19% TypeScript** (measured 2026-09-05, see note in §1's preamble; per this doc's own §Scope exclusions of `ThirdParty/`, `Workers/`).

**Per-subsystem (`packages/engine/Source/`):**

| Subsystem | .ts | .js | % TS |
|---|---|---|---|
| **Renderer (incl. WebGPU)** | 256 | 87 | **~75%** (measured 2026-09-05) |
| ↳ Renderer/WebGPU only | 240 | 34 | **~88%** (measured 2026-09-05) |
| Scene | 19 | 621 | **~3%** (measured 2026-09-05) |
| Core | 0 | ~290 | 0% |
| DataSources | 0 | ~108 | 0% |
| Shaders (JS string modules) | 0 | ~590 | 0% |
| Services | 0 | 6 | 0% |

> Row note — `Shaders`, and the build state of every `.js` count here: these counts are measured on
> an **unbuilt** tree. `gulp build` generates one `.js` string module per shader **into this same
> canonical directory** (`scripts/build.js:979`, `:1152`), untracked via
> `packages/engine/.gitignore:5` (`Source/Shaders/**/*.js`) — 656 of them at this HEAD. So the
> stable figure is **0 _tracked_ `.js`** (`git ls-files` → 0, built or not), the `~590` is a stale
> count of those generated modules, and the root `Source/Shaders/` build output holds no `.js` at
> all. Same caveat on §1's headline: `1,193` is the unbuilt figure; built it is 1,849, and without
> this doc's `ThirdParty/`/`Workers/` exclusions it is **1,913** — which is where the audit's
> `1,913` comes from. A different measurement, not a transposition.

**Where the big JS remainder lives:** Core, Scene, and DataSources (~950 files combined, ~0% TS). These hold nearly all the legacy idioms in §2. The WebGPU renderer is the modern island — all-`.ts`, all-ES2022, ESLint + tsconfig enforced.

**Largest legacy files** (ES6 classes, but `Object.defineProperties` + string-concat heavy): `Scene/Scene.js` (~5,326 LOC), `DataSources/CzmlDataSource.js` (~5,158), `DataSources/KmlDataSource.js` (~4,255), `Scene/Cesium3DTileset.js` (~4,166).

**Interop bridge:** 18 co-located `.d.ts` shims (9 Core math types, 8 Renderer, 1 Scene) let the TS WebGPU code consume untyped JS. `Renderer/WebGPU/cesium-js-types.d.ts` (~1,328 LOC) is the central ambient surface (FrameState, UniformState, DrawCommand, Scene), using opaque branded types for pass-through objects. This layer is well-targeted and minimal — **no drift risk flagged**.

---

## 4. ES2022 Opportunities

**Build target is ES2022-safe to emit:** `packages/engine/tsconfig.json` and root tsconfig both set `"target": "ES2022"` / `"module": "ES2022"`. No polyfill strategy needed. (`allowJs: true`, `checkJs: false`, `strict: false` with `noImplicitAny: true` — incremental adoption posture.)

| ES2022 feature | Current adoption | Opportunity / verdict |
|---|---|---|
| **`#private` fields** | **1** in entire canonical tree; ~4,530 `this._x` convention instead | Highest theoretical value (true encapsulation) but **HIGH RISK** — `scene._context`-style access is part of the de facto public surface of a shipped library; flipping to `#` is a breaking change needing a deprecation plan. **Do NOT mass-convert.** Only adopt in brand-new classes. |
| **Class `get`/`set` (replacing `Object.defineProperties`)** | ~545 classes already use native getters; ~99–107 blocks still on `defineProperties` | **Best opportunistic target.** Convert when the owning file is otherwise edited. Watch out for `createPropertyDescriptor(...)` factory blocks (Graphics classes) — those resist 1:1 conversion. |
| **`Object.hasOwn()`** | 0 (vs ~101 `hasOwnProperty`) | Low-risk on-touch swap. |
| **`String.replaceAll()`** | 0 (vs regex `.replace(/x/g)`) | Cosmetic; a few sites (`demodernizeShader.js`, `ModelUtility.js`). |
| **`Array.prototype.at()`** | 2 (vs many `arr[arr.length-1]`) | Cosmetic. |
| **Logical assignment `??= / \|\|= / &&=`** | ~1 | Cosmetic; nice for fallback init. |
| **`Array.flat()` / `flatMap()`** | 3 | Limited use cases. |
| **`structuredClone()`** | 0 | Custom `clone()` utility in use; not worth changing. |
| **Error `.cause`** | 0 | Error chaining not prevalent. |
| **Top-level await** | 0 | N/A pattern-wise. |

---

## 5. Tooling & Enforcement

**Already enforced (prevents regressions):**

- **ESLint `no-var`: `"error"`** and **`prefer-const`: `"error"`** (via `@cesium/eslint-config/common.js`) — any *new* JS `var` is caught at lint time. (Correctly ignores `var` inside WGSL strings.)
- ESLint bans `@ts-ignore`, requires `@ts-expect-error` descriptions; disallows `new X.fromDegrees()` misuse; disallows `Array.push.apply()` (prefers spread); no use-before-define in classes; TS-ESLint recommended rules on `.ts`.
- `noImplicitAny: true` on `.ts` — catches untyped cross-module boundaries.
- ESLint ignores root `Source/` (build output), `ThirdParty/`, `Workers/`, `Shaders/**` — matches this audit's scope.
- CLAUDE.md project rule: **TypeScript `any` ban** (use `unknown`/unions/generics).

**Gaps (no automated guard):**

- **No rule prevents new `Object.defineProperties` getter/setter blocks** — a new prototype-style accessor pattern would lint clean.
- **No rule prevents attaching methods to `.prototype`** (constructor-function-style class authoring) — only `var` is blocked, not the broader pre-class idiom.
- **No `prefer-object-has-own` / `prefer-string-replace-all`** rules — so `hasOwnProperty` and regex-replace keep accreting.
- **No enforcement nudging `#private`** over `this._` (and given the public-surface risk, that's appropriate — leave it).
- `checkJs: false` — JS type errors are not surfaced unless a file opts in.

---

## 6. Strategy & Priorities

**Reaffirm the incremental rule:** Modernize a file **only when you're already making >10 lines of changes to it.** Never open a file solely to modernize it. This audit is the map of what *would* be modernized on-touch — not a work queue.

### Highest-value OPPORTUNISTIC targets (likely to be edited anyway)

- `Scene/Scene.js`, `Scene/Cesium3DTileset.js` — large, frequently touched; convert their `Object.defineProperties` getters → class `get`/`set` and string-concat → template literals **when next edited**.
- `DataSources/ModelGraphics.js`, `BillboardGraphics.js`, `PolygonGraphics.js`, `Entity.js` — biggest `defineProperties` blocks; convert on-touch, but note the `createPropertyDescriptor` factory blocks are not 1:1.
- `Scene/Expression.js` (42 prototype methods), `Renderer/WebGPU/WGSLShaderBuilder.js` (24), `Renderer/createUniform.js` / `createUniformArray.js` (13 each) — genuine `class` promotion candidates when touched.
- `Core/wrapFunction.js` — `arguments` → rest params, `.apply` → spread (tiny, safe).

### Possibly worth a dedicated, *low-risk* pass (optional)

- A mechanical `hasOwnProperty` → `Object.hasOwn()` sweep (~101 sites, ~82 files) — purely additive, ES2022-safe, easy to review. Only if the user explicitly wants a focused cleanup; otherwise on-touch.

### Do NOT mass-rewrite (risk > value)

- **`this._x` → `#private`** across the codebase — breaking change to the de facto public API of a shipped library; needs deprecation planning. New classes only.
- **WGSL `var` in shader strings** — syntactically required; not JS.
- **`Object.create` chains in `TilePathResolver.js`** — legitimate abstract-base inheritance.
- **Blanket `=== undefined` → `defined()`** — both are accepted in the codebase; not worth churn.
- **Bulk `Object.defineProperties` conversion** outside of files you're already editing — high churn, large review surface, no functional gain.
- **Bulk JS→TS conversion of Core/Scene/DataSources** — strategic, multi-day per subsystem; only undertake `Scene.js`/`FrameState`-class conversion if deeper WebGPU type-narrowing demands it.

---

## 7. Decomposition log

The file-size rule in `.claude/skills/engine-code-standards/SKILL.md` ("files over ~1,000 lines SHOULD be decomposed … when
touching a file over 1000 lines for functional changes, decompose it too") asks
for its records here. Add-only, newest last. A row names what moved, where it
went, the line delta, and the functional change that occasioned it — never a
decomposition performed for its own sake, which the incremental rule forbids.

| Date | File (before → after) | Slice extracted | Went to | Occasioned by |
|---|---|---|---|---|
| 2026-09-12 | `Renderer/WebGPU/WebGPUProceduralCloudRenderer.ts` 5,570 → 5,534 | The cloud quality resolver/preset seam: the duplicate `resolveCloudQuality` and its `QualityResolverInputs`, the config→inputs gather, the `qualityFlags` bit assembly, and the `lightSampleScale` / `erosionStrength` / tier-lighting derivations | `Renderer/WebGPU/WebGPUCloudTierPresets.ts` 234 → 469 (`buildCloudQualityInputs`, `shouldDefaultPhysicalAerial`, `buildCloudQualityBlock`) | `C13-N10` — one quality resolver. The renderer held a second copy of the tier table and of the `"auto"` altitude bands, and it was the copy that reached the uniforms; the preset table was inert. Both files stay under 1,000 lines; the renderer's main class stays in place. Node-assertable by construction, which is what `cloud-tier-single-source.spec.mjs` needs |
| 2026-11-01 | `Renderer/WebGPU/WebGPUGlobeSurfacePipelines.ts` 1,667 → 1,611 | The ocean-tier host view, quantized-stride helper, prior-tier synchronous fallback probe (`Tier 1` and `WATER_PROVIDER_PARITY`), and delayed Tier 2 warm task | `Renderer/WebGPU/WebGPUGlobeSurfaceOceanTiers.ts` 350 → 506 (`quantizedStrideFor`, `withOceanTier`, `resolvePriorOceanTierSyncPipeline`, `scheduleOceanTier2WarmTask`) | `NEW-WATER-GREAT-LAKES-BLACK-FRAME` (`oronwe`) — widening globe pipeline fallback resolution to `WATER_PROVIDER_PARITY` and intermediate ocean tiers while shrinking `WebGPUGlobeSurfacePipelines.ts` below baseline |
| 2026-11-01 | `Renderer/WebGPU/WebGPUGlobeSurfaceTextures.ts` 1,141 → 954 | The water-mask GPU texture resolution, single-copy deferred compatibility-stub guard, and deferred/inline cache retirement helpers | `Renderer/WebGPU/WebGPUGlobeSurfaceWaterMasks.ts` new → 266 (`getOrCreateWaterMaskTexture`, `clearWaterMaskTextureCache`, `WaterMaskTextureHost`) | `NEW-WATER-MASK-STUB-COPY` (`oronwe`) — single-copy water-mask GPU upload and deferred `scheduleTextureDestroy` retirement, bringing both globe texture modules under 1,000 lines |
| 2026-11-01 | `Scene/GlobeWater.js` 1,318 → 1,324 | The rendered-tile water-mask camera sampler (with ancestor `waterMaskTranslationAndScale` UV transform and V flip), local sea-level EGM2008 geoid + tide hysteresis gate, and inland hydrography dive-eligibility evaluator | `Scene/GlobeWaterDiveGate.js` new → 468 (`SEA_LEVEL_SURFACE_TOLERANCE_METERS`, `DIVE_SURFACE_ENTER_BAND_METERS`, `DIVE_SURFACE_EXIT_BAND_METERS`, `sampleRenderedTileWaterAtCamera`, `evaluateDiveAtSurfaceHeight`) | `W2B-E1` / `W2B-E6` (`dorlas`) — tile-mask, geoid-datum, and hysteresis water-dive gate; `Scene/GlobeWater.js` still grows by 6 lines |
| 2026-11-01 | `Scene/BathymetryTensorMap.ts` 2,758 → 692 → 733 (the lazy catalogue view's Proxy-invariant traps) | The six oceanographic/bio-optical/wave evaluators and their enums/interfaces; the 47-patch synthetic regional survey catalog (lazy `getGlobalWmtsBathymetrySurveys`) and `WMTSBathymetryTensorTileProvider`; and the four renderer-unconsumed CPU reference optics models | `Scene/BathymetryOceanographicOptics.ts` new → 748 (`PelagicZone`, `PolarSeaIceRegime`, `evaluateUnderwaterVerticalProfile`, `evaluateWaterlineMeniscusAndWetness`, `evaluatePolarSeaIceAndGlacialOptics`, `evaluateKelvinWakeAndBuoyancyQuery`, `evaluateCase2BioOpticalIOP`, `evaluateFetchLimitedWaveSpectrum`); `Scene/BathymetryWmtsTileProvider.ts` new → 896 (`getGlobalWmtsBathymetrySurveys`, `WMTSBathymetryTensorTileProvider`); `Tools/visual-regression/lib/water-optics-cpu-ref.mjs` new → 340 (`evaluateSnellsWindowOptics`, `evaluateSeabedSubstrateOptics`, `evaluateBenthicMicroRelief`, `evaluateShoreRefractionAndSwashOptics`) | `B.7 w2c` / `DEF B22` / `DEF B23` (`beraid`) — relocating the four Tools-only CPU reference optics models out of the engine, replacing the eager survey/basin arrays with lazy memoized accessors (`GLOBAL_WMTS_BATHYMETRY_SURVEYS` stays re-exported from `BathymetryTensorMap.ts` as a lazy view of `getGlobalWmtsBathymetrySurveys()`), and decomposing `Scene/BathymetryTensorMap.ts` into three `< 950`-line modules; the evaluators, the WMTS provider and the catalog stay re-exported from `BathymetryTensorMap.ts`, while `BATHYMETRY_SHELF_DEPTH_M`, `SEAWATER_REFRACTIVE_INDEX`, `SNELL_CRITICAL_ANGLE_RAD`, `CARBONATE_COMPENSATION_DEPTH_M`, the four CPU models and their four result interfaces leave the engine module |
| 2026-11-02 | `Renderer/WebGPU/WebGPUGlobeSurfaceCameraUB.ts` 1,538 → 1,492 | `WaterCameraControlSource`, `WaterCameraControls`, `resolveWaterCameraControls`, once-per-frame `resolveWaterCameraLanes` (EGM2008 geoid undulation + 3D FFT core radius), per-tile f64 `writeWaterCameraTail` (`rovSpotlightGain`, `emergenceWetness`, `waterCameraControl`, `waterWaveGroupControl`), and `shouldRetainSubmergedOceanSkirts` | `Renderer/WebGPU/WebGPUGlobeSurfaceWaterUB.ts` new → 364 (`OCEAN_GROUP_REPEATS`, `resolveWaterCameraControls`, `resolveWaterCameraLanes`, `writeWaterCameraTail`, `shouldRetainSubmergedOceanSkirts`) | `B.8 w4a + B.9 w4b` (`inglorion`) — relocating the enhanced-ocean camera controls out of `hdrControl.w` and `cloudShadowCascadeParams.zw` into the dedicated `CameraUniforms` water tail (`264 → 272` floats) while shrinking `WebGPUGlobeSurfaceCameraUB.ts` below baseline (`DX-WEBGPU-GLOBE-UB-PACKER-DECOMPOSITION`) |
| 2026-11-14 | `Scene/Globe.js` 2,134 → 2,098 (`wc -l`; round 4c's copy against round 4d's) | `Globe.getHeight`'s quadtree walk (the level-zero lookup, the descent through the raw child fields in south-west, south-east, north-west, north-east order, the deepest tile with a rendered mesh) and its helper `tileIfContainsCartographic`, moved unchanged | `Scene/findGlobeHeightTile.js` new → 85 (`findGlobeHeightTile`); `Globe.js` keeps the call and gains the one-line `_getHeightTile` | `Bug water-19` (water-ab round 4d, lane `vingilot`) — the dive gate reads the water of the tile the height is read from through one walk that `Globe.getHeight` and the gate share (`Scene/GlobeWaterDiveGate.js` 565 → 506 drops its own walk); `Globe.getHeight` returns what it returned before for every input. `Globe.js` stays over 1,000 lines: the slice §7.1 names is still owed |
| 2026-11-14 | `Tools/visual-regression/lib/landing-water-proof-verdicts.mjs` 1,279 → 830 (new in the water kit: 1,106 at round 2, 1,244 at round 3) | Two proof kinds, each with its header paragraph: `altitude-agreement` (E-FFT-column: `agreementOfPairs`, `disagreeing`, `readFrustumBands`, `proveAltitudeAgreement`) and `rebase` (E-FFT-rebase: `foamReadbacksEqual`, `rebaseWitnessReason`, `proveRebase`) | `Tools/visual-regression/lib/landing-water-proof-column.mjs` new → 270 (276 after water-kit round 3c judged the log-depth twins on both domains through one shared function); `Tools/visual-regression/lib/landing-water-proof-rebase.mjs` new → 244. Both are called through the verdict file's `PROOF_KINDS` table with its page readers (`PROOF_HELPERS`, which gained `loadCapture`), as `lib/landing-water-proof-globe-lamp.mjs` already was | Water-kit round 3b, under the seat's size ruling for the kit (a file of this lane that a round changes functionally is split, by a move that changes no logic and is checked by a script): the round changed the file functionally (`E-FFT-column` judged over the whole frame and the round-2 region), so it was split along its proof kinds by a move that changes no logic, checked by a script with a negative control. Its one export (`waterProofReadings`) and its one importer (`probe-landing-cells.mjs`) are unchanged |
| 2026-11-14 | `Tools/visual-regression/lib/landing-cell-stage.mjs` 1,120 → 989 (983 at the kit's base) | `refuseRendererMismatch` with its doc, the header paragraphs on the overlay and the adapter, and the stage's dial vocabulary (the scene, globe, water and step dial lists, the five value lists, the epoch pattern, the pipeline-wait defaults) | `Tools/visual-regression/lib/landing-stage-contract.mjs` new → 191; the stage re-exports it (`export *`), so its 20 export names and every caller are unchanged | Water-kit round 3 put the `debugShowGBufferNormals` dial and the `gpuAdapter` / `contextCreation` reads into the stage (983 → 1,120) against `DX-KIT-LANDING-STAGE-HEADROOM` ("the next dial goes to a companion piece"). Round 3b moved the vocabulary in place of round 3's page-side reads, which stay in the one page function `page.evaluate` serialises (the seat's rulings: round 3's additions move to a companion piece and the stage comes under 1,000 lines with its callers unchanged; the vocabulary's move in place of the page-side reads is accepted); the next dial needs a second evaluate or a table the page function reads (a row) |
| 2026-11-06 | `Renderer/WebGPU/WebGPUProceduralCloudRenderer.ts` 6,999 → 7,179 (net growth: the cloud integration adds more than it moves); `Scene/CloudVolumetrics.js` 1,292 → 977; `Renderer/WebGPU/WebGPUGlobeSurfaceRenderer.ts` 3,294 → 3,282; `Renderer/WebGPU/WebGPUGlobeSurfacePipelines.ts` 1,611 → 1,517; `Scene/GlobeSurfaceTileProviderRendering.js` 2,780 → 2,766 | Out of the cloud renderer: march recipe resolution and the async variant requests; noise pipeline preparation and per-cache bake ownership; the detailed main bind-group layout; the new regional root admission lands in its own module. Out of CloudVolumetrics: fifteen experimental cache, bounds and lighting descriptors with their JSDoc and closure defaults; the new spatial-proxy controls install from their own module. Out of the globe: the pipeline prewarm table, its admission and the scene warmup transport | `Renderer/WebGPU/WebGPUCloudMarchRecipe.ts` 226, `WebGPUCloudMarchPipelines.ts` 122, `WebGPUCloudNoisePreparation.ts` 349, `WebGPUCloudNoisePipelines.ts` 211, `WebGPUCloudMainLayout.ts` 50, `WebGPUCloudSpatialProxyRootBridge.ts` 803; `Scene/CloudVolumetricCacheControls.ts` 351, `Scene/CloudSpatialProxyControls.ts` 339; `Renderer/WebGPU/WebGPUGlobeSurfaceWarmup.ts` 161, `Scene/GlobeSurfacePipelineWarmup.ts` 43 | The cloud integration batch. The cloud renderer stays over the 1,000-line threshold and grew; its decomposition is not done in this batch (later batches re-cut on the file) and is a ledger row of its own (`NEW-CLOUD-RENDERER-DECOMPOSITION-REMAINDER`). Also grown by this batch without decomposition (debt recorded, not paid): `Renderer/GraphicsContext.ts` 2,476 → 2,498, `Renderer/WebGPU/WebGPUContext.ts` 8,012 → 8,027, `Shaders/WebGPU/Environment/ProceduralClouds.wgsl` 3,188 → 3,367, and the type declarations `Renderer/WebGPU/cesium-js-types.d.ts` 1,972 → 1,996. Counts are `wc -l` at the landing base and at the integrated tree. |
| 2026-11-15 | `Renderer/WebGPU/WebGPUContext.ts` 8,027 → 8,038; `Renderer/WebGPU/WebGPUGlobeSurfacePipelines.ts` 1,517 → 1,564; `Renderer/WebGPU/WebGPUGlobeSurfaceRenderer.ts` 3,282 → 3,312 (`wc -l` on main after the cloud integration batch, before and after this change) | None: touched functionally, not decomposed | - | The terrain debug views repair (`Bug terrain-debug-1`, the `water-dbg` patch): in the context one capability getter, which a class getter cannot leave; in the pipelines module the two debug-module call sites and the debug entry's resolution without the ocean tier, and in the renderer the debug-view decisions of the tile loop, whose files the water batch's pinned specs bundle by name (moving a slice changes what `ocean-refraction-mrt-and-frustum.spec.mjs` stubs and keeps real). Decomposition stays with the queued WAVE DX. |
| 2026-11-16 | `Renderer/WebGPU/WebGPUPostProcessPipeline.ts` 2,222 → 896; `Renderer/WebGPU/WebGPUPostProcessStageCollection.ts` 2,029 → 772 (`wc -l`, after Prettier) | The pipeline's method bodies and their JSDoc, moved verbatim (only `this.` → `host.` and one indent level, except that `execute` and the collection's configure pass now call the frame chain and the user-stage sync where that code stood, one pure declaration reordered), with every field, getter and public method left on the class as a delegate whose one-line doc links the function; the collection's cache, user-stage rebuild and per-frame pushes | `WebGPUPostProcessTonemapMode.ts` new → 58 (the mode enum, its normalisation, the public-option map); `WebGPUPostProcessTonemapStage.ts` 264 (tonemap add and uniform writes, the auto-exposure feed); `WebGPUPostProcessSinglePassStages.ts` 534 (`CompiledStage`, `PostProcessStageDesc`, compile, pass, identity blit, ColorGrading, FXAA, HDR output mode, stage uniforms); `WebGPUPostProcessEffectRegistration.ts` 582 (every add of an effect or stage, the halo and glow frame-state pushes); `WebGPUPostProcessFrameChain.ts` 388 (`executeLinearChain`, `executeDisplayTail`); `WebGPUPostProcessLifecycle.ts` 360 (`initialize`, `resize`, `setCanvasFormat`, `destroy`); `WebGPUPostProcessCache.ts` 188; `WebGPUPostProcessUserStages.ts` 413; `WebGPUPostProcessFrameData.ts` 700. Free functions over host interfaces the class satisfies by passing `this` (the shader compile takes no host); fields and methods a host names dropped TypeScript's `private`; every name importable from the two modules before is importable from them still (re-exports). The touch set of a new effect slot is now the class (field, getter, its `hasActiveStages` term, its `setStageEnabled` arm, the add delegate), Registration (the add), Lifecycle (the recreate-reset and destroy lists), the frame chain (the call), the collection's configure gate and the add delegate's `DELEGATES` row in `webgpu-postprocess-delegate-forwarding.spec.mjs`, with that table's two counts (39 delegates, 98 arguments). Node specs pin the seams the split created: the 39 delegates' forwarding (`webgpu-postprocess-delegate-forwarding.spec.mjs`) and the frame's composition as a device sees it (`webgpu-postprocess-frame-composition.spec.mjs`, the same trace before and after the split) | Ahead of the three lanes that edit these files functionally (the TAA resolve's exposure feed, a sharpen stage after TAA, a new tone-mapping mode), by the seat's ruling S-1113-88: the split is done once, first, with no change of behaviour, so that each lane edits one small file |
| 2026-11-17 | `Renderer/WebGPU/WebGPURenderPipelineCache.ts` 1,295 → 1,553; `Renderer/WebGPU/WebGPUGlobeSurfaceRenderer.ts` 3,312 → 3,368; `Scene/GlobeSurfaceTileProviderRendering.js` 2,766 → 2,807; `Scene/Globe.js` 2,098 → 2,112; `Scene/Scene.js` 6,905 → 6,910; `Renderer/WebGPU/WebGPUSceneRenderer.ts` 5,146 → 5,147 (`wc -l` on main after the terrain debug views repair, before and after this change) | None out of the files over 1,000 lines: touched functionally, not decomposed. What the change adds outside them went to companions that already exist | The view the attach-time warm builds against: `Renderer/WebGPU/WebGPUGlobeSurfaceWarmup.ts` 161 → 242 (`withExpectedSceneTarget`). The scene-side request: `Scene/GlobeSurfacePipelineWarmup.ts` 43 → 120 (`warmUpExpectedGlobePipelineVariants`). The scene target's sample count and colour format: two exported functions of `Renderer/WebGPU/WebGPUSceneFramebuffer.ts` 421 → 453 (`sceneTargetSampleCount`, `sceneTargetColorFormat`), which the scene renderer's inline sample-count expression and the framebuffer's private format picker became | The performance round's first patch (the pipeline cache's fragment-stage rule and the globe's pipeline warm at globe attach). In the cache the rule, its default and its check sit beside the creation they guard (six methods, one exported predicate, two constants and the options type): eighteen spec and support files under `Tools/` name the cache on main, and the specs among them that bundle it with a list of real modules would get a stub in place of a companion module, on which a creation that waits for its leader never settles. In the globe renderer, the scene, the globe and the tile-provider module it is one method or one call each, on the class or beside the twin it mirrors (`prewarmDefaultPipelines`, `warmUpGlobePipelines`). Decomposition of these files stays with the queued WAVE DX. |
| 2026-11-29 | `Core/Resource.js` 2,476 → 2,231 (`wc -l` on main before and after this change) | The module-private helpers, each moved with its documentation unchanged: the url patterns, `xhrBlobSupported`, `defaultClone`, the query parsing and combining, `getUrlOrigin`, `checkAndResetRequest` and the data-uri decoder | `Core/ResourceHelpers.js` new → 369 (named exports and a frozen default export). The fetch transport is new code in a file of its own, `Core/ResourceFetchTransport.js` new → 370 | The handed-over fetch transport landing switched off (`Resource.useFetchTransport`). `Resource.js` is still over the limit: the request implementations (`Resource._Implementations`: XMLHttpRequest, image, JSONP) with their documentation are the next slice. `Core/TaskProcessor.js` 548 → 806 in the same change, under the limit. |
| 2026-11-29 | `Renderer/WebGPU/WebGPUSceneRenderer.ts` 5,147 → 1,745; `Renderer/WebGPU/WebGPURenderPipelineCache.ts` 1,553 → 1,169 (`wc -l` on main before and after this change) | The scene renderer's frame code (command batches, the frustum and opaque passes, the G-buffer and velocity pass, GPU culling, the Hi-Z and GPU sort dispatch, the post and debug passes, command execution, diagnostics): each moved method's body is main's text in a function that takes the renderer as its first parameter, with its documentation, and the class keeps that member as a one-statement wrapper with main's parameter list (two moved bodies differ from main's by an unused local dropped; a member that already delegated on main is main's text). The pipeline cache's types and its descriptor builder, moved unchanged | New, all under `Renderer/WebGPU/`: `WebGPUSceneRendererCommandBatch.ts` 838, `WebGPUSceneRendererDiagnostics.ts` 368, `WebGPUSceneRendererExecuteCommands.ts` 279, `WebGPUSceneRendererFrustumAndOpaquePasses.ts` 834, `WebGPUSceneRendererGBufferAndVelocity.ts` 481, `WebGPUSceneRendererGpuCulling.ts` 452, `WebGPUSceneRendererHiZAndGpuSort.ts` 486, `WebGPUSceneRendererPostAndDebugPasses.ts` 541; `WebGPURenderPipelineTypes.ts` 215, `WebGPURenderPipelineDescriptorBuilder.ts` 216 | The handed-over scene-renderer split, landed as a move regenerated from main's own text (the handed-over form had dropped 409 of main's comment lines and changed behaviour in the moved code; those changes wait for their features' batches). Both hosts are still over the limit. |

<!-- water-landing-oversize:begin -->
### 7.1 Oversize files grown without decomposition: the water landing (2026-10-22), open follow-ups

The water landing created or grew the files below beyond 1,000 lines and decomposed almost none of them. The rule above says a functional change to an oversize file should decompose it, so each is recorded here as an open follow-up and not as a row of the add-only log (nothing moved, bar the two slices named after the table). The plan is the queued WAVE DX (`R-2026-08-29-3`). Whether to decompose before landing or after is maintainer question MQ-8 in the water review; the seat's ruling, pending the maintainer, is that the landing does not decompose them and a follow-up DX batch does, file by file in the table below, and the 1586 message says so. Sizes are `git show a999954e2b:<file>` against the working tree on 2026-10-22, counted as lines; re-measure before quoting them, since the fix pass was still changing these files.

| File | Lines, base → landing | Slice that should move | Note |
|---|---|---|---|
| `Shaders/WebGPU/Globe/GlobeTerrain.wgsl` | 6,503 → 9,618 → 9,642 (main) → 9,787 (the water batch: the world-locked enhanced-ocean field, the datum-aware waterline, the seabed lattice and the FFT lid) (earlier: round 4: the shipped default text restored in `//>>else` arms, W-A1; round 6: the GlobeFS.glsl classic waves and coast band in the opt-in `WATER_PROVIDER_PARITY` arm, the default arm the shipped text; round 7: that arm's level-0 texture tap) | A real split needs a shader include or build-assembly step; the generated-chunk copy was rejected and removed from the landing. | `DEFERRED_WORK.md` `NEW-WATER-GLOBETERRAIN-DECOMPOSITION-NEEDS-INCLUDE-SUPPORT`. |
| `Scene/BathymetryTensorMap.ts` | new → 2,758 → 692 → 733 | Tensor parsing and sampling, the CPU optics models, and the WMTS survey provider and table. | New in this landing. Decomposed in lane `beraid` (2026-11-01): oceanographic optics evaluators moved to `Scene/BathymetryOceanographicOptics.ts` (748 lines), lazy regional survey catalog and `WMTSBathymetryTensorTileProvider` moved to `Scene/BathymetryWmtsTileProvider.ts` (896 lines), and the four unconsumed CPU reference optics models moved to `Tools/visual-regression/lib/water-optics-cpu-ref.mjs` (340 lines), bringing all three engine modules under 950 lines. |
| `Scene/WaterClassificationProvider.ts` | 302 → 2,575 → 2,636 (the provider `epoch` counters and the `undefined` pending-tile contract) | One file per provider (Lake, Composite, River, PMTiles, CloudTiled) plus the shared raster helpers. | The PMTiles and CloudTiled providers have no runtime consumer. |
| `Renderer/WebGPU/WebGPUGlobeSurfaceRenderer.ts` | 3,081 → 3,199 → 3,244 (main) → 3,294 (the water batches, below) | Further ocean, hydro-mask and pipeline-warm helpers; the tier and transition state already moved (below). | Partly decomposed in this landing. Batch 1627 (2026-10-31) changed 64 lines (+37 / -27; 3,234 → 3,244 by `wc -l`) to key the material pipelines by the production define set; the shader-module half went to `WebGPUGlobeSurfaceShaders.ts` (`getMaterialShaderModule`); the water batch (cirdan-a) adds 13 lines (3,244 → 3,257: submerged-skirt retention, the debug-module wipes and the water-mask cache helper); water-ab round 4c adds 11 lines (3,257 → 3,268: the sea-lid mark in `_noteEnhancedOceanPipelineResolved` and the first-pass draw record in `createTileCommands`); water-ab round 4e adds 19 (3,268 → 3,287 by `wc -l`: the record's translucent-globe condition and the two depth-only pre-pass notes); water-ab round 4g adds 5 (3,287 → 3,292 by `wc -l`: the wireframe overlay's ocean tick and draw record in `createWireframeTileCommands`, the first-pass record without its translucent-globe exclusion); decomposition still owed. |
| `Scene/GlobalCoastlineWaterClassificationProvider.ts` | new → 1,302 (round 5: the shore smoothing) | LWM2 parsing, the scanline rasteriser and the tile cache. | New in this landing. |
| `Scene/Globe.js` | 1,788 → 2,097 → 2,134 (main 2,107; the water datum mirror, the EGM2008 auto-load, the FFT frame-state reset and `_renderedSurfaceTiles`) → 2,098 (`getHeight`'s walk moved to `Scene/findGlobeHeightTile.js`, `_getHeightTile` added; §7 row of 2026-11-14) | The water-provider wiring (`globalWaterMask`, `lakeWaterMask`, `riverWaterMask`, the composite and the tensor load) into a companion module. | The new code in this landing uses arrow callbacks. |
| `Scene/GlobeWater.js` | 315 → 1,318 → 1,324 | The enums, `OsmWaterTypeAdapter` and `WaterRegionCollection` into their own default-export files (named exports of a file whose default export is the class; the barrel generator re-exports defaults, so they are probably unreachable from the public API, review finding W-17). | The named exports are documented in JSDoc `{@link}`s that may not resolve. Partly decomposed in lane `dorlas` (2026-11-01): dive-gate and rendered-tile water-mask sampling moved to `Scene/GlobeWaterDiveGate.js` (468 lines). |
| `Renderer/WebGPU/WebGPUGlobeSurfacePipelines.ts` | 1,384 → 1,665 → 1,667 → 1,611 (round 5: the classic bootstrap request and the deferred warms) | The bootstrap-fallback and lazy-tier warm helpers. | Partly decomposed in this landing; ocean-tier fallback probe, `withOceanTier`, `quantizedStrideFor`, and Tier 2 warm scheduling moved to `Renderer/WebGPU/WebGPUGlobeSurfaceOceanTiers.ts` (350 → 506 lines, `oronwe` 2026-11-01). |
| `Renderer/WebGPU/WebGPUOceanRenderer.ts` | 1,113 → 1,270 → 841 → 854 | The pipeline and async-compile helpers. | Decomposed in Batch 1622 (2026-10-30): the compute side moved to `Renderer/WebGPU/WebGPUOceanComputeChain.ts` (586 lines at Batch 1622). Batch 1630 (+16/-3, the compute pass's timestamp route) leaves it at 854 lines (`wc -l` at Batch 1631). |
| `Scene/GlobeSurfaceTile.js` | 1,133 → 1,385 → 1,450 (round 4: the ancestor-mask resample, P3-B1; round 5: the provider-mask tag; the provider-epoch upgrade of a DONE tile, `updateTileWaterMask`, extracted from `processTerrainStateMachine` in the same file) | The water-mask evaluation block (`updateTileWaterMask`, `createWaterMaskTextureIfNeeded`, `resolveWaterMaskForTile`). |  |
| `Scene/SSCCInputHelpers.js` | 1,161 → 1,206 | The dive-depth and clamp-bypass helpers. |  |
| `Renderer/WebGPU/WebGPUGlobeSurfaceCameraUB.ts` | 1,430 → 1,525 → 1,538 → 1,492 | The water, wake and tide packers. | 1,532 lines at Batch 1632; Batch 1636 (2026-10-31, +7/-1, the SCENE3D gate on the ground atmosphere) left it at 1,538 (`wc -l`). Partly decomposed in lane `inglorion` (2026-11-02): water camera controls, once-per-frame geoid/FFT lane resolution, per-tile wave-group tail packing, and submerged skirt retention moved to `Renderer/WebGPU/WebGPUGlobeSurfaceWaterUB.ts` (364 lines), shrinking `WebGPUGlobeSurfaceCameraUB.ts` to 1,492 lines; remaining core camera/cascade split tracked under `DEFERRED_WORK.md` `DX-WEBGPU-GLOBE-UB-PACKER-DECOMPOSITION`. |
| `Renderer/WebGPU/WebGPUGlobeSurfaceTileUB.ts` | 1,052 → 1,134 → 1,141 → 1,146 | The tide and surge packer. | Batch 1621 (2026-10-30) added 7 lines for the `hasRawWaterMask` lane; decomposition still owed, queued with the water packer split (Antigravity w4a F9). Batch 1636 (2026-10-31, +6/-1, the SCENE3D gate) leaves it at 1,146 (`wc -l`); `DX-WEBGPU-GLOBE-UB-PACKER-DECOMPOSITION`. |
| `Renderer/WebGPU/WebGPUGlobeSurfaceTextures.ts` | 1,103 → 1,141 → 954 | The water-mask texture path. | Decomposed in lane `oronwe` (2026-11-01): water-mask texture resolution and retirement moved to `Renderer/WebGPU/WebGPUGlobeSurfaceWaterMasks.ts` (266 lines), bringing both modules under 1,000 lines. |
| `Renderer/WebGPU/Stubs/WebGLStubTexture.ts` | 1,516 → 1,652 (cirdan-a: deferred native allocation for opt-in raw-byte `texImage2D` uploads) | The deferred-upload state and the `texImage2D` deferral branch, or the texture-upload stubs as a whole, into a companion module. | Grown without decomposition by the water batch; decomposition owed. |
| `Scene/GlobeSurfaceTileProvider.js` | 1,725 → 1,757 → 1,779 (main 1,760; the DONE-tile epoch upgrade in `showTileThisFrame` and the `oceanVerticalDatum` reset) | Not water-owned; grew by the thirteen water mirrors and the reset they share with `Globe.beginFrame` (round 7). | Recorded for completeness. |
| `Scene/TerrainFillMesh.js` | 2,239 → 2,243 | Not water-owned; grew by a few lines. | Recorded for completeness. |
| `Renderer/WebGPU/WebGPUShaderDefines.ts` | 1,320 → 1,340 | Do not decompose: a registry of add-only enums, which the file-size rule exempts (pure data and enum definitions). | Grew by the `UNDERWATER_OPTICS` entry. |

Slices that did move inside this landing: the ocean tier and transition state of the globe surface renderer and its pipelines went to `Renderer/WebGPU/WebGPUGlobeSurfaceOceanTiers.ts` (fix item `HO-06`), and the bathymetry-tensor texture upload went from `Scene/BathymetryTensorMap.ts` to `Renderer/WebGPU/WebGPUBathymetryTensorTexture.ts` (fix item `DE-06`), so that the behaviour is testable on the real class and a Scene file no longer reaches into the WebGPU renderer.

**ES6 and RxJS rules on touched files, not applied.** `Scene/OceanSurfacePrimitive.js` (+215 lines at the measurement) and `Scene/GlobeWaterOcean.js` (+245) still use `Object.defineProperties` although each changed by well over 10 lines; `Scene/WaterClassificationProvider.ts` uses `async` methods (`prefetchTile`, `prefetchCell`) where the project prefers RxJS. Convert them the next time they are functionally touched; none blocks the landing. *[2026-10-30:]* Batch 1622 (`ifftKernel`) touched `Scene/GlobeWaterOcean.js` (+27, 726 lines at Batch 1622) and `Scene/OceanSurfacePrimitive.js` (+29, 767 lines) again without the class conversion; deferred once more by seat decision B45 (two class conversions of about 700 lines are out of place in a salvage cut); convert at the next functional touch.
<!-- water-landing-oversize:end -->

### 7.2 Oversize files of the water probe kit (2026-11-14), open follow-ups

The water probe kit (`Tools/visual-regression/`, rounds 2 to 3c) grew the five files below past about 1,000 lines without
decomposing them. Each is recorded here as an open follow-up, as in 7.1, and not as a row of the add-only log; the two
decompositions it did make are rows of the log above (the verdicts file and the stage). By the seat's size ruling for the
kit, the first three keep rows with their counts, and their decomposition is the first item of the kit lane that builds
the B3 Edge cells, which splits the cell table before it adds a row. Counts are lines (newlines, as `wc -l`): the base is the kit patch's base (tree `2b94264a`, the frozen index of the
lane clone, read with `git show :<path> | wc -l`); rounds 2 and 3 are the base plus the added and less the removed lines of
the path's hunks in the cut patches; round 3c is `wc -l <path>` on the lane clone's tree after round 3c. Rounds 3b and 3c
changed none of the five. Round 3d added one comment line to `probe-landing-cells.mjs` (1,204) and, to the cell table,
E-FFT-ifft's PF-4 registration (a field of an existing row, with its import and doc lines: 1,042); neither is a new row.

| File | Lines, base → round 2 → round 3 (→ round 3c) | Slice that should move | Note |
|---|---|---|---|
| `Tools/visual-regression/probe-landing-cells.mjs` | 1,090 → 1,149 → 1,203 (1,203) | Candidates: the page runner `runLandingPage` (about 350 lines) into a companion piece, or the report merge and comparison inputs (`readMergeReports`, `pagesWithMergedRuns`, `readComparisonInputs`). | The header alone is about 375 lines of per-cell description. Decomposed first by the kit lane that builds the B3 Edge cells. |
| `Tools/visual-regression/lib/probe-runtime.mjs` | 1,140 → 1,140 → 1,167 (1,167) | Candidates: the capture-liveness and device-loss reads (`pageReadCaptureLiveness`, `decideCaptureLiveness`, `throwIfDeviceLost`), or the capture and its banking (`captureElement`, `bankPngCapture`). | The shared runtime of every probe; round 3 added the adapter receipt. Decomposed first by the kit lane that builds the B3 Edge cells. |
| `Tools/visual-regression/lib/landing-cell-table.mjs` | 999 → 1,012 → 1,034 (1,034) | The planner (`planLandingCells`, `pipelineWaitPlan`, `waitedForCell`, `cellsOfReport` and their helpers, from `splitList` on) into a planner piece, leaving the table as data; or the cloud cells' rows into a cell-table piece as `lib/landing-water-proof-cells.mjs` holds the water cells. | Mostly a table (`LANDING_CELLS`). Must be split before the next row (the seat's size ruling for the kit). |
| `Tools/visual-regression/lib/globe-dive-gate-steps.mjs` | 538 → 954 → 1,103 (1,103) | The verdicts (`diveGateVerdict`, `gateVerdictOf`, `resolveGlobeHeightWindow`, `diveGatePathVerdict`) into a verdict piece beside the steps. | Grew with the lateral steps and the zoom-inertia wait. |
| `Tools/visual-regression/lib/metrics/water-proof-metrics.mjs` | new → 834 → 1,080 (1,080) | The line census (`lineCensus`, `LINE_CENSUS_CALIBRATION`) into its own metric file. | New in the water kit. |

## Cloud march recipe composition

The cloud renderer delegates its shader-word composition (morphology, baked noise, preview lighting, geographic wind, and the exact primary-reuse and selected recipes in both define words) to `cloudMarchDefines` and `cloudMarchDefinesExt` in `WebGPUCloudMarchRecipe.ts` (226 lines); `WebGPUCloudMarchFeatures.ts` keeps the feature fields and their define bits (115 lines at `b2e774dd7b`, 149 now). The renderer retains resource preparation, pipeline publication and draw ownership.

**`Renderer/WebGPU/WebGPUProceduralCloudRenderer.ts` is not decomposed in this batch.** It has 6,985 lines at `b2e774dd7b` and 6,999 with the selected-family emission change and the warm emitting request, a functional touch of a file over 1,000 lines. The seat ruled the decomposition out of this batch: the cloud integration batch that follows re-cuts the same functions (`requestCloudMarchPipeline`, `selectCloudMarchPipeline` and the frame preparation around them), so extracting about 200 lines now would be redone there. That batch owns the decomposition and records it here. The cloud integration batch does not decompose it either: the seat ruled it out because the follow-on cloud batch has more than forty hunks in the same file. It leaves the renderer at 7,179 lines (6,999 at the landing base), still over the 1,000-line threshold; the debt is `DEFERRED_WORK.md` `NEW-CLOUD-RENDERER-DECOMPOSITION-REMAINDER`. The one-line call substitutions in `Shaders/WebGPU/Environment/ProceduralClouds.wgsl` (3,193 to 3,188 lines) and `Shaders/WebGPU/Compute/VolumetricFog.wgsl` are not functional touches that start a decomposition.
