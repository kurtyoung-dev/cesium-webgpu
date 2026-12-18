// landing-subject-dials.spec.mjs - the landing stage's subject dials, in Node.
//
// @purpose Asserts the Node side of lib/landing-subject-dials.mjs as the landing stage uses it: every subject dial of the rigs the subject identity cells stage is accepted and lands in the payload's `subjects`; a null subject is absent from the payload (the control pages); a model's URL defaults to the rig's asset; and the class of refusals that keep a rig from staging another scene than it declares (a URL outside /Apps/SampleData/, a non-finite position, a bad size, slice or colour, a bad silhouette size or colour, a label text that is empty or past 64 characters or a font that is not a string, an empty list, a classification without a tileset, an unknown key, a non-object value) is refused before a browser, each case through the stage's own `rig-dial-unsupported`.
// @status ACTIVE
//
// RUN: node --test Tools/visual-regression/landing-subject-dials.spec.mjs

import assert from "node:assert/strict";
import test from "node:test";

import { landingStagePayload } from "./lib/landing-cell-stage.mjs";
import {
  LANDING_CELLS,
  SUBJECT_IDENTITY_CELL_NAMES,
  rigForPage,
} from "./lib/landing-cell-table.mjs";
import {
  SUBJECT_DIALS,
  pageApplySubjectDials,
  subjectDialViolations,
  subjectPayload,
} from "./lib/landing-subject-dials.mjs";
import { ProbeRefusal } from "./lib/probe-refusal.mjs";
import { loadRigs } from "./lib/rig-registry.mjs";

const rigs = new Map((await loadRigs()).map((rig) => [rig.id, rig]));

const TILESET = {
  url: "/Apps/SampleData/Cesium3DTiles/Tilesets/Tileset/tileset.json",
};
const CLOUD = {
  lon: -98,
  lat: 40,
  height: 1500,
  scale: [1500, 900],
  maximumSize: [1500, 900, 600],
  slice: 0.36,
  brightness: 1,
};
const BOX = {
  lon: -75.6,
  lat: 40,
  height: 44,
  dimensions: [120, 120, 200],
  color: [1, 0, 0, 0.6],
};
const LABEL = {
  lon: -100,
  lat: 40,
  height: 60,
  text: "LABEL",
  backgroundColor: [1, 0, 0, 1],
};

test("every page of the subject cells stages, and a subject is in `subjects` exactly when its page leaves it on", () => {
  for (const name of SUBJECT_IDENTITY_CELL_NAMES) {
    const cell = LANDING_CELLS[name];
    const rig = rigs.get(cell.rig);
    for (const page of Object.keys(cell.variants)) {
      const staged = rigForPage(rig, { cell: name, page });
      const payload = landingStagePayload(staged);
      const declared = SUBJECT_DIALS.filter(
        (key) => staged.dials[key] !== undefined && staged.dials[key] !== null,
      );
      assert.deepEqual(
        Object.keys(payload.subjects ?? {}),
        declared,
        `${name}:${page}`,
      );
    }
  }
  // The control page of each subject cell draws less than its subject page.
  const keysOf = (name, page) =>
    Object.keys(
      landingStagePayload(
        rigForPage(rigs.get(LANDING_CELLS[name].rig), { cell: name, page }),
      ).subjects ?? {},
    );
  assert.deepEqual(keysOf("E-ID-model", "control"), []);
  assert.deepEqual(keysOf("E-ID-model", "subject"), ["model"]);
  assert.deepEqual(keysOf("E-ID-tileset", "control"), []);
  assert.deepEqual(keysOf("E-ID-tileset", "subject"), ["tileset"]);
  assert.deepEqual(keysOf("E-ID-classification", "control"), ["tileset"]);
  assert.deepEqual(keysOf("E-ID-classification", "subject"), [
    "tileset",
    "classification",
  ]);
  assert.deepEqual(keysOf("E-ID-cumulus", "control"), []);
  assert.deepEqual(keysOf("E-ID-cumulus", "subject"), ["cumulusClouds"]);
});

