// @purpose Exercises actual typed-owner/Root orchestration, default-OFF transport and retirement instead of a scalar-LUT stand-in.
// @status ACTIVE
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import {
  fixture,
  api,
  settle,
  gpu,
  countAllocations,
  reservedBytes,
} from "./support.mjs";
import { census } from "../consumer-tests/support.mjs";
Error.stackTraceLimit = 0;

test("public formed mode is explicitly OFF and no domain is inferred; canonical region is copied", () => {
  const a = api(),
    install = a.load(
      "packages/engine/Source/Scene/CloudSpatialProxyControls.ts",
    ).installCloudSpatialProxyControls;
  const c = install({});
  assert.equal(c.cloudSpatialProxyFormedMoments, false);
  assert.equal(c.cloudSpatialProxyFormedDomain, undefined);
  const raw = [0.92, 0.24, 0.12, 0.1];
  c.cloudSpatialProxyFormedDomain = raw;
  raw[0] = 0.1;
  assert.equal(c.cloudSpatialProxyFormedDomain[0], 0.92);
  assert.ok(Object.isFrozen(c.cloudSpatialProxyFormedDomain));
  assert.throws(() => {
    c.cloudSpatialProxyFormedDomain = [100000, 0, 0.1, 0.1];
  });
  assert.throws(() => {
    c.cloudSpatialProxyFormedMoments = 1;
  });
  const options = a.cloudSpatialProxyRootOptions(c);
  assert.equal(options.cloudSpatialProxyFormedMoments, false);
  for (const name of [
    "cloudSpatialProxyProfiles",
    "cloudSpatialProxyResidency",
    "cloudSpatialProxyLevels",
    "cloudSpatialProxyPages",
    "cloudSpatialProxyGlobalCoverage",
    "cloudSpatialProxyFormations",
    "cloudSpatialProxyRegional",
  ])
    assert.equal(
      a.cloudSpatialProxyUnsupportedRequest({ [name]: true }),
      true,
      name,
    );
});

test("untyped scalar API retains two passes, cache keys and exact allocation sizes while charging all private storage", async () => {
  const f = await fixture({ formed: false }),
    m = f.adapter.moments,
    baseline = f.a.cloudWorkBudgetStatistics(f.g.device)?.reservedBytes ?? 0;
  const shape = {},
    detail = {},
    sampler = {};
  assert.equal(m.prepare(shape, detail, sampler, 0.45), null);
  await settle();
  const submits = f.submits.length,
    view = m.prepare(shape, detail, sampler, 0.45);
  assert.ok(view);
  assert.equal(m.scalarBytes, 66592);
  assert.equal(m.formedBytes, 0);
  assert.equal(m.bakeCount, 1);
  assert.equal(f.submits.length, submits + 1);
  assert.equal(
    f.a.cloudWorkBudgetStatistics(f.g.device)?.reservedBytes ?? 0,
    baseline + 66592,
  );
  assert.equal(m.prepare(shape, detail, sampler, 0.45), view);
  assert.equal(m.bakeCount, 1);
  assert.equal(m.prepare(shape, detail, sampler, 0.5), view);
  assert.equal(m.bakeCount, 2);
  assert.equal(m.scalarBytes, 66592);
  m.destroy();
  assert.equal(m.scalarBytes, 66592);
  assert.equal(m.prepare(shape, detail, sampler, 0.5), null);
  f.ack();
  assert.equal(m.scalarBytes, 0);
  assert.equal(
    f.a.cloudWorkBudgetStatistics(f.g.device)?.reservedBytes ?? 0,
    baseline,
  );
  f.adapter.destroy();
  f.baked.owner.destroy();
  f.drain();
});

