/**
 * Pure-Node behaviour spec: a Primitive built from PolylineGeometry is pickable
 * on WebGPU, per instance, and draws each instance in its own colour.
 *
 * The real `WebGPUPrimitiveCommands.ts` command builders run under a recording
 * fake device (engine-stub-bundler). Kept real: Core, the bind-group layout
 * helpers, the primitive shader table and its vertex layouts, the polyline pick
 * companion, log-depth state, shader defines, the render-state translation and
 * the frozen enums. Stubbed with recorders: WebGPUBuffer (keeps the uploaded
 * vertex data), WebGPUDrawCommand (keeps its options), the shader preprocessor
 * and the shader module (keep the source and defines they were given).
 *
 * The class: an entity batch is one Primitive whose instances are combined
 * into one geometry, every vertex carrying the `batchId` of its instance. Every
 * per-instance value a polyline command reads must resolve through that id,
 * and every colour command of a pickable polyline Primitive needs a pick
 * command at the same index (the pick pass swaps `pickCommands[j]` for
 * `colorCommands[j]`). `CASES` enumerates the command families and geometry
 * shapes; one loop asserts each of them.
 *
 * Run:
 * npm run test-model-webgpu
 * node --test packages/engine/Specs/Renderer/WebGPU/WebGPUPolylinePrimitivePickSpec.mjs
 */
import { Cartesian3, Cartesian4, Matrix3, Matrix4 } from "@cesium/core";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { bundle } from "../../../../../Tools/visual-regression/lib/engine-stub-bundler.mjs";
import { installWebGPUTestConstants } from "./installWebGPUTestConstants.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ENGINE_SOURCE = resolve(HERE, "../../../Source");
const CORE_DIR = resolve(ENGINE_SOURCE, "Core");
const COMMANDS_PATH = resolve(
  ENGINE_SOURCE,
  "Renderer/WebGPU/WebGPUPrimitiveCommands.ts",
);
const SHADERS_PATH = resolve(
  ENGINE_SOURCE,
  "Renderer/WebGPU/WebGPUPrimitiveShaders.js",
);
const HELPERS_PATH = resolve(ENGINE_SOURCE, "Scene/PrimitiveCommandHelpers.js");

const REAL = [
  "defined",
  "WebGPUBindGroupLayoutHelpers",
  "WebGPUPrimitiveShaders",
  "WebGPUPrimitivePolylinePick",
  // Shader modules, layouts and pipelines are built through the per-device
  // primitive pipeline cache, which calls the device on a miss; its key reads
  // each colour target, so the scene-framebuffer target builder is real too.
  "WebGPUPrimitivePipelineCache",
  "WebGPUSceneFBTargetHelpers",
  "WebGPULogDepth",
  "WebGPUShaderDefines",
  "WebGPUDepthConfig",
  "WebGPUDeviceInvalidationBus",
  "RenderStateToPipelineVariant",
  "Pass",
  "SceneMode",
  "ShadowMode",
];

const STUBS = {
  "./WebGPUBuffer.js": [
    "const make = (kind) => (device, data, label) => ({ kind, label, data: data.slice(), destroyed: false, destroy() { this.destroyed = true; } });",
    "export default { createVertexBuffer: make('vertex'), createIndexBuffer: make('index') };",
  ].join("\n"),
  "./WebGPUDrawCommand.js": [
    "export default class WebGPUDrawCommand {",
    "  constructor(options) { Object.assign(this, options); this.options = options; this.isWebGPUDrawCommand = true; }",
    "}",
  ].join("\n"),
  "./WebGPUShaderPreprocessor.js": [
    "export function expandIncludes(code) { return code; }",
    "export function preprocess(code, defines) { return { code, defines }; }",
  ].join("\n"),
  "./WebGPUShaderModule.js":
    "export default { create(options) { return { module: { source: options.code, label: options.label } }; } };",
};

async function readLF(path) {
  return (await readFile(path, "utf8")).split("\r\n").join("\n");
}

async function loadCommands({ mutate, label } = {}) {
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
    mutate,
    label,
    preseed: [SHADERS_PATH],
    stubSources: STUBS,
  });
}

/**
 * The real per-frame Primitive update (`updateAndQueueCommands`), with Core,
 * the feature-renderer keys and the scene enums real; it reaches the command
 * module only through the feature renderer the frame state's context returns.
 */
