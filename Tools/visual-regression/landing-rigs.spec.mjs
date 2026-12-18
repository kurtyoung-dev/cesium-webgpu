// landing-rigs.spec.mjs - lane KT. Pure Node: no browser, no GPU.
//
// @purpose Drives the real rig-registry.mjs over the real rigs/ directory and asserts the eight landing-cell rigs load, validate, and say what the landing plan needs of them: the flight camera and dials, the night rig differing from the noon rig by the clock alone, the sky-only rig with clouds off and clock steps, the single-deck 4x MSAA orbital rig, the pinned and HDR default views, the viewer-page horizon twin, the water teardown scene, and (round 5, K5-5) the clock-pinned twins of globe-default and globe-horizon with their clock-pin setup, and (DX-KIT-2D-CV-RIG-PINNED-CAMERA) that the 2D and Columbus identity rigs pin a camera framing the whole map.
// @status ACTIVE
//
// EVERY ASSERTION READS OUTPUT OF THE REAL MODULES. `loadRigs()` dynamically
// imports the actual files under `rigs/`; `validateRig`, `replayKeyFor` and
// `generateScenesJson` are the real functions. Nothing greps rig source text.
// The registry's SIZE is not pinned here (rig-registry.spec.mjs owns the one
// census); this spec asserts the presence and the content of the new rigs.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { landingStagePayload } from "./lib/landing-cell-stage.mjs";
import { ProbeRefusal } from "./lib/probe-refusal.mjs";
import {
  RIG_TAGS,
  generateScenesJson,
  loadRigs,
  replayKeyFor,
  rigById,
  scenesJsonPath,
  validateRig,
} from "./lib/rig-registry.mjs";
import { createSceneIdentity, sha256 } from "./lib/visual-gate-policy.mjs";

const NEW_IDS = Object.freeze([
  "cloud-flight-multideck-hdr-1080p",
  "cloud-underside-night-cov055",
  "sky-only-sun-change",
  "orbital-fulldisc-6608km-msaa4-single-deck",
  "default-3d-pinned",
  "default-3d-hdr",
  "globe-horizon-viewer",
  "water-coast-50km-enhanced-ocean",
]);

const DEG = Math.PI / 180;
const rigs = await loadRigs();
const byId = (id) => {
  const rig = rigById(rigs, id);
  assert.ok(rig, `rig ${id} is not in the registry`);
  return rig;
};

test("R1: every new rig is in the registry, valid, and the water tag exists", () => {
  assert.ok(RIG_TAGS.includes("water"), "RIG_TAGS must admit `water`");
  for (const id of NEW_IDS) {
    const rig = byId(id);
    assert.deepEqual(validateRig(rig), [], `${id} has violations`);
    assert.equal(rigs.filter((r) => r.id === id).length, 1, `${id} duplicated`);
  }
  for (const rig of rigs) {
    assert.deepEqual(validateRig(rig), [], `${rig.id} has violations`);
  }
});

test("R1: each new rig declares clock, readiness, a viewport and a complete-or-null camera", () => {
  for (const id of NEW_IDS) {
    const rig = byId(id);
    assert.equal(typeof rig.clock, "string", `${id} clock`);
    assert.ok(Number.isFinite(Date.parse(rig.clock)), `${id} clock parses`);
    assert.ok(rig.readiness && rig.readiness.frames > 0, `${id} readiness`);
    assert.ok(rig.viewport.width > 0 && rig.viewport.height > 0, `${id} view`);
    assert.ok(rig.description.length > 20, `${id} description`);
    assert.ok(rig.renderers.length > 0, `${id} renderers`);
    if (rig.camera !== null) {
      for (const k of ["lon", "lat", "height", "heading", "pitch", "roll"]) {
        assert.ok(Number.isFinite(rig.camera[k]), `${id} camera.${k}`);
      }
    }
  }
});

test("R2: the night rig differs from the noon rig in the clock alone", () => {
  const noon = byId("cloud-underside-noon-cov055");
  const night = byId("cloud-underside-night-cov055");
  assert.deepEqual(night.camera, noon.camera);
  assert.deepEqual(night.dials, noon.dials);
  assert.deepEqual(night.viewport, noon.viewport);
  assert.deepEqual(night.readiness, noon.readiness);
  assert.notEqual(night.clock, noon.clock);
  // BEHAVIOUR_CELOS R2 says "12 h later"; the rig's instant is 06:20Z on the
  // SAME date as the noon rig's 18:20Z, i.e. 12 h earlier. Either is solar
  // midnight; the spec pins the half-day separation, not its sign.
  assert.equal(
    Math.abs(Date.parse(night.clock) - Date.parse(noon.clock)),
    12 * 3600 * 1000,
    "the night clock is exactly half a day from noon",
  );
  assert.notEqual(replayKeyFor(night), replayKeyFor(noon));
});

test("R3: the E-O rig is the orbital full disc plus exactly two dials", () => {
  const base = byId("orbital-fulldisc-6608km");
  const eo = byId("orbital-fulldisc-6608km-msaa4-single-deck");
  assert.deepEqual(eo.camera, base.camera);
  assert.equal(eo.clock, base.clock);
  assert.deepEqual(eo.viewport, base.viewport);
  assert.deepEqual(eo.readiness, base.readiness);
  assert.deepEqual(eo.disc, base.disc);
  assert.deepEqual(eo.dials, {
    ...base.dials,
    cloudMultiDeck: false,
    msaaSamples: 4,
  });
});

