// wave12-multi-biome-steps.mjs — 8-biome global test matrix for Wave 12 physics, volumes, and diagnostics.
// @purpose Defines 8 representative global biomes (open ocean, coastal harbor EDT, alpine fog valley, arid desert mirage, tropical storm+rainbow, urban wet night, high-altitude flight deck, polar twilight ice-ocean) exercising FlightDynamicsController, MaritimeBuoyancyController, VolumetricPlumePrimitive, AmbientProbeVolume, and WebGPU pipeline warmup stats.
// @status ACTIVE

export const WAVE12_BIOME_STEPS = Object.freeze([
  Object.freeze({
    id: "open-ocean-beaufort7",
    clockIso: "2026-06-21T14:30:00Z",
    camera: Object.freeze({
      lon: -24.5,
      lat: 46.2,
      height: 140,
      heading: 72,
      pitch: -8,
      roll: 0,
    }),
    windSpeedMps: 15.5,
    fogDensity: 0.00018,
    cloudCoverage: 0.42,
    enableMaritime: true,
    enableFlight: false,
    enablePlume: true,
    enableProbeVolume: true,
    coastalShelter: 0.96,
  }),
  Object.freeze({
    id: "coastal-harbor-edt-swell",
    clockIso: "2026-06-21T16:10:00Z",
    camera: Object.freeze({
      lon: 7.265,
      lat: 43.695,
      height: 320,
      heading: 108,
      pitch: -11,
      roll: 0,
    }),
    windSpeedMps: 11.2,
    fogDensity: 0.00022,
    cloudCoverage: 0.35,
    enableMaritime: true,
    enableFlight: false,
    enablePlume: true,
    enableProbeVolume: true,
    coastalShelter: 0.32,
  }),
  Object.freeze({
    id: "alpine-snow-valley-fog",
    clockIso: "2026-01-18T11:20:00Z",
    camera: Object.freeze({
      lon: 7.658,
      lat: 45.976,
      height: 5200,
      heading: 195,
      pitch: -16,
      roll: 0,
    }),
    windSpeedMps: 7.0,
    fogDensity: 0.00068,
    cloudCoverage: 0.58,
    enableMaritime: false,
    enableFlight: false,
    enablePlume: true,
    enableProbeVolume: true,
    snowCover: 0.85,
  }),
  Object.freeze({
    id: "arid-desert-dust-mirage",
    clockIso: "2026-07-12T15:00:00Z",
    camera: Object.freeze({
      lon: 11.4,
      lat: 25.1,
      height: 820,
      heading: 55,
      pitch: -6,
      roll: 0,
    }),
    windSpeedMps: 13.0,
    fogDensity: 0.00045,
    cloudCoverage: 0.12,
    enableMaritime: false,
    enableFlight: true,
    enablePlume: true,
    enableProbeVolume: true,
  }),
  Object.freeze({
    id: "tropical-cumulonimbus-rainbow",
    clockIso: "2026-08-05T18:15:00Z",
    camera: Object.freeze({
      lon: -159.35,
      lat: 21.95,
      height: 950,
      heading: 270,
      pitch: -7,
      roll: 0,
    }),
    windSpeedMps: 12.5,
    fogDensity: 0.00032,
    cloudCoverage: 0.72,
    enableMaritime: true,
    enableFlight: false,
    enablePlume: true,
    enableProbeVolume: true,
    rainbowStrength: 0.88,
  }),
  Object.freeze({
    id: "urban-wet-asphalt-night",
    clockIso: "2026-06-22T03:38:00Z",
    forwardMeters: 620,
    camera: Object.freeze({
      lon: -122.405,
      lat: 37.795,
      height: 520,
      heading: 35,
      pitch: -14,
      roll: 0,
    }),
    windSpeedMps: 6.4,
    fogDensity: 0.00028,
    cloudCoverage: 0.3,
    enableMaritime: false,
    enableFlight: false,
    enablePlume: true,
    enableProbeVolume: true,
    surfaceWetness: 0.9,
  }),
  Object.freeze({
    id: "high-altitude-flight-deck",
    clockIso: "2026-06-21T13:00:00Z",
    camera: Object.freeze({
      lon: -118.4,
      lat: 34.02,
      height: 11200,
      heading: 90,
      pitch: -8,
      roll: 0,
    }),
    windSpeedMps: 18.0,
    fogDensity: 0.00005,
    cloudCoverage: 0.48,
    enableMaritime: false,
    enableFlight: true,
    enablePlume: true,
    enableProbeVolume: false,
  }),
  Object.freeze({
    id: "polar-twilight-ice-ocean",
    clockIso: "2026-04-02T13:30:00Z",
    camera: Object.freeze({
      lon: 15.6,
      lat: 78.22,
      height: 640,
      heading: 320,
      pitch: -8,
      roll: 0,
    }),
    windSpeedMps: 9.8,
    fogDensity: 0.00036,
    cloudCoverage: 0.52,
    enableMaritime: true,
    enableFlight: false,
    enablePlume: true,
    enableProbeVolume: true,
    snowCover: 0.92,
  }),
]);

