import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import ts from "typescript";

let root = path.dirname(fileURLToPath(import.meta.url));
while (!fs.existsSync(path.join(root, "packages/engine/Source"))) {
  const parent = path.dirname(root);
  assert.notEqual(parent, root);
  root = parent;
}
const engine = path.join(root, "packages/engine/Source");
const renderer = path.join(engine, "Renderer/WebGPU");
const overrideFile = process.env.CLOUD_SPATIAL_PROXY_INPUT_OVERRIDES;
const overrides = overrideFile
  ? JSON.parse(fs.readFileSync(overrideFile, "utf8"))
  : {};
const work = await import(
  pathToFileURL(
    path.join(
      root,
      "Tools/visual-regression/cloud-work-budget-integration-support.mjs",
    ),
  )
);
export const { deferred, settle, asynchronousRetirements } = work;
export { root, engine, renderer };
const imports = {
  "WebGPUCloudNoisePreparation.ts": [
    "./WebGPUCloudNoiseResources.js",
    "./WebGPUCloudNoisePipelines.js",
  ],
  "WebGPUCloudMaterialFlowLayout.ts": [
    "../../Scene/Weather/CloudMaterialFlow.js",
  ],
  "WebGPUCloudMaterialFlow.ts": [
    "../../Core/JulianDate.js",
    "../../Scene/Weather/CloudMaterialFlow.js",
    "../../Scene/Weather/CloudMaterialFlow.js",
    "./WebGPUCloudMaterialFlowLayout.js",
  ],
  "WebGPUCloudSpatialProxyInputLayout.ts": [
    "./WebGPUCloudWeatherMaterialLayout.js",
    "./WebGPUCloudMaterialFlowLayout.js",
    "../../Scene/Weather/WeatherProvider.js",
    "./WebGPUCloudSpatialProxyTypes.js",
  ],
  "WebGPUCloudSpatialProxyInputs.ts": [
    "./WebGPUCloudInputMemory.js",
    "./WebGPUCloudWorkBudgets.js",
    "./WebGPUCloudMemoryUsage.js",
    "./WebGPUCloudNoisePreparation.js",
    "./WebGPUCloudNoiseResources.js",
    "./WebGPUCloudSpatialProxyRequest.js",
    "./WebGPUCloudSpatialProxyInputLayout.js",
    "./WebGPUCloudWeatherMaterialLayout.js",
    "./WebGPUCloudCommands.js",
    "./WebGPUCloudCommandLedger.js",
    "./WebGPUCloudSpatialProxy.js",
    "./WebGPUCloudSpatialProxyTypes.js",
  ],
};
let serial = 0;
export function subject(relative) {
  const absolute = overrides[relative] ?? path.join(engine, relative);
  return fs.readFileSync(absolute, "utf8").replace(/\r\n/g, "\n");
}

