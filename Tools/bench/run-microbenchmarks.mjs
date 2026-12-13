#!/usr/bin/env node
// run-microbenchmarks.mjs — Unified Node CPU & WASM SIMD microbenchmark runner.
//
// @purpose Executes deterministic Node CPU hot-path (Matrix4, BoundingSphere, HeightmapTessellator) and WASM SIMD vs scalar JS parity benchmarks (WasmRTEBridge, WasmMatrixBridge, WasmCullBridge) with silent-fallback tripwires.
// @status ACTIVE

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  f32BytesEqual,
  installWasmFetchShim,
} from "../wasm-subrange-loader.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const ENGINE_SRC = path.join(REPO_ROOT, "packages/engine/Source");
const WASM_BIN_PATH = path.join(
  ENGINE_SRC,
  "ThirdParty/Workers/cesium_wasm_bg.wasm",
);

function parseArgs(argv) {
  const args = {
    suite: "all",
    quick: false,
    jsonPath: null,
    comparePath: null,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--suite") args.suite = argv[++i];
    else if (a === "--quick") args.quick = true;
    else if (a === "--json") args.jsonPath = argv[++i];
    else if (a === "--compare") args.comparePath = argv[++i];
    else throw new Error(`Unknown flag: ${a}`);
  }
  if (!["all", "js", "wasm"].includes(args.suite)) {
    throw new Error(`--suite must be all|js|wasm; got ${args.suite}`);
  }
  return args;
}

function round(v, d = 4) {
  return Number(v.toFixed(d));
}

function stats(samples, workUnitsPerRep) {
  const sorted = [...samples].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  const medianMs =
    sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  const p95Idx = Math.min(
    sorted.length - 1,
    Math.floor(0.95 * (sorted.length - 1)),
  );
  const safeMedian = Math.max(medianMs, 1e-6);
  return {
    medianMs: round(medianMs),
    p95Ms: round(sorted[p95Idx]),
    minMs: round(sorted[0]),
    opsPerSec: Math.round((workUnitsPerRep * 1000) / safeMedian),
  };
}

function measureFn(fn, reps, warmup, workUnitsPerRep) {
  for (let i = 0; i < warmup; i++) {
    fn();
  }
  const samples = new Array(reps);
  for (let i = 0; i < reps; i++) {
    const t0 = performance.now();
    fn();
    samples[i] = performance.now() - t0;
  }
  return stats(samples, workUnitsPerRep);
}

function readGitHead() {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    }).trim();
  } catch {
    return "unknown";
  }
}

async function importEngine(relPath) {
  return import(pathToFileURL(path.join(ENGINE_SRC, relPath)).href);
}

