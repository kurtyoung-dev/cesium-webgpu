/**
 * @purpose Pins the red-pixel fraction metric against the frames the water proof job feeds it: a calm sea reads clean, tinted lattice and whole-frame red controls read red, boundaries and region rules hold.
 * @status ACTIVE
 * @module water-red-fraction.spec
 *
 * Runner home: test-visual-regression-node.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { decodePng } from "../lib/png-decode.mjs";
import { encodeRgbaPng } from "../lib/png-rgba.mjs";
import { importMutated } from "./lib/import-mutated.mjs";
import {
  isRedDominant,
  redFraction,
  redFractionVerdict,
  regionBelowRow,
} from "./lib/metrics/red-fraction.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const MODULE_FILE = path.join(here, "lib", "metrics", "red-fraction.mjs");
const W = 1280;
const H = 720;
const BANKED_FRAME =
  "F:/Dev/GH/cesium-webgpu-worker-archive/lanes-2026-11-06/b2-water-cirdan/edge/round1-identity/b2-water-identity/tip/fft/E-FFT-ifft-webgpu-run0-stockham.png";

/** Deterministic noise in [-amp, amp]. */
function makeRng(seed) {
  let s = seed >>> 0;
  return (amp) => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return Math.round(((s >>> 8) / 0x800000 - 1) * amp);
  };
}

function clampByte(v) {
  return Math.max(0, Math.min(255, v));
}

function setPx(data, x, y, r, g, b) {
  const i = (y * W + x) * 4;
  data[i] = clampByte(r);
  data[i + 1] = clampByte(g);
  data[i + 2] = clampByte(b);
  data[i + 3] = 255;
}

/** Calm navy sea (about 12,24,48) with sparse white glints. */
function seaFrame(seed) {
  const data = new Uint8Array(W * H * 4);
  const rng = makeRng(seed);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      setPx(data, x, y, 12 + rng(3), 24 + rng(3), 48 + rng(4));
    }
  }
  for (let k = 0; k < 400; k++) {
    const x = (k * 97 + 13) % W;
    const y = (k * 61 + 7) % H;
    setPx(data, x, y, 240, 245, 255);
  }
  return data;
}

/** Sea plus two families of 1 px diagonals, spacing 40, in rows 330-610. */
function latticeFrame() {
  const data = seaFrame(11);
  for (let y = 330; y <= 610; y++) {
    for (let x = 0; x < W; x++) {
      if ((x + y) % 40 === 0) setPx(data, x, y, 150, 40, 70);
      if ((((x - y) % 40) + 40) % 40 === 0) setPx(data, x, y, 110, 30, 55);
    }
  }
  return data;
}

function wholeRedFrame() {
  const data = new Uint8Array(W * H * 4);
  const rng = makeRng(5);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      setPx(data, x, y, 140 + rng(6), 30 + rng(6), 50 + rng(6));
    }
  }
  return data;
}

/** Round-trips the pixels through real PNG bytes, as the probe reads them. */
function viaPng(data) {
  return decodePng(Buffer.from(encodeRgbaPng(data, W, H)));
}

function single(r, g, b) {
  const data = new Uint8Array(4);
  data.set([r, g, b, 255]);
  return { width: 1, height: 1, data };
}

const pass = viaPng(seaFrame(1));
const lattice = viaPng(latticeFrame());
const allRed = viaPng(wholeRedFrame());

test("PNG round trip keeps the frames 1280 x 720", () => {
  assert.equal(pass.width, W);
  assert.equal(pass.height, H);
  assert.equal(pass.data.length, W * H * 4);
});

test("calm sea with white glints reads zero red and passes", () => {
  const r = redFraction(pass);
  assert.equal(r.measured, true);
  assert.equal(r.redPx, 0);
  assert.equal(r.totalPx, W * H);
  assert.equal(r.fraction, 0);
  assert.equal(r.bbox, null);
  assert.equal(r.rowsWithRed, 0);
  const v = redFractionVerdict("sea", r);
  assert.equal(v.pass, true);
  assert.ok(!v.notRun);
});

