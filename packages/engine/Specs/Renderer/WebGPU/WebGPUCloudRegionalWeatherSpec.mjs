// WebGPUCloudRegionalWeatherSpec.mjs — Wave 10A/10B/10C regional cloud & weather engine spec + 6 runtime esbuild mutants.
// @purpose Pins Wave 10A/10B/10C regional cloud and weather engine invariants, 32 Naga shader permutations, 720-byte uniform contract, antimeridian/polar math, zero-upload clock scrubbing, cross-subsystem coupling, and 6 runtime esbuild inertness mutants.
// @status ACTIVE

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../../../..");
const engineSourceDir = path.join(repoRoot, "packages/engine/Source");

globalThis.GPUMapMode ??= { READ: 1, WRITE: 2 };
globalThis.GPUBufferUsage ??= {
  MAP_READ: 1,
  MAP_WRITE: 2,
  COPY_SRC: 4,
  COPY_DST: 8,
  INDEX: 16,
  VERTEX: 32,
  UNIFORM: 64,
  STORAGE: 128,
  INDIRECT: 256,
  QUERY_RESOLVE: 512,
};
globalThis.GPUTextureUsage ??= {
  COPY_SRC: 1,
  COPY_DST: 2,
  TEXTURE_BINDING: 4,
  STORAGE_BINDING: 8,
  RENDER_ATTACHMENT: 16,
  TRANSIENT_ATTACHMENT: 32,
};
globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
globalThis.GPUColorWrite ??= { RED: 1, GREEN: 2, BLUE: 4, ALPHA: 8, ALL: 15 };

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
        if (specifier.includes("/Shaders/")) {
          const wgslCandidate = new URL(
            `${specifier.slice(0, -3)}.wgsl`,
            context.parentURL,
          );
          if (existsSync(fileURLToPath(wgslCandidate))) {
            const raw = readFileSync(fileURLToPath(wgslCandidate), "utf8");
            return {
              url: `data:text/javascript,export default ${JSON.stringify(raw)};`,
              shortCircuit: true,
            };
          }
        }
      }
      throw err;
    }
  },
});

async function importMutatedModule(relPath, filterRegex, mutateFn) {
  const entry = path.join(engineSourceDir, relPath);
  const res = await build({
    entryPoints: [entry],
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
    plugins: [
      {
        name: "wave10-mutant",
        setup(api) {
          api.onResolve({ filter: /\.js$/ }, (args) => {
            if (!args.resolveDir) {
              return null;
            }
            const tsPath = path.resolve(
              args.resolveDir,
              `${args.path.slice(0, -3)}.ts`,
            );
            if (existsSync(tsPath)) {
              return { path: tsPath };
            }
            const wgslPath = path.resolve(
              args.resolveDir,
              `${args.path.slice(0, -3)}.wgsl`,
            );
            if (existsSync(wgslPath)) {
              return { path: wgslPath, namespace: "wgsl-text" };
            }
            return null;
          });
          api.onLoad({ filter: /.*/, namespace: "wgsl-text" }, (args) => ({
            contents: `export default ${JSON.stringify(readFileSync(args.path, "utf8"))};`,
            loader: "js",
          }));
          api.onLoad({ filter: filterRegex }, (args) => {
            const orig = readFileSync(args.path, "utf8").replace(/\r\n/g, "\n");
            const next = mutateFn(orig);
            assert.notEqual(
              next,
              orig,
              `Mutant anchor did not match in ${args.path}`,
            );
            return {
              contents: next,
              loader: args.path.endsWith(".ts") ? "ts" : "js",
            };
          });
        },
      },
    ],
  });
  const b64 = Buffer.from(res.outputFiles[0].text).toString("base64");
  return import(`data:text/javascript;base64,${b64}`);
}

