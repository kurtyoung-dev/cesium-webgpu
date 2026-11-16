// landing-reference-imagery-dial.spec.mjs — unit & inertness-mutant pins for lib/landing-reference-imagery-dial.mjs.
// @purpose Pins deterministic cross-renderer RGBA checker + tile-coordinate synthesis (buildCheckerTilePixels), page-side provider installation (applyReferenceCheckerImageryInPage), Node-side staging (stageReferenceCheckerImagery), page-scope-closure / prohibited-reader safety, and an importMutated inertness mutant.
// @status ACTIVE

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { importMutated } from "./lib/import-mutated.mjs";
import * as dial from "./lib/landing-reference-imagery-dial.mjs";
import { analyzePageScopeClosures } from "./lib/page-scope-closure.mjs";
import { analyzeProhibitedReader } from "./lib/prohibited-reader-rule.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIAL_FILE = path.join(HERE, "lib", "landing-reference-imagery-dial.mjs");

async function assertReferenceImageryDialContract(mod) {
  const tileA1 = mod.buildCheckerTilePixels({
    x: 3,
    y: 5,
    level: 4,
    tileSize: 16,
    cellsPerSide: 4,
  });
  const tileA2 = mod.buildCheckerTilePixels({
    x: 3,
    y: 5,
    level: 4,
    tileSize: 16,
    cellsPerSide: 4,
  });
  assert.equal(tileA1.length, 16 * 16 * 4);
  assert.deepEqual(
    tileA1,
    tileA2,
    "identical tile coordinates must synthesize bit-identical RGBA pixels",
  );

  // Adjacent checker cells inside the interior of one tile must carry non-zero luminance contrast.
  const idxCell0 = (2 * 16 + 2) * 4;
  const idxCell1 = (2 * 16 + 6) * 4;
  const luma0 =
    0.299 * tileA1[idxCell0] +
    0.587 * tileA1[idxCell0 + 1] +
    0.114 * tileA1[idxCell0 + 2];
  const luma1 =
    0.299 * tileA1[idxCell1] +
    0.587 * tileA1[idxCell1 + 1] +
    0.114 * tileA1[idxCell1 + 2];
  assert.ok(
    Math.abs(luma1 - luma0) > 40,
    `adjacent checker cells must carry high luminance contrast (got ${luma0} vs ${luma1})`,
  );

  // Neighbouring tiles at the same level must carry distinct tile-hash / parity signatures.
  const tileNeighbor = mod.buildCheckerTilePixels({
    x: 4,
    y: 5,
    level: 4,
    tileSize: 16,
    cellsPerSide: 4,
  });
  assert.notDeepEqual(
    tileA1,
    tileNeighbor,
    "adjacent quadtree tiles must differ deterministically",
  );

  // Stage through stageReferenceCheckerImagery -> page.evaluate -> applyReferenceCheckerImageryInPage.
  const prevViewer = globalThis.viewer;
  const prevCesium = globalThis.Cesium;
  const prevDocument = globalThis.document;
  const addedProviders = [];
  let removedAllCalls = 0;
  const putCalls = [];
  const fakeContext = {
    createImageData(w, h) {
      return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
    },
    putImageData(img, x, y) {
      putCalls.push({ x, y, pixels: Uint8ClampedArray.from(img.data) });
    },
  };
  const fakeCanvas = {
    width: 0,
    height: 0,
    getContext: (kind) => (kind === "2d" ? fakeContext : null),
  };
  try {
    globalThis.document = { createElement: () => fakeCanvas };
    globalThis.Cesium = {
      GeographicTilingScheme: class GeographicTilingScheme {
        constructor() {
          this.rectangle = {
            west: -Math.PI,
            south: -Math.PI / 2,
            east: Math.PI,
            north: Math.PI / 2,
          };
        }
      },
      Event: class Event {
        addEventListener() {}
      },
    };
    const layers = {
      length: 2,
      removeAll() {
        removedAllCalls += 1;
        this.length = 0;
      },
      addImageryProvider(provider) {
        addedProviders.push(provider);
        this.length += 1;
        return { provider, alpha: 1.0 };
      },
    };
    globalThis.viewer = {
      scene: {
        imageryLayers: layers,
        requestRender() {},
      },
    };

    const fakePage = {
      evaluate(fn, arg) {
        // Re-parse fn.toString() in an isolated Function scope to prove zero closure leaks at runtime.
        // eslint-disable-next-line no-new-func
        const isolated = new Function("arg", `return (${fn.toString()})(arg);`);
        return Promise.resolve(isolated(arg));
      },
    };

    const res = await mod.stageReferenceCheckerImagery({
      page: fakePage,
      tileSize: 32,
      cellsPerSide: 4,
      maximumLevel: 14,
      alpha: 0.9,
    });
    assert.equal(res.applied, true);
    assert.equal(res.layerCount, 1);
    assert.equal(res.tileSize, 32);
    assert.equal(res.maximumLevel, 14);
    assert.equal(removedAllCalls, 1);
    assert.equal(addedProviders.length, 1);

    const result = addedProviders[0].requestImage(2, 3, 5);
    assert.equal(
      typeof result?.then,
      "function",
      "requestImage must return a thenable the engine can chain on",
    );
    const canvas = await result;
    assert.equal(
      canvas,
      fakeCanvas,
      "the resolved value is the painted canvas",
    );
    assert.equal(canvas.width, 32);
    assert.equal(canvas.height, 32);
    assert.equal(putCalls.length, 1);
    assert.equal(putCalls[0].x, 0);
    assert.equal(putCalls[0].y, 0);
    assert.deepEqual(
      Array.from(putCalls[0].pixels),
      Array.from(
        mod.buildCheckerTilePixels({
          x: 2,
          y: 3,
          level: 5,
          tileSize: 32,
          cellsPerSide: 4,
        }),
      ),
    );

    // Without a 2d canvas the provider must reject, never return undefined
    // (the engine would re-ask every frame) or a non-thenable.
    // The provider captures the document when it is staged, so each case
    // stages again under its own document.
    const stageAgain = () =>
      mod.stageReferenceCheckerImagery({ page: fakePage, tileSize: 32 });
    delete globalThis.document;
    await stageAgain();
    const noDocument = addedProviders.at(-1).requestImage(2, 3, 5);
    assert.equal(typeof noDocument?.then, "function");
    await assert.rejects(noDocument, /no 2d canvas/);

    globalThis.document = {
      createElement: () => ({ width: 0, height: 0, getContext: () => null }),
    };
    await stageAgain();
    const nullContext = addedProviders.at(-1).requestImage(2, 3, 5);
    assert.equal(typeof nullContext?.then, "function");
    await assert.rejects(nullContext, /no 2d canvas/);
  } finally {
    if (prevDocument === undefined) {
      delete globalThis.document;
    } else {
      globalThis.document = prevDocument;
    }
    if (prevViewer === undefined) {
      delete globalThis.viewer;
    } else {
      globalThis.viewer = prevViewer;
    }
    if (prevCesium === undefined) {
      delete globalThis.Cesium;
    } else {
      globalThis.Cesium = prevCesium;
    }
  }
}

