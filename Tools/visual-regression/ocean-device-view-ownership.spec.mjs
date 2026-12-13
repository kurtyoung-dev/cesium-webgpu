// @purpose Checks ocean draws, spectrum changes and teardown across views and GPU devices.
// @status ACTIVE

import assert from "node:assert/strict";
import { setImmediate as flush } from "node:timers/promises";
import test from "node:test";
import Cartesian3 from "../../packages/core/Source/Cartesian3.js";
import {
  createRecordingDevice,
  loadOceanRenderer,
  makeOceanFrameState,
} from "./lib/ocean-fft-device-harness.mjs";

import { enableEngineTsResolution } from "./lib/engine-ts-resolver.mjs";

enableEngineTsResolution();

const { default: FeatureRendererKey } =
  await import("../../packages/engine/Source/Renderer/FeatureRendererKey.js");
const { default: OceanSurfacePrimitive } =
  await import("../../packages/engine/Source/Scene/OceanSurfacePrimitive.js");

const runtime = await loadOceanRenderer();
const dispatch = {
  update: runtime.updateWebGPUOcean,
  destroy: runtime.destroyWebGPUOceanResources,
};
const xPosition = [6378637, 0, 0];
const yPosition = [0, 6379137, 0];
const seaRadius = 6378137;

function physicalDevice() {
  const owner = createRecordingDevice({ asyncPipelines: false });
  const loss = Promise.withResolvers();
  owner.device.lost = loss.promise;
  owner.lose = () =>
    loss.resolve({ reason: "unknown", message: "lost device" });
  return owner;
}

function contextFor(owner) {
  const { context } = makeOceanFrameState(owner.device);
  context.isWebGPU = true;
  context.getFeatureRenderer = (key) =>
    key === FeatureRendererKey.FFT_OCEAN ? dispatch : undefined;
  return context;
}

function viewFor(context, position) {
  const camera = { positionWC: new Cartesian3(...position) };
  return {
    camera,
    context,
    refraction: { kind: "view", texture: { label: "view refraction" } },
  };
}

function activate(view) {
  view.context.uniformState.cameraPosition = view.camera.positionWC;
  view.context._refractionSceneView = view.refraction;
}

function update(primitive, view, seconds) {
  const frame = makeOceanFrameState(view.context.device, {
    seconds,
    frameNumber: Math.round(seconds * 60),
  });
  frame.view = view;
  frame.camera = view.camera;
  frame.context = view.context;
  activate(view);
  primitive.update(frame);
  return frame.commandList;
}

function bindDraw(commands, view) {
  assert.equal(commands.length, 1, "one ocean command must be drawable");
  activate(view);
  let group;
  let draws = 0;
  const pass = {
    setPipeline() {},
    setVertexBuffer() {},
    setIndexBuffer() {},
    setBindGroup(index, value) {
      if (index === 0) {
        group = value;
      }
    },
    drawIndexed(count) {
      assert.ok(count > 0);
      draws++;
    },
  };
  commands[0].execute(pass);
  assert.equal(draws, 1);
  assert.ok(group);
  return (binding) =>
    group.resolvedEntries.find((entry) => entry.binding === binding);
}

function submittedDraw(binding, view) {
  const point = view.camera.positionWC;
  const read = (number) => {
    const { buffer } = binding(number);
    assert.equal(buffer.destroyed, false, "pending draws retain live uniforms");
    return new Float32Array(buffer.bytes.buffer, buffer.bytes.byteOffset);
  };
  const camera = read(0);
  const ocean = read(1);
  assert.deepEqual(
    [0, 1, 2].map((i) => camera[20 + i] + camera[24 + i]),
    [point.x, point.y, point.z],
    "camera position used by the submitted command",
  );
  const radius = Math.hypot(point.x, point.y, point.z);
  for (const [i, axis] of ["x", "y", "z"].entries()) {
    const anchor = ocean[i] + ocean[4 + i];
    assert.ok(
      Math.abs(anchor - (seaRadius * point[axis]) / radius) < 0.02,
      "equatorial ocean anchor used by the submitted command",
    );
  }
  assert.equal(binding(5).view, view.refraction);
  const displacement = binding(2).texture;
  assert.equal(displacement.destroyed, false);
  return displacement;
}

