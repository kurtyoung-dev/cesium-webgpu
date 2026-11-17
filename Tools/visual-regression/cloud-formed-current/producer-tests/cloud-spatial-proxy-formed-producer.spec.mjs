// @purpose Verifies typed formed cloud producer publication, bounded work and bank lifetimes.
// @status ACTIVE

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import test from "node:test";
import {
  load,
  fixture,
  attachFormed,
  prepareBatch,
  tick,
  census,
  here,
} from "./cloud-spatial-proxy-formed-producer-support.mjs";
const api = await load();
function cleanup(f, t) {
  try {
    f.p.destroy();
  } finally {
    t?.banks.destroy();
    f.ack();
  }
}
async function prepared(module = api) {
  const f = fixture(module, "population"),
    t = attachFormed(module, f);
  await prepareBatch(f);
  return { f, t };
}
async function completeOracle(module) {
  const { f, t } = await prepared(module);
  try {
    assert(t.plan.tileColumns < 128, "actual plan requires several tiles");
    assert(
      t.plan.maximumDetailedCalls <= 128 * 4 * 16 * 3,
      "retained bounded detailed-call ceiling",
    );
    const columns = 64 * Math.ceil(128 / t.plan.tileColumns),
      mips = 7;
    for (let frame = 1; frame <= columns + mips; frame++) {
      const ready = f.step(frame);
      assert.equal(
        f.p.publications,
        Number(frame === columns + mips),
        "all tiles and mips before publication",
      );
      assert.equal(ready, frame === columns + mips);
      assert.equal(f.d.submits.length, frame);
      assert.equal(t.settlements.length, frame);
      assert.deepEqual(
        t.settlements.at(-1),
        { submitted: true, submits: frame },
        "hold closes after actual submit",
      );
      f.step(frame);
      assert.equal(
        f.d.submits.length,
        frame,
        "one bounded tile per shared refresh frame",
      );
    }
    const words = f.d.uploads
      .filter((v) => v.buffer.label === "Cloud geographic region")
      .map((v) => Array.from(new Uint32Array(v.bytes.buffer)));
    assert.equal(words.length, columns);
    const tiles = Math.ceil(128 / t.plan.tileColumns);
    for (let i = 0; i < columns; i++) {
      assert.deepEqual(words[i], [
        Math.floor(i / tiles),
        1,
        128,
        64,
        0,
        16,
        0,
        0,
        (i % tiles) * t.plan.tileColumns,
        Math.min(t.plan.tileColumns, 128 - (i % tiles) * t.plan.tileColumns),
        0,
        0,
      ]);
    }
    for (let i = 0; i < columns; i++)
      assert.equal(
        f.d.submits[i].passes[0].groups[1].entries.find((v) => v.binding === 2)
          .resource.buffer.label,
        "Cloud formed-node regional input",
      );
    for (let i = columns; i < columns + mips; i++)
      assert.equal(
        f.d.submits[i].passes[0].groups[0].entries.find((v) => v.binding === 2)
          .resource.buffer.label,
        "Cloud formed-node regional input",
      );
    const pub = f.p.acquire(f.r, f.gpu);
    assert(pub);
    assert.equal(t.released, 0);
    assert.equal(f.references, 1);
    let callback;
    assert(
      pub.retainForEncoder(
        {
          enqueueAfterCommandEncoderSubmit(_encoder, cb) {
            callback = cb;
            return true;
          },
        },
        {},
      ),
    );
    pub.release();
    f.p.destroy();
    t.banks.destroy();
    assert.equal(
      t.released,
      0,
      "exact consumer encoder still retains source/bank base",
    );
    callback(true);
    assert.equal(t.released, 1);
    assert.equal(f.references, 0);
    assert(t.banks.bytes > 0, "retired bank remains charged before ACK");
    f.ack();
    assert.equal(t.banks.bytes, 0);
  } finally {
    cleanup(f, t);
  }
}

