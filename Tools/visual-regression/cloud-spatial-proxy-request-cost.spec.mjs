// cloud-spatial-proxy-request-cost.spec.mjs - what the spatial proxy's per-frame request checks cost, and what they still catch.
//
// @purpose Node spec for the spatial proxy's request currency check (WebGPUCloudSpatialProxyRequest.ts captureCloudSpatialProxyRequest / current) and the consumer program's reflection (WebGPUCloudSpatialProxyConsumerProgram.ts), driven as real engine code through the kit's engine-stub bundler: on a frozen publication of the default weather map's size (1440 x 721 x 4 bytes) current() makes no typed-array scan and as many script callbacks as on a 2 x 1 publication (counted, never timed); it reads a bounded set of byte positions (an exhaustive in-place flip over an 8192-byte publication changes the answer at exactly 1024 positions, the first and last among them; a buffer of up to 1024 bytes is compared whole, and one of 1028 bytes at 1024 positions); every change an engine path can make between capture and a later current() still reads false (the class table: a new publication object, a new content version, a replaced buffer, a new previous publication, a reference, a generation, a dial, the wind, the request's own material, a replaced witness and the same witness answering false), and an in-place write at a sampled position of either the live buffer or the request's own copy reads false; the consumer program's reflection is built once per source, formed route and defines, a repeat costing no regular-expression or string-replace work, and a change of any one of the four (the source, the formed route, the high defines, the extra defines) building a new entry.
// @status ACTIVE

import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { bundle } from "./lib/engine-stub-bundler.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const SOURCE = path.resolve(here, "../../packages/engine/Source");
// The bundle's entry is text only; no file of that name exists or is written.
const ENTRY = path.join(
  SOURCE,
  "Renderer/WebGPU/spatial-request-cost-entry.ts",
);
const MARCH_PARTS = [
  "CloudDensityDomain",
  "CloudMarchSampling",
  "CloudSolarLighting",
  "CloudAerialTransport",
  "CloudAirLight",
  "CloudDensityFormation",
  "CloudDensityMoments",
  "CloudMaterialFlow",
  "CloudWeatherTransition",
  "CloudWeatherMaterial",
  "CloudWeatherVertical",
  "CloudPopulationWeather",
  "CloudPopulationLighting",
  "CloudPopulationMarch",
  "CloudSpatialOccupancy",
  "CloudWeatherVolumeBounds",
  "CloudDensityCache",
  "CloudPrimaryDensity",
  "CloudLightingBudget",
  "CloudDeepShadow",
  "CloudDirectionalLighting",
  "CloudRayEllipsoid",
  "CloudRealizedPreviewDensity",
  "CloudRealizedPreviewView",
  "CloudRealizedPreviewShadow",
  "ProceduralClouds",
  "CloudLightMarch",
  "CloudDeckResolve",
  "CloudViewIntegration",
];
globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
const api = await bundle({
  path: ENTRY,
  source: [
    'export * from "./WebGPUCloudSpatialProxyRequest.js";',
    'export { reflectedConsumer } from "./WebGPUCloudSpatialProxyConsumerProgram.js";',
    'export * from "./WebGPUCloudTierPresets.js";',
    'export { ShaderDefineHi } from "./WebGPUShaderDefines.js";',
    ...MARCH_PARTS.map(
      (name, i) =>
        `import M${i} from "../../Shaders/WebGPU/Environment/${name}.js";`,
    ),
    `export const MARCH_SOURCE = [${MARCH_PARTS.map((_, i) => `M${i}`).join(", ")}].join("\\n");`,
  ].join("\n"),
  real: [],
  realDir: SOURCE,
  overrides: [
    {
      basename: "WebGPUCloudSpatialProxyConsumerProgram.ts",
      // The cache is private; the spec reaches it through an export added in the bundle only.
      mutate: (text) => `${text}\nexport { reflectedConsumer };\n`,
      label: "export the consumer reflection cache",
    },
  ],
});

const DEFAULT_W = 1440;
const DEFAULT_H = 721;

function publication(width, height, extra = {}) {
  const bytes = new Uint8Array(width * height * 4);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = (i * 31 + 7) & 255;
  }
  return Object.freeze({
    width,
    height,
    contentVersion: 1,
    bytes,
    timeMs: 0,
    ...extra,
  });
}