function surface(t) {
  const p = new OceanSurfacePrimitive({
    windSpeed: 12,
    tideEnabled: false,
    verticalDatum: "ELLIPSOID",
  });
  t.after(() => {
    if (!p.isDestroyed()) {
      p.destroy();
    }
  });
  return p;
}

function live(log) {
  return log.liveTextures().length + log.liveBuffers().length;
}

function spectrumWinds(log, offset = 0) {
  return log.dispatches
    .slice(offset)
    .filter((d) => d.entryPoint === "initialSpectrum")
    .map((d) => {
      const bytes = d.entries.find((entry) => entry.binding === 2).buffer.bytes;
      const params = new DataView(bytes.buffer, bytes.byteOffset);
      return [16, 20, 24].map((offset) => params.getFloat32(offset, true));
    });
}

// Track the observable order of ocean FFT producers on the device queue. A
// context may record its work into its own frame or publish a separate command
// buffer before another context samples it.
function samplesProduced(dispatches) {
  const samples = new Map();
  let time;
  for (const step of dispatches) {
    if (step.entryPoint === "evolve") {
      const uniform = step.entries.find((e) => e.binding === 3).buffer.bytes;
      time = new DataView(uniform.buffer, uniform.byteOffset).getFloat32(
        16,
        true,
      );
    }
    // The surface merge writes both displacement and slope. Subsequent mip
    // reductions share its entry-point name but do not write the slope output.
    if (
      step.entryPoint === "merge" &&
      step.entries.some((e) => e.binding === 4)
    ) {
      assert.ok(Number.isFinite(time), "surface merge follows an evolution");
      samples.set(step.entries.find((e) => e.binding === 2).texture, time);
    }
  }
  return samples;
}

function recordingQueue(owner) {
  if (owner.timeline) {
    return owner.timeline;
  }
  const streams = new WeakMap();
  const committed = new Map();
  const device = owner.device;
  const create = device.createCommandEncoder.bind(device);
  device.createCommandEncoder = (description) => {
    const encoder = create(description);
    const stream = [];
    streams.set(encoder, stream);
    const begin = encoder.beginComputePass.bind(encoder);
    encoder.beginComputePass = (descriptor) => {
      const pass = begin(descriptor);
      const dispatch = pass.dispatchWorkgroups.bind(pass);
      pass.dispatchWorkgroups = (...counts) => {
        dispatch(...counts);
        stream.push(owner.log.dispatches.at(-1));
      };
      return pass;
    };
    const finish = encoder.finish.bind(encoder);
    encoder.finish = () => {
      const buffer = finish();
      streams.set(buffer, stream);
      return buffer;
    };
    return encoder;
  };
  const submit = device.queue.submit.bind(device.queue);
  device.queue.submit = (buffers) => {
    for (const buffer of buffers) {
      for (const [surface, time] of samplesProduced(streams.get(buffer))) {
        committed.set(surface, time);
      }
    }
    submit(buffers);
  };
  owner.timeline = { committed, streams };
  return owner.timeline;
}

function frameEncoder(owner, context) {
  const timeline = recordingQueue(owner);
  const encoder = owner.device.createCommandEncoder({
    label: "queued ocean frame",
  });
  const callbacks = [];
  context.currentCommandEncoder = encoder;
  context.enqueueAfterCommandEncoderSubmit = (producer, callback) => {
    assert.equal(producer, encoder);
    callbacks.push(callback);
    return true;
  };
  return {
    dispatches: timeline.streams.get(encoder),
    committed: timeline.committed,
    finish(submitted) {
      if (submitted) {
        owner.device.queue.submit([encoder.finish()]);
      }
      for (const callback of callbacks.splice(0)) {
        callback(submitted);
      }
      context.currentCommandEncoder = null;
    },
  };
}

