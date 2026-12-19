// @purpose Runs cloud-noise production modules over a deferred fake GPU and derives a bake trace from the unchanged dispatch base.
// @status ACTIVE

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { transformSync } from "esbuild";

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const rendererRoot = path.join(root, "packages/engine/Source/Renderer/WebGPU");
const base = "d255a80d098b34f307b0c08c5f165dec62f7d4d2";

export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

export async function flushPromises() {
  for (let turn = 0; turn < 12; turn++) await Promise.resolve();
}

function serializable(value) {
  if (value && typeof value === "object") {
    if (value.gpuKey) return value.gpuKey;
    if (Array.isArray(value)) return value.map(serializable);
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, serializable(entry)]),
    );
  }
  return value;
}

export function fakeDevice({ forbidSync = true } = {}) {
  const trace = {
    shaders: [],
    layouts: [],
    pipelines: [],
    textures: [],
    views: [],
    bindings: [],
    samplers: [],
    commands: [],
  };
  const requests = [];
  const loss = deferred();
  const handle = (kind, descriptor) => ({
    gpuKey: `${kind}:${descriptor.label}`,
  });
  const pipeline = (descriptor) => handle("pipeline", descriptor);
  const recordPipeline = (descriptor) => {
    trace.pipelines.push(serializable(descriptor));
    return pipeline(descriptor);
  };
  const device = {
    lost: loss.promise,
    createShaderModule(descriptor) {
      trace.shaders.push(serializable(descriptor));
      return handle("shader", descriptor);
    },
    createBindGroupLayout(descriptor) {
      trace.layouts.push(["bind", serializable(descriptor)]);
      return handle("bind-layout", descriptor);
    },
    createPipelineLayout(descriptor) {
      trace.layouts.push(["pipeline", serializable(descriptor)]);
      return handle("pipeline-layout", descriptor);
    },
    createComputePipeline(descriptor) {
      assert.equal(
        forbidSync,
        false,
        "cloud preparation must not synchronously compile",
      );
      return recordPipeline(descriptor);
    },
    createComputePipelineAsync(descriptor) {
      const completion = deferred();
      const request = { descriptor, completion, settled: false };
      requests.push(request);
      trace.pipelines.push(serializable(descriptor));
      return completion.promise;
    },
    createTexture(descriptor) {
      trace.textures.push(serializable(descriptor));
      const texture = handle("texture", descriptor);
      texture.destroyCount = 0;
      texture.destroy = () => {
        texture.destroyCount++;
      };
      texture.createView = (viewDescriptor) => {
        trace.views.push([texture.gpuKey, serializable(viewDescriptor)]);
        return {
          gpuKey: `view:${texture.gpuKey}:${viewDescriptor.label ?? JSON.stringify(viewDescriptor)}`,
        };
      };
      return texture;
    },
    createBindGroup(descriptor) {
      trace.bindings.push(serializable(descriptor));
      return handle("binding", descriptor);
    },
    createSampler(descriptor) {
      trace.samplers.push(serializable(descriptor));
      return handle("sampler", descriptor);
    },
    createCommandEncoder(descriptor) {
      trace.commands.push(["encoder", serializable(descriptor)]);
      return {
        beginComputePass(passDescriptor) {
          trace.commands.push(["pass", serializable(passDescriptor)]);
          return {
            setPipeline(value) {
              trace.commands.push(["pipeline", value.gpuKey]);
            },
            setBindGroup(index, value) {
              trace.commands.push(["binding", index, value.gpuKey]);
            },
            dispatchWorkgroups(...dimensions) {
              trace.commands.push(["dispatch", ...dimensions]);
            },
            end() {
              trace.commands.push(["end"]);
            },
          };
        },
        finish() {
          trace.commands.push(["finish"]);
          return { gpuKey: "command-buffer" };
        },
      };
    },
    queue: {
      submit(commands) {
        trace.commands.push(["submit", serializable(commands)]);
      },
    },
  };
  const pending = () => requests.filter((request) => !request.settled);
  function settle(request, error) {
    assert.ok(request, "a pending pipeline request must exist");
    assert.equal(request.settled, false);
    request.settled = true;
    if (error) request.completion.reject(error);
    else request.completion.resolve(pipeline(request.descriptor));
  }
  async function resolveAll() {
    for (let turn = 0; turn < 12; turn++) {
      for (const request of pending()) settle(request);
      await flushPromises();
      if (pending().length === 0) {
        await flushPromises();
        if (pending().length === 0) return;
      }
    }
    assert.fail("pipeline preparation did not quiesce");
  }
  return { device, trace, requests, pending, settle, resolveAll, loss };
}

