// TaskProcessorCompileOptionsSpec.mjs
// @purpose Pins what the two compile options of TaskProcessor.initWebAssemblyModule do on the main thread (no option: one download, no compile; compileOnMainThread: one download and one WebAssembly.compile; compileStreaming: one WebAssembly.compileStreaming of a fetch, through the module cache, falling back to the download when the stream fails and compiling that download only when compileOnMainThread is also set), and that each of the engine's own web assembly decoders (the KTX2 transcoder, the Draco loader, the Gaussian splat sorter and texture generator, the I3S decoder) downloads its binary once, compiles it once on the main thread, never streams, and posts the binary and the compiled module to its worker.
// @status ACTIVE
//
// HOW IT IS TESTED. The real TaskProcessor, Resource, RequestScheduler and
// decoder modules run in Node. Only the boundaries are stood in for, before
// the modules load: the page globals, XMLHttpRequest (each request is recorded
// and answered with an empty web assembly module on the next turn), fetch
// (recorded), the Worker constructor (answers an init message `true` and a task
// with its id) and WebAssembly.compile and WebAssembly.compileStreaming, which
// are counted. Each row starts with an empty module cache.
//
// Run: node --test packages/engine/Specs/Core/TaskProcessorCompileOptionsSpec.mjs

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { beforeEach } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const engineSource = path.resolve(here, "../../Source");

const baseUrl = "http://localhost/cesium/";
globalThis.CESIUM_BASE_URL = baseUrl;
globalThis.document = {
  location: { href: "http://localhost/" },
  createElement: () => ({ href: "", host: "localhost", protocol: "http:" }),
};
globalThis.window = { location: { href: "http://localhost/" } };

// An empty web assembly module: the magic number and version 1.
const WASM_BYTES = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
const wasmBuffer = () => new Uint8Array(WASM_BYTES).buffer;

const xhrLog = [];

/** Records what a request was sent with and answers it on the next turn. */
class StandInXMLHttpRequest {
  constructor() {
    this.responseType = "";
    this.withCredentials = false;
    this.status = 0;
    this.record = { headers: {} };
  }

  open(method, url) {
    Object.assign(this.record, { method, url });
  }

  overrideMimeType() {}

  setRequestHeader(key, value) {
    this.record.headers[key] = value;
  }

  getAllResponseHeaders() {
    return "content-type: application/wasm";
  }

  send() {
    this.record.responseType = this.responseType;
    xhrLog.push(this.record);
    setImmediate(() => {
      if (this.record.aborted === true) {
        return;
      }
      this.status = 200;
      this.response = wasmBuffer();
      this.onload?.();
    });
  }

  abort() {
    this.record.aborted = true;
  }
}
globalThis.XMLHttpRequest = StandInXMLHttpRequest;

const fetchLog = [];
globalThis.fetch = async (url) => {
  fetchLog.push(String(url));
  return { ok: true, status: 200, arrayBuffer: async () => wasmBuffer() };
};

// What the stand-in stream does when it is asked to compile.
const stream = { answer: "reject" };
const compileCalls = { compile: 0, compileStreaming: 0 };
const realCompile = WebAssembly.compile.bind(WebAssembly);
WebAssembly.compile = async (bytes) => {
  compileCalls.compile++;
  return realCompile(bytes);
};
WebAssembly.compileStreaming = async (source) => {
  compileCalls.compileStreaming++;
  await source;
  if (stream.answer === "reject") {
    throw new TypeError("the stand-in network serves no streaming response");
  }
  return realCompile(wasmBuffer());
};

// A worker that answers an init message `true` and a task with its id.
class StandInWorker {
  static created = [];

  constructor(url) {
    this.url = String(url);
    this.posted = [];
    this.listeners = { message: [], error: [], messageerror: [] };
    this.terminated = false;
    StandInWorker.created.push(this);
  }

  addEventListener(type, listener) {
    (this.listeners[type] ??= []).push(listener);
  }

