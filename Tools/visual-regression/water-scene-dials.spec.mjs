// @purpose Drives lib/water-scene-dials.mjs: its Node-side domains and split, and its page function on the REAL GlobeWater and OceanSurfacePrimitive classes (TIP) and on a facade shaped like MAIN's ocean (no spectrumModel, no cascadeLengths), with negative controls and inertness mutants.
// @status ACTIVE
//
// Run: node --test Tools/visual-regression/water-scene-dials.spec.mjs
// Runner home: `test-visual-probe-contracts`.
//
// WHAT THIS CHECKS. Each dial of the module is applied through the page
// function against objects the engine builds (a real `GlobeWater`, which builds
// its real `GlobeWaterOcean`, which builds a real `OceanSurfacePrimitive` when
// enabled), and the entry it returns is compared with an independent read of the
// engine object. The cases that must read RED are in the same file: a value the
// facade drops, a cascade that differs in one element, a dive with collision on,
// a rig whose key order would break the apply order, a tree without the
// property.
//
// WHAT IS FAKED, AND WHICH RULE EACH FAKE COPIES.
//   scene.logarithmicDepthBuffer: Scene.js:3053-3063 (the setter ANDs the value
//     with `context.fragmentDepth`, then marks the buffer dirty on a change).
//   globe.water: Globe.js:734-739 (the accessor builds the facade on first read).
//   globe.depthTestAgainstTerrain: Globe.js:620, a plain field.
//   scene.primitives: records add and remove; the ocean facade's `enabled`
//     setter calls them (GlobeWaterOcean.js:110-158).
//   MainShapedOcean: MAIN's GlobeWaterOcean.js (git show HEAD:...), whose
//     property list has `enabled` (:96-137), `primitive` (:145), `verticalDatum`
//     (:303-314) and `tideEnabled` (:325-335) and NO `spectrumModel` or
//     `cascadeLengths`; its primitive stub carries the two fields MAIN's
//     OceanSurfacePrimitive.js:178-179 sets. MAIN's water facade setters for the
//     other dials are the ones of the real GlobeWater used here
//     (MAIN GlobeWater.js:883-1090 read the same).
//   DroppingOcean: the facade rule of GlobeWaterOcean.js:689-702 with the
//     normalisation of OceanTideAtlasHelper.js:57-59 replaced by "drop the
//     value", the one thing a real facade does with a value it does not know
//     and a Node-validated dial cannot send.
//
// WHAT IT DOES NOT PROVE. Nothing is drawn: the page function is shown to apply
// and read back, not that the sea changes. A real `page.evaluate` serialisation
// of the function is not exercised (it is written self-contained and called
// directly here).

import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { enableEngineTsResolution } from "./lib/engine-ts-resolver.mjs";
import { importMutated } from "./lib/import-mutated.mjs";
import * as dials from "./lib/water-scene-dials.mjs";

const {
  WATER_SCENE_DIALS,
  WATER_SCENE_MODULE_URL,
  WATER_SCENE_NON_BLOCKING,
  stageWaterSceneDialsInPage,
  waterSceneDialViolations,
  waterSceneDialsOf,
} = dials;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MODULE_FILE = path.join(HERE, "lib", "water-scene-dials.mjs");
const ENGINE_SCENE = path.join(
  HERE,
  "..",
  "..",
  "packages",
  "engine",
  "Source",
  "Scene",
);

enableEngineTsResolution();
const { default: GlobeWater } = await import(
  new URL(
    `file:///${path.join(ENGINE_SCENE, "GlobeWater.js").replace(/\\/g, "/")}`,
  ).href
);

const hadViewer = Object.prototype.hasOwnProperty.call(globalThis, "viewer");
const priorViewer = globalThis.viewer;
afterEach(() => {
  if (hadViewer) {
    globalThis.viewer = priorViewer;
  } else {
    delete globalThis.viewer;
  }
});

/** A scene with the primitives recorder and the log-depth accessor of Scene.js. */
function makeScene({ fragmentDepth = true } = {}) {
  const primitives = {
    added: [],
    removed: [],
    add(p) {
      this.added.push(p);
      return p;
    },
    remove(p) {
      this.removed.push(p);
      return true;
    },
  };
  const scene = {
    primitives,
    context: { fragmentDepth },
    _logDepthBuffer: false,
    _logDepthBufferDirty: false,
    get logarithmicDepthBuffer() {
      return this._logDepthBuffer;
    },
    set logarithmicDepthBuffer(value) {
      // Scene.js:3057-3063.
      value = this.context.fragmentDepth && value;
      if (this._logDepthBuffer !== value) {
        this._logDepthBuffer = value;
        this._logDepthBufferDirty = true;
      }
    },
  };
  return scene;
}

