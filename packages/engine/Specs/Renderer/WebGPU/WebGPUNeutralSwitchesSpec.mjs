// WebGPUNeutralSwitchesSpec.mjs - pins the default (off) arm and the on arm of
// opt-in renderer switches by recording what a fake device and fake hosts
// receive: with a switch left unset the code takes its baseline path, and with
// it set the opt-in path runs.
// @status ACTIVE

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { importBundledTs } from "./wave11SpecHarness.mjs";

globalThis.GPUBufferUsage ??= {
  MAP_READ: 0x1,
  MAP_WRITE: 0x2,
  COPY_SRC: 0x4,
  COPY_DST: 0x8,
  INDEX: 0x10,
  VERTEX: 0x20,
  UNIFORM: 0x40,
  STORAGE: 0x80,
  INDIRECT: 0x100,
  QUERY_RESOLVE: 0x200,
};
globalThis.GPUTextureUsage ??= {
  COPY_SRC: 0x01,
  COPY_DST: 0x02,
  TEXTURE_BINDING: 0x04,
  STORAGE_BINDING: 0x08,
  RENDER_ATTACHMENT: 0x10,
};
globalThis.GPUShaderStage ??= { VERTEX: 0x1, FRAGMENT: 0x2, COMPUTE: 0x4 };

function createRecordingDevice() {
  const created = [];
  const writes = [];
  const device = {
    limits: {},
    features: { has: () => false },
    createBuffer(desc) {
      const buffer = {
        label: desc.label,
        size: desc.size,
        usage: desc.usage,
        destroy() {},
      };
      created.push(buffer);
      return buffer;
    },
    queue: {
      writeBuffer(buffer, offset, data) {
        writes.push({ buffer, offset, bytes: data.byteLength });
      },
    },
  };
  return { device, created, writes };
}

function createRecordingAllocator() {
  const allocations = [];
  const buffer = { label: "frame-uniform-allocator" };
  return {
    allocations,
    allocator: {
      allocateAndWrite(data, size) {
        allocations.push({ size, bytes: data.byteLength });
        return { buffer, offset: allocations.length * 256 };
      },
      allocate(size) {
        allocations.push({ size, bytes: 0 });
        return { buffer, offset: allocations.length * 256 };
      },
    },
  };
}

const { syncGlobeTileUniformSlotPool } = await importBundledTs(
  "Renderer/WebGPU/WebGPUGlobeFrameEffectsBindGroups.ts",
);
const { prepareGlobeTileFrameContext } = await importBundledTs(
  "Renderer/WebGPU/WebGPUGlobeTilePassBatcher.ts",
);
const { createCameraUniformBuffer } = await importBundledTs(
  "Renderer/WebGPU/WebGPUGlobeSurfaceCameraUB.ts",
);
const { createTileUniformBuffer } = await importBundledTs(
  "Renderer/WebGPU/WebGPUGlobeSurfaceTileUB.ts",
);

function makeGlobeHost() {
  return {
    _tileUniformSlotPool: null,
    _tileUniformSlotPoolActive: false,
    _scenePipelineFormatGeneration: 0,
    _cameraUniformData: new Float32Array(1024),
    _cameraMvpScratch: new Float64Array(16),
    _tileUniformData: new Float32Array(1024),
    _tileUniformU32View: null,
    _diagShouldLog: () => false,
  };
}

const uniformStateStub = {
  view: new Float64Array(16),
  projection: new Float64Array(16),
  modelViewProjectionRelativeToEye: new Float64Array(16),
  encodedCameraPositionMCHigh: { x: 0, y: 0, z: 7e6 },
  encodedCameraPositionMCLow: { x: 0, y: 0, z: 0 },
  lightDirectionEC: { x: 0, y: 0, z: 1 },
  currentFrustum: { x: 1, y: 1e7 },
};

