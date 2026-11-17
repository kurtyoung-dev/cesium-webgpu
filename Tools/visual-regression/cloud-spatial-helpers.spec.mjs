import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const ts = require("typescript");
const repo = process.cwd();
const sourceRoot =
  process.env.R7A_SOURCE_ROOT ?? path.join(repo, "packages/engine/Source");
const renderer = "Renderer/WebGPU/";
const weather = "Scene/Weather/";
function load(relative, mutation) {
  const cache = new Map();
  const read = (file) => {
    const key = path.resolve(file);
    if (cache.has(key)) {
      return cache.get(key);
    }
    let selected = key;
    if (!fs.existsSync(selected)) {
      selected = path.join(
        repo,
        "packages/engine/Source",
        path.relative(sourceRoot, key),
      );
    }
    // Line endings normalised so the anchors below match under an LF or a CRLF checkout.
    let source = fs.readFileSync(selected, "utf8").replace(/\r\n/g, "\n");
    if (mutation && key.endsWith(mutation.file)) {
      assert.equal(
        source.split(mutation.before).length,
        2,
        "unique mutation anchor",
      );
      source = source.replace(mutation.before, mutation.after);
    }
    const result = { exports: {} };
    cache.set(key, result.exports);
    const compiled = ts.transpileModule(source, {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
      },
    }).outputText;
    const localRequire = (name) =>
      name.startsWith(".")
        ? read(path.resolve(path.dirname(key), name.replace(/\.js$/, ".ts")))
        : require(name);
    vm.runInThisContext(
      "(function(require,module,exports){" + compiled + "\n})",
      { filename: key },
    )(localRequire, result, result.exports);
    return result.exports;
  };
  return read(path.join(sourceRoot, relative));
}
function data() {
  const d = new Float32Array(196);
  d[0] = d[5] = 1;
  d[10] = d[11] = -1;
  d[17] = d[22] = d[24] = 1;
  d[40] = d[114] = 1000;
  d[41] = d[115] = d[117] = d[119] = 5000;
  d[42] = d[62] = 6371008;
  d[60] = 1920;
  d[61] = 1080;
  d[63] = 100000;
  d[120] = 6471008;
  d[68] = -Math.PI;
  d[69] = -Math.PI / 2;
  d[70] = 2 * Math.PI;
  d[71] = Math.PI;
  return d;
}
const region = load(weather + "CloudSpatialRegion.ts");
const proxyRegion = load(renderer + "WebGPUCloudSpatialProxyRegion.ts");
const demand = load(renderer + "WebGPUCloudSpatialProxyDemand.ts");
const temporal = load(renderer + "WebGPUCloudSpatialProxyTemporal.ts");
const support = load(renderer + "WebGPUCloudSpatialHeightSupport.ts");
const dependencies = load(weather + "CloudSpatialPageDependencies.ts");
const state = () => ({
  wind: [0, 0, 0],
  age: 0,
  previousAge: 0,
  weight: 1,
  speed: 0,
  previousSpeed: 0,
});
const source = () => ({
  weather: null,
  previousWeather: null,
  width: 8,
  height: 4,
  bounds: [-Math.PI, -Math.PI / 2, 2 * Math.PI, Math.PI],
  weatherEnabled: false,
  geographic: false,
  materialKeys: ["material"],
  sourceKeys: ["publication", "recipe", "noise"],
});
function plan(a, b, states = [state()], fn) {
  const result = new dependencies.CloudSpatialPagePlan(
    8,
    4,
    8,
    b,
    state(),
    a,
    states,
    fn,
  );
  result.step();
  return result;
}
function vertical() {
  const bytes = new Uint8Array(8 * 4 * 4);
  for (let i = 0; i < bytes.length; i += 4) {
    bytes[i] = 3000 % 256;
    bytes[i + 1] = Math.floor(3000 / 256);
    bytes[i + 2] = 5000 % 256;
    bytes[i + 3] = Math.floor(5000 / 256);
  }
  return bytes;
}
const inputs = () => ({
  populations: false,
  vertical: true,
  publication: { width: 8, height: 4, vertical: { bytes: vertical() } },
});
function narrowing(api = support) {
  const d = data();
  d[64] = 1;
  const value = api.cloudSpatialProxyHeightBounds(inputs(), d, 0, false);
  assert.ok(value[0] > 1000 && value[1] < 5000 && value[1] > value[0]);
}
test("bounded geographic identity covers seam, polar rows and finest signed f32 IDs", () => {
  for (const id of [0, 16777216, 2, 16, 18, -2, -16777216]) {
    assert.equal(region.validCloudSpatialRegionId(id), true);
    const [u, v, w, h] = region.cloudSpatialRegionDomain(id);
    assert.ok(u >= 0 && u < 1 && v >= 0 && v + h <= 1 && w > 0);
    assert.equal(Math.fround(id), id);
  }
});
test("invalid region IDs retain full domain and cannot narrow support", () => {
  for (const id of [NaN, Infinity, 1.5, -16777217, 5592401, 1]) {
    assert.equal(region.validCloudSpatialRegionId(id), false);
    assert.deepEqual(region.cloudSpatialRegionDomain(id), [0, 0, 1, 1]);
  }
});
test("region OFF is inert and missing view direction cannot claim a view region", () => {
  assert.equal(
    proxyRegion.cloudSpatialRegionId(new Float32Array(), 256, false),
    0,
  );
  assert.equal(proxyRegion.cloudSpatialRegionId(data(), 256, true), null);
  const id = proxyRegion.cloudSpatialRegionId(data(), 256, true, "view", {
    viewDirection: [-1, 0, 0],
  });
  assert.ok(id !== null && region.validCloudSpatialRegionId(id));
});
function projected(api = demand) {
  const d = data();
  const center = api.cloudSpatialProxyDemand(d, { viewDirection: [-1, 0, 0] });
  d[8] = 0.5;
  const offset = api.cloudSpatialProxyDemand(d, { viewDirection: [-1, 0, 0] });
  assert.ok(
    center &&
      offset &&
      offset[0] > center[0] &&
      Math.abs(offset[1] - 0.5) < 1e-8,
  );
}
test("demand follows actual off-centre homogeneous ray map", () => projected());
test("demand rejects invalid projection and geometry", () => {
  const d = data();
  d[0] = 0;
  assert.equal(
    demand.cloudSpatialProxyDemand(d, { viewDirection: [-1, 0, 0] }),
    undefined,
  );
  assert.equal(
    demand.cloudSpatialProxyDemand(new Float32Array(4), {
      viewDirection: [-1, 0, 0],
    }),
    undefined,
  );
});
test("projected refresh is bounded by off-centre pixel geometry, OFF retains explicit cap", () => {
  const d = data();
  const off = temporal.cloudSpatialProxyMotionTolerance(d, {
    cloudSpatialProxyWindTolerance: 17,
  });
  const on = temporal.cloudSpatialProxyMotionTolerance(d, {
    cloudSpatialProxyWindTolerance: 17,
    experimental: { projectedProfileRefresh: true },
  });
  assert.equal(off, 17);
  assert.ok(on > 0 && on < 17);
  d[8] = 3;
  assert.ok(
    temporal.cloudSpatialProxyPixelAngle(d) <
      temporal.cloudSpatialProxyPixelAngle(data()),
  );
  d[63] = 1000;
  assert.equal(
    temporal.cloudSpatialProxyMotionTolerance(d, {
      experimental: { projectedProfileRefresh: true },
    }),
    0,
  );
});
test("complete physical vertical support narrows conservatively", () =>
  narrowing());
