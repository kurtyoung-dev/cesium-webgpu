// @purpose Verifies bounded cloud proxy publication, source cancellation and encoder-owned resource leases.
// @status ACTIVE
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import crypto from "node:crypto";
import {
  composeRendererTemplate,
  readEngineShader,
} from "./lib/engine-shader-source.mjs";
import {
  compileFunction,
  stripComments,
  vec4,
  laneValues,
} from "./lib/wgsl-mini-eval.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const shaderRoot = path.join(
  root,
  "packages/engine/Source/Shaders/WebGPU/Compute",
);
const captureArtifacts = false;
let capturedDependencies = false;
const source = path.join(root, "packages/engine/Source/Renderer/WebGPU"),
  base = path.join(root, "packages/engine/Source/Renderer/WebGPU");
const current = path.join(root, "packages/engine/Source/Renderer/WebGPU");
const commands = path.join(root, "packages/engine/Source/Renderer/WebGPU");
const registryProposal = path.join(here, "WebGPUShaderDefines.proposed.ts");
const marchInputs = [];
const march = composeRendererTemplate(
  "Renderer/WebGPU/WebGPUProceduralCloudRenderer.ts",
  "PROCEDURAL_CLOUDS_SOURCE",
  (relative) => {
    const absolute = path.join(root, "packages/engine/Source", relative);
    const bytes = fs.readFileSync(absolute);
    marchInputs.push({
      path: path.relative(root, absolute),
      bytes: bytes.length,
      sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
    });
    return bytes.toString("utf8");
  },
);

async function load(mutate = (text) => text) {
  const result = await build({
    stdin: {
      resolveDir: source,
      contents:
        'export * from "./WebGPUCloudSpatialProxy.ts"; export * from "./WebGPUCloudSpatialProxyProgram.ts";' +
        'export {ShaderDefineHi as H,ShaderDefineExt as E} from "./WebGPUShaderDefines.js";' +
        'export {beginCloudCommandFrame,getCloudCommandStatistics} from "./WebGPUCloudCommandLedger.js";' +
        'export {getWebGPUShaderModuleCensus} from "./WebGPUShaderModuleCache.js";' +
        'export {cloudWeatherMaterialBytes} from "./WebGPUCloudWeatherMaterial.js";' +
        'export {CLOUD_QF_NOISE_BAKED,CLOUD_QF_HIGH_PRECISION,CLOUD_QF_PLANET_DENSITY,CLOUD_QF_MULTI_DECK} from "./WebGPUCloudTierPresets.js";',
    },
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
    metafile: true,
    plugins: [
      {
        name: "staged-real-source",
        setup(b) {
          b.onResolve({ filter: /\.js$/ }, (args) => {
            if (
              args.path.endsWith("WebGPUShaderDefines.js") &&
              captureArtifacts
            )
              return { path: registryProposal };
            if (args.path.includes("Shaders/")) {
              const name = path.basename(args.path, ".js") + ".wgsl";
              const staged = path.join(shaderRoot, name);
              const target = fs.existsSync(staged)
                ? staged
                : path
                    .resolve(path.dirname(args.importer), args.path)
                    .replace(/\.js$/, ".wgsl");
              return { path: target, namespace: "wgsl-source" };
            }
            if (
              args.importer &&
              args.importer !== "<stdin>" &&
              ![source, base, commands].some((dir) =>
                args.importer.startsWith(dir),
              )
            )
              return;
            const name = path.basename(args.path, ".js") + ".ts";
            for (const dir of [source, base, commands]) {
              if (
                args.path.startsWith("./") &&
                fs.existsSync(path.join(dir, name))
              )
                return { path: path.join(dir, name) };
            }
            const target = path.resolve(current, args.path),
              ts = target.replace(/\.js$/, ".ts");
            return { path: fs.existsSync(ts) ? ts : target };
          });
          b.onLoad({ filter: /.*/, namespace: "wgsl-source" }, (args) => ({
            contents: `export default ${JSON.stringify(fs.readFileSync(args.path, "utf8"))};`,
            loader: "js",
          }));
          b.onLoad({ filter: /\.ts$/ }, (args) => ({
            contents: mutate(
              fs.readFileSync(args.path, "utf8"),
              path.basename(args.path),
            ),
            loader: "ts",
          }));
        },
      },
    ],
  });
  if (captureArtifacts && !capturedDependencies) {
    capturedDependencies = true;
    const files = Object.keys(result.metafile.inputs)
      .filter((name) => name !== "<stdin>")
      .map((name) => {
        const absolute = path.resolve(name.replace(/^wgsl-source:/, "")),
          bytes = fs.readFileSync(absolute);
        return {
          path: path.relative(root, absolute),
          bytes: bytes.length,
          sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
        };
      });
    fs.writeFileSync(
      path.join(here, "tested-dependencies.json"),
      JSON.stringify([...marchInputs, ...files], null, 2),
    );
  }
  return import(
    `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`
  );
}
globalThis.GPUShaderStage = { COMPUTE: 4 };
globalThis.GPUBufferUsage = { UNIFORM: 1, COPY_DST: 2 };
globalThis.GPUTextureUsage = {
  TEXTURE_BINDING: 1,
  STORAGE_BINDING: 2,
  COPY_SRC: 4,
};
const api = await load();
const tick = () => new Promise((resolve) => setImmediate(resolve));