test("DX-KIT-REFERENCE-IMAGERY-DIAL: deterministic checker imagery stages cleanly and passes fleet analyzers", async () => {
  const source = fs.readFileSync(DIAL_FILE, "utf8");
  const closureReport = analyzePageScopeClosures(source);
  assert.deepEqual(closureReport.violations, []);
  assert.deepEqual(closureReport.unresolvedCallbacks, []);
  assert.equal(closureReport.parsed, true);
  assert.deepEqual(analyzeProhibitedReader(source).violations, []);

  await assertReferenceImageryDialContract(dial);
});

test("INERTNESS MUTANT — collapsing checker parity or skipping addImageryProvider fails with AssertionError", async () => {
  const flatChecker = await importMutated(DIAL_FILE, [
    ["const parity = (cellX + cellY + tx + ty) & 1;", "const parity = 0;"],
  ]);
  await assert.rejects(
    () => assertReferenceImageryDialContract(flatChecker),
    (err) => err instanceof assert.AssertionError,
    "collapsing checker cell parity must fail luminance-contrast assertion with AssertionError",
  );

  const inertStage = await importMutated(DIAL_FILE, [
    [
      "const layer = layers.addImageryProvider(provider);",
      "const layer = null;",
    ],
  ]);
  await assert.rejects(
    () => assertReferenceImageryDialContract(inertStage),
    (err) => err instanceof assert.AssertionError,
    "skipping addImageryProvider must fail applied/layerCount assertions with AssertionError",
  );
});

test("INERTNESS MUTANT — requestImage returning a bare canvas or undefined fails with AssertionError", async () => {
  const bareCanvas = await importMutated(DIAL_FILE, [
    ["return Promise.resolve(scratch);", "return scratch;"],
  ]);
  await assert.rejects(
    () => assertReferenceImageryDialContract(bareCanvas),
    (err) => err instanceof assert.AssertionError,
    "a non-thenable canvas result must fail the thenable assertion",
  );

  const undefinedOnFailure = await importMutated(DIAL_FILE, [
    [
      `return Promise.reject(
          new Error("reference imagery dial: no 2d canvas"),
        );`,
      "return undefined;",
    ],
  ]);
  await assert.rejects(
    () => assertReferenceImageryDialContract(undefinedOnFailure),
    (err) => err instanceof assert.AssertionError,
    "an undefined result without a 2d canvas must fail the thenable assertion",
  );
});