function createFakeGpuDevice() {
  const createdTextures = [];
  const createdBuffers = [];
  const textureWrites = [];
  const bufferWrites = [];
  const device = {
    createBuffer(desc) {
      const buf = {
        ...desc,
        destroyed: false,
        destroy() {
          this.destroyed = true;
        },
      };
      createdBuffers.push(buf);
      return buf;
    },
    createTexture(desc) {
      const tex = {
        ...desc,
        destroyed: false,
        createView(viewDesc) {
          return { texture: tex, ...viewDesc };
        },
        destroy() {
          this.destroyed = true;
        },
      };
      createdTextures.push(tex);
      return tex;
    },
    createShaderModule(desc) {
      return { desc };
    },
    createComputePipeline(desc) {
      return { desc };
    },
    createBindGroupLayout(desc) {
      return { desc };
    },
    createPipelineLayout(desc) {
      return { desc };
    },
    createBindGroup(desc) {
      return { desc };
    },
    createCommandEncoder() {
      const noopPass = {
        setPipeline() {},
        setBindGroup() {},
        dispatchWorkgroups() {},
        end() {},
      };
      return {
        clearBuffer() {},
        beginComputePass() {
          return noopPass;
        },
        finish() {
          return {};
        },
      };
    },
    queue: {
      writeBuffer(buffer, offset, data) {
        bufferWrites.push({
          buffer,
          offset,
          snapshot: new Float32Array(
            data.buffer,
            data.byteOffset,
            data.byteLength / 4,
          ).slice(),
        });
      },
      writeTexture(dst, data, layout, size) {
        textureWrites.push({ dst, byteLength: data.byteLength, layout, size });
      },
      submit() {},
    },
  };
  return {
    device,
    createdTextures,
    createdBuffers,
    textureWrites,
    bufferWrites,
  };
}

