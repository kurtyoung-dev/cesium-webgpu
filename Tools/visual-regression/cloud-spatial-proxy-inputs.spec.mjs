import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import {
  root,
  engine,
  loadInputs,
  subject,
  noiseFlushGuard,
  gpuFixture,
  bakedNoise,
  requestFixture,
  flowField,
  settle,
  asynchronousRetirements,
  assertReentrantRetirement,
  assertCrossEpochDrain,
} from "./cloud-spatial-proxy-inputs-support.mjs";

globalThis.GPUTextureUsage = {
  COPY_SRC: 1,
  COPY_DST: 2,
  TEXTURE_BINDING: 4,
  STORAGE_BINDING: 8,
  RENDER_ATTACHMENT: 16,
};
globalThis.GPUBufferUsage = {
  MAP_READ: 1,
  MAP_WRITE: 2,
  COPY_SRC: 4,
  COPY_DST: 8,
  INDEX: 16,
  VERTEX: 32,
  UNIFORM: 64,
  STORAGE: 128,
};
globalThis.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
Error.stackTraceLimit = 0;

const sha = (value) => createHash("sha256").update(value).digest("hex");
const immediate = (resource, destroyed) => {
  resource.destroy();
  destroyed();
};
async function fixture(mutations = [], options = {}) {
  const { api } = await loadInputs(mutations);
  const gpu = gpuFixture(),
    baked = await bakedNoise(api, gpu, options.perlinWorley);
  const input = requestFixture(api, gpu, baked, options);
  const cache = new api.CloudSpatialProxyInputCache(gpu.device, immediate);
  return { api, gpu, baked, cache, ...input };
}

test("local noise leases retain the exact non-copyable full-mip value and PW epochs", async () => {
  const { api } = await loadInputs();
  const gpu = gpuFixture(),
    first = await bakedNoise(api, gpu);
  assert.equal(first.noise.shapeTexture.usage & GPUTextureUsage.COPY_SRC, 0);
  const held = first.owner.retain(first.noise, false);
  assert(held);
  assert.equal(held.shape, first.noise.shapeTexture);
  assert.equal(held.shapeView.mipLevelCount, 8);
  // The detail noise bakes at 64³: a full chain is seven levels.
  assert.equal(held.detailView.mipLevelCount, 7);
  assert.equal(first.owner.retain(first.noise, true), null);
  let next;
  for (let i = 0; i < 20 && !next; i++) {
    next = first.owner.prepare(true);
    await settle();
  }
  assert(next?.shapePWTexture);
  assert.equal(held.current(), false);
  assert.equal(held.shape.destroys, 0);
  const pw = first.owner.retain(next, true),
    value = first.owner.retain(next, false);
  assert.equal(pw.shape, next.shapePWTexture);
  assert.equal(value.shape, next.shapeTexture);
  first.owner.destroy();
  assert.equal(pw.current(), false);
  assert.equal(next.detailTexture.destroys, 0);
  held.release();
  held.release();
  assert.equal(first.noise.shapeTexture.destroys, 1);
  assert.equal(first.noise.detailTexture.destroys, 1);
  pw.release();
  assert.equal(
    next.detailTexture.destroys,
    0,
    "the second selected-shape lease still owns the epoch",
  );
  value.release();
  for (const resource of [
    next.shapeTexture,
    next.shapePWTexture,
    next.detailTexture,
  ])
    assert.equal(resource.destroys, 1);
});

test("noise retirement attempts all textures and retries only a failed local callback", async () => {
  const { api } = await loadInputs();
  const gpu = gpuFixture();
  let fail = true;
  const baked = await bakedNoise(api, gpu, true, (texture) => {
    if (texture.label === "CloudNoise_ShapePW" && fail)
      throw new Error("injected retire");
    texture.destroy();
  });
  const held = baked.owner.retain(baked.noise, true);
  baked.owner.destroy();
  assert.throws(() => held.release(), /injected retire/);
  assert.equal(baked.noise.shapeTexture.destroys, 1);
  assert.equal(baked.noise.detailTexture.destroys, 1);
  assert.equal(baked.noise.shapePWTexture.destroys, 0);
  fail = false;
  baked.owner.retryRetirement();
  held.release();
  for (const resource of [
    baked.noise.shapeTexture,
    baked.noise.shapePWTexture,
    baked.noise.detailTexture,
  ])
    assert.equal(resource.destroys, 1);
});

