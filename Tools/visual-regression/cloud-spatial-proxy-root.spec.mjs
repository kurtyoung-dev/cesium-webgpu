import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import ts from "typescript";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  loadInputs,
  gpuFixture,
  bakedNoise,
  requestFixture,
  settle,
  asynchronousRetirements,
  root,
  engine,
} from "./cloud-spatial-proxy-root-support.mjs";
Error.stackTraceLimit = 0;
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
const immediate = (resource, done) => {
  resource.destroy();
  done();
};
async function fixture({
  retire = immediate,
  deferred = false,
  mutations = [],
} = {}) {
  const { api, loaded } = await loadInputs(mutations, true),
    gpu = gpuFixture(),
    modules = [];
  const nativeCreateModule = gpu.device.createShaderModule;
  gpu.device.createShaderModule = (descriptor) => {
    modules.push(descriptor);
    return nativeCreateModule(descriptor);
  };
  const baked = await bakedNoise(api, gpu);
  const f = requestFixture(api, gpu, baked);
  const { composeRendererTemplate } = await import(
    pathToFileURL(
      path.join(root, "Tools/visual-regression/lib/engine-shader-source.mjs"),
    )
  );
  f.request.inputs.source = composeRendererTemplate(
    "Renderer/WebGPU/WebGPUProceduralCloudRenderer.ts",
    "PROCEDURAL_CLOUDS_SOURCE",
    (relative) => fs.readFileSync(path.join(engine, relative), "utf8"),
  );
  const epoch = new api.CloudSpatialProxyRootEpoch(),
    adapter = new api.CloudSpatialProxyRootAdapter(gpu.device, retire);
  const callbacks = [],
    encoders = new Set(),
    context = {
      resourceGeneration: 1,
      enqueueAfterCommandEncoderSubmit(encoder, callback) {
        if (!encoders.has(encoder)) return false;
        callbacks.push({ encoder, callback });
        return true;
      },
    };
  const scope = {},
    viewKey = {};
  let number = 0;
  function capture(request = f.request) {
    return {
      request: epoch.capture(request),
      noise: f.source,
      context,
      frame: { scope, number: number++ },
      viewKey,
      encoderCurrent: (encoder) => encoders.has(encoder),
    };
  }
  gpu.device.deferPipelines = deferred;
  return {
    api,
    loaded,
    modules,
    gpu,
    baked,
    f,
    epoch,
    adapter,
    callbacks,
    encoders,
    context,
    capture,
  };
}
async function ready(f) {
  let selected;
  for (let n = 0; n < 100 && !selected; n++) {
    selected = f.adapter.prepare(f.capture());
    await settle();
  }
  assert(selected, String(f.adapter.producer.error));
  return selected;
}
function close(f) {
  f.adapter.destroy();
  f.baked.owner.destroy();
}

test("OFF remains allocation/compiler inert and epoch callback persists across matching frames", async () => {
  const f = await fixture();
  const before = f.gpu.creates,
    compilerBefore = f.modules.length;
  const a = f.epoch.capture(f.f.request),
    b = f.epoch.capture({ ...f.f.request, data: f.f.request.data.slice() });
  assert.equal(a.inputs.current, b.inputs.current);
  const off = { ...f.f.request, options: { cloudSpatialHlod: false } };
  for (let n = 0; n < 5; n++)
    assert.equal(f.adapter.prepare(f.capture(off)), null);
  assert.equal(f.gpu.creates, before);
  assert.equal(f.modules.length, compilerBefore);
  assert.equal(f.gpu.pipelines.length, 0);
  f.epoch.invalidate();
  assert.equal(a.inputs.current(), false);
  close(f);
});

