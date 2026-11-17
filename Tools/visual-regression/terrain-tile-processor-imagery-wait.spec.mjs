// terrain-tile-processor-imagery-wait.spec.mjs - the Jasmine harness TerrainTileProcessor keeps processing while a tile's imagery is in flight.
// @purpose Runs the real Scene/GlobeSurfaceTile Jasmine suite (the spec file, the repository's TerrainTileProcessor, MockTerrainProvider and MockImageryProvider, and the real engine sources, bundled by esbuild) under jasmine-core in Node, with the mock imagery's image answering after a set delay, and asserts that every spec passes at every delay with the harness as it is, and that the harness without its in-flight imagery wait stops at the first frame that changes no state while a delayed image is still in flight, which leaves the three upsampled-tile specs' tiles LOADING, as a slow image does in a browser.
// @status ACTIVE

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { scanImports } from "./lib/engine-stub-bundler.mjs";
import { mkLaneTmp, removeLaneTmp } from "../lib/lane-tmp.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const SOURCE = path.join(ROOT, "packages/engine/Source");
const SPEC = path.join(
  ROOT,
  "packages/engine/Specs/Scene/GlobeSurfaceTileSpec.js",
);
const HARNESS = path.join(ROOT, "Specs/TerrainTileProcessor.js");
const HELPERS = [
  HARNESS,
  path.join(ROOT, "Specs/MockTerrainProvider.js"),
  path.join(ROOT, "Specs/MockImageryProvider.js"),
  path.join(ROOT, "Specs/createTileKey.js"),
  path.join(ROOT, "Specs/runLater.js"),
];
const ENGINE_SPECIFIERS = new Set(["@cesium/engine", "../../index.js"]);
// The harness's in-flight imagery wait, as the control removes it.
const WAIT = "          isImageryInFlight(tile) ||\n";

// The three specs whose tiles load their own imagery and must reach DONE.
const UPSAMPLED = [
  "marks an upsampled tile as such",
  "does not mark a tile as upsampled if it has fresh imagery",
  "does not mark a tile as upsampled if it has fresh terrain",
];

const readLf = (file) => fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");

/** Every engine source file by its module name, for the public names the spec and its helpers import. */
function engineFileByName() {
  const byName = new Map();
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!["ThirdParty", "Assets", "Shaders"].includes(entry.name)) {
          walk(full);
        }
      } else if (
        /\.(js|ts)$/.test(entry.name) &&
        !entry.name.endsWith(".d.ts")
      ) {
        const name = entry.name.replace(/\.(js|ts)$/, "");
        byName.set(name, [...(byName.get(name) ?? []), full]);
      }
    }
  };
  walk(SOURCE);
  return byName;
}

/** The module the spec and its helpers see as `@cesium/engine`: each imported name, from its own file. */
function engineEntry() {
  const names = new Set(["Resource", "TaskProcessor"]);
  for (const file of [SPEC, ...HELPERS]) {
    for (const [specifier, entry] of scanImports(readLf(file))) {
      if (ENGINE_SPECIFIERS.has(specifier)) {
        entry.names.forEach((name) => names.add(name));
      }
    }
  }
  const byName = engineFileByName();
  const lines = [];
  for (const name of [...names].sort()) {
    const files = byName.get(name) ?? [];
    assert.equal(files.length, 1, `one engine file is named ${name}: ${files}`);
    lines.push(
      `export { default as ${name} } from ${JSON.stringify(files[0].split(path.sep).join("/"))};`,
    );
  }
  return lines.join("\n");
}

/** One run of the suite in a child process: per spec, its status and first failed expectation. */
function runSuite({ delayMs, withoutWait = false }) {
  const result = spawnSync(
    process.execPath,
    [
      fileURLToPath(import.meta.url),
      "--child",
      JSON.stringify({ delayMs, withoutWait }),
    ],
    { encoding: "utf8", maxBuffer: 1 << 26, timeout: 120000 },
  );
  const line = result.stdout.split("\n").find((l) => l.startsWith("RESULT "));
  assert.ok(
    line,
    `the child reported (exit ${result.status}): ${result.stderr.slice(-800)}`,
  );
  return JSON.parse(line.slice("RESULT ".length));
}

// ─────────────────────────────────────────────────────────────────────────────
// Child: bundle and run the suite.
// ─────────────────────────────────────────────────────────────────────────────

