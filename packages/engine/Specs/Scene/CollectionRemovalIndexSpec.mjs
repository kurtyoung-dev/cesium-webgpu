/**
 * Behaviour spec: after a removal, every collection that removes through a
 * stored slot index gives each survivor the index of its new slot, so the next
 * removal removes the element asked for and no other.
 *
 * THE CLASS. These collections remove an element by writing `undefined` into
 * `this._<elements>[element._index]` and compact the array lazily (on
 * `length`, `get` or `update`). The compaction must write each survivor's new
 * position back onto that survivor. `CloudCollection`'s compaction
 * (`removeClouds` in `Scene/CloudCollectionHelpers.js`) wrote it onto the
 * array instead, so after one removal every cloud past the removed one kept
 * its old index: the WebGL vertex writers put it one slot too far, and the
 * next `remove` cleared the wrong slot.
 *
 * The class is wider than that shape: every loop in the engine that writes a
 * running slot index onto each element left after a removal. Ten loops do:
 * - five lazy compactions of collections that remove through `_index` (clouds,
 *   billboards, point primitives, polylines, post-process stages);
 * - the WebGPU post-process stage compaction in
 *   `updateWebGPUPostProcessStages`: on a WebGPU frame
 *   `PostProcessStageCollection.update` hands off to that feature renderer
 *   before its own `removeStages`, so the WebGPU one is the compaction that runs;
 * - two remove-then-shift loops that write `index` (`ClippingPlaneCollection`,
 *   whose planes pass that index to the collection's change callback to mark
 *   their texel dirty, and `VoxelBoundsCollection`);
 * - the `ImageryLayerCollection` pass that writes `_layerIndex` after every
 *   add, remove, raise and lower;
 * - the `ClippingPolygonCollection` pass that writes each entry's `bufferIndex`
 *   after its backing buffer drops hidden polygons, which the next removal
 *   reads to hide that entry's own buffer polygon.
 *
 * COLLECTIONS is the table of the first nine. One loop runs, for each row, the
 * real `add` and `remove` and the step that compacts (the public `length` read,
 * or the frame's `update` for the WebGPU row), and asserts each survivor's
 * index against its slot before any later read could re-index, then which
 * elements remain; for clipping planes it also edits each survivor and checks
 * the slot its change callback reports. The polygon collection's `bufferIndex`
 * names a slot of its buffer, which equals the list slot only right after that
 * buffer drops its hidden polygons, so group B checks it on its own: after a
 * removal and a growth that drops the hidden polygon, every entry's
 * `bufferIndex` names its own shown buffer polygon, and the next removal hides
 * that one.
 *
 * Run: node --test packages/engine/Specs/Scene/CollectionRemovalIndexSpec.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { transformEngineTypeScript } from "../../../../Tools/visual-regression/lib/engine-ts-transform.mjs";
import { enableEngineTsResolution } from "../../../../Tools/visual-regression/lib/engine-ts-resolver.mjs";

const SOURCE = new URL("../../Source/", import.meta.url);
const href = (relative) => new URL(relative, SOURCE).href;

// The unbuilt engine graph needs what Node does not provide: the package entry
// a few Scene modules import by name, the generated shader modules (empty
// strings; nothing here compiles a shader) and engine TypeScript.
const ENGINE_ENTRY = [
  `export { default as destroyObject } from ${JSON.stringify(href("../../core/Source/destroyObject.js"))};`,
  `export { default as Check } from ${JSON.stringify(href("../../core/Source/Check.js"))};`,
  `export { default as MetadataComponentType } from ${JSON.stringify(href("Scene/MetadataComponentType.js"))};`,
].join("\n");
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@cesium/engine") {
      return {
        url: `data:text/javascript,${encodeURIComponent(ENGINE_ENTRY)}`,
        shortCircuit: true,
      };
    }
    if (
      specifier.endsWith(".js") &&
      typeof context.parentURL === "string" &&
      context.parentURL.startsWith("file:")
    ) {
      const target = new URL(specifier, context.parentURL);
      if (
        target.pathname.includes("/Source/Shaders/") &&
        !fs.existsSync(target)
      ) {
        return {
          url: "data:text/javascript,export%20default%20%22%22%3B",
          shortCircuit: true,
        };
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("file:") && url.endsWith(".ts")) {
      const file = fileURLToPath(url);
      return {
        format: "module",
        source: transformEngineTypeScript(fs.readFileSync(file, "utf8"), file),
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});
enableEngineTsResolution();

const load = async (relative) => (await import(href(relative))).default;

const { Cartesian3 } = await import("@cesium/core");
const position = (i) => new Cartesian3(1000 + i, 2000, 3000);

// The stage a post-process row adds: a minimal real stage.
const addStage = (collection, i, { PostProcessStage }) =>
  collection.add(
    new PostProcessStage({
      name: `removal-index-stage-${i}`,
      fragmentShader: "void main() {}",
    }),
  );

// The plane a clipping or voxel-bounds row adds: each at its own distance, so
// the collections' equality search finds the one asked for.
const addPlane = (collection, i, { ClippingPlane }) => {
  const plane = new ClippingPlane(Cartesian3.UNIT_X, i);
  collection.add(plane);
  return plane;
};
const loadClippingPlane = async () => ({
  ClippingPlane: await load("Scene/ClippingPlane.js"),
});

// Each row: how to build the collection, add its i-th element, read the array
// the collection removes from, the name of the slot index on an element (when
// it is not `_index`) and, where it is not the public `length` read, the step
// that compacts that array.
const COLLECTIONS = [
  {
    name: "CloudCollection",
    module: "Scene/CloudCollection.js",
    add: (collection, i) => collection.add({ position: position(i) }),
    slots: (collection) => collection._clouds,
  },
  {
    name: "BillboardCollection",
    module: "Scene/BillboardCollection.js",
    add: (collection, i) => collection.add({ position: position(i) }),
    slots: (collection) => collection._billboards,
  },
  {
    name: "PointPrimitiveCollection",
    module: "Scene/PointPrimitiveCollection.js",
    add: (collection, i) => collection.add({ position: position(i) }),
    slots: (collection) => collection._pointPrimitives,
  },
  {
    name: "PolylineCollection",
    module: "Scene/PolylineCollection.js",
    add: (collection, i) =>
      collection.add({
        positions: [position(i), position(i + 0.5)],
        // A material of its own keeps the default Color material, whose uniform
        // typing reads DOM image classes, out of a Node run; removal only
        // destroys it.
        material: { destroy() {} },
      }),
    slots: (collection) => collection._polylines,
  },
  {
    name: "PostProcessStageCollection",
    module: "Scene/PostProcessStageCollection.js",
    setup: async () => ({
      PostProcessStage: await load("Scene/PostProcessStage.js"),
    }),
    add: addStage,
    slots: (collection) => collection._stages,
  },
  {
    name: "PostProcessStageCollection on a WebGPU frame",
    module: "Scene/PostProcessStageCollection.js",
    setup: async () => {
      const FeatureRendererKey = await load("Renderer/FeatureRendererKey.js");
      const { updateWebGPUPostProcessStages } = await import(
        href("Renderer/WebGPU/WebGPUPostProcessStageCollection.ts")
      );
      // The feature renderer a WebGPU context registers for the collection.
      const featureRenderer = { update: updateWebGPUPostProcessStages };
      return {
        PostProcessStage: await load("Scene/PostProcessStage.js"),
        context: {
          getFeatureRenderer: (key) =>
            key === FeatureRendererKey.POST_PROCESS_COLLECTION
              ? featureRenderer
              : undefined,
        },
      };
    },
    add: addStage,
    slots: (collection) => collection._stages,
    compact: (collection, { context }) => {
      collection.update(context, false, false);
      assert.equal(
        collection._webgpuCache?.initialized,
        true,
        "the frame's update ran the WebGPU feature renderer",
      );
    },
  },
  {
    name: "ClippingPlaneCollection",
    module: "Scene/ClippingPlaneCollection.js",
    setup: loadClippingPlane,
    add: addPlane,
    slots: (collection) => collection._planes,
    indexKey: "index",
    // An edit of a survivor reports its slot through the change callback the
    // collection gave it, and that slot is the texel the next update rewrites.
    edit: (collection, plane, slot) => {
      const collectionCallback = plane.onChangeCallback;
      const reported = [];
      plane.onChangeCallback = (index) => {
        reported.push(index);
        collectionCallback(index);
      };
      plane.distance = plane.distance + 0.25;
      plane.onChangeCallback = collectionCallback;
      assert.deepEqual(
        reported,
        [slot],
        `ClippingPlaneCollection: an edit of the plane at slot ${slot} reports slot ${reported}`,
      );
      assert.equal(
        collection._dirtyIndex,
        slot,
        `ClippingPlaneCollection: an edit of the plane at slot ${slot} dirties texel ${collection._dirtyIndex}`,
      );
    },
  },
  {
    name: "VoxelBoundsCollection",
    module: "Scene/VoxelBoundsCollection.js",
    setup: loadClippingPlane,
    add: addPlane,
    slots: (collection) => collection._planes,
    indexKey: "index",
  },
  {
    name: "ImageryLayerCollection",
    module: "Scene/ImageryLayerCollection.js",
    setup: async () => ({ ImageryLayer: await load("Scene/ImageryLayer.js") }),
    add: (collection, i, { ImageryLayer }) => {
      // A layer with no provider (the collection only orders layers), added at
      // its own position.
      const layer = new ImageryLayer(undefined);
      collection.add(layer, i);
      return layer;
    },
    slots: (collection) => collection._layers,
    indexKey: "_layerIndex",
  },
];

/** The step that compacts a row's array: its own, or the public `length` read. */
function compact(row, collection, extra) {
  if (row.compact) {
    row.compact(collection, extra);
  } else {
    assert.equal(typeof collection.length, "number");
  }
}