test("a model's URL defaults to the rig's asset; null subjects are absent", () => {
  const payload = subjectPayload(
    { model: { lon: 1, lat: 2, height: 3 }, tileset: null },
    { asset: "Apps/SampleData/models/WoodTower/Wood_Tower.glb" },
  );
  assert.deepEqual(payload, {
    model: {
      lon: 1,
      lat: 2,
      height: 3,
      url: "Apps/SampleData/models/WoodTower/Wood_Tower.glb",
    },
  });
  assert.equal(subjectPayload({ model: null, cumulusClouds: null }), null);
  assert.deepEqual(subjectDialViolations({ model: null, tileset: null }), []);
});

// The class: a subject dial the page would build into another scene than the
// rig declares, or could not build at all. One row per case; each must be
// refused in Node, naming its dial.
const FURNACE_SH = [[1, 1, 1], ...Array.from({ length: 8 }, () => [0, 0, 0])];
const AT_ORIGIN = { url: "/Apps/SampleData/a.glb", lon: 0, lat: 0, height: 0 };

const REFUSED = [
  [
    "model with eight spherical-harmonic coefficients",
    {
      model: {
        ...AT_ORIGIN,
        imageBasedLighting: {
          sphericalHarmonicCoefficients: FURNACE_SH.slice(1),
        },
      },
    },
    "model",
  ],
  [
    "model with a network specular environment map",
    {
      model: {
        ...AT_ORIGIN,
        imageBasedLighting: {
          specularEnvironmentMaps: "https://example.invalid/e.ktx2",
        },
      },
    },
    "model",
  ],
  [
    "model with a specular environment map that is not KTX2",
    {
      model: {
        ...AT_ORIGIN,
        imageBasedLighting: {
          specularEnvironmentMaps: "/Apps/SampleData/e.png",
        },
      },
    },
    "model",
  ],
  [
    "model with an unknown lighting field",
    { model: { ...AT_ORIGIN, imageBasedLighting: { luminanceAtZenith: 0.2 } } },
    "model",
  ],
  [
    "model with a lighting factor above 1",
    {
      model: {
        ...AT_ORIGIN,
        imageBasedLighting: { imageBasedLightingFactor: [2, 1] },
      },
    },
    "model",
  ],
  [
    "model with a negative scene light intensity",
    { model: { ...AT_ORIGIN, sceneLightIntensity: -1 } },
    "model",
  ],
  [
    "model with an environment-map switch that is not a boolean",
    { model: { ...AT_ORIGIN, environmentMapEnabled: "off" } },
    "model",
  ],
  [
    "model with a negative light colour",
    { model: { ...AT_ORIGIN, lightColor: [1, -0.3, 0.1] } },
    "model",
  ],
  [
    "model with a light colour of two numbers",
    { model: { ...AT_ORIGIN, lightColor: [1, 0.3] } },
    "model",
  ],
  [
    "model with a network URL",
    {
      model: {
        url: "https://example.invalid/a.glb",
        lon: 0,
        lat: 0,
        height: 0,
      },
    },
    "model",
  ],
  [
    "model with no URL and no rig asset",
    { model: { lon: 0, lat: 0, height: 0 } },
    "model",
  ],
  [
    "model at a non-finite longitude",
    {
      model: {
        url: "/Apps/SampleData/a.glb",
        lon: Number.NaN,
        lat: 0,
        height: 0,
      },
    },
    "model",
  ],
  [
    "model at a latitude past the pole",
    { model: { url: "/Apps/SampleData/a.glb", lon: 0, lat: 91, height: 0 } },
    "model",
  ],
  [
    "model with a zero scale",
    {
      model: {
        url: "/Apps/SampleData/a.glb",
        lon: 0,
        lat: 0,
        height: 0,
        scale: 0,
      },
    },
    "model",
  ],
  [
    "tileset with a network URL",
    { tileset: { url: "http://example.invalid/tileset.json" } },
    "tileset",
  ],
  [
    "tileset outside SampleData",
    { tileset: { url: "/Specs/Data/tileset.json" } },
    "tileset",
  ],
  [
    "tileset with a query string",
    { tileset: { url: "/Apps/SampleData/t/tileset.json?v=1" } },
    "tileset",
  ],
  [
    "tileset with a negative screen-space error",
    { tileset: { ...TILESET, maximumScreenSpaceError: -1 } },
    "tileset",
  ],
  [
    "cumulus with no clouds",
    { cumulusClouds: { clouds: [] } },
    "cumulusClouds",
  ],
  [
    "cumulus with a one-number scale",
    { cumulusClouds: { clouds: [{ ...CLOUD, scale: [1500] }] } },
    "cumulusClouds",
  ],
  [
    "cumulus with a slice past 1",
    { cumulusClouds: { clouds: [{ ...CLOUD, slice: 1.5 }] } },
    "cumulusClouds",
  ],
  [
    "cumulus with a negative brightness",
    { cumulusClouds: { clouds: [{ ...CLOUD, brightness: -1 }] } },
    "cumulusClouds",
  ],
  [
    "cumulus with a non-finite height",
    { cumulusClouds: { clouds: [{ ...CLOUD, height: Infinity }] } },
    "cumulusClouds",
  ],
  [
    "classification without a tileset",
    { classification: { boxes: [BOX] } },
    "classification",
  ],
  [
    "classification with no boxes",
    { tileset: TILESET, classification: { boxes: [] } },
    "classification",
  ],
  [
    "classification with a colour past 1",
    {
      tileset: TILESET,
      classification: { boxes: [{ ...BOX, color: [2, 0, 0, 1] }] },
    },
    "classification",
  ],
  [
    "classification with a zero dimension",
    {
      tileset: TILESET,
      classification: { boxes: [{ ...BOX, dimensions: [0, 1, 1] }] },
    },
    "classification",
  ],
  ["a subject that is not an object", { tileset: "tileset.json" }, "tileset"],
  [
    "model with a negative silhouette size",
    {
      model: {
        url: "/Apps/SampleData/a.glb",
        lon: 0,
        lat: 0,
        height: 0,
        silhouetteSize: -1,
      },
    },
    "model",
  ],
  [
    "model with a silhouette colour of three numbers",
    {
      model: {
        url: "/Apps/SampleData/a.glb",
        lon: 0,
        lat: 0,
        height: 0,
        silhouetteColor: [1, 0, 0],
      },
    },
    "model",
  ],
  ["label with no text", { label: { ...LABEL, text: "" } }, "label"],
  [
    "label with a text past 64 characters",
    { label: { ...LABEL, text: "x".repeat(65) } },
    "label",
  ],
  ["label with a numeric font", { label: { ...LABEL, font: 40 } }, "label"],
  [
    "label with a background colour past 1",
    { label: { ...LABEL, backgroundColor: [1, 0, 0, 2] } },
    "label",
  ],
  [
    "label at a non-finite height",
    { label: { ...LABEL, height: Number.NaN } },
    "label",
  ],
];