test("R4: the default views are pinned to a clock and differ by HDR alone", () => {
  const pinned = byId("default-3d-pinned");
  const hdr = byId("default-3d-hdr");
  assert.notEqual(pinned.clock, null);
  assert.notEqual(hdr.clock, null);
  assert.equal(pinned.clock, hdr.clock);
  assert.deepEqual(pinned.camera, hdr.camera);
  assert.deepEqual(pinned.viewport, hdr.viewport);
  assert.deepEqual(pinned.readiness, hdr.readiness);
  assert.deepEqual(
    { ...(pinned.dials ?? {}), highDynamicRange: true },
    hdr.dials,
  );
  assert.equal(pinned.dials?.highDynamicRange, undefined);
  for (const rig of [pinned, hdr]) {
    assert.ok(rig.renderers.includes("webgl"), `${rig.id} webgl`);
    assert.ok(rig.renderers.includes("webgpu"), `${rig.id} webgpu`);
  }
});

test("R5: the sky-only rig has clouds off, no cloud dial and later clock steps", () => {
  const rig = byId("sky-only-sun-change");
  assert.equal(rig.dials.cloudsEnabled, false);
  assert.deepEqual(
    Object.keys(rig.dials).filter((k) => /^cloud(?!sEnabled$)[A-Z]/.test(k)),
    [],
  );
  const steps = rig.dials.clockSteps;
  assert.ok(Array.isArray(steps) && steps.length >= 2);
  const start = Date.parse(rig.clock);
  let last = start;
  for (const s of steps) {
    const t = Date.parse(s);
    assert.ok(t > last, `step ${s} is later than the one before it`);
    last = t;
  }
});

test("R6: the flight rig reads the E4 flight cell", () => {
  const rig = byId("cloud-flight-multideck-hdr-1080p");
  assert.equal(rig.camera.lon, -100);
  assert.equal(rig.camera.lat, 40);
  assert.equal(rig.camera.height, 2500);
  assert.equal(rig.camera.heading, 0);
  assert.ok(Math.abs(rig.camera.pitch - -12 * DEG) < 1e-12);
  assert.equal(rig.clock, "2026-06-21T21:40:00Z");
  assert.deepEqual(rig.viewport, { width: 1920, height: 1080 });
  assert.equal(rig.dials.cloudMultiDeck, true);
  assert.equal(rig.dials.highDynamicRange, true);
  assert.equal(rig.dials.msaaSamples, 4);
});

test("the viewer-page horizon twin and the water scene say what the cells need", () => {
  const horizon = byId("globe-horizon-viewer");
  assert.equal(horizon.page, "Apps/CesiumViewer/index.html");
  assert.equal(horizon.camera.height, 80000);
  assert.notEqual(horizon.clock, null);
  const water = byId("water-coast-50km-enhanced-ocean");
  assert.deepEqual(water.tags, ["water"]);
  assert.equal(water.dials.enableEnhancedOcean, true);
  assert.equal(water.dials.waterQualityPreset, "HIGH");
  assert.deepEqual(water.dials.tierSwitch.values, ["LOW", "HIGH"]);
  assert.ok(water.dials.resizeLadder.length >= 2);
});

test("new rig keys are distinct from each other", () => {
  const keys = new Set(NEW_IDS.map((id) => replayKeyFor(byId(id))));
  assert.equal(keys.size, NEW_IDS.length);
});

test("R7: scenes.json is still reproduced byte for byte", () => {
  assert.equal(
    generateScenesJson(rigs),
    readFileSync(scenesJsonPath(), "utf8"),
  );
});

// ---------------------------------------------------------------------------
// Round 2 (after Ettenmoors pass 1): the rigs pinned against their SOURCES,
// not against themselves. The expected values below are transcribed from the
// source each rig claims, never from the rig file: the banked E4 driver
// (`e4-driver.mjs`, sha256 b01c1140...fafecd, `CELLS.flight` and
// `ASTRA_CLOUD`, whose `cloudType: "CUMULUS"` the driver resolved to
// `CloudType.CUMULUS`, 0) and the water lane's job sheet (`EDGE_LEG_WATER.md`
// leg 2, row `water-coast-50km`, clock 2026-06-21T16:00:00Z with `pinClock`).
// ---------------------------------------------------------------------------

/** The E4 driver's flight cell as dials (its page had no terrain: ellipsoid). */
const E4_FLIGHT_DIALS = Object.freeze({
  cloudType: 0,
  cloudCoverage: 0.6,
  cloudDensity: 0.35,
  cloudLayerBottom: 1500,
  cloudLayerTop: 4000,
  cloudWindSpeed: 0,
  cloudVolumetricQuality: "high",
  cloudWeatherMap: false,
  cloudAerialMode: "physical",
  cloudAmbientSource: "sky-lut",
  cloudMultiDeck: true,
  highDynamicRange: true,
  msaaSamples: 4,
  globeEnableLighting: true,
  skyAtmosphereMultipleScattering: true,
  imagery: "naturalEarth",
  terrain: "ellipsoid",
});

test("R6b: the flight rig carries the E4 flight cell's full dial set and nothing else", () => {
  const rig = byId("cloud-flight-multideck-hdr-1080p");
  assert.deepEqual({ ...rig.dials }, { ...E4_FLIGHT_DIALS });
});

