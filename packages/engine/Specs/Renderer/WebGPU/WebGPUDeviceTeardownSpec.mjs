/**
 * Pure-Node behaviour spec: per-device WebGPU caches are released when the
 * last context on a device lets it go, never earlier and never twice, and the
 * ocean teardown releases the underwater god-ray pass through one helper.
 *
 * Device-scoped caches (`WeakMap`s keyed on a `GPUDevice`) are shared by every
 * context on a pooled device. The effects placeholder cache counts those
 * contexts; the release that empties the count is the device's last owner.
 * The cases drive the real modules against fake devices whose buffers count
 * their `destroy()` calls:
 *
 * - the device-cache lease: releasing the last owner destroys the
 *   surface-track clipmap's buffers once and drops it and the
 *   clustered-lighting placeholders (the next request builds new ones); an
 *   earlier owner's release, a repeated release and another device's release
 *   leave them alone;
 * - the context: `destroy()`, device-loss recovery (`_clearAllCaches` with the
 *   lost device) and recovery-candidate rollback each release the lease for
 *   their device, once;
 * - the ocean: `destroyOceanGpuHandles` destroys the underwater pass's two
 *   textures and parameter buffer exactly once and resets every underwater
 *   field through `destroyUnderwaterVolumePassHandles`, and that helper alone
 *   also invalidates the two god-ray view memos the surface bind groups
 *   compare against.
 *
 * Modules are bundled with esbuild from source. `@cesium/core` resolves to
 * `packages/core/Source` per imported name, so no build is needed; generated
 * shader-string modules become empty strings. For the context case every
 * import of `WebGPUContext.ts` other than `@cesium/core` is a Proxy stub,
 * except the device-cache lease, which records its calls.
 *
 * Run:
 * npm run test-model-webgpu
 * node --test packages/engine/Specs/Renderer/WebGPU/WebGPUDeviceTeardownSpec.mjs
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const HERE = dirname(fileURLToPath(import.meta.url));
const WEBGPU = resolve(HERE, "../../../Source/Renderer/WebGPU");
const CORE_SOURCE = resolve(HERE, "../../../../core/Source");

const MAKE = [
  "const make = () =>",
  "  new Proxy(function () {}, {",
  "    get: (t, k) => (typeof k === 'symbol' ? undefined : make()),",
  "    apply: () => make(),",
  "    construct: () => make(),",
  "  });",
].join("\n");

const readLf = (file) => readFileSync(file, "utf8").split("\r\n").join("\n");

/**
 * The bindings `source` takes from `specifier`, as
 * `{ names: Set<string>, hasDefault: boolean }`.
 */
function importedBindings(source, specifier) {
  const names = new Set();
  let hasDefault = false;
  const re = /import\s+(type\s+)?([\s\S]*?)\s+from\s+"([^"]+)"/g;
  for (const [, isType, clause, from] of source.matchAll(re)) {
    if (from !== specifier || isType) {
      continue;
    }
    const braces = clause.match(/\{([\s\S]*)\}/);
    const head = clause
      .replace(/\{[\s\S]*\}/, "")
      .replace(/,/g, " ")
      .trim();
    if (head && !head.startsWith("*")) {
      hasDefault = true;
    }
    if (braces) {
      for (const raw of braces[1].split(",")) {
        const entry = raw.trim();
        if (!entry || entry.startsWith("type ")) {
          continue;
        }
        names.add(entry.split(/\s+as\s+/)[0].trim());
      }
    }
  }
  return { names, hasDefault };
}

/** `@cesium/core` for one importer: each name from its own core module. */
function coreShim(importerSource) {
  const { names } = importedBindings(importerSource, "@cesium/core");
  const lines = [];
  for (const name of names) {
    const file = resolve(CORE_SOURCE, `${name}.js`);
    if (!existsSync(file)) {
      throw new Error(`@cesium/core shim: no module for ${name} (${file})`);
    }
    lines.push(
      `export { default as ${name} } from ${JSON.stringify(file.split("\\").join("/"))};`,
    );
  }
  return lines.join("\n");
}

/**
 * Bundles `entrySource` (resolved from the WebGPU directory) and imports it.
 *
 * @param {string} entrySource The entry module's source.
 * @param {object} [options] Options.
 * @param {string[]} [options.stubAllFrom] Absolute paths of importers whose
 *   relative imports are all stubbed, except those named in `fakes`.
 * @param {Record<string, string>} [options.fakes] ESM sources keyed by an
 *   import specifier exactly as written.
 */