function device() {
  const native = [],
    submits = [],
    uploads = [],
    dispatches = [];
  let creates = 0;
  const d = {
    native,
    submits,
    uploads,
    dispatches,
    failCreate: -1,
    failSubmit: false,
    failDispatch: false,
    limits: {
      maxTextureDimension2D: 8192,
      maxTextureArrayLayers: 256,
      maxUniformBufferBindingSize: 65536,
      maxBufferSize: 2 ** 28,
      maxStorageBufferBindingSize: 2 ** 27,
      maxSampledTexturesPerShaderStage: 16,
      maxStorageBuffersPerShaderStage: 8,
      maxStorageTexturesPerShaderStage: 4,
      maxUniformBuffersPerShaderStage: 12,
      maxSamplersPerShaderStage: 16,
    },
    createBuffer(desc) {
      return create(desc);
    },
    createTexture(desc) {
      const resource = create(desc);
      resource.createView = (options) => ({ texture: resource, ...options });
      return resource;
    },
    createBindGroupLayout(desc) {
      return desc;
    },
    createPipelineLayout(desc) {
      return desc;
    },
    createShaderModule(desc) {
      return desc;
    },
    async createComputePipelineAsync(desc) {
      return desc;
    },
    createBindGroup(desc) {
      const wanted = desc.layout.entries
        .map((e) => e.binding)
        .sort((a, b) => a - b);
      assert.deepEqual(
        desc.entries.map((e) => e.binding).sort((a, b) => a - b),
        wanted,
      );
      return desc;
    },
    createCommandEncoder() {
      const passes = [];
      return {
        beginComputePass(desc) {
          const pass = {
            desc,
            pipeline: null,
            groups: [],
            setPipeline(p) {
              pass.pipeline = p;
            },
            setBindGroup(i, g) {
              pass.groups[i] = g;
            },
            dispatchWorkgroups(...count) {
              if (d.failDispatch) throw new Error("dispatch failed");
              dispatches.push({ count, pass });
            },
            end() {},
          };
          passes.push(pass);
          return pass;
        },
        finish() {
          return { passes };
        },
      };
    },
    queue: {
      writeBuffer(buffer, offset, bytes) {
        uploads.push({
          buffer,
          offset,
          bytes: new Uint8Array(
            bytes.buffer,
            bytes.byteOffset,
            bytes.byteLength,
          ).slice(),
        });
      },
      submit(buffers) {
        if (d.failSubmit) throw new Error("submit failed");
        submits.push(...buffers);
      },
    },
  };
  function create(desc) {
    if (++creates === d.failCreate) throw new Error("allocation failed");
    const value = {
      ...desc,
      destroyed: 0,
      destroy() {
        value.destroyed++;
      },
    };
    native.push(value);
    return value;
  }
  return d;
}
function fixture(module = api, variant = "base") {
  const d = device(),
    data = new Float32Array(196);
  data[40] = 1500;
  data[41] = 12000;
  data[42] = 6378137;
  data[62] = 6356752;
  data[43] = 0.5;
  data[46] = 1;
  data[64] = 1;
  data[65] = 1;
  data[96] = 1;
  data.set([-Math.PI, -Math.PI / 2, Math.PI * 2, Math.PI], 68);
  data[74] =
    module.CLOUD_QF_NOISE_BAKED |
    module.CLOUD_QF_HIGH_PRECISION |
    module.CLOUD_QF_PLANET_DENSITY;
  const publication = {
    width: 2,
    height: 1,
    contentVersion: 1,
    bytes: new Uint8Array(8),
  };
  const r = {
    data,
    wind: [0, 0, 0],
    options: {
      cloudSpatialHlod: true,
      cloudSpatialProxyWidth: 128,
      cloudSpatialProxyRowsPerFrame: 16,
    },
    inputs: {
      device: d,
      resourceGeneration: 1,
      source: march,
      definesHi: 0,
      definesExt: 0,
      sampledTextures: 14,
      storageBuffers: 4,
      shape: {},
      detail: {},
      noiseSampler: {},
      shapeKey: {},
      detailKey: {},
      noiseGeneration: 1,
      weather: {},
      weatherSampler: {},
      publication,
      materialGeneration: 1,
      typedMaterials: false,
      populations: false,
      vertical: false,
      geographic: false,
      transition: false,
      current: () => true,
    },
  };
  let references = 0,
    nativeCurrent = true;
  const gpu = {
    retain() {
      references++;
      let done = false;
      return () => {
        if (!done) {
          done = true;
          references--;
        }
      };
    },
    current: () => nativeCurrent,
  };
  if (variant !== "base") {
    r.inputs.typedMaterials = true;
    r.inputs.materialBuffer = { size: 160 };
    r.inputs.definesExt = module.E.CLOUD_WEATHER_MATERIAL;
    publication.material = { width: 2, height: 1, bytes: new Uint8Array(24) };
  }
  if (variant === "population" || variant === "wind") {
    r.inputs.populations = true;
    r.inputs.vertical = true;
    r.inputs.definesHi |=
      module.H.CLOUD_WEATHER_POPULATIONS | module.H.CLOUD_WEATHER_VERTICAL;
    publication.vertical = {
      bytes: new Uint8Array(8),
      minimumBase: 1500,
      maximumTop: 12000,
    };
    publication.layers = {
      bytes: new Uint8Array(72),
      bounds: [{ minimumBase: 1500, maximumTop: 12000 }, undefined, undefined],
      materials: [publication.material, undefined, undefined],
    };
  }
  if (variant === "wind") {
    r.inputs.geographic = true;
    r.inputs.definesHi |= module.H.CLOUD_GEOGRAPHIC_WIND;
    data[177] = 1;
    publication.flow = {
      width: 8,
      height: 4,
      timeMs: 0,
      epochTimeMs: 0,
      displacement: new Float32Array(128),
      velocity: new Float32Array(128),
    };
    gpu.flow = { size: 16 + 34 * 32 };
  }
  if (variant === "joint") {
    r.options.cloudSpatialProxyJointDecks = true;
    r.inputs.definesHi |= module.H.CLOUD_JOINT_SPATIAL_PROXY;
    data[74] |= module.CLOUD_QF_MULTI_DECK;
  }
  if (r.inputs.typedMaterials)
    r.inputs.materialBuffer.size = module.cloudWeatherMaterialBytes(
      publication,
      undefined,
      r.inputs.populations,
    );
  const pending = [],
    p = new module.CloudSpatialProxy(d, (resource, success, failed) =>
      pending.push({ resource, success, failed }),
    );
  const scope = {},
    context = {};
  const step = (number) => {
    module.beginCloudCommandFrame(context, number);
    return p.prepare(r, gpu, { scope, number }, context);
  };
  const ack = () => {
    for (const value of pending.splice(0)) {
      value.resource.destroy();
      value.success();
    }
  };
  return {
    d,
    r,
    gpu,
    p,
    scope,
    context,
    step,
    ack,
    pending,
    get references() {
      return references;
    },
    stale() {
      nativeCurrent = false;
    },
  };
}
async function finish(f) {
  f.step(0);
  await tick();
  await tick();
  for (let i = 1; i < 40; i++) {
    if (f.step(i)) return i;
    await tick();
  }
  assert.fail(`producer did not publish: ${f.p.error}`);
}

