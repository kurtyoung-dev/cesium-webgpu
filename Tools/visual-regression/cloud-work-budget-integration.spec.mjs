// @purpose Current shared cloud reservations, admission and resource-owner ACK contracts.
// @status ACTIVE
import assert from "node:assert/strict";
import test from "node:test";
import {
  asynchronousRetirements,
  buffer,
  deferred,
  deviceFixture,
  loadCloudWorkSupport,
  settle,
  texture,
} from "./cloud-work-budget-integration-support.mjs";

async function assertSharedReservations(api) {
  const { device } = deviceFixture();
  api.configureCloudWorkBudgets(device, {}, true);
  const cap = api.CLOUD_PRODUCER_MEMORY_BYTES;
  const pending = [];
  const retire = (resource, acknowledged) =>
    pending.push({ resource, acknowledged });
  const first = new api.CloudInputMemory(retire),
    second = new api.CloudInputMemory(retire);
  const a = first.allocate(device, cap - 32, (add) => add(buffer()));
  const b = second.allocate(device, 32, (add) => add(buffer()));
  assert(a && b);
  let creates = 0;
  assert.equal(
    second.allocate(device, 1, () => ++creates),
    null,
    "two owners consume one device reservation cap",
  );
  assert.equal(creates, 0, "admission precedes allocation");
  first.retire(a);
  first.retire(a);
  assert.equal(
    pending.length,
    1,
    "a duplicate retirement does not schedule another destroy",
  );
  assert.equal(
    first.bytes,
    cap - 32,
    "retired allocation stays charged until destroy ACK",
  );
  assert.equal(api.cloudWorkBudgetStatistics(device).reservedBytes, cap);
  pending[0].resource.destroy();
  pending[0].acknowledged();
  pending[0].acknowledged();
  assert.equal(a.destroys, 1);
  assert.equal(
    first.bytes,
    0,
    "double ACK cannot subtract the reservation twice",
  );
  assert.equal(api.cloudWorkBudgetStatistics(device).reservedBytes, 32);
  const other = deviceFixture().device;
  api.configureCloudWorkBudgets(other, {}, true);
  const separate = api.reserveCloudMemory(other, cap);
  assert(separate, "another device has its own bound");
  separate.release();
  second.destroy();
  pending[1].resource.destroy();
  pending[1].acknowledged();
  assert.equal(api.cloudWorkBudgetStatistics(device).reservedBytes, 0);
}

test("input owners share device caps and hold retired charges through delayed and duplicate ACK", async () => {
  await assertSharedReservations(await loadCloudWorkSupport());
});

test("the shared-cap predicate rejects private budgets and early reservation release mutants", async () => {
  for (const mutation of [
    {
      file: "WebGPUCloudWorkBudgets.ts",
      before: "let budget = budgets.get(device);",
      after: "let budget: Budget | undefined = undefined;",
    },
    {
      file: "WebGPUCloudWorkBudgets.ts",
      before: "retiring.add(resource);",
      after: "retiring.add(resource); memory.release();",
    },
  ]) {
    const mutant = await loadCloudWorkSupport([mutation]);
    await assert.rejects(
      () => assertSharedReservations(mutant),
      assert.AssertionError,
    );
  }
});

async function assertGroupOwnership(api) {
  const { device } = deviceFixture();
  const pending = [];
  const memory = new api.CloudInputMemory((resource, done) =>
    pending.push({ resource, done }),
  );
  const a = buffer(),
    b = texture(),
    borrowed = buffer();
  memory.addGroup([a, a, b], api.reserveCloudMemory(device, 128));
  assert.equal(memory.bytes, 128);
  memory.retire(borrowed);
  assert.equal(memory.owns(borrowed), false);
  assert.equal(borrowed.destroys, 0);
  memory.destroy();
  assert.equal(pending.length, 2);
  let visits = [];
  memory.visit((resource, retired) => visits.push({ resource, retired }));
  assert.equal(visits.length, 2);
  assert(visits.every(({ retired }) => retired));
  pending[0].done();
  assert.equal(memory.bytes, 128);
  assert.equal(api.cloudWorkBudgetStatistics(device).reservedBytes, 128);
  pending[1].done();
  pending[1].done();
  assert.equal(memory.bytes, 0);
  assert.equal(api.cloudWorkBudgetStatistics(device).reservedBytes, 0);
  visits = [];
  memory.visit((resource) => visits.push(resource));
  assert.deepEqual(visits, []);
}

