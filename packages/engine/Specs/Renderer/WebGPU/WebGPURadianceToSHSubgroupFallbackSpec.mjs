/**
 * Pure-Node behaviour spec: the radiance-to-SH dispatcher falls back to the
 * shared-memory reduction when a device that advertises "subgroups" rejects
 * the subgroup variant, and changes nothing on a device whose subgroup
 * pipeline is valid or that lacks the feature.
 *
 * A real device does not throw for a rejected shader module or pipeline: it
 * returns an invalid object and reports the error through the innermost error
 * scope with a matching filter, after the call returns. The fake device below
 * models exactly that (a scope stack, asynchronous pops, invalid objects, and
 * a submit that drops a pass whose pipeline is invalid), so the spec observes
 * what the device would run, not how the dispatcher is written.
 *
 * Run:
 * npm run test-model-webgpu
 * node --test packages/engine/Specs/Renderer/WebGPU/WebGPURadianceToSHSubgroupFallbackSpec.mjs
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { transformSync } from "esbuild";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENGINE_PACKAGE = path.resolve(HERE, "../../..");
const ENGINE_PACKAGE_PREFIX = pathToFileURL(ENGINE_PACKAGE + path.sep).href;
const ENGINE_PREFIX = pathToFileURL(
  path.join(ENGINE_PACKAGE, "Source") + path.sep,
).href;

globalThis.GPUShaderStage ??= { VERTEX: 0x1, FRAGMENT: 0x2, COMPUTE: 0x4 };

// Engine sources import ".js" specifiers for ".ts" files, and shader modules
// that the build generates from ".wgsl" originals. Both are served from the
// source tree, so the spec reads the shader text the source holds whether the
// clone was never built or built from older sources.
function sourceSibling(specifier, parent, ext) {
  if (
    !specifier.startsWith(".") ||
    !specifier.endsWith(".js") ||
    !parent.startsWith(ENGINE_PACKAGE_PREFIX)
  ) {
    return undefined;
  }
  const candidate = new URL(`${specifier.slice(0, -3)}${ext}`, parent);
  return existsSync(fileURLToPath(candidate)) ? candidate.href : undefined;
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    const parent = context.parentURL ?? "";
    const wgsl = sourceSibling(specifier, parent, ".wgsl");
    if (wgsl) {
      return { url: wgsl, shortCircuit: true };
    }
    try {
      return nextResolve(specifier, context);
    } catch (err) {
      const ts = sourceSibling(specifier, parent, ".ts");
      if (err?.code === "ERR_MODULE_NOT_FOUND" && ts) {
        return { url: ts, shortCircuit: true };
      }
      throw err;
    }
  },
  load(url, context, nextLoad) {
    if (url.startsWith(ENGINE_PREFIX) && url.endsWith(".ts")) {
      const { code } = transformSync(readFileSync(fileURLToPath(url), "utf8"), {
        loader: "ts",
        format: "esm",
        target: "es2022",
      });
      return { format: "module", source: code, shortCircuit: true };
    }
    if (url.startsWith(ENGINE_PREFIX) && url.endsWith(".wgsl")) {
      const text = readFileSync(fileURLToPath(url), "utf8");
      return {
        format: "module",
        source: `export default ${JSON.stringify(text)};`,
        shortCircuit: true,
      };
    }
    if (url.startsWith(ENGINE_PREFIX) && url.endsWith(".js")) {
      return nextLoad(url, { ...context, format: "module" });
    }
    return nextLoad(url, context);
  },
});

const { createRadianceToSHKernel, buildRadianceToSHSource } =
  await import("../../../Source/Renderer/WebGPU/WebGPURadianceToSHDispatcher.js");

const SUBGROUP_DIRECTIVE = "enable subgroups;";

/**
 * A fake GPUDevice. "reject" makes the device refuse any WGSL that enables
 * subgroups: "validation" rejects the shader module (and so every pipeline
 * built from it), "internal" fails the pipeline build, and null accepts it.
 */
