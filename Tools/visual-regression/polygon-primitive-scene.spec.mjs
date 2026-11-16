// polygon-primitive-scene.spec.mjs - pure Node: no browser, no GPU.
//
// @purpose Exercises lib/polygon-primitive-scene.mjs: payload validation and refusal per invalid kind, a JSON round trip, the page-side primitives built against a fake Cesium module (heights, degrees, colour, TEXTURED vertex format, asynchronous false), a lake declared with the Water material beside a coloured wall (payload and page side, the four SSR water rigs, refusal per invalid material), the Water material's normalMap uniform (accepted from an allow-list of shipped asset paths, refused for any other path or a non-string, resolved on the page side against the Cesium module's directory, carried by the four SSR water rigs), the Node wrapper, and inertness mutants that make the scene add, the page-side material branch, the payload's material, the allowed normalMap and the page-side URL resolution unreachable.
// @status ACTIVE

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { withLaneTmp } from "../lib/lane-tmp.mjs";
import {
  POLYGON_SCENE_MODULE_URL,
  pagePolygonScene,
  polygonScenePayload,
  stagePolygonScene,
} from "./lib/polygon-primitive-scene.mjs";
import { importMutated } from "./lib/import-mutated.mjs";
import { ProbeRefusal } from "./lib/probe-refusal.mjs";
import { loadRigs, rigById } from "./lib/rig-registry.mjs";

const PIECE = fileURLToPath(
  new URL("./lib/polygon-primitive-scene.mjs", import.meta.url),
);

const LAKE = Object.freeze({
  id: "lake",
  degrees: [-80, 40, -79.9, 40, -79.9, 40.1, -80, 40.1],
  height: 240,
  color: [0.05, 0.1, 0.2, 1],
});
const WALL = Object.freeze({
  id: "wall",
  degrees: [-80, 40.2, -79.9, 40.2, -79.9, 40.3],
  height: 240,
  extrudedHeight: 400,
  color: [1, 0.7, 0.1, 1],
});
const RIG = Object.freeze({ id: "rig-x", polygons: [LAKE, WALL] });

const FAKE_CESIUM_SOURCE = `
const record = (kind) =>
  class {
    constructor(options) {
      this.kind = kind;
      this.options = options;
    }
  };
export const Primitive = record("Primitive");
export const GeometryInstance = record("GeometryInstance");
export const PolygonGeometry = record("PolygonGeometry");
export const PolygonHierarchy = record("PolygonHierarchy");
export class Color {
  constructor(r, g, b, a) {
    Object.assign(this, { r, g, b, a });
  }
}
export const Cartesian3 = {
  fromDegreesArray(degrees) {
    return { cartesianOf: [...degrees] };
  },
};
export class MaterialAppearance {
  constructor(options) {
    this.options = options;
  }
  static MaterialSupport = {
    TEXTURED: { vertexFormat: { marker: "TEXTURED-VERTEX-FORMAT" } },
  };
}
export const Material = {
  fromType(type, uniforms) {
    return { type, uniforms };
  },
};
`;

const FAKE_CESIUM_URL =
  "data:text/javascript," + encodeURIComponent(FAKE_CESIUM_SOURCE);

function installFakeViewer() {
  const added = [];
  globalThis.viewer = {
    scene: {
      primitives: {
        add(primitive) {
          added.push(primitive);
        },
        get length() {
          return added.length;
        },
      },
    },
  };
  return added;
}

function refusalOf(rig) {
  try {
    polygonScenePayload(rig);
  } catch (error) {
    assert.ok(error instanceof ProbeRefusal, String(error));
    return error;
  }
  assert.fail("expected polygonScenePayload to refuse");
  return null;
}

