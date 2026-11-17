import assert from "node:assert/strict";
import test from "node:test";
import {
  load,
  fixture,
  reader,
  owner,
  queryUpload,
} from "./cloud-spatial-proxy-consumer-view-support.mjs";

const api = await load();
function cleanup(f, ...views) {
  for (const item of views) item.view.destroy();
  f.p.destroy();
  for (const item of views) item.ack();
  f.ack();
}

test("canonical twelve-float query preserves defaults, clamps and clears reserved words", () => {
  const data = new Float32Array(12).fill(91);
  api.writeCloudSpatialProxyQuery(
    data,
    true,
    { cloudSpatialHlod: true },
    8,
    128,
  );
  assert.deepEqual([...data], [1, 1, 0, 4, 100000, 4, 8, 128, 0, 0, 0, 0]);
  api.writeCloudSpatialProxyQuery(
    data,
    false,
    {
      cloudSpatialImpostor: true,
      cloudSpatialProxyHlodSteps: 99,
      cloudSpatialProxyMinDistance: -1,
      cloudSpatialProxyImpostorRatio: 0,
    },
    0,
    0,
  );
  assert.deepEqual([...data], [0, 0, 1, 16, 0, 2, 0, 0, 0, 0, 0, 0]);
  assert.throws(
    () => api.writeCloudSpatialProxyQuery(new Float32Array(8), true, {}, 1, 1),
    RangeError,
  );
});

test("policy admits exactly basic recipes while preserving producer masks and default-off", () => {
  for (const [variant, kind] of [
    ["base", "single"],
    ["typed", "single"],
    ["joint", "joint"],
    ["population", "population"],
    ["wind", "population"],
  ]) {
    const f = fixture(api, variant);
    const before = [f.r.inputs.definesHi, f.r.inputs.definesExt];
    const policy = api.cloudSpatialProxyConsumerPolicy(f.r);
    assert.equal(policy?.kind, kind);
    assert.equal(policy.sourceDefinesHi, before[0]);
    assert.equal(policy.sourceDefinesExt, before[1]);
    assert.equal(policy.definesHi, before[0] | api.H.CLOUD_SPATIAL_PROXY);
    assert.equal(policy.definesExt, before[1]);
    assert.deepEqual([f.r.inputs.definesHi, f.r.inputs.definesExt], before);
    assert.equal(api.cloudSpatialProxyConsumerPolicy(f.r, {}), null);
    f.p.destroy();
    f.ack();
  }
  const changes = [
    (f) => (f.r.options.cloudSpatialProxyRegional = false),
    (f) => (f.r.options.cloudSpatialProxyProfiles = true),
    (f) => (f.r.options.cloudSpatialProxyResidency = true),
    (f) => (f.r.options.cloudSpatialProxyPages = true),
    (f) => (f.r.options.unrecognized = true),
    (f) => (f.r.inputs.transition = true),
    (f) => (f.r.data[175] = 1),
    (f) => (f.r.inputs.definesHi |= api.H.CLOUD_SPATIAL_PROXY),
    (f) => (f.r.inputs.definesExt |= 1 << 20),
    (f) => (f.r.inputs.sampledTextures = 16),
    (f) => (f.r.inputs.storageBuffers = 9),
    (f) => (f.r.data[74] |= api.CLOUD_QF_MULTI_DECK),
    (f) => (f.r.options.cloudSpatialProxyJointDecks = true),
  ];
  for (const change of changes) {
    const f = fixture(api);
    change(f);
    assert.equal(api.cloudSpatialProxyConsumerPolicy(f.r), null);
    f.p.destroy();
    f.ack();
  }
  const population = fixture(api, "population");
  population.r.inputs.definesHi |= api.H.CLOUD_JOINT_SPATIAL_PROXY;
  population.r.options.cloudSpatialProxyJointDecks = true;
  assert.equal(api.cloudSpatialProxyConsumerPolicy(population.r), null);
  population.p.destroy();
  population.ack();
});

