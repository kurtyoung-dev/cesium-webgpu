// ssr-gbuffer-overlay.spec.mjs - the SSR water probe's overlay metric and page reader, in Node.
// @purpose Pins lib/metrics/gbuffer-normal-overlay.mjs and lib/ssr-state-reader.mjs without a browser: the metric reads a surface region against an open-ground region of a G-buffer normal overlay frame and decides that the surface writes a normal of its own only when its colour differs from the ground's AND it ripples (main's lake, which wears the ground's normal flat, reads as not written), a region with no area is a caller error, the probe's two regions lie where the rig's geometry puts the lake and the open ground (derived here from the camera and the polygons, independent of the constants), and the page reader never throws, reports every field it cannot read as null and tells a pipeline that never ran, a bind group on the placeholder normal and one on the view's G-buffer normal apart; with inertness mutants of both metric comparisons, the decision and the reader's normal-source test.
// @status ACTIVE
//
// Signed Coldfells (water-kit round 3). The frames are synthetic: the banked
// Edge frames are not in the tree and a replay of them is a reading in the
// hand-back, never a spec input.

import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { importMutated } from "./lib/import-mutated.mjs";
import {
  clampOverlayRoi,
  decideSurfaceGBufferNormal,
  measureGBufferNormalOverlay,
  overlayRegionStats,
} from "./lib/metrics/gbuffer-normal-overlay.mjs";
import { loadRigs, rigById } from "./lib/rig-registry.mjs";
import { pageReadSsrState } from "./lib/ssr-state-reader.mjs";
import {
  SSR_WATER_BANDS,
  SSR_WATER_OVERLAY_REGIONS,
} from "./probe-ssr-water.mjs";

const METRIC_FILE = fileURLToPath(
  new URL("./lib/metrics/gbuffer-normal-overlay.mjs", import.meta.url),
);
const READER_FILE = fileURLToPath(
  new URL("./lib/ssr-state-reader.mjs", import.meta.url),
);

const BANDS = Object.freeze({
  minChannelDistance: SSR_WATER_BANDS.minOverlayChannelDistance,
  minSurfaceVariation: SSR_WATER_BANDS.minOverlayLakeVariation,
});
const GROUND = [128, 232, 55];

function makeFrame(width, height, paint) {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const [r, g, b] = paint(x, y);
      const i = (y * width + x) * 4;
      data[i] = r;
      data[i + 1] = g;
      data[i + 2] = b;
      data[i + 3] = 255;
    }
  }
  return { width, height, data };
}

const REGIONS = Object.freeze({
  surface: { x0: 2, y0: 2, x1: 18, y1: 8 },
  ground: { x0: 2, y0: 12, x1: 18, y1: 18 },
});
const frameWith = (lakePaint) =>
  makeFrame(20, 20, (x, y) => (y >= 2 && y < 8 ? lakePaint(x, y) : GROUND));

// The patched build's lake: a colour of its own, rippling.
const WRITTEN = frameWith((x) => [
  140 + (x % 3) * 3,
  249 + (x % 2),
  160 + (x % 4) * 2,
]);
// Main's lake: the ground's normal under it, flat.
const ON_GROUND = frameWith(() => GROUND);
// A normal of its own, flat.
const FLAT_OWN = frameWith(() => [143, 249, 163]);
// The ground's colour with a ripple.
const RIPPLE_ON_GROUND = frameWith((x) => [
  128 + (x % 3),
  232 + (x % 2),
  55 + (x % 4),
]);

const decide = (frame, decideFn, measureFn) =>
  decideFn(measureFn(frame, REGIONS), BANDS);