test("actual stable producer publishes across frames and uses one pair per exact native encoder", async () => {
  const f = await fixture(),
    selected = await ready(f);
  const encoder = f.gpu.device.createCommandEncoder(),
    other = f.gpu.device.createCommandEncoder();
  assert.equal(selected.binding(f.context, encoder), null);
  f.encoders.add(encoder);
  f.encoders.add(other);
  const first = selected.binding(f.context, encoder);
  assert(first);
  assert.equal(selected.binding(f.context, encoder), first);
  const second = selected.binding(f.context, other);
  assert(second);
  assert.notEqual(second, first);
  assert.equal(f.callbacks.length, 2);
  f.encoders.delete(encoder);
  assert.equal(selected.binding(f.context, encoder), null);
  f.adapter.destroy();
  f.baked.owner.destroy();
  assert(f.adapter.inputs.bytes > 0);
  for (const { callback } of f.callbacks) callback(false);
  assert.equal(f.adapter.inputs.bytes, 0);
});

test("unsupported program and failed input admission cancel old optional state without retry loops", async () => {
  const f = await fixture(),
    selected = await ready(f);
  let retries = 0;
  const retry = f.adapter.producer.retry.bind(f.adapter.producer);
  f.adapter.producer.retry = () => {
    retries++;
    retry();
  };
  const unknown = {
    ...f.f.request,
    options: { ...f.f.request.options, unknown: true },
  };
  assert.equal(f.adapter.prepare(f.capture(unknown)), null);
  assert.equal(selected.current(), false);
  for (let n = 0; n < 5; n++)
    f.adapter.prepare(
      f.capture({ ...f.f.request, options: { cloudSpatialHlod: false } }),
    );
  assert.equal(retries, 0);
  const next = await ready(f);
  assert(next);
  assert.throws(() =>
    f.adapter.prepare({
      ...f.capture(),
      noise: { ...f.f.source, noiseOwner: null },
    }),
  );
  assert.equal(next.current(), false);
  assert.equal(retries, 0);
  close(f);
});

test("pending compilation cannot publish after OFF or context teardown and contexts are isolated", async () => {
  const f = await fixture({ deferred: true });
  assert.equal(f.adapter.prepare(f.capture()), null);
  await settle();
  assert(f.gpu.pipelines.length > 0);
  f.adapter.prepare(
    f.capture({ ...f.f.request, options: { cloudSpatialHlod: false } }),
  );
  const before = f.gpu.creates;
  for (const gate of f.gpu.pipelines) gate.resolve();
  await settle();
  assert.equal(f.gpu.creates, before);
  f.adapter.destroy();
  assert.equal(f.adapter.prepare(f.capture()), null);
  const other = await fixture();
  const selected = await ready(other);
  assert(selected.current());
  close(other);
  f.baked.owner.destroy();
});

test("retired View is retained before throwing destroy and successful explicit ACK retry prunes permanent debt", async () => {
  const f = await fixture();
  const selected = await ready(f),
    encoder = f.gpu.device.createCommandEncoder();
  f.encoders.add(encoder);
  assert(selected.binding(f.context, encoder));
  const views = f.adapter.readers,
    view = views.get(f.capture().viewKey);
  const destroy = view.destroy.bind(view);
  view.destroy = () => {
    destroy();
    throw Error("retirement throw");
  };
  assert.throws(
    () => f.adapter.releaseView(f.capture().viewKey),
    /retirement throw/,
  );
  assert(f.adapter.retiredViewBytes > 0);
  assert.equal(selected.current(), false);
  f.callbacks[0].callback(false);
  f.adapter.retryRetirement();
  assert.equal(f.adapter.retiredViewBytes, 0);
  close(f);
});

test("exact moving epochs invalidate old callbacks instead of relaxing temporal currentness", async () => {
  const f = await fixture();
  const old = f.epoch.capture(f.f.request);
  for (let n = 0; n < 10; n++) {
    const changed = {
      ...f.f.request,
      wind: [n + 1, 0, 0],
      data: f.f.request.data.slice(),
    };
    changed.data[176] = n + 1;
    assert(f.epoch.capture(changed));
    assert.equal(old.inputs.current(), false);
    assert.equal(f.adapter.prepare(f.capture(changed)), null);
    await settle();
  }
  close(f);
});

