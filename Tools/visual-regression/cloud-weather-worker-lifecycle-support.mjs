import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import ts from "typescript";

let root = path.dirname(fileURLToPath(import.meta.url));
while (!fs.existsSync(path.join(root, "packages/engine/Source"))) {
  const parent = path.dirname(root);
  assert.notEqual(parent, root, "engine checkout root is required");
  root = parent;
}
const engine = path.join(root, "packages/engine/Source");
const stage = process.env.CLOUD_WEATHER_LIFECYCLE_SOURCE_DIRECTORY;
const ownerlessBaseline = process.env.CLOUD_WEATHER_LIFECYCLE_BASELINE === "1";
const imports = {
  "Scene/Weather/WeatherTaskProcessor.ts": ["../../Core/TaskProcessor.js"],
  "Scene/Weather/WeatherProvider.ts": [
    "@cesium/core",
    "./WeatherFieldAcquisition.js",
    "./WeatherSceneTime.js",
    "./WeatherPackedContent.js",
    "./WeatherPackedParent.js",
    "./WeatherTaskProcessor.js",
    "./CloudMaterialFlow.js",
    "./TensorCloudMaterialFlow.js",
    "./WeatherTexPacker.js",
    "./WeatherVerticalField.js",
    "./WeatherCloudMaterialCodec.js",
    "./WeatherCloudLayers.js",
    "./WeatherFieldGrid.js",
    "./WeatherRegionalCoverage.js",
    "./WeatherSource.js",
    "./EnvironmentalTensorMap.js",
    "./WeatherRegionalResidency.js",
    "./WeatherTypes.js",
  ],
  "Scene/CloudWeatherState.js": [
    "@cesium/core",
    "./Weather/WeatherProvider.js",
    "./Weather/SynopticWeatherSource.js",
  ],
  "Core/TaskProcessor.js": [
    "@cesium/core",
    "./buildModuleUrl.js",
    "./FeatureDetection.js",
    "./isCrossOriginUrl.js",
    "./Request.js",
    "./RequestState.js",
    "./Resource.js",
  ],
  "Scene/Weather/SynopticWeatherSource.ts": [
    "./WeatherSource.js",
    "./WeatherTypes.js",
    "./EnvironmentalTensorMap.js",
    "./SynopticWeatherField.js",
    "./WeatherTaskProcessor.js",
  ],
  "Scene/Weather/WeatherTexPacker.ts": [
    "./WeatherTaskProcessor.js",
    "./WeatherCloudMaterial.js",
    "./WeatherCloudOptics.js",
    "./WeatherCloudLayers.js",
    "./WeatherVerticalField.js",
    "./WeatherTypes.js",
    "./WeatherMapSeam.js",
    "./ProceduralWeatherMap.js",
    "./WeatherFieldGrid.js",
    "./WeatherTexDirectGridFastPath.js",
  ],
  "Scene/Weather/WeatherRegionalResidency.ts": ["./WeatherTypes.js"],
  "Scene/Weather/WeatherRegionalCoverage.ts": [
    "./WeatherRegionalCoverageEncoding.js",
    "./WeatherRegionalPageCache.js",
    "./WeatherFieldGrid.js",
    "./WeatherTypes.js",
  ],
  "Scene/Weather/WeatherRegionalPageCache.ts": ["./WeatherTypes.js"],
  "Scene/Weather/WeatherTexDirectGridFastPath.ts": [
    "./WeatherCloudMaterial.js",
    "./WeatherCloudOptics.js",
    "./WeatherFieldGrid.js",
    "./WeatherTypes.js",
    "./WeatherVerticalField.js",
  ],
  "Scene/Weather/TensorCloudMaterialFlow.ts": [
    "./WeatherTaskProcessor.js",
    "./EnvironmentalTensorMap.js",
    "./CloudMaterialFlow.js",
  ],
  "Workers/createCloudWeather.js": [
    "./createTaskProcessorWorker.js",
    "../Scene/Weather/SynopticWeatherField.js",
    "../Scene/Weather/WeatherTexPacker.js",
    "../Scene/Weather/TensorCloudMaterialFlow.js",
  ],
  "Workers/createTaskProcessorWorker.js": ["@cesium/core"],
};
let serial = 0;

export function readSubject(relative) {
  const staged =
    stage &&
    [
      "Scene/Weather/WeatherProvider.ts",
      "Scene/Weather/WeatherTaskProcessor.ts",
    ].includes(relative);
  return fs
    .readFileSync(
      staged
        ? path.join(stage, path.basename(relative))
        : path.join(engine, relative),
      "utf8",
    )
    .replace(/\r\n/g, "\n");
}

