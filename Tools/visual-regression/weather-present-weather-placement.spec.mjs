// The present-weather lookup's sample placement.
// @purpose Pins which source sample `localPresentWeather` returns for a longitude and latitude: registration, wrap or clamp, half-way rounding, the antimeridian and the +-PI rewrite.
// @status ACTIVE
//
// `localPresentWeather` returns the code of the source sample nearest a point:
// the point is normalized against the field's window, turned into a fractional
// grid index under the field's registration, rounded, then wrapped in longitude
// (a cell-registered full circle only) or clamped. Each row below names the
// case of that arithmetic it pins and holds the expected code as a plain value.
// Every field's codes are `10 + index`, so a code names the row-major index it
// came from.
//
//   node --test Tools/visual-regression/weather-present-weather-placement.spec.mjs
import assert from "node:assert/strict";
import test from "node:test";

import { enableEngineTsResolution } from "./lib/engine-ts-resolver.mjs";

enableEngineTsResolution();
const { localPresentWeather } =
  await import("../../packages/engine/Source/Scene/Weather/WeatherPresentWeather.ts");

const PI = Math.PI;
const D = PI / 180;
const HAIR = 1e-9;
const VALID_TIME = "2024-01-15T06:00:00.000Z";

function field(west, east, south, north, width, height, registration, extra) {
  return {
    validTime: VALID_TIME,
    gridWidth: width,
    gridHeight: height,
    bounds: { west, east, south, north },
    registration,
    ww: Array.from({ length: width * height }, (_, i) => 10 + i),
    visibilityKm: 12.5,
    ...extra,
  };
}

const FIELDS = {
  nodeGlobal: field(-PI, PI, -PI / 2, PI / 2, 8, 5, "node"),
  cellGlobal: field(-PI, PI, -PI / 2, PI / 2, 8, 5, "cell"),
  nodeRegional: field(-20 * D, 30 * D, -10 * D, 25 * D, 6, 4, "node"),
  cellRegional: field(-20 * D, 30 * D, -10 * D, 25 * D, 6, 4, "cell"),
  nodeAntimeridian: field(170 * D, -160 * D, 10 * D, 40 * D, 5, 3, "node"),
  cellAntimeridian: field(170 * D, -160 * D, 10 * D, 40 * D, 5, 3, "cell"),
  nodeWestPi: field(-PI, 0, -30 * D, 30 * D, 4, 3, "node"),
  cellEastPi: field(0, PI, -30 * D, 30 * D, 4, 3, "cell"),
  cellOneColumn: field(-10 * D, 10 * D, -5 * D, 5 * D, 1, 3, "cell"),
  cellNoData: field(-20 * D, 30 * D, -10 * D, 25 * D, 6, 4, "cell", {
    ww: [10, 11, 12, -1, 14, 15, 16, 17, 120, 19, 20, 21, 22, 7.5, 24],
    gridWidth: 5,
    gridHeight: 3,
    noDataValue: -1,
  }),
};

// The node-registered regional field's column 2.5 sits at longitude 5 deg and
// its row 0.5 at latitude 25 - 35 / 6 deg; the cell-registered one's column 0.5
// sits at longitude -20 + 50 / 6 deg.
const NODE_HALF_COLUMN_LON = 5 * D;
const NODE_HALF_ROW_LAT = 25 * D - (35 * D) / 6;
const CELL_HALF_COLUMN_LON = -20 * D + (50 * D) / 6;