function request({ width = 2, height = 1, transition = false } = {}) {
  const data = new Float32Array(196);
  Object.assign(data, {
    40: 1500,
    41: 12000,
    42: 6378137,
    62: 6356752,
    43: 0.5,
    46: 1,
    64: 1,
    65: 1,
    96: 1,
  });
  data[74] =
    api.CLOUD_QF_NOISE_BAKED |
    api.CLOUD_QF_HIGH_PRECISION |
    api.CLOUD_QF_PLANET_DENSITY;
  const inputs = {
    device: {
      limits: {
        maxSampledTexturesPerShaderStage: 16,
        maxStorageBuffersPerShaderStage: 8,
        maxStorageBufferBindingSize: 2 ** 27,
      },
    },
    resourceGeneration: 1,
    source: "selected march source",
    definesHi: transition ? api.ShaderDefineHi.CLOUD_WEATHER_TRANSITION : 0,
    definesExt: 0,
    sampledTextures: 14,
    storageBuffers: 4,
    shape: {},
    detail: {},
    noiseSampler: {},
    shapeKey: {},
    detailKey: {},
    noiseGeneration: 1,
    weather: {},
    weatherSampler: {},
    materialGeneration: 0,
    typedMaterials: false,
    populations: false,
    vertical: false,
    geographic: false,
    transition,
    publication: publication(width, height),
    current: () => true,
  };
  if (transition) {
    inputs.previousWeather = {};
    inputs.previousPublication = publication(width, height, {
      contentVersion: 0,
    });
  }
  return { data, wind: [0, 0, 0], options: { cloudSpatialHlod: true }, inputs };
}

const TYPED = Object.getPrototypeOf(Uint8Array.prototype);
const SCANS = [
  "every",
  "some",
  "forEach",
  "map",
  "filter",
  "reduce",
  "reduceRight",
  "find",
  "findIndex",
  "findLast",
  "findLastIndex",
  "indexOf",
  "lastIndexOf",
  "includes",
  "join",
  "slice",
  "fill",
  "copyWithin",
  "sort",
  "toString",
];
const CALLBACKS = [
  "every",
  "some",
  "forEach",
  "map",
  "filter",
  "reduce",
  "reduceRight",
  "find",
  "findIndex",
  "flatMap",
];

/**
 * Run `fn` with every typed-array scan and every callback of an array or
 * typed-array method counted: `typedElements` adds the length of each typed
 * array a scanning method was called on, `callbacks` counts each callback run.
 */
function counted(fn) {
  const tally = { typedScans: 0, typedElements: 0, callbacks: 0 };
  const saved = [];
  const wrap = (proto, name, scan) => {
    const original = proto[name];
    if (typeof original !== "function") return;
    saved.push([proto, name, original]);
    proto[name] = function (...args) {
      if (scan) {
        tally.typedScans++;
        tally.typedElements += this.length;
      }
      if (typeof args[0] === "function" && CALLBACKS.includes(name)) {
        const callback = args[0];
        args[0] = function (...inner) {
          tally.callbacks++;
          return callback.apply(this, inner);
        };
      }
      return original.apply(this, args);
    };
  };
  for (const name of SCANS) wrap(TYPED, name, true);
  for (const name of CALLBACKS) wrap(Array.prototype, name, false);
  try {
    return { result: fn(), tally };
  } finally {
    for (const [proto, name, original] of saved.reverse())
      proto[name] = original;
  }
}

test("cost: on a default-size publication current() makes no typed-array scan and as many callbacks as on a 2 x 1 one", () => {
  const small = api.captureCloudSpatialProxyRequest(request());
  const largeRequest = request({ width: DEFAULT_W, height: DEFAULT_H });
  const large = api.captureCloudSpatialProxyRequest(largeRequest);
  assert.ok(small && large);
  const a = counted(() => small.current());
  const b = counted(() => large.current());
  assert.equal(a.result, true);
  assert.equal(b.result, true);
  // The only typed array current() scans is the request's own packed material,
  // whose length does not depend on the publication.
  assert.equal(
    b.tally.typedScans,
    a.tally.typedScans,
    "typed-array scans do not grow with the publication",
  );
  assert.equal(
    b.tally.typedElements,
    a.tally.typedElements,
    "typed elements scanned do not grow with the publication",
  );
  assert.ok(
    b.tally.typedElements <= large.material.length,
    `typed elements scanned: ${b.tally.typedElements}`,
  );
  assert.equal(
    b.tally.callbacks,
    a.tally.callbacks,
    "callbacks do not grow with the publication",
  );
  assert.ok(
    b.tally.callbacks < 1000,
    `bounded callbacks: ${b.tally.callbacks}`,
  );
  // matches() runs current() again and stays as cheap.
  const c = counted(() => large.matches(largeRequest));
  assert.equal(c.result, true);
  assert.ok(c.tally.typedElements <= 2 * large.material.length);
});

