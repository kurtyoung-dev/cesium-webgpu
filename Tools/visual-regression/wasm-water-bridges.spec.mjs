// wasm-water-bridges.spec.mjs — pure-Node behavioral certification for Rust WASM v4 (NUM_SLOTS = 16), WasmHydroBridge (Slot 8), WasmOceanQuadtreeBridge (Slot 9), and frame-once astronomical tide phasor hoisting.
// @purpose Executes the real compiled cesium_wasm_bg.wasm v4 binary via WasmHydroBridge, WasmOceanQuadtreeBridge, EllipsoidalOceanQuadtree, ToroidalHydroClipmap, HarmonicTideModel, and TideConstituentGrid, verifying differential WASM-vs-JS parity and killing behavioral mutants with AssertionError.
// @status ACTIVE

import assert from "node:assert/strict";
import fs from "node:fs";
import { register } from "node:module";
import path from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { installWasmFetchShim } from "../wasm-subrange-loader.mjs";
import { bundle, mutateOrFail } from "./lib/engine-stub-bundler.mjs";
import { enableEngineTsResolution } from "./lib/engine-ts-resolver.mjs";
import { assertBehavioralMutantTurnsRed } from "./water-spec-mutants.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const ENGINE_SRC = path.join(ROOT, "packages/engine/Source");
const WASM_BIN = path.join(
  ENGINE_SRC,
  "ThirdParty/Workers/cesium_wasm_bg.wasm",
);
const WASM_GLUE = path.join(ENGINE_SRC, "ThirdParty/Workers/cesium_wasm.js");
// The arena capacity the Rust crate declares; the shipped binary must agree.
const CRATE_NUM_SLOTS = Number(
  /^pub const NUM_SLOTS: usize = (\d+);$/m.exec(
    fs
      .readFileSync(path.join(ROOT, "packages/wasm/src/lib.rs"), "utf8")
      .split("\r\n")
      .join("\n"),
  )?.[1],
);

let restoreFetch = null;
let wasmExports = null;
let engine = null;

function createMulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296.0;
  };
}

function buildSyntheticEot20Tcg1Buffer(TideConstituentGrid, TidalConstituents) {
  const ids = TidalConstituents.EOT20.map((c) => c.id);
  const nx = 37;
  const ny = 19;
  const headerBytes = 32;
  const tableBytes = ids.length * 4;
  const planePairs = nx * ny;
  const buf = new ArrayBuffer(
    headerBytes + tableBytes + planePairs * ids.length * 4,
  );
  const dv = new DataView(buf);
  dv.setUint32(0, TideConstituentGrid.MAGIC, true);
  dv.setUint16(4, 1, true);
  dv.setUint16(6, 1000, true);
  dv.setUint32(8, nx, true);
  dv.setUint32(12, ny, true);
  dv.setInt32(16, -180000000, true);
  dv.setInt32(20, 90000000, true);
  dv.setUint32(24, 10000000, true);
  dv.setUint16(28, ids.length, true);

  const bytes = new Uint8Array(buf);
  for (let c = 0; c < ids.length; c++) {
    const id = ids[c];
    for (let k = 0; k < Math.min(4, id.length); k++) {
      bytes[headerBytes + c * 4 + k] = id.charCodeAt(k);
    }
    const planeOff = headerBytes + tableBytes + c * planePairs * 4;
    for (let row = 0; row < ny; row++) {
      const latRad = ((90.0 - row * 10.0) * Math.PI) / 180.0;
      for (let col = 0; col < nx; col++) {
        const effCol = col === nx - 1 ? 0 : col;
        const lonRad = ((-180.0 + effCol * 10.0) * Math.PI) / 180.0;
        const byteOff = planeOff + (row * nx + col) * 4;
        const isLandBlock =
          (row >= 3 && row <= 4 && effCol >= 17 && effCol <= 18) ||
          (row === 11 && effCol === 29);
        if (isLandBlock) {
          dv.setInt16(byteOff, TideConstituentGrid.NO_DATA, true);
          dv.setInt16(byteOff + 2, TideConstituentGrid.NO_DATA, true);
          continue;
        }
        const ampScale = 420.0 / (1.0 + 0.35 * c);
        const reVal = Math.round(
          ampScale *
            Math.cos(2.0 * lonRad + 0.37 * c) *
            Math.cos(latRad * (1.0 + (c % 3) * 0.5)),
        );
        const imVal = Math.round(
          ampScale *
            Math.sin(2.0 * lonRad - 0.51 * c) *
            Math.sin(latRad + 0.25 * (c % 5)),
        );
        dv.setInt16(byteOff, reVal, true);
        dv.setInt16(byteOff + 2, imVal, true);
      }
    }
  }
  return buf;
}

