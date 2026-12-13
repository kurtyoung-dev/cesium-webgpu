/**
 * Pure-Node behaviour spec: destroying a Primitive's WebGPU resources destroys
 * every GPU buffer and texture its command caches hold.
 *
 * The real `WebGPUPrimitiveCommands.ts` runs under a recording fake device
 * (engine-stub-bundler), as in `WebGPUPolylinePrimitivePickSpec.mjs`; the
 * device and the WebGPUBuffer stub mark each buffer and texture they hand out
 * when it is destroyed.
 *
 * The class: every GPU-resource field of the cache type (`CacheLike`, the
 * shadow-cast host it extends and the polyline pick cache it shares fields
 * with) needs a line in the teardown. `CACHE_GPU_RESOURCE_FIELDS` lists them;
 * the list must equal the fields the three interfaces declare, so a field added
 * without a teardown line fails here, and one loop asserts that the teardown
 * destroys each of them in each of the Primitive's three caches.
 *
 * Run:
 * npm run test-model-webgpu
 * node --test packages/engine/Specs/Renderer/WebGPU/WebGPUPrimitiveCacheTeardownSpec.mjs
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { bundle } from "../../../../../Tools/visual-regression/lib/engine-stub-bundler.mjs";
import Cartesian3 from "../../../../core/Source/Cartesian3.js";
import Cartesian4 from "../../../../core/Source/Cartesian4.js";
import Matrix4 from "../../../../core/Source/Matrix4.js";
import { installWebGPUTestConstants } from "./installWebGPUTestConstants.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ENGINE_SOURCE = resolve(HERE, "../../../Source");
const CORE_DIR = resolve(ENGINE_SOURCE, "Core");
const WEBGPU_DIR = resolve(ENGINE_SOURCE, "Renderer/WebGPU");
const COMMANDS_PATH = resolve(WEBGPU_DIR, "WebGPUPrimitiveCommands.ts");
const SHADERS_PATH = resolve(WEBGPU_DIR, "WebGPUPrimitiveShaders.js");

// The interfaces whose fields make up a Primitive command cache.
const CACHE_INTERFACES = [
  {
    path: COMMANDS_PATH,
    head: "interface CacheLike extends PrimitiveShadowCastHost {",
  },
  {
    path: resolve(WEBGPU_DIR, "WebGPUPrimitiveShadowCast.ts"),
    head: "interface PrimitiveShadowCastHost {",
  },
  {
    path: resolve(WEBGPU_DIR, "WebGPUPrimitivePolylinePick.ts"),
    head: "export interface PolylinePickCache {",
  },
];

// Every GPU buffer or texture field of the cache: one resource or an array.
const CACHE_GPU_RESOURCE_FIELDS = {
  cameraBuffers: "array",
  defaultTexture: "one",
  depthFailMaterialBuffers: "array",
  dfCameraBuffers: "array",
  dfMaterialBuffer: "one",
  dfVertexBuffers: "array",
  fallbackMaterialTexture: "one",
  fallbackTexture: "one",
  indexBuffers: "array",
  materialBuffer: "one",
  materialImageTexture: "one",
  pickCameraBuffers: "array",
  pickMaterialBuffer: "one",
  pickMaterialBuffers: "array",
  pickVertexBuffers: "array",
  primitiveShadowCastUB: "one",
  vertexBuffers: "array",
};

const CACHE_SLOTS = [
  "_webgpuCache",
  "_webgpuPolylineCache",
  "_webgpuPolylineMatCache",
];

const RESOURCE_TYPE =
  /^(GPUBuffer|WebGPUBuffer|BufferLike|GPUTexture|WebGPUTexture)$/;
// A type that names a GPU buffer or texture anywhere in it. A texture view is
// not a resource to free, and `\b` keeps `GPUTextureView` out.
const NAMES_RESOURCE =
  /\b(GPUBuffer|WebGPUBuffer|BufferLike|GPUTexture|WebGPUTexture)\b/;

async function readLF(path) {
  return (await readFile(path, "utf8")).split("\r\n").join("\n");
}

/** The members of a union type at the top level, without `undefined` or `null`. */
function unionMembers(type) {
  const members = [""];
  let depth = 0;
  for (let i = 0; i < type.length; i++) {
    const ch = type[i];
    if ("<([{".includes(ch)) {
      depth++;
    } else if (")]}".includes(ch) || (ch === ">" && type[i - 1] !== "=")) {
      depth--;
    }
    if (ch === "|" && depth === 0) {
      members.push("");
    } else {
      members[members.length - 1] += ch;
    }
  }
  return members
    .map((member) => member.trim())
    .filter((member) => !["", "undefined", "null"].includes(member));
}