test("group reservations release only after every unique owned resource ACK; borrowed resources stay untouched", async () => {
  await assertGroupOwnership(await loadCloudWorkSupport());
});

async function assertEmptyAndPartialAllocations(api) {
  const { device } = deviceFixture();
  const pending = [];
  const memory = new api.CloudInputMemory((resource, done) =>
    pending.push({ resource, done }),
  );
  memory.addGroup([], api.reserveCloudMemory(device, 50));
  assert.equal(memory.bytes, 0);
  assert.equal(api.cloudWorkBudgetStatistics(device).reservedBytes, 0);
  assert.equal(
    memory.allocate(device, 30, () => "no resources"),
    "no resources",
  );
  const failure = new Error("injected allocation failure"),
    made = [];
  assert.throws(
    () =>
      memory.allocate(device, 70, (add) => {
        made.push(add(buffer()), add(texture()));
        throw failure;
      }),
    (error) => error === failure,
  );
  assert.equal(pending.length, 2);
  assert.equal(memory.bytes, 70);
  assert.equal(api.cloudWorkBudgetStatistics(device).reservedBytes, 70);
  pending[0].resource.destroy();
  pending[0].done();
  assert.equal(memory.bytes, 70);
  pending[1].resource.destroy();
  pending[1].done();
  assert.equal(memory.bytes, 0);
  assert(made.every((resource) => resource.destroys === 1));
  assert.throws(
    () =>
      memory.allocate(device, 90, () => {
        throw failure;
      }),
    (error) => error === failure,
  );
  assert.equal(api.cloudWorkBudgetStatistics(device).reservedBytes, 0);
}

test("empty and partial allocations release reservations, with partial failures charged until cleanup ACK", async () => {
  await assertEmptyAndPartialAllocations(await loadCloudWorkSupport());
});

test("allocation assertions reject duplicate groups, unreachable empty release and unreachable partial cleanup", async () => {
  for (const [before, after, verify] of [
    [
      "const unique = [...new Set(resources)];",
      "const unique = resources;",
      assertGroupOwnership,
    ],
    [
      "if (unique.length === 0)",
      "if (false && unique.length === 0)",
      assertEmptyAndPartialAllocations,
    ],
    [
      "for (const resource of resources) {\n          this.retire(resource);",
      "for (const resource of resources) {\n          if (false) this.retire(resource);",
      assertEmptyAndPartialAllocations,
    ],
  ]) {
    const mutant = await loadCloudWorkSupport([
      { file: "WebGPUCloudInputMemory.ts", before, after },
    ]);
    await assert.rejects(() => verify(mutant), assert.AssertionError);
  }
});

test("failed destruction stays owned and charged, and a deliberate retry can acknowledge it", async () => {
  const api = await loadCloudWorkSupport(),
    { device } = deviceFixture();
  const memory = new api.CloudInputMemory();
  const resource = memory.allocate(device, 40, (add) => add(buffer()));
  resource.fail = true;
  assert.throws(() => memory.retire(resource), /injected destroy failure/);
  assert.equal(memory.bytes, 40);
  assert.equal(api.cloudWorkBudgetStatistics(device).reservedBytes, 40);
  resource.fail = false;
  memory.retire(resource);
  memory.retire(resource);
  assert.equal(resource.destroys, 1);
  assert.equal(memory.bytes, 0);
  assert.equal(api.cloudWorkBudgetStatistics(device).reservedBytes, 0);
});