test("actual RootAdapter selects the typed plan after complete producer work and transports domain into two held query epochs", async () => {
  const f = await fixture(),
    selected = await f.ready();
  assert.ok(selected.current());
  assert.ok(selected.request.inputs.formedMoments);
  assert.equal(f.adapter.moments.scalarBytes, 0);
  assert.ok(f.adapter.moments.formedBytes > 0);
  assert.equal(
    selected.request.inputs.formedMoments.plan.source.inputs.source,
    f.f.request.inputs.source,
  );
  assert.equal(
    selected.request.inputs.formedMoments.plan.source.heightSamples,
    16,
  );
  assert.equal(
    f.callbacks.length,
    0,
    "private producer submissions never enlist the Context main encoder",
  );
  const e = f.encoder(),
    first = selected.binding(f.context, e);
  assert.ok(first);
  assert.equal(first.uniform.size, 48);
  const data = new Float32Array(
    first.uniform.data.buffer,
    first.uniform.data.byteOffset,
    12,
  );
  assert.deepEqual(
    [...data.slice(8)],
    [...selected.request.inputs.formedMoments.domain],
  );
  const other = await f.ready({});
  assert.ok(other.current());
  const second = other.binding(f.context, e);
  assert.ok(second);
  assert.notEqual(second.uniform, first.uniform);
  assert.equal(second.view, first.view);
  const held = f.adapter.moments.formedBytes;
  f.adapter.destroy();
  assert.ok(f.adapter.retainedForRetirement);
  assert.equal(f.adapter.moments.formedBytes, held);
  f.settleEncoders(false);
  f.baked.owner.destroy();
  f.drain();
  assert.equal(f.adapter.moments.bytes, 0);
  assert.equal(f.adapter.inputs.bytes, 0);
  assert.equal(f.adapter.retiredViewBytes, 0);
  assert.equal(f.adapter.retirementBytes, 0);
  assert.equal(f.adapter.retainedForRetirement, false);
  assert.equal(
    f.a.cloudWorkBudgetStatistics(f.g.device)?.reservedBytes ?? 0,
    0,
  );
});

test("typed and scalar instances on the same device are both charged and independently retired", async () => {
  const f = await fixture(),
    scalar = new f.a.CloudDensityMomentsResources(f.g.device, f.retirement);
  scalar.prepare({}, {}, {}, 0.45);
  await settle();
  const shape = {},
    detail = {},
    sampler = {};
  scalar.prepare(shape, detail, sampler, 0.45);
  assert.equal(scalar.scalarBytes, 66592);
  const selected = await f.ready();
  assert.ok(selected);
  const native = f.adapter.moments.formedBytes;
  assert.ok(native > 0);
  assert.equal(scalar.bytes + f.adapter.moments.bytes, 66592 + native);
  const e = f.encoder();
  assert.ok(selected.binding(f.context, e));
  f.adapter.destroy();
  assert.equal(scalar.scalarBytes, 66592);
  f.settleEncoders(false);
  f.baked.owner.destroy();
  f.drain();
  assert.equal(
    f.a.cloudWorkBudgetStatistics(f.g.device)?.reservedBytes ?? 0,
    66592,
  );
  scalar.destroy();
  assert.equal(scalar.scalarBytes, 66592);
  f.ack();
  assert.equal(scalar.scalarBytes, 0);
  assert.equal(
    f.a.cloudWorkBudgetStatistics(f.g.device)?.reservedBytes ?? 0,
    0,
  );
});

test("formed OFF preserves ordinary producer selection and allocates no typed input bank", async () => {
  const f = await fixture({ formed: false }),
    selected = await f.ready();
  assert.ok(selected);
  assert.equal(selected.request.inputs.formedMoments, undefined);
  assert.equal(f.adapter.moments.bytes, 0);
  assert.ok(f.submits.length > 0);
  f.adapter.destroy();
  f.baked.owner.destroy();
  f.drain();
  assert.equal(
    f.a.cloudWorkBudgetStatistics(f.g.device)?.reservedBytes ?? 0,
    0,
  );
});

