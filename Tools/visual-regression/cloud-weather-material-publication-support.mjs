import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
let serial = 0;
export async function publicationApi(mutations = []) {
  const applied = new Set();
  const built = await build({
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    stdin: {
      resolveDir: root,
      contents: [
        'export * from "./packages/engine/Source/Scene/Weather/WeatherTexPacker.ts";',
        'export * from "./packages/engine/Source/Scene/Weather/WeatherProvider.ts";',
        'export * from "./packages/engine/Source/Scene/Weather/WeatherCloudMaterial.ts";',
        'export * from "./packages/engine/Source/Scene/Weather/WeatherCloudLayers.ts";',
        'export { default as CloudWeatherState } from "./packages/engine/Source/Scene/CloudWeatherState.js";',
        'export { default as runWorker } from "./packages/engine/Source/Workers/createCloudWeather.js";',
      ].join("\n"),
    },
    plugins: [
      {
        name: "real-material-publication",
        setup(b) {
          b.onResolve({ filter: /Core\/TaskProcessor\.js$/ }, () => ({
            path: "task",
            namespace: "fake-task",
          }));
          b.onResolve({ filter: /createTaskProcessorWorker\.js$/ }, () => ({
            path: "wrap",
            namespace: "fake-wrapper",
          }));
          b.onLoad({ filter: /.*/, namespace: "fake-wrapper" }, () => ({
            contents: "export default f => f;",
          }));
          b.onLoad({ filter: /.*/, namespace: "fake-task" }, () => ({
            contents: [
              "export default class {",
              "scheduleTask(parameters) { return globalThis.__materialPublicationTasks(parameters); }",
              "destroy() {}",
              "}",
            ].join("\n"),
          }));
          b.onLoad(
            {
              filter:
                /(?:WeatherTexPacker|WeatherProvider|WeatherPackedContent|WeatherCloudLayers|CloudWeatherState|createCloudWeather)\.(?:ts|js)$/,
            },
            (args) => {
              let contents = fs
                .readFileSync(args.path, "utf8")
                .replace(/\r\n/g, "\n");
              for (const [index, mutation] of mutations.entries()) {
                if (path.basename(args.path) !== mutation.file) continue;
                assert.equal(
                  contents.split(mutation.before).length - 1,
                  1,
                  `${mutation.file}: unique current subject`,
                );
                contents = contents.replace(mutation.before, mutation.after);
                applied.add(index);
              }
              return {
                contents,
                loader: args.path.endsWith(".ts") ? "ts" : "js",
                resolveDir: path.dirname(args.path),
              };
            },
          );
        },
      },
    ],
  });
  assert.equal(
    applied.size,
    mutations.length,
    "every mutant reached its real publication subject",
  );
  return import(
    `data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text + "\n// " + serial++).toString("base64")}`
  );
}

export function field(api, genus = 2, tau = 2) {
  const count = 4,
    material = new Float32Array(count * 9);
  for (let index = 0; index < count; index++)
    api.setWeatherCloudMaterial(material, index, genus);
  const layer = (type) => ({
    coverage: new Float32Array(count).fill(0.5),
    type: new Float32Array(count).fill(type),
    baseMeters: new Float32Array(count).fill(1000),
    topMeters: new Float32Array(count).fill(2000),
    material: material.slice(),
    opticalDepth: new Float32Array(count).fill(tau),
  });
  return {
    gridWidth: 2,
    gridHeight: 2,
    bounds: {
      west: -Math.PI,
      south: -Math.PI / 2,
      east: Math.PI,
      north: Math.PI / 2,
    },
    coverage: new Float32Array(count).fill(0.5),
    type: new Float32Array(count).fill(2),
    baseMeters: new Float32Array(count).fill(1000),
    topMeters: new Float32Array(count).fill(2000),
    material,
    opticalDepth: new Float32Array(count).fill(tau),
    layers: [layer(1), layer(4), layer(8)],
  };
}