/** A globe whose `water` accessor builds the real facade on first read (Globe.js:734-739). */
function makeGlobe(scene, { ocean } = {}) {
  const globe = {
    depthTestAgainstTerrain: false, // Globe.js:620
    _water: undefined,
    get water() {
      if (globe._water === undefined) {
        globe._water = new GlobeWater(scene, globe);
        if (ocean !== undefined) {
          globe._water._ocean = ocean(scene);
        }
      }
      return globe._water;
    },
  };
  scene.globe = globe;
  return globe;
}

/** MAIN's ocean facade: no spectrumModel, no cascadeLengths. */
class MainShapedOcean {
  constructor(scene) {
    this._scene = scene;
    this._primitive = undefined;
    this._enabled = false;
    this._verticalDatum = "AUTO";
    this._tideEnabled = true;
  }
  get enabled() {
    return this._enabled;
  }
  set enabled(value) {
    value = value === true;
    if (value === this._enabled) {
      return;
    }
    this._enabled = value;
    if (value) {
      this._primitive = {
        _verticalDatum: this._verticalDatum,
        _tideEnabled: this._tideEnabled,
      };
      this._scene.primitives.add(this._primitive);
    } else if (this._primitive !== undefined) {
      this._scene.primitives.remove(this._primitive);
      this._primitive = undefined;
    }
  }
  get primitive() {
    return this._primitive;
  }
  get verticalDatum() {
    return this._verticalDatum;
  }
  set verticalDatum(v) {
    this._verticalDatum = v;
    if (this._primitive !== undefined) {
      this._primitive._verticalDatum = v;
    }
  }
  get tideEnabled() {
    return this._tideEnabled;
  }
  set tideEnabled(v) {
    this._tideEnabled = v === true;
    if (this._primitive !== undefined) {
      this._primitive._tideEnabled = this._tideEnabled;
    }
  }
}

/**
 * An ocean facade with the spectrum and cascade properties of the repaired
 * water, except that the property named by `fault` misbehaves.
 */
function faultyOcean(fault, { primitive } = {}) {
  const state = { model: "jonswap", cascades: [250, 42, 7] };
  const ocean = { primitive };
  Object.defineProperties(ocean, {
    spectrumModel: {
      get: () => state.model,
      set: (v) => {
        if (
          fault !== "dropsSpectrum" &&
          (v === "jonswap" || v === "phillips")
        ) {
          state.model = v;
        }
      },
    },
    cascadeLengths: {
      get: () => state.cascades,
      set: (v) => {
        const out = [v[0], v[1], v[2]];
        if (fault === "cascadeOffByOne") {
          out[2] += 1;
        }
        state.cascades = Object.freeze(out);
      },
    },
  });
  return ocean;
}

async function stageOn(stage, scene, requested) {
  globalThis.viewer = { scene };
  return stage({ moduleUrl: WATER_SCENE_MODULE_URL, dials: requested });
}

const FULL = Object.freeze({
  logarithmicDepthBuffer: true,
  globeDepthTestAgainstTerrain: true,
  waterOceanVerticalDatum: "ELLIPSOID",
  waterTideEnabled: false,
  waterOceanSpectrumModel: "phillips",
  waterOceanCascadeLengths: [300, 50, 9],
  waterDisableCollision: true,
  waterDiveDepthMeters: 120,
  waterSubmersibleLight: { enabled: true, intensity: 2.5 },
  waterNearSurfaceTransparency: 0.4,
  waterVesselWakeEmitters: [
    { x: 10, y: 20, vx: 1, vy: 2, lengthMeters: 30 },
    { longitudeRadians: 0.5, latitudeRadians: 0.2 },
  ],
});

/** TIP: every dial on the real classes, the ocean turned on first. */
async function tipFull(stage) {
  const scene = makeScene();
  const globe = makeGlobe(scene);
  globe.water.ocean.enabled = true;
  const result = await stageOn(stage, scene, { ...FULL });
  return { scene, globe, result };
}

/** MAIN: every dial on a facade shaped like MAIN's. */
async function mainFull(stage) {
  const scene = makeScene();
  const globe = makeGlobe(scene, { ocean: (s) => new MainShapedOcean(s) });
  globe.water.ocean.enabled = true;
  const result = await stageOn(stage, scene, { ...FULL });
  return { scene, globe, result };
}

/** The cascade that comes back one element off, on a facade that otherwise works. */
async function cascadeOffByOne(stage) {
  const scene = makeScene();
  makeGlobe(scene, { ocean: () => faultyOcean("cascadeOffByOne") });
  return stageOn(stage, scene, { waterOceanCascadeLengths: [300, 50, 9] });
}

