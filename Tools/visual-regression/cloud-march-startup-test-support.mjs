// @purpose Executes the production cloud renderer over the existing current-mask GPU recorder with independently deferred noise and march requests.
// @status ACTIVE

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bundle } from "./lib/engine-stub-bundler.mjs";
import { deferred, flushPromises } from "./cloud-noise-async-test-support.mjs";

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const engineRoot = path.join(root, "packages/engine/Source");
const webgpu = path.join(engineRoot, "Renderer/WebGPU");
const fixturePath = path.join(
  root,
  "Tools/visual-regression/webgpu-cloud-godray-current-mask-order.spec.mjs",
);
const rendererPath = path.join(webgpu, "WebGPUProceduralCloudRenderer.ts");

function slice(source, startAnchor, endAnchor) {
  const start = source.indexOf(startAnchor);
  const end = source.indexOf(endAnchor, start);
  assert.ok(
    start >= 0 && end > start,
    `test-kit anchors: ${startAnchor} / ${endAnchor}`,
  );
  return source.slice(start, end);
}

export async function loadStartupEngine({
  inertEarlyRequest = false,
  captureSteady = false,
} = {}) {
  const kit = fs.readFileSync(fixturePath, "utf8").replace(/\r\n/g, "\n");
  const realText = slice(
    kit,
    "const REAL_MASK_PATHS = [",
    "const REAL_INTEGRATION_PATHS",
  );
  // eslint-disable-next-line no-new-func -- test harness executes the shipped source text it asserts on
  const real = new Function(`${realText};return REAL_MASK_PATHS;`)();
  const overrides = [
    {
      basename: "WebGPUProceduralCloudRenderer.ts",
      label: "expose private march request for behavior tests",
      mutate(source) {
        let current = source;
        if (inertEarlyRequest) {
          const anchor = "if (cache.executeSerial === 0)";
          assert.equal(current.split(anchor).length - 1, 1);
          current = current.replace(
            anchor,
            "if (false && cache.executeSerial === 0)",
          );
        }
        return `${current}\nexport { requestCloudMarchPipeline };\n`;
      },
    },
    ...(captureSteady
      ? [
          {
            basename: "WebGPUCloudCompositeAndMaskPass.ts",
            label: "record scalarZeroDraw steady eligibility",
            mutate(source) {
              const call = "scalarZeroDraw(";
              assert.equal(source.split(call).length, 2);
              return (
                source.replace(call, "recordScalarZeroDraw(") +
                "\nexport const steadyEligibility: boolean[] = [];\n" +
                "function recordScalarZeroDraw(...args: Parameters<typeof scalarZeroDraw>) {\n" +
                "  steadyEligibility.push(args[args.length - 1] as boolean);\n" +
                "  return scalarZeroDraw(...args);\n}\n"
              );
            },
          },
        ]
      : []),
  ];
  const source = [
    'export { executeProceduralClouds, ensureCloudCache, destroyProceduralCloudResources, requestCloudMarchPipeline } from "./WebGPUProceduralCloudRenderer.js";',
    'export { initialCloudMarchRecipe, cloudMarchDefines } from "./WebGPUCloudMarchRecipe.js";',
    'export { ShaderDefineHi } from "./WebGPUShaderDefines.js";',
    'export { CLOUD_QF_NOISE_BAKED } from "./WebGPUCloudTierPresets.js";',
    ...(captureSteady
      ? [
          'export { steadyEligibility } from "./WebGPUCloudCompositeAndMaskPass.js";',
        ]
      : []),
  ].join("\n");
  return bundle({
    path: path.join(webgpu, "CloudMarchStartupTestHarness.ts"),
    source,
    real,
    stubSources: {
      ...Object.fromEntries(
        [
          ...fs
            .readFileSync(rendererPath, "utf8")
            .matchAll(
              /^import \w+ from "(\.\.\/\.\.\/Shaders\/WebGPU\/Environment\/\w+\.js)";/gm,
            ),
        ].map(([, specifier]) => [
          specifier,
          "export default " +
            JSON.stringify(
              fs.readFileSync(
                path.resolve(
                  engineRoot,
                  specifier.replace("../../", "").replace(/\.js$/, ".wgsl"),
                ),
                "utf8",
              ),
            ) +
            ";",
        ]),
      ),
      "../../Shaders/WebGPU/Environment/CloudScalarZeroMacro.js":
        "export default " +
        JSON.stringify(
          fs.readFileSync(
            path.resolve(
              engineRoot,
              "Shaders/WebGPU/Environment/CloudScalarZeroMacro.wgsl",
            ),
            "utf8",
          ),
        ) +
        ";",
      "../../Shaders/WebGPU/Environment/CloudScalarZeroDetail.js":
        "export default " +
        JSON.stringify(
          fs.readFileSync(
            path.resolve(
              engineRoot,
              "Shaders/WebGPU/Environment/CloudScalarZeroDetail.wgsl",
            ),
            "utf8",
          ),
        ) +
        ";",
    },
    preseed: [rendererPath],
    overrides,
  });
}

