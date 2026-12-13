import {
  defined,
  destroyObject,
  DeveloperError,
  Event,
  RuntimeError,
} from "@cesium/core";
import buildModuleUrl from "./buildModuleUrl.js";
import FeatureDetection from "./FeatureDetection.js";
import isCrossOriginUrl from "./isCrossOriginUrl.js";
import Request from "./Request.js";
import RequestState from "./RequestState.js";
import Resource from "./Resource.js";

function canTransferArrayBuffer() {
  if (!defined(TaskProcessor._canTransferArrayBuffer)) {
    const worker = createWorker("transferTypedArrayTest");
    worker.postMessage = worker.webkitPostMessage ?? worker.postMessage;

    const value = 99;
    const array = new Int8Array([value]);

    try {
      // postMessage might fail with a DataCloneError
      // if transferring array buffers is not supported.
      worker.postMessage(
        {
          array: array,
        },
        [array.buffer],
      );
    } catch (e) {
      TaskProcessor._canTransferArrayBuffer = false;
      return TaskProcessor._canTransferArrayBuffer;
    }

    TaskProcessor._canTransferArrayBuffer = new Promise((resolve) => {
      const settle = (result) => {
        resolve(result);

        worker.terminate();

        TaskProcessor._canTransferArrayBuffer = result;
      };

      worker.onmessage = function (event) {
        const array = event.data.array;

        // some versions of Firefox silently fail to transfer typed arrays.
        // https://bugzilla.mozilla.org/show_bug.cgi?id=841904
        // Check to make sure the value round-trips successfully.
        settle(defined(array) && array[0] === value);
      };

      // This answer is cached for the lifetime of the page and the first task
      // of every processor waits on it, so a probe worker that cannot load or
      // whose reply cannot be read answers "no transferables" rather than
      // nothing. Copying is always correct; stranding every later caller is not.
      worker.onerror = () => settle(false);
      worker.onmessageerror = () => settle(false);
    });
  }

  return TaskProcessor._canTransferArrayBuffer;
}

const taskCompletedEvent = new Event();

function urlFromScript(script) {
  let blob;
  try {
    blob = new Blob([script], {
      type: "application/javascript",
    });
  } catch (e) {
    const BlobBuilder =
      window.BlobBuilder ||
      window.WebKitBlobBuilder ||
      window.MozBlobBuilder ||
      window.MSBlobBuilder;
    const blobBuilder = new BlobBuilder();
    blobBuilder.append(script);
    blob = blobBuilder.getBlob("application/javascript");
  }

  const URL = window.URL || window.webkitURL;
  return URL.createObjectURL(blob);
}

let _cachedEmbeddedWorkersBlobUrl;

function getEmbeddedWorkersBlobUrl(embeddedScript) {
  if (!defined(_cachedEmbeddedWorkersBlobUrl)) {
    _cachedEmbeddedWorkersBlobUrl = urlFromScript(embeddedScript);
  }
  return _cachedEmbeddedWorkersBlobUrl;
}

