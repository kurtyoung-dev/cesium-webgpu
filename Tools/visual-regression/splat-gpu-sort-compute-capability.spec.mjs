/**
 * @purpose Pins that a Gaussian splat primitive chooses the GPU radix sort from the context's compute capability getter (supportsComputeShaders), never from the shape of a device object, and only when the sort is enabled.
 * @status ACTIVE
 *
 * Scene code stays backend-agnostic: it asks the context what it can do, as
 * `PrimitiveLoadPlan` asks `requiresVertexTypedArrayRetention`. The WebGPU
 * context reports compute support while it holds a device; the WebGL context
 * reports none.
 */
import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { installWebGPUModuleHooks } from "./lib/webgpu-recording-device.mjs";

installWebGPUModuleHooks();

const directory = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(directory, "../..");
const { default: GaussianSplatPrimitive } = await import(
  pathToFileURL(
    resolve(repoRoot, "packages/engine/Source/Scene/GaussianSplatPrimitive.js"),
  ).href
);

const decide = GaussianSplatPrimitive._shouldUseGpuRadixSort;
const enabled = () => ({ _featureRenderer: {}, enableGpuRadixSort: true });
const frame = (context) => ({ context });
const deviceWithCompute = { createComputePipeline() {} };

test("the compute capability getter decides, not the device's shape", () => {
  assert.equal(
    decide(enabled(), frame({ supportsComputeShaders: true }), 4096),
    true,
    "capability reported, no device object",
  );
  assert.equal(
    decide(
      enabled(),
      frame({ supportsComputeShaders: false, device: deviceWithCompute }),
      4096,
    ),
    false,
    "a device that can create compute pipelines, capability not reported",
  );
  assert.equal(
    decide(enabled(), frame({ device: deviceWithCompute }), 4096),
    false,
    "a context without the capability getter",
  );
  assert.equal(decide(enabled(), frame(undefined), 4096), false);
});

test("the GPU sort stays off unless enabled, and below the threshold unless forced", () => {
  const context = { supportsComputeShaders: true };
  assert.equal(
    decide({ _featureRenderer: {} }, frame(context), 4096),
    false,
    "enableGpuRadixSort unset",
  );
  assert.equal(
    decide({ enableGpuRadixSort: true }, frame(context), 4096),
    false,
    "no feature renderer (the WebGL path)",
  );
  assert.equal(decide(enabled(), frame(context), 1023), false);
  assert.equal(decide(enabled(), frame(context), 1024), true);
  assert.equal(
    decide({ ...enabled(), forceGpuRadixSort: true }, frame(context), 8),
    true,
  );
  assert.equal(
    decide({ ...enabled(), gpuSortFailed: true }, frame(context), 4096),
    false,
  );
});
