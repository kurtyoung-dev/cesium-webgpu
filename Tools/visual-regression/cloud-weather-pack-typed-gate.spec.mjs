// @purpose With typed materials not requested, the weather pack and the provider's slice publication do the base's work and no more.
// @status ACTIVE
import assert from "node:assert/strict";
import test from "node:test";
import {
  describePack,
  gateFixtures,
  installWorker,
  pollPublication,
  publicationApi,
} from "./cloud-weather-material-publication-support.mjs";

const T0 = Date.UTC(2026, 0, 1),
  HOUR = 3_600_000;
const TYPED = { typedMaterials: true };

// Descriptions of the gate fixtures' packs, taken from the packer as it was
// before typed material existed: `keys` are the result's own keys, and every
// plane is the sha256 of its bytes. They are read with `describePack` over the
// fixtures of `gateFixtures`, packed at the size each fixture names.
const BASE_PACKS = {
  "coarse grid with explicit material and populations": {
    keys: [
      "bytes",
      "fillKind",
      "filledTexels",
      "global",
      "layers",
      "observedTexels",
      "registration",
      "vertical",
    ],
    bytes: "e941dc655ed73ccb1aba230ff766a23d2de46cab24ead1efd9896e1f9092b068",
    vertical: {
      bytes: "c594f9ddf550566a532f3bd9037ed49a20e56537c84262bfa43d332a1376126f",
      minimumBase: 1000,
      maximumTop: 2000,
    },
    layers: {
      keys: ["bounds", "bytes"],
      bytes: "ed88a1c14ca67b9d7269534a1e0e32991466feb042bb338615a90809b498a632",
      bounds: [
        {
          minimumBase: 1000,
          maximumTop: 2000,
        },
        {
          minimumBase: 1000,
          maximumTop: 2000,
        },
        {
          minimumBase: 1000,
          maximumTop: 2000,
        },
      ],
    },
    observedTexels: 40,
    filledTexels: 0,
    registration: "node",
    fillKind: "procedural",
    global: true,
  },
  "grid at texture resolution": {
    keys: [
      "bytes",
      "fillKind",
      "filledTexels",
      "global",
      "observedTexels",
      "registration",
      "vertical",
    ],
    bytes: "4ed7a8cdcc9ea4e893df30d53be2876636d800c808b8817b284050534aeb29c6",
    vertical: {
      bytes: "3ca2f42e0516d1bdefd41d8bb241db6a35a735abf617bc2403c729e95b1eb413",
      minimumBase: 2255,
      maximumTop: 7244.5,
    },
    observedTexels: 12,
    filledTexels: 0,
    registration: "node",
    fillKind: "procedural",
    global: true,
  },
  "regional window with constant fill and populations": {
    keys: [
      "bytes",
      "fillKind",
      "filledTexels",
      "global",
      "layers",
      "observedTexels",
      "registration",
      "vertical",
    ],
    bytes: "09a68aca8c86f821248a64ad6436985d37036cf6bdd75e062036e5c32b649575",
    vertical: {
      bytes: "186f4ef15e27610fff94b7578cfde80aa4cfea3d72c7dc2e6f3af5545ca4e2d4",
      minimumBase: 1297.5,
      maximumTop: 5366,
    },
    layers: {
      keys: ["bounds", "bytes"],
      bytes: "12109729e83afd405e8bf477b7c4960e1ca3e8c2fa9918703b5fa719c2baf1e4",
      bounds: [
        {
          minimumBase: 667.5,
          maximumTop: 4692,
        },
        {
          minimumBase: 512,
          maximumTop: 3366.5,
        },
        {
          minimumBase: 519.5,
          maximumTop: 3980.5,
        },
      ],
    },
    observedTexels: 12,
    filledTexels: 116,
    registration: "node",
    fillKind: "constant",
    global: false,
  },
};

// The fields of a published slice before typed material existed.
const BASE_SLICE_KEYS = [
  "contentVersion",
  "width",
  "height",
  "timeMs",
  "bytes",
  "vertical",
  "layers",
  "validTime",
  "presentWeather",
  "environmentalTensors",
  "flow",
  "packStats",
];