async function assertRetirementDiagnostics(api) {
  const { device } = deviceFixture(),
    retired = texture();
  const ack = api.retainCloudTextureUntilDestroy(device, retired);
  assert.equal(
    api.retainCloudTextureUntilDestroy(device, retired),
    ack,
    "duplicate retain shares one owner-local ACK",
  );
  assert.equal(api.snapshotCloudGpuMemory(device).retiredBytes, 128);
  ack(false);
  assert.equal(api.snapshotCloudGpuMemory(device).retiredBytes, 128);
  assert.equal(api.snapshotCloudGpuMemory(device).unknownRetirements, 1);
  assert.equal(
    api.snapshotCloudGpuMemory(device).knownResourceBytesComplete,
    false,
  );
  retired.destroy();
  ack(true);
  ack(true);
  ack(false);
  assert.equal(api.snapshotCloudGpuMemory(device).retiredBytes, 0);
  assert.equal(api.snapshotCloudGpuMemory(device).unknownRetirements, 0);
}

test("owner-local texture ACK retains diagnostic retirement through failure and releases after successful retry", async () => {
  await assertRetirementDiagnostics(await loadCloudWorkSupport());
});

test("the diagnostic predicate rejects releasing a failed retirement", async () => {
  const mutant = await loadCloudWorkSupport([
    {
      file: "WebGPUCloudMemoryUsage.ts",
      before: "if (destroyed)",
      after: "if (true)",
    },
  ]);
  await assert.rejects(
    () => assertRetirementDiagnostics(mutant),
    assert.AssertionError,
  );
});

test("memory snapshots deduplicate owners and resources, calculate mip/sample payload, and preserve explicit gaps", async () => {
  const api = await loadCloudWorkSupport(),
    { device } = deviceFixture();
  const a = texture({
    width: 8,
    height: 4,
    depthOrArrayLayers: 2,
    mipLevelCount: 3,
    sampleCount: 4,
  });
  const b = texture({
    width: 8,
    height: 4,
    depthOrArrayLayers: 4,
    mipLevelCount: 3,
    dimension: "3d",
  });
  assert.equal(api.cloudGpuResourceBytes(a), (32 + 8 + 2) * 2 * 4 * 4);
  assert.equal(api.cloudGpuResourceBytes(b), (128 + 16 + 2) * 4);
  assert.equal(api.cloudGpuResourceBytes(buffer(17)), 17);
  const owner = {
    visitGpuResources(visit) {
      visit(a);
      visit(b, true);
    },
  };
  api.registerCloudMemoryOwner(device, owner, "first");
  api.registerCloudMemoryOwner(device, owner, "ignored duplicate");
  api.registerCloudMemoryOwner(device, {}, "second", (_owner, visit) => {
    visit(a, true);
    visit(buffer(17));
  });
  const view = api.snapshotCloudGpuMemory(device);
  assert.equal(view.owners, 2);
  assert.equal(view.resources, 3);
  assert.equal(view.activeBytes, api.cloudGpuResourceBytes(a) + 17);
  assert.equal(view.retiredBytes, api.cloudGpuResourceBytes(b));
  assert.equal(view.duplicateReferences, 1);
  assert.equal(view.multiplyReferencedBytes, api.cloudGpuResourceBytes(a));
  assert.equal(view.knownResourceBytesComplete, true);
  assert.equal(api.snapshotCloudGpuMemory(deviceFixture().device), null);
  const unknown = {
    visitGpuResources(visit) {
      visit(texture({ format: "unknown" }));
    },
  };
  api.registerCloudMemoryOwner(device, unknown, "unknown");
  api.registerCloudMemoryOwner(device, {}, "failed", () => {
    throw new Error("visitor failed");
  });
  const incomplete = api.snapshotCloudGpuMemory(device);
  assert.equal(incomplete.unknownResources, 1);
  assert.equal(incomplete.ownerErrors, 1);
  assert.equal(incomplete.knownResourceBytesComplete, false);
  const references = [];
  for (let index = 0; index < 1025; index++) {
    const resource = texture();
    references.push(resource);
    api.retainCloudTextureUntilDestroy(device, resource);
  }
  assert.equal(api.snapshotCloudGpuMemory(device).metadataGaps, 1);
});

