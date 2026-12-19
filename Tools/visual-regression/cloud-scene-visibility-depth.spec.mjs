// @purpose Verify the renderer-owned full-precision depth history before clouds composite.
// @status ACTIVE
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";

const root = path.resolve(import.meta.dirname, "../..");
const engine = "packages/engine/Source/Renderer/WebGPU/";
const baseline = process.env.CESIUM_VISIBILITY_BASELINE ?? root;
const calls = [];
const modules = [];
globalThis.GPUTextureUsage = {
  RENDER_ATTACHMENT: 1,
  TEXTURE_BINDING: 2,
  COPY_SRC: 4,
};
globalThis.GPUShaderStage = { FRAGMENT: 2 };
const context = {
  createTexture(desc) {
    const t = { desc, label: desc.label, sampleCount: desc.sampleCount ?? 1 };
    t.createView = () => ({ texture: t });
    t.destroy = () => {
      t.destroyed = true;
    };
    return t;
  },
  createBindGroupLayout: (d) => d,
  createShaderModule(d) {
    modules.push(d);
    return d;
  },
  createPipelineLayout: (d) => d,
  createRenderPipeline: (d) => d,
  createBindGroup: (d) => d,
  createSampler: (d) => d,
  createBuffer: () => ({ destroy() {} }),
  queue: { writeBuffer() {} },
};
const { outputFiles } = await build({
  stdin: {
    contents: `export * from "./WebGPURenderTarget.ts"; export * from "./WebGPUGlobeDepth.ts";`,
    resolveDir: path.join(root, engine),
    loader: "ts",
  },
  platform: "node",
  format: "esm",
  bundle: true,
  write: false,
  logLevel: "silent",
  plugins: [
    {
      name: "visibility-source",
      setup(b) {
        b.onResolve({ filter: /^\./ }, (a) => {
          const relative = path.relative(
            root,
            path.resolve(a.resolveDir, a.path),
          );
          for (const dir of [root, baseline]) {
            for (const file of [relative.replace(/\.js$/, ".ts"), relative]) {
              const candidate = path.resolve(dir, file);
              if (fs.existsSync(candidate)) return { path: candidate };
            }
            if (relative.includes("Shaders") && relative.endsWith(".js")) {
              const wgsl = path.resolve(
                dir,
                relative.replace(/\.js$/, ".wgsl"),
              );
              if (fs.existsSync(wgsl))
                return { path: wgsl, namespace: "wgsl-raw" };
            }
          }
        });
        b.onLoad({ filter: /.*/, namespace: "wgsl-raw" }, (a) => ({
          contents: `export default ${JSON.stringify(fs.readFileSync(a.path, "utf8"))};`,
          loader: "js",
        }));
      },
    },
  ],
});
const { WebGPURenderTarget, WebGPUGlobeDepth } = await import(
  "data:text/javascript;base64," +
    Buffer.from(outputFiles[0].contents).toString("base64")
);
function makeEncoder() {
  return {
    beginRenderPass(desc) {
      const entry = { desc };
      return {
        setPipeline(p) {
          entry.pipeline = p;
        },
        setBindGroup(i, g) {
          entry.group = g;
        },
        draw(n) {
          assert.equal(n, 3);
        },
        end() {
          calls.push(entry);
          const f = entry.pipeline.fragment;
          const source = entry.group.entries[0].resource.texture;
          const values = source.values;
          const attachments = Array.from(desc.colorAttachments);
          if (f.entryPoint.endsWith("Merge") || f.entryPoint.endsWith("Save")) {
            assert.match(
              f.module.code,
              /textureLoad\(scene, (?:pixel|vec2<i32>\(p.xy\)), 0\)/,
            );
            assert.match(
              f.module.code,
              /min\((?:raw|toCanonicalLogDepth\(raw\)|textureLoad\(scene, pixel, 0\)), textureLoad\(retained, pixel, 0\).r\)/,
            );
            const previous = entry.group.entries[1]?.resource.texture.values;
            attachments.at(-1).view.texture.values = values.map((v, i) =>
              previous ? Math.min(v, previous[i]) : v,
            );
          } else if (values) {
            attachments.at(-1).view.texture.values = values.slice();
          }
        },
      };
    },
  };
}