test("formation/transition/profile/residency/level/page/global routes explicitly fall back before typed publication", async () => {
  for (const kind of [
    "formation",
    "transition",
    "profile",
    "residency",
    "level",
    "page",
    "global",
  ]) {
    const f = await fixture();
    if (kind === "formation") f.f.request.data[175] = 1;
    else if (kind === "transition") {
      f.f.request.inputs.transition = true;
      f.f.request.inputs.definesHi |=
        f.a.ShaderDefineHi.CLOUD_WEATHER_TRANSITION;
    } else
      f.f.request.options[
        {
          profile: "cloudSpatialProxyProfiles",
          residency: "cloudSpatialProxyResidency",
          level: "cloudSpatialProxyLevels",
          page: "cloudSpatialProxyPages",
          global: "cloudSpatialProxyGlobalCoverage",
        }[kind]
      ] = true;
    const before = f.submits.length;
    for (let i = 0; i < 3; i++) {
      assert.equal(f.adapter.prepare(f.capture()), null);
      await settle();
    }
    assert.equal(f.adapter.moments.formedBytes, 0);
    assert.equal(f.submits.length, before);
    f.adapter.destroy();
    f.baked.owner.destroy();
    f.drain();
  }
});

test("domain, puff, independent material bytes and generation changes invalidate actual selected Root family", async () => {
  for (const change of [
    (f) => {
      f.f.request.options.cloudSpatialProxyFormedDomain = Object.freeze([
        0.02, 0.24, 0.12, 0.1,
      ]);
    },
    (f) => {
      f.f.request.data[96] += Math.fround(0.125);
    },
    (f) => {
      f.f.request.inputs.publication.layers.materials[1].bytes[0] ^= 1;
    },
    (f) => {
      f.f.request.inputs.materialGeneration++;
    },
  ]) {
    const f = await fixture(),
      selected = await f.ready();
    change(f);
    assert.equal(f.adapter.prepare(f.capture()), null);
    assert.equal(selected.current(), false);
    assert.equal(selected.binding(f.context, f.encoder()), null);
    f.adapter.destroy();
    f.settleEncoders(false);
    f.baked.owner.destroy();
    f.drain();
  }
});

test("failed and stale ACKs keep typed bank charge and Root reachability until a fresh retry succeeds", async () => {
  const f = await fixture(),
    selected = await f.ready(),
    e = f.encoder();
  assert.ok(selected.binding(f.context, e));
  f.adapter.destroy();
  f.settleEncoders(false);
  f.baked.owner.destroy();
  const row = f.attempts.find(
    (r) => r.resource.label === "Cloud formed-node regional input",
  );
  assert.ok(row);
  const charge = f.adapter.moments.formedBytes;
  row.settled = true;
  row.failed();
  row.done();
  assert.equal(f.adapter.moments.formedBytes, charge);
  assert.ok(f.adapter.retainedForRetirement);
  f.drain();
  assert.equal(f.adapter.moments.formedBytes, 0);
  assert.equal(f.adapter.retirementBytes, 0);
  assert.equal(
    f.a.cloudWorkBudgetStatistics(f.g.device)?.reservedBytes ?? 0,
    0,
  );
});

test("scalar reentrant destroy during encoding cannot publish and retains its reservation until real ACK", async () => {
  const f = await fixture({ formed: false }),
    m = f.adapter.moments;
  const shape = {},
    detail = {},
    sampler = {};
  m.prepare(shape, detail, sampler, 1);
  await settle();
  const create = f.g.device.createCommandEncoder.bind(f.g.device),
    before = f.submits.length;
  f.g.device.createCommandEncoder = () => {
    m.destroy();
    return create();
  };
  assert.equal(m.prepare(shape, detail, sampler, 1), null);
  assert.equal(f.submits.length, before);
  assert.equal(m.scalarBytes, 66592);
  f.ack();
  assert.equal(m.scalarBytes, 0);
  f.adapter.destroy();
  f.baked.owner.destroy();
  f.drain();
});

