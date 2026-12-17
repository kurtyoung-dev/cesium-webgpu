// landing-default-identity-census.spec.mjs - the landing probe compares what two identity pages loaded and computed.
//
// @purpose Node spec for the `requests` and `workers` page readers of the landing probe (URL classes without query text, the sorted class counts, the workers a page constructed), for the identity cells turning those readers on by themselves, and for the default-identity-census verdict: one table of cases (an extra or a missing request class, an extra worker, a blob worker on one side, an extra pipeline name or stable key, an extra census label, a token in a query string, a reader missing on either side, both sides empty, counts that differ alone) run by one loop against the real verdict, a self-comparison on every renderer, the readers and verdicts of a probe run over the fake browser, a non-identity page whose verdicts do not change, the GPU label class over every label shape the engine builds (a part that varies folds, a texture format, a sample count or a 2D/3D word is kept), and the option sets (every option of the probe is a parity option or an exempt one, a differing parity option is NOT RUN naming it); and no frame before the pin: a page that drew before the stage pinned its clock and camera, or carries no frame number, reads NOT RUN naming the side and the count, the Batch 1724 intake against Batch 1723 at frame 0 (trimmed rows of the banked reports) still fails on all ten globe-bearing WebGPU pages naming the HydroFlowClipmap placeholder, a pair differing only by the Moon's seven rows fails naming them, and through the probe an identity page's own loop is held from the Viewer's assignment (frame 0 at the stage, the census compares) while a page without the hold drew its frames.
// @status ACTIVE

import assert from "node:assert/strict";
import fs from "node:fs";
import test, { after, before } from "node:test";
import vm from "node:vm";

import { mkLaneTmp, removeLaneTmp } from "../lib/lane-tmp.mjs";
import { landingRunners } from "./fixtures/probe-landing-cells-support.mjs";
import { descriptor } from "./probe-landing-cells.mjs";
import { CORE_OPTION_SPECS } from "./lib/probe-runtime-args.mjs";
import { EDGE_SLOT_LOCK_OPTION } from "./lib/probe-edge-slot.mjs";
import {
  CENSUS_EXEMPT_OPTIONS,
  CENSUS_PARITY_OPTIONS,
  DEFAULT_IDENTITY_CENSUS_VERDICT,
  censusOptionsOf,
  censusOptionsOfReport,
  defaultIdentityCensusVerdicts,
  scrub,
  unclassifiedOptionKeys,
} from "./lib/landing-default-identity-census.mjs";
import {
  labelClass,
  labelKeyClass,
  unlabelledCounts,
} from "./lib/landing-gpu-label-class.mjs";
import { landingVerdicts } from "./lib/landing-verdicts.mjs";
import {
  IDENTITY_CELL_READERS,
  READER_NAMES,
  readerInitSources,
  readersOf,
  WORKER_CENSUS_INIT_SOURCE,
} from "./lib/landing-page-readers.mjs";
import {
  attachRequestCensus,
  buildRequestsRecord,
  buildWorkersRecord,
  readRequestCensus,
  urlClass,
  workerClass,
} from "./lib/landing-request-census.mjs";
import { buildPipelineKeysRecord } from "./lib/landing-pipeline-keys.mjs";
import { LANDING_CELLS } from "./lib/landing-cell-table.mjs";
import { RENDER_LOOP_HOLD_MARKER } from "./lib/landing-init-scripts.mjs";

let tempRoot;
before(() => {
  tempRoot = mkLaneTmp("landing-default-identity-census-");
});
after(() => {
  removeLaneTmp(tempRoot);
});
const { p14Run } = landingRunners(() => tempRoot);

// ---------------------------------------------------------------------------
// The URL class.
// ---------------------------------------------------------------------------

const URL_CLASS_CASES = [
  {
    name: "the origin goes",
    url: "http://localhost:8094/Build/CesiumUnminified/index.js",
    expect: "/Build/CesiumUnminified/index.js",
  },
  {
    name: "two origins are one class",
    url: "https://other.example:9/Build/CesiumUnminified/index.js",
    expect: "/Build/CesiumUnminified/index.js",
  },
  {
    name: "the query goes, token and all",
    url: "https://tiles.example/v1/terrain/layer.json?access_token=SECRET-TOKEN&v=3",
    expect: "/v1/terrain/layer.json",
  },
  {
    name: "the fragment goes",
    url: "http://localhost/page.html#key=SECRET-FRAGMENT",
    expect: "/page.html",
  },
  {
    name: "a segment of digits is a tile coordinate",
    url: "http://localhost/tiles/12/2048/1023",
    expect: "/tiles/{n}/{n}/{n}",
  },
  {
    name: "a segment of digits with an extension keeps the extension",
    url: "http://localhost/tiles/5/10/12.png?x=1",
    expect: "/tiles/{n}/{n}/{n}.png",
  },
  {
    name: "a name that only starts with a digit stays",
    url: "http://localhost/3d-tiles/tileset.json",
    expect: "/3d-tiles/tileset.json",
  },
  {
    name: "a version number is not a tile coordinate",
    url: "http://localhost/lib/1.2/x.js",
    expect: "/lib/1.2/x.js",
  },
  {
    name: "a blob URL is its scheme alone",
    url: "blob:http://localhost:8094/0a1b2c3d-4e5f",
    expect: "blob:",
  },
  {
    name: "a data URL is its scheme alone",
    url: "data:image/png;base64,SECRET-DATA",
    expect: "data:",
  },
  {
    name: "a relative URL is read against nothing",
    url: "Workers/createVerticesFromHeightmap.js?v=2",
    expect: "/Workers/createVerticesFromHeightmap.js",
  },
];

test("urlClass: each URL reduces to its class and nothing of the query, fragment or origin remains", () => {
  for (const { name, url, expect } of URL_CLASS_CASES) {
    const got = urlClass(url);
    assert.equal(got, expect, name);
    assert.doesNotMatch(got, /SECRET|localhost|example/, name);
  }
  assert.equal(workerClass("blob:http://localhost/abc"), "blob");
  assert.equal(
    workerClass("http://localhost/Workers/a.js?t=SECRET"),
    "/Workers/a.js",
  );
});

// ---------------------------------------------------------------------------
// The request listener and the records.
// ---------------------------------------------------------------------------

/** A page that only holds listeners, as the listener sees a Playwright page. */
function listenerPage() {
  const handlers = [];
  return {
    on(event, handler) {
      if (event === "request") {
        handlers.push(handler);
      }
    },
    emit(row) {
      for (const handler of handlers) {
        handler({
          method: () => row.method ?? "GET",
          resourceType: () => row.type ?? "fetch",
          url: () => row.url,
        });
      }
    },
    handlers,
  };
}

/** The `requests` record a listener attached before the page made `rows` holds. */
function requestsRecordOf(rows) {
  const page = listenerPage();
  attachRequestCensus(page);
  for (const row of rows) {
    page.emit(row);
  }
  return readRequestCensus(page);
}

test("requests: classes with counts, sorted, and no token anywhere in the record", () => {
  const record = requestsRecordOf([
    {
      url: "http://localhost/tiles/3/4/5.png?access_token=SECRET-TOKEN",
      type: "image",
    },
    {
      url: "http://localhost/tiles/3/4/6.png?access_token=SECRET-TOKEN",
      type: "image",
    },
    { url: "http://localhost/index.html", type: "document" },
    { url: "http://localhost/api", method: "post", type: "fetch" },
    { url: "blob:http://localhost/1", type: "fetch" },
  ]);
  assert.equal(record.available, true);
  assert.equal(record.total, 5);
  assert.deepEqual(
    record.classes.map(
      (c) => `${c.method} ${c.resourceType} ${c.class} x${c.count}`,
    ),
    [
      "GET document /index.html x1",
      "GET fetch blob: x1",
      "GET image /tiles/{n}/{n}/{n}.png x2",
      "POST fetch /api x1",
    ],
  );
  assert.doesNotMatch(JSON.stringify(record), /SECRET|access_token/);
});

test("requests: one listener per page, and a page it was never attached to is NOT AVAILABLE, not empty", () => {
  const page = listenerPage();
  attachRequestCensus(page);
  attachRequestCensus(page);
  assert.equal(page.handlers.length, 1);
  const bare = readRequestCensus(listenerPage());
  assert.equal(bare.available, false);
  assert.match(bare.reason, /^NOT AVAILABLE: the request listener/);
  assert.equal(buildRequestsRecord(null).available, false);
});

test("workers: construction order, script classes, the blob class, the default type", () => {
  const record = buildWorkersRecord({
    installed: true,
    workers: [
      { url: "http://localhost/Workers/a.js?v=1", type: "module" },
      { url: "blob:http://localhost/xyz", type: null },
      { url: "http://localhost/Workers/b.js", type: "classic" },
    ],
    failed: [{ url: "x", message: "m" }],
  });
  assert.deepEqual(record.workers, [
    { class: "/Workers/a.js", type: "module" },
    { class: "blob", type: "classic" },
    { class: "/Workers/b.js", type: "classic" },
  ]);
  assert.equal(record.count, 3);
  assert.equal(record.constructionFailures, 1);
  assert.doesNotMatch(JSON.stringify(record), /localhost|v=1/);
  const none = buildWorkersRecord({ seam: "globalThis.Worker" });
  assert.deepEqual(none, {
    available: false,
    reason: "NOT AVAILABLE: globalThis.Worker",
  });
});

test("the readers: names registered, one worker wrapper for both worker readers, identity cells ask for their own", () => {
  for (const name of ["requests", "workers"]) {
    assert.ok(READER_NAMES.includes(name), name);
  }
  assert.deepEqual(readerInitSources(["weather-worker"]), [
    WORKER_CENSUS_INIT_SOURCE,
  ]);
  assert.deepEqual(readerInitSources(["workers"]), [WORKER_CENSUS_INIT_SOURCE]);
  assert.deepEqual(readerInitSources(["weather-worker", "workers"]), [
    WORKER_CENSUS_INIT_SOURCE,
  ]);
  assert.deepEqual(readerInitSources(["requests"]), []);
  for (const [name, cell] of Object.entries(LANDING_CELLS)) {
    const readers = readersOf({}, cell);
    if (cell.identity === true) {
      assert.deepEqual(
        readers.sort(),
        [...IDENTITY_CELL_READERS].sort(),
        `${name} runs the identity readers`,
      );
    } else {
      assert.deepEqual(readers, [], `${name} runs none unasked`);
    }
  }
  assert.deepEqual(readersOf({ readers: "requests" }, LANDING_CELLS["E-F"]), [
    "requests",
  ]);
});

// ---------------------------------------------------------------------------
// The verdict: one table, one loop.
// ---------------------------------------------------------------------------

const BASE_REQUESTS = [
  { url: "http://localhost:8094/index.html", type: "document" },
  {
    url: "http://localhost:8094/Build/CesiumUnminified/index.js",
    type: "script",
  },
  { url: "http://localhost:8094/tiles/5/10/12.png", type: "image" },
  { url: "http://localhost:8094/tiles/5/10/13.png", type: "image" },
];
const BASE_WORKERS = [
  {
    url: "http://localhost:8094/Build/Workers/createTerrain.js",
    type: "module",
  },
];
const BASE_PIPELINES = [
  { key: "Globe rgba8|pl:3|sh:12.vs/12.fs", name: "Globe rgba8" },
  { key: "Sky rgba8|pl:4|sh:13.vs/13.fs", name: "Sky rgba8" },
];
const BASE_LABELS = [
  "texture:Globe tile",
  "buffer:Globe vertices",
  "renderPipeline:Globe rgba8",
];

/**
 * One identity page record, built the way the probe writes one: the request
 * record through the real listener, the others through their real builders.
 * `stage` is the stage answer's part the verdicts read, beside the renderer it
 * ran on: by default the page drew no frame before the pin
 * (`frameNumberAtStage: 0`); `stage: {}` is a page from before the stage
 * recorded the number.
 *
 * @param {object} [over]
 */
