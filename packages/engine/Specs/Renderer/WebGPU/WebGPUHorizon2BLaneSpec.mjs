// WebGPUHorizon2BLaneSpec.mjs — Verifies Horizon 2 / Lane 2B WASM SIMD kernels,
// 3D Tiles edge-mask LUT, and Naga v27 WGSL compute shaders + dispatchers.
// @status ACTIVE

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  createFakeGpuDevice,
  engineSourceDir,
  ensureWave11HooksRegistered,
  importBundledTs,
  importEngine,
  loadNagaAndPreprocess,
} from "./wave11SpecHarness.mjs";

ensureWave11HooksRegistered();
const { naga } = await loadNagaAndPreprocess();

const { default: ComponentDatatype } = await importEngine(
  "Core/ComponentDatatype.js",
);
const { default: Geometry } = await importEngine("Core/Geometry.js");
const { default: GeometryAttribute } = await importEngine(
  "Core/GeometryAttribute.js",
);
const { default: GeometryPipeline } = await importEngine(
  "Core/GeometryPipeline.js",
);
const { default: Matrix4 } = await importEngine("Core/Matrix4.js");
const { default: PrimitiveType } = await importEngine("Core/PrimitiveType.js");
const { default: TideConstituentGrid } = await importEngine(
  "Core/TideConstituentGrid.js",
);
const { zxyToTileId, zxyToTileIdBatch } = await importEngine(
  "Core/PMTilesHydroCodec.ts",
);
const { default: ModelSkin } = await importEngine("Scene/Model/ModelSkin.js");
await importEngine("Scene/WasmGeometryPipelineBridge.js");
await importEngine("Scene/WasmHydroBridge.ts");
const { default: WasmMatrixBridge } = await importEngine(
  "Scene/WasmMatrixBridge.js",
);
const { _setCesiumWasmForTest, default: WasmLoader } = await importEngine(
  "Scene/WasmLoader.js",
);
// These cases exercise the WebAssembly acceleration paths, which are off unless enabled.
WasmLoader.accelerationEnabled = true;
const { packNormalsToSnorm1010102, packTangentsToSnorm1010102 } =
  await importEngine("Renderer/WebGPU/WebGPUModelVertexPacking.ts");
const { WebGPUCompressedVertexDecodeCompute } = await importBundledTs(
  "Renderer/WebGPU/WebGPUCompressedVertexDecodeCompute.ts",
);
const { WebGPUCloudWeatherBoundsCompute } = await importBundledTs(
  "Renderer/WebGPU/WebGPUCloudWeatherBoundsCompute.ts",
);

const wasmBinaryPath = path.join(
  engineSourceDir,
  "ThirdParty/Workers/cesium_wasm_bg.wasm",
);
const wasmGlue = await importBundledTs("ThirdParty/Workers/cesium_wasm.js");
const wasmExports = wasmGlue.initSync({ module: readFileSync(wasmBinaryPath) });

function buildSyntheticTcg1Buffer() {
  // Magic "TCG1", version 1, unitsPerMetre 1000, nx 8, ny 8, west -10, north 20, step 5, count 2 ("M2  ", "S2  ")
  const nx = 8;
  const ny = 8;
  const count = 2;
  const headerBytes = 32;
  const idBytes = count * 4;
  const payloadOffset = headerBytes + idBytes;
  const samplesPerConstituent = nx * ny * 2;
  const totalBytes = payloadOffset + samplesPerConstituent * count * 2;
  const buf = new ArrayBuffer(totalBytes);
  const view = new DataView(buf);
  view.setUint32(0, 0x31474354, true); // "TCG1"
  view.setUint16(4, 1, true);
  view.setUint16(6, 1000, true);
  view.setUint32(8, nx, true);
  view.setUint32(12, ny, true);
  view.setInt32(16, -10_000_000, true);
  view.setInt32(20, 20_000_000, true);
  view.setUint32(24, 5_000_000, true);
  view.setUint16(28, count, true);
  const enc = new TextEncoder();
  new Uint8Array(buf, 32, 4).set(enc.encode("M2\0\0"));
  new Uint8Array(buf, 36, 4).set(enc.encode("S2\0\0"));
  const vals = new Int16Array(buf, payloadOffset);
  for (let c = 0; c < count; c++) {
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const idx = c * samplesPerConstituent + (y * nx + x) * 2;
        if (x === 0 && y === 0) {
          vals[idx] = TideConstituentGrid.NO_DATA;
          vals[idx + 1] = 0;
        } else {
          vals[idx] = Math.round((400 + x * 35 - y * 15) * (c === 0 ? 1 : 0.4));
          vals[idx + 1] = Math.round(
            (150 - x * 12 + y * 25) * (c === 0 ? 1 : -0.3),
          );
        }
      }
    }
  }
  return buf;
}