test("incomplete transition and malformed support widen to original shell", () => {
  for (const change of [
    (i) => {
      i.publication.vertical.bytes = new Uint8Array(0);
    },
    (i) => {
      i.previousPublication = { ...i.publication, width: 16 };
    },
  ]) {
    const i = inputs();
    change(i);
    const d = data();
    d[64] = 1;
    assert.deepEqual(
      support.cloudSpatialProxyHeightBounds(i, d, 0, true),
      [1000, 5000],
    );
  }
  const d = data();
  d[64] = 1;
  assert.deepEqual(
    support.cloudSpatialProxyHeightBounds(inputs(), d, NaN, false),
    [1000, 5000],
  );
  d[41] = d[40];
  const unknown = support.cloudSpatialProxyHeightBounds(
    { ...inputs(), vertical: false },
    d,
    0,
    false,
  );
  assert.deepEqual(unknown, [-Infinity, Infinity]);
});
test("invalid geometric interval cannot manufacture support", () => {
  assert.deepEqual(
    support.cloudSpatialGeometricHeightBounds(
      [6371008, 6371008, 6371008],
      [1000, 5000],
      [NaN, NaN],
    ),
    [1000, 5000],
  );
  assert.equal(
    support.cloudSpatialHeightFractionError([], 1000, 5000),
    Infinity,
  );
});
test("dependency taps include both seam sides and widen invalid enclosure", () => {
  const boxes = dependencies.cloudSpatialWeatherTapRectangles(
    64,
    32,
    [-Math.PI, -Math.PI / 2, 2 * Math.PI, Math.PI],
    [0.99, 0.4, 0.02, 0.2],
  );
  assert.equal(boxes.length, 2);
  assert.ok(boxes.some((b) => b.x0 < 0) && boxes.some((b) => b.x1 >= 63));
  const invalid = dependencies.cloudSpatialWeatherTapRectangles(
    64,
    32,
    [0, 0, 0, 0],
    [0.99, 0.4, 0.02, 0.2],
    NaN,
  );
  assert.deepEqual(invalid, [{ x0: 0, x1: 63, y0: 0, y1: 31, all: true }]);
});
function reuse(api = dependencies) {
  const a = source(),
    b = source();
  const result = new api.CloudSpatialPagePlan(8, 4, 8, b, state(), a, [
    state(),
  ]);
  result.step();
  assert.equal(result.copies.length, 1);
  assert.equal(result.dirty.length, 0);
}
test("valid page provenance permits reuse and source/material changes invalidate it", () => {
  reuse();
  for (const key of ["sourceKeys", "materialKeys"]) {
    const a = source(),
      b = source();
    b[key] = ["changed"];
    assert.equal(plan(a, b).dirty.length, 1);
  }
});
test("malformed data/state and missing provenance cannot retain page", () => {
  for (const mutate of [
    (s) => {
      s.sourceKeys = undefined;
    },
    (s) => {
      s.weatherEnabled = true;
      s.weather = new Uint8Array(0);
    },
    (s) => {
      s.weatherEnclosure = { angularError: NaN, uvError: [0, 0] };
    },
    (s) => {
      s.geographic = true;
    },
  ]) {
    const a = source();
    mutate(a);
    assert.equal(plan(a, a).dirty.length, 1);
  }
  assert.equal(
    plan(source(), source(), [{ ...state(), age: NaN }]).dirty.length,
    1,
  );
  assert.equal(
    plan(source(), source(), [{ ...state(), weight: 0.5 }]).dirty.length,
    1,
  );
});
test("flow epoch/front provenance and pole closure prevent false page reuse", () => {
  const flow = () => ({
    width: 8,
    height: 4,
    timeMs: 0,
    epochTimeMs: 0,
    velocity: new Float32Array(128),
    displacement: new Float32Array(128),
  });
  const a = { ...source(), geographic: true, flow: flow() },
    b = { ...source(), geographic: true, flow: flow() };
  assert.equal(plan(a, b).copies.length, 1);
  b.flow.epochTimeMs = -1;
  assert.equal(plan(a, b).dirty.length, 1);
  b.flow.epochTimeMs = 0;
  b.flow.velocity[0] = 1;
  assert.equal(plan(a, b).dirty.length, 1);
});
test("page scheduler rejects malformed dimensions/budget without infinite work", () => {
  assert.throws(
    () => new dependencies.CloudSpatialPagePlan(8, 4, 0, source(), state()),
    RangeError,
  );
  const p = new dependencies.CloudSpatialPagePlan(8, 4, 8, source(), state());
  assert.throws(() => p.step(NaN), RangeError);
  p.step();
  assert.equal(p.complete, true);
  assert.equal(p.dirty.length, 1);
});
test("inertness: off-centre projection branch is load-bearing", () => {
  const api = load(renderer + "WebGPUCloudSpatialProxyDemand.ts", {
    file: "WebGPUCloudSpatialProxyDemand.ts",
    before: "data[8] + data[12]",
    after: "0 + data[12]",
  });
  assert.throws(() => projected(api), assert.AssertionError);
});
test("inertness: height narrowing branch is load-bearing", () => {
  const api = load(renderer + "WebGPUCloudSpatialHeightSupport.ts", {
    file: "WebGPUCloudSpatialHeightSupport.ts",
    before: "complete && Number.isFinite(low) && high > low",
    after: "false && complete && Number.isFinite(low) && high > low",
  });
  assert.throws(() => narrowing(api), assert.AssertionError);
});
test("inertness: page reuse branch is load-bearing", () => {
  const api = load(weather + "CloudSpatialPageDependencies.ts", {
    file: "CloudSpatialPageDependencies.ts",
    before: "this.compatible &&\n        old &&",
    after: "false &&\n        this.compatible &&\n        old &&",
  });
  assert.throws(() => reuse(api), assert.AssertionError);
});