test("negative control A: tinted lattice reads red below row 300, inside rows 330-610", () => {
  const region = regionBelowRow(lattice, 300);
  assert.equal(region.y0, 301);
  const r = redFraction(lattice, { region });
  assert.equal(r.measured, true);
  assert.ok(r.redPx > 0, "lattice must be counted");
  assert.ok(r.bbox.y0 >= 330 && r.bbox.y1 <= 611, JSON.stringify(r.bbox));
  assert.ok(
    r.rowsWithRed >= 200 && r.rowsWithRed <= 281,
    String(r.rowsWithRed),
  );
  assert.ok(r.fraction > 0 && r.fraction < 0.2);
  const v = redFractionVerdict("lattice", r);
  assert.equal(v.pass, false);
  assert.ok(!v.notRun);
  // The red lies below the boundary only; a boundary under the lattice sees none.
  const under = redFraction(lattice, { region: regionBelowRow(lattice, 650) });
  assert.equal(under.redPx, 0);
});

test("negative control B: whole-frame red tint reads fraction near 1 and fails", () => {
  const r = redFraction(allRed);
  assert.ok(r.fraction > 0.99, String(r.fraction));
  assert.equal(r.bbox.x0, 0);
  assert.equal(r.bbox.y0, 0);
  assert.equal(r.rowsWithRed, H);
  assert.equal(redFractionVerdict("geoid", r).pass, false);
});

test("pixel boundaries: >= at minRed and margin", () => {
  assert.equal(redFraction(single(96, 48, 48)).redPx, 1);
  assert.equal(redFraction(single(95, 0, 0)).redPx, 0);
  assert.equal(redFraction(single(200, 153, 0)).redPx, 0);
  assert.equal(redFraction(single(200, 0, 153)).redPx, 0);
  assert.equal(redFraction(single(200, 152, 0)).redPx, 1);
  assert.equal(redFraction(single(200, 40, 200)).redPx, 0);
  assert.equal(isRedDominant(96, 48, 48), true);
  assert.equal(isRedDominant(95, 0, 0), false);
  assert.equal(isRedDominant(200, 40, 200), false);
});

test("custom minRed and margin are honoured", () => {
  assert.equal(redFraction(single(60, 0, 0), { minRed: 50 }).redPx, 1);
  assert.equal(redFraction(single(120, 80, 80), { margin: 40 }).redPx, 1);
  assert.equal(redFraction(single(120, 80, 80)).redPx, 0);
});

test("regionBelowRow: strictly below, negative = whole frame, past the last row = empty", () => {
  assert.deepEqual(regionBelowRow(pass, 10), { x0: 0, y0: 11, x1: W, y1: H });
  assert.deepEqual(regionBelowRow(pass, 10.9), { x0: 0, y0: 11, x1: W, y1: H });
  assert.deepEqual(regionBelowRow(pass, -5), { x0: 0, y0: 0, x1: W, y1: H });
  const last = regionBelowRow(pass, H - 1);
  const empty = redFraction(pass, { region: last });
  assert.equal(empty.measured, false);
  assert.match(empty.reason, /below the frame/);
  const beyond = redFraction(pass, { region: regionBelowRow(pass, H + 50) });
  assert.equal(beyond.measured, false);
  const v = redFractionVerdict("empty", empty);
  assert.equal(v.notRun, true);
  assert.equal(v.pass, false);
});

test("a row boundary excludes red on the boundary row itself", () => {
  const data = new Uint8Array(W * H * 4);
  setPx(data, 5, 100, 200, 0, 0);
  const img = { width: W, height: H, data };
  assert.equal(redFraction(img, { region: regionBelowRow(img, 99) }).redPx, 1);
  assert.equal(redFraction(img, { region: regionBelowRow(img, 100) }).redPx, 0);
});

