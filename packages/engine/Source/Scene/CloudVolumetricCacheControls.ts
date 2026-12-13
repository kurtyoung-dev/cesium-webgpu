import { Check } from "@cesium/core";

export function createCloudVolumetricCacheDescriptors(): PropertyDescriptorMap {
  let sampledShape = false;
  let spatialOccupancy = false;
  let spatialOccupancyRefreshPages = 2;
  let weatherVolumeBounds = false;
  let densityCache = false;
  let densityCacheSize = 32;
  let densityCacheCellSize = 128;
  let densityCacheUpdateSlices = 8;
  let densityCacheWindTolerance = 4;
  let directionalLighting = false;
  let deepShadowCache = false;
  let deepShadowSize = 64;
  let deepShadowHalfExtent = 8192;
  let deepShadowRowsPerFrame = 8;
  let deepShadowNearDistance = 128;
  let deepShadowWindTolerance = 32;
  return {
    /**
     * When <code>true</code>, packs the red channel of the baked 3D shape
     * texture into a shared <code>r8unorm</code> volume for visible cloud marches.
     * @type {boolean}
     * @default false
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    cloudSampledShape: {
      enumerable: true,
      get: function () {
        return sampledShape;
      },
      set: function (value: boolean) {
        //>>includeStart('debug', pragmas.debug);
        Check.typeOf.bool("experimental.cloudSampledShape", value);
        //>>includeEnd('debug');
        sampledShape = value;
      },
    },
    /**
     * When <code>true</code>, the march skips empty space with a camera-centred
     * occupancy grid of the formed density, and samples detail directly outside
     * the grid's cells. WebGPU only.
     * @type {boolean}
     * @default false
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    cloudSpatialOccupancy: {
      enumerable: true,
      get: function () {
        return spatialOccupancy;
      },
      set: function (value: boolean) {
        //>>includeStart('debug', pragmas.debug);
        Check.typeOf.bool("experimental.cloudSpatialOccupancy", value);
        //>>includeEnd('debug');
        spatialOccupancy = value;
      },
    },
    /**
     * The number of occupancy pages refreshed per frame while
     * <code>cloudSpatialOccupancy</code> builds or follows the camera. WebGPU only.
     * @type {number}
     * @default 2
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    cloudSpatialOccupancyRefreshPages: {
      enumerable: true,
      get: function () {
        return spatialOccupancyRefreshPages;
      },
      set: function (value: number) {
        //>>includeStart('debug', pragmas.debug);
        Check.typeOf.number.greaterThanOrEquals(
          "experimental.cloudSpatialOccupancyRefreshPages",
          value,
          0,
        );
        //>>includeEnd('debug');
        spatialOccupancyRefreshPages = value;
      },
    },
    /**
     * When <code>true</code>, and <code>cloudSpatialOccupancy</code> is on, the
     * march also skips columns the weather map leaves empty, using a coarse
     * octree of the weather coverage. WebGPU only.
     * @type {boolean}
     * @default false
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    cloudWeatherVolumeBounds: {
      enumerable: true,
      get: function () {
        return weatherVolumeBounds;
      },
      set: function (value: boolean) {
        //>>includeStart('debug', pragmas.debug);
        Check.typeOf.bool("experimental.cloudWeatherVolumeBounds", value);
        //>>includeEnd('debug');
        weatherVolumeBounds = value;
      },
    },
    /**
     * When <code>true</code>, light rays read a camera-centred cache of the
     * filtered formed density, and sample the density directly outside the
     * cache. WebGPU only.
     * @type {boolean}
     * @default false
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    cloudDensityCache: {
      enumerable: true,
      get: function () {
        return densityCache;
      },
      set: function (value: boolean) {
        //>>includeStart('debug', pragmas.debug);
        Check.typeOf.bool("experimental.cloudDensityCache", value);
        //>>includeEnd('debug');
        densityCache = value;
      },
    },
    /**
     * The density cache's edge length in cells: 32 or 64; any other value
     * reads as 32. WebGPU only.
     * @type {number}
     * @default 32
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    cloudDensityCacheSize: {
      enumerable: true,
      get: function () {
        return densityCacheSize;
      },
      set: function (value: number) {
        //>>includeStart('debug', pragmas.debug);
        Check.typeOf.number.greaterThanOrEquals(
          "experimental.cloudDensityCacheSize",
          value,
          0,
        );
        //>>includeEnd('debug');
        densityCacheSize = value;
      },
    },
    /**
     * The density cache's cell size in metres, clamped to [32, 2048].
     * WebGPU only.
     * @type {number}
     * @default 128
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    cloudDensityCacheCellSize: {
      enumerable: true,
      get: function () {
        return densityCacheCellSize;
      },
      set: function (value: number) {
        //>>includeStart('debug', pragmas.debug);
        Check.typeOf.number.greaterThanOrEquals(
          "experimental.cloudDensityCacheCellSize",
          value,
          0,
        );
        //>>includeEnd('debug');
        densityCacheCellSize = value;
      },
    },
    /**
     * The number of density cache slices refreshed per frame, at least one
     * and at most the cache size. WebGPU only.
     * @type {number}
     * @default 8
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    cloudDensityCacheUpdateSlices: {
      enumerable: true,
      get: function () {
        return densityCacheUpdateSlices;
      },
      set: function (value: number) {
        //>>includeStart('debug', pragmas.debug);
        Check.typeOf.number.greaterThanOrEquals(
          "experimental.cloudDensityCacheUpdateSlices",
          value,
          0,
        );
        //>>includeEnd('debug');
        densityCacheUpdateSlices = value;
      },
    },
    /**
     * How far, in metres, the wind may carry the density before the cache
     * is rebuilt. WebGPU only.
     * @type {number}
     * @default 4
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    cloudDensityCacheWindTolerance: {
      enumerable: true,
      get: function () {
        return densityCacheWindTolerance;
      },
      set: function (value: number) {
        //>>includeStart('debug', pragmas.debug);
        Check.typeOf.number.greaterThanOrEquals(
          "experimental.cloudDensityCacheWindTolerance",
          value,
          0,
        );
        //>>includeEnd('debug');
        densityCacheWindTolerance = value;
      },
    },
    /**
     * When <code>true</code>, the march lights each sample along the sun
     * direction with the directional light march. WebGPU only.
     * @type {boolean}
     * @default false
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    cloudDirectionalLighting: {
      enumerable: true,
      get: function () {
        return directionalLighting;
      },
      set: function (value: boolean) {
        //>>includeStart('debug', pragmas.debug);
        Check.typeOf.bool("experimental.cloudDirectionalLighting", value);
        //>>includeEnd('debug');
        directionalLighting = value;
      },
    },
    /**
     * When <code>true</code>, directional lighting reads a sun-aligned deep
     * shadow cache of the optical depth near the camera, and marches the light
     * ray directly outside it. Turns directional lighting on. WebGPU only.
     * @type {boolean}
     * @default false
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    cloudDeepShadowCache: {
      enumerable: true,
      get: function () {
        return deepShadowCache;
      },
      set: function (value: boolean) {
        //>>includeStart('debug', pragmas.debug);
        Check.typeOf.bool("experimental.cloudDeepShadowCache", value);
        //>>includeEnd('debug');
        deepShadowCache = value;
      },
    },
    /**
     * The deep shadow cache's edge length in texels: 32, 64 or 128; any
     * other value reads as 64. WebGPU only.
     * @type {number}
     * @default 64
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    cloudDeepShadowSize: {
      enumerable: true,
      get: function () {
        return deepShadowSize;
      },
      set: function (value: number) {
        //>>includeStart('debug', pragmas.debug);
        Check.typeOf.number.greaterThanOrEquals(
          "experimental.cloudDeepShadowSize",
          value,
          0,
        );
        //>>includeEnd('debug');
        deepShadowSize = value;
      },
    },
    /**
     * Half the width, in metres, of the area the deep shadow cache covers
     * around the camera. WebGPU only.
     * @type {number}
     * @default 8192
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    cloudDeepShadowHalfExtent: {
      enumerable: true,
      get: function () {
        return deepShadowHalfExtent;
      },
      set: function (value: number) {
        //>>includeStart('debug', pragmas.debug);
        Check.typeOf.number.greaterThanOrEquals(
          "experimental.cloudDeepShadowHalfExtent",
          value,
          0,
        );
        //>>includeEnd('debug');
        deepShadowHalfExtent = value;
      },
    },
    /**
     * The number of deep shadow cache rows refreshed per frame, at least one
     * and at most the cache size. WebGPU only.
     * @type {number}
     * @default 8
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    cloudDeepShadowRowsPerFrame: {
      enumerable: true,
      get: function () {
        return deepShadowRowsPerFrame;
      },
      set: function (value: number) {
        //>>includeStart('debug', pragmas.debug);
        Check.typeOf.number.greaterThanOrEquals(
          "experimental.cloudDeepShadowRowsPerFrame",
          value,
          0,
        );
        //>>includeEnd('debug');
        deepShadowRowsPerFrame = value;
      },
    },
    /**
     * The distance in metres from the camera inside which lighting marches
     * the light ray directly instead of reading the deep shadow cache.
     * WebGPU only.
     * @type {number}
     * @default 128
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    cloudDeepShadowNearDistance: {
      enumerable: true,
      get: function () {
        return deepShadowNearDistance;
      },
      set: function (value: number) {
        //>>includeStart('debug', pragmas.debug);
        Check.typeOf.number.greaterThanOrEquals(
          "experimental.cloudDeepShadowNearDistance",
          value,
          0,
        );
        //>>includeEnd('debug');
        deepShadowNearDistance = value;
      },
    },
    /**
     * How far, in metres, the wind may carry the density before the deep
     * shadow cache is rebuilt. WebGPU only.
     * @type {number}
     * @default 32
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    cloudDeepShadowWindTolerance: {
      enumerable: true,
      get: function () {
        return deepShadowWindTolerance;
      },
      set: function (value: number) {
        //>>includeStart('debug', pragmas.debug);
        Check.typeOf.number.greaterThanOrEquals(
          "experimental.cloudDeepShadowWindTolerance",
          value,
          0,
        );
        //>>includeEnd('debug');
        deepShadowWindTolerance = value;
      },
    },
  };
}
