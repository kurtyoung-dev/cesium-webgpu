// WebGPUGlobeTileFrameReuseSpec.mjs - the globe's once-a-frame preparation and
// its pass-0 group-2 bind group, with render bundles off (the default). The
// real renderer builds tiles through `createTileCommands`; each tile here has
// no mesh, so a call ends right after the frame preparation and the counts
// below are the preparation's own. A colour pass prepares once for all its
// tiles; a new frame, a pick or offscreen mini-frame and a new camera prepare
// again. Pass 0 of a tile without a globe material draws with the group-2 bind
// group its pass bundle already resolved.
// @status ACTIVE

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { importBundledTs } from "./wave11SpecHarness.mjs";

const { WebGPUGlobeSurfaceRenderer } = await importBundledTs(
  "Renderer/WebGPU/WebGPUGlobeSurfaceRenderer.ts",
);
const { emitGlobePrimaryAndTranslucentPassCommands } = await importBundledTs(
  "Renderer/WebGPU/WebGPUGlobeWaterAndMaterialBindGroups.ts",
);

const EFFECTS = { label: "frame effects bind group" };
const TILES = 8;

// A real renderer whose ocean tick is counted (and still runs) and whose
// effects bind group is a token, counted per request.
function makeCountingRenderer() {
  const renderer = new WebGPUGlobeSurfaceRenderer();
  renderer._isInitialized = true;
  renderer._device = {
    createBuffer: (descriptor) => ({ size: descriptor.size, destroy() {} }),
    queue: { writeBuffer() {} },
  };
  renderer._logicalCounters = null;
  const counts = { ticks: 0, effects: 0 };
  const tick = renderer._tickOceanTier;
  renderer._tickOceanTier = function (...args) {
    counts.ticks++;
    return tick.apply(this, args);
  };
  renderer._getOrCreateFrameEffectsBindGroup = () => {
    counts.effects++;
    return EFFECTS;
  };
  return { renderer, counts };
}

const context = {
  uniformAllocator: {},
  _scenePipelineFormatGeneration: 0,
  _logDepthWriteEnabled: false,
  _pickLogDepthWriteEnabled: false,
};

function frame(frameNumber, passes, extra = {}) {
  return {
    context,
    frameNumber,
    mode: 3,
    useLogDepth: false,
    cameraUnderground: false,
    afterRender: [],
    passes: { render: false, pick: false, offscreen: false, ...passes },
    ...extra,
  };
}

const COLOUR = { render: true };
const PICK = { pick: true };
const RAY_QUERY = { pick: true, offscreen: true };

function eye(x, y = 0, z = 7.0e6) {
  return {
    cameraPosition: { x, y, z },
    eyeHeight: z - 6.378e6,
    view: new Float64Array(16),
    projection: new Float64Array(16),
    modelViewProjectionRelativeToEye: new Float64Array(16),
    encodedCameraPositionMCHigh: { x, y, z },
    encodedCameraPositionMCLow: { x: 0, y: 0, z: 0 },
    lightDirectionEC: { x: 0, y: 0, z: 1 },
    currentFrustum: { x: 1, y: 1e7 },
  };
}

const provider = { enableEnhancedOcean: false };

// Builds `count` tiles of one loop; none has a mesh.
function buildTiles(renderer, frameState, uniformState, count) {
  for (let i = 0; i < count; i++) {
    const built = renderer.createTileCommands(
      {
        level: 9,
        x: i,
        y: 3,
        rectangle: { west: 0, south: 0, east: 0.01, north: 0.01 },
      },
      { imagery: [] },
      provider,
      frameState,
      uniformState,
    );
    assert.equal(built, null, "a tile without a mesh builds nothing");
  }
}

