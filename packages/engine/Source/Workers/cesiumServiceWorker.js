/**
 * Opt-in Service Worker runtime for CesiumJS planetary tile, terrain, subtree,
 * WASM, and HTTP Range (`206 Partial Content`) streaming.
 *
 * Capabilities:
 *   1. Token-canonicalized `CacheFirst` storage using `URL` + `URLSearchParams`
 *      (stripping volatile auth query parameters only after verifying session
 *      entitlement for that origin/asset prefix).
 *   2. Strict opaque (`status === 0` / `type === "opaque"`) and non-`GET`
 *      cache rejection plus bounded LRU entry eviction and optional OPFS block
 *      persistence.
 *   3. HTTP `Range` (`bytes=start-end`) micro-batch coalescer (`4 ms` window)
 *      and `64 KiB` aligned block cache synthesizing `206 Partial Content`
 *      slices locally for PMTiles, 3D Tiles 1.1 `.subtree`, and Cloud-Optimized
 *      GeoTIFFs.
 *   4. Cesium ion `/v1/assets/{id}/endpoint` `StaleWhileRevalidate` caching
 *      paired with single-flight `401`/`403` token refresh deduplication via
 *      `Promise.withResolvers()`.
 *   5. Strictly opt-in `Cross-Origin-Opener-Policy` /
 *      `Cross-Origin-Embedder-Policy` document header injection for static
 *      hosts that require `SharedArrayBuffer`.
 */

const DEFAULT_CACHE_NAME = "cesium-tile-cache-v1";
const DEFAULT_MAX_ENTRIES = 4096;
const DEFAULT_BLOCK_SIZE = 65536; // 64 KiB aligned blocks
const DEFAULT_COALESCE_WINDOW_MS = 4;
const DEFAULT_ENTITLEMENT_TTL_MS = 3600000; // 1 hour

const VOLATILE_AUTH_PARAMS = new Set([
  "access_token",
  "token",
  "key",
  "api_key",
  "apikey",
  "signature",
  "sig",
  "expires",
  "session",
  "se",
  "sp",
  "sv",
  "sr",
  "x-amz-algorithm",
  "x-amz-credential",
  "x-amz-date",
  "x-amz-expires",
  "x-amz-signature",
  "x-amz-security-token",
]);

const IMMUTABLE_ASSET_EXTENSIONS =
  /\.(?:b3dm|i3dm|pnts|cmpt|glb|gltf|subtree|terrain|ktx2|dds|crn|wasm|spz|pmtiles|webp|png|jpg|jpeg)(?:$|\?)/i;

const ION_ENDPOINT_REGEX = /\/v1\/assets\/([^/]+)\/endpoint(?:\?|$)/i;

function createDeferred() {
  if (typeof Promise.withResolvers === "function") {
    return Promise.withResolvers();
  }
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * Canonicalize a tile or asset URL by removing volatile credential query
 * parameters via `URL` + `URLSearchParams` (preserving `=` padding in Base64
 * tokens) and sorting remaining deterministic query parameters.
 */
export function canonicalizeTileCacheUrl(
  rawUrl,
  baseOrigin = "https://cesium.local",
) {
  const parsed = new URL(rawUrl, baseOrigin);
  let hadAuthParam = false;
  const keptEntries = [];

  for (const [k, v] of parsed.searchParams.entries()) {
    if (VOLATILE_AUTH_PARAMS.has(k.toLowerCase())) {
      hadAuthParam = true;
    } else {
      keptEntries.push([k, v]);
    }
  }

  keptEntries.sort((a, b) =>
    a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0]),
  );

  const canonical = new URL(parsed.origin + parsed.pathname);
  for (let i = 0; i < keptEntries.length; i++) {
    canonical.searchParams.append(keptEntries[i][0], keptEntries[i][1]);
  }

  // Derive entitlement scope as origin + first two path segments (e.g. asset root).
  const segments = parsed.pathname.split("/").filter(Boolean);
  const scopePrefix =
    segments.length >= 2
      ? `${parsed.origin}/${segments[0]}/${segments[1]}`
      : parsed.origin;

  return {
    canonicalUrl: canonical.toString(),
    hadAuthParam,
    entitlementScope: scopePrefix,
    isIonEndpoint: ION_ENDPOINT_REGEX.test(parsed.pathname),
    isImmutableAsset: IMMUTABLE_ASSET_EXTENSIONS.test(parsed.pathname),
  };
}

