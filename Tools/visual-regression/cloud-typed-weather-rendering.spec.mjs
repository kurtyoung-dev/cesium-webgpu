import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { composeRendererTemplate } from "./lib/engine-shader-source.mjs";
import { preprocess, shaderDefines } from "./lib/wgsl-variant.mjs";

const source = composeRendererTemplate(
  "Renderer/WebGPU/WebGPUProceduralCloudRenderer.ts",
  "PROCEDURAL_CLOUDS_SOURCE",
);
const directory = path.resolve("Tools/shader-pipeline/naga-wasm-tools");
const naga = await import(
  pathToFileURL(path.join(directory, "naga_wasm_tools.js"))
);
await naga.default({
  module_or_path: await readFile(
    path.join(directory, "naga_wasm_tools_bg.wasm"),
  ),
});
const { ShaderDefineHi: hi, ShaderDefineExt: ext } = shaderDefines;
for (const [name, bits] of [
  ["typed", 0],
  ["baked", hi.CLOUD_NOISE_BAKED_ONLY],
  ["geographic", hi.CLOUD_NOISE_BAKED_ONLY | hi.CLOUD_GEOGRAPHIC_WIND],
  [
    "reconstruction-primary-reuse",
    hi.CLOUD_NOISE_BAKED_ONLY |
      hi.CLOUD_MARCH_EMIT_RECONSTRUCTION |
      hi.CLOUD_PRIMARY_REUSE,
  ],
  ["vertical", hi.CLOUD_NOISE_BAKED_ONLY | hi.CLOUD_WEATHER_VERTICAL],
  ["transition", hi.CLOUD_NOISE_BAKED_ONLY | hi.CLOUD_WEATHER_TRANSITION],
  [
    "populations",
    hi.CLOUD_NOISE_BAKED_ONLY |
      hi.CLOUD_WEATHER_VERTICAL |
      hi.CLOUD_WEATHER_POPULATIONS,
  ],
  [
    "two-epoch-populations",
    hi.CLOUD_NOISE_BAKED_ONLY |
      hi.CLOUD_WEATHER_VERTICAL |
      hi.CLOUD_WEATHER_POPULATIONS |
      hi.CLOUD_WEATHER_TRANSITION,
  ],
])
  test("selected typed recipe validates: " + name, () => {
    const selected = preprocess(source, 0, bits, ext.CLOUD_WEATHER_MATERIAL);
    assert.doesNotThrow(() => naga.validate_wgsl(selected));
  });