test("R8: the water rig is the EDGE_LEG_WATER.md water-coast-50km row plus the enhanced ocean", () => {
  const rig = byId("water-coast-50km-enhanced-ocean");
  assert.deepEqual(
    { ...rig.camera },
    {
      lon: -122.45,
      lat: 37.75,
      height: 50000,
      heading: 0,
      pitch: -1.2,
      roll: 0,
    },
  );
  assert.equal(rig.clock, "2026-06-21T16:00:00Z");
  assert.deepEqual({ ...rig.viewport }, { width: 1280, height: 720 });
  assert.equal(rig.dials.terrain, "ellipsoid");
  assert.equal(rig.dials.globalWaterMask, true);
  assert.equal(rig.dials.pinClock, true);
  assert.deepEqual(rig.renderers, ["webgl", "webgpu"]);
});

test("R5b: the sky-only rig shows the sky box, the sky atmosphere and the sun", () => {
  const rig = byId("sky-only-sun-change");
  assert.equal(rig.dials.skyBoxShow, true);
  assert.equal(rig.dials.skyAtmosphereShow, true);
  assert.equal(rig.dials.sunShow, true);
});

test("R4b: default-3d-pinned is default-3d with only the clock pinned", () => {
  const strip = (rig) => {
    const copy = JSON.parse(JSON.stringify(rig));
    for (const key of ["id", "description", "declaredBy", "clock"]) {
      delete copy[key];
    }
    return copy;
  };
  assert.deepEqual(strip(byId("default-3d-pinned")), strip(byId("default-3d")));
  assert.equal(byId("default-3d").clock, null);
});

test("R4c: the 2D and Columbus identity rigs are default-3d-pinned with only the scene mode dial", () => {
  const strip = (rig) => {
    const copy = JSON.parse(JSON.stringify(rig));
    for (const key of ["id", "description", "declaredBy", "dials", "camera"]) {
      delete copy[key];
    }
    return copy;
  };
  const base = byId("default-3d-pinned");
  assert.equal(base.dials, undefined, "the 3D rig carries no dials");
  for (const [id, mode] of [
    ["default-2d-pinned", "SCENE2D"],
    ["default-columbus-pinned", "COLUMBUS_VIEW"],
  ]) {
    const rig = byId(id);
    assert.deepEqual(validateRig(rig), [], `${id} has violations`);
    assert.equal(rigs.filter((r) => r.id === id).length, 1, `${id} duplicated`);
    assert.deepEqual(rig.dials, { sceneMode: mode }, `${id} dials`);
    assert.deepEqual(strip(rig), strip(base), `${id} differs beyond the mode`);
    // DX-KIT-2D-CV-RIG-PINNED-CAMERA: the camera is the one thing the mode
    // rigs add to the 3D rig (R4d pins what it must frame).
    assert.equal(base.camera, null, "the 3D rig keeps the page's home view");
    assert.notEqual(rig.camera, null, `${id} pins a camera`);
    assert.notEqual(rig.description, base.description);
    assert.notEqual(rig.declaredBy, base.declaredBy);
  }
  assert.notEqual(
    replayKeyFor(byId("default-2d-pinned")),
    replayKeyFor(byId("default-columbus-pinned")),
    "the two modes are different replays",
  );
  assert.notEqual(replayKeyFor(byId("default-2d-pinned")), replayKeyFor(base));
});

// R4d (DX-KIT-2D-CV-RIG-PINNED-CAMERA): the pinned camera of the 2D and
// Columbus identity rigs frames the WHOLE map. The framing is derived here
// from first principles, not read back from the rig: the geographic map plane
// is 2 * pi * R wide and pi * R tall (R = the WGS84 equatorial radius, so
// y = lat * R in radians), `Camera.setView` in 2D sets the orthographic
// frustum width to the destination height (`CameraHelpers.js` setView2D:
// left = -z / 2) with the top/bottom ratio of the drawing buffer, and the
// Columbus camera is the default 60-degree perspective frustum
// (`Camera.js:217`), whose fov applies to the larger dimension of a wide frame
// (`PerspectiveFrustum.js`), looking straight down from the destination
// height. A margin is the distance from a map edge to the frame edge, in
// pixels: negative is cropped map, positive is black (2D scrolls infinitely
// to the east and west, so there the side margins are repeated imagery).
const WGS84_RADIUS = 6378137;
const COLUMBUS_FOV = 60 * DEG;

function wholeMapMargins(rig, mode) {
  assert.ok(rig.camera, `${rig.id} must pin a camera`);
  const { lon, lat, height } = rig.camera;
  const { width: vw, height: vh } = rig.viewport;
  const mapHalfW = Math.PI * WGS84_RADIUS;
  const mapHalfH = mapHalfW / 2;
  // The 2D map repeats to the east and west, so its longitude cannot crop it.
  const centreX = mode === "2d" ? 0 : lon * DEG * WGS84_RADIUS;
  const centreY = lat * DEG * WGS84_RADIUS;
  const halfW =
    mode === "2d" ? height / 2 : height * Math.tan(COLUMBUS_FOV / 2);
  const halfH = (halfW * vh) / vw;
  const toPxX = vw / (2 * halfW);
  const toPxY = vh / (2 * halfH);
  return {
    left: (halfW - centreX - mapHalfW) * toPxX,
    right: (halfW + centreX - mapHalfW) * toPxX,
    top: (halfH + centreY - mapHalfH) * toPxY,
    bottom: (halfH - centreY - mapHalfH) * toPxY,
  };
}