async function loadHelpers() {
  return bundle({
    path: HELPERS_PATH,
    source: await readLF(HELPERS_PATH),
    real: ["defined", "FeatureRendererKey", "SceneMode", "ShadowMode"],
    realDir: CORE_DIR,
  });
}

/** A fake device that records what the real code builds and uploads. */
function recordingDevice() {
  const record = { pipelines: [], writes: [], bindGroups: [] };
  const device = {
    createBindGroupLayout: (d) => ({ label: d.label, entries: d.entries }),
    createBindGroup(d) {
      const group = { label: d.label, layout: d.layout, entries: d.entries };
      record.bindGroups.push(group);
      return group;
    },
    createBuffer: (d) => ({ label: d.label, size: d.size }),
    createSampler: () => ({}),
    createPipelineLayout: (d) => ({ bindGroupLayouts: d.bindGroupLayouts }),
    createRenderPipeline(d) {
      const pipeline = { descriptor: d, label: d.label };
      record.pipelines.push(pipeline);
      return pipeline;
    },
    createShaderModule: (d) => ({ label: d.label }),
    createTexture: (d) => ({
      label: d.label,
      createView: () => ({}),
      destroy() {},
    }),
    queue: {
      writeBuffer(buffer, bufferOffset, data, dataOffset = 0, size) {
        const bytes =
          data instanceof ArrayBuffer
            ? data
            : data.buffer.slice(
                data.byteOffset,
                data.byteOffset + data.byteLength,
              );
        const length = size ?? bytes.byteLength - dataOffset;
        record.writes.push({
          buffer,
          bufferOffset,
          floats: new Float32Array(
            bytes.slice(dataOffset, dataOffset + length),
          ),
        });
      },
      writeTexture() {},
    },
  };
  return { device, record };
}

// Two pick ids and two instance colours, distinct in every channel so a vertex
// that takes the wrong instance's value cannot match by accident.
const PICK_IDS = [
  { color: { red: 1 / 255, green: 0, blue: 0, alpha: 0 } },
  { color: { red: 2 / 255, green: 0, blue: 0, alpha: 0 } },
];
const INSTANCE_COLORS = [
  [1.0, 0.0, 0.0, 1.0],
  [0.0, 0.0, 1.0, 1.0],
];

/**
 * A polyline geometry of `instanceIds.length` vertices in the shape the
 * Primitive pipeline produces: RTE positions, previous and next positions,
 * expandAndWidth, projected 2D positions, a per-vertex `batchId`, and `st`
 * for the material family.
 */
function polylineGeometry(instanceIds, { st }) {
  const n = instanceIds.length;
  const vec3 = (seed) => {
    const values = new Float32Array(n * 3);
    for (let i = 0; i < values.length; i++) {
      values[i] = seed + i;
    }
    return { values, componentsPerAttribute: 3 };
  };
  const pairs = (valueAt) => {
    const values = new Float32Array(n * 2);
    for (let i = 0; i < values.length; i++) {
      values[i] = valueAt(i);
    }
    return { values, componentsPerAttribute: 2 };
  };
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
  const indices = [];
  for (let v = 0; v + 2 < n; v += 3) {
    indices.push(v, v + 1, v + 2);
  }
  return {
    attributes,
    indices: new Uint16Array(indices),
    primitiveType: 4,
  };
}

function primitiveWith(geometries, { allowPicking = true } = {}) {
  return {
    _webgpuGeometryData: geometries,
    modelMatrix: Matrix4.clone(Matrix4.IDENTITY),
    _numberOfInstances: 2,
    _allowPicking: allowPicking,
    _pickIds: allowPicking ? PICK_IDS : [],
    _batchTableAttributeIndices: { color: 0 },
    _batchTable: {
      // The batch table holds colours as unsigned bytes, as
      // ColorGeometryInstanceAttribute stores them.
      getBatchedAttribute(instance, attributeIndex) {
        assert.equal(attributeIndex, 0);
        const c = INSTANCE_COLORS[instance];
        return new Cartesian4(c[0] * 255, c[1] * 255, c[2] * 255, c[3] * 255);
      },
    },
  };
}

