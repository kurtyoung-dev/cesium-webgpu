// @purpose Pin that the WebGL wood can be dealt again: after the camera has gone to another cell, after a reload of the same cell and after a static patch was marked dirty, the draw command binds buffers that are alive, and an earlier deal leaves nothing behind.
// @status ACTIVE
import assert from "node:assert/strict";
import test from "node:test";
import {
  ensureWave11HooksRegistered,
  importEngine,
} from "./wave11SpecHarness.mjs";
import { importCore, registerSlimCoreImports } from "./slimCoreImports.mjs";

ensureWave11HooksRegistered();
registerSlimCoreImports();

const { Cartesian3, Cartographic, WebGLConstants } = await importCore(
  "Cartesian3",
  "Cartographic",
  "WebGLConstants",
);
const { VegetationScatterCollection } = await importEngine(
  "Scene/VegetationScatterCollection.ts",
);
const FrameState = (await importEngine("Scene/FrameState.js")).default;

/** A WebGL context that knows which buffers are alive and refuses the others. */
function createContext() {
  const alive = new Set();
  const gl = {
    ...WebGLConstants,
    createBuffer() {
      const buffer = {};
      alive.add(buffer);
      return buffer;
    },
    deleteBuffer: (buffer) => alive.delete(buffer),
    bindBuffer(...[, buffer]) {
      assert.ok(buffer === null || alive.has(buffer), "binds a deleted buffer");
    },
    bufferData() {},
    vertexAttribPointer() {},
    enableVertexAttribArray() {},
    disableVertexAttribArray() {},
  };
  const context = {
    id: "spec",
    _gl: gl,
    _webgl2: true,
    _vertexAttribDivisors: [],
    instancedArrays: true,
    glVertexAttribDivisor() {},
    limits: { maximumVertexAttributes: 16 },
    getFeatureRenderer() {},
    shaderCache: { getShaderProgram: () => ({}) },
  };
  return { context, alive };
}

/** Draws one frame from 300 m above a place and binds what it has to draw. */
function drawFrame(wood, context, longitude, latitude) {
  const frameState = new FrameState(context);
  const down = Cartesian3.fromDegrees(longitude, latitude, 300.0);
  frameState.camera = {
    positionWC: down,
    directionWC: Cartesian3.negate(
      Cartesian3.normalize(down, new Cartesian3()),
      new Cartesian3(),
    ),
    positionCartographic: Cartographic.fromDegrees(longitude, latitude, 300.0),
  };
  frameState.commandList = [];
  assert.doesNotThrow(() => wood.update(frameState), "deals the trees");
  assert.equal(frameState.commandList.length, 1, "one draw command");
  const [command] = frameState.commandList;
  assert.ok(command.instanceCount > 0, "some trees");
  assert.doesNotThrow(() => {
    command.vertexArray._bind();
    command.vertexArray._unBind();
  }, "binds buffers that are alive");
  return command;
}

const AMAZON = [-60.0, -3.0];
const CONGO = [22.0, 0.5];
const streamed = () =>
  new VegetationScatterCollection({
    show: true,
    globalStreaming: true,
    elevationSampler: () => 100.0,
    maxInstances: 500,
  });

test("the streamed wood follows the camera from cell to cell", () => {
  const { context, alive } = createContext();
  const wood = streamed();
  const first = drawFrame(wood, context, ...AMAZON);
  const buffers = alive.size;
  const again = drawFrame(wood, context, ...AMAZON);
  assert.ok(
    again.vertexArray === first.vertexArray,
    "a second frame deals no trees",
  );
  for (const place of [CONGO, AMAZON, CONGO]) {
    const next = drawFrame(wood, context, ...place);
    assert.ok(next.vertexArray !== first.vertexArray, "another cell is dealt");
    assert.equal(
      alive.size,
      buffers,
      "an earlier deal leaves no buffer behind",
    );
  }
});

test("a wood that is marked dirty is dealt again where it stands", () => {
  for (const wood of [
    streamed(),
    new VegetationScatterCollection({ show: true, maxInstances: 500 }),
  ]) {
    const { context, alive } = createContext();
    let last = drawFrame(wood, context, ...AMAZON);
    const buffers = alive.size;
    for (let deal = 0; deal < 3; deal++) {
      wood.markDirty();
      const next = drawFrame(wood, context, ...AMAZON);
      assert.ok(next.vertexArray !== last.vertexArray, "dealt again");
      assert.equal(alive.size, buffers, "nothing is left behind");
      last = next;
    }
  }
});