async function runJsBenchmarks(quick) {
  const [
    { Matrix4, Cartesian3, BoundingSphere, Rectangle },
    { default: HeightmapTessellator },
  ] = await Promise.all([
    import("@cesium/core"),
    importEngine("Core/HeightmapTessellator.js"),
  ]);

  const out = [];
  const reps = quick ? 8 : 25;
  const warmup = quick ? 2 : 6;

  // 1. Matrix4.multiply throughput
  const matCount = quick ? 4000 : 20000;
  const matA = Matrix4.fromTranslation(new Cartesian3(120, -45, 310));
  const matB = Matrix4.fromUniformScale(1.0025);
  const matScratch = new Matrix4();
  const matTiming = measureFn(
    () => {
      for (let i = 0; i < matCount; i++) {
        Matrix4.multiply(matA, matB, matScratch);
      }
    },
    reps,
    warmup,
    matCount,
  );
  out.push({
    id: "js-matrix4-multiply",
    suite: "js",
    count: matCount,
    reps,
    ...matTiming,
    parityOk: Number.isFinite(matScratch[12]),
    wasmUsed: false,
  });

  // 2. BoundingSphere.union + Cartesian3.distance
  const sphereCount = quick ? 2500 : 10000;
  const spheresA = Array.from(
    { length: sphereCount },
    (_, i) => new BoundingSphere(new Cartesian3(i * 1.1, i * -0.4, 50), 12),
  );
  const spheresB = Array.from(
    { length: sphereCount },
    (_, i) =>
      new BoundingSphere(new Cartesian3(i * 1.1 + 8, i * -0.4 + 3, 55), 14),
  );
  const unionOut = new BoundingSphere();
  let lastDist = 0;
  const bsTiming = measureFn(
    () => {
      for (let i = 0; i < sphereCount; i++) {
        BoundingSphere.union(spheresA[i], spheresB[i], unionOut);
        lastDist = Cartesian3.distance(unionOut.center, spheresA[i].center);
      }
    },
    reps,
    warmup,
    sphereCount,
  );
  out.push({
    id: "js-bounding-sphere-union",
    suite: "js",
    count: sphereCount,
    reps,
    ...bsTiming,
    parityOk: Number.isFinite(lastDist),
    wasmUsed: false,
  });

  // 3. HeightmapTessellator.computeVertices (scalar JS baseline)
  const hmSide = quick ? 33 : 65;
  const hmValues = new Uint16Array(hmSide * hmSide);
  for (let i = 0; i < hmValues.length; i++) {
    hmValues[i] = (i * 37) & 0xffff;
  }
  const hmRect = Rectangle.fromDegrees(-122.5, 37.5, -122.0, 38.0);
  const hmTiming = measureFn(
    () => {
      HeightmapTessellator.computeVertices({
        heightmap: hmValues,
        width: hmSide,
        height: hmSide,
        skirtHeight: 100.0,
        nativeRectangle: hmRect,
        rectangle: hmRect,
        isGeographic: true,
        heightScale: 0.1,
        heightOffset: -500.0,
        _wasmThresholdOverride: Number.POSITIVE_INFINITY,
      });
    },
    quick ? 6 : 15,
    2,
    hmSide * hmSide,
  );
  out.push({
    id: "js-heightmap-tessellate",
    suite: "js",
    count: hmSide * hmSide,
    reps: quick ? 6 : 15,
    ...hmTiming,
    parityOk: true,
    wasmUsed: false,
  });

  return out;
}