  removeEventListener(type, listener) {
    const list = this.listeners[type] ?? [];
    const index = list.indexOf(listener);
    if (index !== -1) {
      list.splice(index, 1);
    }
  }

  postMessage(message, transfer) {
    this.posted.push({ message, transfer });
    const isInit = message.parameters?.webAssemblyConfig !== undefined;
    const data = { id: message.id, result: isInit ? true : message.id };
    setImmediate(() => {
      if (this.terminated) {
        return;
      }
      for (const listener of [...this.listeners.message]) {
        listener({ data });
      }
      this.onmessage?.({ data });
    });
  }

  terminate() {
    this.terminated = true;
  }
}
globalThis.Worker = StandInWorker;

const load = async (relative) =>
  (await import(pathToFileURL(path.join(engineSource, relative)).href)).default;

const TaskProcessor = await load("Core/TaskProcessor.js");

// Answer the transferable-array probe so it starts no worker of its own.
TaskProcessor._canTransferArrayBuffer = false;

beforeEach(() => {
  TaskProcessor._wasmModuleCache.clear();
  xhrLog.length = 0;
  fetchLog.length = 0;
  compileCalls.compile = 0;
  compileCalls.compileStreaming = 0;
  stream.answer = "reject";
  StandInWorker.created.length = 0;
});

/** The configuration the processor posted to its first worker. */
function postedInit() {
  const [worker] = StandInWorker.created;
  assert.ok(worker, "the processor started no worker");
  const init = worker.posted.find(
    (post) => post.message.parameters?.webAssemblyConfig !== undefined,
  );
  assert.ok(init, `${worker.url} was never configured`);
  return { worker, config: init.message.parameters.webAssemblyConfig };
}

/** What the main thread did for one binary, and what the worker was sent. */
function readMainThread(url) {
  const { worker, config } = postedInit();
  const cached = TaskProcessor._wasmModuleCache.get(url);
  return {
    worker: worker.url,
    downloads: xhrLog
      .filter((record) => record.url === url)
      .map((record) => `${record.method} ${record.responseType}`),
    streamedFetches: fetchLog.filter((fetched) => fetched === url).length,
    compileStreaming: compileCalls.compileStreaming,
    compile: compileCalls.compile,
    postedFile: config.wasmBinaryFile,
    postedBinary: config.wasmBinary instanceof ArrayBuffer,
    postedModule: config.wasmModule instanceof WebAssembly.Module,
    postedModuleIsCached:
      config.wasmModule !== undefined && config.wasmModule === cached,
    cached: cached instanceof WebAssembly.Module,
  };
}

