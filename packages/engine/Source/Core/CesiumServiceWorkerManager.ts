/**
 * Opt-in client lifecycle and RPC coordinator for `cesiumServiceWorker.js`.
 *
 * Applications opt in explicitly via `CesiumServiceWorkerManager.register({ ... })`
 * to enable token-canonicalized tile/terrain/WASM caching, HTTP `Range` (`206`)
 * block coalescing, Cesium ion `/endpoint` `StaleWhileRevalidate`, and (when
 * explicitly requested) `COOP`/`COEP` cross-origin isolation header injection.
 *
 * @module CesiumServiceWorkerManager
 */

import buildModuleUrl from "./buildModuleUrl.js";

export interface CesiumServiceWorkerOptions {
  /** URL of `cesiumServiceWorker.js` (defaults to `buildModuleUrl("cesiumServiceWorker.js")`) */
  scriptUrl?: string;
  /** Service Worker registration scope (optional; defaults to script directory) */
  scope?: string;
  /** When true, rethrows scope `SecurityError` instead of falling back to script directory scope */
  strictScope?: boolean;
  /** Maximum cached immutable tile/asset entries before LRU eviction (default: 4096) */
  maxEntries?: number;
  /** Strictly opt-in COOP/COEP document header injection for SharedArrayBuffer hosts (default: false) */
  enableCrossOriginIsolation?: boolean;
  /** COEP policy when `enableCrossOriginIsolation` is true (default: `"credentialless"`) */
  coepPolicy?: "credentialless" | "require-corp";
}

export interface CesiumServiceWorkerStatistics {
  cacheHits: number;
  cacheMisses: number;
  cacheEvictions: number;
  cachedEntries: number;
  rangeHits: number;
  coalescedNetworkFetches: number;
  ionSwrHits: number;
  singleFlightRefreshes: number;
  deduplicatedWaiters: number;
  enableCrossOriginIsolation: boolean;
}

let activeRegistration: ServiceWorkerRegistration | null = null;

function isServiceWorkerSupported(): boolean {
  return (
    typeof navigator !== "undefined" &&
    "serviceWorker" in navigator &&
    navigator.serviceWorker !== null
  );
}

async function sendWorkerMessage<T>(
  message: Record<string, unknown>,
  timeoutMs: number = 3000,
): Promise<T | null> {
  if (!isServiceWorkerSupported()) {
    return null;
  }
  const worker =
    navigator.serviceWorker.controller ??
    activeRegistration?.active ??
    activeRegistration?.waiting ??
    activeRegistration?.installing;
  if (!worker) {
    return null;
  }

  return new Promise<T | null>((resolve, reject) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => {
      channel.port1.close();
      resolve(null);
    }, timeoutMs);

    channel.port1.onmessage = (event: MessageEvent) => {
      clearTimeout(timer);
      channel.port1.close();
      const data = event.data as { ok?: boolean; error?: string } & T;
      if (data && data.ok === false) {
        reject(new Error(data.error ?? "Service Worker command failed."));
        return;
      }
      resolve(data);
    };

    try {
      worker.postMessage(message, [channel.port2]);
    } catch (err) {
      clearTimeout(timer);
      channel.port1.close();
      reject(
        new Error("Failed to message CesiumServiceWorker", { cause: err }),
      );
    }
  });
}

async function waitForActiveWorker(
  reg: ServiceWorkerRegistration,
  timeoutMs: number = 5000,
): Promise<ServiceWorker | null> {
  if (reg.active) {
    return reg.active;
  }
  const candidate = reg.installing ?? reg.waiting;
  if (!candidate) {
    return null;
  }
  return new Promise<ServiceWorker | null>((resolve) => {
    const timer = setTimeout(() => resolve(reg.active ?? null), timeoutMs);
    candidate.addEventListener("statechange", () => {
      if (candidate.state === "activated") {
        clearTimeout(timer);
        resolve(candidate);
      } else if (candidate.state === "redundant") {
        clearTimeout(timer);
        resolve(null);
      }
    });
  });
}

/**
 * Register the opt-in `cesiumServiceWorker.js` script and apply initial cache
 * and cross-origin isolation settings.
 */
