// @purpose Loads exact engine source and supplies focused typed formed producer fixtures.
// @status ACTIVE

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
export const here = path.dirname(fileURLToPath(import.meta.url));
function repositoryRoot(start) {
  for (
    let candidate = path.resolve(start);
    ;
    candidate = path.dirname(candidate)
  ) {
    if (
      fs.existsSync(path.join(candidate, "CLAUDE.md")) &&
      fs.existsSync(path.join(candidate, "packages/engine/Source"))
    )
      return candidate;
    if (path.dirname(candidate) === candidate)
      throw new Error("Cannot locate repository root from test file.");
  }
}
export const root = repositoryRoot(here);
export const actual = path.join(root, "packages/engine/Source");
const { composeRendererTemplate } = await import(
  pathToFileURL(
    path.join(root, "Tools/visual-regression/lib/engine-shader-source.mjs"),
  )
);
export const census = new Map();
function read(absolute) {
  const bytes = fs.readFileSync(absolute);
  const row = {
    path: path.relative(root, absolute).replaceAll("\\", "/"),
    bytes: bytes.length,
    sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
  };
  const previous = census.get(absolute);
  if (previous)
    assert.deepEqual(row, previous, "executed dependency changed during run");
  census.set(absolute, row);
  // Text is normalised to LF so hashes and anchors match under LF and CRLF checkouts; the census above keeps the raw bytes.
  return bytes.toString("utf8").replace(/\r\n/g, "\n");
}
export const march = composeRendererTemplate(
  "Renderer/WebGPU/WebGPUProceduralCloudRenderer.ts",
  "PROCEDURAL_CLOUDS_SOURCE",
  (relative) => read(path.join(actual, relative)),
);
globalThis.GPUShaderStage = { COMPUTE: 4 };
globalThis.GPUBufferUsage = { UNIFORM: 1, COPY_DST: 2, STORAGE: 4 };
globalThis.GPUTextureUsage = {
  TEXTURE_BINDING: 1,
  STORAGE_BINDING: 2,
  COPY_SRC: 4,
};
export const tick = () => new Promise((resolve) => setImmediate(resolve));
function sourceOverrides() {
  const selected = process.env.CLOUD_R6_CURRENT_OVERRIDES;
  if (!selected) return new Map();
  const file = path.resolve(root, selected),
    data = JSON.parse(read(file));
  assert(
    data && typeof data === "object" && !Array.isArray(data),
    "override map must be an object",
  );
  const result = new Map();
  for (const [key, value] of Object.entries(data)) {
    assert(
      key.startsWith("packages/engine/Source/") &&
        !key.includes("\\") &&
        !key.split("/").includes(".."),
      "canonical Source override target",
    );
    assert.equal(typeof value, "string", "override path must be a string");
    assert(value.length > 0, "override path must not be empty");
    const physical = path.resolve(root, value);
    assert(fs.statSync(physical).isFile(), "override target is a file");
    result.set(key, physical);
  }
  return result;
}
export async function load(mutation = null) {
  const overrides = sourceOverrides(),
    reverse = new Map(
      [...overrides].map(([key, value]) => [path.resolve(value), key]),
    );
  const choose = (relative) =>
    overrides.get(
      "packages/engine/Source/" + relative.replaceAll(path.sep, "/"),
    ) ?? path.join(actual, relative);
  let hits = 0;
  const context = read(path.join(actual, "Renderer/WebGPU/WebGPUContext.ts"));
  const start = context.indexOf("  enqueueAfterCommandEncoderSubmit("),
    end = context.indexOf(
      "\n  private _invokeCommandEncoderSubmitCallbacks",
      start,
    );
  assert(start >= 0 && end > start, "actual Context method anchors");
  const contents = [
    'export * from "./WebGPUCloudSpatialProxy.ts";',
    'export * from "./WebGPUCloudSpatialProxyResources.ts";',
    'export * from "./WebGPUCloudSpatialProxyProgram.ts";',
    'export * from "./WebGPUCloudSpatialProxyRequest.ts";',
    'export * from "./WebGPUCloudSpatialProxyMaterial.ts";',
    'export * from "./WebGPUCloudFormedNodePlan.ts";',
    'export * from "./WebGPUCloudFormedNodeBanks.ts";',
    'export {ShaderDefineHi as H,ShaderDefineExt as E} from "./WebGPUShaderDefines.js";',
    'export {beginCloudCommandFrame,getCloudCommandStatistics} from "./WebGPUCloudCommandLedger.js";',
    'export {cloudWeatherMaterialBytes} from "./WebGPUCloudWeatherMaterial.js";',
    'export {CLOUD_QF_NOISE_BAKED,CLOUD_QF_HIGH_PRECISION,CLOUD_QF_PLANET_DENSITY,CLOUD_QF_MULTI_DECK} from "./WebGPUCloudTierPresets.js";',
    "export class ActualContextAdmission {" + context.slice(start, end) + "}",
  ].join("\n");
  const result = await build({
    stdin: {
      contents,
      resolveDir: path.join(actual, "Renderer/WebGPU"),
      loader: "ts",
    },
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
    metafile: true,
    plugins: [
      {
        name: "exact-canonical-source",
        setup(b) {
          b.onResolve({ filter: /^\.{1,2}\// }, (args) => {
            const imported = reverse.get(path.resolve(args.importer || actual));
            const resolveDir = imported
              ? path.dirname(path.join(root, imported))
              : args.resolveDir;
            const logical = path.resolve(resolveDir, args.path);
            let rel = path.relative(actual, logical);
            if (rel.includes("Shaders") && rel.endsWith(".js"))
              return {
                path: choose(rel.replace(/\.js$/, ".wgsl")),
                namespace: "wgsl",
              };
            const ts = rel.replace(/\.js$/, ".ts");
            if (fs.existsSync(choose(ts))) rel = ts;
            const target = choose(rel);
            return { path: target };
          });
          b.onLoad({ filter: /.*/, namespace: "wgsl" }, (args) => ({
            contents: "export default " + JSON.stringify(read(args.path)),
            loader: "js",
          }));
          b.onLoad({ filter: /\.(ts|js)$/ }, (args) => {
            let text = read(args.path).replace(/\r\n/g, "\n");
            if (mutation && path.basename(args.path) === mutation.file) {
              assert.equal(
                text.split(mutation.before).length - 1,
                1,
                "unique executed mutation anchor",
              );
              text = text.replace(mutation.before, mutation.after);
              hits++;
            }
            return {
              contents: text,
              loader: args.path.endsWith(".ts") ? "ts" : "js",
            };
          });
        },
      },
    ],
  });
  if (mutation)
    assert.equal(hits, 1, "mutation reaches actual executed module");
  return import(
    "data:text/javascript;base64," +
      Buffer.from(result.outputFiles[0].text).toString("base64")
  );
}
export function device() {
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
    failFinish: false,
    onSubmit: null,
    onDispatch: null,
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
              d.onDispatch?.(pass);
              dispatches.push({ count, pass });
            },
            end() {},
          };
          passes.push(pass);
          return pass;
        },
        finish() {
          if (d.failFinish) throw new Error("finish failed");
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
        d.onSubmit?.(buffers);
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
export function fixture(module, variant = "base") {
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

export function attachFormed(module, f) {
  const w = 16,
    h = 8,
    p = f.r.inputs.publication;
  p.width = w;
  p.height = h;
  p.bytes = new Uint8Array(w * h * 4);
  p.material = { width: w, height: h, bytes: new Uint8Array(w * h * 12) };
  p.vertical = {
    bytes: new Uint8Array(w * h * 4),
    minimumBase: 1500,
    maximumTop: 12000,
  };
  p.layers = {
    bytes: new Uint8Array(w * h * 36),
    bounds: [{ minimumBase: 1500, maximumTop: 12000 }, undefined, undefined],
    materials: [p.material, undefined, undefined],
  };
  f.r.inputs.materialBuffer.size = module.cloudWeatherMaterialBytes(
    p,
    undefined,
    true,
  );
  f.r.options.cloudSpatialProxyHeightSamples = 16;
  f.r.options.cloudSpatialProxyFormedMoments = true;
  f.r.options.cloudSpatialProxyFormedDomain = [0.12, 0.12, 0.75, 0.75];
  const bare = { ...f.r, inputs: { ...f.r.inputs } };
  const plan = module.captureCloudFormedNodePlan(bare, {
    domain: f.r.options.cloudSpatialProxyFormedDomain,
  });
  assert(plan, "actual typed formed Plan admits fixture");
  const banks = new module.CloudFormedNodeBanks(
    f.d,
    (resource, success, failed) =>
      f.pending.push({ resource, success, failed }),
    (buffer, data) => f.d.queue.writeBuffer(buffer, 0, data),
  );
  let pubCurrent = true,
    acquired = 0,
    released = 0,
    retained = 0;
  const settlements = [],
    admissions = [];
  const publication = {
    plan,
    domain: plan.domain,
    current: () => pubCurrent && plan.current(),
    matches: (base) =>
      plan.source.matches(base) && base.inputs.formedMoments === undefined,
    acquire(index) {
      acquired++;
      const bank = banks.prepare(index, plan);
      if (!bank) return null;
      let done = false;
      return {
        weights: bank.weights,
        domain: bank.domain,
        current: () => bank.current(),
        release() {
          if (!done) {
            done = true;
            released++;
            bank.release();
          }
        },
        retainForEncoder(owner, encoder) {
          retained++;
          const wrapper = {
            enqueueAfterCommandEncoderSubmit(candidate, complete) {
              admissions.push({ owner, encoder, candidate });
              return owner.enqueueAfterCommandEncoderSubmit(
                candidate,
                (submitted) => {
                  settlements.push({ submitted, submits: f.d.submits.length });
                  complete(submitted);
                },
              );
            },
          };
          return bank.retainForEncoder(wrapper, encoder);
        },
      };
    },
  };
  f.r.inputs = { ...f.r.inputs, formedMoments: publication };
  return {
    plan,
    banks,
    publication,
    settlements,
    admissions,
    get acquired() {
      return acquired;
    },
    get released() {
      return released;
    },
    get retained() {
      return retained;
    },
    stale() {
      pubCurrent = false;
    },
  };
}
export async function prepareBatch(f) {
  assert.equal(f.step(0), false);
  for (let i = 0; i < 8 && f.p.pending; i++) await tick();
  assert.equal(f.p.pending, false, "actual pair settles");
  assert(f.p.batch, "actual batch installed");
}
export async function complete(f, start = 1) {
  for (let frame = start; frame < 2000; frame++) {
    if (f.step(frame)) return frame;
    await tick();
  }
  assert.fail("producer did not publish: " + f.p.error);
}
export function strictMutation(file, before, after) {
  return { file, before, after };
}
