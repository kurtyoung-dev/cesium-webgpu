import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import path from "node:path";
import { describe, it, before } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build, transformSync } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../../../..");
const engineSourceDir = path.join(repoRoot, "packages/engine/Source");
const coreSourceDir = path.join(repoRoot, "packages/core/Source");
const engineSourcePrefix = pathToFileURL(engineSourceDir + path.sep).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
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
    return nextLoad(url, context);
  },
});

// Ensure WebGPU bitmask globals exist for Node-side dispatcher unit execution.
globalThis.GPUBufferUsage ??= {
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
globalThis.GPUTextureUsage ??= {
  COPY_SRC: 0x01,
  COPY_DST: 0x02,
  TEXTURE_BINDING: 0x04,
  STORAGE_BINDING: 0x08,
  RENDER_ATTACHMENT: 0x10,
};
globalThis.GPUShaderStage ??= {
  VERTEX: 0x1,
  FRAGMENT: 0x2,
  COMPUTE: 0x4,
};
globalThis.GPUMapMode ??= {
  READ: 0x0001,
  WRITE: 0x0002,
};

function createRecordingGpuDevice({ subgroups = true } = {}) {
  const passes = [];
  const copies = [];
  const buffers = [];
  const writes = [];
  const shaders = [];
  const pipelines = [];

  const device = {
    limits: { maxComputeWorkgroupsPerDimension: 65535 },
    features: {
      has(name) {
        return subgroups && name === "subgroups";
      },
    },
    createShaderModule(desc) {
      const mod = { label: desc.label, code: desc.code };
      shaders.push(mod);
      return mod;
    },
    createBindGroupLayout(desc) {
      return { label: desc.label, entries: desc.entries };
    },
    createPipelineLayout(desc) {
      return { label: desc.label, bindGroupLayouts: desc.bindGroupLayouts };
    },
    createComputePipeline(desc) {
      const p = {
        label: desc.label,
        entryPoint: desc.compute.entryPoint,
        module: desc.compute.module,
      };
      pipelines.push(p);
      return p;
    },
    async createComputePipelineAsync(desc) {
      return device.createComputePipeline(desc);
    },
    createBuffer(desc) {
      const bytes = new Uint8Array(Math.max(4, desc.size));
      const buf = {
        label: desc.label,
        size: desc.size,
        usage: desc.usage,
        bytes,
        destroyed: false,
        destroy() {
          buf.destroyed = true;
        },
      };
      buffers.push(buf);
      return buf;
    },
    createTexture(desc) {
      const tex = {
        label: desc.label,
        size: desc.size,
        format: desc.format,
        mipLevelCount: desc.mipLevelCount ?? 1,
        destroyed: false,
        createView(vDesc = {}) {
          return { label: vDesc.label ?? desc.label, texture: tex };
        },
        destroy() {
          tex.destroyed = true;
        },
      };
      return tex;
    },
    createSampler(desc) {
      return { label: desc.label };
    },
    createBindGroup(desc) {
      return { label: desc.label, entries: desc.entries };
    },
    queue: {
      writeBuffer(buf, dstOffset, src, srcOffset = 0, byteLen) {
        let view;
        if (src instanceof ArrayBuffer) {
          view = new Uint8Array(
            src,
            srcOffset,
            byteLen ?? src.byteLength - srcOffset,
          );
        } else if (ArrayBuffer.isView(src)) {
          const base = src.byteOffset + srcOffset;
          const len = byteLen ?? src.byteLength - srcOffset;
          view = new Uint8Array(src.buffer, base, len);
        }
        if (view && buf?.bytes) {
          buf.bytes.set(view, dstOffset);
        }
        writes.push({ buf, dstOffset, byteLength: view?.byteLength ?? 0 });
      },
      submit() {},
    },
    createCommandEncoder(desc = {}) {
      return {
        label: desc.label,
        beginComputePass(pDesc = {}) {
          const record = {
            label: pDesc.label,
            dispatches: [],
            pipelines: [],
            dynamicOffsets: [],
          };
          passes.push(record);
          return {
            setPipeline(p) {
              record.pipelines.push(p.entryPoint ?? p.label);
            },
            setBindGroup(...args) {
              const dynOffsets = args[2];
              if (dynOffsets) {
                record.dynamicOffsets.push([...dynOffsets]);
              }
            },
            dispatchWorkgroups(x, y = 1, z = 1) {
              record.dispatches.push([x, y, z]);
            },
            end() {},
          };
        },
        copyBufferToBuffer(src, srcOff, dst, dstOff, size) {
          copies.push({ src, srcOff, dst, dstOff, size });
        },
        finish() {
          return {};
        },
      };
    },
  };

  return { device, passes, copies, buffers, writes, shaders, pipelines };
}

let mutantSerial = 0;
async function loadMutatedModule(entryPath, targetRegex, replacementFn) {
  const built = await build({
    entryPoints: [entryPath],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    target: "es2022",
    plugins: [
      {
        name: "inertness-mutant",
        setup(b) {
          b.onLoad({ filter: targetRegex }, (args) => {
            const orig = readFileSync(args.path, "utf8");
            const mutated = replacementFn(orig);
            assert.notEqual(
              mutated,
              orig,
              `Mutant transform did not modify ${args.path}`,
            );
            return {
              contents: mutated,
              loader: args.path.endsWith(".ts") ? "ts" : "js",
              resolveDir: path.dirname(args.path),
            };
          });
        },
      },
    ],
  });
  const b64 = Buffer.from(
    `${built.outputFiles[0].text}\n// mutant-${mutantSerial++}`,
  ).toString("base64");
  return import(`data:text/javascript;base64,${b64}`);
}

describe("Wave 4 — Zero-Readback GPU Compute Pipelines, Fetch Transport & CesiumServiceWorker", () => {
  let nagaValidateWgsl = null;

  before(async () => {
    const nagaGluePath = path.join(
      engineSourceDir,
      "ThirdParty/naga-wasm/naga_wasm.js",
    );
    const nagaWasmPath = path.join(
      engineSourceDir,
      "ThirdParty/naga-wasm/naga_wasm_bg.wasm",
    );
    if (existsSync(nagaGluePath) && existsSync(nagaWasmPath)) {
      const nagaMod = await import(pathToFileURL(nagaGluePath).href);
      const wasmBytes = readFileSync(nagaWasmPath);
      if (typeof nagaMod.initSync === "function") {
        nagaMod.initSync({ module: wasmBytes });
      } else if (typeof nagaMod.default === "function") {
        await nagaMod.default(wasmBytes);
      }
      nagaValidateWgsl = nagaMod.validate_wgsl ?? nagaMod.parse_wgsl ?? null;
    }
  });

  it("compiles and validates all 6 Wave 4 WGSL compute shaders and planetary WeatherParticles via Naga WASM", async () => {
    const shaderFiles = [
      "Shaders/WebGPU/Compute/IndirectDrawCompaction.wgsl",
      "Shaders/WebGPU/Compute/RadixSortSubgroup.wgsl",
      "Shaders/WebGPU/Compute/GaussianSplatPreprocess.wgsl",
      "Shaders/WebGPU/Compute/ModelDeformPrepass.wgsl",
      "Shaders/WebGPU/Compute/ParticleSimulate.wgsl",
      "Shaders/WebGPU/Compute/PointCloudAtomicSplat.wgsl",
      "Shaders/WebGPU/Compute/WeatherParticles.wgsl",
      "Shaders/WebGPU/Compute/WeatherParticleRender.wgsl",
    ];

    const subgroupPolyfill = `
fn subgroupExclusiveAdd(v: u32) -> u32 { return v; }
fn subgroupAdd(v: u32) -> u32 { return v; }
fn subgroupElect() -> bool { return true; }
fn subgroupBroadcastFirst(v: u32) -> u32 { return v; }
`;

    for (const rel of shaderFiles) {
      const raw = readFileSync(path.join(engineSourceDir, rel), "utf8");
      const portable = raw.replace(
        /(?:\/\/>>)?\/\/ __SUBGROUP_BLOCK_START__[\s\S]*?(?:\/\/>>)?\/\/ __SUBGROUP_BLOCK_END__/,
        "// stripped",
      );
      if (nagaValidateWgsl) {
        const res = nagaValidateWgsl(portable);
        if (res && typeof res === "object" && "valid" in res) {
          assert.equal(
            res.valid,
            true,
            `Naga rejected ${rel}: ${JSON.stringify(res)}`,
          );
        }
        if (raw.includes("__SUBGROUP_BLOCK_START__")) {
          const sgRes = nagaValidateWgsl(`${subgroupPolyfill}\n${raw}`);
          if (sgRes && typeof sgRes === "object" && "valid" in sgRes) {
            assert.equal(
              sgRes.valid,
              true,
              `Naga rejected subgroup block in ${rel}: ${JSON.stringify(sgRes)}`,
            );
          }
        }
      }
      assert.ok(
        portable.includes("@compute") ||
          (portable.includes("@vertex") && portable.includes("@fragment")),
        `${rel} must define @compute or @vertex/@fragment`,
      );
    }

    // Verify exact IEEE-754 f32 quantizer and overflow-free unsigned depth epsilon in PointCloudAtomicSplat.wgsl:
    const pcSrc = readFileSync(
      path.join(
        engineSourceDir,
        "Shaders/WebGPU/Compute/PointCloudAtomicSplat.wgsl",
      ),
      "utf8",
    );
    assert.ok(pcSrc.includes("4294967040.0"));
    assert.equal(pcSrc.includes("4294967293.0"), false);
    assert.equal(pcSrc.includes("myDepth + epsTicks"), false);
    assert.equal(pcSrc.includes("winningDepth + epsTicks"), false);

    // Verify subgroupSpine covers minSubgroupSize == 4 (256 / 4 == 64 subgroups):
    const radixSrc = readFileSync(
      path.join(
        engineSourceDir,
        "Shaders/WebGPU/Compute/RadixSortSubgroup.wgsl",
      ),
      "utf8",
    );
    assert.ok(radixSrc.includes("subgroupSpine: array<u32, 64>"));
  });

  it("executes two-phase zero-readback GPU occlusion compaction & grows WebGPUIndirectDrawManager beyond 4096 draws", async () => {
    const { WebGPUIndirectDrawManager } = await import(
      pathToFileURL(
        path.join(
          engineSourceDir,
          "Renderer/WebGPU/WebGPUIndirectDrawManager.ts",
        ),
      ).href
    );
    const { WebGPUHiZOcclusionDispatcher } = await import(
      pathToFileURL(
        path.join(
          engineSourceDir,
          "Renderer/WebGPU/WebGPUHiZOcclusionDispatcher.ts",
        ),
      ).href
    );
    const { WebGPUTwoPhaseOcclusionDispatcher } = await import(
      pathToFileURL(
        path.join(
          engineSourceDir,
          "Renderer/WebGPU/WebGPUTwoPhaseOcclusionDispatcher.ts",
        ),
      ).href
    );

    const { device, passes, copies } = createRecordingGpuDevice();

    // Dynamic auto-growth (opt-in on WebGPUIndirectDrawManager):
    const indirectMgr = new WebGPUIndirectDrawManager(device, {
      autoGrow: true,
    });
    indirectMgr.beginFrame();
    const batchCmds = [];
    for (let i = 0; i < 6000; i++) {
      batchCmds.push({
        indexCount: 36,
        instanceCount: 1,
        firstIndex: i * 36,
        baseVertex: 0,
        firstInstance: 0,
      });
    }
    const firstIdx = indirectMgr.submitBatch(batchCmds);
    assert.equal(firstIdx, 0);
    assert.equal(indirectMgr.drawCount, 6000);
    assert.ok(indirectMgr.getStats().maxDrawCalls >= 8192);
    indirectMgr.flush();

    // Explicit non-autogrow cap still enforces overflow return -1:
    const cappedMgr = new WebGPUIndirectDrawManager(device, {
      maxDrawCalls: 2,
      autoGrow: false,
    });
    cappedMgr.beginFrame();
    assert.equal(
      cappedMgr.submitBatch(batchCmds.slice(0, 3)),
      -1,
      "explicit fixed cap must reject overflowing batch",
    );

    // Two-phase GPU occlusion dispatch with zero staging readback:
    const hiZ = new WebGPUHiZOcclusionDispatcher(device);
    hiZ.setHiZShaderSource(
      readFileSync(
        path.join(engineSourceDir, "Shaders/WebGPU/Compute/HiZPyramid.wgsl"),
        "utf8",
      ),
    );
    hiZ.setOcclusionShaderSource(
      readFileSync(
        path.join(engineSourceDir, "Shaders/WebGPU/Compute/OcclusionTest.wgsl"),
        "utf8",
      ),
    );
    assert.equal(hiZ.allocate(512, 512, 1024), true);

    const twoPhase = new WebGPUTwoPhaseOcclusionDispatcher(device);
    await twoPhase.initialize();

    const encoder = device.createCommandEncoder();
    const p1 = twoPhase.encodePhase1Compaction(
      encoder,
      indirectMgr.indirectBuffer,
      512,
      true,
    );
    assert.ok(p1);
    assert.equal(p1.maxDraws, 512);

    const depthTex = device.createTexture({
      label: "SceneDepth",
      size: { width: 512, height: 512, depthOrArrayLayers: 1 },
      format: "r32float",
    });
    const soa = {
      centerX: new Float32Array(512),
      centerY: new Float32Array(512),
      centerZ: new Float32Array(512).fill(-50),
      radius: new Float32Array(512).fill(5),
      count: 512,
    };
    const vp = new Float32Array(16);
    vp[0] = 1;
    vp[5] = 1;
    vp[10] = 1;
    vp[15] = 1;

    const p2 = twoPhase.encodePhase2Disocclusion(
      encoder,
      hiZ,
      depthTex.createView(),
      soa,
      {
        viewProjection: vp,
        screenWidth: 512,
        screenHeight: 512,
        nearPlane: 0.1,
        farPlane: 10000,
        mip0IsDepthFormat: false,
      },
      indirectMgr.indirectBuffer,
      512,
      1,
      true,
    );
    assert.ok(p2);
    assert.equal(twoPhase.getStatistics().phase1Dispatches, 1);
    assert.equal(twoPhase.getStatistics().phase2Dispatches, 1);
    // Verify GPU-only visibility history advance copy occurred without staging readback:
    assert.equal(
      copies.some(
        (c) =>
          c.src?.label === "Occlusion_Visibility" &&
          c.dst?.label === "TwoPhase_PrevVisibility",
      ),
      true,
    );
    assert.equal(
      copies.some((c) => String(c.dst?.label).includes("VisibilityStaging")),
      false,
      "Two-phase zero-readback path must never copy into MAP_READ staging buffers",
    );
    assert.ok(passes.length >= 6);

    twoPhase.destroy();
    hiZ.destroy();
    indirectMgr.destroy();
    cappedMgr.destroy();
  });

  it("encodes 4-pass subgroup GPU radix sort & Gaussian splat preprocess, glTF deform, GPU particles, and atomic point-cloud splatting", async () => {
    const { WebGPURadixSortDispatcher } = await import(
      pathToFileURL(
        path.join(
          engineSourceDir,
          "Renderer/WebGPU/WebGPURadixSortDispatcher.ts",
        ),
      ).href
    );
    const { WebGPUModelDeformDispatcher } = await import(
      pathToFileURL(
        path.join(
          engineSourceDir,
          "Renderer/WebGPU/WebGPUModelDeformDispatcher.ts",
        ),
      ).href
    );
    const { WebGPUParticleComputeDispatcher } = await import(
      pathToFileURL(
        path.join(
          engineSourceDir,
          "Renderer/WebGPU/WebGPUParticleComputeDispatcher.ts",
        ),
      ).href
    );
    const { WebGPUPointCloudSplatDispatcher } = await import(
      pathToFileURL(
        path.join(
          engineSourceDir,
          "Renderer/WebGPU/WebGPUPointCloudSplatDispatcher.ts",
        ),
      ).href
    );

    const { device, passes } = createRecordingGpuDevice({ subgroups: true });
    const encoder = device.createCommandEncoder();

    // 1. 4-pass 8-bit subgroup radix sort + Gaussian Splatting preprocess:
    const radix = new WebGPURadixSortDispatcher(device);
    radix.initialize();
    assert.equal(radix.getStatistics().useSubgroups, true);

    const splatBuf = device.createBuffer({
      label: "PackedSplats",
      size: 1000 * 32,
      usage: globalThis.GPUBufferUsage.STORAGE,
    });
    const dstIdxBuf = device.createBuffer({
      label: "SortedSplatIndices",
      size: 1000 * 4,
      usage:
        globalThis.GPUBufferUsage.STORAGE | globalThis.GPUBufferUsage.COPY_DST,
    });
    const ident = new Float32Array(16);
    ident[0] = 1;
    ident[5] = 1;
    ident[10] = 1;
    ident[15] = 1;
    const splatOut = radix.preprocessAndSortGaussianSplats(encoder, {
      splatBuffer: splatBuf,
      splatCount: 1000,
      layoutPacked: true,
      mvpRelativeToEye: ident,
      modelViewRelativeToEye: ident,
      encodedCameraHigh: { x: 0, y: 0, z: 0 },
      encodedCameraLow: { x: 0, y: 0, z: 0 },
      destinationIndexBuffer: dstIdxBuf,
    });
    assert.ok(splatOut);
    assert.equal(splatOut.sortedIndicesBuffer, dstIdxBuf);
    assert.equal(radix.getStatistics().splatPreprocessDispatches, 1);
    assert.equal(radix.getStatistics().sortDispatches, 1);

    // 2. Unbounded (> 8 morph targets) + 4-joint glTF compute deformation pre-pass:
    const deform = new WebGPUModelDeformDispatcher(device);
    const morphTargetCount = 12; // Exceeds legacy 8-target UBO limit
    const vertexCount = 64;
    const handle = deform.createPrimitiveResources({
      vertexCount,
      positions: new Float32Array(vertexCount * 3),
      normals: new Float32Array(vertexCount * 3),
      morphDeltas: new Float32Array(vertexCount * 12 * morphTargetCount),
      morphTargetCount,
      jointIndices: new Uint16Array(vertexCount * 4),
      jointWeights: new Float32Array(vertexCount * 4).fill(0.25),
      jointCount: 4,
    });
    assert.equal(handle.morphTargetCount, 12);
    assert.equal(
      deform.dispatchDeform(encoder, handle, {
        morphWeights: new Float32Array(12).fill(0.5),
        jointMatrices: new Float32Array(64).fill(1),
      }),
      true,
    );
    handle.destroy();

    // 3. Subgroup GPU ParticleSystem compute simulator:
    const particles = new WebGPUParticleComputeDispatcher(device);
    const pOut = particles.dispatchStep(encoder, 2048, {
      deltaTime: 0.016,
      emitCount: 64,
    });
    assert.ok(pOut);
    assert.equal(particles.getStatistics().useSubgroups, true);

    // 4. Potree-2.0 atomic point-cloud splatting:
    const pcSplat = new WebGPUPointCloudSplatDispatcher(device);
    const pcOut = pcSplat.dispatch(encoder, {
      positionsHigh: new Float32Array(300 * 3),
      positionsLow: new Float32Array(300 * 3),
      packedColors: new Uint32Array(300).fill(0xff00ff00),
      pointCount: 300,
      width: 128,
      height: 128,
      mvpRelativeToEye: ident,
      encodedCameraHigh: { x: 0, y: 0, z: 0 },
      encodedCameraLow: { x: 0, y: 0, z: 0 },
      reverseZ: true,
    });
    assert.ok(pcOut);
    assert.equal(pcOut.width, 128);
    assert.ok(passes.length >= 8);

    radix.destroy();
    deform.destroy();
    particles.destroy();
    pcSplat.destroy();
  });

  it("fixes planetary ECEF radial gravity in WebGPUWeatherRenderer and eliminates per-particle Color GC churn in ParticleSystem", async () => {
    const { updateWeatherParticles, destroyWeatherResources } = await import(
      pathToFileURL(
        path.join(engineSourceDir, "Renderer/WebGPU/WebGPUWeatherRenderer.ts"),
      ).href
    );
    const { device } = createRecordingGpuDevice();
    const fakeContext = {
      _device: device,
      webgpuComputePipelineCache: null,
    };
    // Camera over Grand Canyon in WGS84 ECEF (~ -1.82e6, -4.77e6, +3.74e6, alt 2200 m):
    const camPos = { x: -1820000, y: -4770000, z: 3740000 };
    const camLon = Math.atan2(camPos.y, camPos.x);
    const camLat = Math.atan2(camPos.z, Math.hypot(camPos.x, camPos.y));
    updateWeatherParticles(
      fakeContext,
      {
        camera: {
          positionWC: camPos,
          positionCartographic: {
            longitude: camLon,
            latitude: camLat,
            height: 2200,
          },
        },
        deltaTime: 0.016,
      },
      {
        enabled: true,
        type: "rain",
        intensity: 0.8,
        groundAltitude: 1000,
        maxParticles: 1024,
      },
    );

    const ub = fakeContext._weatherCache.uniformData;
    // Gravity xyz is in floats [8, 9, 10]; must point radially inward (-camPos / |camPos|), NOT (0, -1, 0):
    const camLen = Math.hypot(camPos.x, camPos.y, camPos.z);
    assert.ok(Math.abs(ub[8] - -camPos.x / camLen) < 1e-5);
    assert.ok(Math.abs(ub[9] - -camPos.y / camLen) < 1e-5);
    assert.ok(Math.abs(ub[10] - -camPos.z / camLen) < 1e-5);
    // Relative ground altitude (float 20) must be `1000 - 2200 = -1200`, NOT `1000 - (-4.77e6)`:
    assert.ok(Math.abs(ub[20] - -1200) < 1e-3);
    destroyWeatherResources(fakeContext);

    // Verify ParticleSystem zero-GC Color.lerp reuse across 500 particle updates:
    const Color = (
      await import(pathToFileURL(path.join(coreSourceDir, "Color.js")).href)
    ).default;
    const ParticleSystem = (
      await import(
        pathToFileURL(path.join(engineSourceDir, "Scene/ParticleSystem.js"))
          .href
      )
    ).default;
    const CircleEmitter = (
      await import(
        pathToFileURL(path.join(engineSourceDir, "Scene/CircleEmitter.js")).href
      )
    ).default;

    const lerpScratchRefs = new Set();
    const origLerp = Color.lerp;
    Color.lerp = function (start, end, t, result) {
      lerpScratchRefs.add(result);
      return origLerp(start, end, t, result);
    };
    try {
      const ps = new ParticleSystem({
        image: "fake.png",
        emitter: new CircleEmitter(2.0),
        emissionRate: 200,
        startColor: Color.RED,
        endColor: Color.BLUE,
      });
      // Inject lightweight mock billboard collection to run particle updates in Node:
      ps._billboardCollection = {
        add() {
          return {
            _color: new Color(),
            set color(v) {
              Color.clone(v, this._color);
            },
            get color() {
              return this._color;
            },
            imageSize: { x: 1, y: 1 },
          };
        },
        remove() {},
        update() {},
        destroy() {},
      };
      const JulianDate = (
        await import(
          pathToFileURL(path.join(coreSourceDir, "JulianDate.js")).href
        )
      ).default;
      const t0 = JulianDate.now();
      const t1 = JulianDate.addSeconds(t0, 0.25, new JulianDate());
      const t2 = JulianDate.addSeconds(t0, 0.5, new JulianDate());
      ps.update({ time: t0 });
      ps.update({ time: t1 });
      ps.update({ time: t2 });
      assert.equal(
        lerpScratchRefs.size,
        1,
        "ParticleSystem must reuse a single scratch Color across all particle updates",
      );
    } finally {
      Color.lerp = origLerp;
    }
  });

  it("compiles declarative Cesium3DTileStyle expressions to WGSL + Naga-valid shader code and updates $param uniforms in O(1)", async () => {
    const { compileTileStyleToWGSL, updateTileStyleUniforms } = await import(
      pathToFileURL(
        path.join(engineSourceDir, "Scene/Model/TileStyleWGSLCompiler.ts"),
      ).href
    );

    const compiled = compileTileStyleToWGSL({
      properties: [
        { propertyId: "height", fieldName: "height", wgslType: "f32" },
        { propertyId: "floors", fieldName: "floors", wgslType: "i32" },
      ],
      show: "${height} >= $minHeight && ${floors} > 2",
      color: {
        conditions: [
          ["${height} > $tallCutoff", "color('#ff3300', $opacity)"],
          ["${height} > 50", "rgb(64, 180, 255)"],
          ["true", "color('white', 0.85)"],
        ],
      },
      pointSize: "clamp(${height} * 0.05, 2.0, 12.0)",
      uniformValues: {
        minHeight: 10,
        tallCutoff: 120,
        opacity: 0.9,
      },
    });

    assert.equal(compiled.compilable, true);
    assert.deepEqual(compiled.referencedProperties.sort(), [
      "floors",
      "height",
    ]);
    assert.ok(Math.abs(compiled.uniformData[0] - 10) < 1e-6);
    assert.ok(Math.abs(compiled.uniformData[1] - 120) < 1e-6);
    assert.ok(Math.abs(compiled.uniformData[2] - 0.9) < 1e-6);

    updateTileStyleUniforms(compiled, { minHeight: 42.5, opacity: 0.5 });
    assert.ok(Math.abs(compiled.uniformData[0] - 42.5) < 1e-6);
    assert.ok(Math.abs(compiled.uniformData[2] - 0.5) < 1e-6);

    // Validate generated WGSL with Naga alongside a concrete `Metadata` struct:
    if (nagaValidateWgsl) {
      const fullWgsl = `struct Metadata { height: f32, floors: i32 };\n${compiled.wgslCode}`;
      const res = nagaValidateWgsl(fullWgsl);
      if (res && typeof res === "object" && "valid" in res) {
        assert.equal(res.valid, true);
      }
    }

    // Regex expressions must cleanly fall back (`compilable: false`):
    const fallback = compileTileStyleToWGSL({
      properties: [{ propertyId: "name", fieldName: "name", wgslType: "f32" }],
      show: "regExp('^Bldg').test(${name})",
    });
    assert.equal(fallback.compilable, false);
    assert.ok(fallback.fallbackReason?.includes("show:"));
  });

  it("routes Resource HTTP requests through modern fetch() + AbortController + priority: 'low' while preserving XHR test-spy compatibility", async () => {
    const Resource = (
      await import(
        pathToFileURL(path.join(engineSourceDir, "Core/Resource.js")).href
      )
    ).default;
    const Request = (
      await import(
        pathToFileURL(path.join(engineSourceDir, "Core/Request.js")).href
      )
    ).default;
    const RequestScheduler = (
      await import(
        pathToFileURL(path.join(engineSourceDir, "Core/RequestScheduler.js"))
          .href
      )
    ).default;
    const RequestErrorEvent = (
      await import(
        pathToFileURL(path.join(engineSourceDir, "Core/RequestErrorEvent.js"))
          .href
      )
    ).default;

    const capturedCalls = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      capturedCalls.push({ url, init });
      if (String(url).includes("/abort-me")) {
        const { promise, reject } = Promise.withResolvers();
        init.signal.addEventListener("abort", () => {
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        });
        return promise;
      }
      if (String(url).includes("/status-404")) {
        return new Response("missing-tile", {
          status: 404,
          headers: { "x-tile-err": "1" },
        });
      }
      return new Response(JSON.stringify({ ok: true, tile: 7 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const prevFetchTransport = Resource.useFetchTransport;
    Resource.useFetchTransport = true;
    try {
      Resource.resetTransportTelemetry();
      // Background throttled prefetch with large distance -> priority: "low":
      const lowReq = new Request({
        throttle: true,
        priority: 50000,
      });
      const res = new Resource({
        url: "https://tiles.example.com/12/34/56.json",
        request: lowReq,
      });
      const pendingJson = res.fetchJson();
      RequestScheduler.update();
      const data = await pendingJson;
      assert.deepEqual(data, { ok: true, tile: 7 });
      assert.equal(capturedCalls.length, 1);
      assert.equal(capturedCalls[0].init.priority, "low");
      assert.equal("importance" in capturedCalls[0].init, false);
      assert.ok(capturedCalls[0].init.signal instanceof AbortSignal);

      // AbortController cancellation via Request.cancelFunction:
      const cancelReq = new Request();
      const slowRes = new Resource({
        url: "https://tiles.example.com/abort-me.b3dm",
        request: cancelReq,
      });
      const pending = slowRes.fetchArrayBuffer();
      assert.equal(typeof cancelReq.cancelFunction, "function");
      cancelReq.cancelFunction();
      assert.equal(capturedCalls[1].init.signal.aborted, true);
      void pending;

      // 404 rejects with RequestErrorEvent carrying parsed headers:
      await assert.rejects(
        () =>
          Resource.fetchText({
            url: "https://tiles.example.com/status-404",
          }),
        (err) =>
          err instanceof RequestErrorEvent &&
          err.statusCode === 404 &&
          err.responseHeaders["x-tile-err"] === "1",
      );
    } finally {
      Resource.useFetchTransport = prevFetchTransport;
      globalThis.fetch = origFetch;
    }
  });

  it("verifies CesiumServiceWorker token-canonicalized caching, opaque rejection, Range 206 coalescing, Ion SWR + single-flight 401, and opt-in COOP/COEP", async () => {
    const swMod = await import(
      pathToFileURL(
        path.join(engineSourceDir, "Workers/cesiumServiceWorker.js"),
      ).href
    );

    // 1. Base64 '=' padding preserved while volatile tokens strip deterministically:
    const c1 = swMod.canonicalizeTileCacheUrl(
      "https://assets.ion.cesium.com/96188/tiles/0/0/0.b3dm?v=2&access_token=eyJhbGci.eyJzdWI==&session=abc",
    );
    const c2 = swMod.canonicalizeTileCacheUrl(
      "https://assets.ion.cesium.com/96188/tiles/0/0/0.b3dm?access_token=ROTATED_NEW_TOKEN==&v=2",
    );
    assert.equal(c1.canonicalUrl, c2.canonicalUrl);
    assert.equal(
      c1.canonicalUrl,
      "https://assets.ion.cesium.com/96188/tiles/0/0/0.b3dm?v=2",
    );
    assert.equal(c1.hadAuthParam, true);

    // 2. Opaque responses (status 0 / type opaque) and POST requests are rejected:
    assert.equal(
      swMod.shouldCacheTileResponse("GET", { status: 0, type: "opaque" }),
      false,
    );
    assert.equal(
      swMod.shouldCacheTileResponse("POST", {
        status: 200,
        type: "basic",
        headers: new Headers(),
      }),
      false,
    );

    // 3. Token-rotated tile hits CacheFirst after entitlement is established:
    let netCount = 0;
    const mockFetch = async (reqOrUrl, init) => {
      netCount++;
      const url = typeof reqOrUrl === "string" ? reqOrUrl : reqOrUrl.url;
      const hdrs = new Headers(
        init?.headers ??
          (typeof reqOrUrl === "object" ? reqOrUrl.headers : undefined),
      );
      const range = hdrs.get("range");
      if (range) {
        const parsed = swMod.parseByteRangeHeader(range);
        const total = 262144;
        const full = new Uint8Array(total);
        for (let i = 0; i < total; i++) {
          full[i] = i & 0xff;
        }
        const slice = full.subarray(parsed.start, parsed.end + 1);
        return new Response(slice, {
          status: 206,
          headers: {
            "Content-Range": `bytes ${parsed.start}-${parsed.end}/${total}`,
          },
        });
      }
      if (url.includes("/endpoint")) {
        return new Response(
          JSON.stringify({ url: "https://assets/1", accessToken: "t1" }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      }
      return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
    };

    const router = swMod.createServiceWorkerFetchHandler({
      maxEntries: 32,
      coalesceWindowMs: 5,
      enableCrossOriginIsolation: false,
    });

    const r1 = await router.handleFetch(
      new Request(
        "https://assets.ion.cesium.com/96188/0.b3dm?access_token=tokA",
      ),
      mockFetch,
    );
    assert.equal(r1.status, 200);
    assert.equal(netCount, 1);

    // Rotated token hits canonical cache with 0 network calls:
    const r2 = await router.handleFetch(
      new Request(
        "https://assets.ion.cesium.com/96188/0.b3dm?access_token=tokB_rotated",
      ),
      mockFetch,
    );
    assert.equal((await r2.arrayBuffer()).byteLength, 4);
    assert.equal(netCount, 1);

    // 4. Concurrent HTTP Range requests within 4ms coalesce into 1 network fetch & synthesize exact 206 slices:
    const [sliceA, sliceB] = await Promise.all([
      router.handleFetch(
        new Request("https://cdn.example.com/world.pmtiles", {
          headers: { Range: "bytes=100-199" },
        }),
        mockFetch,
      ),
      router.handleFetch(
        new Request("https://cdn.example.com/world.pmtiles", {
          headers: { Range: "bytes=1024-1279" },
        }),
        mockFetch,
      ),
    ]);
    assert.equal(sliceA.status, 206);
    assert.equal(sliceB.status, 206);
    assert.equal(router.getStatistics().coalescedNetworkFetches, 1);
    const bytesA = new Uint8Array(await sliceA.arrayBuffer());
    assert.equal(bytesA.byteLength, 100);
    assert.equal(bytesA[0], 100);
    assert.equal(bytesA[99], 199);

    // Subsequent Range within cached 64 KiB block hits memory with 0 network fetches:
    const sliceC = await router.handleFetch(
      new Request("https://cdn.example.com/world.pmtiles", {
        headers: { Range: "bytes=500-515" },
      }),
      mockFetch,
    );
    assert.equal(sliceC.status, 206);
    assert.equal(router.getStatistics().rangeHits, 1);
    assert.equal(router.getStatistics().coalescedNetworkFetches, 1);
    // Public Range requests must never pollute session entitlement scopes:
    assert.equal(
      router.hasValidEntitlement("https://cdn.example.com/world.pmtiles"),
      false,
    );

    // Cold-start authenticated Range request grants entitlement, enabling rotated-token Range coalescing:
    assert.equal(
      router.hasValidEntitlement(
        "https://assets.ion.cesium.com/77777/archive.pmtiles",
      ),
      false,
    );
    const authRangeCold = await router.handleFetch(
      new Request(
        "https://assets.ion.cesium.com/77777/archive.pmtiles?access_token=coldTok1",
        { headers: { Range: "bytes=64-127" } },
      ),
      mockFetch,
    );
    assert.equal(authRangeCold.status, 206);
    assert.equal(
      router.hasValidEntitlement(
        "https://assets.ion.cesium.com/77777/archive.pmtiles",
      ),
      true,
    );
    const authRangeWarm = await router.handleFetch(
      new Request(
        "https://assets.ion.cesium.com/77777/archive.pmtiles?access_token=rotatedTok2",
        { headers: { Range: "bytes=128-191" } },
      ),
      mockFetch,
    );
    assert.equal(authRangeWarm.status, 206);
    assert.equal(router.getStatistics().coalescedNetworkFetches, 2);
    const netBeforeCachedAuthRange = netCount;
    const authRangeHit = await router.handleFetch(
      new Request(
        "https://assets.ion.cesium.com/77777/archive.pmtiles?access_token=rotatedTok3",
        { headers: { Range: "bytes=256-319" } },
      ),
      mockFetch,
    );
    assert.equal(authRangeHit.status, 206);
    assert.equal(netCount, netBeforeCachedAuthRange);
    assert.equal(router.getStatistics().rangeHits, 2);

    // 5. Single-flight 401 refresh deduplicates 20 concurrent callers into 1 refresh call:
    let refreshCalls = 0;
    const tokens = await Promise.all(
      Array.from({ length: 20 }, () =>
        router.ionCoordinator.refreshTokenSingleFlight(
          "asset-96188",
          async () => {
            refreshCalls++;
            await new Promise((r) => setTimeout(r, 10));
            return "fresh-jwt-token";
          },
        ),
      ),
    );
    assert.equal(refreshCalls, 1);
    assert.equal(
      tokens.every((t) => t === "fresh-jwt-token"),
      true,
    );
    assert.equal(router.getStatistics().deduplicatedWaiters, 19);

    // 6. COOP/COEP headers are absent by default and injected only when opted in:
    const navDefault = swMod.applyCrossOriginIsolationHeaders(
      new Response("<html></html>", { status: 200 }),
      { enableCrossOriginIsolation: false },
    );
    assert.equal(navDefault.headers.get("Cross-Origin-Opener-Policy"), null);

    const navIsolated = swMod.applyCrossOriginIsolationHeaders(
      new Response("<html></html>", { status: 200 }),
      { enableCrossOriginIsolation: true, coepPolicy: "credentialless" },
    );
    assert.equal(
      navIsolated.headers.get("Cross-Origin-Opener-Policy"),
      "same-origin",
    );
    assert.equal(
      navIsolated.headers.get("Cross-Origin-Embedder-Policy"),
      "credentialless",
    );
  });

  it("projects GeoJSON & static/time-sampled CZML coordinates into transferable Float64Arrays, loads Build/Cesium/index.cjs without self/onmessage pollution, and yields cooperatively", async () => {
    const hadSelf = "self" in globalThis;
    const prevSelf = globalThis.self;
    if (hadSelf) {
      delete globalThis.self;
    }
    try {
      // 1. Main-thread / Node CJS import safety: zero `self` requirement and zero `onmessage` clobber!
      const unminCjsPath = path.join(
        repoRoot,
        "Build/CesiumUnminified/index.cjs",
      );
      const minCjsPath = path.join(repoRoot, "Build/Cesium/index.cjs");
      const requireCjs = createRequire(import.meta.url);
      if (existsSync(unminCjsPath)) {
        const cjsUnmin = requireCjs(unminCjsPath);
        assert.equal(
          typeof cjsUnmin.DataSourceIngestClient?.ingestCzmlOffThread,
          "function",
        );
        assert.equal("self" in globalThis, false);
        assert.equal(globalThis.onmessage, undefined);
      }
      if (
        existsSync(minCjsPath) &&
        (!existsSync(unminCjsPath) ||
          statSync(minCjsPath).mtimeMs >= statSync(unminCjsPath).mtimeMs)
      ) {
        const cjsMin = requireCjs(minCjsPath);
        assert.equal(
          typeof cjsMin.DataSourceIngestClient?.ingestCzmlOffThread,
          "function",
        );
        assert.equal("self" in globalThis, false);
        assert.equal(globalThis.onmessage, undefined);
      }

      const { ingestDataSourceKernel } = await import(
        pathToFileURL(
          path.join(engineSourceDir, "DataSources/ingestDataSourceKernel.ts"),
        ).href
      );
      const DataSourceIngestClient = (
        await import(
          pathToFileURL(
            path.join(engineSourceDir, "DataSources/DataSourceIngestClient.ts"),
          ).href
        )
      ).default;
      const TileJsonIngestClient = await import(
        pathToFileURL(
          path.join(engineSourceDir, "Scene/TileJsonIngestClient.ts"),
        ).href
      );
      const { FrameBudgetYielder } = await import(
        pathToFileURL(path.join(engineSourceDir, "Core/YieldScheduler.ts")).href
      );
      const CzmlDataSource = (
        await import(
          pathToFileURL(
            path.join(engineSourceDir, "DataSources/CzmlDataSource.js"),
          ).href
        )
      ).default;
      const Cartesian3 = (
        await import(
          pathToFileURL(path.join(coreSourceDir, "Cartesian3.js")).href
        )
      ).default;
      const JulianDate = (
        await import(
          pathToFileURL(path.join(coreSourceDir, "JulianDate.js")).href
        )
      ).default;
      assert.equal("self" in globalThis, false);
      assert.equal(globalThis.onmessage, undefined);

      // 2. GeoJSON kernel projection:
      const transfers = [];
      const geoOut = ingestDataSourceKernel(
        {
          format: "geojson",
          payload: JSON.stringify({
            type: "FeatureCollection",
            features: [
              {
                type: "Feature",
                id: "pt-1",
                properties: { elevation: 120 },
                geometry: {
                  type: "Point",
                  coordinates: [-122.4194, 37.7749, 50],
                },
              },
              {
                type: "Feature",
                id: "poly-1",
                properties: { zone: "A" },
                geometry: {
                  type: "Polygon",
                  coordinates: [
                    [
                      [0, 0, 0],
                      [1, 0, 0],
                      [1, 1, 0],
                      [0, 0, 0],
                    ],
                  ],
                },
              },
            ],
          }),
        },
        transfers,
      );
      assert.equal(geoOut.featureCount, 2);
      assert.equal(geoOut.totalVertices, 5);
      assert.equal(transfers.length, 4);
      // At (0, 0, 0), WGS84 ECEF X == 6378137.0:
      assert.ok(Math.abs(geoOut.ecefPositions[3] - 6378137.0) < 1e-6);

      // 3. CZML static [lon, lat, h] + numeric 4-stride [t, lon, lat, h] (both 12-float & 8-float)
      //    + ISO-8601 string-timed 4-stride trajectories must match CzmlDataSource.load to < 1e-6 m:
      const czmlPackets = [
        { id: "document", version: "1.0" },
        {
          id: "static-beacon",
          position: {
            cartographicDegrees: [-112.1129, 36.0544, 2100],
          },
        },
        {
          id: "traj-numeric-3samples",
          position: {
            epoch: "2026-11-20T00:00:00Z",
            cartographicDegrees: [
              0, -112.1, 36.1, 1500, 60, -112.0, 36.2, 1600, 120, -111.9, 36.3,
              1700,
            ],
          },
        },
        {
          id: "traj-numeric-2samples",
          position: {
            epoch: "2026-11-20T00:00:00Z",
            cartographicDegrees: [0, -122.4, 37.7, 100, 30, -122.3, 37.8, 250],
          },
        },
        {
          id: "traj-iso-2samples",
          position: {
            cartographicDegrees: [
              "2026-11-20T00:00:00Z",
              10.0,
              45.0,
              500,
              "2026-11-20T00:01:00Z",
              10.1,
              45.1,
              600,
            ],
          },
        },
      ];

      const { dataSource: offThreadCzml, stats: czmlStats } =
        await DataSourceIngestClient.ingestCzmlOffThread(
          JSON.stringify(czmlPackets),
          { useWorker: false },
        );
      assert.equal(czmlStats.featureCount, 5);
      assert.equal(czmlStats.totalVertices, 8);

      const refCzml = await CzmlDataSource.load(
        JSON.parse(JSON.stringify(czmlPackets)),
      );
      const tEpoch = JulianDate.fromIso8601("2026-11-20T00:00:00Z");
      for (const offsetSec of [0, 30, 60, 120]) {
        const sampleTime = JulianDate.addSeconds(
          tEpoch,
          offsetSec,
          new JulianDate(),
        );
        for (const entityId of [
          "static-beacon",
          "traj-numeric-3samples",
          "traj-numeric-2samples",
          "traj-iso-2samples",
        ]) {
          const expected = refCzml.entities
            .getById(entityId)
            ?.position?.getValue(sampleTime);
          const actual = offThreadCzml.entities
            .getById(entityId)
            ?.position?.getValue(sampleTime);
          if (expected) {
            assert.ok(
              actual,
              `Expected defined position for ${entityId} at +${offsetSec}s`,
            );
            assert.ok(
              Cartesian3.distance(actual, expected) < 1e-6,
              `Trajectory mismatch for ${entityId} at +${offsetSec}s: ${Cartesian3.distance(actual, expected)} m`,
            );
          }
        }
      }

      // 4. TileJsonIngestClient main-thread fallback summary:
      const tileJsonSummary =
        await TileJsonIngestClient.parseJsonPayloadOffThread(
          new TextEncoder().encode(
            JSON.stringify({
              asset: { version: "1.1" },
              geometricError: 500,
              root: {
                boundingVolume: { sphere: [0, 0, 0, 100] },
                geometricError: 100,
                content: { uri: "root.glb" },
                children: [
                  {
                    boundingVolume: { sphere: [0, 0, 0, 50] },
                    geometricError: 10,
                    content: { uri: "child.glb" },
                  },
                ],
              },
            }),
          ).buffer,
          { useWorker: false },
        );
      assert.equal(tileJsonSummary.summary.tileCount, 2);
      assert.equal(tileJsonSummary.summary.contentUriCount, 2);

      // 5. Cooperative YieldScheduler budget check:
      const yielder = new FrameBudgetYielder(1);
      const start = Date.now();
      while (Date.now() - start < 4) {
        // busy slice > 1 ms
      }
      assert.equal(await yielder.maybeYield(), true);
      assert.equal(yielder.yieldCount, 1);
    } finally {
      if (hadSelf) {
        globalThis.self = prevSelf;
      }
    }
  });

  it("kills live esbuild runtime inertness mutants across Compute, Fetch priority, and ServiceWorker paths", async () => {
    // Mutant 1: Make planetary ECEF radial frame branch unreachable in WebGPUWeatherFrame.ts
    const weatherMutant = await loadMutatedModule(
      path.join(engineSourceDir, "Renderer/WebGPU/WebGPUWeatherRenderer.ts"),
      /WebGPUWeatherFrame\.ts$/,
      (src) =>
        src.replace(
          "if (mode === SceneMode.SCENE3D || mode === SceneMode.MORPHING) {",
          "if (false && (mode === SceneMode.SCENE3D || mode === SceneMode.MORPHING)) {",
        ),
    );
    const { device } = createRecordingGpuDevice();
    const mCtx = { _device: device, webgpuComputePipelineCache: null };
    const camPos = { x: -1820000, y: -4770000, z: 3740000 };
    const camLen = Math.hypot(camPos.x, camPos.y, camPos.z);
    weatherMutant.updateWeatherParticles(
      mCtx,
      {
        camera: {
          positionWC: camPos,
          positionCartographic: {
            longitude: Math.atan2(camPos.y, camPos.x),
            latitude: Math.atan2(camPos.z, Math.hypot(camPos.x, camPos.y)),
            height: 2200,
          },
        },
        deltaTime: 0.016,
      },
      { enabled: true, type: "rain", groundAltitude: 1000, maxParticles: 256 },
    );
    assert.throws(
      () => {
        assert.ok(
          Math.abs(mCtx._weatherCache.uniformData[8] - -camPos.x / camLen) <
            1e-5,
        );
      },
      assert.AssertionError,
      "Inertness mutant 1 must fail radial planetary gravity assertion",
    );

    // Mutant 2: Make low-priority background fetch hint unreachable in ResourceFetchTransport.js
    const transportMutant = await loadMutatedModule(
      path.join(engineSourceDir, "Core/ResourceFetchTransport.js"),
      /ResourceFetchTransport\.js$/,
      (src) =>
        src.replace(
          "request.priority >= LOW_PRIORITY_DISTANCE_THRESHOLD",
          "false && request.priority >= LOW_PRIORITY_DISTANCE_THRESHOLD",
        ),
    );
    assert.throws(
      () => {
        assert.equal(
          transportMutant.resolveFetchPriority(
            { throttle: true, priority: 50000 },
            undefined,
          ),
          "low",
        );
      },
      assert.AssertionError,
      "Inertness mutant 2 must fail background priority: 'low' assertion",
    );

    // Mutant 3: Make volatile auth-token stripping unreachable in cesiumServiceWorker.js
    const swMutant = await loadMutatedModule(
      path.join(engineSourceDir, "Workers/cesiumServiceWorker.js"),
      /cesiumServiceWorker\.js$/,
      (src) =>
        src.replace(
          "if (VOLATILE_AUTH_PARAMS.has(k.toLowerCase())) {",
          "if (false && VOLATILE_AUTH_PARAMS.has(k.toLowerCase())) {",
        ),
    );
    const mutA = swMutant.canonicalizeTileCacheUrl(
      "https://assets.ion.cesium.com/1/0.b3dm?access_token=tok1",
    );
    const mutB = swMutant.canonicalizeTileCacheUrl(
      "https://assets.ion.cesium.com/1/0.b3dm?access_token=tok2",
    );
    assert.throws(
      () => {
        assert.equal(mutA.canonicalUrl, mutB.canonicalUrl);
      },
      assert.AssertionError,
      "Inertness mutant 3 must fail token-canonicalized URL equality assertion",
    );
  });

  it("verifies Wave 4B visual & runtime repairs (WaterRegion preserveLandMask, string weatherType + frame-1 volume seed + scene-depth occlusion, ServiceWorker scope fallback, and Cesium3DTileStyleEngine WGSL cache) and kills inertness mutants", async () => {
    // 1. WaterClassificationProvider preserveLandMask: dry land stays 0, coastal SDF stays intact, interior >=128 promotes to 255
    const { CompositeWaterClassificationProvider } = await import(
      pathToFileURL(
        path.join(engineSourceDir, "Scene/WaterClassificationProvider.ts"),
      ).href
    );
    const rect = { west: 0.1, south: 1.08, east: 0.12, north: 1.1 };
    const compPreserve = new CompositeWaterClassificationProvider([], {
      waterRegions: {
        version: 1,
        _regions: [
          {
            west: 0.09,
            south: 1.07,
            east: 0.13,
            north: 1.11,
            waterType: "SEA",
            jerlovType: 4,
            maxDepthMeters: 220,
            preserveLandMask: true,
          },
        ],
      },
    });
    // Pure 1-byte dry land tile fast-exits without allocating 64x64 RGBA
    const pureLand = new Uint8Array([0]);
    assert.equal(compPreserve.augmentWaterMask(pureLand, rect, 64), undefined);

    // Mixed land (0), coastal SDF (64), and interior water (180)
    const mixedMask = new Uint8Array(64 * 64);
    for (let r = 0; r < 64; r++) {
      for (let c = 0; c < 64; c++) {
        mixedMask[r * 64 + c] = c < 20 ? 0 : c < 40 ? 64 : 180;
      }
    }
    const preservedOut = compPreserve.augmentWaterMask(mixedMask, rect, 64);
    assert.ok(preservedOut && preservedOut._rgbaHydroData);
    for (let c = 0; c < 64; c++) {
      const v = preservedOut[c];
      const rChan = preservedOut._rgbaHydroData[c * 4];
      assert.equal(rChan, v);
      if (c < 20) {
        assert.equal(
          v,
          0,
          "dry land texels must remain 0 under preserveLandMask",
        );
        assert.equal(
          preservedOut._rgbaHydroData[c * 4 + 1],
          0,
          "dry land texels must not receive water hydro metadata",
        );
      } else if (c < 40) {
        assert.equal(
          v,
          64,
          "coastal SDF feather must remain 64 under preserveLandMask",
        );
      } else {
        assert.equal(v, 255, "interior water >=128 must promote to 255");
      }
    }

    // 2. Weather string type resolution, cold-start volume seed, type-change buffer clear, & Reverse-Z scene depth binding
    const {
      updateWeatherParticles,
      renderWeatherParticles,
      destroyWeatherResources,
    } = await import(
      pathToFileURL(
        path.join(engineSourceDir, "Renderer/WebGPU/WebGPUWeatherRenderer.ts"),
      ).href
    );
    const { device, clearedBuffers } = (() => {
      const rec = createRecordingGpuDevice();
      const cleared = [];
      const origCreateEncoder = rec.device.createCommandEncoder.bind(
        rec.device,
      );
      rec.device.createCommandEncoder = (desc) => {
        const enc = origCreateEncoder(desc);
        enc.clearBuffer = (buf) => cleared.push(buf);
        return enc;
      };
      rec.device.createRenderPipeline = (desc) => ({ label: desc.label, desc });
      return { device: rec.device, clearedBuffers: cleared };
    })();

    const sceneDepthStub = { label: "scene-depth-sampleable-view" };
    const weatherCtx = {
      _device: device,
      _reverseZ: true,
      _depthStencilView: sceneDepthStub,
      _depthTextureView: { label: "canvas-dummy-depth" },
      presentationFormat: "bgra8unorm",
      depthFormat: "depth32float-stencil8",
      canvas: { width: 1280, height: 720 },
      webgpuComputePipelineCache: null,
      webgpuPipelineCache: null,
      uniformState: {
        modelViewProjectionRelativeToEye: new Float32Array([
          1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
        ]),
        previousViewProjection: new Float32Array([
          2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 1,
        ]),
      },
    };
    const fsPose = {
      camera: {
        positionWC: { x: -2500000, y: -4300000, z: 3900000 },
        positionCartographic: {
          longitude: Math.atan2(-4300000, -2500000),
          latitude: Math.atan2(3900000, Math.hypot(-2500000, -4300000)),
          height: 2450,
        },
        rightWC: { x: 1, y: 0, z: 0 },
        upWC: { x: 0, y: 0, z: 1 },
      },
      deltaTime: 0.02,
    };

    // Frame 1 ("rain"): eastAndSteps.w (slot 27) must be negative (-1) for cold-start volume seed with positive spawnVolume.y (150)
    updateWeatherParticles(weatherCtx, fsPose, {
      enabled: true,
      type: "rain",
      intensity: 0.9,
      spawnRadius: 300,
      groundAltitude: 1200,
      maxParticles: 512,
    });
    assert.equal(weatherCtx._weatherCache.uniformData[13], 150);
    assert.equal(weatherCtx._weatherCache.uniformData[27], -1);
    assert.equal(weatherCtx._weatherCache.uniformData[16], 0);
    assert.equal(clearedBuffers.length, 0);

    // Frame 2 ("rain", steady state): eastAndSteps.w (slot 27) >= 0 with positive spawnVolume.y (150)
    updateWeatherParticles(weatherCtx, fsPose, {
      enabled: true,
      type: "rain",
      intensity: 0.9,
      spawnRadius: 300,
      groundAltitude: 1200,
      maxParticles: 512,
    });
    assert.equal(weatherCtx._weatherCache.uniformData[13], 150);
    assert.ok(weatherCtx._weatherCache.uniformData[27] >= 0);

    // Frame 3 (switch to "snow"): re-seeds via eastAndSteps.w = -1 with typeId = 1
    updateWeatherParticles(weatherCtx, fsPose, {
      enabled: true,
      type: "snow",
      intensity: 0.95,
      spawnRadius: 300,
      groundAltitude: 1200,
      maxParticles: 512,
    });
    assert.equal(weatherCtx._weatherCache.uniformData[13], 150);
    assert.equal(weatherCtx._weatherCache.uniformData[27], -1);
    assert.equal(weatherCtx._weatherCache.uniformData[16], 1);
    assert.equal(clearedBuffers.length, 0);

    // Render pass binds sceneDepthStub, packs Reverse-Z depthMode = 2.0 (slot 19), u32 weatherType = 1 (slot 30), and preserves previousViewProjection at tail (slots 32..47)
    let drawArgs = null;
    const fakePass = {
      setPipeline() {},
      setBindGroup() {},
      draw(v, inst) {
        drawArgs = [v, inst];
      },
    };
    assert.equal(
      renderWeatherParticles(
        weatherCtx,
        fsPose,
        { enabled: true, type: "snow", intensity: 0.95, particleLifetime: 5.0 },
        fakePass,
      ),
      true,
    );
    assert.deepEqual(drawArgs, [6, 512]);
    assert.equal(weatherCtx._weatherCache.renderUniformData[19], 2.0);
    assert.equal(
      new Uint32Array(
        weatherCtx._weatherCache.renderUniformData.buffer,
        30 * 4,
        1,
      )[0],
      1,
    );
    assert.equal(weatherCtx._weatherCache.renderUniformData[32], 2.0);
    assert.equal(
      weatherCtx._weatherCache.renderBindGroupDepthView,
      sceneDepthStub,
    );
    destroyWeatherResources(weatherCtx);

    // 3. CesiumServiceWorkerManager automatic directory-scope fallback when `Service-Worker-Allowed: /` is absent
    const swMgrMod = await import(
      pathToFileURL(
        path.join(engineSourceDir, "Core/CesiumServiceWorkerManager.ts"),
      ).href
    );
    const prevNavigator = globalThis.navigator;
    const registerCalls = [];
    const fakeActiveWorker = {
      state: "activated",
      postMessage(_msg, ports) {
        void _msg;
        if (ports?.[0]?.onmessage) {
          ports[0].onmessage({
            data: {
              ok: true,
              stats: {
                cacheHits: 0,
                cacheMisses: 0,
                cacheEvictions: 0,
                cachedEntries: 0,
                rangeHits: 0,
                coalescedNetworkFetches: 0,
                ionSwrHits: 0,
                singleFlightRefreshes: 0,
                deduplicatedWaiters: 0,
                enableCrossOriginIsolation: false,
              },
            },
          });
        }
      },
    };
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        serviceWorker: {
          controller: fakeActiveWorker,
          async register(url, opts) {
            registerCalls.push({ url, opts });
            if (opts?.scope === "/") {
              const secErr = new Error(
                "The path of the provided scope ('/') is not allowed without Service-Worker-Allowed.",
              );
              secErr.name = "SecurityError";
              throw secErr;
            }
            return {
              scope: "http://127.0.0.1/Build/CesiumUnminified/",
              active: fakeActiveWorker,
              async unregister() {
                return true;
              },
            };
          },
        },
      },
    });
    try {
      const reg = await swMgrMod.registerCesiumServiceWorker({
        scriptUrl: "/Build/CesiumUnminified/cesiumServiceWorker.js",
        scope: "/",
      });
      assert.ok(reg);
      assert.equal(registerCalls.length, 2);
      assert.equal(
        swMgrMod.getCesiumServiceWorkerActiveScope(),
        "http://127.0.0.1/Build/CesiumUnminified/",
      );
      await assert.rejects(
        () =>
          swMgrMod.registerCesiumServiceWorker({
            scriptUrl: "/Build/CesiumUnminified/cesiumServiceWorker.js",
            scope: "/",
            strictScope: true,
          }),
        /Service-Worker-Allowed/,
      );
      await swMgrMod.unregisterCesiumServiceWorker(false);
    } finally {
      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: prevNavigator,
      });
    }

    // 4. Cesium3DTileStyleEngine lazy WGSL compilation & O(1) $param uniform updates
    const Cesium3DTileStyleEngine = (
      await import(
        pathToFileURL(
          path.join(engineSourceDir, "Scene/Cesium3DTileStyleEngine.js"),
        ).href
      )
    ).default;
    const styleEngine = new Cesium3DTileStyleEngine();
    styleEngine.style = {
      style: {
        show: "${Height} >= $minH",
        color: "vec4(0.2, 0.5, 1.0, $alpha)",
      },
    };
    const propSchema = [
      { propertyId: "Height", fieldName: "Height", wgslType: "f32" },
    ];
    const c1 = styleEngine.getCompiledWgslStyle(propSchema, {
      minH: 15,
      alpha: 0.75,
    });
    const c2 = styleEngine.getCompiledWgslStyle(propSchema);
    assert.ok(c1 && c1.compilable);
    assert.equal(
      c1,
      c2,
      "identical metadata schema must hit cached WGSL style",
    );
    assert.ok(
      Math.abs(c1.uniformData[c1.uniformSlots.get("minH")] - 15) < 1e-5,
    );
    styleEngine.updateWgslStyleParameters({ minH: 60, alpha: 0.4 });
    assert.ok(
      Math.abs(c1.uniformData[c1.uniformSlots.get("minH")] - 60) < 1e-5,
    );
    assert.ok(
      Math.abs(c1.uniformData[c1.uniformSlots.get("alpha")] - 0.4) < 1e-5,
    );

    // 5. Adversarial inertness mutants for Wave 4B fixes
    const wcpMutant = await loadMutatedModule(
      path.join(engineSourceDir, "Scene/WaterClassificationProvider.ts"),
      /[\\/]WaterClassificationProvider\.ts$/,
      (src) =>
        src.replace(
          "reg.preserveLandMask === true && out[idx] === 0",
          "false && reg.preserveLandMask === true && out[idx] === 0",
        ),
    );
    const mComp = new wcpMutant.CompositeWaterClassificationProvider([], {
      waterRegions: {
        version: 1,
        _regions: [
          {
            west: 0.09,
            south: 1.07,
            east: 0.13,
            north: 1.11,
            preserveLandMask: true,
          },
        ],
      },
    });
    const mMixedOut = mComp.augmentWaterMask(mixedMask, rect, 64);
    assert.throws(() => {
      assert.equal(mMixedOut._rgbaHydroData[1], 0);
    });

    const seedMutant = await loadMutatedModule(
      path.join(engineSourceDir, "Renderer/WebGPU/WebGPUWeatherRenderer.ts"),
      /[\\/]WebGPUWeatherFrame\.ts$/,
      (src) =>
        src.replace("data[27] = reset ? -1 : steps;", "data[27] = steps;"),
    );
    const seedCtx = { _device: device, webgpuComputePipelineCache: null };
    seedMutant.updateWeatherParticles(seedCtx, fsPose, {
      enabled: true,
      type: "snow",
      spawnRadius: 300,
      maxParticles: 128,
    });
    assert.throws(() => {
      assert.equal(seedCtx._weatherCache.uniformData[27], -1);
    });

    const swFallbackMutant = await loadMutatedModule(
      path.join(engineSourceDir, "Core/CesiumServiceWorkerManager.ts"),
      /[\\/]CesiumServiceWorkerManager\.ts$/,
      (src) =>
        src.replace(
          "if (!isScopeSecurityError || options.strictScope === true) {",
          "if (true || !isScopeSecurityError || options.strictScope === true) {",
        ),
    );
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        serviceWorker: {
          controller: fakeActiveWorker,
          async register(_url, opts) {
            void _url;
            if (opts?.scope === "/") {
              const secErr = new Error("Scope SecurityError");
              secErr.name = "SecurityError";
              throw secErr;
            }
            return {
              scope: "http://127.0.0.1/Build/CesiumUnminified/",
              active: fakeActiveWorker,
            };
          },
        },
      },
    });
    try {
      await assert.rejects(() =>
        swFallbackMutant.registerCesiumServiceWorker({
          scriptUrl: "/Build/CesiumUnminified/cesiumServiceWorker.js",
          scope: "/",
        }),
      );
    } finally {
      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: prevNavigator,
      });
    }
  });
});