export async function loadLifecycleApi(mutations = []) {
  const subjects = new Map();
  for (const [relative, expected] of Object.entries(imports)) {
    let source = readSubject(relative);
    for (const mutation of mutations.filter(
      (value) => value.file === relative,
    )) {
      assert.equal(
        source.split(mutation.before).length - 1,
        1,
        relative + ": unique production mutation",
      );
      source = source.replace(mutation.before, mutation.after);
    }
    const parsed = ts.createSourceFile(
      relative,
      source,
      ts.ScriptTarget.Latest,
      true,
    );
    assert.equal(
      parsed.parseDiagnostics.length,
      0,
      relative + ": valid Source",
    );
    const actual = [];
    function inspectImports(node) {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        if (node.moduleSpecifier) {
          assert(ts.isStringLiteral(node.moduleSpecifier));
          actual.push(node.moduleSpecifier.text);
        }
      } else if (
        ts.isImportEqualsDeclaration(node) ||
        (ts.isCallExpression(node) &&
          (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
            (ts.isIdentifier(node.expression) &&
              node.expression.text === "require")))
      ) {
        assert.fail(relative + ": undeclared module-loading form");
      }
      ts.forEachChild(node, inspectImports);
    }
    inspectImports(parsed);
    const allowed =
      ownerlessBaseline && relative === "Scene/Weather/WeatherProvider.ts"
        ? expected.filter((value) => value !== "./WeatherTaskProcessor.js")
        : expected;
    assert.deepEqual(
      actual,
      allowed,
      relative + ": fail-closed real import census",
    );
    subjects.set(path.resolve(engine, relative), source);
  }
  assert(
    mutations.every((mutation) => Object.hasOwn(imports, mutation.file)),
    "every mutant targets a real census subject",
  );
  const plugin = {
    name: "actual-weather-lifecycle-subjects",
    setup(builder) {
      builder.onLoad({ filter: /\.(?:ts|js)$/ }, (args) => {
        const source = subjects.get(path.resolve(args.path));
        return source === undefined
          ? undefined
          : {
              contents: source,
              loader: args.path.endsWith(".ts") ? "ts" : "js",
              resolveDir: path.dirname(args.path),
            };
      });
    },
  };
  const common = {
    bundle: true,
    write: false,
    platform: "node",
    plugins: [plugin],
    metafile: true,
    logLevel: "silent",
  };
  const main = await build({
    ...common,
    format: "esm",
    stdin: {
      resolveDir: root,
      contents: [
        'export * from "./packages/engine/Source/Scene/Weather/WeatherTaskProcessor.ts";',
        'export * from "./packages/engine/Source/Scene/Weather/WeatherProvider.ts";',
        'export { default as CloudWeatherState } from "./packages/engine/Source/Scene/CloudWeatherState.js";',
        'export { default as TaskProcessor } from "./packages/engine/Source/Core/TaskProcessor.js";',
        'export { default as JulianDate } from "./packages/core/Source/JulianDate.js";',
      ].join("\n"),
    },
  });
  const worker = await build({
    ...common,
    format: "cjs",
    entryPoints: [path.join(engine, "Workers/createCloudWeather.js")],
  });
  for (const relative of [
    "Scene/Weather/WeatherProvider.ts",
    "Scene/Weather/WeatherTaskProcessor.ts",
    "Core/TaskProcessor.js",
    "Scene/CloudWeatherState.js",
  ]) {
    assert(
      Object.keys(main.metafile.inputs).some((value) =>
        value.replace(/\\/g, "/").endsWith(relative),
      ),
      relative + ": real executable module",
    );
  }
  assert(
    Object.keys(worker.metafile.inputs).some((value) =>
      value
        .replace(/\\/g, "/")
        .endsWith("Workers/createTaskProcessorWorker.js"),
    ),
    "the actual worker envelope adapter executes",
  );
  const api = await import(
    "data:text/javascript;base64," +
      Buffer.from(main.outputFiles[0].text + "\n// " + serial++).toString(
        "base64",
      )
  );
  const inputs = [
    ...new Set([
      ...Object.keys(main.metafile.inputs),
      ...Object.keys(worker.metafile.inputs),
    ]),
  ].filter((input) => input !== "<stdin>");
  return { api, workerCode: worker.outputFiles[0].text, inputs };
}

