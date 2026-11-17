import Check from "../Core/Check.js";
import DeveloperError from "../Core/DeveloperError.js";

export interface CloudSpatialProxyControls {
  cloudSpatialProxyFormedMoments: boolean;
  cloudSpatialProxyFormedDomain:
    readonly [number, number, number, number] | undefined;
  cloudSpatialHlod: boolean;
  cloudSpatialImpostor: boolean;
  cloudSpatialProxyJointDecks: boolean;
  cloudSpatialProxyWidth: number;
  cloudSpatialProxyHeightSamples: number;
  cloudSpatialProxyRowsPerFrame: number;
  cloudSpatialProxyHlodSteps: number;
  cloudSpatialProxyMinDistance: number;
  cloudSpatialProxyImpostorRatio: number;
}

function checkChoice(
  name: string,
  value: number,
  choices: readonly number[],
): void {
  //>>includeStart('debug', pragmas.debug);
  Check.typeOf.number(name, value);
  if (!choices.includes(value)) {
    throw new DeveloperError(`${name} must be one of ${choices.join(", ")}.`);
  }
  //>>includeEnd('debug');
}

function checkRange(
  name: string,
  value: number,
  minimum: number,
  maximum: number,
  integer = false,
): void {
  //>>includeStart('debug', pragmas.debug);
  Check.typeOf.number(name, value);
  if (
    !Number.isFinite(value) ||
    value < minimum ||
    value > maximum ||
    (integer && !Number.isInteger(value))
  ) {
    throw new DeveloperError(
      `${name} must be ${integer ? "an integer" : "finite"} between ${minimum} and ${maximum}.`,
    );
  }
  //>>includeEnd('debug');
}

