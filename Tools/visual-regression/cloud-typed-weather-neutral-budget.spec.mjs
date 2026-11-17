// @purpose The neutral layout buffer behind binding 31 is bound on every cloud frame, so a capped producer budget never leaves it null; typed materials stay refusable.
// @status ACTIVE
// Angren.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const engine = path.join(root, "packages/engine/Source");
const NEUTRAL_BYTES = 160;
let serial = 0;

// One bundle holds the owner, the budget module and the codec, so the owner and
// the test see the same per-device budget. A mutation edits a production file
// as it is loaded and must reach it exactly once.
async function load(mutations = []) {
  const applied = new Set();
  const { outputFiles } = await build({
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    stdin: {
      contents: [
        'export { CloudTypedWeather } from "./Renderer/WebGPU/WebGPUCloudTypedWeather.ts";',
        'export * from "./Renderer/WebGPU/WebGPUCloudWorkBudgets.ts";',
        'export { encodeWeatherCloudMaterial } from "./Scene/Weather/WeatherCloudMaterialCodec.ts";',
      ].join("\n"),
      resolveDir: engine,
      loader: "ts",
    },
    plugins: [
      {
        name: "current-neutral-budget-subjects",
        setup(bundler) {
          bundler.onLoad(
            {
              filter:
                /WebGPUCloud(?:TypedWeather|WeatherMaterial|WorkBudgets)\.ts$/,
            },
            (args) => {
              let contents = fs
                .readFileSync(args.path, "utf8")
                .replace(/\r\n/g, "\n");
              for (const [index, mutation] of mutations.entries()) {
                if (path.basename(args.path) !== mutation.file) continue;
                assert.equal(
                  contents.split(mutation.before).length - 1,
                  1,
                  `${mutation.file}: unique production subject`,
                );
                contents = contents.replace(
                  mutation.before,
                  () => mutation.after,
                );
                applied.add(index);
              }
              return {
                contents,
                loader: "ts",
                resolveDir: path.dirname(args.path),
              };
            },
          );
        },
      },
    ],
  });
  assert.equal(
    applied.size,
    mutations.length,
    "every mutant reaches a real loaded subject",
  );
  return import(
    `data:text/javascript;base64,${Buffer.from(`${outputFiles[0].text}\n// ${serial++}`).toString("base64")}`
  );
}

function fakeDevice() {
  globalThis.GPUBufferUsage = { STORAGE: 128, COPY_DST: 8 };
  const created = [];
  return {
    created,
    lost: new Promise(() => {}),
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
          this.destroyed = true;
        },
      };
      created.push(resource);
      return resource;
    },
  };
}

function retiringContext() {
  const retired = [];
  return {
    retired,
    scheduleCloudResourceDestroy(resource, acknowledge) {
      retired.push({ resource, acknowledge });
    },
  };
}

// A context whose pooled device budget has an owner and sits `headroom` bytes
// below the cap still binds a real buffer at 31 after construction and after a
// prepare that requests no materials.
function assertNeutralBinds(api, headroom) {
  const device = fakeDevice(),
    context = retiringContext(),
    budgetOwner = {};
  api.configureCloudWorkBudgets(device, budgetOwner, true);
  const filler = api.reserveCloudMemory(
    device,
    api.CLOUD_PRODUCER_MEMORY_BYTES - headroom,
  );
  assert.ok(filler, "the sibling reservation fits");
  const owner = new api.CloudTypedWeather(device, context);
  assert.ok(owner.buffer, "binding 31 has a buffer after construction");
  assert.ok(
    owner.buffer.size >= NEUTRAL_BYTES,
    `binding 31 buffer holds at least ${NEUTRAL_BYTES} bytes`,
  );
  const neutral = owner.buffer;
  assert.equal(
    owner.prepare(undefined, undefined, false, 1, false, undefined),
    neutral,
    "a prepare without materials keeps binding the neutral buffer",
  );
  assert.equal(owner.active, false);
  assert.equal(owner.buffer, neutral);
  return { owner, device, context, filler, budgetOwner };
}

test("with no budget owner a nearly full device still binds the neutral buffer (control)", async () => {
  const api = await load(),
    device = fakeDevice();
  const filler = api.reserveCloudMemory(
    device,
    api.CLOUD_PRODUCER_MEMORY_BYTES - 100,
  );
  assert.ok(filler);
  const owner = new api.CloudTypedWeather(device, retiringContext());
  assert.equal(owner.buffer?.size, NEUTRAL_BYTES);
});

test("an owner registered at CLOUD_PRODUCER_MEMORY_BYTES - 100 reserved still binds a neutral buffer of at least 160 bytes", async () => {
  const api = await load();
  assertNeutralBinds(api, 100);
});

test("a budget filled to the cap with an owner registered still binds the neutral buffer", async () => {
  const api = await load();
  assertNeutralBinds(api, 0);
});