/** The two-polygon behavioural check, run against any build of the piece. */
async function assertTwoPolygonsBuilt(pageFn) {
  const added = installFakeViewer();
  try {
    const payload = polygonScenePayload(RIG);
    const result = await pageFn({ ...payload, moduleUrl: FAKE_CESIUM_URL });
    assert.deepEqual(result.added, ["lake", "wall"]);
    assert.equal(result.primitivesCount, 2);
    assert.equal(added.length, 2);
    const [lake, wall] = added;
    for (const primitive of added) {
      assert.equal(primitive.kind, "Primitive");
      assert.equal(primitive.options.asynchronous, false);
      assert.equal(primitive.options.appearance.options.translucent, false);
    }
    const geometryOf = (primitive) =>
      primitive.options.geometryInstances.options.geometry.options;
    assert.equal(geometryOf(lake).height, 240);
    assert.equal(geometryOf(lake).extrudedHeight, undefined);
    assert.deepEqual(
      geometryOf(lake).polygonHierarchy.options.cartesianOf,
      LAKE.degrees,
    );
    assert.equal(geometryOf(wall).height, 240);
    assert.equal(geometryOf(wall).extrudedHeight, 400);
    assert.deepEqual(
      geometryOf(wall).polygonHierarchy.options.cartesianOf,
      WALL.degrees,
    );
    for (const primitive of added) {
      assert.deepEqual(geometryOf(primitive).vertexFormat, {
        marker: "TEXTURED-VERTEX-FORMAT",
      });
    }
    const colorOf = (primitive) =>
      primitive.options.appearance.options.material.uniforms.color;
    assert.equal(
      primitive0Type(lake),
      "Color",
      "the material is the Color material",
    );
    assert.deepEqual({ ...colorOf(lake) }, { r: 0.05, g: 0.1, b: 0.2, a: 1 });
    assert.deepEqual({ ...colorOf(wall) }, { r: 1, g: 0.7, b: 0.1, a: 1 });
  } finally {
    delete globalThis.viewer;
  }
}

function primitive0Type(primitive) {
  return primitive.options.appearance.options.material.type;
}

test("a rig without polygons yields an empty, JSON-safe payload", () => {
  for (const rig of [{ id: "a" }, { id: "b", polygons: [] }]) {
    const payload = polygonScenePayload(rig);
    assert.deepEqual(payload.polygons, []);
    assert.equal(payload.rigId, rig.id);
    assert.equal(payload.moduleUrl, POLYGON_SCENE_MODULE_URL);
  }
  assert.equal(POLYGON_SCENE_MODULE_URL, "/Build/CesiumUnminified/index.js");
});

test("a valid rig round-trips through JSON unchanged", () => {
  const payload = polygonScenePayload(RIG);
  assert.deepEqual(JSON.parse(JSON.stringify(payload)), payload);
  assert.equal(payload.rigId, "rig-x");
  assert.deepEqual(
    payload.polygons.map((p) => p.id),
    ["lake", "wall"],
  );
  assert.equal(payload.polygons[0].extrudedHeight, undefined);
  assert.equal(payload.polygons[1].extrudedHeight, 400);
});

const INVALID_CASES = [
  ["a missing id", { ...LAKE, id: undefined }, /id must be a non-empty/],
  ["an empty id", { ...LAKE, id: "" }, /id must be a non-empty/],
  ["too few points", { ...LAKE, degrees: [0, 0, 1, 1] }, /needs at least 3/],
  [
    "odd-length degrees",
    { ...LAKE, degrees: [0, 0, 1, 1, 2, 2, 3] },
    /odd length/,
  ],
  [
    "non-finite degrees",
    { ...LAKE, degrees: [0, 0, 1, 1, 2, Number.NaN] },
    /not a finite number/,
  ],
  [
    "latitude out of range",
    { ...LAKE, degrees: [0, 0, 1, 91, 2, 2] },
    /latitude/,
  ],
  ["a non-finite height", { ...LAKE, height: Infinity }, /height is not/],
  [
    "extrudedHeight equal to height",
    { ...WALL, extrudedHeight: 240 },
    /must be greater than height/,
  ],
  [
    "extrudedHeight below height",
    { ...WALL, extrudedHeight: 100 },
    /must be greater than height/,
  ],
  [
    "a non-finite extrudedHeight",
    { ...WALL, extrudedHeight: Number.NaN },
    /extrudedHeight is not/,
  ],
  [
    "a colour of three numbers",
    { ...LAKE, color: [0, 0, 0] },
    /4 numbers in \[0, 1\]/,
  ],
  [
    "a colour component above 1",
    { ...LAKE, color: [0, 0, 2, 1] },
    /4 numbers in \[0, 1\]/,
  ],
  [
    "a colour component below 0",
    { ...LAKE, color: [-0.1, 0, 0, 1] },
    /4 numbers in \[0, 1\]/,
  ],
];