function frameStateFor(device, { pickLog = false } = {}) {
  const uniformState = {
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
  };
  const context = {
    device,
    uniformState,
    drawingBufferWidth: 800,
    drawingBufferHeight: 600,
    scenePipelineFormat: "rgba16float",
    pickPipelineFormat: "rgba8unorm",
    _scenePipelineFormatGeneration: 0,
    _pickLogDepthWriteEnabled: pickLog,
  };
  return {
    context,
    camera: { positionWC: new Cartesian3(7.0e6, 0.0, 0.0) },
    mode: 3,
    useLogDepth: pickLog,
  };
}

const COLOR_FAMILY = {
  name: "PolylineColorAppearance",
  st: false,
  colorOffset: 20,
  build(ns, primitive, frameState, color, pick) {
    ns.createWebGPUCommands(
      primitive,
      { renderState: undefined },
      undefined,
      false,
      false,
      color,
      pick,
      frameState,
    );
  },
};
const MATERIAL_FAMILY = {
  name: "PolylineMaterialAppearance (PolylineDash)",
  st: true,
  colorOffset: undefined,
  build(ns, primitive, frameState, color, pick) {
    ns.createWebGPUMaterialCommands(
      primitive,
      { renderState: undefined },
      { type: "PolylineDash", uniforms: {} },
      false,
      false,
      color,
      pick,
      frameState,
    );
  },
};

// The class table: both command families, over one combined geometry holding
// both instances and over one geometry per instance.
const CASES = [
  { family: COLOR_FAMILY, shape: "combined", geometries: [[0, 0, 0, 1, 1, 1]] },
  {
    family: COLOR_FAMILY,
    shape: "per-instance",
    geometries: [
      [0, 0, 0],
      [1, 1, 1],
    ],
  },
  {
    family: MATERIAL_FAMILY,
    shape: "combined",
    geometries: [[0, 0, 0, 1, 1, 1]],
  },
  {
    family: MATERIAL_FAMILY,
    shape: "per-instance",
    geometries: [
      [0, 0, 0],
      [1, 1, 1],
    ],
  },
];

function run(ns, testCase, options = {}) {
  const { device, record } = recordingDevice();
  const frameState = frameStateFor(device, options);
  const geometries = testCase.geometries.map((ids) =>
    polylineGeometry(ids, { st: testCase.family.st }),
  );
  const primitive = primitiveWith(geometries, options);
  const colorCommands = [];
  const pickCommands = [];
  testCase.family.build(ns, primitive, frameState, colorCommands, pickCommands);
  return {
    record,
    frameState,
    primitive,
    geometries,
    colorCommands,
    pickCommands,
  };
}

const PICK_FLOATS_PER_VERTEX = 42;

function assertPickIdentity(result, testCase) {
  const { colorCommands, pickCommands, geometries, frameState } = result;
  assert.ok(colorCommands.length > 0, "the family must build colour commands");
  assert.equal(
    pickCommands.length,
    colorCommands.length,
    "every colour command of a pickable polyline Primitive needs a pick command at the same index",
  );
  for (let j = 0; j < pickCommands.length; j++) {
    const pick = pickCommands[j];
    const color = colorCommands[j];
    assert.equal(
      pick._isPickCommand,
      true,
      "the pick pass admits only marked pick commands",
    );
    assert.equal(
      pick._isPolylineAppearance,
      true,
      "the pick update must take the polyline camera layout",
    );
    assert.equal(
      pick.indexBuffer,
      color.indexBuffer,
      "the pick draw covers the colour draw's triangles",
    );
    assert.equal(pick.indexCount, color.indexCount);
    assert.equal(pick.pass, color.pass);

    const descriptor = pick.pipeline.descriptor;
    assert.deepEqual(
      descriptor.fragment.targets,
      [{ format: frameState.context.pickPipelineFormat }],
      "the pick pipeline writes the single pick target, unblended",
    );
    assert.equal(descriptor.depthStencil.depthWriteEnabled, true);
    assert.equal(descriptor.primitive.topology, "triangle-list");
    assert.equal(
      descriptor.vertex.buffers[0].arrayStride,
      PICK_FLOATS_PER_VERTEX * 4,
    );

    // The pick colour of every vertex is its own instance's pick id.
    const ids = geometries[j].attributes.batchId.values;
    const data = pick.vertexBuffer.data;
    assert.equal(data.length, ids.length * PICK_FLOATS_PER_VERTEX);
    for (let v = 0; v < ids.length; v++) {
      const expected = PICK_IDS[ids[v]].color;
      const at = v * PICK_FLOATS_PER_VERTEX + 20;
      assert.deepEqual(
        Array.from(data.subarray(at, at + 4)),
        Array.from(
          new Float32Array([
            expected.red,
            expected.green,
            expected.blue,
            expected.alpha,
          ]),
        ),
        `${testCase.family.name} ${testCase.shape}: vertex ${v} (instance ${ids[v]}) carries the wrong pick colour`,
      );
      // The ribbon inputs are the geometry's own: position high at float 0,
      // expandAndWidth at 18, projected position at 24.
      assert.equal(
        data[v * PICK_FLOATS_PER_VERTEX],
        geometries[j].attributes.position3DHigh.values[v * 3],
      );
      assert.equal(
        data[v * PICK_FLOATS_PER_VERTEX + 18],
        geometries[j].attributes.expandAndWidth.values[v * 2],
      );
      assert.equal(
        data[v * PICK_FLOATS_PER_VERTEX + 24],
        geometries[j].attributes.position2DHigh.values[v * 3],
      );
    }
  }
}

