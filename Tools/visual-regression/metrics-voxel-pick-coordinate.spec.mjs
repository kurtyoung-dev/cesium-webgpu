// metrics-voxel-pick-coordinate.spec.mjs — behaviour spec for
// `lib/metrics/voxel-pick-coordinate.mjs`. Pure Node: no browser, no GPU.
// @purpose Behaviour spec for the voxel pick-readback decoder: hand-derived sample indices for the probes' own targets, the big-endian 32-bit pick-id byte layout, atlas-slot inversion, and a differential leg against the retired probe copies.
// @status ACTIVE
//
// Every expected sample index below is derived in its comment from the
// formula `x + dimsX * (z + dimsZ * (dimsY - 1 - y))` for the probe's own
// staircase targets, not read back from the module, and every expected byte
// from `tile * samplesPerTile + sample + 1` written most significant byte
// first. The differential cases run the four retired probe copies
// (transcribed below) beside the extraction; the retired decode read two
// base-255 pairs, so it is compared on what a readback MEANS (tile, sample,
// cell), each side through its own byte layout.

import assert from "node:assert/strict";
import test from "node:test";

import {
  decodeVoxelPickBytes,
  expectedVoxelSampleIndex,
  isClearedPick,
  levelOneOctantFromSlot,
  levelThreeTileFromSlot,
  pickBytesEqual,
  pickSamplesEqual,
  pickedColourMatches,
  voxelPickBytes,
  voxelPickId,
} from "./lib/metrics/voxel-pick-coordinate.mjs";

// ---------------------------------------------------------------------------
// The retired copies, transcribed.
// ---------------------------------------------------------------------------

/** `probe-voxel-cell-pick.mjs` `expectedSampleIndex`. */
function legacyExpectedSampleIndex(cell, dims) {
  const inX = dims.x;
  const inY = dims.z;
  const ix = cell.x;
  const iy = cell.z;
  const iz = dims.y - 1 - cell.y;
  return ix + inX * (iy + inY * iz);
}

/** `probe-voxel-refined-pick.mjs` `expectedSampleIndex` over a 4^3 tile. */
function legacyRefinedSampleIndex(cell) {
  const TILE = 4;
  return cell.x + TILE * (cell.z + TILE * (TILE - 1 - cell.y));
}

/** The retired readback layout: tile and sample as two base-255 byte pairs. */
function legacyBytes(tile, sample) {
  return [
    Math.floor(tile / 255),
    tile % 255,
    Math.floor(sample / 255),
    sample % 255,
  ];
}

/** `probe-voxel-cell-pick.mjs` `decode`, over the retired layout. */
function legacyDecode(bytes, dims) {
  if (!bytes) {
    return null;
  }
  const tile = 255 * bytes[0] + bytes[1];
  const sample = 255 * bytes[2] + bytes[3];
  const inX = dims.x;
  const inY = dims.z;
  const ix = sample % inX;
  const iy = Math.floor(sample / inX) % inY;
  const iz = Math.floor(sample / (inX * inY));
  return { tile, sample, cell: { x: ix, y: dims.y - 1 - iz, z: iy } };
}

/** `probe-voxel-cell-pick.mjs` Part B's WebGPU slot-to-octant clause. */
function legacyOctantMatches(slot, exp) {
  return (
    slot >= 1 &&
    slot <= 8 &&
    ((slot - 1) & 1) === exp.x &&
    (((slot - 1) >> 1) & 1) === exp.y &&
    (((slot - 1) >> 2) & 1) === exp.z
  );
}

/** `probe-voxel-cell-pick.mjs` Part D's `gpL3Tile`. */
function legacyL3Tile(slot, l3Slots) {
  if (!(slot >= 73) || !Array.isArray(l3Slots)) {
    return null;
  }
  const idx = l3Slots.indexOf(slot);
  if (idx < 0) {
    return null;
  }
  return {
    level: 3,
    x: idx % 8,
    y: Math.floor(idx / 8) % 8,
    z: Math.floor(idx / 64),
  };
}

