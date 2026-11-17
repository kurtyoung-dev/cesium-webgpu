// @purpose Pins what the cloud GPU memory accounting counts and retains, through the real WebGPUCloudMemoryUsage and WebGPUCloudInputMemory modules run from Node, with in-file inertness mutants for every predicate the work-budget spec leaves unobserved.
// @status ACTIVE
//
// WHAT IT PINS. `cloud-work-budget-integration.spec.mjs` covers the reservation
// ledger and the ACK ordering. These predicates decide which resources the
// diagnostic snapshot counts and which owners it retains, and a wrong answer
// there silently misreports memory rather than failing a frame:
//   - `cloudGpuResourceBytes` refuses a buffer or texture whose size, extent,
//     layer, mip or sample count is not a positive safe integer, and a texture
//     with more than 32 mip levels;
//   - the snapshot skips an empty resource, drops an owner whose object was
//     collected, counts a collected deferred texture as an unknown retirement
//     (and a live, unfailed one as known), and splits bytes by texture/buffer
//     and by active/retired;
//   - the owner registry holds at most 1024 owners, reclaims collected ones
//     before refusing, and records each refusal as a metadata gap;
//   - a lost device registers and retains nothing new;
//   - `CloudInputMemory.destroy` attempts every resource, then reports the first
//     failure instead of swallowing it.
// Each group runs once against the real modules (all assertions must hold) and
// once per mutant in the table at the foot of the file, where the predicate is
// made unreachable (`false &&`), always true (`true ||`) or off by one, and the
// group must fail with an AssertionError. Every mutant's subject must occur
// exactly once in its file, so a mutant cannot match nothing and pass.
//
// EQUIVALENT CHANGES, NOT TABLED. `if (resources.length)` in
// `CloudInputMemory.allocate` (both arms) and `if (!resource)` in `retire` only
// route an empty case that `addGroup` and the entry lookup already handle the
// same way; `if (value.retired.has(id))` in the texture acknowledgement writes a
// flag on an entry the snapshot can no longer reach; `if (texture)` before the
// deferred-texture `add` is covered by `add`'s own null guard; `++value.next`
// only needs to be unique. Flipping any of them cannot change an observable.
//
// COLLECTION. The registry reads `WeakRef.deref()` to learn that an owner or a
// deferred texture was collected. Node cannot collect on demand, so the groups
// that need a collected target install a `WeakRef` whose targets this file marks
// as collected, and restore the platform class in `finally`.
import assert from "node:assert/strict";
import test from "node:test";
import {
  buffer,
  deviceFixture,
  loadCloudWorkSupport,
  settle,
  texture,
} from "./cloud-work-budget-integration-support.mjs";

Error.stackTraceLimit = 0;
const OWNER_CAP = 1024;

// Runs `run` with a WeakRef whose targets listed in `collected` read as
// collected; the platform class is restored whatever happens.
function withCollectableWeakRefs(run) {
  const Platform = globalThis.WeakRef,
    collected = new Set();
  globalThis.WeakRef = class {
    constructor(target) {
      this.target = target;
    }
    deref() {
      return collected.has(this.target) ? undefined : this.target;
    }
  };
  try {
    return run(collected);
  } finally {
    globalThis.WeakRef = Platform;
  }
}

function assertResourceBytes(api) {
  const bytes = api.cloudGpuResourceBytes;
  assert.equal(bytes(buffer(0)), 0, "an empty buffer is a valid zero");
  assert.equal(bytes(buffer(17)), 17);
  for (const size of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(
      bytes(buffer(size)),
      undefined,
      `buffer size ${size} is unknown`,
    );
  }
  assert.equal(bytes(texture()), 128, "an 8x4 rgba8 texture");
  for (const field of [
    "width",
    "height",
    "depthOrArrayLayers",
    "mipLevelCount",
    "sampleCount",
  ]) {
    assert.equal(
      bytes(texture({ [field]: 0 })),
      undefined,
      `${field} 0 is unknown, not a zero-byte texture`,
    );
    assert.equal(bytes(texture({ [field]: 1.5 })), undefined, `${field} 1.5`);
    assert.equal(bytes(texture({ [field]: -1 })), undefined, `${field} -1`);
  }
  assert.equal(
    bytes(texture({ width: 1, height: 1, mipLevelCount: 32 })),
    32 * 4,
    "32 mip levels is the largest accepted chain",
  );
  assert.equal(
    bytes(texture({ width: 1, height: 1, mipLevelCount: 33 })),
    undefined,
    "33 mip levels is refused",
  );
  assert.equal(bytes(texture({ format: "unknown" })), undefined);
}