function producedSample(encoder, draw, view, elapsed) {
  const displacement = submittedDraw(draw, view);
  const local = samplesProduced(encoder.dispatches);
  const value = local.get(displacement) ?? encoder.committed.get(displacement);
  assert.equal(
    value,
    elapsed,
    "the draw sees its own produced or already submitted wave clock",
  );
  return displacement;
}

test("two views in one encoder reuse one wave sample until the queued draws retire", (t) => {
  const p = surface(t);
  const device = physicalDevice();
  const context = contextFor(device);
  const a = viewFor(context, xPosition);
  const b = viewFor(context, yPosition);
  const shared = frameEncoder(device, context);
  const drawA = bindDraw(update(p, a, 30), a);
  const count = shared.dispatches.length;
  const drawB = bindDraw(update(p, b, 30), b);
  assert.ok(count > 0);
  assert.equal(shared.dispatches.length, count);
  const wave = producedSample(shared, drawA, a, 0);
  assert.equal(submittedDraw(drawB, b), wave);
  runtime.releaseOceanViewResources(context, a);
  p.destroy();
  // The command buffer is still open. Its two draws and the common sample
  // remain owned until the producer reports queue submission.
  assert.equal(submittedDraw(drawA, a), wave);
  assert.equal(submittedDraw(drawB, b), wave);
  shared.finish(true);
  assert.equal(live(device.log), 0);
});

for (const later of [30, 31]) {
  test(`independent ocean encoders may submit in reverse order with a second clock of ${later}`, (t) => {
    const p = surface(t);
    const device = physicalDevice();
    const a = viewFor(contextFor(device), xPosition);
    const b = viewFor(contextFor(device), yPosition);
    const first = frameEncoder(device, a.context);
    const drawA = bindDraw(update(p, a, 30), a);
    const second = frameEncoder(device, b.context);
    const drawB = bindDraw(update(p, b, later), b);

    // The second encoder is submitted before the first. It cannot rely on a
    // wave producer that is still pending in the unsubmitted first encoder.
    producedSample(second, drawB, b, later - 30);
    second.finish(true);
    producedSample(first, drawA, a, 0);
    first.finish(true);

    // Revisiting the second instant can reuse an already correct sample or
    // recompute one. Reusing the older sample would display the wrong clock.
    const revisit = frameEncoder(device, b.context);
    const onceMore = bindDraw(update(p, b, later), b);
    producedSample(revisit, onceMore, b, later - 30);
    revisit.finish(true);
    p.destroy();
    assert.equal(live(device.log), 0);
  });
}

test("abandoning the initial FFT at a paused instant forces a complete retry", (t) => {
  const p = surface(t);
  const device = physicalDevice();
  const view = viewFor(contextFor(device), xPosition);
  const failed = frameEncoder(device, view.context);
  const initial = bindDraw(update(p, view, 20), view);
  producedSample(failed, initial, view, 0);
  failed.finish(false);

  const retry = frameEncoder(device, view.context);
  const recovered = bindDraw(update(p, view, 20), view);
  const sample = producedSample(retry, recovered, view, 0);
  assert.ok(retry.dispatches.some((d) => d.entryPoint === "initialSpectrum"));
  retry.finish(true);

  const settled = frameEncoder(device, view.context);
  const draw = bindDraw(update(p, view, 20), view);
  assert.equal(settled.dispatches.length, 0);
  assert.equal(submittedDraw(draw, view), sample);
  settled.finish(true);
  p.destroy();
  assert.equal(live(device.log), 0);
});

test("one ocean view submits the requested camera, surface and refraction", (t) => {
  const owner = physicalDevice();
  const view = viewFor(contextFor(owner), xPosition);
  const p = surface(t);
  submittedDraw(bindDraw(update(p, view, 1), view), view);
  assert.deepEqual(spectrumWinds(owner.log), [[1, 0, 12]]);
  p.destroy();
  assert.equal(live(owner.log), 0);
});

