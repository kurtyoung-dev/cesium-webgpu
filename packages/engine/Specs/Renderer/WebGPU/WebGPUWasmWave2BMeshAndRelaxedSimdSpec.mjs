import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { describe, it, before } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { transformSync } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../../../..");
const canonicalCesiumWasmGlueUrl = pathToFileURL(
  path.join(
    repoRoot,
    "packages/engine/Source/ThirdParty/Workers/cesium_wasm.js",
  ),
).href;
const engineSourcePrefix = pathToFileURL(
  path.join(repoRoot, "packages/engine/Source") + path.sep,
).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier.endsWith("ThirdParty/Workers/cesium_wasm.js") ||
      specifier.endsWith("ThirdParty\\Workers\\cesium_wasm.js")
    ) {
      return { url: canonicalCesiumWasmGlueUrl, shortCircuit: true };
    }
    const effectiveContext =
      context.parentURL?.startsWith("data:") &&
      !specifier.startsWith(".") &&
      !specifier.startsWith("/") &&
      !specifier.startsWith("file:") &&
      !specifier.startsWith("node:")
        ? { ...context, parentURL: import.meta.url }
        : context;
    try {
      return nextResolve(specifier, effectiveContext);
    } catch (err) {
      if (
        err?.code === "ERR_MODULE_NOT_FOUND" &&
        specifier.endsWith(".js") &&
        context.parentURL?.startsWith("file:")
      ) {
        const tsCandidate = new URL(
          `${specifier.slice(0, -3)}.ts`,
          context.parentURL,
        );
        if (existsSync(fileURLToPath(tsCandidate))) {
          return { url: tsCandidate.href, shortCircuit: true };
        }
      }
      throw err;
    }
  },
  load(url, context, nextLoad) {
    if (url.startsWith(engineSourcePrefix) && url.endsWith(".ts")) {
      const tsSource = readFileSync(fileURLToPath(url), "utf8");
      const { code } = transformSync(tsSource, {
        loader: "ts",
        format: "esm",
        target: "es2022",
      });
      return { format: "module", source: code, shortCircuit: true };
    }
    if (url.startsWith(engineSourcePrefix) && url.endsWith(".js")) {
      return nextLoad(url, { ...context, format: "module" });
    }
    return nextLoad(url, context);
  },
});

const cesiumWasmBinPath = path.join(
  repoRoot,
  "packages/engine/Source/ThirdParty/Workers/cesium_wasm_bg.wasm",
);

function readULEB128(bytes, offset) {
  let result = 0;
  let shift = 0;
  let pos = offset;
  while (pos < bytes.length) {
    const byte = bytes[pos++];
    result |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      break;
    }
    shift += 7;
  }
  return { value: result >>> 0, nextOffset: pos };
}

function findWasmCodeSectionRange(wasmBytes) {
  let offset = 8;
  while (offset < wasmBytes.length) {
    const sectionId = wasmBytes[offset++];
    const { value: sectionLen, nextOffset } = readULEB128(wasmBytes, offset);
    if (sectionId === 10) {
      return { start: nextOffset, end: nextOffset + sectionLen };
    }
    offset = nextOffset + sectionLen;
  }
  return null;
}

function buildRegularQuantizedGrid(gridSize, includeZigZag, includeHwm) {
  const vertexCount = gridSize * gridSize;
  const uDecoded = new Uint16Array(vertexCount);
  const vDecoded = new Uint16Array(vertexCount);
  const hDecoded = new Uint16Array(vertexCount);
  const normals = new Uint8Array(vertexCount * 2);

  for (let row = 0; row < gridSize; row++) {
    for (let col = 0; col < gridSize; col++) {
      const idx = row * gridSize + col;
      const u = Math.round((col / (gridSize - 1)) * 32767);
      const v = Math.round((row / (gridSize - 1)) * 32767);
      const wave =
        0.5 +
        0.35 * Math.sin(col * 0.31) * Math.cos(row * 0.27) +
        0.12 * Math.cos((col + row) * 0.19);
      const h = Math.max(0, Math.min(32767, Math.round(wave * 32767)));
      uDecoded[idx] = u;
      vDecoded[idx] = v;
      hDecoded[idx] = h;
      normals[idx * 2] = (110 + ((col * 7 + row * 3) % 40)) & 0xff;
      normals[idx * 2 + 1] = (120 + ((row * 5 + col * 11) % 36)) & 0xff;
    }
  }

  const qverts = new Uint16Array(vertexCount * 3);
  if (includeZigZag) {
    let pu = 0;
    let pv = 0;
    let ph = 0;
    for (let i = 0; i < vertexCount; i++) {
      const du = uDecoded[i] - pu;
      const dv = vDecoded[i] - pv;
      const dh = hDecoded[i] - ph;
      qverts[i] = ((du << 1) ^ (du >> 15)) & 0xffff;
      qverts[vertexCount + i] = ((dv << 1) ^ (dv >> 15)) & 0xffff;
      qverts[vertexCount * 2 + i] = ((dh << 1) ^ (dh >> 15)) & 0xffff;
      pu = uDecoded[i];
      pv = vDecoded[i];
      ph = hDecoded[i];
    }
  } else {
    qverts.set(uDecoded, 0);
    qverts.set(vDecoded, vertexCount);
    qverts.set(hDecoded, vertexCount * 2);
  }

  const triCount = (gridSize - 1) * (gridSize - 1) * 2;
  const is32 = vertexCount > 65536;
  const rawTris = is32
    ? new Uint32Array(triCount * 3)
    : new Uint16Array(triCount * 3);
  let t = 0;
  for (let row = 0; row < gridSize - 1; row++) {
    for (let col = 0; col < gridSize - 1; col++) {
      const i00 = row * gridSize + col;
      const i10 = i00 + 1;
      const i01 = i00 + gridSize;
      const i11 = i01 + 1;
      rawTris[t++] = i00;
      rawTris[t++] = i10;
      rawTris[t++] = i01;
      rawTris[t++] = i10;
      rawTris[t++] = i11;
      rawTris[t++] = i01;
    }
  }

  let indices = rawTris;
  if (includeHwm) {
    // Reorder vertex table on first-appearance order if needed so HWM codes are valid unsigned deltas.
    const remap = new Int32Array(vertexCount).fill(-1);
    const order = new Uint32Array(vertexCount);
    let nextId = 0;
    for (let i = 0; i < rawTris.length; i++) {
      const orig = rawTris[i];
      if (remap[orig] === -1) {
        remap[orig] = nextId;
        order[nextId] = orig;
        nextId++;
      }
    }
    for (let v = 0; v < vertexCount; v++) {
      if (remap[v] === -1) {
        remap[v] = nextId;
        order[nextId] = v;
        nextId++;
      }
    }

    const uOrd = new Uint16Array(vertexCount);
    const vOrd = new Uint16Array(vertexCount);
    const hOrd = new Uint16Array(vertexCount);
    const normOrd = new Uint8Array(vertexCount * 2);
    for (let k = 0; k < vertexCount; k++) {
      const src = order[k];
      uOrd[k] = uDecoded[src];
      vOrd[k] = vDecoded[src];
      hOrd[k] = hDecoded[src];
      normOrd[k * 2] = normals[src * 2];
      normOrd[k * 2 + 1] = normals[src * 2 + 1];
    }
    uDecoded.set(uOrd);
    vDecoded.set(vOrd);
    hDecoded.set(hOrd);
    normals.set(normOrd);

    if (includeZigZag) {
      let pu = 0;
      let pv = 0;
      let ph = 0;
      for (let i = 0; i < vertexCount; i++) {
        const du = uDecoded[i] - pu;
        const dv = vDecoded[i] - pv;
        const dh = hDecoded[i] - ph;
        qverts[i] = ((du << 1) ^ (du >> 15)) & 0xffff;
        qverts[vertexCount + i] = ((dv << 1) ^ (dv >> 15)) & 0xffff;
        qverts[vertexCount * 2 + i] = ((dh << 1) ^ (dh >> 15)) & 0xffff;
        pu = uDecoded[i];
        pv = vDecoded[i];
        ph = hDecoded[i];
      }
    } else {
      qverts.set(uDecoded, 0);
      qverts.set(vDecoded, vertexCount);
      qverts.set(hDecoded, vertexCount * 2);
    }

    indices = is32
      ? new Uint32Array(triCount * 3)
      : new Uint16Array(triCount * 3);
    let highest = 0;
    for (let i = 0; i < rawTris.length; i++) {
      const idx = remap[rawTris[i]];
      const code = highest - idx;
      indices[i] = code;
      if (code === 0) {
        highest++;
      }
    }

    const west = [];
    const south = [];
    const east = [];
    const north = [];
    for (let k = 0; k < vertexCount; k++) {
      if (uDecoded[k] === 0) {
        west.push(k);
      }
      if (vDecoded[k] === 0) {
        south.push(k);
      }
      if (uDecoded[k] === 32767) {
        east.push(k);
      }
      if (vDecoded[k] === 32767) {
        north.push(k);
      }
    }
    const EdgeArr = is32 ? Uint32Array : Uint16Array;
    return {
      vertexCount,
      qverts,
      uDecoded,
      vDecoded,
      hDecoded,
      normals,
      indices,
      westIndices: new EdgeArr(west),
      southIndices: new EdgeArr(south),
      eastIndices: new EdgeArr(east),
      northIndices: new EdgeArr(north),
    };
  }

  const EdgeArr = is32 ? Uint32Array : Uint16Array;
  const west = new EdgeArr(gridSize);
  const south = new EdgeArr(gridSize);
  const east = new EdgeArr(gridSize);
  const north = new EdgeArr(gridSize);
  for (let i = 0; i < gridSize; i++) {
    // Deliberately scramble input edge order to exercise sorting on both paths.
    const rev = gridSize - 1 - i;
    west[i] = rev * gridSize;
    east[i] = i * gridSize + (gridSize - 1);
    south[i] = i;
    north[i] = (gridSize - 1) * gridSize + rev;
  }

  return {
    vertexCount,
    qverts,
    uDecoded,
    vDecoded,
    hDecoded,
    normals,
    indices,
    westIndices: west,
    southIndices: south,
    eastIndices: east,
    northIndices: north,
  };
}