/** A rig that names the dive before the collision switch. */
async function diveBeforeCollision(stage) {
  const scene = makeScene();
  const globe = makeGlobe(scene);
  const result = await stageOn(stage, scene, {
    waterDiveDepthMeters: 50,
    waterDisableCollision: true,
  });
  return { globe, result };
}

describe("the Node side", () => {
  test("the dial list, its non-blocking subset and the module url are fixed", () => {
    assert.deepEqual(WATER_SCENE_DIALS, [
      "logarithmicDepthBuffer",
      "globeDepthTestAgainstTerrain",
      "waterOceanVerticalDatum",
      "waterTideEnabled",
      "waterOceanSpectrumModel",
      "waterOceanCascadeLengths",
      "waterDisableCollision",
      "waterDiveDepthMeters",
      "waterSubmersibleLight",
      "waterNearSurfaceTransparency",
      "waterVesselWakeEmitters",
    ]);
    assert.deepEqual(WATER_SCENE_NON_BLOCKING, WATER_SCENE_DIALS.slice(2));
    assert.equal(WATER_SCENE_MODULE_URL, "/Build/CesiumUnminified/index.js");
    assert.ok(Object.isFrozen(WATER_SCENE_DIALS));
  });

  test("a complete in-domain rig has no violation", () => {
    assert.deepEqual(waterSceneDialViolations({ ...FULL }), []);
    assert.deepEqual(waterSceneDialViolations({}), []);
    assert.deepEqual(waterSceneDialViolations(undefined), []);
    assert.deepEqual(
      waterSceneDialViolations({ waterSubmersibleLight: true }),
      [],
    );
    assert.deepEqual(
      waterSceneDialViolations({ waterSubmersibleLight: { intensity: 0 } }),
      [],
    );
    assert.deepEqual(
      waterSceneDialViolations({ waterVesselWakeEmitters: [] }),
      [],
    );
    assert.deepEqual(
      waterSceneDialViolations({ waterVesselWakeEmitters: [{}] }),
      [],
    );
  });

  test("NEGATIVE CONTROL: a spectrum value the facade would silently ignore is refused", () => {
    assert.deepEqual(
      waterSceneDialViolations({ waterOceanSpectrumModel: "pierson" }),
      ['waterOceanSpectrumModel="pierson"'],
    );
    assert.deepEqual(
      waterSceneDialViolations({ waterOceanSpectrumModel: "JONSWAP" }),
      ['waterOceanSpectrumModel="JONSWAP"'],
    );
  });

  test("every domain refuses the values outside it, one key=JSON each, in dial order", () => {
    const bad = {
      waterVesselWakeEmitters: Array.from({ length: 9 }, () => ({})),
      waterNearSurfaceTransparency: 1.5,
      waterSubmersibleLight: { enabled: "yes" },
      waterDiveDepthMeters: 11001,
      waterDisableCollision: 1,
      waterOceanCascadeLengths: [250, 0, 7],
      waterTideEnabled: "true",
      waterOceanVerticalDatum: "MSL",
      globeDepthTestAgainstTerrain: null,
      logarithmicDepthBuffer: 0,
    };
    assert.deepEqual(waterSceneDialViolations(bad), [
      "logarithmicDepthBuffer=0",
      "globeDepthTestAgainstTerrain=null",
      'waterOceanVerticalDatum="MSL"',
      'waterTideEnabled="true"',
      "waterOceanCascadeLengths=[250,0,7]",
      "waterDisableCollision=1",
      "waterDiveDepthMeters=11001",
      'waterSubmersibleLight={"enabled":"yes"}',
      "waterNearSurfaceTransparency=1.5",
      `waterVesselWakeEmitters=${JSON.stringify(bad.waterVesselWakeEmitters)}`,
    ]);
  });

  test("the numeric boundaries, the cascade arity and the emitter fields", () => {
    const refused = (key, value) =>
      waterSceneDialViolations({ [key]: value }).length === 1;
    assert.equal(refused("waterDiveDepthMeters", 0), false);
    assert.equal(refused("waterDiveDepthMeters", 11000), false);
    assert.equal(refused("waterDiveDepthMeters", -0.1), true);
    assert.equal(refused("waterDiveDepthMeters", Number.NaN), true);
    assert.equal(refused("waterDiveDepthMeters", "5"), true);
    assert.equal(refused("waterNearSurfaceTransparency", 0), false);
    assert.equal(refused("waterNearSurfaceTransparency", 1), false);
    assert.equal(refused("waterNearSurfaceTransparency", -0.01), true);
    assert.equal(refused("waterOceanCascadeLengths", [1, 2]), true);
    assert.equal(refused("waterOceanCascadeLengths", [1, 2, 3, 4]), true);
    assert.equal(refused("waterOceanCascadeLengths", [1, 2, Infinity]), true);
    assert.equal(refused("waterOceanCascadeLengths", "250,42,7"), true);
    assert.equal(refused("waterSubmersibleLight", { intensity: -1 }), true);
    assert.equal(refused("waterSubmersibleLight", {}), true);
    assert.equal(
      refused("waterSubmersibleLight", { enabled: true, color: 1 }),
      true,
    );
    assert.equal(refused("waterSubmersibleLight", "on"), true);
    assert.equal(refused("waterVesselWakeEmitters", [{ x: Number.NaN }]), true);
    assert.equal(refused("waterVesselWakeEmitters", [{ x: "3" }]), true);
    assert.equal(refused("waterVesselWakeEmitters", [{ speed: 3 }]), true);
    assert.equal(refused("waterVesselWakeEmitters", [null]), true);
    assert.equal(refused("waterVesselWakeEmitters", { length: 0 }), true);
    assert.equal(
      refused(
        "waterVesselWakeEmitters",
        Array.from({ length: 8 }, () => ({ x: 1 })),
      ),
      false,
    );
  });

  test("waterSceneDialsOf splits a rig, own keys in dial order, the rest in the rig's order", () => {
    const rig = {
      zebra: 1,
      waterDiveDepthMeters: 5,
      alpha: 2,
      waterDisableCollision: true,
      logarithmicDepthBuffer: false,
      waterOceanEnabled: true,
    };
    const { own, rest } = waterSceneDialsOf(rig);
    assert.deepEqual(Object.keys(own), [
      "logarithmicDepthBuffer",
      "waterDisableCollision",
      "waterDiveDepthMeters",
    ]);
    assert.deepEqual(Object.keys(rest), [
      "zebra",
      "alpha",
      "waterOceanEnabled",
    ]);
    assert.deepEqual(waterSceneDialsOf(undefined), { own: {}, rest: {} });
  });
});

