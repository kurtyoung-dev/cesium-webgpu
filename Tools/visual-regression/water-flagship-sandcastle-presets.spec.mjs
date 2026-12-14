// Behaviour and inertness-mutant tests for the Wave 8A flagship Sandcastle2
// showcase (`packages/sandcastle/gallery/webgpu-global-water-weather`).
//
// @purpose Drives the real shipped Sandcastle2 webgpu-global-water-weather/main.js and index.html inside a Node vm harness backed by real Cesium Core math, HarmonicTideModel, OceanVesselWakePacker, OceanHullExclusions, and ToroidalHydroClipmap: verifies true -18 m and -600 m submerged camera dives through the disableWaterCollision dive-gate, 3-cascade Stockham FFT + wholeEarthCdlod + multiRateCascades tier presets, all 5 interactive Wave 6/7 hydrodynamic showcase scenarios plus reset isolation, and 7 targeted unreachable-clause inertness mutants.
// @status ACTIVE

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import Cartesian3 from "../../packages/core/Source/Cartesian3.js";
import Cartographic from "../../packages/core/Source/Cartographic.js";
import Ellipsoid from "../../packages/core/Source/Ellipsoid.js";
import HarmonicTideModel from "../../packages/engine/Source/Core/HarmonicTideModel.js";
import JulianDate from "../../packages/core/Source/JulianDate.js";
import CesiumMath from "../../packages/core/Source/Math.js";
import TidalConstituents from "../../packages/engine/Source/Core/TidalConstituents.js";
import {
  HULL_EXCLUSION_STRIDE_FLOATS,
  MAX_OCEAN_HULL_EXCLUSIONS,
  packOceanHullExclusionsImpl,
} from "../../packages/engine/Source/Scene/OceanHullExclusions.ts";
import {
  createOceanVesselWakeBuffer,
  packOceanVesselWakes,
} from "../../packages/engine/Source/Scene/OceanVesselWakePacker.ts";
import { ToroidalHydroClipmap } from "../../packages/engine/Source/Scene/ToroidalHydroClipmap.ts";
import { applyAnchors } from "./water-spec-mutants.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEMO_DIR = resolve(
  HERE,
  "../../packages/sandcastle/gallery/webgpu-global-water-weather",
);
// The demo is read as LF text, whatever line endings the checkout left on disk:
// the harness and its mutation anchors match line by line.
const readLf = (file) =>
  readFileSync(resolve(DEMO_DIR, file), "utf8").split("\r\n").join("\n");
const MAIN_JS = readLf("main.js");
const INDEX_HTML = readLf("index.html");

function makeElement(id = "") {
  const listeners = new Map();
  const classes = new Set();
  return {
    id,
    value: "",
    checked: false,
    textContent: "",
    dataset: {},
    style: {},
    classList: {
      toggle(cls, force) {
        if (force === undefined) {
          if (classes.has(cls)) {
            classes.delete(cls);
          } else {
            classes.add(cls);
          }
        } else if (force) {
          classes.add(cls);
        } else {
          classes.delete(cls);
        }
      },
      contains(cls) {
        return classes.has(cls);
      },
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) {
        listeners.set(type, []);
      }
      listeners.get(type).push(fn);
    },
    dispatchEvent(type, eventInit = {}) {
      for (const fn of listeners.get(type) ?? []) {
        fn({ target: this, ...eventInit });
      }
    },
  };
}

function buildDomFromHtml(html) {
  const byId = new Map();
  for (const [, id] of html.matchAll(/\bid="([^"]+)"/g)) {
    byId.set(id, makeElement(id));
  }
  const locNodes = [];
  const locTagPattern = /<(button|option)\b([^>]*)>([\s\S]*?)<\/\1>/g;
  for (const [, , attrs, body] of html.matchAll(locTagPattern)) {
    const loc = attrs.match(/\bdata-loc="([^"]+)"/)?.[1];
    if (!loc) {
      continue;
    }
    const el = makeElement();
    el.dataset.loc = loc;
    el.dataset.name = attrs.match(/\bdata-name="([^"]+)"/)?.[1] ?? "";
    el.textContent = body.replace(/\s+/g, " ").trim();
    locNodes.push(el);
  }
  return {
    byId,
    locNodes,
    document: {
      getElementById(id) {
        if (!byId.has(id)) {
          byId.set(id, makeElement(id));
        }
        return byId.get(id);
      },
      querySelectorAll(sel) {
        return sel === "[data-loc]" ? locNodes : [];
      },
    },
  };
}