for (const [name, polygon, pattern] of INVALID_CASES) {
  test(`refuses ${name} with rig-polygons-invalid naming rig and polygon`, () => {
    const error = refusalOf({ id: "rig-bad", polygons: [polygon] });
    assert.equal(error.reason, "rig-polygons-invalid");
    assert.match(error.message, /rig rig-bad/);
    assert.match(error.message, pattern);
    assert.equal(error.details.rigId, "rig-bad");
    assert.ok(error.details.problems.length >= 1);
    if (typeof polygon.id === "string" && polygon.id.length > 0) {
      assert.match(error.message, new RegExp(`polygon ${polygon.id}`));
    }
  });
}

test("refuses a duplicate polygon id and names it", () => {
  const error = refusalOf({
    id: "rig-dup",
    polygons: [LAKE, { ...WALL, id: "lake" }],
  });
  assert.equal(error.reason, "rig-polygons-invalid");
  assert.match(error.message, /polygon lake: duplicate polygon id/);
});

test("refuses polygons that is not an array", () => {
  const error = refusalOf({ id: "rig-arr", polygons: { lake: LAKE } });
  assert.equal(error.reason, "rig-polygons-invalid");
  assert.match(error.message, /polygons is not an array/);
});

test("reports every invalid polygon, not only the first", () => {
  const error = refusalOf({
    id: "rig-many",
    polygons: [
      { ...LAKE, id: "a", height: Number.NaN },
      { ...WALL, id: "b", color: [] },
    ],
  });
  assert.match(error.message, /polygon a:/);
  assert.match(error.message, /polygon b:/);
});

test("the page side builds one opaque TEXTURED primitive per polygon and adds it", async () => {
  await assertTwoPolygonsBuilt(pagePolygonScene);
});

test("stagePolygonScene refuses in Node before touching the page", async () => {
  let evaluated = false;
  const page = {
    evaluate() {
      evaluated = true;
    },
  };
  await assert.rejects(
    stagePolygonScene({
      page,
      rig: { id: "rig-bad", polygons: [{ ...LAKE, degrees: [1, 2] }] },
    }),
    (error) =>
      error instanceof ProbeRefusal && error.reason === "rig-polygons-invalid",
  );
  assert.equal(evaluated, false);
});

test("stagePolygonScene evaluates the page function with the payload", async () => {
  const added = installFakeViewer();
  try {
    const page = {
      evaluate(fn, payload) {
        return fn({ ...payload, moduleUrl: FAKE_CESIUM_URL });
      },
    };
    const result = await stagePolygonScene({ page, rig: RIG });
    assert.deepEqual(result, {
      rigId: "rig-x",
      added: ["lake", "wall"],
      primitivesCount: 2,
    });
    assert.equal(added.length, 2);
  } finally {
    delete globalThis.viewer;
  }
});

test("a rig without polygons adds nothing on the page side", async () => {
  const added = installFakeViewer();
  try {
    const result = await pagePolygonScene({
      ...polygonScenePayload({ id: "none" }),
      moduleUrl: FAKE_CESIUM_URL,
    });
    assert.deepEqual(result, { rigId: "none", added: [], primitivesCount: 0 });
    assert.equal(added.length, 0);
  } finally {
    delete globalThis.viewer;
  }
});