async function child({ delayMs, withoutWait }) {
  const { createRequire } = await import("node:module");
  const require = createRequire(path.join(ROOT, "package.json"));
  const esbuild = require("esbuild");
  const harness = readLf(HARNESS);
  if (withoutWait) {
    assert.equal(
      harness.split(WAIT).length,
      2,
      "the harness carries its wait once",
    );
  }
  const entry = [
    'import { Resource, TaskProcessor } from "@cesium/engine";',
    // The heightmap mesh worker, in-process: importing it installs its message handler on `self`.
    `import ${JSON.stringify(path.join(SOURCE, "Workers/createVerticesFromHeightmap.js").split(path.sep).join("/"))};`,
    `import ${JSON.stringify(SPEC.split(path.sep).join("/"))};`,
    // The mock imagery's image, after the row's delay.
    `Resource.fetchImage = () => new Promise((resolve) => setTimeout(() => resolve({ width: 1, height: 1 }), ${Number(delayMs)}));`,
    "const heightmapWorker = self.onmessage;",
    "let queue = Promise.resolve();",
    "TaskProcessor.prototype.scheduleTask = function (parameters) {",
    "  if (this._workerPath !== 'createVerticesFromHeightmap') {",
    "    return Promise.reject(new Error(`no in-process worker for ${this._workerPath}`));",
    "  }",
    "  const run = () => new Promise((resolve, reject) => {",
    "    globalThis.postMessage = (m) => (m.error ? reject(m.error) : resolve(m.result));",
    "    heightmapWorker({ data: { id: 1, parameters, canTransferArrayBuffer: false, baseUrl: '' } });",
    "  });",
    "  const task = queue.then(run);",
    "  queue = task.catch(() => {});",
    "  return task;",
    "};",
  ].join("\n");
  const plugin = {
    name: "engine",
    setup(build) {
      build.onResolve({ filter: /.*/ }, (a) => {
        if (ENGINE_SPECIFIERS.has(a.path)) {
          return { path: "engine", namespace: "engine" };
        }
        if (!a.path.startsWith(".") || !a.path.endsWith(".js")) {
          return undefined;
        }
        const js = path.resolve(a.resolveDir, a.path);
        if (fs.existsSync(js)) {
          return { path: js };
        }
        if (fs.existsSync(js.replace(/\.js$/, ".ts"))) {
          return { path: js.replace(/\.js$/, ".ts") };
        }
        // A shader module the build generates and this tree has not built.
        if (js.split(path.sep).join("/").includes("/Source/Shaders/")) {
          return { path: js, namespace: "empty" };
        }
        return undefined;
      });
      build.onLoad({ filter: /.*/, namespace: "engine" }, () => ({
        contents: engineEntry(),
        resolveDir: ROOT,
        loader: "js",
      }));
      build.onLoad({ filter: /.*/, namespace: "empty" }, () => ({
        contents: 'export default "";',
        loader: "js",
      }));
      build.onLoad({ filter: /TerrainTileProcessor\.js$/ }, () => ({
        contents: withoutWait ? harness.replace(WAIT, "") : harness,
        loader: "js",
      }));
    },
  };
  const dir = mkLaneTmp("terrain-tile-processor-imagery-wait");
  const out = path.join(dir, "suite.mjs");
  try {
    await esbuild.build({
      stdin: {
        contents: entry,
        resolveDir: ROOT,
        sourcefile: "suite-entry.js",
        loader: "js",
      },
      bundle: true,
      format: "esm",
      platform: "neutral",
      mainFields: ["module", "main"],
      target: "es2022",
      outfile: out,
      plugins: [plugin],
      logLevel: "error",
      loader: { ".wasm": "binary", ".json": "json" },
    });
    // The browser globals the engine reads at import time, bounded.
    globalThis.window ??= globalThis;
    globalThis.self ??= globalThis;
    globalThis.document ??= {
      createElement: () => ({
        getContext: () => null,
        style: {},
        addEventListener() {},
      }),
      addEventListener() {},
      location: { href: "http://localhost/" },
    };
    globalThis.location ??= {
      href: "http://localhost/",
      protocol: "http:",
      host: "localhost",
    };
    globalThis.ImageBitmap ??= class ImageBitmap {};
    const jasmine = require("jasmine-core").boot();
    const env = jasmine.getEnv();
    env.configure({ random: false });
    const specs = [];
    env.addReporter({
      specDone: (r) =>
        specs.push({
          name: r.description,
          status: r.status,
          failure: r.failedExpectations[0]?.message.split("\n")[0] ?? null,
        }),
    });
    // The engine and the provider mocks report expected errors on the console.
    console.log = () => {};
    console.warn = () => {};
    console.error = () => {};
    await import(pathToFileURL(out).href);
    await env.execute();
    process.stdout.write(
      `RESULT ${JSON.stringify({ delayMs, withoutWait, specs })}\n`,
    );
  } finally {
    removeLaneTmp(dir);
  }
}

if (process.argv[2] === "--child") {
  await child(JSON.parse(process.argv[3]));
} else {
  test("1. with the harness as it is, every spec of the GlobeSurfaceTile suite passes whatever the image's delay: the harness keeps processing while a tile's imagery is in flight, as a render loop keeps processing a loading tile", () => {
    for (const delayMs of [0, 30, 300]) {
      const { specs } = runSuite({ delayMs });
      const names = specs.map((s) => s.name);
      for (const name of UPSAMPLED) {
        assert.ok(
          names.includes(name),
          `${delayMs} ms: the suite runs "${name}"`,
        );
      }
      assert.deepEqual(
        specs
          .filter((s) => s.status !== "passed")
          .map((s) => `${s.name}: ${s.failure}`),
        [],
        `${delayMs} ms: every spec passes`,
      );
    }
  });

  test("2. the control: without the wait the harness stops at the first frame that changes no state, so an image slower than the terrain leaves the three upsampled-tile specs' tiles LOADING (Expected 1 to be 2), while an immediate image passes", () => {
    const immediate = runSuite({ delayMs: 0, withoutWait: true }).specs;
    assert.deepEqual(
      immediate.filter((s) => s.status !== "passed").map((s) => s.name),
      [],
      "an immediate image: every spec passes without the wait",
    );
    const slow = runSuite({ delayMs: 300, withoutWait: true }).specs;
    assert.deepEqual(
      slow
        .filter((s) => s.status !== "passed")
        .map((s) => `${s.name}: ${s.failure}`),
      UPSAMPLED.map((name) => `${name}: Expected 1 to be 2.`),
      "an image at 300 ms: exactly the three upsampled-tile specs fail, each on its tile left LOADING",
    );
  });
}