test("incomplete population metadata and invalid shell retain conservative support", () => {
  const d = data();
  d[64] = 1;
  d[116] = 1000;
  d[117] = 5000;
  d[118] = 1000;
  d[119] = 5000;
  const bytes = new Uint8Array(8 * 4 * 4 * 9);
  for (let population = 0; population < 3; population++) {
    bytes.set(vertical(), (population * 3 + 1) * 8 * 4 * 4);
    for (let i = 0; i < 8 * 4; i++)
      bytes[(population * 3 + 2) * 8 * 4 * 4 + i * 4 + 1] = 255;
  }
  const i = {
    ...inputs(),
    populations: true,
    publication: { width: 8, height: 4, layers: { bytes } },
  };
  const narrowed = support.cloudSpatialProxyHeightBounds(i, d, 0, false);
  assert.ok(narrowed[0] > 1000 && narrowed[1] < 5000);
  bytes[2 * 8 * 4 * 4 + 1] = 0;
  assert.deepEqual(
    support.cloudSpatialProxyHeightBounds(i, d, 0, false),
    [1000, 5000],
  );
  d[117] = d[116];
  assert.deepEqual(support.cloudSpatialProxyHeightBounds(i, d, 0, false), [
    -Infinity,
    Infinity,
  ]);
});
test("transition support encloses both current and previous physical heights", () => {
  const d = data();
  d[64] = 1;
  const i = inputs(),
    bytes = vertical();
  for (let offset = 0; offset < bytes.length; offset += 4) {
    bytes[offset] = 6000 % 256;
    bytes[offset + 1] = Math.floor(6000 / 256);
    bytes[offset + 2] = 8000 % 256;
    bytes[offset + 3] = Math.floor(8000 / 256);
  }
  i.previousPublication = { width: 8, height: 4, vertical: { bytes } };
  const value = support.cloudSpatialProxyHeightBounds(i, d, 0, true);
  assert.ok(value[0] < 1500 && value[1] > 4000 && value[1] <= 5000);
});
test("weather byte changes invalidate only intersecting page dependencies", () => {
  const a = {
    ...source(),
    width: 64,
    height: 32,
    weatherEnabled: true,
    weather: new Uint8Array(64 * 32 * 4),
  };
  const b = { ...a, weather: a.weather.slice() };
  b.weather[(24 * 64 + 48) * 4] = 1;
  const result = new dependencies.CloudSpatialPagePlan(
    64,
    32,
    8,
    b,
    state(),
    a,
    Array.from({ length: 32 }, state),
  );
  while (!result.complete) result.step(16);
  assert.ok(result.copies.length > 0 && result.dirty.length > 0);
  assert.equal(result.copies.length + result.dirty.length, 32);
  assert.ok(result.dirty.some((page) => page.x === 48 && page.y === 24));
  const first = source(),
    second = source();
  second.domain = [0.25, 0, 0.5, 1];
  first.domain = [0, 0, 0.5, 1];
  const shifted = new dependencies.CloudSpatialPagePlan(
    32,
    16,
    8,
    second,
    state(),
    first,
    Array.from({ length: 8 }, state),
  );
  while (!shifted.complete) shifted.step(16);
  assert.equal(shifted.copies.length, 4);
  assert.equal(shifted.dirty.length, 4);
});
test("front metadata changes force geographic page refresh", () => {
  const make = () => ({
    width: 8,
    height: 4,
    epochTimeMs: 0,
    timeMs: 0,
    velocity: new Float32Array(128),
    displacement: new Float32Array(128),
    fronts: new Float32Array(128),
  });
  const a = { ...source(), geographic: true, flow: make() },
    b = { ...source(), geographic: true, flow: make() };
  b.flow.fronts[3] = 1000;
  assert.equal(plan(a, b).dirty.length, 1);
});
test("inertness: regional selection branch is load-bearing", () => {
  const api = load(renderer + "WebGPUCloudSpatialProxyRegion.ts", {
    file: "WebGPUCloudSpatialProxyRegion.ts",
    before: "if (!selected) {\n    return null;\n  }",
    after: "if (true || !selected) {\n    return null;\n  }",
  });
  const id = api.cloudSpatialRegionId(data(), 256, true, "view", {
    viewDirection: [-1, 0, 0],
  });
  assert.equal(id, null);
  assert.notEqual(
    proxyRegion.cloudSpatialRegionId(data(), 256, true, "view", {
      viewDirection: [-1, 0, 0],
    }),
    null,
  );
});
test("inertness: source weather dependency comparison is load-bearing", () => {
  const api = load(weather + "CloudSpatialPageDependencies.ts", {
    file: "CloudSpatialPageDependencies.ts",
    before: "if (a[offset + c] !== b[offset + c])",
    after: "if (false && a[offset + c] !== b[offset + c])",
  });
  const a = { ...source(), weatherEnabled: true, weather: new Uint8Array(128) },
    b = { ...source(), weatherEnabled: true, weather: new Uint8Array(128) };
  b.weather[0] = 1;
  const actual = plan(a, b);
  assert.equal(actual.dirty.length, 1);
  const mutant = new api.CloudSpatialPagePlan(8, 4, 8, b, state(), a, [
    state(),
  ]);
  mutant.step();
  assert.equal(mutant.copies.length, 1);
});

