// @purpose Exercise the cloud atlas publication, ocean dispatch and the open-water mask under the draw.
// @status ACTIVE
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  createFakeGpuDevice,
  ensureWave11HooksRegistered,
  importBundledTs,
  importMutatedModule,
} from "../../packages/engine/Specs/Renderer/WebGPU/wave11SpecHarness.mjs";

ensureWave11HooksRegistered();
const probePath = "Renderer/WebGPU/WebGPUOceanReflectionProbe.ts";
const probe = await importBundledTs(probePath);
const { CloudReflectionFrame } = await importBundledTs(
  "Renderer/WebGPU/WebGPUCloudReflectionFrame.ts",
);

function fixture(implementation = probe) {
  const gpu = createFakeGpuDevice();
  const { device } = gpu;
  const encoder = device.createCommandEncoder();
  const groups = [];
  const create = device.createBindGroup;
  device.createBindGroup = (desc) => {
    groups.push(desc);
    return create(desc);
  };
  const callbacks = [];
  const view = {};
  const draw = { logicalView: view };
  const clip = {
    ready: true,
    device,
    atlasView: {},
    grid: new Float32Array(64).fill(23),
    storms: new Float32Array(1028).fill(76),
    activeStormCount: 2,
  };
  const prim = {
    _anchor: { x: 6378139, y: 0, z: 0 },
    _up: { x: 1, y: 0, z: 0 },
    _east: { x: 0, y: 1, z: 0 },
    _north: { x: 0, y: 0, z: 1 },
  };
  const camera = { x: 6378204, y: 1.5, z: 0 };
  const frame = { frameNumber: 9, afterRender: [] };
  const context = {
    uniformState: { cameraPosition: camera, sunDirectionWC: prim._up },
    _cloudCache: { toroidalClipmap: { getReflectionProbeInputs: () => clip } },
    enqueueAfterCommandEncoderSubmit(enc, fn) {
      assert.equal(enc, encoder);
      callbacks.push(fn);
      return true;
    },
  };
  function publish(revision, key = view) {
    clip.frame = new CloudReflectionFrame(
      context,
      encoder,
      {
        frameNumber: frame.frameNumber,
        view: key,
        cameraX: 6378204,
        cameraY: 0,
        cameraZ: 0,
        layerBottomM: 1350,
        layerTopM: 10800,
      },
      revision,
    );
  }
  publish(1);
  return {
    ...gpu,
    draw,
    groups,
    clip,
    prim,
    camera,
    context,
    frame,
    encoder,
    publish,
    submit(ok) {
      for (const callback of callbacks.splice(0)) {
        callback(ok);
      }
    },
    record(target = draw, enc = encoder) {
      return implementation.recordOceanReflectionProbeInPass(
        () => enc.beginComputePass(),
        device,
        context,
        prim,
        frame,
        target,
        enc,
      );
    },
    binding(target = draw) {
      return implementation.resolveOceanReflectionProbeBinding(device, target);
    },
    params: () => gpu.bufferUploads.get("Ocean probe params UB"),
  };
}

function verifyBake(impl) {
  const f = fixture(impl);
  assert.equal(f.binding().isLive, false);
  assert.equal(f.record(), true);
  assert.deepEqual(f.computePasses[0].dispatches, [
    [16, 8, 1],
    [8, 4, 1],
    [4, 2, 1],
    [2, 1, 1],
  ]);
  assert.equal(f.binding().isLive, true);
  const bake = f.groups.find((g) => g.entries.length === 7);
  const get = (b) => bake.entries.find((e) => e.binding === b).resource;
  assert.equal(get(4), f.clip.atlasView);
  assert.equal(f.params().length, 104 + 4 + 2 * 32);
  assert.equal(f.params()[40], 23);
  assert.equal(f.params()[104 + 4], 76);
  assert.deepEqual([...f.params().slice(24, 26)], [1350, 10800]);
  assert.deepEqual([...f.params().slice(28, 32)], [-130, 1.5, 0, 65]);
  f.submit(true);
  return f;
}

test("FFT reflects the real eye about the water datum and consumes the published grid", () => {
  const f = verifyBake(probe);
  f.frame.frameNumber++;
  assert.equal(f.record(), true);
  assert.equal(f.computePasses.length, 1);
  f.camera.x += 10;
  assert.equal(f.record(), true);
  assert.deepEqual([...f.params().slice(28, 32)], [-140, 1.5, 0, 75]);
  f.submit(true);
  f.publish(2);
  assert.equal(f.record(), true);
  assert.equal(f.computePasses.length, 3);
  f.submit(true);
  f.frame.frameNumber += 2;
  assert.equal(f.record(), false);
  assert.equal(f.binding().isLive, false);
});