test("real assembled basic, typed, population and wind modules validate with Naga reflection matching explicit layouts", async () => {
  const directory = path.join(
    root,
    "packages/engine/Source/ThirdParty/naga-wasm",
  );
  const naga = await import(
    new URL(`file:///${directory.replaceAll("\\", "/")}/naga_wasm.js`)
  );
  await naga.default({
    module_or_path: fs.readFileSync(path.join(directory, "naga_wasm_bg.wasm")),
  });
  for (const variant of ["base", "typed", "population", "wind", "joint"]) {
    const f = fixture(api, variant),
      program = api.cloudSpatialProxyProgramSources(f.r.inputs);
    assert.ok(program);
    for (const [text, expected] of [
      [program.source, program.bindings],
      [program.mipSource, program.mipBindings],
    ]) {
      const reflection = JSON.parse(naga.validate_wgsl(text));
      if (captureArtifacts)
        fs.writeFileSync(
          path.join(
            here,
            `naga-${variant}-${text === program.source ? "columns" : "mips"}.json`,
          ),
          JSON.stringify(reflection, null, 2),
        );
      const actual = reflection.bindings
        .map((v) => `${v.group}:${v.binding}`)
        .sort();
      assert.deepEqual(
        actual,
        expected.map((v) => `${v.group}:${v.binding}`).sort(),
      );
      for (const value of reflection.bindings) {
        const layout = expected.find(
          (v) => v.group === value.group && v.binding === value.binding,
        );
        if (value.minBindingSize !== undefined)
          assert.equal(
            layout.entry.buffer.minBindingSize,
            value.minBindingSize,
          );
      }
    }
    f.p.destroy();
    f.ack();
  }
});

