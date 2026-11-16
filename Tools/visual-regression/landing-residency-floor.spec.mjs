// landing-residency-floor.spec.mjs - the provisional same-build allowance floor PF-4's liveBytes reads, and what its record and verdict say about it.
//
// @purpose Asserts, through compareArms and landingVerdicts (the probe's own comparison and verdict path, with the {} band overrides the probe passes for a wave that registers none), that two same-build E-W HDR WebGPU arms whose live bytes differ by tens of KB read PF-4 `within` under the 40 000 B provisional floor where an allowance of 0 B read `over`, that the residency record names the floor (flag, source, floor, declared allocation, whether it was the larger term), that the PF-4 verdict and its entry in the verdict list carry the provisional-floor mark with `decided` true exactly where the declared allocation alone would read the tip `over`, that a tip past the floor still reads `over` with a reason naming the allowance used, that the growth rule is untouched, and that a pre-registered allocation above the floor wins and leaves no mark; and that the FFT ocean page E-FFT-ifft, the one cell that registers its own allocation, reads `within` up to its formula's value at its frame (22,579,072 B at 1280 x 720) plus its 86,660 B floor and `over` one byte past it, reads a frame of another size by the formula at that size and an unknown or mismatched size as NOT RUN, and that no other cell (E-FFT-ifft-off included) reads that allocation or floor.
// @status ACTIVE
//
// Written from the observable contract (row DX-KIT-PF4-RESIDENCY-ALLOWANCE-ZERO): the liveBytes verdict
// reads base + max(declared allocation, 40 000 B). The census windows are the two E-W HDR WebGPU arms of a
// banked Edge report pair (fixtures/landing-residency-floor), served from one build, two repeats per arm;
// `banked` holds what the same windows read before the floor existed, the independent source for "the
// growth statistic is unchanged".
//
// RUN: node --test Tools/visual-regression/landing-residency-floor.spec.mjs

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { importMutated } from "./lib/import-mutated.mjs";
import { LANDING_CELLS } from "./lib/landing-cell-table.mjs";
import {
  compareArms,
  landingVerdicts,
  residencyAllocationOf,
} from "./lib/landing-verdicts.mjs";
import {
  FFT_OCEAN_RESIDENCY_ALLOCATION,
  RESIDENCY_ALLOWANCE_FLOOR_BYTES,
  RESIDENCY_PROVISIONAL_FLOOR,
  registeredAllocationBytes,
} from "./lib/metrics/gpu-memory-residency.mjs";
import { groupArms } from "./lib/metrics/merge-landing-reports.mjs";

const FIXTURE = JSON.parse(
  fs.readFileSync(
    path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      "fixtures",
      "landing-residency-floor",
      "e-w-hdr-webgpu-pf4.json",
    ),
    "utf8",
  ),
);

const GROUND = "E-W-ground-hdr|webgpu|scene";
const FAR = "E-W-30km-hdr|webgpu|scene";

const BASE_MEDIAN = 346649263;
const TIP_MEDIAN = 346667833;

const clone = (value) => structuredClone(value);

/** Compare a (possibly edited) tip against the banked base; returns the PF-4 verdict and the verdict list. */
function read(tipArms = FIXTURE.tip, bands = {}, key = GROUND) {
  const comparison = compareArms(clone(tipArms), clone(FIXTURE.base), bands);
  const verdicts = landingVerdicts([], comparison);
  return {
    pf4: comparison[key].pf4,
    entry: verdicts.find((v) => v.id === `${key}:PF-4`),
    verdicts,
  };
}

/** A copy of the tip arms whose census windows of `key` are edited by `edit(window, index)`. */
function withTipWindows(key, edit) {
  const arms = clone(FIXTURE.tip);
  arms[key].inputs.pf4.forEach((window, index) => edit(window, index));
  return arms;
}

const shift = (window, bytes) => {
  window.start.textures.liveBytes += bytes;
  window.end.textures.liveBytes += bytes;
};

