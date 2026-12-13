// core-resource-default-config.spec.mjs
// @purpose Pins that a page that sets nothing loads through Resource and starts its web assembly workers exactly as main does (XMLHttpRequest with main's method, headers, credentials, response type and outcome for every request kind; the image-bitmap path resolving undefined when decode yields nothing; worker configuration posted with main's three keys and no main-thread compile; one worker per processor; destroy leaving in-flight tasks to the worker), that each new behaviour (the fetch transport and its priority hint, the main-thread compile, the streaming compile, the worker pool) is reachable through its named switch whose default is off, that the Resource split keeps every static and prototype member of main, and that every export of the batch's modules has a reading or a stated reason.
// @status ACTIVE
//
// HOW IT IS TESTED. The real Resource, RequestScheduler and TaskProcessor run
// in Node. Only the boundaries are stood in for, before the modules load:
// XMLHttpRequest (each request is recorded and answered 200 on the next turn),
// fetch (recorded, answered 200), and Worker (records each posted message and
// answers an init message). A row runs once with no option, once with the
// option set to false where it has one, and once with the option on.
//
// Behaviour other specs already run is named, not repeated:
//   - XMLHttpRequest response handling of every response type, retries, the
//     data uri decoder and the image element path: the Karma suite
//     packages/engine/Specs/Core/ResourceSpec.js.
//   - "every recorded request reads api 'xhr'" under the offline policy:
//     Tools/visual-regression/spec-offline-isolation.spec.mjs, test "release
//     strips the argument checks, so a transport spy is what keeps the ledger
//     empty" (key test-offline-policy).
//   - A cancelled download of a web assembly module is started again:
//     Tools/visual-regression/wasm-module-cancelled-download.spec.mjs.
//   - Worker start, task listeners and failure handling of TaskProcessor:
//     the Karma suite packages/engine/Specs/Core/TaskProcessorSpec.js.
//
// Run: node --test Tools/visual-regression/core-resource-default-config.spec.mjs

import assert from "node:assert/strict";
import path from "node:path";
import test, { afterEach } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { registerExportCompleteness } from "./lib/export-completeness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const engineCore = path.resolve(here, "../../packages/engine/Source/Core");

globalThis.CESIUM_BASE_URL = "http://localhost/cesium/";
globalThis.document = {
  location: { href: "http://localhost/" },
  createElement: () => ({ href: "", host: "localhost", protocol: "http:" }),
};
globalThis.window = { location: { href: "http://localhost/" } };

// An empty web assembly module: the magic number and version 1.
const WASM_BYTES = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];

const xhrLog = [];
const network = { status: 200 };

/** Records what a request was sent with and answers it on the next turn. */
class StandInXMLHttpRequest {
  constructor() {
    this.responseType = "";
    this.withCredentials = false;
    this.status = 0;
    this.record = { headers: {} };
  }

  open(method, url, async) {
    Object.assign(this.record, { method, url, async });
  }

  overrideMimeType(mimeType) {
    this.record.overrideMimeType = mimeType;
  }

  setRequestHeader(key, value) {
    this.record.headers[key] = value;
  }

  getAllResponseHeaders() {
    return "content-type: text/plain\r\nx-answer: 1";
  }

  send(data) {
    Object.assign(this.record, {
      data,
      responseType: this.responseType,
      withCredentials: this.withCredentials,
    });
    xhrLog.push(this.record);
    const url = this.record.url;
    setImmediate(() => {
      if (this.record.aborted === true) {
        return;
      }
      this.status = network.status;
      this.response = answerFor(url, this.responseType);
      this.onload?.();
    });
  }

  abort() {
    this.record.aborted = true;
  }
}

function answerFor(url, responseType) {
  if (url.endsWith(".wasm")) {
    return new Uint8Array(WASM_BYTES).buffer;
  }
  switch (responseType) {
    case "arraybuffer":
      return new ArrayBuffer(4);
    case "blob":
      return new Blob(["blob"]);
    case "document":
      return { documentFor: url };
    case "json":
      return { answer: 1 };
    default:
      return '{"answer":1}';
  }
}

const fetchLog = [];
async function standInFetch(url, init) {
  fetchLog.push({ url: String(url), init });
  const headers = new Map([
    ["content-type", "text/plain"],
    ["x-answer", "1"],
  ]);
  return {
    status: network.status,
    ok: network.status >= 200 && network.status < 300,
    headers,
    arrayBuffer: async () => new ArrayBuffer(4),
    blob: async () => new Blob(["blob"]),
    text: async () => '{"answer":1}',
    json: async () => ({ answer: 1 }),
  };
}

globalThis.XMLHttpRequest = StandInXMLHttpRequest;
globalThis.fetch = standInFetch;

// A worker that answers an init message `true` and a task with its id; a
// worker made with `silent` never answers a task.
class StandInWorker {
  static created = [];
  static silent = false;

  constructor(url) {
    this.url = String(url);
    this.posted = [];
    this.listeners = { message: [], error: [], messageerror: [] };
    this.terminated = false;
    this.silent = StandInWorker.silent;
    StandInWorker.created.push(this);
  }

  addEventListener(type, listener) {
    this.listeners[type].push(listener);
  }

  removeEventListener(type, listener) {
    const list = this.listeners[type];
    const index = list.indexOf(listener);
    if (index !== -1) {
      list.splice(index, 1);
    }
  }