test("the refusal class: each case is refused in Node, naming its dial, and through the stage as rig-dial-unsupported", () => {
  for (const [label, dials, dial] of REFUSED) {
    const violations = subjectDialViolations(dials, {});
    assert.ok(violations.length > 0, `${label}: refused`);
    assert.ok(
      violations.every((v) => v.startsWith(`${dial} (`)),
      `${label}: ${JSON.stringify(violations)}`,
    );
    assert.throws(
      () => landingStagePayload({ id: `refused-${label}`, dials }),
      (error) =>
        error instanceof ProbeRefusal &&
        error.reason === "rig-dial-unsupported" &&
        error.message.includes(`${dial} (`),
      label,
    );
  }
});

test("negative control: the same dials with each defect repaired are accepted", () => {
  const sound = {
    model: {
      url: "/Apps/SampleData/a.glb",
      lon: 0,
      lat: 0,
      height: 0,
      scale: 2,
      heading: 90,
      silhouetteSize: 0,
      silhouetteColor: [1, 0, 0, 1],
      lightColor: [1, 0.3, 0.1],
      sceneLightIntensity: 0,
      environmentMapEnabled: false,
      imageBasedLighting: {
        sphericalHarmonicCoefficients: FURNACE_SH,
        specularEnvironmentMaps: "/Apps/SampleData/e.ktx2",
        imageBasedLightingFactor: [1, 1],
      },
    },
    tileset: { ...TILESET, maximumScreenSpaceError: 8 },
    cumulusClouds: { clouds: [CLOUD], noiseDetail: 16 },
    classification: { boxes: [BOX] },
    label: { ...LABEL, font: "bold 40px sans-serif", fillColor: [1, 1, 1, 1] },
  };
  assert.deepEqual(subjectDialViolations(sound, {}), []);
  const payload = landingStagePayload({ id: "sound-subjects", dials: sound });
  assert.deepEqual(Object.keys(payload.subjects), SUBJECT_DIALS);
});