/** [case, field, longitude, latitude, expected code or null] */
const PLACEMENT_CASES = [
  ["node: north-west corner is sample 0", "nodeGlobal", -PI, PI / 2, 10],
  ["node: south-east corner is the last sample", "nodeGlobal", PI, -PI / 2, 49],
  ["node: the centre rounds 3.5 up to column 4", "nodeGlobal", 0, 0, 30],
  [
    "cell full circle: the east edge wraps to column 0",
    "cellGlobal",
    PI,
    0,
    26,
  ],
  ["cell full circle: the west edge is column 0", "cellGlobal", -PI, 0, 26],
  ["cell full circle: the north-west corner", "cellGlobal", -PI, PI / 2, 10],
  [
    "cell regional: the east edge clamps to the last column",
    "cellRegional",
    30 * D,
    7.5 * D,
    27,
  ],
  [
    "cell regional: the west edge clamps to column 0",
    "cellRegional",
    -20 * D,
    7.5 * D,
    22,
  ],
  [
    "node: a hair east of a half-way column rounds up",
    "nodeRegional",
    NODE_HALF_COLUMN_LON + HAIR,
    7.5 * D,
    25,
  ],
  [
    "node: a hair west of a half-way column rounds down",
    "nodeRegional",
    NODE_HALF_COLUMN_LON - HAIR,
    7.5 * D,
    24,
  ],
  [
    "node: a hair north of a half-way row rounds to the northern row",
    "nodeRegional",
    NODE_HALF_COLUMN_LON,
    NODE_HALF_ROW_LAT + HAIR,
    13,
  ],
  [
    "node: a hair south of a half-way row rounds to the southern row",
    "nodeRegional",
    NODE_HALF_COLUMN_LON,
    NODE_HALF_ROW_LAT - HAIR,
    19,
  ],
  [
    "cell: a hair east of a half-way column rounds up",
    "cellRegional",
    CELL_HALF_COLUMN_LON + HAIR,
    25 * D,
    11,
  ],
  [
    "cell: a hair west of a half-way column rounds down",
    "cellRegional",
    CELL_HALF_COLUMN_LON - HAIR,
    25 * D,
    10,
  ],
  ["antimeridian: west of the seam", "nodeAntimeridian", 175 * D, 25 * D, 16],
  ["antimeridian: east of the seam", "nodeAntimeridian", -165 * D, 25 * D, 18],
  [
    "antimeridian: the east edge clamps, it does not wrap",
    "cellAntimeridian",
    -160 * D,
    40 * D,
    14,
  ],
  ["+PI on a window that starts at -PI reads as -PI", "nodeWestPi", PI, 0, 14],
  ["-PI on a window that ends at +PI reads as +PI", "cellEastPi", -PI, 0, 17],
  [
    "one column: every longitude is column 0",
    "cellOneColumn",
    9 * D,
    -5 * D,
    12,
  ],
  ["outside the window: no sample", "nodeRegional", 31 * D, 0, null],
  [
    "a declared no-data sample is no observation",
    "cellNoData",
    -20 * D + ((50 * D) / 5) * 3.5,
    25 * D,
    null,
  ],
  [
    "a code above 99 is no observation",
    "cellNoData",
    -20 * D + ((50 * D) / 5) * 3.5,
    25 * D - ((35 * D) / 3) * 1.5,
    null,
  ],
  [
    "a fractional code is no observation",
    "cellNoData",
    -20 * D + ((50 * D) / 5) * 3.5,
    25 * D - ((35 * D) / 3) * 2.5,
    null,
  ],
];

test("the lookup returns the sample each placement case names", () => {
  const lookups = new Map();
  for (const [
    name,
    fieldName,
    longitude,
    latitude,
    expected,
  ] of PLACEMENT_CASES) {
    let lookup = lookups.get(fieldName);
    if (!lookup) {
      lookup = localPresentWeather(FIELDS[fieldName], undefined);
      assert.equal(typeof lookup, "function", `${fieldName}: no lookup`);
      lookups.set(fieldName, lookup);
    }
    const result = lookup(longitude, latitude);
    assert.deepEqual(
      result,
      expected === null ? null : { ww: expected, visibilityKm: 12.5 },
      `placement: ${name} (${fieldName} at ${longitude}, ${latitude})`,
    );
  }
});

test("a field without a grid returns its representative code inside its window", () => {
  const lookup = localPresentWeather(
    {
      validTime: VALID_TIME,
      gridWidth: 4,
      gridHeight: 2,
      bounds: { west: -20 * D, east: 30 * D, south: -10 * D, north: 25 * D },
      registration: "cell",
      representativeWw: 61,
      visibilityKm: 3,
    },
    undefined,
  );
  assert.deepEqual(lookup(0, 0), { ww: 61, visibilityKm: 3 });
  assert.equal(lookup(31 * D, 0), null);
});