const ELEMENTS = 6;

/** Builds a row's collection with ELEMENTS elements, in the order added. */
async function filled(row) {
  const Collection = await load(row.module);
  const extra = row.setup ? await row.setup() : {};
  const collection = new Collection();
  const added = [];
  for (let i = 0; i < ELEMENTS; i++) {
    added.push(row.add(collection, i, extra));
  }
  return { collection, added, extra };
}

/** The slot index each survivor carries, against its position. */
function assertSlotsMatch(row, collection, when) {
  const key = row.indexKey ?? "_index";
  const slots = row.slots(collection);
  slots.forEach((element, position) => {
    assert.equal(
      element[key],
      position,
      `${row.name}: ${when}: the element at slot ${position} carries index ${element[key]}`,
    );
  });
}

/**
 * Removes `element`, runs the row's compaction, and checks the array shrank
 * and each survivor's index, all before the public `length` read, which on a
 * post-process collection would run `removeStages` and re-index once more.
 */
function removeAndCompact(row, { collection, extra }, element, when) {
  const expectedLength = row.slots(collection).length - 1;
  assert.equal(collection.remove(element), true);
  compact(row, collection, extra);
  // The slot array itself, read without a call that could compact it again.
  assert.equal(
    row.slots(collection).length,
    expectedLength,
    `${row.name}: the compaction under test ran`,
  );
  assertSlotsMatch(row, collection, when);
  assert.equal(collection.length, expectedLength);
}