// The class: what each combination of the two compile options does on the
// main thread, with the stream answering or failing, and with a module the
// cache already holds. `downloads` are the binary's requests through Resource,
// `streamedFetches` the fetches handed to WebAssembly.compileStreaming.
const DOWNLOAD = ["GET arraybuffer"];
const OPTION_ROWS = [
  {
    name: "no option",
    options: {},
    stream: "resolve",
    expect: {
      downloads: DOWNLOAD,
      streamedFetches: 0,
      compileStreaming: 0,
      compile: 0,
      postedBinary: true,
      postedModule: false,
      postedModuleIsCached: false,
      cached: false,
    },
  },
  {
    name: "compileOnMainThread",
    options: { compileOnMainThread: true },
    stream: "resolve",
    expect: {
      downloads: DOWNLOAD,
      streamedFetches: 0,
      compileStreaming: 0,
      compile: 1,
      postedBinary: true,
      postedModule: true,
      postedModuleIsCached: true,
      cached: true,
    },
  },
  {
    name: "compileStreaming, the stream compiles",
    options: { compileStreaming: true },
    stream: "resolve",
    expect: {
      downloads: [],
      streamedFetches: 1,
      compileStreaming: 1,
      compile: 0,
      postedBinary: false,
      postedModule: true,
      postedModuleIsCached: true,
      cached: true,
    },
  },
  {
    name: "compileStreaming, the stream fails",
    options: { compileStreaming: true },
    stream: "reject",
    expect: {
      downloads: DOWNLOAD,
      streamedFetches: 1,
      compileStreaming: 1,
      compile: 0,
      postedBinary: true,
      postedModule: false,
      postedModuleIsCached: false,
      cached: false,
    },
  },
  {
    name: "compileStreaming, the module is already cached",
    options: { compileStreaming: true },
    stream: "resolve",
    precached: true,
    expect: {
      downloads: [],
      streamedFetches: 0,
      compileStreaming: 0,
      compile: 0,
      postedBinary: false,
      postedModule: true,
      postedModuleIsCached: true,
      cached: true,
    },
  },
  {
    name: "both options, the stream compiles",
    options: { compileStreaming: true, compileOnMainThread: true },
    stream: "resolve",
    expect: {
      downloads: [],
      streamedFetches: 1,
      compileStreaming: 1,
      compile: 0,
      postedBinary: false,
      postedModule: true,
      postedModuleIsCached: true,
      cached: true,
    },
  },
  {
    name: "both options, the stream fails",
    options: { compileStreaming: true, compileOnMainThread: true },
    stream: "reject",
    expect: {
      downloads: DOWNLOAD,
      streamedFetches: 1,
      compileStreaming: 1,
      compile: 1,
      postedBinary: true,
      postedModule: true,
      postedModuleIsCached: true,
      cached: true,
    },
  },
];

// Each row has its own binary file, so no row reads another row's cache entry.
for (const [index, row] of OPTION_ROWS.entries()) {
  test(`initWebAssemblyModule with ${row.name}`, async () => {
    const file = `ThirdParty/compile-option-${index + 1}.wasm`;
    const url = `${baseUrl}${file}`;
    if (row.precached === true) {
      TaskProcessor._wasmModuleCache.set(url, await realCompile(wasmBuffer()));
    }
    stream.answer = row.stream;
    const processor = new TaskProcessor("decodeStandIn");
    try {
      // A rejected init is read as its error, so it fails on the assertion.
      const result = await processor
        .initWebAssemblyModule({ wasmBinaryFile: file, ...row.options })
        .catch((error) => `rejected ${error?.name}: ${error?.message}`);
      assert.equal(
        result,
        true,
        `${row.name}: the init resolves to the worker's answer`,
      );
      assert.deepEqual(
        readMainThread(url),
        {
          worker: `${baseUrl}Workers/decodeStandIn.js`,
          postedFile: url,
          ...row.expect,
        },
        `${row.name}: what the main thread did and what the worker was sent`,
      );
    } finally {
      processor.destroy();
    }
  });
}

async function until(predicate, what) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, `${what} did not happen within 5 s`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

// A polling holder answers undefined while its module is not ready and sets
// its ready flag once the worker has been configured.
async function pollUntilReady(holder, call) {
  assert.equal(call(), undefined, "the first call answers not ready");
  await until(
    () => holder._taskProcessorReady === true || holder._error !== undefined,
    "the holder's initialization",
  );
  return holder._taskProcessorReady === true && holder._error === undefined;
}

const i3sGeometry = {
  _dataProvider: {},
  _data: new ArrayBuffer(8),
  _parent: {
    _data: { obb: { center: [0, 0, 0] } },
    _inverseRotationMatrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
  },
};

