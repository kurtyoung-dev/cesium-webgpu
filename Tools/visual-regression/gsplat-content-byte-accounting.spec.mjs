// gsplat-content-byte-accounting.spec.mjs - a Gaussian splat tile's content
// reports the bytes it holds, the tileset statistics give them back exactly at
// unload, and the tile cache counts them against cacheBytes.
// @purpose Runs the real GaussianSplat3DTileContent (fed a glTF primitive of known sizes), Cesium3DTilesetStatistics, Cesium3DTilesetCache and Cesium3DTileset#totalMemoryUsageInBytes over one table of content shapes and between-load-and-unload changes, and asserts the reported bytes, the load/unload balance and the cache trim.
// @status ACTIVE
//
// THE CLASS
// ---------
// "A tile content's byte getter that the tileset statistics read reports
// something other than what the content holds, or a different value at unload
// than at load." `Cesium3DTilesetStatistics.incrementLoadCounts` (called from
// `Cesium3DTile.process` once the content is ready) and `decrementLoadCounts`
// (called by the tileset before the content is unloaded, or when it expires)
// each read `content.geometryByteLength`, at two different times.
// `Cesium3DTileset#totalMemoryUsageInBytes` sums what they accumulated and
// `Cesium3DTilesetCache.unloadTiles` compares that sum with `cacheBytes`.
//
// CASES is the table: every spherical-harmonics degree the content packs, one
// splat and many, an array shared by two attributes, and each kind of change a
// content can make to its arrays between load and unload. One loop registers,
// for every row, a test for each behaviour:
//   point 1  the bytes a ready content reports, and 0 while it holds none
//   point 2  the statistics give back at unload exactly what they added at
//            load, over several load/unload cycles
//   point 3  the tile cache trims an unselected splat tile when the total is
//            over cacheBytes, and keeps it when it is not
//
// Not asserted: `texturesByteLength`. The splat content reports a share of the
// tileset's one splat texture (`texture.sizeInBytes / selectedTileLength`),
// which changes between load and unload; that is a separate defect.
//
// Run alone: node --test --test-reporter=tap Tools/visual-regression/gsplat-content-byte-accounting.spec.mjs

import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import ts from "typescript";

import { enableEngineTsResolution } from "./lib/engine-ts-resolver.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SOURCE = resolve(HERE, "../../packages/engine/Source");
const href = (relative) => pathToFileURL(join(SOURCE, relative)).href;

// The unbuilt engine graph needs three things Node does not provide: the
// package entry a few Scene modules import by name, the generated shader
// modules (stubbed as empty strings; nothing here compiles a shader), and
// TypeScript with enums (transpiled, not stripped).
const ENGINE_ENTRY = [
  `export { default as destroyObject } from ${JSON.stringify(href("Core/destroyObject.js"))};`,
  `export { default as Check } from ${JSON.stringify(href("Core/Check.js"))};`,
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
      const source = fs.readFileSync(new URL(url), "utf8");
      return {
        format: "module",
        source: ts.transpileModule(source, {
          compilerOptions: {
            module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ES2022,
          },
        }).outputText,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});
enableEngineTsResolution();

const { default: GaussianSplat3DTileContent } = await import(
  href("Scene/GaussianSplat3DTileContent.js")
);
const { default: GaussianSplatPrimitive } = await import(
  href("Scene/GaussianSplatPrimitive.js")
);
const { default: Cesium3DTilesetStatistics } = await import(
  href("Scene/Cesium3DTilesetStatistics.js")
);
const { default: Cesium3DTilesetCache } = await import(
  href("Scene/Cesium3DTilesetCache.js")
);
const { default: Cesium3DTileset } = await import(
  href("Scene/Cesium3DTileset.js")
);
const { default: VertexAttributeSemantic } = await import(
  href("Scene/VertexAttributeSemantic.js")
);
const { default: Matrix4 } = await import(href("Core/Matrix4.js"));
const { default: Cartesian3 } = await import(href("Core/Cartesian3.js"));

const totalMemoryUsageInBytes = Object.getOwnPropertyDescriptor(
  Cesium3DTileset.prototype,
  "totalMemoryUsageInBytes",
).get;

// Coefficients per splat the content packs for each degree, and the glTF
// attributes (one vec3 per coefficient triple) that carry them.
const SH_COEFFICIENTS = [0, 9, 24, 45];
const SH_ATTRIBUTES = [0, 3, 8, 15];

// What a content may do to its arrays after it is ready. Each change runs
// after the splats are baked into the root frame, as they are once the tile
// is first drawn.
const BETWEEN = {
  nothing() {},
  bake(tile) {
    bake(tile, new Cartesian3(10, 20, 30));
  },
  rebake(tile) {
    bake(tile, new Cartesian3(10, 20, 30));
    bake(tile, new Cartesian3(-5, 7, 2));
  },
  releaseAttribute(tile) {
    bake(tile, new Cartesian3(10, 20, 30));
    tile.content.gltfPrimitive.attributes[0].typedArray = undefined;
  },
  replaceCopy(tile) {
    bake(tile, new Cartesian3(10, 20, 30));
    const content = tile.content;
    content._scales = new Float32Array(content._scales.length * 2);
  },
  releaseEverything(tile) {
    bake(tile, new Cartesian3(10, 20, 30));
    const content = tile.content;
    for (const attribute of content.gltfPrimitive.attributes) {
      attribute.typedArray = undefined;
    }
    content._positions = undefined;
    content._rotations = undefined;
    content._scales = undefined;
    content._packedSphericalHarmonicsData = undefined;
  },
};