function pageOf(over = {}) {
  const {
    cell = "E-D",
    renderer = "webgpu",
    run = 1,
    requests = BASE_REQUESTS,
    workers = BASE_WORKERS,
    pipelines = BASE_PIPELINES,
    labels = BASE_LABELS,
    textures = 10,
    drop = [],
    unavailable = {},
    notRun = null,
    page = "scene",
    observed = null,
    stage = { frameNumberAtStage: 0 },
  } = over;
  const readers = {
    requests: requestsRecordOf(requests),
    workers: buildWorkersRecord(
      {
        installed: true,
        workers: workers.map((w) => ({ ...w })),
        failed: [],
      },
      observed === null ? null : observed.map(workerClass),
    ),
    pipelineKeys: buildPipelineKeysRecord({
      rows: pipelines.map((p) => ({ ...p })),
      stats: { created: pipelines.length },
    }),
  };
  const reasons = {
    requests: "the request listener",
    workers: "globalThis.Worker",
    pipelineKeys: "viewer.scene.context.webgpuPipelineCache",
  };
  for (const [name, reason] of Object.entries(unavailable)) {
    readers[name] = {
      available: false,
      reason: `NOT AVAILABLE: ${reason ?? reasons[name]}`,
    };
  }
  for (const name of drop) {
    delete readers[name];
  }
  return {
    run,
    cell,
    renderer,
    page,
    kind: "capture",
    notRun,
    // The stage answer names the renderer it ran on, as the real one does.
    stage: { rendererType: renderer, ...stage },
    readers,
    census: {
      installed: true,
      textures: { created: textures },
      buffers: { created: 5 },
      pipelines: { render: { created: 3 }, compute: { created: 1 } },
      compile: { shaderModules: { count: 4 } },
      byLabel: Object.fromEntries(
        labels.map((label) =>
          Array.isArray(label)
            ? [label[0], { created: label[1] }]
            : [label, { created: 1 }],
        ),
      ),
    },
  };
}

const ID = (page = "scene", renderer = "webgpu", cell = "E-D", run = 1) =>
  `${cell}:${renderer}:${page}:run${run}:${DEFAULT_IDENTITY_CENSUS_VERDICT}`;

const plus = (list, ...more) => [...list, ...more];
const WORKERS_DIR = "http://localhost:8094/Build/CesiumUnminified/Workers";
/** Worker script requests of the given file stems. */
const scripts = (...stems) =>
  stems.map((stem) => ({ url: `${WORKERS_DIR}/${stem}.js`, type: "script" }));
/** A blob worker's census entry; `shim` is what the page-side census reads of its shim. */
const blobWorker = (address, shim) => ({
  url: `blob:http://localhost:8094/${address}`,
  type: "module",
  blob: true,
  shim: { imports: [], ids: [], digest: "00000000", ...shim },
});
const minus = (list, index) => list.filter((_, i) => i !== index);

/**
 * The cases. `tip` and `base` are the options of {@link pageOf}; `expect` is
 * the verdict's state (`pass`, `fail`, `notRun`), `differences` the exact
 * differences a failure names, `reason` a pattern its reason matches.
 */
const CASES = [
  { name: "identical pages pass", expect: "pass" },
  {
    name: "an extra request class on the tip fails, naming it",
    tip: {
      requests: plus(BASE_REQUESTS, {
        url: "http://localhost:8094/Build/extra.wasm",
        type: "fetch",
      }),
    },
    expect: "fail",
    differences: ["request class only on tip: GET fetch /Build/extra.wasm"],
  },
  {
    name: "a request class missing on the tip fails, naming it",
    tip: { requests: minus(BASE_REQUESTS, 1) },
    expect: "fail",
    differences: [
      "request class only on base: GET script /Build/CesiumUnminified/index.js",
    ],
  },
  {
    name: "a different method or resource type is a different class",
    tip: {
      requests: plus(BASE_REQUESTS, {
        url: "http://localhost:8094/index.html",
        type: "fetch",
        method: "post",
      }),
    },
    expect: "fail",
    differences: ["request class only on tip: POST fetch /index.html"],
  },
  {
    name: "an extra worker script on the tip fails, naming it",
    tip: {
      workers: plus(BASE_WORKERS, {
        url: "http://localhost:8094/Build/Workers/createSplat.js",
        type: "module",
      }),
    },
    expect: "fail",
    differences: [
      "worker script class only on tip: /Build/Workers/createSplat.js",
    ],
  },
  {
    name: "a blob worker on the tip only fails as the class blob",
    tip: {
      workers: plus(BASE_WORKERS, {
        url: "blob:http://localhost:8094/1234",
        type: "module",
      }),
    },
    expect: "fail",
    differences: ["worker script class only on tip: blob"],
  },
  {
    name: "a blob worker on the base only fails as the class blob",
    base: {
      workers: plus(BASE_WORKERS, {
        url: "blob:http://localhost:8094/1234",
        type: "module",
      }),
    },
    expect: "fail",
    differences: ["worker script class only on base: blob"],
  },
  {
    name: "a blob worker built at another address on each side passes",
    base: {
      workers: plus(BASE_WORKERS, {
        url: "blob:http://localhost:8094/aaaa",
        type: "module",
      }),
    },
    tip: {
      workers: plus(BASE_WORKERS, {
        url: "blob:http://localhost:8095/bbbb",
        type: "module",
      }),
    },
    expect: "pass",
  },
  {
    name: "an extra pipeline name fails, naming the name and its key",
    tip: {
      pipelines: plus(BASE_PIPELINES, {
        key: "Splat rgba8|pl:9|sh:30.vs/30.fs",
        name: "Splat rgba8",
      }),
    },
    expect: "fail",
    differences: [
      "pipeline name only on tip: Splat rgba8",
      "pipeline stable key only on tip: Splat rgba8|pl:#|sh:#.vs/#.fs",
    ],
  },
  {
    name: "the same names under another stable key fail on the key alone",
    tip: {
      pipelines: BASE_PIPELINES.map((p) => ({ ...p, key: `${p.key}|msaa:4` })),
    },
    expect: "fail",
    differences: [
      "pipeline stable key only on tip: Globe rgba8|pl:#|sh:#.vs/#.fs|msaa:4",
      "pipeline stable key only on tip: Sky rgba8|pl:#|sh:#.vs/#.fs|msaa:4",
      "pipeline stable key only on base: Globe rgba8|pl:#|sh:#.vs/#.fs",
      "pipeline stable key only on base: Sky rgba8|pl:#|sh:#.vs/#.fs",
    ],
  },
  {
    name: "object identities in a key do not make a difference",
    tip: {
      pipelines: BASE_PIPELINES.map((p) => ({
        ...p,
        key: p.key.replace("pl:3", "pl:77").replace("12.", "99."),
      })),
    },
    expect: "pass",
  },
  {
    name: "an extra census label on the tip fails, naming it",
    tip: { labels: plus(BASE_LABELS, "texture:Cloud noise") },
    expect: "fail",
    differences: ["GPU census label only on tip: texture:Cloud noise"],
  },
  {
    name: "a census label missing on the tip fails, naming it",
    tip: { labels: minus(BASE_LABELS, 1) },
    expect: "fail",
    differences: ["GPU census label only on base: buffer:Globe vertices"],
  },
  {
    name: "a token in a query string leaves no trace and makes no difference",
    base: {
      requests: plus(BASE_REQUESTS, {
        url: "https://tiles.example/v1/layer.json?access_token=SECRET-ONE",
        type: "fetch",
      }),
    },
    tip: {
      requests: plus(BASE_REQUESTS, {
        url: "https://tiles.example/v1/layer.json?access_token=SECRET-TWO&key=SECRET-THREE",
        type: "fetch",
      }),
    },
    expect: "pass",
  },
  {
    name: "tile coordinates fold: other tiles of the same class are the same set",
    tip: {
      requests: [
        ...BASE_REQUESTS.slice(0, 2),
        { url: "http://localhost:8094/tiles/7/301/22.png", type: "image" },
        { url: "http://localhost:8094/tiles/7/301/23.png", type: "image" },
        { url: "http://localhost:8094/tiles/7/302/23.png", type: "image" },
      ],
    },
    expect: "pass",
    counts: {
      requestsTotal: { base: 4, tip: 5 },
      changedClasses: [
        { class: "GET image /tiles/{n}/{n}/{n}.png", base: 2, tip: 3 },
      ],
    },
  },
  {
    name: "counts that differ alone pass and are recorded",
    tip: {
      requests: plus(BASE_REQUESTS, {
        url: "http://localhost:8094/tiles/5/10/14.png",
        type: "image",
      }),
      textures: 11,
    },
    expect: "pass",
    counts: {
      requestsTotal: { base: 4, tip: 5 },
      changedClasses: [
        { class: "GET image /tiles/{n}/{n}/{n}.png", base: 2, tip: 3 },
      ],
      textures: { base: 10, tip: 11, delta: 1 },
    },
  },
  {
    name: "a request reader missing on the base is NOT RUN",
    base: { drop: ["requests"] },
    expect: "notRun",
    reason: /base page carries no record of the requests reader/,
  },
  {
    name: "a worker reader missing on the tip is NOT RUN",
    tip: { drop: ["workers"] },
    expect: "notRun",
    reason: /tip page carries no record of the workers reader/,
  },
  {
    name: "a pipeline-keys reader missing on the base is NOT RUN on a WebGPU page",
    base: { drop: ["pipelineKeys"] },
    expect: "notRun",
    reason: /base page carries no record of the pipeline-keys reader/,
  },
  {
    name: "a reader that could not answer is NOT RUN with its seam",
    tip: {
      unavailable: { pipelineKeys: "viewer.scene.context.webgpuPipelineCache" },
    },
    expect: "notRun",
    reason:
      /tip pipeline-keys: NOT AVAILABLE: viewer\.scene\.context\.webgpuPipelineCache/,
  },
  {
    name: "a WebGL page needs no pipeline cache: it is judged on requests and workers, and says so",
    renderer: "webgl",
    base: { unavailable: { pipelineKeys: null }, labels: [], pipelines: [] },
    tip: { unavailable: { pipelineKeys: null }, labels: [], pipelines: [] },
    expect: "pass",
    reason:
      /scope: requests and workers only; this WebGL page has no GL program or texture census/,
  },
  {
    name: "a WebGL page still fails on a request class",
    renderer: "webgl",
    base: { unavailable: { pipelineKeys: null }, labels: [], pipelines: [] },
    tip: {
      unavailable: { pipelineKeys: null },
      labels: [],
      pipelines: [],
      requests: plus(BASE_REQUESTS, {
        url: "http://localhost:8094/extra.js",
        type: "script",
      }),
    },
    expect: "fail",
    differences: ["request class only on tip: GET script /extra.js"],
  },
  {
    name: "no request recorded on either side is a broken instrument, not a pass",
    base: { requests: [] },
    tip: { requests: [] },
    expect: "notRun",
    reason: /recorded nothing on either side \(request classes\)/,
  },
  {
    name: "no census label on either side of a WebGPU page is a broken instrument",
    base: { labels: [] },
    tip: { labels: [] },
    expect: "notRun",
    reason: /recorded nothing on either side \(GPU census labels\)/,
  },
  {
    name: "no pipeline name on either side of a WebGPU page is a broken instrument",
    base: { pipelines: [] },
    tip: { pipelines: [] },
    expect: "notRun",
    reason: /recorded nothing on either side \(pipeline names\)/,
  },
  {
    name: "a page that starts no worker on either side passes",
    base: { workers: [] },
    tip: { workers: [] },
    expect: "pass",
  },
  {
    name: "an empty side against a full one is a difference, not a broken instrument",
    base: { requests: [] },
    expect: "fail",
  },
  {
    name: "a bundler content hash that changed is the same class",
    base: {
      requests: plus(
        BASE_REQUESTS,
        ...scripts("chunk-WFTADVHO", "WebGPUContext-ULZ45SYB"),
      ),
    },
    tip: {
      requests: plus(
        BASE_REQUESTS,
        ...scripts("chunk-ABCD1234", "WebGPUContext-9ZQ7K2M1"),
      ),
    },
    expect: "pass",
  },
  {
    name: "a named chunk keeps its stem: another module's chunk is a difference",
    base: {
      requests: plus(BASE_REQUESTS, ...scripts("WebGPUContext-ULZ45SYB")),
    },
    tip: {
      requests: plus(BASE_REQUESTS, ...scripts("WebGPUOceanRenderer-TFV4UC6T")),
    },
    expect: "fail",
    differences: [
      "request class only on tip: GET script /Build/CesiumUnminified/Workers/WebGPUOceanRenderer-{hash}.js",
      "request class only on base: GET script /Build/CesiumUnminified/Workers/WebGPUContext-{hash}.js",
    ],
  },
  {
    name: "an unhashed worker script stays its own class",
    base: {
      requests: plus(BASE_REQUESTS, ...scripts("transferTypedArrayTest")),
    },
    tip: {
      requests: plus(BASE_REQUESTS, ...scripts("createVerticesFromHeightmap")),
    },
    expect: "fail",
    differences: [
      "request class only on tip: GET script /Build/CesiumUnminified/Workers/createVerticesFromHeightmap.js",
      "request class only on base: GET script /Build/CesiumUnminified/Workers/transferTypedArrayTest.js",
    ],
  },
  {
    name: "main against main: other tile keys, staging sizes, GUIDs and one more tile read as the same labels",
    base: {
      labels: [
        "texture:Globe tile",
        "renderPipeline:Globe rgba8",
        "buffer:Terrain VB L1_12_5_3",
        "buffer:Staging Buffer (256 bytes)",
        "buffer:Uniform Buffer (Pooled, 1024 bytes)",
        "texture:imagery_merc_L0_4_5_6",
        "texture:Batch texture 64x64",
        "buffer:ctx-3f2a9c1e-5b7d-4e2a-8c1f-0a9b3d5e7f11",
      ],
    },
    tip: {
      labels: [
        "texture:Globe tile",
        "renderPipeline:Globe rgba8",
        "buffer:Terrain VB L2_130_44_9",
        "buffer:Terrain VB L2_131_44_9",
        "buffer:Staging Buffer (4096 bytes)",
        "buffer:Uniform Buffer (Pooled, 65536 bytes)",
        "texture:imagery_merc_L3_47_12_8",
        "texture:Batch texture 512x256",
        "buffer:ctx-c0ffee12-ab34-4d56-9e78-1234567890ab",
      ],
    },
    expect: "pass",
  },
  {
    name: "a label of another kind of resource is a difference even when it holds digits",
    tip: { labels: plus(BASE_LABELS, "texture:Terrain VB L1_12_5_3") },
    expect: "fail",
    differences: [
      "GPU census label only on tip: texture:Terrain VB L{n}_{n}_{n}_{n}",
    ],
  },
  {
    name: "the same worker script started twice where the base starts it once fails with both counts",
    tip: { workers: plus(BASE_WORKERS, BASE_WORKERS[0]) },
    expect: "fail",
    differences: [
      "worker script class /Build/Workers/createTerrain.js: started 2x on tip, 1x on base",
    ],
  },
  {
    name: "blob workers of one shim at other addresses on each side pass, and no shim content is kept",
    base: {
      workers: plus(
        BASE_WORKERS,
        blobWorker("aaaa", {
          imports: [
            "http://localhost:8094/Build/Workers/createA.js?token=SECRET-SHIM",
          ],
        }),
      ),
    },
    tip: {
      workers: plus(
        BASE_WORKERS,
        blobWorker("bbbb", {
          imports: [
            "http://localhost:9000/Build/Workers/createA.js?token=SECRET-OTHER",
          ],
        }),
      ),
    },
    expect: "pass",
  },
  {
    name: "a new blob worker that imports another script fails as that script's class",
    base: {
      workers: plus(
        BASE_WORKERS,
        blobWorker("aaaa", {
          imports: ["http://localhost:8094/Build/Workers/createA.js"],
        }),
      ),
    },
    tip: {
      workers: plus(
        BASE_WORKERS,
        blobWorker("bbbb", {
          imports: ["http://localhost:8094/Build/Workers/createA.js"],
        }),
        blobWorker("cccc", {
          imports: ["http://localhost:8094/Build/Workers/createB.js"],
        }),
      ),
    },
    expect: "fail",
    differences: [
      "worker script class only on tip: blob:/Build/Workers/createB.js",
    ],
  },
  {
    name: "a blob worker that names a worker id is classed by the id",
    tip: {
      workers: plus(
        BASE_WORKERS,
        blobWorker("dddd", {
          ids: ["createCloudWeather"],
          imports: ["blob:null/embedded"],
        }),
      ),
    },
    expect: "fail",
    differences: [
      "worker script class only on tip: blob:worker:createCloudWeather",
    ],
  },
  {
    name: "a blob worker with neither is classed by a digest of its shim",
    tip: {
      workers: plus(BASE_WORKERS, blobWorker("eeee", { digest: "0a1b2c3d" })),
    },
    expect: "fail",
    differences: ["worker script class only on tip: blob:shim:0a1b2c3d"],
  },
  {
    name: "a second blob worker of an existing shim fails with both counts",
    base: {
      workers: plus(
        BASE_WORKERS,
        blobWorker("aaaa", { imports: ["http://h/Build/Workers/createA.js"] }),
      ),
    },
    tip: {
      workers: plus(
        BASE_WORKERS,
        blobWorker("bbbb", { imports: ["http://h/Build/Workers/createA.js"] }),
        blobWorker("cccc", { imports: ["http://h/Build/Workers/createA.js"] }),
      ),
    },
    expect: "fail",
    differences: [
      "worker script class blob:/Build/Workers/createA.js: started 2x on tip, 1x on base",
    ],
  },
  {
    name: "no worker on either side while a worker script was requested is NOT RUN",
    base: {
      workers: [],
      requests: plus(BASE_REQUESTS, ...scripts("createVerticesFromHeightmap")),
    },
    tip: {
      workers: [],
      requests: plus(BASE_REQUESTS, ...scripts("createVerticesFromHeightmap")),
    },
    expect: "notRun",
    reason:
      /no worker recorded on either side while the request census shows 1 script under \/Workers\/ \(GET script \/Build\/CesiumUnminified\/Workers\/createVerticesFromHeightmap\.js\)/,
  },
  {
    name: "no worker on either side and no worker script requested passes",
    base: { workers: [] },
    tip: { workers: [] },
    expect: "pass",
  },
  {
    name: "a worker Playwright saw and the census did not is NOT RUN, naming the class",
    tip: {
      observed: [
        "http://localhost:8094/Build/Workers/createTerrain.js",
        "http://localhost:8094/Build/Workers/createSplat.js?x=SECRET-OBS",
      ],
    },
    expect: "notRun",
    reason:
      /tip: Playwright saw 1 more worker of class \/Build\/Workers\/createSplat\.js than the page-side census/,
  },
  {
    name: "the workers Playwright saw equal the census when it counts them all, blobs folded",
    base: {
      workers: plus(BASE_WORKERS, blobWorker("aaaa", { digest: "0a1b2c3d" })),
      observed: [
        "http://localhost:8094/Build/Workers/createTerrain.js",
        "blob:http://localhost:8094/zzzz",
      ],
    },
    tip: {
      workers: plus(BASE_WORKERS, blobWorker("bbbb", { digest: "0a1b2c3d" })),
      observed: [
        "http://localhost:8094/Build/Workers/createTerrain.js",
        "blob:http://localhost:8094/yyyy",
      ],
    },
    expect: "pass",
  },
  {
    name: "resources created without a label are reported by kind and not judged",
    base: { labels: plus(BASE_LABELS, ["buffer:(unlabelled)", 3]) },
    tip: {
      labels: plus(
        BASE_LABELS,
        ["buffer:(unlabelled)", 5],
        ["texture:(unlabelled)", 2],
      ),
    },
    expect: "pass",
    reason:
      /\(unlabelled\) resources created, base\/tip, reported not judged: buffer 3\/5, texture 0\/2/,
  },
  {
    name: "no unlabelled resource is said so",
    expect: "pass",
    reason: /\(unlabelled\) resources created: none on either side/,
  },
  {
    name: "a WebGPU pass states its scope",
    expect: "pass",
    reason: /scope: requests, workers, pipelines and labelled GPU resources/,
  },
];