function assertSnapshotCounts(api) {
  const { device } = deviceFixture();
  const active = texture(),
    scratch = buffer(17),
    retiredTexture = texture({ width: 4, height: 4 });
  api.registerCloudMemoryOwner(device, {}, "owner", (_owner, visit) => {
    visit(active);
    visit(scratch);
    visit(retiredTexture, true);
    visit(null);
    visit(undefined);
  });
  const view = api.snapshotCloudGpuMemory(device);
  assert.equal(view.owners, 1);
  assert.equal(view.ownerErrors, 0, "empty visits are skipped, not failures");
  assert.equal(view.references, 3, "an empty visit is not a reference");
  assert.equal(view.resources, 3);
  assert.equal(view.activeBytes, 128 + 17);
  assert.equal(view.retiredBytes, 64);
  assert.equal(view.bytes, 128 + 17 + 64);
  assert.equal(view.textureBytes, 128 + 64, "texture bytes include retired");
  assert.equal(view.bufferBytes, 17);
  assert.equal(view.retiredResources, 1, "only the retired visit is counted");
  assert.equal(view.unknownResources, 0);
  assert.equal(view.knownResourceBytesComplete, true);
}

function assertDeferredTextureCounts(api) {
  const { device } = deviceFixture();
  api.retainCloudTextureUntilDestroy(device, texture());
  const view = api.snapshotCloudGpuMemory(device);
  assert.equal(view.unknownRetirements, 0, "a live, unfailed texture is known");
  assert.equal(view.knownResourceBytesComplete, true);
  assert.equal(view.retiredResources, 1);
  assert.equal(view.retiredBytes, 128);
  assert.equal(view.textureBytes, 128);
  assert.equal(view.bufferBytes, 0);
}

function assertCollectedReferences(api) {
  withCollectableWeakRefs((collected) => {
    const { device } = deviceFixture();
    const live = {},
      gone = {};
    api.registerCloudMemoryOwner(device, live, "live", (_o, visit) =>
      visit(buffer(8)),
    );
    api.registerCloudMemoryOwner(device, gone, "gone", (_o, visit) =>
      visit(buffer(8)),
    );
    collected.add(gone);
    let view = api.snapshotCloudGpuMemory(device);
    assert.equal(view.owners, 1, "a collected owner is not counted");
    assert.equal(view.ownerErrors, 0, "a collected owner is not visited");
    assert.equal(view.resources, 1);
    const lost = texture();
    api.retainCloudTextureUntilDestroy(device, lost);
    collected.add(lost);
    view = api.snapshotCloudGpuMemory(device);
    assert.equal(view.unknownRetirements, 1, "a collected texture is unknown");
    assert.equal(view.retiredResources, 0);
    assert.equal(view.retiredBytes, 0);
    assert.equal(view.knownResourceBytesComplete, false);
  });
}

function assertOwnerCap(api) {
  withCollectableWeakRefs((collected) => {
    const { device } = deviceFixture(),
      owners = [];
    for (let index = 0; index < OWNER_CAP; index++) {
      owners.push({});
      api.registerCloudMemoryOwner(
        device,
        owners[index],
        `o${index}`,
        () => {},
      );
    }
    let view = api.snapshotCloudGpuMemory(device);
    assert.equal(view.owners, OWNER_CAP, "the cap itself is admitted");
    assert.equal(view.metadataGaps, 0);
    api.registerCloudMemoryOwner(device, {}, "overflow", (_o, visit) =>
      visit(buffer(5)),
    );
    view = api.snapshotCloudGpuMemory(device);
    assert.equal(
      view.owners,
      OWNER_CAP,
      "a full registry of live owners refuses",
    );
    assert.equal(view.resources, 0, "the refused owner is not retained");
    assert.equal(view.metadataGaps, 1, "a refusal is recorded as a gap");
    for (const owner of owners.slice(0, 3)) collected.add(owner);
    api.registerCloudMemoryOwner(device, {}, "replacement", (_o, visit) =>
      visit(buffer(16)),
    );
    view = api.snapshotCloudGpuMemory(device);
    assert.equal(view.metadataGaps, 1, "reclaimed slots admit without a gap");
    assert.equal(
      view.owners,
      OWNER_CAP - 3 + 1,
      "live owners survive the sweep",
    );
    assert.equal(view.resources, 1, "the admitted owner is retained");
    assert.equal(view.activeBytes, 16);
  });
}