const CASES = [
  {
    name: "degree 0, one splat, untouched",
    splats: 1,
    degree: 0,
    between: "nothing",
  },
  {
    name: "degree 0, 1000 splats, baked",
    splats: 1000,
    degree: 0,
    between: "bake",
  },
  {
    name: "degree 1, 1000 splats, baked twice",
    splats: 1000,
    degree: 1,
    between: "rebake",
  },
  {
    name: "degree 2, 1000 splats, an attribute array released",
    splats: 1000,
    degree: 2,
    between: "releaseAttribute",
  },
  {
    name: "degree 3, one splat, a copy replaced by a larger array",
    splats: 1,
    degree: 3,
    between: "replaceCopy",
  },
  {
    name: "degree 3, 1000 splats, every array released",
    splats: 1000,
    degree: 3,
    between: "releaseEverything",
  },
  {
    name: "degree 3, 1000 splats, two SH attributes share one array",
    splats: 1000,
    degree: 3,
    sharedShArray: true,
    between: "bake",
  },
];

const CYCLES = 3;

/**
 * The bytes a ready content holds, from the shape alone: the primitive's
 * attributes (position vec3 f32, rotation vec4 f32, scale vec3 f32, color
 * vec4 u8, one vec3 f32 per SH attribute, a shared array once), the copies of
 * position, rotation and scale, and the SH packed as two half floats per u32
 * (two thirds of a u32 per coefficient).
 */
function expectedHeldBytes({ splats, degree, sharedShArray = false }) {
  const shArrays = SH_ATTRIBUTES[degree] - (sharedShArray ? 1 : 0);
  const attributes = splats * (12 + 16 + 12 + 4 + shArrays * 12);
  const copies = splats * (12 + 16 + 12);
  const packed = ((splats * (SH_COEFFICIENTS[degree] * 2)) / 3) * 4;
  return attributes + copies + packed;
}

function attribute(name, semantic, typedArray, count) {
  return { name, semantic, typedArray, count };
}

/** A glTF primitive shaped as the SPZ path leaves it: typed arrays only. */
function splatPrimitive({ splats, degree, sharedShArray = false }) {
  const rotations = new Float32Array(splats * 4);
  for (let i = 0; i < splats; i++) {
    rotations[i * 4 + 3] = 1;
  }
  const attributes = [
    attribute(
      "POSITION",
      VertexAttributeSemantic.POSITION,
      new Float32Array(splats * 3).map((_, i) => i),
      splats,
    ),
    attribute(
      "KHR_gaussian_splatting:ROTATION",
      VertexAttributeSemantic.ROTATION,
      rotations,
      splats,
    ),
    attribute(
      "KHR_gaussian_splatting:SCALE",
      VertexAttributeSemantic.SCALE,
      new Float32Array(splats * 3).fill(1),
      splats,
    ),
    attribute(
      "COLOR_0",
      VertexAttributeSemantic.COLOR,
      new Uint8Array(splats * 4),
      splats,
    ),
  ];
  let previous;
  for (let l = 1; l <= degree; l++) {
    for (let c = 0; c < 2 * l + 1; c++) {
      // With sharedShArray, the second coefficient reuses the first one's
      // array: one array held under two attribute names.
      const typedArray =
        sharedShArray && l === 1 && c === 1
          ? previous
          : new Float32Array(splats * 3).fill(0.25);
      previous = typedArray;
      attributes.push(
        attribute(
          `KHR_gaussian_splatting:SH_DEGREE_${l}_COEF_${c}`,
          undefined,
          typedArray,
          splats,
        ),
      );
    }
  }
  return { attributes };
}

function fakeTileset() {
  return {
    // A splat primitive with no texture yet: the content's texture share is 0.
    gaussianSplatPrimitive: {
      gaussianSplatTexture: undefined,
      selectedTileLength: 0,
      _rootTransform: Matrix4.clone(Matrix4.IDENTITY),
      _axisCorrectionMatrix: Matrix4.clone(Matrix4.IDENTITY),
    },
    boundingSphere: { center: new Cartesian3(0, 0, 0) },
  };
}

/** Bakes the tile's splats into the root frame in place, as rendering does. */
function bake(tile, translation) {
  tile.computedTransform = Matrix4.fromTranslation(translation);
  GaussianSplatPrimitive.transformTile(tile);
  assert.equal(tile.content.transformed, true, "the splats are baked");
}

/**
 * Builds a content the way the tileset does and runs it to ready, reading
 * geometryByteLength while it holds nothing: once constructed, and once its
 * loader has finished but before it takes the primitive.
 */
