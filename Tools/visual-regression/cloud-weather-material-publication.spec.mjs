// @purpose Actual cooperative/worker typed cloud material and atomic publication contracts.
// @status ACTIVE
import assert from "node:assert/strict";
import test from "node:test";
import {
  deferred,
  field,
  installWorker,
  pollPublication,
  publicationApi,
} from "./cloud-weather-material-publication-support.mjs";

const T0 = Date.UTC(2026, 0, 1),
  HOUR = 3_600_000;
// Typed material is packed and published only when a consumer asks for it.
const TYPED = { typedMaterials: true };
function typedProvider(api, fetchField) {
  const provider = new api.WeatherProvider({ fetchField });
  provider.typedMaterials = true;
  return provider;
}

test("scalar genus, explicit material and observed optics reach aggregate and all per-deck packed metadata", async () => {
  const api = await publicationApi(),
    source = field(api, 8, 2);
  const packed = api.packWeatherFieldDetailed(source, 8, 5, TYPED);
  assert(packed.material);
  assert.equal(
    packed.material.bytes.length,
    packed.material.width * packed.material.height * 16,
  );
  assert(packed.layers.materials.every(Boolean));
  assert.equal(
    api.packedWeatherCloudLayerFrame(packed.layers, 1, 8, 5).material,
    packed.layers.materials[1],
  );
  const optical = api.unpackWeatherCloudOptics(packed.material);
  assert(Math.abs(optical[1] - 0.002) < 0.00001);
  for (const population of source.layers) delete population.material;
  delete source.material;
  const scalar = api.packWeatherFieldDetailed(source, 8, 5, TYPED);
  const values = scalar.layers.materials.map((value) =>
    api.unpackWeatherCloudMaterial(value),
  );
  assert.notDeepEqual(values[0], values[1]);
  assert.notDeepEqual(values[1], values[2]);
});

test("fractional scalar genus stays unknown and an unknown mixture share remains configured fallback", async () => {
  const api = await publicationApi(),
    source = field(api);
  delete source.material;
  delete source.layers;
  source.type.fill(2.5);
  assert.equal(
    api.packWeatherFieldDetailed(source, 1, 1, TYPED).material,
    undefined,
  );
  source.type.set([1, 2.5, 1, 2.5]);
  const packed = api.packWeatherFieldDetailed(source, 1, 1, TYPED).material;
  const support = api.unpackWeatherCloudMaterial(packed)[0];
  assert(
    Math.abs(support - 0.5) < 0.01,
    "only the known half contributes typed material",
  );
});

async function assertOwnedPacking(api) {
  const source = field(api, 8, 2);
  const expected = api.packWeatherFieldDetailed(source, 512, 128, TYPED);
  const pending = api.packWeatherFieldDetailedAsync(source, 512, 128, TYPED);
  source.material.fill(0);
  source.opticalDepth.fill(40);
  for (const layer of source.layers) {
    layer.material.fill(0);
    layer.opticalDepth.fill(60);
  }
  const packed = await pending;
  assert.deepEqual(
    packed.material,
    expected.material,
    "aggregate physical arrays are pack-owned before yielding",
  );
  assert.deepEqual(
    packed.layers.materials,
    expected.layers.materials,
    "layer physical arrays are pack-owned before yielding",
  );
}

test("cooperative packing clones aggregate and per-deck material/optical arrays before yielding", async () => {
  await assertOwnedPacking(await publicationApi());
});

test("the ownership predicate rejects borrowed aggregate and per-deck physical arrays", async () => {
  for (const [file, before, after] of [
    [
      "WeatherTexPacker.ts",
      "material: field.material.slice()",
      "material: field.material",
    ],
    [
      "WeatherTexPacker.ts",
      "opticalDepth: field.opticalDepth.slice()",
      "opticalDepth: field.opticalDepth",
    ],
    [
      "WeatherCloudLayers.ts",
      "material: layer.material.slice()",
      "material: layer.material",
    ],
    [
      "WeatherCloudLayers.ts",
      "opticalDepth: layer.opticalDepth.slice()",
      "opticalDepth: layer.opticalDepth",
    ],
  ]) {
    const mutant = await publicationApi([{ file, before, after }]);
    await assert.rejects(
      () => assertOwnedPacking(mutant),
      assert.AssertionError,
    );
  }
});