function assertDescribesBase(description, fixture, message) {
  assert.deepEqual(description, BASE_PACKS[fixture.name], message);
}

function withoutTypedMaterial(description) {
  const { keys, layers, ...rest } = description;
  return {
    ...rest,
    keys: keys.filter((key) => key !== "material"),
    ...(layers
      ? {
          layers: {
            ...layers,
            keys: layers.keys.filter((key) => key !== "materials"),
          },
        }
      : {}),
  };
}

function packOptions(fixture, extra) {
  return { ...fixture.options, ...extra };
}

async function assertUnrequestedPack(api) {
  for (const fixture of gateFixtures(api)) {
    const { name, field, width, height } = fixture;
    for (const options of [
      packOptions(fixture),
      packOptions(fixture, { typedMaterials: false }),
    ]) {
      const result = api.packWeatherFieldDetailed(
        field,
        width,
        height,
        options,
      );
      assert.equal(
        result.material,
        undefined,
        `${name}: no typed material was requested, so the pack has none`,
      );
      assertDescribesBase(
        describePack(result),
        fixture,
        `${name}: without a typed-material request the pack equals the base's`,
      );
    }
    const cooperative = await api.packWeatherFieldDetailedAsync(
      field,
      width,
      height,
      packOptions(fixture),
    );
    assertDescribesBase(
      describePack(cooperative),
      fixture,
      `${name}: the cooperative pack equals the base's without a typed-material request`,
    );
  }
}

test("a pack without a typed-material request equals the base's pack, synchronously and cooperatively", async () => {
  await assertUnrequestedPack(await publicationApi());
});

test("requesting typed materials adds them and leaves every control plane as the base wrote it", async () => {
  const api = await publicationApi();
  for (const fixture of gateFixtures(api)) {
    const { name, field, width, height } = fixture;
    const result = api.packWeatherFieldDetailed(
      field,
      width,
      height,
      packOptions(fixture, TYPED),
    );
    assert(result.material, `${name}: the request yields typed material`);
    assert.equal(
      result.layers?.materials?.every(Boolean) ?? true,
      true,
      `${name}: every population has typed material`,
    );
    assertDescribesBase(
      withoutTypedMaterial(describePack(result)),
      fixture,
      `${name}: typed material is additive to the base's planes`,
    );
  }
});

async function assertWorkerRequest(t, api) {
  const records = installWorker(t, api);
  const [coarse, , regional] = gateFixtures(api);
  const ran = () =>
    records.filter(({ parameters }) => parameters.kind === "pack");

  for (const fixture of [coarse, regional]) {
    const before = ran().length;
    const off = await api.packWeatherFieldDetailedAsync(
      fixture.field,
      fixture.width,
      fixture.height,
      { useWorkers: true, ...fixture.options },
    );
    const record = ran()[before];
    assert(record, `${fixture.name}: the unrequested pack ran on the worker`);
    assert.equal(
      "typedMaterials" in record.parameters.options,
      false,
      `${fixture.name}: the worker is not told to pack typed material`,
    );
    assert.equal(
      "material" in record.parameters.field ||
        "opticalDepth" in record.parameters.field,
      false,
      `${fixture.name}: the worker is not sent the physical arrays it would not use`,
    );
    assert.equal(
      record.owned.length,
      0,
      "the worker returned no typed material",
    );
    assertDescribesBase(
      describePack(off),
      fixture,
      `${fixture.name}: the worker pack without a request equals the base's`,
    );
  }

  const before = ran().length;
  await api.packWeatherFieldDetailedAsync(
    coarse.field,
    coarse.width,
    coarse.height,
    { useWorkers: true, ...TYPED },
  );
  const onRecord = ran()[before];
  assert.equal(onRecord.parameters.options.typedMaterials, true);
  assert(
    onRecord.parameters.field.material &&
      onRecord.parameters.field.opticalDepth,
    "the worker is sent the physical arrays once typed material is requested",
  );
  assert(onRecord.owned.length > 0, "the worker returned typed material");

  const filled = await api.packWeatherFieldDetailedAsync(
    regional.field,
    regional.width,
    regional.height,
    { useWorkers: true, ...regional.options, ...TYPED },
  );
  assert.equal(
    ran().at(-1).parameters.options.typedMaterials,
    true,
    "the request survives an explicit no-data fill on its way to the worker",
  );
  assert.deepEqual(
    filled,
    api.packWeatherFieldDetailed(
      regional.field,
      regional.width,
      regional.height,
      packOptions(regional, TYPED),
    ),
  );
}