describe("Wave 10A — Startup Prefetch Overlap, Leap-Second Scene Time, Direct-Grid Fast-Path & AbortSignal", () => {
  it("overlaps weather prefetch with noise pipeline compilation without mutating uniformData", async () => {
    const { maybePrefetchCloudWeatherDuringNoiseCompile } =
      await import("../../../Source/Renderer/WebGPU/WebGPUCloudRegionalAndWeatherTextures.ts");
    let publicationCalls = 0;
    const uniformBefore = new Float32Array(196);
    uniformBefore[0] = 42.5;
    const cache = {
      noisePreparation: { waitingForPipelines: true },
      uniformData: uniformBefore.slice(),
    };
    const fakeDevice = {};
    const context = {
      _cloudCache: cache,
      _device: fakeDevice,
      resourceGeneration: 3,
    };
    const provider = {
      getPackedPublication() {
        publicationCalls++;
        return null;
      },
    };
    maybePrefetchCloudWeatherDuringNoiseCompile(context, cache, {
      cloudDensity: 0.3,
      cloudCoverage: 0.5,
      weatherProvider: provider,
    });
    maybePrefetchCloudWeatherDuringNoiseCompile(context, cache, {
      cloudDensity: 0.3,
      cloudCoverage: 0.5,
      weatherProvider: provider,
    });
    assert.equal(publicationCalls, 0, "prefetch defers to microtask");
    await Promise.resolve();
    assert.equal(publicationCalls, 1, "deduplicated one-shot prefetch fired");
    assert.deepEqual(cache.uniformData, uniformBefore);
  });

  it("computes exact UTC milliseconds and stays monotonic across positive leap seconds", async () => {
    const { JulianDate } = await import("@cesium/core");
    const { sceneWeatherMilliseconds } =
      await import("../../../Source/Scene/CloudWeatherState.js");
    const normalIso = "2026-10-19T12:03:00Z";
    const jdNormal = JulianDate.fromIso8601(normalIso);
    assert.equal(
      sceneWeatherMilliseconds(jdNormal),
      Date.parse(normalIso),
      "exact 0.0 ms match outside leap seconds",
    );

    // 2016-12-31T23:59:60Z positive leap second sequence
    const t58 = JulianDate.fromIso8601("2016-12-31T23:59:58Z");
    const t59 = JulianDate.clone(t58);
    JulianDate.addSeconds(t58, 1.0, t59);
    const t60 = JulianDate.clone(t58);
    JulianDate.addSeconds(t58, 2.0, t60);
    const t00 = JulianDate.clone(t58);
    JulianDate.addSeconds(t58, 3.0, t00);

    let prev;
    const seq = [t58, t59, t60, t00].map((t) => {
      prev = sceneWeatherMilliseconds(t, prev);
      return prev;
    });
    for (let i = 1; i < seq.length; i++) {
      assert.ok(
        seq[i] >= seq[i - 1],
        `Non-monotonic leap-second step ${i}: ${seq[i - 1]} -> ${seq[i]}`,
      );
    }
    assert.equal(seq[3], Date.UTC(2017, 0, 1, 0, 0, 0));
  });

  it("matches 4-tap packing byte-for-byte on 1:1 global cell grids and interleaves macrotask turns", async () => {
    const { packWeatherFieldDetailed } =
      await import("../../../Source/Scene/Weather/WeatherTexPacker.ts");
    const { yieldWeatherPackTurn } =
      await import("../../../Source/Scene/Weather/WeatherTexDirectGridFastPath.ts");
    const { GLOBAL_WEATHER_BOUNDS } =
      await import("../../../Source/Scene/Weather/WeatherTypes.ts");

    const w = 32;
    const h = 16;
    const n = w * h;
    const coverage = new Float32Array(n);
    const type = new Float32Array(n);
    const baseMeters = new Float32Array(n);
    const topMeters = new Float32Array(n);
    const densityBias = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      coverage[i] = i % 11 === 0 ? Number.NaN : (i % 17) / 16.0;
      type[i] = i % 10;
      baseMeters[i] = 1200 + (i % 5) * 400;
      topMeters[i] = 4200 + (i % 7) * 500;
      densityBias[i] = 0.25 + 0.5 * ((i % 9) / 8.0);
    }
    const fast = packWeatherFieldDetailed(
      {
        gridWidth: w,
        gridHeight: h,
        coverage,
        type,
        baseMeters,
        topMeters,
        densityBias,
        bounds: GLOBAL_WEATHER_BOUNDS,
        registration: "cell",
      },
      w,
      h,
      { typedMaterials: true },
    );
    const ViaGeneral = await importMutatedModule(
      "Scene/Weather/WeatherTexPacker.ts",
      /WeatherTexDirectGridFastPath\.ts$/,
      (src) =>
        src.replace(
          'registration === "cell" &&',
          'false && registration === "cell" &&',
        ),
    );
    const slow = ViaGeneral.packWeatherFieldDetailed(
      {
        gridWidth: w,
        gridHeight: h,
        coverage,
        type,
        baseMeters,
        topMeters,
        densityBias,
        bounds: GLOBAL_WEATHER_BOUNDS,
        registration: "cell",
      },
      w,
      h,
      { typedMaterials: true },
    );
    assert.deepEqual(fast.bytes, slow.bytes);
    assert.deepEqual(fast.vertical?.bytes, slow.vertical?.bytes);
    assert.deepEqual(fast.material?.bytes, slow.material?.bytes);
    assert.equal(fast.observedTexels, slow.observedTexels);
    assert.equal(fast.filledTexels, slow.filledTexels);

    let schedulerCalls = 0;
    const origScheduler = globalThis.scheduler;
    globalThis.scheduler = {
      async yield() {
        schedulerCalls++;
      },
    };
    try {
      await yieldWeatherPackTurn(0);
      assert.equal(schedulerCalls, 0, "turn 0 yields a macrotask timer");
      await yieldWeatherPackTurn(1);
      await yieldWeatherPackTurn(2);
      await yieldWeatherPackTurn(3);
      assert.equal(schedulerCalls, 3, "turns 1..3 use scheduler.yield()");
      await yieldWeatherPackTurn(4);
      assert.equal(schedulerCalls, 3, "turn 4 yields a macrotask timer");
    } finally {
      globalThis.scheduler = origScheduler;
    }
  });

  it("aborts superseded in-flight fetchField signals cleanly with lastError === null", async () => {
    const { WeatherProvider } =
      await import("../../../Source/Scene/Weather/WeatherProvider.ts");
    let capturedSignal = null;
    const provider = new WeatherProvider({
      getCapabilities: () => ({ id: "abort-test", supportsTime: true }),
      fetchField(req) {
        capturedSignal = req.signal ?? null;
        return new Promise((resolve, reject) => {
          if (!req.signal) {
            resolve(null);
            return;
          }
          req.signal.addEventListener("abort", () => {
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
      },
    });
    assert.equal(provider.getPackedTexture(16, 8), null);
    assert.ok(capturedSignal && capturedSignal.aborted === false);
    provider.setSource(null);
    assert.equal(capturedSignal.aborted, true);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(provider.lastError, null);
  });
});

describe("Wave 10B — Sanitized Regional Weather on ext[16..18], 32 Naga Permutations & 720B UBO", () => {
  it("validates all 32 regional x march WGSL permutations in naga_wasm with 720-byte @binding(21)", async () => {
    const support = await import(
      pathToFileURL(
        path.join(
          repoRoot,
          "Tools/visual-regression/cloud-realized-preview/support.mjs",
        ),
      ).href
    );
    const naga = await import(
      pathToFileURL(
        path.join(engineSourceDir, "ThirdParty/naga-wasm/naga_wasm.js"),
      ).href
    );
    naga.initSync({
      module: readFileSync(
        path.join(engineSourceDir, "ThirdParty/naga-wasm/naga_wasm_bg.wasm"),
      ),
    });
    const { E, H, engine, source } = support;
    assert.equal(E.CLOUD_REGIONAL_WEATHER_COVERAGE, 1 << 16);
    assert.equal(E.CLOUD_REGIONAL_CONDENSATE, 1 << 17);
    assert.equal(E.CLOUD_REGIONAL_FORMATION_GUIDE, 1 << 18);

    const regMasks = [
      0,
      E.CLOUD_REGIONAL_WEATHER_COVERAGE,
      E.CLOUD_REGIONAL_CONDENSATE,
      E.CLOUD_REGIONAL_FORMATION_GUIDE,
      E.CLOUD_REGIONAL_WEATHER_COVERAGE | E.CLOUD_REGIONAL_CONDENSATE,
      E.CLOUD_REGIONAL_WEATHER_COVERAGE | E.CLOUD_REGIONAL_FORMATION_GUIDE,
      E.CLOUD_REGIONAL_CONDENSATE | E.CLOUD_REGIONAL_FORMATION_GUIDE,
      E.CLOUD_REGIONAL_WEATHER_COVERAGE |
        E.CLOUD_REGIONAL_CONDENSATE |
        E.CLOUD_REGIONAL_FORMATION_GUIDE,
    ];
    const crossAxes = [
      [H.CLOUD_NOISE_BAKED_ONLY, 0],
      [H.CLOUD_NOISE_BAKED_ONLY, E.CLOUD_SINGLE_DECK_FULL],
      [H.CLOUD_NOISE_BAKED_ONLY, E.CLOUD_REVERSE_Z_DEPTH],
      [
        H.CLOUD_NOISE_BAKED_ONLY | H.CLOUD_MARCH_EMIT_RECONSTRUCTION,
        E.CLOUD_SINGLE_DECK_FULL | E.CLOUD_REVERSE_Z_DEPTH,
      ],
    ];
    for (const rMask of regMasks) {
      for (const [hi, extraExt] of crossAxes) {
        const wgsl = engine.preprocess(source, 0, hi, rMask | extraExt);
        const parsed = JSON.parse(naga.validate_wgsl(wgsl));
        assert.ok(parsed.entryPoints.length >= 3);
        if (rMask !== 0) {
          const b21 = parsed.bindings.find((b) => b.binding === 21);
          assert.ok(b21, "regional shader must bind @binding(21)");
          assert.equal(b21.minBindingSize, 720);
        }
      }
    }
  });

  it("verifies SHA-256 without crypto.subtle, wraps +-180 antimeridian, and provides WebGL2 GLSL parity", async () => {
    const {
      computeRegionalSha256Words,
      evaluateRegionalSectorUV,
      RegionalWeatherResidency,
    } =
      await import("../../../Source/Scene/Weather/WeatherRegionalResidency.ts");

    // NIST SHA-256("abc") = ba7816bf 8f01cfea 414140de 5dae2223 b00361a3 96177a9c b410ff61 f20015ad
    const abc = computeRegionalSha256Words(new Uint8Array([97, 98, 99]));
    assert.equal(abc[0], 0xba7816bf);
    assert.equal(abc[7], 0xf20015ad);

    const residency = new RegionalWeatherResidency(4);
    const badSha = new Uint32Array(8).fill(0xdeadbeef);
    assert.equal(
      residency.ingestEpoch({
        timeMs: 1000,
        coverage: {
          bounds: { west: 0, south: 0, east: 0.2, north: 0.2 },
          width: 2,
          height: 2,
          timeMs: 1000,
          coverage: new Float32Array([0.5, 0.5, 0.5, 0.5]),
          expectedSha256: badSha,
        },
      }),
      null,
    );

    const deg = (d) => (d * Math.PI) / 180.0;
    const datelineBounds = {
      west: deg(170),
      east: deg(-170),
      south: deg(-10),
      north: deg(10),
    };
    const uWest = evaluateRegionalSectorUV(deg(175), 0, datelineBounds);
    const uPos180 = evaluateRegionalSectorUV(Math.PI, 0, datelineBounds);
    const uNeg180 = evaluateRegionalSectorUV(-Math.PI, 0, datelineBounds);
    const uEast = evaluateRegionalSectorUV(deg(-175), 0, datelineBounds);
    assert.ok(uWest.inside && Math.abs(uWest.u - 0.25) < 1e-6);
    assert.ok(uPos180.inside && Math.abs(uPos180.u - 0.5) < 1e-6);
    assert.ok(uNeg180.inside && Math.abs(uNeg180.u - 0.5) < 1e-6);
    assert.ok(uEast.inside && Math.abs(uEast.u - 0.75) < 1e-6);

    const polar = evaluateRegionalSectorUV(0, deg(85), {
      west: deg(-20),
      east: deg(20),
      south: deg(75),
      north: deg(89),
    });
    assert.ok(polar.cosLatScale >= 0.05 && polar.cosLatScale < 0.1);

    const glsl = readFileSync(
      path.join(engineSourceDir, "Shaders/CloudWeatherMaterial.glsl"),
      "utf8",
    );
    assert.ok(glsl.includes("#ifdef CLOUD_REGIONAL_WEATHER"));
    assert.ok(glsl.includes("vec2 cloudRegionalEvaluateWeather("));
  });

  it("handles 3D OrthographicFrustum footprints and retires resized GPU textures with zero leaks", async () => {
    const { CloudRegionalResources, computeRegionalShellFootprint } =
      await import("../../../Source/Renderer/WebGPU/WebGPUCloudRegionalResources.ts");
    const { RegionalWeatherResidency } =
      await import("../../../Source/Scene/Weather/WeatherRegionalResidency.ts");

    // Column-major orthographic inverseProjection (element [15] === 1.0) and identity inverseView
    const orthoInvProj = [
      5000, 0, 0, 0, 0, 5000, 0, 0, 0, 0, -50000, 0, 0, 0, -50000, 1,
    ];
    const orthoInvView = [0, 1, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0, 6385000, 0, 0, 1];
    const fp = computeRegionalShellFootprint(orthoInvProj, orthoInvView, {
      x: 6385000,
      y: 0,
      z: 0,
    });
    assert.equal(fp.orthographic, true);
    assert.ok(fp.hitCount > 0);

    const fake = createFakeGpuDevice();
    const ctx = {
      scheduleCloudResourceDestroy(res, cb) {
        res?.destroy?.();
        cb?.(true);
      },
    };
    const mgr = new CloudRegionalResources(fake.device, ctx);
    const res = new RegionalWeatherResidency(4);
    const bounds = { west: -0.2, south: -0.2, east: 0.2, north: 0.2 };
    const makeCond = (w, d, t) => ({
      bounds,
      width: w,
      height: w,
      depth: d,
      minHeightMeters: 500,
      maxHeightMeters: 8000,
      timeMs: t,
      liquidKgKg: new Float32Array(w * w * d).fill(0.001),
      iceKgKg: new Float32Array(w * w * d).fill(0.0005),
    });
    res.ingestEpoch({
      timeMs: 1000,
      coverage: {
        bounds,
        width: 4,
        height: 4,
        timeMs: 1000,
        coverage: new Float32Array(16).fill(0.8),
      },
      condensate: makeCond(4, 5, 1000),
    });
    const req = {
      requestCoverage: true,
      requestCondensate: true,
      requestFormation: false,
      cloudTopRelief: 0.4,
    };
    const p1 = mgr.prepare(fake.device, res.resolveBracket(1000, true), req);
    assert.equal(p1.uniformByteSize, 720);
    assert.equal(p1.uniformBuffer.size, 720);
    res.clear();
    res.ingestEpoch({
      timeMs: 2000,
      coverage: {
        bounds,
        width: 8,
        height: 8,
        timeMs: 2000,
        coverage: new Float32Array(64).fill(0.6),
      },
      condensate: makeCond(6, 5, 2000),
    });
    mgr.prepare(fake.device, res.resolveBracket(2000, true), req);
    assert.equal(mgr.destroyedTextureCount, 2, "replaced 4x4 & 4x4x5 retired");
    mgr.destroy();
    assert.equal(
      mgr.allocatedTextureCount,
      mgr.destroyedTextureCount,
      "zero GPUTexture leaks after destroy()",
    );
    assert.ok(fake.createdTextures.every((t) => t.destroyed === true));
  });
});

describe("Wave 10C — Zero-Repack GPU Time Bracket & Live Precip/Surface/Ocean Coupling", () => {
  it("interpolates [t0, t1] on GPU with zero texture re-uploads during clock scrubbing", async () => {
    const { CloudRegionalResources } =
      await import("../../../Source/Renderer/WebGPU/WebGPUCloudRegionalResources.ts");
    const { RegionalWeatherResidency } =
      await import("../../../Source/Scene/Weather/WeatherRegionalResidency.ts");
    const fake = createFakeGpuDevice();
    const mgr = new CloudRegionalResources(fake.device, {});
    const res = new RegionalWeatherResidency(4);
    const bounds = { west: -0.3, south: 0.1, east: 0.3, north: 0.5 };
    res.ingestEpoch({
      timeMs: 0,
      coverage: {
        bounds,
        width: 8,
        height: 8,
        timeMs: 0,
        coverage: new Float32Array(64).fill(0.2),
      },
      formation: {
        bounds,
        width: 8,
        height: 8,
        timeMs: 0,
        lowTendency: new Float32Array(64).fill(0.8),
        midTendency: new Float32Array(64).fill(0.2),
        highTendency: new Float32Array(64).fill(0.1),
      },
    });
    res.ingestEpoch({
      timeMs: 3600000,
      coverage: {
        bounds,
        width: 8,
        height: 8,
        timeMs: 3600000,
        coverage: new Float32Array(64).fill(0.9),
      },
      formation: {
        bounds,
        width: 8,
        height: 8,
        timeMs: 3600000,
        lowTendency: new Float32Array(64).fill(0.1),
        midTendency: new Float32Array(64).fill(0.5),
        highTendency: new Float32Array(64).fill(0.9),
      },
    });

    for (const scrubMs of [0, 900000, 1800000, 2700000, 3600000]) {
      const b = res.resolveBracket(scrubMs, true);
      mgr.prepare(fake.device, b, {
        requestCoverage: true,
        requestCondensate: false,
        requestFormation: true,
        cloudTopRelief: 0.5,
      });
    }
    assert.equal(
      mgr.arrayUploads,
      1,
      "zero CPU repack / texture re-upload across 5 clock scrubs inside [t0, t1]",
    );
    assert.equal(mgr.uniformUploads, 5);
    mgr.destroy();
  });

  it("couples regional precipitation phase, positive spawnHalfHeight ceiling, surface wetness, and ocean fetch", async () => {
    const { RegionalWeatherResidency } =
      await import("../../../Source/Scene/Weather/WeatherRegionalResidency.ts");
    const { evaluateWeatherColumnCoupling } =
      await import("../../../Source/Scene/Weather/WeatherColumnCoupler.ts");
    const { evaluateSynopticOceanState } =
      await import("../../../Source/Scene/SynopticOceanCoupler.ts");
    const { updateWeatherParticles } =
      await import("../../../Source/Renderer/WebGPU/WebGPUWeatherRenderer.ts");

    const bounds = { west: -0.2, south: -0.2, east: 0.2, north: 0.2 };
    const res = new RegionalWeatherResidency(4);
    res.ingestEpoch({
      timeMs: 1000,
      coverage: {
        bounds,
        width: 4,
        height: 4,
        timeMs: 1000,
        coverage: new Float32Array(16).fill(0.95),
        precipitationMmHr: new Float32Array(16).fill(18.0),
        windU10: new Float32Array(16).fill(22.0),
        windV10: new Float32Array(16).fill(6.0),
        freezingLevelMeters: new Float32Array(16).fill(2200.0),
        cloudBaseMeters: new Float32Array(16).fill(3000.0),
      },
    });
    const bracket = res.resolveBracket(1000, true);
    const lowAlt = evaluateWeatherColumnCoupling({
      longitudeRad: 0.0,
      latitudeRad: 0.0,
      altitudeMeters: 400.0,
      terrainElevationMeters: 100.0,
      bracket,
    });
    assert.equal(lowAlt.precipitationKind, "rain");
    assert.ok(
      lowAlt.precipitationIntensity > 0.5 && lowAlt.surfaceWetness > 0.5,
    );
    const subzeroAlt = evaluateWeatherColumnCoupling({
      longitudeRad: 0.0,
      latitudeRad: 0.0,
      altitudeMeters: 2300.0,
      terrainElevationMeters: 2300.0,
      bracket,
    });
    assert.equal(subzeroAlt.precipitationKind, "snow");
    const aboveCloud = evaluateWeatherColumnCoupling({
      longitudeRad: 0.0,
      latitudeRad: 0.0,
      altitudeMeters: 3500.0,
      terrainElevationMeters: 100.0,
      bracket,
    });
    assert.equal(aboveCloud.precipitationIntensity, 0.0);
    const oceanInside = evaluateSynopticOceanState(
      { getRegionalBracket: () => bracket },
      0.0,
      0.0,
    );
    const oceanOutside = evaluateSynopticOceanState(
      { getRegionalBracket: () => bracket },
      1.5,
      0.0,
    );
    assert.ok(oceanInside.windSpeed > oceanOutside.windSpeed + 10.0);
    // Frame 0 burst-seed keeps spawnVolume.y < 0; steady state clamps >= 1.0 + intensity = 0 above cloudBaseMeters.
    const fake = createFakeGpuDevice();
    const ctx = { _device: fake.device };
    const fsAbove = {
      camera: {
        positionWC: { x: 6381137, y: 0, z: 0 },
        positionCartographic: { longitude: 0, latitude: 0, height: 3500 },
      },
      deltaTime: 0.016,
    };
    const wCfg = {
      enabled: true,
      type: "rain",
      intensity: 0.8,
      spawnRadius: 500,
      cloudBaseMeters: 1400,
    };
    updateWeatherParticles(ctx, { ...fsAbove, deltaTime: 0.02 }, wCfg);
    assert.equal(
      fake.bufferWrites[0].snapshot[27],
      -1,
      "frame 0 burst-seed flags reset step (-1)",
    );
    assert.ok(
      fake.bufferWrites[0].snapshot[13] >= 1.0,
      "frame 0 keeps positive spawnHalfHeight",
    );
    assert.equal(
      fake.bufferWrites[0].snapshot[17],
      0.0,
      "intensity gated to 0 above cloudBaseMeters",
    );
    updateWeatherParticles(ctx, { ...fsAbove, deltaTime: 0.02 }, wCfg);
    assert.ok(
      fake.bufferWrites[1].snapshot[13] >= 1.0,
      "steady-state frame keeps spawnVolume.y >= 1.0",
    );
  });
});

describe("Wave 10 Runtime Inertness Mutants (RW-1..RW-6)", () => {
  it("RW-1: disabling antimeridian span wrap breaks +-180 sector UV", async () => {
    const Mut = await importMutatedModule(
      "Scene/Weather/WeatherRegionalResidency.ts",
      /WeatherRegionalResidency\.ts$/,
      (s) =>
        s.replace(
          "if (bounds.east < bounds.west)",
          "if (false && bounds.east < bounds.west)",
        ),
    );
    const deg = (d) => (d * Math.PI) / 180.0;
    const uv = Mut.evaluateRegionalSectorUV(Math.PI, 0, {
      west: deg(170),
      east: deg(-170),
      south: deg(-10),
      north: deg(10),
    });
    assert.notEqual(Math.round(uv.u * 100), 50);
  });

  it("RW-2: disabling premultiplied validity leaks unobserved coverage into packed RGBA8", async () => {
    const Mut = await importMutatedModule(
      "Scene/Weather/WeatherRegionalResidency.ts",
      /WeatherRegionalResidency\.ts$/,
      (s) =>
        s.replace(
          "dst[idx] = Math.round(cov * val * 255.0);",
          "dst[idx] = Math.round((false ? cov * val : cov) * 255.0);",
        ),
    );
    const rec = {
      epochId: 1,
      timeMs: 0,
      availableFromMs: 0,
      expiresMs: 1000,
      coverage: {
        bounds: { west: 0, south: 0, east: 0.1, north: 0.1 },
        width: 2,
        height: 2,
        timeMs: 0,
        coverage: new Float32Array([1, 1, 1, 1]),
        validity: new Float32Array([0, 0, 0, 0]),
      },
    };
    const packed = Mut.packRegionalWeatherArrayLayers(rec, rec);
    assert.equal(packed.bytes[0], 255, "mutant leaked R=255 where validity=0");
  });

  it("RW-3: disabling bracket epoch cache causes redundant GPU texture uploads on clock scrub", async () => {
    const Mut = await importMutatedModule(
      "Renderer/WebGPU/WebGPUCloudRegionalResources.ts",
      /WebGPUCloudRegionalResources\.ts$/,
      (s) =>
        s.replace(
          "this._bracketKey0 !== bracket.bracketKey0 ||",
          "true || this._bracketKey0 !== bracket.bracketKey0 ||",
        ),
    );
    const { RegionalWeatherResidency } =
      await import("../../../Source/Scene/Weather/WeatherRegionalResidency.ts");
    const fake = createFakeGpuDevice();
    const mgr = new Mut.CloudRegionalResources(fake.device, {});
    const res = new RegionalWeatherResidency(4);
    const bounds = { west: -0.2, south: -0.2, east: 0.2, north: 0.2 };
    res.ingestEpoch({
      timeMs: 0,
      coverage: {
        bounds,
        width: 4,
        height: 4,
        timeMs: 0,
        coverage: new Float32Array(16).fill(0.4),
      },
    });
    res.ingestEpoch({
      timeMs: 3600000,
      coverage: {
        bounds,
        width: 4,
        height: 4,
        timeMs: 3600000,
        coverage: new Float32Array(16).fill(0.8),
      },
    });
    mgr.prepare(fake.device, res.resolveBracket(900000, true), {
      requestCoverage: true,
      requestCondensate: false,
      requestFormation: false,
      cloudTopRelief: 0,
    });
    mgr.prepare(fake.device, res.resolveBracket(1800000, true), {
      requestCoverage: true,
      requestCondensate: false,
      requestFormation: false,
      cloudTopRelief: 0,
    });
    assert.equal(mgr.arrayUploads, 2, "mutant re-uploaded texture on scrub");
  });

  it("RW-4: disabling regional mutual exclusion leaks density/transition defines", async () => {
    const Mut = await importMutatedModule(
      "Renderer/WebGPU/WebGPUCloudMarchRecipe.ts",
      /WebGPUCloudMarchRecipe\.ts$/,
      (s) => s.replace("(regionalAny\n", "(false && regionalAny\n"),
    );
    const { ShaderDefineHi } =
      await import("../../../Source/Renderer/WebGPU/WebGPUShaderDefines.ts");
    const data = new Float32Array(196);
    data[74] = 1; // CLOUD_QF_NOISE_BAKED
    const hi = Mut.cloudMarchDefines(
      data,
      { density: true, transition: true, regionalCoverage: true },
      false,
      0,
    );
    assert.notEqual(
      hi &
        (ShaderDefineHi.CLOUD_DENSITY_SAMPLE_CACHE |
          ShaderDefineHi.CLOUD_WEATHER_TRANSITION),
      0,
    );
  });

  it("RW-5: disabling below-cloud altitude gate leaks precipitation above cloudBaseMeters", async () => {
    const Mut = await importMutatedModule(
      "Scene/Weather/WeatherColumnCoupler.ts",
      /WeatherColumnCoupler\.ts$/,
      (s) =>
        s.replace(
          "altitudeMeters <= cloudBaseMeters",
          "(true || altitudeMeters <= cloudBaseMeters)",
        ),
    );
    const { RegionalWeatherResidency } =
      await import("../../../Source/Scene/Weather/WeatherRegionalResidency.ts");
    const res = new RegionalWeatherResidency(4);
    res.ingestEpoch({
      timeMs: 1000,
      coverage: {
        bounds: { west: -0.2, south: -0.2, east: 0.2, north: 0.2 },
        width: 2,
        height: 2,
        timeMs: 1000,
        coverage: new Float32Array(4).fill(0.9),
        precipitationMmHr: new Float32Array(4).fill(20.0),
        cloudBaseMeters: new Float32Array(4).fill(1200.0),
      },
    });
    const out = Mut.evaluateWeatherColumnCoupling({
      longitudeRad: 0,
      latitudeRad: 0,
      altitudeMeters: 1210,
      bracket: res.resolveBracket(1000, true),
    });
    assert.ok(
      out.precipitationIntensity > 0.0,
      "mutant spawned rain above clouds",
    );
  });

  it("RW-6: disabling ceilingIntensityGate in WebGPUWeatherRenderer spawns particles above clouds", async () => {
    const Mut = await importMutatedModule(
      "Renderer/WebGPU/WebGPUWeatherRenderer.ts",
      /WebGPUWeatherRenderer\.ts$/,
      (s) =>
        s.replace(
          "hasCloudBaseCeiling && ceilingClearance <= 1.0",
          "false && hasCloudBaseCeiling && ceilingClearance <= 1.0",
        ),
    );
    const fake = createFakeGpuDevice();
    Mut.updateWeatherParticles(
      { _device: fake.device },
      {
        camera: {
          positionWC: { x: 6381137, y: 0, z: 0 },
          positionCartographic: { longitude: 0, latitude: 0, height: 4000 },
        },
        deltaTime: 0.016,
      },
      {
        enabled: true,
        type: "rain",
        intensity: 0.8,
        spawnRadius: 500,
        cloudBaseMeters: 1200,
      },
    );
    assert.ok(fake.bufferWrites[0].snapshot[17] > 0.0);
  });
});
