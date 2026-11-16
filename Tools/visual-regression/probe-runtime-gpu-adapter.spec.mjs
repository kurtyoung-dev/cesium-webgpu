// probe-runtime-gpu-adapter.spec.mjs — the GPU adapter of each run in the runtime receipt (Brownlands, water-kit round 3).
// Pure Node: no browser, no GPU, no build, no network. Every file lands under the lane temp root.
//
// @purpose Pins the runtime receipt's `gpuAdapters`: ONE entry per run, taken from the first cell of that run that carries an adapter record (cell.gpuAdapter, cell.stage.gpuAdapter, cell.stages[i].gpuAdapter); a WebGL-only run says why it has none; a run that never read an adapter says "not read"; nothing is ever invented; the entry's `isFallbackAdapter` is the page's own true or false, null where the page did not say (R-3, with its inertness mutant); and a real runProbe writes the field into both the runtime receipt and an incident record.
// @status ACTIVE
//
// The cases assert what the receipt SAYS for a given set of cells, never how
// the builder is written. The inertness mutant of A1 (the builder returning no
// entries, with this spec run alone) is recorded in the hand-back; the one of
// A2 (the fallback flag read made unreachable) runs inside this spec.
//
// Run: node --test Tools/visual-regression/probe-runtime-gpu-adapter.spec.mjs

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { withLaneTmp } from "../lib/lane-tmp.mjs";
import { importMutated } from "./lib/import-mutated.mjs";
import {
  GPU_ADAPTER_NOT_READ,
  buildGpuAdapters,
  buildRuntimeReceipt,
} from "./lib/probe-runtime-receipts.mjs";
import { PROBE_EXIT_CODES, runProbe } from "./lib/probe-runtime.mjs";

const NVIDIA = Object.freeze({
  available: true,
  vendor: "nvidia",
  architecture: "ada",
  device: "0x2684",
  description: "NVIDIA GeForce RTX 4090",
});
const WEBGL = Object.freeze({ available: false, reason: "webgl" });

/** A landing-shaped page record: the run, the renderer, the stage answer. */
const page = (run, renderer, gpuAdapter, extra = {}) => ({
  run,
  renderer,
  stage: { rendererType: renderer, gpuAdapter },
  ...extra,
});

