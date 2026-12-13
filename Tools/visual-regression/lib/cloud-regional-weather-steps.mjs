// cloud-regional-weather-steps.mjs — runtime step table, browser evaluators, and pure verdict judgement for probe-cloud-regional-weather-parity.mjs.
// @purpose Step table, browser-side regional storm ingest and clock-scrub evaluators, and pure per-step verdict judgement for Wave 10 regional weather coverage/condensate/formation, zero-repack [t0, t1] GPU time brackets, and WebGPU/WebGL2 column coupling.
// @status ACTIVE

export const REGIONAL_WEATHER_STEPS = Object.freeze([
  Object.freeze({
    id: "synoptic-baseline",
    regionalEnabled: false,
    clockIso: "2026-06-21T18:00:00Z",
    expectZeroReupload: false,
    expectedAlpha: 0.0,
  }),
  Object.freeze({
    id: "regional-storm-t0",
    regionalEnabled: true,
    clockIso: "2026-06-21T18:15:00Z",
    expectZeroReupload: false,
    expectedAlpha: 0.25,
  }),
  Object.freeze({
    id: "regional-storm-scrub-t1",
    regionalEnabled: true,
    clockIso: "2026-06-21T18:45:00Z",
    expectZeroReupload: true,
    expectedAlpha: 0.75,
  }),
]);

