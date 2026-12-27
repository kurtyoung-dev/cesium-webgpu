// @purpose Pin that the per-frame uniform buffer survives a page that overflows on every frame: spill pages are taken again once the frames that read them are over, never earlier, and the number of pages stays bounded.
// @status ACTIVE
import assert from "node:assert/strict";
import test from "node:test";
import {
  ensureWave11HooksRegistered,
  importEngine,
} from "./wave11SpecHarness.mjs";

globalThis.GPUBufferUsage ??= { UNIFORM: 0x40, COPY_DST: 0x08 };
ensureWave11HooksRegistered();

const { WebGPURingBufferAllocator } = await importEngine(
  "Renderer/WebGPU/WebGPURingBufferAllocator.ts",
);

const PAGE_BYTES = 1024;
const BLOCK_BYTES = 256;
const PAGE_COUNT = 2;

/** A device whose buffers know when they were destroyed. */
function createDevice() {
  return {
    queue: { writeBuffer() {} },
    createBuffer: ({ size }) => ({
      size,
      isDestroyed: false,
      destroy() {
        this.isDestroyed = true;
      },
    }),
  };
}

function createAllocator(options) {
  return new WebGPURingBufferAllocator(createDevice(), {
    pageSize: PAGE_BYTES,
    pageCount: PAGE_COUNT,
    label: "spec",
    ...options,
  });
}

/** Draws one frame and returns the slices it handed out. */
function drawFrame(allocator, blockCount, blockBytes = BLOCK_BYTES) {
  allocator.beginFrame();
  const slices = [];
  for (let i = 0; i < blockCount; ++i) {
    slices.push(allocator.allocateAndWrite(new Uint8Array(blockBytes)));
  }
  allocator.flush();
  allocator.endFrame();
  return slices;
}

/** Fails when two slices of the frames that are still read share a byte. */
function assertNoSharedBytes(slices, message) {
  const byBuffer = new Map();
  for (const slice of slices) {
    assert.ok(!slice.buffer.isDestroyed, `${message}: a destroyed buffer`);
    const taken = byBuffer.get(slice.buffer) ?? [];
    for (const other of taken) {
      const isApart =
        slice.offset >= other.offset + other.size ||
        other.offset >= slice.offset + slice.size;
      assert.ok(isApart, `${message}: two slices share bytes`);
    }
    taken.push(slice);
    byBuffer.set(slice.buffer, taken);
  }
}

test("a page that overflows on every frame runs on with a bounded number of pages", () => {
  const allocator = createAllocator();
  let earlier = [];
  for (let frame = 0; frame < 500; ++frame) {
    const slices = drawFrame(allocator, 10);
    assertNoSharedBytes([...earlier, ...slices], `frame ${frame}`);
    earlier = slices;
  }
  // Ten blocks need the base page and two spill pages; two frames are in flight.
  assert.ok(allocator.getStats().pageCount <= PAGE_COUNT + 2 * PAGE_COUNT);
});

test("frames of changing size, with slices wider than a page, never share bytes", () => {
  const allocator = createAllocator();
  let earlier = [];
  for (let frame = 0; frame < 400; ++frame) {
    const isWide = frame % 7 === 3;
    const slices = drawFrame(
      allocator,
      isWide ? 3 : 1 + ((frame * 5) % 13),
      isWide ? 3 * PAGE_BYTES : BLOCK_BYTES,
    );
    assertNoSharedBytes([...earlier, ...slices], `frame ${frame}`);
    earlier = slices;
  }
});

test("a flush in the middle of a frame does not hand out a page of the same frame again", () => {
  const allocator = createAllocator();
  for (let frame = 0; frame < 20; ++frame) {
    allocator.beginFrame();
    const slices = [];
    for (let i = 0; i < 20; ++i) {
      slices.push(allocator.allocateAndWrite(new Uint8Array(BLOCK_BYTES)));
      allocator.flush();
    }
    assertNoSharedBytes(slices, `frame ${frame}`);
    allocator.endFrame();
  }
});

test("quiet frames give the spill pages back", () => {
  const allocator = createAllocator({ autoTrimEveryFrames: 5 });
  drawFrame(allocator, 10);
  assert.ok(allocator.getStats().pageCount > PAGE_COUNT);
  for (let frame = 0; frame < 6; ++frame) {
    assertNoSharedBytes(drawFrame(allocator, 1), `quiet frame ${frame}`);
  }
  assert.equal(allocator.getStats().pageCount, PAGE_COUNT);
});
