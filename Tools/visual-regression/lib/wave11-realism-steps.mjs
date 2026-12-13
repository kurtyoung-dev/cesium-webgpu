// wave11-realism-steps.mjs — runtime step table, browser evaluators, and pure verdict judgement for probe-wave11-realism-parity.mjs.
// @purpose Defines the 3-step day/dusk/3D-Tiles realism matrix (LocalTone, Oklab GradeLut, AiryRainbow, LensRain, BlackMarble SkyGlow, SurfaceTrack clipmap, 3D Tiles/Model photogrammetry delighting & night beacons, coastal water) across WebGPU and WebGL2.
// @status ACTIVE

export const WAVE11_REALISM_STEPS = Object.freeze([
  Object.freeze({
    id: "day-realism-optics",
    clockIso: "2026-06-21T15:50:00Z",
    snowCover: 0.68,
    surfaceWetness: 0.85,
    rainbowStrength: 0.85,
    localTone: true,
    gradeLut: true,
    airyRainbow: true,
    lensRain: false,
    skyGlow: false,
    surfaceTracks: true,
    nightCityEmission: false,
    requireTileset: false,
  }),
  Object.freeze({
    id: "dusk-skyglow-lensrain",
    clockIso: "2026-06-21T20:45:00Z",
    snowCover: 0.45,
    surfaceWetness: 0.92,
    rainbowStrength: 0.0,
    localTone: true,
    gradeLut: true,
    airyRainbow: false,
    lensRain: true,
    skyGlow: true,
    surfaceTracks: true,
    nightCityEmission: true,
    requireTileset: false,
  }),
  Object.freeze({
    id: "photogrammetry-3dtiles-dusk",
    clockIso: "2026-06-21T00:45:00Z",
    cameraOverride: Object.freeze({
      lon: -75.5992,
      lat: 40.03893,
      height: 138,
      heading: 90,
      pitch: -11,
      roll: 0,
    }),
    snowCover: 0.25,
    surfaceWetness: 0.75,
    rainbowStrength: 0.0,
    localTone: true,
    gradeLut: true,
    airyRainbow: false,
    lensRain: false,
    skyGlow: true,
    surfaceTracks: true,
    nightCityEmission: true,
    requireTileset: true,
  }),
]);

