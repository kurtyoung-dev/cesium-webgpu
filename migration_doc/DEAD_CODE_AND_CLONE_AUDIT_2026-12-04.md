# Dead-Code & Clone Audit — 2026-12-04 (`knip` / `jscpd` Baseline + Wave 11 Triage)

> **Date:** 2026-12-04 · **Base `HEAD`:** `4537fc9bab` (measured in worker clone `F:/Dev/GH/cesium-lane-voronwe-20261201` with Waves 6–10 + `knip.json` / `package.json` audit scripts).
>
> **Status & Authority:** Read-only evidence and triage record for Fable / Opus post-Waves-6–10 Wave 11 planning. Authorizes no deletions or behavioral changes on its own; queue rows and maintainer rulings remain binding.

This document records (1) the `knip` and `jscpd` static-audit setup added to the root manifest, (2) a verified root-cause classification of all **25 unreachable production files (`6,737` lines)** flagged by `knip`, distinguishing genuinely superseded WebGL-era scaffolds from built-but-unwired GPU capabilities and Batch 1693 experimental cloud helpers, and (3) the top TS/JS and WGSL clone consolidation targets surfaced by `jscpd`.

---

## 1. Added Static Audit Tooling (`knip` & `jscpd`)

Two opt-in static analyzers were added as root `devDependencies` alongside `knip.json` and root `package.json` audit scripts:

- **`knip` (`^6.51.1`)** configured in `knip.json` with `"vite": false` and `"vitest": false`, explicit workspace entries for `packages/engine` (`index.js`, `index-wgsl.js`, `Source/Workers/*.js`, `Source/WorkersES6/*.js`), `packages/widgets` (`index.js`), and `packages/sandcastle` (`src/main.tsx`, `src/bucket.ts`, `src/Standalone/main-standalone.tsx`, `src/util/bucket-client.ts`).
  - **Setup gotcha:** Leaving Knip's Vite plugin enabled crashes because `packages/sandcastle/vite.config.dev.ts:32` throws when `packages/engine/index.d.ts` has not yet been built. Disabling `"vite"` and listing Sandcastle's standalone/bucket entry modules eliminates all Sandcastle entry false positives while keeping real dead-file detection active.
  - **Engine scope:** `packages/engine` project scanning is scoped to `Source/Renderer/WebGPU/**/*.{js,ts}` so fork code is audited cleanly without upstream barrel noise.
- **`jscpd` (`^5.4.3`)** configured as non-gating report scripts writing JSON + console output under gitignored `Build/audit/`:
  - `npm run audit:dead-code` (`knip --include files,exports,types,duplicates`)
  - `npm run audit:dead-code:files` (`knip --include files` — exits `1` when unreachable files exist; reported the exact `25` files with `0` Sandcastle false positives)
  - `npm run audit:dupes` (`jscpd --min-lines 15 --min-tokens 80 --reporters console,json --output Build/audit/jscpd-webgpu packages/engine/Source/Renderer/WebGPU` — exit `0`: **`156` clones, `4,391` duplicated lines / `1.54%` across `502` files**)
  - `npm run audit:dupes-wgsl` (`jscpd --min-lines 15 --min-tokens 80 --formats-exts rust:wgsl --reporters console,json --output Build/audit/jscpd-wgsl packages/engine/Source/Shaders/WebGPU` — exit `0`: **`467` clones, `16,476` duplicated lines / `20.32%` across `352` `.wgsl` files**)

---

## 2. Summary by Disposition (`25` Unreachable Files, `6,737` Lines)

Cross-verified with `git grep` and `git log` across `Source/`, `Specs/`, and `Tools/`. File-level precision across `packages/engine/Source/Renderer/WebGPU/` and `packages/sandcastle/src/` was **25 / 25 (0 false positives)** once Sandcastle HTML entry points were declared.