test("every polyline family and geometry shape gets per-instance pick commands", async () => {
  const ns = await loadCommands();
  for (const testCase of CASES) {
    const result = run(ns, testCase);
    assertPickIdentity(result, testCase);
  }
});

test("a combined colour-appearance geometry draws each instance in its own colour", async () => {
  const ns = await loadCommands();
  for (const testCase of CASES.filter((c) => c.family === COLOR_FAMILY)) {
    const { colorCommands, geometries } = run(ns, testCase);
    for (let j = 0; j < colorCommands.length; j++) {
      const data = colorCommands[j].vertexBuffer.data;
      const ids = geometries[j].attributes.batchId.values;
      for (let v = 0; v < ids.length; v++) {
        const at = v * PICK_FLOATS_PER_VERTEX + COLOR_FAMILY.colorOffset;
        assert.deepEqual(
          Array.from(data.subarray(at, at + 4)),
          INSTANCE_COLORS[ids[v]],
          `${testCase.shape}: vertex ${v} of instance ${ids[v]} draws in the wrong colour`,
        );
      }
    }
  }
});

test("the per-frame pick update writes the polyline camera block the colour draw gets", async () => {
  const ns = await loadCommands();
  for (const testCase of CASES) {
    const { record, frameState, primitive, colorCommands, pickCommands } = run(
      ns,
      testCase,
    );
    assert.equal(
      pickCommands.length,
      colorCommands.length,
      `${testCase.family.name}: no pick command to update`,
    );
    record.writes.length = 0;
    ns.updateWebGPUCommandUniforms(
      colorCommands[0],
      frameState,
      primitive.modelMatrix,
    );
    ns.updateWebGPUPickCommandUniforms(
      pickCommands[0],
      frameState,
      primitive.modelMatrix,
    );
    const colorWrite = record.writes.find(
      (w) => w.buffer === colorCommands[0]._webgpuCameraBuffer,
    );
    const pickWrite = record.writes.find(
      (w) => w.buffer === pickCommands[0]._webgpuCameraBuffer,
    );
    assert.ok(
      colorWrite && pickWrite,
      `${testCase.family.name}: both camera blocks must be written`,
    );
    assert.notEqual(
      pickCommands[0]._webgpuCameraBuffer,
      colorCommands[0]._webgpuCameraBuffer,
    );
    assert.equal(
      pickWrite.floats.length,
      128,
      "the polyline camera block is 512 bytes",
    );
    assert.deepEqual(
      Array.from(pickWrite.floats),
      Array.from(colorWrite.floats),
      `${testCase.family.name}: the pick ribbon must be expanded with the same projection and viewport as the colour ribbon`,
    );
  }
});

