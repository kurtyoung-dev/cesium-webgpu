import { Check, DeveloperError } from "@cesium/core";

export interface CloudRegionalControls {
  cloudRegionalCoverage: boolean;
  cloudRegionalCondensate: boolean;
  cloudRegionalFormationGuide: boolean;
  cloudFormationTopRelief: number;
  cloudWeatherTimeBracket: boolean;
  cloudWeatherCoupling: boolean;
  regionalWeatherSource: unknown;
}

function checkUnitRange(name: string, value: number): void {
  //>>includeStart('debug', pragmas.debug);
  Check.typeOf.number(name, value);
  if (!Number.isFinite(value) || value < 0.0 || value > 1.0) {
    throw new DeveloperError(`${name} must be finite between 0 and 1.`);
  }
  //>>includeEnd('debug');
}

export function installCloudRegionalControls(
  target: object,
  options?: Partial<CloudRegionalControls> | null,
): CloudRegionalControls {
  let regionalCoverage = false;
  let regionalCondensate = false;
  let regionalFormationGuide = false;
  let formationTopRelief = 0.0;
  let weatherTimeBracket = false;
  let weatherCoupling = false;
  let regionalSource: unknown;

  const controls = Object.defineProperties(target, {
    cloudRegionalCoverage: {
      enumerable: true,
      get: function () {
        return regionalCoverage;
      },
      set: function (value: boolean) {
        //>>includeStart('debug', pragmas.debug);
        Check.typeOf.bool("experimental.cloudRegionalCoverage", value);
        //>>includeEnd('debug');
        regionalCoverage = value;
      },
    },
    cloudRegionalCondensate: {
      enumerable: true,
      get: function () {
        return regionalCondensate;
      },
      set: function (value: boolean) {
        //>>includeStart('debug', pragmas.debug);
        Check.typeOf.bool("experimental.cloudRegionalCondensate", value);
        //>>includeEnd('debug');
        regionalCondensate = value;
      },
    },
    cloudRegionalFormationGuide: {
      enumerable: true,
      get: function () {
        return regionalFormationGuide;
      },
      set: function (value: boolean) {
        //>>includeStart('debug', pragmas.debug);
        Check.typeOf.bool("experimental.cloudRegionalFormationGuide", value);
        //>>includeEnd('debug');
        regionalFormationGuide = value;
      },
    },
    cloudFormationTopRelief: {
      enumerable: true,
      get: function () {
        return formationTopRelief;
      },
      set: function (value: number) {
        checkUnitRange("experimental.cloudFormationTopRelief", value);
        formationTopRelief = value;
      },
    },
    cloudWeatherTimeBracket: {
      enumerable: true,
      get: function () {
        return weatherTimeBracket;
      },
      set: function (value: boolean) {
        //>>includeStart('debug', pragmas.debug);
        Check.typeOf.bool("experimental.cloudWeatherTimeBracket", value);
        //>>includeEnd('debug');
        weatherTimeBracket = value;
      },
    },
    cloudWeatherCoupling: {
      enumerable: true,
      get: function () {
        return weatherCoupling;
      },
      set: function (value: boolean) {
        //>>includeStart('debug', pragmas.debug);
        Check.typeOf.bool("experimental.cloudWeatherCoupling", value);
        //>>includeEnd('debug');
        weatherCoupling = value;
      },
    },
    regionalWeatherSource: {
      enumerable: true,
      get: function () {
        return regionalSource;
      },
      set: function (value: unknown) {
        regionalSource = value;
      },
    },
  }) as CloudRegionalControls;

  if (options) {
    if (options.cloudRegionalCoverage !== undefined) {
      controls.cloudRegionalCoverage = options.cloudRegionalCoverage;
    }
    if (options.cloudRegionalCondensate !== undefined) {
      controls.cloudRegionalCondensate = options.cloudRegionalCondensate;
    }
    if (options.cloudRegionalFormationGuide !== undefined) {
      controls.cloudRegionalFormationGuide =
        options.cloudRegionalFormationGuide;
    }
    if (options.cloudFormationTopRelief !== undefined) {
      controls.cloudFormationTopRelief = options.cloudFormationTopRelief;
    }
    if (options.cloudWeatherTimeBracket !== undefined) {
      controls.cloudWeatherTimeBracket = options.cloudWeatherTimeBracket;
    }
    if (options.cloudWeatherCoupling !== undefined) {
      controls.cloudWeatherCoupling = options.cloudWeatherCoupling;
    }
    if (options.regionalWeatherSource !== undefined) {
      controls.regionalWeatherSource = options.regionalWeatherSource;
    }
  }

  return controls;
}