// Runs one globe tile frame through the slot-pool sync, the frame-context
// prepare and the camera and tile uniform writers, and records every call.
function runGlobeTileFrame(frameStateExtra) {
  const { device, created, writes } = createRecordingDevice();
  const { allocator, allocations } = createRecordingAllocator();
  const context = { uniformAllocator: allocator };
  const frameState = { context, ...frameStateExtra };
  const host = makeGlobeHost();
  host._tileUniformU32View = new Uint32Array(host._tileUniformData.buffer);
  syncGlobeTileUniformSlotPool(host, device, frameState);
  prepareGlobeTileFrameContext.call(host, device, frameState);
  const slotKey = "3_4_5:p0";
  const camera = createCameraUniformBuffer(
    host,
    device,
    uniformStateStub,
    {},
    {},
    { encoding: {} },
    frameState,
    { level: 3, x: 4, y: 5 },
    slotKey,
  );
  let tileError = null;
  let tileSlice = null;
  try {
    tileSlice = createTileUniformBuffer(
      host,
      device,
      {},
      {},
      frameState,
      {
        level: 3,
        x: 4,
        y: 5,
        rectangle: { west: 0, south: 0, east: 0.1, north: 0.1 },
      },
      [],
      false,
      slotKey,
    );
  } catch (e) {
    tileError = e;
  }
  return {
    host,
    context,
    created,
    writes,
    allocations,
    camera,
    tileSlice,
    tileError,
  };
}

describe("globe render bundles: the per-tile uniform slot pool", () => {
  it("off by default: no pool, no slot buffers, no flush hook, every block through the frame allocator", () => {
    const r = runGlobeTileFrame({});
    assert.equal(r.tileError, null, String(r.tileError?.stack));
    // Compared as a boolean: a failing message must not print the pool's
    // slabs.
    assert.equal(
      r.host._tileUniformSlotPool === null,
      true,
      "no slot pool is built",
    );
    assert.equal(r.host._tileUniformSlotPoolActive, false);
    assert.equal(r.created.length, 0, "no GPU buffer is created");
    assert.equal(r.writes.length, 0, "no queue.writeBuffer into a slot slab");
    assert.equal(r.context._flushGlobeTileUniformSlots, null);
    assert.equal(r.context._globeUniformSlotPoolGeneration, undefined);
    assert.equal(
      r.allocations.length,
      2,
      "camera and tile blocks both go through writeUniformSlice",
    );
    assert.equal(r.camera.buffer.label, "frame-uniform-allocator");
    assert.equal(r.tileSlice.buffer.label, "frame-uniform-allocator");
  });

  it("on: the pool is built, both blocks land in its slots, and the flush hook drains it", () => {
    const r = runGlobeTileFrame({ useGlobeRenderBundles: true });
    assert.equal(r.tileError, null, String(r.tileError?.stack));
    assert.notEqual(r.host._tileUniformSlotPool, null);
    assert.equal(r.host._tileUniformSlotPoolActive, true);
    assert.ok(r.created.length >= 2, "camera and tile slot slabs created");
    assert.equal(r.allocations.length, 0, "no block through the allocator");
    assert.ok(r.created.includes(r.camera.buffer));
    assert.ok(r.created.includes(r.tileSlice.buffer));
    assert.equal(typeof r.context._globeUniformSlotPoolGeneration, "number");
    assert.equal(typeof r.context._flushGlobeTileUniformSlots, "function");
    const before = r.writes.length;
    r.context._flushGlobeTileUniformSlots();
    assert.ok(r.writes.length > before, "the flush writes the dirty slots");
  });
});

const PrimitiveLoadPlan = (await importBundledTs("Scene/PrimitiveLoadPlan.js"))
  .default;
const ModelComponents = (await importBundledTs("Scene/ModelComponents.js"))
  .default;
const { packModelClipVectorOutlineTail } = await importBundledTs(
  "Renderer/WebGPU/WebGPUModelLightUniformPack.ts",
);

function makeFakeGlContext(extra) {
  const glBuffers = [];
  return {
    glBuffers,
    _webgl2: true,
    _gl: {
      createBuffer() {
        const b = {};
        glBuffers.push(b);
        return b;
      },
      bindBuffer() {},
      bufferData() {},
      deleteBuffer() {},
    },
    ...extra,
  };
}

function runOutlineLoadPlan(context) {
  const primitive = new ModelComponents.Primitive();
  const position = new ModelComponents.Attribute();
  position.count = 4;
  position.typedArray = new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0]);
  const indices = new ModelComponents.Indices();
  indices.typedArray = new Uint8Array([0, 1, 2, 0, 2, 3]);
  primitive.attributes.push(position);
  primitive.indices = indices;
  const plan = new PrimitiveLoadPlan(primitive);
  plan.indicesPlan = new PrimitiveLoadPlan.IndicesLoadPlan(indices);
  plan.attributePlans.push(new PrimitiveLoadPlan.AttributeLoadPlan(position));
  plan.needsOutlines = true;
  plan.outlineIndices = [0, 1, 1, 2, 2, 3];
  plan.postProcess(context);
  return { plan, primitive };
}

