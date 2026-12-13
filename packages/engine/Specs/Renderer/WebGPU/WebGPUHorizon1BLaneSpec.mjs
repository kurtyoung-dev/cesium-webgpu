import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ensureWave11HooksRegistered,
  importBundledTs,
  importEngine,
} from "./wave11SpecHarness.mjs";

ensureWave11HooksRegistered();

const { default: Event } = await importEngine("Core/Event.js");
const { default: AssociativeArray } = await importEngine(
  "Core/AssociativeArray.js",
);
const { default: MetadataComponentType } = await importEngine(
  "Scene/MetadataComponentType.js",
);
const { default: Buffer } = await importEngine("Renderer/Buffer.js");
const { default: BufferUsage } = await importEngine("Renderer/BufferUsage.js");
const { default: IndexDatatype } = await importEngine("Core/IndexDatatype.js");
const { default: Imagery } = await importEngine("Scene/Imagery.js");
const { default: SceneOctree } = await importEngine("Scene/SceneOctree.js");
const { default: CloudVolumetrics } = await importEngine(
  "Scene/CloudVolumetrics.js",
);
const { installCloudRegionalControls } = await importBundledTs(
  "Scene/CloudRegionalControls.ts",
);
const { installCloudSpatialProxyControls } = await importBundledTs(
  "Scene/CloudSpatialProxyControls.ts",
);
const { default: WebGPUModelPipelineCache } = await importBundledTs(
  "Renderer/WebGPU/WebGPUModelPipelineCache.ts",
);

