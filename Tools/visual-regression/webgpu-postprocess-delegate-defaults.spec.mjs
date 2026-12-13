// webgpu-postprocess-delegate-defaults.spec.mjs — characterization of the
// default parameters on the WebGPU post-process pipeline's public methods.
// Pure Node: no browser, no GPU, no build.
//
// @purpose Executes the real WebGPUPostProcessPipeline under a recording fake device and pins, for each of its twelve default parameters, that a call omitting the argument does exactly what a call passing the default does (device calls and the state left on the pipeline), and that the default is not inert.
// @status ACTIVE
//
// ── WHAT THIS PINS ──────────────────────────────────────────────────────────
//
// Nine methods carry twelve default parameters: `initialize`'s
// `highDynamicRange = false`; `addTonemapping`'s `mode`, `exposure`, `gamma` and
// `useShaderF16`; `useShaderF16 = false` on `addColorGrading`, `addFXAA`,
// `addBloom`, `addAmbientOcclusion`, `addDepthOfField` and `addGodRay`; and
// `addAutoExposure`'s `computePipelineCache = null`. Each case runs the method
// twice on a fresh pipeline and device, once omitting the argument and once
// passing today's default, and requires the same device calls and the same
// pipeline state, compared strictly (`false` is not `undefined`). Each case
// also passes a value that is not the default and requires a difference, so
// that the comparison cannot pass on a recording that sees nothing.
//
// `initialize` has one more case: a four-argument call repeated at the same
// size must not recreate anything, which is what its default guarantees today.
//
// ── HOW IT REACHES THE CODE ─────────────────────────────────────────────────
//
// The real class, bundled from a synthetic entry with every module under
// `Renderer/WebGPU/` kept real (`realDir`), so the method bodies run wherever
// in that directory they are defined. No source text is read or matched.
// Shader string modules (outside the directory) are Proxy stubs.

import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { bundle } from "./lib/engine-stub-bundler.mjs";

const directory = dirname(fileURLToPath(import.meta.url));
const engineWebGPU = resolve(
  directory,
  "../../packages/engine/Source/Renderer/WebGPU",
);

// Module-scope and initialize-time code reads these bitfield globals, which
// Node does not define. No assertion depends on their values.
globalThis.GPUTextureUsage ??= {
  COPY_SRC: 1,
  COPY_DST: 2,
  TEXTURE_BINDING: 4,
  STORAGE_BINDING: 8,
  RENDER_ATTACHMENT: 16,
};
globalThis.GPUBufferUsage ??= {
  MAP_READ: 1,
  MAP_WRITE: 2,
  COPY_SRC: 4,
  COPY_DST: 8,
  INDEX: 16,
  VERTEX: 32,
  UNIFORM: 64,
  STORAGE: 128,
  INDIRECT: 256,
  QUERY_RESOLVE: 512,
};
globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
globalThis.GPUMapMode ??= { READ: 1, WRITE: 2 };
globalThis.GPUColorWrite ??= { RED: 1, GREEN: 2, BLUE: 4, ALPHA: 8, ALL: 15 };

/** Every source file of the directory, scanned for stub bindings up front. */
function directorySources() {
  return readdirSync(engineWebGPU, { recursive: true })
    .map(String)
    .filter((name) => /\.(ts|js)$/.test(name) && !name.endsWith(".d.ts"))
    .map((name) => join(engineWebGPU, name));
}

const { WebGPUPostProcessPipeline } = await bundle({
  path: resolve(engineWebGPU, "__pp-delegate-defaults-entry.ts"),
  source:
    'export { WebGPUPostProcessPipeline } from "./WebGPUPostProcessPipeline.js";',
  real: [],
  realDir: engineWebGPU,
  preseed: directorySources(),
});

/**
 * A recording device. Every `create*` call is logged with its descriptor and
 * returns a token; tokens are numbered per device, so two runs that make the
 * same calls produce the same log.
 */
function recordingDevice() {
  const log = [];
  let seq = 0;
  const token = (kind) => {
    const t = {
      __token: `${kind}#${++seq}`,
      label: undefined,
      createView: () => token(`${kind}-view`),
      destroy() {},
      getBindGroupLayout: () => token("bgl"),
      getMappedRange: () => new ArrayBuffer(64),
      mapAsync: () => Promise.resolve(),
      unmap() {},
      size: 64,
    };
    return t;
  };
  const queue = {
    writeBuffer(buffer, offset, data) {
      log.push([
        "writeBuffer",
        buffer?.__token,
        offset,
        Array.from(data ?? []),
      ]);
    },
    writeTexture() {
      log.push(["writeTexture"]);
    },
    submit() {},
    onSubmittedWorkDone: () => Promise.resolve(),
  };
  const device = new Proxy(
    {
      queue,
      features: new Set(),
      limits: {},
      lost: new Promise(() => {}),
      pushErrorScope(filter) {
        log.push(["pushErrorScope", filter]);
      },
      popErrorScope() {
        log.push(["popErrorScope"]);
        return Promise.resolve(null);
      },
      addEventListener() {},
    },
    {
      get(target, key) {
        if (key in target) return target[key];
        if (typeof key === "string" && key.startsWith("create")) {
          return (descriptor) => {
            log.push([key, sanitize(descriptor)]);
            return token(key.slice(6));
          };
        }
        return undefined;
      },
    },
  );
  return { device, log };
}