async function runWasmBenchmarks(quick) {
  const wasmBytes = await readFile(WASM_BIN_PATH);
  const restoreFetch = installWasmFetchShim(wasmBytes, "microbench");
  const prevWarn = console.warn;
  let silentFallbackWarn = false;
  console.warn = (...args) => {
    if (args.join(" ").includes("using JS fallback")) {
      silentFallbackWarn = true;
    }
    prevWarn(...args);
  };

  try {
    const [
      { default: WasmRTEBridge },
      { default: WasmMatrixBridge },
      { default: WasmCullBridge },
      { BoundingSphere, Cartesian3, Cartesian4 },
      { default: WasmLoader },
    ] = await Promise.all([
      importEngine("Scene/WasmRTEBridge.js"),
      importEngine("Scene/WasmMatrixBridge.js"),
      importEngine("Scene/WasmCullBridge.js"),
      import("@cesium/core"),
      importEngine("Scene/WasmLoader.js"),
    ]);
    // The culling kernel runs in WebAssembly only when acceleration is enabled.
    WasmLoader.accelerationEnabled = true;

    const rte = new WasmRTEBridge();
    const ready = await rte.loadWasm();
    if (!ready || !rte.wasmReady) {
      throw new Error("cesium_wasm failed to load under Node fetch shim");
    }

    const out = [];
    const reps = quick ? 10 : 30;
    const warmup = quick ? 3 : 8;

    // 1. WASM RTE encode vs JS fround
    const rteCount = quick ? 10000 : 50000;
    const positions = new Float64Array(rteCount * 3);
    for (let i = 0; i < rteCount; i++) {
      positions[i * 3] = -6378137.125 + i * 12.345;
      positions[i * 3 + 1] = 1234567.875 - i * 9.875;
      positions[i * 3 + 2] = 5500000.25 + i * 0.125;
    }
    const wHi = new Float32Array(rteCount * 3);
    const wLo = new Float32Array(rteCount * 3);
    const jHi = new Float32Array(rteCount * 3);
    const jLo = new Float32Array(rteCount * 3);

    rte.threshold = 1;
    rte.batchEncodeRange(positions, 0, rteCount, wHi, wLo, 0);
    const rteWasmUsed = rte._lastWasmUsed === true;
    rte.threshold = 1e9;
    rte.batchEncodeRange(positions, 0, rteCount, jHi, jLo, 0);
    const rteParityOk = f32BytesEqual(wHi, jHi) && f32BytesEqual(wLo, jLo);

    rte.threshold = 1e9;
    const rteScalar = measureFn(
      () => rte.batchEncodeRange(positions, 0, rteCount, jHi, jLo, 0),
      reps,
      warmup,
      rteCount,
    );
    rte.threshold = 1;
    const rteWasm = measureFn(
      () => rte.batchEncodeRange(positions, 0, rteCount, wHi, wLo, 0),
      reps,
      warmup,
      rteCount,
    );
    out.push({
      id: "wasm-rte-encode",
      suite: "wasm",
      count: rteCount,
      reps,
      ...rteWasm,
      scalarMedianMs: rteScalar.medianMs,
      speedupVsScalar: round(
        rteScalar.medianMs / Math.max(rteWasm.medianMs, 1e-6),
        3,
      ),
      parityOk: rteParityOk,
      wasmUsed: rteWasmUsed,
    });

    // 2. WASM Matrix4 batch multiply vs JS
    const matBridge = new WasmMatrixBridge();
    const matN = quick ? 4096 : 16384;
    const leftMats = new Float32Array(matN * 16);
    const rightMat = new Float32Array([
      1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 10, -20, 30, 1,
    ]);
    for (let i = 0; i < matN; i++) {
      const o = i * 16;
      leftMats[o] = 1;
      leftMats[o + 5] = 1;
      leftMats[o + 10] = 1;
      leftMats[o + 15] = 1;
      leftMats[o + 12] = i * 0.25;
      leftMats[o + 13] = -i * 0.5;
      leftMats[o + 14] = i * 0.125;
    }
    const wMatOut = new Float32Array(matN * 16);
    const jMatOut = new Float32Array(matN * 16);

    matBridge.threshold = 1;
    matBridge.batchMultiplyMatrices(leftMats, rightMat, matN, wMatOut);
    const matWasmUsed = matBridge._lastWasmUsed === true;
    matBridge.threshold = 1e9;
    matBridge.batchMultiplyMatrices(leftMats, rightMat, matN, jMatOut);
    let maxMatDiff = 0;
    for (let i = 0; i < wMatOut.length; i++) {
      const d = Math.abs(wMatOut[i] - jMatOut[i]);
      if (d > maxMatDiff) maxMatDiff = d;
    }
    const matParityOk = maxMatDiff <= 1e-3;

    matBridge.threshold = 1e9;
    const matScalar = measureFn(
      () => matBridge.batchMultiplyMatrices(leftMats, rightMat, matN, jMatOut),
      reps,
      warmup,
      matN,
    );
    matBridge.threshold = 1;
    const matWasm = measureFn(
      () => matBridge.batchMultiplyMatrices(leftMats, rightMat, matN, wMatOut),
      reps,
      warmup,
      matN,
    );
    out.push({
      id: "wasm-mat4-multiply",
      suite: "wasm",
      count: matN,
      reps,
      ...matWasm,
      scalarMedianMs: matScalar.medianMs,
      speedupVsScalar: round(
        matScalar.medianMs / Math.max(matWasm.medianMs, 1e-6),
        3,
      ),
      parityOk: matParityOk,
      wasmUsed: matWasmUsed,
    });

    // 3. WASM Frustum cull vs JS
    const cullCount = quick ? 2000 : 12000;
    const cullBridge = new WasmCullBridge({
      capacity: cullCount + 1024,
      threshold: 1,
    });
    const cullingVolume = {
      planes: [
        new Cartesian4(1, 0, 0, 1500),
        new Cartesian4(-1, 0, 0, 1500),
        new Cartesian4(0, 1, 0, 1500),
        new Cartesian4(0, -1, 0, 1500),
        new Cartesian4(0, 0, 1, 1500),
        new Cartesian4(0, 0, -1, 1500),
      ],
    };
    const camPos = new Cartesian3(0, 0, 0);
    const cmds = Array.from({ length: cullCount }, (_, i) => ({
      boundingVolume: new BoundingSphere(
        new Cartesian3((i % 2 === 0 ? 500 : 4000) + (i % 17), 100, -100),
        25,
      ),
    }));

    cullBridge.threshold = 1;
    const wVis = cullBridge.cullCommands(cullingVolume, cmds, camPos);
    const cullWasmUsed = cullBridge._stats.usedWasm === true;
    cullBridge.threshold = 1e9;
    const jVis = cullBridge.cullCommands(cullingVolume, cmds, camPos);
    const cullParityOk =
      wVis.length === jVis.length && wVis.every((v, idx) => v === jVis[idx]);

    cullBridge.threshold = 1e9;
    const cullScalar = measureFn(
      () => cullBridge.cullCommands(cullingVolume, cmds, camPos),
      reps,
      warmup,
      cullCount,
    );
    cullBridge.threshold = 1;
    const cullWasm = measureFn(
      () => cullBridge.cullCommands(cullingVolume, cmds, camPos),
      reps,
      warmup,
      cullCount,
    );
    out.push({
      id: "wasm-frustum-cull",
      suite: "wasm",
      count: cullCount,
      reps,
      ...cullWasm,
      scalarMedianMs: cullScalar.medianMs,
      speedupVsScalar: round(
        cullScalar.medianMs / Math.max(cullWasm.medianMs, 1e-6),
        3,
      ),
      parityOk: cullParityOk,
      wasmUsed: cullWasmUsed,
    });

    if (silentFallbackWarn) {
      throw new Error(
        "Silent WASM->JS fallback warning detected during microbenchmark",
      );
    }
    return out;
  } finally {
    console.warn = prevWarn;
    restoreFetch();
  }
}