test("the per-frame pick update of PrimitiveCommandHelpers rewrites the pick camera block after a camera change, as the colour block", async () => {
  const ns = await loadCommands();
  const helpers = await loadHelpers();
  for (const testCase of CASES) {
    const { record, frameState, primitive, colorCommands, pickCommands } = run(
      ns,
      testCase,
    );
    // What the update reads besides the commands. The feature renderer has
    // the command module's functions under the keys WebGPUFeatureRenderers
    // registers them with.
    Object.assign(primitive, {
      allowPicking: true,
      shadows: 0,
      appearance: {},
      _modelMatrix: Matrix4.clone(primitive.modelMatrix),
      _boundingSpheres: [],
      _boundingSphereWC: [],
    });
    frameState.passes = { render: false, pick: true };
    frameState.commandList = [];
    frameState.scene3DOnly = true;
    frameState.context.getFeatureRenderer = () => ({
      updateCommandUniforms: ns.updateWebGPUCommandUniforms,
      updateMaterialCommandUniforms: ns.updateWebGPUMaterialCommandUniforms,
      updatePickCommandUniforms: ns.updateWebGPUPickCommandUniforms,
    });
    const frame = () => {
      record.writes.length = 0;
      frameState.commandList.length = 0;
      helpers.updateAndQueueCommands(
        primitive,
        frameState,
        colorCommands,
        pickCommands,
        primitive.modelMatrix,
        true,
        false,
        false,
      );
      const block = (command) =>
        record.writes.findLast((w) => w.buffer === command._webgpuCameraBuffer)
          ?.floats;
      return {
        color: colorCommands.map(block),
        pick: pickCommands.map(block),
        queued: frameState.commandList.slice(),
      };
    };

    const first = frame();
    // The camera turns and moves: the view's rotation and the eye position
    // are what the relative-to-eye blocks carry.
    frameState.context.uniformState.view = Matrix4.fromRotationTranslation(
      Matrix3.fromRotationZ(0.3),
      new Cartesian3(150.0, -75.0, 30.0),
    );
    frameState.camera.positionWC = new Cartesian3(6.9e6, 2.5e5, 1.0e5);
    const moved = frame();
    const label = `${testCase.family.name} ${testCase.shape}`;
    for (let j = 0; j < pickCommands.length; j++) {
      assert.ok(
        moved.pick[j],
        `${label}: the per-frame pick update rewrites pick command ${j}'s camera block`,
      );
      assert.notDeepEqual(
        Array.from(moved.pick[j]),
        Array.from(first.pick[j] ?? []),
        `${label}: the camera change reaches pick command ${j}`,
      );
      assert.deepEqual(
        Array.from(moved.pick[j]),
        Array.from(moved.color[j]),
        `${label}: pick command ${j} is expanded with the colour command's camera`,
      );
      assert.equal(
        moved.queued[j],
        pickCommands[j],
        `${label}: the pick pass queues pick command ${j} in place of its colour command`,
      );
    }
  }
});

test("the pick pipeline runs the colour ribbon shader with the pick fleet's log depth", async () => {
  const ns = await loadCommands();
  for (const pickLog of [false, true]) {
    const { colorCommands, pickCommands } = run(ns, CASES[0], { pickLog });
    assert.equal(
      pickCommands.length,
      colorCommands.length,
      "no pick command was built",
    );
    const pickModule = pickCommands[0].pipeline.descriptor.vertex.module;
    const colorModule = colorCommands[0].pipeline.descriptor.vertex.module;
    assert.equal(
      pickModule.source.code,
      colorModule.source.code,
      "the pick draw must expand the same ribbon as the colour draw",
    );
    assert.equal(
      pickModule.source.defines !== 0,
      pickLog,
      "LOG_DEPTH follows the pick fleet",
    );
  }
  // A material polyline is picked through the same colour ribbon shader, not
  // through its material shader.
  const colorRun = run(ns, CASES[0]);
  const materialRun = run(ns, CASES[2]);
  assert.equal(
    materialRun.pickCommands.length,
    materialRun.colorCommands.length,
  );
  assert.equal(
    materialRun.pickCommands[0].pipeline.descriptor.vertex.module.source.code,
    colorRun.colorCommands[0].pipeline.descriptor.vertex.module.source.code,
  );
  assert.notEqual(
    materialRun.colorCommands[0].pipeline.descriptor.vertex.module.source.code,
    colorRun.colorCommands[0].pipeline.descriptor.vertex.module.source.code,
    "the fixture must give the material family its own colour shader",
  );
});

test("negative control: a Primitive that does not allow picking gets no pick commands", async () => {
  const ns = await loadCommands();
  for (const testCase of CASES) {
    const { colorCommands, pickCommands } = run(ns, testCase, {
      allowPicking: false,
    });
    assert.ok(colorCommands.length > 0);
    assert.equal(pickCommands.length, 0);
  }
});