/** A JSON-stable copy: tokens by name, stubs and functions as markers. */
function sanitize(value, depth = 0) {
  if (depth > 6) return "<deep>";
  if (value === null || value === undefined) return value;
  if (typeof value === "function") return "<fn>";
  if (typeof value !== "object") return value;
  if (value.__token) return value.__token;
  if (ArrayBuffer.isView(value)) return Array.from(value);
  if (Array.isArray(value)) return value.map((v) => sanitize(v, depth + 1));
  const out = {};
  for (const key of Object.keys(value)) {
    out[key] = sanitize(value[key], depth + 1);
  }
  return out;
}

/** A fresh pipeline initialised at 64x32 on a fresh device. */
function fresh(hdr = false) {
  const { device, log } = recordingDevice();
  const pipeline = new WebGPUPostProcessPipeline();
  pipeline.initialize(device, 64, 32, "bgra8unorm", hdr);
  log.length = 0;
  return { pipeline, device, log };
}

/**
 * The twelve defaults, one row each: the method, the call that omits the
 * argument, the call that passes today's default, a call that passes another
 * value, and the state the default leaves on the pipeline.
 */
const DEFAULTS = Object.freeze([
  {
    name: "addTonemapping mode = TonemapMode.REINHARD",
    omit: (p, d) => p.addTonemapping(d, "bgra8unorm"),
    explicit: (p, d) => p.addTonemapping(d, "bgra8unorm", 0),
    other: (p, d) => p.addTonemapping(d, "bgra8unorm", 1),
    state: (p) => p._tonemapUniformMode,
  },
  {
    name: "addTonemapping exposure = 1.0",
    omit: (p, d) => p.addTonemapping(d, "bgra8unorm", 0),
    explicit: (p, d) => p.addTonemapping(d, "bgra8unorm", 0, 1.0),
    other: (p, d) => p.addTonemapping(d, "bgra8unorm", 0, 2.0),
    state: (p) => [p._manualExposure, p._tonemapUploadedExposure],
  },
  {
    name: "addTonemapping gamma = 2.2",
    omit: (p, d) => p.addTonemapping(d, "bgra8unorm", 0, 1.0),
    explicit: (p, d) => p.addTonemapping(d, "bgra8unorm", 0, 1.0, 2.2),
    other: (p, d) => p.addTonemapping(d, "bgra8unorm", 0, 1.0, 1.8),
    state: (p) => p._tonemapStage?.name,
  },
  {
    name: "addTonemapping useShaderF16 = false",
    omit: (p, d) => p.addTonemapping(d, "bgra8unorm", 0, 1.0, 2.2),
    explicit: (p, d) => p.addTonemapping(d, "bgra8unorm", 0, 1.0, 2.2, false),
    other: (p, d) => p.addTonemapping(d, "bgra8unorm", 0, 1.0, 2.2, true),
    state: (p) => p._tonemapStage?.name,
  },
  {
    name: "addColorGrading useShaderF16 = false",
    omit: (p, d) => p.addColorGrading(d, "bgra8unorm", undefined),
    explicit: (p, d) => p.addColorGrading(d, "bgra8unorm", undefined, false),
    other: (p, d) => p.addColorGrading(d, "bgra8unorm", undefined, true),
    state: (p) => p._colorGradingStage?.name,
  },
  {
    name: "addFXAA useShaderF16 = false",
    omit: (p, d) => p.addFXAA(d, "bgra8unorm"),
    explicit: (p, d) => p.addFXAA(d, "bgra8unorm", false),
    other: (p, d) => p.addFXAA(d, "bgra8unorm", true),
    state: (p) => p._fxaaStage?.name,
  },
  {
    name: "addBloom useShaderF16 = false",
    omit: (p, d) => p.addBloom(d, "bgra8unorm", undefined),
    explicit: (p, d) => p.addBloom(d, "bgra8unorm", undefined, false),
    other: (p, d) => p.addBloom(d, "bgra8unorm", undefined, true),
    state: (p) => p.bloomEffect?.useShaderF16,
  },
  {
    name: "addAmbientOcclusion useShaderF16 = false",
    omit: (p, d) => p.addAmbientOcclusion(d, "bgra8unorm", undefined),
    explicit: (p, d) =>
      p.addAmbientOcclusion(d, "bgra8unorm", undefined, false),
    other: (p, d) => p.addAmbientOcclusion(d, "bgra8unorm", undefined, true),
    state: (p) => p.ambientOcclusionEffect?.useShaderF16,
  },
  {
    name: "addDepthOfField useShaderF16 = false",
    omit: (p, d) => p.addDepthOfField(d, "bgra8unorm", undefined),
    explicit: (p, d) => p.addDepthOfField(d, "bgra8unorm", undefined, false),
    other: (p, d) => p.addDepthOfField(d, "bgra8unorm", undefined, true),
    state: (p) => p.depthOfFieldEffect?.useShaderF16,
  },
  {
    name: "addGodRay useShaderF16 = false",
    omit: (p, d) => p.addGodRay(d, "bgra8unorm", undefined),
    explicit: (p, d) => p.addGodRay(d, "bgra8unorm", undefined, false),
    other: (p, d) => p.addGodRay(d, "bgra8unorm", undefined, true),
    state: (p) => p.godRayEffect?.useShaderF16,
  },
  {
    name: "addAutoExposure computePipelineCache = null",
    omit: (p, d) => p.addAutoExposure(d, undefined),
    explicit: (p, d) => p.addAutoExposure(d, undefined, null),
    // A cache answers both of the cache's lookups the auto-exposure passes
    // use: the asynchronous one at initialize and the synchronous fallback
    // at execute.
    other: (p, d) =>
      p.addAutoExposure(d, undefined, {
        getPipeline: () =>
          Promise.resolve({ __token: "cached-compute-pipeline" }),
        getOrCreateSync: () => ({ __token: "cached-compute-pipeline" }),
      }),
    state: (p) => p.autoExposure?._computePipelineCache,
  },
]);