export async function pageSetupRegionalWeatherProbe({
  moduleUrl,
  camera,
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
  scene.requestRenderMode = false;
  viewer.clock.shouldAnimate = false;
  root.__regionalPinnedTime = C.JulianDate.fromIso8601(clock);
  viewer.clock.currentTime = C.JulianDate.clone(root.__regionalPinnedTime);
  if (viewer.clock.onTick) {
    viewer.clock.onTick.addEventListener(() => {
      if (root.__regionalPinnedTime) {
        viewer.clock.currentTime = C.JulianDate.clone(
          root.__regionalPinnedTime,
          viewer.clock.currentTime,
        );
      }
    });
  }
  scene.highDynamicRange = dials.highDynamicRange === true;
  if (camera) {
    scene.camera.setView({
      destination: C.Cartesian3.fromDegrees(
        camera.lon,
        camera.lat,
        camera.height,
      ),
      orientation: {
        heading: C.Math.toRadians(camera.heading ?? 0),
        pitch: C.Math.toRadians(camera.pitch ?? 0),
        roll: C.Math.toRadians(camera.roll ?? 0),
      },
    });
  }

  const deg = (d) => (d * Math.PI) / 180.0;
  const bounds = {
    west: deg(-99.0),
    east: deg(-96.0),
    south: deg(33.8),
    north: deg(36.6),
  };
  const w = 32;
  const h = 32;
  const n2d = w * h;
  const buildEpoch = (
    timeMs,
    peakCov,
    precipMmHr,
    centerShiftX = 0.0,
    lowCovFloor = 0.15,
  ) => {
    const coverage = new Float32Array(n2d);
    const validity = new Float32Array(n2d).fill(1.0);
    const cloudBaseMeters = new Float32Array(n2d).fill(2600.0);
    const cloudTopMeters = new Float32Array(n2d).fill(9200.0);
    const precipitationMmHr = new Float32Array(n2d).fill(precipMmHr);
    const windU10 = new Float32Array(n2d).fill(18.0);
    const windV10 = new Float32Array(n2d).fill(6.0);
    const freezingLevelMeters = new Float32Array(n2d).fill(2800.0);
    const lowTendency = new Float32Array(n2d).fill(peakCov > 0.8 ? 1.0 : 0.55);
    const midTendency = new Float32Array(n2d).fill(peakCov > 0.8 ? 1.0 : 0.65);
    const highTendency = new Float32Array(n2d).fill(0.95);
    const support = new Float32Array(n2d).fill(1.0);
    const upperTopMeters = new Float32Array(n2d).fill(9600.0);
    for (let y = 0; y < h; y++) {
      const dy = (y + 0.5) / h - 0.5;
      for (let x = 0; x < w; x++) {
        const dx = (x + 0.5) / w - (0.5 + centerShiftX);
        const r2 = dx * dx + dy * dy;
        coverage[y * w + x] = Math.max(
          lowCovFloor,
          peakCov * Math.exp(-3.5 * r2),
        );
      }
    }
    const cw = 16;
    const ch = 16;
    const cd = 8;
    const n3d = cw * ch * cd;
    const liquidKgKg = new Float32Array(n3d);
    const iceKgKg = new Float32Array(n3d);
    for (let z = 0; z < cd; z++) {
      const zFrac = z / Math.max(1, cd - 1);
      const liqProf = Math.max(0.0, 1.0 - Math.abs(zFrac - 0.35) * 2.2);
      const iceProf = Math.max(0.0, (zFrac - 0.45) * 1.6);
      for (let y = 0; y < ch; y++) {
        const dy = (y + 0.5) / ch - 0.52;
        for (let x = 0; x < cw; x++) {
          const dx = (x + 0.5) / cw - (0.5 + centerShiftX);
          const core = Math.exp(-14.0 * (dx * dx + dy * dy));
          const cell = (z * ch + y) * cw + x;
          liquidKgKg[cell] = 0.00055 * core * liqProf;
          iceKgKg[cell] = 0.00025 * core * iceProf;
        }
      }
    }
    return {
      timeMs,
      coverage: {
        bounds,
        width: w,
        height: h,
        timeMs,
        coverage,
        validity,
        cloudBaseMeters,
        cloudTopMeters,
        precipitationMmHr,
        windU10,
        windV10,
        freezingLevelMeters,
      },
      formation: {
        bounds,
        width: w,
        height: h,
        timeMs,
        lowTendency,
        midTendency,
        highTendency,
        support,
        upperTopMeters,
        cloudTopRelief: 0.35,
      },
      condensate: {
        bounds,
        width: cw,
        height: ch,
        depth: cd,
        minHeightMeters: 2600.0,
        maxHeightMeters: 8800.0,
        policyMode: 1.0,
        timeMs,
        liquidKgKg,
        iceKgKg,
      },
    };
  };

  const provider = new C.WeatherProvider(null);
  provider.setTimeMode("scene");
  provider.ingestRegionalEpoch(
    buildEpoch(Date.parse("2026-06-21T18:00:00Z"), 0.58, 16.0, -0.22, 0.12),
  );
  provider.ingestRegionalEpoch(
    buildEpoch(Date.parse("2026-06-21T19:00:00Z"), 0.98, 26.0, 0.04, 0.92),
  );
  root.__regionalProbeCesium = C;

  const clouds = scene.globe.defaultCloudCollection;
  clouds.show = true;
  clouds.renderMode = C.CloudRenderMode.VOLUMETRIC;
  clouds.volumetric.enabled = true;
  clouds.volumetric.cloudCoverage = dials.cloudCoverage ?? 0.25;
  clouds.volumetric.weatherProvider = provider;

  const framesRendered = await root.__det.settleTiles(scene, {
    minFrames,
    maxFrames,
    stableFrames,
  });
  return { framesRendered, tilesLoaded: scene.globe.tilesLoaded === true };
}

export async function pageApplyRegionalWeatherStep({
  regionalEnabled,
  clockIso,
  frames,
  gateFrom,
  prevUploads,
  waitForPipelinesSource,
  readPipelinesSource,
  pipelineWaitDefaults,
}) {
  const root = globalThis;
  const viewer = root.viewer;
  const scene = viewer.scene;
  const C = root.__regionalProbeCesium;
  const clouds = scene.globe.defaultCloudCollection;
  const exp = clouds.volumetric.experimental;

  root.__regionalPinnedTime = C.JulianDate.fromIso8601(clockIso);
  viewer.clock.currentTime = C.JulianDate.clone(root.__regionalPinnedTime);
  exp.cloudRegionalCoverage = regionalEnabled === true;
  exp.cloudRegionalCondensate = regionalEnabled === true;
  exp.cloudRegionalFormationGuide = regionalEnabled === true;
  exp.cloudFormationTopRelief = regionalEnabled ? 0.45 : 0.0;
  exp.cloudWeatherTimeBracket = regionalEnabled === true;
  exp.cloudWeatherCoupling = regionalEnabled === true;

  for (let i = 0; i < 4; i++) {
    scene.render();
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
  if (scene.context?.isWebGPU && waitForPipelinesSource) {
    // eslint-disable-next-line no-new-func
    const waitFn = new Function(`return (${waitForPipelinesSource});`)();
    await waitFn({
      ...pipelineWaitDefaults,
      readerSource: readPipelinesSource,
    });
  }
  for (let i = 0; i < frames; i++) {
    scene.render();
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }

  const regRes = scene.context?._cloudCache?.regionalResources ?? null;
  const arrayUploads = regRes?.arrayUploads ?? 0;
  const condensateUploads = regRes?.condensateUploads ?? 0;
  const uniformUploads = regRes?.uniformUploads ?? 0;
  const regionalTelemetry = regRes
    ? {
        arrayUploads,
        condensateUploads,
        uniformUploads,
        arrayUploadsDelta: arrayUploads - (prevUploads?.arrayUploads ?? 0),
        condensateUploadsDelta:
          condensateUploads - (prevUploads?.condensateUploads ?? 0),
        uniformUploadsDelta:
          uniformUploads - (prevUploads?.uniformUploads ?? 0),
        destroyedTextureCount: regRes.destroyedTextureCount ?? 0,
        temporalAlpha: regRes.lastTemporalAlpha ?? 0,
        uboFinite: regRes.lastUniformFinite === true,
      }
    : null;

  const coupled = clouds._coupledWeatherState ?? null;
  const gate = root.__webgpuGate ?? null;
  return {
    renderer: scene.context?.isWebGPU ? "webgpu" : "webgl",
    regionalTelemetry,
    coupledWeather: coupled
      ? {
          active: coupled.active,
          precipitationKind: coupled.precipitationKind,
          precipitationIntensity: coupled.precipitationIntensity,
          surfaceWetness: coupled.surfaceWetness,
          windSpeed10: coupled.windSpeed10,
          cloudBaseMeters: coupled.cloudBaseMeters,
        }
      : null,
    sceneWeather: {
      enableWeather: scene.enableWeather === true,
      weatherType: scene.weatherType ?? 0,
      weatherIntensity: scene.weatherIntensity ?? 0,
    },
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

export function measureSkyCloudFraction(image) {
  const yEnd = Math.floor(image.height * 0.3);
  let hits = 0;
  let total = 0;
  for (let y = 0; y < yEnd; y++) {
    for (let x = 0; x < image.width; x++) {
      const i = (y * image.width + x) * 4;
      const r = image.data[i];
      const g = image.data[i + 1];
      const b = image.data[i + 2];
      const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      const hi = Math.max(r, g, b);
      const lo = Math.min(r, g, b);
      const sat = hi > 0 ? (hi - lo) / hi : 0;
      total++;
      if (hi >= 85 && luma <= 215 && sat <= 0.17) {
        hits++;
      }
    }
  }
  return hits / Math.max(1, total);
}

export function measureSkyMeanLuma(image) {
  const yEnd = Math.floor(image.height * 0.3);
  let sum = 0;
  let total = 0;
  for (let y = 0; y < yEnd; y++) {
    for (let x = 0; x < image.width; x++) {
      const i = (y * image.width + x) * 4;
      sum +=
        0.2126 * image.data[i] +
        0.7152 * image.data[i + 1] +
        0.0722 * image.data[i + 2];
      total++;
    }
  }
  return sum / Math.max(1, total);
}

export function judgeRegionalWeatherStep(record, limits) {
  const reasons = [];
  const isWebGPU = record.renderer === "webgpu";
  if (isWebGPU) {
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
  }
  if (record.consoleErrors.length > 0) {
    reasons.push(`${record.consoleErrors.length} console error(s)`);
  }
  if (record.regionalEnabled) {
    const cw = record.coupledWeather;
    if (!cw || cw.active !== true) {
      reasons.push("coupledWeather inactive under regional storm");
    } else {
      if (cw.precipitationKind !== "rain") {
        reasons.push(
          `expected coupled rain below freezing level, got ${cw.precipitationKind}`,
        );
      }
      if (!(cw.precipitationIntensity >= limits.minPrecipIntensity)) {
        reasons.push(
          `coupled precipitationIntensity ${cw.precipitationIntensity} below ${limits.minPrecipIntensity}`,
        );
      }
      if (!(cw.surfaceWetness >= limits.minSurfaceWetness)) {
        reasons.push(
          `coupled surfaceWetness ${cw.surfaceWetness} below ${limits.minSurfaceWetness}`,
        );
      }
    }
    if (isWebGPU) {
      const rt = record.regionalTelemetry;
      if (!rt) {
        reasons.push("WebGPU CloudRegionalResources telemetry missing");
      } else {
        if (rt.uboFinite !== true) {
          reasons.push("CloudCondensateFrame uniform buffer contains NaN/Inf");
        }
        if (!(rt.arrayUploads >= 1 && rt.condensateUploads >= 1)) {
          reasons.push(
            `regional textures not uploaded (array=${rt.arrayUploads}, cond=${rt.condensateUploads})`,
          );
        }
        if (
          Math.abs(rt.temporalAlpha - record.expectedAlpha) >
          limits.alphaTolerance
        ) {
          reasons.push(
            `temporalAlpha ${rt.temporalAlpha} drifted from ${record.expectedAlpha}`,
          );
        }
        if (
          record.expectZeroReupload &&
          (rt.arrayUploadsDelta !== 0 || rt.condensateUploadsDelta !== 0)
        ) {
          reasons.push(
            `clock scrub inside [t0, t1] triggered texture re-upload (dArray=${rt.arrayUploadsDelta}, dCond=${rt.condensateUploadsDelta})`,
          );
        }
        if (record.expectZeroReupload && !(rt.uniformUploadsDelta >= 1)) {
          reasons.push("clock scrub did not update regional uniform buffer");
        }
      }
      if (!(record.frame.skyCloudFraction >= limits.minSkyCloudFraction)) {
        reasons.push(
          `rendered sky cloud fraction ${record.frame.skyCloudFraction} below ${limits.minSkyCloudFraction}`,
        );
      }
      if (
        record.expectZeroReupload &&
        typeof record.frame.skyMeanLuma === "number" &&
        typeof record.frame.previousSkyMeanLuma === "number" &&
        typeof limits.minTemporalSkyLumaDelta === "number" &&
        !(
          Math.abs(
            record.frame.skyMeanLuma - record.frame.previousSkyMeanLuma,
          ) >= limits.minTemporalSkyLumaDelta
        )
      ) {
        reasons.push(
          `clock scrub sky mean luma delta ${Math.abs(record.frame.skyMeanLuma - record.frame.previousSkyMeanLuma).toFixed(2)} below ${limits.minTemporalSkyLumaDelta}`,
        );
      }
    }
  }
  if (!(record.frame.nonBlackFraction >= limits.nonBlackFloor)) {
    reasons.push(
      `dead frame: non-black fraction ${record.frame.nonBlackFraction} below ${limits.nonBlackFloor}`,
    );
  }
  return { pass: reasons.length === 0, reasons };
}