/** `probe-voxel-pick.mjs` / `probe-voxel-refined-pick.mjs` `colorsEq`. */
function legacyColorsEq(a, b, eps) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
    return false;
  }
  return a.every((v, i) => Math.abs(v - b[i]) <= eps);
}

const STAIRCASE = { x: 2, y: 4, z: 3 };

// ---------------------------------------------------------------------------
// Hand-derived cases
// ---------------------------------------------------------------------------

test("expectedVoxelSampleIndex for the staircase probes' own targets", () => {
  // x + 2 * (z + 3 * (3 - y))
  assert.equal(expectedVoxelSampleIndex({ x: 1, y: 0, z: 0 }, STAIRCASE), 19); // 1 + 2*(0 + 9)
  assert.equal(expectedVoxelSampleIndex({ x: 1, y: 1, z: 1 }, STAIRCASE), 15); // 1 + 2*(1 + 6)
  assert.equal(expectedVoxelSampleIndex({ x: 1, y: 2, z: 2 }, STAIRCASE), 11); // 1 + 2*(2 + 3)
  assert.equal(expectedVoxelSampleIndex({ x: 0, y: 3, z: 1 }, STAIRCASE), 2); // 0 + 2*(1 + 0)
  // The refined probe's 4^3 child, local cell (3, k%4, k%4) for k = 7:
  // 3 + 4 * (3 + 4 * (3 - 3)) = 15
  const tile = { x: 4, y: 4, z: 4 };
  assert.equal(expectedVoxelSampleIndex({ x: 3, y: 3, z: 3 }, tile), 15);
});

test("decodeVoxelPickBytes reads one big-endian pick id and inverts the Y-up order", () => {
  // The staircase tile holds 2 * 4 * 3 = 24 samples.
  // id = 0*24 + 19 + 1 = 20 -> tile 0, sample 19 -> the (1,0,0) cell above.
  assert.deepEqual(decodeVoxelPickBytes([0, 0, 0, 20], STAIRCASE), {
    tile: 0,
    sample: 19,
    cell: { x: 1, y: 0, z: 0 },
  });
  // id 1 is the root tile's sample 0: input (0,0,0) -> Z-up (0, 4-1-0, 0).
  assert.deepEqual(decodeVoxelPickBytes([0, 0, 0, 1], STAIRCASE), {
    tile: 0,
    sample: 0,
    cell: { x: 0, y: 3, z: 0 },
  });
  // id 0 is "no voxel sample rendered", never tile 0 / sample 0.
  assert.equal(decodeVoxelPickBytes([0, 0, 0, 0], STAIRCASE), null);
  assert.equal(decodeVoxelPickBytes(null, STAIRCASE), null);
  // The tile is the quotient by the tile's sample count:
  // id = 3*24 + 19 + 1 = 92 -> tile 3, sample 19.
  const refined = decodeVoxelPickBytes([0, 0, 0, 92], STAIRCASE);
  assert.equal(refined.tile, 3);
  assert.equal(refined.sample, 19);
  // Base 256, most significant byte first: [0, 0, 1, 2] is id 258, and over
  // a 4^3 = 64-sample tile 257 = 4*64 + 1 -> tile 4, sample 1.
  assert.equal(voxelPickId([0, 0, 1, 2]), 258);
  const tile4 = { x: 4, y: 4, z: 4 };
  assert.equal(decodeVoxelPickBytes([0, 0, 1, 2], tile4).tile, 4);
  assert.equal(decodeVoxelPickBytes([0, 0, 1, 2], tile4).sample, 1);
  assert.equal(voxelPickId([1, 0, 0, 0]), 16777216);
});

