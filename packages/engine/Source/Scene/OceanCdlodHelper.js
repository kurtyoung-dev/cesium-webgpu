import { defined, Ellipsoid } from "@cesium/core";
import {
  CDLOD_DEFAULT_MAX_LEAVES,
  CDLOD_MAX_GPU_NODES,
  CDLOD_MAX_INDIRECT_CANDIDATES,
  CDLOD_MAX_LEVEL,
  EllipsoidalOceanQuadtree,
  HULL_EXCLUSION_STRIDE_FLOATS,
  MAX_OCEAN_HULL_EXCLUSIONS,
  packOceanHullExclusions,
} from "./EllipsoidalOceanQuadtree.js";

/**
 * Modular whole-Earth ellipsoidal CDLOD quadtree state, per-frame selection,
 * hull OBB wave-exclusion management, and `@experimental` API descriptors for
 * {@link OceanSurfacePrimitive} and {@link GlobeWaterOcean}.
 *
 * @module OceanCdlodHelper
 * @private
 */

function clampCdlodMaxNodes(value, gpuIndirect = false) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return CDLOD_DEFAULT_MAX_LEAVES;
  }
  const upper = gpuIndirect
    ? CDLOD_MAX_INDIRECT_CANDIDATES
    : CDLOD_MAX_GPU_NODES;
  return Math.max(16, Math.min(upper, Math.floor(value)));
}

function clampCdlodMaxLevel(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return CDLOD_MAX_LEVEL;
  }
  return Math.max(1, Math.min(CDLOD_MAX_LEVEL, Math.floor(value)));
}

const AUTO_CDLOD_ENGAGE_HEIGHT_M = 8000.0;
const AUTO_CDLOD_RELEASE_HEIGHT_M = 6000.0;

export function resolveEffectiveWholeEarthCdlod(primitive, heightAboveSeaM) {
  if (primitive._wholeEarthCdlod === true) {
    primitive._effectiveWholeEarthCdlod = true;
    return true;
  }
  if (primitive._autoWholeEarthCdlod !== true) {
    primitive._effectiveWholeEarthCdlod = false;
    return false;
  }
  const prev = primitive._effectiveWholeEarthCdlod === true;
  const next = prev
    ? heightAboveSeaM >= AUTO_CDLOD_RELEASE_HEIGHT_M
    : heightAboveSeaM >= AUTO_CDLOD_ENGAGE_HEIGHT_M;
  primitive._effectiveWholeEarthCdlod = next;
  return next;
}

export function initOceanCdlodState(primitive, options) {
  primitive._wholeEarthCdlod = options.wholeEarthCdlod === true;
  primitive._autoWholeEarthCdlod = options.autoWholeEarthCdlod === true;
  primitive._effectiveWholeEarthCdlod = primitive._wholeEarthCdlod;
  primitive._gpuIndirectCull = options.gpuIndirectCull === true;
  primitive._cdlodOccupancyTexture = options.cdlodOccupancyTexture ?? null;
  primitive._cdlodMaxNodes = clampCdlodMaxNodes(
    options.cdlodMaxNodes,
    primitive._gpuIndirectCull,
  );
  primitive._cdlodMaxLevel = clampCdlodMaxLevel(options.cdlodMaxLevel);
  primitive._harmonicTideModel = options.harmonicTideModel;
  primitive._cdlodQuadtree = undefined;
  primitive._cdlodLeafCount = 0;
  primitive._cdlodNodeData = undefined;
  primitive._hullExclusions = Array.isArray(options.hullExclusions)
    ? options.hullExclusions.slice(0, MAX_OCEAN_HULL_EXCLUSIONS)
    : [];
  primitive._hullExclusionData = new Float32Array(
    MAX_OCEAN_HULL_EXCLUSIONS * HULL_EXCLUSION_STRIDE_FLOATS,
  );
  primitive._hullExclusionCount = 0;
}