const OUTLINE_CONTEXTS = [
  {
    name: "WebGL2, switch unset",
    ctx: { requiresVertexTypedArrayRetention: false },
    keeps: false,
  },
  {
    name: "WebGL2, switch set (no effect on WebGL)",
    ctx: {
      requiresVertexTypedArrayRetention: false,
      modelPrimitiveOutlines: true,
    },
    keeps: false,
  },
  {
    name: "WebGPU, switch unset",
    ctx: { requiresVertexTypedArrayRetention: true },
    keeps: false,
  },
  {
    name: "WebGPU, modelPrimitiveOutlines = true",
    ctx: {
      requiresVertexTypedArrayRetention: true,
      modelPrimitiveOutlines: true,
    },
    keeps: true,
  },
];

function packOutlineTail(context) {
  const data = new Float32Array(16).fill(7);
  packModelClipVectorOutlineTail(
    data,
    0,
    { context },
    {
      _enableShowOutline: true,
      showOutline: true,
      outlineColor: { red: 0.1, green: 0.2, blue: 0.3, alpha: 1.0 },
    },
  );
  return data;
}

describe("model primitive outlines (modelPrimitiveOutlines)", () => {
  for (const c of OUTLINE_CONTEXTS) {
    it(`load plan, ${c.name}: outline coordinates ${c.keeps ? "kept" : "not kept"} on the CPU`, () => {
      const { plan, primitive } = runOutlineLoadPlan(makeFakeGlContext(c.ctx));
      const outlinePlan = plan.attributePlans[plan.attributePlans.length - 1];
      assert.equal(outlinePlan.attribute.name, "_OUTLINE_COORDINATES");
      assert.equal(outlinePlan.loadBuffer, true);
      assert.equal(outlinePlan.loadTypedArray, c.keeps);
      assert.equal(
        primitive.outlineCoordinates.typedArray instanceof Float32Array,
        c.keeps,
      );
    });
  }

  it("off by default: the outline color in the model light tail stays zero", () => {
    const tail = packOutlineTail({});
    assert.deepEqual(Array.from(tail.subarray(12, 16)), [0, 0, 0, 0]);
  });

  it("on: the outline color reaches the shader tail", () => {
    const tail = packOutlineTail({ modelPrimitiveOutlines: true });
    assert.ok(Math.abs(tail[12] - 0.1) < 1e-6);
    assert.equal(tail[15], 1.0);
  });
});

const { resolveModelVectorAndOutlineBindings } = await importBundledTs(
  "Renderer/WebGPU/WebGPUModelVectorAndOutlineHelpers.ts",
);

describe("model primitive outlines: the outline storage buffer", () => {
  function resolveWith(outlineCoordinates) {
    const { device, created } = createRecordingDevice();
    const fallback = { label: "default outline" };
    const vec = { label: "default vector" };
    const primCache = {};
    const r = resolveModelVectorAndOutlineBindings(
      device,
      { defaultOutlineBuffer: fallback, defaultVectorDataBuffer: vec },
      {},
      primCache,
      { outlineCoordinates },
    );
    return { r, created, fallback };
  }

  it("off arm: a primitive without CPU outline coordinates gets the shared placeholder and no buffer is created", () => {
    const { r, created, fallback } = resolveWith(undefined);
    assert.equal(r.outlineBuffer, fallback);
    assert.equal(created.length, 0);
  });

  it("on arm: CPU outline coordinates are uploaded into their own storage buffer", () => {
    const { r, created } = resolveWith(new Float32Array(15));
    assert.equal(created.length, 1);
    assert.equal(r.outlineBuffer.label, "Model primitive outline coords");
  });
});

const WebGPUContextModule = await importBundledTs(
  "Renderer/WebGPU/WebGPUContext.ts",
);
const WebGPUContext =
  WebGPUContextModule.WebGPUContext ?? WebGPUContextModule.default;

// Defaults a WebGPU page that sets nothing reads on its context, with the
// value MAIN reads.
const CONTEXT_DEFAULTS = [
  ["forceSceneMRT", true],
  ["modelPrimitiveOutlines", false],
  ["postProcessSelectedPass", false],
];