test("actual owner and Root freshness guards are load-bearing at their production sites", async () => {
  const mfile = gpu + "WebGPUCloudFormedMoments.ts";
  const f = await fixture();
  const bare = f.f.request;
  const publication = f.adapter.moments.prepareFormed(
    bare,
    { domain: bare.options.cloudSpatialProxyFormedDomain },
    f.context,
  );
  assert.ok(publication);
  f.adapter.moments.deactivateFormed();
  assert.equal(publication.current(), false);
  f.adapter.destroy();
  f.baked.owner.destroy();
  f.drain();
  // The mutant must expose an old publication only when its two active-identity
  // checks are both inert; bank currentness remains independently guarded.
  const g = await fixture({
    mutations: {
      [mfile]: (s) =>
        s
          .replaceAll("this.active !== publication", "false")
          .replaceAll("this.active === publication", "true"),
    },
  });
  const pub = g.adapter.moments.prepareFormed(
    g.f.request,
    { domain: g.f.request.options.cloudSpatialProxyFormedDomain },
    g.context,
  );
  assert.ok(pub);
  g.adapter.moments.prepareFormed(
    {
      ...g.f.request,
      data: g.f.request.data.map((v, i) => (i === 96 ? v + 0.1 : v)),
    },
    { domain: g.f.request.options.cloudSpatialProxyFormedDomain },
    g.context,
  );
  assert.equal(
    pub.current(),
    true,
    "removed active publication identity revives stale selection",
  );
  g.adapter.destroy();
  g.baked.owner.destroy();
  g.drain();
});

test("partial scalar allocation failure retains its full group until ACK, propagates the original error, and permits a fresh allocation only after drain", async () => {
  const f = await fixture({ formed: false }),
    m = f.adapter.moments,
    shape = {},
    detail = {},
    sampler = {};
  m.prepare(shape, detail, sampler, 0.45);
  await settle();
  const create = f.g.device.createBuffer.bind(f.g.device),
    sentinel = new Error("scalar-buffer-create");
  f.g.device.createBuffer = () => {
    throw sentinel;
  };
  assert.throws(
    () => m.prepare(shape, detail, sampler, 0.45),
    (e) => e === sentinel,
  );
  assert.equal(m.scalarBytes, 66592);
  assert.equal(f.attempts.filter((r) => !r.settled).length, 1);
  assert.equal(m.prepare(shape, detail, sampler, 0.45), null);
  f.g.device.createBuffer = create;
  f.ack();
  assert.equal(m.scalarBytes, 0);
  assert.ok(m.prepare(shape, detail, sampler, 0.45));
  assert.equal(m.bakeCount, 1);
  assert.equal(m.scalarBytes, 66592);
  f.adapter.destroy();
  f.baked.owner.destroy();
  f.drain();
});

test("scalar finish cancellation guard prevents private submit and its inert control restores the bad submit", async () => {
  const file = gpu + "WebGPUCloudDensityMoments.ts";
  for (const inert of [false, true]) {
    const mutations = inert
      ? {
          [file]: (s) => {
            const a =
              "const commands = encoder.finish();\n      if (this.disposed) {\n        return null;\n      }";
            assert.equal(s.split(a).length, 2);
            return s.replace(a, "const commands = encoder.finish();");
          },
        }
      : {};
    const f = await fixture({ formed: false, mutations }),
      m = f.adapter.moments,
      shape = {},
      detail = {},
      sampler = {};
    m.prepare(shape, detail, sampler, 0.45);
    await settle();
    const create = f.g.device.createCommandEncoder.bind(f.g.device),
      before = f.submits.length;
    f.g.device.createCommandEncoder = (...args) => {
      const e = create(...args),
        finish = e.finish.bind(e);
      e.finish = (...xs) => {
        m.destroy();
        return finish(...xs);
      };
      return e;
    };
    assert.equal(m.prepare(shape, detail, sampler, 0.45), null);
    assert.equal(f.submits.length, before + (inert ? 1 : 0));
    assert.equal(m.scalarBytes, 66592);
    f.ack();
    f.adapter.destroy();
    f.baked.owner.destroy();
    f.drain();
  }
});