async function load(entrySource, { stubAllFrom = [], fakes = {} } = {}) {
  const stubbing = new Set(stubAllFrom.map((p) => resolve(p)));
  const result = await build({
    stdin: {
      contents: entrySource,
      resolveDir: WEBGPU,
      sourcefile: "device-teardown-entry.ts",
      loader: "ts",
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    target: "es2022",
    logLevel: "silent",
    plugins: [
      {
        name: "device-teardown-spec",
        setup(pluginBuild) {
          pluginBuild.onResolve({ filter: /.*/ }, (args) => {
            if (Object.hasOwn(fakes, args.path)) {
              return { path: args.path, namespace: "fake" };
            }
            if (args.path === "@cesium/core") {
              return { path: args.importer, namespace: "core-shim" };
            }
            if (/(^|\/)Shaders\/.+\.js$/.test(args.path)) {
              return { path: args.path, namespace: "empty-shader" };
            }
            if (
              args.path.startsWith(".") &&
              stubbing.has(resolve(args.importer))
            ) {
              return {
                path: `${args.importer}|${args.path}`,
                namespace: "stub",
              };
            }
            return undefined;
          });
          pluginBuild.onLoad({ filter: /.*/, namespace: "fake" }, (args) => ({
            contents: fakes[args.path],
            loader: "js",
          }));
          pluginBuild.onLoad(
            { filter: /.*/, namespace: "core-shim" },
            (args) => ({
              contents: coreShim(readLf(args.path)),
              loader: "js",
              resolveDir: CORE_SOURCE,
            }),
          );
          pluginBuild.onLoad(
            { filter: /.*/, namespace: "empty-shader" },
            () => ({ contents: 'export default "";', loader: "js" }),
          );
          pluginBuild.onLoad({ filter: /.*/, namespace: "stub" }, (args) => {
            const cut = args.path.lastIndexOf("|");
            const importer = args.path.slice(0, cut);
            const specifier = args.path.slice(cut + 1);
            const { names, hasDefault } = importedBindings(
              readLf(importer),
              specifier,
            );
            const lines = [MAKE];
            for (const name of names) {
              lines.push(`export const ${name} = make();`);
            }
            if (hasDefault) {
              lines.push("export default make();");
            }
            return { contents: lines.join("\n"), loader: "js" };
          });
          pluginBuild.onLoad({ filter: /\.(ts|js)$/ }, (args) => {
            if (args.path.includes("node_modules")) {
              return undefined;
            }
            return {
              contents: readLf(args.path),
              loader: args.path.endsWith(".ts") ? "ts" : "js",
            };
          });
        },
      },
    ],
  });
  const code = result.outputFiles[0].text;
  return import(
    `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`
  );
}

// WebGPU usage flags are absent in Node; the modules under test only pass
// them through to the fake device.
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
globalThis.GPUTextureUsage ??= {
  COPY_SRC: 1,
  COPY_DST: 2,
  TEXTURE_BINDING: 4,
  STORAGE_BINDING: 8,
  RENDER_ATTACHMENT: 16,
};
globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };

/** A GPU object that counts its `destroy()` calls. */
function makeHandle(kind, label) {
  return {
    kind,
    label,
    destroyCount: 0,
    destroy() {
      this.destroyCount += 1;
    },
    createView() {
      return { kind: "view", label };
    },
  };
}

/** A fake `GPUDevice` recording every buffer and texture it creates. */
function makeDevice(name) {
  const created = [];
  const track = (handle) => {
    created.push(handle);
    return handle;
  };
  return {
    name,
    created,
    queue: { writeBuffer() {}, writeTexture() {}, submit() {} },
    createBuffer: (d) => track(makeHandle("buffer", d?.label)),
    createTexture: (d) => track(makeHandle("texture", d?.label)),
    createBindGroupLayout: (d) => ({ kind: "bgl", label: d?.label }),
    createShaderModule: (d) => ({ kind: "module", label: d?.label }),
    createPipelineLayout: () => ({ kind: "pipeline-layout" }),
    createComputePipeline: (d) => ({
      kind: "compute-pipeline",
      label: d?.label,
    }),
    createRenderPipeline: (d) => ({ kind: "render-pipeline", label: d?.label }),
    createBindGroup: (d) => ({ kind: "bind-group", label: d?.label }),
    createSampler: () => ({ kind: "sampler" }),
  };
}

/** Memoises a loader so a module is bundled once, on first use. */
function once(loader) {
  let loaded;
  return () => (loaded ??= loader());
}