test("reader never drives producer; all supported published recipes bind actual physical fields", async () => {
  for (const variant of ["base", "typed", "joint", "population", "wind"]) {
    const f = fixture(api, variant);
    const item = reader(api, f);
    assert.equal(item.view.prepare(f.r, f.gpu), false);
    assert.equal(f.d.native.length, 0);
    await f.finish();
    const textureCount = f.d.native.filter((v) => v.format).length;
    f.p.prepare = () => assert.fail("a reader must not prepare its producer");
    const o = owner();
    const binding = item.view.binding(o, o.encoder, f.r, f.gpu);
    assert.ok(binding);
    assert.equal(item.view.ready, true);
    assert.equal(o.calls, 1);
    assert.equal(binding.view.texture.format, "rgba32float");
    assert.equal(binding.view.dimension, "2d-array");
    assert.equal(f.d.native.filter((v) => v.format).length, textureCount);
    assert.equal(item.view.bytes, 48);
    assert.deepEqual(
      queryUpload(f, binding),
      [1, 1, 0, 4, 100000, 4, 8, 128, 0, 0, 0, 0],
    );
    o.settle();
    o.settle(false);
    cleanup(f, item);
    assert.equal(f.references, 0);
  }
});

test("a publication with wrong physical shape, format, layers or mips cannot become ready", async () => {
  for (const [name, value] of [
    ["format", "rgba16float"],
    ["dimension", "3d"],
    ["width", 256],
    ["height", 65],
    ["depthOrArrayLayers", 2],
    ["mipLevelCount", 7],
    ["sampleCount", 4],
  ]) {
    const f = fixture(api);
    await f.finish();
    const selected = f.p.acquire(f.r, f.gpu);
    selected.texture[name] = value;
    selected.release();
    const item = reader(api, f);
    assert.equal(item.view.prepare(f.r, f.gpu), false, name);
    assert.equal(item.view.bytes, 0);
    cleanup(f, item);
  }
});

test("two Views own distinct queries while borrowing one field without duplicate charges", async () => {
  const f = fixture(api);
  await f.finish();
  const before = api.cloudWorkBudgetStatistics(f.d).reservedBytes;
  const census = api.snapshotCloudGpuMemory(f.d);
  const a = reader(api, f),
    b = reader(api, f);
  const ao = owner(),
    bo = owner();
  const ab = a.view.binding(ao, ao.encoder, f.r, f.gpu);
  const bb = b.view.binding(bo, bo.encoder, f.r, f.gpu);
  assert.equal(ab.view, bb.view);
  assert.notEqual(ab.uniform, bb.uniform);
  assert.equal(api.cloudWorkBudgetStatistics(f.d).reservedBytes, before + 96);
  const after = api.snapshotCloudGpuMemory(f.d);
  assert.equal(after.textureBytes, census.textureBytes);
  assert.equal(after.bufferBytes, census.bufferBytes + 96);
  const owned = [];
  a.view.visitGpuResources((resource) => owned.push(resource));
  assert.deepEqual(owned, [ab.uniform]);
  assert.equal(a.view.prepare(f.r, f.gpu, {}), false);
  assert.equal(
    b.view.ready,
    true,
    "disabling one reader leaves the shared producer and other reader ready",
  );
  ao.settle();
  bo.settle();
  cleanup(f, a, b);
  assert.equal(api.cloudWorkBudgetStatistics(f.d).reservedBytes, 0);
});

test("disable and destroy retain encoded publication and query until the same one callback", async () => {
  for (const action of ["disable", "destroy"]) {
    const f = fixture(api);
    await f.finish();
    const item = reader(api, f),
      o = owner();
    const binding = item.view.binding(o, o.encoder, f.r, f.gpu);
    assert.ok(binding);
    if (action === "disable")
      assert.equal(item.view.prepare(f.r, f.gpu, {}), false);
    else item.view.destroy();
    f.p.destroy();
    assert.equal(item.view.ready, false);
    assert.equal(item.view.bytes, 48);
    assert.equal(item.retirements.length, 0);
    assert.equal(f.pending.length, 0);
    assert.equal(f.references, 1);
    o.settle(false);
    o.settle(true);
    assert.equal(item.retirements.length, 1);
    assert.equal(f.pending.length, 7);
    assert.equal(f.references, 0);
    assert.equal(item.view.bytes, 48);
    item.ack();
    f.ack();
    assert.equal(item.view.bytes, 0);
    assert.equal(binding.uniform.destroyed, 1);
    cleanup(f, item);
  }
});