async function pipelineFixture() {
  const actual = await fixture(),
    candidate = await ready(actual);
  const { api, gpu } = actual,
    compiled = [];
  const program = candidate.program;
  close(actual);
  gpu.device.pushErrorScope = () => {};
  gpu.device.popErrorScope = async () => null;
  gpu.device.createRenderPipelineAsync = async (descriptor) => {
    compiled.push(descriptor);
    return { descriptor };
  };
  gpu.device.createRenderPipeline = () => {
    throw Error("sync compile");
  };
  const cache = new api.WebGPURenderPipelineCache(gpu.device);
  let current = true;
  const owner = new api.CloudSpatialProxyPipelines(
    gpu.device,
    cache,
    () => current,
  );

  return {
    api,
    gpu,
    compiled,
    cache,
    owner,
    program,
    invalidate() {
      current = false;
    },
  };
}
test("optional pipelines use actual shared module/pipeline caches, source/layout/format/Hi/Ext identity", async () => {
  const f = await pipelineFixture();
  assert.equal(
    f.owner.prepare(false, f.program, "rgba16float", "r8unorm"),
    null,
  );
  assert.equal(f.compiled.length, 0);
  async function get(program = f.program, format = "rgba16float") {
    f.owner.prepare(true, program, format, "r8unorm");
    await settle();
    return f.owner.prepare(true, program, format, "r8unorm");
  }
  const a = await get();
  assert(a.main && a.mask);
  assert.notEqual(a.main, a.mask);
  const again = await get();
  assert.equal(again.main, a.main);
  const source = await get({
    ...f.program,
    source: f.program.source + "\n// other",
  });
  assert.notEqual(source.module, a.module);
  assert.notEqual(source.main, a.main);
  const layout = await get({
    ...f.program,
    bindings: f.program.bindings.map((binding) =>
      binding.binding === 28
        ? {
            ...binding,
            entry: {
              ...binding.entry,
              buffer: { ...binding.entry.buffer, minBindingSize: 64 },
            },
          }
        : binding,
    ),
  });
  assert.notEqual(layout.layout, a.layout);
  assert.notEqual(layout.main, a.main);
  const hi = await get({ ...f.program, definesHi: 1 });
  assert.notEqual(hi.module, a.module);
  const ext = await get({ ...f.program, definesExt: 1 });
  assert.notEqual(ext.module, a.module);
  const format = await get(f.program, "rgba8unorm");
  assert.notEqual(format.main, a.main);
  assert(f.compiled.every((d) => d.fragment.entryPoint !== "cloudShadowMain"));
  f.invalidate();
  assert.equal(
    f.owner.prepare(true, f.program, "rgba16float", "r8unorm"),
    null,
  );
  f.owner.destroy();
});

test("late pipeline success/failure cannot publish into destroyed or stale owner", async () => {
  const f = await pipelineFixture();
  let resolve;
  f.cache.getPipelineSync = () => undefined;
  f.cache.getPipeline = () =>
    new Promise((done) => {
      resolve = done;
    });
  const pending = f.owner.prepare(true, f.program, "rgba16float", "r8unorm");
  assert.equal(pending.main, null);
  f.owner.destroy();
  resolve({});
  await settle();
  assert.equal(
    f.owner.prepare(true, f.program, "rgba16float", "r8unorm"),
    null,
  );
});

test("actual deferred native false ACK keeps debt and explicit successful retry drains it", async () => {
  let acknowledgements;
  const f = await fixture({
    retire: (...args) => acknowledgements.retire(...args),
  });
  acknowledgements = asynchronousRetirements(f.api);
  const selected = await ready(f),
    encoder = f.gpu.device.createCommandEncoder();
  f.encoders.add(encoder);
  assert(selected.binding(f.context, encoder));
  f.adapter.destroy();
  f.baked.owner.destroy();
  f.callbacks[0].callback(false);
  assert(f.adapter.inputs.bytes > 0);
  assert(f.adapter.retiredViewBytes > 0);
  assert(f.adapter.retainedForRetirement);
  const first = acknowledgements.attempts[0];
  first.resource.fail = true;
  assert.equal(await first.complete(), false);
  const held = f.adapter.inputs.bytes + f.adapter.retiredViewBytes;
  assert(held > 0);
  f.adapter.retryRetirement();
  first.resource.fail = false;
  for (const attempt of acknowledgements.attempts)
    if (attempt.result === undefined) await attempt.complete();
  f.adapter.retryRetirement();
  for (const attempt of acknowledgements.attempts)
    if (attempt.result === undefined) await attempt.complete();
  assert.equal(f.adapter.inputs.bytes, 0);
  assert.equal(f.adapter.retiredViewBytes, 0);
  assert.equal(f.adapter.retirementBytes, 0);
  assert.equal(f.adapter.retainedForRetirement, false);
  assert.equal(f.api.cloudWorkBudgetStatistics(f.gpu.device).reservedBytes, 0);
});