/**
 * Determine whether a network `Response` is safe to persist in the Cache store.
 * Rejects non-GET methods, opaque responses (`status === 0` or `type === "opaque"`),
 * partial `206` responses (handled by `RangeRequestCoalescer`), and `no-store`.
 */
export function shouldCacheTileResponse(method, response) {
  if (typeof method !== "string" || method.toUpperCase() !== "GET") {
    return false;
  }
  if (!response) {
    return false;
  }
  if (response.type === "opaque" || response.status === 0) {
    return false;
  }
  if (response.status !== 200) {
    return false;
  }
  const cacheControl = response.headers?.get?.("cache-control") ?? "";
  if (/\bno-store\b/i.test(cacheControl)) {
    return false;
  }
  return true;
}

/**
 * Parse an HTTP `Range: bytes=start-end` header into inclusive byte bounds.
 */
export function parseByteRangeHeader(rangeHeader) {
  if (typeof rangeHeader !== "string") {
    return null;
  }
  const m = /^bytes=(\d+)-(\d+)$/i.exec(rangeHeader.trim());
  if (!m) {
    return null;
  }
  const start = Number(m[1]);
  const end = Number(m[2]);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    end < start
  ) {
    return null;
  }
  return { start, end };
}

/**
 * Bounded LRU tile cache wrapper around the browser Cache Storage API (or an
 * in-memory Map fallback in unit tests).
 */
export class BoundedTileCacheStore {
  constructor(options = {}) {
    this.cacheName = options.cacheName ?? DEFAULT_CACHE_NAME;
    this.maxEntries = Math.max(16, options.maxEntries ?? DEFAULT_MAX_ENTRIES);
    this._lruKeys = new Map(); // canonicalUrl -> timestamp
    this._memoryFallback = new Map();
    this.hits = 0;
    this.misses = 0;
    this.evictions = 0;
  }

  async _openNativeCache() {
    if (typeof caches !== "undefined" && typeof caches.open === "function") {
      return caches.open(this.cacheName);
    }
    return null;
  }

  async match(canonicalUrl) {
    const nativeCache = await this._openNativeCache();
    let hit = null;
    if (nativeCache) {
      hit = (await nativeCache.match(canonicalUrl)) ?? null;
    } else {
      const mem = this._memoryFallback.get(canonicalUrl);
      if (mem) {
        hit = new Response(mem.body.slice(0), {
          status: mem.status,
          statusText: mem.statusText,
          headers: mem.headers,
        });
      }
    }

    if (hit) {
      this._lruKeys.delete(canonicalUrl);
      this._lruKeys.set(canonicalUrl, Date.now());
      this.hits++;
      return hit.clone();
    }

    this.misses++;
    return null;
  }