for (const sharing of ["one context", "two contexts"]) {
  test(`two pending ocean views keep their draw inputs and share one FFT in ${sharing}`, (t) => {
    const owner = physicalDevice();
    const context = contextFor(owner);
    const left = viewFor(context, xPosition);
    const right = viewFor(
      sharing === "one context" ? context : contextFor(owner),
      yPosition,
    );
    const p = surface(t);
    const leftCommands = update(p, left, 10);
    const firstCount = owner.log.dispatches.length;
    assert.ok(firstCount > 0);
    const rightCommands = update(p, right, 10);
    assert.equal(
      owner.log.dispatches.length,
      firstCount,
      "the equal instant shares its FFT",
    );
    const a = bindDraw(leftCommands, left);
    const b = bindDraw(rightCommands, right);
    // Queue writes for the second draw precede submission of both encoded draws.
    const textureA = submittedDraw(a, left);
    const textureB = submittedDraw(b, right);
    assert.equal(textureA, textureB);
  });
}

test("releasing a view frees its draw buffers and preserves its shared simulation", async (t) => {
  const p = surface(t);
  const owner = physicalDevice();
  const context = contextFor(owner);
  const departing = viewFor(context, xPosition);
  const remaining = viewFor(context, yPosition);
  const a = bindDraw(update(p, departing, 4), departing);
  const surfaceA = submittedDraw(a, departing);
  const b = bindDraw(update(p, remaining, 4), remaining);
  const surfaceB = submittedDraw(b, remaining);
  assert.equal(surfaceA, surfaceB);
  const dispatches = owner.log.dispatches.length;
  assert.equal(typeof runtime.releaseOceanViewResources, "function");
  runtime.releaseOceanViewResources(context, departing);
  await flush();
  for (const number of [0, 1]) {
    assert.equal(a(number).buffer.destroyed, true, "retired view buffers");
    assert.equal(b(number).buffer.destroyed, false, "remaining view buffers");
  }
  assert.equal(
    submittedDraw(bindDraw(update(p, remaining, 4), remaining), remaining),
    surfaceB,
  );
  assert.equal(owner.log.dispatches.length, dispatches);
  p.destroy();
  assert.equal(live(owner.log), 0);
});

test("two devices retain their own ready surface and both rebake a public wind change", (t) => {
  const p = surface(t);
  const owners = [physicalDevice(), physicalDevice()];
  const views = owners.map((owner, i) =>
    viewFor(contextFor(owner), i ? yPosition : xPosition),
  );
  const pending = views.map((v) => update(p, v, 1));
  const before = owners.map((o) => o.log.dispatches.length);
  const initial = pending.map((commands, i) =>
    submittedDraw(bindDraw(commands, views[i]), views[i]),
  );
  assert.notEqual(initial[0], initial[1]);
  assert.ok(owners.every((o, i) => o.log.textures.includes(initial[i])));
  for (const [i, view] of views.entries()) {
    submittedDraw(bindDraw(update(p, view, 1), view), view);
    assert.equal(owners[i].log.dispatches.length, before[i]);
  }
  p.windSpeed = 25;
  for (const [i, view] of views.entries()) {
    submittedDraw(bindDraw(update(p, view, 1), view), view);
    assert.deepEqual(spectrumWinds(owners[i].log, before[i]), [[1, 0, 25]]);
  }
  const settled = owners.map((o) => o.log.dispatches.length);
  for (const [i, view] of views.entries()) {
    submittedDraw(bindDraw(update(p, view, 1), view), view);
    assert.equal(owners[i].log.dispatches.length, settled[i]);
  }
  const direction = Math.PI / 2;
  p.windDirection = direction;
  for (const [i, view] of views.entries()) {
    submittedDraw(bindDraw(update(p, view, 1), view), view);
    assert.deepEqual(spectrumWinds(owners[i].log, settled[i]), [
      [Math.fround(Math.cos(direction)), Math.fround(Math.sin(direction)), 25],
    ]);
  }
  p.destroy();
  assert.ok(owners.every((owner) => live(owner.log) === 0));
});