  postMessage(message, transfer) {
    if (message.parameters?.unclonable === true) {
      const error = new Error("the stand-in could not clone the message");
      error.name = "DataCloneError";
      throw error;
    }
    // `value` is read when the message is posted, as a real post clones it.
    this.posted.push({ message, transfer, value: message.parameters?.value });
    const isInit = message.parameters?.webAssemblyConfig !== undefined;
    if (this.silent && !isInit) {
      return;
    }
    const data =
      message.parameters?.fail === true
        ? {
            id: message.id,
            error: { name: "RuntimeError", message: "stand-in failure" },
          }
        : { id: message.id, result: isInit ? true : message.id };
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

const load = async (file) =>
  import(pathToFileURL(path.join(engineCore, file)).href);

const resourceModule = await load("Resource.js");
const helpersModule = await load("ResourceHelpers.js");
const transportModule = await load("ResourceFetchTransport.js");
const taskProcessorModule = await load("TaskProcessor.js");
const Resource = resourceModule.default;
const TaskProcessor = taskProcessorModule.default;
const { default: Request } = await load("Request.js");
const { default: RequestErrorEvent } = await load("RequestErrorEvent.js");
const { default: TrustedServers } = await load("TrustedServers.js");
const { default: defer } = await load("defer.js");

TaskProcessor._canTransferArrayBuffer = false;

afterEach(() => {
  Resource.useFetchTransport = false;
  network.status = 200;
});

function describeValue(value) {
  if (value instanceof ArrayBuffer) {
    return `ArrayBuffer(${value.byteLength})`;
  }
  if (value instanceof Blob) {
    return `Blob(${value.size})`;
  }
  if (value instanceof RequestErrorEvent) {
    return `RequestErrorEvent(${value.statusCode})`;
  }
  return JSON.stringify(value);
}

async function settle(promise) {
  try {
    return `resolved ${describeValue(await promise)}`;
  } catch (error) {
    return `rejected ${describeValue(error)}`;
  }
}

/** Runs one load and returns what was sent and how it ended. */
async function runLoad(row, transport) {
  if (transport !== undefined) {
    Resource.useFetchTransport = transport;
  }
  xhrLog.length = 0;
  fetchLog.length = 0;
  Resource.resetTransportTelemetry();
  network.status = row.status ?? 200;
  const outcome = await settle(row.run());
  return {
    outcome,
    xhr: xhrLog.map((r) => ({ ...r })),
    fetch: fetchLog.map(({ url, init }) => ({
      url,
      method: init.method,
      credentials: init.credentials,
      headers: init.headers,
      body: init.body,
      priority: init.priority,
      signal: init.signal instanceof AbortSignal,
    })),
    telemetry: Resource.getTransportTelemetry(),
  };
}

const URL_A = "http://localhost/data/a.bin";
const TRUSTED = "http://trusted.invalid:8443/data/t.bin";
TrustedServers.add("trusted.invalid", 8443);

// What main's XMLHttpRequest loader (Resource.js `_Implementations.loadWithXhr`)
// sends, by request kind.
const xhrSent = (method, responseType, extra = {}) => ({
  headers: {},
  method,
  url: URL_A,
  async: true,
  data: undefined,
  responseType,
  withCredentials: false,
  ...extra,
});

const LOADS = [
  {
    name: "fetchArrayBuffer",
    run: () => new Resource(URL_A).fetchArrayBuffer(),
    xhr: xhrSent("GET", "arraybuffer"),
    outcome: "resolved ArrayBuffer(4)",
    fetchOn: { method: "GET", credentials: "same-origin" },
  },
  {
    name: "fetchBlob",
    run: () => new Resource(URL_A).fetchBlob(),
    xhr: xhrSent("GET", "blob"),
    outcome: "resolved Blob(4)",
    fetchOn: { method: "GET", credentials: "same-origin" },
  },
  {
    name: "fetchText",
    run: () => new Resource(URL_A).fetchText(),
    xhr: xhrSent("GET", "text"),
    outcome: 'resolved "{\\"answer\\":1}"',
    fetchOn: { method: "GET", credentials: "same-origin" },
  },
  {
    name: "fetchJson",
    run: () => new Resource(URL_A).fetchJson(),
    xhr: xhrSent("GET", "text", {
      headers: { Accept: "application/json,*/*;q=0.01" },
    }),
    outcome: 'resolved {"answer":1}',
    fetchOn: {
      method: "GET",
      credentials: "same-origin",
      headers: { Accept: "application/json,*/*;q=0.01" },
    },
  },
  {
    name: "fetchXML (stays on XMLHttpRequest with the option on)",
    run: () => new Resource(URL_A).fetchXML(),
    xhr: xhrSent("GET", "document", { overrideMimeType: "text/xml" }),
    outcome: `resolved {"documentFor":"${URL_A}"}`,
    fetchOn: null,
  },
  {
    name: "static Resource.fetch with headers",
    run: () =>
      Resource.fetch({
        url: URL_A,
        responseType: "arraybuffer",
        headers: { "X-Asked": "1" },
      }),
    xhr: xhrSent("GET", "arraybuffer", { headers: { "X-Asked": "1" } }),
    outcome: "resolved ArrayBuffer(4)",
    fetchOn: {
      method: "GET",
      credentials: "same-origin",
      headers: { "X-Asked": "1" },
    },
  },
  {
    name: "a trusted server",
    run: () => new Resource(TRUSTED).fetchArrayBuffer(),
    xhr: xhrSent("GET", "arraybuffer", { url: TRUSTED, withCredentials: true }),
    outcome: "resolved ArrayBuffer(4)",
    fetchOn: { method: "GET", credentials: "include" },
  },
  {
    name: "post",
    run: () => new Resource(URL_A).post("payload"),
    xhr: xhrSent("POST", "", { data: "payload" }),
    outcome: 'resolved "{\\"answer\\":1}"',
    fetchOn: { method: "POST", credentials: "same-origin", body: "payload" },
  },
  {
    name: "put",
    run: () => new Resource(URL_A).put("payload"),
    xhr: xhrSent("PUT", "", { data: "payload" }),
    outcome: 'resolved "{\\"answer\\":1}"',
    fetchOn: { method: "PUT", credentials: "same-origin", body: "payload" },
  },
  {
    name: "patch",
    run: () => new Resource(URL_A).patch("payload"),
    xhr: xhrSent("PATCH", "", { data: "payload" }),
    outcome: 'resolved "{\\"answer\\":1}"',
    fetchOn: { method: "PATCH", credentials: "same-origin", body: "payload" },
  },
  {
    name: "delete",
    run: () => new Resource(URL_A).delete(),
    xhr: xhrSent("DELETE", ""),
    outcome: 'resolved "{\\"answer\\":1}"',
    fetchOn: { method: "DELETE", credentials: "same-origin" },
  },
  {
    name: "head",
    run: () => new Resource(URL_A).head(),
    xhr: xhrSent("HEAD", ""),
    outcome: 'resolved {"content-type":"text/plain","x-answer":"1"}',
    fetchOn: { method: "HEAD", credentials: "same-origin" },
  },
  {
    name: "options",
    run: () => new Resource(URL_A).options(),
    xhr: xhrSent("OPTIONS", ""),
    outcome: 'resolved {"content-type":"text/plain","x-answer":"1"}',
    fetchOn: { method: "OPTIONS", credentials: "same-origin" },
  },
  {
    name: "a 404",
    status: 404,
    run: () => new Resource(URL_A).fetchArrayBuffer(),
    xhr: xhrSent("GET", "arraybuffer"),
    outcome: "rejected RequestErrorEvent(404)",
    fetchOn: { method: "GET", credentials: "same-origin" },
  },
  {
    name: "a data uri (neither transport)",
    run: () => new Resource("data:text/plain,hello").fetchText(),
    xhr: null,
    outcome: 'resolved "hello"',
    fetchOn: null,
    noRequest: true,
  },
];

const ZERO_TELEMETRY = {
  fetchRequests: 0,
  xhrFallbackRequests: 0,
  abortedFetchRequests: 0,
  lowPriorityFetchRequests: 0,
  highPriorityFetchRequests: 0,
};

test('switch "Resource.useFetchTransport": a page that sets nothing reads false, and only true turns it on', () => {
  assert.equal(Resource.useFetchTransport, false, "a page that sets nothing");
  for (const value of [1, "true", {}, undefined, false]) {
    Resource.useFetchTransport = value;
    assert.equal(
      Resource.useFetchTransport,
      false,
      `the option set to ${JSON.stringify(value)} must leave it off`,
    );
  }
  Resource.useFetchTransport = true;
  assert.equal(Resource.useFetchTransport, true, "the option on");
});

for (const row of LOADS) {
  test(`call site "${row.name}": a page that sets nothing sends it as main does, by XMLHttpRequest`, async () => {
    for (const [label, transport] of [
      ["a page that sets nothing", undefined],
      ["the option set to false", false],
    ]) {
      const read = await runLoad(row, transport);
      assert.deepEqual(read.fetch, [], `${row.name}, ${label}: no fetch`);
      assert.deepEqual(
        read.xhr,
        row.xhr === null ? [] : [row.xhr],
        `${row.name}, ${label}: what XMLHttpRequest is sent`,
      );
      assert.equal(read.outcome, row.outcome, `${row.name}, ${label}: outcome`);
      assert.deepEqual(
        read.telemetry,
        ZERO_TELEMETRY,
        `${row.name}, ${label}: every transport counter stays 0`,
      );
    }
    const on = await runLoad(row, true);
    if (row.fetchOn === null) {
      assert.deepEqual(on.fetch, [], `${row.name}, the option on: no fetch`);
      assert.equal(
        on.xhr.length,
        row.xhr === null ? 0 : 1,
        `${row.name}, the option on: XMLHttpRequest`,
      );
    } else {
      assert.deepEqual(on.xhr, [], `${row.name}, the option on: no XHR`);
      assert.deepEqual(
        on.fetch,
        [
          {
            url: row.xhr.url,
            headers: undefined,
            body: undefined,
            priority: undefined,
            signal: true,
            ...row.fetchOn,
          },
        ],
        `${row.name}, the option on: what fetch is sent`,
      );
      assert.equal(on.outcome, row.outcome, `${row.name}, the option on`);
    }
  });
}

test('switch "fetch priority hint": a page that sets nothing sends no fetch, so no hint; the option on hints a far throttled request "low"', async () => {
  const transport = transportModule;
  const far = new Request({ throttle: true, priority: 30000 });
  const near = new Request({ throttle: true, priority: 100 });
  const sent = [];
  for (const [request, explicit] of [
    [far, undefined],
    [near, undefined],
    [near, "high"],
  ]) {
    fetchLog.length = 0;
    transport.withRequestTransportContext(request, explicit, () =>
      transport.loadWithFetchTransportIfPossible(
        URL_A,
        "arraybuffer",
        "GET",
        undefined,
        {},
        defer(),
        undefined,
      ),
    );
    sent.push(fetchLog[0]?.init.priority ?? "none");
  }
  Resource.resetTransportTelemetry();
  assert.deepEqual(sent, ["low", "none", "high"]);
  // The same far throttled request on a page that sets nothing: the loader
  // runs in the request's transport context and sends XMLHttpRequest only.
  Resource.useFetchTransport = false;
  fetchLog.length = 0;
  xhrLog.length = 0;
  const deferred = defer();
  transport.withRequestTransportContext(far, undefined, () =>
    Resource._Implementations.loadWithXhr(
      URL_A,
      "arraybuffer",
      "GET",
      undefined,
      {},
      deferred,
      undefined,
    ),
  );
  assert.equal(describeValue(await deferred.promise), "ArrayBuffer(4)");
  assert.deepEqual(
    { fetch: fetchLog.length, xhr: xhrLog.length },
    { fetch: 0, xhr: 1 },
    "a page that sets nothing sends no fetch, so no priority hint",
  );
});

test('call site "createImage, ImageBitmap path": decode yielding nothing resolves undefined as main does, with main\'s loader arguments', async () => {
  const originalSupports = Resource.supportsImageBitmapOptions;
  const originalCreate = Resource.createImageBitmapFromBlob;
  const originalLoad = Resource._Implementations.loadWithXhr;
  const loaderArguments = [];
  Resource.supportsImageBitmapOptions = () => Promise.resolve(true);
  Resource.createImageBitmapFromBlob = () => Promise.resolve(undefined);
  Resource._Implementations.loadWithXhr = function (...args) {
    loaderArguments.push(args);
    return originalLoad.apply(this, args);
  };
  try {
    const request = new Request({ url: URL_A });
    request.url = URL_A;
    const deferred = defer();
    Resource._Implementations.createImage(
      request,
      false,
      deferred,
      true,
      false,
      true,
      undefined,
    );
    const pending = Symbol("pending");
    const result = await Promise.race([
      deferred.promise,
      new Promise((resolve) => setTimeout(() => resolve(pending), 300)),
    ]);
    assert.equal(
      result,
      undefined,
      "createImage: decode yielding nothing must resolve undefined (main), never hang",
    );
    assert.equal(loaderArguments.length, 1);
    // Compared as a short string: a Request in the list prints a long diff.
    const shown = (arg) =>
      arg === undefined
        ? "undefined"
        : typeof arg === "object"
          ? "an object"
          : arg;
    assert.equal(
      loaderArguments[0]
        .slice(0, 4)
        .concat(loaderArguments[0].slice(6))
        .map(shown)
        .join(", "),
      `${URL_A}, blob, GET, undefined, undefined, undefined, undefined`,
      "createImage: the loader is called with main's arguments",
    );
    assert.equal(loaderArguments[0].length, 9);
  } finally {
    Resource.supportsImageBitmapOptions = originalSupports;
    Resource.createImageBitmapFromBlob = originalCreate;
    Resource._Implementations.loadWithXhr = originalLoad;
  }
});

// The members of main's Resource, as main has them; the split keeps each one
// under its name, and the members the batch adds are listed with a reading.
const MAIN_STATICS = [
  "DEFAULT",
  "_DefaultImplementations",
  "_Implementations",
  "createIfNeeded",
  "createImageBitmapFromBlob",
  "delete",
  "fetch",
  "fetchArrayBuffer",
  "fetchBlob",
  "fetchImage",
  "fetchJson",
  "fetchJsonp",
  "fetchText",
  "fetchXML",
  "head",
  "isBlobSupported",
  "length",
  "name",
  "options",
  "patch",
  "post",
  "prototype",
  "put",
  "supportsImageBitmapOptions",
];
const ADDED_STATICS = {
  useFetchTransport: () => Resource.useFetchTransport,
  getTransportTelemetry: () => JSON.stringify(Resource.getTransportTelemetry()),
  resetTransportTelemetry: () => typeof Resource.resetTransportTelemetry,
};
const ADDED_STATIC_VALUES = {
  useFetchTransport: false,
  getTransportTelemetry: JSON.stringify(ZERO_TELEMETRY),
  resetTransportTelemetry: "function",
};
const MAIN_PROTOTYPE = [
  "_fetchImage",
  "_makeRequest",
  "appendForwardSlash",
  "appendQueryParameters",
  "clone",
  "constructor",
  "credits",
  "delete",
  "extension",
  "fetch",
  "fetchArrayBuffer",
  "fetchBlob",
  "fetchImage",
  "fetchJson",
  "fetchJsonp",
  "fetchText",
  "fetchXML",
  "getBaseUri",
  "getDerivedResource",
  "getUrlComponent",
  "hasHeaders",
  "head",
  "isBlobUri",
  "isCrossOriginUrl",
  "isDataUri",
  "options",
  "parseUrl",
  "patch",
  "post",
  "put",
  "queryParameters",
  "retryOnError",
  "setQueryParameters",
  "setTemplateValues",
  "templateValues",
  "toString",
  "url",
];
const MAIN_IMPLEMENTATIONS = [
  "createImage",
  "loadAndExecuteScript",
  "loadImageElement",
  "loadWithXhr",
];
const MAIN_DEFAULT_IMPLEMENTATIONS = [
  "createImage",
  "loadAndExecuteScript",
  "loadWithXhr",
];

test("the split keeps every static, prototype member and implementation slot of main's Resource, and each added static reads its default", () => {
  const statics = Object.getOwnPropertyNames(Resource).sort();
  assert.deepEqual(
    statics,
    [...MAIN_STATICS, ...Object.keys(ADDED_STATICS)].sort(),
    "Resource statics: main's and the listed additions, no other",
  );
  assert.deepEqual(
    Object.getOwnPropertyNames(Resource.prototype).sort(),
    MAIN_PROTOTYPE,
    "Resource.prototype: main's members, no other",
  );
  assert.deepEqual(
    Object.keys(Resource._Implementations).sort(),
    MAIN_IMPLEMENTATIONS,
  );
  assert.deepEqual(
    Object.keys(Resource._DefaultImplementations).sort(),
    MAIN_DEFAULT_IMPLEMENTATIONS,
  );
  for (const name of MAIN_DEFAULT_IMPLEMENTATIONS) {
    assert.equal(
      Resource._DefaultImplementations[name],
      Resource._Implementations[name],
      `_DefaultImplementations.${name} is the default implementation`,
    );
  }
  for (const [name, read] of Object.entries(ADDED_STATICS)) {
    assert.equal(
      read(),
      ADDED_STATIC_VALUES[name],
      `Resource.${name} on a page that sets nothing`,
    );
  }
  assert.equal(Object.isFrozen(Resource.DEFAULT), true);
});

// The statics of main's TaskProcessor and the one the batch adds.
const MAIN_TASK_PROCESSOR_STATICS = [
  "_canTransferArrayBuffer",
  "_defaultWorkerModulePrefix",
  "_workerModulePrefix",
  "length",
  "name",
  "prototype",
  "taskCompletedEvent",
];

test("TaskProcessor keeps main's statics, and its module cache is empty on a page that sets nothing", async () => {
  assert.deepEqual(
    Object.getOwnPropertyNames(TaskProcessor).sort(),
    [
      ...MAIN_TASK_PROCESSOR_STATICS,
      "_warmUpTransferCapability",
      "_wasmModuleCache",
    ].sort(),
    "TaskProcessor statics: main's, the transfer warm-up helper, and the module cache, no other",
  );
  const before = TaskProcessor._wasmModuleCache.size;
  await initWasm({});
  assert.equal(
    TaskProcessor._wasmModuleCache.size,
    before,
    "an init with no option caches no compiled module",
  );
  const processor = new TaskProcessor("decodeStandIn");
  assert.deepEqual(
    {
      maximumWorkers: processor._maximumWorkers,
      compileOnMainThread: processor._compileOnMainThread,
      worker: processor._worker,
    },
    { maximumWorkers: 1, compileOnMainThread: false, worker: undefined },
    "a processor created with no option",
  );
});

// TaskProcessor: one processor per row, each with its own binary url so the
// processor-wide module cache never carries a compile from one row into
// another.
let wasmSerial = 0;
const compileCalls = { compile: 0, compileStreaming: 0 };
const realCompile = WebAssembly.compile;
WebAssembly.compile = async (bytes) => {
  compileCalls.compile++;
  return realCompile(bytes);
};
WebAssembly.compileStreaming = async () => {
  compileCalls.compileStreaming++;
  throw new TypeError("streaming is not served by the stand-in network");
};

async function initWasm(options) {
  compileCalls.compile = 0;
  compileCalls.compileStreaming = 0;
  StandInWorker.created.length = 0;
  const processor = new TaskProcessor("decodeStandIn");
  const wasmBinaryFile = `ThirdParty/standin-${++wasmSerial}.wasm`;
  const result = await processor.initWebAssemblyModule({
    modulePath: "ThirdParty/standin.js",
    wasmBinaryFile,
    ...options,
  });
  const [worker] = StandInWorker.created;
  const init = worker.posted[0].message.parameters.webAssemblyConfig;
  return { processor, result, init, wasmBinaryFile };
}

const WASM_SWITCHES = [
  {
    name: "main-thread compile",
    option: { compileOnMainThread: true },
    read: ({ init }) =>
      JSON.stringify({
        keys: Object.keys(init).sort(),
        binary: init.wasmBinary instanceof ArrayBuffer,
        module: init.wasmModule instanceof WebAssembly.Module,
        compile: compileCalls.compile,
      }),
    off: JSON.stringify({
      keys: ["modulePath", "wasmBinary", "wasmBinaryFile"],
      binary: true,
      module: false,
      compile: 0,
    }),
    on: JSON.stringify({
      keys: ["modulePath", "wasmBinary", "wasmBinaryFile", "wasmModule"],
      binary: true,
      module: true,
      compile: 1,
    }),
  },
  {
    name: "streaming compile",
    option: { compileStreaming: true },
    read: () => compileCalls.compileStreaming,
    off: 0,
    on: 1,
  },
  {
    name: "module cache",
    option: { compileOnMainThread: true },
    read: ({ wasmBinaryFile }) =>
      [...TaskProcessor._wasmModuleCache.keys()].some((key) =>
        key.endsWith(wasmBinaryFile),
      ),
    off: false,
    on: true,
  },
];

for (const row of WASM_SWITCHES) {
  test(`switch "TaskProcessor ${row.name}": a page that sets nothing posts main's configuration; the option asks for it by name`, async () => {
    const off = await initWasm({});
    assert.equal(off.result, true, "the init resolves to the worker's answer");
    assert.equal(
      row.read(off),
      row.off,
      `${row.name}: a page that sets nothing`,
    );
    const explicitOff = await initWasm(
      Object.fromEntries(Object.keys(row.option).map((k) => [k, false])),
    );
    assert.equal(
      row.read(explicitOff),
      row.off,
      `${row.name}: the option set to false`,
    );
    const on = await initWasm(row.option);
    assert.equal(row.read(on), row.on, `${row.name}: the option on`);
  });
}

async function runTasks(maximumWorkers, count) {
  StandInWorker.created.length = 0;
  const processor = new TaskProcessor(
    "decodeStandIn",
    undefined,
    maximumWorkers,
  );
  const promises = [];
  for (let i = 0; i < count; i++) {
    promises.push(processor.scheduleTask({ task: i }));
  }
  // A task that never settles reads "pending", so a wrong worker count fails
  // on the assertion below instead of hanging the run.
  const results = await Promise.race([
    Promise.all(promises),
    new Promise((resolve) =>
      setTimeout(() => resolve(promises.map(() => "pending")), 300),
    ),
  ]);
  return {
    processor,
    results,
    workers: StandInWorker.created.length,
    posted: StandInWorker.created.map((w) => w.posted.length),
  };
}

test('switch "TaskProcessor worker pool": a processor created with no option starts one worker and gives it every task', async () => {
  const off = await runTasks(undefined, 3);
  assert.deepEqual(
    { workers: off.workers, posted: off.posted, results: off.results },
    { workers: 1, posted: [3], results: [0, 1, 2] },
    "no option: one worker carries every task",
  );
  assert.equal(off.processor._maximumWorkers, 1);
  const on = await runTasks(2, 3);
  assert.equal(on.workers, 2, "maximumWorkers 2 starts a second worker");
});

test('switch "TaskProcessor pool, no compile option": a secondary worker of a web assembly pool compiles nothing on the main thread', async () => {
  compileCalls.compile = 0;
  StandInWorker.created.length = 0;
  const processor = new TaskProcessor("decodeStandIn", undefined, 2);
  await processor.initWebAssemblyModule({
    modulePath: "ThirdParty/standin.js",
    wasmBinaryFile: `ThirdParty/standin-${++wasmSerial}.wasm`,
  });
  StandInWorker.silent = true;
  try {
    processor.scheduleTask({ task: 0 })?.catch(() => {});
    processor.scheduleTask({ task: 1 })?.catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 50));
  } finally {
    StandInWorker.silent = false;
  }
  assert.equal(
    StandInWorker.created.length,
    2,
    "the pool starts a second worker",
  );
  const secondaryInit = StandInWorker.created[1].posted.find(
    (p) => p.message.parameters?.webAssemblyConfig !== undefined,
  );
  assert.ok(secondaryInit, "the secondary worker is configured");
  assert.equal(
    compileCalls.compile,
    0,
    "with no compile option, nothing is compiled on the main thread",
  );
  processor.destroy();
});