test("one device admits at most two compilations and one optional job, preserving foreground and producer pair order", async () => {
  const api = await loadCloudWorkSupport(),
    { device } = deviceFixture();
  api.configureCloudWorkBudgets(device, {}, true);
  const started = [],
    quality = deferred(),
    first = deferred(),
    producer = deferred();
  const q = api.requestCloudCompilation(device, "quality", () => {
    started.push("quality");
    return quality.promise;
  });
  const p = api.requestCloudProducerPair(device, [
    () => {
      started.push("producer-a");
      return producer.promise;
    },
    () => {
      started.push("producer-b");
      return "b";
    },
  ]);
  const f = api.requestCloudCompilation(device, "first", () => {
    started.push("first");
    return first.promise;
  });
  await settle();
  assert.deepEqual(started, ["first", "quality"]);
  assert.equal(api.cloudWorkBudgetStatistics(device).active, 2);
  assert.equal(api.cloudWorkBudgetStatistics(device).optionalActive, 1);
  quality.resolve("q");
  await q;
  await settle();
  assert.deepEqual(started, ["first", "quality", "producer-a"]);
  producer.resolve("a");
  assert.deepEqual(await p, ["a", "b"]);
  first.resolve("f");
  await f;
  assert.equal(api.cloudWorkBudgetStatistics(device).active, 0);
});

async function assertCompilationCaps(api) {
  const { device } = deviceFixture();
  api.configureCloudWorkBudgets(device, {}, true);
  const foreground = [deferred(), deferred(), deferred()];
  let foregroundStarts = 0;
  const first = foreground.map(({ promise }) =>
    api.requestCloudCompilation(device, "first", () => {
      foregroundStarts++;
      return promise;
    }),
  );
  await settle();
  assert.equal(foregroundStarts, 2, "the shared native admission bound is two");
  foreground[0].resolve();
  await first[0];
  await settle();
  assert.equal(foregroundStarts, 3);
  foreground[1].resolve();
  foreground[2].resolve();
  await Promise.all(first);
  const optional = [deferred(), deferred()];
  let optionalStarts = 0;
  const quality = optional.map(({ promise }) =>
    api.requestCloudCompilation(device, "quality", () => {
      optionalStarts++;
      return promise;
    }),
  );
  await settle();
  assert.equal(
    optionalStarts,
    1,
    "optional work leaves a foreground slot free",
  );
  optional[0].resolve();
  await quality[0];
  await settle();
  assert.equal(optionalStarts, 2);
  optional[1].resolve();
  await quality[1];
}

test("native admission caps are live and reject widened foreground or optional limits", async () => {
  await assertCompilationCaps(await loadCloudWorkSupport());
  for (const [before, after] of [
    ["while (budget.active < 2)", "while (budget.active < 3)"],
    ["if (budget.optionalActive >= 1)", "if (budget.optionalActive >= 2)"],
  ]) {
    const mutant = await loadCloudWorkSupport([
      { file: "WebGPUCloudWorkBudgets.ts", before, after },
    ]);
    await assert.rejects(
      () => assertCompilationCaps(mutant),
      assert.AssertionError,
    );
  }
});

