// @purpose Exercises installed cloud command modules, observability and actual context segment methods.
// @status ACTIVE
import assert from "node:assert/strict";
import test from "node:test";
import {
  load,
  context,
  nativeFixture,
  texture,
  frameAttemptHarness,
} from "./cloud-command-support-test-support.mjs";
async function directSubmission(api) {
  const n = nativeFixture(),
    c = context(api, n.encoder);
  api.copyCloudBuffer(n.encoder, {}, 0, {}, 0, 12, c, true);
  const pending = api.getCloudCommandStatistics(c);
  assert.equal(pending.pendingCommands, 1);
  api.submitCloudCommands(n.device, n.encoder, c);
  const stats = api.getCloudCommandStatistics(c);
  assert.equal(stats.encodedCommands, 1);
  assert.equal(stats.submittedCommands, 1);
  assert.equal(stats.submittedBytes, 12);
  assert.equal(stats.pendingCommands, 0);
  assert.equal(stats.balanced, true);
}
test("direct native submission settles its command once", async () =>
  directSubmission(await load()));
test("logical texture payloads accept arrays, dictionaries and typed extents without consuming generators", async () => {
  const api = await load(),
    t = texture();
  for (const size of [
    [32, 16, 2],
    { width: 32, height: 16, depthOrArrayLayers: 2 },
    new Uint32Array([32, 16, 2]),
  ])
    assert.equal(api.cloudTextureCopyBytes(t, size), 4096);
  assert.equal(api.cloudTextureCopyBytes(t, [0, 2]), 0);
  for (const size of [[], {}, [-1], [1.5], [1, 2, 3, 4]])
    assert.equal(api.cloudTextureCopyBytes(t, size), undefined);
  assert.equal(
    api.cloudTextureCopyBytes(texture("compressed-unknown"), [2, 2]),
    undefined,
  );
  let reads = 0;
  function* extent() {
    reads++;
    yield 2;
    yield 3;
  }
  const oneShot = extent();
  assert.equal(api.cloudTextureCopyBytes(t, oneShot), undefined);
  assert.equal(reads, 0);
});
test("actual exact-encoder hook settles all original frame/generation contributions once", async () => {
  const api = await load(),
    n = nativeFixture(),
    c = context(api, n.encoder);
  api.copyCloudBuffer(n.encoder, {}, 0, {}, 0, 4, c);
  c.resourceGeneration = 2;
  api.beginCloudCommandFrame(c, 2);
  api.clearCloudBuffer(n.encoder, { size: 20 }, 4, undefined, c);
  assert.equal(c._afterCommandEncoderSubmitCallbacks.get(n.encoder).length, 1);
  c._drainCommandEncoderSubmitCallbacks(n.encoder, true);
  c._drainCommandEncoderSubmitCallbacks(n.encoder, false);
  api.settleCloudCommands(c, n.encoder, false);
  const s = api.getCloudCommandStatistics(c);
  assert.equal(s.submittedCommands, 2);
  assert.equal(s.submittedBytes, 20);
  assert.equal(s.discardedCommands, 0);
  assert.equal(s.pendingCommands, 0);
  assert.deepEqual(
    s.frames.map((f) => [f.frameNumber, f.generation, f.submittedCommands]),
    [
      [1, 1, 1],
      [2, 2, 1],
    ],
  );
});
test("refused encoder admission remains explicitly untracked and unknown bytes stay unknown", async () => {
  const api = await load(),
    n = nativeFixture(),
    c = context(api, {});
  api.copyCloudTexture(n.encoder, texture("unknown"), texture(), [2, 2], c);
  api.settleCloudCommands(c, n.encoder, true);
  const s = api.getCloudCommandStatistics(c);
  assert.equal(s.untrackedCommands, 1);
  assert.equal(s.submittedCommands, 0);
  assert.equal(s.unknownByteCommands, 1);
  assert.equal(s.encodedBytes, 0);
  assert.equal(s.knownCommandBytesComplete, false);
  assert.equal(s.balanced, true);
  for (const invalid of [null, undefined, 4])
    assert.doesNotThrow(() => api.beginCloudCommandFrame(invalid, 1));
});
test("one failed native copy does not discard earlier valid work before actual submission", async () => {
  const api = await load(),
    n = nativeFixture(),
    c = context(api, n.encoder);
  api.copyCloudBuffer(n.encoder, {}, 0, {}, 0, 8, c, true);
  n.options.bufferFailure = true;
  assert.throws(
    () => api.copyCloudBuffer(n.encoder, {}, 0, {}, 0, 4, c, true),
    /buffer failed/,
  );
  let s = api.getCloudCommandStatistics(c);
  assert.equal(s.failedCommands, 1);
  assert.equal(s.pendingCommands, 1);
  assert.equal(s.discardedCommands, 0);
  n.options.bufferFailure = false;
  api.submitCloudCommands(n.device, n.encoder, c);
  s = api.getCloudCommandStatistics(c);
  assert.equal(s.submittedCommands, 1);
  assert.equal(s.submittedBytes, 8);
  assert.equal(s.balanced, true);
});
test("explicit abandonment and finish/submit failures discard prior work exactly once", async () => {
  const api = await load();
  for (const failure of ["finishFailure", "submitFailure"]) {
    const n = nativeFixture({ [failure]: true }),
      c = context(api, n.encoder);
    api.copyCloudBuffer(n.encoder, {}, 0, {}, 0, 8, c, true);
    assert.throws(
      () => api.submitCloudCommands(n.device, n.encoder, c),
      /failed/,
    );
    api.settleCloudCommands(c, n.encoder, true);
    const s = api.getCloudCommandStatistics(c);
    assert.equal(s.discardedCommands, 1);
    assert.equal(s.failedCommands, 1);
    assert.equal(s.submittedCommands, 0);
    assert.equal(s.pendingCommands, 0);
  }
  const n = nativeFixture(),
    c = context(api, n.encoder);
  api.copyCloudBuffer(n.encoder, {}, 0, {}, 0, 8, c, true);
  api.settleCloudCommands(c, n.encoder, false);
  api.settleCloudCommands(c, n.encoder, true);
  assert.equal(api.getCloudCommandStatistics(c).discardedCommands, 1);
});
test("timestamp brackets count successful and partial marker work without losing encoded transfers", async () => {
  const api = await load(),
    good = nativeFixture(),
    c = context(api, good.encoder, { profiling: true });
  api.copyCloudTexture(good.encoder, texture(), texture(), [2, 2], c, true);
  let s = api.getCloudCommandStatistics(c);
  assert.equal(s.profiledCommands, 1);
  assert.equal(s.profilingMarkerPasses, 2);
  assert.equal(c._cloudCache.observability.passCount, 2);
  assert.deepEqual(
    good.trace.map((t) => t[0]),
    ["begin", "end", "texture", "begin", "end"],
  );
  const end = nativeFixture({ endFailure: 2 }),
    ec = context(api, end.encoder, { profiling: true });
  assert.throws(
    () => api.copyCloudBuffer(end.encoder, {}, 0, {}, 0, 8, ec, true),
    /end marker failed/,
  );
  s = api.getCloudCommandStatistics(ec);
  assert.equal(s.encodedCommands, 1);
  assert.equal(s.pendingCommands, 1);
  assert.equal(s.failedCommands, 1);
  assert.equal(s.profiledCommands, 0);
  assert.equal(s.profilingMarkerPasses, 2);
  assert.equal(s.incompleteProfilingMarkerPasses, 1);
  const begin = nativeFixture({ endFailure: 1 }),
    bc = context(api, begin.encoder, { profiling: true });
  assert.throws(
    () => api.copyCloudBuffer(begin.encoder, {}, 0, {}, 0, 8, bc, true),
    /end marker failed/,
  );
  s = api.getCloudCommandStatistics(bc);
  assert.equal(s.encodedCommands, 0);
  assert.equal(s.failedCommands, 1);
  assert.equal(s.failedCommandMarkerPasses, 1);
});
test("native buffer uploads and raw texture upload receipts preserve failed and unknown payloads", async () => {
  const api = await load(),
    n = nativeFixture(),
    c = context(api, n.encoder),
    data = new Uint8Array(12);
  api.writeCloudBuffer(n.device, {}, 0, data, c);
  api.recordCloudUpload(c, undefined, true);
  api.recordCloudUpload(c, 48, false);
  n.options.uploadFailure = true;
  assert.throws(
    () => api.writeCloudBuffer(n.device, {}, 0, data, c),
    /upload failed/,
  );
  const s = api.getCloudCommandStatistics(c);
  assert.equal(s.uploadCommands, 2);
  assert.equal(s.uploadBytes, 12);
  assert.equal(s.unknownUploadByteCommands, 1);
  assert.equal(s.failedUploads, 2);
  assert.equal(s.knownUploadBytesComplete, false);
});
test("release stripping retains copies, clears, writes, finish and submit while removing ledger and timestamps", async () => {
  const debug = await load(),
    release = await load({ release: true });
  function run(api, profiling) {
    const n = nativeFixture(),
      c = context(api, n.encoder, { profiling });
    api.copyCloudTexture(n.encoder, texture(), texture(), [2, 2], c, true);
    api.copyCloudBuffer(n.encoder, {}, 1, {}, 2, 4, c, true);
    api.clearCloudBuffer(n.encoder, { size: 8 }, 0, 4, c);
    api.writeCloudBuffer(n.device, {}, 0, new Uint8Array(3), c);
    api.submitCloudCommands(n.device, n.encoder, c);
    return { n, c };
  }
  const d = run(debug, false),
    r = run(release, true);
  assert.deepEqual(r.n.trace, d.n.trace);
  assert.equal(release.getCloudCommandStatistics(r.c), null);
  assert.equal(r.c._afterCommandEncoderSubmitCallbacks.size, 0);
  assert.equal(r.c._cloudCache.observability.passCount, 0);
});
test("bounded metadata exposes an untracked overflow instead of losing conservation", async () => {
  const api = await load(),
    n = nativeFixture(),
    c = context(api, n.encoder);
  for (let i = 0; i < 65; i++) {
    api.beginCloudCommandFrame(c, i);
    api.copyCloudBuffer(nativeFixture().encoder, {}, 0, {}, 0, 1, c, true);
  }
  const s = api.getCloudCommandStatistics(c);
  assert.equal(s.frames.length, 64);
  assert.equal(s.pendingCommands, 64);
  assert.equal(s.untrackedCommands, 1);
  assert(s.metadataGaps > 0);
  assert.equal(s.balanced, true);
});
test("observability publishes the context ledger without resetting lifetime transfers", async () => {
  const api = await load(),
    n = nativeFixture(),
    c = context(api, n.encoder, { profiling: true });
  api.copyCloudBuffer(n.encoder, {}, 0, {}, 0, 8, c, true);
  assert.equal(c._cloudCache.observability.passCount, 2);
  api.resetCloudFrameCounters(c._cloudCache.observability);
  const snapshot = api.snapshotCloudObservability({
    counters: c._cloudCache.observability,
    cpu: new api.CloudCpuStageAccumulator(),
    temporal: { generation: 1, resetCount: 0, acceptedFrames: 0 },
    samples: null,
  });
  assert.equal(snapshot.commands.pendingCommands, 1);
  assert.equal(snapshot.commands.encodedBytes, 8);
  assert.equal(snapshot.commands.totalCloudGpuComplete, false);
});