/**
 * How a field holds GPU resources: "one", "array", or `other: <type>` for any
 * other type that names a buffer or a texture (a map, a record, a nested
 * object), which the table must then name; undefined when it holds none.
 */
function resourceKind(type) {
  const members = unionMembers(type);
  if (members.length > 0 && members.every((m) => RESOURCE_TYPE.test(m))) {
    return "one";
  }
  if (members.length === 1) {
    const single = members[0].replace(/^readonly\s+/, "");
    const element =
      /^(?:Readonly)?Array<(.+)>$/.exec(single)?.[1] ??
      /^\((.+)\)\[\]$/.exec(single)?.[1] ??
      /^(\w+)\[\]$/.exec(single)?.[1];
    const inner = element === undefined ? [] : unionMembers(element);
    if (inner.length > 0 && inner.every((m) => RESOURCE_TYPE.test(m))) {
      return "array";
    }
  }
  return NAMES_RESOURCE.test(type)
    ? `other: ${type.replace(/\s+/g, " ")}`
    : undefined;
}

/**
 * The GPU buffer and texture fields an interface body declares, by kind: any
 * member, optional or not, `readonly` or not, with any type that names one.
 */
function resourceFieldsOf(source, head) {
  const start = source.indexOf(head);
  assert.notEqual(start, -1, `${head} is declared`);
  const body = source.slice(start + head.length, source.indexOf("\n}", start));
  const fields = {};
  for (const match of body.matchAll(
    /^\s*(?:readonly\s+)?(\w+)\??\s*:\s*([^;]+);/gm,
  )) {
    const kind = resourceKind(match[2].trim());
    if (kind !== undefined) {
      fields[match[1]] = kind;
    }
  }
  return fields;
}

async function declaredResourceFields({ path, head }) {
  return resourceFieldsOf(await readLF(path), head);
}

const REAL = [
  "defined",
  "WebGPUBindGroupLayoutHelpers",
  "WebGPUPrimitiveShaders",
  "WebGPUPrimitivePolylinePick",
  "WebGPULogDepth",
  "WebGPUShaderDefines",
  "RenderStateToPipelineVariant",
  "Pass",
  "SceneMode",
  "ShadowMode",
];

const STUBS = {
  "./WebGPUBuffer.js": [
    "const make = (kind) => (device, data, label) => { const b = { kind, label: label ?? kind, destroyed: false, destroy() { this.destroyed = true; } }; (globalThis.__teardownSpecResources ??= []).push(b); return b; };",
    "export default { createVertexBuffer: make('vertex'), createIndexBuffer: make('index'), createUniformBuffer: make('uniform') };",
  ].join("\n"),
  "./WebGPUDrawCommand.js": [
    "export default class WebGPUDrawCommand {",
    "  constructor(options) { Object.assign(this, options); this.options = options; }",
    "}",
  ].join("\n"),
  "./WebGPUShaderPreprocessor.js": [
    "export function preprocess(code, defines) { return { code, defines }; }",
    "export function expandIncludes(source) { return source; }",
  ].join("\n"),
  "./WebGPUShaderModule.js":
    "export default { create(options) { return { module: { label: options.label } }; } };",
};

async function loadCommands() {
  installWebGPUTestConstants();
  if (!globalThis.navigator?.gpu) {
    Object.defineProperty(globalThis, "navigator", {
      value: { gpu: { getPreferredCanvasFormat: () => "bgra8unorm" } },
      configurable: true,
      writable: true,
    });
  }
  return bundle({
    path: COMMANDS_PATH,
    source: await readLF(COMMANDS_PATH),
    real: REAL,
    realDir: CORE_DIR,
    preseed: [SHADERS_PATH],
    stubSources: STUBS,
  });
}