function assertWholeMapFramed(rig, mode) {
  const margins = wholeMapMargins(rig, mode);
  for (const [edge, px] of Object.entries(margins)) {
    assert.ok(
      px >= 0,
      `${rig.id}: the ${edge} of the map is cropped by ${(-px).toFixed(1)} px`,
    );
  }
  // Not a distant speck: the whole map fills the frame to within a few
  // percent, so a regression to a much higher camera is also red.
  assert.ok(margins.left <= 16 && margins.right <= 16, `${rig.id} sides`);
  assert.ok(margins.top <= 64 && margins.bottom <= 64, `${rig.id} top/bottom`);
  return margins;
}

test("R4d: the 2D and Columbus identity rigs pin a camera that frames the whole map", () => {
  for (const [id, mode] of [
    ["default-2d-pinned", "2d"],
    ["default-columbus-pinned", "cv"],
  ]) {
    const rig = byId(id);
    const camera = rig.camera;
    for (const key of ["lon", "lat", "height", "heading", "pitch", "roll"]) {
      assert.ok(Number.isFinite(camera[key]), `${id} camera.${key}`);
    }
    assert.ok(camera.height > 0, `${id} camera height`);
    assert.equal(camera.heading, 0, `${id} north up`);
    assert.equal(camera.pitch, -Math.PI / 2, `${id} straight down`);
    assert.equal(camera.roll, 0, `${id} roll`);
    assertWholeMapFramed(rig, mode);
    // The stage reads exactly this camera from the rig.
    assert.deepEqual(landingStagePayload(rig).camera, { ...camera }, id);
  }
  // The two modes' heights differ: a 2D frustum width is not a perspective
  // height, so one number cannot serve both.
  assert.notEqual(
    byId("default-2d-pinned").camera.height,
    byId("default-columbus-pinned").camera.height,
  );
});

test("R4d: inertness mutants - a dropped, too-low or off-centre camera turns the framing check red", () => {
  for (const [id, mode] of [
    ["default-2d-pinned", "2d"],
    ["default-columbus-pinned", "cv"],
  ]) {
    const rig = byId(id);
    assert.doesNotThrow(() => assertWholeMapFramed(rig, mode), id);
    for (const [label, mutant] of [
      ["camera: null (the old rig)", { ...rig, camera: null }],
      [
        "half the height",
        { ...rig, camera: { ...rig.camera, height: rig.camera.height / 2 } },
      ],
      [
        "the default rectangle's centre (-82.5, 35)",
        { ...rig, camera: { ...rig.camera, lon: -82.5, lat: 35 } },
      ],
    ]) {
      assert.throws(
        () => assertWholeMapFramed(mutant, mode),
        (error) => error instanceof assert.AssertionError,
        `${id} with ${label} must fail the framing check`,
      );
    }
  }
});

// ---------------------------------------------------------------------------
// R9 (ROUND 5, K5-5): the clock-pinned twins of globe-default and
// globe-horizon. Lead addition (Celos, round 5), written from the seat's item
// text and the accepted baseline manifest, not from the rig files.
// ---------------------------------------------------------------------------

const TWINS = Object.freeze({
  "globe-default-clock-pinned": "globe-default",
  "globe-horizon-clock-pinned": "globe-horizon",
});

// Originals that now carry their twin's pin themselves, so the twin adds no
// capture of its own (R10 below pins every wave-end globe scene but the named
// wall-clock ones).
const ABSORBED_TWINS = new Set(["globe-horizon-clock-pinned"]);

// The fields a twin may differ from its original in.
const TWIN_FIELDS = Object.freeze([
  "id",
  "description",
  "declaredBy",
  "tags",
  "clock",
  "setupFile",
  "setupParams",
  "legacyOrder",
  "legacyExtraOrder",
]);

test("R9: each twin is its original with the clock pinned through the clock-pin setup, and nothing else", () => {
  for (const [twinId, originalId] of Object.entries(TWINS)) {
    const twin = byId(twinId);
    const original = byId(originalId);
    assert.deepEqual(validateRig(twin), []);
    const strip = (rig) => {
      const copy = JSON.parse(JSON.stringify(rig));
      for (const key of TWIN_FIELDS) {
        delete copy[key];
      }
      return copy;
    };
    assert.deepEqual(strip(twin), strip(original), twinId);
    if (ABSORBED_TWINS.has(twinId)) {
      assert.equal(
        original.clock,
        twin.clock,
        `${originalId} is pinned at its twin's instant`,
      );
      assert.equal(original.setupFile, twin.setupFile);
      assert.deepEqual(original.setupParams, twin.setupParams);
    } else {
      assert.equal(
        original.clock,
        null,
        `${originalId} follows the wall clock`,
      );
    }
    assert.equal(typeof twin.clock, "string");
    assert.deepEqual(twin.setupParams, { pinnedTimeIso: twin.clock });
    assert.equal(twin.setupFile, "scenes/clock-pin-setup.js");
    assert.deepEqual(twin.legacyExtraOrder, ["setupFile", "setupParams"]);
    // Held out of scenes.json until its baselines exist.
    assert.ok(!twin.tags.includes("wave-end"), `${twinId} is not wave-end`);
    assert.ok(twin.tags.includes("globe"));
    assert.ok(original.tags.includes("wave-end"));
  }
});