test("A1 one entry per run, from the first cell of that run that carries an adapter", async (t) => {
  await t.test(
    "two runs, two entries; a second page of the same run adds none and never overrides",
    () => {
      const other = {
        ...NVIDIA,
        device: "0xBEEF",
        description: "another card",
      };
      const entries = buildGpuAdapters([
        page(0, "webgpu", NVIDIA),
        page(0, "webgpu", other),
        page(1, "webgpu", NVIDIA),
        page(1, "webgpu", other),
      ]);
      assert.equal(entries.length, 2);
      assert.deepEqual(
        entries.map((entry) => entry.run),
        [0, 1],
      );
      for (const entry of entries) {
        assert.deepEqual(entry.adapter, {
          vendor: "nvidia",
          architecture: "ada",
          device: "0x2684",
          description: "NVIDIA GeForce RTX 4090",
          isFallbackAdapter: null,
        });
        assert.equal(entry.reason, null);
        assert.equal(entry.source, "cell.stage.gpuAdapter");
        assert.equal(entry.renderer, "webgpu");
      }
    },
  );

  await t.test(
    "the three places a cell can carry one are all read, cell first",
    () => {
      const own = { ...NVIDIA, vendor: "own" };
      const staged = { ...NVIDIA, vendor: "staged" };
      const multi = { ...NVIDIA, vendor: "multi" };
      assert.deepEqual(
        buildGpuAdapters([
          { run: 0, gpuAdapter: own, stage: { gpuAdapter: staged } },
        ]).map((entry) => [entry.adapter.vendor, entry.source]),
        [["own", "cell.gpuAdapter"]],
      );
      assert.deepEqual(
        buildGpuAdapters([{ run: 0, stage: { gpuAdapter: staged } }]).map(
          (entry) => [entry.adapter.vendor, entry.source],
        ),
        [["staged", "cell.stage.gpuAdapter"]],
      );
      assert.deepEqual(
        buildGpuAdapters([
          {
            run: 0,
            stages: [
              { rendererType: "webgl" },
              { rendererType: "webgpu", gpuAdapter: multi },
            ],
          },
        ]).map((entry) => [entry.adapter.vendor, entry.source, entry.renderer]),
        [["multi", "cell.stages[1].gpuAdapter", "webgpu"]],
      );
    },
  );

  await t.test(
    "a WebGL-only run writes the entry with adapter null and the reason the page gave",
    () => {
      const entries = buildGpuAdapters([
        page(0, "webgl", WEBGL),
        page(0, "webgl", WEBGL),
      ]);
      assert.deepEqual(entries, [
        {
          run: 0,
          adapter: null,
          reason: "webgl",
          source: "cell.stage.gpuAdapter",
          renderer: "webgl",
        },
      ]);
    },
  );

  await t.test(
    "a run with no adapter field anywhere says 'not read', never an invented value",
    () => {
      const entries = buildGpuAdapters([
        { run: 0, scenes: { a: 1 } },
        { run: 0, stage: { rendererType: "webgpu" } },
        { run: 1, stage: null, stages: [null, {}] },
      ]);
      assert.deepEqual(entries, [
        {
          run: 0,
          adapter: null,
          reason: GPU_ADAPTER_NOT_READ,
          source: null,
          renderer: null,
        },
        {
          run: 1,
          adapter: null,
          reason: GPU_ADAPTER_NOT_READ,
          source: null,
          renderer: null,
        },
      ]);
      assert.equal(GPU_ADAPTER_NOT_READ, "not read");
    },
  );

  await t.test(
    "in a mixed run the page that named an adapter wins over a WebGL page that came first",
    () => {
      const entries = buildGpuAdapters([
        page(0, "webgl", WEBGL),
        page(0, "webgpu", NVIDIA),
      ]);
      assert.equal(entries.length, 1);
      assert.equal(entries[0].adapter.vendor, "nvidia");
      assert.equal(entries[0].renderer, "webgpu");
    },
  );

  await t.test(
    "the plain {vendor, architecture, device, description} form other probes read counts, and a non-string field is null, not made up",
    () => {
      const entries = buildGpuAdapters([
        {
          run: 0,
          gpuAdapter: {
            vendor: "amd",
            architecture: "rdna",
            device: 7,
            description: "",
          },
        },
      ]);
      assert.deepEqual(entries[0].adapter, {
        vendor: "amd",
        architecture: "rdna",
        device: null,
        description: "",
        isFallbackAdapter: null,
      });
    },
  );

  await t.test(
    "a record that says unavailable with no reason still says so",
    () => {
      const [entry] = buildGpuAdapters([
        page(0, "webgl", { available: false }),
      ]);
      assert.equal(entry.adapter, null);
      assert.equal(entry.reason, "the page reported no adapter");
    },
  );

  await t.test(
    "no cells is no entries; cells without a numeric run are one run",
    () => {
      assert.deepEqual(buildGpuAdapters([]), []);
      assert.deepEqual(buildGpuAdapters(undefined), []);
      assert.deepEqual(buildGpuAdapters([null, "x"]), []);
      const entries = buildGpuAdapters([
        { stage: { gpuAdapter: NVIDIA } },
        { stage: { gpuAdapter: WEBGL } },
      ]);
      assert.equal(entries.length, 1);
      assert.equal(entries[0].run, null);
      assert.equal(entries[0].adapter.vendor, "nvidia");
    },
  );
});

// R-3: the entry carries the adapter's fallback flag.
const FALLBACK = Object.freeze({
  available: true,
  vendor: "google",
  architecture: "swiftshader",
  device: "0xC0DE",
  description: "SwiftShader (software)",
  isFallbackAdapter: true,
});
const HARDWARE = Object.freeze({ ...NVIDIA, isFallbackAdapter: false });