function packBinaryQuantizedMeshTerrainPacket({
  center,
  minimumHeight,
  maximumHeight,
  boundingSphere,
  horizonOcclusionPoint,
  grid,
  waterMaskBytes,
}) {
  const vertexCount = grid.vertexCount;
  const is32 = vertexCount > 65536;
  const bpi = is32 ? 4 : 2;
  const headerBytes = 92;
  const qvertBytes = vertexCount * 3 * 2;
  let posAfterVerts = headerBytes + qvertBytes;
  const padBytes = posAfterVerts % bpi !== 0 ? bpi - (posAfterVerts % bpi) : 0;
  posAfterVerts += padBytes;

  const triCount = grid.indices.length / 3;
  const idxSectionBytes = 4 + grid.indices.length * bpi;
  const edgesSectionBytes =
    4 +
    grid.westIndices.length * bpi +
    4 +
    grid.southIndices.length * bpi +
    4 +
    grid.eastIndices.length * bpi +
    4 +
    grid.northIndices.length * bpi;
  const normExtBytes = 1 + 4 + vertexCount * 2;
  const waterExtBytes = waterMaskBytes ? 1 + 4 + waterMaskBytes.length : 0;

  const totalBytes =
    posAfterVerts +
    idxSectionBytes +
    edgesSectionBytes +
    normExtBytes +
    waterExtBytes;

  const buf = new ArrayBuffer(totalBytes);
  const dv = new DataView(buf);
  let p = 0;
  dv.setFloat64(p, center.x, true);
  dv.setFloat64(p + 8, center.y, true);
  dv.setFloat64(p + 16, center.z, true);
  p += 24;
  dv.setFloat32(p, minimumHeight, true);
  dv.setFloat32(p + 4, maximumHeight, true);
  p += 8;
  dv.setFloat64(p, boundingSphere.center.x, true);
  dv.setFloat64(p + 8, boundingSphere.center.y, true);
  dv.setFloat64(p + 16, boundingSphere.center.z, true);
  dv.setFloat64(p + 24, boundingSphere.radius, true);
  p += 32;
  dv.setFloat64(p, horizonOcclusionPoint.x, true);
  dv.setFloat64(p + 8, horizonOcclusionPoint.y, true);
  dv.setFloat64(p + 16, horizonOcclusionPoint.z, true);
  p += 24;
  dv.setUint32(p, vertexCount, true);
  p += 4;

  new Uint16Array(buf, p, vertexCount * 3).set(grid.qverts);
  p += qvertBytes + padBytes;

  dv.setUint32(p, triCount, true);
  p += 4;
  if (is32) {
    new Uint32Array(buf, p, grid.indices.length).set(grid.indices);
  } else {
    new Uint16Array(buf, p, grid.indices.length).set(grid.indices);
  }
  p += grid.indices.length * bpi;

  for (const edge of [
    grid.westIndices,
    grid.southIndices,
    grid.eastIndices,
    grid.northIndices,
  ]) {
    dv.setUint32(p, edge.length, true);
    p += 4;
    if (is32) {
      new Uint32Array(buf, p, edge.length).set(edge);
    } else {
      new Uint16Array(buf, p, edge.length).set(edge);
    }
    p += edge.length * bpi;
  }

  // Extension 1: OCT_VERTEX_NORMALS
  dv.setUint8(p, 1);
  p += 1;
  dv.setUint32(p, vertexCount * 2, true);
  p += 4;
  new Uint8Array(buf, p, vertexCount * 2).set(grid.normals);
  p += vertexCount * 2;

  if (waterMaskBytes) {
    dv.setUint8(p, 2);
    p += 1;
    dv.setUint32(p, waterMaskBytes.length, true);
    p += 4;
    new Uint8Array(buf, p, waterMaskBytes.length).set(waterMaskBytes);
  }

  return buf;
}