test("the worker is asked for typed material, and sent its inputs, only when a request sets the option", async (t) => {
  await assertWorkerRequest(t, await publicationApi());
});

async function publishSlices(api, typed, hours = 3) {
  const provider = new api.WeatherProvider({
    fetchField: async () => gateFixtures(api)[0].field,
  });
  provider.typedMaterials = typed;
  provider.setTimeMode("scene");
  const publications = [];
  for (let hour = 0; hour < hours; hour++) {
    provider.tickSceneTime(T0 + hour * HOUR);
    publications.push(await pollPublication(provider, T0 + hour * HOUR));
  }
  return { provider, publications };
}

async function assertUnrequestedSlices(api) {
  const { publications } = await publishSlices(api, false);
  const versions = publications.map(({ current }) => current.contentVersion);
  assert.deepEqual(
    versions.map((version) => version - versions[0]),
    [0, 1, 2],
    "equal weather content still takes a new content version at each slice change",
  );
  assert.equal(
    new Set(publications.map(({ current }) => current.bytes)).size,
    3,
    "each slice change publishes new bytes, so the renderer uploads again",
  );
  for (const { current } of publications) {
    assert.deepEqual(
      Object.keys(current),
      BASE_SLICE_KEYS,
      "an unrequested slice has the base's fields and no typed material",
    );
    assert.equal(current.layers.materials, undefined);
  }
  assert.equal(publications[2].previous, publications[1].current);
}

test("without a typed-material request every slice change takes a new content version and new bytes", async () => {
  await assertUnrequestedSlices(await publicationApi());
});

async function assertRequestedSlices(api) {
  const { publications } = await publishSlices(api, true);
  const [first, second, third] = publications.map(({ current }) => current);
  assert(first.material, "the request publishes typed material");
  assert(first.layers.materials.every(Boolean));
  assert.equal(second.contentVersion, first.contentVersion);
  assert.equal(third.contentVersion, first.contentVersion);
  assert.equal(second.bytes, first.bytes);
  assert.equal(second.material, first.material);
}

test("with a typed-material request equal content keeps its version, bytes and material", async () => {
  await assertRequestedSlices(await publicationApi());
});

test("turning the request on or off re-prepares the active slice for the new setting", async () => {
  const api = await publicationApi();
  const { provider } = await publishSlices(api, false, 1);
  provider.typedMaterials = true;
  const on = await pollPublication(provider, T0);
  assert(on.current.material, "the slice is packed again with typed material");
  provider.typedMaterials = false;
  const off = await pollPublication(provider, T0);
  assert.equal("material" in off.current, false);
  assert.notEqual(off.current.contentVersion, on.current.contentVersion);
});

async function assertWordCompare(api) {
  const prototype = Object.getPrototypeOf(Uint8Array.prototype);
  const every = prototype.every;
  let calls = 0;
  prototype.every = function (...parameters) {
    calls++;
    return every.apply(this, parameters);
  };
  try {
    await assertRequestedSlices(api);
  } finally {
    prototype.every = every;
  }
  assert.equal(
    calls,
    0,
    "content reuse compares words, never a per-element callback over a plane",
  );
}

test("content reuse compares planes by word, never with a per-element callback", async () => {
  await assertWordCompare(await publicationApi());
});

function frame() {
  return { afterRender: [] };
}