export function updateOceanCdlodFrame(
  primitive,
  frameState,
  cameraPos,
  ellipsoid,
) {
  const activeEllipsoid = ellipsoid ?? Ellipsoid.WGS84;
  primitive._hullExclusionCount = packOceanHullExclusions(
    primitive._hullExclusions,
    activeEllipsoid,
    primitive._hullExclusionData,
  );

  if (
    primitive._wholeEarthCdlod !== true &&
    primitive._effectiveWholeEarthCdlod !== true
  ) {
    primitive._cdlodLeafCount = 0;
    return;
  }

  if (!defined(primitive._cdlodQuadtree)) {
    primitive._cdlodQuadtree = new EllipsoidalOceanQuadtree({
      maxLevel: primitive._cdlodMaxLevel,
      maxLeaves: primitive._cdlodMaxNodes,
    });
    if (
      typeof window !== "undefined" &&
      typeof window.location?.href === "string" &&
      /^https?:/i.test(window.location.href)
    ) {
      void primitive._cdlodQuadtree.loadWasm();
    }
  }

  const submergedDepthM = primitive._cameraSubmergedDepthM ?? 0.0;
  const submerged = submergedDepthM > 0.05;
  const leaves = primitive._cdlodQuadtree.selectNodes({
    cameraPositionWC: cameraPos,
    ellipsoid: activeEllipsoid,
    time: frameState?.time,
    tideModel: primitive._harmonicTideModel,
    tideAtlas: primitive._tideAtlas,
    tideCallback: primitive._tideCallback,
    tideEnabled: primitive._tideEnabled,
    tideExaggeration: primitive._tideExaggeration,
    surgeHeightMeters: primitive._surgeHeightM,
    verticalDatum: primitive._resolvedVerticalDatum,
    geoidUndulationMeters:
      primitive._resolvedVerticalDatum === "GEOID" ||
      primitive._resolvedVerticalDatum === "geoid"
        ? undefined
        : primitive._geoidUndulationM,
    verticalExaggeration: frameState?.verticalExaggeration,
    verticalExaggerationRelativeHeight:
      frameState?.verticalExaggerationRelativeHeight,
    maxLevel: primitive._cdlodMaxLevel,
    maxLeaves: primitive._cdlodMaxNodes,
    cullingVolume:
      primitive._gpuIndirectCull === true
        ? undefined
        : frameState?.cullingVolume,
    maxDistanceMeters: submerged
      ? Math.max(900.0, submergedDepthM * 80.0)
      : undefined,
    sortFrontToBack: submerged,
  });
  primitive._cdlodLeafCount = leaves.length;
  primitive._cdlodNodeData = primitive._cdlodQuadtree.packedGpuData;
}

export function addHullExclusionEntry(list, hull) {
  if (
    !defined(hull) ||
    !(hull.halfLengthMeters > 0.0) ||
    !(hull.halfBeamMeters > 0.0)
  ) {
    return false;
  }
  if (defined(hull.id)) {
    const existingIdx = list.findIndex((item) => item && item.id === hull.id);
    if (existingIdx >= 0) {
      list[existingIdx] = hull;
      return true;
    }
  }
  if (list.length >= MAX_OCEAN_HULL_EXCLUSIONS) {
    list.shift();
  }
  list.push(hull);
  return true;
}

export function removeHullExclusionEntry(list, idOrHull) {
  if (!defined(idOrHull)) {
    return false;
  }
  const idx = list.findIndex(
    (item) =>
      item === idOrHull ||
      (typeof idOrHull === "string" && item && item.id === idOrHull),
  );
  if (idx < 0) {
    return false;
  }
  list.splice(idx, 1);
  return true;
}

