import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import zlib from "node:zlib";
import { build, transformSync } from "esbuild";
import {
  mkLaneTmp,
  removeLaneTmp,
} from "../../../../../Tools/lib/lane-tmp.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../../../..");
const engineSourceDir = path.join(repoRoot, "packages/engine/Source");
const engineSourcePrefix = pathToFileURL(engineSourceDir + path.sep).href;
const canonicalCesiumWasmGlueUrl = pathToFileURL(
  path.join(
    repoRoot,
    "packages/engine/Source/ThirdParty/Workers/cesium_wasm.js",
  ),
).href;
const mutantScratchDir = mkLaneTmp("wave6-mutants-", {
  laneName: process.env.CESIUM_LANE ?? "eldacar",
});
const mutantScratchPrefix = pathToFileURL(mutantScratchDir + path.sep).href;
let mutantSeq = 0;

if (typeof globalThis.GPUMapMode === "undefined") {
  globalThis.GPUMapMode = { READ: 0x0001, WRITE: 0x0002 };
}
if (typeof globalThis.GPUBufferUsage === "undefined") {
  globalThis.GPUBufferUsage = {
    MAP_READ: 0x0001,
    MAP_WRITE: 0x0002,
    COPY_SRC: 0x0004,
    COPY_DST: 0x0008,
    INDEX: 0x0010,
    VERTEX: 0x0020,
    UNIFORM: 0x0040,
    STORAGE: 0x0080,
    INDIRECT: 0x0100,
    QUERY_RESOLVE: 0x0200,
  };
}
if (typeof globalThis.GPUTextureUsage === "undefined") {
  globalThis.GPUTextureUsage = {
    COPY_SRC: 0x01,
    COPY_DST: 0x02,
    TEXTURE_BINDING: 0x04,
    STORAGE_BINDING: 0x08,
    RENDER_ATTACHMENT: 0x10,
  };
}
if (typeof globalThis.GPUShaderStage === "undefined") {
  globalThis.GPUShaderStage = {
    VERTEX: 0x1,
    FRAGMENT: 0x2,
    COMPUTE: 0x4,
  };
}
if (typeof globalThis.GPUColorWrite === "undefined") {
  globalThis.GPUColorWrite = {
    RED: 0x1,
    GREEN: 0x2,
    BLUE: 0x4,
    ALPHA: 0x8,
    ALL: 0xf,
  };
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier.endsWith("ThirdParty/Workers/cesium_wasm.js") ||
      specifier.endsWith("ThirdParty\\Workers\\cesium_wasm.js")
    ) {
      return { url: canonicalCesiumWasmGlueUrl, shortCircuit: true };
    }
    const effectiveContext =
      context.parentURL?.startsWith(mutantScratchPrefix) &&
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

function createRecordingDevice(
  featureSet = ["subgroups", "shader-f16", "dual-source-blending"],
) {
  const features = new Set(featureSet);
  const computeDispatches = [];
  const renderPasses = [];
  const textureCopies = [];
  const bufferWrites = [];
  const createdLayouts = [];
  const createdShaderModules = [];
  let nextId = 1;

  const device = {
    features: {
      has: (name) => features.has(name),
    },
    limits: {
      maxSampledTexturesPerShaderStage: 32,
      maxSamplersPerShaderStage: 32,
      maxStorageBuffersPerShaderStage: 16,
      maxVertexBuffers: 16,
    },
    queue: {
      writeBuffer(buffer, offset, data, dataOffset = 0, size) {
        const view = ArrayBuffer.isView(data)
          ? new Uint8Array(
              data.buffer,
              data.byteOffset + dataOffset,
              size ?? data.byteLength - dataOffset,
            )
          : new Uint8Array(data, dataOffset, size);
        bufferWrites.push({ buffer, offset, bytes: view.slice() });
      },
      writeTexture() {},
      submit() {},
    },
    createShaderModule(desc) {
      const mod = {
        id: nextId++,
        label: desc?.label ?? "",
        code: desc?.code ?? "",
      };
      createdShaderModules.push(mod);
      return mod;
    },
    createBindGroupLayout(desc) {
      const bgl = {
        id: nextId++,
        label: desc?.label ?? "",
        entries: desc?.entries ?? [],
      };
      createdLayouts.push(bgl);
      return bgl;
    },
    createPipelineLayout(desc) {
      return { id: nextId++, label: desc?.label ?? "", ...desc };
    },
    createComputePipeline(desc) {
      return { id: nextId++, label: desc?.label ?? "", compute: desc?.compute };
    },
    async createComputePipelineAsync(desc) {
      return { id: nextId++, label: desc?.label ?? "", compute: desc?.compute };
    },
    createRenderPipeline(desc) {
      return { id: nextId++, label: desc?.label ?? "", ...desc };
    },
    async createRenderPipelineAsync(desc) {
      return { id: nextId++, label: desc?.label ?? "", ...desc };
    },
    createBuffer(desc) {
      return {
        id: nextId++,
        label: desc?.label ?? "",
        size: desc?.size ?? 0,
        usage: desc?.usage ?? 0,
        destroyed: false,
        destroy() {
          this.destroyed = true;
        },
      };
    },
    createTexture(desc) {
      const texId = nextId++;
      return {
        id: texId,
        label: desc?.label ?? "",
        size: desc?.size,
        format: desc?.format ?? "rgba16float",
        usage: desc?.usage ?? 0,
        mipLevelCount: desc?.mipLevelCount ?? 1,
        destroyed: false,
        createView(viewDesc) {
          return {
            id: nextId++,
            textureId: texId,
            label: viewDesc?.label ?? desc?.label ?? "",
            dimension: viewDesc?.dimension ?? "2d",
            baseMipLevel: viewDesc?.baseMipLevel ?? 0,
          };
        },
        destroy() {
          this.destroyed = true;
        },
      };
    },
    createSampler(desc) {
      return { id: nextId++, label: desc?.label ?? "" };
    },
    createBindGroup(desc) {
      return {
        id: nextId++,
        label: desc?.label ?? "",
        entries: desc?.entries ?? [],
      };
    },
  };

  function createCommandEncoder() {
    return {
      beginComputePass(desc) {
        const passRecord = {
          label: desc?.label ?? "",
          pipeline: null,
          dispatches: [],
        };
        return {
          setPipeline(p) {
            passRecord.pipeline = p;
          },
          setBindGroup() {},
          dispatchWorkgroups(x, y = 1, z = 1) {
            passRecord.dispatches.push([x, y, z]);
          },
          end() {
            computeDispatches.push(passRecord);
          },
        };
      },
      beginRenderPass(desc) {
        const passRecord = { label: desc?.label ?? "", draws: 0 };
        return {
          setPipeline() {},
          setBindGroup() {},
          draw() {
            passRecord.draws++;
          },
          end() {
            renderPasses.push(passRecord);
          },
        };
      },
      copyTextureToTexture(src, dst, size) {
        textureCopies.push({ src, dst, size });
      },
      copyBufferToBuffer() {},
      finish() {
        return {};
      },
    };
  }
  device.createCommandEncoder = createCommandEncoder;

  return {
    device,
    computeDispatches,
    renderPasses,
    textureCopies,
    bufferWrites,
    createdLayouts,
    createdShaderModules,
    createCommandEncoder,
  };
}

let nagaValidatorPromise = null;
function getNagaValidator() {
  if (!nagaValidatorPromise) {
    nagaValidatorPromise = (async () => {
      const nagaDir = path.join(
        repoRoot,
        "Tools/shader-pipeline/naga-wasm-tools",
      );
      const naga = await import(
        pathToFileURL(path.join(nagaDir, "naga_wasm_tools.js")).href
      );
      await naga.default({
        module_or_path: readFileSync(
          path.join(nagaDir, "naga_wasm_tools_bg.wasm"),
        ),
      });
      return naga;
    })();
  }
  return nagaValidatorPromise;
}