test("ordinary OFF shader/layout/material hashes match independently pinned current219 fixture", () => {
  const expected = JSON.parse(
    fs.readFileSync(
      path.join(here, "fixtures/cloud-r6-current-off-hashes.json"),
      "utf8",
    ),
  );
  const hash = (value) =>
    crypto.createHash("sha256").update(value).digest("hex");
  for (const variant of ["base", "typed", "population", "wind", "joint"]) {
    const f = fixture(api, variant);
    try {
      const program = api.cloudSpatialProxyProgramSources(f.r.inputs);
      assert.deepEqual(
        {
          source: hash(program.source),
          mipSource: hash(program.mipSource),
          bindings: hash(JSON.stringify(program.bindings)),
          mipBindings: hash(JSON.stringify(program.mipBindings)),
        },
        expected.recipes[variant],
      );
    } finally {
      cleanup(f);
    }
  }
  const f = fixture(api);
  try {
    f.r.data.set([9, 8, 7, 6, 5, 4, 3, 2], 120);
    const data = api.packCloudSpatialProxyMaterial(f.r.data, [2, 3, 4]);
    assert.equal(
      hash(Buffer.from(data.buffer, data.byteOffset, data.byteLength)),
      expected.material,
    );
  } finally {
    cleanup(f);
  }
});
test("formed-only camera and density/morphology phases preserve detail; ordinary pack unchanged", () => {
  const f = fixture(api, "population");
  f.r.data.set(
    Array.from({ length: 48 }, (_, i) => i + 0.125),
    120,
  );
  const data = api.packCloudSpatialProxyMaterial(f.r.data, [8, 9, 10], true);
  assert.deepEqual(data.slice(120, 128), f.r.data.slice(120, 128));
  assert.deepEqual(data.slice(148, 168), f.r.data.slice(148, 168));
  const before = api.cloudSpatialProxyMaterialKey(f.r.data, true);
  f.r.data[151]++;
  assert.notDeepEqual(api.cloudSpatialProxyMaterialKey(f.r.data, true), before);
  cleanup(f);
});
test("bare formed request is plannable but producer rejects absent publication", () => {
  const f = fixture(api, "population");
  f.r.options.cloudSpatialProxyFormedMoments = true;
  f.r.options.cloudSpatialProxyFormedDomain = [0.1, 0.1, 0.2, 0.2];
  assert(api.captureCloudSpatialProxyRequest(f.r));
  assert.equal(f.step(0), false);
  assert.equal(f.p.pending, false);
  assert.equal(f.d.native.length, 0);
  cleanup(f);
});
test("actual formed source selects48-byte build plus weight/domain layouts with existing source masks", async () => {
  const { f, t } = await prepared();
  try {
    const program = f.p.batch.program;
    assert.equal(program.buildBytes, 48);
    assert(
      program.bindings.some(
        (v) =>
          v.group === 1 &&
          v.binding === 2 &&
          v.entry.buffer.type === "read-only-storage",
      ),
    );
    assert(
      program.mipBindings.some(
        (v) =>
          v.group === 0 && v.binding === 2 && v.entry.buffer.type === "uniform",
      ),
    );
    assert.equal(f.p.resources.buildBytes, 48);
    assert.equal(
      f.p.resources.bytes,
      api.cloudSpatialProxyCoreBytes(128, 2, 48),
      "both actual output banks and48B builds are charged",
    );
    assert.equal(
      api.cloudSpatialProxyCoreBytes(128, 2, 48) -
        api.cloudSpatialProxyCoreBytes(128, 2),
      32,
    );
  } finally {
    cleanup(f, t);
  }
});
test("actual bounded tiles, complete mip chain and consumer exact-encoder lease publish together", async () =>
  completeOracle(api));

test("producer tries second writable output index when first formed bank cannot be acquired", async () => {
  const f = fixture(api, "population"),
    t = attachFormed(api, f),
    acquire = t.publication.acquire,
    indices = [];
  t.publication.acquire = (index) => {
    indices.push(index);
    return index === 0 ? null : acquire(index);
  };
  try {
    await prepareBatch(f);
    assert.deepEqual(indices, [0, 1]);
    assert.equal(f.p.batch.index, 1);
    assert.equal(t.acquired, 1);
    f.step(1);
    assert.equal(f.d.submits.length, 1);
  } finally {
    cleanup(f, t);
  }
});
test("both unavailable bank indices defer without installing work or holding inputs", async () => {
  const f = fixture(api, "population"),
    t = attachFormed(api, f),
    indices = [];
  t.publication.acquire = (index) => {
    indices.push(index);
    return null;
  };
  try {
    f.step(0);
    for (let i = 0; i < 8; i++) await tick();
    assert.deepEqual(indices, [0, 1]);
    assert.equal(f.p.batch === null, true, "no batch may survive cancellation");
    assert.equal(f.p.deferred, true);
    assert.equal(f.references, 0);
    assert.equal(f.d.submits.length, 0);
  } finally {
    cleanup(f, t);
  }
});
test("failed and stale destruction ACK keep both formed buffers charged until successful retry", async () => {
  const { f, t } = await prepared();
  f.p.destroy();
  t.banks.destroy();
  const before = t.banks.bytes;
  assert(before > 0);
  const first = f.pending.find(
    (v) => v.resource.label === "Cloud formed-node regional input",
  );
  assert(first);
  first.failed();
  assert.equal(t.banks.bytes, before);
  first.success();
  assert.equal(t.banks.bytes, before);
  t.banks.retry();
  f.ack();
  assert.equal(t.banks.bytes, 0);
  assert.equal(f.references, 0);
});