/** A fake device whose buffers and textures record their destruction. */
function recordingDevice() {
  const made = (globalThis.__teardownSpecResources = []);
  const resource = (kind, label) => {
    const r = {
      kind,
      label,
      destroyed: false,
      destroy() {
        this.destroyed = true;
      },
      createView: () => ({}),
    };
    made.push(r);
    return r;
  };
  const device = {
    createBindGroupLayout: (d) => ({ label: d.label, entries: d.entries }),
    createBindGroup: (d) => ({ label: d.label }),
    createBuffer: (d) => resource("buffer", d.label),
    createSampler: () => ({}),
    createPipelineLayout: (d) => ({ bindGroupLayouts: d.bindGroupLayouts }),
    createRenderPipeline: (d) => ({ label: d.label }),
    createShaderModule: (d) => ({ label: d.label }),
    createTexture: (d) => resource("texture", d.label),
    queue: { writeBuffer() {}, writeTexture() {} },
  };
  return { device, made };
}

function polylineGeometry(instanceIds, { st }) {
  const n = instanceIds.length;
  const filled = (length, valueAt) => {
    const values = new Float32Array(length);
    for (let i = 0; i < length; i++) {
      values[i] = valueAt(i);
    }
    return values;
  };
  const vec3 = (seed) => ({
    values: filled(n * 3, (i) => seed + i),
    componentsPerAttribute: 3,
  });
  const pairs = (valueAt) => ({
    values: filled(n * 2, valueAt),
    componentsPerAttribute: 2,
  });
  const attributes = {
    position3DHigh: vec3(1000),
    position3DLow: vec3(2000),
    prevPosition3DHigh: vec3(3000),
    prevPosition3DLow: vec3(4000),
    nextPosition3DHigh: vec3(5000),
    nextPosition3DLow: vec3(6000),
    position2DHigh: vec3(7000),
    position2DLow: vec3(8000),
    prevPosition2DHigh: vec3(9000),
    prevPosition2DLow: vec3(10000),
    nextPosition2DHigh: vec3(11000),
    nextPosition2DLow: vec3(12000),
    expandAndWidth: pairs((i) => (i % 2 ? 5 : -1)),
    batchId: {
      values: Float32Array.from(instanceIds),
      componentsPerAttribute: 1,
    },
  };
  if (st) {
    attributes.st = pairs((i) => i / (n * 2));
  }
  return {
    attributes,
    indices: new Uint16Array([0, 1, 2, 3, 4, 5]),
    primitiveType: 4,
  };
}

// Two flat-shaded triangles, one per instance: the generic (non-polyline)
// command path, which fills `_webgpuCache`.
function triangleGeometry(instanceId) {
  const offset = instanceId * 10;
  return {
    attributes: {
      position3DHigh: {
        values: new Float32Array([
          7.0e6,
          offset,
          0,
          7.0e6,
          offset + 5,
          0,
          7.0e6,
          offset,
          5,
        ]),
        componentsPerAttribute: 3,
      },
      position3DLow: {
        values: new Float32Array(9),
        componentsPerAttribute: 3,
      },
      batchId: {
        values: new Float32Array([instanceId, instanceId, instanceId]),
        componentsPerAttribute: 1,
      },
    },
    indices: new Uint16Array([0, 1, 2]),
    primitiveType: 4,
  };
}

function pickablePrimitive(geometries) {
  return {
    _webgpuGeometryData: geometries,
    modelMatrix: Matrix4.clone(Matrix4.IDENTITY),
    _numberOfInstances: 2,
    _allowPicking: true,
    _pickIds: [
      { color: { red: 1 / 255, green: 0, blue: 0, alpha: 0 } },
      { color: { red: 2 / 255, green: 0, blue: 0, alpha: 0 } },
    ],
    _batchTableAttributeIndices: { color: 0 },
    _batchTable: {
      getBatchedAttribute: (instance) =>
        instance === 0
          ? new Cartesian4(255, 0, 0, 255)
          : new Cartesian4(0, 0, 255, 255),
    },
  };
}

