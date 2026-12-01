// @purpose Loads installed cloud command subjects and executes real context methods for component tests.
// @status ACTIVE
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build, transformSync } from "esbuild";

function repositoryRoot(directory) {
  for (let candidate = directory; ; candidate = path.dirname(candidate)) {
    if (
      fs.existsSync(path.join(candidate, "CLAUDE.md")) &&
      fs.existsSync(
        path.join(candidate, "packages/engine/Source/Renderer/WebGPU"),
      )
    ) {
      return candidate;
    }
    assert.notEqual(
      path.dirname(candidate),
      candidate,
      "repository root exists",
    );
  }
}
export const root = repositoryRoot(
  path.dirname(fileURLToPath(import.meta.url)),
);
const gpu = path.join(root, "packages/engine/Source/Renderer/WebGPU");
const { constructRegex, pragmas } = await import(
  pathToFileURL(path.join(root, "scripts/build.js")).href
);
const overlayPath = process.env.CLOUD_COMMAND_TEST_OVERLAY;
const overlay = overlayPath
  ? JSON.parse(fs.readFileSync(overlayPath, "utf8"))
  : null;
if (overlay) assert.equal(overlay.schema, 1, "explicit staging overlay schema");
const overlayRoot = overlayPath
  ? path.dirname(path.resolve(overlayPath))
  : null;
const directory = overlay
  ? path.resolve(overlayRoot, overlay.sourceDirectory)
  : gpu;
const central = overlay?.centralIntegrationBases
  ? JSON.parse(
      fs.readFileSync(
        path.resolve(overlayRoot, overlay.centralIntegrationBases),
        "utf8",
      ),
    )
  : null;
export const sourceMode = overlay ? "explicit-staging-overlay" : "installed";
export const read = (p) => fs.readFileSync(p, "utf8").replace(/\r\n/g, "\n");
function productionText(file) {
  const raw = fs.readFileSync(file);
  let contents = raw.toString("utf8").replace(/\r\n/g, "\n");
  const subject = central?.subjects.find(
    (value) => path.resolve(root, value.path) === path.resolve(file),
  );
  if (subject) {
    const hash = crypto.createHash("sha256").update(raw).digest("hex");
    if (hash === subject.after.sha256) return contents;
    assert.equal(
      hash,
      subject.before.sha256,
      "explicit central overlay base identity",
    );
    for (const insertion of subject.insertions) {
      assert.equal(
        contents.split(insertion.after).length - 1,
        1,
        "unique current central overlay anchor",
      );
      contents = contents.replace(
        insertion.after,
        insertion.after + "\n" + insertion.lines.join("\n"),
      );
    }
    const after = Buffer.from(contents.replace(/\n/g, subject.eol));
    assert.equal(
      crypto.createHash("sha256").update(after).digest("hex"),
      subject.after.sha256,
      "explicit central overlay result identity",
    );
  }
  return contents;
}