describe("Horizon 1B: Hot-Path V8 Modernization & Descriptor Hoisting", () => {
  it("1. Event.raiseEvent dispatches 0..6 args accurately with scope, re-entrant unsubscribe, and throw safety", () => {
    const ev = new Event();
    const calls = [];
    const scope = { tag: "S" };
    ev.addEventListener(function (...args) {
      calls.push([this?.tag, ...args]);
    }, scope);

    ev.raiseEvent();
    ev.raiseEvent(1);
    ev.raiseEvent(1, 2);
    ev.raiseEvent(1, 2, 3);
    ev.raiseEvent(1, 2, 3, 4);
    ev.raiseEvent(1, 2, 3, 4, 5, 6);

    assert.deepEqual(calls, [
      ["S"],
      ["S", 1],
      ["S", 1, 2],
      ["S", 1, 2, 3],
      ["S", 1, 2, 3, 4],
      ["S", 1, 2, 3, 4, 5, 6],
    ]);

    const throwing = new Event();
    const unsub = throwing.addEventListener(() => {
      unsub();
      throw new Error("boom");
    });
    assert.throws(() => throwing.raiseEvent("x"), /boom/);
    assert.equal(throwing.numberOfListeners, 0);
  });

  it("2. MetadataComponentType.getDataViewAccessors handles all 10 numeric/BigInt types via switch", () => {
    const ab = new ArrayBuffer(16);
    const view = new DataView(ab);
    for (const [ct, sample] of [
      [MetadataComponentType.UINT8, 250],
      [MetadataComponentType.INT8, -42],
      [MetadataComponentType.UINT16, 60000],
      [MetadataComponentType.INT16, -12345],
      [MetadataComponentType.UINT32, 3000000000],
      [MetadataComponentType.INT32, -200000000],
      [MetadataComponentType.FLOAT32, 3.5],
      [MetadataComponentType.FLOAT64, 1.25],
      [MetadataComponentType.UINT64, 9007199254740993n],
      [MetadataComponentType.INT64, -9007199254740993n],
    ]) {
      const acc = MetadataComponentType.getDataViewAccessors(view, ct);
      assert.ok(acc);
      acc.set(0, sample);
      assert.equal(acc.get(0), sample);
    }
    assert.equal(
      MetadataComponentType.getDataViewAccessors(view, "INVALID"),
      undefined,
    );
  });

  it("3. Buffer.createIndexBuffer exposes prototype getters and Imagery/SceneOctree pre-initialize constructor keys", () => {
    const mockContext = {
      _webgl2: true,
      _gl: {
        createBuffer: () => ({}),
        bindBuffer() {},
        bufferData() {},
      },
    };
    const ib = Buffer.createIndexBuffer({
      context: mockContext,
      sizeInBytes: 12,
      usage: BufferUsage.STATIC_DRAW,
      indexDatatype: IndexDatatype.UNSIGNED_SHORT,
    });
    assert.equal(ib.indexDatatype, IndexDatatype.UNSIGNED_SHORT);
    assert.equal(ib.bytesPerIndex, 2);
    assert.equal(ib.numberOfIndices, 6);
    assert.equal(Object.hasOwn(ib, "indexDatatype"), false);

    const img = new Imagery(
      {
        ready: false,
        getImageryFromCache: () => undefined,
      },
      0,
      0,
      1,
      undefined,
    );
    for (const key of [
      "parent",
      "_webgpuTextureCacheCleanup",
      "_webgpuContext",
      "_webgpuReprojectedTexture",
      "_webgpuMercatorTexture",
    ]) {
      assert.equal(Object.hasOwn(img, key), true, `Missing Imagery.${key}`);
    }

    const octree = new SceneOctree();
    for (const key of [
      "_commandSetRevisionState",
      "_lastBuiltCommandSetRevision",
      "_lastBuildResult",
      "_lastBuiltRootHalfExtent",
      "_lastBuiltMaxDepth",
      "_lastBuiltMaxCommandsPerNode",
    ]) {
      assert.equal(
        Object.hasOwn(octree, key),
        true,
        `Missing SceneOctree.${key}`,
      );
    }
  });

  it("4. AssociativeArray Map backing preserves string/number key aliasing, live values array, remove, and removeAll", () => {
    const aa = new AssociativeArray();
    aa.set(1, "one");
    assert.equal(aa.contains("1"), true);
    assert.equal(aa.get("1"), "one");
    aa.set("2", "two");
    aa.set(1, "ONE");
    assert.equal(aa.length, 2);
    assert.deepEqual(aa.values, ["two", "ONE"]);
    assert.equal(aa.remove(1), true);
    assert.equal(aa.contains(1), false);
    assert.deepEqual(aa.values, ["two"]);
    assert.equal(aa.remove(undefined), false);
    aa.removeAll();
    assert.equal(aa.length, 0);
    assert.equal(aa.get("2"), undefined);
  });

  it("5. CloudVolumetrics, CloudRegionalControls, and CloudSpatialProxyControls preserve own-enumerable spread and prototype descriptors", () => {
    const cv1 = new CloudVolumetrics({
      cloudProgressiveStartup: true,
      cloudWeatherSeed: 7,
      cloudWeatherTransitionSeconds: 45,
      experimental: { cloudOwnedMaterialClock: true, cloudSpatialHlod: true },
    });
    const cv2 = new CloudVolumetrics();
    assert.equal(cv1.cloudProgressiveStartup, true);
    assert.equal(cv2.cloudProgressiveStartup, false);
    assert.equal(cv1.cloudWeatherSeed, 7);
    assert.equal(cv2.cloudWeatherSeed, 1);

    const spread = { ...cv1 };
    assert.equal(spread.cloudProgressiveStartup, true);
    assert.equal(spread.cloudWeatherSeed, 7);
    assert.equal(spread.cloudWeatherTransitionSeconds, 45);
    assert.equal(cv1.experimental.cloudOwnedMaterialClock, true);
    assert.equal(cv2.experimental.cloudOwnedMaterialClock, false);
    assert.equal({ ...cv1.experimental }.cloudSpatialHlod, true);

    const regA = installCloudRegionalControls(
      {},
      { cloudRegionalCoverage: true, cloudFormationTopRelief: 0.4 },
    );
    const regB = installCloudRegionalControls({});
    assert.equal(regA.cloudRegionalCoverage, true);
    assert.equal(regB.cloudRegionalCoverage, false);
    assert.equal({ ...regA }.cloudFormationTopRelief, 0.4);
    assert.throws(() => {
      regA.cloudFormationTopRelief = 2.0;
    }, /between 0 and 1/);

    const spA = installCloudSpatialProxyControls(
      {},
      { cloudSpatialProxyWidth: 512 },
    );
    const spB = installCloudSpatialProxyControls({});
    assert.equal(spA.cloudSpatialProxyWidth, 512);
    assert.equal(spB.cloudSpatialProxyWidth, 256);
    assert.equal({ ...spA }.cloudSpatialProxyWidth, 512);

    // WebGPUModelPipelineCache prototype methods remain non-enumerable prototype members
    assert.equal(
      typeof WebGPUModelPipelineCache.prototype.maybeUpdateForLogDepth,
      "function",
    );
    assert.equal(
      typeof WebGPUModelPipelineCache.prototype.getVelocityPipeline,
      "function",
    );
  });
});
