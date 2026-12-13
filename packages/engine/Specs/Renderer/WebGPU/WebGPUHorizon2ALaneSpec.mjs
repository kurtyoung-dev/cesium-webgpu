// WebGPUHorizon2ALaneSpec.mjs — Verifies Horizon 2 / Lane 2A wiring of idle WASM & GPU accelerators.
// @purpose Tests HeightmapTessellator RTC WASM + pooling, QuantizedMeshTerrainData post-createMesh 16x16 CSR + sampleTerrain batching, WasmHydroBridge EDT + bathymetry slope + GlobeSurfaceTile fixed-point upsample, Cesium3DTilesetBaseTraversal OBB batch pre-culling, and WebGPUContext.getMeshletClusterCuller() lifecycle.
// @status ACTIVE

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import {
  createFakeGpuDevice,
  engineSourceDir,
  ensureWave11HooksRegistered,
  importBundledTs,
  importEngine,
  repoRoot,
} from "./wave11SpecHarness.mjs";

ensureWave11HooksRegistered();

const { default: Cartesian3 } = await importEngine("Core/Cartesian3.js");
const { default: Cartographic } = await importEngine("Core/Cartographic.js");
const { default: CullingVolume } = await importEngine("Core/CullingVolume.js");
const { default: Ellipsoid } = await importEngine("Core/Ellipsoid.js");
const { default: GeographicTilingScheme } = await importEngine(
  "Core/GeographicTilingScheme.js",
);
const { default: HeightmapTessellator } = await importEngine(
  "Core/HeightmapTessellator.js",
);
const { default: Matrix3 } = await importEngine("Core/Matrix3.js");
const { default: Matrix4 } = await importEngine("Core/Matrix4.js");
const { default: QuantizedMeshTerrainData } = await importEngine(
  "Core/QuantizedMeshTerrainData.js",
);
const { default: Rectangle } = await importEngine("Core/Rectangle.js");
const { default: sampleTerrain } = await importEngine("Core/sampleTerrain.js");
const { default: TaskProcessor } = await importEngine("Core/TaskProcessor.js");
globalThis.self ??= globalThis;
const { default: workerSelf } = await importEngine(
  "Workers/createVerticesFromQuantizedTerrainMesh.js",
);
const workerOnMessage = workerSelf.onmessage;
workerSelf.onmessage = undefined;
workerSelf.onmessageerror = undefined;
const { default: WasmFeatureDetection } = await importEngine(
  "Core/WasmFeatureDetection.js",
);
const { default: Cesium3DTileRefine } = await importEngine(
  "Scene/Cesium3DTileRefine.js",
);
const { default: Cesium3DTilesetBaseTraversal } = await importEngine(
  "Scene/Cesium3DTilesetBaseTraversal.js",
);
const { default: Cesium3DTilesetTraversal } = await importEngine(
  "Scene/Cesium3DTilesetTraversal.js",
);
const { default: GlobeSurfaceTile } = await importEngine(
  "Scene/GlobeSurfaceTile.js",
);
const { default: SceneMode } = await importEngine("Scene/SceneMode.js");
const { _setCesiumWasmForTest, default: WasmLoader } = await importEngine(
  "Scene/WasmLoader.js",
);
// These cases exercise the WebAssembly acceleration paths, which are off unless enabled.
WasmLoader.accelerationEnabled = true;
await importEngine("Scene/WasmHeightmapBridge.js");
const { default: WasmHydroBridge } = await importEngine(
  "Scene/WasmHydroBridge.ts",
);
const { applyCoastalSignedDistanceField, PMTilesWaterAndBathymetryProvider } =
  await importEngine("Scene/WaterClassificationProvider.ts");
const { bundle } = await import(
  pathToFileURL(
    path.join(repoRoot, "Tools/visual-regression/lib/engine-stub-bundler.mjs"),
  ).href
);

const wasmBinaryPath = path.join(
  engineSourceDir,
  "ThirdParty/Workers/cesium_wasm_bg.wasm",
);
const wasmGlue = await importBundledTs("ThirdParty/Workers/cesium_wasm.js");
const wasmExports = wasmGlue.initSync({ module: readFileSync(wasmBinaryPath) });

