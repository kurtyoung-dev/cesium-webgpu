// ocean-neutral-defaults.spec.mjs
// @purpose Runs the real OceanSurfacePrimitive through the bundled WebGPUOceanRenderer on a recording device and pins its opt-in switches (multiRateCascades, windMacroVariation, enableTierCoupling, underwaterWaveCeiling, spdMipPyramid): with none set every cascade layer is evolved every frame, the foam advects by the frame step alone, the two wind slots of the ocean uniforms are zero, no water tier is resolved and a submerged camera keeps the airborne pipeline; with all set each capability runs.
// @status ACTIVE

import assert from "node:assert/strict";
import test from "node:test";

import { enableEngineTsResolution } from "./lib/engine-ts-resolver.mjs";
import {
  createRecordingDevice,
  loadOceanRenderer,
  makeOceanFrameState,
} from "./lib/ocean-fft-device-harness.mjs";

enableEngineTsResolution();

const ENG = "../../packages/engine/Source";
const Cartesian3 = (await import(`../../packages/core/Source/Cartesian3.js`))
  .default;
const OceanSurfacePrimitive = (
  await import(`${ENG}/Scene/OceanSurfacePrimitive.js`)
).default;
const GlobeWaterOcean = (await import(`${ENG}/Scene/GlobeWaterOcean.js`))
  .default;

const LON = -149.8;
const LAT = -17.5;

// The opt-in switches of the ocean primitive; a page that sets nothing reads
// false from each.
const SWITCHES = [
  "multiRateCascades",
  "windMacroVariation",
  "enableTierCoupling",
  "underwaterWaveCeiling",
  "spdMipPyramid",
];

async function runPrimitive(options, frames, secondsPerFrame = 0.05) {
  const api = await loadOceanRenderer();
  const { device, log } = createRecordingDevice();
  // Counts queue writes into the Stockham slice-parameter buffer.
  let stockhamParamWrites = 0;
  // Copies of every foam advect parameter write, tagged with the frame.
  const foamWrites = [];
  let currentFrame = 0;
  const writeBuffer = device.queue.writeBuffer.bind(device.queue);
  device.queue.writeBuffer = (buffer, ...rest) => {
    if (buffer?.label === "Ocean Stockham params") {
      stockhamParamWrites++;
    }
    if (buffer?.label === "Ocean foam advect params") {
      const data = rest[1];
      const bytes = ArrayBuffer.isView(data)
        ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)
        : data.slice(0);
      foamWrites.push({ frame: currentFrame, f32: new Float32Array(bytes) });
    }
    return writeBuffer(buffer, ...rest);
  };
  const prim = new OceanSurfacePrimitive({
    anchorPosition: Cartesian3.fromDegrees(LON, LAT, 0.0),
    windSpeed: 12.0,
    ifftKernel: "stockham",
    ...options,
  });
  const out = [];
  for (const { frame, altitude } of frames) {
    log.beginFrame(frame);
    currentFrame = frame;
    const camPos = Cartesian3.fromDegrees(LON, LAT, altitude);
    const fsObj = makeOceanFrameState(device, {
      frameNumber: frame,
      seconds: 20.0 + frame * secondsPerFrame,
    });
    fsObj.context.isWebGPU = true;
    fsObj.context._canvas = { width: 640, height: 360 };
    fsObj.context.getFeatureRenderer = () => ({
      update: (p, fs) => api.updateWebGPUOcean(p, fs),
    });
    fsObj.context.uniformState.cameraPosition = camPos;
    fsObj.camera = { positionWC: camPos };
    fsObj.mode = 3;
    prim.update(fsObj);
    await new Promise((done) => setImmediate(done));
    const evolve = log.dispatches.filter(
      (d) => d.frame === frame && d.entryPoint === "evolve",
    );
    const cmd = fsObj.commandList[0];
    let od = null;
    if (cmd) {
      const bg = cmd.bindGroupResolvers[0]();
      const e1 = bg.descriptor.entries.find((e) => e.binding === 1);
      od = Float32Array.from(
        new Float32Array(e1.resource.buffer.bytes.buffer, 0, 76),
      );
    }
    out.push({
      frame,
      evolveLayers: evolve.map((d) => d.workgroups[2]),
      pipelineLabel: String(cmd?.pipeline?.label ?? ""),
      depthWrite: cmd?.pipeline?.descriptor?.depthStencil?.depthWriteEnabled,
      od,
    });
  }
  const submergedPipelines = log.pipelines.filter((p) =>
    String(p.label ?? "").includes("/submerged=1"),
  );
  const result = {
    prim,
    frames: out,
    submergedPipelines,
    stockhamParamWrites,
    foamWrites,
  };
  api.destroyWebGPUOceanResources(prim);
  return result;
}

const FRAMES = [
  { frame: 1, altitude: 15.0 },
  { frame: 2, altitude: 15.0 },
  { frame: 3, altitude: 15.0 },
  { frame: 4, altitude: 15.0 },
  { frame: 5, altitude: 15.0 },
  { frame: 6, altitude: 15.0 },
  { frame: 7, altitude: -12.0 },
  { frame: 8, altitude: -12.0 },
  { frame: 9, altitude: -12.0 },
];