function makeDevice({ features = [], reject = null } = {}) {
  const featureSet = new Set(features);
  const scopes = [];
  const pendingPops = [];
  const uncaptured = [];
  const pipelines = [];
  const executed = [];
  const dropped = [];
  let scopePushes = 0;

  function report(type, message) {
    for (let i = scopes.length - 1; i >= 0; i--) {
      if (scopes[i].filter === type) {
        scopes[i].error ??= { type, message };
        return;
      }
    }
    uncaptured.push({ type, message });
  }

  const device = {
    features: { has: (name) => featureSet.has(name) },
    queue: {
      submit(commandBuffers) {
        for (const commandBuffer of commandBuffers) {
          for (const pass of commandBuffer.passes) {
            if (pass.pipeline?.valid === true) {
              executed.push(pass);
            } else {
              dropped.push(pass);
              report("validation", "invalid pipeline in a submitted pass");
            }
          }
        }
      },
    },
    pushErrorScope(filter) {
      scopePushes++;
      scopes.push({ filter, error: null });
    },
    popErrorScope() {
      const scope = scopes.pop();
      const popped = new Promise((resolve, reject) => {
        setTimeout(() => {
          if (scope) {
            resolve(scope.error);
          } else {
            reject(new Error("OperationError: error scope stack is empty"));
          }
        }, 0);
      });
      pendingPops.push(popped.catch(() => null));
      return popped;
    },
    createBindGroupLayout(desc) {
      return { label: desc.label, entries: desc.entries };
    },
    createPipelineLayout(desc) {
      return { label: desc.label, bindGroupLayouts: desc.bindGroupLayouts };
    },
    createShaderModule(desc) {
      const valid = !(
        reject === "validation" && desc.code.includes(SUBGROUP_DIRECTIVE)
      );
      if (!valid) {
        report("validation", "subgroups is not supported by this adapter");
      }
      return { label: desc.label, code: desc.code, valid };
    },
    createComputePipeline(desc) {
      const module = desc.compute.module;
      let valid = module.valid;
      if (!valid) {
        report("validation", `invalid shader module ${module.label}`);
      } else if (
        reject === "internal" &&
        module.code.includes(SUBGROUP_DIRECTIVE)
      ) {
        valid = false;
        report("internal", `backend compile of ${desc.label} failed`);
      }
      const pipeline = { label: desc.label, module, valid };
      pipelines.push(pipeline);
      return pipeline;
    },
    createCommandEncoder() {
      const passes = [];
      return {
        beginComputePass(desc) {
          const pass = { label: desc?.label, pipeline: null, dispatches: [] };
          return {
            setPipeline(pipeline) {
              pass.pipeline = pipeline;
            },
            setBindGroup() {},
            dispatchWorkgroups(x, y = 1, z = 1) {
              pass.dispatches.push([x, y, z]);
            },
            end() {
              passes.push(pass);
            },
          };
        },
        finish() {
          return { passes };
        },
      };
    },
  };

  return {
    device,
    uncaptured,
    pipelines,
    executed,
    dropped,
    scopeDepth: () => scopes.length,
    scopePushes: () => scopePushes,
    /** Resolves once every popped scope has been delivered and handled. */
    async settled() {
      await Promise.all(pendingPops);
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
  };
}

/** A context that records what reaches its log. */
function makeContext(id) {
  const logs = [];
  return {
    id,
    logs,
    log(level, message) {
      logs.push({ level, message });
    },
  };
}

function assertSharedMemoryKernel(kernel) {
  assert.equal(kernel.usesSubgroups, false);
  assert.equal(kernel.pipeline.valid, true, "the kernel's pipeline is valid");
  assert.equal(kernel.wgslCode, buildRadianceToSHSource(false));
  assert.equal(kernel.pipeline.module.code, kernel.wgslCode);
  assert.ok(!kernel.wgslCode.includes(SUBGROUP_DIRECTIVE));
}

describe("radiance-to-SH subgroup fallback", () => {
  for (const reject of ["validation", "internal"]) {
    it(`a device that advertises subgroups but rejects the subgroup pipeline (${reject} error) ends on the shared-memory pipeline`, async () => {
      const fake = makeDevice({ features: ["subgroups"], reject });
      const context = makeContext(`ctx-${reject}`);
      const kernel = createRadianceToSHKernel(fake.device, false, context);
      await fake.settled();

      assertSharedMemoryKernel(kernel);
      assert.equal(fake.scopeDepth(), 0, "every pushed scope was popped");
      assert.deepEqual(
        fake.uncaptured,
        [],
        "the rejection was captured, not left to uncapturederror",
      );
      const warnings = context.logs.filter((entry) => entry.level === "warn");
      assert.equal(warnings.length, 1, "one warning on the context's log");
      assert.match(warnings[0].message, /subgroup/);
      assert.match(warnings[0].message, /shared-memory/);

      // A second kernel on another device of the same context warns no more.
      const again = makeDevice({ features: ["subgroups"], reject });
      createRadianceToSHKernel(again.device, false, context);
      await again.settled();
      assert.equal(context.logs.length, 1);
    });
  }

  it("a device whose subgroup pipeline is valid keeps the subgroup kernel", async () => {
    const fake = makeDevice({ features: ["subgroups"] });
    const context = makeContext("ctx-valid");
    const kernel = createRadianceToSHKernel(fake.device, false, context);
    assert.equal(kernel.usesSubgroups, true);
    const pipeline = kernel.pipeline;
    await fake.settled();

    assert.equal(kernel.usesSubgroups, true);
    assert.equal(kernel.pipeline, pipeline, "the pipeline is not replaced");
    assert.equal(kernel.pipeline.valid, true);
    assert.equal(kernel.wgslCode, buildRadianceToSHSource(true));
    assert.equal(kernel.pipeline.module.code, kernel.wgslCode);
    assert.ok(kernel.wgslCode.includes(SUBGROUP_DIRECTIVE));
    assert.equal(fake.pipelines.length, 1, "no second pipeline is built");
    assert.equal(fake.scopeDepth(), 0);
    assert.deepEqual(context.logs, []);
  });

  it("a device without subgroups, or with them disabled, builds the shared-memory kernel and opens no error scope", async () => {
    for (const [features, force] of [
      [[], false],
      [["subgroups"], true],
    ]) {
      const fake = makeDevice({ features, reject: "validation" });
      const context = makeContext("ctx-none");
      const kernel = createRadianceToSHKernel(fake.device, force, context);
      assertSharedMemoryKernel(kernel);
      await fake.settled();
      assertSharedMemoryKernel(kernel);
      assert.equal(fake.pipelines.length, 1);
      assert.equal(fake.scopePushes(), 0);
      assert.deepEqual(context.logs, []);
    }
  });

  // projectEnvironmentCubemapToSH (WebGPUImageBasedLighting.ts) caches one
  // kernel object per device and dispatches it once per projection. Importing
  // it here would need the built @cesium/core entry, so its dispatch is
  // replayed on the fake device instead.
  it("a caller that cached the kernel runs the shared-memory pipeline once the device has rejected the subgroup variant", async () => {
    const fake = makeDevice({ features: ["subgroups"], reject: "validation" });
    const cached = createRadianceToSHKernel(
      fake.device,
      false,
      makeContext("ctx-cached"),
    );
    const project = () => {
      const encoder = fake.device.createCommandEncoder();
      const pass = encoder.beginComputePass({ label: "SH projection" });
      pass.setPipeline(cached.pipeline);
      pass.setBindGroup(0, {});
      pass.dispatchWorkgroups(1, 1, 1);
      pass.end();
      fake.device.queue.submit([encoder.finish()]);
    };
    project();
    await fake.settled();
    const executedBefore = fake.executed.length;

    project();
    assert.equal(
      fake.executed.length,
      executedBefore + 1,
      "the projection ran",
    );
    const pass = fake.executed.at(-1);
    assert.deepEqual(pass.dispatches, [[1, 1, 1]]);
    assert.ok(!pass.pipeline.module.code.includes(SUBGROUP_DIRECTIVE));
  });
});
