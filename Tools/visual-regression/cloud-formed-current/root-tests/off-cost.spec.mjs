// @purpose Pins that no formed-moments module is evaluated while the spatial dials are off, and that the root adapter supplies the formed owner.
// @status ACTIVE
// Which import paths each case follows:
//   case 1 (static closure) follows every value `import` and `export ... from`
//   of the renderer, side-effect imports included, and does NOT follow a
//   dynamic `import()`, a `require`, or a worker URL;
//   case 2 (evaluation) runs the density moments and the root bridge as
//   CommonJS, where a dynamic `import()` becomes a job, and reads the list of
//   evaluated modules only after those jobs have run (until it stops growing),
//   so it covers an `import()` that the two entry modules run at their top
//   level, directly or through a function they call at load (control C-M6).
// Neither case sees a dynamic `import()` run from a function that only a
// frame calls (the bridge's own `loadModules`, reached through `prepare`, is
// that by design), nor one that a timer set at load delays past the wait
// (case 2 reads the list once it has stayed the same for five macrotasks, a
// few milliseconds after the load), nor one at the top level of another
// module of the renderer's closure: the renderer itself cannot be evaluated
// here (`import.meta`), and the closure case does not follow `import()`.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  fixture,
  gpu,
  root,
  staticClosure,
  evaluatedModules,
} from "./support.mjs";
Error.stackTraceLimit = 0;

const renderer = gpu + "WebGPUProceduralCloudRenderer.ts";
const moments = gpu + "WebGPUCloudDensityMoments.ts";
const bridge = gpu + "WebGPUCloudSpatialProxyRootBridge.ts";
const adapterFile = gpu + "WebGPUCloudSpatialProxyRootAdapter.ts";
const weather = "packages/engine/Source/Scene/Weather/";
// The dial resolvers are the only spatial-proxy or formed modules a session
// with the dials off is allowed to evaluate; the bridge loads the rest on demand.
const resolvers = new Set([
  bridge,
  gpu + "WebGPUCloudSpatialProxyRootOptions.ts",
]);
// Part c's optional modules, by name: none of them may be evaluated while the
// dials are off. The pattern catches every formed and spatial-proxy module
// (including one added later); the five below are part c's modules it cannot
// see by name. WebGPUCloudDensityMoments, WebGPUCloudMaterialFlow and
// WebGPUCloudMaterialFlowLayout are part c's default-path modules and are not
// listed.
const optional = /WebGPUCloud(Formed|SpatialProxy)/;
const namedOptional = [
  gpu + "WebGPUCloudCommands.ts",
  gpu + "WebGPUCloudSpatialHeightSupport.ts",
  gpu + "WebGPUCloudDensityCacheRay.ts",
  weather + "CloudSpatialRegion.ts",
  weather + "CloudSpatialPageDependencies.ts",
];
// Imports each of the five from the density moments (relative to its folder).
const namedSpecifiers = [
  "./WebGPUCloudCommands.js",
  "./WebGPUCloudSpatialHeightSupport.js",
  "./WebGPUCloudDensityCacheRay.js",
  "../../Scene/Weather/CloudSpatialRegion.js",
  "../../Scene/Weather/CloudSpatialPageDependencies.js",
];
// What the walk reports for those five (spelled out, so that dropping a name
// from `namedOptional` turns the controls red instead of emptying them).
const namedFound = [
  "WebGPUCloudCommands.ts",
  "WebGPUCloudSpatialHeightSupport.ts",
  "WebGPUCloudDensityCacheRay.ts",
  "CloudSpatialRegion.ts",
  "CloudSpatialPageDependencies.ts",
];
const momentsAnchor =
  'import type { CloudFormedNodeOptions } from "./WebGPUCloudFormedNodePlan.js";';
const formedStaticImport = (s) => {
  assert.equal(s.split(momentsAnchor).length, 2, "mutant anchor occurs once");
  return s.replace(
    momentsAnchor,
    momentsAnchor + '\nimport "./WebGPUCloudFormedMoments.js";',
  );
};
const namedStaticImports = (s) => {
  assert.equal(s.split(momentsAnchor).length, 2, "mutant anchor occurs once");
  return s.replace(
    momentsAnchor,
    momentsAnchor +
      "\n" +
      namedSpecifiers.map((spec) => `import "${spec}";`).join("\n"),
  );
};
// A prefetch of the optional modules at the bridge's module top level.
const eagerDynamicImport = (s) => {
  const anchor = "  return { adapter, epoch, options, pipelines };\n}\n";
  assert.equal(s.split(anchor).length, 2, "mutant anchor occurs once");
  return s.replace(
    anchor,
    anchor + "void loadModules().catch(() => undefined);\n",
  );
};
const offenders = (files) =>
  files.filter(
    (file) =>
      (optional.test(file) || namedOptional.includes(file)) &&
      !resolvers.has(file),
  );
