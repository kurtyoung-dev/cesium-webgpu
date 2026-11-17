// @purpose Verifies cloud destruction acknowledgements on the context's existing deferred queue.
// @status ACTIVE
import assert from "node:assert/strict";
import test from "node:test";
import {
  loadContext,
  makeContext,
} from "./cloud-resource-destroy-ack.support.mjs";

const Context = await loadContext();
const tick = () => new Promise((resolve) => setImmediate(resolve));

async function assertSubmitHold(Type) {
  const { ctx, events, resolve } = makeContext(Type);
  ctx.scheduleCloudResourceDestroy(
    {
      destroy() {
        events.push("destroy");
      },
    },
    (success) => events.push(`ack-${success}`),
  );
  assert.deepEqual(events, []);
  ctx.endFrame();
  assert.deepEqual(events, ["finish", "submit", "work-done-request"]);
  await tick();
  assert.equal(events.includes("destroy"), false);
  resolve();
  await tick();
  assert.deepEqual(events, [
    "finish",
    "submit",
    "work-done-request",
    "destroy",
    "ack-true",
  ]);
  assert.equal(ctx._pendingTextureDestroys.length, 0);
}

test("new buffers hold before submit and work completion, then destroy and acknowledge once", async () => {
  await assertSubmitHold(Context);
});

test("failed submission retains requests without destruction or acknowledgement", () => {
  const { ctx, events } = makeContext(Context, { failSubmit: true });
  ctx.scheduleCloudResourceDestroy(
    {
      destroy() {
        events.push("destroy");
      },
    },
    () => events.push("ack"),
  );
  assert.throws(() => ctx.endFrame(), /submit failed/);
  assert.deepEqual(events, ["finish", "submit"]);
  assert.equal(ctx._pendingTextureDestroys.length, 1);
});

test("native failure acknowledges false and an explicit new request can retry", async () => {
  const { ctx, resolve } = makeContext(Context);
  let calls = 0;
  const acks = [];
  const resource = {
    destroy() {
      if (++calls === 1) throw new Error("native failure");
    },
  };
  ctx.scheduleCloudResourceDestroy(resource, (value) => acks.push(value));
  ctx.endFrame();
  resolve();
  await tick();
  assert.deepEqual(acks, [false]);
  ctx._terminallyLost = true;
  ctx.scheduleCloudResourceDestroy(resource, (value) => acks.push(value));
  assert.deepEqual(acks, [false, true]);
  assert.equal(calls, 2);
});

test("callback exceptions do not become native failures or interrupt other requests", async () => {
  const { ctx, events, resolve } = makeContext(Context);
  const acks = [];
  ctx.scheduleCloudResourceDestroy(
    {
      destroy() {
        events.push("first");
      },
    },
    (success) => {
      acks.push(success);
      throw new Error("callback failure");
    },
  );
  ctx.scheduleCloudResourceDestroy(
    {
      destroy() {
        events.push("second");
      },
    },
    (success) => acks.push(success),
  );
  ctx.endFrame();
  resolve();
  await tick();
  assert.deepEqual(acks, [true, true]);
  assert.equal(events.filter((v) => v === "callback-error").length, 1);
  assert.equal(events.filter((v) => v === "second").length, 1);
});

test("terminal loss settles pending and submitted requests once, including late work completion", async () => {
  for (const submitted of [false, true]) {
    const { ctx, events, resolve } = makeContext(Context);
    ctx.scheduleCloudResourceDestroy(
      {
        destroy() {
          events.push("destroy");
        },
      },
      (success) => events.push(`ack-${success}`),
    );
    if (submitted) ctx.endFrame();
    ctx._isTerminallyLost = true;
    assert.equal(ctx._currentCommandEncoder, null);
    assert.equal(events.filter((v) => v === "destroy").length, 1);
    assert.equal(events.filter((v) => v === "ack-true").length, 1);
    resolve();
    await tick();
    assert.equal(events.filter((v) => v === "destroy").length, 1);
    assert.equal(events.filter((v) => v === "ack-true").length, 1);
  }
});