test("INERTNESS: with the scene add unreachable the two-primitives check fails", async () => {
  const mutated = await importMutated(PIECE, [
    [
      "    scene.primitives.add(primitive);",
      "    if (false && scene.primitives) scene.primitives.add(primitive);",
    ],
  ]);
  await assert.rejects(
    assertTwoPolygonsBuilt(mutated.pagePolygonScene),
    (error) => error instanceof assert.AssertionError,
  );
});

// ---------------------------------------------------------------------------
// A polygon may declare a named material in place of a colour.
// ---------------------------------------------------------------------------

const WATER_UNIFORMS = Object.freeze({
  baseWaterColor: [0.05, 0.1, 0.2, 1],
  blendColor: [0.05, 0.1, 0.3, 1],
  frequency: 10,
  animationSpeed: 0.01,
  amplitude: 1,
  specularIntensity: 0.5,
  fadeFactor: 1,
});
const WATER_LAKE = Object.freeze({
  id: "lake",
  degrees: LAKE.degrees,
  height: LAKE.height,
  material: Object.freeze({ type: "Water", uniforms: WATER_UNIFORMS }),
});
const WATER_RIG = Object.freeze({
  id: "rig-water",
  polygons: [WATER_LAKE, WALL],
});

/**
 * The Water-lake and coloured-wall check, run against any build of the piece:
 * the payload names the Water material for the lake and not for the wall, and
 * the page side builds the lake from Material.fromType("Water") with the
 * stated uniforms (colours as Colors) and the wall from the Color material.
 * A build that throws is a failed check, not a different kind of error.
 */
async function assertWaterLakeAndColourWall(build) {
  const added = installFakeViewer();
  try {
    let payload;
    let result;
    try {
      payload = build.polygonScenePayload(WATER_RIG);
      result = await build.pagePolygonScene({
        ...payload,
        moduleUrl: FAKE_CESIUM_URL,
      });
    } catch (error) {
      assert.fail(`the water-lake scene did not build: ${error.message}`);
    }
    const [lakeEntry, wallEntry] = payload.polygons;
    assert.deepEqual(lakeEntry.material, {
      type: "Water",
      uniforms: WATER_UNIFORMS,
    });
    assert.equal(lakeEntry.color, undefined, "the lake carries no colour");
    assert.equal(wallEntry.material, undefined, "the wall names no material");
    assert.deepEqual(wallEntry.color, WALL.color);
    assert.deepEqual(JSON.parse(JSON.stringify(payload)), payload);

    assert.deepEqual(result.added, ["lake", "wall"]);
    const [lake, wall] = added;
    const lakeMaterial = lake.options.appearance.options.material;
    assert.equal(lakeMaterial.type, "Water");
    assert.deepEqual(
      { ...lakeMaterial.uniforms.baseWaterColor },
      { r: 0.05, g: 0.1, b: 0.2, a: 1 },
    );
    assert.deepEqual(
      { ...lakeMaterial.uniforms.blendColor },
      { r: 0.05, g: 0.1, b: 0.3, a: 1 },
    );
    for (const key of [
      "frequency",
      "animationSpeed",
      "amplitude",
      "specularIntensity",
      "fadeFactor",
    ]) {
      assert.equal(lakeMaterial.uniforms[key], WATER_UNIFORMS[key], key);
    }
    assert.equal(lakeMaterial.uniforms.color, undefined);
    assert.equal(lake.options.appearance.options.translucent, false);
    const wallMaterial = wall.options.appearance.options.material;
    assert.equal(wallMaterial.type, "Color");
    assert.deepEqual(
      { ...wallMaterial.uniforms.color },
      { r: 1, g: 0.7, b: 0.1, a: 1 },
    );
  } finally {
    delete globalThis.viewer;
  }
}

test('a lake declared with the Water material builds from Material.fromType("Water") and the wall keeps its colour', async () => {
  await assertWaterLakeAndColourWall({
    polygonScenePayload,
    pagePolygonScene,
  });
});