for (const row of COLLECTIONS) {
  test(`I - ${row.name}: after each removal every survivor's index is its slot`, async () => {
    const built = await filled(row);
    const { collection, added } = built;
    assertSlotsMatch(row, collection, "before any removal");
    // A removal, then the step that compacts the array.
    removeAndCompact(row, built, added[1], "after one removal");
    removeAndCompact(row, built, added[4], "after two removals");
    assert.equal(collection.length, ELEMENTS - 2);
    assertSlotsMatch(row, collection, "after the public length read");
  });

  test(`R - ${row.name}: a second removal removes the element asked for and no other`, async () => {
    const built = await filled(row);
    const { collection, added } = built;
    removeAndCompact(row, built, added[1], "after one removal");
    // The element now at slot 2 is the fourth one added.
    removeAndCompact(row, built, added[3], "after two removals");
    assert.deepEqual(
      row.slots(collection).map((element) => added.indexOf(element)),
      [0, 2, 4, 5],
      `${row.name}: the elements left after removing the second and the fourth`,
    );
    assert.equal(collection.contains(added[3]), false);
    for (const kept of [0, 2, 4, 5]) {
      assert.equal(
        collection.contains(added[kept]),
        true,
        `${row.name}: element ${kept} is still in the collection`,
      );
    }
  });

  if (row.edit) {
    test(`E - ${row.name}: after a removal an edit of each survivor reports its current slot`, async () => {
      const built = await filled(row);
      const { collection, added } = built;
      removeAndCompact(row, built, added[1], "after one removal");
      row.slots(collection).forEach((element, slot) => {
        row.edit(collection, element, slot);
      });
    });
  }
}