test("R9: the globe-default twin's instant is the capturedAt its accepted baselines record", () => {
  const manifest = JSON.parse(
    readFileSync(new URL("./baseline/manifest.json", import.meta.url), "utf8"),
  );
  for (const renderer of ["webgl", "webgpu"]) {
    const entry = manifest.entries[`globe-default:${renderer}`];
    assert.ok(entry, `globe-default:${renderer} is in the manifest`);
    assert.equal(
      `${entry.capturedAt.slice(0, 19)}Z`,
      byId("globe-default-clock-pinned").clock,
      `the ${renderer} baseline's capturedAt, to the second`,
    );
  }
});

test("R9: the globe-horizon twin's instant is local solar noon at its camera, on the same date", () => {
  const twin = byId("globe-horizon-clock-pinned");
  const at = new Date(twin.clock);
  const utcHours = at.getUTCHours() + at.getUTCMinutes() / 60;
  const noon = 12 - twin.camera.lon / 15;
  assert.ok(
    Math.abs(utcHours - noon) < 1 / 60,
    `${twin.clock} is within a minute of ${noon} h UTC`,
  );
  assert.equal(
    twin.clock.slice(0, 10),
    byId("globe-default-clock-pinned").clock.slice(0, 10),
  );
});

// The twins whose original does not carry their pin yet; an absorbed twin
// never enters scenes.json (the test after this one).
const PROMOTABLE_TWINS = Object.freeze(
  Object.fromEntries(
    Object.entries(TWINS).filter(([twinId]) => !ABSORBED_TWINS.has(twinId)),
  ),
);

test("R9: tagging a promotable twin wave-end adds exactly its entry to scenes.json, right after its original", () => {
  const promoted = rigs.map((rig) =>
    Object.hasOwn(PROMOTABLE_TWINS, rig.id)
      ? { ...rig, tags: [...rig.tags, "wave-end"] }
      : rig,
  );
  const live = JSON.parse(readFileSync(scenesJsonPath(), "utf8"));
  const next = JSON.parse(generateScenesJson(promoted));
  const names = next.scenes.map((scene) => scene.name);
  assert.ok(Object.keys(PROMOTABLE_TWINS).length > 0);
  for (const [twinId, originalId] of Object.entries(PROMOTABLE_TWINS)) {
    assert.equal(names.indexOf(twinId), names.indexOf(originalId) + 1);
    const entry = next.scenes.find((scene) => scene.name === twinId);
    assert.equal(entry.setupFile, "scenes/clock-pin-setup.js");
    assert.deepEqual(entry.setupParams, {
      pinnedTimeIso: byId(twinId).clock,
    });
  }
  assert.deepEqual(
    {
      ...next,
      scenes: next.scenes.filter((scene) => !Object.hasOwn(TWINS, scene.name)),
    },
    live,
    "every other entry and field is unchanged",
  );
});

test("R9: no two wave-end scenes render the same scene, so an absorbed twin cannot be promoted", () => {
  // What the wave-end runner renders of a scene is its scene identity
  // (capture-and-diff's sceneIdentityForRun) less the name: the scenes.json
  // entry and its setup file's bytes, under the settings one run shares.
  const run = {
    baseUrl: "http://localhost/",
    settleFrames: 1,
    viewport: { width: 1, height: 1 },
  };
  const setupText = (file) =>
    readFileSync(new URL(`./${file}`, import.meta.url), "utf8");
  const setupSha256 = (entry) =>
    typeof entry.setupFile === "string"
      ? sha256(setupText(entry.setupFile))
      : null;
  const renderKey = (entry) =>
    createSceneIdentity(
      { ...entry, name: "" },
      { ...run, setupFileSha256: setupSha256(entry) },
    );
  const duplicates = (set) => {
    const seen = new Map();
    const found = [];
    for (const entry of JSON.parse(generateScenesJson(set)).scenes) {
      const key = renderKey(entry);
      if (seen.has(key)) {
        found.push(`${seen.get(key)} = ${entry.name}`);
      } else {
        seen.set(key, entry.name);
      }
    }
    return found;
  };
  assert.deepEqual(duplicates(rigs), []);
  // The guard is live: promoting an absorbed twin adds its original again.
  assert.ok(ABSORBED_TWINS.size > 0);
  for (const twinId of ABSORBED_TWINS) {
    const promoted = rigs.map((rig) =>
      rig.id === twinId ? { ...rig, tags: [...rig.tags, "wave-end"] } : rig,
    );
    assert.deepEqual(duplicates(promoted), [`${TWINS[twinId]} = ${twinId}`]);
  }
  // It reads what the page renders, not the rig: a clone that differs only in
  // a field scenes.json drops (here the viewport) is the same scene.
  const original = byId("mid-distance-12mm");
  const clone = {
    ...original,
    id: "mid-distance-12mm-clone",
    description: "the same scene under another name",
    viewport: { width: 1280, height: 720 },
  };
  assert.notEqual(
    replayKeyFor(clone),
    replayKeyFor({ ...original, id: clone.id }),
  );
  assert.deepEqual(duplicates([...rigs, clone]), [
    "mid-distance-12mm = mid-distance-12mm-clone",
  ]);
});

// The setup file, run the way capture-and-diff's applyScene runs it
// (`new Function("params", src)(params)`), against a fake split-screen page.
const CLOCK_PIN_SETUP = readFileSync(
  new URL("./scenes/clock-pin-setup.js", import.meta.url),
  "utf8",
);