test('call site "TaskProcessor destroy": a processor created with no option leaves a task in flight to the worker, as main does', async () => {
  for (const [maximumWorkers, expected] of [
    [undefined, "pending"],
    [2, "rejected RuntimeError"],
  ]) {
    StandInWorker.created.length = 0;
    StandInWorker.silent = true;
    let state = "pending";
    try {
      const processor = new TaskProcessor(
        "decodeStandIn",
        undefined,
        maximumWorkers,
      );
      const promise = processor.scheduleTask({ task: 0 });
      promise.then(
        () => (state = "resolved"),
        (error) => (state = `rejected ${error.name}`),
      );
      await new Promise((resolve) => setImmediate(resolve));
      processor.destroy();
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      StandInWorker.silent = false;
    }
    assert.equal(
      state,
      expected,
      `destroy with maximumWorkers ${maximumWorkers}: the task in flight`,
    );
  }
});

// The default-path statements the batch rewrote, each driven for its effect on
// a page that sets nothing, against main's behaviour.

const listenerCount = (worker) =>
  Object.values(worker.listeners).reduce((n, list) => n + list.length, 0);

test("default path \"_makeRequest\": the request's cancel function aborts its XMLHttpRequest, as main's does", () => {
  xhrLog.length = 0;
  const request = new Request();
  const pending = new Resource({ url: URL_A, request }).fetchArrayBuffer();
  pending?.catch(() => {});
  assert.equal(xhrLog.length, 1, "the load sends one XMLHttpRequest");
  assert.equal(
    typeof request.cancelFunction,
    "function",
    "_makeRequest: the request gets a cancel function",
  );
  request.cancelFunction();
  assert.equal(
    xhrLog[0].aborted,
    true,
    "_makeRequest: cancelling the request aborts its XMLHttpRequest",
  );
});