describe("Horizon 2A — Idle WASM & GPU Accelerator Wiring", () => {
  before(() => {
    _setCesiumWasmForTest(wasmGlue, wasmExports, true);
  });

  after(() => {
    _setCesiumWasmForTest(null);
  });

  it("HeightmapTessellator computes WASM RTC positions matching JS and isolates pooled scratch across calls", () => {
    const width = 17;
    const height = 17;
    const nativeRect = Rectangle.fromDegrees(10.0, 20.0, 10.2, 20.2);
    const radRect = Rectangle.fromDegrees(10.0, 20.0, 10.2, 20.2);
    const centerCarto = Rectangle.center(radRect);
    const relativeToCenter =
      Ellipsoid.WGS84.cartographicToCartesian(centerCarto);

    const heightsA = new Uint8Array(width * height);
    const heightsB = new Uint8Array(width * height);
    for (let i = 0; i < heightsA.length; i++) {
      heightsA[i] = (i * 7) & 255;
      heightsB[i] = 200 - ((i * 3) & 127);
    }

    const baseOpts = {
      heightmap: heightsA,
      width,
      height,
      structure: { heightScale: 2.0, heightOffset: -10.0 },
      nativeRectangle: {
        west: 10.0,
        south: 20.0,
        east: 10.2,
        north: 20.2,
      },
      rectangle: nativeRect,
      skirtHeight: 15.0,
      isGeographic: true,
      relativeToCenter,
      ellipsoid: Ellipsoid.WGS84,
      _wasmThresholdOverride: 64,
    };

    const jsResult = HeightmapTessellator.computeVertices({
      ...baseOpts,
      _wasmThresholdOverride: 1_000_000,
    });

    const wasmResult = HeightmapTessellator.computeVertices(baseOpts);
    const snapshotFirst = wasmResult.vertices.slice();

    assert.equal(wasmResult.vertices.length, jsResult.vertices.length);
    assert.equal(wasmResult.encoding.stride, jsResult.encoding.stride);
    assert.equal(wasmResult.minimumHeight, jsResult.minimumHeight);
    assert.equal(wasmResult.maximumHeight, jsResult.maximumHeight);

    let maxDelta = 0;
    for (let i = 0; i < wasmResult.vertices.length; i++) {
      const d = Math.abs(wasmResult.vertices[i] - jsResult.vertices[i]);
      if (d > maxDelta) {
        maxDelta = d;
      }
    }
    assert.ok(
      maxDelta < 0.05,
      `Expected HeightmapTessellator WASM RTC parity < 0.05, got ${maxDelta}`,
    );

    // Run a second computeVertices call to verify pooled Cartesian3/2 objects
    // do not alias the previously returned Float32Array vertex buffer.
    HeightmapTessellator.computeVertices({
      ...baseOpts,
      heightmap: heightsB,
      skirtHeight: 0.0,
    });
    assert.deepEqual(wasmResult.vertices, snapshotFirst);
  });

  it("QuantizedMeshTerrainData builds 16x16 CSR post-createMesh and sampleTerrain uses interpolateHeightsBatch", async () => {
    const gridN = 20;
    const vCount = gridN * gridN;
    const uq = new Uint16Array(vCount);
    const vq = new Uint16Array(vCount);
    const hq = new Uint16Array(vCount);
    const minH = 100.0;
    const maxH = 500.0;
    for (let y = 0; y < gridN; y++) {
      for (let x = 0; x < gridN; x++) {
        const idx = y * gridN + x;
        const uNorm = x / (gridN - 1);
        const vNorm = y / (gridN - 1);
        uq[idx] = Math.round(uNorm * 32767);
        vq[idx] = Math.round(vNorm * 32767);
        hq[idx] = Math.round((0.6 * uNorm + 0.4 * vNorm) * 32767);
      }
    }
    const indices = [];
    for (let y = 0; y < gridN - 1; y++) {
      for (let x = 0; x < gridN - 1; x++) {
        const a = y * gridN + x;
        const b = a + 1;
        const c = a + gridN;
        const d = c + 1;
        indices.push(a, b, c, b, d, c);
      }
    }
    const quantizedVertices = new Uint16Array(vCount * 3);
    quantizedVertices.set(uq, 0);
    quantizedVertices.set(vq, vCount);
    quantizedVertices.set(hq, vCount * 2);

    const tilingScheme = new GeographicTilingScheme();
    const rect = tilingScheme.tileXYToRectangle(0, 0, 0);
    const horizonPoint = Cartesian3.fromDegrees(0, 0, 500000);
    const qm = new QuantizedMeshTerrainData({
      quantizedVertices,
      indices: new Uint16Array(indices),
      minimumHeight: minH,
      maximumHeight: maxH,
      boundingSphere: {
        center: Cartesian3.fromDegrees(-90, 0, 0),
        radius: 6500000,
      },
      orientedBoundingBox: undefined,
      horizonOcclusionPoint: horizonPoint,
      westIndices: [0],
      southIndices: [0],
      eastIndices: [gridN - 1],
      northIndices: [vCount - 1],
      westSkirtHeight: 10,
      southSkirtHeight: 10,
      eastSkirtHeight: 10,
      northSkirtHeight: 10,
      childTileMask: 0,
    });

    const sampleLons = new Float64Array(20);
    const sampleLats = new Float64Array(20);
    for (let i = 0; i < 20; i++) {
      const f = (i + 1) / 21;
      sampleLons[i] = rect.west + rect.width * f;
      sampleLats[i] = rect.south + rect.height * (1.0 - f * 0.5);
    }
    const preMeshHeights = qm.interpolateHeightsBatch(
      rect,
      sampleLons,
      sampleLats,
    );

    const origScheduleTask = TaskProcessor.prototype.scheduleTask;
    const origPostMessage = globalThis.postMessage;
    TaskProcessor.prototype.scheduleTask = (parameters) =>
      new Promise((resolve, reject) => {
        globalThis.postMessage = (msg) => {
          if (msg?.error) {
            reject(new Error(msg.error.message ?? String(msg.error)));
          } else {
            resolve(msg.result);
          }
        };
        void workerOnMessage({
          data: { id: 0, parameters, canTransferArrayBuffer: false },
        });
      });
    try {
      await qm.createMesh({ tilingScheme, x: 0, y: 0, level: 0 });
    } finally {
      TaskProcessor.prototype.scheduleTask = origScheduleTask;
      globalThis.postMessage = origPostMessage;
    }
    assert.equal(qm._uValues, undefined);
    assert.ok(qm._mesh);

    const postMeshHeights = qm.interpolateHeightsBatch(
      rect,
      sampleLons,
      sampleLats,
    );
    assert.ok(qm._meshHeightGridSource?._heightGrid16x16);

    for (let i = 0; i < 20; i++) {
      assert.ok(
        Number.isFinite(postMeshHeights[i]),
        `Expected finite post-mesh height at ${i}`,
      );
      assert.ok(
        Math.abs(postMeshHeights[i] - preMeshHeights[i]) < 0.05,
        `Post-mesh CSR parity drift at ${i}: ${postMeshHeights[i]} vs ${preMeshHeights[i]}`,
      );
    }

    // Verify sampleTerrain takes the batch path (>= 16 positions) instead of scalar loop.
    let batchCalls = 0;
    let scalarCalls = 0;
    const origBatch = qm.interpolateHeightsBatch.bind(qm);
    qm.interpolateHeightsBatch = (r, lons, lats) => {
      batchCalls++;
      return origBatch(r, lons, lats);
    };
    const origScalar = qm.interpolateHeight.bind(qm);
    qm.interpolateHeight = (r, lon, lat) => {
      scalarCalls++;
      return origScalar(r, lon, lat);
    };

    const cartos = Array.from(
      { length: 20 },
      (...args) =>
        new Cartographic(sampleLons[args[1]], sampleLats[args[1]], 0),
    );
    const mockProvider = {
      ready: true,
      tilingScheme,
      getTileDataAvailable: () => true,
      getLevelMaximumGeometricError: () => 1,
      requestTileGeometry: () => Promise.resolve(qm),
    };
    await sampleTerrain(mockProvider, 0, cartos);
    assert.equal(batchCalls, 1);
    assert.equal(scalarCalls, 0);
    for (let i = 0; i < 20; i++) {
      assert.ok(Math.abs(cartos[i].height - postMeshHeights[i]) < 1e-9);
    }
  });

  it("WasmHydroBridge relaxes relaxed-SIMD gate and drives coastline EDT, bathymetry slope, and fixed-point upsample", async () => {
    const hydroSource = readFileSync(
      path.join(engineSourceDir, "Scene/WasmHydroBridge.ts"),
      "utf8",
    );
    assert.equal(hydroSource.includes("checkRelaxedSIMDSupport"), false);

    const origSimd = WasmFeatureDetection.checkSIMDSupport;
    const origRelaxed = WasmFeatureDetection.checkRelaxedSIMDSupport;
    try {
      WasmFeatureDetection.checkSIMDSupport = () => true;
      WasmFeatureDetection.checkRelaxedSIMDSupport = () => false;
      const bridge = new WasmHydroBridge();
      const loaded = await bridge.loadWasm();
      assert.equal(loaded, true);
      assert.equal(bridge.wasmReady, true);
    } finally {
      WasmFeatureDetection.checkSIMDSupport = origSimd;
      WasmFeatureDetection.checkRelaxedSIMDSupport = origRelaxed;
    }

    // Coastal EDT SDF with real WasmHydroBridge
    const size = 64;
    const maskJs = new Uint8Array(size * size);
    const maskWasm = new Uint8Array(size * size);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const val = x >= 32 ? 255 : 0;
        maskJs[y * size + x] = val;
        maskWasm[y * size + x] = val;
      }
    }
    const hydroBridge = new WasmHydroBridge();
    let edtCalls = 0;
    const origEdt = hydroBridge.computeEdt2dSdf.bind(hydroBridge);
    hydroBridge.computeEdt2dSdf = (cov, w, h, r) => {
      edtCalls++;
      return origEdt(cov, w, h, r);
    };

    applyCoastalSignedDistanceField(maskJs, size, 4);
    applyCoastalSignedDistanceField(maskWasm, size, 4, hydroBridge);
    assert.equal(edtCalls, 1);
    assert.equal(maskWasm[32 * size + 5], 0);
    assert.equal(maskWasm[32 * size + 58], 255);
    assert.ok(
      maskWasm[32 * size + 31] > 0 && maskWasm[32 * size + 31] <= 128,
      `Expected land-side coastline transition, got ${maskWasm[32 * size + 31]}`,
    );
    assert.ok(
      maskWasm[32 * size + 32] >= 128 && maskWasm[32 * size + 32] < 255,
      `Expected water-side coastline transition, got ${maskWasm[32 * size + 32]}`,
    );

    // Bathymetry central-difference slope parity: WASM vs JS fallback
    const bw = 16;
    const bh = 16;
    const depths = new Float32Array(bw * bh);
    for (let y = 0; y < bh; y++) {
      for (let x = 0; x < bw; x++) {
        depths[y * bw + x] = 0.5 + x * 1.4 + y * 0.6;
      }
    }
    const pmProvider = new PMTilesWaterAndBathymetryProvider();
    _setCesiumWasmForTest(wasmGlue, wasmExports, true);
    const slopeWasm = pmProvider.computeBathymetrySlopeRgba(
      depths,
      bw,
      bh,
      10.0,
      10.0,
    );
    _setCesiumWasmForTest(null);
    const slopeJs = pmProvider.computeBathymetrySlopeRgba(
      depths,
      bw,
      bh,
      10.0,
      10.0,
    );
    _setCesiumWasmForTest(wasmGlue, wasmExports, true);

    assert.equal(slopeWasm.length, bw * bh * 4);
    for (let i = 0; i < slopeWasm.length; i++) {
      assert.ok(
        Math.abs(slopeWasm[i] - slopeJs[i]) <= 1,
        `Bathymetry RGBA byte ${i} mismatch: ${slopeWasm[i]} vs ${slopeJs[i]}`,
      );
    }

    // GlobeSurfaceTile fixed-point ancestor upsample parity vs float bilinear
    const srcRect = { west: 0.0, south: 0.0, east: 1.0, north: 1.0 };
    const tileRect = { west: 0.25, south: 0.25, east: 0.75, north: 0.75 };
    const parentN = 16;
    const childSize = 32;
    const parentMask = new Uint8Array(parentN * parentN);
    for (let i = 0; i < parentMask.length; i++) {
      parentMask[i] = (i * 19 + 7) & 255;
    }
    const upsampled = GlobeSurfaceTile._upsampleAncestorWaterMask(
      parentMask,
      srcRect,
      tileRect,
      childSize,
    );
    const dLon = (tileRect.east - tileRect.west) / childSize;
    const dLat = (tileRect.north - tileRect.south) / childSize;
    for (let r = 0; r < childSize; r++) {
      const lat = tileRect.north - (r + 0.5) * dLat;
      const fy = Math.min(
        Math.max(((srcRect.north - lat) / 1.0) * parentN - 0.5, 0),
        parentN - 1,
      );
      const y0 = Math.floor(fy);
      const y1 = Math.min(y0 + 1, parentN - 1);
      const wy = fy - y0;
      for (let c = 0; c < childSize; c++) {
        const lon = tileRect.west + (c + 0.5) * dLon;
        const fx = Math.min(
          Math.max(((lon - srcRect.west) / 1.0) * parentN - 0.5, 0),
          parentN - 1,
        );
        const x0 = Math.floor(fx);
        const x1 = Math.min(x0 + 1, parentN - 1);
        const wx = fx - x0;
        const north =
          parentMask[y0 * parentN + x0] * (1 - wx) +
          parentMask[y0 * parentN + x1] * wx;
        const south =
          parentMask[y1 * parentN + x0] * (1 - wx) +
          parentMask[y1 * parentN + x1] * wx;
        const ref = Math.round(north * (1 - wy) + south * wy);
        assert.ok(
          Math.abs(upsampled[r * childSize + c] - ref) <= 1,
          `Upsample mismatch at (${r},${c}): ${upsampled[r * childSize + c]} vs ${ref}`,
        );
      }
    }
  });

  it("Cesium3DTilesetBaseTraversal OBB pre-culls offscreen children and WebGPUContext manages getMeshletClusterCuller()", async () => {
    const camPos = new Cartesian3(0, 0, 0);
    // Box [-50, 50] x [-50, 50] x [-200, -10]
    const planes = [
      { x: 1, y: 0, z: 0, w: 50 },
      { x: -1, y: 0, z: 0, w: 50 },
      { x: 0, y: 1, z: 0, w: 50 },
      { x: 0, y: -1, z: 0, w: 50 },
      { x: 0, y: 0, z: -1, w: -10 },
      { x: 0, y: 0, z: 1, w: 200 },
    ];
    const makeChild = (x, y, z) => {
      const child = {
        _updatedVisibilityFrame: 0,
        _viewerRequestVolume: undefined,
        _visibilityPlaneMask: 0,
        _visible: true,
        _inRequestVolume: true,
        _distanceToCamera: 0,
        _screenSpaceError: 0,
        _foveatedFactor: 0,
        _wasMinPriorityChild: false,
        _priorityHolder: undefined,
        _shouldSelect: false,
        _finalResolution: true,
        hasRenderableContent: false,
        contentAvailable: false,
        geometricError: 10,
        boundingSphere: { radius: 2 },
        _boundingVolume: {
          boundingSphere: { radius: 2 },
          _orientedBoundingBox: {
            center: new Cartesian3(x, y, z),
            halfAxes: Matrix3.fromUniformScale(1.0, new Matrix3()),
          },
        },
        updateTransform() {},
        get isVisible() {
          return this._visible;
        },
      };
      return child;
    };

    const children = [];
    for (let i = 0; i < 16; i++) {
      children.push(
        i < 8 ? makeChild(0, 0, -50 - i * 5) : makeChild(500 + i * 10, 0, -50),
      );
    }
    const tileset = {
      _wasmObbCullThreshold: 8,
      _updatedVisibilityFrame: 1,
      loadSiblings: false,
      dynamicScreenSpaceError: false,
      clippingPlanes: undefined,
      clippingPolygons: undefined,
    };
    children.forEach((c) => {
      c.tileset = tileset;
    });
    const parentTile = {
      refine: Cesium3DTileRefine.ADD,
      hasRenderableContent: false,
      computedTransform: Matrix4.IDENTITY,
      tileset,
      children,
      _foveatedFactor: 0,
    };
    const frameState = {
      mode: SceneMode.SCENE3D,
      cullingVolume: { planes },
      camera: {
        positionWC: camPos,
        position: camPos,
        frustum: { sseDenominator: 1.0 },
      },
      context: { drawingBufferHeight: 720 },
    };

    const origUpdateTile = Cesium3DTilesetTraversal.updateTile;
    const origSort = Cesium3DTilesetTraversal.sortChildrenByDistanceToCamera;
    let updateTileCalls = 0;
    try {
      Cesium3DTilesetTraversal.updateTile = (tile) => {
        updateTileCalls++;
        tile._visibilityPlaneMask =
          tile._boundingVolume._orientedBoundingBox.center.x > 100
            ? CullingVolume.MASK_OUTSIDE
            : CullingVolume.MASK_INSIDE;
        tile._visible =
          tile._visibilityPlaneMask !== CullingVolume.MASK_OUTSIDE;
        tile._distanceToCamera = tile._visible ? 50 : Number.POSITIVE_INFINITY;
        tile._updatedVisibilityFrame = tileset._updatedVisibilityFrame;
      };
      Cesium3DTilesetTraversal.sortChildrenByDistanceToCamera = (a, b) =>
        a._distanceToCamera - b._distanceToCamera;

      const stack = [];
      Cesium3DTilesetBaseTraversal._updateAndPushChildren(
        parentTile,
        stack,
        frameState,
      );
      assert.equal(updateTileCalls, 8);
      assert.equal(stack.length, 8);
      for (const c of children.slice(8)) {
        assert.equal(c._visibilityPlaneMask, CullingVolume.MASK_OUTSIDE);
        assert.equal(c._visible, false);
      }

      // loadSiblings = true must bypass OBB pre-cull skipping
      updateTileCalls = 0;
      tileset._updatedVisibilityFrame = 2;
      tileset.loadSiblings = true;
      const stackAll = [];
      Cesium3DTilesetBaseTraversal._updateAndPushChildren(
        parentTile,
        stackAll,
        frameState,
      );
      assert.equal(updateTileCalls, 16);
    } finally {
      Cesium3DTilesetTraversal.updateTile = origUpdateTile;
      Cesium3DTilesetTraversal.sortChildrenByDistanceToCamera = origSort;
    }

    // WebGPUContext.getMeshletClusterCuller() lifecycle & invalidation
    const contextPath = path.join(
      engineSourceDir,
      "Renderer/WebGPU/WebGPUContext.ts",
    );
    const { WebGPUContext } = await bundle({
      path: contextPath,
      source: readFileSync(contextPath, "utf8").replace(/\r\n/g, "\n"),
      real: ["WebGPUMeshletClusterCuller.ts", "WebGPUResourceCacheRegistry.ts"],
    });
    const fake = createFakeGpuDevice();
    const { WebGPUResourceCacheRegistry } = await importBundledTs(
      "Renderer/WebGPU/WebGPUResourceCacheRegistry.ts",
    );
    const host = Object.create(WebGPUContext.prototype);
    const registry = new WebGPUResourceCacheRegistry(() => "horizon2a-test");
    const noop = { clear: () => {}, reset: () => {}, destroy: () => {} };
    Object.assign(host, {
      _isDestroyed: false,
      _device: fake.device,
      _meshletClusterCuller: null,
      _pendingTextureMipJobs: [],
      _cacheRegistry: registry,
      _shaderCache: noop,
      _textureCache: noop,
      _bufferPool: new Map(),
      _bufferPoolCounts: new Map(),
      _samplerCache: new Map(),
      _bindGroupLayoutCache: new Map(),
      _bindGroupCache: noop,
      _uniformBufferBuckets: new Map(),
      _uniformBufferPool: { length: 0 },
      _deviceInvalidationBus: noop,
      _featureFlags: noop,
      _environmentDemandRegistry: noop,
      _environmentRefreshCoordinator: noop,
      _environmentRefreshScheduler: noop,
      _gpuCullerByFrustum: new Map(),
      _gpuCullerByFrustumInitializing: new Map(),
      _gpuCullerByCascade: new Map(),
      _gpuCullerByCascadeInitializing: new Map(),
      _gl: {
        destroyCompatibilityTextureHandles: () => {},
        destroyCompatibilityBufferHandles: () => {},
      },
      _webgpuPipelineCache: noop,
      _webgpuComputePipelineCache: noop,
      _storageBufferPool: null,
      _indirectDrawManager: null,
      _performanceManager: null,
      _renderBundleManager: null,
      _timestampProfiler: null,
      _viewportQuad: null,
      _mipmapGenerator: null,
      _modelCameraArena: null,
      _pointCloudLOD: null,
      _detachPointCloudLOD: () => null,
      _vertexAttribDivisors: [],
      _featureRenderers: new Map(),
      _afterCommandEncoderSubmitCallbacks: [],
      _afterFrameSubmitCallbacks: [],
      _deferredResourceDestroys: [],
      _pendingTextureDestroys: [],
    });
    host._registerResourceCaches();

    const culler1 = host.getMeshletClusterCuller();
    const culler2 = host.getMeshletClusterCuller();
    assert.ok(culler1);
    assert.equal(culler1, culler2);

    // Simulate device-loss cache invalidation
    registry.clearAll();
    const firstParamsBuffer = culler1._paramsBuffer;
    assert.equal(firstParamsBuffer.destroyed, true);

    const culler3 = host.getMeshletClusterCuller();
    assert.ok(culler3);
    assert.notEqual(culler3, culler1);

    // Full teardown
    const thirdParamsBuffer = culler3._paramsBuffer;
    host.destroy();
    assert.equal(thirdParamsBuffer.destroyed, true);
    assert.equal(host.getMeshletClusterCuller(), null);
  });
});
