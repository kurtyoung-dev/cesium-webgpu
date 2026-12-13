import PostProcessStageLibrary from "./PostProcessStageLibrary.js";
import { createCesiumDebugSubsystemCommands } from "./CesiumDebugSubsystems.js";

/**
 * Console-accessible debug service for visual debugging of the WebGPU
 * renderer. Exposes toggle commands via `window.CesiumDebug` so you can
 * inspect the depth buffer, render pass state, pipeline health, etc.
 * from the browser DevTools console.
 *
 * Usage (in browser console):
 *   CesiumDebug.help()                    — list all commands
 *   CesiumDebug.showDepth()               — show depth buffer as grayscale
 *   CesiumDebug.hideDepth()               — restore normal rendering
 *   CesiumDebug.showWireframe()           — enable globe wireframe overlay
 *   CesiumDebug.hideWireframe()           — disable wireframe
 *   CesiumDebug.snapshot()                — dump full debug snapshot
 *   CesiumDebug.pipelineStatus()          — check shader/pipeline health
 *   CesiumDebug.showFrustums()            — colorize frustum splits
 *   CesiumDebug.hideFrustums()            — disable frustum viz
 *   CesiumDebug.toggleFPS()               — toggle FPS counter
 *   CesiumDebug.postProcess()             — dump post-process pipeline state
 *   CesiumDebug.canvasPixels()            — sample canvas pixels for diagnostics
 *   CesiumDebug.pick()                    — pick readback counters
 *
 * @private
 */