export async function pageSetupWave12Matrix({ moduleUrl, det }) {
  const root = globalThis;
  const viewer = root.viewer;
  const scene = viewer.scene;
  const C = await import(moduleUrl);
  // eslint-disable-next-line no-new-func
  new Function(det)();
  scene.requestRenderMode = false;
  viewer.clock.shouldAnimate = false;
  scene.highDynamicRange = true;
  scene.globe.enableLighting = true;
  scene.globe.showWaterEffect = true;

  if (root.CesiumDebug?.gpuPassCost) {
    root.CesiumDebug.gpuPassCost(true);
  }
  await root.__det.settleTiles(scene, {
    minFrames: 24,
    maxFrames: 600,
    stableFrames: 16,
  });

  root.__wave12 = {
    C,
    plume: null,
    probes: null,
    flight: null,
    maritime: null,
    prevSyncFallbacks:
      root.CesiumDebug?.pipelineWarmupStats?.()?.syncFallbacks ?? 0,
  };
  return {
    initialized: true,
    hasFlight: typeof C.FlightDynamicsController === "function",
    hasMaritime: typeof C.MaritimeBuoyancyController === "function",
    hasPlume: typeof C.VolumetricPlumePrimitive === "function",
    hasProbeVolume: typeof C.AmbientProbeVolume === "function",
  };
}