export async function pageSetupWave11Realism({
  moduleUrl,
  camera,
  dials,
  clock,
  det,
  minFrames,
  maxFrames,
}) {
  const root = globalThis;
  const viewer = root.viewer;
  const scene = viewer.scene;
  const C = await import(moduleUrl);
  // eslint-disable-next-line no-new-func
  new Function(det)();
  scene.requestRenderMode = false;
  viewer.clock.shouldAnimate = false;
  root.__wave11PinnedTime = C.JulianDate.fromIso8601(clock);
  viewer.clock.currentTime = C.JulianDate.clone(root.__wave11PinnedTime);
  if (viewer.clock.onTick) {
    viewer.clock.onTick.addEventListener(() => {
      if (root.__wave11PinnedTime) {
        viewer.clock.currentTime = C.JulianDate.clone(
          root.__wave11PinnedTime,
          viewer.clock.currentTime,
        );
      }
    });
  }
  scene.highDynamicRange = dials.highDynamicRange === true;
  scene.globe.enableLighting = dials.enableLighting === true;
  scene.globe.showWaterEffect = dials.showWaterEffect === true;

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

  // Load real local PA 3D Tileset at native region coords (shown in 3D Tiles step) and photogrammetry mesh at Nice
  if (!root.__wave11Tileset) {
    try {
      const ts = await C.Cesium3DTileset.fromUrl(
        "/Apps/SampleData/Cesium3DTiles/Classification/Photogrammetry/tileset.json",
        { delightPhotogrammetry: true, nightCityEmission: false },
      );
      ts.show = false;
      await ts.readyPromise?.catch?.(() => {});
      scene.primitives.add(ts);
      root.__wave11Tileset = ts;
    } catch {
      root.__wave11Tileset = null;
    }
  }
  if (
    !root.__wave11PhotomeshModel &&
    typeof C.Model?.fromGltfAsync === "function"
  ) {
    try {
      const mPos = C.Cartesian3.fromDegrees(7.2695, 43.6944, 60.0);
      const mMat = C.Transforms.eastNorthUpToFixedFrame(mPos);
      const model = await C.Model.fromGltfAsync({
        url: "/Apps/SampleData/models/ParcLeadMine/ParcLeadMine.glb",
        modelMatrix: mMat,
        scale: 3.5,
      });
      model.delightPhotogrammetry = true;
      model.wallSunRelight = true;
      model.nightCityEmission = false;
      scene.primitives.add(model);
      root.__wave11PhotomeshModel = model;
    } catch {
      root.__wave11PhotomeshModel = null;
    }
  }

  // Stage WebGL2 library stages upfront (inactive until enabled by step)
  const lib = C.PostProcessStageLibrary;
  if (lib && scene.postProcessStages && !root.__wave11GlStages) {
    const stages = {};
    if (typeof lib.createLocalToneStage === "function") {
      stages.localTone = lib.createLocalToneStage({ contrast: 0.65 });
      stages.localTone.enabled = false;
      scene.postProcessStages.add(stages.localTone);
    }
    if (typeof lib.createGradeLutStage === "function") {
      stages.gradeLut = lib.createGradeLutStage({
        intensity: 0.85,
        contrast: 1.12,
        saturation: 1.1,
      });
      stages.gradeLut.enabled = false;
      scene.postProcessStages.add(stages.gradeLut);
    }
    if (typeof lib.createAiryRainbowStage === "function") {
      stages.airyRainbow = lib.createAiryRainbowStage({
        intensity: 0.9,
        scene,
      });
      stages.airyRainbow.enabled = false;
      scene.postProcessStages.add(stages.airyRainbow);
    }
    if (typeof lib.createLensRainStage === "function") {
      stages.lensRain = lib.createLensRainStage({ intensity: 0.8 });
      stages.lensRain.enabled = false;
      scene.postProcessStages.add(stages.lensRain);
    }
    if (typeof lib.createBlackMarbleSkyGlowStage === "function") {
      const center = C.Cartesian3.fromDegrees(7.32, 43.69, 25.0);
      stages.skyGlow = lib.createBlackMarbleSkyGlowStage({
        nightFactor: 0.9,
        intensity: 1.2,
        contributor0: new C.Cartesian4(
          center.x - scene.camera.positionWC.x,
          center.y - scene.camera.positionWC.y,
          center.z - scene.camera.positionWC.z,
          2.8,
        ),
      });
      stages.skyGlow.enabled = false;
      scene.postProcessStages.add(stages.skyGlow);
    }
    if (typeof lib.createSurfaceTrackStage === "function") {
      stages.surfaceTrack = lib.createSurfaceTrackStage({
        strength: 1.0,
        stamp0: new C.Cartesian4(160, 15, 0.25, 14.0),
        stamp1: new C.Cartesian4(200, -10, 0.25, 14.0),
      });
      stages.surfaceTrack.enabled = false;
      scene.postProcessStages.add(stages.surfaceTrack);
    }
    root.__wave11GlStages = stages;
  }

  for (let i = 0; i < Math.max(48, minFrames); i++) {
    scene.render(viewer.clock.currentTime);
    await new Promise((resolve) => requestAnimationFrame(resolve));
    const modelReady =
      !root.__wave11PhotomeshModel ||
      Boolean(root.__wave11PhotomeshModel.ready);
    if (i > 20 && scene.globe.tilesLoaded && modelReady && maxFrames > 0) {
      break;
    }
  }
  return {
    tilesLoaded: Boolean(scene.globe.tilesLoaded),
    modelReady: Boolean(root.__wave11PhotomeshModel?.ready),
    delitTextureCount: Number(
      root.__wave11PhotomeshModel?._delitTextureCount ?? 0,
    ),
    renderer: scene.context?.isWebGPU ? "webgpu" : "webgl",
    webglStagesCount: Object.keys(root.__wave11GlStages ?? {}).length,
  };
}

