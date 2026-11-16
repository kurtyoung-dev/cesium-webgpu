// dive-gate-globe.mjs - a globe as the engine's water dive gate reads one, with the real Globe members the gate calls.
// @purpose Give Node specs the globe the dive gate (`Scene/GlobeWaterDiveGate.js` `sampleRenderedTileWaterAtCamera`) reads on a page: `_getHeightTile` and the `_renderedSurfaceTiles` getter are the members of the real `Globe.prototype` (Globe.js bundled with the real `findGlobeHeightTile` walk, `SceneMode` and `Core/`, every other import stubbed), over a `_surface` that holds level-zero tiles and the path down to the tiles the spec names, and this frame's drawn list.
// @status ACTIVE
// @module dive-gate-globe
//
// WHAT A REAL GLOBE GIVES THE GATE. The gate reads the tile `Globe#getHeight`
// reads the height from, through `globe._getHeightTile(cartographic)` (the
// deepest tile with a rendered mesh on the position's quadtree path, drawn this
// frame or culled; `Scene/findGlobeHeightTile.js`), and only when there is
// none, the finest tile of `globe._renderedSurfaceTiles` (the getter over
// `_surface._tilesToRender`) that covers the position. It reads nothing else
// from the globe for the tile. A plain `{ _surface: { _tilesToRender } }` has
// neither member, so the gate reads no tile from it at all.
//
// WHAT IS BUILT HERE. The members are never copied: they are taken from the
// bundled class and called on the object built here. The quadtree is plain
// objects carrying what the walk reads (`rectangle`, the four `_*Child` slots,
// `data.renderedMesh`): the level-zero tiles of the tiling scheme, then, for a
// tile of that scheme (`x`, `y`, `level`), each meshless ancestor in its own
// quadrant slot; a tile that is not one of the scheme's (a hand-made
// rectangle) hangs under the level-zero tile that holds its centre, in the
// slot of the quadrant that holds it, where the walk finds it by containment.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { bundle } from "../lib/engine-stub-bundler.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENGINE_SOURCE = path.resolve(
  HERE,
  "..",
  "..",
  "..",
  "packages",
  "engine",
  "Source",
);
const GLOBE_FILE = path.join(ENGINE_SOURCE, "Scene", "Globe.js");
const CORE_DIR = path.join(ENGINE_SOURCE, "Core");

let membersPromise;

/**
 * The real `Globe.prototype` members the dive gate calls, from Globe.js
 * bundled once per process.
 *
 * @returns {Promise<{getHeightTile: Function, renderedSurfaceTiles: Function}>}
 */
export function realGlobeMembers() {
  membersPromise ??= bundle({
    path: GLOBE_FILE,
    source: fs.readFileSync(GLOBE_FILE, "utf8").replace(/\r\n/g, "\n"),
    real: ["findGlobeHeightTile", "SceneMode"],
    realDir: CORE_DIR,
  }).then((module) => {
    const prototype = module.default.prototype;
    const getter = Object.getOwnPropertyDescriptor(
      prototype,
      "_renderedSurfaceTiles",
    )?.get;
    if (typeof prototype._getHeightTile !== "function") {
      throw new Error("Globe.prototype has no _getHeightTile");
    }
    if (typeof getter !== "function") {
      throw new Error("Globe.prototype has no _renderedSurfaceTiles getter");
    }
    return {
      getHeightTile: prototype._getHeightTile,
      renderedSurfaceTiles: getter,
    };
  });
  return membersPromise;
}

function rectangleContains(rect, lon, lat) {
  return (
    lon >= rect.west &&
    lon <= rect.east &&
    lat >= rect.south &&
    lat <= rect.north
  );
}

/** The child slot of `parent` whose quadrant holds the point. */
function quadrantSlot(parent, lon, lat) {
  const r = parent.rectangle;
  const east = lon > (r.west + r.east) / 2;
  const north = lat > (r.south + r.north) / 2;
  if (north) {
    return east ? "_northeastChild" : "_northwestChild";
  }
  return east ? "_southeastChild" : "_southwestChild";
}

/**
 * Level-zero tiles of `tilingScheme` holding a path down to each of `tiles`.
 * A tile of the scheme (`x`, `y`, `level` set) gets its meshless ancestors in
 * their quadrant slots; any other tile hangs under the level-zero tile holding
 * its centre. Each tile keeps the `data` it carries; the walk returns only a
 * tile whose `data.renderedMesh` is defined.
 *
 * @param {object} tilingScheme A Cesium tiling scheme (the provider's).
 * @param {object[]} tiles The tiles the quadtree holds.
 * @returns {object[]} The level-zero tiles.
 */
export function quadtreeHolding(tilingScheme, tiles) {
  const levelZero = [];
  for (let y = 0; y < tilingScheme.getNumberOfYTilesAtLevel(0); y++) {
    for (let x = 0; x < tilingScheme.getNumberOfXTilesAtLevel(0); x++) {
      levelZero.push({
        level: 0,
        x,
        y,
        rectangle: tilingScheme.tileXYToRectangle(x, y, 0),
      });
    }
  }
  for (const tile of tiles) {
    const r = tile.rectangle;
    const lon = (r.west + r.east) / 2;
    const lat = (r.south + r.north) / 2;
    let parent = levelZero.find((t) =>
      rectangleContains(t.rectangle, lon, lat),
    );
    if (parent === undefined) {
      throw new Error("no level-zero tile holds the tile's centre");
    }
    const ofScheme =
      Number.isInteger(tile.level) &&
      Number.isInteger(tile.x) &&
      Number.isInteger(tile.y);
    if (ofScheme) {
      for (let level = 1; level < tile.level; level++) {
        const slot = quadrantSlot(parent, lon, lat);
        let child = parent[slot];
        if (child === undefined) {
          const raw = { longitude: lon, latitude: lat };
          const xy = tilingScheme.positionToTileXY(raw, level);
          child = {
            level,
            x: xy.x,
            y: xy.y,
            rectangle: tilingScheme.tileXYToRectangle(xy.x, xy.y, level),
          };
          parent[slot] = child;
        }
        parent = child;
      }
    }
    parent[quadrantSlot(parent, lon, lat)] = tile;
  }
  return levelZero;
}

/**
 * Give `target` the globe the dive gate reads: a `_surface` holding the
 * quadtree and this frame's drawn list, and the real members. Own properties
 * of `target` (a terrain provider, a water facade accessor) are kept.
 *
 * @param {object} target The object to make a globe of (returned).
 * @param {{getHeightTile: Function, renderedSurfaceTiles: Function}} members From {@link realGlobeMembers}.
 * @param {{levelZeroTiles: object[], drawn: object[]}} surface The quadtree and the drawn list.
 * @returns {object} `target`.
 */
export function asDiveGateGlobe(target, members, { levelZeroTiles, drawn }) {
  Object.defineProperty(target, "_surface", {
    value: { _levelZeroTiles: levelZeroTiles, _tilesToRender: drawn },
    writable: true,
    configurable: true,
    enumerable: true,
  });
  Object.defineProperty(target, "_getHeightTile", {
    value: members.getHeightTile,
    writable: true,
    configurable: true,
  });
  Object.defineProperty(target, "_renderedSurfaceTiles", {
    get: members.renderedSurfaceTiles,
    configurable: true,
  });
  return target;
}
