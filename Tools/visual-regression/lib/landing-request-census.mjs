/**
 * What a landing page asked the network for and which workers it started,
 * reduced to classes that carry no query text.
 * @purpose Page readers `requests` and `workers` of the landing probe: the pure reduction of a URL to a class (origin, query and fragment dropped, a path segment of digits folded to `{n}`, a bundler content hash folded to `{hash}` behind its name stem, `blob:` and `data:` kept as their scheme alone), the Node-side listener that records every request of a page from before its navigation as method, resource type and class (the raw URL is reduced inside the listener and never stored), the sorted class-count record of the `requests` reader, and the record of the `workers` reader built from the worker census the `weather-worker` reader already installs (every Worker construction in order, its script as a class - a blob worker by what its shim imports, the worker id it names or a digest of the shim - its type, the classes with counts, and the workers Playwright's own `worker` event reported that the census did not); a page the listener was never attached to, or a page without a Worker census, reads `{available: false, reason: "NOT AVAILABLE: <seam>"}`, never an empty list.
 * @status ACTIVE
 *
 * WHY CLASSES. Two builds of one page fetch the same kinds of thing at
 * different counts (tile requests vary with timing) and from different
 * origins (two served trees). A class names what was fetched and drops what
 * varies, so a set of classes is comparable between two reports and a count
 * is reported beside it. Nothing after a `?` or a `#` ever leaves this
 * module: an access token in a query string leaves no trace in a record.
 *
 * @module Tools/visual-regression/lib/landing-request-census
 */

/** The reader that records the page's network requests, in `--readers`. */
export const REQUESTS_READER = "requests";

/** The reader that records the workers the page constructed, in `--readers`. */
export const WORKERS_READER = "workers";

/** The shape of a quantity the page cannot answer. */
function notAvailable(seam) {
  return { available: false, reason: `NOT AVAILABLE: ${seam}` };
}

const DIGITS = /^\d+$/;
const DIGITS_WITH_EXTENSION = /^\d+(\.[A-Za-z][A-Za-z0-9]*)$/;
// A bundler's content hash: eight upper-case letters or digits before the
// extension (`chunk-WFTADVHO.js`, `WebGPUContext-ULZ45SYB.js`).
const CONTENT_HASH = /^(.+)-[A-Z0-9]{8}(\.[A-Za-z][A-Za-z0-9.]*)$/;

/**
 * A path segment with its run-to-run part folded: a run of digits (a tile
 * coordinate) and a bundler content hash. A name keeps its stem, so two
 * chunks stay one class and a named chunk never merges with another.
 */
function foldSegment(segment) {
  if (DIGITS.test(segment)) {
    return "{n}";
  }
  const withExtension = DIGITS_WITH_EXTENSION.exec(segment);
  if (withExtension) {
    return `{n}${withExtension[1]}`;
  }
  const hashed = CONTENT_HASH.exec(segment);
  return hashed ? `${hashed[1]}-{hash}${hashed[2]}` : segment;
}

/**
 * A URL as a class: for a `blob:` or `data:` URL its scheme alone (`blob:`,
 * `data:`); for any other URL its path with every segment of digits folded to
 * `{n}` (`/tiles/5/10/12.png` is `/tiles/{n}/{n}/{n}.png`), the origin, the
 * query and the fragment dropped. A relative URL is read against a placeholder
 * origin that is dropped again. Pure.
 *
 * @param {string} raw
 * @returns {string}
 */
export function urlClass(raw) {
  const text = String(raw ?? "").trim();
  const scheme = /^(blob|data):/i.exec(text);
  if (scheme) {
    return `${scheme[1].toLowerCase()}:`;
  }
  let pathname;
  try {
    pathname = new URL(text, "http://census.invalid/").pathname;
  } catch {
    return "(unparseable url)";
  }
  return pathname.split("/").map(foldSegment).join("/");
}

/**
 * A worker's script URL as a class: `blob` for a blob worker, otherwise the
 * {@link urlClass}. Pure.
 *
 * @param {string} raw
 * @returns {string}
 */
export function workerClass(raw) {
  const cls = urlClass(raw);
  return cls === "blob:" ? "blob" : cls;
}

/**
 * A worker's class from its census entry: a script worker is the class of its
 * URL; a blob worker is the class of what its shim imports, else the worker
 * ids it names, else a digest of the shim text with blob addresses removed,
 * else `blob` (its shim was never read). No shim text reaches the class.
 *
 * @param {{url: string, blob?: boolean, shim?: object|null}} entry
 * @returns {string}
 */
export function workerClassOf(entry) {
  if (entry.blob !== true && !String(entry.url ?? "").startsWith("blob:")) {
    return workerClass(entry.url);
  }
  const shim = entry.shim;
  if (!shim || typeof shim !== "object") {
    return "blob";
  }
  const imported = [
    ...new Set((shim.imports ?? []).map(urlClass).filter((c) => c !== "blob:")),
  ].sort();
  if (imported.length > 0) {
    return `blob:${imported.join("+")}`;
  }
  const ids = [...new Set(shim.ids ?? [])].sort();
  if (ids.length > 0) {
    return `blob:worker:${ids.join("+")}`;
  }
  return /^[0-9a-f]{8}$/.test(String(shim.digest))
    ? `blob:shim:${shim.digest}`
    : "blob";
}