function createWorker(url) {
  // Detect whether `url` is a full URI (has scheme) or a bare module ID.
  let isUri = false;
  try {
    const parsed = new URL(url);
    isUri = parsed.protocol.length > 1 && !url.includes("#");
  } catch {
    // Not a valid absolute URL → treat as module ID
  }
  const moduleID = url.replace(/\.js$/, "");

  const options = {};
  let workerPath;
  let crossOriginUrl;

  // If we are provided a fully resolved URL, check it is cross-origin
  // Or if provided a module ID, check the full absolute URL instead.
  if (isCrossOriginUrl(url)) {
    crossOriginUrl = url;
  } else if (!isUri) {
    const moduleAbsoluteUrl = buildModuleUrl(
      `${TaskProcessor._workerModulePrefix}/${moduleID}.js`,
    );

    if (isCrossOriginUrl(moduleAbsoluteUrl)) {
      crossOriginUrl = moduleAbsoluteUrl;
    }
  }

  if (crossOriginUrl) {
    // To load cross-origin, create a shim worker from a blob URL
    const script = `import "${crossOriginUrl}";`;
    workerPath = urlFromScript(script);
    options.type = "module";
    return new Worker(workerPath, options);
  }

  /* global CESIUM_WORKERS */
  if (!isUri && typeof CESIUM_WORKERS !== "undefined") {
    // Cache a single page-lifetime Blob URL for the embedded CESIUM_WORKERS
    // registry instead of re-creating a multi-MB Blob per worker instance.
    const embeddedUrl = getEmbeddedWorkersBlobUrl(CESIUM_WORKERS);
    const script = `
      importScripts("${embeddedUrl}");
      CesiumWorkers["${moduleID}"]();
    `;
    workerPath = urlFromScript(script);
    const worker = new Worker(workerPath, options);
    const URLApi = window.URL || window.webkitURL;
    const revokeShim = () => {
      if (workerPath && typeof URLApi?.revokeObjectURL === "function") {
        URLApi.revokeObjectURL(workerPath);
        workerPath = undefined;
      }
      worker.removeEventListener("message", revokeShim);
      worker.removeEventListener("error", revokeShim);
    };
    worker.addEventListener("message", revokeShim);
    worker.addEventListener("error", revokeShim);
    return worker;
  }

  workerPath = url;

  if (!isUri) {
    workerPath = buildModuleUrl(
      `${TaskProcessor._workerModulePrefix + moduleID}.js`,
    );
  }

  if (!FeatureDetection.supportsEsmWebWorkers()) {
    throw new RuntimeError(
      "This browser is not supported. Please update your browser to continue.",
    );
  }

  options.type = "module";

  return new Worker(workerPath, options);
}

function hasWasmMagic(arrayBuffer) {
  if (!(arrayBuffer instanceof ArrayBuffer) || arrayBuffer.byteLength < 8) {
    return false;
  }
  const header = new Uint8Array(arrayBuffer, 0, 4);
  return (
    header[0] === 0x00 &&
    header[1] === 0x61 &&
    header[2] === 0x73 &&
    header[3] === 0x6d
  );
}

async function compileWasmModuleCached(binaryUrl, arrayBuffer) {
  const cached = TaskProcessor._wasmModuleCache.get(binaryUrl);
  if (defined(cached)) {
    return cached;
  }
  if (
    typeof WebAssembly !== "object" ||
    typeof WebAssembly.compile !== "function" ||
    !hasWasmMagic(arrayBuffer)
  ) {
    return undefined;
  }
  try {
    const compiled = await WebAssembly.compile(arrayBuffer);
    TaskProcessor._wasmModuleCache.set(binaryUrl, compiled);
    return compiled;
  } catch {
    return undefined;
  }
}

async function getWebAssemblyLoaderConfig(processor, wasmOptions) {
  const config = {
    modulePath: undefined,
    wasmBinaryFile: undefined,
    wasmBinary: undefined,
  };

  // Web assembly not supported, use fallback js module if provided
  if (!FeatureDetection.supportsWebAssembly()) {
    if (!defined(wasmOptions.fallbackModulePath)) {
      throw new RuntimeError(
        `This browser does not support Web Assembly, and no backup module was provided for ${processor._workerPath}`,
      );
    }

    config.modulePath = buildModuleUrl(wasmOptions.fallbackModulePath);
    return config;
  }

  config.wasmBinaryFile = buildModuleUrl(wasmOptions.wasmBinaryFile);
  if (
    wasmOptions.compileStreaming === true &&
    typeof WebAssembly === "object" &&
    typeof WebAssembly.compileStreaming === "function" &&
    typeof fetch === "function"
  ) {
    const cached = TaskProcessor._wasmModuleCache.get(config.wasmBinaryFile);
    if (defined(cached)) {
      config.wasmModule = cached;
      return config;
    }
    try {
      const compiled = await WebAssembly.compileStreaming(
        fetch(config.wasmBinaryFile),
      );
      TaskProcessor._wasmModuleCache.set(config.wasmBinaryFile, compiled);
      config.wasmModule = compiled;
      return config;
    } catch {
      // Fall back to ArrayBuffer fetch + compile when streaming MIME or scheme is unsupported.
    }
  }
  config.wasmBinary = await fetchWebAssemblyBinary(config.wasmBinaryFile);
  if (processor._compileOnMainThread || wasmOptions.compileStreaming === true) {
    const compiledModule = await compileWasmModuleCached(
      config.wasmBinaryFile,
      config.wasmBinary,
    );
    if (defined(compiledModule)) {
      config.wasmModule = compiledModule;
    }
  }
  return config;
}