test("R1: the banked pair PF-4 read over under an allowance of 0 B now reads within, the floor flagged and both figures visible", () => {
  const banked = FIXTURE.banked[GROUND];
  assert.equal(banked.verdict, "over", "the pair was a red");
  assert.equal(banked.residency.allocationBytes, 0);

  const { pf4 } = read();
  assert.equal(pf4.verdict, "within");
  assert.equal(pf4.residency.verdict, "within");
  assert.equal(pf4.residency.base, BASE_MEDIAN);
  assert.equal(pf4.residency.tip, TIP_MEDIAN);
  assert.equal(pf4.residency.base, banked.residency.base);
  assert.equal(pf4.residency.tip, banked.residency.tip);
  assert.equal(pf4.residency.limit, 346689263);
  assert.equal(pf4.residency.allocationBytes, 40000);
  assert.deepEqual(pf4.residency.provisionalFloor, {
    flag: "provisional-floor",
    floorBytes: 40000,
    source: RESIDENCY_PROVISIONAL_FLOOR.source,
    registeredAllocationBytes: 0,
    applied: true,
  });
  assert.match(
    pf4.residency.provisionalFloor.source,
    /KIT6 phase-2 item-6.*E-W-ground-hdr\|webgpu.*37,140 B.*two repeats, one arm/,
  );
  assert.equal(RESIDENCY_ALLOWANCE_FLOOR_BYTES, 40000);
  assert.ok(Object.isFrozen(RESIDENCY_PROVISIONAL_FLOOR));
});

test("R2: the verdict and its entry in the verdict list carry the mark, decided true because a declared 0 B alone read the tip over", () => {
  const { pf4, entry } = read();
  const mark = {
    flag: "provisional-floor",
    floorBytes: 40000,
    registeredAllocationBytes: 0,
    decided: true,
  };
  assert.deepEqual(pf4.provisionalFloor, mark);
  assert.equal(entry.verdict, "within");
  assert.equal(entry.pass, true);
  assert.deepEqual(entry.provisionalFloor, mark);
  // The other PF entries of the arm do not carry a PF-4 mark.
  for (const other of read().verdicts.filter(
    (v) => v.id.startsWith(`${GROUND}:PF-`) && v.id !== `${GROUND}:PF-4`,
  )) {
    assert.equal(other.provisionalFloor, undefined, other.id);
  }
});

test("R3: the other arm, whose tip median equals its base median, carries the mark with decided false", () => {
  const { pf4, entry } = read(FIXTURE.tip, {}, FAR);
  assert.equal(FIXTURE.banked[FAR].verdict, "within");
  assert.equal(pf4.verdict, "within");
  assert.equal(pf4.residency.tip, pf4.residency.base);
  assert.equal(pf4.provisionalFloor.decided, false);
  assert.equal(pf4.provisionalFloor.floorBytes, 40000);
  assert.deepEqual(entry.provisionalFloor, pf4.provisionalFloor);
  assert.equal(entry.pass, true);
});

test("R4: a tip 50 000 B over the base median reads over, the reason names the floor as the allowance used, the mark says decided", () => {
  const tip = withTipWindows(GROUND, (window) =>
    shift(window, BASE_MEDIAN + 50000 - TIP_MEDIAN),
  );
  const { pf4, entry } = read(tip);
  assert.equal(pf4.residency.tip, BASE_MEDIAN + 50000);
  assert.equal(pf4.residency.limit, BASE_MEDIAN + 40000);
  assert.equal(pf4.residency.verdict, "over");
  assert.equal(pf4.verdict, "over");
  assert.match(pf4.residency.reasons[0], /provisional floor 40000 B/);
  assert.match(pf4.residency.reasons[0], new RegExp(`base ${BASE_MEDIAN} B`));
  // decided is "the declared allocation alone would read over": a tip that
  // is over even with the floor is over without it, so true.
  assert.equal(pf4.provisionalFloor.decided, true);
  assert.equal(entry.pass, false);
  assert.equal(entry.verdict, "over");
  assert.equal(entry.provisionalFloor.decided, true);
});