test("missing previous dependency data prevents transition page reuse", () => {
  const a = { ...source(), weatherEnabled: true, weather: new Uint8Array(128) };
  const b = { ...a };
  const target = { ...state(), weight: 0.5 };
  const p = new dependencies.CloudSpatialPagePlan(8, 4, 8, b, target, a, [
    target,
  ]);
  p.step();
  assert.equal(p.dirty.length, 1);
});

function dependencyCase(lib, a, b, old = state(), target = state()) {
  const result = new lib.CloudSpatialPagePlan(8, 4, 8, b, target, a, [old]);
  result.step();
  return { copies: result.copies.length, dirty: result.dirty.length };
}
const verticalSource = () => ({
  ...source(),
  verticalEnabled: true,
  vertical: new Uint8Array(128),
});
const populationSource = () => ({
  ...source(),
  populations: new Uint8Array(8 * 4 * 36),
});
function gridIdentityOracle(api = dependencies) {
  for (const make of [verticalSource, populationSource]) {
    const a = make(),
      b = make();
    b.bounds = [0, -Math.PI / 2, 2 * Math.PI, Math.PI];
    assert.deepEqual(dependencyCase(api, a, b), { copies: 0, dirty: 1 });
    const c = make(),
      d = make();
    d.width = 16;
    d.height = 2;
    assert.deepEqual(dependencyCase(api, c, d), { copies: 0, dirty: 1 });
  }
}
function populationOracle(api = dependencies) {
  const a = populationSource(),
    b = populationSource();
  b.populations[0] = 1;
  assert.deepEqual(dependencyCase(api, a, b), { copies: 0, dirty: 1 });
}
test("R1: vertical and population grid/registration changes dirty with scalar weather disabled", () =>
  gridIdentityOracle());