test("the white-furnace cell stages its model with the lighting on every page", async () => {
  const { default: rig } = await import("./rigs/model-white-furnace.mjs");
  const cell = LANDING_CELLS["E-FURNACE"];
  assert.equal(cell.rig, rig.id);
  for (const page of Object.keys(cell.variants)) {
    const staged = rigForPage(rig, { cell: "E-FURNACE", page });
    const payload = landingStagePayload(staged);
    assert.deepEqual(Object.keys(payload.subjects), ["model"], page);
    const model = payload.subjects.model;
    assert.equal(model.url, rig.asset, page);
    assert.equal(model.sceneLightIntensity, 0, page);
    assert.equal(model.environmentMapEnabled, false, page);
    assert.equal(
      model.imageBasedLighting.sphericalHarmonicCoefficients.length,
      9,
    );
    assert.match(model.imageBasedLighting.specularEnvironmentMaps, /\.ktx2$/);
  }
});

// THE PAGE SIDE, IN NODE. pageApplySubjectDials runs here against a fake
// Cesium module (a data: URL whose exports read globalThis.__subjectFake) and
// a fake viewer, so the lighting fields' application, read-back and readiness
// are pinned without a browser.
const FAKE_NAMES = [
  "BoundingSphere",
  "Cartesian2",
  "Cartesian3",
  "Color",
  "DirectionalLight",
  "HeadingPitchRoll",
  "ImageBasedLighting",
  "Intersect",
  "Math",
  "Model",
  "SceneTransforms",
  "Transforms",
];
const FAKE_MODULE = `data:text/javascript,${encodeURIComponent(
  FAKE_NAMES.map(
    (n) => `export const ${n} = globalThis.__subjectFake.${n};`,
  ).join("\n"),
)}`;

// The data: module binds its exports once, at its first import, so the fakes
// read the world's switches from this one object at call time.
const FAKE_STATE = { cubeReady: true, managerIgnoresSwitch: false };