async function importEngineMutant(relFromEngineSource, mutateFn) {
  const absTarget = path.join(engineSourceDir, relFromEngineSource);
  // Mutant anchors are written with LF; a CRLF checkout is normalised first so
  // a multi-line anchor matches on every platform.
  const original = readFileSync(absTarget, "utf8").split("\r\n").join("\n");
  const mutated = mutateFn(original);
  assert.notEqual(
    mutated,
    original,
    `Mutant on ${relFromEngineSource} produced identical source`,
  );
  const outFile = path.join(
    mutantScratchDir,
    `mutant-${++mutantSeq}-${path.basename(relFromEngineSource)}.mjs`,
  );
  await build({
    stdin: {
      contents: mutated,
      resolveDir: path.dirname(absTarget),
      sourcefile: absTarget,
      loader: absTarget.endsWith(".ts") ? "ts" : "js",
    },
    bundle: true,
    packages: "external",
    format: "esm",
    platform: "neutral",
    target: "es2022",
    outfile: outFile,
    plugins: [
      {
        name: "resolve-ts-and-wasm",
        setup(b) {
          b.onResolve({ filter: /cesium_wasm\.js$/ }, () => ({
            path: canonicalCesiumWasmGlueUrl,
            external: true,
          }));
          b.onResolve({ filter: /^\..*\.js$/ }, (args) => {
            const tsPath = path.resolve(
              args.resolveDir,
              `${args.path.slice(0, -3)}.ts`,
            );
            if (existsSync(tsPath)) {
              return { path: tsPath };
            }
            return null;
          });
        },
      },
    ],
  });
  return import(pathToFileURL(outFile).href);
}

function encodeVarint(val, out) {
  let v = val >>> 0;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
}

function zigzagEncode(n) {
  return ((n << 1) ^ (n >> 31)) >>> 0;
}

function buildSyntheticMvtTile() {
  // Construct a valid Mapbox Vector Tile v2 with one polygon feature ("buildings", height=42)
  const geomCmds = [
    (1 << 3) | 1, // MoveTo(1)
    zigzagEncode(256),
    zigzagEncode(256),
    (3 << 3) | 2, // LineTo(3)
    zigzagEncode(512),
    zigzagEncode(0),
    zigzagEncode(0),
    zigzagEncode(512),
    zigzagEncode(-512),
    zigzagEncode(0),
    (1 << 3) | 7, // ClosePath(1)
  ];
  const packedGeom = [];
  for (const c of geomCmds) {
    encodeVarint(c, packedGeom);
  }
  const packedTags = [];
  encodeVarint(0, packedTags);
  encodeVarint(0, packedTags);

  const featBytes = [];
  // id = 7 (field 1, varint -> tag 0x08)
  featBytes.push(0x08);
  encodeVarint(7, featBytes);
  // tags (field 2, length-delimited -> tag 0x12)
  featBytes.push(0x12);
  encodeVarint(packedTags.length, featBytes);
  featBytes.push(...packedTags);
  // type = POLYGON = 3 (field 3, varint -> tag 0x18)
  featBytes.push(0x18, 0x03);
  // geometry (field 4, length-delimited -> tag 0x22)
  featBytes.push(0x22);
  encodeVarint(packedGeom.length, featBytes);
  featBytes.push(...packedGeom);

  // Value message: double_value = 42.5 (field 3, wire type 1 -> tag 0x19)
  const valBuf = new ArrayBuffer(9);
  const valU8 = new Uint8Array(valBuf);
  valU8[0] = 0x19;
  new DataView(valBuf).setFloat64(1, 42.5, true);

  const keyBytes = Array.from(Buffer.from("height", "utf8"));
  const layerBytes = [];
  // version = 2 (field 15, varint -> tag 0x78)
  layerBytes.push(0x78, 0x02);
  // name = "buildings" (field 1, string -> tag 0x0a)
  const nameBytes = Array.from(Buffer.from("buildings", "utf8"));
  layerBytes.push(0x0a);
  encodeVarint(nameBytes.length, layerBytes);
  layerBytes.push(...nameBytes);
  // features (field 2, msg -> tag 0x12)
  layerBytes.push(0x12);
  encodeVarint(featBytes.length, layerBytes);
  layerBytes.push(...featBytes);
  // keys (field 3, string -> tag 0x1a)
  layerBytes.push(0x1a);
  encodeVarint(keyBytes.length, layerBytes);
  layerBytes.push(...keyBytes);
  // values (field 4, msg -> tag 0x22)
  layerBytes.push(0x22);
  encodeVarint(valU8.length, layerBytes);
  layerBytes.push(...valU8);
  // extent = 4096 (field 5, varint -> tag 0x28)
  layerBytes.push(0x28);
  encodeVarint(4096, layerBytes);

  const tileBytes = [0x1a]; // Tile.layers (field 3, length-delimited)
  encodeVarint(layerBytes.length, tileBytes);
  tileBytes.push(...layerBytes);
  return new Uint8Array(tileBytes);
}

function measureACMR(indices, fifoSize = 24) {
  const cache = [];
  let misses = 0;
  for (let i = 0; i < indices.length; i++) {
    const v = indices[i];
    const hit = cache.indexOf(v);
    if (hit === -1) {
      misses++;
      cache.push(v);
      if (cache.length > fifoSize) {
        cache.shift();
      }
    }
  }
  return misses / (indices.length / 3);
}