test("the four SSR water rigs declare the lake as a Water material and the wall as a colour", async () => {
  const rigs = await loadRigs();
  const ids = [
    "ssr-water-lake-wall-ssr-off-deferred-off",
    "ssr-water-lake-wall-ssr-on-deferred-off",
    "ssr-water-lake-wall-ssr-on-deferred-on",
    "ssr-water-lake-wall-ssr-off-deferred-on",
  ];
  for (const id of ids) {
    const payload = polygonScenePayload(rigById(rigs, id));
    const lake = payload.polygons.find((p) => p.id === "lake");
    const wall = payload.polygons.find((p) => p.id === "wall");
    assert.equal(lake.material?.type, "Water", id);
    assert.equal(lake.color, undefined, id);
    for (const key of Object.keys(lake.material.uniforms)) {
      const value = lake.material.uniforms[key];
      if (Array.isArray(value)) {
        assert.equal(value[3], 1, `${id}: ${key} is opaque`);
      }
    }
    assert.equal(wall.material, undefined, id);
    assert.equal(wall.color.length, 4, id);
  }
});

const MATERIAL_INVALID_CASES = [
  [
    "an unknown material type",
    { ...WATER_LAKE, material: { type: "Mud", uniforms: {} } },
    /material type Mud is not one of Water/,
  ],
  [
    "a material that is not an object",
    { ...WATER_LAKE, material: "Water" },
    /material is not an object/,
  ],
  [
    "an unknown uniform",
    {
      ...WATER_LAKE,
      material: { type: "Water", uniforms: { shininess: 3 } },
    },
    /uniform shininess is not a Water uniform/,
  ],
  [
    "a non-finite number uniform",
    {
      ...WATER_LAKE,
      material: { type: "Water", uniforms: { frequency: Number.NaN } },
    },
    /uniform frequency is not a finite number/,
  ],
  [
    "a colour uniform that is not four unit numbers",
    {
      ...WATER_LAKE,
      material: { type: "Water", uniforms: { baseWaterColor: [0, 0, 2, 1] } },
    },
    /uniform baseWaterColor must be 4 numbers in \[0, 1\]/,
  ],
  [
    "a translucent base water colour",
    {
      ...WATER_LAKE,
      material: {
        type: "Water",
        uniforms: { baseWaterColor: [0.05, 0.1, 0.2, 0.5] },
      },
    },
    /uniform baseWaterColor must be opaque/,
  ],
  [
    "a translucent blend colour",
    {
      ...WATER_LAKE,
      material: {
        type: "Water",
        uniforms: { blendColor: [0.05, 0.1, 0.2, 0.9] },
      },
    },
    /uniform blendColor must be opaque/,
  ],
  [
    "a colour declared beside a material",
    { ...WATER_LAKE, color: [0, 0, 0, 1] },
    /a color or a material, not both/,
  ],
];

for (const [name, polygon, pattern] of MATERIAL_INVALID_CASES) {
  test(`refuses ${name} with rig-polygons-invalid naming rig and polygon`, () => {
    const error = refusalOf({ id: "rig-bad", polygons: [polygon] });
    assert.equal(error.reason, "rig-polygons-invalid");
    assert.match(error.message, /rig rig-bad/);
    assert.match(error.message, /polygon lake/);
    assert.match(error.message, pattern);
  });
}

test("a polygon with neither a colour nor a material is still refused for its colour", () => {
  const { color: _color, ...bare } = LAKE;
  const error = refusalOf({ id: "rig-bare", polygons: [bare] });
  assert.match(error.message, /color must be 4 numbers in \[0, 1\]/);
});

test("INERTNESS: with the page-side material branch unreachable the water-lake check fails", async () => {
  const mutated = await importMutated(PIECE, [
    [
      "    if (polygon.material !== undefined) {",
      "    if (false && polygon.material !== undefined) {",
    ],
  ]);
  await assert.rejects(
    assertWaterLakeAndColourWall(mutated),
    (error) => error instanceof assert.AssertionError,
  );
});

test("INERTNESS: with the payload's material dropped the water-lake check fails", async () => {
  const mutated = await importMutated(PIECE, [
    [
      "        ...(polygon.material !== undefined\n          ? {\n              material: {",
      "        ...(false && polygon.material !== undefined\n          ? {\n              material: {",
    ],
  ]);
  await assert.rejects(
    assertWaterLakeAndColourWall(mutated),
    (error) => error instanceof assert.AssertionError,
  );
});