export function installCloudSpatialProxyControls(
  target: object,
  options?: Partial<CloudSpatialProxyControls> | null,
): CloudSpatialProxyControls {
  let formedMoments = false;
  let formedDomain: readonly [number, number, number, number] | undefined;
  let hlod = false;
  let impostor = false;
  let jointDecks = false;
  let width = 256;
  let heightSamples = 8;
  let rowsPerFrame = 8;
  let hlodSteps = 4;
  let minDistance = 100000;
  let impostorRatio = 4;
  const controls = Object.defineProperties(target, {
    /**
     * Enables regional optical moments formed from independent cloud populations.
     * Unsupported regions retain detailed rendering. WebGPU only.
     * @type {boolean}
     * @default false
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    cloudSpatialProxyFormedMoments: {
      enumerable: true,
      get: function () {
        return formedMoments;
      },
      set: function (value: boolean) {
        //>>includeStart('debug', pragmas.debug);
        Check.typeOf.bool("experimental.cloudSpatialProxyFormedMoments", value);
        //>>includeEnd('debug');
        formedMoments = value;
      },
    },
    /**
     * Explicit canonical normalized longitude/latitude origin and span for regional
     * optical moments. No region is inferred when this is undefined.
     * @type {number[]|undefined}
     * @default undefined
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    cloudSpatialProxyFormedDomain: {
      enumerable: true,
      get: function () {
        return formedDomain;
      },
      set: function (
        value: readonly [number, number, number, number] | undefined,
      ) {
        //>>includeStart('debug', pragmas.debug);
        if (
          value !== undefined &&
          (!Array.isArray(value) ||
            value.length !== 4 ||
            !value.every(Number.isFinite) ||
            value[0] < 0 ||
            value[0] >= 1 ||
            value[1] < 0 ||
            value[2] <= 0 ||
            value[2] > 1 ||
            value[3] <= 0 ||
            value[3] > 1 ||
            value[1] + value[3] > 1)
        ) {
          throw new DeveloperError(
            "experimental.cloudSpatialProxyFormedDomain must be a canonical four-number region.",
          );
        }
        //>>includeEnd('debug');
        formedDomain =
          value === undefined
            ? undefined
            : (Object.freeze([...value]) as readonly [
                number,
                number,
                number,
                number,
              ]);
      },
    },
    /**
     * Enables the geographic cloud optical field for distant cloud integration.
     * WebGPU only.
     * @type {boolean}
     * @default false
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    cloudSpatialHlod: {
      enumerable: true,
      get: function () {
        return hlod;
      },
      set: function (value: boolean) {
        //>>includeStart('debug', pragmas.debug);
        Check.typeOf.bool("experimental.cloudSpatialHlod", value);
        //>>includeEnd('debug');
        hlod = value;
      },
    },
    /**
     * Enables the geographic optical field's projected distant-cloud shortcut.
     * WebGPU only.
     * @type {boolean}
     * @default false
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    cloudSpatialImpostor: {
      enumerable: true,
      get: function () {
        return impostor;
      },
      set: function (value: boolean) {
        //>>includeStart('debug', pragmas.debug);
        Check.typeOf.bool("experimental.cloudSpatialImpostor", value);
        //>>includeEnd('debug');
        impostor = value;
      },
    },
    /**
     * Forms the geographic optical field from both configured cloud decks.
     * WebGPU only.
     * @type {boolean}
     * @default false
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    cloudSpatialProxyJointDecks: {
      enumerable: true,
      get: function () {
        return jointDecks;
      },
      set: function (value: boolean) {
        //>>includeStart('debug', pragmas.debug);
        Check.typeOf.bool("experimental.cloudSpatialProxyJointDecks", value);
        //>>includeEnd('debug');
        jointDecks = value;
      },
    },
    /**
     * The geographic optical field width: 128, 256, 512 or 1024 texels.
     * Its height is half its width. WebGPU only.
     * @type {number}
     * @default 256
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    cloudSpatialProxyWidth: {
      enumerable: true,
      get: function () {
        return width;
      },
      set: function (value: number) {
        checkChoice(
          "experimental.cloudSpatialProxyWidth",
          value,
          [128, 256, 512, 1024],
        );
        width = value;
      },
    },
    /**
     * Height samples per optical column: 4, 8 or 16. WebGPU only.
     * @type {number}
     * @default 8
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    cloudSpatialProxyHeightSamples: {
      enumerable: true,
      get: function () {
        return heightSamples;
      },
      set: function (value: number) {
        checkChoice(
          "experimental.cloudSpatialProxyHeightSamples",
          value,
          [4, 8, 16],
        );
        heightSamples = value;
      },
    },
    /**
     * Optical-column rows refreshed per frame, an integer from 1 to 512,
     * clipped to the configured grid height. WebGPU only.
     * @type {number}
     * @default 8
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    cloudSpatialProxyRowsPerFrame: {
      enumerable: true,
      get: function () {
        return rowsPerFrame;
      },
      set: function (value: number) {
        checkRange(
          "experimental.cloudSpatialProxyRowsPerFrame",
          value,
          1,
          512,
          true,
        );
        rowsPerFrame = value;
      },
    },
    /**
     * Integration samples when reading the distant optical field, an integer
     * from 2 to 16. WebGPU only.
     * @type {number}
     * @default 4
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    cloudSpatialProxyHlodSteps: {
      enumerable: true,
      get: function () {
        return hlodSteps;
      },
      set: function (value: number) {
        checkRange(
          "experimental.cloudSpatialProxyHlodSteps",
          value,
          2,
          16,
          true,
        );
        hlodSteps = value;
      },
    },
    /**
     * Minimum distance in metres for the distant optical-field reader, from
     * 0 to 10000000. WebGPU only.
     * @type {number}
     * @default 100000
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    cloudSpatialProxyMinDistance: {
      enumerable: true,
      get: function () {
        return minDistance;
      },
      set: function (value: number) {
        checkRange(
          "experimental.cloudSpatialProxyMinDistance",
          value,
          0,
          10000000,
        );
        minDistance = value;
      },
    },
    /**
     * Distance-to-footprint ratio for the projected-cloud shortcut, from 2 to
     * 32. WebGPU only.
     * @type {number}
     * @default 4
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    cloudSpatialProxyImpostorRatio: {
      enumerable: true,
      get: function () {
        return impostorRatio;
      },
      set: function (value: number) {
        checkRange("experimental.cloudSpatialProxyImpostorRatio", value, 2, 32);
        impostorRatio = value;
      },
    },
  }) as CloudSpatialProxyControls;
  controls.cloudSpatialProxyFormedMoments =
    options?.cloudSpatialProxyFormedMoments ?? false;
  controls.cloudSpatialProxyFormedDomain =
    options?.cloudSpatialProxyFormedDomain;
  controls.cloudSpatialHlod = options?.cloudSpatialHlod ?? false;
  controls.cloudSpatialImpostor = options?.cloudSpatialImpostor ?? false;
  controls.cloudSpatialProxyJointDecks =
    options?.cloudSpatialProxyJointDecks ?? false;
  controls.cloudSpatialProxyWidth = options?.cloudSpatialProxyWidth ?? 256;
  controls.cloudSpatialProxyHeightSamples =
    options?.cloudSpatialProxyHeightSamples ?? 8;
  controls.cloudSpatialProxyRowsPerFrame =
    options?.cloudSpatialProxyRowsPerFrame ?? 8;
  controls.cloudSpatialProxyHlodSteps =
    options?.cloudSpatialProxyHlodSteps ?? 4;
  controls.cloudSpatialProxyMinDistance =
    options?.cloudSpatialProxyMinDistance ?? 100000;
  controls.cloudSpatialProxyImpostorRatio =
    options?.cloudSpatialProxyImpostorRatio ?? 4;
  return controls;
}
