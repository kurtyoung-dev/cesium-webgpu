// @ts-check

import { Color, Frozen, IndexDatatype, assert, defined } from "@cesium/core";
import BufferPrimitiveCollection from "./BufferPrimitiveCollection.js";
import BufferPolygon from "./BufferPolygon.js";
import BufferPolyline from "./BufferPolyline.js";
import BufferPolylineCollection from "./BufferPolylineCollection.js";
import BufferPolylineMaterial from "./BufferPolylineMaterial.js";
import renderPolygons from "./renderBufferPolygonCollection.js";
import BufferPolygonMaterial from "./BufferPolygonMaterial.js";
import FeatureRendererKey from "../Renderer/FeatureRendererKey.js";

/** @import { Intersection, TypedArray, TypedArrayConstructor } from "@cesium/core"; */
/** @import FrameState from "./FrameState.js" */
/** @import { BufferPrimitiveChangeTracker, BufferPrimitiveOptions, BufferPrimitiveCollectionOptions } from "./BufferPrimitiveCollection.js"; */
/** @import { FeatureRenderer } from "../Renderer/GraphicsContext.js"; */

const { DirtyFlags, Error } = BufferPrimitiveCollection;
const { ERR_CAPACITY } = Error;

const polygonScratch = new BufferPolygon();

// FEAT-BUFFERPOLYGON-OUTLINE — module-level scratch for the outline sync
// (flyweight pattern; the sync is single-threaded per frame and never
// re-enters).
const scratchOutlinePolygon = new BufferPolygon();
const scratchOutlinePolygonMaterial = new BufferPolygonMaterial();
const scratchOutlinePolyline = new BufferPolyline();
const scratchOutlinePolylineMaterial = new BufferPolylineMaterial();

/**
 * @typedef {object} BufferPolygonOptions
 * @property {BufferPolygonMaterial} [material=BufferPolygonMaterial.DEFAULT_MATERIAL]
 * @property {TypedArray} [positions]
 * @property {TypedArray} [holes]
 * @property {TypedArray} [triangles]
 * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
 */

/**
 * @typedef {object} BufferPolygonCollectionOptions
 * @property {number} [holeCountMax=BufferPrimitiveCollection.DEFAULT_CAPACITY] Maximum number of holes.
 * @property {number} [triangleCountMax=BufferPrimitiveCollection.DEFAULT_CAPACITY] Maximum number of triangles.
 * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
 */

/**
 * Collection of polygons held in ArrayBuffer storage for performance and memory optimization.
 *
 * <p>Default buffer memory allocation is arbitrary, and collections cannot be resized,
 * so specific per-buffer capacities should be provided in the collection
 * constructor when available.</p>
 *
 * @example
 * import earcut from "earcut";
 *
 * const collection = new BufferPolygonCollection({
 *   primitiveCountMax: 1024,
 *   vertexCountMax: 4096,
 *   holeCountMax: 1024,
 *   triangleCountMax: 2048,
 * });
 *
 * const polygon = new BufferPolygon();
 * const positions = [ ... ];
 * const holes = [ ... ];
 * const material = new BufferPolygonMaterial({color: Color.WHITE});
 *
 * // Create a new polygon, temporarily bound to 'polygon' local variable.
 * collection.add({
 *   positions: new Float64Array(positions),
 *   holes: new Uint32Array(holes),
 *   triangles: new Uint32Array(earcut(positions, holes, 3)),
 *   material
 * }, polygon);
 *
 * // Iterate over all polygons in collection, temporarily binding 'polygon'
 * // local variable to each, and updating polygon material.
 * for (let i = 0; i < collection.primitiveCount; i++) {
 *   collection.get(i, polygon);
 *   polygon.setMaterial(material);
 * }
 *
 * @see BufferPolygon
 * @see BufferPolygonMaterial
 * @see BufferPrimitiveCollection
 * @extends BufferPrimitiveCollection<BufferPolygon>
 * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
 */
