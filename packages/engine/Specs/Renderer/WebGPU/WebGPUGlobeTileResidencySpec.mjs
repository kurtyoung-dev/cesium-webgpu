/**
 * Lifetime of the WebGPU globe's per-tile terrain buffers, exercised through
 * the real modules: `GlobeSurfaceTile#freeResources`, `getOrCreateTileBuffers`
 * and the deferred-destroy queue of `WebGPUDeferredResourceDestroy`. Only the
 * device is a stub. Its queue rejects a submit whose commands reference a
 * destroyed buffer, which is the WebGPU validation rule that makes an early
 * destroy visible, and its submitted work completes only when a test says so,
 * so "submitted" and "completed" are separate moments.
 *
 * Each frame follows the engine's order: the tile commands are recorded, then
 * the quadtree frees tiles (`globe.endFrame`), then the frame is submitted and
 * the deferred batch is handed to the queue (`context.endFrame`).
 *
 * The loader hooks are those of `../../Scene/GlobeSurfaceTileProviderPerTileCreditsSpec.mjs`:
 * engine TypeScript compiled through the shared esbuild transform, `.js`
 * specifiers that name `.ts` files resolved, and generated `Shaders/*.js`
 * output stubbed with an empty module.
 *
 * Run: node --test packages/engine/Specs/Renderer/WebGPU/WebGPUGlobeTileResidencySpec.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { URL, fileURLToPath } from "node:url";

import { transformEngineTypeScript } from "../../../../../Tools/visual-regression/lib/engine-ts-transform.mjs";

const EMPTY_SHADER_MODULE = "data:text/javascript,export default %22%22;";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      specifier.endsWith(".js") &&
      typeof context.parentURL === "string" &&
      context.parentURL.startsWith("file:")
    ) {
      const target = fileURLToPath(new URL(specifier, context.parentURL));
      if (!fs.existsSync(target) && /[\\/]Shaders[\\/]/.test(target)) {
        return { url: EMPTY_SHADER_MODULE, shortCircuit: true };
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

const { enableEngineTsResolution } = await import(
  new URL(
    "../../../../../Tools/visual-regression/lib/engine-ts-resolver.mjs",
    import.meta.url,
  ).href
);
enableEngineTsResolution();

// The buffer usage flags the tile-buffer module reads; browsers define them.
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

const engine = (relative) =>
  import(new URL(`../../../Source/${relative}`, import.meta.url).href);

const { default: GlobeSurfaceTile } = await engine("Scene/GlobeSurfaceTile.js");
const { getOrCreateTileBuffers, getTileKey, evictStaleResources } =
  await engine("Renderer/WebGPU/WebGPUGlobeSurfaceTileBuffers.ts");
const deferred = await engine(
  "Renderer/WebGPU/WebGPUDeferredResourceDestroy.ts",
);

/**
 * A device whose buffers count their destroys, whose queue rejects a submit
 * that references a destroyed buffer, and whose submitted work completes only
 * when `completeSubmittedWork` runs.
 */
