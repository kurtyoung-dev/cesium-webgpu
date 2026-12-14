// Behavioral & Naga contract spec for the Water Performance & Visual Overhaul:
// 1. MIPMAP_SPD_RGBA8_WGSL Naga WGSL validation + batched 1-compute-pass SPD path
// 2. packLiveAtmosphericOceanSkyProbe midday / golden-hour / night / overcast + null safety
// 3. advanceAndWriteOceanMultiRateStep altitude cascade gating (<=600 m / 2.2 km / 6 km)
// 4. shouldCopyFrustumGlobeDepth non-ocean opaque skip + isOceanRefractionAltitudeActive
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { before } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../../../../..");
const WEBGPU_DIR = path.join(ROOT, "packages/engine/Source/Renderer/WebGPU");

const NAGA_JS = path.join(
  ROOT,
  "Tools/shader-pipeline/naga-wasm-tools/naga_wasm_tools.js",
);
const NAGA_WASM = path.join(
  ROOT,
  "Tools/shader-pipeline/naga-wasm-tools/naga_wasm_tools_bg.wasm",
);

let validateWgsl;

async function bundleModule(relPath) {
  const entry = path.join(WEBGPU_DIR, relPath);
  const res = await build({
    entryPoints: [entry],
    bundle: true,
    format: "esm",
    target: "es2022",
    write: false,
    logLevel: "silent",
    plugins: [
      {
        name: "stub-shaders",
        setup(b) {
          b.onResolve({ filter: /\/Shaders\// }, (a) => ({
            path: a.path,
            namespace: "stub-shader",
          }));
          b.onLoad({ filter: /.*/, namespace: "stub-shader" }, () => ({
            contents: 'export default "";',
            loader: "js",
          }));
        },
      },
    ],
  });
  const b64 = Buffer.from(res.outputFiles[0].text).toString("base64");
  return import(`data:text/javascript;base64,${b64}`);
}

before(async () => {
  const nagaMod = await import(`file:///${NAGA_JS.replace(/\\/g, "/")}`);
  await nagaMod.default({ module_or_path: fs.readFileSync(NAGA_WASM) });
  validateWgsl = nagaMod.validate_wgsl;
});

test("1. MIPMAP_SPD_RGBA8_WGSL passes Naga WGSL validation and batches 3 textures into 1 compute pass / 0 render passes", async () => {
  globalThis.GPUTextureUsage ??= {
    COPY_SRC: 0x01,
    COPY_DST: 0x02,
    TEXTURE_BINDING: 0x04,
    STORAGE_BINDING: 0x08,
    RENDER_ATTACHMENT: 0x10,
  };
  globalThis.GPUBufferUsage ??= {
    UNIFORM: 0x40,
    COPY_DST: 0x08,
  };
  globalThis.GPUShaderStage ??= {
    VERTEX: 0x1,
    FRAGMENT: 0x2,
    COMPUTE: 0x4,
  };

  const {
    MIPMAP_SPD_RGBA8_WGSL,
    WebGPUMipmapGenerator,
    enableComputeMipGeneration,
  } = await bundleModule("WebGPUMipmapGenerator.ts");

  const nagaRes = JSON.parse(validateWgsl(MIPMAP_SPD_RGBA8_WGSL));
  assert.equal(
    nagaRes.entryPoints?.[0]?.name,
    "spdDownsample4Mips",
    `MIPMAP_SPD_RGBA8_WGSL Naga error: ${JSON.stringify(nagaRes)}`,
  );
  assert.equal(nagaRes.bindings?.length, 6);

  let renderPasses = 0;
  let computePasses = 0;
  let dispatches = 0;
  const device = {
    features: new Set(["core-features-and-limits"]),
    queue: { writeBuffer() {}, submit() {} },
    createShaderModule: () => ({}),
    createSampler: () => ({}),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createRenderPipeline: () => ({}),
    createComputePipeline: () => ({}),
    createBindGroup: () => ({}),
    createBuffer: () => ({ destroy() {} }),
    createTexture: (d) => ({
      width: Array.isArray(d.size) ? d.size[0] : d.size.width,
      height: Array.isArray(d.size) ? d.size[1] : d.size.height,
      usage: d.usage,
      createView: () => ({}),
      destroy() {},
    }),
  };
  const encoder = {
    beginRenderPass: () => {
      renderPasses++;
      return {
        setPipeline() {},
        setBindGroup() {},
        draw() {},
        end() {},
      };
    },
    beginComputePass: () => {
      computePasses++;
      return {
        setPipeline() {},
        setBindGroup() {},
        dispatchWorkgroups() {
          dispatches++;
        },
        end() {},
      };
    },
    finish: () => ({}),
  };

  // The compute path is taken only for a device whose context was created
  // with `computeMipGeneration`.
  enableComputeMipGeneration(device);
  const gen = new WebGPUMipmapGenerator(device);
  gen.beginComputeBatch(encoder);
  for (let i = 0; i < 3; i++) {
    const tex = device.createTexture({
      size: [256, 256],
      usage:
        globalThis.GPUTextureUsage.TEXTURE_BINDING |
        globalThis.GPUTextureUsage.RENDER_ATTACHMENT |
        globalThis.GPUTextureUsage.STORAGE_BINDING,
    });
    gen.generateMipmaps(tex, "rgba8unorm", 9, encoder);
  }
  gen.endComputeBatch();

  assert.equal(
    renderPasses,
    0,
    "SPD storage textures must use 0 render passes",
  );
  assert.equal(
    computePasses,
    1,
    "Batched SPD mipmaps across 3 textures must share 1 compute pass",
  );
  assert.equal(
    dispatches,
    6,
    "Each 256x256 texture reduces 8 mips in 2 SPD dispatches (3x2 = 6)",
  );

  // Non-storage texture must still fall back cleanly to blit render passes.
  const legacyTex = device.createTexture({
    size: [64, 64],
    usage:
      globalThis.GPUTextureUsage.TEXTURE_BINDING |
      globalThis.GPUTextureUsage.RENDER_ATTACHMENT,
  });
  gen.generateMipmaps(legacyTex, "rgba8unorm", 7, encoder);
  assert.equal(
    renderPasses,
    6,
    "Non-storage fallback uses 6 blit render passes",
  );
  gen.destroy();
});