import { build } from "esbuild";
async function loadEngine(relative) {
  const result = await build({
    entryPoints: [path.resolve("packages/engine/Source", relative)],
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
  });
  return import(
    "data:text/javascript;base64," +
      Buffer.from(result.outputFiles[0].text).toString("base64")
  );
}
test("typed publication eligibility preserves full fallback and two epoch identity", async () => {
  const { CloudTypedWeather } = await loadEngine(
    "Renderer/WebGPU/WebGPUCloudTypedWeather.ts",
  );
  const { encodeWeatherCloudMaterial } = await loadEngine(
    "Scene/Weather/WeatherCloudMaterialCodec.ts",
  );
  globalThis.GPUBufferUsage = { STORAGE: 128, COPY_DST: 8 };
  let created = 0;
  const retired = [];
  const device = {
    limits: {
      maxStorageBuffersPerShaderStage: 4,
      maxStorageBufferBindingSize: 134217728,
      maxBufferSize: 134217728,
    },
    queue: { writeBuffer() {} },
    createBuffer(options) {
      return {
        ...options,
        id: ++created,
        destroy() {
          this.dead = true;
        },
      };
    },
  };
  const context = {
    scheduleCloudResourceDestroy(resource, ack) {
      retired.push({ resource, ack });
    },
  };
  const owner = new CloudTypedWeather(device, context);
  const neutral = owner.buffer;
  assert.equal(neutral.size, 160);
  const row = new Float32Array([1, 0.5, 0.1, 0.05, 0, 0.08, 0, 0, 0]);
  const bytes = new Uint8Array(4);
  const current = Object.freeze({
    bytes,
    width: 1,
    height: 1,
    contentVersion: 2,
    material: encodeWeatherCloudMaterial(row, 1, 1),
  });
  const previous = Object.freeze({
    ...current,
    contentVersion: 1,
    material: encodeWeatherCloudMaterial(row, 1, 1),
  });
  assert.equal(
    owner.prepare(current, previous, false, 1, false, bytes),
    neutral,
  );
  assert.equal(owner.active, false);
  const typed = owner.prepare(current, previous, false, 2, true, bytes);
  assert.notEqual(typed, neutral);
  assert.equal(owner.active, true);
  assert.equal(owner.materials.current, current);
  assert.equal(owner.materials.previous, previous);
  assert.equal(
    owner.prepare(current, previous, false, 3, true, new Uint8Array(4)),
    neutral,
  );
  assert.equal(owner.active, false);
  assert.equal(
    owner.prepare(
      current,
      { ...previous, material: undefined },
      false,
      4,
      true,
      bytes,
    ),
    neutral,
  );
  device.limits.maxStorageBuffersPerShaderStage = 3;
  assert.equal(
    owner.prepare(current, undefined, false, 5, true, bytes),
    neutral,
  );
  owner.destroy();
  assert.ok(retired.length >= 2);
  for (const { resource, ack } of retired) {
    resource.destroy();
    ack(true);
  }
  assert.equal(owner.materials.allocatedBytes, 0);
  assert.equal(owner.neutral.allocatedBytes, 0);
});
test("typed defines reach real module cache and retain old zero-Ext pipeline names", async () => {
  const { prepareCloudMarchVariant } = await loadEngine(
    "Renderer/WebGPU/WebGPUCloudMarchPipelines.ts",
  );
  const requests = [],
    modules = [];
  const device = {
    createShaderModule(descriptor) {
      const module = { ...descriptor };
      modules.push(module);
      return module;
    },
    createPipelineLayout(descriptor) {
      return descriptor;
    },
  };
  const cache = {
    bindGroupLayout: {},
    marchModules: null,
    marchPipelines: new Map(),
    marchPipelineLayout: null,
    marchRequestGuard: {
      beginRequest() {
        return {};
      },
      publishIfCurrent(token, publish) {
        publish();
      },
    },
  };
  const context = {
    _device: device,
    _cloudCache: cache,
    webgpuPipelineCache: {
      getPipelineSync(descriptor) {
        requests.push(descriptor);
        return { descriptor };
      },
    },
  };
  const src =
    "//>>ifdef CLOUD_WEATHER_MATERIAL\nconst typed = 1u;\n//>>else\nconst ordinary = 1u;\n//>>endif";
  prepareCloudMarchVariant(
    context,
    cache,
    src,
    { format: "rgba16float", definesHi: 0 },
    "r16float",
  );
  prepareCloudMarchVariant(
    context,
    cache,
    src,
    {
      format: "rgba16float",
      definesHi: 0,
      definesExt: ext.CLOUD_WEATHER_MATERIAL,
    },
    "r16float",
  );
  assert.equal(requests[0].name, "ProceduralClouds rgba16float:0");
  assert.notEqual(requests[1].name, requests[0].name);
  assert.match(modules[0].code, /ordinary/);
  assert.doesNotMatch(modules[0].code, /const typed/);
  assert.match(modules[1].code, /const typed/);
  assert.notEqual(requests[0].fragment.module, requests[1].fragment.module);
});
test("typed control has constructor, setter and collection flatten semantics", async () => {
  const { default: CloudVolumetrics } = await loadEngine(
    "Scene/CloudVolumetrics.js",
  );
  const ordinary = new CloudVolumetrics();
  assert.equal(ordinary.experimental.cloudWeatherMaterials, false);
  const enabled = new CloudVolumetrics({
    experimental: { cloudWeatherMaterials: true },
  });
  assert.equal(enabled.experimental.cloudWeatherMaterials, true);
  assert.equal({ ...enabled.experimental }.cloudWeatherMaterials, true);
  enabled.experimental.cloudWeatherMaterials = false;
  assert.equal({ ...enabled.experimental }.cloudWeatherMaterials, false);
});

