// furnace-uniformity.spec.mjs - the white-furnace metric and the furnace cell's band, in Node.
//
// @purpose Asserts lib/metrics/furnace-uniformity.mjs over synthetic frames written to PNG bytes and decoded again by the kit's own codec (Tools/lib/png-rgba.mjs, Tools/lib/png-decode.mjs), with the band the furnace cell declares (lib/landing-furnace-cells.mjs FURNACE_BAND): a frame whose spheres match the reference passes; a faint ring three levels off, a tint inside the deviation bar and a uniform but wrong level each fail; the anti-aliased rim is not judged; a locator with no subject is unmeasured, never uniform; a corner reference reads the background; the spheres are listed as components left to right; and pins the band value by value, the PBR Neutral prediction (239 for radiance 1, computed), the rig's environment against FURNACE_ENVIRONMENT, and the generated specular cube (every texel the environment's level).
// @status ACTIVE
//
// RUN: node --test Tools/visual-regression/furnace-uniformity.spec.mjs
//
// INERTNESS. Each rule of the metric made unreachable in turn (the deviation
// maximum, the tint maximum, the verdict) turns a case below red; so does a
// band value loosened or a rig environment changed (the pins below).

import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import { decodePng } from "../lib/png-decode.mjs";
import { encodeRgbaPng } from "../lib/png-rgba.mjs";
import {
  FURNACE_BAND,
  FURNACE_CELLS,
  FURNACE_ENVIRONMENT,
  FURNACE_PREDICTED_SDR,
  furnaceRigViolations,
} from "./lib/landing-furnace-cells.mjs";
import {
  furnaceUniformity,
  locatorMask,
  pbrNeutralTonemap,
  predictedSdrLevel,
  readFurnacePages,
  referenceFromCorners,
} from "./lib/metrics/furnace-uniformity.mjs";
import rig from "./rigs/model-white-furnace.mjs";

const W = 160;
const H = 96;
const SPHERES = Object.freeze([
  Object.freeze({ cx: 48, cy: 48, r: 30 }),
  Object.freeze({ cx: 112, cy: 48, r: 30 }),
]);

/**
 * A frame of the background colour with each sphere painted by `paint`
 * (distance from the sphere's centre over its radius -> [r, g, b]).
 */
function frame(background, paint) {
  const data = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      let rgb = background;
      for (const s of SPHERES) {
        const t = Math.hypot(x + 0.5 - s.cx, y + 0.5 - s.cy) / s.r;
        if (t <= 1) {
          rgb = paint(t);
        }
      }
      const o = (y * W + x) * 4;
      data[o] = rgb[0];
      data[o + 1] = rgb[1];
      data[o + 2] = rgb[2];
      data[o + 3] = 255;
    }
  }
  // Through the PNG codec, as a captured frame reaches a metric.
  return decodePng(Buffer.from(encodeRgbaPng(data, W, H)));
}

const WHITE = [255, 255, 255];
const BLACK = [0, 0, 0];
const SPHERE = [239, 239, 239];
const REFERENCE = Object.freeze({ r: 239, g: 239, b: 239 });
const BAND = {
  maxDeviation: FURNACE_BAND.tolerance.maxDeviation,
  maxTint: FURNACE_BAND.tolerance.maxTint,
  minSubjectPixels: FURNACE_BAND.minSubjectPixels,
};
const read = (image, mask, reference = REFERENCE) =>
  furnaceUniformity(image, mask, { reference, ...BAND });

// The locator: the spheres over black, with a two-pixel blended rim.
const locator = frame(BLACK, (t) =>
  t > 0.94 ? [120, 120, 120] : [240, 240, 240],
);
const mask = locatorMask(locator, FURNACE_BAND.locator);

test("the cell's band is pinned value by value", () => {
  assert.deepEqual(JSON.parse(JSON.stringify(FURNACE_BAND)), {
    environment: {
      radiance: 1,
      cubeTexel: 255,
      specularEnvironmentMaps:
        "Apps/SampleData/models/WhiteFurnace/WhiteFurnaceEnvironment.ktx2",
      imageBasedLightingFactor: [1, 1],
      sceneLightIntensity: 0,
      environmentMapEnabled: false,
    },
    locatorPage: "locator",
    locator: { floor: 24, erodePx: 3 },
    tolerance: { maxDeviation: 2, maxTint: 2 },
    minSubjectPixels: 400,
    pages: { sdr: { reference: "predicted" }, hdr: { reference: "corners" } },
  });
  // The cell carries that block, and its pages are the band's plus the locator.
  const cell = FURNACE_CELLS["E-FURNACE"];
  assert.equal(cell.furnace, FURNACE_BAND);
  assert.deepEqual(Object.keys(cell.variants).sort(), [
    "hdr",
    "locator",
    "sdr",
  ]);
  assert.equal(cell.rig, rig.id);
});

