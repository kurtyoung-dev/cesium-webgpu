import {
  isWeatherSampleObserved,
  weatherFieldGridCoordinate,
  weatherFieldLonSpan,
  weatherFieldLatSpan,
  weatherFieldWrapsLongitude,
  wrapGridIndex,
} from "./WeatherFieldGrid.js";
import type { WeatherField, WeatherPresentWeather } from "./WeatherTypes.js";

export type LocalPresentWeather = (
  longitude: number,
  latitude: number,
) => WeatherPresentWeather | null;

/** Capture the dated field footprint and its observed categories independently of the source. */
export function localPresentWeather(
  field: WeatherField,
  requestedTime: Date | "latest" | undefined,
): LocalPresentWeather | undefined {
  const {
    ww,
    gridWidth: width,
    gridHeight: height,
    bounds,
    registration = "node",
    visibilityKm,
    noDataValue,
  } = field;
  const validTime = Date.parse(field.validTime ?? "");
  if (
    !Number.isFinite(validTime) ||
    (requestedTime instanceof Date && validTime !== requestedTime.getTime()) ||
    !Number.isSafeInteger(width) ||
    width < 1 ||
    !Number.isSafeInteger(height) ||
    height < 1 ||
    (ww !== undefined && ww.length !== width * height) ||
    !bounds ||
    !(
      bounds.west >= -Math.PI &&
      bounds.west <= Math.PI &&
      bounds.east >= -Math.PI &&
      bounds.east <= Math.PI &&
      bounds.west !== bounds.east &&
      bounds.south >= -Math.PI / 2 &&
      bounds.north <= Math.PI / 2 &&
      bounds.south < bounds.north
    ) ||
    (registration !== "node" && registration !== "cell")
  ) {
    return undefined;
  }
  const rectangle = { ...bounds };
  const wraps = weatherFieldWrapsLongitude(rectangle, registration);
  const lonSpan = weatherFieldLonSpan(rectangle);
  const latSpan = weatherFieldLatSpan(rectangle);
  const unknown = 255;
  const codeOf = (value: number | undefined) =>
    value !== undefined &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= 99 &&
    isWeatherSampleObserved(value, noDataValue)
      ? value
      : unknown;
  const representative = codeOf(field.representativeWw);
  if (!ww && representative === unknown) {
    return undefined;
  }
  const codes = ww && Uint8Array.from(ww, codeOf);
  return (longitude, latitude) => {
    if (
      longitude === Math.PI &&
      rectangle.west === -Math.PI &&
      rectangle.east !== Math.PI
    ) {
      longitude = -Math.PI;
    } else if (
      longitude === -Math.PI &&
      rectangle.east === Math.PI &&
      rectangle.west !== -Math.PI
    ) {
      longitude = Math.PI;
    }
    if (
      !Number.isFinite(longitude) ||
      !Number.isFinite(latitude) ||
      longitude < -Math.PI ||
      longitude > Math.PI ||
      latitude < rectangle.south ||
      latitude > rectangle.north ||
      (rectangle.west < rectangle.east
        ? longitude < rectangle.west || longitude > rectangle.east
        : longitude < rectangle.west && longitude > rectangle.east)
    ) {
      return null;
    }
    if (!codes) {
      return { ww: representative, visibilityKm };
    }
    const offset = longitude - rectangle.west;
    const u = (offset < 0 ? offset + 2 * Math.PI : offset) / lonSpan;
    const v = (rectangle.north - latitude) / latSpan;
    const column = Math.round(
      weatherFieldGridCoordinate(u, width, registration),
    );
    const row = Math.round(weatherFieldGridCoordinate(v, height, registration));
    const x = wraps
      ? wrapGridIndex(column, width)
      : Math.min(width - 1, Math.max(0, column));
    const y = Math.min(height - 1, Math.max(0, row));
    const code = codes[y * width + x];
    return code === unknown ? null : { ww: code, visibilityKm };
  };
}

/**
 * Preserve the field-wide summary used by the aggregate accessor. A source's
 * representative category wins; otherwise the highest observed code at or
 * above 40 represents the field. Visibility can be supplied on its own.
 */
export function extractPresentWeather(
  field: WeatherField,
): WeatherPresentWeather | null {
  let ww = field.representativeWw;
  if (ww === undefined && field.ww && field.ww.length > 0) {
    let best = NaN;
    for (let i = 0; i < field.ww.length; i++) {
      const c = field.ww[i];
      // Precip codes are 40..99 (fog/precip/showers/thunderstorm); pick the max
      // so the most significant present weather drives the single global type.
      if (Number.isFinite(c) && c >= 40 && (Number.isNaN(best) || c > best)) {
        best = c;
      }
    }
    if (Number.isFinite(best)) {
      ww = best;
    }
  }
  if (ww === undefined && field.visibilityKm === undefined) {
    return null;
  }
  return { ww, visibilityKm: field.visibilityKm };
}