for (const samples of [1, 4]) {
  const encoder = makeEncoder();
  const target = new WebGPURenderTarget(context, {
    name: "scene",
    width: 3,
    height: 1,
    depthStencilFormat: "depth24plus-stencil8",
    depthSamplable: true,
    sampleCount: samples,
  });
  const pack = new WebGPUGlobeDepth();
  pack.update(context, 3, 1, false, samples, "bgra8unorm");
  const depth = target.getDepthTexture();
  // A nearer late object, a retained ridge, and a clear sky texel.
  depth.values = [0.41, 0.35, 1];
  target.beginCloudDepthView();
  const first = calls.length;
  pack.executeCopyDepth(encoder, depth, target);
  assert.equal(calls.length, first + 1);
  assert.equal(calls.at(-1).pipeline.fragment.entryPoint, "packedSave");
  assert.equal(
    calls.at(-1).desc.colorAttachments[0].view,
    pack.globeDepthTextureView,
  );
  assert.equal(calls.at(-1).desc.colorAttachments.length, 2);
  const terrainModule = calls.at(-1).pipeline.fragment.module;
  const saved = calls.at(-1).desc.colorAttachments[1].view;
  assert.equal(saved.texture.desc.format, "r32float");
  depth.values = [0.2, 1, 1];
  const merged = target.resolveCloudDepth(encoder);
  assert.deepEqual(merged.texture.values, [0.2, 0.35, 1]);
  assert.equal(calls.at(-1).group.entries[1].resource, saved);
  assert.equal(calls.at(-1).pipeline.fragment.module, terrainModule);
  assert.equal(modules.filter((m) => m.code === terrainModule.code).length, 1);
  assert.equal(calls.length, first + 2);
  // A different foreground slice, nested terrain capture, and final resolve.
  target.preserveCloudDepth(encoder);
  depth.values = [1, 0.37, 0.6];
  pack.executeCopyDepth(encoder, depth, target);
  assert.equal(calls.at(-1).pipeline.fragment.entryPoint, "packedMerge");
  assert.equal(calls.at(-1).pipeline.fragment.module, terrainModule);
  assert.equal(
    calls.at(-1).desc.colorAttachments[0].view,
    pack.globeDepthTextureView,
  );
  depth.values = [1, 0.09, 1];
  assert.deepEqual(
    target.resolveCloudDepth(encoder).texture.values,
    [0.2, 0.09, 0.6],
  );
  // Same encoder can render another view whose first state is all sky.
  depth.values = [1, 1, 1];
  target.beginCloudDepthView();
  const count = calls.length;
  const empty = target.resolveCloudDepth(encoder);
  assert.deepEqual(empty.texture.values, [1, 1, 1]);
  assert.equal(calls.length - count, samples === 1 ? 0 : 1);
  depth.values = [0.3, 0.3, 0.3];
  target.preserveCloudDepth(encoder);
  depth.values = [1, 1, 1];
  assert.deepEqual(
    target.resolveCloudDepth(makeEncoder()).texture.values,
    [1, 1, 1],
  );
  target.resize(4, 1);
  assert.equal(saved.texture.destroyed, true);
  assert.equal(merged.texture.destroyed, true);
  target.getDepthTexture().values = [1, 1, 1, 1];
  assert.deepEqual(
    target.resolveCloudDepth(encoder).texture.values,
    [1, 1, 1, 1],
  );
  target.preserveCloudDepth(encoder);
  const resized = target.resolveCloudDepth(encoder);
  assert.equal(resized.texture.desc.size.width, 4);
  target.destroy();
  assert.equal(resized.texture.destroyed, true);
}
const loop = fs.readFileSync(
  path.join(root, engine, "WebGPUSceneRendererFrustumLoop.ts"),
  "utf8",
);
const visDepth = fs.readFileSync(
  path.join(root, engine, "WebGPUSceneVisibilityDepth.ts"),
  "utf8",
);
for (const text of [
  "scene._frameState?.useLogDepth === true",
  "context.pickDepthFullFrustumLogEncode === true",
  "context._reverseZ === true",
  "hasVolumetricCloudDemand(scene, context)",
  "clearGlobeDepth",
  "shouldRetainCloudVisibilityDepth",
])
  assert.ok(visDepth.includes(text) || loop.includes(text), text);
assert.ok(loop.includes("beginCloudDepthView"));
const beginning = loop.indexOf(
  "host._executeGlobePass(frustumCommands, config)",
);
assert.ok(beginning < loop.indexOf("resolveRetainTerrainTarget(", beginning));
assert.ok(
  loop.indexOf("resolveRetainTerrainTarget(", beginning) <
    loop.indexOf("host._renderDepthPlane(config", beginning),
);