/** The key one request class is compared and sorted by. */
export function requestKey(entry) {
  return `${entry.method} ${entry.resourceType} ${entry.class}`;
}

const byKey = (a, b) => {
  const left = requestKey(a);
  const right = requestKey(b);
  return left < right ? -1 : left > right ? 1 : 0;
};

/** The listener's rows, by page; a page is held only until it is collected. */
const CENSUSES = new WeakMap();

/**
 * Record every request of a page from now on: method, resource type and the
 * URL's class. Attach before the page navigates. A second call on one page
 * keeps the first listener. The raw URL is reduced in the listener and never
 * kept.
 *
 * @param {{on: Function}} page A Playwright page.
 * @returns {void}
 */
export function attachRequestCensus(page) {
  if (CENSUSES.has(page)) {
    return;
  }
  const rows = [];
  CENSUSES.set(page, rows);
  page.on("request", (request) => {
    try {
      rows.push({
        method: String(request.method()).toUpperCase(),
        resourceType: String(request.resourceType()),
        class: urlClass(request.url()),
      });
    } catch {
      // A request that cannot be read is simply not counted.
    }
  });
}

/**
 * The `requests` record from a list of recorded rows: each distinct
 * method, resource type and class with its count, sorted. Pure.
 *
 * @param {Array<{method: string, resourceType: string, class: string}>|null|undefined} rows
 * @returns {object}
 */
export function buildRequestsRecord(rows) {
  if (!Array.isArray(rows)) {
    return notAvailable(
      "the request listener (it is attached before the page navigates)",
    );
  }
  const counts = new Map();
  for (const row of rows) {
    const key = requestKey(row);
    const entry = counts.get(key) ?? {
      method: row.method,
      resourceType: row.resourceType,
      class: row.class,
      count: 0,
    };
    entry.count++;
    counts.set(key, entry);
  }
  return {
    available: true,
    evidence: "every request the page made, from before its navigation",
    total: rows.length,
    classes: [...counts.values()].sort(byKey),
  };
}

/**
 * The `requests` record of a page the listener was attached to.
 *
 * @param {object} page A Playwright page.
 * @returns {object}
 */
export function readRequestCensus(page) {
  return buildRequestsRecord(CENSUSES.get(page));
}

/** The workers Playwright reported for a page, by page. */
const OBSERVED_WORKERS = new WeakMap();

/**
 * Record, from now on, every worker Playwright's own `worker` event reports
 * for the page (its URL reduced to a class at once): the complement of the
 * page-side census, which a worker started from another realm escapes.
 *
 * @param {{on: Function}} page A Playwright page.
 * @returns {void}
 */
export function attachWorkerObserver(page) {
  if (OBSERVED_WORKERS.has(page)) {
    return;
  }
  const classes = [];
  OBSERVED_WORKERS.set(page, classes);
  page.on("worker", (worker) => {
    try {
      classes.push(workerClass(worker.url()));
    } catch {
      // A worker whose address cannot be read is simply not counted.
    }
  });
}

/**
 * The classes of the workers Playwright reported, or null when the observer
 * was never attached to the page.
 *
 * @param {object} page A Playwright page.
 * @returns {string[]|null}
 */
export function readWorkerObservations(page) {
  const seen = OBSERVED_WORKERS.get(page);
  return seen ? [...seen] : null;
}

const countedClasses = (classes) => {
  const counts = new Map();
  for (const cls of classes) {
    counts.set(cls, (counts.get(cls) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([cls, count]) => ({ class: cls, count }));
};

/**
 * The `workers` record from the worker census's raw answer
 * (`pageReadWorkerCensus`): every worker constructed, in construction order,
 * with its script as a class (a blob worker by what its shim imports) and its
 * type (`classic` when the page gave none), the classes with their counts,
 * and, when Playwright's `worker` event was observed, the classes it saw that
 * the census did not (`unseen`, by blob workers folded to `blob`). Pure.
 *
 * @param {object|null|undefined} raw
 * @param {string[]|null} [observed] {@link readWorkerObservations}.
 * @returns {object}
 */
export function buildWorkersRecord(raw, observed = null) {
  if (!raw || typeof raw !== "object") {
    return notAvailable("pageReadWorkerCensus returned nothing");
  }
  if (typeof raw.seam === "string") {
    return notAvailable(raw.seam);
  }
  const workers = (Array.isArray(raw.workers) ? raw.workers : []).map(
    (entry) => ({
      class: workerClassOf(entry),
      type: entry.type ? String(entry.type) : "classic",
    }),
  );
  const record = {
    available: true,
    evidence: "every Worker the page constructed, in construction order",
    count: workers.length,
    workers,
    classes: countedClasses(workers.map((w) => w.class)),
    constructionFailures: Array.isArray(raw.failed) ? raw.failed.length : 0,
  };
  if (Array.isArray(observed)) {
    const coarse = (cls) => (cls.startsWith("blob") ? "blob" : cls);
    const have = new Map();
    for (const w of workers) {
      have.set(coarse(w.class), (have.get(coarse(w.class)) ?? 0) + 1);
    }
    record.playwrightSeen = countedClasses(observed.map(coarse));
    record.unseen = record.playwrightSeen
      .map(({ class: cls, count }) => ({
        class: cls,
        count: count - (have.get(cls) ?? 0),
      }))
      .filter((row) => row.count > 0);
  }
  return record;
}