test("cost: current() reads a bounded set of byte positions, the first and the last among them", () => {
  // Larger than the 1024 bytes a buffer is compared whole up to.
  const r = request({ width: 64, height: 32 });
  const size = r.inputs.publication.bytes.length;
  assert.equal(size, 8192);
  const caught = [];
  for (let offset = 0; offset < size; offset++) {
    const fresh = request({ width: 64, height: 32 });
    const snapshot = api.captureCloudSpatialProxyRequest(fresh);
    fresh.inputs.publication.bytes[offset] ^= 0xff;
    if (snapshot.current() === false) caught.push(offset);
  }
  assert.equal(caught.length, 1024, `positions read: ${caught.length}`);
  assert.ok(caught.includes(0) && caught.includes(size - 1));
});

test("cost: a buffer of up to 1024 bytes is compared whole, a larger one at exactly 1024 positions", () => {
  // 1024 bytes is the largest buffer compared whole; 1028 is the next size a
  // weather plane can have (four bytes a texel).
  for (const [width, seen] of [
    [256, 1024],
    [257, 1024],
  ]) {
    const r = request({ width, height: 1 });
    const snapshot = api.captureCloudSpatialProxyRequest(r);
    const bytes = r.inputs.publication.bytes;
    let caught = 0;
    for (let offset = 0; offset < bytes.length; offset++) {
      bytes[offset] ^= 0xff;
      if (snapshot.current() === false) caught++;
      bytes[offset] ^= 0xff;
    }
    assert.equal(caught, seen, `${bytes.length} bytes: positions read`);
    assert.equal(snapshot.current(), true, "restored bytes read current");
  }
});

// Ruling 2's class: every change between capture and a later current().
const CHANGES = [
  [
    "a new publication object with the same content",
    (r) => {
      r.inputs.publication = Object.freeze({ ...r.inputs.publication });
    },
  ],
  [
    "a new content version",
    (r) => {
      r.inputs.publication = Object.freeze({
        ...r.inputs.publication,
        contentVersion: 2,
      });
    },
  ],
  [
    "a new time on the publication",
    (r) => {
      r.inputs.publication = Object.freeze({
        ...r.inputs.publication,
        timeMs: 1,
      });
    },
  ],
  [
    "a replaced buffer with equal bytes",
    (r) => {
      r.inputs.publication = Object.freeze({
        ...r.inputs.publication,
        bytes: r.inputs.publication.bytes.slice(),
      });
    },
  ],
  [
    "a reference: the shape texture",
    (r) => {
      r.inputs.shape = {};
    },
  ],
  [
    "a reference: the weather texture",
    (r) => {
      r.inputs.weather = {};
    },
  ],
  [
    "a reference: the material buffer",
    (r) => {
      r.inputs.materialBuffer = {};
    },
  ],
  [
    "a resource generation",
    (r) => {
      r.inputs.resourceGeneration++;
    },
  ],
  [
    "a noise generation",
    (r) => {
      r.inputs.noiseGeneration++;
    },
  ],
  [
    "a material generation",
    (r) => {
      r.inputs.materialGeneration++;
    },
  ],
  [
    "the march source",
    (r) => {
      r.inputs.source += " changed";
    },
  ],
  [
    "a dial",
    (r) => {
      r.options.cloudSpatialImpostor = true;
    },
  ],
  [
    "the wind",
    (r) => {
      r.wind[0] = 1;
    },
  ],
  [
    "a material lane of the frame data",
    (r) => {
      r.data[46] = 2;
    },
  ],
  [
    "a replaced witness",
    (r) => {
      r.inputs.current = () => false;
    },
  ],
];