test("default path \"createImage\": the image request's cancel function aborts its XMLHttpRequest, as main's does", async () => {
  const originalSupports = Resource.supportsImageBitmapOptions;
  Resource.supportsImageBitmapOptions = () => Promise.resolve(true);
  xhrLog.length = 0;
  try {
    const request = new Request({ url: URL_A });
    request.url = URL_A;
    const deferred = defer();
    deferred.promise.catch(() => {});
    Resource._Implementations.createImage(
      request,
      false,
      deferred,
      true,
      false,
      true,
      undefined,
    );
    for (let i = 0; i < 20 && xhrLog.length === 0; i++) {
      await Promise.resolve();
    }
    assert.equal(xhrLog.length, 1, "the image sends one XMLHttpRequest");
    assert.equal(
      typeof request.cancelFunction,
      "function",
      "createImage: the request gets a cancel function",
    );
    request.cancelFunction();
    assert.equal(
      xhrLog[0].aborted,
      true,
      "createImage: cancelling the request aborts its XMLHttpRequest",
    );
  } finally {
    Resource.supportsImageBitmapOptions = originalSupports;
  }
});

test('default path "task limit": a finished task is counted down whether it resolves or rejects, so the processor keeps taking tasks', async () => {
  StandInWorker.created.length = 0;
  const processor = new TaskProcessor("decodeStandIn", 1);
  const first = processor.scheduleTask({ task: 0 });
  assert.ok(first instanceof Promise, "task limit: the first task is taken");
  assert.equal(
    processor.scheduleTask({ task: 1 }),
    undefined,
    "task limit: a second task over the limit is refused",
  );
  assert.equal(await first, 0);
  const failing = processor.scheduleTask({ fail: true });
  assert.ok(
    failing instanceof Promise,
    "task limit: a resolved task is counted down",
  );
  await assert.rejects(failing, (error) => {
    return (
      error.name === "RuntimeError" && error.message === "stand-in failure"
    );
  });
  const after = processor.scheduleTask({ task: 3 });
  assert.ok(
    after instanceof Promise,
    "task limit: a rejected task is counted down",
  );
  await after;
  assert.equal(processor._activeTasks, 0, "task limit: nothing stays counted");
  processor.destroy();
});