test("a tile above 65,280 samples decodes, and voxelPickBytes is the inverse", () => {
  // A 64^3 tile holds 262,144 samples, more than two base-255 bytes can carry.
  const big = { x: 64, y: 64, z: 64 };
  // Root tile, last sample: id = 262143 + 1 = 262144 = 0x00040000.
  assert.deepEqual(voxelPickBytes(0, 262143, big), [0, 4, 0, 0]);
  assert.equal(decodeVoxelPickBytes([0, 4, 0, 0], big).tile, 0);
  assert.equal(decodeVoxelPickBytes([0, 4, 0, 0], big).sample, 262143);
  // Tile 1, sample 0: id = 262144 + 0 + 1 = 0x00040001.
  assert.deepEqual(voxelPickBytes(1, 0, big), [0, 4, 0, 1]);
  assert.equal(decodeVoxelPickBytes([0, 4, 0, 1], big).tile, 1);
  assert.equal(decodeVoxelPickBytes([0, 4, 0, 1], big).sample, 0);
  // Tile 1000, last sample: id = 1001 * 262144 = 0x0FA40000.
  assert.deepEqual(voxelPickBytes(1000, 262143, big), [15, 164, 0, 0]);
  assert.equal(decodeVoxelPickBytes([15, 164, 0, 0], big).tile, 1000);
  assert.equal(decodeVoxelPickBytes([15, 164, 0, 0], big).sample, 262143);
  // The root tile's sample 0 is id 1, so no sample encodes to the cleared pixel.
  assert.deepEqual(voxelPickBytes(0, 0, big), [0, 0, 0, 1]);
});

test("cleared, byte and decoded-sample equality", () => {
  assert.equal(isClearedPick([0, 0, 0, 0]), true);
  assert.equal(isClearedPick([0, 0, 0, 1]), false);
  assert.equal(isClearedPick([0, 0, 0]), false);
  assert.equal(isClearedPick(null), false);
  assert.equal(pickBytesEqual([1, 2, 3, 4], [1, 2, 3, 4]), true);
  assert.equal(pickBytesEqual([1, 2, 3, 4], [1, 2, 3, 5]), false);
  assert.equal(pickBytesEqual(null, [1, 2, 3, 4]), false);
  // Over a 64-sample tile: tile 9 sample 5 is id 582 = [0,0,2,70], tile 2
  // sample 5 is id 134, tile 9 sample 6 is id 583. The tile index is ignored.
  const tile4 = { x: 4, y: 4, z: 4 };
  assert.equal(pickSamplesEqual([0, 0, 2, 70], [0, 0, 0, 134], tile4), true);
  assert.equal(pickSamplesEqual([0, 0, 2, 70], [0, 0, 2, 71], tile4), false);
  // A cleared readback has no sample: it matches nothing, itself included.
  assert.equal(pickSamplesEqual([0, 0, 0, 0], [0, 0, 0, 0], tile4), false);
  assert.equal(pickSamplesEqual([0, 0, 2, 70], [0, 0, 0, 0], tile4), false);
  assert.equal(pickSamplesEqual(null, [0, 0, 2, 70], tile4), false);
  assert.equal(pickSamplesEqual([0, 0, 2], [0, 0, 2, 70], tile4), false);
});

test("levelOneOctantFromSlot maps slots 1..8 by x + 2y + 4z and nothing else", () => {
  assert.equal(levelOneOctantFromSlot(0), null); // the root
  assert.deepEqual(levelOneOctantFromSlot(1), { x: 0, y: 0, z: 0 }); // child 0
  assert.deepEqual(levelOneOctantFromSlot(8), { x: 1, y: 1, z: 1 }); // child 7
  assert.deepEqual(levelOneOctantFromSlot(6), { x: 1, y: 0, z: 1 }); // child 5 = 1 + 4
  assert.equal(levelOneOctantFromSlot(9), null);
  assert.equal(levelOneOctantFromSlot(NaN), null);
});