test("OFF work remains immediate and visible to later ON admission and memory accounting", async () => {
  const api = await loadCloudWorkSupport(),
    { device } = deviceFixture();
  const done = [deferred(), deferred(), deferred()];
  let starts = 0;
  const promises = done.map(({ promise }) =>
    api.requestCloudCompilation(device, "first", () => {
      starts++;
      return promise;
    }),
  );
  assert.equal(starts, 3);
  const reservation = api.reserveCloudMemory(
    device,
    api.CLOUD_PRODUCER_MEMORY_BYTES + 1,
  );
  assert(reservation);
  api.configureCloudWorkBudgets(device, {}, true);
  assert.equal(api.reserveCloudMemory(device, 1), null);
  const next = api.requestCloudCompilation(device, "first", () => ++starts);
  await settle();
  assert.equal(starts, 3);
  done[0].resolve();
  await promises[0];
  await settle();
  assert.equal(starts, 3);
  done[1].resolve();
  await promises[1];
  await settle();
  assert.equal(starts, 4);
  done[2].resolve();
  await promises[2];
  await next;
  reservation.release();
  reservation.release();
  assert.equal(api.cloudWorkBudgetStatistics(device).reservedBytes, 0);
});

test("logical frame scopes share weighted refresh admission and preserve queued owner order", async () => {
  const api = await loadCloudWorkSupport(),
    { device } = deviceFixture();
  api.configureCloudWorkBudgets(device, {}, true);
  const scene = {},
    a = {},
    b = {},
    c = {};
  api.beginCloudWorkFrame(device, scene, 1);
  assert.equal(api.requestCloudRefresh(device, a, 2), true);
  assert.equal(api.requestCloudRefresh(device, b), false);
  assert.equal(api.requestCloudRefresh(device, c), false);
  api.beginCloudWorkFrame(device, scene, 2);
  assert.equal(api.requestCloudRefresh(device, c), false);
  assert.equal(api.requestCloudRefresh(device, b), true);
  assert.equal(api.requestCloudRefresh(device, c), true);
  api.beginCloudWorkFrame(device, {}, 2);
  assert.equal(api.requestCloudRefresh(device, a, 2), true);
  api.beginCloudWorkFrame(device, scene, 2);
  assert.equal(
    api.requestCloudRefresh(device, a),
    false,
    "returning to a scope retains its frame charge",
  );
});

test("device loss cancels queued admission, declines new memory and isolates another device", async () => {
  const api = await loadCloudWorkSupport(),
    { device, lost } = deviceFixture();
  api.configureCloudWorkBudgets(device, {}, true);
  const active = deferred();
  const first = api.requestCloudCompilation(
    device,
    "quality",
    () => active.promise,
  );
  const queued = api.requestCloudCompilation(device, "producer", () =>
    assert.fail("lost queued work must not start"),
  );
  const rejected = assert.rejects(queued, /device loss/);
  api.retainCloudTextureUntilDestroy(device, texture());
  await settle();
  lost.resolve({});
  await rejected;
  await settle();
  assert.equal(api.reserveCloudMemory(device, 1), null);
  await assert.rejects(
    api.requestCloudCompilation(device, "first", () => 1),
    /lost GPUDevice/,
  );
  assert.equal(api.snapshotCloudGpuMemory(device).deviceLost, true);
  assert.equal(api.snapshotCloudGpuMemory(device).retiredBytes, 0);
  assert(api.reserveCloudMemory(deviceFixture().device, 1));
  active.resolve("complete");
  assert.equal(await first, "complete");
});

async function assertAllocationFailureRetry(api) {
  const { device } = deviceFixture();
  const resource = buffer();
  const native = asynchronousRetirements(api);
  const allocation = api.trackCloudAllocation(
    api.reserveCloudMemory(device, 40),
    [resource],
  );
  resource.fail = true;
  allocation.retire(resource, native.retire);
  assert.equal(resource.destroys, 0, "retirement itself does not destroy");
  assert.equal(
    await native.attempts[0].complete(),
    false,
    "actual asynchronous destroy failed",
  );
  assert.equal(api.cloudWorkBudgetStatistics(device).reservedBytes, 40);
  resource.fail = false;
  allocation.retire(resource, native.retire);
  assert.equal(
    native.attempts.length,
    2,
    "failed allocation retirement permits explicit retry",
  );
  native.attempts[0].failed?.();
  native.attempts[0].destroyed();
  assert.equal(
    api.cloudWorkBudgetStatistics(device).reservedBytes,
    40,
    "stale success cannot release a new attempt",
  );
  allocation.retire(resource, native.retire);
  assert.equal(
    native.attempts.length,
    2,
    "stale failure cannot reopen a pending new attempt",
  );
  assert.equal(await native.attempts[1].complete(), true);
  assert.equal(resource.destroys, 1);
  native.attempts[1].destroyed();
  native.attempts[1].failed?.();
  native.attempts[0].destroyed();
  assert.equal(api.cloudWorkBudgetStatistics(device).reservedBytes, 0);
  allocation.retire(resource, native.retire);
  assert.equal(native.attempts.length, 2);
}