function assertColumnMoments(text) {
  const moment = compileFunction(
    stripComments(text),
    "cloudSpatialProxyMoment",
    {},
  );
  for (const density of [0, 0.1, 1, 2]) {
    const actual = laneValues(moment(density));
    const expected = [density, density ** 2, density ** 3, Number(density > 0)];
    assert.ok(
      actual.every((value, index) => Math.abs(value - expected[index]) < 1e-10),
    );
  }
}
test("source-executed moments and spherical-area hierarchy preserve clear mass; inert arithmetic mutants fail", () => {
  const columns = readEngineShader(
    "Shaders/WebGPU/Compute/CloudSpatialProxyColumns.wgsl",
    { eol: "native" },
  );
  assertColumnMoments(columns);
  const hidden = columns.replace(
    "return vec4<f32>(value, value * value, value * value * value, select(0.0, 1.0, value > 0.0));",
    "if (false) { return vec4<f32>(value, value * value, value * value * value, select(0.0, 1.0, value > 0.0)); } return vec4<f32>(0.0);",
  );
  assert.notEqual(hidden, columns);
  assert.throws(() => assertColumnMoments(hidden), assert.AssertionError);
  const mips = stripComments(
    readEngineShader("Shaders/WebGPU/Compute/CloudSpatialProxyMips.wgsl", {
      eol: "native",
    }),
  );
  const check = (text) => {
    const globals = { __functions: { sin: Math.sin } };
    globals.__functions.cloudSpatialProxyMipWeights = compileFunction(
      text,
      "cloudSpatialProxyMipWeights",
      globals,
    );
    const combine = compileFunction(
      text,
      "cloudSpatialProxyMipCombine",
      globals,
    );
    for (const height of [4, 8, 16])
      for (let row = 0; row < height; row += 2) {
        const a =
          Math.cos((Math.PI * row) / height) -
          Math.cos((Math.PI * (row + 1)) / height);
        const b =
          Math.cos((Math.PI * (row + 1)) / height) -
          Math.cos((Math.PI * (row + 2)) / height);
        const expected = b / (a + b);
        const value = laneValues(
          combine(
            vec4(0, 0, 0, 0),
            vec4(0, 0, 0, 0),
            vec4(1, 1, 1, 1),
            vec4(1, 1, 1, 1),
            height,
            row,
          ),
        );
        assert.ok(value.every((v) => Math.abs(v - expected) < 1e-10));
      }
  };
  check(mips);
  const unweighted = mips.replace(
    "return vec2<f32>(north - middle, middle - south);",
    "if (false) { return vec2<f32>(north - middle, middle - south); } return vec2<f32>(1.0, 1.0);",
  );
  assert.throws(() => check(unweighted), assert.AssertionError);
});

test("bounded rows and complete hierarchy submit before field publication and tracked uploads", async () => {
  const f = fixture();
  const frames = await finish(f);
  assert.equal(frames, 11);
  assert.equal(f.d.submits.length, 11);
  assert.equal(f.p.completedRows, 64);
  assert.equal(f.p.completedMips, 7);
  const selected = f.p.acquire(f.r, f.gpu);
  assert.ok(selected?.current());
  assert.equal(selected.levels, 8);
  assert.equal(
    f.d.dispatches.filter(
      (v) =>
        v.pass.pipeline.compute.entryPoint === "cloudSpatialProxyBuildMain",
    ).length,
    4,
  );
  assert.equal(api.getCloudCommandStatistics(f.context).uploadCommands, 8);
  selected.release();
  f.p.destroy();
  assert.equal(f.references, 0);
  f.ack();
});

test("typed population/wind/joint programs publish fields using exact selected source bindings", async () => {
  for (const variant of ["typed", "population", "wind", "joint"]) {
    const f = fixture(api, variant);
    await finish(f);
    const selected = f.p.acquire(f.r, f.gpu);
    assert.ok(selected?.current());
    const first = f.d.dispatches.find(
      (value) =>
        value.pass.pipeline.compute.entryPoint === "cloudSpatialProxyBuildMain",
    );
    const entries = first.pass.groups[0].entries;
    assert.equal(
      entries.find((value) => value.binding === 4).resource,
      f.r.inputs.weather,
    );
    assert.equal(
      entries.find((value) => value.binding === 31).resource.buffer,
      f.r.inputs.materialBuffer,
    );
    if (variant === "wind")
      assert.equal(
        entries.find((value) => value.binding === 15).resource.buffer,
        f.gpu.flow,
      );
    selected.release();
    f.p.destroy();
    f.ack();
    assert.equal(f.references, 0);
  }
});