test("the HDR-off prediction is computed: PBR Neutral, then 1/2.2, is 239 for radiance 1", () => {
  assert.ok(Math.abs(pbrNeutralTonemap(1) - 0.869091) < 1e-6);
  // Below the knee the curve is the identity less 0.04.
  assert.ok(Math.abs(pbrNeutralTonemap(0.5) - 0.46) < 1e-12);
  assert.equal(predictedSdrLevel(1), 239);
  assert.deepEqual({ ...FURNACE_PREDICTED_SDR }, { r: 239, g: 239, b: 239 });
});

test("the rig carries the cell's environment, field for field", () => {
  assert.deepEqual(furnaceRigViolations(rig), []);
  const model = rig.dials.model;
  const sh = model.imageBasedLighting.sphericalHarmonicCoefficients;
  assert.deepEqual(sh[0], [1, 1, 1]);
  assert.ok(sh.slice(1).every((c) => c.every((v) => v === 0)));
  // A rig whose SH no longer equals its cube is not this cell's furnace.
  const half = {
    dials: {
      model: {
        ...model,
        imageBasedLighting: {
          ...model.imageBasedLighting,
          sphericalHarmonicCoefficients: [[0.5, 0.5, 0.5], ...sh.slice(1)],
        },
      },
    },
  };
  assert.equal(furnaceRigViolations(half).length, 1);
  const lit = { dials: { model: { ...model, sceneLightIntensity: 1 } } };
  assert.equal(furnaceRigViolations(lit).length, 1);
});

test("the generated specular cube holds the environment's level in every texel", () => {
  const url = new URL(
    `../../${FURNACE_ENVIRONMENT.specularEnvironmentMaps}`,
    import.meta.url,
  );
  const k = fs.readFileSync(url);
  assert.equal(k.readUInt32LE(12), 37, "vkFormat R8G8B8A8_UNORM");
  assert.equal(k.readUInt32LE(36), 6, "a cube");
  const levels = k.readUInt32LE(40);
  assert.ok(levels >= 2);
  for (let i = 0; i < levels; i++) {
    const offset = Number(k.readBigUInt64LE(80 + i * 24));
    const length = Number(k.readBigUInt64LE(80 + i * 24 + 8));
    const bytes = k.subarray(offset, offset + length);
    assert.ok(
      bytes.every((b) => b === FURNACE_ENVIRONMENT.cubeTexel),
      `level ${i}`,
    );
  }
  assert.equal(
    FURNACE_ENVIRONMENT.cubeTexel,
    Math.round(FURNACE_ENVIRONMENT.radiance * 255),
  );
});

test("the locator mask holds the two spheres less the eroded rim", () => {
  assert.ok(mask.uneroded > mask.count, "erosion removed the rim");
  assert.ok(mask.count > FURNACE_BAND.minSubjectPixels);
  // Two discs of radius 30 less 3 px: about 2 * pi * 27^2 = 4580 pixels.
  assert.ok(
    Math.abs(mask.count - 2 * Math.PI * 27 * 27) < 300,
    `${mask.count}`,
  );
});

test("spheres at the reference over a different background read uniform", () => {
  const out = read(
    frame(WHITE, () => SPHERE),
    mask,
  );
  assert.equal(out.state, "measured");
  assert.equal(out.uniform, true);
  assert.equal(out.maxDeviation, 0);
  assert.equal(out.maxTint, 0);
  assert.equal(out.deviantPixels, 0);
});

test("a faint ring three levels off the reference is not uniform", () => {
  const furnace = frame(WHITE, (t) =>
    t > 0.6 && t < 0.7 ? [242, 242, 242] : SPHERE,
  );
  const out = read(furnace, mask);
  assert.equal(out.state, "measured");
  assert.equal(out.uniform, false);
  assert.equal(out.maxDeviation, 3);
  assert.ok(out.deviantPixels > 0);
  assert.deepEqual(out.worst.rgb, [242, 242, 242]);
});

test("a tint inside the deviation bar is not uniform", () => {
  // Each channel within two levels of the reference; the spread is three.
  const out = read(
    frame(WHITE, () => [238, 239, 241]),
    mask,
  );
  assert.equal(out.maxDeviation, 2);
  assert.equal(out.maxTint, 3);
  assert.equal(out.uniform, false);
});

