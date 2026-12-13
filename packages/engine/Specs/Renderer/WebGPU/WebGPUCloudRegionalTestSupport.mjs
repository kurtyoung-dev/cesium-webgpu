// WebGPUCloudRegionalTestSupport.mjs — shared Node ESM TS/WGSL loader hooks, esbuild runtime mutant compiler, and fake WebGPU device harness for Wave 10 regional cloud specs.

import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build as esbuildBuild } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const engineSourceRoot = path.resolve(__dirname, "../../../Source");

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

let hooksInstalled = false;
export function installEngineTsWgslHooks() {
  if (hooksInstalled) {
    return;
  }
  hooksInstalled = true;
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
          if (fs.existsSync(fileURLToPath(tsCandidate))) {
            return { url: tsCandidate.href, shortCircuit: true };
          }
          if (specifier.includes("/Shaders/")) {
            const wgslCandidate = new URL(
              `${specifier.slice(0, -3)}.wgsl`,
              context.parentURL,
            );
            if (fs.existsSync(fileURLToPath(wgslCandidate))) {
              const raw = fs.readFileSync(fileURLToPath(wgslCandidate), "utf8");
              return {
                url: `data:text/javascript;base64,${Buffer.from(`export default ${JSON.stringify(raw)};`, "utf8").toString("base64")}`,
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

installEngineTsWgslHooks();

export const readLf = (relPath) =>
  fs
    .readFileSync(path.join(engineSourceRoot, relPath), "utf8")
    .replace(/\r\n/g, "\n");

let mutantSerial = 0;
export async function importMutatedModule(entryRelPath, targetRegex, mutateFn) {
  const entryAbs = path.join(engineSourceRoot, entryRelPath);
  const result = await esbuildBuild({
    entryPoints: [entryAbs],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    target: "es2022",
    plugins: [
      {
        name: "ts-js-bridge-and-mutant",
        setup(b) {
          b.onResolve({ filter: /^\..*\.js$/ }, (args) => {
            const candidateTs = path.resolve(
              args.resolveDir,
              args.path.replace(/\.js$/, ".ts"),
            );
            if (fs.existsSync(candidateTs)) {
              return { path: candidateTs };
            }
            return null;
          });
          b.onLoad({ filter: targetRegex }, (args) => {
            const raw = fs
              .readFileSync(args.path, "utf8")
              .replace(/\r\n/g, "\n");
            const mutated = mutateFn(raw);
            assert.notEqual(
              mutated,
              raw,
              `Mutant anchor did not match in ${args.path}`,
            );
            return {
              contents: mutated,
              loader: args.path.endsWith(".ts") ? "ts" : "js",
            };
          });
        },
      },
    ],
  });
  const code = `${result.outputFiles[0].text}\n// coupling-mutant-${++mutantSerial}`;
  return import(
    `data:text/javascript;base64,${Buffer.from(code, "utf8").toString("base64")}`
  );
}

export function createFakeGpuDevice() {
  const bufferWrites = [];
  const bindGroups = [];
  const noop = () => {};
  const device = {
    limits: {},
    features: new Set(),
    createBuffer: (desc) => ({
      label: desc.label,
      size: desc.size,
      destroy: noop,
    }),
    createTexture: (desc) => ({
      label: desc.label,
      size: desc.size,
      format: desc.format,
      dimension: desc.dimension ?? "2d",
      createView: (vDesc) => ({ label: desc.label, viewDesc: vDesc }),
      destroy: noop,
    }),
    createSampler: (desc) => ({ ...desc }),
    createBindGroupLayout: (desc) => ({
      label: desc.label,
      entries: desc.entries,
    }),
    createPipelineLayout: (desc) => ({
      label: desc.label,
      bindGroupLayouts: desc.bindGroupLayouts,
    }),
    createShaderModule: (desc) => ({ label: desc.label, code: desc.code }),
    createComputePipeline: (desc) => ({
      label: desc.label,
      compute: desc.compute,
    }),
    createRenderPipeline: (desc) => ({ label: desc.label }),
    createBindGroup(desc) {
      const bg = { id: bindGroups.length + 1, ...desc };
      bindGroups.push(bg);
      return bg;
    },
    createCommandEncoder: () => ({
      beginComputePass: () => ({
        setPipeline: noop,
        setBindGroup: noop,
        dispatchWorkgroups: noop,
        end: noop,
      }),
      finish: () => ({}),
    }),
    queue: {
      writeBuffer(buffer, offset, data) {
        const view =
          data instanceof Float32Array
            ? new Float32Array(data)
            : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        bufferWrites.push({ buffer, offset, snapshot: view });
      },
      writeTexture: noop,
      submit: noop,
    },
  };
  return { device, bufferWrites, bindGroups };
}