/** Runs one call on a fresh pipeline and returns what it leaves behind. */
function observe(call, state) {
  const { pipeline, device, log } = fresh();
  call(pipeline, device);
  return { log: log.slice(), state: state(pipeline) };
}

for (const row of DEFAULTS) {
  test(`default kept: ${row.name}`, () => {
    const omitted = observe(row.omit, row.state);
    const explicit = observe(row.explicit, row.state);
    assert.ok(omitted.log.length > 0, "the call reached the device");
    assert.deepStrictEqual(
      omitted,
      explicit,
      "omitting the argument does what passing the default does",
    );
    const other = observe(row.other, row.state);
    assert.notDeepStrictEqual(
      other,
      explicit,
      "a value that is not the default is observable",
    );
  });
}

test("default kept: initialize highDynamicRange = false", () => {
  const omitted = (() => {
    const { device, log } = recordingDevice();
    const pipeline = new WebGPUPostProcessPipeline();
    pipeline.initialize(device, 64, 32, "bgra8unorm");
    return {
      log: log.slice(),
      hdr: pipeline._hdr,
      format: pipeline._intermediateFormat,
    };
  })();
  const explicit = (() => {
    const { device, log } = recordingDevice();
    const pipeline = new WebGPUPostProcessPipeline();
    pipeline.initialize(device, 64, 32, "bgra8unorm", false);
    return {
      log: log.slice(),
      hdr: pipeline._hdr,
      format: pipeline._intermediateFormat,
    };
  })();
  assert.ok(omitted.log.length > 0, "the call reached the device");
  assert.deepStrictEqual(omitted, explicit);
  assert.equal(omitted.hdr, false);
  assert.equal(omitted.format, "bgra8unorm");
});

test("a four-argument initialize repeated at the same size recreates nothing", () => {
  const { device, log } = recordingDevice();
  const pipeline = new WebGPUPostProcessPipeline();
  pipeline.initialize(device, 64, 32, "bgra8unorm");
  assert.equal(
    pipeline._pingTexture,
    null,
    "frame-graph ping-pong textures allocate lazily on stage execution",
  );
  log.length = 0;
  pipeline.initialize(device, 64, 32, "bgra8unorm");
  assert.deepEqual(log, [], "no device call on the repeat");
  pipeline.initialize(device, 64, 32, "bgra8unorm", false);
  assert.deepEqual(log, [], "nor on an explicit false after it");
  pipeline.initialize(device, 64, 32, "bgra8unorm", true);
  assert.equal(pipeline._hdr, true, "an HDR change updates pipeline HDR state");
  assert.equal(pipeline._intermediateFormat, "rgba16float");
});