test("stale asynchronous source cannot allocate or publish and input lease is released", async () => {
  const f = fixture();
  f.step(0);
  f.r.inputs.noiseGeneration++;
  await tick();
  await tick();
  assert.equal(f.p.publications, 0);
  assert.equal(f.d.native.length, 0);
  assert.equal(f.references, 0);
  f.p.destroy();
  f.ack();
});

test("stale row source cancels whole batch and same-frame repeated calls do not advance twice", async () => {
  const f = fixture();
  f.step(0);
  await tick();
  await tick();
  f.step(1);
  f.step(1);
  assert.equal(f.p.completedRows, 16);
  assert.equal(f.d.submits.length, 1);
  f.r.inputs.publication.bytes[0]++;
  f.step(2);
  assert.equal(f.p.completedRows, 0);
  assert.equal(f.p.publications, 0);
  f.p.destroy();
  f.ack();
});

test("switching both selection controls OFF cancels actual pending row work before another submit", async () => {
  const f = fixture();
  f.step(0);
  await tick();
  await tick();
  f.step(1);
  assert.equal(f.d.submits.length, 1);
  f.r.options.cloudSpatialHlod = false;
  f.r.options.cloudSpatialImpostor = false;
  assert.equal(f.step(2), false);
  assert.equal(f.p.needsFrame, false);
  assert.equal(f.p.completedRows, 0);
  assert.equal(f.p.acquire(f.r, f.gpu), null);
  assert.equal(f.d.submits.length, 1);
  assert.equal(f.references, 0);
  f.p.destroy();
  f.ack();
});

test("unchanged incremental frames reuse the source snapshot without per-frame byte clones", async () => {
  const f = fixture(),
    native = globalThis.structuredClone;
  let clones = 0;
  globalThis.structuredClone = (value) => {
    clones++;
    return native(value);
  };
  try {
    f.step(0);
    await tick();
    await tick();
    const initial = clones;
    for (let frame = 1; frame <= 11; frame++) f.step(frame);
    assert.equal(f.p.publications, 1);
    assert.equal(clones, initial);
    assert.equal(initial, 1);
  } finally {
    globalThis.structuredClone = native;
    f.p.destroy();
    f.ack();
  }
});

test("failed dispatch or submit cannot advance or publish; explicit retry uses a coherent new batch", async () => {
  for (const failure of ["failDispatch", "failSubmit"]) {
    const f = fixture();
    f.step(0);
    await tick();
    await tick();
    f.d[failure] = true;
    f.step(1);
    assert.equal(f.p.publications, 0);
    assert.equal(f.p.completedRows, 0);
    assert.equal(f.references, 0);
    f.d[failure] = false;
    f.p.retry();
    await finish(f);
    assert.equal(f.p.publications, 1);
    f.p.destroy();
    f.ack();
  }
});

test("partial target allocation fails closed and retired debt survives until real ACK", async () => {
  for (const point of [1, 2, 4, 7]) {
    const f = fixture();
    f.d.failCreate = point;
    f.step(0);
    await tick();
    await tick();
    assert.equal(f.p.publications, 0);
    assert.equal(f.p.acquire(f.r, f.gpu), null);
    assert.equal(f.references, 0);
    const before = f.d.native.length;
    f.step(1);
    await tick();
    assert.equal(f.d.native.length, before);
    f.p.destroy();
    f.ack();
    assert.ok(f.d.native.every((value) => value.destroyed === 1));
  }
});

test("destroy or generation change during native allocation cannot publish or leak borrowed inputs", async () => {
  for (const event of [
    (f) => f.p.destroy(),
    (f) => f.r.inputs.resourceGeneration++,
  ]) {
    const f = fixture(),
      create = f.d.createTexture;
    let called = false;
    f.d.createTexture = (desc) => {
      const value = create(desc);
      if (!called) {
        called = true;
        event(f);
      }
      return value;
    };
    f.step(0);
    await tick();
    await tick();
    assert.equal(f.p.publications, 0);
    assert.equal(f.references, 0);
    f.p.destroy();
    f.ack();
    assert.ok(f.d.native.every((value) => value.destroyed === 1));
  }
});