test("owned uploads preserve 1440x721 weather, independent4x2 materials and all three population planes", async () => {
  const f = await fixture([], {
    width: 1440,
    height: 721,
    typed: true,
    vertical: true,
    populations: true,
    geographic: true,
  });
  const baseline = [
    f.baked.noise.shapeTexture,
    f.baked.noise.detailTexture,
  ].map((value) => f.api.cloudGpuResourceBytes(value));
  const context = { resourceGeneration: 1 };
  f.api.beginCloudCommandFrame(context, 0);
  const owned = f.cache.acquire(f.request, f.source, context);
  assert(owned);
  assert.notEqual(
    owned.request.inputs.publication.bytes,
    f.request.inputs.publication.bytes,
  );
  assert.equal(owned.request.inputs.shape, f.request.inputs.shape);
  assert.equal(
    owned.request.inputs.weatherSampler,
    f.request.inputs.weatherSampler,
  );
  const uploads = f.gpu.writes.filter((value) => value.kind === "texture");
  assert.deepEqual(
    uploads.map((value) => value.size),
    [
      [1440, 721, 1],
      [1440, 721, 1],
      [1440, 721, 9],
    ],
  );
  assert.deepEqual(
    uploads.map((value) => value.destination.origin.z),
    [0, 1, 2],
  );
  assert.deepEqual(uploads[2].bytes, f.request.inputs.publication.layers.bytes);
  const material = owned.request.inputs.materialBuffer;
  assert.equal(material.usage & GPUBufferUsage.COPY_SRC, 0);
  assert.deepEqual([...new Uint32Array(material.data.buffer, 16, 2)], [4, 2]);
  assert(
    material.size < 10000,
    "material dimensions must not inherit the weather grid",
  );
  assert.equal(owned.gpu.flow.size, 16 + (8 * 4 + 2) * 2 * 32);
  const expected = f.api.cloudSpatialProxyInputLayout(
    owned.request.inputs,
  ).bytes;
  assert.equal(f.cache.bytes, expected);
  assert.equal(
    f.api.cloudWorkBudgetStatistics(f.gpu.device).reservedBytes,
    expected,
  );
  assert.deepEqual(
    [f.baked.noise.shapeTexture, f.baked.noise.detailTexture].map((value) =>
      f.api.cloudGpuResourceBytes(value),
    ),
    baseline,
  );
  assert.equal(
    f.api.getCloudCommandStatistics(context).uploadBytes,
    f.gpu.writes.reduce((sum, value) => sum + value.bytes.byteLength, 0),
  );
  owned.release();
  f.cache.destroy();
  f.baked.owner.destroy();
  assert.equal(f.cache.bytes, 0);
});

test("one matching logical request reuses native uploads and the exact same gpu owner", async () => {
  const f = await fixture([], { typed: true });
  const first = f.cache.acquire(f.request, f.source);
  assert(first);
  const creates = f.gpu.creates,
    uploads = f.gpu.uploads,
    bytes = f.cache.bytes;
  for (let frame = 0; frame < 5; frame++) {
    const again = f.cache.acquire(
      {
        ...f.request,
        data: f.request.data.slice(),
        options: {
          ...f.request.options,
          cloudSpatialProxyRowsPerFrame: frame + 1,
        },
      },
      { ...f.source },
    );
    assert(again);
    assert.equal(again.gpu, first.gpu);
    assert.equal(again.request.inputs.weather, first.request.inputs.weather);
    again.release();
    again.release();
  }
  assert.equal(f.gpu.creates, creates);
  assert.equal(f.gpu.uploads, uploads);
  assert.equal(f.cache.bytes, bytes);
  first.release();
  f.cache.destroy();
  f.baked.owner.destroy();
});