describe("globe frame preparation without render bundles", () => {
  it("a colour pass prepares the frame once for all its tiles", () => {
    const { renderer, counts } = makeCountingRenderer();
    buildTiles(renderer, frame(5, COLOUR), eye(1.0e6), TILES);
    assert.equal(
      counts.ticks,
      1,
      `${TILES} tiles of one colour pass ran the frame preparation ${counts.ticks} times`,
    );
    assert.equal(
      counts.effects,
      1,
      "the frame's effects bind group is resolved once and shared",
    );
    assert.equal(
      renderer._tileUniformSlotPool,
      null,
      "the default path builds no render-bundle slot pool",
    );
  });

  it("each new frame prepares once more", () => {
    const { renderer, counts } = makeCountingRenderer();
    buildTiles(renderer, frame(5, COLOUR), eye(1.0e6), TILES);
    buildTiles(renderer, frame(6, COLOUR), eye(1.0e6), TILES);
    buildTiles(renderer, frame(7, COLOUR), eye(1.0e6), TILES);
    assert.equal(counts.ticks, 3, "three frames, three preparations");
    assert.equal(counts.effects, 3);
  });

  it("pick and ray-query mini-frames prepare every tile, as before", () => {
    const { renderer, counts } = makeCountingRenderer();
    buildTiles(renderer, frame(6, COLOUR), eye(1.0e6), TILES);
    buildTiles(renderer, frame(6, PICK), eye(1.0e6), 4);
    buildTiles(renderer, frame(6, RAY_QUERY), eye(2.0e6, 0, 6.5e6), 3);
    assert.equal(counts.ticks, 1 + 4 + 3);
    assert.equal(
      counts.effects,
      1,
      "a pick tile asks for effects in its passes, not in the preparation",
    );
  });

  it("a colour loop after a pick mini-frame of the same frame prepares again", () => {
    const { renderer, counts } = makeCountingRenderer();
    buildTiles(renderer, frame(6, COLOUR), eye(1.0e6), TILES);
    buildTiles(renderer, frame(6, PICK), eye(1.0e6), 2);
    buildTiles(renderer, frame(6, COLOUR), eye(1.0e6), TILES);
    assert.equal(counts.ticks, 1 + 2 + 1);
    assert.equal(counts.effects, 2);
  });

  it("a second camera in one frame (the halves of a wrapped 2D view) prepares again", () => {
    const { renderer, counts } = makeCountingRenderer();
    const frameState = frame(8, COLOUR);
    buildTiles(renderer, frameState, eye(4.0e6), 3);
    buildTiles(renderer, frameState, eye(-4.0e6), 3);
    assert.equal(counts.ticks, 2, "one preparation per camera");
    assert.equal(counts.effects, 2, "one effects bind group per camera");
  });

  it("a tile that starts the ocean fade still gets the next frame requested", () => {
    const { renderer } = makeCountingRenderer();
    const frameState = frame(9, COLOUR);
    buildTiles(renderer, frameState, eye(1.0e6), 1);
    assert.equal(frameState.afterRender.length, 0, "no fade, no request");
    // What a tile drawing a previous-tier pipeline reports.
    renderer._oceanTier.noteFallbackUsed(true);
    buildTiles(renderer, frameState, eye(1.0e6), 2);
    assert.equal(
      frameState.afterRender.length,
      1,
      "the next tile of the loop asks once for another frame",
    );
  });

  // Logical counters only observe: a counted loop takes the same decisions as
  // an uncounted one, and `framePrepReuses` counts the calls that skipped the
  // preparation, not the calls whose frame key alone matched.
  it("with logical counters on, a colour pass still prepares once", () => {
    const uncounted = makeCountingRenderer();
    buildTiles(uncounted.renderer, frame(10, COLOUR), eye(1.0e6), TILES);
    const { renderer, counts } = makeCountingRenderer();
    const counters = {};
    renderer._logicalCounters = counters;
    buildTiles(renderer, frame(10, COLOUR), eye(1.0e6), TILES);
    assert.equal(counts.ticks, 1, "the counters changed the reuse decision");
    assert.deepEqual(counts, uncounted.counts);
    assert.equal(counters.framePrepReuses, TILES - 1);
  });

  it("framePrepReuses counts only calls that skipped the preparation", () => {
    const { renderer, counts } = makeCountingRenderer();
    const counters = {};
    renderer._logicalCounters = counters;
    const frameState = frame(12, COLOUR);
    buildTiles(renderer, frameState, eye(4.0e6), 3);
    buildTiles(renderer, frameState, eye(-4.0e6), 3);
    assert.equal(counts.ticks, 2, "one preparation per camera");
    assert.equal(
      counters.framePrepReuses,
      4,
      "3 + 3 tiles and 2 preparations leave 4 reuses",
    );
  });

  it("a counted pick mini-frame prepares every tile and counts no reuse", () => {
    const { renderer, counts } = makeCountingRenderer();
    const counters = {};
    renderer._logicalCounters = counters;
    buildTiles(renderer, frame(13, PICK), eye(1.0e6), 4);
    assert.equal(counts.ticks, 4);
    assert.equal(counters.framePrepReuses, undefined);
  });

  it("with render bundles on, the frame still prepares once", () => {
    const { renderer, counts } = makeCountingRenderer();
    buildTiles(
      renderer,
      frame(11, COLOUR, { useGlobeRenderBundles: true }),
      eye(1.0e6),
      TILES,
    );
    assert.equal(counts.ticks, 1);
    assert.equal(counts.effects, 1);
  });
});