// The init promise is cached for the lifetime of the processor, so a download
// that was cancelled, which says nothing about the module, is started again
// until it ends in another way. The download's own request tells the two
// apart: the scheduler marks a request it cancels CANCELLED before rejecting
// it, and a cancelled request never becomes FAILED. Any other ending is the
// init's failure and is not retried.
async function fetchWebAssemblyBinary(url) {
  for (;;) {
    const request = new Request();
    try {
      return await Resource.fetchArrayBuffer({
        url: url,
        request: request,
      });
    } catch (error) {
      if (request.state !== RequestState.CANCELLED) {
        throw error;
      }
    }
  }
}

function workerErrorMessage(workerPath, event) {
  const reason =
    event?.message ??
    "the worker script failed to load or threw before it could respond";
  const filename = defined(event?.filename) ? ` (${event.filename})` : "";
  return `An error occurred in the worker ${workerPath}${filename}: ${reason}`;
}

function workerMessageErrorMessage(workerPath) {
  return `A message from the worker ${workerPath} could not be deserialized.`;
}

/**
 * A wrapper around a web worker that allows scheduling tasks for a given worker,
 * returning results asynchronously via a promise.
 *
 * The Worker is not constructed until a task is scheduled.
 *
 * @alias TaskProcessor
 * @constructor
 *
 * @param {string} workerPath The Url to the worker. This can either be an absolute path or relative to the Cesium Workers folder.
 * @param {number} [maximumActiveTasks=Number.POSITIVE_INFINITY] The maximum number of active tasks.  Once exceeded,
 *                                        scheduleTask will not queue any more tasks, allowing
 *                                        work to be rescheduled in future frames.
 * @param {number} [maximumWorkers=1] The maximum number of workers. A task is given to an idle worker, and a
 *                                        new worker is started while every worker is busy and fewer than this
 *                                        many exist. A processor with more than one worker rejects the tasks in
 *                                        flight when it is destroyed.
 */
class TaskProcessor {
  constructor(workerPath, maximumActiveTasks, maximumWorkers) {
    this._workerPath = workerPath;
    this._maximumActiveTasks = maximumActiveTasks ?? Number.POSITIVE_INFINITY;
    this._maximumWorkers = Math.max(1, Math.floor(maximumWorkers ?? 1));
    this._workers = [];
    this._workerActiveCounts = new WeakMap();
    this._workerInitPromises = new WeakMap();
    this._secondaryWasmConfig = undefined;
    this._inFlightRejectors = new Set();
    this._compileOnMainThread = false;
    this._activeTasks = 0;
    this._nextID = 0;
    this._webAssemblyPromise = undefined;
  }

  get _worker() {
    return this._workers[0];
  }

  set _worker(worker) {
    this._workers = defined(worker) ? [worker] : [];
  }

  /**
   * Schedule a task to be processed by the web worker asynchronously.  If there are currently more
   * tasks active than the maximum set by the constructor, will immediately return undefined.
   * Otherwise, returns a promise that will resolve to the result posted back by the worker when
   * finished.
   *
   * @param {object} parameters Any input data that will be posted to the worker.
   * @param {object[]} [transferableObjects] An array of objects contained in parameters that should be
   *                                      transferred to the worker instead of copied.
   * @returns {Promise<object>|undefined} Either a promise that will resolve to the result when available, or undefined
   *                    if there are too many active tasks,
   *
   * @example
   * const taskProcessor = new Cesium.TaskProcessor('myWorkerPath');
   * const promise = taskProcessor.scheduleTask({
   *     someParameter : true,
   *     another : 'hello'
   * });
   * if (!Cesium.defined(promise)) {
   *     // too many active tasks - try again later
   * } else {
   *     promise.then(function(result) {
   *         // use the result of the task
   *     });
   * }
   */
  scheduleTask(parameters, transferableObjects) {
    if (!defined(this._worker)) {
      this._worker = createWorker(this._workerPath);
    }

    if (this._activeTasks >= this._maximumActiveTasks) {
      return undefined;
    }

    const worker = selectWorkerForTask(this);
    const state = { outerPromise: undefined };
    state.outerPromise = scheduleTask(
      this,
      worker,
      parameters,
      transferableObjects,
      state,
    );
    return state.outerPromise;
  }