function bruteForceEdtSdfU8(cov, width, height, rad) {
  const out = new Uint8Array(width * height);
  const clampU8 = (v) => Math.round(Math.max(0, Math.min(255, v)));
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      const v = cov[idx];
      if (rad <= 0) {
        out[idx] = clampU8(v * 255);
        continue;
      }
      const isWater = v >= 0.5;
      let bestSq = (rad + 1) * (rad + 1);
      const y0 = Math.max(0, y - rad);
      const y1 = Math.min(height - 1, y + rad);
      const x0 = Math.max(0, x - rad);
      const x1 = Math.min(width - 1, x + rad);
      for (let ny = y0; ny <= y1; ny++) {
        for (let nx = x0; nx <= x1; nx++) {
          if (cov[ny * width + nx] >= 0.5 !== isWater) {
            const dSq = (nx - x) * (nx - x) + (ny - y) * (ny - y);
            if (dSq < bestSq) {
              bestSq = dSq;
            }
          }
        }
      }
      const d = Math.sqrt(bestSq);
      out[idx] = clampU8(
        (d > rad ? v : 0.5 + (isWater ? 0.5 : -0.5) * ((d - 0.5) / rad)) * 255,
      );
    }
  }
  return out;
}

function assertByteBuffersWithinOneLsb(wasmBuf, jsBuf, label) {
  const wu = new Uint8Array(wasmBuf);
  const ju = new Uint8Array(jsBuf);
  assert.equal(wu.length, ju.length, `${label}: byte length mismatch`);
  for (let i = 0; i < wu.length; i++) {
    const diff = Math.abs(wu[i] - ju[i]);
    assert.ok(
      diff <= 1,
      `${label}: byte[${i}] differed by ${diff} (> 1 LSB): wasm=${wu[i]} vs js=${ju[i]}`,
    );
  }
}

function assertZeroTjunctionSeamError(leaves, label) {
  const eps = 1.0e-9;
  const twoPi = Math.PI * 2.0;
  const wrapLon = (d) => {
    let w = d % twoPi;
    if (w > Math.PI) w -= twoPi;
    else if (w < -Math.PI) w += twoPi;
    return w;
  };
  const checkLerp = (gotA, gotB, c0, c1, tA, tB) => {
    const expA = c0 + (c1 - c0) * tA;
    const expB = c0 + (c1 - c0) * tB;
    assert.ok(
      Math.abs(gotA - expA) <= 1.0e-6 && Math.abs(gotB - expB) <= 1.0e-6,
      `${label}: T-junction crack detected (${gotA} vs ${expA}, ${gotB} vs ${expB})`,
    );
  };
  let checkedEdges = 0;
  for (const fine of leaves) {
    for (const coarse of leaves) {
      if (coarse.level >= fine.level) {
        continue;
      }
      const ft = fine.cornerTides;
      const ct = coarse.cornerTides;
      if (
        fine.south >= coarse.south - eps &&
        fine.north <= coarse.north + eps
      ) {
        const sp = Math.max(coarse.north - coarse.south, 1.0e-12);
        const tS = (fine.south - coarse.south) / sp;
        const tN = (fine.north - coarse.south) / sp;
        if (Math.abs(wrapLon(fine.west - coarse.east)) <= eps) {
          checkLerp(ft.sw, ft.nw, ct.se, ct.ne, tS, tN);
          checkedEdges++;
        }
        if (Math.abs(wrapLon(fine.east - coarse.west)) <= eps) {
          checkLerp(ft.se, ft.ne, ct.sw, ct.nw, tS, tN);
          checkedEdges++;
        }
      }
      const dLon = wrapLon(fine.centerLonRad - coarse.centerLonRad);
      if (
        Math.abs(dLon) + 0.5 * fine.spanLonRad <=
        0.5 * coarse.spanLonRad + eps
      ) {
        const sp = Math.max(coarse.spanLonRad, 1.0e-12);
        const tW =
          (dLon - 0.5 * fine.spanLonRad + 0.5 * coarse.spanLonRad) / sp;
        const tE =
          (dLon + 0.5 * fine.spanLonRad + 0.5 * coarse.spanLonRad) / sp;
        if (Math.abs(fine.south - coarse.north) <= eps) {
          checkLerp(ft.sw, ft.se, ct.nw, ct.ne, tW, tE);
          checkedEdges++;
        }
        if (Math.abs(fine.north - coarse.south) <= eps) {
          checkLerp(ft.nw, ft.ne, ct.sw, ct.se, tW, tE);
          checkedEdges++;
        }
      }
    }
  }
  return checkedEdges;
}