export function loadCloudModules(mutations = {}) {
  const modules = new Map();
  function load(filename, overrideSource) {
    if (modules.has(filename) && overrideSource === undefined)
      return modules.get(filename);
    const source = overrideSource ?? fs.readFileSync(filename, "utf8");
    const mutated = mutations[path.basename(filename)]?.(source) ?? source;
    const { code } = transformSync(mutated, {
      loader: "ts",
      format: "cjs",
      target: "es2022",
    });
    const module = { exports: {} };
    if (overrideSource === undefined) modules.set(filename, module.exports);
    const require = (specifier) => {
      const target = path.resolve(path.dirname(filename), specifier);
      if (target.includes(`${path.sep}Shaders${path.sep}`)) {
        return fs.readFileSync(target.replace(/\.js$/, ".wgsl"), "utf8");
      }
      return load(target.replace(/\.js$/, ".ts"));
    };
    runInNewContext(
      code,
      {
        module,
        exports: module.exports,
        require,
        GPUTextureUsage: {
          STORAGE_BINDING: 8,
          TEXTURE_BINDING: 4,
          COPY_DST: 2,
        },
        GPUShaderStage: { COMPUTE: 4 },
        console,
      },
      { filename },
    );
    if (overrideSource === undefined) modules.set(filename, module.exports);
    return module.exports;
  }
  return {
    pipelines: () =>
      load(path.join(rendererRoot, "WebGPUCloudNoisePipelines.ts")),
    resources: () =>
      load(path.join(rendererRoot, "WebGPUCloudNoiseResources.ts")),
    owner: () =>
      load(path.join(rendererRoot, "WebGPUCloudNoisePreparation.ts")),
    baseline: () => {
      const relative =
        "packages/engine/Source/Renderer/WebGPU/WebGPUCloudNoiseResources.ts";
      const fixture = JSON.parse(
        fs.readFileSync(
          path.join(
            root,
            "Tools/visual-regression/fixtures/cloud-noise-resources-base.json",
          ),
          "utf8",
        ),
      );
      assert.equal(fixture.revision, base);
      assert.equal(fixture.path, relative);
      assert.equal(fixture.blob, "9bba89d041b37820af54b7d41130847e178f06ec");
      assert.equal(
        fixture.sha256,
        "f748d29340cc0bc987420421d4a947557b6037a83cde4129dbb01fb99c565a3d",
      );
      const source = fixture.source;
      assert.equal(typeof source, "string");
      assert.equal(
        createHash("sha256").update(source).digest("hex"),
        fixture.sha256,
      );
      assert.equal(
        createHash("sha1")
          .update(`blob ${Buffer.byteLength(source)}\0`)
          .update(source)
          .digest("hex"),
        fixture.blob,
      );
      return load(
        path.join(rendererRoot, "BaselineCloudNoiseResources.ts"),
        source,
      );
    },
  };
}

export function assertNoBake(gpu) {
  assert.equal(
    gpu.trace.commands.length,
    0,
    "pending preparation must not encode or submit a bake",
  );
}

export function bakeSnapshot(gpu, resources) {
  const sorted = (entries) =>
    [...entries].sort((left, right) =>
      JSON.stringify(left).localeCompare(JSON.stringify(right)),
    );
  return JSON.parse(
    JSON.stringify({
      shaders: sorted(gpu.trace.shaders),
      layouts: sorted(gpu.trace.layouts),
      pipelines: sorted(gpu.trace.pipelines),
      textures: gpu.trace.textures,
      views: gpu.trace.views,
      bindings: gpu.trace.bindings,
      samplers: gpu.trace.samplers,
      commands: gpu.trace.commands,
      result: serializable(resources),
    }),
  );
}