function clockPage({
  holds = true,
  preload = () => Promise.resolve(),
  icrfLoads = true,
} = {}) {
  class JulianDate {
    constructor(seconds) {
      this.s = seconds;
    }
    static fromIso8601(text) {
      return new JulianDate(Date.parse(text) / 1000);
    }
    static clone(date) {
      return new JulianDate(date.s);
    }
    static equals(a, b) {
      return !!a && !!b && a.s === b.s;
    }
    static addDays(date, days) {
      return new JulianDate(date.s + days * 86400);
    }
  }
  class TimeInterval {
    constructor({ start, stop }) {
      this.start = start;
      this.stop = stop;
    }
  }
  // Every ICRF preload the setup asks for, in order, and the intervals whose
  // data arrived.
  const preloads = [];
  const loaded = [];
  const viewer = (shouldAnimate) => {
    const clock = { shouldAnimate, _time: new JulianDate(0) };
    Object.defineProperty(clock, "currentTime", {
      get() {
        return this._time;
      },
      set(value) {
        // A page whose clock ignores the assignment (the negative control).
        if (holds) {
          this._time = value;
        }
      },
    });
    return { clock, scene: { requestRender() {} } };
  };
  return {
    Cesium: {
      JulianDate,
      TimeInterval,
      Transforms: {
        // Like the engine's: it resolves even when the data does not arrive
        // (a failed chunk fetch is swallowed); only the ICRF matrix tells.
        preloadIcrfFixed(interval) {
          preloads.push(interval);
          return Promise.resolve(preload(interval)).then(() => {
            if (icrfLoads) {
              loaded.push(interval);
            }
          });
        },
        // Undefined, as the engine's is, until data covering the date is in.
        computeIcrfToFixedMatrix(date) {
          const covered = loaded.some(
            (interval) =>
              interval.start.s <= date.s && date.s <= interval.stop.s,
          );
          return covered ? { icrfToFixed: true } : undefined;
        },
      },
    },
    webglViewer: viewer(true),
    webgpuViewer: viewer(false),
    preloads,
  };
}

async function runClockPin(page, params) {
  const previous = globalThis.window;
  const previousRaf = globalThis.requestAnimationFrame;
  globalThis.window = page;
  globalThis.requestAnimationFrame = (callback) => setImmediate(callback);
  try {
    // eslint-disable-next-line no-new-func
    return await new Function("params", CLOCK_PIN_SETUP)(params);
  } finally {
    globalThis.window = previous;
    globalThis.requestAnimationFrame = previousRaf;
  }
}

test("R9: the clock-pin setup freezes both viewers at the twin's instant", async () => {
  const page = clockPage();
  const twin = byId("globe-horizon-clock-pinned");
  await runClockPin(page, twin.setupParams);
  for (const viewer of [page.webglViewer, page.webgpuViewer]) {
    assert.equal(viewer.clock.shouldAnimate, false);
    assert.equal(viewer.clock.currentTime.s, Date.parse(twin.clock) / 1000);
  }
});

test("R9: the clock-pin setup fails loudly when the clock does not hold or no instant is given", async () => {
  await assert.rejects(
    runClockPin(clockPage({ holds: false }), {
      pinnedTimeIso: "2026-07-18T20:10:00Z",
    }),
    /did not hold 2026-07-18T20:10:00Z/,
  );
  await assert.rejects(
    async () => runClockPin(clockPage(), {}),
    /pinnedTimeIso is required/,
  );
});

// ---------------------------------------------------------------------------
// R10: the wave-end scenes render a pinned instant. The split-screen page's
// clock stands still at the instant the page was built, so a wave-end scene
// without a pin shows the sun, night side and star field of the moment its
// run started, and two runs of one build differ. Written from the measured
// drift (Hanna's DIAGNOSIS.md, wave 1217b), not from the rig files.
// ---------------------------------------------------------------------------

// The wave-end scenes still on the wall clock, each with what its pin waits on.
const WALL_CLOCK_WAVE_END = Object.freeze({
  "globe-default":
    "its accepted baselines carry the unpinned identity; the clock-pinned twin is the route, with a reviewed baseline re-key",
  "high-density-5k-spheres":
    "its banked PNGs are not manifest-listed; the pin lands with its first reviewed baselines",
});

// Setup files that pin both viewers' clocks to setupParams.pinnedTimeIso.
const PINNING_SETUPS = Object.freeze([
  "scenes/clock-pin-setup.js",
  "scenes/wgs84-setup.js",
  "scenes/subsystem-parity-setup.js",
]);

// The five baseline-less globe scenes the pin was written for.
const PINNED_GLOBE_SCENES = Object.freeze([
  "globe-zoomed-mountain",
  "globe-horizon",
  "wgs84-orbit",
  "wgs84-close",
  "mid-distance-12mm",
]);