describe("WebGPUContext switch defaults", () => {
  const ctx = new WebGPUContext({ width: 1, height: 1 }, {});
  for (const [name, value] of CONTEXT_DEFAULTS) {
    it(`${name} defaults to ${value}`, () => {
      assert.equal(ctx[name], value);
    });
  }
  it("a fresh context's outline switch keeps the load plan's CPU copy off", () => {
    const { plan } = runOutlineLoadPlan(
      Object.assign(makeFakeGlContext({}), {
        requiresVertexTypedArrayRetention:
          ctx.requiresVertexTypedArrayRetention,
        modelPrimitiveOutlines: ctx.modelPrimitiveOutlines,
      }),
    );
    const outlinePlan = plan.attributePlans[plan.attributePlans.length - 1];
    assert.equal(ctx.requiresVertexTypedArrayRetention, true);
    assert.equal(outlinePlan.loadTypedArray, false);
  });
});

const { sortGaussianSplatsForFrame } = await importBundledTs(
  "Renderer/WebGPU/WebGPUGaussianSplatDataAndSort.ts",
);

describe("splat sort: pick-only frames (enableGpuRadixSort)", () => {
  function runPickOnlyFrame(primitiveFlags) {
    const { device, writes } = createRecordingDevice();
    const count = 2048;
    const sortedIndexBuffer = { label: "sorted index" };
    const primitive = {
      _indexes: new Uint32Array(count),
      _indexesSortSequence: 4,
      _indexesDataGeneration: 1,
      ...primitiveFlags,
    };
    const cache = {
      splatCount: count,
      sortedIndexBuffer,
      providedIndexSource: null,
      providedIndexSequence: -1,
      providedIndexGeneration: -1,
      supersededSortUploads: 0,
      providedSortUploads: 0,
      gpuIndirectDrawArgsBuffer: null,
    };
    const identity = new Float64Array(16);
    sortGaussianSplatsForFrame(
      device,
      {},
      primitive,
      { passes: { pick: true, render: false } },
      cache,
      identity,
      identity,
      { x: 0, y: 0, z: 0 },
      { x: 0, y: 0, z: 0 },
      1.0,
    );
    return {
      cache,
      indexWrites: writes.filter((w) => w.buffer === sortedIndexBuffer),
    };
  }

  it("off arm: a resolved permutation is uploaded on a pick-only frame, as on every update", () => {
    const r = runPickOnlyFrame({});
    assert.equal(r.indexWrites.length, 1);
    assert.equal(r.cache.providedSortUploads, 1);
  });

  it("on arm: the GPU sort leaves a pick-only frame untouched", () => {
    const r = runPickOnlyFrame({ enableGpuRadixSort: true });
    assert.equal(r.indexWrites.length, 0);
    assert.equal(r.cache.providedSortUploads, 0);
  });
});

describe("post-process selected pass (postProcessSelectedPass)", () => {
  function runEnvironment(switchValue) {
    const ctx = new WebGPUContext({ width: 1, height: 1 }, {});
    if (switchValue !== undefined) {
      ctx.postProcessSelectedPass = switchValue;
    }
    const environmentState = {};
    const scene = {
      _frameState: { passes: { render: true } },
      _environmentState: environmentState,
      _globe: undefined,
      mode: 3,
      _globeTranslucencyState: { useDepthPlane: false },
      _useOIT: false,
      invertClassification: false,
      postProcessStages: {
        _stages: [
          {
            enabled: true,
            selected: [
              { pickId: { color: { red: 1, green: 0, blue: 0, alpha: 1 } } },
            ],
          },
        ],
      },
    };
    try {
      ctx.updateAndClearFramebuffers(scene, { framebuffer: undefined }, {});
    } catch {
      // The rest of the frame setup needs a device; the flag is set before it.
    }
    return environmentState;
  }

  it("off by default: a stage with a selection does not turn on the selected pass", () => {
    const env = runEnvironment(undefined);
    assert.equal(env.usePostProcess, true, "the frame setup reached the flag");
    assert.equal(env.usePostProcessSelected, false);
  });

  it("on: the same stage turns the selected pass on", () => {
    const env = runEnvironment(true);
    assert.equal(env.usePostProcessSelected, true);
  });
});