// O1 at the metric: the decision is the conjunction of the two comparisons.
function assertDecisionRule(
  decideFn = decideSurfaceGBufferNormal,
  measureFn = measureGBufferNormalOverlay,
) {
  const written = decide(WRITTEN, decideFn, measureFn);
  assert.equal(written.pass, true, written.detail);
  assert.equal(written.differsFromGround, true);
  assert.equal(written.varies, true);
  const onGround = decide(ON_GROUND, decideFn, measureFn);
  assert.equal(onGround.pass, false, "main's shape: the lake wears the ground");
  assert.equal(onGround.channelDistance, 0);
  assert.equal(onGround.surfaceVariation, 0);
  const flatOwn = decide(FLAT_OWN, decideFn, measureFn);
  assert.equal(flatOwn.pass, false);
  assert.equal(flatOwn.differsFromGround, true);
  assert.equal(flatOwn.varies, false, "a flat normal does not ripple");
  const ripple = decide(RIPPLE_ON_GROUND, decideFn, measureFn);
  assert.equal(ripple.pass, false);
  assert.equal(ripple.varies, true);
  assert.equal(
    ripple.differsFromGround,
    false,
    "a ripple in the ground's colour does not differ from the ground",
  );
}

test("O1: a surface that writes its own rippling normal passes; main's flat ground normal, a flat normal and a ripple in the ground's colour do not", () => {
  assertDecisionRule();
});

test("O1: the measurement reads the regions' mean colour, their largest channel distance and the surface's neighbour delta", () => {
  const measured = measureGBufferNormalOverlay(FLAT_OWN, REGIONS);
  assert.deepEqual(measured.surfaceMean, [143, 249, 163]);
  assert.deepEqual(measured.groundMean, GROUND);
  assert.equal(measured.channelDistance, 163 - 55);
  assert.equal(measured.surfaceVariation, 0);
  assert.equal(measured.surfacePixels, 16 * 6);
  const rippled = overlayRegionStats(
    makeFrame(4, 1, (x) => [x % 2 === 0 ? 0 : 30, 0, 0]),
    { x0: 0, y0: 0, x1: 4, y1: 1 },
  );
  assert.equal(
    rippled.neighbourDelta,
    30 / 3,
    "three pairs of 30 on one channel",
  );
  assert.deepEqual(rippled.mean, [15, 0, 0]);
});

test("a region with no area is a caller error, and a region past the frame is clamped to it", () => {
  assert.throws(
    () =>
      clampOverlayRoi(
        { width: 20, height: 20 },
        { x0: 25, y0: 2, x1: 30, y1: 8 },
      ),
    RangeError,
  );
  assert.throws(
    () =>
      clampOverlayRoi(
        { width: 20, height: 20 },
        { x0: 5, y0: 5, x1: 5, y1: 9 },
      ),
    RangeError,
  );
  assert.deepEqual(
    clampOverlayRoi(
      { width: 20, height: 20 },
      { x0: -3, y0: 2, x1: 99, y1: 8 },
    ),
    { x0: 0, y0: 2, x1: 20, y1: 8 },
  );
});

test("inertness mutant MO: the colour-distance comparison made unreachable passes a ripple in the ground's colour, so O1 goes red", async () => {
  const mutated = await importMutated(METRIC_FILE, [
    [
      "  const differsFromGround =\n    measured.channelDistance >= bands.minChannelDistance;",
      "  const differsFromGround =\n    true || measured.channelDistance >= bands.minChannelDistance;",
    ],
  ]);
  assertDecisionRule();
  assert.throws(
    () =>
      assertDecisionRule(
        mutated.decideSurfaceGBufferNormal,
        mutated.measureGBufferNormalOverlay,
      ),
    (error) => error instanceof assert.AssertionError,
  );
});

test("inertness mutant MO2: the ripple comparison made unreachable passes a flat normal of its own, so O1 goes red", async () => {
  const mutated = await importMutated(METRIC_FILE, [
    [
      "  const varies = measured.surfaceVariation >= bands.minSurfaceVariation;",
      "  const varies = true || measured.surfaceVariation >= bands.minSurfaceVariation;",
    ],
  ]);
  assertDecisionRule();
  assert.throws(
    () =>
      assertDecisionRule(
        mutated.decideSurfaceGBufferNormal,
        mutated.measureGBufferNormalOverlay,
      ),
    (error) => error instanceof assert.AssertionError,
  );
});

