// region-mean-colour.spec.mjs - the region mean-colour pieces the colour metrics share.
// @purpose Asserts, over small synthetic frames of known colours, that lib/metrics/region-mean-colour.mjs reads the mean R, G and B and the pixel count over a region given as a mask or as the equal half-open rectangle alike, averages two colours in proportion to their pixels, reads no pixel outside the region and no alpha, returns null means on an empty region and refuses a mask of the wrong size and a rectangle that is empty, fractional or outside the frame; that boxMask's rectangle is half-open; that dilateMask grows a pixel into the square of its radius, clipped at the frame's edge; and that brightSubset keeps the region's pixels at or above the luma quantile of the reference frame it is given (0 keeps all), over a mask or a rectangle.
// @status ACTIVE
//
// Run: node --test Tools/visual-regression/region-mean-colour.spec.mjs
import assert from "node:assert/strict";
import test from "node:test";

import {
  boxMask,
  brightSubset,
  dilateMask,
  regionMask,
  regionMeanColour,
} from "./lib/metrics/region-mean-colour.mjs";

// A 10 x 6 frame: the left 4 columns RED, the rest BLUE; alpha varies.
const W = 10;
const H = 6;
const RED = [200, 40, 20];
const BLUE = [30, 60, 210];

function frame(paint) {
  const data = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      const [r, g, b] = paint(x, y);
      data.set([r, g, b, (x * 37 + y * 11) % 256], 4 * (y * W + x));
    }
  }
  return { width: W, height: H, data };
}

const TWO_TONE = frame((x) => (x < 4 ? RED : BLUE));

const maskOf = (inside) => {
  const mask = new Uint8Array(W * H);
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      mask[y * W + x] = inside(x, y) ? 1 : 0;
    }
  }
  return mask;
};

test("a mask and the equal rectangle read the same count and means; the region's own colour, no other", () => {
  const roi = { x0: 1, y0: 2, x1: 4, y1: 5 };
  const byRoi = regionMeanColour(TWO_TONE, roi);
  const byMask = regionMeanColour(
    TWO_TONE,
    maskOf((x, y) => x >= 1 && x < 4 && y >= 2 && y < 5),
  );
  assert.deepEqual(byRoi, { count: 9, r: 200, g: 40, b: 20 });
  assert.deepEqual(byMask, byRoi);
});

test("a region over two colours averages them by their pixels, alpha unread", () => {
  // Columns 2..5 on every row: 2 RED and 2 BLUE columns.
  const mean = regionMeanColour(TWO_TONE, { x0: 2, y0: 0, x1: 6, y1: H });
  assert.equal(mean.count, 24);
  assert.deepEqual(
    [mean.r, mean.g, mean.b],
    [(200 + 30) / 2, (40 + 60) / 2, (20 + 210) / 2],
  );
  // Columns 3..5: 1 RED and 2 BLUE columns.
  const third = regionMeanColour(TWO_TONE, { x0: 3, y0: 0, x1: 6, y1: H });
  assert.equal(third.r, (200 + 2 * 30) / 3);
  const opaque = {
    ...TWO_TONE,
    data: TWO_TONE.data.map((v, i) => (i % 4 === 3 ? 255 : v)),
  };
  assert.deepEqual(
    regionMeanColour(opaque, { x0: 2, y0: 0, x1: 6, y1: H }),
    mean,
  );
});

test("an empty mask reads null means; a wrong-size mask or a bad rectangle is refused", () => {
  assert.deepEqual(
    regionMeanColour(
      TWO_TONE,
      maskOf(() => false),
    ),
    { count: 0, r: null, g: null, b: null },
  );
  assert.throws(
    () => regionMeanColour(TWO_TONE, new Uint8Array(W * H - 1)),
    /a mask of 10x6 entries/,
  );
  for (const roi of [
    { x0: 3, y0: 0, x1: 3, y1: H },
    { x0: 0, y0: 0, x1: W + 1, y1: H },
    { x0: -1, y0: 0, x1: 2, y1: 2 },
    { x0: 0.5, y0: 0, x1: 2, y1: 2 },
  ]) {
    assert.throws(
      () => regionMeanColour(TWO_TONE, roi),
      /not a non-empty integer box/,
      JSON.stringify(roi),
    );
  }
  assert.throws(
    () =>
      regionMeanColour(
        { width: W, height: H, data: [] },
        { x0: 0, y0: 0, x1: 1, y1: 1 },
      ),
    /a decoded RGBA frame is required/,
  );
});

test("boxMask is half-open: x1 and y1 are outside", () => {
  const mask = boxMask(W, H, { x0: 2, y0: 1, x1: 5, y1: 3 });
  const set = [];
  mask.forEach((v, p) => {
    if (v) {
      set.push(`${p % W},${Math.floor(p / W)}`);
    }
  });
  assert.deepEqual(set, ["2,1", "3,1", "4,1", "2,2", "3,2", "4,2"]);
  assert.deepEqual(
    regionMask(
      TWO_TONE,
      [...mask].map((v) => v * 7),
    ),
    mask,
    "a mask's truthy entries become 1",
  );
});

test("dilateMask grows a pixel into the square of its radius, clipped at the frame's edge", () => {
  const one = maskOf((x, y) => x === 5 && y === 3);
  assert.deepEqual(dilateMask(one, W, H, 0), one);
  const grown = dilateMask(one, W, H, 1);
  assert.deepEqual(
    grown,
    maskOf((x, y) => Math.abs(x - 5) <= 1 && Math.abs(y - 3) <= 1),
  );
  const corner = dilateMask(
    maskOf((x, y) => x === 0 && y === 0),
    W,
    H,
    2,
  );
  assert.deepEqual(
    corner,
    maskOf((x, y) => x <= 2 && y <= 2),
  );
  assert.throws(() => dilateMask(one, W, H, 1.5), /whole number/);
});

test("brightSubset keeps the region's pixels at or above the luma quantile of the reference frame given", () => {
  // Rows 0..3 bright (luma 200) and rows 4..5 dark (luma 50) in `lightTop`;
  // rows 0..1 dark and rows 2..5 bright in `lightBottom`.
  const grey = (v) => [v, v, v];
  const lightTop = frame((x, y) => (y < 4 ? grey(200) : grey(50)));
  const lightBottom = frame((x, y) => (y < 2 ? grey(50) : grey(200)));
  const region = { x0: 0, y0: 0, x1: W, y1: H };
  const half = brightSubset(lightTop, region, { quantile: 0.5 });
  assert.equal(half.count, 40);
  assert.equal(half.lumaFloor, 200);
  assert.deepEqual(
    half.mask,
    maskOf((x, y) => y < 4),
  );
  assert.deepEqual(
    brightSubset(lightBottom, region, { quantile: 0.5 }).mask,
    maskOf((x, y) => y >= 2),
    "the reference frame decides which pixels are bright",
  );
  assert.equal(brightSubset(lightTop, region, { quantile: 0 }).count, 60);
  const left = brightSubset(
    lightTop,
    maskOf((x) => x < 2),
    { quantile: 0.5 },
  );
  assert.deepEqual(
    left.mask,
    maskOf((x, y) => x < 2 && y < 4),
    "only the region's pixels are kept",
  );
  assert.deepEqual(
    brightSubset(
      lightTop,
      maskOf(() => false),
      { quantile: 0.5 },
    ),
    { mask: new Uint8Array(W * H), count: 0, lumaFloor: null },
  );
  assert.throws(
    () => brightSubset(lightTop, region, { quantile: 1 }),
    /quantile must be in \[0, 1\)/,
  );
});
