// wasm-module-cancelled-download.spec.mjs — a cancelled web assembly module download does not disable its feature.
// @purpose Runs TaskProcessor.initWebAssemblyModule and every entry point of the five static web assembly task-processor holders (the Gaussian splat texture generator, the Gaussian splat sorter, the Draco loader, the KTX2 transcoder, the I3S decoder) with the network and the worker stood in for, and pins that a module download the request scheduler cancels in flight is started again by the task processor, as often as it is cancelled, while every call waits or answers "not ready" and then works once a download succeeds, whereas a download that ends any other way (its request FAILED, or a request function that throws) is kept, reported on every later call and never requested again; each case counts the requests issued.
// @status ACTIVE
//
// The real engine modules run: the holders, TaskProcessor, Resource and
// RequestScheduler. Only the XMLHttpRequest boundary
// (Resource._Implementations.loadWithXhr) and the Worker constructor are
// replaced, and the cancellation is the one a Karma suite's beforeEach makes:
// RequestScheduler.clearForSpecs() while the download is in flight.

import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const engineSource = path.resolve(
  here,
  "..",
  "..",
  "packages",
  "engine",
  "Source",
);

// The browser surface the module graph reads: the page location
// (RequestScheduler, isCrossOriginUrl), an anchor element (isCrossOriginUrl)
// and the Cesium base URL (buildModuleUrl). The anchor keeps host and protocol
// constant, so every worker URL reads same-origin.
const baseUrl = "http://localhost/cesium/";
globalThis.CESIUM_BASE_URL = baseUrl;
globalThis.document = {
  location: { href: "http://localhost/" },
  createElement: () => ({ href: "", host: "localhost", protocol: "http:" }),
};
globalThis.window = { location: { href: "http://localhost/" } };

// A task's answer by worker URL; a worker with no entry answers with its URL.
const taskAnswers = new Map();

// A worker that answers as createTaskProcessorWorker does: an init message
// carrying a module binary is answered `true`, a task is answered with its id.
class StandInWorker {
  static created = [];

  constructor(url) {
    this.url = String(url);
    this.listeners = { message: [], error: [], messageerror: [] };
    this.tasks = [];
    this.inits = 0;
    this.terminated = false;
    StandInWorker.created.push(this);
  }

  addEventListener(type, listener) {
    (this.listeners[type] ??= []).push(listener);
  }

  removeEventListener(type, listener) {
    const registered = this.listeners[type] ?? [];
    const index = registered.indexOf(listener);
    if (index !== -1) {
      registered.splice(index, 1);
    }
  }

  postMessage(message) {
    assert.equal(this.terminated, false, "a terminated worker was posted to");
    let data;
    if (message.parameters?.webAssemblyConfig !== undefined) {
      const binary = message.parameters.webAssemblyConfig.wasmBinary;
      this.inits++;
      data = { id: message.id, result: binary instanceof ArrayBuffer };
    } else {
      this.tasks.push(message);
      const answer = taskAnswers.get(this.url);
      data = {
        id: message.id,
        result: answer ? answer() : { answeredBy: this.url },
      };
    }
    setImmediate(() => {
      if (!this.terminated) {
        this.emit("message", { data });
      }
    });
  }

  terminate() {
    this.terminated = true;
  }

  emit(type, event) {
    for (const listener of [...(this.listeners[type] ?? [])]) {
      listener(event);
    }
    this[`on${type}`]?.(event);
  }
}
globalThis.Worker = StandInWorker;

const load = async (relative) =>
  (await import(pathToFileURL(path.join(engineSource, relative)).href)).default;

const TaskProcessor = await load("Core/TaskProcessor.js");
const Resource = await load("Core/Resource.js");
const RequestErrorEvent = await load("Core/RequestErrorEvent.js");
const RequestScheduler = await load("Core/RequestScheduler.js");
const GaussianSplatTextureGenerator = await load(
  "Scene/GaussianSplatTextureGenerator.js",
);
const GaussianSplatSorter = await load("Scene/GaussianSplatSorter.js");
const DracoLoader = await load("Scene/DracoLoader.js");
const KTX2Transcoder = await load("Core/KTX2Transcoder.js");
const CompressedTextureBuffer = await load("Core/CompressedTextureBuffer.js");
const I3SDecoder = await load("Scene/I3SDecoder.js");

// A case holds at most five I3S decodes at once; each must be scheduled.
I3SDecoder._maxDecodingConcurrency = Math.max(
  I3SDecoder._maxDecodingConcurrency,
  8,
);

// Answer the transferable-array probe so it spawns no worker of its own.
TaskProcessor._canTransferArrayBuffer = false;