before(async () => {
  enableEngineTsResolution();
  register("../wasm-subrange-loader.mjs", import.meta.url);
  const wasmBytes = fs.readFileSync(WASM_BIN);
  restoreFetch = installWasmFetchShim(wasmBytes, "wasm-water-bridges.spec.mjs");

  const glueMod = await import(pathToFileURL(WASM_GLUE).href);
  wasmExports = await glueMod.default();

  const imp = (rel) => {
    const eng = path.join(ENGINE_SRC, rel);
    if (!fs.existsSync(eng) && rel.startsWith("Core/")) {
      const core = path.join(
        ENGINE_SRC,
        "../../core/Source",
        rel.slice("Core/".length),
      );
      if (fs.existsSync(core)) {
        return import(pathToFileURL(core).href);
      }
    }
    return import(pathToFileURL(eng).href);
  };
  engine = {};
  for (const [k, rel] of [
    ["Cartesian4", "Core/Cartesian4.js"],
    ["Cartographic", "Core/Cartographic.js"],
    ["CullingVolume", "Core/CullingVolume.js"],
    ["Ellipsoid", "Core/Ellipsoid.js"],
    ["HarmonicTideModel", "Core/HarmonicTideModel.js"],
    ["JulianDate", "Core/JulianDate.js"],
    ["TidalConstituents", "Core/TidalConstituents.js"],
    ["TideConstituentGrid", "Core/TideConstituentGrid.js"],
    ["WasmFeatureDetection", "Core/WasmFeatureDetection.js"],
    ["resolveWasmGlueUrl", "Scene/resolveWasmGlueUrl.js"],
  ]) {
    engine[k] = (await imp(rel)).default;
  }
  for (const rel of [
    "Scene/WasmArenaSlots.js",
    "Core/rasterizeWaterMaskTileKernel.ts",
    "Scene/WasmHydroBridge.ts",
    "Scene/WasmOceanQuadtreeBridge.ts",
    "Scene/EllipsoidalOceanQuadtree.ts",
    "Scene/ToroidalHydroClipmap.ts",
  ]) {
    Object.assign(engine, await imp(rel));
  }
});

after(() => {
  if (restoreFetch) {
    restoreFetch();
    restoreFetch = null;
  }
});

test("1. WASM v4+ (NUM_SLOTS as lib.rs declares it, at least 16), HYDRO (Slot 8) & OCEAN_CDLOD (Slot 9) arena isolation, OOM/invalid-slot fallback, and destroy() lifecycle", async () => {
  assert.equal(
    wasmExports.version(),
    engine.WasmFeatureDetection.EXPECTED_WASM_VERSION,
  );
  assert.ok(CRATE_NUM_SLOTS >= 16, "lib.rs declares NUM_SLOTS");
  assert.equal(wasmExports.num_arena_slots(), CRATE_NUM_SLOTS);
  for (const [name, slot] of Object.entries(engine.WasmArenaSlot)) {
    assert.ok(slot < CRATE_NUM_SLOTS, `WasmArenaSlot.${name} fits the arena`);
  }
  assert.equal(Boolean(wasmExports.has_simd()), true);
  assert.equal(
    engine.WasmFeatureDetection.checkModuleSIMD(wasmExports, "water-spec"),
    true,
  );
  assert.ok(engine.WasmFeatureDetection.EXPECTED_WASM_VERSION >= 5);
  assert.equal(engine.WasmArenaSlot.HYDRO, 8);
  assert.equal(engine.WasmArenaSlot.OCEAN_CDLOD, 9);

  const ptr8 = wasmExports.alloc_buffer_slot(8, 256);
  const ptr9 = wasmExports.alloc_buffer_slot(9, 256);
  assert.ok(ptr8 > 0 && ptr9 > 0 && ptr8 !== ptr9);
  new Uint8Array(wasmExports.memory.buffer, ptr8, 256).fill(0xa5);
  new Uint8Array(wasmExports.memory.buffer, ptr9, 256).fill(0x5a);

  const grownPtr8 = wasmExports.alloc_buffer_slot(8, 131072);
  assert.ok(grownPtr8 > 0);
  new Uint8Array(wasmExports.memory.buffer, grownPtr8, 131072).fill(0x11);

  const checkPtr9 = wasmExports.alloc_buffer_slot(9, 256);
  assert.equal(checkPtr9, ptr9, "slot 9 pointer must remain stable");
  const slot9View = new Uint8Array(wasmExports.memory.buffer, checkPtr9, 256);
  for (let i = 0; i < 256; i++) {
    assert.equal(slot9View[i], 0x5a);
  }
  assert.equal(wasmExports.alloc_buffer_slot(99, 64), 0);

  const hydroBridge = new engine.WasmHydroBridge({ pixelThreshold: 64 });
  const oceanBridge = new engine.WasmOceanQuadtreeBridge({ threshold: 4 });
  const [okHydro, okOcean] = await Promise.all([
    hydroBridge.loadWasm(),
    oceanBridge.loadWasm(),
  ]);
  assert.equal(okHydro && okOcean, true);
  assert.equal(hydroBridge.wasmReady && oceanBridge.wasmReady, true);
  assert.match(hydroBridge.getDiagnostics(), /Arena slot: 8/);
  assert.match(oceanBridge.getDiagnostics(), /Arena slot: 9/);

  const oomHydro = new engine.WasmHydroBridge({ pixelThreshold: 16 });
  await oomHydro.loadWasm();
  oomHydro._arenaSlot = 99;
  const fallbackTile = oomHydro.rasterizeTile({
    width: 16,
    height: 16,
    west: -0.01,
    south: -0.01,
    east: 0.01,
    north: 0.01,
    oceanDefault: true,
  });
  assert.equal(oomHydro.stats.usedWasm, false);
  assert.equal(oomHydro.stats.fallbackCount, 1);
  assert.equal(new Uint8Array(fallbackTile.hydroBuffer)[0], 255);

  const oomOcean = new engine.WasmOceanQuadtreeBridge({ threshold: 1 });
  await oomOcean.loadWasm();
  oomOcean._arenaSlot = 99;
  const cam = engine.Ellipsoid.WGS84.cartographicToCartesian(
    engine.Cartographic.fromDegrees(0.0, 0.0, 1.0e6),
  );
  assert.equal(
    oomOcean.cullCandidates(
      [{ rootIndex: 0, level: 0, x: 0, y: 0 }],
      cam,
      0.0,
      0.0,
    ),
    null,
  );
  assert.equal(oomOcean.stats.usedWasm, false);
  assert.equal(oomOcean.stats.fallbackCount, 1);

  hydroBridge.destroy();
  oceanBridge.destroy();
  assert.equal(hydroBridge.isDestroyed() && oceanBridge.isDestroyed(), true);
  assert.equal(hydroBridge.wasmReady || oceanBridge.wasmReady, false);
});