async function assertInputFailureRetry(api) {
  const { device } = deviceFixture();
  const native = asynchronousRetirements(api);
  const memory = new api.CloudInputMemory(native.retire);
  const a = buffer(),
    b = texture();
  a.fail = true;
  memory.addGroup([a, b], api.reserveCloudMemory(device, 96));
  memory.destroy();
  assert.equal(native.attempts.length, 2);
  assert.equal(await native.attempts[0].complete(), false);
  assert.equal(memory.owns(a), true, "a failed destroy keeps ownership");
  assert.equal(memory.bytes, 96);
  assert.equal(api.cloudWorkBudgetStatistics(device).reservedBytes, 96);
  let retired;
  memory.visit((resource, value) => {
    if (resource === a) retired = value;
  });
  assert.equal(
    retired,
    false,
    "failed owner retirement clears only its retiring marker",
  );
  assert.equal(await native.attempts[1].complete(), true);
  assert.equal(memory.owns(b), false);
  assert.equal(
    memory.bytes,
    96,
    "a group stays charged while one actual destroy failed",
  );
  a.fail = false;
  memory.destroy();
  assert.equal(
    native.attempts.length,
    3,
    "destroy explicitly retries the failed owned resource",
  );
  native.attempts[0].failed?.();
  native.attempts[0].destroyed();
  assert.equal(memory.owns(a), true, "old success cannot disown a new attempt");
  memory.visit((resource, value) => {
    if (resource === a) retired = value;
  });
  assert.equal(
    retired,
    true,
    "stale failure cannot clear the new owner's retiring marker",
  );
  assert.equal(memory.bytes, 96);
  assert.equal(api.cloudWorkBudgetStatistics(device).reservedBytes, 96);
  memory.retire(a);
  assert.equal(
    native.attempts.length,
    3,
    "old failure cannot reset the current owner's attempt",
  );
  assert.equal(await native.attempts[2].complete(), true);
  native.attempts[2].destroyed();
  native.attempts[2].failed?.();
  native.attempts[1].destroyed();
  assert.equal(a.destroys, 1);
  assert.equal(b.destroys, 1);
  assert.equal(memory.bytes, 0);
  assert.equal(api.cloudWorkBudgetStatistics(device).reservedBytes, 0);
  assert.equal(memory.owns(a), false);
  memory.destroy();
  assert.equal(native.attempts.length, 3);
}

test("asynchronous allocation failure retains its charge and explicit retry ignores stale ACKs", async () => {
  await assertAllocationFailureRetry(await loadCloudWorkSupport());
});

test("asynchronous input-owner failure stays owned, retries explicitly and releases the group only on success", async () => {
  await assertInputFailureRetry(await loadCloudWorkSupport());
});