async function assertLostDeviceRegistersNothing(api) {
  const { device, lost } = deviceFixture();
  api.registerCloudMemoryOwner(device, {}, "before", (_o, visit) =>
    visit(buffer(8)),
  );
  api.retainCloudTextureUntilDestroy(device, texture());
  lost.resolve();
  await settle();
  const late = api.retainCloudTextureUntilDestroy(device, texture());
  api.registerCloudMemoryOwner(device, {}, "after", (_o, visit) =>
    visit(buffer(8)),
  );
  const view = api.snapshotCloudGpuMemory(device);
  assert.equal(view.deviceLost, true);
  assert.equal(view.owners, 0, "no owner survives or joins after loss");
  assert.equal(view.resources, 0);
  assert.equal(view.retiredResources, 0, "no texture is retained after loss");
  assert.equal(view.retiredBytes, 0);
  // Acknowledging after the snapshot: a retained texture would be released by it.
  assert.doesNotThrow(() => {
    late(false);
    late(true);
  });
}

function assertDestroyReportsFirstFailure(api) {
  const { device } = deviceFixture();
  const memory = new api.CloudInputMemory(),
    failing = buffer(),
    other = buffer();
  memory.addGroup([failing, other], api.reserveCloudMemory(device, 64));
  assert.doesNotThrow(() => new api.CloudInputMemory().destroy());
  failing.fail = true;
  assert.throws(() => memory.destroy(), /injected destroy failure/);
  assert.equal(other.destroys, 1, "one failure does not stop the others");
  assert.equal(memory.bytes, 64, "the group stays charged until all destroy");
  failing.fail = false;
  memory.destroy();
  assert.equal(failing.destroys, 1);
  assert.equal(memory.bytes, 0);
  assert.equal(api.cloudWorkBudgetStatistics(device)?.reservedBytes ?? 0, 0);
}

const GROUPS = {
  bytes: assertResourceBytes,
  counts: assertSnapshotCounts,
  deferred: assertDeferredTextureCounts,
  collected: assertCollectedReferences,
  cap: assertOwnerCap,
  lost: assertLostDeviceRegistersNothing,
  destroy: assertDestroyReportsFirstFailure,
};

for (const [name, group] of Object.entries(GROUPS)) {
  test(`the real modules meet the "${name}" memory contract`, async () => {
    await group(await loadCloudWorkSupport());
  });
}

const USAGE = "WebGPUCloudMemoryUsage.ts",
  INPUT = "WebGPUCloudInputMemory.ts";