export function attachOceanPrimitiveCdlodApi(OceanSurfacePrimitive) {
  Object.defineProperties(OceanSurfacePrimitive.prototype, {
    /**
     * WebGPU only. Enables whole-Earth WGS84 ellipsoidal CDLOD quadtree
     * ocean rendering (`ShaderDefineExt.OCEAN_ELLIPSOIDAL_CDLOD`) from sea
     * level to orbital altitudes.
     * @memberof OceanSurfacePrimitive.prototype
     * @type {boolean}
     * @default false
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    wholeEarthCdlod: {
      get: function () {
        return this._wholeEarthCdlod === true;
      },
      set: function (v) {
        const next = v === true;
        if (next !== this._wholeEarthCdlod) {
          this._wholeEarthCdlod = next;
          this._effectiveWholeEarthCdlod =
            next || this._effectiveWholeEarthCdlod === true;
          if (!next && this._autoWholeEarthCdlod !== true) {
            this._effectiveWholeEarthCdlod = false;
            this._cdlodLeafCount = 0;
          }
        }
      },
    },
    /**
     * WebGPU only. Automatically transitions between the near-surface planar
     * FFT patch below 6 km and whole-Earth ellipsoidal CDLOD above 8 km up to
     * orbital altitudes.
     * @memberof OceanSurfacePrimitive.prototype
     * @type {boolean}
     * @default false
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    autoWholeEarthCdlod: {
      get: function () {
        return this._autoWholeEarthCdlod === true;
      },
      set: function (v) {
        const next = v === true;
        if (next !== this._autoWholeEarthCdlod) {
          this._autoWholeEarthCdlod = next;
          if (!next && this._wholeEarthCdlod !== true) {
            this._effectiveWholeEarthCdlod = false;
            this._cdlodLeafCount = 0;
          }
        }
      },
    },
    /**
     * WebGPU only. Maximum active quadtree leaf patches drawn per frame when
     * `wholeEarthCdlod` is enabled (`16..128`).
     * @memberof OceanSurfacePrimitive.prototype
     * @type {number}
     * @default 116
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    cdlodMaxNodes: {
      get: function () {
        return this._cdlodMaxNodes;
      },
      set: function (v) {
        this._cdlodMaxNodes = clampCdlodMaxNodes(
          v,
          this._gpuIndirectCull === true,
        );
      },
    },
    /**
     * WebGPU only. Opt-in GPU candidate culling and `drawIndexedIndirect`
     * stream compaction (`ShaderSourceId.OCEAN_CDLOD_INDIRECT`) when
     * `wholeEarthCdlod` is enabled.
     * @memberof OceanSurfacePrimitive.prototype
     * @type {boolean}
     * @default false
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    gpuIndirectCull: {
      get: function () {
        return this._gpuIndirectCull === true;
      },
      set: function (v) {
        this._gpuIndirectCull = v === true;
        this._cdlodMaxNodes = clampCdlodMaxNodes(
          this._cdlodMaxNodes,
          this._gpuIndirectCull,
        );
      },
    },
    /**
     * WebGPU only. Optional harmonic tide model (`evaluateHeight` /
     * `HarmonicTideModel`) used for 4-corner CDLOD quadtree tide evaluation.
     * @memberof OceanSurfacePrimitive.prototype
     * @type {object|undefined}
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    harmonicTideModel: {
      get: function () {
        return this._harmonicTideModel;
      },
      set: function (v) {
        this._harmonicTideModel = v;
      },
    },
    /**
     * WebGPU only. Active ship waterplane OBB wave-exclusion descriptors
     * (`<= 8` hulls) suppressing interior ocean waves when `wholeEarthCdlod`
     * is enabled.
     * @memberof OceanSurfacePrimitive.prototype
     * @type {ReadonlyArray<object>}
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    hullExclusions: {
      get: function () {
        return this._hullExclusions;
      },
      set: function (v) {
        this._hullExclusions = Array.isArray(v)
          ? v.slice(0, MAX_OCEAN_HULL_EXCLUSIONS)
          : [];
      },
    },
  });

  OceanSurfacePrimitive.prototype.addHullExclusion = function (hull) {
    return addHullExclusionEntry(this._hullExclusions, hull);
  };

  OceanSurfacePrimitive.prototype.removeHullExclusion = function (idOrHull) {
    return removeHullExclusionEntry(this._hullExclusions, idOrHull);
  };

  OceanSurfacePrimitive.prototype.clearHullExclusions = function () {
    this._hullExclusions.length = 0;
  };
}

export function initGlobeWaterOceanCdlodFacade(facade) {
  facade._wholeEarthCdlod = false;
  facade._autoWholeEarthCdlod = false;
  facade._gpuIndirectCull = false;
  facade._multiRateCascades = false;
  facade._cdlodMaxNodes = CDLOD_DEFAULT_MAX_LEAVES;
  facade._harmonicTideModel = undefined;
  facade._hullExclusions = [];
}

export function syncGlobeWaterOceanCdlodToPrimitive(facade, primitive) {
  if (!defined(primitive)) {
    return;
  }
  primitive.wholeEarthCdlod = facade._wholeEarthCdlod;
  primitive.autoWholeEarthCdlod = facade._autoWholeEarthCdlod === true;
  primitive.gpuIndirectCull = facade._gpuIndirectCull;
  primitive.multiRateCascades = facade._multiRateCascades;
  primitive.cdlodMaxNodes = facade._cdlodMaxNodes;
  primitive.harmonicTideModel = facade._harmonicTideModel;
  primitive.hullExclusions = facade._hullExclusions;
}

export function attachGlobeWaterOceanCdlodApi(GlobeWaterOcean) {
  Object.defineProperties(GlobeWaterOcean.prototype, {
    /**
     * WebGPU only. Enables whole-Earth WGS84 ellipsoidal CDLOD quadtree
     * ocean rendering from sea level to orbital altitudes.
     * @memberof GlobeWaterOcean.prototype
     * @type {boolean}
     * @default false
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    wholeEarthCdlod: {
      get: function () {
        return this._wholeEarthCdlod;
      },
      set: function (v) {
        this._wholeEarthCdlod = v === true;
        if (defined(this._primitive)) {
          this._primitive.wholeEarthCdlod = this._wholeEarthCdlod;
        }
      },
    },
    /**
     * WebGPU only. Enables altitude-adaptive global handover between the
     * near-surface FFT patch and whole-Earth ellipsoidal CDLOD up to orbit.
     * @memberof GlobeWaterOcean.prototype
     * @type {boolean}
     * @default false
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    autoWholeEarthCdlod: {
      get: function () {
        return this._autoWholeEarthCdlod === true;
      },
      set: function (v) {
        this._autoWholeEarthCdlod = v === true;
        if (defined(this._primitive)) {
          this._primitive.autoWholeEarthCdlod = this._autoWholeEarthCdlod;
        }
      },
    },
    /**
     * WebGPU only. Opt-in GPU candidate culling and indirect draw stream
     * compaction when `wholeEarthCdlod` is enabled.
     * @memberof GlobeWaterOcean.prototype
     * @type {boolean}
     * @default false
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    gpuIndirectCull: {
      get: function () {
        return this._gpuIndirectCull === true;
      },
      set: function (v) {
        this._gpuIndirectCull = v === true;
        this._cdlodMaxNodes = clampCdlodMaxNodes(
          this._cdlodMaxNodes,
          this._gpuIndirectCull,
        );
        if (defined(this._primitive)) {
          this._primitive.gpuIndirectCull = this._gpuIndirectCull;
          this._primitive.cdlodMaxNodes = this._cdlodMaxNodes;
        }
      },
    },
    /**
     * WebGPU only. Enables multi-rate cascade stepping across the distant
     * ocean spectral cascades.
     * @memberof GlobeWaterOcean.prototype
     * @type {boolean}
     * @default false
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    multiRateCascades: {
      get: function () {
        return this._multiRateCascades === true;
      },
      set: function (v) {
        this._multiRateCascades = v === true;
        if (defined(this._primitive)) {
          this._primitive.multiRateCascades = this._multiRateCascades;
        }
      },
    },
    /**
     * WebGPU only. Maximum active quadtree leaf patches drawn per frame when
     * `wholeEarthCdlod` is enabled.
     * @memberof GlobeWaterOcean.prototype
     * @type {number}
     * @default 116
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    cdlodMaxNodes: {
      get: function () {
        return this._cdlodMaxNodes;
      },
      set: function (v) {
        this._cdlodMaxNodes = clampCdlodMaxNodes(
          v,
          this._gpuIndirectCull === true,
        );
        if (defined(this._primitive)) {
          this._primitive.cdlodMaxNodes = this._cdlodMaxNodes;
        }
      },
    },
    /**
     * WebGPU only. Optional harmonic tide model used for 4-corner CDLOD
     * quadtree tide evaluation.
     * @memberof GlobeWaterOcean.prototype
     * @type {object|undefined}
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    harmonicTideModel: {
      get: function () {
        return this._harmonicTideModel;
      },
      set: function (v) {
        this._harmonicTideModel = v;
        if (defined(this._primitive)) {
          this._primitive.harmonicTideModel = v;
        }
      },
    },
    /**
     * WebGPU only. Active ship waterplane OBB wave-exclusion descriptors
     * suppressing interior ocean waves when `wholeEarthCdlod` is enabled.
     * @memberof GlobeWaterOcean.prototype
     * @type {Array<object>}
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    hullExclusions: {
      get: function () {
        return this._hullExclusions;
      },
      set: function (v) {
        this._hullExclusions = Array.isArray(v)
          ? v.slice(0, MAX_OCEAN_HULL_EXCLUSIONS)
          : [];
        if (defined(this._primitive)) {
          this._primitive.hullExclusions = this._hullExclusions;
        }
      },
    },
  });

  GlobeWaterOcean.prototype.addHullExclusion = function (hull) {
    const ok = addHullExclusionEntry(this._hullExclusions, hull);
    if (ok && defined(this._primitive)) {
      this._primitive.hullExclusions = this._hullExclusions;
    }
    return ok;
  };

  GlobeWaterOcean.prototype.removeHullExclusion = function (idOrHull) {
    const ok = removeHullExclusionEntry(this._hullExclusions, idOrHull);
    if (ok && defined(this._primitive)) {
      this._primitive.hullExclusions = this._hullExclusions;
    }
    return ok;
  };

  GlobeWaterOcean.prototype.clearHullExclusions = function () {
    this._hullExclusions.length = 0;
    if (defined(this._primitive)) {
      this._primitive.clearHullExclusions();
    }
  };
}

const OceanCdlodHelper = Object.freeze({
  initOceanCdlodState,
  updateOceanCdlodFrame,
  attachOceanPrimitiveCdlodApi,
  initGlobeWaterOceanCdlodFacade,
  syncGlobeWaterOceanCdlodToPrimitive,
  attachGlobeWaterOceanCdlodApi,
});

export default OceanCdlodHelper;
