// @purpose Executes current regional policy, exact-source composition and per-view query ownership.
// @status ACTIVE
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import {
  engine,
  fixture,
  attachFormed,
  outputBoundary,
  reader,
  encoderOwner,
  installGpuConstants,
  gpu,
  census,
} from "./support.mjs";
installGpuConstants();
const api = engine();
const pinnedOrdinary = JSON.parse(
  fs.readFileSync(
    new URL("./ordinary-current219-hashes.json", import.meta.url),
    "utf8",
  ),
);
// Pre-D2 detailed Source pins the selected recipe, while disabled families may
// add raw composition text without changing that recipe.
const pinnedGenericInput = JSON.parse(
  fs.readFileSync(
    new URL(
      "../../cloud-realized-preview/fixtures/ordinary-hashes.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
function assertPinnedGenericInput(subject, request, variant) {
  const { source, definesHi, definesExt } = request.inputs;
  const rows = pinnedGenericInput.rows.filter(
    (row) => row.hi === definesHi && row.ext === definesExt,
  );
  assert.equal(rows.length, 1, variant + " exact before-derived input recipe");
  const selected = subject
    .load(gpu + "WebGPUShaderPreprocessor.ts")
    .preprocess(source, 0, definesHi, definesExt);
  assert.equal(
    digest(selected),
    rows[0].sha256,
    variant + " selected detailed input source",
  );
}
function canonical(value) {
  return Array.isArray(value)
    ? value.map(canonical)
    : value && typeof value === "object"
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, canonical(value[key])]),
        )
      : value;
}
function digest(value) {
  return createHash("sha256")
    .update(
      typeof value === "string" ? value : JSON.stringify(canonical(value)),
    )
    .digest("hex");
}
test("ordinary population and wind outputs match independently pinned actual current219 hashes", async () => {
  for (const variant of ["population", "wind"]) {
    const f = await fixture(api, variant),
      policy = api.cloudSpatialProxyConsumerPolicy(f.r),
      program = api.cloudSpatialProxyConsumerProgram(f.r),
      expected = pinnedOrdinary.recipes[variant];
    assert.ok(policy && program, variant);
    assert.equal(digest(policy), expected.policy, variant + " policy");
    assert.equal(
      digest(program),
      expected.program,
      variant + " complete program/layout",
    );
    assert.equal(digest(program.source), expected.source, variant + " source");
    assertPinnedGenericInput(api, f.r, variant);
    f.p.destroy();
    f.ack();
  }
});
test("ordinary query and consumer source remain exact when formed mode is OFF", async () => {
  const f = await fixture(api, "population"),
    base = engine({ base: true });
  assert.deepEqual(
    api.cloudSpatialProxyConsumerPolicy(f.r),
    base.cloudSpatialProxyConsumerPolicy(f.r),
  );
  assert.equal(
    api.cloudSpatialProxyConsumerSource(f.r.inputs.source),
    base.cloudSpatialProxyConsumerSource(f.r.inputs.source),
  );
  assert.deepEqual(
    api.cloudSpatialProxyConsumerProgram(f.r),
    base.cloudSpatialProxyConsumerProgram(f.r),
  );
  const a = new Float32Array(12).fill(31),
    b = a.slice();
  api.writeCloudSpatialProxyQuery(a, true, f.r.options, 8, 128);
  base.writeCloudSpatialProxyQuery(b, true, f.r.options, 8, 128);
  assert.deepEqual(a, b);
  assert.deepEqual([...a.slice(8)], [0, 0, 0, 0]);
  f.p.destroy();
  f.ack();
});
test("actual formed recipe selects regional source and explicit48B domain without changing source masks", async () => {
  const f = await fixture(api),
    typed = attachFormed(api, f),
    before = [f.r.inputs.definesHi, f.r.inputs.definesExt];
  const policy = api.cloudSpatialProxyConsumerPolicy(f.r);
  assert.equal(policy.formedMoments, true);
  assert.equal(policy.kind, "population");
  assert.deepEqual([policy.sourceDefinesHi, policy.sourceDefinesExt], before);
  const data = new Float32Array(12);
  api.writeCloudSpatialProxyQuery(
    data,
    true,
    policy.options,
    8,
    128,
    policy.domain,
  );
  assert.equal(data.byteLength, 48);
  assert.deepEqual([...data.slice(8)], [...typed.domain]);
  const ordinary = api.cloudSpatialProxyConsumerSource(f.r.inputs.source),
    formed = api.cloudSpatialProxyConsumerSource(f.r.inputs.source, true);
  assert.notEqual(formed, ordinary);
  assert.ok(formed.includes("fn cloudSpatialProxyForRayGlobal("));
  const program = api.cloudSpatialProxyConsumerProgram(f.r);
  assert.ok(program);
  assert.equal(program.definesExt, before[1]);
  assert.equal(
    program.bindings.find((x) => x.binding === 28).entry.buffer.minBindingSize,
    48,
  );
  assert.throws(
    () =>
      api.writeCloudSpatialProxyQuery(
        new Float32Array(12),
        true,
        policy.options,
        8,
        128,
      ),
    /representation/,
  );
  assert.throws(
    () =>
      api.writeCloudSpatialProxyQuery(
        new Float32Array(12),
        true,
        { cloudSpatialHlod: true },
        8,
        128,
        typed.domain,
      ),
    /representation/,
  );
  typed.owner.destroy();
  f.p.destroy();
  f.ack();
});
test("missing/stale/mismatched formed representation and unsupported direct modes keep fallback", async () => {
  const f = await fixture(api);
  f.r.options.cloudSpatialProxyFormedMoments = true;
  f.r.options.cloudSpatialProxyFormedDomain = [0.92, 0.24, 0.12, 0.1];
  assert.equal(api.cloudSpatialProxyConsumerPolicy(f.r), null);
  const typed = attachFormed(api, f);
  assert.ok(api.cloudSpatialProxyConsumerPolicy(f.r));
  f.r.options.cloudSpatialProxyFormedMoments = false;
  assert.equal(api.cloudSpatialProxyConsumerPolicy(f.r), null);
  f.r.options.cloudSpatialProxyFormedMoments = true;
  f.r.options.cloudSpatialProxyFormedDomain = [0.1, 0.24, 0.12, 0.1];
  assert.equal(api.cloudSpatialProxyConsumerPolicy(f.r), null);
  f.r.options.cloudSpatialProxyFormedDomain = typed.rawDomain;
  for (const k of [
    "cloudSpatialProxyProfiles",
    "cloudSpatialProxyResidency",
    "cloudSpatialProxyPages",
    "cloudSpatialProxyLevels",
    "cloudSpatialProxyGlobalCoverage",
  ]) {
    f.r.options[k] = true;
    assert.equal(api.cloudSpatialProxyConsumerPolicy(f.r), null, k);
    delete f.r.options[k];
  }
  typed.owner.deactivate();
  assert.equal(api.cloudSpatialProxyConsumerPolicy(f.r), null);
  typed.owner.destroy();
  f.p.destroy();
  f.ack();
});
test("View binds typed formed metadata with distinct immutable queries and exact encoder holds", async () => {
  const f = await fixture(api),
    typed = attachFormed(api, f),
    out = outputBoundary(api, f),
    a = reader(api, f),
    b = reader(api, f),
    ao = encoderOwner(),
    bo = encoderOwner();
  const ab = a.view.binding(ao, ao.encoder, f.r, f.gpu),
    bb = b.view.binding(bo, bo.encoder, f.r, f.gpu);
  assert.ok(ab && bb);
  assert.equal(ab.view, bb.view);
  assert.notEqual(ab.uniform, bb.uniform);
  assert.equal(out.encoderReferences, 2);
  assert.equal(a.view.bytes, 48);
  assert.equal(b.view.bytes, 48);
  const upload = f.d.uploads.find((x) => x.buffer === ab.uniform);
  assert.deepEqual(
    [...new Float32Array(upload.bytes.buffer).slice(8)],
    [...typed.domain],
  );
  a.view.destroy();
  assert.equal(
    a.retired.length,
    0,
    "encoded query not scheduled before own submit disposition",
  );
  assert.equal(a.view.bytes, 48);
  ao.settle(false);
  assert.equal(out.encoderReferences, 1);
  assert.equal(a.retired.length, 1);
  a.ack();
  assert.equal(a.view.bytes, 0);
  assert.equal(b.view.ready, true);
  b.view.destroy();
  bo.settle();
  bo.settle(false);
  b.ack();
  assert.equal(out.encoderReferences, 0);
  assert.equal(out.references, 0);
  typed.owner.destroy();
  f.p.destroy();
  f.ack();
});
test("View rejects same-shaped local data without matching representation/domain/plan", async () => {
  const f = await fixture(api),
    typed = attachFormed(api, f),
    out = outputBoundary(api, f),
    a = reader(api, f);
  assert.equal(a.view.prepare(f.r, f.gpu), true);
  assert.equal(a.view.ready, true);
  const original = out.source.inputs.formedMoments;
  // The controlled external publication boundary cannot claim the wrong plan dimensions.
  const broken = {
    ...original,
    plan: { ...original.plan, source: { ...original.plan.source, width: 256 } },
  };
  const source = {
    ...out.source,
    inputs: { ...out.source.inputs, formedMoments: broken },
  };
  f.p.acquire = () => ({
    view: {},
    texture: out.texture,
    source,
    levels: 8,
    index: 0,
    current: () => true,
    release() {},
    retainForEncoder() {
      return false;
    },
  });
  a.view.destroy();
  const b = reader(api, f);
  assert.equal(b.view.prepare(f.r, f.gpu), false);
  assert.equal(b.view.bytes, 0);
  b.view.destroy();
  a.ack();
  b.ack();
  typed.owner.destroy();
  f.p.destroy();
  f.ack();
});
test("actual View exact-encoder admission rejects refusal, early settlement and wrong encoder", async () => {
  for (const mode of ["reject", "early"]) {
    const f = await fixture(api),
      typed = attachFormed(api, f),
      out = outputBoundary(api, f),
      r = reader(api, f),
      o = encoderOwner(mode);
    assert.equal(r.view.binding(o, o.encoder, f.r, f.gpu), null, mode);
    assert.equal(out.encoderReferences, 0);
    r.view.destroy();
    r.ack();
    typed.owner.destroy();
    f.p.destroy();
    f.ack();
  }
  const f = await fixture(api),
    typed = attachFormed(api, f),
    out = outputBoundary(api, f),
    r = reader(api, f),
    o = encoderOwner();
  const acquire = f.p.acquire;
  f.p.acquire = () => {
    const p = acquire();
    return {
      ...p,
      retainForEncoder(admission) {
        return admission.enqueueAfterCommandEncoderSubmit({}, () => {});
      },
    };
  };
  assert.equal(r.view.binding(o, o.encoder, f.r, f.gpu), null);
  assert.equal(o.callbacks.length, 0);
  assert.equal(out.encoderReferences, 0);
  r.view.destroy();
  r.ack();
  typed.owner.destroy();
  f.p.destroy();
  f.ack();
});
test("executed consumer guard mutants expose wrong acceptance or erase the supported path", async () => {
  const q = gpu + "WebGPUCloudSpatialProxyQuery.ts";
  const broken = engine({
    mutations: {
      [q]: (s) =>
        s.replace(/if\s*\(\s*formed\s*&&\s*\(/, "if (false && formed && ("),
    },
  });
  const f = await fixture(broken),
    typed = attachFormed(broken, f);
  f.r.options.cloudSpatialProxyFormedDomain = [0.1, 0.24, 0.12, 0.1];
  assert.ok(
    broken.cloudSpatialProxyConsumerPolicy(f.r),
    "inert domain/publication guard accepts wrong source",
  );
  const cp = gpu + "WebGPUCloudSpatialProxyConsumerProgram.ts";
  const forced = engine({
    mutations: {
      [cp]: (s) =>
        s.replace(
          "if (!formed) {\n    return composed;\n  }",
          "if (false && !formed) {\n    return composed;\n  }",
        ),
    },
  });
  const normal = await fixture(api, "population");
  assert.notEqual(
    forced.cloudSpatialProxyConsumerSource(normal.r.inputs.source),
    api.cloudSpatialProxyConsumerSource(normal.r.inputs.source),
    "inert mode branch changes OFF source",
  );
  assert.notEqual(
    digest(forced.cloudSpatialProxyConsumerSource(normal.r.inputs.source)),
    pinnedOrdinary.recipes.population.source,
    "inert mode branch also fails independent historical source pin",
  );
  typed.owner.destroy();
  f.p.destroy();
  f.ack();
  normal.p.destroy();
  normal.ack();
});

test("formed physical guard inertness admits a mismatched plan that the actual View rejects", async () => {
  const viewPath = gpu + "WebGPUCloudSpatialProxyView.ts";
  const broken = engine({
    mutations: {
      [viewPath]: (s) =>
        s.replace(/if\s*\(\s*formed\s*&&\s*\(/, "if (false && formed && ("),
    },
  });
  const f = await fixture(broken),
    typed = attachFormed(broken, f),
    out = outputBoundary(broken, f);
  const original = out.source.inputs.formedMoments;
  const wrong = {
    ...original,
    plan: { ...original.plan, source: { ...original.plan.source, width: 256 } },
  };
  const source = {
    ...out.source,
    inputs: { ...out.source.inputs, formedMoments: wrong },
  };
  f.p.acquire = () => ({
    view: {},
    texture: out.texture,
    source,
    levels: 8,
    index: 0,
    current: () => true,
    release() {},
    retainForEncoder() {
      return false;
    },
  });
  const r = reader(broken, f);
  assert.equal(
    r.view.prepare(f.r, f.gpu),
    true,
    "inert physical plan join admits wrong dimensions",
  );
  r.view.destroy();
  r.ack();
  typed.owner.destroy();
  f.p.destroy();
  f.ack();
});

test("ordinary detailed input pins reject active changes and an inert actual preprocessor", async () => {
  const f = await fixture(api, "population");
  const active = "let v = 1.0 - (lat - b.y) / b.w;";
  assert.equal(
    f.r.inputs.source.split(active).length - 1,
    1,
    "actual generic weather coordinate site",
  );
  const changed = {
    ...f.r,
    inputs: {
      ...f.r.inputs,
      source: f.r.inputs.source.replace(active, "let v = 0.0;"),
    },
  };
  assert.throws(
    () => assertPinnedGenericInput(api, changed, "active generic mutant"),
    /selected detailed input source/,
  );
  const p = gpu + "WebGPUShaderPreprocessor.ts";
  const inert = engine({
    mutations: {
      [p]: (source) => {
        const site = 'const result = output.join("\\n");';
        assert.equal(
          source.split(site).length - 1,
          1,
          "actual preprocessor return site",
        );
        return source.replace(site, "const result = source;");
      },
    },
  });
  assert.throws(
    () => assertPinnedGenericInput(inert, f.r, "inert preprocessor"),
    /selected detailed input source/,
  );
  const inactive = "fn highPrecisionEnabled() -> bool {\n  return true;";
  assert.equal(
    f.r.inputs.source.split(inactive).length - 1,
    1,
    "actual disabled realized-preview function",
  );
  const disabled = {
    ...f.r,
    inputs: {
      ...f.r.inputs,
      source: f.r.inputs.source.replace(
        inactive,
        "fn highPrecisionEnabled() -> bool {\n  return false;",
      ),
    },
  };
  assertPinnedGenericInput(api, disabled, "disabled preview branch");
  f.p.destroy();
  f.ack();
});

test.after(() => {
  if (process.env.CLOUD_FORMED_CONSUMER_CENSUS)
    fs.writeFileSync(
      path.resolve(process.env.CLOUD_FORMED_CONSUMER_CENSUS),
      JSON.stringify(census(), null, 2) + "\n",
    );
});