test("in-flight queries are immutable and four charged epochs bound pending/retired memory", async () => {
  const f = fixture(api);
  await f.finish();
  const item = reader(api, f),
    owners = [],
    bindings = [];
  for (let steps = 4; steps < 8; steps++) {
    const o = owner();
    owners.push(o);
    const binding = item.view.binding(o, o.encoder, f.r, f.gpu, {
      ...f.r.options,
      cloudSpatialProxyHlodSteps: steps,
    });
    assert.ok(binding);
    bindings.push(binding);
    assert.equal(queryUpload(f, binding)[3], steps);
  }
  assert.equal(new Set(bindings.map((v) => v.uniform)).size, 4);
  assert.equal(item.view.bytes, 192);
  const denied = owner();
  assert.equal(
    item.view.binding(denied, denied.encoder, f.r, f.gpu, {
      ...f.r.options,
      cloudSpatialProxyHlodSteps: 8,
    }),
    null,
  );
  assert.equal(denied.calls, 0);
  owners[0].settle();
  assert.equal(item.view.bytes, 192, "queued destruction remains charged");
  item.ack();
  assert.equal(item.view.bytes, 144);
  const last = owner();
  const admitted = item.view.binding(last, last.encoder, f.r, f.gpu, {
    ...f.r.options,
    cloudSpatialProxyHlodSteps: 8,
  });
  assert.ok(admitted);
  for (const binding of bindings)
    assert.equal(queryUpload(f, binding)[3], binding.queryEpoch + 3);
  owners[0].settle(false);
  assert.equal(
    admitted.uniform.destroyed,
    0,
    "old callbacks cannot retire a newer epoch",
  );
  for (const o of owners) o.settle();
  last.settle();
  cleanup(f, item);
});

test("same data/source/view reuses one immutable query even across exact encoders", async () => {
  const f = fixture(api);
  await f.finish();
  const item = reader(api, f),
    a = owner(),
    b = owner();
  const first = item.view.binding(a, a.encoder, f.r, f.gpu);
  const second = item.view.binding(b, b.encoder, f.r, f.gpu);
  assert.equal(first.uniform, second.uniform);
  assert.equal(first.queryEpoch, second.queryEpoch);
  assert.equal(item.view.bytes, 48);
  queryUpload(f, first);
  item.view.destroy();
  f.p.destroy();
  a.settle();
  assert.equal(item.retirements.length, 0);
  b.settle();
  assert.equal(item.retirements.length, 1);
  item.ack();
  f.ack();
});

test("early, rejected and throwing admission never yield a binding or strand holds", async () => {
  for (const mode of ["early", "reject", "throw"]) {
    const f = fixture(api);
    await f.finish();
    const item = reader(api, f),
      o = owner(mode);
    assert.equal(item.view.binding(o, o.encoder, f.r, f.gpu), null);
    assert.equal(o.calls, 1);
    if (mode === "throw") assert.ok(item.view.error);
    cleanup(f, item);
    assert.equal(f.references, 0);
    assert.equal(item.view.bytes, 0);
  }
});

test("source/GPU changes and reentrant preparation during admission cannot select stale work", async () => {
  for (const change of [
    (f) => f.r.data[40]++,
    (f) => f.stale(),
    (f, item) => item.view.destroy(),
    (f, item) =>
      item.view.prepare(f.r, f.gpu, {
        ...f.r.options,
        cloudSpatialProxyHlodSteps: 9,
      }),
  ]) {
    const f = fixture(api);
    await f.finish();
    const item = reader(api, f);
    const o = owner("accept", () => change(f, item));
    assert.equal(item.view.binding(o, o.encoder, f.r, f.gpu), null);
    f.p.destroy();
    item.view.destroy();
    const admittedQuery = f.d.native.find(
      (value) => value.label === "Cloud geographic view query",
    );
    assert.ok(
      item.retirements.every((value) => value.resource !== admittedQuery),
      "the exact admitted query waits for encoder disposition",
    );
    o.settle();
    o.settle(false);
    item.ack();
    f.ack();
    assert.equal(item.view.bytes, 0);
    assert.equal(f.references, 0);
  }
});

test("a transient final currentness failure clears the old cached selection", async () => {
  const f = fixture(api);
  await f.finish();
  const item = reader(api, f);
  assert.equal(item.view.prepare(f.r, f.gpu), true);
  let checks = 0;
  f.gpu.current = () => ++checks !== 3;
  assert.equal(item.view.prepare(f.r, f.gpu), false);
  f.gpu.current = () => true;
  assert.equal(
    item.view.ready,
    false,
    "a released query/publication cannot become ready again",
  );
  cleanup(f, item);
});

test("asynchronous failed destruction and stale ACK remain charged until successful retry", async () => {
  const f = fixture(api);
  await f.finish();
  const item = reader(api, f);
  assert.equal(item.view.prepare(f.r, f.gpu), true);
  const reserved = api.cloudWorkBudgetStatistics(f.d).reservedBytes;
  item.view.destroy();
  const failed = item.retirements.shift();
  failed.failed();
  failed.success();
  assert.equal(item.view.bytes, 48);
  assert.equal(api.cloudWorkBudgetStatistics(f.d).reservedBytes, reserved);
  assert.ok(item.view.error);
  item.view.retryRetirement();
  assert.equal(item.retirements.length, 1);
  item.ack();
  assert.equal(item.view.bytes, 0);
  assert.equal(api.cloudWorkBudgetStatistics(f.d).reservedBytes, reserved - 48);
  cleanup(f, item);
});