test("inertness mutant MO3: the decision forced to pass reads main's shape as written, so O1 goes red", async () => {
  const mutated = await importMutated(METRIC_FILE, [
    [
      "    pass: differsFromGround && varies,",
      "    pass: true || (differsFromGround && varies),",
    ],
  ]);
  assertDecisionRule();
  assert.throws(
    () =>
      assertDecisionRule(
        mutated.decideSurfaceGBufferNormal,
        mutated.measureGBufferNormalOverlay,
      ),
    (error) => error instanceof assert.AssertionError,
  );
});

// The probe's regions, derived here from the rig's camera and polygons with a
// pinhole model of the viewer's camera (heading 0, a 60 degree horizontal field
// of view on the wider viewport axis), independently of the constants.
function pixelRayHit(rig, pixel, planeHeight) {
  const { camera, viewport } = rig;
  const focal = viewport.width / 2 / Math.tan(Math.PI / 6);
  const xs = (pixel.x - viewport.width / 2) / focal;
  const ys = (viewport.height / 2 - pixel.y) / focal;
  const forward = [0, Math.cos(camera.pitch), Math.sin(camera.pitch)];
  const up = [0, -Math.sin(camera.pitch), Math.cos(camera.pitch)];
  const direction = [xs, forward[1] + ys * up[1], forward[2] + ys * up[2]];
  const drop = planeHeight - camera.height;
  if (direction[2] >= 0 || drop >= 0) {
    return null;
  }
  const t = drop / direction[2];
  return { east: direction[0] * t, north: direction[1] * t };
}

function polygonBoxMetres(rig, polygon) {
  const metresPerDegree = (Math.PI / 180) * 6378137;
  const lonScale = Math.cos((rig.camera.lat * Math.PI) / 180);
  const eastings = [];
  const northings = [];
  for (let i = 0; i < polygon.degrees.length; i += 2) {
    eastings.push(
      (polygon.degrees[i] - rig.camera.lon) * metresPerDegree * lonScale,
    );
    northings.push((polygon.degrees[i + 1] - rig.camera.lat) * metresPerDegree);
  }
  return {
    east: [Math.min(...eastings), Math.max(...eastings)],
    north: [Math.min(...northings), Math.max(...northings)],
    height: polygon.height,
  };
}

const corners = (box) => [
  { x: box.x0, y: box.y0 },
  { x: box.x1, y: box.y0 },
  { x: box.x0, y: box.y1 },
  { x: box.x1, y: box.y1 },
];
const inside = (value, [low, high]) => value >= low && value <= high;

test("the lake region lies on the lake and the ground region on open ground, by the rig's own geometry", async () => {
  const rigs = await loadRigs();
  const rig = rigById(rigs, "ssr-water-lake-wall-ssr-on-gbuffer-normals");
  const lake = polygonBoxMetres(
    rig,
    rig.polygons.find((p) => p.id === "lake"),
  );
  // The model reproduces the banked near edge of the lake: its centre-column
  // ray at the lake's near edge falls on row 503 of the 1280 x 720 frame.
  const nearEdgeRow = (() => {
    for (let y = 700; y > 300; y -= 1) {
      const hit = pixelRayHit(rig, { x: 640, y }, lake.height);
      if (hit && hit.north >= lake.north[0]) {
        return y;
      }
    }
    return null;
  })();
  assert.ok(
    Math.abs(nearEdgeRow - 503) <= 3,
    `the pinhole model puts the lake's near edge at row ${nearEdgeRow}, the banked overlay frames at 503`,
  );
  for (const pixel of corners(SSR_WATER_OVERLAY_REGIONS.surface)) {
    const hit = pixelRayHit(rig, pixel, lake.height);
    assert.ok(hit, `lake region corner ${JSON.stringify(pixel)} looks down`);
    assert.ok(
      inside(hit.east, lake.east) && inside(hit.north, lake.north),
      `lake region corner ${JSON.stringify(pixel)} hits the lake plane at ${JSON.stringify(hit)}, outside the lake ${JSON.stringify(lake)}`,
    );
  }
  for (const pixel of corners(SSR_WATER_OVERLAY_REGIONS.ground)) {
    const hit = pixelRayHit(rig, pixel, lake.height);
    assert.ok(hit, `ground region corner ${JSON.stringify(pixel)} looks down`);
    assert.ok(
      hit.north < lake.north[0],
      `ground region corner ${JSON.stringify(pixel)} passes the lake's plane at ${hit.north.toFixed(0)} m, before the lake's near edge at ${lake.north[0].toFixed(0)} m, so it sees the globe`,
    );
    assert.ok(pixelRayHit(rig, pixel, 0), "and the ray reaches the globe");
  }
});