async function loadFlagshipDemo(source = MAIN_JS, options = {}) {
  const { byId, locNodes, document } = buildDomFromHtml(INDEX_HTML);

  const hullExclusions = new Map();
  let clearHullExclusionCalls = 0;
  const bathymetryCalls = [];
  const ocean = {
    enabled: false,
    ifftKernel: "pingpong",
    spectrumModel: "phillips",
    cascadeLengths: [0, 0, 0],
    wholeEarthCdlod: false,
    multiRateCascades: false,
    celestialReflection: false,
    tideEnabled: false,
    tideExaggeration: 1.0,
    tideCallback: undefined,
    meanSeaLevelPressure: 1013.25,
    windSpeed: 0,
    hullExclusions,
    get clearHullExclusionCalls() {
      return clearHullExclusionCalls;
    },
    bathymetryCalls,
    applyBathymetryTensor(tensor) {
      bathymetryCalls.push({ ...tensor });
    },
    addHullExclusion(obb) {
      const id = obb.id || `hull_${hullExclusions.size}`;
      hullExclusions.set(id, { ...obb, id });
      return id;
    },
    clearHullExclusions() {
      clearHullExclusionCalls++;
      hullExclusions.clear();
    },
  };
  Object.defineProperty(ocean, "_primitive", {
    get() {
      throw new Error("demo reached into private ocean._primitive");
    },
  });

  const vesselWakeEmitters = [];
  let clearWakeEmitterCalls = 0;
  const globe = {
    defaultCloudCollection: {
      enableVolumetric: false,
      volumetric: {},
    },
    toroidalHydroClipmap:
      "toroidalHydroClipmap" in options
        ? options.toroidalHydroClipmap
        : undefined,
    water: {
      ocean,
      qualityPreset: "medium",
      disableWaterCollision: false,
      diveDepthMeters: 0,
      nearSurfaceTransparency: 0.78,
      submersibleLightEnabled: false,
      submersibleLightIntensity: 1.0,
      bathymetricReliefBoost: 1.35,
      vesselWakeEnabled: false,
      vesselWakeIntensity: 1.0,
      vesselWakeEmitters,
      get clearWakeEmitterCalls() {
        return clearWakeEmitterCalls;
      },
      addVesselWakeEmitter(emitter) {
        vesselWakeEmitters.push({ ...emitter });
        return vesselWakeEmitters.length - 1;
      },
      clearVesselWakeEmitters() {
        clearWakeEmitterCalls++;
        vesselWakeEmitters.length = 0;
      },
      evaluateRegimeAtAltitude(altitudeMeters) {
        if (altitudeMeters > 200000) {
          return { regime: "orbit" };
        }
        if (altitudeMeters > 15000) {
          return { regime: "atmosphere" };
        }
        if (altitudeMeters > 500) {
          return { regime: "in_flight" };
        }
        if (altitudeMeters >= 0) {
          return { regime: "sea_level" };
        }
        if (altitudeMeters >= -200) {
          return {
            regime: "shallow_underwater",
            underwaterProfile: { pelagicZone: "epipelagic" },
          };
        }
        return {
          regime: "deep_underwater",
          underwaterProfile: { pelagicZone: "mesopelagic" },
        };
      },
    },
  };

  const cameraListeners = [];
  const camera = {
    positionWC: Cartesian3.fromDegrees(-159.65, 22.18, 2200),
    positionCartographic: Cartographic.fromDegrees(-159.65, 22.18, 2200),
    orientation: undefined,
    flyToCalls: [],
    setViewCalls: [],
    changed: {
      addEventListener(fn) {
        cameraListeners.push(fn);
      },
    },
    setView(opts) {
      this.setViewCalls.push(opts);
      if (opts?.destination) {
        this.positionWC = Cartesian3.clone(opts.destination);
        this.positionCartographic = Cartographic.fromCartesian(
          opts.destination,
        );
      }
      this.orientation = opts?.orientation;
      for (const fn of cameraListeners) {
        fn();
      }
    },
    flyTo(opts) {
      this.flyToCalls.push(opts);
      if (opts?.destination) {
        this.positionWC = Cartesian3.clone(opts.destination);
        this.positionCartographic = Cartographic.fromCartesian(
          opts.destination,
        );
      }
      this.orientation = opts?.orientation;
      for (const fn of cameraListeners) {
        fn();
      }
      if (typeof opts?.complete === "function") {
        opts.complete();
      }
    },
  };

  const scene = {
    globe,
    camera,
    frameState: {},
    screenSpaceCameraController: {
      enableCollisionDetection: false,
    },
    enableWeather: false,
    weatherIntensity: 0,
    weatherWindSpeed: 0,
    weatherType: 0,
    requestRenderCalls: 0,
    requestRender() {
      this.requestRenderCalls++;
    },
  };

  const viewer = {
    scene,
    camera,
    clock: {
      shouldAnimate: false,
      multiplier: 1,
      currentTime: JulianDate.fromIso8601("2026-06-29T00:00:00Z"),
    },
  };

  const Cesium = {
    Cartesian3,
    Cartographic,
    Ellipsoid,
    HarmonicTideModel,
    JulianDate,
    Math: CesiumMath,
    TidalConstituents,
    Ion: { defaultAccessToken: "" },
    CesiumTerrainProvider: {
      async fromIonAssetId() {
        return {};
      },
    },
    Viewer: {
      async createAsync() {
        return viewer;
      },
    },
  };

  const code = source.replace(/^import \* as Cesium from "cesium";\n/, "");
  assert.ok(
    !/^\s*import\s+/m.test(code),
    "main.js must remain a single-import Sandcastle module",
  );
  const window = {};
  const ctx = vm.createContext({
    Cesium,
    window,
    document,
    Date,
    Math,
    Number,
    Object,
    String,
    Boolean,
    Array,
    parseFloat,
    parseInt,
  });
  await vm.runInContext(`(async () => {\n${code}\n})()`, ctx);
  return {
    window,
    viewer,
    scene,
    globe,
    ocean,
    camera,
    dom: byId,
    locNodes,
  };
}