async function assertWorkerClosure(t, api) {
  const records = installWorker(t, api),
    source = field(api, 8, 3);
  const expected = api.packWeatherFieldDetailed(source, 8, 5, TYPED);
  const packed = await api.packWeatherFieldDetailedAsync(source, 8, 5, {
    useWorkers: true,
    ...TYPED,
  });
  assert.deepEqual(
    packed,
    expected,
    "main and worker physical metadata are identical",
  );
  const record = records.find(({ parameters }) => parameters.kind === "pack");
  assert(record);
  assert.equal(record.owned.length, 4);
  assert.equal(new Set(record.transfers).size, record.transfers.length);
  assert(
    record.owned.every((bytes) => bytes.byteLength === 0),
    "every worker-owned physical output was transferred",
  );
  assert(source.material.byteLength > 0 && source.opticalDepth.byteLength > 0);
  assert(
    source.layers.every(
      (layer) =>
        layer.material.byteLength > 0 && layer.opticalDepth.byteLength > 0,
    ),
  );
  assert(
    packed.material.bytes.byteLength > 0 &&
      packed.layers.materials.every((value) => value.bytes.byteLength > 0),
  );
  let currentField = source;
  const provider = typedProvider(api, async () => currentField);
  provider.useWorkers = true;
  provider.setTimeMode("scene");
  provider.tickSceneTime(T0);
  const first = await pollPublication(provider, T0),
    before = first.current.material.bytes.slice();
  currentField = field(api, 1, 9);
  provider.tickSceneTime(T0 + HOUR);
  await pollPublication(provider, T0 + HOUR);
  assert(
    first.current.material.bytes.byteLength > 0,
    "later transfers cannot detach live provider material",
  );
  assert(
    first.current.layers.materials.every((value) => value.bytes.byteLength > 0),
  );
  assert.deepEqual(first.current.material.bytes, before);
}

test("worker transport owns and transfers every new physical output without detaching source arrays", async (t) => {
  await assertWorkerClosure(t, await publicationApi());
});

test("worker equivalence and transfer predicates reject omitted physical input or transfer", async (t) => {
  for (const mutation of [
    {
      file: "WeatherTexPacker.ts",
      before: "material: snapshot.material",
      after: "material: undefined",
    },
    {
      file: "WeatherTexPacker.ts",
      before: "opticalDepth: snapshot.opticalDepth",
      after: "opticalDepth: undefined",
    },
    {
      file: "createCloudWeather.js",
      before: "buffers.push(result.material.bytes.buffer)",
      after: "void result.material.bytes.buffer",
    },
  ]) {
    const mutant = await publicationApi([mutation]);
    await assert.rejects(
      () => assertWorkerClosure(t, mutant),
      assert.AssertionError,
    );
  }
});

async function assertPhysicalPublication(api, changeDeck = false) {
  let value = field(api, 8, 2);
  const provider = typedProvider(api, async () => value);
  provider.setTimeMode("scene");
  provider.tickSceneTime(T0);
  const first = await pollPublication(provider, T0);
  assert(
    Object.isFrozen(first) &&
      Object.isFrozen(first.current) &&
      Object.isFrozen(first.current.material),
  );
  assert(
    Object.isFrozen(first.current.layers) &&
      Object.isFrozen(first.current.layers.materials),
  );
  const old = first.current.material.bytes.slice();
  value = field(api, 8, 2);
  provider.tickSceneTime(T0 + HOUR);
  const same = await pollPublication(provider, T0 + HOUR);
  assert.equal(same.current.contentVersion, first.current.contentVersion);
  assert.equal(same.current.material, first.current.material);
  assert.equal(same.current.layers, first.current.layers);
  value = field(api, 8, 2);
  if (changeDeck === "material") value.material = field(api, 1, 2).material;
  else if (changeDeck) value.layers[1].opticalDepth.fill(7);
  else value.opticalDepth.fill(7);
  provider.tickSceneTime(T0 + 2 * HOUR);
  const changed = await pollPublication(provider, T0 + 2 * HOUR);
  assert.deepEqual(
    changed.current.bytes,
    same.current.bytes,
    "legacy control bytes do not reveal the physical change",
  );
  assert.notEqual(
    changed.current.contentVersion,
    same.current.contentVersion,
    "physical changes cannot reuse a stale generation",
  );
  assert.equal(changed.previous, same.current);
  if (changeDeck === true)
    assert.notEqual(
      changed.current.layers.materials[1],
      same.current.layers.materials[1],
    );
  else assert.notEqual(changed.current.material, same.current.material);
  assert.deepEqual(
    first.current.material.bytes,
    old,
    "an earlier immutable publication stays valid",
  );
}