test("2. WasmHydroBridge (Slot 8), standalone Felzenszwalb-Huttenlocher 2D EDT (rad 1..16), bathymetry slope, worker URL entry, and ToroidalHydroClipmap match JS within <= 1 u8 LSB", async () => {
  const realWarn = console.warn.bind(console);
  let sawFallbackWarn = false;
  console.warn = (...args) => {
    if (args.join(" ").includes("using JS fallback")) {
      sawFallbackWarn = true;
    }
    realWarn(...args);
  };

  try {
    const bridge = new engine.WasmHydroBridge({
      pixelThreshold: 64,
      vertexThreshold: 4,
    });
    await bridge.loadWasm();
    assert.equal(bridge.wasmReady, true);

    const rngEdt = createMulberry32(0x7a01eed5);
    const edtW = 48;
    const edtH = 40;
    const cov = new Float32Array(edtW * edtH);
    for (let y = 0; y < edtH; y++) {
      for (let x = 0; x < edtW; x++) {
        const dx = x - 22.5;
        const dy = y - 19.0;
        const dSq = dx * dx + dy * dy;
        const inRing = dSq < 14.2 * 14.2 && dSq > 5.3 * 5.3;
        cov[y * edtW + x] = inRing !== rngEdt() > 0.92 ? 1.0 : 0.0;
      }
    }
    for (const rad of [1, 2, 3, 5, 8, 12, 16]) {
      const wasmEdt = bridge.computeEdt2dSdf(cov, edtW, edtH, rad);
      assert.ok(wasmEdt instanceof Uint8Array);
      const refEdt = bruteForceEdtSdfU8(cov, edtW, edtH, rad);
      assertByteBuffersWithinOneLsb(
        wasmEdt.buffer,
        refEdt.buffer,
        `standalone EDT rad=${rad}`,
      );
      for (let i = 0; i < refEdt.length; i++) {
        if (refEdt[i] === 0 || refEdt[i] === 255) {
          assert.equal(wasmEdt[i], refEdt[i]);
        }
      }
    }

    const slopeDepths = new Float32Array(32 * 32);
    for (let i = 0; i < slopeDepths.length; i++) {
      slopeDepths[i] = 3.0 + (i % 32) * 2.5 + Math.floor(i / 32) * 1.75;
    }
    const standaloneBathy = bridge.computeBathymetrySlope(
      slopeDepths,
      32,
      32,
      50.0,
      50.0,
    );
    assert.ok(
      standaloneBathy instanceof Uint8Array && standaloneBathy[66 * 4 + 2] > 0,
    );

    const rng = createMulberry32(0xc0a5711e);
    const resolutions = [
      [64, 64],
      [128, 128],
      [256, 256],
    ];
    const wrapLon = (lon) =>
      lon > Math.PI
        ? lon - Math.PI * 2.0
        : lon < -Math.PI
          ? lon + Math.PI * 2.0
          : lon;

    for (let caseIdx = 0; caseIdx < 7; caseIdx++) {
      const [w, h] = resolutions[caseIdx % resolutions.length];
      const centerLon =
        caseIdx % 2 === 1
          ? Math.PI - 0.004 + (rng() - 0.5) * 0.002
          : (rng() - 0.5) * 2.4;
      const centerLat = (rng() - 0.5) * 1.1;
      const halfSpan = 0.012 + rng() * 0.008;
      const east = wrapLon(centerLon + halfSpan);
      const west = centerLon - halfSpan;
      const south = centerLat - halfSpan;
      const north = centerLat + halfSpan;

      const outerVerts = 8;
      const holeVerts = 5;
      const polyCoords = [];
      for (let k = 0; k < outerVerts; k++) {
        const ang = (k / outerVerts) * Math.PI * 2.0;
        const radScale = (k % 2 === 0 ? 0.62 : 0.38) * halfSpan;
        polyCoords.push(
          wrapLon(centerLon + Math.cos(ang) * radScale),
          centerLat + Math.sin(ang) * radScale,
        );
      }
      for (let k = 0; k < holeVerts; k++) {
        const ang = -(k / holeVerts) * Math.PI * 2.0;
        const radScale = 0.16 * halfSpan;
        polyCoords.push(
          wrapLon(centerLon + Math.cos(ang) * radScale),
          centerLat + Math.sin(ang) * radScale,
        );
      }

      const oceanDefault = caseIdx % 3 === 0;
      const islandCoords = [
        wrapLon(centerLon - 0.75 * halfSpan),
        centerLat - 0.75 * halfSpan,
        wrapLon(centerLon - 0.45 * halfSpan),
        centerLat - 0.72 * halfSpan,
        wrapLon(centerLon - 0.5 * halfSpan),
        centerLat - 0.42 * halfSpan,
      ];
      const riverCoords = [];
      for (let s = 0; s < 5; s++) {
        const t = -0.85 + (s / 4) * 1.7;
        riverCoords.push(
          wrapLon(centerLon + t * halfSpan),
          centerLat + Math.sin(t * 2.6 + caseIdx) * 0.45 * halfSpan,
        );
      }

      const bw = 12;
      const bh = 12;
      const depthsMeters = new Float32Array(bw * bh);
      for (let i = 0; i < bw * bh; i++) {
        const bx = (i % bw) / (bw - 1);
        const by = Math.floor(i / bw) / (bh - 1);
        depthsMeters[i] =
          1.5 + 180.0 * bx * bx + 95.0 * Math.sin(by * Math.PI) + rng() * 12.0;
      }

      const baseRgbaHydro =
        caseIdx === 2 ? new Uint8Array(w * h * 4) : undefined;
      if (baseRgbaHydro) {
        for (let i = 0; i < w * h; i++) {
          const wet = i % 7 < 3 ? 255 : 0;
          baseRgbaHydro.set([wet, wet ? 0x31 : 0, 128, wet ? 51 : 0], i * 4);
        }
      }
      const baseMask = caseIdx === 4 ? new Uint8Array(w * h) : undefined;
      if (baseMask) {
        for (let i = 0; i < w * h; i++) {
          baseMask[i] = (i + Math.floor(i / w)) % 5 === 0 ? 255 : 0;
        }
      }

      const params = {
        width: w,
        height: h,
        west,
        south,
        east,
        north,
        oceanDefault,
        defaultWaterTypeCode: 1,
        defaultOpticalClass: 0.18,
        defaultDepthMeters: 42.0,
        sdfRadiusTexels: caseIdx % 7,
        baseMask,
        baseRgbaHydro,
        polygons: [
          {
            coords: polyCoords,
            ringCounts: [outerVerts, holeVerts],
            waterTypeCode: 3,
            opticalClass: 0.42,
            invert: false,
          },
          ...(oceanDefault
            ? [
                {
                  coords: islandCoords,
                  waterTypeCode: 1,
                  opticalClass: 0.15,
                  invert: true,
                },
              ]
            : []),
        ],
        rivers: [
          {
            coords: riverCoords,
            widthMeters: 55.0 + caseIdx * 25.0,
            waterTypeCode: 9,
            opticalClass: 0.64,
          },
        ],
        bathymetry: { width: bw, height: bh, depthsMeters },
      };

      const wasmTransfer = [];
      const wasmOut = bridge.rasterizeTile(params, wasmTransfer);
      assert.equal(bridge.stats.usedWasm, true);
      assert.equal(wasmTransfer.length, 2);

      const jsOut = engine.rasterizeWaterMaskTile(params);
      assertByteBuffersWithinOneLsb(
        wasmOut.hydroBuffer,
        jsOut.hydroBuffer,
        `case ${caseIdx} hydro`,
      );
      assertByteBuffersWithinOneLsb(
        wasmOut.bathyBuffer,
        jsOut.bathyBuffer,
        `case ${caseIdx} bathy`,
      );
    }

    const workerBase = {
      width: 64,
      height: 64,
      west: -0.02,
      south: -0.02,
      east: 0.02,
      north: 0.02,
      oceanDefault: false,
      sdfRadiusTexels: 3,
      polygons: [
        {
          coords: [-0.01, -0.01, 0.01, -0.01, 0.01, 0.01, -0.01, 0.01],
          waterTypeCode: 2,
          opticalClass: 0.35,
        },
      ],
    };
    const workerTransfers = [];
    const workerOut = await engine.rasterizeWaterMaskTileWorkerEntry(
      { ...workerBase, wasmGlueUrl: engine.resolveWasmGlueUrl() },
      workerTransfers,
    );
    assert.equal(workerTransfers.length, 2);
    const workerJsRef = engine.rasterizeWaterMaskTile(workerBase);
    assertByteBuffersWithinOneLsb(
      workerOut.hydroBuffer,
      workerJsRef.hydroBuffer,
      "worker entry WASM vs JS hydro",
    );

    const featureFn = (r) => {
      const [dx, dy] = [r.east - r.west, r.north - r.south];
      return {
        oceanDefault: false,
        sdfRadiusTexels: 2,
        polygons: [
          {
            coords: [
              r.west + 0.25 * dx,
              r.south + 0.25 * dy,
              r.west + 0.75 * dx,
              r.south + 0.25 * dy,
              r.west + 0.75 * dx,
              r.south + 0.75 * dy,
              r.west + 0.25 * dx,
              r.south + 0.75 * dy,
            ],
            waterTypeCode: 3,
            opticalClass: 0.4,
          },
        ],
      };
    };
    const clipWasm = new engine.ToroidalHydroClipmap({
      ringSizeTexels: 128,
      ringCount: 3,
      maxStripUploadsPerFrame: 12,
      featureProvider: featureFn,
    });
    const clipJs = new engine.ToroidalHydroClipmap({
      ringSizeTexels: 128,
      ringCount: 3,
      maxStripUploadsPerFrame: 12,
      featureProvider: featureFn,
      rasterizeFn: (p) => engine.rasterizeWaterMaskTile(p),
    });
    await clipWasm.loadWasm();
    clipWasm.updateForCamera(0.0, 0.0);
    clipJs.updateForCamera(0.0, 0.0);
    assert.ok(clipWasm.wasmBridge.stats.tilesRasterized >= 3);
    assert.equal(clipWasm.wasmBridge.stats.usedWasm, true);
    const uploadsWasm = clipWasm.drainPendingUploads(12);
    const uploadsJs = clipJs.drainPendingUploads(12);
    assert.equal(uploadsWasm.length, uploadsJs.length);
    for (let i = 0; i < uploadsWasm.length; i++) {
      assertByteBuffersWithinOneLsb(
        uploadsWasm[i].hydroRgba.buffer,
        uploadsJs[i].hydroRgba.buffer,
        `ToroidalHydroClipmap strip ${i}`,
      );
    }
    clipWasm.destroy();
    clipJs.destroy();
    bridge.destroy();
    assert.equal(sawFallbackWarn, false);
  } finally {
    console.warn = realWarn;
  }
});