test("Root native ACK settlement guard rejects a stale success after failure and the inert guard exposes the retirement-map loss", async () => {
  const file = gpu + "WebGPUCloudSpatialProxyRootAdapter.ts";
  for (const inert of [false, true]) {
    const mutations = inert
      ? {
          [file]: (s) => {
            const settledGuard =
              "if (settled) {\n              return;\n            }";
            assert.equal(s.split(settledGuard).length, 3);
            return s.replaceAll(
              settledGuard,
              "if (false && settled) {\n              return;\n            }",
            );
          },
        }
      : {};
    const f = await fixture({ formed: false, mutations }),
      m = f.adapter.moments,
      shape = {},
      detail = {},
      sampler = {};
    m.prepare(shape, detail, sampler, 0.45);
    await settle();
    assert.ok(m.prepare(shape, detail, sampler, 0.45));
    f.adapter.destroy();
    const row = f.attempts.find(
      (r) => r.resource.label === "Cloud density statistics parameters",
    );
    assert.ok(row);
    const debt = f.adapter.retirementBytes;
    row.settled = true;
    row.failed();
    row.done();
    assert.equal(m.scalarBytes, 66592);
    assert.equal(f.adapter.retirementBytes, debt - (inert ? 32 : 0));
    f.adapter.destroy();
    f.baked.owner.destroy();
    f.drain();
    assert.equal(m.scalarBytes, 0);
    assert.equal(f.adapter.retirementBytes, 0);
  }
});

const adapterFile = gpu + "WebGPUCloudSpatialProxyRootAdapter.ts";
const planFile = gpu + "WebGPUCloudFormedNodePlan.ts";
const supportedCall =
  "cloudFormedNodeRequestSupported(capture.request, { domain })";
const earlyRelease =
  "      for (const cleanup of [\n        () => this.inputs.deactivate(),";
function replaceOnce(anchor, replacement) {
  return (s) => {
    assert.equal(s.split(anchor).length, 2, "mutant anchor occurs once");
    return s.replace(anchor, replacement);
  };
}

test("the formed route refuses before it acquires any input resource, and its inert control acquires them", async () => {
  const refusals = {
    "typed materials off": { options: { typed: false }, predicate: true },
    "non-globe frame": {
      tweak: (f) => {
        f.f.request.data[64] = 0;
      },
      predicate: true,
    },
    "no formed domain": {
      tweak: (f) => {
        f.f.request.options.cloudSpatialProxyFormedDomain = undefined;
      },
      predicate: false,
    },
  };
  for (const [name, refusal] of Object.entries(refusals)) {
    for (const inert of [false, true]) {
      const f = await fixture({
        ...refusal.options,
        mutations: inert
          ? { [adapterFile]: replaceOnce(supportedCall, "true") }
          : {},
      });
      refusal.tweak?.(f);
      const count = countAllocations(f);
      assert.equal(f.adapter.prepare(f.capture()), null, name);
      await settle();
      const acquires = inert && refusal.predicate;
      assert.equal(count.created > 0, acquires, name + " allocation");
      assert.equal(f.adapter.inputs.bytes > 0, acquires, name + " input bytes");
      assert.equal(reservedBytes(f) > 0, acquires, name + " work budget");
      assert.equal(f.adapter.moments.formedBytes, 0, name);
      f.adapter.destroy();
      f.baked.owner.destroy();
      f.drain();
      assert.equal(f.adapter.inputs.bytes, 0, name + " drained");
      assert.equal(reservedBytes(f), 0, name + " drained budget");
    }
  }
});

test("a formed request the plan refuses after acquisition releases the acquired inputs, and its inert control keeps them charged", async () => {
  for (const inert of [false, true]) {
    const f = await fixture({
      mutations: inert
        ? {
            [adapterFile]: replaceOnce(
              earlyRelease,
              "      for (const cleanup of [\n        () => undefined,",
            ),
          }
        : {},
    });
    // Rounds to the whole sky in f32: valid for the predicate, refused by the plan.
    f.f.request.options.cloudSpatialProxyFormedDomain = Object.freeze([
      0.5, 0, 0.99999999999, 0.99999999999,
    ]);
    const count = countAllocations(f);
    assert.equal(f.adapter.prepare(f.capture()), null);
    assert.ok(count.created > 0, "the route reached acquisition");
    assert.equal(f.adapter.moments.formedBytes, 0);
    f.drain();
    assert.equal(f.adapter.inputs.bytes > 0, inert, "inputs after the refusal");
    assert.equal(reservedBytes(f) > 0, inert, "work budget after the refusal");
    f.adapter.destroy();
    f.baked.owner.destroy();
    f.drain();
    assert.equal(f.adapter.inputs.bytes, 0);
    assert.equal(reservedBytes(f), 0);
  }
});

