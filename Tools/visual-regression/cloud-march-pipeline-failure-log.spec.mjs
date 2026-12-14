// @purpose Pins that a rejected cloud march pipeline request is logged through the owning context (the line carries the context id) with the rejection's reason and message.
// @status ACTIVE
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { bundle } from "./lib/engine-stub-bundler.mjs";

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const entry = path.join(
  root,
  "packages/engine/Source/Renderer/WebGPU/__cloudMarchFailureLogEntry.ts",
);
const FAILED = "Cloud march pipeline creation failed";

async function load(overrides = []) {
  return bundle({
    path: entry,
    source:
      'export { prepareCloudMarchVariant } from "./WebGPUCloudMarchPipelines.js";\n',
    real: ["WebGPUCloudMarchPipelines.ts"],
    overrides,
    stubSources: {
      "./WebGPUShaderModuleCache.js":
        "export class WebGPUShaderModuleCache { getOrCreate() { return { module: true }; } }",
      // ShaderDefineExt2 is read for the clipmap group-1 test; no bit is set here.
      "./WebGPUShaderDefines.js":
        "export const ShaderSourceId = { PROCEDURAL_CLOUDS: 1 }; export const ShaderDefineHi = {}; export const ShaderDefineExt2 = {};",
    },
  });
}

// A GPUPipelineError is an Error with a reason ("validation" or "internal").
function pipelineError(reason, message) {
  return Object.assign(new Error(message), { reason });
}

const WITH_REASON = pipelineError("validation", "invalid WGSL at line 12");
const WITHOUT_REASON = new Error("device lost during compile");

// Drives one march variant request whose pipeline promise rejects with `rejection`,
// and returns what reached the context's log and the bare console.
async function rejectedRequest(api, rejection = WITHOUT_REASON) {
  const logs = [];
  const errors = [];
  const original = console.error;
  console.error = (...parameters) => errors.push(parameters);
  try {
    const context = {
      id: "ctx-a3f7",
      _device: { createPipelineLayout: () => ({}) },
      _cloudCache: null,
      webgpuPipelineCache: {
        getPipelineSync: () => null,
        getPipeline: () => Promise.reject(rejection),
      },
      log: (level, message) => logs.push({ level, message }),
    };
    const cache = {
      bindGroupLayout: {},
      marchModules: null,
      marchPipelines: new Map(),
      marchPipelineLayout: null,
      marchRequestGuard: { beginRequest: () => 1, publishIfCurrent() {} },
    };
    api.prepareCloudMarchVariant(
      context,
      cache,
      "src",
      { format: "rgba16float", definesHi: 16, definesExt: 0 },
      "rgba16float",
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
  } finally {
    console.error = original;
  }
  return { logs, errors };
}

function assertContextLog({ logs, errors }, rejection = WITHOUT_REASON) {
  assert.equal(
    logs.length,
    1,
    "the failure is logged once through the owning context",
  );
  assert.equal(logs[0].level, "error");
  assert.ok(
    logs[0].message.startsWith(`${FAILED} (rgba16float:16).`),
    "the line keeps its text and the variant key",
  );
  assert.ok(
    logs[0].message.includes(rejection.message),
    "the line names the rejection",
  );
  assert.equal(errors.length, 0, "no untagged console line is written");
}

function assertReason({ logs }) {
  assert.ok(
    logs[0].message.includes(`Reason: ${WITH_REASON.reason}.`),
    "the line carries the rejection's reason",
  );
}

function assertNoReason({ logs }) {
  assert.ok(
    !/reason|undefined/i.test(logs[0].message),
    "a rejection without a reason adds none to the line",
  );
}

test("a rejected march pipeline request is logged through the context with its key and reason", async () => {
  assertContextLog(await rejectedRequest(await load()));
});

test("a rejection that carries a reason puts the reason and the message into the line", async () => {
  const result = await rejectedRequest(await load(), WITH_REASON);
  assertContextLog(result, WITH_REASON);
  assertReason(result);
});

test("a rejection with no reason, or that is not an Error, adds no reason to the line", async () => {
  const api = await load();
  assertNoReason(await rejectedRequest(api));
  const plain = await rejectedRequest(api, "compile timed out");
  assertContextLog(plain, { message: "compile timed out" });
  assertNoReason(plain);
  const empty = await rejectedRequest(api, null);
  assert.equal(empty.logs.length, 1, "a null rejection is still logged once");
  assertNoReason(empty);
});

test("routing the failure past the context (an untagged console line) is rejected", async () => {
  const api = await load([
    {
      basename: "WebGPUCloudMarchPipelines.ts",
      label: "the context log made unreachable",
      mutate: (source) =>
        source.replace(
          /context\.log\((\r?\n\s*)"error",/,
          '(false ? context.log : (_level: string, message: string) => console.error(message))($1"error",',
        ),
    },
  ]);
  await assert.rejects(
    async () => assertContextLog(await rejectedRequest(api)),
    {
      name: "AssertionError",
      message: /logged once through the owning context/,
    },
  );
});

// The reason segment as the shipped module writes it; a mutation that cannot find it
// fails the build (the kit refuses a rewrite that changed nothing).
const REASON_SEGMENT = 'reason === undefined ? "" : `Reason: ${reason}. `';

function reasonMutant(label, from, to) {
  return load([
    {
      basename: "WebGPUCloudMarchPipelines.ts",
      label,
      mutate: (source) => source.replace(from, () => to),
    },
  ]);
}

test("a line that drops the rejection's reason is rejected", async () => {
  const api = await reasonMutant(
    "the reason dropped from the line",
    REASON_SEGMENT,
    '""',
  );
  assertContextLog(await rejectedRequest(api, WITH_REASON), WITH_REASON);
  await assert.rejects(
    async () => assertReason(await rejectedRequest(api, WITH_REASON)),
    { name: "AssertionError", message: /carries the rejection's reason/ },
  );
});

test("a reason read that can never succeed is rejected", async () => {
  const api = await reasonMutant(
    "the reason read made unreachable",
    'typeof error.reason === "string"',
    'false && typeof error.reason === "string"',
  );
  await assert.rejects(
    async () => assertReason(await rejectedRequest(api, WITH_REASON)),
    { name: "AssertionError", message: /carries the rejection's reason/ },
  );
});

test("a line that prints a reason for a rejection with none is rejected", async () => {
  const api = await reasonMutant(
    "the reason always printed",
    REASON_SEGMENT,
    "`Reason: ${reason}. `",
  );
  await assert.rejects(async () => assertNoReason(await rejectedRequest(api)), {
    name: "AssertionError",
    message: /adds none to the line/,
  });
});