// Solar elevation in degrees at (lon, lat) and a UTC instant: declination from
// the day of the year, hour angle from mean solar time. Good to a few degrees,
// which is all a daylight floor needs.
function solarElevationDeg(lon, lat, iso) {
  const at = new Date(iso);
  const dayOfYear =
    (Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()) -
      Date.UTC(at.getUTCFullYear(), 0, 0)) /
    86400000;
  const declination =
    23.44 * DEG * Math.sin((2 * Math.PI * (284 + dayOfYear)) / 365);
  const utcHours =
    at.getUTCHours() + at.getUTCMinutes() / 60 + at.getUTCSeconds() / 3600;
  const hourAngle = (utcHours + lon / 15 - 12) * 15 * DEG;
  const phi = lat * DEG;
  return (
    Math.asin(
      Math.sin(phi) * Math.sin(declination) +
        Math.cos(phi) * Math.cos(declination) * Math.cos(hourAngle),
    ) / DEG
  );
}

test("R10: every wave-end scene but the named wall-clock ones pins the page clock to its rig's instant", () => {
  const scenes = JSON.parse(generateScenesJson(rigs)).scenes;
  const waveEnd = rigs.filter((rig) => rig.tags.includes("wave-end"));
  assert.ok(waveEnd.length >= 12, `${waveEnd.length} wave-end rigs`);
  for (const rig of waveEnd) {
    const entry = scenes.find((scene) => scene.name === rig.id);
    assert.ok(entry, `${rig.id} is in scenes.json`);
    if (Object.hasOwn(WALL_CLOCK_WAVE_END, rig.id)) {
      assert.equal(rig.clock, null, `${rig.id} is listed as wall-clock`);
      continue;
    }
    assert.equal(typeof rig.clock, "string", `${rig.id} pins a clock`);
    assert.ok(
      PINNING_SETUPS.includes(entry.setupFile),
      `${rig.id}: its setup (${entry.setupFile}) pins the clock`,
    );
    assert.equal(
      entry.setupParams?.pinnedTimeIso,
      rig.clock,
      `${rig.id}: scenes.json carries the rig's instant`,
    );
  }
  for (const id of Object.keys(WALL_CLOCK_WAVE_END)) {
    assert.ok(byId(id).tags.includes("wave-end"), `${id} is still wave-end`);
  }
});

test("R10: each pinned globe scene looks at its ground point in a high sun", () => {
  for (const id of PINNED_GLOBE_SCENES) {
    const rig = byId(id);
    const elevation = solarElevationDeg(
      rig.camera.lon,
      rig.camera.lat,
      rig.clock,
    );
    assert.ok(
      elevation > 45,
      `${id}: the sun stands ${elevation.toFixed(1)} deg over ${rig.camera.lon}, ${rig.camera.lat} at ${rig.clock}`,
    );
  }
  // The floor is not vacuous: the same ground at local midnight is night.
  const close = byId("wgs84-close");
  const midnight = new Date(Date.parse(close.clock) + 12 * 3600 * 1000);
  assert.ok(
    solarElevationDeg(
      close.camera.lon,
      close.camera.lat,
      midnight.toISOString(),
    ) < 0,
  );
});

test("R10: the Kansas scenes share their CesiumViewer-page siblings' instant, the California ones the horizon twin's", () => {
  const sibling = byId("wgs84-close-1mm");
  for (const id of ["wgs84-orbit", "wgs84-close", "mid-distance-12mm"]) {
    assert.equal(byId(id).clock, sibling.clock, id);
    assert.equal(byId(id).camera.lon, sibling.camera.lon, id);
    assert.equal(byId(id).camera.lat, sibling.camera.lat, id);
  }
  for (const id of ["globe-horizon", "globe-zoomed-mountain"]) {
    assert.equal(byId(id).clock, byId("globe-horizon-clock-pinned").clock, id);
  }
});

const WGS84_SETUP = readFileSync(
  new URL("./scenes/wgs84-setup.js", import.meta.url),
  "utf8",
);

async function runWgs84Setup(page, params) {
  for (const viewer of [page.webglViewer, page.webgpuViewer]) {
    viewer.scene.globe = { tilesLoaded: true };
  }
  const previous = globalThis.window;
  const previousRaf = globalThis.requestAnimationFrame;
  globalThis.window = page;
  globalThis.requestAnimationFrame = (callback) => setImmediate(callback);
  try {
    // eslint-disable-next-line no-new-func
    return await new Function("params", WGS84_SETUP)(params);
  } finally {
    globalThis.window = previous;
    globalThis.requestAnimationFrame = previousRaf;
  }
}

test("R10: the wgs84 setup freezes both viewers at the scene's instant", async () => {
  const page = clockPage();
  const rig = byId("wgs84-orbit");
  await runWgs84Setup(page, rig.setupParams);
  for (const viewer of [page.webglViewer, page.webgpuViewer]) {
    assert.equal(viewer.clock.shouldAnimate, false);
    assert.equal(viewer.clock.currentTime.s, Date.parse(rig.clock) / 1000);
  }
});

test("R10: the wgs84 setup fails loudly when the clock does not hold or no instant is given", async () => {
  await assert.rejects(
    runWgs84Setup(clockPage({ holds: false }), {
      pinnedTimeIso: "2026-06-21T18:00:00Z",
    }),
    /did not hold 2026-06-21T18:00:00Z/,
  );
  await assert.rejects(
    async () => runWgs84Setup(clockPage(), {}),
    /pinnedTimeIso is required/,
  );
});

// Both pinning setups, run against the fake page.
const ICRF_SETUPS = Object.freeze([
  ["clock-pin-setup", runClockPin],
  ["wgs84-setup", runWgs84Setup],
]);