  /**
   * Posts a message to a web worker with configuration to initialize loading
   * and compiling a web assembly module asynchronously, as well as an optional
   * fallback JavaScript module to use if Web Assembly is not supported.
   *
   * @param {object} [webAssemblyOptions] An object with the following properties:
   * @param {string} [webAssemblyOptions.modulePath] The path of the web assembly JavaScript wrapper module.
   * @param {string} [webAssemblyOptions.wasmBinaryFile] The path of the web assembly binary file.
   * @param {string} [webAssemblyOptions.fallbackModulePath] The path of the fallback JavaScript module to use if web assembly is not supported.
   * @param {boolean} [webAssemblyOptions.compileOnMainThread=false] If true, the binary is also compiled on the main thread, once per binary file, and the compiled module is posted to the worker with the binary.
   * @returns {Promise<*>} A promise that resolves to the result when the web worker has loaded and compiled the web assembly module and is ready to process tasks.
   *
   * @exception {RuntimeError} This browser does not support Web Assembly, and no backup module was provided
   */
  initWebAssemblyModule(webAssemblyOptions) {
    if (defined(this._webAssemblyPromise)) {
      return this._webAssemblyPromise;
    }
    this._compileOnMainThread =
      webAssemblyOptions?.compileOnMainThread === true;

    const init = async () => {
      const worker = (this._worker = createWorker(this._workerPath));

      // Installed before the first await for the reason runTask subscribes
      // early — the worker's `error` event is one-shot and the config below
      // costs a fetch — and this promise is cached for the lifetime of the
      // processor, so a lost event leaves every caller waiting on a promise
      // that can neither resolve nor reject.
      // Only the first settlement counts: a failure handler that fires after a
      // message resolved the promise cannot reject it.
      let settledAs;
      const promise = new Promise((resolve, reject) => {
        const fail = (error) => {
          settledAs ??= "rejected";
          reject(error);
        };
        worker.onmessage = function ({ data }) {
          if (defined(data)) {
            settledAs ??= "resolved";
            resolve(data.result);
          } else {
            fail(new RuntimeError("Could not configure wasm module"));
          }
        };
        worker.onerror = (event) => {
          const message = workerErrorMessage(this._workerPath, event);
          event?.preventDefault?.();
          console.error(message);
          fail(new RuntimeError(message));
        };
        worker.onmessageerror = () => {
          fail(new RuntimeError(workerMessageErrorMessage(this._workerPath)));
        };
      });
      promise.catch(() => {});

      const wasmConfig = await getWebAssemblyLoaderConfig(
        this,
        webAssemblyOptions,
      );
      const canTransfer = await Promise.resolve(canTransferArrayBuffer());
      // A worker failure can reject the init while the config and the probe
      // are awaited. The cached promise stays rejected, so posting would
      // configure a worker no caller can use and detach its binary. An init a
      // message already resolved still posts, because its callers go on to use
      // the worker.
      if (settledAs === "rejected") {
        return promise;
      }
      this._secondaryWasmConfig = {
        modulePath: wasmConfig.modulePath,
        wasmBinaryFile: wasmConfig.wasmBinaryFile,
        wasmBinary: undefined,
        wasmModule: wasmConfig.wasmModule,
      };
      let transferableObjects;
      const binary = wasmConfig.wasmBinary;
      if (defined(binary) && canTransfer) {
        transferableObjects = [binary];
      }

      const initMessage = {
        canTransferArrayBuffer: canTransfer,
        parameters: { webAssemblyConfig: wasmConfig },
      };
      try {
        worker.postMessage(initMessage, transferableObjects);
      } catch (err) {
        // Fallback when structured-cloning precompiled WebAssembly.Module fails across worker realms.
        if (err?.name === "DataCloneError" && defined(wasmConfig.wasmModule)) {
          this._secondaryWasmConfig.wasmModule = undefined;
          let fallbackBinary = wasmConfig.wasmBinary;
          let fallbackTransfers = transferableObjects;
          if (!defined(fallbackBinary) && defined(wasmConfig.wasmBinaryFile)) {
            fallbackBinary = await fetchWebAssemblyBinary(
              wasmConfig.wasmBinaryFile,
            );
            this._secondaryWasmConfig.wasmBinary = fallbackBinary;
            if (defined(fallbackBinary) && canTransfer) {
              fallbackTransfers = [fallbackBinary];
            }
          }
          worker.postMessage(
            {
              canTransferArrayBuffer: canTransfer,
              parameters: {
                webAssemblyConfig: {
                  ...wasmConfig,
                  wasmBinary: fallbackBinary,
                  wasmModule: undefined,
                },
              },
            },
            fallbackTransfers,
          );
        } else {
          throw err;
        }
      }

      return promise;
    };

    this._webAssemblyPromise = init();
    return this._webAssemblyPromise;
  }