export async function pageApplyWave11RealismStep({
  moduleUrl,
  step,
  renderer,
  gateFrom,
}) {
  const root = globalThis;
  const viewer = root.viewer;
  const scene = viewer.scene;
  const C = await import(moduleUrl);

  root.__wave11PinnedTime = C.JulianDate.fromIso8601(step.clockIso);
  viewer.clock.currentTime = C.JulianDate.clone(root.__wave11PinnedTime);
  if (step.cameraOverride) {
    scene.camera.setView({
      destination: C.Cartesian3.fromDegrees(
        step.cameraOverride.lon,
        step.cameraOverride.lat,
        step.cameraOverride.height,
      ),
      orientation: {
        heading: C.Math.toRadians(step.cameraOverride.heading ?? 0),
        pitch: C.Math.toRadians(step.cameraOverride.pitch ?? 0),
        roll: C.Math.toRadians(step.cameraOverride.roll ?? 0),
      },
    });
  }

  scene.globe.snowCover = step.snowCover;
  scene.globe.surfaceWetness = step.surfaceWetness;
  scene.globe.rainbowStrength = step.rainbowStrength;
  if (root.__wave11Tileset) {
    root.__wave11Tileset.show = Boolean(step.requireTileset);
    root.__wave11Tileset.delightPhotogrammetry = true;
    root.__wave11Tileset.nightCityEmission = Boolean(step.nightCityEmission);
  }
  if (root.__wave11PhotomeshModel) {
    root.__wave11PhotomeshModel.delightPhotogrammetry = true;
    root.__wave11PhotomeshModel.wallSunRelight = true;
    root.__wave11PhotomeshModel.nightCityEmission = Boolean(
      step.nightCityEmission,
    );
  }

  const camPos = scene.camera.positionWC;
  const contributorPos = step.cameraOverride
    ? C.Cartesian3.fromDegrees(-75.595, 40.04, 80.0)
    : C.Cartesian3.fromDegrees(7.32, 43.69, 25.0);
  const trackStamps = step.surfaceTracks
    ? [
        { relEastM: 140, relNorthM: 25, headingRad: 0.25, halfWidthM: 14.0 },
        { relEastM: 185, relNorthM: -5, headingRad: 0.25, halfWidthM: 14.0 },
      ]
    : [];

  if (renderer === "webgpu") {
    scene.realismPostProcess = {
      localTone: { enabled: step.localTone, contrast: 0.65 },
      gradeLut: {
        enabled: step.gradeLut,
        intensity: 0.85,
        contrast: 1.12,
        saturation: 1.1,
      },
      airyRainbow: {
        enabled: step.airyRainbow,
        intensity: step.airyRainbow ? 0.9 : 0.0,
        dropletRadiusMm: 0.65,
      },
      lensRain: { enabled: step.lensRain, intensity: 0.8, defocus: 1.1 },
      surfaceTracks: {
        enabled: Boolean(step.surfaceTracks),
        strength: 1.0,
        stamps: trackStamps,
      },
      skyGlow: {
        enabled: step.skyGlow,
        intensity: 1.2,
        contributors: step.skyGlow
          ? [
              {
                positionWC: {
                  x: contributorPos.x,
                  y: contributorPos.y,
                  z: contributorPos.z,
                },
                radiusMeters: 25000,
                radiance: 2.8,
                warmFraction: 0.85,
              },
            ]
          : [],
      },
    };
  } else if (root.__wave11GlStages) {
    const gls = root.__wave11GlStages;
    if (gls.localTone) gls.localTone.enabled = step.localTone;
    if (gls.gradeLut) gls.gradeLut.enabled = step.gradeLut;
    if (gls.airyRainbow) {
      gls.airyRainbow.enabled = step.airyRainbow;
      gls.airyRainbow.uniforms.u_sunDirectionWC =
        scene.context?.uniformState?.sunDirectionWC ??
        new C.Cartesian3(0.577, 0.577, 0.577);
    }
    if (gls.lensRain) gls.lensRain.enabled = step.lensRain;
    if (gls.surfaceTrack)
      gls.surfaceTrack.enabled = Boolean(step.surfaceTracks);
    if (gls.skyGlow) {
      gls.skyGlow.enabled = step.skyGlow;
      gls.skyGlow.uniforms.u_contributor0 = new C.Cartesian4(
        contributorPos.x - camPos.x,
        contributorPos.y - camPos.y,
        contributorPos.z - camPos.z,
        2.8,
      );
    }
  }

  const maxSettle = step.requireTileset ? 120 : 12;
  for (let i = 0; i < maxSettle; i++) {
    scene.render(viewer.clock.currentTime);
    await new Promise((resolve) => requestAnimationFrame(resolve));
    if (
      i >= 11 &&
      (!step.requireTileset || Boolean(root.__wave11Tileset?.tilesLoaded))
    ) {
      break;
    }
  }

  const gate = root.__readWebGPUGate ? root.__readWebGPUGate(gateFrom) : null;
  return {
    gate,
    tilesetLoaded: Boolean(root.__wave11Tileset?.tilesLoaded),
    delitTextureCount: Number(
      root.__wave11PhotomeshModel?._delitTextureCount ?? 0,
    ),
    weatheringApplied:
      scene.globe.snowCover === step.snowCover &&
      scene.globe.surfaceWetness === step.surfaceWetness,
    realismConfigured:
      renderer === "webgpu"
        ? Boolean(
            scene.realismPostProcess?.localTone?.enabled === step.localTone,
          )
        : Boolean(root.__wave11GlStages?.localTone?.enabled === step.localTone),
  };
}

