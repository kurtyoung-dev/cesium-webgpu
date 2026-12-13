import { defined } from "@cesium/core";
import RequestErrorEvent from "./RequestErrorEvent.js";
import TrustedServers from "./TrustedServers.js";

// The fetch transport of Resource: requests Resource would send with
// XMLHttpRequest are sent with fetch instead, with an AbortController for
// cancellation and the standard priority hint for throttled requests far from
// the camera. It is off until Resource.useFetchTransport is set to true; while
// it is off nothing here runs and every counter stays 0.

const NativeXMLHttpRequest =
  typeof XMLHttpRequest !== "undefined" ? XMLHttpRequest : undefined;

// The request priority (a distance in meters for a tile) from which a
// throttled request is sent with the "low" priority hint.
const LOW_PRIORITY_DISTANCE_THRESHOLD = 25000.0;

let fetchTransportEnabled = false;
let activeTransportContext = null;
const transportTelemetry = {
  fetchRequests: 0,
  xhrFallbackRequests: 0,
  abortedFetchRequests: 0,
  lowPriorityFetchRequests: 0,
  highPriorityFetchRequests: 0,
};

/**
 * Runs <code>fn</code> with the request being loaded and its explicit priority
 * hint visible to the fetch transport, so the loader keeps its own arguments.
 *
 * @private
 */
function withRequestTransportContext(request, fetchPriority, fn) {
  const prev = activeTransportContext;
  activeTransportContext = { request, fetchPriority };
  try {
    return fn();
  } finally {
    activeTransportContext = prev;
  }
}

// A spec that replaces XMLHttpRequest expects its stand-in to carry the
// request, so the transport leaves such a request to XMLHttpRequest.
function isXhrOverriddenByTest() {
  if (typeof window !== "undefined" && "XMLHttpRequest" in window) {
    const current = window.XMLHttpRequest;
    if (current !== NativeXMLHttpRequest) {
      return true;
    }
    if (current && typeof current.and === "object") {
      return true;
    }
  }
  return false;
}

function isLocalFileProtocol(url) {
  if (typeof url === "string" && url.indexOf("file://") === 0) {
    return true;
  }
  if (
    typeof window !== "undefined" &&
    window.location &&
    window.location.origin === "file://"
  ) {
    return true;
  }
  return false;
}

/**
 * Resolve the standard Fetch Priority hint (`"low"` | `"high"` | `undefined`)
 * for a scheduled request. Uses the standard `priority` key (never the
 * deprecated `importance` key) so background/distant prefetch tiles yield
 * bandwidth to foreground visible tiles.
 *
 * @private
 */
function resolveFetchPriority(request, explicitPriority) {
  if (
    explicitPriority === "low" ||
    explicitPriority === "high" ||
    explicitPriority === "auto"
  ) {
    return explicitPriority;
  }
  if (
    defined(request) &&
    request.throttle === true &&
    typeof request.priority === "number" &&
    Number.isFinite(request.priority) &&
    request.priority >= LOW_PRIORITY_DISTANCE_THRESHOLD
  ) {
    return "low";
  }
  return undefined;
}

function collectFetchResponseHeaders(headers) {
  const out = {};
  if (headers && typeof headers.forEach === "function") {
    headers.forEach((value, key) => {
      out[key] = value;
    });
  }
  return out;
}

async function extractErrorPayload(response, responseType) {
  try {
    if (responseType === "arraybuffer") {
      return await response.arrayBuffer();
    }
    if (responseType === "blob") {
      return await response.blob();
    }
    if (responseType === "json") {
      const txt = await response.text();
      try {
        return JSON.parse(txt);
      } catch {
        return txt;
      }
    }
    return await response.text();
  } catch {
    return undefined;
  }
}

/**
 * Sends one request with fetch and settles <code>deferred</code> the way the
 * XMLHttpRequest loader does. Returns a handle whose <code>abort</code> cancels
 * the request.
 *
 * @private
 */