const leaseModule = once(() =>
  load(
    [
      'export { releaseDeviceCachesForContext } from "./WebGPUDeviceCacheLease.js";',
      'export { retainEffectsPlaceholderCacheForContext } from "./WebGPUEffectsBindGroup.js";',
      'export { getOrCreateSurfaceTrackClipmap } from "./WebGPUSurfaceTrackClipmap.js";',
      'export { getClusteredLightingPlaceholders } from "./WebGPUClusteredLightingBGL.js";',
    ].join("\n"),
  ),
);

/** One device shared by two contexts, with both per-device caches built. */
async function sharedDevice() {
  const m = await leaseModule();
  const device = makeDevice("shared");
  const first = { id: "ctx-first" };
  const second = { id: "ctx-second" };
  m.retainEffectsPlaceholderCacheForContext(device, first);
  m.retainEffectsPlaceholderCacheForContext(device, second);
  const track = m.getOrCreateSurfaceTrackClipmap(device);
  const clustered = m.getClusteredLightingPlaceholders(device);
  return { m, device, first, second, track, clustered };
}

test("the last context on a device releases its surface-track clipmap and clustered-lighting placeholders", async () => {
  const { m, device, first, second, track, clustered } = await sharedDevice();

  assert.equal(m.releaseDeviceCachesForContext(device, first), false);
  assert.equal(
    track.cellBuffer.destroyCount + track.ubo.destroyCount,
    0,
    "an earlier owner's release must leave the clipmap to the context still drawing with it",
  );
  assert.equal(m.getOrCreateSurfaceTrackClipmap(device), track);
  assert.equal(m.getClusteredLightingPlaceholders(device), clustered);

  assert.equal(m.releaseDeviceCachesForContext(device, second), true);
  assert.equal(
    track.cellBuffer.destroyCount,
    1,
    "the last owner's release destroys the clipmap's 16 MiB cell buffer once",
  );
  assert.equal(track.ubo.destroyCount, 1, "and its uniform buffer once");
  assert.notEqual(
    m.getOrCreateSurfaceTrackClipmap(device),
    track,
    "the device's clipmap entry is gone: the next request builds a new one",
  );
  assert.notEqual(
    m.getClusteredLightingPlaceholders(device),
    clustered,
    "the device's clustered-lighting placeholder entry is gone: the next request builds new ones",
  );
});

test("a repeated release destroys nothing twice", async () => {
  const { m, device, first, second, track } = await sharedDevice();
  m.releaseDeviceCachesForContext(device, first);
  m.releaseDeviceCachesForContext(device, second);
  assert.equal(m.releaseDeviceCachesForContext(device, second), false);
  assert.equal(m.releaseDeviceCachesForContext(device, first), false);
  assert.equal(track.cellBuffer.destroyCount, 1);
  assert.equal(track.ubo.destroyCount, 1);
});

test("releasing one device leaves another device's caches alone", async () => {
  const { m, device, first, second } = await sharedDevice();
  const other = makeDevice("other");
  const owner = { id: "ctx-other" };
  m.retainEffectsPlaceholderCacheForContext(other, owner);
  const otherTrack = m.getOrCreateSurfaceTrackClipmap(other);
  const otherClustered = m.getClusteredLightingPlaceholders(other);
  m.releaseDeviceCachesForContext(device, first);
  m.releaseDeviceCachesForContext(device, second);
  assert.equal(otherTrack.cellBuffer.destroyCount, 0);
  assert.equal(m.getOrCreateSurfaceTrackClipmap(other), otherTrack);
  assert.equal(m.getClusteredLightingPlaceholders(other), otherClustered);
});

// ---------------------------------------------------------------------------
// The context's three release sites.

const LEASE_FAKE = [
  "export const leaseCalls = (globalThis.__deviceTeardownLeaseCalls ??= []);",
  "export function releaseDeviceCachesForContext(device, owner) {",
  "  leaseCalls.push({ device, owner });",
  "  return true;",
  "}",
].join("\n");

const contextModule = once(() =>
  load(
    'export { WebGPUContext } from "./WebGPUContext.js";\nexport { leaseCalls } from "./WebGPUDeviceCacheLease.js";',
    {
      stubAllFrom: [resolve(WEBGPU, "WebGPUContext.ts")],
      fakes: { "./WebGPUDeviceCacheLease.js": LEASE_FAKE },
    },
  ),
);

