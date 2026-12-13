import { defined } from "@cesium/core";
import {
  compileTileStyleToWGSL,
  updateTileStyleUniforms,
} from "./Model/TileStyleWGSLCompiler.js";

/**
 * @private
 */
class Cesium3DTileStyleEngine {
  constructor() {
    this._style = undefined; // The style provided by the user
    this._styleDirty = false; // true when the style is reassigned
    this._lastStyleTime = 0; // The "time" when the last style was assigned
    this._compiledWgslCache = new Map();
    this._wgslExpressionGeneration = 0;
  }

  makeDirty() {
    this._styleDirty = true;
    this._compiledWgslCache.clear();
    ++this._wgslExpressionGeneration;
  }

  resetDirty() {
    this._styleDirty = false;
  }

  /**
   * Lazily compiles and caches the declarative `show`, `color`, and `pointSize`
   * expressions of the active {@link Cesium3DTileStyle} into a parameterized
   * WGSL snippet for the given tile metadata schema. Parameterized `$param`
   * uniform values update in O(1) without recompiling the shader.
   *
   * @param {Array<{propertyId: string, fieldName: string, wgslType: string}>} [properties]
   * @param {Record<string, number>} [uniformValues]
   * @returns {object|undefined}
   */
  getCompiledWgslStyle(properties = [], uniformValues = undefined) {
    if (!defined(this._style)) {
      return undefined;
    }
    const rawStyle = this._style.style ?? this._style;
    if (!defined(rawStyle)) {
      return undefined;
    }

    let schemaKey = "";
    for (let i = 0; i < properties.length; ++i) {
      const p = properties[i];
      schemaKey += `${p.propertyId}:${p.fieldName}:${p.wgslType}|`;
    }

    let compiled = this._compiledWgslCache.get(schemaKey);
    if (!defined(compiled)) {
      compiled = compileTileStyleToWGSL({
        show: rawStyle.show,
        color: rawStyle.color,
        pointSize: rawStyle.pointSize,
        properties,
        uniformValues,
      });
      compiled.schemaKey = schemaKey;
      this._compiledWgslCache.set(schemaKey, compiled);
    } else if (defined(uniformValues) && compiled.compilable) {
      updateTileStyleUniforms(compiled, uniformValues);
    }

    return compiled;
  }

  /**
   * Return the active compiled WGSL style entry matching `schemaKey` (or the
   * sole active compiled entry when `schemaKey` is omitted), or `undefined`
   * otherwise.
   *
   * @param {string} [schemaKey]
   * @returns {object|undefined}
   */
  getActiveCompiledWgslStyle(schemaKey = undefined) {
    if (!defined(this._style)) {
      return undefined;
    }
    if (typeof schemaKey === "string") {
      const exact = this._compiledWgslCache.get(schemaKey);
      return exact?.compilable === true ? exact : undefined;
    }
    for (const compiled of this._compiledWgslCache.values()) {
      if (compiled?.compilable === true) {
        return compiled;
      }
    }
    return undefined;
  }

  /**
   * Updates `$param` uniform values across all cached WGSL style compilations
   * in O(1) without triggering CPU per-feature restyling.
   *
   * @param {Record<string, number>} values
   */
  updateWgslStyleParameters(values) {
    if (!defined(values)) {
      return;
    }
    for (const compiled of this._compiledWgslCache.values()) {
      if (compiled.compilable) {
        updateTileStyleUniforms(compiled, values);
      }
    }
  }

  applyStyle(tileset) {
    if (!defined(tileset.root)) {
      return;
    }

    if (defined(this._style) && !this._style._ready) {
      return;
    }

    const styleDirty = this._styleDirty;

    if (styleDirty) {
      // Increase "time", so the style is applied to all visible tiles
      ++this._lastStyleTime;
    }

    const lastStyleTime = this._lastStyleTime;
    const statistics = tileset._statistics;

    // If a new style was assigned, loop through all the visible tiles; otherwise, loop through
    // only the tiles that are newly visible, i.e., they are visible this frame, but were not
    // visible last frame.  In many cases, the newly selected tiles list will be short or empty.
    const tiles = styleDirty
      ? tileset._selectedTiles
      : tileset._selectedTilesToStyle;
    // PERFORMANCE_IDEA: does mouse-over picking basically trash this?  We need to style on
    // pick, for example, because a feature's show may be false.

    const length = tiles.length;
    for (let i = 0; i < length; ++i) {
      const tile = tiles[i];
      if (tile.lastStyleTime !== lastStyleTime) {
        // Apply the style to this tile if it wasn't already applied because:
        //   1) the user assigned a new style to the tileset
        //   2) this tile is now visible, but it wasn't visible when the style was first assigned
        const content = tile.content;
        tile.lastStyleTime = lastStyleTime;
        content.applyStyle(this._style);
        statistics.numberOfFeaturesStyled += content.featuresLength;
        ++statistics.numberOfTilesStyled;
      }
    }
  }

  get style() {
    return this._style;
  }

  set style(value) {
    if (value === this._style) {
      return;
    }
    this._style = value;
    this._styleDirty = true;
    this._compiledWgslCache.clear();
    ++this._wgslExpressionGeneration;
  }
}

export default Cesium3DTileStyleEngine;