test("R5: the limit is inclusive, one byte past it reads over", () => {
  const atLimit = withTipWindows(GROUND, (window) =>
    shift(window, BASE_MEDIAN + 40000 - TIP_MEDIAN),
  );
  assert.equal(read(atLimit).pf4.residency.verdict, "within");
  const past = withTipWindows(GROUND, (window) =>
    shift(window, BASE_MEDIAN + 40001 - TIP_MEDIAN),
  );
  assert.equal(read(past).pf4.residency.verdict, "over");
});

test("R6: a tip window that grows still reads PF-4 over by the growth rule while liveBytes is within, and the growth statistic is what it was", () => {
  const banked = FIXTURE.banked[GROUND];
  assert.deepEqual(read().pf4.growth.tip, banked.growth.tip);
  assert.equal(read().pf4.growth.allowance, banked.growth.allowance);
  assert.equal(read().pf4.growth.verdict, banked.growth.verdict);

  const tip = withTipWindows(GROUND, (window, index) => {
    if (index === 0) {
      window.start.textures.liveBytes -= 1000;
    }
  });
  const { pf4, entry } = read(tip);
  assert.equal(pf4.residency.verdict, "within");
  assert.deepEqual(pf4.growth.tip, [1000, 0]);
  assert.equal(pf4.growth.allowance, 0);
  assert.equal(pf4.growth.verdict, "over");
  assert.match(pf4.growth.reasons[0], /grew 1000 B, over the allowance 0 B/);
  assert.equal(pf4.verdict, "over");
  assert.equal(entry.pass, false);
  assert.equal(entry.verdict, "over");
  assert.equal(pf4.growth.provisionalFloor, undefined);
});

test("R7: a tip that grows by what a growing base grows is within, the floor adding nothing to the growth allowance", () => {
  const base = clone(FIXTURE.base);
  base[GROUND].inputs.pf4.forEach((window) => {
    window.start.textures.liveBytes -= 5000;
  });
  const tip = withTipWindows(GROUND, (window) => {
    window.start.textures.liveBytes -= 5000;
  });
  const grown = compareArms(clone(tip), base, {})[GROUND].pf4;
  assert.deepEqual(grown.growth.base, [5000, 5000]);
  assert.deepEqual(grown.growth.tip, [5000, 5000]);
  assert.equal(grown.growth.verdict, "within");
  assert.equal(grown.verdict, "within");
});

test("R8: a declared allocation above the floor wins, with no mark on the verdict or its entry", () => {
  const { pf4, entry } = read(FIXTURE.tip, { allocationBytes: 100000 });
  assert.equal(pf4.verdict, "within");
  assert.equal(pf4.residency.allocationBytes, 100000);
  assert.equal(pf4.residency.limit, BASE_MEDIAN + 100000);
  assert.equal(pf4.residency.provisionalFloor.applied, false);
  assert.equal(
    pf4.residency.provisionalFloor.registeredAllocationBytes,
    100000,
  );
  assert.equal("provisionalFloor" in pf4, false);
  assert.equal("provisionalFloor" in entry, false);
  assert.equal(entry.pass, true);

  const past = withTipWindows(GROUND, (window) =>
    shift(window, BASE_MEDIAN + 100001 - TIP_MEDIAN),
  );
  const over = read(past, { allocationBytes: 100000 });
  assert.equal(over.pf4.residency.verdict, "over");
  assert.match(over.pf4.residency.reasons[0], /declared 100000 B/);
  assert.equal("provisionalFloor" in over.pf4, false);
});

test("R9: a declared allocation below the floor is raised to it, and decided is judged against the declared figure, not 0", () => {
  // tip is 18 570 B above the base median: over a declared 0 B, within a declared 20 000 B.
  const { pf4, entry } = read(FIXTURE.tip, { allocationBytes: 20000 });
  assert.equal(pf4.residency.allocationBytes, 40000);
  assert.equal(pf4.residency.provisionalFloor.applied, true);
  assert.equal(pf4.residency.provisionalFloor.registeredAllocationBytes, 20000);
  assert.equal(pf4.verdict, "within");
  assert.deepEqual(pf4.provisionalFloor, {
    flag: "provisional-floor",
    floorBytes: 40000,
    registeredAllocationBytes: 20000,
    decided: false,
  });
  assert.deepEqual(entry.provisionalFloor, pf4.provisionalFloor);
});