test("both actual weight/domain bank allocations remain charged through leases and retirement ACK", () => {
  const f = fixture(api, "population"),
    t = attachFormed(api, f),
    first = t.publication.acquire(0),
    second = t.publication.acquire(1);
  assert(first && second);
  const bytes = 2 * (t.plan.weights.byteLength + t.plan.mipDomain.byteLength);
  assert.equal(t.banks.bytes, bytes);
  t.banks.destroy();
  assert.equal(t.banks.bytes, bytes);
  first.release();
  second.release();
  assert.equal(t.banks.bytes, bytes);
  f.ack();
  assert.equal(t.banks.bytes, 0);
  assert.equal(t.released, 2);
  cleanup(f, t);
});
test("actual Context active-frame method rejects private producer encoder", () => {
  const owner = new api.ActualContextAdmission();
  owner._currentCommandEncoder = {};
  owner._afterCommandEncoderSubmitCallbacks = new Map();
  owner._isDeviceUnavailable = false;
  owner._commandEncoderSubmitCallbacksDraining = false;
  assert.equal(
    owner.enqueueAfterCommandEncoderSubmit({}, () => {}),
    false,
  );
  assert.equal(
    owner.enqueueAfterCommandEncoderSubmit(
      owner._currentCommandEncoder,
      () => {},
    ),
    true,
  );
});
test("private admission refuses wrong, duplicate and late encoder registrations", async () => {
  const f = fixture(api, "population"),
    t = attachFormed(api, f),
    acquire = t.publication.acquire,
    observed = [];
  t.publication.acquire = (index) => {
    const bank = acquire(index);
    return {
      ...bank,
      retainForEncoder(owner, encoder) {
        observed.push(owner.enqueueAfterCommandEncoderSubmit({}, () => {}));
        const accepted = bank.retainForEncoder(owner, encoder);
        observed.push(
          owner.enqueueAfterCommandEncoderSubmit(encoder, () => {}),
        );
        queueMicrotask(() =>
          observed.push(
            owner.enqueueAfterCommandEncoderSubmit(encoder, () => {}),
          ),
        );
        return accepted;
      },
    };
  };
  try {
    await prepareBatch(f);
    f.step(1);
    await tick();
    assert.deepEqual(observed, [false, false, false]);
    assert.deepEqual(t.settlements, [{ submitted: true, submits: 1 }]);
  } finally {
    cleanup(f, t);
  }
});
async function failedSubmissionOracle(module, kind) {
  const { f, t } = await prepared(module);
  try {
    if (kind === "finish") f.d.failFinish = true;
    else if (kind === "dispatch") f.d.failDispatch = true;
    else if (kind === "submit") f.d.failSubmit = true;
    else if (kind === "destroy") f.d.onSubmit = () => f.p.destroy();
    else if (kind === "queue")
      f.d.onSubmit = () => {
        f.d.queue = { ...f.d.queue };
      };
    assert.equal(f.step(1), false);
    assert.equal(f.p.completedRows, 0);
    assert.equal(f.p.completedMips, 0);
    assert.equal(f.p.publications, 0);
    assert.equal(t.settlements.length, 1);
    assert.equal(
      t.settlements[0].submitted,
      false,
      "abandoned/failed private submit never acknowledges true",
    );
    assert.equal(f.references, 0);
    assert.equal(t.released, 1);
    if (["finish", "dispatch", "submit"].includes(kind))
      assert.match(String(f.p.error), /failed/);
  } finally {
    cleanup(f, t);
  }
}
for (const kind of ["finish", "dispatch", "submit", "destroy", "queue"])
  test(
    "private " + kind + " boundary never acknowledges success or advances",
    async () => failedSubmissionOracle(api, kind),
  );
async function acquireReentryOracle(module) {
  const f = fixture(module, "population"),
    t = attachFormed(module, f),
    acquire = t.publication.acquire;
  t.publication.acquire = (index) => {
    const bank = acquire(index);
    f.p.destroy();
    return bank;
  };
  try {
    f.step(0);
    for (let i = 0; i < 8; i++) await tick();
    assert.equal(f.p.batch === null, true, "no batch may survive cancellation");
    assert.equal(f.references, 0);
    assert.equal(t.released, 1);
    assert.equal(f.d.submits.length, 0);
  } finally {
    cleanup(f, t);
  }
}
test("reentrant bank acquisition releases local hold without attaching to expired source", async () =>
  acquireReentryOracle(api));