import {
  loadStartupEngine,
  makeStartupFixture,
} from "./cloud-march-startup-test-support.mjs";
test("actual typed renderer waits for noise and exact pipelines then rejects stale requested configuration", async () => {
  const engine = await loadStartupEngine();
  const { default: Volumetrics } = await loadEngine(
    "Scene/CloudVolumetrics.js",
  );
  const publicConfig = new Volumetrics({
    experimental: { cloudWeatherMaterials: true },
  });
  const bytes = new Uint8Array(1440 * 721 * 4).fill(128);
  const material = {
    width: 1,
    height: 1,
    bytes: new Uint8Array([255, 255, 127, 255, 127, 127, 0, 255, 127, 0, 0, 0]),
  };
  const current = {
    width: 1440,
    height: 721,
    bytes,
    contentVersion: 1,
    material,
  };
  const fixture = makeStartupFixture(engine, {
    ...publicConfig.experimental,
    cloudQuality: 64,
    weatherProvider: {
      getPackedPublication: () => ({ current, previous: null, version: 1 }),
      version: 1,
    },
  });
  assert.equal(fixture.run(), false);
  assert.equal(fixture.receipts.passes.length, 0);
  assert.equal(
    fixture.marchRequests.length,
    0,
    "typed opt-in declines neutral early speculation",
  );
  await fixture.settleNoise();
  assert.equal(fixture.run(), false);
  assert.equal(fixture.cache.executeSerial, 0);
  assert.ok(
    fixture.marchRequests.some(
      (request) => request.descriptor.definesExt === ext.CLOUD_WEATHER_MATERIAL,
    ),
  );
  await fixture.settleMarch();
  assert.equal(
    fixture.run({ ...fixture.config, cloudWeatherMaterials: false }),
    true,
  );
  assert.equal(fixture.cache.selectedMarchDefinesExt, 0);
  assert.equal(fixture.cache.weatherMaterialsRequested, false);
  assert.equal(fixture.run(), true);
  assert.equal(
    fixture.cache.selectedMarchDefinesExt,
    ext.CLOUD_WEATHER_MATERIAL,
  );
  engine.destroyProceduralCloudResources(fixture.context);
});