// Exercise the normal frustum dispatcher while stubbing unrelated pass executors.
const names = [
  "finalizeWebGPUPointCloudEDLFrame",
  "getInvertClassificationDepthTexture",
  "hasViewPrecipitationDemand",
  "hasGlobeCloudFrame",
  "executeUnderwaterVolumeComposite",
  "isWebGPULogDepthActive",
  "ensureTranslucentTileClassification",
  "prepareWebGPUPointCloudEDLCommands",
  "renderWebGPUPointCloudEDLCommands",
  "isSceneFBMrtMode",
  "executeBatch",
  "sortCommandsBackToFront",
  "sortGaussianSplatsBackToFront",
  "accumulateOceanRefractionDepth",
  "setOceanAboveRefractionAltitude",
  "setOceanGlobeDepthKept",
  "setOceanRefractionDepthView",
  "globeDrewSeaWithoutLid",
  "collectTransmissiveCommands",
  "drawTransmissiveCommands",
  "setTransmissiveCommandsEnabled",
];
const frustumBuild = await build({
  stdin: {
    contents: `export * from "./WebGPUSceneRendererFrustumLoop.ts"; export {default as Pass} from "../Pass.js";`,
    resolveDir: path.join(root, engine),
    loader: "ts",
  },
  platform: "node",
  format: "esm",
  bundle: true,
  write: false,
  logLevel: "silent",
  plugins: [
    {
      name: "real-frustum",
      setup(b) {
        b.onResolve({ filter: /^\./ }, (a) => {
          if (
            /FrustumLoop|FrustumSlicePlan|FrustumDepthHelpers|VisibilityDepth|EnvironmentDemand|DepthConfig/.test(
              a.path,
            )
          ) {
            return {
              path: path.join(
                root,
                engine,
                path.basename(a.path).replace(/\.js$/, ".ts"),
              ),
            };
          }
          if (
            /FrustumState|\/Pass\.js|freezeObject|DeviceInvalidationBus/.test(
              a.path,
            )
          ) {
            const origin = a.importer.includes(baseline)
              ? a.resolveDir
              : path.join(baseline, engine);
            const p = path.resolve(origin, a.path);
            return { path: fs.existsSync(p) ? p : p.replace(/\.js$/, ".ts") };
          }
          return { path: "other-passes", namespace: "stub" };
        });
        b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          contents: names
            .map((n) => "export const " + n + "=()=>0;")
            .join("\n"),
        }));
      },
    },
  ],
});
const { executeFrustumLoop, Pass } = await import(
  "data:text/javascript;base64," +
    Buffer.from(frustumBuild.outputFiles[0].contents).toString("base64")
);
function dispatch(overrides = {}) {
  const {
    samples = 4,
    clouds = true,
    aerialPerspective = false,
    canonical = false,
    mode = 3,
    log = true,
    master = true,
    reverse = false,
    clear = true,
    picking = false,
    n = 1,
    packed = true,
    // The context option that turns retention on; it is off by default.
    retain = true,
  } = overrides;
  const encoder = makeEncoder();
  const target = new WebGPURenderTarget(context, {
    name: "scene",
    width: 3,
    height: 1,
    depthStencilFormat: "depth24plus-stencil8",
    sampleCount: samples,
    depthSamplable: true,
  });
  const globe = new WebGPUGlobeDepth();
  globe.update(context, 3, 1, false, samples, "bgra8unorm");
  const depth = target.getDepthTexture();
  depth.values = [1, 1, 1];
  const frustumCommandsList = Array.from({ length: n }, (_, i) => {
    const indices = Array(32).fill(0);
    indices[Pass.GLOBE] = 1;
    return {
      near: 1 + i * 100,
      far: 101 + i * 100,
      commands: Array.from({ length: 32 }, () => []),
      indices,
    };
  });
  const scene = {
    mode,
    aerialPerspective,
    globe: { show: true },
    camera: { position: { z: 485 }, frustum: { near: 0.1, far: 1e10 } },
    _frameState: { useLogDepth: log, frameNumber: 1 },
    _view: { frustumCommandsList },
  };
  const frameContext = {
    uniformState: {},
    _currentCommandEncoder: encoder,
    _msaaSamples: samples,
    pickDepthFullFrustumLogEncode: master,
    _reverseZ: reverse,
    hasVolumetricCloudRequest: clouds,
    _options: {
      retainCloudVisibilityDepth: retain,
      retainCanonicalVisibilityDepth: canonical,
    },
  };
  const host = new Proxy(
    {
      _sceneFramebuffer: { colorTarget: target },
      _globeDepth: packed ? globe : null,
      _capturedFrustumRanges: [],
      _cpuPassProfiler: { beginPass() {}, endPass() {} },
      _clearDepthStencil() {
        depth.values = [1, 1, 1];
      },
      _executeGlobePass(slab) {
        depth.values[1] = slab === frustumCommandsList[n - 1] ? 0.35 : 1;
      },
      _executeOpaquePass(slab) {
        depth.values[0] = slab === frustumCommandsList[0] ? 0.2 : 0.6;
      },
      _splatOITDeferral: false,
      _oit: null,
      _translucentTileClassification: null,
    },
    { get: (h, k) => (k in h ? h[k] : () => {}) },
  );
  const begin = calls.length;
  executeFrustumLoop(
    host,
    {
      scene,
      context: frameContext,
      clearGlobeDepth: clear,
      useGlobeDepthFramebuffer: packed,
      useDepthPlane: true,
      picking,
    },
    0.9999,
  );
  const result = target.resolveCloudDepth(encoder).texture.values;
  const passes = calls.slice(begin).map((c) => c.pipeline.fragment.entryPoint);
  target.destroy();
  globe.destroy();
  return { result, passes };
}
for (const samples of [1, 4]) {
  for (const n of [1, 3]) {
    const { result, passes } = dispatch({ samples, n });
    assert.deepEqual(result, [0.2, 0.35, 1]);
    assert.equal(
      passes.filter((p) => p === "packedSave" || p === "packedMerge").length,
      n,
    );
    assert.equal(passes.filter((p) => p === "scalarMerge").length, n);
  }
  assert.deepEqual(dispatch({ samples, packed: false }).result, [0.2, 0.35, 1]);
  assert.deepEqual(
    dispatch({ samples, n: 3, clear: false }).result,
    [0.2, 0.35, 1],
  );
  test(`${samples}x: aerial perspective retains visible terrain without a cloud deck only with both options`, () => {
    const aerial = {
      samples,
      clouds: false,
      aerialPerspective: true,
      canonical: true,
      retain: true,
    };
    for (const n of [1, 3]) {
      for (const packed of [true, false]) {
        const { result, passes } = dispatch({ ...aerial, n, packed });
        assert.deepEqual(result, [0.2, 0.35, 1]);
        assert.ok(passes.includes("scalarMerge"));
      }
    }
    for (const off of [
      { retain: false },
      { canonical: false },
      { aerialPerspective: false },
      { picking: true },
      { mode: 2 },
      { master: false },
      { log: false },
    ]) {
      const { passes } = dispatch({ ...aerial, ...off });
      assert.ok(
        passes.every((p) => !p.endsWith("Merge") && !p.endsWith("Save")),
        JSON.stringify(off),
      );
    }
    const reversed = dispatch({
      ...aerial,
      log: false,
      master: false,
      reverse: true,
    });
    assert.ok(reversed.passes.includes("packedSave"));
    assert.ok(reversed.passes.includes("scalarMerge"));
  });
  test(`${samples}x: no merge or save pass while any retention gate is off`, () => {
    for (const overrides of [
      { retain: false },
      { clouds: false },
      { log: false },
      { master: false },
      { picking: true },
      { clear: false },
    ]) {
      const actual = dispatch({ ...overrides, samples });
      assert.ok(
        actual.passes.every((p) => !p.endsWith("Merge") && !p.endsWith("Save")),
      );
    }
  });
  const revZ = dispatch({ samples, reverse: true, log: false, master: false });
  assert.ok(revZ.passes.some((p) => p === "packedSave" || p === "packedMerge"));
  assert.ok(revZ.passes.some((p) => p === "scalarMerge"));
}
console.log(
  "Verified real scene dispatch at 1x and 4x with and without the packed globe producer, one/three frustums, retained terrain, sky, nearer opaque objects, and unsupported/inactive fast paths.",
);

console.log(
  "Verified single-sample and MSAA precise terrain capture, packed target identity, nearest geometry, sky, three checkpoints, view/encoder isolation, and retirement.",
);