async function main() {
  register("../wasm-subrange-loader.mjs", import.meta.url);
  const args = parseArgs(process.argv);
  const benchmarks = [];
  if (args.suite === "all" || args.suite === "js") {
    benchmarks.push(...(await runJsBenchmarks(args.quick)));
  }
  if (args.suite === "all" || args.suite === "wasm") {
    benchmarks.push(...(await runWasmBenchmarks(args.quick)));
  }

  for (const b of benchmarks) {
    if (!b.parityOk) {
      throw new Error(`Parity check failed for ${b.id}`);
    }
    if (b.suite === "wasm" && b.wasmUsed !== true) {
      throw new Error(`WASM tripwire failed: ${b.id} did not use WASM`);
    }
  }

  const report = {
    schemaVersion: 1,
    recordedAt: new Date().toISOString(),
    nodeVersion: process.version,
    gitHead: readGitHead(),
    quick: args.quick,
    suite: args.suite,
    benchmarks,
  };

  if (args.jsonPath) {
    const abs = path.resolve(REPO_ROOT, args.jsonPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }

  if (args.comparePath) {
    const baseline = JSON.parse(
      fs.readFileSync(path.resolve(REPO_ROOT, args.comparePath), "utf8"),
    );
    const baseById = new Map(
      (baseline.benchmarks ?? []).map((item) => [item.id, item]),
    );
    for (const item of benchmarks) {
      const b = baseById.get(item.id);
      if (b?.medianMs) {
        item.deltaPctVsCompare = round(
          ((item.medianMs - b.medianMs) / b.medianMs) * 100,
          2,
        );
      }
    }
  }

  for (const b of benchmarks) {
    const extra =
      b.speedupVsScalar !== undefined
        ? ` scalar=${b.scalarMedianMs}ms speedup=${b.speedupVsScalar}x`
        : "";
    console.log(
      `[microbench] ${b.id}: median=${b.medianMs}ms p95=${b.p95Ms}ms ops/s=${b.opsPerSec}${extra}`,
    );
  }
}

await main();
