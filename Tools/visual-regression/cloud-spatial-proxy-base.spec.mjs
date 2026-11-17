// @purpose Verifies basic cloud spatial source snapshots, bounded allocation and acknowledgement-owned leases.
// @status ACTIVE
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import crypto from "node:crypto";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const sourceRoot = path.join(root, "packages/engine/Source");
const staged = path.join(sourceRoot, "Renderer/WebGPU");
const current = path.join(sourceRoot, "Renderer/WebGPU");

async function load(mutate = (source) => source, captureDependencies = false) {
  const result = await build({
    stdin: {
      contents:
        ["Types", "Material", "Request", "Resources"]
          .map((name) => `export * from './WebGPUCloudSpatialProxy${name}.ts';`)
          .join("\n") +
        '\nexport { ShaderDefineHi, ShaderDefineExt } from "./WebGPUShaderDefines.js";' +
        '\nexport { WeatherProvider } from "../../Scene/Weather/WeatherProvider.js";' +
        '\nexport { SynopticWeatherSource } from "../../Scene/Weather/SynopticWeatherSource.js";' +
        '\nexport { weatherCloudMaterialGridSize } from "../../Scene/Weather/WeatherCloudMaterial.js";',
      resolveDir: staged,
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    platform: "node",
    write: false,
    metafile: true,
    plugins: [
      {
        name: "current-dependencies",
        setup(b) {
          b.onResolve({ filter: /\.js$/ }, (args) => {
            if (
              args.importer &&
              args.importer !== "<stdin>" &&
              !args.importer.startsWith(staged)
            )
              return;
            const leaf = path.basename(args.path).replace(/\.js$/, ".ts");
            const proposed = path.join(staged, leaf);
            if (fs.existsSync(proposed)) return { path: proposed };
            const target = path.resolve(current, args.path);
            const typescript = target.replace(/\.js$/, ".ts");
            return { path: fs.existsSync(typescript) ? typescript : target };
          });
          b.onLoad(
            { filter: /WebGPUCloudSpatialProxy(?:Request|Resources)\.ts$/ },
            (args) => ({
              contents: mutate(
                fs.readFileSync(args.path, "utf8"),
                path.basename(args.path),
              ),
              loader: "ts",
            }),
          );
        },
      },
    ],
  });
  if (captureDependencies) {
    const inputs = Object.keys(result.metafile.inputs)
      .filter((name) => name !== "<stdin>")
      .map((name) => {
        const absolute = path.resolve(name),
          bytes = fs.readFileSync(absolute);
        return {
          path: path.relative(root, absolute),
          bytes: bytes.length,
          sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
        };
      });
    fs.writeFileSync(
      path.join(here, "tested-dependencies.json"),
      JSON.stringify(inputs, null, 2),
    );
  }
  return import(
    `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`
  );
}

const api = await load();
const tier = await import(
  pathToData(
    await build({
      stdin: {
        contents: `export * from './WebGPUCloudTierPresets.ts';`,
        resolveDir: current,
      },
      bundle: true,
      format: "esm",
      platform: "node",
      write: false,
    }),
  )
);
function pathToData(result) {
  return `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`;
}
globalThis.GPUBufferUsage = { UNIFORM: 1, COPY_DST: 2 };
globalThis.GPUTextureUsage = {
  TEXTURE_BINDING: 1,
  STORAGE_BINDING: 2,
  COPY_SRC: 4,
};

function device(failAt = -1) {
  const native = [];
  let creates = 0;
  const create = (descriptor) => {
    if (++creates === failAt) throw new Error("partial allocation failure");
    const resource = {
      ...descriptor,
      destroys: 0,
      destroy() {
        resource.destroys++;
      },
    };
    native.push(resource);
    return resource;
  };
  return {
    native,
    limits: {
      maxTextureDimension2D: 8192,
      maxTextureArrayLayers: 256,
      maxUniformBufferBindingSize: 65536,
      maxBufferSize: 2 ** 28,
      maxStorageBufferBindingSize: 2 ** 27,
      maxSampledTexturesPerShaderStage: 16,
      maxStorageBuffersPerShaderStage: 8,
    },
    createBuffer: create,
    createTexture(descriptor) {
      return {
        ...create(descriptor),
        createView() {
          if (++creates === failAt) throw new Error("partial view failure");
          return {};
        },
      };
    },
  };
}

function request() {
  const data = new Float32Array(196);
  data[40] = 1500;
  data[41] = 12000;
  data[42] = 6378137;
  data[62] = 6356752;
  data[43] = 0.5;
  data[46] = 1;
  data[64] = 1;
  data[65] = 1;
  data[96] = 1;
  data[74] =
    tier.CLOUD_QF_NOISE_BAKED |
    tier.CLOUD_QF_HIGH_PRECISION |
    tier.CLOUD_QF_PLANET_DENSITY;
  return {
    data,
    wind: [0, 0, 0],
    options: { cloudSpatialHlod: true },
    inputs: {
      device: device(),
      resourceGeneration: 1,
      source: "real selected source",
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
      materialGeneration: 0,
      typedMaterials: false,
      populations: false,
      vertical: false,
      geographic: false,
      transition: false,
      publication: {
        width: 2,
        height: 1,
        contentVersion: 1,
        bytes: new Uint8Array([255, 0, 0, 0, 255, 0, 0, 0]),
        timeMs: 0,
      },
      current: () => true,
    },
  };
}

test("defaults allocate/select nothing and finite basic request snapshots current source", () => {
  const r = request();
  r.options = {};
  assert.equal(api.captureCloudSpatialProxyRequest(r), null);
  r.options.cloudSpatialImpostor = true;
  const snapshot = api.captureCloudSpatialProxyRequest(r);
  assert.ok(snapshot?.current());
  assert.equal(snapshot.width, 256);
  assert.equal(snapshot.layers, 3);
  assert.notEqual(
    snapshot.inputs.publication.bytes,
    r.inputs.publication.bytes,
  );
  assert.deepEqual(
    snapshot.inputs.publication.bytes,
    r.inputs.publication.bytes,
  );
});

async function assertImmutability(module) {
  const r = request(),
    snapshot = module.captureCloudSpatialProxyRequest(r);
  r.inputs.publication.bytes[0] = 17;
  assert.equal(snapshot.inputs.publication.bytes[0], 255);
  assert.equal(snapshot.current(), false);
}
test("in-place weather mutation cannot contaminate snapshot or publish as current", () =>
  assertImmutability(api));

test("every generation, source, pointer, material key and transport epoch is load-bearing", () => {
  const changes = [
    (r) => r.inputs.resourceGeneration++,
    (r) => r.inputs.noiseGeneration++,
    (r) => r.inputs.materialGeneration++,
    (r) => (r.inputs.source += " changed"),
    (r) => (r.inputs.weather = {}),
    (r) => (r.inputs.shape = {}),
    (r) => (r.inputs.detail = {}),
    (r) => (r.inputs.shapeKey = {}),
    (r) => (r.inputs.noiseSampler = {}),
    (r) => (r.inputs.materialBuffer = {}),
    (r) => r.inputs.publication.contentVersion++,
    (r) => r.inputs.publication.timeMs++,
    (r) => r.data[46]++,
    (r) => r.data[176]++,
    (r) => r.wind[0]++,
    (r) => (r.inputs.current = () => false),
  ];
  for (const change of changes) {
    const r = request(),
      snapshot = api.captureCloudSpatialProxyRequest(r);
    assert.ok(snapshot);
    change(r);
    assert.equal(snapshot.current(), false);
    assert.equal(snapshot.matches(r), false);
  }
});

test("invalid material/population/flow, missing previous epoch and resource overbudget refuse", () => {
  for (const change of [
    (r) => (r.inputs.typedMaterials = true),
    (r) => (r.inputs.populations = true),
    (r) => (r.inputs.geographic = true),
    (r) => (r.inputs.transition = true),
    (r) => (r.inputs.sampledTextures = 17),
    (r) => (r.inputs.storageBuffers = 9),
    (r) => (r.inputs.publication.bytes = new Uint8Array(3)),
    (r) => (r.data[175] = 2),
    (r) => (r.inputs.resourceGeneration = NaN),
  ]) {
    const r = request();
    change(r);
    assert.equal(api.captureCloudSpatialProxyRequest(r), null);
  }
});

function typedRequest() {
  const r = request(),
    p = r.inputs.publication;
  r.inputs.typedMaterials = true;
  r.inputs.populations = true;
  r.inputs.vertical = true;
  r.inputs.geographic = true;
  r.inputs.materialBuffer = { size: 160 };
  r.data[177] = 1;
  r.inputs.definesHi =
    api.ShaderDefineHi.CLOUD_WEATHER_POPULATIONS |
    api.ShaderDefineHi.CLOUD_WEATHER_VERTICAL |
    api.ShaderDefineHi.CLOUD_GEOGRAPHIC_WIND;
  r.inputs.definesExt = api.ShaderDefineExt.CLOUD_WEATHER_MATERIAL;
  p.material = { width: 2, height: 1, bytes: new Uint8Array(24) };
  p.vertical = {
    bytes: new Uint8Array(8),
    minimumBase: 1000,
    maximumTop: 6000,
  };
  p.layers = {
    bytes: new Uint8Array(72),
    materials: [p.material, undefined, p.material],
    bounds: [{ minimumBase: 1000, maximumTop: 6000 }, undefined, undefined],
  };
  p.flow = {
    width: 8,
    height: 4,
    timeMs: 0,
    epochTimeMs: 0,
    displacement: new Float32Array(128),
    velocity: new Float32Array(128),
  };
  return r;
}

test("current typed/population/flow validators admit coherent snapshots and guard each byte plane", () => {
  const changes = [
    (r) => r.inputs.publication.material.bytes[0]++,
    (r) => r.inputs.publication.vertical.bytes[0]++,
    (r) => r.inputs.publication.layers.bytes[0]++,
    (r) => r.inputs.publication.flow.velocity[0]++,
    (r) => r.inputs.publication.flow.timeMs++,
    (r) => (r.inputs.publication.flow = { ...r.inputs.publication.flow }),
    (r) => r.inputs.publication.layers.bounds[0].maximumTop++,
    (r) =>
      (r.inputs.publication.material = {
        ...r.inputs.publication.material,
        bytes: new Uint8Array(24),
      }),
  ];
  for (const change of changes) {
    const r = typedRequest(),
      snapshot = api.captureCloudSpatialProxyRequest(r);
    assert.ok(snapshot?.current());
    assert.equal(snapshot.layers, 3);
    change(r);
    assert.equal(snapshot.current(), false);
  }
  for (const size of [0, 159, NaN, 2 ** 28]) {
    const r = typedRequest();
    r.inputs.materialBuffer.size = size;
    assert.equal(api.captureCloudSpatialProxyRequest(r), null);
  }
});

test("both weather epochs and exact transition age/weight remain part of the source", () => {
  for (const change of [
    (r) => r.inputs.previousPublication.bytes[0]++,
    (r) => r.inputs.previousPublication.flow.velocity[0]++,
    (r) => (r.data[178] += 0.1),
    (r) => r.data[179]++,
    (r) => (r.inputs.previousWeather = {}),
  ]) {
    const r = typedRequest();
    r.inputs.transition = true;
    r.inputs.previousWeather = {};
    r.inputs.definesHi |= api.ShaderDefineHi.CLOUD_WEATHER_TRANSITION;
    r.inputs.previousPublication = structuredClone(r.inputs.publication);
    r.inputs.previousPublication.contentVersion = 0;
    const snapshot = api.captureCloudSpatialProxyRequest(r);
    assert.ok(snapshot?.current());
    change(r);
    assert.equal(snapshot.current(), false);
  }
});

test("camera-only uniform changes preserve world-stable material identity", () => {
  const r = request(),
    snapshot = api.captureCloudSpatialProxyRequest(r);
  r.data[0] = 12345;
  assert.equal(snapshot.current(), true);
});

function reviewedRequest() {
  const r = typedRequest();
  r.inputs.publication.flow.altitudes = new Float32Array([0, 2000]);
  r.inputs.publication.flow.fronts = new Float32Array(128);
  r.inputs.publication.flow.displacement = new Float32Array(256);
  r.inputs.publication.flow.velocity = new Float32Array(256);
  r.inputs.transition = true;
  r.inputs.definesHi |= api.ShaderDefineHi.CLOUD_WEATHER_TRANSITION;
  r.inputs.previousWeather = {};
  r.inputs.previousPublication = structuredClone(r.inputs.publication);
  r.inputs.previousPublication.contentVersion = 0;
  return r;
}

const copiedBytePaths = [
  ["bytes"],
  ["vertical", "bytes"],
  ["material", "bytes"],
  ["layers", "bytes"],
  ["layers", "materials", 0, "bytes"],
  ["layers", "materials", 2, "bytes"],
  ["flow", "displacement"],
  ["flow", "velocity"],
  ["flow", "altitudes"],
  ["flow", "fronts"],
];
const copiedOwnerPaths = [
  ["vertical"],
  ["material"],
  ["layers"],
  ["layers", "materials"],
  ["layers", "materials", 0],
  ["layers", "bounds"],
  ["layers", "bounds", 0],
  ["flow"],
];
function mutateCopied(snapshot, epoch, keys, operation) {
  const holder = keys
    .slice(0, -1)
    .reduce((value, key) => value[key], snapshot.inputs[epoch]);
  const key = keys.at(-1);
  holder[key] = operation(holder[key]);
}
function assertCopiedReplacement(module) {
  const r = reviewedRequest(),
    snapshot = module.captureCloudSpatialProxyRequest(r);
  assert.ok(snapshot.current());
  mutateCopied(snapshot, "publication", ["bytes"], (bytes) => {
    const replacement = bytes.slice();
    replacement[0] ^= 1;
    return replacement;
  });
  assert.equal(snapshot.current(), false);
  assert.equal(snapshot.matches(r), false);
}
test("independent review matrix: replacement and in-place mutation of every copied epoch byte field invalidate", () => {
  for (const epoch of ["publication", "previousPublication"])
    for (const keys of copiedBytePaths) {
      for (const operation of [
        (bytes) => {
          bytes[0] += 1;
          return bytes;
        },
        (bytes) => {
          const replacement = bytes.slice();
          replacement[0] += 1;
          return replacement;
        },
        (bytes) => bytes.slice(),
      ]) {
        const r = reviewedRequest(),
          snapshot = api.captureCloudSpatialProxyRequest(r);
        assert.ok(snapshot?.current(), `${epoch}/${keys}`);
        mutateCopied(snapshot, epoch, keys, operation);
        assert.equal(snapshot.current(), false, `${epoch}/${keys}`);
        assert.equal(snapshot.matches(r), false, `${epoch}/${keys}`);
      }
    }
});
test("independent review matrix: byte-identical copied owner replacement invalidates strict identity", () => {
  for (const epoch of ["publication", "previousPublication"])
    for (const keys of copiedOwnerPaths) {
      const r = reviewedRequest(),
        snapshot = api.captureCloudSpatialProxyRequest(r);
      assert.ok(snapshot?.current());
      mutateCopied(snapshot, epoch, keys, (value) =>
        Array.isArray(value) ? value.slice() : { ...value },
      );
      assert.equal(snapshot.current(), false, `${epoch}/${keys}`);
      assert.equal(snapshot.matches(r), false, `${epoch}/${keys}`);
    }
});
test("both selection controls are live currentness inputs, including switching both OFF", () => {
  for (const mode of ["cloudSpatialHlod", "cloudSpatialImpostor"]) {
    const r = request();
    r.options = { [mode]: true };
    const snapshot = api.captureCloudSpatialProxyRequest(r);
    assert.ok(snapshot.current());
    r.options[mode] = false;
    assert.equal(snapshot.current(), false);
    assert.equal(snapshot.matches(r), false);
  }
});
test("unreachable copied-view validator mutant fails the independent replacement predicate", async () => {
  const mutant = await load((source) =>
    source
      .replace(
        "cloneReferences.length === copiedReferences.length",
        "(false ? cloneReferences.length === copiedReferences.length : true)",
      )
      .replace(
        /cloneReferences.every\(\s*\(value, index\) => value === copiedReferences\[index\],?\s*\)/,
        (matched) => `(false ? ${matched} : true)`,
      )
      .replace("byteMatches(copied)", "(false ? byteMatches(copied) : true)"),
  );
  await assert.rejects(
    async () => assertCopiedReplacement(mutant),
    assert.AssertionError,
  );
});
test("retained refuted source fails the same copied replacement predicate", async () => {
  const refuted = await load((source, name) =>
    name === "WebGPUCloudSpatialProxyRequest.ts"
      ? 'import { validPackedWeatherCloudMaterial } from "../../Scene/Weather/WeatherCloudMaterialCodec.js";\nimport { validPackedWeatherVertical } from "../../Scene/Weather/WeatherVerticalField.js";\nimport { validPackedWeatherCloudLayers } from "../../Scene/Weather/WeatherCloudLayers.js";\nimport { validCloudMaterialFlow } from "../../Scene/Weather/CloudMaterialFlow.js";\nimport type { PackedWeatherSnapshot } from "../../Scene/Weather/WeatherProvider.js";\nimport { CLOUD_QF_MULTI_DECK, CLOUD_QF_NOISE_BAKED, CLOUD_QF_HIGH_PRECISION,\n  CLOUD_QF_PLANET_DENSITY } from "./WebGPUCloudTierPresets.js";\nimport { ShaderDefineHi, ShaderDefineExt } from "./WebGPUShaderDefines.js";\nimport {\n  cloudSpatialProxyMaterialKey,\n  cloudSpatialProxyWidth, cloudSpatialProxyHeightSamples, packCloudSpatialProxyMaterial,\n} from "./WebGPUCloudSpatialProxyMaterial.js";\nimport type { CloudSpatialProxyInputs, CloudSpatialProxyRequest, CloudSpatialProxySourceSnapshot } from "./WebGPUCloudSpatialProxyTypes.js";\n\nfunction buffers(snapshot: PackedWeatherSnapshot | undefined): ArrayBufferView[] {\n  if (!snapshot) { return []; }\n  return [snapshot.bytes, snapshot.vertical?.bytes, snapshot.material?.bytes,\n    snapshot.layers?.bytes, ...(snapshot.layers?.materials?.map(value => value?.bytes) ?? []),\n    snapshot.flow?.displacement, snapshot.flow?.velocity, snapshot.flow?.altitudes,\n    snapshot.flow?.fronts].filter((value): value is Uint8Array | Float32Array => value !== undefined);\n}\n\nfunction validSnapshot(snapshot: PackedWeatherSnapshot, inputs: CloudSpatialProxyInputs): boolean {\n  const { width, height } = snapshot;\n  return Number.isSafeInteger(width) && width > 0 && Number.isSafeInteger(height) && height > 0 &&\n    Number.isSafeInteger(snapshot.contentVersion) && snapshot.contentVersion >= 0 &&\n    snapshot.bytes instanceof Uint8Array && snapshot.bytes.length === width * height * 4 &&\n    (!inputs.vertical || validPackedWeatherVertical(snapshot.vertical, width, height)) &&\n    (!inputs.populations || (inputs.vertical && validPackedWeatherCloudLayers(snapshot.layers, width, height))) &&\n    (!inputs.typedMaterials || (validPackedWeatherCloudMaterial(snapshot.material) &&\n      snapshot.material?.width === width && snapshot.material?.height === height &&\n      (!inputs.populations || snapshot.layers?.materials?.every(value => value === undefined ||\n        (validPackedWeatherCloudMaterial(value) && value.width === width && value.height === height)) === true))) &&\n    (!inputs.geographic || validCloudMaterialFlow(snapshot.flow));\n}\n\nfunction references(inputs: CloudSpatialProxyInputs): readonly unknown[] {\n  const epochs = [inputs.publication, inputs.previousPublication].flatMap(snapshot => snapshot\n    ? [snapshot.vertical, snapshot.material, snapshot.layers, ...(snapshot.layers?.materials ?? []), snapshot.flow]\n    : []);\n  return [inputs.device, inputs.shape, inputs.detail, inputs.noiseSampler, inputs.shapeKey,\n    inputs.detailKey, inputs.weather, inputs.weatherSampler, inputs.publication,\n    inputs.previousWeather, inputs.previousPublication, inputs.materialBuffer, inputs.current,\n    ...epochs, ...buffers(inputs.publication), ...buffers(inputs.previousPublication)];\n}\n\nfunction witnessed(inputs: CloudSpatialProxyInputs): boolean {\n  try { return inputs.current() === true; } catch { return false; }\n}\n\nfunction values(request: CloudSpatialProxyRequest): number[] {\n  const i = request.inputs;\n  return [i.resourceGeneration, i.noiseGeneration, i.materialGeneration, i.definesHi, i.definesExt,\n    i.sampledTextures, i.storageBuffers,\n    ...metadata(i.publication), ...metadata(i.previousPublication),\n    Number(i.typedMaterials), Number(i.populations), Number(i.vertical), Number(i.geographic), Number(i.transition),\n    Number(request.options.cloudSpatialProxyJointDecks === true),\n    cloudSpatialProxyWidth(request.options), cloudSpatialProxyHeightSamples(request.options),\n    ...cloudSpatialProxyMaterialKey(request.data), ...request.wind];\n}\n\nfunction metadata(snapshot: PackedWeatherSnapshot | undefined): number[] {\n  if (!snapshot) { return [-1]; }\n  const fields = [snapshot.material, ...(snapshot.layers?.materials ?? [])];\n  return [snapshot.width, snapshot.height, snapshot.contentVersion, snapshot.timeMs ?? -1,\n    snapshot.vertical?.minimumBase ?? -1, snapshot.vertical?.maximumTop ?? -1,\n    snapshot.flow?.width ?? -1, snapshot.flow?.height ?? -1,\n    snapshot.flow?.timeMs ?? -1, snapshot.flow?.epochTimeMs ?? -1,\n    ...fields.flatMap(field => [field?.width ?? -1, field?.height ?? -1]),\n    ...(snapshot.layers?.bounds.flatMap(bounds => [bounds?.minimumBase ?? -1, bounds?.maximumTop ?? -1]) ?? [])];\n}\n\nexport function captureCloudSpatialProxyRequest(request: CloudSpatialProxyRequest): CloudSpatialProxySourceSnapshot | null {\n  const { inputs, data, wind, options } = request;\n  const mandatory = CLOUD_QF_NOISE_BAKED | CLOUD_QF_HIGH_PRECISION | CLOUD_QF_PLANET_DENSITY;\n  const variantsAgree = inputs.typedMaterials === ((inputs.definesExt & ShaderDefineExt.CLOUD_WEATHER_MATERIAL) !== 0) &&\n    inputs.populations === ((inputs.definesHi & ShaderDefineHi.CLOUD_WEATHER_POPULATIONS) !== 0) &&\n    inputs.vertical === ((inputs.definesHi & ShaderDefineHi.CLOUD_WEATHER_VERTICAL) !== 0) &&\n    inputs.geographic === ((inputs.definesHi & ShaderDefineHi.CLOUD_GEOGRAPHIC_WIND) !== 0) &&\n    inputs.transition === ((inputs.definesHi & ShaderDefineHi.CLOUD_WEATHER_TRANSITION) !== 0);\n  if ((options.cloudSpatialHlod !== true && options.cloudSpatialImpostor !== true) ||\n      data.length !== 196 || !data.every(Number.isFinite) || !wind.every(Number.isFinite) ||\n      !witnessed(inputs) || inputs.source.length === 0 || !variantsAgree ||\n      inputs.definesHi >= 2 ** 31 || inputs.definesExt >= 2 ** 21 ||\n      inputs.geographic !== (data[177] > .5) ||\n      !Number.isInteger(inputs.sampledTextures) || inputs.sampledTextures < 1 ||\n      inputs.sampledTextures > Math.min(16, inputs.device.limits.maxSampledTexturesPerShaderStage) ||\n      !Number.isInteger(inputs.storageBuffers) || inputs.storageBuffers < 0 ||\n      inputs.storageBuffers > Math.min(8, inputs.device.limits.maxStorageBuffersPerShaderStage) ||\n      ![inputs.resourceGeneration, inputs.noiseGeneration, inputs.materialGeneration, inputs.definesHi, inputs.definesExt]\n        .every(value => Number.isSafeInteger(value) && value >= 0) ||\n      !validSnapshot(inputs.publication, inputs) ||\n      (inputs.typedMaterials && (!inputs.materialBuffer || !Number.isSafeInteger(inputs.materialBuffer.size) || inputs.materialBuffer.size < 160 ||\n        inputs.materialBuffer.size > inputs.device.limits.maxStorageBufferBindingSize)) ||\n      (inputs.transition && (!inputs.previousWeather || !inputs.previousPublication ||\n        !validSnapshot(inputs.previousPublication, inputs) ||\n        inputs.previousPublication.width !== inputs.publication.width ||\n        inputs.previousPublication.height !== inputs.publication.height)) ||\n      (!inputs.transition && (inputs.previousWeather !== undefined || inputs.previousPublication !== undefined)) ||\n      (data[74] & mandatory) !== mandatory || data[175] !== 0 ||\n      (data[74] & CLOUD_QF_MULTI_DECK) !== 0 && !inputs.populations && options.cloudSpatialProxyJointDecks !== true) {\n    return null;\n  }\n  const sourceInputs = { ...inputs };\n  const sourceRefs = references(inputs);\n  const sourceValues = values(request);\n  if (!sourceValues.every(Number.isFinite)) { return null; }\n  const originals = [...buffers(inputs.publication), ...buffers(inputs.previousPublication)];\n  const bytes = originals.map(value => new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice());\n  const immutableInputs = Object.freeze({ ...inputs, publication: structuredClone(inputs.publication),\n    previousPublication: inputs.previousPublication ? structuredClone(inputs.previousPublication) : undefined });\n  const copied = [...buffers(immutableInputs.publication), ...buffers(immutableInputs.previousPublication)];\n  const copiedMetadata = [...metadata(immutableInputs.publication), ...metadata(immutableInputs.previousPublication)];\n  const material = packCloudSpatialProxyMaterial(data, wind);\n  const materialGuard = material.slice();\n  const byteMatches = (views: ArrayBufferView[]): boolean => views.length === bytes.length && views.every((view, index) => {\n    const value = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);\n    return value.length === bytes[index].length && value.every((byte, offset) => byte === bytes[index][offset]);\n  });\n  const current = (): boolean => {\n    const refs = references(inputs), key = values(request);\n    const cloneKey = [...metadata(immutableInputs.publication), ...metadata(immutableInputs.previousPublication)];\n    return witnessed(inputs) && inputs.source === sourceInputs.source &&\n      refs.length === sourceRefs.length && refs.every((value, index) => value === sourceRefs[index]) &&\n      key.length === sourceValues.length && key.every((value, index) => Object.is(value, sourceValues[index])) &&\n      byteMatches([...buffers(inputs.publication), ...buffers(inputs.previousPublication)]) && byteMatches(copied) &&\n      cloneKey.length === copiedMetadata.length && cloneKey.every((value, index) => Object.is(value, copiedMetadata[index])) &&\n      material.every((value, index) => Object.is(value, materialGuard[index]));\n  };\n  const width = cloudSpatialProxyWidth(options);\n  return Object.freeze({ inputs: immutableInputs, material,\n    wind: Object.freeze([...wind]) as readonly [number, number, number], width,\n    heightSamples: cloudSpatialProxyHeightSamples(options),\n    layers: inputs.populations ? (inputs.geographic ? 3 : 2) :\n      (data[74] & CLOUD_QF_MULTI_DECK) !== 0 && options.cloudSpatialProxyJointDecks ? 6 : 3,\n    current,\n    matches(next: CloudSpatialProxyRequest): boolean {\n      const refs = references(next.inputs), key = values(next);\n      return current() && witnessed(next.inputs) && next.inputs.source === sourceInputs.source &&\n        refs.length === sourceRefs.length && refs.every((value, index) => value === sourceRefs[index]) &&\n        key.length === sourceValues.length && key.every((value, index) => Object.is(value, sourceValues[index]));\n    },\n  });\n}\n'
      : source,
  );
  assert.throws(() => assertCopiedReplacement(refuted), assert.AssertionError);
});

test("actual material-grid policy admits independently sized global and deck material publications", () => {
  const r = request();
  r.inputs.typedMaterials = true;
  r.inputs.definesExt = api.ShaderDefineExt.CLOUD_WEATHER_MATERIAL;
  const p = r.inputs.publication;
  p.width = 1440;
  p.height = 721;
  p.bytes = new Uint8Array(p.width * p.height * 4);
  const [width, height] = api.weatherCloudMaterialGridSize(
    { gridWidth: 1440, gridHeight: 721 },
    p.width,
    p.height,
  );
  assert.deepEqual([width, height], [512, 257]);
  p.material = { width, height, bytes: new Uint8Array(width * height * 12) };
  r.inputs.materialBuffer = { size: 160 + p.material.bytes.byteLength };
  const snapshot = api.captureCloudSpatialProxyRequest(r);
  assert.ok(snapshot?.current());
  const deck = typedRequest();
  deck.inputs.publication.material = {
    width: 1,
    height: 1,
    bytes: new Uint8Array(12),
  };
  deck.inputs.publication.layers.materials = [
    deck.inputs.publication.material,
    undefined,
    undefined,
  ];
  assert.ok(api.captureCloudSpatialProxyRequest(deck)?.current());
  for (const invalid of [
    { width: 0, height: 1, bytes: new Uint8Array(12) },
    { width: 1441, height: 1, bytes: new Uint8Array(1441 * 12) },
    { width: 1, height: 1, bytes: new Uint8Array(11) },
  ]) {
    const malformed = typedRequest();
    malformed.inputs.publication.material = invalid;
    assert.equal(api.captureCloudSpatialProxyRequest(malformed), null);
  }
});

test("consumer mutation of copied bytes, metadata or packed uniforms invalidates the snapshot", () => {
  for (const change of [
    (s) => s.inputs.publication.bytes[0]++,
    (s) => s.inputs.publication.vertical.maximumTop++,
    (s) => s.material[46]++,
  ]) {
    const snapshot = api.captureCloudSpatialProxyRequest(typedRequest());
    assert.ok(snapshot.current());
    change(snapshot);
    assert.equal(snapshot.current(), false);
  }
  assert.throws(() => api.cloudSpatialProxyCoreBytes(Infinity, 3), RangeError);
});

test("material packing reuses current world-domain helpers without mutating source", () => {
  const r = request(),
    original = r.data.slice();
  const packed = api.packCloudSpatialProxyMaterial(r.data, [1234, -20, 600]);
  assert.deepEqual(r.data, original);
  assert.equal(packed.length, 196);
  assert.ok(packed.slice(148, 160).some((value) => value !== original[148]));
  assert.equal(
    api.cloudSpatialProxyRows({ cloudSpatialProxyRowsPerFrame: Infinity }, 128),
    8,
  );
});

function owner(module = api, d = device()) {
  const pending = [];
  const resources = new module.CloudSpatialProxyResources(
    d,
    (resource, success, failed) => pending.push({ resource, success, failed }),
  );
  return {
    resources,
    d,
    pending,
    ack(success = true) {
      for (const item of pending.splice(0)) {
        if (success) {
          item.resource.destroy();
          item.success();
        } else item.failed?.();
      }
    },
  };
}

test("full core bytes stay reserved through view/encoder leases and destruction ACK", () => {
  const o = owner();
  assert.equal(o.resources.allocate(128, 3), true);
  const bytes = o.resources.bytes;
  assert.equal(bytes, api.cloudSpatialProxyCoreBytes(128, 3));
  const release = o.resources.retain(0);
  let submitted;
  assert.equal(
    o.resources.retainForEncoder(
      0,
      {
        enqueueAfterCommandEncoderSubmit(_encoder, callback) {
          submitted = callback;
          return true;
        },
      },
      {},
    ),
    true,
  );
  o.resources.destroy();
  assert.equal(o.pending.length, 0);
  assert.equal(o.resources.bytes, bytes);
  release();
  release();
  assert.equal(o.pending.length, 0);
  submitted(true);
  assert.equal(o.pending.length, 7);
  assert.equal(o.resources.bytes, bytes);
  submitted(false);
  assert.equal(o.pending.length, 7);
  o.ack();
  assert.equal(o.resources.bytes, 0);
  assert.ok(o.d.native.every((resource) => resource.destroys === 1));
});

test("ACK failure keeps charge and explicit retry retires each resource once", () => {
  const o = owner();
  o.resources.allocate(128, 3);
  o.resources.destroy();
  const bytes = o.resources.bytes;
  o.ack(false);
  assert.equal(o.resources.bytes, bytes);
  o.resources.retryRetirement();
  assert.equal(o.pending.length, 7);
  o.ack();
  assert.equal(o.resources.bytes, 0);
});

test("every partial native allocation/view failure preserves charges until ACK", () => {
  for (let position = 1; position <= 9; position++) {
    const o = owner(api, device(position));
    assert.equal(o.resources.allocate(128, 3), false);
    assert.ok(o.resources.error);
    if (o.d.native.length) {
      assert.ok(o.resources.bytes > 0);
      assert.ok(o.pending.length > 0);
    }
    o.ack();
    assert.equal(o.resources.bytes, 0);
    assert.ok(o.d.native.every((resource) => resource.destroys === 1));
  }
});

test("refused encoder and target limits do not leak a field lease or create native objects", () => {
  const o = owner();
  assert.equal(o.resources.allocate(128, 3), true);
  assert.equal(
    o.resources.retainForEncoder(
      0,
      {
        enqueueAfterCommandEncoderSubmit() {
          return false;
        },
      },
      {},
    ),
    false,
  );
  assert.equal(o.resources.leasedFields, 0);
  assert.equal(o.resources.writable(0), true);
  o.resources.destroy();
  o.ack();
  const limited = owner();
  limited.d.limits.maxTextureDimension2D = 64;
  assert.equal(limited.resources.allocate(128, 3), false);
  assert.equal(limited.d.native.length, 0);
});

test("shared device budget denies a second target until actual destruction acknowledgement", () => {
  const d = device(),
    first = owner(api, d),
    second = owner(api, d);
  assert.equal(first.resources.allocate(1024, 6), true);
  assert.equal(second.resources.allocate(1024, 6), false);
  first.resources.destroy();
  assert.equal(second.resources.allocate(1024, 6), false);
  first.ack();
  assert.equal(second.resources.allocate(1024, 6), true);
  second.resources.destroy();
  second.ack();
});

test("byte-guard and lease-hold inertness mutants fail the same behavioral predicates", async () => {
  const byteMutant = await load((source) =>
    source.replace(
      /byteMatches\(\s*\[\s*\.\.\.buffers\(inputs.publication\),\s*\.\.\.buffers\(inputs.previousPublication\),?\s*\],?\s*\)/,
      (matched) => `(false ? ${matched} : true)`,
    ),
  );
  await assert.rejects(
    () => assertImmutability(byteMutant),
    assert.AssertionError,
  );
  const leaseMutant = await load((source) =>
    source.replace(
      "this.leasedFields === 0",
      "(false ? this.leasedFields === 0 : true)",
    ),
  );
  const o = owner(leaseMutant);
  o.resources.allocate(128, 3);
  const release = o.resources.retain(0);
  o.resources.destroy();
  assert.throws(() => assert.equal(o.pending.length, 0), assert.AssertionError);
  release();
  o.ack();
});

test("budget-owner and destruction-ACK bypass mutants fail bounded allocation and release behavior", async () => {
  const budgetMutant = await load((source) =>
    source.replace(
      "configureCloudWorkBudgets(this.device, this, true);",
      "if (false) { configureCloudWorkBudgets(this.device, this, true); }",
    ),
  );
  const d = device(),
    first = owner(budgetMutant, d),
    second = owner(budgetMutant, d);
  first.resources.allocate(1024, 6);
  assert.throws(
    () => assert.equal(second.resources.allocate(1024, 6), false),
    assert.AssertionError,
  );
  first.resources.destroy();
  first.ack();
  second.resources.destroy();
  second.ack();
  const ackMutant = await load((source) =>
    source.replace("destroyed();", "if (false) { destroyed(); }"),
  );
  const retired = owner(ackMutant);
  retired.resources.allocate(128, 3);
  retired.resources.destroy();
  retired.ack();
  assert.throws(
    () => assert.equal(retired.resources.bytes, 0),
    assert.AssertionError,
  );
});

async function assertProviderPublication(module) {
  const source = new module.SynopticWeatherSource(
    "proxy-provider-clone",
    16,
    9,
  );
  const provider = new module.WeatherProvider(source, {
    time: new Date("2026-11-05T12:00:00Z"),
    useWorkers: false,
  });
  await provider._ensureFetch(16, 9);
  let publication;
  for (let attempt = 0; attempt < 100 && !publication; attempt++) {
    publication = provider.getPackedPublication(16, 9);
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.ok(publication, provider.lastError ?? "provider publication missing");
  const original = publication.current;
  assert.equal(typeof original.environmentalTensors.sample, "function");
  assert.throws(() => structuredClone(original), /clone|function/i);
  const r = request();
  r.inputs.publication = original;
  const captured = module.captureCloudSpatialProxyRequest(r);
  assert.ok(captured?.current());
  assert.equal(captured.inputs.publication.environmentalTensors, undefined);
  assert.deepEqual(captured.inputs.publication.bytes, original.bytes);
  original.bytes[0] ^= 1;
  assert.equal(captured.current(), false);
  provider.setSource(null);
}
test("actual Synoptic WeatherProvider callback publication captures only serializable shader inputs", async () => {
  await assertProviderPublication(api);
});
test("whole-publication structuredClone mutant fails the same actual provider predicate", async () => {
  const mutant = await load((text, name) =>
    name.endsWith("Request.ts")
      ? text.replace(
          "publication: copyPublication(inputs.publication)",
          "publication: structuredClone(inputs.publication)",
        )
      : text,
  );
  await assert.rejects(assertProviderPublication(mutant));
});
