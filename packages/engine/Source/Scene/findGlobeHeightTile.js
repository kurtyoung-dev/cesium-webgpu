import defined from "../Core/defined.js";
import Rectangle from "../Core/Rectangle.js";

/**
 * Finds the tile {@link Globe#getHeight} reads the height at a position from:
 * the deepest tile with a rendered mesh on the quadtree path that contains the
 * position, whether or not the last frame drew it. The path starts at the
 * first level-zero tile that contains the position and descends through the
 * raw child fields, so no tile is created; a position on an edge shared by two
 * children belongs to the first of them in south-west, south-east, north-west,
 * north-east order. The quadtree keeps loading the tile that contains the
 * camera when the view culls it, and keeps the finer tiles it drew earlier
 * until its tile cache evicts them, so the ground beneath a camera that looks
 * away from it is still found here.
 *
 * @param {QuadtreeTile[]|undefined} levelZeroTiles The level-zero tiles of the globe's quadtree.
 * @param {Cartographic} cartographic The position.
 * @returns {QuadtreeTile|undefined} The tile, or <code>undefined</code> when there are no level-zero tiles, none contains the position, or no tile on its path has a rendered mesh.
 *
 * @private
 */
function findGlobeHeightTile(levelZeroTiles, cartographic) {
  if (!defined(levelZeroTiles)) {
    return undefined;
  }

  let tile;
  let i;

  const length = levelZeroTiles.length;
  for (i = 0; i < length; ++i) {
    tile = levelZeroTiles[i];
    if (Rectangle.contains(tile.rectangle, cartographic)) {
      break;
    }
  }

  if (i >= length) {
    return undefined;
  }

  let tileWithMesh = tile;

  while (defined(tile)) {
    tile =
      tileIfContainsCartographic(tile._southwestChild, cartographic) ||
      tileIfContainsCartographic(tile._southeastChild, cartographic) ||
      tileIfContainsCartographic(tile._northwestChild, cartographic) ||
      tile._northeastChild;

    if (
      defined(tile) &&
      defined(tile.data) &&
      defined(tile.data.renderedMesh)
    ) {
      tileWithMesh = tile;
    }
  }

  tile = tileWithMesh;

  // This tile was either rendered or culled.
  // It is sometimes useful to get a height from a culled tile,
  // e.g. when we're getting a height in order to place a billboard
  // on terrain, and the camera is looking at that same billboard.
  // The culled tile must have a valid mesh, though.
  if (
    !defined(tile) ||
    !defined(tile.data) ||
    !defined(tile.data.renderedMesh)
  ) {
    // Tile was not rendered (culled).
    return undefined;
  }

  return tile;
}

function tileIfContainsCartographic(tile, cartographic) {
  return defined(tile) && Rectangle.contains(tile.rectangle, cartographic)
    ? tile
    : undefined;
}

export default findGlobeHeightTile;