describe("Wave 2B Wasm 3.0 Relaxed-SIMD, arena slot cap, fused worker quantized-mesh tessellation, and O(1) main-thread .terrain header parsing", () => {
  let wasmBytes;
  let realFetch;
  let WasmLoaderMod;
  let WasmFeatureDetection;
  let WasmQuantizedMeshBridge;
  let WasmHeightmapBridge;
  let WasmMatrixBridge;
  let WasmPointCloudBridge;
  let WasmRTEBridge;
  let WasmHydroBridge;
  let TerrainWorkerMod;
  let CesiumTerrainProviderHelpers;
  let QuantizedMeshTerrainData;
  let TerrainQuantization;
  let GeographicTilingScheme;
  let Cartesian2;
  let Cartesian3;
  let BoundingSphere;
  let Ellipsoid;
  let Matrix4;
  let Quaternion;

  before(async () => {
    wasmBytes = new Uint8Array(await readFile(cesiumWasmBinPath));
    realFetch = globalThis.fetch;
    globalThis.fetch = async (input) => {
      const url =
        typeof input === "string" ? input : (input?.href ?? String(input));
      if (url.includes("cesium_wasm_bg.wasm")) {
        return new Response(wasmBytes, {
          headers: { "Content-Type": "application/wasm" },
        });
      }
      return realFetch(input);
    };

    WasmLoaderMod = await import("../../../Source/Scene/WasmLoader.js");
    // These cases exercise the WebAssembly acceleration paths, which are off unless enabled.
    WasmLoaderMod.default.accelerationEnabled = true;
    ({ default: WasmFeatureDetection } =
      await import("../../../Source/Core/WasmFeatureDetection.js"));
    ({ default: WasmQuantizedMeshBridge } =
      await import("../../../Source/Scene/WasmQuantizedMeshBridge.js"));
    ({ default: WasmHeightmapBridge } =
      await import("../../../Source/Scene/WasmHeightmapBridge.js"));
    ({ default: WasmMatrixBridge } =
      await import("../../../Source/Scene/WasmMatrixBridge.js"));
    ({ default: WasmPointCloudBridge } =
      await import("../../../Source/Scene/WasmPointCloudBridge.js"));
    ({ default: WasmRTEBridge } =
      await import("../../../Source/Scene/WasmRTEBridge.js"));
    ({ default: WasmHydroBridge } =
      await import("../../../Source/Scene/WasmHydroBridge.js"));
    const hadSelf = "self" in globalThis;
    const prevSelf = globalThis.self;
    if (!hadSelf) {
      globalThis.self = {};
    }
    try {
      TerrainWorkerMod =
        await import("../../../Source/Workers/createVerticesFromQuantizedTerrainMesh.js");
    } finally {
      if (!hadSelf) {
        delete globalThis.self;
      } else {
        globalThis.self = prevSelf;
      }
    }
    CesiumTerrainProviderHelpers =
      await import("../../../Source/Core/CesiumTerrainProviderHelpers.js");
    ({ default: QuantizedMeshTerrainData } =
      await import("../../../Source/Core/QuantizedMeshTerrainData.js"));
    ({ default: TerrainQuantization } =
      await import("../../../Source/Core/TerrainQuantization.js"));
    ({ default: GeographicTilingScheme } =
      await import("../../../Source/Core/GeographicTilingScheme.js"));
    ({ default: Cartesian2 } =
      await import("../../../../core/Source/Cartesian2.js"));
    ({ default: Cartesian3 } =
      await import("../../../../core/Source/Cartesian3.js"));
    ({ default: BoundingSphere } =
      await import("../../../../core/Source/BoundingSphere.js"));
    ({ default: Ellipsoid } =
      await import("../../../../core/Source/Ellipsoid.js"));
    ({ default: Matrix4 } = await import("../../../../core/Source/Matrix4.js"));
    ({ default: Quaternion } =
      await import("../../../../core/Source/Quaternion.js"));
  });

  it("1. compiles cesium_wasm with Wasm 3.0 Relaxed-SIMD FMA opcodes (0xfd 0x85 0x02) and falls back cleanly when checkRelaxedSIMDSupport() is false", async () => {
    assert.equal(WasmFeatureDetection.checkSIMDSupport(), true);
    assert.equal(WasmFeatureDetection.checkRelaxedSIMDSupport(), true);

    const codeRange = findWasmCodeSectionRange(wasmBytes);
    assert.ok(codeRange !== null, "expected WASM code section (id=10)");

    // Scan code section for Wasm 3.0 f32x4.relaxed_madd (0xfd 0x85 0x02) and f32x4.relaxed_nmadd (0xfd 0x86 0x02).
    let maddCount = 0;
    let nmaddCount = 0;
    for (let i = codeRange.start; i + 2 < codeRange.end; i++) {
      if (wasmBytes[i] === 0xfd && wasmBytes[i + 2] === 0x02) {
        if (wasmBytes[i + 1] === 0x85) {
          maddCount++;
        } else if (wasmBytes[i + 1] === 0x86) {
          nmaddCount++;
        }
      }
    }
    assert.ok(
      maddCount >= 12,
      `expected >= 12 f32x4.relaxed_madd opcodes in cesium_wasm_bg.wasm, found ${maddCount}`,
    );
    assert.ok(
      nmaddCount >= 2,
      `expected >= 2 f32x4.relaxed_nmadd opcodes in cesium_wasm_bg.wasm, found ${nmaddCount}`,
    );

    // Simulate a legacy runtime without Relaxed-SIMD: loadCesiumWasm must return false and bridges must run JS fallback cleanly.
    WasmLoaderMod._setCesiumWasmForTest(null);
    WasmFeatureDetection._setRelaxedSIMDSupportForTest(false);
    try {
      const loaded = await WasmLoaderMod.loadCesiumWasm("fallback-probe");
      assert.equal(loaded, false);
      assert.equal(WasmLoaderMod.isCesiumWasmReady(), false);

      const qm = new WasmQuantizedMeshBridge({ threshold: 1 });
      qm.threshold = 1;
      const out = new Float32Array(4);
      qm.decodeVertices(
        new Uint16Array([0, 2, 2, 2]),
        new Uint16Array([0, 2, 2, 2]),
        new Uint16Array([0, 2, 2, 2]),
        out,
        new Float32Array(4),
        new Float32Array(4),
      );
      assert.equal(qm._lastWasmUsed, false);
      assert.ok(Math.abs(out[3] - 3 / 32767) < 1e-7);

      const hydro = new WasmHydroBridge({ pixelThreshold: 4 });
      const hydroLoaded = await hydro.loadWasm(
        `${canonicalCesiumWasmGlueUrl}?workerOverride=1`,
      );
      assert.equal(
        hydroLoaded,
        false,
        "WasmHydroBridge custom-URL worker path must also honor checkRelaxedSIMDSupport() === false",
      );
      assert.equal(hydro.wasmReady, false);
    } finally {
      WasmFeatureDetection._setRelaxedSIMDSupportForTest(null);
      WasmLoaderMod._setCesiumWasmForTest(null);
    }

    const ok = await WasmLoaderMod.loadCesiumWasm("wave2b-spec");
    assert.equal(ok, true);
    assert.equal(WasmLoaderMod.isCesiumWasmReady(), true);
    assert.equal(WasmLoaderMod.isCesiumWasmSimdActive(), true);
    assert.equal(WasmLoaderMod.isCesiumWasmRelaxedSimdActive(), true);
    assert.equal(
      WasmLoaderMod.getCesiumWasm().version(),
      WasmFeatureDetection.EXPECTED_WASM_VERSION,
    );
    assert.ok(WasmFeatureDetection.EXPECTED_WASM_VERSION >= 5);
    assert.equal(WasmLoaderMod.getCesiumWasm().has_relaxed_simd(), true);

    // Verify Scene/WasmLoader.d.ts method arities stay in 100% lockstep with compiled cesium_wasm exports
    const loaderDts = readFileSync(
      path.join(repoRoot, "packages/engine/Source/Scene/WasmLoader.d.ts"),
      "utf8",
    );
    const glueIfaceMatch = loaderDts.match(
      /export interface CesiumWasmGlueLike \{([\s\S]*?)\n\}/,
    );
    assert.ok(glueIfaceMatch, "expected CesiumWasmGlueLike in WasmLoader.d.ts");
    const liveGlue = WasmLoaderMod.getCesiumWasm();
    let checkedMethodCount = 0;
    for (const m of glueIfaceMatch[1].matchAll(
      /^\s*([a-z0-9_]+)\??\(([\s\S]*?)\)\s*:/gm,
    )) {
      const fnName = m[1];
      const rawArgs = m[2].trim();
      const dtsArity =
        rawArgs === ""
          ? 0
          : rawArgs.split(",").filter((s) => s.trim().length > 0).length;
      assert.equal(
        typeof liveGlue[fnName],
        "function",
        `WasmLoader.d.ts method ${fnName} must exist on live cesium_wasm glue`,
      );
      assert.equal(
        dtsArity,
        liveGlue[fnName].length,
        `WasmLoader.d.ts method ${fnName} arity (${dtsArity}) must match cesium_wasm (${liveGlue[fnName].length})`,
      );
      checkedMethodCount++;
    }
    assert.ok(checkedMethodCount >= 27);
  });

  it("2. caps per-slot arena retention at MAX_SLOT_RETAIN_BYTES (4 MiB) after transient >4 MiB spikes", async () => {
    await WasmLoaderMod.loadCesiumWasm("arena-cap");
    const wasm = WasmLoaderMod.getCesiumWasm();
    const slot = 10; // Reserved headroom slot

    const spikeBytes = 8 * 1024 * 1024; // 8 MiB > 4 MiB cap
    const spikePtr = wasm.alloc_buffer_slot(slot, spikeBytes);
    assert.ok(spikePtr > 0);
    const capDuringSpike = wasm.arena_slot_capacity(slot);
    assert.ok(capDuringSpike >= spikeBytes);

    // Next normal allocation (<= 4 MiB) must release the 8 MiB spike back under 4 MiB.
    const normalBytes = 64 * 1024;
    const normalPtr = wasm.alloc_buffer_slot(slot, normalBytes);
    assert.ok(normalPtr > 0);
    const capAfterShrink = wasm.arena_slot_capacity(slot);
    assert.ok(
      capAfterShrink >= normalBytes && capAfterShrink <= 4 * 1024 * 1024,
      `expected retained capacity in [64 KiB, 4 MiB], got ${capAfterShrink}`,
    );

    wasm.trim_buffer_slot(slot, 16 * 1024);
    assert.ok(wasm.arena_slot_capacity(slot) <= 64 * 1024);
    wasm.free_buffer_slot(slot);
    assert.equal(wasm.arena_slot_capacity(slot), 0);
  });

  it("3. matches JS createVerticesFromQuantizedTerrainMesh across BITS12, NONE + exaggeration + submarine occludee, and >65K Uint32 meshes", async () => {
    await WasmLoaderMod.loadCesiumWasm("qmesh-equivalence");
    const tilingScheme = new GeographicTilingScheme();
    const ellipsoid = Ellipsoid.WGS84;

    // Case A: Level-13 mountain tile (< 4095m extent => BITS12 quantization, normals + WebMercatorT)
    const rectBits12 = tilingScheme.tileXYToRectangle(1310, 3166, 13);
    const centerBits12 = ellipsoid.cartographicToCartesian(
      tilingScheme.rectangleToNativeRectangle
        ? {
            longitude: 0.5 * (rectBits12.west + rectBits12.east),
            latitude: 0.5 * (rectBits12.south + rectBits12.north),
            height: 950.0,
          }
        : { longitude: 0, latitude: 0, height: 0 },
    );
    const grid65 = buildRegularQuantizedGrid(65, false, false);
    const baseParamsBits12 = {
      minimumHeight: 420.0,
      maximumHeight: 1680.0,
      quantizedVertices: grid65.qverts.slice(),
      octEncodedNormals: grid65.normals.slice(),
      includeWebMercatorT: true,
      indices: grid65.indices.slice(),
      westIndices: grid65.westIndices.slice(),
      southIndices: grid65.southIndices.slice(),
      eastIndices: grid65.eastIndices.slice(),
      northIndices: grid65.northIndices.slice(),
      westSkirtHeight: 45.0,
      southSkirtHeight: 45.0,
      eastSkirtHeight: 45.0,
      northSkirtHeight: 45.0,
      rectangle: rectBits12,
      relativeToCenter: centerBits12,
      ellipsoid,
      exaggeration: 1.0,
      exaggerationRelativeHeight: 0.0,
      _wasmThresholdOverride: 16,
    };

    const transferWasmA = [];
    const wasmResA =
      await TerrainWorkerMod.createVerticesFromQuantizedTerrainMesh(
        { ...baseParamsBits12 },
        transferWasmA,
      );
    assert.equal(
      TerrainWorkerMod._workerQuantizedMeshBridge.getDiagnostics().lastWasmUsed,
      true,
    );
    assert.equal(transferWasmA.length, 2);

    const jsResA = TerrainWorkerMod.createVerticesFromQuantizedTerrainMeshJS(
      {
        ...baseParamsBits12,
        quantizedVertices: grid65.qverts.slice(),
        indices: grid65.indices.slice(),
      },
      [],
    );

    assert.equal(wasmResA.encoding.quantization, TerrainQuantization.BITS12);
    assert.equal(wasmResA.encoding.quantization, jsResA.encoding.quantization);
    assert.equal(wasmResA.vertexStride, jsResA.vertexStride);
    assert.equal(wasmResA.occludeePointInScaledSpace, undefined);
    assert.deepEqual(
      Array.from(wasmResA.westIndicesSouthToNorth),
      Array.from(jsResA.westIndicesSouthToNorth),
    );
    assert.deepEqual(
      Array.from(wasmResA.southIndicesEastToWest),
      Array.from(jsResA.southIndicesEastToWest),
    );
    assert.deepEqual(
      Array.from(wasmResA.eastIndicesNorthToSouth),
      Array.from(jsResA.eastIndicesNorthToSouth),
    );
    assert.deepEqual(
      Array.from(wasmResA.northIndicesWestToEast),
      Array.from(jsResA.northIndicesWestToEast),
    );
    assert.deepEqual(
      new Uint16Array(wasmResA.indices),
      new Uint16Array(jsResA.indices),
    );

    const vertsWasmA = new Float32Array(wasmResA.vertices);
    const vertsJsA = new Float32Array(jsResA.vertices);
    assert.equal(vertsWasmA.length, vertsJsA.length);
    const totalVertsA = vertsWasmA.length / wasmResA.vertexStride;
    const posW = new Cartesian3();
    const posJ = new Cartesian3();
    const uvW = new Cartesian2();
    const uvJ = new Cartesian2();
    const nW = new Cartesian2();
    const nJ = new Cartesian2();
    for (let v = 0; v < totalVertsA; v++) {
      wasmResA.encoding.decodePosition(vertsWasmA, v, posW);
      jsResA.encoding.decodePosition(vertsJsA, v, posJ);
      assert.ok(Cartesian3.distance(posW, posJ) <= 2e-3);

      wasmResA.encoding.decodeTextureCoordinates(vertsWasmA, v, uvW);
      jsResA.encoding.decodeTextureCoordinates(vertsJsA, v, uvJ);
      assert.ok(Math.abs(uvW.x - uvJ.x) <= 1.0 / 4095.0 + 1e-6);
      assert.ok(Math.abs(uvW.y - uvJ.y) <= 1.0 / 4095.0 + 1e-6);

      assert.ok(
        Math.abs(
          wasmResA.encoding.decodeHeight(vertsWasmA, v) -
            jsResA.encoding.decodeHeight(vertsJsA, v),
        ) <= 0.5,
      );
      wasmResA.encoding.getOctEncodedNormal(vertsWasmA, v, nW);
      jsResA.encoding.getOctEncodedNormal(vertsJsA, v, nJ);
      assert.equal(nW.x, nJ.x);
      assert.equal(nW.y, nJ.y);
    }

    // Case B: Level-5 submarine trench tile (NONE quantization + exaggeration=2.0 + minimumHeight < 0 occludee)
    const rectNone = tilingScheme.tileXYToRectangle(11, 14, 5);
    const centerNone = ellipsoid.cartographicToCartesian({
      longitude: 0.5 * (rectNone.west + rectNone.east),
      latitude: 0.5 * (rectNone.south + rectNone.north),
      height: -1200.0,
    });
    const grid33 = buildRegularQuantizedGrid(33, false, false);
    const baseParamsNone = {
      minimumHeight: -4200.0,
      maximumHeight: 1850.0,
      quantizedVertices: grid33.qverts.slice(),
      octEncodedNormals: grid33.normals.slice(),
      includeWebMercatorT: true,
      indices: grid33.indices.slice(),
      westIndices: grid33.westIndices.slice(),
      southIndices: grid33.southIndices.slice(),
      eastIndices: grid33.eastIndices.slice(),
      northIndices: grid33.northIndices.slice(),
      westSkirtHeight: 600.0,
      southSkirtHeight: 600.0,
      eastSkirtHeight: 600.0,
      northSkirtHeight: 600.0,
      rectangle: rectNone,
      relativeToCenter: centerNone,
      ellipsoid,
      exaggeration: 2.0,
      exaggerationRelativeHeight: 0.0,
      _wasmThresholdOverride: 16,
    };

    const wasmResB =
      await TerrainWorkerMod.createVerticesFromQuantizedTerrainMesh(
        { ...baseParamsNone },
        [],
      );
    const jsResB = TerrainWorkerMod.createVerticesFromQuantizedTerrainMeshJS(
      {
        ...baseParamsNone,
        quantizedVertices: grid33.qverts.slice(),
        indices: grid33.indices.slice(),
      },
      [],
    );
    assert.equal(wasmResB.encoding.quantization, TerrainQuantization.NONE);
    assert.equal(wasmResB.encoding.hasGeodeticSurfaceNormals, true);
    assert.equal(wasmResB.vertexStride, 11);
    assert.ok(wasmResB.occludeePointInScaledSpace !== undefined);
    assert.ok(
      Cartesian3.distance(
        wasmResB.occludeePointInScaledSpace,
        jsResB.occludeePointInScaledSpace,
      ) <= 1e-12,
    );
    const vertsWasmB = new Float32Array(wasmResB.vertices);
    const vertsJsB = new Float32Array(jsResB.vertices);
    for (let i = 0; i < vertsWasmB.length; i++) {
      assert.ok(
        Math.abs(vertsWasmB[i] - vertsJsB[i]) <= 2e-2,
        `NONE vertex float ${i} differed: ${vertsWasmB[i]} vs ${vertsJsB[i]}`,
      );
    }

    // Case C: > 65,536 total vertices (256x256 interior + 1024 skirt = 66,560 => Uint32Array output indices)
    const grid256 = buildRegularQuantizedGrid(256, false, false);
    const wasmResC =
      await TerrainWorkerMod.createVerticesFromQuantizedTerrainMesh(
        {
          ...baseParamsBits12,
          quantizedVertices: grid256.qverts,
          octEncodedNormals: grid256.normals,
          indices: grid256.indices,
          westIndices: grid256.westIndices,
          southIndices: grid256.southIndices,
          eastIndices: grid256.eastIndices,
          northIndices: grid256.northIndices,
        },
        [],
      );
    const outIdxC = new Uint32Array(wasmResC.indices);
    assert.equal(
      wasmResC.indices.byteLength,
      (grid256.indices.length + (1024 - 4) * 6) * 4,
    );
    assert.ok(outIdxC[outIdxC.length - 1] >= 65536);
  });

  it("4. offloads .terrain zigzag + HWM decoding off the main thread while preserving lazy QuantizedMeshTerrainData synchronous getters and interpolateHeight", async () => {
    await WasmLoaderMod.loadCesiumWasm("raw-terrain-offload");
    const tilingScheme = new GeographicTilingScheme();
    const ellipsoid = Ellipsoid.WGS84;
    const x = 1310;
    const y = 3166;
    const level = 13;
    const rect = tilingScheme.tileXYToRectangle(x, y, level);
    const center = ellipsoid.cartographicToCartesian({
      longitude: 0.5 * (rect.west + rect.east),
      latitude: 0.5 * (rect.south + rect.north),
      height: 800.0,
    });

    const rawGrid = buildRegularQuantizedGrid(65, true, true);
    const waterMask = new Uint8Array([255]);
    const packetBuffer = packBinaryQuantizedMeshTerrainPacket({
      center,
      minimumHeight: 250.0,
      maximumHeight: 1450.0,
      boundingSphere: new BoundingSphere(center, 1800.0),
      horizonOcclusionPoint: new Cartesian3(0.4, -0.7, 0.6),
      grid: rawGrid,
      waterMaskBytes: waterMask,
    });

    const mockProvider = {
      _requestVertexNormals: true,
      _requestWaterMask: true,
      _requestMetadata: false,
      _tilingScheme: tilingScheme,
      _tileCredits: [],
      getLevelMaximumGeometricError: () => 8.0,
      availability: { computeChildMaskForTile: () => 15 },
    };
    const mockLayer = { littleEndianExtensionSize: true };

    const terrainData =
      CesiumTerrainProviderHelpers.createQuantizedMeshTerrainData(
        mockProvider,
        packetBuffer.slice(0),
        level,
        x,
        y,
        mockLayer,
      );
    assert.ok(terrainData instanceof QuantizedMeshTerrainData);
    assert.equal(
      terrainData._needsRawDecode,
      true,
      "main-thread createQuantizedMeshTerrainData must defer zigzag + HWM decoding",
    );
    assert.equal(terrainData.waterMask[0], 255);

    // Execute fused worker WASM path directly from the deferred raw storage buffers!
    const wasmFromRaw =
      await TerrainWorkerMod.createVerticesFromQuantizedTerrainMesh(
        {
          minimumHeight: terrainData._minimumHeight,
          maximumHeight: terrainData._maximumHeight,
          quantizedVertices: terrainData._qVerticesStorage,
          octEncodedNormals: terrainData._encodedNormals,
          includeWebMercatorT: true,
          indices: terrainData._indicesStorage,
          westIndices: terrainData._westIndicesStorage,
          southIndices: terrainData._southIndicesStorage,
          eastIndices: terrainData._eastIndicesStorage,
          northIndices: terrainData._northIndicesStorage,
          rawQuantizedVertices: true,
          rawHwmIndices: true,
          westSkirtHeight: terrainData._westSkirtHeight,
          southSkirtHeight: terrainData._southSkirtHeight,
          eastSkirtHeight: terrainData._eastSkirtHeight,
          northSkirtHeight: terrainData._northSkirtHeight,
          rectangle: rect,
          relativeToCenter: center,
          ellipsoid,
          exaggeration: 1.0,
          exaggerationRelativeHeight: 0.0,
          _wasmThresholdOverride: 16,
        },
        [],
      );
    assert.equal(
      TerrainWorkerMod._workerQuantizedMeshBridge.getDiagnostics().lastWasmUsed,
      true,
    );

    // Now test lazy synchronous main-thread decoding on a second packet instance before createMesh()
    const terrainDataLazy =
      CesiumTerrainProviderHelpers.createQuantizedMeshTerrainData(
        mockProvider,
        packetBuffer.slice(0),
        level,
        x,
        y,
        mockLayer,
      );
    assert.equal(terrainDataLazy._needsRawDecode, true);
    const midLon = 0.5 * (rect.west + rect.east);
    const midLat = 0.5 * (rect.south + rect.north);
    const sampledH = terrainDataLazy.interpolateHeight(rect, midLon, midLat);
    assert.equal(terrainDataLazy._needsRawDecode, false);
    assert.ok(
      Number.isFinite(sampledH) && sampledH >= 250.0 && sampledH <= 1450.0,
    );

    // Reference JS worker run on the lazily materialized terrainDataLazy must match wasmFromRaw!
    const jsFromMaterialized =
      TerrainWorkerMod.createVerticesFromQuantizedTerrainMeshJS(
        {
          minimumHeight: terrainDataLazy._minimumHeight,
          maximumHeight: terrainDataLazy._maximumHeight,
          quantizedVertices: terrainDataLazy._quantizedVertices.slice(),
          octEncodedNormals: terrainDataLazy._encodedNormals,
          includeWebMercatorT: true,
          indices: terrainDataLazy._indices.slice(),
          westIndices: terrainDataLazy._westIndices,
          southIndices: terrainDataLazy._southIndices,
          eastIndices: terrainDataLazy._eastIndices,
          northIndices: terrainDataLazy._northIndices,
          westSkirtHeight: terrainDataLazy._westSkirtHeight,
          southSkirtHeight: terrainDataLazy._southSkirtHeight,
          eastSkirtHeight: terrainDataLazy._eastSkirtHeight,
          northSkirtHeight: terrainDataLazy._northSkirtHeight,
          rectangle: rect,
          relativeToCenter: center,
          ellipsoid,
          exaggeration: 1.0,
          exaggerationRelativeHeight: 0.0,
        },
        [],
      );
    assert.deepEqual(
      new Uint16Array(wasmFromRaw.indices),
      new Uint16Array(jsFromMaterialized.indices),
    );
    const vRaw = new Float32Array(wasmFromRaw.vertices);
    const vRef = new Float32Array(jsFromMaterialized.vertices);
    assert.equal(vRaw.length, vRef.length);
    const pA = new Cartesian3();
    const pB = new Cartesian3();
    const vCount = vRaw.length / wasmFromRaw.vertexStride;
    for (let i = 0; i < vCount; i++) {
      wasmFromRaw.encoding.decodePosition(vRaw, i, pA);
      jsFromMaterialized.encoding.decodePosition(vRef, i, pB);
      assert.ok(Cartesian3.distance(pA, pB) <= 2e-3);
    }
  });

  it("5. vectorizes batch_mat4_multiply, batch_mat4_premultiply, batch_transform_per_entity, batch_aabb_frustum_test, f64x2 RTE encode, and RTE-safe heightmap_to_rtc", async () => {
    await WasmLoaderMod.loadCesiumWasm("simd-kernels");
    const wasm = WasmLoaderMod.getCesiumWasm();

    // 5a: WasmMatrixBridge batchMultiplyMatrices & batchPreMultiplyMatrices (direct batch_mat4_premultiply without JS transpose)
    const matBridge = new WasmMatrixBridge();
    matBridge.threshold = 8;
    const count = 131; // odd non-multiple of 4
    const matsA = new Float32Array(count * 16);
    const sharedMat = new Float32Array(16);
    Matrix4.toArray(
      Matrix4.fromTranslationQuaternionRotationScale(
        new Cartesian3(12.5, -7.25, 33.0),
        Quaternion.fromAxisAngle(new Cartesian3(0, 1, 0), 0.42),
        new Cartesian3(1.25, 0.8, 1.5),
      ),
      sharedMat,
    );
    for (let i = 0; i < count; i++) {
      Matrix4.toArray(
        Matrix4.fromTranslationQuaternionRotationScale(
          new Cartesian3(i * 0.5, -i * 0.3, 2.0 + i * 0.1),
          Quaternion.fromAxisAngle(new Cartesian3(0, 0, 1), i * 0.05),
          new Cartesian3(1.0, 1.0, 1.0),
        ),
        matsA.subarray(i * 16, (i + 1) * 16),
      );
    }

    const outPostWasm = new Float32Array(count * 16);
    const outPostJs = new Float32Array(count * 16);
    matBridge.batchMultiplyMatrices(matsA, sharedMat, count, outPostWasm);
    assert.equal(matBridge._lastWasmUsed, true);
    matBridge._multiplyJS(matsA, sharedMat, count, outPostJs);
    for (let i = 0; i < outPostWasm.length; i++) {
      assert.ok(Math.abs(outPostWasm[i] - outPostJs[i]) <= 1e-4);
    }

    const outPreWasm = new Float32Array(count * 16);
    matBridge.batchPreMultiplyMatrices(sharedMat, matsA, count, outPreWasm);
    assert.equal(matBridge._lastWasmUsed, true);
    assert.equal(
      matBridge._scratchTranspose,
      null,
      "direct batch_mat4_premultiply must avoid allocating _scratchTranspose",
    );
    matBridge.threshold = 1_000_000;
    const outPreJs = new Float32Array(count * 16);
    matBridge.batchPreMultiplyMatrices(sharedMat, matsA, count, outPreJs);
    for (let i = 0; i < outPreWasm.length; i++) {
      assert.ok(Math.abs(outPreWasm[i] - outPreJs[i]) <= 1e-4);
    }

    // 5b: batch_transform_per_entity (SIMD FMA)
    const ptrEnt = wasm.alloc_buffer_slot(6, count * (16 + 6) * 4 + 128);
    const memBuf = WasmLoaderMod.getCesiumWasmMemory().buffer;
    const mOff = ptrEnt;
    const pxOff = mOff + count * 64;
    const pyOff = pxOff + ((count * 4 + 15) & ~15);
    const pzOff = pyOff + ((count * 4 + 15) & ~15);
    const oxOff = pzOff + ((count * 4 + 15) & ~15);
    const oyOff = oxOff + ((count * 4 + 15) & ~15);
    const ozOff = oyOff + ((count * 4 + 15) & ~15);
    new Float32Array(memBuf, mOff, count * 16).set(matsA);
    const pxView = new Float32Array(memBuf, pxOff, count);
    const pyView = new Float32Array(memBuf, pyOff, count);
    const pzView = new Float32Array(memBuf, pzOff, count);
    for (let i = 0; i < count; i++) {
      pxView[i] = 1.5 * i - 3.0;
      pyView[i] = -0.75 * i + 2.0;
      pzView[i] = 0.25 * i + 10.0;
    }
    wasm.batch_transform_per_entity(
      mOff,
      pxOff,
      pyOff,
      pzOff,
      count,
      oxOff,
      oyOff,
      ozOff,
    );
    const oxEnt = new Float32Array(
      WasmLoaderMod.getCesiumWasmMemory().buffer,
      oxOff,
      count,
    );
    const oyEnt = new Float32Array(
      WasmLoaderMod.getCesiumWasmMemory().buffer,
      oyOff,
      count,
    );
    const ozEnt = new Float32Array(
      WasmLoaderMod.getCesiumWasmMemory().buffer,
      ozOff,
      count,
    );
    for (let i = 0; i < count; i++) {
      const m = matsA.subarray(i * 16, (i + 1) * 16);
      const ex = m[0] * pxView[i] + m[4] * pyView[i] + m[8] * pzView[i] + m[12];
      const ey = m[1] * pxView[i] + m[5] * pyView[i] + m[9] * pzView[i] + m[13];
      const ez =
        m[2] * pxView[i] + m[6] * pyView[i] + m[10] * pzView[i] + m[14];
      assert.ok(Math.abs(oxEnt[i] - ex) <= 1e-4);
      assert.ok(Math.abs(oyEnt[i] - ey) <= 1e-4);
      assert.ok(Math.abs(ozEnt[i] - ez) <= 1e-4);
    }

    // 5c: WasmPointCloudBridge AABB frustum test (SIMD FMA)
    const pcBridge = new WasmPointCloudBridge();
    pcBridge.threshold = 8;
    const aabbCx = new Float32Array(count);
    const aabbCy = new Float32Array(count);
    const aabbCz = new Float32Array(count);
    const aabbHx = new Float32Array(count).fill(2.0);
    const aabbHy = new Float32Array(count).fill(3.0);
    const aabbHz = new Float32Array(count).fill(1.5);
    for (let i = 0; i < count; i++) {
      aabbCx[i] = i % 2 === 0 ? 15.0 + i : -25.0 - i;
      aabbCy[i] = (i % 7) - 3.0;
      aabbCz[i] = (i % 5) - 2.0;
    }
    const planes = new Float32Array([
      1,
      0,
      0,
      0, // x >= 0
      0,
      1,
      0,
      100,
      0,
      -1,
      0,
      100,
      0,
      0,
      1,
      100,
      0,
      0,
      -1,
      100,
      -1,
      0,
      0,
      1000,
    ]);
    const visWasm = new Uint8Array(count);
    const visJs = new Uint8Array(count);
    if (typeof pcBridge.testAABBFrustum === "function") {
      const cW = pcBridge.testAABBFrustum(
        aabbCx,
        aabbCy,
        aabbCz,
        aabbHx,
        aabbHy,
        aabbHz,
        planes,
        count,
        visWasm,
      );
      pcBridge.threshold = 1_000_000;
      const cJ = pcBridge.testAABBFrustum(
        aabbCx,
        aabbCy,
        aabbCz,
        aabbHx,
        aabbHy,
        aabbHz,
        planes,
        count,
        visJs,
      );
      assert.equal(cW, cJ);
      assert.deepEqual(visWasm, visJs);
    }

    // 5d: f64x2 SIMD batch_rte_encode (interleaved)
    const rteBridge = new WasmRTEBridge();
    rteBridge.threshold = 8;
    const posInterleaved = new Float64Array(count * 3);
    for (let i = 0; i < posInterleaved.length; i++) {
      posInterleaved[i] = 6378137.123456789 * (i % 2 === 0 ? 1 : -1) + i * 0.37;
    }
    const outHigh = new Float32Array(count * 3);
    const outLow = new Float32Array(count * 3);
    rteBridge.batchEncode(posInterleaved, count, outHigh, outLow);
    assert.equal(rteBridge._lastWasmUsed, true);
    for (let i = 0; i < posInterleaved.length; i++) {
      assert.ok(Math.abs(outHigh[i] + outLow[i] - posInterleaved[i]) <= 1e-7);
    }

    // 5e: RTE-safe WasmHeightmapBridge.computePositionsRTC preserves sub-millimeter precision at WGS84 equator
    const hmBridge = new WasmHeightmapBridge();
    hmBridge.threshold = 8;
    const hmW = 17;
    const hmH = 17;
    const hmHeights = new Float32Array(hmW * hmH);
    for (let i = 0; i < hmHeights.length; i++) {
      hmHeights[i] = 123.45 + (i % 17) * 0.125;
    }
    const hmRect = {
      west: -0.0001,
      south: -0.0001,
      east: 0.0001,
      north: 0.0001,
    };
    const hmCenter = Ellipsoid.WGS84.cartographicToCartesian({
      longitude: 0.0,
      latitude: 0.0,
      height: 120.0,
    });
    const rtcXW = new Float32Array(hmW * hmH);
    const rtcYW = new Float32Array(hmW * hmH);
    const rtcZW = new Float32Array(hmW * hmH);
    const rtcXJ = new Float32Array(hmW * hmH);
    const rtcYJ = new Float32Array(hmW * hmH);
    const rtcZJ = new Float32Array(hmW * hmH);
    const statsW = hmBridge.computePositionsRTC(
      hmHeights,
      hmW,
      hmH,
      hmRect,
      Ellipsoid.WGS84,
      hmCenter,
      rtcXW,
      rtcYW,
      rtcZW,
    );
    assert.equal(hmBridge._lastWasmUsed, true);
    const statsJ = hmBridge._computePositionsRTCJS(
      hmHeights,
      hmW,
      hmH,
      hmRect,
      Ellipsoid.WGS84,
      hmCenter,
      rtcXJ,
      rtcYJ,
      rtcZJ,
    );
    assert.equal(statsW.minimumHeight, statsJ.minimumHeight);
    assert.equal(statsW.maximumHeight, statsJ.maximumHeight);
    for (let i = 0; i < rtcXW.length; i++) {
      assert.ok(Math.abs(rtcXW[i] - rtcXJ[i]) <= 1e-5);
      assert.ok(Math.abs(rtcYW[i] - rtcYJ[i]) <= 1e-5);
      assert.ok(Math.abs(rtcZW[i] - rtcZJ[i]) <= 1e-5);
    }

    matBridge.destroy();
    pcBridge.destroy();
    rteBridge.destroy();
    hmBridge.destroy();
  });

  it("6. benchmarks 16,641-vertex quantized-mesh packet parse + tessellation (JS baseline vs Wave 2B O(1) main-thread + fused Wasm 3.0) and kills live esbuild inertness mutants", async () => {
    await WasmLoaderMod.loadCesiumWasm("bench-and-mutants");
    const tilingScheme = new GeographicTilingScheme();
    const ellipsoid = Ellipsoid.WGS84;
    const rect = tilingScheme.tileXYToRectangle(1310, 3166, 13);
    const center = ellipsoid.cartographicToCartesian({
      longitude: 0.5 * (rect.west + rect.east),
      latitude: 0.5 * (rect.south + rect.north),
      height: 850.0,
    });
    const grid129 = buildRegularQuantizedGrid(129, true, true);
    const packet129 = packBinaryQuantizedMeshTerrainPacket({
      center,
      minimumHeight: 200.0,
      maximumHeight: 1600.0,
      boundingSphere: new BoundingSphere(center, 1900.0),
      horizonOcclusionPoint: new Cartesian3(0.4, -0.7, 0.6),
      grid: grid129,
    });
    const mockProvider = {
      _requestVertexNormals: true,
      _requestWaterMask: false,
      _requestMetadata: false,
      _tilingScheme: tilingScheme,
      _tileCredits: [],
      getLevelMaximumGeometricError: () => 8.0,
      availability: { computeChildMaskForTile: () => 15 },
    };
    const mockLayer = { littleEndianExtensionSize: true };

    const medianMs = (samples) => {
      const sorted = samples.slice().sort((a, b) => a - b);
      return sorted[Math.floor(sorted.length / 2)];
    };

    // Warmup both paths
    for (let w = 0; w < 3; w++) {
      const td = CesiumTerrainProviderHelpers.createQuantizedMeshTerrainData(
        mockProvider,
        packet129.slice(0),
        13,
        1310,
        3166,
        mockLayer,
      );
      await TerrainWorkerMod.createVerticesFromQuantizedTerrainMesh(
        {
          minimumHeight: td._minimumHeight,
          maximumHeight: td._maximumHeight,
          quantizedVertices: td._qVerticesStorage,
          octEncodedNormals: td._encodedNormals,
          includeWebMercatorT: true,
          indices: td._indicesStorage,
          westIndices: td._westIndicesStorage,
          southIndices: td._southIndicesStorage,
          eastIndices: td._eastIndicesStorage,
          northIndices: td._northIndicesStorage,
          rawQuantizedVertices: true,
          rawHwmIndices: true,
          westSkirtHeight: td._westSkirtHeight,
          southSkirtHeight: td._southSkirtHeight,
          eastSkirtHeight: td._eastSkirtHeight,
          northSkirtHeight: td._northSkirtHeight,
          rectangle: rect,
          relativeToCenter: center,
          ellipsoid,
          exaggeration: 1.0,
          exaggerationRelativeHeight: 0.0,
        },
        [],
      );
      td._ensureRawDecoded();
      TerrainWorkerMod.createVerticesFromQuantizedTerrainMeshJS(
        {
          minimumHeight: td._minimumHeight,
          maximumHeight: td._maximumHeight,
          quantizedVertices: td._quantizedVertices,
          octEncodedNormals: td._encodedNormals,
          includeWebMercatorT: true,
          indices: td._indices,
          westIndices: td._westIndices,
          southIndices: td._southIndices,
          eastIndices: td._eastIndices,
          northIndices: td._northIndices,
          westSkirtHeight: td._westSkirtHeight,
          southSkirtHeight: td._southSkirtHeight,
          eastSkirtHeight: td._eastSkirtHeight,
          northSkirtHeight: td._northSkirtHeight,
          rectangle: rect,
          relativeToCenter: center,
          ellipsoid,
          exaggeration: 1.0,
          exaggerationRelativeHeight: 0.0,
        },
        [],
      );
    }

    const jsMainSamples = [];
    const jsWorkerSamples = [];
    const wasmMainSamples = [];
    const wasmWorkerSamples = [];
    const iters = 9;

    for (let k = 0; k < iters; k++) {
      const bufJs = packet129.slice(0);
      const t0 = performance.now();
      const tdJs = CesiumTerrainProviderHelpers.createQuantizedMeshTerrainData(
        mockProvider,
        bufJs,
        13,
        1310,
        3166,
        mockLayer,
      );
      tdJs._ensureRawDecoded();
      const t1 = performance.now();
      TerrainWorkerMod.createVerticesFromQuantizedTerrainMeshJS(
        {
          minimumHeight: tdJs._minimumHeight,
          maximumHeight: tdJs._maximumHeight,
          quantizedVertices: tdJs._quantizedVertices,
          octEncodedNormals: tdJs._encodedNormals,
          includeWebMercatorT: true,
          indices: tdJs._indices,
          westIndices: tdJs._westIndices,
          southIndices: tdJs._southIndices,
          eastIndices: tdJs._eastIndices,
          northIndices: tdJs._northIndices,
          westSkirtHeight: tdJs._westSkirtHeight,
          southSkirtHeight: tdJs._southSkirtHeight,
          eastSkirtHeight: tdJs._eastSkirtHeight,
          northSkirtHeight: tdJs._northSkirtHeight,
          rectangle: rect,
          relativeToCenter: center,
          ellipsoid,
          exaggeration: 1.0,
          exaggerationRelativeHeight: 0.0,
        },
        [],
      );
      const t2 = performance.now();
      jsMainSamples.push(t1 - t0);
      jsWorkerSamples.push(t2 - t1);

      const bufWasm = packet129.slice(0);
      const w0 = performance.now();
      const tdWasm =
        CesiumTerrainProviderHelpers.createQuantizedMeshTerrainData(
          mockProvider,
          bufWasm,
          13,
          1310,
          3166,
          mockLayer,
        );
      const w1 = performance.now();
      await TerrainWorkerMod.createVerticesFromQuantizedTerrainMesh(
        {
          minimumHeight: tdWasm._minimumHeight,
          maximumHeight: tdWasm._maximumHeight,
          quantizedVertices: tdWasm._qVerticesStorage,
          octEncodedNormals: tdWasm._encodedNormals,
          includeWebMercatorT: true,
          indices: tdWasm._indicesStorage,
          westIndices: tdWasm._westIndicesStorage,
          southIndices: tdWasm._southIndicesStorage,
          eastIndices: tdWasm._eastIndicesStorage,
          northIndices: tdWasm._northIndicesStorage,
          rawQuantizedVertices: true,
          rawHwmIndices: true,
          westSkirtHeight: tdWasm._westSkirtHeight,
          southSkirtHeight: tdWasm._southSkirtHeight,
          eastSkirtHeight: tdWasm._eastSkirtHeight,
          northSkirtHeight: tdWasm._northSkirtHeight,
          rectangle: rect,
          relativeToCenter: center,
          ellipsoid,
          exaggeration: 1.0,
          exaggerationRelativeHeight: 0.0,
        },
        [],
      );
      const w2 = performance.now();
      wasmMainSamples.push(w1 - w0);
      wasmWorkerSamples.push(w2 - w1);
    }

    const jsMainMed = medianMs(jsMainSamples);
    const jsWorkerMed = medianMs(jsWorkerSamples);
    const wasmMainMed = medianMs(wasmMainSamples);
    const wasmWorkerMed = medianMs(wasmWorkerSamples);
    const totalSpeedup =
      (jsMainMed + jsWorkerMed) / Math.max(1e-6, wasmMainMed + wasmWorkerMed);

    console.log(
      `[Wave2B Bench 129x129 (16,641 verts, 32,768 tris)] ` +
        `JS main=${jsMainMed.toFixed(3)}ms + worker=${jsWorkerMed.toFixed(3)}ms (total ${(jsMainMed + jsWorkerMed).toFixed(3)}ms) -> ` +
        `Wave2B main=${wasmMainMed.toFixed(3)}ms + fused-WASM-worker=${wasmWorkerMed.toFixed(3)}ms (total ${(wasmMainMed + wasmWorkerMed).toFixed(3)}ms, ${totalSpeedup.toFixed(2)}x speedup)`,
    );
    assert.ok(wasmMainMed < jsMainMed);
    assert.ok(wasmWorkerMed < jsWorkerMed);

    // Inertness Mutant 1: make the worker WASM dispatch unreachable (`if (false && ...)`).
    const workerSrcPath = path.join(
      repoRoot,
      "packages/engine/Source/Workers/createVerticesFromQuantizedTerrainMesh.js",
    );
    const workerSrc = readFileSync(workerSrcPath, "utf8");
    const targetBranch = "WasmLoader.accelerationEnabled &&";
    assert.ok(
      workerSrc.includes(targetBranch),
      "expected target WASM dispatch guard in createVerticesFromQuantizedTerrainMesh.js",
    );
    const mutatedWorkerSrc = workerSrc
      .replace(targetBranch, "false && WasmLoader.accelerationEnabled &&")
      .replace(
        /from\s+"(\.\.?\/[^"]+)"/g,
        (match, rel) =>
          match &&
          `from "${pathToFileURL(path.resolve(path.dirname(workerSrcPath), rel)).href}"`,
      );
    const prevOnMessage = globalThis.self?.onmessage;
    const prevSelf = globalThis.self;
    globalThis.self = globalThis.self ?? {};
    let mutantMod;
    try {
      const dataUrl = `data:text/javascript;base64,${Buffer.from(mutatedWorkerSrc, "utf8").toString("base64")}`;
      mutantMod = await import(dataUrl);
    } finally {
      if (prevSelf === undefined) {
        delete globalThis.self;
      } else {
        globalThis.self.onmessage = prevOnMessage;
      }
    }

    await assert.rejects(async () => {
      const tdMut = CesiumTerrainProviderHelpers.createQuantizedMeshTerrainData(
        mockProvider,
        packet129.slice(0),
        13,
        1310,
        3166,
        mockLayer,
      );
      await mutantMod.createVerticesFromQuantizedTerrainMesh(
        {
          minimumHeight: tdMut._minimumHeight,
          maximumHeight: tdMut._maximumHeight,
          quantizedVertices: tdMut._qVerticesStorage,
          octEncodedNormals: tdMut._encodedNormals,
          includeWebMercatorT: true,
          indices: tdMut._indicesStorage,
          westIndices: tdMut._westIndicesStorage,
          southIndices: tdMut._southIndicesStorage,
          eastIndices: tdMut._eastIndicesStorage,
          northIndices: tdMut._northIndicesStorage,
          rawQuantizedVertices: true,
          rawHwmIndices: true,
          westSkirtHeight: tdMut._westSkirtHeight,
          southSkirtHeight: tdMut._southSkirtHeight,
          eastSkirtHeight: tdMut._eastSkirtHeight,
          northSkirtHeight: tdMut._northSkirtHeight,
          rectangle: rect,
          relativeToCenter: center,
          ellipsoid,
          exaggeration: 1.0,
          exaggerationRelativeHeight: 0.0,
          _wasmThresholdOverride: 16,
        },
        [],
      );
      assert.equal(
        mutantMod._workerQuantizedMeshBridge.getDiagnostics().lastWasmUsed,
        true,
        "inertness mutant must turn lastWasmUsed red",
      );
    }, assert.AssertionError);

    // Inertness Mutant 2: make main-thread raw .terrain deferral unreachable (`_rawQuantizedMesh: false`).
    const helpersSrcPath = path.join(
      repoRoot,
      "packages/engine/Source/Core/CesiumTerrainProviderHelpers.js",
    );
    const helpersSrc = readFileSync(helpersSrcPath, "utf8");
    const rawDeferral =
      "const rawQuantizedMesh = WasmFeatureDetection.isAccelerationEnabled();";
    assert.ok(helpersSrc.includes(rawDeferral));
    const mutatedHelpersSrc = helpersSrc
      .replace(rawDeferral, "const rawQuantizedMesh = false;")
      .replace(
        /from\s+"(\.\.?\/[^"]+)"/g,
        (match, rel) =>
          match &&
          `from "${pathToFileURL(path.resolve(path.dirname(helpersSrcPath), rel)).href}"`,
      );
    const mutantHelpersMod = await import(
      `data:text/javascript;base64,${Buffer.from(mutatedHelpersSrc, "utf8").toString("base64")}`
    );
    assert.throws(() => {
      const tdEager = mutantHelpersMod.createQuantizedMeshTerrainData(
        mockProvider,
        packet129.slice(0),
        13,
        1310,
        3166,
        mockLayer,
      );
      assert.equal(
        tdEager._needsRawDecode,
        true,
        "main-thread offload mutant must fail _needsRawDecode check",
      );
    }, assert.AssertionError);
  });
});