// Group B: the clipping polygon collection's buffer index.
const ClippingPolygon = await load("Scene/ClippingPolygon.js");
const ClippingPolygonCollection = await load(
  "Scene/ClippingPolygonCollection.js",
);
const BufferPolygon = await load("Scene/BufferPolygon.js");

/** A clipping polygon of `3 + i` vertices, so its vertex count names it. */
function numberedPolygon(i) {
  const count = 3 + i;
  const positions = [];
  for (let k = 0; k < count; k++) {
    const angle = (2 * Math.PI * k) / count;
    positions.push(
      Cartesian3.fromDegrees(10 * i + Math.cos(angle), Math.sin(angle)),
    );
  }
  return new ClippingPolygon({ positions });
}

/**
 * Every entry's `bufferIndex` names a shown buffer polygon with that entry's
 * own vertex count, and no other buffer polygon is shown.
 */
function assertBufferIndices(collection, when) {
  const buffer = collection._bufferPolygonCollection;
  const scratch = new BufferPolygon();
  const entries = collection._polygons;
  entries.forEach((entry, slot) => {
    const own = buffer.get(entry.bufferIndex, scratch);
    assert.equal(
      own.show && own.vertexCount,
      entry.clippingPolygon.length,
      `ClippingPolygonCollection: ${when}: the entry at slot ${slot} (${entry.clippingPolygon.length} vertices) names buffer polygon ${entry.bufferIndex} (${own.vertexCount} vertices, shown ${own.show})`,
    );
  });
  const shown = [];
  for (let i = 0; i < buffer.primitiveCount; i++) {
    if (buffer.get(i, scratch).show) {
      shown.push(i);
    }
  }
  assert.deepEqual(
    shown,
    entries.map((entry) => entry.bufferIndex).sort((a, b) => a - b),
    `ClippingPolygonCollection: ${when}: the shown buffer polygons are the entries' own`,
  );
}

test("B - ClippingPolygonCollection: after a removal and a growth that drops the hidden polygon, each bufferIndex names its own buffer polygon", () => {
  const collection = new ClippingPolygonCollection();
  const added = [0, 1, 2, 3].map((i) => collection.add(numberedPolygon(i)));
  assertBufferIndices(collection, "before any removal");
  assert.equal(collection.remove(added[1]), true);
  assertBufferIndices(collection, "after one removal");
  const capacity = collection._bufferPolygonCollection.primitiveCountMax;
  assert.equal(collection._bufferPolygonCollection.primitiveCount, capacity);
  // One more polygon than the buffer holds: it grows and drops the hidden one.
  added.push(collection.add(numberedPolygon(4)));
  assert.equal(
    collection._bufferPolygonCollection.primitiveCount,
    4,
    "ClippingPolygonCollection: the growth under test dropped the hidden polygon",
  );
  assert.deepEqual(
    collection._polygons.map((entry) => entry.bufferIndex),
    [0, 1, 2, 3],
    "ClippingPolygonCollection: after the growth each entry's bufferIndex is its slot",
  );
  assertBufferIndices(collection, "after the growth");
  // The next removal hides the removed polygon's own buffer polygon.
  assert.equal(collection.remove(added[3]), true);
  assertBufferIndices(collection, "after the next removal");
  const scratch = new BufferPolygon();
  const buffer = collection._bufferPolygonCollection;
  const shownVertexCounts = [];
  for (let i = 0; i < buffer.primitiveCount; i++) {
    const polygon = buffer.get(i, scratch);
    if (polygon.show) {
      shownVertexCounts.push(polygon.vertexCount);
    }
  }
  assert.deepEqual(
    shownVertexCounts,
    [3, 5, 7],
    "ClippingPolygonCollection: the buffer shows the first, third and fifth polygons",
  );
});