test("a borrowed async lease survives mode teardown; charges survive delayed ACK and stale failed ACKs", async () => {
  const f = await fixture([], { typed: true, geographic: true });
  f.cache.destroy();
  const retirements = asynchronousRetirements(f.api);
  const cache = new f.api.CloudSpatialProxyInputCache(
    f.gpu.device,
    retirements.retire,
  );
  const owned = cache.acquire(f.request, f.source);
  assert(owned);
  const releaseProducer = owned.gpu.retain(),
    bytes = cache.bytes;
  owned.release();
  cache.destroy();
  f.baked.owner.destroy();
  assert.equal(owned.gpu.current(), false);
  assert.equal(retirements.attempts.length, 0);
  assert.equal(f.baked.noise.shapeTexture.destroys, 0);
  releaseProducer();
  releaseProducer();
  assert.equal(cache.bytes, bytes);
  assert.equal(f.baked.noise.shapeTexture.destroys, 1);
  const first = retirements.attempts[0];
  first.resource.fail = true;
  assert.equal(await first.complete(), false);
  cache.retryRetirement();
  const retry = retirements.attempts.at(-1);
  assert.notEqual(first, retry);
  first.destroyed();
  first.failed();
  assert.equal(
    cache.bytes,
    bytes,
    "stale ACK cannot release the current reservation",
  );
  first.resource.fail = false;
  for (const attempt of retirements.attempts.slice(1)) await attempt.complete();
  assert.equal(cache.bytes, 0);
  assert.equal(f.api.cloudWorkBudgetStatistics(f.gpu.device).reservedBytes, 0);
});

test("source, morphology, selected-noise and device epochs invalidate logically before physical release", async () => {
  const f = await fixture();
  const first = f.cache.acquire(f.request, f.source);
  assert(first);
  const hold = first.gpu.retain();
  first.release();
  const oldWeather = first.request.inputs.weather.texture;
  const changed = { ...f.request, data: f.request.data.slice() };
  changed.data[41] += 100;
  const next = f.cache.acquire(changed, f.source);
  assert(next);
  assert.notEqual(next.gpu, first.gpu);
  assert.equal(first.gpu.current(), false);
  assert.equal(oldWeather.destroys, 0);
  hold();
  assert.equal(oldWeather.destroys, 1);
  f.invalidate();
  assert.equal(next.gpu.current(), false);
  next.release();
  f.cache.destroy();
  f.baked.owner.destroy();
  const other = gpuFixture(),
    wrong = new f.api.CloudSpatialProxyInputCache(other.device, immediate);
  assert.equal(wrong.acquire(f.request, f.source), null);
  assert.equal(other.creates, 0);
  wrong.destroy();
});

test("device loss invalidates a retained epoch and drains it only after its remaining owner releases", async () => {
  const f = await fixture();
  const owned = f.cache.acquire(f.request, f.source);
  assert(owned);
  const hold = owned.gpu.retain();
  owned.release();
  f.gpu.loss.resolve({ reason: "unknown" });
  await settle();
  assert.equal(owned.gpu.current(), false);
  assert(f.cache.bytes > 0);
  assert.equal(f.cache.acquire(f.request, f.source), null);
  hold();
  assert.equal(f.cache.bytes, 0);
  f.baked.owner.destroy();
});

test("OFF and incoherent GPU optical materials decline without allocating an input epoch", async () => {
  const f = await fixture([], { typed: true });
  const creates = f.gpu.creates,
    uploads = f.gpu.uploads;
  const off = {
    ...f.request,
    options: { cloudSpatialHlod: false, cloudSpatialImpostor: false },
  };
  assert.equal(f.cache.acquire(off, f.source), null);
  assert.equal(
    f.cache.acquire(f.request, { ...f.source, materialCoherent: false }),
    null,
  );
  assert.match(f.cache.unsupportedReason, /coherent CPU material/);
  assert.equal(f.gpu.creates, creates);
  assert.equal(f.gpu.uploads, uploads);
  assert.equal(f.cache.bytes, 0);
  f.cache.destroy();
  f.baked.owner.destroy();
});

