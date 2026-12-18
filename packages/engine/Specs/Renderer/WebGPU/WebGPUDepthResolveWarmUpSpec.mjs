// WebGPUDepthResolveWarmUpSpec.mjs - the MSAA depth-resolve warm-up and pipeline labels: a warm-up that fails before its
// first await or is rejected after it can be retried, concurrent warm-ups share one creation, and each output format's label names the format.
// @purpose Node spec for WebGPUDepthResolveMSAA: a stub device counts createRenderPipeline and createRenderPipelineAsync per output format; a warm-up whose creation throws before its first await is not left registered as in flight, so a later warm-up issues its own creation and fills the cache; a warm-up whose creation is rejected after its await is unregistered and can be retried the same way; two warm-ups in flight for the same device and format share one creation; and the r16float and r32float pipelines carry labels that name their format.
// @status ACTIVE
//
// Run: node --test packages/engine/Specs/Renderer/WebGPU/WebGPUDepthResolveWarmUpSpec.mjs
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { importBundledTs } from "./wave11SpecHarness.mjs";

const { warmDepthResolvePipelineAsync, getDepthResolvePipeline } =
  await importBundledTs("Renderer/WebGPU/WebGPUDepthResolveMSAA.ts");

/**
 * A device whose pipeline factories count their calls per output format (the
 * descriptor's first colour target) and whose async creations settle only when
 * the test says so.
 */
function stubDevice() {
  const sync = new Map();
  const async = new Map();
  const labels = [];
  const pending = [];
  const formatOf = (descriptor) => descriptor.fragment.targets[0].format;
  const bump = (map, key) => map.set(key, (map.get(key) ?? 0) + 1);
  const device = {
    createShaderModule: (descriptor) => ({
      kind: "module",
      label: descriptor.label,
    }),
    createBindGroupLayout: (descriptor) => ({
      kind: "bindGroupLayout",
      label: descriptor.label,
    }),
    createPipelineLayout: (descriptor) => ({
      kind: "pipelineLayout",
      descriptor,
    }),
    createRenderPipeline(descriptor) {
      bump(sync, formatOf(descriptor));
      labels.push(descriptor.label);
      return { kind: "pipeline", how: "sync", format: formatOf(descriptor) };
    },
    createRenderPipelineAsync(descriptor) {
      bump(async, formatOf(descriptor));
      labels.push(descriptor.label);
      return new Promise((resolve, reject) => {
        pending.push({
          fail: () => reject(new Error("stub: creation rejected")),
          settle: () =>
            resolve({
              kind: "pipeline",
              how: "async",
              format: formatOf(descriptor),
            }),
        });
      });
    },
  };
  const creations = (format) =>
    (sync.get(format) ?? 0) + (async.get(format) ?? 0);
  return { device, sync, async, labels, pending, creations };
}

describe("WebGPUDepthResolveMSAA: warm-up and labels", () => {
  it("a warm-up whose creation throws before its first await can be retried", async () => {
    const s = stubDevice();
    const asyncCreate = s.device.createRenderPipelineAsync;
    s.device.createRenderPipelineAsync = () => {
      throw new TypeError("stub: synchronous failure");
    };
    assert.equal(
      await warmDepthResolvePipelineAsync(s.device, "r16float"),
      false,
      "the failed warm-up reports false",
    );

    s.device.createRenderPipelineAsync = asyncCreate;
    const retry = warmDepthResolvePipelineAsync(s.device, "r16float");
    assert.equal(
      s.async.get("r16float") ?? 0,
      1,
      "a warm-up after one that failed before its first await issues its own creation",
    );
    s.pending[0].settle();
    assert.equal(await retry, true, "the retried warm-up fills the cache");
    assert.equal(
      getDepthResolvePipeline(s.device, "r16float")?.pipeline.how,
      "async",
      "the next use takes the warm-up's pipeline",
    );
    assert.equal(s.sync.get("r16float") ?? 0, 0, "no synchronous creation");
  });

  it("a warm-up whose creation is rejected after its await can be retried", async () => {
    const s = stubDevice();
    const first = warmDepthResolvePipelineAsync(s.device, "r16float");
    s.pending[0].fail();
    assert.equal(await first, false, "the rejected warm-up reports false");

    const retry = warmDepthResolvePipelineAsync(s.device, "r16float");
    assert.equal(
      s.async.get("r16float"),
      2,
      "a warm-up after one whose creation was rejected issues its own creation",
    );
    s.pending[1].settle();
    assert.equal(await retry, true, "the retried warm-up fills the cache");
    assert.equal(
      getDepthResolvePipeline(s.device, "r16float")?.pipeline.how,
      "async",
      "the next use takes the retried warm-up's pipeline",
    );
    assert.equal(s.sync.get("r16float") ?? 0, 0, "no synchronous creation");
  });

  it("two warm-ups in flight for the same device and format share one creation", async () => {
    const s = stubDevice();
    const first = warmDepthResolvePipelineAsync(s.device, "r32float");
    const second = warmDepthResolvePipelineAsync(s.device, "r32float");
    assert.equal(
      s.async.get("r32float"),
      1,
      "a second warm-up while the first is in flight issues no creation",
    );
    s.pending[0].settle();
    assert.deepEqual([await first, await second], [true, true]);
    assert.equal(s.creations("r32float"), 1, "one creation for r32float");
  });

  it("each output format's pipeline label names its format", () => {
    const s = stubDevice();
    getDepthResolvePipeline(s.device, "r16float");
    getDepthResolvePipeline(s.device, "r32float");
    assert.equal(s.labels.length, 2);
    assert.notEqual(
      s.labels[0],
      s.labels[1],
      "the pipeline label names its output format",
    );
    assert.match(
      s.labels[0],
      /r16float/,
      "the pipeline label names its output format",
    );
    assert.match(
      s.labels[1],
      /r32float/,
      "the pipeline label names its output format",
    );
  });
});