test("uniform spheres at the wrong level are not uniform", () => {
  // A rough metal that loses its multiple-scattering energy reads darker
  // everywhere, not only at a ring.
  const out = read(
    frame(WHITE, () => [200, 200, 200]),
    mask,
  );
  assert.equal(out.uniform, false);
  assert.equal(out.maxDeviation, 39);
});

test("the blended rim of the furnace frame is not judged", () => {
  const furnace = frame(WHITE, (t) => (t > 0.94 ? [250, 250, 250] : SPHERE));
  assert.equal(read(furnace, mask).uniform, true);
});

test("a locator with no subject is unmeasured, never uniform", () => {
  const empty = locatorMask(
    frame(BLACK, () => BLACK),
    FURNACE_BAND.locator,
  );
  assert.equal(empty.count, 0);
  const out = read(
    frame(WHITE, () => WHITE),
    empty,
  );
  assert.equal(out.state, "unmeasured");
  assert.equal(out.uniform, null);
  assert.match(out.reason, /no subject/);
});

test("a corner reference reads the background the spheres must vanish into", () => {
  const furnace = frame([222, 222, 222], () => [222, 222, 222]);
  const reference = referenceFromCorners(furnace);
  assert.deepEqual(reference, { r: 222, g: 222, b: 222 });
  assert.equal(read(furnace, mask, reference).uniform, true);
  const lost = frame([222, 222, 222], (t) =>
    t > 0.8 ? [214, 214, 214] : [222, 222, 222],
  );
  assert.equal(read(lost, mask, reference).uniform, false);
});

test("each sphere is a component, listed left to right", () => {
  const ringed = frame(WHITE, (t) =>
    t > 0.6 && t < 0.7 ? [242, 242, 242] : SPHERE,
  );
  // Only the right sphere carries the ring.
  const right = frame(WHITE, () => SPHERE);
  for (let y = 0; y < H; y++) {
    for (let x = W / 2; x < W; x++) {
      const o = (y * W + x) * 4;
      right.data[o] = ringed.data[o];
      right.data[o + 1] = ringed.data[o + 1];
      right.data[o + 2] = ringed.data[o + 2];
    }
  }
  const out = read(right, mask);
  assert.equal(out.components.length, 2);
  assert.ok(out.components[0].centroid.x < out.components[1].centroid.x);
  assert.equal(out.components[0].maxDeviation, 0);
  assert.equal(out.components[1].maxDeviation, 3);
});

test("the cell's reading takes its band from the declared block", () => {
  const pages = {
    sdr: frame(WHITE, () => SPHERE),
    hdr: frame([239, 239, 239], () => SPHERE),
  };
  const good = readFurnacePages({ locator, pages }, FURNACE_BAND);
  assert.equal(good.uniform, true);
  assert.deepEqual(good.predicted, { r: 239, g: 239, b: 239 });
  assert.equal(good.pages.sdr.reference.r, 239);
  assert.equal(good.pages.hdr.reference.r, 239);
  // Rough metals 3 levels dark on the hdr page: the band must see it.
  const dim = readFurnacePages(
    {
      locator,
      pages: { ...pages, hdr: frame([239, 239, 239], () => [236, 236, 236]) },
    },
    FURNACE_BAND,
  );
  assert.equal(dim.uniform, false);
  assert.equal(dim.pages.hdr.maxDeviation, 3);
  // A 4-px band of 5 levels just inside the uneroded rim stays judged.
  const ring = readFurnacePages(
    {
      locator,
      pages: {
        ...pages,
        sdr: frame(WHITE, (t) =>
          t > 0.8 && t < 0.88 ? [234, 234, 234] : SPHERE,
        ),
      },
    },
    FURNACE_BAND,
  );
  assert.equal(ring.pages.sdr.state, "measured");
  assert.equal(ring.uniform, false);
  // A missing band value is refused, never defaulted.
  const noTolerance = { ...FURNACE_BAND, tolerance: undefined };
  assert.throws(
    () => readFurnacePages({ locator, pages }, noTolerance),
    /maxDeviation/,
  );
});

test("a mask of another size, a frame without RGB channels or a missing band value is refused", () => {
  const furnace = frame(WHITE, () => SPHERE);
  assert.throws(
    () => read(furnace, { width: 10, height: 10, data: new Uint8Array(100) }),
    /mask is 10x10/,
  );
  assert.throws(
    () =>
      read(
        { width: 2, height: 2, data: new Uint8Array(8) },
        { width: 2, height: 2, data: new Uint8Array(4) },
      ),
    /3 or 4 channels/,
  );
  assert.throws(() => furnaceUniformity(furnace, mask, BAND), /reference/);
  assert.throws(() => locatorMask(locator, { floor: 24 }), /erodePx/);
});
