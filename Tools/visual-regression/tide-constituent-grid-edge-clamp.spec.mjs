// @purpose Pins that TideConstituentGrid.sampleInto never extrapolates past the last node of a grid that does not close the longitude seam or reach the southern edge: a sample beyond the last node returns that node's value, not a linear continuation of the last cell.
// @status ACTIVE
//
// Run: node --test Tools/visual-regression/tide-constituent-grid-edge-clamp.spec.mjs
//
// The atlas is built with the exact TCG1 byte layout the bake tool writes. Along
// the sampled axis the amplitude rises by 100 mm per node, so a continuation of
// the last cell past its far node reads above that node's amplitude and the clamp
// is the only thing that holds it at the node. The mutant removes the clamp and
// the same case must fail an assertion.

import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { importMutated } from "./lib/import-mutated.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const GRID_FILE = path.resolve(
  here,
  "../../packages/engine/Source/Core/TideConstituentGrid.js",
);

const TCG_MAGIC = 0x31474354;
const TCG_HEADER_BYTES = 32;
const UNITS_PER_METRE = 1000;

/**
 * One M2 constituent on an `nx` by `ny` graticule, amplitude `valueAt(i, j)`
 * millimetres, zero phase.
 */
function buildAtlas({ nx, ny, step, west, north, valueAt }) {
  const payloadOffset = TCG_HEADER_BYTES + 4;
  const buffer = new ArrayBuffer(payloadOffset + nx * ny * 4);
  const view = new DataView(buffer);
  view.setUint32(0, TCG_MAGIC, true);
  view.setUint16(4, 1, true);
  view.setUint16(6, UNITS_PER_METRE, true);
  view.setUint32(8, nx, true);
  view.setUint32(12, ny, true);
  view.setInt32(16, Math.round(west * 1e6), true);
  view.setInt32(20, Math.round(north * 1e6), true);
  view.setUint32(24, Math.round(step * 1e6), true);
  view.setUint16(28, 1, true);
  view.setUint16(30, 0, true);
  const bytes = new Uint8Array(buffer);
  bytes[TCG_HEADER_BYTES] = "M".charCodeAt(0);
  bytes[TCG_HEADER_BYTES + 1] = "2".charCodeAt(0);
  const values = new Int16Array(buffer, payloadOffset, nx * ny * 2);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const k = (j * nx + i) * 2;
      values[k] = valueAt(i, j);
      values[k + 1] = 0;
    }
  }
  return buffer;
}

// Four columns at -180, -90, 0, 90 degrees: the grid stops 90 degrees short of
// the +180 seam. Amplitude 100, 200, 300, 400 mm by column.
const LONGITUDE_ATLAS = buildAtlas({
  nx: 4,
  ny: 3,
  step: 90,
  west: -180,
  north: 90,
  valueAt: (i) => 100 * (i + 1),
});

// Three rows at 45, 0 and -45 degrees on a 45 degree step, ending above the
// south pole: the grid stops 45 degrees short of -90. Amplitude by row.
const LATITUDE_ATLAS = buildAtlas({
  nx: 9,
  ny: 3,
  step: 45,
  west: -180,
  north: 45,
  valueAt: (_i, j) => 100 * (j + 1),
});

function amplitudeAt(GridClass, buffer, longitude, latitude) {
  const atlas = new GridClass(buffer);
  const station = atlas.createStation();
  atlas.sampleInto(longitude, latitude, station);
  assert.equal(station.valid, true);
  return station.amplitudeM[0];
}

function checkEdgeClamp(GridClass) {
  // 170 degrees east is 80 degrees beyond the last column (90 degrees), whose
  // amplitude is 0.400 m. A continuation of the 0 -> 90 degree cell would read
  // 0.300 + 0.100 * (350 / 90 - 2) = 0.489 m.
  const east = amplitudeAt(GridClass, LONGITUDE_ATLAS, 170, 90);
  assert.ok(
    Math.abs(east - 0.4) < 1e-6,
    `east of the last column the amplitude is the last column's 0.400 m, got ${east.toFixed(6)} m`,
  );
  // Inside the last cell the bilinear value is unchanged by the clamp.
  const inside = amplitudeAt(GridClass, LONGITUDE_ATLAS, 45, 90);
  assert.ok(
    Math.abs(inside - 0.35) < 1e-6,
    `inside the last cell the amplitude is the 0.350 mid-cell value, got ${inside.toFixed(6)} m`,
  );

  // -80 degrees is 35 degrees south of the last row (-45 degrees), whose
  // amplitude is 0.300 m. A continuation of the 0 -> -45 degree cell would
  // read 0.200 + 0.100 * (125 / 45 - 1) = 0.378 m.
  const south = amplitudeAt(GridClass, LATITUDE_ATLAS, 0, -80);
  assert.ok(
    Math.abs(south - 0.3) < 1e-6,
    `south of the last row the amplitude is the last row's 0.300 m, got ${south.toFixed(6)} m`,
  );
}

test("TideConstituentGrid.sampleInto holds the last node's value beyond the last column and the last row", async () => {
  const live = await import(pathToFileURL(GRID_FILE).href);
  checkEdgeClamp(live.default);
});

test("TideConstituentGrid.sampleInto edge clamp (mutants): removing the longitude clamp or the latitude clamp fails an assertion", async () => {
  const noLongitudeClamp = await importMutated(GRID_FILE, [
    ["const fx = Math.min(Math.max(x - x0, 0.0), 1.0);", "const fx = x - x0;"],
  ]);
  assert.throws(
    () => checkEdgeClamp(noLongitudeClamp.default),
    assert.AssertionError,
  );
  const noLatitudeClamp = await importMutated(GRID_FILE, [
    ["const fy = Math.min(Math.max(y - y0, 0.0), 1.0);", "const fy = y - y0;"],
  ]);
  assert.throws(
    () => checkEdgeClamp(noLatitudeClamp.default),
    assert.AssertionError,
  );
});