test("publication bank and borrowed input leases survive producer destruction until exact encoder disposition", async () => {
  const f = fixture();
  await finish(f);
  const selected = f.p.acquire(f.r, f.gpu);
  let complete;
  assert.equal(
    selected.retainForEncoder(
      {
        enqueueAfterCommandEncoderSubmit(_e, callback) {
          complete = callback;
          return true;
        },
      },
      {},
    ),
    true,
  );
  selected.release();
  f.p.destroy();
  assert.equal(f.pending.length, 0);
  assert.equal(f.references, 1);
  complete(false);
  complete(true);
  assert.equal(f.references, 0);
  assert.equal(f.pending.length, 7);
  f.ack();
});

test("foreign source-release failure cannot strand native target retirement during teardown", async () => {
  const f = fixture(),
    retain = f.gpu.retain,
    error = new Error("source release failed");
  f.gpu.retain = () => {
    const release = retain();
    return () => {
      release();
      throw error;
    };
  };
  await finish(f);
  assert.throws(
    () => f.p.destroy(),
    (value) => value === error,
  );
  assert.equal(f.references, 0);
  assert.equal(f.pending.length, 7);
  f.p.destroy();
  f.ack();
  assert.ok(f.d.native.every((value) => value.destroyed === 1));
});

test("stage resource exhaustion and unsupported transition retain detailed fallback without allocation", async () => {
  const f = fixture();
  f.d.limits.maxSampledTexturesPerShaderStage = 1;
  f.step(0);
  await tick();
  await tick();
  assert.equal(f.d.native.length, 0);
  assert.equal(f.p.acquire(f.r, f.gpu), null);
  f.p.destroy();
  const g = fixture();
  g.r.inputs.transition = true;
  g.step(0);
  await tick();
  assert.equal(g.d.native.length, 0);
  g.p.destroy();
  for (const change of [
    (f) => (f.gpu.flow.size -= 32),
    (f) => (f.r.inputs.materialBuffer.size = 160),
  ]) {
    const incomplete = fixture(api, "wind");
    change(incomplete);
    incomplete.step(0);
    await tick();
    assert.equal(incomplete.d.native.length, 0);
    assert.equal(incomplete.p.acquire(incomplete.r, incomplete.gpu), null);
    incomplete.p.destroy();
  }
  const underreported = fixture();
  underreported.r.inputs.sampledTextures = 1;
  underreported.d.limits.maxSampledTexturesPerShaderStage = 2;
  assert.equal(
    api.cloudSpatialProxyProgramSources(underreported.r.inputs),
    null,
  );
  underreported.p.destroy();
  for (const option of [
    "cloudSpatialProxyRegional",
    "cloudSpatialProxyProfiles",
    "cloudSpatialProxyResidency",
    "cloudSpatialProxyPages",
  ]) {
    const unsupported = fixture();
    unsupported.r.options[option] = true;
    unsupported.step(0);
    await tick();
    assert.equal(unsupported.d.native.length, 0);
    unsupported.p.destroy();
  }
});

test("publication gate and native submit inertness mutants fail producer behavior", async () => {
  const hidden = await load((text) =>
    text.replace("this.active = batch;", "if (false) { this.active = batch; }"),
  );
  const f = fixture(hidden);
  await assert.rejects(() => finish(f), assert.AssertionError);
  f.p.destroy();
  f.ack();
  const skipped = await load((text) =>
    text.replace(
      "submitCloudCommands(this.device, encoder, context);",
      "if (false) { submitCloudCommands(this.device, encoder, context); }",
    ),
  );
  const g = fixture(skipped);
  await finish(g);
  assert.throws(
    () => assert.equal(g.d.submits.length, 11),
    assert.AssertionError,
  );
  g.p.destroy();
  g.ack();
});

async function assertPreSubmitSource(module) {
  const f = fixture(module);
  try {
    f.step(0);
    await tick();
    await tick();
    const write = f.d.queue.writeBuffer;
    let changed = false;
    f.d.queue.writeBuffer = (...args) => {
      write(...args);
      if (!changed) {
        changed = true;
        f.r.inputs.publication.bytes[0]++;
      }
    };
    f.step(1);
    assert.equal(f.d.submits.length, 0);
    assert.equal(f.p.publications, 0);
    assert.equal(f.references, 0);
  } finally {
    f.p.destroy();
    f.ack();
  }
}
test("source changes during encoding block submit, and unreachable currentness guards fail the same behavior", async () => {
  await assertPreSubmitSource(api);
  const mutant = await load((text) =>
    text.replaceAll(
      "!batch.source.current()",
      "(false && !batch.source.current())",
    ),
  );
  await assert.rejects(
    () => assertPreSubmitSource(mutant),
    assert.AssertionError,
  );
});