// [id, file, subject (occurs once), replacement, groups that must go red,
//  error class of the red (default AssertionError)]
const MUTANTS = [
  [
    "buffer size guard removed",
    USAGE,
    "return Number.isSafeInteger(size) && size >= 0 ? size : undefined;",
    "return size;",
    ["bytes"],
  ],
  ["empty buffer refused", USAGE, "size >= 0 ?", "size > 0 ?", ["bytes"]],
  [
    "extent guard removed",
    USAGE,
    "(v) => Number.isSafeInteger(v) && v > 0,",
    "(v) => true,",
    ["bytes"],
  ],
  [
    "zero extent admitted",
    USAGE,
    "Number.isSafeInteger(v) && v > 0",
    "Number.isSafeInteger(v) && v >= 0",
    ["bytes"],
  ],
  [
    "fractional extent admitted",
    USAGE,
    "Number.isSafeInteger(v) && v > 0",
    "Number.isSafeInteger(v) || v > 0",
    ["bytes"],
  ],
  ["mip limit off by one", USAGE, "levels > 32", "levels > 33", ["bytes"]],
  [
    "mip limit unreachable",
    USAGE,
    "levels > 32",
    "false && levels > 32",
    ["bytes"],
  ],
  [
    "empty visit counted",
    USAGE,
    "    if (!resource) {\n      return;\n    }\n    references++;",
    "    if (false && !resource) {\n      return;\n    }\n    references++;",
    ["counts"],
    TypeError, // an empty resource reaches the byte calculation and crashes it
  ],
  [
    "retired resources counted wrongly",
    USAGE,
    "if (entry.retired) {\n      retiredResources++;",
    "if (true || entry.retired) {\n      retiredResources++;",
    ["counts"],
  ],
  [
    "retired resources never counted",
    USAGE,
    "if (entry.retired) {\n      retiredResources++;",
    "if (false && entry.retired) {\n      retiredResources++;",
    ["counts", "deferred"],
  ],
  [
    "retired resources subtracted",
    USAGE,
    "retiredResources++;",
    "retiredResources--;",
    ["counts", "deferred"],
  ],
  [
    "texture bytes subtracted",
    USAGE,
    "textureBytes += bytes;",
    "textureBytes -= bytes;",
    ["counts", "deferred"],
  ],
  [
    "buffer bytes subtracted",
    USAGE,
    "bufferBytes += bytes;",
    "bufferBytes -= bytes;",
    ["counts"],
  ],
  [
    "texture split unreachable",
    USAGE,
    'if (typeof (resource as GPUTexture).format === "string") {\n      textureBytes',
    'if (false && typeof (resource as GPUTexture).format === "string") {\n      textureBytes',
    ["counts", "deferred"],
  ],
  [
    "texture split inverted",
    USAGE,
    'if (typeof (resource as GPUTexture).format === "string") {\n      textureBytes',
    'if (typeof (resource as GPUTexture).format !== "string") {\n      textureBytes',
    ["counts", "deferred"],
  ],
  [
    "every deferred texture unknown",
    USAGE,
    "if (!texture || entry.failed) {",
    "if (true) {",
    ["deferred"],
  ],
  [
    "collected owner visited",
    USAGE,
    "    if (!owner) {\n      value.owners.delete(entry);",
    "    if (false && !owner) {\n      value.owners.delete(entry);",
    ["collected"],
  ],
  [
    "refusal unreachable",
    USAGE,
    "  if (value.owners.size >= 1024) {\n    value.gaps++;",
    "  if (false && value.owners.size >= 1024) {\n    value.gaps++;",
    ["cap"],
  ],
  [
    "refusal off by one",
    USAGE,
    "  if (value.owners.size >= 1024) {\n    value.gaps++;",
    "  if (value.owners.size > 1024) {\n    value.gaps++;",
    ["cap"],
  ],
  [
    "owner gap subtracted",
    USAGE,
    "value.gaps++;" + String.fromCharCode(10) + "    return;",
    "value.gaps--;" + String.fromCharCode(10) + "    return;",
    ["cap"],
  ],
  [
    "reclaim gate unreachable",
    USAGE,
    "  if (value.owners.size >= 1024) {\n    for (const entry",
    "  if (false && value.owners.size >= 1024) {\n    for (const entry",
    ["cap"],
  ],
  [
    "reclaim gate off by one",
    USAGE,
    "  if (value.owners.size >= 1024) {\n    for (const entry",
    "  if (value.owners.size > 1024) {\n    for (const entry",
    ["cap"],
  ],
  [
    "reclaim never frees",
    USAGE,
    "      if (!entry.reference.deref()) {\n        value.owners.delete(entry);",
    "      if (false && !entry.reference.deref()) {\n        value.owners.delete(entry);",
    ["cap"],
  ],
  [
    "reclaim frees live owners",
    USAGE,
    "      if (!entry.reference.deref()) {\n        value.owners.delete(entry);",
    "      if (true || !entry.reference.deref()) {\n        value.owners.delete(entry);",
    ["cap"],
  ],
  [
    "lost device still retains",
    USAGE,
    "  if (value.lost) {\n    return ignoreRetirementAcknowledgement;",
    "  if (false && value.lost) {\n    return ignoreRetirementAcknowledgement;",
    ["lost"],
  ],
  [
    "destroy swallows the failure",
    INPUT,
    "    if (errors.length) {\n      throw errors[0];",
    "    if (false && errors.length) {\n      throw errors[0];",
    ["destroy"],
  ],
];

test("each memory-accounting predicate mutant matches its subject once and turns its contract red", async () => {
  const survivors = [];
  for (const [
    id,
    file,
    before,
    after,
    groups,
    failure = assert.AssertionError,
  ] of MUTANTS) {
    assert.notEqual(before, after, `${id}: the mutant changes text`);
    // The loader asserts that the subject occurs exactly once in its file.
    const mutant = await loadCloudWorkSupport([{ file, before, after }]);
    for (const name of groups) {
      try {
        await GROUPS[name](mutant);
        survivors.push(`${id} / ${name}`);
      } catch (error) {
        if (!(error instanceof failure)) throw error;
      }
    }
  }
  assert.deepEqual(survivors, [], "every mutant must turn its contracts red");
});