// The network: every XMLHttpRequest the engine would send is recorded and
// settled by the case. `throwOnNextRequest` makes the next request function
// throw synchronously, which leaves its request neither FAILED nor CANCELLED.
const downloads = [];
const network = { throwOnNextRequest: undefined };
Resource._Implementations.loadWithXhr = function (
  url,
  responseType,
  method,
  data,
  headers,
  deferred,
) {
  const download = { url, responseType, deferred, aborted: false };
  downloads.push(download);
  const thrown = network.throwOnNextRequest;
  if (thrown !== undefined) {
    network.throwOnNextRequest = undefined;
    throw thrown;
  }
  return {
    abort() {
      download.aborted = true;
    },
  };
};

async function settle() {
  for (let i = 0; i < 10; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

const splatModule = `${baseUrl}ThirdParty/wasm_splats_bg.wasm`;
const dracoModule = `${baseUrl}ThirdParty/draco_decoder.wasm`;
const basisModule = `${baseUrl}ThirdParty/basis_transcoder.wasm`;

const ktx2Worker = `${baseUrl}Workers/transcodeKTX2.js`;
taskAnswers.set(ktx2Worker, () => [
  {
    face: {
      internalFormat: 0x8d64,
      datatype: 0x1401,
      width: 4,
      height: 4,
      levelBuffer: new Uint8Array(8),
    },
  },
]);

const i3sGeometry = {
  _dataProvider: {},
  _data: new ArrayBuffer(8),
  _parent: {
    _data: { obb: { center: [0, 0, 0] } },
    _inverseRotationMatrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
  },
};

// A task processor used directly, as an application may.
const publicUser = { processor: undefined };
const publicModule = `${baseUrl}ThirdParty/application_module.wasm`;

// The class: a user of a task processor's web assembly module whose download
// ends before the module is ready. One row per entry point; `file` is the
// holder's source file under packages/engine/Source. A polling holder answers
// undefined while its module is not ready (the caller asks again later); a
// waiting holder (`waits`) answers a promise that waits for it.
const entryPoints = [
  {
    name: "TaskProcessor.initWebAssemblyModule",
    file: "Core/TaskProcessor.js",
    holder: publicUser,
    processorKey: "processor",
    waits: true,
    createProcessor: () => new TaskProcessor("applicationWorker"),
    module: publicModule,
    worker: `${baseUrl}Workers/applicationWorker.js`,
    call: () =>
      publicUser.processor.initWebAssemblyModule({
        wasmBinaryFile: "ThirdParty/application_module.wasm",
      }),
    answered: (result) => result === true,
  },
  {
    name: "GaussianSplatTextureGenerator.generateFromAttributes",
    file: "Scene/GaussianSplatTextureGenerator.js",
    holder: GaussianSplatTextureGenerator,
    processorKey: "_textureTaskProcessor",
    module: splatModule,
    worker: `${baseUrl}Workers/gaussianSplatTextureGenerator.js`,
    call: () =>
      GaussianSplatTextureGenerator.generateFromAttributes({
        attributes: {
          positions: new Float32Array(3),
          scales: new Float32Array(3),
          rotations: new Float32Array(4),
          colors: new Uint8Array(4),
        },
        count: 1,
      }),
  },
  {
    name: "GaussianSplatSorter.radixSortIndexes",
    file: "Scene/GaussianSplatSorter.js",
    holder: GaussianSplatSorter,
    processorKey: "_sorterTaskProcessor",
    module: splatModule,
    worker: `${baseUrl}Workers/gaussianSplatSorter.js`,
    call: () =>
      GaussianSplatSorter.radixSortIndexes({
        primitive: {
          positions: new Float32Array(3),
          modelView: new Float32Array(16),
          count: 1,
        },
        sortType: "Index",
      }),
  },
  {
    name: "DracoLoader.decodePointCloud",
    file: "Scene/DracoLoader.js",
    holder: DracoLoader,
    processorKey: "_decoderTaskProcessor",
    module: dracoModule,
    worker: `${baseUrl}Workers/decodeDraco.js`,
    call: () => DracoLoader.decodePointCloud({ buffer: new Uint8Array(4) }),
  },
  {
    name: "DracoLoader.decodeBufferView",
    file: "Scene/DracoLoader.js",
    holder: DracoLoader,
    processorKey: "_decoderTaskProcessor",
    module: dracoModule,
    worker: `${baseUrl}Workers/decodeDraco.js`,
    call: () =>
      DracoLoader.decodeBufferView({
        array: new Uint8Array(4),
        bufferView: {},
        compressedAttributes: {},
        dequantizeInShader: false,
      }),
  },
  {
    name: "KTX2Transcoder.transcode",
    file: "Core/KTX2Transcoder.js",
    holder: KTX2Transcoder,
    processorKey: "_transcodeTaskProcessor",
    waits: true,
    promiseKey: "_readyPromise",
    createProcessor: () =>
      new TaskProcessor("transcodeKTX2", Number.POSITIVE_INFINITY),
    module: basisModule,
    worker: ktx2Worker,
    call: () => KTX2Transcoder.transcode(new Uint8Array(4), {}),
    answered: (result) =>
      result instanceof CompressedTextureBuffer && result.width === 4,
  },
  {
    name: "I3SDecoder.decode",
    file: "Scene/I3SDecoder.js",
    holder: I3SDecoder,
    processorKey: "_decodeTaskProcessor",
    waits: true,
    promiseKey: "_promise",
    createProcessor: () =>
      new TaskProcessor("decodeI3S", I3SDecoder._maxDecodingConcurrency),
    module: dracoModule,
    worker: `${baseUrl}Workers/decodeI3S.js`,
    call: () =>
      I3SDecoder.decode(
        "https://i3s.test/layers/0/nodes/0/geometries/0",
        { ordering: [], featureAttributeOrder: [] },
        i3sGeometry,
      ),
  },
];

function moduleDownloads(entry) {
  return downloads.filter((download) => download.url === entry.module);
}

function lastModuleDownload(entry) {
  const list = moduleDownloads(entry);
  return list[list.length - 1];
}

function succeed(entry) {
  lastModuleDownload(entry).deferred.resolve(new ArrayBuffer(8));
}

function fail() {
  return new RequestErrorEvent(404, "Not Found");
}

// A promise's outcome, recorded as soon as the promise is made so that no
// rejection goes unhandled while a case looks at something else.
function observe(promise) {
  const observed = { status: "pending" };
  promise.then(
    (value) => {
      observed.status = "fulfilled";
      observed.value = value;
    },
    (reason) => {
      observed.status = "rejected";
      observed.reason = reason;
    },
  );
  return observed;
}

// A polling holder's call answers in one of three ways: undefined while the
// module is not ready, a task promise once it is, or a throw once its failure
// is kept. A waiting holder's call answers a promise that settles with the
// task's answer or with the kept failure.
function callAnswers(entry) {
  try {
    const value = entry.call();
    return {
      value,
      observed: value instanceof Promise ? observe(value) : undefined,
    };
  } catch (error) {
    return { thrown: error };
  }
}

function assertInProgress(entry, answer, when) {
  assert.equal(
    answer.thrown,
    undefined,
    `${entry.name} ${when}: the call threw ${answer.thrown?.message ?? answer.thrown}`,
  );
  if (entry.waits) {
    assert.ok(
      answer.value instanceof Promise,
      `${entry.name} ${when}: the call should answer a promise that waits for the module`,
    );
    return;
  }
  assert.equal(
    answer.value,
    undefined,
    `${entry.name} ${when}: the call should answer as an initialization in progress`,
  );
}

function isAnswered(entry, result) {
  return entry.answered
    ? entry.answered(result)
    : result?.answeredBy === entry.worker;
}

async function assertWorks(entry, when) {
  const answer = callAnswers(entry);
  assert.equal(
    answer.thrown,
    undefined,
    `${entry.name} ${when}: the call threw ${answer.thrown?.message ?? answer.thrown}`,
  );
  assert.ok(
    answer.value instanceof Promise,
    `${entry.name} ${when}: the call scheduled no task`,
  );
  const result = await answer.value;
  assert.ok(
    isAnswered(entry, result),
    `${entry.name} ${when}: the task was not answered by its worker`,
  );
}

// A waiting holder's earlier calls: still waiting while the module is not
// ready, then answered once it is.
async function assertStillWaiting(entry, answers, when) {
  if (!entry.waits) {
    return;
  }
  await settle();
  answers.forEach((answer, i) => {
    assert.equal(
      answer.observed.status,
      "pending",
      `${entry.name} ${when}: call ${i + 1} stopped waiting for the module (${answer.observed.reason?.message ?? answer.observed.reason})`,
    );
  });
}

async function assertWaitersAnswered(entry, answers, when) {
  if (!entry.waits) {
    return;
  }
  await settle();
  answers.forEach((answer, i) => {
    assert.ok(
      answer.observed.status === "fulfilled" &&
        isAnswered(entry, answer.observed.value),
      `${entry.name} ${when}: call ${i + 1}, made while the module was not ready, did not get its answer (${answer.observed.status} ${answer.observed.reason?.message ?? ""})`,
    );
  });
}

async function assertKeepsFailure(entry, failure, calls, when, waiting = []) {
  if (!entry.waits) {
    for (let i = 0; i < calls; i++) {
      const answer = callAnswers(entry);
      assert.equal(
        answer.thrown,
        failure,
        `${entry.name} ${when}: call ${i + 1} should report the kept failure`,
      );
    }
    return;
  }
  const answers = [...waiting];
  for (let i = 0; i < calls; i++) {
    answers.push(callAnswers(entry));
  }
  await settle();
  answers.forEach((answer, i) => {
    assert.equal(
      answer.observed?.reason,
      failure,
      `${entry.name} ${when}: call ${i + 1} should report the kept failure`,
    );
  });
}

function cancelInFlight(entry) {
  const inFlight = lastModuleDownload(entry);
  assert.ok(inFlight, `${entry.name}: no module download was in flight`);
  RequestScheduler.clearForSpecs();
  assert.equal(
    inFlight.aborted,
    true,
    `${entry.name}: the in-flight download was not cancelled`,
  );
}

function assertDownloads(entry, expected, message) {
  assert.equal(
    moduleDownloads(entry).length,
    expected,
    `${entry.name}: ${message}`,
  );
}

// The retry keeps the processor's one worker: it is configured once, when a
// download succeeds, and it is the worker that answers.
function assertOneWorker(entry) {
  assert.equal(
    StandInWorker.created.length,
    1,
    `${entry.name}: a retried download made a worker of its own`,
  );
  const [worker] = StandInWorker.created;
  assert.equal(worker.terminated, false, `${entry.name}: the worker was ended`);
  assert.equal(
    worker.inits,
    1,
    `${entry.name}: the worker was configured ${worker.inits} times`,
  );
}

const cases = [
  {
    name: "a download that succeeds is requested once and the call works",
    async run(entry) {
      const answers = [callAnswers(entry)];
      assertInProgress(entry, answers[0], "on first use");
      succeed(entry);
      await settle();
      await assertWorks(entry, "after the download succeeded");
      await assertWaitersAnswered(
        entry,
        answers,
        "after the download succeeded",
      );
      assertDownloads(entry, 1, "the module was requested more than once");
      assertOneWorker(entry);
    },
  },
  {
    name: "a download cancelled in flight is requested again at once, and the call works once that download succeeds",
    async run(entry) {
      const answers = [callAnswers(entry)];
      assertInProgress(entry, answers[0], "on first use");
      cancelInFlight(entry);
      answers.push(callAnswers(entry));
      assertInProgress(entry, answers.at(-1), "right after the cancel");
      await settle();

      assertDownloads(
        entry,
        2,
        "the cancelled download was not requested again",
      );
      answers.push(callAnswers(entry));
      assertInProgress(
        entry,
        answers.at(-1),
        "while the new download is in flight",
      );
      assertDownloads(
        entry,
        2,
        "a call while the new download is in flight requested the module again",
      );
      await assertStillWaiting(
        entry,
        answers,
        "while the new download is in flight",
      );

      succeed(entry);
      await settle();
      await assertWorks(entry, "after the new download succeeded");
      await assertWaitersAnswered(
        entry,
        answers,
        "after the new download succeeded",
      );
      assertDownloads(entry, 2, "the module was requested a third time");
      assertOneWorker(entry);
    },
  },
  {
    name: "a download cancelled twice in a row is requested a third time, and the call works once that download succeeds",
    async run(entry) {
      const answers = [callAnswers(entry)];
      assertInProgress(entry, answers[0], "on first use");
      cancelInFlight(entry);
      await settle();
      assertDownloads(
        entry,
        2,
        "the cancelled download was not requested again",
      );
      cancelInFlight(entry);
      await settle();
      assertDownloads(
        entry,
        3,
        "the second cancellation was final: the module was not requested a third time",
      );
      answers.push(callAnswers(entry));
      assertInProgress(entry, answers.at(-1), "after the second cancel");
      await assertStillWaiting(entry, answers, "after the second cancel");

      succeed(entry);
      await settle();
      await assertWorks(entry, "after the third download succeeded");
      await assertWaitersAnswered(
        entry,
        answers,
        "after the third download succeeded",
      );
      assertDownloads(entry, 3, "the module was requested a fourth time");
      assertOneWorker(entry);
    },
  },
  {
    name: "calls made before and after a cancellation all get their answers from the new download",
    async run(entry) {
      const answers = [];
      for (let i = 0; i < 3; i++) {
        answers.push(callAnswers(entry));
        assertInProgress(entry, answers.at(-1), `before the cancel (${i})`);
      }
      cancelInFlight(entry);
      await settle();
      for (let i = 0; i < 2; i++) {
        answers.push(callAnswers(entry));
        assertInProgress(entry, answers.at(-1), `after the cancel (${i})`);
      }
      assertDownloads(
        entry,
        2,
        "the cancelled download was not requested again exactly once",
      );
      await assertStillWaiting(
        entry,
        answers,
        "while the new download is in flight",
      );

      succeed(entry);
      await settle();
      await assertWaitersAnswered(
        entry,
        answers,
        "after the new download succeeded",
      );
      await assertWorks(entry, "after the new download succeeded");
      assertDownloads(entry, 2, "the module was requested a third time");
      assertOneWorker(entry);
    },
  },
  {
    name: "a download that fails after a cancelled one is kept and never requested a third time",
    async run(entry) {
      const answers = [callAnswers(entry)];
      assertInProgress(entry, answers[0], "on first use");
      cancelInFlight(entry);
      await settle();
      assertDownloads(
        entry,
        2,
        "the cancelled download was not requested again",
      );
      answers.push(callAnswers(entry));
      assertInProgress(entry, answers.at(-1), "after the cancel settled");

      const failure = fail();
      lastModuleDownload(entry).deferred.reject(failure);
      await settle();

      await assertKeepsFailure(
        entry,
        failure,
        3,
        "after the new download failed",
        answers.filter((answer) => answer.observed),
      );
      await settle();
      await assertKeepsFailure(entry, failure, 2, "later");
      assertDownloads(entry, 2, "a failed download was requested again");
    },
  },
  {
    name: "a download that fails (its request FAILED) is kept, reported on every later call and never requested again",
    async run(entry) {
      const answers = [callAnswers(entry)];
      assertInProgress(entry, answers[0], "on first use");
      const failure = fail();
      lastModuleDownload(entry).deferred.reject(failure);
      await settle();
      assert.equal(
        RequestScheduler.statistics.numberOfFailedRequests,
        1,
        `${entry.name}: the premise: the request did not end FAILED`,
      );

      await assertKeepsFailure(
        entry,
        failure,
        3,
        "after the download failed",
        answers.filter((answer) => answer.observed),
      );
      await settle();
      await assertKeepsFailure(entry, failure, 2, "later");
      assertDownloads(entry, 1, "a failed download was requested again");
      assert.equal(StandInWorker.created.length, 1);
    },
  },
  {
    name: "a download whose request function throws (its request neither FAILED nor CANCELLED) is kept, reported on every later call and never requested again",
    async run(entry) {
      const failure = new Error("the request could not be sent");
      network.throwOnNextRequest = failure;
      const answers = [callAnswers(entry)];
      assertInProgress(entry, answers[0], "on first use");
      await settle();
      assert.equal(
        network.throwOnNextRequest,
        undefined,
        `${entry.name}: the premise: the module's request function was not called`,
      );
      assert.equal(
        RequestScheduler.statistics.numberOfFailedRequests +
          RequestScheduler.statistics.numberOfCancelledRequests,
        0,
        `${entry.name}: the premise: the request ended FAILED or CANCELLED`,
      );

      await assertKeepsFailure(
        entry,
        failure,
        3,
        "after the request function threw",
        answers.filter((answer) => answer.observed),
      );
      await settle();
      await assertKeepsFailure(entry, failure, 2, "later");
      assertDownloads(entry, 1, "a failed download was requested again");
      assert.equal(StandInWorker.created.length, 1);
    },
  },
];

function reset(entry) {
  RequestScheduler.clearForSpecs();
  network.throwOnNextRequest = undefined;
  const processor = entry.holder[entry.processorKey];
  if (processor !== undefined && !processor.isDestroyed()) {
    processor.destroy();
  }
  if (entry.waits) {
    // These holders make their processor when the module loads.
    entry.holder[entry.processorKey] = entry.createProcessor();
    if (entry.promiseKey !== undefined) {
      entry.holder[entry.promiseKey] = undefined;
    }
  } else {
    entry.holder[entry.processorKey] = undefined;
    entry.holder._taskProcessorReady = false;
    entry.holder._error = undefined;
  }
  downloads.length = 0;
  StandInWorker.created.length = 0;
}

for (const entry of entryPoints) {
  for (const testCase of cases) {
    test(`${entry.name}: ${testCase.name}`, async () => {
      reset(entry);
      await testCase.run(entry);
    });
  }
}