/** The verdict of one case: the one page of each report, compared. */
function verdictOfCase(spec) {
  const renderer = spec.renderer ?? "webgpu";
  const tip = pageOf({ renderer, ...spec.tip });
  const base = pageOf({ renderer, ...spec.base });
  const verdicts = defaultIdentityCensusVerdicts([tip], [base]);
  assert.equal(verdicts.length, 1, spec.name);
  return verdicts[0];
}

test("default-identity-census: every case of the table reads as it should", () => {
  for (const spec of CASES) {
    const verdict = verdictOfCase(spec);
    const renderer = spec.renderer ?? "webgpu";
    assert.equal(verdict.id, ID("scene", renderer), spec.name);
    if (spec.expect === "pass") {
      assert.equal(verdict.pass, true, `${spec.name}: ${verdict.reason}`);
      assert.equal(verdict.notRun, undefined, spec.name);
      assert.deepEqual(verdict.differences, [], spec.name);
    } else if (spec.expect === "fail") {
      assert.equal(verdict.pass, false, spec.name);
      assert.equal(
        verdict.notRun,
        undefined,
        `${spec.name}: ${verdict.reason}`,
      );
      if (spec.differences) {
        assert.deepEqual(verdict.differences, spec.differences, spec.name);
        for (const difference of spec.differences) {
          assert.ok(
            verdict.reason.includes(difference),
            `${spec.name}: the reason names ${difference}`,
          );
        }
      }
      assert.ok(verdict.differences.length > 0, spec.name);
    } else {
      assert.equal(verdict.pass, false, spec.name);
      assert.equal(verdict.notRun, true, spec.name);
      assert.match(verdict.reason, spec.reason, spec.name);
    }
    if (spec.reason && spec.expect !== "notRun") {
      assert.match(verdict.reason, spec.reason, spec.name);
    }
    if (spec.counts) {
      if (spec.counts.requestsTotal) {
        assert.deepEqual(
          {
            base: verdict.counts.requests.base,
            tip: verdict.counts.requests.tip,
          },
          spec.counts.requestsTotal,
          spec.name,
        );
      }
      if (spec.counts.changedClasses) {
        assert.deepEqual(
          verdict.counts.requests.changedClasses,
          spec.counts.changedClasses,
          spec.name,
        );
      }
      if (spec.counts.textures) {
        assert.deepEqual(
          verdict.counts.textures,
          spec.counts.textures,
          spec.name,
        );
      }
    }
    // No token, key or query text ever reaches a verdict.
    assert.doesNotMatch(
      JSON.stringify(verdict),
      /SECRET|access_token/,
      spec.name,
    );
  }
});

test("default-identity-census: the counts the verdict reports without judging", () => {
  const verdict = verdictOfCase({
    tip: { textures: 14 },
  });
  assert.equal(verdict.pass, true);
  assert.deepEqual(verdict.counts.textures, { base: 10, tip: 14, delta: 4 });
  const unchanged = {
    buffers: 5,
    renderPipelines: 3,
    computePipelines: 1,
    shaderModules: 4,
  };
  for (const [field, value] of Object.entries(unchanged)) {
    assert.deepEqual(
      verdict.counts[field],
      { base: value, tip: value, delta: 0 },
      field,
    );
  }
  assert.deepEqual(verdict.counts.workers, { base: 1, tip: 1 });
});

test("default-identity-census: a report compared with itself passes on every identity page of both renderers", () => {
  const pages = [];
  for (const [name, cell] of Object.entries(LANDING_CELLS)) {
    if (cell.identity === true) {
      for (const renderer of ["webgl", "webgpu"]) {
        pages.push(pageOf({ cell: name, renderer }));
      }
    }
  }
  assert.ok(pages.length >= 18, "the identity cells of the table");
  const verdicts = defaultIdentityCensusVerdicts(pages, pages);
  assert.equal(verdicts.length, pages.length);
  for (const verdict of verdicts) {
    assert.equal(verdict.pass, true, `${verdict.id}: ${verdict.reason}`);
    assert.deepEqual(verdict.differences, [], verdict.id);
  }
});