export function noiseFlushGuard(source) {
  const parsed = ts.createSourceFile(
    "NoisePreparation.ts",
    source,
    ts.ScriptTarget.Latest,
    true,
  );
  const owner = parsed.statements.find(
    (node) =>
      ts.isClassDeclaration(node) &&
      node.name?.text === "CloudNoisePreparation",
  );
  assert(owner);
  const method = owner.members.find(
    (node) =>
      ts.isMethodDeclaration(node) &&
      node.name.getText(parsed) === "flushEpoch",
  );
  assert(method?.body);
  const guard = method.body.statements[0];
  assert(ts.isIfStatement(guard));
  return source.slice(guard.getStart(parsed), guard.end);
}
export async function loadInputs(mutations = [], producer = false) {
  const applied = new Set(),
    loaded = new Map();
  const entries = [
    "WebGPUCloudSpatialProxyInputs",
    "WebGPUCloudNoisePreparation",
    "WebGPUCloudMaterialFlow",
    "WebGPUCloudMaterialFlowLayout",
    "WebGPUCloudSpatialProxyInputLayout",
    "WebGPUCloudWeatherMaterialLayout",
    "WebGPUCloudWorkBudgets",
    "WebGPUCloudMemoryUsage",
    "WebGPUCloudCommands",
    "WebGPUCloudCommandLedger",
    "WebGPUDeferredResourceDestroy",
  ];
  if (producer)
    entries.push("WebGPUCloudSpatialProxy", "WebGPUCloudSpatialProxyView");
  const result = await build({
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    metafile: true,
    logLevel: "silent",
    stdin: {
      resolveDir: root,
      contents: entries
        .map(
          (name) =>
            `export * from "./packages/engine/Source/Renderer/WebGPU/${name}.ts";`,
        )
        .concat([
          'export * from "./packages/engine/Source/Scene/Weather/WeatherCloudMaterialCodec.ts";',
          'export * from "./packages/engine/Source/Scene/Weather/WeatherProvider.ts";',
          'export * from "./packages/engine/Source/Scene/Weather/SynopticWeatherSource.ts";',
          'export {ShaderDefineHi as H,ShaderDefineExt as E} from "./packages/engine/Source/Renderer/WebGPU/WebGPUShaderDefines.ts";',
          'export {CLOUD_QF_NOISE_BAKED,CLOUD_QF_HIGH_PRECISION,CLOUD_QF_PLANET_DENSITY} from "./packages/engine/Source/Renderer/WebGPU/WebGPUCloudTierPresets.ts";',
        ])
        .join("\n"),
    },
    plugins: [
      {
        name: "actual-input-owner-and-current-companions",
        setup(b) {
          b.onResolve({ filter: /\.[jt]s$/ }, (args) => {
            if (!args.path.startsWith(".") && !path.isAbsolute(args.path))
              return;
            const absolute = path.resolve(args.resolveDir, args.path);
            let relative = path
              .relative(engine, absolute)
              .replaceAll(String.fromCharCode(92), "/");
            if (relative.startsWith("Shaders/")) {
              relative = relative.replace(/\.js$/, ".wgsl");
              return {
                path: path.join(engine, relative),
                namespace: "raw-wgsl",
              };
            }
            const typed = relative.replace(/\.js$/, ".ts");
            if (overrides[typed]) return { path: path.join(engine, typed) };
          });
          b.onLoad({ filter: /.*/, namespace: "raw-wgsl" }, (args) => {
            const relative = path
              .relative(engine, args.path)
              .replaceAll(String.fromCharCode(92), "/");
            const physical = overrides[relative] ?? args.path;
            loaded.set(relative, physical);
            return {
              contents: `export default ${JSON.stringify(fs.readFileSync(physical, "utf8"))};`,
              loader: "js",
            };
          });
          b.onLoad({ filter: /\.[jt]s$/ }, (args) => {
            const relative = path
              .relative(engine, args.path)
              .replaceAll(String.fromCharCode(92), "/");
            const physical = overrides[relative] ?? args.path;
            let source = fs
              .readFileSync(physical, "utf8")
              .replace(/\r\n/g, "\n");
            for (const [index, mutation] of mutations.entries()) {
              if (path.basename(args.path) !== mutation.file) continue;
              assert.equal(
                source.split(mutation.before).length - 1,
                1,
                "unique actual-site mutant",
              );
              source = source.replace(mutation.before, () => mutation.after);
              applied.add(index);
            }
            const expected = imports[path.basename(args.path)];
            if (expected) {
              const parsed = ts.createSourceFile(
                args.path,
                source,
                ts.ScriptTarget.Latest,
                true,
              );
              assert.equal(
                parsed.parseDiagnostics.length,
                0,
                "valid actual Source before behavior",
              );
              const actual = [];
              function inspect(node) {
                if (
                  ts.isImportDeclaration(node) ||
                  ts.isExportDeclaration(node)
                ) {
                  if (node.moduleSpecifier) {
                    assert(ts.isStringLiteral(node.moduleSpecifier));
                    actual.push(node.moduleSpecifier.text);
                  }
                } else if (
                  ts.isImportEqualsDeclaration(node) ||
                  (ts.isCallExpression(node) &&
                    (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
                      (ts.isIdentifier(node.expression) &&
                        node.expression.text === "require")))
                ) {
                  assert.fail("Undeclared input-owner module loading form.");
                }
                ts.forEachChild(node, inspect);
              }
              inspect(parsed);
              assert.deepEqual(
                actual,
                expected,
                "fail-closed actual input import census",
              );
            }
            loaded.set(relative, physical);
            return {
              contents: source,
              loader: args.path.endsWith(".ts") ? "ts" : "js",
              resolveDir: path.dirname(args.path),
            };
          });
        },
      },
    ],
  });
  assert.equal(
    applied.size,
    mutations.length,
    "every mutant reached its real loaded module",
  );
  const api = await import(
    "data:text/javascript;base64," +
      Buffer.from(result.outputFiles[0].text + "\n// " + serial++).toString(
        "base64",
      )
  );
  return { api, loaded, inputs: result.metafile.inputs };
}