test("partial allocation and texture/buffer upload failures retain their charge until actual destroy ACK", async () => {
  for (const mode of [
    "create0",
    "create1",
    "create2",
    "view",
    "upload0",
    "upload1",
    "upload2",
    "upload3",
  ]) {
    const f = await fixture([], { typed: true, geographic: true });
    f.cache.destroy();
    const retirements = asynchronousRetirements(f.api),
      cache = new f.api.CloudSpatialProxyInputCache(
        f.gpu.device,
        retirements.retire,
      );
    const creates = f.gpu.creates,
      uploads = f.gpu.uploads;
    if (mode.startsWith("create"))
      f.gpu.device.failCreate = creates + Number(mode.slice(6));
    else if (mode === "view") f.gpu.device.failView = true;
    else f.gpu.device.failWrite = uploads + Number(mode.slice(6));
    const context = { resourceGeneration: 1 };
    f.api.beginCloudCommandFrame(context, 0);
    assert.equal(cache.acquire(f.request, f.source, context), null, mode);
    if (mode.startsWith("upload"))
      assert.equal(
        f.api.getCloudCommandStatistics(context).failedUploads,
        1,
        mode,
      );
    if (retirements.attempts.length) assert(cache.bytes > 0, mode);
    for (const attempt of retirements.attempts) await attempt.complete();
    assert.equal(cache.bytes, 0, mode);
    f.gpu.device.failCreate = -1;
    f.gpu.device.failView = false;
    f.gpu.device.failWrite = -1;
    const retry = cache.acquire(f.request, f.source);
    assert(retry, mode);
    retry.release();
    cache.destroy();
    for (const attempt of retirements.attempts)
      if (attempt.result === undefined) await attempt.complete();
    assert.equal(cache.bytes, 0, mode);
    f.baked.owner.destroy();
  }
});

test("shared per-device admission refuses insufficient remaining memory without native allocation", async () => {
  const f = await fixture();
  const reservation = f.api.reserveCloudMemory(
    f.gpu.device,
    256 * 1024 * 1024 - 16,
  );
  assert(reservation);
  const creates = f.gpu.creates;
  assert.equal(f.cache.acquire(f.request, f.source), null);
  assert.equal(f.gpu.creates, creates);
  assert.equal(f.cache.bytes, 0);
  assert.equal(f.cache.pending, true);
  reservation.release();
  const owned = f.cache.acquire(f.request, f.source);
  assert(owned);
  owned.release();
  f.cache.destroy();
  f.baked.owner.destroy();
});