  /**
   * Returns true if this object was destroyed; otherwise, false.
   * <br /><br />
   * If this object was destroyed, it should not be used; calling any function other than
   * <code>isDestroyed</code> will result in a {@link DeveloperError} exception.
   *
   * @returns {boolean} True if this object was destroyed; otherwise, false.
   *
   * @see TaskProcessor#destroy
   */
  isDestroyed() {
    return false;
  }

  /**
   * Destroys this object.  This will immediately terminate the Worker.
   * <br /><br />
   * Once an object is destroyed, it should not be used; calling any function other than
   * <code>isDestroyed</code> will result in a {@link DeveloperError} exception.
   */
  destroy() {
    for (let i = 0; i < this._workers.length; ++i) {
      this._workers[i].terminate();
    }
    if (this._maximumWorkers > 1 && this._inFlightRejectors.size > 0) {
      const destroyError = new RuntimeError(
        `TaskProcessor for ${this._workerPath} was destroyed while a task was in flight.`,
      );
      for (const rejectInFlight of [...this._inFlightRejectors]) {
        rejectInFlight(destroyError);
      }
      this._inFlightRejectors.clear();
    }
    return destroyObject(this);
  }
}

const createTaskListeners = (worker, workerPath, id, resolve, reject) => {
  const listeners = {};
  let settled = false;

  // The three listeners are removed together: the task settles once, and a
  // worker-level failure settles every task that worker is carrying.
  const removeListeners = () => {
    settled = true;
    worker.removeEventListener("message", listeners.message);
    worker.removeEventListener("error", listeners.error);
    worker.removeEventListener("messageerror", listeners.messageerror);
  };

  listeners.message = ({ data }) => {
    if (data.id !== id) {
      return;
    }

    if (defined(data.error)) {
      let error = data.error;
      if (error.name === "RuntimeError") {
        error = new RuntimeError(data.error.message);
        error.stack = data.error.stack;
      } else if (error.name === "DeveloperError") {
        error = new DeveloperError(data.error.message);
        error.stack = data.error.stack;
      } else if (error.name === "Error") {
        error = new Error(data.error.message);
        error.stack = data.error.stack;
      }
      taskCompletedEvent.raiseEvent(error);
      reject(error);
    } else {
      taskCompletedEvent.raiseEvent();
      resolve(data.result);
    }

    removeListeners();
  };

  // A worker that fails to load, is blocked, or throws at the top level posts
  // no message at all; without this the task promise never settles and the
  // active-task slot it holds is never released.
  listeners.error = (event) => {
    const message = workerErrorMessage(workerPath, event);
    // The rejection is this failure's handled channel. Left unmarked, the event
    // also reaches the page's global error handler, where it surfaces as an
    // uncaught error from a worker the caller already heard about.
    event?.preventDefault?.();
    console.error(message);
    const error = new RuntimeError(message);
    taskCompletedEvent.raiseEvent(error);
    reject(error);
    removeListeners();
  };

  listeners.messageerror = () => {
    const error = new RuntimeError(workerMessageErrorMessage(workerPath));
    taskCompletedEvent.raiseEvent(error);
    reject(error);
    removeListeners();
  };

  listeners.remove = removeListeners;
  listeners.isSettled = () => settled;

  return listeners;
};

