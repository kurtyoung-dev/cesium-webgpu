/**
 * Pure-Node behaviour spec for the draw order of a WebGPU label collection.
 *
 * WebGL draws a label's background billboards before its glyphs
 * (`LabelCollection.update` updates the background collection first), and
 * neither WebGPU draw writes depth, so command order alone decides which one
 * is on top. This spec bundles the real `WebGPULabelRenderer.js` source (a
 * fake context, device, feature-renderer registry and draw-command recorder
 * stand in for the GPU layer), runs `updateWebGPULabels`, and asserts the
 * order of the commands that reach the command list:
 *
 *   - render frame: the background commands come before the SDF glyph command;
 *   - pick frame: no SDF command, the background pick commands come first and
 *     the glyph billboards' pick commands after them;
 *   - a label collection without a background pushes the SDF command alone.
 *
 * Run: npm run test-model-webgpu
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { bundle } from "../../../../../Tools/visual-regression/lib/engine-stub-bundler.mjs";
import FeatureRendererKey from "../../../Source/Renderer/FeatureRendererKey.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ENGINE_SOURCE = resolve(HERE, "../../../Source");
const RENDERER_DIR = resolve(ENGINE_SOURCE, "Renderer/WebGPU");
const RENDERER_PATH = resolve(RENDERER_DIR, "WebGPULabelRenderer.js");

globalThis.GPUTextureUsage = globalThis.GPUTextureUsage ?? {
  TEXTURE_BINDING: 0x04,
  COPY_DST: 0x02,
};

const STUBS = {
  "./WebGPUDrawCommand.js": `
    export default class WebGPUDrawCommand {
      constructor(options) {
        Object.assign(this, options);
        this.isSDFCommand = true;
      }
    }`,
  "./WebGPUBuffer.js": `
    export default {
      createUniformBuffer: () => ({ buffer: {}, destroy() {} }),
    };`,
  "./WebGPUCollectionCameraUB.js": `
    export default class WebGPUCollectionCameraUB {
      bindUniformState() {}
      makeResolver() { return () => undefined; }
    }`,
  "./WebGPULogDepth.js": `
    export const isWebGPULogDepthActive = () => false;`,
  "../../Shaders/WebGPU/Collections/BillboardCollectionSDF.js": `
    export default "";`,
  "./WebGPUCollectionRendererBase.js": `
    export const beginCollectionFrame = () => {};
    export const endCollectionFrame = () => {};
    export const invalidatePipelinesOnSceneFormatChange = () => {};
    export const computeNoDepthTest = () => false;
    export const pipelineKeyWithDepthFlag = (defines, flag) =>
      defines * 2 + (flag ? 1 : 0);
    export const getOrCreateInstanceManager = () => ({ destroy() {} });
    export const syncInstancesAndConsume = (manager, options, consume) => {
      consume();
      return {
        buffer: { size: 1 },
        prevBuffer: undefined,
        visibleCount: options.length,
      };
    };
    export const validateInstanceSyncResult = () => true;
    export const validateInstancedDrawBuffer = (buffer, count) => count;
    export const makeDeviceShaderModuleCacheAccessor = () => () => ({
      _labelPrewarmed: false,
      prewarm() {},
      getOrCreate() { return {}; },
    });`,
};

let rendererNamespace;

async function loadRenderer() {
  if (rendererNamespace === undefined) {
    const source = readFileSync(RENDERER_PATH, "utf8").split("\r\n").join("\n");
    rendererNamespace = await bundle({
      path: RENDERER_PATH,
      source,
      real: [
        "Pass.js",
        "FeatureRendererKey.js",
        "WebGPUShaderDefines.ts",
        "SceneMode.js",
        "HeightReference.js",
        "SDFSettings.js",
        "VerticalOrigin.js",
      ],
      realDir: resolve(ENGINE_SOURCE, "Core"),
      stubSources: STUBS,
    });
  }
  return rendererNamespace;
}

function makeDevice() {
  return {
    createPipelineLayout: () => ({}),
    createRenderPipeline: () => ({ pipeline: true }),
    createBindGroupLayout: () => ({}),
    createBindGroup: () => ({}),
    createSampler: () => ({}),
    createTexture: () => ({ createView: () => ({}), destroy() {} }),
    queue: { writeBuffer() {}, writeTexture() {} },
  };
}

const IDENTITY = new Float64Array([
  1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
]);

function makeFrameState(passes, featureRenderer, mode) {
  return {
    mode,
    passes,
    pixelRatio: 1,
    taaEnabled: false,
    camera: { positionWC: { x: 1, y: 2, z: 3 } },
    context: {
      device: makeDevice(),
      canvas: { width: 100, height: 100 },
      uniformState: {
        view: IDENTITY,
        projection: IDENTITY,
        currentFrustum: { x: 1, y: 100 },
      },
      // Only the billboard key resolves to the billboard renderer, as in the real registry.
      getFeatureRenderer: (key) =>
        key === FeatureRendererKey.BILLBOARD_COLLECTION
          ? featureRenderer
          : undefined,
    },
  };
}

function makeCollections({ withBackground }) {
  const glyphCollection = {
    tag: "glyph",
    length: 1,
    _billboards: [{ show: true }],
    _billboardsToUpdate: [],
    _billboardsToUpdateIndex: 0,
    _createVertexArray: false,
    _boundingVolume: {},
    _consumeDirtyState() {},
  };
  const backgroundCollection = withBackground
    ? { tag: "background", length: 1 }
    : undefined;
  return {
    glyphCollection,
    labelCollection: {
      _glyphBillboardCollection: glyphCollection,
      _backgroundBillboardCollection: backgroundCollection,
      _commandOrdering: { sortLayer: 0, sortPriority: 0, materialSortId: 0 },
    },
  };
}

// The billboard feature renderer records the collection it was asked to draw
// as one command.
function makeBillboardRenderer() {
  return {
    update(collection, frameState, commandList) {
      commandList.push({
        order: frameState.passes.pick
          ? `${collection.tag}-pick`
          : `${collection.tag}-color`,
      });
    },
  };
}

async function runFrame(passes, options) {
  const { updateWebGPULabels } = await loadRenderer();
  const { labelCollection } = makeCollections(options);
  const mode = 3;
  const frameState = makeFrameState(passes, makeBillboardRenderer(), mode);
  const commandList = [];
  updateWebGPULabels(labelCollection, frameState, commandList);
  return commandList.map((command) =>
    command.isSDFCommand === true ? "sdf-glyphs" : command.order,
  );
}

test("render frame: background commands are listed before the SDF glyph command", async () => {
  const order = await runFrame(
    { render: true, pick: false },
    { withBackground: true },
  );
  assert.deepEqual(
    order,
    ["background-color", "sdf-glyphs"],
    `a label background must draw before its glyphs; got ${JSON.stringify(order)}`,
  );
});

test("pick frame: no SDF command; background pick commands precede the glyph pick commands", async () => {
  const order = await runFrame(
    { render: false, pick: true },
    { withBackground: true },
  );
  assert.deepEqual(
    order,
    ["background-pick", "glyph-pick"],
    `pick frame order changed; got ${JSON.stringify(order)}`,
  );
});

test("render frame without a background: the SDF command is the only command", async () => {
  const order = await runFrame(
    { render: true, pick: false },
    { withBackground: false },
  );
  assert.deepEqual(order, ["sdf-glyphs"]);
});

test("pick frame without a background: only the glyph pick commands", async () => {
  const order = await runFrame(
    { render: false, pick: true },
    { withBackground: false },
  );
  assert.deepEqual(order, ["glyph-pick"]);
});