async function retainReentryOracle(module) {
  const f = fixture(module, "population"),
    t = attachFormed(module, f),
    retain = f.gpu.retain;
  f.gpu.retain = () => {
    const release = retain();
    f.p.destroy();
    return release;
  };
  try {
    assert.equal(f.step(0), false);
    for (let i = 0; i < 4; i++) await tick();
    assert.equal(f.references, 0);
    assert.equal(f.p.pending, false);
    assert.equal(f.p.batch === null, true, "no batch may survive cancellation");
    assert.equal(t.acquired, 0);
  } finally {
    cleanup(f, t);
  }
}
test("reentrant input retention cannot install preparation after destruction", async () =>
  retainReentryOracle(api));
test("source release error still releases formed base hold and remains observable", async () => {
  const f = fixture(api, "population"),
    t = attachFormed(api, f),
    retain = f.gpu.retain;
  f.gpu.retain = () => {
    const release = retain();
    return () => {
      release();
      throw Error("input-release-sentinel");
    };
  };
  await prepareBatch(f);
  assert.throws(() => f.p.destroy(), /input-release-sentinel/);
  assert.equal(t.released, 1);
  assert.equal(f.references, 0);
  t.banks.destroy();
  f.ack();
});
test("private submit callback error drains holds and remains observable", async () => {
  const f = fixture(api, "population"),
    t = attachFormed(api, f),
    acquire = t.publication.acquire;
  t.publication.acquire = (index) => {
    const bank = acquire(index);
    return {
      ...bank,
      retainForEncoder(owner, encoder) {
        return bank.retainForEncoder(
          {
            enqueueAfterCommandEncoderSubmit(candidate, cb) {
              return owner.enqueueAfterCommandEncoderSubmit(
                candidate,
                (submitted) => {
                  cb(submitted);
                  throw Error("callback-sentinel");
                },
              );
            },
          },
          encoder,
        );
      },
    };
  };
  try {
    await prepareBatch(f);
    assert.equal(f.step(1), false);
    assert.match(String(f.p.error), /callback-sentinel/);
    assert.equal(f.p.completedRows, 0);
    assert.equal(f.p.publications, 0);
    assert.equal(t.released, 1);
    assert.equal(f.references, 0);
  } finally {
    cleanup(f, t);
  }
});
async function freshnessOracle(module) {
  const { f, t } = await prepared(module);
  try {
    t.stale();
    assert.equal(f.step(1), false);
    assert.equal(f.d.submits.length, 0);
    assert.equal(f.p.batch === null, true, "no batch may survive cancellation");
    assert.equal(f.references, 0);
  } finally {
    cleanup(f, t);
  }
}
test("logical publication freshness invalidates existing producer epoch", async () =>
  freshnessOracle(api));
async function currentnessOracle(module) {
  const f = fixture(module, "population"),
    t = attachFormed(module, f);
  try {
    const snapshot = module.captureCloudSpatialProxyRequest(f.r);
    assert(snapshot);
    t.stale();
    assert.equal(snapshot.current(), false);
  } finally {
    cleanup(f, t);
  }
}
test("transition, profiles, residency, pages and formation retain detailed fallback", () => {
  for (const change of [
    (f) => (f.r.inputs.transition = true),
    (f) => (f.r.options.cloudSpatialProxyProfiles = true),
    (f) => (f.r.options.cloudSpatialProxyResidency = true),
    (f) => (f.r.options.cloudSpatialProxyPages = true),
    (f) => (f.r.data[175] = 1),
  ]) {
    const f = fixture(api, "population"),
      t = attachFormed(api, f);
    try {
      change(f);
      assert.equal(f.step(0), false);
      assert.equal(f.p.pending, false);
      assert.equal(t.acquired, 0);
    } finally {
      cleanup(f, t);
    }
  }
});
async function phaseOracle(module) {
  const f = fixture(module, "population"),
    t = attachFormed(module, f);
  try {
    const snapshot = module.captureCloudSpatialProxyRequest(f.r);
    assert(snapshot);
    f.r.data[151]++;
    assert.equal(snapshot.current(), false);
  } finally {
    cleanup(f, t);
  }
}
test("formed source guards include exact phase coordinates", async () =>
  phaseOracle(api));