test("separate views on one device keep independent bindings and retire only their own handles", () => {
  const f = verifyBake(probe);
  const first = f.binding().probeView;
  const other = { logicalView: {} };
  assert.equal(f.record(other), false);
  f.publish(2, other.logicalView);
  assert.equal(f.record(other), true);
  f.submit(true);
  const second = f.binding(other).probeView;
  assert.notEqual(first, second);
  assert.equal(f.binding().probeView, first);
  probe.releaseOceanReflectionProbeResources(f.draw);
  assert.equal(first.texture.destroyed, true);
  assert.equal(second.texture.destroyed, false);
  probe.releaseOceanReflectionProbeResources(other);
  assert.ok([...f.buffers, ...f.textures].every((x) => x.destroyed));
});

test("retiring a draw releases its unbaked view without invalidating a pending sibling", () => {
  const f = fixture();
  const other = { logicalView: {} };
  const first = f.binding();
  const peer = f.binding(other);
  assert.equal(first.probeView, f.binding().probeView);
  assert.equal(peer.probeView, f.binding(other).probeView);
  assert.equal(f.buffers.length, 0, "binding alone must not allocate a bake");
  probe.releaseOceanReflectionProbeResources(f.draw);
  assert.equal(first.probeView.texture.destroyed, true);
  assert.equal(peer.probeView.texture.destroyed, false);
  f.publish(2, other.logicalView);
  assert.equal(f.record(other), true);
  f.submit(true);
  assert.equal(f.binding(other).isLive, true);
  assert.equal(peer.probeView.texture.destroyed, false);
  probe.releaseOceanReflectionProbeResources(other);
  assert.ok([...f.buffers, ...f.textures].every((x) => x.destroyed));
});

test("the draw snapshots storm and grid coordinates before later queue writes", () => {
  const f = verifyBake(probe);
  f.clip.grid[0] = 114;
  f.clip.storms[4] = 92;
  assert.equal(f.params()[40], 23);
  assert.equal(f.params()[108], 76);
  assert.equal(f.record(), true);
  assert.equal(f.params()[40], 114);
  assert.equal(f.params()[108], 92);
  f.submit(true);
  f.clip.storms[4] = 52;
  assert.equal(f.record(), true);
  assert.equal(f.computePasses.length, 3);
});

test("pending cloud input stays local to its encoder and abandon invalidates both outputs", () => {
  const f = fixture();
  assert.equal(f.record(f.draw, f.device.createCommandEncoder()), false);
  assert.equal(f.record(), true);
  f.submit(false);
  assert.equal(f.binding().isLive, false);
  assert.equal(f.record(), false);
  f.publish(2);
  assert.equal(f.record(), true);
  f.submit(true);
  f.context._cloudCache.regionalCoverageActive = true;
  assert.equal(f.record(), false);
  assert.equal(f.binding().isLive, false);
  f.context._cloudCache.regionalCoverageActive = false;
  assert.equal(f.record(), true);
  f.submit(true);
  f.clip.device = {};
  assert.equal(f.record(), false);
  assert.equal(f.binding().isLive, false);
});

test("paused async startup asks for a redraw and bakes once after compilation", async () => {
  const f = fixture();
  f.device.createComputePipelineAsync = async (desc) =>
    f.device.createComputePipeline(desc);
  assert.equal(f.record(), false);
  assert.equal(f.frame.afterRender.at(-1)(), true);
  assert.equal(f.computePasses.length, 0);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.record(), true);
  f.submit(true);
  assert.equal(f.record(), true);
  assert.equal(f.computePasses.length, 1);
});

test("the dispatch check catches the previous absent camera property", async () => {
  const mutant = await importMutatedModule(
    probePath,
    /WebGPUOceanReflectionProbe\.ts$/,
    (source) =>
      source.replace("us?.cameraPosition ??", "us?.cameraPositionWC ??"),
  );
  assert.throws(() => verifyBake(mutant), assert.AssertionError);
});

function asset(name) {
  const bytes = readFileSync(
    new URL(
      "../../packages/engine/Source/Assets/WaterMask/" + name + ".bin",
      import.meta.url,
    ),
  );
  return bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  );
}

async function sampleRings(provider, lon, lat) {
  const { ToroidalHydroClipmap } = await importBundledTs(
    "Scene/ToroidalHydroClipmap.ts",
  );
  const clip = new ToroidalHydroClipmap({
    classificationProvider: provider,
    useWorker: false,
    gpuComputeBake: false,
    maxStripUploadsPerFrame: 32,
  });
  const samples = [];
  const x = (lon * Math.PI) / 180;
  const y = (lat * Math.PI) / 180;
  try {
    clip.updateForCamera(x, y, {
      uploadToroidalClipmapStrip(u) {
        if (x >= u.west && x < u.east && y >= u.south && y < u.north) {
          const col = Math.floor(((x - u.west) * u.width) / (u.east - u.west));
          // Upload rows increase with latitude. The north-first provider
          // was already flipped when resampling into the toroidal grid.
          const row = Math.floor(
            ((y - u.south) * u.height) / (u.north - u.south),
          );
          samples[u.ringIndex] = u.hydroRgba[4 * (row * u.width + col)];
        }
      },
    });
    return samples;
  } finally {
    clip.destroy();
  }
}