test("actual synoptic provider callbacks do not prevent an owned immutable input capture", async () => {
  const f = await fixture();
  const provider = new f.api.WeatherProvider(
    new f.api.SynopticWeatherSource(7, 16, 9),
    { time: new Date("2026-10-19T12:00:00Z") },
  );
  let publication;
  const deadline = Date.now() + 5000;
  while (!publication && Date.now() < deadline) {
    publication = provider.getPackedPublication(16, 9);
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  assert(publication, provider.lastError ?? "provider publication missing");
  assert.equal(
    typeof publication.current.environmentalTensors.sample,
    "function",
  );
  f.request.inputs.publication = publication.current;
  const owned = f.cache.acquire(f.request, f.source);
  assert(owned);
  assert.notEqual(
    owned.request.inputs.publication.bytes,
    publication.current.bytes,
  );
  assert.equal(
    owned.request.inputs.publication.environmentalTensors,
    undefined,
  );
  owned.release();
  f.cache.destroy();
  f.baked.owner.destroy();
  provider.setSource(null);
});

async function assertFlowBytes(api) {
  const baseline = JSON.parse(
    fs.readFileSync(
      new URL("./cloud-spatial-proxy-flow-baseline.json", import.meta.url),
      "utf8",
    ),
  );
  for (const expected of baseline.cases) {
    const field = expected.levels ? flowField(expected.levels) : undefined;
    const packed = api.packCloudMaterialFlow(field);
    assert.equal(packed.byteLength, expected.bytes, expected.name);
    assert.equal(sha(new Uint8Array(packed)), expected.sha256, expected.name);
    assert.deepEqual([...new Uint32Array(packed, 0, 4)], expected.header);
    const gpu = gpuFixture(),
      owner = new api.CloudMaterialFlowResources();
    const uploaded = owner.prepare(gpu.device, field, 0);
    assert.deepEqual(
      uploaded.data,
      new Uint8Array(packed),
      "the existing owner calls the same shared layout",
    );
    owner.destroy();
  }
  const values = new Float32Array(api.packCloudMaterialFlow(flowField(3)), 16);
  assert(
    Math.abs(values[32 * 8] - 0.35) < 1e-6,
    "north-pole displacement averages the entire row",
  );
  assert(
    Math.abs(values[33 * 8] - 2.75) < 1e-6,
    "south-pole displacement averages the entire row",
  );
  assert.equal(
    values[2 * 34 * 8 + 32 * 8 + 3],
    2000,
    "each altitude remains in its own pole record",
  );
}
test("shared flow packing is byte-identical to the unchanged uploader for neutral, altitude and pole fields", async () => {
  await assertFlowBytes((await loadInputs()).api);
});

test("the approved flow-byte predicate rejects an unreachable pole-averaging contribution", async () => {
  const { api } = await loadInputs([
    {
      file: "WebGPUCloudMaterialFlowLayout.ts",
      before: "for (let x = 0; x < field.width; x++) {",
      after: "for (let x = 0; false && x < field.width; x++) {",
    },
  ]);
  await assert.rejects(() => assertFlowBytes(api), { code: "ERR_ASSERTION" });
});

async function actualDensitySource() {
  const { composeRendererTemplate } = await import(
    pathToFileURL(
      path.join(root, "Tools/visual-regression/lib/engine-shader-source.mjs"),
    )
  );
  return composeRendererTemplate(
    "Renderer/WebGPU/WebGPUProceduralCloudRenderer.ts",
    "PROCEDURAL_CLOUDS_SOURCE",
    (relative) => fs.readFileSync(path.join(engine, relative), "utf8"),
  );
}

test("actual producer retains input and noise through pending compilation and cancels without late allocation", async () => {
  const { api } = await loadInputs([], true),
    gpu = gpuFixture(),
    baked = await bakedNoise(api, gpu);
  const f = requestFixture(api, gpu, baked);
  f.request.inputs.source = await actualDensitySource();
  const cache = new api.CloudSpatialProxyInputCache(gpu.device, immediate),
    producer = new api.CloudSpatialProxy(gpu.device, immediate);
  const owned = cache.acquire(f.request, f.source);
  assert(owned);
  gpu.device.deferPipelines = true;
  producer.prepare(owned.request, owned.gpu, { scope: {}, number: 0 });
  await settle();
  assert(producer.pending);
  assert(gpu.pipelines.length > 0);
  owned.release();
  cache.destroy();
  baked.owner.destroy();
  assert(cache.bytes > 0);
  assert.equal(baked.noise.shapeTexture.destroys, 0);
  producer.destroy();
  assert.equal(cache.bytes, 0);
  assert.equal(baked.noise.shapeTexture.destroys, 1);
  const creates = gpu.creates;
  for (let turn = 0; turn < 4; turn++) {
    for (const gate of gpu.pipelines) gate.resolve();
    await settle();
  }
  assert.equal(
    gpu.creates,
    creates,
    "late compiler resolution cannot allocate a cancelled native input/output epoch",
  );
});

test("actual producer and View retain borrowed noise until the exact accepted encoder disposition", async () => {
  const { api } = await loadInputs([], true),
    gpu = gpuFixture(),
    baked = await bakedNoise(api, gpu);
  const f = requestFixture(api, gpu, baked);
  f.request.inputs.source = await actualDensitySource();
  const cache = new api.CloudSpatialProxyInputCache(gpu.device, immediate),
    producer = new api.CloudSpatialProxy(gpu.device, immediate),
    view = new api.CloudSpatialProxyView(gpu.device, producer, immediate);
  const owned = cache.acquire(f.request, f.source);
  assert(owned);
  const frameScope = {};
  let ready = false;
  for (let frame = 0; frame < 80 && !ready; frame++) {
    ready = producer.prepare(owned.request, owned.gpu, {
      scope: frameScope,
      number: frame,
    });
    await settle();
  }
  assert(ready, String(producer.error));
  const encoder = gpu.device.createCommandEncoder(),
    callbacks = [];
  const owner = {
    enqueueAfterCommandEncoderSubmit(candidate, callback) {
      if (candidate !== encoder) return false;
      callbacks.push(callback);
      return true;
    },
  };
  assert.equal(
    view.binding(
      owner,
      gpu.device.createCommandEncoder(),
      owned.request,
      owned.gpu,
    ),
    null,
    "a different encoder cannot acquire a physical lease",
  );
  const binding = view.binding(owner, encoder, owned.request, owned.gpu);
  assert(binding);
  assert.equal(callbacks.length, 1);
  owned.release();
  cache.destroy();
  baked.owner.destroy();
  view.destroy();
  producer.destroy();
  assert(cache.bytes > 0);
  assert.equal(baked.noise.shapeTexture.destroys, 0);
  callbacks[0](false);
  callbacks[0](true);
  assert.equal(cache.bytes, 0);
  assert.equal(baked.noise.shapeTexture.destroys, 1);
  assert.equal(baked.noise.detailTexture.destroys, 1);
});

async function assertBorrowedLifetime(f) {
  const owned = f.cache.acquire(f.request, f.source);
  assert(owned);
  const release = owned.gpu.retain();
  owned.release();
  f.cache.destroy();
  f.baked.owner.destroy();
  try {
    assert(f.cache.bytes > 0, "an outstanding producer retains owned inputs");
    assert.equal(
      f.baked.noise.shapeTexture.destroys,
      0,
      "an outstanding producer retains borrowed noise",
    );
  } finally {
    release();
  }
  assert.equal(f.cache.bytes, 0);
  assert.equal(f.baked.noise.shapeTexture.destroys, 1);
}
const mutants = [
  [
    "unreachable noise lease accounting",
    "WebGPUCloudNoisePreparation.ts",
    "epoch.leases++;",
    "if (false) epoch.leases++;",
    assertBorrowedLifetime,
  ],
  [
    "unreachable input lease accounting",
    "WebGPUCloudSpatialProxyInputs.ts",
    "epoch.references++;",
    "if (false) epoch.references++;",
    assertBorrowedLifetime,
  ],
  [
    "unreachable borrowed noise release",
    "WebGPUCloudSpatialProxyInputs.ts",
    "this.releaseNoise(epoch.noise);",
    "if (false) this.releaseNoise(epoch.noise);",
    assertBorrowedLifetime,
  ],
  [
    "unreachable source currentness",
    "WebGPUCloudSpatialProxyInputs.ts",
    "epoch.source.current() === true &&",
    "(true || epoch.source.current() === true) &&",
    async (f) => {
      const owned = f.cache.acquire(f.request, f.source);
      assert(owned);
      f.invalidate();
      assert.equal(owned.gpu.current(), false);
      owned.release();
      f.cache.destroy();
      f.baked.owner.destroy();
    },
  ],
  [
    "unreachable noise currentness",
    "WebGPUCloudSpatialProxyInputs.ts",
    "epoch.noise.current() === true",
    "(true || epoch.noise.current() === true)",
    async (f) => {
      const owned = f.cache.acquire(f.request, f.source);
      assert(owned);
      f.baked.owner.destroy();
      assert.equal(owned.gpu.current(), false);
      owned.release();
      f.cache.destroy();
    },
  ],
  [
    "unreachable cache reuse",
    "WebGPUCloudSpatialProxyInputs.ts",
    "this.reusable(previous, request, inputSource)",
    "false && this.reusable(previous, request, inputSource)",
    async (f) => {
      const first = f.cache.acquire(f.request, f.source);
      assert(first);
      const second = f.cache.acquire(f.request, f.source);
      assert(second);
      assert.equal(first.gpu, second.gpu);
      first.release();
      second.release();
      f.cache.destroy();
      f.baked.owner.destroy();
    },
  ],
];
for (const [name, file, before, after, predicate] of mutants) {
  test("actual-site inertness: " + name, async () => {
    const f = await fixture([{ file, before, after }]);
    await assert.rejects(() => predicate(f), { code: "ERR_ASSERTION" });
    f.cache.destroy();
    f.baked.owner.destroy();
  });
}

test("the actual import census rejects an otherwise valid unrecognized helper import", async () => {
  await assert.rejects(
    () =>
      loadInputs([
        {
          file: "WebGPUCloudSpatialProxyInputs.ts",
          before:
            'import { CloudInputMemory } from "./WebGPUCloudInputMemory.js";',
          after:
            'import { CloudInputMemory } from "./WebGPUCloudInputMemory.js";\nimport "./WebGPUCloudTierPresets.js";',
        },
      ]),
    /fail-closed actual input import census/,
  );
});

test("reentrant noise callbacks retire once and preserve only thrown callbacks for explicit retry", async () => {
  await assertReentrantRetirement((await loadInputs()).api);
});

async function releaseInputs() {
  const initial = await loadInputs();
  const { constructRegex } = await import(
    pathToFileURL(path.join(root, "scripts/build.js"))
  );
  const mutations = [];
  for (const name of [
    "WebGPUCloudNoisePreparation.ts",
    "WebGPUCloudSpatialProxyInputs.ts",
    "WebGPUCloudInputMemory.ts",
    "WebGPUCloudWorkBudgets.ts",
  ]) {
    const physical = initial.loaded.get("Renderer/WebGPU/" + name);
    assert(physical, "actual release subject is loaded: " + name);
    const before = fs.readFileSync(physical, "utf8").replace(/\r\n/g, "\n");
    const after = before.replace(constructRegex("debug", false), "");
    if (before !== after) mutations.push({ file: name, before, after });
  }
  assert(
    mutations.some((mutation) => mutation.file === "WebGPUCloudInputMemory.ts"),
  );
  return loadInputs(mutations);
}

test("reentrant noise retirement and input ACK debt remain correct after actual release stripping", async () => {
  const { api } = await releaseInputs();
  await assertReentrantRetirement(api);
  await assertCrossEpochDrain(api);
  const gpu = gpuFixture(),
    baked = await bakedNoise(api, gpu, true);
  const input = requestFixture(api, gpu, baked, {
    typed: true,
    vertical: true,
    populations: true,
    geographic: true,
    perlinWorley: true,
  });
  const retirements = asynchronousRetirements(api),
    cache = new api.CloudSpatialProxyInputCache(gpu.device, retirements.retire);
  const owned = cache.acquire(input.request, input.source);
  assert(owned);
  const hold = owned.gpu.retain(),
    bytes = cache.bytes;
  assert(bytes > 0);
  let census = 0;
  cache.visitGpuResources(() => census++);
  assert.equal(census, 0, "debug census was actually stripped");
  owned.release();
  cache.destroy();
  baked.owner.destroy();
  assert.equal(owned.gpu.current(), false);
  assert.equal(retirements.attempts.length, 0);
  hold();
  hold();
  assert.equal(cache.bytes, bytes);
  assert.equal(baked.noise.shapePWTexture.destroys, 1);
  const first = retirements.attempts[0];
  first.resource.fail = true;
  assert.equal(await first.complete(), false);
  cache.retryRetirement();
  assert.equal(retirements.attempts.at(-1).resource, first.resource);
  first.destroyed();
  first.failed();
  assert.equal(cache.bytes, bytes);
  first.resource.fail = false;
  for (const attempt of retirements.attempts.slice(1)) await attempt.complete();
  assert.equal(cache.bytes, 0);
});

test("cross-epoch final releases drain without another trigger and defer same-sweep failures", async () => {
  await assertCrossEpochDrain((await loadInputs()).api);
});

async function assertPrepareRetirementBoundary(api) {
  const gpu = gpuFixture();
  let owner,
    reentered = false;
  const baked = await bakedNoise(api, gpu, false, (texture) => {
    if (!reentered) {
      reentered = true;
      owner.destroy();
    }
    texture.destroy();
  });
  owner = baked.owner;
  let result;
  for (let turn = 0; turn < 20 && !reentered; turn++) {
    result = owner.prepare(true);
    await settle();
  }
  assert(reentered);
  assert.equal(
    result,
    null,
    "a retirement callback destroyed the new generation before preparation returned",
  );
  assert.equal(gpu.native.length, 5);
  assert.deepEqual(
    gpu.native.map((texture) => texture.destroys),
    [1, 1, 1, 1, 1],
  );
  owner.destroy();
  owner.retryRetirement();
  assert.deepEqual(
    gpu.native.map((texture) => texture.destroys),
    [1, 1, 1, 1, 1],
  );
}

test("reentrant previous-epoch retirement cannot return destroyed new noise resources", async () => {
  await assertPrepareRetirementBoundary((await loadInputs()).api);
});

test("destruction during a noise bake retires its unpublished result", async () => {
  const { api } = await loadInputs(),
    gpu = gpuFixture(),
    owner = new api.CloudNoisePreparation(gpu.device);
  owner.prepare(false);
  await settle();
  const create = gpu.device.createTexture.bind(gpu.device);
  let reentered = false;
  gpu.device.createTexture = (descriptor) => {
    const texture = create(descriptor);
    if (!reentered) {
      reentered = true;
      owner.destroy();
    }
    return texture;
  };
  assert.equal(
    owner.prepare(false),
    null,
    "a destroyed owner must decline the completed bake",
  );
  assert(reentered);
  assert.equal(gpu.native.length, 2);
  assert.deepEqual(
    gpu.native.map((texture) => texture.destroys),
    [1, 1],
  );
  owner.retryRetirement();
  assert.deepEqual(
    gpu.native.map((texture) => texture.destroys),
    [1, 1],
  );
});

test("a request replaced during a noise bake cannot publish the stale variant", async () => {
  const { api } = await loadInputs(),
    gpu = gpuFixture(),
    owner = new api.CloudNoisePreparation(gpu.device);
  owner.prepare(false);
  await settle();
  const create = gpu.device.createTexture.bind(gpu.device);
  let reentered = false;
  gpu.device.createTexture = (descriptor) => {
    const texture = create(descriptor);
    if (!reentered) {
      reentered = true;
      owner.prepare(true);
    }
    return texture;
  };
  assert.equal(
    owner.prepare(false),
    null,
    "a superseded request must decline the completed bake",
  );
  assert(reentered);
  assert.deepEqual(
    gpu.native.map((texture) => texture.destroys),
    [1, 1],
  );
  gpu.device.createTexture = create;
  let result;
  for (let turn = 0; turn < 20 && !result; turn++) {
    result = owner.prepare(true);
    await settle();
  }
  assert(result?.shapePWTexture);
  owner.destroy();
  assert.deepEqual(
    gpu.native.map((texture) => texture.destroys),
    [1, 1, 1, 1, 1],
  );
});

test("the same reentry predicate rejects the old post-callback retirement ordering", async () => {
  const file = "WebGPUCloudNoisePreparation.ts";
  const guard = noiseFlushGuard(subject("Renderer/WebGPU/" + file));
  const { api } = await loadInputs([
    {
      file,
      before: guard,
      after: "if (!epoch.retired || epoch.leases !== 0) return;",
    },
    {
      file,
      before: "if (this.retiring) {\n      return;\n    }",
      after: "if (false && this.retiring) {\n      return;\n    }",
    },
    {
      file,
      before: "for (const texture of [...epoch.pending]) {",
      after: "for (const texture of epoch.pending) {",
    },
    {
      file,
      before:
        "        epoch.pending.delete(texture);\n        epoch.inFlight.add(texture);",
      after: "",
    },
    {
      file,
      before: "          this.retireTexture(texture);",
      after:
        "          this.retireTexture(texture);\n          epoch.pending.delete(texture);",
    },
  ]);
  await assert.rejects(() => assertReentrantRetirement(api), {
    code: "ERR_ASSERTION",
  });
});

test("the same prepare predicate rejects unreachable post-retirement currentness", async () => {
  const source = subject("Renderer/WebGPU/WebGPUCloudNoisePreparation.ts");
  const anchor = "    const current =";
  assert.equal(source.split(anchor).length - 1, 1);
  const start = source.indexOf(anchor),
    end = source.indexOf(";", start) + 1;
  assert(end > start);
  const { api } = await loadInputs([
    {
      file: "WebGPUCloudNoisePreparation.ts",
      before: source.slice(start, end),
      after: "    const current = true;",
    },
  ]);
  await assert.rejects(() => assertPrepareRetirementBoundary(api), {
    code: "ERR_ASSERTION",
  });
});

test("the same cross-epoch predicate rejects an owner-wide final-release suppression guard", async () => {
  const file = "WebGPUCloudNoisePreparation.ts";
  const guard = noiseFlushGuard(subject("Renderer/WebGPU/" + file));
  const { api } = await loadInputs([
    {
      file,
      before: guard,
      after:
        "if (this.retiring || !epoch.retired || epoch.leases !== 0) return;",
    },
  ]);
  await assert.rejects(() => assertCrossEpochDrain(api), {
    code: "ERR_ASSERTION",
  });
});