test("3. HarmonicTideModel.computePhasors + TideConstituentGrid#sampleHeightWithPhasors (<= 1e-11 m) and WasmOceanQuadtreeBridge (Slot 9) + EllipsoidalOceanQuadtree across 5 global regimes", async () => {
  const tcgBuffer = buildSyntheticEot20Tcg1Buffer(
    engine.TideConstituentGrid,
    engine.TidalConstituents,
  );
  const grid = new engine.TideConstituentGrid(tcgBuffer);
  assert.equal(grid.constituentCount, 17);
  assert.ok(grid.rawInt16Values instanceof Int16Array);

  const rng = createMulberry32(0xe072017c);
  const station = grid.createStation();
  const cosPhasors = new Float64Array(17);
  const sinPhasors = new Float64Array(17);
  const baseEpoch = engine.JulianDate.fromIso8601("2025-01-01T00:00:00Z");
  let sawPartialCoast = false;
  let sawAllLandInvalid = false;

  const fixedStations = [
    [-5.0, 55.0],
    [-5.0, 50.0],
    [110.0, -20.0],
    [179.95, 0.0],
    [-180.0, -89.9],
  ];

  for (let i = 0; i < 50; i++) {
    const t = engine.JulianDate.addSeconds(
      baseEpoch,
      rng() * 10.0 * 365.25 * 86400.0,
      new engine.JulianDate(),
    );
    const [lonDeg, latDeg] =
      i < fixedStations.length
        ? fixedStations[i]
        : [(rng() - 0.5) * 360.0, (rng() - 0.5) * 180.0];

    engine.HarmonicTideModel.computePhasors(
      t,
      grid.constituents,
      cosPhasors,
      sinPhasors,
    );
    const fast = grid.sampleHeightWithPhasors(
      lonDeg,
      latDeg,
      cosPhasors,
      sinPhasors,
    );
    grid.sampleInto(lonDeg, latDeg, station);
    const ref = engine.HarmonicTideModel.predict(t, station);

    assert.equal(fast.valid, ref.valid);
    assert.ok(Math.abs(fast.coverage - station.coverage) <= 1.0e-12);
    if (!fast.valid) {
      sawAllLandInvalid = true;
      assert.equal(fast.heightM, 0.0);
    } else {
      sawPartialCoast ||= fast.coverage > 0.0 && fast.coverage < 1.0;
      assert.ok(Math.abs(fast.heightM - ref.heightM) <= 1.0e-11);
    }
  }
  assert.equal(sawPartialCoast && sawAllLandInvalid, true);

  const qtWasm = new engine.EllipsoidalOceanQuadtree();
  const qtJs = new engine.EllipsoidalOceanQuadtree();
  await qtWasm.loadWasm();
  qtJs.wasmBridge.threshold = 1_000_000;
  assert.equal(qtWasm.wasmBridge.wasmReady, true);

  const time = engine.JulianDate.fromIso8601("2026-11-07T08:30:00Z");
  const camDeg = (lon, lat, alt) =>
    engine.Ellipsoid.WGS84.cartographicToCartesian(
      engine.Cartographic.fromDegrees(lon, lat, alt),
    );
  const sixPlaneFrustum = new engine.CullingVolume([
    engine.Cartesian4.fromElements(0.0, 0.0, 1.0, -3.72e6),
    engine.Cartesian4.fromElements(0.0, 0.0, -1.0, 7.0e6),
    engine.Cartesian4.fromElements(1.0, 0.0, 0.0, 7.0e6),
    engine.Cartesian4.fromElements(-1.0, 0.0, 0.0, 3.0e6),
    engine.Cartesian4.fromElements(0.0, 1.0, 0.0, 7.0e6),
    engine.Cartesian4.fromElements(0.0, -1.0, 0.0, 7.0e6),
  ]);

  const regimes = [
    {
      label: "sea-level 12 m",
      cam: camDeg(-122.48, 37.82, 12.0),
      maxLevel: 12,
      maxLeaves: 96,
    },
    {
      label: "coastal NO_DATA 1.8 km",
      cam: camDeg(-4.8, 52.5, 1800.0),
      maxLevel: 10,
      maxLeaves: 88,
    },
    {
      label: "antimeridian 15 km",
      cam: camDeg(179.92, -16.8, 15000.0),
      maxLevel: 9,
      maxLeaves: 92,
    },
    {
      label: "polar 88.5 deg N 25 km",
      cam: camDeg(45.0, 88.5, 25000.0),
      maxLevel: 8,
      maxLeaves: 84,
    },
    {
      label: "ISS orbital 437 km + 6-plane frustum",
      cam: camDeg(140.15, 35.65, 437000.0),
      maxLevel: 8,
      maxLeaves: 96,
      cullingVolume: sixPlaneFrustum,
    },
  ];

  for (const rg of regimes) {
    const opts = {
      cameraPositionWC: rg.cam,
      time,
      tideAtlas: grid,
      tideEnabled: true,
      tideExaggeration: 1.5,
      surgeHeightMeters: 0.25,
      geoidUndulationMeters: -12.4,
      maxLevel: rg.maxLevel,
      maxLeaves: rg.maxLeaves,
      cullingVolume: rg.cullingVolume,
    };
    const leavesWasm = qtWasm.selectNodes(opts);
    const leavesJs = qtJs.selectNodes(opts);

    const nLeaves = leavesWasm.length;
    assert.equal(qtWasm.wasmBridge.stats.usedWasm, true);
    assert.equal(qtWasm.wasmBridge.stats.lastTideMode, 1);
    assert.equal(qtJs.wasmBridge.stats.usedWasm, false);
    assert.equal(nLeaves, leavesJs.length);
    assert.ok(!rg.cullingVolume || (nLeaves > 0 && nLeaves < 96));

    for (let i = 0; i < leavesWasm.length; i++) {
      const lw = leavesWasm[i];
      const lj = leavesJs[i];
      assert.equal(lw.rootIndex, lj.rootIndex);
      assert.equal(lw.level, lj.level);
      assert.equal(lw.x, lj.x);
      assert.equal(lw.y, lj.y);
      assert.equal(lw.mortonIndex, lj.mortonIndex);
    }

    const gpuWasm = qtWasm.packedGpuData;
    const gpuJs = qtJs.packedGpuData;
    assert.equal(
      gpuWasm.length,
      engine.CDLOD_MAX_GPU_NODES * engine.CDLOD_NODE_STRIDE_FLOATS,
    );
    for (let k = 0; k < gpuWasm.length; k++) {
      const diff = Math.abs(gpuWasm[k] - gpuJs[k]);
      assert.ok(
        diff <= 1.0e-5,
        `${rg.label}: packedGpuData[${k}] differed by ${diff}`,
      );
    }

    const stitchedWasm = assertZeroTjunctionSeamError(leavesWasm, rg.label);
    const stitchedJs = assertZeroTjunctionSeamError(leavesJs, rg.label);
    assert.ok(stitchedWasm >= 1 && stitchedWasm === stitchedJs);
  }

  qtWasm.destroy();
  qtJs.destroy();
});