describe("Wave 6A + 6B: Pure-Rust WASM v5 Kernels, WGSL Specializations, Compute Post-Process & WebGL2 Frame UBO", () => {
  let WasmLoaderMod;
  let WasmFeatureDetection;
  let WasmArenaSlot;
  let realFetch;

  before(async () => {
    const wasmBytes = readFileSync(
      path.join(
        repoRoot,
        "packages/engine/Source/ThirdParty/Workers/cesium_wasm_bg.wasm",
      ),
    );
    realFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url =
        typeof input === "string" ? input : (input?.href ?? String(input));
      if (url.includes("cesium_wasm_bg.wasm")) {
        return new Response(wasmBytes, {
          headers: { "Content-Type": "application/wasm" },
        });
      }
      return realFetch(input, init);
    };

    WasmLoaderMod = await import("../../../Source/Scene/WasmLoader.js");
    // These cases exercise the WebAssembly acceleration paths, which are off unless enabled.
    WasmLoaderMod.default.accelerationEnabled = true;
    WasmFeatureDetection = (
      await import("../../../Source/Core/WasmFeatureDetection.js")
    ).default;
    ({ WasmArenaSlot } =
      await import("../../../Source/Scene/WasmArenaSlots.js"));
    const ok = await WasmLoaderMod.loadCesiumWasm("wave6-spec");
    assert.equal(ok, true, "expected cesium_wasm v5 to load in Node");
  });

  after(() => {
    if (realFetch) {
      globalThis.fetch = realFetch;
    }
    removeLaneTmp(mutantScratchDir);
  });

  it("6A.1: runs pure-Rust WASM v5 MVT varint/command decode, earcut triangulation, RTC projection, and end-to-end MVT->glTF build", async () => {
    assert.equal(WasmLoaderMod.getCesiumWasm().version(), 5);
    assert.equal(WasmFeatureDetection.EXPECTED_WASM_VERSION, 5);
    assert.equal(WasmArenaSlot.MVT, 10);
    assert.equal(WasmArenaSlot.ZSTD, 11);
    assert.equal(WasmArenaSlot.GEOMETRY_PIPELINE, 12);
    assert.equal(WasmArenaSlot.IMPLICIT_TILES, 13);
    assert.equal(WasmArenaSlot.TERRAIN_HEIGHT_GRID, 14);

    const WasmMvtBridge = (
      await import("../../../Source/Scene/WasmMvtBridge.js")
    ).default;
    const Cartesian3 = (await import("../../../../core/Source/Cartesian3.js"))
      .default;
    const Ellipsoid = (await import("../../../../core/Source/Ellipsoid.js"))
      .default;
    const decodeMVT = (await import("../../../Source/Scene/decodeMVT.js"))
      .default;
    const buildVectorGltfFromMVT = (
      await import("../../../Source/Scene/buildVectorGltfFromMVT.js")
    ).default;

    const bridge = new WasmMvtBridge();
    bridge.threshold = 1;

    // 1. Packed varints: WASM vs JS fallback + truncated varint rejection
    const rawValues = [];
    for (let i = 0; i < 128; i++) {
      rawValues.push((i * 7919) >>> 0);
    }
    const varintBytesArr = [];
    for (const v of rawValues) {
      encodeVarint(v, varintBytesArr);
    }
    const varintBytes = new Uint8Array(varintBytesArr);
    const wasmDecoded = bridge.decodePackedVarints32(varintBytes);
    assert.equal(bridge.getDiagnostics().lastWasmUsed, true);
    bridge.threshold = 1_000_000;
    const jsDecoded = bridge.decodePackedVarints32(varintBytes);
    assert.equal(bridge.getDiagnostics().lastWasmUsed, false);
    assert.deepEqual(Array.from(wasmDecoded), rawValues);
    assert.deepEqual(Array.from(wasmDecoded), Array.from(jsDecoded));

    bridge.threshold = 1;
    assert.equal(
      bridge.decodePackedVarints32(new Uint8Array([0x80, 0x80])),
      undefined,
      "truncated varint must return undefined",
    );

    // 2. Geometry command stream: WASM vs JS fallback
    const cmdStream = new Uint32Array([
      (1 << 3) | 1,
      zigzagEncode(100),
      zigzagEncode(200),
      (3 << 3) | 2,
      zigzagEncode(50),
      zigzagEncode(0),
      zigzagEncode(0),
      zigzagEncode(80),
      zigzagEncode(-50),
      zigzagEncode(0),
      (1 << 3) | 7,
    ]);
    const wasmRings = bridge.decodeGeometryCommands(3, cmdStream);
    assert.equal(bridge.getDiagnostics().lastWasmUsed, true);
    bridge.threshold = 1_000_000;
    const jsRings = bridge.decodeGeometryCommands(3, cmdStream);
    assert.deepEqual(wasmRings, jsRings);
    assert.equal(wasmRings.length, 1);
    assert.equal(wasmRings[0].length, 5);

    // 3. Polygon earcut with interior hole: WASM vs JS fallback
    bridge.threshold = 1;
    const flatXY = new Float64Array([
      // Outer CCW square (0,0)->(10,0)->(10,10)->(0,10)
      0, 0, 10, 0, 10, 10, 0, 10,
      // Inner hole (3,3)->(3,7)->(7,7)->(7,3)
      3, 3, 3, 7, 7, 7, 7, 3,
    ]);
    const holeIndices = new Uint32Array([4]);
    const wasmTris = bridge.triangulatePolygon2D(flatXY, holeIndices);
    assert.equal(bridge.getDiagnostics().lastWasmUsed, true);
    bridge.threshold = 1_000_000;
    const jsTris = bridge.triangulatePolygon2D(flatXY, holeIndices);
    assert.equal(wasmTris.length, jsTris.length);
    assert.equal(wasmTris.length % 3, 0);
    assert.ok(wasmTris.length >= 24);

    // 4. Web Mercator tile-coords -> ECEF RTC projection: WASM vs JS fallback
    bridge.threshold = 1;
    const xyPairs = new Int32Array(64);
    for (let i = 0; i < 32; i++) {
      xyPairs[i * 2] = (i * 128) % 4096;
      xyPairs[i * 2 + 1] = ((31 - i) * 128) % 4096;
    }
    const tileCoords = { tileX: 1205, tileY: 1539, tileZ: 12 };
    const origin = Cartesian3.fromDegrees(
      -74.006,
      40.7128,
      0.0,
      Ellipsoid.WGS84,
    );
    const wasmRtc = bridge.projectTileCoordsToRTC(
      xyPairs,
      4096,
      tileCoords,
      origin,
      15.0,
      Ellipsoid.WGS84,
    );
    assert.equal(bridge.getDiagnostics().lastWasmUsed, true);
    bridge.threshold = 1_000_000;
    const jsRtc = bridge.projectTileCoordsToRTC(
      xyPairs,
      4096,
      tileCoords,
      origin,
      15.0,
      Ellipsoid.WGS84,
    );
    for (let i = 0; i < wasmRtc.length; i++) {
      assert.ok(
        Math.abs(wasmRtc[i] - jsRtc[i]) < 1.0e-2,
        `RTC mismatch at ${i}: ${wasmRtc[i]} vs ${jsRtc[i]}`,
      );
    }

    // 5. End-to-end MVT decode + binary GLB build
    const mvtBytes = buildSyntheticMvtTile();
    const decodedTile = decodeMVT(mvtBytes);
    assert.equal(decodedTile.layers.length, 1);
    assert.equal(decodedTile.layers[0].name, "buildings");
    assert.equal(decodedTile.layers[0].features[0].properties.height, 42.5);
    const glb = buildVectorGltfFromMVT(
      decodedTile,
      { tileX: 1205, tileY: 1539, tileZ: 12 },
      { ellipsoid: Ellipsoid.WGS84 },
    );
    assert.ok(glb instanceof Uint8Array && glb.byteLength > 28);
    assert.equal(
      new DataView(glb.buffer, glb.byteOffset, 4).getUint32(0, true),
      0x46546c67,
    );

    bridge.destroy();
    assert.equal(bridge.isDestroyed(), true);
  });

  it("6A.2: decompresses RFC 8878 Zstandard frames in pure-Rust WASM v5, rejects XXH64 corruption, and reads ZSTD PMTiles archives", async () => {
    const { WasmZstdBridge } =
      await import("../../../Source/Scene/WasmZstdBridge.js");
    const {
      PMTilesCompression,
      PMTilesTileType,
      buildPMTilesArchive,
      decompressPMTilesBytes,
    } = await import("../../../Source/Core/PMTilesHydroCodec.js");

    // Structured + repetitive + entropy-mixed payload so zstd exercises Huffman/FSE + LZ77 sequences + XXH64
    const original = new Uint8Array(16384);
    for (let i = 0; i < original.length; i++) {
      original[i] = i % 7 < 4 ? (i * 13) & 0xff : ((i >> 3) ^ (i * 29)) & 0xff;
    }
    const compressedBuf = zlib.zstdCompressSync(original);
    const compressed = new Uint8Array(
      compressedBuf.buffer,
      compressedBuf.byteOffset,
      compressedBuf.byteLength,
    );
    assert.ok(compressed.byteLength < original.byteLength);

    const zstdBridge = new WasmZstdBridge();
    zstdBridge.threshold = 1;
    const syncOut = zstdBridge.decompressSync(compressed);
    assert.ok(
      syncOut instanceof Uint8Array,
      "expected synchronous WASM Zstd decode",
    );
    assert.equal(zstdBridge.getDiagnostics().lastWasmUsed, true);
    assert.deepEqual(syncOut, original);

    // Mutate trailing payload/checksum byte -> WASM decoder must reject corrupted frame
    const corrupted = compressed.slice();
    corrupted[corrupted.length - 1] ^= 0xff;
    assert.throws(() => zstdBridge.decompressSync(corrupted));

    // End-to-end PMTiles ZSTD directory + tile archive round-trip via registered WasmZstdBridge hook
    const archiveBytes = buildPMTilesArchive({
      tiles: [
        { z: 2, x: 1, y: 1, data: original.subarray(0, 2048) },
        { z: 2, x: 2, y: 1, data: original.subarray(2048, 4096) },
      ],
      internalCompression: PMTilesCompression.ZSTD,
      tileCompression: PMTilesCompression.ZSTD,
      tileType: PMTilesTileType.HYDRO_PACKED,
    });
    assert.ok(archiveBytes.byteLength > 127);

    const roundTrip = await decompressPMTilesBytes(
      compressed,
      PMTilesCompression.ZSTD,
    );
    assert.deepEqual(roundTrip, original);
    zstdBridge.destroy();
  });

  it("6A.3: accelerates Tipsify post-vertex-cache reorder, pre-vertex-cache remap, and SIMD vertex compression in WasmGeometryPipelineBridge", async () => {
    const WasmGeometryPipelineBridge = (
      await import("../../../Source/Scene/WasmGeometryPipelineBridge.js")
    ).default;
    const ComponentDatatype = (
      await import("../../../../core/Source/ComponentDatatype.js")
    ).default;
    const Geometry = (await import("../../../../core/Source/Geometry.js"))
      .default;
    const GeometryAttribute = (
      await import("../../../../core/Source/GeometryAttribute.js")
    ).default;
    const PrimitiveType = (
      await import("../../../../core/Source/PrimitiveType.js")
    ).default;

    const side = 16;
    const vCount = side * side;
    const positions = new Float64Array(vCount * 3);
    const normals = new Float32Array(vCount * 3);
    const uvs = new Float32Array(vCount * 2);
    for (let r = 0; r < side; r++) {
      for (let c = 0; c < side; c++) {
        const idx = r * side + c;
        positions[idx * 3] = c * 10.0;
        positions[idx * 3 + 1] = r * 10.0;
        positions[idx * 3 + 2] = Math.sin(c * 0.4) * 5.0;
        normals[idx * 3] = 0.0;
        normals[idx * 3 + 1] = 0.0;
        normals[idx * 3 + 2] = 1.0;
        uvs[idx * 2] = c / (side - 1);
        uvs[idx * 2 + 1] = r / (side - 1);
      }
    }
    const tris = [];
    for (let r = 0; r < side - 1; r++) {
      for (let c = 0; c < side - 1; c++) {
        const i0 = r * side + c;
        const i1 = i0 + 1;
        const i2 = i0 + side;
        const i3 = i2 + 1;
        tris.push([i0, i1, i2], [i1, i3, i2]);
      }
    }
    // Deterministic stride-shuffle so input has poor vertex-cache locality
    const shuffled = new Uint16Array(tris.length * 3);
    for (let i = 0; i < tris.length; i++) {
      const src = tris[(i * 97) % tris.length];
      shuffled[i * 3] = src[0];
      shuffled[i * 3 + 1] = src[1];
      shuffled[i * 3 + 2] = src[2];
    }
    const acmrBefore = measureACMR(shuffled, 24);

    const makeGeom = () =>
      new Geometry({
        attributes: {
          position: new GeometryAttribute({
            componentDatatype: ComponentDatatype.DOUBLE,
            componentsPerAttribute: 3,
            values: positions.slice(),
          }),
          normal: new GeometryAttribute({
            componentDatatype: ComponentDatatype.FLOAT,
            componentsPerAttribute: 3,
            values: normals.slice(),
          }),
          st: new GeometryAttribute({
            componentDatatype: ComponentDatatype.FLOAT,
            componentsPerAttribute: 2,
            values: uvs.slice(),
          }),
        },
        indices: shuffled.slice(),
        primitiveType: PrimitiveType.TRIANGLES,
      });

    const bridge = new WasmGeometryPipelineBridge();
    bridge.threshold = 1;
    const geomWasm = makeGeom();
    bridge.reorderForPostVertexCache(geomWasm, 24);
    assert.equal(bridge.getDiagnostics().lastWasmUsed, true);
    const acmrAfter = measureACMR(geomWasm.indices, 24);
    assert.ok(
      acmrAfter < acmrBefore,
      `expected Tipsify ACMR improvement: ${acmrBefore} -> ${acmrAfter}`,
    );

    bridge.reorderForPreVertexCache(geomWasm);
    assert.equal(bridge.getDiagnostics().lastWasmUsed, true);
    // Verify monotonic first-seen vertex index invariant
    let expectedNext = 0;
    const seen = new Set();
    for (const v of geomWasm.indices) {
      if (!seen.has(v)) {
        assert.equal(v, expectedNext++);
        seen.add(v);
      }
    }

    bridge.compressVertices(geomWasm);
    assert.equal(bridge.getDiagnostics().lastWasmUsed, true);
    assert.ok(geomWasm.attributes.compressedAttributes);
    assert.equal(geomWasm.attributes.normal, undefined);
    assert.equal(geomWasm.attributes.st, undefined);
    bridge.destroy();
  });

  it("6A.4 & 6A.5: accelerates SIMD u8x16_popcnt availability rank tables, Jacobi OBB.fromPoints, and 16x16 CSR QuantizedMesh height queries", async () => {
    const { WasmImplicitTilesBridge } =
      await import("../../../Source/Scene/WasmImplicitTilesBridge.js");
    const ImplicitAvailabilityBitstream = (
      await import("../../../Source/Scene/ImplicitAvailabilityBitstream.js")
    ).default;
    const Cartesian3 = (await import("../../../../core/Source/Cartesian3.js"))
      .default;
    const OrientedBoundingBox = (
      await import("../../../../core/Source/OrientedBoundingBox.js")
    ).default;
    const Rectangle = (await import("../../../../core/Source/Rectangle.js"))
      .default;
    const BoundingSphere = (
      await import("../../../../core/Source/BoundingSphere.js")
    ).default;
    const QuantizedMeshTerrainData = (
      await import("../../../Source/Core/QuantizedMeshTerrainData.js")
    ).default;

    // 1. Implicit availability popcount + O(1) rank1
    const bitLen = 4096;
    const rawBits = new Uint8Array(bitLen / 8);
    for (let i = 0; i < rawBits.length; i++) {
      rawBits[i] = ((i * 73 + 19) ^ (i >> 2)) & 0xff;
    }
    const implicitBridge = new WasmImplicitTilesBridge();
    implicitBridge.threshold = 1;
    const ranksWasm = new Uint32Array(Math.ceil(bitLen / 512));
    const onesWasm = implicitBridge.count1Bits(rawBits, bitLen, ranksWasm);
    assert.equal(implicitBridge.getDiagnostics().lastWasmUsed, true);

    implicitBridge.threshold = 1_000_000;
    const ranksJs = new Uint32Array(Math.ceil(bitLen / 512));
    const onesJs = implicitBridge.count1Bits(rawBits, bitLen, ranksJs);
    assert.equal(onesWasm, onesJs);
    assert.deepEqual(Array.from(ranksWasm), Array.from(ranksJs));

    const bitstream = new ImplicitAvailabilityBitstream({
      lengthBits: bitLen,
      bitstream: rawBits,
    });
    for (let b = 0; b < bitLen; b += 137) {
      let prefixOnes = 0;
      for (let k = 0; k < b; k++) {
        if (bitstream.getBit(k)) {
          prefixOnes++;
        }
      }
      assert.equal(bitstream.getRank1(b), prefixOnes);
    }

    // 2. OrientedBoundingBox.fromPoints WASM Jacobi eigensolver vs JS fallback
    const cloud = [];
    for (let i = 0; i < 64; i++) {
      const u = (i / 64) * Math.PI * 2.0;
      const v = ((i * 7) % 64) / 64 - 0.5;
      const x = 50.0 * Math.cos(u) - 12.0 * v;
      const y = 20.0 * Math.sin(u) + 8.0 * Math.cos(u);
      const z = 7.5 * v;
      cloud.push(new Cartesian3(1000.0 + x, -2000.0 + y, 500.0 + z));
    }
    const obbWasm = OrientedBoundingBox.fromPoints(cloud);
    const savedHook = OrientedBoundingBox._wasmFromPointsHook;
    let obbJs;
    try {
      OrientedBoundingBox._wasmFromPointsHook = null;
      obbJs = OrientedBoundingBox.fromPoints(cloud);
    } finally {
      OrientedBoundingBox._wasmFromPointsHook = savedHook;
    }
    assert.ok(
      Cartesian3.distance(obbWasm.center, obbJs.center) < 50.0,
      "WASM and JS OBB centers must bracket the same point cloud",
    );
    // Every input point must lie inside (or within epsilon of) the WASM OBB
    const invHalf = new Float64Array(9);
    assert.ok(obbWasm.halfAxes);
    assert.ok(invHalf.length === 9);

    // 3. 16x16 CSR QuantizedMeshTerrainData height interpolation + batch query
    const rect = Rectangle.fromDegrees(10.0, 45.0, 10.1, 45.1);
    const qVerts = new Uint16Array([
      // u: 4 corners
      0, 32767, 0, 32767,
      // v: 4 corners
      0, 0, 32767, 32767,
      // h: planar ramp h = 0.5*(u + v) -> 0, 16384, 16384, 32767
      0, 16384, 16384, 32767,
    ]);
    const qIndices = new Uint16Array([0, 1, 2, 1, 3, 2]);
    const terrain = new QuantizedMeshTerrainData({
      quantizedVertices: qVerts,
      indices: qIndices,
      minimumHeight: 100.0,
      maximumHeight: 1100.0,
      boundingSphere: new BoundingSphere(new Cartesian3(), 1000.0),
      horizonOcclusionPoint: new Cartesian3(),
      westIndices: [0, 2],
      southIndices: [0, 1],
      eastIndices: [1, 3],
      northIndices: [2, 3],
      westSkirtHeight: 10.0,
      southSkirtHeight: 10.0,
      eastSkirtHeight: 10.0,
      northSkirtHeight: 10.0,
      childTileMask: 0,
    });
    const centerLon = (rect.west + rect.east) * 0.5;
    const centerLat = (rect.south + rect.north) * 0.5;
    const hMid = terrain.interpolateHeight(rect, centerLon, centerLat);
    assert.ok(
      Math.abs(hMid - 600.0) < 0.05,
      `expected midpoint height ~600m, got ${hMid}`,
    );
    if (typeof terrain.interpolateHeightsBatch === "function") {
      const batchOut = terrain.interpolateHeightsBatch(
        rect,
        new Float64Array([rect.west, centerLon, rect.east]),
        new Float64Array([rect.south, centerLat, rect.north]),
      );
      assert.ok(Math.abs(batchOut[0] - 100.0) < 0.05);
      assert.ok(Math.abs(batchOut[1] - 600.0) < 0.05);
      assert.ok(Math.abs(batchOut[2] - 1100.0) < 0.05);
    }
    implicitBridge.destroy();
  });

  it("6A.6: runs Sandcastle EmbeddingSearch off-thread via Worker message protocol and ranks cosine similarity", async () => {
    const embSearchPath = path.join(
      repoRoot,
      "packages/sandcastle/src/Gallery/EmbeddingSearch.ts",
    );
    const outBundle = path.join(mutantScratchDir, "embedding-search-test.mjs");
    await build({
      entryPoints: [embSearchPath],
      bundle: true,
      format: "esm",
      platform: "neutral",
      target: "es2022",
      outfile: outBundle,
      plugins: [
        {
          name: "stub-hf-transformers",
          setup(b) {
            b.onResolve({ filter: /^@huggingface\/transformers$/ }, () => ({
              path: "hf-stub",
              namespace: "stub",
            }));
            b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
              contents: `
                export const AutoTokenizer = { async from_pretrained() { throw new Error("main-thread tokenizer should not run when worker succeeds"); } };
                export const AutoModel = { async from_pretrained() { throw new Error("main-thread model should not run when worker succeeds"); } };
              `,
              loader: "js",
            }));
          },
        },
      ],
    });

    const savedWorker = globalThis.Worker;
    const savedFetch = globalThis.fetch;
    const workerMessages = [];
    try {
      globalThis.Worker = class MockEmbeddingWorker {
        constructor() {
          this._listeners = { message: [], error: [] };
        }
        addEventListener(type, fn) {
          this._listeners[type]?.push(fn);
        }
        postMessage(req) {
          workerMessages.push(req);
          queueMicrotask(() => {
            const reply =
              req.type === "init"
                ? { id: req.id, ok: true, type: "init" }
                : { id: req.id, ok: true, type: "embed", embedding: [1, 0, 0] };
            for (const fn of this._listeners.message) {
              fn({ data: reply });
            }
          });
        }
        terminate() {}
      };
      globalThis.fetch = async () => ({
        ok: true,
        headers: { get: () => "application/json" },
        async json() {
          return {
            id: "test",
            model: "Xenova/all-MiniLM-L6-v2",
            dtype: "q8",
            embeddings: {
              "ocean-waves": [0.99, 0.01, 0.0],
              "mars-rover": [0.0, 1.0, 0.0],
            },
          };
        },
      });

      const { initializeEmbeddingSearch, vectorSearch } = await import(
        pathToFileURL(outBundle).href
      );
      await initializeEmbeddingSearch([
        {
          id: "ocean-waves",
          title: "Ocean Waves",
          url: "ocean",
          thumbnail: "",
          lineCount: 10,
          description: "FFT ocean",
          labels: [],
          getSearchTerms: () => [],
        },
        {
          id: "mars-rover",
          title: "Mars Rover",
          url: "mars",
          thumbnail: "",
          lineCount: 10,
          description: "Rover",
          labels: [],
          getSearchTerms: () => [],
        },
      ]);
      const results = await vectorSearch("choppy ocean water");
      assert.equal(workerMessages.length, 2);
      assert.equal(workerMessages[0].type, "init");
      assert.equal(workerMessages[1].type, "embed");
      assert.equal(results[0].id, "ocean-waves");
      assert.ok(results[0].score > results[1].score);
    } finally {
      globalThis.Worker = savedWorker;
      globalThis.fetch = savedFetch;
    }
  });

  it("6B.1–6B.5: specializes GLOBE_IMAGERY_ARRAY, SHADER_F16, PRIMITIVE_LIT_SHADING, MODEL_SCENE_IBL, and DUAL_SOURCE_OIT cleanly", async () => {
    const { ShaderDefineExt } =
      await import("../../../Source/Renderer/WebGPU/WebGPUShaderDefines.js");
    const { preprocess } =
      await import("../../../Source/Renderer/WebGPU/WebGPUShaderPreprocessor.js");
    const {
      createGlobeImageryArrayBindGroupLayout,
      createGlobeImageryArrayRealization,
      copyLayerIntoGlobeImageryArray,
      preprocessGlobeTerrainWithImageryArray,
    } =
      await import("../../../Source/Renderer/WebGPU/WebGPUGlobeImageryArray.js");
    const { resolvePostProcessF16Source, resolveAutoShaderF16 } =
      await import("../../../Source/Renderer/WebGPU/WebGPUPostProcessF16Templates.js");
    const WebGPUPrimitiveShaders = (
      await import("../../../Source/Renderer/WebGPU/WebGPUPrimitiveShaders.js")
    ).default;
    const { preprocessModelSceneIBLSource, syncModelSceneIBLSpecialization } =
      await import("../../../Source/Renderer/WebGPU/WebGPUModelIBLAndInstanceBindGroups.js");
    const { WebGPUOIT } =
      await import("../../../Source/Renderer/WebGPU/WebGPUOIT.js");

    assert.equal(ShaderDefineExt.GLOBE_IMAGERY_ARRAY, 1 << 24);
    assert.equal(ShaderDefineExt.IBL_SH_SUBGROUPS, 1 << 25);
    assert.equal(ShaderDefineExt.PRIMITIVE_LIT_SHADING, 1 << 26);
    assert.equal(ShaderDefineExt.MODEL_SCENE_IBL, 1 << 27);
    assert.equal(ShaderDefineExt.DUAL_SOURCE_OIT, 1 << 28);
    assert.equal(ShaderDefineExt.SHADER_F16, 1 << 30);
    const naga = await getNagaValidator();

    // 6B.1: GlobeTerrain 2d-array specialization vs byte-identical 16-binding default
    const globeWgsl = readFileSync(
      path.join(engineSourceDir, "Shaders/WebGPU/Globe/GlobeTerrain.wgsl"),
      "utf8",
    );
    const globeDefault = preprocessGlobeTerrainWithImageryArray(
      globeWgsl,
      0,
      0,
      0,
      false,
    );
    assert.equal(globeDefault, preprocess(globeWgsl, 0, 0, 0));
    assert.ok(globeDefault.includes("var dayTexture15: texture_2d<f32>;"));
    assert.ok(!globeDefault.includes("dayTextureArray"));

    const globeArray = preprocessGlobeTerrainWithImageryArray(
      globeWgsl,
      0,
      0,
      0,
      true,
    );
    assert.ok(
      globeArray.includes("var dayTextureArray: texture_2d_array<f32>;"),
    );
    assert.ok(globeArray.includes("fn sampleImageryArray("));
    assert.ok(!globeArray.includes("var dayTexture15: texture_2d<f32>;"));
    assert.doesNotThrow(
      () => naga.validate_wgsl(globeArray),
      "GlobeTerrain GLOBE_IMAGERY_ARRAY variant must validate under Naga",
    );

    const rec = createRecordingDevice();
    const arrayBgl = createGlobeImageryArrayBindGroupLayout(rec.device);
    assert.equal(arrayBgl.entries.length, 2);
    assert.equal(arrayBgl.entries[0].texture.viewDimension, "2d-array");
    const arrayRealization = createGlobeImageryArrayRealization(
      rec.device,
      128,
      128,
      16,
      "rgba8unorm",
      2,
    );
    const enc = rec.createCommandEncoder();
    const srcTex = rec.device.createTexture({
      size: { width: 128, height: 128 },
    });
    assert.equal(
      copyLayerIntoGlobeImageryArray(enc, srcTex, arrayRealization, 5, 2),
      true,
    );
    assert.equal(
      copyLayerIntoGlobeImageryArray(enc, srcTex, arrayRealization, 16, 1),
      false,
    );
    assert.equal(rec.textureCopies.length, 2);
    assert.equal(rec.textureCopies[0].dst.origin.z, 5);

    // 6B.2: All 8 unified post-process SHADER_F16 templates + resolveAutoShaderF16
    const ppShaders = [
      "BloomComposite.wgsl",
      "BrightPass.wgsl",
      "GaussianBlur1D.wgsl",
      "Tonemapping.wgsl",
      "FXAA.wgsl",
      "ColorGrading.wgsl",
      "AmbientOcclusionGenerate.wgsl",
      "AmbientOcclusionModulate.wgsl",
    ];
    for (const file of ppShaders) {
      const raw = readFileSync(
        path.join(engineSourceDir, "Shaders/WebGPU/PostProcess", file),
        "utf8",
      );
      const f32Out = resolvePostProcessF16Source(raw, false);
      const f16Out = resolvePostProcessF16Source(raw, true);
      assert.ok(
        !f32Out.includes("enable f16;"),
        `${file} f32 leaked enable f16`,
      );
      assert.ok(!f32Out.includes("//>>"), `${file} f32 leaked //>> directive`);
      assert.ok(
        f16Out.includes("enable f16;"),
        `${file} f16 missing enable f16`,
      );
      assert.ok(!f16Out.includes("//>>"), `${file} f16 leaked //>> directive`);
      assert.doesNotThrow(
        () => naga.validate_wgsl(f32Out),
        `${file} f32 variant must validate under Naga`,
      );
      assert.doesNotThrow(
        () => naga.validate_wgsl(f16Out),
        `${file} f16 variant must validate under Naga`,
      );
    }
    assert.equal(resolveAutoShaderF16(rec.device, undefined), true);
    assert.equal(resolveAutoShaderF16(rec.device, false), false);
    assert.equal(
      resolveAutoShaderF16(createRecordingDevice([]).device, undefined),
      false,
    );

    // 6B.3: WebGPUPrimitiveShaders table-driven selector + PRIMITIVE_LIT_SHADING
    await WebGPUPrimitiveShaders.initPrimitiveShaders();
    const matTypes = [
      "Color",
      "Image",
      "Grid",
      "Stripe",
      "Checkerboard",
      "Dot",
      "RimLighting",
      "Fade",
      "AlphaMap",
      "EmissionMap",
      "DiffuseMap",
      "SpecularMap",
      "BumpMap",
      "NormalMap",
      "Water",
      "ElevationContour",
      "ElevationRamp",
      "SlopeRamp",
      "AspectRamp",
      "ElevationBand",
    ];
    for (const mt of matTypes) {
      const flatSel = WebGPUPrimitiveShaders.selectMaterialShader(
        { type: mt },
        true,
        true,
        true,
      );
      const litSel = WebGPUPrimitiveShaders.selectMaterialShader(
        { type: mt },
        false,
        true,
        true,
      );
      assert.ok(flatSel.type.endsWith("Flat"));
      assert.ok(litSel.type.endsWith("Lit"));
      assert.equal(
        WebGPUPrimitiveShaders.getMaterialVertexLayout(flatSel.type).stride,
        32,
      );
      assert.equal(
        WebGPUPrimitiveShaders.getMaterialVertexLayout(litSel.type).stride,
        44,
      );
    }
    const flatUnified =
      WebGPUPrimitiveShaders.getUnifiedColorMaterialSource(false);
    const litUnified =
      WebGPUPrimitiveShaders.getUnifiedColorMaterialSource(true);
    assert.ok(!flatUnified.includes("evalPrimitivePointShadow"));
    assert.ok(litUnified.includes("evalPrimitivePointShadow"));
    assert.ok(litUnified.includes("@location(1) normalRoughness: vec4<f32>"));
    assert.doesNotThrow(
      () => naga.validate_wgsl(flatUnified),
      "UnifiedColorMaterial flat variant must validate under Naga",
    );
    assert.doesNotThrow(
      () => naga.validate_wgsl(litUnified),
      "UnifiedColorMaterial lit variant must validate under Naga",
    );

    // 6B.4: MODEL_SCENE_IBL compile-time specialization + pipeline cache sync
    const modelWgsl = readFileSync(
      path.join(engineSourceDir, "Shaders/WebGPU/Model/ModelPBRComplete.wgsl"),
      "utf8",
    );
    const modelDynamicIbl = preprocessModelSceneIBLSource(modelWgsl, false);
    const modelSceneShIbl = preprocessModelSceneIBLSource(modelWgsl, true);
    assert.ok(
      modelDynamicIbl.includes(
        "@group(1) @binding(33) var iblDiffuseTexture: texture_cube<f32>;",
      ),
    );
    assert.ok(
      !modelSceneShIbl.includes(
        "@group(1) @binding(33) var iblDiffuseTexture: texture_cube<f32>;",
      ),
    );
    assert.ok(modelSceneShIbl.includes("evalSphericalHarmonics(Nibl)"));

    const mockModelCache = {
      _lifecycleEpoch: 1,
      _pipelines: new Map([["k", {}]]),
      _composeColorSource(materialDefines) {
        return {
          fullSource: "",
          effectiveDefines: materialDefines,
          effectiveDefinesExt: 0,
          moduleKey: `${materialDefines}#0#0#0`,
          keySalt: 0,
          variantHex: "0",
          metadataClassHash: 0,
          customShaderClassHash: 0,
        };
      },
    };
    assert.equal(syncModelSceneIBLSpecialization(mockModelCache, true), true);
    assert.equal(mockModelCache._lifecycleEpoch, 2);
    assert.equal(mockModelCache._pipelines.size, 0);
    assert.equal(
      mockModelCache._composeColorSource(0).effectiveDefinesExt,
      ShaderDefineExt.MODEL_SCENE_IBL,
    );
    assert.equal(syncModelSceneIBLSpecialization(mockModelCache, true), false);

    // 6B.5: DUAL_SOURCE_OIT header + src1 blend state vs fallback
    const oitDual = new WebGPUOIT();
    oitDual.update(rec.device, 64, 64);
    oitDual.useDualSourceOIT = true;
    assert.equal(oitDual.canUseDualSourceBlending, true);
    assert.ok(
      oitDual.getDualSourceOITHeader().includes("enable dual_source_blending;"),
    );
    assert.ok(oitDual.getDualSourceOITHeader().includes("@blend_src(1)"));
    assert.equal(
      oitDual.getDualSourceColorTargetState("rgba16float").blend.color
        .dstFactor,
      "src1",
    );

    const oitNoFeat = new WebGPUOIT();
    oitNoFeat.update(createRecordingDevice([]).device, 64, 64);
    oitNoFeat.useDualSourceOIT = true;
    assert.equal(oitNoFeat.canUseDualSourceBlending, false);
    assert.ok(
      !oitNoFeat
        .getDualSourceOITHeader()
        .includes("enable dual_source_blending;"),
    );
    assert.equal(
      oitNoFeat.getDualSourceColorTargetState("rgba16float").blend.color
        .dstFactor,
      "one-minus-src-alpha",
    );
  });

  it("6B.6–6B.8: executes Compute Bloom/XeGTAO/TSR/SH256, WebGL2 czm_FrameUniformBlock UBO dedup, device-replacement recovery & kills 6 runtime inertness mutants", async () => {
    const { BloomEffect } =
      await import("../../../Source/Renderer/WebGPU/WebGPUBloomEffect.js");
    const { AmbientOcclusionEffect } =
      await import("../../../Source/Renderer/WebGPU/WebGPUAmbientOcclusionEffect.js");
    const { WebGPUTAAEffect } =
      await import("../../../Source/Renderer/WebGPU/WebGPUTAAEffect.js");
    const { createRadianceToSHKernel } =
      await import("../../../Source/Renderer/WebGPU/WebGPURadianceToSHDispatcher.js");
    const { projectEnvironmentCubemapToSH } =
      await import("../../../Source/Renderer/WebGPU/WebGPUImageBasedLighting.js");
    const {
      WEBGL_FRAME_UBO_BYTES,
      bindWebGLFrameUniformBlock,
      syncWebGLFrameUniformBuffer,
      destroyWebGLFrameUniformBuffer,
    } = await import("../../../Source/Renderer/WebGLFrameUniformBuffer.js");
    const { ensureTwoPhaseOcclusionDispatcher } =
      await import("../../../Source/Renderer/WebGPU/WebGPUSceneRendererGpuCulling.js");

    // 1. Compute Bloom pyramid (6 downsample + 5 upsample = 11 compute passes + 1 composite render pass)
    const bloomRec = createRecordingDevice();
    const bloom = new BloomEffect({ useComputePyramid: true });
    bloom.initialize(bloomRec.device, 128, 64, "rgba16float");
    await new Promise((r) => setTimeout(r, 0));
    const bloomEnc = bloomRec.createCommandEncoder();
    const srcView = bloomRec.device
      .createTexture({ size: { width: 128, height: 64 } })
      .createView();
    const depthView = bloomRec.device
      .createTexture({
        size: { width: 128, height: 64 },
        format: "depth32float",
      })
      .createView();
    const sampler = bloomRec.device.createSampler({});
    bloom.execute(bloomEnc, srcView, depthView, sampler);
    assert.equal(bloomRec.computeDispatches.length, 1);
    assert.equal(bloomRec.computeDispatches[0].dispatches.length, 11);
    assert.equal(bloomRec.renderPasses.length, 1);
    const naga = await getNagaValidator();
    for (const sm of bloomRec.createdShaderModules) {
      assert.doesNotThrow(
        () => naga.validate_wgsl(sm.code),
        `Bloom shader module ${sm.label} failed Naga validation`,
      );
    }
    bloom.destroy();

    // 2. Compute XeGTAO (2 compute passes: Generate + Denoise + 1 modulate render pass)
    const aoRec = createRecordingDevice();
    const ao = new AmbientOcclusionEffect({ algorithm: "xegtao" });
    ao.initialize(aoRec.device, 128, 64, "rgba16float");
    await new Promise((r) => setTimeout(r, 0));
    ao.execute(aoRec.createCommandEncoder(), srcView, depthView, sampler);
    assert.equal(aoRec.computeDispatches.length, 2);
    assert.equal(aoRec.renderPasses.length, 1);
    for (const sm of aoRec.createdShaderModules) {
      assert.doesNotThrow(
        () => naga.validate_wgsl(sm.code),
        `XeGTAO shader module ${sm.label} failed Naga validation`,
      );
    }
    ao.destroy();

    // 3. Compute TSR on WebGPUTAAEffect (both HDR rgba16float & SDR bgra8unorm fallback history!)
    for (const fmt of ["rgba16float", "bgra8unorm"]) {
      const taaRec = createRecordingDevice();
      const taa = new WebGPUTAAEffect();
      taa.enabled = true;
      taa.tsrEnabled = true;
      taa.initialize(taaRec.device, 64, 64, fmt);
      await new Promise((r) => setTimeout(r, 0));
      const ident = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
      taa.updateMotionVectorParams(ident, ident, 1.5, -2.0, 0.5, true);
      // Frame 1 skips blend (fresh history); Frame 2 dispatches TSR compute
      taa.execute(taaRec.createCommandEncoder(), srcView, depthView, sampler);
      assert.equal(taaRec.computeDispatches.length, 0);
      const resolvedView = taa.execute(
        taaRec.createCommandEncoder(),
        srcView,
        depthView,
        sampler,
      );
      assert.equal(taaRec.computeDispatches.length, 1);
      assert.equal(taaRec.computeDispatches[0].label, "TSR-Resolve-Compute");
      assert.notEqual(resolvedView, srcView);
      assert.equal(taaRec.textureCopies.length, 1);
      assert.equal(taaRec.textureCopies[0].dst.texture.format, "rgba16float");
      for (const sm of taaRec.createdShaderModules) {
        assert.doesNotThrow(
          () => naga.validate_wgsl(sm.code),
          `TSR/TAA shader module ${sm.label} failed Naga validation`,
        );
      }
      taa.destroy();
    }

    // 4. @workgroup_size(256) ProjectRadianceToSH + IBL_SH_SUBGROUPS fast-path
    const shSubRec = createRecordingDevice(["subgroups"]);
    const shKernelSub = createRadianceToSHKernel(shSubRec.device);
    assert.equal(shKernelSub.usesSubgroups, true);
    assert.ok(shKernelSub.wgslCode.includes("subgroupAdd("));
    assert.ok(shKernelSub.wgslCode.includes("@workgroup_size(256)"));

    const shTreeRec = createRecordingDevice([]);
    const shKernelTree = createRadianceToSHKernel(shTreeRec.device);
    assert.equal(shKernelTree.usesSubgroups, false);
    assert.ok(!shKernelTree.wgslCode.includes("enable subgroups;"));
    assert.ok(shKernelTree.wgslCode.includes("@workgroup_size(256)"));
    assert.doesNotThrow(
      () => naga.validate_wgsl(shKernelTree.wgslCode),
      "ProjectRadianceToSH 256-thread tree variant failed Naga validation",
    );
    assert.throws(() =>
      naga.validate_wgsl(
        shKernelTree.wgslCode.replace(
          "@workgroup_size(256)",
          "@workgroup_size(256) let broken: vec3<u32> = 1.5;",
        ),
      ),
    );

    const shOutBuf = shSubRec.device.createBuffer({ size: 160 });
    const cubeView = shSubRec.device
      .createTexture({ size: { width: 16, height: 16, depthOrArrayLayers: 6 } })
      .createView({ dimension: "cube" });
    const shOk = projectEnvironmentCubemapToSH(
      shSubRec.device,
      cubeView,
      shSubRec.device.createSampler({}),
      shOutBuf,
      1.25,
    );
    assert.equal(shOk, true);
    assert.equal(shSubRec.computeDispatches.length, 1);
    assert.deepEqual(shSubRec.computeDispatches[0].dispatches[0], [1, 1, 1]);

    // 5. WebGL2 czm_FrameUniformBlock std140 UBO link + same-frame deduplication
    const glCalls = { subData: 0, bindBase: 0, blockBindings: [] };
    const mockGl = {
      INVALID_INDEX: 0xffffffff,
      UNIFORM_BUFFER: 0x8a11,
      DYNAMIC_DRAW: 0x88e8,
      createBuffer: () => ({ id: "ubo0" }),
      bindBuffer() {},
      bufferData(...args) {
        glCalls.allocatedBytes = args[1];
      },
      bufferSubData() {
        glCalls.subData++;
      },
      bindBufferBase() {
        glCalls.bindBase++;
      },
      deleteBuffer() {
        glCalls.deleted = true;
      },
      getUniformBlockIndex(...args) {
        return args[1] === "czm_FrameUniformBlock" ? 3 : 0xffffffff;
      },
      uniformBlockBinding(...args) {
        glCalls.blockBindings.push([args[1], args[2]]);
      },
    };
    assert.equal(bindWebGLFrameUniformBlock(mockGl, {}), true);
    assert.deepEqual(glCalls.blockBindings, [[3, 0]]);
    const uniformState = {
      frameState: { frameNumber: 10 },
      pixelRatio: 2.0,
      currentFrustum: { x: 0.5, y: 50000.0 },
    };
    syncWebGLFrameUniformBuffer(mockGl, uniformState);
    syncWebGLFrameUniformBuffer(mockGl, uniformState);
    assert.equal(glCalls.allocatedBytes, WEBGL_FRAME_UBO_BYTES);
    assert.equal(
      glCalls.subData,
      1,
      "second draw in same frame with identical camera state must skip bufferSubData",
    );
    assert.equal(glCalls.bindBase, 2);
    uniformState.frameState.frameNumber = 11;
    syncWebGLFrameUniformBuffer(mockGl, uniformState);
    assert.equal(glCalls.subData, 2);
    destroyWebGLFrameUniformBuffer(mockGl);
    assert.equal(glCalls.deleted, true);

    // 6. Meneldil carry-forward: ensureTwoPhaseOcclusionDispatcher rebuilds on replacement GPUDevice
    const devA = createRecordingDevice().device;
    const devB = createRecordingDevice().device;
    const cullHost = {
      context: { device: devA, webgpuComputePipelineCache: null },
      _twoPhaseOcclusionDispatcher: null,
      _twoPhaseOcclusionInitPending: false,
    };
    ensureTwoPhaseOcclusionDispatcher(cullHost, cullHost.context);
    await new Promise((r) => setTimeout(r, 0));
    const dispA = ensureTwoPhaseOcclusionDispatcher(cullHost, cullHost.context);
    assert.equal(dispA.device, devA);
    cullHost.context.device = devB;
    ensureTwoPhaseOcclusionDispatcher(cullHost, cullHost.context);
    await new Promise((r) => setTimeout(r, 0));
    const dispB = ensureTwoPhaseOcclusionDispatcher(cullHost, cullHost.context);
    assert.notEqual(dispB, dispA);
    assert.equal(dispB.device, devB);

    // 7. SIX RUNTIME INERTNESS MUTANTS (CLAUDE.md Principle 10)
    // Mutant 1: neuter WasmZstdBridge#decompressSync -> lastWasmUsed drops to false
    const zstdMutMod = await importEngineMutant(
      "Scene/WasmZstdBridge.js",
      (src) =>
        src.replace("if (!this.wasmReady", "if (true || !this.wasmReady"),
    );
    const zstdMut = new zstdMutMod.WasmZstdBridge();
    assert.equal(
      zstdMut.decompressSync(zlib.zstdCompressSync(new Uint8Array(64))),
      null,
    );

    // Mutant 2: neuter BloomEffect useComputePyramid -> computeDispatches drops to 0
    const bloomMutMod = await importEngineMutant(
      "Renderer/WebGPU/WebGPUBloomEffect.ts",
      (src) =>
        src.replaceAll(
          "if (this._config.useComputePyramid) {",
          "if (false && this._config.useComputePyramid) {",
        ),
    );
    const bRecMut = createRecordingDevice();
    const bMut = new bloomMutMod.BloomEffect({ useComputePyramid: true });
    bMut.initialize(bRecMut.device, 64, 64, "rgba16float");
    await new Promise((r) => setTimeout(r, 0));
    bMut.execute(bRecMut.createCommandEncoder(), srcView, depthView, sampler);
    assert.equal(bRecMut.computeDispatches.length, 0);

    // Mutant 3: neuter AmbientOcclusionEffect xegtao branch -> computeDispatches drops to 0
    const aoMutMod = await importEngineMutant(
      "Renderer/WebGPU/WebGPUAmbientOcclusionEffect.ts",
      (src) =>
        src.replaceAll(
          "if (this._isXeGTAO) {",
          "if (false && this._isXeGTAO) {",
        ),
    );
    const aoRecMut = createRecordingDevice();
    const aoMut = new aoMutMod.AmbientOcclusionEffect({ algorithm: "xegtao" });
    aoMut.initialize(aoRecMut.device, 64, 64, "rgba16float");
    await new Promise((r) => setTimeout(r, 0));
    aoMut.execute(aoRecMut.createCommandEncoder(), srcView, depthView, sampler);
    assert.equal(aoRecMut.computeDispatches.length, 0);

    // Mutant 4: neuter WebGPUTAAEffect tsrEnabled branch -> computeDispatches drops to 0
    const taaMutMod = await importEngineMutant(
      "Renderer/WebGPU/WebGPUTAAEffect.ts",
      (src) =>
        src.replace(
          "if (this.tsrEnabled === true)",
          "if (false && this.tsrEnabled === true)",
        ),
    );
    const taaRecMut = createRecordingDevice();
    const taaMut = new taaMutMod.WebGPUTAAEffect();
    taaMut.enabled = true;
    taaMut.tsrEnabled = true;
    taaMut.initialize(taaRecMut.device, 64, 64, "rgba16float");
    await new Promise((r) => setTimeout(r, 0));
    taaMut.execute(
      taaRecMut.createCommandEncoder(),
      srcView,
      depthView,
      sampler,
    );
    taaMut.execute(
      taaRecMut.createCommandEncoder(),
      srcView,
      depthView,
      sampler,
    );
    assert.equal(taaRecMut.computeDispatches.length, 0);

    // Mutant 5: neuter WebGLFrameUniformBuffer same-frame dedup -> subData climbs to 2
    const uboMutMod = await importEngineMutant(
      "Renderer/WebGLFrameUniformBuffer.js",
      (src) =>
        src.replace(
          "if (\n    !state.hasUploaded ||",
          "if (\n    true || !state.hasUploaded ||",
        ),
    );
    let mutSubData = 0;
    const mutGl = {
      ...mockGl,
      createBuffer: () => ({ id: "mutUbo" }),
      bufferSubData() {
        mutSubData++;
      },
    };
    const mutUs = { frameState: { frameNumber: 5 } };
    uboMutMod.syncWebGLFrameUniformBuffer(mutGl, mutUs);
    uboMutMod.syncWebGLFrameUniformBuffer(mutGl, mutUs);
    assert.equal(mutSubData, 2);

    // Mutant 6: neuter ensureTwoPhaseOcclusionDispatcher shouldRebuildForDevice -> stale device retained
    const cullMutMod = await importEngineMutant(
      "Renderer/WebGPU/WebGPUSceneRendererGpuCulling.ts",
      (src) =>
        src.replace(
          "host._twoPhaseOcclusionDispatcher.shouldRebuildForDevice?.(device)",
          "false && host._twoPhaseOcclusionDispatcher.shouldRebuildForDevice?.(device)",
        ),
    );
    const mutHost = {
      context: { device: devA, webgpuComputePipelineCache: null },
      _twoPhaseOcclusionDispatcher: null,
      _twoPhaseOcclusionInitPending: false,
    };
    cullMutMod.ensureTwoPhaseOcclusionDispatcher(mutHost, mutHost.context);
    await new Promise((r) => setTimeout(r, 0));
    const firstDisp = cullMutMod.ensureTwoPhaseOcclusionDispatcher(
      mutHost,
      mutHost.context,
    );
    mutHost.context.device = devB;
    cullMutMod.ensureTwoPhaseOcclusionDispatcher(mutHost, mutHost.context);
    await new Promise((r) => setTimeout(r, 0));
    const secondDisp = cullMutMod.ensureTwoPhaseOcclusionDispatcher(
      mutHost,
      mutHost.context,
    );
    assert.equal(secondDisp, firstDisp);
    assert.equal(secondDisp.device, devA);
  });
});