export function gpuFixture() {
  const loss = deferred(),
    native = [],
    writes = [],
    pipelines = [];
  let creates = 0,
    uploads = 0;
  const device = {
    lost: loss.promise,
    limits: {
      maxTextureDimension2D: 8192,
      maxTextureDimension3D: 2048,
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
    failCreate: -1,
    failWrite: -1,
    failView: false,
    deferPipelines: false,
    createBuffer(descriptor) {
      return allocate(descriptor, false);
    },
    createTexture(descriptor) {
      return allocate(descriptor, true);
    },
    createSampler(descriptor) {
      return Object.freeze({ ...descriptor });
    },
    createShaderModule(descriptor) {
      return descriptor;
    },
    createBindGroupLayout(descriptor) {
      return descriptor;
    },
    createPipelineLayout(descriptor) {
      return descriptor;
    },
    createBindGroup(descriptor) {
      return descriptor;
    },
    createComputePipeline() {
      throw new Error("Synchronous pipeline creation is forbidden.");
    },
    createComputePipelineAsync(descriptor) {
      if (!device.deferPipelines) return Promise.resolve(descriptor);
      const gate = deferred();
      pipelines.push(gate);
      return gate.promise.then(() => descriptor);
    },
    createCommandEncoder() {
      return {
        beginComputePass() {
          return {
            setPipeline() {},
            setBindGroup() {},
            dispatchWorkgroups() {},
            end() {},
          };
        },
        finish() {
          return {};
        },
        copyTextureToTexture() {
          throw new Error("Native input copies are forbidden.");
        },
        copyBufferToBuffer() {
          throw new Error("Native input copies are forbidden.");
        },
      };
    },
    queue: {
      submit() {},
      onSubmittedWorkDone() {
        return Promise.resolve();
      },
      writeBuffer(buffer, offset, data) {
        beforeWrite();
        assert(buffer.usage & GPUBufferUsage.COPY_DST);
        const bytes = byteView(data);
        buffer.data.set(bytes, offset);
        writes.push({
          kind: "buffer",
          resource: buffer,
          offset,
          bytes: bytes.slice(),
        });
      },
      writeTexture(destination, data, layout, size) {
        beforeWrite();
        assert(destination.texture.usage & GPUTextureUsage.COPY_DST);
        writes.push({
          kind: "texture",
          resource: destination.texture,
          destination,
          layout,
          size,
          bytes: byteView(data).slice(),
        });
      },
    },
  };
  function beforeWrite() {
    if (uploads++ === device.failWrite)
      throw new Error("Injected upload failure.");
  }
  function allocate(descriptor, isTexture) {
    if (creates++ === device.failCreate)
      throw new Error("Injected allocation failure.");
    let resource;
    if (isTexture) {
      const s = descriptor.size,
        width = Array.isArray(s) ? s[0] : s.width,
        height = (Array.isArray(s) ? s[1] : s.height) ?? 1,
        depth = (Array.isArray(s) ? s[2] : s.depthOrArrayLayers) ?? 1;
      resource = work.texture({
        ...descriptor,
        width,
        height,
        depthOrArrayLayers: depth,
        mipLevelCount: descriptor.mipLevelCount ?? 1,
        dimension: descriptor.dimension ?? "2d",
        sampleCount: descriptor.sampleCount ?? 1,
      });
      resource.createView = (options = {}) => {
        if (device.failView) throw new Error("Injected view failure.");
        return Object.freeze({ texture: resource, ...options });
      };
    } else {
      resource = {
        ...work.buffer(descriptor.size),
        ...descriptor,
        data: new Uint8Array(descriptor.size),
      };
    }
    native.push(resource);
    return resource;
  }
  return {
    device,
    loss,
    native,
    writes,
    pipelines,
    get creates() {
      return creates;
    },
    get uploads() {
      return uploads;
    },
  };
}
export function byteView(data) {
  return data instanceof ArrayBuffer
    ? new Uint8Array(data)
    : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}
export async function bakedNoise(
  api,
  gpu,
  perlinWorley = false,
  retire = (texture) => texture.destroy(),
) {
  const owner = new api.CloudNoisePreparation(gpu.device, retire);
  for (let turn = 0; turn < 20; turn++) {
    const noise = owner.prepare(perlinWorley);
    if (noise) return { owner, noise };
    await settle();
  }
  assert.fail("Actual cloud noise did not become ready.");
}
export function flowField(levels = 1) {
  const width = 8,
    height = 4,
    count = width * height;
  const displacement = new Float32Array(count * 4 * levels),
    velocity = displacement.slice();
  for (let level = 0; level < levels; level++)
    for (let cell = 0; cell < count; cell++) {
      displacement.set(
        [level + cell / 10, 2 * cell, -cell, 0],
        (level * count + cell) * 4,
      );
      velocity.set(
        [cell / 5, -level - cell, cell / 20, 0],
        (level * count + cell) * 4,
      );
    }
  return {
    width,
    height,
    timeMs: 1000,
    epochTimeMs: 0,
    displacement,
    velocity,
    ...(levels > 1
      ? { altitudes: Float32Array.from({ length: levels }, (_, i) => i * 1000) }
      : {}),
  };
}
export function material(api, width = 4, height = 2) {
  const values = new Float32Array(width * height * 9);
  for (let cell = 0; cell < width * height; cell++)
    values.set([1, 0.6, 0.4, 0.5, 0.7, 0.3, 0.2, 0.8, 0.4], cell * 9);
  return api.encodeWeatherCloudMaterial(values, width, height);
}
export function requestFixture(
  api,
  gpu,
  baked,
  {
    width = 8,
    height = 4,
    typed = false,
    vertical = false,
    populations = false,
    geographic = false,
    transition = false,
    perlinWorley = false,
  } = {},
) {
  const weather = new Uint8Array(width * height * 4).fill(64);
  const publication = {
    width,
    height,
    contentVersion: 1,
    timeMs: 1000,
    bytes: weather,
    validTime: "1970-01-01T00:00:01.000Z",
    presentWeather: null,
    packStats: {},
    ...(vertical
      ? {
          vertical: {
            bytes: weather.slice(),
            minimumBase: 1000,
            maximumTop: 4000,
          },
        }
      : {}),
    ...(typed ? { material: material(api) } : {}),
    ...(populations
      ? {
          layers: {
            bytes: new Uint8Array(width * height * 36).fill(96),
            bounds: Array.from({ length: 3 }, () => ({
              minimumBase: 1000,
              maximumTop: 4000,
            })),
            ...(typed
              ? {
                  materials: [
                    material(api),
                    material(api, 2, 2),
                    material(api, 1, 1),
                  ],
                }
              : {}),
          },
        }
      : {}),
    ...(geographic ? { flow: flowField(2) } : {}),
  };
  const data = new Float32Array(196);
  data[40] = 1000;
  data[41] = 4000;
  data[42] = 6378137;
  data[62] = 6356752;
  data.set(
    [
      Math.fround(-Math.PI),
      Math.fround(-Math.PI / 2),
      Math.fround(2 * Math.PI),
      Math.fround(Math.PI),
    ],
    68,
  );
  data[74] =
    api.CLOUD_QF_NOISE_BAKED |
    api.CLOUD_QF_HIGH_PRECISION |
    api.CLOUD_QF_PLANET_DENSITY;
  data[96] = 1;
  data[177] = Number(geographic);
  let current = true;
  const inputs = {
    device: gpu.device,
    resourceGeneration: 1,
    source: "actual-density-source",
    definesHi:
      (vertical ? api.H.CLOUD_WEATHER_VERTICAL : 0) |
      (populations ? api.H.CLOUD_WEATHER_POPULATIONS : 0) |
      (geographic ? api.H.CLOUD_GEOGRAPHIC_WIND : 0) |
      (transition ? api.H.CLOUD_WEATHER_TRANSITION : 0),
    definesExt: typed ? api.E.CLOUD_WEATHER_MATERIAL : 0,
    sampledTextures: transition ? 4 : 3,
    storageBuffers: Number(typed) + Number(geographic),
    shape: perlinWorley
      ? baked.noise.shapePWSampleView
      : baked.noise.shapeSampleView,
    detail: baked.noise.detailSampleView,
    noiseSampler: baked.noise.sampler3d,
    shapeKey: perlinWorley
      ? baked.noise.shapePWTexture
      : baked.noise.shapeTexture,
    detailKey: baked.noise.detailTexture,
    noiseGeneration: 1,
    weather: {},
    weatherSampler: {},
    publication,
    materialGeneration: Number(typed),
    typedMaterials: typed,
    populations,
    vertical,
    geographic,
    transition,
    current: () => current,
  };
  if (transition) {
    inputs.previousPublication = {
      ...publication,
      contentVersion: 0,
      timeMs: 0,
      bytes: weather.slice(),
    };
    inputs.previousWeather = {};
  }
  if (typed) {
    const layout = api.cloudSpatialProxyInputLayout(inputs);
    inputs.materialBuffer = gpu.device.createBuffer({
      label: "Detailed non-copyable material",
      size: layout.material.bytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
  }
  return {
    request: {
      inputs,
      data,
      wind: [0, 0, 0],
      options: {
        cloudSpatialHlod: true,
        cloudSpatialProxyWidth: 128,
        cloudSpatialProxyRowsPerFrame: 64,
      },
    },
    source: {
      noiseOwner: baked.owner,
      noise: baked.noise,
      perlinWorley,
      materialCoherent: typed,
    },
    invalidate() {
      current = false;
    },
  };
}

export async function assertReentrantRetirement(api) {
  for (const scenario of [
    { mode: "destroy", held: false, throws: false },
    { mode: "retryRetirement", held: false, throws: false },
    { mode: "destroy", held: true, throws: false },
    { mode: "retryRetirement", held: true, throws: false },
    { mode: "destroy", held: true, throws: true },
    { mode: "retryRetirement", held: true, throws: true },
  ]) {
    const gpu = gpuFixture(),
      calls = [];
    let owner,
      reentered = false,
      fail = scenario.throws;
    const target = scenario.throws ? "CloudNoise_Detail" : "CloudNoise_Shape";
    const baked = await bakedNoise(api, gpu, true, (texture) => {
      calls.push(texture.label);
      if (!reentered && texture.label === target) {
        reentered = true;
        owner[scenario.mode]();
      }
      if (fail && texture.label === target)
        throw new Error("injected reentrant retirement failure");
      texture.destroy();
    });
    owner = baked.owner;
    const resources = [
      baked.noise.shapeTexture,
      baked.noise.shapePWTexture,
      baked.noise.detailTexture,
    ];
    const lease = scenario.held ? owner.retain(baked.noise, true) : null;
    if (lease) {
      owner.destroy();
      assert.equal(calls.length, 0, "a held epoch cannot start retirement");
    }
    const retire = () => (lease ? lease.release() : owner.destroy());
    if (scenario.throws)
      assert.throws(retire, /injected reentrant retirement failure/);
    else retire();
    assert.deepEqual(
      resources.map((texture) => texture.destroys),
      scenario.throws ? [1, 1, 0] : [1, 1, 1],
      JSON.stringify({ scenario, calls }),
    );
    assert.equal(
      calls.length,
      3,
      "reentry cannot restart accepted or in-flight callbacks",
    );
    if (scenario.throws) {
      fail = false;
      owner.retryRetirement();
      assert.deepEqual(
        calls,
        [
          "CloudNoise_Shape",
          "CloudNoise_ShapePW",
          "CloudNoise_Detail",
          "CloudNoise_Detail",
        ],
        "only the actual failed callback is retried explicitly",
      );
    }
    owner.destroy();
    owner.retryRetirement();
    lease?.release();
    assert.deepEqual(
      resources.map((texture) => texture.destroys),
      [1, 1, 1],
      JSON.stringify({ scenario, calls }),
    );
    assert.equal(
      calls.length,
      scenario.throws ? 4 : 3,
      "accepted callbacks remain terminal",
    );
  }
}

export async function assertCrossEpochDrain(api) {
  for (const mode of ["destroy", "retryRetirement"]) {
    for (const scenario of [
      "success",
      "nested-failure",
      "retry-sweep-failure",
    ]) {
      const gpu = gpuFixture(),
        attempts = new Map(),
        failures = [];
      let owner,
        first = null,
        next,
        nestedRelease = null,
        reentered = false;
      let failFirst = scenario === "retry-sweep-failure",
        failNext = scenario !== "success";
      first = await bakedNoise(api, gpu, false, (texture) => {
        attempts.set(texture, (attempts.get(texture) ?? 0) + 1);
        if (texture === first.noise.shapeTexture && failFirst)
          throw new Error("first epoch failure");
        if (texture === first.noise.shapeTexture && nestedRelease) {
          const release = nestedRelease;
          nestedRelease = null;
          try {
            release();
          } catch (error) {
            failures.push(error);
          }
        }
        if (texture === next.shapeTexture && !reentered) {
          reentered = true;
          owner[mode]();
        }
        if (texture === next.shapePWTexture && failNext)
          throw new Error("next epoch failure");
        texture.destroy();
      });
      owner = first.owner;
      const old = owner.retain(first.noise, false);
      assert(old);
      for (let turn = 0; turn < 20 && !next; turn++) {
        next = owner.prepare(true);
        await settle();
      }
      assert(next?.shapePWTexture);
      const current = owner.retain(next, true);
      assert(current);
      owner.destroy();
      if (scenario === "retry-sweep-failure") {
        assert.throws(() => old.release(), /first epoch failure/);
        failFirst = false;
        nestedRelease = () => current.release();
        assert.doesNotThrow(
          () => owner.retryRetirement(),
          "a newly failed nested epoch cannot be retried again in the same sweep",
        );
      } else {
        nestedRelease = () => current.release();
        assert.doesNotThrow(() => old.release());
      }
      const resources = [
        first.noise.shapeTexture,
        first.noise.detailTexture,
        next.shapeTexture,
        next.shapePWTexture,
        next.detailTexture,
      ];
      assert.deepEqual(
        resources.map((texture) => texture.destroys),
        scenario === "success" ? [1, 1, 1, 1, 1] : [1, 1, 1, 0, 1],
        JSON.stringify({
          mode,
          scenario,
          attempts: resources.map((texture) => attempts.get(texture) ?? 0),
        }),
      );
      assert.equal(failures.length, scenario === "success" ? 0 : 1);
      if (scenario !== "success") {
        assert.equal(
          attempts.get(next.shapePWTexture),
          1,
          "a callback failure remains deferred until explicit later retry",
        );
        failNext = false;
        owner.retryRetirement();
      }
      const counts = resources.map((texture) => attempts.get(texture));
      owner.destroy();
      owner.retryRetirement();
      old.release();
      current.release();
      assert.deepEqual(
        resources.map((texture) => texture.destroys),
        [1, 1, 1, 1, 1],
      );
      assert.deepEqual(
        resources.map((texture) => attempts.get(texture)),
        counts,
        "accepted callbacks are not restarted",
      );
      assert.equal(
        owner.epochs.size,
        0,
        "no ready retired epoch is stranded after its last release",
      );
    }
  }
}