test("R1: population byte replacement is compared with scalar weather disabled", () =>
  populationOracle());
test("R1: equal replacement arrays retain pages independently of scalar weather", () => {
  for (const make of [verticalSource, populationSource]) {
    const a = make(),
      b = make();
    assert.deepEqual(dependencyCase(dependencies, a, b), {
      copies: 1,
      dirty: 0,
    });
  }
  const a = verticalSource(),
    b = verticalSource();
  b.vertical[0] = 1;
  assert.deepEqual(dependencyCase(dependencies, a, b), { copies: 0, dirty: 1 });
});
test("R1: missing active input/shape and recipe changes cannot certify unchanged", () => {
  for (const make of [verticalSource, populationSource]) {
    for (const alter of [
      (b) => {
        b.width = 0;
      },
      (b) => {
        b.bounds = [NaN, 0, 1, 1];
      },
      (b) => {
        if (b.populations !== undefined) {
          b.populations = undefined;
        } else {
          b.vertical = undefined;
        }
      },
      (b) => {
        if (b.populations !== undefined) {
          b.populations = new Uint8Array(0);
        } else {
          b.vertical = new Uint8Array(0);
        }
      },
      (b) => {
        b.geographic = true;
      },
    ]) {
      const a = make(),
        b = make();
      alter(b);
      assert.deepEqual(dependencyCase(dependencies, a, b), {
        copies: 0,
        dirty: 1,
      });
    }
  }
  const a = populationSource(),
    b = populationSource(),
    epoch = { ...state(), weight: 0.5 };
  a.previousPopulations = a.populations.slice();
  b.previousPopulations = b.populations.slice();
  assert.deepEqual(dependencyCase(dependencies, a, b, epoch, epoch), {
    copies: 1,
    dirty: 0,
  });
  b.previousPopulations[0] = 1;
  assert.deepEqual(dependencyCase(dependencies, a, b, epoch, epoch), {
    copies: 0,
    dirty: 1,
  });
  b.previousPopulations = undefined;
  assert.deepEqual(dependencyCase(dependencies, a, b, epoch, epoch), {
    copies: 0,
    dirty: 1,
  });
});
test("R1: disabled and absent sampled dependencies remain inert", () => {
  const a = source(),
    b = { ...source(), width: 0, height: NaN, bounds: [NaN] };
  assert.deepEqual(dependencyCase(dependencies, a, b), { copies: 1, dirty: 0 });
  const c = {
    ...source(),
    verticalEnabled: false,
    vertical: new Uint8Array(4),
  };
  const d = { ...c, vertical: new Uint8Array(8), bounds: [NaN], width: 0 };
  assert.deepEqual(dependencyCase(dependencies, c, d), { copies: 1, dirty: 0 });
});
test("R1 inertness: omitting non-weather sampled grid identity reinstates stale copy", () => {
  const api = load(weather + "CloudSpatialPageDependencies.ts", {
    file: "CloudSpatialPageDependencies.ts",
    before:
      "!(\n        source.weatherEnabled ||\n        source.verticalEnabled === true ||\n        source.populations !== undefined\n      )",
    after: "!source.weatherEnabled",
  });
  assert.throws(() => gridIdentityOracle(api), assert.AssertionError);
});
test("R1 inertness: gating population comparison on scalar weather reinstates stale copy", () => {
  const api = load(weather + "CloudSpatialPageDependencies.ts", {
    file: "CloudSpatialPageDependencies.ts",
    before:
      "        b.populations !== undefined &&\n        !weatherEqual(populationsA",
    after:
      "        b.weatherEnabled &&\n        b.populations !== undefined &&\n        !weatherEqual(populationsA",
  });
  assert.throws(() => populationOracle(api), assert.AssertionError);
});

test("R1: previous-only populations cannot hide an omitted current population recipe", () => {
  const a = { ...source(), previousPopulations: new Uint8Array(8 * 4 * 36) };
  const b = { ...a, previousPopulations: a.previousPopulations.slice() };
  assert.deepEqual(dependencyCase(dependencies, a, b), { copies: 0, dirty: 1 });
});