function frameStateFor(device) {
  return {
    context: {
      device,
      uniformState: {
        view: Matrix4.clone(Matrix4.IDENTITY),
        projection: Matrix4.computePerspectiveFieldOfView(
          1.0,
          1.5,
          1.0,
          1.0e7,
          new Matrix4(),
        ),
        viewport: { x: 0, y: 0, width: 800, height: 600 },
        currentFrustum: { x: 1.0, y: 1.0e7 },
        pixelRatio: 1.0,
        frameState: { morphTime: 1.0 },
      },
      drawingBufferWidth: 800,
      drawingBufferHeight: 600,
      scenePipelineFormat: "rgba16float",
      pickPipelineFormat: "rgba8unorm",
      _scenePipelineFormatGeneration: 0,
      _pickLogDepthWriteEnabled: false,
    },
    camera: { positionWC: new Cartesian3(7.0e6, 0.0, 0.0) },
    mode: 3,
    useLogDepth: false,
  };
}

const polylines = (st) => [
  polylineGeometry([0, 0, 0, 1, 1, 1], { st }),
  polylineGeometry([1, 1, 1, 0, 0, 0], { st }),
];

// The command families of a pickable Primitive, one per cache slot, with the
// pick resources each must hold.
const FAMILIES = [
  {
    name: "flat PerInstanceColorAppearance triangles",
    geometries: () => [triangleGeometry(0), triangleGeometry(1)],
    slot: "_webgpuCache",
    pickFields: ["pickCameraBuffers", "pickMaterialBuffers"],
    build: (ns, primitive, frameState, color, pick) =>
      ns.createWebGPUCommands(
        primitive,
        { renderState: undefined, flat: true },
        undefined,
        false,
        false,
        color,
        pick,
        frameState,
      ),
  },
  {
    name: "PolylineColorAppearance",
    geometries: () => polylines(false),
    slot: "_webgpuPolylineCache",
    pickFields: [
      "pickVertexBuffers",
      "pickMaterialBuffer",
      "pickCameraBuffers",
    ],
    build: (ns, primitive, frameState, color, pick) =>
      ns.createWebGPUCommands(
        primitive,
        { renderState: undefined },
        undefined,
        false,
        false,
        color,
        pick,
        frameState,
      ),
  },
  {
    name: "PolylineMaterialAppearance (PolylineDash)",
    geometries: () => polylines(true),
    slot: "_webgpuPolylineMatCache",
    pickFields: [
      "pickVertexBuffers",
      "pickMaterialBuffer",
      "pickCameraBuffers",
    ],
    build: (ns, primitive, frameState, color, pick) =>
      ns.createWebGPUMaterialCommands(
        primitive,
        { renderState: undefined },
        { type: "PolylineDash", uniforms: {} },
        false,
        false,
        color,
        pick,
        frameState,
      ),
  },
];

/** Every recorded resource the cache holds, directly or in an array. */
function heldResources(cache, made) {
  const held = new Set();
  // Every own field, declared or not, so a resource kept under a key the
  // cache interfaces do not declare is counted too.
  for (const field of Object.keys(cache ?? {})) {
    const value = cache[field];
    for (const entry of Array.isArray(value) ? value : [value]) {
      if (made.includes(entry)) {
        held.add(entry);
      }
    }
  }
  return held;
}

test("destroying a pickable Primitive destroys every GPU buffer and texture each of its three caches holds", async () => {
  const ns = await loadCommands();
  for (const family of FAMILIES) {
    const { device, made } = recordingDevice();
    const primitive = pickablePrimitive(family.geometries());
    const color = [];
    const pick = [];
    family.build(ns, primitive, frameStateFor(device), color, pick);
    assert.ok(
      pick.length > 0,
      `${family.name}: the Primitive has pick commands`,
    );
    const cache = primitive[family.slot];
    const held = heldResources(cache, made);
    // The pick resources come from the device and from WebGPUBuffer, and the
    // destroy-recording fakes of both are what the cache holds.
    for (const field of family.pickFields) {
      const value = cache?.[field];
      const entries = (Array.isArray(value) ? value : [value]).filter(Boolean);
      assert.ok(entries.length > 0, `${family.name}: the cache holds ${field}`);
      for (const entry of entries) {
        assert.ok(
          held.has(entry),
          `${family.name}: ${field} is a recorded resource`,
        );
      }
    }
    ns.destroyWebGPUPrimitiveResources(primitive);
    const kept = [...held].filter((r) => !r.destroyed).map((r) => r.label);
    assert.deepEqual(
      kept,
      [],
      `${family.name}: resources left alive after destroy`,
    );
    assert.equal(
      primitive[family.slot],
      undefined,
      `${family.name}: the cache is released`,
    );
  }
});

