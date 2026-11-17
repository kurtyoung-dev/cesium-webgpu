import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const directory = path.join(root, "packages/engine/Source/Renderer/WebGPU");
let serial = 0;

export async function loadCloudWorkSupport(mutations = []) {
  const applied = new Set();
  const { outputFiles } = await build({
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    stdin: {
      contents: [
        ...["WorkBudgets", "InputMemory", "MemoryUsage"].map(
          (name) =>
            `export * from "./packages/engine/Source/Renderer/WebGPU/WebGPUCloud${name}.ts";`,
        ),
        'export * from "./packages/engine/Source/Renderer/WebGPU/WebGPUDeferredResourceDestroy.ts";',
      ].join("\n"),
      resolveDir: root,
    },
    plugins: [
      {
        name: "current-cloud-work-subjects",
        setup(bundler) {
          bundler.onLoad(
            {
              filter: /WebGPUCloud(?:WorkBudgets|InputMemory|MemoryUsage)\.ts$/,
            },
            (args) => {
              let contents = fs
                .readFileSync(args.path, "utf8")
                .replace(/\r\n/g, "\n");
              for (const [index, mutation] of mutations.entries()) {
                if (path.basename(args.path) !== mutation.file) continue;
                assert.equal(
                  contents.split(mutation.before).length - 1,
                  1,
                  `${mutation.file}: unique production subject`,
                );
                contents = contents.replace(mutation.before, mutation.after);
                applied.add(index);
              }
              return { contents, loader: "ts", resolveDir: directory };
            },
          );
        },
      },
    ],
  });
  assert.equal(
    applied.size,
    mutations.length,
    "every mutant reaches a real loaded subject",
  );
  return import(
    `data:text/javascript;base64,${Buffer.from(outputFiles[0].text + "\n// " + serial++).toString("base64")}`
  );
}

export function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

export function deviceFixture() {
  const lost = deferred();
  return { device: { lost: lost.promise }, lost };
}

export function buffer(size = 4) {
  return {
    size,
    destroys: 0,
    fail: false,
    destroy() {
      if (this.fail) throw new Error("injected destroy failure");
      this.destroys++;
    },
  };
}

export function texture(options = {}) {
  return {
    ...buffer(),
    width: 8,
    height: 4,
    depthOrArrayLayers: 1,
    mipLevelCount: 1,
    sampleCount: 1,
    dimension: "2d",
    format: "rgba8unorm",
    ...options,
  };
}

export async function settle() {
  for (let step = 0; step < 8; step++) await Promise.resolve();
}

export function asynchronousRetirements(api) {
  const pending = [],
    attempts = [],
    callbackErrors = [];
  const retire = (resource, destroyed, failed) => {
    const gate = deferred();
    const attempt = {
      resource,
      destroyed,
      failed,
      returned: false,
      result: undefined,
    };
    attempts.push(attempt);
    api.scheduleCloudResourceDestroy(
      pending,
      resource,
      (success) => {
        assert.equal(
          attempt.returned,
          true,
          "native ACK runs after retirement returned",
        );
        attempt.result = success;
        if (success) destroyed();
        else failed?.();
      },
      false,
      () => callbackErrors.push("unexpected ACK exception"),
    );
    api.submitDeferredResourceDestroys(pending, {
      onSubmittedWorkDone: () => gate.promise,
    });
    attempt.returned = true;
    attempt.complete = async () => {
      gate.resolve();
      await settle();
      assert.deepEqual(callbackErrors, [], "native ACK callbacks do not throw");
      assert.notEqual(
        attempt.result,
        undefined,
        "actual native destruction acknowledged",
      );
      return attempt.result;
    };
  };
  return { attempts, retire };
}