test("4. BEHAVIOURAL MUTANTS: inverted EDT shoreline SDF, flipped harmonic phasor sine sign, and broken O(N) T-junction stitch all fail with AssertionError", async () => {
  const wasmHydroBridge = new engine.WasmHydroBridge({ pixelThreshold: 64 });
  await wasmHydroBridge.loadWasm();

  await assertBehavioralMutantTurnsRed(
    "M-W7A-1 invert shoreline SDF sign in rasterizeWaterMaskTileKernel.ts",
    [
      {
        file: "packages/engine/Source/Core/rasterizeWaterMaskTileKernel.ts",
        replacements: [["(v >= 0.5 ? 0.5 : -0.5)", "(v >= 0.5 ? -0.5 : 0.5)"]],
      },
    ],
    async ({ importModule }) => {
      const kernelMod = await importModule(
        "packages/engine/Source/Core/rasterizeWaterMaskTileKernel.ts",
      );
      const tileParams = {
        width: 32,
        height: 32,
        west: -0.01,
        south: -0.01,
        east: 0.01,
        north: 0.01,
        oceanDefault: false,
        sdfRadiusTexels: 3,
        polygons: [
          {
            coords: [
              -0.005, -0.005, 0.005, -0.005, 0.005, 0.005, -0.005, 0.005,
            ],
            waterTypeCode: 2,
            opticalClass: 0.3,
          },
        ],
      };
      const wasmOut = wasmHydroBridge.rasterizeTile(tileParams);
      const jsOut = kernelMod.rasterizeWaterMaskTile(tileParams);
      assertByteBuffersWithinOneLsb(
        wasmOut.hydroBuffer,
        jsOut.hydroBuffer,
        "M-W7A-1 shoreline SDF parity",
      );
    },
  );
  wasmHydroBridge.destroy();

  const tcgPath = path.join(ENGINE_SRC, "Core/TideConstituentGrid.js");
  const mutTcgMod = await bundle({
    path: tcgPath,
    source: mutateOrFail(
      fs.readFileSync(tcgPath, "utf8").replace(/\r\n/g, "\n"),
      (s) =>
        s.replace(
          "const term = cosPhasors[c] * re + sinPhasors[c] * im;",
          "const term = cosPhasors[c] * re - sinPhasors[c] * im;",
        ),
      "M-W7A-2 flip harmonic phasor quadrature sign",
    ),
    realDir: path.join(ENGINE_SRC, "Core"),
    real: [
      "Check.js",
      "DeveloperError.js",
      "Frozen.js",
      "Math.js",
      "TidalConstituents.js",
    ],
  });
  assert.throws(
    () => {
      const MutTideGrid = mutTcgMod.default;
      const mutGrid = new MutTideGrid(
        buildSyntheticEot20Tcg1Buffer(
          engine.TideConstituentGrid,
          engine.TidalConstituents,
        ),
      );
      const jd = engine.JulianDate.fromIso8601("2026-08-19T14:20:00Z");
      const [cosP, sinP] = [new Float64Array(17), new Float64Array(17)];
      engine.HarmonicTideModel.computePhasors(
        jd,
        mutGrid.constituents,
        cosP,
        sinP,
      );
      const fast = mutGrid.sampleHeightWithPhasors(-32.5, 24.0, cosP, sinP);
      const st = mutGrid.createStation();
      mutGrid.sampleInto(-32.5, 24.0, st);
      assert.ok(
        Math.abs(
          fast.heightM - engine.HarmonicTideModel.predict(jd, st).heightM,
        ) <= 1.0e-11,
      );
    },
    { code: "ERR_ASSERTION" },
  );

  const qtPath = path.join(ENGINE_SRC, "Scene/EllipsoidalOceanQuadtree.ts");
  const mutQtMod = await bundle({
    path: qtPath,
    source: fs.readFileSync(qtPath, "utf8").replace(/\r\n/g, "\n"),
    realDir: path.join(ENGINE_SRC, "Core"),
    real: ["HarmonicTideModel.js"],
    overrides: [
      {
        basename: "EllipsoidalOceanQuadtreeSeams.ts",
        mutate: (t) =>
          t.replace(
            "const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;",
            "const lerp = (a: number): number => a;",
          ),
        label: "M-W7A-3 corrupt O(N) T-junction midpoint lerp",
      },
    ],
  });
  assert.throws(
    () => {
      const mutQt = new mutQtMod.EllipsoidalOceanQuadtree();
      const camWC = engine.Ellipsoid.WGS84.cartographicToCartesian(
        engine.Cartographic.fromDegrees(-45.0, 25.0, 15000.0),
      );
      const leaves = mutQt.selectNodes({
        cameraPositionWC: camWC,
        time: engine.JulianDate.fromIso8601("2026-11-02T06:00:00Z"),
        tideModel: {
          evaluateHeight: (_t, lon, lat) =>
            1.9 * Math.sin(lon * 9.0) * Math.cos(lat * 7.0),
        },
        tideEnabled: true,
        tideExaggeration: 2.0,
        maxLevel: 8,
        maxLeaves: 48,
      });
      assertZeroTjunctionSeamError(leaves, "M-W7A-3 mutated stitcher");
    },
    { code: "ERR_ASSERTION" },
  );
});