describe("TIP: the real GlobeWater, GlobeWaterOcean and OceanSurfacePrimitive", () => {
  test("every dial applies and reads back, from the primitive the facade built", async () => {
    const { scene, globe, result } = await tipFull(stageWaterSceneDialsInPage);
    const ocean = globe.water.ocean;
    const primitive = ocean.primitive;
    assert.equal(primitive.constructor.name, "OceanSurfacePrimitive");
    assert.equal(scene.primitives.added.length, 1);
    assert.equal(scene.primitives.added[0], primitive);

    assert.deepEqual(result.notApplied, []);
    assert.deepEqual(Object.keys(result.dials), [...WATER_SCENE_DIALS]);
    for (const key of WATER_SCENE_DIALS) {
      assert.equal(result.dials[key].applied, true, key);
      assert.equal(result.dials[key].reason, undefined, key);
    }
    // The primitive-side fields are the real primitive's own.
    assert.equal(
      result.dials.waterOceanVerticalDatum.primitiveDatum,
      "ELLIPSOID",
    );
    assert.equal(primitive._verticalDatum, "ELLIPSOID");
    assert.equal(result.dials.waterTideEnabled.primitiveTideEnabled, false);
    assert.equal(primitive._tideEnabled, false);
    assert.equal(
      result.dials.waterOceanSpectrumModel.primitiveModel,
      "phillips",
    );
    assert.equal(primitive._spectrumModel, "phillips");
    assert.deepEqual(
      result.dials.waterOceanCascadeLengths.primitiveCascadeLengths,
      [300, 50, 9],
    );
    assert.deepEqual([...primitive._cascadeLengths], [300, 50, 9]);
    assert.ok(Array.isArray(result.dials.waterOceanCascadeLengths.observed));
    assert.ok(
      Array.isArray(
        result.dials.waterOceanCascadeLengths.primitiveCascadeLengths,
      ),
    );
    // The facade-side state, read independently of the entries.
    assert.equal(ocean.verticalDatum, "ELLIPSOID");
    assert.equal(ocean.tideEnabled, false);
    assert.equal(ocean.spectrumModel, "phillips");
    assert.equal(globe.water.disableWaterCollision, true);
    assert.equal(globe.water.diveDepthMeters, 120);
    assert.equal(globe.water.submersibleLightEnabled, true);
    assert.equal(globe.water.submersibleLightIntensity, 2.5);
    assert.equal(globe.water.nearSurfaceTransparency, 0.4);
    assert.equal(globe.water.vesselWakeEmitters.length, 2);
    assert.equal(globe.water.vesselWakeEnabled, true);
    assert.equal(globe.depthTestAgainstTerrain, true);
    assert.equal(scene.logarithmicDepthBuffer, true);
    // The extra read-backs.
    assert.deepEqual(result.dials.waterSubmersibleLight.observed, {
      enabled: true,
      intensity: 2.5,
    });
    assert.deepEqual(result.dials.waterVesselWakeEmitters.observed, {
      count: 2,
      enabled: true,
    });
  });

  test("without an ocean primitive the facade-only read applies and the primitive fields are undefined", async () => {
    const scene = makeScene();
    const globe = makeGlobe(scene);
    const result = await stageOn(stageWaterSceneDialsInPage, scene, {
      waterOceanVerticalDatum: "GEOID",
      waterTideEnabled: false,
      waterOceanSpectrumModel: "phillips",
      waterOceanCascadeLengths: [300, 50, 9],
    });
    assert.equal(globe.water.ocean.primitive, undefined);
    assert.deepEqual(result.notApplied, []);
    assert.equal(
      result.dials.waterOceanVerticalDatum.primitiveDatum,
      undefined,
    );
    assert.equal(result.dials.waterTideEnabled.primitiveTideEnabled, undefined);
    assert.equal(
      result.dials.waterOceanSpectrumModel.primitiveModel,
      undefined,
    );
    assert.equal(
      result.dials.waterOceanCascadeLengths.primitiveCascadeLengths,
      undefined,
    );
    // The facade took the values for the primitive it will build.
    globe.water.ocean.enabled = true;
    assert.equal(globe.water.ocean.primitive._spectrumModel, "phillips");
    assert.deepEqual(
      [...globe.water.ocean.primitive._cascadeLengths],
      [300, 50, 9],
    );
    assert.equal(globe.water.ocean.primitive._verticalDatum, "GEOID");
  });

  test("the log-depth dial reads what the setter keeps: true with fragment depth, false without", async () => {
    const withDepth = makeScene({ fragmentDepth: true });
    makeGlobe(withDepth);
    const on = await stageOn(stageWaterSceneDialsInPage, withDepth, {
      logarithmicDepthBuffer: true,
    });
    assert.equal(on.dials.logarithmicDepthBuffer.applied, true);
    assert.equal(on.dials.logarithmicDepthBuffer.observed, true);
    assert.equal(withDepth._logDepthBufferDirty, true);

    const without = makeScene({ fragmentDepth: false });
    makeGlobe(without);
    const refused = await stageOn(stageWaterSceneDialsInPage, without, {
      logarithmicDepthBuffer: true,
    });
    assert.equal(refused.dials.logarithmicDepthBuffer.applied, false);
    assert.equal(refused.dials.logarithmicDepthBuffer.observed, false);
    assert.match(
      refused.dials.logarithmicDepthBuffer.reason,
      /fragmentDepth is false/,
    );
    assert.deepEqual(refused.notApplied, ["logarithmicDepthBuffer"]);

    // Asking for false on a context without fragment depth is honest: it reads false.
    const off = await stageOn(stageWaterSceneDialsInPage, without, {
      logarithmicDepthBuffer: false,
    });
    assert.equal(off.dials.logarithmicDepthBuffer.applied, true);
  });

  test("NEGATIVE CONTROL: a facade setter that drops the value reads applied false", async () => {
    const scene = makeScene();
    makeGlobe(scene, { ocean: () => faultyOcean("dropsSpectrum") });
    const result = await stageOn(stageWaterSceneDialsInPage, scene, {
      waterOceanSpectrumModel: "phillips",
    });
    const entry = result.dials.waterOceanSpectrumModel;
    assert.equal(entry.applied, false);
    assert.equal(entry.observed, "jonswap");
    assert.match(entry.reason, /spectrumModel reads back "jonswap"/);
    assert.deepEqual(result.notApplied, ["waterOceanSpectrumModel"]);
  });

  test("NEGATIVE CONTROL: the real facade ignores a value outside its domain, which the dial reads as not applied", async () => {
    const scene = makeScene();
    const globe = makeGlobe(scene);
    const result = await stageOn(stageWaterSceneDialsInPage, scene, {
      waterOceanSpectrumModel: "pierson",
    });
    assert.equal(globe.water.ocean.spectrumModel, "jonswap");
    assert.equal(result.dials.waterOceanSpectrumModel.applied, false);
  });

  test("NEGATIVE CONTROL: cascade lengths that differ in one element read applied false", async () => {
    const result = await cascadeOffByOne(stageWaterSceneDialsInPage);
    const entry = result.dials.waterOceanCascadeLengths;
    assert.deepEqual(entry.observed, [300, 50, 10]);
    assert.equal(entry.applied, false);
    assert.deepEqual(result.notApplied, ["waterOceanCascadeLengths"]);
  });

  test("NEGATIVE CONTROL: a facade right but a primitive that disagrees reads applied false", async () => {
    const scene = makeScene();
    makeGlobe(scene, {
      ocean: () =>
        faultyOcean("none", {
          primitive: {
            _spectrumModel: "jonswap",
            _cascadeLengths: Object.freeze([300, 50, 8]),
          },
        }),
    });
    const result = await stageOn(stageWaterSceneDialsInPage, scene, {
      waterOceanSpectrumModel: "phillips",
      waterOceanCascadeLengths: [300, 50, 9],
    });
    assert.equal(result.dials.waterOceanSpectrumModel.observed, "phillips");
    assert.equal(result.dials.waterOceanSpectrumModel.applied, false);
    assert.equal(
      result.dials.waterOceanSpectrumModel.primitiveModel,
      "jonswap",
    );
    assert.equal(result.dials.waterOceanCascadeLengths.applied, false);
    assert.deepEqual(
      result.dials.waterOceanCascadeLengths.primitiveCascadeLengths,
      [300, 50, 8],
    );
  });

  test("NEGATIVE CONTROL: a dive depth with collision on reads applied false, naming the setter, and is still assigned", async () => {
    const scene = makeScene();
    const globe = makeGlobe(scene);
    const result = await stageOn(stageWaterSceneDialsInPage, scene, {
      waterDiveDepthMeters: 50,
    });
    const entry = result.dials.waterDiveDepthMeters;
    assert.equal(globe.water.disableWaterCollision, false);
    assert.equal(entry.applied, false);
    assert.equal(entry.observed, 50);
    assert.equal(globe.water.diveDepthMeters, 50);
    assert.match(entry.reason, /GlobeWater\.js:1024-1028/);
    assert.deepEqual(result.notApplied, ["waterDiveDepthMeters"]);
  });

  test("the rig's key order does not change the apply order: collision before depth", async () => {
    const { globe, result } = await diveBeforeCollision(
      stageWaterSceneDialsInPage,
    );
    assert.deepEqual(Object.keys(result.dials), [
      "waterDisableCollision",
      "waterDiveDepthMeters",
    ]);
    assert.equal(result.dials.waterDiveDepthMeters.applied, true);
    assert.equal(globe.water.diveDepthMeters, 50);

    // Collision switched back on after a dive zeroes the dive: the rig that
    // names depth first and collision false is applied collision first.
    const scene = makeScene();
    const globe2 = makeGlobe(scene);
    const reversed = await stageOn(stageWaterSceneDialsInPage, scene, {
      waterDiveDepthMeters: 50,
      waterDisableCollision: false,
    });
    assert.deepEqual(Object.keys(reversed.dials), [
      "waterDisableCollision",
      "waterDiveDepthMeters",
    ]);
    assert.equal(globe2.water.diveDepthMeters, 50);
    assert.equal(reversed.dials.waterDiveDepthMeters.applied, false);
  });

  test("a submersible lamp given as a boolean sets only the switch; vessel emitters replace the old ones", async () => {
    const scene = makeScene();
    const globe = makeGlobe(scene);
    globe.water.submersibleLightIntensity = 3;
    globe.water.addVesselWakeEmitter({ x: 1 });
    globe.water.addVesselWakeEmitter({ x: 2 });
    const result = await stageOn(stageWaterSceneDialsInPage, scene, {
      waterSubmersibleLight: true,
      waterVesselWakeEmitters: [{ x: 7, lengthMeters: 40 }],
    });
    assert.deepEqual(result.dials.waterSubmersibleLight.observed, {
      enabled: true,
      intensity: 3,
    });
    assert.equal(result.dials.waterSubmersibleLight.applied, true);
    assert.equal(globe.water.vesselWakeEmitters.length, 1);
    assert.equal(globe.water.vesselWakeEmitters[0].x, 7);
    assert.equal(result.dials.waterVesselWakeEmitters.applied, true);
    // An emitter length under the engine's floor of 2 m is clamped: not applied.
    const clamped = await stageOn(stageWaterSceneDialsInPage, scene, {
      waterVesselWakeEmitters: [{ lengthMeters: 1 }],
    });
    assert.equal(clamped.dials.waterVesselWakeEmitters.applied, false);
    assert.match(
      clamped.dials.waterVesselWakeEmitters.reason,
      /lengthMeters reads back 2/,
    );
    // An empty list clears.
    const cleared = await stageOn(stageWaterSceneDialsInPage, scene, {
      waterVesselWakeEmitters: [],
    });
    assert.equal(cleared.dials.waterVesselWakeEmitters.applied, true);
    assert.equal(cleared.dials.waterVesselWakeEmitters.observed.count, 0);
  });

  test("keys outside the module's dials are ignored and an absent viewer never throws", async () => {
    const scene = makeScene();
    makeGlobe(scene);
    const result = await stageOn(stageWaterSceneDialsInPage, scene, {
      waterOceanEnabled: true,
      waterTideEnabled: false,
    });
    assert.deepEqual(Object.keys(result.dials), ["waterTideEnabled"]);

    delete globalThis.viewer;
    const none = await stageWaterSceneDialsInPage({
      moduleUrl: WATER_SCENE_MODULE_URL,
      dials: { ...FULL },
    });
    assert.deepEqual(none.notApplied, [...WATER_SCENE_DIALS]);
    assert.match(
      none.dials.logarithmicDepthBuffer.reason,
      /not a property here/,
    );
  });
});