test("module cache separates exact generated source and selected masks, records census, and rejects lost devices", async () => {
  const f = fixture();
  let lose;
  f.d.lost = new Promise((r) => {
    lose = r;
  });
  const one = await api.requestCloudSpatialProxyProgram(f.r.inputs);
  assert.equal(await api.requestCloudSpatialProxyProgram(f.r.inputs), one);
  const changed = await api.requestCloudSpatialProxyProgram({
    ...f.r.inputs,
    source: f.r.inputs.source + "\n// distinct source identity\n",
  });
  assert.notEqual(changed.columns.compute.module, one.columns.compute.module);
  const masked = await api.requestCloudSpatialProxyProgram({
    ...f.r.inputs,
    definesHi: api.H.CLOUD_MORPHOLOGY_BASE_ONLY,
  });
  assert.notEqual(masked.columns.compute.module, one.columns.compute.module);
  assert.notEqual(one.columns.compute.module, one.mips.compute.module);
  const census = api.getWebGPUShaderModuleCensus(f.d);
  assert.ok(census.modulesCreated >= 5);
  assert.ok(census.wgslBytes > 0);
  lose({});
  await tick();
  await assert.rejects(api.requestCloudSpatialProxyProgram(f.r.inputs), /lost/);
  f.p.destroy();
});

test("full morphology retains detailed curl, mammatus and genus functions for nonneutral typed inputs", async () => {
  const f = fixture(api, "typed");
  f.r.data[75] = 0.6;
  f.r.data[128] = 0.5;
  f.r.data[132] = 2;
  f.r.data[136] = 1;
  f.r.data[168] = 0.4;
  const full = api.cloudSpatialProxyProgramSources(f.r.inputs);
  const base = api.cloudSpatialProxyProgramSources({
    ...f.r.inputs,
    definesHi: api.H.CLOUD_MORPHOLOGY_BASE_ONLY,
  });
  assert.notEqual(full.source, base.source);
  assert.ok(full.source.length > base.source.length);
  await finish(f);
  assert.ok(f.p.acquire(f.r, f.gpu));
  f.p.destroy();
  f.ack();
});

test("detached retirement failures remain reachable through producer retry after destroy", async () => {
  const f = fixture();
  await finish(f);
  f.p.destroy();
  const failed = f.pending.splice(0);
  assert.ok(failed.length > 0);
  for (const receipt of failed) receipt.failed?.();
  assert.ok(f.d.native.some((v) => v.destroyed === 0));
  f.p.retry();
  assert.ok(f.pending.length > 0);
  f.ack();
  assert.ok(f.d.native.every((v) => v.destroyed === 1));
});

test("advancing wind and scene clock has explicit detailed fallback until an exact source epoch stabilizes", async () => {
  const f = fixture(api, "wind");
  for (let frame = 1; frame <= 20; frame++) {
    f.r.wind[0] = frame * 0.25;
    f.r.data[176] = frame / 60;
    f.step(frame);
    await tick();
    await tick();
    assert.equal(f.p.acquire(f.r, f.gpu), null);
  }
  assert.equal(f.p.publications, 0);
  f.p.destroy();
  f.ack();
  assert.equal(f.references, 0);
});

async function assertFullLaw(module) {
  const f = fixture(module, "typed");
  f.r.data[75] = 0.6;
  f.r.data[128] = 0.5;
  f.r.data[132] = 2;
  f.r.data[136] = 1;
  f.r.data[168] = 0.4;
  const full = module.cloudSpatialProxyProgramSources(f.r.inputs),
    base = module.cloudSpatialProxyProgramSources({
      ...f.r.inputs,
      definesHi: module.H.CLOUD_MORPHOLOGY_BASE_ONLY,
    });
  assert.notEqual(full.source, base.source);
  assert.ok(full.source.length > base.source.length);
  f.p.destroy();
}
test("forcing BASE morphology is rejected by the same selected-law predicate", async () => {
  await assertFullLaw(api);
  const mutant = await load((text, name) =>
    name.endsWith("Program.ts")
      ? text.replace(
          /const flags\s*=\s*inputs.definesHi\s*\|\s*ShaderDefineHi.CLOUD_NOISE_BAKED_ONLY;/,
          "const flags = inputs.definesHi | ShaderDefineHi.CLOUD_NOISE_BAKED_ONLY | ShaderDefineHi.CLOUD_MORPHOLOGY_BASE_ONLY;",
        )
      : text,
  );
  await assert.rejects(assertFullLaw(mutant));
});