function readyTile(shape, tileset = fakeTileset()) {
  const primitive = splatPrimitive(shape);
  const loader = {
    components: {
      scene: {
        nodes: [
          { primitives: [primitive], matrix: Matrix4.clone(Matrix4.IDENTITY) },
        ],
      },
    },
    process: () => true,
    destroy() {},
  };
  const tile = { computedTransform: Matrix4.clone(Matrix4.IDENTITY), tileset };
  const content = new GaussianSplat3DTileContent(
    loader,
    tileset,
    tile,
    undefined,
  );
  tile.content = content;
  const emptyReads = [content.geometryByteLength];
  const frameState = { afterRender: [] };
  content.update(tileset, frameState); // the loader finishes
  emptyReads.push(content.geometryByteLength);
  content.update(tileset, frameState); // the content takes the primitive
  assert.equal(content.ready, true, `${shape.name}: content ready`);
  return { tile, content, emptyReads };
}

const RESIDENT = { name: "resident tile", splats: 10, degree: 0 };

for (const row of CASES) {
  const between = BETWEEN[row.between];
  const held = expectedHeldBytes(row);

  test(`point 1 - ${row.name}: geometryByteLength is 0 while the content holds nothing, then the bytes of every distinct array it holds`, () => {
    const { tile, content, emptyReads } = readyTile(row);
    assert.deepEqual(
      emptyReads,
      [0, 0],
      `${row.name}: a content that holds nothing reports 0`,
    );
    assert.equal(
      content.geometryByteLength,
      held,
      `${row.name}: a ready content reports the bytes of every distinct array it holds`,
    );
    bake(tile, new Cartesian3(10, 20, 30));
    assert.equal(
      content.geometryByteLength,
      held,
      `${row.name}: baking in place leaves the reported bytes as held`,
    );
  });

  test(`point 2 - ${row.name}: what the statistics add at load they give back exactly at unload, over ${CYCLES} cycles`, () => {
    const statistics = new Cesium3DTilesetStatistics();
    const resident = readyTile(RESIDENT).content;
    statistics.incrementLoadCounts(resident);
    const baseline = statistics.geometryByteLength;
    assert.equal(baseline, expectedHeldBytes(RESIDENT), "the resident tile");
    for (let cycle = 1; cycle <= CYCLES; cycle++) {
      const { tile, content } = readyTile(row);
      statistics.incrementLoadCounts(content);
      assert.equal(
        statistics.geometryByteLength,
        baseline + held,
        `${row.name}: cycle ${cycle}: the load adds the tile's held bytes`,
      );
      between(tile);
      statistics.decrementLoadCounts(content);
      assert.equal(
        statistics.geometryByteLength,
        baseline,
        `${row.name}: cycle ${cycle}: the unload gives back exactly what the load added`,
      );
      assert.equal(
        statistics.batchTableByteLength,
        0,
        `${row.name}: cycle ${cycle}: no batch table bytes`,
      );
    }
    statistics.decrementLoadCounts(resident);
    assert.equal(
      statistics.geometryByteLength,
      0,
      `${row.name}: every tile unloaded leaves the statistic at 0`,
    );
  });

  test(`point 3 - ${row.name}: the tile cache trims an unselected splat tile only when the total is over cacheBytes`, () => {
    for (const { cacheBytes, trimmed } of [
      { cacheBytes: Math.floor(held * 1.5), trimmed: 1 },
      { cacheBytes: 2 * held, trimmed: 0 },
    ]) {
      const statistics = new Cesium3DTilesetStatistics();
      const tileset = {
        _statistics: statistics,
        cacheBytes,
        get totalMemoryUsageInBytes() {
          return totalMemoryUsageInBytes.call(this);
        },
      };
      const cache = new Cesium3DTilesetCache();
      const older = readyTile(row).tile;
      const selected = readyTile(row).tile;
      for (const tile of [older, selected]) {
        statistics.incrementLoadCounts(tile.content);
        cache.add(tile);
      }
      const totalBeforeTrim = tileset.totalMemoryUsageInBytes;
      between(older);
      cache.reset();
      cache.touch(selected);
      const unloaded = [];
      // As Cesium3DTileset's own unload callback: statistics, then the tile.
      cache.unloadTiles(tileset, (owner, tile) => {
        owner._statistics.decrementLoadCounts(tile.content);
        unloaded.push(tile);
      });
      // Identity only: tiles and contents are circular, so no deep compare.
      const label = trimmed
        ? "an unselected splat tile is trimmed when the total is over cacheBytes"
        : "no tile is trimmed when the total is within cacheBytes";
      assert.ok(
        unloaded.length === trimmed && (trimmed === 0 || unloaded[0] === older),
        `${row.name}: ${label} (${unloaded.length} unloaded)`,
      );
      assert.equal(
        totalBeforeTrim,
        2 * held,
        `${row.name}: two splat tiles count toward the cache total`,
      );
      assert.equal(
        tileset.totalMemoryUsageInBytes,
        (2 - trimmed) * held,
        `${row.name}: the total after the trim`,
      );
    }
  });
}