test('default path "settled task": a task that resolves or rejects releases its worker listeners and its destroy hook', async () => {
  StandInWorker.created.length = 0;
  const processor = new TaskProcessor("decodeStandIn");
  await processor.scheduleTask({ task: 0 });
  await processor.scheduleTask({ fail: true }).catch(() => {});
  const [worker] = StandInWorker.created;
  assert.deepEqual(
    {
      listeners: listenerCount(worker),
      destroyHooks: processor._inFlightRejectors.size,
    },
    { listeners: 0, destroyHooks: 0 },
    "settled task: no listener and no destroy hook is left behind",
  );
  processor.destroy();
});

test('default path "destroy": destroying a processor created with no option terminates its worker, as main does', async () => {
  StandInWorker.created.length = 0;
  const processor = new TaskProcessor("decodeStandIn");
  await processor.scheduleTask({ task: 0 });
  const [worker] = StandInWorker.created;
  processor.destroy();
  assert.equal(
    worker.terminated,
    true,
    "destroy terminates the processor's worker",
  );
  assert.equal(processor.isDestroyed(), true);
});

test('default path "post": a task whose message cannot be posted is rejected with the post\'s error and releases its listeners', async () => {
  StandInWorker.created.length = 0;
  const processor = new TaskProcessor("decodeStandIn");
  const promise = processor.scheduleTask({ unclonable: true });
  const settled = await Promise.race([
    promise.then(
      () => "resolved",
      (error) => `rejected ${error.name}`,
    ),
    new Promise((resolve) => setTimeout(() => resolve("pending"), 300)),
  ]);
  assert.equal(
    settled,
    "rejected DataCloneError",
    "post: a task whose message cannot be posted is rejected with the post's error",
  );
  const [worker] = StandInWorker.created;
  assert.deepEqual(
    {
      listeners: listenerCount(worker),
      destroyHooks: processor._inFlightRejectors.size,
      active: processor._activeTasks,
    },
    { listeners: 0, destroyHooks: 0, active: 0 },
    "post: the rejected task leaves nothing behind",
  );
  processor.destroy();
});

