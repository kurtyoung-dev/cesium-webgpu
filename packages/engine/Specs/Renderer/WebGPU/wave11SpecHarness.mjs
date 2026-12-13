// Shared fake-GPU, TS/WGSL hook, Naga loader, and esbuild mutant harness for WebGPUWave11RealismAndPhysicsSpec.mjs.
// @purpose Keeps WebGPUWave11RealismAndPhysicsSpec.mjs strictly below 1,000 lines while providing in-memory esbuild mutant injection and fake WebGPU device capture.
// @status ACTIVE

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const repoRoot = path.resolve(__dirname, "../../../../..");
export const engineSourceDir = path.join(repoRoot, "packages/engine/Source");
export const coreSourceDir = path.join(repoRoot, "packages/core/Source");
const engineCorePrefix = path.join(engineSourceDir, "Core") + path.sep;

export function resolveEnginePath(relPath) {
  const enginePath = path.join(engineSourceDir, relPath);
  if (existsSync(enginePath)) {
    return enginePath;
  }
  if (relPath.startsWith("Core/")) {
    const corePath = path.join(coreSourceDir, relPath.slice("Core/".length));
    if (existsSync(corePath)) {
      return corePath;
    }
  }
  return enginePath;
}

function resolveCoreFallback(absJsPath) {
  if (!absJsPath.startsWith(engineCorePrefix)) {
    return null;
  }
  const rel = absJsPath.slice(engineCorePrefix.length);
  const coreCandidate = path.join(coreSourceDir, rel);
  if (existsSync(coreCandidate)) {
    return coreCandidate;
  }
  if (coreCandidate.endsWith(".js")) {
    const coreTs = `${coreCandidate.slice(0, -3)}.ts`;
    if (existsSync(coreTs)) {
      return coreTs;
    }
  }
  return null;
}

globalThis.GPUMapMode ??= { READ: 1, WRITE: 2 };
globalThis.GPUBufferUsage ??= {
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
};
globalThis.GPUTextureUsage ??= {
  COPY_SRC: 1,
  COPY_DST: 2,
  TEXTURE_BINDING: 4,
  STORAGE_BINDING: 8,
  RENDER_ATTACHMENT: 16,
  TRANSIENT_ATTACHMENT: 32,
};
globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
globalThis.GPUColorWrite ??= { RED: 1, GREEN: 2, BLUE: 4, ALPHA: 8, ALL: 15 };

let hooksRegistered = false;
export function ensureWave11HooksRegistered() {
  if (hooksRegistered) {
    return;
  }
  hooksRegistered = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      try {
        return nextResolve(specifier, context);
      } catch (err) {
        if (
          err?.code === "ERR_MODULE_NOT_FOUND" &&
          specifier.endsWith(".js") &&
          context.parentURL?.startsWith("file:")
        ) {
          const tsCandidate = new URL(
            `${specifier.slice(0, -3)}.ts`,
            context.parentURL,
          );
          if (existsSync(fileURLToPath(tsCandidate))) {
            return { url: tsCandidate.href, shortCircuit: true };
          }
          const coreFallback = resolveCoreFallback(
            fileURLToPath(new URL(specifier, context.parentURL)),
          );
          if (coreFallback) {
            return {
              url: pathToFileURL(coreFallback).href,
              shortCircuit: true,
            };
          }
          if (specifier.includes("/Shaders/")) {
            const wgslCandidate = new URL(
              `${specifier.slice(0, -3)}.wgsl`,
              context.parentURL,
            );
            if (existsSync(fileURLToPath(wgslCandidate))) {
              const raw = readFileSync(fileURLToPath(wgslCandidate), "utf8");
              return {
                url: `data:text/javascript,export default ${JSON.stringify(raw)};`,
                shortCircuit: true,
              };
            }
            const glslCandidate = new URL(
              `${specifier.slice(0, -3)}.glsl`,
              context.parentURL,
            );
            if (existsSync(fileURLToPath(glslCandidate))) {
              const raw = readFileSync(fileURLToPath(glslCandidate), "utf8");
              return {
                url: `data:text/javascript,export default ${JSON.stringify(raw)};`,
                shortCircuit: true,
              };
            }
          }
        }
        throw err;
      }
    },
  });
}

export async function importMutatedModule(relPath, filterRegex, mutateFn) {
  const entry = resolveEnginePath(relPath);
  const res = await build({
    entryPoints: [entry],
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
    plugins: [
      {
        name: "wave11-mutant",
        setup(api) {
          api.onResolve({ filter: /\.js$/ }, (args) => {
            if (!args.resolveDir) {
              return null;
            }
            const tsPath = path.resolve(
              args.resolveDir,
              `${args.path.slice(0, -3)}.ts`,
            );
            if (existsSync(tsPath)) {
              return { path: tsPath };
            }
            const wgslPath = path.resolve(
              args.resolveDir,
              `${args.path.slice(0, -3)}.wgsl`,
            );
            if (existsSync(wgslPath)) {
              return { path: wgslPath, namespace: "wgsl-text" };
            }
            const absJs = path.resolve(args.resolveDir, args.path);
            if (!existsSync(absJs)) {
              const corePath = resolveCoreFallback(absJs);
              if (corePath) {
                return { path: corePath };
              }
            }
            return null;
          });
          api.onLoad({ filter: /.*/, namespace: "wgsl-text" }, (args) => ({
            contents: `export default ${JSON.stringify(readFileSync(args.path, "utf8"))};`,
            loader: "js",
          }));
          api.onLoad({ filter: filterRegex }, (args) => {
            const orig = readFileSync(args.path, "utf8").replace(/\r\n/g, "\n");
            const next = mutateFn(orig);
            assert.notEqual(
              next,
              orig,
              `Mutant anchor did not match in ${args.path}`,
            );
            return {
              contents: next,
              loader: args.path.endsWith(".ts") ? "ts" : "js",
            };
          });
        },
      },
    ],
  });
  const encoded = Buffer.from(res.outputFiles[0].text, "utf8").toString(
    "base64",
  );
  return import(`data:text/javascript;base64,${encoded}`);
}

