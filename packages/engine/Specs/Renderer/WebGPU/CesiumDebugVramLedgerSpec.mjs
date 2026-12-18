// @purpose CesiumDebug.vramBudgetReport() reports the bytes the renderers already count: a stub scene whose clouds,
// shadows, terrain counter sink, 3D Tilesets and sky box carry known byte counts reads those numbers back line by line,
// a pool with no counter reads "not counted" and never 0, the total sums only measured lines, and a WebGL context is
// reported as webgl2.
// @status ACTIVE
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

const MiB = 1024 * 1024;
const ledgerModule = await import(
  new URL("../../../Source/Scene/CesiumDebugVramLedger.js", import.meta.url)
);
const subsystemsModule = await import(
  new URL("../../../Source/Scene/CesiumDebugSubsystems.js", import.meta.url)
);
const { collectVramLedger } = ledgerModule;

function collection(items) {
  return { length: items.length, get: (i) => items[i] };
}

function tileset(bytes) {
  return { totalMemoryUsageInBytes: bytes, cacheBytes: 512 * MiB };
}

function webgpuScene(statistics, extra = {}) {
  return {
    _context: {
      isWebGPU: true,
      drawingBufferWidth: 1280,
      drawingBufferHeight: 720,
      getRendererStatistics: () => statistics,
    },
    ...extra,
  };
}

const measuredLines = (report) =>
  Object.entries(report).filter(
    ([key, value]) =>
      key.endsWith("MB") &&
      key !== "totalEstimatedMB" &&
      typeof value === "number",
  );

afterEach(() => {
  delete globalThis.__webgpuGlobeLogicalCounters;
});