describe("MAIN: an ocean facade without spectrumModel or cascadeLengths", () => {
  test("the stand-in really lacks the two properties", () => {
    const ocean = new MainShapedOcean(makeScene());
    assert.equal("spectrumModel" in ocean, false);
    assert.equal("cascadeLengths" in ocean, false);
    assert.equal("verticalDatum" in ocean, true);
  });

  test("the two TIP-only dials read applied false 'is not a property here', nothing throws, the others apply", async () => {
    const { globe, result } = await mainFull(stageWaterSceneDialsInPage);
    assert.deepEqual(result.notApplied, [
      "waterOceanSpectrumModel",
      "waterOceanCascadeLengths",
    ]);
    assert.equal(
      result.dials.waterOceanSpectrumModel.reason,
      "spectrumModel is not a property here",
    );
    assert.equal(
      result.dials.waterOceanCascadeLengths.reason,
      "cascadeLengths is not a property here",
    );
    assert.equal(result.dials.waterOceanSpectrumModel.observed, undefined);
    assert.equal("spectrumModel" in globe.water.ocean, false);
    assert.equal("cascadeLengths" in globe.water.ocean, false);
    for (const key of WATER_SCENE_DIALS) {
      if (
        key !== "waterOceanSpectrumModel" &&
        key !== "waterOceanCascadeLengths"
      ) {
        assert.equal(result.dials[key].applied, true, key);
      }
    }
    assert.equal(
      result.dials.waterOceanVerticalDatum.primitiveDatum,
      "ELLIPSOID",
    );
    assert.equal(result.dials.waterTideEnabled.primitiveTideEnabled, false);
  });

  test("a globe with no water facade at all answers every water dial 'not a property here' and the two globe dials still apply", async () => {
    const scene = makeScene();
    scene.globe = { depthTestAgainstTerrain: false };
    const result = await stageOn(stageWaterSceneDialsInPage, scene, {
      ...FULL,
    });
    assert.equal(result.dials.logarithmicDepthBuffer.applied, true);
    assert.equal(result.dials.globeDepthTestAgainstTerrain.applied, true);
    for (const key of WATER_SCENE_NON_BLOCKING) {
      assert.equal(result.dials[key].applied, false, key);
      assert.match(result.dials[key].reason, /is not a property here/, key);
    }
  });
});