export async function importEngine(relPath) {
  return import(pathToFileURL(resolveEnginePath(relPath)).href);
}

export async function importBundledTs(relPath) {
  const entry = resolveEnginePath(relPath);
  const res = await build({
    entryPoints: [entry],
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
    plugins: [
      {
        name: "wave11-ts-js-resolver",
        setup(api) {
          api.onResolve({ filter: /\.js$/ }, (args) => {
            if (!args.resolveDir) {
              return null;
            }
            const tsPath = path.resolve(
              args.resolveDir,
              `${args.path.slice(0, -3)}.ts`,
            );
            if (existsSync(tsPath)) {
              return { path: tsPath };
            }
            const wgslPath = path.resolve(
              args.resolveDir,
              `${args.path.slice(0, -3)}.wgsl`,
            );
            if (existsSync(wgslPath)) {
              return { path: wgslPath, namespace: "wgsl-text" };
            }
            const absJs = path.resolve(args.resolveDir, args.path);
            if (!existsSync(absJs)) {
              const corePath = resolveCoreFallback(absJs);
              if (corePath) {
                return { path: corePath };
              }
            }
            return null;
          });
          api.onLoad({ filter: /.*/, namespace: "wgsl-text" }, (args) => ({
            contents: `export default ${JSON.stringify(readFileSync(args.path, "utf8"))};`,
            loader: "js",
          }));
        },
      },
    ],
  });
  const encoded = Buffer.from(res.outputFiles[0].text, "utf8").toString(
    "base64",
  );
  return import(`data:text/javascript;base64,${encoded}`);
}

export async function loadNagaAndPreprocess() {
  const nagaDir = path.join(repoRoot, "Tools/shader-pipeline/naga-wasm-tools");
  const naga = await import(
    pathToFileURL(path.join(nagaDir, "naga_wasm_tools.js")).href
  );
  await naga.default({
    module_or_path: readFileSync(path.join(nagaDir, "naga_wasm_tools_bg.wasm")),
  });
  const variant = await import(
    pathToFileURL(
      path.join(repoRoot, "Tools/visual-regression/lib/wgsl-variant.mjs"),
    ).href
  );
  return { naga, ...variant };
}

export function createFakeGpuDevice() {
  const bgls = [];
  const pipelines = [];
  const computePasses = [];
  const renderPasses = [];
  const textures = [];
  const buffers = [];
  const writes = [];
  const bufferUploads = new Map();
  const device = {
    features: new Set(["shader-f16", "depth32float-stencil8"]),
    limits: { maxSampledTexturesPerShaderStage: 16 },
    createBindGroupLayout(desc) {
      const bgl = { label: desc.label, entries: desc.entries };
      bgls.push(bgl);
      return bgl;
    },
    createPipelineLayout(desc) {
      return { bindGroupLayouts: desc.bindGroupLayouts };
    },
    createShaderModule(desc) {
      return { label: desc.label, code: desc.code };
    },
    createComputePipeline(desc) {
      const p = { kind: "compute", label: desc.label, desc };
      pipelines.push(p);
      return p;
    },
    createRenderPipeline(desc) {
      const p = { kind: "render", label: desc.label, desc };
      pipelines.push(p);
      return p;
    },
    createTexture(desc) {
      const t = {
        label: desc.label,
        size: desc.size,
        format: desc.format,
        usage: desc.usage,
        destroyed: false,
        createView() {
          return { texture: t };
        },
        destroy() {
          t.destroyed = true;
        },
      };
      textures.push(t);
      return t;
    },
    createBuffer(desc) {
      const b = {
        label: desc.label,
        size: desc.size,
        usage: desc.usage,
        destroyed: false,
        destroy() {
          b.destroyed = true;
        },
      };
      buffers.push(b);
      return b;
    },
    createSampler() {
      return { kind: "sampler" };
    },
    createBindGroup(desc) {
      return { layout: desc.layout, entries: desc.entries };
    },
    createCommandEncoder() {
      const passes = [];
      return {
        beginComputePass(desc) {
          const cp = { label: desc?.label, dispatches: [], ended: false };
          computePasses.push(cp);
          passes.push(cp);
          return {
            setPipeline() {},
            setBindGroup() {},
            dispatchWorkgroups(x, y, z) {
              cp.dispatches.push([x, y, z]);
            },
            end() {
              cp.ended = true;
            },
          };
        },
        beginRenderPass(desc) {
          const rp = { label: desc?.label, draws: 0 };
          renderPasses.push(rp);
          passes.push(rp);
          return {
            setPipeline() {},
            setBindGroup() {},
            draw(v) {
              rp.draws += v;
            },
            end() {},
          };
        },
        finish() {
          return { passes };
        },
      };
    },
    queue: {
      writeBuffer(buf, byteOffset, data) {
        if (byteOffset < 0) {
          return;
        }
        writes.push(data.byteLength);
        bufferUploads.set(
          buf.label,
          new Float32Array(
            data.buffer,
            data.byteOffset,
            Math.floor(data.byteLength / 4),
          ).slice(),
        );
      },
      writeTexture() {},
      submit() {},
    },
  };
  return {
    device,
    bgls,
    pipelines,
    computePasses,
    renderPasses,
    textures,
    buffers,
    writes,
    bufferUploads,
  };
}