export function makeStartupFixture(
  engine,
  config = {},
  { renderReady = false } = {},
) {
  const kit = fs.readFileSync(fixturePath, "utf8").replace(/\r\n/g, "\n");
  const methods = slice(
    kit,
    "let nextId = 0;",
    "function installActualContextContract(",
  );
  // eslint-disable-next-line no-new-func -- test harness executes the shipped source text it asserts on
  const { makeCloudFixture, token } = new Function(
    "assert",
    `${methods}\nreturn {makeCloudFixture, token};`,
  )(assert);
  const fixture = makeCloudFixture();
  fixture.config = { ...fixture.config, ...config };
  fixture.frameState.afterRender = [];
  fixture.frameState.commandsDeferred = 0;
  const cache = engine.ensureCloudCache(fixture.context);
  const noiseRequests = [];
  const marchRequests = [];
  const events = [];
  const ready = new Map();
  const pending = new Map();
  fixture.device.createComputePipelineAsync = (descriptor) => {
    const completion = deferred();
    const request = { descriptor, completion, settled: false };
    noiseRequests.push(request);
    events.push(["noise-request", descriptor.compute.entryPoint]);
    return completion.promise;
  };
  const decorateCompute = (encoder) => {
    encoder.beginComputePass ??= (descriptor) => {
      events.push(["bake-pass", descriptor.label]);
      return {
        setPipeline() {},
        setBindGroup() {},
        dispatchWorkgroups() {},
        end() {},
      };
    };
    return encoder;
  };
  const createEncoder = fixture.device.createCommandEncoder;
  fixture.device.createCommandEncoder = (descriptor) =>
    decorateCompute(createEncoder(descriptor));
  decorateCompute(fixture.encoder);
  fixture.context.webgpuPipelineCache = {
    getPipelineSync(descriptor) {
      if (renderReady) {
        if (!ready.has(descriptor.name))
          ready.set(descriptor.name, token("march-pipeline", descriptor));
        return ready.get(descriptor.name);
      }
      return ready.get(descriptor.name);
    },
    getPipeline(descriptor) {
      if (!pending.has(descriptor.name)) {
        const completion = deferred();
        const request = {
          descriptor,
          completion,
          pipeline: token("march-pipeline", descriptor),
          settled: false,
        };
        pending.set(descriptor.name, request);
        marchRequests.push(request);
        events.push(["march-request", descriptor.name]);
      }
      return pending.get(descriptor.name).completion.promise;
    },
  };
  function run(nextConfig = fixture.config) {
    fixture.frameState.afterRender = [];
    fixture.frameState.commandsDeferred = 0;
    fixture.frameState.frameNumber++;
    const encoder = fixture.context._currentCommandEncoder;
    try {
      return engine.executeProceduralClouds(
        fixture.context,
        fixture.frameState,
        fixture.color,
        fixture.depth,
        fixture.output,
        nextConfig,
      );
    } finally {
      fixture.submitEncoder(encoder);
      fixture.context._currentCommandEncoder = decorateCompute(
        fixture.makeEncoder({
          label: `startup-frame-${fixture.frameState.frameNumber}`,
        }),
      );
    }
  }
  async function settleNoise() {
    for (let turn = 0; turn < 8; turn++) {
      await flushPromises();
      for (const request of noiseRequests) {
        if (request.settled) continue;
        request.settled = true;
        events.push(["noise-ready", request.descriptor.compute.entryPoint]);
        request.completion.resolve(
          token("compute-pipeline", request.descriptor),
        );
      }
    }
  }
  async function settleMarch() {
    for (const request of marchRequests) {
      if (request.settled) continue;
      request.settled = true;
      ready.set(request.descriptor.name, request.pipeline);
      request.completion.resolve(request.pipeline);
    }
    await flushPromises();
  }
  return {
    ...fixture,
    cache,
    noiseRequests,
    marchRequests,
    events,
    run,
    settleNoise,
    settleMarch,
  };
}

export function descriptorSnapshot(descriptor) {
  return {
    name: descriptor.name,
    definesHi: descriptor.definesHi,
    vertex: descriptor.vertex.entryPoint,
    fragment: descriptor.fragment.entryPoint,
    targets: descriptor.fragment.targets.map((target) => target.format),
    topology: descriptor.primitive.topology,
    layout: Boolean(descriptor.layout),
  };
}

export async function observeEarlyRequest(engine, config = {}) {
  const fixture = makeStartupFixture(engine, config);
  const before = [...fixture.cache.uniformData];
  assert.equal(fixture.run(), false);
  await flushPromises();
  assert.ok(fixture.noiseRequests.length >= 3);
  assert.equal(
    fixture.noiseRequests.some((request) => request.settled),
    false,
  );
  assert.equal(
    fixture.marchRequests.length,
    1,
    "one real march request must start before noise resolves",
  );
  assert.equal(
    fixture.events.some(([event]) => event === "noise-ready"),
    false,
  );
  assert.equal(
    fixture.events.some(([event]) => event === "bake-pass"),
    false,
  );
  assert.deepEqual(
    [...fixture.cache.uniformData],
    before,
    "early preparation cannot forecast by changing packed uniforms",
  );
  assert.equal(fixture.cache.noiseBaked, false);
  assert.equal(fixture.cache.executeSerial, 0);
  assert.equal(fixture.cache.frameCounter, 0);
  assert.equal(fixture.cache.selectedMarchPipeline, null);
  assert.equal(fixture.cache.selectedMarchDefinesHi, 0);
  assert.equal(
    fixture.receipts.passes.length,
    0,
    "pending noise cannot encode a render pass",
  );
  assert.equal(fixture.frameState.commandsDeferred, 1);
  assert.equal(fixture.frameState.afterRender.length, 1);
  assert.equal(fixture.run(), false);
  await flushPromises();
  assert.equal(
    fixture.marchRequests.length,
    1,
    "pending repeated frames deduplicate the same recipe",
  );
  return fixture;
}

export { deferred, flushPromises };