function loadWithFetchTransport(
  url,
  responseType,
  method,
  data,
  headers,
  deferred,
  request,
  explicitPriority,
) {
  const controller = new AbortController();
  const externalSignal = request?.abortSignal;
  let aborted = Boolean(externalSignal?.aborted);
  if (aborted) {
    controller.abort(externalSignal.reason);
  }
  let removeExternalListener;
  let fetchSignal = controller.signal;
  if (defined(externalSignal)) {
    if (
      typeof AbortSignal !== "undefined" &&
      typeof AbortSignal.any === "function"
    ) {
      fetchSignal = AbortSignal.any([controller.signal, externalSignal]);
    } else if (
      !aborted &&
      typeof externalSignal.addEventListener === "function"
    ) {
      const onExternalAbort = () => {
        controller.abort(externalSignal.reason);
      };
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      removeExternalListener = () => {
        externalSignal.removeEventListener?.("abort", onExternalAbort);
      };
    }
  }

  const upperMethod = (method ?? "GET").toUpperCase();
  const init = {
    method: upperMethod,
    signal: fetchSignal,
    credentials: TrustedServers.contains(url) ? "include" : "same-origin",
  };

  if (defined(headers) && Object.keys(headers).length > 0) {
    init.headers = headers;
  }

  if (defined(data) && upperMethod !== "GET" && upperMethod !== "HEAD") {
    init.body = data;
  }

  const priorityHint = resolveFetchPriority(request, explicitPriority);
  if (priorityHint !== undefined) {
    init.priority = priorityHint;
    if (priorityHint === "low") {
      transportTelemetry.lowPriorityFetchRequests++;
    } else if (priorityHint === "high") {
      transportTelemetry.highPriorityFetchRequests++;
    }
  }

  transportTelemetry.fetchRequests++;

  fetch(url, init)
    .then(
      async (response) => {
        if (aborted || fetchSignal.aborted) {
          return;
        }

        if (response.status < 200 || response.status >= 300) {
          const responseHeaders = collectFetchResponseHeaders(response.headers);
          const errorBody = await extractErrorPayload(response, responseType);
          deferred.reject(
            new RequestErrorEvent(response.status, errorBody, responseHeaders),
          );
          return;
        }

        if (upperMethod === "HEAD" || upperMethod === "OPTIONS") {
          deferred.resolve(collectFetchResponseHeaders(response.headers));
          return;
        }

        if (response.status === 204) {
          deferred.resolve(undefined);
          return;
        }

        try {
          switch (responseType) {
            case "arraybuffer": {
              const ab = await response.arrayBuffer();
              deferred.resolve(ab);
              break;
            }
            case "blob": {
              const blob = await response.blob();
              deferred.resolve(blob);
              break;
            }
            case "json": {
              const parsed = await response.json();
              deferred.resolve(parsed);
              break;
            }
            case "":
            case "text":
            case undefined: {
              const txt = await response.text();
              deferred.resolve(txt);
              break;
            }
            default: {
              const fallbackBuffer = await response.arrayBuffer();
              deferred.resolve(fallbackBuffer);
              break;
            }
          }
        } catch (parseErr) {
          if (aborted || fetchSignal.aborted) {
            return;
          }
          deferred.reject(parseErr);
        }
      },
      () => {
        if (aborted || fetchSignal.aborted) {
          return;
        }
        deferred.reject(new RequestErrorEvent());
      },
    )
    .finally(() => {
      removeExternalListener?.();
    });

  return {
    abort() {
      if (!aborted) {
        aborted = true;
        transportTelemetry.abortedFetchRequests++;
        removeExternalListener?.();
        controller.abort();
      }
    },
    signal: fetchSignal,
    isFetchTransport: true,
  };
}

/**
 * Sends the request with fetch when the transport can carry it and returns
 * the abort handle; otherwise counts the request as left to XMLHttpRequest and
 * returns undefined. A request for an XML document, with an overridden MIME
 * type or for a <code>file:</code> url, and every request while a spec has
 * replaced XMLHttpRequest, is left to XMLHttpRequest where it exists.
 * Resource calls this only while the fetch transport is enabled.
 *
 * @private
 */
function loadWithFetchTransportIfPossible(
  url,
  responseType,
  method,
  data,
  headers,
  deferred,
  overrideMimeType,
) {
  const noXhr = typeof XMLHttpRequest === "undefined";
  const canUseFetch =
    typeof fetch === "function" &&
    (noXhr ||
      (responseType !== "document" &&
        !defined(overrideMimeType) &&
        !isLocalFileProtocol(url) &&
        !isXhrOverriddenByTest()));
  if (!canUseFetch) {
    transportTelemetry.xhrFallbackRequests++;
    return undefined;
  }
  return loadWithFetchTransport(
    url,
    responseType,
    method,
    data,
    headers,
    deferred,
    activeTransportContext?.request,
    activeTransportContext?.fetchPriority,
  );
}

/**
 * Turns the fetch transport on (<code>true</code>) or off (anything else).
 *
 * @private
 */
function setFetchTransportEnabled(enabled) {
  fetchTransportEnabled = enabled === true;
}

/**
 * @returns {boolean} Whether the fetch transport is on.
 *
 * @private
 */
function isFetchTransportEnabled() {
  return fetchTransportEnabled;
}

/**
 * @returns {object} A copy of the transport's request counters.
 *
 * @private
 */
function getTransportTelemetry() {
  return { ...transportTelemetry };
}

/**
 * Sets every request counter back to 0.
 *
 * @private
 */
function resetTransportTelemetry() {
  transportTelemetry.fetchRequests = 0;
  transportTelemetry.xhrFallbackRequests = 0;
  transportTelemetry.abortedFetchRequests = 0;
  transportTelemetry.lowPriorityFetchRequests = 0;
  transportTelemetry.highPriorityFetchRequests = 0;
}

export {
  LOW_PRIORITY_DISTANCE_THRESHOLD,
  withRequestTransportContext,
  resolveFetchPriority,
  loadWithFetchTransport,
  loadWithFetchTransportIfPossible,
  setFetchTransportEnabled,
  isFetchTransportEnabled,
  getTransportTelemetry,
  resetTransportTelemetry,
};

// Namespace default export for build system barrel compatibility
const ResourceFetchTransport = Object.freeze({
  LOW_PRIORITY_DISTANCE_THRESHOLD,
  withRequestTransportContext,
  resolveFetchPriority,
  loadWithFetchTransport,
  loadWithFetchTransportIfPossible,
  setFetchTransportEnabled,
  isFetchTransportEnabled,
  getTransportTelemetry,
  resetTransportTelemetry,
});
export default ResourceFetchTransport;