export function replaceOnce(source, anchor, replacement) {
  assert.equal(
    source.split(anchor).length - 1,
    1,
    `mutant anchor must be unique: ${anchor}`,
  );
  return source.replace(anchor, () => replacement);
}

export function rendererNoiseFrame(
  modules,
  { disableReadinessGate = false, disableDeferredSignal = false } = {},
) {
  const filename = path.join(rendererRoot, "WebGPUProceduralCloudRenderer.ts");
  const source = fs.readFileSync(filename, "utf8").replace(/\r\n/g, "\n");
  // The helper ends at its own closing brace, whatever is declared after it.
  const helperStart = source.indexOf("function ensureNoiseBaked(");
  const helperEnd = source.indexOf("\n}\n", helperStart) + "\n}".length;
  assert.ok(helperStart >= 0 && helperEnd > helperStart);
  const preparation = source.indexOf(
    "function prepareCloudFrameAndEncodeMask(",
  );
  const gateStart = source.indexOf("    const perlinWorley =", preparation);
  const gateEnd = source.indexOf("    // Pack uniforms", gateStart);
  assert.ok(preparation >= 0 && gateStart > preparation && gateEnd > gateStart);
  let gate = source.slice(gateStart, gateEnd);
  if (disableReadinessGate)
    gate = replaceOnce(gate, "if (!noise)", "if (false && !noise)");
  if (disableDeferredSignal)
    gate = replaceOnce(
      gate,
      "frameState.commandsDeferred = (frameState.commandsDeferred ?? 0) + 1;",
      "if (false) frameState.commandsDeferred = (frameState.commandsDeferred ?? 0) + 1;",
    );
  const helper = source.slice(helperStart, helperEnd);
  const { code } = transformSync(
    `${helper}
function prepareNoiseFrame(device, cache, config, frameState, lease, attempt) {
const context = lease.context;
let packStageOpen = true;
const stages = { endStage(stage) { frameState.endedStage = stage; } };
${gate}
return { packed: true };
}
module.exports = { prepareNoiseFrame };`,
    { loader: "ts", format: "cjs", target: "es2022" },
  );
  const module = { exports: {} };
  runInNewContext(
    code,
    {
      module,
      exports: module.exports,
      ensureCloudNoiseBaked: modules.owner().ensureCloudNoiseBaked,
      CloudCpuStage: { PACK: "pack" },
      verifyCloudMutationLease(cache, lease) {
        assert.equal(lease.cache, cache);
      },
      destroyCloudGpuResource(context, texture) {
        texture.destroy();
      },
      markCloudTemporalInactive(cache) {
        cache.inactiveCount++;
      },
      // The managed-weather prefetch the pending gate asks for; its own
      // conditions are pinned by the weather-during-noise checks.
      prefetchCloudManagedWeatherIfEligible() {},
      finishNegativeCloudFrameAttempt(attempt, reason) {
        return { packed: false, reason };
      },
    },
    { filename },
  );
  return module.exports.prepareNoiseFrame;
}

export function sceneRenderReady(frameState, pendingResourceCount = 0) {
  const filename = path.join(root, "packages/engine/Source/Scene/Scene.js");
  const source = fs.readFileSync(filename, "utf8").replace(/\r\n/g, "\n");
  const start = source.indexOf("  get renderReady() {");
  const end = source.indexOf("\n  }", start);
  assert.ok(start >= 0 && end > start, "Scene.renderReady getter must exist");
  const getter = source.slice(start, end + "\n  }".length);
  return runInNewContext(
    `({ ${getter}, _frameState: frameState, _context: { pendingResourceCount } }).renderReady`,
    { frameState, pendingResourceCount },
    { filename },
  );
}