const emptyTransferableObjectArray = [];

function initializeSecondaryWorker(processor, worker) {
  const secondaryConfig = processor._secondaryWasmConfig;
  if (!defined(secondaryConfig)) {
    return undefined;
  }
  const initPromise = (async () => {
    if (defined(processor._webAssemblyPromise)) {
      await processor._webAssemblyPromise;
    }
    let wasmConfigToSend = secondaryConfig;
    if (
      !defined(secondaryConfig.wasmModule) &&
      defined(secondaryConfig.wasmBinaryFile)
    ) {
      const arrayBuffer = await fetchWebAssemblyBinary(
        secondaryConfig.wasmBinaryFile,
      );
      const compiledModule = processor._compileOnMainThread
        ? await compileWasmModuleCached(
            secondaryConfig.wasmBinaryFile,
            arrayBuffer,
          )
        : undefined;
      if (defined(compiledModule)) {
        secondaryConfig.wasmModule = compiledModule;
        wasmConfigToSend = secondaryConfig;
      } else {
        wasmConfigToSend = {
          ...secondaryConfig,
          wasmBinary: arrayBuffer,
        };
      }
    }
    const initTransfers = defined(wasmConfigToSend.wasmBinary)
      ? [wasmConfigToSend.wasmBinary]
      : undefined;
    await runTaskOnWorker(
      processor,
      worker,
      { webAssemblyConfig: wasmConfigToSend },
      initTransfers,
      true,
    );
  })().catch((err) => {
    const idx = processor._workers?.indexOf(worker) ?? -1;
    if (idx > 0) {
      processor._workers.splice(idx, 1);
    }
    processor._workerActiveCounts?.delete(worker);
    processor._workerInitPromises?.delete(worker);
    if (typeof worker?.terminate === "function") {
      worker.terminate();
    }
    throw err;
  });
  processor._workerInitPromises.set(worker, initPromise);
  return initPromise;
}

function selectWorkerForTask(processor) {
  const workers = processor._workers;
  let leastLoaded = workers[0];
  let minLoad = processor._workerActiveCounts.get(leastLoaded) ?? 0;
  if (minLoad === 0) {
    return leastLoaded;
  }
  for (let i = 1; i < workers.length; ++i) {
    const candidate = workers[i];
    const load = processor._workerActiveCounts.get(candidate) ?? 0;
    if (load === 0) {
      return candidate;
    }
    if (load < minLoad) {
      leastLoaded = candidate;
      minLoad = load;
    }
  }
  if (workers.length < processor._maximumWorkers) {
    const extraWorker = createWorker(processor._workerPath);
    workers.push(extraWorker);
    initializeSecondaryWorker(processor, extraWorker);
    return extraWorker;
  }
  return leastLoaded;
}