// ---------------------------------------------------------------------------
// The page reader
// ---------------------------------------------------------------------------

const PLACEHOLDER_VIEW = { id: "placeholder-normal-view" };
const GBUFFER_VIEW = { id: "view-gbuffer-normal-view" };
const SNAPSHOT_VIEW = { id: "post-process-snapshot-view" };

function fakeSsrPage({ ranOn = "gbuffer", viewHasGBuffer = true } = {}) {
  const normalView = ranOn === "gbuffer" ? GBUFFER_VIEW : PLACEHOLDER_VIEW;
  return {
    scene: {
      enableSSR: true,
      deferredLighting: false,
      ssrReflectionStrength: 1,
      ssrMaxDistance: 200,
      ssrThickness: 0.5,
      msaaSamples: 4,
      logarithmicDepthBuffer: true,
      debugShowGBufferNormals: false,
      _view: {
        gBufferFramebuffer: viewHasGBuffer
          ? { normalRoughnessTexture: GBUFFER_VIEW }
          : null,
      },
      context: {
        presentationFormat: "bgra8unorm",
        _msaaSamples: 4,
        _postProcessSnapshotView: SNAPSHOT_VIEW,
        _postProcessSnapshotTexture: {},
        _attachmentDemand: { gbufferDemanded: true, gbufferReadersMask: 1 },
        _ssrCache: {
          pipeline: {},
          pipelineFormat: "bgra8unorm",
          useShaderF16: false,
          warnedNoNormalGBuffer: ranOn !== "gbuffer",
          normalTexture: ranOn === "gbuffer" ? null : {},
          normalView: PLACEHOLDER_VIEW,
          bindGroups: [
            { normalView, colorView: SNAPSHOT_VIEW },
            null,
            { normalView, colorView: { id: "other" } },
          ],
        },
      },
    },
  };
}

function readFrom(viewer, reader = pageReadSsrState) {
  globalThis.viewer = viewer;
  try {
    return reader();
  } finally {
    delete globalThis.viewer;
  }
}

function assertNormalSourceTold(reader) {
  const real = readFrom(fakeSsrPage({ ranOn: "gbuffer" }), reader);
  assert.equal(real.available, true);
  assert.equal(real.ssrPipelineBuilt, true);
  assert.equal(real.bindGroups.length, 2, "an empty slot is skipped");
  assert.deepEqual(real.bindGroups[0], {
    normalIsViewGBuffer: true,
    normalIsPlaceholder: false,
    colorIsPostProcessSnapshot: true,
  });
  assert.equal(real.bindGroups[1].colorIsPostProcessSnapshot, false);
  assert.equal(real.warnedNoNormalGBuffer, false);
  assert.equal(real.placeholderNormalAllocated, false);
  assert.equal(real.viewHasGBuffer, true);
  const placeholder = readFrom(
    fakeSsrPage({ ranOn: "placeholder", viewHasGBuffer: false }),
    reader,
  );
  assert.deepEqual(placeholder.bindGroups[0], {
    normalIsViewGBuffer: false,
    normalIsPlaceholder: true,
    colorIsPostProcessSnapshot: true,
  });
  assert.equal(placeholder.warnedNoNormalGBuffer, true);
  assert.equal(placeholder.placeholderNormalAllocated, true);
  assert.equal(placeholder.viewHasGBuffer, false);
}