// The class: every engine module that initializes a web assembly task
// processor. `file` is under packages/engine/Source; `use` makes the first call
// a page makes and resolves true once the decoder is ready.
const DECODERS = [
  {
    name: "KTX2Transcoder.transcode",
    file: "Core/KTX2Transcoder.js",
    binary: "ThirdParty/basis_transcoder.wasm",
    worker: "Workers/transcodeKTX2.js",
    async use(holder) {
      holder.transcode(new Uint8Array(4), {}).catch(() => {});
      return (await holder._readyPromise) === holder._transcodeTaskProcessor;
    },
  },
  {
    name: "DracoLoader.decodeBufferView",
    file: "Scene/DracoLoader.js",
    binary: "ThirdParty/draco_decoder.wasm",
    worker: "Workers/decodeDraco.js",
    use: (holder) =>
      pollUntilReady(holder, () =>
        holder.decodeBufferView({
          array: new Uint8Array(4),
          bufferView: {},
          compressedAttributes: {},
          dequantizeInShader: false,
        }),
      ),
  },
  {
    name: "GaussianSplatSorter.radixSortIndexes",
    file: "Scene/GaussianSplatSorter.js",
    binary: "ThirdParty/wasm_splats_bg.wasm",
    worker: "Workers/gaussianSplatSorter.js",
    use: (holder) =>
      pollUntilReady(holder, () =>
        holder.radixSortIndexes({
          primitive: {
            positions: new Float32Array(3),
            modelView: new Float32Array(16),
            count: 1,
          },
          sortType: "Index",
        }),
      ),
  },
  {
    name: "GaussianSplatTextureGenerator.generateFromAttributes",
    file: "Scene/GaussianSplatTextureGenerator.js",
    binary: "ThirdParty/wasm_splats_bg.wasm",
    worker: "Workers/gaussianSplatTextureGenerator.js",
    use: (holder) =>
      pollUntilReady(holder, () =>
        holder.generateFromAttributes({
          attributes: {
            positions: new Float32Array(3),
            scales: new Float32Array(3),
            rotations: new Float32Array(4),
            colors: new Uint8Array(4),
          },
          count: 1,
        }),
      ),
  },
  {
    name: "I3SDecoder.decode",
    file: "Scene/I3SDecoder.js",
    binary: "ThirdParty/draco_decoder.wasm",
    worker: "Workers/decodeI3S.js",
    async use(holder) {
      holder
        .decode(
          "https://i3s.test/layers/0/nodes/0/geometries/0",
          { ordering: [], featureAttributeOrder: [] },
          i3sGeometry,
        )
        .catch(() => {});
      return (await holder._promise) === holder._decodeTaskProcessor;
    },
  },
];

for (const row of DECODERS) {
  test(`${row.name}: downloads its binary once, compiles it once on the main thread, never streams, and posts both to its worker`, async () => {
    const holder = await load(row.file);
    const url = `${baseUrl}${row.binary}`;
    const ready = await row.use(holder);
    assert.deepEqual(
      { ready, ...readMainThread(url) },
      {
        ready: true,
        worker: `${baseUrl}${row.worker}`,
        downloads: DOWNLOAD,
        streamedFetches: 0,
        compileStreaming: 0,
        compile: 1,
        postedFile: url,
        postedBinary: true,
        postedModule: true,
        postedModuleIsCached: true,
        cached: true,
      },
      `${row.name}: what a page gets from the decoder`,
    );
  });
}

/** Engine source files that call initWebAssemblyModule, outside TaskProcessor. */
function engineCallers() {
  const callers = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "ThirdParty" && entry.name !== "Assets") {
          walk(full);
        }
      } else if (
        /\.(js|ts)$/.test(entry.name) &&
        !/\.d\.ts$/.test(entry.name)
      ) {
        if (
          /\.initWebAssemblyModule\s*\(/.test(fs.readFileSync(full, "utf8"))
        ) {
          callers.push(
            path.relative(engineSource, full).split(path.sep).join("/"),
          );
        }
      }
    }
  };
  walk(engineSource);
  return callers.sort();
}

test("the decoder table names every engine module that initializes a web assembly task processor", () => {
  assert.deepEqual(
    engineCallers(),
    [...new Set(DECODERS.map((row) => row.file))].sort(),
    "a module that calls initWebAssemblyModule needs a row in DECODERS",
  );
});