test("R10: an arm with no census read has no limit and no mark, and reads unmeasured", () => {
  const tip = withTipWindows(GROUND, (window) => {
    window.start = { installed: false };
    window.end = { installed: false };
  });
  const { pf4, entry } = read(tip);
  assert.equal(pf4.residency.limit, null);
  assert.equal(pf4.residency.provisionalFloor, undefined);
  assert.equal("provisionalFloor" in pf4, false);
  assert.equal(pf4.verdict, "unmeasured");
  assert.equal(entry.pass, false);
  assert.equal(entry.notRun, true);
  assert.equal("provisionalFloor" in entry, false);
});

test("R11: an arm pair whose census counted no live bytes (a WebGL page) reads the declared allocation, no mark, the record saying why", () => {
  const zero = (arms) => {
    for (const window of arms[GROUND].inputs.pf4) {
      for (const snapshot of [window.start, window.end]) {
        snapshot.textures.liveBytes = 0;
        snapshot.buffers.liveBytes = 0;
      }
    }
    return arms;
  };
  const comparison = compareArms(
    zero(clone(FIXTURE.tip)),
    zero(clone(FIXTURE.base)),
    {},
  );
  const pf4 = comparison[GROUND].pf4;
  assert.equal(pf4.residency.verdict, "within");
  assert.equal(pf4.residency.limit, 0);
  assert.equal(pf4.residency.provisionalFloor.applied, false);
  assert.equal(
    pf4.residency.provisionalFloor.notApplicable,
    "no live bytes measured on both arms",
  );
  assert.equal("provisionalFloor" in pf4, false);
  const entry = landingVerdicts([], comparison).find(
    (v) => v.id === `${GROUND}:PF-4`,
  );
  assert.equal("provisionalFloor" in entry, false);
});

// The FFT ocean page's registered allocation ---------------------------------------------------------
//
// Written from the maintainer's ruling of 2026-11-14 on the water kit (its PF-4 request): the FFT
// ocean's own resources, 22,579,072 B at 1280 x 720 with a 4-byte scene colour (15,204,336 B fixed,
// two refraction textures of width x height x 4 B, 1,936 B of buffers), are registered as E-FFT-ifft's
// allocation with that formula, and the cell's floor is its measured same-build spread, 86,660 B, no
// larger. The base bytes are leg 1b's banked BEFORE stockham page (298,957,670 B live at the end of
// its PF window); the tip is the base plus the difference each case names. Synthetic page records go
// through groupArms, compareArms and landingVerdicts, the probe's own path.

const MODULE_PATH = fileURLToPath(
  new URL("./lib/metrics/gpu-memory-residency.mjs", import.meta.url),
);
const VERDICTS_PATH = fileURLToPath(
  new URL("./lib/landing-verdicts.mjs", import.meta.url),
);

const FFT_BASE = 298957670;
const ALLOCATION_720P = 22579072;
const FFT_FLOOR = 86660;
const HD = Object.freeze({ width: 1280, height: 720 });

const censusAt = (liveBytes) => ({
  installed: true,
  textures: { liveBytes, created: 1, destroyed: 0 },
  buffers: { liveBytes: 0, created: 0, destroyed: 0 },
});

/** A PF window whose live bytes stay at `liveBytes` (growth 0). */
const steadyWindow = (liveBytes) => ({
  start: censusAt(liveBytes),
  end: censusAt(liveBytes),
});

/** One WebGPU page record of `cell` with a steady PF window and a capture of `frame` (none: size unknown). */
function pageRecord(cell, page, liveBytes, frame) {
  return {
    run: 0,
    cell,
    rig: "ocean-fft-patch-rebase",
    kind: "capture",
    renderer: "webgpu",
    page,
    notRun: null,
    capture: { name: `${cell}-${page}`, ...(frame ?? {}) },
    perf: {
      frameTimes: { frameMs: [16.7, 16.7, 16.7] },
      passCost: null,
      census: steadyWindow(liveBytes),
    },
  };
}