test("the neutral buffer is refusal-proof but typed materials stay refusable and fall back to it", async () => {
  const api = await load();
  const { owner, device, filler } = assertNeutralBinds(api, 100);
  const neutral = owner.buffer;
  const bytes = new Uint8Array(4);
  const material = api.encodeWeatherCloudMaterial(
    new Float32Array([1, 0.5, 0.1, 0.05, 0, 0.08, 0, 0, 0]),
    1,
    1,
  );
  const current = Object.freeze({
    bytes,
    width: 1,
    height: 1,
    contentVersion: 1,
    material,
  });
  assert.equal(
    owner.prepare(current, undefined, false, 2, true, bytes),
    neutral,
    "a refused typed material falls back to the bound neutral buffer",
  );
  assert.equal(owner.active, false);
  assert.ok(owner.buffer);
  assert.equal(owner.materials.pending, true, "the refusal is retried");
  filler.release();
  const typed = owner.prepare(current, undefined, false, 3, true, bytes);
  assert.notEqual(typed, neutral, "typed material binds once the budget frees");
  assert.equal(owner.active, true);
  assert.ok(device.created.includes(typed));
});

test("destroy retires the neutral buffer through the owner's acknowledgement and releases the owner", async () => {
  const api = await load();
  const { owner, context } = assertNeutralBinds(api, 100);
  assert.equal(owner.neutral.allocatedBytes, NEUTRAL_BYTES);
  owner.destroy();
  assert.equal(owner.buffer, null);
  assert.ok(
    context.retired.some(({ resource }) => resource.size === NEUTRAL_BYTES),
    "the neutral buffer is scheduled for destruction",
  );
  for (const { resource, acknowledge } of context.retired) {
    resource.destroy();
    acknowledge(true);
  }
  assert.equal(owner.neutral.allocatedBytes, 0);
  assert.equal(owner.materials.allocatedBytes, 0);
});

// With a budget owner and room under the cap, the neutral buffer is tracked by
// its owner (160 bytes, then 0 after the destroy acknowledgement) and never
// charged to the device's reserved bytes, whatever a sibling already holds.
function assertNeutralNeverCharged(api, siblingBytes) {
  const device = fakeDevice(),
    context = retiringContext(),
    budgetOwner = {};
  api.configureCloudWorkBudgets(device, budgetOwner, true);
  const sibling =
    siblingBytes > 0 ? api.reserveCloudMemory(device, siblingBytes) : null;
  const reserved = () => api.cloudWorkBudgetStatistics(device).reservedBytes;
  assert.equal(reserved(), siblingBytes, "only the sibling is charged");
  assert.ok(
    siblingBytes < api.CLOUD_PRODUCER_MEMORY_BYTES - NEUTRAL_BYTES,
    "the cap has room for the neutral buffer",
  );
  const owner = new api.CloudTypedWeather(device, context);
  assert.equal(
    owner.neutral.allocatedBytes,
    NEUTRAL_BYTES,
    "the neutral buffer is tracked by its owner",
  );
  assert.equal(
    reserved(),
    siblingBytes,
    "constructing the typed-weather owner charges the device nothing",
  );
  owner.destroy();
  for (const { resource, acknowledge } of context.retired) {
    resource.destroy();
    acknowledge(true);
  }
  assert.equal(owner.neutral.allocatedBytes, 0, "the acknowledgement frees it");
  assert.equal(
    reserved(),
    siblingBytes,
    "the destroy acknowledgement releases nothing it did not charge",
  );
  sibling?.release();
  assert.equal(reserved(), 0, "the sibling's own release empties the budget");
}

test("the neutral buffer is tracked by its owner and never charged to the device budget", async () => {
  const api = await load();
  assertNeutralNeverCharged(api, 0);
  assertNeutralNeverCharged(api, 4096);
});

// Each mutant makes the repair unreachable; the near-cap case must go red for
// its own reason (no buffer bound at 31), not for a harness failure.
const MUTANTS = [
  {
    name: "the neutral set reserves through the refusable budget again",
    mutations: [
      {
        file: "WebGPUCloudWeatherMaterial.ts",
        before: "const reservation = this.required\n",
        after: "const reservation = (false && this.required)\n",
      },
    ],
  },
  {
    name: "the owner builds its neutral set as an ordinary budgeted set",
    mutations: [
      {
        file: "WebGPUCloudTypedWeather.ts",
        before: "      retire,\n      true,\n    );",
        after: "      retire,\n      false,\n    );",
      },
    ],
  },
  {
    name: "the required reservation is refused like a producer reservation",
    mutations: [
      {
        file: "WebGPUCloudWorkBudgets.ts",
        before: "return { bytes, release: () => {} };",
        after: "return null as unknown as CloudAllocationReservation;",
      },
    ],
  },
];
for (const mutant of MUTANTS) {
  test(`mutant goes red: ${mutant.name}`, async () => {
    const api = await load(mutant.mutations);
    assert.throws(
      () => assertNeutralBinds(api, 100),
      (error) =>
        error instanceof assert.AssertionError &&
        /binding 31 has a buffer after construction/.test(error.message),
    );
  });
}

// The neutral set tries the refusable budget first and keeps the required
// reservation only as the fallback: never refused, but charged while the cap
// has room.
test("mutant goes red: the neutral set is charged to the device while the cap has room", async () => {
  const api = await load([
    {
      file: "WebGPUCloudWeatherMaterial.ts",
      before: "      ? requiredCloudReservation(size)\n",
      after:
        "      ? (reserveCloudMemory(this.device, size) ?? requiredCloudReservation(size))\n",
    },
  ]);
  assert.throws(
    () => assertNeutralNeverCharged(api, 4096),
    (error) =>
      error instanceof assert.AssertionError &&
      /constructing the typed-weather owner charges the device nothing/.test(
        error.message,
      ),
  );
});