class BufferPolygonCollection extends BufferPrimitiveCollection {
  /**
   * @param {Intersection<BufferPrimitiveCollectionOptions, BufferPolygonCollectionOptions>} [options]
   */
  constructor(options = Frozen.EMPTY_OBJECT) {
    super(options);

    /**
     * @type {number}
     * @ignore
     */
    this._holeCount = 0;

    /**
     * @type {number}
     * @protected
     * @ignore
     */
    this._holeCountMax =
      options.holeCountMax ?? BufferPrimitiveCollection.DEFAULT_CAPACITY;

    /**
     * @type {TypedArray}
     * @ignore
     */
    this._holeIndexView = null;

    /**
     * @type {number}
     * @ignore
     */
    this._triangleCount = 0;

    /**
     * @type {number}
     * @protected
     * @ignore
     */
    this._triangleCountMax =
      options.triangleCountMax ?? BufferPrimitiveCollection.DEFAULT_CAPACITY;

    /**
     * @type {TypedArray}
     * @ignore
     */
    this._triangleIndexView = null;

    /**
     * FEAT-BUFFERPOLYGON-OUTLINE — internal stroke collection rendering
     * polygon outlines (material `outlineWidth > 0`) as closed
     * {@link BufferPolyline} rings: one polyline per outer ring plus one per
     * hole. Reusing the BufferPolyline stroke path keeps outline rendering
     * consistent across backends (WebGL + WebGPU) and scene modes without any
     * new shader code. Stays <code>null</code> while no polygon in the
     * collection has an outline, so the default (outlineWidth = 0) path
     * allocates nothing and renders identically to a collection without
     * outline support.
     *
     * @type {BufferPolylineCollection|null}
     * @ignore
     */
    this._outlineCollection = null;

    /**
     * Backend feature renderer last used to render
     * <code>_outlineCollection</code>, captured so teardown can release the
     * internal collection's backend cache (mirrors the `_featureRenderer`
     * pattern used by other collections).
     *
     * @type {FeatureRenderer|undefined}
     * @ignore
     */
    this._outlineFeatureRenderer = undefined;

    /**
     * @type {BufferPrimitiveChangeTracker|undefined}
     * @ignore
     */
    this._outlineChangeTracker = this._addChangeTracker();

    this._allocateHoleIndexBuffer();
    this._allocateTriangleIndexBuffer();
  }

  _getCollectionClass() {
    return BufferPolygonCollection;
  }

  _getPrimitiveClass() {
    return BufferPolygon;
  }

  _getMaterialClass() {
    return BufferPolygonMaterial;
  }

  /////////////////////////////////////////////////////////////////////////////
  // COLLECTION LIFECYCLE

  /**
   * @private
   * @ignore
   */
  _allocateHoleIndexBuffer() {
    // @ts-expect-error Requires https://github.com/CesiumGS/cesium/pull/13203.
    this._holeIndexView = IndexDatatype.createTypedArray(
      this._positionCountMax,
      this._holeCountMax,
    );
  }

  /**
   * @private
   * @ignore
   */
  _allocateTriangleIndexBuffer() {
    // @ts-expect-error Requires https://github.com/CesiumGS/cesium/pull/13203.
    this._triangleIndexView = IndexDatatype.createTypedArray(
      this._positionCountMax,
      this._triangleCountMax * 3,
    );
  }

  /**
   * Duplicates the contents of this collection into the result collection.
   * Result collection is not resized, and must contain enough space for all
   * primitives in the source collection. Existing polygons in the result
   * collection will be overwritten.
   *
   * <p>Useful when allocating more space for a collection that has reached its
   * capacity, and efficiently transferring polygons to the new collection.</p>
   *
   * @example
   * const result = new BufferPolygonCollection({ ... }); // allocate larger 'result' collection
   * BufferPolygonCollection.clone(collection, result);   // copy polygons from 'collection' into 'result'
   *
   * @param {BufferPolygonCollection} collection
   * @param {BufferPolygonCollection} result
   * @param {function(BufferPolygon, number): boolean} [predicate] When provided, only polygons for which this returns <code>true</code> are copied. Surviving polygons are compacted into contiguous indices.
   * @returns {BufferPolygonCollection}
   */
  static clone(collection, result, predicate) {
    super.clone(collection, result, predicate);

    // Base class's filtered clone uses PrimitiveClass.clone, which handles holes and triangles, so just return the result.
    if (defined(predicate)) {
      return result;
    }

    //>>includeStart('debug', pragmas.debug);
    assert(collection.holeCount <= result.holeCountMax, ERR_CAPACITY);
    assert(collection.triangleCount <= result.triangleCountMax, ERR_CAPACITY);
    //>>includeEnd('debug');

    this._copySubArray(
      collection._holeIndexView,
      result._holeIndexView,
      collection.holeCount,
    );

    this._copySubArray(
      collection._triangleIndexView,
      result._triangleIndexView,
      collection._triangleCount * 3,
    );

    result._holeCount = collection._holeCount;
    result._triangleCount = collection._triangleCount;

    return result;
  }