// The front command a pass pushes, with group 2 resolved by the bundle (the
// token in `baseBindGroups[2]`) and counted when resolved again.
function emitPass({ materialEntry, isSubsequentPass }) {
  const calls = [];
  const resolvedAgain = { label: "group 2 resolved again" };
  const host = {
    _enhancedOceanEnabled: false,
    _pickLogDepthEnabled: false,
    _imageryReduced: false,
    _device: null,
    _pipelineCache: { get: () => ({ pipeline: { label: "pick" } }) },
    _createWaterOceanMaterialBindGroup: (...args) => {
      calls.push(args);
      return resolvedAgain;
    },
  };
  const bundleGroup2 = { label: "bundle group 2" };
  const bundle = {
    bindGroup0: { label: "g0" },
    bindGroup1: { label: "g1" },
    bindGroup3: EFFECTS,
    baseBindGroups: [{ label: "g0" }, { label: "g1" }, bundleGroup2, EFFECTS],
    bindGroup0DynamicOffsets: [0, 0, 0],
    drawState: {
      drawIndexBuffer: {},
      drawIndexCount: 6,
      drawIndexFormat: "uint16",
    },
  };
  const surfaceTile = { label: "surface tile" };
  const tile = { level: 1, x: 0, y: 0, rectangle: {} };
  const commands = [];
  emitGlobePrimaryAndTranslucentPassCommands(
    host,
    commands,
    { label: "colour pipeline" },
    { label: "production pipeline" },
    null,
    bundle,
    {
      vertexBuffer: {},
      isQuantized: false,
      hasNormals: true,
      hasWebMercatorT: false,
      strideBytes: 32,
      hasGeodeticSurfaceNormals: false,
    },
    tile,
    surfaceTile,
    provider,
    frame(1, COLOUR),
    materialEntry,
    materialEntry ? { uniforms: {} } : undefined,
    {
      debugWireframe: false,
      cameraUnderground: false,
      globeTranslucent: false,
      backTranslucent: false,
    },
    isSubsequentPass,
    false,
  );
  assert.equal(commands.length, 1, "the pass pushes its front command");
  return {
    group2: commands[0].bindGroups[2],
    calls,
    bundleGroup2,
    resolvedAgain,
    surfaceTile,
  };
}

describe("globe group 2 per tile pass", () => {
  it("pass 0 without a globe material draws with the bundle's group 2, resolved once", () => {
    const r = emitPass({ materialEntry: null, isSubsequentPass: false });
    assert.equal(r.calls.length, 0, "group 2 was resolved a second time");
    assert.equal(r.group2, r.bundleGroup2);
  });

  it("pass 0 with a globe material resolves its own group 2", () => {
    const entry = { ubo: {}, textureNames: [] };
    const r = emitPass({ materialEntry: entry, isSubsequentPass: false });
    assert.equal(r.calls.length, 1);
    assert.equal(r.calls[0][2], entry, "the material entry reaches group 2");
    assert.equal(r.group2, r.resolvedAgain);
  });

  it("a later pass resolves group 2 from the real tile", () => {
    const r = emitPass({ materialEntry: null, isSubsequentPass: true });
    assert.equal(
      r.calls.length,
      1,
      "the bundle of a later pass resolved group 2 from a clipping-only tile",
    );
    assert.equal(r.calls[0][0], r.surfaceTile);
    assert.equal(r.group2, r.resolvedAgain);
  });
});