async function assertStaleAckIsolation(module) {
  const f = fixture(module);
  await f.finish();
  const item = reader(module, f);
  assert.equal(item.view.prepare(f.r, f.gpu), true);
  const query = f.d.native.find(
    (value) => value.label === "Cloud geographic view query",
  );
  const original = module.CloudInputMemory.prototype.retire;
  let attempts = 0,
    current,
    acknowledged = false;
  module.CloudInputMemory.prototype.retire = function (resource) {
    if (resource === query) {
      attempts++;
    }
    return original.call(this, resource);
  };
  try {
    item.view.destroy();
    const old = item.retirements.shift();
    old.failed();
    item.view.retryRetirement();
    current = item.retirements.shift();
    assert.equal(attempts, 2);
    old.failed();
    old.success();
    old.failed();
    item.view.retryRetirement();
    assert.equal(
      attempts,
      2,
      "stale acknowledgements cannot reopen the current retirement marker",
    );
    assert.equal(item.retirements.length, 0);
    assert.equal(item.view.bytes, 48);
    current.resource.destroy();
    current.success();
    acknowledged = true;
    assert.equal(item.view.bytes, 0);
    old.failed();
    old.success();
    current.success();
    item.view.retryRetirement();
    assert.equal(attempts, 2);
  } finally {
    module.CloudInputMemory.prototype.retire = original;
    if (current && !acknowledged) {
      current.resource.destroy();
      current.success();
    }
    cleanup(f, item);
  }
}

test("stale retirement acknowledgements cannot reopen a newer attempt", async () => {
  await assertStaleAckIsolation(api);
  const unreachable = await load((text, name) => {
    if (!name.endsWith("View.ts")) {
      return text;
    }
    assert.equal((text.match(/if\s*\(settled\)/g) ?? []).length, 2);
    return text.replaceAll("if (settled)", "if (false && settled)");
  });
  await assert.rejects(
    () => assertStaleAckIsolation(unreachable),
    assert.AssertionError,
  );
});

test("synchronous retirement failure is retryable and never releases charge early", async () => {
  const f = fixture(api);
  await f.finish();
  let fail = true;
  const attempts = [];
  const item = reader(api, f, (resource, success, failed) => {
    if (fail) throw new Error("destroy failed");
    attempts.push({ resource, success, failed });
  });
  assert.equal(item.view.prepare(f.r, f.gpu), true);
  item.view.destroy();
  assert.equal(item.view.bytes, 48);
  assert.match(item.view.error.message, /destroy failed/);
  fail = false;
  item.view.retryRetirement();
  assert.equal(attempts.length, 1);
  attempts[0].resource.destroy();
  attempts[0].success();
  assert.equal(item.view.bytes, 0);
  f.p.destroy();
  f.ack();
});

async function assertRetainedUntilSubmit(module) {
  const f = fixture(module);
  await f.finish();
  const item = reader(module, f),
    o = owner();
  assert.ok(item.view.binding(o, o.encoder, f.r, f.gpu));
  item.view.destroy();
  f.p.destroy();
  assert.equal(item.retirements.length, 0);
  o.settle();
  item.ack();
  f.ack();
}
test("unreachable encoder-query hold and stale-after-admission guards are detected behaviorally", async () => {
  await assertRetainedUntilSubmit(api);
  const noHold = await load((text, name) =>
    name.endsWith("View.ts")
      ? text.replace("epoch.leases++;", "if (false) { epoch.leases++; }")
      : text,
  );
  await assert.rejects(
    () => assertRetainedUntilSubmit(noHold),
    assert.AssertionError,
  );
  const stale = await load((text, name) =>
    name.endsWith("View.ts")
      ? text.replace(
          /!this\.current\(publication, request, gpu\)(?=\s*\)\s*\{\s*if\s*\(this\.selection === selected\))/,
          "(false && !this.current(publication, request, gpu))",
        )
      : text,
  );
  const f = fixture(stale);
  await f.finish();
  const item = reader(stale, f),
    o = owner("accept", () => f.stale());
  try {
    assert.throws(
      () => assert.equal(item.view.binding(o, o.encoder, f.r, f.gpu), null),
      assert.AssertionError,
    );
  } finally {
    o.settle();
    cleanup(f, item);
  }
});