function runTaskOnWorker(
  processor,
  worker,
  parameters,
  transferableObjects,
  isInternalInit = false,
  outerState = undefined,
) {
  // The worker was built synchronously by the caller and its `error` event is
  // one-shot, so the task subscribes before anything asynchronous happens.
  const id = processor._nextID++;
  let rejectTask;
  let taskListeners;
  let onDestroyed;
  const promise = new Promise((resolve, reject) => {
    const cleanupDestroyHook = () => {
      if (defined(onDestroyed)) {
        processor._inFlightRejectors.delete(onDestroyed);
      }
    };
    const wrappedResolve = (value) => {
      cleanupDestroyHook();
      resolve(value);
    };
    const wrappedReject = (error) => {
      cleanupDestroyHook();
      reject(error);
    };
    rejectTask = wrappedReject;
    taskListeners = createTaskListeners(
      worker,
      processor._workerPath,
      id,
      wrappedResolve,
      wrappedReject,
    );
    onDestroyed = (destroyError) => {
      if (!taskListeners.isSettled()) {
        outerState?.outerPromise?.catch(() => {});
        taskListeners.remove();
        wrappedReject(destroyError);
      }
    };
    processor._inFlightRejectors.add(onDestroyed);
    worker.addEventListener("message", taskListeners.message);
    worker.addEventListener("error", taskListeners.error);
    worker.addEventListener("messageerror", taskListeners.messageerror);
  });

  const secondaryInit = isInternalInit
    ? undefined
    : processor._workerInitPromises.get(worker);
  const readyPromise = defined(secondaryInit)
    ? Promise.all([
        Promise.resolve(canTransferArrayBuffer()),
        secondaryInit,
      ]).then(([canTransfer]) => canTransfer)
    : Promise.resolve(canTransferArrayBuffer());

  // The message is posted once the transferable-array capability is known, but
  // the promise is returned without waiting for it: that probe is a worker
  // round trip of its own, and a task whose worker is already failing must be
  // able to reject whatever the probe does.
  readyPromise
    .then((canTransfer) => {
      // A worker failure can settle the task while capability detection waits.
      // Posting afterward would execute rejected work and detach its input.
      if (taskListeners.isSettled()) {
        return;
      }
      if (!defined(transferableObjects)) {
        transferableObjects = emptyTransferableObjectArray;
      } else if (!canTransfer) {
        transferableObjects.length = 0;
      }

      // A one-worker processor posts to its worker as it is now, which
      // initWebAssemblyModule may have replaced since the task was scheduled;
      // a pool posts to the worker it chose.
      const target =
        processor._maximumWorkers === 1 ? processor._worker : worker;
      const taskMessage = {
        id: id,
        baseUrl: buildModuleUrl.getCesiumBaseUrl().url,
        parameters: parameters,
        canTransferArrayBuffer: canTransfer,
      };
      try {
        target.postMessage(taskMessage, transferableObjects);
      } catch (err) {
        if (
          err?.name === "DataCloneError" &&
          defined(parameters?.webAssemblyConfig?.wasmModule)
        ) {
          target.postMessage(
            {
              ...taskMessage,
              parameters: {
                ...parameters,
                webAssemblyConfig: {
                  ...parameters.webAssemblyConfig,
                  wasmModule: undefined,
                },
              },
            },
            transferableObjects,
          );
        } else {
          throw err;
        }
      }
    })
    // A probe that rejects, or a `postMessage` that throws on an uncloneable
    // parameter, settles the task the way the await used to. No listener has
    // fired on this route, so the subscriptions are released here.
    .catch((error) => {
      rejectTask(error);
      taskListeners.remove();
    });

  return promise;
}

async function scheduleTask(
  processor,
  worker,
  parameters,
  transferableObjects,
  outerState,
) {
  ++processor._activeTasks;
  processor._workerActiveCounts.set(
    worker,
    (processor._workerActiveCounts.get(worker) ?? 0) + 1,
  );

  try {
    return await runTaskOnWorker(
      processor,
      worker,
      parameters,
      transferableObjects,
      false,
      outerState,
    );
  } finally {
    --processor._activeTasks;
    const remaining = (processor._workerActiveCounts.get(worker) ?? 1) - 1;
    processor._workerActiveCounts.set(worker, Math.max(0, remaining));
  }
}

/**
 * An event that's raised when a task is completed successfully.  Event handlers are passed
 * the error object is a task fails.
 *
 * @type {Event}
 *
 * @private
 */
TaskProcessor.taskCompletedEvent = taskCompletedEvent;

// exposed for testing purposes
TaskProcessor._defaultWorkerModulePrefix = "Workers/";
TaskProcessor._workerModulePrefix = TaskProcessor._defaultWorkerModulePrefix;
TaskProcessor._canTransferArrayBuffer = undefined;
TaskProcessor._wasmModuleCache = new Map();
TaskProcessor._warmUpTransferCapability = () => {
  if (typeof Worker !== "undefined") {
    void canTransferArrayBuffer();
  }
};
export default TaskProcessor;