// ---------------------------------------------------------------------------
// The Water material's image uniform: the stock normal map.
// ---------------------------------------------------------------------------

const NORMAL_MAP = "Assets/Textures/waterNormals.jpg";
const NORMAL_LAKE = Object.freeze({
  ...WATER_LAKE,
  material: Object.freeze({
    type: "Water",
    uniforms: Object.freeze({ ...WATER_UNIFORMS, normalMap: NORMAL_MAP }),
  }),
});
const NORMAL_RIG = Object.freeze({
  id: "rig-normal",
  polygons: [NORMAL_LAKE, WALL],
});

/**
 * The normal-map acceptance check, run against any build of the piece: a lake
 * that names the stock normal map stages, and its payload carries the path
 * unchanged through JSON. A build that refuses it is a failed check.
 */
function assertNormalMapAccepted(build) {
  let payload;
  try {
    payload = build.polygonScenePayload(NORMAL_RIG);
  } catch (error) {
    assert.fail(`the normal-map lake was refused: ${error.message}`);
  }
  const lake = payload.polygons.find((p) => p.id === "lake");
  assert.equal(lake.material.uniforms.normalMap, NORMAL_MAP);
  assert.deepEqual(JSON.parse(JSON.stringify(payload)), payload);
}

test("a Water lake may name the stock normal map, and the payload carries the path", () => {
  assertNormalMapAccepted({ polygonScenePayload });
});

const NORMAL_MAP_INVALID_CASES = [
  [
    "a shipped asset outside the allow-list",
    "Assets/Textures/waterNormalsSmall.jpg",
  ],
  ["a parent-directory path", "../index.html"],
  ["a remote URL", "https://example.invalid/normals.jpg"],
  [
    "an absolute path",
    "/Build/CesiumUnminified/Assets/Textures/waterNormals.jpg",
  ],
  ["the allowed path with a query string", `${NORMAL_MAP}?x=1`],
  ["an empty string", ""],
  ["a number", 42],
  ["null", null],
  ["an array holding the allowed path", [NORMAL_MAP]],
  ["an object", { url: NORMAL_MAP }],
];

for (const [name, value] of NORMAL_MAP_INVALID_CASES) {
  test(`refuses a normalMap that is ${name} with rig-polygons-invalid naming rig and polygon`, () => {
    const error = refusalOf({
      id: "rig-bad-normal",
      polygons: [
        {
          ...NORMAL_LAKE,
          material: {
            type: "Water",
            uniforms: { ...WATER_UNIFORMS, normalMap: value },
          },
        },
      ],
    });
    assert.equal(error.reason, "rig-polygons-invalid");
    assert.match(error.message, /rig rig-bad-normal/);
    assert.match(error.message, /polygon lake/);
    assert.match(
      error.message,
      /material uniform normalMap must be one of Assets\/Textures\/waterNormals\.jpg/,
    );
  });
}

/**
 * The page-side check, run against any build of the piece, over a fake Cesium
 * module served from a `Build/CesiumUnminified/` directory so the module URL
 * has the directory the real one has: the lake's `normalMap` reaches
 * `Material.fromType` as the asset path resolved against that directory, the
 * colours become Colors, the numbers pass through, and the wall is untouched.
 */
async function assertNormalMapResolved(build, rig, moduleUrl, expectedUrl) {
  const added = installFakeViewer();
  try {
    const payload = build.polygonScenePayload(rig);
    await build.pagePolygonScene({ ...payload, moduleUrl });
    const lakeMaterial = added[0].options.appearance.options.material;
    assert.equal(lakeMaterial.type, "Water");
    assert.equal(lakeMaterial.uniforms.normalMap, expectedUrl);
    assert.equal(lakeMaterial.uniforms.frequency, 10);
    assert.deepEqual(
      { ...lakeMaterial.uniforms.baseWaterColor },
      { r: 0.05, g: 0.1, b: 0.2, a: 1 },
    );
    const wallMaterial = added[1].options.appearance.options.material;
    assert.equal(wallMaterial.type, "Color");
    assert.equal(wallMaterial.uniforms.normalMap, undefined);
  } finally {
    delete globalThis.viewer;
  }
}