test("executed mutants expose incomplete tiles, premature ACK, freshness and reentry removal", async () => {
  const mutations = [
    [
      {
        file: "WebGPUCloudSpatialProxyMaterial.ts",
        before:
          "if (formed) {\n    key.push(...data.slice(120, 128), ...data.slice(148, 168));\n  }",
        after:
          "if (false) {\n    key.push(...data.slice(120, 128), ...data.slice(148, 168));\n  }",
      },
      phaseOracle,
    ],
    [
      {
        file: "WebGPUCloudSpatialProxy.ts",
        before: "batch.column += columnCount;",
        after: "batch.column = batch.source.width;",
      },
      completeOracle,
    ],
    [
      {
        file: "WebGPUCloudSpatialProxy.ts",
        before: "submitCloudCommands(this.device, encoder, context);",
        after:
          "settleOwnSubmit?.(true); submitCloudCommands(this.device, encoder, context);",
      },
      (m) => failedSubmissionOracle(m, "submit"),
    ],
    [
      {
        file: "WebGPUCloudSpatialProxyRequest.ts",
        before: "      formedCurrent(request) &&",
        after: "      true &&",
      },
      currentnessOracle,
    ],
    [
      {
        file: "WebGPUCloudSpatialProxy.ts",
        before:
          "if (\n          formedRequested &&\n          (!snapshot.current() ||\n            !gpuCurrent(gpu) ||\n            this.disposed ||\n            this.generation !== retainingGeneration)\n        )",
        after: "if (false)",
      },
      retainReentryOracle,
    ],
    [
      {
        file: "WebGPUCloudSpatialProxy.ts",
        before:
          "if (\n                (formed && !formed.current()) ||\n                !snapshot.current() ||\n                !gpuCurrent(gpu) ||\n                this.preparing !== preparing ||\n                generation !== this.generation ||\n                this.disposed ||\n                this.resources !== resources ||\n                !resources.writable(index) ||\n                lease.references <= 0\n              )",
        after: "if (false)",
      },
      acquireReentryOracle,
    ],
  ];
  for (const [mutation, oracle] of mutations) {
    const mutant = await load(mutation);
    await assert.rejects(
      () => oracle(mutant),
      { name: "AssertionError" },
      "same behavioral predicate rejects " + mutation.before.slice(0, 50),
    );
  }
});

test("formed request domain, publication identity and independent native generations are witnessed", () => {
  const changes = [
    (f) => {
      f.r.options.cloudSpatialProxyFormedDomain[0] += 0.01;
    },
    (f) => {
      f.r.inputs.formedMoments = { ...f.r.inputs.formedMoments };
    },
    (f) => {
      f.r.inputs.noiseGeneration++;
    },
    (f) => {
      f.r.inputs.materialGeneration++;
    },
    (f) => {
      f.r.inputs.resourceGeneration++;
    },
    (f) => {
      f.r.data[96] += 0.01;
    },
    (f) => {
      f.r.options.cloudSpatialProxyFormedMoments = false;
    },
  ];
  for (const change of changes) {
    const f = fixture(api, "population"),
      t = attachFormed(api, f);
    try {
      const snapshot = api.captureCloudSpatialProxyRequest(f.r);
      assert(snapshot);
      change(f);
      assert.equal(snapshot.current(), false);
    } finally {
      cleanup(f, t);
    }
  }
});
test("explicit missing or malformed override maps propagate and never fall back", async () => {
  const selected = process.env.CLOUD_R6_CURRENT_OVERRIDES;
  try {
    process.env.CLOUD_R6_CURRENT_OVERRIDES = path.join(
      here,
      "fixtures/missing-override-map.json",
    );
    await assert.rejects(() => load(), { code: "ENOENT" });
    process.env.CLOUD_R6_CURRENT_OVERRIDES = path.join(
      here,
      "cloud-spatial-proxy-formed-producer-support.mjs",
    );
    await assert.rejects(() => load(), { name: "SyntaxError" });
  } finally {
    if (selected === undefined) delete process.env.CLOUD_R6_CURRENT_OVERRIDES;
    else process.env.CLOUD_R6_CURRENT_OVERRIDES = selected;
  }
});
test.after(() => {
  const out = process.env.R6_PRODUCER_RESULTS;
  if (!out) return;
  assert(
    path.resolve(out).startsWith(path.join(here, "results") + path.sep),
    "results stay in producer test lease",
  );
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(
    path.join(out, "executed-dependencies.json"),
    JSON.stringify(
      [...census.values()].sort((a, b) => a.path.localeCompare(b.path)),
      null,
      2,
    ) + "\n",
  );
});