async function assertDialReachesProvider(api) {
  const states = [];
  const state = () => {
    const created = new api.CloudWeatherState();
    states.push(created);
    return created;
  };
  try {
    const owned = state();
    owned.update({ cloudWeatherMap: true, cloudWeatherSeed: 1 }, frame());
    assert.equal(
      owned.provider.typedMaterials,
      false,
      "the default requests none",
    );
    const dial = (value) => ({
      cloudWeatherMap: true,
      cloudWeatherSeed: 1,
      experimental: { cloudWeatherMaterials: value },
    });
    owned.update(dial(true), frame());
    assert.equal(
      owned.provider.typedMaterials,
      true,
      "the dial reaches the owned provider",
    );
    owned.update(dial(false), frame());
    assert.equal(owned.provider.typedMaterials, false, "the dial released");
    const flat = state();
    flat.update(
      { cloudWeatherMap: true, cloudWeatherMaterials: true },
      frame(),
    );
    assert.equal(
      flat.provider.typedMaterials,
      true,
      "the resolved flat dial reaches it too",
    );
    flat.update(
      {
        cloudWeatherMap: true,
        cloudWeatherMaterials: true,
        cloudWeatherSeed: 5,
      },
      frame(),
    );
    assert.equal(
      flat.provider.typedMaterials,
      true,
      "a replaced owned provider is asked again",
    );

    const external = new api.WeatherProvider({
      fetchField: async () => undefined,
    });
    const requesting = state();
    requesting.update(
      {
        weatherProvider: external,
        experimental: { cloudWeatherMaterials: true },
      },
      frame(),
    );
    assert.equal(
      external.typedMaterials,
      true,
      "the dial reaches a provider the application supplied",
    );
    const bystander = state();
    bystander.update(
      {
        weatherProvider: external,
        experimental: { cloudWeatherMaterials: false },
      },
      frame(),
    );
    assert.equal(
      external.typedMaterials,
      true,
      "a state that asked for nothing releases nothing",
    );
    requesting.update(
      {
        weatherProvider: external,
        experimental: { cloudWeatherMaterials: false },
      },
      frame(),
    );
    assert.equal(
      external.typedMaterials,
      false,
      "the state that asked releases its request",
    );
    requesting.update(
      {
        weatherProvider: external,
        experimental: { cloudWeatherMaterials: true },
      },
      frame(),
    );
    requesting.destroy();
    assert.equal(
      external.typedMaterials,
      false,
      "destroying the state releases its request",
    );
  } finally {
    for (const created of states) created.destroy();
  }
}

test("the typed-material dial reaches the provider the state binds, and is released with it", async () => {
  await assertDialReachesProvider(await publicationApi());
});

// One state with the dial on binds an application provider, another, then its
// own weather map, and back: the provider it leaves reads no request and the
// one it binds reads one, after every switch.
async function assertProviderSwitchReleases(api) {
  const state = new api.CloudWeatherState();
  try {
    const make = () =>
      new api.WeatherProvider({ fetchField: async () => undefined });
    const first = make(),
      second = make();
    const dialOn = { experimental: { cloudWeatherMaterials: true } };
    state.update({ ...dialOn, weatherProvider: first }, frame());
    assert.equal(first.typedMaterials, true, "the first provider is asked");
    state.update({ ...dialOn, weatherProvider: second }, frame());
    assert.equal(
      first.typedMaterials,
      false,
      "the provider the state left is released at a switch to another provider",
    );
    assert.equal(
      second.typedMaterials,
      true,
      "the provider the state switched to is asked",
    );
    state.update({ ...dialOn, cloudWeatherMap: true }, frame());
    const owned = state.provider;
    assert.notEqual(owned, second, "the state owns a weather map now");
    assert.equal(
      second.typedMaterials,
      false,
      "the provider the state left is released at a switch to its own map",
    );
    assert.equal(
      owned.typedMaterials,
      true,
      "the owned weather map is asked after the switch",
    );
    state.update({ ...dialOn, weatherProvider: first }, frame());
    assert.equal(
      first.typedMaterials,
      true,
      "the first provider is asked again when the state returns to it",
    );
    assert.equal(
      second.typedMaterials,
      false,
      "a provider released earlier stays released",
    );
  } finally {
    state.destroy();
  }
}