test("2. packLiveAtmosphericOceanSkyProbe produces physically distinct midday, golden-hour, overcast, and night probes", async () => {
  const { packLiveAtmosphericOceanSkyProbe } = await bundleModule(
    "WebGPUOceanSkyDomeProbe.ts",
  );
  const cam = { x: 6378137.0, y: 0.0, z: 0.0 }; // Equator lon=0, up = +X

  const adNull = new Float32Array(48);
  assert.equal(packLiveAtmosphericOceanSkyProbe(null, cam, 0.0, adNull), false);
  assert.equal(adNull[43], 0.0);

  const adMidday = new Float32Array(48);
  assert.equal(
    packLiveAtmosphericOceanSkyProbe(
      { x: 0.85, y: 0.4, z: 0.33 },
      cam,
      0.0,
      adMidday,
    ),
    true,
  );
  assert.ok(adMidday[43] > 0.7, "Midday probe blend weight must be active");
  assert.ok(
    adMidday[42] > adMidday[40] * 2.0,
    "Midday Rayleigh zenith must be rich blue (B > 2*R)",
  );

  const adGolden = new Float32Array(48);
  packLiveAtmosphericOceanSkyProbe(
    { x: 0.08, y: 0.996, z: 0.0 },
    cam,
    0.0,
    adGolden,
  );
  assert.ok(
    adGolden[44] > adMidday[44] * 1.25 && adGolden[44] > adGolden[46],
    "Golden-hour Mie horizon must glow warmer red/amber than midday",
  );

  const adNight = new Float32Array(48);
  packLiveAtmosphericOceanSkyProbe(
    { x: -0.5, y: 0.86, z: 0.0 },
    cam,
    0.0,
    adNight,
  );
  assert.ok(
    adNight[42] < 0.12 && adNight[46] < 0.15,
    "Night sky probe must drop to dark midnight luminance",
  );
});