test("default-identity-census: no base report, a cell that is not an identity cell and a page that did not run give none", () => {
  const page = pageOf();
  assert.deepEqual(defaultIdentityCensusVerdicts([page], null), []);
  assert.deepEqual(defaultIdentityCensusVerdicts([page], undefined), []);
  const flight = pageOf({ cell: "E-F" });
  assert.equal(LANDING_CELLS["E-F"].identity === true, false);
  assert.deepEqual(
    defaultIdentityCensusVerdicts([flight], [pageOf({ cell: "E-F" })]),
    [],
  );
  const failedStage = pageOf({ notRun: "the stage failed" });
  assert.deepEqual(defaultIdentityCensusVerdicts([failedStage], [page]), []);
});

test("default-identity-census: the base page is found by cell, renderer and page; a missing or unrun one is NOT RUN", () => {
  const tip = pageOf();
  const none = defaultIdentityCensusVerdicts([tip], []);
  assert.equal(none[0].notRun, true);
  assert.match(
    none[0].reason,
    /the base report has no page of this cell, renderer and page/,
  );
  const otherRenderer = defaultIdentityCensusVerdicts(
    [tip],
    [pageOf({ renderer: "webgl" })],
  );
  assert.equal(otherRenderer[0].notRun, true);
  // The base page's own text, which may hold an address, is never copied.
  const unrun = defaultIdentityCensusVerdicts(
    [tip],
    [
      pageOf({
        notRun: "stage failed at http://localhost:8094/x?token=SECRET-NOTRUN",
      }),
    ],
  );
  assert.equal(unrun[0].notRun, true);
  assert.match(unrun[0].reason, /the base report's page did not run/);
  assert.doesNotMatch(JSON.stringify(unrun), /SECRET|localhost|http/);
  // A base of another run number serves when the same run is not there.
  const otherRun = defaultIdentityCensusVerdicts([tip], [pageOf({ run: 2 })]);
  assert.equal(otherRun[0].pass, true);
  assert.equal(otherRun[0].baseRun, 2);
  // The same run is preferred.
  const bothRuns = defaultIdentityCensusVerdicts(
    [tip],
    [pageOf({ run: 2, requests: [] }), pageOf({ run: 1 })],
  );
  assert.equal(bothRuns[0].pass, true);
  assert.equal(bothRuns[0].baseRun, 1);
});

test("default-identity-census: a non-identity page's verdicts are the same with and without the new readers", () => {
  const withReaders = pageOf({ cell: "E-F" });
  const withoutReaders = { ...withReaders };
  delete withoutReaders.readers;
  const verdicts = (page) => JSON.stringify(landingVerdicts([page], null));
  assert.equal(verdicts(withReaders), verdicts(withoutReaders));
  assert.deepEqual(
    defaultIdentityCensusVerdicts([withReaders], [withReaders]),
    [],
  );
});

// ---------------------------------------------------------------------------
// No frame before the pin: the guard, the negative control, no exemption.
// ---------------------------------------------------------------------------

/** The one census verdict of a tip page against a base page. */
const censusOf = (tip, base) => {
  const verdicts = defaultIdentityCensusVerdicts([tip], [base]);
  assert.equal(verdicts.length, 1);
  return verdicts[0];
};

test("default-identity-census: a page that drew before the pin, or carries no frame number, reads NOT RUN naming the side and the count, never a pass and never a set difference", () => {
  // Both at frame 0 with the same sets: compared, and they pass.
  const clean = censusOf(pageOf(), pageOf());
  assert.equal(clean.pass, true, clean.reason);
  assert.equal(clean.notRun, undefined);
  // The tip drew 3 frames, the base 1, the base 2 with the tip 1; on each
  // renderer, and with the same sets and with sets that differ.
  const extraLabel = plus(BASE_LABELS, "texture:Moon texture");
  const cases = [
    {
      tip: { frameNumberAtStage: 3 },
      base: { frameNumberAtStage: 0 },
      names: ["tip page drew 3 frames before the stage pinned"],
    },
    {
      tip: { frameNumberAtStage: 0 },
      base: { frameNumberAtStage: 1 },
      names: ["base page drew 1 frame before the stage pinned"],
    },
    {
      tip: { frameNumberAtStage: 1 },
      base: { frameNumberAtStage: 2 },
      names: [
        "base page drew 2 frames before the stage pinned",
        "tip page drew 1 frame before the stage pinned",
      ],
    },
    {
      tip: {},
      base: { frameNumberAtStage: 0 },
      names: ["tip page carries no frame number at the stage"],
    },
    {
      tip: { frameNumberAtStage: 0 },
      base: {},
      names: ["base page carries no frame number at the stage"],
    },
  ];
  for (const renderer of ["webgpu", "webgl"]) {
    for (const { tip, base, names } of cases) {
      for (const labels of [BASE_LABELS, extraLabel]) {
        const what = `${renderer} tip ${JSON.stringify(tip)} base ${JSON.stringify(base)} labels ${labels.length}`;
        const verdict = censusOf(
          pageOf({ renderer, stage: tip, labels }),
          pageOf({ renderer, stage: base }),
        );
        assert.equal(verdict.pass, false, what);
        assert.equal(verdict.notRun, true, `${what}: ${verdict.reason}`);
        assert.equal(verdict.differences, undefined, what);
        for (const name of names) {
          assert.ok(verdict.reason.includes(name), `${what}: ${name}`);
        }
      }
    }
  }
});

// The Batch 1724 intake against Batch 1723 (the prelim-r3 sitting's tip report
// against its base, both banked in the worker archive): the ten globe-bearing
// WebGPU identity pages, where the intake made its HydroFlowClipmap
// placeholder after the stage on every page. The rows are the reports' own,
// trimmed to what the verdict reads: each page keeps every row only one side
// has, and the rows every page of both reports holds are cut to the
// placeholder labels and a few of each kind (a row both sides hold makes no
// difference). The differences are the ones the banked verdicts named.
const HYDRO_LABEL = "buffer:HydroFlowClipmap disabled placeholder (80 B)";
const MOON7 = Object.freeze({
  labels: [
    "buffer:Moon uniforms",
    "texture:Moon normal map",
    "texture:Moon normal placeholder (flat)",
    "texture:Moon placeholder",
    "texture:Moon texture",
  ],
  requests: [
    [
      "GET",
      "xhr",
      "/Build/CesiumUnminified/Assets/Textures/Moon/ldem_normal_1k.png",
    ],
    [
      "GET",
      "xhr",
      "/Build/CesiumUnminified/Assets/Textures/Moon/lroc_color_poles_2k.jpg",
    ],
  ],
});
const INTAKE_COMMON = Object.freeze({
  labels: [
    "buffer:ClusteredLighting placeholder clusterAABBs",
    "buffer:ClusteredLighting placeholder clusterLights",
    "buffer:ClusteredLighting placeholder params (activeLightCount=0)",
    "buffer:ClusteredLighting placeholder perClusterLightCount",
    "buffer:ClusteredLighting placeholder perClusterLightIndices",
    "buffer:Globe material placeholder UBO",
    "buffer:Globe vector tile placeholder",
    "buffer:LTC area lights placeholder",
    "texture:Globe placeholder texture",
    "texture:LTC LUT placeholder (1x1x2 rgba16float)",
    "buffer:StarField uniforms",
    "buffer:Sun uniforms",
    "buffer:Terrain VB 0_0_0",
    "computePipeline:BrdfLut compute",
    "renderPipeline:Moon pipeline [bgra8unorm/depth24plus-stencil8]",
    "renderPipeline:SkyAtmosphere fullscreen pipeline",
  ],
  requests: [
    ["GET", "document", "/Apps/CesiumViewer/index.html"],
    [
      "GET",
      "fetch",
      "/Build/CesiumUnminified/Assets/Textures/SkyBox/tycho2t5_80_diffuse_px.jpg",
    ],
    ["GET", "script", "/Build/CesiumUnminified/Workers/chunk-{hash}.js"],
    [
      "GET",
      "script",
      "/Build/CesiumUnminified/Workers/createVerticesFromHeightmap.js",
    ],
    [
      "GET",
      "script",
      "/Build/CesiumUnminified/Workers/incrementallyBuildTerrainPicker.js",
    ],
    [
      "GET",
      "script",
      "/Build/CesiumUnminified/Workers/transferTypedArrayTest.js",
    ],
    ["GET", "script", "/Build/CesiumUnminified/index.js"],
    [
      "GET",
      "xhr",
      "/Build/CesiumUnminified/Assets/approximateTerrainHeights.json",
    ],
  ],
  workers: [
    ["/Build/CesiumUnminified/Workers/createVerticesFromHeightmap.js", 1],
    ["/Build/CesiumUnminified/Workers/incrementallyBuildTerrainPicker.js", 1],
    ["/Build/CesiumUnminified/Workers/transferTypedArrayTest.js", 1],
  ],
  pipelineNames: [
    "Moon pipeline [bgra8unorm/depth24plus-stencil8]",
    "StarField pipeline [bgra8unorm/depth24plus-stencil8]",
    "Sun pipeline [bgra8unorm/depth24plus-stencil8, alphaBlend]",
  ],
  pipelineStableKeys: [
    "Moon pipeline [bgra8unorm/depth24plus-stencil8]|ms:4|df:depth24plus-stencil8|tg:0:bgra8unorm:15:add.one.zero/add.one.zero,1:rgba16float:0:-|vx:0:12/vertex/[0@0/float32x3]|pl:#|pr:triangle-list/back///0|dz:0/less-equal/0/0/0////|mx:/0|vc:OVR_FAR_DEPTH_NDC=1|fc:OVR_FAR_DEPTH_NDC=1|sh:#.vs/#.fs",
    "StarField pipeline [bgra8unorm/depth24plus-stencil8]|ms:4|df:depth24plus-stencil8|tg:0:bgra8unorm:15:add.one.one/add.one.one,1:rgba16float:0:-|vx:0:32/instance/[0@0/float32x3;1@12/float32;2@16/float32x3;3@28/float32]|pl:#|pr:triangle-list/none///0|dz:0/less-equal/0/0/0////|mx:/0|vc:OVR_FAR_DEPTH_NDC=1|sh:#.vertexMain/#.fragmentMain",
    "Sun pipeline [bgra8unorm/depth24plus-stencil8, alphaBlend]|ms:4|df:depth24plus-stencil8|tg:0:bgra8unorm:15:add.src-alpha.one-minus-src-alpha/add.one.one-minus-src-alpha,1:rgba16float:0:-|vx:0:8/vertex/[0@0/float32x2]|pl:#|pr:triangle-list/none///0|dz:0/less-equal/0/0/0////|mx:/0|vc:OVR_FAR_DEPTH_NDC=1|sh:#.vs/#.fs",
  ],
});
// What the banked verdicts named, verbatim.
const HYDRO_ONLY_DIFFERENCES = [
  "GPU census label only on tip: buffer:HydroFlowClipmap disabled placeholder ({n} B)",
];
const moonDifferences = (side) => [
  `request class only on ${side}: GET xhr /Build/CesiumUnminified/Assets/Textures/Moon/ldem_normal_1k.png`,
  `request class only on ${side}: GET xhr /Build/CesiumUnminified/Assets/Textures/Moon/lroc_color_poles_2k.jpg`,
  "GPU census label only on tip: buffer:HydroFlowClipmap disabled placeholder ({n} B)",
  `GPU census label only on ${side}: buffer:Moon uniforms`,
  `GPU census label only on ${side}: texture:Moon normal map`,
  `GPU census label only on ${side}: texture:Moon normal placeholder (flat)`,
  `GPU census label only on ${side}: texture:Moon placeholder`,
  `GPU census label only on ${side}: texture:Moon texture`,
];
// Each page: cell, page, the side its Moon rows were on (null: neither) and
// the differences the banked verdict named.
const INTAKE_PAGES = [
  ["E-D", "scene", null, HYDRO_ONLY_DIFFERENCES],
  ["E-D-HDR", "scene", null, HYDRO_ONLY_DIFFERENCES],
  ["E-ID-2d", "scene", "base", moonDifferences("base")],
  ["E-ID-cv", "scene", "base", moonDifferences("base")],
  ["E-ID-model", "control", null, HYDRO_ONLY_DIFFERENCES],
  ["E-ID-model", "subject", null, HYDRO_ONLY_DIFFERENCES],
  ["E-ID-tileset", "control", null, HYDRO_ONLY_DIFFERENCES],
  ["E-ID-tileset", "subject", "tip", moonDifferences("tip")],
  ["E-ID-classification", "control", null, HYDRO_ONLY_DIFFERENCES],
  ["E-ID-classification", "subject", null, HYDRO_ONLY_DIFFERENCES],
];

/**
 * A WebGPU identity page record of the trimmed reports: the common rows plus
 * `labels` and `requests`, with the stage answer `stage`.
 */
function intakePage({ cell, page, labels = [], requests = [], stage }) {
  const classes = [...INTAKE_COMMON.requests, ...requests].map(
    ([method, resourceType, cls]) => ({
      method,
      resourceType,
      class: cls,
      count: 1,
    }),
  );
  return {
    run: 0,
    cell,
    renderer: "webgpu",
    page,
    kind: "capture",
    notRun: null,
    stage: { rendererType: "webgpu", ...stage },
    readers: {
      requests: { available: true, total: classes.length, classes },
      workers: {
        available: true,
        classes: INTAKE_COMMON.workers.map(([cls, count]) => ({
          class: cls,
          count,
        })),
        count: INTAKE_COMMON.workers.length,
        unseen: [],
      },
      pipelineKeys: {
        available: true,
        names: [...INTAKE_COMMON.pipelineNames],
        stableKeys: [...INTAKE_COMMON.pipelineStableKeys],
      },
    },
    census: {
      byLabel: Object.fromEntries(
        [...INTAKE_COMMON.labels, ...labels].map((label) => [
          label,
          { created: 1 },
        ]),
      ),
    },
  };
}

/** The intake (tip) and Batch 1723 (base) pages, each side with `stage`. */
function intakeReports(stage) {
  const side = (which) =>
    INTAKE_PAGES.map(([cell, page, moonOn]) =>
      intakePage({
        cell,
        page,
        stage,
        labels: [
          ...(which === "tip" ? [HYDRO_LABEL] : []),
          ...(moonOn === which ? MOON7.labels : []),
        ],
        requests: moonOn === which ? MOON7.requests : [],
      }),
    );
  return { tip: side("tip"), base: side("base") };
}

test("default-identity-census: the negative control, the Batch 1724 intake against Batch 1723 at frame 0, still fails on all ten pages naming the HydroFlowClipmap placeholder", () => {
  const { tip, base } = intakeReports({ frameNumberAtStage: 0 });
  const verdicts = defaultIdentityCensusVerdicts(tip, base);
  assert.equal(verdicts.length, 10);
  for (const [index, verdict] of verdicts.entries()) {
    const [cell, page, , named] = INTAKE_PAGES[index];
    assert.equal(verdict.id, ID(page, "webgpu", cell, 0));
    assert.equal(verdict.pass, false, verdict.id);
    assert.equal(verdict.notRun, undefined, `${verdict.id}: ${verdict.reason}`);
    assert.ok(
      verdict.differences.includes(HYDRO_ONLY_DIFFERENCES[0]),
      `${verdict.id} names the placeholder`,
    );
    assert.deepEqual(verdict.differences, named, verdict.id);
  }
  // As banked (no frame number on either side) every page reads NOT RUN.
  const banked = intakeReports({});
  for (const verdict of defaultIdentityCensusVerdicts(
    banked.tip,
    banked.base,
  )) {
    assert.equal(verdict.notRun, true, verdict.id);
    assert.match(verdict.reason, /base page carries no frame number/);
    assert.match(verdict.reason, /tip page carries no frame number/);
  }
});

test("default-identity-census: no exemption, a pair that differs only by the Moon's seven rows at frame 0 fails naming the seven", () => {
  const stage = { frameNumberAtStage: 0 };
  const plain = intakePage({ cell: "E-D", page: "scene", stage });
  const moon = intakePage({
    cell: "E-D",
    page: "scene",
    stage,
    labels: MOON7.labels,
    requests: MOON7.requests,
  });
  for (const [tip, base, side] of [
    [plain, moon, "base"],
    [moon, plain, "tip"],
  ]) {
    const verdict = censusOf(tip, base);
    assert.equal(verdict.pass, false);
    assert.equal(verdict.notRun, undefined, verdict.reason);
    assert.deepEqual(
      verdict.differences,
      moonDifferences(side).filter((row) => !row.includes("HydroFlowClipmap")),
    );
    assert.equal(verdict.differences.length, 7);
  }
});

// ---------------------------------------------------------------------------
// Through the probe, over the fake browser.
// ---------------------------------------------------------------------------

const E2E_PIPELINES = [
  { key: "Globe rgba8|pl:3|sh:12.vs/12.fs", name: "Globe rgba8" },
];

/** The globals a fake page holds: a Worker, and the pipeline cache a WebGPU page has. */
const e2eWorldOf =
  (blobBase = "blob:null/") =>
  () => {
    class FakeWorker {
      constructor(url, options) {
        this.url = url;
        this.options = options;
      }
      terminate() {}
    }
    class FakeBlob {}
    let blobs = 0;
    return {
      Worker: FakeWorker,
      Blob: FakeBlob,
      URL: { createObjectURL: () => `${blobBase}${++blobs}` },
      viewer: {
        scene: {
          context: {
            webgpuPipelineCache: {
              listPipelineVariants: () => E2E_PIPELINES,
              getStats: () => ({ created: 1, size: 1 }),
            },
          },
        },
      },
    };
  };

const E2E_PAGE_CODE = `
  new Worker("http://localhost:8094/Build/Workers/createTerrain.js", { type: "module" });
  new Worker(
    URL.createObjectURL(
      new Blob(['import "http://localhost:8094/Build/Workers/createShimmed.js?token=SECRET-E2E-SHIM";']),
    ),
    { type: "module" },
  );`;
const E2E_WORKER_EVENTS = [
  "http://localhost:8094/Build/Workers/createTerrain.js",
  "blob:http://localhost:8094/00000000-0000",
];

/**
 * The fake browser of one run. `variant` is what differs between two runs of
 * one build: the tile, the staging size, the chunk hash and the blob address.
 */
const e2eFake = (extraRequests = [], variant = {}) => {
  const {
    tile = "9/9/9",
    staging = 256,
    hash = "WFTADVHO",
    blobBase = "blob:null/",
    workerEvents = E2E_WORKER_EVENTS,
    pageCode = E2E_PAGE_CODE,
    labelTile = "L1_12_5_3",
  } = variant;
  return {
    readerWorld: e2eWorldOf(blobBase),
    onPageLoad: (sandbox) => vm.runInContext(pageCode, sandbox),
    workerEventsFor: () => workerEvents,
    requestsFor: () =>
      [
        ...BASE_REQUESTS,
        {
          url: `http://localhost:8094/tiles/${tile}.png?access_token=SECRET-E2E`,
          type: "image",
        },
        ...(hash === null
          ? []
          : [{ url: `${WORKERS_DIR}/chunk-${hash}.js`, type: "script" }]),
        ...extraRequests,
      ].map(({ url, type, method }) => ({ url, method, resourceType: type })),
    censusByLabel: {
      ...Object.fromEntries(BASE_LABELS.map((key) => [key, { created: 1 }])),
      [`buffer:Terrain VB ${labelTile}`]: { created: 1 },
      [`buffer:Staging Buffer (${staging} bytes)`]: { created: 1 },
    },
  };
};

const pageIn = (report, cell, renderer) =>
  report.pages.find((page) => page.cell === cell && page.renderer === renderer);

test("through the probe: identity pages carry the readers unasked and other pages carry none", async () => {
  const ran = await p14Run("e2e-readers", ["--cells", "E-D,E-F"], e2eFake());
  assert.equal(ran.code, 0);
  for (const renderer of ["webgl", "webgpu"]) {
    const identity = pageIn(ran.report, "E-D", renderer);
    assert.ok(identity, `E-D on ${renderer}`);
    assert.equal(identity.readers.requests.available, true);
    assert.ok(
      identity.readers.requests.classes.some(
        (c) => c.class === "/tiles/{n}/{n}/{n}.png",
      ),
    );
    assert.equal(identity.readers.workers.available, true);
    assert.deepEqual(identity.readers.workers.workers, [
      { class: "/Build/Workers/createTerrain.js", type: "module" },
      { class: "blob:/Build/Workers/createShimmed.js", type: "module" },
    ]);
    assert.deepEqual(identity.readers.workers.unseen, []);
    assert.ok(identity.readers.pipelineKeys);
  }
  const flights = ran.report.pages.filter((page) => page.cell === "E-F");
  assert.ok(flights.length > 0, "the flight cell ran");
  for (const flight of flights) {
    assert.equal(flight.readers, undefined, "a flight page asks for no reader");
  }
  assert.doesNotMatch(JSON.stringify(ran.report), /SECRET-E2E|access_token/);
  assert.equal(
    ran.verdicts.some((v) => v.id.endsWith(DEFAULT_IDENTITY_CENSUS_VERDICT)),
    false,
    "no base report, no census verdict",
  );
});

test("through the probe: with a base report each identity page has the census verdict, and a self-comparison passes", async () => {
  const base = await p14Run(
    "e2e-base",
    ["--cells", "E-D", "--no-wait-pipelines"],
    e2eFake(),
  );
  const baseFile = `${tempRoot}/e2e-base/out/landing-cells-report.json`;
  assert.ok(fs.existsSync(baseFile));
  const same = await p14Run(
    "e2e-same",
    ["--cells", "E-D", "--no-wait-pipelines", "--base-report", baseFile],
    e2eFake(),
  );
  const censusVerdicts = same.verdicts.filter((v) =>
    v.id.endsWith(DEFAULT_IDENTITY_CENSUS_VERDICT),
  );
  assert.deepEqual(
    censusVerdicts.map((v) => v.id).sort(),
    [ID("scene", "webgl", "E-D", 0), ID("scene", "webgpu", "E-D", 0)].sort(),
  );
  for (const verdict of censusVerdicts) {
    assert.equal(verdict.pass, true, `${verdict.id}: ${verdict.reason}`);
  }
  assert.ok(base.report.pages.length > 0);
  // An extra request class on the tip makes both pages fail, naming it.
  const extra = await p14Run(
    "e2e-extra",
    ["--cells", "E-D", "--no-wait-pipelines", "--base-report", baseFile],
    e2eFake([{ url: "http://localhost:8094/Build/new.wasm", type: "fetch" }]),
  );
  for (const verdict of extra.verdicts.filter((v) =>
    v.id.endsWith(DEFAULT_IDENTITY_CENSUS_VERDICT),
  )) {
    assert.equal(verdict.pass, false, verdict.id);
    assert.ok(
      verdict.differences.includes(
        "request class only on tip: GET fetch /Build/new.wasm",
      ),
      verdict.id,
    );
  }
});

test("through the probe: a base report taken without the readers reads NOT RUN, naming the reader", async () => {
  const base = await p14Run(
    "e2e-old-base",
    ["--cells", "E-D", "--no-wait-pipelines"],
    e2eFake(),
  );
  const file = `${tempRoot}/e2e-old-base/out/landing-cells-report.json`;
  const report = JSON.parse(fs.readFileSync(file, "utf8"));
  for (const page of report.pages) {
    delete page.readers;
  }
  const oldFile = `${tempRoot}/e2e-old-base/out/landing-cells-report-old.json`;
  fs.writeFileSync(oldFile, JSON.stringify(report));
  assert.equal(base.code, 0);
  const tip = await p14Run(
    "e2e-old-tip",
    ["--cells", "E-D", "--no-wait-pipelines", "--base-report", oldFile],
    e2eFake(),
  );
  const verdicts = tip.verdicts.filter((v) =>
    v.id.endsWith(DEFAULT_IDENTITY_CENSUS_VERDICT),
  );
  assert.equal(verdicts.length, 2);
  for (const verdict of verdicts) {
    assert.equal(verdict.notRun, true, verdict.id);
    assert.match(
      verdict.reason,
      /base page carries no record of the requests reader/,
    );
  }
});

// The page's own render loop, as CesiumWidget runs it: once the page has
// assigned its Viewer, each animation frame draws (the scene's frame number
// goes up) only while `useDefaultRenderLoop` is true.
const OWN_LOOP_FRAMES = 4;
const OWN_LOOP_PAGE_CODE = `
  globalThis.viewer = globalThis.__appViewer;
  for (let frame = 0; frame < ${OWN_LOOP_FRAMES}; frame++) {
    const viewer = globalThis.viewer;
    if (viewer.useDefaultRenderLoop === true) {
      viewer.scene.frameState.frameNumber++;
    }
  }`;

/** The e2e fake whose page assigns a Viewer with its loop on, then runs it. */
const ownLoopFake = () => {
  const fake = e2eFake();
  return {
    ...fake,
    readerWorld: () => {
      const { viewer, ...world } = fake.readerWorld();
      viewer.useDefaultRenderLoop = true;
      viewer.scene.requestRenderMode = true;
      viewer.scene.frameState = { frameNumber: 0 };
      return { ...world, __appViewer: viewer };
    },
    onPageLoad: (sandbox) => {
      fake.onPageLoad(sandbox);
      vm.runInContext(OWN_LOOP_PAGE_CODE, sandbox);
    },
  };
};

test("through the probe: an identity page holds its own loop from the Viewer's assignment, the stage records frame 0 and the census compares; a page without the hold drew its frames", async () => {
  const ran = await p14Run(
    "e2e-hold",
    ["--cells", "E-D,E-F", "--no-wait-pipelines"],
    ownLoopFake(),
  );
  const holdScripts = ran.log.scripts.filter(
    (script) =>
      typeof script?.content === "string" &&
      script.content.includes(RENDER_LOOP_HOLD_MARKER),
  );
  assert.ok(holdScripts.length > 0, "the hold was installed");
  for (const renderer of ["webgl", "webgpu"]) {
    const identity = pageIn(ran.report, "E-D", renderer);
    assert.ok(identity, `E-D on ${renderer}`);
    assert.equal(identity.stage.frameNumberAtStage, 0, renderer);
    assert.deepEqual(identity.stage.renderLoopHold, {
      assignments: [
        {
          at: "viewer-assigned",
          frameNumber: 0,
          defaultRenderLoopWas: true,
          requestRenderModeWas: true,
          held: true,
        },
      ],
    });
  }
  // The flight cell is not an identity cell: no hold, and its page's own
  // loop drew every frame before the stage.
  const flights = ran.report.pages.filter((page) => page.cell === "E-F");
  assert.ok(flights.length > 0);
  for (const flight of flights) {
    assert.equal(flight.stage.frameNumberAtStage, OWN_LOOP_FRAMES);
    assert.equal(flight.stage.renderLoopHold, null);
  }
  // Against a base report of the same build, the held pages are compared and
  // pass.
  const baseFile = `${tempRoot}/e2e-hold/out/landing-cells-report.json`;
  const tip = await p14Run(
    "e2e-hold-tip",
    ["--cells", "E-D", "--no-wait-pipelines", "--base-report", baseFile],
    ownLoopFake(),
  );
  const census = tip.verdicts.filter((v) =>
    v.id.endsWith(DEFAULT_IDENTITY_CENSUS_VERDICT),
  );
  assert.equal(census.length, 2);
  for (const verdict of census) {
    assert.equal(verdict.pass, true, `${verdict.id}: ${verdict.reason}`);
  }
});

// ---------------------------------------------------------------------------
// The URL class on the names a build really holds.
// ---------------------------------------------------------------------------

// Names from Build/CesiumUnminified/Workers and Build/CesiumUnminified/ThirdParty:
// a bundler's eight-character content hash, a named chunk, an unhashed worker
// script and a WASM module.
const BUILD = "http://localhost:8094/Build/CesiumUnminified";
const REAL_NAME_CASES = [
  [
    "Workers/chunk-2E6PA46F.js",
    "/Build/CesiumUnminified/Workers/chunk-{hash}.js",
  ],
  [
    "Workers/chunk-WFTADVHO.js",
    "/Build/CesiumUnminified/Workers/chunk-{hash}.js",
  ],
  [
    "Workers/chunk-ABCD1234.js",
    "/Build/CesiumUnminified/Workers/chunk-{hash}.js",
  ],
  [
    "Workers/WebGPUContext-ULZ45SYB.js",
    "/Build/CesiumUnminified/Workers/WebGPUContext-{hash}.js",
  ],
  [
    "Workers/WebGPUShaderTranslator-I5EXYYKA.js",
    "/Build/CesiumUnminified/Workers/WebGPUShaderTranslator-{hash}.js",
  ],
  [
    "Workers/CloudWeatherOctree-SUOBAIGJ.js",
    "/Build/CesiumUnminified/Workers/CloudWeatherOctree-{hash}.js",
  ],
  [
    "Workers/astronomy-CCPVNYEK.js",
    "/Build/CesiumUnminified/Workers/astronomy-{hash}.js",
  ],
  [
    "Workers/dist-UQBBPBQV.js",
    "/Build/CesiumUnminified/Workers/dist-{hash}.js",
  ],
  [
    "Workers/meshoptimizer-5HKFLK6M.js",
    "/Build/CesiumUnminified/Workers/meshoptimizer-{hash}.js",
  ],
  [
    "Workers/naga_wasm-QA7JXWXH.js",
    "/Build/CesiumUnminified/Workers/naga_wasm-{hash}.js",
  ],
  [
    "Workers/zip-reader-W2OC656S.js",
    "/Build/CesiumUnminified/Workers/zip-reader-{hash}.js",
  ],
  [
    "Workers/createVerticesFromHeightmap.js",
    "/Build/CesiumUnminified/Workers/createVerticesFromHeightmap.js",
  ],
  [
    "Workers/transferTypedArrayTest.js",
    "/Build/CesiumUnminified/Workers/transferTypedArrayTest.js",
  ],
  [
    "Workers/RendererWorker.js",
    "/Build/CesiumUnminified/Workers/RendererWorker.js",
  ],
  [
    "Workers/createTaskProcessorWorker.js",
    "/Build/CesiumUnminified/Workers/createTaskProcessorWorker.js",
  ],
  ["Workers/decodeDraco.js", "/Build/CesiumUnminified/Workers/decodeDraco.js"],
  [
    "Workers/gaussianSplatSorter.js",
    "/Build/CesiumUnminified/Workers/gaussianSplatSorter.js",
  ],
  [
    "ThirdParty/draco_decoder.wasm",
    "/Build/CesiumUnminified/ThirdParty/draco_decoder.wasm",
  ],
  [
    "ThirdParty/basis_transcoder.wasm",
    "/Build/CesiumUnminified/ThirdParty/basis_transcoder.wasm",
  ],
  ["index.js", "/Build/CesiumUnminified/index.js"],
  ["Cesium.js", "/Build/CesiumUnminified/Cesium.js"],
];

test("urlClass: the names a build really holds, the content hash folded behind the stem and nothing else", () => {
  for (const [name, expected] of REAL_NAME_CASES) {
    assert.equal(urlClass(`${BUILD}/${name}`), expected, name);
  }
  // Two content hashes of one chunk are one class; two stems are two.
  assert.equal(
    urlClass(`${BUILD}/Workers/chunk-WFTADVHO.js`),
    urlClass(`${BUILD}/Workers/chunk-ABCD1234.js`),
  );
  assert.notEqual(
    urlClass(`${BUILD}/Workers/WebGPUContext-ULZ45SYB.js`),
    urlClass(`${BUILD}/Workers/WebGPUOceanRenderer-TFV4UC6T.js`),
  );
  // A name of eight capitals that is not behind a dash stays.
  assert.equal(
    urlClass(`${BUILD}/Workers/ABCDEFGH.js`),
    "/Build/CesiumUnminified/Workers/ABCDEFGH.js",
  );
});

// ---------------------------------------------------------------------------
// The GPU label class on the labels the engine builds.
// ---------------------------------------------------------------------------

const LABEL_FIXTURE = JSON.parse(
  fs.readFileSync(
    new URL("./fixtures/gpu-label-shapes.json", import.meta.url),
    "utf8",
  ),
);

// A value for each kind of expression, twice: what two runs of one build
// would substitute. A word is the same on both sides (the page builds the
// same words); a number, a tile key, a GUID and a hex id are not.
const SAMPLES = {
  number: ["3", "47"],
  "tile-key": ["L1_12_5_3", "L2_130_44_9"],
  guid: [
    "3f2a9c1e-5b7d-4e2a-8c1f-0a9b3d5e7f11",
    "c0ffee12-ab34-4d56-9e78-1234567890ab",
  ],
  hex: ["1f3a9c", "a07c55"],
  word: ["Word", "Word"],
  "structural-key": ["key", "key"],
  format: ["rgba16float", "rgba16float"],
  "sample-count": ["4", "4"],
};
// One part changed and the others left as they were: what a page that differs
// in that part would substitute.
const CHANGED = {
  number: "47",
  "tile-key": "L2_130_44_9",
  guid: "c0ffee12-ab34-4d56-9e78-1234567890ab",
  hex: "a07c55",
  word: "Other",
  "structural-key": "other",
  format: "rgba32float",
  "sample-count": "1",
};
const DECIMAL_PAGE_SIZE = /toFixed\(1\)/;
const FOLDS = new Set(["number", "tile-key", "guid", "hex"]);
const sampleOf = (entry, side) =>
  DECIMAL_PAGE_SIZE.test(entry.expr)
    ? ["1.5", "64.0"][side]
    : /variantHex$/.test(entry.expr)
      ? ["00ff12ab", "7c01e9d4"][side]
      : SAMPLES[entry.kind][side];
const render = (shape, side) => {
  let label = shape.template;
  for (const entry of shape.exprs) {
    const escaped = entry.expr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    label = label.replace(new RegExp(`\\$\\{\\s*${escaped}\\s*\\}`), () =>
      sampleOf(entry, side),
    );
  }
  return label;
};

test("gpu labels: every shape the engine builds reads the same on two runs of one build, and the rules are what folds them", () => {
  assert.ok(LABEL_FIXTURE.list.length >= 300, "the search found the shapes");
  assert.equal(LABEL_FIXTURE.shapes, LABEL_FIXTURE.list.length);
  let withNoise = 0;
  let wordsOnly = 0;
  const unclassified = [];
  for (const shape of LABEL_FIXTURE.list) {
    const noisy = shape.exprs.some((e) =>
      ["number", "tile-key", "guid", "hex"].includes(e.kind),
    );
    for (const kind of [
      "texture",
      "buffer",
      "renderPipeline",
      "computePipeline",
    ]) {
      const a = labelKeyClass(`${kind}:${render(shape, 0)}`);
      const b = labelKeyClass(`${kind}:${render(shape, 1)}`);
      assert.equal(a, b, `${shape.template} (${shape.sites[0]})`);
    }
    if (noisy) {
      withNoise++;
      assert.notEqual(
        render(shape, 0),
        render(shape, 1),
        `the samples differ on ${shape.template}`,
      );
    } else {
      wordsOnly++;
      assert.equal(render(shape, 0), render(shape, 1), shape.template);
    }
    for (const e of shape.exprs) {
      if (!Object.hasOwn(SAMPLES, e.kind)) {
        unclassified.push(`${shape.sites[0]} ${e.expr}`);
      }
    }
  }
  // Every shape is covered by a rule or holds only words; none is left over.
  assert.deepEqual(unclassified, []);
  assert.equal(withNoise + wordsOnly, LABEL_FIXTURE.list.length);
  assert.ok(withNoise >= 130, `shapes with a run-to-run part: ${withNoise}`);
});

// A label of the shape with every part at its first sample, and the part
// `index` at `value` instead.
const renderWith = (shape, index, value) => {
  let label = shape.template;
  shape.exprs.forEach((entry, at) => {
    const escaped = entry.expr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    label = label.replace(new RegExp(`\\$\\{\\s*${escaped}\\s*\\}`), () =>
      at === index ? value : sampleOf(entry, 0),
    );
  });
  return label;
};

test("gpu labels: the table over the engine's shapes, a part that varies folds and a format, a sample count or a word stays", () => {
  let folded = 0;
  let kept = 0;
  const wrong = [];
  for (const shape of LABEL_FIXTURE.list) {
    // The fixture says which parts of the shape fold and which are kept.
    assert.deepEqual(
      shape.fold,
      shape.exprs.filter((e) => FOLDS.has(e.kind)).map((e) => e.expr),
      shape.template,
    );
    assert.deepEqual(
      shape.keep,
      shape.exprs.filter((e) => !FOLDS.has(e.kind)).map((e) => e.expr),
      shape.template,
    );
    for (const [index, entry] of shape.exprs.entries()) {
      const value = DECIMAL_PAGE_SIZE.test(entry.expr)
        ? "64.0"
        : /variantHex$/.test(entry.expr)
          ? "7c01e9d4"
          : CHANGED[entry.kind];
      const same =
        labelClass(renderWith(shape, index, value)) ===
        labelClass(renderWith(shape, -1, ""));
      if (FOLDS.has(entry.kind)) {
        folded++;
        if (!same)
          wrong.push(
            `${shape.sites[0]}: ${entry.expr} should fold in ${shape.template}`,
          );
      } else {
        kept++;
        if (same)
          wrong.push(
            `${shape.sites[0]}: ${entry.expr} should be kept in ${shape.template}`,
          );
      }
    }
  }
  assert.deepEqual(wrong, []);
  // The table's size, so a shrunk fixture or a rule that stopped folding shows.
  assert.ok(folded >= 150, `parts that fold: ${folded}`);
  assert.ok(kept >= 190, `parts that are kept: ${kept}`);
  assert.ok(LABEL_FIXTURE.shapesByExpressionKind.format >= 8);
  assert.ok(LABEL_FIXTURE.shapesByExpressionKind["sample-count"] >= 15);
});

test("gpu labels: the rule table, one row per kind of run-to-run part", () => {
  const rows = [
    ["Terrain VB L1_12_5_3", "Terrain VB L{n}_{n}_{n}_{n}"],
    ["imagery_merc_L0_4_5_6", "imagery_merc_L{n}_{n}_{n}_{n}"],
    ["Staging Buffer (256 bytes)", "Staging Buffer ({n} bytes)"],
    ["Uniform Buffer (Pooled, 65536B)", "Uniform Buffer (Pooled, {n}B)"],
    ["Batch texture 64x64", "Batch texture {n}x{n}"],
    ["Terrain IB 12", "Terrain IB {n}"],
    ["Model (1024×512×4)", "Model ({n}x{n})"],
    ["Page 3 (12.5MB)", "Page {n} ({n}MB)"],
    [
      "ctx-3f2a9c1e-5b7d-4e2a-8c1f-0a9b3d5e7f11-cascade-2",
      "ctx-{guid}-cascade-{n}",
    ],
    [
      "GlobeTerrain shader (defines=0x1F3A)",
      "GlobeTerrain shader (defines=0x{hex})",
    ],
    ["Model OIT [00ff12ab]", "Model OIT [{hex}]"],
    ["Globe tile", "Globe tile"],
    // A format, a sample count and a dimension word keep their numbers.
    [
      "Cloud primary composition rgba16float",
      "Cloud primary composition rgba16float",
    ],
    [
      "Sun procedural texture [256^2 rgba8unorm]",
      "Sun procedural texture [{n}^{n} rgba8unorm]",
    ],
    [
      "Pipeline [bgra8unorm/depth24plus/ms=4]",
      "Pipeline [bgra8unorm/depth24plus/ms=4]",
    ],
    ["Mip_depth32float-stencil8_L3", "Mip_depth32float-stencil8_L{n}"],
    ["InvertClassification_color_4x", "InvertClassification_color_4x"],
    ["Phase8a_GBuffer_MSAA_x4_View", "Phase{n}a_GBuffer_MSAA_x4_View"],
    ["Renderbuffer Storage (4x MSAA)", "Renderbuffer Storage (4x MSAA)"],
    ["Blit 2D", "Blit 2D"],
    ["Blit 3D", "Blit 3D"],
    ["Blit 2d-array", "Blit 2d-array"],
    ["Model PBR [alpha=BLEND,ds=true]", "Model PBR [alpha=BLEND,ds=true]"],
  ];
  for (const [label, expected] of rows) {
    assert.equal(labelClass(label), expected, label);
  }
  assert.equal(
    labelKeyClass("buffer:Staging Buffer (256 bytes)"),
    "buffer:Staging Buffer ({n} bytes)",
  );
  assert.equal(labelKeyClass("(no kind)"), "(no kind)");
  // Two labels that differ only in one of the three are two classes.
  for (const [a, b] of [
    ["Tex rgba16float", "Tex rgba32float"],
    ["Tex [256^2 rgba8unorm]", "Tex [256^2 rgba16float]"],
    ["Pass_resolve_1x", "Pass_resolve_4x"],
    ["Pipeline ms=1", "Pipeline ms=4"],
    ["Blit 2D", "Blit 3D"],
    ["Blit 2D", "Blit cube"],
  ]) {
    assert.notEqual(labelClass(a), labelClass(b), `${a} against ${b}`);
  }
  // And a part that varies between two runs of one build still folds.
  for (const [a, b] of [
    ["Tex rgba16float L1_12_5_3", "Tex rgba16float L2_130_44_9"],
    ["Staging (256 bytes) _4x", "Staging (65536 bytes) _4x"],
    [
      "Buf 3f2a9c1e-5b7d-4e2a-8c1f-0a9b3d5e7f11 2D",
      "Buf c0ffee12-ab34-4d56-9e78-1234567890ab 2D",
    ],
  ]) {
    assert.equal(labelClass(a), labelClass(b), `${a} against ${b}`);
  }
  assert.deepEqual(
    unlabelledCounts({
      byLabel: {
        "buffer:(unlabelled)": { created: 3 },
        "texture:(unlabelled)": { created: 2 },
        "texture:Globe tile": { created: 9 },
      },
    }),
    { buffer: 3, texture: 2 },
  );
});

// ---------------------------------------------------------------------------
// Option parity, URLs in reasons, the worker record.
// ---------------------------------------------------------------------------

test("default-identity-census: base and tip must have run with the same census-relevant options", () => {
  const tip = pageOf();
  const base = pageOf();
  const plain = censusOptionsOf({ frames: 120, warmup: 30, passFrames: 60 });
  const perf = censusOptionsOf({
    perf: true,
    frames: 120,
    warmup: 30,
    passFrames: 60,
  });
  const longer = censusOptionsOf({
    perf: true,
    frames: 300,
    warmup: 30,
    passFrames: 60,
  });
  const traced = censusOptionsOf({ cloudStartupTrace: true });
  const verdict = (a, b) =>
    defaultIdentityCensusVerdicts([tip], [base], { tip: a, base: b })[0];
  assert.equal(verdict(plain, plain).pass, true);
  assert.equal(verdict(perf, perf).pass, true);
  // The window lengths only matter when the window ran.
  assert.equal(
    verdict(censusOptionsOf({ frames: 1 }), censusOptionsOf({ frames: 999 }))
      .pass,
    true,
  );
  for (const [a, b, named] of [
    [perf, plain, /--perf \(tip true, base false\)/],
    [plain, perf, /--perf \(tip false, base true\)/],
    [longer, perf, /--frames \(tip 300, base 120\)/],
    [traced, plain, /--cloud-startup-trace \(tip true, base false\)/],
  ]) {
    const v = verdict(a, b);
    assert.equal(v.notRun, true, String(named));
    assert.match(v.reason, named);
  }
  // A base report's own fields read back the same way.
  assert.deepEqual(
    censusOptionsOfReport({
      perf: true,
      windows: { frames: 120, warmup: 30, passFrames: 60 },
    }),
    perf,
  );
  assert.deepEqual(
    censusOptionsOfReport({ options: { cloudStartupTrace: true } }),
    traced,
  );
  // Without the options the comparison is the caller's to make, not this one's.
  assert.equal(defaultIdentityCensusVerdicts([tip], [base])[0].pass, true);
});

// Every option the probe accepts: the runtime's core flags, the slot flag and
// the probe's own table.
const PROBE_OPTION_SPECS = [
  ...CORE_OPTION_SPECS,
  EDGE_SLOT_LOCK_OPTION,
  ...descriptor.args.extraOptions,
];

test("default-identity-census: every option of the probe is in the parity set or in the listed exempt set, with a reason", () => {
  // A new option of the probe fails here until it is put in one of the two.
  assert.deepEqual(unclassifiedOptionKeys(PROBE_OPTION_SPECS), []);
  assert.deepEqual(unclassifiedOptionKeys([{ key: "someNewProbeOption" }]), [
    "someNewProbeOption",
  ]);
  const accepted = new Set(PROBE_OPTION_SPECS.map((spec) => spec.key));
  const parity = Object.keys(CENSUS_PARITY_OPTIONS);
  const exempt = Object.keys(CENSUS_EXEMPT_OPTIONS);
  for (const key of [...parity, ...exempt]) {
    assert.ok(
      accepted.has(key),
      `${key} is listed but the probe has no such option`,
    );
  }
  assert.deepEqual(
    parity.filter((key) => exempt.includes(key)),
    [],
    "an option is in one set only",
  );
  assert.equal(parity.length + exempt.length, accepted.size);
  for (const table of [CENSUS_PARITY_OPTIONS, CENSUS_EXEMPT_OPTIONS]) {
    for (const [key, reason] of Object.entries(table)) {
      assert.ok(String(reason).length > 20, `${key} has its reason beside it`);
    }
  }
});

test("default-identity-census: two runs whose parity options differ are refused with the option named, and a run with itself is identical under every combination", () => {
  // A base report as the landing receipt writes it: perf, windows, options.
  const reportOf = (run) => ({
    perf: run.perf === true,
    windows: {
      frames: run.frames,
      warmup: run.warmup,
      passFrames: run.passFrames,
    },
    options: run,
  });
  const verdict = (a, b) =>
    defaultIdentityCensusVerdicts([pageOf()], [pageOf()], {
      tip: censusOptionsOf(a),
      base: censusOptionsOfReport(reportOf(b)),
    })[0];
  // One row per parity option with the flag the refusal names.
  const flagOf = {
    perf: "--perf",
    frames: "--frames",
    warmup: "--warmup",
    passFrames: "--pass-frames",
    passFrameWindow: "--pass-frame-window",
    cloudStartupTrace: "--cloud-startup-trace",
    readers: "--readers",
    sentinelPositiveControl: "--sentinel-positive-control",
    noCellPerf: "--no-cell-perf",
    waitPipelines: "--wait-pipelines",
    noWaitPipelines: "--no-wait-pipelines",
    headed: "--headed",
  };
  assert.deepEqual(
    Object.keys(flagOf).sort(),
    Object.keys(CENSUS_PARITY_OPTIONS).sort(),
  );
  const differing = {
    perf: [{ perf: true }, {}],
    frames: [
      { perf: true, frames: 300 },
      { perf: true, frames: 120 },
    ],
    warmup: [
      { perf: true, warmup: 90 },
      { perf: true, warmup: 30 },
    ],
    passFrames: [
      { perf: true, passFrames: 10 },
      { perf: true, passFrames: 60 },
    ],
    passFrameWindow: [{ passFrameWindow: 20 }, {}],
    cloudStartupTrace: [{ cloudStartupTrace: true }, {}],
    readers: [{ readers: "weather-ticks" }, {}],
    sentinelPositiveControl: [{ sentinelPositiveControl: true }, {}],
    noCellPerf: [{ noCellPerf: true }, {}],
    waitPipelines: [{ waitPipelines: true }, {}],
    noWaitPipelines: [{ noWaitPipelines: true }, {}],
    headed: [{ headed: true }, {}],
  };
  for (const [key, [tip, base]] of Object.entries(differing)) {
    const v = verdict(tip, base);
    assert.equal(v.notRun, true, key);
    assert.match(v.reason, new RegExp(`${flagOf[key]} \\(tip`), key);
  }
  // The readers are compared as a set, whatever the order or the spaces.
  assert.equal(
    verdict(
      { readers: "refresh-counters, weather-ticks" },
      { readers: "weather-ticks,refresh-counters" },
    ).pass,
    true,
  );
  // A run compared with itself, under every combination of the switches.
  const switches = [
    "perf",
    "cloudStartupTrace",
    "sentinelPositiveControl",
    "noCellPerf",
    "waitPipelines",
    "noWaitPipelines",
    "headed",
  ];
  let combinations = 0;
  for (let mask = 0; mask < 1 << switches.length; mask++) {
    for (const readers of [
      "",
      "weather-ticks",
      "refresh-counters,weather-ticks",
    ]) {
      for (const passFrameWindow of [undefined, 20]) {
        const run = {
          frames: 120,
          warmup: 30,
          passFrames: 60,
          readers,
          passFrameWindow,
        };
        switches.forEach((name, bit) => {
          if (mask & (1 << bit)) run[name] = true;
        });
        const v = verdict(run, run);
        assert.equal(v.pass, true, JSON.stringify(run));
        assert.notEqual(v.notRun, true, JSON.stringify(run));
        combinations++;
      }
    }
  }
  assert.equal(combinations, 128 * 3 * 2);
});

test("default-identity-census: no address reaches a reason", () => {
  assert.equal(
    scrub(
      "seam http://localhost:8094/a?token=SECRET and blob:null/xyz and data:image/png;base64,AAA",
    ),
    "seam <url> and <url> and <url>",
  );
  assert.equal(
    scrub("NOT AVAILABLE: viewer.scene.context.webgpuPipelineCache"),
    "NOT AVAILABLE: viewer.scene.context.webgpuPipelineCache",
  );
  const verdicts = defaultIdentityCensusVerdicts(
    [
      pageOf({
        unavailable: {
          pipelineKeys: "threw at http://localhost:8094/x?token=SECRET-SEAM",
        },
      }),
    ],
    [pageOf()],
  );
  assert.equal(verdicts[0].notRun, true);
  assert.doesNotMatch(JSON.stringify(verdicts), /SECRET|localhost/);
});

test("workers: classes with counts, a blob worker by what its shim names, and no shim text kept", () => {
  const record = buildWorkersRecord({
    installed: true,
    workers: [
      { url: "http://h/Workers/a.js", type: "module" },
      { url: "http://h/Workers/a.js", type: "module" },
      {
        url: "blob:http://h/1",
        blob: true,
        type: "module",
        shim: {
          imports: ["http://h/Workers/chunk-WFTADVHO.js?token=SECRET-W"],
          ids: [],
          digest: "0a1b2c3d",
        },
      },
      {
        url: "blob:http://h/2",
        blob: true,
        type: "module",
        shim: {
          imports: ["blob:null/embedded"],
          ids: ["createCloudWeather"],
          digest: "0a1b2c3d",
        },
      },
      {
        url: "blob:http://h/3",
        blob: true,
        type: "module",
        shim: { imports: [], ids: [], digest: "deadbeef" },
      },
      { url: "blob:http://h/4", blob: true, type: "module", shim: null },
    ],
    failed: [],
  });
  assert.deepEqual(record.classes, [
    { class: "/Workers/a.js", count: 2 },
    { class: "blob", count: 1 },
    { class: "blob:/Workers/chunk-{hash}.js", count: 1 },
    { class: "blob:shim:deadbeef", count: 1 },
    { class: "blob:worker:createCloudWeather", count: 1 },
  ]);
  assert.doesNotMatch(JSON.stringify(record), /SECRET|localhost|http:/);
  // Playwright's own event: a class the census lacks is the instrument's gap.
  const gap = buildWorkersRecord(
    {
      installed: true,
      workers: [{ url: "http://h/Workers/a.js" }],
      failed: [],
    },
    ["/Workers/a.js", "/Workers/b.js", "blob"],
  );
  assert.deepEqual(gap.unseen, [
    { class: "/Workers/b.js", count: 1 },
    { class: "blob", count: 1 },
  ]);
  assert.deepEqual(
    buildWorkersRecord({ installed: true, workers: [], failed: [] }).unseen,
    undefined,
  );
});

// ---------------------------------------------------------------------------
// Through the probe: main against main.
// ---------------------------------------------------------------------------

const censusVerdictsOf = (ran) =>
  ran.verdicts.filter((v) => v.id.endsWith(DEFAULT_IDENTITY_CENSUS_VERDICT));

test("through the probe: main against main with other tiles, staging sizes, chunk hashes, label keys and blob addresses passes", async () => {
  await p14Run(
    "e2e-mm-base",
    ["--cells", "E-D", "--no-wait-pipelines"],
    e2eFake([], {}),
  );
  const baseFile = `${tempRoot}/e2e-mm-base/out/landing-cells-report.json`;
  const other = await p14Run(
    "e2e-mm-tip",
    ["--cells", "E-D", "--no-wait-pipelines", "--base-report", baseFile],
    e2eFake([], {
      tile: "7/301/22",
      staging: 4096,
      hash: "Q7XK2M3P",
      blobBase: "blob:http://localhost:9999/zz-",
      labelTile: "L2_130_44_9",
    }),
  );
  const verdicts = censusVerdictsOf(other);
  assert.equal(verdicts.length, 2);
  for (const verdict of verdicts) {
    assert.equal(verdict.pass, true, `${verdict.id}: ${verdict.reason}`);
    assert.deepEqual(verdict.differences, [], verdict.id);
  }
  const report = JSON.stringify(other.report);
  assert.doesNotMatch(report, /SECRET-E2E|access_token|SECRET-E2E-SHIM|zz-/);
});

test("through the probe: a worker Playwright saw and the census did not reads NOT RUN on both pages", async () => {
  await p14Run(
    "e2e-gap-base",
    ["--cells", "E-D", "--no-wait-pipelines"],
    e2eFake(),
  );
  const baseFile = `${tempRoot}/e2e-gap-base/out/landing-cells-report.json`;
  const gap = await p14Run(
    "e2e-gap-tip",
    ["--cells", "E-D", "--no-wait-pipelines", "--base-report", baseFile],
    e2eFake([], {
      workerEvents: [
        ...E2E_WORKER_EVENTS,
        "http://localhost:8094/Build/Workers/createNested.js",
      ],
    }),
  );
  const verdicts = censusVerdictsOf(gap);
  assert.equal(verdicts.length, 2);
  for (const verdict of verdicts) {
    assert.equal(verdict.notRun, true, verdict.id);
    assert.match(
      verdict.reason,
      /tip: Playwright saw 1 more worker of class \/Build\/Workers\/createNested\.js/,
    );
  }
});

test("through the probe: a page that starts no worker while a worker script was requested reads NOT RUN", async () => {
  const none = { pageCode: "void 0;", workerEvents: [] };
  const withRequest = [
    { url: `${WORKERS_DIR}/createVerticesFromHeightmap.js`, type: "script" },
  ];
  await p14Run(
    "e2e-nw-base",
    ["--cells", "E-D", "--no-wait-pipelines"],
    e2eFake(withRequest, none),
  );
  const baseFile = `${tempRoot}/e2e-nw-base/out/landing-cells-report.json`;
  const same = await p14Run(
    "e2e-nw-tip",
    ["--cells", "E-D", "--no-wait-pipelines", "--base-report", baseFile],
    e2eFake(withRequest, none),
  );
  for (const verdict of censusVerdictsOf(same)) {
    assert.equal(verdict.notRun, true, verdict.id);
    assert.match(
      verdict.reason,
      /no worker recorded on either side while the request census shows/,
    );
  }
  // The same pages with no worker script requested pass.
  await p14Run(
    "e2e-nw2-base",
    ["--cells", "E-D", "--no-wait-pipelines"],
    e2eFake([], { ...none, hash: null }),
  );
  const base2 = `${tempRoot}/e2e-nw2-base/out/landing-cells-report.json`;
  const quiet = await p14Run(
    "e2e-nw2-tip",
    ["--cells", "E-D", "--no-wait-pipelines", "--base-report", base2],
    e2eFake([], { ...none, hash: null }),
  );
  for (const verdict of censusVerdictsOf(quiet)) {
    assert.equal(verdict.pass, true, `${verdict.id}: ${verdict.reason}`);
  }
});

test("through the probe: a base taken without --perf against a --perf tip reads NOT RUN, naming the option", async () => {
  await p14Run(
    "e2e-opt-base",
    ["--cells", "E-D", "--no-wait-pipelines"],
    e2eFake(),
  );
  const baseFile = `${tempRoot}/e2e-opt-base/out/landing-cells-report.json`;
  const perf = await p14Run(
    "e2e-opt-tip",
    [
      "--cells",
      "E-D",
      "--no-wait-pipelines",
      "--perf",
      "--base-report",
      baseFile,
    ],
    e2eFake(),
  );
  const verdicts = censusVerdictsOf(perf);
  assert.equal(verdicts.length, 2);
  for (const verdict of verdicts) {
    assert.equal(verdict.notRun, true, verdict.id);
    assert.match(verdict.reason, /--perf \(tip true, base false\)/);
  }
});

test("through the probe: a base taken without --readers against a tip with them reads NOT RUN, naming the option", async () => {
  await p14Run(
    "e2e-readers-base",
    ["--cells", "E-D", "--no-wait-pipelines"],
    e2eFake(),
  );
  const baseFile = `${tempRoot}/e2e-readers-base/out/landing-cells-report.json`;
  const readers = await p14Run(
    "e2e-readers-tip",
    [
      "--cells",
      "E-D",
      "--no-wait-pipelines",
      "--readers",
      "refresh-counters",
      "--base-report",
      baseFile,
    ],
    e2eFake(),
  );
  const verdicts = censusVerdictsOf(readers);
  assert.equal(verdicts.length, 2);
  for (const verdict of verdicts) {
    assert.equal(verdict.notRun, true, verdict.id);
    assert.match(
      verdict.reason,
      /--readers \(tip refresh-counters, base none\)/,
    );
  }
});

test("through the probe: a blob worker whose shim holds a blob address is one class on two runs of one build", async () => {
  const shimPage = (address) => `
    new Worker(
      URL.createObjectURL(
        new Blob(['self.target = "${address}"; self.ready = true;']),
      ),
      { type: "module" },
    );`;
  const events = ["blob:http://localhost:8094/00000000-0000"];
  await p14Run(
    "e2e-shim-base",
    ["--cells", "E-D", "--no-wait-pipelines"],
    e2eFake([], {
      pageCode: shimPage("blob:http://localhost:8094/aaaa-1111"),
      workerEvents: events,
    }),
  );
  const baseFile = `${tempRoot}/e2e-shim-base/out/landing-cells-report.json`;
  const tip = await p14Run(
    "e2e-shim-tip",
    ["--cells", "E-D", "--no-wait-pipelines", "--base-report", baseFile],
    e2eFake([], {
      pageCode: shimPage("blob:http://localhost:8094/bbbb-2222"),
      workerEvents: events,
      blobBase: "blob:http://localhost:9999/zz-",
    }),
  );
  const verdicts = censusVerdictsOf(tip);
  assert.equal(verdicts.length, 2);
  for (const verdict of verdicts) {
    assert.equal(verdict.pass, true, `${verdict.id}: ${verdict.reason}`);
  }
  const classes = pageIn(tip.report, "E-D", "webgpu").readers.workers.classes;
  assert.equal(classes.length, 1);
  assert.match(classes[0].class, /^blob:shim:[0-9a-f]{8}$/);
});