  /**
   * Returns a copy of the given collection, overriding any constructor options
   * provided. Omitted options are inherited from the source collection. Any
   * resized buffers must be large enough to hold every polygon.
   *
   * @param {BufferPolygonCollection} collection Source collection to copy.
   * @param {Intersection<BufferPrimitiveCollectionOptions, BufferPolygonCollectionOptions>} [options] Constructor options to override. Omitted options are inherited from the source collection.
   * @param {function(BufferPolygon, number): boolean} [predicate] When provided, only polygons for which this returns <code>true</code> are copied. Surviving polygons are compacted into contiguous indices.
   * @returns {BufferPolygonCollection}
   * @override
   */
  static fromCollection(collection, options, predicate) {
    return /** @type {BufferPolygonCollection} */ (
      super.fromCollection(collection, options, predicate)
    );
  }

  /**
   * @param {Intersection<BufferPrimitiveCollectionOptions, BufferPolygonCollectionOptions>} [options]
   * @returns {BufferPolygonCollection}
   * @override
   * @ignore
   */
  _cloneEmpty(options = Frozen.EMPTY_OBJECT) {
    return new BufferPolygonCollection({
      holeCountMax: this.holeCountMax,
      triangleCountMax: this.triangleCountMax,
      ...this._cloneEmptyBaseArgs(options),
    });
  }

  /**
   * @param {BufferPolygonCollection} src
   * @param {BufferPolygonCollection} dst
   * @override
   * @ignore
   */
  static _replaceBuffers(src, dst) {
    super._replaceBuffers(src, dst);
    dst._holeIndexView = src._holeIndexView;
    dst._triangleIndexView = src._triangleIndexView;
  }

  /////////////////////////////////////////////////////////////////////////////
  // PRIMITIVE LIFECYCLE

  /**
   * Adds a new polygon to the collection, with the specified options. A
   * {@link BufferPolygon} instance is linked to the new polygon, using
   * the 'result' argument if given, or a new instance if not. For repeated
   * calls, prefer to reuse a single BufferPolygon instance rather than
   * allocating a new instance on each call.
   *
   * @param {Intersection<BufferPrimitiveOptions, BufferPolygonOptions>} options
   * @param {BufferPolygon} result
   * @returns {BufferPolygon}
   * @override
   */
  add(options, result = new BufferPolygon()) {
    super.add(options, result);

    const vertexOffset = this._positionCount;
    result._setUint32(BufferPolygon.Layout.POSITION_OFFSET_U32, vertexOffset);
    result._setUint32(BufferPolygon.Layout.POSITION_COUNT_U32, 0);

    const holeOffset = this._holeCount;
    result._setUint32(BufferPolygon.Layout.HOLE_OFFSET_U32, holeOffset);
    result._setUint32(BufferPolygon.Layout.HOLE_COUNT_U32, 0);

    const triangleOffset = this._triangleCount;
    result._setUint32(BufferPolygon.Layout.TRIANGLE_OFFSET_U32, triangleOffset);
    result._setUint32(BufferPolygon.Layout.TRIANGLE_COUNT_U32, 0);

    if (defined(options.positions)) {
      result.setPositions(options.positions);
    }

    if (defined(options.holes)) {
      result.setHoles(options.holes);
    }

    if (defined(options.triangles)) {
      result.setTriangles(options.triangles);
    }

    return result;
  }

  /////////////////////////////////////////////////////////////////////////////
  // RENDER

  /**
   * @param {FrameState} frameState
   * @ignore
   */
  update(frameState) {
    super.update(frameState);

    if (this._isRendered(frameState)) {
      // FEAT-BUFFERPOLYGON-OUTLINE — sync + render outline strokes BEFORE the
      // fill renderer below consumes (and resets) the collection's dirty
      // range. No-op while every polygon material has outlineWidth = 0.
      this._updateOutlines(frameState);

      const fr = frameState.context.getFeatureRenderer(
        FeatureRendererKey.BUFFER_POLYGON_COLLECTION,
      );
      if (fr) {
        // Cached so destroy() (BufferPrimitiveCollection, C-16) can release
        // this collection's WebGPU buffers. Distinct from
        // `_outlineFeatureRenderer`, which tracks the nested outline
        // collection's own FR.
        this._featureRenderer = fr;
        fr.update(this, frameState);
        return;
      }
      this._renderContext = renderPolygons(
        this,
        frameState,
        this._renderContext,
      );
    }
  }