const names = (files) =>
  offenders(files).map((file) =>
    file.startsWith(gpu) ? file.slice(gpu.length) : file.slice(weather.length),
  );

test("the optional module list names files that exist", () => {
  for (const file of [...namedOptional, ...resolvers]) {
    assert.ok(fs.existsSync(path.join(root, file)), file);
  }
});

test("the renderer's static import closure evaluates no formed, spatial-proxy or named part c module beyond the dial resolvers, and its inert controls pull them back in", () => {
  const controls = [
    { mutations: {}, expected: null },
    {
      mutations: { [moments]: formedStaticImport },
      expected: [
        "WebGPUCloudFormedMoments.ts",
        "WebGPUCloudFormedNodePlan.ts",
        "WebGPUCloudSpatialProxyRequest.ts",
      ],
    },
    {
      mutations: { [moments]: namedStaticImports },
      expected: namedFound,
    },
  ];
  for (const { mutations, expected } of controls) {
    const files = staticClosure(renderer, mutations);
    assert.ok(files.includes(moments), "the walk reaches the density moments");
    assert.ok(files.includes(bridge), "the walk reaches the root bridge");
    const found = names(files);
    if (!expected) {
      assert.deepEqual(found, []);
    } else {
      for (const name of expected)
        assert.ok(found.includes(name), `${name} not found in ${found}`);
    }
  }
});

test("loading the density moments and the root bridge runs no formed, spatial-proxy or named part c module top level once their queued jobs have run, and its inert controls (a static import, the five named imports, an eager dynamic import) do", async () => {
  const controls = [
    { mutations: {}, expected: null },
    {
      mutations: { [moments]: formedStaticImport },
      expected: ["WebGPUCloudFormedMoments.ts"],
    },
    {
      mutations: { [moments]: namedStaticImports },
      expected: namedFound,
    },
    {
      mutations: { [bridge]: eagerDynamicImport },
      expected: [
        "WebGPUCloudSpatialProxyRootAdapter.ts",
        "WebGPUCloudFormedMoments.ts",
        "WebGPUCloudSpatialProxyRequest.ts",
        "WebGPUCloudSpatialProxyPipelines.ts",
      ],
    },
  ];
  for (const { mutations, expected } of controls) {
    const files = await evaluatedModules([moments, bridge], mutations);
    assert.ok(files.includes(moments) && files.includes(bridge));
    const found = names(files);
    if (!expected) {
      assert.deepEqual(found, []);
    } else {
      for (const name of expected)
        assert.ok(found.includes(name), `${name} not found in ${found}`);
    }
  }
});

test("a scalar moments instance holds no formed owner, the adapter's own supplies one, and its inert control cannot publish", async () => {
  for (const inert of [false, true]) {
    const f = await fixture({
      mutations: inert
        ? {
            [adapterFile]: (s) => {
              const anchor = "      CloudFormedMomentsOwner,\n    );";
              assert.equal(
                s.split(anchor).length,
                2,
                "mutant anchor occurs once",
              );
              return s.replace(anchor, "    );");
            },
          }
        : {},
    });
    const domain = f.f.request.options.cloudSpatialProxyFormedDomain;
    const scalar = new f.a.CloudDensityMomentsResources(
      f.g.device,
      f.retirement,
    );
    assert.equal(
      scalar.prepareFormed(f.f.request, { domain }, f.context),
      null,
      "no owner class, no formed publication",
    );
    assert.equal(scalar.formedBytes, 0);
    const publication = f.adapter.moments.prepareFormed(
      f.f.request,
      { domain },
      f.context,
    );
    assert.equal(publication !== null, !inert, "adapter-supplied owner");
    scalar.destroy();
    f.adapter.destroy();
    f.baked.owner.destroy();
    f.drain();
    f.ack();
  }
});