test("first optional producer pair and concurrent second producer share one admission slot", async () => {
  const a = fixture(),
    b = fixture();
  b.r.inputs.device = a.d;
  b.r.inputs.source += "\n// second producer recipe\n";
  const p2 = new api.CloudSpatialProxy(a.d, (resource, success) => {
    resource.destroy();
    success();
  });
  const held = [];
  a.d.createComputePipelineAsync = (desc) =>
    new Promise((resolve) => held.push(() => resolve(desc)));
  a.step(1);
  p2.prepare(b.r, b.gpu, { scope: b.scope, number: 1 }, b.context);
  await tick();
  assert.equal(held.length, 1);
  held.shift()();
  await tick();
  assert.equal(held.length, 1);
  held.shift()();
  await tick();
  await tick();
  assert.equal(held.length, 1);
  held.shift()();
  await tick();
  assert.equal(held.length, 1);
  held.shift()();
  await tick();
  a.p.destroy();
  p2.destroy();
  a.ack();
});

async function assertModuleCensus(module) {
  const f = fixture(module);
  await module.requestCloudSpatialProxyProgram(f.r.inputs);
  assert.equal(module.getWebGPUShaderModuleCensus(f.d).modulesCreated, 2);
  f.p.destroy();
}
test("bypassing module cache fails actual central census predicate", async () => {
  await assertModuleCensus(api);
  const mutant = await load((text, name) =>
    name.endsWith("Program.ts")
      ? text.replace(
          "const source = cloudSpatialProxyProgramSources(inputs);",
          "owner.cache.getOrCreate = (_id, code) => inputs.device.createShaderModule({code});\nconst source = cloudSpatialProxyProgramSources(inputs);",
        )
      : text,
  );
  await assert.rejects(assertModuleCensus(mutant));
});

async function assertHeldFlow(module) {
  const f = fixture(module, "wind");
  await finish(f);
  const pub = f.p.acquire(f.r, f.gpu);
  assert.ok(pub);
  f.gpu.flow = { size: f.gpu.flow.size };
  assert.equal(f.p.acquire(f.r, f.gpu), null);
  assert.equal(pub.current(), false);
  assert.equal(
    pub.retainForEncoder({ enqueueAfterCommandEncoderSubmit: () => true }, {}),
    false,
  );
  pub.release();
  f.p.destroy();
  f.ack();
}
test("held publication currentness and encoder retention reject replaced flow pointer", async () => {
  await assertHeldFlow(api);
  for (const mutate of [
    (text) =>
      text.replace(
        /field.source.current\(\) &&\s*field.flow === gpu.flow &&/,
        "field.source.current() && true &&",
      ),
    (text) => text.replace("field.flow !== gpu.flow ||", "false ||"),
  ]) {
    const mutant = await load((text, name) =>
      name === "WebGPUCloudSpatialProxy.ts" ? mutate(text) : text,
    );
    await assert.rejects(assertHeldFlow(mutant));
  }
});

async function assertRetiredOwnership(module) {
  const f = fixture(module);
  for (const width of [128, 256, 128, 256]) {
    f.r.options.cloudSpatialProxyWidth = width;
    await finish(f);
    f.ack();
    assert.equal(f.p.retiredResources.size, 0);
  }
  f.p.destroy();
  const first = f.pending.splice(0);
  for (const receipt of first) receipt.failed?.();
  assert.equal(f.p.retiredResources.size, 1);
  f.p.retry();
  assert.ok(f.pending.length > 0);
  f.p.retry();
  assert.equal(f.p.retiredResources.size, 1);
  const second = f.pending.splice(0);
  for (const receipt of second) receipt.failed?.();
  f.p.retry();
  assert.ok(f.pending.length > 0);
  f.ack();
  assert.equal(f.p.retiredResources.size, 0);
  assert.ok(f.d.native.every((v) => v.destroyed === 1));
}
const stripDebug = (text) =>
  text.replace(
    /\/\/>>includeStart\('debug', pragmas\.debug\);[\s\S]*?\/\/>>includeEnd\('debug'\);/g,
    "",
  );
test("ACK success automatically prunes empty owners while release retry retains pending and failed debt", async () => {
  await assertRetiredOwnership(api);
  const release = await load((text) => stripDebug(text));
  await assertRetiredOwnership(release);
  const mutant = await load((text, name) =>
    stripDebug(
      name === "WebGPUCloudSpatialProxy.ts"
        ? text.replace(/if\s*\(owner.bytes\s*===\s*0\)/, "if (true)")
        : text,
    ),
  );
  await assert.rejects(assertRetiredOwnership(mutant));
});
