import { JulianDate } from "@cesium/core";

const weatherTimeBoundary = new JulianDate();
const foldedWeatherTime = new JulianDate();

const timeInput = new JulianDate();

/** Convert the active scene's Julian instant to the containing UTC millisecond. */
export function sceneWeatherMilliseconds(value: unknown): number {
  if (
    typeof value !== "object" ||
    !value ||
    !("dayNumber" in value) ||
    !("secondsOfDay" in value) ||
    typeof value.dayNumber !== "number" ||
    typeof value.secondsOfDay !== "number" ||
    !Number.isFinite(value.dayNumber) ||
    !Number.isFinite(value.secondsOfDay)
  ) {
    return NaN;
  }
  timeInput.dayNumber = value.dayNumber;
  timeInput.secondsOfDay = value.secondsOfDay;
  let time = timeInput;
  const date = JulianDate.toDate(time);
  const milliseconds = date.getTime();
  if (!Number.isFinite(milliseconds)) {
    return milliseconds;
  }

  const boundary = JulianDate.fromDate(date, weatherTimeBoundary);
  if (JulianDate.equals(time, boundary)) {
    return milliseconds;
  }
  // A JavaScript Date repeats the preceding second during a leap second.
  if (
    date.getUTCSeconds() === 59 &&
    JulianDate.toGregorianDate(time).isLeapSecond
  ) {
    time = JulianDate.addSeconds(time, -1, foldedWeatherTime);
  }

  // Compare in Julian coordinates. Rounding a decimal fraction would incorrectly
  // promote a distinct instant immediately before the next millisecond.
  const before = JulianDate.lessThan(time, boundary);
  const adjacent = milliseconds + (before ? -1 : 1);
  if (!Number.isFinite(date.setTime(adjacent))) {
    return milliseconds;
  }
  JulianDate.fromDate(date, boundary);
  return JulianDate.greaterThanOrEquals(time, boundary)
    ? adjacent
    : milliseconds;
}
