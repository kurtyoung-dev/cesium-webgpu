// @purpose Record cloud attachment and resolve pipelines through the production cache.
// @status ACTIVE
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { build } from "esbuild";
import { ENGINE_SOURCE_ROOT } from "./engine-shader-source.mjs";

const resolveDir = path.join(ENGINE_SOURCE_ROOT, "Renderer/WebGPU");

// The owners a mutant may rewrite: the attachment pipelines are compiled in
// `WebGPUCloudTemporalAndAttachments.ts`, the temporal resolve and its
// consuming variant in `WebGPUCloudTemporalResources.ts`.
const MUTABLE_OWNERS = /WebGPUCloudTemporal(?:AndAttachments|Resources)\.ts$/;

// Load the real owners even before a gallery build has emitted the shader JS.
// The test uses a new device for each case so a mutant cannot reuse a module.
// `mutate` is a rewrite of `WebGPUCloudTemporalAndAttachments.ts`, or an object
// mapping an owner's file name to its rewrite. A named owner the build never
// loads fails the call, so a mutant cannot pass by rewriting nothing.
export async function recordCloudModules(mutate = (source) => source) {
  const rewrites =
    typeof mutate === "function"
      ? { "WebGPUCloudTemporalAndAttachments.ts": mutate }
      : mutate;
  const rewritten = new Set();
  const result = await build({
    stdin: {
      resolveDir,
      contents: [
        'export { ensureCloudAttachmentResources, ensureTemporalResources } from "./WebGPUCloudTemporalAndAttachments.js";',
        'export { createCloudAttachmentGeneration, CLOUD_OWNED_ATTACHMENTS } from "./WebGPUCloudReconstructionAttachments.js";',
        'export { buildCloudMarchColorAttachments } from "./WebGPUCloudCheckerboard.js";',
      ].join("\n"),
      loader: "ts",
    },
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    define: {
      "GPUBufferUsage.UNIFORM": "64",
      "GPUBufferUsage.COPY_DST": "8",
      "GPUTextureUsage.RENDER_ATTACHMENT": "16",
      "GPUTextureUsage.TEXTURE_BINDING": "4",
    },
    plugins: [
      {
        name: "cloud-render-modules",
        setup(api) {
          api.onResolve(
            { filter: /Shaders\/WebGPU\/Environment\/Cloud\w+\.js$/ },
            (args) => ({
              path: path.resolve(
                args.resolveDir,
                args.path.replace(/\.js$/, ".wgsl"),
              ),
            }),
          );
          api.onLoad({ filter: /\.wgsl$/ }, ({ path }) => ({
            loader: "text",
            contents: fs.readFileSync(path, "utf8").replace(/\r\n/g, "\n"),
          }));
          api.onLoad({ filter: MUTABLE_OWNERS }, ({ path: file }) => {
            const source = fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");
            const name = path.basename(file);
            const rewrite = rewrites[name];
            if (!rewrite) {
              return { loader: "ts", contents: source };
            }
            rewritten.add(name);
            return { loader: "ts", contents: rewrite(source) };
          });
        },
      },
    ],
  });
  assert.deepEqual(
    [...rewritten].sort(),
    Object.keys(rewrites).sort(),
    "every owner a mutant names must be loaded and rewritten",
  );
  const engine = await import(
    "data:text/javascript;base64," +
      Buffer.from(result.outputFiles[0].contents).toString("base64")
  );
  const requests = [];
  const identity = (descriptor) => descriptor;
  const device = {
    createTexture: () => ({ createView: () => ({}) }),
    createShaderModule(descriptor) {
      requests.push(descriptor);
      return descriptor;
    },
    createBindGroupLayout: identity,
    createRenderPipeline: identity,
    createBindGroup: identity,
    createBuffer: identity,
    createSampler: identity,
    createPipelineLayout: identity,
  };
  const lease = { usable: true, terminal: false };
  const cache = {
    openPreparationLease: lease,
    halfView: {},
    reconstructionEnabled: true,
    attachmentGeneration: engine.createCloudAttachmentGeneration(),
    attachmentTextures: [],
    attachmentViews: [],
    temporalHistory: [],
    temporalHistoryView: [],
  };
  assert.ok(engine.ensureTemporalResources(device, cache, 8, 8, lease));
  assert.ok(
    engine.ensureCloudAttachmentResources(
      device,
      cache,
      8,
      8,
      cache.halfView,
      lease,
    ),
  );
  const code = (pipeline) => {
    const module = pipeline.fragment.module;
    assert.equal(module, pipeline.vertex.module);
    assert.ok(requests.includes(module));
    return module.code;
  };
  return {
    temporal: code(cache.temporalPipeline),
    consume: code(cache.temporalConsumePipeline),
    attachments: code(cache.attachmentPipeline),
    emit: code(cache.attachmentEmitPipeline),
    engine,
    cache,
    requests,
  };
}
