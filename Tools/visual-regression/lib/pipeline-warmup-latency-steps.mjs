// pipeline-warmup-latency-steps.mjs — runtime steps, page evaluators, and pure verdict judgement for probe-pipeline-warmup-latency.mjs.
// @purpose Step table, browser-side dial/step evaluators, and pure per-step verdict judgement for WebGPUPostProcessFrameGraph dead-pass culling, 5-axis transient pooling, and CesiumDebug.pipelineWarmupStats() telemetry.
// @status ACTIVE

export const WARMUP_FRAMEGRAPH_STEPS = Object.freeze([
  Object.freeze({
    id: "hdr-tonemap-on",
    tonemapEnabled: true,
    expectCulledAutoExposure: false,
  }),
  Object.freeze({
    id: "tonemap-bypassed-ae-culled",
    tonemapEnabled: false,
    expectCulledAutoExposure: true,
  }),
  Object.freeze({
    id: "hdr-tonemap-restored",
    tonemapEnabled: true,
    expectCulledAutoExposure: false,
  }),
]);

export async function pageSetupWarmupProbe({
  moduleUrl,
  dials,
  clock,
  det,
  minFrames,
  maxFrames,
  stableFrames,
}) {
  const root = globalThis;
  const viewer = root.viewer;
  const scene = viewer.scene;
  const C = await import(moduleUrl);
  // eslint-disable-next-line no-new-func
  new Function(det)();
  root.__det.pinClock(C, viewer, scene, clock);
  scene.highDynamicRange = dials.highDynamicRange === true;
  if (scene.postProcessStages) {
    if (scene.postProcessStages.bloom) {
      scene.postProcessStages.bloom.enabled = dials.bloomEnabled === true;
    }
    if (scene.postProcessStages.fxaa) {
      scene.postProcessStages.fxaa.enabled = dials.fxaaEnabled === true;
    }
    scene.postProcessStages._autoExposureEnabled =
      dials.autoExposureEnabled === true;
  }
  const framesRendered = await root.__det.settleTiles(scene, {
    minFrames,
    maxFrames,
    stableFrames,
  });
  return { framesRendered, tilesLoaded: scene.globe.tilesLoaded === true };
}

export async function pageApplyWarmupStep({
  tonemapEnabled,
  frames,
  gateFrom,
}) {
  const root = globalThis;
  const scene = root.viewer.scene;
  scene.highDynamicRange = tonemapEnabled === true;
  if (scene.postProcessStages) {
    scene.postProcessStages._autoExposureEnabled = true;
    if (scene.postProcessStages.bloom) {
      scene.postProcessStages.bloom.enabled = true;
    }
    if (scene.postProcessStages.fxaa) {
      scene.postProcessStages.fxaa.enabled = true;
    }
  }
  for (let i = 0; i < frames; i++) {
    scene.render();
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
  const gate = root.__webgpuGate ?? null;
  const debug = root.CesiumDebug;
  const warmup =
    debug && typeof debug.pipelineWarmupStats === "function"
      ? debug.pipelineWarmupStats()
      : null;
  const postProcess =
    debug && typeof debug.postProcess === "function"
      ? debug.postProcess()
      : null;
  return {
    warmup,
    frameGraph: postProcess?.frameGraph ?? null,
    gate: gate
      ? {
          armed: gate.armedDevices,
          total: gate.errors.length,
          errors: gate.errors.slice(gateFrom),
          deviceLost: gate.deviceLost,
        }
      : null,
  };
}

export function judgeWarmupStep(record, limits) {
  const reasons = [];
  const gate = record.gate;
  if (!gate || !(gate.armed > 0)) {
    reasons.push("WebGPU error gate was not armed on any device");
  } else {
    if (gate.errors.length > 0) {
      reasons.push(`${gate.errors.length} uncaptured WebGPU error(s)`);
    }
    if (gate.deviceLost) {
      reasons.push(`device lost: ${gate.deviceLost}`);
    }
  }
  if (record.consoleErrors.length > 0) {
    reasons.push(`${record.consoleErrors.length} console error(s)`);
  }
  const wu = record.warmup;
  if (!wu || wu.backend !== "webgpu") {
    reasons.push("CesiumDebug.pipelineWarmupStats() missing WebGPU telemetry");
  } else {
    if (!(wu.compileCount >= limits.minCompileCount)) {
      reasons.push(
        `compileCount ${wu.compileCount} below ${limits.minCompileCount}`,
      );
    }
    if (wu.wrongModuleHits !== 0) {
      reasons.push(`wrongModuleHits ${wu.wrongModuleHits} !== 0`);
    }
    if (wu.failed !== 0) {
      reasons.push(`warmup failed count ${wu.failed} !== 0`);
    }
    if (!(
      wu.maxConcurrent >= 1 && wu.maxConcurrent <= limits.maxConcurrentCap
    )) {
      reasons.push(
        `maxConcurrent ${wu.maxConcurrent} outside [1, ${limits.maxConcurrentCap}]`,
      );
    }
    if (!(Number.isFinite(wu.compileMsP95) && wu.compileMsP95 >= 0)) {
      reasons.push(`invalid compileMsP95: ${wu.compileMsP95}`);
    }
  }
  const fg = record.frameGraph;
  if (!fg) {
    reasons.push("CesiumDebug.postProcess().frameGraph missing");
  } else {
    if (!(
      fg.poolAllocatedTextures >= 2 &&
      fg.poolAllocatedTextures <= limits.maxPoolTextures
    )) {
      reasons.push(
        `poolAllocatedTextures ${fg.poolAllocatedTextures} outside [2, ${limits.maxPoolTextures}]`,
      );
    }
    const expectsCull = record.expectCulledAutoExposure === true;
    if (expectsCull && !(fg.lastCulledPasses >= 1)) {
      reasons.push(
        `expected AutoExposure dead-pass culling >= 1 when Tonemap bypassed, got ${fg.lastCulledPasses}`,
      );
    }
    if (!expectsCull && fg.lastCulledPasses !== 0) {
      reasons.push(
        `expected 0 culled passes when Tonemap active, got ${fg.lastCulledPasses}`,
      );
    }
  }
  if (!(record.frame.nonBlackFraction >= limits.nonBlackFloor)) {
    reasons.push(
      `dead frame: non-black fraction ${record.frame.nonBlackFraction} below ${limits.nonBlackFloor}`,
    );
  }
  return { pass: reasons.length === 0, reasons };
}