test("class: the same witness answering false (its unit's epoch moved on) reads not current", () => {
  // The bridge hands the request one witness function whose answer flips when
  // the unit's epoch changes; the function itself stays the same object.
  let live = true;
  const r = request({ width: DEFAULT_W, height: DEFAULT_H });
  r.inputs.current = () => live;
  const snapshot = api.captureCloudSpatialProxyRequest(r);
  assert.equal(snapshot.current(), true);
  live = false;
  assert.equal(snapshot.current(), false);
});

for (const [name, change] of CHANGES) {
  test(`class: ${name} reads not current`, () => {
    const r = request({ width: DEFAULT_W, height: DEFAULT_H });
    const snapshot = api.captureCloudSpatialProxyRequest(r);
    assert.equal(snapshot.current(), true);
    change(r);
    assert.equal(snapshot.current(), false);
  });
}

test("class: a new previous publication reads not current", () => {
  const r = request({ width: DEFAULT_W, height: DEFAULT_H, transition: true });
  const snapshot = api.captureCloudSpatialProxyRequest(r);
  assert.equal(snapshot.current(), true);
  r.inputs.previousPublication = Object.freeze({
    ...r.inputs.previousPublication,
  });
  assert.equal(snapshot.current(), false);
});

test("class: the request's own material written reads not current", () => {
  const snapshot = api.captureCloudSpatialProxyRequest(
    request({ width: DEFAULT_W, height: DEFAULT_H }),
  );
  snapshot.material[0] += 1;
  assert.equal(snapshot.current(), false);
});

test("class: an in-place write at a sampled position of the live buffer or of the request's own copy reads not current", () => {
  for (const target of ["live", "copy"]) {
    const r = request({ width: DEFAULT_W, height: DEFAULT_H });
    const snapshot = api.captureCloudSpatialProxyRequest(r);
    const bytes =
      target === "live"
        ? r.inputs.publication.bytes
        : snapshot.inputs.publication.bytes;
    bytes[bytes.length - 1] ^= 0xff;
    assert.equal(snapshot.current(), false, target);
  }
});

test("cost: the consumer reflection is built once per source, formed route and defines; a repeat does no regex or replace work", () => {
  const regex = { exec: 0, replace: 0, matchAll: 0 };
  const saved = [
    [RegExp.prototype, "exec"],
    [String.prototype, "replace"],
    [String.prototype, "matchAll"],
  ].map(([p, n]) => [p, n, p[n]]);
  const count = () => {
    for (const [proto, name, original] of saved) {
      proto[name] = function (...args) {
        regex[name]++;
        return original.apply(this, args);
      };
    }
  };
  const restore = () => {
    for (const [proto, name, original] of saved) proto[name] = original;
  };
  const first = api.reflectedConsumer(
    { inputs: { source: api.MARCH_SOURCE } },
    { formedMoments: false, definesHi: 0, definesExt: 0 },
  );
  assert.ok(first && first.bindings.length > 0 && first.source.length > 0);
  count();
  let again;
  try {
    again = api.reflectedConsumer(
      { inputs: { source: api.MARCH_SOURCE } },
      { formedMoments: false, definesHi: 0, definesExt: 0 },
    );
  } finally {
    restore();
  }
  assert.deepEqual(regex, { exec: 0, replace: 0, matchAll: 0 });
  assert.equal(again.source, first.source);
  assert.deepEqual(again.bindings, first.bindings);
  assert.notEqual(
    again.bindings,
    first.bindings,
    "each caller gets its own binding records",
  );
  // The key's class: a change of any one field is a different entry, built
  // afresh, never the reflection of another variant.
  for (const [field, source, policy] of [
    [
      "high defines",
      api.MARCH_SOURCE,
      { formedMoments: false, definesHi: 1, definesExt: 0 },
    ],
    [
      "extra defines",
      api.MARCH_SOURCE,
      { formedMoments: false, definesHi: 0, definesExt: 1 },
    ],
    [
      "formed route",
      api.MARCH_SOURCE,
      { formedMoments: true, definesHi: 0, definesExt: 0 },
    ],
    [
      "source",
      `${api.MARCH_SOURCE}\n`,
      { formedMoments: false, definesHi: 0, definesExt: 0 },
    ],
  ]) {
    regex.exec = regex.replace = regex.matchAll = 0;
    count();
    try {
      api.reflectedConsumer({ inputs: { source } }, policy);
    } finally {
      restore();
    }
    assert.ok(regex.exec + regex.replace + regex.matchAll > 0, field);
  }
});
