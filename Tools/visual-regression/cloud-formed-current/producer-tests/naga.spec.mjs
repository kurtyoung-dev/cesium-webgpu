// @purpose Validates current formed cloud producer WGSL, complete reflection and exact buffer layouts with Naga.
// @status ACTIVE
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import {
  root,
  load,
  fixture,
  attachFormed,
  census,
} from "./cloud-spatial-proxy-formed-producer-support.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const api = await load();
const hash = (value) => createHash("sha256").update(value).digest("hex");
function readAsset(file) {
  const bytes = fs.readFileSync(file),
    row = {
      path: path.relative(root, file).replaceAll(path.sep, "/"),
      bytes: bytes.length,
      sha256: hash(bytes),
    };
  const previous = census.get(file);
  if (previous)
    assert.deepEqual(row, previous, "executed asset remains unchanged");
  census.set(file, row);
  return bytes;
}
const nagaDirectory = path.join(
  root,
  "packages/engine/Source/ThirdParty/naga-wasm",
);
readAsset(path.join(nagaDirectory, "naga_wasm.js"));
const naga = await import(
  pathToFileURL(path.join(nagaDirectory, "naga_wasm.js"))
);
naga.initSync({
  module: readAsset(path.join(nagaDirectory, "naga_wasm_bg.wasm")),
});
readAsset(fileURLToPath(import.meta.url));
readAsset(path.join(here, "cloud-spatial-proxy-formed-producer-support.mjs"));
const rows = [],
  controls = [];