| Bucket       | Disposition                                    |        Files |        Lines | Root Cause                                                                                           |
| ------------ | ---------------------------------------------- | -----------: | -----------: | ---------------------------------------------------------------------------------------------------- |
| **Bucket A** | **Do not delete** — evaluate wiring (Wave 11C) |            8 |        1,360 | Built & spec-tested GPU features / optimizations never wired into active renderers                   |
| **Bucket B** | **Safe to delete / retire (Wave 11A)**         | 10 (+1 shim) | 4,539 (+122) | Early WebGL mirrors or legacy v1 managers superseded by later WebGPU architecture                    |
| **Bucket C** | **Keep / coordinate first**                    |            7 |          838 | Intentionally retained compatibility test seam + Batch 1693 experimental cloud spatial proxy helpers |

---

## 3. Bucket A — Built & Useful Capabilities Never Wired Into Production (`8` files, `1,360` lines)

These modules implement real GPU optimizations or WebGPU capability paths and should **not** be removed in a blind dead-code sweep. Note the distinction between long-standing tracked orphans (`4537fc9bab`) and newer helpers introduced in the Waves 6–10 worker clone.

| File                                                                            | Lines | Provenance              | Purpose & Wiring Gap                                                                                                                                                                                             | Verified Spec Coverage                       |
| ------------------------------------------------------------------------------- | ----: | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| `packages/engine/Source/Renderer/WebGPU/WebGPUVideoTextureManager.ts`           |   314 | Tracked at `4537fc9bab` | Zero-copy `device.importExternalTexture()` (`GPUExternalTexture`) path for HTML video textures; header explicitly notes `STATUS: ORPHANED (2026-05-02 audit C.6)` while active video materials still copy frames | None                                         |
| `packages/engine/Source/Renderer/WebGPU/WebGPUF16Utils.ts`                      |   259 | Tracked at `4537fc9bab` | `shader-f16` half-precision packing helpers (50% normal/UV memory bandwidth savings)                                                                                                                             | `WebGPUF16UtilsSpec.js`                      |
| `packages/engine/Source/Renderer/WebGPU/WebGPUSubgroupUtils.ts`                 |   247 | Tracked at `4537fc9bab` | WebGPU `subgroups` SIMD workgroup reduction and prefix-sum WGSL generators                                                                                                                                       | `WebGPUSubgroupUtilsSpec.js`                 |
| `packages/engine/Source/Renderer/WebGPU/WebGPUCompressedVertexDecodeCompute.ts` |   136 | New in clone            | GPU compute dispatcher for `CompressedVertexDecode.wgsl` (oct-encoded normals & 12-bit UVs)                                                                                                                      | `WebGPUHorizon2BLaneSpec.mjs`                |
| `packages/engine/Source/Renderer/WebGPU/WebGPUCloudWeatherBoundsCompute.ts`     |   127 | New in clone            | GPU compute dispatcher for `CloudWeatherBoundsPyramid.wgsl` matching CPU `WebGPUCloudWeatherBounds.ts`                                                                                                           | `WebGPUHorizon2BLaneSpec.mjs`                |
| `packages/engine/Source/Renderer/WebGPU/WebGPUImmediateConstants.ts`            |   117 | New in clone            | Runtime `var<immediate>` (`<= 64` B) capability probe and WGSL specialization helper                                                                                                                             | `WebGPUWave15PerfAndVisualSpec.mjs`          |
| `packages/engine/Source/Renderer/WebGPU/WebGPUMotionVectorHelpers.ts`           |    97 | New in clone            | Screen-space 2D motion-vector reprojection and TAA reactive-mask helpers for terrain, ocean, foliage                                                                                                             | `WebGPUWave3HdrSubsystemsAndPresetsSpec.mjs` |
| `packages/engine/Source/Renderer/WebGPU/WebGPUTextureSwizzle.ts`                |    63 | New in clone            | Hardware `texture-component-swizzle` helper (`buildLuminanceSwizzleView`, `buildRedMaskSwizzleView`)                                                                                                             | `WebGPUWave14TechAndGpuDrivenSpec.mjs`       |