const failureAckMutants = [
  {
    name: "unreachable allocation failure propagation",
    file: "WebGPUCloudWorkBudgets.ts",
    before: "callback(resource, destroyed, failed);",
    after: "callback(resource, destroyed, () => {});",
    verify: assertAllocationFailureRetry,
  },
  {
    name: "unreachable input-owner failure propagation",
    file: "WebGPUCloudInputMemory.ts",
    before: "allocationFailed?.();",
    after: "if (false) allocationFailed?.();",
    verify: assertInputFailureRetry,
  },
  {
    name: "stale allocation failure reopens the current attempt",
    file: "WebGPUCloudWorkBudgets.ts",
    before: "const failed = (): void => {\n        if (settled) {",
    after: "const failed = (): void => {\n        if (false && settled) {",
    verify: assertAllocationFailureRetry,
  },
  {
    name: "stale allocation success releases the current reservation",
    file: "WebGPUCloudWorkBudgets.ts",
    before: "const destroyed = (): void => {\n        if (settled) {",
    after: "const destroyed = (): void => {\n        if (false && settled) {",
    verify: assertAllocationFailureRetry,
  },
  {
    name: "stale input-owner failure clears the new retiring marker",
    file: "WebGPUCloudInputMemory.ts",
    before: "const failed = (): boolean => {\n      if (settled) {",
    after: "const failed = (): boolean => {\n      if (false && settled) {",
    verify: assertInputFailureRetry,
  },
  {
    name: "stale input-owner success disowns the current resource",
    file: "WebGPUCloudInputMemory.ts",
    before: "          () => {\n            if (settled) {",
    after: "          () => {\n            if (false && settled) {",
    verify: assertInputFailureRetry,
  },
];

for (const { name, verify, ...mutation } of failureAckMutants) {
  test("the asynchronous failure-ACK oracle rejects " + name, async () => {
    const mutant = await loadCloudWorkSupport([mutation]);
    await assert.rejects(() => verify(mutant), assert.AssertionError);
  });
}

// A required allocation (always-bound input) is tracked for destruction but is
// never refused or charged by the producer cap, even when the cap is full.
function assertRequiredReservation(api) {
  const { device } = deviceFixture();
  api.configureCloudWorkBudgets(device, {}, true);
  const cap = api.CLOUD_PRODUCER_MEMORY_BYTES;
  const filler = api.reserveCloudMemory(device, cap);
  assert(filler, "the producer cap can be filled");
  assert.equal(
    api.reserveCloudMemory(device, 1),
    null,
    "an optional reservation is refused at the cap",
  );
  const pending = [];
  const memory = new api.CloudInputMemory((resource, destroyed) =>
    pending.push({ resource, destroyed }),
  );
  const required = buffer(160);
  const reservation = api.requiredCloudReservation(160);
  assert(reservation, "a required allocation is never refused at the cap");
  memory.add(required, reservation);
  assert.equal(memory.bytes, 160, "the required buffer is tracked");
  assert.equal(
    api.cloudWorkBudgetStatistics(device).reservedBytes,
    cap,
    "a required buffer adds nothing to the producer reservation",
  );
  memory.retire(required);
  assert.equal(pending.length, 1, "destruction is scheduled through the owner");
  pending[0].resource.destroy();
  pending[0].destroyed();
  assert.equal(required.destroys, 1);
  assert.equal(memory.bytes, 0, "the tracked bytes leave with the destroy ACK");
  assert.equal(
    api.cloudWorkBudgetStatistics(device).reservedBytes,
    cap,
    "destroying a required buffer leaves the producer reservation alone",
  );
  filler.release();
  assert.equal(api.cloudWorkBudgetStatistics(device).reservedBytes, 0);
}

test("a required reservation is tracked and retired but never refused or charged by the producer cap", async () => {
  assertRequiredReservation(await loadCloudWorkSupport());
});

test("the required-reservation oracle rejects a refused required allocation", async () => {
  const mutant = await loadCloudWorkSupport([
    {
      file: "WebGPUCloudWorkBudgets.ts",
      before: "return { bytes, release: () => {} };",
      after: "return null as unknown as CloudAllocationReservation;",
    },
  ]);
  assert.throws(
    () => assertRequiredReservation(mutant),
    (error) =>
      error instanceof assert.AssertionError &&
      /never refused at the cap/.test(error.message),
  );
});