export function tinyField() {
  return {
    gridWidth: 2,
    gridHeight: 2,
    bounds: {
      west: -Math.PI,
      east: Math.PI,
      south: -Math.PI / 2,
      north: Math.PI / 2,
    },
    coverage: new Float32Array(4).fill(0.5),
    type: new Float32Array(4).fill(2),
  };
}

export async function flush() {
  for (let i = 0; i < 12; i++) await Promise.resolve();
}

export async function lifecycleFixture(t, mutations = []) {
  const names = ["window", "document", "Worker", "CESIUM_BASE_URL"];
  const saved = names.map((name) => [
    name,
    Object.getOwnPropertyDescriptor(globalThis, name),
  ]);
  const workers = [],
    warnings = [],
    errors = [];
  t.mock.method(console, "warn", (...args) => warnings.push(args[0]));
  t.mock.method(console, "error", (...args) => errors.push(args[0]));
  const base = "https://weather-lifecycle.test/";
  globalThis.window = { location: { href: base } };
  globalThis.CESIUM_BASE_URL = base;
  globalThis.document = {
    location: { href: base },
    createElement(name) {
      assert.equal(name, "a", "only the real URL anchor boundary is needed");
      let url = new URL(base);
      return {
        set href(value) {
          url = new URL(value, base);
        },
        get href() {
          return url.href;
        },
        get protocol() {
          return url.protocol;
        },
        get host() {
          return url.host;
        },
      };
    },
  };
  const { api, workerCode } = await loadLifecycleApi(mutations);
  class ControlledWorker {
    constructor(url, options) {
      assert(String(url).endsWith("createCloudWeather.js"));
      assert.equal(options.type, "module");
      this.queue = [];
      this.listeners = new Map();
      this.terminations = 0;
      this.closed = false;
      workers.push(this);
      const scope = {};
      const module = { exports: {} };
      // eslint-disable-next-line no-new-func -- test harness executes the shipped source text it asserts on
      new Function("self", "postMessage", "module", "exports", workerCode)(
        scope,
        (message, transfers = []) => {
          const data = structuredClone(message, { transfer: transfers });
          if (!this.closed) this.emit("message", { data });
        },
        module,
        module.exports,
      );
      this.scope = scope;
    }
    addEventListener(name, callback) {
      const values = this.listeners.get(name) ?? new Set();
      values.add(callback);
      this.listeners.set(name, values);
    }
    removeEventListener(name, callback) {
      this.listeners.get(name)?.delete(callback);
    }
    postMessage(message, transfers = []) {
      assert.equal(this.closed, false);
      this.queue.push(structuredClone(message, { transfer: transfers }));
    }
    emit(name, event) {
      for (const callback of [...(this.listeners.get(name) ?? [])])
        callback(event);
    }
    async deliver() {
      assert.equal(
        this.closed,
        false,
        "an admitted reply must not be killed before drain",
      );
      assert(
        this.queue.length > 0,
        "a real Core TaskProcessor post is pending",
      );
      await this.scope.onmessage({ data: this.queue.shift() });
      await flush();
    }
    fail() {
      this.emit("error", {
        message: "injected native worker failure",
        preventDefault() {},
      });
    }
    terminate() {
      this.terminations++;
      this.closed = true;
    }
  }
  globalThis.Worker = ControlledWorker;
  api.TaskProcessor._canTransferArrayBuffer = true;
  t.after(() => {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  });
  const provider = () => {
    const value = new api.WeatherProvider({
      fetchField: async () => tinyField(),
    });
    value.useWorkers = true;
    return value;
  };
  const state = (external) => {
    const value = new api.CloudWeatherState();
    value.update(
      {
        cloudWeatherMap: true,
        cloudWeatherWorkers: true,
        weatherProvider: external,
      },
      {
        time: api.JulianDate.fromDate(new Date("2026-01-01T00:00:00Z")),
        afterRender: [],
      },
    );
    return value;
  };
  const pack = () =>
    api.scheduleWeatherTask({
      kind: "pack",
      width: 4,
      height: 3,
      field: tinyField(),
    });
  const pump = async (value) => {
    for (let i = 0; i < 100; i++) {
      const publication = value.getPackedPublication(4, 3);
      if (publication) return publication;
      assert.equal(value.lastError, null);
      await flush();
      for (const worker of workers)
        if (!worker.closed && worker.queue.length) await worker.deliver();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    assert.fail("the actual provider did not publish");
  };
  return { api, workers, warnings, errors, provider, state, pack, pump };
}