test("actual renderer frame entry starts ledger buckets only for nonbusy attempts and strips the hook in release", async () => {
  const api = await load(),
    n = nativeFixture(),
    c = context(api, n.encoder, { frame: 5 });
  c._cloudCache.cpuStages = new api.CloudCpuStageAccumulator();
  const harness = frameAttemptHarness(api);
  const first = harness.begin(c, { frameNumber: 10 }, {});
  const nested = harness.begin(c, { frameNumber: 11 }, {});
  assert.equal(first.busy, false);
  assert.equal(nested.busy, true);
  assert.equal(harness.calls.length, 1);
  assert.equal(harness.calls[0][1], 10);
  assert.equal(nested.counters.commandLedger, undefined);
  api.copyCloudBuffer(n.encoder, {}, 0, {}, 0, 7, c);
  assert.deepEqual(
    api.getCloudCommandStatistics(c).frames.map((f) => f.frameNumber),
    [10],
  );
  const release = await load({ release: true });
  const rn = nativeFixture(),
    rc = context(release, rn.encoder);
  rc._cloudCache.cpuStages = new release.CloudCpuStageAccumulator();
  const stripped = frameAttemptHarness(release, { release: true });
  stripped.begin(rc, { frameNumber: 12 }, {});
  assert.equal(stripped.calls.length, 0);
  assert.equal(release.getCloudCommandStatistics(rc), null);
});
test("actual unavailable/draining guards refuse admission and separate contexts settle independently", async () => {
  const api = await load();
  for (const guard of [
    "_isDeviceUnavailable",
    "_commandEncoderSubmitCallbacksDraining",
  ]) {
    const n = nativeFixture(),
      c = context(api, n.encoder);
    c[guard] = true;
    api.clearCloudBuffer(n.encoder, { size: 8 }, 0, 4, c);
    const stats = api.getCloudCommandStatistics(c);
    assert.equal(stats.untrackedCommands, 1);
    assert.equal(stats.pendingCommands, 0);
    assert.equal(c._afterCommandEncoderSubmitCallbacks.size, 0);
  }
  const n = nativeFixture(),
    a = context(api, n.encoder),
    b = context(api, n.encoder);
  api.copyCloudBuffer(n.encoder, {}, 0, {}, 0, 8, a);
  api.copyCloudBuffer(n.encoder, {}, 0, {}, 0, 12, b);
  a._drainCommandEncoderSubmitCallbacks(n.encoder, true);
  assert.equal(api.getCloudCommandStatistics(a).submittedBytes, 8);
  assert.equal(api.getCloudCommandStatistics(b).pendingBytes, 12);
  b._drainCommandEncoderSubmitCallbacks(n.encoder, false);
  assert.equal(api.getCloudCommandStatistics(b).discardedBytes, 12);
  assert.equal(api.getCloudCommandStatistics(a).discardedBytes, 0);
});
test("marker creation and native failures preserve orphan work and one-sided timestamp brackets", async () => {
  const api = await load();
  for (const [failure, orphan] of [
    ["beginFailure", 0],
    ["textureFailure", 1],
    ["clearFailure", 1],
  ]) {
    const n = nativeFixture({
      [failure]: failure === "beginFailure" ? 1 : true,
    });
    const c = context(api, n.encoder, { profiling: true });
    assert.throws(
      () =>
        failure === "clearFailure"
          ? api.clearCloudBuffer(n.encoder, { size: 8 }, 0, 4, c)
          : api.copyCloudTexture(n.encoder, texture(), texture(), [1, 1], c),
      /failed/,
    );
    const stats = api.getCloudCommandStatistics(c);
    assert.equal(stats.encodedCommands, 0);
    assert.equal(stats.failedCommands, 1);
    assert.equal(stats.failedCommandMarkerPasses, orphan);
  }
  const n = nativeFixture(),
    c = context(api, n.encoder, { profiling: true });
  c._performanceManager.withComputePassTimestamps = (descriptor) => ({
    ...descriptor,
    timestampWrites: { querySet: "query", endOfPassWriteIndex: 7 },
  });
  api.copyCloudBuffer(n.encoder, {}, 0, {}, 0, 8, c);
  const stats = api.getCloudCommandStatistics(c);
  assert.equal(stats.encodedCommands, 1);
  assert.equal(stats.profilingMarkerPasses, 1);
  assert.equal(stats.incompleteProfilingMarkerPasses, 0);
  assert.equal(stats.profiledCommands, 0);
  assert.deepEqual(
    n.trace.map((v) => v[0]),
    ["buffer", "begin", "end"],
  );
});

for (const [name, mutation] of [
  [
    "unreachable recording",
    {
      file: "WebGPUCloudCommandLedger.ts",
      before: "owner(context)?.record(",
      after: "if (false) owner(context)?.record(",
    },
  ],
  [
    "unreachable direct settlement",
    {
      file: "WebGPUCloudCommandLedger.ts",
      before: "this.settleState(state, submitted);",
      after: "if (false) this.settleState(state, submitted);",
    },
  ],
  [
    "wrong successful submit disposition",
    {
      file: "WebGPUCloudCommands.ts",
      before: "settleCloudCommands(context, encoder, true);",
      after: "settleCloudCommands(context, encoder, false);",
    },
  ],
])
  test("inertness detects " + name, async () => {
    const api = await load({ mutations: [mutation] });
    await assert.rejects(() => directSubmission(api), assert.AssertionError);
  });
