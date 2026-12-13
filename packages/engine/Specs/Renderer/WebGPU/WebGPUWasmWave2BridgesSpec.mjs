import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import path from "node:path";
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
    try {
      return nextResolve(specifier, context);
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
const nagaDir = path.join(
  repoRoot,
  "packages/engine/Source/ThirdParty/naga-wasm",
);

describe("Wave 2A WASM bridges, WasmLoader, engine call sites, decodeSpz worker, and Naga Wasm 3.0", () => {
  let wasmBytes;
  let WasmLoaderMod;
  let WasmFeatureDetection;
  let WasmCullBridge;
  let WasmSortBridge;
  let WasmHeightmapBridge;
  let WasmQuantizedMeshBridge;
  let WasmRTEBridge;
  let WasmMatrixBridge;
  let WasmPointCloudBridge;

  before(async () => {
    wasmBytes = new Uint8Array(await readFile(cesiumWasmBinPath));
    WasmLoaderMod = await import("../../../Source/Scene/WasmLoader.js");
    // These cases exercise the WebAssembly acceleration paths, which are off unless enabled.
    WasmLoaderMod.default.accelerationEnabled = true;
    WasmFeatureDetection =
      await import("../../../Source/Core/WasmFeatureDetection.js");
    ({ default: WasmCullBridge } =
      await import("../../../Source/Scene/WasmCullBridge.js"));
    ({ default: WasmSortBridge } =
      await import("../../../Source/Scene/WasmSortBridge.js"));
    ({ default: WasmHeightmapBridge } =
      await import("../../../Source/Scene/WasmHeightmapBridge.js"));
    ({ default: WasmQuantizedMeshBridge } =
      await import("../../../Source/Scene/WasmQuantizedMeshBridge.js"));
    ({ default: WasmRTEBridge } =
      await import("../../../Source/Scene/WasmRTEBridge.js"));
    ({ default: WasmMatrixBridge } =
      await import("../../../Source/Scene/WasmMatrixBridge.js"));
    ({ default: WasmPointCloudBridge } =
      await import("../../../Source/Scene/WasmPointCloudBridge.js"));
  });

  it("deduplicates concurrent cold-start loadWasm() across all 7 bridges into one WebAssembly.Memory", async () => {
    WasmLoaderMod._setCesiumWasmForTest(null, null, false);

    let wasmFetchCount = 0;
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (input) => {
      const url =
        typeof input === "string" ? input : (input?.href ?? String(input));
      if (url.includes("cesium_wasm_bg.wasm")) {
        wasmFetchCount++;
        return new Response(wasmBytes, {
          headers: { "Content-Type": "application/wasm" },
        });
      }
      return realFetch(input);
    };

    try {
      const bridges = [
        new WasmCullBridge(),
        new WasmSortBridge(),
        new WasmHeightmapBridge(),
        new WasmQuantizedMeshBridge(),
        new WasmRTEBridge(),
        new WasmMatrixBridge(),
        new WasmPointCloudBridge(),
      ];

      const results = await Promise.all(bridges.map((b) => b.loadWasm()));
      assert.deepEqual(results, [true, true, true, true, true, true, true]);
      assert.equal(wasmFetchCount, 1, "expected exactly 1 wasm binary fetch");
      assert.equal(WasmLoaderMod.isCesiumWasmReady(), true);
      assert.equal(WasmLoaderMod.isCesiumWasmSimdActive(), true);
      assert.ok(
        WasmLoaderMod.getCesiumWasmMemory() instanceof WebAssembly.Memory,
      );

      for (const b of bridges) {
        assert.equal(b.wasmReady, true);
        assert.equal(b.simdActive, true);
        b.destroy();
      }

      // Mutant check: mismatched ABI version must be rejected by checkVersionMatch.
      const fd = WasmFeatureDetection.default ?? WasmFeatureDetection;
      assert.equal(
        fd.checkVersionMatch({ version: () => 999 }, "mutant"),
        false,
      );
      assert.equal(
        fd.checkVersionMatch(
          { version: () => fd.EXPECTED_WASM_VERSION },
          "mutant",
        ),
        true,
      );
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("decodes 65x65 (4225-sample) u8 and u16 heightmaps in WASM without RangeError alignment crash and integrates with HeightmapTessellator", async () => {
    const hm = new WasmHeightmapBridge();
    hm.threshold = 16;
    await hm.loadWasm();
    assert.equal(hm.wasmReady, true);

    // Mutant control: unaligned byte offset 4225 throws RangeError on Float32Array,
    // whereas align16(4225) === 4240 is 16-byte SIMD aligned.
    const rawBuf = new ArrayBuffer(32768);
    assert.throws(() => new Float32Array(rawBuf, 4225, 4225), RangeError);
    assert.equal(WasmLoaderMod.align16(4225), 4240);
    assert.equal(WasmLoaderMod.align16(4225 * 2), 8464);

    const sampleCount = 65 * 65; // 4225 (odd, non-multiple of 4 and 16)
    const u8Data = new Uint8Array(sampleCount);
    const u16Samples = new Uint16Array(sampleCount);
    for (let i = 0; i < sampleCount; i++) {
      u8Data[i] = (i * 37 + 11) & 0xff;
      u16Samples[i] = (i * 257 + 19) & 0xffff;
    }

    const outU8Wasm = new Float32Array(sampleCount);
    const outU8Js = new Float32Array(sampleCount);
    hm.decodeHeightmap(u8Data, 1, false, 0.5, -100.0, outU8Wasm);
    assert.equal(hm._lastWasmUsed, true);
    hm._decodeJS(u8Data, 1, false, 0.5, -100.0, outU8Js);
    assert.deepEqual(outU8Wasm, outU8Js);

    const u16Bytes = new Uint8Array(
      u16Samples.buffer,
      u16Samples.byteOffset,
      u16Samples.byteLength,
    );
    const outU16Wasm = new Float32Array(sampleCount);
    const outU16Js = new Float32Array(sampleCount);
    hm.decodeHeightmap(u16Bytes, 2, false, 0.25, -500.0, outU16Wasm);
    assert.equal(hm._lastWasmUsed, true);
    hm._decodeJS(u16Bytes, 2, false, 0.25, -500.0, outU16Js);
    assert.deepEqual(outU16Wasm, outU16Js);

    // Verify HeightmapTessellator integration matches scalar tessellation.
    const { default: HeightmapTessellator } =
      await import("../../../Source/Core/HeightmapTessellator.js");
    const { default: Rectangle } =
      await import("../../../../core/Source/Rectangle.js");
    const nativeRect = new Rectangle(10.0, 20.0, 11.0, 21.0);
    const wasmStats = HeightmapTessellator.computeVertices({
      heightmap: u16Samples,
      width: 65,
      height: 65,
      skirtHeight: 10.0,
      nativeRectangle: nativeRect,
      structure: { heightScale: 0.25, heightOffset: -500.0 },
      _wasmThresholdOverride: 16,
    });
    const jsStats = HeightmapTessellator.computeVertices({
      heightmap: u16Samples,
      width: 65,
      height: 65,
      skirtHeight: 10.0,
      nativeRectangle: nativeRect,
      structure: { heightScale: 0.25, heightOffset: -500.0 },
      _wasmThresholdOverride: 1_000_000,
    });
    assert.equal(wasmStats.minimumHeight, jsStats.minimumHeight);
    assert.equal(wasmStats.maximumHeight, jsStats.maximumHeight);
    assert.equal(wasmStats.vertices.length, jsStats.vertices.length);
    for (let i = 0; i < wasmStats.vertices.length; i++) {
      assert.ok(
        Math.abs(wasmStats.vertices[i] - jsStats.vertices[i]) <= 1e-5,
        `vertex mismatch at ${i}`,
      );
    }

    hm.destroy();
    assert.equal(hm.wasmReady, false);
  });

  it("decodes odd-count (257) quantized-mesh vertices and in-place u16/u32 high-water-mark indices in WASM", async () => {
    const { default: AttributeCompression } =
      await import("../../../../core/Source/AttributeCompression.js");
    const qm = new WasmQuantizedMeshBridge();
    qm.threshold = 16;
    await qm.loadWasm();

    const count = 257; // 257 * 2 = 514 bytes (non-4-byte aligned!)
    const uEnc = new Uint16Array(count);
    const vEnc = new Uint16Array(count);
    const hEnc = new Uint16Array(count);
    let prevU = 0;
    let prevV = 0;
    let prevH = 0;
    for (let i = 0; i < count; i++) {
      const u = (i * 127) & 0x7fff;
      const v = (i * 89 + 5) & 0x7fff;
      const h = (i * 53 + 17) & 0x7fff;
      const du = u - prevU;
      const dv = v - prevV;
      const dh = h - prevH;
      uEnc[i] = ((du << 1) ^ (du >> 15)) & 0xffff;
      vEnc[i] = ((dv << 1) ^ (dv >> 15)) & 0xffff;
      hEnc[i] = ((dh << 1) ^ (dh >> 15)) & 0xffff;
      prevU = u;
      prevV = v;
      prevH = h;
    }

    const outUWasm = new Float32Array(count);
    const outVWasm = new Float32Array(count);
    const outHWasm = new Float32Array(count);
    qm.decodeVertices(uEnc, vEnc, hEnc, outUWasm, outVWasm, outHWasm);
    assert.equal(qm._lastWasmUsed, true);

    const uRef = uEnc.slice();
    const vRef = vEnc.slice();
    const hRef = hEnc.slice();
    AttributeCompression.zigZagDeltaDecode(uRef, vRef, hRef);
    for (let i = 0; i < count; i++) {
      assert.ok(Math.abs(outUWasm[i] - uRef[i] / 32767.0) <= 1e-6);
      assert.ok(Math.abs(outVWasm[i] - vRef[i] / 32767.0) <= 1e-6);
      assert.ok(Math.abs(outHWasm[i] - hRef[i] / 32767.0) <= 1e-6);
    }

    // Build valid high-water-mark encoded triangle indices for u16 and u32.
    const indexCount = 300;
    const rawTargets = new Uint32Array(indexCount);
    let nextNew = 0;
    for (let i = 0; i < indexCount; i++) {
      if (i % 4 === 3 && nextNew > 2) {
        rawTargets[i] = nextNew - 2;
      } else {
        rawTargets[i] = nextNew++;
      }
    }
    const hwmU16 = new Uint16Array(indexCount);
    const hwmU32 = new Uint32Array(indexCount);
    let highest = 0;
    for (let i = 0; i < indexCount; i++) {
      const idx = rawTargets[i];
      const code = highest - idx;
      hwmU16[i] = code;
      hwmU32[i] = code;
      if (code === 0) {
        highest++;
      }
    }

    qm.decodeIndices(hwmU16, hwmU16);
    assert.equal(qm._lastWasmUsed, true);
    assert.deepEqual(Array.from(hwmU16), Array.from(rawTargets));

    qm.decodeIndices(hwmU32, hwmU32);
    assert.equal(qm._lastWasmUsed, true);
    assert.deepEqual(hwmU32, rawTargets);

    qm.destroy();
  });

  it("packs Cartesian4 5-plane frustums, preserves sub-meter ECEF camera-relative culling precision, and accelerates SceneOctree", async () => {
    const { default: Cartesian3 } =
      await import("../../../../core/Source/Cartesian3.js");
    const { default: Cartesian4 } =
      await import("../../../../core/Source/Cartesian4.js");
    const { default: BoundingSphere } =
      await import("../../../../core/Source/BoundingSphere.js");
    const { default: CullingVolume } =
      await import("../../../../core/Source/CullingVolume.js");
    const { default: Pass } = await import("../../../Source/Renderer/Pass.js");
    const { default: SceneOctree } =
      await import("../../../Source/Scene/SceneOctree.js");

    const cull = new WasmCullBridge({ threshold: 8 });
    await cull.loadWasm();

    // Pre-fill _frustumPlanes with non-zero garbage in the 6th plane to prove
    // 5-plane infinite-far frustums zero the unused 6th slot.
    cull._frustumPlanes.fill(999.0);
    const camOrigin = new Cartesian3(6378137.0, 0.0, 0.0);
    // Plane n = (+1, 0, 0), d = -6378137.0 => x >= 6378137.0 is inside.
    const fivePlanes = [
      new Cartesian4(1.0, 0.0, 0.0, -6378137.0),
      new Cartesian4(0.0, 1.0, 0.0, 1000.0),
      new Cartesian4(0.0, -1.0, 0.0, 1000.0),
      new Cartesian4(0.0, 0.0, 1.0, 1000.0),
      new Cartesian4(0.0, 0.0, -1.0, 1000.0),
    ];
    const cv = new CullingVolume(fivePlanes);
    cull.packFrustumPlanes(cv, camOrigin);
    assert.equal(cull._frustumPlanes[20], 0.0);
    assert.equal(cull._frustumPlanes[23], 0.0);

    // 32 spheres at +/-0.25m around x = 6378137.0 with radius 0.1m.
    // Without FP64 camera-relative plane shift, 6378137.25 collapses to 6378137.0 in f32!
    const sphereCount = 32;
    const sphereCmds = [];
    for (let i = 0; i < sphereCount; i++) {
      const dx = i % 2 === 0 ? 0.25 : -0.25;
      sphereCmds.push({
        boundingVolume: new BoundingSphere(
          new Cartesian3(6378137.0 + dx, 0.0, 0.0),
          0.1,
        ),
      });
    }
    const visibleIdx = cull.cullCommands(cv, sphereCmds, camOrigin);
    assert.equal(cull.stats.usedWasm, true);
    assert.equal(visibleIdx.length, sphereCount / 2);
    for (let i = 0; i < visibleIdx.length; i++) {
      assert.equal(visibleIdx[i], i * 2);
    }

    // SceneOctree bypass culling + sorted visible collection.
    const octree = new SceneOctree({
      enabled: true,
      minCommandsForOctree: 4,
      maxCommandsPerNode: 1,
      maxDepth: 8,
    });
    const commands = [];
    for (let i = 0; i < 16; i++) {
      const x = i < 8 ? 6378137.0 + (i + 1) * 10.0 : -6000000.0 - i * 100.0;
      commands.push({
        pass: Pass.OPAQUE,
        boundingVolume: new BoundingSphere(
          new Cartesian3(x, 100.0, 100.0),
          1.0,
        ),
      });
    }
    // Add 1 non-octree overlay command without sphere bounds + 2 bypass sphere commands.
    const overlayCmd = { pass: Pass.OVERLAY };
    const bypassInside = {
      pass: Pass.TERRAIN_CLASSIFICATION,
      boundingVolume: new BoundingSphere(
        new Cartesian3(6378150.0, 0.0, 0.0),
        1.0,
      ),
    };
    const bypassOutside = {
      pass: Pass.TERRAIN_CLASSIFICATION,
      boundingVolume: new BoundingSphere(
        new Cartesian3(6378100.0, 0.0, 0.0),
        1.0,
      ),
    };
    const buildRes = octree.build(
      [...commands, overlayCmd, bypassInside, bypassOutside],
      1,
    );
    assert.equal(buildRes.useOctree, true);

    const culledBypass = octree.cullBypassCommands(
      cv,
      buildRes.bypassCommands,
      camOrigin,
    );
    assert.equal(culledBypass.length, 2);
    assert.ok(culledBypass.includes(overlayCmd));
    assert.ok(culledBypass.includes(bypassInside));
    assert.ok(!culledBypass.includes(bypassOutside));

    const sortedFtb = octree.collectVisibleSorted(
      cv,
      undefined,
      camOrigin,
      true,
    );
    assert.equal(sortedFtb.length, 8);
    for (let i = 1; i < sortedFtb.length; i++) {
      assert.ok(
        sortedFtb[i - 1].boundingVolume.center.x <=
          sortedFtb[i].boundingVolume.center.x,
      );
    }

    octree.destroy();
    cull.destroy();
  });

  it("grows WasmSortBridge capacity beyond 8192, preserves [8|8|16] sort-layer keys, and integrates with CommandSorter", async () => {
    const { default: Cartesian3 } =
      await import("../../../../core/Source/Cartesian3.js");
    const { default: BoundingSphere } =
      await import("../../../../core/Source/BoundingSphere.js");
    const { executeTranslucentCommandsBackToFront } =
      await import("../../../Source/Scene/CommandSorter.js");

    const sorter = new WasmSortBridge({ capacity: 64, threshold: 8 });
    await sorter.loadWasm();

    // Grow dynamically to 9000 (> initial 64 and > 8192) and verify non-decreasing radix sort.
    const bigCount = 9000;
    const bigCmds = new Array(bigCount);
    const camPos = new Cartesian3(0, 0, 0);
    for (let i = 0; i < bigCount; i++) {
      bigCmds[i] = {
        sortLayer: (bigCount - i) & 0xff,
        sortPriority: (i * 7) & 0xff,
        materialSortId: (i * 31) & 0xffff,
        boundingVolume: new BoundingSphere(
          new Cartesian3(((bigCount - i) % 500) + 1.0, 0, 0),
          0.5,
        ),
      };
    }
    const sortedIndices = sorter.sortWithPackedKeys(
      bigCmds,
      camPos,
      false,
      true,
    );
    assert.equal(sorter.stats.usedWasm, true);
    assert.ok(sorter.capacity >= bigCount);
    for (let i = 1; i < bigCount; i++) {
      const prevIdx = sortedIndices[i - 1];
      const currIdx = sortedIndices[i];
      assert.ok(sorter._keysHigh[prevIdx] <= sorter._keysHigh[currIdx]);
    }

    // Verify CommandSorter back-to-front execution with 8-bit sortLayer (70 vs 200).
    const cmds = [];
    for (let i = 0; i < 24; i++) {
      cmds.push({
        sortLayer: i < 12 ? 200 : 70,
        sortPriority: 0,
        boundingVolume: new BoundingSphere(
          new Cartesian3((i % 12) * 10.0 + 10.0, 0, 0),
          1.0,
        ),
      });
    }
    const executed = [];
    executeTranslucentCommandsBackToFront(
      { camera: { positionWC: camPos }, _wasmSortThresholdOverride: 8 },
      (cmd) => executed.push(cmd),
      {},
      cmds,
      undefined,
    );
    assert.equal(executed.length, 24);
    // Layer 70 must execute before layer 200; within each layer, farther executes first.
    for (let i = 0; i < 12; i++) {
      assert.equal(executed[i].sortLayer, 70);
      if (i > 0) {
        assert.ok(
          executed[i - 1].boundingVolume.center.x >=
            executed[i].boundingVolume.center.x,
        );
      }
    }
    for (let i = 12; i < 24; i++) {
      assert.equal(executed[i].sortLayer, 200);
    }

    sorter.destroy();
  });

  it("encodes SOA RTE positions in WASM and accelerates PrimitivePipeline batch RTE encoding", async () => {
    const { default: ComponentDatatype } =
      await import("../../../../core/Source/ComponentDatatype.js");
    const { default: Geometry } =
      await import("../../../../core/Source/Geometry.js");
    const { default: GeometryAttribute } =
      await import("../../../../core/Source/GeometryAttribute.js");
    const { default: GeometryInstance } =
      await import("../../../../core/Source/GeometryInstance.js");
    const { default: GeographicProjection } =
      await import("../../../../core/Source/GeographicProjection.js");
    const { default: Matrix4 } =
      await import("../../../../core/Source/Matrix4.js");
    const { default: PrimitiveType } =
      await import("../../../../core/Source/PrimitiveType.js");
    const { default: PrimitivePipeline } =
      await import("../../../Source/Scene/PrimitivePipeline.js");

    const rte = new WasmRTEBridge();
    rte.threshold = 8;
    await rte.loadWasm();

    const count = 129; // odd count tests 16-byte padding across all 6 SOA buffers
    const posF64 = new Float64Array(count * 3);
    const soaX = new Float64Array(count);
    const soaY = new Float64Array(count);
    const soaZ = new Float64Array(count);
    for (let i = 0; i < count; i++) {
      soaX[i] = -1234567.891234 + i * 0.125;
      soaY[i] = 4567890.123456 - i * 0.25;
      soaZ[i] = 3210987.654321 + i * 0.5;
      posF64[i * 3] = soaX[i];
      posF64[i * 3 + 1] = soaY[i];
      posF64[i * 3 + 2] = soaZ[i];
    }
    const hx = new Float32Array(count);
    const hy = new Float32Array(count);
    const hz = new Float32Array(count);
    const lx = new Float32Array(count);
    const ly = new Float32Array(count);
    const lz = new Float32Array(count);

    rte.batchEncodeSOA(soaX, soaY, soaZ, count, hx, hy, hz, lx, ly, lz);
    assert.equal(rte._lastWasmUsed, true);
    for (let i = 0; i < count; i++) {
      assert.ok(Math.abs(hx[i] + lx[i] - posF64[i * 3]) <= 1e-7);
      assert.ok(Math.abs(hy[i] + ly[i] - posF64[i * 3 + 1]) <= 1e-7);
      assert.ok(Math.abs(hz[i] + lz[i] - posF64[i * 3 + 2]) <= 1e-7);
    }

    // PrimitivePipeline.combineGeometry with >= 100 vertices (WasmRTEBridge already warm).
    const indices = new Uint16Array((count - 2) * 3);
    for (let i = 0; i < count - 2; i++) {
      indices[i * 3] = 0;
      indices[i * 3 + 1] = i + 1;
      indices[i * 3 + 2] = i + 2;
    }
    const instance = new GeometryInstance({
      geometry: new Geometry({
        attributes: {
          position: new GeometryAttribute({
            componentDatatype: ComponentDatatype.DOUBLE,
            componentsPerAttribute: 3,
            values: posF64.slice(),
          }),
        },
        indices,
        primitiveType: PrimitiveType.TRIANGLES,
      }),
    });
    const combined = PrimitivePipeline.combineGeometry({
      instances: [instance],
      ellipsoid: GeographicProjection.defaultEllipsoid,
      projection: new GeographicProjection(),
      elementIndexUintSupported: true,
      scene3DOnly: true,
      vertexCacheOptimize: false,
      compressVertices: false,
      modelMatrix: Matrix4.clone(Matrix4.IDENTITY),
    });
    const geom = combined.geometries[0];
    const high = geom.attributes.position3DHigh.values;
    const low = geom.attributes.position3DLow.values;
    assert.equal(high.length, count * 3);
    for (let i = 0; i < count * 3; i++) {
      assert.ok(Math.abs(high[i] + low[i] - posF64[i]) <= 1e-7);
    }

    rte.destroy();
  });

  it("transforms interleaved 3D points and pre-multiplies skeletal joint matrices via WasmMatrixBridge and ModelRuntimeNode", async () => {
    const { default: Cartesian3 } =
      await import("../../../../core/Source/Cartesian3.js");
    const { default: Matrix3 } =
      await import("../../../../core/Source/Matrix3.js");
    const { default: Matrix4 } =
      await import("../../../../core/Source/Matrix4.js");
    const { default: Quaternion } =
      await import("../../../../core/Source/Quaternion.js");
    const { default: ModelRuntimeNode } =
      await import("../../../Source/Scene/Model/ModelRuntimeNode.js");

    const matBridge = new WasmMatrixBridge();
    matBridge.threshold = 8;
    await matBridge.loadWasm();

    const transform = Matrix4.fromTranslationQuaternionRotationScale(
      new Cartesian3(10.0, -25.0, 50.0),
      Quaternion.fromAxisAngle(new Cartesian3(0, 0, 1), 0.5),
      new Cartesian3(2.0, 1.5, 0.5),
    );
    const matF32 = new Float32Array(16);
    Matrix4.toArray(transform, matF32);

    const ptCount = 33;
    const pts = new Float32Array(ptCount * 3);
    for (let i = 0; i < ptCount; i++) {
      pts[i * 3] = i * 1.25 - 10.0;
      pts[i * 3 + 1] = i * -0.75 + 4.0;
      pts[i * 3 + 2] = i * 0.5;
    }
    const outPts = new Float32Array(ptCount * 3);
    matBridge.batchTransformInterleavedPoints(matF32, pts, ptCount, outPts);
    assert.equal(matBridge._lastWasmUsed, true);

    const scratchPt = new Cartesian3();
    for (let i = 0; i < ptCount; i++) {
      Matrix4.multiplyByPoint(
        transform,
        new Cartesian3(pts[i * 3], pts[i * 3 + 1], pts[i * 3 + 2]),
        scratchPt,
      );
      assert.ok(Math.abs(outPts[i * 3] - scratchPt.x) <= 1e-4);
      assert.ok(Math.abs(outPts[i * 3 + 1] - scratchPt.y) <= 1e-4);
      assert.ok(Math.abs(outPts[i * 3 + 2] - scratchPt.z) <= 1e-4);
    }

    // ModelRuntimeNode.updateJointMatrices on a 36-joint skeleton (non-commutative!).
    const jointCount = 36;
    const jointMatrices = [];
    for (let i = 0; i < jointCount; i++) {
      jointMatrices.push(
        Matrix4.fromTranslationQuaternionRotationScale(
          new Cartesian3(i * 0.5, -i * 0.25, 1.0 + i),
          Quaternion.fromAxisAngle(new Cartesian3(0, 1, 0), i * 0.1),
          new Cartesian3(1.0, 1.0, 1.0),
        ),
      );
    }

    const nodeTransform = Matrix4.fromTranslation(
      new Cartesian3(3.0, 4.0, 5.0),
    );
    const rootTransform = Matrix4.fromRotationTranslation(
      Matrix3.fromRotationZ(0.35),
    );
    const node = new ModelRuntimeNode({
      node: { name: "Armature", index: 0 },
      transform: nodeTransform,
      transformToRoot: rootTransform,
      sceneGraph: { components: { upAxis: 1, forwardAxis: 2 } },
      children: [],
    });
    node._runtimeSkin = {
      updateJointMatrices() {},
      jointMatrices,
    };
    node.updateJointMatrices();

    const expectedInv = Matrix4.inverseTransformation(
      Matrix4.multiplyTransformation(
        rootTransform,
        nodeTransform,
        new Matrix4(),
      ),
      new Matrix4(),
    );
    for (let i = 0; i < jointCount; i++) {
      const expected = Matrix4.multiplyTransformation(
        expectedInv,
        jointMatrices[i],
        new Matrix4(),
      );
      for (let k = 0; k < 16; k++) {
        assert.ok(
          Math.abs(node.computedJointMatrices[i][k] - expected[k]) <= 1e-5,
          `joint ${i} element ${k} mismatch`,
        );
      }
    }

    matBridge.destroy();
  });

  it("compacts visible point indices in WASM and sorts TimeDynamicPointCloud points by real camera squared distance", async () => {
    const { default: Cartesian3 } =
      await import("../../../../core/Source/Cartesian3.js");
    const { default: Clock } = await import("../../../../core/Source/Clock.js");
    const { default: Matrix4 } =
      await import("../../../../core/Source/Matrix4.js");
    const { default: TimeIntervalCollection } =
      await import("../../../../core/Source/TimeIntervalCollection.js");
    const { default: TimeDynamicPointCloud } =
      await import("../../../Source/Scene/TimeDynamicPointCloud.js");

    const pcBridge = new WasmPointCloudBridge();
    pcBridge.threshold = 8;
    await pcBridge.loadWasm();

    const count = 65;
    const mask = new Uint8Array(count);
    const expectedVisible = [];
    for (let i = 0; i < count; i++) {
      if (i % 3 !== 0) {
        mask[i] = 1;
        expectedVisible.push(i);
      }
    }
    const outIndices = new Uint32Array(count);
    const visibleCount = pcBridge.compactVisible(mask, count, outIndices);
    assert.equal(pcBridge._lastWasmUsed, true);
    assert.equal(visibleCount, expectedVisible.length);
    assert.deepEqual(
      Array.from(outIndices.subarray(0, visibleCount)),
      expectedVisible,
    );

    // Verify TimeDynamicPointCloud distance computation + back-to-front sorting.
    const tdpc = new TimeDynamicPointCloud({
      clock: new Clock(),
      intervals: new TimeIntervalCollection(),
    });
    tdpc.sortTransparentPoints = true;
    tdpc._pointCloudBridge = pcBridge;

    const ptCount = 16;
    const rawPositions = new Float32Array(ptCount * 3);
    for (let i = 0; i < ptCount; i++) {
      // Point i sits at distance (i + 1) * 10 along +X.
      rawPositions[i * 3] = (i + 1) * 10.0;
      rawPositions[i * 3 + 1] = 0.0;
      rawPositions[i * 3 + 2] = 0.0;
    }
    const mockPointCloud = {
      modelMatrix: Matrix4.clone(Matrix4.IDENTITY),
      _parsedContent: {
        positions: rawPositions,
        pointsLength: ptCount,
      },
      _pointsLength: ptCount,
      _isTranslucent: true,
      ready: true,
      geometryByteLength: 192,
      update() {
        // Simulate WebGL PointCloud.update clearing _parsedContent on first frame!
        this._parsedContent = undefined;
      },
      destroy() {},
    };
    const frame = {
      pointCloud: mockPointCloud,
      transform: Matrix4.IDENTITY,
      timestamp: 0,
      sequential: false,
      ready: false,
      touchedFrameNumber: 0,
      uri: "mock.pnts",
    };
    const { default: SceneMode } =
      await import("../../../Source/Scene/SceneMode.js");
    // Drive two consecutive frames to prove _cpuSortPositionsSOA survives _parsedContent unload.
    const fakeFrameState = {
      frameNumber: 1,
      mode: SceneMode.SCENE3D,
      passes: { render: true, pick: false },
      commandList: [],
      afterRender: [],
      camera: { positionWC: new Cartesian3(0, 0, 0) },
      context: {
        createPickId() {
          return { color: {}, destroy() {} };
        },
      },
    };
    // Trigger internal prepareFrame via public update setup:
    tdpc._frames[0] = frame;
    // Invoke PointCloudBridge path by simulating renderFrame inputs:
    assert.equal(mockPointCloud._parsedContent !== undefined, true);
    // Test second frame after _parsedContent is unloaded using a camera at +1000 X
    // (making higher-index points CLOSER and lower-index points FARTHER!).
    const { default: JulianDate } =
      await import("../../../../core/Source/JulianDate.js");
    const { default: TimeInterval } =
      await import("../../../../core/Source/TimeInterval.js");
    const start = JulianDate.now();
    const stop = JulianDate.addSeconds(start, 10, new JulianDate());
    tdpc._clock.currentTime = start;
    tdpc._intervals.addInterval(
      new TimeInterval({
        start,
        stop,
        data: { uri: "mock.pnts" },
      }),
    );
    tdpc._frames[0] = frame;
    fakeFrameState.time = start;
    tdpc.update(fakeFrameState);

    assert.ok(tdpc._sortDistSq instanceof Float32Array);
    assert.ok(tdpc._sortDistSq[ptCount - 1] > tdpc._sortDistSq[0]);
    // Back-to-front from origin: index 15 (x=160) first, index 0 (x=10) last!
    assert.equal(mockPointCloud._sortedPointIndices[0], ptCount - 1);
    assert.equal(mockPointCloud._sortedPointIndices[ptCount - 1], 0);

    // Frame 2: _parsedContent was cleared by mockPointCloud.update(), move camera to x = 200!
    assert.equal(mockPointCloud._parsedContent, undefined);
    fakeFrameState.frameNumber = 2;
    fakeFrameState.camera.positionWC = new Cartesian3(200.0, 0, 0);
    tdpc.update(fakeFrameState);
    // From x=200, index 0 (x=10, dist=190) is FARTHEST and index 15 (x=160, dist=40) is CLOSEST!
    assert.equal(mockPointCloud._sortedPointIndices[0], 0);
    assert.equal(mockPointCloud._sortedPointIndices[ptCount - 1], ptCount - 1);

    tdpc.destroy();
  });

  it("verifies orphaned cesium_wasm_culling removal, decodeSpz worker module contract, and Wasm 3.0 Naga transpilation", async () => {
    // 1. Orphaned cesium_wasm_culling artifacts must not exist.
    for (const orphan of [
      "cesium_wasm_culling.js",
      "cesium_wasm_culling.d.ts",
      "cesium_wasm_culling_bg.wasm",
    ]) {
      const p = path.join(
        repoRoot,
        "packages/engine/Source/ThirdParty/Workers",
        orphan,
      );
      assert.equal(existsSync(p), false, `expected ${orphan} to be deleted`);
    }

    // 2. Verify decodeSpz worker module exports decodeSpzPayload cleanly.
    const { decodeSpzPayload } =
      await import("../../../Source/Workers/decodeSpz.js");
    assert.equal(typeof decodeSpzPayload, "function");

    // 3. Verify Wasm 3.0 Naga configuration + vendored runtime execution.
    const cargoToml = await readFile(
      path.join(repoRoot, "packages/wasm-naga/Cargo.toml"),
      "utf8",
    );
    assert.match(cargoToml, /edition\s*=\s*"2024"/);
    assert.match(cargoToml, /--enable-relaxed-simd/);
    assert.match(cargoToml, /--enable-multivalue/);
    assert.match(cargoToml, /--enable-reference-types/);
    assert.match(cargoToml, /--enable-tail-call/);
    assert.match(cargoToml, /--enable-extended-const/);

    const cargoConfig = await readFile(
      path.join(repoRoot, "packages/wasm-naga/.cargo/config.toml"),
      "utf8",
    );
    assert.match(cargoConfig, /\+relaxed-simd/);
    assert.match(cargoConfig, /\+multivalue/);
    assert.match(cargoConfig, /\+reference-types/);

    const nagaGlueUrl = pathToFileURL(path.join(nagaDir, "naga_wasm.js")).href;
    const nagaMod = await import(nagaGlueUrl);
    const nagaBytes = await readFile(path.join(nagaDir, "naga_wasm_bg.wasm"));
    await nagaMod.default({ module_or_path: nagaBytes });

    const wgsl = nagaMod.glsl_to_wgsl(
      `#version 450
layout(location = 0) out vec4 fragColor;
void main() { fragColor = vec4(0.25, 0.5, 0.75, 1.0); }
`,
      "fragment",
    );
    assert.match(wgsl, /@fragment/);
    const reflectionJson = JSON.parse(nagaMod.validate_wgsl(wgsl));
    const entryPoints =
      reflectionJson.entryPoints ?? reflectionJson.entry_points;
    assert.ok(Array.isArray(entryPoints));
    assert.equal(entryPoints.length, 1);
    const normalized = nagaMod.normalize_wgsl(wgsl);
    assert.ok(normalized.length > 0);
  });
});