let serial = 0;
export async function load({ release = false, mutations = [] } = {}) {
  for (const name of [
    "WebGPUCloudCommands.ts",
    "WebGPUCloudCommandLedger.ts",
  ]) {
    assert.ok(
      fs.existsSync(path.join(directory, name)),
      "Install the cloud engine companions before the ordinary test, or use the explicit staging runner.",
    );
  }
  const applied = new Set();
  const result = await build({
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    stdin: {
      resolveDir: directory,
      contents:
        'export * from "./WebGPUCloudCommands.ts"; export * from "./WebGPUCloudCommandLedger.ts";' +
        'export {createCloudFrameCounters,resetCloudFrameCounters,snapshotCloudObservability,CloudCpuStageAccumulator,CloudCpuStage} from "' +
        path.join(gpu, "WebGPUCloudObservability.ts").replaceAll("\\", "/") +
        '";',
    },
    plugins: [
      {
        name: "actual-installed-cloud-commands",
        setup(b) {
          b.onResolve(
            { filter: /^\.\/WebGPUCloudCommand(?:s|Ledger)\.js$/ },
            (args) => ({
              path: path.join(
                directory,
                path.basename(args.path, ".js") + ".ts",
              ),
            }),
          );
          b.onResolve(
            {
              filter:
                /^\.\/(?:WebGPUCloudObservability|webgpuTypeHelpers)\.js$/,
            },
            (args) => ({
              path: path.join(gpu, path.basename(args.path, ".js") + ".ts"),
            }),
          );
          b.onLoad({ filter: /\.[jt]s$/ }, (args) => {
            let contents = productionText(args.path);
            for (const [index, mutation] of mutations.entries()) {
              if (path.basename(args.path) === mutation.file) {
                assert.equal(
                  contents.split(mutation.before).length - 1,
                  1,
                  "unique production mutant subject",
                );
                contents = contents.replace(mutation.before, mutation.after);
                applied.add(index);
              }
            }
            if (release)
              contents = contents.replace(
                constructRegex("debug", pragmas.debug),
                "",
              );
            return {
              contents,
              loader: args.path.endsWith(".ts") ? "ts" : "js",
              resolveDir: path.dirname(args.path),
            };
          });
        },
      },
    ],
  });
  assert.equal(applied.size, mutations.length);
  return import(
    "data:text/javascript;base64," +
      Buffer.from(result.outputFiles[0].text + "\n// " + serial++).toString(
        "base64",
      )
  );
}
function method(source, name) {
  const at = source.search(
    new RegExp("^\\s*(?:private\\s+)?" + name + "\\s*\\(", "m"),
  );
  assert(at >= 0, "actual context method " + name);
  const begin = source.indexOf("{", at);
  let depth = 1,
    end = begin + 1;
  for (; depth && end < source.length; end++) {
    if (source[end] === "{") depth++;
    if (source[end] === "}") depth--;
  }
  assert.equal(depth, 0);
  return source.slice(at, end);
}
export function context(api, encoder, options = {}) {
  const source = productionText(path.join(gpu, "WebGPUContext.ts"));
  const names = [
    "enqueueAfterCommandEncoderSubmit",
    "_invokeCommandEncoderSubmitCallbacks",
    "_drainCommandEncoderSubmitCallbacks",
    "_drainAfterCommandEncoderSubmitCallbacks",
    "withComputePassTimestamps",
  ];
  const classSource =
    "class ActualContextSegment { _isDeviceUnavailable=false; _commandEncoderSubmitCallbacksDraining=false; _afterCommandEncoderSubmitCallbacks=new Map(); " +
    names.map((name) => method(source, name)).join("\n") +
    " } module.exports=ActualContextSegment;";
  const module = { exports: {} };
  vm.runInNewContext(
    transformSync(classSource, { loader: "ts", format: "cjs" }).code,
    { module },
  );
  const ActualContextSegment = module.exports;
  const value = new ActualContextSegment();
  value._currentCommandEncoder = encoder;
  value.resourceGeneration = options.generation ?? 1;
  value._cloudCache = { observability: api.createCloudFrameCounters() };
  value._performanceManager = options.profiling
    ? {
        withComputePassTimestamps(d) {
          return {
            ...d,
            timestampWrites: {
              querySet: "query",
              beginningOfPassWriteIndex: 2,
              endOfPassWriteIndex: 3,
            },
          };
        },
      }
    : null;
  api.beginCloudCommandFrame(value, options.frame ?? 1);
  return value;
}
export function nativeFixture(options = {}) {
  const trace = [];
  let pass = 0;
  const encoder = {
    beginComputePass(d) {
      pass++;
      trace.push(["begin", d]);
      if (options.beginFailure === pass) throw Error("begin marker failed");
      return {
        end() {
          trace.push(["end"]);
          if (options.endFailure === pass) throw Error("end marker failed");
        },
      };
    },
    copyTextureToTexture(...args) {
      trace.push(["texture", ...args]);
      if (options.textureFailure) throw Error("texture failed");
    },
    copyBufferToBuffer(...args) {
      trace.push(["buffer", ...args]);
      if (options.bufferFailure) throw Error("buffer failed");
    },
    clearBuffer(...args) {
      trace.push(["clear", ...args]);
      if (options.clearFailure) throw Error("clear failed");
    },
    finish() {
      trace.push(["finish"]);
      if (options.finishFailure) throw Error("finish failed");
      return "commands";
    },
  };
  const device = {
    queue: {
      submit(commands) {
        trace.push(["submit", commands]);
        if (options.submitFailure) throw Error("submit failed");
      },
      writeBuffer(...args) {
        trace.push(["write", ...args]);
        if (options.uploadFailure) throw Error("upload failed");
      },
    },
  };
  return { encoder, device, trace, options };
}
export const texture = (format = "rgba8unorm") => ({ texture: { format } });

export function frameAttemptHarness(api, { release = false } = {}) {
  // The cloud renderer's frame entrypoint lives in its bind-group companion.
  let source = productionText(path.join(gpu, "WebGPUCloudBindGroupFactory.ts"));
  if (release)
    source = source.replace(constructRegex("debug", pragmas.debug), "");
  const anchor = "export function beginCloudFrameAttempt(";
  assert.equal(
    source.split(anchor).length - 1,
    1,
    "one actual frame entrypoint",
  );
  const at = source.indexOf(anchor);
  let end = source.indexOf("{", at),
    depth = 1;
  while (++end < source.length && depth) {
    if (source[end] === "{") depth++;
    if (source[end] === "}") depth--;
  }
  assert.equal(depth, 0);
  const body =
    source.slice(at, end).replace("export ", "") +
    "\nmodule.exports=beginCloudFrameAttempt;";
  const calls = [],
    attempts = new WeakMap(),
    preparations = new WeakMap();
  const module = { exports: {} };
  vm.runInNewContext(
    transformSync(body, { loader: "ts", format: "cjs" }).code,
    {
      module,
      openCloudPreparationLeases: preparations,
      openCloudFrameAttempts: attempts,
      cloudFrameAttempts: new WeakSet(),
      cloudAttemptBrand: Symbol("actual frame attempt"),
      CloudCpuStageAccumulator: api.CloudCpuStageAccumulator,
      CloudCpuStage: api.CloudCpuStage,
      createCloudFrameCounters: api.createCloudFrameCounters,
      resetCloudFrameCounters: api.resetCloudFrameCounters,
      beginCloudCommandFrame(value, frame) {
        calls.push([value, frame]);
        api.beginCloudCommandFrame(value, frame);
      },
      ensureCloudCache(value) {
        return (value._cloudCache ??= {
          observability: api.createCloudFrameCounters(),
          cpuStages: new api.CloudCpuStageAccumulator(),
        });
      },
    },
  );
  return { begin: module.exports, calls, attempts, preparations };
}