test("shared device contexts keep separate publications and teardown leaves the other drawable", async () => {
  const f = await fixture(),
    first = await ready(f);
  const other = new f.api.CloudSpatialProxyRootAdapter(f.gpu.device, immediate);
  const scope = {},
    viewKey = {};
  let selected;
  for (let n = 0; n < 100 && !selected; n++) {
    const capture = f.capture();
    capture.frame = { scope, number: n };
    capture.viewKey = viewKey;
    selected = other.prepare(capture);
    await settle();
  }
  assert(selected);
  f.adapter.destroy();
  assert.equal(first.current(), false);
  assert(selected.current());
  const encoder = f.gpu.device.createCommandEncoder();
  f.encoders.add(encoder);
  assert(selected.binding(f.context, encoder));
  f.callbacks.at(-1).callback(false);
  other.destroy();
  f.baked.owner.destroy();
  assert.equal(other.inputs.bytes, 0);
});

test("inert producer scheduling and closed-encoder guard mutants are rejected by actual path", async () => {
  const scheduling = await fixture({
    mutations: [
      {
        file: "WebGPUCloudSpatialProxyRootAdapter.ts",
        before:
          "this.producer.prepare(request, owned.gpu, capture.frame, capture.context);",
        after:
          "if (false) this.producer.prepare(request, owned.gpu, capture.frame, capture.context);",
      },
    ],
  });
  await assert.rejects(() => ready(scheduling), { code: "ERR_ASSERTION" });
  close(scheduling);
  const f = await fixture({
    mutations: [
      {
        file: "WebGPUCloudSpatialProxyRootAdapter.ts",
        before:
          "if (!capture.encoderCurrent(encoder) || !current()) {\n            return null;\n          }",
        after: "if (!current()) {\n            return null;\n          }",
      },
    ],
  });
  const selected = await ready(f),
    encoder = f.gpu.device.createCommandEncoder();
  f.encoders.add(encoder);
  assert(selected.binding(f.context, encoder));
  f.encoders.delete(encoder);
  assert.notEqual(
    selected.binding(f.context, encoder),
    null,
    "the unchanged closed-encoder predicate detects the bypass",
  );
  f.callbacks[0].callback(false);
  close(f);
});
test("actual asynchronous consumer pipeline failure stays unready and cannot contaminate another owner", async () => {
  const f = await pipelineFixture();
  f.gpu.device.createRenderPipelineAsync = async () => {
    throw Error("injected native compile failure");
  };
  f.owner.prepare(true, f.program, "rgba16float", "r8unorm");
  await settle();
  const selected = f.owner.prepare(true, f.program, "rgba16float", "r8unorm");
  assert.equal(selected.main, null);
  assert.equal(selected.mask, null);
  assert(f.owner.error);
  f.owner.destroy();
});