test("defaults: every ocean opt-in switch reads false on the primitive and on the globe facade", () => {
  const prim = new OceanSurfacePrimitive({
    anchorPosition: Cartesian3.fromDegrees(LON, LAT, 0.0),
  });
  for (const name of SWITCHES) {
    assert.equal(prim[name], false, `OceanSurfacePrimitive.${name}`);
  }
  assert.equal(new GlobeWaterOcean().multiRateCascades, false);
});

test("off arm: full cascades every frame, zero wind slots, no tier, airborne pipeline when submerged", async () => {
  const r = await runPrimitive({}, FRAMES);
  assert.equal(r.prim.windMacroVariation, false);
  for (const f of r.frames) {
    // Every evolve dispatch covers all three cascade layers, as on MAIN,
    // which evolved every layer every frame.
    for (const z of f.evolveLayers) {
      assert.equal(z, 3, `frame ${f.frame}: full cascade evolve`);
    }
    if (!f.od) {
      continue;
    }
    // MAIN wrote 0 into the w lanes of anchorHigh and anchorLow.
    assert.equal(f.od[3], 0, `frame ${f.frame}: od[3]`);
    assert.equal(f.od[7], 0, `frame ${f.frame}: od[7]`);
    assert.ok(!f.pipelineLabel.includes("/submerged=1"));
    assert.equal(
      f.depthWrite,
      true,
      `frame ${f.frame}: depth-writing pipeline`,
    );
  }
  const evolvedFrames = r.frames.filter((f) => f.evolveLayers.length > 0);
  assert.ok(evolvedFrames.length >= 5, "the spectrum evolves on most frames");
  const drawn = r.frames.filter((f) => f.od);
  assert.ok(drawn.length >= 6, "the ocean draws on most frames");
  assert.ok(
    drawn.some((f) => f.frame >= 8),
    "a submerged frame draws",
  );
  assert.equal(r.submergedPipelines.length, 0, "no submerged pipeline built");
  assert.equal(
    r.stockhamParamWrites,
    1,
    "the slice parameters are written once, at creation, never per frame",
  );
  assert.equal(r.prim._activeWaterTierId, undefined, "no tier resolved");
  assert.equal(r.prim._activeWaterTierName, undefined);
});

test("on arm: multi-rate schedule, wind slots, tier resolution and the submerged ceiling all run", async () => {
  const r = await runPrimitive(
    {
      multiRateCascades: true,
      windMacroVariation: true,
      enableTierCoupling: true,
      underwaterWaveCeiling: true,
    },
    FRAMES,
  );
  const airborne = r.frames.filter((f) => f.frame <= 6);
  const partial = airborne.flatMap((f) => f.evolveLayers).filter((z) => z < 3);
  assert.ok(partial.length > 0, "some frames evolve fewer than 3 layers");
  assert.ok(r.stockhamParamWrites > 1, "the schedule writes slice parameters");
  assert.ok(
    airborne.some((f) => f.od && (f.od[3] !== 0 || f.od[7] !== 0)),
    "wind slots carry the scaled wind direction",
  );
  assert.equal(typeof r.prim._activeWaterTierId, "number");
  const dived = r.frames.filter((f) => f.frame >= 8);
  assert.ok(
    dived.some((f) => f.pipelineLabel.includes("/submerged=1")),
    "a submerged camera draws through the two-sided pipeline",
  );
});

// Foam advect parameters: word 2 is the frame step, words 13 to 15 the
// per-layer steps the shader prefers when above 0.
const STEADY_FRAMES = [1, 2, 3, 4, 5, 6].map((frame) => ({
  frame,
  altitude: 15.0,
}));

test("off arm: frames 0.5 s apart advect the foam by MAIN's step (word 2 clamped to 0.25, per-layer words 0)", async () => {
  const r = await runPrimitive({}, STEADY_FRAMES, 0.5);
  const steady = r.foamWrites.filter((w) => w.frame >= 3);
  assert.ok(steady.length >= 2, "the foam parameters are written per frame");
  for (const w of steady) {
    assert.equal(w.f32[2], 0.25, `frame ${w.frame}: word 2`);
    for (let l = 0; l < 3; l++) {
      assert.equal(
        w.f32[13 + l],
        0,
        `frame ${w.frame}: per-layer word ${13 + l}`,
      );
    }
  }
});

test("on arm: with multi-rate cascades the per-layer steps are written", async () => {
  const r = await runPrimitive({ multiRateCascades: true }, STEADY_FRAMES, 0.5);
  const steady = r.foamWrites.filter((w) => w.frame >= 3);
  assert.ok(
    steady.some((w) => [13, 14, 15].some((i) => w.f32[i] > 0.25)),
    "a per-layer step above MAIN's 0.25 clamp is written",
  );
});