/**
 * PF-4 of one page of `cell` whose tip holds `delta` B more than the base, through `compare`
 * (compareArms, or a mutant's). Returns the arm's PF-4 record and its verdict-list entry.
 */
function fftRead(
  cell,
  delta,
  {
    frame = HD,
    baseFrame = frame,
    page = "stockham",
    compare = compareArms,
  } = {},
) {
  const key = `${cell}|webgpu|${page}`;
  const comparison = compare(
    groupArms([pageRecord(cell, page, FFT_BASE + delta, frame)]),
    groupArms([pageRecord(cell, page, FFT_BASE, baseFrame)]),
    {},
  );
  return {
    pf4: comparison[key].pf4,
    entry: landingVerdicts([], comparison).find((v) => v.id === `${key}:PF-4`),
  };
}

/**
 * The boundary of E-FFT-ifft at 1280 x 720, over a reader `(delta) => pf4` (compareArms, or a mutant's
 * metric). The order is the order a mutant meets them: the allocation, the floor, the byte past it.
 */
function assertFftBoundary(pf4At) {
  const atAllocation = pf4At(ALLOCATION_720P);
  assert.equal(
    atAllocation.residency.verdict,
    "within",
    "within at the allocation",
  );
  const beyond = pf4At(ALLOCATION_720P + 103320);
  assert.equal(
    beyond.residency.verdict,
    "over",
    "over at +103,320 B beyond the allocation",
  );
  assert.match(beyond.residency.reasons[0], /103320 B beyond the allocation/);
  assert.equal(
    pf4At(ALLOCATION_720P + FFT_FLOOR).residency.verdict,
    "within",
    "within at the allocation plus the floor",
  );
  assert.equal(
    pf4At(ALLOCATION_720P + FFT_FLOOR + 1).residency.verdict,
    "over",
    "over one byte past the allocation plus the floor",
  );
}