function createStubDevice() {
  const log = [];
  const waiting = [];
  const state = { frame: 0 };
  const device = {
    createBuffer({ label, size }) {
      const buffer = {
        label,
        size,
        destroyCount: 0,
        destroy() {
          buffer.destroyCount++;
          log.push({ op: "destroy", label, frame: state.frame });
        },
      };
      return buffer;
    },
    queue: {
      writeBuffer() {},
      submit(commands) {
        for (const command of commands) {
          for (const buffer of command.buffers) {
            if (buffer.destroyCount > 0) {
              throw new Error(
                `Destroyed buffer used in a submit: ${buffer.label}`,
              );
            }
          }
        }
        log.push({ op: "submit", frame: state.frame });
      },
      onSubmittedWorkDone() {
        return new Promise((resolve) => waiting.push(resolve));
      },
    },
  };
  return {
    device,
    log,
    state,
    async completeSubmittedWork() {
      for (const resolve of waiting.splice(0)) {
        resolve();
      }
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

/**
 * The context's deferred-destroy queue, built from the real queue module:
 * `scheduleBufferDestroy` queues a buffer, and `endFrame` submits the frame,
 * then hands the queued batch to the device queue.
 */
function createStubContext(stub) {
  const pending = [];
  const schedule = (resource) => {
    if (typeof deferred.scheduleDeferredResourceDestroy === "function") {
      deferred.scheduleDeferredResourceDestroy(pending, resource, false);
    } else {
      deferred.deferResourceDestroy(stub.device, resource, pending);
    }
  };
  return {
    pending,
    scheduleBufferDestroy: schedule,
    scheduleTextureDestroy: schedule,
    endFrame(commands) {
      stub.device.queue.submit(commands);
      deferred.submitDeferredResourceDestroys(pending, stub.device.queue);
      stub.state.frame++;
    },
  };
}

function createHost(stub, context) {
  return {
    _device: stub.device,
    _tileBufferCache: new Map(),
    _imageryTextureCache: new Map(),
    _wireframeIndexCache: new Map(),
    _logicalCounters: null,
    _webgpuContext: context,
  };
}

function createMesh() {
  const stride = 6;
  return {
    vertices: new Float32Array(4 * stride),
    indices: new Uint16Array([0, 1, 2, 0, 2, 3]),
    encoding: {
      stride,
      hasVertexNormals: false,
      hasWebMercatorT: false,
      quantization: 0,
      hasGeodeticSurfaceNormals: false,
    },
  };
}

function createTile(level, x, y) {
  const surfaceTile = new GlobeSurfaceTile();
  surfaceTile.mesh = createMesh();
  return { tile: { level, x, y }, surfaceTile };
}

/**
 * Realizes a tile's buffers as the globe's command builders do and returns the
 * command that binds them.
 */
function drawTile(host, { tile, surfaceTile }) {
  const resources = getOrCreateTileBuffers(
    host,
    getTileKey(tile),
    surfaceTile.mesh,
    surfaceTile,
  );
  assert.ok(resources, "the stub mesh realizes tile buffers");
  return {
    resources,
    buffers: [resources.vertexBuffer, resources.indexBuffer],
  };
}

/** Submits a frame; the stub queue rejects a submit that binds a destroyed buffer. */
function submitFrame(context, commands) {
  assert.doesNotThrow(
    () => context.endFrame(commands),
    "the frame's submit references no destroyed buffer",
  );
}

function createFixture() {
  const stub = createStubDevice();
  const context = createStubContext(stub);
  const host = createHost(stub, context);
  return { stub, context, host };
}

test("freeing a tile hands its vertex and index buffers to the deferred-destroy queue", () => {
  const { context, host } = createFixture();
  const a = createTile(12, 100, 200);
  const { resources } = drawTile(host, a);

  a.surfaceTile.freeResources();

  assert.equal(
    context.pending.filter((entry) => entry === resources.vertexBuffer).length,
    1,
    "the freed tile's vertex buffer is queued for deferred destruction once",
  );
  assert.equal(
    context.pending.filter((entry) => entry === resources.indexBuffer).length,
    1,
    "the freed tile's index buffer is queued for deferred destruction once",
  );
  assert.equal(
    host._tileBufferCache.has(getTileKey(a.tile)),
    false,
    "the freed tile's entry leaves the cache at once",
  );
  assert.equal(resources.vertexBuffer.destroyCount, 0, "not destroyed yet");
});

test("nothing is destroyed before the frame's submit; freed buffers die after the submitted work completes", async () => {
  const { stub, context, host } = createFixture();
  const a = createTile(12, 100, 200);
  const b = createTile(12, 101, 200);
  const commandA = drawTile(host, a);
  const commandB = drawTile(host, b);

  a.surfaceTile.freeResources();
  submitFrame(context, [commandA, commandB]);

  assert.equal(commandA.resources.vertexBuffer.destroyCount, 0);
  assert.equal(commandA.resources.indexBuffer.destroyCount, 0);
  await stub.completeSubmittedWork();
  assert.equal(
    commandA.resources.vertexBuffer.destroyCount,
    1,
    "the freed tile's vertex buffer is destroyed once its frame completed",
  );
  assert.equal(commandA.resources.indexBuffer.destroyCount, 1);
  assert.equal(commandB.resources.vertexBuffer.destroyCount, 0);
  assert.equal(commandB.resources.indexBuffer.destroyCount, 0);
  const submitAt = stub.log.findIndex((entry) => entry.op === "submit");
  const firstDestroyAt = stub.log.findIndex((entry) => entry.op === "destroy");
  assert.ok(
    submitAt >= 0 && firstDestroyAt > submitAt,
    "the frame was submitted before any buffer was destroyed",
  );
});

test("a mesh swap retires the replaced buffers once, after the submit, and keeps the new ones", async () => {
  const { stub, context, host } = createFixture();
  const a = createTile(13, 7, 9);
  const before = drawTile(host, a);

  // Fill or upsampled mesh replaced by the real one within the frame: a
  // command recorded earlier in the frame still binds the replaced buffers.
  a.surfaceTile.mesh = createMesh();
  const after = drawTile(host, a);
  assert.notEqual(after.resources.vertexBuffer, before.resources.vertexBuffer);
  submitFrame(context, [before, after]);
  await stub.completeSubmittedWork();
  assert.equal(before.resources.vertexBuffer.destroyCount, 1);
  assert.equal(before.resources.indexBuffer.destroyCount, 1);
  assert.equal(after.resources.vertexBuffer.destroyCount, 0);

  for (let i = 0; i < 3; i++) {
    const again = drawTile(host, a);
    assert.equal(again.resources, after.resources, "an unchanged mesh hits");
    submitFrame(context, [again]);
    await stub.completeSubmittedWork();
  }
  assert.equal(before.resources.vertexBuffer.destroyCount, 1, "never twice");
  assert.equal(after.resources.vertexBuffer.destroyCount, 0, "still in use");

  a.surfaceTile.freeResources();
  a.surfaceTile.freeResources();
  submitFrame(context, []);
  await stub.completeSubmittedWork();
  assert.equal(after.resources.vertexBuffer.destroyCount, 1);
  assert.equal(after.resources.indexBuffer.destroyCount, 1);
  assert.equal(before.resources.vertexBuffer.destroyCount, 1, "never twice");
  assert.equal(
    stub.log.filter((entry) => entry.op === "destroy").length,
    4,
    "four buffers, each destroyed exactly once",
  );
});

test("a tile drawn every frame keeps its buffers while the tiles around it come and go", async () => {
  const { stub, context, host } = createFixture();
  const kept = createTile(14, 0, 0);
  const keptResources = drawTile(host, kept).resources;
  const passing = [];
  const created = [];
  for (let frame = 0; frame < 30; frame++) {
    const commands = [drawTile(host, kept)];
    const tile = createTile(14, 1 + frame, 0);
    const command = drawTile(host, tile);
    commands.push(command);
    created.push(command.resources);
    passing.push(tile);
    if (passing.length > 5) {
      passing.shift().surfaceTile.freeResources();
    }
    submitFrame(context, commands);
    await stub.completeSubmittedWork();
  }
  assert.equal(keptResources.vertexBuffer.destroyCount, 0);
  assert.equal(keptResources.indexBuffer.destroyCount, 0);
  assert.ok(
    host._tileBufferCache.get(getTileKey(kept.tile)) === keptResources,
    "the kept tile is still served from the same buffers",
  );
  const freed = created.slice(0, created.length - 5);
  for (const resources of freed) {
    assert.equal(resources.vertexBuffer.destroyCount, 1);
    assert.equal(resources.indexBuffer.destroyCount, 1);
  }
  assert.equal(host._tileBufferCache.size, 6, "live entries plateau");
});

test("two globes at the same tile coordinates: freeing one never retires the other's buffers", async () => {
  const { stub, context, host } = createFixture();
  const first = createTile(10, 3, 4);
  const second = createTile(10, 3, 4);
  const firstCommand = drawTile(host, first);
  const secondCommand = drawTile(host, second);
  submitFrame(context, [firstCommand, secondCommand]);
  await stub.completeSubmittedWork();
  assert.equal(firstCommand.resources.vertexBuffer.destroyCount, 1);

  first.surfaceTile.freeResources();
  submitFrame(context, [secondCommand]);
  await stub.completeSubmittedWork();
  assert.ok(
    host._tileBufferCache.get(getTileKey(second.tile)) ===
      secondCommand.resources,
    "the other globe's entry stays cached",
  );
  assert.equal(secondCommand.resources.vertexBuffer.destroyCount, 0);
  assert.equal(firstCommand.resources.vertexBuffer.destroyCount, 1, "once");
});

test("freeing a tile also retires its debug wireframe index buffer", async () => {
  const { stub, context, host } = createFixture();
  const a = createTile(12, 5, 6);
  drawTile(host, a);
  const wireframe = stub.device.createBuffer({
    label: "Terrain wireframe IB",
    size: 48,
  });
  host._wireframeIndexCache.set(getTileKey(a.tile), {
    buffer: wireframe,
    count: 24,
    format: "uint16",
  });

  a.surfaceTile.freeResources();
  assert.equal(host._wireframeIndexCache.has(getTileKey(a.tile)), false);
  assert.equal(wireframe.destroyCount, 0);
  submitFrame(context, []);
  await stub.completeSubmittedWork();
  assert.equal(wireframe.destroyCount, 1);
});

test("the deferred queue's scheduling entry point queues, or destroys at once on an unavailable device", () => {
  assert.equal(
    typeof deferred.scheduleDeferredResourceDestroy,
    "function",
    "WebGPUDeferredResourceDestroy exports scheduleDeferredResourceDestroy",
  );
  const stub = createStubDevice();
  const pending = [];
  const kept = stub.device.createBuffer({ label: "queued", size: 4 });
  deferred.scheduleDeferredResourceDestroy(pending, kept, false);
  assert.deepEqual(pending, [kept]);
  assert.equal(kept.destroyCount, 0);
  const lost = stub.device.createBuffer({ label: "lost device", size: 4 });
  deferred.scheduleDeferredResourceDestroy(pending, lost, true);
  assert.equal(lost.destroyCount, 1);
  assert.deepEqual(pending, [kept]);
  deferred.scheduleDeferredResourceDestroy(pending, undefined, false);
  assert.deepEqual(pending, [kept]);
});

test("control: renderer teardown still destroys at once, and a later free does nothing more", async () => {
  const { stub, context, host } = createFixture();
  const a = createTile(12, 8, 8);
  const { resources } = drawTile(host, a);
  evictStaleResources(host, new Set());
  assert.equal(resources.vertexBuffer.destroyCount, 1);
  a.surfaceTile.freeResources();
  submitFrame(context, []);
  await stub.completeSubmittedWork();
  assert.equal(resources.vertexBuffer.destroyCount, 1, "never twice");
  assert.equal(
    stub.log.filter((entry) => entry.op === "destroy").length,
    2,
    "vertex and index buffer, each once",
  );
});