describe("inertness mutants: each clause made unreachable turns its case red", () => {
  test("(a) the element-wise compare always true: the off-by-one cascade reads applied", async () => {
    const real = await cascadeOffByOne(stageWaterSceneDialsInPage);
    assert.equal(real.dials.waterOceanCascadeLengths.applied, false);
    const mutant = await importMutated(MODULE_FILE, [
      [
        "const sameValue = (a, b) => {",
        "const sameValue = (a, b) => {\n    return true;",
      ],
    ]);
    const mutated = await cascadeOffByOne(mutant.stageWaterSceneDialsInPage);
    assert.equal(
      mutated.dials.waterOceanCascadeLengths.applied,
      true,
      "the mutant must flip the case the spec requires to be red",
    );
  });

  test("(b) the apply-order sort removed: the dive is applied before the collision switch", async () => {
    const mutant = await importMutated(MODULE_FILE, [
      [
        "const keys = ORDER.filter((k) => requested[k] !== undefined);",
        "const keys = Object.keys(requested).filter((k) => ORDER.includes(k));",
      ],
    ]);
    const { result } = await diveBeforeCollision(
      mutant.stageWaterSceneDialsInPage,
    );
    assert.deepEqual(Object.keys(result.dials), [
      "waterDiveDepthMeters",
      "waterDisableCollision",
    ]);
    assert.equal(result.dials.waterDiveDepthMeters.applied, false);
  });

  test("(c) the 'not a property' check unreachable: the MAIN leg reads the TIP-only dials as applied", async () => {
    const mutant = await importMutated(MODULE_FILE, [
      [
        "  const put = (target, property, value) => {\n    if (!has(target, property)) {",
        "  const put = (target, property, value) => {\n    if (false && !has(target, property)) {",
      ],
    ]);
    const { result } = await mainFull(mutant.stageWaterSceneDialsInPage);
    // With a primitive present the primitive check still fails the dial, but
    // the answer is no longer the one the MAIN leg requires.
    assert.notEqual(
      result.dials.waterOceanSpectrumModel.reason,
      "spectrumModel is not a property here",
    );
    // With no primitive the mutant creates the missing property and reads it.
    const scene = makeScene();
    makeGlobe(scene, { ocean: (s) => new MainShapedOcean(s) });
    const bare = await stageOn(mutant.stageWaterSceneDialsInPage, scene, {
      waterOceanSpectrumModel: "phillips",
      waterOceanCascadeLengths: [300, 50, 9],
    });
    assert.equal(bare.dials.waterOceanSpectrumModel.applied, true);
    assert.equal(bare.dials.waterOceanCascadeLengths.applied, true);
  });

  test("(d) the primitive agreement check unreachable: a disagreeing primitive reads applied", async () => {
    const mutant = await importMutated(MODULE_FILE, [
      [
        "if (entry.applied && !sameValue(value, entry.requested)) {",
        "if (false && entry.applied && !sameValue(value, entry.requested)) {",
      ],
    ]);
    const scene = makeScene();
    makeGlobe(scene, {
      ocean: () =>
        faultyOcean("none", { primitive: { _spectrumModel: "jonswap" } }),
    });
    const result = await stageOn(mutant.stageWaterSceneDialsInPage, scene, {
      waterOceanSpectrumModel: "phillips",
    });
    assert.equal(result.dials.waterOceanSpectrumModel.applied, true);
  });

  test("(e) the collision gate on the dive unreachable: a dive with collision on reads applied", async () => {
    const mutant = await importMutated(MODULE_FILE, [
      ["if (collisionOn) {", "if (false && collisionOn) {"],
    ]);
    const scene = makeScene();
    makeGlobe(scene);
    const result = await stageOn(mutant.stageWaterSceneDialsInPage, scene, {
      waterDiveDepthMeters: 50,
    });
    assert.equal(result.dials.waterDiveDepthMeters.applied, true);
  });
});