---

## 4. Bucket B — Superseded by Later Architecture (`9` WebGPU + `1` Sandcastle = `4,539` lines, plus `1` stale shim)

These files originated as early 1:1 WebGL ports or v1 abstractions (`Batch 191` / `Batch 243` / `Batch 819` era) and were overcome as WebGPU subsystems converged on canonical `.wgsl` modules, direct `GPUDevice` caches, and subsystem-owned uniform/buffer arenas. Notably, `knip` also exposed multi-file dead islands (`WebGPUAutoUniforms.js` + `WGSLShaderBuilder.js`, and `WebGPUCubeMap.ts` + `WebGPUCubeMapFace.ts`) that single-hop zero-incoming-import checks miss.

### Unreachable Files Safe to Retire in Wave 11A

| File                                                                  | Lines | Superseded By                                                                                                                                                      | Remaining Non-Production References                                                                                                                                                                                |
| --------------------------------------------------------------------- | ----: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `packages/engine/Source/Renderer/WebGPU/WebGPUAutoUniforms.js`        |   969 | Subsystem-specific uniform packers & canonical `.wgsl` UBO structs (2-file island with `WGSLShaderBuilder.js`)                                                     | None in `Source/` or `Specs/`                                                                                                                                                                                      |
| `packages/engine/Source/Renderer/WebGPU/WGSLShaderBuilder.js`         |   699 | Canonical `.wgsl` modules + `WebGPUShaderPreprocessor` (explicitly marked `@deprecated`)                                                                           | `WebGPURound7HdrAndCloudSpec.mjs`                                                                                                                                                                                  |
| `packages/engine/Source/Renderer/WebGPU/WebGPUVertexArrayFacade.ts`   |   705 | Per-collection GPU instance buffers in `WebGPUBillboardRenderer.js`, `WebGPULabelRenderer.js`, `WebGPUPolylineRenderer.js`                                         | `WebGPUVertexArrayFacadeSpec.js`                                                                                                                                                                                   |
| `packages/engine/Source/Renderer/WebGPU/WebGPUCubeMap.ts`             |   477 | `WebGPUTexture` (`depthOrArrayLayers: 6`), `WebGPUDynamicEnvironmentMapManager.ts`, `WebGPUCubeMapPanoramaRenderer.js` (2-file island with `WebGPUCubeMapFace.ts`) | `WebGPUCubeMapMipLifecycleSpec.js`, `WebGPUHorizon02bLeaksAndSafetySpec.mjs`, `WebGPUTextureLifetimeSpec.mjs`, `WebGPUWave2BundleWgslAndStartupSpec.mjs`, `WebGPUWave7ACoreParitySpec.mjs`                         |
| `packages/engine/Source/Renderer/WebGPU/WebGPUCubeMapFace.ts`         |   184 | `WebGPUTexture` array-layer views                                                                                                                                  | Only referenced by `WebGPUCubeMap.ts`                                                                                                                                                                              |
| `packages/engine/Source/Renderer/WebGPU/WebGPUShaderCache.ts`         |   468 | `WebGPUShaderModuleCache` + `WebGPUShaderPreprocessor` (explicitly marked `@deprecated`)                                                                           | `Tools/c16/comment-marker-cleanlist.txt:234`, `Tools/visual-regression/eye-cartographic-uniforms.spec.mjs:1218-1219`, `WebGPUHorizon2CLaneSpec.mjs`, `WebGPURound7HdrAndCloudSpec.mjs`, `WebGPUShaderCacheSpec.js` |
| `packages/engine/Source/Renderer/WebGPU/WebGPUUniformGroupManager.ts` |   440 | `WebGPUDynamicUniformBuffer`, `WebGPUGlobeSurfaceCameraUB`, `WebGPUModelCameraArena`                                                                               | `WebGPUUniformGroupManagerSpec.js`                                                                                                                                                                                 |
| `packages/engine/Source/Renderer/WebGPU/WebGPUSampler.ts`             |   296 | Direct cached `GPUSampler` creation in `WebGPUContext.ts` / `WebGPUModelPipelineCache.ts`                                                                          | `WebGPUSamplerSpec.js`                                                                                                                                                                                             |
| `packages/engine/Source/Renderer/WebGPU/WebGPUPassState.ts`           |   295 | `WebGPUSceneRenderer` & per-pass render pass descriptors                                                                                                           | `WebGPUPassStateSpec.js`                                                                                                                                                                                           |
| `packages/sandcastle/src/util/ProcessStatus.ts`                       |     6 | Unused UI status type                                                                                                                                              | None anywhere                                                                                                                                                                                                      |