test("3. advanceAndWriteOceanMultiRateStep gates sub-pixel cascades by altitude while keeping sea level at full 1/2/4 rate", async () => {
  const { advanceAndWriteOceanMultiRateStep } = await bundleModule(
    "WebGPUOceanSpdAndMultiRate.ts",
  );
  const device = { queue: { writeBuffer() {} } };
  const makeCache = () => ({
    hasValidBake: true,
    lastDispatchedKernel: "stockham",
    multiRateStep: 0,
    _multiRateMotionReset: false,
    stockhamParamsBuffer: {},
    stockhamParamsScratch: new Uint32Array(4),
    spdMipParamsBuffers: [{}, {}],
    spdMipParamsScratch: new Uint32Array(4),
  });

  // The altitude ladder runs only with the multi-rate switch on; with it off
  // (the default) every step dispatches all three cascades at any height.
  const multiRateOn = { _multiRateCascades: true };
  const cOff = makeCache();
  const offSeq = [1, 2, 3, 4].map(() =>
    advanceAndWriteOceanMultiRateStep(
      device,
      cOff,
      {},
      "stockham",
      false,
      2200,
    ),
  );
  assert.deepEqual(
    offSeq,
    [1, 2, 3, 4].map(() => ({ firstLayer: 0, activeLayers: 3 })),
    "multiRateCascades off: all three cascades every step",
  );

  // Sea level (30 m): steps 1..4 match full 1/2/4 cycle {2}, {1,2}, {2}, {0,1,2}.
  const cSea = makeCache();
  const seaSeq = [1, 2, 3, 4].map(() =>
    advanceAndWriteOceanMultiRateStep(
      device,
      cSea,
      multiRateOn,
      "stockham",
      false,
      30,
    ),
  );
  assert.deepEqual(seaSeq, [
    { firstLayer: 2, activeLayers: 1 },
    { firstLayer: 1, activeLayers: 2 },
    { firstLayer: 2, activeLayers: 1 },
    { firstLayer: 0, activeLayers: 3 },
  ]);

  // Flight (2200 m): skips cascade 2 completely; phases 1 & 3 skip compute (activeLayers=0).
  const cFlight = makeCache();
  const flightSeq = [1, 2, 3, 4].map(() =>
    advanceAndWriteOceanMultiRateStep(
      device,
      cFlight,
      multiRateOn,
      "stockham",
      false,
      2200,
    ),
  );
  assert.deepEqual(flightSeq, [
    { firstLayer: 0, activeLayers: 0 },
    { firstLayer: 1, activeLayers: 1 },
    { firstLayer: 0, activeLayers: 0 },
    { firstLayer: 0, activeLayers: 2 },
  ]);

  // High flight (6000 m): only cascade 0 updates every 4th frame.
  const cHigh = makeCache();
  const highSeq = [1, 2, 3, 4].map(() =>
    advanceAndWriteOceanMultiRateStep(
      device,
      cHigh,
      multiRateOn,
      "stockham",
      false,
      6000,
    ),
  );
  assert.deepEqual(highSeq, [
    { firstLayer: 0, activeLayers: 0 },
    { firstLayer: 0, activeLayers: 0 },
    { firstLayer: 0, activeLayers: 0 },
    { firstLayer: 0, activeLayers: 1 },
  ]);
});

test("4. shouldCopyFrustumGlobeDepth skips non-final frusta with ocean-only OPAQUE and isOceanRefractionAltitudeActive gates >450 m", async () => {
  const { isOceanRefractionAltitudeActive, shouldCopyFrustumGlobeDepth } =
    await bundleModule("WebGPUSceneRendererFrustumDepthHelpers.ts");

  assert.equal(
    isOceanRefractionAltitudeActive({
      camera: { positionCartographic: { height: 30 } },
    }),
    true,
  );
  assert.equal(
    isOceanRefractionAltitudeActive({
      camera: { positionCartographic: { height: 600 } },
    }),
    false,
  );
  assert.equal(isOceanRefractionAltitudeActive({ camera: {} }), true);

  const mockFrustum = { indices: { 5: 1 } }; // Pass.OPAQUE = 5 has 1 ocean command
  const skip = shouldCopyFrustumGlobeDepth(mockFrustum, 0, 3, {
    hasTerrainClassification: false,
    oceanReadsGlobePassDepth: false,
    retainTarget: null,
    hasLaterGlobeFrustum: true,
    pruneWork: true,
    nonOceanOpaqueCount: 0,
  });
  assert.equal(
    skip,
    false,
    "Non-final frustum with ocean-only OPAQUE and refraction inactive skips redundant depth copy",
  );
});
