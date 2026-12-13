/**
 * A recording GPUDevice stand-in and the Node module hooks that let a spec load
 * WebGPU renderer modules (TypeScript and shader-string imports) without a
 * browser.
 * @purpose Shared recording device for Node specs that drive WebGPU renderer entry points and read back what they created and encoded.
 * @status ACTIVE
 *
 * `installWebGPUModuleHooks()` must run before the renderer modules are
 * imported: it transpiles `.ts` on load, resolves engine `./x.js` specifiers
 * to sibling `.ts`, stubs a generated shader-string module that does not exist
 * on disk to an empty string, and defines the WebGPU usage-flag globals.
 *
 * `recordingDevice()` returns a device whose factories return labelled stubs
 * and whose command encoders record every render and compute pass with the
 * views it attached, so a spec can assert the passes a frame encoded.
 */
import fs from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

import ts from "typescript";

import { enableEngineTsResolution } from "./engine-ts-resolver.mjs";

let installed = false;

export function installWebGPUModuleHooks() {
  if (installed) {
    return;
  }
  installed = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        specifier.endsWith(".js") &&
        typeof context.parentURL === "string" &&
        context.parentURL.startsWith("file:")
      ) {
        const asJs = new URL(specifier, context.parentURL);
        if (
          asJs.pathname.includes("/packages/engine/Source/Shaders/") &&
          !fs.existsSync(fileURLToPath(asJs))
        ) {
          return {
            url: "data:text/javascript,export default%20%22%22%3B",
            shortCircuit: true,
          };
        }
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url.endsWith(".ts")) {
        const source = fs.readFileSync(fileURLToPath(url), "utf8");
        return {
          format: "module",
          source: ts.transpileModule(source, {
            compilerOptions: {
              module: ts.ModuleKind.ESNext,
              target: ts.ScriptTarget.ES2022,
              verbatimModuleSyntax: false,
            },
          }).outputText,
          shortCircuit: true,
        };
      }
      return nextLoad(url, context);
    },
  });
  enableEngineTsResolution();

  globalThis.GPUTextureUsage ??= Object.freeze({
    COPY_SRC: 1,
    COPY_DST: 2,
    TEXTURE_BINDING: 4,
    STORAGE_BINDING: 8,
    RENDER_ATTACHMENT: 16,
  });
  globalThis.GPUBufferUsage ??= Object.freeze({
    MAP_READ: 1,
    MAP_WRITE: 2,
    COPY_SRC: 4,
    COPY_DST: 8,
    INDEX: 16,
    VERTEX: 32,
    UNIFORM: 64,
    STORAGE: 128,
    INDIRECT: 256,
    QUERY_RESOLVE: 512,
  });
  globalThis.GPUShaderStage ??= Object.freeze({
    VERTEX: 1,
    FRAGMENT: 2,
    COMPUTE: 4,
  });
  globalThis.GPUMapMode ??= Object.freeze({ READ: 1, WRITE: 2 });
}

/**
 * A device whose factories return labelled stubs, and whose encoders record
 * passes: `{ kind: "render" | "compute", label, colorViews, pipelines }`.
 *
 * @param {object} [options]
 * @param {object} [options.limits] the device's `limits`
 * @param {Iterable<string>} [options.features] the device's feature names
 */
export function recordingDevice(options = {}) {
  const created = [];
  const passes = [];
  const device = {
    features: new Set(options.features ?? []),
    limits: { ...(options.limits ?? {}) },
    lost: new Promise(() => {}),
    pushErrorScope() {},
    popErrorScope: async () => null,
  };
  const make = (kind) => (descriptor) => {
    const object = {
      kind,
      descriptor,
      label: descriptor?.label,
      format: descriptor?.format,
      destroy() {},
      createView(viewDescriptor) {
        return {
          kind: `${kind}View`,
          texture: object,
          label: viewDescriptor?.label ?? descriptor?.label,
          format: viewDescriptor?.format ?? descriptor?.format,
        };
      },
      getBindGroupLayout: () => ({ kind: "bindGroupLayout" }),
      getMappedRange: () => new ArrayBuffer(descriptor?.size ?? 16),
      unmap() {},
      mapAsync: async () => {},
    };
    created.push(object);
    return object;
  };
  const makePass = (kind, descriptor) => {
    const record = {
      kind,
      label: descriptor?.label,
      colorViews: (descriptor?.colorAttachments ?? []).map((a) => a?.view),
      pipelines: [],
      draws: 0,
      dispatches: 0,
    };
    passes.push(record);
    return {
      setPipeline(pipeline) {
        record.pipelines.push(pipeline);
      },
      setBindGroup() {},
      setVertexBuffer() {},
      setIndexBuffer() {},
      setViewport() {},
      setScissorRect() {},
      setStencilReference() {},
      setBlendConstant() {},
      draw() {
        record.draws++;
      },
      drawIndexed() {
        record.draws++;
      },
      dispatchWorkgroups() {
        record.dispatches++;
      },
      end() {},
    };
  };
  device.createBuffer = make("buffer");
  device.createTexture = make("texture");
  device.createSampler = make("sampler");
  device.createShaderModule = make("shaderModule");
  device.createBindGroupLayout = make("bindGroupLayout");
  device.createPipelineLayout = make("pipelineLayout");
  device.createComputePipeline = make("computePipeline");
  device.createRenderPipeline = make("renderPipeline");
  device.createBindGroup = make("bindGroup");
  device.createQuerySet = make("querySet");
  device.createCommandEncoder = (descriptor) => ({
    label: descriptor?.label,
    beginRenderPass: (d) => makePass("render", d),
    beginComputePass: (d) => makePass("compute", d),
    copyTextureToTexture() {},
    copyBufferToBuffer() {},
    clearBuffer() {},
    resolveQuerySet() {},
    finish: () => ({ kind: "commandBuffer" }),
  });
  device.queue = { writeBuffer() {}, writeTexture() {}, submit() {} };
  return { device, created, passes };
}