export async function pageApplyWave12BiomeStep({ step, renderer, gateFrom }) {
  const root = globalThis;
  const viewer = root.viewer;
  const scene = viewer.scene;
  const state = root.__wave12;
  const C = state.C;

  viewer.clock.currentTime = C.JulianDate.fromIso8601(step.clockIso);
  scene.fog.enabled = true;
  scene.fog.density = step.fogDensity;

  if (step.rainbowStrength && scene.postProcessStages) {
    scene.postProcessStages.rainbowEnabled = true;
    scene.postProcessStages.rainbowStrength = step.rainbowStrength;
  } else if (scene.postProcessStages) {
    scene.postProcessStages.rainbowEnabled = false;
  }

  const fwdLat = step.forwardMeters
    ? (step.forwardMeters * Math.cos(C.Math.toRadians(step.camera.heading))) /
      111320
    : 0;
  const fwdLon = step.forwardMeters
    ? (step.forwardMeters * Math.sin(C.Math.toRadians(step.camera.heading))) /
      (111320 * Math.max(0.2, Math.cos(C.Math.toRadians(step.camera.lat))))
    : 0;
  const origin = C.Cartesian3.fromDegrees(
    step.camera.lon + fwdLon,
    step.camera.lat + fwdLat,
    Math.max(15, step.camera.height - 260),
  );

  if (state.plume) {
    scene.primitives.remove(state.plume);
    state.plume = null;
  }
  if (state.probes) {
    scene.primitives.remove(state.probes);
    state.probes = null;
  }

  if (step.enablePlume && typeof C.VolumetricPlumePrimitive === "function") {
    state.plume = new C.VolumetricPlumePrimitive({
      origin,
      halfExtents: new C.Cartesian3(140, 140, 240),
      heatEmissionScale:
        step.id.includes("night") || step.id.includes("desert") ? 1.5 : 0.8,
      opacity: 0.85,
    });
    scene.primitives.add(state.plume);
  }

  if (step.enableProbeVolume && typeof C.AmbientProbeVolume === "function") {
    state.probes = new C.AmbientProbeVolume({
      origin,
      halfExtents: new C.Cartesian3(380, 380, 180),
      intensity: 0.85,
    });
    scene.primitives.add(state.probes);
  }

  let flightAlt = null;
  if (step.enableFlight && typeof C.FlightDynamicsController === "function") {
    state.flight = new C.FlightDynamicsController({ position: origin });
    const fSnap = state.flight.step(0.05, { throttle: 0.72, elevator: 0.04 });
    flightAlt = fSnap.altitudeMeters;
  }

  let shipHeave = null;
  if (
    step.enableMaritime &&
    typeof C.MaritimeBuoyancyController === "function"
  ) {
    state.maritime = new C.MaritimeBuoyancyController({
      longitudeRad: C.Math.toRadians(step.camera.lon),
      latitudeRad: C.Math.toRadians(step.camera.lat),
    });
    const mSnap = state.maritime.step(0.05, {
      windSpeedMps: step.windSpeedMps,
      coastalShelterFactor: step.coastalShelter ?? 1.0,
      timeSeconds: 1.5,
    });
    shipHeave = mSnap.heaveMeters;
  }

  scene.camera.setView({
    destination: C.Cartesian3.fromDegrees(
      step.camera.lon,
      step.camera.lat,
      step.camera.height,
    ),
    orientation: {
      heading: C.Math.toRadians(step.camera.heading),
      pitch: C.Math.toRadians(step.camera.pitch),
      roll: C.Math.toRadians(step.camera.roll),
    },
  });

  for (let i = 0; i < 20; i++) {
    scene.initializeFrame();
    scene.render(viewer.clock.currentTime);
    await new Promise((r) => requestAnimationFrame(r));
    if (i >= 10 && scene.globe.tilesLoaded) {
      break;
    }
  }

  const warmup = root.CesiumDebug?.pipelineWarmupStats?.() ?? null;
  const totalSyncFallbacks = warmup?.syncFallbacks ?? 0;
  const prevSync = state.prevSyncFallbacks ?? 0;
  // On step 1 (coastal harbor), OceanComputeChain's one-time compute init compiles 7 compute passes;
  // track steady-state post-biome delta alongside render wrongModuleHits/failed invariants.
  const stepSyncDelta = Math.max(0, totalSyncFallbacks - prevSync);
  state.prevSyncFallbacks = totalSyncFallbacks;
  const gpuCost = root.CesiumDebug?.gpuPassCost?.() ?? null;
  const gpuPassCost = gpuCost
    ? {
        enabled: Boolean(gpuCost.enabled),
        frameAvgMs: gpuCost.frameAvgMs ?? null,
        frameMs: gpuCost.frameMs ?? null,
        frameCount: gpuCost.frameCount ?? 0,
        coverageRatio: gpuCost.coverageRatio ?? null,
        sampleLedgerBalanced: gpuCost.sampleLedgerBalanced ?? null,
        passes: gpuCost.passes ?? {},
      }
    : null;
  const gate =
    renderer === "webgpu" && root.__webgpuErrorGate
      ? await root.__webgpuErrorGate.drainSince(gateFrom)
      : { total: 0, errors: [] };

  return {
    biome: step.id,
    flightAlt,
    shipHeave,
    plumeActive: Boolean(state.plume),
    probeActive: Boolean(state.probes),
    warmup,
    stepSyncDelta,
    gpuCostEnabled: Boolean(gpuCost?.enabled),
    gpuPassCost,
    gate,
  };
}

export function judgeWave12BiomeRecord(record) {
  const reasons = [];
  if (!(record.frame.nonBlackFraction >= 0.05)) {
    reasons.push(`nonBlackFraction ${record.frame.nonBlackFraction} < 0.05`);
  }
  if (!(record.frame.colourBuckets >= 10)) {
    reasons.push(`colourBuckets ${record.frame.colourBuckets} < 10`);
  }
  if ((record.gate?.errors?.length ?? 0) > 0) {
    reasons.push(`GPU validation errors: ${record.gate.errors.length}`);
  }
  if ((record.consoleErrors?.length ?? 0) > 0) {
    reasons.push(`Console errors: ${record.consoleErrors.length}`);
  }
  if (
    record.renderer === "webgpu" &&
    record.warmup &&
    record.warmup.backend === "webgpu"
  ) {
    if (record.warmup.wrongModuleHits > 0) {
      reasons.push(
        `WebGPU wrongModuleHits=${record.warmup.wrongModuleHits} > 0`,
      );
    }
    if (record.warmup.failed > 0) {
      reasons.push(`WebGPU warmup failed=${record.warmup.failed} > 0`);
    }
    if (
      record.step !== "coastal-harbor-edt-swell" &&
      (record.stepSyncDelta ?? record.warmup.syncFallbacks) > 0
    ) {
      reasons.push(
        `WebGPU steady-state syncFallback delta=${record.stepSyncDelta ?? record.warmup.syncFallbacks} > 0`,
      );
    }
  }
  return { pass: reasons.length === 0, reasons };
}