test("explicit regions are half-open and clamped", () => {
  const data = new Uint8Array(W * H * 4);
  setPx(data, 10, 10, 200, 0, 0);
  const img = { width: W, height: H, data };
  const hit = redFraction(img, { region: { x0: 10, y0: 10, x1: 11, y1: 11 } });
  assert.equal(hit.redPx, 1);
  assert.equal(hit.totalPx, 1);
  assert.equal(
    redFraction(img, { region: { x0: 0, y0: 0, x1: 10, y1: 10 } }).redPx,
    0,
  );
  const clamped = redFraction(img, {
    region: { x0: -50, y0: -50, x1: W + 50, y1: H + 50 },
  });
  assert.equal(clamped.totalPx, W * H);
  assert.equal(clamped.redPx, 1);
  assert.deepEqual(clamped.bbox, { x0: 10, y0: 10, x1: 11, y1: 11 });
});

test("verdict honours maxFraction", () => {
  const r = redFraction(lattice);
  assert.equal(redFractionVerdict("a", r, { maxFraction: 0.5 }).pass, true);
  assert.equal(redFractionVerdict("a", r, { maxFraction: 0 }).pass, false);
  const v = redFractionVerdict("a", r, { maxFraction: r.fraction });
  assert.equal(v.pass, true);
  // At the default maxFraction 0 one red-dominant pixel already fails.
  const one = new Uint8Array(W * H * 4);
  setPx(one, 640, 600, 200, 0, 0);
  const lone = redFraction({ width: W, height: H, data: one });
  assert.equal(lone.redPx, 1);
  assert.equal(redFractionVerdict("one", lone).pass, false);
});

test("the archived TIP E-FFT-ifft stockham capture (a lattice frame, no force-red) reads no red", (t) => {
  if (!fs.existsSync(BANKED_FRAME)) {
    t.skip("banked archive frame is absent in this clone");
    return;
  }
  const img = decodePng(fs.readFileSync(BANKED_FRAME));
  const r = redFraction(img);
  t.diagnostic(`banked frame ${img.width}x${img.height} redPx=${r.redPx}`);
  assert.equal(r.measured, true);
  assert.equal(r.redPx, 0);
  assert.equal(redFractionVerdict("banked", r).pass, true);
});

const MUTANT_ANCHOR =
  "if (r >= minR && r - data[i + 1] >= marg && r - data[i + 2] >= marg) {";

test("mutant: red test made unreachable lets the whole-frame red control read pass", async () => {
  const mutated = await importMutated(MODULE_FILE, [
    [MUTANT_ANCHOR, "if (false && (r >= minR)) {"],
  ]);
  const real = redFractionVerdict("geoid", redFraction(allRed));
  const dead = mutated.redFractionVerdict("geoid", mutated.redFraction(allRed));
  assert.equal(real.pass, false);
  assert.equal(dead.pass, true, "the mutant must read the red frame as pass");
  assert.notEqual(real.pass, dead.pass);
  const deadLattice = mutated.redFraction(lattice, {
    region: mutated.regionBelowRow(lattice, 300),
  });
  assert.equal(deadLattice.redPx, 0);
});

test("mutant: a looser margin test is caught by the boundary pixels", async () => {
  const mutated = await importMutated(MODULE_FILE, [
    [MUTANT_ANCHOR, "if (r >= minR) {"],
  ]);
  assert.equal(mutated.redFraction(single(200, 153, 0)).redPx, 1);
  assert.equal(redFraction(single(200, 153, 0)).redPx, 0);
});

test("mutant: regionBelowRow returning the whole frame breaks the boundary-row cases", async () => {
  const mutated = await importMutated(MODULE_FILE, [
    [
      "const y0 = row < 0 ? 0 : Math.min(height, Math.floor(row) + 1);",
      "const y0 = 0;",
    ],
  ]);
  assert.deepEqual(mutated.regionBelowRow(pass, 10), {
    x0: 0,
    y0: 0,
    x1: W,
    y1: H,
  });
  assert.notDeepEqual(
    mutated.regionBelowRow(pass, 10),
    regionBelowRow(pass, 10),
  );
  // Boundary-row case from above: red on the boundary row now counts.
  const data = new Uint8Array(W * H * 4);
  setPx(data, 5, 100, 200, 0, 0);
  const img = { width: W, height: H, data };
  assert.equal(
    mutated.redFraction(img, { region: mutated.regionBelowRow(img, 100) })
      .redPx,
    1,
  );
  assert.equal(redFraction(img, { region: regionBelowRow(img, 100) }).redPx, 0);
});