/**
 * A bare context object: the class's prototype with only the fields the
 * release paths read before they reach the device lease. A field it does not
 * set reads as a Proxy stub through the stubbed base class, so a counter or a
 * collection the path touches outside its per-step guard must be set here.
 */
async function bareContext(device) {
  const { WebGPUContext, leaseCalls } = await contextModule();
  leaseCalls.length = 0;
  const context = Object.create(WebGPUContext.prototype);
  const noop = () => {};
  Object.assign(context, {
    _isDestroyed: false,
    _device: device,
    _deviceFromPool: true,
    _options: {},
    _pendingTextureMipJobs: [],
    _pendingPreFrameCommandBuffers: [],
    _pendingTextureDestroys: [],
    _gpuCullerByFrustum: new Map(),
    _gpuCullerByFrustumInitializing: new Set(),
    _gpuCullerByCascade: new Map(),
    _gpuCullerByCascadeInitializing: new Set(),
    _vertexAttribDivisors: [],
    _pointCloudLODInitializationToken: 0,
    _cacheRegistry: { clearAll: noop, clear: noop },
    _gl: {
      invalidateCompatibilityTextureHandles: noop,
      invalidateCompatibilityBufferHandles: noop,
      destroyCompatibilityTextureHandles: noop,
      destroyCompatibilityBufferHandles: noop,
    },
    _drainAfterCommandEncoderSubmitCallbacks: noop,
    _drainAfterFrameSubmitCallbacks: noop,
    _installShaderValidation: noop,
    _fireDeviceInvalidated: noop,
  });
  return { context, leaseCalls };
}

function leaseCallsFor(leaseCalls, device, context) {
  return leaseCalls.filter(
    (call) => call.device === device && call.owner === context,
  ).length;
}

test("context destroy releases the device-cache lease for its device once", async () => {
  const device = makeDevice("destroyed");
  const { context, leaseCalls } = await bareContext(device);
  try {
    context.destroy();
  } catch {
    // The bare context lacks fields unrelated to the lease; destroy keeps
    // releasing after each failure and rethrows the first at the end.
  }
  assert.equal(
    leaseCallsFor(leaseCalls, device, context),
    1,
    "destroy must release this context's lease on its device",
  );
  try {
    context.destroy();
  } catch {
    // As above.
  }
  assert.equal(
    leaseCallsFor(leaseCalls, device, context),
    1,
    "a second destroy releases nothing",
  );
});

test("device-loss recovery releases the lease on the lost device", async () => {
  const lost = makeDevice("lost");
  const replacement = makeDevice("replacement");
  const { context, leaseCalls } = await bareContext(replacement);
  try {
    context._clearAllCaches(lost);
  } catch {
    // Fields unrelated to the lease may be missing after the release site.
  }
  assert.equal(
    leaseCallsFor(leaseCalls, lost, context),
    1,
    "recovery must release this context's lease on the lost device",
  );
  assert.equal(
    leaseCallsFor(leaseCalls, replacement, context),
    0,
    "recovery must not release the replacement device",
  );
});

test("recovery-candidate rollback releases the lease on the candidate device", async () => {
  const candidate = makeDevice("candidate");
  const { context, leaseCalls } = await bareContext(null);
  try {
    context._rollbackRecoveredDevice(candidate);
  } catch {
    // As above.
  }
  assert.equal(
    leaseCallsFor(leaseCalls, candidate, context),
    1,
    "rollback must release this context's lease on the discarded candidate",
  );
});

// ---------------------------------------------------------------------------
// The ocean's underwater god-ray pass.

const oceanModule = once(() =>
  load(
    [
      "export {",
      "  destroyOceanGpuHandles,",
      "  destroyUnderwaterVolumePassHandles,",
      '} from "./WebGPUOceanLifecycle.js";',
    ].join("\n"),
  ),
);