### Stale Shim (Unused Exports) Flagged by `knip`

- `packages/engine/Source/Renderer/WebGPU/WebGPUDeviceDepthRegistry.js` (`122` lines): `knip` flagged `9` exports (including `getSceneDepthFormat` and `registerDeviceDepthConfig`) as unused. Verification confirmed those exports are now served from `packages/engine/Source/Renderer/WebGPU/WebGPUDeviceInvalidationBus.ts` (line `351`), leaving only `resolveSceneDepthStencil` still imported by `packages/engine/Source/Renderer/WebGPU/WebGPUPointCloudEDLState.js` (line `1`). Migrating that single import allows retiring `WebGPUDeviceDepthRegistry.js` and its `.d.ts` companion cleanly.

---

## 5. Bucket C — Retained Test Seam & Experimental Cloud Spatial Proxy Helpers (`7` files, `838` lines)

Do not delete these files in dead-code sweeps without coordinating with their owning subsystems:

- `packages/engine/Source/Renderer/WebGPU/WebGPUContextLimitsInit.ts` (`29` lines): Explicitly documented as a pure device-limit conversion seam retained for device-loss tests (`WebGPUContextLimitsInitSpec.js`) and compatibility imports without mutating global `ContextLimits`.
- **6 Batch 1693 (`d808b0c1f1`, 2026-11-16) Cloud Spatial Proxy / Weather Helpers (`809` lines total):**
  - 4-file subgraph: `WebGPUCloudSpatialHeightSupport.ts` (`295` lines) -> `WebGPUCloudSpatialProxyRegion.ts` (`83` lines) -> `WebGPUCloudSpatialProxyDemand.ts` (`226` lines) -> `WebGPUCloudDensityCacheRay.ts` (`98` lines)
  - `WebGPUCloudSpatialProxyTemporal.ts` (`101` lines)
  - `WebGPUCloudMaterialRecipe.ts` (`6` lines)
  - Actively exercised by `Tools/visual-regression/cloud-spatial-helpers.spec.mjs`, `Tools/visual-regression/cloud-march-kernels.spec.mjs`, and `Tools/visual-regression/cloud-formed-current/root-tests/off-cost.spec.mjs` as part of the experimental regional cloud spatial proxy track.

---

## 6. `jscpd` Clone Consolidation Targets (TS/JS & WGSL)

Unlike naive boilerplate scanners, top `jscpd` hits (`--min-lines 15 --min-tokens 80`) in the WebGPU renderer correspond directly to copy-pasted production logic:

### TypeScript / JavaScript (`156` exact clones, `4,391` duplicated lines / `1.54%` across `502` WebGPU files)

1. **`WebGPUBillboardRenderer.js` <-> `WebGPULabelRenderer.js` (`281` lines across 4 clone blocks):**
   - `89` lines: verbatim `packUniforms()` (`WebGPUBillboardRenderer.js:598-686` <-> `WebGPULabelRenderer.js:447-513`), verified line-by-line on disk.
   - `78` lines (`731-808` <-> `539-603`), `68` lines (`833-900` <-> `334-394`), and `46` lines (`407-452` <-> `662-699`) per `Build/audit/jscpd-webgpu/jscpd-report.json`.