const checks = {
  async submergedDivesAndDiveGate(source = MAIN_JS) {
    const demo = await loadFlagshipDemo(source);

    demo.window.flyToLocation("shallowUnderwater");
    assert.ok(
      Math.abs(demo.camera.positionCartographic.height - -18) < 1e-6,
      `shallowUnderwater must fly directly to -18 m, got ${demo.camera.positionCartographic.height}`,
    );
    assert.equal(demo.globe.water.diveDepthMeters, 0);
    assert.equal(demo.globe.water.disableWaterCollision, true);
    assert.equal(
      demo.scene.screenSpaceCameraController.enableCollisionDetection,
      true,
    );
    assert.equal(
      demo.scene.enableWeather,
      false,
      "weather particles must shut off while camera is underwater at -18 m",
    );
    assert.match(
      demo.dom.get("regimeReadout").textContent,
      /shallow_underwater.*-18 m/,
    );

    demo.window.setLightingScenario("cloud_shadows", "shallowUnderwater");
    assert.equal(
      demo.globe.defaultCloudCollection.enableVolumetric,
      false,
      "atmospheric volumetric cloud shadows must remain off while submerged",
    );

    demo.window.flyToLocation("deepUnderwater");
    assert.ok(
      Math.abs(demo.camera.positionCartographic.height - -600) < 1e-6,
      `deepUnderwater must fly directly to -600 m, got ${demo.camera.positionCartographic.height}`,
    );
    assert.equal(demo.globe.water.diveDepthMeters, 0);
    assert.equal(
      demo.globe.water.submersibleLightEnabled,
      true,
      "flying to deepUnderwater must activate the ROV headlamp",
    );
    assert.equal(demo.scene.enableWeather, false);
    assert.match(
      demo.dom.get("regimeReadout").textContent,
      /deep_underwater.*-600 m/,
    );

    demo.window.flyToLocation("kauai");
    assert.ok(
      Math.abs(demo.camera.positionCartographic.height - 2200) < 1e-6,
      "kauai bookmark must return camera to +2200 m above water",
    );
    assert.equal(
      demo.globe.water.submersibleLightEnabled,
      false,
      "returning above water must restore Medium preset submersibleLightEnabled === false",
    );
    assert.equal(
      demo.scene.enableWeather,
      true,
      "returning above water must re-enable atmospheric weather particles",
    );
  },

  async stockhamCascadesAndTierPresets(source = MAIN_JS) {
    const demo = await loadFlagshipDemo(source);

    demo.window.selectPreset("low");
    assert.equal(demo.ocean.enabled, false);
    assert.equal(demo.ocean.ifftKernel, "stockham");
    assert.deepEqual([...demo.ocean.cascadeLengths], [379, 67, 11]);
    assert.equal(demo.ocean.wholeEarthCdlod, false);
    assert.equal(demo.ocean.multiRateCascades, true);

    demo.window.selectPreset("medium");
    assert.equal(demo.ocean.enabled, true);
    assert.equal(demo.ocean.ifftKernel, "stockham");
    assert.equal(demo.ocean.spectrumModel, "jonswap");
    assert.deepEqual([...demo.ocean.cascadeLengths], [379, 67, 11]);
    assert.equal(demo.ocean.wholeEarthCdlod, true);
    assert.equal(demo.ocean.multiRateCascades, true);

    demo.window.selectPreset("high");
    assert.equal(demo.ocean.enabled, true);
    assert.equal(demo.ocean.ifftKernel, "stockham");
    assert.deepEqual([...demo.ocean.cascadeLengths], [379, 67, 11]);
    assert.equal(demo.ocean.wholeEarthCdlod, true);
    assert.equal(demo.ocean.multiRateCascades, true);
    assert.equal(demo.ocean.celestialReflection, true);

    const cdlodCheckbox = demo.dom.get("wholeEarthCdlod");
    cdlodCheckbox.checked = false;
    cdlodCheckbox.dispatchEvent("change");
    assert.equal(demo.ocean.wholeEarthCdlod, false);
  },

  async kelvinWakeFleetAndReset(source = MAIN_JS) {
    const demo = await loadFlagshipDemo(source);
    demo.window.selectFeatureScenario("kelvinWakes");

    assert.equal(demo.globe.water.vesselWakeEnabled, true);
    assert.equal(demo.globe.water.vesselWakeIntensity, 1.35);
    assert.ok(
      demo.globe.water.vesselWakeEmitters.length >= 3,
      "kelvinWakes scenario must register >= 3 moving vessel wake emitters",
    );

    for (const emitter of demo.globe.water.vesselWakeEmitters) {
      const posMag = Cartesian3.magnitude(emitter.position);
      const velMag = Cartesian3.magnitude(emitter.velocity);
      assert.ok(posMag > 6.3e6, "emitter ECEF position must sit on WGS84");
      assert.ok(velMag > 5.0, "emitter tangent velocity must be non-zero");
      const radialDot =
        Math.abs(Cartesian3.dot(emitter.position, emitter.velocity)) /
        (posMag * velMag);
      assert.ok(
        radialDot < 0.01,
        `emitter velocity must stay tangent to local sea surface, got |cos|=${radialDot}`,
      );
      assert.ok(emitter.hullLengthMeters > 0 && emitter.beamMeters > 0);
      assert.ok(emitter.draftMeters > 0 && emitter.amplitude > 0);
    }

    const packedBuf = createOceanVesselWakeBuffer();
    const activeCount = packOceanVesselWakes(
      {
        globeWater: demo.globe.water,
        anchor: demo.camera.positionWC,
        east: new Cartesian3(1, 0, 0),
        north: new Cartesian3(0, 1, 0),
        cameraWC: demo.camera.positionWC,
        ellipsoid: Ellipsoid.WGS84,
      },
      packedBuf,
    );
    assert.equal(
      activeCount,
      demo.globe.water.vesselWakeEmitters.length,
      "registered wake emitters must pack cleanly through OceanVesselWakePacker",
    );

    demo.window.selectFeatureScenario("reset");
    assert.equal(demo.globe.water.vesselWakeEmitters.length, 0);
    assert.equal(demo.globe.water.vesselWakeEnabled, false);
  },

  async dryDeckHullObbAndReset(source = MAIN_JS) {
    const demo = await loadFlagshipDemo(source);
    // The Medium tier opens with the whole-earth CDLOD ocean on, so the off
    // baseline the scenario flips (and the reset restores) is the Low tier's.
    demo.window.selectPreset("low");
    assert.equal(demo.ocean.wholeEarthCdlod, false);

    demo.window.selectFeatureScenario("dryDeckHullObb");
    assert.equal(demo.ocean.enabled, true);
    assert.equal(demo.ocean.wholeEarthCdlod, true);
    assert.equal(demo.ocean.hullExclusions.size, 1);

    const [obb] = demo.ocean.hullExclusions.values();
    assert.ok(obb.halfLengthMeters > 0);
    assert.ok(obb.halfBeamMeters > 0);
    assert.ok(obb.draftMeters > 0);
    assert.ok(obb.deckFreeboardMeters > 0);

    const hullFloats = new Float32Array(
      MAX_OCEAN_HULL_EXCLUSIONS * HULL_EXCLUSION_STRIDE_FLOATS,
    );
    const packedHulls = packOceanHullExclusionsImpl(
      [...demo.ocean.hullExclusions.values()],
      Ellipsoid.WGS84,
      hullFloats,
    );
    assert.equal(packedHulls, 1);
    assert.equal(hullFloats[7], obb.halfLengthMeters);
    assert.equal(hullFloats[11], obb.halfBeamMeters);

    const clearsBeforeReset = demo.ocean.clearHullExclusionCalls;
    demo.window.selectFeatureScenario("reset");
    assert.ok(demo.ocean.clearHullExclusionCalls > clearsBeforeReset);
    assert.equal(demo.ocean.hullExclusions.size, 0);
    assert.equal(
      demo.ocean.wholeEarthCdlod,
      false,
      "reset must restore Low preset wholeEarthCdlod === false",
    );
  },

  async toroidalClipmapTelemetry(source = MAIN_JS) {
    const idleDemo = await loadFlagshipDemo(source, {
      toroidalHydroClipmap: undefined,
    });
    assert.equal(
      idleDemo.dom.get("hydroTelemetryReadout").textContent,
      "5 rings x 512 px (idle / awaiting PMTiles)",
    );

    const liveClipmap = new ToroidalHydroClipmap({
      ringCount: 5,
      ringSizeTexels: 64,
      useWorker: false,
    });
    const demo = await loadFlagshipDemo(source, {
      toroidalHydroClipmap: liveClipmap,
    });

    demo.window.selectFeatureScenario("toroidalClipmap");
    const initialText = demo.dom.get("hydroTelemetryReadout").textContent;
    assert.match(initialText, /^5 rings x 64 px \| strips: 0 \| pending: 0/);

    liveClipmap.updateForCamera(
      CesiumMath.toRadians(-159.66),
      CesiumMath.toRadians(22.19),
    );
    demo.window.selectFeatureScenario("toroidalClipmap");
    const updatedText = demo.dom.get("hydroTelemetryReadout").textContent;
    assert.notEqual(updatedText, initialText);
    assert.match(
      updatedText,
      /^5 rings x 64 px \| strips: [1-9]\d* \| pending: \d+ \| texels: [1-9]\d*$/,
    );
  },

  async eot20TidalPhaseScrubbing(source = MAIN_JS) {
    const demo = await loadFlagshipDemo(source);
    demo.window.selectFeatureScenario("eot20TideScrub");
    assert.ok(
      Math.abs(
        CesiumMath.toDegrees(demo.camera.positionCartographic.longitude) -
          -64.35,
      ) < 0.01 &&
        Math.abs(
          CesiumMath.toDegrees(demo.camera.positionCartographic.latitude) -
            45.32,
        ) < 0.01,
      "eot20TideScrub must fly camera to LOCATIONS.bayOfFundyTides (-64.35, 45.32)",
    );
    assert.equal(
      typeof demo.ocean.harmonicTideModel?.evaluateHeight,
      "function",
    );
    assert.equal(typeof demo.ocean.tideCallback, "function");

    const h0 = demo.window.setTidalPhaseHours(0);
    const t0 = JulianDate.clone(demo.viewer.clock.currentTime);
    const r0 = demo.dom.get("tidalElevationReadout").textContent;

    const hQuad = demo.window.setTidalPhaseHours(3.105);
    const tQuad = JulianDate.clone(demo.viewer.clock.currentTime);
    const rQuad = demo.dom.get("tidalElevationReadout").textContent;

    const hOpp = demo.window.setTidalPhaseHours(6.21);
    const tOpp = JulianDate.clone(demo.viewer.clock.currentTime);
    const rOpp = demo.dom.get("tidalElevationReadout").textContent;

    assert.ok(
      Math.abs(JulianDate.secondsDifference(tQuad, t0) - 3.105 * 3600) < 0.05,
      "setTidalPhaseHours(3.105) must advance clock to M2 quadrature",
    );
    assert.ok(
      Math.abs(JulianDate.secondsDifference(tOpp, t0) - 6.21 * 3600) < 0.05,
      "setTidalPhaseHours(6.21) must advance clock to M2 opposition",
    );
    assert.ok(h0 > 2.0, `expected positive high-water elevation, got ${h0}`);
    assert.ok(
      hOpp < -2.0,
      `expected negative low-water elevation, got ${hOpp}`,
    );
    assert.ok(h0 > hQuad && hQuad > hOpp);
    assert.notEqual(r0, rQuad);
    assert.notEqual(rQuad, rOpp);
    assert.notEqual(r0, rOpp);
    assert.match(r0, /^\+\d+\.\d{2} m$/);
    assert.match(rOpp, /^-\d+\.\d{2} m$/);

    demo.window.selectFeatureScenario("reset");
    assert.equal(demo.ocean.harmonicTideModel, undefined);
    assert.equal(demo.ocean.tideCallback, undefined);
  },

  async harborSeawallVolumeAndReset(source = MAIN_JS) {
    const demo = await loadFlagshipDemo(source);
    assert.equal(demo.scene.frameState.sceneWaterVolume, undefined);

    demo.window.selectFeatureScenario("harborSeawallCaustics");
    const vol = demo.scene.frameState.sceneWaterVolume;
    assert.ok(vol && vol.enabled === true);
    assert.ok(vol.wetnessBandM > 0);
    assert.ok(vol.causticStrength > 0);
    assert.match(
      demo.dom.get("featureScenarioReadout").textContent,
      /seawall meniscus wetness/i,
    );

    demo.window.selectFeatureScenario("reset");
    assert.equal(
      demo.scene.frameState.sceneWaterVolume,
      undefined,
      "reset must clear harbor sceneWaterVolume override",
    );
  },
};