test('default path "worker slot": a task scheduled after initWebAssemblyModule goes to the init\'s worker, as main does', async () => {
  StandInWorker.created.length = 0;
  const processor = new TaskProcessor("decodeStandIn");
  await processor.scheduleTask({ task: 0 });
  await processor.initWebAssemblyModule({
    modulePath: "ThirdParty/standin.js",
    wasmBinaryFile: `ThirdParty/standin-${++wasmSerial}.wasm`,
  });
  await processor.scheduleTask({ task: 1 });
  const [first, initWorker] = StandInWorker.created;
  assert.deepEqual(
    {
      workers: StandInWorker.created.length,
      first: first.posted.length,
      init: initWorker.posted.length,
      slot: processor._worker === initWorker,
    },
    { workers: 2, first: 1, init: 2, slot: true },
    "worker slot: the init's worker replaces the first and takes the next task",
  );
  processor.destroy();
});

test('default path "post target": a task scheduled just before initWebAssemblyModule is posted to the worker the processor holds when the post happens, as main does', async () => {
  StandInWorker.created.length = 0;
  const processor = new TaskProcessor("decodeStandIn");
  const task = processor.scheduleTask({ task: 0 });
  let taskState = "pending";
  task.then(
    () => (taskState = "resolved"),
    () => (taskState = "rejected"),
  );
  const init = processor.initWebAssemblyModule({
    modulePath: "ThirdParty/standin.js",
    wasmBinaryFile: `ThirdParty/standin-${++wasmSerial}.wasm`,
  });
  const initResult = await init;
  for (let i = 0; i < 5; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  const kinds = (worker) =>
    worker.posted.map((p) =>
      p.message.parameters?.webAssemblyConfig === undefined ? "task" : "init",
    );
  const [first, second] = StandInWorker.created;
  assert.deepEqual(
    {
      first: kinds(first),
      second: kinds(second),
      task: taskState,
      init: initResult,
    },
    // Main: the task goes to the init's worker, whose answer settles the init
    // and never reaches the task's listeners on the first worker.
    { first: [], second: ["task", "init"], task: "pending", init: 0 },
    "post target: the one-worker processor posts to its worker at post time",
  );
  processor.destroy();
});

test('default path "post turn": a task\'s message is posted on the first microtask turn after scheduleTask, as main does', async () => {
  StandInWorker.created.length = 0;
  const processor = new TaskProcessor("decodeStandIn");
  const params = { value: "first" };
  const task = processor.scheduleTask(params);
  Promise.resolve().then(() => {
    params.value = "changed one microtask later";
  });
  await task;
  assert.equal(
    StandInWorker.created[0].posted[0].value,
    "first",
    "post turn: the message is posted before a change made one microtask later",
  );
  processor.destroy();
});

// Every export of the batch's modules, with the list taken from the modules
// at run time: a row read on a page that sets nothing ("main") and with the
// fetch transport on ("on"), or the reason it has no reading.
const MOVED =
  "moved verbatim from main's Resource.js; run through Resource by packages/engine/Specs/Core/ResourceSpec.js";
const TRANSPORT_ROWS =
  'reached only with Resource.useFetchTransport on; called by the "call site" rows with the option on';
const REGEXP_NOT_FROZEN =
  "a RegExp main kept as a module constant; it has no g or y flag, so it holds no lastIndex state";

// The engine's generated index names the default export of every module, so
// each module the batch adds carries one: a frozen namespace that holds its
// named exports and nothing else.
const ADDED_MODULES = {
  ResourceHelpers: helpersModule,
  ResourceFetchTransport: transportModule,
};

test("each module the batch adds has a default export: a frozen namespace of exactly its named exports", () => {
  for (const [name, module] of Object.entries(ADDED_MODULES)) {
    assert.ok(
      "default" in module && module.default !== undefined,
      `${name} has no default export (the engine's generated index imports one)`,
    );
    const named = Object.keys(module)
      .filter((key) => key !== "default")
      .sort();
    assert.deepEqual(
      Object.keys(module.default).sort(),
      named,
      `${name}.default: its keys are the module's named exports`,
    );
    for (const key of named) {
      assert.equal(
        module.default[key],
        module[key],
        `${name}.default.${key} is the named export ${key}`,
      );
    }
    assert.equal(
      Object.isFrozen(module.default),
      true,
      `${name}.default must be frozen`,
    );
  }
});

/** The members of an added module's default namespace, for the key check. */
function namespaceMembers(module, reason) {
  return Object.fromEntries(
    Object.keys(module)
      .filter((key) => key !== "default")
      .map((key) => {
        const value = module[key];
        if (typeof value === "function") {
          return [key, { reason }];
        }
        return value instanceof RegExp
          ? [key, { value, notFrozen: REGEXP_NOT_FROZEN }]
          : [key, { value }];
      }),
  );
}

registerExportCompleteness({
  test,
  readings: {
    Resource: {
      module: resourceModule,
      names: {
        default: {
          reason:
            "the Resource class; its members are read by the split test above",
        },
      },
    },
    ResourceHelpers: {
      module: helpersModule,
      names: Object.fromEntries(
        Object.keys(helpersModule).map((name) => [
          name,
          name === "default"
            ? {
                label: "the ResourceHelpers namespace",
                members: namespaceMembers(
                  helpersModule,
                  `the named export of the same name: ${MOVED}`,
                ),
              }
            : helpersModule[name] instanceof RegExp
              ? { reason: MOVED, members: {}, notFrozen: REGEXP_NOT_FROZEN }
              : { reason: MOVED },
        ]),
      ),
    },
    ResourceFetchTransport: {
      module: transportModule,
      names: {
        LOW_PRIORITY_DISTANCE_THRESHOLD: {
          row: () => transportModule.LOW_PRIORITY_DISTANCE_THRESHOLD,
          main: 25000,
        },
        isFetchTransportEnabled: {
          row: () => transportModule.isFetchTransportEnabled(),
          main: false,
          on: true,
        },
        setFetchTransportEnabled: {
          reason:
            "the setter of Resource.useFetchTransport, read by its switch row",
        },
        getTransportTelemetry: {
          awaits: true,
          row: async () => {
            Resource.resetTransportTelemetry();
            await new Resource(URL_A).fetchArrayBuffer();
            return transportModule.getTransportTelemetry().fetchRequests;
          },
          main: 0,
          on: 1,
        },
        resetTransportTelemetry: {
          reason: "called by every load row before it reads the counters",
        },
        resolveFetchPriority: {
          row: () =>
            JSON.stringify([
              transportModule.resolveFetchPriority(undefined, undefined),
              transportModule.resolveFetchPriority(
                { throttle: true, priority: 25000 },
                undefined,
              ),
              transportModule.resolveFetchPriority(
                { throttle: false, priority: 90000 },
                "auto",
              ),
            ]),
          main: JSON.stringify([null, "low", "auto"]),
        },
        withRequestTransportContext: {
          row: () =>
            transportModule.withRequestTransportContext({}, "low", () => 7),
          main: 7,
        },
        loadWithFetchTransport: { reason: TRANSPORT_ROWS },
        loadWithFetchTransportIfPossible: { reason: TRANSPORT_ROWS },
        default: {
          label: "the ResourceFetchTransport namespace",
          members: namespaceMembers(
            transportModule,
            "the named export of the same name, read by its own reading above",
          ),
        },
      },
    },
    TaskProcessor: {
      module: taskProcessorModule,
      names: {
        default: {
          reason:
            'the TaskProcessor class; its new members are read by the "TaskProcessor" switch rows',
        },
      },
    },
  },
  variants: [
    {
      key: "main",
      shown: "on a page that sets nothing",
      fixture: () => {
        Resource.useFetchTransport = false;
        return {};
      },
    },
    {
      key: "on",
      fallback: "main",
      shown: "with Resource.useFetchTransport on",
      fixture: () => {
        Resource.useFetchTransport = true;
        return {};
      },
    },
  ],
  readingTitle: (moduleName, name) =>
    `reading ${moduleName}.${name}: a page that sets nothing reads main's value`,
});