function reflect(source) {
  return JSON.parse(naga.validate_wgsl(source));
}
function reflectedLayout(reflection, expected, entryPoint) {
  assert(
    Array.isArray(reflection.entryPoints) && reflection.entryPoints.length > 0,
    "nonempty actual entryPoints",
  );
  assert.deepEqual(reflection.entryPoints, [
    { name: entryPoint, stage: "compute" },
  ]);
  assert(
    Array.isArray(reflection.bindings) && reflection.bindings.length > 0,
    "nonempty actual resource reflection",
  );
  const keys = (list) => list.map((v) => v.group + ":" + v.binding).sort();
  assert.equal(
    new Set(keys(reflection.bindings)).size,
    reflection.bindings.length,
    "no reflected alias",
  );
  assert.deepEqual(
    keys(reflection.bindings),
    keys(expected),
    "all reflected bindings match explicit layout",
  );
  for (const actual of reflection.bindings) {
    const wanted = expected.find(
      (v) => v.group === actual.group && v.binding === actual.binding,
    );
    assert.equal(actual.name, wanted.name);
    switch (wanted.kind) {
      case "uniform":
        assert.equal(actual.kind, "uniform-buffer");
        assert.equal(actual.minBindingSize, wanted.entry.buffer.minBindingSize);
        break;
      case "storage":
        assert.equal(actual.kind, "storage-buffer");
        assert.equal(actual.access, "read");
        assert.equal(wanted.entry.buffer.type, "read-only-storage");
        if (actual.minBindingSize !== undefined)
          assert.equal(
            actual.minBindingSize,
            wanted.entry.buffer.minBindingSize,
          );
        break;
      case "texture":
        assert.equal(actual.kind, "texture");
        assert.equal(actual.viewDimension, wanted.entry.texture.viewDimension);
        assert.equal(actual.sampleType, "float");
        assert(
          ["float", "unfilterable-float"].includes(
            wanted.entry.texture.sampleType,
          ),
        );
        assert.equal(actual.multisampled, false);
        break;
      case "storageTexture":
        assert.equal(actual.kind, "storage-texture");
        assert.equal(
          actual.viewDimension,
          wanted.entry.storageTexture.viewDimension,
        );
        assert.equal(actual.access, "write");
        assert.equal(wanted.entry.storageTexture.access, "write-only");
        assert.equal(wanted.entry.storageTexture.format, "rgba32float");
        break;
      case "sampler":
        assert.equal(actual.kind, "sampler");
        assert.equal(actual.sampleType, wanted.entry.sampler.type);
        break;
      default:
        assert.fail("unknown explicit binding kind " + wanted.kind);
    }
  }
}
function formed(module, { wind = false, base = false } = {}) {
  const f = fixture(module, wind ? "wind" : "population");
  f.r.inputs.definesHi |= module.H.CLOUD_NOISE_BAKED_ONLY;
  if (base) f.r.inputs.definesHi |= module.H.CLOUD_MORPHOLOGY_BASE_ONLY;
  else {
    f.r.data[75] = 0.3;
    f.r.data[128] = 0.2;
    f.r.data[132] = 1;
    f.r.data[133] = 0.25;
    f.r.data[136] = 1;
    f.r.data[137] = 0.2;
    f.r.data[140] = 1;
    f.r.data[141] = 0.3;
    f.r.data[168] = 0.2;
  }
  const typed = attachFormed(module, f),
    program = module.cloudSpatialProxyProgramSources(f.r.inputs);
  assert(program);
  assert.equal(program.buildBytes, 48);
  assert(typed.plan.current());
  assert.equal(typed.plan.source.inputs.typedMaterials, true);
  assert.equal(typed.plan.source.inputs.populations, true);
  assert.equal(typed.plan.source.inputs.vertical, true);
  assert.equal(typed.plan.source.inputs.geographic, wind);
  const close = () => {
    try {
      f.p.destroy();
    } finally {
      typed.banks.destroy();
      f.ack();
    }
  };
  return { f, typed, program, close };
}
function record(recipe, kind, source, expected, reflection, extra = {}) {
  rows.push({
    recipe,
    kind,
    bytes: Buffer.byteLength(source),
    sha256: hash(source),
    entryPoints: reflection.entryPoints,
    bindings: reflection.bindings,
    explicitLayout: expected,
    ...extra,
  });
}
test("four actual typed population/vertical full-or-base and wind recipes validate Build48 and Domain32", () => {
  for (const wind of [false, true])
    for (const base of [false, true]) {
      const subject = formed(api, { wind, base }),
        { f, typed, program } = subject;
      try {
        const recipe =
          (wind ? "wind" : "population") + "-" + (base ? "base" : "full");
        const columns = reflect(program.source),
          mips = reflect(program.mipSource);
        reflectedLayout(
          columns,
          program.bindings,
          "cloudSpatialProxyBuildMain",
        );
        reflectedLayout(mips, program.mipBindings, "cloudSpatialProxyMipMain");
        assert.equal(
          columns.bindings.find((v) => v.name === "cloudSpatialProxyBuild")
            .minBindingSize,
          48,
        );
        assert.equal(
          mips.bindings.find((v) => v.name === "cloudFormedNodeMipDomain")
            .minBindingSize,
          32,
        );
        assert.equal(
          program.bindings.find((v) => v.name === "cloudFormedNodeWeights")
            .entry.buffer.minBindingSize,
          4,
          "runtime storage array explicit minimum",
        );
        assert.equal(
          program.mipBindings.find((v) => v.name === "proxyMipSource").entry
            .texture.sampleType,
          "unfilterable-float",
        );
        assert.equal(
          columns.bindings.some((v) => v.group === 0 && v.binding === 14),
          false,
          "no stationary LUT substitution",
        );
        assert.equal(
          columns.bindings.some((v) => v.group === 0 && v.binding === 15),
          wind,
        );
        const meta = {
          definesHi: f.r.inputs.definesHi,
          definesExt: f.r.inputs.definesExt,
          domain: typed.plan.domain,
          heightSamples: typed.plan.source.heightSamples,
          tileColumns: typed.plan.tileColumns,
          maximumDetailedCalls: typed.plan.maximumDetailedCalls,
        };
        record(
          recipe,
          "columns",
          program.source,
          program.bindings,
          columns,
          meta,
        );
        record(
          recipe,
          "mips",
          program.mipSource,
          program.mipBindings,
          mips,
          meta,
        );
      } finally {
        subject.close();
      }
    }
  assert.equal(rows.filter((v) => v.kind === "columns").length, 4);
  assert.equal(rows.filter((v) => v.kind === "mips").length, 4);
  assert.equal(
    new Set(rows.filter((v) => v.kind === "columns").map((v) => v.sha256)).size,
    4,
    "four distinct selected column modules",
  );
});
test("five ordinary current recipes still validate exact reflected layouts and Build32", () => {
  for (const variant of ["base", "typed", "population", "wind", "joint"]) {
    const f = fixture(api, variant);
    try {
      const program = api.cloudSpatialProxyProgramSources(f.r.inputs);
      assert(program);
      assert.equal(program.buildBytes, 32);
      for (const [kind, source, expected, entryPoint] of [
        [
          "columns",
          program.source,
          program.bindings,
          "cloudSpatialProxyBuildMain",
        ],
        [
          "mips",
          program.mipSource,
          program.mipBindings,
          "cloudSpatialProxyMipMain",
        ],
      ]) {
        const reflection = reflect(source);
        reflectedLayout(reflection, expected, entryPoint);
        if (kind === "columns")
          assert.equal(
            reflection.bindings.find((v) => v.name === "cloudSpatialProxyBuild")
              .minBindingSize,
            32,
          );
        assert.equal(
          reflection.bindings.some(
            (v) =>
              v.name === "cloudFormedNodeWeights" ||
              v.name === "cloudFormedNodeMipDomain",
          ),
          false,
        );
        record("ordinary-" + variant, kind, source, expected, reflection);
      }
    } finally {
      f.p.destroy();
      f.ack();
    }
  }
});
test("actual Naga rejection and reflection controls reject bad type, entry, missing bindings and undersized layouts", () => {
  const subject = formed(api),
    { program } = subject;
  try {
    const build = reflect(program.source),
      mips = reflect(program.mipSource);
    const wrongEntry = program.source.replace(
      "fn cloudSpatialProxyBuildMain(",
      "fn r6WrongBuildMain(",
    );
    assert.notEqual(wrongEntry, program.source);
    assert.throws(
      () =>
        reflectedLayout(
          reflect(wrongEntry),
          program.bindings,
          "cloudSpatialProxyBuildMain",
        ),
      { name: "AssertionError" },
    );
    controls.push("actual renamed compute entry is rejected");
    const badType = program.source.replace(
      "tile: vec4<u32>",
      "tile: vec4<f32>",
    );
    assert.notEqual(badType, program.source);
    assert.throws(() => reflect(badType));
    controls.push("actual ill-typed tile module is rejected by Naga");
    assert.throws(
      () =>
        reflectedLayout(
          { ...build, bindings: [] },
          program.bindings,
          "cloudSpatialProxyBuildMain",
        ),
      { name: "AssertionError" },
    );
    controls.push("empty reflected bindings rejected");
    assert.throws(
      () =>
        reflectedLayout(
          { ...build, entryPoints: [] },
          program.bindings,
          "cloudSpatialProxyBuildMain",
        ),
      { name: "AssertionError" },
    );
    controls.push("empty reflected entries rejected");
    for (const [reflection, expected, name, minimum, entry] of [
      [
        build,
        program.bindings,
        "cloudSpatialProxyBuild",
        32,
        "cloudSpatialProxyBuildMain",
      ],
      [
        mips,
        program.mipBindings,
        "cloudFormedNodeMipDomain",
        16,
        "cloudSpatialProxyMipMain",
      ],
    ]) {
      const mutated = structuredClone(expected);
      mutated.find((v) => v.name === name).entry.buffer.minBindingSize =
        minimum;
      assert.throws(() => reflectedLayout(reflection, mutated, entry), {
        name: "AssertionError",
      });
      controls.push("undersized " + name + " explicit layout rejected");
    }
  } finally {
    subject.close();
  }
});
async function fullLaw(module) {
  const full = formed(module),
    base = formed(module, { base: true });
  try {
    const a = reflect(full.program.source),
      b = reflect(base.program.source);
    reflectedLayout(a, full.program.bindings, "cloudSpatialProxyBuildMain");
    reflectedLayout(b, base.program.bindings, "cloudSpatialProxyBuildMain");
    assert.notEqual(
      hash(full.program.source),
      hash(base.program.source),
      "requested full law cannot be forced BASE",
    );
    assert(full.program.source.length > base.program.source.length);
  } finally {
    full.close();
    base.close();
  }
}
test("executed forced-BASE assembler mutation fails the same validated full-law oracle", async () => {
  await fullLaw(api);
  const mutant = await load({
    file: "WebGPUCloudFormedNodeProgram.ts",
    before:
      "const flags = inputs.definesHi | ShaderDefineHi.CLOUD_NOISE_BAKED_ONLY;",
    after:
      "const flags = inputs.definesHi | ShaderDefineHi.CLOUD_NOISE_BAKED_ONLY | ShaderDefineHi.CLOUD_MORPHOLOGY_BASE_ONLY;",
  });
  await assert.rejects(() => fullLaw(mutant), { name: "AssertionError" });
  controls.push("executed forced-BASE assembler rejected");
});
test.after(() => {
  const selected = process.env.CLOUD_R6_CURRENT_NAGA_RESULTS;
  if (!selected) return;
  const out = path.resolve(root, selected);
  fs.mkdirSync(out, { recursive: true });
  const counts = {
    formedRecipes: 4,
    formedKernels: 8,
    ordinaryRecipes: 5,
    ordinaryKernels: 10,
    controls: controls.length,
  };
  fs.writeFileSync(
    path.join(out, "naga-report.json"),
    JSON.stringify(
      { schema: 1, node: process.version, counts, rows, controls },
      null,
      2,
    ) + "\n",
  );
  fs.writeFileSync(
    path.join(out, "executed-dependencies.json"),
    JSON.stringify(
      [...census.values()].sort((a, b) => a.path.localeCompare(b.path)),
      null,
      2,
    ) + "\n",
  );
});