test("O2: the reader reports whether a bind group carries the view's G-buffer normal or the placeholder, and the tunables and demand", () => {
  assertNormalSourceTold(pageReadSsrState);
  const state = readFrom(fakeSsrPage());
  assert.equal(state.enableSSR, true);
  assert.equal(state.deferredLighting, false);
  assert.equal(state.ssrPipelineFormat, "bgra8unorm");
  assert.deepEqual(state.attachmentDemand, {
    gbufferDemanded: true,
    gbufferReadersMask: 1,
  });
  assert.equal(state.tunables.ssrMaxDistance, 200);
  assert.equal(state.tunables.ssrThickness, 0.5);
  assert.equal(
    state.tunables.ssrMaxSteps,
    null,
    "a tunable the scene lacks is null",
  );
  assert.equal(state.msaaSamples, 4);
  assert.equal(state.postProcessSnapshot, true);
});

test("O2: a stage that never ran reads no cache and no bind groups, never a pipeline", () => {
  const page = fakeSsrPage();
  delete page.scene.context._ssrCache;
  const state = readFrom(page);
  assert.equal(state.available, true);
  assert.equal(state.ssrCacheExists, false);
  assert.equal(state.ssrPipelineBuilt, null);
  assert.equal(state.bindGroups, null);
  assert.equal(state.warnedNoNormalGBuffer, null);
});

test("O2: the reader never throws on a page without the fields: every field it cannot read is null", () => {
  assert.deepEqual(readFrom(undefined), {
    available: false,
    reason: "no viewer scene or context",
  });
  assert.equal(readFrom({ scene: {} }).available, false);
  const bare = readFrom({ scene: { context: {} } });
  assert.equal(bare.available, true);
  for (const field of [
    "enableSSR",
    "deferredLighting",
    "ssrPipelineBuilt",
    "ssrPipelineFormat",
    "ssrUsesShaderF16",
    "warnedNoNormalGBuffer",
    "placeholderNormalAllocated",
    "bindGroups",
    "viewHasGBuffer",
    "viewGBufferNormalView",
    "attachmentDemand",
    "presentationFormat",
    "postProcessSnapshot",
    "debugShowGBufferNormals",
    "msaaSamples",
    "contextMsaaSamples",
    "logarithmicDepthBuffer",
  ]) {
    assert.equal(bare[field], null, field);
  }
  assert.deepEqual(Object.values(bare.tunables), [
    null,
    null,
    null,
    null,
    null,
  ]);
  const throwing = {
    scene: {
      get context() {
        throw new Error("context lost");
      },
    },
  };
  const state = readFrom(throwing);
  assert.equal(state.available, false);
  assert.match(state.reason, /context lost/);
});

test("inertness mutant: the reader's G-buffer normal test made unreachable reads a real G-buffer normal as not the view's, so O2 goes red", async () => {
  const mutated = await importMutated(READER_FILE, [
    [
      "              gBufferNormalView !== null &&\n              entry.normalView === gBufferNormalView,",
      "              false &&\n              gBufferNormalView !== null &&\n              entry.normalView === gBufferNormalView,",
    ],
  ]);
  assertNormalSourceTold(pageReadSsrState);
  assert.throws(
    () => assertNormalSourceTold(mutated.pageReadSsrState),
    (error) => error instanceof assert.AssertionError,
  );
});

test("inertness mutant: the reader's placeholder test made unreachable reads the placeholder as not a placeholder, so O2 goes red", async () => {
  const mutated = await importMutated(READER_FILE, [
    [
      "              !!cache.normalView && entry.normalView === cache.normalView,",
      "              false && !!cache.normalView && entry.normalView === cache.normalView,",
    ],
  ]);
  assert.throws(
    () => assertNormalSourceTold(mutated.pageReadSsrState),
    (error) => error instanceof assert.AssertionError,
  );
});
