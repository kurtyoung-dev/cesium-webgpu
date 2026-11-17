// @purpose Executes actual bridge configuration, cancellation, recreation, and detached native-retirement predicates.
// @status ACTIVE
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import {
  fixture,
  ready,
  logical,
  bind,
  settle,
  deferred,
  gpu,
  read,
  census,
} from "./bridge-support.mjs";
Error.stackTraceLimit = 0;
const bridgeFile = gpu + "WebGPUCloudSpatialProxyRootBridge.ts",
  adapterFile = gpu + "WebGPUCloudSpatialProxyRootAdapter.ts";

test("actual full frame config reaches typed Bridge and Adapter selection", async () => {
  const f = await fixture();
  const config = {
    ...f.frame.config,
    cloudWeatherMaterials: true,
    unrelatedRendererOption: 91,
  };
  f.frame.config = config;
  const family = await ready(f),
    unit = f.bridge.unit;
  assert.ok(family.current());
  assert.equal(
    unit.adapter.last.request.options.cloudSpatialProxyFormedMoments,
    true,
  );
  assert.deepEqual(
    unit.adapter.last.request.options.cloudSpatialProxyFormedDomain,
    config.cloudSpatialProxyFormedDomain,
  );
  assert.equal(
    unit.adapter.last.request.options.unrelatedRendererOption,
    undefined,
    "actual Root whitelist follows full-config validation",
  );
  assert.ok(unit.adapter.last.request.inputs.formedMoments);
  const { draw } = bind(f, family);
  assert.deepEqual(
    [
      ...new Float32Array(
        draw.query.data.buffer,
        draw.query.data.byteOffset,
        12,
      ).slice(8),
    ],
    unit.adapter.last.request.inputs.formedMoments.domain,
  );
  config.cloudSpatialProxyProfiles = true;
  assert.equal(f.bridge.prepare(f.frame), null);
  assert.equal(family.current(), false);
  await f.close();
});

test("full-config unsupported flag is rejected before namespace projection and its guard is load-bearing", async () => {
  async function predicate(mutations = {}) {
    const f = await fixture({ mutations }),
      config = { ...f.frame.config, cloudSpatialProxyProfiles: true };
    f.frame.config = config;
    const before = f.gpu.creates;
    for (let n = 0; n < 4; n++) {
      assert.equal(f.bridge.prepare(f.frame), null);
      await settle();
    }
    const noUnit = f.bridge.unit === null,
      unchanged = f.gpu.creates === before;
    await f.close();
    assert.equal(
      noUnit && unchanged,
      true,
      "unsupported full config must not construct an optional unit",
    );
  }
  await predicate();
  const before = "cloudSpatialProxyUnsupportedRequest(frame.config)",
    count = read(bridgeFile).split(before).length - 1;
  assert.equal(count, 3);
  await assert.rejects(
    () => predicate({ [bridgeFile]: (s) => s.replaceAll(before, "false") }),
    { code: "ERR_ASSERTION" },
  );
});

test("replacing the configured domain invalidates the actual retained request and recreates a current region", async () => {
  const f = await fixture(),
    first = await logical(f),
    unit = f.bridge.unit;
  f.frame.config.cloudSpatialProxyFormedDomain = Object.freeze([
    0.02, 0.24, 0.12, 0.1,
  ]);
  assert.equal(first.request.inputs.current(), false);
  assert.equal(f.bridge.prepare(f.frame), null);
  const second = await logical(f);
  assert.ok(second.request.inputs.current());
  assert.notEqual(second, first);
  assert.equal(f.bridge.unit, unit);
  assert.deepEqual(
    f.bridge.unit.adapter.last.request.inputs.formedMoments.domain,
    [0.02, 0.24, 0.12, 0.1].map(Math.fround),
  );
  await f.close();
  assert.equal(f.bridge.retainedForRetirement, false);
});

test("lazy cancellation before invocation and stale resolution cannot install an old module generation", async () => {
  const gates = [],
    f = await fixture({
      loader: () => {
        const d = deferred();
        gates.push(d);
        return d.promise;
      },
    });
  assert.equal(f.bridge.prepare(f.frame), null);
  f.bridge.cancel();
  await settle();
  assert.equal(gates.length, 0);
  assert.equal(f.bridge.prepare(f.frame), null);
  await settle();
  assert.equal(gates.length, 1);
  f.bridge.cancel();
  assert.equal(f.bridge.prepare(f.frame), null);
  await settle();
  assert.equal(gates.length, 2);
  gates[0].resolve(f.modules);
  await settle();
  assert.equal(f.bridge.unit, null);
  assert.equal(f.bridge.needsFrame, true);
  gates[1].resolve(f.modules);
  await settle();
  assert.ok(await logical(f));
  await f.close();
  assert.equal(f.bridge.retainedForRetirement, false);
});