test("device loss and late compilation leave the peer and replacement drawable", async (t) => {
  const p = surface(t);
  const old = physicalDevice();
  const peer = physicalDevice();
  const replacement = physicalDevice();
  const waiting = [];
  old.device.createComputePipelineAsync = (descriptor) => {
    const gate = Promise.withResolvers();
    waiting.push(() =>
      gate.resolve(old.device.createComputePipeline(descriptor)),
    );
    return gate.promise;
  };
  const oldView = viewFor(contextFor(old), xPosition);
  const peerView = viewFor(contextFor(peer), yPosition);
  assert.equal(update(p, oldView, 5).length, 0);
  assert.ok(waiting.length > 0);
  const peerSurface = submittedDraw(
    bindDraw(update(p, peerView, 5), peerView),
    peerView,
  );
  const dispatches = peer.log.dispatches.length;
  old.lose();
  await flush();
  assert.equal(
    live(old.log),
    0,
    "loss releases the old device before its pipelines resolve",
  );
  oldView.context.device = replacement.device;
  const newSurface = submittedDraw(
    bindDraw(update(p, oldView, 5), oldView),
    oldView,
  );
  for (const settle of waiting) {
    settle();
  }
  await flush();
  assert.equal(live(old.log), 0);
  const survivor = submittedDraw(
    bindDraw(update(p, peerView, 5), peerView),
    peerView,
  );
  assert.equal(survivor, peerSurface);
  assert.equal(peer.log.dispatches.length, dispatches);
  assert.equal(
    submittedDraw(bindDraw(update(p, oldView, 5), oldView), oldView),
    newSurface,
  );
  p.destroy();
  assert.equal(live(peer.log), 0);
  assert.equal(live(replacement.log), 0);
});

test("replacing one context's device preserves another context still using the old device", (t) => {
  const p = surface(t);
  const original = physicalDevice();
  const replacement = physicalDevice();
  const migrant = viewFor(contextFor(original), xPosition);
  const resident = viewFor(contextFor(original), yPosition);
  submittedDraw(bindDraw(update(p, migrant, 3), migrant), migrant);
  const old = submittedDraw(
    bindDraw(update(p, resident, 3), resident),
    resident,
  );
  const before = original.log.dispatches.length;
  migrant.context.device = replacement.device;
  const fresh = submittedDraw(
    bindDraw(update(p, migrant, 3), migrant),
    migrant,
  );
  assert.notEqual(fresh, old);
  assert.ok(replacement.log.textures.includes(fresh));
  const remaining = submittedDraw(
    bindDraw(update(p, resident, 3), resident),
    resident,
  );
  assert.equal(remaining, old);
  assert.equal(original.log.dispatches.length, before);
  p.destroy();
  assert.equal(live(original.log), 0);
  assert.equal(live(replacement.log), 0);
});

test("disposing before compilation settles releases every device permanently", async (t) => {
  const p = surface(t);
  const owners = [physicalDevice(), physicalDevice()];
  const finish = [];
  for (const [i, owner] of owners.entries()) {
    owner.device.createRenderPipelineAsync = (descriptor) => {
      const gate = Promise.withResolvers();
      finish.push(() =>
        gate.resolve(owner.device.createRenderPipeline(descriptor)),
      );
      return gate.promise;
    };
    const view = viewFor(contextFor(owner), i ? yPosition : xPosition);
    assert.equal(update(p, view, 2).length, 0);
    assert.ok(live(owner.log) > 0);
  }
  assert.equal(finish.length, 2);
  assert.ok(owners.every((owner) => live(owner.log) > 0));
  p.destroy();
  for (const resolve of finish) {
    resolve();
  }
  await flush();
  assert.ok(owners.every((owner) => live(owner.log) === 0));
});