  /**
   * Synchronizes and renders the outline stroke collection. Outlines reuse
   * the BufferPolyline stroke path (shipped + parity-verified on both
   * backends) rather than a polygon-shader edge factor: each ring of a
   * polygon whose material has <code>outlineWidth &gt; 0</code> is stroked as
   * one closed polyline in <code>outlineColor</code> at
   * <code>outlineWidth</code> px.
   *
   * @param {FrameState} frameState
   * @private
   * @ignore
   */
  _updateOutlines(frameState) {
    if (
      defined(this._outlineChangeTracker) &&
      this._outlineChangeTracker.count > 0
    ) {
      this._syncOutlines();
      this._makeClean(this._outlineChangeTracker);
    }

    const outlines = this._outlineCollection;
    if (!defined(outlines)) {
      return;
    }

    // Remember the backend renderer the internal collection's update() will
    // dispatch to, so _destroyOutlineCollection() can release its backend
    // cache (BufferPrimitiveCollection#destroy only releases the WebGL
    // renderContext).
    this._outlineFeatureRenderer = frameState.context.getFeatureRenderer(
      FeatureRendererKey.BUFFER_POLYLINE_COLLECTION,
    );

    outlines.update(frameState);
  }

  /**
   * Rebuilds the internal outline stroke collection from the current polygon
   * materials and ring topology.
   *
   * <p>Batch granularity (honest): outlines are derived data — ANY dirty
   * polygon rebuilds ALL outline strokes (reallocation + full re-upload).
   * Per-polygon outline settings are honored (each ring carries its owning
   * polygon's <code>outlineColor</code>/<code>outlineWidth</code>), but edits
   * are coarser-grained than the fill path's dirty-range updates. Incremental
   * per-ring updates can be added later without changing the API.</p>
   *
   * @private
   * @ignore
   */
  _syncOutlines() {
    const primitiveCount = this.primitiveCount;

    // Pass 1 — measure: closed rings to stroke and their total vertex count
    // (ring vertices + 1 closing vertex each).
    let ringCount = 0;
    let ringVertexCount = 0;
    for (let i = 0; i < primitiveCount; i++) {
      this.get(i, scratchOutlinePolygon);
      scratchOutlinePolygon.getMaterial(scratchOutlinePolygonMaterial);
      if (scratchOutlinePolygonMaterial.outlineWidth <= 0) {
        continue;
      }
      const ringTotal = scratchOutlinePolygon.holeCount + 1;
      for (let r = 0; r < ringTotal; r++) {
        const count =
          r === 0
            ? scratchOutlinePolygon.outerVertexCount
            : scratchOutlinePolygon.getHoleVertexCount(r - 1);
        if (count < 2) {
          // Degenerate ring — nothing to stroke.
          continue;
        }
        ringCount++;
        ringVertexCount += count + 1;
      }
    }

    // Default / all-outlines-off path: allocate nothing, render nothing.
    if (ringCount === 0) {
      this._destroyOutlineCollection();
      return;
    }

    // Full rebuild — see the batch-granularity note in the JSDoc above.
    this._destroyOutlineCollection();
    const outlines = new BufferPolylineCollection({
      primitiveCountMax: ringCount,
      vertexCountMax: ringVertexCount,
      positionDatatype: this._positionDatatype,
      positionNormalized: this._positionNormalized,
      modelMatrix: this._modelMatrix,
      blendOption: this._blendOption,
      // Outline strokes are not independently pickable — picking a polygon
      // hits its fill.
      allowPicking: false,
    });

    // Pass 2 — one closed polyline per ring, in the owning polygon's outline
    // color/width.
    for (let i = 0; i < primitiveCount; i++) {
      this.get(i, scratchOutlinePolygon);
      scratchOutlinePolygon.getMaterial(scratchOutlinePolygonMaterial);
      const outlineWidth = scratchOutlinePolygonMaterial.outlineWidth;
      if (outlineWidth <= 0) {
        continue;
      }

      Color.clone(
        scratchOutlinePolygonMaterial.outlineColor,
        scratchOutlinePolylineMaterial.color,
      );
      scratchOutlinePolylineMaterial.width = outlineWidth;

      const show = scratchOutlinePolygon.show;
      const featureId = scratchOutlinePolygon.featureId;
      const ringTotal = scratchOutlinePolygon.holeCount + 1;
      for (let r = 0; r < ringTotal; r++) {
        const ring =
          r === 0
            ? scratchOutlinePolygon.getOuterPositions()
            : scratchOutlinePolygon.getHolePositions(r - 1);
        const count = ring.length / 3;
        if (count < 2) {
          continue;
        }
        const RingArray = /** @type {TypedArrayConstructor} */ (
          ring.constructor
        );
        const closed = new RingArray((count + 1) * 3);
        closed.set(ring);
        // Repeat the first vertex so the stroke closes the ring.
        closed[count * 3] = ring[0];
        closed[count * 3 + 1] = ring[1];
        closed[count * 3 + 2] = ring[2];
        outlines.add(
          {
            positions: closed,
            material: scratchOutlinePolylineMaterial,
            show,
            featureId,
          },
          scratchOutlinePolyline,
        );
      }
    }

    this._outlineCollection = outlines;
  }