describe("ocean shore detail on WebGPU (enableOceanShoreDetail)", () => {
  function shoreLane(tileProvider) {
    const { device } = createRecordingDevice();
    const { allocator } = createRecordingAllocator();
    const host = makeGlobeHost();
    createCameraUniformBuffer(
      host,
      device,
      uniformStateStub,
      {},
      tileProvider,
      { encoding: {} },
      { context: { uniformAllocator: allocator } },
      { level: 3, x: 4, y: 5 },
    );
    return host._cameraUniformData[178];
  }

  it("off by default: the shore detail lane (undergroundControl.z) is zero", () => {
    assert.equal(shoreLane({}), 0);
  });

  it("on: the lane carries 1.0 so the wet-sand albedo follows the WebGL twin", () => {
    assert.equal(shoreLane({ enableOceanShoreDetail: true }), 1);
  });
});

const { readFileSync } = await import("node:fs");
const pathModule = (await import("node:path")).default;
const { bundle: bundleWithStubs } =
  await import("../../../../../Tools/visual-regression/lib/engine-stub-bundler.mjs");
const { engineSourceDir } = await import("./wave11SpecHarness.mjs");

async function loadSceneModule(file, append = "", extraReal = []) {
  const sceneDir = pathModule.join(engineSourceDir, "Scene");
  const src = readFileSync(pathModule.join(sceneDir, file), "utf8").replace(
    /\r\n/g,
    "\n",
  );
  return bundleWithStubs({
    path: pathModule.join(sceneDir, file),
    source: `${src}\n${append}\n`,
    real: ["SceneMode", ...extraReal],
    realDir: pathModule.join(engineSourceDir, "Core"),
    label: `neutral-switches-${file}`,
  });
}

function permissive() {
  return new Proxy(function () {}, {
    get: (...args) => (args[1] === Symbol.toPrimitive ? () => 0 : permissive()),
    apply: () => permissive(),
  });
}

// Scene-side switches: how a page that sets nothing constructs the owner, the
// property read, and the value MAIN's path needs.
const SCENE_SWITCH_DEFAULTS = [
  {
    file: "Globe.js",
    append:
      'import { Ellipsoid as EllipsoidForSpec } from "@cesium/core";\nexport { EllipsoidForSpec as Ellipsoid };',
    make: (ns) => new ns.default(ns.Ellipsoid.WGS84),
    property: "enableOceanShoreDetail",
    value: false,
  },
  {
    file: "GaussianSplatPrimitive.js",
    make: (ns) => new ns.default({ tileset: permissive() }),
    property: "enableGpuRadixSort",
    value: false,
  },
  {
    file: "GaussianSplatPrimitive.js",
    make: (ns) => new ns.default({ tileset: permissive() }),
    property: "mipSplattingCompensation",
    value: false,
  },
  {
    file: "GaussianSplatPrimitive.js",
    make: (ns) => new ns.default({ tileset: permissive() }),
    property: "perFrustumSplatUniforms",
    value: false,
  },
  {
    // SplitDirection.NONE: the split discard in the splat shaders never fires.
    file: "GaussianSplatPrimitive.js",
    real: ["SplitDirection"],
    make: (ns) => new ns.default({ tileset: permissive() }),
    property: "splitDirection",
    value: 0,
  },
];

describe("scene-side switch defaults", () => {
  for (const row of SCENE_SWITCH_DEFAULTS) {
    it(`${row.file}: ${row.property} defaults to ${row.value}`, async () => {
      const ns = await loadSceneModule(row.file, row.append, row.real);
      assert.equal(row.make(ns)[row.property], row.value);
    });
  }
});

const { resolveSplatDrawSwitches } = await importBundledTs(
  "Renderer/WebGPU/WebGPUGaussianSplatRenderer.ts",
);

describe("splat draw switches: Mip-Splatting compensation and per-frustum uniforms", () => {
  it("off by default: antialiased content gets no compensation on either backend, and WebGPU installs no frustum resolvers", async () => {
    const ns = await loadSceneModule(
      "GaussianSplatPrimitive.js",
      "export { splatAntialiasUniformValue };",
    );
    assert.equal(ns.splatAntialiasUniformValue({ _antialiased: true }), 0.0);
    assert.deepEqual(resolveSplatDrawSwitches({ _antialiased: true }), {
      antialiased: false,
      perFrustumUniforms: false,
    });
  });

  it("on: the content flag reaches u_antialiased and the WebGPU uniforms, and per-frustum resolvers are installed", async () => {
    const ns = await loadSceneModule(
      "GaussianSplatPrimitive.js",
      "export { splatAntialiasUniformValue };",
    );
    assert.equal(
      ns.splatAntialiasUniformValue({
        _antialiased: true,
        mipSplattingCompensation: true,
      }),
      1.0,
    );
    assert.equal(
      ns.splatAntialiasUniformValue({
        _antialiased: false,
        mipSplattingCompensation: true,
      }),
      0.0,
    );
    assert.deepEqual(
      resolveSplatDrawSwitches({
        _antialiased: true,
        mipSplattingCompensation: true,
        perFrustumSplatUniforms: true,
      }),
      { antialiased: true, perFrustumUniforms: true },
    );
  });
});