test("pipeline owner preserves target/blend/sample contract captured from actual renderer descriptor owners", async () => {
  const f = await pipelineFixture();
  let main;
  const context = {
    _device: f.gpu.device,
    webgpuPipelineCache: {
      getPipelineSync(descriptor) {
        main = descriptor;
        return {};
      },
    },
  };
  const cache = {
    bindGroupLayout: {},
    marchModules: null,
    marchPipelines: new Map(),
    marchPipelineLayout: null,
  };
  f.api.prepareCloudMarchVariant(
    context,
    cache,
    f.program.source,
    {
      format: "rgba16float",
      definesHi: f.program.definesHi,
      definesExt: f.program.definesExt,
    },
    "r32float",
  );
  assert(main);
  // The mask pipeline is created by ensureCloudMaskResources in the cloud
  // renderer's destroy-lifecycle companion.
  const file = fs.readFileSync(
    path.join(engine, "Renderer/WebGPU/WebGPUCloudDestroyLifecycle.ts"),
    "utf8",
  );
  const parsed = ts.createSourceFile(
    "renderer.ts",
    file,
    ts.ScriptTarget.Latest,
    true,
  );
  let maskExpression;
  function visit(node) {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "createRenderPipeline"
    ) {
      const object = node.arguments[0];
      if (
        object &&
        ts.isObjectLiteralExpression(object) &&
        object.properties.some(
          (prop) =>
            ts.isPropertyAssignment(prop) &&
            prop.name.getText(parsed) === "label" &&
            prop.initializer.getText(parsed) ===
              '"ProceduralClouds mask pipeline"',
        )
      )
        maskExpression = object.getText(parsed);
    }
    ts.forEachChild(node, visit);
  }
  visit(parsed);
  assert(maskExpression);
  // eslint-disable-next-line no-new-func -- test harness executes the shipped source text it asserts on
  const mask = Function(
    "cache",
    "layout",
    "return (" + maskExpression + ")",
  )({ maskShaderModule: main.vertex.module }, {});
  const state = {
    main: {
      targets: main.fragment.targets,
      primitive: main.primitive,
      multisample: main.multisample,
      depthStencil: main.depthStencil,
    },
    mask: {
      targets: mask.fragment.targets,
      primitive: mask.primitive,
      multisample: mask.multisample,
      depthStencil: mask.depthStencil,
    },
  };
  f.owner.prepare(true, f.program, "rgba16float", "r8unorm", state);
  await settle();
  assert.equal(f.compiled.length, 2);
  for (const [i, key] of ["main", "mask"].entries()) {
    assert.deepEqual(f.compiled[i].fragment.targets, state[key].targets);
    assert.deepEqual(
      f.compiled[i].primitive,
      f.cache.buildPipelineDescriptor({
        ...main,
        primitive:
          key === "mask"
            ? {
                ...state.mask.primitive,
                cullMode: state.mask.primitive?.cullMode ?? "none",
              }
            : state.main.primitive,
      }).primitive,
    );
    assert.deepEqual(f.compiled[i].multisample, state[key].multisample);
  }
  const initial = f.owner.prepare(
    true,
    f.program,
    "rgba16float",
    "r8unorm",
    state,
  );
  const changed = {
    ...state,
    main: {
      ...state.main,
      targets: [
        {
          ...state.main.targets[0],
          blend: {
            color: {
              srcFactor: "one",
              dstFactor: "one-minus-src-alpha",
              operation: "add",
            },
            alpha: { srcFactor: "one", dstFactor: "zero", operation: "add" },
          },
        },
      ],
      multisample: { count: 4 },
    },
  };
  f.owner.prepare(true, f.program, "rgba16float", "r8unorm", changed);
  await settle();
  const variant = f.owner.prepare(
    true,
    f.program,
    "rgba16float",
    "r8unorm",
    changed,
  );
  assert.notEqual(variant.main, initial.main);
  assert.equal(f.compiled.at(-2).multisample.count, 4);
  assert.deepEqual(f.compiled.at(-2).fragment.targets, changed.main.targets);
  f.owner.destroy();
});

test("retirement callback reentry cannot start a successor producer during root deactivation", async () => {
  let f = null,
    attempted = false,
    reentrant;
  f = await fixture({
    retire(resource, done) {
      if (f && !attempted) {
        attempted = true;
        reentrant = f.adapter.prepare(f.capture());
      }
      resource.destroy();
      done();
    },
  });
  const selected = await ready(f),
    before = f.gpu.creates;
  f.adapter.deactivate();
  assert(attempted);
  assert.equal(reentrant, null);
  assert.equal(f.gpu.creates, before);
  assert.equal(selected.current(), false);
  assert.equal(f.adapter.inputs.bytes, 0);
  close(f);
});