test("atomic publications reuse identical physical identity and version but advance for aggregate or per-deck optics-only changes", async () => {
  const api = await publicationApi();
  await assertPhysicalPublication(api);
  await assertPhysicalPublication(api, true);
  await assertPhysicalPublication(api, "material");
});

test("publication predicates reject ignoring aggregate or per-deck physical bytes", async () => {
  for (const [before, changeDeck] of [
    ["sameWeatherMaterial(previous.material, next.material)", false],
    ["sameWeatherMaterial(x.materials?.[index], y.materials?.[index])", true],
  ]) {
    const mutant = await publicationApi([
      { file: "WeatherPackedContent.ts", before, after: "true" },
    ]);
    await assert.rejects(
      () => assertPhysicalPublication(mutant, changeDeck),
      assert.AssertionError,
    );
  }
});

test("cancelled cooperative physical packing publishes nothing and preserves a valid earlier snapshot", async () => {
  const api = await publicationApi(),
    source = field(api),
    provider = typedProvider(api, async () => source);
  const valid = await pollPublication(provider),
    before = valid.current.material.bytes.slice();
  let cancelled = false;
  const pending = api.packWeatherFieldDetailedAsync(
    field(api, 8, 7),
    512,
    128,
    TYPED,
    () => cancelled,
  );
  cancelled = true;
  assert.equal(await pending, null);
  assert.equal(provider.getPackedPublication(8, 5), valid);
  assert.deepEqual(valid.current.material.bytes, before);
});

async function assertModeRace(api) {
  const old = deferred();
  let fetches = 0;
  const provider = typedProvider(api, async () =>
    ++fetches === 1 ? old.promise : field(api, 8, 7),
  );
  provider.setTimeMode("historical");
  provider.setTime(new Date(T0));
  provider.getPackedPublication(8, 5);
  provider.setTimeMode("live");
  provider.tick(T0);
  old.resolve(field(api, 1, 1));
  const current = await pollPublication(provider, T0);
  assert(fetches >= 2, "the new mode must fetch its own physical field");
  const optical = api.unpackWeatherCloudOptics(current.current.material);
  assert(Math.abs(optical[1] - 0.007) < 0.00001);
}

test("same-key mode and source races cannot publish a superseded typed field", async () => {
  const api = await publicationApi();
  await assertModeRace(api);
  const old = deferred();
  const provider = typedProvider(api, () => old.promise);
  provider.getPackedPublication(8, 5);
  provider.setSource({ fetchField: async () => field(api, 8, 9) });
  old.resolve(field(api, 1, 1));
  const current = await pollPublication(provider);
  assert(
    Math.abs(
      api.unpackWeatherCloudOptics(current.current.material)[1] - 0.009,
    ) < 0.00001,
  );
});

test("the same-key mode race predicate rejects an unreachable production mode guard", async () => {
  const mutant = await publicationApi([
    {
      file: "WeatherProvider.ts",
      before:
        '    this._resetFields();\n    if (mode === "scene" || this._timeMode === "scene") {',
      after: '    if (mode === "scene" || this._timeMode === "scene") {',
    },
    {
      file: "WeatherProvider.ts",
      before: "this._timeMode !== mode ||",
      after: "false ||",
    },
  ]);
  await assert.rejects(() => assertModeRace(mutant), assert.AssertionError);
});