function installCesiumDebug(viewer) {
  if (!viewer || !viewer.scene) {
    console.warn("[CesiumDebug] No viewer provided — debug tools unavailable.");
    return;
  }

  const scene = viewer.scene;

  // WebGL's showDepth path uses upstream Cesium's PostProcessStageLibrary
  // `createDepthViewStage` (czm_depth_view), added to / removed from
  // `scene.postProcessStages` on toggle. WebGPU uses its own
  // `debugShowDepthAsColor` frameState flag which activates
  // `WebGPUDebugDepthOverlay` inside the WebGPU post-process path. One
  // user-facing command, two backend-appropriate implementations.
  let webglDepthViewStage = null;

  // Depth / frustums / commands overlays share the same post-process slot
  // in the WebGPU scene renderer (the first enabled flag wins and returns
  // early from `_runPostProcessing`). Making the three modes mutually
  // exclusive at the JS level prevents the "enable one, it breaks, then
  // the next enable still routes to the broken one because the prior
  // flag is still set" footgun — you cannot get stuck in multiple
  // overlay states at once. Each `show*` helper calls this first.
  function clearAllOverlays() {
    scene.debugShowDepthAsColor = false;
    scene.debugShowFrustums = false;
    scene.debugShowCommands = false;
    if (webglDepthViewStage) {
      webglDepthViewStage.enabled = false;
    }
  }

  const CesiumDebug = {
    /**
     * List available commands.
     */
    help() {
      console.log(`
╔══════════════════════════════════════════════════════╗
║              CesiumDebug Console Commands            ║
╠══════════════════════════════════════════════════════╣
║  CesiumDebug.help()            — this help           ║
║  CesiumDebug.snapshot()        — full debug snapshot  ║
║  CesiumDebug.showDepth()       — depth buffer viz     ║
║  CesiumDebug.showGBufferNormals() — G-buffer normal viz ║
║  CesiumDebug.hideDepth()       — restore normal       ║
║  CesiumDebug.showWireframe()   — globe wireframe      ║
║  CesiumDebug.hideWireframe()   — hide wireframe       ║
║  CesiumDebug.showFrustums()    — frustum color viz    ║
║  CesiumDebug.hideFrustums()    — hide frustum viz     ║
║  CesiumDebug.showCommands()    — command count overlay ║
║  CesiumDebug.hideCommands()    — hide command overlay  ║
║  CesiumDebug.toggleFPS()       — toggle FPS counter   ║
║  CesiumDebug.pipelineStatus()  — shader/pipeline check║
║  CesiumDebug.postProcess()     — post-process state   ║
║  CesiumDebug.canvasPixels()    — sample canvas data    ║
║  CesiumDebug.logImageryProbe() — next 4 tile updates   ║
║  CesiumDebug.cpuPassCost(t/f)  — CPU per-pass cost (R-7a) ║
║  CesiumDebug.gpuPassCost(t/f)  — GPU per-pass cost (timestamp) ║
║  CesiumDebug.highDensityCull() — gpuCuller/HiZ/sort-keys stats ║
║  CesiumDebug.globeBindGroups() — globe bind-group cache stats ║
║  CesiumDebug.cacheStats()      — pipeline + bind-group cache counters ║
║  CesiumDebug.pipelineWarmupStats() — async pipeline pre-warm + p95 ms ║
║  CesiumDebug.vramBudgetReport()    — estimated resident/pool VRAM MB  ║
║  CesiumDebug.pick(reset?)      — pick readback served/cold/decline counters ║
║  CesiumDebug.cloudStats(t/f)   — cloud observability + CPU stage timing ║
║  CesiumDebug.cloudReconstructionAttachments(t/f) — C13-09 attachment set ║
║  CesiumDebug.cloudReconstruction(t/f) — C13-10 march-emitted depth + consumer ║
║  CesiumDebug.webgpuOIT(t/f)    — WebGPU OIT containment gate (FAR-003) ║
║  CesiumDebug.attachmentDemand(t/f) — scene-FB attachment demand record ║
║  CesiumDebug.waterStatus()      — whole-Earth water + ocean telemetry ║
║  CesiumDebug.globeFragmentDebug(name) — visualize FS stages ║
║  CesiumDebug.globeFragmentDebug()        — list available modes ║
╚══════════════════════════════════════════════════════╝
      `);
    },

    /**
     * Override globe-tile `fragmentMain` to return a visualization of one
     * intermediate value (UVs, texCoordsMask, per-layer alpha, drape inputs,
     * etc.). Useful for narrowing down per-tile rendering bugs without
     * recompiling — flip a mode, reload your scene, take a screenshot,
     * flip another.
     *
     * Usage:
     *   CesiumDebug.globeFragmentDebug()             — list modes (no-op)
     *   CesiumDebug.globeFragmentDebug("uv")         — show vertex UVs
     *   CesiumDebug.globeFragmentDebug("post-composite-color")
     *                                                — show imagery before drape
     *   CesiumDebug.globeFragmentDebug(null)         — disable
     *
     * Pragma-stripped from production builds (the tile-UB writer that
     * picks up the mode lives inside `//>>includeStart('debug')`). Set
     * mode persists across `scene.requestRender()` calls.
     */
    globeFragmentDebug(name) {
      // Importing here keeps the helper out of the cold path; the registry
      // module is tiny (~150 lines, no side effects at load) so a sync
      // require would also be fine.
      const registry = (globalThis.__webgpuGlobeFragmentDebugRegistry =
        globalThis.__webgpuGlobeFragmentDebugRegistry || null);
      if (name === undefined) {
        // List modes. Pulled from the registry global the renderer
        // populates at init; if the renderer hasn't run yet, fall back
        // to a clear "no modes available" hint.
        if (!registry || registry.length === 0) {
          console.log(
            "[CesiumDebug] globeFragmentDebug: registry not yet populated " +
              "(render at least one frame first). After that, this command " +
              "lists every available mode.",
          );
          return;
        }
        console.log("[CesiumDebug] globeFragmentDebug modes:");
        for (const m of registry) {
          console.log(`  ${m.name.padEnd(24)} ${m.description}`);
        }
        return;
      }
      globalThis._webgpuGlobeDebugMode = name || null;
      if (name) {
        console.log(
          `[CesiumDebug] globeFragmentDebug set to '${name}'. ` +
            `Call CesiumDebug.globeFragmentDebug(null) to clear.`,
        );
      } else {
        console.log("[CesiumDebug] globeFragmentDebug cleared.");
      }
      scene.requestRender();
    },

    /**
     * Full debug snapshot — dumps everything.
     */
    snapshot() {
      if (typeof scene.logDebugSnapshot === "function") {
        scene.logDebugSnapshot();
      } else if (typeof scene.getDebugSnapshot === "function") {
        console.log(JSON.stringify(scene.getDebugSnapshot(), null, 2));
      } else {
        console.warn("[CesiumDebug] getDebugSnapshot not available");
      }
    },

    /**
     * Show depth buffer as grayscale overlay (replaces normal rendering).
     */
    showDepth() {
      clearAllOverlays();
      // WebGPU: flag flows through Scene.js → frameState → the WebGPU
      // scene renderer's `_executeDebugDepthOverlay` replaces the normal
      // post-process chain. Scene.js:2676 propagates the scene property
      // to frameState each frame — setting frameState directly would be
      // clobbered.
      scene.debugShowDepthAsColor = true;

      // WebGL ignores the flag above, so this command installs upstream's
      // `czm_depth_view` post-process stage on the scene's
      // PostProcessStageCollection. The stage samples the depth texture and
      // outputs grayscale, matching WebGPUDebugDepthOverlay's linearized mode 0.
      if (!scene._context?.isWebGPU) {
        if (!webglDepthViewStage) {
          webglDepthViewStage = PostProcessStageLibrary.createDepthViewStage();
          scene.postProcessStages.add(webglDepthViewStage);
        }
        webglDepthViewStage.enabled = true;
      }

      scene.requestRender();
      console.log("[CesiumDebug] Depth buffer visualization ON");
    },

    /**
     * Restore normal rendering from depth viz.
     */
    hideDepth() {
      scene.debugShowDepthAsColor = false;
      scene.debugDepthWindowMin = 0;
      scene.debugDepthWindowMax = 0;
      if (webglDepthViewStage) {
        webglDepthViewStage.enabled = false;
      }
      scene.requestRender();
      console.log("[CesiumDebug] Depth buffer visualization OFF");
    },

    /**
     * Show a WebGPU depth overlay whose full Turbo color range covers only the
     * eye-space distance band <code>[minMeters, maxMeters]</code>, so two
     * near-identical depths get
     * distinct hues (low = blue, mid = green, high = red). Use this when the
     * plain {@link CesiumDebug#showDepth} collapses everything to one shade —
     * e.g. a building flush on terrain at far ≈ 1e8. Pass
     * <code>turbo=false</code> for windowed grayscale.
     *
     * Example — inspect a building footprint at ~188 m:
     *   CesiumDebug.showDepthWindow(180, 200);
     *
     * @param {number} minMeters band start (eye-space distance, meters)
     * @param {number} maxMeters band end (must be &gt; minMeters)
     * @param {boolean} [turbo=true] Turbo colormap vs grayscale
     */
    showDepthWindow(minMeters, maxMeters, turbo) {
      clearAllOverlays();
      scene.debugShowDepthAsColor = true;
      scene.debugDepthWindowMin = +minMeters || 0;
      scene.debugDepthWindowMax = +maxMeters || 0;
      scene.debugDepthWindowTurbo = turbo !== false;
      scene.requestRender();
      console.log(
        `[CesiumDebug] Windowed depth overlay ON: [${scene.debugDepthWindowMin}, ${scene.debugDepthWindowMax}] m, ${scene.debugDepthWindowTurbo ? "turbo" : "grayscale"} (WebGPU only)`,
      );
    },

    /**
     * Skip the ellipsoid depth-plane render to isolate occlusion of
     * terrain-flush content. When `clearGlobeDepth` is active, the plane
     * renders after the globe-depth clear and before 3D Tiles and opaque
     * primitives. Content that appears only while the plane is skipped was
     * occluded by a nearer plane depth. This applies to both backends. Omit
     * `on` or pass `true` to skip the plane; pass `false` to restore it.
     *
     * @param {boolean} [on=true]
     */
    skipDepthPlane(on) {
      scene.debugSkipDepthPlane = on !== false;
      scene.requestRender();
      console.log(
        `[CesiumDebug] Ellipsoid depth plane ${scene.debugSkipDepthPlane ? "SKIPPED" : "restored"}`,
      );
    },

    /**
     * Visualize the G-buffer normal texture as a fullscreen overlay.
     * Nonzero samples are mapped with `(n + 1) * 0.5` so +X is red, +Y is
     * green, and +Z toward the camera is blue. Magenta marks a zero or
     * invalid sample, which can indicate sky or cleared depth, a normal
     * reconstruction fallback, or a texture read that did not return the
     * producer data.
     *
     * This command enables `scene.deferredLighting` so the G-buffer
     * producer runs. The overlay is WebGPU-only; WebGL ignores it.
     */
    showGBufferNormals() {
      clearAllOverlays();
      scene.deferredLighting = true;
      scene.debugShowGBufferNormals = true;
      scene.requestRender();
      console.log(
        "[CesiumDebug] G-buffer normal visualization ON. Call CesiumDebug.hideGBufferNormals() to restore.",
      );
    },

    /**
     * Restore normal rendering from G-buffer normal viz. Leaves
     * `scene.deferredLighting` on so consumers (SSAO/SSR) continue
     * reading the G-buffer; call `scene.deferredLighting = false`
     * manually to fully disable the producer.
     */
    hideGBufferNormals() {
      scene.debugShowGBufferNormals = false;
      scene.requestRender();
      console.log("[CesiumDebug] G-buffer normal visualization OFF");
    },

    /**
     * Show globe wireframe overlay.
     */
    showWireframe() {
      scene.debugShowGlobeWireframe = true;
      scene.requestRender();
      console.log("[CesiumDebug] Globe wireframe ON");
    },

    /**
     * Hide globe wireframe.
     */
    hideWireframe() {
      scene.debugShowGlobeWireframe = false;
      scene.requestRender();
      console.log("[CesiumDebug] Globe wireframe OFF");
    },

    /**
     * Colorize per frustum membership.
     *
     * WebGL: routed through `DebugInspector.js` which clones each
     * command's shader program and multiplies `out_FragColor.rgb` by a
     * bitmask RGB tint encoding `command.debugOverlappingFrustums`.
     *
     * WebGPU: routed through `WebGPUDebugFrustumOverlay` in place of the
     * normal post-process chain — samples the scene color + depth, maps
     * each pixel's linearized depth into the frustum range captured
     * during the frustum loop, and multiplies by the same bit-masked RGB
     * palette. Visually equivalent to the WebGL path for the case where
     * a single command isn't split across multiple frustums (the common
     * case for terrain / 3D Tiles).
     */
    showFrustums() {
      clearAllOverlays();
      scene.debugShowFrustums = true;
      scene.requestRender();
      console.log("[CesiumDebug] Frustum visualization ON");
    },

    hideFrustums() {
      scene.debugShowFrustums = false;
      scene.requestRender();
      console.log("[CesiumDebug] Frustum visualization OFF");
    },

    /**
     * Colorize by command / depth bucket.
     *
     * WebGL: `DebugInspector.js` assigns each `DrawCommand` a random
     * `_debugColor` and tints its fragments by that color — so each
     * command becomes visually distinct.
     *
     * WebGPU: `WebGPUDebugFrustumOverlay` mode 1. Per-command tinting
     * would require cloning every pipeline's fragment shader (WebGPU
     * pipelines are precompiled and can't take a per-draw uniform that
     * isn't in their bind group layout) — a huge surface. Instead the
     * overlay buckets linearized depth into 8 distinct colors, which
     * highlights depth clusters and roughly matches the "different
     * commands draw different colors" diagnostic intent of the WebGL
     * path.
     */
    showCommands() {
      clearAllOverlays();
      scene.debugShowCommands = true;
      scene.requestRender();
      console.log("[CesiumDebug] Command visualization ON");
    },

    hideCommands() {
      scene.debugShowCommands = false;
      scene.requestRender();
      console.log("[CesiumDebug] Command visualization OFF");
    },

    /**
     * Toggle FPS counter.
     */
    toggleFPS() {
      scene.debugShowFramesPerSecond = !scene.debugShowFramesPerSecond;
      console.log(
        `[CesiumDebug] FPS counter ${scene.debugShowFramesPerSecond ? "ON" : "OFF"}`,
      );
    },

    /**
     * Check shader module and pipeline health.
     */
    pipelineStatus() {
      const ctx = scene._context;
      if (!ctx) {
        console.warn("[CesiumDebug] No context");
        return;
      }

      const info = {
        backend: ctx.rendererType,
        contextId: ctx.id,
        hasDevice: !!ctx._device,
        deviceLost: ctx._deviceLost === true,
        hasRenderPass: !!ctx.currentRenderPassEncoder,
        hasCommandEncoder: !!ctx.currentCommandEncoder,
        depthTexture: !!ctx._depthTexture,
        depthView: !!ctx._depthTextureView,
        canvasWidth: ctx._canvas?.width,
        canvasHeight: ctx._canvas?.height,
        frameCount: ctx._frameCount,
      };

      // Check post-process pipeline
      // `_alternateSceneRenderer` is owned by the Scene rather than its
      // context, so read it from `scene`.
      const renderer = scene._alternateSceneRenderer;
      if (renderer) {
        info.postProcess = !!renderer._postProcess;
        info.sceneFramebuffer = !!renderer._sceneFramebuffer;
        if (renderer._postProcess) {
          info.postProcessHasActive = renderer._postProcess.hasActiveStages;
        }
        if (renderer._sceneFramebuffer) {
          const fb = renderer._sceneFramebuffer;
          info.sceneColorTarget = !!fb.colorTarget;
          info.sceneColorView = !!fb.colorTarget?.getColorTextureView?.(0);
        }
      }

      console.table(info);
      return info;
    },

    ...createCesiumDebugSubsystemCommands(scene),

    /**
     * Report cloud CPU and GPU observability and temporal-cost counters.
     * With no argument this is read-only. Pass a boolean to toggle CPU stage
     * timing. Timing is off by default because the `performance.now()` pair
     * around each stage is observable work; a toggle clears accumulated
     * stage statistics so readings never span two configurations.
     *
     * Target sizes, dispatched pixels, pass counts, temporal-history
     * outcomes, and weather-cache counters remain live because the renderer
     * already maintains that bookkeeping.
     *
     * `gpu` is available only after timestamp-query profiling is supported,
     * enabled, and read back. Cloud GPU time is the union of pass intervals,
     * not their sum, so a positive `cloudOverlapMs` means two intervals
     * overlapped rather than exposing a rounding artifact.
     *
     * Usage:
     *   CesiumDebug.cloudStats()        // read
     *   CesiumDebug.cloudStats(true)    // enable CPU stage timing
     */
    cloudStats(enableCpuTiming) {
      const ctx = scene._context;
      if (!ctx?.isWebGPU || typeof ctx.getRendererStatistics !== "function") {
        console.warn("[CesiumDebug] Cloud statistics are WebGPU-only");
        return null;
      }
      if (typeof enableCpuTiming === "boolean") {
        const stagesOwner = ctx._cloudCache?.cpuStages;
        if (!stagesOwner) {
          console.warn(
            "[CesiumDebug] Cloud renderer has not run yet — enable clouds and render a frame first",
          );
          return null;
        }
        stagesOwner.setEnabled(enableCpuTiming);
      }
      const clouds = ctx.getRendererStatistics().volumetricClouds;
      if (!clouds) {
        console.warn(
          "[CesiumDebug] No cloud statistics yet — enable the volumetric cloud deck and render a frame first",
        );
        return null;
      }
      if (clouds.error !== undefined) {
        console.error(`[CesiumDebug] Cloud statistics failed: ${clouds.error}`);
        return clouds;
      }
      console.table([
        {
          lane: "raymarch",
          size: `${clouds.raymarch.width}x${clouds.raymarch.height}`,
          pixels: clouds.raymarch.pixelsDispatched,
          detail: `maxSteps=${clouds.raymarch.maxSteps} lightSteps=${clouds.raymarch.lightSteps} halfRes=${clouds.raymarch.halfResActive}`,
        },
        {
          lane: "reconstruction",
          size: `${clouds.reconstruction.resolveWidth}x${clouds.reconstruction.resolveHeight}`,
          pixels: clouds.reconstruction.resolvePixels,
          detail: `accepted=${clouds.reconstruction.historyAccepted} rejected=${clouds.reconstruction.historyRejected} reset=${clouds.reconstruction.historyReset} gen=${clouds.reconstruction.lifetime.generation}`,
        },
        {
          // Zero attachment values are expected while the opt-in set is
          // disabled; they are not a missing measurement.
          // `cloudReconstructionAttachments()` reports the target contract.
          lane: "attachments",
          size: `${clouds.reconstruction.attachments.width}x${clouds.reconstruction.attachments.height}`,
          pixels: clouds.reconstruction.attachments.pixelsDispatched,
          detail: `produced=${clouds.reconstruction.attachments.produced} targets=${clouds.reconstruction.attachments.targetCount} gen=${clouds.reconstruction.attachments.generation} liveBytes=${clouds.reconstruction.attachments.liveBytes}`,
        },
        {
          lane: "shadow",
          size: `${clouds.shadow.size} / atlas ${clouds.shadow.cascadeSize}x${clouds.shadow.cascadeCount}`,
          pixels: clouds.shadow.size * clouds.shadow.size,
          detail: `passes=${clouds.shadow.passCount}`,
        },
        {
          lane: "weather",
          size: `${clouds.weather.liveBytes} B live`,
          pixels: clouds.weather.uploadBytes,
          detail: `hits=${clouds.weather.cacheHits} misses=${clouds.weather.cacheMisses} uploads=${clouds.weather.uploads}`,
        },
        {
          lane: "passes",
          size: `${clouds.passCount} this frame`,
          pixels: clouds.frames,
          detail: `culled=${clouds.culledFrames}`,
        },
      ]);
      if (clouds.cpu.enabled === true) {
        console.table(clouds.cpu.stages);
      } else {
        console.log(
          "[CesiumDebug] CPU stage timing is OFF (default). CesiumDebug.cloudStats(true) to enable.",
        );
      }
      if (clouds.gpu) {
        console.table({
          clouds: clouds.gpu.clouds,
          environment: clouds.gpu.environment,
        });
        if (clouds.gpu.clouds.cloudOverlapMs > 0) {
          console.warn(
            `[CesiumDebug] Cloud passes OVERLAPPED in GPU time by ${clouds.gpu.clouds.cloudOverlapMs.toFixed(4)} ms — ` +
              "the naive sum of their durations would double-count that span.",
          );
        }
      } else {
        console.log(
          "[CesiumDebug] No GPU timestamps yet — CesiumDebug.gpuPassCost(true), then render.",
        );
      }
      return clouds;
    },

    /**
     * Read or toggle the cloud reconstruction attachment set: front and
     * transmittance-weighted depth, screen-space velocity, and
     * depth-and-coverage moments.
     *
     * The set is off by default. While off, no attachment is allocated and
     * no producer pass is encoded, so cloud pixels and cost are unchanged.
     * With only attachment production enabled, the producer and counters
     * run but no consumer reads the set, leaving the composite unchanged.
     * `cloudReconstruction(true)` additionally enables march emission and
     * temporal-resolve consumption, which may change the output.
     *
     * Production requires the half-resolution march target and a
     * perspective, non-morphing frame. A tier with `renderResScale === 1`,
     * including cinematic quality or the `cloudQuality !== 64` escape
     * hatch, produces no attachments. Use `cloudVolumetricQuality` `"low"`
     * or `"medium"` to exercise the producer.
     *
     * Usage:
     *   CesiumDebug.cloudReconstructionAttachments()      // read
     *   CesiumDebug.cloudReconstructionAttachments(true)  // enable
     *
     * @param {boolean} [enabled] Omit to read; pass a boolean to set.
     * @returns {object|null} The attachment block of the cloud snapshot.
     */
    cloudReconstructionAttachments(enabled) {
      const ctx = scene._context;
      if (!ctx?.isWebGPU || typeof ctx.getRendererStatistics !== "function") {
        console.warn(
          "[CesiumDebug] Cloud reconstruction attachments are WebGPU-only",
        );
        return null;
      }
      const cache = ctx._cloudCache;
      if (!cache) {
        console.warn(
          "[CesiumDebug] Cloud renderer has not run yet — enable a VOLUMETRIC CloudCollection and render a frame first",
        );
        return null;
      }
      if (typeof enabled === "boolean") {
        cache.attachmentsEnabled = enabled;
        console.log(
          `[CesiumDebug] Cloud reconstruction attachments ${
            enabled ? "ENABLED" : "DISABLED"
          } — the composite is unchanged either way (no consumer until C13-10/12).`,
        );
      }
      const clouds = ctx.getRendererStatistics().volumetricClouds;
      const attachments = clouds?.reconstruction?.attachments;
      if (!attachments) {
        console.warn("[CesiumDebug] No cloud statistics yet — render a frame");
        return null;
      }
      console.table(attachments.contract);
      console.table([
        {
          produced: attachments.produced,
          size: `${attachments.width}x${attachments.height}`,
          pixels: attachments.pixelsDispatched,
          targets: attachments.targetCount,
          generation: attachments.generation,
          liveBytes: attachments.liveBytes,
        },
      ]);
      if (!attachments.produced && cache.attachmentsEnabled) {
        console.log(
          "[CesiumDebug] Enabled but not produced — the producer needs the half-res march target (cloudVolumetricQuality 'low'/'medium') and a perspective, non-morphing frame.",
        );
      }
      return attachments;
    },

    /**
     * Toggle march-emitted reconstruction and its temporal-resolve
     * consumer. This is a second switch above attachment production so the
     * produced-but-unconsumed control state remains available.
     *
     * When enabled, the half-resolution march writes depth from its own
     * per-sample accumulation, the attachment pass reads that target and
     * writes the remaining targets, and the temporal resolve validates
     * history against the set. The output may therefore change.
     *
     * Enabling also enables attachment production. Disabling leaves the
     * attachment set allocated so comparisons do not require reallocation
     * between legs.
     */
    cloudReconstruction(enabled) {
      const ctx = scene._context;
      if (!ctx?.isWebGPU || typeof ctx.getRendererStatistics !== "function") {
        console.warn("[CesiumDebug] Cloud reconstruction is WebGPU-only");
        return null;
      }
      const cache = ctx._cloudCache;
      if (!cache) {
        console.warn(
          "[CesiumDebug] Cloud renderer has not run yet — enable a VOLUMETRIC CloudCollection and render a frame first",
        );
        return null;
      }
      if (typeof enabled === "boolean") {
        cache.reconstructionEnabled = enabled;
        if (enabled) {
          cache.attachmentsEnabled = true;
        }
        console.log(
          `[CesiumDebug] Cloud march-emitted reconstruction ${
            enabled ? "ENABLED" : "DISABLED"
          } — when enabled the march writes the depth attachment and the temporal resolve reads the set, so the composite MAY differ (C13-10).`,
        );
      }
      const clouds = ctx.getRendererStatistics().volumetricClouds;
      const emission = clouds?.reconstruction?.emission;
      if (!emission) {
        console.warn("[CesiumDebug] No cloud statistics yet — render a frame");
        return null;
      }
      console.table([
        {
          requested: emission.requested,
          emitted: emission.emitted,
          consumed: emission.consumed,
          producerTargets: emission.producerTargets,
          attachmentsProduced: clouds.reconstruction.attachments.produced,
        },
      ]);
      if (emission.requested && !emission.emitted) {
        console.log(
          "[CesiumDebug] Requested but not emitted — the variant needs the attachment set produced this frame (half-res tier, perspective, non-morphing) and both variant pipelines built.",
        );
      }
      if (emission.emitted && !emission.consumed) {
        console.log(
          "[CesiumDebug] Emitted but not consumed — the consuming resolve additionally needs a temporal tier (cloudVolumetricQuality 'low'/'medium'); a cinematic tier marches without history.",
        );
      }
      return emission;
    },

    /**
     * Sample canvas pixels at key locations to check if anything renders.
     */
    canvasPixels() {
      const canvas = scene.canvas;
      if (!canvas) {
        console.warn("[CesiumDebug] No canvas");
        return;
      }
      const tmp = document.createElement("canvas");
      tmp.width = canvas.width;
      tmp.height = canvas.height;
      const c = tmp.getContext("2d");
      c.drawImage(canvas, 0, 0);

      const points = [
        ["center", canvas.width / 2, canvas.height / 2],
        ["top-left", 100, 100],
        ["top-right", canvas.width - 100, 100],
        ["bottom-center", canvas.width / 2, canvas.height - 100],
        ["quarter", canvas.width / 4, canvas.height / 4],
      ];

      let nonBlack = 0;
      const fullData = c.getImageData(0, 0, canvas.width, canvas.height).data;
      for (let i = 0; i < fullData.length; i += 4) {
        if (fullData[i] > 0 || fullData[i + 1] > 0 || fullData[i + 2] > 0) {
          nonBlack++;
        }
      }

      const samples = {};
      for (const [name, x, y] of points) {
        const d = c.getImageData(x, y, 1, 1).data;
        samples[name] = `rgba(${d[0]}, ${d[1]}, ${d[2]}, ${d[3]})`;
      }

      const result = {
        canvasSize: `${canvas.width}x${canvas.height}`,
        totalPixels: canvas.width * canvas.height,
        nonBlackPixels: nonBlack,
        coverage: `${((nonBlack / (canvas.width * canvas.height)) * 100).toFixed(2)}%`,
        samples,
      };
      console.table(result);
      console.table(samples);
      return result;
    },

    /**
     * Arm a four-tile imagery sample on the next false-to-true activation.
     * A WebGPU debug build logs the first four visible tile-command
     * preparations, including ready-layer, texture, and geometry state.
     * WebGL and pragma-stripped production builds do not consume the flag.
     */
    logImageryProbe() {
      scene.debugShowImageryProbe = true;
      scene.requestRender();
      console.log(
        "[CesiumDebug] Imagery probe armed — next 4 tile updates will dump to console",
      );
    },

    /**
     * Install (or remove) the {@link DebugTileImageryProvider} overlay.
     *
     * Each visible tile gets a rich label: L/X/Y, projection class,
     * tile rectangle (lat/lon corners in degrees), and a red border on
     * tiles that straddle the Web Mercator ±85.0511° limit (the
     * polar-reprojection tiles per `IMAGERY_PROJECTION.md` Path B).
     *
     * Usage:
     *   CesiumDebug.tileDebugOverlay();                     // install with defaults
     *   CesiumDebug.tileDebugOverlay({ colorByLevel: true }); // tint by LOD
     *   CesiumDebug.tileDebugOverlay(null);                 // remove
     *
     * @param {object|null} [options] Constructor options forwarded to
     *   `DebugTileImageryProvider`, or `null` to remove the overlay.
     */
    tileDebugOverlay(options) {
      // The installed layer reference lives on the scene so replacement is
      // idempotent and repeated calls cannot accumulate overlays.
      const tag = "_cesiumDebugTileOverlayLayer";
      const existing = scene[tag];
      if (existing) {
        scene.imageryLayers.remove(existing, true);
        scene[tag] = undefined;
      }
      if (options === null) {
        console.log("[CesiumDebug] tile-debug overlay removed");
        scene.requestRender();
        return;
      }
      // Dynamic import — the provider is in the engine package and is
      // exposed on `window.Cesium` once the dev viewer has loaded.
      const Ctor = (
        globalThis.Cesium ?? globalThis.viewer?.cesiumElement?.cesium
      )?.DebugTileImageryProvider;
      if (!Ctor) {
        console.warn(
          "[CesiumDebug] DebugTileImageryProvider not found on global Cesium; " +
            "build may not have it exported, or call this from a context " +
            "where Cesium is loaded.",
        );
        return;
      }
      const layer = scene.imageryLayers.addImageryProvider(
        new Ctor(options ?? {}),
      );
      scene[tag] = layer;
      scene.requestRender();
      console.log(
        "[CesiumDebug] tile-debug overlay installed. " +
          "Call CesiumDebug.tileDebugOverlay(null) to remove.",
      );
    },

    /**
     * Access the scene object directly.
     */
    get scene() {
      return scene;
    },

    /**
     * Access the context directly.
     */
    get context() {
      return scene._context;
    },

    /**
     * Access the WebGPU device directly (for advanced debugging).
     */
    get device() {
      return scene._context?._device;
    },
  };

  window.CesiumDebug = CesiumDebug;
  console.log(
    "%c[CesiumDebug] Debug tools loaded. Type CesiumDebug.help() for commands.",
    "color: #4CAF50; font-weight: bold",
  );
}

export default installCesiumDebug;