test("the bundled composite keeps all five FFT rings wet in open ocean and dry inland", async () => {
  const {
    GlobalCoastlineWaterClassificationProvider,
    CompositeWaterClassificationProvider,
  } = await importBundledTs("Scene/WaterClassificationProvider.ts");
  const { parseBundledBathymetryTensor } = await importBundledTs(
    "Scene/BathymetryTensorMap.ts",
  );
  const provider = new CompositeWaterClassificationProvider([
    new GlobalCoastlineWaterClassificationProvider(asset("ne50mCoastlines")),
  ]);
  provider.setBathymetryTensor(
    parseBundledBathymetryTensor(asset("globalBathymetryTensor")),
  );
  assert.deepEqual(
    await sampleRings(provider, -11.35, 46.85),
    Array(5).fill(255),
  );
  assert.deepEqual(await sampleRings(provider, 2.35, 48.85), Array(5).fill(0));
});

test("pending generators stay pending while augmentation-only providers still work", async () => {
  let calls = 0;
  const provider = {
    ready: true,
    augmentWaterMask() {
      calls++;
      return new Uint8Array([255]);
    },
  };
  const pending = { ...provider, generateWaterMask: () => undefined };
  assert.deepEqual(await sampleRings(pending, -11.35, 46.85), Array(5).fill(0));
  assert.equal(calls, 0);
  assert.deepEqual(
    await sampleRings(provider, -11.35, 46.85),
    Array(5).fill(255),
  );
  assert.ok(calls > 0);
});

test("north-first provider coverage reaches the northern rows of the uploaded grid", async () => {
  const { ToroidalHydroClipmap } = await importBundledTs(
    "Scene/ToroidalHydroClipmap.ts",
  );
  const clip = new ToroidalHydroClipmap({
    ringCount: 1,
    ringSizeTexels: 16,
    maxStripUploadsPerFrame: 16,
    gpuComputeBake: false,
    useWorker: false,
    classificationProvider: {
      ready: true,
      generateWaterMask(_bounds, dim) {
        const mask = new Uint8Array(dim * dim);
        mask.fill(255, 0, mask.length / 2);
        return mask;
      },
    },
  });
  let examined = 0;
  try {
    clip.updateForCamera(0, 0, {
      uploadToroidalClipmapStrip(u) {
        if (u.height < 4) return;
        const north = 4 * u.width * (u.height - 1);
        assert.equal(u.hydroRgba[0], 0);
        assert.equal(u.hydroRgba[north], 255);
        examined++;
      },
    });
    assert.ok(examined > 0);
  } finally {
    clip.destroy();
  }
});

test("stationary FFT rings adopt a new provider epoch without converting pending or dry to wet", async () => {
  const { ToroidalHydroClipmap } = await importBundledTs(
    "Scene/ToroidalHydroClipmap.ts",
  );
  const provider = {
    ready: true,
    epoch: 0,
    generateWaterMask() {
      if (this.epoch === 0) return undefined;
      const value = this.epoch === 1 ? 255 : 0;
      const mask = new Uint8Array([value]);
      mask._rgbaHydroData = new Uint8Array([value, 32, 64, 128]);
      return mask;
    },
    augmentWaterMask() {
      return new Uint8Array([255]);
    },
  };
  const clip = new ToroidalHydroClipmap({
    classificationProvider: provider,
    useWorker: false,
    ringSizeTexels: 16,
    gpuComputeBake: true,
    maxStripUploadsPerFrame: 32,
  });
  const update = () => {
    clip.updateForCamera(-0.19, 0.81, null);
    return clip.drainGpuBakeJobs();
  };
  try {
    for (const epoch of [0, 1, 2]) {
      provider.epoch = epoch;
      const jobs = update();
      assert.equal(new Set(jobs.map((job) => job.ringIndex)).size, 5);
      for (const { params } of jobs) {
        if (epoch === 0) {
          assert.equal(params.baseMask, undefined);
          continue;
        }
        const value = epoch === 1 ? 255 : 0;
        assert.equal(params.baseMask.length, params.width * params.height);
        assert.ok(params.baseMask.every((x) => x === value));
        assert.deepEqual(
          [...params.baseRgbaHydro.slice(0, 4)],
          [value, 32, 64, 128],
        );
      }
      assert.equal(update().length, 0, "the same epoch does not requeue rings");
    }
  } finally {
    clip.destroy();
  }
});