describe("CesiumDebug VRAM ledger", () => {
  it("reads back the byte counts the renderers already hold", () => {
    globalThis.__webgpuGlobeLogicalCounters = { tileBufferLiveBytes: 7 * MiB };
    const scene = webgpuScene(
      {
        volumetricClouds: {
          weather: { liveBytes: 3 * MiB },
          reconstruction: { attachments: { liveBytes: 5 * MiB } },
        },
        csmShadows: { enabled: true, cascadeCount: 4, resolution: 1024 },
      },
      {
        primitives: collection([
          tileset(11 * MiB),
          { show: true },
          collection([
            tileset(13 * MiB),
            { totalMemoryUsageInBytes: 99 * MiB },
          ]),
        ]),
        skyBox: { estimatedVramBytes: 96 * MiB },
      },
    );
    const report = collectVramLedger(scene);
    assert.equal(report.backend, "webgpu");
    assert.equal(report.cloudWeatherMB, 3, "cloud weather bytes are reported");
    assert.equal(
      report.cloudAttachmentsMB,
      5,
      "cloud attachment bytes are reported",
    );
    assert.equal(
      report.shadowMB,
      16,
      "shadow bytes follow cascade count and resolution",
    );
    assert.equal(
      report.terrainTileBuffersMB,
      7,
      "terrain tile buffer bytes are reported",
    );
    assert.equal(
      report.tilesetsMB,
      24,
      "tileset bytes are summed through nested collections",
    );
    assert.equal(
      report.tilesetCount,
      2,
      "a primitive without cacheBytes is not a tileset",
    );
    assert.equal(report.skyBoxMB, 96, "sky box bytes are reported");
    assert.ok(
      report.estimated.includes("skyBoxMB"),
      "the sky box is marked estimated",
    );
  });

  it("reads the frame graph's pool bytes, else estimates them per texture", () => {
    const ledgerFor = (frameGraphStatistics) =>
      collectVramLedger(
        webgpuScene(
          {},
          {
            _postProcess: {
              getFrameGraphStatistics: () => frameGraphStatistics,
            },
          },
        ),
      );
    const sceneFbBytes = 1280 * 720 * 16;
    const summed = ledgerFor({
      poolAllocatedTextures: 3,
      poolAllocatedBytesApprox: 5 * MiB,
    });
    assert.equal(
      summed.frameGraphPoolMB,
      5,
      "the frame graph's pool bytes are reported",
    );
    assert.equal(summed.totalEstimatedBytes, sceneFbBytes + 5 * MiB);
    assert.ok(
      summed.estimated.includes("frameGraphPoolMB"),
      "the frame graph's byte sum is an approximation, so the line is estimated",
    );
    const perTexture = ledgerFor({ poolAllocatedTextures: 2 });
    assert.equal(
      perTexture.totalEstimatedBytes,
      sceneFbBytes + 2 * 1280 * 720 * 8,
      "each pooled texture is one 8-byte drawing-buffer target",
    );
    assert.ok(perTexture.estimated.includes("frameGraphPoolMB"));
  });

  it("prints not counted, never 0, for a pool with no counter", () => {
    const report = collectVramLedger(
      webgpuScene({}, { primitives: collection([]), skyBox: {} }),
    );
    for (const key of [
      "cloudWeatherMB",
      "cloudAttachmentsMB",
      "volumetricFogMB",
      "oceanMB",
      "shadowMB",
      "terrainTileBuffersMB",
      "imageryMB",
      "skyBoxMB",
      "gBufferMB",
      "frameGraphPoolMB",
    ]) {
      assert.equal(report[key], "not counted", `${key} says not counted`);
      assert.ok(
        report.notCounted.includes(key),
        `${key} is listed in notCounted`,
      );
    }
    for (const key of report.notCounted) {
      assert.notEqual(report[key], 0, `${key} is not shown as 0`);
    }
    assert.equal(report.tilesetsMB, 0, "no tileset is a measured 0");
  });

  it("totals only the lines it measured", () => {
    globalThis.__webgpuGlobeLogicalCounters = { tileBufferLiveBytes: 2 * MiB };
    const report = collectVramLedger(
      webgpuScene(
        { volumetricFog: { dimensions: { width: 16, height: 16, depth: 16 } } },
        {
          primitives: collection([tileset(MiB)]),
          skyBox: { estimatedVramBytes: MiB },
        },
      ),
    );
    const sumMB = measuredLines(report).reduce(
      (sum, [, value]) => sum + value,
      0,
    );
    assert.ok(
      Math.abs(report.totalEstimatedMB - sumMB) < 0.05,
      `total ${report.totalEstimatedMB} equals the measured lines ${sumMB}`,
    );
    assert.ok(
      report.estimated.includes("volumetricFogMB"),
      "fog is marked estimated",
    );
  });

  it("reports a WebGL context as webgl2 and keeps the backend-agnostic lines", () => {
    globalThis.__webgpuGlobeLogicalCounters = { tileBufferLiveBytes: 7 * MiB };
    const report = collectVramLedger({
      _context: {
        isWebGPU: false,
        drawingBufferWidth: 800,
        drawingBufferHeight: 600,
        getRendererStatistics: () => ({}),
      },
      primitives: collection([tileset(4 * MiB)]),
      skyBox: { estimatedVramBytes: 6 * MiB },
    });
    assert.equal(
      report.backend,
      "webgl2",
      "a WebGL context is reported as webgl2",
    );
    assert.equal(report.tilesetsMB, 4, "tilesets are counted on WebGL");
    assert.equal(report.skyBoxMB, 6, "the sky box is counted on WebGL");
    assert.equal(
      report.terrainTileBuffersMB,
      "not counted",
      "the WebGPU terrain sink is not read on WebGL",
    );
    assert.equal(
      report.globeDepthMB,
      "not counted",
      "WebGL render targets without a source are not counted",
    );
  });

  it("is what CesiumDebug.vramBudgetReport() returns", () => {
    const scene = webgpuScene(
      { volumetricClouds: { weather: { liveBytes: 3 * MiB } } },
      {
        primitives: collection([tileset(2 * MiB)]),
        skyBox: { estimatedVramBytes: MiB },
      },
    );
    const table = console.table;
    console.table = () => {};
    try {
      const commands =
        subsystemsModule.createCesiumDebugSubsystemCommands(scene);
      assert.deepEqual(
        commands.vramBudgetReport(),
        collectVramLedger(scene),
        "the debug command returns the ledger",
      );
    } finally {
      console.table = table;
    }
  });
});