function lcg(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}
function grid(count, seed, scale = 1, offset = 0) {
  const next = lcg(seed);
  return Float32Array.from({ length: count }, () => offset + next() * scale);
}
function genus(count, seed) {
  return Float32Array.from(grid(count, seed, 11), Math.floor);
}
function population(count, seed, type) {
  return {
    coverage: grid(count, seed),
    type: new Float32Array(count).fill(type),
    baseMeters: grid(count, seed + 1, 1500, 300),
    topMeters: grid(count, seed + 2, 2500, 2500),
  };
}

// Fields whose pack bytes are compared with the packer's output from before
// typed material existed: a coarse grid that carries explicit material, a grid
// at the texture's own resolution, and a regional window with a constant fill.
export function gateFixtures(api) {
  const global = {
    west: -Math.PI,
    south: -Math.PI / 2,
    east: Math.PI,
    north: Math.PI / 2,
  };
  return [
    {
      name: "coarse grid with explicit material and populations",
      field: field(api, 8, 2),
      width: 8,
      height: 5,
    },
    {
      name: "grid at texture resolution",
      field: {
        gridWidth: 8,
        gridHeight: 4,
        bounds: global,
        coverage: grid(32, 11),
        type: genus(32, 12),
        baseMeters: grid(32, 13, 4000, 500),
        topMeters: grid(32, 14, 4000, 5000),
        densityBias: grid(32, 15),
      },
      width: 4,
      height: 3,
    },
    {
      name: "regional window with constant fill and populations",
      field: {
        gridWidth: 4,
        gridHeight: 3,
        bounds: { west: -1, south: -0.5, east: 1, north: 0.5 },
        coverage: grid(12, 21),
        type: genus(12, 22),
        baseMeters: grid(12, 23, 2000, 500),
        topMeters: grid(12, 24, 3000, 3000),
        layers: [
          population(12, 31, 1),
          population(12, 41, 4),
          population(12, 51, 8),
        ],
      },
      width: 16,
      height: 8,
      options: { noDataFill: { kind: "constant", coverage: 0.3 } },
    },
  ];
}

function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

// A JSON description of a pack result: its keys and a digest of every plane.
export function describePack(result) {
  const plain = (value) => JSON.parse(JSON.stringify(value));
  return plain({
    keys: Object.keys(result).sort(),
    bytes: digest(result.bytes),
    vertical: result.vertical && {
      ...result.vertical,
      bytes: digest(result.vertical.bytes),
    },
    layers: result.layers && {
      keys: Object.keys(result.layers).sort(),
      bytes: digest(result.layers.bytes),
      bounds: result.layers.bounds,
    },
    observedTexels: result.observedTexels,
    filledTexels: result.filledTexels,
    registration: result.registration,
    fillKind: result.fillKind,
    global: result.global,
  });
}

export function deferred() {
  let resolve;
  const promise = new Promise((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}

export async function pollPublication(provider, timeMs) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const publication = provider.getPackedPublication(8, 5);
    if (
      publication &&
      (timeMs === undefined || publication.current.timeMs === timeMs)
    )
      return publication;
    assert.equal(
      provider.lastError,
      null,
      "publication preparation must not fail",
    );
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  assert.fail("typed publication did not settle");
}

export function installWorker(t, api) {
  const names = ["window", "Worker", "__materialPublicationTasks"];
  const previous = names.map((name) => [
    name,
    Object.getOwnPropertyDescriptor(globalThis, name),
  ]);
  const records = [];
  globalThis.window = {};
  globalThis.Worker = function () {};
  globalThis.__materialPublicationTasks = async (parameters) => {
    const input = structuredClone(parameters),
      transfers = [];
    const result = await api.runWorker(input, transfers);
    const owned = [
      result.material?.bytes,
      ...(result.layers?.materials ?? []).map((value) => value?.bytes),
    ].filter(Boolean);
    records.push({ parameters, transfers: [...transfers], owned: [...owned] });
    const wire = structuredClone(result, { transfer: transfers });
    records.at(-1).wire = wire;
    return wire;
  };
  t.after(() => {
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  });
  return records;
}