function assertFallbackFlagInEntries(build = buildGpuAdapters) {
  const flags = (cells) =>
    build(cells).map((entry) => entry.adapter?.isFallbackAdapter);
  // A fallback adapter and a hardware one, each in its own run.
  assert.deepEqual(
    flags([page(0, "webgpu", FALLBACK), page(1, "webgpu", HARDWARE)]),
    [true, false],
  );
  // A page that does not say, or says it with a non-boolean: null, and a
  // software-sounding name does not make it true.
  assert.deepEqual(
    flags([
      page(0, "webgpu", NVIDIA),
      page(1, "webgpu", { ...FALLBACK, isFallbackAdapter: "yes" }),
      page(2, "webgpu", { ...NVIDIA, description: "SwiftShader" }),
    ]),
    [null, null, null],
  );
  // The other four fields are as they were.
  assert.deepEqual(build([page(0, "webgpu", FALLBACK)])[0].adapter, {
    vendor: "google",
    architecture: "swiftshader",
    device: "0xC0DE",
    description: "SwiftShader (software)",
    isFallbackAdapter: true,
  });
  // No adapter, no flag.
  assert.equal(build([page(0, "webgl", WEBGL)])[0].adapter, null);
}

test("A2 the receipt's entry carries isFallbackAdapter: true for a fallback adapter, false for hardware, null where the page did not say", () => {
  assertFallbackFlagInEntries();
});

test("A2 the flag reaches the runtime receipt a real run writes", () =>
  withLaneTmp("gpu-adapter-fallback-", async (dir) => {
    const out = path.join(dir, "out");
    const code = await runProbe(
      {
        name: "adapter-probe",
        receiptEnvelope: "probe-owned",
        cells: async ({ run }) => [
          page(run, "webgpu", run === 0 ? FALLBACK : HARDWARE),
        ],
        receipt: (cells) => ({ cells }),
        verdicts: () => [{ id: "v", pass: true }],
      },
      {
        argv: [
          "--repository-root",
          dir,
          "--output",
          out,
          "--no-serve-built",
          "--runs",
          "2",
          "--edge-slot-lock",
          path.join(out, "slot.lock"),
        ],
        env: {},
        launch: async () => ({ close: async () => {} }),
      },
    );
    assert.equal(code, PROBE_EXIT_CODES.OK);
    const receipt = JSON.parse(
      readFileSync(path.join(out, "adapter-probe-runtime.json"), "utf8"),
    );
    assert.deepEqual(
      receipt.gpuAdapters.map((entry) => entry.adapter.isFallbackAdapter),
      [true, false],
    );
  }));

test("inertness mutant A2: the fallback flag read made unreachable reads null for every adapter, so A2 goes red", async () => {
  const anchor = 'typeof named.record.isFallbackAdapter === "boolean"';
  const mutated = await importMutated(
    fileURLToPath(new URL("./lib/probe-runtime-receipts.mjs", import.meta.url)),
    [[anchor, `false && ${anchor}`]],
  );
  assertFallbackFlagInEntries();
  assert.throws(
    () => assertFallbackFlagInEntries(mutated.buildGpuAdapters),
    (error) => error instanceof assert.AssertionError,
  );
});

test("A1 the runtime receipt carries the field only when the runtime built it", () => {
  const base = {
    probe: "p",
    generatedAt: "2026-11-14T00:00:00.000Z",
    origin: "http://localhost:8094",
    options: {},
    preflight: null,
    edgeSlot: null,
    captures: [],
    verdicts: [],
    exitCode: 0,
  };
  assert.equal(Object.hasOwn(buildRuntimeReceipt(base), "gpuAdapters"), false);
  const entries = buildGpuAdapters([page(0, "webgpu", NVIDIA)]);
  assert.deepEqual(
    buildRuntimeReceipt({ ...base, gpuAdapters: entries }).gpuAdapters,
    entries,
  );
});