test("R12: E-FFT-ifft at 1280 x 720 reads within up to 22,579,072 B + 86,660 B over the base and over one byte past it; the record carries the formula, the frame, the floor and the residual", () => {
  assertFftBoundary((delta) => fftRead("E-FFT-ifft", delta).pf4);
  const { pf4, entry } = fftRead("E-FFT-ifft", ALLOCATION_720P + FFT_FLOOR);
  assert.equal(pf4.verdict, "within");
  assert.equal(entry.pass, true);
  assert.equal(pf4.residency.limit, FFT_BASE + ALLOCATION_720P + FFT_FLOOR);
  assert.equal(pf4.residency.allocationBytes, ALLOCATION_720P + FFT_FLOOR);
  const record = pf4.residency.registeredAllocation;
  assert.equal(record.allocationBytes, ALLOCATION_720P);
  assert.equal(record.floorBytes, FFT_FLOOR);
  assert.equal(record.allowanceBytes, ALLOCATION_720P + FFT_FLOOR);
  assert.equal(record.residualBytes, FFT_FLOOR);
  assert.deepEqual(record.frame, { width: 1280, height: 720 });
  assert.equal(
    record.formula,
    "15,204,336 B + 2 x width x height x 4 B + 1,936 B",
  );
  assert.match(record.ruling, /maintainer's ruling of 2026-11-14/);
  // The formula at 1280 x 720 is the registered figure, term by term.
  assert.equal(
    registeredAllocationBytes(FFT_OCEAN_RESIDENCY_ALLOCATION, HD),
    15204336 + 2 * 1280 * 720 * 4 + 1936,
  );
  assert.equal(
    FFT_OCEAN_RESIDENCY_ALLOCATION.measuredAt.allocationBytes,
    ALLOCATION_720P,
  );
  // The registered floor replaces the provisional one, which is recorded and not read; no mark.
  assert.equal(pf4.residency.provisionalFloor.applied, false);
  assert.equal("provisionalFloor" in pf4, false);
  assert.equal("provisionalFloor" in entry, false);
  // The growth rule is untouched: a tip window that grows is over by growth.
  const grown = compareArms(
    groupArms([
      {
        ...pageRecord("E-FFT-ifft", "stockham", FFT_BASE + ALLOCATION_720P, HD),
        perf: {
          frameTimes: { frameMs: [16.7] },
          passCost: null,
          census: {
            start: censusAt(FFT_BASE + ALLOCATION_720P - 1000),
            end: censusAt(FFT_BASE + ALLOCATION_720P),
          },
        },
      },
    ]),
    groupArms([pageRecord("E-FFT-ifft", "stockham", FFT_BASE, HD)]),
    {},
  )["E-FFT-ifft|webgpu|stockham"].pf4;
  assert.equal(grown.residency.verdict, "within");
  assert.equal(grown.growth.verdict, "over");
  assert.equal(grown.verdict, "over");
});

test("R13: a frame of another size is judged against the formula at that size, never the 1280 x 720 figure; an unknown size, or arms of two sizes, read NOT RUN naming them", () => {
  const big = { width: 1920, height: 1080 };
  const bigAllocation = 15204336 + 2 * 1920 * 1080 * 4 + 1936;
  assert.equal(bigAllocation, 31795072);
  assert.equal(
    fftRead("E-FFT-ifft", bigAllocation + FFT_FLOOR, { frame: big }).pf4
      .residency.verdict,
    "within",
  );
  assert.equal(
    fftRead("E-FFT-ifft", bigAllocation + FFT_FLOOR + 1, { frame: big }).pf4
      .residency.verdict,
    "over",
  );
  // Over the 1280 x 720 figure, within the formula at 1920 x 1080.
  assert.equal(
    fftRead("E-FFT-ifft", ALLOCATION_720P + FFT_FLOOR + 1, { frame: big }).pf4
      .residency.verdict,
    "within",
  );
  // Within the 1280 x 720 figure, over the formula at 640 x 360.
  const small = { width: 640, height: 360 };
  const smallRead = fftRead("E-FFT-ifft", ALLOCATION_720P, { frame: small });
  assert.equal(smallRead.pf4.residency.verdict, "over");
  assert.equal(
    smallRead.pf4.residency.registeredAllocation.allocationBytes,
    15204336 + 2 * 640 * 360 * 4 + 1936,
  );
  // No frame size: NOT RUN, never judged against a figure.
  const unknown = fftRead("E-FFT-ifft", ALLOCATION_720P, {
    frame: null,
    baseFrame: null,
  });
  assert.equal(unknown.pf4.residency.verdict, "unmeasured");
  assert.equal(unknown.pf4.residency.limit, null);
  assert.match(
    unknown.pf4.residency.reasons[0],
    /NOT RUN: the frame's size is unknown/,
  );
  assert.equal(unknown.entry.pass, false);
  assert.equal(unknown.entry.notRun, true);
  // Arms of two sizes: NOT RUN naming both.
  const mixed = fftRead("E-FFT-ifft", ALLOCATION_720P, {
    frame: big,
    baseFrame: HD,
  });
  assert.equal(mixed.pf4.residency.verdict, "unmeasured");
  assert.match(
    mixed.pf4.residency.reasons[0],
    /base 1280 x 720, tip 1920 x 1080/,
  );
  assert.equal(mixed.entry.notRun, true);
});

/** That no cell but E-FFT-ifft reads the registered allocation or its floor, through `compare`. */
function assertNotReadByOtherCells(compare) {
  // 50,000 B over the base: over the general 40,000 B floor, within the 86,660 B one.
  for (const [cell, page] of [
    ["E-FFT-ifft-off", "ocean-off"],
    ["E-FFT-ifft-off", "ocean-enhanced-off"],
    ["E-D", "scene"],
  ]) {
    const { pf4 } = fftRead(cell, 50000, { page, compare });
    const label = `${cell} ${page} at +50,000 B`;
    assert.equal(pf4.residency.verdict, "over", label);
    assert.equal(pf4.residency.allocationBytes, 40000, label);
    assert.equal(pf4.residency.registeredAllocation, undefined, label);
    assert.equal(pf4.residency.provisionalFloor.applied, true, label);
  }
  // The same 50,000 B beyond its allocation is within on E-FFT-ifft.
  assert.equal(
    fftRead("E-FFT-ifft", ALLOCATION_720P + 50000, { compare }).pf4.residency
      .verdict,
    "within",
    "E-FFT-ifft at +50,000 B beyond its allocation",
  );
}

test("R14: no other cell reads the allocation or the 86,660 B floor: E-FFT-ifft-off (the same rig, the ocean off) and E-D keep allocation 0 and the 40,000 B provisional floor", () => {
  assertNotReadByOtherCells(compareArms);
  const carriers = Object.entries(LANDING_CELLS)
    .filter(([, cell]) => cell.residencyAllocation !== undefined)
    .map(([name]) => name);
  assert.deepEqual(carriers, ["E-FFT-ifft"]);
  assert.equal(residencyAllocationOf("E-FFT-ifft-off"), null);
  assert.equal(
    residencyAllocationOf("E-FFT-ifft"),
    FFT_OCEAN_RESIDENCY_ALLOCATION,
  );
  // The ocean-off page's banked reading (-20,480 B against the base) is within, as banked.
  assert.equal(
    fftRead("E-FFT-ifft-off", -20480, { page: "ocean-off" }).pf4.verdict,
    "within",
  );
});

/** A reader of E-FFT-ifft's PF-4 at 1280 x 720 through a mutated metric module's own residencyVerdict. */
const metricReader = (mutated) => (delta) =>
  mutated.residencyVerdict({
    baseRuns: [steadyWindow(FFT_BASE)],
    tipRuns: [steadyWindow(FFT_BASE + delta)],
    bands: {},
    cellAllocation: mutated.FFT_OCEAN_RESIDENCY_ALLOCATION,
    frames: { base: HD, tip: HD },
  });

/** `fn` throws the assertion named by `label` (the message's first line; node appends the values). */
function assertRedOn(fn, label) {
  assert.throws(
    fn,
    (error) =>
      error instanceof assert.AssertionError &&
      error.message.split("\n")[0] === label,
  );
}

test("mutant: the real metric module read directly passes the boundary (the mutants' control)", async () => {
  const real = await importMutated(MODULE_PATH, []);
  assertFftBoundary(metricReader(real));
});

test("mutant: with the allocation at 0, 'within at the allocation' goes red", async () => {
  const mutated = await importMutated(MODULE_PATH, [
    [
      "const allocation = registeredAllocationBytes(registration, tipFrame);",
      "const allocation = 0;",
    ],
  ]);
  assertRedOn(
    () => assertFftBoundary(metricReader(mutated)),
    "within at the allocation",
  );
});

test("mutant: with a larger floor (123,800 B), 'over at +103,320 B beyond the allocation' goes red", async () => {
  const mutated = await importMutated(MODULE_PATH, [
    ["floorBytes: 86660,", "floorBytes: 123800,"],
  ]);
  assertRedOn(
    () => assertFftBoundary(metricReader(mutated)),
    "over at +103,320 B beyond the allocation",
  );
});

test("mutant: with the registered-allocation branch unreachable, E-FFT-ifft falls back to the 40,000 B floor and 'within at the allocation' goes red", async () => {
  const mutated = await importMutated(MODULE_PATH, [
    [
      "} else if (cellAllocation !== null) {",
      "} else if (false && cellAllocation !== null) {",
    ],
  ]);
  assertRedOn(
    () => assertFftBoundary(metricReader(mutated)),
    "within at the allocation",
  );
});

test("mutant: with every cell handed E-FFT-ifft's registration, E-FFT-ifft-off reads the 86,660 B floor and R14 goes red", async () => {
  const mutated = await importMutated(VERDICTS_PATH, [
    [
      "? (LANDING_CELLS[cell].residencyAllocation ?? null)",
      '? (LANDING_CELLS["E-FFT-ifft"].residencyAllocation ?? null)',
    ],
  ]);
  assertRedOn(
    () => assertNotReadByOtherCells(mutated.compareArms),
    "E-FFT-ifft-off ocean-off at +50,000 B",
  );
});