test("the cache's GPU resource fields are exactly the ones the cache interfaces declare", async () => {
  const declared = {};
  for (const iface of CACHE_INTERFACES) {
    Object.assign(declared, await declaredResourceFields(iface));
  }
  assert.deepEqual(
    Object.fromEntries(Object.entries(declared).sort()),
    CACHE_GPU_RESOURCE_FIELDS,
    "a GPU buffer or texture field added to the cache needs a teardown line and a row here",
  );
});

// One field added to the real `CacheLike` text per way of declaring it, with
// the kind the scanner must report; null for a field that holds no resource.
const DECLARATION_FORMS = [
  ["newBuffer?: GPUBuffer;", "newBuffer", "one"],
  ["newBuffer?: GPUBuffer | null;", "newBuffer", "one"],
  ["newTexture?: GPUTexture | undefined;", "newTexture", "one"],
  ["newBuffer: WebGPUBuffer;", "newBuffer", "one"],
  ["readonly newBuffer?: BufferLike;", "newBuffer", "one"],
  [
    "newBuffer?:\n    | GPUBuffer\n    | WebGPUBuffer\n    | undefined;",
    "newBuffer",
    "one",
  ],
  ["newBuffers?: GPUBuffer[];", "newBuffers", "array"],
  ["newBuffers?: (GPUBuffer | undefined)[];", "newBuffers", "array"],
  ["newBuffers?: (GPUBuffer | null)[] | undefined;", "newBuffers", "array"],
  ["newBuffers?: readonly WebGPUBuffer[];", "newBuffers", "array"],
  ["newBuffers?: Array<GPUBuffer | null>;", "newBuffers", "array"],
  ["newBuffers?: ReadonlyArray<BufferLike>;", "newBuffers", "array"],
  [
    "newBuffers?: Map<string, GPUBuffer>;",
    "newBuffers",
    "other: Map<string, GPUBuffer>",
  ],
  [
    "newTextures?: Record<string, WebGPUTexture>;",
    "newTextures",
    "other: Record<string, WebGPUTexture>",
  ],
  [
    "newTextures?: { [key: string]: GPUTexture };",
    "newTextures",
    "other: { [key: string]: GPUTexture }",
  ],
  ["newView?: GPUTextureView;", "newView", null],
  ["newViews?: GPUTextureView[];", "newViews", null],
];

test("the field scanner finds a GPU buffer or texture field however it is declared, and no texture view", async () => {
  const [cacheLike] = CACHE_INTERFACES;
  const source = await readLF(cacheLike.path);
  const today = resourceFieldsOf(source, cacheLike.head);
  for (const [line, name, kind] of DECLARATION_FORMS) {
    const withField = source.replace(
      cacheLike.head,
      `${cacheLike.head}\n  ${line}`,
    );
    const expected = kind === null ? today : { ...today, [name]: kind };
    assert.deepEqual(
      resourceFieldsOf(withField, cacheLike.head),
      expected,
      `CacheLike with \`${line.replace(/\s+/g, " ")}\``,
    );
  }
});

test("the teardown destroys every GPU resource field in each of the Primitive's three caches", async () => {
  const ns = await loadCommands();
  for (const slot of CACHE_SLOTS) {
    const resources = [];
    const fake = (label) => {
      const r = {
        label,
        destroyed: false,
        destroy() {
          this.destroyed = true;
        },
      };
      resources.push(r);
      return r;
    };
    const cache = {};
    for (const [field, kind] of Object.entries(CACHE_GPU_RESOURCE_FIELDS)) {
      cache[field] =
        kind === "array"
          ? [fake(`${field}[0]`), undefined, fake(`${field}[2]`)]
          : fake(field);
    }
    const primitive = { [slot]: cache };
    ns.destroyWebGPUPrimitiveResources(primitive);
    const kept = resources.filter((r) => !r.destroyed).map((r) => r.label);
    assert.deepEqual(kept, [], `${slot}: fields the teardown leaves alive`);
    assert.equal(primitive[slot], undefined, `${slot} is released`);
  }
});
