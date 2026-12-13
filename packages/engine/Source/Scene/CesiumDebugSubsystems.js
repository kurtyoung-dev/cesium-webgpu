/**
 * Subsystem diagnostic, profiling, containment, cache, pick, and whole-Earth
 * water telemetry commands mixed into `window.CesiumDebug` by
 * {@link installCesiumDebug}.
 *
 * Feature-detects renderer, globe, ocean, and pick state at call time without
 * importing renderer modules into `Scene/`.
 *
 * @param {Scene} scene The active Cesium scene instance.
 * @returns {object} Subsystem debug command methods for `CesiumDebug`.
 * @private
 */
export function createCesiumDebugSubsystemCommands(scene) {
  return {
    /**
     * Toggle and dump CPU-side per-pass recording-cost profile.
     * Pass `true` to enable, `false` to disable, or no argument to dump
     * the current rolling-window stats. Useful for deciding which passes
     * are worth GPURenderBundle expansion (>5 ms = strong candidate;
     * <1 ms = not worth it).
     *
     * Usage:
     *   CesiumDebug.cpuPassCost(true)   // enable + reset
     *   // ... let scene run for several seconds ...
     *   CesiumDebug.cpuPassCost()       // dump rolling-window stats
     *   CesiumDebug.cpuPassCost(false)  // disable
     */
    cpuPassCost(enabled) {
      const renderer = scene._alternateSceneRenderer;
      if (!renderer || typeof renderer.getCpuPassProfile !== "function") {
        console.warn(
          "[CesiumDebug] CPU pass profiler unavailable (WebGPU only)",
        );
        return;
      }
      if (enabled === true || enabled === false) {
        renderer.setCpuPassProfiling(enabled);
        console.log(
          `[CesiumDebug] CPU pass profiling ${enabled ? "ON" : "OFF"}`,
        );
        return;
      }
      const profile = renderer.getCpuPassProfile();
      if (!profile.enabled) {
        console.warn(
          "[CesiumDebug] CPU pass profiling is OFF — call cpuPassCost(true) first",
        );
        return profile;
      }
      const rows = Object.values(profile.passes).map((p) => ({
        pass: p.name,
        avgMs: p.avgMs.toFixed(3),
        lastMs: p.lastMs.toFixed(3),
        minMs: p.minMs.toFixed(3),
        maxMs: p.maxMs.toFixed(3),
        samples: p.samples,
      }));
      rows.sort((a, b) => Number(b.avgMs) - Number(a.avgMs));
      console.log(
        `[CesiumDebug] CPU pass cost (frames=${profile.frameCount}):`,
      );
      console.table(rows);
      const frame = profile.lastFrame;
      if (frame) {
        console.table([
          {
            frame: frame.sceneFrameNumber,
            sequence: frame.sequence,
            totalMs: frame.totalMs.toFixed(3),
            profiledPassMs: frame.profiledPassMs.toFixed(3),
            unaccountedMs: frame.unaccountedMs.toFixed(3),
            overlapMs: frame.overlapMs.toFixed(3),
            coveragePercent: (frame.coverageRatio * 100).toFixed(1),
            valid: frame.valid,
          },
        ]);
      }
      return profile;
    },

    /**
     * Dump GPU-side per-pass timing from `WebGPUTimestampProfiler`. Requires
     * the `timestamp-query` device feature to be enabled (gated by
     * `WebGPUFeatureFlags`).
     *
     * Unlike CPU pass cost, GPU timings show the actual shader-execution
     * cost on the device — useful for deciding which passes are GPU-bound
     * (lower values for compute or simpler shaders, higher for fillrate-
     * bound passes like Bloom or AO).
     *
     * Usage:
     *   CesiumDebug.gpuPassCost(true)   // enable + reset
     *   CesiumDebug.gpuPassCost()       // dump rolling-window stats
     *   CesiumDebug.gpuPassCost(false)  // disable
     */
    gpuPassCost(enabled) {
      const ctx = scene._context;
      if (!ctx?.isWebGPU) {
        console.warn("[CesiumDebug] GPU pass profiler is WebGPU-only");
        return;
      }
      const manager = ctx.performanceManager;
      if (typeof enabled === "boolean") {
        manager.config.timestampProfiling = enabled;
        if (!enabled) {
          console.log("[CesiumDebug] GPU pass profiling disabled");
          return;
        }
      }
      if (!manager.config.timestampProfiling) {
        console.warn(
          "[CesiumDebug] GPU pass profiling is OFF — call gpuPassCost(true) first",
        );
        return;
      }
      const profiler = ctx.timestampProfiler;
      if (!profiler) {
        manager.config.timestampProfiling = false;
        console.warn(
          "[CesiumDebug] timestamp-query feature not available on this adapter",
        );
        return;
      }
      if (enabled === true) {
        profiler.reset();
        scene.requestRender();
        console.log("[CesiumDebug] GPU pass profiling enabled and reset");
      }
      const results = profiler.getResults();
      if (!results.enabled) {
        console.warn(
          "[CesiumDebug] GPU pass profiler is not active despite being requested",
        );
        return results;
      }
      const rows = Object.entries(results.passes).map(([name, p]) => ({
        pass: name,
        avgMs: p.avgMs.toFixed(3),
        lastMs: p.lastMs.toFixed(3),
        minMs: p.minMs.toFixed(3),
        maxMs: p.maxMs.toFixed(3),
      }));
      rows.sort((a, b) => Number(b.avgMs) - Number(a.avgMs));
      if (rows.length === 0) {
        console.warn(
          "[CesiumDebug] GPU pass profiling is active but has no resolved pass samples yet",
        );
      }
      console.log(
        `[CesiumDebug] GPU pass cost (frame=${results.frameMs.toFixed(3)}ms ` +
          `avg=${results.frameAvgMs.toFixed(3)}ms frames=${results.frameCount}):`,
      );
      console.table(rows);
      // Per-pass timings are trustworthy only when every attempted sample
      // has a recorded outcome and overlapping intervals are not
      // double-counted. Report both invariants beside the table so
      // under-reporting is visible where the timings are read.
      if (!results.sampleLedgerBalanced) {
        console.error(
          `[CesiumDebug] GPU sample ledger does NOT close: ${results.unaccountedSampleCount} of ` +
            `${results.attemptedFrameCount} attempts have no recorded outcome — these timings under-report`,
        );
      }
      console.log(
        `[CesiumDebug] GPU sample accounting: covered=${results.coveredMs.toFixed(3)}ms ` +
          `unprofiled=${results.unprofiledMs.toFixed(3)}ms overlap=${results.overlapMs.toFixed(3)}ms ` +
          `coverage=${results.coverageRatio === null ? "n/a" : `${(results.coverageRatio * 100).toFixed(1)}%`} ` +
          `| sampled=${results.frameCount} skipped=${results.readbackSkipCount} ` +
          `empty=${results.emptyFrameCount} failed=${results.failedReadbackCount} ` +
          `lost=${results.lostSampleCount} pending=${results.pendingReadbackCount}`,
      );
      return results;
    },

    /**
     * Report the canonical per-frame attachment-demand record and the
     * measured scene-framebuffer topology. This command is WebGPU-only.
     * `forceSceneMRT` defaults to `true`, preserving full MRT. Passing
     * `true` retains that topology; passing `false` is refused and leaves
     * the context unchanged because the renderer pipeline caches do not all
     * distinguish framebuffer topologies.
     *
     * Usage:
     *   CesiumDebug.attachmentDemand()        // report current state
     *   CesiumDebug.attachmentDemand(false)   // refused; no state change
     *   CesiumDebug.attachmentDemand(true)    // force full MRT
     */
    attachmentDemand(force) {
      const ctx = scene._context;
      if (!ctx?.isWebGPU) {
        console.warn("[CesiumDebug] attachmentDemand is WebGPU-only");
        return;
      }
      // A live MRT-to-single-target flip can reuse a pipeline cached for the
      // old attachment layout, invalidating the pass and corrupting the
      // scene framebuffer. Refuse the flip until every topology-dependent
      // cache key includes the target layout. The warning is a runtime
      // safety signal rather than debug-only instrumentation, and the
      // context state must remain unchanged.
      if (force === false) {
        console.warn(
          "[CesiumDebug] attachmentDemand(false) is BLOCKED until renderer " +
            "topology-keyed cache keys cover every MRT consumer. Refusing the " +
            "demand-driven MRT topology flip; context.forceSceneMRT unchanged.",
        );
        return;
      }
      if (force === true) {
        ctx.forceSceneMRT = true;
        scene.requestRender();
        console.log(
          "[CesiumDebug] context.forceSceneMRT set to true (takes effect next frame)",
        );
      }
      if (typeof ctx.getAttachmentDemandStats !== "function") {
        console.warn("[CesiumDebug] attachment-demand registry not available");
        return;
      }
      const stats = ctx.getAttachmentDemandStats();
      if (!stats) {
        console.warn(
          "[CesiumDebug] no attachment-demand record yet — render one frame first",
        );
        return;
      }
      console.log(
        `[CesiumDebug] attachment demand: topology=${stats.record.topology} ` +
          `gbufferDemanded=${stats.record.gbufferDemanded} ` +
          `forceSceneMRT=${stats.forceSceneMRT} ` +
          `recordMatchesActual=${stats.recordMatchesActual}`,
      );
      console.table(stats.record.gbufferReaders);
      console.table(stats.actual);
      return stats;
    },

    /**
     * Dump post-process pipeline state.
     */
    postProcess() {
      const renderer = scene._alternateSceneRenderer;
      if (!renderer?._postProcess) {
        console.warn("[CesiumDebug] No post-process pipeline");
        return;
      }
      const pp = renderer._postProcess;
      const frameGraph =
        typeof pp.getFrameGraphStats === "function"
          ? pp.getFrameGraphStats()
          : undefined;
      const state = {
        hasActiveStages: pp.hasActiveStages,
        tonemapEnabled: pp._tonemapStage?.enabled,
        fxaaEnabled: pp._fxaaStage?.enabled,
        taaEnabled: pp._taaEffect?.enabled,
        colorGradingEnabled: pp._colorGradingStage?.enabled,
        bloomEnabled: pp._bloomEffect?.enabled,
        aoEnabled: pp._aoEffect?.enabled,
        dofEnabled: pp._dofEffect?.enabled,
        pingTexture: !!pp._pingTexture,
        pongTexture: !!pp._pongTexture,
        width: pp._width,
        height: pp._height,
        frameGraph,
      };
      console.table(state);
      return state;
    },

    /**
     * Report high-density WebGPU culling, Hi-Z, and sort-key
     * effectiveness. The snapshot includes requested modes, containment
     * activity and fallback state, threshold-gate state, dispatch counts,
     * and the latest filtering ratios.
     *
     *  - `activeAnyFrustum`: whether threshold hysteresis is engaged for at
     *    least one frustum.
     *  - `hitRatio`: fraction of input commands the GPU filter dropped.
     *    Values near zero mean the CPU cull was already tight.
     *  - `dispatches`: lifetime count since context initialization.
     */
    highDensityCull() {
      const renderer = scene._alternateSceneRenderer;
      if (!renderer || typeof renderer.getHighDensityCullStats !== "function") {
        console.warn(
          "[CesiumDebug] No WebGPU scene renderer (or stats not available)",
        );
        return null;
      }
      const stats = renderer.getHighDensityCullStats();
      console.table({
        gpuCullerOpaque: stats.gpuCullerOpaque,
        gpuCullerTranslucent: stats.gpuCullerTranslucent,
        hiZ: stats.hiZ,
        gpuSortKeys: stats.gpuSortKeys,
      });
      return stats;
    },

    /**
     * Toggle whether a produced Hi-Z visibility result may drop occluded
     * commands. The contained default is `false` because each result is not
     * yet tied to its producing frame, frustum, and command list.
     *
     * This switch controls consumption only. Build, dispatch, and readback
     * can run when `scene.gpuCullingHint` requests the producer and the
     * command-count gate is active; a `"never"` producer mode prevents that
     * work regardless of this switch.
     *
     * @param {boolean} [on=true] Whether a valid result may drop commands.
     * @returns {boolean|null} The resulting enable state, or null if no
     *   WebGPU renderer is active.
     */
    hiZConsume(on = true) {
      const renderer = scene._alternateSceneRenderer;
      if (!renderer || typeof renderer.setHiZConsumeEnabled !== "function") {
        console.warn(
          "[CesiumDebug] No WebGPU scene renderer — Hi-Z consume toggle unavailable",
        );
        return null;
      }
      renderer.setHiZConsumeEnabled(on === true);
      const state = renderer.hiZConsumeEnabled;
      console.log(
        `[CesiumDebug] Hi-Z occlusion consume (command drop) = ${state}`,
      );
      return state;
    },

    /**
     * Force the WebGPU opaque-sort mode to `"always"` (`true`) or
     * `"never"` (`false`). The contained default is `"never"`, which
     * disables key generation, bitonic sort, readback, and permutation
     * consumption. Sort work also requires a scene GPU-culling producer
     * mode and an active opaque-command-count gate.
     *
     * A valid result is a permutation of the same opaque commands, so
     * applying it changes early-Z cost rather than the final image. Invalid,
     * stale, or unsupported results retain the CPU order. Use
     * {@link CesiumDebug.gpuSortConsumeMode} to select a named mode.
     *
     * @param {boolean} [on=true] Whether to request GPU sort production and
     *   consumption.
     * @returns {boolean|null} The resulting enable state, or null if no
     *   WebGPU renderer is active.
     */
    gpuSortConsume(on = true) {
      const renderer = scene._alternateSceneRenderer;
      if (
        !renderer ||
        typeof renderer.setGpuSortConsumeEnabled !== "function"
      ) {
        console.warn(
          "[CesiumDebug] No WebGPU scene renderer — GPU sort consume toggle unavailable",
        );
        return null;
      }
      renderer.setGpuSortConsumeEnabled(on === true);
      const state = renderer.gpuSortConsumeEnabled;
      console.log(`[CesiumDebug] GPU sort-order consume (reorder) = ${state}`);
      return state;
    },

    /**
     * Set the WebGPU front-to-back opaque-sort mode. `"never"` is the
     * contained default and disables both producer and consumer work.
     * `"auto"` and `"always"` both request the same threshold-gated
     * producer and apply a valid result; `"always"` does not bypass the
     * opaque-command-count gate.
     *
     * @param {"auto"|"always"|"never"} [mode="never"] The consumer mode.
     * @returns {string|null} The resulting mode, or null if no WebGPU
     *   renderer is active.
     */
    gpuSortConsumeMode(mode = "never") {
      const renderer = scene._alternateSceneRenderer;
      if (!renderer || typeof renderer.setGpuSortConsumeMode !== "function") {
        console.warn(
          "[CesiumDebug] No WebGPU scene renderer — GPU sort consume mode unavailable",
        );
        return null;
      }
      renderer.setGpuSortConsumeMode(mode);
      const state = renderer.gpuSortConsumeMode;
      console.log(`[CesiumDebug] GPU sort-order consume mode = ${state}`);
      return state;
    },

    /**
     * Read or toggle the WebGPU MRT OIT safety gate. The public
     * `scene.orderIndependentTranslucency` option is a request; this
     * renderer-owned gate controls whether the WebGPU MRT implementation
     * may allocate or execute. Its contained default is `false`, which uses
     * the complete alpha-blend fallback.
     *
     * Omit the argument to inspect requested and active state without a
     * change. A new gate value takes effect on the next rendered frame, and
     * `active` describes the most recent frame.
     *
     * @param {boolean} [enable] New gate state; omit to just report.
     * @returns {object|null} The webgpuOIT containment status
     *   (`{ safetyGateEnabled, requested, capable, active, fallbackReason }`),
     *   or null if no WebGPU renderer is active.
     */
    webgpuOIT(enable) {
      const renderer = scene._alternateSceneRenderer;
      if (!renderer || typeof renderer.setWebGPUOITEnabled !== "function") {
        console.warn(
          "[CesiumDebug] No WebGPU scene renderer — OIT containment gate unavailable",
        );
        return null;
      }
      if (enable !== undefined) {
        renderer.setWebGPUOITEnabled(enable === true);
      }
      const status =
        typeof renderer.getContainmentStats === "function"
          ? renderer.getContainmentStats().webgpuOIT
          : { safetyGateEnabled: renderer.webgpuOITEnabled };
      const fallback = status.fallbackReason
        ? `, fallback=${status.fallbackReason}`
        : "";
      console.log(
        `[CesiumDebug] WebGPU OIT containment gate = ${status.safetyGateEnabled} ` +
          `(requested=${status.requested}, active=${status.active}${fallback})`,
      );
      return status;
    },

    /**
     * Report globe surface bind-group cache statistics. At a settled
     * camera, healthy reuse has `lastFrameCreates` near zero and a high
     * `hitRate`. Recurring group-0 creates mean the backing ring-buffer
     * identities are rotating; recurring group-1 or group-2 creates mean
     * their bound texture or buffer identities are changing.
     *
     * Counter updates are inside debug build pragmas. Production builds
     * therefore report zero creates and hits while the cache still operates.
     */
    globeBindGroups() {
      const cache = globalThis.__webgpuGlobeBindGroupCache;
      if (!cache) {
        console.warn(
          "[CesiumDebug] No globe bind-group cache — WebGPU globe renderer not initialized",
        );
        return null;
      }
      const stats = cache.getStats();
      console.table(stats);
      return stats;
    },

    /**
     * Report the central render-pipeline cache and post-process bind-group
     * cache counters. This exposes bookkeeping already maintained on cache
     * lookup paths and adds no per-frame work.
     *
     * High hit rates are healthy in a settled workload. A near-zero
     * bind-group hit rate means bound-resource identities or another key
     * input are changing between lookups and defeating reuse.
     *
     * Usage:
     *   CesiumDebug.cacheStats()
     */
    cacheStats() {
      const ctx = scene._context;
      if (!ctx?.isWebGPU || typeof ctx.getRendererStatistics !== "function") {
        console.warn("[CesiumDebug] Cache stats are WebGPU-only");
        return null;
      }
      const stats = ctx.getRendererStatistics();
      const pipeline = stats.pipelineCache;
      const bindGroups = stats.bindGroupCaches;
      if (!pipeline && !bindGroups) {
        console.warn(
          "[CesiumDebug] No cache statistics yet — render at least one frame first",
        );
        return null;
      }
      const formatRate = (rate) =>
        Number.isFinite(rate) ? `${(rate * 100).toFixed(1)}%` : "n/a";
      const rows = [];
      if (pipeline && pipeline.error === undefined) {
        rows.push({
          cache: "renderPipeline",
          hits: pipeline.hits,
          misses: pipeline.misses,
          hitRate: formatRate(pipeline.hitRate),
          size: pipeline.size,
          evicted: pipeline.evicted,
          // `wrongModuleHits` counts aliased hits served by a shader module
          // other than the requested one. Those false hits inflate `hitRate`,
          // so this is the only counter that exposes key collisions; any
          // nonzero value is a key-construction defect.
          wrongModuleHits: pipeline.wrongModuleHits ?? 0,
          detail: `created=${pipeline.created} pending=${pipeline.pending} max=${pipeline.maxSize}`,
        });
        if ((pipeline.wrongModuleHits ?? 0) > 0) {
          console.error(
            `[CesiumDebug] renderPipeline cache served ${pipeline.wrongModuleHits} ` +
              "WRONG-MODULE hits — pipeline cache key collision (aliasing). " +
              "Inspect listPipelineVariants() for same-key different-module entries.",
          );
        }
      }
      if (bindGroups && bindGroups.error === undefined) {
        for (const [name, bg] of Object.entries(bindGroups)) {
          if (!bg) {
            continue;
          }
          rows.push({
            cache: `bindGroups:${name}`,
            hits: bg.hits,
            misses: bg.misses,
            hitRate: formatRate(bg.hitRate),
            size: bg.size,
            evicted: bg.evictions,
            detail: `invalidations=${bg.invalidations}`,
          });
        }
      }
      if (rows.length === 0) {
        console.warn(
          "[CesiumDebug] Caches not initialized yet — render at least one frame first",
        );
        return null;
      }
      console.table(rows);
      return {
        pipelineCache: pipeline ?? null,
        bindGroupCaches: bindGroups ?? null,
      };
    },

    /**
     * Dump the pick framebuffer's readback instrumentation.
     *
     * A backend whose pick readback is asynchronous cannot answer a
     * synchronous `scene.pick()` from the pass it just rendered: the result
     * can only use a readback published by a prior pick. Otherwise the gates
     * decline and the call returns nothing; this dump distinguishes the cases.
     *
     * Feature-detected, not backend-branched: a pick framebuffer that reads
     * back synchronously has nothing to stale and exposes no counters, so it
     * reports as unavailable rather than as an error.
     *
     * Pass `true` to zero the counters first — do that immediately before the
     * interaction you want to measure so an earlier warm-up cannot be read as
     * part of it.
     *
     * Usage:
     *   CesiumDebug.pick()       — dump counters
     *   CesiumDebug.pick(true)   — zero the counters, then dump (all zeros)
     */
    pick(reset) {
      const pickFramebuffer = scene.defaultView?.pickFramebuffer;
      if (!pickFramebuffer) {
        console.warn(
          "[CesiumDebug] No pick framebuffer — the scene has not picked yet",
        );
        return null;
      }
      if (typeof pickFramebuffer.getStatistics !== "function") {
        console.warn(
          "[CesiumDebug] This pick framebuffer exposes no readback " +
            "instrumentation (its readback is synchronous, so a pick is never " +
            "served stale and never declines).",
        );
        return null;
      }
      if (reset === true) {
        pickFramebuffer.resetStatistics?.();
      }
      const stats = pickFramebuffer.getStatistics();
      const total = stats.endCalls > 0 ? stats.endCalls : 1;
      const share = (n) => `${((n / total) * 100).toFixed(1)}%`;
      console.table([
        {
          outcome: "servedFresh",
          count: stats.servedFresh,
          shareOfEndCalls: share(stats.servedFresh),
          note: "exact-region cache hit",
        },
        {
          outcome: "servedCached",
          count: stats.servedCached,
          shareOfEndCalls: share(stats.servedCached),
          note: "reprojected from an overlapping earlier query",
        },
        {
          outcome: "cold",
          count: stats.cold,
          shareOfEndCalls: share(stats.cold),
          note: "returned no pixels — see serveDeclines",
        },
      ]);
      console.table({
        endCalls: stats.endCalls,
        endAsyncCalls: stats.endAsyncCalls,
        readbacksArmed: stats.readbacksArmed,
        readbacksPublished: stats.readbacksPublished,
        readbacksUnresolved: stats.readbacksUnresolved,
        readbackInFlightSuppressions: stats.readbackInFlightSuppressions,
        ageLastPicks: stats.age.last,
        ageMinPicks: stats.age.min,
        ageMaxPicks: stats.age.max,
        ageMeanPicks:
          stats.age.mean === null ? null : Number(stats.age.mean.toFixed(2)),
        ageSamples: stats.age.samples,
      });
      const firedDeclines = [];
      for (const [stage, counts] of [
        ["serve", stats.serveDeclines],
        ["arm", stats.armDeclines],
        ["publish", stats.publishDeclines],
        ["centerPixel", stats.centerPixel.declines],
      ]) {
        for (const [reason, count] of Object.entries(counts)) {
          if (count > 0) {
            firedDeclines.push({ stage, reason, count });
          }
        }
      }
      if (firedDeclines.length > 0) {
        firedDeclines.sort((a, b) => b.count - a.count);
        console.table(firedDeclines);
      } else {
        console.log("[CesiumDebug] No declines recorded.");
      }
      if (stats.centerPixel.reads > 0) {
        console.table({
          reads: stats.centerPixel.reads,
          served: stats.centerPixel.served,
          armed: stats.centerPixel.armed,
          published: stats.centerPixel.published,
          ageLastPicks: stats.centerPixel.age.last,
          ageMaxPicks: stats.centerPixel.age.max,
        });
      }
      if (stats.recentDeclines.length > 0) {
        console.table(stats.recentDeclines);
      }
      return stats;
    },

    /**
     * Report live whole-Earth water, FFT ocean, ellipsoidal CDLOD, coastal
     * shallow-water solver, submerged volumetric god-ray, harmonic sea-level
     * datum, dynamic wake/hull, and toroidal hydrography clipmap telemetry.
     *
     * Feature-detects scene, globe, primitive, and renderer cache state
     * without instantiating lazy `GlobeWater` facades or importing renderer
     * modules.
     *
     * Usage:
     *   CesiumDebug.waterStatus()
     *
     * @returns {object} Structured water subsystem snapshot.
     */
    waterStatus() {
      const ctx = scene?._context ?? scene?.context;
      const backend = ctx?.isWebGPU ? "webgpu" : "webgl";
      const globe = scene?.globe;
      const globeWater = globe?._water;
      const globeWaterConfigured = Boolean(globeWater);
      const fs = scene?._frameState;
      const prim =
        fs?._oceanSceneWaterPrimitive ??
        fs?.oceanSurfacePrimitive ??
        globeWater?._ocean?._primitive;
      const wgpuCache = prim?._webgpuCache;

      const oceanEnabled = Boolean(
        (prim?.show === true && prim?.isDestroyed?.() !== true) ||
        globeWater?._ocean?.enabled === true ||
        globe?.showWaterEffect === true,
      );
      const fftComputeActive = Boolean(
        wgpuCache &&
        (wgpuCache.initialized === true ||
          Boolean(wgpuCache.displacementTexture) ||
          wgpuCache.fftActive === true) &&
        prim?._sleeping !== true,
      );
      const wholeEarthCdlod = Boolean(
        prim?._wholeEarthCdlod === true ||
        prim?.wholeEarthCdlod === true ||
        wgpuCache?._wholeEarthCdlod === true,
      );
      const cdlodLeafCount = Number.isFinite(prim?._cdlodLeafCount)
        ? prim._cdlodLeafCount
        : 0;
      const multiRateCascades = Boolean(
        prim?._multiRateCascades ??
        prim?.multiRateCascades ??
        globeWater?._ocean?._multiRateCascades ??
        false,
      );
      const submergedDepthM = Number.isFinite(wgpuCache?._submergedDepthM)
        ? wgpuCache._submergedDepthM
        : Number.isFinite(prim?._cameraSubmergedDepthM)
          ? Math.max(0.0, prim._cameraSubmergedDepthM)
          : 0.0;
      const underwaterGodRaysActive = Boolean(
        wgpuCache?.underwaterGodRaysActive === true,
      );
      const coastalSweEnabled = Boolean(
        prim?._coastalSweEnabled === true || prim?.coastalSweEnabled === true,
      );
      const coastalSweSwashRunupM = Number.isFinite(
        prim?._coastalSweSwashRunupM,
      )
        ? prim._coastalSweSwashRunupM
        : Number.isFinite(prim?.coastalSweSolver?.maxSwashRunupMeters)
          ? prim.coastalSweSolver.maxSwashRunupMeters
          : 0.0;
      const coastalSweRollerFoam = Number.isFinite(prim?._coastalSweRollerFoam)
        ? prim._coastalSweRollerFoam
        : Number.isFinite(prim?.coastalSweSolver?.activeRollerFoamMean)
          ? prim.coastalSweSolver.activeRollerFoamMean
          : 0.0;
      const resolvedVerticalDatum =
        prim?._resolvedVerticalDatum ??
        prim?.verticalDatum ??
        globeWater?._ocean?.verticalDatum ??
        "ellipsoid";
      const anchorHeightM = Number.isFinite(prim?._anchorHeightM)
        ? prim._anchorHeightM
        : 0.0;
      const tideHeightM = Number.isFinite(prim?._lastTideHeightM)
        ? prim._lastTideHeightM
        : 0.0;
      const surgeHeightM = Number.isFinite(prim?._lastSurgeHeightM)
        ? prim._lastSurgeHeightM
        : 0.0;
      const vesselWakeCount = Number.isFinite(prim?._vesselWakeCount)
        ? prim._vesselWakeCount
        : 0;
      const hullExclusionCount = Number.isFinite(prim?._hullExclusionCount)
        ? prim._hullExclusionCount
        : Array.isArray(prim?._hullExclusions)
          ? prim._hullExclusions.length
          : 0;

      const clipmap =
        globe?._toroidalClipmap ??
        globe?._toroidalHydroClipmap ??
        globe?._surface?._tileProvider?.toroidalHydroClipmap;
      const globeRenderer =
        scene?._alternateSceneRenderer?._globeSurfaceRenderer;
      const toroidalClipmap =
        clipmap || globeRenderer?._toroidalClipmapEnabled
          ? {
              active: Boolean(
                clipmap?.anyRingReady ??
                clipmap?.active ??
                globeRenderer?._toroidalClipmapEnabled,
              ),
              ringCount:
                clipmap?.ringCount ??
                clipmap?.rings?.length ??
                (globeRenderer?._toroidalClipmapLayerCount
                  ? globeRenderer._toroidalClipmapLayerCount >> 1
                  : 0),
              ringSize:
                clipmap?.ringSize ??
                globeRenderer?._toroidalClipmapRingSize ??
                0,
              gpuBaked: Boolean(
                globeRenderer?._toroidalClipmapBaker || clipmap?.gpuBaked,
              ),
            }
          : null;

      const status = {
        backend,
        globeWaterConfigured,
        oceanEnabled,
        fftComputeActive,
        wholeEarthCdlod,
        cdlodLeafCount,
        multiRateCascades,
        submergedDepthM,
        underwaterGodRaysActive,
        coastalSweEnabled,
        coastalSweSwashRunupM,
        coastalSweRollerFoam,
        resolvedVerticalDatum,
        anchorHeightM,
        tideHeightM,
        surgeHeightM,
        vesselWakeCount,
        hullExclusionCount,
        toroidalClipmap,
      };
      console.table(status);
      return status;
    },

    /**
     * Report bounded background pipeline pre-warm counters and compilation
     * latency percentiles (`compileMsP50`, `compileMsP95`, `syncFallbacks`).
     */
    pipelineWarmupStats() {
      const ctx = scene?._context;
      const renderCache = ctx?.webgpuPipelineCache ?? ctx?._webgpuPipelineCache;
      const computeCache =
        ctx?.webgpuComputePipelineCache ?? ctx?._webgpuComputePipelineCache;
      if (renderCache && typeof renderCache.getWarmupStats === "function") {
        const snapshot = renderCache.getWarmupStats(computeCache ?? null);
        console.table(snapshot);
        return snapshot;
      }
      const fallback = {
        backend: ctx?.isWebGPU ? "webgpu" : "webgl2",
        queued: 0,
        inFlight: 0,
        completed: 0,
        skippedAlreadyWarm: 0,
        cancelled: 0,
        failed: 0,
        maxConcurrent: 2,
        syncFallbacks: 0,
        compileCount: 0,
        compileMsP50: 0,
        compileMsP95: 0,
        compileMsMax: 0,
        wrongModuleHits: 0,
        renderCacheSize: 0,
        computeCacheSize: 0,
      };
      console.table(fallback);
      return fallback;
    },

    /**
     * Reports live estimated WebGPU / WebGL2 transient & resident VRAM budgets
     * across scene framebuffer, FrameGraph pools, clouds, volumetric fog,
     * ocean cascades/CDLOD, and shadow maps.
     */
    vramBudgetReport() {
      const ctx = scene?._context;
      const stats =
        typeof ctx?.getRendererStatistics === "function"
          ? ctx.getRendererStatistics()
          : null;
      const backend = stats !== null ? "webgpu" : "webgl2";
      const pp =
        scene?._alternateSceneRenderer?._postProcess ?? scene?._postProcess;
      const fgStats =
        typeof pp?.getFrameGraphStats === "function"
          ? pp.getFrameGraphStats()
          : typeof pp?.getFrameGraphStatistics === "function"
            ? pp.getFrameGraphStatistics()
            : (stats?.frameGraph ?? null);
      const cloudStats = stats?.proceduralClouds ?? null;
      const fogStats = stats?.volumetricFog ?? null;
      const oceanStats = stats?.ocean ?? null;
      const shadowStats = stats?.csm ?? stats?.shadows ?? null;

      const w = ctx?.drawingBufferWidth ?? 1280;
      const h = ctx?.drawingBufferHeight ?? 720;
      const msaa = ctx?._msaaSamples ?? scene?.msaaSamples ?? 1;
      const renderer = scene?._alternateSceneRenderer;
      let sceneFbBytes = w * h * Math.max(1, msaa) * 16;
      let gBufferBytes = 0;
      let globeDepthBytes = 0;
      let ringAllocatorBytes = 0;
      let infraAuxBytes = 0;
      if (renderer) {
        const sfb = renderer._sceneFramebuffer;
        const sfColorBpp = renderer._lastHDR ? 8 : 4;
        const sfW = sfb?._width ?? w;
        const sfH = sfb?._height ?? h;
        const sfSamples = sfb?._numSamples ?? msaa;
        sceneFbBytes = sfb?._colorTarget
          ? sfW *
            sfH *
            (sfColorBpp * Math.max(1, sfSamples) +
              (sfSamples > 1 ? sfColorBpp : 0) +
              4 * Math.max(1, sfSamples))
          : 0;
        if (sfb?._idTarget) {
          infraAuxBytes += sfW * sfH * 8;
        }
        if (sfb?._velocityTexture) {
          infraAuxBytes += sfW * sfH * 4;
        }
        if (sfb?._refractionTexture) {
          infraAuxBytes += sfW * sfH * sfColorBpp;
        }
        const gbf = scene?._view?.gBufferFramebuffer;
        if (gbf && gbf.framebuffer && gbf._width > 0 && gbf._height > 0) {
          const gSamples = gbf._sampleCount ?? 1;
          gBufferBytes =
            gbf._width * gbf._height * 8 * (1 + (gSamples > 1 ? gSamples : 0));
        }
        const gd = renderer._globeDepth;
        if (gd) {
          const gdW = gd._width ?? w;
          const gdH = gd._height ?? h;
          const gdSamples = gd._numSamples ?? 1;
          if (gd._depthCopyTarget) {
            globeDepthBytes += gdW * gdH * 4;
          }
          if (gd._outputTarget) {
            globeDepthBytes +=
              gdW * gdH * ((gd._useHdr ? 8 : 4) + 4) * Math.max(1, gdSamples);
          }
          if (gd._pickTarget) {
            globeDepthBytes += gdW * gdH * 8;
          }
        }
        if (ctx?._depthTexture) {
          infraAuxBytes += w * h * 4;
        }
        if (ctx?._postProcessSnapshotTexture) {
          infraAuxBytes +=
            (ctx._postProcessSnapshotWidth ?? w) *
            (ctx._postProcessSnapshotHeight ?? h) *
            4;
        }
        if (renderer._translucentTileClassification?._depthTexture) {
          infraAuxBytes += w * h * 12;
        }
        if (pp?._pingTexture) {
          infraAuxBytes += w * h * (pp._hdr ? 8 : 4) * 2;
        }
        ringAllocatorBytes =
          ctx?._uniformAllocator?.getStats?.()?.totalCapacity ?? 0;
      }
      const fgPoolBytes = (fgStats?.poolAllocatedTextures ?? 0) * w * h * 8;
      const cloudBytes = cloudStats?.weatherTextureCache?.liveBytes ?? 0;
      const fogDims = fogStats?.dimensions;
      const fogBytes = fogDims
        ? fogDims.width * fogDims.height * fogDims.depth * 8 * 3
        : 0;
      const oceanBytes = oceanStats?.estimatedVramBytes ?? 0;
      const shadowBytes = shadowStats?.estimatedVramBytes ?? 0;
      const totalEstimatedBytes =
        sceneFbBytes +
        gBufferBytes +
        globeDepthBytes +
        ringAllocatorBytes +
        infraAuxBytes +
        fgPoolBytes +
        cloudBytes +
        fogBytes +
        oceanBytes +
        shadowBytes;

      const report = {
        backend,
        drawingBuffer: `${w}x${h} (msaa=${msaa})`,
        sceneFbMB: Number((sceneFbBytes / (1024 * 1024)).toFixed(2)),
        gBufferMB: Number((gBufferBytes / (1024 * 1024)).toFixed(2)),
        globeDepthMB: Number((globeDepthBytes / (1024 * 1024)).toFixed(2)),
        ringAllocatorMB: Number(
          (ringAllocatorBytes / (1024 * 1024)).toFixed(2),
        ),
        infraAuxMB: Number((infraAuxBytes / (1024 * 1024)).toFixed(2)),
        frameGraphPoolTextures: fgStats?.poolAllocatedTextures ?? 0,
        frameGraphAliasedSaved: fgStats?.aliasedSavedTextures ?? 0,
        frameGraphPoolMB: Number((fgPoolBytes / (1024 * 1024)).toFixed(2)),
        cloudWeatherMB: Number((cloudBytes / (1024 * 1024)).toFixed(2)),
        volumetricFogMB: Number((fogBytes / (1024 * 1024)).toFixed(2)),
        oceanMB: Number((oceanBytes / (1024 * 1024)).toFixed(2)),
        shadowMB: Number((shadowBytes / (1024 * 1024)).toFixed(2)),
        totalEstimatedMB: Number(
          (totalEstimatedBytes / (1024 * 1024)).toFixed(2),
        ),
        totalEstimatedBytes,
      };
      console.table(report);
      return report;
    },
  };
}

export default createCesiumDebugSubsystemCommands;