// A full Moon opposite the Sun over open water; returns the fixture and a
// function that records one frame and reads the mirror's moon term.
function moonMirror(implementation, lighting) {
  const f = fixture(implementation);
  f.prim._waterLevel = 0;
  f.context.uniformState.sunDirectionWC = { x: -1, y: 0, z: 0 };
  f.frame.moonDirectionWC = f.prim._celestialMoonDirection = {
    x: 1,
    y: 0,
    z: 0,
  };
  f.frame.moonPhaseFraction = f.prim._celestialMoonPhase = 1;
  f.frame.atmosphericConditions = { lighting };
  function reflection() {
    assert.equal(f.record(), true);
    const a = f.params()[15];
    f.submit(true);
    return a;
  }
  return { f, reflection };
}

function checkMoonReflection(implementation) {
  // Moonlight reaches the mirror only when the switch is true.
  const lighting = { moonIntensity: 0.05, enableMoonLight: true };
  const { f, reflection } = moonMirror(implementation, lighting);
  assert.equal(reflection(), 1);
  assert.equal(reflection(), 1);
  assert.equal(f.computePasses.length, 1);
  lighting.moonIntensity = 0.025;
  assert.equal(reflection(), 0.5);
  lighting.enableMoonLight = false;
  assert.equal(reflection(), 0);
  lighting.enableMoonLight = true;
  f.prim._celestialMoonDirection.x = -1;
  assert.equal(reflection(), 0);
  f.prim._celestialMoonDirection.x = 1;
  assert.equal(reflection(), 0.5);
  f.context.uniformState.sunDirectionWC.x = 1;
  assert.equal(reflection(), 1);
  lighting.moonIntensity = 0;
  assert.equal(reflection(), 1);
}

test("The globe mirror tracks a rising Moon, intensity and disable without a camera move", async () => {
  checkMoonReflection(probe);
  const inert = await importMutatedModule(
    probePath,
    /WebGPUOceanReflectionProbe\.ts$/,
    (source) =>
      source.replace("if (globeWater) {", "if (false && globeWater) {"),
  );
  assert.throws(() => checkMoonReflection(inert), assert.AssertionError);
});

function checkMissingMoonSwitch(implementation) {
  const lighting = { moonIntensity: 0.05 };
  const { reflection } = moonMirror(implementation, lighting);
  assert.equal(
    reflection(),
    0,
    "a missing switch gives the mirror no moon term",
  );
  lighting.enableMoonLight = true;
  assert.equal(reflection(), 1);
}

test("A missing moonlight switch is off: the globe mirror gets no moon term", async () => {
  checkMissingMoonSwitch(probe);
  const inert = await importMutatedModule(
    probePath,
    /WebGPULunarLighting\.ts$/,
    (source) => {
      const anchor = "lighting?.enableMoonLight !== true ||";
      assert.equal(source.split(anchor).length - 1, 1);
      return source.replace(anchor, "lighting?.enableMoonLight === false ||");
    },
  );
  assert.throws(() => checkMissingMoonSwitch(inert), assert.AssertionError);
});

// A half-lit Moon stands at 90 degrees of phase angle. The mirror's moon term
// follows its brightness, not its lit area: the published rise of the Moon's
// integrated magnitude with the phase angle a in degrees,
// 0.026 |a| + 4e-9 a^4 (Allen, "Astrophysical Quantities"; Krisciunas and
// Schaefer, PASP 103, 1033 (1991)), less what that curve leaves at 180
// degrees. Written out here and not taken from the engine.
function checkHalfMoonReflection(implementation) {
  const flux = (degrees) =>
    10 ** (-0.4 * (0.026 * degrees + 4e-9 * degrees ** 4));
  const halfMoon = (flux(90) - flux(180)) / (1 - flux(180));
  const lighting = { moonIntensity: 0.05, enableMoonLight: true };
  const { f, reflection } = moonMirror(implementation, lighting);
  assert.equal(reflection(), 1);
  f.frame.moonPhaseFraction = 0.5;
  const half = reflection();
  assert.ok(
    Math.abs(half - halfMoon) < 1e-7,
    `the half-lit mirror term is ${half}, the phase law gives ${halfMoon}`,
  );
  f.frame.moonPhaseFraction = 0;
  assert.equal(reflection(), 0);
}

test("The globe mirror's moon term follows the Moon's brightness with phase", async () => {
  checkHalfMoonReflection(probe);
  const linear = await importMutatedModule(
    probePath,
    /WebGPULunarLighting\.ts$/,
    (source) => {
      const anchor = "computeMoonPhaseBrightness(phase) *";
      assert.equal(source.split(anchor).length - 1, 1);
      return source.replace(anchor, "phase *");
    },
  );
  assert.throws(() => checkHalfMoonReflection(linear), assert.AssertionError);
});