export async function registerCesiumServiceWorker(
  options: CesiumServiceWorkerOptions = {},
): Promise<ServiceWorkerRegistration | null> {
  if (!isServiceWorkerSupported()) {
    return null;
  }
  const scriptUrl =
    options.scriptUrl ?? buildModuleUrl("cesiumServiceWorker.js");
  const regOptions: RegistrationOptions = {};
  if (options.scope) {
    regOptions.scope = options.scope;
  }

  let registration: ServiceWorkerRegistration;
  try {
    registration = await navigator.serviceWorker.register(
      scriptUrl,
      regOptions,
    );
  } catch (err) {
    const isScopeSecurityError =
      Boolean(regOptions.scope) &&
      err instanceof Error &&
      (err.name === "SecurityError" ||
        /scope|Service-Worker-Allowed/i.test(err.message));
    if (!isScopeSecurityError || options.strictScope === true) {
      throw err;
    }
    // Static servers without `Service-Worker-Allowed: /` reject broader scopes;
    // fall back to the script's natural directory scope so asset/WASM/worker
    // requests under `CESIUM_BASE_URL` remain cached.
    registration = await navigator.serviceWorker.register(scriptUrl);
  }
  activeRegistration = registration;
  await waitForActiveWorker(registration);

  await configureCesiumServiceWorker({
    maxEntries: options.maxEntries,
    enableCrossOriginIsolation: options.enableCrossOriginIsolation === true,
    coepPolicy: options.coepPolicy ?? "credentialless",
  });

  return registration;
}

/**
 * Return the active `ServiceWorkerRegistration.scope` URL, or `null` when
 * unregistered.
 */
export function getCesiumServiceWorkerActiveScope(): string | null {
  return activeRegistration?.scope ?? null;
}

/**
 * Update runtime configuration on the active `cesiumServiceWorker`.
 */
export async function configureCesiumServiceWorker(
  options: Pick<
    CesiumServiceWorkerOptions,
    "maxEntries" | "enableCrossOriginIsolation" | "coepPolicy"
  >,
): Promise<CesiumServiceWorkerStatistics | null> {
  const reply = await sendWorkerMessage<{
    stats?: CesiumServiceWorkerStatistics;
  }>({
    type: "CESIUM_SW_CONFIGURE",
    payload: options,
  });
  return reply?.stats ?? null;
}

/**
 * Query live cache hit, HTTP Range coalescing, and ion SWR telemetry from the
 * active `cesiumServiceWorker`.
 */
export async function getCesiumServiceWorkerStatistics(): Promise<CesiumServiceWorkerStatistics | null> {
  const reply = await sendWorkerMessage<{
    stats?: CesiumServiceWorkerStatistics;
  }>({
    type: "CESIUM_SW_STATS",
  });
  return reply?.stats ?? null;
}

/**
 * Purge all cached tile, range-block, and endpoint entries managed by
 * `cesiumServiceWorker`.
 */
export async function purgeCesiumServiceWorkerCache(): Promise<boolean> {
  const reply = await sendWorkerMessage<{ ok?: boolean }>({
    type: "CESIUM_SW_PURGE",
  });
  return Boolean(reply?.ok);
}

/**
 * Unregister the active `cesiumServiceWorker` and optionally purge its cache.
 */
export async function unregisterCesiumServiceWorker(
  purgeCache: boolean = false,
): Promise<boolean> {
  if (purgeCache) {
    await purgeCesiumServiceWorkerCache();
  }
  if (activeRegistration) {
    const ok = await activeRegistration.unregister();
    activeRegistration = null;
    return ok;
  }
  return false;
}

export const CesiumServiceWorkerManager = {
  isSupported: isServiceWorkerSupported,
  register: registerCesiumServiceWorker,
  configure: configureCesiumServiceWorker,
  getStatistics: getCesiumServiceWorkerStatistics,
  getActiveScope: getCesiumServiceWorkerActiveScope,
  purgeCache: purgeCesiumServiceWorkerCache,
  unregister: unregisterCesiumServiceWorker,
};

export default CesiumServiceWorkerManager;