test("deactivate with no selected frame and no reader still releases the acquired inputs, and its inert control keeps them charged", async () => {
  for (const inert of [false, true]) {
    const f = await fixture({
      mutations: inert
        ? {
            [adapterFile]: replaceOnce(
              earlyRelease,
              "      for (const cleanup of [\n        () => undefined,",
            ),
          }
        : {},
    });
    const capture = f.capture();
    const owned = f.adapter.inputs.acquire(
      capture.request,
      f.f.source,
      f.context,
    );
    assert.ok(owned, "inputs acquired outside any selected frame");
    owned.release();
    assert.ok(f.adapter.inputs.bytes > 0);
    f.adapter.deactivate();
    f.drain();
    assert.equal(f.adapter.inputs.bytes > 0, inert, "inputs after deactivate");
    assert.equal(reservedBytes(f) > 0, inert, "work budget after deactivate");
    f.adapter.destroy();
    f.baked.owner.destroy();
    f.drain();
    assert.equal(f.adapter.inputs.bytes, 0);
    assert.equal(reservedBytes(f), 0);
  }
});

test("one predicate decides the plan's request refusals, and its inert control accepts a refused request", async () => {
  const supported = (a, request, domain) => ({
    predicate: a.cloudFormedNodeRequestSupported(request, { domain }),
    plan: a.captureCloudFormedNodePlan(request, { domain }) !== null,
  });
  const rows = [
    ["typed materials off", { options: { typed: false } }, false],
    [
      "non-globe frame",
      {
        tweak: (f) => {
          f.f.request.data[64] = 0;
        },
      },
      false,
    ],
    [
      "formation request",
      {
        tweak: (f) => {
          f.f.request.data[175] = 1;
        },
      },
      false,
    ],
    [
      "profile route",
      {
        tweak: (f) => {
          f.f.request.options.cloudSpatialProxyProfiles = true;
        },
        route: { profiles: true },
      },
      false,
    ],
    [
      "transition",
      {
        tweak: (f) => {
          f.f.request.inputs.transition = true;
        },
      },
      false,
    ],
    [
      "restricted window",
      {
        tweak: (f) => {
          f.f.request.data[68] = 0;
        },
      },
      false,
    ],
    ["supported request", {}, true],
  ];
  for (const inert of [false, true]) {
    for (const [name, row, expected] of rows) {
      const f = await fixture({
        ...row.options,
        mutations: inert
          ? {
              [planFile]: replaceOnce(
                "  return !(\n    !inputs.typedMaterials ||",
                "  return true || !(\n    !inputs.typedMaterials ||",
              ),
            }
          : {},
      });
      row.tweak?.(f);
      const domain = f.f.request.options.cloudSpatialProxyFormedDomain;
      const verdict = row.route
        ? {
            predicate: f.a.cloudFormedNodeRequestSupported(f.f.request, {
              domain,
              ...row.route,
            }),
          }
        : supported(f.a, f.f.request, domain);
      assert.equal(verdict.predicate, inert ? true : expected, name);
      if (!row.route && !inert) assert.equal(verdict.plan, expected, name);
      f.adapter.destroy();
      f.baked.owner.destroy();
      f.drain();
    }
  }
});

test.after(() => {
  if (process.env.CLOUD_R6_ROOT_CENSUS)
    fs.writeFileSync(
      path.resolve(process.env.CLOUD_R6_ROOT_CENSUS),
      JSON.stringify(census(), null, 2) + "\n",
    );
});