test("a state whose dial is on releases the provider it leaves and asks the one it binds", async () => {
  await assertProviderSwitchReleases(await publicationApi());
});

// Each mutant makes one part of the gate unreachable; the named case must
// fail for the reason the gate exists.
const mutants = [
  {
    name: "the pack gate always on",
    mutation: {
      file: "WeatherTexPacker.ts",
      before: "options?.typedMaterials === true &&\n    (field.material",
      after: "(field.material",
    },
    run: (api) => assertUnrequestedPack(api),
    message: /no typed material was requested/,
  },
  {
    name: "the content reuse always on",
    mutation: {
      file: "WeatherProvider.ts",
      before: "const matching = typedMaterials",
      after: "const matching = true",
    },
    run: (api) => assertUnrequestedSlices(api),
    message: /new content version at each slice change/,
  },
  {
    name: "the request never reaching the pack",
    mutation: {
      file: "WeatherProvider.ts",
      before: "...(typedMaterials ? { typedMaterials } : {}),",
      after: "",
    },
    run: (api) => assertRequestedSlices(api),
    message: /the request publishes typed material/,
  },
  {
    name: "a per-element compare over the plane",
    mutation: {
      file: "WeatherPackedContent.ts",
      before: "  let start = 0;\n",
      after:
        "  if (left.every((value, index) => value === right[index])) {\n    return true;\n  }\n  let start = 0;\n",
    },
    run: (api) => assertWordCompare(api),
    message: /never a per-element callback/,
  },
  {
    name: "the worker told to pack typed material always",
    mutation: {
      file: "WeatherTexPacker.ts",
      before: "...(typed ? { typedMaterials: true } : {}),",
      after: "typedMaterials: true,",
    },
    run: (api, t) => assertWorkerRequest(t, api),
    message: /not told to pack typed material/,
  },
  {
    name: "the worker never sent the typed inputs",
    mutation: {
      file: "WeatherTexPacker.ts",
      before: "...(typed ? { typedMaterials: true } : {}),",
      after: "",
    },
    run: (api, t) => assertWorkerRequest(t, api),
    message: /survives an explicit no-data fill/,
  },
  {
    name: "the worker sent the physical arrays always",
    mutation: {
      file: "WeatherTexPacker.ts",
      before:
        "...(typed\n              ? {\n                  material: snapshot.material,",
      after:
        "...(true\n              ? {\n                  material: snapshot.material,",
    },
    run: (api, t) => assertWorkerRequest(t, api),
    message: /not sent the physical arrays/,
  },
  {
    name: "the dial ignored by the state",
    mutation: {
      file: "CloudWeatherState.js",
      before: "const release = retainProviderMaterials(provider);",
      after: "const release = undefined;",
    },
    run: (api) => assertDialReachesProvider(api),
    message: /the dial reaches the owned provider/,
  },
  {
    name: "the dial always requested by the state",
    mutation: {
      file: "CloudWeatherState.js",
      before: "config.cloudWeatherMaterials) === true,",
      after: "config.cloudWeatherMaterials) === true || true,",
    },
    run: (api) => assertDialReachesProvider(api),
    message: /the default requests none/,
  },
  {
    name: "a provider switch with the dial on no longer releases the provider left",
    mutation: {
      file: "CloudWeatherState.js",
      before: "if (held && (held !== provider || !requested)) {",
      after: "if (held && !requested) {",
    },
    run: (api) => assertProviderSwitchReleases(api),
    message: /released at a switch to another provider/,
  },
];

for (const { name, mutation, run, message } of mutants) {
  test(`the gate cases reject the mutant: ${name}`, async (t) => {
    const api = await publicationApi([mutation]);
    await assert.rejects(
      () => run(api, t),
      (error) => {
        assert(error instanceof assert.AssertionError, String(error));
        assert.match(error.message, message);
        return true;
      },
    );
  });
}