async function turns(count) {
  for (let i = 0; i < count; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

test("R10: the clock-pin and wgs84 setups load the ICRF data for the instant before they pin the clocks", async () => {
  const iso = "2026-06-21T18:00:00Z";
  const seconds = Date.parse(iso) / 1000;
  for (const [name, run] of ICRF_SETUPS) {
    let release;
    const page = clockPage({
      preload: () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    });
    const done = run(page, { pinnedTimeIso: iso });
    await turns(5);
    assert.equal(page.preloads.length, 1, `${name}: one ICRF preload`);
    const [interval] = page.preloads;
    // The XYS samples are daily and an instant is interpolated over the nine
    // days from four before to five after it (Iau2006XysData, order 9).
    assert.ok(
      interval.start.s <= seconds - 5 * 86400 &&
        seconds + 5 * 86400 <= interval.stop.s,
      `${name}: the preload covers the instant's interpolation window`,
    );
    for (const viewer of [page.webglViewer, page.webgpuViewer]) {
      assert.notEqual(
        viewer.clock.currentTime.s,
        seconds,
        `${name}: no clock is pinned before the data has loaded`,
      );
    }
    release();
    await done;
    for (const viewer of [page.webglViewer, page.webgpuViewer]) {
      assert.equal(viewer.clock.currentTime.s, seconds, `${name}: pinned`);
    }
  }
});

test("R10: the clock-pin and wgs84 setups reject when the ICRF data does not load", async () => {
  const iso = "2026-06-21T18:00:00Z";
  for (const [name, run] of ICRF_SETUPS) {
    // The engine's contract: the preload resolves, the ICRF matrix is missing.
    const page = clockPage({ icrfLoads: false });
    await assert.rejects(
      run(page, { pinnedTimeIso: iso }),
      /the ICRF data for 2026-06-21T18:00:00Z did not load/,
      name,
    );
    for (const viewer of [page.webglViewer, page.webgpuViewer]) {
      assert.notEqual(
        viewer.clock.currentTime.s,
        Date.parse(iso) / 1000,
        `${name}: no clock is pinned on the fallback sun`,
      );
    }
    // A preload that rejects outright is not swallowed either.
    await assert.rejects(
      run(
        clockPage({
          preload: () => Promise.reject(new Error("xys unavailable")),
        }),
        { pinnedTimeIso: iso },
      ),
      /xys unavailable/,
      name,
    );
  }
});

test("reconstruction rig: explicit 1080p MEDIUM profile and manifest stay truthful", () => {
  const rig = byId("cloud-reconstruction-medium-1080p");
  assert.deepEqual(validateRig(rig), []);
  assert.equal(rig.reconstruction, true);
  assert.deepEqual(rig.viewport, { width: 1920, height: 1080 });
  assert.equal(rig.dials.cloudVolumetricQuality, "medium");
  assert.notEqual(rig.dials.cloudVolumetricQuality, "high");
  const noon = byId("cloud-underside-noon-cov055");
  assert.equal(rig.dials.cloudWeatherSeed, 1);
  assert.deepEqual(rig.camera, noon.camera);
  assert.equal(rig.clock, noon.clock);
  assert.equal(typeof rig.clock, "string");
  assert(Number.isFinite(Date.parse(rig.clock)));
  assert(
    rig.camera &&
      ["lon", "lat", "height", "heading", "pitch", "roll"].every((key) =>
        Number.isFinite(rig.camera[key]),
      ),
  );
  const payload = landingStagePayload(rig);
  assert.equal(payload.reconstruction, true);
  assert.equal(payload.volumetric.cloudVolumetricQuality, "medium");
  assert.equal(payload.volumetric.cloudWeatherSeed, 1);
  assert.match(rig.description, /MEDIUM 48\/4/);
  assert.doesNotMatch(rig.description, /HIGH 90\/8/);
  assert.equal(payload.clock, rig.clock);
  assert.deepEqual(payload.camera, rig.camera);
  assert.notEqual(
    replayKeyFor(rig),
    replayKeyFor({ ...rig, reconstruction: false }),
  );
  assert.notEqual(
    replayKeyFor(rig),
    replayKeyFor({ ...rig, viewport: { width: 1280, height: 720 } }),
  );
  assert.notEqual(
    replayKeyFor(rig),
    replayKeyFor({
      ...rig,
      dials: { ...rig.dials, cloudVolumetricQuality: "high" },
    }),
  );
  const { reconstruction: _reconstruction, ...without } = rig;
  assert.equal(
    Object.hasOwn(landingStagePayload(without), "reconstruction"),
    false,
  );
});

test("reconstruction rig: the landing payload refuses a `reconstruction` that is not true, before a browser is involved", () => {
  const rig = byId("cloud-reconstruction-medium-1080p");
  assert.equal(landingStagePayload(rig).reconstruction, true);
  for (const value of [false, "yes", 1, null, "true"]) {
    assert.throws(
      () => landingStagePayload({ ...rig, reconstruction: value }),
      (error) => {
        assert.ok(error instanceof ProbeRefusal, "a ProbeRefusal");
        assert.equal(error.reason, "rig-dial-unsupported");
        assert.match(
          error.message,
          /^rig cloud-reconstruction-medium-1080p: the landing stage cannot apply reconstruction must be true when declared$/,
        );
        assert.deepEqual(error.details.unsupported, [
          "reconstruction must be true when declared",
        ]);
        return true;
      },
      `reconstruction: ${JSON.stringify(value)}`,
    );
  }
});