  /**
   * Destroys the internal outline stroke collection, releasing both the
   * WebGL render context (via the collection's own destroy()) and any
   * backend feature-renderer cache.
   *
   * @private
   * @ignore
   */
  _destroyOutlineCollection() {
    const outlines = this._outlineCollection;
    if (!defined(outlines)) {
      return;
    }
    const fr = this._outlineFeatureRenderer;
    if (defined(fr) && defined(fr.destroy)) {
      fr.destroy(outlines);
    }
    outlines.destroy();
    this._outlineCollection = null;
  }

  /**
   * Destroys collection and its GPU resources.
   * @override
   */
  destroy() {
    if (defined(this._outlineChangeTracker)) {
      this._removeChangeTracker(this._outlineChangeTracker);
      this._outlineChangeTracker = undefined;
    }
    this._destroyOutlineCollection();
    super.destroy();
  }

  /////////////////////////////////////////////////////////////////////////////
  // ACCESSORS

  /**
   * Total byte length of buffers owned by this collection. Includes any unused
   * space allocated by {@link primitiveCountMax}, even if no polygons have
   * yet been added in that space.
   *
   * @type {number}
   * @readonly
   * @override
   */
  get byteLength() {
    return (
      super.byteLength +
      this._holeIndexView.byteLength +
      this._triangleIndexView.byteLength
    );
  }

  /**
   * Number of holes in collection. Must be <= {@link holeCountMax}.
   *
   * @type {number}
   * @readonly
   */
  get holeCount() {
    return this._holeCount;
  }

  /**
   * Maximum number of holes in collection. Must be >= {@link holeCount}.
   *
   * @type {number}
   * @readonly
   * @default {@link BufferPrimitiveCollection.DEFAULT_CAPACITY}
   */
  get holeCountMax() {
    return this._holeCountMax;
  }

  /**
   * Number of triangles in collection. Must be <= {@link triangleCountMax}.
   *
   * @type {number}
   * @readonly
   */
  get triangleCount() {
    return this._triangleCount;
  }

  /**
   * Maximum number of triangles in collection. Must be >= {@link triangleCount}.
   *
   * @type {number}
   * @readonly
   * @default {@link BufferPrimitiveCollection.DEFAULT_CAPACITY}
   */
  get triangleCountMax() {
    return this._triangleCountMax;
  }

  /**
   * Updates vertex positions over the specified range of primitives. For
   * position-only updates to many primitives, `setPositions()` is more
   * efficient than updating each primitive individually.
   *
   * Argument `positions` must contain the same total number of vertices as the
   * target primitive range; vertices cannot be added/removed by this method.
   *
   * @param {TypedArray} positions
   * @param {number} primitiveOffset
   * @param {number} primitiveCount
   */
  setPositions(positions, primitiveOffset, primitiveCount) {
    const polygon = polygonScratch;

    this.get(primitiveOffset, polygon);
    const vertexOffset = polygon.vertexOffset;

    this.get(primitiveOffset + primitiveCount - 1, polygon);
    const vertexCount =
      polygon.vertexOffset + polygon.vertexCount - vertexOffset;

    //>>includeStart('debug', pragmas.debug);
    const srcConstructor = positions.constructor;
    const dstConstructor = this._positionView.constructor;
    assert(dstConstructor === srcConstructor, "Invalid array type");
    assert(vertexCount * 3 === positions.length, "Invalid array length");
    assert(
      primitiveOffset + primitiveCount <= this._primitiveCount,
      "Invalid primitive range",
    );
    //>>includeEnd('debug');

    this._positionView.set(positions, vertexOffset * 3);

    this._makeDirty(DirtyFlags.GEOMETRY, primitiveOffset, primitiveCount);
    this._makeDirtyBoundingVolume();
  }
}
export default BufferPolygonCollection;