2. **`WebGPUGlobeSurfacePipelines.ts` <-> `WebGPUGlobeSurfaceWireframe.ts` (`88` lines):**
   - Quantized/uncompressed vertex-buffer layout builder (`WebGPUGlobeSurfacePipelines.ts:93-180` <-> `WebGPUGlobeSurfaceWireframe.ts:146-235`), verified on disk with an explicit comment warning that both copies must stay in sync.
3. **`tryResolveRenderPipeline()` across Compute / FlowField / Weather / Cloud (`~165` duplicated lines):**
   - `WebGPUComputeInstanceRenderer.ts:381-443` <-> `WebGPUFlowFieldRenderer.ts:254-306` (`63` lines, verified on disk), plus matching overlaps in `WebGPUWeatherRendererPipelineHelpers.ts:209-261` (`54` lines) and `WebGPUCloudRenderer.ts:806-853` (`48` lines).
4. **`WebGPUTwoPhaseOcclusionDispatcher.ts` same-file clone (`61` lines):**
   - `encodePhase2Disocclusion` (`lines 383-443`) <-> `encodePhase2SlotDisocclusion` (`lines 647-705`), verified on disk — identical Hi-Z pyramid build + GPU occlusion dispatch preamble.
5. **Vector 3D Tile & Ground Primitive Pairs (`268` lines combined per `jscpd-report.json`):**
   - `WebGPUVector3DTileClampedPolylinesRenderer.js` <-> `WebGPUVector3DTilePrimitiveRenderer.js` / `WebGPUVector3DTilePolylinesRenderer.js` (`69` + `57` + `45` lines).
   - `WebGPUGroundPolylineRenderer.js` <-> `WebGPUGroundPrimitiveRenderer.js` (`50` + `47` lines).

### WGSL Shaders (`467` exact clones, `16,476` duplicated lines / `20.32%` across `352` `.wgsl` files)

- Dominated by `114`–`190` line identical vertex, lighting, and picking blocks repeated across ~30 `Primitive/PrimitiveMat*Lit.wgsl` and `*Flat.wgsl` shaders plus `PrimitivePick*.wgsl` (`~100` lines), complementing `cesium_audit_dupes` (which flagged duplicated `fn` names such as `translateRelativeToEye` in `67` shaders and `csm_updatePositionDepth` in `63`).

---

## 7. Recommended Wave 11 Execution Order (Post-Waves-6–10 Landing)

1. **Wave 11A — Safe Dead-Code & Shim Retirement:**
   - Migrate `WebGPUPointCloudEDLState.js:1` off `WebGPUDeviceDepthRegistry.js` onto `WebGPUDeviceInvalidationBus.ts` and remove `WebGPUDeviceDepthRegistry.{js,d.ts}`.
   - Remove the 9 superseded Bucket B WebGPU files + `packages/sandcastle/src/util/ProcessStatus.ts`, updating or retiring their unit-only specs, `Tools/c16/comment-marker-cleanlist.txt:234`, and `Tools/visual-regression/eye-cartographic-uniforms.spec.mjs`.
2. **Wave 11B — Clone Consolidation:**
   - Extract shared helpers for the top 5 TS/JS clone clusters (~760+ duplicated lines and drift-prone sync blocks).
   - Extract shared `//>>include` WGSL chunks for `Primitive/PrimitiveMat*Lit.wgsl`, `*Flat.wgsl`, and `PrimitivePick*.wgsl`.
3. **Wave 11C — High-ROI Unwired Capability Triage:**
   - Evaluate wiring Bucket A capabilities into production (`WebGPUVideoTextureManager`, `WebGPUTextureSwizzle`, `WebGPUCloudWeatherBoundsCompute`, `WebGPUCompressedVertexDecodeCompute`, and `WebGPUMotionVectorHelpers` for TAA).

### Baseline Verification Commands

```bash
npm run audit:dead-code:files
npm run audit:dupes
npm run audit:dupes-wgsl
```