test("A1 a real run writes gpuAdapters into its runtime receipt, one entry per run", async (t) => {
  /**
   * @param {object} extra Descriptor overrides.
   * @returns {object} A descriptor whose cells carry the pages given.
   */
  const descriptorWith = (extra = {}) => ({
    name: "adapter-probe",
    receiptEnvelope: "probe-owned",
    cells: async ({ run }) => [
      page(run, "webgpu", NVIDIA),
      page(run, "webgpu", { ...NVIDIA, device: "0xBEEF" }),
    ],
    receipt: (cells) => ({ cells }),
    verdicts: () => [{ id: "v", pass: true }],
    ...extra,
  });
  const argvFor = (repo, out) => [
    "--repository-root",
    repo,
    "--output",
    out,
    "--no-serve-built",
    "--runs",
    "2",
    "--edge-slot-lock",
    path.join(out, "slot.lock"),
  ];
  const connected = () => {
    let up = true;
    return { isConnected: () => up, close: async () => (up = false) };
  };

  await t.test("two runs of two pages write two entries", () =>
    withLaneTmp("gpu-adapter-run-", async (dir) => {
      const out = path.join(dir, "out");
      const code = await runProbe(descriptorWith(), {
        argv: argvFor(dir, out),
        env: {},
        launch: async () => ({ close: async () => {} }),
      });
      assert.equal(code, PROBE_EXIT_CODES.OK);
      const receipt = JSON.parse(
        readFileSync(path.join(out, "adapter-probe-runtime.json"), "utf8"),
      );
      assert.equal(receipt.gpuAdapters.length, 2);
      assert.deepEqual(
        receipt.gpuAdapters.map((entry) => [entry.run, entry.adapter.device]),
        [
          [0, "0x2684"],
          [1, "0x2684"],
        ],
      );
    }),
  );

  await t.test(
    "the same on the lifecycle path (a probe that declares workBudgetMs)",
    () =>
      withLaneTmp("gpu-adapter-lifecycle-", async (dir) => {
        const out = path.join(dir, "out");
        const code = await runProbe(
          descriptorWith({ workBudgetMs: () => 5000 }),
          {
            argv: argvFor(dir, out),
            env: {},
            launch: async () => connected(),
          },
        );
        assert.equal(code, PROBE_EXIT_CODES.OK);
        const receipt = JSON.parse(
          readFileSync(path.join(out, "adapter-probe-runtime.json"), "utf8"),
        );
        assert.equal(receipt.gpuAdapters.length, 2);
      }),
  );

  await t.test(
    "a probe whose cells read no adapter writes 'not read' for each run",
    () =>
      withLaneTmp("gpu-adapter-unread-", async (dir) => {
        const out = path.join(dir, "out");
        const code = await runProbe(
          descriptorWith({ cells: async ({ run }) => [{ run, scenes: {} }] }),
          {
            argv: argvFor(dir, out),
            env: {},
            launch: async () => ({ close: async () => {} }),
          },
        );
        assert.equal(code, PROBE_EXIT_CODES.OK);
        const receipt = JSON.parse(
          readFileSync(path.join(out, "adapter-probe-runtime.json"), "utf8"),
        );
        assert.deepEqual(
          receipt.gpuAdapters.map((entry) => [
            entry.run,
            entry.adapter,
            entry.reason,
          ]),
          [
            [0, null, "not read"],
            [1, null, "not read"],
          ],
        );
      }),
  );

  await t.test(
    "a run that did not measure still records what it read, in its incident record",
    () =>
      withLaneTmp("gpu-adapter-incident-", async (dir) => {
        const out = path.join(dir, "out");
        const code = await runProbe(
          descriptorWith({
            cells: async ({ run }) => {
              if (run === 1) {
                throw new Error("the harness wedged");
              }
              return [page(run, "webgpu", NVIDIA)];
            },
          }),
          {
            argv: argvFor(dir, out),
            env: {},
            launch: async () => ({ close: async () => {} }),
          },
        );
        assert.equal(code, PROBE_EXIT_CODES.ERROR);
        const record = JSON.parse(
          readFileSync(path.join(out, "adapter-probe-error.json"), "utf8"),
        );
        assert.deepEqual(
          record.gpuAdapters.map((entry) => entry.run),
          [0],
        );
      }),
  );
});