export function measureImageMeanLuma(image) {
  let sum = 0;
  const px = image.width * image.height;
  for (let i = 0; i < image.data.length; i += 4) {
    sum +=
      0.2126 * image.data[i] +
      0.7152 * image.data[i + 1] +
      0.0722 * image.data[i + 2];
  }
  return sum / Math.max(1, px);
}

export function measureSkyBandOptics(image) {
  const skyRows = Math.max(1, Math.floor(image.height * 0.28));
  let chromaSum = 0;
  let warmRatioSum = 0;
  let n = 0;
  for (let y = 0; y < skyRows; y++) {
    for (let x = 0; x < image.width; x++) {
      const i = (y * image.width + x) * 4;
      const r = image.data[i];
      const g = image.data[i + 1];
      const b = image.data[i + 2];
      const hi = Math.max(r, g, b);
      const lo = Math.min(r, g, b);
      chromaSum += hi - lo;
      warmRatioSum += r - b;
      n++;
    }
  }
  return {
    skyMeanChroma: chromaSum / Math.max(1, n),
    skyMeanWarmth: warmRatioSum / Math.max(1, n),
  };
}

export function judgeWave11RealismStep(record, limits) {
  const reasons = [];
  if (!record.realismConfigured) {
    reasons.push("realismConfigured=false");
  }
  if (!record.weatheringApplied) {
    reasons.push("weatheringApplied=false");
  }
  if (record.requireTileset === true && record.tilesetLoaded !== true) {
    reasons.push("tilesetLoaded=false");
  }
  if (record.gate?.deviceLost) {
    reasons.push(`deviceLost: ${record.gate.deviceLost}`);
  }
  if ((record.gate?.errors?.length ?? 0) > 0) {
    reasons.push(`uncaptured WebGPU errors: ${record.gate.errors.length}`);
  }
  if ((record.consoleErrors?.length ?? 0) > 0) {
    reasons.push(`consoleErrors: ${record.consoleErrors.length}`);
  }
  if (!(record.frame?.nonBlackFraction >= limits.nonBlackFloor)) {
    reasons.push(
      `nonBlackFraction ${record.frame?.nonBlackFraction} < ${limits.nonBlackFloor}`,
    );
  }
  if (!(record.frame?.colourBuckets >= limits.minColourBuckets)) {
    reasons.push(
      `colourBuckets ${record.frame?.colourBuckets} < ${limits.minColourBuckets}`,
    );
  }
  if (
    typeof record.frame?.dayMeanLuma === "number" &&
    !(
      Math.abs(record.frame.dayMeanLuma - record.frame.meanLuma) >=
      limits.minDayDuskLumaDelta
    )
  ) {
    reasons.push(
      `day->dusk luma delta ${Math.abs(record.frame.dayMeanLuma - record.frame.meanLuma).toFixed(2)} < ${limits.minDayDuskLumaDelta}`,
    );
  }
  return { pass: reasons.length === 0, reasons };
}