test("resource generation recreation invalidates the old family without retiring the successor's resources", async () => {
  const f = await fixture(),
    first = await logical(f),
    old = f.bridge.unit;
  f.frame.resourceGeneration++;
  f.context.resourceGeneration++;
  f.frame.bindings.uniform.resourceGeneration++;
  assert.equal(f.bridge.prepare(f.frame), null);
  assert.equal(first.request.inputs.current(), false);
  const second = await logical(f),
    next = f.bridge.unit;
  assert.notEqual(next, old);
  assert.equal(next.generation, 2);
  assert.ok(second.request.inputs.current());
  const oldDebt =
    old.adapter.retirementBytes +
    old.adapter.retiredViewBytes +
    old.adapter.moments.bytes;
  assert.ok(oldDebt > 0);
  f.release();
  f.ack();
  f.bridge.retryRetirement();
  assert.ok(
    second.request.inputs.current(),
    "old native ACKs do not cancel current unit",
  );
  await f.close();
  assert.equal(f.bridge.retainedForRetirement, false);
  assert.equal(f.api.cloudWorkBudgetStatistics(f.gpu.device).reservedBytes, 0);
});

async function lateRetirementPredicate(mutations = {}) {
  const f = await fixture({ mutations });
  let trigger = 0,
    unit;
  const create = f.gpu.device.createTexture.bind(f.gpu.device);
  f.gpu.device.createTexture = (descriptor) => {
    const resource = create(descriptor);
    if (
      descriptor.label === "Cloud immutable geographic weather input" &&
      !trigger++
    ) {
      unit = f.bridge.unit;
      assert.ok(unit);
      f.bridge.destroy();
    }
    return resource;
  };
  for (let n = 0; n < 20 && !unit; n++) {
    assert.equal(f.bridge.prepare(f.frame), null);
    await settle();
  }
  assert.ok(
    unit,
    "actual immutable input allocation triggers destroy before create returns",
  );
  assert.ok(
    f.attempts.length > 0,
    "real input resources retire after synchronous bridge destruction",
  );
  const retained = f.bridge.retainedForRetirement,
    charge = unit.adapter.retirementBytes;
  assert.ok(charge > 0);
  const row = f.attempts[0];
  row.settled = true;
  row.failed();
  row.done();
  const staleKept = unit.adapter.retirementBytes === charge;
  const prior = f.attempts.length;
  const remaining = f.api.CloudSpatialProxyRootBridge.retryRetired(f.context);
  const retried = f.attempts.length > prior;
  f.ack();
  f.bridge.retryRetirement();
  const terminal =
    !f.bridge.retainedForRetirement &&
    unit.adapter.retirementBytes === 0 &&
    unit.adapter.inputs.bytes === 0;
  f.typed.destroy();
  f.baked.owner.destroy();
  f.drain();
  return { retained, staleKept, retried, remaining, terminal };
}
test("actual create callback teardown retains late native input failure until explicit fresh retry and ACK", async () => {
  assert.deepEqual(await lateRetirementPredicate(), {
    retained: true,
    staleKept: true,
    retried: true,
    remaining: 1,
    terminal: true,
  });
});
test("actual per-attempt ACK guard is load-bearing during real late input retirement", async () => {
  const before = "if (settled) {\n              return;\n            }",
    count = read(adapterFile).split(before).length - 1;
  assert.equal(count, 2);
  const wrong = await lateRetirementPredicate({
    [adapterFile]: (s) =>
      s.replaceAll(
        before,
        "if (false && settled) {\n              return;\n            }",
      ),
  });
  assert.equal(
    wrong.staleKept,
    false,
    "inert per-attempt guard drops real pending retirement bytes after stale success",
  );
});

test.after(() => {
  if (process.env.CLOUD_R6_BRIDGE_CENSUS)
    fs.writeFileSync(
      path.resolve(process.env.CLOUD_R6_BRIDGE_CENSUS),
      JSON.stringify(census(), null, 2) + "\n",
    );
});