async function loadTypedRetirementAdapter(mutate = (source) => source) {
  const directory = path.resolve("packages/engine/Source/Renderer/WebGPU");
  const result = await build({
    stdin: {
      contents:
        'export { CloudTypedWeather, typedWeatherOwnerRetained } from "./WebGPUCloudTypedWeather.js"; export { scheduleCloudResourceDestroy, submitDeferredResourceDestroys } from "./WebGPUDeferredResourceDestroy.js";',
      sourcefile: "TypedRetirementHarness.ts",
      resolveDir: directory,
      loader: "ts",
    },
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
    plugins: [
      {
        name: "observe-actual-typed-retention",
        setup(api) {
          api.onLoad(
            { filter: /WebGPUCloudTypedWeather\.ts$/ },
            async (args) => ({
              contents:
                // LF-normalised so the mutation anchors below match under LF and CRLF checkouts.
                mutate(
                  (await readFile(args.path, "utf8")).replace(/\r\n/g, "\n"),
                ) +
                "\nexport function typedWeatherOwnerRetained(owner: CloudTypedWeather): boolean { return retiringOwners.has(owner); }",
              loader: "ts",
            }),
          );
        },
      },
    ],
  });
  return import(
    "data:text/javascript;base64," +
      Buffer.from(result.outputFiles[0].text).toString("base64")
  );
}
async function assertTypedRetirementRetry(engine) {
  globalThis.GPUBufferUsage = { STORAGE: 128, COPY_DST: 8 };
  const pending = [],
    completions = [],
    created = [];
  let failing;
  const device = {
    limits: {
      maxStorageBuffersPerShaderStage: 8,
      maxStorageBufferBindingSize: 134217728,
      maxBufferSize: 134217728,
    },
    queue: { writeBuffer() {} },
    createBuffer(options) {
      const resource = {
        ...options,
        destroy() {
          if (this === failing) {
            throw new Error("native destroy failed");
          }
          this.destroyed = true;
        },
      };
      created.push(resource);
      return resource;
    },
  };
  const context = {
    scheduleCloudResourceDestroy(resource, ack) {
      engine.scheduleCloudResourceDestroy(pending, resource, ack, false, () =>
        assert.fail("ACK callback failed"),
      );
    },
  };
  const owner = new engine.CloudTypedWeather(device, context);
  const current = {
    width: 1,
    height: 1,
    bytes: new Uint8Array(4),
    contentVersion: 1,
    material: {
      width: 1,
      height: 1,
      bytes: new Uint8Array([
        255, 255, 127, 255, 127, 127, 0, 255, 127, 0, 0, 0,
      ]),
    },
  };
  owner.prepare(current, undefined, false, 0, true, current.bytes);
  failing = owner.buffer;
  owner.destroy();
  assert.equal(owner.pending, 2);
  const queue = {
    onSubmittedWorkDone: () =>
      new Promise((resolve) => completions.push(resolve)),
  };
  engine.submitDeferredResourceDestroys(pending, queue);
  completions.shift()();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(
    owner.pending,
    0,
    "every native ACK settles exactly one retirement attempt",
  );
  assert.equal(owner.neutral.allocatedBytes, 0);
  assert.ok(
    owner.materials.allocatedBytes > 0,
    "failed native destruction retains the charged allocation",
  );
  assert.equal(
    engine.typedWeatherOwnerRetained(owner),
    true,
    "live failed allocation keeps its owner strongly held",
  );
  failing = undefined;
  owner.destroy();
  assert.equal(owner.pending, 1);
  engine.submitDeferredResourceDestroys(pending, queue);
  completions.shift()();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(owner.pending, 0);
  assert.equal(owner.materials.allocatedBytes, 0);
  assert.equal(
    engine.typedWeatherOwnerRetained(owner),
    false,
    "successful retry releases the last strong owner",
  );
  owner.destroy();
  assert.equal(owner.pending, 0);
  assert.equal(engine.typedWeatherOwnerRetained(owner), false);
}

test("failed typed retirement terminates its attempt, retains live allocation and releases owner after successful native retry", async () => {
  await assertTypedRetirementRetry(await loadTypedRetirementAdapter());
  for (const [from, to] of [
    ["        this.pending--;", "        if (success) { this.pending--; }"],
    [
      "if (\n      this.destroyed &&\n      this.pending === 0 &&",
      "if (false && this.destroyed && this.pending === 0 &&",
    ],
    [
      "if (success) {\n            released();\n          } else {\n            failed?.();\n          }",
      "if (success) { if (false) { released(); } } else { failed?.(); }",
    ],
    [
      "if (success) {\n            released();\n          } else {\n            failed?.();\n          }",
      "if (success) { released(); } else if (false) { failed?.(); }",
    ],
  ]) {
    const mutant = await loadTypedRetirementAdapter((source) => {
      assert.equal(
        source.split(from).length - 1,
        1,
        "terminal mutation anchor must remain unique",
      );
      return source.replace(from, to);
    });
    await assert.rejects(
      () => assertTypedRetirementRetry(mutant),
      assert.AssertionError,
    );
  }
});