const MUTANTS = {
  submergedDivesAndDiveGate: [
    [
      "scene.screenSpaceCameraController.enableCollisionDetection = true;",
      "if (false) scene.screenSpaceCameraController.enableCollisionDetection = true;",
    ],
  ],
  stockhamCascadesAndTierPresets: [
    [
      "ocean.enabled = Boolean(state.oceanEnabled && state.fftOceanEnabled);",
      "ocean.enabled = false;",
    ],
  ],
  kelvinWakeFleetAndReset: [
    [
      'if (typeof globe.water.addVesselWakeEmitter === "function") {',
      'if (false && typeof globe.water.addVesselWakeEmitter === "function") {',
    ],
  ],
  dryDeckHullObbAndReset: [
    [
      'if (typeof globe.water?.ocean?.addHullExclusion === "function") {',
      'if (false && typeof globe.water?.ocean?.addHullExclusion === "function") {',
    ],
  ],
  toroidalClipmapTelemetry: [
    [
      'if (rawStats && typeof rawStats === "object") {',
      'if (false && rawStats && typeof rawStats === "object") {',
    ],
  ],
  eot20TidalPhaseScrubbing: [
    [
      "const phaseOffsetMs = clampedHours * 3600 * 1000;",
      "const phaseOffsetMs = 0;",
    ],
  ],
  harborSeawallVolumeAndReset: [
    ["clearScenarioOverrides();", "if (false) clearScenarioOverrides();"],
  ],
};

for (const [name, check] of Object.entries(checks)) {
  test(`flagship showcase: ${name}`, () => check(MAIN_JS));
  test(`flagship showcase: ${name} fails when its clause is unreachable (inertness mutant)`, async () => {
    const mutated = applyAnchors(MAIN_JS, MUTANTS[name]);
    assert.notEqual(mutated, MAIN_JS);
    await assert.rejects(
      () => check(mutated),
      (err) => {
        assert.ok(
          err instanceof assert.AssertionError,
          `${name}: mutant must fail with AssertionError, got ${err?.name}: ${err?.message}`,
        );
        return true;
      },
    );
  });
}