/** Serve the fake Cesium module from `<root>/Build/CesiumUnminified/`. */
function writeFakeBuild(root) {
  const directory = path.join(root, "Build", "CesiumUnminified");
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "index.mjs"), FAKE_CESIUM_SOURCE);
  const directoryUrl = `${pathToFileURL(directory).href}/`;
  return {
    moduleUrl: `${directoryUrl}index.mjs`,
    expectedUrl: `${directoryUrl}Assets/Textures/waterNormals.jpg`,
  };
}

test("the page side hands Material.fromType the normal map resolved against the module's directory", async () => {
  await withLaneTmp("polygon-normal-map-", async (root) => {
    const { moduleUrl, expectedUrl } = writeFakeBuild(root);
    assert.match(
      expectedUrl,
      /\/Build\/CesiumUnminified\/Assets\/Textures\/waterNormals\.jpg$/,
    );
    await assertNormalMapResolved(
      { polygonScenePayload, pagePolygonScene },
      NORMAL_RIG,
      moduleUrl,
      expectedUrl,
    );
  });
});

test("the four SSR water rigs give the lake the stock normal map and the page side resolves it", async () => {
  const rigs = await loadRigs();
  const ids = [
    "ssr-water-lake-wall-ssr-off-deferred-off",
    "ssr-water-lake-wall-ssr-on-deferred-off",
    "ssr-water-lake-wall-ssr-on-deferred-on",
    "ssr-water-lake-wall-ssr-off-deferred-on",
  ];
  await withLaneTmp("polygon-normal-map-rigs-", async (root) => {
    const { moduleUrl, expectedUrl } = writeFakeBuild(root);
    for (const id of ids) {
      const rig = rigById(rigs, id);
      const payload = polygonScenePayload(rig);
      const lake = payload.polygons.find((p) => p.id === "lake");
      const wall = payload.polygons.find((p) => p.id === "wall");
      assert.equal(lake.material.uniforms.normalMap, NORMAL_MAP, id);
      assert.equal(wall.material, undefined, id);
      assert.deepEqual(wall.color, [1, 0.7, 0.1, 1], id);
      const added = installFakeViewer();
      try {
        await pagePolygonScene({ ...payload, moduleUrl });
        const material = added[0].options.appearance.options.material;
        assert.equal(material.uniforms.normalMap, expectedUrl, id);
      } finally {
        delete globalThis.viewer;
      }
    }
  });
});

test("INERTNESS: with normalMap dropped from the Water material's allowed uniforms the acceptance check fails", async () => {
  assertNormalMapAccepted({ polygonScenePayload });
  const mutated = await importMutated(PIECE, [
    [
      '      normalMap: Object.freeze(["Assets/Textures/waterNormals.jpg"]),',
      '      normalMapDropped: Object.freeze(["Assets/Textures/waterNormals.jpg"]),',
    ],
  ]);
  assert.throws(
    () => assertNormalMapAccepted(mutated),
    (error) =>
      error instanceof assert.AssertionError &&
      /the normal-map lake was refused/.test(error.message),
  );
});

test("INERTNESS: with the page side passing the unresolved relative path the resolved-URL check fails", async () => {
  const mutated = await importMutated(PIECE, [
    [
      "          uniforms[key] = assetBase + value;",
      "          uniforms[key] = value;",
    ],
  ]);
  await withLaneTmp("polygon-normal-map-mutant-", async (root) => {
    const { moduleUrl, expectedUrl } = writeFakeBuild(root);
    await assert.rejects(
      assertNormalMapResolved(mutated, NORMAL_RIG, moduleUrl, expectedUrl),
      (error) => error instanceof assert.AssertionError,
    );
  });
});