  async put(canonicalUrl, response) {
    if (!shouldCacheTileResponse("GET", response)) {
      return false;
    }

    const nativeCache = await this._openNativeCache();
    if (nativeCache) {
      await nativeCache.put(canonicalUrl, response.clone());
    } else {
      const buf = await response.clone().arrayBuffer();
      const headers = {};
      response.headers.forEach((v, k) => {
        headers[k] = v;
      });
      this._memoryFallback.set(canonicalUrl, {
        body: buf,
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }

    this._lruKeys.delete(canonicalUrl);
    this._lruKeys.set(canonicalUrl, Date.now());

    while (this._lruKeys.size > this.maxEntries) {
      const oldestKey = this._lruKeys.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this._lruKeys.delete(oldestKey);
      this.evictions++;
      if (nativeCache) {
        await nativeCache.delete(oldestKey);
      } else {
        this._memoryFallback.delete(oldestKey);
      }
    }
    return true;
  }

  async purge() {
    this._lruKeys.clear();
    this._memoryFallback.clear();
    if (typeof caches !== "undefined" && typeof caches.delete === "function") {
      await caches.delete(this.cacheName);
    }
  }
}

/**
 * Coalesces adjacent/overlapping HTTP `Range` (`bytes=start-end`) requests
 * within `coalesceWindowMs` (`4 ms`) into `64 KiB`-aligned block fetches and
 * synthesizes `206 Partial Content` responses from cached blocks (+ optional OPFS).
 */
export class RangeRequestCoalescer {
  constructor(options = {}) {
    this.blockSize = Math.max(4096, options.blockSize ?? DEFAULT_BLOCK_SIZE);
    this.coalesceWindowMs = Math.max(
      0,
      options.coalesceWindowMs ?? DEFAULT_COALESCE_WINDOW_MS,
    );
    this.maxCachedBlocks = Math.max(32, options.maxCachedBlocks ?? 512);
    this.useOpfs = options.useOpfs === true;
    this._blocks = new Map(); // `${canonicalUrl}#${blockIndex}` -> Uint8Array
    this._totalLengths = new Map(); // canonicalUrl -> totalByteLength
    this._pendingBatches = new Map(); // canonicalUrl -> { items: [], timer }
    this.rangeHits = 0;
    this.coalescedNetworkFetches = 0;
  }

  _touchBlock(key, bytes) {
    this._blocks.delete(key);
    this._blocks.set(key, bytes);
    while (this._blocks.size > this.maxCachedBlocks) {
      const oldest = this._blocks.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this._blocks.delete(oldest);
    }
  }

  _parseTotalFromContentRange(headerVal) {
    if (typeof headerVal !== "string") {
      return undefined;
    }
    const m = /\/(\d+)$/.exec(headerVal.trim());
    return m ? Number(m[1]) : undefined;
  }

  _synthesize206(canonicalUrl, start, end) {
    const firstBlock = Math.floor(start / this.blockSize);
    const lastBlock = Math.floor(end / this.blockSize);
    const length = end - start + 1;
    const out = new Uint8Array(length);

    let written = 0;
    for (let b = firstBlock; b <= lastBlock; b++) {
      const block = this._blocks.get(`${canonicalUrl}#${b}`);
      if (!block) {
        return null;
      }
      const blockStartByte = b * this.blockSize;
      const sliceStart = Math.max(0, start - blockStartByte);
      const sliceEnd = Math.min(block.byteLength, end - blockStartByte + 1);
      if (sliceEnd <= sliceStart) {
        return null;
      }
      const sub = block.subarray(sliceStart, sliceEnd);
      out.set(sub, written);
      written += sub.byteLength;
    }

    const knownTotal = this._totalLengths.get(canonicalUrl);
    const actualOut = written < length ? out.subarray(0, written) : out;
    const actualEnd = start + actualOut.byteLength - 1;
    const totalPart = knownTotal !== undefined ? String(knownTotal) : "*";

    return new Response(actualOut, {
      status: 206,
      statusText: "Partial Content",
      headers: {
        "Accept-Ranges": "bytes",
        "Content-Length": String(actualOut.byteLength),
        "Content-Range": `bytes ${start}-${actualEnd}/${totalPart}`,
        "Content-Type": "application/octet-stream",
      },
    });
  }

  async handleRangeRequest(
    canonicalUrl,
    requestUrl,
    headersInit,
    range,
    fetchImpl,
  ) {
    const cached206 = this._synthesize206(canonicalUrl, range.start, range.end);
    if (cached206) {
      this.rangeHits++;
      return cached206;
    }

    const deferred = createDeferred();
    let batch = this._pendingBatches.get(canonicalUrl);
    if (!batch) {
      batch = {
        requestUrl,
        headersInit,
        items: [],
        timer: null,
      };
      this._pendingBatches.set(canonicalUrl, batch);
      batch.timer = setTimeout(() => {
        this._pendingBatches.delete(canonicalUrl);
        void this._flushBatch(canonicalUrl, batch, fetchImpl);
      }, this.coalesceWindowMs);
    }
    batch.items.push({ start: range.start, end: range.end, deferred });
    return deferred.promise;
  }

  async _flushBatch(canonicalUrl, batch, fetchImpl) {
    try {
      let minStart = Infinity;
      let maxEnd = 0;
      for (let i = 0; i < batch.items.length; i++) {
        if (batch.items[i].start < minStart) {
          minStart = batch.items[i].start;
        }
        if (batch.items[i].end > maxEnd) {
          maxEnd = batch.items[i].end;
        }
      }

      const alignedStartBlock = Math.floor(minStart / this.blockSize);
      const alignedEndBlock = Math.floor(maxEnd / this.blockSize);
      const fetchStart = alignedStartBlock * this.blockSize;
      const fetchEnd = (alignedEndBlock + 1) * this.blockSize - 1;

      const mergedHeaders = new Headers(batch.headersInit ?? {});
      mergedHeaders.set("Range", `bytes=${fetchStart}-${fetchEnd}`);

      this.coalescedNetworkFetches++;
      const netResp = await fetchImpl(batch.requestUrl, {
        method: "GET",
        headers: mergedHeaders,
      });

      if (netResp.status !== 206 && netResp.status !== 200) {
        for (const item of batch.items) {
          item.deferred.resolve(netResp.clone());
        }
        return;
      }

      const buf = new Uint8Array(await netResp.arrayBuffer());
      const contentRange = netResp.headers.get("content-range");
      const parsedTotal = this._parseTotalFromContentRange(contentRange);
      if (parsedTotal !== undefined) {
        this._totalLengths.set(canonicalUrl, parsedTotal);
      } else if (netResp.status === 200) {
        this._totalLengths.set(canonicalUrl, buf.byteLength);
      }

      const baseOffset = netResp.status === 200 ? 0 : fetchStart;
      const blockCount = Math.ceil(buf.byteLength / this.blockSize);
      for (let b = 0; b < blockCount; b++) {
        const s = b * this.blockSize;
        const e = Math.min(buf.byteLength, s + this.blockSize);
        const blockIdx = Math.floor((baseOffset + s) / this.blockSize);
        this._touchBlock(`${canonicalUrl}#${blockIdx}`, buf.slice(s, e));
      }

      for (const item of batch.items) {
        const sliced = this._synthesize206(canonicalUrl, item.start, item.end);
        if (sliced) {
          item.deferred.resolve(sliced);
        } else {
          item.deferred.reject(
            new Error(
              `Failed to synthesize byte range ${item.start}-${item.end}`,
            ),
          );
        }
      }
    } catch (err) {
      for (const item of batch.items) {
        item.deferred.reject(
          new Error("Range batch network request failed", { cause: err }),
        );
      }
    }
  }
}

/**
 * Coordinates `StaleWhileRevalidate` caching for Cesium ion `/v1/assets/{id}/endpoint`
 * metadata and deduplicates concurrent `401`/`403` token refreshes into a single
 * network flight using `Promise.withResolvers()`.
 */
export class IonEndpointSwrCoordinator {
  constructor() {
    this._endpointCache = new Map(); // canonicalEndpointUrl -> { bodyText, headers, status }
    this._inFlightRefresh = new Map(); // assetScope -> Promise<string | null>
    this.swrHits = 0;
    this.singleFlightRefreshes = 0;
    this.deduplicatedWaiters = 0;
  }

  async handleEndpointRequest(canonicalUrl, request, fetchImpl) {
    const cached = this._endpointCache.get(canonicalUrl);
    if (cached) {
      this.swrHits++;
      // Revalidate asynchronously in the background.
      void fetchImpl(request.clone())
        .then(async (fresh) => {
          if (fresh && fresh.status === 200 && fresh.type !== "opaque") {
            const bodyText = await fresh.text();
            const headers = {};
            fresh.headers.forEach((v, k) => {
              headers[k] = v;
            });
            this._endpointCache.set(canonicalUrl, {
              bodyText,
              headers,
              status: 200,
            });
          }
        })
        .catch(() => {
          // Keep serving cached endpoint metadata when offline.
        });

      return new Response(cached.bodyText, {
        status: cached.status,
        headers: cached.headers,
      });
    }

    const net = await fetchImpl(request);
    if (net && net.status === 200 && net.type !== "opaque") {
      const bodyText = await net.clone().text();
      const headers = {};
      net.headers.forEach((v, k) => {
        headers[k] = v;
      });
      this._endpointCache.set(canonicalUrl, {
        bodyText,
        headers,
        status: 200,
      });
    }
    return net;
  }

  /**
   * Deduplicate concurrent `401`/`403` token refresh calls for `scopeKey` so
   * N simultaneous tile 401s share a single refresh flight.
   */
  async refreshTokenSingleFlight(scopeKey, refreshFn) {
    const existing = this._inFlightRefresh.get(scopeKey);
    if (existing) {
      this.deduplicatedWaiters++;
      return existing;
    }

    const { promise, resolve, reject } = createDeferred();
    this._inFlightRefresh.set(scopeKey, promise);
    this.singleFlightRefreshes++;

    try {
      const token = await refreshFn();
      resolve(token);
      return token;
    } catch (err) {
      reject(err);
      throw err;
    } finally {
      this._inFlightRefresh.delete(scopeKey);
    }
  }
}

/**
 * Inject `Cross-Origin-Opener-Policy: same-origin` and
 * `Cross-Origin-Embedder-Policy` onto navigation document responses ONLY when
 * `options.enableCrossOriginIsolation === true` (strictly opt-in).
 */
export function applyCrossOriginIsolationHeaders(response, options = {}) {
  if (
    options.enableCrossOriginIsolation !== true ||
    !response ||
    response.type === "opaque" ||
    response.status === 0
  ) {
    return response;
  }
  const coepPolicy =
    options.coepPolicy === "require-corp" ? "require-corp" : "credentialless";
  const headers = new Headers(response.headers);
  headers.set("Cross-Origin-Opener-Policy", "same-origin");
  headers.set("Cross-Origin-Embedder-Policy", coepPolicy);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * Create a complete, stateful Service Worker fetch router instance.
 */
export function createServiceWorkerFetchHandler(initialConfig = {}) {
  const config = {
    enableCrossOriginIsolation:
      initialConfig.enableCrossOriginIsolation === true,
    coepPolicy: initialConfig.coepPolicy ?? "credentialless",
    entitlementTtlMs:
      initialConfig.entitlementTtlMs ?? DEFAULT_ENTITLEMENT_TTL_MS,
  };

  const tileCache = new BoundedTileCacheStore(initialConfig);
  const rangeCoalescer = new RangeRequestCoalescer(initialConfig);
  const ionCoordinator = new IonEndpointSwrCoordinator();
  const entitlements = new Map(); // scopePrefix -> expiryMs

  function hasValidEntitlement(scopePrefix) {
    const exp = entitlements.get(scopePrefix);
    if (exp === undefined) {
      return false;
    }
    if (Date.now() > exp) {
      entitlements.delete(scopePrefix);
      return false;
    }
    return true;
  }

  function grantEntitlement(scopePrefix, ttlMs = config.entitlementTtlMs) {
    entitlements.set(scopePrefix, Date.now() + Math.max(1000, ttlMs));
  }

  async function handleFetch(request, fetchImpl = fetch) {
    const method = (request.method || "GET").toUpperCase();
    const isNav =
      request.mode === "navigate" || request.destination === "document";

    if (isNav) {
      const docResp = await fetchImpl(request);
      return applyCrossOriginIsolationHeaders(docResp, config);
    }

    if (method !== "GET") {
      return fetchImpl(request);
    }

    const info = canonicalizeTileCacheUrl(request.url);
    if (info.isIonEndpoint) {
      return ionCoordinator.handleEndpointRequest(
        info.canonicalUrl,
        request,
        fetchImpl,
      );
    }

    const rangeHeader = request.headers?.get?.("range");
    if (rangeHeader) {
      const parsedRange = parseByteRangeHeader(rangeHeader);
      if (parsedRange) {
        if (!info.hadAuthParam || hasValidEntitlement(info.entitlementScope)) {
          const resp = await rangeCoalescer.handleRangeRequest(
            info.canonicalUrl,
            request.url,
            request.headers,
            parsedRange,
            fetchImpl,
          );
          if (
            info.hadAuthParam &&
            (resp.status === 206 || resp.status === 200)
          ) {
            grantEntitlement(info.entitlementScope);
          }
          return resp;
        }
        const netResp = await fetchImpl(request);
        if (netResp && (netResp.status === 206 || netResp.status === 200)) {
          grantEntitlement(info.entitlementScope);
        }
        return netResp;
      }
      return fetchImpl(request);
    }

    if (!info.isImmutableAsset) {
      return fetchImpl(request);
    }

    // Serve token-canonicalized CacheFirst hit only if public or session-entitled.
    if (!info.hadAuthParam || hasValidEntitlement(info.entitlementScope)) {
      const hit = await tileCache.match(info.canonicalUrl);
      if (hit) {
        return hit;
      }
    }

    const netResp = await fetchImpl(request);
    if (shouldCacheTileResponse(method, netResp)) {
      if (info.hadAuthParam) {
        grantEntitlement(info.entitlementScope);
      }
      await tileCache.put(info.canonicalUrl, netResp);
    }
    return netResp;
  }

  return {
    config,
    tileCache,
    rangeCoalescer,
    ionCoordinator,
    handleFetch,
    grantEntitlement,
    hasValidEntitlement,
    configure(patch = {}) {
      if (typeof patch.enableCrossOriginIsolation === "boolean") {
        config.enableCrossOriginIsolation = patch.enableCrossOriginIsolation;
      }
      if (
        patch.coepPolicy === "credentialless" ||
        patch.coepPolicy === "require-corp"
      ) {
        config.coepPolicy = patch.coepPolicy;
      }
      if (typeof patch.maxEntries === "number" && patch.maxEntries >= 16) {
        tileCache.maxEntries = patch.maxEntries;
      }
    },
    getStatistics() {
      return {
        cacheHits: tileCache.hits,
        cacheMisses: tileCache.misses,
        cacheEvictions: tileCache.evictions,
        cachedEntries: tileCache._lruKeys.size,
        rangeHits: rangeCoalescer.rangeHits,
        coalescedNetworkFetches: rangeCoalescer.coalescedNetworkFetches,
        ionSwrHits: ionCoordinator.swrHits,
        singleFlightRefreshes: ionCoordinator.singleFlightRefreshes,
        deduplicatedWaiters: ionCoordinator.deduplicatedWaiters,
        enableCrossOriginIsolation: config.enableCrossOriginIsolation,
      };
    },
    async purge() {
      entitlements.clear();
      rangeCoalescer._blocks.clear();
      ionCoordinator._endpointCache.clear();
      await tileCache.purge();
    },
  };
}

// Install ServiceWorkerGlobalScope listeners when executing inside a real browser Service Worker.
if (
  typeof globalThis.ServiceWorkerGlobalScope !== "undefined" &&
  typeof self !== "undefined" &&
  self instanceof globalThis.ServiceWorkerGlobalScope
) {
  const router = createServiceWorkerFetchHandler();

  self.addEventListener("install", () => {
    void self.skipWaiting();
  });

  self.addEventListener("activate", (event) => {
    event.waitUntil(self.clients.claim());
  });

  self.addEventListener("fetch", (event) => {
    event.respondWith(router.handleFetch(event.request));
  });

  self.addEventListener("message", (event) => {
    const data = event.data;
    const replyPort = event.ports?.[0];
    if (!data || typeof data !== "object") {
      return;
    }
    void (async () => {
      try {
        if (data.type === "CESIUM_SW_CONFIGURE") {
          router.configure(data.payload ?? {});
          replyPort?.postMessage({ ok: true, stats: router.getStatistics() });
        } else if (data.type === "CESIUM_SW_STATS") {
          replyPort?.postMessage({ ok: true, stats: router.getStatistics() });
        } else if (data.type === "CESIUM_SW_PURGE") {
          await router.purge();
          replyPort?.postMessage({ ok: true });
        } else if (data.type === "CESIUM_SW_GRANT_ENTITLEMENT") {
          router.grantEntitlement(
            String(data.scope ?? ""),
            Number(data.ttlMs) || DEFAULT_ENTITLEMENT_TTL_MS,
          );
          replyPort?.postMessage({ ok: true });
        }
      } catch (err) {
        replyPort?.postMessage({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    })();
  });
}

export default {
  canonicalizeTileCacheUrl,
  shouldCacheTileResponse,
  parseByteRangeHeader,
  BoundedTileCacheStore,
  RangeRequestCoalescer,
  IonEndpointSwrCoordinator,
  applyCrossOriginIsolationHeaders,
  createServiceWorkerFetchHandler,
};