test("queue rejection completes only cloud requests and preserves legacy texture rejection behavior", async () => {
  const { ctx, events, reject } = makeContext(Context);
  ctx.scheduleTextureDestroy({
    destroy() {
      events.push("legacy");
    },
  });
  ctx.scheduleCloudResourceDestroy(
    {
      destroy() {
        events.push("cloud");
      },
    },
    (success) => events.push(`ack-${success}`),
  );
  ctx.endFrame();
  reject(new Error("device lost"));
  await tick();
  assert.equal(events.includes("legacy"), false);
  assert.equal(events.filter((v) => v === "cloud").length, 1);
  assert.equal(events.filter((v) => v === "ack-true").length, 1);
});

test("context destruction abandons encoder first and settles in-flight acknowledgement once", async () => {
  for (const submitted of [false, true]) {
    const { ctx, events, resolve } = makeContext(Context);
    const laterError = new Error("later registry cleanup");
    ctx._unregisterFromRegistry = () => {
      throw laterError;
    };
    ctx._gpuCullerByFrustum = new Map();
    ctx._gpuCullerByCascade = new Map();
    ctx._gpuCullerByFrustumInitializing = new Set();
    ctx._gpuCullerByCascadeInitializing = new Set();
    ctx.scheduleCloudResourceDestroy(
      {
        destroy() {
          assert.equal(ctx._currentCommandEncoder, null);
          events.push("destroy");
        },
      },
      (success) => events.push(`ack-${success}`),
    );
    if (submitted) ctx.endFrame();
    assert.throws(
      () => ctx.destroy(),
      (error) => error === laterError,
    );
    ctx.destroy();
    resolve();
    await tick();
    assert.equal(events.filter((v) => v === "destroy").length, 1);
    assert.equal(events.filter((v) => v === "ack-true").length, 1);
    assert.equal(ctx._pendingTextureDestroys.length, 0);
  }
});

test("recovery clears old cloud requests after abandoning encoders and leaves legacy requests alone", () => {
  const { ctx, events } = makeContext(Context);
  const laterError = new Error("later cache cleanup");
  ctx._cacheRegistry = {
    clearAll() {
      throw laterError;
    },
  };
  ctx.scheduleTextureDestroy({
    destroy() {
      events.push("legacy");
    },
  });
  ctx.scheduleCloudResourceDestroy(
    {
      destroy() {
        assert.equal(ctx._currentCommandEncoder, null);
        events.push("cloud");
      },
    },
    (success) => events.push(`ack-${success}`),
  );
  assert.throws(
    () => ctx._clearAllCaches(),
    (error) => error === laterError,
  );
  assert.deepEqual(events, ["cloud", "ack-true"]);
  assert.equal(ctx._pendingTextureDestroys.length, 1);
});

test("legacy textures still destroy after queue completion and immediately without a device", async () => {
  const { ctx, events, resolve } = makeContext(Context);
  ctx.scheduleTextureDestroy(null);
  ctx.scheduleTextureDestroy({
    destroy() {
      events.push("legacy");
    },
  });
  assert.deepEqual(events, []);
  ctx.endFrame();
  assert.equal(events.includes("legacy"), false);
  resolve();
  await tick();
  assert.equal(events.filter((v) => v === "legacy").length, 1);
  ctx._device = null;
  ctx.scheduleTextureDestroy({
    destroy() {
      events.push("immediate");
    },
  });
  assert.equal(events.includes("immediate"), true);
});

test("inert native-destroy mutant cannot acknowledge an allocation it never destroyed", async () => {
  const Mutant = await loadContext((source) =>
    source.replace(
      "this.resource.destroy();",
      "if (false) { this.resource.destroy(); }",
    ),
  );
  await assert.rejects(() => assertSubmitHold(Mutant), assert.AssertionError);
});

test("immediate-destroy mutant is rejected by before-submit behavior", async () => {
  const Mutant = await loadContext((source) =>
    source.replace("if (unavailable) {", "if (unavailable || true) {"),
  );
  await assert.rejects(() => assertSubmitHold(Mutant), assert.AssertionError);
});

test("work-completion bypass mutant cannot destroy while submitted work is still pending", async () => {
  const Mutant = await loadContext((source) =>
    source.replace(
      "void queue.onSubmittedWorkDone()",
      "complete(false); void queue.onSubmittedWorkDone()",
    ),
  );
  await assert.rejects(() => assertSubmitHold(Mutant), assert.AssertionError);
});