/** A fake world: `cubeReady` and `managerIgnoresSwitch` break one thing each. */
function fakeWorld({ cubeReady = true, managerIgnoresSwitch = false } = {}) {
  FAKE_STATE.cubeReady = cubeReady;
  FAKE_STATE.managerIgnoresSwitch = managerIgnoresSwitch;
  class Cartesian3 {
    constructor(x = 0, y = 0, z = 0) {
      this.x = x;
      this.y = y;
      this.z = z;
    }
    static fromDegrees() {
      return new Cartesian3();
    }
  }
  const scene = {
    light: { intensity: 2 },
    primitives: { add: (p) => p },
    camera: {
      frustum: {
        computeCullingVolume: () => ({ computeVisibility: () => 0 }),
      },
    },
    canvas: { clientWidth: 100, clientHeight: 100 },
    initializeFrame() {},
    render() {},
  };
  globalThis.viewer = { scene, clock: { currentTime: 0 } };
  globalThis.location = { origin: "http://fake.invalid" };
  globalThis.requestAnimationFrame = (resolve) => setImmediate(resolve);
  globalThis.__subjectFake ??= {
    BoundingSphere: class {
      constructor(center, radius) {
        this.center = center;
        this.radius = radius;
      }
    },
    Cartesian2: class {
      constructor(x, y) {
        this.x = x;
        this.y = y;
      }
    },
    Cartesian3,
    Color: class {},
    DirectionalLight: class {
      constructor(options) {
        Object.assign(this, options);
      }
    },
    HeadingPitchRoll: class {},
    ImageBasedLighting: class {
      constructor(options) {
        this.sphericalHarmonicCoefficients =
          options.sphericalHarmonicCoefficients;
        this.specularEnvironmentMaps = options.specularEnvironmentMaps;
        this.specularEnvironmentCubeMap = { ready: FAKE_STATE.cubeReady };
      }
    },
    Intersect: { OUTSIDE: -1 },
    Math: { toRadians: (degrees) => degrees },
    Model: {
      fromGltfAsync: async (options) => ({
        ready: true,
        boundingSphere: { center: {}, radius: 1 },
        imageBasedLighting: options.imageBasedLighting,
        environmentMapManager: {
          enabled: FAKE_STATE.managerIgnoresSwitch
            ? true
            : (options.environmentMapOptions?.enabled ?? true),
        },
        lightColor: options.lightColor,
      }),
    },
    SceneTransforms: { worldToWindowCoordinates: () => ({ x: 50, y: 50 }) },
    Transforms: { headingPitchRollToFixedFrame: () => ({}) },
  };
  return scene;
}

const LIT_MODEL = Object.freeze({
  url: "/Apps/SampleData/a.glb",
  lon: 0,
  lat: 0,
  height: 0,
  sceneLightIntensity: 0,
  environmentMapEnabled: false,
  lightColor: [1, 0.3, 0.1],
  imageBasedLighting: {
    sphericalHarmonicCoefficients: FURNACE_SH,
    specularEnvironmentMaps: "/Apps/SampleData/e.ktx2",
  },
});
const runPage = (model, maxFrames = 3) =>
  pageApplySubjectDials({
    moduleUrl: FAKE_MODULE,
    subjects: { model },
    maxFrames,
  });

test("page: the lighting fields are applied and read back, and the row is applied", async () => {
  const scene = fakeWorld();
  const { dials, frames } = await runPage(LIT_MODEL);
  const row = dials.model;
  assert.equal(scene.light.intensity, 0, "the scene light was replaced");
  assert.equal(row.applied, true, JSON.stringify(row));
  assert.deepEqual(row.observed.lighting, {
    sceneLightIntensity: 0,
    environmentMapEnabled: false,
    sphericalHarmonics: 9,
    specularReady: true,
    lightColor: [1, 0.3, 0.1],
    mismatch: [],
  });
  assert.equal(frames, 0, "ready at once, no frame drawn");
});

test("page: a lighting field that does not read back keeps the row from applying", async () => {
  fakeWorld({ managerIgnoresSwitch: true });
  const row = (await runPage(LIT_MODEL)).dials.model;
  assert.equal(row.applied, false);
  assert.deepEqual(row.observed.lighting.mismatch, ["environmentMapEnabled"]);
  assert.match(row.reason, /lighting did not read back: environmentMapEnabled/);
});

test("page: the model is not ready until its requested specular cube is", async () => {
  fakeWorld({ cubeReady: false });
  const { dials, frames } = await runPage(LIT_MODEL, 3);
  assert.equal(frames, 3, "the readiness loop waited for the cube");
  assert.equal(dials.model.applied, false);
  assert.match(dials.model.reason, /not ready after 3 frames/);
});

test("page: a model without lighting fields leaves the scene light alone", async () => {
  const scene = fakeWorld();
  const plain = { url: LIT_MODEL.url, lon: 0, lat: 0, height: 0 };
  const row = (await runPage(plain)).dials.model;
  assert.equal(scene.light.intensity, 2);
  assert.equal(row.applied, true);
  assert.equal(row.observed.lighting, undefined);
});