// The kit's domain for waterOceanCascadeLengths against the engine's own rule
// (OceanTideAtlasHelper.js:61-82, the normalisation the ocean facade
// (GlobeWaterOcean.js:711-724) and the primitive (OceanSpectrumProperties.js:93-100)
// both apply): for a three-number list the Node domain takes exactly what the
// engine takes, so a list the page is sent is a list the engine stores, and a list
// the engine would silently drop never reaches a browser.
describe("the cascade-lengths domain agrees with the engine's normalisation", () => {
  const CANDIDATES = [
    [250, 42, 7],
    [300, 50, 9],
    [1, 1, 1],
    [0.5, 0.25, 0.125],
    [0, 42, 7],
    [250, 0, 7],
    [250, 42, 0],
    [-250, 42, 7],
    [250, -42, 7],
    [250, 42, -7],
    [250, 42, Number.NaN],
    [250, Number.POSITIVE_INFINITY, 7],
    [Number.NEGATIVE_INFINITY, 42, 7],
  ];

  async function engineNormaliser() {
    const { normalizeOceanCascadeLengths } = await import(
      new URL(
        `file:///${path.join(ENGINE_SCENE, "OceanTideAtlasHelper.js").replace(/\\/g, "/")}`,
      ).href
    );
    return normalizeOceanCascadeLengths;
  }

  test("every three-number list: the domain takes it if and only if the engine stores it, and the engine stores the same three numbers", async () => {
    const normalise = await engineNormaliser();
    for (const list of CANDIDATES) {
      const engine = normalise(list);
      const kit =
        waterSceneDialViolations({ waterOceanCascadeLengths: list }).length ===
        0;
      assert.equal(
        kit,
        engine !== undefined,
        `${JSON.stringify(list)}: the kit domain says ${kit}, the engine stored ${JSON.stringify(engine)}`,
      );
      if (engine !== undefined) {
        assert.deepEqual(Array.from(engine), list);
      }
    }
  });

  test("INERTNESS: a domain that lets a zero length through disagrees with the engine on [0, 42, 7]", async () => {
    const normalise = await engineNormaliser();
    const mutant = await importMutated(MODULE_FILE, [
      [
        "v.every((n) => isFiniteNumber(n) && n > 0),",
        "v.every((n) => isFiniteNumber(n) && n >= 0),",
      ],
    ]);
    const list = [0, 42, 7];
    assert.equal(normalise(list), undefined, "the engine drops a zero length");
    assert.equal(
      mutant.waterSceneDialViolations({ waterOceanCascadeLengths: list })
        .length,
      0,
      "the mutant domain takes it",
    );
    assert.equal(
      waterSceneDialViolations({ waterOceanCascadeLengths: list }).length,
      1,
      "the real domain refuses it",
    );
  });
});