const UNDERWATER_RESET = Object.freeze({
  underwaterQuarterTexture: null,
  underwaterQuarterSampleView: null,
  underwaterQuarterStorageView: null,
  underwaterUpsampledTexture: null,
  underwaterUpsampledSampleView: null,
  underwaterUpsampledStorageView: null,
  underwaterQuarterWidth: 0,
  underwaterQuarterHeight: 0,
  underwaterFullWidth: 0,
  underwaterFullHeight: 0,
  underwaterParamsBuffer: null,
  underwaterMarchBGL: null,
  underwaterUpsampleBGL: null,
  underwaterMarchPipeline: null,
  underwaterUpsamplePipeline: null,
  underwaterPipelinesReady: false,
  underwaterPipelinesRequested: false,
  underwaterPipelinesFailed: false,
  underwaterMarchBindGroup: null,
  underwaterUpsampleBindGroup: null,
  underwaterGodRaysView: null,
  underwaterGodRaysActive: false,
  _lastUnderwaterDepthView: undefined,
  _lastUnderwaterSlopeView: undefined,
  _lastUnderwaterGodRaysView: undefined,
  _lastCdlodUnderwaterGodRaysView: undefined,
  _underwaterPassInFlight: false,
  _underwaterReentryLogged: false,
  _underwaterMissingSlopeLogged: false,
  _underwaterCompositeActive: false,
  underwaterCompositeBGL: null,
  underwaterCompositeBindGroup: null,
  underwaterCompositePipelines: null,
  _lastUnderwaterCompositeUpsampledView: null,
  _lastUnderwaterCompositeParamsBuffer: null,
});

/** An ocean cache with a live underwater pass and nothing else allocated. */
function submergedOceanCache() {
  const quarter = makeHandle("texture", "quarter");
  const upsampled = makeHandle("texture", "upsampled");
  const params = makeHandle("buffer", "params");
  const marker = (label) => ({ label });
  const cache = {
    field1: [],
    field2: [],
    foamHistory: [],
    stepBuffers: [],
    mipStepBuffers: [],
    spdMipParamsBuffers: [],
    underwaterQuarterTexture: quarter,
    underwaterQuarterSampleView: marker("quarter-sample"),
    underwaterQuarterStorageView: marker("quarter-storage"),
    underwaterUpsampledTexture: upsampled,
    underwaterUpsampledSampleView: marker("upsampled-sample"),
    underwaterUpsampledStorageView: marker("upsampled-storage"),
    underwaterQuarterWidth: 480,
    underwaterQuarterHeight: 270,
    underwaterFullWidth: 1920,
    underwaterFullHeight: 1080,
    underwaterParamsBuffer: params,
    underwaterMarchBGL: marker("march-bgl"),
    underwaterUpsampleBGL: marker("upsample-bgl"),
    underwaterMarchPipeline: marker("march-pipeline"),
    underwaterUpsamplePipeline: marker("upsample-pipeline"),
    underwaterPipelinesReady: true,
    underwaterPipelinesRequested: true,
    underwaterPipelinesFailed: true,
    underwaterMarchBindGroup: marker("march-bg"),
    underwaterUpsampleBindGroup: marker("upsample-bg"),
    underwaterGodRaysView: marker("god-rays"),
    underwaterGodRaysActive: true,
    _lastUnderwaterDepthView: marker("depth"),
    _lastUnderwaterSlopeView: marker("slope"),
    _lastUnderwaterGodRaysView: marker("god-rays"),
    _lastCdlodUnderwaterGodRaysView: marker("god-rays"),
    _underwaterPassInFlight: true,
    _underwaterReentryLogged: true,
    _underwaterMissingSlopeLogged: true,
    _underwaterCompositeActive: true,
    underwaterCompositeBGL: marker("composite-bgl"),
    underwaterCompositeBindGroup: marker("composite-bg"),
    underwaterCompositePipelines: new Map([["rgba16float", marker("p")]]),
    _lastUnderwaterCompositeUpsampledView: marker("upsampled-sample"),
    _lastUnderwaterCompositeParamsBuffer: params,
  };
  return { cache, handles: [quarter, upsampled, params] };
}

function assertUnderwaterReset(cache) {
  for (const [field, expected] of Object.entries(UNDERWATER_RESET)) {
    assert.equal(cache[field], expected, `${field} must be reset`);
  }
}

test("ocean teardown releases the underwater pass's handles exactly once and resets every underwater field", async () => {
  const { destroyOceanGpuHandles } = await oceanModule();
  const { cache, handles } = submergedOceanCache();
  destroyOceanGpuHandles(cache);
  for (const handle of handles) {
    assert.equal(
      handle.destroyCount,
      1,
      `the underwater ${handle.label} ${handle.kind} is destroyed exactly once`,
    );
  }
  assertUnderwaterReset(cache);
});

test("the underwater teardown helper alone resets the god-ray view memos the surface bind groups compare", async () => {
  const { destroyUnderwaterVolumePassHandles } = await oceanModule();
  const { cache, handles } = submergedOceanCache();
  destroyUnderwaterVolumePassHandles(cache);
  for (const handle of handles) {
    assert.equal(handle.destroyCount, 1);
  }
  assertUnderwaterReset(cache);
});
