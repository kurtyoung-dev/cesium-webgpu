/**
 * Behaviour spec: every 3D Tiles content reports `isDestroyed()` as the
 * boolean `false` until it is destroyed and `true` after, and a tile that is
 * destroyed while it still holds an expired content destroys that content.
 *
 * THE CLASS. `Cesium3DTile#destroy` destroys the tile's expired content only
 * when `!expiredContent.isDestroyed()` (the guard that keeps a content shared
 * by `_content` and `_expiredContent` from being destroyed twice). An
 * `isDestroyed` that returns anything other than `false` on a live content
 * makes that guard skip the content, so its loader and the GPU resources it
 * owns are never released. `GaussianSplat3DTileContent` was the case found: its
 * `isDestroyed()` returned the method itself, which is always truthy.
 *
 * CONTENT_CLASSES is the table: every class under `packages/engine/Source`
 * that implements the tile-content `isDestroyed` (the abstract
 * `Cesium3DTileContent` throws by design and is not listed). One loop runs, for
 * each, the class's own `isDestroyed` on a live instance and again after
 * `destroyObject`, the call every content's `destroy()` ends with.
 *
 * THE PATH. Group P drives the real `Cesium3DTile.prototype.destroy` on a
 * tile-shaped host: once with a splat content as the expired content (it must
 * be destroyed, its loader released once), once with the same splat content
 * as both the current and the expired content (destroyed exactly once, no
 * throw), and once with an `Empty3DTileContent` as the expired content (the
 * negative control: destroyed before and after the repair).
 *
 * Run: node --test packages/engine/Specs/Scene/TileContentIsDestroyedSpec.mjs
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

const { destroyObject } = await import("@cesium/core");
const Cesium3DTile = await load("Scene/Cesium3DTile.js");
const GaussianSplat3DTileContent = await load(
  "Scene/GaussianSplat3DTileContent.js",
);
const Empty3DTileContent = await load("Scene/Empty3DTileContent.js");

// Every tile-content implementation of `isDestroyed` in the engine.
const CONTENT_CLASSES = [
  "Scene/Composite3DTileContent.js",
  "Scene/Empty3DTileContent.js",
  "Scene/GaussianSplat3DTileContent.js",
  "Scene/Geometry3DTileContent.js",
  "Scene/Implicit3DTileContent.js",
  "Scene/Model/Model3DTileContent.js",
  "Scene/Multiple3DTileContent.js",
  "Scene/Tileset3DTileContent.js",
  "Scene/Vector3DTileContent.js",
  "Scene/VectorGltf3DTileContent.js",
  "Scene/VoxelContent.js",
];

for (const relative of CONTENT_CLASSES) {
  test(`C - ${relative}: isDestroyed() is false on a live content and true once it is destroyed`, async () => {
    const ContentClass = await load(relative);
    assert.equal(
      typeof ContentClass.prototype.isDestroyed,
      "function",
      `${relative} implements isDestroyed`,
    );
    const live = Object.create(ContentClass.prototype);
    assert.equal(
      live.isDestroyed(),
      false,
      `${relative}: a live content reports the boolean false`,
    );
    destroyObject(live);
    assert.equal(
      live.isDestroyed(),
      true,
      `${relative}: a destroyed content reports true`,
    );
  });
}

/**
 * A splat content built as the tileset builds one, over a loader that counts
 * its releases. The tileset already holds a splat primitive, so construction
 * creates none.
 */
function splatContent() {
  const loader = {
    released: 0,
    destroy() {
      this.released++;
    },
  };
  const tileset = { gaussianSplatPrimitive: {} };
  const tile = {};
  const content = new GaussianSplat3DTileContent(
    loader,
    tileset,
    tile,
    undefined,
  );
  return { content, loader };
}

/** A tile-shaped host the real Cesium3DTile#destroy runs on. */
function tileHost(content, expiredContent) {
  const host = Object.create(Cesium3DTile.prototype);
  host._content = content;
  host._expiredContent = expiredContent;
  host._debugBoundingVolume = undefined;
  host._debugContentBoundingVolume = undefined;
  host._debugViewerRequestVolume = undefined;
  return host;
}

test("S - GaussianSplat3DTileContent: isDestroyed() is false before destroy() and true after it", () => {
  const { content, loader } = splatContent();
  assert.equal(content.isDestroyed(), false, "before destroy()");
  content.destroy();
  assert.equal(content.isDestroyed(), true, "after destroy()");
  assert.equal(loader.released, 1, "destroy() releases the loader once");
});

test("P1 - a tile destroyed while it holds an expired splat content destroys that content", () => {
  const current = splatContent();
  const expired = splatContent();
  Cesium3DTile.prototype.destroy.call(
    tileHost(current.content, expired.content),
  );
  assert.equal(
    expired.content.isDestroyed(),
    true,
    "the expired splat content is destroyed with its tile",
  );
  assert.equal(expired.loader.released, 1, "its loader is released once");
  assert.equal(current.loader.released, 1, "the current content's loader too");
});

test("P2 - a splat content that is both the current and the expired content is destroyed exactly once", () => {
  const shared = splatContent();
  Cesium3DTile.prototype.destroy.call(tileHost(shared.content, shared.content));
  assert.equal(shared.content.isDestroyed(), true);
  assert.equal(shared.loader.released, 1, "the shared loader is released once");
});

test("P3 - negative control: an expired Empty3DTileContent is destroyed with its tile", () => {
  const current = splatContent();
  const expired = new Empty3DTileContent({}, {});
  Cesium3DTile.prototype.destroy.call(tileHost(current.content, expired));
  assert.equal(expired.isDestroyed(), true);
});