test("levelThreeTileFromSlot inverts l3Slots, whose index is x + 8y + 64z", () => {
  const l3Slots = new Array(512).fill(-1);
  l3Slots[7 + 8 * 2 + 64 * 5] = 400; // tile (7, 2, 5) lives in slot 400
  assert.deepEqual(levelThreeTileFromSlot(400, l3Slots), {
    level: 3,
    x: 7,
    y: 2,
    z: 5,
  });
  assert.equal(levelThreeTileFromSlot(72, l3Slots), null); // below the L3 base
  assert.equal(levelThreeTileFromSlot(401, l3Slots), null); // not resident
  assert.equal(levelThreeTileFromSlot(400, null), null);
});

test("pickedColourMatches is component-wise within epsilon, inclusive", () => {
  assert.equal(pickedColourMatches([0.5, 1], [0.5001, 1], 1e-4), true);
  assert.equal(pickedColourMatches([0.5, 1], [0.50011, 1], 1e-4), false);
  // At the bar itself: 0.625 - 0.5 is exactly 0.125 in binary floating point,
  // so a difference EQUAL to epsilon must match (inclusive), and one step past
  // it must not.
  assert.equal(pickedColourMatches([0.5, 1], [0.625, 1], 0.125), true);
  assert.equal(pickedColourMatches([0.5, 1], [0.6875, 1], 0.125), false);
  assert.equal(pickedColourMatches([0.5], [0.5, 1], 1), false);
});

// ---------------------------------------------------------------------------
// Differential cases
// ---------------------------------------------------------------------------

test("DIFFERENTIAL: decode and sample index equal the retired copies over every cell and tile", () => {
  for (const dims of [STAIRCASE, { x: 4, y: 4, z: 4 }, { x: 2, y: 2, z: 2 }]) {
    for (let x = 0; x < dims.x; x++) {
      for (let y = 0; y < dims.y; y++) {
        for (let z = 0; z < dims.z; z++) {
          const cell = { x, y, z };
          const sample = expectedVoxelSampleIndex(cell, dims);
          assert.equal(sample, legacyExpectedSampleIndex(cell, dims));
          if (dims.x === 4) {
            assert.equal(sample, legacyRefinedSampleIndex(cell));
          }
          // The index round-trips through the readback encoding, and the
          // decode of this layout's bytes is what the retired decode read
          // from its own layout's bytes: the same tile, sample and cell.
          for (const tile of [0, 3, 73, 584]) {
            const decoded = decodeVoxelPickBytes(
              voxelPickBytes(tile, sample, dims),
              dims,
            );
            assert.deepEqual(decoded.cell, cell);
            assert.deepEqual(
              decoded,
              legacyDecode(legacyBytes(tile, sample), dims),
            );
          }
        }
      }
    }
  }
});

test("DIFFERENTIAL: slot inversions and the colour comparison equal the retired copies", () => {
  const octants = [];
  for (let i = 0; i < 8; i++) {
    octants.push({ x: i & 1, y: (i >> 1) & 1, z: (i >> 2) & 1 });
  }
  for (let slot = -1; slot <= 12; slot++) {
    for (const exp of octants) {
      const octant = levelOneOctantFromSlot(slot);
      const matches =
        octant !== null &&
        octant.x === exp.x &&
        octant.y === exp.y &&
        octant.z === exp.z;
      assert.equal(matches, legacyOctantMatches(slot, exp));
    }
  }
  const l3Slots = Array.from({ length: 512 }, (_, i) =>
    i % 3 === 0 ? 73 + i : -1,
  );
  for (let slot = 60; slot < 600; slot++) {
    assert.deepEqual(
      levelThreeTileFromSlot(slot, l3Slots),
      legacyL3Tile(slot, l3Slots),
    );
  }
  for (const [a, b] of [
    [
      [0.35, 0.15, 0.2, 1],
      [0.35, 0.15, 0.20005, 1],
    ],
    [
      [1, 0],
      [1, 0.006],
    ],
    [[1], [1, 1]],
  ]) {
    for (const eps of [1e-4, 5e-3]) {
      assert.equal(pickedColourMatches(a, b, eps), legacyColorsEq(a, b, eps));
    }
  }
});