describe("delighter-retain: tileset wiring and the owner list", () => {
  async function loadInitState() {
    return loadSceneModule(
      "Cesium3DTilesetInitState.js",
      'export { isPhotogrammetryDelighterActive, registerDelightableTextureSource, setPhotogrammetryDelighterActive } from "./Model/TilesetPhotogrammetryDelighter.js";',
      ["TilesetPhotogrammetryDelighter"],
    );
  }

  it("a tileset constructed without delightPhotogrammetry activates no owner", async () => {
    const ns = await loadInitState();
    const tileset = { isDestroyed: () => false };
    try {
      ns.initializeCesium3DTilesetCoreState(tileset, {});
    } catch {
      // Later stubbed members may throw; the flag is read near the start.
    }
    assert.equal(tileset._delightPhotogrammetry, false);
    assert.equal(ns.isPhotogrammetryDelighterActive(), false);
  });

  it("delightPhotogrammetry: true activates the tileset as an owner, and a destroyed owner no longer counts", async () => {
    const ns = await loadInitState();
    let destroyed = false;
    const tileset = { isDestroyed: () => destroyed };
    try {
      ns.initializeCesium3DTilesetCoreState(tileset, {
        delightPhotogrammetry: true,
      });
    } catch {
      // As above.
    }
    assert.equal(tileset._delightPhotogrammetry, true);
    assert.equal(ns.isPhotogrammetryDelighterActive(), true);
    destroyed = true;
    assert.equal(ns.isPhotogrammetryDelighterActive(), false);
    ns.setPhotogrammetryDelighterActive(tileset, false);
  });
});

describe("scene-view: which view a frame renders from (_renderFromCurrentView)", () => {
  const STOP = new Error("stop after the view is chosen");

  async function chosenView(flag) {
    const ns = await loadSceneModule(
      "Scene.js",
      "export { render as renderForSpec };",
    );
    const defaultView = { name: "default" };
    const currentView = { name: "current" };
    const scene = {
      _frameState: {},
      _defaultView: defaultView,
      _view: currentView,
      updateFrameState() {
        throw STOP;
      },
    };
    if (flag !== undefined) {
      scene._renderFromCurrentView = flag;
    }
    assert.throws(() => ns.renderForSpec(scene), STOP);
    return scene._view.name;
  }

  it("off by default: every frame renders from the default view, as on MAIN", async () => {
    assert.equal(await chosenView(undefined), "default");
    assert.equal(await chosenView(false), "default");
  });

  it("on: the frame renders from the scene's current view", async () => {
    assert.equal(await chosenView(true), "current");
  });
});

const { syncSceneAttachmentDemandForFrame } = await importBundledTs(
  "Renderer/WebGPU/WebGPUSceneRendererEnsureResources.ts",
);

describe("scene-mrt: the scene framebuffer topology (forceSceneMRT)", () => {
  it("default (forceSceneMRT true): a scene with no G-buffer reader keeps the MRT topology, as on MAIN", () => {
    const ctx = new WebGPUContext({ width: 1, height: 1 }, {});
    for (let frame = 0; frame < 3; frame++) {
      assert.equal(
        syncSceneAttachmentDemandForFrame({}, ctx),
        false,
        `frame ${frame}: topology unchanged`,
      );
    }
  });

  it("on (forceSceneMRT false): the first frame leaves MRT for the single-target topology, then holds", () => {
    const ctx = new WebGPUContext({ width: 1, height: 1 }, {});
    ctx.forceSceneMRT = false;
    assert.equal(syncSceneAttachmentDemandForFrame({}, ctx), true);
    assert.equal(syncSceneAttachmentDemandForFrame({}, ctx), false);
    ctx.forceSceneMRT = true;
    assert.equal(syncSceneAttachmentDemandForFrame({}, ctx), true);
  });
});