describe("Horizon 2B — New WASM SIMD & WGSL Compute Paths", () => {
  before(() => {
    _setCesiumWasmForTest(wasmGlue, wasmExports, true);
  });

  after(() => {
    _setCesiumWasmForTest(null);
  });

  it("GeometryPipeline.computeNormal matches JS fallback across curved grid, opposite-winding, and degenerate vertices", async () => {
    const gridN = 40; // 1600 >= 1024 vertices
    const vCount = gridN * gridN;
    const positions = new Float64Array(vCount * 3);
    for (let y = 0; y < gridN; y++) {
      for (let x = 0; x < gridN; x++) {
        const i = (y * gridN + x) * 3;
        positions[i] = x * 1.5;
        positions[i + 1] = y * 1.5;
        positions[i + 2] = Math.sin(x * 0.2) * Math.cos(y * 0.2) * 3.0;
      }
    }
    const indices = [];
    for (let y = 0; y < gridN - 1; y++) {
      for (let x = 0; x < gridN - 1; x++) {
        if (x === 0 && y === 0) {
          // Leave (0,0) degenerate/unused and skip first cell so index 1.. has opposite winding test below
          const a = 1;
          const b = 2;
          const c = gridN + 1;
          indices.push(a, b, c, a, c, b);
          continue;
        }
        const a = y * gridN + x;
        const b = a + 1;
        const c = a + gridN;
        const d = c + 1;
        indices.push(a, b, c, b, d, c);
      }
    }

    const makeGeom = () =>
      new Geometry({
        primitiveType: PrimitiveType.TRIANGLES,
        indices: new Uint16Array(indices),
        attributes: {
          position: new GeometryAttribute({
            componentDatatype: ComponentDatatype.DOUBLE,
            componentsPerAttribute: 3,
            values: positions.slice(),
          }),
        },
      });

    _setCesiumWasmForTest(wasmGlue, wasmExports, true);
    const wasmGeom = GeometryPipeline.computeNormal(makeGeom());

    _setCesiumWasmForTest(null);
    const origConsoleWarn = console.warn;
    console.warn = () => {};
    let jsGeom;
    try {
      jsGeom = GeometryPipeline.computeNormal(makeGeom());
    } finally {
      console.warn = origConsoleWarn;
    }
    await new Promise((r) => setTimeout(r, 15));
    _setCesiumWasmForTest(wasmGlue, wasmExports, true);

    const jsN = jsGeom.attributes.normal.values;
    const wasmN = wasmGeom.attributes.normal.values;
    assert.equal(wasmN.length, jsN.length);
    for (let i = 0; i < wasmN.length; i++) {
      assert.ok(
        Math.abs(wasmN[i] - jsN[i]) < 1e-5,
        `Normal mismatch at ${i}: ${wasmN[i]} vs ${jsN[i]}`,
      );
    }
  });

  it("WebGPUModelVertexPacking WASM snorm10-10-10-2 packing is bit-identical to scalar JS", () => {
    const nVerts = 1200; // >= 1024 threshold
    const normals = new Float32Array(nVerts * 3);
    const tangents = new Float32Array(nVerts * 4);
    const edgeVals = [
      -1.0,
      -0.5 / 511.0,
      -0.0,
      0.0,
      0.5 / 511.0,
      1.0,
      Number.NaN,
    ];
    for (let i = 0; i < nVerts; i++) {
      const e = i < edgeVals.length ? edgeVals[i] : Math.sin(i * 0.13);
      normals[i * 3] = e;
      normals[i * 3 + 1] = Math.cos(i * 0.29);
      normals[i * 3 + 2] = Math.sin(i * 0.47);
      tangents[i * 4] = normals[i * 3];
      tangents[i * 4 + 1] = normals[i * 3 + 1];
      tangents[i * 4 + 2] = normals[i * 3 + 2];
      tangents[i * 4 + 3] = i % 3 === 0 ? -1 : i % 3 === 1 ? 1 : 0;
    }

    _setCesiumWasmForTest(null);
    const jsNormals = packNormalsToSnorm1010102(normals);
    const jsTangents = packTangentsToSnorm1010102(tangents);

    _setCesiumWasmForTest(wasmGlue, wasmExports, true);
    const wasmNormals = packNormalsToSnorm1010102(normals);
    const wasmTangents = packTangentsToSnorm1010102(tangents);

    assert.deepEqual(wasmNormals, jsNormals);
    assert.deepEqual(wasmTangents, jsTangents);
  });

  it("WasmMatrixBridge.batchMultiplyMatrixPairs and ModelSkin.updateJointMatrices match scalar JS", () => {
    const count = 24;
    const joints = [];
    const inverseBindMatrices = [];
    for (let i = 0; i < count; i++) {
      const mToRoot = Matrix4.fromTranslation(
        { x: i * 1.5, y: -i * 0.5, z: i * 0.25 },
        new Matrix4(),
      );
      const mLocal = Matrix4.fromUniformScale(1.0 + i * 0.02, new Matrix4());
      const invBind = Matrix4.fromTranslation(
        { x: -i * 0.1, y: i * 0.3, z: -2.0 },
        new Matrix4(),
      );
      joints.push({ index: i, transformToRoot: mToRoot, transform: mLocal });
      inverseBindMatrices.push(invBind);
    }

    const fakeSkin = {
      skin: {
        joints,
        inverseBindMatrices,
      },
      sceneGraph: {
        _runtimeNodes: joints,
      },
      get joints() {
        return joints;
      },
      get inverseBindMatrices() {
        return inverseBindMatrices;
      },
      _jointMatrices: Array.from({ length: count }, () => new Matrix4()),
      updateJointMatrices: ModelSkin.prototype.updateJointMatrices,
    };

    _setCesiumWasmForTest(null);
    fakeSkin.updateJointMatrices();
    const jsResults = fakeSkin._jointMatrices.map((m) => Array.from(m));

    _setCesiumWasmForTest(wasmGlue, wasmExports, true);
    fakeSkin.updateJointMatrices();
    const wasmResults = fakeSkin._jointMatrices.map((m) => Array.from(m));

    for (let i = 0; i < count; i++) {
      for (let k = 0; k < 16; k++) {
        assert.ok(
          Math.abs(wasmResults[i][k] - jsResults[i][k]) < 1e-4,
          `ModelSkin matrix (${i},${k}) drift: ${wasmResults[i][k]} vs ${jsResults[i][k]}`,
        );
      }
    }

    // Also verify WasmMatrixBridge.batchMultiplyMatrixPairs directly
    const bridge = new WasmMatrixBridge();
    bridge._threshold = 4;
    const aArr = new Float32Array(count * 16);
    const bArr = new Float32Array(count * 16);
    const outWasm = new Float32Array(count * 16);
    const outJs = new Float32Array(count * 16);
    for (let i = 0; i < count * 16; i++) {
      aArr[i] = Math.sin(i * 0.11);
      bArr[i] = Math.cos(i * 0.17);
    }
    bridge.batchMultiplyMatrixPairs(aArr, bArr, count, outWasm);
    assert.equal(bridge._lastWasmUsed, true);
    _setCesiumWasmForTest(null);
    bridge.batchMultiplyMatrixPairs(aArr, bArr, count, outJs);
    assert.equal(bridge._lastWasmUsed, false);
    for (let i = 0; i < outWasm.length; i++) {
      assert.ok(Math.abs(outWasm[i] - outJs[i]) < 1e-5);
    }
    _setCesiumWasmForTest(wasmGlue, wasmExports, true);
    bridge.destroy();
  });

  it("Cesium3DTilesTerrainGeometryProcessor uses O(1) 4-bit edgeMask instead of per-vertex binarySearch", () => {
    const src = readFileSync(
      path.join(
        engineSourceDir,
        "Core/Cesium3DTilesTerrainGeometryProcessor.js",
      ),
      "utf8",
    );
    assert.equal(src.includes("binarySearch"), false);
    assert.equal(src.includes("sortedEdgeCompare"), false);
    assert.ok(src.includes("const edgeMask = new Uint8Array"));
  });

  it("TideConstituentGrid batch phasors and PMTiles zxyToTileIdBatch match scalar JS via real WASM", () => {
    const grid = new TideConstituentGrid(buildSyntheticTcg1Buffer());
    const nPts = 64;
    const lons = new Float64Array(nPts);
    const lats = new Float64Array(nPts);
    for (let i = 0; i < nPts; i++) {
      lons[i] = -10.0 + i * 0.5;
      lats[i] = 20.0 - i * 0.45;
    }
    lons[0] = -10.0;
    lats[0] = 20.0; // hits (0,0) NO_DATA -> NaN
    const cosP = new Float32Array([0.85, -0.4]);
    const sinP = new Float32Array([0.52, 0.91]);

    _setCesiumWasmForTest(wasmGlue, wasmExports, true);
    const wasmTide = grid.sampleHeightsWithPhasorsBatch(lons, lats, cosP, sinP);

    _setCesiumWasmForTest(null);
    const jsTide = grid.sampleHeightsWithPhasorsBatch(lons, lats, cosP, sinP);
    assert.ok(Number.isNaN(wasmTide[0]));
    assert.ok(Number.isNaN(jsTide[0]));
    for (let i = 1; i < nPts; i++) {
      const scalar = grid.sampleHeightWithPhasors(lons[i], lats[i], cosP, sinP);
      assert.equal(scalar.valid, true);
      assert.ok(
        Math.abs(wasmTide[i] - scalar.heightM) < 1e-4,
        `Tide batch mismatch at ${i}: ${wasmTide[i]} vs ${scalar.heightM}`,
      );
      assert.ok(Math.abs(wasmTide[i] - jsTide[i]) < 1e-4);
    }

    // PMTiles Hilbert zxyToTileIdBatch
    const nTiles = 128;
    const zs = new Uint8Array(nTiles);
    const xs = new Uint32Array(nTiles);
    const ys = new Uint32Array(nTiles);
    for (let i = 0; i < nTiles; i++) {
      const z = (i % 19) + 1;
      const dim = 1 << z;
      zs[i] = z;
      xs[i] = (i * 131) % dim;
      ys[i] = (i * 257) % dim;
    }
    zs[0] = 0;
    xs[0] = 0;
    ys[0] = 0;
    zs[nTiles - 1] = 27; // invalid zoom -> NaN

    _setCesiumWasmForTest(wasmGlue, wasmExports, true);
    const wasmIds = zxyToTileIdBatch(zs, xs, ys);
    assert.ok(Number.isNaN(wasmIds[nTiles - 1]));
    for (let i = 0; i < nTiles - 1; i++) {
      assert.equal(wasmIds[i], zxyToTileId(zs[i], xs[i], ys[i]));
    }
  });

  it("validates CompressedVertexDecode.wgsl and CloudWeatherBoundsPyramid.wgsl under Naga v27 and exercises compute dispatchers", () => {
    for (const rel of [
      "Shaders/WebGPU/Compute/CompressedVertexDecode.wgsl",
      "Shaders/WebGPU/Compute/CloudWeatherBoundsPyramid.wgsl",
    ]) {
      const src = readFileSync(path.join(engineSourceDir, rel), "utf8");
      assert.doesNotThrow(
        () => naga.validate_wgsl(src),
        `${rel} failed Naga v27 validation`,
      );
    }

    const fake = createFakeGpuDevice();
    let createBgCalls = 0;
    const origCreateBg = fake.device.createBindGroup.bind(fake.device);
    fake.device.createBindGroup = (desc) => {
      createBgCalls++;
      return origCreateBg(desc);
    };

    const dec = new WebGPUCompressedVertexDecodeCompute(fake.device);
    const inBuf = fake.device.createBuffer({
      label: "in",
      size: 2048,
      usage: 0x80,
    });
    const nBuf1 = fake.device.createBuffer({
      label: "n1",
      size: 2048,
      usage: 0x80,
    });
    const nBuf2 = fake.device.createBuffer({
      label: "n2",
      size: 2048,
      usage: 0x80,
    });
    const uvBuf = fake.device.createBuffer({
      label: "uv",
      size: 1024,
      usage: 0x80,
    });

    const enc1 = fake.device.createCommandEncoder();
    dec.dispatchDecode(enc1, inBuf, nBuf1, uvBuf, 130);
    dec.dispatchDecode(enc1, inBuf, nBuf1, uvBuf, 130);
    assert.equal(createBgCalls, 1);
    assert.deepEqual(fake.computePasses[0].dispatches[0], [3, 1, 1]);

    dec.dispatchDecode(enc1, inBuf, nBuf2, uvBuf, 65);
    assert.equal(createBgCalls, 2);
    assert.equal(dec.dispatches, 3);
    dec.destroy();
    assert.equal(dec.isDestroyed, true);
    assert.equal(fake.buffers[0].destroyed, true); // params buffer destroyed

    createBgCalls = 0;
    const pool = new WebGPUCloudWeatherBoundsCompute(fake.device);
    const srcTex = fake.device.createBuffer({
      label: "wSrc",
      size: 1440 * 721 * 4,
      usage: 0x80,
    });
    const dstTex = fake.device.createBuffer({
      label: "wDst",
      size: 360 * 181 * 4,
      usage: 0x80,
    });
    const enc2 = fake.device.createCommandEncoder();
    pool.dispatchPool(enc2, srcTex, dstTex, 1440, 721, 360, 181);
    pool.dispatchPool(enc2, srcTex, dstTex, 1440, 721, 360, 181);
    assert.equal(createBgCalls, 1);
    const poolPass = fake.computePasses[fake.computePasses.length - 1];
    assert.deepEqual(poolPass.dispatches[0], [
      Math.ceil(360 / 8),
      Math.ceil(181 / 8),
      1,
    ]);
    pool.destroy();
    assert.equal(pool.isDestroyed, true);
  });
});
