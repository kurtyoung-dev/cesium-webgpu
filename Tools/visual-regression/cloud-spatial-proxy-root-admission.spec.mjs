import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import {
  root,
  engine,
  loadInputs,
  gpuFixture,
  bakedNoise,
  requestFixture,
  settle,
} from "./cloud-spatial-proxy-root-support.mjs";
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
async function fixture(pending = false, mutations = []) {
  const { api } = await loadInputs(mutations, true),
    gpu = gpuFixture(),
    baked = await bakedNoise(api, gpu);
  const input = requestFixture(api, gpu, baked);
  const { composeRendererTemplate } = await import(
    pathToFileURL(
      path.join(root, "Tools/visual-regression/lib/engine-shader-source.mjs"),
    )
  );
  input.request.inputs.source = composeRendererTemplate(
    "Renderer/WebGPU/WebGPUProceduralCloudRenderer.ts",
    "PROCEDURAL_CLOUDS_SOURCE",
    (relative) => fs.readFileSync(path.join(engine, relative), "utf8"),
  );
  const epoch = new api.CloudSpatialProxyRootEpoch();
  const adapter = new api.CloudSpatialProxyRootAdapter(
    gpu.device,
    (resource, done) => {
      resource.destroy();
      done();
    },
  );
  const scope = {},
    viewKey = {},
    context = {
      resourceGeneration: 1,
      enqueueAfterCommandEncoderSubmit() {
        return false;
      },
    };
  let number = 0;
  const capture = (request) => ({
    request: epoch.capture(request ?? input.request),
    noise: input.source,
    context,
    frame: { scope, number: number++ },
    viewKey,
    encoderCurrent() {
      return false;
    },
  });
  gpu.device.deferPipelines = pending;
  let selected;
  for (let turn = 0; turn < (pending ? 1 : 100) && !selected; turn++) {
    selected = adapter.prepare(capture());
    await settle();
  }
  if (pending) assert(adapter.producer.pending);
  else assert(selected);
  let off = 0,
    retries = 0;
  const prepare = adapter.producer.prepare.bind(adapter.producer),
    retry = adapter.producer.retry.bind(adapter.producer);
  adapter.producer.prepare = (request, ...rest) => {
    if (
      request.options.cloudSpatialHlod === false &&
      request.options.cloudSpatialImpostor === false
    )
      off++;
    return prepare(request, ...rest);
  };
  adapter.producer.retry = () => {
    retries++;
    return retry();
  };
  return {
    adapter,
    gpu,
    baked,
    input,
    capture,
    get off() {
      return off;
    },
    get retries() {
      return retries;
    },
  };
}
async function assertAdmissionThrow(
  pending = false,
  cleanupThrows = false,
  mutations = [],
) {
  const f = await fixture(pending, mutations),
    cleanupError = Error("injected child cancellation failure");
  let inputDeactivations = 0;
  const deactivate = f.adapter.inputs.deactivate.bind(f.adapter.inputs);
  f.adapter.inputs.deactivate = () => {
    inputDeactivations++;
    deactivate();
    if (cleanupThrows) throw cleanupError;
  };
  const invalid = {
    ...f.input.request,
    inputs: {
      ...f.input.request.inputs,
      source:
        f.input.request.inputs.source +
        "\n//>>ifdef R1_UNKNOWN_DEFINE\n//>>endif\n",
    },
  };
  let admissionError, originalError;
  const NativeError = globalThis.Error;
  // Observe the first real strict-preprocessor error object without replacing admission.
  globalThis.Error = class extends NativeError {
    constructor(...args) {
      super(...args);
      if (
        originalError === undefined &&
        String(args[0]).includes('unknown define "R1_UNKNOWN_DEFINE"')
      )
        originalError = this;
    }
  };
  try {
    f.adapter.prepare(f.capture(invalid));
  } catch (error) {
    admissionError = error;
  } finally {
    globalThis.Error = NativeError;
  }
  try {
    assert.match(
      admissionError?.message ?? "",
      /unknown define "R1_UNKNOWN_DEFINE"/,
    );
    assert.equal(
      admissionError,
      originalError,
      "the exact original admission error object propagates",
    );
    assert.notEqual(admissionError, cleanupError);
    assert.equal(f.off, 1, "old producer receives explicit OFF cancellation");
    assert.equal(inputDeactivations, 1, "real input owner deactivates");
    assert.equal(f.adapter.last, null, "prior capture references are cleared");
    assert.equal(f.adapter.inputs.bytes, 0, "no input epoch remains live");
    assert.equal(
      f.adapter.needsFrame,
      false,
      "old optional work no longer requests frames",
    );
    assert.equal(
      f.retries,
      0,
      "exception cancellation does not retry producer",
    );
    if (cleanupThrows) assert.equal(f.adapter.cancellationError, cleanupError);
  } finally {
    f.adapter.inputs.deactivate = deactivate;
    f.adapter.destroy();
    for (const gate of f.gpu.pipelines) gate.resolve();
    await settle();
    f.baked.owner.destroy();
  }
}
test("actual strict program admission throw cancels selected and pending prior optional work", async () => {
  await assertAdmissionThrow(false);
  await assertAdmissionThrow(true);
});
test("original actual admission error survives a real child cancellation failure", async () => {
  await assertAdmissionThrow(false, true);
  await assertAdmissionThrow(true, true);
});
export { assertAdmissionThrow };

test("admission cancellation predicate rejects an unreachable actual cleanup call", async () => {
  await assert.rejects(
    () =>
      assertAdmissionThrow(false, false, [
        {
          file: "WebGPUCloudSpatialProxyRootAdapter.ts",
          before:
            "this.cancellationFailure = undefined;\n    try {\n      this.deactivate();",
          after:
            "this.cancellationFailure = undefined;\n    try {\n      if (false) this.deactivate();",
        },
      ]),
    { code: "ERR_ASSERTION" },
  );
});
test("original-error predicate rejects replacing admission error with child cleanup error", async () => {
  await assert.rejects(
    () =>
      assertAdmissionThrow(false, true, [
        {
          file: "WebGPUCloudSpatialProxyRootAdapter.ts",
          before: "throw error;\n  }\n  private readonly retire:",
          after:
            "throw this.cancellationFailure ?? error;\n  }\n  private readonly retire:",
        },
      ]),
    { code: "ERR_ASSERTION" },
  );
});

test("identity predicate rejects cloning the original admission error with the same message", async () => {
  await assert.rejects(
    () =>
      assertAdmissionThrow(false, false, [
        {
          file: "WebGPUCloudSpatialProxyRootAdapter.ts",
          before: "throw error;\n  }\n  private readonly retire:",
          after:
            "throw new Error(error instanceof Error ? error.message : String(error));\n  }\n  private readonly retire:",
        },
      ]),
    { code: "ERR_ASSERTION" },
  );
});
